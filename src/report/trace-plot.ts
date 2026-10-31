/**
 * The OTDR trace for a printed report, drawn as vector paths the way the web page draws it
 * (src/web/static/app.js draw()): a min/max envelope per column with its centre line, OTDR events
 * as triangles at the top, events found by the analysis as diamonds at the bottom, the fault as a
 * heavy line. On paper it is grey scale on white: every marker differs by shape and line style, not
 * by colour, so it survives a black and white printer.
 */
import type { Pdf } from './pdf.js';
import { INK } from './pdf.js';
import type { ReportTrace } from './types.js';
import { M_PER_FT } from '../units.js';
import { fmt, fmtDist, num, unitSym } from './text.js';

export interface PlotMarker { id: string; xM: number; kind: 'otdr' | 'engine' | 'hand'; labeled: boolean; fault: boolean }
export interface PlotSpan { startM: number; endM: number; lengthM: number; lossDb: number | null }
export interface Box { x: number; y: number; w: number; h: number }

/** Dark inks by wavelength (the page's hues, darkened so the line prints solid in grey scale). */
const INK_BY_LAMBDA: Record<number, string> = { 1310: '#1F4E8C', 1550: '#9A4A0E', 1625: '#1E6B43', 1650: '#5B3A96' };

const LABEL_ROWS = 3;
const ROW_H = 8.5;
const AXIS_L = 34;
const TICKS_H = 12;

interface Series { x0: number; step: number; count: number; lo(i: number): number; hi(i: number): number; x1: number }

function seriesOf(t: ReportTrace | undefined): Series | null {
  if (!t) return null;
  const dx = num(t.spacingM);
  if (dx === null || !(dx > 0)) return null;
  const x0 = num(t.offsetM) ?? 0;
  const s = t.samplesDb;
  if (s && s.length >= 2) {
    return { x0, step: dx, count: s.length, lo: (i) => Number(s[i]), hi: (i) => Number(s[i]), x1: x0 + (s.length - 1) * dx };
  }
  const mn = t.min, mx = t.max;
  if (mn && mx && Math.min(mn.length, mx.length) >= 2) {
    const bs = num(t.binSamples) && t.binSamples! >= 1 ? t.binSamples! : 1;
    const step = dx * bs;
    const count = Math.min(mn.length, mx.length);
    return { x0, step, count, lo: (i) => Number(mn[i]), hi: (i) => Number(mx[i]), x1: x0 + count * step };
  }
  return null;
}

