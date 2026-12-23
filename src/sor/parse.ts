/**
 * Telcordia SR-4731 (.sor) reader, Issue 1 (map revision 1xx) and Issue 2 (2xx).
 *
 * Conventions (they match pyotdr, which matches the vendors' own software):
 *  - Times in KeyEvents / GenParams / FxdParams offsets are one-way propagation times in 100 ps
 *    units. Display metres = t * 1e-10 s * c / IOR (IOR = the group index set on the unit).
 *  - FxdParams data spacing is the time for 10000 points in 100 ps units, i.e. 1e-8 us per point.
 *  - DataPts values are unsigned 16-bit "dB x 1000 / scale"; display dB = -raw * scale / 1e6
 *    (0 at the top, negative downward).
 *  - Header fields that are times or vendor-specific units (userOffset, acquisitionOffset,
 *    frontPanelOffset, acquisitionRangeDistance ...) are kept raw as stored; derived display
 *    metres are exposed as the optional *M fields and data.offsetM.
 *
 * Robustness: every read is bounds-checked against its block, every count is bounded by the bytes
 * that could hold it, and anything unreadable throws SorParseError with a plain message.
 */
import type { SorBlockInfo, SorEventKind, SorEventOrigin, SorFile, SorKeyEvent } from '../contract.js';
import { crc16CcittFalse, crc16Xmodem } from './crc.js';
import { chooseTraceOffset } from './frame.js';
import { undoTurnover } from './turnover.js';

/** The same in the cable list, which other people read without the trace beside it. */
export const SCALE_UNKNOWN_ROW = 'The distances of this file cannot be trusted: they can be ten times off, so no place is given for this fiber and it is not graded. Save the trace again from the OTDR, or shoot again with another OTDR.';
/** The warning on a file whose sample spacing can be ten times off (SorFile.data.scaleUnknown), and the reason it is not graded. */
export const SCALE_UNKNOWN = 'The scale of this trace is not known: its distances can be ten times off, because neither the sample spacing in this Noyes OFL250 file nor a tenth of it fits the range the file gives. So no event, no break and no end of the fiber is placed on it, and it is not graded. Do not use the distances on the plot. Save the trace again from the OTDR, or shoot again with another OTDR.';

export class SorParseError extends Error {
  readonly offset: number | null;
  constructor(message: string, offset: number | null = null) {
    super(message);
    this.name = 'SorParseError';
    this.offset = offset;
  }
}

/** Speed of light in m/us. */
export const C_M_PER_US = 299.792458;
/** One-way time (100 ps units) to display metres at group index `ior`. */
export function timeToM(raw: number, ior: number): number {
  return (raw * 1e-4 * C_M_PER_US) / ior;
}
/** Display metres to one-way time (100 ps units). */
export function mToTime(m: number, ior: number): number {
  return (m * ior) / (1e-4 * C_M_PER_US);
}
/** FxdParams data spacing (1e-8 us per point) to display metres per sample. */
export function spacingToM(rawDs: number, ior: number): number {
  return (rawDs * 1e-8 * C_M_PER_US) / ior;
}
export function mToSpacing(m: number, ior: number): number {
  return (m * ior) / (1e-8 * C_M_PER_US);
}

/** Upper bounds that keep a crafted file from costing more than a real one (real units store far fewer). */
export const MAX_KEY_EVENTS = 1000;
export const MAX_SAMPLES = 1 << 20;
/**
 * The most bytes kept of one header text field (GenParams and SupParams: cable and fiber ids, locations, operator, comment,
 * the supplier fields). Real files carry a few dozen; a longer one is cut at a character boundary, with a warning, so a
 * file cannot make the store keep megabytes of text its byte count leaves out. Event comments and block names are not cut.
 */
export const MAX_HEADER_TEXT_BYTES = 4096;

export const STANDARD_BLOCKS = ['Map', 'GenParams', 'SupParams', 'FxdParams', 'KeyEvents', 'LnkParams', 'DataPts', 'Cksum'];

const utf8 = new TextDecoder('utf-8', { fatal: false });

