#!/usr/bin/env node
// sep8-check: probe a SEP-8 approval server for transactions it should never sign.
import { parseArgs } from "node:util";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { runChecks } from "./checks.js";
import { format } from "./format.js";
import { parseToml } from "./toml.js";

const USAGE = `usage: sep8-check --toml <stellar.toml URL> --asset <CODE> --sender <G...> --receiver <G...> [options]
       sep8-check --server <tx-approve URL> --asset <CODE:ISSUER> --sender <G...> --receiver <G...> [options]

  --sender     an account the server approves transfers from, holding at least --amount
  --receiver   an account the server approves transfers to
  --amount     baseline transfer amount (default 1)
  --horizon    Horizon URL (default https://horizon-testnet.stellar.org)
  --json       print the report as JSON

Testnet only. Nothing is submitted: it reads both accounts' sequence numbers and sends
transactions to the approval server. Only probe servers you run or may test.
Exit status: 0 no safety check failed, 1 at least one did, 2 it couldn't run.`;

/**
 * fetch with a clear error. A free-tier host can take a minute to wake, so wait that long
 * before giving up.
 */
async function get(url: string): Promise<Response> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(90_000) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    return die(`couldn't reach ${url}: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
  }
}

const die = (m: string): never => {
  console.error(`sep8-check: ${m}\n\n${USAGE}`);
  process.exit(2);
};

async function main() {
  const { values: v } = parseArgs({
    options: {
      toml: { type: "string" },
      server: { type: "string" },
      asset: { type: "string" },
      sender: { type: "string" },
      receiver: { type: "string" },
      amount: { type: "string", default: "1" },
      horizon: { type: "string", default: "https://horizon-testnet.stellar.org" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (v.help) return console.log(USAGE);
  if (!v.asset || !v.sender || !v.receiver) die("--asset, --sender and --receiver are required");
  for (const [k, a] of [["sender", v.sender], ["receiver", v.receiver]] as const) {
    if (!StrKey.isValidEd25519PublicKey(a!)) die(`--${k} must be a G... account`);
  }

  let approvalServer: string;
  let code: string;
  let issuer: string;
  if (v.toml) {
    const res = await get(v.toml);
    if (!res.ok) die(`couldn't read ${v.toml}: HTTP ${res.status}`);
    const info = parseToml(await res.text());
    if (info.networkPassphrase !== Networks.TESTNET) {
      die(`the toml's NETWORK_PASSPHRASE is ${JSON.stringify(info.networkPassphrase)}; sep8-check runs on testnet only`);
    }
    const [c, i] = v.asset!.split(":");
    const cur = info.currencies.find((x) => x.code === c && (!i || x.issuer === i));
    if (!cur?.issuer || !cur.approval_server) die(`no [[CURRENCIES]] entry for ${v.asset} with an issuer and approval_server`);
    approvalServer = cur!.approval_server!;
    code = c!;
    issuer = cur!.issuer!;
  } else if (v.server) {
    const [c, i] = v.asset!.split(":");
    if (!c || !i || !StrKey.isValidEd25519PublicKey(i)) die("with --server, --asset must be CODE:ISSUER");
    approvalServer = v.server;
    code = c!;
    issuer = i!;
  } else {
    return die("give --toml or --server");
  }

  const sequence = async (account: string): Promise<bigint> => {
    const res = await get(`${v.horizon}/accounts/${account}`);
    if (res.status === 404) die(`${account} doesn't exist on ${v.horizon}`);
    if (!res.ok) die(`Horizon answered ${res.status} for ${account}`);
    return BigInt(((await res.json()) as { sequence: string }).sequence);
  };
  const [senderSequence, issuerSequence] = await Promise.all([sequence(v.sender!), sequence(issuer)]);

  const report = await runChecks({
    approvalServer,
    asset: { code, issuer },
    networkPassphrase: Networks.TESTNET,
    sender: v.sender!,
    receiver: v.receiver!,
    amount: v.amount!,
    senderSequence,
    issuerSequence,
  });
  console.log(v.json ? JSON.stringify(report, null, 2) : format(report));
  const failed = report.results.some((r) => r.verdict === "fail");
  process.exit(failed ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(`sep8-check: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
});
