/**
 * Pass / fail: a span graded against a limit profile (src/span/profiles.ts) at one wavelength.
 *
 * Per event, what it is graded as comes from a person's label first (src/trace/labels.ts), then
 * from what the trace measured:
 *   patch, launch         -> connector (the launch-end and receive-start connectors are connectors too)
 *   splice                -> splice (a reflective splice is a mechanical splice)
 *   bend                  -> held to the splice limit; over it, the fiber fails "as a bend"
 *   ghost                 -> not graded (not a real event; the span already leaves ghosts out)
 *   splitter              -> the profile's splitter loss when it has one, else not graded
 *   fault                 -> fails (a person marked it the fault), with its loss against its kind's limit
 *   end                   -> not graded (the far end)
 *   no label: reflective  -> connector; non-reflective -> splice
 * A gain (negative loss) on a one-way trace is not failed: it needs the average of both directions.
 *
 * Checks: event loss vs the limit for its kind, reflectance vs the connector kind's limit (UPC, APC,
 * multimode), each section's attenuation and the span's average attenuation vs the wavelength's limit,
 * span loss vs the loss budget, span ORL vs the minimum, launch / receive cord length vs the minimum.
 * Every check is { name, value, limit, unit, pass, why }; pass null = not graded (the why says why).
 *
 * Owner: span / pass-fail module. Pure and deterministic.
 */
import type { AnalyzedTrace, EventRole, TraceEvent, TraceEventType } from '../contract.js';
import { BSEngine } from '../engine.js';
import { attenuationLimit, modeForWavelength, sourceText, type ConnectorKind, type FiberMode, type Limit, type Profile } from './profiles.js';
import { isReflective, type Span, type SpanStep } from './span.js';
import { fmtDist as fm } from '../units.js';

export interface Check {
  name: string;
  value: number | null;
  limit: number | null;
  unit: string;
  /** true pass, false fail, null not graded */
  pass: boolean | null;
  why: string;
  eventId?: string;
  xM?: number;
  /** where the limit comes from */
  source?: string;
  /** over the limit by less than the noise of the reading: not graded, and the fiber is no PASS */
  tooNoisy?: true;
  /** reads over its limit, but on a stretch that can be the receiver recovering from a reflection: not a fail, and no pass */
  onTail?: true;
}

export type GradedAs = 'connector' | 'reference-connector' | 'splice' | 'mechanical-splice' | 'bend' | 'splitter' | 'fault' | 'not-graded';

export interface EventGrade {
  eventId: string;
  xM: number;
  role: EventRole | null;
  type: TraceEventType;
  position: 'launch-end' | 'inside' | 'receive-start';
  gradedAs: GradedAs;
  checks: Check[];
}

export interface GradeOptions {
  /** default: from the wavelength (850 / 1300 nm multimode, else single-mode) */
  fiberMode?: FiberMode;
  /** connector kind for the reflectance limit; default 'multimode' on multimode fiber, else 'upc' */
  connectorKind?: ConnectorKind;
  connectorKindByEvent?: Record<string, ConnectorKind>;
  /** the launch and receive cords are reference grade: the two end connections use the profile's reference-grade limit */
  referenceGradeCords?: boolean;
  /** span ORL measured on the trace (SorFile.eventSummary.orlDb), dB */
  orlDb?: number | null;
  /** counts for the budget from the as-built; default: counted from the events the span grades */
  /** the trace does not show where the fiber ends (cannot tell): the event at the OTDR's end marker is not graded, nor a span loss over it */
  endUnconfirmed?: boolean;
  budgetCounts?: { connectors?: number; splices?: number; splitters?: number };
  /** shortest section whose attenuation is graded, display m (default max(500 m, 20 pulse widths): shorter slopes are too noisy) */
  minSectionM?: number;
  /** far end of the fiber, display m (for the receive cord length); default trace.endM */
  farEndM?: number | null;
}

export interface GradeResult {
  profile: { id: string; name: string };
  wavelengthNm: number;
  fiberMode: FiberMode;
  connectorKind: ConnectorKind;
  /** overall fiber result: at least one check was graded and every graded check passes */
  pass: boolean;
  /** no check could be graded (for example no limits at this wavelength and no events in the span): not a PASS */
  notGraded?: true;
  /** with an expected length (gradeTrace): reaches, break, or cannot_tell (src/trace/continuity.ts) */
  continuity?: 'reaches' | 'break' | 'cannot_tell';
  summary: string;
  /** the failing checks' reasons, or one line saying why it passes */
  reasons: string[];
  /** checks that could not be graded, and cautions */
  notes: string[];
  checks: Check[];
  events: EventGrade[];
  budget: { limitDb: number; lossDb: number | null; connectors: number; splices: number; splitters: number; steps: SpanStep[] } | null;
}

