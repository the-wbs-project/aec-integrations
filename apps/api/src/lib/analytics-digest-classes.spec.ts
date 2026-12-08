/**
 * The 05:00 digest's class inputs (AECI-1346) and its Unresolved-client alert
 * (AECI-1579, AECI-1644, AECI-1647).
 *
 * Since AECI-2364 the email prints no class breakdown and no Unresolved lists.
 * The alert survives as a "Needs you" line plus the subject suffix, until
 * AECI-2365 moves it to PostHog. These cases pin the alert, the `job_runs`
 * projections and the collector's class read.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  buildAnalyticsDigest,
  collectAnalyticsMetrics,
  digestMethodSeams,
  readDigestUnresolvedClients,
  readDigestUnresolvedIdentities,
  unresolvedClientsDetail,
  unresolvedIdentitiesDetail,
  unresolvedNetworkGroupsDetail,
  unresolvedTopShares,
  UNRESOLVED_SHARE_NOT_CHECKED,
  readDigestUnresolvedNetworkGroups,
  windowsForDay,
  type AnalyticsMetrics,
  type DigestClassification,
} from './analytics-digest';
import type { Db } from '../db/client';
import {
  type TopUnresolvedClient,
  type TopUnresolvedIdentity,
  type TopUnresolvedNetworkGroup,
  UNRESOLVED_CLIENT_ALERT_SHARE,
} from './admin-classification';
import type { ArrivalCfCoverage } from './arrival-coverage';
import type { DigestSummary } from './digest-summary';
import { COLLECTION_METHOD_CHANGES } from './collection-method-changes';

/** The real production AECI-1460 §3d row (AECI-1465). */
const AECI_1460_ROW = COLLECTION_METHOD_CHANGES.find(
  (r) => r.issue === 'AECI-1460' && r.tier === 'production',
)!;

const HEALTHY: ArrivalCfCoverage = { arrivals: 900, arrivalsWithAsn: 900, coverage: 1 };

type Views = DigestClassification['day']['summary']['counts'][number];

function classification(opts: {
  version?: string | null;
  views?: [number, number, number, number];
  visitors?: [number, number, number, number];
  prior?: { version: string; views: [number, number, number, number] } | null;
  internal?: number;
  leak?: number;
  seam?: DigestClassification['versionSeam'];
}): DigestClassification {
  const version = opts.version === undefined ? 'tc-2026.10.2' : opts.version;
  const views = version === null ? [0, 0, 0, 0] : (opts.views ?? [9000, 880, 412, 1203]);
  const visitors = opts.visitors ?? [30, 12, 100, 300];
  const classes = [
    'identified_automation',
    'suspected_automation',
    'browser_with_human_evidence',
    'unresolved',
  ] as const;
  const counts: Views[] = classes.map((c, i) => ({
    class: c,
    views: views[i]!,
    visitors: version === null ? 0 : visitors[i]!,
    delta_day: null,
  }));
  const classified = views.reduce((a, b) => a + b, 0);
  const priorIn =
    opts.prior === undefined ? { version, views: [8000, 800, 400, 1200] } : opts.prior;
  const prior =
    priorIn && priorIn.version
      ? {
          version: priorIn.version,
          views: Object.fromEntries(classes.map((c, i) => [c, priorIn.views[i]!])) as Record<
            (typeof classes)[number],
            number
          >,
        }
      : null;
  return {
    day: {
      summary: {
        classifier_version: version,
        counts,
        internal_excluded: { views: opts.internal ?? 40, operator_leak_inferred: opts.leak ?? 3 },
        basis: 'requests',
        version_seam: null,
        method_seams: [],
      },
      unresolved: views[3]!,
      classified,
      unresolvedShareExceeded: classified > 0 && views[3]! / classified > 0.5,
    },
    prior,
    versionSeam: opts.seam ?? null,
  };
}

