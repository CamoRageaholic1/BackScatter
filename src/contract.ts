/**
 * Shared contract for backscatter-api. Every module codes against these types.
 * Owners: lead. Do not rename or remove fields; add optional fields only, and note them in your report.
 *
 * Units: meters for OTDR distances, feet for plant (as-built) distances, dB for loss,
 * negative dB for reflectance, nm for wavelength. "Display distance" = what the OTDR shows
 * using the IOR that was set on the unit (stored in the .sor FxdParams group index).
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
  flags: string[];                  // e.g. 'confirmed-by-engine', 'engine-only', 'possible-ghost', 'in-noise'
  role?: EventRole;                 // (optional, labels) what a person says this event is; overrides the engine's reading where it matters
}

/**
 * What a person can say an event is (src/trace/labels.ts): the launch cable end, a connector / patch, a
 * splice, a splitter, a bend, the fault, the far end, or a ghost (not a real event).
 */
export type EventRole = 'launch' | 'patch' | 'splice' | 'splitter' | 'bend' | 'fault' | 'end' | 'ghost';

export interface AnalyzedTrace {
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
  /** Backscatter engine Result shape (trace Float32Array, dx, n, settings...), for plotting and measure.* tools. Not serialized to clients by default. */
  result?: unknown;
}

export interface FaultPick {
  event: TraceEvent;
  why: string;                      // plain-language reason this event was chosen
  alternatives: Array<{ event: TraceEvent; why: string }>;
}

// ───────────────────────────── Plant (as-built) ─────────────────────────────

export type StructureKind = 'hut' | 'pole' | 'handhole' | 'manhole' | 'vault' | 'cabinet' | 'pedestal' | 'building' | 'other';

/** (optional, locate) A cable section the strand enters at a splice: its own spec. Marks restart (a new reel). */
export interface CableSpec {
  name: string;
  fiberType: string;
  count?: number;
  helixFactorPct: number;
  helixTolPct?: number;
  sagPct?: number;                  // default: the previous cable's sag allowance
  groupIndex?: Partial<Record<number, number>>;
  spec?: string;
}

export interface RouteStructure {
  id: string;
  kind: StructureKind;
  label?: string;
  spanFt: number;                   // ground distance from the previous structure (0 for the first)
  spanType?: 'aerial' | 'ug';       // span arriving at this structure
  riserFt?: number;                 // vertical cable at this structure (riser / dip)
  slackFt?: number;                 // stored slack (snowshoe, coil) at this structure
  splice?: { id: string;
    coilFt?: number;                // DEPRECATED alias of coilFtEachSide (the Backscatter convention: coil stored on EACH side of the case)
    coilFtEachSide?: number;        // (optional, locate) sheath coiled on each side of the case (2x this is stored in total)
    coilFtTotal?: number;           // (optional, locate) total sheath stored at the closure (split evenly either side of the splice point)
    reelAfter?: string; markStart?: number; markDir?: 1 | -1; fiberTypeAfter?: string; note?: string;
    groupIndexAfter?: Partial<Record<number, number>>;     // (optional, locate) true group index of the fiber after this splice when fiberTypeAfter changes it
    cableAfter?: CableSpec };       // (optional, locate) the strand continues in a different cable from this splice on (feeder -> distribution)
  spanCableFt?: number;             // (optional, locate) recorded sheath feet of the arriving span; overrides spanFt x (1 + sag)
  patch?: boolean;                  // a patch / connector point in a cabinet
  mark?: number | null;             // sequential jacket footage mark as recorded (arriving)
  markOut?: number | null;          // mark leaving (after slack / at a new reel)
  lat?: number; lon?: number;       // WGS84 when the provider has geometry
  x?: number; y?: number;           // schematic map coordinates (Backscatter scenarios)
  note?: string;
  source?: { provider: string; id: string };
}

