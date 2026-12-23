/**
 * A clean full Algolia reindex of one tier, run after a tier copy or a review seed
 * (AECI-2637). Replaces the `apps/datatool` reindex, which rebuilt every record with its
 * own raw-SQL builders and needed a parity spec to stay equal to the API's. This one
 * reuses the API's own builders through `indexEntity`, so there is one definition of a
 * search record.
 *
 * Why a full reindex after a copy: the daily sync selects rows by an `updated_at`
 * watermark, and a copy overwrites the rows and the watermark with the source's, so the
 * sync cannot tell what changed. For each entity this clears the index (drops records a
 * copy removed; an upsert cannot), then indexes every row with `updated_at` up to now,
 * then advances that entity's watermark to now. A failed entity keeps its watermark, so
 * the next daily sync covers it again.
 *
 * `clear` keeps the index's settings and replicas. The index is empty between the clear
 * and the repopulate. That window is acceptable on staging and demo, the only tiers the
 * tier copy writes.
 */
import type { AlgoliaBatchCredentials } from '@aeci/shared/algolia-batch';
import {
  INDEX_ENTITIES,
  localizedIndexNamesFor,
  type AlgoliaEnv,
  type IndexEntity,
} from '@aeci/shared/algolia';
import { discardResponseBody } from '@aeci/shared/response-drain';

import type { Db } from '../db/client';
import {
  EPOCH_ISO,
  indexEntity,
  readWatermark,
  writeWatermark,
  type IndexEntityResult,
} from './algolia-sync';

export interface ClearOutcome {
  ok: boolean;
  status: number;
  message?: string;
}

/** Clear every record from one index (keeps settings and replicas). Never throws. */
export async function clearIndex(
  fetchImpl: typeof fetch,
  creds: AlgoliaBatchCredentials,
  indexName: string,
): Promise<ClearOutcome> {
  if (!creds.appId || !creds.apiKey) {
    return { ok: false, status: 0, message: 'algolia_credentials_missing' };
  }
  const url = `https://${creds.appId}.algolia.net/1/indexes/${encodeURIComponent(indexName)}/clear`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'x-algolia-application-id': creds.appId,
        'x-algolia-api-key': creds.apiKey,
        'content-type': 'application/json',
      },
    });
    // Neither branch reads the body. Release it (AECI-666).
    discardResponseBody(res);
    return res.ok
      ? { ok: true, status: res.status }
      : { ok: false, status: res.status, message: res.statusText || 'algolia_clear_failed' };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : 'algolia_network_error',
    };
  }
}

export interface FullReindexEntityResult extends IndexEntityResult {
  cleared: boolean;
}

export interface FullReindexResult {
  cutoff: string;
  entities: FullReindexEntityResult[];
}

/**
 * Clear and rebuild each entity's index from the tier's current rows. A failed clear
 * skips that entity's rebuild, so a half-cleared index is never reported as done.
 */
export async function runFullReindex(
  db: Db,
  fetchImpl: typeof fetch,
  creds: AlgoliaBatchCredentials,
  env: AlgoliaEnv,
  now: Date,
  entities: readonly IndexEntity[] = INDEX_ENTITIES,
): Promise<FullReindexResult> {
  const cutoff = now.toISOString();
  const names = localizedIndexNamesFor(env);
  const watermark = await readWatermark(db);
  const next = { ...watermark };
  const results: FullReindexEntityResult[] = [];
  for (const entity of entities) {
    const cleared = await clearIndex(fetchImpl, creds, names[entity]);
    if (!cleared.ok) {
      results.push({
        entity,
        indexName: names[entity],
        saved: 0,
        deleted: 0,
        transformErrors: 0,
        ok: false,
        cleared: false,
        error: cleared.message,
      });
      continue;
    }
    const result = await indexEntity(db, fetchImpl, creds, env, entity, {
      type: 'window',
      gtIso: EPOCH_ISO,
      lteIso: cutoff,
    });
    results.push({ ...result, cleared: true });
    if (result.ok) next[entity] = cutoff;
  }
  await writeWatermark(db, next, now);
  return { cutoff, entities: results };
}
