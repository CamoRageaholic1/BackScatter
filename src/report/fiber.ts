/**
 * One fiber's report: header (job, file settings), the trace with event and span markers, the event
 * table (type, role, loss, reflectance, dB/km, pass/fail per check), the verdict and the notes. Letter size; one page for a short event table, two for about 50 events.
 */
import type { EventRole } from '../contract.js';
import { ROLE_LABEL } from '../trace/labels.js';
import { CONTENT_W, INK, PAGE, Pdf } from './pdf.js';
import { eventResult } from './row-result.js';
import { drawTrace, PLOT_EXTRA, type PlotMarker } from './trace-plot.js';
import { DIG_SAFE_LINE, ZERO_POINT, fmt, fmtDate, fmtDist, fmtNm, fmtTrim, fmtU, inUnit, num, pdfText, reportDate, unitSym } from './text.js';
import type { FiberReportInput, ReportCheck, ReportEvent, ReportJob } from './types.js';

/** Most events printed in the table (parseSor accepts at most 1000 per trace). */
export const MAX_REPORT_EVENTS = 1000;
const MAX_NOTES = 30;
const MAX_REASONS = 20;
const MAX_CHECKS = 8;

interface Row {
  id: string;
  x: number | null;
  typeLine: string;
  roleLine: string | null;
  source: 'OTDR' | 'engine' | 'hand';
  loss: number | null;
  refl: number | null;
  att: number | null;
  checks: Array<{ text: string; pass: boolean | null }>;
  pass: boolean | null;
  /** not graded, said in words (a row without checks has a dash) */
  open: boolean;
  fault: boolean;
  labeled: boolean;
}

const COLS = [
  { key: 'id', label: 'Event', w: 40 },
  { key: 'src', label: 'Source', w: 32 },
  { key: 'type', label: 'Type / role', w: 122 },
  { key: 'x', label: 'Distance (m)', w: 50, right: true },
  { key: 'loss', label: 'Loss (dB)', w: 38, right: true },
  { key: 'refl', label: 'Refl. (dB)', w: 40, right: true },
  { key: 'att', label: 'dB/km', w: 34, right: true },
  { key: 'checks', label: 'Checks', w: 142 },
  { key: 'res', label: 'Result', w: 42 },
] as const;

export function cleanJob(j: ReportJob | undefined): Required<ReportJob> {
  const o = j && typeof j === 'object' ? j : {};
  return {
    title: pdfText(o.title, 100),
    company: pdfText(o.company, 100),
    tech: pdfText(o.tech, 80),
    date: pdfText(o.date, 40),
    profileName: pdfText(o.profileName, 80),
  };
}

function checkText(c: ReportCheck): string {
  // A check measured in meters is written in the unit of this report.
  const dist = c?.unit === 'm';
  const as = (x: number) => (dist ? (inUnit(x) as number) : x);
  const v = (x: unknown) => (typeof x === 'number' ? fmt(as(x), Math.abs(as(x)) >= 100 ? 0 : 2) : pdfText(x, 24) || '-');
  const lim = (x: unknown) => (typeof x === 'number' ? fmtTrim(as(x), 3) : pdfText(x, 24) || '-');
  const unit = dist ? unitSym() : pdfText(c?.unit, 12);
  const verdict = c?.pass === true ? 'PASS' : c?.pass === false ? 'FAIL' : 'not graded';
  return `${pdfText(c?.name, 24) || 'check'} ${v(c?.value)}${unit ? ' ' + unit : ''}, limit ${lim(c?.limit)}: ${verdict}`;
}

function roleText(role: unknown): string | null {
  if (typeof role !== 'string' || !role) return null;
  return (ROLE_LABEL as Record<string, string>)[role] ?? pdfText(role, 30);
}

