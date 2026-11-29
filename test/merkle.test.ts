import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { build, leaf, node, proof, verify } from "../src/merkle.js";

const CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const HOLDER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

// Same constants as leaf_encoding_matches_the_shared_test_vector in
// kinbond-contracts. Change one side, and that side's test fails.
const LEAF_VECTOR = "d2f76931de91a860a3088667252d5f5b20fe448db1db39d84fb7efb0fa7f8de5";
const NODE_VECTOR = "7db020a6022210a6202f3ee6330f02069f12fcfb358b24be72554469a4819a2b";

describe("merkle", () => {
  it("encodes leaves and nodes exactly like the contract", () => {
    const l = leaf(CONTRACT, 3, HOLDER, 1_250_0000000n);
    expect(l.toString("hex")).toBe(LEAF_VECTOR);
    const n = node(l, leaf(CONTRACT, 3, HOLDER, 1n));
    expect(n.toString("hex")).toBe(NODE_VECTOR);
  });

  it("node order does not matter", () => {
    const a = leaf(CONTRACT, 1, HOLDER, 5n);
    const b = leaf(CONTRACT, 2, HOLDER, 5n);
    expect(node(a, b)).toEqual(node(b, a));
  });

  it("every leaf proves against the root, for odd and even sizes", () => {
    for (const n of [1, 2, 3, 5, 8, 13, 100]) {
      const leaves = Array.from({ length: n }, (_, i) =>
        leaf(CONTRACT, 1, Keypair.random().publicKey(), BigInt(i + 1)),
      );
      const t = build(leaves);
      leaves.forEach((l, i) => expect(verify(l, proof(t, i), t.root)).toBe(true));
      // and a leaf that is not in the tree does not
      expect(verify(leaf(CONTRACT, 1, HOLDER, 999n), proof(t, 0), t.root)).toBe(n === 0);
    }
  });
});
