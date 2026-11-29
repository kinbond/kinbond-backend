// Mirror of kinbond-contracts/contracts/coupon-distributor/src/merkle.rs.
//
// leaf = sha256(0x00 || xdr(ScVal::Vec[contract, period: u32, holder, amount: i128]))
// node = sha256(0x01 || min(a, b) || max(a, b))
//
// The tree pairs neighbours left to right and carries an odd last node up
// unchanged, exactly like the Rust test helper. A shared fixed vector in both
// test suites catches either side drifting.
import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

export function leaf(contract: string, period: number, holder: string, amount: bigint): Buffer {
  const val = xdr.ScVal.scvVec([
    new Address(contract).toScVal(),
    nativeToScVal(period, { type: "u32" }),
    new Address(holder).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  ]);
  return sha256(Buffer.from([0]), val.toXDR());
}

export function node(a: Buffer, b: Buffer): Buffer {
  const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
  return sha256(Buffer.from([1]), lo, hi);
}

export interface Tree {
  root: Buffer;
  layers: Buffer[][];
}

export function build(leaves: Buffer[]): Tree {
  if (leaves.length === 0) throw new Error("cannot build a tree with no leaves");
  const layers: Buffer[][] = [leaves];
  for (let cur = leaves; cur.length > 1; ) {
    const next: Buffer[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      const a = cur[i]!;
      const b = cur[i + 1];
      next.push(b ? node(a, b) : a);
    }
    layers.push(next);
    cur = next;
  }
  return { root: layers[layers.length - 1]![0]!, layers };
}

export function proof(tree: Tree, index: number): Buffer[] {
  const out: Buffer[] = [];
  for (const layer of tree.layers.slice(0, -1)) {
    const sibling = layer[index ^ 1];
    if (sibling) out.push(sibling);
    index = Math.floor(index / 2);
  }
  return out;
}

export function verify(leafHash: Buffer, siblings: Buffer[], root: Buffer): boolean {
  let acc = leafHash;
  for (const s of siblings) acc = node(acc, s);
  return acc.equals(root);
}
