// Minimal HS256 JWTs for SEP-10 tokens. Node's crypto is all this needs, so no
// dependency: sign, and verify signature, issuer and expiry.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface Claims {
  iss: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
  [k: string]: unknown;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

export function signJwt(claims: Claims, secret: string): string {
  const body = `${HEADER}.${b64url(JSON.stringify(claims))}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** The claims if the token is ours, unexpired and for `iss`; otherwise null. */
export function verifyJwt(token: string, secret: string, iss: string, nowSecs = Math.floor(Date.now() / 1000)): Claims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== HEADER) return null; // pins alg: no "none", no RS/HS confusion
  const want = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const got = Buffer.from(parts[2]!, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Claims;
    if (c.iss !== iss || typeof c.sub !== "string" || typeof c.exp !== "number" || c.exp <= nowSecs) return null;
    return c;
  } catch {
    return null;
  }
}
