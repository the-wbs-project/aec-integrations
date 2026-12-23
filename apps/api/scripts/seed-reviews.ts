/**
 * Review seeder: DEV/DEMO ONLY (Node CLI; not a migration, not Worker runtime).
 *
 * Inserts ~150–200 realistic, AEC-flavored reviews across the EXISTING products
 * so an operator can preview a "fully going" catalog: rating summaries, the
 * 5-review averages threshold, pagination, and a realistic mix of busy vs. quiet
 * products. Every seeded review is ANONYMOUS (`reviewer_id = NULL`, with an
 * `anonymized_at` stamp so the data-quality check stays clean, AECI-1936) and APPROVED,
 * so no Supabase auth / profiles seeding is needed and the public review cards
 * (which render no reviewer name) look identical to real ones.
 *
 * The deterministic PLAN + SQL generation lives in `@aeci/shared/seed-reviews` (the
 * `apps/datatool` Worker reuses it); this file is the Node CLI shell around it: arg
 * parsing, the Postgres I/O (`scripts/lib/pg-script.ts`, AECI-2636, as the `app` role)
 * and the `.sql` artifact.
 *
 * It is NOT wired into `db:seed:local` on purpose: 150–200 random reviews would move
 * the Lighthouse/e2e fixtures and review-count assertions. It is an on-demand preview
 * tool, run by hand.
 *
 * Target defaults to the LOCAL database (`AECI_PG_URL_LOCAL_APP`). `--env staging` (or
 * `--env demo`) populates a deployed catalog with realistic reviews against its REAL
 * products, from `AECI_PG_URL_<TIER>_APP`: reviews are user content, NOT promoted
 * catalog data, so they neither come from nor conflict with the `POST /api/promote`
 * refresh. `--remote` is still accepted beside `--env`. Production is guarded behind
 * an explicit `--allow-production`.
 *
 * What it does:
 *   1. reads products (+ their category slugs) from the target database,
 *   2. builds a deterministic plan (seeded PRNG → stable output per `--seed`),
 *   3. emits an idempotent SQL file (`seed/reviews.sql`, gitignored): a
 *      `DELETE … WHERE id LIKE 'aeceed00-%'` header, the review `INSERT`s, then an
 *      `UPDATE products` recompute of `review_count` + both rating averages,
 *   4. on `--apply`, runs the file in one SERIALIZABLE transaction.
 *
 * Idempotent + reversible: every seeded row gets a recognizable id prefix
 * (`aeceed00-…`). The file delete-then-inserts that block, so re-running never
 * duplicates, and `--teardown` removes exactly the seeded rows and recomputes.
 *
 * Usage (from repo root or apps/api):
 *   pnpm --filter @aeci/api db:seed-reviews                       # dry-run: plan + write seed/reviews.sql
 *   pnpm --filter @aeci/api db:seed-reviews -- --apply            # write + execute against the local database
 *   pnpm --filter @aeci/api db:seed-reviews -- --teardown --apply # remove seeded rows + recompute
 *   pnpm --filter @aeci/api db:seed-reviews -- --seed=42 --apply  # a different deterministic set
 *
 *   # against a deployed env: reads THAT env's real catalog, then writes to it:
 *   pnpm --filter @aeci/api db:seed-reviews -- --env staging            # dry-run
 *   pnpm --filter @aeci/api db:seed-reviews -- --env staging --apply    # write
 *   pnpm --filter @aeci/api db:seed-reviews -- --env staging --teardown --apply
 */

import { writeFileSync } from 'node:fs';

import {
  DISTRIBUTION,
  ID_MARKER,
  Rng,
  buildPlan,
  buildSeedSql,
  buildTeardownSql,
  mulberry32,
  PRODUCTS_QUERY_POSTGRES,
  type Plan,
  type ProductInput,
} from '@aeci/shared/seed-reviews';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import {
  describePgTarget,
  PG_TIERS,
  pgRows,
  pgTargetFor,
  pgTransaction,
  productionRefusal,
  type PgTier,
} from './lib/pg-script';

