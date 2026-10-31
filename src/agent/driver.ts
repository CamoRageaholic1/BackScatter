/**
 * The provider seam. A Driver speaks one wire format (Bedrock Mantle Chat Completions or Responses in
 * loop.ts, the Anthropic Messages API in anthropic.ts) and keeps that provider's transcript. Everything
 * else lives in runAgent() and is shared: tool dispatch and validation, the step limit, the deadline,
 * retries (withRetry), sanitizing, the report checks and the output shape.
 */

export interface ModelCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ModelTurn {
  calls: ModelCall[];
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface Driver {
  next(signal: AbortSignal): Promise<ModelTurn>;
  pushToolResults(results: Array<{ id: string; name: string; output: string }>): void;
  pushUser(text: string): void;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** What every driver gets, whatever the provider. */
export interface DriverOpts {
  model: string;
  tools: ToolSpec[];
  user: string;
  effort: 'low' | 'medium' | 'high';
  budget: number;
}

export class TruncatedError extends Error {
  constructor(readonly budget: number) {
    super(`model output was truncated at ${budget} tokens (reasoning plus answer)`);
    this.name = 'TruncatedError';
  }
}

/** One model turn with a single truncation retry at twice the budget. */
export async function withBudget<T extends { truncated: boolean }>(budget: number, call: (b: number) => Promise<T>): Promise<T> {
  const first = await call(budget);
  if (!first.truncated) return first;
  const bigger = Math.min(65536, budget * 2);
  const second = await call(bigger);
  if (second.truncated) throw new TruncatedError(bigger);
  return second;
}
