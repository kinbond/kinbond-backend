// The package on its own, for an asset that isn't a bond: a regulated stablecoin whose
// issuer keeps an allowlist and a per-account limit. Nothing here comes from Kinbond.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  actionRequired,
  approve,
  LedgerUnavailable,
  rejected,
  Reservations,
  type ApprovalConfig,
  type Transfer,
  type TransferRule,
  type Trustline,
} from "../src/index.js";

const NET = Networks.TESTNET;
const NOW = new Date("2027-05-01T09:00:00Z");
const nowS = Math.floor(NOW.getTime() / 1000);

const issuer = Keypair.random();
const ana = Keypair.random();
const ben = Keypair.random();
const stranger = Keypair.random();
const RUSD = new Asset("RUSD", issuer.publicKey());

const units = (n: number) => BigInt(n) * 10_000_000n;
const rest = (balance: bigint): Trustline => ({ balance, authorized: false, maintainLiabilities: true });

let lines: Map<string, Trustline>;
let allowlist: Set<string>;
let cfg: ApprovalConfig;

const onAllowlist: TransferRule = ({ from, to }) =>
  !allowlist.has(from)
    ? actionRequired("verify your identity first", `https://rusd.example/kyc?account=${from}`, ["email_address"])
    : !allowlist.has(to)
      ? rejected("receiver is not on the allowlist")
      : null;

beforeEach(() => {
  lines = new Map([
    [ana.publicKey(), rest(units(500))],
    [ben.publicKey(), rest(units(100))],
    [stranger.publicKey(), rest(0n)],
  ]);
  allowlist = new Set([ana.publicKey(), ben.publicKey()]);
  cfg = {
    asset: { code: RUSD.code, issuer: issuer.publicKey() },
    signer: issuer,
    networkPassphrase: NET,
    ledger: { trustline: async (a) => lines.get(a) ?? null },
    rules: [onAllowlist],
    maxTxLifetimeSecs: 120,
    baseFee: 100,
  };
});

function tx(from: Keypair | MuxedAccount, ops: ReturnType<typeof Operation.payment>[], seq = "100"): Transaction {
  const source = from instanceof MuxedAccount ? from : new Account(from.publicKey(), seq);
  const b = new TransactionBuilder(source, { fee: "100", networkPassphrase: NET }).setTimeout(0);
  for (const op of ops) b.addOperation(op);
  return b.build();
}
const pay = (to: Keypair | string, amount: string, asset = RUSD) =>
  Operation.payment({ destination: typeof to === "string" ? to : to.publicKey(), asset, amount });

