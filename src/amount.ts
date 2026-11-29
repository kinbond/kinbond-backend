// Stellar amounts are 7-decimal fixed point. Never route them through floats.

export function toStroops(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new Error(`not a Stellar amount: ${amount}`);
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"));
}

export function fromStroops(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = `${a / 10_000_000n}.${(a % 10_000_000n).toString().padStart(7, "0")}`;
  return neg ? `-${s}` : s;
}
