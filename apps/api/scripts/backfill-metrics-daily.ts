/**
 * backfill-metrics-daily.ts — reconstruct the pre-snapshot segment of
 * `metrics_daily` on a deployed (or local) D1 (AECI-581 / `ADMIN_PANEL_SPEC.md`
 * §7.1).
 *
 * The 00:15 UTC snapshot cron can only tell the truth from the day it starts
 * running; this fills in the days before it from `page_views`, `audit_log`, and
 * `products.created_at`. It is the Node shell around the tested core
 * (`src/lib/metrics-backfill.ts`): it supplies argv, the `wrangler d1 execute`
 * I/O, and `console`. Same shape as `retract-product.ts` /
 * `reconcile-product-counts.ts`.
 *
 * WHAT IT DOES (on `--apply`):
 *   1. Zero-fills every `(day, metric)` in the range — §7.4's pruning cron may
 *      not delete a `page_views` day the snapshot never captured, so a quiet day
 *      needs a row too. `quality.arrival_cf_coverage` is the one series skipped
 *      (`zeroFill: false`, AECI-869): `0` is a coverage ratio's worst value, not
 *      its empty one.
 *   2. Aggregates the nine series into those rows. Six land as `measured` (the
 *      three traffic counts, products, sign-ins, and the coverage ratio), three
 *      (the `audit_log`-derived catalog series) as `reconstructed`.
 *
 * `--series` narrows BOTH passes to the named metric keys (AECI-684). That is the
 * only way to extend one series' range: the zero-fill runs edge to edge, so a
 * wider `--from` for the products series would write `traffic.*` = 0 across days
 * `page_views` did not exist for, and a stored zero is indistinguishable from a
 * measured one in a table kept forever.
 *
 * A catalog-only run REFUSES a range holding page views on days `metrics_daily`
 * has no row for (step 2b). Zero-filling those days satisfies the §7.4 prune gate
 * while their traffic is still unmeasured, and the retention cron would then
 * delete the only rows it could have been measured from.
 *
 * It writes only flow metrics. Stocks — catalog totals, queue depths, subscriber
 * counts — are NOT backfilled: §4 shows a past total is unrecoverable (827
 * `integration.created` events back 496 live rows), so a reconstruction would be
 * wrong rather than approximate. Those series begin at the first cron run.
 *
 * SAFETY:
 *   - Dry-run by default; `--apply` performs the writes.
 *   - Refuses `production` writes without `--allow-production`.
 *   - **Refuses a range containing unclassified page views** (`is_bot IS NULL`)
 *     unless `--force`. Those rows read as human, and `metrics_daily` is kept
 *     indefinitely, so backfilling over them would freeze an inflated human count
 *     into the long memory permanently. Fix first, on the same tier:
 *       wrangler d1 execute <db> --env <env> --remote \
 *         --file=../../scripts/ops/backfill-page-view-bots.sql
 *   - **Refuses a catalog-only `--series` run over days holding page views that
 *     `metrics_daily` has no row for** unless `--force` — see the note above.
 *   - Re-runnable: every write is an upsert keyed `(day, metric)`, and a
 *     `reconstructed` row can never overwrite a `measured` one — so a
 *     reconstruction never degrades a real snapshot.
 *   - **That is not a blanket no-op guarantee, and the difference matters.** A
 *     `measured` series upserts UNCONDITIONALLY, cron-written rows included —
 *     all five of them: the three `traffic.*` keys, `catalog.products_created`
 *     and `accounts.sign_ins_new`. That is the point, not a hazard: it is what
 *     lets a re-run correct a definition change (AECI-688). The dry run prints
 *     every value it would change, per day, so the rewrite is visible before it
 *     happens.
 *   - Emits NO `audit_log` row (derived bookkeeping — ADR 0022 / §13 D11).
 *
 * USAGE (from the repo root; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
 *   # dry-run over everything reconstructible, against production:
 *   pnpm --filter @aeci/api ops:backfill-metrics-daily -- --env production
 *   # apply an explicit range (production requires the extra guard flag):
 *   pnpm --filter @aeci/api ops:backfill-metrics-daily -- --env production \
 *     --from 2026-06-23 --to 2026-08-12 --apply --allow-production
 *   # against the seeded local D1:
 *   pnpm --filter @aeci/api ops:backfill-metrics-daily -- --local --apply
 *   # recover ONE series over its own earlier range, zero-filling nothing else
 *   # (AECI-684's 43 pre-2026-06-23 products):
 *   pnpm --filter @aeci/api ops:backfill-metrics-daily -- --env production \
 *     --series catalog.products_created --from 2026-06-08 --to 2026-06-22 \
 *     --apply --allow-production
 */

