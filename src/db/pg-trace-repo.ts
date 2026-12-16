/**
 * The database driver behind the TraceRepo seam (the backbone plan, step I6): trace rows in PostgreSQL, the file's bytes
 * in blob storage (src/blob-store.ts), the analysis in this process's cache (src/db/analysis-cache.ts). It keeps the
 * contract in src/trace-repo.ts by these means, where the memory driver has its synchronous code:
 *
 *  - A version per row. `rev` is the row's `version`, a new number from one database sequence in every UPDATE that changes
 *    what an answer rests on (labels, hand-added events, the expected length, a new analysis), so two instances never hand
 *    out the same one. A grade is recorded only WHERE version is still the one it read.
 *  - No analysis inside a transaction. A read-modify-write reads the row and its version, loads or works out the analysis
 *    outside any transaction (the worker pool when one is given), runs the caller's synchronous function on that entry,
 *    and writes WHERE the version is still the one it read. When another write came in between, it reads again and runs
 *    the function again on the new entry (at most MAX_ATTEMPTS times). A function that throws writes nothing.
 *  - An upload (`putAnalyzed`) runs `inherit` the same way, then one transaction locks the principal (the quota) and the
 *    row it replaces, checks that row is still the version inherit saw, counts the blob reference and writes. A label set
 *    while the upload's analysis ran is therefore seen: inherit runs again on it, and its 409 changes nothing.
 *  - One stored trace is the id, the sha256, the creation time and `gen` (src/tools/service.ts, sameStoredTrace). `gen` is a
 *    sequence number set when an analysis is stored and kept by every other change, so the same bytes uploaded again
 *    after a delete are another stored trace even within one millisecond, and a read on another instance, or after this
 *    one's cache dropped the analysis, is the same one.
 *  - The 404 rule. Every statement on traces names the organization and the owner; a principal or organization the
 *    database does not know reads as empty and is never created by a read. Another owner's id is the same null.
 *  - Snapshots. Each read builds its entry from its own row: labels and hand-added events are fresh copies; the analysis
 *    is the frozen one from the cache.
 *
 * Last use. The memory store moves a trace to the end of its least-recently-used order on every read, because that order
 * decides what it evicts. Here nothing is evicted by use: the per-owner limit refuses an upload (409 quota_exceeded)
 * instead of dropping the owner's oldest trace, expiry is by expires_at, and the analysis cache keeps its own order in
 * memory at no cost to the database. The one thing last use still feeds is the list's last_used_at, which the page reads
 * to reopen the trace used last after a reload. So a read writes last use at most once a minute per trace (TRACE_TOUCH),
 * not on every read: the ask's tool calls read their trace many times a second, and a write per read would take a row
 * lock and a WAL record for each. That write does not change the version.
 *
 * The blob rule: a committed row always has its bytes. Before its transaction, holding no connection and no lock, an
 * upload makes sure an intact copy is there: it reads and hashes a file already under the digest, and writes the bytes
 * (a temporary name, synced, renamed) only when there is none or it is damaged. Inside its transaction, after it
 * counts its reference (BLOB_REF), it takes the blob's advisory lock, which it holds until it commits, and checks the file
 * is there with a cheap check (a plain file of the right size; no second hash). Only when it is not, the rare race with a
 * delete's release that ran between the write and the lock, it writes the bytes again under the lock. A delete that
 * takes the last reference drops the blob row in its transaction and, after it commits, takes the same lock and removes
 * the bytes only if no committed row for them is there. So the release either runs before the upload's lock (and the
 * upload's check sees the file gone and writes it back before its commit) or waits for the upload's commit (and sees the
 * row, and keeps the file). Lock order, the same everywhere: principal, trace row, blob row, then the blob's advisory
 * lock; a delete takes only row locks, and a release only the advisory lock and a plain read, so there is no cycle. An
 * upload that fails releases the bytes it wrote by the same rule.
 *
 * Who owns the pool: the caller. close() empties the cache and leaves the Db and the blob store open.
 */
import type { Labels } from '../trace/labels.js';
import { cleanLabels } from '../trace/labels.js';
import { cleanFileName } from '../tools/sanitize.js';
import { ServiceError } from '../tools/service.js';
import type { Deps } from '../tools/types.js';
import type { Principal } from '../principal.js';
import type { BlobStore } from '../blob-store.js';
import { isStorageFull, sha256Of } from '../blob-store.js';
import type { Analysis, AnalyzeFn, InheritFn, ManualEventRecord, PutOptions, StoredTrace, TraceRow } from '../store.js';
import { cleanExpected, cleanManual, headerFromMeta, headerOf, isTraceId, traceIdOf } from '../store.js';
import type { MutateResult, RepoStats, TraceRepo } from '../trace-repo.js';
import { adopt, AnalysisCache, cacheKey, type CachedAnalysis } from './analysis-cache.js';
import { DbError, SQLSTATE, type Db, type Queryable } from './db.js';
import * as SQL from './sql.js';

/** Tries of one read-modify-write before it gives up (each try is a fresh read after another write got in first). */
export const MAX_ATTEMPTS = 25;

