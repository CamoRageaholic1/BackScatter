# Multi-trace analysis

Analysis across several traces of the same plant: `src/multi/`. Every function is pure and deterministic, takes labeled views (the output of `applyLabels` in `src/trace/labels.ts`, so a person's launch, end and ghost labels count), returns plain JSON-serializable data, and carries its math as worked `steps` (`{ step, value, unit, note }`). Positions are OTDR display metres, as everywhere else. No text from a file (ids, locations, comments, file names) is written into a note, warning or step; ids appear only in data fields, cleaned with `cleanText`.

| Function | What | Frame of the positions returned |
|---|---|---|
| `alignTraces(a, b, 'same' \| 'opposite', opts?)` | match the events of two traces of one fiber | trace `a` |
| `bidirectional(ab, ba, opts?)` | two-way average, one shot from each end, one wavelength | the A->B trace |
| `bendCheck(short, long, opts?)` | same fiber and end at two wavelengths | the shorter-wavelength trace |
| `compareBaseline(baseline, current, opts?)` | what changed since the baseline, ranked | the current trace |
| `cableSummary(traces, opts?)` | many fibers of one cable | each fiber's own start (`fiberM`) |

Optional `.sor` inputs (`opts.sor`) let the functions measure on the samples: the loss at a position where one trace lists an event and the other does not (the engine's two-window LSA cursor, `measureLossAt`), and the sample-level difference current minus baseline (`traceDifference`).

## Alignment (`align.ts`)

The fiber under test on each shot runs from its **fiber start** to its **far end**:

- fiber start: a labeled launch (`role: 'launch'`), else the detected launch (`t.launch`), else the front panel (0 m);
- far end: a labeled end, else a receive cable (given in `opts.receiveM`, or found: see below), else the end of the trace. A label at the far end of a receive cable, set for grading, makes the cable count as fiber here, also when its length is given: take it off before you compare.

**Tolerance.** Two readings are the same event when they are within `max(2 W, 5 m, 2 dx)` (the rule the single-trace analysis uses to pair the OTDR's events with its own), with the wider pulse `W` and the coarser spacing `dx` of the two shots, plus a distance-scale term: 0.01 % of distance at one wavelength, 0.05 % between wavelengths (the group index differs by about 4e-4 between 1310 and 1550 nm, Corning SMF-28 Ultra, which shows when a unit uses one IOR for both). `opts.tolM` overrides the base. Matching is one-to-one, closest pair first.

**Same direction** (baseline vs current, two wavelengths): `x_a = s x_b + c`.

1. `s = ior_b / ior_a` at the same wavelength (display distance is optical path / IOR). Across wavelengths `s = 1`: each IOR is taken as that wavelength's group index, so display distances already agree.
2. `c` starts as the launch difference `start_a - s start_b`. When only one shot has a detected launch, both `c = launch difference` and `c = 0` are tried and the one more events agree with is kept (warned).
3. A small shift is then estimated from the events: all pair residuals within `max(3 x tolerance, 30 m)` of the initial map, the densest group within half a tolerance, its median. At least two pairs must agree.

**Opposite directions** (bidirectional): B->A positions map to A->B as `L - x` in fiber coordinates:

`x_AB = start_AB + L - s (x_BA - start_BA)`

with `L` the fiber length, estimated from each end (`far end - fiber start`), checked against each other (`|L_A - L_B| <= tolerance`, warned otherwise), averaged, then refined by the same event vote. A **receive cable** is found when a trace has an event at `trace end - the other shot's launch length`: the box that launched the other shot stayed at this end as the receive cable (the usual way to shoot both ends with two boxes). Given lengths (`opts.receiveM.a / .b`) and a labeled end win over the match.

Warnings: IOR differs (converted), both files name the same A and B locations (for a bidirectional pair), the files name opposite ends (for a same-direction pair), cable or fiber ids differ, launch cables differ, a shift beyond the tolerance.

## Bidirectional average (`bidir.ts`)

**When not to go by the average.** For a connector at either end of the fiber: only when both shots show a loss of their own for it (a number, not 0.00) and launch and receive cable are at least 10 pulse widths long. For a splice: only when both shots list it with a loss of their own (a number, not 0.00). Otherwise the value can be wrong although it is marked `true-loss`, and a bad connector can read as good: a listed 0 is averaged as if it were a reading. Measure the total loss with a light source and a power meter instead ([the counts](pass-fail.md#known-limits)).

`bidirectional(ab, ba, opts?)`. The standard method: loss = (loss A->B + loss B->A) / 2, one-way values added with their signs (ANSI/TIA/EIA-455-8, cited by CommScope; Corning AN3060, which also cites IEC 60793-1-40 and TIA-FOTP-61 for measuring both directions).

Why: an OTDR reads a loss from the backscatter before and after the event. Backscatter capture scales as 1 / MFD^2 (Corning AN3060), so where the fiber after the event has a smaller mode field (another fiber type or reel) the trace steps up by half the backscatter difference on top of the real loss, and down by the same from the other end:

- `loss_AB = loss + (bs_A - bs_B) / 2`, `loss_BA = loss + (bs_B - bs_A) / 2`
- average: the backscatter term cancels
- `loss_AB - loss_BA = bs_A - bs_B = 20 log10(MFD_B / MFD_A)`, so `mfdRatio = 10^((loss_AB - loss_BA) / 20)` and `backscatterStepDb = loss_BA - loss_AB` (the fiber toward B scatters that much more).

Per event (`BidirEvent`): both one-way values, the average and its `work` string (`(-0.450 + 0.650) / 2 = 0.100 dB`), both reflectances, `place` (`a-connector`, `b-connector`, `event`), flags:

- `gainer-from-a` / `gainer-from-b`, and `gainer-resolved` when the average is not below `negativeAverageDb`; `negative-average` otherwise (not physical for a passive event: a wrong pairing, noise, or mixed wavelengths);
- `mfd-mismatch` with a note when the one-way values differ by `mfdNoteDb` or more (fiber type change, for example G.652.D to G.657.A1 or G.655, or a reel with another mode field);
- `ab-only` / `ba-only` with `oneEnd.reason`: `fiber-end` (the far end of the other shot: its connector loss needs a receive cable), `dead-zone` (inside the attenuation dead zone after the other shot's launch connector or another reflection, nominal engine dead zone for that pulse), `unresolved` (within one pulse width of another event on the other shot), `past-end`, `below-threshold` (small from this end: from the other it can fall under the threshold, or cancel against a backscatter step), `no-loss-value`, `not-explained`;
- `measured-at-mapped-position`: with the other shot's `.sor`, a `below-threshold`, `not-explained` or `no-loss-value` event is measured there and averaged;
- `includes-hidden-event`: the neighbour that swallowed a dead-zone or unresolved event reads its loss too; `merged.correctedLossDb` takes it out, `(other + here - hidden) / 2`, assuming the hidden event reads the same from both ends.

Also: the fiber length from each end and their agreement (`length`), sums of the event losses from each end and averaged, `mfdNotes`, and the alignment.

`valid` / `averaging`: `true-loss` (same wavelength, singlemode); `invalid-wavelengths` (different wavelengths: nothing is averaged, `lossDb` is null, warned); `multimode-reference-only` (850 or 1300 nm multimode: the average is shown but it is not the true loss, because a multimode splice loss depends on the direction and the launch, EXFO Application Note 043).

## Two-wavelength bend check (`bend.ts`)

**When not to go by the bend check.** `No bend` counts only for places where both shots list a loss of their own (a number, not 0.00). The program takes a listed 0.00 for a reading. In simulated pairs of shots at 1310 and 1550 nm, with bends of 0.5 and 1.2 dB, all 64 bends that the 1550 nm shot listed with 0.00 dB read `No bend`, and so did all 64 listed with 0.00 dB in both shots. The other way round, all 32 good splices that only the 1310 nm shot listed with 0.00 dB read as a likely bend. A bend that the 1550 nm shot did not list at all read `No bend` when it lay 3 pulse widths before the end of the fiber (16 of 16), and was found at the other places tried (48 of 48). With a loss of their own in both lists all 64 bends were found, and all 32 good splices read `No bend`. So look at both event lists first: where one of them shows 0.00 or nothing at a place, the check proves nothing there.

`bendCheck(short, long, opts?)`; traces passed longer wavelength first are swapped (warned).

**Singlemode** (1310 vs 1550 or 1625 nm, 1550 vs 1625 nm). A macrobend or crush loses more at the longer wavelength; splices and connectors lose about the same at any wavelength. Per matched event: loss at each wavelength, `diffDb = loss_long - loss_short`, `ratio = loss_long / loss_short` (when the shorter is at least 0.02 dB), verdict:

- `macrobend`: `diffDb >= 0.2 dB` at a non-reflective event (VIAVI, VeEX and AFL all use 0.2 dB);
- `bend-at-connector`: the same at a reflective event (a tight patch cord, pigtail or tray at the connector);
- `higher-at-short`: loss higher at the shorter wavelength by the threshold: not a bend signature;
- `no-bend`, `short-only` (seen only at the shorter wavelength), `not-comparable`.

Seen only at the longer wavelength: compared against 0 dB at the shorter one (AFL's convention), or measured on the shorter trace when its `.sor` is given (`shortValue: 'measured'`). Seen only at the shorter wavelength with the longer trace's `.sor` given: measured there (this also catches a bend the longer trace's event table missed). The **ends** are compared: a longer-wavelength trace that ends early (`end.verdict: 'long-ends-early'`) stops at a bend tight enough to kill it, the strongest bend signature, listed first in `likely`. **Sections** between matched events (at least `sectionMinM`, 500 m) are judged by their attenuation: expected at the longer wavelength = attenuation at the shorter x typical(long) / typical(short), from `TYPICAL_ATT_DB_PER_KM` (Corning SMF-28 Ultra maxima 0.32 / 0.18 / 0.20 dB/km at 1310 / 1550 / 1625 nm); an excess of `sectionExcessDbPerKm` (0.05 dB/km) or more is distributed bending (pinched in a duct, ice, lashing). Section attenuation is the length-weighted mean of the events' "before" slopes.

**Multimode** (850 vs 1300 nm). The singlemode rule does not carry over. Bend loss is also larger at 1300 nm (Corning ClearCurve OM2 / OM3 / OM4: 2 turns at 7.5 mm radius, at most 0.2 dB at 850 nm and 0.5 dB at 1300 nm), but a multimode reading depends on the mode fill: an overfilled launch loses its high-order modes at the first connector or bend, mostly at 850 nm (Fluke Networks, encircled flux white paper). So: threshold `bendDeltaMmDb` 0.3 dB (a named default: no vendor publishes a two-wavelength multimode rule we could find; 0.3 dB is the 0.5 - 0.2 dB spread of the ClearCurve spec for the same tight bend), verdict `bend-possible` (confirm with an encircled-flux launch or a visual check), a loss higher at 850 nm is called mode fill, and sections use the ClearCurve ratio 0.6 / 2.3 dB/km with a 0.3 dB/km excess (named default). A multimode wavelength (850 nm) against 1550 / 1625 nm is refused as not the same fiber.

## Baseline comparison (`baseline.ts`)

`compareBaseline(baseline, current, opts?)`, same fiber, direction and wavelength. Warnings: wavelength differs (`comparable: false`: losses and reflectances are not compared, only positions, new or gone events and the end), pulse differs, IOR differs (converted), launch differs (aligned on each fiber start), ids or ends differ.

Changes (`BaselineChange`), each with `work` and a note:

| kind | rule (named defaults, overridable) | score |
|---|---|---|
| `fiber-shorter` | current end before the baseline end by more than the tolerance: a break | 100 (always first) |
| `new-event` | current event with no baseline match, `abs(loss) >= newEventMinDb` (0.1 dB) or reflective | loss (+0.3 if reflective) |
| `loss-increased` / `loss-decreased` | `abs(delta) >= lossChangeDb` (0.2 dB) | delta / 0.3 x delta |
| `reflectance-changed` | `abs(delta) >= reflChangeDb` (3 dB) | delta / 10 |
| `became-reflective` | non-reflective in the baseline, reflective now (a crack opening) | 0.4 + loss increase |
| `gone-event` | baseline event with no match, same size rule as new | 0.3 x loss + 0.05 |
| `fiber-longer` | current end past the baseline end | 0.5 |
| `trace-step` | the sample difference steps by `lossChangeDb` or more where no change is listed | 0.9 x step |

Ranked by score; the top change is `likelyFault: true`. Baseline events past a current break are `hiddenPastEnd`, not gone. With both `.sor` files, `difference` holds the aligned sample difference `d = current - baseline` (current clamped at its noise floor, baseline samples within 6 dB of its floor skipped), the level offset at the start, the largest deviation, and the largest step: `median(d over 4 W before x, skipping W + 2 dx) - median(d over 4 W after x)`, positive where the current shot loses light the baseline did not. A change near that step is `confirmedBySamples`.

### Work limit of the sample difference (`DIFFERENCE_LIMITS`)

The step statistic compares the medians of two windows of `wS = 4 W / spacing` samples at every refinement
position, so the work grows with `wS` squared (two 0.5 MB files with a 65,535 ns pulse at 0.67 m spacing, 10,000
samples per pulse width, took 43 s). Two changes, both in `src/multi/measure.ts`:

- The median is a linear-time selection (`selectK`), not a sort of a copy. The value is the same (1,043
  old-versus-new comparisons: 0 differences; 20,014 selections equal the sort). An adversarial order could make
  every partition peel off a few elements (a McIlroy sequence took 3.98 ms per median at n = 8,192 against 0.04
  ms random), so after 2 log2(n) + 8 partitions the rest is sorted: never quadratic. Only finite differences
  are kept, so the selection never sees a NaN.
- A window of at most 8,192 samples (up to 2,048 samples per pulse width) is used as it is: results identical to
  before. Above that the difference is first reduced to the median of each block of `ceil(wS / 8192)` samples
  (`blockSamples`; `windowSamples` is the window in samples of the trace, `workWindow` what the work ran on, at
  most 8,192). The same 43 s input now takes about 0.1 s.

Where the block path applies: 20 us at 0.5 m is 4,084 samples per pulse width, so a real long-range shot can
reach it (block factor 2 from 2,049 up to 4,096, 3 up to 6,144, and so on). What it costs, measured: the size of
the step is identical; the reported position moved 0.3 to 0.5 m at a block factor of 2 and 18.4 m at 3 on the test
files. The statistic is flat while a step is inside the gap or the outer half of a window (about 3 pulse widths
either way), so the position is the highest point of a plateau that noise decides, and the blocks change which
point that is: the position is as good as before (within the plateau), not the same sample. A block median of a
few samples is also a little less robust to one outlier sample than the median of the whole window, which still
rejects blocks of outliers.

## Whole-cable batch (`cable.ts`)

`cableSummary(traces, opts?: { expectedLengthM?, tolM?, largeLossDb?, minFibers? })`.

- `expectedLengthM` is the fiber length **from the fiber start** (display metres, launch cable excluded). A fiber reaches it within `max(2 % x expected, 50 m, 2 x tolerance)` (the `pickFaultEvent` convention for a known length). Without it, the longest group of fibers is taken to reach the far end (warned).
- Rows: trace id, fiber id (from the file, cleaned; `#n` when missing), cable id, wavelength, pulse, start, end, length (IOR-converted to the most common IOR at that wavelength), total loss, worst event, event count, `status` (`reaches-end`, `short`, `long`, `no-end`; the cable batch of the API adds `unknown` with the flag `far-end-not-confirmed` for a fiber whose trace does not show where it ends, which then has no pass or fail and is not counted for the batch's length), `passFail: null` for the pass/fail module.
- Clusters: fiber ends short of the expected length, and losses of `largeLossDb` (0.5 dB, named default) or more (reflective ones above the 0.75 dB connector limit, so a patch panel on every fiber is not damage), grouped by distance from the fiber start within `max(2 W, 5 m, 2 dx) + 0.2 %` of distance (fiber length spread between tubes, named default), anchored on each group's first point. `minFibers` (2) distinct fibers make a cluster: `cut` (ends), `damage` (losses), `cut-and-damage`, with the fibers involved and how far short of the expected length.
- Outliers: a lone short fiber (single-fiber break), a lone large loss, a fiber longer than expected or with no end, and among fibers that reach the end at one wavelength (3 or more), a total loss beyond `max(0.5 dB, 3 x 1.4826 x MAD)` from the median, or an event count beyond `max(3, 3 x 1.4826 x MAD)`.

## Named defaults

`DEFAULTS` in `sources.ts` (each with its source); all are overridable in the options of the function that uses them.

| Default | Value | Source |
|---|---|---|
| `bendDeltaSmDb` | 0.2 dB | VIAVI, VeEX, AFL |
| `bendDeltaMmDb` | 0.3 dB | named default (from the Corning ClearCurve bend spec) |
| `sectionExcessSmDbPerKm` / `MmDbPerKm` | 0.05 / 0.3 dB/km | named defaults |
| `sectionMinM` | 500 m | named default |
| `mfdNoteDb` | 0.3 dB | named default (Corning AN3060 Table 1: one-way errors of several tenths are typical) |
| `negativeAverageDb` | -0.05 dB | named default |
| `oneEndSmallDb` | 0.15 dB | named default |
| `lossChangeDb` / `reflChangeDb` / `newEventMinDb` | 0.2 / 3 / 0.1 dB | named defaults |
| `largeLossDb` | 0.5 dB | named default |
| `connectorMaxDb` | 0.75 dB | TIA-568 limit, as in `src/trace/analyze.ts` |
| `clusterRelTol` | 0.2 % | named default |
| expected length | 2 %, at least 50 m | `recordsAllowanceM` in `src/trace/continuity.ts`, the one every verdict uses |
| `outlierLossDb` / `outlierEvents` | 0.5 dB / 3 | named defaults |
| `relTolSameLambda` / `relTolDiffLambda` | 0.01 % / 0.05 % | named default / Corning SMF-28 Ultra group index |
| `maxShiftMinM` | 30 m | named default |

## Sources

- CommScope, "Gainer or High Splice Loss: The Effects of Mode Field Diameter" (cites ANSI/TIA/EIA-455-8-2000): https://www.commscope.com/blog/2018/gainer-or-high-splice-loss-the-effects-of-mode-field-diameter/
- Corning, "Guidance for OTDR Assessment of Fusion Spliced Single-mode Fibers" (AN3060): https://www.corning.com/content/dam/corning/media/worldwide/coc/documents/Fiber/application-notes/AN3060.pdf
- EXFO, "Bidirectional OTDR Testing: Multimode vs. Singlemode Fibers" (Application Note 043): https://www.exfo.com/contentassets/1c3d2597099e4d68bdbc1c8e0687f905/exfo_anote043_bidirectional-otdr-testing_en.pdf
- VIAVI Solutions, "Macrobend Detection Using an OTDR": https://www.viavisolutions.com/en-us/literature/macrobend-detection-using-otdr-white-papers-books-en.pdf
- VeEX, "OTDR Thresholds" (FX150+ documentation): https://resources.veexinc.com/assets/productdocs/FX150-plus/content/procedures/otdr-faultscout/otdr-thresholds.htm
- AFL, "OTDR Product FAQs": https://www.aflglobal.com/en/resources/product-related-materials/frequently-asked-questions/faq-test-and-inspection/otdr-product-specific-questions
- Corning, "SMF-28 Ultra Optical Fiber" product information (PI-1424): https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1424-AEN.pdf
- Corning, "ClearCurve OM2, OM3 and OM4 Optical Fibers" product information (PI-1468): https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1468-AEN.pdf
- Fluke Networks, "The Ins and Outs of Testing Bend Insensitive Multimode Fiber (BIMMF): The Need for Encircled Flux": https://www.flukenetworks.com/content/white-paper-ins-and-outs-testing-bend-insensitive-multimode-fiber-bimmf-need-encircled-flux
- The Fiber Optic Association, "Guidelines On What Loss To Expect When Testing Fiber Optic Cables": https://www.thefoa.org/tech/loss-est.htm

## Integration notes

Wired in `src/tools/workbench.ts` (`compareTraces`, `cable`). Each endpoint takes stored trace ids of the caller, uses the labeled views, and passes the parsed files, so the functions can measure on the samples ([api.md](api.md#the-otdr-workbench)):

- `POST /v1/compare` `{ kind: "bidirectional", a, b }`: `a` is the shot taken from the A end, `b` from the B end. When the two lengths differ too much to be one fiber, the answer is `422 not_same_fiber`.
- `POST /v1/compare` `{ kind: "wavelengths", a, b }`: either order; the response names `short` and `long`.
- `POST /v1/compare` `{ kind: "baseline", a, b }`: `a` the baseline, `b` today.
- `POST /v1/cable` `{ trace_ids, expected_length_m?, profile? }`: also grades each fiber against the profile.
- The same through MCP: `compare_traces`, `cable_summary`.

Not wired yet: the options (`receive_m`, `loss_change_db`, `refl_change_db`, ...), and feeding a bidirectional result into the fault locator in place of the one-way dissimilar-fiber correction in `refinePick` (measured averages, `lossDb` per event in the A->B frame). A bend result's `likely[0].xM` is on the shorter-wavelength trace.

## Limits

- The multimode rules are named defaults, tested on hand-built traces. The engine simulates 850 / 1300 nm only with the multimode fiber data passed per element and with its single-mode receiver model ([multimode.md](multimode.md)).
- Section attenuation comes from the event table's slopes; a file without slopes gets no section check.
- The vendored engine's event detection does not list some non-reflective steps near 0.9 dB (seed dependent; 0.7 and 1.2 dB are always found). Pass the `.sor` files: the bend check and the bidirectional average then measure at the mapped position, and the baseline comparison finds the step in the samples.
