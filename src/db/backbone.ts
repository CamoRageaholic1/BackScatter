/**
 * The database wiring of the HTTP service (the backbone plan, step I7): with DATABASE_URL set, buildApp keeps traces in
 * PostgreSQL (src/db/pg-trace-repo.ts), the files under BLOB_DIR (src/blob-store.ts), admits each request's principal
 * (src/db/principals.ts), and sweeps expired traces (RetentionSweeper). Without a database none of this is loaded.
 *
 * Startup, in order: the pool (nothing connects until the first statement); the migrations, checked (DB_MIGRATE=check,
 * the default: a pending one refuses to start, and `bsx db migrate` applies them as its own job) or applied
 * (DB_MIGRATE=auto, under the migration lock); the organization (ORG_SLUG), created when missing; the blob folder, with
 * the temporary files a crash left removed. Any failure stops the start with a message that never holds the connection
 * string (database errors carry only their SQLSTATE: src/db/db.ts).
 */
import type { Config } from '../config.js';
import { FolderBlobStore, type BlobStore } from '../blob-store.js';
import { makeAnalyzer } from '../tools/service.js';
import type { Deps } from '../tools/types.js';
import { DbError, openPgDb, type Db } from './db.js';
import { migrate, MigrationError, pendingMigrations } from './migrate.js';
import { ensureOrg, PgTraceRepo } from './pg-trace-repo.js';
import { PrincipalDirectory } from './principals.js';
import * as SQL from './sql.js';
import { pruneUsage, UsageWriter } from './usage.js';

/** How often each instance tries the retention sweep (only the one holding the lock sweeps). */
export const SWEEP_INTERVAL_MS = 10 * 60_000;
/** The first try after startup: soon, so a service that restarts often still sweeps, but not during the start itself. */
export const SWEEP_FIRST_MS = 30_000;
/**
 * How long an analysis (and the file's bytes with it) stays in this instance's memory: an hour after it was stored in the
 * cache, read or not (src/db/analysis-cache.ts), or less when the byte budget pushes it out. The trace itself is kept
 * TRACE_RETENTION_DAYS in the database; a read after this re-analyzes from the blob in the worker pool.
 */
export const CACHE_MAX_AGE_MS = 60 * 60_000;

export interface SweepLog {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export type SweepResult = { swept: boolean; traces: number; blobs: number; retimed: number; orphans: number };

/**
 * Runs a sweep every `intervalMs` (and once `firstMs` after start), never two at once in this process, and never lets an
 * error escape the timer: a database error is logged by its SQLSTATE, anything else by its name and message.
 */
export class RetentionSweeper {
  private readonly sweep: () => Promise<SweepResult>;
  private readonly log: SweepLog;
  private readonly intervalMs: number;
  private readonly firstMs: number;
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private running: Promise<SweepResult | null> | null = null;
  private stopped = false;

  constructor(o: { sweep: () => Promise<SweepResult>; log: SweepLog; intervalMs?: number; firstMs?: number }) {
    this.sweep = o.sweep;
    this.log = o.log;
    this.intervalMs = o.intervalMs ?? SWEEP_INTERVAL_MS;
    this.firstMs = o.firstMs ?? SWEEP_FIRST_MS;
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.first = setTimeout(() => void this.runOnce(), this.firstMs);
    this.first.unref();
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref();
  }

