/**
 * The AI second opinion: an opt-in, advisory look at the trace pictures by a vision model on the
 * Anthropic API (REVIEW_ENABLED=true, AI_PROVIDER=anthropic). It never feeds /v1/ask, the fault, the
 * verdict or the next steps (CLAUDE.md non-negotiable 8).
 *
 * One messages.create call: the cached system prompt, then a user turn with two PNG pictures drawn by
 * the code (src/report/trace-png.ts) and one text block with the code's data (file text only inside
 * untrusted_file_text), the answer constrained by output_config.format (a JSON schema). The model points
 * at positions; the code does the rest:
 *   - parse and validate (zod); one repair turn when the answer cannot be used, then invalid_output;
 *   - drop positions outside the data, snap the rest to an event (within the tolerance) or a sample,
 *     merge duplicates within the tolerance, keep at most 8;
 *   - clean the text: control characters, em dashes, every number with a distance or loss unit
 *     ("[distance removed]", "[value removed]") and the verdict words (pass, fail, verdict, in / out of spec);
 *     text that copies five words in a row from the file's text is replaced by a fixed sentence;
 *   - measure at each spot: the event's loss, or a 5-point LSA loss on the samples;
 *   - write the position in the request's unit (fmtDist), marked "approx.".
 * stop_reason refusal is status declined. Retries (withRetry) and a truncation retry run inside
 * REVIEW_DEADLINE_MS; a deadline is 504 review_timeout, a failed call 502 review_failed.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { reviewAvailable } from '../config.js';
import type { SorFile, TraceEvent } from '../contract.js';
import type { PlotImage } from '../report/trace-png.js';
import type { StoredTrace } from '../store.js';
import { compactEvent } from '../tools/compact.js';
import { findFault, GAINERS_QUEUE_MS } from '../tools/finding.js';
import { plotInputOf, renderPlotCached } from '../tools/plot.js';
import { cleanText, round, untrustedBlock } from '../tools/sanitize.js';
import { allEvents, getStored, resolutionM, sameStoredTrace, ServiceError, traceNotFound } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import { measureCalls } from '../tools/workbench.js';
import { currentUnits, fmtDist, withDefaultUnits } from '../units.js';
import { createAnthropicClient } from './anthropic.js';
import { withRetry } from './client.js';
import { TruncatedError, withBudget } from './driver.js';
import { providerErrorKind } from './loop.js';
import { buildReviewText, REPAIR_MESSAGE, REVIEW_CONFIDENCES, REVIEW_KINDS, REVIEW_SCHEMA, REVIEW_SEVERITIES, REVIEW_SYSTEM_PROMPT } from './review-prompt.js';
import type { ReviewImage, ReviewObservation, ReviewResult } from './types.js';

export const MAX_OBSERVATIONS = 8;
const MAX_EVENTS_IN_TEXT = 40;
const MIN_BUDGET = 8192;

export interface ReviewInput {
  traceId: string;
  /** expected length of the fiber past the launch cable, m: context for the code's own answer only */
  expectedLengthM?: number;
  /** return the pictures as base64 too */
  includeImage?: boolean;
}

export interface ReviewOptions {
  /** an Anthropic client (tests and the eval); default one built from the configuration */
  client?: Anthropic;
  model?: string;
  /** aborts the run (the HTTP client went away) */
  signal?: AbortSignal;
  /** told just before each call to the provider (the route audits a review that reached the provider on every path) */
  onProviderCall?: () => void;
  /** total time budget; default REVIEW_DEADLINE_MS */
  deadlineMs?: number;
  /**
   * Eval only: review this view of the trace instead of the stored one (events hidden from the list and
   * the markers), with this deterministic fault id as context (null for none).
   */
  view?: { stored: StoredTrace; faultId: string | null; verdict?: 'pass' | 'fail' | null };
}

// ───────────────────────────── validation ─────────────────────────────

const ObservationIn = z.object({
  kind: z.enum(REVIEW_KINDS),
  x_m: z.number(),
  from_m: z.number().nullable().optional(),
  to_m: z.number().nullable().optional(),
  near_event_id: z.string().max(40).nullable().optional(),
  severity: z.enum(REVIEW_SEVERITIES),
  confidence: z.enum(REVIEW_CONFIDENCES),
  check_next: z.string().max(4000),
  rationale: z.string().max(8000),
});
export const ReviewOutput = z.object({ observations: z.array(ObservationIn).max(200) });
type ObsIn = z.infer<typeof ObservationIn>;

