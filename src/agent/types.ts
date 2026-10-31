export interface ToolTraceEntry {
  step: number;
  tool: string;
  args: string;
  ok: boolean;
  ms: number;
  summary: string;
  error?: string;
}

export interface AskLocation {
  route_id: string;
  span_from: string;
  span_to: string;
  offset_ft: number;
  structure?: string;
  ground_ft: number | null;
  confidence: 'high' | 'medium' | 'low';
  explanation: string;
  source: 'model' | 'deterministic';
}

export interface AskUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  model_calls: number;
}

export interface AskResult {
  answer: string;
  location: AskLocation | null;
  /** The deterministic numbers (compact locate answer) behind the location. */
  locate: Record<string, unknown> | null;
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
  alternative?: AskLocation | null;
  steps: number;
  invalidToolCalls: number;
  rejectedReports: number;
  latencyMs: number;
  warnings: string[];
  traceId: string;
  routeId: string | null;
}
