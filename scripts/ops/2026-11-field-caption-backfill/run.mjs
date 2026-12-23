#!/usr/bin/env node
// Backfill the AECI-1614 edit stamps and plan-end mirrors. See README.md.
// Dry run by default. `--apply` writes. Production also needs `--allow-production`.
//
// Postgres since AECI-2636. This stays a plain `.mjs`, so it cannot import the TypeScript
// helper `apps/api/scripts/lib/pg-script.ts`. It follows that helper's rules instead: the
// connection string comes from `AECI_PG_URL_<TIER>_APP` and is never printed, and a driver
// error is scrubbed of it. `pg` is a dependency of `apps/api`, so it is resolved from there.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLAN, projectionSql, updateSql } from './plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const pg = createRequire(join(ROOT, 'apps', 'api', 'package.json'))('pg');

const TIERS = ['local', 'staging', 'demo', 'production'];

const args = process.argv.slice(2);
const envIndex = args.indexOf('--env');
const env = envIndex >= 0 ? args[envIndex + 1] : undefined;
const apply = args.includes('--apply');
const allowProduction = args.includes('--allow-production');

if (!TIERS.includes(env)) {
  console.error(`usage: run.mjs --env <${TIERS.join('|')}> [--apply] [--allow-production]`);
  process.exit(2);
}
if (env === 'production' && apply && !allowProduction) {
  console.error('REFUSING: production writes need --allow-production.');
  process.exit(1);
}

const urlVar = `AECI_PG_URL_${env.toUpperCase()}_APP`;
const url = process.env[urlVar]?.trim();
if (!url || !/^postgres(ql)?:\/\//.test(url)) {
  console.error(`${urlVar} is not set to a postgres:// URL. Its value is not shown.`);
  process.exit(2);
}

/** Replace the connection string and its password in `text`. */
function redact(text) {
  const secrets = [url];
  try {
    const { password } = new URL(url);
    if (password) secrets.push(password, decodeURIComponent(password));
  } catch {
    // Not parseable: the whole string is still scrubbed.
  }
  let out = String(text);
  for (const s of secrets.sort((a, b) => b.length - a.length))
    out = out.split(s).join('[redacted]');
  return out;
}

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  console.log(`target: ${env} (${apply ? 'APPLY' : 'DRY RUN'})`);
  // One transaction, so a failed entry leaves no column half filled.
  if (apply) await client.query('BEGIN');
  for (const entry of PLAN) {
    const {
      rows: [row],
    } = await client.query(projectionSql(entry));
    console.log(JSON.stringify(row));
    if (apply && row.would_write > 0) {
      const { rowCount } = await client.query(updateSql(entry));
      console.log(`  wrote ${rowCount} row(s)`);
    }
  }
  if (apply) await client.query('COMMIT');
  if (!apply) console.log('Dry run: nothing written. Re-run with --apply to write.');
} catch (err) {
  console.error(redact(err instanceof Error ? err.message : err));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
