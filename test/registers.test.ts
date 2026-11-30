import { beforeAll, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { PGlite } from "@electric-sql/pglite";
import { FileRegistry, MemoryRegistry, type Investor, type Registry } from "../src/registry.js";
import { MIGRATIONS, PgRegistry, migrate } from "../src/pgRegistry.js";

const acct = () => Keypair.random().publicKey();
const inv = (account: string, status: Investor["status"] = "pending", residency = "GB"): Investor => ({
  account,
  status,
  residency,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

// Booting PGlite (Postgres in WebAssembly) takes several seconds, so the file shares one
// database. Every test uses fresh random accounts, so they don't see each other's rows.
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
}, 120_000);

const stores: [string, (seed?: Investor[]) => Promise<Registry>][] = [
  ["memory", async (seed) => new MemoryRegistry(seed)],
  [
    "file",
    async (seed) => {
      const reg = await FileRegistry.open(join(await mkdtemp(join(tmpdir(), "kb-")), "r.json"));
      for (const s of seed ?? []) await reg.create(s, "seed");
      return reg;
    },
  ],
  ["postgres (PGlite)", async (seed) => PgRegistry.open(db, seed)],
];

// Every register behaves the same; the server and CLI only see the interface.
describe.each(stores)("%s register", (_name, open) => {
  it("creates only when absent, and create never changes an existing decision", async () => {
    const reg = await open();
    const a = acct();
    expect(await reg.create(inv(a, "pending", "GB"))).toBe(true);
    await reg.put(inv(a, "rejected", "GB"));
    // A frozen investor resubmits onboarding with another country: nothing changes.
    expect(await reg.create(inv(a, "pending", "US"))).toBe(false);
    expect(await reg.get(a)).toMatchObject({ status: "rejected", residency: "GB" });
  });

  it("put replaces, get and all read back", async () => {
    const reg = await open();
    const a = acct();
    await reg.put(inv(a, "approved", "DE"));
    expect(await reg.get(a)).toMatchObject({ account: a, status: "approved", residency: "DE" });
    expect((await reg.all()).map((r) => r.account)).toContain(a);
    expect(await reg.get(acct())).toBeUndefined();
  });

  it("concurrent creates for one account: exactly one wins", async () => {
    const reg = await open();
    const a = acct();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reg.create(inv(a, "pending", i % 2 ? "GB" : "US"))));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("a seed fills in missing accounts", async () => {
    const a = acct();
    const reg = await open([inv(a, "approved", "GB")]);
    expect(await reg.get(a)).toMatchObject({ status: "approved" });
  });
});

describe("postgres register", () => {
  it("keeps an audit event for every change, newest first", async () => {
    const reg = await PgRegistry.open(db);
    const a = acct();
    await reg.create(inv(a, "pending", "GB"));
    await reg.put(inv(a, "approved", "GB"), "admin");
    await reg.create(inv(a, "pending", "US")); // refused: no event
    await reg.put({ ...inv(a, "rejected", "GB"), note: "sanctions hit" }, "admin");
    const ev = await reg.events(a);
    expect(ev.map((e) => [e.action, e.status, e.actor])).toEqual([
      ["freeze", "rejected", "admin"],
      ["approve", "approved", "admin"],
      ["onboard", "pending", "onboarding"],
    ]);
    expect(ev[0]!.note).toBe("sanctions hit");
    expect(ev[0]!.id).toBeGreaterThan(ev[1]!.id);
  });

  it("refuses to edit or delete the audit log", async () => {
    const reg = await PgRegistry.open(db);
    await reg.create(inv(acct()));
    await expect(db.query("update register_events set actor = 'nobody'")).rejects.toThrow(/append-only/);
    await expect(db.query("delete from register_events")).rejects.toThrow(/append-only/);
  });

  it("the database itself rejects malformed accounts and statuses", async () => {
    const reg = await PgRegistry.open(db);
    await expect(reg.put(inv("not-an-account", "approved"))).rejects.toThrow();
    await expect(reg.put({ ...inv(acct()), status: "maybe" as Investor["status"] })).rejects.toThrow();
  });

  it("seeding is idempotent and never overrides an admin decision", async () => {
    const a = acct();
    const seed = [inv(a, "approved", "GB")];
    const reg = await PgRegistry.open(db, seed);
    await reg.put(inv(a, "rejected", "GB"), "admin");
    // A redeploy opens the register again with the same seed.
    const again = await PgRegistry.open(db, seed);
    expect(await again.get(a)).toMatchObject({ status: "rejected" });
    expect((await again.events(a)).map((e) => e.action)).toEqual(["freeze", "seed"]);
  });

  it("migrations run once and record their version", async () => {
    expect(await migrate(db)).toBe(MIGRATIONS.length);
    expect(await migrate(db)).toBe(MIGRATIONS.length);
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from kinbond_schema");
    expect(rows[0]!.n).toBe(MIGRATIONS.length);
  });
});
