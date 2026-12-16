/**
 * Usage statistics (the backbone plan, section D; step I8). With a database, the HTTP service counts what it is used for:
 * one event per request that uploads, asks, reviews, deletes, labels, adds or removes an event, keeps an expected length,
 * exports, compares, runs a cable batch, grades, calls an MCP tool or agrees to the terms, and one per refused request.
 * Each event holds fixed words and bounded numbers only (ISC-58): the action, where it came from (REST or MCP), whether it
 * worked and its error code, deterministic or model, the outcome (break, reaches, cannot tell, pass, fail, not graded), the
 * trace's wavelength and pulse width snapped to the standard OTDR values, the AI model's configured name, and how long the
 * request took. Never file text or names, cable or fiber ids, locations, notes, model text, trace ids or hashes, distances,
 * IP addresses, user agents or keys. The principal is written only with STATS_PER_PERSON=true.
 *
 * Writes: a bounded queue (1,000 events) flushed every 2 s, or sooner when half full, in one statement that inserts the raw
 * events (usage_events) and adds them to the daily rollup (usage_daily, ON CONFLICT increments). It fails open: a full queue
 * drops the event and a failed flush drops its batch, both counted (GET /v1/status, `stats.dropped`), and the request is
 * never slowed or failed by it. Migration 0005 checks the same lists in the database, so even a bug here cannot write
 * another value: the insert would be refused (and counted as dropped).
 *
 * Reads: the admin routes (GET /v1/admin/stats/usage and /outcomes) and `bsx stats`, from the daily rollup.
 * Retention: raw events STATS_RAW_DAYS (90), daily rows STATS_DAILY_DAYS (730), pruned by the retention sweep.
 *
 * Statements: src/db/sql.ts (USAGE_*).
 */
import { DURATION_MAX_MS, MODEL_RE, USAGE_ACTIONS, USAGE_OUTCOMES, USAGE_PULSES, USAGE_SOURCES, USAGE_STATUSES, USAGE_SURFACES, USAGE_WAVELENGTHS, type UsageAction, type UsageOutcome } from '../usage-vocab.js';
import { DbError, type Db, type Queryable } from './db.js';
import * as SQL from './sql.js';

export { DURATION_MAX_MS, MODEL_RE, USAGE_ACTIONS, USAGE_OUTCOMES, USAGE_PULSES, USAGE_SOURCES, USAGE_STATUSES, USAGE_SURFACES, USAGE_WAVELENGTHS, type UsageAction, type UsageOutcome };

const SNAP_NM = 20;

const ACTION_SET = new Set<string>(USAGE_ACTIONS);
const SURFACE_SET = new Set<string>(USAGE_SURFACES);
const SOURCE_SET = new Set<string>(USAGE_SOURCES);
const OUTCOME_SET = new Set<string>(USAGE_OUTCOMES);
const STATUS_SET = new Set<string>(USAGE_STATUSES);

/** An AI model's name as the statistics keep it (migration 0005's pattern), or 'other' when the configured name does not fit it. */
export function modelWord(name: string | null | undefined): string | null {
  if (!name) return null;
  const m = name.trim().toLowerCase();
  const fits = MODEL_RE.test(m) && !/[0-9a-f]{16}/.test(m) && !/\.(sor|sr4|trc|msor|csv|pdf|png|json|txt|xml|zip)$/.test(m) && !/[0-9][.,]?[0-9]* ?(m|ft|km|mi)$/.test(m);
  return fits ? m : 'other';
}

/** A wavelength snapped to the standard value within 20 nm of it, or null. */
export function wavelengthWord(nm: number | null | undefined): number | null {
  if (typeof nm !== 'number' || !Number.isFinite(nm)) return null;
  let best: number | null = null;
  for (const w of USAGE_WAVELENGTHS) if (Math.abs(w - nm) <= SNAP_NM && (best === null || Math.abs(w - nm) < Math.abs(best - nm))) best = w;
  return best;
}

/** A pulse width snapped to the nearest standard value by ratio (1 ns to 100 us), or null. */
export function pulseWord(ns: number | null | undefined): number | null {
  if (typeof ns !== 'number' || !Number.isFinite(ns) || ns < 1 || ns > 100_000) return null;
  let best: number = USAGE_PULSES[0];
  for (const p of USAGE_PULSES) if (Math.abs(Math.log(p / ns)) < Math.abs(Math.log(best / ns))) best = p;
  return best;
}

