import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { JsxAiError } from "../errors";

export type FailoverRoute = "api" | "subscription";
/** The two subscriptions behind the one subscription route. */
export type SubscriptionStep = "claude" | "chatgpt";

type SqlValue = string | number;
interface Statement {
  get(...values: SqlValue[]): unknown;
  all(...values: SqlValue[]): unknown[];
  run(...values: SqlValue[]): { changes: number | bigint };
}
interface Sqlite {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  close(): void;
}

/** SQLite built into Bun or Node, so the package needs no dependency. */
function openSqlite(path: string): Sqlite {
  const load = createRequire(import.meta.url);
  const inBun = "bun" in process.versions;
  let sqlite: Record<string, new (path: string) => Sqlite>;
  try {
    sqlite = load(inBun ? "bun:sqlite" : "node:sqlite");
  } catch (cause) {
    throw new JsxAiError("MISSING_RUNTIME_DEPENDENCY",
      "createFailover keeps its usage in SQLite: use Bun, or Node 22.13, 23.4 or newer", { cause });
  }
  return new sqlite[inBun ? "Database" : "DatabaseSync"]!(path);
}

export interface LedgerLimit {
  windowMs: number;
  requests?: number;
  tokens?: number;
  nano?: number;
}

export interface LedgerEntry {
  model: string;
  input: number;
  output: number;
  nano: number;
}

export interface LedgerTotals {
  requests: number;
  /** Requests still running, or whose real usage never became known: they count at their worst case. */
  unsettled: number;
  input: number;
  output: number;
  nano: number;
}

export type Reservation =
  | { id: string }
  | { refused: LedgerLimit; retryAt?: number };

/** Durable usage of each app. Every change takes the SQLite write lock first, so parallel calls and processes that
 * share the file cannot pass a limit together. */
export class Ledger {
  private readonly db: Sqlite;
  private readonly statements = new Map<string, Statement>();

