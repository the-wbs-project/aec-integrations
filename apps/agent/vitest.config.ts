import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // `cloudflare:workers` is a workerd built-in and does not resolve under
      // node. `src/app.ts` and `src/agents/catalog.ts` import `env` from it, so
      // the specifier is aliased to a stub for the test run only. See
      // `src/test/cloudflare-workers.ts`.
      'cloudflare:workers': fileURLToPath(
        new URL('./src/test/cloudflare-workers.ts', import.meta.url),
      ),
    },
  },
  test: {
    // Node env: the agent's tools are plain functions over a `pg` client, so
    // they run against a real Postgres (AECI-2637). The globalSetup starts one
    // embedded server per run (or uses `AECI_TEST_PG_URL`) and builds a template
    // from the REAL apps/api Postgres migrations, so schema, foreign keys and
    // CHECK constraints are real. Each spec clones it (`src/test/pg.ts`).
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    globalSetup: ['src/test/pg-global-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/env.ts', '**/*.spec.ts', 'src/test/**'],
    },
  },
});
