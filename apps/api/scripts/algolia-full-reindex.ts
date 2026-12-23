/**
 * algolia-full-reindex.ts: clear and rebuild one tier's Algolia indexes from its
 * Postgres rows, then advance the sync watermark (AECI-2637, DRAFT for the AECI-2594
 * move). Run after `ops:tier-copy --apply` or a review seed. Replaces the
 * `apps/datatool` reindex. The tested core is `src/lib/algolia-full-reindex.ts`.
 *
 * USAGE (from the repo root; a dry run unless --apply):
 *   pnpm --filter @aeci/api ops:algolia-full-reindex --env staging
 *   pnpm --filter @aeci/api ops:algolia-full-reindex --env staging --apply
 *   pnpm --filter @aeci/api ops:algolia-full-reindex --env demo --entities products --apply
 *
 * Needs `ALGOLIA_APP_ID` and `ALGOLIA_ADMIN_KEY` (or `ALGOLIA_ADMIN_KEY_<ENV>`) and the
 * tier's `AECI_PG_URL_<TIER>_APP`: the watermark lives in `stats_cache`, a Worker-role
 * write. Production needs `--allow-production`. Clearing a production index empties
 * search there until the rebuild finishes, so the tier-copy workflow never runs it.
 *
 * Exit codes: 0 clean · 1 refused or failed · 2 usage.
 */
import {
  INDEX_ENTITIES,
  localizedIndexNamesFor,
  type AlgoliaEnv,
  type IndexEntity,
} from '@aeci/shared/algolia';

import { AppPgClient, drizzleOver, pgClientFor } from '../src/db/client';
import { runFullReindex } from '../src/lib/algolia-full-reindex';
import { resolveAlgoliaCreds } from '../src/lib/algolia-orphan-purge';
import {
  describePgTarget,
  parsePgScriptArgs,
  PgScriptError,
  redactedErrorMessage,
  resolvePgConnectionString,
  type PgTier,
} from './lib/pg-script';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

/** The Algolia index prefix for a database tier. Local writes the `development_*` set. */
export function algoliaEnvForTier(tier: PgTier): AlgoliaEnv {
  return tier === 'local' ? 'development' : tier;
}

export function parseEntities(rest: readonly string[]): IndexEntity[] | string {
  if (rest.length === 0) return [...INDEX_ENTITIES];
  const [flag, value, ...more] = rest[0]!.includes('=')
    ? [...rest[0]!.split('='), ...rest.slice(1)]
    : rest;
  if (flag !== '--entities' || value === undefined || more.length > 0) {
    return `Unknown argument "${rest.join(' ')}". Only --entities <list> is accepted.`;
  }
  const names = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const known: readonly string[] = INDEX_ENTITIES;
  const bad = names.filter((n) => !known.includes(n));
  if (bad.length || names.length === 0) {
    return `--entities takes ${INDEX_ENTITIES.join(', ')}. Got "${value}".`;
  }
  return names as IndexEntity[];
}

export async function main(
  argv: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const parsed = parsePgScriptArgs(argv, { role: 'app', supportsDryRun: true });
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const args = parsed.args;
  const entities = parseEntities(args.rest);
  if (typeof entities === 'string') {
    console.error(entities);
    return 2;
  }
  const algoliaEnv = algoliaEnvForTier(args.tier);
  const names = localizedIndexNamesFor(algoliaEnv);
  const creds = resolveAlgoliaCreds(algoliaEnv, { ...env });
  console.log(`${args.dryRun ? 'DRY RUN' : 'APPLY'}: full reindex of ${describePgTarget(args)}`);
  console.log(`Indexes: ${entities.map((e) => names[e]).join(', ')}`);
  if (!creds.appId || !creds.apiKey) {
    console.error('ALGOLIA_APP_ID and ALGOLIA_ADMIN_KEY must be set.');
    return 1;
  }
  let connectionString = '';
  let client: AppPgClient | null = null;
  try {
    connectionString = resolvePgConnectionString(args, env);
    if (args.dryRun) {
      console.log('Dry run: nothing was cleared or written. Re-run with --apply.');
      return 0;
    }
    const url = connectionString;
    client = new AppPgClient(() => {
      const c = pgClientFor(url);
      c.on('error', () => {});
      return c;
    });
    const result = await runFullReindex(
      drizzleOver(client),
      fetchImpl,
      creds,
      algoliaEnv,
      new Date(),
      entities,
    );
    for (const e of result.entities) {
      console.log(
        `${e.indexName}: cleared=${e.cleared} saved=${e.saved} deleted=${e.deleted} transformErrors=${e.transformErrors}${e.ok ? '' : ` FAILED ${e.error ?? ''}`}`,
      );
    }
    return result.entities.every((e) => e.ok) ? 0 : 1;
  } catch (err) {
    console.error(
      err instanceof PgScriptError ? err.message : redactedErrorMessage(err, connectionString),
    );
    return 1;
  } finally {
    await client?.end();
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