const f1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const f2 = (v: number) => v.toFixed(2);

/** Over its limit by less than its own noise (2 standard errors): the reading cannot fail the fiber, and is not graded. */
const tooNoisy = (value: number, limit: number, se: number | null | undefined): boolean => value > limit && typeof se === 'number' && value - limit < 2 * se;
const TOO_NOISY = 'too noisy to grade; use more averaging or a longer pulse';

const KIND_WORD: Record<ConnectorKind, string> = { upc: 'UPC', apc: 'APC', multimode: 'multimode' };

/**
 * The event at the OTDR's end marker on a trace that does not confirm the end (GradeOptions.endUnconfirmed): very likely the
 * far end itself, whose open reflection is no connector's. An event there with a loss of its own, or a label, is graded.
 */
const unconfirmedEndAt = (e: TraceEvent, endUnconfirmed: boolean): boolean => endUnconfirmed && !e.role && e.flags.includes('otdr-end-marker') && !e.lossDb;

function gradedAsOf(e: TraceEvent, position: EventGrade['position'], refCords: boolean, endUnconfirmed: boolean): GradedAs {
  const boundary = position !== 'inside';
  const conn: GradedAs = boundary && refCords ? 'reference-connector' : 'connector';
  if (e.role === 'ghost' || e.flags.includes('possible-ghost') || e.flags.includes('ignored')) return 'not-graded';
  if (e.type === 'front') return 'not-graded';
  switch (e.role) {
    case 'patch': case 'launch': return conn;
    case 'splice': return e.reflDb !== null || e.saturated ? 'mechanical-splice' : 'splice';
    case 'bend': return 'bend';
    case 'splitter': return 'splitter';
    case 'fault': return 'fault';
    case 'end': return 'not-graded';
    default: break;
  }
  if (boundary) return conn;
  if (e.type === 'end' || unconfirmedEndAt(e, endUnconfirmed)) return 'not-graded';
  if (e.type === 'splitter') return 'splitter';
  if (e.type === 'launch' || isReflective(e)) return 'connector';
  return 'splice';
}

