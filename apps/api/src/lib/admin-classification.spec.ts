/**
 * The AECI-1345 admin read side of `page_view_classifications`: counts per class
 * with internal traffic beside them, latest version per day, the version seam,
 * the 50% unresolved gate, and the per-row lookup.
 */

import { AdminTrafficClassSchema } from '@aeci/shared';
import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViewClassifications, pageViews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  automationClassFilterForDay,
  automationClassFilterForWindow,
  classDeltaBlocker,
  CLASSIFICATION_UNRESOLVED_SHARE_MAX,
  CLASSIFICATION_WINDOW_MAX_DAYS,
  daysInWindow,
  groupByMainNetwork,
  latestVersionPerDay,
  NETWORK_GROUP_MIN_IDENTITIES,
  readClassificationSeries,
  readClassificationSummary,
  readRowClassifications,
  readTopUnresolvedClients,
  readTopUnresolvedIdentities,
  readTopUnresolvedNetworkGroups,
  readWindowVersionSeam,
  TOP_UNRESOLVED_CLIENTS_LIMIT,
  TOP_UNRESOLVED_IDENTITIES_LIMIT,
  TOP_UNRESOLVED_NETWORK_GROUPS_LIMIT,
  UNRESOLVED_CLIENT_ALERT_SHARE,
  type IdentityNetworkCount,
} from './admin-classification';
import { NOT_INTERNAL } from './page-view-predicates';
import { TRAFFIC_CLASSES } from './traffic-classifier';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

async function view(createdAt: string, extra: Partial<typeof pageViews.$inferInsert> = {}) {
  const [row] = await t.db
    .insert(pageViews)
    .values({ path: '/x', createdAt, userAgentHash: 'ua', cfAsn: 7713, ...extra })
    .returning({ id: pageViews.id });
  return row!.id;
}

