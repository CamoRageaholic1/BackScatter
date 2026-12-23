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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { FolderBlobStore } from '../src/blob-store.js';
import { PgDb, toDbError, type Db, type QueryResult, type Queryable } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { ensureOrg, PgTraceRepo, type PgTraceRepoOptions } from '../src/db/pg-trace-repo.js';
import { DEFAULT_ORG_ID } from '../src/principal.js';
import type { KitOptions, KitRepo, RepoKit, SideDoor } from './repo-kits.js';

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

/**
 * One schema on the one PGlite connection: switches search_path to its schema before each use. The switch and the statement
 * (or the whole transaction) after it are one turn, and turns run one after another. As two steps, another schema's switch
 * could fall between them: every app a test file opened stays open until the file ends, and one's timer (the usage
 * statistics are written every 2 s) then sent another test's statement to the wrong schema, a 503 store_unavailable.
 */
class LiteDb implements Db {
  constructor(
    private readonly lite: PGlite,
    private readonly schema: string,
    private readonly shared: { current: string | null; last: Promise<unknown> },
  ) {}

  private turn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.shared.last.then(async () => {
      if (this.shared.current !== this.schema) {
        await this.lite.exec(`SET search_path TO ${quoteIdent(this.schema)}`);
        this.shared.current = this.schema;
      }
      return fn();
    });
    this.shared.last = run.catch(() => undefined);
    return run;
  }

  query<R>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
    return this.turn(() => new LiteQueryable(this.lite as unknown as LiteRaw).query<R>(sql, params));
  }

  exec(sql: string): Promise<void> {
    return this.turn(() => new LiteQueryable(this.lite as unknown as LiteRaw).exec(sql));
  }

  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.turn(async () => {
      try {
        return await this.lite.transaction((tx) => fn(new LiteQueryable(tx as unknown as LiteRaw)));
      } catch (err) {
        // What fn threw goes out as it is; a raw PGlite error (from BEGIN or COMMIT) as a DbError.
        throw err instanceof Error && err.constructor.name === 'DatabaseError' ? toDbError(err) : err;
      }
    });
  }

  async close(): Promise<void> {
    /* the shared instance is closed by TestDb.close */
  }
}

async function openPglite(): Promise<TestDb> {
  const lite = new PGlite();
  await lite.waitReady;
  const shared = { current: null as string | null, last: Promise.resolve() as Promise<unknown> };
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

export interface DatabaseKitRepo extends KitRepo<PgTraceRepo> {
  db: Db;
  /** The blob folder. */
  root: string;
  /** The folder blob store every instance of this kit shares. */
  blobs: FolderBlobStore;
  /** Another instance of the service on the same database and blob folder (its own analysis cache). */
  another(over?: Partial<PgTraceRepoOptions>): PgTraceRepo;
}

/**
 * The database driver as a test kit: each open is a new, migrated schema with the organization `default` (the one the
 * service's principals name today), a blob folder of its own, the driver under test, and a second instance as the side door.
 */
export function databaseKit(tdb: TestDb, over: Partial<PgTraceRepoOptions> = {}): { name: 'database'; open(o: KitOptions): Promise<DatabaseKitRepo> } {
  const kit = {
    name: 'database' as const,
    async open(o: KitOptions): Promise<DatabaseKitRepo> {
      const db = await tdb.scratch();
      await migrate(db);
      await ensureOrg(db, DEFAULT_ORG_ID);
      const root = mkdtempSync(join(tmpdir(), 'bsx-pgblobs-'));
      const blobs = await FolderBlobStore.open({ root });
      const another = (more: Partial<PgTraceRepoOptions> = {}) =>
        new PgTraceRepo({ db, blobs, analyze: o.analyze, ...(o.analyzeAsync ? { analyzeAsync: o.analyzeAsync } : {}), ttlMs: o.ttlMs ?? 3600_000, ...(o.now ? { now: o.now } : {}), ...over, ...more });
      const repo = another();
      const other = another();
      const side: SideDoor = {
        async setLabels(p, id, labels) {
          await other.mutate(p, id, () => ({ write: { labels }, result: true }));
        },
        async setManual(p, id, added, labels) {
          await other.mutate(p, id, () => ({ write: { added, ...(labels ? { labels } : {}) }, result: true }));
        },
        async setExpected(p, id, m) {
          await other.setExpected(p, id, m);
        },
        async delete(p, id) {
          await other.delete(p, id);
        },
        async put(p, bytes, name, opts) {
          await other.put(p, bytes, name, opts);
        },
      };
      return { repo, side, db, root, blobs, another, close: async () => rmSync(root, { recursive: true, force: true }) };
    },
  };
  // It is a RepoKit, so the shared suites take it as is.
  const check: RepoKit = kit;
  void check;
  return kit;
}
