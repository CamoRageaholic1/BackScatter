# Reports and exports

After a test, a tech hands over four things: a report per fiber, a summary per cable, the event tables as CSV, and the `.sor` file with the event table as a person corrected it.

- Code: `src/report/`, pure, synchronous functions from plain inputs to bytes, and `src/tools/workbench.ts` (`fiberFile`, `cableFile`), which maps the analysis, labels and grading onto them.
- Tests: `test/report.test.ts`, `test/workbench-e2e.test.ts`.

Nothing is written to disk and nothing goes over the network: each file is built in memory for its request.

## Endpoints

| Method | Path | File |
|---|---|---|
| GET | `/v1/traces/:id/report.pdf` | fiber report |
| GET | `/v1/traces/:id/events.csv` | the fiber's event table |
| GET | `/v1/traces/:id/labeled.sor` | the `.sor` with the labeled and hand-added event table |
| POST | `/v1/cable/report.pdf` | cable report |
| POST | `/v1/cable/report.csv` | the cable's summary table |

- **Scope** `read`. Only the caller's own traces: another key's trace id is `404 trace_not_found`.
- **Audit**: every download writes an `export` record with the key id, the `format` (`pdf`, `csv`, `sor`, `cable-pdf`, `cable-csv`) and, for a fiber file, the trace id. No file text.
- **Headers**: `Content-Disposition: attachment; filename="..."`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and the usual security headers. Content types: `application/pdf`, `text/csv; charset=utf-8; header=present`, `application/octet-stream`.
- **Rate limit** (tokens per request): fiber PDF 2, either cable file 4, everything else 1.

### Fiber files: query parameters

All parameters are optional. The PDF and the CSV grade the fiber first (as `POST /v1/traces/:id/grade`). The `.sor` ignores these parameters.