  /** One sweep now; the running one when a sweep is already under way. Null when it failed (logged) or after stop(). */
  runOnce(): Promise<SweepResult | null> {
    if (this.stopped) return Promise.resolve(null);
    this.running ??= (async () => {
      try {
        const r = await this.sweep();
        if (r.retimed > 0) this.log.info(`retention sweep: set the expiry of ${r.retimed} stored trace${r.retimed === 1 ? '' : 's'} to the configured retention (TRACE_RETENTION_DAYS) after their last upload`);
        if (r.traces > 0 || r.blobs > 0) this.log.info(`retention sweep: deleted ${r.traces} expired trace${r.traces === 1 ? '' : 's'} and ${r.blobs} file${r.blobs === 1 ? '' : 's'} no trace uses`);
        if (r.orphans > 0) this.log.info(`retention sweep: removed ${r.orphans} stored file${r.orphans === 1 ? '' : 's'} left behind with no trace (a removal that failed earlier)`);
        return r;
      } catch (err) {
        if (err instanceof DbError) this.log.warn(`retention sweep failed (SQLSTATE ${err.code}); the next one runs in ${Math.round(this.intervalMs / 60_000)} min`);
        else this.log.error(`retention sweep failed: ${err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error'}`);
        return null;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** No new sweep; waits for the running one to end (so the pool can close after it). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = null;
    this.timer = null;
    if (this.running) await this.running;
  }
}

export interface Backbone {
  repo: PgTraceRepo;
  directory: PrincipalDirectory;
  sweeper: RetentionSweeper;
  /** The usage statistics queue (src/db/usage.ts): flushed every 2 s, and a last time by close(). */
  usage: UsageWriter;
  /** The pool, for the statistics and people reads of the admin routes. */
  db: Db;
  /** The organization's slug: every principal of this deployment carries it as its orgId (src/principal.ts). */
  orgSlug: string;
  /**
   * One cheap statement on the service's pool (SQL.PING): resolves when the database answers, rejects with a DbError (its
   * SQLSTATE only) when it cannot. The readiness check (GET /healthz?ready=1) bounds and caches it.
   */
  ping(): Promise<void>;
  /** The organization's id in the database (orgs.id). */
  orgId: string;
  /** Stop the sweeper, write the statistics still queued, empty the analysis cache, and close the pool when this module opened it. */
  close(): Promise<void>;
}

export interface BackboneOptions {
  /** Test hook: this database instead of a pool on DATABASE_URL (the caller keeps it and closes it). */
  db?: Db;
  /** Test hook: this blob store instead of the folder BLOB_DIR names. */
  blobs?: BlobStore;
  log: SweepLog;
  /** Test hook: the sweep's timing (default every 10 min, the first after 30 s). */
  sweepIntervalMs?: number;
  sweepFirstMs?: number;
  /** Test hook: how often the statistics queue is written (default every 2 s). */
  usageFlushMs?: number;
}

/** Open the database side of the service from the configuration (config.traceStore must be 'database'). */
export async function openBackbone(config: Config, deps: Deps, o: BackboneOptions): Promise<Backbone> {
  const s = config.database;
  if (!s || config.traceStore !== 'database') throw new Error('backbone: no database is configured for the HTTP service');
  const own = !o.db;
  const db = o.db ?? openPgDb(s, (m) => o.log.warn(m));
  try {
    const pending = await pendingMigrations(db);
    if (pending.length) {
      const list = pending.map((m) => `${m.version} (${m.name})`).join(', ');
      if (s.migrate !== 'auto') {
        throw new MigrationError(`The database is missing ${pending.length === 1 ? 'a migration' : `${pending.length} migrations`}: ${list}. Run "bsx db migrate" first, as the role that owns the schema (DB_MIGRATE=check, the default), or set DB_MIGRATE=auto to apply them at startup.`);
      }
      // On a pool of its own with the migration timeouts (the service's stops a statement after DB_STATEMENT_TIMEOUT_MS).
      const mdb = own ? openPgDb(s, (m) => o.log.warn(m), 'migrate') : db;
      let done: Awaited<ReturnType<typeof migrate>>;
      try {
        done = await migrate(mdb);
      } finally {
        if (own) await mdb.close();
      }
      o.log.info(`database: applied migration${done.applied.length === 1 ? '' : 's'} ${done.applied.join(', ') || 'none (another instance had)'}; schema at ${done.current}`);
    }
    const orgId = await ensureOrg(db, s.orgSlug);
    const blobs = o.blobs ?? (await FolderBlobStore.open({ root: requireBlobDir(s.blobDir), warn: (m) => o.log.warn(m) }));
    const repo = new PgTraceRepo({
      db,
      blobs,
      analyze: makeAnalyzer(deps),
      ...(deps.analyzeAsync ? { analyzeAsync: deps.analyzeAsync } : {}),
      ttlMs: config.traceTtlMs,
      maxPerOwner: s.quotaPerPerson,
      maxBytesPerOwner: s.bytesPerPerson,
      cacheBytes: config.traceMaxBytes,
      cacheMaxAgeMs: Math.min(CACHE_MAX_AGE_MS, config.traceTtlMs),
      warn: (m) => o.log.warn(m),
    });
    const directory = new PrincipalDirectory({ db, orgId, peopleMax: s.peopleMax });
    const usage = new UsageWriter({ db, orgId, perPerson: s.statsPerPerson, warn: (m) => o.log.warn(m), ...(o.usageFlushMs ? { flushMs: o.usageFlushMs } : {}) });
    usage.start();
    let closing = false;
    const sweep = async (): Promise<SweepResult> => {
      const r = await repo.sweepExpired({ orgSlug: s.orgSlug });
      // The statistics' retention (STATS_RAW_DAYS, STATS_DAILY_DAYS), by the instance that had the retention lock. Its own
      // failure is logged and does not undo what the trace sweep did.
      if (r.swept) {
        try {
          const u = await pruneUsage(db, orgId, { rawDays: s.statsRawDays, dailyDays: s.statsDailyDays, stop: () => closing });
          if (u.events > 0 || u.days > 0) o.log.info(`retention sweep: deleted ${u.events} usage event${u.events === 1 ? '' : 's'} older than STATS_RAW_DAYS (${s.statsRawDays}) and ${u.days} daily usage row${u.days === 1 ? '' : 's'} older than STATS_DAILY_DAYS (${s.statsDailyDays})`);
        } catch (err) {
          o.log.warn(`retention sweep: the usage statistics could not be pruned (${err instanceof DbError ? `SQLSTATE ${err.code}` : err instanceof Error ? err.name : 'unknown error'}); the next sweep tries again`);
        }
      }
      return r;
    };
    const sweeper = new RetentionSweeper({ sweep, log: o.log, ...(o.sweepIntervalMs ? { intervalMs: o.sweepIntervalMs } : {}), ...(o.sweepFirstMs ? { firstMs: o.sweepFirstMs } : {}) });
    sweeper.start();
    return {
      repo,
      directory,
      sweeper,
      usage,
      db,
      orgSlug: s.orgSlug,
      async ping() {
        await db.query(SQL.PING);
      },
      orgId,
      async close() {
        closing = true; // a statistics prune under way stops after its current batch (it can run 400 deletes)
        await sweeper.stop();
        // The last statistics, before the pool goes (the plan's shutdown order: drain, flush, pool.end()).
        await usage.close();
        await repo.close();
        if (own) await db.close();
      },
    };
  } catch (err) {
    if (own) await db.close().catch(() => undefined);
    throw err;
  }
}

function requireBlobDir(dir: string | null): string {
  // The configuration refuses a database without BLOB_DIR for the HTTP service; reaching here without one is a bug.
  if (!dir) throw new Error('backbone: BLOB_DIR is not set');
  return dir;
}
