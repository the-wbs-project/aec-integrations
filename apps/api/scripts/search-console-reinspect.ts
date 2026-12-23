/**
 * search-console-reinspect.ts — ask Google's URL Inspection API again (AECI-937;
 * runbook `docs/runbooks/alerts.md` "Re-inspect pages in Google"). The Node shell
 * around `src/lib/search-console-reinspect.ts`, the shape of `search-console-repull.ts`.
 *
 * It prints the one message it would send. With `--apply` it publishes that message
 * onto `aeci-reconcile-{env}`, and the Worker does the work inside the shared
 * budget. It also prints the budget left, when it can read it, and for `--vendor` and
 * `--all` the command that carries on. Read progress from `GET /api/admin/seo/url-inspections`.
 *
 * USAGE (from the repo root; `--apply` needs CLOUDFLARE_ACCOUNT_ID and a
 * CLOUDFLARE_API_TOKEN with Queues Edit. D1 Read as well shows the budget):
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --urls /products/revit,/vendors/autodesk
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --vendor autodesk
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --all
 *   pnpm --filter @aeci/api ops:search-console-reinspect -- --env production --sweep --apply --allow-production
 *
 * Exit codes: 0 clean · 1 a publish failed · 2 usage or a refusal.
 */

import { publishTrafficBackfill } from '../src/lib/backfill-traffic-classifications';
import {
  describeInspectionBudget,
  parseSearchConsoleReinspectArgs,
  readRemoteInspectionUsage,
  searchConsoleReinspectMessage,
} from '../src/lib/search-console-reinspect';
import { resolveQueueId } from '../src/lib/search-console-repull';
import { carryOnScope, searchConsoleReinspectCommand } from '../src/lib/search-console-urls-health';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

export async function main(argv: string[]): Promise<number> {
  const args = parseSearchConsoleReinspectArgs(argv);
  if (!args.ok) {
    console.error(args.error);
    return 2;
  }
  const { env, queue, apply } = args;
  const runId = `reinspect-${crypto.randomUUID()}`;
  const now = new Date();
  const message = searchConsoleReinspectMessage(args, now, runId);
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;

  console.log('── search-console-reinspect ────────────────────────────────');
  console.log(`Target:  ${queue} (${env})`);
  console.log(
    `Inspect: ${JSON.stringify(args.target)}${args.urls ? ` ${args.urls.length} page(s)` : ''}`,
  );
  console.log(`Mode:    ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`Message: ${JSON.stringify(message)}`);
  const usage =
    accountId && apiToken
      ? await readRemoteInspectionUsage({ fetch, accountId, apiToken, env, now })
      : { ok: false as const, error: 'no Cloudflare credentials' };
  console.log(
    `Budget:  ${
      usage.ok
        ? describeInspectionBudget(usage.rows, args.target)
        : `not read (${usage.error}). See GET /api/admin/seo/url-inspections.`
    }`,
  );
  const carryOn = carryOnScope(args.target, now.toISOString());
  if (carryOn) {
    console.log('If the budget ends first, carry on later with:');
    console.log(searchConsoleReinspectCommand(carryOn).replace('--env production', `--env ${env}`));
  }
  console.log('');
  if (!apply) {
    console.log('Dry run: nothing sent. Re-run with --apply to enqueue it.');
    return 0;
  }

  if (!accountId || !apiToken) {
    console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Queues Edit) to --apply.');
    return 2;
  }
  const found = await resolveQueueId({
    fetch,
    accountId,
    apiToken,
    name: queue,
    given: args.queueId,
  });
  if (!found.ok) {
    console.error(`✗ ${queue}: ${found.error}`);
    return 1;
  }
  const { queueId } = found;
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
