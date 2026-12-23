/**
 * Where does sample 0 sit in the key-event (display) frame?
 *
 * SR-4731: the acquisition offset (AO) is the time from the front panel to the first data point,
 * and key events are reported from the user reference point, which is the user offset (UO, e.g. a
 * launch cable length) past the front panel. So x(i) = AO - UO + i * dx in display metres. This
 * matches Noyes/AFL, EXFO, Anritsu and OptixS files checked against their own trace data.
 *
 * The front panel offset (FPO) is the time from the first data point to the front panel, so where both are given AO = -FPO. Some
 * units (seen: Noyes OFL250, Anritsu MT9085) leave AO at 0 and give only FPO: sample 0 then sits FPO before the front panel, and
 * every reflection stands FPO past its key event. That is used only when the reflections show it.
 *
 * Files re-saved by PC software do not always keep the two consistent (seen: a FastReporter
 * re-save that moved the samples by -AO but kept AO in the header). So the header frame is checked
 * against the trace: reflective key events must sit on reflections. When a small set of known
 * alternative conventions lines the events up clearly better, it is used, with a warning.
 */
import type { SorKeyEvent } from '../contract.js';

export interface FrameInput {
  samplesDb: Float32Array;
  spacingM: number;
  events: SorKeyEvent[];
  pulseWidthM: number;
  acquisitionOffsetM: number;
  userOffsetM: number;
  frontPanelOffsetM: number;
}
export interface FrameScore { name: string; offsetM: number; score: number; hits: number; tested: number }
export interface FrameResult { offsetM: number; source: 'header' | 'aligned'; warnings: string[]; scores: FrameScore[] }