function rowOf(e: ReportEvent, faultId: string | null): Row {
  const src = e?.source === 'sor' ? 'OTDR' : e?.source === 'engine' ? 'engine' : 'hand';
  const flags = Array.isArray(e?.flags) ? e.flags : [];
  const role = roleText(e?.role);
  const checks = (Array.isArray(e?.checks) ? e.checks : []).slice(0, MAX_CHECKS).map((c) => ({ text: checkText(c), pass: c?.pass === true ? true : c?.pass === false ? false : null }));
  const res = eventResult(e);
  const typeLine = (pdfText(e?.type, 24) || 'event') + (flags.includes('saturated') ? ' (sat)' : '');
  let roleLine: string | null = null;
  if (src === 'hand') roleLine = role ? `${role}, added by hand` : 'added by hand';
  else if (role) roleLine = `${role}, marked by hand`;
  else if (flags.includes('possible-ghost')) roleLine = 'possible ghost';
  const id = pdfText(e?.id, 16) || '-';
  return {
    id, x: num(e?.xM), typeLine, roleLine, source: src,
    loss: num(e?.lossDb), refl: num(e?.reflDb), att: num(e?.attBeforeDbPerKm),
    checks, pass: res === 'pass' ? true : res === 'fail' ? false : null, open: res === 'not graded',
    fault: (faultId !== null && e?.id === faultId) || e?.role === ('fault' as EventRole),
    labeled: !!role,
  };
}

