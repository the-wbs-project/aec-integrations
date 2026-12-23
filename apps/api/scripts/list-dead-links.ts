/**
 * list-dead-links.ts: the full outbound link-check findings for one tier (AECI-1060).
 *
 * The data-quality digest and `/admin/system` show at most 10 lines per check
 * (`SAMPLE_LIMIT`). This prints every line of `outbound_links_dead` and
 * `outbound_links_unverifiable`, so an operator can work through all of them.
 *
 * It runs the digest's own check functions (`lib/outbound-links.ts`) through the app's
 * Drizzle client over one direct Postgres connection (`scripts/lib/pg-script.ts`,
 * AECI-2636). The query code is the same, so the list cannot drift from what the digest
 * counts.
 *
 * SAFETY:
 *   - Read-only. It connects as the `readonly` role and sets the session read-only, so
 *     a write fails in Postgres before it runs.
 *   - Production needs `--allow-production`.
 *
 * USAGE (from the repo root, with `AECI_PG_URL_<TIER>_READONLY` set):
 *   pnpm --filter @aeci/api ops:list-dead-links -- --env production --allow-production
 *   pnpm --filter @aeci/api ops:list-dead-links -- --env production --allow-production --dead-only
 *
 * Flags:
 *   --env local|staging|demo|production   the tier to read (required)
 *   --allow-production                    required for production
 *   --dead-only                           skip the failing (5xx, timeout) list
 */

import { checkOutboundLinksDead, checkOutboundLinksUnverifiable } from '../src/lib/outbound-links';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import { describePgTarget, parsePgScriptArgs, type PgScriptArgs } from './lib/pg-script';

export type ListDeadLinksArgs =
  | { ok: true; pg: PgScriptArgs; deadOnly: boolean }
  | { ok: false; error: string };

/** `--env` (or `--local`), `--allow-production` and `--dead-only`. Anything else is refused. */
export function parseListDeadLinksArgs(argv: readonly string[]): ListDeadLinksArgs {
  const parsed = parsePgScriptArgs(argv, { role: 'readonly', supportsDryRun: false });
  if (!parsed.ok) return parsed;
  let deadOnly = false;
  for (const a of parsed.args.rest) {
    if (a === '--dead-only') deadOnly = true;
    else return { ok: false, error: `Unknown argument: ${a}` };
  }
  return { ok: true, pg: parsed.args, deadOnly };
}

export interface ListDeadLinksIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
  log?: (line: string) => void;
}

export async function main(argv: string[], io: ListDeadLinksIo = {}): Promise<number> {
  const args = parseListDeadLinksArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const log = io.log ?? ((line: string) => console.log(line));
  const sdb =
    io.sdb ?? (await openScriptDb(args.pg, { env: io.env, applicationName: 'list-dead-links' }));
  try {
    // A second guard beside the role: every later statement runs read-only.
    await sdb.client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    const tier = args.pg.tier;
    log(`Reading ${describePgTarget(args.pg)}.`);
    const dead = await checkOutboundLinksDead(sdb.db);
    log(`Dead on two consecutive weekly checks (${dead.lines.length}), ${tier}:`);
    for (const line of dead.lines) log(`  ${line}`);
    if (!args.deadOnly) {
      const failing = await checkOutboundLinksUnverifiable(sdb.db);
      log(`\nFailing on two consecutive weekly checks (${failing.lines.length}), ${tier}:`);
      for (const line of failing.lines) log(`  ${line}`);
    }
    return 0;
  } finally {
    if (io.sdb) await sdb.client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE');
    else await sdb.end();
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
