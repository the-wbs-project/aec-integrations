/** The URL Inspection sweep's health (AECI-937). Each check is tested firing. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { jobRuns, products, searchConsoleUrlStatus } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import type { UrlStatusChunkResult } from './search-console-urls';
import {
  checkSearchConsoleUrlsMissed,
  checkSearchConsoleUrlsStalled,
  readInspectionCoverage,
  searchConsoleReinspectCommand,
  searchConsoleUrlsAlertReason,
} from './search-console-urls-health';

// Wednesday. The last Sunday tick was 2026-12-13T22:00Z.
const NOW = new Date('2026-12-16T12:00:00.000Z');
const WWW = 'https://www.aecintegrations.com';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const result = (over: Partial<UrlStatusChunkResult> = {}): UrlStatusChunkResult => ({
  outcome: 'ok',
  budget: { limit: 300, usedBefore: 0, usedAfter: 12 },
  requests: 12,
  written: 12,
  failed: 0,
  failures: [],
  left: 0,
  next: null,
  ...over,
});
const fail = (path: string) => ({
  url: `${WWW}${path}`,
  outcome: 'transient' as const,
  message: 'http_503',
});
const run = (startedAt: string, outcome: 'ok' | 'failed' | 'skipped' = 'ok') =>
  t.db.insert(jobRuns).values({ job: 'search-console-urls', startedAt, outcome });
const status = (path: string, checkedAt: string) =>
  t.db.insert(searchConsoleUrlStatus).values({
    engine: 'google',
    url: `${WWW}${path}`,
    host: 'www.aecintegrations.com',
    verdict: 'PASS',
    checkedAt,
  });

describe('searchConsoleReinspectCommand', () => {
  it('is paste-ready for each form', () => {
    const base = 'pnpm --filter @aeci/api ops:search-console-reinspect -- --env production';
    expect(searchConsoleReinspectCommand({ urls: [`${WWW}/products/a`, `${WWW}/vendors/b`] })).toBe(
      `${base} --urls /products/a,/vendors/b --apply --allow-production`,
    );
    expect(searchConsoleReinspectCommand({ vendor: 'b' })).toContain('--vendor b --apply');
    expect(searchConsoleReinspectCommand({ all: true })).toContain('--all --apply');
    expect(searchConsoleReinspectCommand({ sweep: true })).toContain('--sweep --apply');
  });
});

describe('searchConsoleUrlsAlertReason', () => {
  it('is null for a clean or a skipped message', () => {
    expect(searchConsoleUrlsAlertReason(result(), { kind: 'sweep' })).toBeNull();
    expect(
      searchConsoleUrlsAlertReason(result({ outcome: 'skipped', reason: 'no_creds' }), {
        kind: 'sweep',
      }),
    ).toBeNull();
  });

  it('names the failing pages and the command for exactly those', () => {
    const reason = searchConsoleUrlsAlertReason(
      result({
        outcome: 'partial',
        reason: 'inspections_failed',
        failed: 2,
        failures: [fail('/products/a'), fail('/vendors/b')],
      }),
      { kind: 'sweep' },
    );
    expect(reason).toContain('inspections_failed transient');
    expect(reason).toContain('Not updated: /products/a, /vendors/b.');
    expect(reason).toContain('--urls /products/a,/vendors/b --apply');
    expect(reason).toContain('12 of 300 requests');
  });

  it('names eight, counts the rest, and asks for the run again when it stopped early', () => {
    const failures = Array.from({ length: 12 }, (_, i) => fail(`/products/p${i}`));
    const reason = searchConsoleUrlsAlertReason(
      result({ outcome: 'partial', reason: 'quota', failed: 12, failures, left: 70 }),
      { kind: 'vendor', slug: 'acme' },
    );
    expect(reason).toContain('/products/p7 and 4 more.');
    expect(reason).toContain('Not asked: 70 page(s).');
    expect(reason).toContain('--vendor acme --apply');
  });

  it('reports a clean message whose next one could not be sent', () => {
    const reason = searchConsoleUrlsAlertReason(
      result({ left: 50 }),
      { kind: 'sweep' },
      { chainEnqueueFailed: true },
    );
    expect(reason).toContain('chain_enqueue_failed');
    expect(reason).toContain('--sweep --apply');
  });
});

describe('checkSearchConsoleUrlsMissed', () => {
  it('is skipped where the job cannot run, and has nothing to measure before its first run', async () => {
    expect(await checkSearchConsoleUrlsMissed(t.db, NOW, false)).toMatchObject({ skipped: true });
    expect((await checkSearchConsoleUrlsMissed(t.db, NOW, true)).lines).toEqual([]);
  });

  it('passes on a run since the tick and fires without one', async () => {
    await run('2026-12-06T22:00:05.000Z');
    const missed = await checkSearchConsoleUrlsMissed(t.db, NOW, true);
    expect(missed.lines[0]).toContain('no run since the 2026-12-13T22:00:00.000Z Sunday tick');
    expect(missed.lines[0]).toContain('--sweep --apply');
    await run('2026-12-13T22:00:05.000Z');
    expect((await checkSearchConsoleUrlsMissed(t.db, NOW, true)).lines).toEqual([]);
  });
});

describe('checkSearchConsoleUrlsStalled', () => {
  it('is skipped where the job cannot run, and passes where it only ever skipped', async () => {
    expect(await checkSearchConsoleUrlsStalled(t.db, NOW, false)).toMatchObject({ skipped: true });
    await run('2026-12-13T22:00:05.000Z', 'skipped');
    expect((await checkSearchConsoleUrlsStalled(t.db, NOW, true)).lines).toEqual([]);
  });

  it('fires when the job ran and nothing was ever stored', async () => {
    await run('2026-12-13T22:00:05.000Z', 'failed');
    const f = await checkSearchConsoleUrlsStalled(t.db, NOW, true);
    expect(f.lines[0]).toContain('no page has ever had an answer');
  });

  it('fires when the newest answer is over eight days old, and passes on a new one', async () => {
    await run('2026-12-13T22:00:05.000Z', 'failed');
    await status('/products/a', '2026-12-06T22:01:00.000Z');
    expect((await checkSearchConsoleUrlsStalled(t.db, NOW, true)).lines[0]).toContain(
      'the newest answer is from 2026-12-06T22:01:00.000Z',
    );
    await status('/products/b', '2026-12-13T22:01:00.000Z');
    expect((await checkSearchConsoleUrlsStalled(t.db, NOW, true)).lines).toEqual([]);
  });
});

describe('readInspectionCoverage', () => {
  it('counts today’s catalog pages only: a stored URL that is gone counts in neither', async () => {
    await t.db.insert(products).values([
      { id: 'a', slug: 'a', name: 'A' },
      { id: 'b', slug: 'b', name: 'B' },
    ]);
    await status('/products/a', '2026-12-13T22:01:00.000Z');
    await status('/products/renamed-away', '2026-10-01T00:00:00.000Z');
    expect((await readInspectionCoverage(t.db)).all).toEqual({
      pages: 2,
      inspected: 1,
      neverInspected: 1,
      oldestCheckedAt: '2026-12-13T22:01:00.000Z',
      newestCheckedAt: '2026-12-13T22:01:00.000Z',
    });
  });
});
