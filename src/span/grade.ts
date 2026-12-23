/**
 * Pass / fail: a span graded against a limit profile (src/span/profiles.ts) at one wavelength.
 *
 * Per event, what it is graded as comes from a person's label first (src/trace/labels.ts), then
 * from what the trace measured:
 *   patch, launch         -> connector (the launch-end and receive-start connectors are connectors too)
 *   splice                -> splice (a reflective splice is a mechanical splice)
 *   bend                  -> held to the splice limit; over it, the fiber fails "as a bend"
 *   ghost                 -> not graded (not a real event; the span already leaves ghosts out)
 *   splitter              -> the profile's splitter loss when it has one, else not graded (only by this label, never by size)
 *   fault                 -> fails (a person marked it the fault), with its loss against its kind's limit
 *   end                   -> not graded (the far end)
 *   no label: reflective  -> connector; non-reflective -> splice, however large the drop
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
import { backscatterProofAtM, isSplitter, pulseWidthOf, unnamedDrop } from '../trace/continuity.js';
import { attenuationLimit, modeForWavelength, sourceText, type ConnectorKind, type FiberMode, type Limit, type Profile } from './profiles.js';
import { firstEventNear } from './event-near.js';
import { listedPastEnd, pastEndDoubt } from './past-end.js';
import { reflectionOf } from '../trace/reflection.js';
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
  /** the trace does not show where the fiber ends (cannot tell): the event at the OTDR's end marker is not graded, nor a span loss over it */
  endUnconfirmed?: boolean;
  /** counts for the budget from the as-built; default: counted from the events the span grades */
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
  /** true: not graded because the last event can be the end of the fiber or a connector over its limits, and the trace does not show which */
  endUnclear?: true;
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

/** Below zero by more than its noise: no fiber without an amplifier has a loss like that, so the reading is no measurement. */
const negative = (value: number, se: number): boolean => value < 0 && -value > 2 * se;
/**
 * The most a single-mode fiber can read as a gain without a listed gainer, dB: half the largest backscatter difference between
 * the single-mode types this repository simulates (vendor/engine.cjs FIBER_TYPES, legacy fiber to G.655: 1.2 to 1.3 dB at 1310,
 * 1550, 1625 and 1650 nm). It is one figure for the whole fiber: the steps at the joints add up to the step from the first fiber
 * to the last. Multimode has no such figure (the table holds one value for every core size, and a joint from 62.5 to 50 um can
 * show more), so a negative reading is graded there as any other (docs/limits.md).
 */
const FIBER_STEP_DB = 0.65;
/** What such a step does to the fitted slope of a stretch it lies in the middle of, dB/km. */
const stepSlope = (lengthM: number): number => (1.5 * FIBER_STEP_DB * 1000) / lengthM;
const NEGATIVE = 'reads negative, which a fiber cannot have';
const NEGATIVE_NEXT = 'Probably a strong reflection covers the end of the fiber; a joint to other fiber that scatters more light can also read as a gain. The fiber is not graded. Shoot again with a shorter pulse or from the other end.';

const KIND_WORD: Record<ConnectorKind, string> = { upc: 'UPC', apc: 'APC', multimode: 'multimode' };

/** How the note on an ungraded event at the OTDR's end marker starts (gradeStored puts it in the reasons). */
export const MARKED_END_NOTE = "The event at the OTDR's end marker,";
/** The samples show the event's reflection and light past it (src/trace/last-fall.ts onTheFiber): not the end of the fiber, whatever its type says. */
const LIGHT_PAST = 'light-seen-past';
/** The stretch past the event can be fiber, or the receiver's slow recovery after an open end: not decided, so no PASS and no FAIL rests on it. */
const MAYBE_PAST = 'light-maybe-past';
const NOT_LISTED = 'is not in the event list';
const NO_LOSS = 'loss at this connector not measured';
/** How the reason starts when a reflection inside the span has no loss reading. */
const UNREAD_LOSS = 'The loss of the connector at ';
/** The same for the event under the OTDR's end marker on a fiber that goes on past it. */
const MARKED_LOSS = 'The loss at the OTDR\'s end marker, ';

/** What an answer says instead of "no clear fault" (src/tools/finding.ts): a sentence, and the first next step. */
export interface GradeSays { unread?: string; says: string; step: string }
/** The first sentence of a reason without its full stop (a number's own point is not one). */
const firstOf = (r: string): string => r.split(/\.(?=\s+[A-Z(])/)[0].replace(/\.$/, '');
const capital = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);

/**
 * "No clear fault" is said only when the grade of the same trace names no fault and no doubt. Null: it names none (a PASS).
 * Else its first reason, in the grade's own words: the place that fails, what was not read, or why nothing was graded.
 */
