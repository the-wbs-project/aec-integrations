/**
 * prune-integrations.ts: prune orphaned `integrations` rows on one Postgres tier
 * (AECI-2637, DRAFT for the AECI-2594 move). Replaces the `apps/datatool` prune route.
 * The tested core, with the guards and the vendor-held rule, is
 * `src/lib/prune-integrations.ts`.
 *
 * USAGE (from the repo root; a dry run unless --apply):
 *   pnpm --filter @aeci/api ops:prune-integrations --env staging --ids-file orphan-ids.txt
 *   pnpm --filter @aeci/api ops:prune-integrations --env staging --ids-file orphan-ids.txt --rollback-file rollback.sql --apply
 *   pnpm --filter @aeci/api ops:prune-integrations --env production --allow-production --ids-file ids.txt \
 *     --acknowledge orphansWithoutATwin --reason "curator retracted these edges upstream" --rollback-file rollback.sql --apply
 *
 * Flags:
 *   --ids-file <path>      the ids, one per line or comma separated (or --ids <list>)
 *   --rollback-file <path> where the rollback SQL is written. Required with --apply.
 *   --acknowledge <names>  the tripped guards, exactly as the dry run lists them
 *   --reason <text>        why, at least 20 characters. Printed, and the only record.
 *   plus the shared --env, --allow-production, --apply (`scripts/lib/pg-script.ts`).
 *
 * Connects as the tier's `app` role (`AECI_PG_URL_<TIER>_APP`): the prune writes domain
 * rows and `audit_log`, which is the Worker role's grant.
 *
 * After an --apply, refresh search and the cache (the datatool did this itself):
 *   1. `ops:purge-algolia-orphans --env <tier> --ids integrations:<id>,...` for the deleted
 *      rows, then `ops:reconcile-algolia-drift` for the recounted products.
 *   2. Purge the printed product slugs' `product:<slug>` Cache-Tags (`scripts/purge-cache.sh`).
 *
 * Exit codes: 0 clean · 1 refused or failed · 2 usage.
 */
import { readFileSync, writeFileSync } from 'node:fs';

import { AppPgClient, drizzleOver, pgClientFor } from '../src/db/client';
import {
  acknowledgmentProblem,
  parseAcknowledgedGuards,
  parseIds,
  pruneExecute,
  prunePlan,
} from '../src/lib/prune-integrations';
import {
  describePgTarget,
  parsePgScriptArgs,
  PgScriptError,
  redactedErrorMessage,
  resolvePgConnectionString,
} from './lib/pg-script';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

interface PruneFlags {
  ids?: string;
  idsFile?: string;
  rollbackFile?: string;
  acknowledge?: string;
  reason?: string;
}

function parseFlags(rest: readonly string[]): PruneFlags | string {
  const out: PruneFlags = {};
  const keys: Record<string, keyof PruneFlags> = {
    '--ids': 'ids',
    '--ids-file': 'idsFile',
    '--rollback-file': 'rollbackFile',
    '--acknowledge': 'acknowledge',
    '--reason': 'reason',
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const key = keys[flag];
    if (!key) return `Unknown argument "${a}".`;
    const value = eq > 0 ? a.slice(eq + 1) : rest[++i];
    if (value === undefined) return `${flag} needs a value.`;
    out[key] = value;
  }
  return out;
}

export async function main(
  argv: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  log: (line: string) => void = (line) => console.log(line),
  error: (line: string) => void = (line) => console.error(line),
): Promise<number> {
  const parsed = parsePgScriptArgs(argv, { role: 'app', supportsDryRun: true });
  if (!parsed.ok) {
    error(parsed.error);
    return 2;
  }
  const args = parsed.args;
  const flags = parseFlags(args.rest);
  if (typeof flags === 'string') {
    error(flags);
    return 2;
  }
  let ids: string[];
  let acknowledged;
  try {
    ids = parseIds(flags.idsFile ? readFileSync(flags.idsFile, 'utf8') : (flags.ids ?? ''));
    acknowledged = parseAcknowledgedGuards(flags.acknowledge);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  if (!args.dryRun && !flags.rollbackFile) {
    error('--apply needs --rollback-file: the rollback SQL is the only undo.');
    return 2;
  }

  let connectionString = '';
  let client: AppPgClient | null = null;
  try {
    connectionString = resolvePgConnectionString(args, env);
    const url = connectionString;
    client = new AppPgClient(() => {
      const c = pgClientFor(url);
      c.on('error', () => {});
      return c;
    });
    const db = drizzleOver(client);
    log(
      `${args.dryRun ? 'DRY RUN' : 'APPLY'}: prune ${ids.length} id(s) on ${describePgTarget(args)}`,
    );

    const plan = await prunePlan(db, ids);
    log(
      JSON.stringify(
        {
          requested: plan.requested,
          found: plan.found,
          missing: plan.missing,
          vendorHeld: plan.vendorHeld,
          footprint: plan.footprint,
          guards: plan.guards,
          blocked: plan.blocked,
          affectedSlugs: plan.affectedSlugs,
          rows: plan.rows,
        },
        null,
        2,
      ),
    );
    if (flags.rollbackFile) {
      writeFileSync(flags.rollbackFile, plan.rollbackSql);
      log(`Rollback SQL written to ${flags.rollbackFile}.`);
    }
    if (plan.vendorHeld.length > 0) {
      error(
        `VENDOR_HELD: ${plan.vendorHeld.length} id(s) are claimed or vendor-created and are never pruned (AECI-1005): ${plan.vendorHeld.join(', ')}.`,
      );
      return 1;
    }
    const ackProblem = acknowledgmentProblem(plan.blocked, acknowledged, flags.reason);
    if (ackProblem) {
      error(`GUARD_BLOCKED: ${ackProblem}`);
      return 1;
    }
    if (plan.found === 0) {
      log('Nothing to prune: no requested id resolved to a row.');
      return 0;
    }
    if (args.dryRun) {
      log('Dry run: nothing was written. Re-run with --apply and --rollback-file to prune.');
      return 0;
    }
    if (acknowledged.length) {
      log(`Guards acknowledged: ${acknowledged.join(', ')}. Reason: ${flags.reason}`);
    }
    const result = await pruneExecute(db, ids, plan.affectedProductIds);
    log(JSON.stringify(result, null, 2));
    log(
      `Next: purge the deleted ids from Algolia (ops:purge-algolia-orphans --ids ${plan.rows
        .map((r) => `integrations:${r.id}`)
        .join(
          ',',
        )}), then purge Cache-Tags ${plan.affectedSlugs.map((s) => `product:${s}`).join(',')}.`,
    );
    return 0;
  } catch (err) {
    const message =
      err instanceof PgScriptError ? err.message : redactedErrorMessage(err, connectionString);
    error(message);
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
