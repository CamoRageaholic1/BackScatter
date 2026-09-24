# Multimode (850 / 1300 nm) support

OTDRs shoot multimode fiber (OM1 62.5/125, OM2 to OM5 50/125) at 850 and 1300 nm and singlemode fiber at 1310, 1550, 1625 and 1650 nm (VIAVI (JDSU) *Reference Guide to Fiber Optic Testing* vol. 1, section 3.4.5). The service was singlemode only: the vendored engine's fiber tables stop at 1310 nm, and every lookup below 1310 nm was a linear extrapolation of singlemode values. This page lists every place that mattered, the multimode values now used and where each comes from, and what is and is not modeled.

Code: `src/plant/fiber.ts` (tables, `wavelengthClass`, `fiberClassOf`, `pickGroupIndex`, `wavelengthFiberMismatch`, `engineFiberParams`), `src/plant/model.ts`, `src/plant/schema.ts`, `src/locate/locate.ts`, `src/trace/analyze.ts`, and a four-hunk engine patch (`docs/BUILD.md`). Tests: `test/multimode.test.ts`.

## Rules

- **Wavelength class**: under 1000 nm (the 850 nm window) and 1295 to 1305 nm are multimode; 1305 nm and up are singlemode. 1300 nm is the multimode second window; singlemode ports are 1310 nm.
- **The IOR in the file is authoritative for display distance.** Nothing re-scales the trace. Locate converts display to fiber length with the cable's group index at the trace wavelength: the route's `groupIndex` table first, then the typical table for the fiber type (now including OM1 to OM5), each fallback warned.
- **Never extrapolate across classes.** A singlemode table read at 850 nm returns its 1310 nm value, a multimode table read at 1550 nm its 1300 nm value, with a note (`atLambdaInClass`). Same-class reads are exactly as before.
- **Mismatch is warned, first.** A multimode wavelength on a singlemode cable, or the reverse, puts a `Wavelength and fiber type do not match: ...` warning at the top of `LocateResult.warnings` and a note in the IOR correction step. At 1300 nm on singlemode fiber the message allows for a singlemode OTDR that labels its port 1300 nm.
- **Helix and sag are unchanged.** They are sheath geometry and do not depend on the fiber class.

## Places a wavelength outside 1310 / 1550 / 1625 / 1650 was mishandled

Status: **fixed** (in this change), **routed** (handled from the service side, engine untouched), **noted** (left as is; owner and reason given).

### Engine (`vendor/engine.cjs`, `vendor/route.cjs`)

| # | Where | What happened at 850 / 1300 nm | Status |
|---|---|---|---|
| 1 | `FIBER_TYPES` (att, bs, n) via `fiberParams` / `atLambda` | Linear extrapolation of singlemode values: G.652.D at 850 nm became 0.60 dB/km, -75.0 dB, n 1.46645 (at 1300 nm 0.336 dB/km, -79.3 dB, 1.46757). An unknown type such as `OM4` silently became G.652.D. | routed: `simulate` takes per-element `att` / `bs` / `n`; `engineFiberParams('OM4')` returns them from the tables below |
| 2 | `DEFAULT_IOR`, `DEFAULT_BSC` in `resolveSettings` | Same extrapolation when `settings.ior` / `settings.bsc` are not given | routed: pass `ior` and `bsc`; the service's own fallbacks are now multimode (`defaultIor`, `defaultBscDb` in analyze.ts) |
| 3 | `MAX_ATT_DBKM = 3.0` (clean-window, fit and dead-zone gates, crush flag, section attenuation, `measure.*`) | Cabled multimode is up to 3.5 dB/km at 850 nm. On a simulated OM1 trace at 3.4 dB/km the engine rejected every fit: the 0.3 dB splice disappeared and no section attenuation was reported. | **fixed**: engine patch, a per-result `maxAttDbKm` (default 3.0); analysis sets 5.0 dB/km at 850 nm |
| 4 | `DR_1310` / `DR_OFFSET` in `dynamicRange` | Extrapolates to +2.9 dB at 850 nm, so a simulated multimode trace has more dynamic range than singlemode, where real multimode modules have about 11 dB less (VIAVI Quad: 26 / 24 dB multimode vs 37 / 35 dB singlemode [13]) | noted: not modeled; irrelevant for the short runs in the tests |
| 5 | Noise reference `lRef` in `createAcquisition` | Uses `DEFAULT_BSC` at the wavelength (-75.0 dB extrapolated) | noted: not modeled (instrument noise stays singlemode-referenced) |
| 6 | End edge fall `decS` (G.652.D attenuation at the wavelength) | 0.60 dB/km at 850 nm instead of 2.3 to 3.5; used only over the few samples of the end fall | noted: effect on the end position is well under a sample |
| 7 | `inBandLive` | 850 / 1300 nm use the filtered-port rule (traffic within 15 nm) | noted: live-fiber simulation only |
| 8 | Receiver model (`RX`, `rxModel`) | Pulse-width based, no wavelength term: multimode dead zones equal singlemode ones for the same pulse | noted: VIAVI Quad specifies 0.8 m / 4 m (multimode) vs 0.9 m / 4 m (singlemode) [13], close enough for a first model |
| 9 | `deadZones`, `measureDeadZones`, `autoSettings`, `WAVELENGTHS` | Singlemode defaults | noted: not used by the service |
| 10 | `route.cjs` `groupIndex` / `N_FALLBACK` / `BS_FALLBACK` | Singlemode only; unknown type falls to G.652.D | noted: used by `src/locate/bench.ts` and the Backscatter scenarios, which are all singlemode |