import { spawnSync } from 'node:child_process';

import {
  BACKFILL_SERIES,
  buildAggregateStatements,
  buildCoverageProbe,
  buildMetricsBackfillStatements,
  buildProductsCrossCheck,
  buildPruneExposureProbe,
  buildRangeProbe,
  buildUnclassifiedProbe,
  buildValueDiffProbes,
  buildZeroFillStatements,
  daysInRange,
  selectSeries,
  type BackfillRange,
  type ValueDiffKind,
} from '../src/lib/metrics-backfill';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

// ─── Args + target resolution ────────────────────────────────────────────────

// The preview tier retired with AECI-1268; `--local` still reads the local D1.
const D1_ENVS = ['staging', 'demo', 'production'] as const;
type D1Env = (typeof D1_ENVS)[number];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

interface Target {
  label: string;
  db: string;
  flags: string[];
  remote: boolean;
}

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    return { label: 'local', db: 'aeci-app-preview', flags: ['--local'], remote: false };
  }
  const env = readValueFlag(argv, '--env');
  if (!env || !(D1_ENVS as readonly string[]).includes(env)) {
    throw new Error(
      `Set --env ${D1_ENVS.join('|')} (or --local for the seeded local D1). Got: ${env ?? '(unset)'}.`,
    );
  }
  const e = env as D1Env;
  return { label: e, db: `aeci-app-${e}`, flags: ['--env', e, '--remote'], remote: true };
}

function readDayFlag(argv: string[], name: string): string | undefined {
  const value = readValueFlag(argv, name);
  if (value === undefined) return undefined;
  if (!DAY_RE.test(value)) throw new Error(`${name} must be YYYY-MM-DD. Got: ${value}`);
  return value;
}

/**
 * `--series a,b` / repeated `--series a --series b` — the metric keys this run
 * covers (AECI-684). Empty means all nine, which is the default and the
 * behaviour every prior caller gets.
 *
 * Accepts both forms because the two read differently at a terminal and an
 * operator recovering one series should not have to remember which this script
 * chose. `selectSeries` validates the keys; this only collects them.
 */
function readSeriesFlag(argv: string[]): string[] {
  const keys: string[] = [];
  for (const [i, arg] of argv.entries()) {
    const raw = arg.startsWith('--series=')
      ? arg.slice('--series='.length)
      : arg === '--series'
        ? argv[i + 1]
        : undefined;
    if (raw === undefined) continue;
    keys.push(
      ...raw
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean),
    );
  }
  return keys;
}

// ─── Wrangler I/O (mirrors retract-product.ts) ───────────────────────────────

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
  meta?: { changes?: number };
}