/** (the lookbehind keeps a long run of digits and commas from being retried at every digit: linear time) */
const NUM = String.raw`(?<![\d,])[-+~]?\d[\d,]*(?:\.\d+)?`;
/** distance units (also pixels, a proxy for a distance), as symbols and as words */
const UNIT = String.raw`(?:kilomet(?:er|re)s?|met(?:er|re)s?|km|feet|foot|ft|miles?|mi|yards?|yd|pixels?|px|m)`;
/** a number with a distance unit, the unit possibly in brackets or after a hyphen: "4500 (feet)", "4500-ft" */
const DISTANCE_RE = new RegExp(String.raw`${NUM}[\s(\[-]{0,4}${UNIT}(?![\w])[)\]]?`, 'gi');
/** a number with a loss or level unit */
const VALUE_RE = new RegExp(String.raw`${NUM}\s*(?:dB\s*/\s*km|dBm|dB)(?![\w])`, 'gi');
/** verdict wording */
const VERDICT_RE = /\b(?:pass(?:es|ed|ing)?|fail(?:s|ed|ing|ures?)?|verdicts?|(?:with)?in spec(?:ification)?|out of spec(?:ification)?)\b/gi;

const ONES = 'zero|one|two|three|four|five|six|seven|eight|nine';
const TENS_UP = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million';
const NUM_WORD = String.raw`(?:${ONES}|${TENS_UP})\b`;
/** a number written in words ("four thousand five hundred", "twenty-five"), then a distance unit when one follows */
const NUMBER_WORDS_RE = new RegExp(String.raw`\b(${NUM_WORD}(?:[\s,-]{1,3}(?:and[\s,-]{1,3})?${NUM_WORD})*)(?:[\s(\[-]{1,4}(?:of\s+)?(${UNIT})(?![\w])[)\]]?)?`, 'gi');
const ONES_RE = new RegExp(String.raw`^(?:${ONES})$`, 'i');
/** how many single-digit words a run of number words has ("four five zero zero" is 4) */
const digitWords = (run: string) => run.split(/[\s,-]+/).filter((w) => ONES_RE.test(w)).length;
const TENS_UP_RE = new RegExp(String.raw`\b(?:${TENS_UP})\b`, 'i');
/** a distance unit written out after a quantity word, with no number: "about a kilometer", "a few meters", "a few dB" ("foot traffic" has none, so it stays) */
const QTY = String.raw`(?:(?:a|an|one|few|couple of|several|some|many|about|around|roughly|approximately|nearly|almost|over|under|just|only|per|each|every)\s+){1,3}`;
const BARE_UNIT_RE = new RegExp(String.raw`${QTY}\b(?:kilomet(?:er|re)s?|met(?:er|re)s?|feet|foot|miles?|yards?|decibels?|dB)\b`, 'gi');
/**
 * Digits that may stay, as the first capture group: an event id (sor-3, eng-12, man-1), a wavelength
 * (1550 nm), "event 3" / "image 2" / "panel 1", and a small count of things ("2 reflections"). Every other
 * digit run is replaced, whatever letters follow it ("4500nm").
 */
const LEFTOVER_NUM_RE = /(\b(?:sor|eng|man)-\d{1,3}\b|\b(?:850|1300|1310|1383|1490|1550|1625|1650) ?nm\b|\b(?:event|image|panel) \d{1,2}\b|\b\d{1,2} (?:reflections?|events?|markers?|steps?)\b)|\d[\d,]*(?:\.\d+)?\w*/gi;
/**
 * What the model may not conclude about the fiber or the job: the job (ticket, crew, truck, dispatch, sign-off),
 * an assessment said as a predicate ("is fine", "looks healthy", "fiber OK"), a spec said met, and "no problems"
 * or "nothing wrong". A clause that says one is dropped whole, because deleting only the word would leave
 * "close the ticket" behind. Narrow on purpose: "a fine ripple", "no fault marker" and "open the case" stay.
 * Text in other languages passes (no word list closes that): the code's own measurements are what to trust.
 */
