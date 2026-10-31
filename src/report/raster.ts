/**
 * A tiny raster canvas for the trace pictures: RGBA pixels with 1-bit alpha (every pixel is either
 * painted, fully opaque, or left as it was: no anti-aliasing, so lines and text stay crisp when a model
 * reads the picture), Bresenham lines with a square brush, dashed lines, filled polygons, and a built-in
 * 5x7 bitmap font drawn at an integer scale. No native or third-party dependency; PNG out via png.ts.
 */
import { encodePng, encodePngAsync } from './png.js';

export type Rgb = readonly [number, number, number];

export function hex(c: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(c);
  if (!m) throw new RangeError('hex colour expected');
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// 5x7 glyphs, one string per glyph: 7 rows of 5 cells, '#' painted, '.' not, rows separated by '|'. g, j, p, q
// and y have an 8th row, their descender below the baseline.
const GLYPHS: Record<string, string> = {
  ' ': '.....|.....|.....|.....|.....|.....|.....',
  '0': '.###.|#...#|#..##|#.#.#|##..#|#...#|.###.',
  '1': '..#..|.##..|..#..|..#..|..#..|..#..|.###.',
  '2': '.###.|#...#|....#|...#.|..#..|.#...|#####',
  '3': '####.|....#|....#|.###.|....#|....#|####.',
  '4': '...#.|..##.|.#.#.|#..#.|#####|...#.|...#.',
  '5': '#####|#....|####.|....#|....#|#...#|.###.',
  '6': '..##.|.#...|#....|####.|#...#|#...#|.###.',
  '7': '#####|....#|...#.|..#..|.#...|.#...|.#...',
  '8': '.###.|#...#|#...#|.###.|#...#|#...#|.###.',
  '9': '.###.|#...#|#...#|.####|....#|...#.|.##..',
  A: '.###.|#...#|#...#|#####|#...#|#...#|#...#',
  B: '####.|#...#|#...#|####.|#...#|#...#|####.',
  C: '.###.|#...#|#....|#....|#....|#...#|.###.',
  D: '###..|#..#.|#...#|#...#|#...#|#..#.|###..',
  E: '#####|#....|#....|####.|#....|#....|#####',
  F: '#####|#....|#....|####.|#....|#....|#....',
  G: '.###.|#...#|#....|#.###|#...#|#...#|.####',
  H: '#...#|#...#|#...#|#####|#...#|#...#|#...#',
  I: '.###.|..#..|..#..|..#..|..#..|..#..|.###.',
  J: '..###|...#.|...#.|...#.|...#.|#..#.|.##..',
  K: '#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#',
  L: '#....|#....|#....|#....|#....|#....|#####',
  M: '#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#',
  N: '#...#|#...#|##..#|#.#.#|#..##|#...#|#...#',
  O: '.###.|#...#|#...#|#...#|#...#|#...#|.###.',
  P: '####.|#...#|#...#|####.|#....|#....|#....',
  Q: '.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#',
  R: '####.|#...#|#...#|####.|#.#..|#..#.|#...#',
  S: '.####|#....|#....|.###.|....#|....#|####.',
  T: '#####|..#..|..#..|..#..|..#..|..#..|..#..',
  U: '#...#|#...#|#...#|#...#|#...#|#...#|.###.',
  V: '#...#|#...#|#...#|#...#|#...#|.#.#.|..#..',
  W: '#...#|#...#|#...#|#.#.#|#.#.#|#.#.#|.#.#.',
  X: '#...#|#...#|.#.#.|..#..|.#.#.|#...#|#...#',
  Y: '#...#|#...#|.#.#.|..#..|..#..|..#..|..#..',
  Z: '#####|....#|...#.|..#..|.#...|#....|#####',
  a: '.....|.....|.###.|....#|.####|#...#|.####',
  b: '#....|#....|#.##.|##..#|#...#|#...#|####.',
  c: '.....|.....|.###.|#....|#....|#...#|.###.',
  d: '....#|....#|.##.#|#..##|#...#|#...#|.####',
  e: '.....|.....|.###.|#...#|#####|#....|.###.',
  f: '..##.|.#..#|.#...|###..|.#...|.#...|.#...',
  g: '.....|.....|.####|#...#|#...#|.####|....#|.###.',
  h: '#....|#....|#.##.|##..#|#...#|#...#|#...#',
  i: '..#..|.....|.##..|..#..|..#..|..#..|.###.',
  j: '...#.|.....|..##.|...#.|...#.|...#.|#..#.|.##..',
  k: '#....|#....|#..#.|#.#..|##...|#.#..|#..#.',
  l: '.##..|..#..|..#..|..#..|..#..|..#..|.###.',
  m: '.....|.....|##.#.|#.#.#|#.#.#|#...#|#...#',
  n: '.....|.....|#.##.|##..#|#...#|#...#|#...#',
  o: '.....|.....|.###.|#...#|#...#|#...#|.###.',
  p: '.....|.....|####.|#...#|#...#|####.|#....|#....',
  q: '.....|.....|.####|#...#|#...#|.####|....#|....#',
  r: '.....|.....|#.##.|##..#|#....|#....|#....',
  s: '.....|.....|.###.|#....|.###.|....#|####.',
  t: '.#...|.#...|###..|.#...|.#...|.#..#|..##.',
  u: '.....|.....|#...#|#...#|#...#|#..##|.##.#',
  v: '.....|.....|#...#|#...#|#...#|.#.#.|..#..',
  w: '.....|.....|#...#|#...#|#.#.#|#.#.#|.#.#.',
  x: '.....|.....|#...#|.#.#.|..#..|.#.#.|#...#',
  y: '.....|.....|#...#|#...#|#...#|.####|....#|.###.',
  z: '.....|.....|#####|...#.|..#..|.#...|#####',
  '.': '.....|.....|.....|.....|.....|.##..|.##..',
  ',': '.....|.....|.....|.....|.##..|..#..|.#...',
  '-': '.....|.....|.....|#####|.....|.....|.....',
  '+': '.....|..#..|..#..|#####|..#..|..#..|.....',
  ':': '.....|.##..|.##..|.....|.##..|.##..|.....',
  '/': '....#|....#|...#.|..#..|.#...|#....|#....',
  '(': '...#.|..#..|.#...|.#...|.#...|..#..|...#.',
  ')': '.#...|..#..|...#.|...#.|...#.|..#..|.#...',
  '%': '##...|##..#|...#.|..#..|.#...|#..##|...##',
  '?': '.###.|#...#|....#|...#.|..#..|.....|..#..',
  '=': '.....|.....|#####|.....|#####|.....|.....',
  '_': '.....|.....|.....|.....|.....|.....|#####',
  '*': '.....|..#..|#.#.#|.###.|#.#.#|..#..|.....',
};

/** Glyph rows as bit masks (bit 4 = leftmost cell). */
const FONT: Map<string, number[]> = new Map(
  Object.entries(GLYPHS).map(([ch, s]) => [ch, s.split('|').map((row) => [...row].reduce((a, c, i) => a | (c === '#' ? 1 << (4 - i) : 0), 0))]),
);

/** Line end points are limited to this far from the origin (pixels): at most a few hundred thousand steps. */
const LINE_LIMIT = 50000;

export const GLYPH_W = 5;
export const GLYPH_H = 7;
/** rows a line of text takes, descenders included */
export const LINE_H = 8;

export class Canvas {
  readonly px: Uint8Array;
  /** an optional clip rectangle [x0, y0, x1, y1), applied to every paint */
  private clip: [number, number, number, number] | null = null;
  constructor(readonly width: number, readonly height: number, background: Rgb = [255, 255, 255]) {
    this.px = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      this.px[i * 4] = background[0];
      this.px[i * 4 + 1] = background[1];
      this.px[i * 4 + 2] = background[2];
      this.px[i * 4 + 3] = 255;
    }
  }

  setClip(r: { x0: number; y0: number; x1: number; y1: number } | null): void {
    this.clip = r ? [Math.floor(r.x0), Math.floor(r.y0), Math.ceil(r.x1), Math.ceil(r.y1)] : null;
  }

  set(x: number, y: number, c: Rgb): void {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    if (this.clip && (x < this.clip[0] || y < this.clip[1] || x >= this.clip[2] || y >= this.clip[3])) return;
    const i = (y * this.width + x) * 4;
    this.px[i] = c[0];
    this.px[i + 1] = c[1];
    this.px[i + 2] = c[2];
    this.px[i + 3] = 255;
  }

  get(x: number, y: number): Rgb {
    const i = (Math.round(y) * this.width + Math.round(x)) * 4;
    return [this.px[i], this.px[i + 1], this.px[i + 2]];
  }

  fillRect(x: number, y: number, w: number, h: number, c: Rgb): void {
    let x0 = Math.round(x), y0 = Math.round(y), x1 = Math.round(x + w), y1 = Math.round(y + h);
    if (Number.isNaN(x0 + y0 + x1 + y1)) return; // NaN coordinates paint nothing
    // keep to the canvas: an infinite or huge rectangle must not loop for ever
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(this.width, x1);
    y1 = Math.min(this.height, y1);
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.set(xx, yy, c);
  }

  strokeRect(x: number, y: number, w: number, h: number, c: Rgb, thick = 1): void {
    this.fillRect(x, y, w, thick, c);
    this.fillRect(x, y + h - thick, w, thick, c);
    this.fillRect(x, y, thick, h, c);
    this.fillRect(x + w - thick, y, thick, h, c);
  }

  /**
   * A line from (x0, y0) to (x1, y1), Bresenham, with a square brush `thick` pixels wide. `dash` = [on, off]
   * in steps along the line (a dotted or dashed line); omitted for a solid line.
   */
  line(x0: number, y0: number, x1: number, y1: number, c: Rgb, thick = 1, dash?: readonly [number, number]): void {
    // Non-finite coordinates would never reach the end point (NaN !== NaN): draw nothing. A line far off the
    // canvas is cut to a box around it first, which bounds the loop whatever the coordinates are.
    if (![x0, y0, x1, y1].every(Number.isFinite)) return;
    thick = Number.isFinite(thick) ? Math.min(64, Math.max(1, Math.floor(thick))) : 1;
    const far = LINE_LIMIT;
    let ax = Math.round(Math.max(-far, Math.min(far, x0))), ay = Math.round(Math.max(-far, Math.min(far, y0)));
    const bx = Math.round(Math.max(-far, Math.min(far, x1))), by = Math.round(Math.max(-far, Math.min(far, y1)));
    const dx = Math.abs(bx - ax), dy = -Math.abs(by - ay);
    const sx = ax < bx ? 1 : -1, sy = ay < by ? 1 : -1;
    let err = dx + dy;
    const half = Math.floor((thick - 1) / 2);
    let step = 0;
    const period = dash ? dash[0] + dash[1] : 0;
    for (;;) {
      if (!dash || step % period < dash[0]) {
        for (let oy = -half; oy < thick - half; oy++) for (let ox = -half; ox < thick - half; ox++) this.set(ax + ox, ay + oy, c);
      }
      if (ax === bx && ay === by) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        ax += sx;
      }
      if (e2 <= dx) {
        err += dx;
        ay += sy;
      }
      step++;
    }
  }

  /** Fill a polygon (even-odd rule, scanline at pixel centres). */
  fillPolygon(pts: ReadonlyArray<readonly [number, number]>, c: Rgb): void {
    if (pts.length < 3) return;
    if (!pts.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y))) return;
    let ymin = Infinity, ymax = -Infinity;
    for (const [, y] of pts) {
      if (y < ymin) ymin = y;
      if (y > ymax) ymax = y;
    }
    for (let y = Math.max(0, Math.floor(ymin)); y <= Math.min(this.height - 1, Math.ceil(ymax)); y++) {
      const yc = y + 0.5;
      const xs: number[] = [];
      for (let i = 0; i < pts.length; i++) {
        const [xa, ya] = pts[i];
        const [xb, yb] = pts[(i + 1) % pts.length];
        if ((ya <= yc && yb > yc) || (yb <= yc && ya > yc)) xs.push(xa + ((yc - ya) / (yb - ya)) * (xb - xa));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let x = Math.ceil(xs[k] - 0.5); x <= Math.floor(xs[k + 1] - 0.5); x++) this.set(x, y, c);
      }
    }
  }

  /** Width in pixels of text at this scale (glyph 5 cells plus 1 cell of spacing, times scale). */
  static textWidth(s: string, scale = 2): number {
    const n = [...s].length;
    return n ? (n * (GLYPH_W + 1) - 1) * scale : 0;
  }

  /** Draw text with its top-left corner at (x, y). Characters the font lacks are drawn as '?'. */
  text(s: string, x: number, y: number, c: Rgb, scale = 2): void {
    let cx = Math.round(x);
    const top = Math.round(y);
    for (const ch of s) {
      const rows = FONT.get(ch) ?? FONT.get('?')!;
      for (let r = 0; r < rows.length; r++) {
        const bits = rows[r];
        if (!bits) continue;
        for (let k = 0; k < GLYPH_W; k++) {
          if (bits & (1 << (4 - k))) this.fillRect(cx + k * scale, top + r * scale, scale, scale, c);
        }
      }
      cx += (GLYPH_W + 1) * scale;
    }
  }

  toPng(): Uint8Array {
    return encodePng(this.width, this.height, this.px);
  }

  /** Same bytes as toPng(), compressed off the event loop. */
  toPngAsync(): Promise<Uint8Array> {
    return encodePngAsync(this.width, this.height, this.px);
  }
}

/** Every character the bitmap font can draw. */
export const FONT_CHARS: readonly string[] = [...FONT.keys()];
