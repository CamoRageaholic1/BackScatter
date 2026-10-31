#!/usr/bin/env node
/**
 * bsx: command line for backscatter-api.
 *   bsx analyze <file.sor> [--launch m] [--json]
 *   bsx locate <file.sor> [--route id] [--event n|end|id] [--json]
 *   bsx ask <file.sor> "<note>" [--route id] [--json]
 *   bsx routes [query] [--json]
 *   bsx serve
 *   bsx mcp
 *   bsx eval make|run|baseline|mock [models...] [--api chat|responses] [--provider anthropic] [--limit n] [--filter text]
 *   bsx geojson inspect <file.geojson> | import <file.geojson> --mapping <map.json> [--out dir]
 *   bsx drive login|status|ls
 * Any <file> can also be a Google Drive link or drive:<id> (inside GDRIVE_FOLDER_IDS / GDRIVE_DRIVE_IDS).
 */
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { ask } from './agent/index.js';
import { ConfigError, loadConfig, loadDotEnv, type Config } from './config.js';
import { TraceStore } from './store.js';
import { compactTrace } from './tools/compact.js';
import { defaultDeps } from './tools/deps.js';
import { cleanText, round } from './tools/sanitize.js';
import { allEvents, analyzeBytes, listRoutes, locateEvent, locateFault, makeAnalyzer, ServiceError } from './tools/service.js';
import type { ServiceCtx } from './tools/types.js';
import { templateAnswer } from './agent/deterministic.js';
import { driveRead, importDriveTrace, parseDriveRef } from './drive/index.js';