/** What the HTTP service hands the writer for one request. Free values are reduced to the lists above by `normalize`. */
export interface UsageEvent {
  action: UsageAction;
  surface: 'rest' | 'mcp';
  ok: boolean;
  status?: string | null;
  source?: 'deterministic' | 'model' | null;
  fallback?: boolean | null;
  outcome?: UsageOutcome | null;
  wavelengthNm?: number | null;
  pulseNs?: number | null;
  aiModel?: string | null;
  durationMs?: number | null;
  /** The admitted principal's id (principals.id); written only with STATS_PER_PERSON=true. */
  principalId?: string | null;
}

/** One event as it is written: every field from a fixed list, a bounded number or null. */
export interface UsageRow {
  principalId: string | null;
  action: UsageAction;
  surface: string | null;
  ok: boolean;
  status: string | null;
  source: string | null;
  fallback: boolean | null;
  outcome: string | null;
  wavelengthNm: number | null;
  pulseNs: number | null;
  aiModel: string | null;
  durationMs: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The event reduced to the lists: null for an unknown action; an unknown status is 'other'; the principal only when kept. */
export function normalize(e: UsageEvent, perPerson: boolean): UsageRow | null {
  if (!e || !ACTION_SET.has(e.action)) return null;
  const status = typeof e.status === 'string' && e.status ? (STATUS_SET.has(e.status) ? e.status : 'other') : null;
  const ms = typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0 ? Math.min(Math.round(e.durationMs), DURATION_MAX_MS) : null;
  return {
    principalId: perPerson && typeof e.principalId === 'string' && UUID.test(e.principalId) ? e.principalId : null,
    action: e.action,
    surface: SURFACE_SET.has(e.surface) ? e.surface : null,
    ok: e.ok === true,
    status,
    source: typeof e.source === 'string' && SOURCE_SET.has(e.source) ? e.source : null,
    fallback: typeof e.fallback === 'boolean' ? e.fallback : null,
    outcome: typeof e.outcome === 'string' && OUTCOME_SET.has(e.outcome) ? e.outcome : null,
    wavelengthNm: wavelengthWord(e.wavelengthNm),
    pulseNs: pulseWord(e.pulseNs),
    aiModel: modelWord(e.aiModel),
    durationMs: ms,
  };
}

export interface UsageWriterStats {
  /** STATS_PER_PERSON */
  per_person: boolean;
  /** events waiting for the next flush */
  queued: number;
  /** events written since start */
  written: number;
  /** events lost since start: the queue was full, or the flush that carried them failed */
  dropped: number;
}

export interface UsageWriterOptions {
  db: Db;
  /** The organization's id (orgs.id). */
  orgId: string;
  /** STATS_PER_PERSON */
  perPerson: boolean;
  /** Most events held (default 1000). */
  max?: number;
  /** Flush interval (default 2000 ms). */
  flushMs?: number;
  warn: (msg: string) => void;
}

/** The queue and its flusher. `record` never throws and never waits. */
export class UsageWriter {
  private readonly db: Db;
  private readonly orgId: string;
  readonly perPerson: boolean;
  private readonly max: number;
  private readonly flushMs: number;
  private readonly warn: (msg: string) => void;
  private queue: UsageRow[] = [];
  private written = 0;
  private dropped = 0;
  private flushing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private lastWarn = 0;

  constructor(o: UsageWriterOptions) {
    this.db = o.db;
    this.orgId = o.orgId;
    this.perPerson = o.perPerson;
    this.max = o.max ?? 1000;
    this.flushMs = o.flushMs ?? 2000;
    this.warn = o.warn;
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.flush(), this.flushMs);
    this.timer.unref();
  }

  /** Queue one event (reduced to the lists); dropped and counted when the queue is full or the writer is closed. */
  record(e: UsageEvent): void {
    try {
      const row = normalize(e, this.perPerson);
      if (!row) return;
      if (this.closed || this.queue.length >= this.max) {
        this.dropped++;
        return;
      }
      this.queue.push(row);
      if (this.queue.length >= this.max / 2) void this.flush();
    } catch {
      this.dropped++;
    }
  }

  stats(): UsageWriterStats {
    return { per_person: this.perPerson, queued: this.queue.length, written: this.written, dropped: this.dropped };
  }

