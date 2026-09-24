/**
 * Field selectors: a small JSONPath-like syntax used by the GeoJSON importer and the VETRO mapping.
 * Owner: locate agent.
 *
 *   a.b.c            nested keys
 *   a[0]  a[-1]      array index (negative counts from the end)
 *   a[*]             every element (the result becomes a list)
 *   a["odd key"]     quoted key (single or double quotes)
 *   $  $.a           the root (optional prefix)
 *
 * A field spec is either a selector string or an object:
 *   { path?, const?, default?, map?, units?: 'ft' | 'm' | 'km' | 'mi', scale?, type?: 'number' | 'string' | 'boolean' }
 * `units` converts a length to feet. `map` translates codes (case-insensitive string keys).
 */
import { z } from 'zod';

type Tok = { k: 'key'; v: string } | { k: 'idx'; v: number } | { k: 'all' };

const cache = new Map<string, Tok[]>();

export function parseSelector(path: string): Tok[] {
  const hit = cache.get(path);
  if (hit) return hit;
  const toks: Tok[] = [];
  let i = 0;
  const s = path.trim();
  if (s.startsWith('$')) i = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '.') {
      i++;
      continue;
    }
    if (c === '[') {
      const close = s.indexOf(']', i);
      if (close < 0) throw new Error(`selector "${path}": missing ]`);
      const inner = s.slice(i + 1, close).trim();
      i = close + 1;
      if (inner === '*') toks.push({ k: 'all' });
      else if (/^-?\d+$/.test(inner)) toks.push({ k: 'idx', v: Number(inner) });
      else if (/^'.*'$|^".*"$/.test(inner)) toks.push({ k: 'key', v: inner.slice(1, -1) });
      else throw new Error(`selector "${path}": bad bracket [${inner}] (use [0], [-1], [*] or ["key"])`);
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
    const key = s.slice(i, j);
    if (!key) throw new Error(`selector "${path}": empty key at ${i}`);
    toks.push({ k: 'key', v: key });
    i = j;
  }
  if (cache.size > 2000) cache.clear();
  cache.set(path, toks);
  return toks;
}

/** Every value the selector reaches (wildcards fan out). */
export function selectAll(obj: unknown, path: string): unknown[] {
  let cur: unknown[] = [obj];
  for (const t of parseSelector(path)) {
    const next: unknown[] = [];
    for (const v of cur) {
      if (v === null || v === undefined) continue;
      if (t.k === 'key') {
        if (typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, t.v)) next.push((v as Record<string, unknown>)[t.v]);
      } else if (t.k === 'idx') {
        if (Array.isArray(v)) {
          const k = t.v < 0 ? v.length + t.v : t.v;
          if (k >= 0 && k < v.length) next.push(v[k]);
        }
      } else if (Array.isArray(v)) next.push(...v);
      else if (typeof v === 'object') next.push(...Object.values(v as Record<string, unknown>));
    }
    cur = next;
  }
  return cur;
}

/** The first value the selector reaches, or undefined. */
export function selectOne(obj: unknown, path: string): unknown {
  const a = selectAll(obj, path);
  return a.length ? a[0] : undefined;
}

export const FieldSpecSchema = z.union([
  z.string().min(1),
  z.strictObject({
    path: z.string().min(1).optional(),
    const: z.unknown().optional(),
    default: z.unknown().optional(),
    map: z.record(z.string(), z.unknown()).optional(),
    units: z.enum(['ft', 'm', 'km', 'mi']).optional(),
    scale: z.number().optional(),
    type: z.enum(['number', 'string', 'boolean']).optional(),
  }),
]);
export type FieldSpec = z.infer<typeof FieldSpecSchema>;

const FT_PER: Record<string, number> = { ft: 1, m: 1 / 0.3048, km: 1000 / 0.3048, mi: 5280 };

/**
 * Resolve a field spec against an object. `relTo` is prepended to relative paths (e.g. 'properties'
 * for GeoJSON features); a path starting with "$" is always from the object itself.
 */
export function resolveField(obj: unknown, spec: FieldSpec | undefined, relTo?: string): unknown {
  if (spec === undefined) return undefined;
  const o = typeof spec === 'string' ? { path: spec } : spec;
  let v: unknown;
  if (o.const !== undefined) v = o.const;
  else if (o.path) {
    const p = o.path.startsWith('$') || !relTo ? o.path : `${relTo}.${o.path}`;
    v = selectOne(obj, p);
  }
  if ((v === undefined || v === null || v === '') && o.default !== undefined) v = o.default;
  if (v === undefined || v === null) return v;
  if (o.map) {
    const key = String(v);
    const hit = Object.keys(o.map).find((k) => k === key) ?? Object.keys(o.map).find((k) => k.toLowerCase() === key.toLowerCase());
    if (hit !== undefined) v = o.map[hit];
    else if (o.default !== undefined) v = o.default;
  }
  if (o.type === 'number' || o.units || o.scale !== undefined) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return undefined;
    v = n * (o.scale ?? 1) * (o.units ? FT_PER[o.units] : 1);
  } else if (o.type === 'string') v = String(v);
  else if (o.type === 'boolean') v = v === true || v === 1 || /^(true|yes|y|1)$/i.test(String(v));
  return v;
}

export function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function asString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}
