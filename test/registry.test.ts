import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRegistry } from "../src/registry.js";

const row = (account: string) => ({ account, status: "approved" as const, residency: "GB", updatedAt: "t" });

describe("FileRegistry", () => {
  it("starts from the seed when the register file doesn't exist, and never writes the seed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-reg-"));
    const seed = join(dir, "seed.json");
    await writeFile(seed, JSON.stringify([row("GA")]));
    const reg = await FileRegistry.open(join(dir, "live.json"), seed);
    expect(await reg.get("GA")).toMatchObject({ status: "approved" });
    await reg.put(row("GB"));
    expect(JSON.parse(await readFile(seed, "utf8"))).toHaveLength(1);
    expect(JSON.parse(await readFile(join(dir, "live.json"), "utf8"))).toHaveLength(2);
    // reopening prefers the live file over the seed
    expect(await (await FileRegistry.open(join(dir, "live.json"), seed)).all()).toHaveLength(2);
  });

  it("starts empty with neither file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-reg-"));
    expect(await (await FileRegistry.open(join(dir, "x.json"))).all()).toEqual([]);
  });
});
