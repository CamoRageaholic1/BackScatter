/**
 * Append-only audit log: one JSON line per upload, ask, delete, MCP find / compare / cable tool call, REST compare and
 * cable batch, label change, hand-added event, and export, plus a bounded record of each refused request (401, 403,
 * cross-site, 429). An upload that carried or dropped labels also says how many labels were kept, which hand-added
 * events and which labels (id and role) could not be kept; a refused replace says the same.
 * Records who (key id, never the key; the signed-in account's email behind a sign-in gate; the client's address on a
 * refusal and on a write), what (trace sha256, the reported event and its display distance, deterministic or model)
 * and when. Never file text, notes, comments or file names: every field below is on an allowlist and has a value
 * pattern, and a value that does not match is dropped, so nothing a client or a file chose can ride along.
 *
 * Where it goes: with AUDIT_LOG, to that file (opened O_APPEND, 0600); without it, to standard output as JSON lines
 * that start with `"log":"audit"`. Never through the application logger, so LOG_LEVEL cannot drop it.
 *
 * When a write fails (disk full, volume gone, a rotated-away path): nothing is thrown to the caller, whose action has
 * already happened. The failure is counted and reported through `onError` (rate limited), the record itself goes to
 * standard output marked `"audit_degraded":true` so it is not lost, and the next write reopens the file and tries again.
 * After the file has failed for `sustainedMs` (30 s) without one good write, `refusing()` says so: the service then
 * refuses the requests that must be audited (503 audit_unavailable) and probes the file at most every `probeEveryMs`
 * until it is writable again. A security log that cannot be written must not be a silent gap.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { EVENT_ID_RE, isRole } from '../trace/labels.js';
import type { AuditEvent } from '../tools/types.js';

export interface AuditSink {
  /** Never throws. */
  write(e: AuditEvent): void;
  /** Close and open the file again (SIGHUP after a rename-based rotation). False when it could not be opened. */
  reopen(): boolean;
  /** True while the file has been unwritable for a sustained period: audited requests must be refused. Probes the file. */
  refusing(): boolean;
  stats(): AuditStats;
  close(): void;
}

export interface AuditStats {
  /** records written to the destination (file, or standard output without AUDIT_LOG) */
  written: number;
  /** writes to the file that failed (each one also counted in fell_back when standard output took the record) */
  failed: number;
  fell_back: number;
  consecutive_failures: number;
  /** ISO time of the first failure of the current streak, or null */
  failing_since: string | null;
  reopened: number;
}

export interface AuditIo {
  open(path: string): number;
  write(fd: number, data: string): number;
  close(fd: number): void;
}

const realIo: AuditIo = {
  open: (path) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return openSync(path, 'a', 0o600);
  },
  write: (fd, data) => writeSync(fd, data),
  close: (fd) => closeSync(fd),
};

export interface AuditOptions {
  /** Where records go without AUDIT_LOG, and where a record goes when the file cannot take it. null: nowhere (tests). */
  stdout?: { write(s: string): void } | null;
  /** Called for a failed write or reopen (rate limited to one per `errorEveryMs` while it keeps failing). */
  onError?: (info: { message: string; code: string | null; consecutive: number; failed: number }) => void;
  io?: Partial<AuditIo>;
  now?: () => number;
  /** default 30000 */
  sustainedMs?: number;
  /** default 2000 */
  probeEveryMs?: number;
  /** default 30000 */
  errorEveryMs?: number;
}

