import { fromStroops } from "./amount.js";

// The issuer's transfer rules, loaded from a JSON file so an operator can
// read and review them without reading code.

export interface ClosedWindow {
  /** Coupon period this window precedes. */
  period: number;
  /** ISO timestamps. Transfers are refused while from <= now < to. */
  from: string;
  to: string;
}

export interface Policy {
  asset: { code: string; issuer: string };
  /** Accounts that sell on primary issuance; exempt from lockup and cap. */
  distributors: string[];
  /** ISO 3166-1 alpha-2 codes an investor may be resident in. */
  allowedResidency: string[];
  /** Largest balance (in stroops, as a decimal string) a non-distributor may hold. */
  maxHolding: string;
  /** No secondary transfers before this instant (primary-distribution lockup). */
  lockupUntil: string;
  /** Register closed before each coupon so the snapshot is the record date. */
  closedRegister: ClosedWindow[];
  /** Longest a revised transaction stays valid, in seconds. */
  maxTxLifetimeSecs: number;
  /** Base fee per operation used when the server rebuilds a transaction. */
  baseFee: number;
  /** Where wallets send investors to complete onboarding (SEP-8 action_url). */
  actionUrl: string;
}

export function closedWindowAt(policy: Policy, now: Date): ClosedWindow | undefined {
  const t = now.getTime();
  return policy.closedRegister.find(
    (w) => Date.parse(w.from) <= t && t < Date.parse(w.to),
  );
}

export function validatePolicy(p: Policy): Policy {
  const bad = (m: string): never => {
    throw new Error(`invalid policy: ${m}`);
  };
  if (!/^[A-Za-z0-9]{1,12}$/.test(p.asset?.code ?? "")) bad("asset.code");
  if (!/^G[A-Z2-7]{55}$/.test(p.asset?.issuer ?? "")) bad("asset.issuer");
  if (!Array.isArray(p.allowedResidency) || p.allowedResidency.some((c) => !/^[A-Z]{2}$/.test(c)))
    bad("allowedResidency must be ISO alpha-2 codes");
  if (!/^\d+$/.test(p.maxHolding)) bad("maxHolding must be a stroop integer string");
  if (Number.isNaN(Date.parse(p.lockupUntil))) bad("lockupUntil");
  for (const w of p.closedRegister ?? []) {
    if (!(Date.parse(w.from) < Date.parse(w.to))) bad(`closedRegister period ${w.period}`);
  }
  if (!(p.maxTxLifetimeSecs > 0 && p.maxTxLifetimeSecs <= 3600)) bad("maxTxLifetimeSecs in (0, 3600]");
  if (!(Number.isInteger(p.baseFee) && p.baseFee >= 100)) bad("baseFee >= 100");
  return p;
}

export interface PublicPolicy {
  asset: { code: string; issuer: string };
  allowedResidency: string[];
  maxHolding: string;
  lockupUntil: string;
  closedRegister: ClosedWindow[];
  closedNow: boolean;
}

export function publicPolicy(policy: Policy, now: Date): PublicPolicy {
  return {
    asset: { code: policy.asset.code, issuer: policy.asset.issuer },
    allowedResidency: [...policy.allowedResidency],
    maxHolding: fromStroops(BigInt(policy.maxHolding)),
    lockupUntil: policy.lockupUntil,
    closedRegister: policy.closedRegister.map((w) => ({ ...w })),
    closedNow: closedWindowAt(policy, now) !== undefined,
  };
}
