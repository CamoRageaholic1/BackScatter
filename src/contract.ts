/**
 * Shared contract for backscatter-api. Every module codes against these types.
 * Owners: lead. Prefer optional additions; a rename or removal is a breaking change: make it only when the
 * owner asks, update every caller and test in the same change, and say so in your report.
 *
 * Units: meters for OTDR distances, dB for loss, negative dB for reflectance, nm for wavelength.
 * "Display distance" = what the OTDR shows using the IOR that was set on the unit (stored in the .sor
 * FxdParams group index).
 */

// ───────────────────────────── SOR (Telcordia SR-4731) ─────────────────────────────

export interface SorBlockInfo { name: string; revision: number; size: number; offset: number }

export type SorEventKind = 'reflective' | 'nonreflective' | 'saturated' | 'multiple' | 'unknown';
export type SorEventOrigin = 'software' | 'manual' | 'added' | 'end' | 'out-of-range' | 'unknown';

export interface SorKeyEvent {
  index: number;                    // 1-based as stored
  distanceM: number;                // display distance (file IOR), meters, from the OTDR front panel
  rawTime: number;                  // raw stored propagation time (for exact round-trip writing)
  slopeDbPerKm: number | null;      // section attenuation before the event
  spliceLossDb: number | null;      // event loss (negative = gain)
  reflectanceDb: number | null;     // e.g. -44.9; null when not reflective / 0 stored
  typeCode: string;                 // raw 8 chars, e.g. "1F9999LS"
  kind: SorEventKind;
  origin: SorEventOrigin;
  isEnd: boolean;                   // end of fiber event ('E')
  comment: string;
  markers?: { endPrevM: number; startCurrM: number; endCurrM: number; startNextM: number; peakM: number };
}

export interface SorFile {
  version: 1 | 2;
  mapRevision: number;
  blocks: SorBlockInfo[];
  general: {
    language: string; cableId: string; fiberId: string; fiberType: number | null; wavelengthNm: number;
    locationA: string; locationB: string; cableCode: string; buildCondition: string;
    userOffset: number; userOffsetDistance: number | null; operator: string; comment: string;
  };
  supplier: { name: string; mainframeId: string; mainframeSn: string; moduleId: string; moduleSn: string; softwareRev: string; other: string };
  fixed: {
    timestamp: number; dateIso: string; units: string; actualWavelengthNm: number;
    acquisitionOffset: number; acquisitionOffsetDistance: number | null;
    pulseWidthsNs: number[]; dataSpacing: number[]; pointsPerPulse: number[];
    groupIndex: number;               // e.g. 1.4682 (the IOR set on the unit)
    backscatterCoefDb: number;        // e.g. -81.5 (the BC set on the unit)
    averages: number; averagingTimeS: number | null;
    acquisitionRange: number; acquisitionRangeDistance: number | null; frontPanelOffset: number;
    noiseFloorLevel: number; noiseFloorScale: number; powerOffsetFirstPoint: number;
    lossThresholdDb: number; reflThresholdDb: number; eofThresholdDb: number;
    traceType: string | null; window: number[] | null;
  };
  events: SorKeyEvent[];
  eventSummary: { totalLossDb: number | null; fiberStartM: number | null; fiberLengthM: number | null; orlDb: number | null; orlStartM: number | null; orlEndM: number | null };
  data: {
    traces: Array<{ points: number; scale: number }>;
    samplesDb: Float32Array;          // FIRST trace, display dB (0 at top, negative downward), one per sample
    spacingM: number;                 // display meters per sample (file IOR)
    n: number;
    /** (optional) the spacing can be ten times off, and the file does not show which it is: no distance on this trace counts */
    scaleUnknown?: true;
  };
  checksum: { stored: number | null; computed: number; ok: boolean | null };
  vendorBlocks: string[];
  warnings: string[];
}

/** Everything needed to write a valid SR-4731 v2 file (used for fixtures, exports and eval cases). */
export interface SorWriteInput {
  general?: Partial<SorFile['general']>;
  supplier?: Partial<SorFile['supplier']>;
  wavelengthNm: number;
  pulseNs: number;
  groupIndex: number;
  backscatterCoefDb: number;
  averages?: number;
  averagingTimeS?: number;
  timestamp?: number;
  spacingM: number;                   // display meters per sample
  samplesDb: ArrayLike<number>;       // display dB (<= 0 preferred; values are offset automatically)
  events?: Array<Pick<SorKeyEvent, 'distanceM' | 'spliceLossDb' | 'reflectanceDb' | 'slopeDbPerKm' | 'isEnd'> & { kind?: SorEventKind; comment?: string }>;
  eventSummary?: Partial<SorFile['eventSummary']>;
  thresholds?: { lossDb?: number; reflDb?: number; eofDb?: number };
}

