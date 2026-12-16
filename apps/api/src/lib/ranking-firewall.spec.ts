/**
 * The ranking firewall for the operator-only activity tables (epic AECI-1207, PLAN
 * §5; `STAGE_2_PAID_TIERS_SPEC.md`: no pay-for-placement).
 *
 * `user_activity_daily` (AECI-1208), `vendor_activity_daily` (AECI-1210) and
 * `notification_sends` (AECI-1202) say who used the product and what we emailed
 * them. None of that may ever reach a ranking, a search record, the home stats or
 * a public listing. A vendor who logs in more must never rank higher.
 *
 * The three search-engine submission tables (AECI-1183/1184, read by the vendor
 * in AECI-1187) join the list on the same footing: `recrawl_submissions`,
 * `recrawl_submission_causes` and `recrawl_queue_causes` record which vendor's
 * edits we told search engines about, and submission is a Managed-plan benefit
 * (`STAGE_2_PAID_TIERS_SPEC.md` §13.1a). A vendor who edits more, or pays for
 * submission, must never rank higher on AECi.
 *
 * The three private-thread tables (AECI-1534, `STAGE_2_ATTESTATIONS_SPEC.md` §15.3)
 * join on the same footing: `claim_threads`, `claim_thread_messages` and
 * `claim_thread_reads` are private speech between two vendors and its read markers.
 * A vendor who talks more must never rank higher, and nothing public reads them.
 *
 * The AECI-1614 plan-end mirrors and edit stamps join too. They exist to print a caption
 * and read the plan's end, so nothing that ranks may read them (§13.4).
 *
 * The AECI-2216 My stack tables join too: a reader's private software list is read by
 * its owner only (`MY_STACK_SPEC.md` §4.5), and nothing that ranks may read it. The
 * AECI-2217 filter (`GET /api/account/stack/products`) reads them from
 * `lib/my-stack-matches.ts`, outside the firewalled paths, and reaches the products list
 * only as an extra WHERE clause passed to `readProductsPage`. It narrows the set on an
 * authenticated, uncached endpoint and never touches the ORDER BY (§13), so this scan
 * needs no exception for it. `my-stack-matches.spec.ts` pins the order against
 * `GET /api/products`. The reader's own "Most matches with my stack" order (AECI-2564,
 * ruled 2026-12-16) is built in the same module (`readStackProductsByMatches`), on the
 * same authenticated, uncached endpoint, only when the reader picks it. No firewalled
 * module reads the stack tables for it.
 *
 * The AECI-1621 plan-change evidence ledger joins too. A snapshot records a product's
 * plan beside its positions, so a ranking that read it would read the plan. Its modules
 * (`plan-change-ledger.ts`, `plan-change-evidence.ts`, `plan-snapshot-sweep.ts`) sit
 * outside the firewalled names on purpose: they read plan state as context.
 *
 * This is an INVARIANT test, asserted over module SOURCE: behaviour cannot see a
 * read that does not exist yet, and a source scan can. It fails if any module on
 * those paths, in `apps/api/src` or `packages/shared/src`, names one of the tables
 * by its SQL name or its Drizzle identifier. Same idea as the `banned_at` writer
 * scan (`routes/banned-at-writers.spec.ts`).
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/** Vitest runs with cwd = apps/api. */
const API_SRC = join(process.cwd(), 'src');
const SHARED_SRC = join(process.cwd(), '..', '..', 'packages', 'shared', 'src');

/**
 * The firewalled paths, matched against the path relative to each `src/`: search
 * and Algolia sync, ranking and sort keys, the denormalized counters, home stats,
 * listing tiers, and the public catalog read routes.
 */
const FIREWALLED =
  /algolia|home-stats|search|rank|listing|sort|(^|\/)stats\.ts$|product-facets|taxonomy|recompute-counts|^routes\/(products|vendors|integrations)\.ts$/;

