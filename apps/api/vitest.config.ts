import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const cloudflareWorkersStub = fileURLToPath(
  new URL('./src/test/cloudflare-workers-stub.ts', import.meta.url),
);

// AECI-2336: `src/lib/business-days.ts` uses `Temporal`, which the Worker turns on with the
// `temporal` compatibility flag. Node 24 keeps it behind a V8 flag, so the test workers get
// that flag when the running Node lacks `Temporal`. Node 26 ships it and gets no flag. Not a
// polyfill: the tests run V8's own implementation. `engines` requires Node 24 or later
// (`.nvmrc`), because Node 22's V8 has no `Temporal`.
const temporalExecArgv = 'Temporal' in globalThis ? [] : ['--harmony-temporal'];

export default defineConfig({
  // The unit lane runs in plain Node, which cannot resolve the `cloudflare:*` built-in
  // module specifiers. `workflows/promote-workflow.ts` needs `WorkflowEntrypoint` +
  // `NonRetryableError` at runtime, and `src/index.ts` re-exports the Workflow class — so
  // every spec that touches either (including `ssr-binding.spec.ts`) needs this alias.
  // See `src/test/cloudflare-workers-stub.ts`.
  resolve: {
    alias: {
      'cloudflare:workers': cloudflareWorkersStub,
      'cloudflare:workflows': cloudflareWorkersStub,
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    // AECI-2574: the OAuth library imports `cloudflare:workers` itself. A dependency is
    // externalized by default, so the alias above would never reach it. Inline it.
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
    // The default `forks` pool: a worker thread cannot take a V8 flag. Vitest 4 reads
    // `execArgv` at the top level (it dropped `poolOptions`).
    pool: 'forks',
    execArgv: temporalExecArgv,
    // AECI-2073: any fetch to a host that is not this machine fails the test.
    // See src/test/network-guard.ts and docs/UNIT_TESTING_GUIDE.md "Mocking rules".
    setupFiles: ['src/test/setup-network-guard.ts'],
    // AECI-2623: one Postgres per run (embedded, or `AECI_TEST_PG_URL`) and one baseline
    // template database. Each worker clones the template once (`src/test/d1.ts`).
    globalSetup: ['src/test/pg-global-setup.ts'],
    // Integration tests live in src/integration/** and run via
    // `pnpm test:integration` (vitest.integration.config.ts). Keep them out
    // of the default unit lane so missing live-service env vars never break
    // the main test run.
    exclude: ['src/integration/**', 'node_modules/**', 'dist/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts', 'src/env.ts', 'src/test/**', '**/*.spec.ts'],
      thresholds: {
        lines: 70,
        branches: 60,
        functions: 70,
        statements: 70,
      },
    },
  },
});
