// Thin Horizon reads. Plain fetch keeps the approval path easy to audit.
import { toStroops } from "./amount.js";
import type { LedgerView, Trustline } from "./sep8.js";

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  is_authorized?: boolean;
  is_authorized_to_maintain_liabilities?: boolean;
}

export interface Holder extends Trustline {
  account: string;
}

/** One retry on a dropped connection; any HTTP answer is returned as is. */
async function get(url: string): Promise<Response> {
  try {
    return await fetch(url);
  } catch {
    await new Promise((r) => setTimeout(r, 1000));
    return fetch(url);
  }
}

export function horizonLedger(horizonUrl: string, code: string, issuer: string): LedgerView {
  return {
    async trustline(account) {
      const res = await get(`${horizonUrl}/accounts/${account}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`horizon ${res.status} for ${account}`);
      const body = (await res.json()) as { balances: HorizonBalance[] };
      const b = body.balances.find((x) => x.asset_code === code && x.asset_issuer === issuer);
      return b ? toTrustline(b) : null;
    },
  };
}

const toTrustline = (b: HorizonBalance): Trustline => ({
  balance: toStroops(b.balance),
  authorized: b.is_authorized === true,
  maintainLiabilities: b.is_authorized_to_maintain_liabilities === true,
});

/** Every account holding a trustline to the asset, and the ledger read at. */
export async function allHolders(
  horizonUrl: string,
  code: string,
  issuer: string,
): Promise<{ ledger: number; holders: Holder[] }> {
  const ledger = await latestLedger(horizonUrl);
  const holders: Holder[] = [];
  let url = `${horizonUrl}/accounts?asset=${code}:${issuer}&limit=200&order=asc`;
  for (;;) {
    const res = await get(url);
    if (!res.ok) throw new Error(`horizon ${res.status} listing holders`);
    const page = (await res.json()) as {
      _embedded: { records: { account_id: string; balances: HorizonBalance[] }[] };
      _links: { next: { href: string } };
    };
    const recs = page._embedded.records;
    for (const r of recs) {
      const b = r.balances.find((x) => x.asset_code === code && x.asset_issuer === issuer);
      if (b) holders.push({ account: r.account_id, ...toTrustline(b) });
    }
    if (recs.length < 200) break;
    url = page._links.next.href;
  }
  return { ledger, holders };
}

export async function latestLedger(horizonUrl: string): Promise<number> {
  const res = await get(`${horizonUrl}/`);
  if (!res.ok) throw new Error(`horizon ${res.status}`);
  const root = (await res.json()) as { history_latest_ledger: number };
  return root.history_latest_ledger;
}

/** Lightweight Horizon reachability check with a short timeout for /health?deep=1. */
export async function checkHorizon(horizonUrl: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const res = await fetch(`${horizonUrl}/`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}