/** The operator-only and submission-log tables, by SQL name and by Drizzle identifier. */
const FORBIDDEN = [
  'user_activity_daily',
  'userActivityDaily',
  'vendor_activity_daily',
  'vendorActivityDaily',
  'notification_sends',
  'notificationSends',
  'recrawl_submissions',
  'recrawlSubmissions',
  'recrawl_submission_causes',
  'recrawlSubmissionCauses',
  'recrawl_queue_causes',
  'recrawlQueueCauses',
  'claim_threads',
  'claimThreads',
  'claim_thread_messages',
  'claimThreadMessages',
  'claim_thread_reads',
  'claimThreadReads',
  // AECI-1614: the plan-end mirrors and edit stamps exist to print a caption. A vendor
  // whose plan is live, or who edits more, must never rank higher (§13.4).
  'plan_ended_at',
  'planEndedAt',
  'managed_ended_at',
  'managedEndedAt',
  'description_edited_at',
  'descriptionEditedAt',
  'usefulness_edited_at',
  'usefulnessEditedAt',
  'managed_edited_at',
  'profile_edited_at',
  'profileEditedAt',
  'managedEditedAt',
  'vendor_edited_at',
  'vendorEditedAt',
  // AECI-2343: the data list's caption stamp (`STAGE_1_5_SPEC.md` §14.4).
  'data_objects_edited_at',
  'dataObjectsEditedAt',
  // AECI-1621: the plan-change ranking evidence. It reads plan state by design, so no
  // ranking module may read it back (ADR 0056).
  'plan_change_snapshots',
  'planChangeSnapshots',
  // AECI-2216: a reader's private software list (`MY_STACK_SPEC.md` §4.5). Nothing public
  // reads it, and the "Works with my stack" filter changes which products appear, never
  // their order (§13). `stack_excluded_from_totals` belongs to the vendor totals only.
  'stack_items',
  'stackItems',
  'stack_groups',
  'stackGroups',
];

function sourceFiles(root: string, dir = root, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === 'node_modules') continue;
      sourceFiles(root, full, acc);
      continue;
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) continue;
    acc.push(full.slice(root.length + 1).replaceAll('\\', '/'));
  }
  return acc;
}

function firewalled(root: string): Array<{ rel: string; full: string }> {
  return sourceFiles(root)
    .filter((rel) => FIREWALLED.test(rel))
    .map((rel) => ({ rel, full: join(root, rel) }));
}

describe('ranking firewall: operator-only activity tables', () => {
  const api = firewalled(API_SRC);
  const shared = firewalled(SHARED_SRC);

  it('scans the modules it means to (the scan is not vacuous)', () => {
    const rels = api.map((f) => f.rel);
    for (const must of [
      'lib/algolia-sync.ts',
      'lib/algolia-transforms.ts',
      'lib/home-stats.ts',
      'lib/sort.ts',
      'lib/recompute-counts.ts',
      'routes/products.ts',
      'routes/vendors.ts',
      'routes/stats.ts',
    ]) {
      expect(rels).toContain(must);
    }
    expect(shared.map((f) => f.rel)).toEqual(
      expect.arrayContaining(['algolia-records.ts', 'listing-tier.ts']),
    );
  });

  it('no search, ranking, home-stats or listing module names an activity table', () => {
    const offenders = [...api, ...shared].flatMap(({ rel, full }) => {
      const src = readFileSync(full, 'utf8');
      return FORBIDDEN.filter((name) => src.includes(name)).map((name) => `${rel}: ${name}`);
    });
    expect(offenders).toEqual([]);
  });
});

/**
 * AECI-2198: `products.summary` is the hero's one line and the meta
 * description's fallback. It is not a search field, a search-card field or a ranking
 * input. `routes/products.ts` is in the firewalled set and serves the detail page
 * through `lib/drizzle-helpers.ts`, which is not, so the field may appear there and
 * nowhere in this scan.
 */
describe('ranking firewall: the summary', () => {
  it('no search, ranking, home-stats or listing module names it', () => {
    const offenders = [...firewalled(API_SRC), ...firewalled(SHARED_SRC)].flatMap(
      ({ rel, full }) => {
        const src = readFileSync(full, 'utf8');
        return ['summary', 'summary']
          .filter((name) => src.includes(name))
          .map((name) => `${rel}: ${name}`);
      },
    );
    expect(offenders).toEqual([]);
  });
});
