/**
 * Shot quality: is this trace good enough to trust, and if not, how to shoot it again. Each finding is
 * { code, severity: 'info' | 'warn' | 'fail', message, value?, suggestion } in plain words for a field
 * tech, with the fix in `suggestion`. 'fail' means the shot cannot answer its question (the far end is
 * in the noise, the record is shorter than the fiber, the wrong wavelength for the fiber); 'warn'
 * means a number on it is not trustworthy; 'info' is a better way to shoot next time.
 *
 * Checks (sources in src/span/profiles.ts CITATIONS, and docs/pass-fail.md):
 *   pulse-too-wide          two events closer than the event dead zone of the pulse
 *   event-in-dead-zone      an event inside the attenuation dead zone of the reflection before it
 *   merged-events           the OTDR itself marked an event as several merged ones
 *   launch-too-short / no-launch-cable / receive-too-short   (VIAVI launch cable sizes vs pulse; AFL)
 *   end-not-found / end-in-noise / low-snr-at-end            (EXFO AN142: 5 to 8 dB of dynamic range over the loss)
 *   short-averaging         (Huawei: 20 or 30 s; analyze.ts: under 10 s)
 *   range-too-short         (Huawei: range 1.5 to 2 times the fiber length; AFL: longer than launch + fiber + tail)
 *   ior-mismatch            (Huawei: 0.001 of IOR is about 0.7 m/km)
 *   wavelength-fiber-mismatch / fiber-type-conflict          (SR-4731 fiber type 651 = multimode)
 *   saturated-front / saturated-events
 *   ghosts
 *   single-wavelength
 *
 * Owner: quality module. Pure and deterministic (dead zones come from the Backscatter engine model).
 */
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import { BSEngine } from '../engine.js';
import { timeToM } from '../sor/parse.js';
import { modeForWavelength, type FiberMode } from '../span/profiles.js';
import { deadZonesFor, isGhost, isReflective, meanLevel, samplesFor, type Span } from '../span/span.js';
import { endAllowance, recordEndsLit } from '../trace/continuity.js';
import { fmtDist as fm, reunitText } from '../units.js';

export type Severity = 'info' | 'warn' | 'fail';

export interface Finding {
  code: string;
  severity: Severity;
  message: string;
  value?: number;
  unit?: string;
  suggestion: string;
  /** citation key(s) in CITATIONS, or 'default' for a rule of this service */
  source?: string;
  eventIds?: string[];
}

export interface QualityOptions {
  /** expected far end of the fiber, display m (from records), e.g. PickOptions.expectedEndM */
  expectedLengthM?: number;
  /** the cable's fiber type from its record (e.g. G652D, OM3), checked against the wavelength and the file */
  cableFiberType?: string;
  /** true group index of the cable at this wavelength, from its spec sheet */
  cableGroupIndex?: number;
  /** other wavelengths shot on this fiber (nm), for the second-wavelength check */
  otherWavelengthsNm?: number[];
  /** the span (for the receive cable length) */
  span?: Span;
}

const f1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const f2 = (v: number) => v.toFixed(2);
// A distance in the unit being used (feet, or meters and kilometers), never a fixed kilometer.
const fkm = (v: number) => fm(v, true);
const SEV_ORDER: Record<Severity, number> = { fail: 0, warn: 1, info: 2 };

/**
 * VIAVI launch cable sizes by pulse: 10 to 20 m at 3 / 10 / 30 ns, 100 to 200 m at 100 / 300 ns, 1 to 2
 * km at 3 us and up. The low end of each band is the minimum; between 300 ns and 3 us VIAVI gives no
 * band, so 100 m and the dead-zone term below decide.
 */
export function launchBandMinM(pulseNs: number): number {
  if (pulseNs <= 30) return 10;
  if (pulseNs < 3000) return 100;
  return 1000;
}

/**
 * Recommended minimum launch (or receive) cable, display m: the VIAVI band for the pulse, or the
 * attenuation dead zone of the reflection at its start (the saturated value when it saturates) plus
 * two pulse widths of clean backscatter to fit, whichever is longer.
 */
export function recommendedLaunchM(pulseNs: number, wavelengthNm: number, saturated: boolean): { minM: number; bandM: number; deadZoneM: number; widthM: number } {
  const dz = deadZonesFor(pulseNs, wavelengthNm);
  const deadZoneM = saturated ? dz.adzSat : dz.adz;
  const bandM = launchBandMinM(pulseNs);
  return { minM: Math.max(bandM, deadZoneM + 2 * dz.widthM), bandM, deadZoneM, widthM: dz.widthM };
}

