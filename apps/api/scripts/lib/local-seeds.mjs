/**
 * The local seed files, in the order `db:seed:local` applies them (AECI-2409, AECI-2630).
 *
 * `scripts/seed-local.ts` joins them into one SQL text and runs it in one Postgres
 * transaction on this workspace's local database (AECI-2409 joined them for one wrangler
 * call on D1; the one transaction keeps a failed seed from leaving half a seed behind).
 *
 * Order matters: later files reference rows from earlier ones, and
 * `taxonomy-counts.sql` must run last because it counts what the others wrote.
 * `version-diff-fixtures.sql` is deliberately absent (STAGE_2_ATTESTATIONS_SPEC.md).
 * `outbound-clicks-fixtures.sql` is opt-in too (AECI-940): its days move with today.
 * `src/seed-local-ci.spec.ts` fails when a `db:seed:<name>:local` script in
 * `package.json` names a file that is neither here nor on its exclusion list.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOCAL_SEED_FILES = [
  'taxonomy.sql',
  'data-objects.sql',
  'trades.sql',
  'catalog.sql',
  'phase2-fixtures.sql',
  'auth-fixtures.sql',
  'connector-fixtures.sql',
  'sync-service-owner-fixtures.sql',
  'extension-fixtures.sql',
  'review-response-fixtures.sql',
  'review-update-fixtures.sql',
  'long-list-fixtures.sql',
  'product-relations-fixtures.sql',
  'connector-lists-fixtures.sql',
  'search-console-fixtures.sql',
  'taxonomy-counts.sql',
];

/** Seed files with their own `db:seed:<name>:local` script that `db:seed:local` skips. */
export const OPT_IN_SEED_FILES = ['version-diff-fixtures.sql', 'outbound-clicks-fixtures.sql'];

/**
 * Joins the seed files into one SQL text. Every file must end with `;` so its
 * last statement cannot run into the next file's first. A file that ends in a
 * comment or without `;` throws, naming the file.
 */
export function buildSeedSql(seedDir, files = LOCAL_SEED_FILES) {
  return files
    .map((file) => {
      const sql = readFileSync(join(seedDir, file), 'utf8').trimEnd();
      if (!sql.endsWith(';')) {
        throw new Error(`seed/${file} must end with ";" to be joined with the other seeds`);
      }
      return `-- >>> seed/${file}\n${sql}\n`;
    })
    .join('\n');
}
