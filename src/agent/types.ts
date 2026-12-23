import type { TraceEventType } from '../contract.js';
import type { FindingOutcome } from '../tools/finding.js';

export interface ToolTraceEntry {
  step: number;
  tool: string;
  args: string;
  ok: boolean;
  ms: number;
  summary: string;
  error?: string;
  /**
   * find_fault / describe_event inside an ask: the expected length (m, null for none) the call was computed at, when it is
   * not what the model sent in `args`. The ask's own length is used whatever the model passes (non-negotiable 1).
   */
  expected_length_used_m?: number | null;
}

/** Where the fault is along the fiber: always tool output (find_fault / describe_event), never model text. */
export interface AskFinding {
  trace_id: string;
  event_id: string;
  type: TraceEventType;
  /** OTDR display distance (the IOR set on the unit), m */
  display_m: number | null;
  /** distance past the launch cable end (or the OTDR port when there is none), m */
  past_launch_m: number | null;
  /** the launch cable end used, display m (0 when none) */
  launch_m: number | null;
  /** +/- of the distance: the pulse width in meters or the sample spacing */
  plus_minus_m: number | null;
  /** a one-sided stretch the break can be in, display m, with the +/- at each side (absent when it is the plain +/-) */
  range_from_m?: number;
  range_to_m?: number;
  /** the OTDR marked the end here and the trace does not show it: how far the trace shows light, past the launch cable, m (absent for an end the trace shows) */
  light_seen_to_past_launch_m?: number;
  /** reaching rests on what looks like the last light and on nothing better: where that is, past the launch cable, m (absent otherwise). The answer then says "seems to reach" */
  light_shown_to_past_launch_m?: number;
  loss_db: number | null;
  refl_db: number | null;
  confidence: 'high' | 'medium' | 'low';
  /** what kind of answer (break, end_of_fiber, reaches_expected, event_of_concern, marked_fault, no_clear_fault, no_event); null for a position-only pick */
  outcome: FindingOutcome | null;
  /** the first sentences of the explanation: the outcome and where, no verdict or next steps */
  headline: string;
  /** for event_of_concern: the check the event is judged on, its value and limit (dB), over the limit, within the margin */
  /** with an expected length: the light reaches it (null without one) */
  reaches_expected: boolean | null;
  /**
   * with an expected length: reaches, break, or cannot_tell (the trace does not show the far end and it is
   * not a break either; no PASS is given). The one decision every verdict surface reads (src/trace/continuity.ts).
   */
  continuity?: 'reaches' | 'break' | 'cannot_tell';
  concern: { check: 'event loss' | 'reflectance'; value: number; limit: number; over: boolean; marginal: boolean; not_held?: string } | null;
  /** built from tool output; the model's words are in modelNote */
  explanation: string;
  source: 'model' | 'deterministic';
}

export interface AskUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  model_calls: number;
}

export interface AskGrade {
  pass: boolean;
  profile: string;
  summary: string;
}

export interface AskResult {
  answer: string;
  /** the outcome of the deterministic finding the answer is (null when there is none) */
  outcome: FindingOutcome | null;
  /** the answer's first sentences (the outcome and where), for a headline; no verdict or next steps */
  headline: string;
  finding: AskFinding | null;
  /** only when there is no finding because the trace holds no event (outcome no_event): cannot_tell, or reaches when the light is shown to the expected length */
  continuity?: 'reaches' | 'cannot_tell';
  /** The deterministic numbers (the compact find_fault / describe_event result) behind the finding. */
  fault: Record<string, unknown> | null;
  /** Plain next steps for the tech, templated from the finding (never model text). */
  nextSteps: string[];
  /** The pass / fail verdict of the fiber against the default profile (null when it could not be graded). */
  grade: AskGrade | null;
  toolTrace: ToolTraceEntry[];
  model: string | null;
  /** chat / responses: Bedrock Mantle; messages: the Anthropic API */
  api: 'chat' | 'responses' | 'messages' | null;
  usage: AskUsage | null;
  deterministic: boolean;
  fallback: boolean;
  fallbackReason?: string;
  /** the model's own words, NOT checked: shown only as a labelled note, and only when its pick was accepted cleanly */
  modelNote?: string;
  /** true when the model's note was withheld (its pick disagreed, or it had a report rejected) */
  modelNoteWithheld?: boolean;
  /** true when the model's pick disagreed with the deterministic answer (which is then returned first) */
  disagreement?: boolean;
  /** the model's pick when it disagreed; never the primary answer */
  alternative?: AskFinding | null;
  steps: number;
  invalidToolCalls: number;
  rejectedReports: number;
  latencyMs: number;
  warnings: string[];
  traceId: string;
}

// ───────────────────────────── the AI second opinion (advisory) ─────────────────────────────

/**
 * One thing the model pointed at on the trace pictures. The position is the model's approximate reading,
 * snapped by the code to an event or a sample; every number here is the code's (the model writes no
 * distance and no verdict). Never part of /v1/ask, the fault, the verdict or the next steps.
 */
export interface ReviewObservation {
  /** ai-1, ai-2, ... */
  id: string;
  kind: 'unmarked_event' | 'bend' | 'ghost' | 'launch_problem' | 'receive_problem' | 'gainer' | 'noise_floor' | 'dynamic_range' | 'suspicious_splice' | 'other';
  /** display m, snapped by the code */
  x_m: number;
  from_m: number;
  to_m: number;
  /** the event the position snapped to, when it is near one */
  near_event_id: string | null;
  /** the position in the request's unit, marked approximate (src/units.ts) */
  display: string;
  severity: 'info' | 'check' | 'likely';
  confidence: 'low' | 'medium' | 'high';
  /** model text, cleaned: no distances, no units, no verdict words */
  check_next: string;
  rationale: string;
  /** measured by the code at that spot: the event's loss, or a 5-point LSA loss on the samples */
  measured?: { loss_db: number; method: 'event table' | '5-point LSA' };
}

export interface ReviewImage {
  view: 'overview' | 'ends';
  w: number;
  h: number;
  sha256: string;
  /** only when the request asked for include_image */
  png_base64?: string;
}

export interface ReviewResult {
  trace_id: string;
  advisory: true;
  title: 'AI second opinion';
  /** ok: observations; nothing_found: none (or all dropped); declined: the model refused; invalid_output: unusable twice */
  status: 'ok' | 'nothing_found' | 'declined' | 'invalid_output';
  model: string;
  units: 'ft' | 'm';
  observations: ReviewObservation[];
  /** what validation removed: out_of_range, duplicate, over_cap, invalid */
  dropped: { count: number; reasons: Record<string, number> };
  images: ReviewImage[];
  usage: { input_tokens: number; output_tokens: number; model_calls: number };
  latency_ms: number;
  /** Code's words, never the model's: for example that the trace changed while the review was prepared. */
  warnings?: string[];
}
