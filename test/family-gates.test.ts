/**
 * The names of the gate cases (FAMILY_GATES, test/end-families.ts), pinned, so that none can be dropped or renamed
 * unnoticed. Each gate case guards one term of the end rule. In the suite that runs on every push it can be the only
 * test that does, because that suite runs only a sample of each family: on 2026-12-23, with one part of the
 * longer-pulse rule switched off (a reflection's own fall, src/trace/analyze.ts), the 269 sampled runs of 'a pulse
 * longer than declared' and all 3,250 runs of 'a pulse 25 % longer than declared' still passed, and a gate case failed.
 * The full run (npm run test:end-full, weekly) does notice it: 36 of the 26,000 runs of the first family go wrong.
 *
 * Red here: a gate case went missing or changed its name. Put it back. Take a name out only when its term leaves the
 * rule, and say so in the commit. A new gate case gets its name here too, or it is not protected.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FAMILY_GATES } from './end-families.js';

const PINNED: Record<string, string[]> = {
  'the edge of the allowance, a pulse longer than declared': [
    '3000 ns, 3 dB -45 dB connector 1.5 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it, the pulse 20 % longer than declared',
    '10000 ns, 0.3 dB -35 dB connector 4 W before a -14.7 dB break at 25000 m, table end (no reflectance) and expected 1027.0 m past it, the pulse 20 % longer than declared',
    '20000 ns, 0.3 dB -20 dB connector 1 W before a -14.7 dB break at 40000 m, table end (no reflectance) and expected 2051.9 m past it, the pulse 20 % longer than declared',
    '20000 ns, 0.3 dB -20 dB connector 3 W before a -14.7 dB break at 40000 m, table end (no reflectance) and expected 2450.3 m past it, the pulse 20 % longer than declared',
  ],
  'the edge of the allowance, a pulse 25 % longer than declared': [
    '20000 ns, 0.3 dB -20 dB connector 2 W before a -14.7 dB break at 40000 m, table end -14.7 dB and expected 2047.9 m past it, the pulse 25 % longer than declared',
  ],
  'echo on the expected end': [
    '20000 ns, -45 dB break at 40000 m, port -35 dB, -20 dB connector at 27749 m, expected 2B +2 allowance, end on the echo',
    '20000 ns, -45 dB break at 40000 m, port -35 dB, -20 dB connector at 27749 m, expected A + B -2 allowance, end on the break',
  ],
  'probe A': [
    '1000 ns, 3 dB -20 dB connector 3 W before a -20 dB break at 3000 m, table end 10.0 W (1021 m) past',
  ],
  'connector before the break': [
    '1000 ns, 3 dB -20 dB connector 3 W before a -20 dB break at 3000 m, table end 12.0 W (1225 m) past',
  ],
  'two or three events before the break': [
    '100 ns, two 0.3 dB -35 dB connectors 4 W and 1.5 W before a -30 dB break, table end 6.5 W (66 m) past',
  ],
  'proof conditions': [
    "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a reflection over noise spread 2 dB, 8 dB over the floor",
    "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a bump rising evenly over 2 W, 20 dB over the floor",
    "300 ns, a non-reflective break at 3000 m, the table's end at 5000 m: a top 12 W long, 12 dB over the floor",
  ],
  'a lossy connector, then a loss before the break': [
    '10000 ns, 6 dB -35 dB connector at 25000 m, 8 W of fiber, a 1 dB bend 2 W before a non-reflective dB break, table end and expected 4.5 W past, all listed',
    '10000 ns, 6 dB -35 dB connector at 25000 m, 8 W of fiber, a 2 dB bend 3.5 W before a -14.7 dB break, table end and expected 4.5 W past, all listed',
    '3000 ns, 6 dB -35 dB connector at 9000 m, 8 W of fiber, a 2 dB bend 3.5 W before a non-reflective dB break, table end and expected 8 W past, all listed',
  ],
  'a loss before a weak break': [
    '100 ns, 2 dB bend 3 W before a non-reflective dB break at 3000 m, table end 8.0 W (82 m) past, expected far',
    '1000 ns, 2 dB bend 3 W before a non-reflective dB break at 3000 m, table end 8.0 W (817 m) past, expected far',
    '10000 ns, 2 dB bend 2 W before a non-reflective dB break at 33168 m, table end 8.0 W (8168 m) past',
  ],
  'echoes the proof must read': [
    '300 ns, -46 dB connector 14 W before a -14.7 dB break at 3000 m, expected 2B - A +0 allowance, end on the echo, connector listed',
    '1000 ns, -55 dB connector 9 W before a -14.7 dB break at 3000 m, expected 2B - A +0 allowance, end on the echo, connector listed',
    '1000 ns, -20 dB connector 1.5 W before a -14.7 dB break at 3000 m, port -35 dB, expected 2B +0 allowance, end on the echo',
    '100 ns, -35 dB connector 1.5 W before a -14.7 dB break at 3000 m, port -35 dB, expected 2B +0 allowance, end on the echo',
    "100 ns, a 500 m launch cable compensated by a user offset, a -35 dB connector 1.5 W before a -14.7 dB break at 3000 m past it, port -35 dB, seed 11, expected and table end on the port's echo",
    '10000 ns, a 1 dB -45 dB connector 8 W before a -14.7 dB break at 33168 m, not listed, table end on its echo, expected far',
  ],
  'the edge of the allowance, the break further out': [
    '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 22500 m, table end -30 dB and expected 584.2 m past it, break 2.5 times further out',
  ],
  "a reflection rising out of a connector's fall": [
    '1000 ns, 0.3 dB -35 dB connector 2 W before a -42.5 dB break at 3000 m, table end -42.5 dB and expected 105.2 m past it',
  ],
  'the edge of the allowance, coarser spacing': [
    '30 ns, 3 dB -45 dB connector 3 W before a -45 dB break at 1500 m, table end -45 dB and expected 66.0 m past it, range x 2.5',
  ],
  'the edge of the allowance': [
    '1000 ns, 0.3 dB -20 dB connector 2 W before a -14.7 dB break at 3000 m, table end -14.7 dB and expected 122.5 m past it',
    '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 9000 m, table end -30 dB and expected 459.4 m past it',
    '300 ns, 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, table end -45 dB and expected 73.7 m past it',
    '3000 ns, 0.3 dB -20 dB connector 2 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it',
    '3000 ns, 3 dB -45 dB connector 1.5 W before a -30 dB break at 9000 m, table end -30 dB and expected 308.8 m past it',
    '3000 ns, 3 dB -30 dB connector 6 W before a -45 dB break at 9000 m, table end -45 dB and expected 551.3 m past it',
    '1000 ns, 3 dB -30 dB connector 6 W before a non-reflective dB break at 3000 m, table end (no reflectance) and expected 104.6 m past it',
  ],
  'the edge of the allowance, 10 and 20 us': [
    '10000 ns, 3 dB -45 dB connector 6 W before a non-reflective dB break at 25000 m, table end (no reflectance) and expected 1429.3 m past it, 10 and 20 us',
    '20000 ns, 3 dB -45 dB connector 6 W before a -45 dB break at 40000 m, table end -45 dB and expected 3267.0 m past it, 10 and 20 us',
    '20000 ns, 0.3 dB -35 dB connector 6 W before a non-reflective dB break at 40000 m, table end (no reflectance) and expected 2858.7 m past it, 10 and 20 us',
  ],
  'written bumps': [
    '100 ns, -20 dB break at 3000 m, bump +18 dB over the tail 9 W on, table end -30 and expected on it',
  ],
};

describe('the gate cases of the end rule', () => {
  const pinned = Object.entries(PINNED).flatMap(([family, names]) => names.map((name) => `${family} | ${name}`));
  const present = FAMILY_GATES.map((g) => `${g.family} | ${g.name}`);

  it('every pinned gate case is still in FAMILY_GATES', () => {
    assert.deepEqual(pinned.filter((p) => !present.includes(p)), [], 'missing from FAMILY_GATES: put the case back, it can be the only test of its term');
  });

  it('every gate case is pinned here, once', () => {
    assert.deepEqual(present.filter((p) => !pinned.includes(p)), [], 'not pinned: add the name to PINNED');
    assert.equal(new Set(present).size, present.length, 'a gate case is listed twice');
  });
});