/** Generated, gitignored SQL artifact. */
const OUT_FILE = 'seed/reviews.sql';

// ─── Args ──────────────────────────────────────────────────────────────────────

interface Args {
  apply: boolean;
  teardown: boolean;
  remote: boolean;
  env: string | undefined;
  allowProduction: boolean;
  dbFlag: string | undefined;
  out: string;
  seed: number;
}

function parseArgs(argv: string[]): Args {
  const apply = argv.includes('--apply');
  const teardown = argv.includes('--teardown');
  const remote = argv.includes('--remote');
  const allowProduction = argv.includes('--allow-production');

  const seedFlag = readValueFlag(argv, '--seed');
  const dbFlag = readValueFlag(argv, '--db');
  const outFlag = readValueFlag(argv, '--out');
  const env = readValueFlag(argv, '--env');

  const seed = seedFlag !== undefined ? Number.parseInt(seedFlag, 10) : 0x5eed;

  return { apply, teardown, remote, env, allowProduction, dbFlag, out: outFlag ?? OUT_FILE, seed };
}

/** Reads `--name=value` or `--name value`. Returns undefined if absent. */
function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

// ─── Reporting ───────────────────────────────────────────────────────────────────

function printPlanSummary(plan: Plan, products: ProductInput[]): void {
  const counts = [...plan.perProduct.values()];
  const total = plan.reviews.length;
  const bucketsHit = DISTRIBUTION.map((b) => ({
    label: b.label,
    n: counts.filter((c) => c >= b.min && c <= b.max).length,
  }));
  const atZero = counts.filter((c) => c === 0).length;
  const atLeastFive = counts.filter((c) => c >= 5).length;

  console.log(`\nProducts: ${products.length}   Planned reviews: ${total}`);
  console.log('Per-product distribution:');
  for (const b of bucketsHit) console.log(`  ${b.label.padEnd(14)} ${b.n} products`);
  console.log(`  → ${atLeastFive} products reach the ≥5 averages threshold; ${atZero} stay at 0`);

  const ratingHist = [1, 2, 3, 4, 5].map((r) => ({
    r,
    n: plan.reviews.filter((rv) => rv.ratingOverall === r).length,
  }));
  console.log('Overall-rating histogram:');
  for (const h of ratingHist) {
    const bar = '█'.repeat(Math.round((h.n / Math.max(1, total)) * 40));
    console.log(`  ${h.r}★ ${String(h.n).padStart(4)} ${bar}`);
  }

  // A few samples so the operator can eyeball realism.
  const byName = new Map(products.map((p) => [p.id, p.name]));
  console.log('\nSample reviews:');
  for (const rv of plan.reviews.slice(0, 3)) {
    console.log(
      `  [${byName.get(rv.productId)}] ${rv.ratingOverall}★/${rv.ratingOnboarding}★ — "${rv.title}"`,
    );
    console.log(`     ${rv.body.slice(0, 96)}${rv.body.length > 96 ? '…' : ''}`);
  }
}

// ─── Postgres I/O ───────────────────────────────────────────────────────────────

interface RawProductRow {
  id: string;
  slug: string;
  name: string;
  category_slugs: string | null;
}

/** Read the catalog from the target database. */
async function readProducts(sdb: ScriptDb): Promise<ProductInput[]> {
  const rows = await pgRows<RawProductRow>(sdb.client, PRODUCTS_QUERY_POSTGRES);
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    categorySlugs: r.category_slugs ? r.category_slugs.split(',') : [],
  }));
}

/** Run a generated `.sql` file in one transaction: every statement lands or none does. */
async function applySql(sdb: ScriptDb, sql: string): Promise<void> {
  await pgTransaction(sdb.client, async () => {
    await sdb.client.query(sql);
  });
}

// ─── Main ──────────────────────────────────────────────────────────────────────────

