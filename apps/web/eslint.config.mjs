import tseslint from 'typescript-eslint';
import globals from 'globals';
import {
  ignores,
  tsBase,
  angularBase,
  prettierCompat,
  CONSTRAINT_IMPORTS,
} from '../../eslint.config.base.mjs';

/**
 * AECI-1996 / AECI-2092: every e2e file, the nightly `e2e-a11y/` lane included, takes
 * `test` from `e2e/fixtures.ts`. That fixture answers PostHog locally and aborts every
 * other outside host on every context. A spec that imports Playwright's own `test`, or
 * launches its own browser, skips that guard. `no-restricted-imports` replaces rather than merges, so this restates the
 * shared constraint bans.
 */
const [level, constraintOptions] = CONSTRAINT_IMPORTS;
const E2E_IMPORTS = [
  level,
  {
    ...constraintOptions,
    paths: [
      ...constraintOptions.paths,
      {
        name: '@playwright/test',
        importNames: ['test', 'chromium', 'firefox', 'webkit'],
        message:
          "Import `test` and `expect` from './fixtures', and use the `browser` fixture. The shared fixture keeps every request off the network (AECI-1996).",
      },
    ],
  },
];

export default tseslint.config(
  ignores,
  ...tsBase,
  ...angularBase,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.serviceworker,
      },
    },
    rules: {
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: ['app', 'aec'], style: 'camelCase' },
      ],
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: ['app', 'aec'], style: 'kebab-case' },
      ],
    },
  },
  {
    files: ['e2e/**/*.ts', 'e2e-a11y/**/*.ts'],
    ignores: ['e2e/fixtures.ts', 'e2e/**/*.unit.spec.ts'],
    rules: { 'no-restricted-imports': E2E_IMPORTS },
  },
  prettierCompat,
);