export interface PlantRoute {
  id: string;
  name: string;
  provider: 'file' | 'backscatter' | 'vetro';
  sourceIds?: Record<string, string>;
  cable: {
    name: string;
    fiberType: string;              // 'G652D' | 'G657A1' | 'G655' | 'LEGACY' | vendor text
    count?: number;
    helixFactorPct: number;         // fiber length over sheath length, percent (1.0 to 2.0 typical stranded loose tube)
    helixTolPct?: number;           // +/- uncertainty on the helix factor, percent points (default 0.3)
    sagPct?: number;                // aerial sag allowance, percent of span (default 0.15)
    groupIndex?: Partial<Record<number, number>>; // true group index by wavelength from the cable spec
    spec?: string;
    sagTolPct?: number;             // (optional, locate) +/- uncertainty on the sag allowance, percent of aerial span (default 0.1)
    markTolPct?: number;            // (optional, locate) sequential jacket mark tolerance, percent of length (default 1.0)
    reel?: { id: string; markStart?: number; markDir?: 1 | -1 };  // (optional, locate) reel at the A end; markStart = jacket mark at the A entrance splice
  };
  insidePlant: { ifcFt: number; entranceCoilFt?: number;
    groupIndex?: Partial<Record<number, number>>;   // (optional, locate) IFC fiber group index when it differs from the cable
    bIfcFt?: number; bEntranceCoilFt?: number };    // (optional, locate) B-end inside plant, used when shooting from B
  structures: RouteStructure[];     // ordered from the A end; structures[0] is the A-end origin (hut / FDP)
  aEnd: { id: string; name: string };
  bEnd: { id: string; name: string };
  meta?: Record<string, unknown>;
}

export interface RouteSummary { id: string; name: string; provider: string; aEnd: string; bEnd: string; lengthFt: number; structures: number; cableName: string; matchScore?: number; matchWhy?: string;
  suggestDirection?: 'A' | 'B' }   // (optional, locate) 'B' when the hint's location A matched this route's B end

export interface RouteHint { cableId?: string; fiberId?: string; locationA?: string; locationB?: string; text?: string }

export interface PlantProvider {
  readonly name: string;
  readonly ready: boolean;          // false = configured but unavailable (e.g. VETRO without tenant docs)
  readonly status: string;          // human readable status
  listRoutes(query?: string): Promise<RouteSummary[]>;
  getRoute(id: string): Promise<PlantRoute>;
  findRoutes(hint: RouteHint): Promise<RouteSummary[]>;
  /** Drop cached plant data (e.g. after a VETRO webhook says features changed). Optional. */
  invalidate?(): void;
}

// ───────────────────────────── Locate ─────────────────────────────

export interface LocateInput {
  route: PlantRoute;
  displayM: number;                 // OTDR display distance of the event
  iorUsed: number;                  // IOR set on the unit when the trace was taken
  lambdaNm: number;
  launchM?: number;                 // display meters of the launch cable end (0 / undefined = none)
  direction?: 'A' | 'B';            // which end the OTDR was at (default 'A')
  helixFactorPct?: number;          // override the cable's helix factor
  calibrate?: 'auto' | 'off' | Array<{ displayM: number; structureId: string }>;
  traceEvents?: TraceEvent[];       // for auto calibration against known splice cases / patch points
  resolutionM?: number;             // pulse width W in meters (for the uncertainty band)
  spacingM?: number;                // sample spacing (for the uncertainty band)
  useMarks?: boolean;               // (optional, locate) take sheath footage between recorded jacket marks from the marks, not the spans
  helixBySection?: Record<string, number>;  // (optional, locate) helix override per cable section, by cable name (helixFactorPct overrides the first cable)
}

export interface LocateStep { step: string; value: number; unit: string; note: string }

