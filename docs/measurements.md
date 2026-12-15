# Manual trace measurements (`src/measure`)

What a tech does on an OTDR trace with the A/B cursors and the splice markers: read a level, the loss
between two cursors, the attenuation of a section, the loss of an event, its reflectance, the optical
return loss of a section, and a hand-added event. Each tool is a pure, deterministic function over a
parsed `.sor` file (`SorFile` from `src/sor/parse.ts`). Every result carries `steps` (the worked math,
`{ step, value, unit, note }`, in order, so a person can redo it by hand) and `warnings` (anything that
makes the number less certain, in plain words). Nothing is random, nothing is read from the clock.

Units and frame: distances are display metres at the file's IOR, in the key-event frame
(`TraceEvent.xM`, `SorKeyEvent.distanceM`); sample `i` sits at `data.offsetM + i x data.spacingM`.
Levels are display dB (5 log10 of detected power, so a one-way loss of L dB is a drop of L dB on the
trace). W is the pulse width in display metres, c x T / (2 x IOR), from `fixed.pulseWidthsNs[0]` and
`fixed.groupIndex`. B is the backscatter coefficient set on the unit (`fixed.backscatterCoefDb`, dB for
a 1 ns pulse).

## API

| Function | Inputs | Returns (besides `steps`, `warnings`) |
|---|---|---|
| `levelAt(sor, xM, { halfWindowM? })` | one cursor | `levelDb` (interpolated), `lsaLevelDb`, `lsaSeDb`, `lsaWindow`, `inNoise` |
| `twoPointLoss(sor, aM, bM, { halfWindowM? })` | cursors A, B | `lossDb` (level A minus level B), `lossLsaDb`, `lossSeDb`, `distanceM`, `dbPerKm`, `eventsBetween` |
| `sectionAttenuation(sor, fromM, toM, { allowEvents? })` | cursors A, B | `attenuationDbPerKm`, `lossDb`, `seDbPerKm`, `rmsDb`, `n`, `refused`, `spike`, `step` |
| `spliceLoss(sor, xM, windows?)` | marker E (and optionally n, N, F, f) | `lossDb`, `lossSeDb`, `left`, `right`, `fourPointLossDb`, `twoPointLossDb`, `flags`, `reason`, `endOfFiber` |
| `reflectance(sor, xM, { peakFactor?, bscDb?, ...windows })` | cursor at the event | `reflDb`, `reflSeDb`, `saturated`, `bound` (`'lower'`), `peakM`, `heightDb`, `bscDb`, `bscAssumed`, `reason` |
| `orl(sor, fromM, toM, { referenceM?, bscDb? })` | cursors A, B | `orlDb`, `bound` (`'upper'`), `returnFraction`, `referenceLevelDb`, `backscatterLevelDb`, `samplesUsed`, `samplesInNoise`, `reason` |
| `measureEventAt(sor, xM, opts?)` | one cursor ("add event here") | TraceEvent-like: `xM`, `type`, `lossDb`, `reflDb`, `saturated`, `attBeforeDbPerKm`, `flags`; plus `lossSeDb`, `peakM`, and the three results it is made of (`splice`, `reflectance`, `section`) |
| `nearestEvent(events, xM, maxM?)`, `eventsAround(events, xM)`, `resolutionM(sor)` | helpers | nearest event / the events either side / the distance under which two positions are one event |

