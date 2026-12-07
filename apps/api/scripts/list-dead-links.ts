/**
 * list-dead-links.ts — the full outbound link-check findings for one tier (AECI-1060).
 *
 * The data-quality digest and `/admin/system` show at most 10 lines per check
 * (`SAMPLE_LIMIT`). This prints every line of `outbound_links_dead` and
 * `outbound_links_unverifiable`, so an operator can work through all of them.
 *
 * It runs the digest's own check functions (`lib/outbound-links.ts`) through Drizzle's
 * `sqlite-proxy` driver over the D1 HTTP `/raw` endpoint. The query code is the same,
 * so the list cannot drift from what the digest counts.
 *
 * SAFETY:
 *   - Read-only. Only SELECT statements are sent; any other statement throws first.
 *
 * USAGE (from the repo root, with `CLOUDFLARE_API_TOKEN` set: Account → D1 → Read):
 *   pnpm --filter @aeci/api ops:list-dead-links -- --env production
 *   pnpm --filter @aeci/api ops:list-dead-links -- --env production --dead-only
 *
 * Flags:
 *   --env staging|demo|production   the tier to read (required)
 *   --dead-only                     skip the unverifiable list
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { drizzle } from 'drizzle-orm/sqlite-proxy';

import type { Db } from '../src/db/client';
import * as schema from '../src/db/schema';
import { checkOutboundLinksDead, checkOutboundLinksUnverifiable } from '../src/lib/outbound-links';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

const TIERS = ['staging', 'demo', 'production'] as const;
type Tier = (typeof TIERS)[number];

interface WranglerConfig {
  account_id: string;
  env: Record<string, { d1_databases?: { binding: string; database_id: string }[] }>;
}

/** Whole-line comments and trailing commas only, as the wrangler specs parse it. */
export function parseWranglerConfig(raw: string): WranglerConfig {
  return JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as WranglerConfig;
}

/** The account and the `DB` binding's database id for a tier. */
export function d1Target(config: WranglerConfig, tier: Tier): { accountId: string; dbId: string } {
  const db = config.env[tier]?.d1_databases?.find((d) => d.binding === 'DB');
  if (!db) throw new Error(`no DB binding for env "${tier}" in wrangler.jsonc`);
  return { accountId: config.account_id, dbId: db.database_id };
}

type ProxyMethod = 'run' | 'all' | 'values' | 'get';

/**
 * The `sqlite-proxy` callback: one statement to D1's `/raw` endpoint, which returns rows
 * as arrays in column order (what the proxy driver expects). Refuses any statement that
 * is not a SELECT.
 */
export function d1RawProxy(opts: {
  accountId: string;
  dbId: string;
  token: string;
  fetchImpl?: typeof fetch;
}) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/d1/database/${opts.dbId}/raw`;
  return async (
    sql: string,
    params: unknown[],
    method: ProxyMethod,
  ): Promise<{ rows: unknown[] }> => {
    if (!/^\s*(select|with)\b/i.test(sql)) {
      throw new Error(`refusing a non-SELECT statement: ${sql.slice(0, 40)}`);
    }
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    const body = (await res.json()) as {
      success: boolean;
      errors?: { message: string }[];
      result?: { results?: { rows?: unknown[][] } }[];
    };
    if (!res.ok || !body.success) {
      const reason = body.errors?.map((e) => e.message).join('; ') ?? `HTTP ${res.status}`;
      throw new Error(`D1 query failed: ${reason}`);
    }
    const rows = body.result?.[0]?.results?.rows ?? [];
    return { rows: method === 'get' ? (rows[0] ?? []) : rows };
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { env: { type: 'string' }, 'dead-only': { type: 'boolean', default: false } },
  });
  const tier = values.env as Tier | undefined;
  if (!tier || !TIERS.includes(tier)) {
    console.error(`--env must be one of ${TIERS.join(', ')}`);
    process.exit(2);
  }
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    console.error('CLOUDFLARE_API_TOKEN is unset (needs Account → D1 → Read).');
    process.exit(2);
  }
  const config = parseWranglerConfig(
    readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), 'utf8'),
  );
  const db = drizzle(d1RawProxy({ ...d1Target(config, tier), token }), {
    schema,
  }) as unknown as Db;

  const dead = await checkOutboundLinksDead(db);
  console.log(`Dead on two consecutive weekly checks (${dead.lines.length}), ${tier}:`);
  for (const line of dead.lines) console.log(`  ${line}`);
  if (!values['dead-only']) {
    const unverifiable = await checkOutboundLinksUnverifiable(db);
    console.log(`\nUnverifiable at the last weekly check (${unverifiable.lines.length}), ${tier}:`);
    for (const line of unverifiable.lines) console.log(`  ${line}`);
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
