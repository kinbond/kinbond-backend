// The investor register in Postgres, with an append-only audit log.
//
// Every change is one SQL statement that writes the investor row and its
// audit event together, so the log can't miss a change or record one that
// didn't happen. A trigger refuses UPDATE and DELETE on the log.
import type { Investor, InvestorStatus, RegisterAction, RegisterEvent, Registry } from "./registry.js";
import { actionFor } from "./registry.js";

/** The slice of a Postgres client the register needs. `pg.Pool` and PGlite both fit. */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run a multi-statement script. PGlite has this; for `pg`, `query` without params does it. */
  exec?(text: string): Promise<unknown>;
}

const script = (sql: Sql, text: string) => (sql.exec ? sql.exec(text) : sql.query(text));

/** Ordered and append-only: a deployed database has run every entry up to its version. */
export const MIGRATIONS: string[] = [
  `create table investors (
     account    text primary key check (account ~ '^G[A-Z2-7]{55}$'),
     status     text not null check (status in ('approved', 'pending', 'rejected')),
     residency  text not null check (residency ~ '^[A-Z]{2}$' or residency = ''),
     note       text,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now()
   );
   create index investors_status on investors (status);
   create table register_events (
     id        bigserial primary key,
     at        timestamptz not null default now(),
     account   text not null,
     action    text not null check (action in ('seed', 'onboard', 'approve', 'freeze')),
     status    text not null,
     residency text not null,
     actor     text not null,
     note      text
   );
   create index register_events_account on register_events (account, id desc);
   create function register_events_append_only() returns trigger language plpgsql as $$
   begin
     raise exception 'register_events is append-only';
   end $$;
   create trigger register_events_append_only
     before update or delete on register_events
     for each row execute function register_events_append_only();`,
];

export async function migrate(sql: Sql): Promise<number> {
  await sql.query(
    "create table if not exists kinbond_schema (version int primary key, applied_at timestamptz not null default now())",
  );
  const { rows } = await sql.query<{ v: number | null }>("select max(version) as v from kinbond_schema");
  const current = rows[0]?.v ?? 0;
  for (let v = current + 1; v <= MIGRATIONS.length; v++) {
    // One migration and its version row commit together, or neither does. The lock makes
    // a second instance booting at the same moment wait; its own attempt then fails on the
    // existing tables, it exits, and on restart it sees the migration already applied.
    await script(
      sql,
      `begin; select pg_advisory_xact_lock(4202611); ${MIGRATIONS[v - 1]};
       insert into kinbond_schema (version) values (${v}); commit;`,
    );
  }
  return MIGRATIONS.length;
}

interface Row {
  account: string;
  status: InvestorStatus;
  residency: string;
  note: string | null;
  updated_at: Date | string;
}

const toInvestor = (r: Row): Investor => ({
  account: r.account,
  status: r.status,
  residency: r.residency,
  updatedAt: new Date(r.updated_at).toISOString(),
  ...(r.note ? { note: r.note } : {}),
});

export class PgRegistry implements Registry {
  private constructor(private sql: Sql) {}

  /** Migrates, then adds any seed accounts that aren't registered yet. Never overrides. */
  static async open(sql: Sql, seed: Investor[] = []): Promise<PgRegistry> {
    await migrate(sql);
    const reg = new PgRegistry(sql);
    for (const inv of seed) await reg.insertIfAbsent(inv, "seed", "seed");
    return reg;
  }

  async get(account: string): Promise<Investor | undefined> {
    const { rows } = await this.sql.query<Row>("select * from investors where account = $1", [account]);
    return rows[0] ? toInvestor(rows[0]) : undefined;
  }

  async all(): Promise<Investor[]> {
    const { rows } = await this.sql.query<Row>("select * from investors order by created_at, account");
    return rows.map(toInvestor);
  }

  async allPage(opts: { status?: string; limit: number; after?: string }): Promise<{ investors: Investor[]; next?: string }> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit), 1), 500);
    const { rows } = await this.sql.query<Row>(
      `select * from investors
       where ($1::text is null or status = $1)
         and ($2::text is null or account > $2)
       order by account asc
       limit $3`,
      [opts.status ?? null, opts.after ?? null, limit + 1],
    );
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).map(toInvestor);
    return {
      investors: page,
      ...(hasMore && page.length > 0 ? { next: page[page.length - 1]!.account } : {}),
    };
  }

  async create(inv: Investor, actor = "onboarding"): Promise<boolean> {
    return this.insertIfAbsent(inv, actionFor(inv.status), actor);
  }

  async put(inv: Investor, actor = "admin"): Promise<void> {
    await this.sql.query(
      `with up as (
         insert into investors (account, status, residency, note) values ($1, $2, $3, $4)
         on conflict (account) do update
           set status = excluded.status, residency = excluded.residency,
               note = excluded.note, updated_at = now()
         returning account, status, residency, note
       )
       insert into register_events (account, action, status, residency, actor, note)
       select account, $5, status, residency, $6, note from up`,
      [inv.account, inv.status, inv.residency, inv.note ?? null, actionFor(inv.status), actor],
    );
  }

  async events(account?: string, limit = 100, after?: number): Promise<RegisterEvent[]> {
    const { rows } = await this.sql.query<RegisterEvent & { at: Date | string; id: number | string; note: string | null }>(
      `select id, at, account, action, status, residency, actor, note from register_events
       where ($1::text is null or account = $1)
         and ($2::bigint is null or id < $2)
       order by id desc limit $3`,
      [account ?? null, after ?? null, Math.min(Math.max(Math.trunc(limit), 1), 1000)],
    );
    return rows.map((r) => ({
      ...r,
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      ...(r.note ? { note: r.note } : { note: undefined }),
    }));
  }

  private async insertIfAbsent(inv: Investor, action: RegisterAction, actor: string): Promise<boolean> {
    // One statement: the row and its event are written together, or neither is.
    const { rows } = await this.sql.query(
      `with ins as (
         insert into investors (account, status, residency, note) values ($1, $2, $3, $4)
         on conflict (account) do nothing
         returning account, status, residency, note
       )
       insert into register_events (account, action, status, residency, actor, note)
       select account, $5, status, residency, $6, note from ins
       returning id`,
      [inv.account, inv.status, inv.residency, inv.note ?? null, action, actor],
    );
    return rows.length === 1;
  }
}
