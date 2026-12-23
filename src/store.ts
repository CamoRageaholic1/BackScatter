/**
 * TTL + LRU store for analyzed traces, scoped per caller (API key id).
 *
 * - Trace id = first 16 hex chars of the file's sha256 (so the same file uploads to the same id).
 * - Raw bytes and parsed samples live in memory only, unless PERSIST_DIR is set; then the .sor bytes
 *   and a small metadata file are written under PERSIST_DIR/<owner>/ with 0600 permissions and are
 *   deleted when the entry expires or is deleted. Nothing else ever touches the disk.
 */
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { AnalyzedTrace, SorFile } from './contract.js';
import { cleanLabels, type Labels } from './trace/labels.js';
import { cleanFileName, cleanText } from './tools/sanitize.js';

export interface Analysis {
  trace: AnalyzedTrace;
  sor: SorFile;
}

/**
 * What a replace keeps from the entry it replaces (same owner, same bytes): called inside putAnalyzed with the
 * old entry and the new analysis, before anything is written. It may throw to refuse the replace; nothing has
 * been changed by then. The service layer decides what is still valid (src/tools/service.ts, carryOver).
 */
export type InheritFn = (prev: StoredTrace, analysis: Analysis) => { labels?: Labels; added?: ManualEventRecord[] };

export interface PutOptions {
  launchM?: number;
  inherit?: InheritFn;
}

export type AnalyzeFn = (bytes: Uint8Array, info: { fileName: string; sha256: string; id: string; launchM?: number }) => Analysis;
/** Analysis off the calling thread (the service's worker pool), for reloading a persisted trace. `owner` is the store owner. */
export type AnalyzeAsyncFn = (bytes: Uint8Array, info: { fileName: string; sha256: string; launchM?: number; owner: string }) => Promise<Analysis>;
/** The analysis errors that mean the persisted file itself cannot be analyzed: the trace then reads as absent, as before. */
const UNREADABLE_CODES = new Set(['unreadable_sor', 'analysis_failed']);

export interface StoredTrace {
  id: string;
  owner: string;
  fileName: string;
  sha256: string;
  size: number;
  launchM?: number;
  trace: AnalyzedTrace;
  sor: SorFile;
  bytes: Uint8Array;
  createdAt: number;
  lastAccess: number;
  expiresAt: number;
  /** What a person said events are (src/trace/labels.ts), by event id. `trace` stays the engine's reading. */
  labels?: Labels;
  /** Events a person added at a cursor (ids man-1, man-2, ...), measured from the samples. */
  added?: ManualEventRecord[];
  /** The last pass / fail answer for this trace (memory only; cleared when labels, hand-added events or the expected length change). */
  graded?: boolean;
  /**
   * The expected fiber length past the launch cable (m) a person last gave for this trace, through a REST route that takes
   * expected_length_m (ask, grade, the cable batch). Every verdict uses it when a request carries none. Never set by a tool.
   */
  expectedM?: number;
  /**
   * Which version of this entry this is (memory only, never persisted or returned): a new number, from one counter per
   * store, whenever the entry is stored or its labels, hand-added events or expected length change. A grade is recorded
   * only against the version it read (setGraded, clearGraded), so a change made while it was computed is not overwritten.
   * One counter per process is enough only because this store is one process; a database keeps a version per row,
   * bumped in each UPDATE and compared per row (src/trace-repo.ts).
   */
  rev: number;
  /**
   * Which stored trace this is, when the driver keeps it apart from createdAt (the database driver: set when an analysis is
   * stored, kept by every other change; the same bytes stored again after a delete get another). Unset in memory, where
   * createdAt alone says it (src/tools/service.ts, sameStoredTrace).
   */
  gen?: number;
}

/** A hand-added event as stored (and persisted): the measured values, never recomputed on reload. */
export interface ManualEventRecord {
  id: string;
  xM: number;
  type: 'reflective' | 'nonreflective';
  lossDb: number | null;
  reflDb: number | null;
  saturated: boolean;
  attBeforeDbPerKm: number | null;
  flags: string[];
}

/** The header fields of a GET /v1/traces row, cleaned. Persisted with the trace so a list never needs the analyzer. */
export interface RowHeader {
  wavelength_nm: number | null;
  cable_id: string | null;
  fiber_id: string | null;
  location_a: string | null;
  location_b: string | null;
  points: number | null;
  end_m: number | null;
  length_m: number | null;
}
export interface TraceRow extends RowHeader {
  id: string;
  file_name: string;
  graded: { pass: boolean } | null;
  /** The expected length past the launch cable (m) a person gave for this trace, null when none (optional addition). */
  expected_length_m: number | null;
  last_used_at: string;
  expires_at: string;
}

export function headerOf(e: StoredTrace): RowHeader {
  const m = e.trace.meta;
  const lc = e.trace.launch;
  const launchM = lc && lc.detected && lc.xM !== null ? lc.xM : 0;
  const endM = typeof e.trace.endM === 'number' ? e.trace.endM : null;
  return {
    wavelength_nm: m.wavelengthNm,
    cable_id: cleanText(m.cableId, 80),
    fiber_id: cleanText(m.fiberId, 80),
    location_a: cleanText(m.locationA, 120),
    location_b: cleanText(m.locationB, 120),
    points: m.n,
    end_m: endM,
    length_m: endM === null ? null : Math.max(0, endM - launchM),
  };
}

/** An expected length as stored: 1 to 400000 m past the launch cable (the routes' range), else undefined. */
export function cleanExpected(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 400000 ? v : undefined;
}

