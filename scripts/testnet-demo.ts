// End-to-end run on Stellar testnet. It plays issuer, distributor, two
// investors and an outsider against the real approval server over HTTP, then
// pays a coupon through the Soroban distributor.
//
//   npx tsx scripts/testnet-demo.ts <path-to-coupon-distributor.wasm>
//
// Writes the public record of the run (accounts, contract ids, tx hashes,
// result codes) to docs/testnet-run.json and the throwaway secret keys to
// out/testnet-keys.local.json, which is gitignored.
import { spawnSync } from "node:child_process";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import {
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";
import { serve } from "../src/server.js";
import { MemoryRegistry } from "../src/registry.js";
import { horizonLedger, allHolders } from "../src/horizon.js";
import { setHolderState } from "../src/issuer-ops.js";
import { buildCoupons } from "../src/coupons.js";
import type { Policy } from "../src/policy.js";
import type { Sep8Response } from "../src/sep8.js";

// Node's default 250ms per-address connect attempt is too short for some
// links to friendbot/Horizon; curl, which has no such limit, gets through.
setDefaultAutoSelectFamilyAttemptTimeout(3000);

const wasm = process.argv[2];
if (!wasm) throw new Error("usage: testnet-demo.ts <coupon-distributor.wasm>");

const NET = Networks.TESTNET;
const HORIZON = "https://horizon-testnet.stellar.org";
const horizon = new Horizon.Server(HORIZON);
const record: Record<string, unknown> = { startedAt: new Date().toISOString(), steps: [] as unknown[] };
const step = (name: string, data: Record<string, unknown>) => {
  (record.steps as unknown[]).push({ name, ...data });
  console.log(`\n## ${name}\n${JSON.stringify(data, null, 2)}`);
};

// ----- accounts -----------------------------------------------------------
const k = {
  issuer: Keypair.random(),
  distributor: Keypair.random(),
  alice: Keypair.random(), // approved, UK
  bob: Keypair.random(), // approved, US
  mallory: Keypair.random(), // never onboarded
  usdIssuer: Keypair.random(), // issues the demo payout stablecoin
};
await mkdir("out", { recursive: true });
await writeFile(
  "out/testnet-keys.local.json",
  JSON.stringify(Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, kp.secret()])), null, 2),
);
for (const kp of Object.values(k)) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
      if (r.ok) break;
      throw new Error(`friendbot ${r.status}`);
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((res) => setTimeout(res, 2000 * attempt));
    }
  }
}
const BOND = new Asset("KINB27", k.issuer.publicKey());
const KUSD = new Asset("KUSD", k.usdIssuer.publicKey());
record.accounts = Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, kp.publicKey()]));
record.assets = { bond: `${BOND.code}:${BOND.issuer}`, payout: `${KUSD.code}:${KUSD.issuer}` };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isNetwork = (e: any) => !e?.response && /fetch failed|ETIMEDOUT|ECONNRESET|socket/i.test(String(e?.message ?? e));

/** Retry reads on network errors only; a real Horizon answer is final. */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!isNetwork(e) || attempt >= 5) throw e;
      await sleep(1500 * attempt);
    }
  }
}

async function submit(tx: Transaction): Promise<{ ok: boolean; hash: string; codes?: unknown }> {
  const hash = Buffer.from(tx.hash()).toString("hex");
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await horizon.submitTransaction(tx);
      return { ok: true, hash: r.hash };
    } catch (e: any) {
      if (!isNetwork(e) || attempt >= 5) {
        return { ok: false, hash, codes: e?.response?.data?.extras?.result_codes ?? String(e) };
      }
      // The submit may have landed before the connection dropped.
      await sleep(5000);
      try {
        const t = await horizon.transactions().transaction(hash).call();
        return t.successful ? { ok: true, hash } : { ok: false, hash, codes: "failed (seen after retry)" };
      } catch {
        /* not found yet: resubmit, which is safe because the hash is the same */
      }
    }
  }
}

