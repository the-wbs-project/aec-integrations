/**
 * Durable vendor provenance (AECI-1912): which text and which stored logos a vendor seat
 * wrote, kept on the record rather than read back from `audit_log`.
 *
 * Two readers need it. The removal election (`routes/vendor-removal-election.ts`,
 * `STAGE_2_5_SPEC.md` §12.2) offers a field only while the stored value is what a vendor
 * saved. The brand asset removal job (`lib/brand-asset-removal.ts`, §11, ADR 0051) deletes
 * a vendor's replaced uploads after its claim ends. Both used to read only the audit
 * history, which the four-year prune (ADR 0058) empties from late 2030. Both still read it
 * too, until the backfill in `scripts/ops/2026-12-vendor-provenance-backfill/` has run on
 * every tier. Dropping that half is the follow-up.
 *
 * - `products.vendor_authored_hashes` maps a column name to the SHA-256 of the value the
 *   last vendor save put there. It holds no copy of the text. A field is the vendor's while
 *   the hash of what is stored now matches, so an AECi or promote write ends it with no
 *   write here.
 * - `vendor_logo_uploads` lists each `/api/logos/` path a vendor seat saved.
 */

import { LogoPathSchema } from '@aeci/shared';
import { eq, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import { products, vendorLogoUploads } from '../db/schema';
import type { BatchStmt } from './audit';
import { sha256Hex } from './hash';

/** The text columns a vendor can author and the removal election can blank, with the key
 *  each takes in `vendor_authored_hashes` (the SQL column name). `usefulness` is not here:
 *  `usefulness_source` already records it, and it is one-way. */
export const AUTHORED_HASH_KEYS = {
  description: 'description',
  summary: 'summary',
  toolIntegrationsUrl: 'tool_integrations_url',
  apiDocsUrl: 'api_docs_url',
} as const;

export type AuthoredColumn = keyof typeof AUTHORED_HASH_KEYS;

export const AUTHORED_COLUMNS = Object.keys(AUTHORED_HASH_KEYS) as AuthoredColumn[];

const isAuthoredColumn = (key: string): key is AuthoredColumn => key in AUTHORED_HASH_KEYS;

/** The value a hash is taken over: the stored string itself. */
export function authoredValueHash(value: string): Promise<string> {
  return sha256Hex(value);
}

/**
 * The new `vendor_authored_hashes` for a vendor save, as SQL over the stored value, or
 * null when the save wrote none of the authored columns. A column saved with a value gets
 * its hash, and one saved empty loses its key. Built in SQL so two saves to different
 * columns cannot drop each other's keys.
 */
export async function authoredHashesOnSave(
  written: Partial<Record<string, unknown>>,
): Promise<SQL | null> {
  const sets: SQL[] = [];
  const removes: SQL[] = [];
  for (const [column, value] of Object.entries(written)) {
    if (!isAuthoredColumn(column) || value === undefined) continue;
    const path = `$.${AUTHORED_HASH_KEYS[column]}`;
    if (typeof value === 'string') {
      sets.push(sql`${path}, ${await authoredValueHash(value)}`);
    } else {
      removes.push(sql`${path}`);
    }
  }
  if (sets.length === 0 && removes.length === 0) return null;
  let expr = sql`COALESCE(${products.vendorAuthoredHashes}, '{}')`;
  if (removes.length) expr = sql`json_remove(${expr}, ${sql.join(removes, sql`, `)})`;
  if (sets.length) expr = sql`json_set(${expr}, ${sql.join(sets, sql`, `)})`;
  return expr;
}

/** `vendor_authored_hashes` with these columns' keys gone, for the removal election. */
export function authoredHashesWithout(columns: readonly string[]): SQL | null {
  const paths = columns
    .filter(isAuthoredColumn)
    .map((column) => sql`${`$.${AUTHORED_HASH_KEYS[column]}`}`);
  if (paths.length === 0) return null;
  return sql`json_remove(COALESCE(${products.vendorAuthoredHashes}, '{}'), ${sql.join(paths, sql`, `)})`;
}

/** The authored columns whose stored value is still the one a vendor saved. */
export async function authoredColumnsByHash(
  row: Partial<Record<AuthoredColumn, string | null>> & {
    vendorAuthoredHashes: Record<string, string> | null | undefined;
  },
): Promise<Set<AuthoredColumn>> {
  const out = new Set<AuthoredColumn>();
  const hashes = row.vendorAuthoredHashes ?? {};
  for (const column of AUTHORED_COLUMNS) {
    const stored = hashes[AUTHORED_HASH_KEYS[column]];
    const value = row[column];
    if (typeof stored !== 'string' || typeof value !== 'string') continue;
    if ((await authoredValueHash(value)) === stored) out.add(column);
  }
  return out;
}

/** The inventory row for a logo a vendor seat saved, or null when it is not a stored
 *  upload (cleared, or not an `/api/logos/` path). Same batch as the save. */
export function logoUploadInsert(
  db: Db,
  vendorId: string,
  logoUrl: string | null | undefined,
): BatchStmt | null {
  if (!logoUrl || !LogoPathSchema.safeParse(logoUrl).success) return null;
  return db.insert(vendorLogoUploads).values({ vendorId, path: logoUrl }).onConflictDoNothing();
}

/** Every stored logo path this vendor seat saved. */
export async function vendorUploadedLogoPaths(db: Db, vendorId: string): Promise<string[]> {
  const rows = await db
    .select({ path: vendorLogoUploads.path })
    .from(vendorLogoUploads)
    .where(eq(vendorLogoUploads.vendorId, vendorId));
  return rows.map((row) => row.path);
}

/** `vendor_authored_hashes` for a product a vendor seat creates, or null when it wrote
 *  none of the authored columns. */
export async function authoredHashesOnCreate(
  written: Partial<Record<string, unknown>>,
): Promise<Record<string, string> | null> {
  const out: Record<string, string> = {};
  for (const [column, value] of Object.entries(written)) {
    if (!isAuthoredColumn(column) || typeof value !== 'string') continue;
    out[AUTHORED_HASH_KEYS[column]] = await authoredValueHash(value);
  }
  return Object.keys(out).length ? out : null;
}
