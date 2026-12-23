/** What lies past an event with a reflection: fiber, a receiver's recovery and the floor after it, or not decidable (src/trace/on-fiber.ts). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FallSamples } from '../src/trace/last-fall.js';
import { pastEvent } from '../src/trace/on-fiber.js';

/** 30 ns at 1550 nm, 1 m spacing: fiber to a reflection at 4,000 m, then `past(u)` dB under the fiber's level there. */
function samples(past: (u: number) => number, noise: number, seed: number): FallSamples {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const trace = Float64Array.from({ length: 8800 }, (_, x) => (x < 4000 ? -0.0002 * x : x < 4004 ? 10 : -0.8 - past(x - 4000)) + noise * g());
  return { trace, n: trace.length, dx: 1, x0M: 0, pulseWidthM: 3.063, maxDbKm: 1.5, nominalDbKm: 0.22 };
}
// (light proven up to the event and no further, as on that shot)
const read = (past: (u: number) => number, noise: number) => [1, 2, 3, 4, 5, 6].map((seed) => pastEvent(samples(past, noise, seed), 4000, 4000));

describe('light past an event', () => {
  it('fiber that goes on is light', () => assert.deepEqual([...new Set(read((u) => 1 + 0.0002 * u, 0.05))], ['light']));
  it('a recovery and a drifting floor that fall as fiber does only on average are not', () => {
    // (healthy shot 5739 of the review: 1.05 dB per km, then 0.06)
    for (const past of [(u: number) => 1 + 0.00105 * Math.min(u, 2425) + 0.00006 * Math.max(0, u - 2425), (u: number) => 1 + 0.0006 * Math.min(u, 2425) + 0.00008 * Math.max(0, u - 2425)]) {
      assert.ok(!read(past, 0.05).includes('light'), read(past, 0.05).join());
    }
  });
  it('a floor that drifts less than half of what fiber falls is not', () => assert.ok(!read((u) => 1 + 0.00006 * u, 0.02).includes('light')));
});
