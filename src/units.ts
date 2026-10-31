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

function fixedNum(v: number, d: number): string {
  const s = v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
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

// A number followed by " m" or " km". A match can only start at the first digit of a run of digits and commas (or at
// a minus sign): a start in the middle of a run would scan to the same end and fail the same way, which made a long
// run with no unit after it quadratic. The two lookbehinds skip those starts (a digit right after a digit, or after
// only commas that follow a digit); each looks back over at most one run of commas, so the whole scan is linear.
const METER_TEXT = /((?:-|(?<!\d)(?<!\d,+))\d[\d,]*(?:\.\d+)?) (km|m)\b(?![/\w-])/g;

/**
 * Re-write the distances in text that was written in meters ("1,234.5 m", "12.346 km") in the current unit.
 * For text stored with a trace at upload time (the warnings and the launch note), which the analysis writes
 * once, in meters, and which is read later in the unit of that request. Meters in, meters out (reformatted);
 * the match is only a number followed by m or km, so dB/km and ns are left alone.
 */
export function reunitText(text: string): string {
  const u = currentUnits();
  return text.replace(METER_TEXT, (all, num: string, unit: string) => {
    const v = Number(num.replace(/,/g, ''));
    if (!Number.isFinite(v)) return all;
    return formatDistance(unit === 'km' ? v * 1000 : v, u);
  });
}
