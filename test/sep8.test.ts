import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import { approve, LedgerUnavailable, sandwich, type Context, type Trustline } from "../src/sep8.js";
import { MemoryRegistry, type Investor } from "../src/registry.js";
import type { Policy } from "../src/policy.js";
import { Reservations } from "../src/reservations.js";

const NET = Networks.TESTNET;
const NOW = new Date("2027-03-01T12:00:00Z");
const nowS = Math.floor(NOW.getTime() / 1000);

const issuer = Keypair.random();
const dist = Keypair.random();
const alice = Keypair.random(); // UK resident, approved
const bob = Keypair.random(); // US resident, approved
const carol = Keypair.random(); // never onboarded
const dave = Keypair.random(); // onboarding pending
const erin = Keypair.random(); // approved but resident where the bond is not offered
const BOND = new Asset("KINB27", issuer.publicKey());
const USDC = new Asset("USDC", Keypair.random().publicKey());

const policy: Policy = {
  asset: { code: BOND.code, issuer: issuer.publicKey() },
  distributors: [dist.publicKey()],
  allowedResidency: ["GB", "US", "CA", "DE"],
  maxHolding: String(50_000n * 10_000_000n),
  lockupUntil: "2027-02-01T00:00:00Z",
  closedRegister: [{ period: 1, from: "2027-06-24T00:00:00Z", to: "2027-07-01T00:00:00Z" }],
  maxTxLifetimeSecs: 300,
  baseFee: 100,
  actionUrl: "https://bond.example/onboard",
};

const inv = (kp: Keypair, status: Investor["status"], residency: string): Investor => ({
  account: kp.publicKey(),
  status,
  residency,
  updatedAt: "2027-01-01T00:00:00Z",
});

const units = (n: number) => BigInt(n) * 10_000_000n;
const rest = (balance: bigint): Trustline => ({ balance, authorized: false, maintainLiabilities: true });

let lines: Map<string, Trustline | null>;
let ctx: Context;

beforeEach(() => {
  lines = new Map<string, Trustline | null>([
    [dist.publicKey(), rest(units(1_000_000))],
    [alice.publicKey(), rest(units(10_000))],
    [bob.publicKey(), rest(units(2_000))],
    [carol.publicKey(), rest(0n)],
    [dave.publicKey(), rest(units(100))],
    [erin.publicKey(), rest(units(100))],
  ]);
  ctx = {
    policy,
    registry: new MemoryRegistry([
      inv(alice, "approved", "GB"),
      inv(bob, "approved", "US"),
      inv(dave, "pending", "GB"),
      inv(erin, "approved", "NG"),
    ]),
    ledger: { trustline: async (a) => lines.get(a) ?? null },
    issuer,
    networkPassphrase: NET,
    now: NOW,
  };
});

function txFrom(
  src: Keypair | string,
  ops: ReturnType<typeof Operation.payment>[],
  opts: { memo?: Memo; maxTime?: number; fee?: string; seq?: bigint } = {},
): Transaction {
  const id = typeof src === "string" ? src : src.publicKey();
  const b = new TransactionBuilder(new Account(id, String((opts.seq ?? 42n) - 1n)), {
    fee: opts.fee ?? "100",
    networkPassphrase: NET,
    timebounds: { minTime: 0, maxTime: opts.maxTime ?? nowS + 3600 },
    ...(opts.memo ? { memo: opts.memo } : {}),
  });
  for (const op of ops) b.addOperation(op);
  return b.build();
}

const pay = (to: Keypair | string, amount: string, source?: string) =>
  Operation.payment({
    destination: typeof to === "string" ? to : to.publicKey(),
    asset: BOND,
    amount,
    ...(source ? { source } : {}),
  });

// sandwich() takes the decoded payment, as approve() has it after parsing.
const payRec = (to: Keypair, amount: string) =>
  ({ type: "payment", destination: to.publicKey(), asset: BOND, amount }) as const;

const parse = (x: string) => TransactionBuilder.fromXDR(x, NET) as Transaction;

