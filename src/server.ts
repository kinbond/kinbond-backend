// HTTP surface: SEP-8 /tx-approve, the onboarding action, and stellar.toml.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { approve, type Context } from "./sep8.js";
import { stellarToml, type TomlInfo } from "./toml.js";
import type { CouponFile } from "./coupons.js";
import { AuthError, authenticatedAccount, challenge, token, type WebAuthConfig } from "./webauth.js";

const MAX_BODY = 64 * 1024;

export interface ServerDeps {
  /** Builds a fresh context per request so `now` is current. */
  context: () => Context;
  toml: TomlInfo;
  /** Published coupon snapshots, so wallets can fetch a holder's proof. */
  coupons?: CouponStore;
  /** Operator API. Without it every /admin route answers 404. */
  admin?: AdminDeps;
  /**
   * SEP-10. With it, /auth issues tokens and onboarding requires one for the account
   * being onboarded. Without it /auth answers 404 and onboarding is open (local work).
   */
  webAuth?: WebAuthConfig;
}

export interface AdminDeps {
  /** Bearer token the operator CLI sends. At least 32 characters. */
  token: string;
  /** Admit (resting state) or freeze a trustline on-chain; resolves to the tx hash. */
  setHolderState(account: string, action: "admit" | "freeze"): Promise<string>;
}

export interface CouponStore {
  periods(): Promise<number[]>;
  get(period: number): Promise<CouponFile | undefined>;
}

export function makeHandler(deps: ServerDeps) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // SEP-1 and SEP-8 both expect browser wallets to call these directly.
    res.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const url = new URL(req.url ?? "/", "http://local");
      // Browser wallets send a SEP-10 token to /onboard, so it may carry Authorization.
      // /admin may not: the operator CLI isn't a browser, and no web page should be able
      // to drive the admin API with a token it somehow holds.
      res.setHeader(
        "Access-Control-Allow-Headers",
        url.pathname.startsWith("/admin/") ? "Content-Type" : "Content-Type, Authorization",
      );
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
      if (url.pathname.startsWith("/admin/")) return admin(deps, req, url, res);
      if (url.pathname === "/auth") return auth(deps, req, url, res);
      if (req.method === "POST" && url.pathname === "/onboard") {
        return onboard(deps, req, url, await readBody(req), res);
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
  req: IncomingMessage,
  url: URL,
  body: Record<string, unknown>,
  res: ServerResponse,
) {
  const account = url.searchParams.get("account") ?? "";
  if (!StrKey.isValidEd25519PublicKey(account)) {
    return json(res, 400, { error: "account query parameter must be a G... address" });
  }
  // With SEP-10 on, only the account's own key holder may onboard it.
  if (deps.webAuth && authenticatedAccount(deps.webAuth, req.headers.authorization) !== account) {
    return json(res, 401, { error: "authenticate this account with SEP-10 (GET /auth) and send the token" });
  }
  const country = String(body.address_country_code ?? "").toUpperCase();
  const email = String(body.email_address ?? "");
  if (!/^[A-Z]{2}$/.test(country)) return json(res, 400, { error: "address_country_code must be ISO alpha-2" });
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return json(res, 400, { error: "email_address is required" });

  const { registry } = deps.context();
  // The action is unauthenticated (see SECURITY.md), so it may only ever create a record,
  // atomically. Overwriting one would let anyone turn a frozen investor's `rejected` back
  // into `pending`, or change a pending investor's residency. Email is not stored: the
  // register only needs residency to apply the policy.
  await registry.create(
    { account, status: "pending", residency: country, updatedAt: new Date().toISOString() },
    "onboarding",
  );
  // Same answer whether or not a record already existed: no oracle for who is registered.
  return json(res, 200, { result: "no_further_action_required", message: "submitted for review" });
}

/** SEP-10: GET a challenge for ?account=, POST it back signed for a token. */
async function auth(deps: ServerDeps, req: IncomingMessage, url: URL, res: ServerResponse) {
  const w = deps.webAuth;
  if (!w) return json(res, 404, { error: "not found" });
  if (req.method === "GET") {
    const account = url.searchParams.get("account") ?? "";
    if (!StrKey.isValidEd25519PublicKey(account)) {
      return json(res, 400, { error: "account must be a G... address (muxed accounts and memos are not supported)" });
    }
    if (url.searchParams.has("memo") || url.searchParams.has("client_domain")) {
      return json(res, 400, { error: "memo and client_domain are not supported" });
    }
    return json(res, 200, { transaction: challenge(w, account), network_passphrase: w.networkPassphrase });
  }
  if (req.method === "POST") {
    const body = await readBody(req);
    if (typeof body.transaction !== "string") return json(res, 400, { error: "missing transaction" });
    try {
      return json(res, 200, { token: (await token(w, body.transaction)).token });
    } catch (e) {
      if (e instanceof AuthError) return json(res, 400, { error: e.message });
      throw e;
    }
  }
  return json(res, 405, { error: "method not allowed" });
}