### Service

| # | Where | What happened | Status |
|---|---|---|---|
| 11 | `analyze.ts` `sorToResult`: backscatter coefficient band -70 to -90 dB | Every multimode default (-67 to -76 dB) at 850 nm was "implausible" and replaced by -75.0 dB, so every reflectance was shifted about 7 dB (seen on a simulated OM4 file: -45 dB read as -52 dB) | **fixed**: band by class, multimode -60 to -83 dB; replacement default -68 / -76 dB |
| 12 | `analyze.ts` IOR warning | Said "for singlemode fiber" on every file | **fixed**: multimode wording with the 50 / 62.5 um values; new warning when an 850 nm file carries a singlemode IOR or a unit default under 1.47 (Yokogawa AQ7280 presets 1.46000 at every wavelength), with how long the distances read (0.9% to 1.9%) |
| 13 | `analyze.ts` bend advice (`pickFaultEvent`) | Told an 850 or 1300 nm trace to shoot 1550 / 1625 nm | **fixed**: multimode advice is 1300 nm over 850 nm; none on a 1300 nm multimode trace (already the longer one) |
| 14 | `analyze.ts` `traceToSor` | IOR / BC fallbacks singlemode; GenParams fiber type 652; the engine's own event table without the 850 nm slope gate | **fixed**: multimode fallbacks, fiber type 651 (ITU-T G.651), gate set |
| 15 | `analyze.ts` IOR fallback 1.4682 when the file's IOR is implausible | Singlemode value | noted: kept equal to the parser's fallback (`src/sor/parse.ts`) so event distances and the engine frame agree; both warn |
| 16 | `fiber.ts` `TYPICAL_GROUP_INDEX`, `fiberTypeKey` | No multimode types; `OM4` unknown, so G.652.D extrapolated to 850 nm: 1.46645 instead of 1.482, fiber length 1.1% long | **fixed**: OM1 to OM5, 50/125, 62.5/125, G.651, "multimode"; an unknown type at a multimode wavelength uses 50/125 typical and says so |
| 17 | `fiber.ts` `pickGroupIndex` | Extrapolated any spec table across classes | **fixed**: nearest same-class rule above |
| 18 | `model.ts` | No check of wavelength against fiber type | **fixed**: mismatch warning per cable section and per `fiberTypeAfter` |
| 19 | `schema.ts` mark check | Built the model at 1550 nm for every route | **fixed**: 1300 nm for a multimode cable; new warnings for a strand that mixes classes, for a group index table with no wavelength of the cable's class, and for a `fiberType` whose class contradicts the cable's own spec text (a provider default such as G652D on a cable whose material says OM4). The group index range 1.40 to 1.55 already admits 1.477 to 1.496. |
| 20 | `vetro-cli.ts` route summary | "fiber FDP to FDP at 1550 nm" | **fixed**: the class's wavelength |
| 21 | `locate.ts` | Group index source not named as multimode; warnings order | **fixed**: the IOR step says "the OM4 multimode group index 1.4820 at 850 nm (source)"; a mismatch is the first warning. The 600 to 1700 nm input check already admits 850. |
| 22 | TIA-568 limits in `pickFaultEvent` (0.75 dB connector, 0.3 dB splice) | Same for multimode and singlemode [8] [14] | no change needed |
| 23 | `src/trace/levels.ts` `estimateEndTail`: "a tail decays faster than any fiber (> 3 dB/km)" | At 850 nm a 3.0 to 3.5 dB/km fiber slope is on the threshold; the other tail tests (6 dB fall, peak height) kept the simulated OM1 cases right | noted for the SOR module: raise to about 5 dB/km at 850 nm |
| 24 | `src/sor/parse.ts` | GenParams fiber type (651 = G.651 multimode) is read but unused | noted: see integration notes |
| 25 | `src/tools/deps.ts` `typicalBackscatter` | Engine table only: `null` for OM types, so no dissimilar-fiber correction between OM1 (62.5 um) and 50 um fiber | noted: all 50 um grades share the same default, so the correction would be 0 there; OM1 to 50 um needs a per-core backscatter value (see open questions) |
| 26 | `src/plant/providers/vetro.ts` | Mapping fields `groupIndex1310/1550/1625/1650` only | noted for the locate module: add `groupIndex850`, `groupIndex1300` |
| 27 | `src/plant/providers/vetro-v3.ts` | Fiber type read with a `G.65x` pattern only; an OM cable becomes the default (G652D) | noted: reuse `fiberTypeKey` / `fiberClassOf`; until then the mismatch warning fires on 850 / 1300 nm traces |
| 28 | `src/web/static/app.js` `LAMBDA_INK` | No colors for 850 / 1300 (falls to the 1550 color) | noted for the page owner |
| 29 | `src/eval/make-cases.ts` traffic rule, `unitIor` | Singlemode scenarios only | noted: no multimode scenario exists |