describe("revising a plain payment", () => {
  it("wraps it in the five-op sandwich, signed by the issuer", async () => {
    const tx = txFrom(alice, [pay(bob, "125")], { memo: Memo.text("inv-7") });
    const r = await approve(tx.toXDR(), ctx);
    expect(r.status).toBe("revised");
    if (r.status !== "revised") return;
    const out = parse(r.tx);

    expect(out.source).toBe(alice.publicKey());
    expect(out.sequence).toBe(tx.sequence); // same sequence slot
    expect(Buffer.from(out.memo.value as Uint8Array).toString()).toBe("inv-7");
    expect(out.operations.map((o) => o.type)).toEqual([
      "setTrustLineFlags",
      "setTrustLineFlags",
      "payment",
      "setTrustLineFlags",
      "setTrustLineFlags",
    ]);
    const [o0, o1, o2, o3, o4] = out.operations as any[];
    expect([o0.trustor, o1.trustor, o3.trustor, o4.trustor]).toEqual([
      alice.publicKey(),
      bob.publicKey(),
      bob.publicKey(),
      alice.publicKey(),
    ]);
    for (const o of [o0, o1, o3, o4]) expect(o.source).toBe(issuer.publicKey());
    expect(o0.flags).toMatchObject({ authorized: true, authorizedToMaintainLiabilities: false });
    expect(o4.flags).toMatchObject({ authorized: false, authorizedToMaintainLiabilities: true });
    expect(o2.source).toBeUndefined();
    expect(o2.amount).toBe("125.0000000");

    expect(Number(out.fee)).toBe(5 * 100);
    expect(Number(out.timeBounds!.maxTime)).toBe(nowS + policy.maxTxLifetimeSecs);
    expect(out.signatures).toHaveLength(1);
    expect(issuer.verify(out.hash(), out.signatures[0]!.signature)).toBe(true);
  });

  it("keeps an earlier deadline the wallet asked for", async () => {
    const tx = txFrom(alice, [pay(bob, "1")], { maxTime: nowS + 60 });
    const r = await approve(tx.toXDR(), ctx);
    expect(r.status).toBe("revised");
    if (r.status === "revised") expect(Number(parse(r.tx).timeBounds!.maxTime)).toBe(nowS + 60);
  });

  it("keeps a higher per-op fee the wallet offered", async () => {
    const tx = txFrom(alice, [pay(bob, "1")], { fee: "1000" });
    const r = await approve(tx.toXDR(), ctx);
    if (r.status !== "revised") throw new Error(r.status);
    expect(Number(parse(r.tx).fee)).toBe(5 * 1000);
  });

  it("resolves muxed accounts to the base account for checks and flags", async () => {
    const bobMuxed = new MuxedAccount(new Account(bob.publicKey(), "0"), "42").accountId();
    const r = await approve(txFrom(alice, [pay(bobMuxed, "3")]).toXDR(), ctx);
    if (r.status !== "revised") throw new Error(JSON.stringify(r));
    const ops = parse(r.tx).operations as any[];
    expect(ops[1].trustor).toBe(bob.publicKey());
    expect(ops[2].destination).toBe(bobMuxed);
  });
});

