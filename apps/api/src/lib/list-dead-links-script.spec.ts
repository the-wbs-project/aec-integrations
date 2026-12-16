/**
 * AECI-1060 — `scripts/list-dead-links.ts`, the full list behind the digest's 10-line
 * sample. The proxy is driven against the in-memory test database, standing in for
 * D1's `/raw` endpoint, so the digest's own queries are proven to run through it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { d1RawProxy, d1Target, parseWranglerConfig } from '../../scripts/list-dead-links';
import type { Db } from '../db/client';
import * as schema from '../db/schema';
import { outboundLinkChecks, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { LINK_CHECK_FULL_LIST_COMMAND, SAMPLE_LIMIT } from './data-quality';
import { checkOutboundLinksDead } from './outbound-links';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** A stand-in for D1's `/raw` endpoint over the test database. */
function rawEndpoint(db: TestDb) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { sql, params } = JSON.parse(String(init?.body)) as { sql: string; params: unknown[] };
    const rows = db.raw
      .prepare(sql)
      .raw(true)
      .all(...params) as unknown[][];
    return Response.json({ success: true, result: [{ results: { columns: [], rows } }] });
  }) as unknown as typeof fetch;
}

describe('d1Target', () => {
  it('reads the account and each tier’s DB binding from wrangler.jsonc', () => {
    const config = parseWranglerConfig(
      readFileSync(join(__dirname, '..', '..', 'wrangler.jsonc'), 'utf8'),
    );
    for (const tier of ['staging', 'demo', 'production'] as const) {
      const target = d1Target(config, tier);
      expect(target.accountId).toMatch(/^[0-9a-f]{32}$/);
      expect(target.dbId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});

describe('d1RawProxy', () => {
  const opts = { accountId: 'acct', dbId: 'db-1', token: 'tok' };

  it('posts the statement and its params to the raw endpoint with the token', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true, result: [{ results: { rows: [[1, 'a']] } }] }),
    ) as unknown as typeof fetch;
    const proxy = d1RawProxy({ ...opts, fetchImpl });
    expect(await proxy('select 1, ?', ['a'], 'all')).toEqual({ rows: [[1, 'a']] });
    const [url, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct/d1/database/db-1/raw');
    expect(init.headers).toMatchObject({ authorization: 'Bearer tok' });
    expect(JSON.parse(String(init.body))).toEqual({ sql: 'select 1, ?', params: ['a'] });
  });

  it('returns the first row alone for `get`', async () => {
    const fetchImpl = (async () =>
      Response.json({ success: true, result: [{ results: { rows: [[7]] } }] })) as typeof fetch;
    expect(await d1RawProxy({ ...opts, fetchImpl })('select 7', [], 'get')).toEqual({ rows: [7] });
  });

  it('refuses anything but a read, before any request', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const proxy = d1RawProxy({ ...opts, fetchImpl });
    await expect(proxy('delete from vendors', [], 'run')).rejects.toThrow('non-SELECT');
    await expect(proxy('insert into x values (1)', [], 'run')).rejects.toThrow('non-SELECT');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws D1’s error message on a failed query', async () => {
    const fetchImpl = (async () =>
      Response.json(
        { success: false, errors: [{ message: 'no such table' }] },
        { status: 400 },
      )) as typeof fetch;
    await expect(d1RawProxy({ ...opts, fetchImpl })('select 1', [], 'all')).rejects.toThrow(
      'D1 query failed: no such table',
    );
  });

  it('runs the digest’s own check and returns every line, past the sample limit', async () => {
    const count = SAMPLE_LIMIT + 5;
    await t.db.insert(vendors).values(
      Array.from({ length: count }, (_, i) => ({
        id: `v${i}`,
        slug: `v${i}`,
        companyName: `V${i}`,
        website: `https://v${i}.example`,
      })),
    );
    await t.db.insert(outboundLinkChecks).values(
      Array.from({ length: count }, (_, i) => ({
        url: `https://v${i}.example`,
        lastOutcome: 'dead',
        lastStatus: 404,
        deadStreak: 2,
        firstDeadAt: '2026-12-08T02:46:00.000Z',
        lastCheckedAt: '2026-12-15T02:46:00.000Z',
        lastRunId: 'run-2',
      })),
    );
    const db = drizzle(d1RawProxy({ ...opts, fetchImpl: rawEndpoint(t) }), {
      schema,
    }) as unknown as Db;
    const viaProxy = await checkOutboundLinksDead(db);
    expect(viaProxy.lines).toHaveLength(count);
    expect(viaProxy.lines).toEqual((await checkOutboundLinksDead(t.db)).lines);
  });
});

describe('the digest note', () => {
  it('names the full-list command', () => {
    expect(LINK_CHECK_FULL_LIST_COMMAND).toBe(
      'pnpm --filter @aeci/api ops:list-dead-links -- --env production',
    );
  });
});
