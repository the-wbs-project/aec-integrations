import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The Postgres integration lane (AECI-2634, ADR 0065 §2.3): the audit and promote
// invariants, proved on a real Postgres through the PRODUCTION client (`getDb` over a
// Hyperdrive-shaped env), with races on two real connections. Run it with
// `pnpm --filter @aeci/api test:integration:pg`. CI: `.github/workflows/integration-pg.yml`.
// See docs/TESTING_STRATEGY.md "Postgres integration lane".

const cloudflareWorkersStub = fileURLToPath(
  new URL('./src/test/cloudflare-workers-stub.ts', import.meta.url),
);

// The same Temporal flag as the unit lane (vitest.config.ts, AECI-2336).
const temporalExecArgv = 'Temporal' in globalThis ? [] : ['--harmony-temporal'];

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': cloudflareWorkersStub,
      'cloudflare:workflows': cloudflareWorkersStub,
    },
  },
  test: {
    environment: 'node',
    include: ['src/integration/pg/**/*.spec.ts'],
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
    pool: 'forks',
    execArgv: temporalExecArgv,
    // No real network from a spec (AECI-2073). `pg` uses sockets, not fetch.
    setupFiles: ['src/test/setup-network-guard.ts'],
    // One embedded Postgres (or `AECI_TEST_PG_URL`) and one fresh database per run.
    globalSetup: ['src/integration/pg/global-setup.ts'],
    // The files share one database and each resets it, so they run one at a time.
    fileParallelism: false,
    // The production query log prints two lines per statement. Show it only for a failure.
    silent: 'passed-only',
    // The size check runs one large promote. The rest finish in seconds.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
