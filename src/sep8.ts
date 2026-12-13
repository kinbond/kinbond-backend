// SEP-8 approval logic, kept free of HTTP and Horizon so every rule is
// testable with plain objects.
//
// Holders of the bond rest in AUTHORIZED_TO_MAINTAIN_LIABILITIES. A transfer
// is only possible inside a "sandwich" the issuer signs:
//
//   0  issuer: SetTrustLineFlags(sender,   +AUTHORIZED, -MAINTAIN)
//   1  issuer: SetTrustLineFlags(receiver, +AUTHORIZED, -MAINTAIN)
//   2  sender: Payment(receiver, bond, amount)
//   3  issuer: SetTrustLineFlags(receiver, +MAINTAIN, -AUTHORIZED)
//   4  issuer: SetTrustLineFlags(sender,   +MAINTAIN, -AUTHORIZED)
//
// Because the issuer's signature covers the whole transaction, the rules
// below are as much about what the server refuses to sign as about who may
// hold the bond: an issuer-sourced op we did not write, or an op touching
// the bond that is not the one payment, is never signed.
import {
  Asset,
  FeeBumpTransaction,
  Keypair,
  MuxedAccount,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
  type OperationRecord,
} from "@stellar/stellar-sdk";
import { closedWindowAt, type Policy } from "./policy.js";
import type { Registry } from "./registry.js";
import { fromStroops, toStroops } from "./amount.js";
import { reservationKey, type Reservation, type Reservations } from "./reservations.js";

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

export interface Trustline {
  balance: bigint;
  authorized: boolean;
  maintainLiabilities: boolean;
}

export interface LedgerView {
  /** The account's trustline to the bond, or null if it has none. */
  trustline(account: string): Promise<Trustline | null>;
  /**
   * The account's current sequence number, or null if it doesn't exist. Lets approvals
   * that have settled stop counting against the holding cap before they expire.
   */
  sequence?(account: string): Promise<bigint | null>;
}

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
/** How long a wallet should wait before retrying when the ledger can't be read (ms). */
export const LEDGER_RETRY_MS = 30 * 1000;

/**
 * A ledger read failed in a way that may clear by itself: the network, a timeout, a 5xx or
 * rate limiting. `approve` answers SEP-8 `pending` for these instead of an error.
 */
export class LedgerUnavailable extends Error {
  override name = "LedgerUnavailable";
}

const reject = (error: string): Sep8Response => ({ status: "rejected", error });

type PaymentRecord = Extract<OperationRecord, { type: "payment" }>;

export async function approve(txXdr: string, ctx: Context): Promise<Sep8Response> {
  const { policy } = ctx;
  const bond = new Asset(policy.asset.code, policy.asset.issuer);
  const issuer = ctx.issuer.publicKey();
  if (issuer !== policy.asset.issuer) {
    throw new Error("signing key does not match the policy's asset issuer");
  }

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(txXdr, ctx.networkPassphrase);
  } catch {
    return reject("tx is not a valid transaction envelope for this network");
  }
  if (parsed instanceof FeeBumpTransaction) {
    return reject("submit the inner transaction; fee bumps are applied after approval");
  }
  const tx = parsed;

  const txSource = base(tx.source);
  if (txSource === issuer) return reject("the issuer cannot be the transaction source");
  const unsupported = unsupportedPreconditions(tx);
  if (unsupported) return reject(`unsupported precondition: ${unsupported}`);

  const ops = tx.operations;
  const opSource = (op: OperationRecord) => base(op.source ?? tx.source);

  // Opening a trustline needs no issuer signature; approve it unchanged.
  if (ops.length > 0 && ops.every((op) => isOpenTrustline(op, bond))) {
    return { status: "success", tx: txXdr, message: "trustline only; no approval needed" };
  }

  let payment: PaymentRecord;
  let mode: "revise" | "sign";
  if (ops.length === 1 && isBondPayment(ops[0]!, bond)) {
    if (opSource(ops[0]!) === issuer) return reject("the issuer cannot be the payment source");
    payment = ops[0] as PaymentRecord;
    mode = "revise";
  } else if (ops.length === 5 && isBondPayment(ops[2]!, bond)) {
    payment = ops[2] as PaymentRecord;
    mode = "sign";
  } else if (ops.some((op) => opSource(op) === issuer || touches(op, bond))) {
    return reject(`only a single payment of ${bond.code} can be approved`);
  } else {
    return reject(`transaction does not involve ${bond.code}`);
  }

  const from = opSource(payment);
  const to = base(payment.destination);
  const amount = toStroops(payment.amount);

  if (mode === "sign") {
    if (from === issuer) return reject("the issuer cannot be the payment source");
    const expected = sandwich(bond, issuer, payment, from, to);
    const env = tx.toEnvelope();
    if (env.type !== "envelopeTypeTx") return reject("only v1 transaction envelopes are supported");
    const raw = env.value.tx.operations;
    for (const i of [0, 1, 3, 4]) {
      if (raw[i]!.toXDR("base64") !== expected[i]!.toXDR("base64")) {
        return reject(`operation ${i} is not the authorization sandwich this server builds`);
      }
    }
    const tb = tx.timeBounds;
    const max = Number(tb?.maxTime ?? 0);
    const nowS = Math.floor(ctx.now.getTime() / 1000);
    if (max === 0 || max <= nowS || max > nowS + policy.maxTxLifetimeSecs) {
      return reject(`timebounds must end within ${policy.maxTxLifetimeSecs}s from now`);
    }
  }

  // Our revision keeps the wallet's source and sequence number, so the transaction we
  // approve, revised or sent back signed, is identified by them either way.
  const sequence = BigInt(tx.sequence);
  const pending: Pending = {
    key: reservationKey(txSource, sequence),
    source: txSource,
    sequence,
    until: mode === "sign" ? Number(tx.timeBounds!.maxTime) : revisedMaxTime(tx, ctx),
  };
  const verdict = await checkTransfer(ctx, from, to, amount, pending);
  if (verdict) return verdict;

  if (mode === "sign") {
    // The sandwich we returned earlier already carries our signature. A
    // second copy would be an unused signature and core would reject the
    // transaction with txBAD_AUTH_EXTRA.
    if (!signedBy(tx, ctx.issuer)) tx.sign(ctx.issuer);
    return { status: "success", tx: tx.toXDR(), message: "approved" };
  }
  const revised = rebuild(tx, sandwich(bond, issuer, payment, from, to), ctx);
  revised.sign(ctx.issuer);
  return {
    status: "revised",
    tx: revised.toXDR(),
    message: `wrapped in issuer authorization; sign and submit before ${new Date(
      Number(revised.timeBounds!.maxTime) * 1000,
    ).toISOString()}`,
  };
}

