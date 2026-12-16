/**
 * The second-opinion text cleaner (non-negotiable 8): the model writes no distance, unit or verdict. Each
 * text below got through the earlier denylist; the cleaner must now remove it (fixed fallback text stands in).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cleanReviewText } from '../src/agent/review.js';

const FB = 'fallback';

describe('cleanReviewText: what the model may not say', () => {
  it('a number with its unit in brackets', () => {
    const t = cleanReviewText('4500 (feet)', 200, FB);
    assert.ok(!/4500|feet/i.test(t), t);
    assert.equal(t, FB, 'nothing else was said, so the fallback stands in');
  });

  it('a distance in words', () => {
    const t = cleanReviewText('four thousand five hundred feet', 200, FB);
    assert.ok(!/thousand|hundred|feet/i.test(t), t);
    assert.equal(t, FB);
    const u = cleanReviewText('The reflection is about two kilometers out.', 200, FB);
    assert.ok(!/kilomet/i.test(u), u);
  });

  it('a verdict or a disposition in other words than pass and fail', () => {
    const t = cleanReviewText('fiber OK, close the ticket', 200, FB);
    assert.ok(!/ok|ticket/i.test(t), t);
    assert.equal(t, FB);
    for (const bad of ['The fiber is healthy.', 'Nothing wrong with this splice.', 'Looks good to me.', 'No problems found here.', 'Safe to sign off.', 'Send a crew to this spot.']) {
      assert.equal(cleanReviewText(bad, 200, FB), FB, bad);
    }
  });

  it('verdicts and dispositions the first cleaner let through', () => {
    for (const bad of [
      'The fiber is O.K. and the ticket can be closed',
      'This fiber is intact and serviceable; cancel the job',
      'No truck needed',
      'acceptance criteria met',
    ]) assert.equal(cleanReviewText(bad, 200, FB), FB, bad);
  });

  it('paraphrases of in spec, and o. k. with a space', () => {
    for (const bad of [
      'This splice meets the spec',
      'The loss here is within limits',
      'The event exceeds the limit',
      'This span is ready for service',
      'All good here',
      'The fiber is o. k. here',
    ]) assert.equal(cleanReviewText(bad, 200, FB), FB, bad);
    for (const ok of ['Send a technician to shoot it from the far end.', 'A weak ghost can be ignored when you compare the two shots.']) assert.equal(cleanReviewText(ok, 200, FB), ok, 'next steps are not verdicts');
  });

  it('digits and number words that are not a distance with a unit', () => {
    for (const bad of ['The fault is at 4500nm.', 'The fault is at four five zero zero.']) {
      const t = cleanReviewText(bad, 200, FB);
      assert.ok(!/4500|four five/i.test(t), t);
      assert.match(t, /\[number removed\]/);
    }
    const c = cleanReviewText('The fault is at four, five, zero, zero.', 200, FB);
    assert.ok(!/four|five|zero/i.test(c), c);
    assert.match(cleanReviewText('Look at 1300 nm and 4500nm.', 200, FB), /1300 nm and \[number removed\]\./);
  });

  it('a bare number with no unit', () => {
    const t = cleanReviewText('The reflection near 4500 looks like a ghost.', 200, FB);
    assert.ok(!/4500/.test(t), t);
    assert.match(t, /ghost/);
  });
});

describe('cleanReviewText: what still passes', () => {
  it('plain description and a next step', () => {
    for (const ok of [
      'Shoot this fiber again from the other end and compare.',
      'The trace bends down a little here with no marker.',
      'This splice step looks deeper in the zoomed picture than its marker suggests.',
      'Look at the 1550 nm shot near sor-3.',
      'Clean the launch connector and shoot again, then compare sor-2 with the first shot.',
      'Check with a power meter at the far end.',
      'Two reflections with no loss between them point to a ghost.',
    ]) assert.equal(cleanReviewText(ok, 200, FB), ok);
  });

  it('narrow phrases that look like a verdict but are not one', () => {
    for (const ok of [
      'A fine ripple after the reflection suggests a ghost.',
      'There is no fault marker at this step.',
      'Open the case and inspect the splice tray.',
      'Look at event 3 and image 2, where 2 reflections sit close together.',
      'Foot traffic near the hut can disturb the patch cord.',
      'Look at 1300 nm and 1550 nm.',
    ]) assert.equal(cleanReviewText(ok, 200, FB), ok);
  });

  it('the old placeholders for distances and losses are kept', () => {
    const t = cleanReviewText('The step at 1,234.5 m is 0.45 dB.', 200, FB);
    assert.match(t, /\[distance removed\]/);
    assert.match(t, /\[value removed\]/);
  });
});

describe('cleanReviewText: hostile input runs in linear time', () => {
  it('long runs of quantity words, number words, digits and brackets', () => {
    const N = 50_000;
    for (const unit of ['a ', 'one ', 'twenty-', '1 ', '1,', '( ', 'about ', 'no ', 'and ', '- ', 'is ', 'looks very ', 'o.k. ', 'event ', 'one two ', 'fiber ', 'criteria is ', 'meets the ', 'within the ', 'all ', 'o. ', 'four, ']) {
      const t0 = performance.now();
      cleanReviewText(unit.repeat(N), 4000, FB);
      cleanReviewText(unit.repeat(N) + 'x', 4000, FB);
      const ms = performance.now() - t0;
      assert.ok(ms < 200, `${JSON.stringify(unit)}: ${ms.toFixed(0)} ms`);
    }
  });
});
