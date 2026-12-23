/** The grade's index of events by place (src/span/event-near.ts): the same event as a walk through the list, without the walk. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstEventNear } from '../src/span/event-near.js';

describe('firstEventNear', () => {
  const walk = <E extends { xM: number }>(events: E[], xM: number) => events.find((e) => Math.abs(e.xM - xM) < 1);

  it('gives the event a walk through the list gives: unsorted, on the same place, at whole meters, before the port, not a number', () => {
    let a = 11;
    const r = () => { a = (Math.imul(a, 1103515245) + 12345) >>> 0; return a / 4294967296; };
    let found = 0;
    for (let run = 0; run < 400; run++) {
      const n = Math.floor(r() * 40), wide = [3, 20, 200][run % 3];
      const place = () => { const x = (r() - 0.3) * wide; return run % 2 ? x : Math.round(x * 2) / 2; };
      const events = Array.from({ length: n }, (_, id) => ({ id, xM: r() < 0.03 ? NaN : place() }));
      const near = firstEventNear(events);
      for (const xM of [...events.map((e) => e.xM), ...events.map((e) => e.xM + 1), ...events.map((e) => e.xM - 1 + 1e-12), ...Array.from({ length: 20 }, place), NaN, Infinity, -Infinity]) {
        const want = walk(events, xM);
        if (want) found++;
        assert.equal(near(xM), want, `at ${xM} of ${JSON.stringify(events.map((e) => e.xM))}`);
      }
    }
    assert.ok(found > 5000, 'most places have an event near: ' + found);
  });

  it('does not walk the list for every place: 1,000 events asked 1,000 times', () => {
    let reads = 0;
    const events = Array.from({ length: 1000 }, (_, i) => ({ get xM() { reads++; return i * 5; } }));
    const near = firstEventNear(events);
    for (let i = 0; i < 1000; i++) assert.equal(near(i * 5), events[i]);
    assert.ok(reads < 10_000, `${reads} places read (a walk reads about 500,000)`);
  });
});
