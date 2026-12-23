/**
 * The Anthropic Messages API driver (AI_PROVIDER=anthropic), with the official `@anthropic-ai/sdk`.
 * Only the request / response mapping lives here; the loop, tool dispatch, step limit, deadline,
 * retries and every check on the answer are runAgent()'s, shared with the Bedrock Mantle drivers.
 *
 * Wire format:
 *  - POST /v1/messages, stateless: the system prompt, the tools and the whole transcript each turn.
 *  - tools are custom tools (`name`, `description`, `input_schema` from the same zod schemas);
 *    tool_choice is `auto` (forced tool choice is refused by current models).
 *  - each assistant turn is appended exactly as returned (thinking blocks and their signatures
 *    included); the transcript is append-only, as the API's preserved-thinking check expects.
 *  - every tool_use of a turn is answered by one user message holding all its tool_result blocks.
 *  - thinking: adaptive; depth from output_config.effort = AGENT_REASONING_EFFORT (low by default,
 *    enough to copy tool results). max_tokens = AGENT_MAX_OUTPUT_TOKENS (thinking included);
 *    stop_reason max_tokens is a truncated turn and gets the shared retry at twice the budget.
 *  - prompt caching: top-level cache_control, so each turn reads the tools, the system prompt and
 *    the earlier turns from the cache.
 *  - stop_reason refusal (or schema_enforcement_failed, or a context overflow) ends the run: its tools are never run, and runAgent
 *    returns the deterministic answer with the reason.
 * SDK retries are off (maxRetries 0); withRetry() in client.ts retries 429, 5xx (529 overloaded
 * included) and connection errors with jitter and Retry-After, inside the run's deadline.
 */
import Anthropic from '@anthropic-ai/sdk';
import { aiEndpointAllowed, type Config } from '../config.js';
import { noRedirectFetch } from './client.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { withBudget, type Driver, type DriverOpts, type ModelCall, type ModelTurn } from './driver.js';

export function createAnthropicClient(config: Config): Anthropic {
  if (!config.ai.apiKey) throw new Error('AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY');
  // api.anthropic.com, a host in AI_ALLOWED_HOSTS, or (outside production) any https host or a test double.
  if (!aiEndpointAllowed(config.ai)) throw new Error('Refusing to call a base URL outside api.anthropic.com and AI_ALLOWED_HOSTS');
  return new Anthropic({
    // Passing the key makes it the client's only credential: no other env variable or profile is read.
    apiKey: config.ai.apiKey,
    baseURL: config.ai.baseUrl,
    fetch: noRedirectFetch,
    timeout: config.ai.timeoutMs,
    maxRetries: 0,
    // ANTHROPIC_LOG cannot turn on the SDK's request logging here.
    logLevel: 'warn',
    defaultHeaders: { 'user-agent': `backscatter-api/${config.version}` },
  });
}

/** The model declined (stop_reason refusal) or the request cannot continue. Not retried. */
export class ModelStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelStopError';
  }
}

const isErrorOutput = (output: string): boolean => {
  try {
    return (JSON.parse(output) as { ok?: unknown })?.ok === false;
  } catch {
    return false;
  }
};

export class AnthropicDriver implements Driver {
  private messages: Anthropic.MessageParam[];
  private readonly tools: Anthropic.Tool[];
  constructor(private o: DriverOpts & { client: Anthropic }) {
    this.messages = [{ role: 'user', content: o.user }];
    this.tools = o.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema }));
  }

  async next(signal: AbortSignal): Promise<ModelTurn> {
    const { msg } = await withBudget(this.o.budget, async (budget) => {
      const msg = await this.o.client.messages.create(
        {
          model: this.o.model,
          max_tokens: budget,
          system: SYSTEM_PROMPT,
          messages: this.messages,
          tools: this.tools,
          tool_choice: { type: 'auto' },
          thinking: { type: 'adaptive' },
          output_config: { effort: this.o.effort },
          cache_control: { type: 'ephemeral' },
        },
        { signal },
      );
      if (msg.stop_reason === 'refusal') throw new ModelStopError('the model declined the request (stop_reason refusal)');
      // (Claude Sonnet 5.6 and Opus 5.6: the output never matched its schema. Discard the turn and run none of its tools)
      if ((msg.stop_reason as string) === 'schema_enforcement_failed') throw new ModelStopError('the model could not write a valid tool call (stop_reason schema_enforcement_failed)');
      if (msg.stop_reason === 'model_context_window_exceeded') throw new ModelStopError('the transcript exceeded the model context window');
      return { msg, truncated: msg.stop_reason === 'max_tokens' };
    });

    const calls: ModelCall[] = [];
    let text = '';
    for (const b of msg.content) {
      if (b.type === 'tool_use') calls.push({ id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) });
      else if (b.type === 'text') text += b.text;
    }
    // Append the turn exactly as returned; never edit or drop earlier turns.
    if (msg.content.length) this.messages.push({ role: 'assistant', content: msg.content as Anthropic.ContentBlockParam[] });
    const u = msg.usage;
    return {
      calls,
      text,
      inputTokens: (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
      outputTokens: u?.output_tokens ?? 0,
    };
  }

  pushToolResults(results: Array<{ id: string; name: string; output: string }>): void {
    if (!results.length) return;
    this.messages.push({
      role: 'user',
      content: results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.output, ...(isErrorOutput(r.output) ? { is_error: true } : {}) })),
    });
  }

  pushUser(text: string): void {
    this.messages.push({ role: 'user', content: text });
  }
}