## Values

Group index is the effective group index of refraction from the fiber data sheets. Attenuation is the uncabled fiber maximum (no manufacturer publishes a typical value); it is the simulation default. The backscatter coefficient is dB at 1 ns, the unit OTDRs use.

| Type | Core | Group index 850 / 1300 nm | Fiber attenuation max, dB/km, 850 / 1300 | Cabled max (TIA-568.3), dB/km, 850 / 1300 | OTDR backscatter default, dB, 850 / 1300 |
|---|---|---|---|---|---|
| OM1 | 62.5/125 | 1.496 / 1.491 [1] [5] | 2.9 / 0.6 [1] | 3.5 / 1.5 [6] | -68 / -76 [7] |
| OM2 | 50/125 | 1.482 / 1.477 [2] [4] | 2.3 / 0.6 [2] | 3.5 / 1.5 [6] | -68 / -76 [7] |
| OM3 | 50/125 | 1.482 / 1.477 [2] [4] | 2.3 / 0.6 [2] | 3.0 / 1.5 [6] [8] | -68 / -76 [7] |
| OM4 | 50/125 | 1.482 / 1.477 [2] [4] | 2.3 / 0.6 [2] | 3.0 / 1.5 [6] [8] | -68 / -76 [7] |
| OM5 | 50/125 | 1.482 / 1.477 [3] | 2.3 / 0.6 [3] | 3.0 / 1.5 [6] [8] | -68 / -76 [7] |
| 50/125, grade not given (`MM50`) | 50/125 | as OM2 to OM5 | 2.3 / 0.6 | | -68 / -76 |
| 62.5/125, grade not given (`MM625`) | 62.5/125 | as OM1 | 2.9 / 0.6 | | -68 / -76 |
| "multimode", no core (`MM`) | 50 um assumed, said in the warning | 1.482 / 1.477 | 2.3 / 0.6 | | -68 / -76 |