// ───────────────────────────── Trace analysis ─────────────────────────────

export type TraceEventType = 'front' | 'launch' | 'reflective' | 'nonreflective' | 'gain' | 'splitter' | 'end' | 'unknown';

export interface TraceEvent {
  id: string;                       // stable within a trace, e.g. "sor-3" or "eng-5"
  source: 'sor' | 'engine' | 'manual';   // manual: added by a person at a cursor (src/measure, measureEventAt)
  index: number;                    // 1-based within its source
  xM: number;                       // display meters (file IOR)
  type: TraceEventType;
  lossDb: number | null;
  reflDb: number | null;
  saturated: boolean;
  attBeforeDbPerKm: number | null;
  lossAcross?: { lossDb: number; seDb: number };  // (an event with light past it and no loss of its own) the loss read across it, and one standard error (src/trace/connector-loss.ts)
  attSeDbPerKm?: number;            // one standard error of the fiber's slope before this event, read on the samples
  attMiddleDbPerKm?: number;        // on a record that ends lit: the middle one of the slopes of the four quarters before this event
  lossSeDb?: number;                // one standard error of lossDb, from the trace's own scatter on both sides (src/trace/loss-noise.ts)
  flags: string[];                  // e.g. 'confirmed-by-engine', 'engine-only', 'possible-ghost', 'in-noise'
  role?: EventRole;                 // (optional, labels) what a person says this event is; overrides the engine's reading where it matters
}

/**
 * What a person can say an event is (src/trace/labels.ts): the launch cable end, a connector / patch, a
 * splice, a splitter, a bend, the fault, the far end, or a ghost (not a real event).
 */
export type EventRole = 'launch' | 'patch' | 'splice' | 'splitter' | 'bend' | 'fault' | 'end' | 'ghost';

