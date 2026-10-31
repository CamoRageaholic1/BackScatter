/**
 * The OTDR trace as PNG pictures, drawn on the server so the REST API, the CLI, MCP and the AI second
 * opinion all share one renderer (no browser canvas, no native dependency):
 *
 *   overview  1536 x 768: the whole trace (trimmed a little past the fiber end), a min/max envelope per
 *             pixel column, a dB grid with labels, distance ticks in meters (always meters: the picture is
 *             for reading positions, the server writes the user's unit in text), and the events: OTDR
 *             events as blue triangles at the top, engine events as red diamonds at the bottom, hand-added
 *             events as green squares at the top, the fault as a heavy orange line. Each marker carries its
 *             event id in the band above the plot.
 *   ends      1536 x 384: two zoomed panels, the first 5% of the overview (the launch) and the stretch
 *             around the fiber end (the receive side).
 *
 * No text from the file is ever drawn (only numbers, event ids the code assigned, and fixed words), so a
 * picture cannot carry an instruction written into a .sor field.
 */
import { createHash } from 'node:crypto';
import { Canvas, hex, type Rgb } from './raster.js';

export interface PlotEvent {
  id: string;
  xM: number;
  source: 'sor' | 'engine' | 'manual';
  type: string;
}

export interface PlotInput {
  samplesDb: ArrayLike<number>;
  spacingM: number;
  /** display meters of sample 0 (SorFile.data.offsetM, 0 when absent) */
  offsetM?: number;
  wavelengthNm?: number | null;
  events: PlotEvent[];
  /** the deterministic fault event (drawn as the heavy line) */
  faultId?: string | null;
  /** the fiber end or break estimate, display m */
  endM?: number | null;
}

/** How a panel maps pixels to display meters: pixel column px0 is x0M, px1 is x1M (linear). */
export interface PanelMap {
  name: 'overview' | 'launch' | 'end';
  px0: number;
  px1: number;
  py0: number;
  py1: number;
  x0M: number;
  x1M: number;
  dbTop: number;
  dbBottom: number;
  mPerPx: number;
}

export interface PlotImage {
  view: 'overview' | 'ends';
  png: Uint8Array;
  w: number;
  h: number;
  sha256: string;
  panels: PanelMap[];
  /** event labels left off where events crowd together */
  omittedLabels: number;
}

export const OVERVIEW_SIZE = { w: 1536, h: 768 } as const;
export const ENDS_SIZE = { w: 1536, h: 384 } as const;

const C = {
  bg: hex('#FFFFFF'),
  frame: hex('#9A9A9A'),
  grid: hex('#E4E4E4'),
  text: hex('#222222'),
  muted: hex('#555555'),
  trace: hex('#111111'),
  sor: hex('#1F5FBF'),
  sorLine: hex('#BCD2F2'),
  engine: hex('#C62828'),
  engineLine: hex('#F2C4C4'),
  manual: hex('#2E7D32'),
  manualLine: hex('#C2E2C4'),
  fault: hex('#E07000'),
} as const;

/** a grid never has more lines than this, whatever the axis (a tick step lost in float rounding must not loop) */
const MAX_TICKS = 100;
const SCALE = 2;
const ROW_H = 22;
const LABEL_ROWS = 3;

