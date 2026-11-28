/**
 * The blob store's folder driver (src/blob-store.ts): bytes kept under their organization and SHA-256, and nothing a
 * caller supplies choosing a path. The backbone plan's named check is the hostile-name fuzz: a fixed list of known
 * escapes plus a seeded generator of hostile strings, as the organization and as the digest, on every method; each is
 * refused before a path is built, and the folder around the root is byte for byte the same afterwards.
 */
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { BlobKeyError, FolderBlobStore, sha256Of } from '../src/blob-store.js';

const ORG = '3f2b8a90-1c4d-4e5f-8a6b-7c8d9e0f1a2b';
const ORG2 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const base = mkdtempSync(join(tmpdir(), 'bsx-blob-'));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
/** A store under a fresh root inside `base`, next to a decoy file a path escape would reach. */
function fresh(opts: { maxBytes?: number } = {}) {
  const outer = join(base, `case-${n++}`);
  mkdirSync(outer);
  writeFileSync(join(outer, 'decoy.sor'), 'outside the root');
  const root = join(outer, 'root');
  return { outer, root, blobs: new FolderBlobStore({ root, ...opts }) };
}
/** Every path under `dir` with its kind, size and mode, sorted: what must not change. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      const st = lstatSync(p);
      out.push(`${relative(dir, p)} ${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'f'} ${st.isDirectory() ? 0 : st.size} ${(st.mode & 0o777).toString(8)}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}
const bytes = (s: string) => new TextEncoder().encode(s);

describe('the folder blob store', () => {
  it('keeps bytes under <org>/<two hex>/<sha256>, 0600 in 0700 folders, and reads back exactly them', async () => {
    const { root, blobs } = fresh();
    const b = bytes('a trace file, simulated');
    const sha = await blobs.put(ORG, b);
    assert.equal(sha, sha256Of(b));
    assert.deepEqual(tree(root), [`${ORG} d 0 700`, `${ORG}/${sha.slice(0, 2)} d 0 700`, `${ORG}/${sha.slice(0, 2)}/${sha} f ${b.byteLength} 600`]);
    assert.deepEqual(await blobs.get(ORG, sha), b);
    assert.equal(await blobs.get(ORG2, sha), null, 'another organization has no such blob');
    const ino = statSync(join(root, ORG, sha.slice(0, 2), sha)).ino;
    assert.equal(await blobs.put(ORG, b), sha);
    assert.equal(statSync(join(root, ORG, sha.slice(0, 2), sha)).ino, ino, 'an intact copy is not written again');
    assert.equal(await blobs.delete(ORG, sha), true);
    assert.equal(await blobs.delete(ORG, sha), false);
    assert.equal(await blobs.get(ORG, sha), null);
  });

  it('damaged bytes read as missing, are named once by digest prefix, and the next put heals them', async () => {
    const { root, blobs } = fresh();
    const b = bytes('the real bytes');
    const sha = await blobs.put(ORG, b);
    const file = join(root, ORG, sha.slice(0, 2), sha);
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (m: string) => said.push(m);
    try {
      writeFileSync(file, 'the same len bytes');
      assert.equal(await blobs.get(ORG, sha), null);
      writeFileSync(file, '');
      assert.equal(await blobs.get(ORG, sha), null);
    } finally {
      console.warn = warn;
    }
    assert.equal(said.length, 1);
    assert.match(said[0], new RegExp(`^blob store: the stored file ${sha.slice(0, 12)}\\.\\.\\. is damaged`));
    assert.ok(!said[0].includes(sha) && !said[0].includes('real bytes'));
    await blobs.put(ORG, b);
    assert.deepEqual(await blobs.get(ORG, sha), b);
    assert.deepEqual(readFileSync(file), Buffer.from(b));
  });

  it('a file over the size bound is not read', async () => {
    const { blobs } = fresh({ maxBytes: 8 });
    const sha = await blobs.put(ORG, bytes('more than eight bytes'));
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.equal(await blobs.get(ORG, sha), null);
    } finally {
      console.warn = warn;
    }
  });

  it('refuses to write through a folder under the root that is a link', async () => {
    const { outer, root, blobs } = fresh();
    const b = bytes('bytes for a linked folder');
    const sha = sha256Of(b);
    mkdirSync(join(root, ORG), { recursive: true });
    mkdirSync(join(outer, 'elsewhere'));
    symlinkSync(join(outer, 'elsewhere'), join(root, ORG, sha.slice(0, 2)));
    await assert.rejects(blobs.put(ORG, b), /not a plain folder/);
    assert.deepEqual(readdirSync(join(outer, 'elsewhere')), []);
  });

  it('an empty or non-byte upload is refused', async () => {
    const { blobs } = fresh();
    await assert.rejects(blobs.put(ORG, new Uint8Array(0)), /nothing to store/);
    await assert.rejects(blobs.put(ORG, 'text' as unknown as Uint8Array), /nothing to store/);
  });
});

describe('hostile names (fuzz): nothing a caller supplies chooses a path', () => {
  const SHA = sha256Of(bytes('x'));
  const KNOWN = [
    '', ' ', '.', '..', '../', '../..', '/', '\\', '/etc/passwd', '..\\..\\windows', 'C:\\', 'CON', 'NUL', 'aux.sor', '%2e%2e%2f', '..%2f', '%00',
    '\u0000', 'a\u0000b', '\n', 'x/../../decoy.sor', './root', '~', '~/.ssh', '$HOME', '*', '?', '|', '>', '\u202e', '\uff0e\uff0e\uff0f', '\u2215', 'ab'.repeat(32) + '/..',
    SHA.toUpperCase(), SHA.slice(0, 63), SHA + '0', ' ' + SHA, SHA + ' ', SHA + '\n', `${SHA.slice(0, 2)}/${SHA}`, `../${SHA}`, SHA.replace(/^../, '..'),
    ORG.toUpperCase(), ORG.replace(/-/g, ''), `{${ORG}}`, ORG + '/..', '../' + ORG, ORG.slice(0, 35), ORG + 'a', ORG.replace(/^./, '.'),
  ];
  /** A seeded generator (mulberry32) of strings from the characters a path escape is made of, some padded to the right length. */
  function hostile(seed: number, count: number): string[] {
    let a = seed >>> 0;
    const rnd = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const alphabet = ['.', '/', '\\', '\u0000', '%', '2', 'e', 'f', 'a', '0', '-', ':', ' ', '~', '\u2215', '\uff0e', 'A', 'F', '\n', '$'];
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const len = [36, 64, 2, 1, 65, 200][Math.floor(rnd() * 6)];
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      out.push(s);
    }
    return out;
  }

  it(`${KNOWN.length} known escapes and 3000 generated strings, as the organization and as the digest, on every method`, async () => {
    const { outer, root, blobs } = fresh();
    const good = await blobs.put(ORG, bytes('x'));
    assert.equal(good, SHA);
    const before = tree(outer);
    const names = [...KNOWN, ...hostile(20261128, 3000)];
    let refused = 0;
    for (const h of names) {
      for (const call of [() => blobs.get(h, SHA), () => blobs.delete(h, SHA), () => blobs.put(h, bytes('y')), () => blobs.get(ORG, h), () => blobs.delete(ORG, h)]) {
        await assert.rejects(call(), (e: unknown) => e instanceof BlobKeyError, JSON.stringify(h));
        refused++;
      }
    }
    assert.equal(refused, names.length * 5);
    assert.deepEqual(tree(outer), before, 'nothing created, changed or removed anywhere around the root');
    assert.equal(readFileSync(join(outer, 'decoy.sor'), 'utf8'), 'outside the root');
    assert.deepEqual(await blobs.get(ORG, SHA), bytes('x'), 'the one real blob is untouched');
    assert.ok(statSync(root).isDirectory());
  });

  it('the generator does produce strings of the accepted lengths, so the patterns, not the length, refuse them', () => {
    const lens = new Set([36, 64]);
    const g = hostile(20261128, 3000);
    assert.ok(g.filter((s) => lens.has(s.length)).length > 500);
  });
});