const DISPOSITION_RE = new RegExp(
  [
    String.raw`\b(?:tickets?|work\s*orders?|incidents?|crews?|trucks?|dispatch\w*|sign[\s-]?off|jobs?)\b`,
    String.raw`\b(?:is|are|looks?|seems?|appears?|tests?)\s+(?:(?:all|quite|very|perfectly|basically|still)\s+){0,2}(?:ok|okay|fine|good|great|perfect|healthy|acceptable|alright|normal|intact|serviceable|sound|safe)\b(?!\s+(?:deal|place|way|sign))`,
    String.raw`\b(?:fib(?:er|re)|link|span|cable)\s+ok(?:ay)?\b`,
    String.raw`\b(?:criteria|requirements?|specs?|limits?)\s+(?:are\s+|is\s+)?(?:met|satisfied)\b`,
    String.raw`\b(?:no|zero|without)\s+(?:(?:further|other|more|obvious|visible|apparent|real|major|serious)\s+)?(?:problems?|issues?|faults?|defects?|damage|concerns?|worries)\b(?!\s+(?:marker|line|flag|label))`,
    String.raw`\bnothing\s+(?:is\s+|seems\s+|looks\s+)?(?:wrong|unusual|amiss|to\s+(?:worry|see|fix|do|report|check))\b`,
    String.raw`\b(?:meets?|exceeds?|satisf(?:y|ies))\s+(?:the\s+|its\s+)?(?:specs?|requirements?|limits?|standards?|criteria)\b`,
    String.raw`\bwithin\s+(?:the\s+|its\s+)?(?:limits?|tolerances?|budget|margins?)\b`,
    String.raw`\bready\s+for\s+(?:service|traffic|turn[\s-]?up)\b`,
    String.raw`\ball\s+(?:good|clear|set)\b`,
  ].join('|'),
  'i',
);

/** Drop every clause (split at , ; : . ! ?) that says a verdict or a disposition. */
export function dropDispositionClauses(input: string): string {
  const s = input.replace(/\bo\.\s?k\b\.?/gi, 'ok'); // "O.K." or "o. k." would be split into clauses at its dots
  const parts = s.split(/([,;:.!?]+\s*)/);
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    if (DISPOSITION_RE.test(parts[i])) continue;
    out += parts[i] + (parts[i + 1] ?? '');
  }
  return out;
}

/** Remove each run of whitespace that sits right before one of , . ; : ! ? (a scan, so a long run of spaces is linear). */
export function dropSpaceBeforePunct(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (!/\s/.test(s[i])) {
      out += s[i++];
      continue;
    }
    let j = i;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (j >= s.length || !',.;:!?'.includes(s[j])) out += s.slice(i, j);
    i = j;
  }
  return out;
}

/** The text between the first pair of triple backticks, minus an optional "json" tag and the whitespace after it; '' when there is no pair. */
export function fencedBody(t: string): string {
  const open = t.indexOf('```');
  if (open < 0) return '';
  const close = t.indexOf('```', open + 3);
  if (close < 0) return '';
  let a = open + 3;
  if (t.startsWith('json', a)) a += 4;
  while (a < close && /\s/.test(t[a])) a++;
  return t.slice(a, close);
}

/**
 * Clean model text for the page: no control characters or em dashes, no distances, losses or numbers (digits or
 * words, with or without a unit), no verdict or disposition. Anything it cannot place is removed, not kept:
 * when nothing readable is left the fallback text stands in. What stays is plain description and next steps,
 * event ids (sor-3) and wavelengths (1550 nm).
 * Limit, in plain words: this is a list of English words and digit patterns. A distance or a verdict in another
 * language ("cuatro mil quinientos pies") passes, and no word list closes that. The text is advisory and the
 * code's own measurements are what a person should act on (non-negotiable 8).
 */
