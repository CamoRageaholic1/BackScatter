/**
 * CSV exports: RFC 4180 (https://www.rfc-editor.org/rfc/rfc4180): a header row, CRLF line ends,
 * fields with a comma, double quote, CR or LF in double quotes, inner quotes doubled. Fields with a
 * semicolon or a tab are quoted too, for spreadsheets set to those separators.
 *
 * Formula injection (OWASP, https://owasp.org/www-community/attacks/CSV_Injection): a text cell that
 * begins with = + - @, a tab (0x09), a carriage return (0x0D) or a line feed (0x0A), or their
 * full-width forms, gets a leading apostrophe so a spreadsheet shows it as text instead of running it.
 * Numbers this module formats itself are written as plain numbers (so -42.1 stays a number); every
 * string, whatever its source, is cleaned (no control or format characters, whitespace collapsed,
 * length capped) and guarded. OWASP notes that no CSV escaping is safe in every spreadsheet: treat
 * the file as data.
 */
import { eventResult } from './row-result.js';
import { fmt as fmtHuman, inUnit, num, plain, unitSym } from './text.js';
import type { CableReportInput, FiberReportInput, ReportCheck } from './types.js';

/** A number written as a plain CSV number (never guarded). */
class CsvNum { constructor(readonly text: string) {} }
export type CsvCell = string | number | boolean | CsvNum | null | undefined;

/** A number cell with d decimals (empty when there is no value). */
export function n(v: unknown, d: number): CsvNum | null {
  const x = num(v);
  if (x === null) return null;
  let t = x.toFixed(d);
  if (/^-0(\.0+)?$/.test(t)) t = t.slice(1);
  return new CsvNum(t);
}

