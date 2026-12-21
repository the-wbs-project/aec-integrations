/**
 * write-freeze.ts — the write-freeze operator tool (AECI-2618). Runbook:
 * `docs/runbooks/write-freeze.md`. The Node shell around the tested core
 * (`src/lib/write-freeze-ops.ts`): argv, `spawnSync`, `fetch` and `console`.
 *
 * WHAT IT DOES (one command per run, one tier per run):
 *   status    the flag, each queue's backlog and oldest message, running Workflow instances
 *   pause     pause delivery on every queue the API Worker consumes (15 per deployed tier)
 *   resume    resume delivery on the same queues
 *   flag-on   set `ops:write-freeze` in the tier's TAXONOMY_KV, which freezes writes
 *   flag-off  delete it, which lifts the freeze
 *
 * SAFETY:
 *   - Dry run by default: prints the exact commands and requests, runs none. `--execute` runs them.
 *   - A production change also needs `--allow-production`.
 *   - Wrangler runs from `apps/api`, so the config's `account_id` (The WBS Project) pins the
 *     account. `CLOUDFLARE_API_TOKEN` is unset for every call, as in
 *     `scripts/ops/2026-10-prod-d1-us-move/move.sh`: the shell's token reaches only the old
 *     account. Wrangler uses its OAuth login, and `status` reads the queue metrics with the
 *     token `wrangler auth token` returns.
 *
 * USAGE (from the repo root):
 *   pnpm --filter @aeci/api ops:write-freeze status --env staging
 *   pnpm --filter @aeci/api ops:write-freeze pause --env staging --execute
 *   pnpm --filter @aeci/api ops:write-freeze flag-on --env production --reason "PG cutover" --execute --allow-production
 *
 * Exit codes: 0 clean · 1 a step failed or was refused · 2 usage.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseWriteFreezeArgs,
  readTierConfig,
  runWriteFreezeOps,
  type WranglerArgv,
} from '../src/lib/write-freeze-ops';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

/** `apps/api`, wherever the script is started from. */
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function main(argv: string[]): Promise<number> {
  const parsed = parseWriteFreezeArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const config = readTierConfig(
    readFileSync(join(API_DIR, 'wrangler.jsonc'), 'utf8'),
    parsed.args.env,
  );
  const childEnv = { ...process.env };
  delete childEnv.CLOUDFLARE_API_TOKEN;
  return runWriteFreezeOps(parsed.args, config, {
    runWrangler: async (args: WranglerArgv) => {
      const r = spawnSync(join(API_DIR, 'node_modules', '.bin', 'wrangler'), [...args], {
        cwd: API_DIR,
        env: childEnv,
        encoding: 'utf8',
      });
      return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    getJson: async (url, token) => {
      const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
      const text = await res.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      return { ok: res.ok, status: res.status, body };
    },
    log: (line) => console.log(line),
    now: () => new Date(),
  });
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