export interface SeedReviewsIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  io: SeedReviewsIo = {},
): Promise<number> {
  const args = parseArgs(argv);

  if (args.remote && !args.env) {
    console.error('--remote requires --env <staging|demo|production>.');
    return 1;
  }
  if (args.dbFlag !== undefined) {
    console.error(
      '--db is gone (AECI-2636). The tier picks the database: --env <tier>, or none for local.',
    );
    return 1;
  }
  if (args.env !== undefined && !(PG_TIERS as readonly string[]).includes(args.env)) {
    console.error(`--env must be one of ${PG_TIERS.join(', ')}. Got: ${args.env}`);
    return 1;
  }
  const tier = (args.env ?? 'local') as PgTier;
  if (productionRefusal(tier, args.allowProduction)) {
    console.error(
      'Refusing to seed PRODUCTION. These are synthetic reviews and production carries real\n' +
        'user content. Pass --allow-production only if you are absolutely certain.',
    );
    return 1;
  }
  const target = pgTargetFor(tier, 'app');
  const remote = tier !== 'local';

  const mode = args.teardown ? 'TEARDOWN' : args.apply ? 'APPLY' : 'DRY RUN';
  console.log('── seed-reviews ───────────────────────────────────────────');
  console.log(`Mode:   ${mode}`);
  console.log(`Target: ${describePgTarget(target)}`);
  console.log(`Seed:   ${args.seed}`);
  console.log(`Out:    ${args.out}`);

  const sdb =
    io.sdb ?? (await openScriptDb(target, { env: io.env, applicationName: 'seed-reviews' }));
  try {
    return await run(sdb, args, tier, remote);
  } finally {
    if (!io.sdb) await sdb.end();
  }
}

async function run(sdb: ScriptDb, args: Args, tier: PgTier, remote: boolean): Promise<number> {
  const label = { db: tier, seed: args.seed };
  const products = await readProducts(sdb);
  if (products.length === 0) {
    console.error(
      remote
        ? `\nNo products found on ${tier}. Has the catalog been promoted there?`
        : '\nNo products found in the local database. Seed the catalog first.',
    );
    return 1;
  }

  // ── Teardown: remove the seeded block + recompute ─────────────────────────────
  if (args.teardown) {
    const teardownSql = buildTeardownSql(label);
    writeFileSync(args.out, teardownSql);
    console.log(`\nWrote teardown SQL → ${args.out}`);
    if (!args.apply) {
      console.log(
        `DRY RUN: would delete reviews with id LIKE '${ID_MARKER}%' and recompute ` +
          `${products.length} products. Re-run with --apply to execute.`,
      );
      return 0;
    }
    await applySql(sdb, teardownSql);
    console.log('\nRemoved seeded reviews and recomputed product aggregates.');
    return 0;
  }

  // ── Plan + emit ───────────────────────────────────────────────────────────────
  const rng = new Rng(mulberry32(args.seed));
  const plan = buildPlan(products, rng, Date.now());
  printPlanSummary(plan, products);

  const seedSql = buildSeedSql(plan, label);
  writeFileSync(args.out, seedSql);
  console.log(`\nWrote ${plan.reviews.length} review(s) → ${args.out}`);

  if (!args.apply) {
    console.log(`DRY RUN: nothing executed. Re-run with --apply to write to ${tier}.`);
    return 0;
  }

  await applySql(sdb, seedSql);
  console.log(`\nApplied ${plan.reviews.length} approved review(s) to ${tier}.`);
  if (remote) {
    console.log(
      'Edge cache: detail pages are s-maxage=900 (15-min TTL) — purge product cache tags\n' +
        '(POST /admin/purge, see docs/CACHE_STRATEGY.md) or wait it out for rating summaries.\n' +
        'Search: affected products were touched (updated_at), so the daily Algolia sync cron\n' +
        '(08:00 UTC) refreshes review_count/rating in search results on its next run.',
    );
  } else {
    console.log('Product rating summaries are recomputed. View them on `pnpm dev:agent`.');
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error('seed-reviews: fatal', err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