/** The fiber report as PDF bytes. */
export function fiberReportPdf(input: FiberReportInput): Uint8Array {
  const inp = (input && typeof input === 'object' ? input : {}) as FiberReportInput;
  const created = reportDate(inp.generatedAt);
  const job = cleanJob(inp.job);
  const f = (inp.file && typeof inp.file === 'object' ? inp.file : {}) as FiberReportInput['file'];
  const file = {
    name: pdfText(f.name, 120) || 'trace.sor',
    cable: pdfText(f.cableId, 80),
    fiber: pdfText(f.fiberId, 80),
    a: pdfText(f.locationA, 120),
    b: pdfText(f.locationB, 120),
    lambda: num(f.wavelengthNm),
    pulse: num(f.pulseNs),
    ior: num(f.ior),
    range: num(f.rangeM),
    date: fmtDate(f.dateIso) !== '-' ? fmtDate(f.dateIso) : pdfText(f.dateIso, 40) || '-',
  };
  const fault = inp.fault && typeof inp.fault === 'object' ? inp.fault : undefined;
  const faultId = fault && typeof fault.eventId === 'string' ? fault.eventId : null;
  const all = Array.isArray(inp.events) ? inp.events : [];
  const rows = all.slice(0, MAX_REPORT_EVENTS).map((e) => rowOf(e, faultId))
    .sort((a, b) => (a.x ?? Infinity) - (b.x ?? Infinity));
  const verdict = inp.verdict && typeof inp.verdict === 'object' && typeof inp.verdict.pass === 'boolean' ? inp.verdict : undefined;
  const title = job.title || 'Fiber test report';
  const what = [file.cable ? 'cable ' + file.cable : '', file.fiber ? 'fiber ' + file.fiber : '', file.lambda !== null ? fmtNm(file.lambda) + ' nm' : ''].filter(Boolean).join(', ');

  const pdf = new Pdf({ title: `${title}: ${what || file.name}`, subject: 'OTDR fiber report', author: job.company || job.tech || undefined, created });
  pdf.everyNewPage((p) => {
    p.text(title, PAGE.left, p.y, { size: 9, bold: true }, 200);
    p.text(what || file.name, PAGE.left + 206, p.y, { size: 8.5, color: INK.muted }, 250);
    if (verdict) p.result(verdict.pass, PAGE.right - 44, p.y, 9);
    p.rule(p.y + 14);
    p.y += 22;
  });

  // -- header
  const badgeW = verdict ? 118 : 0;
  pdf.text(title, PAGE.left, PAGE.top, { size: 15, bold: true }, CONTENT_W - badgeW - 10);
  const sub = [job.company, job.tech ? 'Tech: ' + job.tech : '', job.date ? 'Job date: ' + job.date : '', job.profileName ? 'Profile: ' + job.profileName : ''].filter(Boolean).join('   |   ');
  pdf.text(sub || 'OTDR trace report', PAGE.left, PAGE.top + 21, { size: 8.5, color: INK.muted }, CONTENT_W - badgeW - 10);
  if (verdict) {
    const bx = PAGE.right - badgeW, by = PAGE.top - 2, bh = 36;
    pdf.doc.save().lineWidth(verdict.pass ? 1 : 2.2).rect(bx, by, badgeW, bh).fillAndStroke(verdict.pass ? '#FFFFFF' : INK.shade, INK.text).restore();
    pdf.text('VERDICT', bx, by + 4, { size: 6, color: INK.muted, align: 'center' }, badgeW);
    const word = verdict.pass ? 'PASS' : 'FAIL';
    const ww = pdf.width(word, { size: 16, bold: true }) + 20;
    const x0 = bx + (badgeW - ww) / 2;
    if (verdict.pass) pdf.passMark(x0, by + 15, 15); else pdf.failMark(x0, by + 15, 15);
    pdf.text(word, x0 + 20, by + 14, { size: 16, bold: true });
  }
  pdf.rule(PAGE.top + 38);

  // -- file settings
  const cw = CONTENT_W / 4;
  const cell = (label: string, value: string, col: number, row: number, span = 1) => {
    const x = PAGE.left + col * cw, y = PAGE.top + 44 + row * 23;
    pdf.text(label.toUpperCase(), x, y, { size: 6, color: INK.muted }, cw * span - 8);
    pdf.text(value || '-', x, y + 8, { size: 9 }, cw * span - 8);
  };
  cell('File', file.name, 0, 0);
  cell('Cable', file.cable, 1, 0);
  cell('Fiber', file.fiber, 2, 0);
  cell('Tested', file.date, 3, 0);
  cell('Location A', file.a, 0, 1, 2);
  cell('Location B', file.b, 2, 1, 2);
  cell('Wavelength', file.lambda !== null ? fmtNm(file.lambda) + ' nm' : '-', 0, 2);
  cell('Pulse width', file.pulse !== null ? fmt(file.pulse) + ' ns' : '-', 1, 2);
  cell('IOR (set on the unit)', file.ior !== null ? file.ior.toFixed(4) : '-', 2, 2);
  cell('Range', fmtDist(file.range), 3, 2);
  pdf.y = PAGE.top + 44 + 3 * 23 + 2;

  const span = inp.span && typeof inp.span === 'object' && num(inp.span.startM) !== null && num(inp.span.endM) !== null ? inp.span : undefined;
  const nLabeled = rows.filter((r) => r.labeled).length, nHand = rows.filter((r) => r.source === 'hand').length;
  const summary = [
    `${rows.length} event${rows.length === 1 ? '' : 's'}` + (nLabeled || nHand ? ` (${[nLabeled ? nLabeled + ' marked by hand' : '', nHand ? nHand + ' added by hand' : ''].filter(Boolean).join(', ')})` : ''),
    span ? `span ${fmtDist(span.startM)} to ${fmtDist(span.endM)} on the OTDR: ${fmtDist(span.lengthM)}, ${num(span.lossDb) !== null ? fmt(span.lossDb, 2) + ' dB' : 'loss not measured'}${num(span.dbPerKm) !== null ? ' (' + fmt(span.dbPerKm, 3) + ' dB/km)' : ''}` : '',
  ].filter(Boolean).join('.   ');
  pdf.text(summary + '.', PAGE.left, pdf.y, { size: 8.5 }, CONTENT_W);
  pdf.y += 16;

  // -- trace
  pdf.heading('Trace', 200);
  const markers: PlotMarker[] = rows.filter((r) => r.x !== null).map((r) => ({
    id: r.id, xM: r.x as number, kind: r.source === 'OTDR' ? 'otdr' : r.source === 'engine' ? 'engine' : 'hand', labeled: r.labeled, fault: r.fault,
  }));
  if (fault && num(fault.xM) !== null && !markers.some((m) => m.fault)) markers.push({ id: 'at ' + fmtDist(fault.xM), xM: fault.xM as number, kind: 'hand', labeled: false, fault: true });
  const plotH = 185 + PLOT_EXTRA;
  const plot = drawTrace(pdf, { x: PAGE.left, y: pdf.y, w: CONTENT_W, h: plotH }, inp.trace, markers, span, file.lambda);
  pdf.y += plotH + 2;
  const zero = num(inp.zeroPointM), per = `(display ${unitSym() === 'ft' ? 'feet' : 'meters'} at the IOR set on the unit)`;
  const plotNote = [`Distances are OTDR readings, from ${zero ? `the zero point set on the OTDR, ${fmtDist(zero)} past its port ${per}: ${ZERO_POINT}` : `the OTDR port ${per}; a launch cable is included`}.`, plot.omittedLabels ? `${plot.omittedLabels} event label${plot.omittedLabels === 1 ? ' is' : 's are'} left off where events are close together; the table lists every event.` : ''].filter(Boolean).join(' ');
  for (const l of pdf.wrap(plotNote, CONTENT_W, { size: 6.5 })) { pdf.text(l, PAGE.left, pdf.y, { size: 6.5, color: INK.muted }, CONTENT_W); pdf.y += 8; }
  pdf.y += 6;

  // -- events
  eventTable(pdf, rows, all.length - rows.length);

  // -- verdict
  pdf.y += 6;
  pdf.heading('Verdict', 40);
  const notGraded = verdict ? '' : pdfText(inp.notGraded, 700);
  if (notGraded) {
    pdf.text(`Not graded${job.profileName ? ` against ${job.profileName}` : ''}.`, PAGE.left, pdf.y, { size: 9, color: INK.muted }, CONTENT_W);
    pdf.y += 16;
    bullets(pdf, [notGraded]);
  } else if (!verdict) {
    pdf.text('Not graded: no pass/fail profile was applied to this trace.', PAGE.left, pdf.y, { size: 9, color: INK.muted }, CONTENT_W);
    pdf.y += 16;
  } else {
    const reasons = (Array.isArray(verdict.reasons) ? verdict.reasons : []).slice(0, MAX_REASONS).map((r) => pdfText(r, 300)).filter(Boolean);
    pdf.ensure(28);
    const word = verdict.pass ? 'PASS' : 'FAIL';
    if (verdict.pass) pdf.passMark(PAGE.left, pdf.y + 1, 16); else pdf.failMark(PAGE.left, pdf.y + 1, 16);
    pdf.text(word, PAGE.left + 22, pdf.y, { size: 16, bold: true });
    const tail = job.profileName ? `against ${job.profileName}` : '';
    if (tail) pdf.text(tail, PAGE.left + 26 + pdf.width(word, { size: 16, bold: true }), pdf.y + 5, { size: 9, color: INK.muted }, 300);
    pdf.y += 24;
    bullets(pdf, reasons.length ? reasons : [verdict.pass ? 'Every graded check passed.' : 'At least one check failed.']);
  }
  pdf.ensure(14);
  pdf.text(DIG_SAFE_LINE, PAGE.left, pdf.y, { size: 8.5, bold: true }, CONTENT_W);
  pdf.y += 14;

  // -- notes
  const notes = (Array.isArray(inp.notes) ? inp.notes : []).slice(0, MAX_NOTES).map((n) => pdfText(n, 600)).filter(Boolean);
  if (notes.length) {
    pdf.y += 6;
    pdf.heading('Notes', 20);
    bullets(pdf, notes);
  }

  pdf.footers('Fiber report', [file.name, what].filter(Boolean).join(' | '), created);
  return pdf.bytes();
}