export interface PgTraceRepoOptions {
  db: Db;
  blobs: BlobStore;
  /** Parse and analyze in process (`put`, and a cache miss when there is no worker pool). */
  analyze: AnalyzeFn;
  /** The worker pool (Deps.analyzeAsync): used for a cache miss when given, so a reload is never analyzed on the event loop. */
  analyzeAsync?: Deps['analyzeAsync'];
  ttlMs: number;
  /** Most traces one principal may hold; one more is refused with 409 quota_exceeded (never an eviction). Default: no limit. */
  maxPerOwner?: number;
  /**
   * Most bytes of trace files one principal may hold (the sum of their held traces' sizes); an upload past it is refused
   * with 409 quota_exceeded. 0 or unset: no limit.
   */
  maxBytesPerOwner?: number;
  /** The analysis cache's byte budget (default 512 MB). */
  cacheBytes?: number;
  /** The longest an analysis, and the file's bytes with it, stays in this instance's memory (default: ttlMs). */
  cacheMaxAgeMs?: number;
  /** A fixed clock (the tests). Unset: the database's own clock, so every instance agrees on what has expired. */
  now?: () => number;
  /**
   * How old a stored file with no blob row must be before the retention sweep removes it (default ORPHAN_GRACE_MS). Its
   * age is by the file system's clock, not `now`.
   */
  orphanGraceMs?: number;
  /** Where the driver's warnings go (the service's logger). Default: console.warn. One line, a digest prefix at most. */
  warn?: (msg: string) => void;
}

/** A file older than this with no blob row belongs to no upload still running: the orphan pass may remove it. */
export const ORPHAN_GRACE_MS = 60 * 60_000;

/** A trace row as the statements return it (bigint and timestamp columns come back as the driver parses them). */
interface Row {
  id: string;
  sha256: string;
  file_name: string;
  size: number | string;
  launch_m: number | null;
  expected_length_m: number | null;
  header: unknown;
  labels: unknown;
  added: unknown;
  last_grade_pass: boolean | null;
  version: number | string;
  gen: number | string;
  created_at: Date | string;
  last_access_at: Date | string;
  expires_at: Date | string;
  stale_access?: boolean;
  live?: boolean;
}

/** The organization's and the owner's ids in the database. */
interface Who {
  org: string;
  owner: string;
}

const num = (v: number | string | bigint): number => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('trace store: a version number out of range');
  return n;
};
const ms = (v: Date | string): number => {
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error('trace store: a timestamp the database returned could not be read');
  return t;
};
/** An error's kind for a log line: a DbError's SQLSTATE, else its name (never its message, which can quote a value). */
const errName = (err: unknown): string => (err instanceof DbError ? `SQLSTATE ${err.code}` : err instanceof Error ? err.name : 'error');
/**
 * Whether an upload of these bytes must pass the quotas: always, unless it replaces a held trace of the same id with the
 * same bytes (another launch length), which keeps neither one more trace nor one more byte. A held id with other bytes
 * (two files whose SHA-256 share the first 16 hex characters) is checked: the others plus the new size.
 */
export function quotaApplies(held: { live: boolean; sha256: string } | null, sha256: string): boolean {
  return !held?.live || held.sha256 !== sha256;
}