Other published values, for context:

- Backscatter defaults vary by about 2 dB between vendors: Yokogawa AQ7280 presets -67 dB at 850 nm and -74 dB at 1300 nm [9]; VIAVI (JDSU) gives -70 / -75 dB for "standard multimode fiber" [10]; Fluke Networks OptiFiber uses -68 / -76 dB for both 50 and 62.5 um [7]. Fluke is used because it is the one source that states 50 and 62.5 um separately (and gives them the same value).
- EXFO and Anritsu: their OTDR user guides say the unit sets a default per wavelength but do not print it (EXFO FTB-7000 guide [11]; Anritsu MT9083 guide gives only the -90 to -40 dB setting range). **Not verified.**
- Prysmian lists attenuation at 850 nm as 2.2 to 2.4 dB/km depending on grade [4], 2.7 dB/km for OM1 [5]. VIAVI gives "typical" graded-index multimode attenuation of 3 dB/km at 850 nm and 1 dB/km at 1300 nm [10] (a cabled, legacy figure).
- Older "typical" group indices differ from the current data sheets: Fluke lists 1.490 / 1.486 for 50 um [7], VIAVI 1.475 / 1.465 for 50 um and 1.49 for 62.5 um [10]. The data sheet value is used; a route should carry its own cable's values in `groupIndex`.
- IEC 60793-2-10 (categories A1-OM1 to A1-OM5): the maximum attenuation is in the standard's annexes, which the public preview does not include [12]. **Not verified**; the TIA values [6] [8] are used for the cabled maximum.

Named defaults (a choice, not a published number):

- `BSC_PLAUSIBLE_DB.multimode` = -60 to -83 dB: the singlemode band's 7 dB margin around the -67 to -76 dB multimode defaults.
- `MM850_MAX_ATT_DBKM` = 5.0 dB/km: the 3.5 dB/km cabled maximum plus 1.5 dB/km. Receiver recovery tails fall hundreds of dB/km, so they are still told apart. 1300 nm keeps the engine's 3.0 dB/km (cabled maximum 1.5).
- The 850 nm IOR warning threshold, 1.47: under every multimode value above (lowest 1.475, [10]) and over the singlemode defaults (1.4676 to 1.4682) and the Yokogawa 1.46000 preset [9].

## What is and is not modeled

Modeled:

- Multimode group index in locate, with the source named in the worked steps.
- Simulation of 850 / 1300 nm multimode traces with multimode attenuation, backscatter coefficient and group index per fiber element (`{ t: 'fiber', len, ...engineFiberParams('OM4') }`, `settings.ior`, `settings.bsc`), so multimode backscatter is about 11 dB (10 log) above singlemode at 850 nm. Connectors, splices, bends and ends are the engine's usual elements.
- Analysis of multimode files: the multimode backscatter coefficient band and defaults, the 850 nm slope gate, multimode IOR checks and bend advice.
- The wavelength / fiber class mismatch, both ways.

Not modeled (the engine cannot, or it would need data we do not have):

- Mode effects: differential mode delay and modal dispersion (reflections widen with distance), launch condition and encircled flux (EXFO: a 50 um test without a mandrel mode filter reads 0.1 to 0.3 dB high [11]), the transient loss of high-order modes over the first hundreds of meters, modal noise on the trace, and mode-dependent backscatter capture.
- Multimode receiver behavior: dead zones come from the engine's pulse-width receiver model (the same as singlemode), dynamic range and noise stay singlemode-referenced (rows 4, 5, 8).
- Core-size mismatch at a junction (62.5 um into 50 um loses light; 50 into 62.5 does not) and a separate 62.5 um backscatter coefficient.
- The SOR fiber type field (651) as evidence of the fiber class.

## Sources

