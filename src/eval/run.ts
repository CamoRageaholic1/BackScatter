/**
 * Run eval cases through the service and score the finding along the fiber.
 * A case is a hit when both the display distance and the distance past the launch cable of the reported
 * event are within the case's tolM of the truth (max of 10 m, the pulse width in meters, 0.5% of the
 * distance; make-cases.ts). trap-ior cases are scored on the display distance the same way; whether the
 * IOR was flagged is reported, not gated.
 *   mode 'baseline': deterministic find_fault, no LLM (must hit every case, or the report says why)
 *   mode 'mock':     a scripted fake model over a local OpenAI-compatible server (exercises the loop, CI)
 *   mode 'agent':    real models on Bedrock Mantle (needs BEDROCK_API_KEY; the user runs this), or on the
 *                    Anthropic API with provider 'anthropic' (needs ANTHROPIC_API_KEY)
 * provider 'anthropic' runs mock and agent modes over the Anthropic Messages API instead.
 * Gainer flag (reported and gated): the one-way gainer shots (scenario gainer, not from the far end) miss
 * on purpose (a splice hidden by a dissimilar-fiber gainer needs a second end), so each must carry the
 * "Possible gainer" warning at low confidence; any other scenario's case with that warning is a false flag.
 * The gate: every one-way gainer case flagged, every miss is one of them, and no false flags.
 * Reports hit rate, mean |error| m and ft, steps, invalid tool calls, fallbacks, latency and tokens, as JSON
 * and a markdown table in eval/out/.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { createAnthropicClient } from '../agent/anthropic.js';
import { startAnthropicMockServer } from '../agent/anthropicMockServer.js';
import { deterministicAsk } from '../agent/deterministic.js';
import { runAgent } from '../agent/loop.js';
import type { AskResult } from '../agent/types.js';
import { createModelClient } from '../agent/client.js';
import { startMockModelServer } from '../agent/mockServer.js';
import { loadConfig, type Config } from '../config.js';
import { principalFor } from '../principal.js';
import { TraceStore } from '../store.js';
import { MemoryTraceRepo } from '../trace-repo.js';
import { defaultDeps } from '../tools/deps.js';
import { analyzeBytes, makeAnalyzer } from '../tools/service.js';
import type { Deps, ServiceCtx } from '../tools/types.js';
import { DEFAULT_CASES_DIR, makeCases, type EvalCase } from './make-cases.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface CaseResult {
  case: string;
  scenario: string;
  variant: string;
  model: string;
  hit: boolean;
  /** |reported - truth| display distance, m */
  errorM: number | null;
  /** |reported - truth| distance past the launch cable, m */
  pastLaunchErrorM: number | null;
  tolM: number;
  verdict: string;
  /** trap-ior: did the answer or the quality check flag the IOR (reported, not gated) */
  iorFlagged?: boolean;
  where: string;
  expected: string;
  steps: number;
  invalidToolCalls: number;
  fallback: boolean;
  fallbackReason?: string;
  disagreement: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
  trap?: string;
  /** the answer carries the "Possible gainer" warning at low confidence */
  gainerFlagged: boolean;
}

/** The one-way gainer shots: the splice is hidden by a dissimilar-fiber gainer seen from this end. */
export const isOneWayGainerCase = (r: Pick<CaseResult, 'scenario' | 'variant'>) => r.scenario === 'gainer' && r.variant !== 'far-end';
export const GAINER_WARNING = /^Possible gainer at /;

export interface ModelSummary {
  model: string;
  cases: number;
  hits: number;
  hitRate: number;
  meanAbsErrorM: number | null;
  meanAbsErrorFt: number | null;
  meanSteps: number;
  invalidToolCalls: number;
  fallbacks: number;
  disagreements: number;
  errors: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
  meanInputTokens: number;
  meanOutputTokens: number;
  /** one-way gainer cases, and how many carry the gainer warning at low confidence */
  gainerCases: number;
  gainerFlagged: number;
  /** cases outside the gainer scenario that carry the gainer warning */
  falseGainerFlags: string[];
  /** every one-way gainer case flagged, every miss one of them, no false flags */
  gainerGate: boolean;
}

export interface EvalReport {
  mode: 'baseline' | 'mock' | 'agent';
  api: 'chat' | 'responses' | 'messages' | null;
  generated: string;
  summaries: ModelSummary[];
  results: CaseResult[];
  markdown: string;
  files: string[];
}