const ACTIONS = new Set(['upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'export', 'compare', 'cable', 'refused', 'audit_recovered']);
const SOURCES = new Set(['deterministic', 'model']);
const TOKEN = /^[a-z_]{1,32}$/;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const REQ_ID = /^[A-Za-z0-9._:-]{8,64}$/;
const TRACE_ID = /^[a-f0-9]{16}$/;
const SHA = /^[a-f0-9]{64}$/;
const TOOL = /^[a-z_]{1,48}$/;
const FORMAT = /^[a-z0-9-]{1,32}$/;
const ROLE_EXTRA = new Set(['cleared', 'cleared-all']);
// A route pattern from the router (/v1/traces/:id/labels), never the raw path.
const ROUTE = /^[A-Z]{3,7} \/[A-Za-z0-9_/:.*-]{0,96}$/;
// The account's email as a signed token states it: printable, no control characters.
const USER = /^[^\x00-\x1f\x7f"\\]{1,254}$/;

const str = (v: unknown, re: RegExp): string | undefined => (typeof v === 'string' && re.test(v) ? v : undefined);
const int = (v: unknown, min: number, max: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

function clean(e: AuditEvent): Record<string, unknown> {
  const out: Record<string, unknown> = { ts: new Date().toISOString() };
  const put = (k: string, v: unknown) => {
    if (v !== undefined) out[k] = v;
  };
  put('action', typeof e.action === 'string' && ACTIONS.has(e.action) ? e.action : undefined);
  put('key_id', str(e.key_id, KEY_ID));
  put('user', str(e.user, USER));
  put('request_id', str(e.request_id, REQ_ID));
  put('client_request_id', str(e.client_request_id, REQ_ID));
  put('ip', typeof e.ip === 'string' && isIP(e.ip) ? e.ip : undefined);
  put('trace_id', str(e.trace_id, TRACE_ID));
  put('trace_sha', str(e.trace_sha, SHA));
  if (e.display_m === null) out.display_m = null;
  else if (typeof e.display_m === 'number' && Number.isFinite(e.display_m)) out.display_m = e.display_m;
  put('source', typeof e.source === 'string' && SOURCES.has(e.source) ? e.source : undefined);
  if (typeof e.fallback === 'boolean') out.fallback = e.fallback;
  if (typeof e.deterministic_only === 'boolean') out.deterministic_only = e.deterministic_only;
  put('tool', str(e.tool, TOOL));
  if (typeof e.ok === 'boolean') out.ok = e.ok;
  put('event_id', str(e.event_id, EVENT_ID_RE));
  put('role', typeof e.role === 'string' && (isRole(e.role) || ROLE_EXTRA.has(e.role)) ? e.role : undefined);
  put('format', str(e.format, FORMAT));
  // Review fields: kept only when they have the expected plain shape (no model or file text can ride along).
  if (typeof e.count === 'number' && Number.isFinite(e.count)) out.count = e.count;
  if (Array.isArray(e.kinds) && e.kinds.length <= 10 && e.kinds.every((x) => typeof x === 'string' && TOKEN.test(x))) out.kinds = e.kinds;
  put('status', str(e.status, TOKEN));
  // Refusal fields: the route pattern the router matched, the HTTP status, how many refusals were left out since the last record.
  put('route', str(e.route, ROUTE));
  put('http_status', int(e.http_status, 100, 599));
  put('suppressed', int(e.suppressed, 1, 1e9));
  // Replace-with-carry fields (a label, a hand-added event, a role: ids and role names from a fixed list, nothing else).
  if (typeof e.launch_m === 'number' && Number.isFinite(e.launch_m)) out.launch_m = e.launch_m;
  if (typeof e.labels_kept === 'number' && Number.isFinite(e.labels_kept)) out.labels_kept = e.labels_kept;
  if (Array.isArray(e.events_kept) && e.events_kept.length <= 100 && e.events_kept.every((x) => typeof x === 'string' && EVENT_ID_RE.test(x))) out.events_kept = e.events_kept;
  if (Array.isArray(e.labels_dropped) && e.labels_dropped.length <= 200 && e.labels_dropped.every((d) => d && typeof d.event_id === 'string' && EVENT_ID_RE.test(d.event_id) && isRole(d.role))) {
    out.labels_dropped = e.labels_dropped.map((d) => ({ event_id: d.event_id, role: d.role }));
  }
  return out;
}

/** Standard output line: the marker first, so a collector can pick audit records out of the service log by it. */
const stdoutLine = (rec: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ log: 'audit', ...extra, ...rec }) + '\n';

export function openAudit(path: string | null, opts: AuditOptions = {}): AuditSink {
  const io: AuditIo = { ...realIo, ...opts.io };
  const now = opts.now ?? Date.now;
  const sustainedMs = opts.sustainedMs ?? 30_000;
  const probeEveryMs = opts.probeEveryMs ?? 2_000;
  const errorEveryMs = opts.errorEveryMs ?? 30_000;
  const out = opts.stdout === undefined ? process.stdout : opts.stdout;

  const stats = { written: 0, failed: 0, fell_back: 0, consecutive: 0, reopened: 0 };
  let fd: number | null = null;
  let closed = false;
  let needReopen = false;
  /** the last write may have left half a line: the next one starts on a new line so every line still parses */
  let torn = false;
  let failingSince: number | null = null;
  let fellBackInStreak = 0;
  let lastProbe = 0;
  let lastReport = -Infinity;

  const report = (err: unknown) => {
    const t = now();
    if (t - lastReport < errorEveryMs) return;
    lastReport = t;
    const e = err as { message?: unknown; code?: unknown };
    const message = String(e?.message ?? err).slice(0, 200);
    try {
      opts.onError?.({ message, code: typeof e?.code === 'string' ? e.code : null, consecutive: stats.consecutive, failed: stats.failed });
    } catch {
      /* the reporter must not break the write */
    }
  };

  if (path) fd = io.open(path); // a path that cannot be opened stops startup, as before

  /** One attempt to append a line to the file. Throws on failure. */
  const append = (line: string) => {
    if (fd === null || needReopen) {
      const next = io.open(path!);
      if (fd !== null) {
        try {
          io.close(fd);
        } catch {
          /* the old descriptor is gone either way */
        }
      }
      fd = next;
      needReopen = false;
      stats.reopened++;
    }
    const data = (torn ? '\n' : '') + line;
    let n: number;
    try {
      n = io.write(fd, data);
    } catch (err) {
      torn = true;
      throw err;
    }
    if (n < Buffer.byteLength(data)) {
      torn = true;
      throw Object.assign(new Error('short write to the audit file'), { code: 'EIO' });
    }
    torn = false;
  };

  const failed = (err: unknown) => {
    stats.failed++;
    stats.consecutive++;
    failingSince ??= now();
    needReopen = true;
    report(err);
  };

  /** A good write ends a failure streak. The file gets one line saying how many records went to standard output meanwhile. */
  const succeeded = () => {
    stats.written++;
    stats.consecutive = 0;
    if (failingSince === null) return;
    const missed = fellBackInStreak;
    failingSince = null;
    fellBackInStreak = 0;
    try {
      append(JSON.stringify({ ts: new Date().toISOString(), action: 'audit_recovered', count: missed }) + '\n');
    } catch {
      /* the next write will say */
    }
  };

  return {
    write(e) {
      if (closed) return;
      let rec: Record<string, unknown>;
      try {
        rec = clean(e);
      } catch {
        return;
      }
      if (!path) {
        try {
          out?.write(stdoutLine(rec));
          stats.written++;
        } catch {
          stats.failed++;
        }
        return;
      }
      try {
        append(JSON.stringify(rec) + '\n');
        succeeded();
      } catch (err) {
        failed(err);
        stats.fell_back++;
        fellBackInStreak++;
        try {
          out?.write(stdoutLine(rec, { audit_degraded: true }));
        } catch {
          /* nowhere left to put it: counted in failed */
        }
      }
    },
    reopen() {
      if (!path || closed) return false;
      try {
        const next = io.open(path);
        if (fd !== null) {
          try {
            io.close(fd);
          } catch {
            /* ignore */
          }
        }
        fd = next;
        needReopen = false;
        stats.reopened++;
        return true;
      } catch (err) {
        // Keep the old descriptor (a renamed file still takes writes); say so.
        stats.failed++;
        report(err);
        return false;
      }
    },
    refusing() {
      if (!path || closed || failingSince === null) return false;
      const t = now();
      if (t - failingSince < sustainedMs) return false;
      if (t - lastProbe >= probeEveryMs) {
        lastProbe = t;
        // The probe is the recovery line itself: if the file takes it, the streak is over.
        const missed = fellBackInStreak;
        try {
          append(JSON.stringify({ ts: new Date().toISOString(), action: 'audit_recovered', count: missed }) + '\n');
          stats.written++;
          stats.consecutive = 0;
          failingSince = null;
          fellBackInStreak = 0;
        } catch (err) {
          stats.failed++;
          needReopen = true;
          report(err);
        }
      }
      return failingSince !== null;
    },
    stats: () => ({
      written: stats.written,
      failed: stats.failed,
      fell_back: stats.fell_back,
      consecutive_failures: stats.consecutive,
      failing_since: failingSince === null ? null : new Date(failingSince).toISOString(),
      reopened: stats.reopened,
    }),
    close() {
      if (closed) return;
      closed = true;
      if (fd !== null) {
        try {
          io.close(fd);
        } catch {
          /* ignore */
        }
      }
      fd = null;
    },
  };
}

/**
 * Keeps refusals from turning the audit log into a way to fill the disk. A refusal is written when nothing from the
 * same client address and reason has been written in the last `windowMs` (one record per address and reason per
 * minute), and never more than `globalMax` per window in all. What is left out is counted, and the count rides on the
 * next record written (`suppressed`), so the log says that it was thinner than the traffic. With the defaults (60 s,
 * 20 records) the refusals cannot write more than about 20 lines a minute whatever an attacker sends.
 */
export class RefusalBound {
  private readonly windowMs: number;
  private readonly globalMax: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, { at: number; suppressed: number }>();
  private windowStart = 0;
  private inWindow = 0;
  private lost = 0;

  constructor(opts: { windowMs?: number; globalMax?: number; maxKeys?: number; now?: () => number } = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.globalMax = opts.globalMax ?? 20;
    this.maxKeys = opts.maxKeys ?? 1000;
    this.now = opts.now ?? Date.now;
  }

  admit(key: string): { write: false } | { write: true; suppressed: number } {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.inWindow = 0;
      for (const [k, v] of this.seen) {
        if (t - v.at >= this.windowMs) {
          this.lost += v.suppressed;
          this.seen.delete(k);
        }
      }
    }
    const e = this.seen.get(key);
    if (e && t - e.at < this.windowMs) {
      e.suppressed++;
      return { write: false };
    }
    if (this.inWindow >= this.globalMax) {
      this.lost++;
      return { write: false };
    }
    this.inWindow++;
    const carried = (e?.suppressed ?? 0) + this.lost;
    this.lost = 0;
    this.seen.set(key, { at: t, suppressed: 0 });
    // Bounded memory: past maxKeys the oldest entry goes, its count into the next record.
    if (this.seen.size > this.maxKeys) {
      const oldest = this.seen.keys().next().value as string;
      this.lost += this.seen.get(oldest)!.suppressed;
      this.seen.delete(oldest);
    }
    return { write: true, suppressed: carried };
  }
}
