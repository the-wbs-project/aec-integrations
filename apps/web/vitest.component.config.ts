import { defineConfig } from 'vitest/config';

/**
 * AECI-2138 / AECI-2092: Vitest options for the `ng test` component lane only. The Angular
 * unit-test builder merges this `test` block into the project it builds (`angular.json` →
 * `test.options.runnerConfig`). The plain runner (`vitest.config.ts`) keeps Vitest's 5 s
 * default.
 *
 * Why 15 s. The slowest component tests are CPU-bound renders: every legal page, every docs
 * route table, the ordering firewall's repeated mounts. On a quiet 4-core machine they take
 * 3 to 4 s. With a second test lane running on the same machine they take 2.5 to 3 times as
 * long, so the 5 s default failed them at random (measured 2026-12-03,
 * `docs/TESTING_STRATEGY.md` §4.3b). CI runs the lane alone and showed no timeout in 32 runs
 * on `main` (2026-12-01 to 2026-12-03). 15 s keeps a real hang failing within seconds, and leaves room for one
 * neighbouring lane.
 */
export default defineConfig({
  test: {
    testTimeout: 15_000,
  },
});
