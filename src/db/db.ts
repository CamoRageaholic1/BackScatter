/**
 * The database seam (the backbone plan, sections B and E): a small async interface the migration runner and the trace
 * driver use, so the same code runs on a real PostgreSQL server through `pg` and, in the tests only, on PGlite (an
 * in-process PostgreSQL: test/pg-kit.ts). Nothing here holds or prints a connection string.
 *
 * Errors: every database error leaves this module as a DbError that carries the SQLSTATE and nothing else. A driver's own
 * message can quote a value from the statement or the row (a key, a file name, a host name), and errors end up in logs;
 * the backbone plan's rule is that database errors log only the SQLSTATE.
 */
import pg from 'pg';
import type { DatabaseSettings } from '../config.js';
import { TX_BEGIN } from './sql.js';

export interface QueryResult<R> {
  rows: R[];
  /** Rows the statement changed or returned. */
  rowCount: number;
}

/** One connection's worth of statements: a statement with $n parameters, and a script with none (a migration file). */
export interface Queryable {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /**
   * Run `fn` in one transaction on one connection: committed when it returns, rolled back when it throws (and the error
   * thrown again). Inside `fn` use only `tx`: a statement on the Db itself would run outside the transaction (and on
   * PGlite, which runs one thing at a time, wait for it for ever).
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** SQLSTATEs the code acts on. */
export const SQLSTATE = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  serializationFailure: '40001',
  deadlockDetected: '40P01',
  undefinedTable: '42P01',
} as const;

/** A database error, reduced to its SQLSTATE (never the driver's message, the statement, the parameters or the row). */
export class DbError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`database error (SQLSTATE ${code})`);
    this.name = 'DbError';
    this.code = code;
  }
}

const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/** Any error from a database driver as a DbError: its SQLSTATE when it has one, else 'conn' (connection, timeout, protocol). */
export function toDbError(err: unknown): DbError {
  if (err instanceof DbError) return err;
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return new DbError(typeof code === 'string' && SQLSTATE_RE.test(code) ? code : 'conn');
}

/**
 * The longest one statement of a migration may run (`bsx db migrate`, DB_MIGRATE=auto): an index or a backfill on a full
 * table takes far longer than a request's DB_STATEMENT_TIMEOUT_MS. How long a migration may wait for a table lock is
 * bounded apart (MIGRATE_LOCK_TIMEOUT_MS in src/db/migrate.ts), so a migration never queues every request behind it.
 */
export const MIGRATE_STATEMENT_TIMEOUT_MS = 60 * 60_000;

/**
 * What a pool is for: the service's requests (`service`: DB_STATEMENT_TIMEOUT_MS on the server and a client timer just
 * past it), or the migrations (`migrate`: MIGRATE_STATEMENT_TIMEOUT_MS on the server and no client timer, so a long index
 * build is not cut off by the request limits).
 */
export type PoolPurpose = 'service' | 'migrate';

/** The pool settings `pg` gets from the configuration (DATABASE_URL and the DB_* settings). */
export function pgPoolConfig(s: DatabaseSettings, purpose: PoolPurpose = 'service'): pg.PoolConfig {
  const statementMs = purpose === 'migrate' ? MIGRATE_STATEMENT_TIMEOUT_MS : s.statementTimeoutMs;
  return {
    connectionString: s.connectionString(),
    max: purpose === 'migrate' ? 1 : s.poolMax,
    connectionTimeoutMillis: s.connectTimeoutMs,
    // Server side, per session: no statement runs longer, and no transaction sits open and idle longer (a stuck request
    // must not hold a row lock for ever).
    statement_timeout: statementMs,
    idle_in_transaction_session_timeout: Math.max(2 * s.statementTimeoutMs, 10_000),
    // Client side too, in case the server never answers (the service only: a migration's statement can run for minutes,
    // and the server's own limit above ends it).
    ...(purpose === 'service' ? { query_timeout: s.statementTimeoutMs + 1000 } : {}),
    application_name: purpose === 'migrate' ? 'backscatter-api-migrate' : 'backscatter-api',
    ssl: s.ssl === 'off' ? false : { rejectUnauthorized: s.ssl === 'verify-full', ...(s.sslCa ? { ca: s.sslCa } : {}) },
  };
}

class PgQueryable implements Queryable {
  constructor(private readonly c: pg.Pool | pg.PoolClient) {}

  async query<R>(sql: string, params: readonly unknown[] = []): Promise<QueryResult<R>> {
    try {
      const r = await this.c.query(sql, params as unknown[]);
      return { rows: r.rows as R[], rowCount: r.rowCount ?? r.rows.length };
    } catch (err) {
      throw toDbError(err);
    }
  }

  async exec(sql: string): Promise<void> {
    try {
      // No parameters: the simple query protocol, which runs a script of several statements.
      await this.c.query(sql);
    } catch (err) {
      throw toDbError(err);
    }
  }
}

/** The Db over a `pg` pool (a real PostgreSQL server). */
export class PgDb extends PgQueryable implements Db {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    super(pool);
    this.pool = pool;
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw toDbError(err);
    }
    const tx = new PgQueryable(client);
    let broken = false;
    // A connection lost while this transaction holds it (a failover, pg_terminate_backend, a network cut, the server's
    // idle_in_transaction_session_timeout) makes the client emit 'error', mid-statement or between statements. The pool
    // takes its own idle listener off a client it hands out, so without this one the event would end the process. With
    // it, the running statement (or the next one) fails with its own error, which leaves as DbError('conn'), and the
    // connection is destroyed below instead of going back to the pool.
    const onError = (): void => {
      broken = true;
    };
    client.on('error', onError);
    try {
      // READ COMMITTED whatever the server's or the role's default: the locking here (the principal lock, then the counts
      // and the blob row it reads; the blob rule's look for a committed row) is right only when each statement sees the
      // rows committed before it began. Under REPEATABLE READ a release could miss an upload's committed row and remove
      // its file, and the quota and PEOPLE_MAX counts could miss inserts.
      await tx.exec(TX_BEGIN);
      // What fn throws (a DbError from tx, or the caller's own refusal) goes out as it is.
      const out = await fn(tx);
      await tx.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The connection is in an unknown state: it is destroyed below, not handed to the next caller.
        broken = true;
      }
      throw err;
    } finally {
      // Off before the release, which puts the pool's idle listener back on (synchronously, so no event falls between).
      client.off('error', onError);
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * The pool's listener for an idle connection that failed (the server restarted, a failover, a network cut): without one,
 * the 'error' event would end the process. The next statement gets a new connection or its own error. It logs one line
 * with the SQLSTATE (or `conn`) and nothing else of the error: the driver's message can name the host or quote a value.
 */
export function idleErrorLogger(log: (msg: string) => void = (m) => console.warn(m)): (err: unknown) => void {
  return (err) => log(`database: an idle connection failed (SQLSTATE ${toDbError(err).code})`);
}

/** Open a pool from the configuration, for the service or for the migrations. Nothing connects until the first statement. */
export function openPgDb(s: DatabaseSettings, log?: (msg: string) => void, purpose: PoolPurpose = 'service'): PgDb {
  const pool = new pg.Pool(pgPoolConfig(s, purpose));
  pool.on('error', idleErrorLogger(log));
  return new PgDb(pool);
}