export function gradeSays(g: Pick<GradeResult, 'pass' | 'notGraded' | 'summary' | 'reasons' | 'notes'>): GradeSays | null {
  if (g.pass) return null;
  const r = g.reasons[0] ?? g.summary;
  if (!g.notGraded) {
    // ("sor-2 at 1,532.4 m, graded as a splice: 3.36 dB is over the 0.30 dB splice limit: re-splice it.")
    const m = /^(.* (?:limit|budget|minimum)(?: at \d+ nm)?)(?: \([^)]*(?:\([^)]*\)[^)]*)*\))?: (.*)$/.exec(firstOf(r));
    const what = m ? m[1] : firstOf(r);
    return { says: `The grade of this trace is FAIL: ${what}.`, step: `No break found, but the grade is FAIL: ${what}.${m ? ` ${capital(m[2])}.` : ''}` };
  }
  const open = (what: string, step: string): GradeSays => ({ unread: what, says: `${capital(what)}, so this trace cannot say there is no fault.`, step: `No break found, but ${what}. ${step}` });
  if (r.startsWith(MARKED_LOSS)) return open(`the loss at ${r.slice(MARKED_LOSS.length).split(' (')[0]} was not read`, 'Shoot from the other end, or, well before the end of the fiber, put a cursor there on the plot and add the event by hand ("Add event at A").');
  const m = new RegExp(`^(?:On the trace, a|A) ((loss|reflection) of .* ${NOT_LISTED}), and it is over`).exec(r);
  if (m) return open(`a ${m[1]}`, m[2] === 'loss' ? 'Look at the trace there and add the event by hand.' : 'Inspect and clean the connector there, or add the event by hand.');
  // (nothing to grade against is no suspicion: said as it is, and the usual next step stays)
  if (g.summary.startsWith('NOT GRADED: no check could be graded')) {
    const nm = g.notes.map((n) => /has no attenuation limit at (\d+) nm/.exec(n)?.[1]).find(Boolean);
    const why = nm ? `There are no attenuation limits for ${nm} nm, so nothing was graded.` : 'Nothing on this trace could be graded.';
    return { says: why, step: `No break found. ${why} If service is still down, check the far-end equipment and connection, the other wavelength, and the connectors at both ends.` };
  }
  const short = /^NOT GRADED: (.*)\.$/.exec(g.summary)?.[1] ?? firstOf(r);
  const todo = r.split(/\.\s+(?=[A-Z])/).find((x) => /^(Shoot|Enter|Look|Inspect|Measure|Label)\b/.test(x)) ?? /\b(shoot again .*)$/.exec(r)?.[1];
  return { says: `The fiber is not graded: ${short}.`, step: `No break found, but the fiber is not graded: ${short}.${todo ? ` ${capital(todo.replace(/\.$/, ''))}.` : ''}` };
}

/**
 * The event at the OTDR's end marker on a trace that does not confirm the end (GradeOptions.endUnconfirmed): very likely the
 * far end itself, whose open reflection is no connector's. An event there with a loss of its own, a label, or light seen
 * past it (LIGHT_PAST) is graded.
 */
const markedEnd = (e: TraceEvent): boolean => !e.role && e.flags.includes('otdr-end-marker') && !e.lossDb;
const unconfirmedEndAt = (e: TraceEvent, endUnconfirmed: boolean): boolean => endUnconfirmed && markedEnd(e) && !e.flags.includes(LIGHT_PAST);

/** Why an event's kind is not known (reflection.ts), and the way out of a FAIL that is really a connector's. */
export const CODE_AGAINST_NUMBER = 'the OTDR calls it non-reflective but gives a reflectance, and the trace does not show clearly whether it reflects';
const MAY_BE_ANGLED = 'If this is a connector (an angled one can show no reflection), label it Connector / patch: then up to';

/** The words by which the answer tells the open end apart from the other excused readings (notHeldAgainst). */
const OPEN_END = 'very likely the open end of the fiber';

function gradedAsOf(e: TraceEvent, position: EventGrade['position'], refCords: boolean, endUnconfirmed: boolean): GradedAs {
  const boundary = position !== 'inside';
  const conn: GradedAs = boundary && refCords ? 'reference-connector' : 'connector';
  if (e.role === 'ghost' || e.flags.includes('possible-ghost') || e.flags.includes('ignored')) return 'not-graded';
  if (e.type === 'front') return 'not-graded';
  switch (e.role) {
    case 'patch': case 'launch': return conn;
    case 'splice': return isReflective(e) ? 'mechanical-splice' : 'splice';
    case 'bend': return 'bend';
    case 'splitter': return 'splitter';
    case 'fault': return 'fault';
    case 'end': return 'not-graded';
    default: break;
  }
  if (boundary) return conn;
  if (e.type === 'end' && e.flags.includes(LIGHT_PAST)) return 'connector';
  if (e.type === 'end' || unconfirmedEndAt(e, endUnconfirmed)) return 'not-graded';
  // (a splitter only by a person's label: the type is the analysis's guess from the size of the step, and a real loss looks the same)
  if (e.type === 'launch' || isReflective(e)) return 'connector';
  return 'splice';
}

