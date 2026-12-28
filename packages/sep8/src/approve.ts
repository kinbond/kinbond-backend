// SEP-8 approval for a classic asset whose holders rest in AUTHORIZED_TO_MAINTAIN_LIABILITIES,
// kept free of HTTP so every rule is testable with plain objects.
//
// A transfer is only possible inside the "sandwich" the issuer signs (see `sandwich`).
// Because the issuer's signature covers the whole transaction, much of what follows is
// about what the server refuses to sign rather than who may hold the asset: an
// issuer-sourced op we did not write, or an op touching the asset that is not the one
// payment, is never signed.
import { Asset, FeeBumpTransaction, Keypair, Transaction, TransactionBuilder, type OperationRecord } from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "./amount.js";
import {
  baseAccount,
  isOpenTrustline,
  isPaymentOf,
  rebuild,
  revisedMaxTime,
  sandwich,
  signedBy,
  touches,
  unsupportedPreconditions,
  type PaymentRecord,
} from "./envelope.js";
import { reservationKey, type Reservation, type Reservations } from "./reservations.js";
import {
  LedgerUnavailable,
  pending as pendingResponse,
  rejected as reject,
  type LedgerView,
  type Sep8Response,
  type Transfer,
  type TransferRule,
  type Trustline,
} from "./types.js";

/** How long a wallet should wait before retrying when the ledger can't be read (ms). */
export const LEDGER_RETRY_MS = 30 * 1000;

export interface ApprovalConfig {
  asset: { code: string; issuer: string };
  /** The issuer's key. It signs every approved transfer, so it must be the asset's issuer. */
  signer: Keypair;
  networkPassphrase: string;
  ledger: LedgerView;
  /** The issuer's own checks, run in order after the structural ones. */
  rules?: TransferRule[];
  /**
   * The most of the asset `account` may hold after receiving, in stroops, or null for no
   * limit. Checked against the ledger and, with `reservations`, unsettled approvals.
   */
  holdingLimit?: (account: string) => bigint | null;
  /**
   * Approvals not yet settled. With it, holding limits and the sender's balance count
   * them; without it each approval is judged on settled balances alone. Share one
   * instance across every request the process serves.
   */
  reservations?: Reservations;
  /** Longest a transaction this server signs may stay valid, in seconds. */
  maxTxLifetimeSecs: number;
  /** Lowest fee per operation when the server rebuilds a transaction, in stroops. */
  baseFee: number;
  /** Where ledger outages are reported. Defaults to console.warn. */
  warn?: (message: string) => void;
}

