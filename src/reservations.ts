// Transfers the server has approved that haven't settled yet.
//
// The holding cap and the sender's balance are read from Horizon, which only shows settled
// transfers. An approved transaction stays valid until its maxTime (up to
// `maxTxLifetimeSecs`), so without this two approvals a few seconds apart would both see the
// old balances and together put a receiver over the cap.
//
// Held in memory: correct for one server process, which is how Kinbond runs. Several
// instances behind a load balancer would each see only their own approvals. A restart
// forgets reservations, which at worst reopens the window for transactions approved in the
// last `maxTxLifetimeSecs`.

export interface Reservation {
  /** Transaction source and sequence number. At most one transaction per key can apply. */
  key: string;
  source: string;
  sequence: bigint;
  from: string;
  to: string;
  amount: bigint;
  /** The transaction's maxTime, unix seconds. It can't apply after this. */
  until: number;
}

/** Ledger close times and our clock can differ a little; keep a reservation this much longer. */
const CLOCK_SLACK_S = 30;

export const reservationKey = (source: string, sequence: bigint) => `${source}:${sequence}`;

export class Reservations {
  private byKey = new Map<string, Reservation>();

  /**
   * Drop reservations that can no longer settle (past their maxTime) and, among those
   * touching `accounts`, any whose source account has used that sequence number: the
   * transaction (or another with the same number) has applied or failed, so Horizon's
   * balances already tell the truth.
   */
  async prune(
    accounts: string[],
    nowS: number,
    sequence?: (account: string) => Promise<bigint | null>,
  ): Promise<void> {
    for (const [k, r] of this.byKey) {
      if (r.until + CLOCK_SLACK_S < nowS) this.byKey.delete(k);
    }
    if (!sequence) return;
    const relevant = [...this.byKey.values()].filter(
      (r) => accounts.includes(r.from) || accounts.includes(r.to),
    );
    const sources = [...new Set(relevant.map((r) => r.source))];
    const seqs = new Map(await Promise.all(sources.map(async (s) => [s, await sequence(s)] as const)));
    for (const r of relevant) {
      const current = seqs.get(r.source);
      if (current != null && current >= r.sequence) this.byKey.delete(r.key);
    }
  }

  /** Approved, unsettled amount on its way to `account`, not counting `except`. */
  incoming(account: string, except: string): bigint {
    return this.sum((r) => r.to === account && r.key !== except);
  }

  /** Approved, unsettled amount leaving `account`, not counting `except`. */
  outgoing(account: string, except: string): bigint {
    return this.sum((r) => r.from === account && r.key !== except);
  }

  /** Record an approval, replacing any earlier one with the same key. */
  put(r: Reservation): void {
    this.byKey.set(r.key, r);
  }

  get size(): number {
    return this.byKey.size;
  }

  private sum(match: (r: Reservation) => boolean): bigint {
    let total = 0n;
    for (const r of this.byKey.values()) if (match(r)) total += r.amount;
    return total;
  }
}