export function grade(t: AnalyzedTrace, span: Span, profile: Profile, wavelengthNm: number, opts: GradeOptions = {}): GradeResult {
  const lam = wavelengthNm > 0 ? wavelengthNm : t.meta.wavelengthNm;
  const mode: FiberMode = opts.fiberMode ?? modeForWavelength(lam), oneMode = mode === 'singlemode';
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
  let doubt: string | null = null;
  const W = BSEngine.pulseWidthM(t.meta.pulseNs, t.meta.ior || 1.4682);
  // (fiber proven well past the reflection a tail is thought to start from, as behind a launch cable: that is not the open
  // end. The open end behind it has a tail of its own, from where light is last proven on)
  const provenM = t.lightProvenToM ?? -Infinity;
  const openTail = t.maybeTail && provenM > t.maybeTail.fromM + Math.max(4 * W, 50) ? { fromM: provenM + 2 * W, litPast: undefined } : t.maybeTail;
  const gradeEvent = (e0: TraceEvent, position: EventGrade['position']) => {
    const gAs = gradedAsOf(e0, position, refCords, opts.endUnconfirmed === true);
    // (an event with light past it that the OTDR marked as the end: no loss was measured there, and a zero in the table is none)
    const unread = e0.flags.includes(LIGHT_PAST) && !e0.lossDb && gAs !== 'not-graded';
    // (events too close together for a line on both sides: the analysis writes a zero there, and nobody read it)
    const noRoom = e0.lossDb === 0 && e0.flags.includes('close-events') && gAs !== 'not-graded';
    const e: TraceEvent = unread ? { ...e0, lossDb: e0.lossAcross?.lossDb ?? null, lossSeDb: e0.lossAcross?.seDb } : noRoom ? { ...e0, lossDb: null } : e0;
    if (unread && !e0.lossAcross) doubt = `The trace shows light past ${fm(e.xM)} (${e.id}), so it is a connector on the fiber and not its end, and ${NO_LOSS}: the trace beside it is too short or too noisy to read one. The fiber is not graded. Shoot again with a longer range and more averaging, or measure the loss with cursors.`;
    // (the reflection what may be the receiver's recovery starts from is very likely the fiber's own open end, and an event further on a kink in
    // the recovery: no light is shown past it)
    // (a reflection further on that proves light, the one reaching rests on: light got past this event)
    const reflectedPast = (t.lightReflectedAtM ?? -Infinity) > e.xM + W;
    const ownEnd = !e.role && !reflectedPast && !e.flags.includes(LIGHT_PAST) && openTail !== undefined && e.xM >= openTail.fromM - 2 * W, atEnd = ownEnd && e.xM <= openTail!.fromM + 2 * W;
    const OWN_END = `The trace past it can be the instrument recovering from this reflection, so it is ${OPEN_END} and not a connector: it is not failed. Shoot again with a longer range (1.5 to 2 times the fiber length); or, if the fiber ends there, enter the expected length first (if it is not given yet), then label it as the end.`;
    const IN_TAIL = `The trace past ${fm(openTail?.fromM ?? 0)} can be the instrument recovering from the reflection there and not fiber, so this is not failed. Shoot again with a longer range (1.5 to 2 times the fiber length).`;
    const checks: Check[] = [];
    const where = `${e.id} at ${fm(e.xM)}`;
    const by = e.role ? ` (labeled ${e.role})` : position === 'launch-end' ? ' (launch cable end)' : position === 'receive-start' ? ' (receive cable start)' : '';
    const engineOnly = e.flags.includes('engine-only') ? ' Found by the independent analysis only (the OTDR did not list it).' : '';
    const base = { eventId: e.id, xM: e.xM };

    // loss
    if (gAs === 'not-graded') {
      // (never left out without a word: it can be the end of the fiber or a bad connector on it)
      if (position === 'inside' && e.type !== 'end' && unconfirmedEndAt(e, opts.endUnconfirmed === true)) {
        const lim = rv[opts.connectorKindByEvent?.[e.id] ?? kindDefault].value;
        note(`${MARKED_END_NOTE} ${fm(e.xM)} (${e.id})${e.reflDb !== null ? `, ${f1(e.reflDb)} dB of reflectance${e.reflDb > lim ? `, over the ${f1(lim)} dB connector limit` : ''},` : ''} is not graded: this trace does not show whether it is the end of the fiber or an event on it.`);
      }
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
        // (a drop of a splitter's size that nobody named: say what it can be, not what to do to a splice)
        const unnamed = unnamedDrop(e) && pass === false;
        // (an angled connector can show no reflection: then the splice limit fails a good one, and only a person knows)
        const mayBeAngled = pass === false && gAs === 'splice' && !e.role && e.lossDb <= pv.connector.value + 1e-9;
        const what = noisy ? `${f2(e.lossDb)} dB reads over the ${f2(lim.limit.value)} dB ${lim.word} limit by less than the noise of the reading (+/- ${f2(2 * e.lossSeDb!)} dB): ${TOO_NOISY}` : gAs === 'bend' ? `marked by hand as a bend: ${f2(e.lossDb)} dB is ${pass ? 'under' : 'over'} the ${f2(lim.limit.value)} dB splice limit${pass ? ', so it passes, but a bend is not planned plant: find it before it gets worse' : ', so the fiber fails as a bend (look for a tight radius, a crush or ice at that spot)'}`
          : `${f2(e.lossDb)} dB ${pass ? 'is within' : 'is over'} the ${f2(lim.limit.value)} dB ${lim.word} limit${pass ? '' : gAs === 'connector' || gAs === 'reference-connector' ? ': inspect and clean both ends, then re-test' : unnamed ? ': it can be a break or another bad place, a splice or a connector; check it there' : ': re-splice it'}`;
        checks.push({ ...base, name: gAs === 'bend' ? 'bend loss' : `${lim.word.split(' (')[0]} loss`, value: e.lossDb, limit: lim.limit.value, unit: 'dB', pass, ...(noisy ? { tooNoisy: true as const } : {}), source: src(lim.limit), why: `${where}${by}${unnamed ? '' : `, graded as a ${gAs.replace('-', ' ')}`}: ${what}.${unnamed ? ' If this is a splitter, label it as one.' : ''}${mayBeAngled ? ` ${MAY_BE_ANGLED} ${f2(pv.connector.value)} dB is allowed.` : ''}${engineOnly}` });
        // (the code says splice, the number says reflection, and the samples do not tell: between the two limits nobody knows)
        if (reflectionOf(e) === 'unclear' && gAs === 'connector' && !e.role && position === 'inside' && pass && e.lossDb > pv.splice.value + 1e-9 && doubt === null) doubt = `${f2(e.lossDb)} dB at ${fm(e.xM)} (${e.id}) is over the ${f2(pv.splice.value)} dB splice limit and within the ${f2(pv.connector.value)} dB connector limit, and this file does not say which it is: ${CODE_AGAINST_NUMBER}. Label it as a splice or as a connector; the fiber is not graded without it.`;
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
    if (ownEnd) for (const c of checks) if (c.pass === false && !(atEnd && openTail!.litPast)) { c.pass = null; c.onTail = true; c.why = `${where}: ${c.name} ${f2(c.value!)} ${c.unit} would be over the ${f2(c.limit!)} ${c.unit} limit. ${atEnd ? OWN_END : IN_TAIL}`; }
    // (a listed reflection inside the span whose loss nobody read: within its reflectance limit it can still be a bad connector.
    // Not the ends of the span, and not the event at the OTDR's end marker, which is judged on the light past it, below.)
    if (position === 'inside' && (gAs === 'connector' || gAs === 'mechanical-splice') && e.lossDb === null && doubt === null && !e.flags.includes('otdr-end-marker') && e.type !== 'end') {
      doubt = `${UNREAD_LOSS}${fm(e.xM)} (${e.id}) could not be measured: the trace beside it is too short or too noisy, or another reflection is too close. The fiber is not graded. Shoot again with a shorter pulse or from the far end, or measure the loss with cursors and add the event by hand.`;
    }
    // (any event the OTDR set its end marker on while the light goes on past it: units put it on a drop over their end threshold, and
    // no loss is read there. A splitter a person labeled stays as it was, and an event by hand with a loss stands for it.)
    if (position === 'inside' && gAs !== 'not-graded' && e.lossDb === null && doubt === null && e.flags.includes('otdr-end-marker') && e.flags.includes('light-continues') && !isSplitter(e)
      && !t.events.some((m) => m.source === 'manual' && m.lossDb !== null && Math.abs(m.xM - e.xM) <= 4 * W)) {
      doubt = `${MARKED_LOSS}${fm(e.xM)} (${e.id}), was not read: the OTDR set its end mark here and gave no loss, and the fiber goes on past it. That says nothing about the event itself, good or bad, so the fiber is not graded. Shoot from the other end. If the place is well before the end of the fiber, you can also put a cursor on it on the plot and add the event by hand ("Add event at A"); the service reads its loss there.`;
    }
    eventGrades.push({ eventId: e.id, xM: e.xM, role: e.role ?? null, type: e.type, position, gradedAs: gAs, checks });
  };

  if (span.launchEvent && span.start.cable) gradeEvent(span.launchEvent, 'launch-end');
  else if (span.start.cable) note(`The launch cable end at ${fm(span.start.xM)} has no event, so the first connector is not graded.`);
  else note(`No launch cable: the first connector is not graded, and a loss in the first ${fm(span.portDeadM ?? 0)} of the fiber can go unseen (the OTDR port's dead zone).`);
  for (const e of span.events) gradeEvent(e, 'inside');
  if (span.receiveEvent && span.end.cable) gradeEvent(span.receiveEvent, 'receive-start');
  else if (span.end.cable) note(`The receive cable start at ${fm(span.end.xM)} has no event, so the last connector is not graded.`);
  else {
    // (the span ends at the event the OTDR or the analysis took as the far end: with light past it, it is a connector on the fiber)
    const last = span.end.source === 'far-end' ? t.events.find((e) => e.id === span.end.eventId) : undefined;
    if (last && last.role !== 'end' && last.flags.includes(LIGHT_PAST)) {
      gradeEvent(last, 'inside');
      note(`The fiber is taken to end at ${fm(last.xM)} (${last.id}), but the trace shows light past it: that is a connector, and the fiber after it is not graded. Check the length of this fiber.`);
    } else if (last && t.endM === null && !last.role && last.type !== 'end' && !isSplitter(last)) {
      // (no end of the fiber was found and the span stops at the last listed event: with light proven past it, it is an event
      // like any other; without, it can be the end itself, and what would fail it decides nothing)
      const past = backscatterProofAtM(t) > last.xM + Math.max(4 * pulseWidthOf(t), 50);
      gradeEvent(last, 'inside');
      const own = eventGrades[eventGrades.length - 1].checks, failed = own.filter((c) => c.pass === false), over = [...failed, ...own.filter((c) => c.tooNoisy || c.onTail)];
      if (!past) eventGrades.pop();
      note(past ? `No end of the fiber was found after ${fm(last.xM)} (${last.id}): the fiber after that event is not graded.` : 'No receive cable: the last connector is not graded.');
      if (!(past && failed.length) && (over.length || own.some((c) => c.value === null && c.pass === null))) {
        doubt = `No end of the fiber was found, and the last event in the list, ${last.id} at ${fm(last.xM)}, ${over.length ? 'reads over a limit' : 'has no loss reading'}: the trace does not show whether it is the end of the fiber or an event on it. The fiber is not graded.${over.some((c) => c.name !== 'reflectance') ? ' If it is a splitter (a 1:2 reads about 3.5 dB), label it as one.' : ''} Look at the trace there, and shoot again with a longer range and more averaging, or from the far end.`;
      }
    } else note('No receive cable: the last connector is not graded.');
    const lim = last ? rv[opts.connectorKindByEvent?.[last.id] ?? kindDefault].value : 0;
    if (last && last.role !== 'end' && last.flags.includes(MAYBE_PAST) && (last.saturated || (last.reflDb !== null && last.reflDb > lim))) {
      doubt = `The trace goes on past ${fm(last.xM)} (${last.id}) in a way that can be fiber or the instrument's own recovery after an open end. As a connector it would be over the ${f1(lim)} dB reflectance limit${last.reflDb !== null ? ` (${f1(last.reflDb)} dB)` : ''}, so the fiber is not graded. Shoot again with a longer range or from the far end; or, if the fiber ends there, enter the expected length first (if it is not given yet), then label it as the end.`;
    }
  }

  // (an event the OTDR lists past the end the span stops at, over a limit: src/span/past-end.ts)
  if (doubt === null && span.end.source === 'far-end') {
    for (const e of listedPastEnd(t, span.end.xM)) {
      const kept = notes.length;
      gradeEvent(e, 'inside');
      // (only looked at: neither its grade nor its notes go into the result)
      notes.length = kept; doubt = null;
      const over = eventGrades.pop()!.checks.filter((c) => c.pass === false || c.tooNoisy || c.onTail);
      if (over.length) { doubt = pastEndDoubt(e, span.end.xM, over.some((c) => c.name !== 'reflectance')); break; }
    }
  }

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
  const minSec = opts.minSectionM ?? Math.max(500, 20 * W);
  // (the end of the record is no end of the fiber: what the trace shows past the last reflection can be the receiver)
  // (a span that runs on past the end of the light, to a second end marker, counts the fall there as loss)
  const lightEnd = span.events.find((e) => e.type === 'end' && e.xM < span.end.xM - 2 * W);
  const tail: AnalyzedTrace['maybeTail'] = t.maybeTail ?? (lightEnd && { fromM: lightEnd.xM }), overTail = (toM: number): boolean => tail !== undefined && toM > tail.fromM + 2 * W;
  const tailWhy = tail ? `The trace past ${fm(tail.fromM)} can be the instrument recovering from the reflection there and not fiber, so this is not graded: shoot again with a longer range (1.5 to 2 times the fiber length).` : '';
  const eventNear = firstEventNear(t.events); // the event that ends a section
  // (on a record that ends lit: a slope that only part of the section makes, by folded light or a tail, fails nothing)
  const uneven = (s: Span['sections'][number]): boolean => attL !== null && (eventNear(s.toM)?.attMiddleDbPerKm ?? Infinity) <= attL.value;
  const unevenWhy = 'most of that stretch falls less than the limit, and only a part of it makes the slope (light from past the range, or the instrument recovering from a reflection), so this is not graded: shoot again with a longer range (1.5 to 2 times the fiber length).';
  // (one standard error of a section's attenuation, from the event that ends it)
  const attSe = (s: Span['sections'][number]): number | null => eventNear(s.toM)?.attSeDbPerKm ?? null;
  // (the fiber before that reflection is graded on its own slope where that is clearly over the limit)
  const own = tail?.before, ownOver = attL && own && tail.fromM - own.fromM >= minSec && own.dbKm - own.offDbKm > attL.value && (own.middleDbKm ?? Infinity) > attL.value ? own : null;
  // (over the limit only with the first stretch after the port or a reflection, where the trace can still be falling from it)
  const onlyNear = (s: Span['sections'][number]): boolean => attL !== null && s.attDbPerKm !== null && s.attDbPerKm > attL.value && s.late !== undefined && (s.late.attDbPerKm ?? 0) <= attL.value;
  const nearWhy = `only with the first ${fm(Math.max(0, ...span.sections.filter(onlyNear).map((s) => s.late!.skipM)))} after the ${span.start.cable ? 'reflection at its start' : 'OTDR port or a reflection'} counted. That can be the instrument recovering from the reflection, or a real loss there, so this is not graded: shoot again with a shorter pulse, also from the far end.`;
  // (how much of the sections' loss (dB) rests on those stretches)
  const nearDb = span.sections.reduce((a, s) => a + (onlyNear(s) ? ((s.attDbPerKm! - Math.max(0, s.late!.attDbPerKm ?? 0)) * s.lengthM) / 1000 : 0), 0);
  if (!attL) {
    note(`${profile.name} has no attenuation limit at ${lam} nm (${mode}): attenuation and the loss budget are not graded.`);
  } else {
    for (const s of span.sections) {
      const base = { name: 'section attenuation', unit: 'dB/km', limit: attL.value, source: src(attL), xM: s.fromM };
      const where = `${fm(s.fromM)} to ${fm(s.toM)} (${fm(s.lengthM)} long)`;
      if (s.attDbPerKm === null) { checks.push({ ...base, value: null, pass: null, why: `${where}: no attenuation measured, not graded.` }); continue; }
      if (s.lengthM < minSec) { checks.push({ ...base, value: s.attDbPerKm, pass: null, why: `${where}: shorter than ${fm(minSec)}, too short to measure attenuation reliably; not graded (it still counts in the span average and the budget).` }); continue; }
      if (s.attSource === 'median') { checks.push({ ...base, value: s.attDbPerKm, pass: null, why: `${where}: no attenuation of its own (the median of the other sections was used for the sum); not graded.` }); continue; }
      if (oneMode && negative(s.attDbPerKm + stepSlope(s.lengthM), s.attSeDbPerKm ?? 0)) {
        checks.push({ ...base, value: s.attDbPerKm, pass: null, why: `${where}: ${f2(s.attDbPerKm)} dB/km, no measurement of the fiber: not graded.` });
        doubt ??= `The loss of the fiber from ${fm(s.fromM)} to ${fm(s.toM)} ${NEGATIVE} (${f2(s.attDbPerKm)} dB/km). ${NEGATIVE_NEXT}`;
        continue;
      }
      if (s.attDbPerKm > attL.value && overTail(s.toM) && ownOver && ownOver.fromM < s.toM && tail!.fromM > s.fromM + minSec) {
        checks.push({ ...base, value: ownOver.dbKm, pass: false, why: `${fm(ownOver.fromM)} to ${fm(tail!.fromM)}, the fiber before the last reflection: ${f2(ownOver.dbKm)} dB/km is over the ${f2(attL.value)} dB/km limit at ${attL.nm} nm: a macrobend, stress along the cable, or the wrong fiber type; compare with the other wavelength.` });
        continue;
      }
      if (s.attDbPerKm > attL.value && overTail(s.toM)) { checks.push({ ...base, value: s.attDbPerKm, pass: null, onTail: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km. ${tailWhy}` }); continue; }
      if (s.attDbPerKm > attL.value && uneven(s)) { checks.push({ ...base, value: s.attDbPerKm, pass: null, onTail: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km, but ${unevenWhy}` }); continue; }
      if (onlyNear(s)) { checks.push({ ...base, value: s.attDbPerKm, pass: null, onTail: true, why: `${where}: ${f2(s.attDbPerKm)} dB/km is over the ${f2(attL.value)} dB/km limit ${nearWhy}` }); continue; }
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
      const avgSe = (Math.sqrt(withAtt.reduce((a, s) => a + ((s.attSeDbPerKm ?? 0) * s.lengthM) ** 2, 0)) / len), below = oneMode && negative(avg + stepSlope(len), avgSe);
      if (below) doubt ??= `The loss of the fiber ${NEGATIVE} (${f2(avg)} dB/km over the span). ${NEGATIVE_NEXT}`;
      const near = avg > attL.value && avg - (nearDb / len) * 1000 <= attL.value;
      const seAvg = withAtt.reduce((a, s) => Math.hypot(a, (attSe(s) ?? 0) * s.lengthM), 0) / len;
      const onTail = avg > attL.value && (near || withAtt.some((s) => overTail(s.toM) || uneven(s))), noisy = !onTail && tooNoisy(avg, attL.value, seAvg), pass = below || onTail || noisy ? null : avg <= attL.value + 1e-9;
      checks.push({ name: 'span attenuation', value: avg, limit: attL.value, unit: 'dB/km', pass, ...(onTail ? { onTail: true as const } : noisy ? { tooNoisy: true as const } : {}), source: src(attL),
        why: below ? `Average fiber attenuation over the span (section losses / ${f2(len / 1000)} km): ${f2(avg)} dB/km is no measurement of the fiber: not graded.` : onTail ? `Average over the span ${f2(avg)} dB/km. ${near ? `It is over the limit ${nearWhy}` : tailWhy || `On ${withAtt.filter(uneven).length} of its sections ${unevenWhy}`}` : noisy ? `Average over the span ${f2(avg)} dB/km reads over the ${f2(attL.value)} dB/km limit by less than the noise of the reading (+/- ${f2(2 * seAvg)} dB/km): ${TOO_NOISY}.` : `Average fiber attenuation over the span (section losses / ${f2(len / 1000)} km): ${f2(avg)} dB/km ${pass ? 'is within' : 'is over'} the ${f2(attL.value)} dB/km limit at ${attL.nm} nm.` });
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
    // (a gainer in the list is a real step up on a one-way trace: what it explains is no fault of the reading)
    // (the joint to the launch cable sits at the start of the span, and the loss counts it when it says "with the launch-end connector")
    const lc = span.loss.includesLaunchConnector ? span.loss.launchConnector : null, joint = lc ? lc.eventDb ?? lc.levelDb ?? 0 : 0;
    const listedGainDb = span.events.reduce((a, e) => a + (e.lossDb !== null && e.lossDb < 0 && e.role !== 'ghost' ? -e.lossDb : 0), Math.max(0, -joint));
    const spanSe = span.loss.levelDb !== null ? span.loss.levelUncertaintyDb ?? 0 : Math.sqrt(span.sections.reduce((a, s) => a + (((s.attSeDbPerKm ?? 0) * s.lengthM) / 1000) ** 2, 0));
    const counts = opts.budgetCounts ? 'counts from the job' : 'counts from the events on the trace';
    const ends = `${span.loss.includesLaunchConnector ? 'with' : 'without'} the launch-end connector, ${span.loss.includesReceiveConnector ? 'with' : 'without'} the receive-start connector`;
    if (lossDb === null) {
      checks.push({ name: 'span loss vs budget', value: null, limit: limitDb, unit: 'dB', pass: null, source: src(b.connectorDb), why: `The span loss could not be measured (see the span warnings), so the ${f2(limitDb)} dB budget is not graded.` });
    } else if (opts.endUnconfirmed === true && span.events.some((e) => markedEnd(e))) {
      // (the span runs on past the marked end: its loss would count the fall at the end of the fiber as loss on it)
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, source: src(b.connectorDb), why: `The span runs past the OTDR's end marker, which this trace does not confirm as the end of the fiber, so its ${f2(lossDb)} dB is not graded against the ${f2(limitDb)} dB budget.` });
    } else if (oneMode && negative(lossDb + Math.max(listedGainDb, FIBER_STEP_DB), spanSe)) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB (${method}, ${ends}) is no measurement of the fiber: not graded.` });
      doubt ??= `The loss of the fiber ${NEGATIVE} (${f2(lossDb)} dB over the span${listedGainDb > 0 ? `, ${f2(listedGainDb)} dB of it from gainers in the list` : ''}). ${NEGATIVE_NEXT}`;
    } else if (lossDb > limitDb && overTail(span.end.xM)) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB against a ${f2(limitDb)} dB budget. ${tailWhy}` });
    } else if (lossDb > limitDb && span.sections.some((s) => s.attDbPerKm !== null && s.attDbPerKm > attL.value && uneven(s))) {
      // (the span loss is read off the same line as that section's slope)
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB against a ${f2(limitDb)} dB budget, but on one of its sections ${unevenWhy}` });
    } else if (lossDb > limitDb && span.loss.levelDb === null && lossDb - nearDb <= limitDb) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB is over the ${f2(limitDb)} dB budget ${nearWhy}` });
    } else if (lossDb > limitDb && lossDb - (span.loss.oneLineDb ?? 0) <= limitDb) {
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass: null, onTail: true, source: src(b.connectorDb), why: `Span loss ${f2(lossDb)} dB is over the ${f2(limitDb)} dB budget only when the stretch right before the end is read one of two ways (the reflection at the end can bend it), so this is not graded: shoot again with a shorter pulse, or from the other end.` });
    } else {
      const se = span.loss.levelDb !== null ? span.loss.levelUncertaintyDb : null, noisy = tooNoisy(lossDb, limitDb, se);
      if (noisy) note(`Span loss not graded: ${TOO_NOISY}.`);
      const pass = noisy ? null : lossDb <= limitDb + 1e-9;
      checks.push({ name: 'span loss vs budget', value: lossDb, limit: limitDb, unit: 'dB', pass, ...(noisy ? { tooNoisy: true as const } : {}), source: src(b.connectorDb),
        why: noisy ? `Span loss ${f2(lossDb)} dB reads over the ${f2(limitDb)} dB budget by less than the noise of the reading (+/- ${f2(2 * se!)} dB): ${TOO_NOISY}.` : `Span loss ${f2(lossDb)} dB (${method}, ${ends}) ${pass ? 'is within' : 'is over'} the ${f2(limitDb)} dB budget (${km.toFixed(3)} km x ${f2(attL.value)} dB/km + ${nConn} connector(s) + ${nSpl} splice(s)${nSplit ? ` + ${nSplit} splitter(s)` : ''}; ${counts})${pass ? '' : ': find the events over their limits first; if none are, the fiber itself is lossy (bends, stress) or the as-built counts are wrong'}.` });
    }
    // (an event nobody knows for a splice or a connector was allowed a connector's loss: a total that holds only with that is no PASS)
    const open = opts.budgetCounts?.connectors === undefined ? counted.filter((g) => { const e = g.gradedAs === 'connector' && g.position === 'inside' && !g.role ? span.events.find((x) => x.id === g.eventId) : undefined; return !!e && reflectionOf(e) === 'unclear'; }) : [];
    const strictDb = limitDb - open.length * (b.connectorDb.value - b.spliceDb.value);
    if (open.length && doubt === null && lossDb !== null && lossDb <= limitDb + 1e-9 && lossDb > strictDb + 1e-9) doubt = `Span loss ${f2(lossDb)} dB is within the ${f2(limitDb)} dB budget only if ${open.map((g) => g.eventId).slice(0, 4).join(', ')} counts as a connector; as a splice the budget is ${f2(strictDb)} dB. This file does not say which it is: ${CODE_AGAINST_NUMBER}. Label it as a splice or as a connector; the fiber is not graded without it.`;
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
  // (every graded check passes, and the event taken as the end may be a bad connector: neither a PASS nor a FAIL)
  // (a drop the samples show and no event explains: nothing graded it, so no PASS)
  // (an event a person added there stands for it: that event is graded instead)
  const byHand = (xM: number) => t.events.some((e) => e.source === 'manual' && Math.abs(e.xM - xM) <= 4 * W);
  const u = t.unlistedLoss && !byHand(t.unlistedLoss.xM) ? t.unlistedLoss : undefined, inSpan = !!u && u.xM > span.start.xM && u.xM < span.end.xM && u.lossDb - pv.splice.value > 2 * u.seDb;
  const onTail = inSpan && openTail !== undefined && !openTail.litPast && u!.xM > openTail.fromM;
  if (inSpan && doubt === null) doubt = `A loss of about ${f1(u!.lossDb)} dB at ${fm(u!.xM)} ${NOT_LISTED}, and it is over the ${f2(pv.splice.value)} dB splice limit (${src(pv.splice)}).${onTail ? ` It can also be the instrument recovering from the strong reflection at ${fm(openTail!.fromM)}, and no loss at all: shoot again with a longer range to tell.` : ''} Look at the trace there and add the event by hand; the fiber is not graded without it.`;
  // (a reflection the samples show and no list holds: a connector nobody graded)
  const r = t.unlistedReflection && !byHand(t.unlistedReflection.xM) ? t.unlistedReflection : undefined, rLim = rv[kindDefault];
  const reflUnlisted = r && r.xM > span.start.xM && r.xM < span.end.xM && r.reflDb > rLim.value ? `a reflection of ${r.saturated ? 'at least' : 'about'} ${f1(r.reflDb)} dB at ${fm(r.xM)} ${NOT_LISTED}` : null;
  if (reflUnlisted && (doubt === null || !doubt.includes(NOT_LISTED))) doubt = `On the trace, ${reflUnlisted}, and it is over the ${f1(rLim.value)} dB ${KIND_WORD[kindDefault]} connector limit (${src(rLim)}). Inspect and clean the connector there, or add the event by hand; the fiber is not graded without it.`;
  // (a negative reading can be the only check there was: the reason is still the reading, and a break still fails the fiber)
  const undecided = doubt !== null && (pass || (graded.length === 0 && open.length === 0 && doubt.includes(NEGATIVE)));
  // (where to look comes before why the readings were not graded)
  const look = open.length > 0 && doubt !== null && doubt.includes(NOT_LISTED) ? doubt : null;
  if (doubt !== null && !undecided && look === null) note(doubt);
  const reasons = open.length ? [...(look ? [look] : []), ...open.map((c) => c.why)] : notGraded
    ? [`No check could be graded against ${profile.name} at ${lam} nm (${checks.length ? 'every check lacked a value or a limit' : 'no limits at this wavelength and no events in the span'}${notes.length ? `; ${notes.length} note(s)` : ''}): the fiber is not graded.`]
    : pass
    ? [`All ${graded.length} graded checks pass against ${profile.name} at ${lam} nm${notes.length ? ` (${notes.length} note(s): some items were not graded)` : ''}.`]
    : failed.map((c) => c.why);
  const summary = open.length ? `NOT GRADED (${profile.name}): ${open.length} ${open.some((c) => c.name === 'reflectance') ? '' : 'loss '}reading${open.length > 1 ? 's' : ''} over the limit, but ${open.every((c) => c.onTail) ? 'on a stretch that can be the instrument recovering from a reflection' : TOO_NOISY}.` : notGraded
    ? `NOT GRADED: no check could be graded against ${profile.name} at ${lam} nm.`
    : pass
    ? `PASS: ${graded.length} checks against ${profile.name} at ${lam} nm.`
    : `FAIL: ${failed.length} of ${graded.length} checks fail against ${profile.name} at ${lam} nm: ${failed.slice(0, 3).map((c) => `${c.name}${c.xM !== undefined ? ' at ' + fm(c.xM) : ''} ${c.value !== null ? f2(c.value) : 'n/a'} ${c.unit}${c.limit !== null ? ' (limit ' + f2(c.limit) + ')' : ''}`).join('; ')}${failed.length > 3 ? '; ...' : ''}.`;
  return {
    profile: { id: profile.id, name: profile.name }, wavelengthNm: lam, fiberMode: mode, connectorKind: kindDefault,
    pass: pass && !undecided, ...(notGraded || undecided ? { notGraded: true as const } : {}), ...(undecided ? { endUnclear: true as const } : {}),
    summary: undecided ? (reflUnlisted && doubt!.includes(reflUnlisted) ? `NOT GRADED: ${reflUnlisted}.` : doubt!.includes(NOT_LISTED) ? `NOT GRADED: a loss of about ${f1(u!.lossDb)} dB at ${fm(u!.xM)} ${NOT_LISTED}.` : doubt!.includes(NEGATIVE) ? `NOT GRADED: the loss of the fiber ${NEGATIVE}.` : doubt!.startsWith(UNREAD_LOSS) ? `NOT GRADED: ${doubt!.split(': ')[0].replace(UNREAD_LOSS, 'the loss of the connector at ')}.` : doubt!.startsWith(MARKED_LOSS) ? `NOT GRADED: ${doubt!.split(': ')[0].replace(MARKED_LOSS, 'the loss at the OTDR\'s end marker, ')}.` : doubt!.includes(CODE_AGAINST_NUMBER) ? `NOT GRADED: ${doubt!.startsWith('Span loss') ? 'the loss of the fiber is within its limit only if a splice is a connector' : `${doubt!.split(' is over')[0]} can be a bad splice or a good connector`}.` : doubt!.includes(NO_LOSS) ? `NOT GRADED: ${NO_LOSS}.` : 'NOT GRADED: the trace does not show whether the last event is the end of the fiber or a connector on it.') : summary,
    reasons: undecided ? [doubt!] : reasons, notes, checks, events: eventGrades, budget,
  };
}

