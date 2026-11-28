/**
 * scripts/check-licenses.mjs (npm run check:licenses): passes on this repository, and fails for a package with no license
 * text, a NOTICE file alone, a copyleft package (by its field or by its license text), a license off the allowlist, and a font
 * with no license of its own. The fake trees are built in a temporary folder.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT = join(process.cwd(), 'scripts/check-licenses.mjs');
const RULE = '='.repeat(78);
const THIN = '-'.repeat(78);

function run(root: string) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

interface Pkg {
  license?: string;
  /** files in the package folder: name -> text */
  files?: Record<string, string>;
}

/** A fake install: packages by name (a scoped or nested one too), the notices file, and fonts with their sibling files. */
function tree(pkgs: Record<string, Pkg>, notices: string, fonts: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'bsx-lic-'));
  const lock: Record<string, unknown> = { '': {} };
  for (const [name, p] of Object.entries(pkgs)) {
    lock[`node_modules/${name}`] = { version: '1.0.0' };
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...(p.license !== undefined ? { license: p.license } : {}) }));
    for (const [f, text] of Object.entries(p.files ?? {})) writeFileSync(join(dir, f), text);
  }
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: lock }));
  writeFileSync(join(root, 'THIRD-PARTY-NOTICES.txt'), notices);
  const dir = join(root, 'src/web/static/fonts');
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(fonts)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return root;
}

const MIT = 'The MIT License (MIT)\n\n' + 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software. '.repeat(3);
const GPL = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n\n' + 'Everyone is permitted to copy and distribute verbatim copies of this license document. '.repeat(3);
const APACHE = 'Apache License\nVersion 2.0, January 2004\n\n' + 'Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance. '.repeat(2);
const OFL = 'Copyright (c) Example. This Font Software is licensed under the SIL Open Font License, Version 1.1. ' + 'The license is copied below. '.repeat(10);
const noticesWith = (nameVersion: string, body: string) => `intro\n${RULE}\n${nameVersion}\nLicense: MIT\n${THIN}\n${body}\n`;
const withTree = (root: string, f: (root: string) => void) => {
  try {
    f(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe('check-licenses', () => {
  it('passes on this repository (runtime packages and the IBM Plex fonts)', () => {
    const r = run(process.cwd());
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /license check passed/);
  });

  it('passes: a license file, text in the notices, an OR expression with a permissive side, a scoped and a nested package, a font with its own license', () => {
    withTree(
      tree(
        {
          a: { license: 'MIT', files: { LICENSE: MIT } },
          b: { license: 'MIT' },
          c: { license: '(MIT OR GPL-3.0-only)', files: { LICENSE: MIT } },
          '@sc/pkg': { license: 'Apache-2.0', files: { LICENSE: APACHE, NOTICE: 'Example NOTICE text.' } },
          'a/node_modules/nested': { license: 'ISC', files: { 'LICENSE.md': MIT } },
          field: { license: 'SEE LICENSE IN LICENSE', files: { LICENSE: MIT } },
        },
        noticesWith('b@1.0.0', MIT),
        { 'Foo-Regular.woff2': 'x', 'Foo-OFL.txt': OFL },
      ),
      (root) => {
        const r = run(root);
        assert.equal(r.code, 0, r.out);
      },
    );
  });

  it('fails for a package with no license text anywhere, and does not count the "no license file" line', () => {
    withTree(tree({ a: { license: 'MIT' } }, noticesWith('a@1.0.0', 'The package has no license file. Its package.json states the license as MIT.')), (root) => {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(a\) a@1\.0\.0/);
    });
  });

  it('fails for an Apache-2.0 package with only a NOTICE file', () => {
    withTree(tree({ n: { license: 'Apache-2.0', files: { NOTICE: 'This product includes software developed by Example. '.repeat(4) } } }, 'intro\n'), (root) => {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(a\) n@1\.0\.0/);
    });
  });

  it('fails for AGPL, SSPL and GPL variants by their field, even with their text present', () => {
    withTree(
      tree({ x: { license: 'AGPL-3.0-or-later', files: { LICENSE: MIT } }, y: { license: 'SSPL-1.0', files: { LICENSE: MIT } }, z: { license: 'GPL-2.0-only', files: { LICENSE: MIT } }, l: { license: 'LGPL-3.0', files: { LICENSE: MIT } } }, 'intro\n'),
      (root) => {
        const r = run(root);
        assert.equal(r.code, 1);
        for (const n of ['x', 'y', 'z', 'l']) assert.match(r.out, new RegExp(`\\(c\\) ${n}@1\\.0\\.0`));
      },
    );
  });

  it('fails for a GPL COPYING behind "SEE LICENSE IN COPYING", and for a GPL text under an MIT field', () => {
    withTree(tree({ g: { license: 'SEE LICENSE IN COPYING', files: { COPYING: GPL } }, h: { license: 'MIT', files: { LICENSE: GPL } } }, 'intro\n'), (root) => {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(c\) g@1\.0\.0: its license text reads as AGPL, SSPL or a GPL variant/);
      assert.match(r.out, /\(c\) h@1\.0\.0: its license text reads as AGPL, SSPL or a GPL variant/);
    });
  });

  it('fails for a license that is not on the allowlist (MPL-2.0, an unfamiliar one, an empty field with an unknown text), and says a person must decide', () => {
    withTree(
      tree({ m: { license: 'MPL-2.0', files: { LICENSE: MIT } }, u: { license: 'Acme-Custom-1.0', files: { LICENSE: MIT } }, e: { files: { LICENSE: 'Some custom terms of use apply. '.repeat(8) } } }, 'intro\n'),
      (root) => {
        const r = run(root);
        assert.equal(r.code, 1);
        assert.match(r.out, /\(c\) m@1\.0\.0: license MPL-2\.0 is not on the allowlist .*a person must decide/);
        assert.match(r.out, /\(c\) u@1\.0\.0: license Acme-Custom-1\.0 is not on the allowlist/);
        assert.match(r.out, /\(c\) e@1\.0\.0: .*a person must decide/);
      },
    );
  });

  it('fails for a new font with no license of its own, even with another family\'s license beside it', () => {
    withTree(tree({ a: { license: 'MIT', files: { LICENSE: MIT } } }, 'intro\n', { 'IBMPlexSans-Regular.woff2': 'x', 'IBM-Plex-OFL.txt': OFL, 'Inter-Regular.woff2': 'x' }), (root) => {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(b\) font Inter-Regular\.woff2/);
      assert.doesNotMatch(r.out, /\(b\) font IBMPlexSans/);
    });
  });

  it('fails for a font with no license beside it and none in the notices', () => {
    withTree(tree({ a: { license: 'MIT', files: { LICENSE: MIT } } }, 'intro\n', { 'Foo-Regular.woff2': 'x' }), (root) => {
      const r = run(root);
      assert.equal(r.code, 1);
      assert.match(r.out, /\(b\) font Foo-Regular\.woff2/);
    });
  });
});
