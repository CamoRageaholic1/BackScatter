/**
 * Append-only audit log: one JSON line per upload, ask, delete, MCP find / compare / cable tool call, REST compare and
 * cable batch, label change, hand-added event, export, agreement to the terms of use on the page, and, with a database,
 * each deletion of all of a caller's traces and each look at or change to the people list by an administrator (people_list,
 * person_status, erase: the account's id and new status, never its email or name), plus a bounded record of each refused
 * request (401, 403, cross-site, 429). An upload that carried or dropped labels also says how many labels were kept, which hand-added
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
 * By default the service keeps serving while the file fails: every record is on standard output meanwhile, so there is
 * no silent gap. With `required` (AUDIT_REQUIRED=true), after the file has failed for `sustainedMs` (30 s) without one
 * good write `refusing()` says so, the service refuses the requests that must be audited (503 audit_unavailable) and
 * probes the file at most every `probeEveryMs` until it is writable again.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { EVENT_ID_RE, isRole } from '../trace/labels.js';
import type { AuditEvent } from '../tools/types.js';
import { TERMS_VERSION_RE } from '../web/terms.js';

export interface AuditSink {
  /** Never throws. */
  write(e: AuditEvent): void;
  /** Close and open the file again (SIGHUP after a rename-based rotation). False when it could not be opened. */
  reopen(): boolean;
  /** True while `required` and the file has been unwritable for a sustained period: audited requests must be refused. Probes the file. */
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
  /** records that standard output would not take (closed pipe, a pipe nobody reads) */
  stdout_failed: number;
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
  /** Where records go without AUDIT_LOG, and where a record goes when the file cannot take it. Default: file descriptor 1,
   *  written synchronously, so a closed pipe is an error here (caught) and not an event later. null: nowhere (tests). */
  stdout?: { write(s: string): void } | null;
  /** Where the report of a failed standard-output write goes (default file descriptor 2, so a blocked standard output cannot hide it). */
  stderr?: { write(s: string): void };
  /** Called for a failed write or reopen (rate limited to one per `errorEveryMs` while it keeps failing). */
  onError?: (info: { message: string; code: string | null; consecutive: number; failed: number }) => void;
  io?: Partial<AuditIo>;
  now?: () => number;
  /** AUDIT_REQUIRED: `refusing()` can say true. Default false. */
  required?: boolean;
  /** default 30000 */
  sustainedMs?: number;
  /** default 2000 */
  probeEveryMs?: number;
  /** default 30000 */
  errorEveryMs?: number;
}

