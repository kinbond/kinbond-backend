// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { get, horizonLedger } from "../src/horizon.js";
import { LedgerUnavailable } from "../src/types.js";

const issuer = Keypair.random().publicKey();
const holder = Keypair.random().publicKey();
const ledger = horizonLedger("https://horizon.test", "KINB27", issuer);

const answer = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("horizon reads", () => {
  it("a 5xx or rate limit is LedgerUnavailable", async () => {
    for (const status of [500, 502, 503, 504, 429]) {
      vi.stubGlobal("fetch", answer(status));
      await expect(ledger.trustline(holder)).rejects.toBeInstanceOf(LedgerUnavailable);
    }
  });

  it("a connection that fails twice is LedgerUnavailable", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetch);
    await expect(get("https://horizon.test/x", 0)).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a connection that fails once is retried", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect((await get("https://horizon.test/x", 0)).status).toBe(200);
  });

  it("an unknown account has no trustline, and other 4xx stay plain errors", async () => {
    vi.stubGlobal("fetch", answer(404));
    expect(await ledger.trustline(holder)).toBeNull();
    vi.stubGlobal("fetch", answer(400));
    const e = await ledger.trustline(holder).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(LedgerUnavailable);
  });

  it("reads the bond trustline from the account", async () => {
    vi.stubGlobal(
      "fetch",
      answer(200, {
        balances: [
          { asset_type: "native", balance: "5.0000000" },
          {
            asset_type: "credit_alphanum12",
            asset_code: "KINB27",
            asset_issuer: issuer,
            balance: "750.0000000",
            is_authorized: false,
            is_authorized_to_maintain_liabilities: true,
          },
        ],
      }),
    );
    expect(await ledger.trustline(holder)).toEqual({
      balance: 7_500_000_000n,
      authorized: false,
      maintainLiabilities: true,
    });
  });

  it("reads an account's sequence number, or null for an unknown account", async () => {
    vi.stubGlobal("fetch", answer(200, { sequence: "4294967298", balances: [] }));
    expect(await ledger.sequence!(holder)).toBe(4_294_967_298n);
    vi.stubGlobal("fetch", answer(404));
    expect(await ledger.sequence!(holder)).toBeNull();
  });
});
