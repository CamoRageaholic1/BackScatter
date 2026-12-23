import { noEventSeen } from '../tools/finding.js';
import { getStored } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import { deterministicAsk } from './deterministic.js';
import { runAgent, type RunAgentOptions } from './loop.js';
import type { AskResult } from './types.js';

export type { AskResult, AskFinding, ToolTraceEntry } from './types.js';
export { runAgent } from './loop.js';
export { deterministicAsk, templateAnswer } from './deterministic.js';

export interface AskInput {
  traceId: string;
  note: string;
  /** expected length of the fiber past the launch cable, m (the tech's or the records') */
  expectedLengthM?: number;
}

/** /v1/ask and `bsx ask`: the AI agent when AI_PROVIDER=bedrock_mantle or anthropic, otherwise the deterministic answer. */
export async function ask(ctx: ServiceCtx, input: AskInput, opts: RunAgentOptions = {}): Promise<AskResult> {
  // (a trace with no event leaves the model nothing to choose from: the code's answer, and no provider call)
  if ((ctx.config.ai.provider !== 'off' || opts.client) && !noEventSeen((await getStored(ctx, input.traceId)).trace)) return runAgent(ctx, input, opts);
  return deterministicAsk(ctx, { traceId: input.traceId, expectedLengthM: input.expectedLengthM });
}
