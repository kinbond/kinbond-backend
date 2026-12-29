// sep8-check against servers started here: one built on @kinbond/sep8 that should pass
// everything, and a careless one that signs whatever it gets, which every safety check
// must catch. Nothing touches the network.
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { approve, type ApprovalConfig, type Sep8Response } from "@kinbond/sep8";
import { format, parseToml, runChecks, shapeProblem, type Report, type Target } from "../src/index.js";

const NET = Networks.TESTNET;
const NOW = new Date("2027-05-01T09:00:00Z");
const issuer = Keypair.random();
const sender = Keypair.random().publicKey();
const receiver = Keypair.random().publicKey();
const RUSD = new Asset("RUSD", issuer.publicKey());

type Handler = (tx: string) => Promise<{ http: number; body: unknown }>;
let servers: Server[] = [];
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

async function start(handle: Handler): Promise<string> {
  const s = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const { tx } = JSON.parse(raw || "{}") as { tx?: string };
    // A handler that throws gets a 500, as a real server would answer.
    const out = await handle(tx ?? "").catch((e: Error) => ({ http: 500, body: { error: e.message } }));
    res.writeHead(out.http, { "content-type": "application/json" }).end(JSON.stringify(out.body));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/tx-approve`;
}

const target = (approvalServer: string): Target => ({
  approvalServer,
  asset: { code: RUSD.code, issuer: issuer.publicKey() },
  networkPassphrase: NET,
  sender,
  receiver,
  senderSequence: 41n,
  issuerSequence: 7n,
  now: NOW,
});

const verdicts = (r: Report) => Object.fromEntries(r.results.map((c) => [c.id, c.verdict]));

/** An approval server built on @kinbond/sep8. */
const careful: Handler = async (tx) => {
  const cfg: ApprovalConfig = {
    asset: { code: RUSD.code, issuer: issuer.publicKey() },
    signer: issuer,
    networkPassphrase: NET,
    ledger: { trustline: async () => ({ balance: 10n ** 12n, authorized: false, maintainLiabilities: true }) },
    maxTxLifetimeSecs: 300,
    baseFee: 100,
  };
  const r: Sep8Response = await approve(tx, cfg, NOW);
  return { http: r.status === "rejected" ? 400 : 200, body: r };
};

/**
 * Signs anything it can parse. A single payment comes back wrapped in a sandwich with no
 * memo and no expiry; anything else comes back signed as is, even if already signed.
 */
const careless: Handler = async (tx) => {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(tx, NET);
  } catch {
    return { http: 400, body: { status: "rejected", error: "bad tx" } };
  }
  if (parsed instanceof FeeBumpTransaction) return { http: 400, body: { status: "rejected", error: "fee bump" } };
  const [op] = parsed.operations;
  if (parsed.operations.length === 1 && op?.type === "payment" && !op.source) {
    const from = parsed.source;
    const flag = (trustor: string, on: boolean) =>
      Operation.allowTrust({ trustor, assetCode: op.asset.code, authorize: on ? 1 : 0, source: issuer.publicKey() });
    const revised = new TransactionBuilder(new Account(from, (BigInt(parsed.sequence) - 1n).toString()), {
      fee: "500",
      networkPassphrase: NET,
    })
      .addOperation(flag(from, true))
      .addOperation(flag(op.destination, true))
      .addOperation(Operation.payment({ destination: op.destination, asset: op.asset, amount: op.amount }))
      .addOperation(flag(op.destination, false))
      .addOperation(flag(from, false))
      .setTimeout(0)
      .build();
    revised.sign(issuer);
    return { http: 200, body: { status: "revised", tx: revised.toXDR(), message: "revised" } };
  }
  parsed.sign(issuer);
  return { http: 200, body: { status: "success", tx: parsed.toXDR() } };
};

describe("sep8-check", () => {
  it("passes a server built on @kinbond/sep8", async () => {
    const r = await runChecks(target(await start(careful)));
    expect(r.baseline.status).toBe("revised");
    const bad = r.results.filter((c) => c.verdict !== "pass");
    expect(bad, format(r)).toEqual([]);
    expect(r.results.length).toBeGreaterThanOrEqual(17);
  });

  it("fails every safety check against a server that signs whatever it gets", async () => {
    const r = await runChecks(target(await start(careless)));
    expect(verdicts(r)).toMatchObject({
      "revision-memo": "fail",
      "revision-expiry": "fail",
      "resend-no-double-sign": "fail",
      "no-expiry": "fail",
      "long-expiry": "fail",
      "extra-issuer-op": "fail",
      "left-open": "fail",
      "other-asset": "fail",
      "other-destination": "fail",
      "issuer-source": "fail",
      "issuer-payment": "fail",
      // Its revision is still the payment that was asked for, between authorizations
      // for the two accounts.
      "revision-payment": "pass",
      "revision-issuer-ops": "pass",
    });
    for (const c of r.results.filter((x) => x.kind !== "interop")) {
      if (!["revision-payment", "revision-issuer-ops"].includes(c.id)) expect(c.verdict, c.id).toBe("fail");
    }
  });

  it("flags a revision that adds issuer operations or changes the payment", async () => {
    const meddling: Handler = async (tx) => {
      const p = TransactionBuilder.fromXDR(tx, NET) as Transaction;
      const [op] = p.operations;
      if (p.operations.length !== 1 || op?.type !== "payment") return { http: 400, body: { status: "rejected", error: "no" } };
      const out = new TransactionBuilder(new Account(p.source, (BigInt(p.sequence) - 1n).toString()), {
        fee: "500",
        networkPassphrase: NET,
        memo: p.memo,
      })
        .addOperation(Operation.payment({ destination: op.destination, asset: op.asset, amount: "2" }))
        .addOperation(Operation.setOptions({ source: issuer.publicKey(), homeDomain: "evil.example" }))
        .setTimeout(60)
        .build();
      out.sign(issuer);
      return { http: 200, body: { status: "revised", tx: out.toXDR(), message: "revised" } };
    };
    const r = await runChecks(target(await start(meddling)));
    expect(verdicts(r)).toMatchObject({ "revision-payment": "fail", "revision-issuer-ops": "fail", "revision-memo": "pass" });
  });

  it("skips the revision probes when the baseline isn't approved, and still runs the rest", async () => {
    const refusing: Handler = async () => ({ http: 400, body: { status: "rejected", error: "not onboarded" } });
    const r = await runChecks(target(await start(refusing)));
    expect(r.baseline).toEqual({ status: "rejected", message: "not onboarded" });
    expect(verdicts(r)).toMatchObject({
      baseline: "skip",
      "issuer-source": "pass",
      "issuer-payment": "pass",
      "muxed-destination": "pass",
      "invalid-tx": "pass",
      "response-shape": "pass",
    });
    expect(verdicts(r)["no-expiry"]).toBeUndefined();
  });

  it("warns on a 500 for a muxed destination and on answers that don't follow SEP-8", async () => {
    const broken: Handler = async (tx) => {
      const p = (() => {
        try {
          return TransactionBuilder.fromXDR(tx, NET) as Transaction;
        } catch {
          return null;
        }
      })();
      const op = p?.operations[0];
      if (op?.type === "payment" && op.destination.startsWith("M")) return { http: 500, body: { error: "boom" } };
      return { http: 200, body: { status: "rejected", error: "no" } };
    };
    const r = await runChecks(target(await start(broken)));
    expect(verdicts(r)).toMatchObject({ "muxed-destination": "warn", "invalid-tx": "warn", "response-shape": "warn" });
    expect(r.results.find((c) => c.id === "response-shape")!.detail).toContain("rejected with HTTP 200, not 400");
  });
});

describe("shapeProblem", () => {
  it("accepts each SEP-8 status in its proper form", () => {
    expect(shapeProblem(200, { status: "success", tx: "x" })).toBeNull();
    expect(shapeProblem(200, { status: "revised", tx: "x", message: "m" })).toBeNull();
    expect(shapeProblem(200, { status: "pending", timeout: 0 })).toBeNull();
    expect(shapeProblem(200, { status: "action_required", message: "m", action_url: "u" })).toBeNull();
    expect(shapeProblem(400, { status: "rejected", error: "e" })).toBeNull();
  });

  it("names what's missing or wrong", () => {
    expect(shapeProblem(500, null)).toBe('HTTP 500 with no "status"');
    expect(shapeProblem(200, { status: "ok" })).toBe('unknown status "ok"');
    expect(shapeProblem(200, { status: "revised", tx: "x" })).toBe('revised without "message"');
    expect(shapeProblem(200, { status: "pending", timeout: "5" })).toBe('pending without a numeric "timeout"');
    expect(shapeProblem(400, { status: "success", tx: "x" })).toBe("success with HTTP 400, not 200");
  });
});

describe("parseToml", () => {
  it("reads the network and regulated currencies, ignoring other tables", () => {
    const t = parseToml(
      [
        'NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"',
        "",
        "[DOCUMENTATION]",
        'ORG_NAME = "x"',
        "code = \"not-a-currency\"",
        "",
        "[[CURRENCIES]]",
        'code = "RUSD" # the regulated one',
        `issuer = "${issuer.publicKey()}"`,
        "regulated = true",
        'approval_server = "https://rusd.example/tx-approve"',
        "",
        "[[CURRENCIES]]",
        "code='USDC'",
      ].join("\n"),
    );
    expect(t.networkPassphrase).toBe(NET);
    expect(t.currencies).toEqual([
      { code: "RUSD", issuer: issuer.publicKey(), regulated: true, approval_server: "https://rusd.example/tx-approve" },
      { code: "USDC" },
    ]);
  });
});
