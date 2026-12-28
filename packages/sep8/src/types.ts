// The SEP-8 wire responses and the two things an issuer plugs in: what the ledger says and
// which transfers its rules allow.

/** A `/tx-approve` answer, as SEP-8 defines it. */
export type Sep8Response =
  | { status: "success"; tx: string; message?: string }
  | { status: "revised"; tx: string; message: string }
  | { status: "pending"; timeout: number; message?: string }
  | {
      status: "action_required";
      message: string;
      action_url: string;
      action_method: "POST";
      action_fields: string[];
    }
  | { status: "rejected"; error: string };

/** What a rule may answer instead of letting a transfer through. */
export type Refusal = Extract<Sep8Response, { status: "rejected" | "pending" | "action_required" }>;

export const rejected = (error: string): Refusal => ({ status: "rejected", error });

/** `timeout` is how long the wallet should wait before asking again, in milliseconds. */
export const pending = (timeout: number, message?: string): Refusal =>
  message === undefined ? { status: "pending", timeout } : { status: "pending", timeout, message };

/** Send the user somewhere (onboarding, KYC) before the transfer can be approved. */
export const actionRequired = (message: string, url: string, fields: string[] = []): Refusal => ({
  status: "action_required",
  message,
  action_url: url,
  action_method: "POST",
  action_fields: fields,
});

/** A payment of the regulated asset, with muxed addresses reduced to their G account. */
export interface Transfer {
  from: string;
  to: string;
  /** In stroops. Always positive by the time a rule sees it. */
  amount: bigint;
}

/**
 * One of the issuer's rules. Return a refusal to stop the transfer, or null to let the
 * next rule decide. Rules run in order and before any ledger read, so they should depend
 * only on the issuer's own records (who is onboarded, where they live, lockups).
 */
export type TransferRule = (t: Transfer, now: Date) => Refusal | null | Promise<Refusal | null>;

export interface Trustline {
  /** In stroops. */
  balance: bigint;
  authorized: boolean;
  maintainLiabilities: boolean;
}

export interface LedgerView {
  /** The account's trustline to the asset, or null if it has none. */
  trustline(account: string): Promise<Trustline | null>;
  /**
   * The account's current sequence number, or null if it doesn't exist. Lets approvals
   * that have settled stop counting against holding limits before they expire.
   */
  sequence?(account: string): Promise<bigint | null>;
}

/**
 * A ledger read failed in a way that may clear by itself: the network, a timeout, a 5xx or
 * rate limiting. `approve` answers SEP-8 `pending` for these instead of an error.
 */
export class LedgerUnavailable extends Error {
  override name = "LedgerUnavailable";
}
