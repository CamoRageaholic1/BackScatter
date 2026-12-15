// Lint for correctness, not style: unused code, promises nobody awaits, and unsafe patterns.
// There is no formatter and no style rule here on purpose (a style pass would touch every file).
// Not linted: dist/, node_modules/, coverage/ (generated) and vendor/ (the Backscatter engine, copied in by `npm run vendor`).
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// The same rules for the TypeScript tree and the plain JS (the web page, the scripts).
const correctness = {
  'no-unused-vars': 'off', // the TypeScript version below replaces it in .ts files
  'no-await-in-loop': 'off',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  'no-self-compare': 'error',
  'no-template-curly-in-string': 'error',
  'no-unmodified-loop-condition': 'off', // false positive when a closure sets the flag (src/report/pdf.ts)
  'no-unreachable-loop': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-optional-chaining': 'error',
  'no-useless-backreference': 'error',
  'require-atomic-updates': 'off', // false positives on every `x = await f(x)`
  'array-callback-return': ['error', { checkForEach: false }],
  'no-promise-executor-return': 'off', // `new Promise((r) => setTimeout(r, ms))` is the sleep idiom
  // Style-grade rules that js.recommended switches on; none finds a defect here (checked on the tree at 2.3.2):
  'no-useless-assignment': 'off', // `let x = default; try { x = f(); }` dead stores
  'no-useless-escape': 'off',
  'no-regex-spaces': 'off',
  'no-control-regex': 'off', // control characters in regexes are the point of sanitize.ts and its tests
  'preserve-caught-error': 'off',
  'no-constructor-return': 'error',
  'no-duplicate-imports': 'off',
  'use-isnan': 'error',
  'valid-typeof': 'error',
};

const unused = ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }];

export default tseslint.config(
  // `// eslint-disable` comments for no-explicit-any are left in the source; that rule is off, so do not report them.
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  // .claude/ holds agent worktrees (whole copies of this repo) when linting from the main checkout; .swarm and .claude-flow are tool state.
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'vendor/**', 'eval/out/**', 'deploy/**', '.claude/**', '.claude-flow/**', '.swarm/**'] },

  // TypeScript: src, test, scripts. Type-aware, so a floating promise is found by type, not by name.
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.base],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: globals.node,
    },
    rules: {
      ...correctness,
      'no-undef': 'off', // tsc does this
      '@typescript-eslint/no-unused-vars': unused,
      // node:test's test(), describe(), it() and hooks return a promise nobody needs to await.
      '@typescript-eslint/no-floating-promises': ['error', {
        allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite', 'before', 'after', 'beforeEach', 'afterEach'] }],
      }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-implied-eval': 'error',
      '@typescript-eslint/no-base-to-string': 'off', // fires on `${x ?? ''}` over untyped engine and JSON values
      '@typescript-eslint/no-array-delete': 'error',
      '@typescript-eslint/no-misused-spread': 'off', // ASCII-only 5x7 font in src/report/raster.ts
      '@typescript-eslint/no-unsafe-unary-minus': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/no-explicit-any': 'off', // 48 uses at the untyped engine boundary; a rewrite is not a lint fix
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },

  // The tests load the page's browser code into a sandbox with `new Function`; src/ never does.
  {
    files: ['test/**/*.ts'],
    rules: { 'no-new-func': 'off', '@typescript-eslint/no-implied-eval': 'off' },
  },

  // The page: plain browser JS, one script, no modules.
  {
    files: ['src/web/static/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: 'script', ecmaVersion: 2022, globals: globals.browser },
    rules: { ...correctness, 'no-unused-vars': unused },
  },

  // Node scripts and this config.
  {
    files: ['scripts/**/*.mjs', 'eslint.config.js'],
    extends: [js.configs.recommended],
    languageOptions: { sourceType: 'module', ecmaVersion: 2022, globals: globals.node },
    rules: { ...correctness, 'no-unused-vars': unused },
  },
);
