/**
 * A cable's summary: one row per fiber (length, loss, worst event, fault, pass/fail), the clusters
 * (several fibers with an event at about the same distance: likely cable damage there) and totals.
 * Letter size; a 24 fiber cable fits one page, larger counts continue on the next pages.
 */
import { CONTENT_W, INK, PAGE, Pdf } from './pdf.js';
import { bullets, cleanJob } from './fiber.js';
import { DIG_SAFE_LINE, ZERO_POINT, fmt, fmtDist, fmtNm, fmtU, moreReasons, num, pdfText, reportDate, unitSym } from './text.js';
import type { CableFiberRow, CableReportInput } from './types.js';

export const MAX_CABLE_FIBERS = 1728;
const MAX_CLUSTERS = 100;

const COLS = [
  { label: 'Fiber', w: 36 },
  { label: 'File', w: 96 },
  { label: 'nm', w: 44 },
  { label: 'Length (m)', w: 50, right: true },
  { label: 'Loss (dB)', w: 40, right: true },
  { label: 'dB/km', w: 36, right: true },
  { label: 'Events', w: 32, right: true },
  { label: 'Fault at (m)', w: 46, right: true },
  { label: 'Worst event', w: 114 },
  { label: 'Result', w: 46 },
] as const;

/** A column label written with (m) in the source, in the unit of this report. */
const unitLabel = (label: string) => label.replace('(m)', `(${unitSym()})`);

function lambdas(v: CableFiberRow['wavelengthNm']): string {
  const list = (Array.isArray(v) ? v : [v]).map(num).filter((x): x is number => x !== null);
  return list.length ? list.map((x) => fmtNm(x)).join('/') : '-';
}

function worstText(w: CableFiberRow['worst']): string {
  if (!w || typeof w !== 'object' || num(w.xM) === null) return '-';
  const at = [pdfText(w.id, 16), 'at ' + fmtDist(w.xM)].filter(Boolean).join(' ');
  const parts = [at, num(w.lossDb) !== null ? fmt(w.lossDb, 2) + ' dB' : '', num(w.reflDb) !== null ? 'refl ' + fmt(w.reflDb, 1) + ' dB' : '', pdfText(w.what, 30)];
  return parts.filter(Boolean).join(', ');
}

/** The lines a fiber's reasons may take under its row, when it does not pass. */
const REASON_LINES = 8;

/**
 * The reasons as lines: each whole or not at all, never cut in the middle (it says what to do), and what is left out is counted. The first
 * one stands there however long it is. One that is a full sentence is followed by a space, the others by "; ".
 */
function wholeReasons(reasons: readonly string[], wrap: (s: string) => string[], max: number): string[] {
  const more = /^and (\d+) more: open this fiber$/.exec(reasons[reasons.length - 1] ?? ''), list = more ? reasons.slice(0, -1) : reasons, before = more ? Number(more[1]) : 0;
  const join = (rs: readonly string[]) => rs.reduce((acc, r) => (acc ? acc + (/[.!?]$/.test(acc) ? ' ' : '; ') + r : r), '');
  for (let k = list.length; k > 0; k--) {
    const left = before + list.length - k, lines = wrap(join([...list.slice(0, k), ...(left && max > 1 ? [moreReasons(left)] : [])]));
    if (lines.length <= max || k === 1) return lines;
  }
  return [];
}

