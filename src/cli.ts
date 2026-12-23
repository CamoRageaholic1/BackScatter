#!/usr/bin/env node
/**
 * bsx: command line for backscatter-api.
 *   bsx analyze <file.sor> [--launch m] [--units ft|m] [--json]
 *   bsx ask <file.sor> "<note>" [--expected m] [--launch m] [--units ft|m] [--json]
 *   bsx plot <file.sor> [--view overview|ends|both] [--out file.png] [--expected m] [--launch m]
 *   bsx review <file.sor> [--expected m] [--launch m] [--model id] [--units ft|m] [--json]
 *   bsx serve
 *   bsx mcp
 *   bsx eval make|run|baseline|mock [models...] [--api chat|responses] [--provider anthropic] [--limit n] [--filter text]
 *   bsx eval review mock|run [models...] [--limit n]
 *   bsx db migrate|status
 *   bsx stats usage|outcomes [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group day|week|month] [--by org|person|wavelength|pulse]
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { ask } from './agent/index.js';
import { ConfigError, loadConfig, loadDotEnv, type Config } from './config.js';
import { principalFor } from './principal.js';
import { TraceStore } from './store.js';
import { MemoryTraceRepo } from './trace-repo.js';
import { compactTrace } from './tools/compact.js';
import { defaultDeps } from './tools/deps.js';
import { cleanText, round } from './tools/sanitize.js';
import { analyzeBytes, launchOf, makeAnalyzer, ServiceError } from './tools/service.js';
import type { ServiceCtx } from './tools/types.js';
import { badUnitsMessage, currentUnits, distNum, fmtDist, parseUnits, reunitText, withUnits, type Units } from './units.js';

const USAGE = `bsx: OTDR .sor in, the fault along the fiber out.

  bsx analyze <file.sor> [--launch m] [--units ft|m] [--json]
                                                   read and analyze a trace
  bsx ask <file.sor> "<note>" [--expected m] [--launch m] [--units ft|m] [--json]
                                                   where the fault is along the fiber: the AI agent when
                                                   AI_PROVIDER=bedrock_mantle or anthropic, else deterministic
                                                   (--expected: fiber length past the launch cable, --launch:
                                                   launch cable length; both in meters)
  bsx plot <file.sor> [--view overview|ends|both] [--out file.png] [--expected m] [--launch m]
                                                   the trace as a PNG picture (deterministic): the overview
                                                   (1536x768) or the two ends zoomed (1536x384); --out defaults
                                                   to <file>-<view>.png next to the trace
  bsx review <file.sor> [--expected m] [--launch m] [--model id] [--units ft|m] [--json]
                                                   AI second opinion on the pictures (advisory; needs
                                                   AI_PROVIDER=anthropic and REVIEW_ENABLED=true)
  --units ft|m                                     feet or meters for the distances in the text (default
                                                   DEFAULT_UNITS, feet unless changed); --json numbers stay in meters
  bsx serve                                        run the HTTP service (API, web page, MCP at /mcp)
  bsx mcp                                          MCP over stdio (Claude Desktop / Code, mcpo)
  bsx eval make                                    build eval cases from the Backscatter scenarios
  bsx eval baseline                                deterministic find_fault on every case (no LLM)
  bsx eval mock [--api chat|responses] [--provider anthropic]
                                                   scripted fake model through the real tool loop
  bsx eval run [model ...] [--api chat|responses] [--provider anthropic] [--limit n] [--filter text]
                                                   real models on Bedrock Mantle (EVAL_MODELS or openai.gpt-oss-20b),
                                                   or on the Anthropic API with --provider anthropic (claude-sonnet-5-6)
  bsx eval review mock                             the AI second opinion against scripted adversarial models
  bsx eval review run [model ...] [--limit n]      the AI second opinion on seeded and clean traces, real models
                                                   on the Anthropic API (default claude-sonnet-5-6 claude-opus-5-6)
  bsx db migrate                                   apply the pending database migrations (DATABASE_URL, with the
                                                   role that owns the schema); run once per release, as its own job
  bsx db status                                    list the pending migrations; exits 1 while one is pending
  bsx stats usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group day|week|month] [--by org|person]
                                                   the usage counts from the database (DATABASE_URL), as JSON: the
                                                   same as GET /v1/admin/stats/usage, for the no-key modes, which
                                                   have no admin (default: the last 30 days, per day, organization)
  bsx stats outcomes [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--by wavelength|pulse]
                                                   the answers given per wavelength or pulse width, as JSON
`;

interface Args {
  pos: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (['json', 'help', 'verbose'].includes(k)) flags[k] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function die(msg: string, code = 1): never {
  process.stderr.write(msg.trimEnd() + '\n');
  process.exit(code);
}

function localCtx(): { ctx: ServiceCtx; config: Config } {
  let config: Config;
  try {
    config = loadConfig(process.env, { local: true });
  } catch (err) {
    if (err instanceof ConfigError) die(err.message, 2);
    throw err;
  }
  const deps = defaultDeps(config);
  const store = new TraceStore({ ttlMs: config.traceTtlMs, maxEntries: 50, maxBytes: config.traceMaxBytes, persistDir: null, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  return { ctx: { config, repo: new MemoryTraceRepo(store), deps, principal: principalFor('local') }, config };
}

/** The unit for the text this command prints: --units, else DEFAULT_UNITS. */
function unitsOf(a: Args, config: Config): Units {
  if (a.flags.units === undefined) return config.defaultUnits;
  const u = parseUnits(a.flags.units);
  if (!u) die('--' + badUnitsMessage(a.flags.units), 2);
  return u;
}