describe("signing a sandwich the wallet sends back", () => {
  it("approves our own revision, signed by the investor, without a second issuer signature", async () => {
    const r = await approve(txFrom(alice, [pay(bob, "10")]).toXDR(), ctx);
    if (r.status !== "revised") throw new Error(r.status);
    const signed = parse(r.tx);
    signed.sign(alice);
    const r2 = await approve(signed.toXDR(), ctx);
    expect(r2.status).toBe("success");
    if (r2.status === "success") expect(parse(r2.tx).signatures).toHaveLength(2);
  });

  it("signs an unsigned sandwich a wallet built itself", async () => {
    const ops = sandwich(BOND, issuer.publicKey(), payRec(bob, "10"), alice.publicKey(), bob.publicKey());
    const b = new TransactionBuilder(new Account(alice.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: NET,
      timebounds: { minTime: 0, maxTime: nowS + 120 },
    });
    ops.forEach((o) => b.addOperation(o));
    const r = await approve(b.build().toXDR(), ctx);
    expect(r.status).toBe("success");
  });

  it("refuses a sandwich whose authorization ops were edited", async () => {
    // Swap op 0 to authorize carol instead of alice: if signed, the issuer
    // would be opening a trustline it never checked.
    const good = sandwich(BOND, issuer.publicKey(), payRec(bob, "10"), alice.publicKey(), bob.publicKey());
    const evil = Operation.setTrustLineFlags({
      trustor: carol.publicKey(),
      asset: BOND,
      flags: { authorized: true, authorizedToMaintainLiabilities: false },
      source: issuer.publicKey(),
    });
    const b = new TransactionBuilder(new Account(alice.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: NET,
      timebounds: { minTime: 0, maxTime: nowS + 120 },
    });
    [evil, good[1]!, good[2]!, good[3]!, good[4]!].forEach((o) => b.addOperation(o));
    const r = await approve(b.build().toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected" });
    if (r.status === "rejected") expect(r.error).toMatch(/operation 0/);
  });

  it("refuses a sandwich that stays valid too long", async () => {
    const ops = sandwich(BOND, issuer.publicKey(), payRec(bob, "10"), alice.publicKey(), bob.publicKey());
    const b = new TransactionBuilder(new Account(alice.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: NET,
      timebounds: { minTime: 0, maxTime: 0 },
    });
    ops.forEach((o) => b.addOperation(o));
    const r = await approve(b.build().toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected" });
  });
});

describe("what the issuer must never sign", () => {
  it("a transaction sourced by the issuer", async () => {
    const r = await approve(txFrom(issuer, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/issuer/) });
  });

  it("an extra op sourced by the issuer, even one that does not touch the bond", async () => {
    const drain = Operation.payment({
      destination: alice.publicKey(),
      asset: Asset.native(),
      amount: "9999",
      source: issuer.publicKey(),
    });
    const r = await approve(txFrom(alice, [pay(bob, "1"), drain]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected" });
  });

  it("a payment whose op source is the issuer", async () => {
    const r = await approve(txFrom(alice, [pay(bob, "1", issuer.publicKey())]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected" });
  });

  it("a DEX trade or path payment through the bond", async () => {
    const sell = Operation.manageSellOffer({ selling: BOND, buying: USDC, amount: "5", price: "1" });
    const path = Operation.pathPaymentStrictSend({
      sendAsset: USDC,
      sendAmount: "5",
      destination: bob.publicKey(),
      destAsset: USDC,
      destMin: "4",
      path: [BOND],
    });
    for (const op of [sell, path]) {
      const r = await approve(txFrom(alice, [op as any]).toXDR(), ctx);
      expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/single payment/) });
    }
  });

  it("two bond payments in one transaction", async () => {
    const r = await approve(txFrom(alice, [pay(bob, "1"), pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected" });
  });

  it("a fee bump, a malformed envelope, or a transaction for another asset", async () => {
    const inner = txFrom(alice, [pay(bob, "1")]);
    inner.sign(alice);
    const bump = TransactionBuilder.buildFeeBumpTransaction(alice, "1000", inner, NET);
    expect((await approve(bump.toXDR(), ctx)).status).toBe("rejected");
    expect((await approve("not-xdr", ctx)).status).toBe("rejected");
    const usdc = Operation.payment({ destination: bob.publicKey(), asset: USDC, amount: "1" });
    expect(await approve(txFrom(alice, [usdc]).toXDR(), ctx)).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/does not involve/),
    });
  });
});

describe("investor rules", () => {
  it("opening a trustline is approved unchanged", async () => {
    const tx = txFrom(carol, [Operation.changeTrust({ asset: BOND }) as any]);
    const r = await approve(tx.toXDR(), ctx);
    expect(r).toMatchObject({ status: "success", tx: tx.toXDR() });
  });

  it("an unknown sender is sent to onboarding", async () => {
    const r = await approve(txFrom(carol, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({
      status: "action_required",
      action_url: `${policy.actionUrl}?account=${carol.publicKey()}`,
      action_method: "POST",
      action_fields: ["address_country_code", "email_address"],
    });
  });

  it("a sender under review is told to wait", async () => {
    const r = await approve(txFrom(dave, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "pending", timeout: 3_600_000 });
  });

  it("a receiver gets the same refusal whatever the reason", async () => {
    const errors = new Set<string>();
    for (const to of [carol, dave, erin]) {
      const r = await approve(txFrom(alice, [pay(to, "1")]).toXDR(), ctx);
      expect(r.status).toBe("rejected");
      if (r.status === "rejected") errors.add(r.error);
    }
    expect(errors.size).toBe(1);
  });

  it("a sender resident outside the offering is refused", async () => {
    const r = await approve(txFrom(erin, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/sender/) });
  });

  it("investors cannot trade during lockup, but the distributor can sell to them", async () => {
    ctx.now = new Date("2027-01-15T00:00:00Z");
    const r = await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/secondary transfers/) });
    expect((await approve(txFrom(dist, [pay(bob, "1")]).toXDR(), ctx)).status).toBe("revised");
  });

  it("nobody moves the bond while the register is closed", async () => {
    ctx.now = new Date("2027-06-28T00:00:00Z");
    for (const src of [alice, dist]) {
      const r = await approve(txFrom(src, [pay(bob, "1")]).toXDR(), ctx);
      expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/register is closed/) });
    }
    ctx.now = new Date("2027-07-01T00:00:00Z"); // window end is exclusive
    expect((await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx)).status).toBe("revised");
  });

  it("a frozen trustline is never re-authorized by a sandwich", async () => {
    lines.set(bob.publicKey(), { balance: units(5), authorized: false, maintainLiabilities: false });
    const r = await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/not admitted/) });
    lines.set(alice.publicKey(), { balance: units(5), authorized: false, maintainLiabilities: false });
    lines.set(bob.publicKey(), rest(0n));
    const r2 = await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx);
    expect(r2).toMatchObject({ status: "rejected", error: expect.stringMatching(/sender's trustline/) });
  });

  it("missing trustlines and short balances are caught before signing", async () => {
    lines.set(bob.publicKey(), null);
    expect(await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx)).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/receiver has no/),
    });
    lines.set(bob.publicKey(), rest(0n));
    expect(await approve(txFrom(alice, [pay(bob, "10000.0000001")]).toXDR(), ctx)).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/less than/),
    });
  });

  it("the holding cap applies to investors, not the distributor", async () => {
    lines.set(bob.publicKey(), rest(units(49_999)));
    expect(await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx)).toMatchObject({ status: "revised" });
    expect(await approve(txFrom(alice, [pay(bob, "1.0000001")]).toXDR(), ctx)).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/limit/),
    });
    expect(await approve(txFrom(alice, [pay(dist, "5000")]).toXDR(), ctx)).toMatchObject({ status: "revised" });
  });

  it("paying yourself is refused", async () => {
    const r = await approve(txFrom(alice, [pay(alice, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/same account/) });
  });
});