type Pending = Pick<Reservation, "key" | "source" | "sequence" | "until">;

async function checkTransfer(
  ctx: Context,
  from: string,
  to: string,
  amount: bigint,
  pending: Pending,
): Promise<Sep8Response | null> {
  const { policy, registry, ledger, now } = ctx;
  const code = policy.asset.code;
  const isDistributor = (a: string) => policy.distributors.includes(a);

  if (from === to) return reject("sender and receiver are the same account");
  if (amount <= 0n) return reject("amount must be positive");

  const closed = closedWindowAt(policy, now);
  if (closed) {
    return reject(
      `register is closed for coupon period ${closed.period} until ${closed.to}; ` +
        "transfers resume after the record date",
    );
  }

  if (!isDistributor(from)) {
    const inv = await registry.get(from);
    if (!inv) {
      return {
        status: "action_required",
        message: `complete investor onboarding before transferring ${code}`,
        // SEP-8 leaves it to the URL to say who the action is for.
        action_url: `${policy.actionUrl}?account=${from}`,
        action_method: "POST",
        action_fields: ACTION_FIELDS,
      };
    }
    if (inv.status === "pending") {
      return { status: "pending", timeout: PENDING_RETRY_MS, message: "onboarding under review" };
    }
    if (inv.status !== "approved" || !policy.allowedResidency.includes(inv.residency)) {
      return reject(`sender is not an eligible holder of ${code}`);
    }
    if (now.getTime() < Date.parse(policy.lockupUntil)) {
      return reject(`secondary transfers open at ${policy.lockupUntil}`);
    }
  }

  if (!isDistributor(to)) {
    const inv = await registry.get(to);
    // Deliberately one message for every reason, so a sender can't use the
    // server to learn a stranger's onboarding status.
    if (!inv || inv.status !== "approved" || !policy.allowedResidency.includes(inv.residency)) {
      return reject(`receiver is not an eligible holder of ${code}`);
    }
  }

  // Every check that needs only the register has run by now, so a refusal is never
  // turned into `pending`: it's only the checks below that can't be decided yet.
  let src: Trustline | null;
  let dst: Trustline | null;
  const held = ctx.reservations;
  try {
    [src, dst] = await Promise.all([
      ledger.trustline(from),
      ledger.trustline(to),
      held?.prune([from, to], Math.floor(now.getTime() / 1000), ledger.sequence?.bind(ledger)),
    ]);
  } catch (e) {
    if (!(e instanceof LedgerUnavailable)) throw e;
    console.warn(`tx-approve: answering pending, ledger unavailable: ${e.message}`);
    return {
      status: "pending",
      timeout: LEDGER_RETRY_MS,
      message: "the ledger can't be read right now; try again shortly",
    };
  }
  if (!src) return reject(`sender has no ${code} trustline`);
  if (!dst) return reject(`receiver has no ${code} trustline`);
  // A trustline with neither flag is either not yet admitted or frozen. The
  // sandwich's first ops would *authorize* it, so signing would quietly
  // unfreeze a frozen holder. Admitting is a separate issuer action.
  if (!src.authorized && !src.maintainLiabilities) return reject("sender's trustline is not admitted");
  if (!dst.authorized && !dst.maintainLiabilities) return reject(`receiver's trustline is not admitted`);
  if (src.balance < amount) {
    return reject(`sender holds ${fromStroops(src.balance)} ${code}, less than ${fromStroops(amount)}`);
  }
  const cap = BigInt(policy.maxHolding);
  if (!isDistributor(to) && dst.balance + amount > cap) {
    return reject(`receiver would hold more than the ${fromStroops(cap)} ${code} limit`);
  }
  if (!held) return null;

  // No await from here to put(): two approvals can't interleave between the check and the
  // reservation. An earlier approval of this same transaction (same key) isn't counted.
  if (src.balance - held.outgoing(from, pending.key) < amount) {
    return reject(
      `sender's other approved ${code} transfers, not yet settled, leave less than ${fromStroops(amount)}`,
    );
  }
  if (!isDistributor(to) && dst.balance + held.incoming(to, pending.key) + amount > cap) {
    return reject(
      `receiver would hold more than the ${fromStroops(cap)} ${code} limit, ` +
        "counting transfers already approved but not yet settled",
    );
  }
  held.put({ ...pending, from, to, amount });
  return null;
}

