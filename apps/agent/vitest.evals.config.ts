import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * The catalog chat eval suite (AECI-2493). Separate from the unit config on
 * purpose (Flue eval guide, "Set up an eval suite"): it collects `*.eval.ts`
 * only, which `vitest.config.ts` never does, so `test:unit` and CI cannot run
 * it. `pnpm --filter @aeci/agent evals` runs it. See `src/evals/mode.ts` for
 * the switches, including the live-run guard.
 */
export default defineConfig({
  resolve: {
    alias: {
      // Same stub as the unit config: the agent module imports `env` from it.
      'cloudflare:workers': fileURLToPath(
        new URL('./src/test/cloudflare-workers.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['src/evals/**/*.eval.ts'],
    // Cases share one Flue runtime and one faux model queue, so they run in order.
    fileParallelism: false,
    sequence: { concurrent: false },
    // The cost banner and the report paths are printed with console.log. Pin the
    // reporter: Vitest picks a quieter one in some shells that hides the logs of
    // passing tests, which would hide the cost estimate.
    silent: false,
    reporters: ['default'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
