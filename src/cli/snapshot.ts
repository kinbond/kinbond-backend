// Read the closed register and write the coupon claims file.
//
//   npm run snapshot -- --contract C... --period 1 --coupon-bps 600 --per-year 2 [--out f.json] [--allow-open]
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { config, loadPolicy } from "../config.js";
import { allHolders } from "../horizon.js";
import { openRegistry } from "../openRegistry.js";
import { buildCoupons } from "../coupons.js";
import { closedWindowAt } from "../policy.js";
import { fromStroops } from "../amount.js";

const { values: a } = parseArgs({
  options: {
    contract: { type: "string" },
    period: { type: "string" },
    "coupon-bps": { type: "string" },
    "per-year": { type: "string" },
    out: { type: "string" },
    "allow-open": { type: "boolean", default: false },
  },
});
if (!a.contract || !a.period || !a["coupon-bps"] || !a["per-year"]) {
  console.error("usage: snapshot --contract C... --period N --coupon-bps BPS --per-year N [--out file]");
  process.exit(2);
}
const cfg = config();
const policy = await loadPolicy(cfg.policyPath);
const period = Number(a.period);

const window = closedWindowAt(policy, new Date());
if (window?.period !== period && !a["allow-open"]) {
  throw new Error(
    `the register is not closed for period ${period}; balances could still move. ` +
      "Run inside the closed window, or pass --allow-open for a dry run.",
  );
}

const opened = await openRegistry({ registryPath: cfg.registryPath, databaseUrl: process.env.DATABASE_URL });
const { ledger, holders } = await allHolders(cfg.horizonUrl, policy.asset.code, policy.asset.issuer);
const file = await buildCoupons({
  contract: a.contract,
  period,
  recordLedger: ledger,
  holders,
  terms: { couponBps: Number(a["coupon-bps"]), periodsPerYear: Number(a["per-year"]) },
  registry: opened.registry,
  exclude: [policy.asset.issuer, ...policy.distributors],
});
const out = a.out ?? `out/coupons-${period}.json`;
await writeFile(out, JSON.stringify(file, null, 2) + "\n");
console.log(
  `period ${period} @ ledger ${ledger}: ${file.claims.length} holders, ` +
    `${fromStroops(BigInt(file.total))} total, ${file.excluded.length} excluded -> ${out}`,
);
console.log(`root ${file.root}`);
await opened.close();
