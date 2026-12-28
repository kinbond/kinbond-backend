// Turn a closed register into coupon claims.
import { build, leaf, proof } from "./merkle.js";
import type { Holder } from "@kinbond/sep8";
import type { Registry } from "./registry.js";

export interface CouponTerms {
  /** Annual coupon in basis points of face value. 1 bond unit = 1 payout unit of face. */
  couponBps: number;
  periodsPerYear: number;
}

export interface Claim {
  holder: string;
  amount: string; // stroops, decimal string
  proof: string[]; // hex
}

export interface Excluded {
  holder: string;
  reason: string;
}

export interface CouponFile {
  contract: string;
  period: number;
  recordLedger: number;
  root: string;
  total: string;
  terms: CouponTerms;
  claims: Claim[];
  excluded: Excluded[];
}

/** Coupon for one holder, rounded down to the stroop. */
export function couponFor(balance: bigint, t: CouponTerms): bigint {
  return (balance * BigInt(t.couponBps)) / (10_000n * BigInt(t.periodsPerYear));
}

export async function buildCoupons(args: {
  contract: string;
  period: number;
  recordLedger: number;
  holders: Holder[];
  terms: CouponTerms;
  registry: Registry;
  /** Never paid: issuer and distributors hold unsold inventory, not investments. */
  exclude: string[];
}): Promise<CouponFile> {
  const claims: { holder: string; amount: bigint }[] = [];
  const excluded: Excluded[] = [];
  const holders = [...args.holders].sort((a, b) => a.account.localeCompare(b.account));
  for (const h of holders) {
    if (h.balance === 0n) continue;
    if (args.exclude.includes(h.account)) {
      excluded.push({ holder: h.account, reason: "issuer or distributor inventory" });
      continue;
    }
    if (!h.authorized && !h.maintainLiabilities) {
      excluded.push({ holder: h.account, reason: "trustline frozen" });
      continue;
    }
    const inv = await args.registry.get(h.account);
    if (inv?.status !== "approved") {
      excluded.push({ holder: h.account, reason: "not an approved investor" });
      continue;
    }
    const amount = couponFor(h.balance, args.terms);
    if (amount > 0n) claims.push({ holder: h.account, amount });
  }
  if (claims.length === 0) throw new Error("no eligible holders on the register");

  const leaves = claims.map((c) => leaf(args.contract, args.period, c.holder, c.amount));
  const tree = build(leaves);
  return {
    contract: args.contract,
    period: args.period,
    recordLedger: args.recordLedger,
    root: tree.root.toString("hex"),
    total: claims.reduce((s, c) => s + c.amount, 0n).toString(),
    terms: args.terms,
    claims: claims.map((c, i) => ({
      holder: c.holder,
      amount: c.amount.toString(),
      proof: proof(tree, i).map((b) => b.toString("hex")),
    })),
    excluded,
  };
}