export function cleanReviewText(v: unknown, max: number, fallback: string): string {
  let s = dropDispositionClauses(cleanText(v, max * 2));
  s = s
    .replace(DISTANCE_RE, '[distance removed]')
    .replace(VALUE_RE, '[value removed]')
    .replace(NUMBER_WORDS_RE, (m, run: string, unit?: string) => (unit ? '[distance removed]' : TENS_UP_RE.test(run) || digitWords(run) >= 3 ? '[number removed]' : m))
    .replace(BARE_UNIT_RE, '[distance removed]')
    .replace(LEFTOVER_NUM_RE, (m, keep?: string) => (keep ? m : '[number removed]'))
    .replace(VERDICT_RE, '');
  s = dropSpaceBeforePunct(s)
    .replace(/([,;:])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:!?-]+/, '')
    .replace(/[\s,;:-]+$/, '')
    .trim();
  s = cleanText(s, max);
  // Only placeholders left is no content.
  const content = s.replace(/\[(?:distance|value|number) removed\]/g, '');
  return content.replace(/[A-Za-z]/g, '').length === content.length || content.trim().length < 3 ? fallback : s;
}

const words = (t: string) => cleanText(t, 2000).toLowerCase().match(/[a-z0-9]+/g) ?? [];
const grams = (w: string[], n = 5) => {
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
};

/**
 * Does the model's text copy text from the file? Five words in a row from an untrusted field count. That
 * text is replaced by a fixed sentence: the model describes the pictures, it does not relay the file.
 */
export function quotesFileText(text: string, fileGrams: Set<string>): boolean {
  if (!fileGrams.size) return false;
  for (const g of grams(words(text))) if (fileGrams.has(g)) return true;
  return false;
}

export function fileTextGrams(fields: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const f of fields) for (const g of grams(words(String(f ?? '')))) out.add(g);
  return out;
}

const SEVERITY_RANK = { info: 0, check: 1, likely: 2 } as const;
const CONFIDENCE_RANK = { low: 0, medium: 1, high: 2 } as const;

/** The JSON object in the model's text (a fenced block or the first {...}), or why there is none. */
export function parseModelJson(text: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  const t = text.trim();
  if (!t) return { ok: false, problem: 'the answer was empty' };
  const tries = [t, fencedBody(t), t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)];
  for (const s of tries) {
    if (!s) continue;
    try {
      return { ok: true, value: JSON.parse(s) };
    } catch {
      /* next */
    }
  }
  return { ok: false, problem: 'the answer was not JSON' };
}

export interface Snapper {
  minX: number;
  maxX: number;
  tolAt(x: number): number;
  events: TraceEvent[];
  dx: number;
  x0: number;
}

/** The spots a position may snap to, and how close it must be: max of 10 m, the pulse width, 0.5% of the distance, 3 overview pixels. */
export function snapperOf(stored: StoredTrace, overviewMPerPx: number): Snapper {
  const d = stored.sor.data as SorFile['data'] & { offsetM?: number };
  const x0 = d.offsetM ?? 0;
  const n = d.samplesDb.length;
  const res = resolutionM(stored.trace) ?? 0;
  return {
    minX: Math.max(0, x0),
    maxX: x0 + Math.max(0, n - 1) * d.spacingM,
    tolAt: (x: number) => Math.max(10, res, 0.005 * Math.abs(x), 3 * overviewMPerPx),
    events: allEvents(stored.trace).filter((e) => e.type !== 'front' && Number.isFinite(e.xM)),
    dx: d.spacingM,
    x0,
  };
}

export interface CheckedObservation extends Omit<ReviewObservation, 'id' | 'display' | 'measured'> {
  event: TraceEvent | null;
  tol: number;
}

/**
 * Validate, snap, clean, merge and cap the model's observations. Pure (no measuring, no unit): the
 * caller measures and writes the display text.
 */
