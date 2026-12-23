/**
 * A label for the end of the fiber decides the grade: on a broken fiber it can turn the break into the end. So no message
 * tells a person to set it before the expected length is given: with a length, a label short of it is a break.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.(ts|js|html)$/.test(d.name) ? [join(dir, d.name)] : []));

it('every message that says to label the end says first to enter the expected length', () => {
  let found = 0;
  for (const f of files('src')) for (const m of readFileSync(f, 'utf8').matchAll(/(.{0,150})\blabel (?:it|this|that|the event|the reflection) as (?:the|its) (?:far )?end\b/gi)) {
    found++;
    assert.match(m[1], /enter the expected length first/i, `${f}: ${m[0]}`);
  }
  assert.equal(found, 4);
});
