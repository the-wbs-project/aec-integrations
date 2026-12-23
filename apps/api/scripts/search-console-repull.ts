/**
 * search-console-repull.ts — pull Google per-page Search Analytics days or query
 * windows again (AECI-936; runbook `docs/runbooks/alerts.md` "Re-pull Search Console
 * days or windows"). The Node shell around the tested core
 * (`src/lib/search-console-repull.ts`): argv, the Queues HTTP publish, and `console`.
 * Same shape as `backfill-traffic-classifications.ts`.
 *
 * WHAT IT DOES:
 *   1. Checks the ranges.
 *   2. Prints the one message it would send. That is the whole dry run.
 *   3. On `--apply`, publishes it onto `aeci-reconcile-{env}`. The Worker's consumer
 *      pulls the first chunk through the cron's own code path and chains the rest.
 *      Each message writes one `job_runs` row with the printed run id. Read progress
 *      from `GET /api/admin/seo/search-console-pulls`.
 *
 * SAFETY:
 *   - Dry run by default; `--apply` publishes.
 *   - Refuses production without `--allow-production`.
 *   - Reads no D1. Re-runnable: a re-pull replaces each day and window whole.
 *
 * USAGE (from the repo root; `--apply` needs CLOUDFLARE_ACCOUNT_ID and a
 * CLOUDFLARE_API_TOKEN with Queues Edit. The queue id is looked up by name unless
 * `--queue-id` is given):
 *   pnpm --filter @aeci/api ops:search-console-repull -- --env production --from 2026-12-01 --through 2026-12-07
 *   pnpm --filter @aeci/api ops:search-console-repull -- --env production --window 2026-11-28 --apply --allow-production
 *   pnpm --filter @aeci/api ops:search-console-repull -- --env production --all --apply --allow-production
 *
 * Exit codes: 0 clean · 1 a publish failed or a refusal · 2 usage.
 */

import { publishTrafficBackfill } from '../src/lib/backfill-traffic-classifications';
import {
  parseSearchConsoleRepullArgs,
  resolveQueueId,
  searchConsoleRepullMessage,
} from '../src/lib/search-console-repull';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

export async function main(argv: string[]): Promise<number> {
  const args = parseSearchConsoleRepullArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const { env, queue, repull, apply } = args;
  const runId = `repull-${crypto.randomUUID()}`;
  const message = searchConsoleRepullMessage(repull, new Date(), runId);

  console.log('── search-console-repull ───────────────────────────────────');
  console.log(`Target: ${queue} (${env})`);
  console.log(
    `Days:    ${repull.days ? `${repull.days.from ?? 'floor'} → ${repull.days.through ?? 'newest weekly day'}` : 'none'}`,
  );
  console.log(
    `Windows: ${repull.windows ? `${repull.windows.from ?? 'floor'} → ${repull.windows.through ?? 'newest weekly day'}` : 'none'}`,
  );
  console.log(`Mode:    ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Message: ${JSON.stringify(message)}`);
  console.log('');
  if (!apply) {
    console.log('Dry run: nothing sent. Re-run with --apply to enqueue it.');
    return 0;
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Queues Edit) to --apply.');
    return 2;
  }
  let queueId = args.queueId;
  if (!queueId) {
    const found = await resolveQueueId({ fetch, accountId, apiToken, name: queue });
    if (!found.ok) {
      console.error(`✗ Could not find ${queue}: ${found.error}`);
      return 1;
    }
    queueId = found.queueId;
  }
  const result = await publishTrafficBackfill({ fetch, accountId, queueId, apiToken, message });
  if (!result.ok) {
    console.error(`✗ Publish failed: HTTP ${result.status ?? 'none'} ${result.error ?? ''}`);
    return 1;
  }
  console.log(`✓ Enqueued on ${queue}. Its job_runs rows carry detail.runId = ${runId}.`);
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