const base: AnalyticsMetrics = {
  pageViews: { day: 1700, prior: 1600 },
  botPageViews: { day: 9000, prior: 8000 },
  newUsers: { day: 2, prior: 1 },
  totalUsers: 140,
  pendingModeration: 0,
  topProducts: [{ name: 'Revit', slug: 'revit', views: 120 }],
  referrers: [{ source: 'Direct', views: 300 }],
  tablesUnclassified: false,
  botActivity: [{ name: 'Bingbot', crawls: 9000 }],
  operatorLeakViews: 3,
  arrivalCoverage: HEALTHY,
  priorArrivalCoverage: HEALTHY,
  classification: classification({}),
};

const opts = {
  env: 'production',
  dayLabel: '2026-09-20',
  generatedAt: new Date('2026-09-21T05:00:05.000Z'),
  unresolvedClients: [] as TopUnresolvedClient[] | null,
  unresolvedIdentities: [] as TopUnresolvedIdentity[] | null,
  unresolvedNetworkGroups: [] as TopUnresolvedNetworkGroup[] | null,
  summary: {
    dayLabel: '2026-09-20',
    counts: null,
    classes: null,
    queues: null,
  } as DigestSummary,
};

describe('digestMethodSeams: §3d collection-method changes (AECI-1346)', () => {
  it('finds a row only on its own tier, between the prior day and the reported day', () => {
    expect(digestMethodSeams('staging', '2026-10-21').map((r) => r.issue)).toEqual(['AECI-1297']);
    // The prior day of 10-22 is 10-21, so the staging row still spans the pair.
    expect(digestMethodSeams('staging', '2026-10-22').map((r) => r.issue)).toEqual(['AECI-1297']);
    // AECI-1460's staging row (10-23 04:02) spans the 10-23 and 10-24 pairs.
    expect(digestMethodSeams('staging', '2026-10-23').map((r) => r.issue)).toEqual(['AECI-1460']);
    expect(digestMethodSeams('staging', '2026-10-24').map((r) => r.issue)).toEqual(['AECI-1460']);
    expect(digestMethodSeams('staging', '2026-10-25')).toEqual([]);
    expect(digestMethodSeams('production', '2026-10-21')).toEqual([]);
    expect(digestMethodSeams('development', '2026-10-21')).toEqual([]);
  });

  it('still carries the production AECI-1460 row', () => {
    expect(AECI_1460_ROW).toBeDefined();
  });
});

describe('buildAnalyticsDigest: the Unresolved-client alert left the email (AECI-2390)', () => {
  const client = (extra: Partial<TopUnresolvedClient> = {}): TopUnresolvedClient => ({
    userAgentHash: '7484a43eaaaaaaaaaaaaaaaaaaaaaaaa',
    cfAsn: 14618,
    asOrganization: 'AMAZON-AES',
    views: 791,
    distinctUrls: 640,
    reasonCodes: ['asn_datacenter', 'single_signal_network'],
    ...extra,
  });
  const identity = (extra: Partial<TopUnresolvedIdentity> = {}): TopUnresolvedIdentity => ({
    userAgentHash: '069245a2bbbbbbbbbbbbbbbbbbbbbbbb',
    views: 895,
    networks: 389,
    ...extra,
  });
  const group = (extra: Partial<TopUnresolvedNetworkGroup> = {}): TopUnresolvedNetworkGroup => ({
    cfAsn: 214483,
    asOrganization: 'RapidSeedbox Ltd',
    identities: 9,
    views: 2356,
    mainNetworkViews: 1738,
    ...extra,
  });
  // 5000 classified, non-internal views.
  const day = { ...base, classification: classification({ views: [3000, 500, 300, 1200] }) };
  const empty = {
    ...opts,
    unresolvedClients: [],
    unresolvedIdentities: [],
    unresolvedNetworkGroups: [],
  };
  const above = {
    ...opts,
    unresolvedClients: [client()],
    unresolvedIdentities: [identity()],
    unresolvedNetworkGroups: [group()],
  };

  it('prints no alert line and no subject marker when every list is above the line', () => {
    const quiet = buildAnalyticsDigest(day, empty);
    const loud = buildAnalyticsDigest(day, above);
    expect(loud.subject).toBe(quiet.subject);
    expect(loud.text).toBe(quiet.text);
    expect(loud.html).toBe(quiet.html);
    expect(loud.subject).not.toContain('UNRESOLVED CLIENT');
  });

  it('names no client, hash or network anywhere in the email', () => {
    const { subject, text, html } = buildAnalyticsDigest(day, above);
    for (const s of ['7484a43e', '14618', '069245a2', '214483', 'RapidSeedbox', 'passed 5%']) {
      expect(subject).not.toContain(s);
      expect(text).not.toContain(s);
      expect(html).not.toContain(s);
    }
  });

  it('prints no "did not run" line when a list read failed or the day has no classes', () => {
    const failedLists = buildAnalyticsDigest(day, {
      ...opts,
      unresolvedClients: null,
      unresolvedIdentities: [],
      unresolvedNetworkGroups: null,
    });
    expect(failedLists.text).not.toContain('did not run');
    expect(failedLists.subject).toBe(buildAnalyticsDigest(day, empty).subject);
    for (const c of [null, classification({ version: null })]) {
      const { text } = buildAnalyticsDigest({ ...base, classification: c }, above);
      expect(text).not.toContain('did not run');
      expect(text).not.toContain('passed 5%');
    }
  });
});