const DANGER = /^[=+\-@\t\r\n\uff1d\uff0b\uff0d\uff20]/;
const NEEDS_QUOTES = /[",;\r\n\t]/;

/** The cleaned text of a cell, with the formula guard applied. */
export function guardCell(s: string): string {
  return DANGER.test(s) ? "'" + s : s;
}

/** One field, RFC 4180 encoded. */
export function csvField(v: CsvCell, max = 500): string {
  let s: string;
  if (v === null || v === undefined) return '';
  if (v instanceof CsvNum) s = /^-?\d+(\.\d+)?$/.test(v.text) ? v.text : '';
  else if (typeof v === 'number') s = Number.isFinite(v) ? String(v) : '';
  else if (typeof v === 'boolean') s = v ? 'true' : 'false';
  else s = guardCell(plain(v, max));
  return NEEDS_QUOTES.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** The reasons of a fiber stand in one cell: ten of up to 600 characters, whole (a spreadsheet cell holds 32,767). */
const REASONS_MAX = 6200;

/** Rows to CSV bytes (UTF-8, CRLF after every record; optional BOM for spreadsheets that need it). */
export function csvBytes(header: string[], rows: CsvCell[][], opts: { bom?: boolean } = {}): Uint8Array {
  const lines = [header.map((h) => csvField(h)).join(',')];
  for (const r of rows) {
    const cells = header.map((name, i) => csvField(r[i], name === 'reasons' ? REASONS_MAX : undefined));
    lines.push(cells.join(','));
  }
  const text = (opts.bom ? '\ufeff' : '') + lines.join('\r\n') + '\r\n';
  return new TextEncoder().encode(text);
}

function checksText(checks: ReportCheck[] | undefined): string {
  if (!Array.isArray(checks) || !checks.length) return '';
  return checks.slice(0, 12).map((c) => {
    // A check measured in meters is written in the unit of this export.
    const dist = c?.unit === 'm';
    const v = (x: unknown) => (typeof x === 'number' ? fmtHuman(dist ? inUnit(x) : x, Math.abs(dist ? (inUnit(x) as number) : x) >= 100 ? 0 : 3).replace(/,/g, '') : plain(x, 24) || '-');
    const unit = dist ? unitSym() : plain(c?.unit, 12);
    return `${plain(c?.name, 24) || 'check'} ${v(c?.value)}${unit ? ' ' + unit : ''} limit ${v(c?.limit)} ${c?.pass === true ? 'pass' : c?.pass === false ? 'fail' : 'not graded'}`;
  }).join('; ');
}

const passText = (p: unknown) => (p === true ? 'pass' : p === false ? 'fail' : '');

/**
 * The events CSV header; the distance column is named for the unit (distance_ft or distance_m). `distance_<unit>`
 * is the OTDR's own scale (from the OTDR port, launch cable included). Appended so existing columns keep their
 * place: the same distance past the end of the launch cable (empty when no launch cable was detected: then the two
 * would be the same number), then the stretch of a break the trace cannot place closer (range_from_*, range_to_*, on
 * the OTDR's scale, the end row only).
 */
export function eventsCsvHeader(unit: 'ft' | 'm' = 'm'): string[] {
  return [
    'file', 'cable_id', 'fiber_id', 'wavelength_nm', 'event_id', 'source', 'type', 'role', 'marked_by_hand',
    `distance_${unit}`, 'loss_db', 'reflectance_db', 'att_before_db_per_km', 'checks', 'failed_checks', 'result',
    `distance_past_launch_${unit}`, `range_from_${unit}`, `range_to_${unit}`,
  ];
}
export const EVENTS_CSV_HEADER = eventsCsvHeader('m');

/** One row per event of a fiber (the table of the fiber report). */
export function eventsCsv(input: FiberReportInput, opts: { bom?: boolean } = {}): Uint8Array {
  const inp = (input && typeof input === 'object' ? input : {}) as FiberReportInput;
  const f = (inp.file ?? {}) as FiberReportInput['file'];
  const events = (Array.isArray(inp.events) ? inp.events : []).filter((e) => e && typeof e === 'object').slice(0, 5000)
    .slice().sort((a, b) => (num(a.xM) ?? Infinity) - (num(b.xM) ?? Infinity));
  const launchM = num(inp.launchM) ?? 0;
  const rows: CsvCell[][] = events.map((e) => {
    const checks = Array.isArray(e.checks) ? e.checks : [];
    const res = eventResult(e);
    const src = e.source === 'sor' ? 'otdr' : e.source === 'engine' ? 'engine' : 'hand';
    return [
      f.name, f.cableId, f.fiberId, n(f.wavelengthNm, 0), e.id, src, e.type, e.role ?? '',
      src === 'hand' ? 'added' : e.role ? 'labeled' : '',
      n(inUnit(e.xM), 2), n(e.lossDb, 3), n(e.reflDb, 2), n(e.attBeforeDbPerKm, 3),
      checksText(checks), checks.filter((c) => c?.pass === false).map((c) => plain(c?.name, 24)).join('; '), passText(res === 'pass' ? true : res === 'fail' ? false : null),
      launchM > 0 && num(e.xM) !== null ? n(inUnit((e.xM as number) - launchM), 2) : null,
      n(inUnit(e.rangeFromM), 2), n(inUnit(e.rangeToM), 2),
    ];
  });
  return csvBytes(eventsCsvHeader(unitSym()), rows, opts);
}

/** The cable CSV header; the distance columns are named for the unit (length_ft, worst_event_ft, fault_ft or the _m names). */
export function cableCsvHeader(unit: 'ft' | 'm' = 'm'): string[] {
  return [
    'cable_id', 'cable_name', 'fiber_id', 'file', 'wavelength_nm', `length_${unit}`, 'loss_db', 'db_per_km', 'events',
    'worst_event_id', `worst_event_${unit}`, 'worst_event_loss_db', 'worst_event_reflectance_db', `fault_${unit}`, 'result', 'reasons',
    `range_from_${unit}`, `range_to_${unit}`,
  ];
}
export const CABLE_CSV_HEADER = cableCsvHeader('m');

/** One row per fiber of a cable (the table of the cable report). */
export function cableCsv(input: CableReportInput, opts: { bom?: boolean } = {}): Uint8Array {
  const inp = (input && typeof input === 'object' ? input : {}) as CableReportInput;
  const fibers = (Array.isArray(inp.fibers) ? inp.fibers : []).filter((x) => x && typeof x === 'object').slice(0, 5000);
  const rows: CsvCell[][] = fibers.map((f) => {
    const lam = (Array.isArray(f.wavelengthNm) ? f.wavelengthNm : [f.wavelengthNm]).map(num).filter((x): x is number => x !== null);
    const w = f.worst && typeof f.worst === 'object' ? f.worst : null;
    return [
      inp.cable?.id, inp.cable?.name, f.fiberId, f.fileName, lam.length === 1 ? n(lam[0], 0) : lam.map((x) => String(Math.round(x))).join('/'),
      n(inUnit(f.lengthM), 2), n(f.lossDb, 3), n(f.dbPerKm, 3), n(f.events, 0),
      w?.id, n(inUnit(w?.xM), 2), n(w?.lossDb, 3), n(w?.reflDb, 2), n(inUnit(f.faultM), 2), passText(f.pass),
      (Array.isArray(f.reasons) ? f.reasons : []).slice(0, 10).map((r) => plain(r, 600)).join('; '),
      n(inUnit(f.rangeFromM), 2), n(inUnit(f.rangeToM), 2),
    ];
  });
  return csvBytes(cableCsvHeader(unitSym()), rows, opts);
}