export function checkObservations(list: ObsIn[], sn: Snapper, fileGrams: Set<string> = new Set()): { kept: CheckedObservation[]; dropped: { count: number; reasons: Record<string, number> }; quoted: number } {
  const reasons: Record<string, number> = {};
  const drop = (why: string) => (reasons[why] = (reasons[why] ?? 0) + 1);
  let quoted = 0;
  const text = (v: string, max: number, fallback: string) => {
    if (quotesFileText(v, fileGrams)) {
      quoted++;
      return fallback;
    }
    return cleanReviewText(v, max, fallback);
  };
  const out: CheckedObservation[] = [];
  for (const o of list) {
    const x = o.x_m;
    if (!Number.isFinite(x) || x < sn.minX || x > sn.maxX) {
      drop('out_of_range');
      continue;
    }
    const tol = sn.tolAt(x);
    // Snap: the event the model named when it is near the position, else the nearest event within the tolerance, else the nearest sample.
    const named = o.near_event_id ? sn.events.find((e) => e.id.toLowerCase() === String(o.near_event_id).trim().toLowerCase()) : undefined;
    let event: TraceEvent | null = named && Math.abs(named.xM - x) <= 3 * tol ? named : null;
    if (!event) {
      let best: TraceEvent | null = null;
      for (const e of sn.events) if (Math.abs(e.xM - x) <= tol && (!best || Math.abs(e.xM - x) < Math.abs(best.xM - x))) best = e;
      event = best;
    }
    const sx = event ? event.xM : Math.min(sn.maxX, Math.max(sn.minX, sn.x0 + Math.round((x - sn.x0) / sn.dx) * sn.dx));
    const inRange = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= sn.minX && v <= sn.maxX;
    let from = inRange(o.from_m) ? o.from_m : sx - tol;
    let to = inRange(o.to_m) ? o.to_m : sx + tol;
    if (from > to) [from, to] = [to, from];
    from = Math.max(sn.minX, Math.min(from, sx));
    to = Math.min(sn.maxX, Math.max(to, sx));
    out.push({
      kind: o.kind,
      x_m: round(sx, 1)!,
      from_m: round(from, 1)!,
      to_m: round(to, 1)!,
      near_event_id: event ? event.id : null,
      severity: o.severity,
      confidence: o.confidence,
      check_next: text(o.check_next, 200, 'Look at this spot on the trace.'),
      rationale: text(o.rationale, 400, 'Something stands out at this spot in the pictures.'),
      event,
      tol,
    });
  }
  // Duplicates: two observations at the same spot (the same event, or within the tolerance) become one,
  // keeping the more severe (then the more confident) of the two.
  const merged: CheckedObservation[] = [];
  for (const o of out) {
    const i = merged.findIndex((m) => (m.near_event_id && m.near_event_id === o.near_event_id) || Math.abs(m.x_m - o.x_m) <= Math.max(m.tol, o.tol));
    if (i < 0) {
      merged.push(o);
      continue;
    }
    drop('duplicate');
    const m = merged[i];
    const better = SEVERITY_RANK[o.severity] > SEVERITY_RANK[m.severity] || (o.severity === m.severity && CONFIDENCE_RANK[o.confidence] > CONFIDENCE_RANK[m.confidence]);
    if (better) merged[i] = { ...o, from_m: Math.min(o.from_m, m.from_m), to_m: Math.max(o.to_m, m.to_m) };
    else merged[i] = { ...m, from_m: Math.min(o.from_m, m.from_m), to_m: Math.max(o.to_m, m.to_m) };
  }
  for (let i = MAX_OBSERVATIONS; i < merged.length; i++) drop('over_cap');
  const kept = merged.slice(0, MAX_OBSERVATIONS);
  return { kept, dropped: { count: Object.values(reasons).reduce((a, b) => a + b, 0), reasons }, quoted };
}

/**
 * The code's measurement at each spot: the event's loss, else a 5-point LSA loss on the samples. The losses run as one
 * measure job on the entry the review read (in a measure worker when the service has the pool: the hard timeout and the
 * key's work budget, nothing heavy on the main thread), at most MAX_OBSERVATIONS splices. A spot the splice cannot measure
 * (a dead zone, the edge of the record, or its tool stopped in its worker) has no measurement; a refusal of the pool
 * (busy, the key's caps or work budget) fails the review.
 */