/** The five operations, as XDR, for a payment from `from` to `to`. */
export function sandwich(
  bond: Asset,
  issuer: string,
  payment: PaymentRecord,
  from: string,
  to: string,
): xdr.Operation[] {
  const flags = (trustor: string, open: boolean) =>
    Operation.setTrustLineFlags({
      trustor,
      asset: bond,
      flags: open
        ? { authorized: true, authorizedToMaintainLiabilities: false }
        : { authorized: false, authorizedToMaintainLiabilities: true },
      source: issuer,
    });
  const pay = Operation.payment({
    destination: payment.destination,
    asset: bond,
    amount: payment.amount,
    ...(payment.source ? { source: payment.source } : {}),
  });
  return [flags(from, true), flags(to, true), pay, flags(to, false), flags(from, false)];
}

/** A revision keeps an earlier deadline the wallet asked for, else ends our lifetime from now. */
function revisedMaxTime(tx: Transaction, ctx: Context): number {
  const nowS = Math.floor(ctx.now.getTime() / 1000);
  const origMax = Number(tx.timeBounds?.maxTime ?? 0);
  const ourMax = nowS + ctx.policy.maxTxLifetimeSecs;
  return origMax > nowS ? Math.min(origMax, ourMax) : ourMax;
}

function rebuild(tx: Transaction, ops: xdr.Operation[], ctx: Context): Transaction {
  const seq = (BigInt(tx.sequence) - 1n).toString();
  const source = tx.source.startsWith("M")
    ? MuxedAccount.fromAddress(tx.source, seq)
    : new (class {
        constructor(private id: string, private seq: bigint) {}
        accountId() { return this.id; }
        sequenceNumber() { return this.seq.toString(); }
        incrementSequenceNumber() { this.seq += 1n; }
      })(tx.source, BigInt(seq));
  const perOp = Math.max(ctx.policy.baseFee, Math.floor(Number(tx.fee) / tx.operations.length));
  const b = new TransactionBuilder(source, {
    fee: String(perOp),
    networkPassphrase: ctx.networkPassphrase,
    memo: tx.memo,
    timebounds: { minTime: Number(tx.timeBounds?.minTime ?? 0), maxTime: revisedMaxTime(tx, ctx) },
  });
  for (const op of ops) b.addOperation(op);
  return b.build();
}

function unsupportedPreconditions(tx: Transaction): string | null {
  if (tx.ledgerBounds && (tx.ledgerBounds.minLedger || tx.ledgerBounds.maxLedger)) return "ledgerBounds";
  if (tx.minAccountSequence) return "minAccountSequence";
  if (tx.minAccountSequenceAge && BigInt(tx.minAccountSequenceAge) !== 0n) return "minAccountSequenceAge";
  if (tx.minAccountSequenceLedgerGap) return "minAccountSequenceLedgerGap";
  if (tx.extraSigners?.length) return "extraSigners";
  return null;
}

function signedBy(tx: Transaction, kp: Keypair): boolean {
  const hash = tx.hash();
  return tx.signatures.some((sig) => kp.verify(hash, sig.signature));
}

const base = (addr: string): string =>
  addr.startsWith("M") ? MuxedAccount.fromAddress(addr, "0").baseAccount().accountId() : addr;

function isBondPayment(op: OperationRecord, bond: Asset): boolean {
  return op.type === "payment" && op.asset.equals(bond);
}

function isOpenTrustline(op: OperationRecord, bond: Asset): boolean {
  return (
    op.type === "changeTrust" &&
    op.line instanceof Asset &&
    op.line.equals(bond) &&
    op.limit !== "0.0000000" &&
    op.source === undefined
  );
}

/** Whether any field of the op (at any depth) is the bond asset. */
function touches(op: unknown, bond: Asset, depth = 0): boolean {
  if (depth > 4 || op === null || typeof op !== "object") return false;
  if (op instanceof Asset) return op.equals(bond);
  return Object.values(op).some((v) =>
    Array.isArray(v) ? v.some((x) => touches(x, bond, depth + 1)) : touches(v, bond, depth + 1),
  );
}