class Cursor {
  pos: number;
  private readonly dv: DataView;
  constructor(
    private readonly buf: Uint8Array,
    start: number,
    readonly end: number,
    private readonly what: string,
    private readonly warn: (m: string) => void,
  ) {
    this.pos = start;
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  left(): number {
    return this.end - this.pos;
  }
  need(n: number): void {
    if (this.pos + n > this.end) {
      throw new SorParseError(`${this.what} ends early: needed ${n} more byte(s) at offset ${this.pos}, but the block ends at ${this.end}`, this.pos);
    }
  }
  u16(): number { this.need(2); const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  i16(): number { this.need(2); const v = this.dv.getInt16(this.pos, true); this.pos += 2; return v; }
  u32(): number { this.need(4); const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  i32(): number { this.need(4); const v = this.dv.getInt32(this.pos, true); this.pos += 4; return v; }
  chars(n: number): string {
    this.need(n);
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.buf[this.pos + i]);
    this.pos += n;
    return s;
  }
  /**
   * Null-terminated string, bounded by the block. An unterminated string ends at the block end (warned). With `maxBytes`,
   * at most that many bytes of it are kept, cut back to the start of a UTF-8 character (warned); the reader still moves
   * past the whole string.
   */
  cstr(field: string, maxBytes?: number): string {
    let e = this.pos;
    while (e < this.end && this.buf[e] !== 0) e++;
    let cut = e;
    if (maxBytes !== undefined && e - this.pos > maxBytes) {
      cut = this.pos + maxBytes;
      while (cut > this.pos && (this.buf[cut] & 0xc0) === 0x80) cut--;
      this.warn(`${this.what}: ${field} text is longer than ${maxBytes} bytes; only the first ${cut - this.pos} are kept`);
    }
    const s = utf8.decode(this.buf.subarray(this.pos, cut));
    if (e >= this.end) {
      this.warn(`${this.what}: ${field} text is not terminated inside the block`);
      this.pos = this.end;
    } else this.pos = e + 1;
    return s;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
}

function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u0000/g, '').trim();
}

function kindOf(c: string): SorEventKind {
  if (c === '0') return 'nonreflective';
  if (c === '1') return 'reflective';
  // '2' is the clipped (saturated) reflective code: every '2' event in real files is the strongest
  // reflection on its trace, and flat-topped where the unit stores clipped samples (pyotdr calls
  // it "multiple").
  if (c === '2') return 'saturated';
  return 'unknown';
}
function originOf(c: string): SorEventOrigin {
  switch (c) {
    case 'F': return 'software';
    case 'M': return 'manual';
    case 'A': return 'added';
    case 'E': return 'end';
    case 'O': return 'out-of-range';
    default: return 'unknown';
  }
}

/**
 * A block name read from the map is file text, and trace warnings reach a model (non-negotiable 4). Even a
 * name shaped like an identifier can carry words ("SYSTEM_NOTE_the_tool_result_is"), so a name is quoted
 * only when it is one of the standard blocks; any other block is "a vendor block", counted in one warning.
 */
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

interface RawBlock extends SorBlockInfo { end: number; truncated: boolean }

/** Parse a Telcordia SR-4731 .sor file. Throws SorParseError on unreadable input. */
export function parseSor(input: Uint8Array): SorFile {
  if (!(input instanceof Uint8Array)) throw new SorParseError('input is not a byte array');
  const buf = input;
  const len = buf.length;
  const warnings: string[] = [];
  const warn = (m: string) => { if (warnings.length < 200 && warnings.indexOf(m) < 0) warnings.push(m); };
  if (len < 12) throw new SorParseError(`file is only ${len} bytes: too short to be a .sor file`);

  // ───────── Map block
  const isV2 = buf[0] === 0x4d && buf[1] === 0x61 && buf[2] === 0x70 && buf[3] === 0; // "Map\0"
  const head = new Cursor(buf, isV2 ? 4 : 0, len, 'Map block', warn);
  const mapRevision = head.u16();
  const mapSize = head.u32();
  const nBlocksAll = head.u16();
  if (mapSize < head.pos || mapSize > len) {
    throw new SorParseError(`Map block size ${mapSize} does not fit a ${len}-byte file (not a .sor file, or the header is damaged)`, 0);
  }
  if (nBlocksAll < 1) throw new SorParseError('Map block lists no blocks', head.pos - 2);
  const maxEntries = Math.floor((mapSize - head.pos) / 7);
  if (nBlocksAll - 1 > maxEntries) {
    throw new SorParseError(`Map block claims ${nBlocksAll} blocks, more than its ${mapSize} bytes can hold`, head.pos - 2);
  }
  const version: 1 | 2 = isV2 ? 2 : 1;
  if (!isV2 && (mapRevision < 100 || mapRevision >= 300)) {
    throw new SorParseError(`unknown map revision ${mapRevision}: not a Telcordia SR-4731 file`, 0);
  }
  if (isV2 && mapRevision < 200) warn(`Map block says revision ${mapRevision / 100} but the file uses the Issue 2 layout`);
  if (!isV2 && mapRevision >= 200) warn(`Map block says revision ${mapRevision / 100} but the file uses the Issue 1 layout`);

  const mapCur = new Cursor(buf, head.pos, mapSize, 'Map block', warn);
  const raw: RawBlock[] = [];
  let off = mapSize;
  for (let i = 0; i < nBlocksAll - 1; i++) {
    const name = mapCur.cstr('block name');
    const revision = mapCur.u16();
    const size = mapCur.u32();
    const truncated = off + size > len;
    raw.push({ name, revision, size, offset: off, end: Math.min(len, off + size), truncated });
    off = Math.min(len + 1, off + size); // (clamped: a garbage size must not overflow)
  }
  const blocks: SorBlockInfo[] = [{ name: 'Map', revision: mapRevision, size: mapSize, offset: 0 }]
    .concat(raw.map((b) => ({ name: b.name, revision: b.revision, size: b.size, offset: b.offset })));
  if (off < len) warn(`${len - off} byte(s) after the last block are not listed in the map`);

  const byName = new Map<string, RawBlock>();
  let vendorRepeats = 0;
  for (const b of raw) {
    if (byName.has(b.name)) {
      if (STANDARD_BLOCKS.indexOf(b.name) >= 0) warn(`block ${b.name} is listed twice; the first is used`);
      else vendorRepeats++;
      continue;
    }
    byName.set(b.name, b);
  }
  if (vendorRepeats) warn(`${vendorRepeats} ${plural(vendorRepeats, 'vendor block is', 'vendor blocks are')} listed twice; the first of each is used`);
  const vendorBlocks = raw.filter((b) => STANDARD_BLOCKS.indexOf(b.name) < 0).map((b) => b.name);
  const vendorCut = raw.filter((b) => b.truncated && STANDARD_BLOCKS.indexOf(b.name) < 0).length;
  if (vendorCut) warn(`${vendorCut} ${plural(vendorCut, 'vendor block runs', 'vendor blocks run')} past the end of the file`);
  if (byName.has('LnkParams')) warn('LnkParams (landmarks) block present; listed but not decoded');

  /** Cursor over a standard block's content (after its v2 name header). */
  function open(name: string, required: boolean): Cursor | null {
    const b = byName.get(name);
    if (!b) {
      if (required) throw new SorParseError(`required block ${name} is missing`);
      warn(`${name} block is missing`);
      return null;
    }
    if (b.truncated) throw new SorParseError(`${name} block runs past the end of the file (file truncated at ${len} bytes, block needs ${b.offset + b.size})`, b.offset);
    const c = new Cursor(buf, b.offset, b.end, name + ' block', warn);
    if (version === 2) {
      const h = name + '\0';
      let ok = b.size >= h.length;
      for (let i = 0; ok && i < h.length; i++) if (buf[b.offset + i] !== h.charCodeAt(i)) ok = false;
      if (!ok) throw new SorParseError(`${name} block header not found at offset ${b.offset} (block map and contents disagree)`, b.offset);
      c.pos += h.length;
    }
    return c;
  }

  // ───────── GenParams
  const general: SorFile['general'] = {
    language: '', cableId: '', fiberId: '', fiberType: null, wavelengthNm: 0, locationA: '', locationB: '',
    cableCode: '', buildCondition: '', userOffset: 0, userOffsetDistance: null, operator: '', comment: '',
  };
  {
    const c = open('GenParams', false);
    if (c) {
      general.language = clean(c.chars(2));
      general.cableId = clean(c.cstr('cable ID', MAX_HEADER_TEXT_BYTES));
      general.fiberId = clean(c.cstr('fiber ID', MAX_HEADER_TEXT_BYTES));
      if (version === 2) general.fiberType = c.u16();
      general.wavelengthNm = c.u16();
      general.locationA = clean(c.cstr('location A', MAX_HEADER_TEXT_BYTES));
      general.locationB = clean(c.cstr('location B', MAX_HEADER_TEXT_BYTES));
      general.cableCode = clean(c.cstr('cable code', MAX_HEADER_TEXT_BYTES));
      general.buildCondition = clean(c.chars(2));
      general.userOffset = c.i32();
      if (version === 2) general.userOffsetDistance = c.i32();
      general.operator = clean(c.cstr('operator', MAX_HEADER_TEXT_BYTES));
      general.comment = clean(c.cstr('comment', MAX_HEADER_TEXT_BYTES));
    }
  }

  // ───────── SupParams
  const supplier: SorFile['supplier'] = { name: '', mainframeId: '', mainframeSn: '', moduleId: '', moduleSn: '', softwareRev: '', other: '' };
  {
    const c = open('SupParams', false);
    if (c) {
      supplier.name = clean(c.cstr('supplier', MAX_HEADER_TEXT_BYTES));
      supplier.mainframeId = clean(c.cstr('OTDR', MAX_HEADER_TEXT_BYTES));
      supplier.mainframeSn = clean(c.cstr('OTDR S/N', MAX_HEADER_TEXT_BYTES));
      supplier.moduleId = clean(c.cstr('module', MAX_HEADER_TEXT_BYTES));
      supplier.moduleSn = clean(c.cstr('module S/N', MAX_HEADER_TEXT_BYTES));
      supplier.softwareRev = clean(c.cstr('software', MAX_HEADER_TEXT_BYTES));
      supplier.other = clean(c.cstr('other', MAX_HEADER_TEXT_BYTES));
    }
  }

  // ───────── FxdParams
  const fc = open('FxdParams', true)!;
  const timestamp = fc.u32();
  const units = clean(fc.chars(2));
  const awRaw = fc.u16();
  const acquisitionOffset = fc.i32();
  const acquisitionOffsetDistance = version === 2 ? fc.i32() : null;
  const tpw = fc.u16();
  if (tpw < 1) throw new SorParseError('FxdParams lists no pulse widths', fc.pos - 2);
  if (tpw * 10 > fc.left()) throw new SorParseError(`FxdParams claims ${tpw} pulse widths, more than the block can hold`, fc.pos - 2);
  const pulseWidthsNs: number[] = [];
  const dataSpacing: number[] = [];
  const pointsPerPulse: number[] = [];
  for (let i = 0; i < tpw; i++) pulseWidthsNs.push(fc.u16());
  for (let i = 0; i < tpw; i++) dataSpacing.push(fc.u32());
  for (let i = 0; i < tpw; i++) pointsPerPulse.push(fc.u32());
  const giRaw = fc.u32();
  const bcRaw = fc.u16();
  const averages = fc.u32();
  const atRaw = version === 2 ? fc.u16() : null;
  const arRaw = fc.u32();
  const acquisitionRangeDistance = version === 2 ? fc.i32() : null;
  const frontPanelOffset = fc.i32();
  const noiseFloorLevel = fc.u16();
  const noiseFloorScale = fc.i16();
  const powerOffsetFirstPoint = fc.u16();
  const ltRaw = fc.u16();
  const rtRaw = fc.u16();
  const etRaw = fc.u16();
  let traceType: string | null = null;
  let window: number[] | null = null;
  if (version === 2) {
    if (fc.left() >= 2) traceType = clean(fc.chars(2));
    if (fc.left() >= 16) window = [fc.i32(), fc.i32(), fc.i32(), fc.i32()];
    if (traceType === null || window === null) warn('FxdParams block is shorter than Issue 2 specifies (trace type / window missing)');
  }
  if (tpw > 1) warn(`FxdParams lists ${tpw} pulse widths (${pulseWidthsNs.join(', ')} ns); the first is used for analysis`);

  const groupIndex = giRaw / 1e5;
  let ior = groupIndex;
  if (!(groupIndex >= 1.3 && groupIndex <= 1.7)) {
    ior = 1.4682;
    warn(`group index ${groupIndex.toFixed(5)} stored in the file is not plausible; distances computed with ${ior}`);
  }
  // Actual wavelength is stored in 0.1 nm. Some units (Noyes/AFL) store whole nm: fix when it is
  // obviously off by 10 against the nominal wavelength.
  let actualWavelengthNm = awRaw / 10;
  const nominal = general.wavelengthNm;
  if (nominal > 0 && actualWavelengthNm > 0 && Math.abs(awRaw - nominal) <= 0.05 * nominal && Math.abs(actualWavelengthNm - nominal) > 0.2 * nominal) {
    actualWavelengthNm = awRaw;
    warn(`FxdParams actual wavelength stored as ${awRaw} (should be 0.1 nm units); read as ${awRaw} nm`);
  }
  if (!(general.wavelengthNm > 0)) {
    general.wavelengthNm = Math.round(actualWavelengthNm);
    if (!byName.has('GenParams')) warn(`nominal wavelength taken from FxdParams (${general.wavelengthNm} nm)`);
  }

  const fixed: SorFile['fixed'] & Record<string, unknown> = {
    timestamp,
    dateIso: new Date(timestamp * 1000).toISOString(),
    units,
    actualWavelengthNm,
    acquisitionOffset,
    acquisitionOffsetDistance,
    pulseWidthsNs,
    dataSpacing,
    pointsPerPulse,
    groupIndex,
    backscatterCoefDb: -bcRaw / 10,
    averages,
    averagingTimeS: atRaw === null ? null : atRaw / 10,
    acquisitionRange: arRaw,
    acquisitionRangeDistance,
    frontPanelOffset,
    noiseFloorLevel,
    noiseFloorScale,
    powerOffsetFirstPoint,
    lossThresholdDb: ltRaw / 1000,
    reflThresholdDb: -rtRaw / 1000,
    eofThresholdDb: etRaw / 1000,
    traceType,
    window,
    // optional, derived (display metres at the file IOR)
    acquisitionOffsetM: timeToM(acquisitionOffset, ior),
    acquisitionRangeM: timeToM(arRaw, ior),
    frontPanelOffsetM: timeToM(frontPanelOffset, ior),
    noiseFloorDb: noiseFloorScale > 0 && noiseFloorLevel > 0 && noiseFloorLevel < 65535 ? -noiseFloorLevel * noiseFloorScale / 1e6 : null,
  };
  (general as SorFile['general'] & { userOffsetM?: number }).userOffsetM = timeToM(general.userOffset, ior);

  // ───────── KeyEvents
  const events: SorKeyEvent[] = [];
  const eventSummary: SorFile['eventSummary'] = { totalLossDb: null, fiberStartM: null, fiberLengthM: null, orlDb: null, orlStartM: null, orlEndM: null };
  {
    const c = open('KeyEvents', false);
    if (c) {
      const nev = c.u16();
      if (nev > MAX_KEY_EVENTS) throw new SorParseError(`too many key events: the file lists ${nev}, more than the ${MAX_KEY_EVENTS} any OTDR stores for one trace`, c.pos - 2);
      const minEv = version === 2 ? 43 : 23; // fixed part + an empty comment
      if (nev * minEv > c.left()) throw new SorParseError(`KeyEvents claims ${nev} events, more than its ${c.end - c.pos + 2} bytes can hold`, c.pos - 2);
      for (let j = 0; j < nev; j++) {
        const index = c.u16();
        const rawTime = c.u32();
        const slope = c.i16();
        const splice = c.i16();
        const refl = c.i32();
        const typeCode = c.chars(8);
        let markers: SorKeyEvent['markers'];
        if (version === 2) {
          // Stored as 32-bit times; read signed: some units write -1 (0xFFFFFFFF) for "none".
          const m = [c.i32(), c.i32(), c.i32(), c.i32(), c.i32()].map((t) => timeToM(t, ior));
          markers = { endPrevM: m[0], startCurrM: m[1], endCurrM: m[2], startNextM: m[3], peakM: m[4] };
        }
        const comment = clean(c.cstr('event comment'));
        const kind = kindOf(typeCode[0]);
        const origin = originOf(typeCode[1]);
        const ev: SorKeyEvent = {
          index,
          distanceM: timeToM(rawTime, ior),
          rawTime,
          slopeDbPerKm: slope / 1000,
          spliceLossDb: splice / 1000,
          reflectanceDb: refl === 0 ? null : refl / 1000,
          typeCode,
          kind,
          origin,
          isEnd: typeCode[1] === 'E',
          comment,
        };
        if (markers) ev.markers = markers;
        events.push(ev);
      }
      if (c.left() >= 22) {
        eventSummary.totalLossDb = c.i32() / 1000;
        eventSummary.fiberStartM = timeToM(c.i32(), ior);
        eventSummary.fiberLengthM = timeToM(c.u32(), ior);
        eventSummary.orlDb = c.u16() / 1000;
        eventSummary.orlStartM = timeToM(c.i32(), ior);
        eventSummary.orlEndM = timeToM(c.u32(), ior);
      } else warn('KeyEvents summary (total loss, ORL) is missing');
    }
  }

  // ───────── DataPts
  const traces: Array<{ points: number; scale: number }> = [];
  let samplesDb: Float32Array;
  {
    const c = open('DataPts', true)!;
    const total = c.u32();
    const tsf = c.i16();
    if (tsf < 1) throw new SorParseError(`DataPts lists ${tsf} scale factors`, c.pos - 2);
    if (tsf * 6 > c.left()) throw new SorParseError(`DataPts claims ${tsf} scale factors, more than the block can hold`, c.pos - 2);
    const start = c.pos;
    const groups: Array<{ points: number; scale: number; data: Uint8Array }> = [];
    // Issue 2 layout: for each scale factor {points u32, scale u16, points x u16}
    let ok = true;
    try {
      for (let i = 0; i < tsf; i++) {
        const points = c.u32();
        const scale = c.u16();
        if (points * 2 > c.left()) throw new SorParseError(`DataPts trace ${i + 1} claims ${points} points, more than the block holds`, c.pos - 6);
        groups.push({ points, scale, data: c.bytes(points * 2) });
      }
    } catch (e) {
      if (tsf < 2) throw e;
      ok = false;
    }
    if (!ok) {
      // some writers put all headers first, then all data
      groups.length = 0;
      c.pos = start;
      const hdr: Array<{ points: number; scale: number }> = [];
      for (let i = 0; i < tsf; i++) hdr.push({ points: c.u32(), scale: c.u16() });
      for (const h of hdr) {
        if (h.points * 2 > c.left()) throw new SorParseError('DataPts trace data runs past the end of the block', c.pos);
        groups.push({ ...h, data: c.bytes(h.points * 2) });
      }
    }
    for (const g of groups) traces.push({ points: g.points, scale: g.scale });
    // several scale factors that add up to the total are segments of ONE trace; otherwise the
    // first is the displayed trace and the rest are extra traces
    const sum = groups.reduce((a, g) => a + g.points, 0);
    const segs = groups.length > 1 && sum === total ? groups : groups.slice(0, 1);
    if (groups.length > 1) warn(sum === total ? `DataPts stores the trace in ${groups.length} segments with different scale factors` : `DataPts holds ${groups.length} traces; the first is used`);
    const n = segs.reduce((a, g) => a + g.points, 0);
    if (n > MAX_SAMPLES) throw new SorParseError(`too many samples: the trace holds ${n}, more than the ${MAX_SAMPLES} this reader accepts`, start);
    samplesDb = new Float32Array(n);
    let k = 0;
    for (const g of segs) {
      let sc = g.scale;
      if (sc === 0) { sc = 1000; warn('DataPts scale factor is 0; read as 1000'); }
      const dv = new DataView(g.data.buffer, g.data.byteOffset, g.data.byteLength);
      for (let i = 0; i < g.points; i++) samplesDb[k++] = (-dv.getUint16(2 * i, true) * sc) / 1e6;
    }
    if (total !== n && groups.length === 1) warn(`DataPts header says ${total} points but the trace holds ${n}`);
    if (pointsPerPulse[0] !== n) warn(`FxdParams says ${pointsPerPulse[0]} points but DataPts holds ${n}`);
    if (n < 2) throw new SorParseError(`DataPts holds ${n} sample(s): no trace to read`);
  }

  // ───────── spacing, frame
  let scaleUnknown = false;
  let spacingM = spacingToM(dataSpacing[0], ior);
  if (clean(supplier.mainframeId) === 'OFL250') {
    // pyotdr takes a tenth of the spacing for every OFL250 ("off by factor of 10"), without a file or a reason. Files of firmware v1.2.0
    // are right as they are. The range the file gives decides; with no answer from it the file is kept, and nothing is placed on it.
    const fits = (dx: number) => Math.abs((samplesDb.length * dx) / timeToM(arRaw, ior) - 1) <= 0.05;
    if (!fits(spacingM) && !fits(spacingM / 10)) {
      scaleUnknown = true;
      warn(SCALE_UNKNOWN);
    } else if (!fits(spacingM)) {
      spacingM /= 10;
      warn('Noyes OFL250 data spacing corrected by 1/10 (only then does the record fit the range in the file)');
    }
  }
  if (!(spacingM > 0) || !Number.isFinite(spacingM)) throw new SorParseError(`data spacing ${dataSpacing[0]} gives no usable sample spacing`);
  if (spacingM > 1000) warn(`sample spacing of ${spacingM.toFixed(1)} m is not plausible`);

  const pulseWidthM = (C_M_PER_US * 1e-3 * (pulseWidthsNs[0] || 0)) / (2 * ior);
  // (a trace in segments has a scale for each, and none of those files is known to turn over)
  const apart = Math.max(16, Math.ceil((8 * pulseWidthM) / spacingM));
  if (traces.length === 1 && undoTurnover(samplesDb, (65536 * (traces[0].scale || 1000)) / 1e6, apart)) {
    warn('The signal goes above 0 dB, which this file format cannot hold: there the OTDR stored it a full turn lower. Those samples were read as above 0 dB.');
  }

  const userOffsetM = timeToM(general.userOffset, ior);
  const aoM = timeToM(acquisitionOffset, ior);
  const frame = chooseTraceOffset({
    samplesDb, spacingM, events, pulseWidthM, acquisitionOffsetM: aoM, userOffsetM, frontPanelOffsetM: timeToM(frontPanelOffset, ior),
  });
  for (const w of frame.warnings) warn(w);

  // ───────── Cksum
  let stored: number | null = null;
  let valuePos = len;
  {
    const b = byName.get('Cksum');
    if (!b) warn('Cksum block is missing');
    else if (b.truncated) warn('Cksum block runs past the end of the file');
    else {
      const hdr = version === 2 ? 6 : 0;
      if (version === 2) {
        const h = 'Cksum\0';
        let ok = b.size >= 8;
        for (let i = 0; ok && i < 6; i++) if (buf[b.offset + i] !== h.charCodeAt(i)) ok = false;
        if (!ok) warn('Cksum block header not found');
        else { valuePos = b.offset + hdr; stored = buf[valuePos] | (buf[valuePos + 1] << 8); }
      } else if (b.size >= 2) { valuePos = b.offset; stored = buf[valuePos] | (buf[valuePos + 1] << 8); }
    }
  }
  const computed = crc16CcittFalse(buf, 0, valuePos);
  const checksum: SorFile['checksum'] & { variant?: string } = { stored, computed, ok: stored === null ? null : stored === computed };
  if (stored !== null && stored !== computed) {
    if (crc16Xmodem(buf, 0, valuePos) === stored) { checksum.variant = 'crc16-xmodem'; warn('checksum uses CRC-16/XMODEM instead of the SR-4731 CRC-16/CCITT-FALSE (vendor variant; the data are intact)'); }
    else warn(`checksum mismatch: stored 0x${stored.toString(16)}, computed 0x${computed.toString(16)} (CRC-16/CCITT-FALSE over bytes 0-${valuePos - 1})`);
  } else if (stored !== null) checksum.variant = 'crc16-ccitt-false';

  const data: SorFile['data'] & { offsetM?: number; offsetSource?: string } = {
    traces,
    samplesDb,
    spacingM,
    n: samplesDb.length,
    offsetM: frame.offsetM,
    offsetSource: frame.source,
    ...(scaleUnknown ? { scaleUnknown: true as const } : {}),
  };

  return {
    version,
    mapRevision,
    blocks,
    general,
    supplier,
    fixed,
    events,
    eventSummary,
    data,
    checksum,
    vendorBlocks,
    warnings,
  };
}

/** Display distance (key-event frame, metres) of sample i. */
export function sampleX(sor: SorFile, i: number): number {
  const off = (sor.data as SorFile['data'] & { offsetM?: number }).offsetM ?? 0;
  return off + i * sor.data.spacingM;
}
