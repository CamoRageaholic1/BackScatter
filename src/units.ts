/**
 * Feet or meters for the words the server writes.
 *
 * Values stay in meters everywhere inside the service and in JSON (`*_m`). Only text and files meant for a
 * person (answers, next steps, warnings, grading and comparison text, CSV headers, the PDF, CLI and MCP
 * output) follow the user's choice. The formatting rules are the page's (see the <format> block in
 * src/web/static/app.js; test/units.test.ts holds a table both must match):
 *
 *   feet    0 decimals with thousands separators, 1 decimal under 100 ft, and "(x.xx mi)" at 1 mile or more
 *           when asked for (the long style)
 *   meters  1 decimal; kilometers with 3 decimals from 10 km (no miles)
 *
 * The unit travels in an AsyncLocalStorage set by each entry point (the HTTP hook, an MCP tool call, a CLI
 * command), so the many text builders deep in the modules do not each need a parameter. Outside an entry
 * point the unit is meters, the unit the values are stored in.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type Units = 'ft' | 'm';
export const UNITS: readonly Units[] = ['ft', 'm'];
export const M_PER_FT = 0.3048;
export const FT_PER_MI = 5280;

export function isUnits(v: unknown): v is Units {
  return v === 'ft' || v === 'm';
}

/** `ft` or `m` (any case, trimmed); null for anything else. */
export function parseUnits(v: unknown): Units | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return isUnits(s) ? s : null;
}

/** The message for a value that is not ft or m. */
export function badUnitsMessage(v: unknown): string {
  const shown = typeof v === 'string' ? JSON.stringify(v.slice(0, 20)) : typeof v;
  return `units must be "ft" or "m" (got ${shown}).`;
}

/**
 * One en-US formatter per number of decimals, made once. `v.toLocaleString('en-US', options)` builds a new
 * Intl.NumberFormat on every call (ECMA-402: Number.prototype.toLocaleString constructs one from its arguments, then
 * formats), about 15 us each: the grade of a trace with 400 events writes several thousand distances, which held the
 * main thread about 70 to 140 ms of every find_fault on such a file (most of its own time). The same formatter's
 * format() is the same text by the same rule, at well under a microsecond.
 */
const FIXED = new Map<number, Intl.NumberFormat>();
function fixedNum(v: number, d: number): string {
  let f = FIXED.get(d);
  if (!f) FIXED.set(d, (f = new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })));
  const s = f.format(v);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
}

/** A distance in meters as text in the given unit. Keep in step with formatDistance in app.js. */
export function formatDistance(m: number | null | undefined, units: Units, withMiles = false): string {
  if (typeof m !== 'number' || !Number.isFinite(m)) return '-';
  if (units === 'm') return Math.abs(m) >= 10000 ? fixedNum(m / 1000, 3) + ' km' : fixedNum(m, 1) + ' m';
  const ft = m / M_PER_FT;
  const a = Math.abs(ft);
  let s = (Math.round(a * 10) / 10 < 100 ? fixedNum(ft, 1) : fixedNum(ft, 0)) + ' ft';
  if (withMiles && a >= FT_PER_MI) s += ' (' + fixedNum(ft / FT_PER_MI, 2) + ' mi)';
  return s;
}

/** Meters to the number shown in the unit (no rounding). */
export function toUnit(m: number, units: Units): number {
  return units === 'ft' ? m / M_PER_FT : m;
}

const store = new AsyncLocalStorage<Units>();

/** Run fn (and everything it awaits) with this unit for server-written text. */
export function withUnits<T>(units: Units, fn: () => T): T {
  return store.run(units, fn);
}

/** Like withUnits, but an entry point further out keeps its choice; `fallback` applies only when none was set. */
export function withDefaultUnits<T>(fallback: Units, fn: () => T): T {
  return store.getStore() ? fn() : store.run(fallback, fn);
}

/** The unit an entry point set, or undefined outside one. */
export function peekUnits(): Units | undefined {
  return store.getStore();
}

/** The unit for text being written now: the entry point's, else meters. */
export function currentUnits(): Units {
  return store.getStore() ?? 'm';
}

/** A distance in meters as text in the current unit. `miles` is the long style (feet only). */
export function fmtDist(m: number | null | undefined, miles = false): string {
  return formatDistance(m, currentUnits(), miles);
}

/** The current unit as a word, for sentences ("in feet"). */
export function unitWord(units: Units = currentUnits()): string {
  return units === 'ft' ? 'feet' : 'meters';
}

/** Meters to the number shown in the current unit, rounded to `d` decimals (for tables and CSV cells). */
export function distNum(m: number, d = 1): number {
  const v = toUnit(m, currentUnits());
  const k = Math.pow(10, d);
  return Math.round(v * k) / k;
}

/** Like fmtDist but with 3 decimals in the current unit and no kilometers: for worked steps that show a formula. */
export function fmtDistFine(m: number | null | undefined): string {
  if (typeof m !== 'number' || !Number.isFinite(m)) return '-';
  const u = currentUnits();
  return fixedNum(toUnit(m, u), 3) + ' ' + u;
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isWord = (c: string | undefined) => c !== undefined && /\w/.test(c);

/**
 * Where a distance in meters ("1,234.5 m", "-5 km") starts at or after `from`: the number, its unit and the end of
 * the match, or null. A hand-written scan of: a number, one space, "km" or "m", then not a word character, "/" or "-".
 * A number starts at a minus sign, or at the first digit of a run of digits and commas (not a digit right after a digit,
 * or after only commas that follow a digit), so every character is scanned a few times at most.
 */
function meterAt(t: string, i: number): { start: number; num: string; unit: string; end: number } | null {
  let n = i;
  if (t[i] === '-') {
    if (!isDigit(t[i + 1])) return null;
    n = i + 1;
  } else {
    if (!isDigit(t[i])) return null;
    let k = i - 1;
    while (k >= 0 && t[k] === ',') k--;
    if (k >= 0 && isDigit(t[k])) return null;
  }
  let j = n + 1;
  while (j < t.length && (isDigit(t[j]) || t[j] === ',')) j++;
  if (t[j] === '.' && isDigit(t[j + 1])) {
    j++;
    while (isDigit(t[j])) j++;
  }
  if (t[j] !== ' ') return null;
  const unit = t.startsWith('km', j + 1) ? 'km' : t[j + 1] === 'm' ? 'm' : '';
  if (!unit) return null;
  const end = j + 1 + unit.length;
  const next = t[end];
  if (next !== undefined && (isWord(next) || next === '/' || next === '-')) return null;
  return { start: i, num: t.slice(i, j), unit, end };
}

/**
 * Re-write the distances in text that was written in meters ("1,234.5 m", "12.346 km") in the current unit.
 * For text stored with a trace at upload time (the warnings and the launch note), which the analysis writes
 * once, in meters, and which is read later in the unit of that request. Meters in, meters out (reformatted);
 * the match is only a number followed by m or km, so dB/km and ns are left alone.
 */
export function reunitText(text: string): string {
  const u = currentUnits();
  let out = '';
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const hit = meterAt(text, i);
    if (!hit) {
      i++;
      continue;
    }
    const v = Number(hit.num.replace(/,/g, ''));
    if (Number.isFinite(v)) {
      out += text.slice(last, hit.start) + formatDistance(hit.unit === 'km' ? v * 1000 : v, u);
      last = hit.end;
    }
    i = hit.end;
  }
  return out + text.slice(last);
}