/**
 * Why the grade of a fiber does not hold a loss or reflectance over its limit against one of its events, in a few words for the
 * answer that names the event: it excused the reading, or has no check for it. Null when the check fails, as the answer then says.
 */
export function notHeldAgainst(g: GradeResult, span: Pick<Span, 'start' | 'end'> | null, e: TraceEvent, what: 'loss' | 'reflectance'): string | null {
  const own = g.events.find((x) => x.eventId === e.id);
  const mine = (own?.checks ?? []).filter((c) => (what === 'reflectance') === (c.name === 'reflectance'));
  if (mine.some((c) => c.pass === false)) return null;
  const open = mine.find((c) => c.onTail || c.tooNoisy);
  if (open?.onTail) return open.why.includes(OPEN_END) ? 'not graded: it may be the open end of the fiber' : 'not graded: it may be the instrument recovering from a reflection';
  if (open) return 'not graded: it is over the limit by less than the noise of the reading';
  if (own?.gradedAs === 'splitter' && mine.some((c) => c.pass === null)) return 'not graded: it is labeled as a splitter';
  const passed = mine.find((c) => c.pass === true);
  if (passed) return `within the ${passed.limit!.toFixed(what === 'loss' ? 2 : 1)} dB limit the grade uses`;
  if (!span) return 'not graded: no stretch of fiber to grade was found';
  if (e.type !== 'launch' && e.xM < span.start.xM - 1) return 'not graded: this event lies before the start of the graded stretch, in the launch cable';
  if (e.type === 'launch' || e.xM <= span.start.xM + 1) return 'not graded: this event is the launch connector';
  if (Math.abs(e.xM - span.end.xM) < 1) return 'not graded: the graded stretch ends at this event';
  if (e.xM > span.end.xM) return 'not graded: this event lies past the end of the graded stretch';
  return 'not graded: the grade has no check for this event';
}