const ACTIONS = new Set(['upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'expected_length', 'export', 'compare', 'cable', 'terms_accept', 'refused', 'audit_recovered', 'people_list', 'person_status', 'erase']);
const ACCOUNTS = new Set(['active', 'disabled', 'erased']);
// A principal's id in the database (principals.id): a lower-case UUID, nothing a client chose beyond its shape.
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
  // The expected length a person set for a trace (m), or null when it was cleared.
  if (e.expected_length_m === null) out.expected_length_m = null;
  else if (typeof e.expected_length_m === 'number' && Number.isFinite(e.expected_length_m)) out.expected_length_m = e.expected_length_m;
  // The terms of use a person agreed to on the page: a version string of a fixed shape (src/web/terms.ts).
  put('terms_version', str(e.terms_version, TERMS_VERSION_RE));
  // An administrator's account change: whose account (its id only) and the status it was given.
  put('person_id', str(e.person_id, PERSON_ID));
  put('account', typeof e.account === 'string' && ACCOUNTS.has(e.account) ? e.account : undefined);
  // Review fields: kept only when they have the expected plain shape (no model or file text can ride along).
  if (typeof e.count === 'number' && Number.isFinite(e.count)) out.count = e.count;
  if (Array.isArray(e.kinds) && e.kinds.length <= 10 && e.kinds.every((x) => typeof x === 'string' && TOKEN.test(x))) out.kinds = e.kinds;
  put('status', str(e.status, TOKEN));
  // Refusal fields: the route pattern the router matched, the HTTP status, how many refusals were left out since the last record.
  put('route', str(e.route, ROUTE));
  put('http_status', int(e.http_status, 100, 599));
  put('suppressed', int(e.suppressed, 1, 1e9));
  // The summary of refusals the bound left out: the busiest addresses and reasons, each with a count.
  if (Array.isArray(e.left_out) && e.left_out.length <= SUMMARY_ROWS) {
    const rows = e.left_out.map((r) => (r && typeof r === 'object' ? { ip: typeof r.ip === 'string' && isIP(r.ip) ? r.ip : undefined, status: str(r.status, TOKEN), count: int(r.count, 1, 1e9) } : null));
    if (rows.every((r) => r && r.status !== undefined && r.count !== undefined)) out.left_out = rows.map((r) => ({ ...(r!.ip ? { ip: r!.ip } : {}), status: r!.status, count: r!.count }));
  }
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

/** Write all of s to standard output, synchronously. Throws (EPIPE, EBADF, a full pipe that does not clear) instead of emitting an error event later. */
function writeFd1(s: string): void {
  const buf = Buffer.from(s);
  let off = 0;
  let spins = 0;
  while (off < buf.length) {
    try {
      off += writeSync(1, buf, off);
    } catch (err) {
      if ((err as { code?: string }).code === 'EAGAIN' && spins++ < 20) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // a non-blocking pipe is full: wait up to 100 ms for the reader
        continue;
      }
      throw err;
    }
  }
}

/** Write to standard error, synchronously, never throwing. */
function writeFd2(s: string): void {
  try {
    writeSync(2, s);
  } catch {
    /* nowhere left to say it */
  }
}

/** How long standard output is left alone after a write to it gave up on a full pipe: records in that time are counted as failed at once. */
const STDOUT_BACKOFF_MS = 5_000;

export function openAudit(path: string | null, opts: AuditOptions = {}): AuditSink {
  const io: AuditIo = { ...realIo, ...opts.io };
  const now = opts.now ?? Date.now;
  const sustainedMs = opts.sustainedMs ?? 30_000;
  const probeEveryMs = opts.probeEveryMs ?? 2_000;
  const errorEveryMs = opts.errorEveryMs ?? 30_000;
  const stderr = opts.stderr ?? { write: writeFd2 };
  let blockedUntil = 0;
  const out =
    opts.stdout === undefined
      ? {
          // File descriptor 1. A write that gives up on a full pipe (about 100 ms at most) puts standard output on a 5 s back-off,
          // so a pipe nobody reads costs the event loop 100 ms per 5 s, not per record.
          write(line: string) {
            const t = now();
            if (t < blockedUntil) throw Object.assign(new Error('standard output is full: record dropped during the back-off'), { code: 'EAGAIN' });
            try {
              writeFd1(line);
            } catch (err) {
              if ((err as { code?: string }).code === 'EAGAIN') blockedUntil = t + STDOUT_BACKOFF_MS;
              throw err;
            }
          },
        }
      : opts.stdout;

  const stats = { written: 0, failed: 0, fell_back: 0, consecutive: 0, reopened: 0, stdoutFailed: 0 };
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

  /** A record that standard output would not take: counted, and said once per errorEveryMs on standard error. */
  let lastOutReport = -Infinity;
  const stdoutFailed = (err: unknown) => {
    stats.stdoutFailed++;
    const t = now();
    if (t - lastOutReport < errorEveryMs) return;
    lastOutReport = t;
    const e = err as { message?: unknown; code?: unknown };
    try {
      stderr.write(
        JSON.stringify({ level: 50, time: Date.now(), msg: 'audit record could not be written to standard output and was dropped; further drops are counted, and reported at most every ' + Math.round(errorEveryMs / 1000) + ' s', audit_error: { message: String(e?.message ?? err).slice(0, 200), code: typeof e?.code === 'string' ? e.code : null }, stdout_failed: stats.stdoutFailed }) + '\n',
      );
    } catch {
      /* the report must not break the write */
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
        } catch (err) {
          stats.failed++;
          stdoutFailed(err);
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
        } catch (err2) {
          stdoutFailed(err2); // nowhere left to put it: counted, and said once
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
      if (!opts.required || !path || closed || failingSince === null) return false;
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
      stdout_failed: stats.stdoutFailed,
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
 * Keeps refusals from turning the audit log into a way to fill the disk, without letting that hide who refused. A
 * refusal is written when nothing from the same client address and reason has been written in the last `windowMs`
 * (one record per address and reason per minute), and never more than `globalMax` per window in all. The ones left out
 * are counted per address and reason, and `takeSummary()` hands over, once per window, the total and the busiest
 * (address, reason) pairs with their counts, to be written as one summary record: an address that fills no record of its
 * own still appears there: the rows go first to pairs whose address had no record of its own in the window, then to the
 * rest, each by count, up to SUMMARY_ROWS (50). The total is always the honest one. The count is never attached to another
 * address's record. With the defaults (60 s, 20 records, 1 summary of 50 rows) the refusals cannot write more than about
 * 21 lines a minute whatever an attacker sends. What it cannot do: name more than 50 pairs, or more than 1000 distinct pairs
 * a window (the first 1000 are tracked; the rest are only in the total).
 */
export interface RefusalSummary {
  /** refusals left out (the honest total, however many rows are listed) */
  total: number;
  /** (address, reason) pairs, at most SUMMARY_ROWS: those whose address got no record of its own in the window first, then the rest, each by count */
  top: Array<{ ip: string; status: string; count: number }>;
}

/** Rows in one summary record: about 90 bytes each, so a record stays under about 5 KB. */
export const SUMMARY_ROWS = 50;

export class RefusalBound {
  private readonly windowMs: number;
  private readonly globalMax: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, number>();
  private windowStart = 0;
  private inWindow = 0;
  private left = new Map<string, number>();
  private leftOther = 0;
  /** addresses that got a record of their own in the current window */
  private wroteIps = new Set<string>();
  /** left-out counts of windows that have ended and not been taken yet; `hidden`: the address had no record of its own in a window it was left out of */
  private pending = new Map<string, { n: number; hidden: boolean }>();
  private pendingOther = 0;

  constructor(opts: { windowMs?: number; globalMax?: number; maxKeys?: number; now?: () => number } = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.globalMax = opts.globalMax ?? 20;
    this.maxKeys = opts.maxKeys ?? 1000;
    this.now = opts.now ?? Date.now;
  }

  private roll(t: number): void {
    if (t - this.windowStart < this.windowMs) return;
    this.fold();
    this.windowStart = t;
    this.inWindow = 0;
    this.wroteIps.clear();
    for (const [k, at] of this.seen) if (t - at >= this.windowMs) this.seen.delete(k);
  }

  private fold(): void {
    for (const [k, n] of this.left) {
      const hidden = !this.wroteIps.has(k.slice(0, k.lastIndexOf('|')));
      const p = this.pending.get(k);
      if (p) this.pending.set(k, { n: p.n + n, hidden: p.hidden || hidden });
      else if (this.pending.size < this.maxKeys) this.pending.set(k, { n, hidden });
      else this.pendingOther += n;
    }
    this.pendingOther += this.leftOther;
    this.left = new Map();
    this.leftOther = 0;
  }

  private leave(key: string): false {
    if (this.left.has(key) || this.left.size < this.maxKeys) this.left.set(key, (this.left.get(key) ?? 0) + 1);
    else this.leftOther++;
    return false;
  }

  /** True when this refusal gets its own record. */
  admit(key: string): boolean {
    const t = this.now();
    this.roll(t);
    const at = this.seen.get(key);
    if (at !== undefined && t - at < this.windowMs) return this.leave(key);
    if (this.inWindow >= this.globalMax) return this.leave(key);
    this.inWindow++;
    this.wroteIps.add(key.slice(0, key.lastIndexOf('|')));
    this.seen.set(key, t);
    // Bounded memory: past maxKeys the oldest entry goes.
    if (this.seen.size > this.maxKeys) this.seen.delete(this.seen.keys().next().value as string);
    return true;
  }

  /** The refusals left out in windows that have ended (or, with `force`, in this one too), or null. Taking it clears it. */
  takeSummary(force = false): RefusalSummary | null {
    this.roll(this.now());
    if (force) this.fold();
    let total = this.pendingOther;
    for (const p of this.pending.values()) total += p.n;
    if (total === 0) return null;
    // Addresses that never got a record of their own come first (the log would not name them otherwise), then the rest; each by count.
    const top = [...this.pending.entries()]
      .sort((a, b) => Number(b[1].hidden) - Number(a[1].hidden) || b[1].n - a[1].n)
      .slice(0, SUMMARY_ROWS)
      .map(([k, p]) => {
        const i = k.lastIndexOf('|');
        return { ip: k.slice(0, i), status: k.slice(i + 1), count: p.n };
      });
    this.pending = new Map();
    this.pendingOther = 0;
    return { total, top };
  }
}
