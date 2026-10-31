/**
 * Reports and exports: pure, synchronous functions from plain inputs to bytes. Nothing is written to
 * disk, nothing goes over the network; the only files read are the PDF library's own modules.
 *
 *   fiberReportPdf(FiberReportInput): Uint8Array            application/pdf, letter, 1-2 pages
 *   cableReportPdf(CableReportInput): Uint8Array            application/pdf, one page per ~30 fibers
 *   eventsCsv(FiberReportInput, { bom? }): Uint8Array        text/csv; charset=utf-8; header=present
 *   cableCsv(CableReportInput, { bom? }): Uint8Array         text/csv; charset=utf-8; header=present
 *   sorWithEvents(SorFile, events, { summary? }): Uint8Array application/octet-stream (.sor, SR-4731 Issue 2)
 *   fiberInputFromTrace(AnalyzedTrace, SorFile)             file / trace / events of a FiberReportInput
 *   safeDownloadName(parts, ext)                            ASCII file name for Content-Disposition
 *
 * INPUTS (types.ts, this module's own; the lead maps the other modules onto them). Every string may
 * come from a .sor file or a person: it is cleaned (src/tools/sanitize.ts cleanText: control
 * characters to spaces, bidi / zero width / private use removed, whitespace collapsed, length capped
 * per field) and printed as plain data. trace.offsetM is SorFile.data.offsetM (display metres of
 * sample 0); without it events and trace do not line up on files with an acquisition or user offset.
 * An event's source 'sor' is the OTDR's, 'engine' the analysis's, anything else "added by hand"; a
 * role prints as "marked by hand" (and "id*" on the trace). generatedAt makes the output
 * byte-identical for the same input. Malformed fields print as "-"; the PDF and CSV functions do not
 * throw on bad input. Caps: 1000 events, 8 checks per event, 20 reasons, 30 notes, 1728 fibers.
 *
 * PDF (pdf.ts, fiber.ts, cable.ts, trace-plot.ts). PDFKit 0.20.2 (MIT, https://pdfkit.org, released
 * 2026-08-30), standard Helvetica (metrics ship as JS modules: no font files), WinAnsi text only:
 * text.ts winAnsi() maps punctuation and prints other scripts as "?"; dashes become "-", so no em
 * dash reaches a report. Our own line layout (one fitted line per text call, long words split,
 * paragraphs capped) means hostile text can neither overflow nor add pages without bound. Grey scale:
 * PASS / FAIL are words with a drawn check / cross, failed rows are shaded, markers differ by shape
 * (OTDR triangle at the top, analysis diamond at the bottom, hand square, fault heavy line, span
 * two lines with a dimension line), as on the page (src/web/static/app.js). The x range ends a little
 * past the last event. About 35 KB for a 50 event fiber; a 262144 sample trace is decimated to two
 * columns per point. Output is synchronous: PDFKit writes into a Node Readable and, with no images
 * or external fonts, every byte is buffered when end() returns; Pdf.bytes() checks for %%EOF.
 *
 * CSV (csv.ts). RFC 4180 (https://www.rfc-editor.org/rfc/rfc4180): header row, CRLF, fields with
 * , " CR LF (and ; or tab) quoted, quotes doubled. OWASP CSV injection guard
 * (https://owasp.org/www-community/attacks/CSV_Injection): text cells starting with = + - @, tab,
 * CR, LF or their full-width forms get a leading apostrophe; numbers this module formats are plain
 * numbers (reflectance -42.10 stays numeric). OWASP: no escaping is safe in every spreadsheet.
 *
 * .SOR (sor-export.ts). The trace with its event table replaced, via writeSor, then patched: origin
 * byte A for events a person added (parseSor origin 'added', pyOTDR "{manual}"), M for events a
 * person labeled (parseSor 'manual'; SR-4731 has no "classified by hand" code, the role goes in the
 * comment), E kept for the end even when marked by hand; untouched file events keep their own code,
 * landmark, loss technique, comment and kind; FxdParams fields writeSor zeroes are copied back
 * (acquisition offset, so the frame holds; a realigned file gets a consistent header); CRC redone.
 * Event codes per the otdrs documentation of SR-4731 and pyOTDR (see sor-export.ts). Samples
 * bit-identical, text byte-identical, positions within 1 cm (100 ps steps), loss / reflectance /
 * slope within 0.0005 dB. Not carried: vendor blocks, LnkParams, extra pulse widths, stored marker
 * positions. RangeError for a group index outside 1..2 or more than 1000 events.
 *
 * ROUTES (suggested, for the lead): GET /v1/traces/:id/report.pdf, GET /v1/traces/:id/events.csv
 * (?bom=1), GET /v1/traces/:id/labeled.sor, POST /v1/cable/report.pdf and /v1/cable/report.csv;
 * read scope, Cache-Control: no-store, nosniff, Content-Disposition: attachment with
 * safeDownloadName([cableId, 'fiber ' + fiberId, nm + 'nm', 'report'], 'pdf'); audit as 'export'.
 */
export { fiberReportPdf } from './fiber.js';
export { cableReportPdf } from './cable.js';
export { eventsCsv, cableCsv, csvField, guardCell, EVENTS_CSV_HEADER, CABLE_CSV_HEADER, eventsCsvHeader, cableCsvHeader } from './csv.js';
export { sorWithEvents, type SorExportEvent, type SorExportOptions } from './sor-export.js';
export { fiberInputFromTrace, reportEventsFromTrace } from './from-trace.js';
export { safeDownloadName, pdfText } from './text.js';
export type { FiberReportInput, FiberReportFile, CableReportInput, CableFiberRow, CableCluster, ReportEvent, ReportCheck, ReportJob, ReportTrace } from './types.js';

export const CONTENT_TYPES = {
  pdf: 'application/pdf',
  csv: 'text/csv; charset=utf-8; header=present',
  sor: 'application/octet-stream',
} as const;
