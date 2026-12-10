#!/usr/bin/env node
/**
 * Apply every local seed file to the local D1 in one wrangler call (AECI-2409).
 *
 * `db:seed:local` runs this, then the two grant scripts. The file list and the
 * reason for one call are in `scripts/lib/local-seeds.mjs`. The joined SQL runs
 * as one batch, so a failing statement rolls back the whole seed. Before
 * AECI-2409 the earlier files stayed applied. Either way the command exits
 * non-zero and the boot stops.
 *
 * Each file still has its own `db:seed:<name>:local` script for reseeding one
 * fixture by hand.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { LOCAL_DATABASE, PACKAGE_ROOT, wranglerBin } from './lib/local-dev-vars.mjs';
import { LOCAL_SEED_FILES, buildSeedSql } from './lib/local-seeds.mjs';

const tmpDir = join(PACKAGE_ROOT, '.wrangler', 'tmp');
mkdirSync(tmpDir, { recursive: true });
const file = join(tmpDir, 'seed-local.sql');
writeFileSync(file, buildSeedSql(join(PACKAGE_ROOT, 'seed')));

console.log(`[seed-local] applying ${LOCAL_SEED_FILES.length} seed files in one call`);
execFileSync(wranglerBin(), ['d1', 'execute', LOCAL_DATABASE, '--local', `--file=${file}`], {
  cwd: PACKAGE_ROOT,
  stdio: 'inherit',
});
