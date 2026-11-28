/** Run the HTTP service (REST API + web page + MCP over Streamable HTTP). */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig, loadDotEnv } from '../config.js';
import { defaultDeps } from '../tools/deps.js';
import { buildApp } from './app.js';
import { logStartupNotices } from './startup.js';
import { installSignalHandlers } from './shutdown.js';

export async function serve(): Promise<void> {
  loadDotEnv();
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(err.message + '\n');
      process.exit(2);
    }
    throw err;
  }
  const deps = defaultDeps(config);
  const app = await buildApp({ config, deps });
  // SIGTERM / SIGINT: stop taking requests, let running ones finish, end what is left at SHUTDOWN_DEADLINE_MS, close the
  // pool, exit; a second signal exits at once. SIGHUP reopens the audit file. See src/http/shutdown.ts.
  installSignalHandlers(app, deps, { deadlineMs: config.shutdownDeadlineMs, auditFile: !!config.auditLog });
  await app.listen({ port: config.port, host: config.host });
  logStartupNotices(app.log, config);
  app.log.info(
    { version: config.version, environment: config.environment, auth: config.auth.mode, ai: config.ai.provider, persist: config.persistDir ? 'disk' : 'memory' },
    'backscatter-api listening',
  );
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
  serve().catch((err) => {
    process.stderr.write('failed to start: ' + ((err as Error)?.message ?? String(err)) + '\n');
    process.exit(1);
  });
}
