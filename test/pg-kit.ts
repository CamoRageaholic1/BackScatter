/**
 * A database for the tests, with no network, no Docker and no credential: PGlite, PostgreSQL compiled to WebAssembly and
 * run in this process (a development dependency only; nothing under src/ imports it). With TEST_DATABASE_URL set, the same
 * tests run against that real server instead, each in a schema of its own that is dropped afterwards.
 *
 * What PGlite is not (the backbone plan, risk H2): it embeds a newer PostgreSQL than the Postgres 15 baseline, and it runs
 * one statement at a time on one connection, so two transactions never overlap. A race test on it sees every interleaving
 * between statements, but never a statement waiting on another transaction's row lock. TEST_DATABASE_URL is how those run.
 * It takes about 860 MB of memory per instance: open one per test file (`sharedTestDb`), and keep the files that use it to
 * two (test/db-migrate.test.ts, test/pg-trace-repo.test.ts).
 */
import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { PgDb, toDbError, type Db, type QueryResult, type Queryable } from '../src/db/db.js';

export type TestDbKind = 'pglite' | 'server';

export interface TestDb {
  kind: TestDbKind;
  /** A new, empty schema on the shared database, used by everything done through the returned Db. */
  scratch(): Promise<Db>;
  close(): Promise<void>;
}

const quoteIdent = (s: string) => {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(s)) throw new Error('test schema names are generated: ' + s);
  return `"${s}"`;
};

interface LiteRaw {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
}

class LiteQueryable implements Queryable {
  constructor(protected readonly raw: LiteRaw) {}
  async query<R>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
    try {
      const r = await this.raw.query<R>(sql, [...params]);
      return { rows: r.rows, rowCount: Math.max(r.rows.length, r.affectedRows ?? 0) };
    } catch (err) {
      throw toDbError(err);
    }
  }
  async exec(sql: string): Promise<void> {
    try {
      await this.raw.exec(sql);
    } catch (err) {
      throw toDbError(err);
    }
  }
}

/** One schema on the one PGlite connection: switches search_path to its schema before each use. */
class LiteDb implements Db {
  constructor(
    private readonly lite: PGlite,
    private readonly schema: string,
    private readonly shared: { current: string | null },
  ) {}

  private async use(): Promise<void> {
    if (this.shared.current === this.schema) return;
    await this.lite.exec(`SET search_path TO ${quoteIdent(this.schema)}`);
    this.shared.current = this.schema;
  }

  async query<R>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
    await this.use();
    return new LiteQueryable(this.lite as unknown as LiteRaw).query<R>(sql, params);
  }

  async exec(sql: string): Promise<void> {
    await this.use();
    return new LiteQueryable(this.lite as unknown as LiteRaw).exec(sql);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    await this.use();
    try {
      return await this.lite.transaction((tx) => fn(new LiteQueryable(tx as unknown as LiteRaw)));
    } catch (err) {
      // What fn threw goes out as it is; a raw PGlite error (from BEGIN or COMMIT) as a DbError.
      throw err instanceof Error && err.constructor.name === 'DatabaseError' ? toDbError(err) : err;
    }
  }

  async close(): Promise<void> {
    /* the shared instance is closed by TestDb.close */
  }
}

async function openPglite(): Promise<TestDb> {
  const lite = new PGlite();
  await lite.waitReady;
  const shared = { current: null as string | null };
  return {
    kind: 'pglite',
    async scratch() {
      const name = 't_' + randomBytes(6).toString('hex');
      await lite.exec(`CREATE SCHEMA ${quoteIdent(name)}`);
      return new LiteDb(lite, name, shared);
    },
    close: () => lite.close(),
  };
}

async function openServer(url: string): Promise<TestDb> {
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  admin.on('error', () => undefined);
  const made: Array<{ name: string; pool: pg.Pool }> = [];
  return {
    kind: 'server',
    async scratch() {
      const name = 't_' + randomBytes(6).toString('hex');
      await admin.query(`CREATE SCHEMA ${quoteIdent(name)}`);
      const pool = new pg.Pool({ connectionString: url, max: 10, options: `-c search_path=${name}` });
      pool.on('error', () => undefined);
      made.push({ name, pool });
      return new PgDb(pool);
    },
    async close() {
      for (const m of made) {
        await m.pool.end();
        await admin.query(`DROP SCHEMA ${quoteIdent(m.name)} CASCADE`);
      }
      await admin.end();
    },
  };
}

let shared: Promise<TestDb> | null = null;

/** The one test database of this test file (opened on first use). Close it in an `after` hook. */
export function sharedTestDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  shared ??= url ? openServer(url) : openPglite();
  return shared;
}
