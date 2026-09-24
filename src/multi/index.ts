/**
 * Multi-trace analysis: several traces of the same plant, as pure deterministic functions with worked
 * steps. Inputs are labeled views (src/trace/labels.ts applyLabels). See docs/multi-trace.md.
 */
export { alignTraces, alignSummary, mapToA, mapToB, tolAt, type AlignOptions, type Alignment, type AlignedPair, type LinearMap } from './align.js';
export { bidirectional, type BidirOptions, type BidirEvent, type BidirResult, type OneEndReason } from './bidir.js';
export { bendCheck, type BendOptions, type BendEvent, type BendResult, type BendSection, type BendVerdict } from './bend.js';
export { compareBaseline, type BaselineOptions, type BaselineChange, type BaselineResult, type ChangeKind } from './baseline.js';
export { cableSummary, type CableOptions, type CableRow, type CableCluster, type CableOutlier, type CableSummary } from './cable.js';
export { measureLossAt, traceDifference, engineResultOf, type TraceDifference } from './measure.js';
export { shotInfo, usableEvents, tolerance, type ShotInfo, type Step, type EventSide } from './common.js';
export { SOURCES, DEFAULTS, TYPICAL_ATT_DB_PER_KM, type Source } from './sources.js';