async function measureAll(ctx: ServiceCtx, stored: StoredTrace, kept: CheckedObservation[], sn: Snapper): Promise<{ measured: Array<ReviewObservation['measured']>; refused: boolean }> {
  const spots = kept.filter((o) => !o.event);
  let outcomes: Awaited<ReturnType<typeof measureCalls>> = [];
  let refused = false;
  try {
    // (a short wait for a worker, as the possible-gainer check: the review holds an ask slot meanwhile)
    outcomes = spots.length ? await measureCalls(ctx, stored, spots.map((o) => ({ tool: 'splice' as const, x_m: o.x_m })), sn.events.map((e) => e.xM), GAINERS_QUEUE_MS) : [];
    // a spot that waited past it, or whose client left, is withdrawn (an entry, not a throw): refused as well
    if (outcomes.some((o) => !o.ok && o.error.code === 'measure_busy')) refused = true;
  } catch (e) {
    // the provider has answered already: a busy or rate-limited pool leaves those spots unmeasured, it does not fail the review
    if (!(e instanceof ServiceError && (e.status === 429 || e.status === 503))) throw e;
    refused = true;
  }
  let next = 0;
  const measured = kept.map((o): ReviewObservation['measured'] => {
    if (o.event) {
      const l = o.event.lossDb;
      return typeof l === 'number' && Number.isFinite(l) ? { loss_db: round(l, 2)!, method: 'event table' } : undefined;
    }
    const r = outcomes[next++];
    const loss = r && r.ok ? r.value.lossDb : undefined;
    return typeof loss === 'number' && Number.isFinite(loss) ? { loss_db: round(loss, 2)!, method: '5-point LSA' } : undefined;
  });
  return { measured, refused };
}

/** Said when the pool refused the review's own loss readings (code's words). */
export const REVIEW_UNMEASURED = "The code's own loss readings at these spots could not be made right now (the measuring service was busy or this key's share of it was used), so the observations are shown without them.";

function displayOf(o: CheckedObservation): string {
  const wide = o.to_m - o.from_m > 2.5 * o.tol;
  return wide ? `approx. ${fmtDist(o.from_m)} to ${fmtDist(o.to_m)}` : `approx. ${fmtDist(o.x_m)}`;
}

/**
 * An observation's position as plain text on the report basis: past the launch cable first, the OTDR reading
 * labeled after it; one plain number (the existing `display`) when no launch cable was detected.
 * `launchM` is the detected launch cable end on the OTDR scale (0 when none). The JSON `display` is unchanged.
 */
export function reviewWhereText(o: Pick<ReviewObservation, 'x_m' | 'from_m' | 'to_m' | 'display'>, launchM: number): string {
  if (!(launchM > 0)) return o.display;
  const wide = o.display.includes(' to ');
  if (wide) return `approx. ${fmtDist(o.from_m - launchM)} to ${fmtDist(o.to_m - launchM)} past the launch cable (the OTDR reads ${fmtDist(o.from_m)} to ${fmtDist(o.to_m)})`;
  return `approx. ${fmtDist(o.x_m - launchM)} past the launch cable (the OTDR reads ${fmtDist(o.x_m)})`;
}

// ───────────────────────────── the request ─────────────────────────────

const panelOut = (p: PlotImage['panels'][number]) => ({
  panel: p.name,
  x_left_m: round(p.x0M, 1),
  x_right_m: round(p.x1M, 1),
  px_left: p.px0,
  px_right: p.px1,
  m_per_px: round(p.mPerPx, 3),
  db_top: p.dbTop,
  db_bottom: p.dbBottom,
});

