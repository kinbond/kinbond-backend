// SEP-10 Stellar Web Authentication: prove control of an account by signing a challenge.
//
// The challenge is a sequence-0 transaction, so it can never be submitted to the network;
// signing it only proves key control. It is signed by a dedicated web-auth key, never the
// issuer key, so a leaked auth key can't touch the bond.
import { Keypair, WebAuth, type Horizon } from "@stellar/stellar-sdk";
import { randomUUID } from "node:crypto";
import { signJwt, verifyJwt, type Claims } from "./jwt.js";

export interface WebAuthConfig {
  signingKey: Keypair;
  jwtSecret: string;
  networkPassphrase: string;
  /** The domain serving stellar.toml, e.g. kinbond-backend.onrender.com. */
  homeDomain: string;
  /** The domain serving the auth endpoint (the same server here). */
  webAuthDomain: string;
  /** Full URL of the auth endpoint; also the token issuer. */
  endpoint: string;
  /** The account's signers and medium threshold, or null if it doesn't exist. */
  accountSigners(account: string): Promise<{ signers: Horizon.ServerApi.AccountRecordSigners[]; medThreshold: number } | null>;
  challengeTimeoutSecs?: number;
  tokenTtlSecs?: number;
}

export class AuthError extends Error {}

export function challenge(cfg: WebAuthConfig, account: string): string {
  return WebAuth.buildChallengeTx(
    cfg.signingKey,
    account,
    cfg.homeDomain,
    cfg.challengeTimeoutSecs ?? 300,
    cfg.networkPassphrase,
    cfg.webAuthDomain,
  );
}

/**
 * Checks a signed challenge and returns a JWT for the account. Per SEP-10: an existing
 * account must be signed for by signers meeting its medium threshold; an account that
 * doesn't exist yet must be signed by its master key.
 */
export async function token(cfg: WebAuthConfig, signedXdr: string, nowSecs = Math.floor(Date.now() / 1000)): Promise<{ token: string; account: string }> {
  const server = cfg.signingKey.publicKey();
  let account: string;
  try {
    const read = WebAuth.readChallengeTx(signedXdr, server, cfg.networkPassphrase, cfg.homeDomain, cfg.webAuthDomain);
    if (read.memo) throw new AuthError("memos are not supported");
    // The SDK accepts a challenge for 5 minutes past its own expiry. Hold it to the
    // expiry it states, so a captured signed challenge lives no longer than advertised.
    if (nowSecs > Number(read.tx.timeBounds?.maxTime ?? 0)) throw new AuthError("challenge expired; request a new one");
    account = read.clientAccountID;
    const onChain = await cfg.accountSigners(account);
    if (onChain) {
      WebAuth.verifyChallengeTxThreshold(
        signedXdr,
        server,
        cfg.networkPassphrase,
        Math.max(1, onChain.medThreshold),
        onChain.signers,
        cfg.homeDomain,
        cfg.webAuthDomain,
      );
    } else {
      WebAuth.verifyChallengeTxSigners(signedXdr, server, cfg.networkPassphrase, [account], cfg.homeDomain, cfg.webAuthDomain);
    }
  } catch (e) {
    if (e instanceof AuthError) throw e;
    throw new AuthError(`challenge rejected: ${(e as Error).message}`);
  }
  const claims: Claims = {
    iss: cfg.endpoint,
    sub: account,
    iat: nowSecs,
    exp: nowSecs + (cfg.tokenTtlSecs ?? 3600),
    jti: randomUUID(),
  };
  return { token: signJwt(claims, cfg.jwtSecret), account };
}

/** The authenticated account from an `Authorization: Bearer` header, or null. */
export function authenticatedAccount(cfg: WebAuthConfig, header: string | undefined): string | null {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  return m ? (verifyJwt(m[1]!, cfg.jwtSecret, cfg.endpoint)?.sub ?? null) : null;
}

/** Signers and medium threshold from Horizon; null when the account doesn't exist. */
export function horizonSigners(horizonUrl: string): WebAuthConfig["accountSigners"] {
  return async (account) => {
    const res = await fetch(`${horizonUrl}/accounts/${account}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`horizon ${res.status}`);
    const a = (await res.json()) as { signers: Horizon.ServerApi.AccountRecordSigners[]; thresholds: { med_threshold: number } };
    return { signers: a.signers, medThreshold: a.thresholds.med_threshold };
  };
}
