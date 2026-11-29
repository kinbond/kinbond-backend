// Investor register: who has been onboarded, and where they live.
//
// Kinbond does not do KYC. A real issuer plugs its KYC provider in behind
// this interface; the file-backed store here is for testnet and tests.
import { readFile, writeFile, rename } from "node:fs/promises";

export type InvestorStatus = "approved" | "pending" | "rejected";

export interface Investor {
  account: string;
  status: InvestorStatus;
  /** ISO 3166-1 alpha-2. */
  residency: string;
  updatedAt: string;
  note?: string;
}

export interface Registry {
  get(account: string): Promise<Investor | undefined>;
  put(inv: Investor): Promise<void>;
  all(): Promise<Investor[]>;
}

export class MemoryRegistry implements Registry {
  protected rows = new Map<string, Investor>();
  constructor(seed: Investor[] = []) {
    for (const r of seed) this.rows.set(r.account, r);
  }
  async get(account: string) {
    return this.rows.get(account);
  }
  async put(inv: Investor) {
    this.rows.set(inv.account, inv);
  }
  async all() {
    return [...this.rows.values()];
  }
}

/** JSON file, rewritten atomically on each change. */
export class FileRegistry extends MemoryRegistry {
  private constructor(private path: string, seed: Investor[]) {
    super(seed);
  }
  /**
   * Opens `path`. If it doesn't exist yet and `seedPath` is given, starts from the seed
   * instead (a hosted demo starts each container from the committed register; see the
   * README's note on persistence).
   */
  static async open(path: string, seedPath?: string): Promise<FileRegistry> {
    const read = async (p: string): Promise<Investor[] | null> => {
      try {
        return JSON.parse(await readFile(p, "utf8")) as Investor[];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        return null;
      }
    };
    const rows = (await read(path)) ?? (seedPath ? await read(seedPath) : null) ?? [];
    return new FileRegistry(path, rows);
  }
  override async put(inv: Investor) {
    await super.put(inv);
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(await this.all(), null, 2) + "\n");
    await rename(tmp, this.path);
  }
}