describe('the Unresolved lists in job_runs (AECI-1579, AECI-1644, AECI-1647)', () => {
  const day = { ...base, classification: classification({ views: [3000, 500, 300, 1200] }) };
  const broken = {
    select: () => {
      throw new Error('D1 down');
    },
  } as unknown as Db;

  it('gives counts only for clients, and null for a failed read', () => {
    const client = (hash: string, views: number): TopUnresolvedClient => ({
      userAgentHash: hash,
      cfAsn: 14618,
      asOrganization: 'AMAZON-AES',
      views,
      distinctUrls: 1,
      reasonCodes: [],
    });
    expect(
      unresolvedClientsDetail(day, {
        ...opts,
        unresolvedClients: [client('a', 791), client('b', 3)],
      }),
    ).toEqual({ listed: 2, aboveLine: 1, topViews: 791 });
    expect(unresolvedClientsDetail(day, { ...opts, unresolvedClients: null })).toBeNull();
  });

  it('gives counts only for identities, and null for a failed read', () => {
    expect(
      unresolvedIdentitiesDetail(day, {
        ...opts,
        unresolvedIdentities: [
          { userAgentHash: 'a', views: 895, networks: 389 },
          { userAgentHash: 'b', views: 3, networks: 1 },
        ],
      }),
    ).toEqual({ listed: 2, aboveLine: 1, topViews: 895, topNetworks: 389 });
    expect(unresolvedIdentitiesDetail(day, { ...opts, unresolvedIdentities: null })).toBeNull();
  });

  it('gives counts only for network groups, and null for a failed read', () => {
    const g = (cfAsn: number, identities: number, views: number): TopUnresolvedNetworkGroup => ({
      cfAsn,
      asOrganization: null,
      identities,
      views,
      mainNetworkViews: views,
    });
    expect(
      unresolvedNetworkGroupsDetail(day, {
        ...opts,
        unresolvedNetworkGroups: [g(214483, 9, 2356), g(7922, 3, 9)],
      }),
    ).toEqual({ listed: 2, aboveLine: 1, topViews: 2356, topIdentities: 9 });
    expect(
      unresolvedNetworkGroupsDetail(day, { ...opts, unresolvedNetworkGroups: null }),
    ).toBeNull();
  });

  it('turns a failed read into null, so one list cannot stop the email', async () => {
    await expect(
      readDigestUnresolvedClients(broken, windowsForDay('2026-10-23')),
    ).resolves.toBeNull();
    await expect(
      readDigestUnresolvedIdentities(broken, windowsForDay('2026-11-02')),
    ).resolves.toBeNull();
    await expect(
      readDigestUnresolvedNetworkGroups(broken, windowsForDay('2026-10-24')),
    ).resolves.toBeNull();
  });
});

