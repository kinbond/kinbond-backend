// Everything the CLIs read from the environment, in one place.
import { readFile } from "node:fs/promises";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { validatePolicy, type Policy } from "./policy.js";

export interface Config {
  network: "testnet" | "public";
  networkPassphrase: string;
  horizonUrl: string;
  policyPath: string;
  registryPath: string;
}

export function config(): Config {
  const network = (process.env.KINBOND_NETWORK ?? "testnet") as Config["network"];
  if (network !== "testnet" && network !== "public") {
    throw new Error("KINBOND_NETWORK must be testnet or public");
  }
  return {
    network,
    networkPassphrase: network === "public" ? Networks.PUBLIC : Networks.TESTNET,
    horizonUrl:
      process.env.KINBOND_HORIZON ??
      (network === "public" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org"),
    policyPath: process.env.KINBOND_POLICY ?? "config/policy.json",
    registryPath: process.env.KINBOND_REGISTRY ?? "data/registry.local.json",
  };
}

export async function loadPolicy(path: string): Promise<Policy> {
  return validatePolicy(JSON.parse(await readFile(path, "utf8")) as Policy);
}

/** The issuer key signs approvals. Never logged, never written to disk. */
export function issuerKey(): Keypair {
  const s = process.env.KINBOND_ISSUER_SECRET;
  if (!s) throw new Error("KINBOND_ISSUER_SECRET is not set");
  return Keypair.fromSecret(s);
}
