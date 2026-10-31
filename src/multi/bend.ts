/**
 * Two-wavelength bend check: the same fiber, from the same end, at a shorter and a longer wavelength.
 *
 * Singlemode (1310 vs 1550 or 1625, 1550 vs 1625): light at the longer wavelength is less tightly
 * guided, so a macrobend or crush loses more of it; splices and connectors lose about the same at any
 * wavelength. An event whose loss at the longer wavelength exceeds the shorter one's by the threshold
 * (0.2 dB: VIAVI, VeEX and AFL all use it) is a bend; an event seen only at the longer wavelength is
 * compared against 0 dB at the shorter one (AFL), or measured there when the file is given. A trace
 * that ends earlier at the longer wavelength stops at a bend tight enough to kill it. A section whose
 * attenuation at the longer wavelength is higher than the shorter one predicts (by the datasheet
 * ratio, Corning SMF-28 Ultra) carries distributed bending (micro- or macrobends along the span).
 *
 * Multimode (850 vs 1300): the singlemode rule does not carry over. Bend loss is also larger at 1300
 * nm (Corning ClearCurve: 0.2 vs 0.5 dB for the same tight bend), but a multimode reading depends on
 * how the modes are filled: an overfilled launch loses its high-order modes at the first connector or
 * bend, mostly at 850 nm (Fluke Networks, encircled flux). So the difference must be larger (named
 * default 0.3 dB), the verdict is "bend possible", and a loss higher at 850 nm is called mode fill.
 */
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import { alignSummary, alignTraces, mapToA, mapToB, tolAt, type AlignOptions } from './align.js';
import { addStep, EPS, f1, f2, f3, fm, isReflective, sameLambda, side, usableEvents, type EventSide, type Step } from './common.js';
import { measureLossAt } from './measure.js';
import { DEFAULTS, sources, TYPICAL_ATT_DB_PER_KM, type Source } from './sources.js';

export interface BendOptions extends AlignOptions {
  /** loss(longer) - loss(shorter) that counts as a bend; default 0.2 dB singlemode, 0.3 dB multimode */
  thresholdDb?: number;
  /** default: multimode when a wavelength is under 1000 nm */
  mode?: 'singlemode' | 'multimode';
  /** section attenuation excess at the longer wavelength that is flagged (dB/km) */
  sectionExcessDbPerKm?: number;
  /** shortest section judged (m) */
  sectionMinM?: number;
  /** the parsed files: an event seen at one wavelength only is measured at the same place on the other */
  sor?: { short?: SorFile; long?: SorFile };
}

export type BendVerdict = 'macrobend' | 'bend-at-connector' | 'bend-possible' | 'no-bend' | 'higher-at-short' | 'short-only' | 'not-comparable';

export interface BendEvent {
  /** display metres on the shorter-wavelength trace */
  xM: number;
  fiberM: number;
  short: EventSide | null;
  long: EventSide | null;
  lossShortDb: number | null;
  lossLongDb: number | null;
  /** lossLongDb - lossShortDb */
  diffDb: number | null;
  /** lossLongDb / lossShortDb (when the shorter one is at least 0.02 dB) */
  ratio: number | null;
  /** seen at the longer wavelength only: the shorter value was measured on its file, or taken as 0 dB */
  longOnly: boolean;
  shortValue: 'event' | 'measured' | 'assumed-zero' | 'none';
  verdict: BendVerdict;
  work: string;
  note: string;
}

export interface BendSection {
  fromM: number;
  toM: number;
  lengthM: number;
  attShortDbPerKm: number;
  attLongDbPerKm: number;
  /** attShort x typical(long) / typical(short) */
  expectedLongDbPerKm: number;
  excessDbPerKm: number;
  /** excess x length */
  extraLossDb: number;
  flagged: boolean;
  work: string;
}