export interface LocateResult {
  fiberM: number;                   // fiber meters from the reference FDP of the shooting end (after launch, IOR correction)
  cableFt: number;                  // sheath feet from the A-end entrance (A-referenced even when shot from B)
  groundFt: number;                 // ground feet from the A end
  where: {
    kind: 'span' | 'structure' | 'inside-plant' | 'past-end';
    spanFrom: string; spanTo: string | null; offsetFt: number;   // offset from spanFrom toward spanTo (ground ft)
    structure?: string;             // when kind = structure (e.g. inside a slack loop, splice case, cabinet)
    inStorageAt?: string;           // the structure whose slack / coil / riser contains the point
    part?: 'launch' | 'fdp' | 'ifc' | 'entrance-coil' | 'riser' | 'slack' | 'coil-in' | 'splice' | 'coil-out' | 'patch';  // (optional, locate)
    knownElement?: { structureId: string; kind: 'fdp' | 'entrance-splice' | 'splice' | 'patch' | 'far-end'; label: string; deltaFt: number };  // (optional, locate) known plant element within the band
    cable?: string;                 // (optional, locate) the cable section at the point (multi-cable routes)
  };
  position: { lat?: number; lon?: number; x?: number; y?: number };
  uncertaintyFt: { minus: number; plus: number; sources: Array<{ name: string; ft: number }>;
    sheathFt?: number };            // (optional, locate) combined +/- in sheath feet (root-sum-square of the sources)
  searchWindow: { fromStructure: string; toStructure: string; fromGroundFt: number; toGroundFt: number };
  corrections: LocateStep[];        // the worked math, in order, for display and for the AI to quote
  calibration?: { used: boolean; helixFactorPct: number; matched: Array<{ structureId: string; displayM: number; expectedDisplayM: number; residualM: number }>; note: string;
    sections?: Array<{ cable: string; used: boolean; helixFactorPct: number; asBuiltHelixPct: number; matched: number; note: string }> };  // (optional, locate) per cable section on multi-cable routes; helixFactorPct above is the located point's cable
  nearestMark?: { structureId: string; mark: number; deltaFt: number; expectedMarkAtFault: number | null; reel?: string;
    markDir?: 1 | -1; toleranceFt?: number };   // (optional, locate) mark direction on that reel; +/- ft to search around the expected mark
  summary: string;                  // one line a dispatcher can read out
  warnings: string[];
  used?: { direction: 'A' | 'B'; lambdaNm: number; iorUsed: number; groupIndex: number; helixFactorPct: number; sagPct: number; launchM: number };  // (optional, locate) the parameters the math used
}

// ───────────────────────────── Module signatures (implementations live in the owner modules) ─────────────────────────────
// src/sor/parse.ts      export function parseSor(buf: Uint8Array): SorFile
// src/sor/write.ts      export function writeSor(input: SorWriteInput): Uint8Array
// src/trace/analyze.ts  export function analyzeTrace(sor: SorFile, opts?: { fileName?: string; sha256?: string; launchM?: number; keepResult?: boolean }): AnalyzedTrace
//                       export function pickFaultEvent(t: AnalyzedTrace, opts?: { prefer?: 'auto' | 'end' | 'largest-loss' | number }): FaultPick
//                       export function traceToSor(result: unknown, events?: TraceEvent[], general?: Partial<SorFile['general']>): Uint8Array   // Backscatter Result -> .sor
// src/plant/registry.ts export function getProviders(): PlantProvider[]; export function getProvider(name: string): PlantProvider
// src/plant/providers/backscatter.ts  export function scenarioToRoute(scenario: any): PlantRoute
// src/plant/providers/file.ts         routes from ROUTES_DIR (*.route.json, PlantRoute schema; also GeoJSON import helper)
// src/plant/providers/vetro.ts        gated adapter; ready=false until VETRO_* config and mapping are supplied
// src/plant/schema.ts   export const PlantRouteSchema (zod) and export function validateRoute(x: unknown): PlantRoute
// src/locate/locate.ts  export function locate(input: LocateInput): LocateResult
// src/locate/calibrate.ts export function calibrateHelix(route: PlantRoute, events: TraceEvent[], ctx: {...}): LocateResult['calibration']
