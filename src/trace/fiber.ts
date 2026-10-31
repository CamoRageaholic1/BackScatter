/**
 * Fiber constants and group index (IOR) lookup.
 * Owner: locate agent.
 *
 * The group index a locate uses always comes from the cable spec first (PlantRoute.cable.groupIndex).
 * The typical table below is only a fallback when the spec does not give one, and every use of it
 * is reported as a warning so the tech knows the number did not come from the cable's data sheet.
 *
 * Singlemode and multimode: OTDRs shoot multimode fiber at 850 and 1300 nm and singlemode fiber at
 * 1310, 1550, 1625 and 1650 nm. A value is never extrapolated from one set of wavelengths to the other
 * (the singlemode table does not know 850 nm), and a trace whose wavelength does not match the cable's
 * fiber class gets a warning (wavelengthFiberMismatch). Every multimode number is sourced in
 * docs/multimode.md.
 */

export const FT_M = 0.3048;

/** Typical group index by fiber type and wavelength (the Backscatter engine's fiber table; SMF-28 class values). */
const SINGLEMODE_GROUP_INDEX: Record<string, Record<number, number>> = {
  G652D: { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686, 1650: 1.4688 },
  G657A1: { 1310: 1.4674, 1550: 1.4679, 1625: 1.4683, 1650: 1.4685 },
  G655: { 1310: 1.47, 1550: 1.47, 1625: 1.4702, 1650: 1.4703 },
  LEGACY: { 1310: 1.4675, 1550: 1.4681, 1625: 1.4685, 1650: 1.4687 },
};

export type FiberClass = 'singlemode' | 'multimode';

/**
 * Multimode fiber data by type (graded index, 50/125 or 62.5/125 um).
 * n: effective group index from the fiber data sheets. Corning lists 1.482 at 850 nm and 1.477 at 1300 nm
 *   for every 50 um grade (ClearCurve OM2/OM3/OM4, PI1468, July 2022; ClearCurve OM5, PI1469, July 2022;
 *   Prysmian MaxCap-BB-OMx gives the same), and 1.496 / 1.491 for 62.5 um (InfiniCor 300, PI1458,
 *   September 2019; Prysmian 62.5 um OM1, October 2020, the same).
 * attDbKm: the data sheet MAXIMUM for uncabled fiber (no manufacturer publishes a typical value):
 *   2.3 / 0.6 dB/km for 50 um (PI1468, PI1469), 2.9 / 0.6 dB/km for 62.5 um (PI1458). Used as the
 *   simulation default; cabled limits are in MM_CABLED_MAX_ATT_DBKM.
 * MM50 / MM625: a 50 or 62.5 um fiber whose OM grade is not given (the group index does not depend on
 *   the grade in these data sheets). MM: multimode with no core size; 50 um is assumed and said so.
 */
export interface MultimodeFiber { label: string; coreUm: 50 | 62.5; n: Record<number, number>; attDbKm: Record<number, number>; source: string }
const MM50 = { coreUm: 50 as const, n: { 850: 1.482, 1300: 1.477 }, attDbKm: { 850: 2.3, 1300: 0.6 } };
const MM625 = { coreUm: 62.5 as const, n: { 850: 1.496, 1300: 1.491 }, attDbKm: { 850: 2.9, 1300: 0.6 } };
export const MULTIMODE_FIBER: Record<string, MultimodeFiber> = {
  OM1: { label: 'OM1, 62.5/125 multimode', ...MM625, source: 'Corning InfiniCor 300 data sheet PI1458' },
  OM2: { label: 'OM2, 50/125 multimode', ...MM50, source: 'Corning ClearCurve OM2/OM3/OM4 data sheet PI1468' },
  OM3: { label: 'OM3, 50/125 multimode', ...MM50, source: 'Corning ClearCurve OM2/OM3/OM4 data sheet PI1468' },
  OM4: { label: 'OM4, 50/125 multimode', ...MM50, source: 'Corning ClearCurve OM2/OM3/OM4 data sheet PI1468' },
  OM5: { label: 'OM5, 50/125 multimode', ...MM50, source: 'Corning ClearCurve OM5 data sheet PI1469' },
  MM50: { label: '50/125 multimode, OM grade not given', ...MM50, source: 'Corning ClearCurve data sheets PI1468 / PI1469, the same for every 50 um grade' },
  MM625: { label: '62.5/125 multimode, OM grade not given', ...MM625, source: 'Corning InfiniCor 300 data sheet PI1458' },
  MM: { label: 'multimode, core size not given, 50/125 assumed', ...MM50, source: 'Corning ClearCurve data sheets PI1468 / PI1469' },
};

