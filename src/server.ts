// HTTP surface: SEP-8 /tx-approve, the onboarding action, and stellar.toml.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StrKey } from "@stellar/stellar-sdk";
import { approve, type Context } from "./sep8.js";
import { stellarToml, type TomlInfo } from "./toml.js";
import type { CouponFile } from "./coupons.js";

const MAX_BODY = 64 * 1024;

export interface ServerDeps {
  /** Builds a fresh context per request so `now` is current. */
  context: () => Context;
  toml: TomlInfo;
  /** Published coupon snapshots, so wallets can fetch a holder's proof. */
  coupons?: CouponStore;
}

export interface CouponStore {
  periods(): Promise<number[]>;
  get(period: number): Promise<CouponFile | undefined>;
}

export function makeHandler(deps: ServerDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // SEP-1 and SEP-8 both expect browser wallets to call these directly.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    try {
      const url = new URL(req.url ?? "/", "http://local");
      if (req.method === "OPTIONS") return send(res, 204, "");
      if (req.method === "GET" && url.pathname === "/.well-known/stellar.toml") {
        const ctx = deps.context();
        return send(res, 200, stellarToml(ctx.policy, deps.toml), "text/plain; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
      if (req.method === "POST" && url.pathname === "/tx-approve") {
        const body = await readBody(req);
        const tx = body.tx;
        if (typeof tx !== "string" || tx.length === 0) {
          return json(res, 400, { status: "rejected", error: "missing tx" });
        }
        const r = await approve(tx, deps.context());
        return json(res, r.status === "rejected" ? 400 : 200, r);
      }
      if (req.method === "GET" && url.pathname === "/coupons") {
        return json(res, 200, { periods: (await deps.coupons?.periods()) ?? [] });
      }
      const cm = /^\/coupons\/(\d{1,9})$/.exec(url.pathname);
      if (req.method === "GET" && cm) {
        const file = await deps.coupons?.get(Number(cm[1]));
        if (!file) return json(res, 404, { error: "no snapshot for that period" });
        const holder = url.searchParams.get("holder");
        if (holder) {
          // Just one holder's claim: what a wallet needs to call claim().
          const claim = file.claims.find((c) => c.holder === holder);
          if (!claim) return json(res, 404, { error: "no coupon for that holder in this period" });
          const { claims: _all, excluded: _ex, ...head } = file;
          return json(res, 200, { ...head, claim });
        }
        return json(res, 200, file);
      }
      if (req.method === "POST" && url.pathname === "/onboard") {
        return onboard(deps, url, await readBody(req), res);
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof BodyError) return json(res, e.status, { status: "rejected", error: e.message });
      console.error(e);
      return json(res, 500, { status: "rejected", error: "internal error" });
    }
  };
}

/**
 * The SEP-8 action. It records the investor as pending; an operator
 * approves them with `npm run investor -- approve`. Real issuers replace
 * this with their KYC provider's flow.
 */
async function onboard(
  deps: ServerDeps,
  url: URL,
  body: Record<string, unknown>,
  res: ServerResponse,
) {
  const account = url.searchParams.get("account") ?? "";
  if (!StrKey.isValidEd25519PublicKey(account)) {
    return json(res, 400, { error: "account query parameter must be a G... address" });
  }
  const country = String(body.address_country_code ?? "").toUpperCase();
  const email = String(body.email_address ?? "");
  if (!/^[A-Z]{2}$/.test(country)) return json(res, 400, { error: "address_country_code must be ISO alpha-2" });
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return json(res, 400, { error: "email_address is required" });

  const { registry } = deps.context();
  // The action is unauthenticated (see SECURITY.md), so it may only ever
  // create a record. Overwriting one would let anyone turn a frozen
  // investor's `rejected` back into `pending`, or change a pending
  // investor's residency.
  if (await registry.get(account)) return json(res, 200, { result: "no_further_action_required" });
  // Email is not stored: the register only needs residency to apply the policy.
  await registry.put({
    account,
    status: "pending",
    residency: country,
    updatedAt: new Date().toISOString(),
  });
  return json(res, 200, { result: "no_further_action_required", message: "submitted for review" });
}

export function serve(deps: ServerDeps, port: number) {
  const handler = makeHandler(deps);
  const server = createServer((req, res) => void handler(req, res));
  return new Promise<typeof server>((resolve) => server.listen(port, () => resolve(server)));
}

class BodyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyError(413, "body too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const type = req.headers["content-type"] ?? "";
  if (type.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  if (raw.length === 0) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new BodyError(400, "body must be a JSON object or form-encoded");
}

function send(res: ServerResponse, status: number, body: string, type = "text/plain") {
  res.writeHead(status, { "Content-Type": type });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: unknown) {
  send(res, status, JSON.stringify(body), "application/json");
}