/** What an owner holds besides one id (SQL.TRACE_HOLDING). */
interface Holding {
  n: number | string;
  bytes: number | string;
  self: boolean;
  self_sha256: string | null;
}
/** Bytes as megabytes for a message: one decimal below 10 MB, whole above. */
const mb = (n: number): string => {
  const v = n / (1024 * 1024);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} MB`;
};
const RETRY = Symbol('retry');
const STALE = Symbol('stale');
/** Thrown inside an upload's transaction when the principal id this instance remembers names no row. */
class StaleOwner extends Error {}
/** Thrown inside a transaction to roll back what it wrote and try again. */
class Retry extends Error {}

/** Create the organization when it is not there (the configured ORG_SLUG, at startup); its id. */
export async function ensureOrg(db: Queryable, slug: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(SQL.ORG_ENSURE, [slug]);
  if (!rows[0]) throw new Error('trace store: the organization was not recorded');
  return rows[0].id;
}

export class PgTraceRepo implements TraceRepo {
  private readonly db: Db;
  private readonly blobs: BlobStore;
  private readonly analyze: AnalyzeFn;
  private readonly analyzeAsync?: Deps['analyzeAsync'];
  private readonly ttlMs: number;
  private readonly maxPerOwner: number;
  private readonly maxBytesPerOwner: number;
  private readonly clock?: () => number;
  private readonly cache: AnalysisCache;
  private sweepTimer: NodeJS.Timeout | null;
  private readonly orphanGraceMs: number;
  private readonly warn: (msg: string) => void;
  /** Where this instance's next orphan pass goes on from (the last digest it looked at; null: from the first). */
  private orphanCursor: string | null = null;
  /** Ids that never change once the database has them (an organization's, a principal's): rows of either are never deleted. */
  private readonly orgIds = new Map<string, string>();
  private readonly ownerIds = new Map<string, string>();

  constructor(o: PgTraceRepoOptions) {
    if (!(o.ttlMs > 0)) throw new Error('trace store: the TTL must be positive');
    this.db = o.db;
    this.blobs = o.blobs;
    this.analyze = o.analyze;
    this.analyzeAsync = o.analyzeAsync;
    this.ttlMs = o.ttlMs;
    this.maxPerOwner = o.maxPerOwner ?? Number.MAX_SAFE_INTEGER;
    this.maxBytesPerOwner = o.maxBytesPerOwner ? o.maxBytesPerOwner : Number.MAX_SAFE_INTEGER;
    if (!(this.maxPerOwner >= 1) || !(this.maxBytesPerOwner >= 1)) throw new Error('trace store: the quotas must be positive');
    this.clock = o.now;
    this.orphanGraceMs = o.orphanGraceMs ?? ORPHAN_GRACE_MS;
    if (!(this.orphanGraceMs >= 0)) throw new Error('trace store: the orphan grace period must not be negative');
    this.warn = o.warn ?? ((m) => console.warn(m));
    const maxAgeMs = o.cacheMaxAgeMs ?? o.ttlMs;
    this.cache = new AnalysisCache({ maxBytes: o.cacheBytes ?? 512 * 1024 * 1024, maxAgeMs, ...(o.now ? { now: o.now } : {}) });
    // An instance nobody asks still lets go of old entries; the timer never keeps the process alive.
    this.sweepTimer = setInterval(() => this.cache.sweep(), Math.min(maxAgeMs, 60_000));
    this.sweepTimer.unref();
  }

  /** The time a statement uses: the test clock, or null for the database's now(). */
  private t(): Date | null {
    return this.clock ? new Date(this.clock()) : null;
  }

  // ── who ──

  private async orgOf(slug: string): Promise<string | null> {
    const known = this.orgIds.get(slug);
    if (known) return known;
    const { rows } = await this.db.query<{ id: string }>(SQL.ORG_BY_SLUG, [slug]);
    if (!rows[0]) return null;
    this.orgIds.set(slug, rows[0].id);
    return rows[0].id;
  }

  /**
   * The database's ids for this principal, or null when it has none (a read never creates one). A person is found by
   * the token's issuer and subject, so one person reaches the same traces under either owner id the gate may give them
   * (the plan's section K: the v1 and v2 ALB issuer spellings); a key or the no-key modes by the owner id. Both lookups
   * are within the principal's organization, so the same key id or person in another organization is another row. A row
   * of another kind (a person whose owner id is this key's) is not this principal.
   */
  private async who(p: Principal, create: boolean): Promise<Who | null> {
    const org = await this.orgOf(p.orgId);
    if (!org) {
      if (create) throw new Error('trace store: the organization is not in the database');
      return null;
    }
    if (p.kind === 'person' && !p.person) throw new Error('trace store: a person principal without an identity');
    const key = this.ownerCacheKey(org, p);
    const known = this.ownerIds.get(key);
    if (known) return { org, owner: known };
    const find = async () => {
      const { rows } = p.kind === 'person' ? await this.db.query<{ id: string; kind: string }>(SQL.PRINCIPAL_BY_PERSON, [org, p.person!.issuer, p.person!.subject]) : await this.db.query<{ id: string; kind: string }>(SQL.PRINCIPAL_BY_OWNER_KEY, [org, p.ownerKey]);
      const r = rows[0];
      if (!r) return undefined;
      return r.kind === p.kind ? r.id : null;
    };
    let id = await find();
    if (id === undefined && create) {
      await this.db.query(SQL.PRINCIPAL_INSERT, [org, p.kind, p.person?.issuer ?? null, p.person?.subject ?? null, p.ownerKey]);
      id = await find();
    }
    if (!id) {
      if (create) throw new Error('trace store: this principal cannot be recorded (its owner id or identity belongs to another principal of the organization)');
      return null;
    }
    if (this.ownerIds.size >= 10_000) this.ownerIds.clear();
    this.ownerIds.set(key, id);
    return { org, owner: id };
  }

  /** The organization is part of the key: the same owner id or person under another organization is another principal. */
  private ownerCacheKey(org: string, p: Principal): string {
    return p.kind === 'person' ? `${org}\np\n${p.person!.issuer}\n${p.person!.subject}` : `${org}\n${p.kind}\n${p.ownerKey}`;
  }

  /**
   * The principal's row is not there any more under the id this instance remembers (someone deleted it by hand; the
   * service never does): forget the id, so the next lookup finds the row admission records again, or records one.
   */
  private forgetOwner(org: string, p: Principal): void {
    this.ownerIds.delete(this.ownerCacheKey(org, p));
  }

  // ── entries ──

  /** The analysis for this row's bytes and launch: the cache, or the bytes (given, or from the blob store) analyzed again. */
  private async analysisOf(w: Who, p: Principal, row: Pick<Row, 'sha256' | 'file_name' | 'launch_m'>, bytes?: Uint8Array): Promise<CachedAnalysis | null> {
    const launchM = row.launch_m ?? undefined;
    return this.cache.through(cacheKey(w.org, row.sha256, launchM), async () => {
      const b = bytes ?? (await this.blobs.get(w.org, row.sha256));
      if (!b) {
        this.warn(`trace store: the file of a stored trace (${row.sha256.slice(0, 12)}...) is missing; the trace reads as absent until the same file is uploaded again`);
        return null;
      }
      const info = { fileName: row.file_name, sha256: row.sha256, launchM };
      const a: Analysis = this.analyzeAsync ? await this.analyzeAsync(b, { ...info, owner: p.ownerKey }) : this.analyze(b, { ...info, id: traceIdOf(row.sha256) });
      return adopt(a, row.sha256, b);
    });
  }

  private entryOf(p: Principal, row: Row, a: CachedAnalysis): StoredTrace {
    const trace = a.trace.fileName === row.file_name ? a.trace : Object.freeze({ ...a.trace, fileName: row.file_name });
    const e: StoredTrace = {
      id: row.id,
      owner: p.ownerKey,
      fileName: row.file_name,
      sha256: row.sha256,
      size: num(row.size),
      launchM: row.launch_m ?? undefined,
      trace,
      sor: a.sor,
      bytes: a.bytes,
      createdAt: ms(row.created_at),
      lastAccess: ms(row.last_access_at),
      expiresAt: ms(row.expires_at),
      rev: num(row.version),
      gen: num(row.gen),
    };
    const labels = cleanLabels(row.labels);
    if (Object.keys(labels).length) e.labels = labels;
    const added = cleanManual(row.added);
    if (added.length) e.added = added;
    if (typeof row.last_grade_pass === 'boolean') e.graded = row.last_grade_pass;
    const expected = cleanExpected(row.expected_length_m);
    if (expected !== undefined) e.expectedM = expected;
    return e;
  }

  /** The held row and its entry, or null (absent, expired, another owner's, or its bytes gone). */
  private async read(p: Principal, w: Who, id: string): Promise<{ row: Row; entry: StoredTrace } | null> {
    const { rows } = await this.db.query<Row>(SQL.TRACE_GET, [this.t(), w.org, w.owner, id]);
    const row = rows[0];
    if (!row) return null;
    const a = await this.analysisOf(w, p, row);
    return a ? { row, entry: this.entryOf(p, row, a) } : null;
  }

  // ── the TraceRepo methods ──

  async reuse(p: Principal, sha256: string, launchM: number | undefined): Promise<StoredTrace | null> {
    const w = await this.who(p, false);
    if (!w) return null;
    const { rows } = await this.db.query<Row>(SQL.TRACE_REUSE, [this.t(), w.org, w.owner, traceIdOf(sha256), sha256, this.ttlMs, launchM ?? null]);
    const row = rows[0];
    if (!row) return null;
    const a = await this.analysisOf(w, p, row);
    return a ? this.entryOf(p, row, a) : null;
  }

  async put(p: Principal, bytes: Uint8Array, fileName: string, opts: PutOptions = {}): Promise<StoredTrace> {
    const sha256 = sha256Of(bytes);
    const analysis = this.analyze(bytes, { fileName, sha256, id: traceIdOf(sha256), launchM: opts.launchM });
    return this.store(p, bytes, fileName, sha256, analysis, opts);
  }

  async putAnalyzed(p: Principal, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts: PutOptions = {}): Promise<StoredTrace> {
    return this.store(p, bytes, fileName, sha256, analysis, opts);
  }

  /** put and putAnalyzed (no public method calls another, so a wrapper around one sees only its own callers). */
  private async store(p: Principal, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts: PutOptions): Promise<StoredTrace> {
    if (sha256Of(bytes) !== sha256) throw new Error('trace store: the sha256 given is not the bytes\' own');
    let w = (await this.who(p, true))!;
    const id = traceIdOf(sha256);
    const name = cleanFileName(fileName);
    const launchM = opts.launchM;
    const mine = adopt(analysis, sha256, bytes);
    const header = JSON.stringify(headerOf({ trace: mine.trace } as StoredTrace));
    // The quotas before anything is written: an upload that would be refused writes no file. Read without a lock, so it
    // only spares the common case; the check that holds is the one under the principal's lock below.
    const { rows: pre } = await this.db.query<Holding>(SQL.TRACE_HOLDING, [this.t(), w.org, w.owner, id]);
    if (pre[0] && quotaApplies(pre[0].self ? { live: true, sha256: pre[0].self_sha256 ?? '' } : null, sha256)) this.refuseOverQuota(pre[0], bytes.byteLength);
    // The bytes first, outside any transaction and lock (the blob rule in the header): written only when no intact copy
    // is there, and intact means hashed, so a damaged file of the right size is rewritten here.
    await this.putBytes(w.org, bytes);
    let stored: { row: Row; dropped: string | null } | null = null;
    let relooked = false;
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS && !stored; attempt++) {
        // Outside any transaction: the row being replaced, and what the new entry keeps from it (inherit may throw).
        const { rows: peek } = await this.db.query<Row>(SQL.TRACE_PEEK, [this.t(), w.org, w.owner, id]);
        const prev = peek[0] ?? null;
        const keep = await this.carried(p, w, prev, sha256, bytes, mine, opts.inherit);
        const r = await this.db.transaction(async (tx) => {
          // Lock order, the same in every transaction here: the principal, its trace row, the blob row, the blob's lock.
          const { rows: owner } = await tx.query<{ id: string; status: string }>(SQL.PRINCIPAL_LOCK, [w.owner]);
          if (!owner[0]) throw new StaleOwner();
          // Admitted before an administrator turned the account off or erased it: nothing is stored (an erase deletes the
          // traces after it sets the status, so this upload cannot leave one behind it).
          if (owner[0].status !== 'active') throw new ServiceError(403, 'account_disabled', 'This account is turned off on this service. Ask the administrator.');
          const { rows: cur } = await tx.query<{ version: number | string; sha256: string; live: boolean }>(SQL.TRACE_LOCK, [this.t(), w.org, w.owner, id]);
          const now = cur[0] ?? null;
          // The row is not the one inherit decided on: another write got in first.
          if (!!now !== !!prev || (now && prev && num(now.version) !== num(prev.version))) return RETRY;
          if (quotaApplies(now, sha256)) {
            const { rows: held } = await tx.query<Holding>(SQL.TRACE_HOLDING, [this.t(), w.org, w.owner, id]);
            if (held[0]) this.refuseOverQuota(held[0], bytes.byteLength);
          }
          let dropped: string | null = null;
          if (!now || now.sha256 !== sha256) await tx.query(SQL.BLOB_REF, [w.org, sha256, bytes.byteLength]);
          // Until this commits, a release of these bytes waits; one that ran before the lock shows here as a missing file.
          // Size only, no hash: this check is not about damage (the write above hashed the copy a moment ago), only the
          // repair for a release that removed the file since, and it runs holding a connection and the lock.
          await tx.query(SQL.BLOB_LOCK, [w.org, sha256]);
          if (!(await this.blobs.has(w.org, sha256, bytes.byteLength))) await this.putBytes(w.org, bytes);
          if (now && now.sha256 !== sha256) dropped = (await this.unref(tx, w.org, now.sha256)) ? now.sha256 : null;
          const params = [this.t(), w.org, w.owner, id, sha256, name, bytes.byteLength, launchM ?? null, keep.expected ?? null, header, JSON.stringify(keep.labels), JSON.stringify(keep.added), this.ttlMs];
          // The replace is written only over the version inherit decided on (checked above, and again by the statement).
          const { rows: out } = now ? await tx.query<Row>(SQL.TRACE_REPLACE, [...params, num(prev!.version)]) : await tx.query<Row>(SQL.TRACE_INSERT, params);
          // An insert that met a row created meanwhile wrote nothing: roll back the blob reference counted above, and retry.
          if (!out[0]) throw new Retry();
          return { row: out[0], dropped };
        }).catch((err: unknown): typeof RETRY | typeof STALE => {
          if (err instanceof Retry) return RETRY;
          // The remembered principal id names no row (PRINCIPAL_LOCK found none, or the insert's foreign key refused it).
          if (err instanceof StaleOwner || (err instanceof DbError && err.code === SQLSTATE.foreignKeyViolation)) {
            // A second time is not a stale id: the row keeps going away, or the key names something else (a blob row).
            // The store cannot take the upload now: a DbError, so the caller answers 503 store_unavailable, not 500.
            if (relooked) throw err instanceof DbError ? err : new DbError(SQLSTATE.foreignKeyViolation);
            return STALE;
          }
          throw err;
        });
        if (r === STALE) {
          // Look the principal up again, once (a second miss is thrown above).
          relooked = true;
          this.forgetOwner(w.org, p);
          w = (await this.who(p, true))!;
          continue;
        }
        if (r !== RETRY) stored = r;
      }
    } catch (err) {
      // The refusal or the failure is what the caller must see. If the clean-up fails too (the database is gone), the bytes
      // stay behind with no row: unreachable by any trace, used again if the same file is uploaded, and otherwise removed
      // by the retention sweep's orphan pass once older than its grace period (sweepOrphans).
      await this.releaseBlob(w.org, sha256).catch(() => undefined);
      throw err;
    }
    if (!stored) {
      await this.releaseBlob(w.org, sha256);
      throw new Error('trace store: too many changes to one trace at once');
    }
    if (stored.dropped) await this.releaseBlob(w.org, stored.dropped);
    this.cache.set(cacheKey(w.org, sha256, launchM), mine);
    return this.entryOf(p, stored.row, mine);
  }

  /** 409 quota_exceeded when one more trace of `size` bytes would take this holding past either quota. */
  private refuseOverQuota(h: Holding, size: number): void {
    if (Number(h.n) >= this.maxPerOwner) {
      throw new ServiceError(409, 'quota_exceeded', `You already keep ${this.maxPerOwner} traces, the most one person or key may keep. Delete some, then upload again.`);
    }
    const held = Number(h.bytes);
    if (held + size > this.maxBytesPerOwner) {
      throw new ServiceError(409, 'quota_exceeded', `You already keep ${mb(held)} of trace files, and this ${mb(size)} file would take you past ${mb(this.maxBytesPerOwner)}, the most one person or key may keep. Delete some, then upload again.`);
    }
  }

  /** The blob store's put, with a full disk (or a full quota on it) answered 507 storage_full instead of an internal error. */
  private async putBytes(org: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.blobs.put(org, bytes);
    } catch (err) {
      if (isStorageFull(err)) {
        this.warn('trace store: the blob storage is full (BLOB_DIR: no space left, or its disk quota reached); uploads are refused until there is room');
        throw new ServiceError(507, 'storage_full', 'The server has no room left to keep trace files. Try again later; if it goes on, tell the people who run this service.');
      }
      throw err;
    }
  }

  /**
   * What an upload keeps from the held row of the same bytes, as the memory store decides it: the expected length; and
   * the labels and hand-added events that `inherit` says still apply (only when it is given and there are some).
   */
  private async carried(p: Principal, w: Who, prev: Row | null, sha256: string, bytes: Uint8Array, mine: CachedAnalysis, inherit: InheritFn | undefined): Promise<{ expected: number | undefined; labels: Labels; added: ManualEventRecord[] }> {
    const none = { expected: undefined, labels: {}, added: [] };
    if (!prev || !prev.live || prev.sha256 !== sha256) return none;
    const expected = cleanExpected(prev.expected_length_m);
    const hasMarks = Object.keys(cleanLabels(prev.labels)).length > 0 || cleanManual(prev.added).length > 0;
    if (!inherit || !hasMarks) return { ...none, expected };
    // The entry being replaced, with its own analysis (its launch may differ): the same bytes, so no blob read.
    const a = await this.analysisOf(w, p, prev, bytes);
    if (!a) return { ...none, expected };
    const k = inherit(this.entryOf(p, prev, a), { trace: mine.trace, sor: mine.sor });
    return { expected, labels: cleanLabels(k.labels ?? {}), added: cleanManual(k.added ?? []) };
  }

  async get(p: Principal, id: string): Promise<StoredTrace | null> {
    if (!isTraceId(id)) return null;
    const w = await this.who(p, false);
    if (!w) return null;
    const r = await this.read(p, w, id);
    if (!r) return null;
    if (r.row.stale_access) await this.db.query(SQL.TRACE_TOUCH, [this.t(), w.org, w.owner, id]);
    return r.entry;
  }

  async mutate<T>(p: Principal, id: string, fn: (current: StoredTrace) => MutateResult<T>): Promise<T | null> {
    if (!isTraceId(id)) return null;
    const w = await this.who(p, false);
    if (!w) return null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const r = await this.read(p, w, id);
      if (!r) return null;
      const { write, result } = fn(r.entry);
      if (!write) return result;
      const labels = cleanLabels(write.labels !== undefined ? write.labels : (r.entry.labels ?? {}));
      const added = cleanManual(write.added !== undefined ? write.added : (r.entry.added ?? []));
      const done = await this.db.query(SQL.TRACE_SET_MARKS, [this.t(), w.org, w.owner, id, JSON.stringify(labels), JSON.stringify(added), num(r.row.version)]);
      if (done.rowCount === 1) return result;
    }
    throw new Error('trace store: too many changes to one trace at once');
  }

  async setExpected(p: Principal, id: string, m: number | null): Promise<{ changed: boolean; entry: StoredTrace } | null> {
    const next = m === null ? undefined : cleanExpected(m);
    if (m !== null && next === undefined) throw new Error('invalid expected length');
    if (!isTraceId(id)) return null;
    const w = await this.who(p, false);
    if (!w) return null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const r = await this.read(p, w, id);
      if (!r) return null;
      // Already so: this call changes nothing, and the entry it read is the entry as this call leaves it.
      if (r.entry.expectedM === next) return { changed: false, entry: r.entry };
      const { rows } = await this.db.query<Row>(SQL.TRACE_SET_EXPECTED, [this.t(), w.org, w.owner, id, next ?? null, num(r.row.version)]);
      if (rows[0]) {
        const a = await this.analysisOf(w, p, rows[0]);
        if (!a) return null;
        return { changed: true, entry: this.entryOf(p, rows[0], a) };
      }
    }
    throw new Error('trace store: too many changes to one trace at once');
  }

  async recordGrade(p: Principal, id: string, pass: boolean | null, basisRev: number): Promise<boolean> {
    if (!isTraceId(id) || !Number.isSafeInteger(basisRev)) return false;
    const w = await this.who(p, false);
    if (!w) return false;
    const r = await this.db.query(SQL.TRACE_SET_GRADE, [this.t(), w.org, w.owner, id, pass, basisRev]);
    return r.rowCount === 1;
  }

  async listRows(p: Principal, limit: number): Promise<TraceRow[]> {
    if (!(limit > 0)) return [];
    const w = await this.who(p, false);
    if (!w) return [];
    const { rows } = await this.db.query<Row>(SQL.TRACE_LIST, [this.t(), w.org, w.owner, Math.floor(limit)]);
    return rows.reverse().map((r) => ({
      id: r.id,
      file_name: cleanFileName(r.file_name),
      ...headerFromMeta(r.header),
      graded: typeof r.last_grade_pass === 'boolean' ? { pass: r.last_grade_pass } : null,
      expected_length_m: cleanExpected(r.expected_length_m) ?? null,
      last_used_at: new Date(ms(r.last_access_at)).toISOString(),
      expires_at: new Date(ms(r.expires_at)).toISOString(),
    }));
  }

  async delete(p: Principal, id: string): Promise<boolean> {
    if (!isTraceId(id)) return false;
    const w = await this.who(p, false);
    if (!w) return false;
    const r = await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ sha256: string; live: boolean }>(SQL.TRACE_DELETE, [this.t(), w.org, w.owner, id]);
      if (!rows[0]) return null;
      return { live: rows[0].live, sha256: rows[0].sha256, dropped: await this.unref(tx, w.org, rows[0].sha256) };
    });
    if (!r) return false;
    if (r.dropped) {
      this.cache.dropBytes(w.org, r.sha256);
      // The trace is deleted (committed): that is what the caller is told, and what the route audits. A file that cannot
      // be removed now (the database or the disk failed between the two steps) has no blob row, so nothing can read it,
      // and the retention sweep's orphan pass removes it later.
      try {
        await this.releaseBlob(w.org, r.sha256);
      } catch (err) {
        this.warn(`trace store: the file of a deleted trace (${r.sha256.slice(0, 12)}...) could not be removed now (${errName(err)}); the retention sweep removes it later`);
      }
    }
    return r.live;
  }

  /** Delete every trace of this principal, expired or not, and the files only it used. Returns how many rows went. */
  async deleteAll(p: Principal): Promise<number> {
    const w = await this.who(p, false);
    if (!w) return 0;
    return (await this.deleteOwned(w)).traces;
  }

  /**
   * An administrator's erase (src/db/people.ts): every trace of the organization's principal `ownerId`, as deleteAll.
   * `files` counts the blob files removed (bytes another principal still uses are kept).
   */
  async deleteAllOf(orgSlug: string, ownerId: string): Promise<{ traces: number; files: number }> {
    const org = await this.orgOf(orgSlug);
    if (!org) throw new Error('trace store: the organization is not in the database');
    return this.deleteOwned({ org, owner: ownerId });
  }

  /**
   * In transactions of at most 500 rows, each under the owner's lock (PRINCIPAL_LOCK, the order of an upload: the
   * principal, its trace rows, then the blob rows sorted): delete the rows, take each file's count down by the rows that
   * used it, and drop the blob row at zero when no trace names the bytes (as the retention sweep does). The files go
   * after each commit under the blob rule (releaseBlob), so another principal's upload of the same bytes meanwhile keeps
   * them; a file that cannot be removed now has no row, so nothing reads it, and the sweep's orphan pass removes it later.
   */
  private async deleteOwned(w: Who, batch = 500): Promise<{ traces: number; files: number }> {
    let traces = 0;
    let files = 0;
    for (;;) {
      const r = await this.db.transaction(async (tx) => {
        await tx.query(SQL.PRINCIPAL_LOCK, [w.owner]);
        const { rows } = await tx.query<{ sha256: string }>(SQL.TRACE_DELETE_ALL, [this.t(), w.org, w.owner, batch]);
        const per = new Map<string, number>();
        for (const row of rows) per.set(row.sha256, (per.get(row.sha256) ?? 0) + 1);
        const dropped: string[] = [];
        for (const sha256 of [...per.keys()].sort()) {
          const { rows: left } = await tx.query<{ refs: number | string }>(SQL.BLOB_UNREF_BY, [w.org, sha256, per.get(sha256)]);
          if (!left[0] || Number(left[0].refs) > 0) continue;
          const { rows: gone } = await tx.query(SQL.BLOB_DROP_UNUSED, [w.org, sha256]);
          if (gone.length) dropped.push(sha256);
          else {
            const { rows: fixed } = await tx.query<{ refs: number | string }>(SQL.BLOB_RECOUNT, [w.org, sha256]);
            this.warn(`trace store: a deletion found the reference count of a stored file (${sha256.slice(0, 12)}...) too low and set it to ${Number(fixed[0]?.refs ?? 0)}; the file is kept`);
          }
        }
        return { n: rows.length, dropped };
      });
      traces += r.n;
      for (const sha256 of r.dropped) {
        this.cache.dropBytes(w.org, sha256);
        try {
          if (await this.releaseBlob(w.org, sha256)) files++;
        } catch (err) {
          this.warn(`trace store: the file of a deleted trace (${sha256.slice(0, 12)}...) could not be removed now (${errName(err)}); the retention sweep removes it later`);
        }
      }
      if (r.n < batch) return { traces, files };
    }
  }

  async heldBy(p: Principal): Promise<number> {
    const w = await this.who(p, false);
    if (!w) return 0;
    const { rows } = await this.db.query<{ n: number }>(SQL.TRACE_HELD, [this.t(), w.org, w.owner]);
    return Number(rows[0]?.n ?? 0);
  }

  /**
   * The retention sweep (TRACE_RETENTION_DAYS): delete every trace whose expiry has passed, by the database's clock (or
   * the test clock), in transactions of at most `batch` rows, and the bytes no trace uses any more. Each transaction first
   * tries this organization's retention lock (RETENTION_LOCK): when another instance holds it, this one stops at once and
   * sweeps nothing, so one instance of the deployment sweeps at a time. Only this organization's rows (`orgSlug`): another
   * organization's deployment on the same database keeps its files in its own BLOB_DIR and sweeps them itself. A row another transaction holds (an upload replacing an expired row) is skipped
   * until the next sweep. Inside a transaction the order is the usual one, trace rows then blob rows (sorted); the bytes
   * go after the commit, under the blob rule (releaseBlob), so an upload of the same bytes in between keeps them.
   * `swept` is false only when the lock was not had. A blob file that cannot be removed is logged (its digest's first
   * characters) and left: no row uses it, so nothing can read it.
   *
   * Before it deletes anything, the sweep fills in the last upload time of traces that have none (TRACE_BACKFILL, the
   * reasons in migrations/0003_traces_last_upload.sql), then gives every trace of the organization the retention this
   * instance is configured with (TRACE_RETIME), each under the same lock, at most `retimeBatch` x `maxRetimeBatches` rows a
   * run: after a change of
   * TRACE_RETENTION_DAYS, in either direction, each trace expires that many days after its last upload, and one past its
   * new expiry is deleted by the same run. While instances with two settings run side by side (a rolling deploy), each
   * sweep sets its own; the last setting standing wins once the old instances are gone. `retimed` counts those rows.
   *
   * After it, when it had the lock, the orphan pass (sweepOrphans, at most `orphanFiles` files a run): a file under this
   * organization's folder with no blob row and older than the grace period is removed under the blob rule. Such a file is
   * left when the removal after a delete or a failed upload could not run. `orphans` counts the files it removed.
   */
  async sweepExpired(o: { orgSlug: string; batch?: number; maxBatches?: number; retimeBatch?: number; maxRetimeBatches?: number; orphanFiles?: number }): Promise<{ swept: boolean; traces: number; blobs: number; retimed: number; orphans: number }> {
    const batch = o.batch ?? 500;
    const maxBatches = o.maxBatches ?? 20;
    const retimeBatch = o.retimeBatch ?? 1000;
    const maxRetimeBatches = o.maxRetimeBatches ?? 100;
    const orphanFiles = o.orphanFiles ?? 5000;
    for (const n of [batch, maxBatches, retimeBatch, maxRetimeBatches, orphanFiles]) {
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('trace store: the sweep batch and count must be positive whole numbers');
    }
    // This deployment's organization only: its files are in this BLOB_DIR, and another organization's are not.
    const org = await this.orgOf(o.orgSlug);
    if (!org) throw new Error('trace store: the organization is not in the database');
    let swept = false;
    let traces = 0;
    let blobs = 0;
    let retimed = 0;
    // First the last upload time of traces that have none (stored before migration 0003, or by an older instance), then
    // the expiry of every trace whose retention is not the configured one. Each step in its own bounded transactions.
    let held = true;
    for (const step of [SQL.TRACE_BACKFILL, SQL.TRACE_RETIME]) {
      for (let i = 0; held && i < maxRetimeBatches; i++) {
        const n = await this.db.transaction(async (tx) => {
          const { rows: lock } = await tx.query<{ got: boolean }>(SQL.RETENTION_LOCK, [org]);
          if (lock[0]?.got !== true) return null;
          return (await tx.query(step, [org, this.ttlMs, retimeBatch])).rowCount;
        });
        if (n === null) {
          held = false;
          break;
        }
        swept = true;
        if (step === SQL.TRACE_RETIME) retimed += n;
        if (n < retimeBatch) break;
      }
    }
    for (let i = 0; i < maxBatches; i++) {
      const r = await this.db.transaction(async (tx) => {
        const { rows: lock } = await tx.query<{ got: boolean }>(SQL.RETENTION_LOCK, [org]);
        if (lock[0]?.got !== true) return null;
        const { rows } = await tx.query<{ org_id: string; sha256: string }>(SQL.TRACE_SWEEP_EXPIRED, [this.t(), batch, org]);
        const per = new Map<string, { org: string; sha256: string; n: number }>();
        for (const row of rows) {
          const k = `${row.org_id}\n${row.sha256}`;
          const had = per.get(k);
          if (had) had.n++;
          else per.set(k, { org: row.org_id, sha256: row.sha256, n: 1 });
        }
        const dropped: Array<{ org: string; sha256: string }> = [];
        for (const k of [...per.keys()].sort()) {
          const b = per.get(k)!;
          const { rows: left } = await tx.query<{ refs: number | string }>(SQL.BLOB_UNREF_BY, [b.org, b.sha256, b.n]);
          if (left[0] && Number(left[0].refs) === 0) {
            const { rows: gone } = await tx.query(SQL.BLOB_DROP_UNUSED, [b.org, b.sha256]);
            if (gone.length) dropped.push({ org: b.org, sha256: b.sha256 });
            else {
              // The count drifted low: a trace still names these bytes. Keep them, set the count right, and go on.
              const { rows: fixed } = await tx.query<{ refs: number | string }>(SQL.BLOB_RECOUNT, [b.org, b.sha256]);
              this.warn(`trace store: the retention sweep found the reference count of a stored file (${b.sha256.slice(0, 12)}...) too low and set it to ${Number(fixed[0]?.refs ?? 0)}; the file is kept`);
            }
          }
        }
        return { n: rows.length, dropped };
      });
      if (!r) break;
      swept = true;
      traces += r.n;
      for (const d of r.dropped) {
        this.cache.dropBytes(d.org, d.sha256);
        try {
          // Counted only when a file was there and is gone (the release keeps it when an upload took it back meanwhile).
          if (await this.releaseBlob(d.org, d.sha256)) blobs++;
        } catch (err) {
          this.warn(`trace store: the retention sweep could not remove the file of an expired trace (${d.sha256.slice(0, 12)}...): ${errName(err)}`);
        }
      }
      if (r.n < batch) break;
    }
    const orphans = swept ? await this.sweepOrphans(org, orphanFiles) : 0;
    return { swept, traces, blobs, retimed, orphans };
  }

  /**
   * One orphan pass: the next `limit` files of the organization's folder, going on from where this instance's last pass
   * stopped (and from the first again after the last), so every file is looked at in turn however many there are. A file
   * with a blob row is in use. One with none, older than the grace period, is removed by releaseBlob: under the blob's
   * lock, and only if no row appeared meanwhile. The grace period keeps the files of uploads still running out of it (an
   * upload writes its file before its row; the blob rule would put the file back anyway). A file that cannot be removed is
   * logged and looked at again on a later pass. Returns how many it removed.
   */
  private async sweepOrphans(org: string, limit: number): Promise<number> {
    const listed = await this.blobs.list(org, this.orphanCursor, limit);
    this.orphanCursor = listed.length < limit ? null : listed[listed.length - 1].sha256;
    if (!listed.length) return 0;
    const { rows } = await this.db.query<{ sha256: string }>(SQL.BLOB_ROWS_AMONG, [org, listed.map((f) => f.sha256)]);
    const used = new Set(rows.map((r) => r.sha256));
    const before = Date.now() - this.orphanGraceMs;
    let removed = 0;
    for (const f of listed) {
      if (used.has(f.sha256) || f.mtimeMs > before) continue;
      try {
        if (await this.releaseBlob(org, f.sha256)) {
          this.cache.dropBytes(org, f.sha256);
          removed++;
        }
      } catch (err) {
        this.warn(`trace store: the retention sweep could not remove a stored file no trace uses (${f.sha256.slice(0, 12)}...): ${errName(err)}`);
      }
    }
    return removed;
  }

  /** This instance's analysis cache (what it holds in memory); the traces themselves are in the database. */
  async stats(): Promise<RepoStats> {
    const c = this.cache.stats();
    return { entries: c.entries, bytes: c.bytes, persist: true, ttlMs: this.ttlMs };
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    this.cache.clear();
  }

  // ── blobs ──

  /** One trace fewer uses these bytes; true when it was the last (the blob row is gone, the bytes go after the commit). */
  private async unref(tx: Queryable, org: string, sha256: string): Promise<boolean> {
    const { rows } = await tx.query<{ refs: number | string }>(SQL.BLOB_UNREF, [org, sha256]);
    if (!rows[0] || Number(rows[0].refs) > 0) return false;
    await tx.query(SQL.BLOB_DROP, [org, sha256]);
    return true;
  }

  /** After a delete of the last reference, or a failed upload: remove the bytes unless a row uses them. Under the blob's lock. */
  /** True when a file was removed (false: a row uses the bytes again, or there was no file). */
  private async releaseBlob(org: string, sha256: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.query(SQL.BLOB_LOCK, [org, sha256]);
      const { rows } = await tx.query(SQL.BLOB_ROW, [org, sha256]);
      return rows.length ? false : this.blobs.delete(org, sha256);
    });
  }
}
