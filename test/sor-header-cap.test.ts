// Header text fields are cut at MAX_HEADER_TEXT_BYTES (with a warning) so a file cannot make the store keep megabytes of
// text; samples, events, numbers and event comments are read as before.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SorWriteInput } from '../src/contract.js';
import { MAX_HEADER_TEXT_BYTES, parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';

const y = new Float32Array(5000).map((_, i) => -20 - 0.0002 * i);
// A fixed timestamp: by default writeSor stamps the current second, and writing a 9.9 MB comment can cross into the next
// one, so the two files of a comparison would differ in their header time for no reason of the cap's.
const input = (general: SorWriteInput['general'], comment = 'kept'): SorWriteInput => ({
  timestamp: 1_795_970_582,
  wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.7, spacingM: 1, samplesDb: y, general,
  events: [{ distanceM: 1000, spliceLossDb: 0.2, reflectanceDb: -50, slopeDbPerKm: 0.2, isEnd: false, comment }, { distanceM: 4000, spliceLossDb: 0, reflectanceDb: -14, slopeDbPerKm: 0.2, isEnd: true }],
});

describe('header text fields', () => {
  it('a 9.9 M character comment is kept to its first 4 KiB, with a warning, and nothing else changes', () => {
    const long = parseSor(writeSor(input({ comment: 'x'.repeat(9_900_000), cableId: 'C'.repeat(10_000), fiberId: '12' })));
    const short = parseSor(writeSor(input({ comment: 'x'.repeat(MAX_HEADER_TEXT_BYTES), cableId: 'C'.repeat(MAX_HEADER_TEXT_BYTES), fiberId: '12' })));
    assert.equal(long.general.comment.length, MAX_HEADER_TEXT_BYTES);
    assert.equal(long.general.cableId.length, MAX_HEADER_TEXT_BYTES);
    assert.equal(long.general.fiberId, '12');
    assert.ok(long.warnings.some((w) => /comment text is longer than 4096 bytes; only the first 4096 are kept/.test(w)), long.warnings.join(' | '));
    assert.ok(long.warnings.some((w) => /cable ID text is longer than 4096 bytes/.test(w)));
    // a field at the cap is read whole, without a warning
    assert.equal(short.general.comment.length, MAX_HEADER_TEXT_BYTES);
    assert.ok(!short.warnings.some((w) => /longer than/.test(w)));
    // the rest of the file reads the same
    assert.deepEqual(Array.from(long.data.samplesDb), Array.from(short.data.samplesDb));
    assert.deepEqual(long.events, short.events);
    assert.deepEqual(long.fixed, short.fixed);
    assert.equal(long.general.wavelengthNm, short.general.wavelengthNm);
  });

  it('cuts at a character boundary, never inside a UTF-8 character', () => {
    // 3-byte characters: 4096 is not a multiple of 3, so the cut backs off to the last whole character
    const f = parseSor(writeSor(input({ locationA: '€'.repeat(5000) })));
    assert.ok(!f.general.locationA.includes('�'), 'no replacement character from a cut character');
    assert.equal(f.general.locationA, '€'.repeat(Math.floor(MAX_HEADER_TEXT_BYTES / 3)));
  });

  it('an event comment is not a header field and is read whole', () => {
    const f = parseSor(writeSor(input({}, 'e'.repeat(6000))));
    assert.equal(f.events[0].comment?.length, 6000);
  });
});