async function build(src: Keypair, ops: any[], signers: Keypair[] = [src]) {
  const acct = await retry(() => horizon.loadAccount(src.publicKey()));
  const b = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: NET }).setTimeout(120);
  ops.forEach((o) => b.addOperation(o));
  const tx = b.build();
  signers.forEach((s) => tx.sign(s));
  return tx;
}

// ----- issuer setup -------------------------------------------------------
// All three flags before any trustline exists: clawback only reaches
// trustlines created after AUTH_CLAWBACK_ENABLED is set.
const setup = await submit(
  await build(k.issuer, [Operation.setOptions({ setFlags: (1 | 2 | 8) as any })]),
);
step("issuer sets AUTH_REQUIRED | AUTH_REVOCABLE | AUTH_CLAWBACK_ENABLED", setup);

for (const n of ["distributor", "alice", "bob", "mallory"] as const) {
  const r = await submit(
    await build(k[n], [Operation.changeTrust({ asset: BOND }), Operation.changeTrust({ asset: KUSD })]),
  );
  if (!r.ok) throw new Error(`${n} trustlines: ${JSON.stringify(r.codes)}`);
}
const issuerKusd = await submit(await build(k.issuer, [Operation.changeTrust({ asset: KUSD })]));
if (!issuerKusd.ok) throw new Error("issuer KUSD trustline");
const fund = await submit(
  await build(k.usdIssuer, [Operation.payment({ destination: k.issuer.publicKey(), asset: KUSD, amount: "10000" })]),
);
if (!fund.ok) throw new Error("fund issuer KUSD");

for (const n of ["distributor", "alice", "bob"] as const) {
  // Setting a flag is idempotent, so retrying after a dropped connection is safe.
  const hash = await retry(() => setHolderState({
    horizonUrl: HORIZON,
    networkPassphrase: NET,
    issuer: k.issuer,
    asset: BOND,
    holder: k[n].publicKey(),
    action: "admit",
  }));
  step(`admit ${n} (trustline -> AUTHORIZED_TO_MAINTAIN_LIABILITIES)`, { hash });
}

// Issuance is an issuer action, so it is the one sandwich the server never builds.
const flag = (who: string, open: boolean) =>
  Operation.setTrustLineFlags({
    trustor: who,
    asset: BOND,
    flags: open
      ? { authorized: true, authorizedToMaintainLiabilities: false }
      : { authorized: false, authorizedToMaintainLiabilities: true },
  });
const issue = await submit(
  await build(k.issuer, [
    flag(k.distributor.publicKey(), true),
    Operation.payment({ destination: k.distributor.publicKey(), asset: BOND, amount: "100000" }),
    flag(k.distributor.publicKey(), false),
  ]),
);
step("issue 100,000 KINB27 to the distributor", issue);

// ----- approval server ----------------------------------------------------
const policy: Policy = {
  asset: { code: BOND.code, issuer: k.issuer.publicKey() },
  distributors: [k.distributor.publicKey()],
  allowedResidency: ["GB", "US", "CA", "DE"],
  maxHolding: String(50_000n * 10_000_000n),
  lockupUntil: "2020-01-01T00:00:00Z",
  closedRegister: [],
  maxTxLifetimeSecs: 300,
  baseFee: 100,
  actionUrl: "http://localhost/onboard",
};
const registry = new MemoryRegistry([
  { account: k.alice.publicKey(), status: "approved", residency: "GB", updatedAt: new Date().toISOString() },
  { account: k.bob.publicKey(), status: "approved", residency: "US", updatedAt: new Date().toISOString() },
]);
const srv = await serve(
  {
    context: () => ({
      policy,
      registry,
      ledger: horizonLedger(HORIZON, BOND.code, BOND.issuer),
      issuer: k.issuer,
      networkPassphrase: NET,
      now: new Date(),
    }),
    toml: { networkPassphrase: NET, approvalServer: "x", orgName: "demo", name: "demo", desc: "demo" },
  },
  0,
);
const api = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

