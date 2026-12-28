// Kinbond's transfer rules for the bond, on top of the generic SEP-8 approval logic in
// @kinbond/sep8 (packages/sep8). The package checks the transaction, the trustlines, the
// holding cap and unsettled approvals; this file adds who may hold the bond and when.
import type { Keypair } from "@stellar/stellar-sdk";
import {
  actionRequired,
  approve as approveTransfer,
  pending,
  rejected,
  type LedgerView,
  type Reservations,
  type Sep8Response,
  type TransferRule,
} from "@kinbond/sep8";
import { closedWindowAt, type Policy } from "./policy.js";
import type { Registry } from "./registry.js";

export { LEDGER_RETRY_MS, LedgerUnavailable, sandwich } from "@kinbond/sep8";
export type { LedgerView, Sep8Response, Trustline } from "@kinbond/sep8";

export interface Context {
  policy: Policy;
  registry: Registry;
  ledger: LedgerView;
  issuer: Keypair;
  networkPassphrase: string;
  now: Date;
  /**
   * Approvals not yet settled. With it, the holding cap and the sender's balance count
   * them; without it each approval is judged on settled balances alone.
   */
  reservations?: Reservations;
}

/** SEP-9 field names the onboarding action asks for. */
export const ACTION_FIELDS = ["address_country_code", "email_address"];
/** How long a wallet should wait before retrying a pending investor (ms). */
export const PENDING_RETRY_MS = 60 * 60 * 1000;

/** The bond's rules, in the order they're checked. Distributors skip the sender checks. */
export function bondRules(policy: Policy, registry: Registry): TransferRule[] {
  const code = policy.asset.code;
  const isDistributor = (a: string) => policy.distributors.includes(a);
  const eligible = (residency: string) => policy.allowedResidency.includes(residency);

  const registerOpen: TransferRule = (_t, now) => {
    const closed = closedWindowAt(policy, now);
    return closed
      ? rejected(
          `register is closed for coupon period ${closed.period} until ${closed.to}; ` +
            "transfers resume after the record date",
        )
      : null;
  };

  const senderMayTransfer: TransferRule = async ({ from }, now) => {
    if (isDistributor(from)) return null;
    const inv = await registry.get(from);
    if (!inv) {
      return actionRequired(
        `complete investor onboarding before transferring ${code}`,
        // SEP-8 leaves it to the URL to say who the action is for.
        `${policy.actionUrl}?account=${from}`,
        ACTION_FIELDS,
      );
    }
    if (inv.status === "pending") return pending(PENDING_RETRY_MS, "onboarding under review");
    if (inv.status !== "approved" || !eligible(inv.residency)) {
      return rejected(`sender is not an eligible holder of ${code}`);
    }
    if (now.getTime() < Date.parse(policy.lockupUntil)) {
      return rejected(`secondary transfers open at ${policy.lockupUntil}`);
    }
    return null;
  };

  const receiverMayHold: TransferRule = async ({ to }) => {
    if (isDistributor(to)) return null;
    const inv = await registry.get(to);
    // Deliberately one message for every reason, so a sender can't use the
    // server to learn a stranger's onboarding status.
    return !inv || inv.status !== "approved" || !eligible(inv.residency)
      ? rejected(`receiver is not an eligible holder of ${code}`)
      : null;
  };

  return [registerOpen, senderMayTransfer, receiverMayHold];
}

export function approve(txXdr: string, ctx: Context): Promise<Sep8Response> {
  const { policy } = ctx;
  if (ctx.issuer.publicKey() !== policy.asset.issuer) {
    throw new Error("signing key does not match the policy's asset issuer");
  }
  const cap = BigInt(policy.maxHolding);
  return approveTransfer(
    txXdr,
    {
      asset: policy.asset,
      signer: ctx.issuer,
      networkPassphrase: ctx.networkPassphrase,
      ledger: ctx.ledger,
      rules: bondRules(policy, ctx.registry),
      holdingLimit: (account) => (policy.distributors.includes(account) ? null : cap),
      ...(ctx.reservations ? { reservations: ctx.reservations } : {}),
      maxTxLifetimeSecs: policy.maxTxLifetimeSecs,
      baseFee: policy.baseFee,
    },
    ctx.now,
  );
}
