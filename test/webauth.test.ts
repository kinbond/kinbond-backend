import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { Keypair, Networks, Transaction, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { signJwt, verifyJwt } from "../src/jwt.js";
import { AuthError, challenge, token, type WebAuthConfig } from "../src/webauth.js";
import { serve } from "../src/server.js";
import { MemoryRegistry } from "../src/registry.js";
import type { Policy } from "../src/policy.js";

const NET = Networks.TESTNET;
const SECRET = "s".repeat(40);
const serverKey = Keypair.random();

/** Accounts "on chain" for the test: signers and medium threshold. */
const chain = new Map<string, { signers: { key: string; weight: number; type: string }[]; medThreshold: number }>();

const cfg: WebAuthConfig = {
  signingKey: serverKey,
  jwtSecret: SECRET,
  networkPassphrase: NET,
  homeDomain: "bond.example",
  webAuthDomain: "bond.example",
  endpoint: "https://bond.example/auth",
  accountSigners: async (a) => (chain.get(a) as never) ?? null,
};

const sign = (xdr: string, ...kps: Keypair[]) => {
  const tx = TransactionBuilder.fromXDR(xdr, NET) as Transaction;
  kps.forEach((k) => tx.sign(k));
  return tx.toXDR();
};

afterEach(() => vi.useRealTimers());

describe("jwt", () => {
  const claims = { iss: "i", sub: "G", iat: 1, exp: 2_000_000_000, jti: "x" };
  it("round-trips and rejects tampering, other secrets, other issuers and expiry", () => {
    const t = signJwt(claims, SECRET);
    expect(verifyJwt(t, SECRET, "i")?.sub).toBe("G");
    const [h, p, s] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: "EVIL" })).toString("base64url");
    expect(verifyJwt(`${h}.${forged}.${s}`, SECRET, "i")).toBeNull();
    expect(verifyJwt(t, "t".repeat(40), "i")).toBeNull();
    expect(verifyJwt(t, SECRET, "other")).toBeNull();
    expect(verifyJwt(signJwt({ ...claims, exp: 10 }, SECRET), SECRET, "i", 11)).toBeNull();
    expect(verifyJwt(`${h}.${p}`, SECRET, "i")).toBeNull();
  });

  it('refuses alg "none"', () => {
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    expect(verifyJwt(`${none}.${body}.`, SECRET, "i")).toBeNull();
  });
});

describe("SEP-10 challenge and token", () => {
  it("builds a sequence-0 challenge signed by the auth key, never submittable", () => {
    const user = Keypair.random();
    const tx = TransactionBuilder.fromXDR(challenge(cfg, user.publicKey()), NET) as Transaction;
    expect(tx.sequence).toBe("0");
    expect(tx.source).toBe(serverKey.publicKey());
    expect(serverKey.verify(tx.hash(), tx.signatures[0]!.signature)).toBe(true);
    const read = WebAuth.readChallengeTx(tx.toXDR(), serverKey.publicKey(), NET, "bond.example", "bond.example");
    expect(read.clientAccountID).toBe(user.publicKey());
  });

  it("issues a token to the master key of an account that doesn't exist yet", async () => {
    const user = Keypair.random();
    const r = await token(cfg, sign(challenge(cfg, user.publicKey()), user));
    expect(r.account).toBe(user.publicKey());
    expect(verifyJwt(r.token, SECRET, cfg.endpoint)?.sub).toBe(user.publicKey());
  });

  it("refuses an unsigned challenge, someone else's signature, and another server's challenge", async () => {
    const user = Keypair.random();
    const c = challenge(cfg, user.publicKey());
    await expect(token(cfg, c)).rejects.toThrow(AuthError);
    await expect(token(cfg, sign(c, Keypair.random()))).rejects.toThrow(AuthError);
    const other = { ...cfg, signingKey: Keypair.random() };
    await expect(token(cfg, sign(challenge(other, user.publicKey()), user))).rejects.toThrow(AuthError);
  });

  it("refuses an expired challenge", async () => {
    const user = Keypair.random();
    const signed = sign(challenge(cfg, user.publicKey()), user);
    // Just past the stated 5-minute expiry: inside the SDK's own 5-minute grace period, so
    // this is our stricter check refusing it.
    await expect(token(cfg, signed, Math.floor(Date.now() / 1000) + 301)).rejects.toThrow(/expired/);
    // And well past the grace period, the SDK refuses it too.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 15 * 60 * 1000);
    await expect(token(cfg, signed)).rejects.toThrow(AuthError);
  });

  it("requires a multisig account's medium threshold, not just one signer", async () => {
    const a = Keypair.random();
    const b = Keypair.random();
    const acct = Keypair.random();
    chain.set(acct.publicKey(), {
      medThreshold: 2,
      signers: [
        { key: acct.publicKey(), weight: 0, type: "ed25519_public_key" },
        { key: a.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: b.publicKey(), weight: 1, type: "ed25519_public_key" },
      ],
    });
    const c = challenge(cfg, acct.publicKey());
    await expect(token(cfg, sign(c, a))).rejects.toThrow(AuthError);
    // The master key has weight 0 here, so it alone proves nothing either.
    await expect(token(cfg, sign(c, acct))).rejects.toThrow(AuthError);
    expect((await token(cfg, sign(c, a, b))).account).toBe(acct.publicKey());
  });
});

