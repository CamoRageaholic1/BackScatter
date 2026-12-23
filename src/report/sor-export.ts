/**
 * sorWithEvents: the same trace with the event table replaced (the labeled / hand-added table), as a
 * Telcordia SR-4731 Issue 2 file written by src/sor/write.ts writeSor.
 *
 * What writeSor cannot express is patched into its output afterwards, at positions found by walking
 * the blocks it wrote (checked against what was written, so a layout change fails loudly), and the
 * checksum is recomputed (CRC-16/CCITT-FALSE over the file up to the checksum, as writeSor does):
 *
 *  1. Event origin. SR-4731 KeyEvents stores an 8 character type per event: a 6 character event code
 *     and a 2 character loss measurement technique. Code byte 1 is 0 non-reflective, 1 reflective, 2
 *     saturated reflective; byte 2 is A added by user, M moved by user, E end of fibre, F found by
 *     software, O out of range, D modified end of fibre; bytes 3-6 are a landmark number or 9999
 *     (the otdrs documentation of SR-4731: https://docs.rs/otdrs/latest/otdrs/types/struct.KeyEvent.html;
 *     pyOTDR reads A as manual: https://github.com/sid5432/pubOTDR/wiki). writeSor always writes F
 *     (or E). Here: an event a person added gets A (parseSor: origin 'added'); an event a person
 *     labeled gets M, the one SR-4731 code for a software event a person changed (parseSor: origin
 *     'manual'; SR-4731 has no separate code for "classified by hand"). The end of fibre keeps E even
 *     when a person marked it, because that byte also says "end" and every reader looks for E (D, the
 *     code for a modified end, is not read as the end by parseSor or pyOTDR); its comment says so.
 *     Events from the file keep their landmark number and loss technique (e.g. 2P) and comment.
 *  2. FxdParams fields writeSor leaves at zero or derives: acquisition offset (so events and samples
 *     keep the same frame), actual wavelength, acquisition range, front panel offset, noise floor,
 *     power offset, units, trace type and window, all as stored in the source file. When parseSor had
 *     to realign the trace (a re-saved file whose offsets disagree with its events), the acquisition
 *     offset is written so the header matches the frame the analysis used.
 *
 * Not carried over: vendor blocks, LnkParams (landmarks), extra pulse widths and their traces, the
 * stored event marker positions (writeSor computes them from each event's position and the pulse).
 * v1 files are written as Issue 2 (fiber type 0 and averaging time 0 where v1 stores none).
 */
import type { EventRole, SorFile } from '../contract.js';
import { crc16CcittFalse } from '../sor/crc.js';
import { MAX_KEY_EVENTS, mToTime, spacingToM, timeToM } from '../sor/parse.js';
import { writeSor } from '../sor/write.js';
import { ROLE_LABEL } from '../trace/labels.js';
import { num, plain } from './text.js';

/** An event for the file. TraceEvent (src/contract.ts) fits as is. */
export interface SorExportEvent {
  id?: string;
  /** Display metres in the key-event frame (TraceEvent.xM). Events before 0 cannot be stored and are left out. */
  xM: number;
  /** TraceEventType; 'end' (or role 'end') is the end of fibre. */
  type?: string;
  lossDb?: number | null;
  reflDb?: number | null;
  saturated?: boolean;
  attBeforeDbPerKm?: number | null;
  role?: EventRole | null;
  flags?: string[];
  source?: string;
  /** Explicit origin. Otherwise: 'added' for source 'manual' or flag 'user-added'; 'manual' for a role or flag 'user-label'. */
  origin?: 'software' | 'manual' | 'added';
  comment?: string;
}

export interface SorExportOptions {
  /** Override the KeyEvents summary (end-to-end loss and markers, ORL). Default: the file's, with the loss end moved to a new end event. */
  summary?: Partial<SorFile['eventSummary']>;
}

type Origin = 'software' | 'manual' | 'added';

/** What the caller says about who placed the event (null: nothing, keep the file's own code). */
function originOf(e: SorExportEvent): Origin | null {
  if (e.origin === 'software' || e.origin === 'manual' || e.origin === 'added') return e.origin;
  const f = Array.isArray(e.flags) ? e.flags : [];
  if (e.source === 'manual' || f.includes('user-added')) return 'added';
  if (e.role || f.includes('user-label')) return 'manual';
  return null;
}

const PLAUSIBLE = (gi: number) => gi >= 1.3 && gi <= 1.7;

