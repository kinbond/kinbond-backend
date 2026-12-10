import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { serve } from "../src/server.js";
import { checkHorizon } from "../src/horizon.js";
import { MemoryRegistry } from "../src/registry.js";
import type { Policy } from "../src/policy.js";

const issuer = Keypair.random();
const alice = Keypair.random();
const policy: Policy = {
  asset: { code: "KINB27", issuer: issuer.publicKey() },
  distributors: [],
  allowedResidency: ["GB"],
  maxHolding: "1000000000000",
  lockupUntil: "2020-01-01T00:00:00Z",
  closedRegister: [],
  maxTxLifetimeSecs: 300,
  baseFee: 100,
  actionUrl: "http://x/onboard",
};
const registry = new MemoryRegistry();
const HOLDER = Keypair.random().publicKey();
const COUPONS = {
  contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  period: 1,
  recordLedger: 10,
  root: "ab".repeat(32),
  total: "300",
  terms: { couponBps: 600, periodsPerYear: 2 },
  claims: [{ holder: HOLDER, amount: "300", proof: ["cd".repeat(32)] }],
  excluded: [],
};
let base = "";
let close = () => {};

beforeAll(async () => {
  const s = await serve(
    {
      context: () => ({
        policy,
        registry,
        ledger: { trustline: async () => ({ balance: 10n ** 12n, authorized: false, maintainLiabilities: true }) },
        issuer,
        networkPassphrase: Networks.TESTNET,
        now: new Date(),
      }),
      toml: { networkPassphrase: Networks.TESTNET, approvalServer: "http://x/tx-approve", orgName: "T", name: "T", desc: "T" },
      coupons: {
        periods: async () => [1],
        get: async (p) => (p === 1 ? COUPONS : undefined),
      },
    },
    0,
  );
  base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  close = () => s.close();
});
afterAll(() => close());

const payTx = () =>
  new TransactionBuilder(new Account(alice.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.payment({ destination: Keypair.random().publicKey(), asset: new Asset("KINB27", issuer.publicKey()), amount: "1" }),
    )
    .setTimeout(60)
    .build()
    .toXDR();

describe("http", () => {
  it("serves stellar.toml marking the asset regulated, with CORS", async () => {
    const r = await fetch(`${base}/.well-known/stellar.toml`);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const t = await r.text();
    expect(t).toContain("regulated = true");
    expect(t).toContain('approval_server = "http://x/tx-approve"');
    expect(t).toContain(`issuer = "${issuer.publicKey()}"`);
  });

  it("onboarding records a pending investor, then /tx-approve says pending", async () => {
    const first = await fetch(`${base}/tx-approve`, { method: "POST", body: JSON.stringify({ tx: payTx() }) });
    const a = (await first.json()) as { status: string; action_url: string };
    expect(a.status).toBe("action_required");

    const ob = await fetch(a.action_url.replace("http://x", base), {
      method: "POST",
      body: JSON.stringify({ address_country_code: "gb", email_address: "a@example.org" }),
    });
    expect(await ob.json()).toMatchObject({ result: "no_further_action_required" });
    const row = await registry.get(alice.publicKey());
    expect(row).toMatchObject({ status: "pending", residency: "GB" });
    expect(JSON.stringify(row)).not.toContain("a@example.org");

    const form = await fetch(`${base}/tx-approve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tx: payTx() }),
    });
    expect(form.status).toBe(200);
    expect(await form.json()).toMatchObject({ status: "pending" });
  });

  it("returns 400 for rejections and malformed bodies", async () => {
    const r = await fetch(`${base}/tx-approve`, { method: "POST", body: JSON.stringify({ tx: "AAAA" }) });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ status: "rejected" });
    expect((await fetch(`${base}/tx-approve`, { method: "POST", body: "[1]" })).status).toBe(400);
    expect((await fetch(`${base}/tx-approve`, { method: "POST", body: "x".repeat(70_000) })).status).toBe(413);
  });

  it("onboarding never overwrites an existing record", async () => {
    const frozen = Keypair.random().publicKey();
    await registry.put({ account: frozen, status: "rejected", residency: "GB", updatedAt: "t" });
    const r = await fetch(`${base}/onboard?account=${frozen}`, {
      method: "POST",
      body: JSON.stringify({ address_country_code: "US", email_address: "x@y.z" }),
    });
    expect(r.status).toBe(200);
    expect(await registry.get(frozen)).toMatchObject({ status: "rejected", residency: "GB", updatedAt: "t" });
  });

  it("rejects onboarding for a bad account or country", async () => {
    expect((await fetch(`${base}/onboard?account=nope`, { method: "POST", body: "{}" })).status).toBe(400);
    const r = await fetch(`${base}/onboard?account=${Keypair.random().publicKey()}`, {
      method: "POST",
      body: JSON.stringify({ address_country_code: "Britain", email_address: "a@b.c" }),
    });
    expect(r.status).toBe(400);
  });

  it("keeps plain /health cheap and checks dependencies on /health?deep=1", async () => {
    const plain = await fetch(`${base}/health`);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ ok: true });

    let horizonStatus = 200;
    const horizonStub = createServer((_req, res) => {
      res.writeHead(horizonStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ history_latest_ledger: 1 }));
    });
    await new Promise<void>((resolve) => horizonStub.listen(0, () => resolve()));
    const horizonUrl = `http://127.0.0.1:${(horizonStub.address() as AddressInfo).port}`;

    let registerHealthy = true;
    const s2 = await serve(
      {
        context: () => ({
          policy,
          registry,
          ledger: { trustline: async () => null },
          issuer,
          networkPassphrase: Networks.TESTNET,
          now: new Date(),
        }),
        toml: { networkPassphrase: Networks.TESTNET, approvalServer: "http://x/tx-approve", orgName: "T", name: "T", desc: "T" },
        health: {
          register: async () => {
            if (!registerHealthy) throw new Error("db down");
            return true;
          },
          horizon: () => checkHorizon(horizonUrl, 1000),
        },
      },
      0,
    );
    try {
      const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
      const healthy = await fetch(`${b2}/health?deep=1`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ ok: true, register: true, horizon: true });

      registerHealthy = false;
      const badReg = await fetch(`${b2}/health?deep=1`);
      expect(badReg.status).toBe(503);
      expect(await badReg.json()).toEqual({ ok: false, register: false, horizon: true });

      registerHealthy = true;
      horizonStatus = 500;
      const badHorizon = await fetch(`${b2}/health?deep=1`);
      expect(badHorizon.status).toBe(503);
      expect(await badHorizon.json()).toEqual({ ok: false, register: true, horizon: false });
    } finally {
      s2.close();
      horizonStub.close();
    }
  });

  it("serves coupon snapshots, whole or for one holder", async () => {
    expect(await (await fetch(`${base}/coupons`)).json()).toEqual({ periods: [1] });
    expect(await (await fetch(`${base}/coupons/1`)).json()).toMatchObject({ root: COUPONS.root, claims: COUPONS.claims });
    const one = (await (await fetch(`${base}/coupons/1?holder=${HOLDER}`)).json()) as Record<string, unknown>;
    expect(one).toMatchObject({ period: 1, root: COUPONS.root, claim: COUPONS.claims[0] });
    expect(one).not.toHaveProperty("claims");
    expect((await fetch(`${base}/coupons/2`)).status).toBe(404);
    expect((await fetch(`${base}/coupons/1?holder=${Keypair.random().publicKey()}`)).status).toBe(404);
  });
});
