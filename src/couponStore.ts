// Coupon snapshots on disk, as written by `npm run snapshot` (coupons-<period>.json).
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CouponFile } from "./coupons.js";
import type { CouponStore } from "./server.js";

export function dirCouponStore(dir: string): CouponStore {
  return {
    async periods() {
      try {
        return (await readdir(dir))
          .map((f) => /^coupons-(\d+)\.json$/.exec(f)?.[1])
          .filter((p): p is string => p !== undefined)
          .map(Number)
          .sort((a, b) => a - b);
      } catch {
        return [];
      }
    },
    async get(period) {
      try {
        return JSON.parse(await readFile(join(dir, `coupons-${period}.json`), "utf8")) as CouponFile;
      } catch {
        return undefined;
      }
    },
  };
}
