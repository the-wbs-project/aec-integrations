/**
 * algolia-reset-watermark.ts: force one full Algolia sweep of one entity at the next
 * 08:00 UTC sync, without emptying the index (AECI-1960, `SEARCH_RANKING.md` §1.2).
 * The Node shell around `src/lib/algolia-watermark-reset.ts`: argv, the Postgres
 * connection (`scripts/lib/pg-script.ts`, AECI-2636) and `console`.
 *
 * Connects as the `app` role. The connection string comes from
 * `AECI_PG_URL_<TIER>_APP` (`AECI_PG_URL_LOCAL_APP` for `--local`). A production run
 * needs `--allow-production`, a dry run too.
 *
 * USAGE (from apps/api):
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --env demo --entity products
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --env production --entity integrations --apply --allow-production
 *   pnpm --filter @aeci/api db:algolia-reset-watermark -- --local --entity vendors --apply
 *
 * Replaces `scripts/ops/2026-09-algolia-integration-watermark-reset/reset-watermark.mjs`.
 */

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
} from '../src/lib/algolia-watermark-reset';
import { formatFollowUps } from '../src/lib/retract-followups';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import { describePgTarget, pgChanges, pgRows, pgTargetFor } from './lib/pg-script';

interface WatermarkRow {
  value: unknown;
  computed_at: string | null;
}

function usage(): void {
  console.log(`
db:algolia-reset-watermark: force one full Algolia sweep of one entity (AECI-1960)

  --env <${WATERMARK_ENVS.join('|')}>   the tier, or --local for the local database
  --entity <${INDEX_ENTITIES.join('|')}>  the ONE watermark field to reset (required)
  --apply                              write. Dry run otherwise
  --allow-production                   required for any production run, a dry run too

Connects as the app role, from AECI_PG_URL_<TIER>_APP.
Writes the epoch into one field of stats_cache['algolia_sync_watermark'].
Leaves the other fields and computed_at alone. Writes no audit_log row (ADR 0022).
`);
}

export interface WatermarkIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
}

export async function main(argv: string[], io: WatermarkIo = {}): Promise<number> {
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
  const target = pgTargetFor(args.env ?? 'local', 'app');
  console.log('── algolia-reset-watermark ─────────────────────────────────');
  console.log(`Mode:   ${args.apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`DB:     ${describePgTarget(target)}`);
  console.log(`Entity: ${args.entity}`);
  console.log('');

  const sdb =
    io.sdb ??
    (await openScriptDb(target, { env: io.env, applicationName: 'algolia-reset-watermark' }));
  try {
    return await run(sdb, args);
  } finally {
    if (!io.sdb) await sdb.end();
  }
}

async function run(
  sdb: ScriptDb,
  args: Extract<ReturnType<typeof parseWatermarkArgs>, { kind: 'run' }>,
): Promise<number> {
  const read = async () => (await pgRows<WatermarkRow>(sdb.client, WATERMARK_READ_SQL))[0];
  const row = await read();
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
    console.log('Dry run. Nothing written. Re-run with --apply to write.');
    return 0;
  }

  const reset = buildResetSql(plan.rawBefore, plan.rawNext);
  const changes = await pgChanges(sdb.client, reset.text, reset.values);
  console.log(`  rows written: ${changes}`);
  if (changes === 0) {
    console.error(
      'The UPDATE wrote nothing: the row changed between the read and the write, most likely\n' +
        'because the 08:00 sync ran. Re-run the dry run, then retry.',
    );
    return 1;
  }

  const after = await read();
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
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