async function classify(
  pageViewId: number,
  cls: string,
  version: string,
  evaluatedAt: string,
  codes: string[] = ['no_corroboration'],
) {
  const day = (
    (await t.get(
      `SELECT substr(created_at, 1, 10) AS d FROM page_views WHERE id = ?`,
      pageViewId,
    )) as { d: string }
  ).d;
  await t.run(
    `INSERT INTO page_view_classifications
         (page_view_id, class, reason_codes, classifier_version, evaluated_at,
          evidence_from, evidence_to, view_day, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pageViewId,
    cls,
    JSON.stringify(codes),
    version,
    evaluatedAt,
    `${day}T00:00:00.000Z`,
    `${day}T00:00:00.000Z`,
    day,
    evaluatedAt,
  );
}

const D1 = '2026-10-01';
const D2 = '2026-10-02';
const countOf = (s: Awaited<ReturnType<typeof readClassificationSummary>>, cls: string) =>
  s.summary.counts.find((c) => c.class === cls)?.views;

describe('readClassificationSummary', () => {
  it('mirrors the classifier vocabulary exactly', () => {
    expect([...AdminTrafficClassSchema.options]).toEqual([...TRAFFIC_CLASSES]);
  });

  it('reports null and four zeros when nothing was classified, never an absent class', async () => {
    await view(`${D1}T10:00:00.000Z`);
    const read = await readClassificationSummary(t.db, { fromDay: D1, toDay: D1 }, 3);
    expect(read.summary).toEqual({
      classifier_version: null,
      counts: TRAFFIC_CLASSES.map((c) => ({ class: c, views: 0, visitors: 0, delta_day: null })),
      internal_excluded: { views: 0, operator_leak_inferred: 3 },
      basis: 'requests',
      version_seam: null,
      method_seams: [],
    });
    expect(read.unresolvedShareExceeded).toBe(false);
  });

  it('splits internal traffic off beside the classes, decided at read time', async () => {
    const human = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'a' });
    const op = await view(`${D1}T11:00:00.000Z`, { isOperator: true, userAgentHash: 'op' });
    const bot = await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'b' });
    await classify(human, 'browser_with_human_evidence', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(op, 'browser_with_human_evidence', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(bot, 'identified_automation', 'v1', '2026-10-02T00:45:00.000Z');

    const read = await readClassificationSummary(t.db, { fromDay: D1, toDay: D1 }, 0);
    expect(read.summary.classifier_version).toBe('v1');
    expect(countOf(read, 'browser_with_human_evidence')).toBe(1);
    expect(countOf(read, 'identified_automation')).toBe(1);
    expect(read.summary.internal_excluded.views).toBe(1);
    expect(read.summary.counts.find((c) => c.class === 'identified_automation')?.visitors).toBe(1);
  });

  it('counts a day on its LATEST version only, chosen by evaluation time, not by string order', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D1}T11:00:00.000Z`);
    // "z-old" sorts after "a-new" but was evaluated first.
    await classify(a, 'unresolved', 'z-old', '2026-10-02T00:45:00.000Z');
    await classify(b, 'unresolved', 'z-old', '2026-10-02T00:45:00.000Z');
    await classify(a, 'suspected_automation', 'a-new', '2026-10-05T00:45:00.000Z');
    await classify(b, 'suspected_automation', 'a-new', '2026-10-05T00:45:00.000Z');

    const read = await readClassificationSummary(t.db, { fromDay: D1, toDay: D1 }, 0);
    expect(read.summary.classifier_version).toBe('a-new');
    expect(countOf(read, 'suspected_automation')).toBe(2);
    expect(countOf(read, 'unresolved')).toBe(0);
    // One day, one latest version: no seam inside a single day.
    expect(read.summary.version_seam).toBeNull();
  });

  it('flags a seam when the window spans a version change, never blending the days', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D2}T10:00:00.000Z`);
    await classify(a, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(b, 'browser_with_human_evidence', 'v2', '2026-10-03T00:45:00.000Z');

    const read = await readClassificationSummary(t.db, { fromDay: D1, toDay: D2 }, 0);
    expect(read.summary.classifier_version).toBe('v2');
    expect(read.summary.version_seam).toEqual({
      from_version: 'v1',
      to_version: 'v2',
      changed_on: D2,
    });
    expect(countOf(read, 'unresolved')).toBe(1);
    expect(countOf(read, 'browser_with_human_evidence')).toBe(1);
  });

  it('gates the unresolved warning strictly above the threshold', async () => {
    expect(CLASSIFICATION_UNRESOLVED_SHARE_MAX).toBe(0.5);
    const ids = [
      await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'a' }),
      await view(`${D1}T11:00:00.000Z`, { userAgentHash: 'b' }),
      await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'c' }),
    ];
    await classify(ids[0]!, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(ids[1]!, 'identified_automation', 'v1', '2026-10-02T00:45:00.000Z');

    const half = await readClassificationSummary(t.db, { fromDay: D1, toDay: D1 }, 0);
    expect(half).toMatchObject({ unresolved: 1, classified: 2, unresolvedShareExceeded: false });

    await classify(ids[2]!, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');
    const over = await readClassificationSummary(t.db, { fromDay: D1, toDay: D1 }, 0);
    expect(over).toMatchObject({ unresolved: 2, classified: 3, unresolvedShareExceeded: true });
  });
});

describe('readClassificationSeries (AECI-1346)', () => {
  const D3 = '2026-10-03';

  it('omits an unclassified day rather than returning zeros for it', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    await view(`${D2}T10:00:00.000Z`); // a real row, never classified
    await classify(a, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');

    const read = await readClassificationSeries(t.db, { fromDay: D1, toDay: D2 });
    expect([...read.perDay.keys()]).toEqual([D1]);
    expect(read.perDay.get(D1)).toEqual({
      version: 'v1',
      views: {
        identified_automation: 0,
        suspected_automation: 0,
        browser_with_human_evidence: 0,
        unresolved: 1,
      },
    });
    expect(read.perDay.has(D2)).toBe(false);
    expect(read.versionSeam).toBeNull();
  });

  it('counts each day on its own latest version', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    await classify(a, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(a, 'identified_automation', 'v2', '2026-10-04T00:45:00.000Z');

    const read = await readClassificationSeries(t.db, { fromDay: D1, toDay: D1 });
    expect(read.perDay.get(D1)?.version).toBe('v2');
    expect(read.perDay.get(D1)?.views.identified_automation).toBe(1);
    expect(read.perDay.get(D1)?.views.unresolved).toBe(0);
  });

  it('flags the seam across the window with the same rule as the summary', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D2}T10:00:00.000Z`);
    const c = await view(`${D3}T10:00:00.000Z`);
    await classify(a, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(b, 'unresolved', 'v2', '2026-10-03T00:45:00.000Z');
    await classify(c, 'unresolved', 'v2', '2026-10-04T00:45:00.000Z');

    const series = await readClassificationSeries(t.db, { fromDay: D1, toDay: D3 });
    const summary = await readClassificationSummary(t.db, { fromDay: D1, toDay: D3 }, 0);
    expect(series.versionSeam).toEqual({ from_version: 'v1', to_version: 'v2', changed_on: D2 });
    expect(summary.summary.version_seam).toEqual(series.versionSeam);
  });

  it('keeps internal traffic and unknown classes out of the counts', async () => {
    const human = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'a' });
    const op = await view(`${D1}T11:00:00.000Z`, { isOperator: true, userAgentHash: 'op' });
    const future = await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'f' });
    await classify(human, 'browser_with_human_evidence', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(op, 'browser_with_human_evidence', 'v1', '2026-10-02T00:45:00.000Z');
    await classify(future, 'a_class_from_the_future', 'v1', '2026-10-02T00:45:00.000Z');

    const read = await readClassificationSeries(t.db, { fromDay: D1, toDay: D1 });
    expect(read.perDay.get(D1)?.views).toEqual({
      identified_automation: 0,
      suspected_automation: 0,
      browser_with_human_evidence: 1,
      unresolved: 0,
    });
  });
});

// AECI-1463: the series counts all views from the index and subtracts the
// internal ones. This is the single grouped query it replaced, kept here as the
// reference the new read must match row for row.
async function seriesBeforeAeci1463(days: Map<string, string>) {
  const pairs = [...days.entries()].map(([day, version]) =>
    and(
      eq(pageViewClassifications.viewDay, day),
      eq(pageViewClassifications.classifierVersion, version),
    ),
  );
  const internal = sql<number>`case when ${NOT_INTERNAL} then 0 else 1 end`;
  const rows = await t.db
    .select({
      day: pageViewClassifications.viewDay,
      internal,
      class: pageViewClassifications.class,
      views: sql<number>`count(*)`,
    })
    .from(pageViewClassifications)
    .innerJoin(pageViews, eq(pageViews.id, pageViewClassifications.pageViewId))
    .where(or(...pairs))
    // By position: Postgres matches a GROUP BY expression to the select list by its text,
    // and the bound parameters inside `internal` get new numbers in each place.
    .groupBy(sql`1`, sql`2`, sql`3`);
  const out = new Map<string, Record<string, number>>();
  for (const [day] of days) {
    out.set(day, Object.fromEntries(TRAFFIC_CLASSES.map((c) => [c, 0])));
  }
  for (const r of rows) {
    if (Number(r.internal) === 1) continue;
    const day = out.get(r.day);
    if (!day || !(r.class in day)) continue;
    day[r.class] = (day[r.class] ?? 0) + Number(r.views);
  }
  return out;
}