/** Byte positions of the blocks in an SR-4731 Issue 2 file (from its Map block). */
function blockOffsets(b: Uint8Array): Map<string, { offset: number; size: number }> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (!(b[0] === 0x4d && b[1] === 0x61 && b[2] === 0x70 && b[3] === 0)) throw new Error('sorWithEvents: writeSor output has no Issue 2 map');
  let p = 4 + 2;
  const mapSize = dv.getUint32(p, true); p += 4;
  const count = dv.getUint16(p, true); p += 2;
  const out = new Map<string, { offset: number; size: number }>();
  let off = mapSize;
  for (let i = 0; i < count - 1; i++) {
    let e = p;
    while (b[e] !== 0) e++;
    const name = String.fromCharCode(...b.subarray(p, e));
    p = e + 1 + 2;
    const size = dv.getUint32(p, true); p += 4;
    out.set(name, { offset: off, size });
    off += size;
  }
  return out;
}

function expectName(b: Uint8Array, at: number, name: string): number {
  for (let i = 0; i < name.length; i++) if (b[at + i] !== name.charCodeAt(i)) throw new Error(`sorWithEvents: ${name} block not where the map says`);
  if (b[at + name.length] !== 0) throw new Error(`sorWithEvents: ${name} block header`);
  return at + name.length + 1;
}

/**
 * The file with its event table replaced. Samples, settings and the cable, fiber and location text are
 * kept as they were; see the notes at the top for what is patched and what is not carried over.
 * Throws RangeError for a file that cannot be written (implausible group index, too many events).
 */