async function askApproval(tx: Transaction): Promise<Sep8Response> {
  const r = await fetch(`${api}/tx-approve`, { method: "POST", body: JSON.stringify({ tx: tx.toXDR() }) });
  return (await r.json()) as Sep8Response;
}

/** What a SEP-8 wallet does: build a plain payment, ask, sign the revision, submit. */
async function walletTransfer(from: Keypair, to: Keypair, amount: string) {
  const plain = await build(from, [Operation.payment({ destination: to.publicKey(), asset: BOND, amount })], []);
  const verdict = await askApproval(plain);
  if (verdict.status !== "revised" && verdict.status !== "success") return { verdict };
  const tx = TransactionBuilder.fromXDR(verdict.tx, NET) as Transaction;
  tx.sign(from);
  return { verdict: { status: verdict.status, ops: tx.operations.length }, chain: await submit(tx) };
}

step("distributor sells 1,000 to alice via the approval server", await walletTransfer(k.distributor, k.alice, "1000"));
step("distributor sells 400 to bob via the approval server", await walletTransfer(k.distributor, k.bob, "400"));
step("alice transfers 250 to bob via the approval server", await walletTransfer(k.alice, k.bob, "250"));
step("alice -> mallory (not onboarded) is refused by the server", await walletTransfer(k.alice, k.mallory, "10"));
step("mallory -> anyone is sent to onboarding", await walletTransfer(k.mallory, k.bob, "1"));

// Going around the server: a plain payment straight to the network.
const bypass = await build(k.alice, [
  Operation.payment({ destination: k.bob.publicKey(), asset: BOND, amount: "1" }),
]);
step("alice submits a plain payment, skipping the server", await submit(bypass));

// ----- Soroban ------------------------------------------------------------
// --network must come before the `--` that starts the contract's own args.
// The CLI prints the tx hash on stderr, so keep it for the run record.
function run(args: string[]): { status: number | null; out: string; err: string; tx?: string } {
  const sep = args.indexOf("--");
  const full = sep < 0 ? [...args, "--network", "testnet"] : [...args.slice(0, sep), "--network", "testnet", ...args.slice(sep)];
  const r = spawnSync("stellar", full, { encoding: "utf8" });
  const tx = /Signing transaction: ([0-9a-f]{64})/g;
  let m: RegExpExecArray | null;
  let last: string | undefined;
  while ((m = tx.exec(r.stderr))) last = m[1];
  return { status: r.status, out: r.stdout.trim(), err: r.stderr, ...(last ? { tx: last } : {}) };
}
const cli = (args: string[]) => {
  const r = run(args);
  if (r.status !== 0) throw new Error(r.err.split("\n").filter((l) => /error/i.test(l)).join("\n"));
  return r.out;
};
const cliTry = (args: string[]) => {
  const r = run(args);
  if (r.status === 0) return { ok: true, out: r.out, ...(r.tx ? { tx: r.tx } : {}) };
  return { ok: false, error: r.err.split("\n").filter((l) => /error/i.test(l)).slice(0, 4) };
};

const bondSac = cli(["contract", "asset", "deploy", "--asset", `${BOND.code}:${BOND.issuer}`, "--source-account", k.issuer.secret()]);
const kusdSac = cli(["contract", "asset", "deploy", "--asset", `${KUSD.code}:${KUSD.issuer}`, "--source-account", k.issuer.secret()]);
record.contracts = { bondSac, kusdSac };
step("deploy Stellar Asset Contracts", { bondSac, kusdSac });

// Going around the server, Soroban edition: the SAC enforces the same
// trustline flags, so a resting holder cannot move the bond here either.
step(
  "alice calls the bond SAC's transfer directly, skipping the server",
  cliTry([
    "contract", "invoke", "--id", bondSac, "--source-account", k.alice.secret(), "--send", "yes", "--",
    "transfer", "--from", k.alice.publicKey(), "--to", k.bob.publicKey(), "--amount", "10000000",
  ]),
);
step(
  "authorized() as the SAC reports it for a resting holder",
  cliTry(["contract", "invoke", "--id", bondSac, "--source-account", k.alice.secret(), "--send", "no", "--", "authorized", "--id", k.alice.publicKey()]),
);