export function niceStep(range: number, target: number): number {
  const raw = range / Math.max(1, target);
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

/** Height the plot needs for a box of this height (label band + plot + ticks + legend). */
export const PLOT_EXTRA = LABEL_ROWS * ROW_H + TICKS_H + 14;

/**
 * Draw the trace in box (box.h includes the label band above the plot, the tick labels and the legend).
 * Returns how many marker labels were left off where events crowd together.
 */
export function drawTrace(p: Pdf, box: Box, trace: ReportTrace | undefined, markers: PlotMarker[], span: PlotSpan | undefined, wavelengthNm: number | null): { omittedLabels: number } {
  const d = p.doc;
  const band = LABEL_ROWS * ROW_H;
  const px = box.x + AXIS_L, pw = box.w - AXIS_L - 2;
  const py = box.y + band, ph = box.h - band - TICKS_H - 14;
  const s = seriesOf(trace);
  const inside = markers.filter((m) => num(m.xM) !== null);

  // frame first, so an empty plot still reads as a plot
  d.save().lineWidth(0.6).strokeColor(INK.rule).rect(px, py, pw, ph).stroke().restore();
  if (!s) {
    p.text('No trace data', px, py + ph / 2 - 5, { size: 9, color: INK.muted, align: 'center' }, pw);
    legend(p, box.x + AXIS_L, py + ph + TICKS_H + 2, !!span);
    return { omittedLabels: 0 };
  }

  // x range: the data, trimmed to a little past the last event (the noise after the end is not news)
  let X0 = s.x0, X1 = s.x1;
  let last = -Infinity;
  for (const m of inside) if (m.xM > last) last = m.xM;
  if (span && num(span.endM) !== null && span.endM > last) last = span.endM;
  if (Number.isFinite(last) && last > X0 && last < X1) X1 = Math.min(X1, last + Math.max(0.1 * (last - X0), 30 * s.step, 50));
  if (!(X1 - X0 > Math.max(5, 8 * s.step))) X1 = X0 + Math.max(5, 8 * s.step);

  // min/max per column, two columns per point
  const cols = Math.max(16, Math.min(1400, Math.floor(pw * 2)));
  const top = new Float64Array(cols), bot = new Float64Array(cols);
  let lo = Infinity, hi = -Infinity;
  for (let c = 0; c < cols; c++) {
    const xa = X0 + ((X1 - X0) * c) / cols, xb = X0 + ((X1 - X0) * (c + 1)) / cols;
    let ia = Math.ceil((xa - s.x0) / s.step), ib = Math.ceil((xb - s.x0) / s.step) - 1;
    if (ib < ia) ia = ib = Math.round(((xa + xb) / 2 - s.x0) / s.step);
    ia = Math.max(0, ia); ib = Math.min(s.count - 1, ib);
    let mn = Infinity, mx = -Infinity;
    for (let i = ia; i <= ib; i++) {
      const a = s.lo(i), b = s.hi(i);
      if (Number.isFinite(a) && a < mn) mn = a;
      if (Number.isFinite(b) && b > mx) mx = b;
    }
    if (mn > mx) { top[c] = Number.NaN; bot[c] = Number.NaN; continue; }
    top[c] = mx; bot[c] = mn;
    if (mn < lo) lo = mn;
    if (mx > hi) hi = mx;
  }
  if (!Number.isFinite(lo)) { lo = -40; hi = 0; }
  const pad = Math.max(1, (hi - lo) * 0.06);
  lo -= pad; hi += pad;
  if (hi - lo < 3) { const mid = (hi + lo) / 2; lo = mid - 1.5; hi = mid + 1.5; }
  const X = (x: number) => px + ((x - X0) / (X1 - X0)) * pw;
  const Y = (v: number) => py + ((hi - v) / (hi - lo)) * ph;

  // grid and ticks
  const tick = { size: 6.5, color: INK.muted };
  // The distance axis ticks are round numbers in the report's unit (feet or meters); positions are meters.
  const perUnit = unitSym() === 'ft' ? M_PER_FT : 1;
  const xs = niceStep((X1 - X0) / perUnit, Math.max(3, Math.floor(pw / 62)));
  const xTicks: number[] = [];
  for (let tx = Math.ceil(X0 / perUnit / xs) * xs; tx * perUnit <= X1 + 1e-9; tx += xs) xTicks.push(tx);
  d.save().lineWidth(0.35).strokeColor(INK.grid);
  for (const tx of xTicks) d.moveTo(X(tx * perUnit), py).lineTo(X(tx * perUnit), py + ph);
  const ys = niceStep(hi - lo, Math.max(3, Math.floor(ph / 26)));
  for (let ty = Math.ceil(lo / ys) * ys; ty <= hi + 1e-9; ty += ys) d.moveTo(px, Y(ty)).lineTo(px + pw, Y(ty));
  d.stroke().restore();
  for (const tx of xTicks) {
    const label = perUnit !== 1 ? fmt(tx, 0) + ' ft' : xs >= 1000 ? fmt(tx / 1000, xs >= 10000 ? 0 : 1) + ' km' : fmt(tx, 0) + ' m';
    p.text(label, X(tx * perUnit) - 30, py + ph + 3, { ...tick, align: 'center' }, 60);
  }
  for (let ty = Math.ceil(lo / ys) * ys; ty <= hi + 1e-9; ty += ys) p.text(fmt(ty, ys < 1 ? 1 : 0), box.x, Y(ty) - 3.5, { ...tick, align: 'right' }, AXIS_L - 4);
  p.text('dB', box.x, py - 9, { ...tick, align: 'right' }, AXIS_L - 4);

  // the trace, clipped to the plot
  const ink = (wavelengthNm !== null && INK_BY_LAMBDA[wavelengthNm]) || '#222222';
  d.save();
  d.rect(px, py, pw, ph).clip();
  const cx = (c: number) => px + ((c + 0.5) / cols) * pw;
  let c = 0;
  while (c < cols) {
    while (c < cols && !Number.isFinite(top[c])) c++;
    const a = c;
    while (c < cols && Number.isFinite(top[c])) c++;
    if (c - a < 1) continue;
    const pts: Array<[number, number]> = [];
    for (let k = a; k < c; k++) pts.push([cx(k), Y(top[k])]);
    for (let k = c - 1; k >= a; k--) pts.push([cx(k), Y(bot[k]) + 0.01]);
    if (pts.length >= 3) d.polygon(...pts).fillColor(ink, 0.22).fill();
    d.lineWidth(0.7).strokeColor(ink).lineJoin('round');
    d.moveTo(cx(a), Y((top[a] + bot[a]) / 2));
    for (let k = a + 1; k < c; k++) d.lineTo(cx(k), Y((top[k] + bot[k]) / 2));
    d.stroke();
  }
  d.fillColor(INK.text, 1);

  // event markers
  const vis = inside.filter((m) => m.xM >= X0 && m.xM <= X1);
  for (const m of vis) {
    const x = X(m.xM);
    if (m.fault) continue;
    if (m.kind === 'engine') d.lineWidth(0.45).strokeColor(INK.faint).dash(0.8, { space: 1.8 });
    else if (m.kind === 'hand') d.lineWidth(0.6).strokeColor('#333333').dash(3, { space: 1.5 });
    else d.lineWidth(0.5).strokeColor('#666666').dash(2, { space: 2 });
    d.moveTo(x, py).lineTo(x, py + ph).stroke().undash();
    if (m.kind === 'engine') d.lineWidth(0.7).strokeColor(INK.text).polygon([x, py + ph - 9], [x + 3, py + ph - 6], [x, py + ph - 3], [x - 3, py + ph - 6]).fillAndStroke('#FFFFFF', INK.text);
    else if (m.kind === 'hand') d.lineWidth(0.8).rect(x - 2.4, py + 1, 4.8, 4.8).fillAndStroke('#FFFFFF', INK.text);
    else d.polygon([x - 3.2, py], [x + 3.2, py], [x, py + 5]).fill('#333333');
  }

  // span: start and end lines with a dimension line near the bottom (over the markers)
  if (span && num(span.startM) !== null && num(span.endM) !== null && span.endM > span.startM) {
    const a = X(span.startM), b = X(span.endM), yb = py + ph - 9;
    d.lineWidth(0.9).strokeColor(INK.text).undash();
    for (const x of [a, b]) if (x >= px && x <= px + pw) d.moveTo(x, py).lineTo(x, py + ph);
    d.stroke();
    const l = Math.max(a, px), r = Math.min(b, px + pw);
    if (r - l > 12) {
      d.lineWidth(0.6).moveTo(l + 4, yb).lineTo(r - 4, yb).stroke();
      if (a >= px) d.polygon([l, yb], [l + 5, yb - 2.2], [l + 5, yb + 2.2]).fill(INK.text);
      if (b <= px + pw) d.polygon([r, yb], [r - 5, yb - 2.2], [r - 5, yb + 2.2]).fill(INK.text);
      const txt = `span ${fmtDist(span.lengthM)}${num(span.lossDb) !== null ? ', ' + fmt(span.lossDb, 2) + ' dB' : ''}`;
      const tw = p.width(txt, { size: 6.5 }) + 6;
      if (tw < r - l - 10) {
        const mx = (l + r) / 2;
        d.rect(mx - tw / 2, yb - 4.5, tw, 9).fill('#FFFFFF');
        p.text(txt, mx - tw / 2, yb - 3.5, { size: 6.5, align: 'center' }, tw);
      }
    }
  }
  for (const m of vis.filter((q) => q.fault)) {
    d.lineWidth(1.6).strokeColor(INK.text).undash().moveTo(X(m.xM), py).lineTo(X(m.xM), py + ph).stroke();
  }
  d.restore();

  // labels in the band above the plot: the fault first, then left to right; crowded ones are left off
  const rows: Array<Array<[number, number]>> = Array.from({ length: LABEL_ROWS }, () => []);
  let omitted = 0;
  const order = vis.slice().sort((a, b) => (a.fault === b.fault ? a.xM - b.xM : a.fault ? -1 : 1));
  for (const m of order) {
    const st = { size: 6.5, bold: m.fault };
    const txt = (m.fault ? 'FAULT ' : '') + m.id + (m.labeled ? '*' : '');
    const w = p.width(txt, st);
    const x = X(m.xM);
    const l = Math.max(px, Math.min(px + pw - w, x - w / 2)), r = l + w;
    let placed = -1;
    for (let k = 0; k < LABEL_ROWS && placed < 0; k++) if (rows[k].every(([a, b]) => r + 2 < a || l - 2 > b)) placed = k;
    if (placed < 0) { omitted++; continue; }
    rows[placed].push([l, r]);
    const ly = box.y + placed * ROW_H;
    p.text(txt, l, ly, st);
    d.save().lineWidth(0.3).strokeColor(INK.faint).moveTo(x, ly + ROW_H - 1.2).lineTo(x, py).stroke().restore();
  }
  legend(p, box.x + AXIS_L, py + ph + TICKS_H + 2, !!span);
  return { omittedLabels: omitted };
}

function legend(p: Pdf, x0: number, y: number, withSpan: boolean): void {
  const d = p.doc;
  const st = { size: 6.5, color: INK.muted };
  let x = x0;
  const item = (draw: (x: number) => number, label: string) => {
    const w = draw(x);
    p.text(label, x + w + 3, y, st);
    x += w + 3 + p.width(label, st) + 12;
  };
  item((x) => { d.polygon([x, y + 1], [x + 6.4, y + 1], [x + 3.2, y + 6]).fill('#333333'); return 6.4; }, 'OTDR event');
  item((x) => { d.save().lineWidth(0.7).polygon([x + 3, y], [x + 6, y + 3], [x + 3, y + 6], [x, y + 3]).fillAndStroke('#FFFFFF', INK.text).restore(); return 6; }, 'found by the analysis');
  item((x) => { d.save().lineWidth(0.8).rect(x + 0.6, y + 0.6, 4.8, 4.8).fillAndStroke('#FFFFFF', INK.text).restore(); return 6; }, 'added by hand');
  item(() => 0, 'id* marked by hand');
  item((x) => { d.save().lineWidth(1.6).strokeColor(INK.text).moveTo(x + 3, y - 0.5).lineTo(x + 3, y + 7).stroke().restore(); return 6; }, 'fault');
  if (withSpan) item((x) => { d.save().lineWidth(0.9).strokeColor(INK.text).moveTo(x + 1, y - 0.5).lineTo(x + 1, y + 7).moveTo(x + 8, y - 0.5).lineTo(x + 8, y + 7).stroke().restore(); return 9; }, 'span start / end');
}
