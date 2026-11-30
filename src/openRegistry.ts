// Picks the register: Postgres when DATABASE_URL is set, otherwise the JSON file.
import { readFile } from "node:fs/promises";
import pg from "pg";
import { FileRegistry, type Investor, type Registry } from "./registry.js";
import { PgRegistry, type Sql } from "./pgRegistry.js";

export interface OpenedRegistry {
  registry: Registry;
  kind: "postgres" | "file";
  close(): Promise<void>;
}

export async function openRegistry(opts: { registryPath: string; seedPath?: string; databaseUrl?: string }): Promise<OpenedRegistry> {
  if (opts.databaseUrl) {
    const seed = opts.seedPath ? (JSON.parse(await readFile(opts.seedPath, "utf8")) as Investor[]) : [];
    // A small pool: one approval server instance, a handful of concurrent requests.
    const pool = new pg.Pool({ connectionString: opts.databaseUrl, max: 5, idleTimeoutMillis: 30_000 });
    pool.on("error", (e) => console.error("postgres pool error:", e.message));
    const registry = await PgRegistry.open(pool as unknown as Sql, seed);
    return { registry, kind: "postgres", close: () => pool.end() };
  }
  const registry = await FileRegistry.open(opts.registryPath, opts.seedPath);
  return { registry, kind: "file", close: async () => {} };
}