export interface BendResult {
  mode: 'singlemode' | 'multimode';
  comparable: boolean;
  wavelengthNm: { short: number; long: number };
  swapped: boolean;
  thresholdDb: number;
  thresholdSource: string;
  events: BendEvent[];
  sections: BendSection[];
  end: { shortEndM: number | null; longEndM: number | null; differenceM: number | null; verdict: 'same' | 'long-ends-early' | 'short-ends-early' | 'unknown'; note: string };
  /** candidate bend locations, most likely first */
  likely: Array<{ xM: number; fiberM: number; what: 'end-at-long' | 'event' | 'section'; diffDb: number | null; note: string }>;
  alignment: ReturnType<typeof alignSummary>;
  warnings: string[];
  steps: Step[];
  sources: Source[];
}

/** The value closest to x (the first of equal ones); undefined for an empty list. */
export function nearestValue(values: readonly number[], x: number): number | undefined {
  return values.reduce<number | undefined>((p, q) => (p === undefined || Math.abs(q - x) < Math.abs(p - x) ? q : p), undefined);
}

/** Length-weighted attenuation of a trace between two of its events (a, b], from the events' "before" slopes. */
function sectionAtt(evs: TraceEvent[], from: TraceEvent, to: TraceEvent): number | null {
  const i0 = evs.indexOf(from), i1 = evs.indexOf(to);
  if (i0 < 0 || i1 <= i0) return null;
  let acc = 0, len = 0;
  for (let i = i0 + 1; i <= i1; i++) {
    const a = evs[i].attBeforeDbPerKm;
    const d = evs[i].xM - evs[i - 1].xM;
    if (a === null || !Number.isFinite(a) || !(d > 0)) return null;
    acc += a * d; len += d;
  }
  return len > 0 ? acc / len : null;
}

