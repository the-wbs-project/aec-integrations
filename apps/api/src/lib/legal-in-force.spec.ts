/**
 * AECI-1689: the version in force at request time, as the API reads it, against the
 * in-memory D1 harness. Source of truth: `STAGE_1_SPEC.md` §27.3, the legal README
 * "The effective date switches by itself".
 *
 * INVARIANTS. None should be deleted without reopening the decision behind it:
 *
 *   1. **No upcoming version reads nothing and changes nothing.** With empty upcoming maps
 *      (this file mocks them empty, AECI-2479) no query runs, and every answer is the
 *      build's current version.
 *   2. **An unpublished upcoming agreement version never switches**, before, at or long
 *      after its moment: not the stamp, not the gate, not the public read. Since AECI-1969
 *      (ruling 54) the same holds for a Listing Accuracy Policy or Review Guidelines
 *      version.
 *   3. **A published one switches exactly at its moment**: one millisecond before, the
 *      old version; at the moment, the new one. The stamp, the gate, the claim box and
 *      the public read the web decides from all agree.
 *   4. **The acceptance screen agrees** (`lib/legal-acceptance.ts`, AECI-1677): the
 *      version it finds newest in force is the one a new acceptance stamps.
 */

import {
  LEGAL_AGREEMENT_CURRENT_VERSIONS,
  LEGAL_IN_FORCE_MAPS,
  LEGAL_POLICY_CURRENT_VERSIONS,
  LegalPublishedResponseSchema,
  legalAgreementVersionInForce,
  legalEffectiveAtMs,
  legalPublishedLiteOf,
  legalReaderVersionInForce,
  type LegalInForceMaps,
} from '@aeci/shared';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Db } from '../db/client';
import { legalVersions, profiles } from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import { createLegalPublishedHandler } from '../routes/legal-published';
import { makeTestDb, type TestDb } from '../test/d1';
import { agreementAcceptanceStatements, claimBoxFor } from './agreement-acceptances';
import {
  inForceVersions,
  pendingAcceptances,
  requiredVendorTermsVersion,
} from './legal-acceptance';
import { loadLegalInForce, loadLegalPublishedLite } from './legal-in-force';
import { readerTermsInForce } from './reader-legal-acceptance';

// AECI-2479: the build carries the six first in-force versions as upcoming. These cases use
// their own fixture versions, so the shared upcoming maps are emptied here.
// AECI-2479: written for the pre-launch maps (`test/pre-launch-legal-maps.ts`).
vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
  ...(await import('../test/pre-launch-legal-maps')).PRE_LAUNCH_LEGAL_MAPS,
}));

const DAY = '2027-03-31';
const MOMENT = legalEffectiveAtMs(DAY);
const BEFORE = new Date(MOMENT - 1);
const AT = new Date(MOMENT);
const LATER = new Date(MOMENT + 90 * 86_400_000);
const ADMIN = '00000000-0000-4000-8000-000000000900';

/** Vendor Terms 1.5 announced for `DAY`; the Listing Accuracy Policy 1.1 too. */
const MAPS: LegalInForceMaps = {
  agreementCurrent: { vendor_terms: '1.3', managed_plan: '1.1' },
  agreementUpcoming: { vendor_terms: { version: '1.5', effectiveOn: DAY } },
  policyCurrent: { listing_accuracy: '1.0', review_guidelines: '1.0' },
  policyUpcoming: { listing_accuracy: { version: '1.1', effectiveOn: DAY } },
};

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values({ id: ADMIN, role: 'admin' });
});
afterEach(() => t.dispose());

async function publish(over: Partial<typeof legalVersions.$inferInsert> = {}) {
  await t.db.insert(legalVersions).values({
    document: 'vendor_terms',
    version: '1.5',
    effectiveAt: MOMENT,
    summaryJson: '["A change."]',
    material: true,
    requiresAcceptance: false,
    pdfKey: 'legal/vendor-terms/v1.5.pdf',
    pdfSha256: 'a'.repeat(64),
    pdfBytes: 10,
    publishedBy: ADMIN,
    publishedAt: '2027-02-01T00:00:00.000Z',
    ...over,
  });
}

/** A `Db` that fails the spec on any use: proves no query ran. */
const NO_DB = new Proxy({} as Db, {
  get() {
    throw new Error('legal-in-force read D1 when it could not matter');
  },
});

async function readPublic(now: Date, maps: LegalInForceMaps = MAPS) {
  const app = new Hono<{ Bindings: Env }>();
  app.onError(errorHandler());
  app.get('/api/legal/published', createLegalPublishedHandler(t.factory, { now: () => now, maps }));
  const res = await app.request('/api/legal/published', {}, { ENV: 'development' } as Env);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  return LegalPublishedResponseSchema.parse(await res.json());
}

