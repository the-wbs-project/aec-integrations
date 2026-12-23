/**
 * tier-copy.ts: copy one Postgres tier's app data onto another (AECI-2637, DRAFT for the
 * AECI-2594 move, pending the go ruling AECI-2600). Replaces the `apps/datatool` copy.
 * The tested core is `scripts/lib/tier-copy.ts`, which states the three rules: production
 * is never a destination, `stack_*` rows are never copied, log tables arrive empty.
 *
 * USAGE (from the repo root; a dry run unless --apply):
 *   pnpm --filter @aeci/api ops:tier-copy --source staging --dest demo
 *   pnpm --filter @aeci/api ops:tier-copy --source production --dest staging --allow-production --apply
 *
 * Connection strings come from the shared helper's env vars: the source's
 * `AECI_PG_URL_<TIER>_READONLY` and the destination's `AECI_PG_URL_<TIER>_MIGRATOR`.
 * After an `--apply`, refresh the destination's search and cache: `ops:algolia-full-reindex`
 * and a purge-everything (the `tier-copy` GitHub workflow runs all three).
 *
 * Exit codes: 0 clean · 1 refused or failed · 2 usage.
 */
import {
  connectPg,
  PgScriptError,
  redactedErrorMessage,
  resolvePgConnectionString,
} from './lib/pg-script';
import {
  describeTierCopy,
  parseTierCopyArgs,
  runTierCopy,
  SOURCE_ROLE,
  DEST_ROLE,
} from './lib/tier-copy';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

export async function main(
  argv: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  log: (line: string) => void = (line) => console.log(line),
  error: (line: string) => void = (line) => console.error(line),
): Promise<number> {
  const parsed = parseTierCopyArgs(argv);
  if (!parsed.ok) {
    error(parsed.error);
    return parsed.error.startsWith('PRODUCTION_WRITE_REFUSED') ? 1 : 2;
  }
  const args = parsed.args;
  const source = { tier: args.source, role: SOURCE_ROLE, envVar: args.sourceEnvVar };
  const dest = { tier: args.dest, role: DEST_ROLE, envVar: args.destEnvVar };
  const secrets: string[] = [];
  try {
    const sourceUrl = resolvePgConnectionString(source, env);
    const destUrl = resolvePgConnectionString(dest, env);
    secrets.push(sourceUrl, destUrl);
    log(`${args.dryRun ? 'DRY RUN' : 'APPLY'}: ${describeTierCopy(args)}`);
    const sourceClient = await connectPg(source, { env, applicationName: 'aeci-tier-copy-source' });
    try {
      const destClient = await connectPg(dest, { env, applicationName: 'aeci-tier-copy-dest' });
      try {
        await runTierCopy(
          args,
          {
            source: { client: sourceClient, connectionString: sourceUrl },
            dest: { client: destClient, connectionString: destUrl },
          },
          { log },
        );
      } finally {
        await destClient.end().catch(() => {});
      }
    } finally {
      await sourceClient.end().catch(() => {});
    }
    if (args.dryRun) log('Dry run: nothing was written. Re-run with --apply to copy.');
    return 0;
  } catch (err) {
    const message =
      err instanceof PgScriptError
        ? err.message
        : secrets.reduce((m, s) => redactedErrorMessage(new Error(m), s), String(err));
    error(message);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
