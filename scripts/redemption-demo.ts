// Redemption at maturity, end to end on testnet, with a separate short-dated demo bond so the
// main demo bond is left alone.
//
//   npx tsx scripts/redemption-demo.ts <kinbond_redemption.wasm>
//
// Alice redeems herself at maturity: one Soroban call authorizes her trustline, burns her
// balance, returns the trustline to rest and pays face value. Bob never acts: after the grace
// period the admin claws his bond back into escrow, and the escrow is then claimed for him.
// The public record goes to docs/redemption-run.json; throwaway keys to out/.
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";

setDefaultAutoSelectFamilyAttemptTimeout(3000);
const wasm = process.argv[2];
if (!wasm) throw new Error("usage: redemption-demo.ts <kinbond_redemption.wasm>");

const NET = Networks.TESTNET;
const HORIZON = "https://horizon-testnet.stellar.org";
const horizon = new Horizon.Server(HORIZON);
const record: Record<string, unknown> = { startedAt: new Date().toISOString(), steps: [] as unknown[] };
const step = (name: string, data: Record<string, unknown>) => {
  (record.steps as unknown[]).push({ name, ...data });
  console.log(`\n## ${name}\n${JSON.stringify(data, null, 2)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const k = { issuer: Keypair.random(), alice: Keypair.random(), bob: Keypair.random(), usdIssuer: Keypair.random() };
await mkdir("out", { recursive: true });
await writeFile("out/redemption-keys.local.json", JSON.stringify(Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, kp.secret()]))), { mode: 0o600 });
for (const kp of Object.values(k)) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
      if (r.ok) break;
      throw new Error(String(r.status));
    } catch (e) {
      if (i > 4) throw e;
      await sleep(2000 * i);
    }
  }
}
const BOND = new Asset("KINB26", k.issuer.publicKey());
const USD = new Asset("KUSD", k.usdIssuer.publicKey());
record.accounts = Object.fromEntries(Object.entries(k).map(([n, kp]) => [n, kp.publicKey()]));

async function submit(src: Keypair, ops: any[]): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      const acct = await horizon.loadAccount(src.publicKey());
      const b = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: NET }).setTimeout(120);
      ops.forEach((o) => b.addOperation(o));
      const tx: Transaction = b.build();
      tx.sign(src);
      return (await horizon.submitTransaction(tx)).hash;
    } catch (e: any) {
      if (e?.response?.data?.extras || i > 3) throw new Error(JSON.stringify(e?.response?.data?.extras?.result_codes ?? String(e)));
      await sleep(3000 * i);
    }
  }
}

const flags = (who: string, open: boolean) =>
  Operation.setTrustLineFlags({
    trustor: who,
    asset: BOND,
    flags: open ? { authorized: true, authorizedToMaintainLiabilities: false } : { authorized: false, authorizedToMaintainLiabilities: true },
  });

// Classic setup: regulated issuer, two holders at rest with 750 and 650 bonds.
await submit(k.issuer, [Operation.setOptions({ setFlags: (1 | 2 | 8) as any }), Operation.changeTrust({ asset: USD })]);
for (const h of [k.alice, k.bob]) await submit(h, [Operation.changeTrust({ asset: BOND }), Operation.changeTrust({ asset: USD })]);
step("issue 750 to alice and 650 to bob, both left at rest", {
  tx: await submit(k.issuer, [
    flags(k.alice.publicKey(), true),
    Operation.payment({ destination: k.alice.publicKey(), asset: BOND, amount: "750" }),
    flags(k.alice.publicKey(), false),
    flags(k.bob.publicKey(), true),
    Operation.payment({ destination: k.bob.publicKey(), asset: BOND, amount: "650" }),
    flags(k.bob.publicKey(), false),
  ]),
});
await submit(k.usdIssuer, [Operation.payment({ destination: k.issuer.publicKey(), asset: USD, amount: "2000" })]);

// Soroban: CLI helpers that keep the tx hash for the record.
function run(args: string[]) {
  const sep = args.indexOf("--");
  const full = sep < 0 ? [...args, "--network", "testnet"] : [...args.slice(0, sep), "--network", "testnet", ...args.slice(sep)];
  const r = spawnSync("stellar", full, { encoding: "utf8" });
  const hashes = [...r.stderr.matchAll(/Signing transaction: ([0-9a-f]{64})/g)].map((m) => m[1]);
  const errLines = r.stderr.split("\n").filter((l) => /error/i.test(l)).slice(0, 3);
  return { ok: r.status === 0, out: r.stdout.trim(), ...(hashes.length ? { tx: hashes[hashes.length - 1] } : {}), ...(r.status ? { error: errLines } : {}) };
}
const must = (args: string[]) => {
  const r = run(args);
  if (!r.ok) throw new Error(`${args.join(" ")}: ${JSON.stringify(r.error)}`);
  return r.out;
};
const invoke = (id: string, who: Keypair, fn: string, ...a: string[]) =>
  run(["contract", "invoke", "--id", id, "--source-account", who.secret(), "--send", "yes", "--", fn, ...a]);
/** Read-only call: simulated, never submitted. */
const read = (id: string, fn: string, ...a: string[]) =>
  run(["contract", "invoke", "--id", id, "--source-account", k.issuer.secret(), "--send", "no", "--", fn, ...a]);

const bondSac = must(["contract", "asset", "deploy", "--asset", `${BOND.code}:${BOND.issuer}`, "--source-account", k.issuer.secret()]);
const usdSac = must(["contract", "asset", "deploy", "--asset", `${USD.code}:${USD.issuer}`, "--source-account", k.issuer.secret()]);

// Maturity a little ahead, grace period two minutes after it.
const now = Math.floor(Date.now() / 1000);
const maturity = now + 90;
const forceAfter = maturity + 120;
const redemption = must([
  "contract", "deploy", "--wasm", wasm, "--source-account", k.issuer.secret(), "--",
  "--admin", k.issuer.publicKey(), "--compliance", k.issuer.publicKey(), "--bond", bondSac, "--payout", usdSac,
  "--maturity", String(maturity), "--force_after", String(forceAfter), "--face_num", "1", "--face_den", "1",
]);
record.contracts = { bondSac, usdSac, redemption };
record.terms = { maturity: new Date(maturity * 1000).toISOString(), forceAfter: new Date(forceAfter * 1000).toISOString(), face: "1/1" };
step("deploy redemption contract", { redemption, bondSac, usdSac });

step("issuer hands the bond SAC admin to the redemption contract", invoke(bondSac, k.issuer, "set_admin", "--new_admin", redemption));
step("contract reports ready", read(redemption, "ready"));
step("issuer funds 1,400 KUSD of principal", invoke(redemption, k.issuer, "fund", "--amount", String(1400 * 1e7)));

step("alice tries to redeem before maturity", invoke(redemption, k.alice, "redeem", "--holder", k.alice.publicKey()));

async function line(who: Keypair, asset: Asset): Promise<any> {
  for (let i = 1; ; i++) {
    try {
      const acct = await horizon.loadAccount(who.publicKey());
      return acct.balances.find((b: any) => b.asset_code === asset.code && b.asset_issuer === asset.issuer);
    } catch (e) {
      if (i > 5) throw e;
      await sleep(3000 * i);
    }
  }
}

while (Math.floor(Date.now() / 1000) < maturity + 10) await sleep(5000);
step("alice redeems at maturity (one call: authorize, burn, back to rest, pay)", invoke(redemption, k.alice, "redeem", "--holder", k.alice.publicKey()));
const a = await line(k.alice, BOND);
step("alice's trustline after redeeming, from Horizon", {
  balance: a.balance,
  is_authorized: a.is_authorized,
  is_authorized_to_maintain_liabilities: a.is_authorized_to_maintain_liabilities,
  KUSD: (await line(k.alice, USD)).balance,
});
step("bob does nothing; the admin tries to claw back before the grace period ends", invoke(redemption, k.issuer, "force_redeem", "--holder", k.bob.publicKey()));

while (Math.floor(Date.now() / 1000) < forceAfter + 10) await sleep(5000);
step("after the grace period the admin claws bob's bond back into escrow", invoke(redemption, k.issuer, "force_redeem", "--holder", k.bob.publicKey()));
step("bob's escrow", read(redemption, "owed", "--holder", k.bob.publicKey()));
step("the issuer pushes bob's escrow to him (anyone may; it only pays bob)", invoke(redemption, k.issuer, "claim", "--holder", k.bob.publicKey()));
step("claiming again", invoke(redemption, k.issuer, "claim", "--holder", k.bob.publicKey()));
const b = await line(k.bob, BOND);
step("final state", {
  alice: { bond: a.balance, KUSD: (await line(k.alice, USD)).balance },
  bob: { bond: b.balance, KUSD: (await line(k.bob, USD)).balance, bond_trustline_clawback_enabled: b.is_clawback_enabled },
  total_retired: read(redemption, "total_retired").out,
  available: read(redemption, "available").out,
});
step("hand the SAC admin back to the issuer", invoke(redemption, k.issuer, "release_bond_admin", "--new_admin", k.issuer.publicKey()));
step("contract no longer ready", read(redemption, "ready"));

record.finishedAt = new Date().toISOString();
await mkdir("docs", { recursive: true });
await writeFile("docs/redemption-run.json", JSON.stringify(record, null, 2) + "\n");
console.log("\nwrote docs/redemption-run.json");
