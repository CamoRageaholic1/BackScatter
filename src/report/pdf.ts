/**
 * PDF plumbing for the reports, on PDFKit (https://pdfkit.org, MIT, pinned in package.json).
 *
 * - Letter pages, the standard Helvetica fonts (no font files shipped; WinAnsi text only, see text.ts).
 * - Synchronous: PDFKit writes into a Node Readable; with nothing asynchronous in the document (no
 *   images, no external fonts) every byte is buffered by the time end() returns, so read() collects
 *   the whole file and the report functions return a Uint8Array instead of a Promise.
 * - Layout is done here, not by PDFKit's line wrapper: every text call draws one line at a fixed
 *   position (lineBreak: false), wrapped and truncated by this module, so PDFKit never adds a page
 *   behind our back and a very long string can never push content off the page.
 * - Grey scale only; pass and fail are words and shapes, never colour alone, so the report reads the
 *   same printed in black and white.
 */
import PDFDocument from 'pdfkit';
import { fmtDate, pdfText } from './text.js';

export const PAGE = { w: 612, h: 792, left: 36, right: 576, top: 36, bottom: 748 } as const;
export const CONTENT_W = PAGE.right - PAGE.left;

export const INK = {
  text: '#000000',
  muted: '#555555',
  faint: '#8A8A8A',
  rule: '#9A9A9A',
  grid: '#D6D6D6',
  shade: '#E4E4E4',
  band: '#F2F2F2',
};

export type Doc = InstanceType<typeof PDFDocument>;
export interface TextStyle { size?: number; bold?: boolean; italic?: boolean; color?: string; align?: 'left' | 'right' | 'center' }

const FONT = { regular: 'Helvetica', bold: 'Helvetica-Bold', italic: 'Helvetica-Oblique', boldItalic: 'Helvetica-BoldOblique' };

export class Pdf {
  readonly doc: Doc;
  y: number = PAGE.top;
  private onPage: Array<(p: Pdf) => void> = [];
  constructor(meta: { title: string; subject: string; author?: string; created: Date }) {
    const info: Record<string, string | Date> = {
      Title: pdfText(meta.title, 160),
      Subject: pdfText(meta.subject, 160),
      Creator: 'backscatter-api',
      CreationDate: meta.created,
    };
    if (meta.author) info.Author = pdfText(meta.author, 120);
    this.doc = new PDFDocument({ size: 'LETTER', margins: { top: 0, bottom: 0, left: 0, right: 0 }, bufferPages: true, compress: true, info, lang: 'en-US' });
  }

  /** Run on every page after the first (a running header). */
  everyNewPage(fn: (p: Pdf) => void): void { this.onPage.push(fn); }

  newPage(): void {
    this.doc.addPage({ size: 'LETTER', margins: { top: 0, bottom: 0, left: 0, right: 0 } });
    this.y = PAGE.top;
    for (const f of this.onPage) f(this);
  }

  /** Start a new page unless h points still fit. Returns true when it started one. */
  ensure(h: number): boolean {
    if (this.y + h <= PAGE.bottom) return false;
    this.newPage();
    return true;
  }

  font(st: TextStyle = {}): Doc {
    const f = st.bold && st.italic ? FONT.boldItalic : st.bold ? FONT.bold : st.italic ? FONT.italic : FONT.regular;
    return this.doc.font(f).fontSize(st.size ?? 9);
  }

  width(s: string, st: TextStyle = {}): number {
    return this.font(st).widthOfString(s);
  }

