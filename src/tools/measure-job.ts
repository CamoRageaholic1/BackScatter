/**
 * Jobs on a stored trace's samples: the part of a cursor measurement that does the work, with no access to the store, the
 * owner or the request. The same code runs in a measure worker (measure-worker.ts, through measure-pool.ts) and in
 * process (workbench.ts, when the service runs without the pool: the test doubles), so both give the same bytes.
 *
 * The main thread does everything before the work: it reads the trace (getStored: the owner check, the pinned entry of an
 * ask), checks every argument against the trace (`checkMeasure`, so every 400 is written there), and sends a job that
 * names only what it read: the samples (`samplesOf`: what src/measure reads of the parsed file and nothing more, no text,
 * identified by the file's sha256), the trace's events as positions (`neighbors`), the checked calls, and the request's
 * unit. Nothing here decides who may read what.
 *
 * Job kinds (`SampleJob.op`):
 *   measure   up to 8 cursor measurements (levelAt, twoPointLoss, sectionAttenuation, spliceLoss, reflectance, orl,
 *             measureEventAt), each under its own work budget (src/measure/measure.ts, MEASURE_LIMITS), each one's error
 *             kept as data so one failing measurement does not fail the others.
 *   gainers   the possible-gainer check of a fault answer (finding.ts, possibleGainers): the 5-point splice loss at each
 *             event that reads as a gain, in order, each under the splice tool's own work budget (so every reading is the
 *             one the main thread used to make), and the whole job under one ceiling (GAINER_JOB_UNITS): a reading is not
 *             started when the job's counted work and a whole splice budget would pass it, and the positions from there on
 *             come back unread, so a file with many gain events cannot make one answer run for minutes.
 * A later kind is one more member of the union, its runner in `runSampleJob`, and its output in `SampleJobOut`.
 */
import { levelAt, MEASURE_LIMITS, measureEventAt, measureWork, orl, reflectance, sectionAttenuation, spliceLoss, twoPointLoss, type MeasureSor } from '../measure/measure.js';

export type MeasureTool = 'level' | 'two_point' | 'section' | 'splice' | 'reflectance' | 'orl' | 'event';
export const MEASURE_TOOLS: readonly MeasureTool[] = ['level', 'two_point', 'section', 'splice', 'reflectance', 'orl', 'event'];

export interface MeasureArgs {
  tool: MeasureTool;
  x_m?: number;
  a_m?: number;
  b_m?: number;
  /** 5-point splice loss windows [from, to] in display meters (the page's n, N and F, f markers) */
  left?: [number, number];
  right?: [number, number];
  allow_events?: boolean;
}

/** A measurement whose arguments the main thread has checked against the trace (workbench.ts, checkMeasure). */
export type CheckedMeasure =
  | { tool: 'level' | 'splice' | 'reflectance' | 'event'; x_m: number; left?: [number, number]; right?: [number, number] }
  | { tool: 'two_point' | 'orl'; a_m: number; b_m: number }
  | { tool: 'section'; a_m: number; b_m: number; allow_events: boolean };

/** A measure job: checked cursor measurements on the samples. */
export type SampleJob = { op: 'measure'; neighbors: number[]; calls: CheckedMeasure[] };
/**
 * A gainers job: the 5-point splice loss at each position `xs`, in order (finding.ts, possibleGainers). `timeMs`: the time
 * the job may take (set under the pool's timeout): a reading is not started when the time left is less than the longest
 * reading so far, so a job ends with what it read instead of being stopped at the timeout (and its worker replaced).
 */
export type GainersJob = { op: 'gainers'; neighbors: number[]; xs: number[]; timeMs?: number };
/** Any job a measure worker runs. */
export type AnyJob = SampleJob | GainersJob;

/** What a call threw, as plain data (a worker's error cannot cross the thread as itself). */
export interface ThrownError {
  name?: string;
  message?: string;
  /** set when it was a ServiceError */
  status?: number;
  code?: string;
}

/** One call's result or error, and the work it counted (`measureWork.units` after it: for tests and logs, never in an answer). */
export type CallOutcome = { ok: true; value: Record<string, unknown>; units: number } | { ok: false; error: ThrownError; units: number };

/**
 * One position of a gainers job: the splice loss and its standard error (the main thread applies isGainerReading), or not
 * measurable there (`ok: false`, the splice threw: a dead zone, the edge of the record), or not read at all (`unread`: the
 * job's ceiling was reached before it). `units`: the work this position counted.
 */
export type GainerReading = { ok: true; lossDb: number | null; lossSeDb: number | null; units: number } | { ok: false; unread: boolean; units: number };

export type SampleJobOut = { op: 'measure'; outcomes: CallOutcome[] };
export type GainersOut = { op: 'gainers'; readings: GainerReading[] };
export type AnyJobOut = SampleJobOut | GainersOut;

/** The output of a job of kind J. */
export type JobOutOf<J extends AnyJob> = Extract<AnyJobOut, { op: J['op'] }>;