  /**
   * Write what is queued now. Never throws. One flush at a time: a call while one runs gets that flush, which keeps writing
   * while the queue refills, so a busy or slow database never chains one waiting flush per event (review finding,
   * 2026-12-15: hundreds of thousands of links and tens of megabytes held during a slow or failed write).
   */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    const run = async (): Promise<void> => {
      while (this.queue.length) {
        const batch = this.queue.splice(0, this.max);
        try {
          // under the shared lock an erase waits on (src/db/sql.ts USAGE_FLUSH_LOCK), so no raw event outlives an erase
          await this.db.transaction(async (tx) => {
            await tx.query(SQL.USAGE_FLUSH_LOCK, [this.orgId]);
            await tx.query(SQL.USAGE_FLUSH, flushParams(this.orgId, batch));
          });
          this.written += batch.length;
        } catch (err) {
          this.dropped += batch.length;
          const t = Date.now();
          if (t - this.lastWarn > 60_000) {
            this.lastWarn = t;
            this.warn(`usage statistics: a flush of ${batch.length} event${batch.length === 1 ? '' : 's'} failed (${err instanceof DbError ? `SQLSTATE ${err.code}` : err instanceof Error ? err.name : 'unknown error'}); they are dropped and counted in /v1/status`);
          }
          return;
        }
      }
    };
    const next = run().finally(() => {
      if (this.flushing === next) this.flushing = null;
    });
    this.flushing = next;
    return next;
  }

  /** Stop the timer and write what is left (the shutdown's last flush, before the pool closes). */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closed = true;
    await this.flush();
    // (a flush that was running and stopped on a failed write leaves what was queued after it: one more try, then done)
    if (this.queue.length) await this.flush();
  }
}

function flushParams(orgId: string, b: UsageRow[]): unknown[] {
  return [
    orgId,
    b.map((r) => r.principalId),
    b.map((r) => r.action),
    b.map((r) => r.surface),
    b.map((r) => r.ok),
    b.map((r) => r.status),
    b.map((r) => r.source),
    b.map((r) => r.fallback),
    b.map((r) => r.outcome),
    b.map((r) => r.wavelengthNm),
    b.map((r) => r.pulseNs),
    b.map((r) => r.aiModel),
    b.map((r) => r.durationMs),
  ];
}

// ── reads: the admin routes and `bsx stats` ──

export type UsageGroup = 'day' | 'week' | 'month';
export type UsageBy = 'org' | 'person';
export type OutcomeBy = 'wavelength' | 'pulse';

export interface UsageQuery {
  /** First day, YYYY-MM-DD (UTC), inclusive. */
  from: string;
  /** Last day, YYYY-MM-DD (UTC), inclusive. */
  to: string;
}

export interface UsagePerson {
  id: string;
  kind: string;
  key_id: string | null;
  email: string | null;
  name: string | null;
  status: string | null;
}

export interface UsageCountRow {
  /** The first day of the period (YYYY-MM-DD). */
  period: string;
  /** With by=person: who (null for events kept without a person: refusals before sign-in, or written with STATS_PER_PERSON off). */
  person?: UsagePerson | null;
  uploads: number;
  asks: number;
  ai_calls: number;
  reviews: number;
  exports: number;
  grades: number;
  mcp_calls: number;
  failed: number;
  refused: number;
}

export interface OutcomeRow {
  wavelength_nm?: number | null;
  pulse_ns?: number | null;
  break: number;
  reaches: number;
  cannot_tell: number;
  pass: number;
  fail: number;
  not_graded: number;
}

interface CountsDb {
  period: string;
  person_id?: string | null;
  kind?: string | null;
  owner_key?: string | null;
  email?: string | null;
  display_name?: string | null;
  status?: string | null;
  uploads: number | string;
  asks: number | string;
  ai_calls: number | string;
  reviews: number | string;
  exports: number | string;
  grades: number | string;
  mcp_calls: number | string;
  failed: number | string;
  refused: number | string;
}

const COUNT_FIELDS = ['uploads', 'asks', 'ai_calls', 'reviews', 'exports', 'grades', 'mcp_calls', 'failed', 'refused'] as const;