function median(a: number[]): number {
  if (!a.length) return Number.NaN;
  const s = a.slice().sort((u, v) => u - v);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

// Work per event is bounded: a pulse many thousands of samples wide (a long pulse on a fine
// spacing) must not make each test scan or sort a huge window.
const MAX_WIN = 4096, MAX_BASE = 256, MAX_TESTED = 64;

/** Height (dB) of the reflection a key event at display distance d would sit on, for offset o. */
function peakHeight(y: Float32Array, dx: number, wS: number, d: number, o: number): number | null {
  const n = y.length;
  const k = (d - o) / dx;
  if (!(k > -2 && k < n - 4)) return null;
  const tol = Math.min(MAX_WIN >> 2, Math.max(2, Math.ceil(0.4 * wS), Math.ceil(2 / dx)));
  const a = Math.max(0, Math.floor(k) - tol);
  const b = Math.min(n - 1, Math.ceil(k + Math.min(1.6 * wS, MAX_WIN)) + tol + 2);
  let pk = -1e9;
  for (let j = a; j <= b; j++) if (y[j] > pk) pk = y[j];
  const m = Math.min(MAX_BASE, Math.max(8, Math.ceil(2 * wS)));
  const before: number[] = [];
  for (let j = Math.max(0, a - m); j < a; j++) before.push(y[j]);
  let base: number;
  if (before.length >= 4) base = median(before);
  else {
    // at the start of the record: the level after the reflection
    const after: number[] = [];
    const s = Math.min(n - 1, b + Math.ceil(Math.min(2 * wS, MAX_WIN)) + 4);
    for (let j = s; j < Math.min(n, s + m); j++) after.push(y[j]);
    if (after.length < 4) return null;
    base = median(after);
  }
  return Math.max(0, pk - base);
}

/** How far past a key event (at sample `k`) the trace starts to climb, in samples, looking up to `far` samples on; null without a climb. */
function climbAfter(y: Float32Array, k: number, wS: number, far: number): number | null {
  const lead = Math.max(2, Math.ceil(0.25 * wS)), from = Math.max(0, Math.floor(k) - lead);
  const before = Array.from(y.subarray(Math.max(0, from - 32), Math.min(y.length, from + 4)));
  if (before.length < 4 || k > y.length - 4) return null;
  const base = median(before), noise = median(before.map((v) => Math.abs(v - base)));
  const need = base + Math.max(0.5, 8 * noise);
  for (let i = from; i <= Math.min(y.length - 1, k + Math.min(far + wS, MAX_WIN)); i++) if (y[i] > need) return i - k;
  return null;
}

export function chooseTraceOffset(inp: FrameInput): FrameResult {
  const { samplesDb: y, spacingM: dx, events } = inp;
  const ao = Number.isFinite(inp.acquisitionOffsetM) ? inp.acquisitionOffsetM : 0;
  const uo = Number.isFinite(inp.userOffsetM) ? inp.userOffsetM : 0;
  let header = ao - uo;
  const fpo = inp.frontPanelOffsetM;
  const unplaced: string[] = [];
  if (ao === 0 && fpo > 0 && dx > 0) {
    const w = Math.max(1, inp.pulseWidthM / dx), tol = Math.max(2, 0.25 * w, 1 / dx), shift = fpo / dx;
    const climbs = events.filter((e) => e.kind === 'reflective' || e.kind === 'saturated').slice(0, MAX_TESTED)
      .map((e) => climbAfter(y, (e.distanceM + uo) / dx, w, shift)).filter((c): c is number => c !== null);
    const at = (d: number) => climbs.filter((c) => Math.abs(c - d) <= tol && Math.abs(c - d) < Math.abs(c - (shift - d))).length;
    if (at(shift) > 0 && at(0) === 0) header = -fpo - uo;
    else if (at(0) === 0 && fpo > Math.max(inp.pulseWidthM, 2 * dx, 1)) {
      unplaced.push(`The file gives a front panel offset of ${fpo.toFixed(1)} m and no acquisition offset, and no reflection on the trace shows whether it counts: places read off the trace may be up to that much too far out.`);
    }
  }
  const out: FrameResult = { offsetM: header, source: 'header', warnings: unplaced, scores: [] };
  // the strongest reflections are the ones that show on the trace; a few dozen decide the frame
  const refl = events.filter((e) => (e.kind === 'reflective' || e.kind === 'saturated') && e.reflectanceDb !== null && Number.isFinite(e.distanceM))
    .sort((p, q) => (q.kind === 'saturated' ? 1 : 0) - (p.kind === 'saturated' ? 1 : 0) || (q.reflectanceDb! - p.reflectanceDb!))
    .slice(0, MAX_TESTED);
  if (!refl.length || !(dx > 0) || y.length < 16) return out;
  const wS = Math.max(1, inp.pulseWidthM / dx);
  const cands: Array<{ name: string; o: number }> = [
    { name: 'header (AO - UO)', o: header },
    { name: 'no acquisition offset (-UO)', o: -uo },
    { name: 'no user offset (AO)', o: ao },
    { name: 'acquisition offset reversed (-AO - UO)', o: -ao - uo },
    { name: 'none', o: 0 },
  ];
  const seen: number[] = [];
  for (const c of cands) {
    if (seen.some((s) => Math.abs(s - c.o) < Math.max(dx, 0.5))) continue;
    seen.push(c.o);
    let score = 0, hits = 0, tested = 0;
    for (const e of refl) {
      const h = peakHeight(y, dx, wS, e.distanceM, c.o);
      if (h === null) continue;
      tested++;
      score += Math.min(h, 6);
      if (h >= 0.25) hits++;
    }
    out.scores.push({ name: c.name, offsetM: c.o, score, hits, tested });
  }
  const h0 = out.scores[0];
  let best = h0;
  for (const s of out.scores) if (s.score > best.score) best = s;
  if (best !== h0 && best.hits > h0.hits && best.score > 1.5 * h0.score + 1.0) {
    out.offsetM = best.offsetM;
    out.source = 'aligned';
    const shift = best.offsetM - h0.offsetM;
    out.warnings.push(
      `Key events do not line up with the trace under the SR-4731 offsets (acquisition offset ${ao.toFixed(1)} m, user offset ${uo.toFixed(1)} m). ` +
      `They line up when the trace is moved ${shift > 0 ? '+' : ''}${shift.toFixed(1)} m (${best.name}). This happens with files re-saved by PC software: ` +
      `the stored event distances may be off by that much. Confirm against the instrument's original file or a fresh shot.`,
    );
  } else if (h0.tested >= 2 && h0.hits === 0) {
    out.warnings.push('None of the reflective key events could be confirmed on the trace data; event distances and the trace may not share a reference.');
  }
  return out;
}