export interface AnalyzedTrace {
  /** the last real sample of the trace (display m), the file's padding left out */
  lastSampleM?: number;
  /**
   * How far the samples show light by their last fall (display m, src/trace/last-fall.ts): the last place after which the
   * trace stays down, or the last real sample over a constant floor. Proof of light up to there and of nothing past it.
   */
  lastLightM?: number;
  /** (optional) no event past the OTDR port, and the trace is a flat noise floor from there on (src/trace/dark-port.ts) */
  darkFromPort?: true;
  /** (optional) the distances can be ten times off (SorFile.data.scaleUnknown): no event is placed, by the analysis or by a person, and nothing is graded */
  scaleUnknown?: true;
  /** the largest drop in the samples between two events that no event explains (src/trace/unlisted-loss.ts), display m */
  unlistedLoss?: { xM: number; lossDb: number; seDb: number };
  /** a reflection past the end of the light that is no echo (display m): the light got past what was taken for the end (src/trace/unlisted-reflection.ts) */
  reflectionPastEndM?: number;
  /** the strongest reflection in the samples that no event stands for (src/trace/unlisted-reflection.ts), display m; saturated: at least this strong */
  unlistedReflection?: { xM: number; reflDb: number; saturated?: true };
  /** Why the end of the light at endM (display m) is no proof of a break (src/trace/end-doubt.ts); left out when nothing speaks against it. */
  endDoubt?: { endM: number; why: 'record-stops-at-end' | 'no-fall-at-end' | 'falls-again-past-end' | 'fiber-goes-on-past-end' | 'record-ends-in-tail' };
  /** A lone reflection at xM past a dark end of the light at endM (display m): at the expected length it is the far end. */
  spikePastEnd?: { endM: number; xM: number };
  /** The noise floor was read back from the end of a record hardly longer than the fiber (src/trace/last-run-floor.ts). */
  floorFromLastRun?: true;
  /**
   * What the trace shows past the last reflection, at fromM (display m), up to where the light is read to end is not shown to
   * be fiber: it can be the receiver recovering. before: the fiber's own slope up to that reflection, from before.fromM, and
   * how far off it can be (two standard errors).
   */
  maybeTail?: { fromM: number; litPast?: true; before?: { fromM: number; dbKm: number; offDbKm: number; middleDbKm?: number } };
  /** A proof of light runs past the end at endM (display m), and the noise hides whether that is fiber or the receiver recovering: a break there is low confidence. */
  unclearPastEnd?: { endM: number };
  id: string;                       // assigned by the store (sha256 prefix of the file)
  fileName: string;
  sha256: string;
  meta: {
    wavelengthNm: number; pulseNs: number; ior: number; bscDb: number; rangeM: number; spacingM: number; n: number;
    averages: number; averagingTimeS: number | null; dateIso: string;
    cableId: string; fiberId: string; locationA: string; locationB: string; operator: string; comment: string;
    supplier: string; mainframe: string; softwareRev: string;
  };
  events: TraceEvent[];             // merged, ordered by xM (OTDR's own events first-class; engine-only events flagged)
  sorEvents: TraceEvent[];
  engineEvents: TraceEvent[];
  endM: number | null;              // best estimate of end / break (display m)
  totalLossDb: number | null;
  launch: { detected: boolean; xM: number | null; note: string };
  noiseFloorDb: number | null;
  warnings: string[];
  /** (optional, labels) events a person labeled, with what the engine had called them */
  labels?: Array<{ eventId: string; role: EventRole; engineType: TraceEventType; xM: number }>;
  /**
   * (optional) the end of the light is a strong reflection whose receiver tail hides the fiber after it:
   * the reflection (display m) and where its tail returns to the noise floor. No fiber-like stretch is
   * seen after the tail, so the fiber ends somewhere from reflectionM to tailEndM (src/trace/continuity.ts).
   */
  endTail?: { reflectionM: number; tailEndM: number; lastReflectionM?: number };
  /**
   * An end with no reflection of its own at the foot of a fall from a reflection's top (a weak break, or one
   * merged with a connector, that the analysis did not list): the break can be anywhere from this point (the
   * reflection's rising edge, fromM, display m) to the end at endM, and the trace cannot place it closer.
   */
  endFrom?: { endM: number; fromM: number };
  /**
   * Where the samples first stand at the noise floor after the end of the light (display m, floorM), for the end
   * where the trace shows the light ending (endM). The light from fiber at a place shows on the trace for a pulse
   * width past it, so the end can be as late as a pulse width before floorM: a break is judged there, and a break
   * answer's range reaches floorM (src/trace/continuity.ts latestEndM). The end of the record when the trace
   * never comes down to the floor.
   */
  endFloor?: { endM: number; floorM: number; recovering?: true };   // recovering: from the end's tail to the floor the trace is not shown to fall as slowly as fiber
  /**
   * How far fiber-like backscatter is seen without a gap from the front (display m): over the floor, falling as
   * fiber does, across events only where it resumes at or under its level before them. The positive proof
   * "reaches" needs (src/trace/continuity.ts); a table's end marker, a reflection's tail and any level inside a
   * hidden stretch are never part of it.
   */
  lightProvenToM?: number;
  /**
   * Where that proof shows light (display m): at the start of the fall that ends it, read with a level test tighter
   * than the proof's slope test (src/trace/analyze.ts fallStartBefore), never past lightProvenToM less one proof
   * window. Reaching and the earliest the end can be read the proof here (src/trace/continuity.ts backscatterProofAtM).
   */
  lightProvenAtM?: number;
  /**
   * The furthest reflection the samples show standing out of the floor and of the noise's peaks, pulse-shaped, off
   * every echo position and no lone reflection past a strong end (src/trace/analyze.ts reflectionProof), display m
   * at its rise: light cannot be reflected from a place it did
   * not reach, so it is proof of light there too (a PON's far ends, past the backscatter). Never the table's
   * marker or reflectance on their own.
   */
  lightReflectedAtM?: number;
  /** Every such reflection, in order (display m; the last is lightReflectedAtM). */
  lightRisesM?: number[];
  /** Backscatter engine Result shape (trace Float32Array, dx, n, settings...), for plotting and measure.* tools. Not serialized to clients by default. */
  result?: unknown;
}

export interface FaultPick {
  event: TraceEvent;
  why: string;                      // plain-language reason this event was chosen
  alternatives: Array<{ event: TraceEvent; why: string }>;
}

// ───────────────────────────── Module signatures (implementations live in the owner modules) ─────────────────────────────
// src/sor/parse.ts      export function parseSor(buf: Uint8Array): SorFile
// src/sor/write.ts      export function writeSor(input: SorWriteInput): Uint8Array
// src/trace/analyze.ts  export function analyzeTrace(sor: SorFile, opts?: { fileName?: string; sha256?: string; launchM?: number; keepResult?: boolean }): AnalyzedTrace
//                       export function pickFaultEvent(t: AnalyzedTrace, opts?: { prefer?: 'auto' | 'end' | 'largest-loss' | number; expectedEndM?: number }): FaultPick
//                       export function traceToSor(result: unknown, events?: TraceEvent[], general?: Partial<SorFile['general']>): Uint8Array   // Backscatter Result -> .sor
