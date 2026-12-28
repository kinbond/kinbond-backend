// Reading and rebuilding transactions. Nothing here decides whether a transfer is allowed.
import {
  Asset,
  Keypair,
  MuxedAccount,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
  type OperationRecord,
} from "@stellar/stellar-sdk";

export type PaymentRecord = Extract<OperationRecord, { type: "payment" }>;

/**
 * The five operations, as XDR, that move `payment` between two holders whose trustlines
 * rest in AUTHORIZED_TO_MAINTAIN_LIABILITIES:
 *
 *   0  issuer: SetTrustLineFlags(sender,   +AUTHORIZED, -MAINTAIN)
 *   1  issuer: SetTrustLineFlags(receiver, +AUTHORIZED, -MAINTAIN)
 *   2  sender: Payment(receiver, asset, amount)
 *   3  issuer: SetTrustLineFlags(receiver, +MAINTAIN, -AUTHORIZED)
 *   4  issuer: SetTrustLineFlags(sender,   +MAINTAIN, -AUTHORIZED)
 */
export function sandwich(
  asset: Asset,
  issuer: string,
  payment: PaymentRecord,
  from: string,
  to: string,
): xdr.Operation[] {
  const flags = (trustor: string, open: boolean) =>
    Operation.setTrustLineFlags({
      trustor,
      asset,
      flags: open
        ? { authorized: true, authorizedToMaintainLiabilities: false }
        : { authorized: false, authorizedToMaintainLiabilities: true },
      source: issuer,
    });
  const pay = Operation.payment({
    destination: payment.destination,
    asset,
    amount: payment.amount,
    ...(payment.source ? { source: payment.source } : {}),
  });
  return [flags(from, true), flags(to, true), pay, flags(to, false), flags(from, false)];
}

/** A revision keeps an earlier deadline the wallet asked for, else ends `lifetimeS` from now. */
export function revisedMaxTime(tx: Transaction, nowS: number, lifetimeS: number): number {
  const origMax = Number(tx.timeBounds?.maxTime ?? 0);
  const ourMax = nowS + lifetimeS;
  return origMax > nowS ? Math.min(origMax, ourMax) : ourMax;
}

/**
 * `tx` with its operations replaced, keeping its source, sequence number, memo and minTime.
 * The fee per operation is the wallet's, but never below `baseFee`.
 */
export function rebuild(
  tx: Transaction,
  ops: xdr.Operation[],
  opts: { networkPassphrase: string; baseFee: number; maxTime: number },
): Transaction {
  const seq = (BigInt(tx.sequence) - 1n).toString();
  const source = tx.source.startsWith("M")
    ? MuxedAccount.fromAddress(tx.source, seq)
    : new (class {
        constructor(private id: string, private seq: bigint) {}
        accountId() { return this.id; }
        sequenceNumber() { return this.seq.toString(); }
        incrementSequenceNumber() { this.seq += 1n; }
      })(tx.source, BigInt(seq));
  const perOp = Math.max(opts.baseFee, Math.floor(Number(tx.fee) / tx.operations.length));
  const b = new TransactionBuilder(source, {
    fee: String(perOp),
    networkPassphrase: opts.networkPassphrase,
    memo: tx.memo,
    timebounds: { minTime: Number(tx.timeBounds?.minTime ?? 0), maxTime: opts.maxTime },
  });
  for (const op of ops) b.addOperation(op);
  return b.build();
}

/** The first precondition this server can't reason about, or null if there is none. */
export function unsupportedPreconditions(tx: Transaction): string | null {
  if (tx.ledgerBounds && (tx.ledgerBounds.minLedger || tx.ledgerBounds.maxLedger)) return "ledgerBounds";
  if (tx.minAccountSequence) return "minAccountSequence";
  if (tx.minAccountSequenceAge && BigInt(tx.minAccountSequenceAge) !== 0n) return "minAccountSequenceAge";
  if (tx.minAccountSequenceLedgerGap) return "minAccountSequenceLedgerGap";
  if (tx.extraSigners?.length) return "extraSigners";
  return null;
}

export function signedBy(tx: Transaction, kp: Keypair): boolean {
  const hash = tx.hash();
  return tx.signatures.some((sig) => kp.verify(hash, sig.signature));
}

/** The G account behind an address, muxed or not. */
export const baseAccount = (addr: string): string =>
  addr.startsWith("M") ? MuxedAccount.fromAddress(addr, "0").baseAccount().accountId() : addr;

export function isPaymentOf(op: OperationRecord, asset: Asset): op is PaymentRecord {
  return op.type === "payment" && op.asset.equals(asset);
}

export function isOpenTrustline(op: OperationRecord, asset: Asset): boolean {
  return (
    op.type === "changeTrust" &&
    op.line instanceof Asset &&
    op.line.equals(asset) &&
    op.limit !== "0.0000000" &&
    op.source === undefined
  );
}

/** Whether any field of the op (at any depth) is the asset. */
export function touches(op: unknown, asset: Asset, depth = 0): boolean {
  if (depth > 4 || op === null || typeof op !== "object") return false;
  if (op instanceof Asset) return op.equals(asset);
  return Object.values(op).some((v) =>
    Array.isArray(v) ? v.some((x) => touches(x, asset, depth + 1)) : touches(v, asset, depth + 1),
  );
}