const digest = (s: string) => createHash("sha256").update(s).digest();

function authorized(deps: AdminDeps, req: IncomingMessage): boolean {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  // Comparing digests keeps the comparison constant-time whatever the input length.
  return !!m && timingSafeEqual(digest(m[1]!), digest(deps.token));
}

/**
 * Operator API: list the register, approve or freeze an investor, read the audit log.
 * Approve and freeze change the trustline on-chain first and only then the register, so
 * the register never claims a state the chain doesn't have. Browsers can't call it: the
 * CORS preflight doesn't allow the Authorization header.
 */
async function admin(deps: ServerDeps, req: IncomingMessage, url: URL, res: ServerResponse) {
  const a = deps.admin;
  if (!a) return json(res, 404, { error: "not found" });
  if (!authorized(a, req)) return json(res, 401, { error: "unauthorized" });
  const { registry, policy } = deps.context();

  const parseLimit = (raw: string | null, fallback = 100): number => {
    if (raw === null || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(Math.trunc(n), 1), 500);
  };
  if (req.method === "GET" && url.pathname === "/admin/investors") {
    const status = url.searchParams.get("status") ?? undefined;
    const limit = parseLimit(url.searchParams.get("limit"), 100);
    const after = url.searchParams.get("after") ?? undefined;
    if (registry.allPage) {
      return json(res, 200, await registry.allPage({ status, limit, after }));
    }
    let rows = (await registry.all())
      .filter((r) => !status || r.status === status)
      .sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
    if (after) rows = rows.filter((r) => r.account > after);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return json(res, 200, {
      investors: page,
      ...(hasMore && page.length > 0 ? { next: page[page.length - 1]!.account } : {}),
    });
  }
  if (req.method === "GET" && url.pathname === "/admin/events") {
    if (!registry.events) return json(res, 501, { error: "this register keeps no audit log" });
    const account = url.searchParams.get("account") ?? undefined;
    const limit = parseLimit(url.searchParams.get("limit"), 100);
    const afterRaw = url.searchParams.get("after");
    const after = afterRaw !== null && afterRaw !== "" && Number.isInteger(Number(afterRaw)) ? Number(afterRaw) : undefined;
    const rows = await registry.events(account, limit + 1, after);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return json(res, 200, {
      events: page,
      ...(hasMore && page.length > 0 ? { next: String(page[page.length - 1]!.id) } : {}),
    });
  }
  const m = /^\/admin\/investors\/(G[A-Z2-7]{55})$/.exec(url.pathname);
  if (req.method === "POST" && m && StrKey.isValidEd25519PublicKey(m[1]!)) {
    const account = m[1]!;
    const body = await readBody(req);
    const action = body.action;
    if (action !== "approve" && action !== "freeze") {
      return json(res, 400, { error: 'action must be "approve" or "freeze"' });
    }
    const prev = await registry.get(account);
    const residency = String(body.residency ?? prev?.residency ?? "").toUpperCase();
    if (action === "approve" && !/^[A-Z]{2}$/.test(residency)) {
      return json(res, 400, { error: "approving needs a residency (ISO alpha-2), and none is on file" });
    }
    if (action === "approve" && !policy.allowedResidency.includes(residency)) {
      return json(res, 400, { error: `residency ${residency} is not allowed by the policy` });
    }
    const note = typeof body.note === "string" ? body.note.slice(0, 500) : undefined;
    let tx: string;
    try {
      tx = await a.setHolderState(account, action === "approve" ? "admit" : "freeze");
    } catch (e) {
      const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data?.extras?.result_codes;
      return json(res, 409, {
        error: "the trustline change failed on-chain, so the register was not changed",
        detail: codes ?? (e as Error).message,
      });
    }
    await registry.put(
      {
        account,
        status: action === "approve" ? "approved" : "rejected",
        residency,
        updatedAt: new Date().toISOString(),
        note: note ?? `${action} tx ${tx}`,
      },
      "admin",
    );
    return json(res, 200, { account, status: action === "approve" ? "approved" : "rejected", tx });
  }
  return json(res, 404, { error: "not found" });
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
