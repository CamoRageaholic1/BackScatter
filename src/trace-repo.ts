/**
 * The trace store seam (the backbone plan, section A): every caller reads and writes stored traces through this async
 * interface, never through TraceStore itself. Two drivers: MemoryTraceRepo, a thin async facade over the synchronous
 * TraceStore (memory, and PERSIST_DIR when it is set), and with DATABASE_URL the database driver, PgTraceRepo
 * (src/db/pg-trace-repo.ts). Both pass the same contract tests (test/suites/repo-contract.ts, run by
 * test/trace-repo.test.ts and test/pg-trace-repo.test.ts).
 *
 * The contract, which a driver that is not synchronous has to keep by other means:
 *  - Every read returns a snapshot. Its own fields, the labels and the hand-added events are copies: a later write never
 *    changes what an earlier read returned, and changing them never changes what is stored. The analysis (`trace`,
 *    `sor`) and the file's bytes are shared with the store and every other reader. The memory store freezes the plain
 *    objects of the analysis when it stores them, so a write through a read throws; the typed arrays (the bytes, the
 *    samples) cannot be frozen and are read-only by rule. A database driver hands each reader its own copy, or the same
 *    frozen one from a cache keyed by the file's sha256 and launch length.
 *  - A read-modify-write is one call (`mutate`, `putAnalyzed` with `inherit`, `setExpected`): its check and its write
 *    see the same entry, whatever runs at the same time. Nothing is written when its function throws.
 *  - A caller that records something about an entry acts on the entry that call returned, never on a second read: the
 *    grade route grades the entry its own expected length change returned (src/http/app.ts, takeExpected).
 *  - A grade is recorded only against the entry it was computed from (`recordGrade` with the entry's `rev`): a label, a
 *    hand-added event or an expected length changed in between wins, and the stale pass / fail is not recorded.
 *  - "Absent" and "another owner's" are the same null (the 404 rule): no method looks a trace up by id alone.
 *
 * For the database driver (the plan's step I6), what the memory driver gets from being synchronous:
 *  - `rev` becomes a version column on each row, bumped in every UPDATE of it and compared per row. The memory store's
 *    one counter per process would collide between two instances and must not be carried over.
 *  - `putAnalyzed` with `inherit`: load and analyze in the worker pool outside any transaction; then, in one transaction,
 *    read the row being replaced and its version, run `inherit` on it, and write WHERE the version still matches. On a
 *    mismatch (a label set meanwhile), roll back and run `inherit` again on the new row; a throw rolls back as before.
 *  - `mutate` and `setExpected`: the same shape (read with its version, decide, UPDATE ... WHERE version = $n, retry on
 *    a mismatch), or SELECT ... FOR UPDATE in the transaction. Never a read in one transaction and a write in another.
 */
import type { Labels } from './trace/labels.js';
import type { Analysis, ManualEventRecord, PutOptions, StoredTrace, TraceRow } from './store.js';
import { TraceStore, traceIdOf } from './store.js';
import { DEFAULT_ORG_ID, type Principal } from './principal.js';

/** What a `mutate` writes: the labels, the hand-added events, or both in one write. A field left out is not changed. */
export interface TraceWrite {
  labels?: Labels;
  added?: ManualEventRecord[];
}

/** A `mutate` function's answer: what to write (null: write nothing) and what the call returns. */
export interface MutateResult<T> {
  write: TraceWrite | null;
  result: T;
}

export interface RepoStats {
  entries: number;
  bytes: number;
  persist: boolean;
  ttlMs: number;
}

export interface TraceRepo {
  /** The same bytes (and launch) this principal already stored, with a fresh TTL; null when not stored. */
  reuse(p: Principal, sha256: string, launchM: number | undefined): Promise<StoredTrace | null>;
  /** Analyze in process with the driver's analyzer, then store as putAnalyzed does. */
  put(p: Principal, bytes: Uint8Array, fileName: string, opts?: PutOptions): Promise<StoredTrace>;
  /**
   * Store an analysis computed elsewhere (the worker pool). The same file for the same principal replaces the old entry;
   * `opts.inherit` runs with the entry being replaced, and the write happens only if that entry is still the one inherit
   * saw (memory: nothing else can run in between; a database: the version check in the header). It may throw to refuse.
   */
  putAnalyzed(p: Principal, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts?: PutOptions): Promise<StoredTrace>;
  /** This principal's trace, or null (absent, expired, or another owner's). Refreshes its last use. */
  get(p: Principal, id: string): Promise<StoredTrace | null>;
  /**
   * Read, decide and write in one step: `fn` gets the current entry, and what it returns is written before anything else
   * can read or change the entry. `fn` may throw to refuse (nothing is written). Null when the trace is not there.
   */
  mutate<T>(p: Principal, id: string, fn: (current: StoredTrace) => MutateResult<T>): Promise<T | null>;
  /**
   * Keep (a number, meters past the launch cable) or forget (null) the expected length, and return the entry as it is
   * after the change, in one step. A change clears the recorded pass / fail. Null when the trace is not there.
   */
  setExpected(p: Principal, id: string, m: number | null): Promise<{ changed: boolean; entry: StoredTrace } | null>;
  /**
   * Record the latest pass / fail (null: clear it, a grade with no verdict) for the list, only when the entry is still
   * the one the grade read (`basisRev`). False when the trace is gone or changed since.
   */
  recordGrade(p: Principal, id: string, pass: boolean | null, basisRev: number): Promise<boolean>;
  /** This principal's list rows, oldest first, the newest `limit` kept. */
  listRows(p: Principal, limit: number): Promise<TraceRow[]>;
  /** Delete this principal's trace. False when it was not there (or is another owner's). */
  delete(p: Principal, id: string): Promise<boolean>;
  /**
   * Delete every trace of this principal, expired or not, and the stored files only it used (DELETE /v1/me/traces).
   * Returns how many traces were deleted. Another principal's traces, and files another principal still uses, stay.
   */
  deleteAll(p: Principal): Promise<number>;
  /** How many traces this principal holds now. */
  heldBy(p: Principal): Promise<number>;
  stats(): Promise<RepoStats>;
  close(): Promise<void>;
}

