/**
 * Plant provider registry. Owner: locate agent.
 *
 * PLANT_PROVIDERS (default "backscatter,file,vetro") picks the providers, in order. Each is built
 * once per process (resetProviders() rebuilds, e.g. after the env changes in tests).
 * findRoutesAcross() asks every ready provider and ranks the candidates on one scale (0 to 1, the
 * sum of named parts in matchWhy); getRouteAcross() resolves an id by its prefix (bs:, file:, vetro:)
 * or, without one, by asking each ready provider in order.
 */
import { createHash } from 'node:crypto';
import type { PlantProvider, PlantRoute, RouteHint, RouteSummary } from '../contract.js';
import { BackscatterProvider } from './providers/backscatter.js';
import { FileProvider } from './providers/file.js';
import { VetroProvider } from './providers/vetro.js';
import { VetroV3Provider } from './providers/vetro-v3.js';

export const KNOWN_PROVIDERS = ['backscatter', 'file', 'vetro'] as const;
export type ProviderName = (typeof KNOWN_PROVIDERS)[number];

const PREFIX: Record<string, ProviderName> = { bs: 'backscatter', file: 'file', vetro: 'vetro' };

let cached: { key: string; list: PlantProvider[] } | null = null;

export function providerNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PLANT_PROVIDERS ?? 'backscatter,file,vetro';
  const names = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((n) => !(KNOWN_PROVIDERS as readonly string[]).includes(n));
  if (unknown.length) throw new Error(`PLANT_PROVIDERS names unknown provider${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}; known: ${KNOWN_PROVIDERS.join(', ')}.`);
  return [...new Set(names)];
}

function build(name: string, env: NodeJS.ProcessEnv): PlantProvider {
  if (name === 'backscatter') return new BackscatterProvider();
  if (name === 'file') return new FileProvider({ env });
  // VETRO: the declarative adapter only when a mapping is configured; otherwise the v3 Integrations API
  // (which, without a token, reports "set VETRO_TOKEN" rather than the declarative adapter's settings)
  if (env.VETRO_MAPPING) return new VetroProvider({ env });
  return new VetroV3Provider({ env });
}

/** The configured providers (ready or not), in PLANT_PROVIDERS order. */
export function getProviders(env: NodeJS.ProcessEnv = process.env): PlantProvider[] {
  // a changed token rebuilds the VETRO provider; only a short one-way hash of it is kept in the key
  const tok = env.VETRO_TOKEN ? createHash('sha256').update(env.VETRO_TOKEN).digest('hex').slice(0, 12) : '';
  const key = [env.PLANT_PROVIDERS, env.ROUTES_DIR, env.VETRO_BASE_URL, env.VETRO_MAPPING, tok, env.VETRO_TOKEN_FILE, env.VETRO_TOKEN_CLASS, env.VETRO_ATTRS,
    env.VETRO_DEFAULTS, env.VETRO_ROUTE_OVERRIDES, env.VETRO_SNAP_FT, env.VETRO_PLAN_IDS, env.VETRO_PAGE_LIMIT, env.VETRO_LAYERS, env.VETRO_MAX_PAGES, env.VETRO_TIMEOUT_MS, env.VETRO_MAX_RESPONSE_MB].join('|');
  if (!cached || cached.key !== key) cached = { key, list: providerNames(env).map((n) => build(n, env)) };
  return cached.list;
}

export function resetProviders(): void {
  cached = null;
}

/** A configured provider by name; throws with the configured names when it is not enabled. */
export function getProvider(name: string, env: NodeJS.ProcessEnv = process.env): PlantProvider {
  const n = String(name).trim().toLowerCase();
  const p = getProviders(env).find((x) => x.name === n);
  if (!p) throw new Error(`Plant provider "${name}" is not enabled (PLANT_PROVIDERS = ${providerNames(env).join(', ')}).`);
  return p;
}

export function providerStatus(env: NodeJS.ProcessEnv = process.env): Array<{ name: string; ready: boolean; status: string }> {
  return getProviders(env).map((p) => ({ name: p.name, ready: p.ready, status: p.status }));
}

/**
 * Ranked route candidates across every ready provider. A provider that errors is skipped (its
 * status says why); candidates carry matchScore (0 to 1) and matchWhy naming each matching part.
 */
export async function findRoutesAcross(hint: RouteHint, env: NodeJS.ProcessEnv = process.env): Promise<RouteSummary[]> {
  const out: RouteSummary[] = [];
  const settled = await Promise.allSettled(getProviders(env).filter((p) => p.ready).map((p) => p.findRoutes(hint)));
  for (const s of settled) if (s.status === 'fulfilled') out.push(...s.value);
  return out.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0) || a.id.localeCompare(b.id));
}

/** A route by id across the ready providers ("bs:...", "file:...", "vetro:..." go straight to their provider). */
export async function getRouteAcross(id: string, env: NodeJS.ProcessEnv = process.env): Promise<PlantRoute> {
  const rid = String(id).trim();
  const m = /^([a-z]+):/.exec(rid);
  const list = getProviders(env);
  if (m && PREFIX[m[1]]) {
    const p = list.find((x) => x.name === PREFIX[m[1]]);
    if (!p) throw new Error(`Route ${rid} belongs to the ${PREFIX[m[1]]} provider, which is not enabled.`);
    if (!p.ready) throw new Error(`Route ${rid}: ${p.status}`);
    return p.getRoute(rid);
  }
  const errors: string[] = [];
  for (const p of list) {
    if (!p.ready) continue;
    try {
      return await p.getRoute(rid);
    } catch (e) {
      errors.push(`${p.name}: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  throw new Error(`No route "${rid}" in the ready providers${errors.length ? ` (${errors.join('; ')})` : ''}.`);
}

/** All routes (summaries) across the ready providers. */
export async function listRoutesAcross(query?: string, env: NodeJS.ProcessEnv = process.env): Promise<RouteSummary[]> {
  const out: RouteSummary[] = [];
  const settled = await Promise.allSettled(getProviders(env).filter((p) => p.ready).map((p) => p.listRoutes(query)));
  for (const s of settled) if (s.status === 'fulfilled') out.push(...s.value);
  return out;
}
