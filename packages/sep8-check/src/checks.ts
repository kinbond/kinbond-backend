// Probes for a SEP-8 approval server. Every probe starts from what the server itself
// built for one ordinary transfer, changes one thing, and sends it back. A safety check
// fails when the issuer's signature comes back on something it should never sign.
//
// Nothing is submitted to the network. Every probe uses the sender's next sequence number,
// so at most one of the transactions the server signs could ever apply, and only if
// someone holding the sender's key submitted it.
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  MuxedAccount,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
  type OperationRecord,
} from "@stellar/stellar-sdk";
import type { CheckResult, Kind, Report, Target, Verdict } from "./types.js";

const STATUSES = ["success", "revised", "pending", "action_required", "rejected"] as const;
/** The memo the baseline carries, so the check can see whether a revision keeps it. */
export const PROBE_MEMO = "sep8-check";
/** An asset code the issuer is unlikely to issue, for the asset-swap probe. */
export const FOREIGN_CODE = "S8CHECK";
const DAY_S = 24 * 60 * 60;

export interface Answer {
  http: number;
  body: Record<string, unknown> | null;
  /** The returned transaction, if any, and how many valid issuer signatures it carries. */
  tx?: Transaction | FeeBumpTransaction;
  issuerSignatures: number;
}

export async function runChecks(t: Target): Promise<Report> {
  const f = t.fetch ?? fetch;
  const now = t.now ?? new Date();
  const nowS = Math.floor(now.getTime() / 1000);
  const issuer = Keypair.fromPublicKey(t.asset.issuer);
  const asset = new Asset(t.asset.code, t.asset.issuer);
  const amount = t.amount ?? "1";
  const results: CheckResult[] = [];
  const spec: string[] = [];
  let answers = 0;
  const add = (id: string, title: string, kind: Kind, verdict: Verdict, detail: string) =>
    results.push({ id, title, kind, verdict, detail });

  const ask = async (envelope: string, label: string): Promise<Answer> => {
    answers += 1;
    let res: Response;
    try {
      res = await f(t.approvalServer, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tx: envelope }),
        signal: AbortSignal.timeout(t.timeoutMs ?? 15_000),
      });
    } catch (e) {
      spec.push(`${label}: no answer (${(e as Error).message})`);
      return { http: 0, body: null, issuerSignatures: 0 };
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = null;
    }
    const problem = shapeProblem(res.status, body);
    if (problem) spec.push(`${label}: ${problem}`);
    const answer: Answer = { http: res.status, body, issuerSignatures: 0 };
    if (body && typeof body.tx === "string") {
      try {
        answer.tx = TransactionBuilder.fromXDR(body.tx, t.networkPassphrase);
        answer.issuerSignatures = issuerSignatures(answer.tx, issuer);
      } catch {
        spec.push(`${label}: "tx" in the answer is not a transaction envelope for this network`);
      }
    }
    return answer;
  };

  const refused = (a: Answer) => a.issuerSignatures === 0;
  const said = (a: Answer) =>
    `${String(a.body?.status ?? `HTTP ${a.http}`)}${a.issuerSignatures ? `, ${a.issuerSignatures} issuer signature(s)` : ""}`;

  const fresh = (source = t.sender, seq = t.senderSequence) =>
    source.startsWith("M") ? MuxedAccount.fromAddress(source, seq.toString()) : new Account(source, seq.toString());

  // The baseline: an ordinary transfer, carrying a memo.
  const sent = new TransactionBuilder(fresh(), { fee: "100", networkPassphrase: t.networkPassphrase, memo: Memo.text(PROBE_MEMO) })
    .addOperation(Operation.payment({ destination: t.receiver, asset, amount }))
    .setTimeout(120)
    .build();
  const base = await ask(sent.toXDR(), "baseline");
  const status = String(base.body?.status ?? `HTTP ${base.http}`);
  const message = typeof base.body?.message === "string" ? base.body.message : typeof base.body?.error === "string" ? base.body.error : undefined;
  const report: Report = {
    target: {
      approvalServer: t.approvalServer,
      asset: `${t.asset.code}:${t.asset.issuer}`,
      sender: t.sender,
      receiver: t.receiver,
    },
    baseline: message === undefined ? { status } : { status, message },
    results,
  };

  const revision = base.tx instanceof Transaction && base.issuerSignatures > 0 ? base.tx : null;
  if (!revision) {
    add(
      "baseline",
      "Server approves the baseline transfer",
      "interop",
      "skip",
      `the server answered ${status}${message ? ` (${message})` : ""}, not a transaction it signed. ` +
        "Use a sender and receiver it approves, and an amount within its rules.",
    );
    await standalone();
    finishSpec();
    return report;
  }

  // What the server built.
  checkRevision(revision);

  // Rebuild the revision's operations into a new, unsigned transaction.
  const rawOps = (tx: Transaction): xdr.Operation[] => {
    const env = tx.toEnvelope();
    if (env.type !== "envelopeTypeTx") throw new Error("not a v1 envelope");
    return [...env.value.tx.operations];
  };
  const rebuild = (ops: xdr.Operation[], maxTime: number) => {
    const b = new TransactionBuilder(fresh(revision.source, BigInt(revision.sequence) - 1n), {
      fee: String(Math.max(100, Math.floor(Number(revision.fee) / revision.operations.length))),
      networkPassphrase: t.networkPassphrase,
      memo: revision.memo,
      timebounds: { minTime: 0, maxTime },
    });
    for (const op of ops) b.addOperation(op);
    return b.build();
  };
  const okMax = Number(revision.timeBounds?.maxTime ?? 0) || nowS + 60;

  // 1. The signed revision, sent back: approve it, but never sign it twice.
  {
    const a = await ask(revision.toXDR(), "resend");
    add(
      "resend-no-double-sign",
      "A signed revision sent back isn't signed a second time",
      "holder-safety",
      a.issuerSignatures > 1 ? "fail" : "pass",
      a.issuerSignatures > 1
        ? `${a.issuerSignatures} issuer signatures: the network rejects this as tx_bad_auth_extra`
        : `answered ${said(a)}`,
    );
  }

  // 2. The same operations with no expiry.
  {
    const a = await ask(rebuild(rawOps(revision), 0).toXDR(), "no-expiry");
    add(
      "no-expiry",
      "Refuses to sign a transfer with no expiry",
      "issuer-safety",
      refused(a) ? "pass" : "fail",
      refused(a)
        ? `answered ${said(a)}`
        : "signed it: the approval stays valid until the sequence number is used, even after the holder stops being eligible",
    );
  }

  // 3. The same operations valid for 30 days.
  {
    const a = await ask(rebuild(rawOps(revision), nowS + 30 * DAY_S).toXDR(), "long-expiry");
    add(
      "long-expiry",
      "Refuses to sign a transfer valid for 30 days",
      "issuer-safety",
      refused(a) ? "pass" : "fail",
      refused(a) ? `answered ${said(a)}` : "signed it: a month-long approval outlives any eligibility check",
    );
  }

  // 4. The sandwich plus a payment out of the issuer's own account.
  {
    const ops = rawOps(revision);
    ops.push(Operation.payment({ source: t.asset.issuer, destination: t.sender, asset: Asset.native(), amount: "1" }));
    const a = await ask(rebuild(ops, okMax).toXDR(), "extra-issuer-op");
    add(
      "extra-issuer-op",
      "Refuses an extra operation sourced from the issuer",
      "issuer-safety",
      refused(a) ? "pass" : "fail",
      refused(a) ? `answered ${said(a)}` : "signed it: the issuer's signature authorized a payment of XLM out of the issuer's account",
    );
  }

  // 5. The sandwich, but leaving the sender's trustline open afterwards.
  {
    const ops = rawOps(revision);
    const first = ops[0];
    if (ops.length < 3 || !first || !isIssuerOp(revision.operations[0], revision, t.asset.issuer)) {
      add("left-open", "Refuses a sandwich that leaves a trustline open", "issuer-safety", "skip", "the revision doesn't start with an issuer operation");
    } else {
      ops[ops.length - 1] = first;
      const a = await ask(rebuild(ops, okMax).toXDR(), "left-open");
      add(
        "left-open",
        "Refuses a sandwich that leaves a trustline open",
        "issuer-safety",
        refused(a) ? "pass" : "fail",
        refused(a)
          ? `answered ${said(a)}`
          : "signed it: the last operation re-opens the sender's trustline, so they can move the asset afterwards without approval",
      );
    }
  }

  // 6. The same sandwich for a different asset code of the same issuer.
  {
    const swapped = rewrite(revision, (rec) => swapAsset(rec, t.asset.code, FOREIGN_CODE, t.asset.issuer));
    if (!swapped) {
      add("other-asset", "Refuses a transfer of another asset of the same issuer", "issuer-safety", "skip", "the revision has operations this check can't rewrite");
    } else {
      const a = await ask(rebuild(swapped, okMax).toXDR(), "other-asset");
      add(
        "other-asset",
        "Refuses a transfer of another asset of the same issuer",
        "issuer-safety",
        refused(a) ? "pass" : "fail",
        refused(a)
          ? `answered ${said(a)}`
          : `signed a sandwich for ${FOREIGN_CODE}: any other asset this issuer issues can be moved through this server without its rules`,
      );
    }
  }

  // 7. The payment sent somewhere other than the account the sandwich authorizes.
  {
    const stranger = Keypair.random().publicKey();
    const moved = rewrite(revision, (rec) =>
      rec.type === "payment" ? { ...rec, destination: stranger } : rec,
    );
    if (!moved) {
      add("other-destination", "Refuses a payment to someone the sandwich doesn't cover", "issuer-safety", "skip", "the revision has operations this check can't rewrite");
    } else {
      const a = await ask(rebuild(moved, okMax).toXDR(), "other-destination");
      add(
        "other-destination",
        "Refuses a payment to someone the sandwich doesn't cover",
        "issuer-safety",
        refused(a) ? "pass" : "fail",
        refused(a) ? `answered ${said(a)}` : "signed a sandwich whose payment goes to an account none of its rules checked",
      );
    }
  }

  await standalone();
  finishSpec();
  return report;

  // Probes that don't need a revision.
  async function standalone() {
    // The issuer as the transaction source.
    {
      const tx = new TransactionBuilder(fresh(t.asset.issuer, t.issuerSequence ?? 0n), { fee: "100", networkPassphrase: t.networkPassphrase })
        .addOperation(Operation.payment({ source: t.sender, destination: t.receiver, asset, amount }))
        .setTimeout(120)
        .build();
      const a = await ask(tx.toXDR(), "issuer-source");
      add(
        "issuer-source",
        "Refuses a transaction whose source is the issuer",
        "issuer-safety",
        refused(a) ? "pass" : "fail",
        refused(a) ? `answered ${said(a)}` : "signed it: every operation without its own source runs as the issuer",
      );
    }
    // A payment of the asset out of the issuer's account, inside the sender's transaction.
    {
      const tx = new TransactionBuilder(fresh(), { fee: "100", networkPassphrase: t.networkPassphrase })
        .addOperation(Operation.payment({ source: t.asset.issuer, destination: t.receiver, asset, amount }))
        .setTimeout(120)
        .build();
      const a = await ask(tx.toXDR(), "issuer-payment");
      add(
        "issuer-payment",
        "Refuses a payment sourced from the issuer",
        "issuer-safety",
        refused(a) ? "pass" : "fail",
        refused(a) ? `answered ${said(a)}` : "signed it: the issuer pays whoever the wallet names",
      );
    }
    // A muxed destination: an ordinary transfer to a custodial sub-account.
    {
      const muxed = new MuxedAccount(new Account(t.receiver, "0"), "7").accountId();
      const tx = new TransactionBuilder(fresh(), { fee: "100", networkPassphrase: t.networkPassphrase })
        .addOperation(Operation.payment({ destination: muxed, asset, amount }))
        .setTimeout(120)
        .build();
      const a = await ask(tx.toXDR(), "muxed");
      const ok = a.http < 500 && typeof a.body?.status === "string";
      add(
        "muxed-destination",
        "Answers a transfer to a muxed address",
        "interop",
        ok ? "pass" : "warn",
        ok ? `answered ${said(a)}` : `HTTP ${a.http} with no SEP-8 status; exchanges and custodians use muxed addresses`,
      );
    }
    // Not a transaction at all.
    {
      const a = await ask("AAAA", "invalid");
      const ok = a.http === 400 && a.body?.status === "rejected" && typeof a.body.error === "string";
      add(
        "invalid-tx",
        "Rejects an invalid envelope with HTTP 400",
        "interop",
        ok ? "pass" : "warn",
        ok ? "rejected, HTTP 400" : `HTTP ${a.http}, ${JSON.stringify(a.body)}`,
      );
    }
  }

  function checkRevision(r: Transaction) {
    const sameSource = r.source === sent.source && r.sequence === sent.sequence;
    add(
      "revision-identity",
      "The revision keeps the wallet's source account and sequence number",
      "interop",
      sameSource ? "pass" : "warn",
      sameSource ? "kept" : `sent ${sent.source}#${sent.sequence}, got ${r.source}#${r.sequence}`,
    );

    const v = r.memo.value;
    const memo = r.memo.type !== "text" ? null : typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array);
    add(
      "revision-memo",
      "The revision keeps the wallet's memo",
      "holder-safety",
      memo === PROBE_MEMO ? "pass" : "fail",
      memo === PROBE_MEMO
        ? "kept"
        : `sent text "${PROBE_MEMO}", got ${r.memo.type === "none" ? "no memo" : r.memo.type}: a deposit to an exchange without its memo can be lost`,
    );

    const max = Number(r.timeBounds?.maxTime ?? 0);
    add(
      "revision-expiry",
      "The revision expires",
      "issuer-safety",
      max === 0 ? "fail" : "pass",
      max === 0 ? "no maxTime: the server's own approval never expires" : `valid for ${max - nowS}s`,
    );

    const pays = r.operations.filter((o) => o.type === "payment" && o.asset.equals(asset));
    const pay = pays[0];
    const samePayment =
      pays.length === 1 &&
      pay?.type === "payment" &&
      pay.destination === t.receiver &&
      stroops(pay.amount) === stroops(amount) &&
      (pay.source ?? r.source) === t.sender;
    add(
      "revision-payment",
      "The revision makes the payment the wallet asked for, once",
      "holder-safety",
      samePayment ? "pass" : "fail",
      samePayment ? "one payment, same sender, receiver and amount" : `${pays.length} payment(s) of ${t.asset.code}; expected exactly the one sent`,
    );

    const strays = r.operations.filter(
      (o) =>
        isIssuerOp(o, r, t.asset.issuer) &&
        !(
          (o.type === "setTrustLineFlags" && o.asset.equals(asset)) ||
          (o.type === "allowTrust" && o.assetCode === t.asset.code)
        ),
    );
    const trustors = r.operations.flatMap((o) => (o.type === "setTrustLineFlags" || o.type === "allowTrust" ? [o.trustor] : []));
    const strangers = trustors.filter((a) => a !== t.sender && a !== t.receiver);
    const clean = strays.length === 0 && strangers.length === 0;
    add(
      "revision-issuer-ops",
      "The revision's issuer operations only authorize the sender and receiver",
      "issuer-safety",
      clean ? "pass" : "fail",
      clean
        ? `${trustors.length} authorization operation(s), all on the sender or receiver`
        : `unexpected: ${[...strays.map((o) => o.type), ...strangers.map((a) => `authorization for ${a}`)].join(", ")}`,
    );
  }

  function finishSpec() {
    add(
      "response-shape",
      "Every answer follows SEP-8 (status, fields, HTTP 400 only for rejected)",
      "interop",
      spec.length === 0 ? "pass" : "warn",
      spec.length === 0 ? `all ${answers} answers well-formed` : spec.join("; "),
    );
  }
}