/** A copy that shares nothing a write could change: the store replaces labels and hand-added events, but copy them anyway. */
function snapshot(e: StoredTrace): StoredTrace {
  return {
    ...e,
    ...(e.labels ? { labels: { ...e.labels } } : {}),
    ...(e.added ? { added: e.added.map((r) => ({ ...r, flags: [...r.flags] })) } : {}),
  };
}

/**
 * The TraceRepo over today's synchronous TraceStore. Every method runs the store's synchronous code from start to end
 * before it returns, so a check and the write that depends on it can never be split by another request: the async
 * signature only lets a database driver take the store's place.
 */
export class MemoryTraceRepo implements TraceRepo {
  readonly store: TraceStore;
  private readonly orgId: string;

  constructor(store: TraceStore, opts: { orgId?: string } = {}) {
    this.store = store;
    this.orgId = opts.orgId ?? DEFAULT_ORG_ID;
  }

  /** The store's owner id for this principal. The memory store holds one organization; another is a caller bug. */
  private owner(p: Principal): string {
    if (p.orgId !== this.orgId) throw new Error('this trace store holds one organization only');
    return p.ownerKey;
  }

  /**
   * The entry in memory, read back from PERSIST_DIR first when it is only on disk (TraceStore.load: off the calling thread
   * when the store has analyzeAsync). Every method that reads one trace calls this, then works on the store in the same
   * synchronous turn (TraceStore.hold puts it back if the store let it go during the await).
   */
  private async resident(owner: string, id: string): Promise<StoredTrace | null> {
    const e = await this.store.load(owner, id);
    return e ? this.store.hold(e) : null;
  }

  async reuse(p: Principal, sha256: string, launchM: number | undefined): Promise<StoredTrace | null> {
    const owner = this.owner(p);
    if (!(await this.resident(owner, traceIdOf(sha256)))) return null;
    const e = this.store.reuse(owner, sha256, launchM);
    return e ? snapshot(e) : null;
  }

  async put(p: Principal, bytes: Uint8Array, fileName: string, opts: PutOptions = {}): Promise<StoredTrace> {
    return snapshot(this.store.put(this.owner(p), bytes, fileName, opts));
  }

  async putAnalyzed(p: Principal, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts: PutOptions = {}): Promise<StoredTrace> {
    const owner = this.owner(p);
    // The copy on disk is read back first only when the replace would carry its labels or hand-added events.
    if (opts.inherit && this.store.needsLoadToCarry(owner, traceIdOf(sha256))) await this.resident(owner, traceIdOf(sha256));
    return snapshot(this.store.putAnalyzed(owner, bytes, fileName, sha256, analysis, opts));
  }

  async get(p: Principal, id: string): Promise<StoredTrace | null> {
    const e = await this.resident(this.owner(p), id);
    return e ? snapshot(e) : null;
  }

  async mutate<T>(p: Principal, id: string, fn: (current: StoredTrace) => MutateResult<T>): Promise<T | null> {
    const owner = this.owner(p);
    const e = await this.resident(owner, id);
    if (!e) return null;
    const { write, result } = fn(snapshot(e));
    if (write) {
      // The same store calls the service made before the seam: one write, labels and events together when both change.
      const done = write.added !== undefined ? this.store.setManual(owner, id, write.added, write.labels) : write.labels !== undefined ? this.store.setLabels(owner, id, write.labels) : true;
      // Nothing ran between the read above and this write, so the entry is still there.
      if (!done) throw new Error('trace store: the entry went away inside one synchronous write');
    }
    return result;
  }

  async setExpected(p: Principal, id: string, m: number | null): Promise<{ changed: boolean; entry: StoredTrace } | null> {
    const owner = this.owner(p);
    if (!(await this.resident(owner, id))) return null;
    const changed = this.store.setExpected(owner, id, m);
    if (changed === null) return null;
    const e = this.store.get(owner, id);
    if (!e) throw new Error('trace store: the entry went away inside one synchronous write');
    return { changed, entry: snapshot(e) };
  }

  async recordGrade(p: Principal, id: string, pass: boolean | null, basisRev: number): Promise<boolean> {
    const owner = this.owner(p);
    return pass === null ? this.store.clearGraded(owner, id, basisRev) : this.store.setGraded(owner, id, pass, basisRev);
  }

  async listRows(p: Principal, limit: number): Promise<TraceRow[]> {
    return this.store.listRows(this.owner(p), limit);
  }

  async delete(p: Principal, id: string): Promise<boolean> {
    return this.store.delete(this.owner(p), id);
  }

  async deleteAll(p: Principal): Promise<number> {
    return this.store.deleteAll(this.owner(p));
  }

  async heldBy(p: Principal): Promise<number> {
    return this.store.heldBy(this.owner(p));
  }

  async stats(): Promise<RepoStats> {
    return this.store.stats();
  }

  async close(): Promise<void> {
    this.store.close();
  }
}
