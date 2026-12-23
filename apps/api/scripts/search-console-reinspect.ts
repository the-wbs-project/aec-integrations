/**
 * search-console-reinspect.ts — ask Google's URL Inspection API again (AECI-937;
 * runbook `docs/runbooks/alerts.md` "Re-inspect pages in Google"). The Node shell
 * around `src/lib/search-console-reinspect.ts`, the shape of `search-console-repull.ts`.
 *
 * It prints the one message it would send. With `--apply` it publishes that message
 * onto `aeci-reconcile-{env}`, and the Worker does the work inside the shared 24-hour
 * budget. Read progress from `GET /api/admin/seo/url-inspections`.
 *
 * USAGE (from the repo root; `--apply` needs CLOUDFLARE_ACCOUNT_ID and a
 * CLOUDFLARE_API_TOKEN with Queues Edit):
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --urls /products/revit,/vendors/autodesk
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --vendor autodesk
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --all
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --sweep --apply --allow-production
 *
 * Exit codes: 0 clean · 1 a publish failed · 2 usage or a refusal.
 */

import { publishTrafficBackfill } from '../src/lib/backfill-traffic-classifications';
import {
  parseSearchConsoleReinspectArgs,
  searchConsoleReinspectMessage,
} from '../src/lib/search-console-reinspect';
import { resolveQueueId } from '../src/lib/search-console-repull';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

export async function main(argv: string[]): Promise<number> {
  const args = parseSearchConsoleReinspectArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const { env, queue, apply } = args;
  const runId = `reinspect-${crypto.randomUUID()}`;
  const message = searchConsoleReinspectMessage(args, new Date(), runId);

  console.log('── search-console-reinspect ────────────────────────────────');
  console.log(`Target:  ${queue} (${env})`);
  console.log(
    `Inspect: ${JSON.stringify(args.target)}${args.urls ? ` ${args.urls.length} page(s)` : ''}`,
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
