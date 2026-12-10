import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { PGlite } from "@electric-sql/pglite";
import { serve } from "../src/server.js";
import { PgRegistry } from "../src/pgRegistry.js";
import type { Policy } from "../src/policy.js";

const TOKEN = "t".repeat(40);
const issuer = Keypair.random();
const policy: Policy = {
  asset: { code: "KINB27", issuer: issuer.publicKey() },
  distributors: [],
  allowedResidency: ["GB", "US"],
  maxHolding: "1000",
  lockupUntil: "2020-01-01T00:00:00Z",
  closedRegister: [],
  maxTxLifetimeSecs: 300,
  baseFee: 100,
  actionUrl: "http://x/onboard",
};

let registry: PgRegistry;
const chain: { calls: string[]; fail: boolean } = { calls: [], fail: false };
let base = "";
let closers: (() => void)[] = [];

async function start(admin: boolean) {
  const s = await serve(
    {
      context: () => ({
        policy,
        registry,
        ledger: { trustline: async () => null },
        issuer,
        networkPassphrase: Networks.TESTNET,
        now: new Date(),
      }),
      toml: { networkPassphrase: Networks.TESTNET, approvalServer: "x", orgName: "x", name: "x", desc: "x" },
      ...(admin
        ? {
            admin: {
              token: TOKEN,
              setHolderState: async (account: string, action: "admit" | "freeze") => {
                chain.calls.push(`${action} ${account}`);
                if (chain.fail) throw Object.assign(new Error("tx failed"), { response: { data: { extras: { result_codes: { operations: ["op_no_trust"] } } } } });
                return "ab".repeat(32);
              },
            },
          }
        : {}),
    },
    0,
  );
  closers.push(() => s.close());
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  registry = await PgRegistry.open(new PGlite());
  base = await start(true);
}, 120_000);
afterAll(() => closers.forEach((c) => c()));

const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = TOKEN, ...rest } = init;
  return fetch(`${base}${path}`, {
    ...rest,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
};

describe("admin API", () => {
  it("is not there at all without a configured token", async () => {
    const plain = await start(false);
    expect((await fetch(`${plain}/admin/investors`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
  });

  it("refuses a missing or wrong token", async () => {
    expect((await call("/admin/investors", { token: null })).status).toBe(401);
    expect((await call("/admin/investors", { token: "wrong" })).status).toBe(401);
    expect((await call("/admin/investors", { token: TOKEN + "x" })).status).toBe(401);
  });

  it("onboarding, then approval: chain first, register second, both logged", async () => {
    const a = Keypair.random().publicKey();
    await fetch(`${base}/onboard?account=${a}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address_country_code: "GB", email_address: "a@b.co" }),
    });
    const pending = (await (await call("/admin/investors?status=pending")).json()) as { investors: { account: string }[] };
    expect(pending.investors.map((r) => r.account)).toContain(a);

    const r = await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "approve" }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "approved", tx: "ab".repeat(32) });
    expect(chain.calls).toContain(`admit ${a}`);
    expect(await registry.get(a)).toMatchObject({ status: "approved", residency: "GB" });

    const ev = (await (await call(`/admin/events?account=${a}`)).json()) as { events: { action: string; actor: string }[] };
    expect(ev.events.map((e) => `${e.action}/${e.actor}`)).toEqual(["approve/admin", "onboard/onboarding"]);
  });

  it("leaves the register alone when the on-chain change fails", async () => {
    const a = Keypair.random().publicKey();
    chain.fail = true;
    try {
      const r = await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "approve", residency: "US" }) });
      expect(r.status).toBe(409);
      expect(JSON.stringify(await r.json())).toMatch(/op_no_trust/);
      expect(await registry.get(a)).toBeUndefined();
    } finally {
      chain.fail = false;
    }
  });

  it("won't approve without an allowed residency", async () => {
    const a = Keypair.random().publicKey();
    const none = await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "approve" }) });
    expect(none.status).toBe(400);
    const ng = await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "approve", residency: "NG" }) });
    expect(ng.status).toBe(400);
    expect(await registry.get(a)).toBeUndefined();
  });

  it("freezes on-chain and in the register, and a later onboarding can't undo it", async () => {
    const a = Keypair.random().publicKey();
    await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "approve", residency: "GB" }) });
    const f = await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "freeze", note: "court order 17" }) });
    expect(await f.json()).toMatchObject({ status: "rejected" });
    expect(chain.calls).toContain(`freeze ${a}`);
    await fetch(`${base}/onboard?account=${a}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address_country_code: "US", email_address: "a@b.co" }),
    });
    expect(await registry.get(a)).toMatchObject({ status: "rejected", residency: "GB", note: "court order 17" });
  });

  it("rejects unknown actions and malformed accounts", async () => {
    const a = Keypair.random().publicKey();
    expect((await call(`/admin/investors/${a}`, { method: "POST", body: JSON.stringify({ action: "delete" }) })).status).toBe(400);
    expect((await call(`/admin/investors/GNOTANACCOUNT`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("paginates /admin/investors and /admin/events with limit and after cursors", async () => {
    const accounts = Array.from({ length: 5 }, () => Keypair.random().publicKey()).sort();
    for (const acc of accounts) {
      await fetch(`${base}/onboard?account=${acc}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address_country_code: "GB", email_address: "p@b.co" }),
      });
    }

    const seenInvestors: string[] = [];
    let afterInv: string | undefined;
    let invPages = 0;
    for (;;) {
      const q = new URLSearchParams({ limit: "2" });
      if (afterInv) q.set("after", afterInv);
      const res = await call(`/admin/investors?${q.toString()}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { investors: { account: string }[]; next?: string };
      expect(body.investors.length).toBeLessThanOrEqual(2);
      seenInvestors.push(...body.investors.map((r) => r.account));
      invPages++;
      if (!body.next) break;
      afterInv = body.next;
    }
    expect(invPages).toBeGreaterThanOrEqual(3);
    expect(new Set(seenInvestors).size).toBe(seenInvestors.length);
    for (const acc of accounts) expect(seenInvestors).toContain(acc);

    const seenEventIds: number[] = [];
    let afterEv: string | undefined;
    let evPages = 0;
    for (;;) {
      const q = new URLSearchParams({ limit: "3" });
      if (afterEv) q.set("after", afterEv);
      const res = await call(`/admin/events?${q.toString()}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { events: { id: number }[]; next?: string };
      expect(body.events.length).toBeLessThanOrEqual(3);
      seenEventIds.push(...body.events.map((e) => e.id));
      evPages++;
      if (!body.next) break;
      afterEv = body.next;
    }
    expect(evPages).toBeGreaterThanOrEqual(2);
    expect(new Set(seenEventIds).size).toBe(seenEventIds.length);
    for (let i = 1; i < seenEventIds.length; i++) {
      expect(seenEventIds[i]!).toBeLessThan(seenEventIds[i - 1]!);
    }
  });

  it("does not let browsers send the admin token cross-origin", async () => {
    const pre = await fetch(`${base}/admin/investors`, { method: "OPTIONS" });
    expect(pre.headers.get("access-control-allow-headers")).not.toMatch(/authorization/i);
  });
});
