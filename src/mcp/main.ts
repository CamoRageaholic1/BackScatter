/**
 * MCP over stdio, for Claude Desktop / Claude Code and for mcpo (Open WebUI).
 * stdout carries the protocol; every log line goes to stderr. No network listener is opened.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, loadDotEnv, ConfigError } from '../config.js';
import { principalFor } from '../principal.js';
import { TraceStore } from '../store.js';
import { MemoryTraceRepo } from '../trace-repo.js';
import { defaultDeps } from '../tools/deps.js';
import { makeAnalyzer } from '../tools/service.js';
import { createMcpServer } from './server.js';

export async function runStdio(): Promise<void> {
  loadDotEnv();
  let config;
  try {
    config = loadConfig(process.env, { local: true });
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(err.message + '\n');
      process.exit(2);
    }
    throw err;
  }
  const deps = defaultDeps(config);
  const repo = new MemoryTraceRepo(
    new TraceStore({
      ttlMs: config.traceTtlMs,
      maxEntries: config.traceMax,
      maxBytes: config.traceMaxBytes,
      persistDir: config.persistDir,
      analyze: makeAnalyzer(deps),
      analyzeAsync: deps.analyzeAsync ? (bytes, info) => deps.analyzeAsync!(bytes, info) : null,
    }),
  );
  const server = createMcpServer({ config, repo, deps, principal: principalFor('local'), fileAccess: !!config.mcpFileRoot });
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    await repo.close();
    await deps.close?.().catch(() => undefined);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('end', () => void shutdown());
  await server.connect(transport);
  process.stderr.write(`backscatter MCP (stdio) ready, v${config.version}${config.mcpFileRoot ? ', file root set' : ''}\n`);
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
  runStdio().catch((err) => {
    process.stderr.write('MCP server failed: ' + ((err as Error)?.message ?? String(err)) + '\n');
    process.exit(1);
  });
}
