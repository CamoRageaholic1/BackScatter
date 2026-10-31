/**
 * Build eval cases from the Backscatter scenarios: for each scenario the ideal shot (scenario.ideal),
 * plus seeded variants (other affected strands, other wavelength, another seed, no launch cable where
 * the fault is not in the front dead zone, a far-end shot where the scenario allows one) and the traps
 * (Downeast shot with the contractor's unit IOR 1.4600 written into the file). Each case is simulated
 * with BSEngine and BSRoute.buildLink and written as a .sor file via traceToSor with realistic
 * GenParams (cable id, fiber id, A/B locations), plus a tech note in the style of the ticket.
 * Expected answer: the primary fault (BSRoute.faultTruth, this strand's event of a multi-event fault) as
 * the OTDR shows it: BSRoute.displayAt gives its display distance for this shot (wavelength, the IOR set
 * on the unit, launch cable, strand, direction) and the distance past the launch cable. Each case also
 * carries the expected fiber length past the launch cable (rounded to 10 m, as a record would give it),
 * passed to find_fault as expected_length_m. Scoring: run.ts (both distances within tolM).
 * All plant is fictional (Northline Fiber, Maine).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BSEngine, BSRoute, BS_SCENARIOS } from '../engine.js';
import { traceToSor } from '../trace/analyze.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface EvalCase {
  id: string;
  scenario: string;
  title: string;
  variant: 'ideal' | 'strand' | 'wavelength' | 'seed' | 'no-launch' | 'far-end' | 'trap-ior';
  strand: number;
  lambdaNm: number;
  pulseNs: number;
  rangeM: number;
  avgSec: number;
  launchM: number;
  ior: number;
  seed: number;
  fromFarEnd: boolean;
  file: string;
  note: string;
  /** Expected length of the fiber past the launch cable, display m, rounded to 10 m (what records give). */
  expectedLengthM: number;
  /**
   * Where this strand's fault is (for multi-event faults, the event a tech would report on this strand):
   * displayM on the OTDR, pastLaunchM past the launch cable (or the test jumper), tolM the hit radius
   * (max of 10 m, the pulse width in meters, 0.5% of the distance). The plant fields are for the report.
   */
  expected: {
    faultId: string; type: string; displayM: number; pastLaunchM: number; tolM: number; fiberM: number;
    spanFrom: string; spanTo: string | null; offsetFt: number; groundFt: number; atStructure: boolean; inSlack: boolean; strandOffsetFt?: number;
  };
  trap?: string;
}

export const DEFAULT_CASES_DIR = resolve(process.cwd(), 'eval/out/cases');

const NOTES: Record<string, (c: { strand: number; lambda: number; launch: string; from: string; far: boolean }) => string> = {
  'first-light': (c) => `INC-25031. East Belfast ONTs running low since the card swap. NOC let me pull the 1/1/4 jumper, shot strand ${c.strand} from the Belfast hut at ${c.lambda}, ${c.launch}.`,
  'plowed-under': (c) => `Customers down on Rt 186 past Prospect Harbor, plow hit a pole somewhere. Shot strand ${c.strand} from the Gouldsboro hut, ${c.launch}.`,
  glaze: (c) => `Belgrade Lakes subs taking errors after the ice storm, some XGS dark. Shot spare strand ${c.strand} from the North Augusta hut at ${c.lambda}, ${c.launch}.`,
  'squirrel-tax': (c) => `Hampden lost three PONs one at a time, two more taking errors. Shot strand ${c.strand} from the Bangor hut, ${c.launch}.`,
  'opening-day': (c) => `Portage Lake PONs down on opening day, Nashville Plantation cabinet is fine. Shot strand ${c.strand} from the Ashland hut, ${c.launch}. About an hour of daylight left.`,
  'ghost-of-moosehead': (c) => `Big Moose feeder, 12 subs down and the rest low. Shot strand ${c.strand} in service at ${c.lambda} from the Greenville hut, ${c.launch}.`,
  gainer: (c) => `Minot Ave relocation, two PONs lost about half a dB since the cutover. NOC thinks the gainer is a bad splice. Shot spare strand ${c.strand} from ${c.from}, ${c.launch}.`,
  'downeast-long-haul': (c) => `Machias long haul is down, 1,140 subs and the hospital. Shot strand ${c.strand} from the Ellsworth POP, ${c.launch}.`,
};

function launchWords(m: number): string {
  if (!m) return 'no launch cable';
  return m >= 1000 ? `${m / 1000} km launch` : `${m} m launch`;
}