async function readSor(ctx: ServiceCtx, file: string | undefined, launchM?: number) {
  if (!file) die('Give a .sor file.\n\n' + USAGE);
  let st;
  try {
    st = statSync(file);
  } catch {
    die(`No such file: ${file}`);
  }
  if (!st.isFile()) die(`Not a file: ${file}`);
  if (st.size > ctx.config.maxUploadBytes) die(`File is larger than MAX_UPLOAD_MB (${ctx.config.maxUploadMb} MB).`);
  return analyzeBytes(ctx, new Uint8Array(readFileSync(file)), basename(file), { launchM });
}

const out = (s: string): void => {
  process.stdout.write(s + '\n');
};
const num = (v: unknown, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? String(round(v, d)) : '-');

async function cmdAnalyze(a: Args) {
  const { ctx } = localCtx();
  return withUnits(unitsOf(a, ctx.config), () => analyzeCommand(a, ctx));
}

async function analyzeCommand(a: Args, ctx: ServiceCtx) {
  const launch = a.flags.launch !== undefined ? Number(a.flags.launch) : undefined;
  const { stored, fault } = await readSor(ctx, a.pos[1], launch);
  if (a.flags.json) return out(JSON.stringify({ id: stored.id, trace: { ...stored.trace, result: undefined }, fault }, null, 2));
  const t = stored.trace;
  const m = t.meta;
  out(compactTrace(stored, fault).summary);
  out('');
  out(`  file      ${cleanText(t.fileName, 80)}  (${stored.size} bytes, sha256 ${stored.sha256.slice(0, 16)})`);
  out(`  settings  ${m.wavelengthNm} nm, ${m.pulseNs} ns, IOR ${m.ior}, range ${fmtDist(m.rangeM)}, ${m.n} points at ${fmtDist(m.spacingM)}`);
  out(`  cable     ${cleanText(m.cableId, 60) || '-'}   fiber ${cleanText(m.fiberId, 40) || '-'}`);
  out(`  A / B     ${cleanText(m.locationA, 60) || '-'} / ${cleanText(m.locationB, 60) || '-'}`);
  const unit = m.mainframe && m.supplier && m.mainframe.startsWith(m.supplier) ? m.mainframe : [m.supplier, m.mainframe].filter(Boolean).join(' ');
  out(`  unit      ${cleanText(unit, 80) || '-'}`);
  out('');
  out(`  event       src     type           x ${currentUnits()}     loss dB  refl dB  flags`);
  for (const e of t.events) {
    const mark = fault && fault.event.id === e.id ? ' <- fault' : '';
    out(
      `  ${e.id.padEnd(10)}  ${e.source.padEnd(6)}  ${e.type.padEnd(12)} ${String(distNum(e.xM, 1)).padStart(9)}  ${num(e.lossDb, 2).padStart(7)}  ${num(e.reflDb, 1).padStart(7)}  ${(e.flags ?? []).join(',')}${mark}`,
    );
  }
  for (const w of t.warnings ?? []) out('  warning: ' + cleanText(reunitText(w), 200));
}

