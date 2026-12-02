/**
 * algolia-reset-watermark.ts — force one full Algolia sweep of one entity at the next
 * 08:00 UTC sync, without emptying the index (AECI-1960, `SEARCH_RANKING.md` §1.2).
 * The Node shell around `src/lib/algolia-watermark-reset.ts`: argv, `wrangler d1
 * execute` I/O and `console`.
 *
 * USAGE (from apps/api; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID with
 * D1 read and write):
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --env demo --entity products
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --env production --entity integrations --apply --allow-production
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --local --entity vendors --apply
 *
 * Replaces `scripts/ops/2026-09-algolia-integration-watermark-reset/reset-watermark.mjs`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { INDEX_ENTITIES } from '@aeci/shared/algolia';

import {
  buildResetSql,
  formatWatermark,
  parseWatermarkArgs,
  planReset,
  rawValueOf,
  verifyReset,
  WATERMARK_ENVS,
  WATERMARK_READ_SQL,
  watermarkFollowUps,
  type WatermarkEnv,
} from '../src/lib/algolia-watermark-reset';
import { formatFollowUps } from '../src/lib/retract-followups';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

interface Target {
  db: string;
  flags: string[];
  label: string;
}

function targetFor(env: WatermarkEnv | undefined): Target {
  if (!env) return { db: 'aeci-app-preview', flags: ['--local'], label: 'local' };
  return { db: `aeci-app-${env}`, flags: ['--env', env, '--remote'], label: env };
}

interface D1Result {
  results?: { value: unknown; computed_at: string | null }[];
  meta?: { changes?: number; rows_written?: number; changed_db?: boolean };
}

function runWrangler(target: Target, args: string[]): D1Result[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', ...args],
    {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        '`wrangler` not found. Run via pnpm:\n  pnpm --filter @aeci/api db:algolia-reset-watermark -- …',
      );
    }
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `wrangler d1 execute failed on "${target.db}" (exit ${res.status}):\n${res.stderr || res.stdout}`,
    );
  }
  const start = res.stdout.indexOf('[');
  if (start === -1) throw new Error(`No JSON in wrangler output:\n${res.stdout}`);
  return JSON.parse(res.stdout.slice(start)) as D1Result[];
}

function usage(): void {
  console.log(`
db:algolia-reset-watermark — force one full Algolia sweep of one entity (AECI-1960)

  --env <${WATERMARK_ENVS.join('|')}>   the tier, or --local for the seeded local D1
  --entity <${INDEX_ENTITIES.join('|')}>  the ONE watermark field to reset (required)
  --apply                              write. Dry run otherwise
  --allow-production                   required with --apply on production

Writes the epoch into one field of stats_cache['algolia_sync_watermark'].
Leaves the other fields and computed_at alone. Writes no audit_log row (ADR 0022).
`);
}

export function main(argv: string[]): number {
  const args = parseWatermarkArgs(argv);
  if (args.kind === 'help') {
    usage();
    return 0;
  }
  if (args.kind === 'error') {
    console.error(args.message);
    usage();
    return 1;
  }
  const target = targetFor(args.env);
  if (args.env && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn(
      '⚠  CLOUDFLARE_API_TOKEN is unset. wrangler --remote will need an interactive login.',
    );
  }
  console.log('── algolia-reset-watermark ─────────────────────────────────');
  console.log(`Mode:   ${args.apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`DB:     ${target.db}${args.env ? ` (--env ${args.env}, remote)` : ' (local)'}`);
  console.log(`Entity: ${args.entity}`);
  console.log('');

  const row = runWrangler(target, ['--command', WATERMARK_READ_SQL])[0]?.results?.[0];
  const plan = planReset(row, args.entity);
  if (plan.kind === 'missing') {
    console.error(
      'No stats_cache row keyed "algolia_sync_watermark". A missing row already reads as the\n' +
        'epoch for ALL THREE entities, so the next 08:00 sync sweeps everything. Nothing to do.\n' +
        'Do not create the row by hand.',
    );
    return 1;
  }
  if (plan.kind === 'invalid') {
    console.error(plan.message);
    return 1;
  }
  console.log('BEFORE');
  console.log(`  computed_at : ${row?.computed_at ?? '?'}`);
  for (const line of formatWatermark(plan.before)) console.log(line);
  console.log('');
  if (plan.kind === 'already') {
    console.log(
      `"${args.entity}" is already at the epoch. The next 08:00 UTC sync sweeps it. Nothing to do.`,
    );
    return 0;
  }
  console.log('AFTER (proposed)');
  for (const line of formatWatermark(plan.next, args.entity)) console.log(line);
  console.log('');

  if (!args.apply) {
    console.log(
      `Dry run. Nothing written. Re-run with --apply${args.env === 'production' ? ' --allow-production' : ''} to write.`,
    );
    return 0;
  }

  // `--file`, not `--command`: the UPDATE embeds two JSON documents as literals, and
  // the file path is the one the AECI-880 runs measured on production.
  const dir = mkdtempSync(join(tmpdir(), 'aeci-watermark-reset-'));
  const file = join(dir, 'reset.sql');
  writeFileSync(file, buildResetSql(plan.rawBefore, plan.rawNext));
  const meta = runWrangler(target, ['--file', file])[0]?.meta ?? {};
  console.log(
    `  write meta  : changes=${meta.changes ?? '?'} rows_written=${meta.rows_written ?? '?'} changed_db=${meta.changed_db ?? '?'}`,
  );
  if (meta.changed_db === false) {
    console.error(
      'The UPDATE wrote nothing: the row changed between the read and the write, most likely\n' +
        'because the 08:00 sync ran. Re-run the dry run, then retry.',
    );
    return 1;
  }

  const after = runWrangler(target, ['--command', WATERMARK_READ_SQL])[0]?.results?.[0];
  const problem = verifyReset(plan.before, after?.value, args.entity);
  console.log('AFTER (read back)');
  console.log(`  raw         : ${after ? rawValueOf(after.value) : '(no row)'}`);
  console.log('');
  if (problem) {
    console.error(`✗ Verification failed: ${problem}.`);
    return 1;
  }
  console.log(`✓ "${args.entity}" is at the epoch. The other fields did not move.`);
  console.log('');
  console.log(formatFollowUps(watermarkFollowUps(args.env, args.entity)));
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