function num(v: any, d: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

/** Is the primary fault visible on this strand at this wavelength (so the case is fair)? */
/**
 * Multi-event faults (opening-day's pellets) put this strand's damage some feet past the fault's
 * anchor. The event a tech reports: the break if the strand has one, else its biggest loss.
 */
function strandOffsetFt(scn: any, strand: number, lambda: number): number {
  const f = (scn.faults || []).find((x: any) => x.primary !== false) || scn.faults[0];
  if (f.type !== 'multi') return 0;
  const ps = f.perStrand && f.perStrand[strand];
  const evs: any[] = (ps && ps.events) || (f.params && f.params.events) || [];
  if (!evs.length) return 0;
  const brk = evs.find((e) => (e.t || e.type) === 'break');
  if (brk) return num(brk.dFt, 0);
  const loss = (e: any) => (e.loss === undefined ? 0 : BSEngine.atLambda(e.loss, lambda));
  return num([...evs].sort((a, b) => loss(b) - loss(a))[0].dFt, 0);
}

function faultVisible(scn: any, strand: number, lambda: number): boolean {
  const f = (scn.faults || []).find((x: any) => x.primary !== false) || scn.faults[0];
  const ps = f.perStrand && f.perStrand[strand] ? f.perStrand[strand] : null;
  const params = Object.assign({}, f.params || {}, ps || {});
  const type = (ps && (ps.type || ps.t)) || f.type;
  const lossAt = (v: any) => (v === undefined || v === null ? null : BSEngine.atLambda(v, lambda));
  if (type === 'break' || type === 'crack' || type === 'mech') return true;
  if (type === 'bend' || type === 'splice') return (lossAt(params.loss) ?? 0) >= 0.15;
  if (type === 'connector') return (lossAt(params.loss) ?? 0) >= 0.3 || num(params.refl, -99) >= -45;
  if (type === 'multi') {
    const evs = params.events || [];
    return evs.some((e: any) => ['break', 'crack', 'mech'].includes(e.t || e.type) || (lossAt(e.loss) ?? 0) >= 0.15);
  }
  return true;
}

function trafficBlocks(scn: any, strand: number, lambda: number): boolean {
  if (!BSRoute.isLit(scn, strand)) return false;
  const tr: number[] = BSRoute.trafficOf(scn, strand).map(Number);
  // Same rule as the engine: the 1310/1550 port is unfiltered (any O..U band traffic blinds it);
  // the 1625/1650 test ports are filtered (only traffic at the test wavelength hurts).
  if (lambda === 1310 || lambda === 1550) return tr.some((t) => t >= 1260 && t <= 1650);
  return tr.some((t) => Math.abs(t - lambda) <= 15);
}

function unitIor(scn: any, lambda: number): number {
  const t = BSEngine.FIBER_TYPES[(scn.cable && scn.cable.fiberType) || 'G652D'] || BSEngine.FIBER_TYPES.G652D;
  return Math.round(BSEngine.atLambda(t.n, lambda) * 10000) / 10000;
}

function cableToken(scn: any): string {
  return String((scn.cable && scn.cable.name) || 'F0').split(/\s+/)[0];
}

interface Shot {
  variant: EvalCase['variant'];
  strand: number;
  lambda: number;
  seed: number;
  launchM: number;
  fromFarEnd: boolean;
  ior?: number;
  trap?: string;
  noteExtra?: string;
}

function shotsFor(scn: any): Shot[] {
  const ideal = scn.ideal || {};
  const lambdas: number[] = ideal.lambdas || [1550];
  const primaryLambda = lambdas.includes(1550) ? 1550 : lambdas[0];
  const launch = ideal.launch ? num(scn.launchCableM, 1000) : 0;
  const shots: Shot[] = [{ variant: 'ideal', strand: ideal.strand, lambda: primaryLambda, seed: 1, launchM: launch, fromFarEnd: false, ior: ideal.ior }];

  for (const l of lambdas) {
    if (l === primaryLambda) continue;
    if (!faultVisible(scn, ideal.strand, l) || trafficBlocks(scn, ideal.strand, l)) continue;
    shots.push({ variant: 'wavelength', strand: ideal.strand, lambda: l, seed: 1, launchM: launch, fromFarEnd: false });
    break;
  }

  const truth = BSRoute.faultTruth(scn).find((t: any) => t.primary) || BSRoute.faultTruth(scn)[0];
  const f = (scn.faults || []).find((x: any) => x.primary !== false) || scn.faults[0];
  const preferred: number[] = [...(ideal.alsoStrands || []), ...Object.keys(f.perStrand || {}).map(Number)];
  const eligible = (truth.strands as number[]).filter((s) => s !== ideal.strand && faultVisible(scn, s, primaryLambda) && !trafficBlocks(scn, s, primaryLambda));
  const picks: number[] = [];
  for (const s of preferred) if (eligible.includes(s) && !picks.includes(s) && picks.length < 2) picks.push(s);
  for (const k of [Math.floor(eligible.length / 3), Math.floor((2 * eligible.length) / 3)]) {
    const s = eligible[k];
    if (s !== undefined && !picks.includes(s) && picks.length < 2) picks.push(s);
  }
  for (const s of picks) shots.push({ variant: 'strand', strand: s, lambda: primaryLambda, seed: 1, launchM: launch, fromFarEnd: false });

  shots.push({ variant: 'seed', strand: ideal.strand, lambda: primaryLambda, seed: 2, launchM: launch, fromFarEnd: false, ior: ideal.ior });

  const L = BSRoute.layout(scn);
  const atHut = truth.atStructure && truth.spanFrom === L.structures[0].id;
  if (launch > 0 && !atHut && truth.fiberM > 200) {
    shots.push({ variant: 'no-launch', strand: ideal.strand, lambda: primaryLambda, seed: 3, launchM: 0, fromFarEnd: false, ior: ideal.ior });
  }
  if (scn.farEndShot) shots.push({ variant: 'far-end', strand: ideal.strand, lambda: primaryLambda, seed: 1, launchM: launch, fromFarEnd: true });

  if (scn.startSettings && typeof scn.startSettings.ior === 'number' && Math.abs(scn.startSettings.ior - unitIor(scn, primaryLambda)) > 0.001) {
    shots.push({
      variant: 'trap-ior',
      strand: ideal.strand,
      lambda: primaryLambda,
      seed: 1,
      launchM: launch,
      fromFarEnd: false,
      ior: scn.startSettings.ior,
      trap: `unit IOR ${scn.startSettings.ior.toFixed(4)} left on the contractor's settings (cable is ${unitIor(scn, primaryLambda).toFixed(4)})`,
      noteExtra: ' Unit just came back from the contractor, did not check the settings.',
    });
  }
  return shots;
}

/** Fiber meters (from the A-end FDP) of the strand's fault: the truth, moved by the strand's ground offset. */
function strandFiberM(scn: any, truth: any, d: number): number {
  if (!d) return truth.fiberM;
  const L = BSRoute.layout(scn);
  const S = L.structures;
  const g = truth.groundFt + d;
  let k = 0;
  for (let i = 0; i < S.length; i++) if (S[i].groundFt <= g + 1e-9) k = i;
  const next = S[k + 1];
  const factor = next && next.spanFt > 0 ? next.spanCableFt / next.spanFt : 1;
  const cab = S[k].cableOutFt + (g - S[k].groundFt) * factor;
  return L.ifcM + cab * (1 + L.efl) * BSRoute.FT_TO_M;
}

interface ShotView {
  lambda: number;
  launchM: number;
  ior: number;
  strand: number;
  fromFarEnd: boolean;
  pulseNs: number;
}

function expectedFor(scn: any, truth: any, shot: ShotView): EvalCase['expected'] {
  const d = strandOffsetFt(scn, shot.strand, shot.lambda);
  const base = { faultId: truth.id, type: truth.type, atStructure: !!truth.atStructure, inSlack: !!truth.inSlack };
  const fiberM = strandFiberM(scn, truth, d);
  const opts = { lambda: shot.lambda, launchM: shot.launchM, ior: shot.ior, strand: shot.strand, fromFarEnd: shot.fromFarEnd };
  const displayM = BSRoute.displayAt(scn, fiberM, opts);
  // The launch cable (or the test jumper) as the OTDR shows it: the display distance of the shooting end.
  const leadM = BSRoute.displayAt(scn, shot.fromFarEnd ? BSRoute.strandEnd(scn, shot.strand) : 0, opts);
  const pastLaunchM = displayM - leadM;
  const tolM = Math.max(10, BSEngine.pulseWidthM(shot.pulseNs, shot.ior), 0.005 * displayM);
  const r = (v: number) => Math.round(v * 10) / 10;
  const dist = { displayM: r(displayM), pastLaunchM: r(pastLaunchM), tolM: r(tolM), fiberM: r(fiberM) };
  if (!d) return { ...base, ...dist, spanFrom: truth.spanFrom, spanTo: truth.spanTo, offsetFt: truth.offsetFt, groundFt: truth.groundFt };
  const g = truth.groundFt + d;
  const p = BSRoute.pointAtGround(scn, g);
  return { ...base, ...dist, spanFrom: p.spanFrom, spanTo: p.spanTo, offsetFt: p.offsetFt, groundFt: g, strandOffsetFt: d };
}

/** The fiber length past the launch cable a record would give: the strand's far end on the OTDR, to 10 m. */
function expectedLengthFor(scn: any, shot: ShotView): number {
  const opts = { lambda: shot.lambda, launchM: shot.launchM, ior: shot.ior, strand: shot.strand, fromFarEnd: shot.fromFarEnd };
  const end = BSRoute.strandEnd(scn, shot.strand);
  const far = BSRoute.displayAt(scn, shot.fromFarEnd ? 0 : end, opts);
  const lead = BSRoute.displayAt(scn, shot.fromFarEnd ? end : 0, opts);
  return Math.round((far - lead) / 10) * 10;
}

export function makeCases(opts: { outDir?: string; scenarios?: string[] } = {}): { dir: string; cases: EvalCase[] } {
  const dir = resolve(opts.outDir ?? DEFAULT_CASES_DIR);
  mkdirSync(dir, { recursive: true });
  const cases: EvalCase[] = [];
  for (const scn of BS_SCENARIOS) {
    if (opts.scenarios && !opts.scenarios.includes(scn.id)) continue;
    const ideal = scn.ideal || {};
    const truth = BSRoute.faultTruth(scn).find((t: any) => t.primary) || BSRoute.faultTruth(scn)[0];
    const L = BSRoute.layout(scn);
    const first = L.structures[0];
    const last = L.structures[L.structures.length - 1];
    const aName: string = (scn.hut && scn.hut.name) || first.label || first.id;
    const bName: string = last.label || last.id;
    const tok = cableToken(scn);
    for (const shot of shotsFor(scn)) {
      const pulseNs = num(ideal.refinePulseNs, num(ideal.pulseNs, 100));
      const rangeM = num(ideal.rangeM, 20000);
      const avgSec = num(ideal.avgSec, 30);
      const ior = shot.ior ?? unitIor(scn, shot.lambda);
      const link = BSRoute.buildLink(scn, shot.strand, { launchM: shot.launchM, fromFarEnd: shot.fromFarEnd });
      const res = BSEngine.simulate(link, { lambda: shot.lambda, pulseNs, rangeM, avgSec, ior, seed: shot.seed * 7919 + shot.strand });
      const from = shot.fromFarEnd ? bName : aName;
      const general = {
        cableId: tok,
        fiberId: `${tok} ${String(shot.strand).padStart(3, '0')}`,
        locationA: shot.fromFarEnd ? bName : aName,
        locationB: shot.fromFarEnd ? aName : bName,
        operator: 'NF field tech',
        comment: `${scn.ticket?.number ?? ''} strand ${shot.strand}`.trim(),
        wavelengthNm: shot.lambda,
      };
      const bytes = traceToSor(res, undefined, general);
      const id = `${scn.id}-s${shot.strand}-${shot.lambda}-${shot.variant}${shot.variant === 'seed' ? shot.seed : ''}`;
      const file = `${id}.sor`;
      writeFileSync(join(dir, file), bytes);
      const noteFn = NOTES[scn.id] ?? ((c) => `Shot strand ${c.strand} from ${c.from}, ${c.launch}.`);
      const view: ShotView = { lambda: shot.lambda, launchM: shot.launchM, ior, strand: shot.strand, fromFarEnd: shot.fromFarEnd, pulseNs };
      const expectedLengthM = expectedLengthFor(scn, view);
      cases.push({
        id,
        scenario: scn.id,
        title: scn.title,
        variant: shot.variant,
        strand: shot.strand,
        lambdaNm: shot.lambda,
        pulseNs,
        rangeM,
        avgSec,
        launchM: shot.launchM,
        ior,
        seed: shot.seed,
        fromFarEnd: shot.fromFarEnd,
        file,
        note: noteFn({ strand: shot.strand, lambda: shot.lambda, launch: launchWords(shot.launchM), from, far: shot.fromFarEnd }) + ` Records say the fiber is about ${expectedLengthM.toLocaleString('en-US')} m long.` + (shot.noteExtra ?? ''),
        expectedLengthM,
        expected: expectedFor(scn, truth, view),
        ...(shot.trap ? { trap: shot.trap } : {}),
      });
    }
  }
  writeFileSync(join(dir, 'cases.json'), JSON.stringify({ generated: new Date().toISOString(), engine: BSEngine.VERSION, route: BSRoute.VERSION, cases }, null, 2));
  return { dir, cases };
}
