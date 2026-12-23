/**
 * AECI-1060: `scripts/list-dead-links.ts`, the full list behind the digest's 10-line
 * sample. Since AECI-2636 it runs the digest's own checks over a Postgres connection, so
 * the spec drives `main` against the test database.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { main, parseListDeadLinksArgs } from '../../scripts/list-dead-links';
import { outboundLinkChecks, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { LINK_CHECK_FULL_LIST_COMMAND, SAMPLE_LIMIT } from './data-quality';
import { checkOutboundLinksDead } from './outbound-links';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

describe('parseListDeadLinksArgs', () => {
  it('reads one tier as the readonly role', () => {
    const r = parseListDeadLinksArgs(['--', '--env', 'staging', '--dead-only']);
    expect(r).toMatchObject({
      ok: true,
      deadOnly: true,
      pg: { tier: 'staging', role: 'readonly', dryRun: false },
    });
  });

  it('refuses production without --allow-production, a missing tier and an unknown flag', () => {
    expect(parseListDeadLinksArgs(['--env', 'production'])).toMatchObject({ ok: false });
    expect(parseListDeadLinksArgs(['--env', 'production', '--allow-production'])).toMatchObject({
      ok: true,
      pg: { tier: 'production' },
    });
    expect(parseListDeadLinksArgs([])).toMatchObject({ ok: false });
    expect(parseListDeadLinksArgs(['--env', 'staging', '--deadonly'])).toMatchObject({
      ok: false,
      error: 'Unknown argument: --deadonly',
    });
  });
});

describe('main on Postgres', () => {
  it('runs the digest’s own check and prints every line, past the sample limit', async () => {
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
    const out: string[] = [];
    const code = await main(['--local', '--dead-only'], {
      sdb: scriptDbOver(t.db.$client),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    const expected = (await checkOutboundLinksDead(t.db)).lines;
    expect(expected).toHaveLength(count);
    expect(out.filter((l) => l.startsWith('  '))).toEqual(expected.map((l) => `  ${l}`));
  });

  it('runs read-only: the session refuses a write while it runs', async () => {
    const sdb = scriptDbOver(t.db.$client);
    let probe: Promise<string> | undefined;
    await main(['--local', '--dead-only'], {
      sdb,
      log: () => {
        // Queued on the script's connection while it runs, so it runs before the reset.
        probe ??= sdb.client
          .query(`INSERT INTO vendors (id, slug, company_name) VALUES ('w', 'w', 'W')`)
          .then(
            () => 'written',
            (e: { code?: string }) => e.code ?? 'error',
          );
      },
    });
    expect(await probe).toBe('25006'); // read_only_sql_transaction
    // The session is read-write again afterwards, so the shared test client still writes.
    await expect(
      t.db.insert(vendors).values({ id: 'after', slug: 'after', companyName: 'After' }),
    ).resolves.toBeDefined();
  });
});

describe('the digest note', () => {
  it('names the full-list command', () => {
    expect(LINK_CHECK_FULL_LIST_COMMAND).toBe(
      'pnpm --filter @aeci/api ops:list-dead-links -- --env production --allow-production',
    );
  });
});