/** A stored header (persisted metadata, or a database row), cleaned as it is read. */
export function headerFromMeta(h: unknown): RowHeader {
  const o = h && typeof h === 'object' ? (h as Record<string, unknown>) : {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v: unknown, max: number) => (typeof v === 'string' ? cleanText(v, max) : null);
  return {
    wavelength_nm: num(o.wavelength_nm),
    cable_id: str(o.cable_id, 80),
    fiber_id: str(o.fiber_id, 80),
    location_a: str(o.location_a, 120),
    location_b: str(o.location_b, 120),
    points: num(o.points),
    end_m: num(o.end_m),
    length_m: num(o.length_m),
  };
}

export function cleanManual(x: unknown): ManualEventRecord[] {
  if (!Array.isArray(x)) return [];
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const out: ManualEventRecord[] = [];
  for (const r of x.slice(0, 200)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== 'string' || !/^man-\d{1,5}$/.test(o.id) || num(o.xM) === null) continue;
    out.push({
      id: o.id,
      xM: num(o.xM)!,
      type: o.type === 'reflective' ? 'reflective' : 'nonreflective',
      lossDb: num(o.lossDb),
      reflDb: num(o.reflDb),
      saturated: o.saturated === true,
      attBeforeDbPerKm: num(o.attBeforeDbPerKm),
      flags: Array.isArray(o.flags) ? o.flags.filter((f): f is string => typeof f === 'string' && /^[a-z0-9-]{1,40}$/.test(f)).slice(0, 8) : [],
    });
  }
  return out;
}

export interface StoreOptions {
  ttlMs: number;
  maxEntries: number;
  maxBytes: number;
  /** most traces one owner (API key) may hold; beyond it that owner's own oldest trace goes first */
  maxPerOwner?: number;
  persistDir?: string | null;
  analyze: AnalyzeFn;
  /**
   * With PERSIST_DIR: how a trace that is on disk and not in memory is analyzed again. Given, the reload runs through it (off
   * the calling thread) and only through `load()`: the synchronous get() never analyzes, so callers (MemoryTraceRepo) load
   * first. Without it, get() reloads in process with `analyze`, as it always did.
   */
  analyzeAsync?: AnalyzeAsyncFn | null;
  now?: () => number;
  sweepIntervalMs?: number;
}

/** Most metadata files listRows reads beyond the limit (expired or unreadable ones are skipped). */
const LIST_MARGIN = 8;
/** A metadata file larger than this is not ours; listRows skips it unread. */
const MAX_META_BYTES = 1024 * 1024;
const OWNER_RE = /^[a-z0-9_-]{1,40}$/;
/** The names the server itself gives: no key (`anon`), an API key (`keyIdOf`), a signed-in person (`idOf` in src/http/gate.ts). */
const MADE_OWNER_RE = /^(anon|k[a-f0-9]{10}|u[a-f0-9]{15})$/;
const TRACE_FILE_RE = /^[a-f0-9]{16}\.(sor|json)$/;

/** Is this folder surely one of ours: by its name, or by the trace files in it, where they can be seen? */
function isOwnerDir(dir: string, name: string): boolean {
  if (MADE_OWNER_RE.test(name)) return true;
  try {
    return readdirSync(join(dir, name)).some((f) => TRACE_FILE_RE.test(f));
  } catch {
    return false;
  }
}

/**
 * Can this process keep traces under `dir`? Makes it if it is missing, then writes there. Throws with who must own the folder,
 * so a wrong owner stops the start and is not found out by the first upload (a new Docker volume belongs to root). The folders of
 * the people who have traces already are checked too: an image before 2.3.1 made them as another user. What else lies there does
 * not stop the start: files and links are ignored, and a folder that may not be ours gets a warning. Nor does a full disk: the
 * service still reads, and makes room as traces expire.
 */