export async function approve(txXdr: string, cfg: ApprovalConfig, now = new Date()): Promise<Sep8Response> {
  const asset = new Asset(cfg.asset.code, cfg.asset.issuer);
  const issuer = cfg.signer.publicKey();
  if (issuer !== cfg.asset.issuer) {
    throw new Error("signing key does not match the asset issuer");
  }

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(txXdr, cfg.networkPassphrase);
  } catch {
    return reject("tx is not a valid transaction envelope for this network");
  }
  if (parsed instanceof FeeBumpTransaction) {
    return reject("submit the inner transaction; fee bumps are applied after approval");
  }
  const tx = parsed;

  const txSource = baseAccount(tx.source);
  if (txSource === issuer) return reject("the issuer cannot be the transaction source");
  const unsupported = unsupportedPreconditions(tx);
  if (unsupported) return reject(`unsupported precondition: ${unsupported}`);

  const ops = tx.operations;
  const opSource = (op: OperationRecord) => baseAccount(op.source ?? tx.source);

  // Opening a trustline needs no issuer signature; approve it unchanged.
  if (ops.length > 0 && ops.every((op) => isOpenTrustline(op, asset))) {
    return { status: "success", tx: txXdr, message: "trustline only; no approval needed" };
  }

  let payment: PaymentRecord;
  let mode: "revise" | "sign";
  if (ops.length === 1 && isPaymentOf(ops[0]!, asset)) {
    if (opSource(ops[0]!) === issuer) return reject("the issuer cannot be the payment source");
    payment = ops[0];
    mode = "revise";
  } else if (ops.length === 5 && isPaymentOf(ops[2]!, asset)) {
    payment = ops[2];
    mode = "sign";
  } else if (ops.some((op) => opSource(op) === issuer || touches(op, asset))) {
    return reject(`only a single payment of ${asset.code} can be approved`);
  } else {
    return reject(`transaction does not involve ${asset.code}`);
  }

  const from = opSource(payment);
  const to = baseAccount(payment.destination);
  const amount = toStroops(payment.amount);
  const nowS = Math.floor(now.getTime() / 1000);

  if (mode === "sign") {
    if (from === issuer) return reject("the issuer cannot be the payment source");
    const expected = sandwich(asset, issuer, payment, from, to);
    const env = tx.toEnvelope();
    if (env.type !== "envelopeTypeTx") return reject("only v1 transaction envelopes are supported");
    const raw = env.value.tx.operations;
    for (const i of [0, 1, 3, 4]) {
      if (raw[i]!.toXDR("base64") !== expected[i]!.toXDR("base64")) {
        return reject(`operation ${i} is not the authorization sandwich this server builds`);
      }
    }
    const max = Number(tx.timeBounds?.maxTime ?? 0);
    if (max === 0 || max <= nowS || max > nowS + cfg.maxTxLifetimeSecs) {
      return reject(`timebounds must end within ${cfg.maxTxLifetimeSecs}s from now`);
    }
  }

  // Our revision keeps the wallet's source and sequence number, so the transaction we
  // approve, revised or sent back signed, is identified by them either way.
  const maxTime =
    mode === "sign" ? Number(tx.timeBounds!.maxTime) : revisedMaxTime(tx, nowS, cfg.maxTxLifetimeSecs);
  const sequence = BigInt(tx.sequence);
  const verdict = await checkTransfer(cfg, { from, to, amount }, now, {
    key: reservationKey(txSource, sequence),
    source: txSource,
    sequence,
    until: maxTime,
  });
  if (verdict) return verdict;

  if (mode === "sign") {
    // The sandwich we returned earlier already carries our signature. A
    // second copy would be an unused signature and core would reject the
    // transaction with txBAD_AUTH_EXTRA.
    if (!signedBy(tx, cfg.signer)) tx.sign(cfg.signer);
    return { status: "success", tx: tx.toXDR(), message: "approved" };
  }
  const revised = rebuild(tx, sandwich(asset, issuer, payment, from, to), {
    networkPassphrase: cfg.networkPassphrase,
    baseFee: cfg.baseFee,
    maxTime,
  });
  revised.sign(cfg.signer);
  return {
    status: "revised",
    tx: revised.toXDR(),
    message: `wrapped in issuer authorization; sign and submit before ${new Date(maxTime * 1000).toISOString()}`,
  };
}

type Pending = Pick<Reservation, "key" | "source" | "sequence" | "until">;

async function checkTransfer(
  cfg: ApprovalConfig,
  t: Transfer,
  now: Date,
  pending: Pending,
): Promise<Sep8Response | null> {
  const { from, to, amount } = t;
  const code = cfg.asset.code;

  if (from === to) return reject("sender and receiver are the same account");
  if (amount <= 0n) return reject("amount must be positive");

  for (const rule of cfg.rules ?? []) {
    const refusal = await rule(t, now);
    if (refusal) return refusal;
  }

  // Every check that needs only the issuer's records has run by now, so a refusal is never
  // turned into `pending`: it's only the checks below that can't be decided yet.
  let src: Trustline | null;
  let dst: Trustline | null;
  const held = cfg.reservations;
  const { ledger } = cfg;
  try {
    [src, dst] = await Promise.all([
      ledger.trustline(from),
      ledger.trustline(to),
      held?.prune([from, to], Math.floor(now.getTime() / 1000), ledger.sequence?.bind(ledger)),
    ]);
  } catch (e) {
    if (!(e instanceof LedgerUnavailable)) throw e;
    (cfg.warn ?? console.warn)(`tx-approve: answering pending, ledger unavailable: ${e.message}`);
    return pendingResponse(LEDGER_RETRY_MS, "the ledger can't be read right now; try again shortly");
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
  const limit = cfg.holdingLimit?.(to) ?? null;
  if (limit !== null && dst.balance + amount > limit) {
    return reject(`receiver would hold more than the ${fromStroops(limit)} ${code} limit`);
  }
  if (!held) return null;

  // No await from here to put(): two approvals can't interleave between the check and the
  // reservation. An earlier approval of this same transaction (same key) isn't counted.
  if (src.balance - held.outgoing(from, pending.key) < amount) {
    return reject(
      `sender's other approved ${code} transfers, not yet settled, leave less than ${fromStroops(amount)}`,
    );
  }
  if (limit !== null && dst.balance + held.incoming(to, pending.key) + amount > limit) {
    return reject(
      `receiver would hold more than the ${fromStroops(limit)} ${code} limit, ` +
        "counting transfers already approved but not yet settled",
    );
  }
  held.put({ ...pending, from, to, amount });
  return null;
}