const dist = cli([
  "contract", "deploy", "--wasm", wasm, "--source-account", k.issuer.secret(), "--",
  "--admin", k.issuer.publicKey(), "--compliance", k.issuer.publicKey(), "--payout", kusdSac,
]);
(record.contracts as any).couponDistributor = dist;
step("deploy coupon distributor", { dist });

// Close the register for period 1 and show transfers stop.
const now = Date.now();
policy.closedRegister = [
  { period: 1, from: new Date(now - 60_000).toISOString(), to: new Date(now + 3_600_000).toISOString() },
];
step("register closed: alice -> bob is refused", await walletTransfer(k.alice, k.bob, "1"));

const { ledger, holders } = await retry(() => allHolders(HORIZON, BOND.code, BOND.issuer));
const coupons = await buildCoupons({
  contract: dist,
  period: 1,
  recordLedger: ledger,
  holders,
  terms: { couponBps: 600, periodsPerYear: 2 },
  registry,
  exclude: [k.issuer.publicKey(), k.distributor.publicKey()],
});
await writeFile("out/coupons-1.json", JSON.stringify(coupons, null, 2));
step("snapshot of the closed register", {
  recordLedger: ledger,
  root: coupons.root,
  total: coupons.total,
  claims: coupons.claims.map((c) => ({ holder: c.holder, amount: c.amount })),
  excluded: coupons.excluded,
});

const deadline = Math.floor(now / 1000) + 30 * 86_400;
step(
  "open period 1 (funds the full total from the issuer)",
  cliTry([
    "contract", "invoke", "--id", dist, "--source-account", k.issuer.secret(), "--send", "yes", "--",
    "open_period", "--period", "1", "--root", coupons.root, "--total", coupons.total,
    "--record_ledger", String(ledger), "--deadline", String(deadline),
  ]),
);

// The distributor pushes coupons: anyone may submit a claim, the money only goes to the holder.
for (const c of coupons.claims) {
  const name = c.holder === k.alice.publicKey() ? "alice" : "bob";
  step(
    `distributor pushes ${name}'s coupon`,
    cliTry([
      "contract", "invoke", "--id", dist, "--source-account", k.distributor.secret(), "--send", "yes", "--",
      "claim", "--period", "1", "--holder", c.holder, "--amount", c.amount, "--proof", JSON.stringify(c.proof),
    ]),
  );
}
const first = coupons.claims[0]!;
step(
  "the same claim again is refused",
  cliTry([
    "contract", "invoke", "--id", dist, "--source-account", k.distributor.secret(), "--send", "yes", "--",
    "claim", "--period", "1", "--holder", first.holder, "--amount", first.amount, "--proof", JSON.stringify(first.proof),
  ]),
);

const kusd = async (who: Keypair) =>
  (await retry(() => horizon.loadAccount(who.publicKey()))).balances.find(
    (b: any) => b.asset_code === "KUSD" && b.asset_issuer === k.usdIssuer.publicKey(),
  )?.balance;
const bondBal = async (who: Keypair) =>
  (await retry(() => horizon.loadAccount(who.publicKey()))).balances.find(
    (b: any) => b.asset_code === BOND.code && b.asset_issuer === BOND.issuer,
  );
step("final balances", {
  alice: { KUSD: await kusd(k.alice), bond: await bondBal(k.alice) },
  bob: { KUSD: await kusd(k.bob), bond: await bondBal(k.bob) },
});

srv.close();
record.finishedAt = new Date().toISOString();
await mkdir("docs", { recursive: true });
await writeFile("docs/testnet-run.json", JSON.stringify(record, null, 2) + "\n");
console.log("\nwrote docs/testnet-run.json");
