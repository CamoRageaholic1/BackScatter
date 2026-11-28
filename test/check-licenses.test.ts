/**
 * scripts/check-licenses.mjs (npm run check:licenses): passes on this repository, and fails for a package with no license
 * text, a copyleft package and a font with no license beside it. The fake trees are built in a temporary folder.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT = join(process.cwd(), 'scripts/check-licenses.mjs');
const RULE = '='.repeat(78);
const THIN = '-'.repeat(78);

function run(root: string) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function tree(pkgs: Record<string, { license: string; file?: string }>, notices: string, font?: { file: string; license?: string }): string {
  const root = mkdtempSync(join(tmpdir(), 'bsx-lic-'));
  const lock: Record<string, unknown> = { '': {} };
  for (const [name, p] of Object.entries(pkgs)) {
    lock[`node_modules/${name}`] = { version: '1.0.0' };
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: p.license }));
    if (p.file) writeFileSync(join(dir, 'LICENSE'), p.file);
  }
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: lock }));
  writeFileSync(join(root, 'THIRD-PARTY-NOTICES.txt'), notices);
  const fonts = join(root, 'src/web/static/fonts');
  mkdirSync(fonts, { recursive: true });
  if (font) {
    writeFileSync(join(fonts, font.file), 'x');
    if (font.license) writeFileSync(join(fonts, 'OFL.txt'), font.license);
  }
  return root;
}

const TEXT = 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software. '.repeat(3);
const noticesWith = (nameVersion: string, body: string) => `intro\n${RULE}\n${nameVersion}\nLicense: MIT\n${THIN}\n${body}\n`;

describe('check-licenses', () => {
  it('passes on this repository (runtime packages and the IBM Plex fonts)', () => {
    const r = run(process.cwd());
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /license check passed/);
  });

  it('passes with a license file, with text in the notices, and with an OR expression that has a permissive side', () => {
    const root = tree({ a: { license: 'MIT', file: TEXT }, b: { license: 'MIT' }, c: { license: '(MIT OR GPL-3.0-only)', file: TEXT } }, noticesWith('b@1.0.0', TEXT), { file: 'Foo-Regular.woff2', license: TEXT });
    try {
      const r = run(root);
      assert.equal(r.code, 0, r.out);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails for a package with no license text anywhere, and does not count the "no license file" line', () => {
    const root = tree({ a: { license: 'MIT' } }, noticesWith('a@1.0.0', 'The package has no license file. Its package.json states the license as MIT.'));
    try {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(a\) a@1\.0\.0/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails for AGPL, SSPL and GPL variants, even with their text present', () => {
    const root = tree({ x: { license: 'AGPL-3.0-or-later', file: TEXT }, y: { license: 'SSPL-1.0', file: TEXT }, z: { license: 'GPL-2.0-only', file: TEXT } }, 'intro\n', { file: 'F-R.woff2', license: TEXT });
    try {
      const r = run(root);
      assert.equal(r.code, 1);
      for (const n of ['x', 'y', 'z']) assert.match(r.out, new RegExp(`\\(c\\) ${n}@1\\.0\\.0`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails for a font with no license beside it and none in the notices', () => {
    const root = tree({ a: { license: 'MIT', file: TEXT } }, 'intro\n', { file: 'Foo-Regular.woff2' });
    try {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(b\) font Foo-Regular\.woff2/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