describe("when the ledger can't be read", () => {
  const down = () => {
    ctx.ledger = {
      trustline: async () => {
        throw new LedgerUnavailable("horizon 503");
      },
    };
  };
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("an outage answers pending with a retry time, and is logged", async () => {
    down();
    const r = await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "pending", timeout: 30_000 });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("horizon 503"));
  });

  it("a refusal the register alone decides is never turned into pending", async () => {
    down();
    const r = await approve(txFrom(alice, [pay(erin, "1")]).toXDR(), ctx);
    expect(r).toMatchObject({ status: "rejected", error: expect.stringMatching(/receiver/) });
    const closed = { ...ctx, now: new Date("2027-06-25T00:00:00Z") };
    expect((await approve(txFrom(alice, [pay(bob, "1")]).toXDR(), closed)).status).toBe("rejected");
  });

  it("any other failure is still an error, not pending", async () => {
    ctx.ledger = {
      trustline: async () => {
        throw new Error("horizon 400 for G...");
      },
    };
    await expect(approve(txFrom(alice, [pay(bob, "1")]).toXDR(), ctx)).rejects.toThrow("horizon 400");
  });
});

describe("approvals that haven't settled yet", () => {
  // Bob holds 2,000 against a 50,000 cap. Sequence numbers are what Horizon would report.
  let held: Reservations;
  let seqs: Map<string, bigint>;
  const at = (secs: number) => ({ ...ctx, now: new Date(NOW.getTime() + secs * 1000) });
  const sell = (amount: string, seq: bigint, c: Context = ctx) =>
    approve(txFrom(dist, [pay(bob, amount)], { seq }).toXDR(), c);

  beforeEach(() => {
    held = new Reservations();
    seqs = new Map([[dist.publicKey(), 41n], [alice.publicKey(), 41n]]);
    ctx.reservations = held;
    ctx.ledger = {
      trustline: async (a) => lines.get(a) ?? null,
      sequence: async (a) => seqs.get(a) ?? null,
    };
  });

  it("two approvals that together pass the cap: the second is refused while the first is valid", async () => {
    expect((await sell("30000", 42n)).status).toBe("revised");
    const second = await sell("20000", 43n);
    expect(second).toMatchObject({ status: "rejected", error: expect.stringMatching(/not yet settled/) });
    // Each alone fits; it's only together that they don't.
    expect((await sell("20000", 43n, { ...ctx, reservations: new Reservations() })).status).toBe("revised");
  });

  it("an approval that expires unsubmitted stops counting", async () => {
    await sell("30000", 42n); // valid for maxTxLifetimeSecs = 300
    expect((await sell("20000", 43n, at(200))).status).toBe("rejected");
    expect((await sell("20000", 43n, at(300 + 31))).status).toBe("revised");
  });

  it("an approval that settles stops counting before it expires, and the balance takes over", async () => {
    await sell("30000", 42n);
    // It settles: dist's sequence reaches 42 and bob's trustline shows the 30,000.
    seqs.set(dist.publicKey(), 42n);
    lines.set(bob.publicKey(), rest(units(32_000)));
    expect(await sell("18000", 43n, at(10))).toMatchObject({ status: "revised" });
    expect(await sell("1", 44n, at(20))).toMatchObject({ status: "rejected" });
  });

  it("asking again for the same transaction replaces its reservation, not adds to it", async () => {
    expect((await sell("30000", 42n)).status).toBe("revised");
    expect((await sell("30000", 42n, at(5))).status).toBe("revised");
    expect(held.size).toBe(1);
  });

  it("sending back our own revision doesn't count against itself", async () => {
    const r = await sell("48000", 42n);
    expect(r.status).toBe("revised");
    if (r.status !== "revised") return;
    const signed = parse(r.tx);
    signed.sign(dist);
    expect((await approve(signed.toXDR(), at(5))).status).toBe("success");
  });

  it("a sender can't have more approved than they hold", async () => {
    // Alice holds 10,000; the receiver is a distributor, so no cap gets in the way.
    const out = (amount: string, seq: bigint) =>
      approve(txFrom(alice, [pay(dist, amount)], { seq }).toXDR(), ctx);
    expect((await out("6000", 42n)).status).toBe("revised");
    expect(await out("6000", 43n)).toMatchObject({ status: "rejected", error: expect.stringMatching(/sender/) });
    expect((await out("4000", 43n)).status).toBe("revised");
  });

  it("concurrent approvals can't both slip through", async () => {
    const results = await Promise.all([sell("30000", 42n), sell("30000", 43n), sell("30000", 44n)]);
    expect(results.filter((r) => r.status === "revised")).toHaveLength(1);
  });
});
