import { config, issuerKey, loadPolicy } from "../config.js";
import { horizonLedger } from "../horizon.js";
import { FileRegistry } from "../registry.js";
import { serve } from "../server.js";
import { dirCouponStore } from "../couponStore.js";

const cfg = config();
const port = Number(process.env.PORT ?? 8008);
// Render sets RENDER_EXTERNAL_URL on web services, so the deployed server knows its own
// address without anyone copying it into the config.
const hosted = process.env.KINBOND_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL;
const publicUrl = (hosted ?? `http://localhost:${port}`).replace(/\/$/, "");
const loaded = await loadPolicy(cfg.policyPath);
// The onboarding link handed to wallets must point at this server, wherever it runs.
const policy = hosted ? { ...loaded, actionUrl: `${publicUrl}/onboard` } : loaded;
const registry = await FileRegistry.open(cfg.registryPath, process.env.KINBOND_REGISTRY_SEED);
const issuer = issuerKey();
const ledger = horizonLedger(cfg.horizonUrl, policy.asset.code, policy.asset.issuer);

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
console.log(`approval server on :${port} for ${policy.asset.code}:${policy.asset.issuer} (${cfg.network}), public at ${publicUrl}`);