export function grade(t: AnalyzedTrace, span: Span, profile: Profile, wavelengthNm: number, opts: GradeOptions = {}): GradeResult {
  const lam = wavelengthNm > 0 ? wavelengthNm : t.meta.wavelengthNm;
  const mode: FiberMode = opts.fiberMode ?? modeForWavelength(lam);
  const kindDefault: ConnectorKind = opts.connectorKind ?? (mode === 'multimode' ? 'multimode' : 'upc');
  const refCords = !!opts.referenceGradeCords;
  const notes: string[] = [];
  const note = (m: string) => { if (!notes.includes(m)) notes.push(m); };
  const src = (l: Limit) => sourceText(l);
  const pv = profile.eventLossMaxDb;
  const rv = profile.reflectanceMaxDb;
  if (refCords && !pv.referenceGradeConnector) note(`${profile.name} has no reference-grade connector limit; the end connections are graded as standard connectors.`);

  const lossLimitOf = (g: GradedAs): { limit: Limit; word: string } | null => {
    switch (g) {
      case 'connector': return { limit: pv.connector, word: 'connector' };
      case 'reference-connector': return pv.referenceGradeConnector ? { limit: pv.referenceGradeConnector[mode], word: 'reference-grade end connection' } : { limit: pv.connector, word: 'connector' };
      case 'splice': return { limit: pv.splice, word: 'splice' };
      case 'mechanical-splice': return pv.mechanicalSplice ? { limit: pv.mechanicalSplice, word: 'mechanical splice' } : { limit: pv.splice, word: 'splice (mechanical splices share it)' };
      case 'bend': return { limit: pv.splice, word: 'splice' };
      case 'splitter': return pv.splitter ? { limit: pv.splitter, word: 'splitter' } : null;
      default: return null;
    }
  };

  const eventGrades: EventGrade[] = [];
  const gradeEvent = (e: TraceEvent, position: EventGrade['position']) => {
    const gAs = gradedAsOf(e, position, refCords, opts.endUnconfirmed === true);
    const checks: Check[] = [];
    const where = `${e.id} at ${fm(e.xM)}`;
    const by = e.role ? ` (labeled ${e.role})` : position === 'launch-end' ? ' (launch cable end)' : position === 'receive-start' ? ' (receive cable start)' : '';
    const engineOnly = e.flags.includes('engine-only') ? ' Found by the independent analysis only (the OTDR did not list it).' : '';
    const base = { eventId: e.id, xM: e.xM };

    // loss
    if (gAs === 'not-graded') {
      checks.push({ ...base, name: 'event loss', value: e.lossDb, limit: null, unit: 'dB', pass: null, why: `${where}${by} is not graded: ${e.role === 'ghost' || e.flags.includes('possible-ghost') ? 'a ghost, not a real event' : e.type === 'end' || e.role === 'end' ? 'the far end of the fiber' : unconfirmedEndAt(e, opts.endUnconfirmed === true) ? 'the OTDR marks the end of the fiber here, and this trace does not confirm it' : 'the front panel'}.` });
    } else if (gAs === 'fault') {
      const kind: GradedAs = isReflective(e) ? 'connector' : 'splice';
      const lim = lossLimitOf(kind)!;
      checks.push({ ...base, name: 'event loss', value: e.lossDb, limit: lim.limit.value, unit: 'dB', pass: false, source: src(lim.limit),
        why: `${where} is marked by hand as the fault${e.lossDb !== null ? ` (${f2(e.lossDb)} dB, ${e.lossDb > lim.limit.value ? 'over' : 'under'} the ${f2(lim.limit.value)} dB ${lim.word} limit)` : ''}: the fiber does not pass until it is repaired.` });
    } else if (e.lossDb === null) {
      checks.push({ ...base, name: 'event loss', value: null, limit: lossLimitOf(gAs)?.limit.value ?? null, unit: 'dB', pass: null, why: `${where}${by}: no loss measured, not graded.` });
    } else if (e.lossDb < 0) {
      checks.push({ ...base, name: 'event loss', value: e.lossDb, limit: lossLimitOf(gAs)?.limit.value ?? null, unit: 'dB', pass: null,
        why: `${where}${by} reads as a gain of ${f2(-e.lossDb)} dB. On a one-way trace that is not a real gain: the fiber after it scatters more light. Grade it from the average of shots from both ends (A to B and B to A); it is not failed on one direction.` });
      note(`Gain at ${fm(e.xM)} (${e.id}): needs a bidirectional average to grade.`);
    } else {
      const lim = lossLimitOf(gAs);
      if (!lim) {
        checks.push({ ...base, name: 'event loss', value: e.lossDb, limit: null, unit: 'dB', pass: null, why: `${where}${by}: a splitter (${f2(e.lossDb)} dB). ${profile.name} has no splitter loss, so it is not graded; add eventLossMaxDb.splitter to the job profile for the split ratio you installed.` });
        note(`Splitter at ${fm(e.xM)} not graded (no splitter loss in the profile).`);
      } else {
        const noisy = tooNoisy(e.lossDb, lim.limit.value, e.lossSeDb), pass = noisy ? null : e.lossDb <= lim.limit.value + 1e-9;
        if (noisy) note(`Loss at ${fm(e.xM)} (${e.id}) not graded: ${TOO_NOISY}.`);
        const what = noisy ? `${f2(e.lossDb)} dB reads over the ${f2(lim.limit.value)} dB ${lim.word} limit by less than the noise of the reading (+/- ${f2(2 * e.lossSeDb!)} dB): ${TOO_NOISY}` : gAs === 'bend' ? `marked by hand as a bend: ${f2(e.lossDb)} dB is ${pass ? 'under' : 'over'} the ${f2(lim.limit.value)} dB splice limit${pass ? ', so it passes, but a bend is not planned plant: find it before it gets worse' : ', so the fiber fails as a bend (look for a tight radius, a crush or ice at that spot)'}`
          : `${f2(e.lossDb)} dB ${pass ? 'is within' : 'is over'} the ${f2(lim.limit.value)} dB ${lim.word} limit${pass ? '' : gAs === 'connector' || gAs === 'reference-connector' ? ': inspect and clean both ends, then re-test' : ': re-splice it'}`;
        checks.push({ ...base, name: gAs === 'bend' ? 'bend loss' : `${lim.word.split(' (')[0]} loss`, value: e.lossDb, limit: lim.limit.value, unit: 'dB', pass, ...(noisy ? { tooNoisy: true as const } : {}), source: src(lim.limit), why: `${where}${by}, graded as a ${gAs.replace('-', ' ')}: ${what}.${engineOnly}` });
      }
    }

    // reflectance (connectors, mechanical splices and reflective faults)
    const reflGraded = gAs === 'connector' || gAs === 'reference-connector' || gAs === 'mechanical-splice' || (gAs === 'fault' && isReflective(e));
    if (reflGraded) {
      const kind = opts.connectorKindByEvent?.[e.id] ?? kindDefault;
      const isSpl = gAs === 'mechanical-splice';
      const lim: Limit = isSpl ? (mode === 'multimode' ? rv.spliceMultimode ?? rv.multimode : rv.spliceSinglemode ?? rv.upc) : rv[kind];
      const label = isSpl ? `${mode === 'multimode' ? 'multimode' : 'single-mode'} splice` : `${KIND_WORD[kind]} connector`;
      if (e.reflDb !== null) {
        const pass = e.reflDb <= lim.value + 1e-9;
        checks.push({ ...base, name: 'reflectance', value: e.reflDb, limit: lim.value, unit: 'dB', pass, source: src(lim),
          why: `${where}: reflectance ${f1(e.reflDb)} dB ${pass ? 'is at or below' : 'is above'} the ${f1(lim.value)} dB ${label} limit${pass ? '' : ': a dirty, scratched or unmated end face, or the wrong connector type (UPC mated to APC); inspect, clean and re-test'}.` });
      } else if (e.saturated) {
        checks.push({ ...base, name: 'reflectance', value: null, limit: lim.value, unit: 'dB', pass: null, source: src(lim),
          why: `${where}: the reflection saturates the receiver at this pulse, so its reflectance cannot be measured. A saturated connector inside a fiber is usually well above the ${f1(lim.value)} dB limit: inspect and clean it, and re-shoot with a shorter pulse to measure it.` });
        note(`Reflectance at ${fm(e.xM)} (${e.id}) not measurable (saturated).`);
      } else if (!isSpl) {
        checks.push({ ...base, name: 'reflectance', value: null, limit: lim.value, unit: 'dB', pass: true, source: src(lim),
          why: `${where}: no measurable reflection (it reads non-reflective, as a good APC connector does), under the ${f1(lim.value)} dB ${label} limit.` });
      }
    }
    eventGrades.push({ eventId: e.id, xM: e.xM, role: e.role ?? null, type: e.type, position, gradedAs: gAs, checks });
  };

  if (span.launchEvent && span.start.cable) gradeEvent(span.launchEvent, 'launch-end');
  else if (span.start.cable) note(`The launch cable end at ${fm(span.start.xM)} has no event, so the first connector is not graded.`);
  else note('No launch cable: the first connector is not graded.');
  for (const e of span.events) gradeEvent(e, 'inside');
  if (span.receiveEvent && span.end.cable) gradeEvent(span.receiveEvent, 'receive-start');
  else if (span.end.cable) note(`The receive cable start at ${fm(span.end.xM)} has no event, so the last connector is not graded.`);
  else note('No receive cable: the last connector is not graded.');

  // ── continuity (only a receive cable proves the light gets through the span)
  const checks: Check[] = [];
  if (span.end.cable) {
    const c = span.continuity;
    checks.push({ name: 'continuity', value: c.brokenAtM, limit: span.end.xM, unit: 'm', pass: c.ok, xM: c.brokenAtM ?? span.end.xM,
      why: c.ok ? c.note : `${c.note} Find it before grading anything else (the loss past it cannot be measured).` });
  }
  checks.push(...eventGrades.flatMap((g) => g.checks));

  // ── attenuation
  const attL = attenuationLimit(profile, lam, mode);
  const W = BSEngine.pulseWidthM(t.meta.pulseNs, t.meta.ior || 1.4682);
  const minSec = opts.minSectionM ?? Math.max(500, 20 * W);
  // (the end of the record is no end of the fiber: what the trace shows past the last reflection can be the receiver)
  // (a span that runs on past the end of the light, to a second end marker, counts the fall there as loss)
  const lightEnd = span.events.find((e) => e.type === 'end' && e.xM < span.end.xM - 2 * W);
  const tail: AnalyzedTrace['maybeTail'] = t.maybeTail ?? (lightEnd && { fromM: lightEnd.xM }), overTail = (toM: number): boolean => tail !== undefined && toM > tail.fromM + 2 * W;
  const tailWhy = tail ? `The trace past ${fm(tail.fromM)} can be the instrument recovering from the reflection there and not fiber, so this is not graded: shoot again with a longer range (1.5 to 2 times the fiber length).` : '';
  // (on a record that ends lit: a slope that only part of the section makes, by folded light or a tail, fails nothing)
  const uneven = (s: Span['sections'][number]): boolean => attL !== null && (t.events.find((e) => Math.abs(e.xM - s.toM) < 1)?.attMiddleDbPerKm ?? Infinity) <= attL.value;
  const unevenWhy = 'most of that stretch falls less than the limit, and only a part of it makes the slope (light from past the range, or the instrument recovering from a reflection), so this is not graded: shoot again with a longer range (1.5 to 2 times the fiber length).';
  // (one standard error of a section's attenuation, from the event that ends it)
  const attSe = (s: Span['sections'][number]): number | null => t.events.find((e) => Math.abs(e.xM - s.toM) < 1)?.attSeDbPerKm ?? null;
  // (the fiber before that reflection is graded on its own slope where that is clearly over the limit)
  const own = tail?.before, ownOver = attL && own && tail.fromM - own.fromM >= minSec && own.dbKm - own.offDbKm > attL.value && (own.middleDbKm ?? Infinity) > attL.value ? own : null;
  if (!attL) {
    note(`${profile.name} has no attenuation limit at ${lam} nm (${mode}): attenuation and the loss budget are not graded.`);
  } else {
    for (const s of span.sections) {
      const base = { name: 'section attenuation', unit: 'dB/km', limit: attL.value, source: src(attL), xM: s.fromM };
      const where = `${fm(s.fromM)} to ${fm(s.toM)} (${fm(s.lengthM)} long)`;
      if (s.attDbPerKm === null) { checks.push({ ...base, value: null, pass: null, why: `${where}: no attenuation measured, not graded.` }); continue; }
      if (s.lengthM < minSec) { checks.push({ ...base, value: s.attDbPerKm, pass: null, why: `${where}: shorter than ${fm(minSec)}, too short to measure attenuation reliably; not graded (it still counts in the span average and the budget).` }); continue; }
      if (s.attSource === 'median') { checks.push({ ...base, value: s.attDbPerKm, pass: null, why: `${where}: no attenuation of its own (the median of the other sections was used for the sum); not graded.` }); continue; }
      if (s.attDbPerKm > attL.value && overTail(s.toM) && ownOver && ownOver.fromM < s.toM && tail!.fromM > s.fromM + minSec) {
        checks.push({ ...base, value: ownOver.dbKm, pass: false, why: `${fm(ownOver.fromM)} to ${fm(tail!.fromM)}, the fiber before the last reflection: ${f2(ownOver.dbKm)} dB/km is over the ${f2(attL.value)} dB/km limit at ${attL.nm} nm: a macrobend, stress along the cable, or the wrong fiber type; compare with the other wavelength.` });
        continue;
      }
      if (s.attDbPerKm > attL.value && overTail(s.toM)) { checks.push({ ...base, value: s.attDbPerKm, pass: null, onTail: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km. ${tailWhy}` }); continue; }
      if (s.attDbPerKm > attL.value && uneven(s)) { checks.push({ ...base, value: s.attDbPerKm, pass: null, onTail: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km, but ${unevenWhy}` }); continue; }
      const se = attSe(s);
      if (tooNoisy(s.attDbPerKm, attL.value, se)) {
        note(`Attenuation from ${where} not graded: ${TOO_NOISY}.`);
        checks.push({ ...base, value: s.attDbPerKm, pass: null, tooNoisy: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km reads over the ${f2(attL.value)} dB/km limit by less than the noise of the reading (+/- ${f2(2 * se!)} dB/km): ${TOO_NOISY}.` });
        continue;
      }
      const pass = s.attDbPerKm <= attL.value + 1e-9;
      checks.push({ ...base, value: s.attDbPerKm, pass, why: `${where}: ${f2(s.attDbPerKm)} dB/km ${pass ? 'is within' : 'is over'} the ${f2(attL.value)} dB/km limit at ${attL.nm} nm${pass ? '' : ': a macrobend, stress along the cable, or the wrong fiber type; compare with the other wavelength'}.` });
    }
    const withAtt = span.sections.filter((s) => s.lossDb !== null);
    const len = withAtt.reduce((a, s) => a + s.lengthM, 0);
    if (len >= minSec) {
      const avg = (withAtt.reduce((a, s) => a + (s.lossDb as number), 0) / len) * 1000;
      const seAvg = withAtt.reduce((a, s) => Math.hypot(a, (attSe(s) ?? 0) * s.lengthM), 0) / len;
      const onTail = avg > attL.value && withAtt.some((s) => overTail(s.toM) || uneven(s)), noisy = !onTail && tooNoisy(avg, attL.value, seAvg), pass = onTail || noisy ? null : avg <= attL.value + 1e-9;
      checks.push({ name: 'span attenuation', value: avg, limit: attL.value, unit: 'dB/km', pass, ...(onTail ? { onTail: true as const } : noisy ? { tooNoisy: true as const } : {}), source: src(attL),
        why: onTail ? `Average over the span ${f2(avg)} dB/km. ${tailWhy || `On ${withAtt.filter(uneven).length} of its sections ${unevenWhy}`}` : noisy ? `Average over the span ${f2(avg)} dB/km reads over the ${f2(attL.value)} dB/km limit by less than the noise of the reading (+/- ${f2(2 * seAvg)} dB/km): ${TOO_NOISY}.` : `Average fiber attenuation over the span (section losses / ${f2(len / 1000)} km): ${f2(avg)} dB/km ${pass ? 'is within' : 'is over'} the ${f2(attL.value)} dB/km limit at ${attL.nm} nm.` });
    }
  }

  // ── loss budget
  let budget: GradeResult['budget'] = null;
  const b = profile.budget;
  if (b && attL) {
    const counted = eventGrades.filter((g) => g.gradedAs !== 'not-graded');
    const isConn = (g: EventGrade) => g.gradedAs === 'connector' || g.gradedAs === 'reference-connector' || (g.gradedAs === 'fault' && g.checks.some((c) => c.name === 'reflectance'));
    const isSpl = (g: EventGrade) => g.gradedAs === 'splice' || g.gradedAs === 'mechanical-splice';
    const nConn = opts.budgetCounts?.connectors ?? counted.filter(isConn).length;
    const nSpl = opts.budgetCounts?.splices ?? counted.filter(isSpl).length;
    const nSplit = opts.budgetCounts?.splitters ?? counted.filter((g) => g.gradedAs === 'splitter').length;
    const km = (span.fiberLengthM ?? span.lengthM) / 1000;
    const steps: SpanStep[] = [];
    const fiberDb = km * attL.value;
    steps.push({ step: 'Fiber allowance', value: fiberDb, unit: 'dB', note: `${km.toFixed(3)} km (${span.fiberLengthM !== null ? 'fiber length' : 'display length'}) x ${f2(attL.value)} dB/km` });
    // reference-grade end connections, when asked for and the profile has a limit
    const endConns = (span.launchEvent && span.start.cable ? 1 : 0) + (span.receiveEvent && span.end.cable ? 1 : 0);
    const refConn = refCords && pv.referenceGradeConnector && opts.budgetCounts?.connectors === undefined ? Math.min(endConns, nConn) : 0;
    const refDb = refConn ? refConn * pv.referenceGradeConnector![mode].value : 0;
    const connDb = (nConn - refConn) * b.connectorDb.value + refDb;
    steps.push({ step: 'Connector allowance', value: connDb, unit: 'dB', note: refConn ? `${nConn - refConn} x ${f2(b.connectorDb.value)} dB + ${refConn} reference-grade end connection(s) x ${f2(pv.referenceGradeConnector![mode].value)} dB` : `${nConn} x ${f2(b.connectorDb.value)} dB` });
    const splDb = nSpl * b.spliceDb.value;
    steps.push({ step: 'Splice allowance', value: splDb, unit: 'dB', note: `${nSpl} x ${f2(b.spliceDb.value)} dB` });
    let splitDb = 0;
    if (nSplit) {
      const per = b.splitterDb ?? pv.splitter;
      if (per) { splitDb = nSplit * per.value; steps.push({ step: 'Splitter allowance', value: splitDb, unit: 'dB', note: `${nSplit} x ${f2(per.value)} dB` }); }
      else note(`The span has ${nSplit} splitter(s) but ${profile.name} has no splitter allowance: the budget leaves them out, so it will read over. Add budget.splitterDb to the job profile.`);
    }
    const margin = b.marginDb?.value ?? 0;
    if (margin) steps.push({ step: 'Margin', value: margin, unit: 'dB', note: 'from the profile' });
    const limitDb = fiberDb + connDb + splDb + splitDb + margin;
    steps.push({ step: 'Loss budget', value: limitDb, unit: 'dB', note: `${f2(fiberDb)} + ${f2(connDb)} + ${f2(splDb)}${splitDb ? ` + ${f2(splitDb)}` : ''}${margin ? ` + ${f2(margin)}` : ''}` });
    const lossDb = span.loss.levelDb ?? span.loss.sumDb;
    const method = span.loss.levelDb !== null ? 'level method' : 'sum method';
    const counts = opts.budgetCounts ? 'counts from the job' : 'counts from the events on the trace';
    const ends = `${span.loss.includesLaunchConnector ? 'with' : 'without'} the launch-end connector, ${span.loss.includesReceiveConnector ? 'with' : 'without'} the receive-start connector`;
    if (lossDb === null) {
      checks.push({ name: 'span loss vs budget', value: null, limit: limitDb, unit: 'dB', pass: null, source: src(b.connectorDb), why: `The span loss could not be measured (see the span warnings), so the ${f2(limitDb)} dB budget is not graded.` });
    } else if (span.events.some((e) => unconfirmedEndAt(e, opts.endUnconfirmed === true))) {
      // (the span runs on past the marked end: its loss would count the fall at the end of the fiber as loss on it)
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, source: src(b.connectorDb), why: `The span runs past the OTDR's end marker, which this trace does not confirm as the end of the fiber, so its ${f2(lossDb)} dB is not graded against the ${f2(limitDb)} dB budget.` });
    } else if (lossDb > limitDb && overTail(span.end.xM)) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB against a ${f2(limitDb)} dB budget. ${tailWhy}` });
    } else if (lossDb > limitDb && span.sections.some((s) => s.attDbPerKm !== null && s.attDbPerKm > attL.value && uneven(s))) {
      // (the span loss is read off the same line as that section's slope)
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB against a ${f2(limitDb)} dB budget, but on one of its sections ${unevenWhy}` });
    } else if (lossDb > limitDb && lossDb - (span.loss.oneLineDb ?? 0) <= limitDb) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB is over the ${f2(limitDb)} dB budget only when the stretch right before the end is read one of two ways (the reflection at the end can bend it), so this is not graded: shoot again with a shorter pulse, or from the other end.` });
    } else {
      const se = span.loss.levelDb !== null ? span.loss.levelUncertaintyDb : null, noisy = tooNoisy(lossDb, limitDb, se);
      if (noisy) note(`Span loss not graded: ${TOO_NOISY}.`);
      const pass = noisy ? null : lossDb <= limitDb + 1e-9;
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass, ...(noisy ? { tooNoisy: true as const } : {}), source: src(b.connectorDb),
        why: noisy ? `Span loss ${f2(lossDb)} dB reads over the ${f2(limitDb)} dB budget by less than the noise of the reading (+/- ${f2(2 * se!)} dB): ${TOO_NOISY}.` : `Span loss ${f2(lossDb)} dB (${method}, ${ends}) ${pass ? 'is within' : 'is over'} the ${f2(limitDb)} dB budget (${km.toFixed(3)} km x ${f2(attL.value)} dB/km + ${nConn} connector(s) + ${nSpl} splice(s)${nSplit ? ` + ${nSplit} splitter(s)` : ''}; ${counts})${pass ? '' : ': find the events over their limits first; if none are, the fiber itself is lossy (bends, stress) or the as-built counts are wrong'}.` });
    }
    budget = { limitDb, lossDb, connectors: nConn, splices: nSpl, splitters: nSplit, steps };
  } else if (!b) {
    note(`${profile.name} has no loss budget rule: span loss is not graded against a budget.`);
  }

  // ── ORL
  if (profile.orlMinDb) {
    const orl = opts.orlDb;
    if (orl === null || orl === undefined || !Number.isFinite(orl)) {
      checks.push({ name: 'span ORL', value: null, limit: profile.orlMinDb.value, unit: 'dB', pass: null, source: src(profile.orlMinDb), why: 'No ORL measured on this trace: the ORL minimum is not graded.' });
    } else {
      const pass = orl >= profile.orlMinDb.value - 1e-9;
      checks.push({ name: 'span ORL', value: orl, limit: profile.orlMinDb.value, unit: 'dB', pass, source: src(profile.orlMinDb),
        why: `Optical return loss ${f1(orl)} dB ${pass ? 'meets' : 'is under'} the ${f1(profile.orlMinDb.value)} dB minimum${pass ? '' : ': too much light comes back; the strongest reflections in the event list are where to start (clean, reseat, or change UPC to APC)'}.` });
    }
  }

  // ── launch / receive cord length (the standard's minimum)
  if (profile.launchCordMinM) {
    const min = profile.launchCordMinM[mode];
    const front = t.events.find((e) => e.type === 'front');
    if (span.start.cable) {
      const lenL = span.start.xM - (front ? front.xM : 0);
      if (span.start.xM <= 0.5) checks.push({ name: 'launch cord length', value: null, limit: min.value, unit: 'm', pass: null, source: src(min), why: 'The launch cable was compensated on the unit (display ' + fm(0) + ' is its end), so its length is not on the trace: check it is at least ' + fm(min.value) + '.' });
      else {
        const pass = lenL >= min.value - 1e-9;
        checks.push({ name: 'launch cord length', value: lenL, limit: min.value, unit: 'm', pass, source: src(min), why: `Launch cord ${fm(lenL)} ${pass ? 'meets' : 'is shorter than'} the ${fm(min.value)} minimum for ${mode} testing${pass ? '' : ': use a longer launch cord'}.` });
      }
    }
    const farEnd = opts.farEndM ?? t.endM;
    if (span.end.cable && farEnd !== null && farEnd !== undefined) {
      const lenR = farEnd - span.end.xM;
      const pass = lenR >= min.value - 1e-9;
      checks.push({ name: 'receive cord length', value: lenR, limit: min.value, unit: 'm', pass, source: src(min), why: `Receive (tail) cord ${fm(lenR)} ${pass ? 'meets' : 'is shorter than'} the ${fm(min.value)} minimum for ${mode} testing${pass ? '' : ': use a longer receive cord'}.` });
    }
  }

  for (const w of span.warnings) if (/No launch cable|No receive cable|gain/.test(w)) continue; else note(w);

  const graded = checks.filter((c) => c.pass !== null);
  const failed = graded.filter((c) => c.pass === false);
  // Nothing graded is not a pass: "PASS: 0 checks" would tell a tech a fiber is good on no evidence.
  // A loss that reads over its limit, but too noisy to fail on, is no pass either.
  const open = failed.length === 0 ? checks.filter((c) => c.tooNoisy || c.onTail) : [];
  const notGraded = graded.length === 0 || open.length > 0;
  const pass = !notGraded && failed.length === 0;
  const reasons = open.length ? open.map((c) => c.why) : notGraded
    ? [`No check could be graded against ${profile.name} at ${lam} nm (${checks.length ? 'every check lacked a value or a limit' : 'no limits at this wavelength and no events in the span'}${notes.length ? `; ${notes.length} note(s)` : ''}): the fiber is not graded.`]
    : pass
    ? [`All ${graded.length} graded checks pass against ${profile.name} at ${lam} nm${notes.length ? ` (${notes.length} note(s): some items were not graded)` : ''}.`]
    : failed.map((c) => c.why);
  const summary = open.length ? `NOT GRADED (${profile.name}): ${open.length} loss reading${open.length > 1 ? 's' : ''} over the limit, but ${open.every((c) => c.onTail) ? 'on a stretch that can be the instrument recovering from a reflection' : TOO_NOISY}.` : notGraded
    ? `NOT GRADED: no check could be graded against ${profile.name} at ${lam} nm.`
    : pass
    ? `PASS: ${graded.length} checks against ${profile.name} at ${lam} nm.`
    : `FAIL: ${failed.length} of ${graded.length} checks fail against ${profile.name} at ${lam} nm: ${failed.slice(0, 3).map((c) => `${c.name}${c.xM !== undefined ? ' at ' + fm(c.xM) : ''} ${c.value !== null ? f2(c.value) : 'n/a'} ${c.unit}${c.limit !== null ? ' (limit ' + f2(c.limit) + ')' : ''}`).join('; ')}${failed.length > 3 ? '; ...' : ''}.`;
  return {
    profile: { id: profile.id, name: profile.name }, wavelengthNm: lam, fiberMode: mode, connectorKind: kindDefault,
    pass, ...(notGraded ? { notGraded: true as const } : {}), summary, reasons, notes, checks, events: eventGrades, budget,
  };
}