`windows` (`SpliceWindows`): `left: [n, N]` and `right: [F, f]` in display metres override the default
windows; `lengthM`, `gapLeftM`, `gapRightM` change the defaults; `neighbors` (display metres) lists the
events the default windows must stay clear of (default: the file's own key events).

A value that cannot be measured is `null`, with the reason in `reason` or `refused` and in `warnings`;
the tools never throw on a parsed file.

## Methods

### Level at a cursor

Interpolated level: with k = (x - offset) / spacing, i = floor(k), f = k - i:
`level = y[i] + f (y[i+1] - y[i])`.

Local LSA level: a least-squares line over the samples within max(W, 4 samples) of the cursor, read at
the cursor. Its standard error is `rms x sqrt((1 + rho) / (1 - rho)) x sqrt(1/N + (k - kc)^2 / Sxx)`:
rms is the residual rms, rho the lag-1 autocorrelation of the residuals (real OTDR noise is
band-limited, so neighbouring samples are correlated; the factor is the variance factor of an AR(1)
series, as `src/trace/levels.ts` uses), kc the window centre and Sxx the sum of (k - kc)^2.

### Two-point loss and dB/km

`loss = level(A) - level(B)` and `dB/km = loss / (distance / 1000)`: Anritsu's "2-Point Loss" and
"dB/km Loss" (MT9083 manual, ch. 7). It includes every event between the cursors (`eventsBetween`
counts the ones in the file's table). The same difference from the local LSA levels is given too, with
its standard error, because the raw 2-point reading is as noisy as two single samples.

### Section attenuation (A-B LSA)

One LSA line over all samples in [A, B] (EXFO "A-B LSA attenuation"; Yokogawa "LSA"):
`slope = sum((k - kc)(y - mean)) / Sxx` (dB per sample), `attenuation = -slope / spacing x 1000`
(dB/km), `LSA loss = attenuation x (B - A)`, standard error `rms x sqrt((1 + rho)/(1 - rho)) / sqrt(Sxx)`
converted to dB/km.

Refused (value `null`, reason in `refused`):
- fewer than 10 samples;
- the window is in the noise (its median within 3 dB of the noise floor, or its sample-to-sample noise
  over 1 dB);
- a reflective spike inside it (EXFO: "it should not be used if an event such as an echo appears between
  the two markers"), unless `allowEvents` is set.

Warned: a step inside the window (a splice or bend: the best split into two lines with their own slopes
differs at the split by more than 6 standard errors and 0.02 dB), a far end near the noise (the dB
average of noisy samples is biased low there, so the slope reads high), and a standard error over
0.05 dB/km.

Spike detector: residuals over a line fitted once, then refitted without the samples more than 3 robust
sigmas off (so the event does not tilt its own reference line); a run of 2 or more samples more than
6 local robust sigmas (and 0.03 dB) above the local median residual, that comes back down (the levels
just before and just after agree to half its height; a step does not), at most 6 W long, or any run of
clipped samples. "Local" is a block of 8 W (32 samples or more) with its two neighbours, because the
noise in dB grows along the fiber.

### Splice loss: 5-point LSA, with the 4-point and 2-point variants

Yokogawa AQ7280 manual, sec. 1.4 "Splice Loss", uses five markers: n and N bound the left LSA window,
E is the event, F and f bound the right window. The loss is the level difference of the two lines at E:

`loss = line_left(E) - line_right(E)`, standard error `sqrt(se_left(E)^2 + se_right(E)^2)` (each an
extrapolated-value standard error as above; noise only, not the cursor placement).

EXFO calls the same construction the "four-point event loss" (markers a, A, B, b, lines extrapolated to
the event). The module also returns Yokogawa's 4-point variant (the left line runs from n up to E
itself, so it is right only when E is exactly at the start of the event) and the 2-point variant
(level at N minus level at F, which includes the fiber between them). Anritsu's splice loss mode is the
5-point one with the cursor at the start of the splice.

Default windows (the module's own choice, see the defaults table):
- length max(4 W, 24 samples, 50 m);
- left window ends W + 2 samples before E, so a cursor put on a reflection's peak is still clear of
  its rising edge; if there is a reflection at E, N moves to 1.5 W + 2 samples before the start of the
  peak;
- right window starts at least W + max(1.5 W, 5 m) + 2 samples after E (the pulse plus receiver
  settling: the Backscatter engine's receiver settles within about 1.3 W + 2.3 m), then moves right
  until the trace has settled on fiber backscatter: the first quarter of a 3 W test window sits on the
  line through the rest of it, that rest is a straight line in noise, the whole window falls like fiber
  (at most 1.5 dB/km at 1200 nm and up, 5 dB/km below, within 3 standard errors), and the line's value
  at E stops changing when the window moves half a window further (a recovery tail after a saturated
  reflection tilts the line long after it is invisible sample by sample);
- windows stop W + 2 samples before the next known event and start where the previous one has settled;
- an event not in the list found inside a window (spike or step) cuts the window before it; if no room
  is left, the window goes past it.

When two events are too close for a clean window between them, the window goes past the neighbour and
the loss includes both (`combined-with-next` / `combined-with-previous`), which is what an OTDR does
with unresolved events. The window placement is in the steps.

A negative loss is a gainer (the fiber after the event backscatters more, e.g. a smaller mode field
diameter; typed `gain`); the true loss is the average of the readings from both ends. If the slopes of
the two lines disagree (by 3 standard errors + 0.1 dB/km) the result is flagged `slopes-differ`: a
receiver tail, a bend, or a different fiber, and the loss depends on where the windows sit.

No loss (`reason` set) when: the cursor is off the trace, in the front dead zone (no backscatter before
it), past the end (the trace before it is in the noise), too near the end of the data, at the end of the
fiber (the trace after the event is in the noise, or never settles onto fiber backscatter before it
falls into the noise, or the OTDR marks the end there and no fiber backscatter follows), or when the
loss would be uncertain by more than 0.5 dB (1 standard error; `loss-unmeasurable`).

### Reflectance

The formula (Corning White Paper WP1281, eq. 1, written as reflectance):

`R = B + 10 log10(D / 1 ns) + 10 log10(10^(H/5) - 1)`

B the backscatter coefficient for a 1 ns pulse (dB), D the pulse width, H the height of the peak over
the backscatter just before it (display dB). The equation did not extract cleanly from the PDF here, so
the formula was checked against WP1281's Table 2 (B = -82 dB, a -60 dB reflection): D = 100, 200, 500,
1000 ns with H = 2.06, 1.27, 0.60, 0.32 dB gives -60.0 dB in every row.
VeEX's note describes the same measurement: the backscatter level just before the peak, an adjustment
for the pulse width, and the power in the peak.

Steps:
1. the baseline is the left LSA window of the splice-loss plan (it ends 1.5 W + 2 samples before the
   rising edge), extrapolated to the peak;
2. the peak is the largest excess over that line in [E - W - 2 samples, E + 2 W + 4 samples] (so a
   weak bump on a sloping trace is found), or the raw maximum if it is clipped;
3. between samples the top is refined by a parabola through the highest sample and its neighbours
   (at 8 samples per pulse width the sampled maximum sits a few hundredths of a dB under the true one);
4. it counts as a reflection only if it beats the noise: the largest of M noise samples reaches about
   sqrt(2 ln M) sigma, so the threshold is max(0.02 dB, rms x (sqrt(2 ln M) + 3) + 2 x the baseline's
   standard error); it must also stand above the backscatter after the event by that much (the step up
   of a gainer is not a reflection);
5. H, then the formula; the standard error is dR/dH x se(H), dR/dH = 2 x 10^(H/5) / (10^(H/5) - 1).

`peakFactor`: a real receiver shows a peak slightly under the ideal rect-pulse one (its bandwidth), and
units correct for it with their factory calibration. The default is 1, the plain formula. The correction
is `-10 log10(peakFactor)`; for a Backscatter-simulated trace the factor is
`BSEngine.rxModel(pulseNs, ior).peakFactor` (0.987 at 100 ns, 0.951 at 30 ns, 0.68 at 10 ns).

Saturation: a flat top (at the trace's clip level, or 3 or more samples within 0.003 dB of the peak and
at least 3 dB over the backscatter; the `.sor` storage step is 0.001 dB) sets `saturated` and
`bound: 'lower'`: the real reflectance is higher than the value (VeEX: "the reported value is less than
actual reflectance"). Shoot with a shorter pulse or less range to read it.

Known biases of the standard method (measured on noiseless Backscatter shots at four sub-sample
positions): it reads low by 0.06 to 0.09 dB at 100 ns and H near 8 dB, by 0.13 to 0.17 dB at 30 ns
(the simulator's sampled peak sits under its own fine-grid peak factor), and by about 0.25 dB for a
weak reflection (H near 1.9 dB) with a 0.3 dB loss, because the backscatter under the peak is partly
from after the loss. The tests allow 0.3 dB (0.4 dB for the weak one) for this.

Also: a sample spacing over half the pulse width warns that the peak can be missed (the value then reads
low); at the front, with no backscatter before the event, the height is measured over the backscatter
after it (it reads high by about twice the event's loss); a backscatter coefficient outside -90 to
-70 dB is replaced by the typical G.652.D value at the wavelength (the engine table, as
`src/trace/analyze.ts` does) and flagged, because every reflectance moves 1:1 with it; `bscDb`
overrides it.

### Optical return loss over a section

ORL is the ratio, in dB, of the energy returned from a section to the energy sent into it (Anritsu:
"the ratio of reflected energy to input energy"; Yokogawa: RL = -10 log(Pr / Pi)). The display trace has
an arbitrary zero, so the scale is set from the backscatter, as the units do (Yokogawa section
analysis: the unit "uses the backscatter level of the reference point to calculate the return loss";
Anritsu: the incident power is taken from the A cursor, or from the origin):

1. the backscatter level at the reference point: an LSA line on the first clean backscatter window at
   or after it (clear of the next known event; past a reflection if one is there), read at the point;
2. for unit incident power, a D ns pulse returns backscatter 10^(B/10) x (D / 1 ns) from there, which on
   the display is `Lbs = (B + 10 log10(D / 1 ns)) / 2`;
3. `offset = reference level - Lbs`; each sample relative to the incident pulse power is
   `10^((y - offset) / 5)`;
4. `return / incident = sum over the section of 10^((y - offset)/5) x spacing / W` (each sample spans
   spacing / W pulse lengths); samples within 3 dB of the noise floor are left out, and the most they
   could hide is reported;
5. `ORL = -10 log10(return / incident)`.

A lone reflection R gives exactly R (the rect pulse holds R x P0 for D), and the backscatter part gives
10^(B/10) x integral(two-way transmission) / W1 (W1 the pulse width of 1 ns), the same normalisation as
Corning's eq. (1). The integral of linear power does not depend on the receiver's pulse shape (its
filters keep the area), so no peak factor is needed.

`bound: 'upper'` when part of the section is clipped: the clipped energy is missing, so the real ORL is
at most the value (Anritsu shows this as "<" and "S"). The result moves 1:1 with B (VeEX note 2). Null
with the reason when the scale cannot be set: the reference is off the trace or in the noise, no clean
backscatter follows it, or the whole section is in the noise.

The default reference is `fromM` (Anritsu "A cursor"); pass the start of the trace as `referenceM` for
Anritsu's "Origin". Vendors differ on whether the end reflection is part of the span ORL: put B past the
end reflection (end + 3 W) to include it.

### A hand-added event

`measureEventAt` runs one window plan and reads from it the 5-point loss, the reflectance, and the
attenuation before the event (the section from where the previous event, or the front, has settled to
the left window; after an unlisted reflection in it if there is one; else the left window's own slope;
not reported when its standard error is over 0.2 dB/km). Type: `end` (end of fiber, as above),
`reflective` (a peak, or saturated), `gain` (loss below minus 2 standard errors), `nonreflective`,
or `unknown` (no loss and no peak, e.g. past the end). Its steps are the three parts' steps, prefixed
`loss: `, `reflectance: ` and `attenuation before: `.

Flags: `user-marked` (always; as `src/trace/analyze.ts` marks hand-added events in `.sor` files),
`saturated`, `reflectance-lower-bound`, `reflectance-corrected-for-bc`, `end-of-fiber`, `past-end`,
`low-snr`, `loss-within-noise`, `loss-unmeasurable`, `windows-shrunk`, `windows-given`,
`combined-with-next`, `combined-with-previous`, `possible-event-in-window`, `right-window-not-settled`,
`left-window-not-settled`, `baseline-near-edge`, `slopes-differ`, `att-from-lsa-window`,
`att-after-unlisted-reflection`, `att-imprecise`.

## Named defaults (`MEASURE_DEFAULTS`)

None of these comes from a standard; they are this module's choices, with the reason.

| Name | Value | Why |
|---|---|---|
| `windowPulses`, `windowSamples`, `windowMinM` | 4, 24, 50 m | LSA window length max(4 W, 24 samples, 50 m): the Backscatter engine cursor tool's default; long enough that the extrapolated levels are a few times the per-sample noise over sqrt(N) |
| `minWindowSamples` | 8 (and at least W) | least samples for a line |
| `gapLeftPulses`, `gapSamples` | 1, 2 | left window W + 2 samples before E |
| `settlePulses`, `settleMinM` | 1.5, 5 m | right window at least W + max(1.5 W, 5 m) + 2 samples after E (receiver settling) |
| `settleSearchPulses`, `settleSearchMinM` | 20, 100 m | how far the right window may move to clear a recovery tail |
| `selfPulses` | 1.5 | a listed event within 1.5 W + 2 samples of the cursor is the cursor's own event |
| `levelHalfPulses`, `levelHalfSamples` | 1, 4 | local level window +/- max(W, 4 samples) |
| `noiseMarginDb`, `lowSnrDb` | 3, 6 dB | in the noise / noisy, over the floor (the dB average of noisy samples is biased low by about 1.09 x (noise / signal)^2 dB, noise and signal in linear units) |
| `noiseRmsDb` | 1 dB | a sample-to-sample noise this large is noise whatever the floor estimate says |
| `flatTopDb`, `flatTopSamples`, `satMinHeightDb`, `clipMarginDb` | 0.003 dB, 3, 3 dB, 0.005 dB | saturation tests |
| `peakMinDb` | 0.02 dB | least reflection height |
| `bscMin`, `bscMax` | -90, -70 dB | plausible backscatter coefficient (as `src/trace/analyze.ts`) |
| `stepT`, `stepMinDb` | 6, 0.02 dB | step detector |
| `spikeSigma`, `spikeMinDb`, `spikeMaxPulses` | 6, 0.03 dB, 6 | spike detector |
| `minSectionSamples` | 10 | shortest section |
| `slopeSeWarnDbPerKm` | 0.05 dB/km | imprecise section attenuation |
| `maxFiberAttSmDbPerKm`, `maxFiberAttMmDbPerKm` | 1.5, 5 dB/km | steepest plain backscatter at 1200 nm and up / below |
| `attSeMaxDbPerKm` | 0.2 dB/km | attenuation before a hand-added event not reported above this |
| `maxLossSeDb` | 0.5 dB | a loss less certain than this is not reported |
| `slopeDiffDbPerKm` | 0.1 dB/km | slopes before / after allowed to differ by 3 SE + this |

### Work limits (`MEASURE_LIMITS`, the meter in `lsa.ts`)

The defaults above are sized in metres and divided by the sample spacing, so a legal file with a very
fine spacing (1,048,576 samples at 0.05 mm and a 1 ns pulse) made windows of a million samples refitted at
thousands of positions: one cursor took 38 s on the main thread. A steep straight fall (5 dB/km, over the
1.5 dB/km fiber gate) at 6.6 mm made every position of the search walk run the whole-window test: 49 s per
cursor, and 389 s for the 8 measurements of one request. The bound is a meter, not a list of slow paths.

- **The meter.** Every LSA primitive (`fitLine`, `fitLineRobust`, `findSpike`, `findStep`) and every loop in
  `measure.ts` that scales with a window or a search length charges its cost to one counter before it runs.
  A unit is about a nanosecond of main-thread time (520 M units took 0.5 s on the 1 M-sample file). The cost
  of a sort (the median helpers) is charged as 12 m log2 m, which is what dominates a window scan.
- **The budgets** (`MEASURE_LIMITS.toolBudget`): each measurement has its own, by tool. The search walks
  (`settleFrom`, `noiseFrom`, `convergeRight`, `convergeLeft`) check, before each position, that its cost
  fits in what the measurement has left. When it does not, the walk stops, the result says "the work limit for
  this measurement was reached while searching", and what follows is what a walk that ran out of search room
  reports (not settled, or no loss). A scan of a window the measurement can no longer afford is not started.
- **Sized from the vendor files.** `test/measure-real-files.test.ts` runs every tool at every event and a spread
  of cursors on the ten files in `test/fixtures/sor` (1,320 measurements) and fails on any limit warning,
  stopped search, changed value, or a measurement that needs more than a quarter of its budget. The worst real
  measurement needs (millions of units): level 0, two_point 0, section 17, splice 325, reflectance 325, event
  328, orl 338, all on `example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor` (8 cm spacing) except the section, whose
  searches never settle. Budgets: level and two_point 100 M, section 1,000 M (linear in its length, so sized for
  the longest the parser accepts: a whole 1,048,576-sample trace costs about 550 M), splice, reflectance, ORL
  and event 1,400 M (4.1 times the worst real case). The result is identical to the code before the limits on
  1,500 comparisons (outside the repo); batches of 8 give each measurement the same result as alone.
- **The request ceiling.** One request holds at most 8 measurements (`measureMany`), so it can spend at most
  8 x 1,400 M = 11,200 M units: about 11 s on the machine this was measured on (units are about a nanosecond
  there). That is the worst case, reached by a file whose searches never settle on every one of 8 heavy tools
  (the 389 s request now takes 11.7 s); one measurement is at most about 1.4 s. Those seconds are spent in a
  measure worker thread (`src/tools/measure-pool.ts`), not on the server's main thread, so other requests do not
  wait for them (the event loop is held about 20 ms for that request). Each tool of a request is a job of its own,
  stopped at 7 s (`measure_timeout`: a batch answers that tool as an error entry and the others as usual). The
  budget keeps an honest tool well under that; the timeout is the backstop for work the budget does not count.
- **The window cap** (`maxWindowSamples`, 32,768 samples). An LSA window, default or given, is cut to this
  (never below the 8 samples or one pulse width the tests need). The default window is max(4 W, 24 samples,
  50 m), so the cap applies only when that is more than 32,768 samples: spacing finer than 1.5 mm, or more than
  8,192 samples per pulse width. Precision cost: the lines are fitted over a shorter stretch of fiber (0.8 m
  instead of 50 m at 0.05 mm), so the standard error grows with the shorter lever arm and a curved trace reads
  differently. The result says so, only when a window was actually cut (reviewer: 20 us at 0.2 m, loss
  equal, standard error 0.0000736 to 0.0000913 dB).

What an ordinary trace costs: a measurement that settles at its first positions spends a few million units
(about a millisecond for a splice on the 0.5 m, 100 ns test trace); the budgets are 100 times that or more. A shot that never settles
(a steep fall, noise, a comb of reflections) is what they are for: 3 ns at 4 cm with 3 dB/km took 2.8 s per
cursor and now takes 1.4 s at most, with the same "not settled" result. No test outside `test/measure-limits.test.ts`
reaches a limit (checked by trapping the stops, the refusals and the window cut across the full suite).
Not metered: the one-time per-file estimates in `ctxOf` (noise floor, saturation, cached per file, linear in
the samples), and loops over the event table (at most 1,000 key events, the parser's cap).

The typical backscatter coefficients used when the file's is implausible are the Backscatter engine's
G.652.D table (-79.4 dB at 1310 nm, -81.7 dB at 1550 nm). They were not checked against a standard
here; Yokogawa's AQ7280 presets for a 1 ns pulse (-80 dB at 1310 nm, -82 dB at 1550 nm) agree within
0.6 dB.

## Validation (`test/measure.test.ts`)

Simulated traces (Backscatter engine, seeded, written with `traceToSor` and read with `parseSor`), with
tolerances argued from the noise the tool reports and from systematic effects measured on the simulator:

- 0.30 dB splice at 1310 and 1550 nm: within 4 reported standard errors + 0.01 dB (noiseless shots
  give under 0.001 dB); 4-point within 0.02 dB with the cursor at the event; 2-point = loss + fiber
  between N and F within 0.02 dB; attenuation before within 0.005 dB/km.
- Standard errors against the scatter over 16 seeds (1550 nm, 30 ns, 3 s, splice at 20 km): the rms of
  (value - truth) / standard error is 1.11 for the splice loss and 1.09 for the attenuation (bounds
  0.5 to 1.6, |mean| under 0.8, max under 4).
- Fiber of known attenuation (0.33, 0.19, 0.40, 0.25 dB/km at 1310 / 1550 nm): within 4 standard errors
  + 0.002 dB/km.
- 0.5 dB connector at -45 dB (1310 / 1550 nm at 100 ns, 1550 nm at 30 ns, two sub-sample positions):
  loss within 4 SE + 0.01 dB; reflectance within 0.3 dB with the simulator's peak factor (see the known
  biases), and the formula reproduced from the reported height to 0.002 dB.
- Weak reflection (-60 dB): found, within 0.4 dB, reads low.
- Saturated -20 dB connector: `saturated`, lower bound under the truth; loss within 4 SE + 0.01 dB (a
  residue of the recovery tail biases it by about -0.002 dB over 8 seeds); the open-connector end is an
  end; a section across it is refused.
- Noisy trace (1 s, 30 ns, splice at 30 km of 50): standard error over 0.03 dB, within 4 SE + 0.02 dB,
  flagged `low-snr`.
- Edge cases: cursors at the first and last sample and off the trace, the front dead zone, cursors given
  in reverse, windows off the trace, a section too short, in the noise, over a reflection or a step.
- Events closer than the windows: splices 25 m apart are measured as one event (0.5 dB); 90 m apart,
  with shrunk windows, each within 4 SE + 0.02 dB; a connector the file does not list 70 m after a
  splice cuts the right window; 25 m after it, the loss includes both, flagged.
- Gainer (G.652.D onto G.657.A1): typed `gain`, within 4 SE + 0.01 dB of the simulator's apparent loss.
- ORL over a section with a -45 dB connector: within 0.05 dB of the closed form at 1310 and 1550 nm;
  B + 1 dB gives ORL - 1 dB exactly; through the saturated end, an upper bound over the truth.
- Unit settings: an implausible B (-60 dB) is replaced and flagged; an undersampled trace warns.
- Determinism (same file, same result; no `Math.random` or clock in the module); no em dash anywhere.

Public sample files (`test/fixtures/sor`, from pyOTDR and otdrs, not from any operator's plant), as a
robustness pass and a loose check against the OTDRs' own tables: every OTDR event measures without
throwing; every end the OTDR marked is typed `end` (the HRD file, whose end marker is not the end, aside);
losses of the clean events differ from the tables by a median 0.015 dB (23 events, 90 % within 0.1 dB);
reflectances (at -65 dB and above, away from the front) within 1 dB. ORL over each file's own ORL range:
32.42 vs 32.39 dB (OptixS), 37.64 vs 37.78 dB (EXFO FTB, 1550 nm), 35.82 vs 36.02 dB (EXFO FTB,
1310 nm), and through the end reflection 19.80 vs 19.85 dB (EXFO MaxTester, whose stored ORL includes
it); the Noyes FastReporter re-save reads 18.26 dB as an upper bound (saturated end) against its stored
17.84 dB.

## Sources

- Corning Incorporated, White Paper WP1281, "Explanation of Reflection Features in OTDR Measurement
  Traces", I. Davis, September 2023, eq. (1) and Table 2.
  https://www.corning.com/media/worldwide/coc/documents/Fiber/white-paper/WP1281.pdf
- VeEX Inc., Technical Note D08-00-088 Rev. A00, "Measuring OTDR Reflectance and ORL", December 2020
  (reflectance from the backscatter before the peak and the pulse width; flat-top saturation reads less
  than actual; ORL from reflections plus backscatter; IEC 61300-3-6 describes OCWR and OTDR methods).
  https://download1.veexinc.com/RXT-4100/Technical-Notes/10014/Measuring_OTDR_Reflectance_and_ORL_D08-00-088_A00.pdf
- Yokogawa Test & Measurement, "AQ7280 OTDR User's Manual", IM AQ7280-01EN, 10th edition, sec. 1.4
  (2-point, 4-point, 5-point and 6-point splice loss; return loss RL = -10 log(Pr/Pi); section analysis
  with a reference backscatter level), sec. 2.1 (LSA and two-point approximation; backscatter level
  presets). https://cdn.tmi.yokogawa.com/1/6147/files/IMAQ7280-01EN.pdf
- EXFO Inc., "OTDR User Guide" (1068770), 2013 to 2015, "Getting Event Loss and Maximum Reflectance"
  (four-point event loss), "Getting Section Loss and Attenuation" (A-B LSA), "Getting Optical Return
  Loss (ORL)". https://documents.exfo.com/Products/UserGuides/User_Guide_OTDR_English_(1068770).pdf
- Anritsu Corporation, "MT9083 Series ACCESS Master Operation Manual", M-W3634AE-20.0, 20th edition,
  2016, ch. 7 (2-Point Loss, dB/km Loss, Splice Loss, ORL with the incident power from the A cursor or
  the origin and the "<" / "S" saturation marks, Reflectance measurements) and ch. 12 (backscatter
  coefficient calibration: reflectance moves 1:1 with it).
  https://dl.cdn-anritsu.com/en-au/test-measurement/files/Manuals/Operation-Manual/MT9080/MT9083_opm_e_20_0.pdf
- Senko, Application Note "Optical Return Loss Measurement", Rev. 01, February 2022 (IEC 61300-3-6 lists
  the OTDR among the return loss tools; the backscatter coefficient setting affects reflectance).
  https://www.senko.com/wp-content/uploads/2022/04/Optical-Return-Loss-Measurement_Application-Note.pdf

Not checked from here: IEC 61300-3-6 and IEC 61746-1 themselves (not freely available); the statements
above that name them are the vendors'.

## Integration notes

- The tools take the parsed `SorFile`, not the `AnalyzedTrace`: keep the `SorFile` (or re-parse the
  stored bytes) next to the analysis. Per-file context (noise floor, clip level) is cached in a
  `WeakMap` keyed by the `SorFile` object, so reuse the same object across calls.
- Page cursors: one cursor gives `levelAt` and, for "add event here", `measureEventAt`; A and B give
  `twoPointLoss`, `sectionAttenuation` and `orl`; the five splice markers give
  `spliceLoss(sor, E, { left: [n, N], right: [F, f] })`.
- Pass the analysis's merged events as `neighbors` (`t.events.map((e) => e.xM)`) so the default windows
  also avoid events the OTDR's table missed.
- `measureEventAt` returns `id`-less events; the caller assigns `id`, `source` and `index`. The service
  (`addManualEvent` in `src/tools/workbench.ts`) stores them as `man-1`, `man-2`, ... with source
  `'manual'` and the `user-marked` flag ([labels.md](labels.md#hand-added-events)).
- Wired: `POST /v1/traces/:id/measure` runs one tool, `POST /v1/traces/:id/events` adds an event, and
  the MCP tool `measure_trace` runs the tools with the default windows ([api.md](api.md#the-otdr-workbench)).
- `steps` and `warnings` are built from numbers and fixed text only (no text from the file), so they are
  safe to show; they contain no em dashes.
