// Operator commands for the investor register.
//
//   npm run investor -- list [pending|approved|rejected]
//   npm run investor -- approve G... GB [note]   admit the trustline on-chain, then approve
//   npm run investor -- freeze G... [note]       freeze the trustline on-chain, then mark rejected
//   npm run investor -- events [G...]            audit log, newest first
//   npm run investor -- export investors|events [--out file.csv]
//
// With KINBOND_ADMIN_URL and KINBOND_ADMIN_TOKEN set, it drives a running server's admin API
// (the hosted demo): the server holds the issuer key and the register, so this machine needs
// neither. Without them it works on the local register (DATABASE_URL or the JSON file) and
// needs KINBOND_ISSUER_SECRET to change trustlines.
import { writeFile } from "node:fs/promises";
import { Asset } from "@stellar/stellar-sdk";
import { config, issuerKey, loadPolicy } from "../config.js";
import { openRegistry } from "../openRegistry.js";
import { setHolderState } from "../issuer-ops.js";
import type { Investor, RegisterEvent } from "../registry.js";
import { eventsToCsv, investorsToCsv } from "../csv.js";

const [cmd, a1, a2, ...rest] = process.argv.slice(2);
const remote = process.env.KINBOND_ADMIN_URL?.replace(/\/$/, "");
const token = process.env.KINBOND_ADMIN_TOKEN;

const row = (r: Investor) => `${r.account}  ${r.status.padEnd(8)} ${r.residency.padEnd(2)}  ${r.note ?? ""}`;
const ev = (e: RegisterEvent) => `${e.at}  #${e.id}  ${e.action.padEnd(7)} ${e.account}  ${e.status.padEnd(8)} ${e.residency.padEnd(2)}  by ${e.actor}${e.note ? `  (${e.note})` : ""}`;

function usage(): never {
  console.error("usage: investor list [status] | approve <G...> <CC> [note] | freeze <G...> [note] | events [G...] | export <investors|events> [--out file.csv]");
  process.exit(2);
}


function parseOutFlag(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === "--out") {
      const next = args[i + 1];
      if (!next) usage();
      return next;
    }
    if (cur.startsWith("--out=")) {
      const val = cur.slice("--out=".length);
      if (!val) usage();
      return val;
    }
  }
  return undefined;
}

async function emitCsv(csv: string, outPath?: string): Promise<void> {
  if (outPath) {
    await writeFile(outPath, csv, "utf8");
  } else {
    process.stdout.write(csv);
  }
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
  if (cmd === "list") {
    const q = a1 ? `?status=${encodeURIComponent(a1)}` : "";
    (await api<{ investors: Investor[] }>("GET", `/admin/investors${q}`)).investors.forEach((r) => console.log(row(r)));
  } else if (cmd === "events") {
    const q = a1 ? `?account=${a1}` : "";
    (await api<{ events: RegisterEvent[] }>("GET", `/admin/events${q}`)).events.forEach((e) => console.log(ev(e)));
  } else if ((cmd === "approve" || cmd === "freeze") && a1) {
    const residency = cmd === "approve" ? a2 : undefined;
    const note = (cmd === "approve" ? rest : [a2, ...rest]).filter(Boolean).join(" ") || undefined;
    const r = await api<{ status: string; tx: string }>("POST", `/admin/investors/${a1}`, { action: cmd, residency, note });
    console.log(`${cmd} ${a1}: ${r.status}, tx ${r.tx}`);
  } else if (cmd === "export" && (a1 === "investors" || a1 === "events")) {
    const outPath = parseOutFlag([a2, ...rest].filter((x): x is string => x !== undefined));
    if (a1 === "investors") {
      const { investors } = await api<{ investors: Investor[] }>("GET", "/admin/investors");
      await emitCsv(investorsToCsv(investors), outPath);
    } else {
      const { events } = await api<{ events: RegisterEvent[] }>("GET", "/admin/events?limit=1000");
      await emitCsv(eventsToCsv(events), outPath);
    }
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
    } else if (cmd === "export" && (a1 === "investors" || a1 === "events")) {
      const outPath = parseOutFlag([a2, ...rest].filter((x): x is string => x !== undefined));
      if (a1 === "investors") {
        await emitCsv(investorsToCsv(await registry.all()), outPath);
      } else {
        if (!registry.events) throw new Error("the file register keeps no audit log; use DATABASE_URL");
        await emitCsv(eventsToCsv(await registry.events(undefined, 1000)), outPath);
      }
    } else usage();
  } finally {
    await opened.close();
  }
}
