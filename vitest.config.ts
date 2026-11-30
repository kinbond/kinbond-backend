import { defineConfig } from "vitest/config";

// Postgres tests boot PGlite (WebAssembly) and run beside CPU-heavy signing tests, so
// the default 5 s per test is too tight on a busy machine or CI runner.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 120_000 } });