/**
 * The most work one gainers job may count: four whole splice budgets (about 5.6 s on the machine the budgets were measured
 * on, under the 7 s timeout of a measure job). The worst splice reading on the real instruments' files needs 326 M units
 * (src/measure/measure.ts, SIZING), so an honest trace reads at least 13 gain events at that worst before the ceiling,
 * and the vendor files read every one of theirs.
 */
export const GAINER_JOB_UNITS = 4 * MEASURE_LIMITS.toolBudget.splice;

export function thrownOf(e: unknown): ThrownError {
  const o = (e ?? {}) as { name?: unknown; message?: unknown; status?: unknown; code?: unknown };
  return {
    ...(typeof o.name === 'string' ? { name: o.name } : {}),
    ...(typeof o.message === 'string' ? { message: o.message } : {}),
    ...(o.name === 'ServiceError' && typeof o.status === 'number' && typeof o.code === 'string' ? { status: o.status, code: o.code } : {}),
  };
}

/** One checked measurement on the samples. `neighbors`: the trace's events (not the front), as display meters. */
export function measureCall(sor: MeasureSor, a: CheckedMeasure, neighbors: number[]): Record<string, unknown> {
  // a copy per call, as when each measurement read the events itself: no call can see another's changes
  const win = { ...('left' in a && a.left ? { left: a.left } : {}), ...('right' in a && a.right ? { right: a.right } : {}), neighbors: neighbors.slice() };
  let out: unknown;
  switch (a.tool) {
    case 'level':
      out = levelAt(sor, a.x_m);
      break;
    case 'two_point':
      out = twoPointLoss(sor, a.a_m, a.b_m);
      break;
    case 'section':
      out = sectionAttenuation(sor, a.a_m, a.b_m, { allowEvents: a.allow_events });
      break;
    case 'splice':
      out = spliceLoss(sor, a.x_m, win);
      break;
    case 'reflectance':
      out = reflectance(sor, a.x_m, win);
      break;
    case 'orl':
      out = orl(sor, a.a_m, a.b_m);
      break;
    case 'event':
      out = measureEventAt(sor, a.x_m, win);
      break;
    default:
      throw new RangeError(`measure: unknown tool ${String((a as { tool?: unknown }).tool).slice(0, 20)}`);
  }
  return out as Record<string, unknown>;
}

/** The gainers job: each position's splice loss in order, under the job's ceiling (GAINER_JOB_UNITS). */
function gainerReadings(sor: MeasureSor, neighbors: number[], xs: number[], timeMs?: number): GainerReading[] {
  let spent = 0;
  let stopped = false;
  const t0 = Date.now();
  let longestMs = 0;
  return xs.map((x): GainerReading => {
    // (a position is started only while a whole splice budget still fits: a started reading can spend all of it; and,
    // with a time for the job, only while the time left covers the longest reading so far)
    const late = timeMs !== undefined && longestMs > 0 && Date.now() - t0 + longestMs > timeMs;
    if (stopped || late || spent + MEASURE_LIMITS.toolBudget.splice > GAINER_JOB_UNITS) {
      stopped = true;
      return { ok: false, unread: true, units: 0 };
    }
    let r: GainerReading;
    const t1 = Date.now();
    try {
      const m = spliceLoss(sor, x, { neighbors: neighbors.slice() });
      r = { ok: true, lossDb: typeof m.lossDb === 'number' ? m.lossDb : null, lossSeDb: typeof m.lossSeDb === 'number' ? m.lossSeDb : null, units: measureWork.units };
    } catch {
      r = { ok: false, unread: false, units: measureWork.units };
    }
    spent += r.units;
    longestMs = Math.max(longestMs, Date.now() - t1);
    return r;
  });
}

export function runSampleJob<J extends AnyJob>(sor: MeasureSor, job: J): JobOutOf<J> {
  return runJob(sor, job) as JobOutOf<J>;
}

function runJob(sor: MeasureSor, job: AnyJob): AnyJobOut {
  if (job.op === 'gainers') return { op: 'gainers', readings: gainerReadings(sor, job.neighbors, job.xs, job.timeMs) };
  if (job.op === 'measure') {
    const outcomes = job.calls.map((c): CallOutcome => {
      try {
        const value = measureCall(sor, c, job.neighbors);
        return { ok: true, value, units: measureWork.units };
      } catch (e) {
        return { ok: false, error: thrownOf(e), units: measureWork.units };
      }
    });
    return { op: 'measure', outcomes };
  }
  throw new RangeError(`sample job: unknown op ${String((job as { op?: unknown }).op).slice(0, 20)}`);
}

// ───────────────────────────── what crosses the thread ─────────────────────────────