function niceStep(range: number, target: number): number {
  const raw = range / Math.max(1, target);
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

/** Drop the trailing zeros of a fixed-point number, and the point they leave behind. */
export const trimNum = (v: number, d: number) => {
  const s = v.toFixed(d);
  if (d <= 0) return s;
  let e = s.length;
  while (e > 0 && s[e - 1] === '0') e--;
  if (e === s.length) return s;
  if (s[e - 1] === '.') e--;
  return s.slice(0, e);
};

/** A distance tick label in meters or kilometers (the picture always uses meters). */
export function meterLabel(m: number, step: number): string {
  if (step >= 1000) return trimNum(m / 1000, step >= 10000 ? 0 : step % 1000 === 0 ? 0 : 1) + ' km';
  return trimNum(m, step >= 1 ? 0 : 1) + ' m';
}

interface Series {
  x0: number;
  dx: number;
  n: number;
  y: ArrayLike<number>;
}

function seriesOf(p: PlotInput): Series | null {
  const n = p.samplesDb.length;
  if (!(n >= 2) || !(p.spacingM > 0) || !Number.isFinite(p.spacingM)) return null;
  const x0 = p.offsetM ?? 0;
  // an offset or spacing that makes the axis non-finite cannot be drawn: "no trace data" instead
  if (!Number.isFinite(x0) || !Number.isFinite(x0 + (n - 1) * p.spacingM)) return null;
  return { x0, dx: p.spacingM, n, y: p.samplesDb };
}

/** The last display meter that has data. */
export function dataEndM(p: PlotInput): number {
  const s = seriesOf(p);
  return s ? s.x0 + (s.n - 1) * s.dx : 0;
}

/** The x range of the overview: the data, trimmed to a little past the fiber end (the noise after it stays partly in view). */
export function overviewRange(p: PlotInput): { x0: number; x1: number } {
  const s = seriesOf(p);
  if (!s) return { x0: 0, x1: 1 };
  const x0 = Math.max(0, s.x0);
  const dEnd = dataEndM(p);
  let last = -Infinity;
  for (const e of p.events) if (Number.isFinite(e.xM) && e.xM > last) last = e.xM;
  if (typeof p.endM === 'number' && Number.isFinite(p.endM) && p.endM > last) last = p.endM;
  let x1 = dEnd;
  if (Number.isFinite(last) && last > x0 && last < dEnd) x1 = Math.min(dEnd, last + Math.max(0.15 * (last - x0), 40 * s.dx, 200));
  if (!(x1 - x0 > 8 * s.dx)) x1 = Math.min(dEnd, x0 + 8 * s.dx);
  if (!(x1 > x0)) x1 = x0 + s.dx;
  return { x0, x1 };
}

/** Per-column min/max of the samples between xa and xb (the nearest sample when none falls inside). */
function columnRange(s: Series, xa: number, xb: number): [number, number] | null {
  let ia = Math.ceil((xa - s.x0) / s.dx);
  let ib = Math.ceil((xb - s.x0) / s.dx) - 1;
  if (ib < ia) {
    // fewer than one sample per column: interpolate at the column centre
    const t = ((xa + xb) / 2 - s.x0) / s.dx;
    if (t < 0 || t > s.n - 1) return null;
    const i = Math.min(s.n - 2, Math.floor(t));
    const f = t - i;
    const a = Number(s.y[i]), b = Number(s.y[i + 1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const v = a + f * (b - a);
    return [v, v];
  }
  ia = Math.max(0, ia);
  ib = Math.min(s.n - 1, ib);
  let lo = Infinity, hi = -Infinity;
  for (let i = ia; i <= ib; i++) {
    const v = Number(s.y[i]);
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo <= hi ? [lo, hi] : null;
}

interface PanelBox {
  name: PanelMap['name'];
  x: number;
  y: number;
  w: number;
  h: number;
  /** left margin for the dB labels, top band for event labels, bottom for ticks */
  left: number;
  top: number;
  bottom: number;
  right: number;
  caption?: string;
}

function drawPanel(cv: Canvas, s: Series | null, p: PlotInput, box: PanelBox, x0: number, x1: number): { map: PanelMap; omitted: number } {
  const px0 = box.x + box.left, px1 = box.x + box.w - box.right;
  const py0 = box.y + box.top, py1 = box.y + box.h - box.bottom;
  const pw = px1 - px0;
  const map: PanelMap = { name: box.name, px0, px1, py0, py1, x0M: x0, x1M: x1, dbTop: 0, dbBottom: -1, mPerPx: (x1 - x0) / pw };
  if (box.caption) cv.text(box.caption, box.x + box.left, box.y + 4, C.muted, SCALE);
  if (!s) {
    cv.strokeRect(px0, py0, pw, py1 - py0, C.frame);
    cv.text('no trace data', px0 + 20, (py0 + py1) / 2, C.muted, SCALE);
    return { map, omitted: 0 };
  }
  const cols = pw;
  const top = new Float64Array(cols).fill(Number.NaN), bot = new Float64Array(cols).fill(Number.NaN);
  let lo = Infinity, hi = -Infinity;
  for (let c = 0; c < cols; c++) {
    const r = columnRange(s, x0 + ((x1 - x0) * c) / cols, x0 + ((x1 - x0) * (c + 1)) / cols);
    if (!r) continue;
    bot[c] = r[0];
    top[c] = r[1];
    if (r[0] < lo) lo = r[0];
    if (r[1] > hi) hi = r[1];
  }
  if (!Number.isFinite(lo)) {
    lo = -40;
    hi = 0;
  }
  const pad = Math.max(0.5, (hi - lo) * 0.06);
  lo -= pad;
  hi += pad;
  if (hi - lo < 3) {
    const mid = (hi + lo) / 2;
    lo = mid - 1.5;
    hi = mid + 1.5;
  }
  map.dbTop = Math.round(hi * 100) / 100;
  map.dbBottom = Math.round(lo * 100) / 100;
  const X = (x: number) => px0 + ((x - x0) / (x1 - x0)) * pw;
  const Y = (v: number) => py0 + ((hi - v) / (hi - lo)) * (py1 - py0);

  // grid, ticks and labels
  const xs = niceStep(x1 - x0, Math.max(3, Math.floor(pw / 150)));
  const ys = niceStep(hi - lo, Math.max(3, Math.floor((py1 - py0) / 60)));
  for (let tx = Math.ceil(x0 / xs) * xs, k = 0; tx <= x1 + 1e-9 && k < MAX_TICKS; tx += xs, k++) {
    const x = X(tx);
    cv.line(x, py0, x, py1, C.grid);
    cv.line(x, py1, x, py1 + 6, C.frame);
    const label = meterLabel(tx, xs);
    const w = Canvas.textWidth(label, SCALE);
    cv.text(label, Math.max(box.x, Math.min(box.x + box.w - w, x - w / 2)), py1 + 10, C.text, SCALE);
  }
  for (let ty = Math.ceil(lo / ys) * ys, k = 0; ty <= hi + 1e-9 && k < MAX_TICKS; ty += ys, k++) {
    const y = Y(ty);
    cv.line(px0, y, px1, y, C.grid);
    const label = trimNum(ty, ys >= 1 ? 0 : ys >= 0.1 ? 1 : 2);
    const w = Canvas.textWidth(label, SCALE);
    cv.text(label, px0 - 8 - w, y - 7, C.text, SCALE);
  }
  cv.text('dB', box.x + 4, py1 + 10, C.muted, SCALE);
  cv.strokeRect(px0, py0, pw + 1, py1 - py0 + 1, C.frame);

  // events: pale dashed lines first (under the trace), markers after
  const clipBox = { x0: px0 + 1, y0: py0 + 1, x1: px1, y1: py1 };
  const vis = p.events.filter((e) => Number.isFinite(e.xM) && e.xM >= x0 && e.xM <= x1 && e.type !== 'front');
  cv.setClip(clipBox);
  for (const e of vis) {
    const x = X(e.xM);
    const pale = e.source === 'engine' ? C.engineLine : e.source === 'manual' ? C.manualLine : C.sorLine;
    cv.line(x, py0, x, py1, pale, 1, [4, 4]);
  }

  // the fault: a heavy line, under the trace so the trace stays readable at the event
  const fault = p.faultId ? vis.find((e) => e.id === p.faultId) : undefined;
  if (fault) cv.line(X(fault.xM), py0, X(fault.xM), py1, C.fault, 3);

  // the trace: one vertical span per column, joined to the previous column's middle so the line is unbroken
  let prevMid: number | null = null;
  for (let c = 0; c < cols; c++) {
    if (!Number.isFinite(top[c])) {
      prevMid = null;
      continue;
    }
    let yt = Y(top[c]), yb = Y(bot[c]);
    if (prevMid !== null) {
      yt = Math.min(yt, prevMid);
      yb = Math.max(yb, prevMid);
    }
    const x = px0 + c;
    cv.line(x, Math.round(yt) - 1, x, Math.round(yb) + 1, C.trace);
    prevMid = (Y(top[c]) + Y(bot[c])) / 2;
  }

  // markers
  for (const e of vis) {
    const x = X(e.xM);
    if (e.source === 'engine') cv.fillPolygon([[x, py1 - 18], [x + 7, py1 - 10], [x, py1 - 2], [x - 7, py1 - 10]], C.engine);
    else if (e.source === 'manual') cv.fillRect(x - 6, py0 + 2, 12, 12, C.manual);
    else cv.fillPolygon([[x - 8, py0 + 1], [x + 8, py0 + 1], [x, py0 + 14]], C.sor);
  }
  cv.setClip(null);

  // labels in the band above the plot: the fault first, then left to right; crowded ones are left off
  const rows = Math.max(1, Math.min(LABEL_ROWS, Math.floor((box.top - 6 - (box.caption ? ROW_H : 0)) / ROW_H)));
  const placed: Array<Array<[number, number]>> = Array.from({ length: rows }, () => []);
  let omitted = 0;
  const order = vis.slice().sort((a, b) => (a.id === p.faultId) === (b.id === p.faultId) ? a.xM - b.xM : a.id === p.faultId ? -1 : 1);
  const bandTop = py0 - rows * ROW_H;
  for (const e of order) {
    const isFault = e.id === p.faultId;
    const txt = isFault ? 'FAULT ' + e.id : e.id;
    const w = Canvas.textWidth(txt, SCALE);
    const x = X(e.xM);
    const l = Math.max(box.x + 2, Math.min(box.x + box.w - w - 2, x - w / 2)), r = l + w;
    let row = -1;
    for (let k = rows - 1; k >= 0 && row < 0; k--) if (placed[k].every(([a, b]) => r + 6 < a || l - 6 > b)) row = k;
    if (row < 0) {
      omitted++;
      continue;
    }
    placed[row].push([l, r]);
    const colour: Rgb = isFault ? C.fault : e.source === 'engine' ? C.engine : e.source === 'manual' ? C.manual : C.sor;
    const ly = bandTop + row * ROW_H + 2;
    cv.text(txt, l, ly, colour, SCALE);
    cv.line(x, ly + 15, x, py0, colour, 1, [2, 2]);
  }
  return { map, omitted };
}

function legend(cv: Canvas, x: number, y: number): void {
  const item = (draw: (x: number) => number, label: string) => {
    const w = draw(x);
    cv.text(label, x + w + 6, y, C.text, SCALE);
    x += w + 6 + Canvas.textWidth(label, SCALE) + 28;
  };
  item((x) => (cv.fillPolygon([[x, y], [x + 16, y], [x + 8, y + 13]], C.sor), 16), 'OTDR event');
  item((x) => (cv.fillPolygon([[x + 7, y - 1], [x + 14, y + 7], [x + 7, y + 15], [x, y + 7]], C.engine), 14), 'engine event');
  item((x) => (cv.fillRect(x, y + 1, 12, 12, C.manual), 12), 'added by hand');
  item((x) => (cv.line(x + 4, y - 1, x + 4, y + 15, C.fault, 3), 8), 'fault');
  item(() => 0, 'distance in meters (m, km)');
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function finish(view: PlotImage['view'], w: number, h: number, png: Uint8Array, panels: PanelMap[], omittedLabels: number): PlotImage {
  return { view, png, w, h, sha256: sha(png), panels, omittedLabels };
}

function drawOverview(p: PlotInput): { cv: Canvas; panels: PanelMap[]; omitted: number } {
  const { w, h } = OVERVIEW_SIZE;
  const cv = new Canvas(w, h, C.bg);
  const s = seriesOf(p);
  const r = overviewRange(p);
  const box: PanelBox = { name: 'overview', x: 0, y: 0, w, h, left: 92, right: 28, top: LABEL_ROWS * ROW_H + 14, bottom: 84 };
  const { map, omitted } = drawPanel(cv, s, p, box, r.x0, r.x1);
  legend(cv, box.left, h - 30);
  return { cv, panels: [map], omitted };
}

/** The overview picture (1536 x 768). */
export function renderOverview(p: PlotInput): PlotImage {
  const d = drawOverview(p);
  return finish('overview', OVERVIEW_SIZE.w, OVERVIEW_SIZE.h, d.cv.toPng(), d.panels, d.omitted);
}

/** The same picture, with the PNG compression off the event loop. */
export async function renderOverviewAsync(p: PlotInput): Promise<PlotImage> {
  const d = drawOverview(p);
  return finish('overview', OVERVIEW_SIZE.w, OVERVIEW_SIZE.h, await d.cv.toPngAsync(), d.panels, d.omitted);
}

/** The two ends zoomed (1536 x 384): the launch (first 5% of the overview) and around the fiber end. */
export function endRanges(p: PlotInput): { launch: { x0: number; x1: number }; end: { x0: number; x1: number } } {
  const s = seriesOf(p);
  const r = overviewRange(p);
  const span = r.x1 - r.x0;
  const minW = s ? 24 * s.dx : 10;
  const launch = { x0: r.x0, x1: Math.min(r.x1, r.x0 + Math.max(0.05 * span, minW)) };
  const dEnd = dataEndM(p);
  let c = typeof p.endM === 'number' && Number.isFinite(p.endM) ? p.endM : Number.NaN;
  if (!Number.isFinite(c)) for (const e of p.events) if (Number.isFinite(e.xM) && (!Number.isFinite(c) || e.xM > c)) c = e.xM;
  if (!Number.isFinite(c)) c = r.x1;
  const wEnd = Math.max(0.05 * span, minW);
  let x0 = c - 0.75 * wEnd, x1 = c + 0.25 * wEnd;
  if (x1 > dEnd) {
    x0 -= x1 - dEnd;
    x1 = dEnd;
  }
  if (x0 < r.x0) x0 = r.x0;
  if (!(x1 > x0)) x1 = Math.min(dEnd, x0 + wEnd);
  return { launch, end: { x0, x1 } };
}

function drawEnds(p: PlotInput): { cv: Canvas; panels: PanelMap[]; omitted: number } {
  const { w, h } = ENDS_SIZE;
  const cv = new Canvas(w, h, C.bg);
  const s = seriesOf(p);
  const { launch, end } = endRanges(p);
  const half = w / 2;
  const common = { y: 0, w: half, h, left: 84, right: 20, top: 2 * ROW_H + 30, bottom: 44 };
  const a = drawPanel(cv, s, p, { ...common, name: 'launch', x: 0, caption: 'launch end: first 5%' }, launch.x0, launch.x1);
  const b = drawPanel(cv, s, p, { ...common, name: 'end', x: half, caption: 'far end' }, end.x0, end.x1);
  cv.line(half, 0, half, h, C.frame);
  return { cv, panels: [a.map, b.map], omitted: a.omitted + b.omitted };
}

export function renderEnds(p: PlotInput): PlotImage {
  const d = drawEnds(p);
  return finish('ends', ENDS_SIZE.w, ENDS_SIZE.h, d.cv.toPng(), d.panels, d.omitted);
}

export async function renderEndsAsync(p: PlotInput): Promise<PlotImage> {
  const d = drawEnds(p);
  return finish('ends', ENDS_SIZE.w, ENDS_SIZE.h, await d.cv.toPngAsync(), d.panels, d.omitted);
}