describe("a regulated asset that isn't a bond", () => {
  it("wraps an allowed payment in the issuer's authorization sandwich", async () => {
    const r = await approve(tx(ana, [pay(ben, "40")]).toXDR(), cfg, NOW);
    expect(r.status).toBe("revised");
    if (r.status !== "revised") return;
    const revised = TransactionBuilder.fromXDR(r.tx, NET) as Transaction;
    expect(revised.operations.map((o) => o.type)).toEqual([
      "setTrustLineFlags",
      "setTrustLineFlags",
      "payment",
      "setTrustLineFlags",
      "setTrustLineFlags",
    ]);
    expect(revised.sequence).toBe("101"); // the wallet's own sequence number
    expect(Number(revised.timeBounds!.maxTime)).toBe(nowS + 120);
    expect(issuer.verify(revised.hash(), revised.signatures[0]!.signature)).toBe(true);
  });

  it("passes on what a rule answers", async () => {
    const r = await approve(tx(stranger, [pay(ben, "1")]).toXDR(), cfg, NOW);
    expect(r).toEqual({
      status: "action_required",
      message: "verify your identity first",
      action_url: `https://rusd.example/kyc?account=${stranger.publicKey()}`,
      action_method: "POST",
      action_fields: ["email_address"],
    });
    expect(await approve(tx(ana, [pay(stranger, "1")]).toXDR(), cfg, NOW)).toEqual(
      rejected("receiver is not on the allowlist"),
    );
  });

  it("runs rules in order, stops at the first refusal, and gives them G accounts", async () => {
    const seen: Transfer[] = [];
    const first: TransferRule = (t) => (seen.push(t), null);
    const second: TransferRule = async () => rejected("second says no");
    const third = vi.fn<TransferRule>(() => null);
    cfg.rules = [first, second, third];
    const muxedBen = new MuxedAccount(new Account(ben.publicKey(), "0"), "7").accountId();
    const muxedAna = new MuxedAccount(new Account(ana.publicKey(), "99"), "3");
    const r = await approve(tx(muxedAna, [pay(muxedBen, "2.5")]).toXDR(), cfg, NOW);
    expect(r).toEqual(rejected("second says no"));
    expect(third).not.toHaveBeenCalled();
    expect(seen).toEqual([{ from: ana.publicKey(), to: ben.publicKey(), amount: 25_000_000n }]);
  });

  it("has no holding limit unless one is given, and applies it per account", async () => {
    expect((await approve(tx(ana, [pay(ben, "400")]).toXDR(), cfg, NOW)).status).toBe("revised");
    cfg.holdingLimit = (a) => (a === ben.publicKey() ? units(150) : null);
    expect(await approve(tx(ana, [pay(ben, "60")]).toXDR(), cfg, NOW)).toEqual(
      rejected("receiver would hold more than the 150.0000000 RUSD limit"),
    );
    expect((await approve(tx(ben, [pay(ana, "60")]).toXDR(), cfg, NOW)).status).toBe("revised");
  });

  it("counts approvals that haven't settled only when given reservations", async () => {
    cfg.holdingLimit = () => units(150);
    const twice = async () => [
      await approve(tx(ana, [pay(ben, "30")], "100").toXDR(), cfg, NOW),
      await approve(tx(ana, [pay(ben, "30")], "101").toXDR(), cfg, NOW),
    ];
    expect((await twice()).map((r) => r.status)).toEqual(["revised", "revised"]);
    cfg.reservations = new Reservations();
    const [a, b] = await twice();
    expect(a!.status).toBe("revised");
    expect(b).toEqual(
      rejected(
        "receiver would hold more than the 150.0000000 RUSD limit, counting transfers already approved but not yet settled",
      ),
    );
  });

  it("answers pending when the ledger can't be read, and reports it", async () => {
    const warn = vi.fn();
    cfg.warn = warn;
    cfg.ledger = {
      trustline: async () => {
        throw new LedgerUnavailable("horizon 503");
      },
    };
    const r = await approve(tx(ana, [pay(ben, "1")]).toXDR(), cfg, NOW);
    expect(r).toMatchObject({ status: "pending", timeout: 30_000 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("horizon 503"));
  });

  it("signs a sandwich sent back to it once, and refuses one it didn't build", async () => {
    const first = await approve(tx(ana, [pay(ben, "5")]).toXDR(), cfg, NOW);
    if (first.status !== "revised") throw new Error(first.status);
    const back = await approve(first.tx, cfg, NOW);
    expect(back.status).toBe("success");
    if (back.status === "success") {
      expect((TransactionBuilder.fromXDR(back.tx, NET) as Transaction).signatures).toHaveLength(1);
    }

    // The same sandwich, but leaving the sender's trustline open afterwards.
    const signed = TransactionBuilder.fromXDR(first.tx, NET) as Transaction;
    const env = signed.toEnvelope();
    if (env.type !== "envelopeTypeTx") throw new Error(env.type);
    const ops = env.value.tx.operations;
    ops[4] = Operation.setTrustLineFlags({
      trustor: ana.publicKey(),
      asset: RUSD,
      flags: { authorized: true },
      source: issuer.publicKey(),
    });
    const b = new TransactionBuilder(new Account(ana.publicKey(), "100"), { fee: "500", networkPassphrase: NET });
    ops.forEach((op) => b.addOperation(op));
    const tampered = b.setTimeout(60).build();
    expect(await approve(tampered.toXDR(), cfg, NOW)).toEqual(
      rejected("operation 4 is not the authorization sandwich this server builds"),
    );
  });

  it("refuses what it must never sign", async () => {
    const other = new Asset("USDC", Keypair.random().publicKey());
    expect(await approve(tx(ana, [pay(ben, "1", other)]).toXDR(), cfg, NOW)).toEqual(
      rejected("transaction does not involve RUSD"),
    );
    expect(await approve(tx(ana, [pay(ben, "1"), pay(ben, "1")]).toXDR(), cfg, NOW)).toEqual(
      rejected("only a single payment of RUSD can be approved"),
    );
    expect(await approve(tx(issuer, [pay(ben, "1")]).toXDR(), cfg, NOW)).toEqual(
      rejected("the issuer cannot be the transaction source"),
    );
    expect(await approve("not xdr", cfg, NOW)).toEqual(
      rejected("tx is not a valid transaction envelope for this network"),
    );
  });

  it("won't run with a key that isn't the asset's issuer", async () => {
    cfg.signer = Keypair.random();
    await expect(approve(tx(ana, [pay(ben, "1")]).toXDR(), cfg, NOW)).rejects.toThrow(
      "signing key does not match the asset issuer",
    );
  });
});