/** The cable summary as PDF bytes. */
export function cableReportPdf(input: CableReportInput): Uint8Array {
  const inp = (input && typeof input === 'object' ? input : {}) as CableReportInput;
  const created = reportDate(inp.generatedAt);
  const job = cleanJob(inp.job);
  const cable = { id: pdfText(inp.cable?.id, 80), name: pdfText(inp.cable?.name, 120) };
  const fibers = (Array.isArray(inp.fibers) ? inp.fibers : []).slice(0, MAX_CABLE_FIBERS).filter((f) => f && typeof f === 'object');
  const clusters = (Array.isArray(inp.clusters) ? inp.clusters : []).slice(0, MAX_CLUSTERS).filter((c) => c && typeof c === 'object' && num(c.distanceM) !== null)
    .sort((a, b) => a.distanceM - b.distanceM);
  const title = job.title || 'Cable test summary';
  const what = cable.id ? 'cable ' + cable.id + (cable.name ? ' (' + cable.name + ')' : '') : cable.name || 'cable';

  const nPass = fibers.filter((f) => f.pass === true).length;
  const nFail = fibers.filter((f) => f.pass === false).length;
  const nNone = fibers.length - nPass - nFail;
  const losses = fibers.map((f) => num(f.lossDb)).filter((x): x is number => x !== null);
  const lengths = fibers.map((f) => num(f.lengthM)).filter((x): x is number => x !== null);
  const events = fibers.map((f) => num(f.events)).filter((x): x is number => x !== null);
  const faults = fibers.filter((f) => num(f.faultM) !== null).length;

  const pdf = new Pdf({ title: `${title}: ${what}`, subject: 'OTDR cable summary', author: job.company || job.tech || undefined, created });
  pdf.everyNewPage((p) => {
    p.text(title, PAGE.left, p.y, { size: 9, bold: true }, 200);
    p.text(what, PAGE.left + 206, p.y, { size: 8.5, color: INK.muted }, 300);
    p.rule(p.y + 14);
    p.y += 22;
  });

  // -- header
  const badgeW = 118;
  pdf.text(title, PAGE.left, PAGE.top, { size: 15, bold: true }, CONTENT_W - badgeW - 10);
  const sub = [job.company, job.tech ? 'Tech: ' + job.tech : '', job.date ? 'Job date: ' + job.date : '', job.profileName ? 'Profile: ' + job.profileName : ''].filter(Boolean).join('   |   ');
  pdf.text(sub || 'OTDR cable summary', PAGE.left, PAGE.top + 21, { size: 8.5, color: INK.muted }, CONTENT_W - badgeW - 10);
  {
    const bx = PAGE.right - badgeW, by = PAGE.top - 2, bh = 36;
    const allPass = fibers.length > 0 && nFail === 0 && nNone === 0;
    pdf.doc.save().lineWidth(nFail ? 2.2 : 1).rect(bx, by, badgeW, bh).fillAndStroke(nFail ? INK.shade : '#FFFFFF', INK.text).restore();
    pdf.text('FIBERS', bx, by + 4, { size: 6, color: INK.muted, align: 'center' }, badgeW);
    const word = nFail ? `${nFail} FAIL` : allPass ? 'ALL PASS' : `${nPass} PASS`;
    const ww = pdf.width(word, { size: 14, bold: true }) + 18;
    const x0 = bx + (badgeW - ww) / 2;
    if (nFail) pdf.failMark(x0, by + 16, 13); else if (nPass) pdf.passMark(x0, by + 16, 13);
    pdf.text(word, x0 + 18, by + 15, { size: 14, bold: true });
  }
  pdf.rule(PAGE.top + 38);

  // -- cable and totals
  const cw = CONTENT_W / 4;
  const cell = (label: string, value: string, col: number, row: number, span = 1) => {
    const x = PAGE.left + col * cw, y = PAGE.top + 44 + row * 23;
    pdf.text(label.toUpperCase(), x, y, { size: 6, color: INK.muted }, cw * span - 8);
    pdf.text(value || '-', x, y + 8, { size: 9 }, cw * span - 8);
  };
  cell('Cable', cable.id, 0, 0);
  cell('Name', cable.name, 1, 0, 2);
  cell('Fibers', `${fibers.length} tested`, 3, 0);
  cell('Result', `${nPass} pass, ${nFail} fail, ${nNone} not graded`, 0, 1, 2);
  cell('Loss (dB)', losses.length ? `min ${fmt(Math.min(...losses), 2)}, avg ${fmt(losses.reduce((a, b) => a + b, 0) / losses.length, 2)}, max ${fmt(Math.max(...losses), 2)}` : '-', 2, 1, 2);
  cell(`Length (${unitSym()})`, lengths.length ? `${fmtU(Math.min(...lengths), 1)} to ${fmtU(Math.max(...lengths), 1)}` : '-', 0, 2, 2);
  cell('Events', events.length ? `${fmt(events.reduce((a, b) => a + b, 0))} in total` : '-', 2, 2);
  cell('Faults located', faults ? `${faults} fiber${faults === 1 ? '' : 's'}` : 'none', 3, 2);
  pdf.y = PAGE.top + 44 + 3 * 23 + 6;
  pdf.text(DIG_SAFE_LINE, PAGE.left, pdf.y, { size: 8.5, bold: true }, CONTENT_W);
  pdf.y += 16;

  // -- fibers
  pdf.heading('Fibers', 60);
  const head = () => {
    const y = pdf.y;
    pdf.doc.save().rect(PAGE.left, y, CONTENT_W, 13).fill(INK.band).restore();
    let x = PAGE.left;
    for (const c of COLS) {
      pdf.text(unitLabel(c.label), x + 3, y + 3.5, { size: 6.8, bold: true, color: INK.muted, align: 'right' in c && c.right ? 'right' : 'left' }, c.w - 6);
      x += c.w;
    }
    pdf.y += 15;
  };
  if (!fibers.length) {
    pdf.text('No fibers.', PAGE.left, pdf.y, { size: 9, color: INK.muted });
    pdf.y += 14;
  } else head();
  for (const f of fibers) {
    // The range words are among the reasons (the CSV has them there); the PDF sets them on a line of their own, under the reason
    // line, so that a long "Ends at ..." reason cannot push them out.
    const words = pdfText(f.rangeWords, 300);
    const reasons = (Array.isArray(f.reasons) ? f.reasons : []).map((r) => pdfText(r, 600)).filter((r) => r && !(words && pdfText(r, 600) === words));
    const textW = CONTENT_W - COLS[0].w - COLS[COLS.length - 1].w - 6;
    const wordLines = words ? pdf.wrap(words, textW, { size: 6.8, italic: true }, 2) : [];
    const reasonLines = wholeReasons(reasons, (s) => pdf.wrap(s, textW, { size: 6.8, italic: true }), f.pass === true ? 1 : REASON_LINES);
    const h = 11.5 + (reasonLines.length ? 0.5 : 0) + 8 * (reasonLines.length + wordLines.length);
    if (pdf.ensure(h)) {
      pdf.text('Fibers (continued)', PAGE.left, pdf.y, { size: 8, bold: true, color: INK.muted });
      pdf.y += 12;
      head();
    }
    const y = pdf.y;
    if (f.pass === false) pdf.doc.save().rect(PAGE.left, y - 1.5, CONTENT_W, h).fill(INK.shade).restore();
    const vals = [
      pdfText(f.fiberId, 16) || '-', pdfText(f.fileName, 80) || '-', lambdas(f.wavelengthNm), fmtU(f.lengthM, 1), fmt(f.lossDb, 2),
      fmt(f.dbPerKm, 3), fmt(f.events), fmtU(f.faultM, 1), worstText(f.worst),
    ];
    let x = PAGE.left;
    vals.forEach((v, i) => {
      const c = COLS[i];
      pdf.text(v, x + 3, y, { size: 7.5, bold: i === 0, align: 'right' in c && c.right ? 'right' : 'left' }, c.w - 6);
      x += c.w;
    });
    pdf.result(f.pass, x + 3, y, 7.5);
    [...reasonLines, ...wordLines].forEach((l, k) => pdf.text(l, PAGE.left + COLS[0].w + 3, y + 9 + 8 * k, { size: 6.8, italic: true, color: INK.muted }, textW));
    pdf.rule(y + h - 1.5, PAGE.left, PAGE.right, INK.grid, 0.3);
    pdf.y += h;
  }
  if (nFail) {
    pdf.y += 2;
    pdf.text('Shaded rows failed at least one check.', PAGE.left, pdf.y, { size: 6.5, color: INK.muted }, CONTENT_W);
    pdf.y += 10;
  }

  // -- clusters
  pdf.y += 6;
  pdf.heading('Likely cable damage', 30);
  if (!clusters.length) {
    pdf.text('No distance where several fibers show an event together.', PAGE.left, pdf.y, { size: 9, color: INK.muted }, CONTENT_W);
    pdf.y += 16;
  } else {
    const cc = [{ label: 'Distance (m)', w: 70 }, { label: 'Fibers', w: 40 }, { label: 'Which fibers', w: 190 }, { label: 'Note', w: 240 }];
    const chead = () => {
      const y = pdf.y;
      pdf.doc.save().rect(PAGE.left, y, CONTENT_W, 13).fill(INK.band).restore();
      let x = PAGE.left;
      for (const c of cc) { pdf.text(unitLabel(c.label), x + 3, y + 3.5, { size: 6.8, bold: true, color: INK.muted }, c.w - 6); x += c.w; }
      pdf.y += 15;
    };
    chead();
    for (const c of clusters) {
      const ids = (Array.isArray(c.fibers) ? c.fibers : []).map((s) => pdfText(s, 16)).filter(Boolean);
      const noteLines = pdf.wrap(pdfText(c.note, 300) || '-', cc[3].w - 6, { size: 7.5 }, 4);
      const idLines = pdf.wrap(ids.join(', ') || '-', cc[2].w - 6, { size: 7.5 }, 4);
      const h = Math.max(noteLines.length, idLines.length) * 9 + 3.5;
      if (pdf.ensure(h)) { pdf.text('Likely cable damage (continued)', PAGE.left, pdf.y, { size: 8, bold: true, color: INK.muted }); pdf.y += 12; chead(); }
      const y = pdf.y;
      let x = PAGE.left;
      pdf.text(fmtU(c.distanceM, 1), x + 3, y, { size: 7.5, bold: true }, cc[0].w - 6); x += cc[0].w;
      pdf.text(String(ids.length), x + 3, y, { size: 7.5 }, cc[1].w - 6); x += cc[1].w;
      idLines.forEach((l, i) => pdf.text(l, x + 3, y + i * 9, { size: 7.5 }, cc[2].w - 6)); x += cc[2].w;
      noteLines.forEach((l, i) => pdf.text(l, x + 3, y + i * 9, { size: 7.5 }, cc[3].w - 6));
      pdf.rule(y + h - 1.5, PAGE.left, PAGE.right, INK.grid, 0.3);
      pdf.y += h;
    }
    pdf.y += 2;
    // (two starting points in one report: taking the launch cable off a distance that does not hold it puts the dig in the wrong place)
    const shown = `(display ${unitSym() === 'ft' ? 'feet' : 'meters'} on the OTDR, file IOR)`, POINT = 'from the zero point set on the OTDR';
    const set = fibers.filter((f) => num(f.zeroPointM)), byX = new Map<string, CableFiberRow[]>();
    for (const f of set) { const x = fmtDist(f.zeroPointM); byX.set(x, [...(byX.get(x) ?? []), f]); }
    const onFibers = (l: CableFiberRow[]) => `fiber${l.length === 1 ? '' : 's'} ${l.slice(0, 12).map((f) => pdfText(f.fiberId, 16) || '-').join(', ')}${l.length > 12 ? ', ...' : ''}`;
    const groups = [...byX], all = set.length === fibers.length;
    const each = groups.slice(0, 8).map(([x, l]) => `${onFibers(l)} (${x} past its port)`).join(', ') + (groups.length > 8 ? ', ... (each at its own place)' : '');
    const from = !set.length ? `from the OTDR port ${shown}, launch cable included`
      : all && groups.length === 1 ? `${POINT}, ${groups[0][0]} past its port ${shown}: ${ZERO_POINT}`
        : `${all ? `${POINT} ${shown}:` : `from the OTDR port ${shown}, launch cable included, but ${POINT} on`} ${each}: ${ZERO_POINT}`;
    // (no launch cable known on a fiber: its length starts where the OTDR's readings do, and holds any launch cable that follows)
    const own = fibers.filter((f) => f.lengthFromOtdrZero), START = 'from the start of the fiber, launch cable not included';
    const places = [
      { l: own.filter((f) => !num(f.zeroPointM)), at: 'from the OTDR port', none: '(no launch cable is entered, labeled or detected; one that is there is included)' },
      { l: own.filter((f) => num(f.zeroPointM)), at: 'from that zero point', none: '(no launch cable beyond it is entered, labeled or detected)' },
    ].filter((p) => p.l.length);
    const count = !own.length ? START : places[0].l.length === fibers.length ? `${places[0].at} too ${places[0].none}`
      : `${own.length < fibers.length ? `${START}, but ` : ''}${places.map((p) => `on ${onFibers(p.l)} ${p.at} ${p.none}`).join(' and ')}`;
    const where = `'Fault at' and 'Worst event' are OTDR readings ${from}. 'Length' and the distance under 'Likely cable damage' count ${count}. Locate them on the as-built before digging.`;
    const whereLines = pdf.wrap(where, CONTENT_W, { size: 6.5 });
    pdf.ensure(whereLines.length * 8);
    for (const l of whereLines) { pdf.text(l, PAGE.left, pdf.y, { size: 6.5, color: INK.muted }, CONTENT_W); pdf.y += 8; }
    pdf.y += 4;
  }

  const notes = (Array.isArray(inp.notes) ? inp.notes : []).slice(0, 30).map((n) => pdfText(n, 600)).filter(Boolean);
  if (notes.length) {
    pdf.y += 6;
    pdf.heading('Notes', 20);
    bullets(pdf, notes);
  }

  pdf.footers('Cable summary', what, created);
  return pdf.bytes();
}
