// Picks the register: Postgres when DATABASE_URL is set, otherwise the JSON file.
import { readFile } from "node:fs/promises";
import pg from "pg";
import { FileRegistry, type Investor, type Registry } from "./registry.js";
import { PgRegistry, type Sql } from "./pgRegistry.js";

export interface OpenedRegistry {
  registry: Registry;
  kind: "postgres" | "file";
  check(): Promise<boolean>;
  close(): Promise<void>;
}

export async function openRegistry(opts: { registryPath: string; seedPath?: string; databaseUrl?: string }): Promise<OpenedRegistry> {
  if (opts.databaseUrl) {
    const seed = opts.seedPath ? (JSON.parse(await readFile(opts.seedPath, "utf8")) as Investor[]) : [];
    // A small pool: one approval server instance, a handful of concurrent requests.
    const pool = new pg.Pool({ connectionString: opts.databaseUrl, max: 5, idleTimeoutMillis: 30_000 });
    pool.on("error", (e) => console.error("postgres pool error:", e.message));
    const registry = await PgRegistry.open(pool as unknown as Sql, seed);
    const check = async (): Promise<boolean> => {
      try {
        await Promise.race([
          pool.query("select 1"),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
        ]);
        return true;
      } catch {
        return false;
      }
    };
    return { registry, kind: "postgres", check, close: () => pool.end() };
  }
  const registry = await FileRegistry.open(opts.registryPath, opts.seedPath);
  const check = async (): Promise<boolean> => {
    try {
      await readFile(opts.registryPath, "utf8");
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        if (!opts.seedPath) return true;
        try {
          await readFile(opts.seedPath, "utf8");
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  };
  return { registry, kind: "file", check, close: async () => {} };
}
