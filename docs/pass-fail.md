# Span, pass / fail and shot quality

Three pure, deterministic pieces that sit on top of the trace analysis (`analyzeTrace`, with labels applied by `applyLabels`):

| Function | File | What it answers |
|---|---|---|
| `defineSpan(trace, opts)` | `src/span/span.ts` | Which part of the trace is the fiber under test, how long it is, and what it loses end to end |
| `grade(trace, span, profile, wavelengthNm, opts?)` | `src/span/grade.ts` | Does it pass the limits of a profile (TIA-568.3-E, ISO/IEC 14763-3, or the job's own) |
| `shotQuality(trace, sor, opts?)` | `src/quality/quality.ts` | Can this shot be trusted, and if not, how to shoot it again |

Limit profiles, their values and their sources are in `src/span/profiles.ts`. No model computes anything here; every number comes with its worked steps.

Wired as `POST /v1/traces/:id/grade`, `GET /v1/traces/:id/quality` and `GET /v1/profiles` ([api.md](api.md#the-otdr-workbench)), and on MCP as `grade_trace` and `trace_quality`. A person's labels ([labels.md](labels.md)) decide what each event is graded as.

## Why launch and receive cables

An OTDR measures a connector by comparing the backscatter just before it with the backscatter just after it. That needs clean fiber on both sides:

- **The first connector** of the fiber sits right behind the OTDR port. The port's own reflection blinds the receiver for a while (the attenuation dead zone: about 7 m at 30 ns, 22 m at 100 ns, 200 m at 1 us, and several times that when the reflection saturates). Without a launch cable the first connector is inside that blind zone: it cannot be measured, graded, or counted in the span loss.
- **The last connector** of the fiber has nothing after it but the open end. Without a receive (tail) cable there is no backscatter after it, so its loss cannot be measured either.

A launch cable in front and a receive cable behind put backscatter on both sides of both end connectors. That is what makes span loss "connector to connector" and connector grading at both ends possible (Fluke Networks, [OLTS & OTDR: A Complete Testing Strategy](https://www.flukenetworks.com/edocs/olts-otdr-complete-testing-strategy): the launch fiber lets the OTDR characterize the first connector, the tail fiber the last). AS/NZS 14763.3:2017 (the ISO/IEC 14763-3 adoption) asks for launch and tail cords of at least 75 m on multimode and 150 m on single-mode ([VTI Services TB004](https://vti.net.au/node/11528)); how long they must be for a given pulse is a shot-quality check (below).

When a cable is missing, `defineSpan` still defines the span, leaves that connector out of the span loss, and says so in `warnings`; `grade` notes the connector as not graded.

## Defining the span

`defineSpan(trace, { launchEnd?, receiveStart?, receiveCableM?, groupIndex?, sor?, samples? })`

The **span start** (end of the launch cable) comes from, in order:

1. `launchEnd`: an event id (`"sor-2"`) or a display distance in meters. A distance snaps to the nearest event within max(2 pulse widths, 5 m, 2 samples); with no event there, the span starts at that distance (a marker) and a warning says the first connector's loss is not in the event table.
2. The trace's labels: the event labeled `launch`.
3. The analysis: `trace.launch` (a given launch length, the unit's user offset, the fiber start marker, or the first reflective event at 100 m to 2 km).
4. Otherwise the OTDR front panel (no launch cable).

The **span end** (start of the receive cable) comes from `receiveStart` (event id or distance, snapped the same way), else `receiveCableM` (the receive start is that far before the far end), else the event labeled `end`, else the analysis' far end (`trace.endM`). Only an explicit receive start before the far end counts as a receive cable.

Events are then sorted into: the two boundary connectors (`launchEvent`, `receiveEvent`), events inside the span (`events`), and `excluded` with a reason: the front panel, events inside the launch or receive cable, past the far end, ghosts (labeled or flagged), engine-only events a second measurement did not reproduce, and duplicates of a boundary connector.

`lengthM` is display meters (the IOR set on the unit). With `groupIndex` (the fiber's true group index at this wavelength, from the cable spec) the fiber length is

    fiberLengthM = lengthM x IOR on the unit / groupIndex

### Span loss, two ways

Both are always shown, with every intermediate number in `steps`.

**Level method.** Straight lines are least-squares fitted to the backscatter on each side of the span start and the span end (clear of each event's dead zone, up to max(100 m, 30 pulse widths) long) and extrapolated to the event position. OTDR display dB are one-way dB, so a level difference is a loss.

| Fit | Where | Extrapolated to |
|---|---|---|
| A | launch cable, before the span start | span start |
| B | fiber, just after the span start | span start |
| C | fiber, just before the span end | span end |
| D | receive cable, after the span end | span end |

    levelDb          = (launch cable ? A : B) - (receive cable ? D : C)     end to end, with the end connectors that have a cable
    fiberOnlyLevelDb = B - C                                               just after the launch end to just before the receive start
    launch connector = A - B,  receive connector = C - D

`levelUncertaintyDb` is one standard error from the two fits.

**Sum method.** The event losses inside the span, plus each section's length x its attenuation (the OTDR's "attenuation before" the event that ends the section; else the fitted slope of the trace; else the median of the other sections), plus the two end connectors when `levelDb` includes them. `differenceDb = levelDb - sumDb`; a difference over max(0.3 dB, 10 %, 3 standard errors) is warned (an event the table missed, a gainer, a bend spread over distance, or noise).

**Worked example** (the simulated link in `test/span.test.ts` at 1550 nm, 30 ns: 300 m launch, 0.3 dB connector, 4 km, 0.1 dB splice, 3 km, 0.9 dB connector, 2 km, 0.4 dB connector, 300 m receive; fiber 0.19 dB/km):

| Step | Value |
|---|---|
| Span start / end | sor-2 at 300.0 m (engine launch) / sor-5 at 9,300.0 m (given) |
| A, B at 300.0 m | -33.521 dB, -33.820 dB |
| C, D at 9,300.0 m | -36.530 dB, -36.931 dB |
| Launch-end connector (level) | -33.521 - (-33.820) = 0.299 dB |
| Receive-start connector (level) | -36.530 - (-36.931) = 0.401 dB |
| Span loss, fiber only (level) | -33.820 - (-36.530) = 2.710 dB |
| Span loss, end to end (level) | -33.521 - (-36.931) = 3.410 dB |
| Sections | 4.000 x 0.190 + 3.000 x 0.190 + 2.000 x 0.190 = 1.710 dB |
| Span loss, sum | 1.710 + (0.100 + 0.901) + 0.300 + 0.401 = 3.412 dB |
| Truth (simulation) | 0.3 + 0.1 + 0.9 + 0.4 + 9.0 x 0.19 = 3.410 dB |

## Limit profiles

A `Profile` gives, per wavelength, the maximum cable attenuation (dB/km); the maximum loss per event kind (connector, splice, and a mechanical splice only if the standard separates it; optionally a splitter); the maximum reflectance per connector kind (UPC, APC, multimode; optionally for splices); optionally a minimum span ORL, a loss budget rule and minimum launch / receive cord lengths. Every value is a `Limit { value, source, note? }`: `source` is a key of `CITATIONS` (title and URL), `default` (not from a standard; the note says where it comes from), or `job`.

Where the standard's own text could not be read (TIA and ISO standards are sold, not published), the value comes from a vendor or test-lab page that quotes it; both are named. Nothing without a source is presented as a standard.

### TIA-568.3-E (current revision, September 2022)

ANSI/TIA-568.3-E revises 568.3-D and folds in 568.3-D-1 ([TIA announcement](https://tiaonline.org/standardannouncement/tia-issues-updated-optical-fiber-cabling-component-standard-ansi-tia-568-3-e/)). Three profiles differ only in the single-mode cable attenuation:

| Limit | `tia-568.3-e-osp` | `tia-568.3-e-isp` | `tia-568.3-e-indoor-outdoor` | Source |
|---|---|---|---|---|
| Single-mode 1310 / 1550 nm | 0.4 dB/km (OS2) | 1.0 dB/km (OS1a) | 0.5 dB/km | Trend Networks (568.3-E), Corning LAN-1561 (568.3-D) |
| Single-mode 1625 nm | 0.4 dB/km | 1.0 dB/km | 0.5 dB/km | OSP: ITU-T G.652.D cable, 0.4 dB/km from 1310 to 1625 nm. ISP, I/O: **default, not from a standard** (TIA lists 1310 / 1383 / 1550 nm only; the 1310 / 1550 value is applied) |
| Multimode 850 nm (OM3 / OM4 / OM5) | 3.0 dB/km | 3.0 dB/km | 3.0 dB/km | Trend Networks, Corning, Hexatronic (lowered to 3.0 in 568.3-D) |
| Multimode 1300 nm | 1.5 dB/km | 1.5 dB/km | 1.5 dB/km | Trend Networks, Corning |
| Connector (mated pair, standard grade) | 0.75 dB | same | same | Trend Networks, Corning |
| Reference-grade to standard-grade connector | 0.50 dB (MM and SM) | same | same | Trend Networks, Fluke Networks |
| Splice (fusion or mechanical: one limit) | 0.30 dB | same | same | Trend Networks, Corning |
| Reflectance, single-mode connector (UPC) and splice | -35 dB (return loss 35 dB) | same | same | Hexatronic: 568.3-D raised it from 26 to 35 dB |
| Reflectance, multimode connector and splice | -20 dB | same | same | FOA summary of TIA-568-B.3 (20 dB); the 568.3-D change named only single-mode |
| Reflectance, APC connector | -55 dB | same | same | **default, not from a standard**: no 568.3-E APC value could be checked; -55 dB is the 55 dB return loss 568-B.3 gave for single-mode CATV connections (FOA). Set a job value for the APC connectors you install |
| Loss budget | length x attenuation + 0.75 dB per connector + 0.3 dB per splice | same | same | Corning: total = fiber loss + connector loss + splice loss |
| ORL minimum, splitter loss, cord length | none | none | none | not in the sources; add them in a job profile |

Multimode values are for 50 um laser-optimized fiber (OM3 / OM4 / OM5); OM1 is 3.5 dB/km at 850 nm (Corning): use a job profile.

Older revisions differ: Fluke Networks' [OM1 to OS2 page](https://www.flukenetworks.com/knowledge-base/copper-testing/om1-om2-om3-om4-om5-and-os1-os2-fiber) and the FOA 568-B.3 page still show 0.5 dB/km outside plant and 3.5 dB/km at 850 nm; the profiles follow the two sources that name 568.3-D / 568.3-E.

### ISO/IEC 14763-3 / 11801-1

IEC 61300-3-35 is connector end-face inspection, not a loss or reflectance limit, so it is not a grading source. The OTDR acceptance values below are as AS/NZS 14763.3:2017 (the Australian / New Zealand adoption of ISO/IEC 14763-3, with AS/NZS 11801.1 cabling limits) states them, summarized by [VTI Services TB004](https://vti.net.au/node/11528). ISO/IEC 14763-3 is now at edition 3 (2024); check the current text before relying on this for a contract.

| Limit | `iso-iec-14763-3-os2` | `iso-iec-14763-3-os1a` | Source |
|---|---|---|---|
| Single-mode 1310 / 1550 nm | 0.40 dB/km (OS2) | 1.00 dB/km (OS1a) | TB004 |
| Single-mode 1625 nm | 0.4 dB/km (ITU-T G.652.D cable) | 1.0 dB/km, **default, not from a standard** | G.652 / default |
| Multimode 850 nm (OM3 / OM4) | 3.50 dB/km | 3.50 dB/km | TB004 (OM5: 3.00 dB/km, use a job profile) |
| Multimode 1300 nm | 1.50 dB/km | 1.50 dB/km | TB004 |
| Connection (non-reference to non-reference) | 0.75 dB | 0.75 dB | TB004 |
| Reference-grade to non-reference connection | 0.50 dB MM, 0.75 dB SM | same | TB004 |
| Splice | 0.30 dB | 0.30 dB | TB004 |
| Reflectance: SM PC (UPC), SM APC, MM PC | -35 dB, -60 dB, -20 dB | same | TB004 (return loss 35 / 60 / 20 dB) |
| Launch and tail cord minimum | 150 m SM, 75 m MM | same | TB004 |
| Loss budget | length x attenuation + 0.75 dB per connection + 0.3 dB per splice | same | TB004 allowances |

`DEFAULT_PROFILE_ID` is `tia-568.3-e-osp` (outside plant).

### A job's own profile

A job can send a profile object; it is validated with zod (`ProfileInputSchema`, `checkProfile`, `resolveProfile`) and may `extends` a named profile, changing only what it names. A plain number is a limit with source `job`; `{ "value": 0.25, "source": "spec sheet" }` names its own source.

```json
{
  "extends": "tia-568.3-e-osp",
  "name": "PON build, 1x32",
  "attenuationDbPerKm": { "1550": { "value": 0.25, "source": "cable spec sheet" } },
  "eventLossMaxDb": { "connector": 0.5, "splitter": 17.5 },
  "reflectanceMaxDb": { "apc": -60 },
  "orlMinDb": 32,
  "budget": { "splitterDb": 17.5, "marginDb": 1 }
}
```

Errors come back one per problem, with the path: `eventLossMaxDb.connector: a loss limit must be 0 to 40 dB`, `reflectanceMaxDb.upc: a reflectance limit is negative dB, -90 to below 0 (for example -35)`, `attenuationDbPerKm.abc: wavelength keys are nm, e.g. "1550"`, `extends: "tia-9999" is not a named profile (...)`, `reflectanceMaxDb.apc (-40 dB) must be at or below the UPC limit (-50 dB)`, and a missing connector, splice or reflectance limit when nothing is extended. Unknown keys are refused.

## Grading

`grade(trace, span, profile, wavelengthNm, { fiberMode?, connectorKind?, connectorKindByEvent?, referenceGradeCords?, orlDb?, budgetCounts?, minSectionM?, farEndM? })`

Each check is `{ name, value, limit, unit, pass, why }` (plus `eventId`, `xM`, `source`). `pass` is `true`, `false`, or `null` for not graded, and `why` says which in plain words. The fiber passes when at least one check is graded and no graded check fails. When nothing can be graded (the default profile has no limits at 1490 or 1650 nm, so a fiber with no events in the span grades nothing), the result is `notGraded: true` with `pass: false` and the summary `NOT GRADED: ...`, never `PASS: 0 checks`; the fault finding then has no verdict (`grade: null`) unless the fiber ends short, the fiber report shows no PASS / FAIL badge, the cable batch row is `pass: null` with `notGraded: true` (not counted as failing), the `grade_trace` tool says `pass: null, not_graded: true`, and the trace list records no grade. Why `pass: false` there and `pass: null` in a cable row: the grade reply's `pass` has been a boolean since before `notGraded` existed, and a client that does not know the new field must not read a not-graded fiber as a pass, so it is `false` with `notGraded: true` beside it; a cable row's `pass` was already `true`, `false` or `null` (no grade, as for a fiber that could not be graded), so a not-graded row is `null` there. Check `notGraded` (grade reply) or `null` (cable row), not `pass` alone. `reasons` lists the failures (or one line saying it passes) and `notes` lists what was not graded.

**What an event is graded as** (a person's label first, then what the trace measured):

| Label or reading | Graded as | Loss limit |
|---|---|---|
| `patch`, `launch`, and the launch-end / receive-start connectors | connector (reference-grade end connection with `referenceGradeCords`) | connector (or reference-grade) |
| `splice` | splice; a reflective one is a mechanical splice | splice (mechanical splice limit only if the profile separates it) |
| `bend` | bend | the splice limit: over it, the fiber fails as a bend; under it, it passes with a note that a bend is not planned plant |
| `ghost` (or flagged `possible-ghost`) | not graded (the span already leaves it out) | none. The analysis never flags the end of the light `possible-ghost` |
| `splitter` (only by this label, never by the size of the drop) | splitter | the profile's splitter loss; without one, not graded |
| `fault` | fails: a person marked it the fault | its loss is shown against the limit of what it measured as |
| `end` | not graded (the far end) | none |
| no label, reflective | connector | connector |
| no label, the OTDR marks it as not reflecting but writes a reflectance value | at -60 dB or lower a splice; above that the trace decides whether there is a reflection | splice or connector. Where the trace does not show which: over the splice limit and within the connector's it is not graded, over the connector's it fails |
| no label, non-reflective | splice, however large the drop | splice; at 5 dB or more the reason says that it can be a break or another bad place, and to label it if it is a splitter |

A **gain** (negative loss) on a one-way trace is not failed: the fiber after the splice scatters more light (a mode field or backscatter mismatch), and the true loss is the average of shots from both ends (Corning LAN-1561; TB004 averages both directions for component attenuation). The check is `pass: null` with that explanation.

**Reflectance**: connectors (and mechanical splices, and a reflective event marked as the fault) against the limit for the connector kind: `connectorKindByEvent[id]`, else `connectorKind`, else multimode on multimode fiber and UPC on single-mode. A connector with no measurable reflection passes (a good APC reads non-reflective). A saturated reflection cannot be measured: not graded, with a note to clean it and re-shoot with a shorter pulse.

**Attenuation**: each section of the span against the wavelength's limit (the nearest profile wavelength within 15 nm of the same fiber mode, so 1300 nm multimode never takes the 1310 nm single-mode limit), and the span average (section losses / length). Sections shorter than `minSectionM` (default max(500 m, 20 pulse widths), a rule of this service, not a standard: a slope over a short section is noise) are not graded but still count in the average and the budget.

**Loss budget** (when the profile has one):

    budget = span length (km, fiber length when a group index was given) x attenuation limit
           + connectors x connector allowance (reference-grade end connections at their own value)
           + splices x splice allowance (+ splitters x splitter allowance) (+ margin)

The counts come from the events the span grades (the end connectors only when they have a cable, so the counts match what `levelDb` includes), or from `budgetCounts` (the counts from the cable's records). The span loss graded is `levelDb`, else `sumDb`. For the worked example above: 9.000 km x 0.40 + 3 x 0.75 + 1 x 0.30 = 3.60 + 2.25 + 0.30 = 6.15 dB against 3.41 dB measured: pass; the 0.90 dB connector at 7,300 m fails its own 0.75 dB limit, so the fiber fails.

**Continuity**: with a receive cable, the trace must reach it. When the trace ends before the receive start (an end event inside the span, or the far end short of it), `span.continuity` is `{ ok: false, brokenAtM }`, the span loss is not measured past the break, and the `continuity` check fails. Without a receive cable no continuity is claimed.

**ORL** against `orlMinDb` (pass `orlDb`, for example `sor.eventSummary.orlDb`), and **launch / receive cord length** against `launchCordMinM`, when the profile has them.

## Shot quality

`shotQuality(trace, sor | null, { expectedLengthM?, cableGroupIndex?, cableFiberType?, otherWavelengthsNm?, span? })` returns findings `{ code, severity, message, value?, unit?, suggestion, source?, eventIds? }`, worst first. `fail`: the shot cannot answer its question; `warn`: a number on it is not trustworthy; `info`: a better way to shoot next time. Messages are for a field tech and always carry the fix.

Dead zones come from the Backscatter engine's receiver model for the pulse and wavelength (`BSEngine.deadZones`: event dead zone, attenuation dead zone at a -45 dB reflection, and after a saturating one). At 850 / 1300 nm the engine's single-mode model is used (dead zones depend mostly on the pulse).

| Code | Severity | Rule | Source |
|---|---|---|---|
| `pulse-too-wide` | warn | two events closer than the event dead zone of the pulse; the fix names the largest standard pulse whose dead zone is under 0.8 x the spacing | EXFO AN142 (dead zone definitions) |
| `event-in-dead-zone` | warn | an event inside the attenuation dead zone of the reflection before it | EXFO AN142 |
| `merged-events` | info | the OTDR marked an event as several merged ones | the file |
| `launch-too-short` | warn / fail | launch cable shorter than max(VIAVI size for the pulse, front attenuation dead zone + 2 pulse widths); fail when it is inside the dead zone itself | VIAVI launch cable sizes: 10 to 20 m at 3 to 30 ns, 100 to 200 m at 100 to 300 ns, 1 to 2 km at 3 us and up (the low end is used; between 300 ns and 3 us, 100 m and the dead-zone term); AFL: 150 m up to 2 km, 1 km up to 50 km |
| `no-launch-cable` | info | no launch cable found | Fluke (first connector) |
| `receive-too-short` | warn / fail | the same rule for the receive cable, when the span has one | VIAVI |
| `end-not-found` | fail | no end of fiber in the record, or the record ends before the trace comes down to the noise floor (the end of the light is the end of the record, `end-of-record`) | |
| `end-in-noise` | fail | backscatter just before the end under 2 dB above the RMS noise floor, or under 5 dB when the end is short of `expectedLengthM` (the signal ran out, not a break) | 2 dB: default; 5 dB: EXFO AN142 (dynamic range 5 to 8 dB over the loss) |
| `low-snr-at-end` | warn | 2 to 5 dB above the noise at the end | EXFO AN142 |
| `short-averaging` | warn / info | under 10 s up to 2 km, 20 s up to 20 km, 30 s beyond (info when the end is still 5 dB clear of the noise) | Huawei: 20 or 30 s recommended; the tiers are a default. Each doubling of the time lowers the noise about 0.75 dB (display dB, noise falls as the square root of the averages) |
| `range-too-short` | fail / warn | record shorter than the fiber (fail), or under 1.5 times it (warn) | Huawei: 1.5 to 2 times the length; AFL: longer than launch + fiber + tail |
| `ior-mismatch` | warn / info | IOR on the unit vs the cable group index at the wavelength (`cableGroupIndex`, the `group_index` field of `POST /v1/traces/:id/grade`): warn at 0.001 or more, info at 0.0003 or more; the message gives the distance error per km, (1 - IOR / group index) x 1000 m | Huawei: 0.001 is about 0.7 m/km; thresholds are a default |
| `wavelength-fiber-mismatch` | fail | 850 / 1300 nm on single-mode, or 1310 / 1550 / 1625 nm on multimode, per the cable record's fiber type or the file's (SR-4731 fiber type 651 = multimode, 652 to 657 single-mode) | pubOTDR format notes |
| `fiber-type-conflict` | warn | the cable record and the file disagree (many units write G.652 by default) | |
| `saturated-front` | warn | the front reflection saturates (front dead zone grows) | |
| `saturated-events` | warn | a reflection inside the fiber saturates | |
| `ghosts` | warn / info | possible ghosts (info when all are labeled) | |
| `single-wavelength` | info | only one of 1310 and 1550 / 1625 nm (or of 850 and 1300 nm) was shot; bends lose more at the longer wavelength | |

`endSnr(trace, sor)` returns the end signal to noise measurement on its own, for display.

## Sources

- TIA Online, [TIA Issues Updated Optical Fiber Cabling Component Standard, ANSI/TIA-568.3-E](https://tiaonline.org/standardannouncement/tia-issues-updated-optical-fiber-cabling-component-standard-ansi-tia-568-3-e/) (29 Sep 2022)
- Trend Networks, [Fiber Optic Cabling Loss Limits Explained](https://www.trend-networks.com/us/fibre-optic-cabling-how-much-loss-is-ok/) (TIA-568.3-E values)
- Corning, [Recommended Fiber Optic Test Guidelines, LAN-1561-AEN](https://www.corning.com/catalog/coc/documents/misc/LAN-1561-AEN.pdf) (February 2020, TIA-568.3-D values, budget formula, bidirectional averaging)
- Hexatronic Data Center, [Understanding Telecommunications Industry Association (TIA) Standards](https://hexatronicdatacenter.com/en/knowledge/understanding-telecommunications-industry-association-tia-standards) (568.3-D: single-mode return loss 26 to 35 dB; OM3 / OM4 850 nm to 3.0 dB/km)
- The Fiber Optic Association, [EIA/TIA 568 B.3 For Fiber Optics](https://www.thefoa.org/tech/tia568b3.htm) (multimode 20 dB return loss; 55 dB CATV)
- IEEE 802.3, [liaison to TIA TR-42.11, July 2013](https://grouper.ieee.org/groups/802/3/minutes/jul13/outgoing/IEEE_802d3_to_TIA_TR-42d11_0713.pdf) (asks 568-D to harmonize single-mode return loss with ISO/IEC 11801 at 35 dB)
- Fluke Networks, [New Loss Budget Values for Reference Grade Connectors in ANSI/TIA-568.3-E](https://www.flukenetworks.com/knowledge-base/certifiber-pro/new-loss-budget-values-reference-grade-connectors-ansitia-5683-d)
- VTI Services, [TB004 OTDR Measurement of Installed Optical Fibre Cabling Permanent Links and Links](https://vti.net.au/node/11528) (30 Sep 2019, AS/NZS 14763.3:2017)
- ITU-T, [G.652 (11/2009) Table 4, G.652.D attributes (copy)](https://www.unicorsa.com.ar/archivos/datasheet/ITU-T-G652D.pdf); current revision [G.652 (08/2024)](https://www.itu.int/epublications/publication/itu-t-g-652-2024-08-characteristics-of-a-single-mode-optical-fibre-and-cable)
- VIAVI Solutions, [OTDR recommended launch cable sizes](https://www.viavisolutions.com/en-us/support/knowledge-base/faq/otdr-recommended-launch-cable-sizes)
- AFL, [OTDR FAQs: General Questions](https://www.aflglobal.com/en/resources/product-related-materials/frequently-asked-questions/faq-test-and-inspection/otdr-general-questions)
- Huawei, [Using the OTDR to Locate Abnormal Attenuation Points on the Optical Line](https://info.support.huawei.com/network/ptmngsys/Web/tsrev_access/en/content/access/15_odn_fault_location/coper_6018.html)
- EXFO, [Selecting the Right OTDR, Application Note 142](https://www.exfo.com/contentassets/7529986731fd4ce69ef4852cdc4855a2/exfo_anote142_otdr-selection_en.pdf)
- pubOTDR wiki, [The OTDR Data Format](https://github.com/sid5432/pubOTDR/wiki/The-OTDR-(Optical-Time-Domain-Reflectometer)-Data-Format) (SR-4731 fiber type codes)
- Fluke Networks, [OLTS & OTDR: A Complete Testing Strategy](https://www.flukenetworks.com/edocs/olts-otdr-complete-testing-strategy)

## When a fiber is NOT GRADED

A grade is only as good as what the shot shows. Where a reading cannot be trusted it neither passes nor fails the fiber: the fiber is `NOT GRADED` (`notGraded: true`, `pass: false`) and `summary` and `reasons` say why. A check that fails on a reading that can be trusted still makes a FAIL, and so does a break against the expected length.

| What the shot shows | What to do |
|---|---|
| The end of the fiber is not shown, and no expected length was given | Enter the expected length, or shoot with a longer range (1.5 to 2 times the fiber length, with a pulse of 5 us or more at least 2 times) |
| No end was found, and the last listed event is over a limit or has no loss reading, with no light shown past it | Shoot with a longer range (1.5 to 2 times the fiber length, with a pulse of 5 us or more at least 2 times) and enter the expected length. Label the event as the end only when the length is entered: without it, a real bad loss there would pass. If it is a splitter, label it as one |
| No end was found, and the last reflection would be over the connector's limit, but it can be the open end of the fiber | Enter the expected length, and shoot with a longer range |
| An expected length was given, and the trace shows neither that the fiber reaches it nor a break | Do what the answer names: a longer range, a shorter pulse, or a shot from the far end |
| The OTDR's own list has an event over a limit past the place the fiber is taken to end | Look at that event on the plot; shoot again or enter the expected length |
| A loss is over its limit by less than twice its own noise | More averaging or a longer pulse |
| The samples show a drop over the splice limit that no listed event explains | Look at the named place and add the event by hand |
| The samples show a reflection over the connector's reflectance limit that no listed event stands for | Look at the named place and add the event by hand; the fiber is then graded with it |
| No expected length was given, and the OTDR marks the end further on than this trace shows light (by more than 2 % of the length past the launch cable, 50 m and 4 pulse widths) | Enter the expected length |
| No expected length was given, and a reflection that is no echo stands past the place taken for the end | Enter the expected length. Add an event at the real end and label it as the end only with the length entered |
| A connector inside the span has no loss reading, or a loss of 0 dB flagged `close-events` (two events too close together to measure) | A shorter pulse, or shoot from the other end |
| The OTDR set its end mark on an event, the fiber goes on past it, and no loss was read there. Units put that mark on any drop over their end threshold. This says nothing about the event itself: it can be good or bad. A splitter labeled as one is not meant | Put cursor A on the event and choose "Add event at A": the service reads its loss there and grades it. If no loss can be read there, or the event is within about 6 pulse widths of the end of the fiber, shoot from the other end with a launch cable: that close the reading can fail a good event. Do not label the mark as the end to get a grade: a bad event just before the end would then pass |
| The loss of the fiber, or the attenuation of a section, reads below zero | A shorter pulse, or shoot from the other end: a strong reflection probably covers the end |
| What is over a limit lies where the trace can be the receiver recovering from a strong reflection | A longer range. Label the reflection as the end only with the expected length entered |
| The attenuation is over the limit only when the first stretch behind the OTDR port or a reflection is counted: that can be the instrument recovering, or a real loss there. (Where the service has no attenuation from the OTDR's list for a section, it reads the slope twice, from past the short and from past the long dead zone. Over the limit both times is a FAIL. Over it only from the near start is not graded, also when too little fiber is left past the long one.) | A shorter pulse, also from the far end |

**No launch cable used, and the answer names one? Label first, then enter the length.** Label the connector it took for the end of a launch cable as `Connector / patch`, but not if it is the fiber's own end, and only then enter the expected length. Otherwise the length is counted from that connector, and a healthy fiber can read as a break. Of 185 healthy simulated fibers where a launch cable was assumed, 147 FAIL with the true length alone and none passes; without a length 8 FAIL and 134 pass. 2.4.0 does the same (168 FAIL with the true length).

**Label an event as the end only with the expected length entered.** Without a length, a bad loss that is taken for the end can pass: 32 of 32 simulated fibers with a real bad loss there did. With the length entered, all 32 still failed, because their fiber went on far past the loss. **Right before the end the length does not help:** a bad loss there lies within the allowed difference to the length. Of 1,519 simulated fibers with a listed bad loss 0.2 to 1.5 pulse widths before the end, 874 pass with this label and the right length (600 without the label). Write down the loss the OTDR lists there. Measure the fiber with a light source and a power meter. Label the place as the end, enter the length, and compare the measured loss with the span loss shown now. If the meter shows more, by half the listed loss or more, the loss is real: take the label off, the fiber is bad. When the OTDR lists less than 3 dB there, the connectors at the two ends can add up to as much: a good fiber can then look bad. Shoot it from the other end too; that helps, but a PASS from there proves nothing on its own. This rule was tested on simulated fibers only. If no span loss is shown with the label, there is nothing to compare with: take the label off.

**A loss below zero.** A fiber without an amplifier cannot gain light, but a one-way trace steps up where the next fiber scatters more (a gainer). So a reading below zero counts as no measurement only when it is below zero by more than twice its noise after adding back the larger of two figures: the gainers in the event list (the joint to the launch cable included), or 0.65 dB. The 0.65 dB is half the largest backscatter difference between the single-mode fiber types in this repository's simulator (`FIBER_TYPES` in `vendor/engine.cjs`: legacy fiber against G.655, 1.2 to 1.3 dB at 1310, 1550, 1625 and 1650 nm); an OTDR shows half of the difference ([multi-trace.md](multi-trace.md) has the source). It is one figure for the whole fiber, however many joints it has, because the steps add up to the step from the first fiber to the last. For the slope of one section it is turned into dB/km for a step in the middle of the section. Multimode has no such figure in the table, so there a reading below zero is graded as before.

## Known limits

**A bad fiber can still read PASS in the cases below.** They were seen on simulated shots, one of them on public sample files; the counts of the simulated shots come from sets made to provoke them and do not say how often it happens in the field. In many of the counts on this page, where the program assumed a launch cable, the length was entered as the fiber after it, as if that cable was really there. Without a launch cable and with the whole length entered, more healthy fibers fail: see the first connector taken for the end of a launch cable, below. A count that says "true length" was made with the whole length from the OTDR.

- **A bad connector or splice shortly before the end of the fiber** (up to 50 m or 20 pulse widths before it). The fiber behind it is too short to read its loss, the strong reflection of the end covers it, or the OTDR's end mark on it is taken for the end. In simulated shots 138 of 830 still read PASS (2.4.0: 384). This also happens when the OTDR's own list has the loss: within one pulse width of the end the event is left out of the grade without a note, and the answer can say that there is no clear fault (144 of 144 simulated shots; 2.4.0 does the same). Closest to the end it is worst. In a set made to be hard, 2,989 fibers with one bad loss of 0.5 to 16 dB, 0.2 to 1.5 pulse widths before the end, this many read PASS:

  | What was entered | fibers | PASS in 2.4.0 | PASS in 2.4.1 | of these new in 2.4.1 |
  |---|---|---|---|---|
  | no length | 2,989 | 2,316 | 1,596 | 120 |
  | the true length from the OTDR | 2,989 | 848 | 759 | 243 |
  | the launch cable and the fiber's own length (the fibers shot with one) | 1,520 | 814 | 798 | 194 |

  The PASS does not name the loss, also where the OTDR lists it (757 of 1,519 listed losses pass without a length, 252 with the true length). **So a PASS does not prove the last 1.5 pulse widths before the end, whatever was entered** (1.5 pulse widths are about 15 m at 100 ns, 150 m at 1 us, 3 km at 20 us). The way out is a light source and a power meter, at the wavelength of the shot: when the measured loss is clearly more than the total loss BackScatteR shows, or more than the length of the fiber and its connections explain, a loss is hidden. What else to do: read the OTDR's own event list for the last meters before the end, and shoot from the other end with a launch cable, and with a shorter pulse. Both help to find the place, but a PASS there proves nothing on its own: from that end the place lies right behind the launch cable's connector, or without one right behind the OTDR's port. In a simulated set (30 ns to 3 us, the fault 0.3 to 20 pulse widths from the far end), 31 of 74 bad connectors passed from the near end and still 21 from the far end with a launch cable. A bad connector or a large loss 6 pulse widths or more from both ends of the fiber was nearly always found, from either end (350 of 357 shots failed, 4 were NOT GRADED, 3 passed). That does not hold for a break. To be sure, measure the total loss with a light source and a power meter (it does not show a connector's reflection: use the shorter pulse for that). If the answer says that the light ends some meters short of a length you know is right, look at that place: it can be a bad connector or splice and not the end of the fiber.
  - **A large loss without a reflection (a splice or a bend, 4 to 16 dB) close to the end can be taken for the end itself.** The answer then says that the fiber reaches its length, also when the length is entered and right, because the place lies within the allowed difference. In a simulated set made to be hard, with the true length entered, 44 of 164 such fibers read PASS with the loss less than 3 pulse widths before the end (2.4.0: 40), and 67 of 1,134 over all distances (2.4.0: 80). It helps when the OTDR lists the loss, but does not prevent it: 10 of 111 listed, 34 of 53 not listed. Most were at low or medium confidence, 2 of the 67 at high. 25 of the 67 did not read PASS in 2.4.0: 19 were NOT GRADED, 5 failed there for a wrong reason, and one, a loss of 14.8 dB, failed for the loss itself. Without a length it was 147 of 1,134 (2.4.0: 511). **The total loss BackScatteR shows does not help here:** it ends at the bad place and leaves the loss out (1.5 dB shown where the fiber had 5.6 dB). What to do: measure the total loss with a light source and a power meter. A shot from the far end with a launch cable helps to find the place, but a PASS there proves nothing on its own: of 181 simulated losses of 4 to 12 dB close to the far end, 67 passed from the near end, 50 from the far end without a launch cable and 26 with one (2.4.0: 28). A shorter pulse alone is not enough either.
- **A bad connector at the start of the receive cable, or at the end of the launch cable, that the OTDR lists with only a small loss.** The service goes by the small loss in the list, and the fiber can read PASS, mostly when the cable is too short for the pulse, the trace is noisy there, or the record stops inside the receive cable. In 838 simulated shots made to be hard, with 3.5 to 10 dB lost at the start of the receive cable and 0.2 dB in the OTDR's list, 438 read PASS with the start of the cable given, on the page or through the API (2.4.0: 611). Entering the length of the fiber too did not change one of these PASSes. The end of the launch cable has the same gap. To be fixed in 2.5.0. **What to do: measure the total loss with a light source and a power meter.** No other entry makes a PASS safe there, and neither does a graded length that is right.
  - **Through the API the receive cable can also be given by its length (`receive_cable_m`), and the bad connector can then be left out of the grade altogether.** `POST /v1/traces/:id/grade` and the fiber's PDF and CSV take it; the page, the MCP server and the command line do not. The length is counted back from the place taken for the end of the light. When that place is the bad connector itself, the graded stretch ends one cable length too early, inside the fiber: with 10 dB lost at 5,000 m and a receive cable of 500 m, the fiber was graded only up to 4,500 m and read PASS. In the set above the service refused the length with an error in 256 of the 838 shots. Of the other 582, 430 read PASS, 41 of them with a stretch that ends too early (2.4.0: 513 of 670, 130 of them). The same 582 shots got the same verdicts with the start of the cable given, so the start is no way out. What to do: the light source and the power meter here too. A graded length (`span.lengthM`) about one receive cable shorter than your fiber, or the note `has no event, so the last connector is not graded`, shows that the connector was left out.
  - **With a very short receive cable, entering it can turn NOT GRADED into PASS on a bad connector.** The connector and the end of the cable merge on the trace. In simulated shots without an event table (30 to 300 ns, 1.2 to 5 dB lost at the connector), with a receive cable of 15 m 24 of 36 read PASS when the cable was not entered and 31 of 36 when it was; with 150 m or more none of 108 either way. A PASS with the cable entered carries a note that the connector's loss was not measured or could not be read: take that note as not graded. 2.4.1 does the same. What to do: measure the total loss with a light source and a power meter, also with a longer cable. A receive cable of 150 m or more, longer for a pulse over 300 ns, lets the trace show the connector, but it does not make a PASS safe: when the OTDR lists the connector with a small loss, long cables pass too (above).
- **The label `far end of the fiber` on a bad connector in front of a receive cable.** The label takes the loss of that connector, and everything behind it, out of the grade, and the fiber reads PASS without a word about it. In simulated shots with 3 dB lost at that connector, 72 of 72 grades were PASS with the label, 54 of them FAIL before it, also with the receive cable entered. 2.4.1 was not tested. To be fixed in 2.5.0. What to do: set this label only if no receive cable was used and nothing is seen behind that place. With a receive cable, take the label off and enter the start of the cable instead. Never set it to turn a FAIL into a PASS: whether the loss there is real, a light source and a power meter show.
- **A `.sor` file exported from BackScatteR.** Grade the original file, never the exported one. The export writes the events and the end that BackScatteR found itself into the file as if the OTDR had listed them. Loaded again, the exported file can get another answer: in 53 of 146 public sample files the verdict, the end or what is said about reaching the far end changed, and one went from NOT GRADED to PASS. The trace itself stays the same. 2.4.1 does the same. To be fixed in 2.5.0. If you graded an exported file before, grade the original again.
- **The cable list on the page shows the open fiber's own verdict, not the cable's.** A fiber that ends short of the others can say "Pass, length not checked" there, although its row says "ends short", and it is then missing under "Why fibers fail". A "Cannot tell" of the cable can be replaced in the same way. The cable CSV and PDF are right: they say FAIL for a fiber that ends short. 2.4.0 and 2.4.1 do the same. To be fixed in 2.5.0. What to do: read the cable PDF or CSV, or open another fiber of the cable: the row then shows the cable's verdict again.
- **A bad connector 1 to 4 pulse widths after a splice that is in the event list.** The two are too close together to be read apart. In simulated shots 84 of 346 still read PASS (2.4.0: 152). What to do: use a shorter pulse, and look at the plot just after every listed splice.
- **No expected length was given, and a bad connector or a large loss is taken for the end of the fiber, also when the OTDR lists that loss.** The fiber is then graded only up to it. In simulated shots a bad connector still read PASS in 16 of 576 and none with the length; a loss of 5 to 9 dB as the last event in the list in 15 of 35, and none with the length. A fiber that broke clean passes too: it looks like a shorter fiber (24 of 24 simulated). A receive cable alone does not change that when you pick its start from the event list or give only its own length (24 of 24 each); given as a distance its start does check the length, but a break less than about two pulse widths before it still passes. 2.4.0 does the same. What to do: always enter the expected length of the fiber, without the cables, also with a receive cable. The service then sees that the fiber should go on: of 200 whole simulated fibers all passed, and of 200 broken at 30 to 90 % of their length none did.
- **Damage in the first stretch behind the OTDR port, shot without a launch cable.** The trace is still falling from the port's own reflection there, so the span loss is read from past it. The stretch is about 25 m at 10 ns, 35 m at 30 ns, 70 m at 100 ns, 170 m at 300 ns, 480 m at 1,000 ns and 1,300 m at 3,000 ns (1310 nm; up to 6 % longer at 1550 nm). A short fiber is often caught by its attenuation, a longer one is not: in simulated shots, 1.5 dB lost 40 m behind the port read PASS on 3,000 m of fiber at 100 ns in 6 of 6. 2.4.0 has the same limit. What to do: shoot again with a much shorter pulse. At 10 ns the same damage failed the fiber in 36 of 36 shots. A launch cable helps with a large loss (1.5 dB was found in every shot), but at 100 and 1,000 ns 0.5 dB just behind its connector still passed. From the far end, use a short pulse too: at 1,000 ns the damage could stay unseen there as well.
- Without a launch cable, a first connector 100 m to 2 km from the OTDR is taken for the end of one. What lies before it is not graded: without an expected length such a fiber can PASS with a loss there, and a long one also with its length entered. Label that connector as `Connector / patch`, but not when it is the fiber's own end: the label then grades the end as a connector and can FAIL it (12 of 34 simulated). Without the label, a healthy fiber with its true length entered can also read as a break, at low confidence, because its length is counted from that connector. Of 1,943 healthy simulated fibers without a launch cable, one was assumed in 699. With the true length entered, 293 of the 699 read as a break, in 2.4.0 too; 316 FAIL (2.4.0: 321; 60 of the 316 are new, 65 of the 321 are gone) and 3 PASS (2.4.0: 79). With the label none read as a break, 409 PASS and 34 FAIL. In our largest set, a launch cable was assumed in 1,784 of 9,435 healthy fibers; with the true length 1,303 of the 1,784 FAIL (2.4.0: 1,475), 1,278 of them as a break, all of these at low confidence. **On a broken fiber the answer can then name a wrong place for the break:** 581 of 7,518 simulated broken fibers with an assumed launch cable, when their true length was entered (2.4.0: 1,293), against 13 with the length entered as the fiber after the assumed cable (2.4.0: 72). All 581 FAIL, 580 of them at low confidence. The place was too far out in 575, by 127 m in the middle case and up to 1,496 m, and too near in 6. In 466 it was the OTDR's own end mark, set past the break. **Before you dig, label that connector first. If the answer then cannot tell, do not dig: shoot from the far end.** The label takes the wrong place away, but it does not find the break: of 50 such fibers, 49 then read cannot tell, one still named a wrong place (43 m off), and none named the right one.
- **A break on an instrument that recovers slowly from a reflection.** After the reflection of a break the trace can fall slowly instead of dropping to the noise, which looks like more fiber, so the answer can say that the fiber reaches its expected length, and the grade can be PASS. In 2.4.0 some of these shots read cannot tell. Seen mostly at 850 nm, rarely at other wavelengths, with and without a launch cable; the wrong "reaches" came at any confidence, so medium and high are no all-clear for it. The wrong PASS has come at low and at medium so far. In 14,454 simulated broken fibers built to provoke this, the answer said "reaches" for 31 and PASS for 1 (2.4.0: 2,543 and 235). It also happens, rarely, at a break without a reflection: in 1,444 such simulated breaks with a slow receiver the answer said `reaches` for 4, all graded FAIL for a large loss at the break (2.4.0: 383, and 119 PASS). Go by the FAIL then and look at that place. What to do: if the trace falls slowly near the end, after a reflection, even a weak one, or after a drop, instead of dropping to the noise, shoot from both ends: a FAIL or NOT GRADED from either end counts, and a PASS from the other end does not cancel it. Do it whatever the confidence and even with a PASS. Of 80 simulated breaks close to the far end none passed from there, but of 37 close to the near end 22 did. Treat "reaches" at low confidence as not proven in any case.
- **A break just past the allowed difference to the expected length, when the real pulse is longer than the file says or the receiver is slow.** The light of the break then seems to reach a little further than it does. Seen with pulses of 1 us and longer: in a simulated set built for it, 6 of 2,274 broken fibers read PASS, 5 at low confidence and 1 at medium (2.4.0: 17). What to do: with such a pulse, compare the distance of the end with your records, and shoot with a shorter pulse or from both ends (a FAIL or NOT GRADED from either end counts) before you rely on a PASS there, whatever the confidence.
- **A loss that the OTDR lists as 0.000.** The service believes the list, so a real step there can pass. 2.4.0 does the same. What to do: look at the plot where the list says 0.000.
- **A connector with too strong a reflection and almost no loss (0.15 dB or less), at about twice the distance of an earlier connector.** It is taken for a ghost, an echo of that connector, and is not graded. 2.4.0 does the same. What to do: if an event says `may be a ghost`, check that place from the far end. If it says so there too, inspect the connector: labeling it as a connector does not bring it back into the grade.

Other limits:

- **A good connector that shows no reflection, as an angled one (APC) often does, can FAIL** when it loses more than 0.30 and up to 0.75 dB: on the trace it looks the same as a splice, so it is held to the splice limit. What to do: if you know that it is a connector, label it `Connector / patch`. Do not label a splice so: a bad one would pass.
- **A file whose scale is not known** (a warning says so): do not use the cursors or the distances on the plot, and ignore the advice to shoot with a longer range. The cursors still give distances there without a warning, and the shot quality beside the answer and the grade still says that the fiber runs past the range. The answer, the grade and the cable list are right: NOT GRADED. To be fixed in 2.5.0.
- **Reading some files takes longer than in 2.4.0.** Very noisy files, and files with about 1,000 reflective events, take three to four times as long since 2.4.1: up to about 1.1 seconds for one file on our test machine. To be fixed in 2.5.0.
- A healthy fiber can FAIL on attenuation or span loss when the record ends while the instrument is still recovering from the reflection at the end of the fiber: the slow fall of the trace there can look exactly like bad fiber. Seen mostly at 850 nm; some of these shots read PASS in 2.4.0. The trace alone cannot tell the two apart: in simulated shots, damaged fiber right behind the last connector fell just as such a tail does, so the service keeps the FAIL. How to tell: the answer says that the record ends past the length you know, before the trace reaches the noise floor. Then measure the fiber itself with the cursors, from just after the last clear reflection before the end to just before the length you know, and compare that dB/km with the limit. A longer range is no sure way out: with a record 4 km longer, 35 of 83 such simulated shots still failed (length entered as the fiber after an assumed launch cable). In 8 of 9 such shots the cursors read the true value, well under the limit; in the ninth a connector lay between them, and the tool refused.
- When the OTDR lists the end of the fiber as a loss, without marking it as the end, and the record stops soon after it, a healthy fiber can FAIL: the end is graded as a splice (7 of 49 simulated shots, with or without the length, all at low confidence; 3 of them passed in 2.4.0 when no length was given). With other records of this kind a PASS becomes NOT GRADED (31 of 69 without a length, 19 of 57 with it). What to do: set the range to 1.5 to 2 times the fiber length (with a pulse of 5 us or more at least 2 times), and enter the length (none of 32 simulated healthy fibers failed at twice the length). Do not label the event as the end just to get a PASS: without an expected length, 32 of 32 fibers with a real bad loss there then passed too; with it, all 32 still failed, but a bad loss right before the end can pass with the label also when the length is entered.
- A healthy fiber can also FAIL when its own weak end looks like a drop with more fiber behind it, because the instrument recovers slowly: the end is graded as a splice, in 17 healthy fibers of our simulated sets, one of them at high confidence with the answer `reaches`. 2.4.0 fails 16 of the 17 too. Not the last one: a non-reflective end at 20 us, a splice loss of 20.3 dB now, was not graded there. If the answer says the fiber reaches its length and the FAIL is a splice loss right at the end of the fiber, shoot from the far end with a launch cable before you repair anything: the loss can also be real.
- **A healthy fiber can FAIL with a large connector loss just before a very short receive cable, when the file has no event list.** The drop at the end of the cable is then read as the loss of the good connector in front of it. In simulated shots with a receive cable of 15 m at 30 ns, 34 of 35 healthy fibers failed this way, with 9.8 to 27.5 dB read at the connector; with an event list in the file none did. 2.4.1 does the same. To be fixed in 2.5.0. What to do before anyone opens the connector: shoot again with a longer receive cable (150 m or more, longer for a pulse over 300 ns), and measure the total loss with a light source and a power meter.
- **A healthy fiber can FAIL on a splice that is not there when the receive cable is shorter than about two pulse widths**, mostly when it is about half of one: for example 15 m at 300 ns, or 150 m at 3 us. BackScatteR's own search for events then finds a splice of 0.55 dB or more, 26 to 29 pulse widths before the last connector. In simulated healthy fibers with a receive cable of 0.3 to 0.7 pulse widths, 7 of 80 failed this way when the file had no event list, and 20 of 80 when BackScatteR had written the list; with 0.7 to 2 pulse widths 0 and 3 of 93, and with a shorter cable, a longer one or none 0 of 907. 2.4.1 does the same. To be fixed in 2.5.0. What to do before anyone opens a splice: shoot again with a longer receive cable, or from the other end.
- With a long pulse and a slow receiver, the analysis can misread a weak reflection as a large loss, and a healthy fiber can then FAIL, even at high confidence: at 20 us a good connector of 0.2 dB read as 5.29 dB (1 of 726 whole fibers in a simulated set made to be hard; 2.4.0 took that reading for a splitter and passed the fiber). What to do: if BackScatteR lists a big loss that the OTDR's own list does not have, shoot with a shorter pulse before you repair anything.
- When the OTDR set no end mark, a strong second echo behind the open end can be taken for the end, so a broken fiber can say `reaches`. In 171 simulated files with such an echo, 12 broken fibers did, the same 12 in 2.4.0. All 12 FAIL, but for the strong reflection, not for the break; none read PASS. What to do: when the answer puts the end well past the length in your records, or the grade fails a strong reflection before that end, do not take `reaches` for proof, and shoot from the far end.
- A file whose sample spacing is about as wide as the pulse, or wider (10 ns at 1 m, 5 ns at 0.5 m) can be refused after 10 s with `analysis_timeout`: the search for reflections past the end does not get past an echo in the noise there. It takes an open end with an echo that stands clearly out of the noise, and no end mark from the OTDR: 12 of 54 simulated files of that kind were refused, the same in 2.4.0. What to do: shoot with a longer pulse (20 ns at 1 m: 0 of 18 refused) or a finer spacing; at two samples or more per pulse it cannot happen.
- **Not every distance says where it counts from.** 2.4.0 does the same. Where a text gives a distance without a word, it is the OTDR's reading, launch cable included: for example `splice loss at 13,937 ft` in a verdict, beside distances that say `past the end of the launch cable`. In the cable summary it is the other way round for a fiber's length and for the place of likely cable damage: they count from the start of the fiber, launch cable not included. When no launch cable is entered, labeled or detected, they count from the OTDR port, or from the zero point set on the OTDR (a user offset), and a launch cable beyond it is included. With a zero point set on the OTDR, the page still says `from the OTDR port`, but the distances count from the zero point set on the OTDR; launch cable beyond that point is still included. So take off only what lies beyond it: nothing when the zero point is the end of the launch cable, the whole launch cable when it is only the end of a short cord in front of it. What to do when you are not sure which one a distance is: open the single fiber. With a launch cable its answer gives the fault both ways, each with its name.
- **Do not enter a launch length for a file whose OTDR already counts from the end of the launch cable.** It is then taken off twice, without a warning, and 2.4.0 does the same: a whole fiber of 5,000 m behind a launch cable of 1,000 m read as a break at 4,000 m, FAIL, and a real fault is placed too near by the length of the launch cable. Without an expected length, a real loss in the first part of the fiber, as long as the length entered, is left out, and the fiber can read PASS. What to do: leave out `launch_m` in the API and `--launch` on the command line (the page has no field for it). The launch note then says that the OTDR was set with a user offset. Check that the offset it gives is the length of your launch cable. If it is shorter, the launch length is still needed: enter the distance, in meters, that the OTDR itself shows at the end of the launch cable. On the page, label that event as `Launch cable end` instead. The same goes for the launch end given as a distance when you grade (`Launch end`, `At a distance` on the page; `launch_end` in the API): it counts from the zero point set on the OTDR. Whoever enters the full length of the launch cable there, although the OTDR has already taken it off, leaves out as much of the fiber, and a loss in it can read PASS, also with the expected length entered. If the OTDR shows 0 at the end of the launch cable, leave the field empty. Otherwise label that event as `Launch cable end`.
- The cable table can say `reaches the end` where the single answer says `seems to reach`: open the fiber before you rely on it.
- **The cable summary compares the fibers with each other, not with the length you entered for each one.** 2.4.0 does the same. The page has no field for one length for the whole cable; `POST /v1/cable` and the MCP tool `cable_summary` take it as `expected_length_m`, and `POST /v1/cable` then keeps it for every fiber, in place of the length entered for each.
  - A whole fiber that is shorter than the others in the summary reads FAIL and `ends short`, and can be named as part of a cable cut, though its own length is entered and right. What to do: summarize fibers of different lengths apart.
  - A good cable shot without a launch cable can be named as cut (`a likely cable cut there`), without any condition. The first connector is taken for the end of a launch cable, and whole fibers then seem to end short: beside a longer fiber, or when one length is given for the whole cable. 2.4.0 does the same. What to do before you dig: check the entered lengths, and if no launch cable was used, label that connector as `Connector / patch` on every fiber. Beside a longer fiber the labels alone do not help: summarize fibers of different lengths apart.
  - When all fibers are cut at the same place, each one FAILs against its own length, but its row says `reaches the end` and no cut is named (`No place where several fibers end or lose light together`). What to do: go by the FAIL of each fiber and the length in its row, or give one length for the whole cable (above): the cut is then named.
- **With a pulse of 5 us or more and a range that is too short, a whole fiber can lose its PASS.** The record then holds no noise, and the analysis can set a false end a few pulse widths after the port. 2.4.0 does the same. With a receive cable given, by its start or by its length, the fiber can FAIL, also with the expected length beside it: 143 of 500 simulated whole fibers did with a range of 1.2 to 1.6 times the whole length, and none of 400 from 1.7 times on. Without a receive cable 320 of 600 were NOT GRADED and 2 failed at 1.2 to 1.6 times, and all 200 passed at 2 times. What to do: with a long pulse set the range to at least twice the whole length, launch and receive cable included.
  - **Such a FAIL can call a whole fiber broken far before its end: do not dig on this result alone.** Seen at 10 us with the start of the receive cable given: 7 of 102 simulated whole fibers, for example at 2.2 km on a fiber of 15.3 km. In all 7 the range was only 1.01 or 1.2 times the length. 2.4.1 does the same. To be fixed in 2.5.0. What to do before you dig: set the range to at least twice the whole length, and shoot again with a shorter pulse and from the other end.
- The span loss can be measured past the end of the fiber, into the noise, and a whole fiber then FAILs on it: 1 of 667 simulated whole fibers, with 29.27 dB over 20.330 km where the fiber and its cables end at 11.15 km. 2.4.1 does the same. To be fixed in 2.5.0. What to do: compare the length of the span beside the result with the length of your fiber. If the span is clearly longer, do not go by its loss: measure it with a light source and a power meter.
- A good short fiber can be NOT GRADED on attenuation, and can still FAIL on span loss, mostly when shot without a launch cable: about 500 to 1,000 m at 100 ns, or 2 to 3 km at 1,000 ns. The fall of the trace right behind the OTDR port, or behind a reflection, can be counted as loss of the fiber. In simulated shots a launch cable avoided it when the OTDR's event list gives the attenuation of each section. A listed attenuation under the limit does not rule out damage in the first meters: confirm with a shorter pulse, and from the far end. Fibers of 200 to 300 m can also fail on span loss by 0.01 dB, because their budget is only about 0.1 dB.
- BackScatteR is not meant for grading shots through a splitter. What it says past one is not proven, a PASS there included. Test each leg on its own. A splitter you label is not held to the splice limit, but its loss still counts in the span loss, and the standard limits have no allowance for it: without a [job profile](#a-jobs-own-profile) that gives the splitter's loss (`eventLossMaxDb.splitter` and `budget.splitterDb`), a good fiber can still FAIL there. `POST /v1/traces/:id/grade` takes a job profile; the page and the MCP server do not.
- Multimode: a loss of the fiber that reads below zero is not recognized as no measurement, so it can pass.
- One-way traces: splice losses between dissimilar fibers read high or low (a gainer); grade those from the bidirectional average (the multi-trace module).
- A record that ends before the trace comes down to the noise floor (the OTDR's range set shorter than the fiber) is recognized from its samples and reads cannot tell and `NOT GRADED`, or FAIL when another check fails ([api.md](api.md) has the rule). The recognition has limits:
  - A long pulse whose trace has already faded into noise by the end of its record is not a lit record, and it can still read as a break where it fades, though the fiber goes on. In simulated 10 us shots at 1310 nm of 120 and 160 km fibers with the range set to 100 to 140 km, 7 of 30 read as a break, all at low confidence; the other 23 read cannot tell.

  When an expected length longer than the record is given, shot quality says `range-too-short` (fail): trust that over the verdict, and shoot again with the range at 1.5 to 2 times the fiber length, with a pulse of 5 us or more at least 2 times.
- The TIA and ISO values come from vendor and test-lab summaries of the standards, not the standards' own text; the APC reflectance under TIA and the 1625 nm inside-plant attenuation are defaults.
- The SNR thresholds (2 dB fail), the averaging tiers, the IOR thresholds and the shortest graded section are rules of this service, marked `default` in the findings and checks.
- Multimode is graded with the same code and tested with synthetic traces (`test/span.test.ts`). The engine simulates 850 / 1300 nm only with the multimode fiber data passed per element, and with single-mode dead zones and dynamic range ([multimode.md](multimode.md)).
