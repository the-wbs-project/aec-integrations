/** The URL Inspection sweep's health (AECI-937). Each check is tested firing. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { jobRuns, products, searchConsoleUrlStatus } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import type { UrlStatusChunkResult, UrlStatusRunTotals } from './search-console-urls';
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

const totals = (over: Partial<UrlStatusRunTotals> = {}): UrlStatusRunTotals => ({
  requests: 12,
  written: 12,
  failed: 0,
  owed: 0,
  failures: [],
  ...over,
});
const result = (over: Partial<UrlStatusChunkResult> = {}): UrlStatusChunkResult => ({
  outcome: 'partial',
  alert: true,
  budget: {
    limit: 300,
    used: 270,
    room: { sweep: 0, repair: 30 },
    freesAt: { sweep: '2026-12-14T19:00:00.000Z', repair: null },
  },
  requests: 12,
  written: 12,
  failed: 0,
  run: totals(),
  left: 0,
  next: null,
  ...over,
});
const EARLIER = '2026-12-10T08:00:00.000Z';
const STARTED = '2026-12-13T22:00:00.000Z';
const sweep = { target: { kind: 'sweep' as const }, startedAt: STARTED };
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
    expect(searchConsoleReinspectCommand({ all: true, olderThan: STARTED })).toContain(
      `--all --older-than ${STARTED} --apply`,
    );
  });
});

describe('searchConsoleUrlsAlertReason', () => {
  it('is null for a run nobody needs to act on', () => {
    expect(searchConsoleUrlsAlertReason(result({ alert: false }), sweep)).toBeNull();
  });

  it('names the failing pages of a sweep, the command for exactly those, and its budget', () => {
    const reason = searchConsoleUrlsAlertReason(
      result({
        reason: 'inspections_failed',
        run: totals({ failed: 2, failures: [fail('/products/a'), fail('/vendors/b')] }),
        left: 40,
      }),
      sweep,
    );
    expect(reason).toContain('inspections_failed transient');
    expect(reason).toContain('Not updated: /products/a, /vendors/b.');
    expect(reason).toContain('--urls /products/a,/vendors/b --apply');
    expect(reason).toContain('270 of 300 requests used in 20 hours');
    // The sweep's part is spent. The repair's is not.
    expect(reason).toContain('The command below can send 30 now.');
  });

  it('keeps the named pages when a named run is cut short, and says when to run it', () => {
    const reason = searchConsoleUrlsAlertReason(
      result({
        reason: 'budget_spent',
        run: totals({ failed: 1, failures: [fail('/products/a')] }),
        left: 2,
        leftUrls: [`${WWW}/products/b`, `${WWW}/products/c`],
        budget: {
          limit: 300,
          used: 300,
          room: { sweep: 0, repair: 0 },
          freesAt: { sweep: '2026-12-14T19:00:00.000Z', repair: '2026-12-14T19:00:00.000Z' },
        },
      }),
      { target: { kind: 'urls' }, startedAt: STARTED },
    );
    expect(reason).toContain('--urls /products/a,/products/b,/products/c --apply');
    expect(reason).toContain('can send none before 2026-12-14T19:00:00.000Z.');
  });

  it('carries on a vendor run with the first run’s cut-off', () => {
    const over = result({ reason: 'budget_spent', left: 70 });
    const vendor = (olderThan?: string) => ({
      target: { kind: 'vendor' as const, slug: 'acme', ...(olderThan ? { olderThan } : {}) },
      startedAt: STARTED,
    });
    expect(searchConsoleUrlsAlertReason(over, vendor())).toContain(
      `--vendor acme --older-than ${STARTED} --apply`,
    );
    expect(searchConsoleUrlsAlertReason(over, vendor(EARLIER))).toContain(
      `--vendor acme --older-than ${EARLIER} --apply`,
    );
  });

  it('asks for the sweep again when it was stopped', () => {
    const stopped = result({ reason: 'google_refused_credential', left: 200 });
    expect(searchConsoleUrlsAlertReason(stopped, sweep)).toContain('--sweep --apply');
    const cut = searchConsoleUrlsAlertReason(result({ left: 50 }), sweep, {
      chainEnqueueFailed: true,
    });
    expect(cut).toContain('chain_enqueue_failed');
    expect(cut).toContain('--sweep --apply');
  });

  it('counts the failures it does not name, and never cuts a command in the middle', () => {
    const failures = Array.from({ length: 30 }, (_, i) => fail(`/products/p${i}`));
    const reason = searchConsoleUrlsAlertReason(
      result({ reason: 'inspections_failed', run: totals({ failed: 34, failures }) }),
      sweep,
    )!;
    expect(reason).toContain('/products/p29 and 4 more.');
    expect(reason).toContain('4 more page(s) do not fit in the command.');
    const long = Array.from({ length: 300 }, (_, i) => `${WWW}/products/${'x'.repeat(200)}${i}`);
    const cut = searchConsoleUrlsAlertReason(
      result({ reason: 'budget_spent', left: 300, leftUrls: long }),
      { target: { kind: 'urls' }, startedAt: STARTED },
    )!;
    expect(cut.length).toBeLessThan(14_000);
    expect(cut).toMatch(/x\d+ --apply --allow-production/);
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
  it('counts a page Google never answered for as never inspected', async () => {
    await t.db.insert(products).values({ id: 'a', slug: 'a', name: 'A' });
    await t.db.insert(searchConsoleUrlStatus).values({
      engine: 'google',
      url: `${WWW}/products/a`,
      host: 'www.aecintegrations.com',
      checkedAt: '2026-12-13T22:01:00.000Z',
      lastFailedAt: '2026-12-13T22:01:00.000Z',
    });
    expect((await readInspectionCoverage(t.db)).all).toMatchObject({
      inspected: 0,
      neverInspected: 1,
    });
    await run('2026-12-13T22:00:05.000Z', 'failed');
    expect((await checkSearchConsoleUrlsStalled(t.db, NOW, true)).lines[0]).toContain(
      'no page has ever had an answer',
    );
  });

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
