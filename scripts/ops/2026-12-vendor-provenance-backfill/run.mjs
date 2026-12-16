#!/usr/bin/env node
// Backfill the AECI-1912 vendor provenance. See README.md.
// Dry run by default. `--apply` writes. Production also needs `--allow-production`.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TEXT_COLUMNS,
  authoredTextSql,
  hashUpdateSql,
  logoInsertSql,
  logoProjectionSql,
} from './plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WRANGLER = join(ROOT, 'apps/api/node_modules/.bin/wrangler');
const CONFIG = join(ROOT, 'apps/api/wrangler.jsonc');

const args = process.argv.slice(2);
const envIndex = args.indexOf('--env');
const env = envIndex >= 0 ? args[envIndex + 1] : undefined;
const apply = args.includes('--apply');
const allowProduction = args.includes('--allow-production');

if (!['local', 'preview', 'staging', 'demo', 'production'].includes(env)) {
  console.error(
    'usage: run.mjs --env <local|preview|staging|demo|production> [--apply] [--allow-production]',
  );
  process.exit(2);
}
if (env === 'production' && apply && !allowProduction) {
  console.error('REFUSING: production writes need --allow-production.');
  process.exit(1);
}

/** `--command`, never `--file`: wrangler's bulk-import path returns no rows. */
function d1(sql) {
  const target = env === 'local' ? ['--local'] : ['--env', env, '--remote', '--config', CONFIG];
  const out = execFileSync(
    WRANGLER,
    ['d1', 'execute', 'DB', ...target, '--json', '--command', sql],
    {
      cwd: join(ROOT, 'apps/api'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return JSON.parse(out);
}

/** The same hash `authoredValueHash` takes in the Worker: SHA-256 of the UTF-8 text. */
const hash = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Keep each `--command` well under the 128 KB argument limit. */
const CHUNK_BYTES = 64 * 1024;

console.log(`target: ${env} (${apply ? 'APPLY' : 'DRY RUN'})`);

const [logos] = d1(logoProjectionSql)[0].results;
console.log(JSON.stringify({ target: 'vendor_logo_uploads', ...logos }));
if (apply && logos.would_write > 0) {
  const [{ meta }] = d1(logoInsertSql);
  console.log(`  wrote ${meta?.changes ?? 'unknown'} row(s)`);
}

for (const entry of TEXT_COLUMNS) {
  const rows = d1(authoredTextSql(entry))[0].results;
  console.log(
    JSON.stringify({
      target: `products.vendor_authored_hashes.${entry.column}`,
      would_write: rows.length,
    }),
  );
  if (!apply || rows.length === 0) continue;
  let written = 0;
  let batch = [];
  let bytes = 0;
  const flush = () => {
    if (batch.length === 0) return;
    for (const result of d1(batch.join('\n'))) written += result.meta?.changes ?? 0;
    batch = [];
    bytes = 0;
  };
  for (const row of rows) {
    const statement = hashUpdateSql(entry.column, row, hash(row.value));
    if (bytes + statement.length > CHUNK_BYTES) flush();
    batch.push(statement);
    bytes += statement.length;
  }
  flush();
  console.log(`  wrote ${written} row(s)`);
}
if (!apply) console.log('Dry run: nothing written. Re-run with --apply to write.');
