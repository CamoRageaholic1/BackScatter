/** PERSIST_DIR is tried at the start: a folder the service cannot write stops it there, with who must own it, not at the first upload. */
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { makeAnalyzer } from '../src/tools/service.js';
import { TraceStore } from '../src/store.js';
import { fakeDeps, fakeSor } from './service-doubles.js';

const start = (persistDir: string) =>
  new TraceStore({ ttlMs: 1e9, maxEntries: 10, maxBytes: 1 << 30, analyze: makeAnalyzer(fakeDeps()), persistDir, sweepIntervalMs: 0 });
const inTemp = (f: (dir: string) => void) => () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-start-'));
  try {
    f(dir);
  } finally {
    chmodSync(dir, 0o700);
    for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) chmodSync(join(dir, d.name), 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
};
const warningsOf = (f: () => void): string[] => {
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => void said.push(m);
  try {
    f();
  } finally {
    console.warn = warn;
  }
  return said;
};
const root = process.getuid?.() === 0; // root may write anywhere

describe('PERSIST_DIR at the start', () => {
  it('makes a missing folder, keeps a trace there, and leaves nothing of its check', inTemp((dir) => {
    const at = join(dir, 'a', 'traces');
    const s = start(at);
    assert.deepEqual(readdirSync(at), []);
    s.put('alice', fakeSor({}), 'a.sor');
    assert.deepEqual(readdirSync(at), ['alice']);
    start(at);
  }));
  it('refuses a folder it cannot write, and says which user must own it', { skip: root }, inTemp((dir) => {
    chmodSync(dir, 0o500);
    assert.throws(() => start(dir), (e: Error) => {
      assert.ok(e.message.startsWith(`PERSIST_DIR: the service cannot read and write ${dir} (EACCES).`), e.message);
      assert.ok(e.message.includes(`must belong to user ${process.getuid!()}, `) && e.message.includes('docs/docker.md'), e.message);
      return true;
    });
  }));
  it('refuses when a folder the server made belongs to another user', { skip: root }, inTemp((dir) => {
    for (const [name, mode] of [['anon', 0o000], ['k0123456789', 0o500], ['u0123456789abcde', 0o000]] as const) {
      mkdirSync(join(dir, name));
      chmodSync(join(dir, name), mode);
      assert.throws(() => start(dir), (e: Error) => e.message.includes(`cannot read and write ${join(dir, name)} (EACCES)`) && e.message.includes('must belong to user'));
      chmodSync(join(dir, name), 0o700);
    }
    assert.deepEqual(warningsOf(() => start(dir)), []);
  }));
  it('refuses a folder of any name that is seen to hold traces', { skip: root }, inTemp((dir) => {
    start(dir).put('alice', fakeSor({}), 'a.sor');
    chmodSync(join(dir, 'alice'), 0o500);
    assert.throws(() => start(dir), /cannot read and write .*alice \(EACCES\)/);
  }));
  it("ignores files and links, also dead ones and ones with a name of ours", inTemp((dir) => {
    writeFileSync(join(dir, 'notes'), 'x', { mode: 0o644 });
    writeFileSync(join(dir, 'anon'), 'x', { mode: 0o000 });
    symlinkSync(join(dir, 'nowhere'), join(dir, 'old'));
    symlinkSync(join(dir, 'nowhere'), join(dir, 'k0123456789'));
    assert.deepEqual(warningsOf(() => start(dir)), []);
  }));
  it("starts beside somebody else's folder, with a warning that names it", { skip: root }, inTemp((dir) => {
    mkdirSync(join(dir, 'backup'));
    writeFileSync(join(dir, 'backup', 'photo.jpg'), 'x');
    for (const mode of [0o000, 0o500]) {
      chmodSync(join(dir, 'backup'), mode);
      let s: TraceStore | undefined;
      const said = warningsOf(() => (s = start(dir)));
      assert.equal(said.length, 1);
      assert.ok(said[0]!.includes(`${join(dir, 'backup')} (EACCES)`), said[0]);
      s!.put('anon', fakeSor({}), 'a.sor');
    }
    chmodSync(join(dir, 'backup'), 0o700);
    assert.deepEqual(warningsOf(() => start(dir)), []);
  }));
  it('says so when the path is a file', inTemp((dir) => {
    writeFileSync(join(dir, 'x'), '');
    assert.throws(() => start(join(dir, 'x')), /is a file, not a folder/);
    assert.throws(() => start(join(dir, 'x', 'y')), /is a file, not a folder/);
  }));
});