/** Counts per period (and per principal), from the daily rollup. */
export async function usageCounts(db: Queryable, orgId: string, q: UsageQuery & { group: UsageGroup; by: UsageBy }): Promise<UsageCountRow[]> {
  const params = [orgId, q.from, q.to, q.group];
  const { rows } = await db.query<CountsDb>(q.by === 'person' ? SQL.USAGE_BY_PERSON : SQL.USAGE_BY_PERIOD, params);
  return rows.map((r) => {
    const out: UsageCountRow = { period: r.period } as UsageCountRow;
    if (q.by === 'person') {
      out.person = r.person_id ? { id: r.person_id, kind: r.kind ?? 'person', key_id: r.owner_key ?? null, email: r.email ?? null, name: r.display_name ?? null, status: r.status ?? null } : null;
    }
    for (const f of COUNT_FIELDS) out[f] = Number(r[f] ?? 0);
    return out;
  });
}

interface OutcomesDb {
  v: number | null;
  break: number | string;
  reaches: number | string;
  cannot_tell: number | string;
  pass: number | string;
  fail: number | string;
  not_graded: number | string;
}

/** Outcomes per wavelength or per pulse width, from the daily rollup. */
export async function outcomeCounts(db: Queryable, orgId: string, q: UsageQuery & { by: OutcomeBy }): Promise<OutcomeRow[]> {
  const { rows } = await db.query<OutcomesDb>(SQL.USAGE_OUTCOMES, [orgId, q.from, q.to, q.by]);
  return rows.map((r) => ({
    ...(q.by === 'pulse' ? { pulse_ns: r.v === null ? null : Number(r.v) } : { wavelength_nm: r.v === null ? null : Number(r.v) }),
    break: Number(r.break),
    reaches: Number(r.reaches),
    cannot_tell: Number(r.cannot_tell),
    pass: Number(r.pass),
    fail: Number(r.fail),
    not_graded: Number(r.not_graded),
  }));
}

/** The default window and the checks on one: dates as YYYY-MM-DD, from no later than to, at most `maxDays` days. */
export function usageWindow(from: string | undefined, to: string | undefined, maxDays: number, today: Date = new Date()): { from: string; to: string } | { error: string } {
  const day = (s: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const t = Date.parse(`${s}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t : null;
  };
  const DAY = 86_400_000;
  const end = to === undefined ? Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) : day(to);
  if (end === null) return { error: 'to must be a date written YYYY-MM-DD' };
  const start = from === undefined ? end - 29 * DAY : day(from);
  if (start === null) return { error: 'from must be a date written YYYY-MM-DD' };
  if (start > end) return { error: 'from must not be after to' };
  if ((end - start) / DAY + 1 > maxDays) return { error: `from and to may be at most ${maxDays} days apart (STATS_DAILY_DAYS)` };
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

/** The organization's id by its slug (ORG_SLUG), or null when this database has none: a read, never a creation. */
export async function findOrg(db: Queryable, slug: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(SQL.ORG_BY_SLUG, [slug]);
  return rows[0]?.id ?? null;
}

// ── retention and erase ──

/** STATS_RAW_DAYS and STATS_DAILY_DAYS: delete older rows of this organization, in batches. Returns how many went. */
/** `stop`: checked before each batch; true ends the sweep early (the service is shutting down), so the last statistics flush waits for one batch at most. */
export async function pruneUsage(db: Db, orgId: string, o: { rawDays: number; dailyDays: number; batch?: number; maxBatches?: number; stop?: () => boolean }): Promise<{ events: number; days: number }> {
  const batch = o.batch ?? 5000;
  // (200 batches of 5,000: a million rows per sweep, every 10 minutes, so retention keeps up with about 1,600 events a
  // second; 20 kept up with 167, which a flood of refused requests could outgrow, review finding 2026-12-15)
  const maxBatches = o.maxBatches ?? 200;
  let events = 0;
  let days = 0;
  for (const [sql, keep] of [[SQL.USAGE_EVENTS_PRUNE, o.rawDays], [SQL.USAGE_DAILY_PRUNE, o.dailyDays]] as const) {
    for (let i = 0; i < maxBatches; i++) {
      if (o.stop?.()) return { events, days };
      const n = (await db.query(sql, [orgId, keep, batch])).rowCount;
      if (sql === SQL.USAGE_EVENTS_PRUNE) events += n;
      else days += n;
      if (n < batch) break;
    }
  }
  return { events, days };
}