/**
 * The part of a parsed file the measurements read (MeasureSor in src/measure/measure.ts, which the compiler holds them
 * to), as a new plain object: the samples, their spacing and offset, the pulse width, IOR, backscatter coefficient and the
 * two wavelengths, and each key event's position and end mark. No string from the file (cable, fiber, operator, comments,
 * event comments) is in it, so file text never reaches a measure worker (non-negotiable 4) and what the worker caches is
 * the samples alone. The sample array is shared, not copied, unless it is a view over a larger buffer (a clone of a view
 * would copy the whole buffer): posting it clones exactly the samples.
 */
export function samplesOf(sor: MeasureSor): MeasureSor {
  const y = sor.data.samplesDb;
  const samplesDb = y.byteOffset === 0 && y.byteLength === y.buffer.byteLength ? y : y.slice();
  const f = sor.fixed;
  return {
    data: { samplesDb, spacingM: sor.data.spacingM, ...(sor.data.offsetM !== undefined ? { offsetM: sor.data.offsetM } : {}) },
    // the measurements read the first pulse width only
    fixed: { pulseWidthsNs: f.pulseWidthsNs.slice(0, 1), groupIndex: f.groupIndex, backscatterCoefDb: f.backscatterCoefDb, actualWavelengthNm: f.actualWavelengthNm },
    general: { wavelengthNm: sor.general.wavelengthNm },
    events: sor.events.map((e) => ({ distanceM: e.distanceM, isEnd: e.isEnd })),
  };
}

/**
 * The most work a job may count: each call's tool budget (MEASURE_LIMITS), with the 15 % a walk may run over its budget on
 * the position it had already started. What a tool stopped in its worker (its work unknown) costs the per-key work budget (measure-pool.ts).
 */
export function jobMaxUnits(job: AnyJob): number {
  if (job.op === 'gainers') return Math.ceil(GAINER_JOB_UNITS * 1.15);
  return job.calls.reduce((s, c) => s + Math.ceil(MEASURE_LIMITS.toolBudget[c.tool] * 1.15), 0);
}

/** The work a finished job counted (the sum of its calls' or its positions' units). */
export function jobUnits(out: AnyJobOut): number {
  if (out.op === 'gainers') return out.readings.reduce((s, o) => s + o.units, 0);
  return out.outcomes.reduce((s, o) => s + o.units, 0);
}

// ───────────────────────────── the worker's sample cache ─────────────────────────────

/**
 * Per measure worker: the parsed samples of the traces it measured last, by the file's sha256, so a trace's samples cross
 * the thread once and not with every request. Least recently used out first, at most `maxEntries` traces and `maxBytes`
 * (each counted as its sample array plus 1 KiB and 64 bytes per key event: it holds only `samplesOf`, the numbers the
 * measurements read, so the count is the memory). A trace bigger than the whole cache is measured and not kept.
 *
 * Content-addressed: the sha256 is the hash of the file's bytes, computed by the server at upload, and the parsed file is
 * a function of those bytes alone, so two owners who uploaded the same file hold the same samples. A job names only the
 * sha256 of an entry the main thread already read for that job's owner (the owner check happens there, before any job is
 * posted), so the cache cannot hand one owner a trace another owner uploaded unless the first holds the same bytes. The
 * fingerprint (sample count, spacing, offset, event count) is a second check that the samples are the ones the main thread
 * holds: on a mismatch the worker asks for them again.
 */
export const MEASURE_CACHE = Object.freeze({ maxBytes: 32 * 1024 * 1024, maxEntries: 32 });

export function sorFingerprint(sor: MeasureSor): string {
  const d = sor.data;
  return [d.samplesDb.length, d.spacingM, d.offsetM ?? 0, sor.events.length].join(':');
}

export function sorCacheBytes(sor: MeasureSor): number {
  return sor.data.samplesDb.byteLength + 1024 + 64 * sor.events.length;
}

export class SampleCache {
  private entries = new Map<string, { fp: string; sor: MeasureSor; bytes: number }>();
  private total = 0;

  constructor(private readonly limits: { maxBytes: number; maxEntries: number } = MEASURE_CACHE) {}

  get(sha256: string, fp: string): MeasureSor | null {
    const e = this.entries.get(sha256);
    if (!e || e.fp !== fp) return null;
    this.entries.delete(sha256);
    this.entries.set(sha256, e);
    return e.sor;
  }

  put(sha256: string, fp: string, sor: MeasureSor): void {
    const old = this.entries.get(sha256);
    if (old) {
      this.entries.delete(sha256);
      this.total -= old.bytes;
    }
    const bytes = sorCacheBytes(sor);
    if (bytes > this.limits.maxBytes) return;
    while (this.entries.size && (this.entries.size >= this.limits.maxEntries || this.total + bytes > this.limits.maxBytes)) {
      const [k, v] = this.entries.entries().next().value as [string, { bytes: number }];
      this.entries.delete(k);
      this.total -= v.bytes;
    }
    this.entries.set(sha256, { fp, sor, bytes });
    this.total += bytes;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.total };
  }
}