/** Largest standard pulse whose dead zone (event or attenuation) is under `spacingM` x 0.8; null when even the shortest is too wide. */
export function pulseToSeparate(spacingM: number, wavelengthNm: number, which: 'edz' | 'adz'): number | null {
  const pulses: number[] = BSEngine.PULSES_NS ?? [5, 10, 30, 50, 100, 275, 500, 1000];
  let best: number | null = null;
  for (const p of pulses) if (deadZonesFor(p, wavelengthNm)[which] < 0.8 * spacingM) best = p;
  return best;
}

/** Fiber mode from a cable fiber type text ('G652D', 'OM3', '50/125', 'LEGACY' ...), or null when it does not say. */
export function modeOfFiberType(s: string | null | undefined): FiberMode | null {
  if (!s) return null;
  if (/\bOM[1-5]\b|G\.?651|50\/125|62\.5|multi-?mode|\bMMF?\b/i.test(s)) return 'multimode';
  if (/G\.?65[2-7]|\bOS[12]a?\b|single-?mode|\bSMF?\b|\bSMF-?28|LEGACY|NZDSF/i.test(s)) return 'singlemode';
  return null;
}

/** Fiber mode from the SR-4731 GenParams fiber type (651 = G.651 multimode; 652 to 657 single-mode). */
export function modeOfSorFiberType(code: number | null | undefined): FiberMode | null {
  if (code === 651) return 'multimode';
  if (code !== null && code !== undefined && code >= 652 && code <= 657) return 'singlemode';
  return null;
}

/**
 * Signal to noise at the far end: the backscatter level just before the end (mean power over up to
 * max(5 pulse widths, 20 samples, 20 m), clear of the previous event's dead zone) minus the RMS noise
 * floor (AnalyzedTrace.noiseFloorDb), both display dB. Null without samples, a floor or an end.
 */
export function endSnr(t: AnalyzedTrace, sor: SorFile | null): { snrDb: number; levelDb: number; floorDb: number; fromM: number; toM: number } | null {
  const endM = t.endM;
  if (endM === null || t.noiseFloorDb === null) return null;
  const S = samplesFor(t, { sor });
  if (!S) return null;
  const lam = t.meta.wavelengthNm, pulse = t.meta.pulseNs, ior = t.meta.ior;
  const dx = t.meta.spacingM > 0 ? t.meta.spacingM : 1;
  const W = BSEngine.pulseWidthM(pulse, ior >= 1.3 && ior <= 1.7 ? ior : 1.4682);
  const dz = deadZonesFor(pulse, lam);
  const real = (t.events ?? []).filter((e) => !isGhost(e) && !e.flags.includes('not-reproduced')).sort((a, b) => a.xM - b.xM);
  const prev = [...real].reverse().find((e) => e.xM < endM - Math.max(W, 2 * dx) && e.type !== 'end');
  const hi = endM - Math.max(W, 3 * dx);
  const lo0 = hi - Math.max(5 * W, 20 * dx, 20);
  const lo = prev ? Math.max(lo0, prev.xM + (isReflective(prev) ? (prev.saturated ? dz.adzSat : dz.adz) : W)) : lo0;
  const lv = hi > lo ? meanLevel(S, lo, hi) : null;
  if (!lv) return null;
  return { snrDb: lv.db - t.noiseFloorDb, levelDb: lv.db, floorDb: t.noiseFloorDb, fromM: lo, toM: hi };
}