export function checkPersistDir(dir: string): void {
  let at = dir;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      rmdirSync(mkdtempSync(join(dir, '.write-check-')));
    } catch (err) {
      if (!['ENOSPC', 'EDQUOT'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
    for (const { name } of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && OWNER_RE.test(d.name))) {
      const sub = join(dir, name);
      try {
        accessSync(sub, constants.R_OK | constants.W_OK | constants.X_OK);
      } catch (err) {
        if (isOwnerDir(dir, name)) {
          at = sub;
          throw err;
        }
        const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
        console.warn(`trace store: PERSIST_DIR holds a folder the service cannot read and write, ${sub} (${code}). It does not look like one of the service's own, so it is left alone. If it holds traces, they are not found: see docs/docker.md, "Keep traces on disk"`);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    const uid = process.getuid?.();
    const who = uid === undefined ? 'the user the service runs as' : `user ${uid}, which the service runs as`;
    const fix =
      code === 'EROFS'
        ? 'It is on a read-only disk: mount a writable folder or volume there.'
        : code === 'ENOTDIR' || code === 'EEXIST'
          ? 'Something on this path is a file, not a folder.'
          : `The folder and everything in it must belong to ${who}; a new Docker volume belongs to root. How to change it: docs/docker.md, "Keep traces on disk".`;
    throw new Error(`PERSIST_DIR: the service cannot read and write ${at} (${code}). ${fix}`);
  }
}
const ID_RE = /^[a-f0-9]{16}$/;

/** A temporary file of an unfinished write: <id>.<sor|json>.<hex>.tmp (never ends in .sor or .json, so no listing sees it). */
const TMP_RE = /^[a-f0-9]{16}\.(sor|json)\.[a-f0-9]{16}\.tmp$/;
const TMP_MAX_AGE_MS = 10 * 60_000;
/** Most damaged metadata files named in the log (each once); the set also shrinks as those files go. */
const MAX_WARNED_META = 1000;

/** Write to a temporary name beside the target, flush it, set the mode, then rename it into place. */
function writeAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  let open = true;
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    let off = 0;
    while (off < buf.byteLength) off += writeSync(fd, buf, off, buf.byteLength - off);
    try {
      fchmodSync(fd, 0o600);
    } catch {
      /* best effort on filesystems without modes */
    }
    fsyncSync(fd);
    open = false;
    closeSync(fd);
    renameSync(tmp, path);
  } catch (err) {
    // Close only a descriptor that is still ours: a second close could hit an unrelated one.
    if (open) {
      try {
        closeSync(fd);
      } catch {
        /* nothing more to do */
      }
    }
    rmSync(tmp, { force: true });
    throw err;
  }
  try {
    const dfd = openSync(join(path, '..'), 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* a directory cannot be flushed on every platform; the rename above is already atomic */
  }
}

/**
 * Freeze every plain object and array under `v`, once each. Typed arrays and other array buffer views are left as they are:
 * the language cannot freeze one that has elements.
 */
export function deepFreeze(v: unknown): void {
  const todo: unknown[] = [v];
  const seen = new Set<object>();
  while (todo.length) {
    const x = todo.pop();
    if (!x || typeof x !== 'object' || seen.has(x) || ArrayBuffer.isView(x) || x instanceof ArrayBuffer) continue;
    seen.add(x);
    for (const k of Object.keys(x)) todo.push((x as Record<string, unknown>)[k]);
    Object.freeze(x);
  }
}

export function traceIdOf(sha256hex: string): string {
  return sha256hex.slice(0, 16);
}

export function isTraceId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export class TraceStore {
  private readonly map = new Map<string, StoredTrace>(); // insertion order = LRU order
  private readonly opts: Required<Omit<StoreOptions, 'persistDir' | 'maxPerOwner' | 'analyzeAsync'>> & { persistDir: string | null; maxPerOwner: number; analyzeAsync: AnalyzeAsyncFn | null };
  /** Reloads in flight (load), by owner:id: two reads of one evicted trace share one analysis. */
  private readonly loading = new Map<string, Promise<StoredTrace | null>>();
  private timer: NodeJS.Timeout | null = null;
  private bytesInUse = 0;
  /** The last entry version handed out (StoredTrace.rev). */
  private revs = 0;
  private readonly warnedMeta = new Set<string>();
  private warnedMetaFull = false;

  constructor(opts: StoreOptions) {
    this.opts = {
      now: () => Date.now(),
      sweepIntervalMs: 60_000,
      ...opts,
      persistDir: opts.persistDir ?? null,
      maxPerOwner: opts.maxPerOwner ?? Number.MAX_SAFE_INTEGER,
      analyzeAsync: opts.analyzeAsync ?? null,
    };
    if (this.opts.persistDir) {
      checkPersistDir(this.opts.persistDir);
    }
    if (this.opts.sweepIntervalMs > 0) {
      this.timer = setInterval(() => this.sweep(), this.opts.sweepIntervalMs);
      this.timer.unref();
    }
  }

  private key(owner: string, id: string): string {
    return owner + ':' + id;
  }

  private checkOwner(owner: string): void {
    if (!OWNER_RE.test(owner)) throw new Error('invalid store owner');
  }

  private sizeOf(e: StoredTrace): number {
    const samples = e.sor?.data?.samplesDb?.byteLength ?? 0;
    return e.bytes.byteLength + samples + 4096;
  }

  /** Analyze (synchronously, in process) and store bytes. The service uses putAnalyzed with the worker pool. */
  put(owner: string, bytes: Uint8Array, fileName: string, opts: PutOptions = {}): StoredTrace {
    this.checkOwner(owner);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const analysis = this.opts.analyze(bytes, { fileName, sha256, id: traceIdOf(sha256), launchM: opts.launchM });
    return this.putAnalyzed(owner, bytes, fileName, sha256, analysis, opts);
  }

  /** The same bytes (and launch) this owner already stored, with a fresh TTL; null if not stored. */
  reuse(owner: string, sha256: string, launchM: number | undefined): StoredTrace | null {
    const e = this.get(owner, traceIdOf(sha256));
    if (!e || e.sha256 !== sha256 || e.launchM !== launchM) return null;
    e.expiresAt = this.opts.now() + this.opts.ttlMs;
    if (this.opts.persistDir) this.persist(e);
    return e;
  }

  /**
   * Store an analysis computed elsewhere (the worker pool). Same file for the same owner replaces the old entry;
   * `opts.inherit` says which of its labels and hand-added events the new entry keeps (none, when it is not given).
   */
  putAnalyzed(owner: string, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts: PutOptions = {}): StoredTrace {
    this.checkOwner(owner);
    this.sweep();
    const id = traceIdOf(sha256);
    // A copy with the id: the analysis handed in is not written to (it is frozen once stored, see insert).
    const trace: AnalyzedTrace = { ...analysis.trace, id, sha256 };
    const sor = analysis.sor;
    const now = this.opts.now();
    const entry: StoredTrace = {
      id,
      owner,
      fileName,
      sha256,
      size: bytes.byteLength,
      launchM: opts.launchM,
      trace,
      sor,
      bytes: new Uint8Array(bytes),
      createdAt: now,
      lastAccess: now,
      expiresAt: now + this.opts.ttlMs,
      rev: ++this.revs,
    };
    const prev = this.previousEntry(owner, id, !!opts.inherit);
    // The same file stored again keeps the expected length a person gave for it.
    if (prev && prev.sha256 === sha256 && prev.expectedM !== undefined) entry.expectedM = prev.expectedM;
    if (prev && opts.inherit && prev.sha256 === sha256 && ((prev.labels && Object.keys(prev.labels).length) || prev.added?.length)) {
      const keep = opts.inherit(prev, { trace, sor });
      if (keep.labels && Object.keys(keep.labels).length) entry.labels = { ...keep.labels };
      if (keep.added?.length) entry.added = keep.added.map((r) => ({ ...r, flags: [...r.flags] }));
    }
    this.insert(entry);
    if (this.opts.persistDir) {
      // a new upload always writes its bytes; the other changes below rewrite only the metadata when the file is in place
      this.persist(entry, { bytes: 'always' });
      this.enforceDiskCap(owner, id);
    }
    return entry;
  }

  /**
   * The entry this one replaces, when there is something to carry over from it. A copy held in memory is used as is. A copy
   * held only on disk is loaded (which re-analyzes it) only when its metadata says it has labels or hand-added events and the
   * caller wants them; otherwise the lookup stops at reading the metadata. Damaged or incomplete files are said so in the log
   * (owner and id only), because what they held cannot be carried over.
   */
  private previousEntry(owner: string, id: string, wantsCarry: boolean): StoredTrace | null {
    if (this.map.has(this.key(owner, id))) return this.get(owner, id);
    if (!this.opts.persistDir) return null;
    // With analyzeAsync a copy on disk only is read back by load() first (needsLoadToCarry); get() below does not analyze.
    const metaPath = this.filePath(owner, id, 'json');
    if (!existsSync(metaPath)) return null;
    let meta: any = null;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch {
      /* damaged: handled below */
    }
    if (!meta || typeof meta !== 'object' || typeof meta.expiresAt !== 'number' || !Number.isFinite(meta.expiresAt)) {
      console.warn(`trace store: replacing unreadable metadata for ${owner}/${id}; any labels or hand-added events in it are lost`);
      return null;
    }
    if (!existsSync(this.filePath(owner, id, 'sor'))) {
      console.warn(`trace store: the metadata for ${owner}/${id} has no trace file beside it; replacing it, any labels or hand-added events in it are lost`);
      return null;
    }
    if (!wantsCarry || meta.expiresAt <= this.opts.now()) return null;
    if (!Object.keys(cleanLabels(meta.labels)).length && !cleanManual(meta.added).length) return null;
    return this.get(owner, id);
  }

  /**
   * True when putAnalyzed of these bytes with `inherit` would read this owner's copy on disk back to carry its labels or
   * hand-added events: it is not in memory, and its metadata (still valid, beside its .sor) has some. The caller then
   * load()s it first, so the reload runs off the calling thread. Reads the metadata only.
   */
  needsLoadToCarry(owner: string, id: string): boolean {
    if (!OWNER_RE.test(owner) || !isTraceId(id) || this.map.has(this.key(owner, id)) || !this.opts.persistDir) return false;
    try {
      const meta = JSON.parse(readFileSync(this.filePath(owner, id, 'json'), 'utf8'));
      if (!meta || typeof meta !== 'object' || typeof meta.expiresAt !== 'number' || meta.expiresAt <= this.opts.now()) return false;
      if (!existsSync(this.filePath(owner, id, 'sor'))) return false;
      return Object.keys(cleanLabels(meta.labels)).length > 0 || cleanManual(meta.added).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * The entry, read back from PERSIST_DIR when it is on disk and not in memory, analyzed with analyzeAsync (off the calling
   * thread) when the store has it, else in process. Concurrent loads of one trace share one analysis. A trace deleted or
   * replaced while it was being analyzed is not brought back. A file that cannot be analyzed reads as absent (null), as a
   * synchronous reload always did; a refusal from the pool (busy, a key's cap, the timeout) is thrown to the caller.
   */
  async load(owner: string, id: string): Promise<StoredTrace | null> {
    const hit = this.get(owner, id);
    if (hit || !this.opts.persistDir || !this.opts.analyzeAsync) return hit;
    const k = this.key(owner, id);
    const running = this.loading.get(k);
    if (running) return running;
    const p = this.reload(owner, id).finally(() => this.loading.delete(k));
    this.loading.set(k, p);
    return p;
  }

  /**
   * After an await: the entry `e` (from load) as the store holds it now, back in memory if the store let it go meanwhile (an
   * eviction under the memory caps keeps the files). Null when it was deleted or has expired since. Synchronous, so the
   * caller's next store call in the same turn finds it.
   */
  hold(e: StoredTrace): StoredTrace | null {
    const k = this.key(e.owner, e.id);
    const cur = this.map.get(k);
    if (cur) return this.get(e.owner, e.id);
    // Not in memory: in a memory-only store it is gone; on disk it is there while both its files are (a delete removes them).
    if (!this.opts.persistDir || e.expiresAt <= this.opts.now()) return null;
    if (!(existsSync(this.filePath(e.owner, e.id, 'sor')) && existsSync(this.filePath(e.owner, e.id, 'json')))) return null;
    this.insert(e);
    return this.get(e.owner, e.id);
  }

  private insert(entry: StoredTrace): void {
    // The analysis is read-only once stored: every reader shares it (TraceRepo snapshots copy only labels and hand-added
    // events), so a write through any of them would change the stored trace for everyone. Frozen here, the one place an
    // entry comes in; a write then throws. The typed arrays (the file's bytes, the samples) cannot be frozen and stay
    // read-only by rule.
    deepFreeze(entry.trace);
    deepFreeze(entry.sor);
    const k = this.key(entry.owner, entry.id);
    const old = this.map.get(k);
    if (old) {
      this.bytesInUse -= this.sizeOf(old);
      this.map.delete(k);
    }
    this.map.set(k, entry);
    this.bytesInUse += this.sizeOf(entry);
    this.evict(entry.owner, k);
  }

  private evict(owner?: string, keepKey?: string): void {
    // Per-owner quota first: a key that uploads a lot pushes out its own oldest traces, not other keys'.
    if (owner) {
      const mine = [...this.map.entries()].filter(([, e]) => e.owner === owner);
      for (let i = 0; i < mine.length - this.opts.maxPerOwner; i++) {
        const [k, e] = mine[i];
        this.map.delete(k);
        this.bytesInUse -= this.sizeOf(e);
        // The per-owner cap also removes the persisted copy, so an owner never has more than the cap on disk.
        this.removeFiles(e.owner, e.id);
      }
    }
    // Global caps. Over the count cap (TRACE_MAX) the owner holding the most traces gives up their oldest; over the byte
    // cap (TRACE_MAX_MB) the owner holding the most bytes does. So a busy owner pushes out their own traces before anyone
    // else's. Ties go to the owner whose oldest trace is the oldest overall. The map's order is the LRU order, so an
    // owner's first entry is their least recently used. The entry just stored (keepKey) is never the one that goes.
    let nHeld: Map<string, number> | null = null;
    let bHeld: Map<string, number> | null = null;
    while (this.map.size > this.opts.maxEntries || (this.bytesInUse > this.opts.maxBytes && this.map.size > 1)) {
      if (!nHeld || !bHeld) {
        nHeld = new Map();
        bHeld = new Map();
        for (const e of this.map.values()) {
          nHeld.set(e.owner, (nHeld.get(e.owner) ?? 0) + 1);
          bHeld.set(e.owner, (bHeld.get(e.owner) ?? 0) + this.sizeOf(e));
        }
      }
      const metric = this.map.size > this.opts.maxEntries ? nHeld : bHeld;
      let victimKey: string | undefined;
      let most = -1;
      const seen = new Set<string>();
      for (const [k, e] of this.map) {
        if (seen.has(e.owner)) continue;
        seen.add(e.owner);
        if (k === keepKey) continue;
        const n = metric.get(e.owner) ?? 0;
        if (n > most) {
          most = n;
          victimKey = k;
        }
      }
      if (!victimKey) break;
      const e = this.map.get(victimKey)!;
      this.map.delete(victimKey);
      this.bytesInUse -= this.sizeOf(e);
      nHeld.set(e.owner, (nHeld.get(e.owner) ?? 1) - 1);
      bHeld.set(e.owner, (bHeld.get(e.owner) ?? 0) - this.sizeOf(e));
      // Eviction under the global caps drops the memory copy only; a persisted copy stays until its TTL.
    }
  }

  get(owner: string, id: string): StoredTrace | null {
    if (!OWNER_RE.test(owner) || !isTraceId(id)) return null;
    const k = this.key(owner, id);
    const now = this.opts.now();
    let e = this.map.get(k) ?? null;
    if (e && e.expiresAt <= now) {
      this.remove(owner, id);
      e = null;
    }
    // With analyzeAsync the reload is load()'s alone: nothing here analyzes on the calling thread.
    if (!e && this.opts.persistDir && !this.opts.analyzeAsync) e = this.loadPersisted(owner, id);
    if (!e) return null;
    e.lastAccess = now;
    // refresh LRU position
    this.map.delete(k);
    this.map.set(k, e);
    return e;
  }

  /** Replace this trace's labels (validated by the caller). False when the trace is gone. */
  setLabels(owner: string, id: string, labels: Labels): boolean {
    const e = this.get(owner, id);
    if (!e) return false;
    if (Object.keys(labels).length) e.labels = { ...labels };
    else delete e.labels;
    delete e.graded;
    e.rev = ++this.revs;
    if (this.opts.persistDir) this.persist(e);
    return true;
  }

  /**
   * Remember the last pass / fail answer for a trace, so a reloaded page can show it. With `ifRev`, only when the entry is
   * still that version (StoredTrace.rev): a grade computed before a label, event or length change is not recorded.
   * False when the trace is gone or changed.
   */
  setGraded(owner: string, id: string, pass: boolean, ifRev?: number): boolean {
    const e = this.get(owner, id);
    if (!e || (ifRev !== undefined && e.rev !== ifRev)) return false;
    e.graded = pass;
    return true;
  }

  /**
   * Keep (a number, meters past the launch cable) or forget (null) the expected length a person gave for this trace. A change
   * clears the recorded pass / fail, which was computed with the old length. Returns whether it changed; null when the trace is gone.
   */
  setExpected(owner: string, id: string, m: number | null): boolean | null {
    const e = this.get(owner, id);
    if (!e) return null;
    const next = m === null ? undefined : cleanExpected(m);
    if (m !== null && next === undefined) throw new Error('invalid expected length');
    if (next === e.expectedM) return false;
    if (next === undefined) delete e.expectedM;
    else e.expectedM = next;
    delete e.graded;
    e.rev = ++this.revs;
    if (this.opts.persistDir) this.persist(e);
    return true;
  }

  /** Forget the last pass / fail answer (a newer grade gave none). `ifRev` as for setGraded. False when the trace is gone or changed. */
  clearGraded(owner: string, id: string, ifRev?: number): boolean {
    const e = this.get(owner, id);
    if (!e || (ifRev !== undefined && e.rev !== ifRev)) return false;
    delete e.graded;
    return true;
  }

  /** This owner's traces that are held now (expired ones left out), oldest upload first. Does not touch the LRU order. */
  list(owner: string): StoredTrace[] {
    if (!OWNER_RE.test(owner)) return [];
    const now = this.opts.now();
    const mine: StoredTrace[] = [];
    for (const e of this.map.values()) if (e.owner === owner && e.expiresAt > now) mine.push(e);
    return mine.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * This owner's list rows: the traces held now plus persisted ones not in memory (after a restart or an LRU
   * eviction). Persisted rows come from the metadata file alone (header fields written at persist time); nothing is
   * loaded or analyzed. Only this owner's directory is read. Oldest first, newest `limit` kept, expired skipped.
   */
  listRows(owner: string, limit: number = this.opts.maxPerOwner): TraceRow[] {
    if (!OWNER_RE.test(owner)) return [];
    const rows: Array<{ createdAt: number; tie: number; row: TraceRow }> = [];
    const have = new Set<string>();
    for (const e of this.list(owner)) {
      have.add(e.id);
      rows.push({
        createdAt: e.createdAt,
        tie: e.createdAt,
        row: {
          id: e.id,
          file_name: cleanFileName(e.trace.fileName),
          ...headerOf(e),
          graded: typeof e.graded === 'boolean' ? { pass: e.graded } : null,
          expected_length_m: e.expectedM ?? null,
          last_used_at: new Date(e.lastAccess).toISOString(),
          expires_at: new Date(e.expiresAt).toISOString(),
        },
      });
    }
    if (this.opts.persistDir) {
      const now = this.opts.now();
      const dir = join(this.opts.persistDir, owner);
      let files: string[] = [];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        files = [];
      }
      // Newest files first by mtime; read no more than limit plus a small margin (for expired or unreadable
      // files), never the whole directory.
      const cands = files
        .filter((f) => {
          const id = f.slice(0, -5);
          return isTraceId(id) && !have.has(id);
        })
        .map((f) => {
          try {
            const st = statSync(join(dir, f));
            return { f, mtime: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        })
        .filter((c): c is { f: string; mtime: number; size: number } => c !== null && c.size <= MAX_META_BYTES)
        .sort((a, b) => b.mtime - a.mtime || (a.f < b.f ? 1 : -1))
        .slice(0, Math.max(0, limit) + LIST_MARGIN);
      for (const { f, mtime } of cands) {
        const id = f.slice(0, -5);
        try {
          const meta = this.readMeta(join(dir, f));
          if (typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) continue;
          const createdAt = typeof meta.createdAt === 'number' ? meta.createdAt : 0;
          rows.push({
            createdAt,
            tie: mtime,
            row: {
              id,
              file_name: cleanFileName(typeof meta.fileName === 'string' ? meta.fileName : 'upload.sor'),
              ...headerFromMeta(meta.header),
              graded: null,
              expected_length_m: cleanExpected(meta.expectedM) ?? null,
              last_used_at: new Date(createdAt || now).toISOString(),
              expires_at: new Date(meta.expiresAt).toISOString(),
            },
          });
        } catch {
          /* unreadable metadata: skip */
        }
      }
    }
    // Oldest first. createdAt is in milliseconds, so two uploads can share one; those go by when their file was last written
    // (the order the newest files were chosen in above), then by id, so the list never changes order between two calls.
    return rows
      .sort((a, b) => a.createdAt - b.createdAt || a.tie - b.tie || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
      .slice(-limit)
      .map((r) => r.row);
  }

  /** One persisted metadata file, parsed (a method so tests can count reads). */
  private readMeta(path: string): any {
    return JSON.parse(readFileSync(path, 'utf8'));
  }

  /** Replace this trace's hand-added events (and optionally its labels in the same write). */
  setManual(owner: string, id: string, added: ManualEventRecord[], labels?: Labels): boolean {
    const e = this.get(owner, id);
    if (!e) return false;
    if (added.length) e.added = added.map((r) => ({ ...r, flags: [...r.flags] }));
    else delete e.added;
    if (labels) {
      if (Object.keys(labels).length) e.labels = { ...labels };
      else delete e.labels;
    }
    delete e.graded;
    e.rev = ++this.revs;
    if (this.opts.persistDir) this.persist(e);
    return true;
  }

  delete(owner: string, id: string): boolean {
    if (!OWNER_RE.test(owner) || !isTraceId(id)) return false;
    const had = this.map.has(this.key(owner, id)) || (!!this.opts.persistDir && existsSync(this.filePath(owner, id, 'sor')));
    this.remove(owner, id);
    return had;
  }

  /**
   * Delete every trace of this owner, in memory and in PERSIST_DIR, expired or not (DELETE /v1/me/traces). Only this
   * owner's entries and folder are touched. Returns how many traces there were.
   */
  deleteAll(owner: string): number {
    if (!OWNER_RE.test(owner)) return 0;
    const ids = new Set<string>();
    for (const e of this.map.values()) if (e.owner === owner) ids.add(e.id);
    if (this.opts.persistDir) {
      try {
        for (const f of readdirSync(join(this.opts.persistDir, owner))) {
          const m = /^([a-f0-9]{16})\.(sor|json)$/.exec(f);
          if (m) ids.add(m[1]);
        }
      } catch {
        /* no folder: nothing on disk */
      }
    }
    for (const id of ids) this.remove(owner, id);
    return ids.size;
  }

  private remove(owner: string, id: string): void {
    const k = this.key(owner, id);
    const e = this.map.get(k);
    if (e) {
      this.bytesInUse -= this.sizeOf(e);
      this.map.delete(k);
    }
    this.warnedMeta.delete(k);
    this.removeFiles(owner, id);
  }

  private removeFiles(owner: string, id: string): void {
    if (!this.opts.persistDir) return;
    for (const ext of ['sor', 'json'] as const) {
      try {
        rmSync(this.filePath(owner, id, ext), { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /** Keep at most the per-owner cap of persisted traces for this owner: the oldest files (by mtime) go first. */
  private enforceDiskCap(owner: string, keepId: string): void {
    const cap = this.opts.maxPerOwner;
    if (!this.opts.persistDir || cap >= Number.MAX_SAFE_INTEGER) return;
    const dir = join(this.opts.persistDir, owner);
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.json') && isTraceId(f.slice(0, -5)));
    } catch {
      return;
    }
    if (files.length <= cap) return;
    const aged = files.map((f) => {
      let mtime = 0;
      try {
        mtime = statSync(join(dir, f)).mtimeMs;
      } catch {
        /* gone */
      }
      return { id: f.slice(0, -5), mtime };
    });
    aged.sort((a, b) => a.mtime - b.mtime || (a.id < b.id ? -1 : 1));
    let excess = aged.length - cap;
    for (const a of aged) {
      if (excess <= 0) break;
      if (a.id === keepId) continue;
      this.remove(owner, a.id);
      excess--;
    }
  }

  /** How many traces this owner holds now (expired ones are not counted). */
  heldBy(owner: string): number {
    const now = this.opts.now();
    let n = 0;
    for (const e of this.map.values()) if (e.owner === owner && e.expiresAt > now) n++;
    return n;
  }

  stats(): { entries: number; bytes: number; persist: boolean; ttlMs: number } {
    return { entries: this.map.size, bytes: this.bytesInUse, persist: !!this.opts.persistDir, ttlMs: this.opts.ttlMs };
  }

  /** Drop expired entries from memory and disk. */
  sweep(): void {
    const now = this.opts.now();
    for (const e of [...this.map.values()]) if (e.expiresAt <= now) this.remove(e.owner, e.id);
    if (!this.opts.persistDir) return;
    let owners: string[] = [];
    try {
      owners = readdirSync(this.opts.persistDir).filter((d) => OWNER_RE.test(d));
    } catch {
      return;
    }
    for (const owner of owners) {
      const dir = join(this.opts.persistDir, owner);
      let files: string[] = [];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        const id = f.slice(0, -5);
        if (!isTraceId(id)) continue;
        const metaPath = join(dir, f);
        let expiresAt: unknown;
        try {
          expiresAt = JSON.parse(readFileSync(metaPath, 'utf8'))?.expiresAt;
        } catch {
          this.unreadableMeta(owner, id, metaPath);
          continue;
        }
        if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) this.unreadableMeta(owner, id, metaPath);
        else if (expiresAt <= now) this.remove(owner, id);
      }
      // A write that never finished leaves a temporary file behind; a crash between the two renames of a new trace leaves a
      // .sor without its .json (nothing lists, counts or expires it); a .json without its .sor is a cut-short delete. Remove them once they are clearly dead.
      let all: string[] = [];
      try {
        all = readdirSync(dir);
      } catch {
        continue;
      }
      const names = new Set(all);
      for (const f of all) {
        const orphanSor = f.endsWith('.sor') && isTraceId(f.slice(0, -4)) && !names.has(`${f.slice(0, -4)}.json`);
        // The reverse: removeFiles takes the .sor first, so a .json left without one is a delete that was cut short.
        const orphanJson = f.endsWith('.json') && isTraceId(f.slice(0, -5)) && !names.has(`${f.slice(0, -5)}.sor`);
        if (!orphanSor && !orphanJson && !TMP_RE.test(f)) continue;
        try {
          if (statSync(join(dir, f)).mtimeMs + TMP_MAX_AGE_MS <= now) rmSync(join(dir, f), { force: true });
        } catch {
          /* gone */
        }
      }
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ───────────────────────── persistence (opt-in) ─────────────────────────

  private filePath(owner: string, id: string, ext: 'sor' | 'json'): string {
    return join(this.opts.persistDir!, owner, `${id}.${ext}`);
  }

  /**
   * Write the .sor bytes and the metadata file. Each goes to a temporary name in the same directory, is flushed to disk,
   * then renamed over the final path (a rename in one directory is atomic), so a crash leaves the old file or the new
   * one, never half of either. Files are 0600, as before.
   * The .sor is written for a new upload (`bytes: 'always'`), and otherwise only when it is missing or not the size of the
   * entry's bytes: a label, an event, an expected length or a fresh expiry rewrites the small metadata file alone, not a
   * file of up to MAX_UPLOAD_MB on the event loop. (Its content was checked against the sha256 when it was read back.)
   */
  private persist(e: StoredTrace, opts: { bytes?: 'always' } = {}): void {
    const dir = join(this.opts.persistDir!, e.owner);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sorPath = this.filePath(e.owner, e.id, 'sor');
    let inPlace = false;
    if (opts.bytes !== 'always') {
      try {
        inPlace = statSync(sorPath).size === e.bytes.byteLength;
      } catch {
        inPlace = false;
      }
    }
    if (!inPlace) writeAtomic(sorPath, e.bytes);
    writeAtomic(
      this.filePath(e.owner, e.id, 'json'),
      JSON.stringify({ id: e.id, sha256: e.sha256, fileName: e.fileName, size: e.size, launchM: e.launchM ?? null, createdAt: e.createdAt, expiresAt: e.expiresAt, header: headerOf(e), ...(e.labels ? { labels: e.labels } : {}), ...(e.added ? { added: e.added } : {}), ...(e.expectedM !== undefined ? { expectedM: e.expectedM } : {}) }),
    );
  }

  /**
   * A metadata file that cannot be read (truncated, not JSON, no expiry): the trace is left alone and a warning is
   * logged once per file. It is not "expired": deleting it would delete the trace's labels and hand-added events on
   * a guess. It still goes at its natural deadline, one TTL after it was last written (a trace's expiry is set when
   * it is written, so that is when it would have expired), so a damaged file cannot sit on the disk for ever.
   */
  private unreadableMeta(owner: string, id: string, metaPath: string): void {
    let stale = false;
    try {
      stale = statSync(metaPath).mtimeMs + this.opts.ttlMs <= this.opts.now();
    } catch {
      return;
    }
    if (stale) {
      this.remove(owner, id);
      return;
    }
    const k = this.key(owner, id);
    if (this.warnedMeta.has(k)) return;
    if (this.warnedMeta.size >= MAX_WARNED_META) {
      // Past the bound the files are not named one by one (that would repeat on every sweep); say so once.
      if (!this.warnedMetaFull) {
        this.warnedMetaFull = true;
        console.warn(`trace store: more than ${MAX_WARNED_META} metadata files are unreadable; further ones are not listed`);
      }
      return;
    }
    this.warnedMeta.add(k);
    // Owner and id only: never the parser's message (it can quote the file) or the file's text.
    console.warn(`trace store: metadata for ${owner}/${id} is unreadable; leaving the trace in place (it is removed one TTL after it was last written)`);
  }

  private loadPersisted(owner: string, id: string): StoredTrace | null {
    try {
      const f = this.readPersisted(owner, id);
      if (!f) return null;
      const analysis = this.opts.analyze(f.bytes, { fileName: f.fileName, sha256: f.sha256, id, launchM: f.launchM });
      const e = this.entryFromDisk(owner, id, f, analysis);
      this.insert(e);
      return e;
    } catch {
      return null;
    }
  }

  /** load() for a trace on disk and not in memory: the files read here, the analysis in analyzeAsync, the entry stored after. */
  private async reload(owner: string, id: string): Promise<StoredTrace | null> {
    let f: PersistedFile | null;
    try {
      f = this.readPersisted(owner, id);
    } catch {
      return null;
    }
    if (!f) return null;
    let analysis: Analysis;
    try {
      analysis = await this.opts.analyzeAsync!(f.bytes, { fileName: f.fileName, sha256: f.sha256, launchM: f.launchM, owner });
    } catch (err) {
      if (UNREADABLE_CODES.has(String((err as { code?: unknown })?.code))) return null;
      throw err;
    }
    // Meanwhile the trace may have been stored again (that copy wins), deleted, or replaced on disk by other bytes.
    if (this.map.has(this.key(owner, id))) return this.get(owner, id);
    try {
      const meta = JSON.parse(readFileSync(this.filePath(owner, id, 'json'), 'utf8'));
      if (!meta || meta.sha256 !== f.sha256 || !existsSync(this.filePath(owner, id, 'sor'))) return null;
      f = { ...f, meta };
    } catch {
      return null;
    }
    try {
      const e = this.entryFromDisk(owner, id, f, analysis);
      if (e.expiresAt <= this.opts.now()) return null;
      this.insert(e);
      return this.get(owner, id);
    } catch {
      return null;
    }
  }

  /** A persisted trace's files, checked (expiry, size, sha256), or null when there is nothing valid to load. */
  private readPersisted(owner: string, id: string): PersistedFile | null {
    const sorPath = this.filePath(owner, id, 'sor');
    const metaPath = this.filePath(owner, id, 'json');
    if (!existsSync(sorPath) || !existsSync(metaPath)) return null;
    let meta: any;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch {
      this.unreadableMeta(owner, id, metaPath);
      return null;
    }
    const now = this.opts.now();
    if (!meta || typeof meta !== 'object' || typeof meta.expiresAt !== 'number' || !Number.isFinite(meta.expiresAt)) {
      this.unreadableMeta(owner, id, metaPath);
      return null;
    }
    if (meta.expiresAt <= now) {
      this.remove(owner, id);
      return null;
    }
    if (statSync(sorPath).size > 512 * 1024 * 1024) return null;
    const bytes = new Uint8Array(readFileSync(sorPath));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== meta.sha256 || traceIdOf(sha256) !== id) {
      this.remove(owner, id);
      return null;
    }
    const fileName = typeof meta.fileName === 'string' ? meta.fileName : 'upload.sor';
    const launchM = typeof meta.launchM === 'number' ? meta.launchM : undefined;
    return { bytes, sha256, fileName, launchM, meta };
  }

  /** The entry for a persisted trace and its analysis: the metadata's labels, hand-added events and expected length kept. */
  private entryFromDisk(owner: string, id: string, f: PersistedFile, analysis: Analysis): StoredTrace {
    const { bytes, sha256, fileName, launchM, meta } = f;
    const now = this.opts.now();
    const { sor } = analysis;
    // A copy with the id (an analysis from the pool is the worker's copy; one from analyze may be shared): never written to.
    const trace: AnalyzedTrace = { ...analysis.trace, id, sha256 };
    const e: StoredTrace = {
      id,
      owner,
      fileName,
      sha256,
      size: bytes.byteLength,
      launchM,
      trace,
      sor,
      bytes,
      createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : now,
      lastAccess: now,
      expiresAt: meta.expiresAt,
      rev: ++this.revs,
    };
    const labels = cleanLabels(meta.labels);
    if (Object.keys(labels).length) e.labels = labels;
    const added = cleanManual(meta.added);
    if (added.length) e.added = added;
    const expectedM = cleanExpected(meta.expectedM);
    if (expectedM !== undefined) e.expectedM = expectedM;
    return e;
  }
}

/** A persisted trace's files as read and checked (readPersisted). */
interface PersistedFile {
  bytes: Uint8Array;
  sha256: string;
  fileName: string;
  launchM: number | undefined;
  meta: Record<string, unknown> & { expiresAt: number; createdAt?: unknown; labels?: unknown; added?: unknown; expectedM?: unknown };
}
