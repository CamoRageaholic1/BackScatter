/**
 * Route matching: rank as-built routes against what an OTDR file says about itself
 * (SR-4731 GenParams cable ID, fiber ID, location A / B) or free text.
 * Owner: locate agent.
 *
 * The score is a plain sum of named parts, each explained in matchWhy, capped at 1:
 *   cable ID      up to 0.50  (exact name/id 0.50, all tokens found 0.40, partial 0.20)
 *   fiber ID      up to 0.10  (its cable prefix matches the cable name)
 *   location A    up to 0.20  (against the route's A end; a B-end match suggests the shot was from B)
 *   location B    up to 0.20
 *   free text     up to 0.15  (token overlap with the route name, ends, cable and structure ids)
 */
import type { PlantRoute, RouteHint, RouteSummary } from '../contract.js';
import { routeLengthFt } from './model.js';

const STOP = new Set(['the', 'to', 'of', 'and', 'at', 'a', 'an', 'in', 'on', 'for', 'ct', 'fiber', 'cable', 'route']);

export function normText(s: string | undefined | null): string {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function tokens(s: string | undefined | null): string[] {
  return normText(s).split(' ').filter((t) => t && !STOP.has(t));
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const A = new Set(a);
  const B = new Set(b);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 0..1 similarity between a location string and a route end (id, name) or a structure id. */
export function placeSimilarity(text: string, end: { id: string; name: string }): number {
  const t = normText(text);
  if (!t) return 0;
  const id = normText(end.id);
  const name = normText(end.name);
  if (t === id || t === name) return 1;
  if ((id && (` ${t} `.includes(` ${id} `) || ` ${id} `.includes(` ${t} `))) || (name && (` ${name} `.includes(` ${t} `) || ` ${t} `.includes(` ${name} `)))) return 0.85;
  const tt = tokens(text);
  return Math.max(jaccard(tt, tokens(end.id)), jaccard(tt, tokens(end.name)));
}

export interface MatchScore { score: number; why: string; suggestDirection?: 'A' | 'B' }

export function scoreRoute(route: PlantRoute, hint: RouteHint): MatchScore {
  const why: string[] = [];
  let score = 0;
  let suggest: 'A' | 'B' | undefined;
  const cableName = route.cable.name;
  const idTexts = [route.id, route.id.replace(/^[a-z]+:/, ''), ...Object.values(route.sourceIds ?? {})];

  if (hint.cableId && normText(hint.cableId)) {
    const c = normText(hint.cableId);
    const ct = tokens(hint.cableId);
    const nameTok = tokens(cableName);
    const routeTok = tokens(route.name);
    const firstTok = normText(cableName).split(' ')[0];
    let part = 0;
    let note = '';
    if (c === normText(cableName) || c === firstTok || idTexts.some((x) => normText(x) === c)) {
      part = 0.5;
      note = `cable ID "${hint.cableId}" is this route's cable (${cableName})`;
    } else if (ct.length && ct.every((t) => nameTok.includes(t) || routeTok.includes(t))) {
      part = 0.4;
      note = `cable ID "${hint.cableId}" appears in "${ct.every((t) => nameTok.includes(t)) ? cableName : route.name}"`;
    } else if (ct.some((t) => t.length >= 2 && (nameTok.includes(t) || routeTok.includes(t)))) {
      part = 0.2;
      note = `part of cable ID "${hint.cableId}" appears in "${cableName}"`;
    }
    if (part) {
      score += part;
      why.push(`${note} (+${part.toFixed(2)})`);
    }
  }

  if (hint.fiberId && normText(hint.fiberId)) {
    const ft = normText(hint.fiberId).split(' ');
    const firstTok = normText(cableName).split(' ')[0];
    if (ft.length > 1 && firstTok && ft[0] === firstTok) {
      score += 0.1;
      why.push(`fiber ID "${hint.fiberId}" starts with cable ${firstTok.toUpperCase()} (+0.10)`);
    }
  }

  const aA = hint.locationA ? placeSimilarity(hint.locationA, route.aEnd) : 0;
  const bB = hint.locationB ? placeSimilarity(hint.locationB, route.bEnd) : 0;
  const aB = hint.locationA ? placeSimilarity(hint.locationA, route.bEnd) : 0;
  const bA = hint.locationB ? placeSimilarity(hint.locationB, route.aEnd) : 0;
  const straight = aA + bB;
  const reversed = aB + bA;
  if (reversed > straight && reversed >= 0.5) {
    const p = Math.min(0.4, 0.2 * aB + 0.2 * bA);
    score += p;
    suggest = 'B';
    why.push(`file locations are reversed against the route (location A "${hint.locationA ?? ''}" is the B end ${route.bEnd.name}): likely shot from the B end (+${p.toFixed(2)})`);
  } else {
    if (aA >= 0.34) {
      const p = 0.2 * aA;
      score += p;
      why.push(`location A "${hint.locationA}" matches the A end ${route.aEnd.name} (+${p.toFixed(2)})`);
    }
    if (bB >= 0.34) {
      const p = 0.2 * bB;
      score += p;
      why.push(`location B "${hint.locationB}" matches the B end ${route.bEnd.name} (+${p.toFixed(2)})`);
    }
    if (aA >= 0.34 || bB >= 0.34) suggest = 'A';
  }
  // a location that names a structure in the middle of the route (e.g. a cabinet)
  for (const [label, loc] of [['A', hint.locationA], ['B', hint.locationB]] as const) {
    if (!loc) continue;
    const n = normText(loc);
    if (!n) continue;
    const hit = route.structures.slice(1, -1).find((s) => normText(s.id) === n || (s.label && normText(s.label) === n));
    if (hit) {
      score += 0.1;
      why.push(`location ${label} "${loc}" is structure ${hit.id} on this route (+0.10)`);
    }
  }

  if (hint.text && tokens(hint.text).length) {
    const tt = new Set(tokens(hint.text));
    const hay = new Set([
      ...tokens(route.name), ...tokens(cableName), ...tokens(route.aEnd.name), ...tokens(route.bEnd.name),
      ...tokens(route.aEnd.id), ...tokens(route.bEnd.id), ...idTexts.flatMap((x) => tokens(x)),
      ...route.structures.map((s) => normText(s.id)),
    ]);
    const found = [...tt].filter((t) => hay.has(t));
    if (found.length) {
      const p = Math.min(0.15, (0.15 * found.length) / Math.max(2, tt.size));
      score += p;
      why.push(`text words found on the route: ${found.slice(0, 6).join(', ')} (+${p.toFixed(2)})`);
    }
  }
  score = Math.min(1, Math.round(score * 1000) / 1000);
  return { score, why: why.length ? why.join('; ') : 'nothing in the hint matched this route', suggestDirection: suggest };
}

export function summarize(route: PlantRoute): RouteSummary {
  return {
    id: route.id,
    name: route.name,
    provider: route.provider,
    aEnd: route.aEnd.name,
    bEnd: route.bEnd.name,
    lengthFt: routeLengthFt(route),
    structures: route.structures.length,
    cableName: route.cable.name,
  };
}

/** Score, attach matchScore / matchWhy, drop non-matches, sort best first. */
export function rankRoutes(routes: PlantRoute[], hint: RouteHint, minScore = 0.05): RouteSummary[] {
  const out: RouteSummary[] = [];
  for (const r of routes) {
    const m = scoreRoute(r, hint);
    if (m.score < minScore) continue;
    const s = summarize(r);
    s.matchScore = m.score;
    s.matchWhy = m.why;
    if (m.suggestDirection) s.suggestDirection = m.suggestDirection;
    out.push(s);
  }
  return out.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0) || a.id.localeCompare(b.id));
}

/** Simple text filter for listRoutes(query): every query token must appear in the route's name, ends, cable or id. */
export function routeMatchesQuery(route: PlantRoute, query?: string): boolean {
  const q = tokens(query);
  if (!q.length) return true;
  const hay = [route.id, route.name, route.cable.name, route.aEnd.name, route.bEnd.name, route.aEnd.id, route.bEnd.id].map(normText).join(' ');
  return q.every((t) => hay.includes(t));
}