async function cmdAsk(a: Args) {
  const { ctx, config } = localCtx();
  return withUnits(unitsOf(a, config), () => askCommand(a, ctx, config));
}

async function askCommand(a: Args, ctx: ServiceCtx, config: Config) {
  const note = a.pos[2] ?? '';
  const launch = a.flags.launch !== undefined ? Number(a.flags.launch) : undefined;
  const expected = a.flags.expected !== undefined ? Number(a.flags.expected) : undefined;
  if (expected !== undefined && !(Number.isFinite(expected) && expected > 0)) die('--expected must be the fiber length past the launch cable, in meters.');
  const { stored } = await readSor(ctx, a.pos[1], launch);
  const r = await ask(ctx, { traceId: stored.id, note, expectedLengthM: expected });
  if (a.flags.json) return out(JSON.stringify(r, null, 2));
  out(r.answer);
  out('');
  const f = r.finding;
  if (f) out(`  finding   ${f.type} event ${f.event_id} at ${fmtDist(f.display_m, true)} on the OTDR, ${fmtDist(f.past_launch_m, true)} past the launch (${typeof f.light_seen_to_past_launch_m === 'number' ? `marked by the OTDR; the trace shows light only to ${fmtDist(f.light_seen_to_past_launch_m, true)}` : `+/- ${fmtDist(f.plus_minus_m)}`})${typeof f.range_from_m === 'number' && typeof f.range_to_m === 'number' ? `, may be anywhere from ${fmtDist(f.range_from_m, true)} to ${fmtDist(f.range_to_m, true)} on the OTDR` : ''} (${f.confidence}, ${f.source})`);
  if (r.grade) out(`  verdict   ${r.grade.pass ? 'PASS' : 'FAIL'} (${cleanText(r.grade.profile, 80)})`);
  for (const s of r.nextSteps) out('  next      ' + s);
  out(r.deterministic ? `  mode      deterministic (${config.ai.provider === 'off' ? 'AI_PROVIDER=off' : 'the AI was not asked'})` : `  mode      ${r.model} via ${r.api}, ${r.steps} steps, ${r.usage?.total_tokens ?? 0} tokens, ${round(r.latencyMs / 1000, 1)} s${r.fallback ? ', FALLBACK: ' + r.fallbackReason : ''}`);
  for (const t of r.toolTrace) out(`  tool      ${t.step}. ${t.tool} ${t.ok ? 'ok' : 'error: ' + (t.error ?? '')}`);
  for (const w of r.warnings) out('  warning: ' + w);
}

async function cmdPlot(a: Args) {
  const { ctx } = localCtx();
  return withUnits(unitsOf(a, ctx.config), async () => {
    const launch = a.flags.launch !== undefined ? Number(a.flags.launch) : undefined;
    const expected = a.flags.expected !== undefined ? Number(a.flags.expected) : undefined;
    if (expected !== undefined && !(Number.isFinite(expected) && expected > 0)) die('--expected must be the fiber length past the launch cable, in meters.');
    const view = a.flags.view === undefined ? 'overview' : String(a.flags.view);
    if (!['overview', 'ends', 'both'].includes(view)) die('--view must be overview, ends or both.');
    const file = a.pos[1];
    const { stored } = await readSor(ctx, file, launch);
    const { tracePlot } = await import('./tools/plot.js');
    const views = view === 'both' ? (['overview', 'ends'] as const) : ([view as 'overview' | 'ends'] as const);
    for (const v of views) {
      const { image } = await tracePlot(ctx, stored.id, v, expected);
      const dest = typeof a.flags.out === 'string' && views.length === 1 ? a.flags.out : String(file).replace(/\.sor$/i, '') + `-${v}.png`;
      writeFileSync(dest, image.png);
      out(`${dest}  ${image.w} x ${image.h} PNG, ${image.png.length} bytes, sha256 ${image.sha256.slice(0, 16)}`);
    }
  });
}