describe('readClassificationSeries cost split (AECI-1463)', () => {
  it('matches the single grouped query it replaced on mixed traffic', async () => {
    // Every way a row can be internal, and the near misses beside each one.
    const shapes: Partial<typeof pageViews.$inferInsert>[] = [
      { userAgentHash: 'human', cfAsn: 1 },
      { userAgentHash: 'human', cfAsn: 1, isOperator: false },
      { userAgentHash: 'op', cfAsn: 9, isOperator: true },
      { userAgentHash: 'op', cfAsn: 9 }, // the lapse: same pair, no flag
      { userAgentHash: 'op', cfAsn: 10 }, // the operator's browser on another network
      { userAgentHash: 'other', cfAsn: 9 }, // another browser on the operator's network
      { userAgentHash: null, cfAsn: 9 },
      { userAgentHash: 'op', cfAsn: null },
      { path: '/admin/reviews' },
      { path: '/ADMIN' }, // LIKE ignores case, so this is internal too
      { path: '/account' },
      { path: '/administrators' }, // not an untracked route
    ];
    const classes = [...TRAFFIC_CLASSES, 'a_class_from_the_future'];
    const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'];
    let n = 0;
    for (const [d, day] of days.entries()) {
      for (const shape of shapes) {
        for (let k = 0; k < 3; k++) {
          const id = await view(`${day}T${String(10 + k).padStart(2, '0')}:00:00.000Z`, {
            userAgentHash: 'ua',
            cfAsn: 7713,
            ...shape,
          });
          const cls = classes[n++ % classes.length]!;
          await classify(id, cls, 'v1', '2026-10-05T00:45:00.000Z');
          // A newer version re-judges the last two days only.
          if (d >= 2)
            await classify(id, classes[n % classes.length]!, 'v2', '2026-10-06T00:45:00.000Z');
        }
      }
    }

    const read = await readClassificationSeries(t.db, { fromDay: days[0]!, toDay: days[3]! });
    const versions = new Map([...read.perDay.entries()].map(([day, v]) => [day, v.version]));
    expect([...versions.values()]).toEqual(['v1', 'v1', 'v2', 'v2']);
    const expected = await seriesBeforeAeci1463(versions);
    for (const day of days) expect(read.perDay.get(day)?.views).toEqual(expected.get(day));
  });

  it('keeps a view whose only operator anchor on the pair is more than 30 days away', async () => {
    // The pair is a candidate, so the retro-join runs. It finds no anchor in the
    // window, so the view is a visitor's and is counted.
    await view('2026-08-01T10:00:00.000Z', { userAgentHash: 'op', cfAsn: 9, isOperator: true });
    const near = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'op', cfAsn: 9 });
    await classify(near, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z');

    const read = await readClassificationSeries(t.db, { fromDay: D1, toDay: D1 });
    expect(read.perDay.get(D1)?.views.unresolved).toBe(1);

    // An anchor inside the window turns the same view internal.
    await view('2026-09-20T10:00:00.000Z', { userAgentHash: 'op', cfAsn: 9, isOperator: true });
    const again = await readClassificationSeries(t.db, { fromDay: D1, toDay: D1 });
    expect(again.perDay.get(D1)?.views.unresolved).toBe(0);
  });
});

describe('classDeltaBlocker (AECI-1346)', () => {
  it('compares only two classified days on one version with no non-comparable method row', () => {
    expect(classDeltaBlocker('v1', 'v1', false)).toBeNull();
    expect(classDeltaBlocker(null, 'v1', false)).toBe('day_unclassified');
    expect(classDeltaBlocker('v1', null, false)).toBe('prior_unclassified');
    expect(classDeltaBlocker('v2', 'v1', false)).toBe('classifier');
    expect(classDeltaBlocker('v1', 'v1', true)).toBe('method');
    // The classifier reason wins: the class counts are defined by it.
    expect(classDeltaBlocker('v2', 'v1', true)).toBe('classifier');
  });
});

