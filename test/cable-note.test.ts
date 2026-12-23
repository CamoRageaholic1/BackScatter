// Where the distances in the PDFs count from, and that the notes say so. In the cable PDF 'Fault at' and 'Worst event' are the
// OTDR's readings, 'Length' and the distance under 'Likely cable damage' count from the start of the fiber. The OTDR reads from
// its port (the launch cable included), or from a zero point set on it (a user offset in the file), which is the end of the launch
// cable only when the offset is as long as the cable: the file does not say. The notes say where the zero point is and what is
// taken off. A reader who takes the launch cable off a distance without it, or leaves it in, digs in the wrong place.
// Simulated shots, 1,000 m launch cable.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { BSEngine } from '../src/engine.js';
import { simShot } from '../src/multi/sim.js';
import { mToTime } from '../src/sor/parse.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, getStored, publicTrace } from '../src/tools/service.js';
import { cableFile, fiberFile } from '../src/tools/workbench.js';
import { traceToSor } from '../src/trace/analyze.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

/** Every piece of text in the PDF, in the order it is drawn. */
function pieces(b: Uint8Array): string[] {
  const s = Buffer.from(b).toString('latin1'), out: string[] = [];
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(b.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const bt of body.matchAll(/BT\s([\s\S]*?)ET/g)) out.push([...bt[1].matchAll(/<([0-9a-f]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
  }
  return out;
}

const LAUNCH = 1000, LOSS = 3000, END = 5000; // the loss and the cut, from the start of the fiber
const f = (len: number) => ({ t: 'fiber', len });
const damaged = [f(LOSS), { t: 'splice', loss: 0.8 }, f(END - LOSS)];
interface Shot { offset?: number; entered?: number; /** the launch cable (m; default LAUNCH): one of 50 m is not detected */ launch?: number }
/** Three fibers (two cut, one whole), each shot with its user offset (0: none) and loaded with the launch length entered or not. */
async function load(shots: Shot[]) {
  const ctx = testCtx({}, defaultDeps(testConfig({}))), ids: string[] = [];
  for (const [i, els] of [damaged, damaged, [f(9000)]].entries()) {
    const { offset = 0, entered, launch = LAUNCH } = shots[i], link = { elements: [f(launch), { t: 'connector', loss: 0.2, refl: -55 }, ...els, { t: 'end', refl: -14.7 }] } as never;
    const st = { lambda: 1550, pulseNs: 100, seed: 31 + i, rangeM: 20000, avgSec: 30 }, meta = { cableId: 'NF-TEST', fiberId: String(i + 1) };
    const shot = simShot(link, st, meta);
    let bytes = shot.bytes;
    if (offset) {
      // the same shot from an OTDR set so: the user offset in the header, and the event table counted from the zero point
      const res: any = BSEngine.simulate(link, st);
      res.timestamp = 1700000000;
      bytes = traceToSor(res, shot.trace.events.filter((e) => e.xM >= launch - 1).map((e) => ({ ...e, xM: e.xM - offset })), { ...meta, userOffset: mToTime(offset, shot.sor.fixed.groupIndex) });
    }
    ids.push((await analyzeBytes(ctx, bytes, `f${i + 1}.sor`, entered ? { launchM: entered } : {})).stored.id);
  }
  return { ctx, ids };
}
const OFF = 'that length is already taken off, launch cable beyond that point is still included';
const POINT = 'from the zero point set on the OTDR', NONE = '(no launch cable beyond it is entered, labeled or detected)', NO_LAUNCH = '(no launch cable is entered, labeled or detected; one that is there is included)', START = 'from the start of the fiber, launch cable not included';
const near = (text: string | undefined, m: number, what: string) => assert.ok(Math.abs(Number((text ?? '').replace(/,/g, '')) - m) < 10, `${what}: "${text}", not about ${m.toFixed(1)}`);
const flat = (p: string[]) => p.join(' ').replace(/\s+/g, ' ');


for (const [unit, perM, word] of [['m', 1, 'meters'], ['ft', 1 / 0.3048, 'feet']] as const) describe(`where the PDFs' distances count from (${unit})`, () => {
  const shown = `(display ${word} on the OTDR, file IOR)`, X = (m: number) => `${(m * perM).toLocaleString('en-US', unit === 'ft' && m * perM >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ${unit}`;
  const none: Shot = {}, equal: Shot = { offset: 1000 }, short: Shot = { offset: 620 }, cord: Shot = { offset: 5 }, cordEntered: Shot = { offset: 5, entered: 995 }, unknown: Shot = { launch: 50 }, unknownEntered: Shot = { launch: 50, entered: 50 };
  // [case, shots, 'Fault at' and 'Worst event' count ..., 'Length' and the damage count ...]
  for (const [name, shots, from, count] of [
    ['from the port', [none, none, none], `from the OTDR port ${shown}, launch cable included`, START],
    ['the offset is the whole launch cable', [equal, equal, equal], `${POINT}, ${X(1000)} past its port ${shown}: ${OFF}`, `from that zero point too ${NONE}`],
    ['the offset is shorter than the launch cable', [short, short, short], `${POINT}, ${X(620)} past its port ${shown}: ${OFF}`, `from that zero point too ${NONE}`],
    ['a short cord in front, the launch cable not entered', [cord, cord, cord], `${POINT}, ${X(5)} past its port ${shown}: ${OFF}`, `from that zero point too ${NONE}`],
    ['a short cord in front, the launch cable entered', [cordEntered, cordEntered, cordEntered], `${POINT}, ${X(5)} past its port ${shown}: ${OFF}`, START],
    ['one fiber of three with an offset', [none, equal, none], `from the OTDR port ${shown}, launch cable included, but ${POINT} on fiber 2 (${X(1000)} past its port): ${OFF}`, `${START}, but on fiber 2 from that zero point ${NONE}`],
    ['none, a whole launch cable and a cord mixed', [none, equal, cordEntered], `from the OTDR port ${shown}, launch cable included, but ${POINT} on fiber 2 (${X(1000)} past its port), fiber 3 (${X(5)} past its port): ${OFF}`, `${START}, but on fiber 2 from that zero point ${NONE}`],
    ['two offsets, none without', [equal, cordEntered, equal], `${POINT} ${shown}: fibers 1, 3 (${X(1000)} past its port), fiber 2 (${X(5)} past its port): ${OFF}`, `${START}, but on fibers 1, 3 from that zero point ${NONE}`],
    ['a launch cable that is not entered, labeled or detected', [unknown, unknown, unknown], `from the OTDR port ${shown}, launch cable included`, `from the OTDR port too ${NO_LAUNCH}`],
    ['the same, entered', [unknownEntered, unknownEntered, unknownEntered], `from the OTDR port ${shown}, launch cable included`, START],
    ['one fiber of three without a known launch cable', [none, none, unknown], `from the OTDR port ${shown}, launch cable included`, `${START}, but on fiber 3 from the OTDR port ${NO_LAUNCH}`],
    ['each kind once', [none, equal, unknown], `from the OTDR port ${shown}, launch cable included, but ${POINT} on fiber 2 (${X(1000)} past its port): ${OFF}`, `${START}, but on fiber 3 from the OTDR port ${NO_LAUNCH} and on fiber 2 from that zero point ${NONE}`],
    ['no fiber with a known launch cable, one with an offset', [unknown, unknown, equal], `from the OTDR port ${shown}, launch cable included, but ${POINT} on fiber 3 (${X(1000)} past its port): ${OFF}`, `on fibers 1, 2 from the OTDR port ${NO_LAUNCH} and on fiber 3 from that zero point ${NONE}`],
  ] as Array<[string, Shot[], string, string]>) it(`cable PDF, ${name}: the note says it for each column, and the columns do so`, async () => {
    const { ctx, ids } = await load(shots);
    const p = await withUnits(unit, async () => pieces((await cableFile(ctx, { trace_ids: ids, format: 'pdf' })).bytes));
    const col = (label: string) => { const i = p.indexOf(label); assert.ok(i >= 0, `${label} in ${p.join('|').slice(0, 900)}`); return i - p.indexOf('Fiber'); };
    for (const i of [0, 1]) {
      // where the OTDR's zero is before the start of the fiber, and how much of that is still in 'Length'
      const row = p.indexOf(`f${i + 1}.sor`) - 1, zero = (shots[i].launch ?? LAUNCH) - (shots[i].offset ?? 0), inLength = (shots[i].offset || shots[i].launch) && !shots[i].entered ? zero : 0;
      near(p[row + col(`Length (${unit})`)], (inLength + END) * perM, 'Length');
      near(p[row + col(`Fault at (${unit})`)], (zero + END) * perM, 'Fault at: the OTDR reading');
      near(/ at ([\d,.]+) (?:m|ft)\b/.exec(p[row + col('Worst event')])?.[1], (zero + LOSS) * perM, 'Worst event: the OTDR reading');
    }
    const text = flat(p);
    assert.ok(text.includes(`'Fault at' and 'Worst event' are OTDR readings ${from}. 'Length' and the distance under 'Likely cable damage' count ${count}. Locate them on the as-built before digging.`), text.slice(-1300));
    assert.doesNotMatch(text, /end of the launch cable, as set on the OTDR/);
  });

  for (const [name, shot] of [['from the port', none], ['the offset is the whole launch cable', equal], ['the offset is shorter', short], ['a cord, the launch cable not entered', cord], ['a cord, the launch cable entered', cordEntered]] as Array<[string, Shot]>) it(`fiber PDF, ${name}`, async () => {
    const { ctx, ids } = await load([shot, shot, shot]);
    const p = await withUnits(unit, async () => pieces((await fiberFile(ctx, ids[0], 'pdf', {})).bytes)), text = flat(p);
    const at = p.findIndex((x) => /^end( \(sat\))?$/.test(x)), end = p[at + 1];
    near(end, (LAUNCH - (shot.offset ?? 0) + END) * perM, 'the end row');
    const per = `(display ${word} at the IOR set on the unit)`;
    assert.ok(text.includes(shot.offset ? `Distances are OTDR readings, ${POINT}, ${X(shot.offset)} past its port ${per}: ${OFF}.` : `Distances are OTDR readings, from the OTDR port ${per}; a launch cable is included.`), text.slice(0, 1800));
    if (shot.offset) assert.doesNotMatch(text, /from the OTDR port|end of the launch cable, as set/);
  });

  it('the launch note says where the zero point is, whole, and claims nothing about the launch cable', () => withUnits(unit, async () => {
    const { ctx, ids } = await load([cord, equal, none]);
    for (const [i, m] of [[0, 5], [1, 1000]]) assert.equal(publicTrace((await getStored(ctx, ids[i])).trace).launch.note, `The OTDR was set with a ${X(m)} user offset: display 0 is ${X(m)} past the OTDR port. If ${X(m)} is the length of your launch cable, distances already start at the first connector of the fiber under test; launch cable beyond ${X(m)} is still included.`);
  }));
});