async function cmdReview(a: Args) {
  const { ctx, config } = localCtx();
  return withUnits(unitsOf(a, config), async () => {
    const launch = a.flags.launch !== undefined ? Number(a.flags.launch) : undefined;
    const expected = a.flags.expected !== undefined ? Number(a.flags.expected) : undefined;
    if (expected !== undefined && !(Number.isFinite(expected) && expected > 0)) die('--expected must be the fiber length past the launch cable, in meters.');
    const { stored } = await readSor(ctx, a.pos[1], launch);
    const { reviewTrace, reviewWhereText } = await import('./agent/review.js');
    const launchM = launchOf(stored.trace);
    const r = await reviewTrace(ctx, { traceId: stored.id, expectedLengthM: expected }, typeof a.flags.model === 'string' ? { model: a.flags.model } : {});
    if (a.flags.json) return out(JSON.stringify(r, null, 2));
    out(`AI second opinion (advisory: it does not change the fault, the verdict or the next steps). ${r.model}, ${r.status}.`);
    for (const o of r.observations) {
      out(`  ${o.id.padEnd(5)} ${o.kind.replace(/_/g, ' ').padEnd(18)} ${reviewWhereText(o, launchM)}${o.near_event_id ? `, at ${o.near_event_id}` : ''}  [${o.severity}, ${o.confidence} confidence]${o.measured ? `  measured ${o.measured.loss_db} dB (${o.measured.method})` : ''}`);
      out(`        ${o.rationale}`);
      out(`        next: ${o.check_next}`);
    }
    if (!r.observations.length) out('  Nothing stood out to the AI.');
    if (r.dropped.count) out(`  dropped ${r.dropped.count}: ${Object.entries(r.dropped.reasons).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    out(`  ${r.usage.model_calls} call(s), ${r.usage.input_tokens} tokens in, ${r.usage.output_tokens} out, ${round(r.latency_ms / 1000, 1)} s`);
  });
}

/** `bsx db migrate|status`: only the connection is read (DATABASE_URL or DATABASE_URL_FILE and the DB_* settings). */
async function cmdDb(a: Args): Promise<void> {
  const sub = a.pos[1];
  if (sub !== 'migrate' && sub !== 'status') die('usage: bsx db migrate|status', 2);
  let config: Config;
  try {
    config = loadConfig(process.env, { local: true });
  } catch (err) {
    if (err instanceof ConfigError) die(err.message, 2);
    throw err;
  }
  if (!config.database) die('bsx db needs DATABASE_URL (or DATABASE_URL_FILE): the database to migrate.', 2);
  const { DbError, openPgDb } = await import('./db/db.js');
  const { migrate, MigrationError, pendingMigrations } = await import('./db/migrate.js');
  // Its own timeouts: a migration statement may run far longer than a request's (src/db/db.ts, MIGRATE_STATEMENT_TIMEOUT_MS).
  const db = openPgDb(config.database, (m) => process.stderr.write(m + '\n'), 'migrate');
  try {
    if (sub === 'migrate') {
      const r = await migrate(db);
      out(r.applied.length ? `Applied migration${r.applied.length === 1 ? '' : 's'} ${r.applied.join(', ')}; the schema is at ${r.current}.` : `Nothing to apply; the schema is at ${r.current}.`);
    } else {
      const pending = await pendingMigrations(db);
      if (!pending.length) out('The schema is up to date.');
      else {
        out(`${pending.length} pending: ${pending.map((m) => `${m.version} (${m.name})`).join(', ')}. Run "bsx db migrate".`);
        process.exitCode = 1;
      }
    }
  } catch (err) {
    // Never the connection string: a database error carries only its SQLSTATE (src/db/db.ts).
    if (err instanceof DbError || err instanceof MigrationError) die(err.message);
    throw err;
  } finally {
    await db.close();
  }
}

/**
 * `bsx stats usage|outcomes`: the usage statistics (src/db/usage.ts) read from the database, the same rows the admin routes
 * give. The way to read them in the no-key modes (AUTH_MODE=local or lan), where nobody holds the admin scope: whoever can
 * run this has the database's connection string already. Read only: it never migrates and never creates the organization.
 */
async function cmdStats(a: Args): Promise<void> {
  const sub = a.pos[1];
  const usageHelp = 'usage: bsx stats usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--group day|week|month] [--by org|person]\n       bsx stats outcomes [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--by wavelength|pulse]';
  if (sub !== 'usage' && sub !== 'outcomes') die(usageHelp, 2);
  const flag = (k: string): string | undefined => {
    const v = a.flags[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') die(`--${k} needs a value.\n${usageHelp}`, 2);
    return v;
  };
  const group = flag('group') ?? 'day';
  const by = flag('by') ?? (sub === 'usage' ? 'org' : 'wavelength');
  if (!['day', 'week', 'month'].includes(group)) die('--group must be day, week or month', 2);
  if (sub === 'usage' ? !['org', 'person'].includes(by) : !['wavelength', 'pulse'].includes(by)) die(sub === 'usage' ? '--by must be org or person' : '--by must be wavelength or pulse', 2);
  let config: Config;
  try {
    config = loadConfig(process.env, { local: true });
  } catch (err) {
    if (err instanceof ConfigError) die(err.message, 2);
    throw err;
  }
  if (!config.database) die('bsx stats needs DATABASE_URL (or DATABASE_URL_FILE): the database the service counts its use in.', 2);
  const d = config.database;
  if (sub === 'usage' && by === 'person' && !d.statsPerPerson) die('Usage statistics are kept for the organization only (STATS_PER_PERSON=false), so they cannot be split by person.', 2);
  const { DbError, openPgDb } = await import('./db/db.js');
  const { findOrg, outcomeCounts, usageCounts, usageWindow } = await import('./db/usage.js');
  const w = usageWindow(flag('from'), flag('to'), d.statsDailyDays);
  if ('error' in w) die(w.error, 2);
  const db = openPgDb(d, (m) => process.stderr.write(m + '\n'));
  try {
    const orgId = await findOrg(db, d.orgSlug);
    if (!orgId) die(`This database has no organization "${d.orgSlug}" (ORG_SLUG): nothing has been counted for it.`);
    const rows = sub === 'usage' ? await usageCounts(db, orgId, { ...w, group: group as 'day' | 'week' | 'month', by: by as 'org' | 'person' }) : await outcomeCounts(db, orgId, { ...w, by: by as 'wavelength' | 'pulse' });
    out(JSON.stringify(sub === 'usage' ? { from: w.from, to: w.to, group, by, rows } : { from: w.from, to: w.to, by, rows }, null, 2));
  } catch (err) {
    // Never the connection string: a database error carries only its SQLSTATE (src/db/db.ts).
    if (err instanceof DbError) die(err.message);
    throw err;
  } finally {
    await db.close();
  }
}

async function cmdEval(a: Args) {
  const sub = a.pos[1];
  if (sub === 'review') {
    const mode = a.pos[2];
    if (mode !== 'mock' && mode !== 'run') die('Usage: bsx eval review mock|run [models...]\n\n' + USAGE);
    const { runReviewEval } = await import('./eval/review.js');
    const limit = typeof a.flags.limit === 'string' ? Number(a.flags.limit) : undefined;
    const rep = await runReviewEval({ mode, models: a.pos.slice(3), limit, outDir: typeof a.flags.out === 'string' ? a.flags.out : undefined, log: (s) => process.stderr.write(s + '\n') });
    out(rep.markdown);
    if (rep.files.length) out(`\nWrote ${rep.files.join(', ')}`);
    if (!rep.pass) {
      process.stderr.write(`Review eval bar FAILED: ${rep.failures.join('; ')}\n`);
      process.exitCode = 1;
    }
    return;
  }
  const { makeCases } = await import('./eval/make-cases.js');
  const { runEval } = await import('./eval/run.js');
  const outDir = typeof a.flags.out === 'string' ? a.flags.out : undefined;
  const api = a.flags.api === 'responses' ? 'responses' : a.flags.api === 'chat' ? 'chat' : undefined;
  const provider = a.flags.provider === 'anthropic' ? 'anthropic' : a.flags.provider === 'bedrock_mantle' ? 'bedrock_mantle' : undefined;
  if (a.flags.provider !== undefined && !provider) die('--provider must be bedrock_mantle or anthropic');
  const limit = typeof a.flags.limit === 'string' ? Number(a.flags.limit) : undefined;
  const filter = typeof a.flags.filter === 'string' ? a.flags.filter : undefined;
  if (sub === 'make') {
    const r = makeCases({ outDir });
    out(`Wrote ${r.cases.length} cases to ${r.dir}`);
    return;
  }
  if (sub === 'baseline' || sub === 'mock' || sub === 'run') {
    const anthropic = provider === 'anthropic' || (!provider && process.env.AI_PROVIDER === 'anthropic');
    const models = sub === 'run' ? (a.pos.slice(2).length ? a.pos.slice(2) : (process.env.EVAL_MODELS ?? (anthropic ? 'claude-sonnet-5-6' : 'openai.gpt-oss-20b')).split(',').map((s) => s.trim()).filter(Boolean)) : [];
    const rep = await runEval({ mode: sub === 'run' ? 'agent' : sub, models, casesDir: outDir, api, provider, limit, filter, log: (s) => process.stderr.write(s + '\n') });
    out(rep.markdown);
    out(`\nWrote ${rep.files.join(', ')}`);
    // The gainer gate fails the command for the deterministic baseline and the well-behaved mock.
    const gated = rep.summaries.filter((s) => s.model === 'deterministic' || s.model === 'mock-good');
    if (gated.some((s) => !s.gainerGate)) {
      process.stderr.write(`Gainer gate FAILED for ${gated.filter((s) => !s.gainerGate).map((s) => s.model).join(', ')}\n`);
      process.exitCode = 1;
    }
    return;
  }
  die('Usage: bsx eval make|baseline|mock|run\n\n' + USAGE);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  loadDotEnv();
  const a = parseArgs(argv);
  const cmd = a.pos[0];
  try {
    switch (cmd) {
      case 'analyze':
        return await cmdAnalyze(a);
      case 'ask':
        return await cmdAsk(a);
      case 'plot':
        return await cmdPlot(a);
      case 'review':
        return await cmdReview(a);
      case 'serve': {
        const { serve } = await import('./http/main.js');
        return await serve();
      }
      case 'mcp': {
        const { runStdio } = await import('./mcp/main.js');
        return await runStdio();
      }
      case 'eval':
        return await cmdEval(a);
      case 'db':
        return await cmdDb(a);
      case 'stats':
        return await cmdStats(a);
      case undefined:
      case 'help':
        out(USAGE);
        return;
      default:
        if (a.flags.help) return out(USAGE);
        die(`Unknown command "${cleanText(cmd, 40)}".\n\n` + USAGE);
    }
  } catch (err) {
    if (err instanceof ServiceError) die(`${err.code}: ${err.message}`);
    if (err instanceof ConfigError) die(err.message, 2);
    throw err;
  }
}

function isEntryPoint(metaUrl: string): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

const isMain = isEntryPoint(import.meta.url);
if (isMain) {
  main().catch((err) => die('bsx failed: ' + ((err as Error)?.stack ?? String(err))));
}
