// Operator commands for the investor register.
//
//   npm run investor -- list [pending|approved|rejected]
//   npm run investor -- approve G... GB [note]   admit the trustline on-chain, then approve
//   npm run investor -- freeze G... [note]       freeze the trustline on-chain, then mark rejected
//   npm run investor -- events [G...]            audit log, newest first
//
// With KINBOND_ADMIN_URL and KINBOND_ADMIN_TOKEN set, it drives a running server's admin API
// (the hosted demo): the server holds the issuer key and the register, so this machine needs
// neither. Without them it works on the local register (DATABASE_URL or the JSON file) and
// needs KINBOND_ISSUER_SECRET to change trustlines.
import { Asset } from "@stellar/stellar-sdk";
import { config, issuerKey, loadPolicy } from "../config.js";
import { openRegistry } from "../openRegistry.js";
import { setHolderState } from "../issuer-ops.js";
import type { Investor, RegisterEvent } from "../registry.js";

const [cmd, a1, a2, ...rest] = process.argv.slice(2);
const remote = process.env.KINBOND_ADMIN_URL?.replace(/\/$/, "");
const token = process.env.KINBOND_ADMIN_TOKEN;

const row = (r: Investor) => `${r.account}  ${r.status.padEnd(8)} ${r.residency.padEnd(2)}  ${r.note ?? ""}`;
const ev = (e: RegisterEvent) => `${e.at}  #${e.id}  ${e.action.padEnd(7)} ${e.account}  ${e.status.padEnd(8)} ${e.residency.padEnd(2)}  by ${e.actor}${e.note ? `  (${e.note})` : ""}`;

function usage(): never {
  console.error("usage: investor list [status] | approve <G...> <CC> [note] | freeze <G...> [note] | events [G...]");
  process.exit(2);
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!token) throw new Error("KINBOND_ADMIN_TOKEN is not set");
  const res = await fetch(`${remote}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; detail?: unknown };
  if (!res.ok) throw new Error(`${res.status}: ${json.error ?? "request failed"}${json.detail ? ` ${JSON.stringify(json.detail)}` : ""}`);
  return json;
}

if (remote) {
  const parseListArgs = (args: (string | undefined)[]) => {
    let filter: string | undefined;
    let limit: number | undefined;
    const clean = args.filter((x): x is string => x !== undefined);
    for (let i = 0; i < clean.length; i++) {
      const cur = clean[i]!;
      if (cur === "--limit") {
        const n = Number(clean[++i]);
        if (!Number.isInteger(n) || n < 1) usage();
        limit = n;
      } else if (cur.startsWith("--limit=")) {
        const n = Number(cur.slice("--limit=".length));
        if (!Number.isInteger(n) || n < 1) usage();
        limit = n;
      } else if (!filter) {
        filter = cur;
      }
    }
    return { filter, limit };
  };
  if (cmd === "list") {
    const { filter: status, limit: maxTotal } = parseListArgs([a1, a2, ...rest]);
    let after: string | undefined;
    let printed = 0;
    for (;;) {
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      const pageLimit = maxTotal !== undefined ? Math.min(500, maxTotal - printed) : 500;
      params.set("limit", String(pageLimit));
      if (after) params.set("after", after);
      const page = await api<{ investors: Investor[]; next?: string }>("GET", `/admin/investors?${params.toString()}`);
      for (const r of page.investors) {
        console.log(row(r));
        printed++;
        if (maxTotal !== undefined && printed >= maxTotal) break;
      }
      if (!page.next || (maxTotal !== undefined && printed >= maxTotal)) break;
      after = page.next;
    }
  } else if (cmd === "events") {
    const { filter: account, limit: maxTotal } = parseListArgs([a1, a2, ...rest]);
    let after: string | undefined;
    let printed = 0;
    for (;;) {
      const params = new URLSearchParams();
      if (account) params.set("account", account);
      const pageLimit = maxTotal !== undefined ? Math.min(500, maxTotal - printed) : 500;
      params.set("limit", String(pageLimit));
      if (after) params.set("after", after);
      const page = await api<{ events: RegisterEvent[]; next?: string }>("GET", `/admin/events?${params.toString()}`);
      for (const e of page.events) {
        console.log(ev(e));
        printed++;
        if (maxTotal !== undefined && printed >= maxTotal) break;
      }
      if (!page.next || (maxTotal !== undefined && printed >= maxTotal)) break;
      after = page.next;
    }
  } else if ((cmd === "approve" || cmd === "freeze") && a1) {
    const residency = cmd === "approve" ? a2 : undefined;
    const note = (cmd === "approve" ? rest : [a2, ...rest]).filter(Boolean).join(" ") || undefined;
    const r = await api<{ status: string; tx: string }>("POST", `/admin/investors/${a1}`, { action: cmd, residency, note });
    console.log(`${cmd} ${a1}: ${r.status}, tx ${r.tx}`);
  } else usage();
} else {
  const cfg = config();
  const policy = await loadPolicy(cfg.policyPath);
  const opened = await openRegistry({ registryPath: cfg.registryPath, databaseUrl: process.env.DATABASE_URL });
  const registry = opened.registry;
  try {
    if (cmd === "list") {
      (await registry.all()).filter((r) => !a1 || r.status === a1).forEach((r) => console.log(row(r)));
    } else if (cmd === "events") {
      if (!registry.events) throw new Error("the file register keeps no audit log; use DATABASE_URL");
      (await registry.events(a1)).forEach((e) => console.log(ev(e)));
    } else if ((cmd === "approve" || cmd === "freeze") && a1) {
      const prev = await registry.get(a1);
      const res = (cmd === "approve" ? (a2 ?? prev?.residency ?? "") : (prev?.residency ?? "")).toUpperCase();
      if (cmd === "approve" && !/^[A-Z]{2}$/.test(res)) throw new Error("approve needs a residency code");
      const hash = await setHolderState({
        horizonUrl: cfg.horizonUrl,
        networkPassphrase: cfg.networkPassphrase,
        issuer: issuerKey(),
        asset: new Asset(policy.asset.code, policy.asset.issuer),
        holder: a1,
        action: cmd === "approve" ? "admit" : "freeze",
      });
      const note = (cmd === "approve" ? rest : [a2, ...rest]).filter(Boolean).join(" ");
      await registry.put(
        { account: a1, status: cmd === "approve" ? "approved" : "rejected", residency: res, updatedAt: new Date().toISOString(), note: note || `${cmd} tx ${hash}` },
        "cli",
      );
      console.log(`${cmd} ${a1}: tx ${hash}`);
    } else usage();
  } finally {
    await opened.close();
  }
}