/** What the web decides from the public read (`legal-in-force-state.ts`). */
async function webVendorTerms(now: Date) {
  const res = await readPublic(now);
  return legalAgreementVersionInForce(
    'vendor_terms',
    legalPublishedLiteOf(res.published),
    Date.parse(res.now),
    MAPS,
  );
}

describe('no upcoming version (invariant 1)', () => {
  it('reads nothing and answers the build versions, at any moment', async () => {
    for (const now of [new Date('2026-11-12T00:00:00Z'), new Date('2099-01-01T00:00:00Z')]) {
      expect(await loadLegalPublishedLite(NO_DB, now.getTime())).toEqual([]);
      expect(await loadLegalInForce(NO_DB, now)).toEqual({
        agreements: LEGAL_AGREEMENT_CURRENT_VERSIONS,
        policies: LEGAL_POLICY_CURRENT_VERSIONS,
      });
    }
  });

  it('the public read lists nothing, whatever D1 holds', async () => {
    await publish({ effectiveAt: 0 });
    const res = await readPublic(LATER, LEGAL_IN_FORCE_MAPS);
    expect(res.published).toEqual([]);
    expect(res.now).toBe(LATER.toISOString());
  });
});

describe('an unpublished upcoming agreement version (invariant 2)', () => {
  it('reads nothing before the moment', async () => {
    expect(await loadLegalPublishedLite(NO_DB, BEFORE.getTime(), MAPS)).toEqual([]);
  });

  it.each([AT, LATER])('never switches the stamp or the public read (%s)', async (now) => {
    const inForce = await loadLegalInForce(t.db, now, MAPS);
    expect(inForce.agreements.vendor_terms).toBe('1.3');
    expect((await readPublic(now)).published).toEqual([]);
    expect(await webVendorTerms(now)).toBe('1.3');
  });

  // AECI-1969 (counsel Q68, ruling 54) reversed the date-alone rule for the policies: an
  // unpublished policy version never emailed the claimed companies, so it never switches.
  it('an unpublished policy version never switches either', async () => {
    for (const now of [BEFORE, AT, LATER]) {
      expect((await loadLegalInForce(t.db, now, MAPS)).policies.listing_accuracy).toBe('1.0');
    }
  });

  it('a published policy version switches exactly at its moment, and the public read names it', async () => {
    await publish({
      document: 'listing_accuracy',
      version: '1.1',
      pdfKey: 'legal/listing-accuracy/v1.1.pdf',
    });
    expect((await loadLegalInForce(t.db, BEFORE, MAPS)).policies.listing_accuracy).toBe('1.0');
    expect((await loadLegalInForce(t.db, AT, MAPS)).policies.listing_accuracy).toBe('1.1');
    expect((await readPublic(AT)).published).toEqual([
      { document: 'listing_accuracy', version: '1.1', effective_at: AT.toISOString() },
    ]);
  });

  it('a row with another moment does not switch either (fail safe)', async () => {
    await publish({ effectiveAt: MOMENT - 86_400_000 });
    expect((await loadLegalInForce(t.db, LATER, MAPS)).agreements.vendor_terms).toBe('1.3');
    expect((await readPublic(LATER)).published).toEqual([]);
  });
});

describe('a published upcoming agreement version (invariant 3)', () => {
  beforeEach(() => publish());

  it('switches exactly at the moment, on the API and in what the web decides', async () => {
    expect((await loadLegalInForce(t.db, BEFORE, MAPS)).agreements.vendor_terms).toBe('1.3');
    expect(await webVendorTerms(BEFORE)).toBe('1.3');
    expect((await loadLegalInForce(t.db, AT, MAPS)).agreements.vendor_terms).toBe('1.5');
    expect(await webVendorTerms(AT)).toBe('1.5');
  });

  it('the public read hides the row until its moment, then names only it', async () => {
    expect((await readPublic(BEFORE)).published).toEqual([]);
    expect((await readPublic(AT)).published).toEqual([
      { document: 'vendor_terms', version: '1.5', effective_at: AT.toISOString() },
    ]);
  });

  it('the gate and the claim box follow the version in force', async () => {
    const accept = (version: string, inForce: Awaited<ReturnType<typeof loadLegalInForce>>) =>
      agreementAcceptanceStatements(t.db, {
        document: 'vendor_terms',
        version,
        inForce,
        source: 'claim',
        email: 'a@example.test',
        acceptedAt: AT.toISOString(),
        actorType: 'user',
      });
    const before = await loadLegalInForce(t.db, BEFORE, MAPS);
    const at = await loadLegalInForce(t.db, AT, MAPS);
    expect(() => accept('1.3', before)).not.toThrow();
    expect(() => accept('1.5', before)).toThrow(/not the current version \(1\.3\)/);
    expect(() => accept('1.5', at)).not.toThrow();
    expect(() => accept('1.3', at)).toThrow(/not the current version \(1\.5\)/);
    expect(claimBoxFor('1.5', at)).not.toBeNull();
    expect(claimBoxFor('1.3', at)).toBeNull();
    expect(claimBoxFor('1.3', before)).not.toBeNull();
  });
});