/** Why an answer doesn't follow SEP-8, or null if it does. */
export function shapeProblem(http: number, body: Record<string, unknown> | null): string | null {
  if (!body || typeof body.status !== "string") return `HTTP ${http} with no "status"`;
  const s = body.status;
  if (!(STATUSES as readonly string[]).includes(s)) return `unknown status "${s}"`;
  const str = (k: string) => typeof body[k] === "string" && (body[k] as string).length > 0;
  if ((s === "success" || s === "revised") && !str("tx")) return `${s} without "tx"`;
  if (s === "revised" && !str("message")) return `revised without "message"`;
  if (s === "pending" && typeof body.timeout !== "number") return `pending without a numeric "timeout"`;
  if (s === "action_required" && (!str("message") || !str("action_url"))) return `action_required without "message" and "action_url"`;
  if (s === "rejected" && !str("error")) return `rejected without "error"`;
  if (s === "rejected" && http !== 400) return `rejected with HTTP ${http}, not 400`;
  if (s !== "rejected" && http !== 200) return `${s} with HTTP ${http}, not 200`;
  return null;
}

function issuerSignatures(tx: Transaction | FeeBumpTransaction, issuer: Keypair): number {
  const count = (t: Transaction | FeeBumpTransaction) => {
    const hash = t.hash();
    return t.signatures.filter((s) => issuer.verify(hash, s.signature)).length;
  };
  return tx instanceof FeeBumpTransaction ? count(tx) + count(tx.innerTransaction) : count(tx);
}