/**
 * Maximum cabled attenuation, dB/km (ANSI/TIA-568.3, as tabulated by Fluke Networks, "OM1, OM2, OM3,
 * OM4, OM5 and OS1, OS2 Fiber"): 3.5 at 850 nm for OM1 / OM2, 3.0 for OM3 / OM4 / OM5, 1.5 at 1300 nm
 * for all. The largest (3.5 dB/km at 850 nm) sets how steep a multimode fiber slope can legitimately be.
 */
export const MM_CABLED_MAX_ATT_DBKM: Record<number, number> = { 850: 3.5, 1300: 1.5 };

/**
 * OTDR backscatter coefficient default for multimode fiber, dB at 1 ns: -68 dB at 850 nm and -76 dB at
 * 1300 nm, the same for 50 and 62.5 um (Fluke Networks OptiFiber, "Manual Cable Settings"). Other vendors
 * are within 2 dB: Yokogawa AQ7280 presets -67 / -74 dB (IM AQ7280-01EN, 10th ed.), VIAVI (JDSU)
 * "Reference Guide to Fiber Optic Testing" vol. 1 gives -70 / -75 dB for standard multimode fiber.
 */
export const MM_OTDR_BSC_DB: Record<number, number> = { 850: -68, 1300: -76 };

/**
 * Plausible band for a backscatter coefficient set on the unit, dB at 1 ns. Singlemode: -70 to -90, the
 * trace analysis' existing band (about 7 dB either side of the -77 to -83 dB singlemode defaults).
 * Multimode: -60 to -83, a named default with the same 7 dB margin around the -67 to -76 dB multimode
 * vendor defaults above (the singlemode band would call every 850 nm default implausible).
 */
export const BSC_PLAUSIBLE_DB: Record<FiberClass, { min: number; max: number }> = { singlemode: { min: -90, max: -70 }, multimode: { min: -83, max: -60 } };

/** Typical group index by fiber type and wavelength: singlemode (engine table) and multimode (data sheets). */
export const TYPICAL_GROUP_INDEX: Record<string, Record<number, number>> = {
  ...SINGLEMODE_GROUP_INDEX,
  ...Object.fromEntries(Object.entries(MULTIMODE_FIBER).map(([k, v]) => [k, v.n])),
};

/** Fiber class of a type key from the tables. */
export function fiberClassOfKey(key: string | null): FiberClass | null {
  if (!key) return null;
  if (MULTIMODE_FIBER[key]) return 'multimode';
  if (SINGLEMODE_GROUP_INDEX[key]) return 'singlemode';
  return null;
}

/** Multimode type key in free text ("OM4", "50/125", "62.5 um", "G.651.1", "multimode"), else null. */
function multimodeKeyIn(t: string): string | null {
  const u = t.toUpperCase();
  const om = /(?:^|[^A-Z0-9])OM\s*(?:-\s*)?([1-5])(?![0-9])/.exec(u);
  if (om) return 'OM' + om[1];
  if (/62[.,]5\s*(?:\/\s*125|U?M\b|µM|MICRON)/.test(u)) return 'MM625';
  if (/(?:^|[^0-9.,])50\s*(?:\/\s*125|U?M\b|µM|MICRON)/.test(u)) return 'MM50';
  if (/G\s*(?:\.\s*)?651/.test(u)) return 'MM50';                    // ITU-T G.651.1: 50/125 graded index
  // (not a bare "MM": spec text says "12.7 mm OD")
  if (/MULTI\s*(?:-\s*)?MODE|(?:^|[^A-Z0-9])MMF(?![A-Z0-9])/.test(u)) return 'MM';
  return null;
}

/** Map vendor spellings ("G.652.D", "g652d", "ITU-T G.657.A1", "OM4", "50/125") onto the table keys. Unknown -> null. */
export function fiberTypeKey(t: string | undefined | null): string | null {
  if (!t) return null;
  const s = String(t).toUpperCase().replace(/ITU-?T/g, '').replace(/[^A-Z0-9]/g, '');
  if (TYPICAL_GROUP_INDEX[s]) return s;
  if (/G652/.test(s)) return 'G652D';
  if (/G657A/.test(s)) return 'G657A1';
  if (/G655/.test(s)) return 'G655';
  if (/LEGACY/.test(s)) return 'LEGACY';
  return multimodeKeyIn(String(t));
}

/** Singlemode wording in free text ("OS2", "SMF", "single-mode", "9/125"), used only to tell the class. */
const SINGLEMODE_TEXT = /(?:^|[^A-Z0-9])(?:OS\s*(?:-\s*)?[12]A?|SMF|SSMF)(?![A-Z0-9])|SINGLE\s*(?:-\s*)?MODE|(?:^|[^0-9.])9\s*\/\s*125|G\s*(?:\.\s*)?65[2-7]/;

