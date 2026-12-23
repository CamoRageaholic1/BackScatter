// Where the distances in the PDFs count from, and that the notes say so. In the cable PDF 'Fault at' and 'Worst event' are the
// OTDR's readings, 'Length' and the distance under 'Likely cable damage' count from the start of the fiber. The OTDR reads from
// its port (the launch cable included), or from the end of the launch cable when it was set so (a user offset in the file). A
// reader who takes the launch cable off a distance without it digs in the wrong place. Simulated shots, 1,000 m launch cable.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { BSEngine } from '../src/engine.js';
import { simShot } from '../src/multi/sim.js';
import { mToTime } from '../src/sor/parse.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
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
/** Three fibers (two cut, one whole); `offset`: which of them were shot with the OTDR set to count from the launch cable's end. */
async function load(offset: boolean[]) {
  const ctx = testCtx({}, defaultDeps(testConfig({}))), ids: string[] = [];
  for (const [i, els] of [damaged, damaged, [f(9000)]].entries()) {
    const link = { elements: [f(LAUNCH), { t: 'connector', loss: 0.2, refl: -55 }, ...els, { t: 'end', refl: -14.7 }] } as never;
    const st = { lambda: 1550, pulseNs: 100, seed: 31 + i, rangeM: 20000, avgSec: 30 }, meta = { cableId: 'NF-TEST', fiberId: String(i + 1) };
    const shot = simShot(link, st, meta);
    let bytes = shot.bytes;
    if (offset[i]) {
      // the same shot from an OTDR set so: the user offset in the header, and the event table counted from the launch cable's end
      const at = shot.trace.launch!.xM as number, res: any = BSEngine.simulate(link, st);
      res.timestamp = 1700000000;
      bytes = traceToSor(res, shot.trace.events.filter((e) => e.xM >= at - 1).map((e) => ({ ...e, xM: e.xM - at })), { ...meta, userOffset: mToTime(at, shot.sor.fixed.groupIndex) });
    }
    ids.push((await analyzeBytes(ctx, bytes, `f${i + 1}.sor`)).stored.id);
  }
  return { ctx, ids };
}
const PORT = 'from the OTDR port', SET = 'from the end of the launch cable, as set on the OTDR';
const REST = "'Length' and the distance under 'Likely cable damage' count from the start of the fiber, launch cable not included. Locate them on the as-built before digging.";
const near = (text: string | undefined, m: number, what: string) => assert.ok(Math.abs(Number((text ?? '').replace(/,/g, '')) - m) < 10, `${what}: "${text}", not about ${m.toFixed(1)}`);
const flat = (p: string[]) => p.join(' ').replace(/\s+/g, ' ');

for (const [unit, perM, word] of [['m', 1, 'meters'], ['ft', 1 / 0.3048, 'feet']] as const) describe(`where the PDFs' distances count from (${unit})`, () => {
  const shown = `(display ${word} on the OTDR, file IOR)`;
  for (const [name, offset, from] of [
    ['from the port', [false, false, false], `${PORT} ${shown}, launch cable included`],
    ['the OTDR set to count from the end of the launch cable', [true, true, true], `${SET} ${shown}`],
    ['one fiber shot with that setting', [false, true, false], `${PORT} ${shown}, launch cable included, but on fiber 2 ${SET}`],
  ] as Array<[string, boolean[], string]>) it(`cable PDF, ${name}: the note says it for each column, and the columns do so`, async () => {
    const { ctx, ids } = await load(offset);
    const p = await withUnits(unit, async () => pieces((await cableFile(ctx, { trace_ids: ids, format: 'pdf' })).bytes));
    const col = (label: string) => { const i = p.indexOf(label); assert.ok(i >= 0, `${label} in ${p.join('|').slice(0, 900)}`); return i - p.indexOf('Fiber'); };
    for (const i of [0, 1]) {
      const row = p.indexOf(`f${i + 1}.sor`) - 1, zero = offset[i] ? 0 : LAUNCH;
      near(p[row + col(`Length (${unit})`)], END * perM, 'Length: from the start of the fiber');
      near(p[row + col(`Fault at (${unit})`)], (zero + END) * perM, 'Fault at: the OTDR reading');
      near(/ at ([\d,.]+) (?:m|ft)\b/.exec(p[row + col('Worst event')])?.[1], (zero + LOSS) * perM, 'Worst event: the OTDR reading');
    }
    const damage = p.slice(p.indexOf('Which fibers') + 2).filter((x, i, all) => /^[\d,]+\.\d$/.test(x) && all[i + 1] === '2');
    assert.equal(damage.length, 2, damage.join());
    near(damage[0], LOSS * perM, 'damage: from the start of the fiber');
    near(damage[1], END * perM, 'cut: from the start of the fiber');
    const text = flat(p);
    assert.ok(text.includes(`'Fault at' and 'Worst event' are OTDR readings ${from}. ${REST}`), text.slice(-900));
    if (offset.every(Boolean)) assert.doesNotMatch(text, /OTDR port|launch cable (is )?included/);
  });

  for (const set of [false, true]) it(`fiber PDF, ${set ? 'the OTDR set to count from the end of the launch cable' : 'from the port'}`, async () => {
    const { ctx, ids } = await load([set, set, set]);
    const p = await withUnits(unit, async () => pieces((await fiberFile(ctx, ids[0], 'pdf', {})).bytes)), text = flat(p);
    const at = p.findIndex((x) => /^end( \(sat\))?$/.test(x)), end = p[at + 1];
    near(end, ((set ? 0 : LAUNCH) + END) * perM, 'the end row');
    assert.ok(text.includes(set ? `Distances are OTDR readings, ${SET} (display ${word} at the IOR set on the unit).` : `Distances are OTDR readings, ${PORT} (display ${word} at the IOR set on the unit); a launch cable is included.`), text.slice(0, 1500));
    if (set) assert.doesNotMatch(text, /from the OTDR port|a launch cable is included/);
  });
});