| Parameter | Meaning |
|---|---|
| `profile` | limit profile id (`GET /v1/profiles`), default `tia-568.3-e-osp`. An unknown id is `400 invalid_profile`. |
| `expected_length_m` | the fiber's expected length past the launch cable (m). A fiber that ends short of it fails the `length past launch` check ([Event table](#event-table-csv)). |
| `launch_end`, `receive_start` | span ends: an event id or a display distance in meters. With a receive cable give an event of your own, not a distance: see [the grade](api.md#post-v1tracesidgrade) |
| `receive_cable_m` | receive cable length (m). It can miss a bad last connector in 2.4.2: see [the grade](api.md#post-v1tracesidgrade) |
| `connector_kind` | `upc`, `apc` or `multimode`, for the reflectance limits |
| `title`, `company`, `tech` | the report header. Behind a sign-in gate, `tech` defaults to the signed-in user's name or email. The job date is today (UTC). |
| `bom=1` | CSV only: start with a UTF-8 byte order mark (for Excel) |

When the span cannot be defined (for example, a `launch_end` that is not on the trace), the report is still made, but without a verdict.

```sh
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/report.pdf?title=Acceptance%20test&tech=A.%20Tech"
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/events.csv?bom=1"
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/labeled.sor"
```

### Cable files: body

The body is the `POST /v1/cable` body plus the job:

```json
{ "trace_ids": ["1789da07bf0b7cdb", "2a41c0e9d3b7f615"], "expected_length_m": 8000, "profile": "tia-568.3-e-osp",
  "job": { "title": "F2 acceptance", "company": "Northline Fiber", "tech": "A. Tech", "date": "2026-09-24" }, "bom": false }
```

- `trace_ids`: 2 to 432 (duplicates are dropped).
- `profile`: an id, or a job's own profile object ([pass-fail.md](pass-fail.md)). A bad profile is `400 invalid_profile`.
- A fiber that ends short of the others fails, whatever its events grade as (no continuity to the far end).
- `job.tech` defaults to the signed-in user, and `job.date` to today.
- The cable PDF lists clusters from the start of the fiber, launch cable not included. The cable CSV has no clusters; its `length_m` counts from the start of the fiber too. When no launch cable is entered, labeled or detected, they count from the OTDR port, or from the zero point set on the OTDR (a user offset), and a launch cable beyond it is included. In the CSV `worst_event_m`, `fault_m`, `range_from_m` and `range_to_m` are OTDR readings from the OTDR port, launch cable included; when a zero point was set on the OTDR (a user offset), they count from the zero point set on the OTDR; launch cable beyond that point is still included.

```sh
curl -s -OJ -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_ids\":[\"$ID1\",\"$ID2\"]}" http://127.0.0.1:8080/v1/cable/report.pdf
```

### File names

Names are built from the file's cable id, fiber id and wavelength with `safeDownloadName`:

- only ASCII letters, digits, dot, dash and underscore; anything else becomes `_`, and accents are dropped;
- parts are joined with `-`;
- at most 100 characters, and never a path.

| File | Name | Example |
|---|---|---|
| fiber PDF | `<cable>-<fiber>-<nm>nm-report.pdf` | `F2-001-1550nm-report.pdf` |
| events CSV | `<cable>-<fiber>-<nm>nm-events.csv` | `F2-001-1550nm-events.csv` |
| `.sor` | `<cable>-<fiber>-<nm>nm-labeled.sor` | `F2-001-1550nm-labeled.sor` |
| cable PDF / CSV | `<cable>-cable.pdf`, `<cable>-cable.csv` | `F2-cable.pdf` |

A fiber id `F2 001` becomes `F2_001`. The cable files take the cable id of the first fiber that has one.

## Fiber report (PDF)

Letter size: one page for a short event table, two for about 50 events (about 35 KB).

- **Header**: title (default "Fiber test report"), company, tech, job date, the profile name, and a PASS / FAIL badge when graded.
- **File settings**: file name, cable, fiber, test date, locations A and B, wavelength, pulse width, IOR set on the unit, range.
- **Summary line**: the number of events (how many marked by hand, how many added by hand) and the span: start, end, length and loss.
- **Trace with markers**:
  - OTDR events: a triangle at the top;
  - the analysis's events: a diamond at the bottom;
  - hand-added events: a square;
  - the fault: a heavy line;
  - the span: two lines with a dimension line.

  Labeled events print as `id*`. A long trace is decimated to two columns per point.
- **Event table**: event, source (OTDR, engine, hand), type and role ("connector / patch, marked by hand", "added by hand"), distance, loss, reflectance, dB/km, each check with its value and limit, and the result. Failed rows are shaded.
- **Verdict**: PASS or FAIL against the profile, with the reasons; "Not graded" when no span could be defined.
- **Notes**: the labels (`Marked by hand: sor-3 as patch.`), the shot-quality findings of severity `warn` and `fail`.

The report is grey scale only. PASS and FAIL are words with a drawn check or cross, and markers differ by shape, so it prints and photocopies in black and white.

## Cable report (PDF)

- **One row per fiber**: fiber, file, wavelength, length, loss, number of events, where the fault is (for fibers that end short), the worst event, and the result with its reasons: each whole or not at all, and what is left out is counted (`and N more: open this fiber`). A 24-fiber cable fits on one page; larger counts continue onto the next pages.
- **Badge**: ALL PASS, n FAIL, or n PASS.
- **Totals**: pass, fail and not graded; loss min / average / max; lengths; events; faults found.
- **Likely cable damage**: the clusters, meaning distances where several fibers break or lose light together ([multi-trace.md](multi-trace.md)). Cluster distances count from the start of the fiber, launch cable not included, as the "Length" column does. When no launch cable is entered, labeled or detected, they count from the OTDR port, or from the zero point set on the OTDR (a user offset), and a launch cable beyond it is included. "Fault at" and "Worst event" are OTDR readings from the OTDR port, launch cable included; when a zero point was set on the OTDR (a user offset), they count from the zero point set on the OTDR; launch cable beyond that point is still included. The note under the table says which, and names the fibers when only some were shot that way; a PDF without a place of likely damage has no such note. All are in the unit asked for (`units=ft|m`, default feet).

## Event table (CSV)

One row per event, sorted by distance. Columns:

`file, cable_id, fiber_id, wavelength_nm, event_id, source, type, role, marked_by_hand, distance_m, loss_db, reflectance_db, att_before_db_per_km, checks, failed_checks, result, distance_past_launch_m, range_from_m, range_to_m`

- `distance_ft` (or `distance_m` with `units=m`): the distance in the unit asked for, on the OTDR's own scale (from the OTDR port, launch cable included, or from the zero point set on the OTDR; launch cable beyond that point is still included). `distance_past_launch_ft` (or `_m`) is the same distance past the end of the launch cable; it is empty when no launch cable was detected, since the two would be the same number. `range_from_ft` and `range_to_ft` (or `_m`), on the OTDR's scale, are set on the end row of a break, or of a cannot-tell answer, whose end the trace cannot place closer than a stretch: the end is somewhere from one to the other, the shot's +/- included at each side (as `range_from_m` and `range_to_m` on `/v1/ask`); they are empty when the range is the plain +/-. The fiber PDF says the far side in words too ("The fiber may run on as far as ..."). New columns are only ever appended, so existing columns keep their place.
- With `expected_length_m` on the request (see [api.md](api.md#reports-and-exports)), a fiber that ends short of it gets a failed `length past launch` check on its end event, so `result` reads `fail` there, and the PDF verdict is FAIL with the no-continuity reason. The same goes for the cable table's `length_`, `worst_event_` and `fault_` columns, and for the PDF's table headings and axis; the loss and reflectance columns do not change. The `.sor` export keeps its data whatever the unit.
- `source`: `otdr`, `engine` or `hand`.
- `marked_by_hand`: `added` for a hand-added event, `labeled` for a labeled one, otherwise empty.
- `checks`: each check as text (for example `event loss 0.450 dB limit 0.300 fail`), separated by `; `.
- `result`: `pass`, `fail`, or empty (not graded). `pass` only when every check of the row was graded and passed; one failed check makes it `fail`. Otherwise it is empty, and `checks` says which one was not graded (over its limit but not certain, never read, or read as a gain). The PDF and the page say "not graded" there.

## Cable table (CSV)

One row per fiber. Columns:

`cable_id, cable_name, fiber_id, file, wavelength_nm, length_m, loss_db, db_per_km, events, worst_event_id, worst_event_m, worst_event_loss_db, worst_event_reflectance_db, fault_m, result, reasons, range_from_m, range_to_m`

The service does not fill `cable_name`, `db_per_km` or `worst_event_reflectance_db` yet, so they are empty. `fault_m` is set for a fiber that ends short of the others; `range_from_m` and `range_to_m` (and `rangeFromM` / `rangeToM` on the batch's JSON rows) give the stretch its end can be in when the trace cannot place it closer (a short fiber, or a fiber the trace cannot tell, which is not graded). The fiber's reasons begin with "Ends at ..." (for a short fiber) and then carry the range sentence ("The fiber may run on as far as ...", with the break's near side first when there is one); the cable PDF sets that sentence on a line of its own under the fiber's reasons, so a long reason cannot cut it off. Each row's `expectedEndM` is where the expected length ends on that fiber's own trace (its launch cable end plus the length, converted to its IOR setting); the status, the range and the grade are all judged at that one end (the grade's `expected_length_m` is that length less the launch cable, which differs from the batch's only for a fiber shot at another IOR setting), and a fiber `/v1/ask` calls a break at that end is `short` whatever the batch's tolerance says. A fiber that `/v1/ask` calls cannot tell at the cable's expected length has status `unknown` here (never `short`): it is not graded as a break and never reads as a pass, and a fiber whose own checks fail stays a FAIL (the cannot-tell reason is added beside it).

## CSV encoding

The files follow [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180):

- a header row, and CRLF line ends;
- a field with a comma, double quote, CR or LF goes in double quotes, with inner quotes doubled;
- a field with a semicolon or a tab is quoted too, for spreadsheets set to those separators.

The text is UTF-8; `bom=1` adds a byte order mark.

**Formula injection guard** ([OWASP CSV Injection](https://owasp.org/www-community/attacks/CSV_Injection)). Cable ids, fiber ids, file names and comments come from `.sor` files, and anyone who can make a file can write `=HYPERLINK(...)` into one. So:

- Every text cell is cleaned: control, bidi, zero-width and private-use characters are removed, whitespace is collapsed, and the length is capped.
- A text cell that starts with `=`, `+`, `-`, `@`, a tab, a CR or an LF (or their full-width forms) gets a leading apostrophe, so a spreadsheet shows it as text instead of running it.
- Numbers the service formats itself are written as plain numbers: a reflectance of `-42.10` stays a number.

OWASP notes that no escaping is safe in every spreadsheet, so treat the file as data.

## PDF text

Every string printed in a PDF may come from a `.sor` file or from a person (the job title, company and tech are free text). All of it is treated as plain data:

- It is cleaned like CSV text: control and format characters removed, whitespace collapsed, length capped per field.
- It is mapped onto WinAnsi (Windows-1252), the character set of the standard PDF fonts. Other scripts print as `?`, and dashes print as `-`.
- The service's own line code lays it out: one fitted line per text call, long words split, paragraphs capped. Hostile text cannot overflow a cell or add pages without limit.
- The PDF has no links, no scripts, and no embedded fonts or images. It is made with PDFKit 0.21.0 (MIT) and the standard Helvetica font, whose metrics ship as JavaScript modules.

Caps: 1000 events, 8 checks per event, 20 reasons, 30 notes, 1728 fibers. Malformed values print as `-`; the PDF and CSV builders do not throw on bad input.

## The `.sor` export

Do not load the exported file to grade it: grade the original ([Known limits](pass-fail.md#known-limits)).

`labeled.sor` is the uploaded file with its event table replaced by the table as a person corrected it. It is an SR-4731 Issue 2 file, written by `src/sor/write.ts` and then patched by `src/report/sor-export.ts`.

**The table** is the trace's merged event list with the labels applied, sorted by distance. It holds the OTDR's own events, the events only the analysis found, and the hand-added events. Left out:

- the OTDR front panel;
- events labeled `ghost`;
- events before 0 m, which cannot be stored.

**Origin code.** Byte 2 of each event's type code says who placed it. SR-4731 defines A (added by user), M (moved by user), E (end of fibre) and F (found by software); see the [otdrs documentation](https://docs.rs/otdrs/latest/otdrs/types/struct.KeyEvent.html) and the [pubOTDR notes](https://github.com/sid5432/pubOTDR/wiki).

| Event | Code | Comment |
|---|---|---|
| added by hand (`man-N`) | `A` | `added by hand`, or `added by hand: <role>` when it is labeled too |
| labeled | `M` (SR-4731 has no code for "classified by hand"; M is its one code for a software event a person changed) | `marked by hand: <role>`, then the event's own comment |
| the end of fibre | `E`, also when a person marked it | `marked by hand: far end` when it was labeled |
| from the file, unchanged | its own code and comment | unchanged |
| found only by the analysis | `F` | none |

**What is kept:**

- the samples, bit for bit;
- the text blocks (cable, fiber, locations, operator, comment, supplier), byte for byte;
- the FxdParams settings the writer would otherwise zero or derive: acquisition offset (so events and samples keep the same frame), actual wavelength, range, front panel offset, noise floor, power offset, units, trace type and window.

Positions come back within 1 cm, and loss, reflectance and slope within 0.0005 dB. The checksum is recomputed.

**Not carried over**:

- vendor blocks;
- LnkParams (landmarks);
- extra pulse widths and their traces;
- the stored event marker positions (the writer recomputes them from each position and the pulse).

A v1 file is written as Issue 2.

**Cannot be exported**: a file whose group index is outside 1 to 2, or a table of more than 1000 events. Either gives `422 export_failed` with the reason.

**What round-trips.** Read back with `parseSor`, the added events have origin `added` and the labeled ones `manual`; the role survives only as comment text. Uploading the exported file gives a new trace (new bytes, new id) with no labels, and the hand-added events there are ordinary file events (`sor-N`). pyOTDR reads the file, the checksum matches, and the added events show as `{manual}`. The tests round-trip a simulated trace and every public fixture in `test/fixtures/sor`.

## Byte-identical output

The report builders take a `generatedAt`. With the same input and the same `generatedAt`, a PDF is byte-identical. The endpoints use the current time, so two downloads of the same report differ in their creation date.