/** Fiber class from a fiber type (and, when that says nothing, the cable spec text). null = cannot tell. */
export function fiberClassOf(fiberType: string | undefined | null, specText?: string | null): FiberClass | null {
  for (const t of [fiberType, specText]) {
    if (!t) continue;
    const c = fiberClassOfKey(fiberTypeKey(t));
    if (c) return c;
    if (SINGLEMODE_TEXT.test(String(t).toUpperCase())) return 'singlemode';
  }
  return null;
}

/**
 * Fiber class an OTDR wavelength belongs to: 850 nm (the multimode first window; anything under
 * 1000 nm) and 1300 nm (the multimode second window, 1295 to 1305 nm) are multimode; 1310, 1383, 1490,
 * 1550, 1625, 1650 nm and the rest are singlemode (VIAVI (JDSU) "Reference Guide to Fiber Optic Testing"
 * vol. 1, 3.4.5: 850 / 1300 nm for multimode, 1310 / 1550 / 1625 nm for singlemode). null when not a wavelength.
 */
export function wavelengthClass(lambdaNm: number): FiberClass | null {
  if (!Number.isFinite(lambdaNm) || lambdaNm <= 0) return null;
  if (lambdaNm < 1000) return 'multimode';
  if (lambdaNm >= 1295 && lambdaNm < 1305) return 'multimode';
  return 'singlemode';
}

/** The usual OTDR wavelength pair for a fiber class, for guidance text ("850 / 1300", "1310 / 1550"). */
export function wavelengthPair(cls: FiberClass): string {
  return cls === 'multimode' ? '850 / 1300' : '1310 / 1550';
}

/** A wavelength that would be read in the fiber class (for route checks that need one): 1300 nm multimode, 1550 nm singlemode. */
export function nominalLambda(cls: FiberClass | null): number {
  return cls === 'multimode' ? 1300 : 1550;
}

/** Class of a group index table from its wavelength keys (all multimode or all singlemode), else null. */
function tableClass(rec: Partial<Record<number, number>> | undefined | null): FiberClass | null {
  if (!rec) return null;
  const cs = new Set(Object.keys(rec).map(Number).filter((k) => Number.isFinite(k)).map((k) => wavelengthClass(k)));
  return cs.size === 1 ? ([...cs][0] ?? null) : null;
}

/** Engine fiber element parameters (BSEngine.simulate: { t: 'fiber', len, ...these }) for a multimode type; null for other types (use the engine's own type). */
export function engineFiberParams(fiberType: string): { att: Record<number, number>; bs: Record<number, number>; n: Record<number, number> } | null {
  const key = fiberTypeKey(fiberType);
  const f = key ? MULTIMODE_FIBER[key] : undefined;
  if (!f) return null;
  return { att: { ...f.attDbKm }, bs: { ...MM_OTDR_BSC_DB }, n: { ...f.n } };
}

/** Message prefix of the wavelength / fiber class warning (callers put it first). */
export const MISMATCH_PREFIX = 'Wavelength and fiber type do not match';

/**
 * Warning when an OTDR wavelength does not belong to the fiber's class: a multimode wavelength
 * (850 / 1300 nm) on a singlemode cable, or a singlemode one (1310 nm and up) on a multimode cable.
 * null when they match or the class of either cannot be told. `what` names the fiber ("the cable").
 */
export function wavelengthFiberMismatch(fiberType: string | undefined, spec: Partial<Record<number, number>> | undefined, lambdaNm: number, what: string, specText?: string): string | null {
  const lc = wavelengthClass(lambdaNm);
  const fc = fiberClassOf(fiberType, specText) ?? tableClass(spec);
  if (!lc || !fc || lc === fc) return null;
  const key = fiberTypeKey(fiberType) ?? '';
  const mm = MULTIMODE_FIBER[key];
  const typeWords = mm ? (String(fiberType).trim().toUpperCase() === key ? mm.label : `${fiberType} (${mm.label})`) : `${fiberType ?? 'of unknown type'} (${fc})`;
  const specCls = specText ? fiberClassOf(null, specText) : null;
  const specNote = specCls && specCls !== fc ? ` Its spec text ("${String(specText).slice(0, 60)}") reads as ${specCls}: check which the as-built should say.` : '';
  if (lc === 'multimode' && lambdaNm >= 1295) {
    return `${MISMATCH_PREFIX}: the trace is at ${lambdaNm} nm, the multimode OTDR wavelength (singlemode OTDRs use 1310 nm), but ${what} is ${typeWords}. If the unit is a multimode OTDR, it is on the wrong fiber or the wrong route and the distance cannot be trusted; if it is a singlemode OTDR that labels its port 1300 nm, the distance is fine.${specNote}`;
  }
  const otdr = lc === 'multimode' ? 'a multimode OTDR on singlemode fiber' : 'a singlemode OTDR on multimode fiber';
  return `${MISMATCH_PREFIX}: the trace is at ${lambdaNm} nm, a ${lc} OTDR wavelength, but ${what} is ${typeWords}. That is ${otdr} or the wrong route, and neither the distance nor the loss can be trusted: the group index used is the ${fc} value at its nearest tabulated wavelength, not one measured at ${lambdaNm} nm. Check the route, the fiber type on the as-built and the OTDR port; ${fc} fiber is shot at ${wavelengthPair(fc)} nm.${specNote}`;
}