describe('readRowClassifications', () => {
  it('returns the latest classification per row and nothing for an unclassified row', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D1}T11:00:00.000Z`);
    await classify(a, 'unresolved', 'v1', '2026-10-02T00:45:00.000Z', ['no_corroboration']);
    await classify(a, 'suspected_automation', 'v2', '2026-10-09T00:45:00.000Z', [
      'asn_datacenter',
      'verdict_non_browser',
      'evidence_no_tls',
    ]);
    await t.run(
      `UPDATE page_view_classifications SET evidence_from = ?, evidence_to = ? WHERE classifier_version = 'v2'`,
      '2026-09-17T00:00:00.000Z',
      '2026-10-02T00:30:00.000Z',
    );

    const map = await readRowClassifications(t.db, [a, b]);
    expect(map.has(b)).toBe(false);
    expect(map.get(a)).toEqual({
      class: 'suspected_automation',
      reason_codes: ['asn_datacenter', 'verdict_non_browser', 'evidence_no_tls'],
      classifier_version: 'v2',
      evaluated_at: '2026-10-09T00:45:00.000Z',
      evidence_window: {
        from: '2026-09-17T00:00:00.000Z',
        to: '2026-10-02T00:30:00.000Z',
        timezone: 'UTC',
        days: 16,
      },
      evidence_complete: false,
    });
  });

  it('reads nothing for an empty page', async () => {
    expect((await readRowClassifications(t.db, [])).size).toBe(0);
  });
});

describe('readWindowVersionSeam (AECI-1461)', () => {
  it('is null for one version and names the change across two', async () => {
    const a = await view('2026-08-10T01:00:00.000Z');
    const b = await view('2026-08-11T01:00:00.000Z');
    await classify(a, 'unresolved', 'v1', '2026-08-11T05:00:00.000Z');
    expect(await readWindowVersionSeam(t.db, '2026-08-10', '2026-08-11')).toBeNull();
    await classify(b, 'unresolved', 'v2', '2026-08-12T05:00:00.000Z');
    expect(await readWindowVersionSeam(t.db, '2026-08-10', '2026-08-11')).toEqual({
      from_version: 'v1',
      to_version: 'v2',
      changed_on: '2026-08-11',
    });
    expect(await readWindowVersionSeam(t.db, '2026-08-10', '2026-08-10')).toBeNull();
  });
});

describe('readTopUnresolvedClients (AECI-1579)', () => {
  const AT = '2026-10-02T00:45:00.000Z';

  it('pins the list size and the alert line', () => {
    expect(TOP_UNRESOLVED_CLIENTS_LIMIT).toBe(10);
    expect(UNRESOLVED_CLIENT_ALERT_SHARE).toBe(0.05);
  });

  it('returns nothing for a day the classifier never reached', async () => {
    await view(`${D1}T10:00:00.000Z`);
    expect(await readTopUnresolvedClients(t.db, D1)).toEqual([]);
  });

  it('groups by hash and network, with the holder, distinct URLs and merged codes', async () => {
    const a = await view(`${D1}T10:00:00.000Z`, {
      path: '/products/:slug',
      concretePath: '/products/revit',
      userAgentHash: 'hash-a',
      cfAsn: 14618,
      cfAsOrganization: 'AMAZON-AES',
    });
    const b = await view(`${D1}T10:01:00.000Z`, {
      path: '/products/:slug',
      concretePath: '/products/procore',
      userAgentHash: 'hash-a',
      cfAsn: 14618,
    });
    const c = await view(`${D1}T10:02:00.000Z`, {
      path: '/products/:slug',
      concretePath: '/products/procore',
      userAgentHash: 'hash-a',
      cfAsn: 14618,
    });
    const otherNetwork = await view(`${D1}T10:03:00.000Z`, {
      userAgentHash: 'hash-a',
      cfAsn: 7713,
    });
    await classify(a, 'unresolved', 'v1', AT, ['single_signal_network', 'asn_datacenter']);
    await classify(b, 'unresolved', 'v1', AT, ['single_signal_network', 'asn_datacenter']);
    await classify(c, 'unresolved', 'v1', AT, ['evidence_no_tls', 'asn_datacenter']);
    await classify(otherNetwork, 'unresolved', 'v1', AT);

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients).toHaveLength(2);
    expect(clients[0]).toEqual({
      userAgentHash: 'hash-a',
      cfAsn: 14618,
      asOrganization: 'AMAZON-AES',
      views: 3,
      // Three views, two URLs, and one route pattern.
      distinctUrls: 2,
      reasonCodes: ['asn_datacenter', 'evidence_no_tls', 'single_signal_network'],
    });
    expect(clients[1]).toMatchObject({ cfAsn: 7713, views: 1 });
  });

  it('reads the latest version only, chosen by evaluation time', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D1}T11:00:00.000Z`);
    await classify(a, 'unresolved', 'z-old', AT);
    await classify(b, 'unresolved', 'z-old', AT);
    await classify(a, 'unresolved', 'a-new', '2026-10-05T00:45:00.000Z');
    await classify(b, 'suspected_automation', 'a-new', '2026-10-05T00:45:00.000Z');

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients.map((c) => c.views)).toEqual([1]);
  });

  it('keeps an is_bot row, because the ASN rule alone leaves it unresolved', async () => {
    const id = await view(`${D1}T10:00:00.000Z`, {
      isBot: true,
      botName: 'Datacenter (AWS)',
      userAgentHash: '7484a43e',
      cfAsn: 14618,
    });
    await classify(id, 'unresolved', 'v1', AT, ['asn_datacenter', 'single_signal_network']);

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients.map((c) => c.userAgentHash)).toEqual(['7484a43e']);
  });

  it('excludes the other classes and other days', async () => {
    const identified = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'a' });
    const suspected = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'b' });
    const human = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'c' });
    const otherDay = await view(`${D2}T10:00:00.000Z`, { userAgentHash: 'd' });
    await classify(identified, 'identified_automation', 'v1', AT);
    await classify(suspected, 'suspected_automation', 'v1', AT);
    await classify(human, 'browser_with_human_evidence', 'v1', AT);
    await classify(otherDay, 'unresolved', 'v1', AT);

    expect(await readTopUnresolvedClients(t.db, D1)).toEqual([]);
  });

  it('excludes all three halves of internal traffic', async () => {
    const adminPath = await view(`${D1}T10:00:00.000Z`, {
      path: '/admin/users',
      userAgentHash: 'path',
    });
    const session = await view(`${D1}T10:00:00.000Z`, { isOperator: true, userAgentHash: 'op' });
    // No flag of its own: the same pair as the operator's session makes it internal.
    const leak = await view(`${D1}T11:00:00.000Z`, { userAgentHash: 'op' });
    const external = await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'external' });
    for (const id of [adminPath, session, leak, external])
      await classify(id, 'unresolved', 'v1', AT);

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients.map((c) => c.userAgentHash)).toEqual(['external']);
  });

  it('never groups privacy rows into one client, and lists a NULL ASN', async () => {
    const privacy = { userAgentHash: null, cfAsn: null, privacySignal: true };
    const privacyA = await view(`${D1}T10:00:00.000Z`, privacy);
    const privacyB = await view(`${D1}T11:00:00.000Z`, privacy);
    const noNetwork = await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'h', cfAsn: null });
    for (const id of [privacyA, privacyB, noNetwork]) await classify(id, 'unresolved', 'v1', AT);

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ userAgentHash: 'h', cfAsn: null, views: 1 });
  });

  it('lists a client with no user agent per network, once it has a network', async () => {
    const blank = { userAgentHash: null, privacySignal: false };
    const a = await view(`${D1}T10:00:00.000Z`, { ...blank, cfAsn: 14618 });
    const b = await view(`${D1}T10:01:00.000Z`, { ...blank, cfAsn: 14618 });
    const otherNetwork = await view(`${D1}T10:02:00.000Z`, { ...blank, cfAsn: 7713 });
    const noNetwork = await view(`${D1}T10:03:00.000Z`, { ...blank, cfAsn: null });
    // Written before AECI-1386 added the column, so the signal is NULL, not false.
    const legacy = await view(`${D1}T10:04:00.000Z`, { userAgentHash: null, cfAsn: 7713 });
    // A privacy row that kept its ASN is still never grouped.
    const privacy = await view(`${D1}T10:05:00.000Z`, {
      userAgentHash: null,
      cfAsn: 14618,
      privacySignal: true,
    });
    for (const id of [a, b, otherNetwork, noNetwork, legacy, privacy]) {
      await classify(id, 'unresolved', 'v1', AT);
    }

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients.map((c) => [c.userAgentHash, c.cfAsn, c.views])).toEqual([
      [null, 7713, 2],
      [null, 14618, 2],
    ]);
  });

  it('caps the list and breaks a tie on the hash, largest client first', async () => {
    const big = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'zz-big' });
    const big2 = await view(`${D1}T10:01:00.000Z`, { userAgentHash: 'zz-big' });
    await classify(big, 'unresolved', 'v1', AT);
    await classify(big2, 'unresolved', 'v1', AT);
    for (let i = 0; i < TOP_UNRESOLVED_CLIENTS_LIMIT; i++) {
      const id = await view(`${D1}T11:00:00.000Z`, { userAgentHash: `h${i}` });
      await classify(id, 'unresolved', 'v1', AT);
    }

    const clients = await readTopUnresolvedClients(t.db, D1);
    expect(clients).toHaveLength(TOP_UNRESOLVED_CLIENTS_LIMIT);
    expect(clients.slice(0, 3).map((c) => c.userAgentHash)).toEqual(['zz-big', 'h0', 'h1']);
  });

  // AECI-2624: the test of an unreadable stored `reason_codes` is gone. The column is
  // `jsonb`, so Postgres refuses malformed text at write time and the state cannot exist.
});

