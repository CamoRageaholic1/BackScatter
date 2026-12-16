/**
 * What the service says about itself once, when it starts: the host the model client talks to, and every
 * protection that this configuration switches off. One line each, so a log search for "PROTECTION OFF" finds all of
 * them. Nothing here is a secret: host names and setting names only, never a URL path, a key or a token.
 */
import { isLoopbackHost, type Config } from '../config.js';

export interface StartupNotice {
  level: 'info' | 'warn';
  msg: string;
}

const off = (what: string): StartupNotice => ({ level: 'warn', msg: `PROTECTION OFF: ${what}` });

export function startupNotices(config: Config): StartupNotice[] {
  const out: StartupNotice[] = [];
  const bound = !isLoopbackHost(config.host);

  if (config.ai.provider !== 'off') {
    let host = 'unknown';
    try {
      host = new URL(config.ai.baseUrl).host;
    } catch {
      /* the config check already refused an unusable address */
    }
    const extra = config.ai.allowedHosts.length ? `; AI_ALLOWED_HOSTS names ${config.ai.allowedHosts.join(', ')}` : '';
    out.push({ level: 'info', msg: `AI endpoint: ${config.ai.provider} at ${host}${extra}` });
  }

  const mode = config.auth.mode;
  if (mode === 'disabled') {
    out.push(off(`AUTH_MODE=disabled: no sign-in at all, every request is accepted${bound ? ` on HOST=${config.host}` : ' (loopback only)'}`));
    if (config.allowInsecure) out.push(off('ALLOW_INSECURE=true: the Host-name check is skipped, so a web page on another site can reach this service through DNS rebinding'));
  } else if (config.allowInsecure) {
    out.push({ level: 'warn', msg: 'ALLOW_INSECURE=true is set but changes nothing with this AUTH_MODE; remove it' });
  }
  if (mode === 'local' && bound) {
    // Not a warning: every container is bound to 0.0.0.0 and the safe setup (Compose) looks the same as the unsafe one
    // (docker run -p 8080:8080) from in here, so a warning would be on every start and be learned and ignored.
    out.push({ level: 'info', msg: `AUTH_MODE=local is bound to HOST=${config.host} and accepts any peer on a private network address. Check how the container's port is published: it must be 127.0.0.1:8080:8080 (Compose does that); with -p 8080:8080 any device on your network can use it with no key. See docs/auth.md` });
  }
  if (mode === 'lan') {
    out.push(off(`AUTH_MODE=lan: no sign-in; any device on a private network that opens ${config.auth.lanHosts.join(' or ')} can use every scope, including the AI features`));
  }
  if (mode === 'proxy' && config.trustProxy === false) {
    out.push({ level: 'warn', msg: 'AUTH_MODE=proxy without TRUST_PROXY: every request seems to come from the proxy\'s own address, so the failed sign-in throttle and the no-key limits treat every client as one, and the audit log records the proxy\'s address. Set TRUST_PROXY to the number of proxies in front (1 behind one load balancer) or their address range' });
  }
  const alb = config.auth.gate?.alb;
  if (alb && !alb.issuers.length) out.push(off('AUTH_ALB_ISSUER is not set: the ALB token\'s identity provider is not checked'));
  if (alb && !alb.clients.length) out.push(off('AUTH_ALB_CLIENT_ID is not set: the ALB token\'s sign-in client is not checked'));
  if (config.testEndpoints) out.push(off('AUTH_KEYS_URL: sign-in keys come from a test double instead of the gate vendor'));

  if (config.shutdownDeadlineMs < config.longestRequestMs) {
    out.push({ level: 'warn', msg: `SHUTDOWN_DEADLINE_MS=${config.shutdownDeadlineMs} is below the longest request (${config.longestRequestMs} ms): a running ask can be ended at shutdown before it would have finished` });
  }

  // Who holds the admin scope (src/roles.ts): the API keys by the key id the logs already use, never a key or part of one.
  const adminKeys = config.auth.keyIds.filter((_, i) => (config.auth.keyScopes[i] ?? []).includes('admin'));
  if (adminKeys.length) out.push({ level: 'info', msg: `API keys with the admin scope: ${adminKeys.join(', ')}` });
  const roles = config.auth.gate?.roles;
  const adminPeople = !!roles && (roles.admins.length > 0 || !!roles.adminAppRole);
  // The admin routes (usage statistics, people, erase) work with a database only: there nobody being an admin is a warning,
  // since nobody can see the statistics, turn an account off or erase one. Without a database the routes answer 409
  // database_required, so the line stays information (a warning on every such production start, the EKS default included,
  // would be learned and ignored).
  if (config.environment === 'production' && (mode === 'apikey' || mode === 'proxy') && !adminKeys.length && !adminPeople) {
    const how = mode === 'proxy' ? 'Name one in AUTH_ADMINS or AUTH_ADMIN_ROLE, or give an API key :admin in API_KEYS' : 'Give an API key :admin in API_KEYS';
    out.push(
      config.traceStore === 'database'
        ? { level: 'warn', msg: `No admin is configured: nobody can see the usage statistics, list people, turn an account off or erase one (/v1/admin). ${how} (docs/auth.md, Roles)` }
        : { level: 'info', msg: `No admin is configured: nobody can use /v1/admin. ${how} (docs/auth.md, Roles)` },
    );
  }
  for (const name of config.ignoredStoreSettings) {
    out.push({ level: 'warn', msg: config.traceStore === 'database' ? `${name} is ignored with a database: it is a limit of the memory store (the analysis cache is held to TRACE_MAX_MB)` : `${name} is ignored without DATABASE_URL: it applies only to traces kept in a database` });
  }
  for (const name of config.auth.ignoredRoleSettings) {
    out.push({ level: 'warn', msg: `${name} is ignored with AUTH_MODE=${mode}: roles apply only to people signed in through a gate (AUTH_MODE=proxy). An API key gets the admin scope with :admin in API_KEYS` });
  }

  if (config.database) {
    // Where the traces are, for how long and how many, said on every start. Never the connection string or the host.
    const d = config.database;
    if (config.traceStore === 'database') {
      out.push({ level: 'info', msg: `Traces are kept in the database (organization ${d.orgSlug}) with their files under BLOB_DIR, for ${d.retentionDays} day${d.retentionDays === 1 ? '' : 's'} after their last upload, at most ${d.quotaPerPerson} per person or key (a new upload past it is refused), at most ${d.peopleMax} people; migrations: ${d.migrate === 'auto' ? 'applied at startup (DB_MIGRATE=auto)' : 'checked, applied by "bsx db migrate" (DB_MIGRATE=check)'}` });
      // What the usage statistics record (src/db/usage.ts): per person only when the operator switched it on.
      out.push({ level: 'info', msg: `Usage statistics are counted ${d.statsPerPerson ? 'per person or key (STATS_PER_PERSON=true: tell the people who use the service)' : 'for the organization only (STATS_PER_PERSON=false)'}; raw events are kept ${d.statsRawDays} day${d.statsRawDays === 1 ? '' : 's'} (STATS_RAW_DAYS), daily counts ${d.statsDailyDays} day${d.statsDailyDays === 1 ? '' : 's'} (STATS_DAILY_DAYS)` });
    }
    // In any environment, for a database off this machine (production refuses it without DB_ALLOW_INSECURE_TLS=true).
    if (!config.database.local && config.database.ssl !== 'verify-full') {
      out.push(off(`DB_SSL=${config.database.ssl}: the connection to a database off this machine ${config.database.ssl === 'off' ? 'is not encrypted' : 'does not check the server\'s certificate'}`));
    }
  }

  if (config.ai.allowNonAws) out.push(off('AGENT_ALLOW_NON_AWS=true: the model client may talk to any host, including over plain http (test doubles only)'));
  if (config.environment !== 'production') {
    if (bound) out.push(off(`ENVIRONMENT=development with HOST=${config.host}: the production refusals and the Strict-Transport-Security header are off on a reachable address; set ENVIRONMENT=production on a server`));
  }
  return out;
}

/** The one startup line that says where the audit log goes and which failure policy is in force. */
export function auditNotice(config: Config): string {
  if (!config.auditLog) {
    return 'Audit log: standard output (no AUDIT_LOG), JSON lines marked "log":"audit", written whatever LOG_LEVEL says. If standard output will not take a record it is dropped, counted and reported on standard error';
  }
  return config.auditRequired
    ? 'Audit log: AUDIT_LOG file, AUDIT_REQUIRED=true. If the file cannot be written for 30 s, requests that must be audited are refused with 503 audit_unavailable until it can; until then each record also goes to standard output marked audit_degraded'
    : 'Audit log: AUDIT_LOG file, AUDIT_REQUIRED=false. If the file cannot be written the service keeps serving: each record goes to standard output marked audit_degraded and an error is logged. Set AUDIT_REQUIRED=true to refuse audited requests instead';
}

/** Write the notices to a Fastify or pino logger. */
export function logStartupNotices(log: { info: (msg: string) => void; warn: (msg: string) => void }, config: Config): void {
  for (const n of startupNotices(config)) log[n.level](n.msg);
}
