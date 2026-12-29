export type Verdict = "pass" | "fail" | "warn" | "skip";

/** What a check protects. Safety checks fail; interoperability checks only warn. */
export type Kind = "issuer-safety" | "holder-safety" | "interop";

export interface CheckResult {
  id: string;
  title: string;
  kind: Kind;
  verdict: Verdict;
  detail: string;
}

export interface Target {
  /** The `/tx-approve` URL. */
  approvalServer: string;
  asset: { code: string; issuer: string };
  networkPassphrase: string;
  /** An account the server will approve a transfer from, and holding at least `amount`. */
  sender: string;
  /** An account the server will approve a transfer to. */
  receiver: string;
  /** The sender's current sequence number. Every probe uses the next one; nothing is submitted. */
  senderSequence: bigint;
  /** The issuer account's current sequence number, for the probe sourced from it. */
  issuerSequence?: bigint;
  /** Amount for the baseline transfer. Default "1". */
  amount?: string;
  now?: Date;
  fetch?: typeof fetch;
  /** How long to wait for each answer. Default 15 s. */
  timeoutMs?: number;
}

export interface Report {
  target: { approvalServer: string; asset: string; sender: string; receiver: string };
  /** What the server answered to the plain transfer every probe starts from. */
  baseline: { status: string; message?: string };
  results: CheckResult[];
}
