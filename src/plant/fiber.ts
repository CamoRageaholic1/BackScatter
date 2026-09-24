/**
 * Fiber constants and group index (IOR) lookup.
 * Owner: locate agent.
 *
 * The group index a locate uses always comes from the cable spec first (PlantRoute.cable.groupIndex).
 * The typical table below is only a fallback when the spec does not give one, and every use of it
 * is reported as a warning so the tech knows the number did not come from the cable's data sheet.
 */

export const FT_M = 0.3048;

/** Typical group index by fiber type and wavelength (the Backscatter engine's fiber table; SMF-28 class values). */
export const TYPICAL_GROUP_INDEX: Record<string, Record<number, number>> = {
  G652D: { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686, 1650: 1.4688 },
  G657A1: { 1310: 1.4674, 1550: 1.4679, 1625: 1.4683, 1650: 1.4685 },
  G655: { 1310: 1.47, 1550: 1.47, 1625: 1.4702, 1650: 1.4703 },
  LEGACY: { 1310: 1.4675, 1550: 1.4681, 1625: 1.4685, 1650: 1.4687 },
};

/** Map vendor spellings ("G.652.D", "g652d", "ITU-T G.657.A1") onto the table keys. Unknown -> null. */
export function fiberTypeKey(t: string | undefined | null): string | null {
  if (!t) return null;
  const s = String(t).toUpperCase().replace(/ITU-?T/g, '').replace(/[^A-Z0-9]/g, '');
  if (TYPICAL_GROUP_INDEX[s]) return s;
  if (/G652/.test(s)) return 'G652D';
  if (/G657A/.test(s)) return 'G657A1';
  if (/G655/.test(s)) return 'G655';
  if (/LEGACY/.test(s)) return 'LEGACY';
  return null;
}

export interface LambdaValue { value: number; how: 'exact' | 'interpolated' | 'extrapolated' | 'single'; from: number[] }

/** Value at a wavelength from a per-wavelength table: exact, else linear interpolation, else linear extrapolation from the two nearest. */
export function atLambda(rec: Partial<Record<number, number>> | undefined | null, lambdaNm: number): LambdaValue | null {
  if (!rec) return null;
  const keys = Object.keys(rec)
    .map(Number)
    .filter((k) => Number.isFinite(k) && typeof rec[k] === 'number' && Number.isFinite(rec[k] as number))
    .sort((a, b) => a - b);
  if (!keys.length) return null;
  const v = rec[lambdaNm];
  if (typeof v === 'number' && Number.isFinite(v)) return { value: v, how: 'exact', from: [lambdaNm] };
  if (keys.length === 1) return { value: rec[keys[0]] as number, how: 'single', from: [keys[0]] };
  let a = keys[0];
  let b = keys[1];
  let how: LambdaValue['how'] = 'extrapolated';
  if (lambdaNm > keys[keys.length - 1]) {
    a = keys[keys.length - 2];
    b = keys[keys.length - 1];
  } else if (lambdaNm > keys[0]) {
    for (let i = 0; i < keys.length - 1; i++) {
      if (lambdaNm >= keys[i] && lambdaNm <= keys[i + 1]) {
        a = keys[i];
        b = keys[i + 1];
        how = 'interpolated';
        break;
      }
    }
  }
  const va = rec[a] as number;
  const vb = rec[b] as number;
  return { value: va + ((vb - va) * (lambdaNm - a)) / (b - a), how, from: [a, b] };
}

export interface GroupIndexPick { n: number; source: string; warning: string | null }

/**
 * Group index for a wavelength: the given spec table first, then the typical table for the fiber type,
 * then G.652.D typical. `what` names the fiber in warnings ("the cable", "the fiber after SC-A").
 */
export function pickGroupIndex(spec: Partial<Record<number, number>> | undefined, fiberType: string | undefined, lambdaNm: number, what: string): GroupIndexPick {
  const s = atLambda(spec, lambdaNm);
  if (s) {
    if (s.how === 'exact') return { n: s.value, source: 'cable spec', warning: null };
    const note = s.how === 'single' ? `only ${s.from[0]} nm given, used as is` : `${s.how} from ${s.from.join('/')} nm`;
    return { n: s.value, source: `cable spec (${note})`, warning: `${cap(what)} spec gives no group index at ${lambdaNm} nm; ${round(s.value, 5)} ${note}.` };
  }
  const key = fiberTypeKey(fiberType);
  const tab = TYPICAL_GROUP_INDEX[key ?? 'G652D'];
  const t = atLambda(tab, lambdaNm) as LambdaValue;
  const label = key ? `typical ${key}` : 'typical G.652.D (fiber type not recognized)';
  return {
    n: t.value,
    source: label,
    warning: `No group index in the spec for ${what} at ${lambdaNm} nm; used ${label} value ${round(t.value, 5)}. Put the cable data sheet IOR on the route.`,
  };
}

export function round(v: number, d = 0): number {
  const p = Math.pow(10, d);
  return Math.round(v * p) / p;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** "12,345" (en-US thousands separators, fixed decimals). */
export function fmt(v: number, d = 0): string {
  if (!Number.isFinite(v)) return String(v);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
