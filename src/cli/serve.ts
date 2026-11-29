import { config, issuerKey, loadPolicy } from "../config.js";
import { horizonLedger } from "../horizon.js";
import { FileRegistry } from "../registry.js";
import { serve } from "../server.js";
import { dirCouponStore } from "../couponStore.js";

const cfg = config();
const policy = await loadPolicy(cfg.policyPath);
const registry = await FileRegistry.open(cfg.registryPath);
const issuer = issuerKey();
const ledger = horizonLedger(cfg.horizonUrl, policy.asset.code, policy.asset.issuer);
const port = Number(process.env.PORT ?? 8008);
const publicUrl = process.env.KINBOND_PUBLIC_URL ?? `http://localhost:${port}`;

await serve(
  {
    context: () => ({
      policy,
      registry,
      ledger,
      issuer,
      networkPassphrase: cfg.networkPassphrase,
      now: new Date(),
    }),
    coupons: dirCouponStore(process.env.KINBOND_COUPONS_DIR ?? "out"),
    toml: {
      networkPassphrase: cfg.networkPassphrase,
      approvalServer: `${publicUrl}/tx-approve`,
      orgName: process.env.KINBOND_ORG_NAME ?? "Kinbond demo issuer",
      name: process.env.KINBOND_ASSET_NAME ?? "Kinbond demo diaspora bond",
      desc: "Testnet reference bond. Not an offer of securities.",
    },
  },
  port,
);
console.log(`approval server on :${port} for ${policy.asset.code}:${policy.asset.issuer} (${cfg.network})`);