/** Bend check of the same fiber and direction at two wavelengths (labeled views). Positions in the shorter trace's frame. */
export function bendCheck(shortT: AnalyzedTrace, longT: AnalyzedTrace, opts: BendOptions = {}): BendResult {
  const warnings: string[] = [];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  let ts = shortT, tl = longT, sorS = opts.sor?.short, sorL = opts.sor?.long;
  const swapped = ts.meta.wavelengthNm > tl.meta.wavelengthNm;
  if (swapped) {
    [ts, tl] = [tl, ts];
    [sorS, sorL] = [sorL, sorS];
    warn(`The traces were passed longer wavelength first; they were swapped (shorter ${ts.meta.wavelengthNm} nm, longer ${tl.meta.wavelengthNm} nm).`);
  }
  const ls = ts.meta.wavelengthNm, ll = tl.meta.wavelengthNm;
  const al = alignTraces(ts, tl, 'same', { ...opts, names: [`the ${ls} nm trace`, `the ${ll} nm trace`] });
  const steps: Step[] = [...al.steps];
  for (const w of al.warnings) warn(w);
  const mode = opts.mode ?? (Math.min(ls, ll) < 1000 ? 'multimode' : 'singlemode');
  let comparable = true;
  if (sameLambda(ls, ll)) {
    comparable = false;
    warn(`Both traces are at ${ls} nm: a bend check needs two wavelengths (1310 and 1550 or 1625 nm singlemode, 850 and 1300 nm multimode).`);
  } else if (ls < 1000 && ll > 1400) {
    // 850 nm is multimode only, 1550 / 1625 nm singlemode only (1300 / 1310 nm can be either)
    comparable = false;
    warn(`${ls} nm and ${ll} nm are a multimode and a singlemode wavelength: they cannot be shots of the same fiber, so the losses are not compared.`);
  }
  const thr = opts.thresholdDb ?? (mode === 'multimode' ? DEFAULTS.bendDeltaMmDb.value : DEFAULTS.bendDeltaSmDb.value);
  const thrSource = opts.thresholdDb !== undefined ? 'given' : mode === 'multimode' ? DEFAULTS.bendDeltaMmDb.src : DEFAULTS.bendDeltaSmDb.src;
  addStep(steps, 'Bend rule', thr, 'dB', mode === 'singlemode'
    ? `a non-reflective event is a macrobend when loss at ${ll} nm - loss at ${ls} nm >= ${f2(thr)} dB (${thrSource}); seen only at ${ll} nm: compared against 0 dB at ${ls} nm (AFL) unless measured`
    : `multimode: loss at ${ll} nm - loss at ${ls} nm >= ${f2(thr)} dB is a possible bend (${thrSource}); loss higher at ${ls} nm is mode fill, not a bend`);
  if (mode === 'multimode') warn(`Multimode (${ls} / ${ll} nm): the singlemode two-wavelength bend rule does not carry over. Bend loss is larger at 1300 nm, but a multimode reading depends on the launch (high-order modes lost at the first connector or bend, mostly at 850 nm), so verdicts are "bend possible"; confirm with an encircled-flux launch or a visual check.`);
  if (ts.meta.pulseNs !== tl.meta.pulseNs) addStep(steps, 'Pulse widths differ', null, 'ns', `${ts.meta.pulseNs} ns at ${ls} nm, ${tl.meta.pulseNs} ns at ${ll} nm: events closer than the wider pulse merge on that trace, which can change their losses`);

  const S = al.a, L = al.b;
  const events: BendEvent[] = [];
  let anyGainer = false;
  for (const p of al.pairs) {
    if (!Number.isFinite(p.xM)) continue;
    if (p.a?.type === 'end' || p.b?.type === 'end') continue; // the ends are compared below
    let lossS = p.a?.lossDb ?? null;
    let lossL = p.b?.lossDb ?? null;
    let shortValue: BendEvent['shortValue'] = p.a ? 'event' : 'none';
    const notes: string[] = [];
    const longOnly = !p.a && !!p.b;
    let shortSide: EventSide | null = p.a ? side(p.a) : null;
    let longSide: EventSide | null = p.b ? side(p.b) : null;
    if (longOnly && lossL !== null) {
      const m = sorS ? measureLossAt(sorS, p.xM) : null;
      if (m !== null) {
        lossS = m; shortValue = 'measured';
        shortSide = { eventId: 'measured', xM: p.xM, type: 'nonreflective', lossDb: m, reflDb: null, measured: true };
        notes.push(`Seen only at ${ll} nm; measured on the ${ls} nm trace at ${fm(p.xM)}: ${f3(m)} dB.`);
      } else {
        lossS = 0; shortValue = 'assumed-zero';
        notes.push(`Seen only at ${ll} nm; compared against 0 dB at ${ls} nm (no event there).`);
      }
    }
    if (!p.b && p.a && lossS !== null && sorL) {
      const m = measureLossAt(sorL, mapToB(al.map, p.xM));
      if (m !== null) {
        lossL = m;
        longSide = { eventId: 'measured', xM: mapToB(al.map, p.xM), type: 'nonreflective', lossDb: m, reflDb: null, measured: true };
        notes.push(`Seen only at ${ls} nm; measured on the ${ll} nm trace at the same place: ${f3(m)} dB.`);
      }
    }
    if ((lossS ?? 0) < 0 || (lossL ?? 0) < 0) anyGainer = true;
    let diff: number | null = null, ratio: number | null = null, verdict: BendVerdict;
    let work = '';
    if (!comparable) {
      verdict = 'not-comparable';
      work = 'not compared';
    } else if (lossS === null || lossL === null) {
      verdict = p.a && !p.b ? 'short-only' : 'not-comparable';
      work = lossS !== null ? `${f3(lossS)} dB at ${ls} nm only` : 'no loss value';
      if (verdict === 'short-only') notes.push(`Seen only at ${ls} nm: not a bend signature (a bend would show more at ${ll} nm); the ${ll} nm trace may have it under its threshold or in a dead zone.`);
    } else {
      diff = lossL - lossS;
      ratio = lossS >= 0.02 ? lossL / lossS : null;
      work = `${f3(lossL)} - ${f3(lossS)} = ${f3(diff)} dB${ratio !== null ? `; ratio ${f2(ratio)}` : ''}`;
      const refl = (p.a && (isReflective(p.a) || p.a.type === 'launch')) || (p.b && (isReflective(p.b) || p.b.type === 'launch'));
      if (diff >= thr - EPS) {
        if (mode === 'multimode') {
          verdict = 'bend-possible';
          notes.push(`Loss is ${f2(diff)} dB higher at ${ll} nm (rule ${f2(thr)} dB): a possible bend or crush. In multimode, confirm it: the reading depends on the launch.`);
        } else if (refl) {
          verdict = 'bend-at-connector';
          notes.push(`Loss is ${f2(diff)} dB higher at ${ll} nm at a reflective event: a tight bend in the patch cord, pigtail or tray at this connector (inspect and clean it too).`);
        } else {
          verdict = 'macrobend';
          notes.push(`Loss is ${f2(diff)} dB higher at ${ll} nm (rule ${f2(thr)} dB): a macrobend or crush (tight bend, pinched or crushed cable, ice), not a splice.`);
        }
      } else if (diff <= -thr + EPS) {
        verdict = 'higher-at-short';
        notes.push(mode === 'multimode'
          ? `Loss is ${f2(-diff)} dB higher at ${ls} nm: in multimode that is usually the mode fill (high-order modes lost at a connector or the first bend after an overfilled launch), not a bend.`
          : `Loss is ${f2(-diff)} dB higher at ${ls} nm: not a bend signature (bends lose more at longer wavelengths); a splice or connector, or noise.`);
      } else verdict = 'no-bend';
    }
    events.push({
      xM: p.xM, fiberM: p.xM - S.startM, short: shortSide, long: longSide, lossShortDb: lossS, lossLongDb: lossL,
      diffDb: diff, ratio, longOnly, shortValue, verdict, work, note: notes.join(' '),
    });
  }
  if (anyGainer) warn('One-way readings include the backscatter step at a fiber-type change (gainers). The difference between wavelengths still shows a bend, but for its size average both directions at each wavelength.');

  // ── sections: attenuation at the longer wavelength against what the shorter one predicts
  const sections: BendSection[] = [];
  // nearest tabulated wavelength of this mode within 15 nm (a file may say 1551 nm, or 1300 for 1310)
  const typical = (lambda: number): number | undefined => {
    const keys = mode === 'multimode' ? [850, 1300] : [1310, 1550, 1625];
    const k = nearestValue(keys, lambda);
    return k !== undefined && Math.abs(k - lambda) <= 15 ? TYPICAL_ATT_DB_PER_KM[k] : undefined;
  };
  const typS = typical(ls), typL = typical(ll);
  const excessThr = opts.sectionExcessDbPerKm ?? (mode === 'multimode' ? DEFAULTS.sectionExcessMmDbPerKm.value : DEFAULTS.sectionExcessSmDbPerKm.value);
  const minLen = opts.sectionMinM ?? DEFAULTS.sectionMinM.value;
  if (comparable && typS && typL) {
    const ratio = typL / typS;
    addStep(steps, 'Expected attenuation ratio', ratio, '', `typical ${typL} dB/km at ${ll} nm / ${typS} dB/km at ${ls} nm (${mode === 'singlemode' ? 'Corning SMF-28 Ultra' : 'Corning ClearCurve OM3/OM4'}); a section is flagged when its ${ll} nm attenuation exceeds ${ls} nm x ratio by ${f2(excessThr)} dB/km or more`);
    const evS = usableEvents(ts), evL = usableEvents(tl);
    const matched = al.pairs.filter((p) => p.a && p.b && Number.isFinite(p.xM));
    for (let i = 1; i < matched.length; i++) {
      const P = matched[i - 1], Q = matched[i];
      const len = Q.xM - P.xM;
      if (len < minLen) continue;
      const aS = sectionAtt(evS, P.a!, Q.a!), aL = sectionAtt(evL, P.b!, Q.b!);
      if (aS === null || aL === null) continue;
      const exp = aS * ratio;
      const excess = aL - exp;
      const flagged = excess >= excessThr - EPS;
      sections.push({
        fromM: P.xM, toM: Q.xM, lengthM: len, attShortDbPerKm: aS, attLongDbPerKm: aL, expectedLongDbPerKm: exp, excessDbPerKm: excess,
        extraLossDb: (excess * len) / 1000, flagged,
        work: `${f3(aL)} - ${f3(aS)} x ${f3(ratio)} = ${f3(excess)} dB/km over ${fm(len)} = ${f3((excess * len) / 1000)} dB`,
      });
    }
  } else if (comparable) {
    addStep(steps, 'Section check', null, '', `no typical attenuation for ${!typS ? ls : ll} nm in the table (1310, 1550, 1625, 850, 1300 nm): sections not judged`);
  }

  // ── ends: a bend tight enough kills the longer wavelength first
  const sEnd = S.endM, lEnd = L.endM !== null ? mapToA(al.map, L.endM) : null;
  let end: BendResult['end'] = { shortEndM: sEnd, longEndM: lEnd, differenceM: null, verdict: 'unknown', note: 'One of the traces has no end.' };
  if (sEnd !== null && lEnd !== null) {
    const d = lEnd - sEnd, tol = tolAt(al, sEnd);
    if (d < -tol) {
      const at = al.pairs.find((p) => p.a && Math.abs(p.a.xM - lEnd) <= tol && p.a.type !== 'end');
      end = { shortEndM: sEnd, longEndM: lEnd, differenceM: d, verdict: 'long-ends-early', note: `The ${ll} nm trace ends at ${fm(lEnd)}, ${fm(-d)} before the ${ls} nm trace (${fm(sEnd)}): light at the longer wavelength is lost there, the signature of a severe bend or crush${at ? ` (the ${ls} nm trace shows ${at.a!.lossDb !== null ? f2(at.a!.lossDb) + ' dB at' : 'an event at'} ${fm(at.a!.xM)})` : ''}.` };
    } else if (d > tol) {
      end = { shortEndM: sEnd, longEndM: lEnd, differenceM: d, verdict: 'short-ends-early', note: `The ${ls} nm trace ends ${fm(d)} before the ${ll} nm trace: not a bend signature; check the ${ls} nm dynamic range and end threshold.` };
    } else {
      end = { shortEndM: sEnd, longEndM: lEnd, differenceM: d, verdict: 'same', note: `Both wavelengths end at the same place (${fm(sEnd)}, difference ${fm(d)}, tolerance ${fm(tol)}).` };
    }
    addStep(steps, 'End difference (longer - shorter)', d, 'm', end.note);
  }

  const likely: BendResult['likely'] = [];
  if (end.verdict === 'long-ends-early') likely.push({ xM: lEnd as number, fiberM: (lEnd as number) - S.startM, what: 'end-at-long', diffDb: null, note: end.note });
  for (const e of events.filter((x) => x.verdict === 'macrobend' || x.verdict === 'bend-at-connector' || x.verdict === 'bend-possible').sort((p, q) => (q.diffDb ?? 0) - (p.diffDb ?? 0))) {
    likely.push({ xM: e.xM, fiberM: e.fiberM, what: 'event', diffDb: e.diffDb, note: e.note });
  }
  for (const s of sections.filter((x) => x.flagged).sort((p, q) => q.extraLossDb - p.extraLossDb)) {
    likely.push({ xM: (s.fromM + s.toM) / 2, fiberM: (s.fromM + s.toM) / 2 - S.startM, what: 'section', diffDb: s.extraLossDb, note: `Section ${fm(s.fromM)} to ${fm(s.toM)}: ${f3(s.attLongDbPerKm)} dB/km at ${ll} nm where ${f3(s.expectedLongDbPerKm)} is expected from ${ls} nm (${f2(s.extraLossDb)} dB extra): distributed bending along the span (cable pinched in a duct, ice, lashing).` });
  }
  const src = mode === 'multimode' ? sources('corningClearCurveMM', 'flukeBimmf', 'foaLoss') : sources('viaviMacrobend', 'veexThresholds', 'aflFaq', 'corningSmf28Ultra');
  return {
    mode, comparable, wavelengthNm: { short: ls, long: ll }, swapped, thresholdDb: thr, thresholdSource: thrSource,
    events, sections, end, likely, alignment: alignSummary(al), warnings, steps, sources: src,
  };
}
