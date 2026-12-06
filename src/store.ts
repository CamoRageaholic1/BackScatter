/**
 * TTL + LRU store for analyzed traces, scoped per caller (API key id).
 *
 * - Trace id = first 16 hex chars of the file's sha256 (so the same file uploads to the same id).
 * - Raw bytes and parsed samples live in memory only, unless PERSIST_DIR is set; then the .sor bytes
 *   and a small metadata file are written under PERSIST_DIR/<owner>/ with 0600 permissions and are
 *   deleted when the entry expires or is deleted. Nothing else ever touches the disk.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { AnalyzedTrace, SorFile } from './contract.js';
import { cleanLabels, type Labels } from './trace/labels.js';
import { cleanFileName, cleanText } from './tools/sanitize.js';

export interface Analysis {
  trace: AnalyzedTrace;
  sor: SorFile;
}

export type AnalyzeFn = (bytes: Uint8Array, info: { fileName: string; sha256: string; id: string; launchM?: number }) => Analysis;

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
  /** The last pass / fail answer for this trace (memory only; cleared when labels or hand-added events change). */
  graded?: boolean;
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

function headerFromMeta(h: unknown): RowHeader {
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
  now?: () => number;
  sweepIntervalMs?: number;
}

/** Most metadata files listRows reads beyond the limit (expired or unreadable ones are skipped). */
const LIST_MARGIN = 8;
/** A metadata file larger than this is not ours; listRows skips it unread. */
const MAX_META_BYTES = 1024 * 1024;
const OWNER_RE = /^[a-z0-9_-]{1,40}$/;
const ID_RE = /^[a-f0-9]{16}$/;

export function traceIdOf(sha256hex: string): string {
  return sha256hex.slice(0, 16);
}

