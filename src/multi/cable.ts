/**
 * Whole-cable batch: many fibers of one cable, one row per trace, then what the fibers say together.
 *
 *  clusters   several fibers ending (or showing a large loss) at the same distance from their fiber
 *             start, within tolerance, short of the expected length: a cable cut or damage there
 *  outliers   fibers that differ from the rest: a lone short fiber, a lone large loss, a total loss or
 *             event count far from the others at the same wavelength
 *
 * Distances are compared from each fiber's start (launch cable end, or the front panel), converted to
 * one IOR per wavelength, so shots with different launch cables line up. The expected length is the
 * fiber length from the fiber start (display metres); without it, the longest group of fibers is taken
 * to reach the far end (and a warning says so). Pass / fail is left null for the pass/fail module.
 */
import type { AnalyzedTrace, TraceEvent } from '../contract.js';
import { cleanText } from '../tools/sanitize.js';
import { addStep, countsAsConnector, EPS, f1, f2, fm, mad, median, shotInfo, traceRef, usableEvents, type ShotInfo, type Step } from './common.js';
import { DEFAULTS } from './sources.js';
import { continuityOf, noEndShortfall, recordEndsLit, recordsAllowanceM } from '../trace/continuity.js';

export interface CableOptions {
  /** expected fiber length from the fiber start (display metres), e.g. from the as-built */
  expectedLengthM?: number;
  /** base clustering tolerance (m) instead of max(2 W, 5 m, 2 dx) over the batch */
  tolM?: number;
  /** loss that counts as damage when several fibers show it at one place (dB) */
  largeLossDb?: number;
  /** fibers needed for a cluster (default 2) */
  minFibers?: number;
}

export interface CableRow {
  index: number;
  traceId: string;
  /** from the file (cleaned); '#<index>' when the file has none */
  fiberId: string;
  cableId: string;
  wavelengthNm: number;
  pulseNs: number;
  /** display metres of the fiber start and the end; length = end - start, IOR-converted within the wavelength */
  startM: number;
  endM: number | null;
  lengthM: number | null;
  totalLossDb: number | null;
  worstEvent: { eventId: string; xM: number; fiberM: number; lossDb: number; type: TraceEvent['type'] } | null;
  eventCount: number;
  status: 'reaches-end' | 'short' | 'long' | 'no-end' | 'unknown';
  /** a short fiber's break the trace cannot place closer than a stretch: display m, the shot's +/- at each side (set by src/tools/workbench.ts cable) */
  /** the OTDR marked the end (endM, lengthM) and the trace does not show it: how far it shows light, past the start of the fiber */
  lightToM?: number;
  rangeFromM?: number;
  rangeToM?: number;
  /** where the expected length ends on this trace's own scale (display m: its launch cable end plus the length, converted to this trace's IOR); the one end the status and the range are both judged at */
  expectedEndM?: number;
  /** filled by the pass/fail module */
  passFail: null;
  flags: string[];
}

export interface ClusterFiber { index: number; traceId: string; fiberId: string; what: 'end' | 'loss'; fiberM: number; displayM: number; lossDb: number | null; eventId: string | null }

export interface CableCluster {
  kind: 'cut' | 'damage' | 'cut-and-damage';
  /** median distance from the fiber start (m) and the spread of the fibers in it */
  fiberM: number;
  spreadM: number;
  toleranceM: number;
  shortOfExpectedM: number | null;
  fiberCount: number;
  fibers: ClusterFiber[];
  note: string;
}

export interface CableOutlier { index: number; traceId: string; fiberId: string; metric: 'length' | 'worst-event' | 'total-loss' | 'event-count'; value: number | null; reference: number | null; note: string }

export interface CableSummary {
  traces: number;
  fibers: number;
  cableIds: string[];
  wavelengthsNm: number[];
  expected: { lengthM: number | null; how: 'given' | 'longest-group' | 'none'; toleranceM: number | null };
  rows: CableRow[];
  clusters: CableCluster[];
  outliers: CableOutlier[];
  warnings: string[];
  steps: Step[];
}

interface Pt { row: CableRow; what: 'end' | 'loss'; fiberM: number; displayM: number; lossDb: number | null; eventId: string | null }

