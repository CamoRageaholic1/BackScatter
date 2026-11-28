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
  const alb = config.auth.gate?.alb;
  if (alb && !alb.issuers.length) out.push(off('AUTH_ALB_ISSUER is not set: the ALB token\'s identity provider is not checked'));
  if (alb && !alb.clients.length) out.push(off('AUTH_ALB_CLIENT_ID is not set: the ALB token\'s sign-in client is not checked'));
  if (config.testEndpoints) out.push(off('AUTH_KEYS_URL: sign-in keys come from a test double instead of the gate vendor'));

  if (config.ai.allowNonAws) out.push(off('AGENT_ALLOW_NON_AWS=true: the model client may talk to any host, including over plain http (test doubles only)'));
  if (config.environment !== 'production') {
    if (bound) out.push(off(`ENVIRONMENT=development with HOST=${config.host}: the production refusals and the Strict-Transport-Security header are off on a reachable address; set ENVIRONMENT=production on a server`));
  }
  return out;
}

/** Write the notices to a Fastify or pino logger. */
export function logStartupNotices(log: { info: (msg: string) => void; warn: (msg: string) => void }, config: Config): void {
  for (const n of startupNotices(config)) log[n.level](n.msg);
}