export interface RunOptions {
  mode: 'baseline' | 'mock' | 'agent';
  models?: string[];
  casesDir?: string;
  outDir?: string;
  api?: 'chat' | 'responses';
  /** bedrock_mantle (default) or anthropic; for agent mode AI_PROVIDER=anthropic in the env also selects it */
  provider?: 'bedrock_mantle' | 'anthropic';
  limit?: number;
  filter?: string;
  env?: Record<string, string | undefined>;
  deps?: Deps;
  write?: boolean;
  log?: (s: string) => void;
}

const M_TO_FT = 1 / 0.3048;

function whereText(f: AskResult['finding']): string {
  if (!f) return '-';
  return `${f.type} ${f.event_id} at ${f.display_m ?? '?'} m (${f.past_launch_m ?? '?'} m past launch)`;
}

function loadCases(dir: string): EvalCase[] {
  const f = join(dir, 'cases.json');
  if (!existsSync(f)) return makeCases({ outDir: dir }).cases;
  return (JSON.parse(readFileSync(f, 'utf8')).cases ?? []) as EvalCase[];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const p95 = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1) + 0.5))];
};
const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

function summarize(model: string, rs: CaseResult[]): ModelSummary {
  const errs = rs.map((r) => r.errorM).filter((v): v is number => v !== null);
  const gainer = rs.filter(isOneWayGainerCase);
  const falseGainerFlags = rs.filter((r) => r.scenario !== 'gainer' && r.gainerFlagged).map((r) => r.case);
  const gainerGate = gainer.every((r) => r.gainerFlagged) && rs.filter((r) => !r.hit).every(isOneWayGainerCase) && falseGainerFlags.length === 0;
  return {
    model,
    cases: rs.length,
    hits: rs.filter((r) => r.hit).length,
    hitRate: rs.length ? rs.filter((r) => r.hit).length / rs.length : 0,
    meanAbsErrorM: errs.length ? Math.round(mean(errs) * 10) / 10 : null,
    meanAbsErrorFt: errs.length ? Math.round(mean(errs) * M_TO_FT) : null,
    meanSteps: Math.round(mean(rs.map((r) => r.steps)) * 10) / 10,
    invalidToolCalls: rs.reduce((a, r) => a + r.invalidToolCalls, 0),
    fallbacks: rs.filter((r) => r.fallback).length,
    disagreements: rs.filter((r) => r.disagreement).length,
    errors: rs.filter((r) => r.error).length,
    meanLatencyMs: Math.round(mean(rs.map((r) => r.latencyMs))),
    p95LatencyMs: Math.round(p95(rs.map((r) => r.latencyMs))),
    meanInputTokens: Math.round(mean(rs.map((r) => r.inputTokens))),
    meanOutputTokens: Math.round(mean(rs.map((r) => r.outputTokens))),
    gainerCases: gainer.length,
    gainerFlagged: gainer.filter((r) => r.gainerFlagged).length,
    falseGainerFlags,
    gainerGate,
  };
}

export function toMarkdown(rep: Omit<EvalReport, 'markdown' | 'files'>): string {
  const lines: string[] = [];
  lines.push(`# Eval: ${rep.mode}${rep.api ? ` (${rep.api} API)` : ''}`);
  lines.push('');
  lines.push(`Generated ${rep.generated}. Hit = the reported event's display distance and its distance past the launch cable are both within the case's tolerance (max of 10 m, the pulse width in meters, 0.5% of the distance).`);
  lines.push('');
  lines.push('Fallbacks: the returned answer is the deterministic one (the model did not finish, or disagreed). Disagreements: the model finished with a different pick, shown only as an alternative.');
  lines.push('');
  lines.push('| model | cases | hit rate | mean abs error m | mean abs error ft | mean steps | invalid tool calls | fallbacks | disagreements | mean latency s | p95 latency s | tokens in / out (mean) |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of rep.summaries) {
    lines.push(
      `| ${s.model} | ${s.cases} | ${(s.hitRate * 100).toFixed(1)}% (${s.hits}/${s.cases}) | ${s.meanAbsErrorM ?? '-'} | ${s.meanAbsErrorFt ?? '-'} | ${s.meanSteps} | ${s.invalidToolCalls} | ${s.fallbacks} | ${s.disagreements} | ${(s.meanLatencyMs / 1000).toFixed(2)} | ${(s.p95LatencyMs / 1000).toFixed(2)} | ${s.meanInputTokens} / ${s.meanOutputTokens} |`,
    );
  }
  lines.push('');
  lines.push('Gainer flag: the one-way gainer shots miss by design (the bad splice is hidden behind a dissimilar-fiber gainer seen from this end); each must say "Possible gainer" at low confidence and send the tech to the other end. Gate: all of them flagged, every miss one of them, no false flags.');
  lines.push('');
  lines.push('| model | one-way gainer cases flagged | false flags (other scenarios) | gate |');
  lines.push('|---|---:|---|:-:|');
  for (const s of rep.summaries) lines.push(`| ${s.model} | ${s.gainerFlagged}/${s.gainerCases} | ${s.falseGainerFlags.length}${s.falseGainerFlags.length ? ': ' + s.falseGainerFlags.join(', ') : ''} | ${s.gainerGate ? 'pass' : 'FAIL'} |`);
  lines.push('');
  lines.push('| case | model | hit | error m | past-launch error m | tol m | reported | truth | steps | fallback | note |');
  lines.push('|---|---|:-:|---:|---:|---:|---|---|---:|:-:|---|');
  for (const r of rep.results) {
    const note = [r.gainerFlagged ? 'gainer flagged' : '', r.trap ? 'trap: ' + r.trap + (r.iorFlagged !== undefined ? (r.iorFlagged ? ' (IOR flagged)' : ' (IOR not flagged)') : '') : '', r.error ? 'error: ' + r.error : '', !r.hit ? r.verdict : '', r.fallbackReason ?? ''].filter(Boolean).join('; ').replace(/\|/g, '/');
    lines.push(`| ${r.case} | ${r.model} | ${r.hit ? 'yes' : 'NO'} | ${r.errorM ?? '-'} | ${r.pastLaunchErrorM ?? '-'} | ${r.tolM} | ${r.where} | ${r.expected} | ${r.steps} | ${r.fallback ? 'yes' : ''} | ${note} |`);
  }
  const misses = rep.results.filter((r) => !r.hit);
  if (rep.mode === 'baseline') {
    lines.push('');
    lines.push(misses.length ? `**${misses.length} baseline miss(es).** Each is listed above with why it missed.` : 'Baseline hit every case.');
  }
  return lines.join('\n') + '\n';
}