function parseWranglerJson<T>(stdout: string): D1ExecResult<T>[] {
  const start = stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${stdout}`);
  return JSON.parse(stdout.slice(start)) as D1ExecResult<T>[];
}

function wranglerMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

const WRANGLER_HINT =
  'Run via pnpm so wrangler is on PATH:\n  pnpm --filter @aeci/api ops:backfill-metrics-daily -- …';

function runD1<T>(target: Target, sql: string): D1ExecResult<T>[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) {
    if (wranglerMissing(res.error)) throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    throw res.error;
  }
  if (res.status !== 0) {
    const hint = target.remote
      ? `Check CLOUDFLARE_API_TOKEN (Account→D1→Edit) + CLOUDFLARE_ACCOUNT_ID, and that "${target.db}" exists for --env ${target.label}.`
      : 'Set up the local D1 first:  pnpm --filter @aeci/api db:setup:local';
    throw new Error(
      `wrangler d1 execute failed on "${target.db}" (exit ${res.status}).\n${hint}\n\n${res.stderr}`,
    );
  }
  return parseWranglerJson<T>(res.stdout);
}

// ─── What would change ───────────────────────────────────────────────────────

/** Detail rows printed before the summary truncates. High enough to show a
 *  normal correction whole, low enough that a runaway is obvious rather than a
 *  wall of scrollback. */
const MAX_DIFF_ROWS = 40;

interface DiffRow {
  kind: ValueDiffKind;
  day: string;
  stored: number | null;
  recomputed: number;
}

/** Truncate a detail block, keeping the count honest when it overflows. */
function printDetail(lines: string[]): void {
  for (const line of lines.slice(0, MAX_DIFF_ROWS)) console.log(line);
  if (lines.length > MAX_DIFF_ROWS) {
    console.log(`     … +${lines.length - MAX_DIFF_ROWS} more row(s)`);
  }
}

/**
 * Print, per series, the days this run would rewrite — and, separately, the days
 * it leaves wrong.
 *
 * Dry-run only. `metrics_daily` is kept forever, so "how many statements" is
 * the wrong question to answer before an `--apply`; "which numbers move, and by
 * how much" is the right one. A run that reports no rewrite on every series is
 * also the mechanical form of "the backfill is already applied" — which is how
 * AECI-688 verifies itself after the fact.
 *
 * **The two blocks are reported apart because only one of them is a promise.**
 * A `stale` day fell out of the series' SELECT entirely, so the aggregate writes
 * nothing for it and the zero-fill is `DO NOTHING` — the old value survives this
 * run untouched. Folding those into the rewrite count would tell the operator a
 * correction is about to happen that is not, and would make "no change" a state
 * such a tier could never reach. `lib/metrics-backfill.ts` records why the run
 * deliberately does not collapse them to zero.
 */
function reportValueDiff(target: Target, range: BackfillRange, only: string[]): void {
  console.log('Value changes this run would make:');
  const detail: string[] = [];
  const stale: string[] = [];
  let changedDays = 0;

  for (const probe of buildValueDiffProbes(range, only)) {
    const rows = runD1<DiffRow>(target, probe.sql)[0]?.results ?? [];
    const rewrites = rows.filter((r) => r.kind === 'rewrite');
    const stalled = rows.filter((r) => r.kind === 'stale');

    if (rewrites.length === 0) {
      console.log(`  = ${probe.metric.padEnd(30)} no change`);
    } else {
      changedDays += rewrites.length;
      const net = rewrites.reduce((sum, r) => sum + (r.recomputed - (r.stored ?? 0)), 0);
      console.log(
        `  ≠ ${probe.metric.padEnd(30)} ${rewrites.length} day(s) change, net ${net >= 0 ? '+' : ''}${net}`,
      );
      for (const r of rewrites) {
        detail.push(
          `     ${r.day}  ${probe.metric.padEnd(30)} ` +
            `${String(r.stored ?? '(none)').padStart(9)} → ${String(r.recomputed).padStart(9)}`,
        );
      }
    }

    for (const r of stalled) {
      stale.push(
        `     ${r.day}  ${probe.metric.padEnd(30)} ` +
          `${String(r.stored).padStart(9)} stays (live predicate now 0)`,
      );
    }
  }

  if (changedDays === 0) {
    console.log('  Nothing to correct: every stored value already agrees with the live predicate.');
  } else {
    console.log('');
    printDetail(detail);
  }

  if (stale.length > 0) {
    console.log('');
    console.log(`⚠  ${stale.length} stored day(s) NOT corrected by this run:`);
    printDetail(stale);
    console.log('');
    console.log(
      '   These days have no rows left in the source table, so the aggregate writes nothing for',
    );
    console.log(
      '   them and the zero-fill is DO NOTHING. The stored value stays as it is. That is on',
    );
    console.log(
      '   purpose — §7.4 prunes raw page_views once metrics_daily has captured the day, so a run',
    );
    console.log(
      '   that zeroed them would erase the long memory for every aged-out day. Correct by hand.',
    );
  }
  console.log('');
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  const force = argv.includes('--force');
  const target = resolveTarget(argv);
  // Throws on an unknown key, before anything is probed or written.
  const only = readSeriesFlag(argv);
  const series = selectSeries(only);

  if (target.remote && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn('⚠  CLOUDFLARE_API_TOKEN is unset — wrangler --remote will fail to authenticate.');
  }
  if (apply && target.label === 'production' && !argv.includes('--allow-production')) {
    console.error(
      'Refusing to --apply against PRODUCTION without --allow-production. Re-run with both if intended.',
    );
    return 1;
  }

  console.log('── backfill-metrics-daily ──────────────────────────────────');
  console.log(`Mode:  ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(
    `DB:    ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}`,
  );

  // 1. Resolve the range. Default: everything there is anything to reconstruct for.
  const probed = runD1<{ first_day: string | null; last_day: string | null }>(
    target,
    buildRangeProbe(),
  )[0]?.results[0];
  const fromDay = readDayFlag(argv, '--from') ?? probed?.first_day ?? undefined;
  const toDay = readDayFlag(argv, '--to') ?? probed?.last_day ?? undefined;
  if (!fromDay || !toDay) {
    console.log('');
    console.log('Nothing to reconstruct: no page views, audit events, products, or profiles.');
    return 0;
  }
  if (fromDay > toDay) {
    console.error(`Empty range: --from ${fromDay} is after --to ${toDay}.`);
    return 1;
  }
  const range: BackfillRange = { fromDay, toDay, computedAt: new Date().toISOString() };
  const days = daysInRange(range);
  console.log(`Range: ${fromDay} → ${toDay} (${days.length} day(s) × ${series.length} metrics)`);
  if (only.length > 0) {
    console.log(
      `Series: ${series.map((s) => s.metric).join(', ')} (--series; ${BACKFILL_SERIES.length - series.length} not run)`,
    );
    console.log("        No other series is zero-filled, so this range is this series' alone.");
  }
  console.log('');

  // 2. The AECI-582 gate. `metrics_daily` is kept indefinitely, so a traffic
  //    backfill over unclassified rows is a permanent error, not a temporary one.
  //
  //    Scoped to runs that actually write a `page_views`-derived series. The gate
  //    protects the traffic split, so a `--series catalog.products_created` run
  //    has nothing for it to protect — and refusing that run would block the one
  //    recovery AECI-684 added `--series` for, on the strength of rows it does
  //    not read. The gate is unchanged for every run that does touch traffic.
  const touchesPageViews = series.some((s) => s.metric.startsWith('traffic.'));
  const unclassified = !touchesPageViews
    ? 0
    : (runD1<{ unclassified: number }>(target, buildUnclassifiedProbe(range))[0]?.results[0]
        ?.unclassified ?? 0);
  if (!touchesPageViews) {
    console.log('✓ Bot classification: not checked — no traffic.* series in this run.');
  } else if (unclassified > 0) {
    console.warn(
      `⚠  ${unclassified} page view(s) in this range have no bot classification and read as HUMAN.`,
    );
    if (!force) {
      console.error(
        '\nRefusing without --force. Run the AECI-582 classifier on this tier first:\n' +
          `     wrangler d1 execute ${target.db} ${target.flags.join(' ')} \\\n` +
          '       --file=../../scripts/ops/backfill-page-view-bots.sql\n' +
          'metrics_daily is retained indefinitely, so backfilling now would freeze the wrong\n' +
          'human/bot split into the long memory permanently.',
      );
      return 1;
    }
    console.warn('   --force set: proceeding; the traffic split for those days WILL be wrong.\n');
  } else {
    console.log('✓ Bot classification: every page view in the range is classified.');
  }

  // 2b. The other half of that scoping, and the one way --series can LOSE data
  //     (AECI-684). A day gets pruned once it has any snapshot-key row, so a
  //     catalog-only run that zero-fills a day holding `page_views` rows marks it
  //     captured while its traffic is still unmeasured — and the next retention
  //     run deletes the only rows it could ever be measured from. The documented
  //     products recovery reads 0 here because `page_views` starts later, which is
  //     precisely why this needs a probe rather than a reader's attention.
  if (!touchesPageViews) {
    const exposed =
      runD1<{ days: number }>(target, buildPruneExposureProbe(range))[0]?.results[0]?.days ?? 0;
    if (exposed > 0) {
      console.warn(`⚠  ${exposed} day(s) in this range hold page views but no metrics_daily row.`);
      if (!force) {
        console.error(
          '\nRefusing without --force. Zero-filling a catalog series across those days would\n' +
            'satisfy the §7.4 prune gate for them, and the retention cron would then delete the\n' +
            'raw page_views rows their traffic.* series was never built from. Back the traffic\n' +
            'series up first:\n' +
            `     pnpm --filter @aeci/api ops:backfill-metrics-daily -- ` +
            `${target.remote ? `--env ${target.label}` : '--local'} \\\n` +
            `       --from ${fromDay} --to ${toDay} --apply` +
            `${target.label === 'production' ? ' --allow-production' : ''}\n` +
            'or narrow --from/--to to days with no page views.',
        );
        return 1;
      }
      console.warn(
        '   --force set: proceeding; those days become prunable with no traffic figures.\n',
      );
    } else {
      console.log('✓ Prune exposure: no day in this range holds unbackfilled page views.');
    }
  }

  // 3. The §7.1 cross-check on the exact series — a verification, never a source.
  const cross = runD1<{ products: number; product_created_events: number }>(
    target,
    buildProductsCrossCheck(),
  )[0]?.results[0];
  if (cross) {
    console.log(
      `✓ Products cross-check: ${cross.products} row(s) vs ${cross.product_created_events} ` +
        `product.created event(s). catalog.products_created is backfilled from products.created_at ` +
        `(exact — §4), so an audit-log shortfall here is expected, not a defect.`,
    );
  }
  console.log('');

  // 4. Provenance, stated before anything is written.
  console.log('Series provenance:');
  for (const s of series) {
    console.log(
      `  ${s.source === 'measured' ? '✓' : '~'} ${s.metric.padEnd(30)} ${s.source} — ${s.rationale}`,
    );
  }
  console.log('');

  const zeroFill = buildZeroFillStatements(range, only);
  const aggregates = buildAggregateStatements(range, only);

  // 5. Dry run: report what would CHANGE, then stop.
  if (!apply) {
    reportValueDiff(target, range, only);
    console.log(
      `DRY RUN — nothing written. On --apply: ${zeroFill.length} zero-fill statement(s) ` +
        `covering ${days.length * series.length} (day, metric) pair(s), then ` +
        `${aggregates.length} aggregate statement(s).`,
    );
    console.log(
      'Zero-fill is DO NOTHING, and a reconstructed value never overwrites a measured one — but a',
    );
    console.log(
      'MEASURED series upserts unconditionally, cron-written rows included. The diff above is the',
    );
    console.log('full extent of that rewrite; metrics_daily is retained indefinitely, so read it.');
    console.log('Re-run with --apply to write them.');
    return 0;
  }

  // 6. Apply. One statement per execute so a failure names itself.
  const statements = buildMetricsBackfillStatements(range, only);
  for (const [i, sql] of statements.entries()) {
    runD1<unknown>(target, sql);
    if ((i + 1) % 10 === 0 || i === statements.length - 1) {
      console.log(`   … ${i + 1}/${statements.length} statement(s)`);
    }
  }

  // 7. Confirm by counting rows, NOT by summing `meta.changes` — D1 does not
  //    populate `changes` for an `INSERT … ON CONFLICT`, so a change count would
  //    read 0 on a run that wrote thousands of rows.
  const coverage = runD1<{ rows_total: number; days_covered: number; reconstructed: number }>(
    target,
    buildCoverageProbe(range, only),
  )[0]?.results[0];
  console.log('');
  console.log(`✓ ${statements.length} statement(s) applied to ${target.db}.`);
  if (coverage) {
    console.log(
      `  metrics_daily now holds ${coverage.rows_total} row(s) across ${coverage.days_covered}/${days.length} ` +
        `day(s) in this range; ${coverage.reconstructed} carry source='reconstructed'.`,
    );
  }
  console.log('   (No audit_log row — derived bookkeeping, ADR 0022 / §13 D11.)');
  return 0;
}

// Entrypoint guard — importing this module (e.g. in tests) must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