describe('the Unresolved-client alert gauges (AECI-2365)', () => {
  // 5000 classified, non-internal views.
  const day = { ...base, classification: classification({ views: [3000, 500, 300, 1200] }) };
  const full = {
    ...opts,
    unresolvedClients: [
      {
        userAgentHash: 'a',
        cfAsn: 14618,
        asOrganization: null,
        views: 791,
        distinctUrls: 1,
        reasonCodes: [],
      },
      {
        userAgentHash: 'b',
        cfAsn: 7922,
        asOrganization: null,
        views: 40,
        distinctUrls: 1,
        reasonCodes: [],
      },
    ],
    unresolvedIdentities: [{ userAgentHash: 'c', views: 200, networks: 3 }],
    unresolvedNetworkGroups: [
      { cfAsn: 214483, asOrganization: null, identities: 9, views: 2356, mainNetworkViews: 1738 },
    ],
  };

  it("sends each list's top share of the day's classified views", () => {
    expect(unresolvedTopShares(day, full)).toEqual([
      { list: 'clients', value: 791 / 5000 },
      { list: 'identities', value: 200 / 5000 },
      { list: 'network_groups', value: 2356 / 5000 },
    ]);
  });

  it('crosses the alert line only for a share above 5%', () => {
    // 4% alone stays under the PostHog alert's bound. 15.8% is over it.
    const below = { ...full, unresolvedClients: [], unresolvedNetworkGroups: [] };
    expect(
      unresolvedTopShares(day, below).every((s) => s.value <= UNRESOLVED_CLIENT_ALERT_SHARE),
    ).toBe(true);
    expect(
      unresolvedTopShares(day, full).some((s) => s.value > UNRESOLVED_CLIENT_ALERT_SHARE),
    ).toBe(true);
  });

  it('sends 0 for an empty list', () => {
    const empty = {
      ...opts,
      unresolvedClients: [],
      unresolvedIdentities: [],
      unresolvedNetworkGroups: [],
    };
    expect(unresolvedTopShares(day, empty).map((s) => s.value)).toEqual([0, 0, 0]);
  });

  it('sends the not-checked sentinel for a failed list read, and only for that list', () => {
    expect(
      unresolvedTopShares(day, { ...full, unresolvedIdentities: null }).map((s) => s.value),
    ).toEqual([791 / 5000, UNRESOLVED_SHARE_NOT_CHECKED, 2356 / 5000]);
  });

  it('sends the sentinel on every list when the day has no classes to divide by', () => {
    for (const c of [null, classification({ version: null })]) {
      expect(unresolvedTopShares({ ...base, classification: c }, full).map((s) => s.value)).toEqual(
        [UNRESOLVED_SHARE_NOT_CHECKED, UNRESOLVED_SHARE_NOT_CHECKED, UNRESOLVED_SHARE_NOT_CHECKED],
      );
    }
  });
});

describe('collectAnalyticsMetrics: the class read (AECI-1346)', () => {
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

  function classify(id: number, cls: string, version: string, day: string) {
    t.raw
      .prepare(
        `INSERT INTO page_view_classifications
           (page_view_id, class, reason_codes, classifier_version, evaluated_at,
            evidence_from, evidence_to, view_day, created_at)
         VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        cls,
        version,
        `${day}T23:59:00.000Z`,
        `${day}T00:00:00.000Z`,
        `${day}T00:00:00.000Z`,
        day,
        `${day}T23:59:00.000Z`,
      );
  }

  it('reads the day, the prior day and the seam; an unclassified window is not null', async () => {
    const w = windowsForDay('2026-09-20');
    const empty = await collectAnalyticsMetrics(t.db, w);
    expect(empty.classification?.day.summary.classifier_version).toBeNull();
    expect(empty.classification?.prior).toBeNull();

    classify(await view('2026-09-19T10:00:00.000Z'), 'unresolved', 'v1', '2026-09-19');
    classify(await view('2026-09-20T10:00:00.000Z'), 'unresolved', 'v2', '2026-09-20');
    const m = await collectAnalyticsMetrics(t.db, w);
    expect(m.classification?.day.summary.classifier_version).toBe('v2');
    expect(m.classification?.prior?.version).toBe('v1');
    expect(m.classification?.versionSeam).toEqual({
      from_version: 'v1',
      to_version: 'v2',
      changed_on: '2026-09-20',
    });
    expect(m.classification?.day.summary.internal_excluded.operator_leak_inferred).toBe(
      m.operatorLeakViews,
    );
  });
});