export function shotQuality(t: AnalyzedTrace, sor: SorFile | null, opts: QualityOptions = {}): Finding[] {
  const out: Finding[] = [];
  const add = (f: Finding) => out.push(f);
  const lam = t.meta.wavelengthNm;
  const pulse = t.meta.pulseNs;
  const ior = t.meta.ior;
  const W = BSEngine.pulseWidthM(pulse, ior >= 1.3 && ior <= 1.7 ? ior : 1.4682);
  const dz = deadZonesFor(pulse, lam);
  const events = (t.events ?? []).slice().sort((a, b) => a.xM - b.xM);
  const real = events.filter((e) => !isGhost(e) && !e.flags.includes('not-reproduced') && !e.flags.includes('beyond-end'));
  const front = events.find((e) => e.type === 'front') ?? null;
  const uoM = sor ? timeToM(sor.general.userOffset, sor.fixed.groupIndex >= 1.3 && sor.fixed.groupIndex <= 1.7 ? sor.fixed.groupIndex : 1.4682) : 0;
  const frontX = front ? front.xM : uoM > 1 ? -uoM : 0;
  // Positions here are OTDR readings (from the OTDR port). With a launch cable the text says so; the one
  // distance that is compared with the answer's (the expected end) is also given past the launch cable.
  const launchEnd0 = (events.find((e) => e.role === 'launch') ?? null)?.xM ?? (t.launch?.detected && t.launch.xM !== null ? t.launch.xM : null);
  const L0 = launchEnd0 !== null && launchEnd0 > 0.5 ? launchEnd0 : 0;
  const otdr = L0 > 0 ? 'OTDR readings: ' : '';
  const fp = (x: number) => (L0 > 0 ? `${fm(x)} from the OTDR port` : fm(x));

  // ── pulse vs event spacing
  const pairsEdz: Array<[TraceEvent, TraceEvent, number]> = [];
  const pairsAdz: Array<[TraceEvent, TraceEvent, number]> = [];
  const inner = real.filter((e) => e.type !== 'front');
  for (let i = 1; i < inner.length; i++) {
    const a = inner[i - 1], b = inner[i];
    const d = b.xM - a.xM;
    if (d < dz.edz) pairsEdz.push([a, b, d]);
    else if (isReflective(a) && b.type !== 'end' && d < (a.saturated ? dz.adzSat : dz.adz)) pairsAdz.push([a, b, d]);
  }
  if (pairsEdz.length) {
    const dmin = Math.min(...pairsEdz.map((p) => p[2]));
    const p = pulseToSeparate(dmin, lam, 'edz');
    add({
      code: 'pulse-too-wide', severity: 'warn', value: dmin, unit: 'm', source: 'exfo-an142', eventIds: pairsEdz.flatMap(([a, b]) => [a.id, b.id]),
      message: `${otdr}The ${pulse} ns pulse is too wide to separate ${pairsEdz.length === 1 ? 'two events' : 'some events'}: ${pairsEdz.slice(0, 5).map(([a, b, d]) => `${fm(a.xM)} and ${fm(b.xM)} are ${fm(d)} apart`).join('; ')}, closer than its event dead zone of about ${fm(dz.edz)}. Their loss and reflectance read as one event.`,
      suggestion: p ? `Shoot again with a ${p} ns pulse or shorter (event dead zone about ${fm(deadZonesFor(p, lam).edz)}), with the range just long enough for the fiber.` : 'The events are closer than any pulse can separate: grade them together, or shoot from the other end.',
    });
  }
  if (pairsAdz.length) {
    const dmin = Math.min(...pairsAdz.map((p) => p[2]));
    const p = pulseToSeparate(dmin, lam, 'adz');
    add({
      code: 'event-in-dead-zone', severity: 'warn', value: dmin, unit: 'm', source: 'exfo-an142', eventIds: pairsAdz.map(([, b]) => b.id),
      message: `${otdr}${pairsAdz.slice(0, 5).map(([a, b, d]) => `The event at ${fm(b.xM)} is ${fm(d)} after the reflection at ${fm(a.xM)}`).join('; ')}: inside its attenuation dead zone (about ${fm(pairsAdz[0][0].saturated ? dz.adzSat : dz.adz)} at ${pulse} ns), so that loss cannot be measured on its own.`,
      suggestion: p ? `Shoot again with a ${p} ns pulse or shorter (attenuation dead zone about ${fm(deadZonesFor(p, lam).adz)}), or measure it from the other end.` : 'Measure it from the other end: no pulse is short enough to clear that dead zone.',
    });
  }
  const merged = sor ? sor.events.filter((e) => e.kind === 'multiple') : [];
  if (merged.length) {
    add({
      code: 'merged-events', severity: 'info', source: 'default',
      message: `${otdr}The OTDR marked ${merged.length === 1 ? 'an event' : `${merged.length} events`} as several events merged into one (${merged.slice(0, 5).map((e) => fm(e.distanceM)).join(', ')}): the loss shown is for the group.`,
      suggestion: 'Shoot that part again with a shorter pulse to see the events one by one.',
    });
  }

  // ── launch and receive cable length vs pulse
  const labeledLaunch = events.find((e) => e.role === 'launch') ?? null;
  const launchX = labeledLaunch ? labeledLaunch.xM : t.launch?.detected && t.launch.xM !== null ? t.launch.xM : null;
  const frontSat = !!front?.saturated || !!(sor && sor.events[0] && sor.events[0].kind === 'saturated' && Math.abs(sor.events[0].distanceM - frontX) < Math.max(2 * W, 5));
  const rec = recommendedLaunchM(pulse, lam, frontSat);
  if (launchX !== null) {
    const lenM = launchX > 0.5 ? launchX - frontX : uoM > 1 ? uoM : null;
    if (lenM !== null) {
      const how = launchX > 0.5 ? `The launch cable ends at ${fm(launchX)} on the OTDR` : `The unit's launch compensation (user offset) is ${fm(uoM)}`;
      if (lenM < rec.deadZoneM) {
        add({
          code: 'launch-too-short', severity: 'fail', value: lenM, unit: 'm', source: 'viavi-launch',
          message: `${how}: ${fm(lenM)} of launch cable is inside the front dead zone of the ${pulse} ns pulse (about ${fm(rec.deadZoneM)}${frontSat ? ', the front reflection saturates' : ''}), so the first connector of the fiber cannot be measured at all.`,
          suggestion: `Use a launch cable of at least ${fm(rec.minM)} for a ${pulse} ns pulse (VIAVI: ${fm(10)} to ${fm(20)} up to 30 ns, ${fm(100)} to ${fm(200)} at 100 to 300 ns, ${fm(1000)} to ${fm(2000)} at 3 us and up), or a shorter pulse.`,
        });
      } else if (lenM < rec.minM) {
        add({
          code: 'launch-too-short', severity: 'warn', value: lenM, unit: 'm', source: 'viavi-launch',
          message: `${how}: ${fm(lenM)} is shorter than recommended for a ${pulse} ns pulse (${fm(rec.minM)}): there is little clean backscatter before the first connector, so its loss reading is rough.`,
          suggestion: `Use a launch cable of at least ${fm(rec.minM)} for this pulse (VIAVI: ${fm(100)} to ${fm(200)} at 100 to 300 ns; AFL: ${fm(150)} for links up to ${fm(2000)}, ${fm(1000)} for longer links), or a shorter pulse.`,
        });
      }
    }
  } else {
    add({
      code: 'no-launch-cable', severity: 'info', source: 'fluke-olts-otdr',
      message: `No launch cable found: distances start at the OTDR port, and the first connector of the fiber is inside the front dead zone (about ${fm(dz.adzSat)} after a strong reflection at ${pulse} ns), so it cannot be graded.`,
      suggestion: `For acceptance or a connector problem near the hut, shoot with a launch cable of at least ${fm(rec.minM)}. If one was used, label its end (or give its length) so the analysis knows.`,
    });
  }
  const span = opts.span;
  if (span && span.end.cable) {
    const farEnd = t.endM;
    if (farEnd !== null) {
      const lenR = farEnd - span.end.xM;
      const r = recommendedLaunchM(pulse, lam, !!span.receiveEvent?.saturated);
      if (lenR < r.minM) {
        add({
          code: 'receive-too-short', severity: lenR < r.deadZoneM ? 'fail' : 'warn', value: lenR, unit: 'm', source: 'viavi-launch',
          message: `${otdr}The receive cable is ${fm(lenR)} (from ${fm(span.end.xM)} to the far end at ${fm(farEnd)}), shorter than recommended for a ${pulse} ns pulse (${fm(r.minM)}): the backscatter after the last connector is ${lenR < r.deadZoneM ? 'inside its dead zone, so it cannot be measured' : 'too short for a clean reading'}.`,
          suggestion: `Use a receive cable of at least ${fm(r.minM)} for this pulse, or a shorter pulse.`,
        });
      }
    }
  }

  // ── far end: in the noise, or too little dynamic range left
  const exp = opts.expectedLengthM !== undefined && Number.isFinite(opts.expectedLengthM) ? opts.expectedLengthM : null;
  let snr: number | null = null;
  const endM = t.endM;
  // (the light seen to the end of the record, src/trace/analyze.ts: no clear end within it, and the floor the analysis has
  // is the trace's own last samples, so no signal to noise is read against it)
  if (endM === null || recordEndsLit(t)) {
    add({
      code: 'end-not-found', severity: 'fail', source: 'exfo-an142',
      message: `The trace never reaches a clear end of the fiber within the ${fkm(t.meta.rangeM)} record: the fiber runs past the range, or the signal fades into the noise first.`,
      suggestion: 'Shoot again with a longer range (1.5 to 2 times the fiber length), a wider pulse and a longer averaging time. If the fiber is long, shoot from the other end too.',
    });
  } else {
    snr = endSnr(t, sor)?.snrDb ?? null;
    const tolEnd = exp !== null ? Math.max(endAllowance(t, exp).recordsM, 2 * W) : 0;
    const short = exp !== null && endM < exp - tolEnd;
    if (snr !== null) {
      const basis = L0 > 0 ? ' past the end of the launch cable' : '';
      const where = `${fm(endM - L0)}${basis}${short ? `, ${fm(exp! - endM)} short of the expected length (${fm(exp! - L0)}${basis})` : ''}`;
      if (snr < 2 || (short && snr < 5)) {
        add({
          code: 'end-in-noise', severity: 'fail', value: snr, unit: 'dB', source: 'exfo-an142',
          message: `The far end is in the noise: just before the end at ${where} the backscatter is only ${f1(snr)} dB above the noise floor. ${short ? 'The trace fades out there, so this may be where the signal ran out, not a break.' : 'The end position and the loss near it are not reliable.'}`,
          suggestion: 'Shoot again with a wider pulse and a longer averaging time (4 times the time lowers the noise about 1.5 dB), or shoot from the other end. The OTDR needs about 5 to 8 dB more dynamic range than the fiber loss (EXFO).',
        });
      } else if (snr < 5) {
        add({
          code: 'low-snr-at-end', severity: 'warn', value: snr, unit: 'dB', source: 'exfo-an142',
          message: `Little dynamic range is left at the far end: the backscatter just before ${fp(endM)} is ${f1(snr)} dB above the noise floor (5 to 8 dB is the usual margin). Losses near the end are noisy.`,
          suggestion: 'Use a wider pulse or a longer averaging time for the far part of the fiber, or shoot it from the other end.',
        });
      }
    }
  }

  // ── averaging time for the range
  const at = t.meta.averagingTimeS;
  // From the OTDR port, launch cable included (the expected length is past the launch cable: add it back).
  const fiberLen = exp !== null ? exp + L0 : endM !== null ? endM - frontX : null;
  if (at !== null && at !== undefined && at > 0) {
    const L = fiberLen ?? t.meta.rangeM;
    const minS = L <= 2000 ? 10 : L <= 20000 ? 20 : 30;
    if (at < minS) {
      const ok = snr !== null && snr >= 5;
      const where = L0 > 0 && fiberLen !== null ? `, measured from the OTDR port` : '';
      add({
        code: 'short-averaging', severity: ok ? 'info' : 'warn', value: at, unit: 's', source: 'huawei-otdr',
        message: `Averaging time ${at < 1 ? f1(at) : Math.round(at)} s is short for a ${fkm(L)} fiber${where}. At least ${minS} s is needed here${ok ? ', though the far end is still clear of the noise' : '; small events and the far end can be lost in the noise'}.`,
        suggestion: `Average for ${minS} s or more (Huawei recommends 20 to 30 s). Each doubling of the averaging time lowers the noise by about 0.75 dB; 4 times as long, about 1.5 dB.`,
      });
    }
  }

  // ── acquisition range vs fiber length
  const recordM = sor ? sor.data.n * sor.data.spacingM : t.meta.rangeM;
  if (fiberLen !== null && fiberLen > 0 && recordM > 0) {
    const ratio = recordM / fiberLen;
    const portBasis = L0 > 0 ? ', measured from the OTDR port with the launch cable included' : '';
    if (ratio < 1.0) {
      add({
        code: 'range-too-short', severity: 'fail', value: ratio, unit: 'x', source: 'huawei-otdr + afl-otdr-faq',
        message: `The range (${fkm(recordM)}) is shorter than the fiber: ${fkm(fiberLen)} long${portBasis}${exp !== null ? ', as expected' : ''}. The trace stops before the far end.`,
        suggestion: `Set the range to 1.5 to 2 times the fiber length (${fkm(1.5 * fiberLen)} to ${fkm(2 * fiberLen)}), counting the launch and receive cables.`,
      });
    } else if (ratio < 1.5) {
      add({
        code: 'range-too-short', severity: 'warn', value: ratio, unit: 'x', source: 'huawei-otdr',
        message: `The range (${fkm(recordM)}) is only ${f2(ratio)} times the fiber length, which is ${fkm(fiberLen)} long${portBasis}. Ghosts of the far end from the previous pulse can fold into the trace, and the noise floor is hard to measure.`,
        suggestion: `Use the next range up: 1.5 to 2 times the fiber length (${fkm(1.5 * fiberLen)} to ${fkm(2 * fiberLen)}).`,
      });
    }
  }

  // ── IOR on the unit vs the cable's group index
  const gi = opts.cableGroupIndex;
  if (gi !== undefined && gi !== null && Number.isFinite(gi) && gi > 1.3 && gi < 1.7 && ior > 1.3 && ior < 1.7) {
    const d = ior - gi;
    const perKm = 1000 * (1 - ior / gi);
    if (Math.abs(d) >= 0.0003) {
      const atEnd = endM !== null ? endM * (1 - ior / gi) : null;
      add({
        code: 'ior-mismatch', severity: Math.abs(d) >= 0.001 ? 'warn' : 'info', value: d, unit: 'IOR', source: 'huawei-otdr',
        message: `The unit was set to IOR ${ior.toFixed(4)}; the cable spec gives ${gi.toFixed(4)} at ${lam} nm. Every distance on the screen reads ${fm(Math.abs(perKm))} per km ${perKm > 0 ? 'long' : 'short'}${atEnd !== null ? ` (about ${fm(Math.abs(atEnd))} at the ${fp(endM!)} end)` : ''}, and so does every distance read from this trace.`,
        suggestion: `Set the IOR on the unit to ${gi.toFixed(4)} for this cable at ${lam} nm before the next shot.`,
      });
    }
  }

  // ── wavelength vs fiber type
  const lamMode = modeForWavelength(lam);
  const recordMode = modeOfFiberType(opts.cableFiberType);
  const fileMode = sor ? modeOfSorFiberType(sor.general.fiberType) : null;
  const wlWord = (m: FiberMode) => (m === 'multimode' ? 'a multimode wavelength (850 / 1300 nm)' : 'a single-mode wavelength (1310 / 1550 / 1625 nm)');
  const fixFor = (m: FiberMode) => (m === 'multimode' ? 'Shoot multimode fiber with a multimode OTDR module at 850 and 1300 nm and a multimode launch cable of the same core size.' : 'Shoot single-mode fiber with a single-mode module at 1310 and 1550 nm (1625 nm for bends) and a single-mode launch cable.');
  if (recordMode && recordMode !== lamMode) {
    add({
      code: 'wavelength-fiber-mismatch', severity: 'fail', source: 'default',
      message: `The trace was shot at ${lam} nm, ${wlWord(lamMode)}, but the cable record says the fiber is ${opts.cableFiberType} (${recordMode}). Losses and the end on this trace do not mean what they would on the right fiber.`,
      suggestion: fixFor(recordMode) + ' If the record is wrong, fix the fiber type there.',
    });
  } else if (fileMode && fileMode !== lamMode) {
    add({
      code: 'wavelength-fiber-mismatch', severity: 'fail', source: 'sor-fiber-type',
      message: `The file says the fiber is ${fileMode} (SR-4731 fiber type ${sor!.general.fiberType}), but the trace was shot at ${lam} nm, ${wlWord(lamMode)}.`,
      suggestion: fixFor(fileMode) + ' If the fiber type in the file is just the unit default, set it correctly on the unit.',
    });
  }
  if (recordMode && fileMode && recordMode !== fileMode) {
    add({
      code: 'fiber-type-conflict', severity: 'warn', source: 'sor-fiber-type',
      message: `The file says the fiber is ${fileMode} (SR-4731 fiber type ${sor!.general.fiberType}); the cable record says ${opts.cableFiberType} (${recordMode}). Many units write G.652 by default.`,
      suggestion: 'Check which fiber this is and set the fiber type on the unit (or in the record) so they agree.',
    });
  }

  // ── saturation
  if (frontSat) {
    add({
      code: 'saturated-front', severity: 'warn', source: 'exfo-an142',
      message: `The reflection at the OTDR port saturates the receiver: the front dead zone grows to about ${fm(dz.adzSat)} at ${pulse} ns, hiding everything that close to the unit.`,
      suggestion: `Inspect and clean the OTDR port and the launch cable connector (IEC 61300-3-35 inspection), use an APC launch cable if the port is APC, and a launch cable longer than ${fm(recommendedLaunchM(pulse, lam, true).minM)}.`,
    });
  }
  const satEv = real.filter((e) => e.saturated && e.type !== 'front' && e.type !== 'end' && Math.abs(e.xM - frontX) > Math.max(2 * W, 5));
  if (satEv.length) {
    add({
      code: 'saturated-events', severity: 'warn', source: 'exfo-an142', eventIds: satEv.map((e) => e.id),
      message: `${otdr}${satEv.length === 1 ? 'The reflection' : 'Reflections'} at ${satEv.slice(0, 5).map((e) => fm(e.xM)).join(', ')} saturate${satEv.length === 1 ? 's' : ''} the receiver: reflectance cannot be measured there, and about ${fm(dz.adzSat)} after each one is blind (attenuation dead zone). A saturated connector inside a fiber is usually dirty, open or damaged.`,
      suggestion: 'Inspect and clean those connectors, reseat them, and re-shoot with a shorter pulse to measure their reflectance.',
    });
  }

  // ── ghosts
  const ghosts = events.filter((e) => e.flags.includes('possible-ghost') || e.role === 'ghost');
  if (ghosts.length) {
    const unlabeled = ghosts.filter((e) => e.role !== 'ghost');
    add({
      code: 'ghosts', severity: unlabeled.length ? 'warn' : 'info', source: 'default', eventIds: ghosts.map((e) => e.id),
      message: `${otdr}${ghosts.length === 1 ? 'A ghost' : `${ghosts.length} ghosts`} at ${ghosts.slice(0, 5).map((e) => { const g = e.flags.find((f) => f.startsWith('ghost-at ')); return fm(e.xM) + (g ? ` (${reunitText(g.slice(9))})` : ''); }).join(', ')}: a double bounce between strong reflections, not a real event. It is left out of the fault pick and the span.`,
      suggestion: 'Clean or cap the strong reflections that make it (often the far-end connector: put it on a receive cable or index-match it), use an APC launch cable, or change the range so the ghost moves; a real event stays put.',
    });
  }

  // ── second wavelength
  const others = (opts.otherWavelengthsNm ?? []).filter((x) => Number.isFinite(x) && Math.abs(x - lam) > 5);
  const set = [lam, ...others];
  if (lamMode === 'singlemode') {
    const hasShort = set.some((x) => x < 1400);
    const hasLong = set.some((x) => x >= 1500);
    if (!(hasShort && hasLong)) {
      add({
        code: 'single-wavelength', severity: 'info', source: 'default',
        message: hasShort
          ? `Only ${lam} nm was shot. Bends and crushes lose much more at 1550 / 1625 nm than at 1310 nm, so a bend can hide on this trace.`
          : `Only ${lam} nm was shot. Without 1310 nm there is nothing to compare: a loss that is bigger at the longer wavelength is a bend; the same at both is a splice or connector.`,
        suggestion: hasShort ? 'Shoot 1550 nm (or 1625 nm) on the same fiber with the same launch cable and compare the events.' : 'Shoot 1310 nm on the same fiber with the same launch cable and compare the events.',
      });
    }
  } else {
    const has850 = set.some((x) => x < 1000);
    const has1300 = set.some((x) => Math.abs(x - 1300) <= 5);
    if (!(has850 && has1300)) {
      add({
        code: 'single-wavelength', severity: 'info', source: 'default',
        message: `Only ${lam} nm was shot on this multimode fiber. The two multimode wavelengths (850 and 1300 nm) see bends, stress and the launch conditions differently, so one alone can hide a problem.`,
        suggestion: `Shoot ${has850 ? '1300' : '850'} nm on the same fiber with the same launch cable.`,
      });
    }
  }

  return out.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.code.localeCompare(b.code));
}

/** The worst severity in a list of findings, or 'ok' when there are none worse than info. */
export function worstSeverity(findings: Finding[]): Severity | 'ok' {
  if (findings.some((f) => f.severity === 'fail')) return 'fail';
  if (findings.some((f) => f.severity === 'warn')) return 'warn';
  return findings.length ? 'info' : 'ok';
}