function reviewData(stored: StoredTrace, faultId: string | null, verdict: 'pass' | 'fail' | null, overview: PlotImage, ends: PlotImage, sn: Snapper): Record<string, unknown> {
  const t = stored.trace;
  const m = t.meta;
  const events = (t.events ?? []).slice(0, MAX_EVENTS_IN_TEXT).map(compactEvent);
  const fault = faultId ? (t.events ?? []).find((e) => e.id === faultId) : undefined;
  const eventNotes = (stored.sor.events ?? []).map((e) => cleanText(e.comment, 60)).filter(Boolean).slice(0, 12).join(' | ');
  return {
    facts: {
      wavelength_nm: m.wavelengthNm,
      pulse_ns: m.pulseNs,
      ior_in_file: round(m.ior, 5),
      range_m: round(m.rangeM, 0),
      spacing_m: round(m.spacingM, 3),
      averages: m.averages,
      averaging_time_s: m.averagingTimeS,
      end_m: round(t.endM, 1),
      total_loss_db: round(t.totalLossDb, 2),
      noise_floor_db: round(t.noiseFloorDb, 1),
      launch: { detected: !!t.launch?.detected, x_m: round(t.launch?.xM ?? null, 1) },
      x_m_allowed: { from: round(sn.minX, 1), to: round(sn.maxX, 1) },
    },
    events,
    ...((t.events ?? []).length > events.length ? { events_omitted: (t.events ?? []).length - events.length } : {}),
    ...(t.labels?.length ? { marked_by_hand: t.labels.map((l) => ({ event_id: l.eventId, as: l.role })) } : {}),
    code_answer: {
      note: "The code's own answer, for context only. Do not repeat it, judge it or give a verdict.",
      fault_event_id: faultId,
      fault_type: fault?.type ?? null,
      fault_x_m: fault ? round(fault.xM, 1) : null,
      result: verdict,
    },
    pictures: { overview: panelOut(overview.panels[0]), ends: ends.panels.map(panelOut) },
    untrusted_file_text: untrustedBlock(
      { file_name: stored.fileName, cable_id: m.cableId, fiber_id: m.fiberId, location_a: m.locationA, location_b: m.locationB, operator: m.operator, comment: m.comment, event_notes: eventNotes },
      120,
    ),
  };
}

const b64 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('base64');

/** POST /v1/traces/:id/review and `bsx review`. Throws ServiceError 409 review_unavailable, 404, 502, 504. */
export function reviewTrace(ctx: ServiceCtx, input: ReviewInput, opts: ReviewOptions = {}): Promise<ReviewResult> {
  return withDefaultUnits(ctx.config.defaultUnits, () => reviewIn(ctx, input, opts));
}