const USAGE = `bsx: OTDR .sor in, pole and span out.

  bsx analyze <file.sor> [--launch m] [--json]     read and analyze a trace
  bsx locate <file.sor> [--route id] [--event n|end|id] [--json]
                                                   place the fault (or one event) on the as-built
  bsx ask <file.sor> "<note>" [--route id] [--json]
                                                   AI agent when AI_PROVIDER=bedrock_mantle or anthropic, else deterministic
  bsx routes [query] [--json]                      list as-built routes
  bsx serve                                        run the HTTP service (API, web page, MCP at /mcp)
  bsx mcp                                          MCP over stdio (Claude Desktop / Code, mcpo)
  bsx eval make                                    build eval cases from the Backscatter scenarios
  bsx eval baseline                                deterministic locate_fault on every case (no LLM)
  bsx eval mock [--api chat|responses] [--provider anthropic]
                                                   scripted fake model through the real tool loop
  bsx eval run [model ...] [--api chat|responses] [--provider anthropic] [--limit n] [--filter text]
                                                   real models on Bedrock Mantle (EVAL_MODELS or openai.gpt-oss-20b),
                                                   or on the Anthropic API with --provider anthropic (claude-opus-5-5)
  bsx geojson inspect <file.geojson>               list the fields a GIS export (e.g. VETRO) actually has
  bsx geojson import <file.geojson> --mapping <map.json> [--out <ROUTES_DIR>] [--json]
                                                   turn an export into a validated route file
  bsx vetro status|layers|cables [q]|route <cable> [--rev] [--json]|paths <cable>
                                                   VETRO v3 (read-only): check the token, build a route from the live plant
  bsx drive login|status|ls [folder] [--q text]    Google Drive (read-only): sign in, check, list .sor files

  Any <file> above can be a Google Drive link or drive:<id> instead of a path (bsx drive ls lists them).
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
  process.stderr.write(msg.replace(/\s*$/, '') + '\n');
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
  return { ctx: { config, store, deps, owner: 'local' }, config };
}

/** A local path, or when no such file exists, a Google Drive link / drive:<id>. */
function driveRefOf(file: string): string | null {
  return !existsSync(file) && parseDriveRef(file) ? file : null;
}

async function readSor(ctx: ServiceCtx, file: string | undefined, launchM?: number) {
  if (!file) die('Give a .sor file.\n\n' + USAGE);
  if (driveRefOf(file)) return importDriveTrace(ctx, file, { launchM });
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
  const launch = a.flags.launch !== undefined ? Number(a.flags.launch) : undefined;
  const { stored, fault } = await readSor(ctx, a.pos[1], launch);
  if (a.flags.json) return out(JSON.stringify({ id: stored.id, trace: { ...stored.trace, result: undefined }, fault }, null, 2));
  const t = stored.trace;
  const m = t.meta;
  out(compactTrace(stored, fault).summary);
  out('');
  out(`  file      ${cleanText(t.fileName, 80)}  (${stored.size} bytes, sha256 ${stored.sha256.slice(0, 16)})`);
  out(`  settings  ${m.wavelengthNm} nm, ${m.pulseNs} ns, IOR ${m.ior}, range ${num(m.rangeM, 0)} m, ${m.n} points at ${num(m.spacingM, 3)} m`);
  out(`  cable     ${cleanText(m.cableId, 60) || '-'}   fiber ${cleanText(m.fiberId, 40) || '-'}`);
  out(`  A / B     ${cleanText(m.locationA, 60) || '-'} / ${cleanText(m.locationB, 60) || '-'}`);
  const unit = m.mainframe && m.supplier && m.mainframe.startsWith(m.supplier) ? m.mainframe : [m.supplier, m.mainframe].filter(Boolean).join(' ');
  out(`  unit      ${cleanText(unit, 80) || '-'}`);
  out('');
  out('  event       src     type           x m     loss dB  refl dB  flags');
  for (const e of t.events) {
    const mark = fault && fault.event.id === e.id ? ' <- fault' : '';
    out(
      `  ${e.id.padEnd(10)}  ${e.source.padEnd(6)}  ${e.type.padEnd(12)} ${num(e.xM, 1).padStart(9)}  ${num(e.lossDb, 2).padStart(7)}  ${num(e.reflDb, 1).padStart(7)}  ${(e.flags ?? []).join(',')}${mark}`,
    );
  }
  for (const w of t.warnings ?? []) out('  warning: ' + cleanText(w, 200));
}

async function cmdLocate(a: Args) {
  const { ctx } = localCtx();
  const { stored } = await readSor(ctx, a.pos[1]);
  const routeId = typeof a.flags.route === 'string' ? a.flags.route : undefined;
  const ev = a.flags.event;
  if (ev !== undefined && ev !== true) {
    if (!routeId) die('--event needs --route (use `bsx routes` or `bsx locate` without --event first).');
    let eventId = String(ev);
    if (/^\d+$/.test(eventId)) {
      const n = Number(eventId);
      const all = allEvents(stored.trace);
      const hit = all.find((e) => e.source === 'sor' && e.index === n) ?? stored.trace.events[n - 1];
      if (!hit) die(`No event ${n}.`);
      eventId = hit.id;
    }
    const o = await locateEvent(ctx, { traceId: stored.id, routeId, eventId });
    if (a.flags.json) return out(JSON.stringify(o.result, null, 2));
    out(o.result.summary);
    printMath(o.result.corrections, o.result.warnings);
    return;
  }
  const o = await locateFault(ctx, { traceId: stored.id, routeId });
  if (a.flags.json) return out(JSON.stringify({ route_id: o.route.id, fault: o.fault, result: o.result, alternatives: o.alternatives, warnings: o.warnings, confidence: o.confidence }, null, 2));
  out(templateAnswer(o));
  out('');
  out(`  route     ${o.route.id} (${o.routeChoice.how}: ${cleanText(o.routeChoice.why, 120)})`);
  out(`  event     ${o.fault.event.id} ${o.fault.event.type} at ${num(o.fault.event.xM, 1)} m: ${cleanText(o.fault.why, 120)}`);
  out(`  confidence ${o.confidence}`);
  printMath(o.result.corrections, []);
  for (const alt of o.alternatives) {
    const w = alt.result?.where;
    out(`  alternative ${alt.event.id} at ${num(alt.event.xM, 1)} m: ${w ? (w.kind === 'span' ? `${w.spanFrom} to ${w.spanTo}, ${num(w.offsetFt, 0)} ft` : w.structure ?? w.spanFrom) : alt.error}`);
  }
}

function printMath(steps: Array<{ step: string; value: number; unit: string; note: string }>, warnings: string[]) {
  out('');
  out('  math');
  steps.forEach((s, i) => out(`   ${String(i + 1).padStart(2)}. ${s.step}: ${num(s.value, 2)} ${s.unit}${s.note ? `  (${cleanText(s.note, 160)})` : ''}`));
  for (const w of warnings) out('  warning: ' + cleanText(w, 200));
}

async function cmdAsk(a: Args) {
  const { ctx, config } = localCtx();
  const note = a.pos[2] ?? '';
  const { stored } = await readSor(ctx, a.pos[1]);
  const routeId = typeof a.flags.route === 'string' ? a.flags.route : undefined;
  const r = await ask(ctx, { traceId: stored.id, note, routeId });
  if (a.flags.json) return out(JSON.stringify(r, null, 2));
  out(r.answer);
  out('');
  if (r.location) out(`  location  ${r.location.structure && r.location.span_from === r.location.span_to ? 'at ' + r.location.structure : `${r.location.span_from} to ${r.location.span_to}, ${r.location.offset_ft} ft from ${r.location.span_from}`} (${r.location.confidence}, ${r.location.source})`);
  out(r.deterministic ? '  mode      deterministic (AI_PROVIDER=off)' : `  mode      ${r.model} via ${r.api}, ${r.steps} steps, ${r.usage?.total_tokens ?? 0} tokens, ${round(r.latencyMs / 1000, 1)} s${r.fallback ? ', FALLBACK: ' + r.fallbackReason : ''}`);
  for (const t of r.toolTrace) out(`  tool      ${t.step}. ${t.tool} ${t.ok ? 'ok' : 'error: ' + (t.error ?? '')}`);
  for (const w of r.warnings) out('  warning: ' + w);
  void config;
}

async function cmdRoutes(a: Args) {
  const { ctx } = localCtx();
  const routes = await listRoutes(ctx, a.pos[1]);
  if (a.flags.json) return out(JSON.stringify(routes, null, 2));
  for (const p of ctx.deps.providers()) out(`provider ${p.name}: ${p.ready ? 'ready' : 'NOT READY'} (${cleanText(p.status, 120)})`);
  out('');
  for (const r of routes) out(`${r.id.padEnd(28)} ${cleanText(r.name, 70)}  ${num(r.lengthFt, 0)} ft, ${r.structures} structures`);
  if (!routes.length) out('No routes.');
}

async function cmdEval(a: Args) {
  const sub = a.pos[1];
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
    const models = sub === 'run' ? (a.pos.slice(2).length ? a.pos.slice(2) : (process.env.EVAL_MODELS ?? (anthropic ? 'claude-opus-5-5' : 'openai.gpt-oss-20b')).split(',').map((s) => s.trim()).filter(Boolean)) : [];
    const rep = await runEval({ mode: sub === 'run' ? 'agent' : sub, models, casesDir: outDir, api, provider, limit, filter, log: (s) => process.stderr.write(s + '\n') });
    out(rep.markdown);
    out(`\nWrote ${rep.files.join(', ')}`);
    return;
  }
  die('Usage: bsx eval make|baseline|mock|run\n\n' + USAGE);
}

/** JSON from a local file or from Google Drive (a .geojson / .json file inside the configured folders). */
async function readJsonInput(config: Config, file: string): Promise<{ json: unknown; name: string }> {
  if (driveRefOf(file)) {
    const { bytes, file: f } = await driveRead(config, file, { extensions: /\.(geo)?json$/i, what: 'a GeoJSON or JSON file', maxBytes: 200 * 1024 * 1024 });
    try {
      return { json: JSON.parse(new TextDecoder().decode(bytes)), name: f.name };
    } catch (err) {
      die(`${f.name} is not valid JSON: ${(err as Error).message}`);
    }
  }
  return { json: JSON.parse(readFileSync(file, 'utf8')), name: basename(file) };
}

async function cmdGeojson(a: Args): Promise<void> {
  const { inspectGeoJSON, formatInspect, importToFile, importJsonToFile } = await import('./geojson-cli.js');
  const sub = a.pos[1];
  const file = a.pos[2];
  if (!file || (sub !== 'inspect' && sub !== 'import')) die('Usage: bsx geojson inspect <file.geojson> | bsx geojson import <file.geojson> --mapping <map.json> [--out dir]');
  const { config } = localCtx();
  if (sub === 'inspect') {
    const src = await readJsonInput(config, file);
    const r = inspectGeoJSON(src.json, src.name);
    out(a.flags.json ? JSON.stringify(r, null, 2) : formatInspect(r));
    return;
  }
  const mapping = typeof a.flags.mapping === 'string' ? a.flags.mapping : '';
  if (!mapping) die('bsx geojson import needs --mapping <map.json>');
  try {
    const outArg = typeof a.flags.out === 'string' ? a.flags.out : undefined;
    const res = driveRefOf(file) || driveRefOf(mapping)
      ? importJsonToFile((await readJsonInput(config, file)).json, (await readJsonInput(config, mapping)).json, outArg)
      : importToFile(file, mapping, outArg);
    const r = res.route;
    if (a.flags.json) { out(JSON.stringify({ id: r.id, structures: r.structures.length, outFile: res.outFile, warnings: res.warnings }, null, 2)); return; }
    const len = r.structures.reduce((t, s) => t + s.spanFt, 0);
    out(`Imported ${r.id}: ${r.structures.length} structures, ${Math.round(len).toLocaleString('en-US')} ft ground, ${r.aEnd.name} to ${r.bEnd.name}.`);
    if (res.outFile) out(`Wrote ${res.outFile}`);
    else out('Dry run: add --out <ROUTES_DIR> to write the route file.');
    for (const w of res.warnings) out('  warning: ' + w);
  } catch (err) {
    die((err as Error).message);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  loadDotEnv();
  const a = parseArgs(argv);
  const cmd = a.pos[0];
  try {
    switch (cmd) {
      case 'analyze':
        return await cmdAnalyze(a);
      case 'locate':
        return await cmdLocate(a);
      case 'ask':
        return await cmdAsk(a);
      case 'routes':
        return await cmdRoutes(a);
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
      case 'geojson':
        return await cmdGeojson(a);
      case 'drive': {
        const { runDriveCli } = await import('./drive/cli.js');
        const { ctx, config } = localCtx();
        const code = await runDriveCli(a.pos[1], a, { ctx, config, out });
        if (code) process.exitCode = code;
        return;
      }
      case 'vetro': {
        const { runVetroCli } = await import('./plant/vetro-cli.js');
        const code = await runVetroCli(argv.slice(argv.indexOf('vetro') + 1), { out });
        if (code) process.exitCode = code;
        return;
      }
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
    if (err instanceof Error && err.name === 'DriveAuthError') die(err.message);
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