describe("over HTTP", () => {
  const issuer = Keypair.random();
  const registry = new MemoryRegistry();
  const policy: Policy = {
    asset: { code: "KINB27", issuer: issuer.publicKey() },
    distributors: [],
    allowedResidency: ["GB"],
    maxHolding: "1",
    lockupUntil: "2020-01-01T00:00:00Z",
    closedRegister: [],
    maxTxLifetimeSecs: 300,
    baseFee: 100,
    actionUrl: "x",
  };
  let base = "";
  let close = () => {};
  beforeAll(async () => {
    const s = await serve(
      {
        context: () => ({ policy, registry, ledger: { trustline: async () => null }, issuer, networkPassphrase: NET, now: new Date() }),
        toml: { networkPassphrase: NET, approvalServer: "x", orgName: "x", name: "x", desc: "x", webAuthEndpoint: cfg.endpoint, signingKey: serverKey.publicKey() },
        webAuth: cfg,
      },
      0,
    );
    base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    close = () => s.close();
  });
  afterAll(() => close());

  const onboard = (account: string, tok?: string) =>
    fetch(`${base}/onboard?account=${account}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
      body: JSON.stringify({ address_country_code: "GB", email_address: "a@b.co" }),
    });

  async function login(kp: Keypair): Promise<string> {
    const c = (await (await fetch(`${base}/auth?account=${kp.publicKey()}`)).json()) as { transaction: string; network_passphrase: string };
    expect(c.network_passphrase).toBe(NET);
    const r = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: sign(c.transaction, kp) }) });
    expect(r.status).toBe(200);
    return ((await r.json()) as { token: string }).token;
  }

  it("publishes the auth endpoint and signing key in stellar.toml", async () => {
    const t = await (await fetch(`${base}/.well-known/stellar.toml`)).text();
    expect(t).toContain(`WEB_AUTH_ENDPOINT = "${cfg.endpoint}"`);
    expect(t).toContain(`SIGNING_KEY = "${serverKey.publicKey()}"`);
  });

  it("onboarding needs a token for exactly that account", async () => {
    const alice = Keypair.random();
    const mallory = Keypair.random();
    expect((await onboard(alice.publicKey())).status).toBe(401);
    const malloryToken = await login(mallory);
    expect((await onboard(alice.publicKey(), malloryToken)).status).toBe(401);
    expect(await registry.get(alice.publicKey())).toBeUndefined();
    const aliceToken = await login(alice);
    expect((await onboard(alice.publicKey(), aliceToken)).status).toBe(200);
    expect(await registry.get(alice.publicKey())).toMatchObject({ status: "pending" });
  });

  it("answers bad requests with 400, not 500", async () => {
    expect((await fetch(`${base}/auth?account=nope`)).status).toBe(400);
    expect((await fetch(`${base}/auth?account=${Keypair.random().publicKey()}&memo=1`)).status).toBe(400);
    const bad = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: "AAAA" }) });
    expect(bad.status).toBe(400);
  });

  it("lets browsers send Authorization to /onboard but not to /admin", async () => {
    const pre = await fetch(`${base}/onboard`, { method: "OPTIONS" });
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
    const adm = await fetch(`${base}/admin/investors`, { method: "OPTIONS" });
    expect(adm.headers.get("access-control-allow-headers")).not.toMatch(/Authorization/);
  });
});
