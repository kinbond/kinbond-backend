import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { buildCoupons, couponFor } from "../src/coupons.js";
import { leaf, verify } from "../src/merkle.js";
import { MemoryRegistry } from "../src/registry.js";

const CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const terms = { couponBps: 600, periodsPerYear: 2 }; // 6% a year, paid twice
const u = (n: number) => BigInt(n) * 10_000_000n;
const rest = { authorized: false, maintainLiabilities: true };

describe("couponFor", () => {
  it("pays half of 6% on a semi-annual coupon", () => {
    expect(couponFor(u(1000), terms)).toBe(u(30));
  });
  it("rounds down to the stroop, never up", () => {
    expect(couponFor(1n, terms)).toBe(0n);
    expect(couponFor(334n, terms)).toBe(10n); // 10.02 -> 10
  });
});

describe("buildCoupons", () => {
  it("pays approved holders, excludes inventory, frozen and unapproved, and proofs verify", async () => {
    const [a, b, frozen, stranger, dist, issuer] = Array.from({ length: 6 }, () => Keypair.random().publicKey());
    const registry = new MemoryRegistry(
      [a, b, frozen].map((account) => ({ account, status: "approved" as const, residency: "GB", updatedAt: "" })),
    );
    const f = await buildCoupons({
      contract: CONTRACT,
      period: 1,
      recordLedger: 500,
      terms,
      registry,
      exclude: [issuer!, dist!],
      holders: [
        { account: a!, balance: u(1000), ...rest },
        { account: b!, balance: u(250), ...rest },
        { account: frozen!, balance: u(400), authorized: false, maintainLiabilities: false },
        { account: stranger!, balance: u(10), ...rest },
        { account: dist!, balance: u(1_000_000), ...rest },
        { account: Keypair.random().publicKey(), balance: 0n, ...rest },
      ],
    });
    expect(f.claims.map((c) => [c.holder, c.amount]).sort()).toEqual(
      [[a, String(u(30))], [b, String(7_5000000n)]].sort(),
    );
    expect(BigInt(f.total)).toBe(u(30) + 7_5000000n);
    expect(f.excluded.map((e) => e.reason).sort()).toEqual([
      "issuer or distributor inventory",
      "not an approved investor",
      "trustline frozen",
    ]);
    const root = Buffer.from(f.root, "hex");
    for (const c of f.claims) {
      const l = leaf(CONTRACT, 1, c.holder, BigInt(c.amount));
      expect(verify(l, c.proof.map((p) => Buffer.from(p, "hex")), root)).toBe(true);
    }
  });

  it("refuses to build an empty period", async () => {
    await expect(
      buildCoupons({ contract: CONTRACT, period: 1, recordLedger: 1, terms, registry: new MemoryRegistry(), exclude: [], holders: [] }),
    ).rejects.toThrow(/no eligible/);
  });
});