1. Corning, *Corning InfiniCor 300 Optical Fiber Product Information* PI1458, September 2019. https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1458-AEN.pdf
2. Corning, *Corning ClearCurve OM2, OM3, and OM4 Optical Fibers Product Information* PI1468, July 2022 (also macrobend: 2 turns at 7.5 mm radius, <= 0.2 dB at 850 nm, <= 0.5 dB at 1300 nm). https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1468-AEN.pdf
3. Corning, *Corning ClearCurve OM5 Wide Band Optical Fiber Product Information* PI1469, July 2022. https://www.corning.com/media/worldwide/coc/documents/Fiber/product-information-sheets/PI-1469-AEN.pdf
4. Prysmian, *Bend-Insensitive MaxCap-BB-OMx MMF* data sheet, 04/12. https://www.prysmian.com/sites/default/files/business_markets/markets/downloads/datasheets/MMF---MaxCap-BB-OMx---10-Gbps-BI-MMF.pdf
5. Prysmian, *62.5 um OM1 Multimode Fibre* data sheet, October 2020. https://www.prysmian.com/sites/default/files/business_markets/markets/downloads/datasheets/Prysmian_OM1_Datasheet.pdf
6. Fluke Networks, *OM1, OM2, OM3, OM4, OM5 and OS1, OS2 Fiber* (TIA-568.3 maximum cabled attenuation by type). https://www.flukenetworks.com/knowledge-base/copper-testing/om1-om2-om3-om4-om5-and-os1-os2-fiber
7. Fluke Networks, *Manual Cable Settings - OptiFiber* (IOR and backscatter by fiber and wavelength). https://www.flukenetworks.com/knowledge-base/optifiber/manual-cable-settings-optifiber
8. TREND Networks, *Fiber Optic Cabling Loss Limits Explained* (TIA-568.3-E, 2022: OM3 to OM5 3.0 dB/km at 850 nm, 1.5 at 1300 nm; 0.75 dB connector, 0.3 dB splice). https://www.trend-networks.com/us/fibre-optic-cabling-how-much-loss-is-ok/
9. Yokogawa, *AQ7280 OTDR User's Manual* IM AQ7280-01EN, 10th edition (preset IOR 1.46000 at every wavelength; preset backscatter level -67 dB at 850 nm, -74 dB at 1300 nm, 1 ns). https://cdn.tmi.yokogawa.com/1/6147/files/IMAQ7280-01EN.pdf
10. VIAVI (JDSU), *Reference Guide to Fiber Optic Testing*, volume 1, 2007 (sections 1.4.1.2, 3.4.5, 4.2.6.2). https://www.viavisolutions.com/sites/default/files/support/fiberguide1_bk_fop_tm_ae.pdf
11. EXFO, *User Guide, OTDR for FTB-200, FTB-7000 Series* (launch conditions for multimode measurements; IOR, RBS coefficient and helix factor). https://www.exfo.com/contentassets/d0399120c7b44cd58f9dca1c44354f6b/user-guide-ftb-7000-200-english-1057078.pdf
12. IEC 60793-2-10:2019 preview sample (category definitions only). https://cdn.standards.iteh.ai/samples/101593/b4dd6d22653d4cd58ea9d8f2d2e12fb3/IEC-60793-2-10-2019.pdf
13. VIAVI, *T-BERD/MTS Quad OTDR Module* data sheet, 2020 (multimode 26 / 24 dB dynamic range, 0.8 m event and 4 m attenuation dead zones; singlemode 37 / 35 dB, 0.9 m, 4 m). https://nisko-tech.com/wp-content/uploads/2020/08/quad-otdr-module-t-berd-mts-2000-4000-5800-platforms-data-sheets-en.pdf
14. FOA, *EIA/TIA 568 B.3 For Fiber Optics* (0.75 dB connector and 0.3 dB splice for multimode and singlemode). https://www.thefoa.org/tech/tia568b3.htm
15. pubOTDR, *The OTDR Data Format* (SR-4731 GenParams fiber type: 651 = ITU-T G.651 multimode, 652 = G.652). https://github.com/sid5432/pubOTDR/wiki/The-OTDR-(Optical-Time-Domain-Reflectometer)-Data-Format