export function isTraceId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export class TraceStore {
  private readonly map = new Map<string, StoredTrace>(); // insertion order = LRU order
  private readonly opts: Required<Omit<StoreOptions, 'persistDir' | 'maxPerOwner'>> & { persistDir: string | null; maxPerOwner: number };
  private timer: NodeJS.Timeout | null = null;
  private bytesInUse = 0;

  constructor(opts: StoreOptions) {
    this.opts = {
      now: () => Date.now(),
      sweepIntervalMs: 60_000,
      ...opts,
      persistDir: opts.persistDir ?? null,
      maxPerOwner: opts.maxPerOwner ?? Number.MAX_SAFE_INTEGER,
    };
    if (this.opts.persistDir) {
      mkdirSync(this.opts.persistDir, { recursive: true, mode: 0o700 });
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
  put(owner: string, bytes: Uint8Array, fileName: string, opts: { launchM?: number } = {}): StoredTrace {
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

  /** Store an analysis computed elsewhere (the worker pool). Same file for the same owner replaces the old entry. */
  putAnalyzed(owner: string, bytes: Uint8Array, fileName: string, sha256: string, analysis: Analysis, opts: { launchM?: number } = {}): StoredTrace {
    this.checkOwner(owner);
    this.sweep();
    const id = traceIdOf(sha256);
    const { trace, sor } = analysis;
    trace.id = id;
    trace.sha256 = sha256;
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
    };
    this.insert(entry);
    if (this.opts.persistDir) {
      this.persist(entry);
      this.enforceDiskCap(owner, id);
    }
    return entry;
  }

  private insert(entry: StoredTrace): void {
    const k = this.key(entry.owner, entry.id);
    const old = this.map.get(k);
    if (old) {
      this.bytesInUse -= this.sizeOf(old);
      this.map.delete(k);
    }
    this.map.set(k, entry);
    this.bytesInUse += this.sizeOf(entry);
    this.evict(entry.owner);
  }

  private evict(owner?: string): void {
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
    while (this.map.size > this.opts.maxEntries || (this.bytesInUse > this.opts.maxBytes && this.map.size > 1)) {
      const oldestKey = this.map.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const e = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.bytesInUse -= this.sizeOf(e);
      // LRU eviction drops the memory copy only; a persisted copy stays until its TTL.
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
    if (!e && this.opts.persistDir) e = this.loadPersisted(owner, id);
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
    if (this.opts.persistDir) this.persist(e);
    return true;
  }

  /** Remember the last pass / fail answer for a trace, so a reloaded page can show it. False when the trace is gone. */
  setGraded(owner: string, id: string, pass: boolean): boolean {
    const e = this.get(owner, id);
    if (!e) return false;
    e.graded = pass;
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
    const rows: Array<{ createdAt: number; row: TraceRow }> = [];
    const have = new Set<string>();
    for (const e of this.list(owner)) {
      have.add(e.id);
      rows.push({
        createdAt: e.createdAt,
        row: {
          id: e.id,
          file_name: cleanFileName(e.trace.fileName),
          ...headerOf(e),
          graded: typeof e.graded === 'boolean' ? { pass: e.graded } : null,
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
      // Oldest first: the sort below is stable, so uploads that share a createdAt millisecond stay in mtime order.
      for (const { f } of cands.reverse()) {
        const id = f.slice(0, -5);
        try {
          const meta = this.readMeta(join(dir, f));
          if (typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) continue;
          const createdAt = typeof meta.createdAt === 'number' ? meta.createdAt : 0;
          rows.push({
            createdAt,
            row: {
              id,
              file_name: cleanFileName(typeof meta.fileName === 'string' ? meta.fileName : 'upload.sor'),
              ...headerFromMeta(meta.header),
              graded: null,
              last_used_at: new Date(createdAt || now).toISOString(),
              expires_at: new Date(meta.expiresAt).toISOString(),
            },
          });
        } catch {
          /* unreadable metadata: skip */
        }
      }
    }
    return rows.sort((a, b) => a.createdAt - b.createdAt).slice(-limit).map((r) => r.row);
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
    if (this.opts.persistDir) this.persist(e);
    return true;
  }

  delete(owner: string, id: string): boolean {
    if (!OWNER_RE.test(owner) || !isTraceId(id)) return false;
    const had = this.map.has(this.key(owner, id)) || (!!this.opts.persistDir && existsSync(this.filePath(owner, id, 'sor')));
    this.remove(owner, id);
    return had;
  }

  private remove(owner: string, id: string): void {
    const k = this.key(owner, id);
    const e = this.map.get(k);
    if (e) {
      this.bytesInUse -= this.sizeOf(e);
      this.map.delete(k);
    }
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
        try {
          const meta = JSON.parse(readFileSync(join(dir, f), 'utf8'));
          if (!(typeof meta.expiresAt === 'number') || meta.expiresAt <= now) this.remove(owner, id);
        } catch {
          this.remove(owner, id);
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

  private persist(e: StoredTrace): void {
    const dir = join(this.opts.persistDir!, e.owner);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sorPath = this.filePath(e.owner, e.id, 'sor');
    const metaPath = this.filePath(e.owner, e.id, 'json');
    writeFileSync(sorPath, e.bytes, { mode: 0o600 });
    writeFileSync(
      metaPath,
      JSON.stringify({ id: e.id, sha256: e.sha256, fileName: e.fileName, size: e.size, launchM: e.launchM ?? null, createdAt: e.createdAt, expiresAt: e.expiresAt, header: headerOf(e), ...(e.labels ? { labels: e.labels } : {}), ...(e.added ? { added: e.added } : {}) }),
      { mode: 0o600 },
    );
    try {
      chmodSync(sorPath, 0o600);
      chmodSync(metaPath, 0o600);
    } catch {
      /* best effort on filesystems without modes */
    }
  }

  private loadPersisted(owner: string, id: string): StoredTrace | null {
    const sorPath = this.filePath(owner, id, 'sor');
    const metaPath = this.filePath(owner, id, 'json');
    try {
      if (!existsSync(sorPath) || !existsSync(metaPath)) return null;
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      const now = this.opts.now();
      if (typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) {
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
      const { trace, sor } = this.opts.analyze(bytes, { fileName, sha256, id, launchM });
      trace.id = id;
      trace.sha256 = sha256;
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
      };
      const labels = cleanLabels(meta.labels);
      if (Object.keys(labels).length) e.labels = labels;
      const added = cleanManual(meta.added);
      if (added.length) e.added = added;
      this.insert(e);
      return e;
    } catch {
      return null;
    }
  }
}
