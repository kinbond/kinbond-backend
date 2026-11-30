// SEP-1 stellar.toml declaring the bond as a SEP-8 regulated asset.
import type { Policy } from "./policy.js";

export interface TomlInfo {
  networkPassphrase: string;
  approvalServer: string;
  orgName: string;
  name: string;
  desc: string;
  /** SEP-10, when enabled. */
  webAuthEndpoint?: string;
  signingKey?: string;
}

const q = (s: string) => JSON.stringify(s); // TOML basic strings share JSON escaping

export function stellarToml(policy: Policy, info: TomlInfo): string {
  const criteria =
    `Holders must be onboarded investors resident in ${policy.allowedResidency.join(", ")}. ` +
    `No secondary transfers before ${policy.lockupUntil}. ` +
    `Maximum holding ${BigInt(policy.maxHolding) / 10_000_000n} units. ` +
    "The register closes before each coupon record date.";
  return [
    `NETWORK_PASSPHRASE = ${q(info.networkPassphrase)}`,
    ...(info.webAuthEndpoint && info.signingKey
      ? [`WEB_AUTH_ENDPOINT = ${q(info.webAuthEndpoint)}`, `SIGNING_KEY = ${q(info.signingKey)}`]
      : []),
    "",
    "[DOCUMENTATION]",
    `ORG_NAME = ${q(info.orgName)}`,
    "",
    "[[CURRENCIES]]",
    `code = ${q(policy.asset.code)}`,
    `issuer = ${q(policy.asset.issuer)}`,
    `name = ${q(info.name)}`,
    `desc = ${q(info.desc)}`,
    "display_decimals = 2",
    "regulated = true",
    `approval_server = ${q(info.approvalServer)}`,
    `approval_criteria = ${q(criteria)}`,
    "",
  ].join("\n");
}
