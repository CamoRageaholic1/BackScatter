/**
 * The largest drop in the samples that no event explains, between two neighbouring events: one straight line of fiber, then
 * the same line lower. The span's loss spreads such a drop over the whole length, where a long fiber hides it. Read as the
 * offset between two windows fitted with one common slope, so that neither a steeper fiber nor a smooth recovery reads as a
 * drop. Moves no event and adds none; span/grade.ts gives no PASS over it.
 */
import { smoothing, type FallSamples } from './last-fall.js';

export interface UnlistedLoss { xM: number; lossDb: number; seDb: number }

/** A drop smaller than this (dB) is under every splice limit. */
const LEAST_DB = 0.3;
/** The largest of many readings: it has to stand this many standard errors over LEAST_DB. */
const CLEAR_SE = 5;
/** The readings (eight to a window) a stretch needs to show how far it wanders. */
const WANDER_READINGS = 64;
/** The least samples in a window. */
const WINDOW_SAMPLES = 32;

/** The standard deviation of the middle of a list: a few real drops in it do not count. */
function spread(v: number[]): number {
  const mid = (x: number[]) => Float64Array.from(x).sort()[x.length >> 1], c = mid(v);
  return 1.4826 * mid(v.map((x) => Math.abs(x - c)));
}

/** events: every listed one (display m). Read from fromM to toM (display m), clear of each event's own dead zone. */
export function unlistedLoss(s: FallSamples, events: readonly { xM: number; reflective: boolean }[], fromM: number, toM: number, endReflective = false): UnlistedLoss | null {
  const W = Math.max(1, Math.round(s.pulseWidthM / s.dx)), at = (m: number) => Math.round((m - s.x0M) / s.dx);
  const lo = Math.max(5, at(fromM)), hi = Math.min(s.n, at(toM));
  // (half the space between the windows: the drop itself, or the drop under a reflection nobody listed)
  const gaps = [W + 2, 4 * W + 2];
  if (hi - lo < 2 * (WINDOW_SAMPLES + gaps[0])) return null;
  // (running sums: a window's fit costs the same however long it is)
  const m = hi - lo, sy = new Float64Array(m + 1), sxy = new Float64Array(m + 1), syy = new Float64Array(m + 1), y0 = s.trace[lo];
  for (let i = 0; i < m; i++) { const y = s.trace[lo + i] - y0; sy[i + 1] = sy[i] + y; sxy[i + 1] = sxy[i] + i * y; syy[i + 1] = syy[i] + y * y; }
  const fit = (a: number, n: number) => {
    const my = (sy[a + n] - sy[a]) / n, c = a + (n - 1) / 2;
    return { my, sxy: sxy[a + n] - sxy[a] - c * n * my, syy: syy[a + n] - syy[a] - n * my * my };
  };
  /** The drop at p + n + gap, windows of n samples: the offset between two parallel lines, and its standard error. */
  const drop = (p: number, n: number, gap: number) => {
    const sxx = (n * (n * n - 1)) / 12, d = n + 2 * gap, u = fit(p, n), v = fit(p + d, n), k = (u.sxy + v.sxy) / (2 * sxx);
    const res = Math.max(0, u.syy + v.syy - 2 * k * (u.sxy + v.sxy) + 2 * k * k * sxx) / (2 * n - 3);
    return { loss: u.my - v.my + k * d, se: Math.sqrt(res * (2 / n + (d * d) / (2 * sxx))) };
  };
  // (past a reflection: its pulse, and the receiver's recovery from it; a splice or a bend leaves only its pulse)
  // (before a stop: a reflection starts sharply, so half a pulse width; a splice can be placed late on its own slope)
  const stops = [{ k: lo, clear: 0, before: 2 * W }, ...events.map((e) => ({ k: at(e.xM), clear: (e.reflective ? 8 : 2) * W, before: Math.ceil((e.reflective ? 0.5 : 2) * W) })).filter((e) => e.k > lo && e.k < hi).sort((a, b) => a.k - b.k), { k: hi, clear: 0, before: Math.ceil((endReflective ? 0.5 : 2) * W) }];
  let best: { k: number; n: number; gap: number; loss: number; se: number; score: number } | null = null;
  for (let j = 0; j + 1 < stops.length; j++) {
    const a = stops[j].k - lo + stops[j].clear, b = stops[j + 1].k - lo - stops[j + 1].before;
    for (const gap of gaps) for (let n = Math.max(WINDOW_SAMPLES, 2 * W); 2 * n + 2 * gap <= b - a; n *= 2) {
      const step = Math.max(1, n >> 3), all: { loss: number; se: number }[] = [];
      for (let p = a; p + 2 * n + 2 * gap <= b; p += step) all.push(drop(p, n, gap));
      // (how far this stretch wanders on its own at this width: real noise is not as even as the fit takes it to be)
      const wander = all.length >= WANDER_READINGS ? spread(all.map((d) => d.loss)) : 0;
      for (let i = 0; i < all.length; i++) {
        const { loss } = all[i], se = Math.max(all[i].se, wander), score = (loss - LEAST_DB) / Math.max(se, 1e-3), p = a + i * step;
        if (!(score > CLEAR_SE) || (best && score <= best.score)) continue;
        // (a real drop stays down: it is there at every width up to the widest there is room for)
        const mid = p + n + gap, room = Math.min(mid - gap - a, b - mid - gap);
        let stays = true;
        for (let w = n; stays && w < room; ) { w = Math.min(2 * w, room); stays = drop(mid - gap - w, w, gap).loss >= Math.max(LEAST_DB, loss / 2); }
        if (!stays) continue;
        best = { k: lo + p + n + gap, n, gap, loss, se, score };
      }
    }
  }
  if (!best) return null;
  // (neighbouring samples share noise: count it once the place is known)
  const n = best.n, shared = (p: number) => {
    // (about the window's own line: another slope would read as shared noise)
    const dbKm = (-fit(p - lo, n).sxy / ((n * (n * n - 1)) / 12) / s.dx) * 1000;
    return smoothing(s, p, p + n, dbKm);
  };
  const a = best.k - best.gap - n, k = best.k + best.gap, corr = Math.max(shared(a), shared(k));
  const seDb = best.se * corr;
  return (best.loss - LEAST_DB) / seDb > CLEAR_SE ? { xM: s.x0M + best.k * s.dx, lossDb: best.loss, seDb } : null;
}