describe('readTopUnresolvedIdentities (AECI-1644)', () => {
  const AT = '2026-10-02T00:45:00.000Z';

  it('pins the list size', () => {
    expect(TOP_UNRESOLVED_IDENTITIES_LIMIT).toBe(5);
  });

  it('returns nothing for a day the classifier never reached', async () => {
    await view(`${D1}T10:00:00.000Z`);
    expect(await readTopUnresolvedIdentities(t.db, D1)).toEqual([]);
  });

  it('sums one hash across networks and counts the distinct networks', async () => {
    const ids = [
      await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'spread', cfAsn: 7713 }),
      await view(`${D1}T10:01:00.000Z`, { userAgentHash: 'spread', cfAsn: 7713 }),
      await view(`${D1}T10:02:00.000Z`, { userAgentHash: 'spread', cfAsn: 14618 }),
      await view(`${D1}T10:03:00.000Z`, { userAgentHash: 'spread', cfAsn: 3320 }),
      // No network: adds a view, adds no network.
      await view(`${D1}T10:04:00.000Z`, { userAgentHash: 'spread', cfAsn: null }),
    ];
    for (const id of ids) await classify(id, 'unresolved', 'v1', AT);

    expect(await readTopUnresolvedIdentities(t.db, D1)).toEqual([
      { userAgentHash: 'spread', views: 5, networks: 3 },
    ]);
  });

  it('counts no network for an identity seen only with a NULL ASN', async () => {
    const id = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'h', cfAsn: null });
    await classify(id, 'unresolved', 'v1', AT);
    expect(await readTopUnresolvedIdentities(t.db, D1)).toEqual([
      { userAgentHash: 'h', views: 1, networks: 0 },
    ]);
  });

  it('never joins a row with no user agent, nor a privacy row', async () => {
    const blankA = await view(`${D1}T10:00:00.000Z`, { userAgentHash: null, cfAsn: 7713 });
    const blankB = await view(`${D1}T10:01:00.000Z`, { userAgentHash: null, cfAsn: 14618 });
    const privacy = { userAgentHash: null, cfAsn: null, privacySignal: true };
    const privacyA = await view(`${D1}T10:02:00.000Z`, privacy);
    const privacyB = await view(`${D1}T10:03:00.000Z`, privacy);
    const real = await view(`${D1}T10:04:00.000Z`, { userAgentHash: 'real' });
    for (const id of [blankA, blankB, privacyA, privacyB, real]) {
      await classify(id, 'unresolved', 'v1', AT);
    }

    expect(await readTopUnresolvedIdentities(t.db, D1)).toEqual([
      { userAgentHash: 'real', views: 1, networks: 1 },
    ]);
  });

  it('excludes internal traffic, the other classes and other days', async () => {
    const session = await view(`${D1}T10:00:00.000Z`, { isOperator: true, userAgentHash: 'op' });
    const leak = await view(`${D1}T11:00:00.000Z`, { userAgentHash: 'op' });
    const adminPath = await view(`${D1}T10:00:00.000Z`, {
      path: '/admin/users',
      userAgentHash: 'path',
    });
    const suspected = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'sus' });
    const human = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'hum' });
    const otherDay = await view(`${D2}T10:00:00.000Z`, { userAgentHash: 'later' });
    const external = await view(`${D1}T12:00:00.000Z`, { userAgentHash: 'external' });
    for (const id of [session, leak, adminPath, otherDay, external]) {
      await classify(id, 'unresolved', 'v1', AT);
    }
    await classify(suspected, 'suspected_automation', 'v1', AT);
    await classify(human, 'browser_with_human_evidence', 'v1', AT);

    const identities = await readTopUnresolvedIdentities(t.db, D1);
    expect(identities.map((i) => i.userAgentHash)).toEqual(['external']);
  });

  it('reads the latest version only, chosen by evaluation time', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const b = await view(`${D1}T11:00:00.000Z`);
    await classify(a, 'unresolved', 'z-old', AT);
    await classify(b, 'unresolved', 'z-old', AT);
    await classify(a, 'unresolved', 'a-new', '2026-10-05T00:45:00.000Z');
    await classify(b, 'suspected_automation', 'a-new', '2026-10-05T00:45:00.000Z');

    const identities = await readTopUnresolvedIdentities(t.db, D1);
    expect(identities.map((i) => i.views)).toEqual([1]);
  });

  it('caps the list and breaks a tie on the hash, largest identity first', async () => {
    const big = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'zz-big', cfAsn: 1 });
    const big2 = await view(`${D1}T10:01:00.000Z`, { userAgentHash: 'zz-big', cfAsn: 2 });
    await classify(big, 'unresolved', 'v1', AT);
    await classify(big2, 'unresolved', 'v1', AT);
    for (let i = TOP_UNRESOLVED_IDENTITIES_LIMIT; i >= 0; i--) {
      const id = await view(`${D1}T11:00:00.000Z`, { userAgentHash: `h${i}` });
      await classify(id, 'unresolved', 'v1', AT);
    }

    const identities = await readTopUnresolvedIdentities(t.db, D1);
    expect(identities).toHaveLength(TOP_UNRESOLVED_IDENTITIES_LIMIT);
    expect(identities.map((i) => i.userAgentHash)).toEqual(['zz-big', 'h0', 'h1', 'h2', 'h3']);
    expect(identities[0]).toEqual({ userAgentHash: 'zz-big', views: 2, networks: 2 });
  });
});