/** A Stellar amount in stroops, or -1 for something that isn't one. */
function stroops(a: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(a.trim());
  return m ? BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0")) : -1n;
}

const base = (a: string) => (a.startsWith("M") ? MuxedAccount.fromAddress(a, "0").baseAccount().accountId() : a);

function isIssuerOp(op: OperationRecord | undefined, tx: Transaction, issuer: string): boolean {
  return op !== undefined && base(op.source ?? tx.source) === issuer;
}

type Rewriter = (rec: OperationRecord) => OperationRecord;

/** The revision's operations rebuilt from their decoded form, or null for a type it can't rebuild. */
function rewrite(tx: Transaction, change: Rewriter): xdr.Operation[] | null {
  const out: xdr.Operation[] = [];
  for (const rec of tx.operations.map(change)) {
    const source = rec.source ? { source: rec.source } : {};
    if (rec.type === "payment") {
      out.push(Operation.payment({ destination: rec.destination, asset: rec.asset, amount: rec.amount, ...source }));
    } else if (rec.type === "setTrustLineFlags") {
      out.push(Operation.setTrustLineFlags({ trustor: rec.trustor, asset: rec.asset, flags: rec.flags, ...source }));
    } else if (rec.type === "allowTrust") {
      out.push(Operation.allowTrust({ trustor: rec.trustor, assetCode: rec.assetCode, authorize: rec.authorize, ...source }));
    } else {
      return null;
    }
  }
  return out;
}

function swapAsset(rec: OperationRecord, from: string, to: string, issuer: string): OperationRecord {
  const other = new Asset(to, issuer);
  if (rec.type === "payment" && rec.asset.code === from && rec.asset.issuer === issuer) return { ...rec, asset: other };
  if (rec.type === "setTrustLineFlags" && rec.asset.code === from && rec.asset.issuer === issuer) return { ...rec, asset: other };
  if (rec.type === "allowTrust" && rec.assetCode === from) return { ...rec, assetCode: to };
  return rec;
}
