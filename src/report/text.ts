/**
 * Text for reports. Everything that reaches a PDF or a CSV cell goes through here: file text and
 * people's text are untrusted, so control, format (bidi, zero-width) and private-use characters are
 * removed, whitespace is collapsed and the length is capped (src/tools/sanitize.ts cleanText). The
 * PDF uses the standard 14 fonts, which cover WinAnsiEncoding (Windows-1252) only, so PDF text is
 * also mapped onto that repertoire; anything else prints as "?".
 */
import { cleanText } from '../tools/sanitize.js';
import { currentUnits, formatDistance, toUnit, type Units } from '../units.js';

/**
 * The 811 line: the duty to call before digging is the excavator's, and the terms bind only the people who agreed to them, so
 * every answer that gives a fault or a verdict says it where the answer is read: the fiber and cable PDFs, the last of the
 * deterministic next steps (src/tools/finding.ts nextStepsFor, so /v1/ask, MCP and the CLI), and the page's `.dig-note`.
 * Fixed text, written by code; test/legal-terms.test.ts holds the copies together.
 */
export const DIG_SAFE_LINE = 'BackScatteR does not locate buried utilities and does not replace calling 811 before you dig.';

/** Clean untrusted text for a CSV cell or a file comment (Unicode kept). */
export function plain(v: unknown, max = 200): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return cleanText(v, max);
}

// Punctuation outside WinAnsi (or that NFKC produces) mapped to plain equivalents. Dashes become
// hyphens: no em dash (U+2014) ever reaches a report.
const MAP: Record<string, string> = {
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-', '\u2043': '-',
  '\u2018': "'", '\u2019': "'", '\u201a': "'", '\u201b': "'", '\u2032': "'",
  '\u201c': '"', '\u201d': '"', '\u201e': '"', '\u201f': '"', '\u2033': '"',
  '\u2026': '...', '\u2022': '*', '\u2023': '*', '\u2027': '-', '\u2044': '/', '\u2215': '/',
  '\u2192': '->', '\u2190': '<-', '\u2264': '<=', '\u2265': '>=', '\u2260': '!=', '\u2248': '~',
  '\u03bc': '\u00b5', '\u2122': 'TM', '\u20ac': 'EUR', '\u2030': 'per mille',
  '\u00ad': '',
};

/** Map text onto printable WinAnsi (ASCII 0x20-0x7E and Latin-1 0xA0-0xFF); the rest becomes "?". */
export function winAnsi(s: string): string {
  let out = '';
  for (const ch of s) {
    const m = MAP[ch];
    if (m !== undefined) { out += m; continue; }
    const c = ch.codePointAt(0)!;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) out += c === 0xa0 ? ' ' : ch;
    else out += '?';
  }
  return out;
}

/** Untrusted text for the PDF: cleaned, capped, WinAnsi only. */
export function pdfText(v: unknown, max = 200): string {
  return winAnsi(plain(v, max));
}

/** A finite number or null. */
export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 12345.678 -> "12,345.7" (d decimals, en-US grouping, no locale data needed); "-" for no value. */
export function fmt(v: unknown, d = 0): string {
  const x = num(v);
  if (x === null) return '-';
  const neg = x < 0 && Math.abs(x) >= 0.5 * Math.pow(10, -d);
  const [ip, fp] = Math.abs(x).toFixed(d).split('.');
  let g = '';
  for (let i = 0; i < ip.length; i++) {
    if (i > 0 && (ip.length - i) % 3 === 0) g += ',';
    g += ip[i];
  }
  return (neg ? '-' : '') + g + (fp ? '.' + fp : '');
}

/** A wavelength: whole nm, no grouping ("1550"); "-" for no value. */
export function fmtNm(v: unknown): string {
  const x = num(v);
  return x === null ? '-' : String(Math.round(x));
}

/** s without the characters of `set` at its end. */
function trimEndChars(s: string, set: string): string {
  let end = s.length;
  while (end > 0 && set.includes(s[end - 1])) end--;
  return s.slice(0, end);
}

/** s without the characters of `set` at both ends. */
function trimChars(s: string, set: string): string {
  let start = 0;
  while (start < s.length && set.includes(s[start])) start++;
  return trimEndChars(s.slice(start), set);
}

/** A limit or other given number: up to d decimals, trailing zeros dropped ("0.3", "-35"). */
export function fmtTrim(v: unknown, d = 3): string {
  const s = fmt(v, d);
  if (s.indexOf('.') < 0) return s;
  const kept = trimEndChars(s, '0');
  return kept.length === s.length ? s : kept.endsWith('.') ? kept.slice(0, -1) : kept;
}

/** Distance for people, in the unit of this request (feet or meters, see src/units.ts). Values are meters. */
export function fmtDist(m: unknown): string {
  const x = num(m);
  return x === null ? '-' : formatDistance(x, currentUnits());
}

/** The unit this report writes distances in. */
export function unitSym(): Units {
  return currentUnits();
}

/** A distance in meters as the number shown in the report's unit (null for no value). */
export function inUnit(m: unknown): number | null {
  const x = num(m);
  return x === null ? null : toUnit(x, currentUnits());
}

/** A distance in meters as a table cell: the number in the report's unit with d decimals, no unit text. */
export function fmtU(m: unknown, d = 1): string {
  return fmt(inUnit(m), d);
}

/** A Date (or ISO text) as "2026-09-24 14:37 UTC"; "-" when it is not a date. */
export function fmtDate(v: unknown): string {
  const d = v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : null;
  if (!d || !Number.isFinite(d.getTime())) return '-';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

/** The report date: the given one, or now. */
export function reportDate(v: unknown): Date {
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
  return d && Number.isFinite(d.getTime()) ? d : new Date();
}

/**
 * A safe download file name from untrusted parts: ASCII letters, digits, dot, dash and underscore
 * only, joined with "-", capped, never empty. For Content-Disposition (quote it) and never a path.
 */
export function safeDownloadName(parts: unknown[], ext: string, fallback = 'report'): string {
  const e = String(ext).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'bin';
  const words = parts
    .map((p) => trimChars(plain(p, 80).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_'), '._-'))
    .filter(Boolean);
  let base = trimEndChars(words.join('-').slice(0, 100), '._-');
  if (!base) base = fallback;
  return `${base}.${e}`;
}

/** What a zero point set on the OTDR means for its readings: true for a whole launch cable, for a short cord before one, and for one that was never entered. */
export const ZERO_POINT = 'that length is already taken off, launch cable beyond that point is still included';

/** The last of a fiber's reasons in a cable list that does not show them all. */
export const moreReasons = (n: number): string => `and ${n} more: open this fiber`;
