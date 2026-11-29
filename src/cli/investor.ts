// Operator commands for the investor register.
//
//   npm run investor -- list
//   npm run investor -- approve G... GB    register + admit trustline on-chain
//   npm run investor -- freeze G...        register + clear trustline flags on-chain
import { Asset } from "@stellar/stellar-sdk";
import { config, issuerKey, loadPolicy } from "../config.js";
import { FileRegistry } from "../registry.js";
import { setHolderState } from "../issuer-ops.js";

const [cmd, account, residency] = process.argv.slice(2);
const cfg = config();
const policy = await loadPolicy(cfg.policyPath);
const registry = await FileRegistry.open(cfg.registryPath);
const asset = new Asset(policy.asset.code, policy.asset.issuer);

if (cmd === "list") {
  for (const r of await registry.all()) console.log(`${r.account}  ${r.status.padEnd(8)} ${r.residency}`);
} else if ((cmd === "approve" || cmd === "freeze") && account) {
  const prev = await registry.get(account);
  const res = (residency ?? prev?.residency ?? "").toUpperCase();
  if (cmd === "approve" && !/^[A-Z]{2}$/.test(res)) throw new Error("approve needs a residency code");
  const hash = await setHolderState({
    horizonUrl: cfg.horizonUrl,
    networkPassphrase: cfg.networkPassphrase,
    issuer: issuerKey(),
    asset,
    holder: account,
    action: cmd === "approve" ? "admit" : "freeze",
  });
  await registry.put({
    account,
    status: cmd === "approve" ? "approved" : "rejected",
    residency: res,
    updatedAt: new Date().toISOString(),
    note: `${cmd} tx ${hash}`,
  });
  console.log(`${cmd} ${account}: tx ${hash}`);
} else {
  console.error("usage: investor list | approve <G...> <CC> | freeze <G...>");
  process.exit(2);
}