async function readRows() {
  return t.db
    .select({
      document: legalVersions.document,
      version: legalVersions.version,
      effectiveAt: legalVersions.effectiveAt,
      requiresAcceptance: legalVersions.requiresAcceptance,
      summaryJson: legalVersions.summaryJson,
    })
    .from(legalVersions);
}

describe('the acceptance screen agrees (invariant 4)', () => {
  it('finds the stamped version newest in force, and nothing before the moment', async () => {
    await publish();
    const rows = await t.db
      .select({
        document: legalVersions.document,
        version: legalVersions.version,
        effectiveAt: legalVersions.effectiveAt,
        requiresAcceptance: legalVersions.requiresAcceptance,
        summaryJson: legalVersions.summaryJson,
      })
      .from(legalVersions);
    expect(inForceVersions('vendor_terms', rows, BEFORE.getTime(), MAPS)).toEqual([]);
    expect(inForceVersions('vendor_terms', rows, AT.getTime(), MAPS)[0]).toBe(
      (await loadLegalInForce(t.db, AT, MAPS)).agreements.vendor_terms,
    );
  });

  // A date moved after the publish: the row's moment is not the manifest's. The page and
  // every stamp ignore the row, so the acceptance screen must too, or it would block every
  // vendor while the page still says "takes effect" on the new date (AECI-1689 review).
  it('a row whose moment is not the manifest moment is in force nowhere', async () => {
    const MOVED: LegalInForceMaps = {
      ...MAPS,
      agreementUpcoming: { vendor_terms: { version: '1.5', effectiveOn: '2027-04-15' } },
    };
    await publish({ requiresAcceptance: true });
    const rows = await readRows();
    const laterThanBoth = Date.parse('2027-05-01T00:00:00Z');
    for (const now of [AT.getTime(), laterThanBoth]) {
      expect(inForceVersions('vendor_terms', rows, now, MOVED)).toEqual([]);
      expect(requiredVendorTermsVersion(rows, [], now, MOVED)).toBeNull();
      expect(
        pendingAcceptances({ published: rows, accepted: [], monthlyCard: true }, now, MOVED),
      ).toEqual([]);
      expect((await loadLegalInForce(t.db, new Date(now), MOVED)).agreements.vendor_terms).toBe(
        '1.3',
      );
      const res = await readPublic(new Date(now), MOVED);
      expect(res.published).toEqual([]);
      expect(
        legalAgreementVersionInForce(
          'vendor_terms',
          legalPublishedLiteOf(res.published),
          now,
          MOVED,
        ),
      ).toBe('1.3');
    }
    // The same row with the manifest's moment does require acceptance.
    expect(requiredVendorTermsVersion(rows, [], AT.getTime(), MAPS)).toBe('1.5');
  });
});

// AECI-1637 (ruling 2 of 2026-11-13): the Terms of Service switch like the agreements.
describe('a published Terms of Service version (AECI-1637)', () => {
  const READER_MAPS: LegalInForceMaps = {
    ...MAPS,
    agreementUpcoming: {},
    readerUpcoming: { terms: { version: '1.2', effectiveOn: DAY } },
  };
  const publishTerms = () =>
    publish({
      document: 'terms',
      version: '1.2',
      requiresAcceptance: true,
      pdfKey: 'legal/terms/v1.2.pdf',
    });

  it('is listed by the public read from its moment only, and the sign-in write agrees', async () => {
    await publishTerms();
    expect((await readPublic(BEFORE, READER_MAPS)).published).toEqual([]);
    const res = await readPublic(AT, READER_MAPS);
    expect(res.published).toEqual([
      { document: 'terms', version: '1.2', effective_at: new Date(MOMENT).toISOString() },
    ]);
    const web = legalReaderVersionInForce(
      'terms',
      legalPublishedLiteOf(res.published),
      Date.parse(res.now),
      READER_MAPS,
    );
    expect(web).toBe('1.2');
    const rows = await t.db.select().from(legalVersions);
    expect(readerTermsInForce(rows, BEFORE.getTime(), READER_MAPS)).toBeNull();
    expect(readerTermsInForce(rows, AT.getTime(), READER_MAPS)).toBe('1.2');
  });

  it('unpublished, it never switches and a sign-in records nothing', async () => {
    expect((await readPublic(LATER, READER_MAPS)).published).toEqual([]);
    expect(readerTermsInForce([], LATER.getTime(), READER_MAPS)).toBeNull();
  });
});