describe('readTopUnresolvedNetworkGroups (AECI-1647)', () => {
  const AT = '2026-10-02T00:45:00.000Z';

  /** `n` unresolved views of one identity on one network. */
  async function views(hash: string | null, cfAsn: number | null, n: number, extra = {}) {
    for (let i = 0; i < n; i++) {
      const id = await view(`${D1}T10:${String(i).padStart(2, '0')}:00.000Z`, {
        userAgentHash: hash,
        cfAsn,
        cfAsOrganization: cfAsn === null ? null : `NET-${cfAsn}`,
        ...extra,
      });
      await classify(id, 'unresolved', 'v1', AT);
    }
  }

  it('pins the list size and the group minimum', () => {
    expect(TOP_UNRESOLVED_NETWORK_GROUPS_LIMIT).toBe(3);
    expect(NETWORK_GROUP_MIN_IDENTITIES).toBe(3);
  });

  it('returns nothing for a day the classifier never reached', async () => {
    await view(`${D1}T10:00:00.000Z`);
    expect(await readTopUnresolvedNetworkGroups(t.db, D1)).toEqual([]);
  });

  it('groups identities by their main network and adds up every network they used', async () => {
    await views('a', 214483, 3);
    await views('a', 28573, 1);
    await views('a', null, 1);
    await views('b', 214483, 2);
    await views('b', 18881, 1);
    await views('c', 214483, 2);

    expect(await readTopUnresolvedNetworkGroups(t.db, D1)).toEqual([
      {
        cfAsn: 214483,
        asOrganization: 'NET-214483',
        identities: 3,
        views: 10,
        mainNetworkViews: 7,
      },
    ]);
  });

  it('needs three identities: two sharing a main network are not a group', async () => {
    await views('a', 214483, 5);
    await views('b', 214483, 1);
    expect(await readTopUnresolvedNetworkGroups(t.db, D1)).toEqual([]);
  });

  it('excludes internal traffic, the other classes, other days and rows with no user agent', async () => {
    await views('a', 214483, 1);
    await views('b', 214483, 1);
    // Each of these would make the third member if it counted.
    await views(null, 214483, 1);
    await views('op', 214483, 1, { isOperator: true });
    await views('path', 214483, 1, { path: '/admin/users' });
    const suspected = await view(`${D1}T10:00:00.000Z`, { userAgentHash: 'sus', cfAsn: 214483 });
    await classify(suspected, 'suspected_automation', 'v1', AT);
    const later = await view(`${D2}T10:00:00.000Z`, { userAgentHash: 'later', cfAsn: 214483 });
    await classify(later, 'unresolved', 'v1', AT);

    expect(await readTopUnresolvedNetworkGroups(t.db, D1)).toEqual([]);
    await views('c', 214483, 1);
    const groups = await readTopUnresolvedNetworkGroups(t.db, D1);
    expect(groups.map((g) => [g.cfAsn, g.identities, g.views])).toEqual([[214483, 3, 3]]);
  });
});