export function sorWithEvents(sor: SorFile, events: readonly SorExportEvent[], opts: SorExportOptions = {}): Uint8Array {
  if (!sor || !sor.fixed || !sor.data || !sor.general) throw new TypeError('sorWithEvents: expected a parsed SorFile');
  const fx = sor.fixed;
  const gi = fx.groupIndex;
  if (!(gi > 1 && gi < 2)) throw new RangeError(`sorWithEvents: the file's group index ${gi} cannot be written (SR-4731 writer needs 1 to 2)`);
  // parseSor converts with the stored index when it is plausible, else 1.4682; writeSor converts with the stored one
  const iorEff = PLAUSIBLE(gi) ? gi : 1.4682;
  const toW = (m: number) => timeToM(mToTime(m, iorEff), gi);

  // -- the new table, ordered by distance (stable), each with its original from the file when it is one
  const list = (Array.isArray(events) ? events : []).filter((e) => e && num(e.xM) !== null && e.xM > -0.005)
    .map((e, i) => ({ e, i })).sort((a, b) => a.e.xM - b.e.xM || a.i - b.i).map((x) => x.e);
  if (list.length > MAX_KEY_EVENTS) throw new RangeError(`sorWithEvents: ${list.length} events; a trace holds at most ${MAX_KEY_EVENTS}`);
  const fromFile = (e: SorExportEvent) => {
    const m = typeof e.id === 'string' ? /^sor-(\d+)$/.exec(e.id) : null;
    const o = m ? sor.events[Number(m[1]) - 1] : undefined;
    return o && Math.abs(o.distanceM - e.xM) < 0.05 ? o : undefined;
  };
  const endIdx = (() => {
    const byRole = list.findIndex((e) => e.role === 'end');
    return byRole >= 0 ? byRole : list.findIndex((e) => e.type === 'end');
  })();
  const rows = list.map((e, i) => {
    const o = fromFile(e);
    const origin = originOf(e);
    const flags = Array.isArray(e.flags) ? e.flags : [];
    const isEnd = i === endIdx;
    // the analysis shifts stored reflectances when the unit's backscatter setting is implausible; the
    // file keeps that setting, so it gets the stored value back (a re-analysis shifts it again)
    const refl = o && flags.includes('reflectance-corrected-for-bc') ? o.reflectanceDb : num(e.reflDb) ?? (o ? o.reflectanceDb : null);
    // an event from the file keeps its measured kind (a label never changes what was measured)
    const saturated = !!e.saturated || flags.includes('saturated');
    const kind: 'saturated' | 'reflective' | 'nonreflective' = o && o.kind !== 'unknown' && o.kind !== 'multiple' ? o.kind
      : saturated ? 'saturated' : refl !== null || e.type === 'reflective' ? 'reflective' : 'nonreflective';
    const loss = num(e.lossDb) ?? (o ? o.spliceLossDb : null) ?? 0;
    const slope = num(e.attBeforeDbPerKm) ?? (o && o.slopeDbPerKm ? o.slopeDbPerKm : null) ?? 0;
    const role = typeof e.role === 'string' ? ((ROLE_LABEL as Record<string, string>)[e.role] ?? plain(e.role, 30)) : '';
    const why = origin === 'added' ? (role ? `added by hand: ${role}` : 'added by hand') : origin === 'manual' ? (role ? `marked by hand: ${role}` : 'marked by hand') : '';
    const own = plain(e.comment, 120);
    const comment = [why, own || (o ? o.comment : '')].filter(Boolean).join('; ').slice(0, 160);
    // origin byte: E for the end, else A / M / F; an event from the file nobody changed keeps its own (e.g. O)
    let code2: string;
    if (isEnd) code2 = 'E';
    else if (origin === 'added') code2 = 'A';
    else if (origin === 'manual') code2 = 'M';
    else if (origin === 'software') code2 = 'F';
    else if (o && /^[A-Z]$/.test(o.typeCode[1]) && o.typeCode[1] !== 'E') code2 = o.typeCode[1];
    else code2 = flags.includes('user-marked') ? 'M' : 'F';
    const tail = o && /^[\x20-\x7e]{6}$/.test(o.typeCode.slice(2, 8)) ? o.typeCode.slice(2, 8) : '9999LS';
    return { distanceM: toW(Math.max(0, e.xM)), spliceLossDb: loss, reflectanceDb: refl, slopeDbPerKm: slope, isEnd, kind, comment, code2, tail };
  });

  // -- summary: the file's, the loss end at the new end event when the end moved
  const s0 = sor.eventSummary ?? ({} as SorFile['eventSummary']);
  const so = opts.summary ?? {};
  const origEnd = sor.events.find((x) => x.isEnd);
  const newEnd = endIdx >= 0 ? list[endIdx] : undefined;
  const endMoved = !!newEnd && !(origEnd && Math.abs(origEnd.distanceM - newEnd.xM) < 0.05);
  const pick = (k: keyof SorFile['eventSummary'], dflt: number | null) => { const v = so[k]; return v === null || v === undefined ? dflt : v; };
  const m = (v: number | null) => (v === null ? undefined : toW(v));
  const summary = {
    totalLossDb: pick('totalLossDb', s0.totalLossDb) ?? 0,
    fiberStartM: m(pick('fiberStartM', s0.fiberStartM)) ?? 0,
    fiberLengthM: m(pick('fiberLengthM', endMoved ? Math.max(0, newEnd!.xM) : s0.fiberLengthM)),
    orlDb: pick('orlDb', s0.orlDb) ?? 0,
    orlStartM: m(pick('orlStartM', s0.orlStartM)) ?? 0,
    orlEndM: m(pick('orlEndM', s0.orlEndM)),
  };

  // samples: parseSor holds them as float32 of -raw x scale / 1e6; snapped back onto the stored grid (as
  // float64) they are written back exactly (float32 noise, e.g. -65.535 read as -65.53500366, would
  // otherwise make writeSor pick a coarser scale)
  const src = sor.data.samplesDb;
  const tr = Array.isArray(sor.data.traces) ? sor.data.traces : [];
  const sc = tr.length && tr[0].scale > 0 && (tr.length === 1 || tr[0].points === src.length || tr.every((x) => x.scale === tr[0].scale)) ? tr[0].scale : null;
  // (a level above 0 dB does not fit the format: written a full turn lower, as the OTDR stored it, src/sor/turnover.ts. Else writeSor
  // would move the whole trace down)
  const raw = (v: number, scale: number) => { const r = Math.round((-v * 1e6) / scale); return r < 0 ? r + 65536 : r; };
  const samples = sc ? Float64Array.from(src, (v) => (-raw(v, sc) * sc) / 1e6) : src;

  const g = sor.general;
  const bytes = writeSor({
    general: {
      language: g.language, cableId: g.cableId, fiberId: g.fiberId, fiberType: g.fiberType ?? 0, wavelengthNm: g.wavelengthNm,
      locationA: g.locationA, locationB: g.locationB, cableCode: g.cableCode, buildCondition: g.buildCondition,
      userOffset: g.userOffset, userOffsetDistance: g.userOffsetDistance ?? 0, operator: g.operator, comment: g.comment,
    },
    supplier: { ...sor.supplier },
    wavelengthNm: g.wavelengthNm || Math.round(fx.actualWavelengthNm),
    pulseNs: fx.pulseWidthsNs[0],
    groupIndex: gi,
    backscatterCoefDb: fx.backscatterCoefDb,
    averages: fx.averages,
    averagingTimeS: fx.averagingTimeS ?? 0,
    timestamp: fx.timestamp,
    spacingM: spacingToM(fx.dataSpacing[0], gi), // writes the stored spacing back exactly
    samplesDb: samples,
    events: rows.map((r) => ({ distanceM: r.distanceM, spliceLossDb: r.spliceLossDb, reflectanceDb: r.reflectanceDb, slopeDbPerKm: r.slopeDbPerKm, isEnd: r.isEnd, kind: r.kind, comment: r.comment })),
    eventSummary: summary,
    thresholds: { lossDb: fx.lossThresholdDb, reflDb: fx.reflThresholdDb, eofDb: fx.eofThresholdDb },
  });

  const out = bytes.slice();
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const blocks = blockOffsets(out);

  // -- FxdParams (Issue 2 layout, one pulse width, as writeSor writes it)
  {
    const b = blocks.get('FxdParams');
    if (!b) throw new Error('sorWithEvents: writeSor output has no FxdParams');
    const p = expectName(out, b.offset, 'FxdParams');
    const at = { ts: p, units: p + 4, aw: p + 6, ao: p + 8, aod: p + 12, tpw: p + 16, pulse: p + 18, ds: p + 20, pts: p + 24, gi: p + 28, bc: p + 32, avg: p + 34, at: p + 38,
      ar: p + 40, ard: p + 44, fpo: p + 48, nfl: p + 52, nfs: p + 54, po: p + 56, lt: p + 58, rt: p + 60, et: p + 62, tt: p + 64, win: p + 66, end: p + 82 };
    if (at.end - b.offset !== b.size || dv.getUint32(at.ts, true) !== fx.timestamp || dv.getUint16(at.tpw, true) !== 1 || dv.getUint32(at.pts, true) !== sor.data.samplesDb.length) {
      throw new Error('sorWithEvents: FxdParams from writeSor is not in the expected layout');
    }
    const u = String(fx.units ?? '');
    if (u.length === 2 && /^[\x20-\x7e]{2}$/.test(u)) { out[at.units] = u.charCodeAt(0); out[at.units + 1] = u.charCodeAt(1); }
    const clampU = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));
    const clampI = (v: number) => Math.max(-0x80000000, Math.min(0x7fffffff, Math.round(v)));
    if (fx.actualWavelengthNm > 0) dv.setUint16(at.aw, clampU(fx.actualWavelengthNm * 10, 0xffff), true);
    const d = sor.data as SorFile['data'] & { offsetM?: number; offsetSource?: string };
    const aoRaw = d.offsetSource === 'aligned' && num(d.offsetM) !== null
      ? mToTime(d.offsetM! + timeToM(g.userOffset, iorEff), iorEff)
      : fx.acquisitionOffset;
    dv.setInt32(at.ao, clampI(aoRaw), true);
    dv.setInt32(at.aod, clampI(fx.acquisitionOffsetDistance ?? 0), true);
    dv.setUint32(at.ar, clampU(fx.acquisitionRange, 0xffffffff), true);
    if (fx.acquisitionRangeDistance !== null) dv.setInt32(at.ard, clampI(fx.acquisitionRangeDistance), true);
    dv.setInt32(at.fpo, clampI(fx.frontPanelOffset), true);
    dv.setUint16(at.nfl, clampU(fx.noiseFloorLevel, 0xffff), true);
    dv.setInt16(at.nfs, Math.max(-0x8000, Math.min(0x7fff, Math.round(fx.noiseFloorScale))), true);
    dv.setUint16(at.po, clampU(fx.powerOffsetFirstPoint, 0xffff), true);
    const tt = String(fx.traceType ?? '');
    if (tt.length === 2 && /^[\x20-\x7e]{2}$/.test(tt)) { out[at.tt] = tt.charCodeAt(0); out[at.tt + 1] = tt.charCodeAt(1); }
    if (Array.isArray(fx.window) && fx.window.length === 4) fx.window.forEach((v, i) => dv.setInt32(at.win + 4 * i, clampI(v), true));
  }

  // -- KeyEvents: origin byte, landmark and loss technique per event
  {
    const b = blocks.get('KeyEvents');
    if (!b) throw new Error('sorWithEvents: writeSor output has no KeyEvents');
    let p = expectName(out, b.offset, 'KeyEvents');
    const count = dv.getUint16(p, true); p += 2;
    if (count !== rows.length) throw new Error('sorWithEvents: KeyEvents count differs from the events written');
    for (let i = 0; i < count; i++) {
      if (dv.getUint16(p, true) !== i + 1) throw new Error('sorWithEvents: KeyEvents not in the expected layout');
      const tc = p + 14;
      const r = rows[i];
      out[tc + 1] = r.code2.charCodeAt(0);
      for (let k = 0; k < 6; k++) out[tc + 2 + k] = r.tail.charCodeAt(k);
      p = tc + 8 + 20;
      while (p < b.offset + b.size && out[p] !== 0) p++;
      p++;
    }
  }

  // -- checksum over everything before the two checksum bytes (writeSor puts Cksum last)
  const crc = crc16CcittFalse(out, 0, out.length - 2);
  out[out.length - 2] = crc & 0xff;
  out[out.length - 1] = (crc >>> 8) & 0xff;
  return out;
}