async function reviewIn(ctx: ServiceCtx, input: ReviewInput, opts: ReviewOptions): Promise<ReviewResult> {
  const t0 = Date.now();
  const avail = reviewAvailable(ctx.config);
  if (!avail.available) throw new ServiceError(409, 'review_unavailable', `The AI second opinion is not available here (${avail.reason}).`);
  const stored = opts.view?.stored ?? (await getStored(ctx, input.traceId));
  let faultId: string | null = null;
  let verdict: 'pass' | 'fail' | null = null;
  if (opts.view) {
    faultId = opts.view.faultId;
    verdict = opts.view.verdict ?? null;
  } else {
    try {
      const f = await findFault(ctx, { traceId: stored.id, expectedLengthM: input.expectedLengthM, stored });
      faultId = f.fault.event.id;
      verdict = f.grade ? (f.grade.pass ? 'pass' : 'fail') : null;
    } catch (err) {
      if (err instanceof ServiceError && err.status === 400) throw err;
    }
  }

  const plot = plotInputOf(stored, faultId);
  const [overview, ends] = await Promise.all([renderPlotCached(stored, plot, 'overview'), renderPlotCached(stored, plot, 'ends')]);
  const sn = snapperOf(stored, overview.panels[0].mPerPx);
  const user: Anthropic.ContentBlockParam[] = [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(overview.png) } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(ends.png) } },
    { type: 'text', text: buildReviewText(reviewData(stored, faultId, verdict, overview, ends, sn)) },
  ];

  const cfg = ctx.config.ai;
  const model = opts.model ?? cfg.review.model;
  const client = opts.client ?? createAnthropicClient(ctx.config);
  const deadlineMs = opts.deadlineMs ?? cfg.review.deadlineMs;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: user }];
  const usage = { input_tokens: 0, output_tokens: 0, model_calls: 0 };

  const call = async (): Promise<Anthropic.Message> =>
    withRetry(
      () =>
        withBudget(Math.max(MIN_BUDGET, cfg.maxOutputTokens), async (budget) => {
          const msg = await client.messages.create(
            {
              model,
              max_tokens: budget,
              system: [{ type: 'text', text: REVIEW_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
              messages,
              thinking: { type: 'adaptive' },
              output_config: { effort: cfg.review.effort, format: { type: 'json_schema', schema: REVIEW_SCHEMA } },
            },
            { signal, timeout: deadlineMs },
          );
          usage.model_calls++;
          const u = msg.usage;
          usage.input_tokens += (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
          usage.output_tokens += u?.output_tokens ?? 0;
          return { msg, truncated: msg.stop_reason === 'max_tokens' };
        }).then((r) => r.msg),
      { retries: cfg.retries, signal },
    );

  const fail = (err: unknown): never => {
    if (deadline.aborted) throw new ServiceError(504, 'review_timeout', `The AI second opinion took longer than ${Math.round(deadlineMs / 1000)} s.`);
    if (opts.signal?.aborted) throw new ServiceError(499, 'client_closed', 'The client went away.');
    // the status only: the provider's own error text is not passed on; the log gets its kind (providerErrorKind)
    const status = (err as { status?: number }).status;
    const e = new ServiceError(502, 'review_failed', `The AI second opinion failed${status ? ` (HTTP ${status})` : ''}.`);
    e.logFields = { provider_error: providerErrorKind(err) };
    throw e;
  };

  const result = (status: ReviewResult['status'], observations: ReviewObservation[], dropped: ReviewResult['dropped']): ReviewResult => {
    const images: ReviewImage[] = [overview, ends].map((im) => ({ view: im.view, w: im.w, h: im.h, sha256: im.sha256, ...(input.includeImage ? { png_base64: b64(im.png) } : {}) }));
    return { trace_id: stored.id, advisory: true, title: 'AI second opinion', status, model, units: currentUnits(), observations, dropped, images, usage, latency_ms: Date.now() - t0 };
  };

  let parsed: z.infer<typeof ReviewOutput> | null = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    // Immediately before anything about the trace goes out: it must still be there (SECURITY.md: a delete removes it at
    // once). A review whose trace was deleted or expired since its route read it sends nothing and answers 404.
    if (!sameStoredTrace(stored, await ctx.repo.get(ctx.principal, stored.id))) throw traceNotFound(ctx, stored.id);
    let msg: Anthropic.Message;
    try {
      opts.onProviderCall?.();
      msg = await call();
    } catch (err) {
      if (err instanceof TruncatedError) return result('invalid_output', [], { count: 0, reasons: {} });
      return fail(err);
    }
    if (msg.stop_reason === 'refusal') return result('declined', [], { count: 0, reasons: {} });
    const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const j = parseModelJson(text);
    let problem: string;
    if (j.ok) {
      const v = ReviewOutput.safeParse(j.value);
      if (v.success) {
        parsed = v.data;
        break;
      }
      problem = 'it did not match the schema: ' + v.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'answer'} ${i.message}`).join('; ');
    } else problem = j.problem;
    // An answer with no text (empty content, or thinking only) cannot be re-sent as an assistant turn: the API
    // rejects an assistant message without text, which would turn invalid output into a 502. No repair then.
    if (!text.trim()) break;
    if (attempt === 0) {
      // One repair turn: the answer as returned (append-only), then what was wrong with it.
      messages.push({ role: 'assistant', content: msg.content as Anthropic.ContentBlockParam[] });
      messages.push({ role: 'user', content: REPAIR_MESSAGE(cleanText(problem, 200)) });
    }
  }
  if (!parsed) return result('invalid_output', [], { count: 0, reasons: {} });

  const m = stored.trace.meta;
  const fileGrams = fileTextGrams([stored.fileName, m.cableId, m.fiberId, m.locationA, m.locationB, m.operator, m.comment, ...(stored.sor.events ?? []).map((e) => e.comment)]);
  const { kept, dropped } = checkObservations(parsed.observations, sn, fileGrams);
  const meas = await measureAll(ctx, stored, kept, sn);
  const observations: ReviewObservation[] = kept.map((o, i) => {
    const measured = meas.measured[i];
    return {
      id: `ai-${i + 1}`,
      kind: o.kind,
      x_m: o.x_m,
      from_m: o.from_m,
      to_m: o.to_m,
      near_event_id: o.near_event_id,
      display: displayOf(o),
      severity: o.severity,
      confidence: o.confidence,
      check_next: o.check_next,
      rationale: o.rationale,
      ...(measured ? { measured } : {}),
    };
  });
  const out = result(observations.length ? 'ok' : 'nothing_found', observations, dropped);
  return meas.refused ? { ...out, warnings: [...(out.warnings ?? []), REVIEW_UNMEASURED] } : out;
}