describe('groupByMainNetwork (AECI-1647)', () => {
  const row = (
    userAgentHash: string | null,
    cfAsn: number | null,
    views: number,
  ): IdentityNetworkCount => ({
    userAgentHash,
    cfAsn,
    asOrganization: cfAsn === null ? null : `NET-${cfAsn}`,
    views,
  });

  it('reproduces 2026-10-24: eight identities and a stray on AS214483 make one group', () => {
    // Each crawler identity: about 220 views on RapidSeedbox and a residential tail.
    const crawler = [316, 311, 304, 301, 291, 285, 281, 266];
    const rows = crawler.flatMap((total, i) => {
      const main = 202 + i * 5;
      const tail = Array.from({ length: total - main }, (_, j) => row(`id${i}`, 1000 + j, 1));
      return [row(`id${i}`, 214483, main), ...tail];
    });
    rows.push(row('stray', 214483, 1));
    // An ordinary identity on a home network groups with nobody.
    rows.push(row('person', 7922, 4));

    const groups = groupByMainNetwork(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ cfAsn: 214483, identities: 9, views: 2356 });
    expect(groups[0]!.views / 8461).toBeGreaterThan(UNRESOLVED_CLIENT_ALERT_SHARE);
  });

  it('breaks a tie for the main network on the lower network number', () => {
    const rows = ['a', 'b', 'c'].flatMap((h) => [row(h, 900, 2), row(h, 100, 2)]);
    expect(groupByMainNetwork(rows).map((g) => [g.cfAsn, g.mainNetworkViews])).toEqual([[100, 6]]);
  });

  it('gives an identity seen only with no network no main network', () => {
    const rows = [row('a', 1, 1), row('b', 1, 1), row('c', null, 9)];
    expect(groupByMainNetwork(rows)).toEqual([]);
  });

  it('never lets a NULL network be the main one when the identity has a real one', () => {
    const rows = ['a', 'b', 'c'].flatMap((h) => [row(h, null, 9), row(h, 42, 1)]);
    expect(groupByMainNetwork(rows)).toEqual([
      { cfAsn: 42, asOrganization: 'NET-42', identities: 3, views: 30, mainNetworkViews: 3 },
    ]);
  });

  it('caps the list, largest group first, ties on the lower network number', () => {
    const rows: IdentityNetworkCount[] = [];
    for (const asn of [50, 40, 30, 20, 10]) {
      for (const h of ['x', 'y', 'z']) rows.push(row(`${asn}-${h}`, asn, asn === 10 ? 5 : 1));
    }
    const groups = groupByMainNetwork(rows);
    expect(groups).toHaveLength(TOP_UNRESOLVED_NETWORK_GROUPS_LIMIT);
    expect(groups.map((g) => g.cfAsn)).toEqual([10, 20, 30]);
  });
});