export function bullets(pdf: Pdf, items: string[], size = 9): void {
  const lh = size * 1.3;
  for (const it of items) {
    const lines = pdf.wrap(it, CONTENT_W - 12, { size });
    for (let i = 0; i < lines.length; i++) {
      pdf.ensure(lh);
      if (i === 0) pdf.bullet(PAGE.left + 1, pdf.y, size);
      pdf.text(lines[i], PAGE.left + 12, pdf.y, { size });
      pdf.y += lh;
    }
    pdf.y += 2;
  }
}

/** A check on one line, or its result on a line of its own where the column is too narrow. */
function checkLinesOf(pdf: Pdf, text: string, w: number, bold: boolean): string[] {
  const st = { size: 7.5, bold }, cut = text.lastIndexOf(': ') + 1;
  return pdf.width(text, st) <= w || !cut ? pdf.wrap(text, w, st) : [...pdf.wrap(text.slice(0, cut), w, st), ...pdf.wrap(text.slice(cut + 1), w, st)];
}

function eventTable(pdf: Pdf, rows: Row[], notShown: number): void {
  pdf.heading('Events', 60);
  const head = () => {
    const y = pdf.y;
    pdf.doc.save().rect(PAGE.left, y, CONTENT_W, 13).fill(INK.band).restore();
    let x = PAGE.left;
    for (const c of COLS) {
      pdf.text(c.key === 'x' ? `Distance (${unitSym()})` : c.label, x + 3, y + 3.5, { size: 6.8, bold: true, color: INK.muted, align: 'right' in c && c.right ? 'right' : 'left' }, c.w - 6);
      x += c.w;
    }
    pdf.y += 15;
  };
  if (!rows.length) {
    pdf.text('No events.', PAGE.left, pdf.y, { size: 9, color: INK.muted });
    pdf.y += 14;
    return;
  }
  head();
  const lh = 8.8;
  const typeW = COLS[2].w - 6, checksW = COLS[7].w - 6;
  for (const r of rows) {
    // (written out in full: the result decides, so it is never cut)
    const checkLines = r.checks.length ? r.checks.flatMap((c) => checkLinesOf(pdf, c.text, checksW, c.pass === false).map((text) => ({ text, pass: c.pass }))) : [{ text: '-', pass: null }];
    // the role on the type's line when both fit, else on a line of its own
    const typeHead = r.roleLine ? r.typeLine + ' / ' : r.typeLine;
    const oneLine = !r.roleLine || pdf.width(typeHead, { size: 7.5 }) + pdf.width(r.roleLine, { size: 7.5, italic: true }) <= typeW;
    const lines = Math.max(!oneLine || r.fault ? 2 : 1, checkLines.length);
    const h = lines * lh + 2.8;
    if (pdf.ensure(h)) {
      pdf.text('Events (continued)', PAGE.left, pdf.y, { size: 8, bold: true, color: INK.muted });
      pdf.y += 12;
      head();
    }
    const y = pdf.y;
    if (r.pass === false) pdf.doc.save().rect(PAGE.left, y - 1.5, CONTENT_W, h).fill(INK.shade).restore();
    let x = PAGE.left;
    const put = (i: number, s: string, st: { bold?: boolean; italic?: boolean; color?: string } = {}, dy = 0) => {
      const c = COLS[i];
      pdf.text(s, x + 3, y + dy, { size: 7.5, align: 'right' in c && c.right ? 'right' : 'left', ...st }, c.w - 6);
    };
    put(0, r.id + (r.labeled ? '*' : ''), { bold: r.fault });
    if (r.fault) pdf.text('FAULT', x + 3, y + lh, { size: 6, bold: true }, COLS[0].w - 6);
    x += COLS[0].w;
    put(1, r.source); x += COLS[1].w;
    if (r.roleLine && oneLine) {
      pdf.text(typeHead, x + 3, y, { size: 7.5 });
      pdf.text(r.roleLine, x + 3 + pdf.width(typeHead, { size: 7.5 }), y, { size: 7.5, italic: true });
    } else {
      put(2, r.typeLine);
      if (r.roleLine) put(2, r.roleLine, { italic: true }, lh);
    }
    x += COLS[2].w;
    put(3, fmtU(r.x, 1)); x += COLS[3].w;
    put(4, fmt(r.loss, 3)); x += COLS[4].w;
    put(5, fmt(r.refl, 1)); x += COLS[5].w;
    put(6, fmt(r.att, 3)); x += COLS[6].w;
    checkLines.forEach((c, i) => put(7, c.text, { bold: c.pass === false }, i * lh));
    x += COLS[7].w;
    if (r.open) pdf.text('not graded', x + 3, y, { size: 7.5 }); else pdf.result(r.pass, x + 3, y, 7.5);
    pdf.rule(y + h - 1.5, PAGE.left, PAGE.right, INK.grid, 0.3);
    pdf.y += h;
  }
  const foot: string[] = [];
  if (rows.some((r) => r.labeled)) foot.push('* marked by hand: a person set what this event is; the measured values are unchanged.');
  if (rows.some((r) => r.pass === false)) foot.push('Shaded rows failed at least one check.');
  if (notShown > 0) foot.push(`${notShown} more event${notShown === 1 ? ' is' : 's are'} not shown.`);
  if (foot.length) {
    pdf.ensure(12);
    pdf.y += 2;
    pdf.text(foot.join(' '), PAGE.left, pdf.y, { size: 6.5, color: INK.muted }, CONTENT_W);
    pdf.y += 12;
  }
}
