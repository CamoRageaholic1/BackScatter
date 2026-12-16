/**
 * The blob store's folder driver (src/blob-store.ts): bytes kept under their organization and SHA-256, and nothing a
 * caller supplies choosing a path. The backbone plan's named check is the hostile-name fuzz: a fixed list of known
 * escapes plus a seeded generator of hostile strings, as the organization and as the digest, on every method; each is
 * refused before a path is built, and the folder around the root is byte for byte the same afterwards.
 */
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { BlobKeyError, BlobLayoutError, FolderBlobStore, sha256Of } from '../src/blob-store.js';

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
    assert.equal(await blobs.has(ORG, sha, b.byteLength), true);
    assert.equal(await blobs.has(ORG, sha, b.byteLength + 1), false, 'another size is not this blob');
    assert.equal(await blobs.has(ORG2, sha, b.byteLength), false);
    const ino = statSync(join(root, ORG, sha.slice(0, 2), sha)).ino;
    assert.equal(blobs.writes, 1);
    assert.equal(await blobs.put(ORG, b), sha);
    assert.equal(blobs.writes, 1, 'an intact copy is not written again');
    assert.equal(statSync(join(root, ORG, sha.slice(0, 2), sha)).ino, ino);
    assert.deepEqual(tree(root).length, 3, 'and no temporary file is left');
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
    // With a logger given (the service passes its own), the line goes there and not to the console.
    const logged: string[] = [];
    const withLog = new FolderBlobStore({ root, warn: (m) => logged.push(m) });
    writeFileSync(file, 'the same len bytes');
    console.warn = (m: string) => said.push(m);
    try {
      assert.equal(await withLog.get(ORG, sha), null);
    } finally {
      console.warn = warn;
    }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^blob store: the stored file [0-9a-f]{12}\.\.\. is damaged/);
    assert.equal(said.length, 1, 'nothing more on the console');
  });

  it('a damaged file of the right size is rewritten by the next put of those bytes: intact means hashed, not measured', async () => {
    const { root, blobs } = fresh();
    const b = bytes('sixteen bytes ok');
    const sha = await blobs.put(ORG, b);
    const file = join(root, ORG, sha.slice(0, 2), sha);
    writeFileSync(file, 'sixteen bytes NO');
    assert.equal(statSync(file).size, b.byteLength, 'the same size');
    assert.equal(await blobs.has(ORG, sha, b.byteLength), true, 'which the size-only check cannot see');
    const before = blobs.writes;
    await blobs.put(ORG, b);
    assert.equal(blobs.writes, before + 1, 'rewritten');
    assert.deepEqual(readFileSync(file), Buffer.from(b));
    await blobs.put(ORG, b);
    assert.equal(blobs.writes, before + 1, 'and not again once intact');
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
    await assert.rejects(blobs.put(ORG, b), (e: unknown) => e instanceof BlobLayoutError);
    assert.deepEqual(readdirSync(join(outer, 'elsewhere')), []);
  });

  // The reviewers' probe (scratchpad/probe/blob-links.mts): <root>/<org> a link to a folder outside the root that holds
  // a file under the right name, with matching bytes.
  it('a linked organization folder: nothing is read, removed or created through it', async () => {
    const { outer, root, blobs } = fresh();
    const outside = join(outer, 'outside');
    const secret = bytes('secret bytes of another place');
    const sha = sha256Of(secret);
    mkdirSync(join(outside, sha.slice(0, 2)), { recursive: true });
    writeFileSync(join(outside, sha.slice(0, 2), sha), secret);
    mkdirSync(root);
    symlinkSync(outside, join(root, ORG));
    const before = tree(outside);
    const layout = (e: unknown) => e instanceof BlobLayoutError;
    await assert.rejects(blobs.get(ORG, sha), layout);
    await assert.rejects(blobs.has(ORG, sha, secret.byteLength), layout);
    await assert.rejects(blobs.delete(ORG, sha), layout);
    const other = bytes('other bytes');
    await assert.rejects(blobs.put(ORG, other), layout);
    assert.deepEqual(tree(outside), before, 'the file outside is still there and no folder was made outside the root');
    assert.ok(!existsSync(join(outside, sha256Of(other).slice(0, 2))));
  });

  it('a linked prefix folder and a blob that is a link: neither is followed', async () => {
    const { outer, root, blobs } = fresh();
    const outside = join(outer, 'outside');
    mkdirSync(outside);
    const secret = bytes('bytes kept outside the root');
    const sha = sha256Of(secret);
    writeFileSync(join(outside, sha), secret);
    // the prefix folder a link
    mkdirSync(join(root, ORG), { recursive: true });
    symlinkSync(outside, join(root, ORG, sha.slice(0, 2)));
    await assert.rejects(blobs.get(ORG, sha), (e: unknown) => e instanceof BlobLayoutError);
    await assert.rejects(blobs.delete(ORG, sha), (e: unknown) => e instanceof BlobLayoutError);
    rmSync(join(root, ORG, sha.slice(0, 2)));
    // the blob itself a link to a file outside with matching bytes
    mkdirSync(join(root, ORG, sha.slice(0, 2)));
    symlinkSync(join(outside, sha), join(root, ORG, sha.slice(0, 2), sha));
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      assert.equal(await blobs.get(ORG, sha), null, 'a linked blob reads as damaged');
    } finally {
      console.warn = warn;
    }
    assert.equal(await blobs.has(ORG, sha, secret.byteLength), false);
    assert.equal(await blobs.delete(ORG, sha), true, 'the link is removed');
    assert.deepEqual(readFileSync(join(outside, sha)), Buffer.from(secret), 'never what it pointed at');
  });

  it('a root that is itself a link is used as the root', async () => {
    const { outer } = fresh();
    const real = join(outer, 'volume');
    mkdirSync(real);
    symlinkSync(real, join(outer, 'linked-root'));
    const blobs = new FolderBlobStore({ root: join(outer, 'linked-root') });
    const b = bytes('bytes on a mounted volume');
    const sha = await blobs.put(ORG, b);
    assert.deepEqual(await blobs.get(ORG, sha), b);
    assert.ok(existsSync(join(real, ORG, sha.slice(0, 2), sha)));
  });

  it('at open, temporary files older than ten minutes are removed; newer ones, blobs and other names stay', async () => {
    const { root, blobs } = fresh();
    const b = bytes('a blob beside temporary files');
    const sha = await blobs.put(ORG, b);
    const dir = join(root, ORG, sha.slice(0, 2));
    const old = join(dir, `${sha}.0123456789abcdef.tmp`);
    const recent = join(dir, `${sha}.fedcba9876543210.tmp`);
    const notOurs = join(dir, 'notes.tmp');
    for (const f of [old, recent, notOurs]) writeFileSync(f, 'half');
    const longAgo = new Date(Date.now() - 11 * 60_000);
    utimesSync(old, longAgo, longAgo);
    utimesSync(notOurs, longAgo, longAgo);
    const reopened = await FolderBlobStore.open({ root });
    assert.ok(!existsSync(old), 'the stale temporary file is gone');
    assert.ok(existsSync(recent) && existsSync(notOurs), 'a write that may still be running, and a name that is not ours, stay');
    assert.deepEqual(await reopened.get(ORG, sha), b);
    assert.equal(await blobs.removeStaleTemp(0, Date.now() + 1000), 1, 'with no age limit the newer one goes too');
  });

  it('list: the digests of one organization in order, after a cursor, at most a limit, with their file times; nothing else and nothing through a link', async () => {
    const { outer, root, blobs } = fresh();
    assert.deepEqual(await blobs.list(ORG, null, 10), [], 'no folder yet: nothing');
    const shas = ['a', 'b', 'c', 'd', 'e'].map((c) => sha256Of(bytes(c)));
    for (const c of ['a', 'b', 'c', 'd', 'e']) await blobs.put(ORG, bytes(c));
    await blobs.put(ORG2, bytes('other organization'));
    const sorted = [...shas].sort();
    const old = new Date(Date.UTC(2026, 0, 1));
    utimesSync(join(root, ORG, sorted[0].slice(0, 2), sorted[0]), old, old);
    // Not blobs: a temporary file, a stray name, a digest in the wrong prefix folder, a link under a digest name.
    const dir0 = join(root, ORG, sorted[0].slice(0, 2));
    writeFileSync(join(dir0, `${sorted[0]}.0123456789abcdef.tmp`), 'partial');
    writeFileSync(join(dir0, 'notes.txt'), 'x');
    mkdirSync(join(root, ORG, '00'), { recursive: true });
    writeFileSync(join(root, ORG, '00', 'ff'.repeat(32)), 'misplaced');
    const outside = join(outer, 'outside-list');
    mkdirSync(outside);
    symlinkSync(join(outer, 'decoy.sor'), join(dir0, 'ab'.repeat(32)));
    // A prefix folder that is a link: skipped, never followed.
    writeFileSync(join(outside, 'fe'.repeat(32)), 'outside');
    symlinkSync(outside, join(root, ORG, 'fe'));
    const all = await blobs.list(ORG, null, 100);
    assert.deepEqual(all.map((b) => b.sha256), sorted, 'the five blobs of this organization, in order, and nothing else');
    assert.equal(all[0].mtimeMs, old.getTime());
    assert.deepEqual((await blobs.list(ORG, null, 2)).map((b) => b.sha256), sorted.slice(0, 2));
    assert.deepEqual((await blobs.list(ORG, sorted[1], 2)).map((b) => b.sha256), sorted.slice(2, 4), 'after the cursor');
    assert.deepEqual((await blobs.list(ORG, sorted[4], 2)).map((b) => b.sha256), [], 'past the last');
    await assert.rejects(blobs.list(ORG, null, 0), /positive whole number/);
    // The organization folder itself a link: refused, as by every method.
    const { root: root2, blobs: b2 } = fresh();
    mkdirSync(root2);
    symlinkSync(outside, join(root2, ORG));
    await assert.rejects(b2.list(ORG, null, 10), (e: unknown) => e instanceof BlobLayoutError);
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
      for (const call of [() => blobs.get(h, SHA), () => blobs.delete(h, SHA), () => blobs.has(h, SHA, 1), () => blobs.put(h, bytes('y')), () => blobs.get(ORG, h), () => blobs.has(ORG, h, 1), () => blobs.delete(ORG, h), () => blobs.list(h, null, 10), () => blobs.list(ORG, h, 10)]) {
        await assert.rejects(call(), (e: unknown) => e instanceof BlobKeyError, JSON.stringify(h));
        refused++;
      }
    }
    assert.equal(refused, names.length * 9);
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
