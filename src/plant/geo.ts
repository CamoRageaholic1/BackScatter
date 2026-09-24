/**
 * Geodesy for as-built import: great-circle lengths and projecting structures onto a cable line.
 * Owner: locate agent.
 *
 * Lengths use the haversine formula on the mean Earth radius (6,371,008.8 m); over a pole span the
 * difference from the ellipsoid is well under 0.5%. The foot point on a segment is found in a local
 * equirectangular frame (exact enough at span scale); the chainage along the segment then uses the
 * haversine length of that segment, so chainage sums to the line's geodesic length.
 */
export const EARTH_R_FT = 6371008.8 / 0.3048;

const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in feet between [lon, lat] points. */
export function haversineFt(a: [number, number], b: [number, number]): number {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R_FT * Math.asin(Math.min(1, Math.sqrt(s)));
}

export interface Projection { chainageFt: number; offsetFt: number; segment: number; t: number }

export interface Polyline { pts: Array<[number, number]>; cum: number[]; lengthFt: number }

export function polyline(pts: Array<[number, number]>): Polyline {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineFt(pts[i - 1], pts[i]));
  return { pts, cum, lengthFt: cum[cum.length - 1] };
}

/** Project a [lon, lat] point onto the polyline: chainage from the line start and perpendicular offset (ft). */
export function project(line: Polyline, p: [number, number]): Projection {
  let best: Projection = { chainageFt: 0, offsetFt: Infinity, segment: 0, t: 0 };
  for (let i = 0; i + 1 < line.pts.length; i++) {
    const a = line.pts[i];
    const b = line.pts[i + 1];
    const lat0 = rad((a[1] + b[1]) / 2);
    const kx = Math.cos(lat0) * rad(1) * EARTH_R_FT;
    const ky = rad(1) * EARTH_R_FT;
    const ax = a[0] * kx;
    const ay = a[1] * ky;
    const bx = b[0] * kx - ax;
    const by = b[1] * ky - ay;
    const px = p[0] * kx - ax;
    const py = p[1] * ky - ay;
    const L2 = bx * bx + by * by;
    const t = L2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / L2)) : 0;
    const off = Math.hypot(px - t * bx, py - t * by);
    if (off < best.offsetFt) best = { chainageFt: line.cum[i] + t * (line.cum[i + 1] - line.cum[i]), offsetFt: off, segment: i, t };
  }
  return best;
}

/** Flatten GeoJSON LineString / MultiLineString coordinates to one [lon, lat] list (parts in order). */
export function lineCoords(geom: unknown): Array<[number, number]> | null {
  if (!geom || typeof geom !== 'object') return null;
  const g = geom as { type?: string; coordinates?: unknown };
  const ok = (c: unknown): c is [number, number] => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]);
  if (g.type === 'LineString' && Array.isArray(g.coordinates)) {
    const pts = g.coordinates.filter(ok).map((c) => [c[0], c[1]] as [number, number]);
    return pts.length >= 2 ? pts : null;
  }
  if (g.type === 'MultiLineString' && Array.isArray(g.coordinates)) {
    const pts: Array<[number, number]> = [];
    for (const part of g.coordinates) {
      if (!Array.isArray(part)) continue;
      for (const c of part) {
        if (!ok(c)) continue;
        const last = pts[pts.length - 1];
        if (last && last[0] === c[0] && last[1] === c[1]) continue;
        pts.push([c[0], c[1]]);
      }
    }
    return pts.length >= 2 ? pts : null;
  }
  return null;
}

export function pointCoords(geom: unknown): [number, number] | null {
  if (!geom || typeof geom !== 'object') return null;
  const g = geom as { type?: string; coordinates?: unknown };
  if (g.type === 'Point' && Array.isArray(g.coordinates) && Number.isFinite(g.coordinates[0]) && Number.isFinite(g.coordinates[1])) {
    return [g.coordinates[0] as number, g.coordinates[1] as number];
  }
  return null;
}