describe('automationClassFilterForWindow (AECI-940)', () => {
  const D3 = '2026-10-03';

  /** The ids of the window's views that pass `predicate`, ascending. */
  async function kept(predicate: SQL | undefined, from: string, to: string): Promise<number[]> {
    const rows = await t.db
      .select({ id: pageViews.id })
      .from(pageViews)
      .where(
        and(
          sql`${pageViews.createdAt} >= ${`${from}T00:00:00.000Z`}`,
          sql`${pageViews.createdAt} < ${`${to}T23:59:59.999Z`}`,
          predicate,
        ),
      )
      .orderBy(pageViews.id);
    return rows.map((r) => r.id);
  }

  it("drops automation on each view's own day's latest version, and keeps everything else", async () => {
    // D1 on tc-a only.
    const d1Bot = await view(`${D1}T10:00:00.000Z`);
    const d1Unresolved = await view(`${D1}T11:00:00.000Z`);
    const d1Unclassified = await view(`${D1}T12:00:00.000Z`);
    await classify(d1Bot, 'identified_automation', 'tc-a', '2026-10-02T00:45:00.000Z');
    await classify(d1Unresolved, 'unresolved', 'tc-a', '2026-10-02T00:45:00.000Z');
    // D2 on tc-a, then re-classified on tc-b. tc-b is the day's latest.
    const d2WasBot = await view(`${D2}T10:00:00.000Z`);
    const d2NowBot = await view(`${D2}T11:00:00.000Z`);
    const d2Suspected = await view(`${D2}T12:00:00.000Z`);
    await classify(d2WasBot, 'identified_automation', 'tc-a', '2026-10-03T00:45:00.000Z');
    await classify(d2WasBot, 'unresolved', 'tc-b', '2026-10-05T00:00:00.000Z');
    await classify(d2NowBot, 'unresolved', 'tc-a', '2026-10-03T00:45:00.000Z');
    await classify(d2NowBot, 'identified_automation', 'tc-b', '2026-10-05T00:00:00.000Z');
    await classify(d2Suspected, 'suspected_automation', 'tc-b', '2026-10-05T00:00:00.000Z');
    // D3 has no classification at all: every view counts.
    const d3Any = await view(`${D3}T10:00:00.000Z`);

    const f = await automationClassFilterForWindow(t.db, D1, D3);

    expect(await kept(f.predicate, D1, D3)).toEqual([
      d1Unresolved,
      d1Unclassified,
      d2WasBot,
      d3Any,
    ]);
    expect(Object.fromEntries(f.versions)).toEqual({ [D1]: 'tc-a', [D2]: 'tc-b' });
    expect(f.unclassifiedDays).toEqual([D3]);
    expect(f.latestVersion).toBe('tc-b');
    expect(f.versionSeam).toEqual({ from_version: 'tc-a', to_version: 'tc-b', changed_on: D2 });
  });

  it('returns no predicate, and every day unclassified, when nothing in the window is classified', async () => {
    const a = await view(`${D1}T10:00:00.000Z`);
    const f = await automationClassFilterForWindow(t.db, D1, D2);
    expect(f.predicate).toBeUndefined();
    expect(f).toMatchObject({ unclassifiedDays: [D1, D2], latestVersion: null, versionSeam: null });
    expect(await kept(f.predicate, D1, D2)).toEqual([a]);
  });

  it('binds three parameters whatever the window length', async () => {
    for (let day = 1; day <= 28; day += 1) {
      const d = `2026-10-${String(day).padStart(2, '0')}`;
      await classify(await view(`${d}T10:00:00.000Z`), 'unresolved', 'tc-a', `${d}T23:00:00.000Z`);
    }
    const short = await automationClassFilterForWindow(t.db, D1, D1);
    const long = await automationClassFilterForWindow(t.db, '2026-10-01', '2026-10-28');
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(short.predicate!).params).toHaveLength(3);
    expect(dialect.sqlToQuery(long.predicate!).params).toHaveLength(3);
    expect(dialect.sqlToQuery(long.predicate!).sql).not.toMatch(/union/i);
  });

  it('seeks the (page_view_id, classifier_version) index on both columns, the one-day point read', async () => {
    const AT0 = '2026-10-02T00:45:00.000Z';
    await classify(
      await view(`${D1}T10:00:00.000Z`),
      'unresolved',
      'tc-a',
      '2026-10-02T00:45:00.000Z',
    );
    const f = await automationClassFilterForWindow(t.db, D1, D2);
    const q = t.db
      .select({ n: sql<number>`count(*)` })
      .from(pageViews)
      .where(
        and(
          sql`${pageViews.productId} = ${'p'}`,
          sql`${pageViews.createdAt} >= ${'a'}`,
          sql`${pageViews.createdAt} < ${'b'}`,
          f.predicate,
        ),
      )
      .toSQL();
    // Planner statistics for a table of some size, as production has: other days, other
    // versions. Sequential scans go off, because a table this small still costs less to
    // scan than to seek. The plan then shows which index the predicate can seek.
    for (let i = 0; i < 300; i++) {
      const day = `2026-09-${String(1 + (i % 28)).padStart(2, '0')}`;
      await classify(await view(`${day}T10:00:00.000Z`), 'unresolved', `v${i % 5}`, AT0);
    }
    await t.exec('ANALYZE page_view_classifications; ANALYZE page_views');
    const plan = await t.transaction(async () => {
      await t.exec('SET LOCAL enable_seqscan = off');
      const rows = await t.all<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.sql}`, ...q.params);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(
      /Index (Only )?Scan using page_view_classifications_view_version_idx on page_view_classifications pvc/,
    );
    expect(plan).toMatch(
      /Index Cond: \(\(page_view_id = [^)]+\) AND \(classifier_version = [^)]+\)\)/,
    );
    // No per-row walk of the version map (the `json_each` join the plan proposed).
    expect(plan).not.toMatch(/Function Scan/);
    expect(plan).not.toContain('page_view_classifications_day_idx');
  });

  it('the one-day wrapper keeps exactly the rows the AECI-1460 predicate kept', async () => {
    // Two versions on the day, every class on each, and unclassified views.
    const classes = [...TRAFFIC_CLASSES];
    for (const [i, a] of classes.entries()) {
      for (const b of classes) {
        const id = await view(`${D1}T${String(10 + i).padStart(2, '0')}:00:00.000Z`);
        await classify(id, a, 'tc-a', '2026-10-02T00:45:00.000Z');
        await classify(id, b, 'tc-b', '2026-10-04T00:00:00.000Z');
      }
    }
    for (let i = 0; i < 3; i += 1) await view(`${D1}T20:00:00.000Z`);
    // A view of another day, which no caller passes.
    await view(`${D2}T10:00:00.000Z`);

    const wrapper = await automationClassFilterForDay(t.db, D1);
    expect(wrapper).toMatchObject({ version: 'tc-b', unclassified: false });
    // The AECI-1460 predicate as it was written, with the day's version bound.
    const old = sql`not exists (
      select 1 from ${pageViewClassifications} as pvc
       where pvc.page_view_id = ${pageViews.id}
         and pvc.classifier_version = ${'tc-b'}
         and pvc.class in (${'identified_automation'}, ${'suspected_automation'})
    )`;
    const viaWrapper = await kept(wrapper.predicate, D1, D1);
    expect(viaWrapper).toEqual(await kept(old, D1, D1));
    // 4 x 4 classified views, of which the tc-b automation half drops, plus 3 unclassified.
    expect(viaWrapper).toHaveLength(8 + 3);

    const empty = await automationClassFilterForDay(t.db, D2);
    expect(empty).toEqual({ predicate: undefined, version: null, unclassified: true });
  });
});

describe('daysInWindow (AECI-940)', () => {
  it('lists every day of a window, across a month and a leap day', () => {
    expect(daysInWindow('2028-02-27', '2028-03-01')).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
    expect(daysInWindow('2026-10-01', '2026-10-01')).toEqual(['2026-10-01']);
  });

  it('terminates at the calendar edges, where stepping a label used to loop forever', () => {
    // `9999-12-31` plus one day is `+010000-01`, which sorts before it.
    expect(daysInWindow('9999-12-31', '9999-12-31')).toEqual(['9999-12-31']);
    expect(daysInWindow('9999-12-30', '9999-12-31')).toEqual(['9999-12-30', '9999-12-31']);
    expect(daysInWindow('0000-01-01', '0000-01-02')).toEqual(['0000-01-01', '0000-01-02']);
  });

  it('returns nothing for an inverted window', () => {
    expect(daysInWindow('2026-10-02', '2026-10-01')).toEqual([]);
    expect(daysInWindow('9999-12-31', '0000-01-01')).toEqual([]);
  });

  it('enumerates the longest real window, and throws one day past it', () => {
    const from = '2025-01-01';
    const last = new Date(
      Date.parse(`${from}T00:00:00.000Z`) + (CLASSIFICATION_WINDOW_MAX_DAYS - 1) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    const over = new Date(Date.parse(`${last}T00:00:00.000Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(CLASSIFICATION_WINDOW_MAX_DAYS).toBe(800);
    expect(daysInWindow(from, last)).toHaveLength(CLASSIFICATION_WINDOW_MAX_DAYS);
    expect(() => daysInWindow(from, over)).toThrow(/the maximum is 800/);
    expect(() => daysInWindow('0000-01-01', '9999-12-31')).toThrow(/the maximum is 800/);
  });

  it('throws on a label it cannot parse, rather than returning an empty window', () => {
    expect(() => daysInWindow('2026-13-45', '2026-10-01')).toThrow(/not a UTC day/);
    expect(() => daysInWindow('2026-10-01', 'yesterday')).toThrow(/not a UTC day/);
  });

  it('latestVersionPerDay answers for 9999-12-31, and throws before reading on a window past the bound', async () => {
    const read = await latestVersionPerDay(t.db, '9999-12-31', '9999-12-31');
    expect(read.perDay.size).toBe(0);
    await expect(latestVersionPerDay(t.db, '0000-01-01', '9999-12-31')).rejects.toThrow(
      /the maximum is 800/,
    );
  });
});