  constructor(path: string, private readonly app: string, keepMs: number) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openSqlite(path);
    this.db.exec(`PRAGMA busy_timeout = 5000`);
    this.db.exec(`PRAGMA synchronous = FULL`);
    this.write(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, app TEXT NOT NULL, route TEXT NOT NULL,
        at INTEGER NOT NULL, model TEXT NOT NULL, unsettled INTEGER NOT NULL, input INTEGER NOT NULL,
        output INTEGER NOT NULL, nano INTEGER NOT NULL)`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS usage_window ON usage (app, route, at)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS resting (app TEXT PRIMARY KEY, until INTEGER NOT NULL)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS paused (app TEXT NOT NULL, step TEXT NOT NULL, model TEXT NOT NULL,
        until INTEGER NOT NULL, known INTEGER NOT NULL, PRIMARY KEY (app, step, model))`);
      this.sql(`DELETE FROM usage WHERE app = ? AND at < ?`).run(app, Date.now() - keepMs);
    });
  }

  /** Books the worst case of one request, or says which limit it would pass and when it could fit. */
  reserve(route: FailoverRoute, limits: readonly LedgerLimit[], entry: LedgerEntry): Reservation {
    return this.write(() => {
      const now = Date.now();
      const need = { requests: 1, tokens: entry.input + entry.output, nano: entry.nano };
      let refused: LedgerLimit | undefined;
      let retryAt: number | undefined = 0;
      for (const limit of limits) {
        const total = this.totals(route, now - limit.windowMs);
        const used = { requests: total.requests, tokens: total.input + total.output, nano: total.nano };
        const fits = () =>
          used.requests + need.requests <= (limit.requests ?? Infinity) &&
          used.tokens + need.tokens <= (limit.tokens ?? Infinity) &&
          used.nano + need.nano <= (limit.nano ?? Infinity);
        if (fits()) continue;
        refused = limit;
        let free: number | undefined;
        const rows = this.sql(`SELECT at, input + output AS tokens, nano FROM usage
          WHERE app = ? AND route = ? AND at > ? ORDER BY at`).all(this.app, route, now - limit.windowMs);
        for (const row of rows as { at: number; tokens: number; nano: number }[]) {
          used.requests--;
          used.tokens -= row.tokens;
          used.nano -= row.nano;
          if (fits()) {
            free = row.at + limit.windowMs;
            break;
          }
        }
        retryAt = free === undefined || retryAt === undefined ? undefined : Math.max(retryAt, free);
      }
      if (refused) return { refused, ...(retryAt === undefined ? {} : { retryAt }) };
      const id = crypto.randomUUID();
      this.sql(`INSERT INTO usage (id, app, route, at, model, unsettled, input, output, nano)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(id, this.app, route, now, entry.model, entry.input, entry.output, entry.nano);
      return { id };
    });
  }

  /** Replaces the worst case with what the provider reported. */
  settle(id: string, real: Omit<LedgerEntry, "model">): void {
    this.write(() => this.sql(`UPDATE usage SET unsettled = 0, input = ?, output = ?, nano = ? WHERE id = ?`)
      .run(real.input, real.output, real.nano, id));
  }

  /** Removes a request that certainly used nothing. */
  release(id: string): void {
    this.write(() => this.sql(`DELETE FROM usage WHERE id = ?`).run(id));
  }

  totals(route: FailoverRoute, since: number): LedgerTotals {
    return this.sql(`SELECT COUNT(*) AS requests, COALESCE(SUM(unsettled), 0) AS unsettled,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output, COALESCE(SUM(nano), 0) AS nano
      FROM usage WHERE app = ? AND route = ? AND at > ?`).get(this.app, route, since) as LedgerTotals;
  }

  restingUntil(): number | undefined {
    const row = this.sql(`SELECT until FROM resting WHERE app = ?`).get(this.app) as { until: number } | null | undefined;
    return row?.until;
  }

  /** Undefined when this call may try the paid API. After the cooldown exactly one caller gets that, as the probe;
   * the others keep waiting until it is answered or another cooldown has passed. */
  claimPaid(cooldownMs: number): number | undefined {
    if (this.restingUntil() === undefined) return undefined;
    return this.write(() => {
      const until = this.restingUntil();
      const now = Date.now();
      if (until === undefined || until > now) return until;
      this.rest(now + cooldownMs);
      return undefined;
    });
  }

  rest(until: number): void {
    this.sql(`INSERT INTO resting (app, until) VALUES (?, ?)
      ON CONFLICT (app) DO UPDATE SET until = excluded.until`).run(this.app, until);
  }

  /** True when the paid API had been resting. */
  wake(): boolean {
    if (this.restingUntil() === undefined) return false;
    return Number(this.sql(`DELETE FROM resting WHERE app = ?`).run(this.app).changes) > 0;
  }

  /** Set while this model must not be asked; known when the provider named the time itself. */
  paused(step: "api" | SubscriptionStep, model: string): { until: number; known: boolean } | undefined {
    const row = this.sql(`SELECT until, known FROM paused WHERE app = ? AND step = ? AND model = ? AND until > ?`)
      .get(this.app, step, model, Date.now()) as { until: number; known: number } | null | undefined;
    return row ? { until: row.until, known: row.known === 1 } : undefined;
  }

  pauses(): { step: SubscriptionStep; model: string; until: number }[] {
    const rows = this.sql(`SELECT step, model, until FROM paused WHERE app = ? AND step <> 'api' AND until > ? ORDER BY step, model`)
      .all(this.app, Date.now()) as { step: SubscriptionStep; model: string; until: number }[];
    return rows.map(({ step, model, until }) => ({ step, model, until }));
  }

  pause(step: "api" | SubscriptionStep, model: string, until: number, known: boolean): void {
    this.sql(`INSERT INTO paused (app, step, model, until, known) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (app, step, model) DO UPDATE SET until = excluded.until, known = excluded.known`)
      .run(this.app, step, model, until, known ? 1 : 0);
  }

  /** True when this model answered again after a pause. A newer pause, set while it was answering, stays. */
  resume(step: SubscriptionStep, model: string): boolean {
    return Number(this.sql(`DELETE FROM paused WHERE app = ? AND step = ? AND model = ? AND until <= ?`)
      .run(this.app, step, model, Date.now()).changes) > 0;
  }

  close(): void {
    this.db.close();
  }

  private sql(text: string): Statement {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  private write<T>(work: () => T): T {
    this.db.exec(`BEGIN IMMEDIATE`);
    try {
      const result = work();
      this.db.exec(`COMMIT`);
      return result;
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK`);
      } catch {
        // SQLite has already rolled back.
      }
      throw error;
    }
  }
}