/** Summary of many traces of one cable (labeled views). */
export function cableSummary(traces: AnalyzedTrace[], opts: CableOptions = {}): CableSummary {
  const steps: Step[] = [];
  const warnings: string[] = [];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  const largeLoss = opts.largeLossDb ?? DEFAULTS.largeLossDb.value;
  const connMax = DEFAULTS.connectorMaxDb.value;
  const minFibers = Math.max(2, opts.minFibers ?? 2);
  const infos: ShotInfo[] = traces.map((t, i) => shotInfo(t, traceRef(t, i)));

  // one IOR per wavelength (the most common), so every fiber's distances are on one scale
  const refIor = new Map<number, number>();
  for (const lam of [...new Set(infos.map((s) => Math.round(s.wavelengthNm)))]) {
    const iors = infos.filter((s) => Math.round(s.wavelengthNm) === lam).map((s) => Math.round(s.ior * 1e4) / 1e4);
    const counts = new Map<number, number>();
    for (const v of iors) counts.set(v, (counts.get(v) ?? 0) + 1);
    const ref = [...counts.entries()].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0];
    refIor.set(lam, ref);
    if (counts.size > 1) warn(`The traces at ${lam} nm were taken with ${counts.size} different IOR settings; distances are converted to ${ref.toFixed(4)}.`);
  }
  const scaleOf = (s: ShotInfo) => s.ior / (refIor.get(Math.round(s.wavelengthNm)) ?? s.ior);

  const W = Math.max(...infos.map((s) => s.pulseWidthM), 0);
  const dx = Math.max(...infos.map((s) => s.spacingM), 0);
  const base = opts.tolM !== undefined && opts.tolM > 0 ? opts.tolM : Math.max(2 * W, 5, 2 * dx);
  const rel = DEFAULTS.clusterRelTol.value;
  const tolAt = (x: number) => base + rel * Math.abs(x);
  addStep(steps, 'Clustering tolerance', base, 'm', `${opts.tolM ? 'given' : `max(2 x ${fm(W)} widest pulse, ${fm(5)}, 2 x ${fm(dx)} spacing)`} + ${(rel * 100).toFixed(1)} % of distance (fiber length spread between tubes, named default)`);

  // ── rows
  const rows: CableRow[] = traces.map((t, i) => {
    const s = infos[i];
    const k = scaleOf(s);
    const tolE = Math.max(2 * s.pulseWidthM, 5, 2 * s.spacingM);
    const evs = usableEvents(t).filter((e) => e.xM >= s.startM - tolE && (s.endM === null || e.xM <= s.endM + tolE));
    const lossy = evs.filter((e) => e.type !== 'end' && e.lossDb !== null && e.lossDb > 0 && e.id !== s.startEventId && e.role !== 'splitter');
    const worst = lossy.slice().sort((p, q) => (q.lossDb as number) - (p.lossDb as number))[0] ?? null;
    const fid = cleanText(t.meta.fiberId, 60);
    const flags: string[] = [];
    if (!fid) flags.push('no-fiber-id');
    if (s.endM === null) flags.push('no-end');
    return {
      index: i, traceId: s.traceId, fiberId: fid || `#${i + 1}`, cableId: cleanText(t.meta.cableId, 60), wavelengthNm: s.wavelengthNm, pulseNs: s.pulseNs,
      startM: s.startM, endM: s.endM, lengthM: s.lengthM !== null ? s.lengthM * k : null, totalLossDb: t.totalLossDb,
      worstEvent: worst ? { eventId: worst.id, xM: worst.xM, fiberM: (worst.xM - s.startM) * k, lossDb: worst.lossDb as number, type: worst.type } : null,
      eventCount: evs.filter((e) => e.type !== 'end' && e.id !== s.startEventId).length,
      status: s.endM === null ? 'no-end' : 'unknown', passFail: null, flags,
    };
  });
  const noId = rows.filter((r) => r.flags.includes('no-fiber-id')).map((r) => r.index + 1);
  if (noId.length) warn(`${noId.length} trace(s) have no fiber id in the file (${noId.map((n) => `trace ${n}`).join(', ')}); they are listed by position.`);
  const cableIds = [...new Set(rows.map((r) => r.cableId).filter(Boolean))];
  if (cableIds.length > 1) warn(`The traces name ${cableIds.length} different cable ids: check that they are all from one cable.`);
  const dupKey = new Map<string, number>();
  for (const r of rows) dupKey.set(`${r.fiberId.toLowerCase()}@${Math.round(r.wavelengthNm)}`, (dupKey.get(`${r.fiberId.toLowerCase()}@${Math.round(r.wavelengthNm)}`) ?? 0) + 1);
  const dups = [...dupKey.values()].filter((n) => n > 1).length;
  if (dups) warn(`${dups} fiber id(s) appear more than once at the same wavelength; each trace is a row, and a fiber counts once in a cluster.`);
  if (new Set(rows.map((r) => Math.round(r.wavelengthNm))).size > 1) warn('The batch mixes wavelengths: losses are compared only between traces at the same wavelength.');

  // ── expected length
  let exp: number | null = null;
  let how: CableSummary['expected']['how'] = 'none';
  let tolEnd: number | null = null;
  const lens = rows.filter((r) => r.lengthM !== null).map((r) => r.lengthM as number);
  if (opts.expectedLengthM !== undefined && Number.isFinite(opts.expectedLengthM) && opts.expectedLengthM > 0) {
    exp = opts.expectedLengthM;
    how = 'given';
    tolEnd = Math.max(recordsAllowanceM(exp), 2 * base);
    addStep(steps, 'Expected fiber length', exp, 'm', `given; a fiber reaches it within max(2 % x ${fm(exp)}, ${fm(50)}, 2 x ${fm(base)}) = ${fm(tolEnd)}`);
  } else if (lens.length) {
    const top = Math.max(...lens);
    const group = lens.filter((x) => top - x <= tolAt(top));
    exp = median(group);
    how = 'longest-group';
    tolEnd = tolAt(exp);
    addStep(steps, 'Expected fiber length', exp, 'm', `not given: the longest group (${group.length} of ${lens.length} fibers within ${fm(tolAt(top))} of ${fm(top)}) is taken to reach the far end; median ${fm(exp)}`);
    if (group.length < lens.length) warn(`No expected length given: the ${group.length} longest fiber(s) (about ${fm(exp)}) are assumed to reach the far end. Pass the length from the as-built to be sure.`);
  }
  rows.forEach((r, i) => {
    // (a record that ends before the trace reaches the noise floor shows no end, src/trace/analyze.ts: with a length to
    // reach it is cannot tell, as /v1/ask answers it, never a fiber end that sets or fails the batch's length)
    if (r.lengthM === null && exp !== null && recordEndsLit(traces[i])) {
      r.status = 'unknown';
      if (!r.flags.includes('far-end-not-confirmed')) r.flags.push('far-end-not-confirmed');
      return;
    }
    // (no end found and the light not shown as far as the batch's length: the same cannot tell, on this trace's own scale)
    if (r.lengthM === null && exp !== null) {
      const l = traces[i].launch, from = l?.detected && Number.isFinite(l.xM) && (l.xM as number) > 0 ? (l.xM as number) : 0;
      const expectedEndM = from + exp / scaleOf(infos[i]);
      if (noEndShortfall(traces[i], expectedEndM)) {
        r.expectedEndM = expectedEndM;
        r.status = 'unknown';
        if (!r.flags.includes('far-end-not-confirmed')) r.flags.push('far-end-not-confirmed');
        return;
      }
    }
    if (r.lengthM === null || exp === null || tolEnd === null) return;
    r.status = r.lengthM < exp - tolEnd ? 'short' : r.lengthM > exp + tolEnd ? 'long' : 'reaches-end';
    // Cannot tell (src/trace/continuity.ts, the decision /v1/ask makes at the same expected end): the trace does not
    // show the fiber reaching the far end and does not show a break either. Neither reaches nor short: status
    // unknown, flagged, and the batch grades it as not graded. The expected end is on this trace's own scale: the
    // fiber start (the launch cable end /v1/ask measures from) plus the expected length.
    const t = traces[i];
    const launchM = t.launch?.detected && Number.isFinite(t.launch.xM) && (t.launch.xM as number) > 0 ? (t.launch.xM as number) : 0;
    r.expectedEndM = launchM + exp / scaleOf(infos[i]);
    const c = continuityOf(t, r.expectedEndM);
    if (c === 'cannot_tell' && (r.status !== 'long' || noEndShortfall(t, r.expectedEndM))) {
      r.status = 'unknown';
      if (!r.flags.includes('far-end-not-confirmed')) r.flags.push('far-end-not-confirmed');
    } else if (c === 'break') {
      // A break the way /v1/ask decides it is short, whatever the batch's tolerance says (it is widened by the widest pulse
      // in the batch, so a narrow-pulse fiber among wide ones would read as reaching).
      r.status = 'short';
    }
  });

  // ── points: short ends and large losses, by distance from the fiber start
  const pts: Pt[] = [];
  traces.forEach((t, i) => {
    const r = rows[i], s = infos[i], k = scaleOf(s);
    const tolE = Math.max(2 * s.pulseWidthM, 5, 2 * s.spacingM);
    if (r.status === 'short' && s.endM !== null) pts.push({ row: r, what: 'end', fiberM: r.lengthM as number, displayM: s.endM, lossDb: null, eventId: s.endEventId });
    for (const e of usableEvents(t)) {
      if (e.type === 'end' || e.type === 'launch' || e.type === 'gain' || e.id === s.startEventId || e.role === 'splitter' || e.lossDb === null) continue;
      if (e.xM <= s.startM + tolE || (s.endM !== null && e.xM >= s.endM - tolE)) continue;
      const lim = countsAsConnector(e) ? Math.max(largeLoss, connMax) : largeLoss;
      if (e.lossDb >= lim - EPS) pts.push({ row: r, what: 'loss', fiberM: (e.xM - s.startM) * k, displayM: e.xM, lossDb: e.lossDb, eventId: e.id });
    }
  });
  pts.sort((p, q) => p.fiberM - q.fiberM || p.row.index - q.row.index);
  addStep(steps, 'Candidate points', pts.length, '', `fiber ends short of the expected length, and losses >= ${f2(largeLoss)} dB (reflective: >= ${f2(Math.max(largeLoss, connMax))} dB, above the connector limit)`);

  // ── clusters: consecutive points within the tolerance of the cluster's first point
  const groups: Pt[][] = [];
  for (const p of pts) {
    const g = groups[groups.length - 1];
    if (g && p.fiberM - g[0].fiberM <= tolAt(g[0].fiberM)) g.push(p);
    else groups.push([p]);
  }
  const clusters: CableCluster[] = [];
  const inCluster = new Set<Pt>();
  for (const g of groups) {
    const byFiber = new Map<string, Pt>();
    for (const p of g) {
      const key = p.row.fiberId.toLowerCase();
      const prev = byFiber.get(key);
      if (!prev || (prev.what === 'loss' && p.what === 'end')) byFiber.set(key, p);
    }
    if (byFiber.size < minFibers) continue;
    for (const p of g) inCluster.add(p);
    const members = [...byFiber.values()].sort((p, q) => p.row.index - q.row.index);
    const ends = members.filter((p) => p.what === 'end').length, losses = members.length - ends;
    const kind: CableCluster['kind'] = ends && losses ? 'cut-and-damage' : ends ? 'cut' : 'damage';
    const at = median(members.map((p) => p.fiberM));
    const spread = Math.max(...members.map((p) => p.fiberM)) - Math.min(...members.map((p) => p.fiberM));
    const short = exp !== null ? exp - at : null;
    const total = new Set(rows.map((r) => r.fiberId.toLowerCase())).size;
    const note = kind === 'cut'
      ? `${members.length} of ${total} fibers end within ${fm(spread)} of each other at about ${fm(at)} from the fiber start${short !== null ? `, ${fm(short)} short of the expected ${fm(exp as number)}` : ''}: a likely cable cut there.`
      : kind === 'damage'
        ? `${members.length} of ${total} fibers show a large loss (${f2(Math.min(...members.map((p) => p.lossDb ?? 0)))} to ${f2(Math.max(...members.map((p) => p.lossDb ?? 0)))} dB) within ${fm(spread)} at about ${fm(at)} from the fiber start: likely cable damage there (crush, tight bend, a strike that did not cut through).`
        : `${ends} fibers end and ${losses} show a large loss within ${fm(spread)} at about ${fm(at)} from the fiber start${short !== null && ends ? `, ${fm(short)} short of the expected ${fm(exp as number)}` : ''}: a likely partial cable cut there.`;
    clusters.push({
      kind, fiberM: at, spreadM: spread, toleranceM: tolAt(g[0].fiberM), shortOfExpectedM: short, fiberCount: members.length,
      fibers: members.map((p) => ({ index: p.row.index, traceId: p.row.traceId, fiberId: p.row.fiberId, what: p.what, fiberM: p.fiberM, displayM: p.displayM, lossDb: p.lossDb, eventId: p.eventId })),
      note,
    });
    addStep(steps, `Cluster at ${fm(at)}`, members.length, 'fibers', `${kind}; spread ${fm(spread)} within ${fm(tolAt(g[0].fiberM))}; median of ${members.map((p) => fm(p.fiberM)).join(', ')}`);
  }
  clusters.sort((p, q) => q.fiberCount - p.fiberCount || p.fiberM - q.fiberM);

  // ── outliers
  const outliers: CableOutlier[] = [];
  const o = (r: CableRow, metric: CableOutlier['metric'], value: number | null, reference: number | null, note: string) => outliers.push({ index: r.index, traceId: r.traceId, fiberId: r.fiberId, metric, value, reference, note });
  for (const p of pts) {
    if (inCluster.has(p)) continue;
    const ref = traceRef(traces[p.row.index], p.row.index);
    if (p.what === 'end') o(p.row, 'length', p.fiberM, exp, `${ref} ends at ${fm(p.fiberM)} from its start${exp !== null ? `, ${fm(exp - p.fiberM)} short of the expected ${fm(exp)}` : ''}, and no other fiber ends there: a single-fiber break (or the wrong fiber).`);
    else o(p.row, 'worst-event', p.lossDb, largeLoss, `${ref} has a ${f2(p.lossDb ?? 0)} dB loss at ${fm(p.fiberM)} from its start that no other fiber shows: a problem on this fiber only (bend in a tray, bad splice).`);
  }
  for (const r of rows) {
    const ref = traceRef(traces[r.index], r.index);
    if (r.status === 'long') o(r, 'length', r.lengthM, exp, `${ref} runs to ${fm(r.lengthM as number)}, past the expected ${fm(exp as number)}: check the route or a patch at the far end.`);
    if (r.status === 'no-end') o(r, 'length', null, exp, `${ref} has no end on the trace (out of range or out of dynamic range).`);
  }
  for (const lam of [...new Set(rows.map((r) => Math.round(r.wavelengthNm)))]) {
    const intact = rows.filter((r) => Math.round(r.wavelengthNm) === lam && r.status === 'reaches-end');
    if (intact.length < 3) continue;
    const tl = intact.filter((r) => r.totalLossDb !== null).map((r) => r.totalLossDb as number);
    if (tl.length >= 3) {
      const m = median(tl), lim = Math.max(DEFAULTS.outlierLossDb.value, 3 * 1.4826 * mad(tl));
      addStep(steps, `Total loss at ${lam} nm: median of fibers reaching the end`, m, 'dB', `${tl.length} fibers; outlier beyond +/- ${f2(lim)} dB (max(${f2(DEFAULTS.outlierLossDb.value)} dB, 3 x 1.4826 x MAD))`);
      for (const r of intact) if (r.totalLossDb !== null && Math.abs(r.totalLossDb - m) > lim) o(r, 'total-loss', r.totalLossDb, m, `${traceRef(traces[r.index], r.index)} total loss ${f2(r.totalLossDb)} dB against a median of ${f2(m)} dB at ${lam} nm (${r.totalLossDb > m ? 'higher' : 'lower'} by ${f2(Math.abs(r.totalLossDb - m))} dB).`);
    }
    const ec = intact.map((r) => r.eventCount);
    const mc = median(ec), limc = Math.max(DEFAULTS.outlierEvents.value, 3 * 1.4826 * mad(ec));
    for (const r of intact) if (Math.abs(r.eventCount - mc) >= limc) o(r, 'event-count', r.eventCount, mc, `${traceRef(traces[r.index], r.index)} shows ${r.eventCount} events against a median of ${f1(mc)} at ${lam} nm.`);
  }
  outliers.sort((p, q) => p.index - q.index || p.metric.localeCompare(q.metric));

  return {
    traces: traces.length,
    fibers: new Set(rows.map((r) => r.fiberId.toLowerCase())).size,
    cableIds,
    wavelengthsNm: [...new Set(rows.map((r) => r.wavelengthNm))].sort((p, q) => p - q),
    expected: { lengthM: exp, how, toleranceM: tolEnd },
    rows, clusters, outliers, warnings, steps,
  };
}