  /** The longest prefix of s that fits w points, with "..." when cut. */
  fit(s: string, w: number, st: TextStyle = {}): string {
    if (w <= 0 || !s) return '';
    if (this.width(s, st) <= w) return s;
    const ell = '...';
    let lo = 0, hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.width(s.slice(0, mid).trimEnd() + ell, st) <= w) lo = mid; else hi = mid - 1;
    }
    return lo > 0 ? s.slice(0, lo).trimEnd() + ell : '';
  }

  /** One line of already cleaned text at (x, y top), fitted into w when given. */
  text(s: string, x: number, y: number, st: TextStyle = {}, w?: number): void {
    const t = w !== undefined ? this.fit(s, w, st) : s;
    if (!t) return;
    const d = this.font(st);
    let px = x;
    if (w !== undefined && st.align === 'right') px = x + w - d.widthOfString(t);
    else if (w !== undefined && st.align === 'center') px = x + (w - d.widthOfString(t)) / 2;
    d.fillColor(st.color ?? INK.text).text(t, px, y, { lineBreak: false });
  }

  /** Word-wrap cleaned text into lines of at most w points (long words are split). */
  wrap(s: string, w: number, st: TextStyle = {}, maxLines = 200): string[] {
    const out: string[] = [];
    let cut = false;
    const push = (l: string) => { if (out.length < maxLines) out.push(l); else cut = true; };
    const narrowest = (st.size ?? 9) * 0.2; // no Helvetica glyph is narrower than 0.2 em
    let cur = '';
    for (let word of s.split(' ').filter(Boolean)) {
      if (cut) break;
      const next = cur ? cur + ' ' + word : word;
      if (this.width(next, st) <= w) { cur = next; continue; }
      if (cur) { push(cur); cur = ''; }
      while (word.length > 1 && this.width(word, st) > w && !cut) {
        let k = Math.min(word.length - 1, Math.max(1, Math.floor(w / narrowest)));
        while (k > 1 && this.width(word.slice(0, k), st) > w) k = Math.max(1, Math.floor(k * 0.85));
        while (k + 1 < word.length && this.width(word.slice(0, k + 1), st) <= w) k++;
        push(word.slice(0, k));
        word = word.slice(k);
      }
      cur = word;
    }
    if (cur) push(cur);
    if (cut && out.length) out[out.length - 1] = this.fit(out[out.length - 1] + ' ...', w, st);
    return out;
  }

  /** A wrapped paragraph at the cursor, breaking pages as needed. Returns the lines drawn. */
  paragraph(s: string, x: number, w: number, st: TextStyle = {}, lineH?: number): number {
    const size = st.size ?? 9;
    const lh = lineH ?? size * 1.3;
    const lines = this.wrap(s, w, st);
    for (const l of lines) {
      this.ensure(lh);
      this.text(l, x, this.y, st);
      this.y += lh;
    }
    return lines.length;
  }

  rule(y: number, x0: number = PAGE.left, x1: number = PAGE.right, color = INK.rule, lw = 0.6): void {
    this.doc.save().lineWidth(lw).strokeColor(color).moveTo(x0, y).lineTo(x1, y).stroke().restore();
  }

  /** A section heading at the cursor (keeps `keep` points of content with it). */
  heading(s: string, keep = 40): void {
    this.ensure(18 + keep);
    this.text(s, PAGE.left, this.y, { size: 10.5, bold: true });
    this.rule(this.y + 14, PAGE.left, PAGE.right, INK.rule, 0.5);
    this.y += 19;
  }

  /** A check mark (pass) drawn as a vector, s points high, top-left at (x, y). */
  passMark(x: number, y: number, s: number): void {
    this.doc.save().lineWidth(Math.max(0.9, s / 6)).lineCap('round').lineJoin('round').strokeColor(INK.text)
      .moveTo(x + 0.1 * s, y + 0.55 * s).lineTo(x + 0.4 * s, y + 0.85 * s).lineTo(x + 0.95 * s, y + 0.15 * s).stroke().restore();
  }

  /** A cross (fail) drawn as a vector. */
  failMark(x: number, y: number, s: number): void {
    this.doc.save().lineWidth(Math.max(1, s / 5)).lineCap('round').strokeColor(INK.text)
      .moveTo(x + 0.15 * s, y + 0.15 * s).lineTo(x + 0.85 * s, y + 0.85 * s)
      .moveTo(x + 0.85 * s, y + 0.15 * s).lineTo(x + 0.15 * s, y + 0.85 * s).stroke().restore();
  }

  /** "PASS" with a check / "FAIL" with a cross / "-" at (x, y), size pt. Returns the width used. */
  result(pass: boolean | null | undefined, x: number, y: number, size = 8): number {
    if (pass === null || pass === undefined) { this.text('-', x, y, { size, color: INK.muted }); return this.width('-', { size }); }
    const m = size * 0.95;
    if (pass) this.passMark(x, y + 0.05 * size, m); else this.failMark(x, y + 0.05 * size, m);
    const word = pass ? 'PASS' : 'FAIL';
    this.text(word, x + m + 2.5, y, { size, bold: !pass });
    return m + 2.5 + this.width(word, { size, bold: !pass });
  }

  /** A small filled square used as a list bullet. */
  bullet(x: number, y: number, size: number): void {
    const s = Math.max(2, size * 0.32);
    this.doc.save().rect(x, y + size * 0.36, s, s).fill(INK.text).restore();
  }

  /** Footers on every page: what, which file, page n of m, when. */
  footers(left: string, middle: string, created: Date): void {
    const range = this.doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      this.doc.switchToPage(range.start + i);
      const y = PAGE.h - 30;
      this.rule(y - 5, PAGE.left, PAGE.right, INK.rule, 0.4);
      const st = { size: 7, color: INK.muted };
      const right = `Page ${i + 1} of ${range.count}`;
      const rw = this.width(right, st);
      this.text(left, PAGE.left, y, st, 190);
      this.text(middle, PAGE.left + 196, y, { ...st, align: 'center' }, CONTENT_W - 196 - rw - 10);
      this.text(right, PAGE.right - rw, y, st);
      this.text('Generated ' + fmtDate(created) + ' by backscatter-api. Values are as measured and graded; confirm before dispatch.', PAGE.left, y + 9, { size: 6.5, color: INK.faint }, CONTENT_W);
    }
  }

  /** End the document and return its bytes (synchronously; see the note at the top). */
  bytes(): Uint8Array {
    this.doc.end();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (let c = this.doc.read(); c !== null; c = this.doc.read()) { parts.push(c); total += c.byteLength; }
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.byteLength; }
    const tail = String.fromCharCode(...out.subarray(Math.max(0, out.length - 16)));
    if (total < 64 || tail.indexOf('%%EOF') < 0) throw new Error('PDF output incomplete: PDFKit did not finish synchronously');
    return out;
  }
}
