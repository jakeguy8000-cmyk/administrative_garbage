/**
 * The one database interface the code depends on. Both node-postgres (`pg`, used in
 * tests and scripts) and Neon's serverless Pool (used in Cloudflare Workers) satisfy
 * `PoolLike`, so the same code runs in both places.
 */
export interface QueryResult<T> {
  rows: T[];
  rowCount: number | null;
}

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Runs fn in one transaction. Nested calls reuse the outer transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

interface ClientLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  release(): void;
}

export interface PoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  connect(): Promise<ClientLike>;
}

class TxDb implements Db {
  constructor(private readonly client: ClientLike) {}
  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const r = await this.client.query(sql, params);
    return { rows: r.rows as T[], rowCount: r.rowCount };
  }
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

export class PoolDb implements Db {
  constructor(private readonly pool: PoolLike) {}

  async query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>> {
    const r = await this.pool.query(sql, params);
    return { rows: r.rows as T[], rowCount: r.rowCount };
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const out = await fn(new TxDb(client));
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Postgres numeric and bigint arrive as strings; these convert them safely. */
export function int(v: unknown): number {
  if (v === null || v === undefined) throw new TypeError("expected a number, got null");
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`not a safe integer: ${String(v)}`);
  return n;
}

export function num(v: unknown): number {
  if (v === null || v === undefined) throw new TypeError("expected a number, got null");
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new RangeError(`not a number: ${String(v)}`);
  return n;
}

export function intOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : int(v);
}
