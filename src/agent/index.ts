import type { ServiceCtx } from '../tools/types.js';
import { deterministicAsk } from './deterministic.js';
import { runAgent, type RunAgentOptions } from './loop.js';
import type { AskResult } from './types.js';

export type { AskResult, AskLocation, ToolTraceEntry } from './types.js';
export { runAgent } from './loop.js';
export { deterministicAsk, templateAnswer } from './deterministic.js';

/** /v1/ask and `bsx ask`: the AI agent when AI_PROVIDER=bedrock_mantle or anthropic, otherwise the deterministic answer. */
export async function ask(ctx: ServiceCtx, input: { traceId: string; note: string; routeId?: string }, opts: RunAgentOptions = {}): Promise<AskResult> {
  if (ctx.config.ai.provider !== 'off' || opts.client) return runAgent(ctx, input, opts);
  return deterministicAsk(ctx, { traceId: input.traceId, routeId: input.routeId });
}