export interface LambdaValue { value: number; how: 'exact' | 'interpolated' | 'extrapolated' | 'single' | 'other-class'; from: number[] }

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

/**
 * atLambda within the wavelength's fiber class: only the table's wavelengths of the same class
 * (multimode 850 / 1300 nm, or singlemode 1310 nm and up) are interpolated or extrapolated. When the
 * table has none, the value at the nearest tabulated wavelength is returned as is ('other-class'):
 * extrapolating a singlemode table down to 850 nm, or a multimode one up to 1550 nm, has no physical basis.
 * For a table of one class read at a wavelength of the same class this is exactly atLambda.
 */
export function atLambdaInClass(rec: Partial<Record<number, number>> | undefined | null, lambdaNm: number): LambdaValue | null {
  if (!rec) return null;
  const keys = Object.keys(rec).map(Number).filter((k) => Number.isFinite(k) && typeof rec[k] === 'number' && Number.isFinite(rec[k] as number));
  if (!keys.length) return null;
  const cls = wavelengthClass(lambdaNm);
  const same = keys.filter((k) => wavelengthClass(k) === cls);
  if (same.length === keys.length) return atLambda(rec, lambdaNm);
  if (same.length) return atLambda(Object.fromEntries(same.map((k) => [k, rec[k] as number])), lambdaNm);
  const k = keys.slice().sort((a, b) => Math.abs(a - lambdaNm) - Math.abs(b - lambdaNm) || a - b)[0];
  return { value: rec[k] as number, how: 'other-class', from: [k] };
}

export interface GroupIndexPick { n: number; source: string; warning: string | null }

/**
 * Group index for a wavelength: the given spec table first, then the typical table for the fiber type,
 * then (type not recognized) G.652.D typical, or 50/125 multimode typical when the wavelength is a
 * multimode one. `what` names the fiber in warnings ("the cable", "the fiber after SC-A").
 * Values are never extrapolated between multimode and singlemode wavelengths (atLambdaInClass).
 */
export function pickGroupIndex(spec: Partial<Record<number, number>> | undefined, fiberType: string | undefined, lambdaNm: number, what: string): GroupIndexPick {
  const s = atLambdaInClass(spec, lambdaNm);
  if (s) {
    if (s.how === 'exact') return { n: s.value, source: 'cable spec', warning: null };
    const note = s.how === 'single' ? `only ${s.from[0]} nm given, used as is`
      : s.how === 'other-class' ? `the ${s.from[0]} nm value, used as is (not extrapolated between singlemode and multimode wavelengths)`
        : `${s.how} from ${s.from.join('/')} nm`;
    return { n: s.value, source: `cable spec (${note})`, warning: `${cap(what)} spec gives no group index at ${lambdaNm} nm; ${round(s.value, 5)} ${note}.` };
  }
  const key0 = fiberTypeKey(fiberType);
  const mmUnknown = !key0 && wavelengthClass(lambdaNm) === 'multimode' && fiberClassOf(fiberType) !== 'singlemode';
  const key = key0 ?? (mmUnknown ? 'MM' : 'G652D');
  const t = atLambdaInClass(TYPICAL_GROUP_INDEX[key], lambdaNm) as LambdaValue;
  const mm = MULTIMODE_FIBER[key];
  const label = !key0 ? (mmUnknown ? `typical ${mm.label}, ${mm.source} (fiber type not recognized; ${lambdaNm} nm is a multimode wavelength)` : 'typical G.652.D (fiber type not recognized)')
    : mm ? `typical ${mm.label}, ${mm.source}` : `typical ${key}`;
  const at = t.how === 'other-class' ? ` at ${t.from[0]} nm (the table has no ${lambdaNm} nm value)` : '';
  return {
    n: t.value,
    source: label + (t.how === 'other-class' ? `, ${t.from[0]} nm value` : ''),
    warning: `No group index in the spec for ${what} at ${lambdaNm} nm; used ${label} value ${round(t.value, 5)}${at}. Put the cable data sheet IOR on the route.`,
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
