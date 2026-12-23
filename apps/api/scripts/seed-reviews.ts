/**
 * Review seeder: DEV/DEMO ONLY (Node CLI; not a migration, not Worker runtime).
 *
 * Inserts ~150–200 realistic, AEC-flavored reviews across the EXISTING products so an
 * operator can preview a "fully going" catalog: rating summaries, the 5-review averages
 * threshold, pagination, and a realistic mix of busy and quiet products. Every seeded
 * review is ANONYMOUS (`reviewer_id = NULL`, with an `anonymized_at` stamp so the
 * data-quality check stays clean, AECI-1936) and APPROVED.
 *
 * The deterministic plan and SQL live in `@aeci/shared/seed-reviews`. This file is the
 * Node shell: arg parsing, the Postgres I/O and the `.sql` artifact.
 *
 * AECI-2637 (DRAFT, AECI-2594 Postgres move): it reaches the tier's Postgres through the
 * shared helper (`scripts/lib/pg-script.ts`) as the `app` role, `AECI_PG_URL_<TIER>_APP`.
 * It replaces both the old `wrangler d1 execute` path and the `apps/datatool` seed route.
 * The seed file runs in one transaction. It is NOT wired into a local seed on purpose:
 * random reviews would move the e2e fixtures and review-count assertions.
 *
 * Production: a seed is refused there always, `--allow-production` or not. These are
 * synthetic reviews and production carries real user content. A teardown, which removes
 * only the `aeceed00-` block, is allowed with `--allow-production`.
 *
 * Idempotent and reversible: every seeded row gets the id prefix `aeceed00-`. The file
 * deletes then inserts that block, so a re-run never duplicates, and `--teardown`
 * removes exactly the seeded rows and recomputes.
 *
 * Usage (from the repo root; a dry run unless --apply):
 *   pnpm --filter @aeci/api db:seed-reviews --local
 *   pnpm --filter @aeci/api db:seed-reviews --local --apply
 *   pnpm --filter @aeci/api db:seed-reviews --env staging --seed=42 --apply
 *   pnpm --filter @aeci/api db:seed-reviews --env staging --teardown --apply
 *   pnpm --filter @aeci/api db:seed-reviews --env production --allow-production --teardown --apply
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
  PRODUCTS_QUERY,
  type Plan,
  type ProductInput,
} from '@aeci/shared/seed-reviews';
import type pg from 'pg';

import {
  describePgTarget,
  parsePgScriptArgs,
  PgScriptError,
  withPgClient,
  type PgScriptArgs,
} from './lib/pg-script';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

/** Generated, gitignored SQL artifact. */
const OUT_FILE = 'seed/reviews.sql';

// ─── Args ──────────────────────────────────────────────────────────────────────

interface SeedFlags {
  teardown: boolean;
  out: string;
  seed: number;
}

/** The seeder's own flags, from what the shared parser left: `--teardown`,
 *  `--seed <n>`, `--out <path>`. */
export function parseSeedFlags(rest: readonly string[]): SeedFlags | string {
  const out: SeedFlags = { teardown: false, out: OUT_FILE, seed: 0x5eed };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (a === '--teardown') {
      out.teardown = true;
      continue;
    }
    if (flag !== '--seed' && flag !== '--out') return `Unknown argument "${a}".`;
    const value = eq > 0 ? a.slice(eq + 1) : rest[++i];
    if (value === undefined) return `${flag} needs a value.`;
    if (flag === '--out') out.out = value;
    else {
      const n = Number.parseInt(value, 10);
      if (!Number.isFinite(n)) return `--seed must be an integer.`;
      out.seed = n;
    }
  }
  return out;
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

// ─── Postgres I/O ─────────────────────────────────────────────────────────────

interface RawProductRow {
  id: string;
  slug: string;
  name: string;
  category_slugs: string | null;
}

/** Read the catalog the planner needs from the target tier. */
async function readProducts(client: pg.Client): Promise<ProductInput[]> {
  const { rows } = await client.query<RawProductRow>(PRODUCTS_QUERY);
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    categorySlugs: r.category_slugs ? r.category_slugs.split(',') : [],
  }));
}

/** Run a generated `.sql` file in one transaction. The file carries no parameters. */
async function applySql(client: pg.Client, sqlText: string): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(sqlText);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────────────

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const parsed = parsePgScriptArgs(argv, { role: 'app', supportsDryRun: true });
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const args: PgScriptArgs = parsed.args;
  const flags = parseSeedFlags(args.rest);
  if (typeof flags === 'string') {
    console.error(flags);
    return 2;
  }
  if (args.tier === 'production' && !flags.teardown) {
    console.error(
      'Refusing to seed PRODUCTION. These are synthetic reviews and production carries real\n' +
        'user content. Only --teardown may run there.',
    );
    return 1;
  }

  const mode = flags.teardown ? 'TEARDOWN' : 'SEED';
  const target = describePgTarget(args);
  console.log('── seed-reviews ───────────────────────────────────────────');
  console.log(`Mode:   ${mode}${args.dryRun ? ' (dry run)' : ''}`);
  console.log(`Target: ${target}`);
  console.log(`Seed:   ${flags.seed}`);
  console.log(`Out:    ${flags.out}`);

  try {
    return await withPgClient(
      args,
      { env, applicationName: 'aeci-seed-reviews' },
      async (client) => {
        const products = await readProducts(client);
        if (products.length === 0) {
          console.error(`\nNo products found on ${target}. Has the catalog been promoted there?`);
          return 1;
        }
        if (flags.teardown) {
          const teardown = buildTeardownSql({ db: target, seed: flags.seed });
          writeFileSync(flags.out, teardown);
          console.log(`\nWrote teardown SQL → ${flags.out}`);
          if (args.dryRun) {
            console.log(
              `DRY RUN: would delete reviews with id LIKE '${ID_MARKER}%' and recompute ` +
                `${products.length} products. Re-run with --apply to execute.`,
            );
            return 0;
          }
          await applySql(client, teardown);
          console.log('\nRemoved seeded reviews and recomputed product aggregates.');
          return 0;
        }

        const rng = new Rng(mulberry32(flags.seed));
        const plan = buildPlan(products, rng, Date.now());
        printPlanSummary(plan, products);
        const seedSql = buildSeedSql(plan, { db: target, seed: flags.seed });
        writeFileSync(flags.out, seedSql);
        console.log(`\nWrote ${plan.reviews.length} review(s) → ${flags.out}`);
        if (args.dryRun) {
          console.log('DRY RUN: nothing executed. Re-run with --apply to write.');
          return 0;
        }
        await applySql(client, seedSql);
        console.log(`\nApplied ${plan.reviews.length} approved review(s) to ${target}.`);
        console.log(
          'Edge cache: detail pages are s-maxage=900. Purge product cache tags or wait.\n' +
            'Search: affected products were touched (updated_at), so the daily Algolia sync\n' +
            '(08:00 UTC) refreshes review_count and rating on its next run.',
        );
        return 0;
      },
    );
  } catch (err) {
    console.error(
      err instanceof PgScriptError ? err.message : `seed-reviews failed: ${String(err)}`,
    );
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