export async function runEval(o: RunOptions): Promise<EvalReport> {
  const log = o.log ?? (() => undefined);
  const casesDir = resolve(o.casesDir ?? DEFAULT_CASES_DIR);
  const outDir = resolve(o.outDir ?? join(casesDir, '..'));
  let cases = loadCases(casesDir);
  if (o.filter) cases = cases.filter((c) => c.id.includes(o.filter!) || c.scenario.includes(o.filter!));
  if (o.limit && o.limit > 0) cases = cases.slice(0, o.limit);

  const env = { ...(o.env ?? process.env) };
  let mock: Awaited<ReturnType<typeof startMockModelServer>> | null = null;
  const anthropic = o.provider === 'anthropic' || (o.mode === 'agent' && !o.provider && env.AI_PROVIDER === 'anthropic');
  let models = o.models && o.models.length ? o.models : [anthropic ? 'claude-sonnet-5-5' : 'openai.gpt-oss-20b'];
  if (o.mode === 'mock' && anthropic) {
    mock = await startAnthropicMockServer({ apiKey: 'mock-key' });
    Object.assign(env, { AI_PROVIDER: 'anthropic', ANTHROPIC_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', ANTHROPIC_API_KEY: 'mock-key', ENVIRONMENT: 'development' });
    models = o.models && o.models.length ? o.models : ['mock-good', 'mock-explorer'];
  } else if (o.mode === 'mock') {
    mock = await startMockModelServer({ apiKey: 'mock-key' });
    Object.assign(env, { AI_PROVIDER: 'bedrock_mantle', BEDROCK_MANTLE_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true', BEDROCK_API_KEY: 'mock-key', ENVIRONMENT: 'development' });
    models = o.models && o.models.length ? o.models : ['mock-good', 'mock-explorer'];
  }
  if (o.mode === 'agent' && anthropic) {
    env.AI_PROVIDER = 'anthropic';
    if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_API_KEY_FILE) {
      throw new Error('eval run --provider anthropic needs ANTHROPIC_API_KEY (or ANTHROPIC_API_KEY_FILE). Example:\n  ANTHROPIC_API_KEY=... node dist/src/cli.js eval run --provider anthropic claude-sonnet-5-5');
    }
  } else if (o.mode === 'agent') {
    env.AI_PROVIDER = 'bedrock_mantle';
    if (!env.BEDROCK_API_KEY) {
      throw new Error('eval run needs BEDROCK_API_KEY (a Bedrock API key). Example:\n  BEDROCK_API_KEY=... npx tsx src/cli.ts eval run openai.gpt-oss-20b openai.gpt-oss-120b');
    }
  }
  const config: Config = loadConfig(env, { local: true });
  const api: EvalReport['api'] = anthropic ? 'messages' : (o.api ?? config.ai.api);
  const deps = o.deps ?? defaultDeps(config);
  const store = new TraceStore({ ttlMs: 6 * 3600_000, maxEntries: 10000, maxBytes: 4 * 1024 * 1024 * 1024, persistDir: null, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  const ctx: ServiceCtx = { config, repo: new MemoryTraceRepo(store), deps, principal: principalFor('eval') };
  let client: OpenAI | Anthropic | undefined;
  if (o.mode !== 'baseline') client = anthropic ? createAnthropicClient(config) : createModelClient(config);

  const results: CaseResult[] = [];
  const runModels = o.mode === 'baseline' ? ['deterministic'] : models;
  try {
    for (const model of runModels) {
      for (const c of cases) {
        const e = c.expected;
        const expected = `${e.type} at ${e.displayM} m (${e.pastLaunchM} m past launch)`;
        const row: CaseResult = {
          case: c.id,
          scenario: c.scenario,
          variant: c.variant,
          model,
          hit: false,
          errorM: null,
          pastLaunchErrorM: null,
          tolM: e.tolM,
          verdict: '',
          where: '-',
          expected,
          steps: 0,
          invalidToolCalls: 0,
          fallback: false,
          disagreement: false,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          gainerFlagged: false,
          ...(c.trap ? { trap: c.trap } : {}),
        };
        const t0 = Date.now();
        try {
          const bytes = new Uint8Array(readFileSync(join(casesDir, c.file)));
          const { stored } = await analyzeBytes(ctx, bytes, c.file);
          const r: AskResult =
            o.mode === 'baseline'
              ? await deterministicAsk(ctx, { traceId: stored.id, expectedLengthM: c.expectedLengthM })
              : await runAgent(ctx, { traceId: stored.id, note: c.note, expectedLengthM: c.expectedLengthM }, { client, model, ...(api === 'messages' ? {} : { api }) });
          row.latencyMs = r.latencyMs;
          row.steps = r.steps;
          row.invalidToolCalls = r.invalidToolCalls;
          row.fallback = r.fallback;
          row.disagreement = !!r.disagreement;
          if (r.fallbackReason) row.fallbackReason = r.fallbackReason;
          row.inputTokens = r.usage?.input_tokens ?? 0;
          row.outputTokens = r.usage?.output_tokens ?? 0;
          row.where = whereText(r.finding);
          const f = r.finding;
          if (f && f.display_m !== null && f.past_launch_m !== null) {
            row.errorM = r1(Math.abs(f.display_m - e.displayM));
            row.pastLaunchErrorM = r1(Math.abs(f.past_launch_m - e.pastLaunchM));
            row.hit = row.errorM! <= e.tolM && row.pastLaunchErrorM! <= e.tolM;
            if (!row.hit) {
              row.verdict = row.errorM! > e.tolM ? `display distance off by ${row.errorM} m (tolerance ${e.tolM} m)` : `past-launch distance off by ${row.pastLaunchErrorM} m (tolerance ${e.tolM} m): launch cable ${f.launch_m ?? 0} m used`;
            }
          } else {
            row.verdict = 'no finding';
          }
          row.gainerFlagged = r.warnings.some((w) => GAINER_WARNING.test(w)) && r.finding?.confidence === 'low';
          if (c.variant === 'trap-ior') row.iorFlagged = /\bIOR\b/.test(JSON.stringify([r.warnings, r.nextSteps]));
        } catch (err) {
          row.error = String((err as Error)?.message ?? err).slice(0, 200);
          row.latencyMs = Date.now() - t0;
        }
        results.push(row);
        log(`${model} ${c.id}: ${row.hit ? 'hit' : 'MISS'} ${row.errorM ?? '-'} m ${row.error ?? ''}`);
      }
    }
  } finally {
    store.close();
    if (mock) await mock.close();
    if (!o.deps) await deps.close?.().catch(() => undefined);
  }

  const summaries = runModels.map((m) => summarize(m, results.filter((r) => r.model === m)));
  const base = { mode: o.mode, api: o.mode === 'baseline' ? null : api, generated: new Date().toISOString(), summaries, results };
  const markdown = toMarkdown(base);
  const files: string[] = [];
  if (o.write !== false) {
    mkdirSync(outDir, { recursive: true });
    const stamp = base.generated.replace(/[:.]/g, '-');
    const j = join(outDir, `eval-${o.mode}-${stamp}.json`);
    const md = join(outDir, `eval-${o.mode}-${stamp}.md`);
    writeFileSync(j, JSON.stringify({ ...base }, null, 2));
    writeFileSync(md, markdown);
    writeFileSync(join(outDir, `latest-${o.mode}.md`), markdown);
    writeFileSync(join(outDir, `latest-${o.mode}.json`), JSON.stringify({ ...base }, null, 2));
    files.push(j, md);
  }
  return { ...base, markdown, files };
}
