/**
 * AECI-235 — console-health coverage for the auth-gated Phase 5 pages: the
 * analogue of the AECI-162 crawler's per-page console gate (Spec §15.15 /
 * STAGE_1_PHASE_5_SPEC.md: "No console errors (AECI-162 crawler extends to the
 * new pages)").
 *
 * The crawler (`internal-link-graph.spec.ts`) can't BFS-reach these, and a
 * *hydrated* render of their real content needs a valid Supabase session: the
 * /admin* pages authorize server-side inside the SSR Worker
 * (`adminSummaryResolver` -> `GET /api/admin/summary`, `requireAdmin()`), which
 * `page.route()` can't stub. So this spec mints ONE real admin session
 * (`auth-session.ts`) and visits every gated page with it, asserting zero console
 * `error` / `pageerror` via the shared, single-sourced `console-capture.ts`
 * helpers (warnings stay reported-not-gated — AC #2). AECI-579 added
 * `/admin/catalog` to the set, AECI-586 `/admin/audience`, AECI-652 the
 * `/admin/vendors` list + detail pair, and AECI-692 the `/admin/users` pair.
 *
 * Skips when the session can't be minted (no anon key / no `SUPABASE_TEST_USER_*`
 * creds / sign-in fails) — same posture as `auth-whoami.spec.ts`. The pages
 * authorize only when `test@thewbsproject.com` exists in the shared Supabase project
 * AND its D1 profile (`apps/api/seed/auth-fixtures.sql`, `role='admin'`) is
 * present (seeded automatically by `dev:bound` -> `db:seed:local`).
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  attachConsoleCapture,
  expectConsoleClean,
  waitForHydrationSettle,
} from './console-capture';
import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';

// Shared seed product (`apps/api/seed/phase2-fixtures.sql`), same as `reviews-submission.spec.ts`.
const PRODUCT_SLUG = 'fixture-procore';
/** The seeded Procore Technologies vendor (`apps/api/seed/phase2-fixtures.sql`).
 *  The admin vendor page is addressed by ID, not slug, so the detail case needs a
 *  known id rather than a lookup. */
const VENDOR_FIXTURE_ID = '00000000-0000-4000-8000-000000000061';
/**
 * The seeded admin profile itself (`apps/api/seed/auth-fixtures.sql`) — the same
 * account this spec signs in as.
 *
 * Unlike the vendor fixture this needs NO presence probe: the row is seeded
 * unconditionally (it is what makes `requireAdmin()` pass at all), so if the
 * session minted, this id resolves. Using the operator's own account is also the
 * cheapest way to guarantee the detail page has an auth block to render.
 */
const ADMIN_PROFILE_ID = '519f1e77-6e60-440e-81a9-3354d06be0b6';

let sessionCookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;
let reviewFixturePresent = false;
let vendorFixturePresent = false;

test.beforeAll(async () => {
  sessionCookies = await mintSessionCookies(BASE_URL);
  // Probe for the seed product so the review-page case skips (rather than fails)
  // when the catalog fixtures are absent — mirrors `reviews-submission.spec.ts`.
  const ctx = await playwrightRequest.newContext({ baseURL: BASE_URL });
  try {
    const res = await ctx.get(`/products/${PRODUCT_SLUG}`, { maxRedirects: 0 });
    reviewFixturePresent = res.status() === 200;
    // Same posture for the admin vendor page: skip rather than fail when the
    // catalog fixtures are absent.
    vendorFixturePresent = reviewFixturePresent;
  } finally {
    await ctx.dispose();
  }
});

test.describe('authed console health — Phase 5 gated pages (AECI-235)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(
      !sessionCookies,
      'No minted Supabase session (SUPABASE_TEST_USER_* / anon key unset, or sign-in failed) — see docs/environments.md.',
    );
    await context.addCookies(sessionCookies!);
  });

  test('/account hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/account');
    expect(res?.status()).toBe(200);
    // Real authed content — not the /auth/login redirect or the not-found shell.
    await expect(page.locator('aec-account-page')).toBeAttached();
    await expect(page.locator('#account-display-name')).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /account');
  });

  test('/admin redirects to the Overview and hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin');
    expect(res?.status()).toBe(200);
    // `aec-admin-shell` renders only for an authorized admin; a non-admin (401/403)
    // 404s to the not-found shell, failing loudly if the D1 admin profile is missing.
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    // AECI-576: `/admin` now lands on the console Overview, not the review queue.
    await expect(page).toHaveURL(/\/admin\/overview$/);
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin');
  });

  // AECI-683 added the measurement-envelope caption to the human page-views tile,
  // so the axe pass belongs here for the same reason the Traffic one does: the
  // tiles render nothing until the authorized read resolves, and an axe run on the
  // unauthenticated route would only ever audit the redirect.
  test('/admin/overview hydrates with no console errors and zero axe violations', async ({
    page,
  }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/overview');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-admin-overview')).toBeAttached();
    // The bundle resolved client-side: the status strip only renders once
    // `GET /api/admin/overview` came back, so this asserts the authed read too.
    await expect(page.locator('aec-status-strip')).toBeAttached();
    await waitForHydrationSettle(page);
    // The caption under test only exists once the traffic block has resolved.
    await expect(page.locator('aec-stat-tile').first()).toBeVisible();

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    expect(
      results.violations,
      results.violations
        .map((v) => `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`)
        .join('\n'),
    ).toEqual([]);

    expectConsoleClean(capture, 'GET /admin/overview');
  });

  test('/admin/reviews hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/reviews');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-review-queue')).toBeAttached();
    await waitForHydrationSettle(page);
    // AECI-831 A10: the current screen is announced once, on its link, never
    // doubled onto the `<li>`. The component spec holds the same guard.
    const nav = page.getByRole('navigation', { name: 'Admin sections' });
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(nav.locator('li[aria-current]')).toHaveCount(0);
    expectConsoleClean(capture, 'GET /admin/reviews');
  });

  test('/admin/claims hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/claims');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-claim-queue')).toBeAttached();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/claims');
  });

  // AECI-652 / `STAGE_2_PAID_TIERS_SPEC.md` §5.6 — the vendor surface. The LIVE
  // axe pass for this feature runs HERE rather than on the detail page: the list
  // is where the new layout primitives are (a search field, a sortable-header
  // table, and the paginator), and the detail page's child controls have their
  // heading and live-region contract asserted in their own component specs. Same reasoning as
  // `/admin/traffic`: an axe run on the unauthenticated route would only ever
  // audit the loading state, so it has to run where a real session exists.
  test('/admin/vendors hydrates with no console errors and zero axe violations', async ({
    page,
  }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/vendors');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-vendor-list')).toBeAttached();
    // Wait for a REAL row, not the shell: the table body renders only once the
    // authorized `GET /api/admin/vendors` resolves, and auditing the loading
    // state would pass while telling us nothing.
    await expect(page.locator('aec-vendor-list tbody tr').first()).toBeVisible();
    await waitForHydrationSettle(page);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    expect(
      results.violations,
      results.violations
        .map((v) => `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`)
        .join('\n'),
    ).toEqual([]);

    expectConsoleClean(capture, 'GET /admin/vendors');
  });

  // The detail page fires TWO client-side reads on arrival (the vendor and its
  // audit trail), so a console-clean hydration here is a real signal that both
  // resolved through the SSR `/api/*` passthrough with the session cookie
  // attached — including the audit read, which is the first thing in the codebase
  // ever to SELECT from `audit_log` on behalf of a request.
  //
  // Both reads still fire on the BARE url even though the trail's section now
  // lives behind `?tab=audit`: the page holds the trail regardless of which tab
  // is open, because every write on this screen refetches it. So this asserts the
  // landing tab's own heading and then opens the Audit trail tab, which is what
  // keeps the audit read inside the console-clean window rather than assuming it.
  test('/admin/vendors/:id hydrates with no console errors', async ({ page }) => {
    test.skip(!vendorFixturePresent, 'Catalog fixtures absent — no seeded vendor to open.');
    const capture = attachConsoleCapture(page);
    const res = await page.goto(`/admin/vendors/${VENDOR_FIXTURE_ID}`);
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-vendor-detail')).toBeAttached();
    // A heading that exists only on the loaded branch — the Vendor tab's sections
    // do not render until `GET /api/admin/vendors/:id` resolves.
    await expect(page.getByRole('heading', { name: 'Basics' })).toBeVisible();

    // The tab row is real links, so this is a router navigation, not a toggle.
    await page.getByRole('link', { name: 'Audit trail', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Audit trail' })).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/vendors/:id');
  });

  // AECI-692 / `ADMIN_PANEL_SPEC.md` §5.8 — the user surface. The LIVE axe pass
  // runs on the LIST for the same reason as `/admin/vendors`: that is where this
  // feature's new layout primitives are (a search field plus THREE Aria comboboxes
  // in one filter bar — the densest control cluster in the console — a sortable-header
  // table and the paginator). Running it on the unauthenticated route would only ever
  // audit the loading state.
  test('/admin/users hydrates with no console errors and zero axe violations', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/users');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-user-list')).toBeAttached();
    // Wait for a REAL row, not the shell. There is always at least one — the
    // account this spec is signed in as.
    await expect(page.locator('aec-user-list tbody tr').first()).toBeVisible();
    await waitForHydrationSettle(page);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    expect(
      results.violations,
      results.violations
        .map((v) => `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`)
        .join('\n'),
    ).toEqual([]);

    expectConsoleClean(capture, 'GET /admin/users');
  });

  // The folded `/admin/reviewers` route. Asserting the REDIRECT rather than the
  // old screen: it has to arrive at the banned FILTER, not the bare list, because
  // a string `redirectTo` would have produced a literal `?`-containing path and
  // landed unfiltered — a regression that would look like a working page.
  test('/admin/reviewers redirects to the banned filter on /admin/users', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/reviewers');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-user-list')).toBeAttached();
    await waitForHydrationSettle(page);
    expect(new URL(page.url()).pathname).toBe('/admin/users');
    expect(new URL(page.url()).searchParams.get('banned')).toBe('true');
    expectConsoleClean(capture, 'GET /admin/reviewers (redirect)');
  });

  // The detail page. Console-clean here is a real signal that the authorized read
  // resolved through the SSR `/api/*` passthrough with the session cookie —
  // including the GoTrue enrichment, which in CI is deliberately DEGRADED
  // (the CI e2e stack has no `SUPABASE_SERVICE_ROLE_KEY`), so this also proves
  // the tri-state's "unavailable" path renders without erroring. That is the path
  // CI can prove; the seam-up path is post-merge verification on staging.
  test('/admin/users/:id hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto(`/admin/users/${ADMIN_PROFILE_ID}`);
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-user-detail')).toBeAttached();
    // A heading that exists only on the loaded branch — the sections do not
    // render until `GET /api/admin/users/:id` resolves.
    await expect(page.getByRole('heading', { name: 'Moderation' })).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/users/:id');
  });

  // AECI-580 / Phase 8.3 P1.6 — the §5.6 System screen. Beyond console health,
  // this is the epic's §11 "one smoke per section": an admin can load it and it
  // renders its own content, not the shell alone.
  test('/admin/system hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/system');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-system-status')).toBeAttached();
    // The client-side `GET /api/admin/system` resolved: the scheduled-jobs table
    // only renders on the loaded branch.
    await expect(page.getByRole('heading', { name: 'Scheduled jobs' })).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/system');
  });

  // AECI-578 / Phase 8.3 P1.4. This is where the Traffic section's LIVE axe pass
  // runs: it is the only place with a real admin session, and the charts render
  // nothing until the authorized `afterNextRender` reads resolve — so an axe run
  // on the unauthenticated route would only ever audit the loading state.
  test('/admin/traffic hydrates with no console errors and zero axe violations', async ({
    page,
  }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/traffic');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-admin-traffic')).toBeAttached();
    // Wait for the charts themselves, not just the shell: the a11y contract
    // under test (role="img" + the sibling data table) does not exist until the
    // eight reads land and the loading state is replaced.
    await expect(page.locator('aec-stat-tile').first()).toBeVisible();
    await waitForHydrationSettle(page);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    expect(
      results.violations,
      results.violations
        .map((v) => `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`)
        .join('\n'),
    ).toEqual([]);

    expectConsoleClean(capture, 'GET /admin/traffic');
  });

  // AECI-579 / Phase 8.3 P1.5. Unlike the moderation queues this screen fires
  // FIVE client-side reads on arrival (coverage + four `catalog.*` series), so a
  // console-clean hydration here is a real signal that all of them resolved
  // through the SSR `/api/*` passthrough with the session cookie attached.
  test('/admin/catalog hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/catalog');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-catalog-coverage')).toBeAttached();
    // The data actually arrived — the totals block renders only after the fetch.
    await expect(page.locator('#admin-catalog-totals-heading')).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/catalog');
  });

  // AECI-586 / Phase 8.3 P5.1. `mailing_list` and `feedback` are empty in every
  // environment this runs against, so this exercises the section's EMPTY path —
  // which is the one that ships broken if a chart is handed a zero-filled window
  // or a rate divides by zero. A console-clean hydration plus a visible inbox
  // heading is the signal that both reads resolved and the empty branches
  // rendered rather than throwing.
  test('/admin/audience hydrates with no console errors', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/audience');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-admin-audience')).toBeAttached();
    // Renders only after both fetches land.
    await expect(page.locator('#admin-audience-feedback-heading')).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, 'GET /admin/audience');
  });

  // AECI-653 / `ADMIN_PANEL_SPEC.md` §5.18 — the global audit log. The axe pass
  // runs here because the filter form renders browser-side only (its default
  // window comes from the clock), so an unauthenticated run would audit nothing
  // but the redirect. The ledger may hold no rows in the default 30-day window
  // locally, so the wait is for the fetch to settle, not for a row.
  test('/admin/audit hydrates with no console errors and zero axe violations', async ({ page }) => {
    const capture = attachConsoleCapture(page);
    const res = await page.goto('/admin/audit');
    expect(res?.status()).toBe(200);
    await expect(page.locator('aec-admin-shell')).toBeAttached();
    await expect(page.locator('aec-admin-audit-log form')).toBeVisible();
    await expect(page.getByText('Loading the audit trail')).toHaveCount(0);
    await waitForHydrationSettle(page);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    expect(
      results.violations,
      results.violations
        .map((v) => `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))`)
        .join('\n'),
    ).toEqual([]);

    expectConsoleClean(capture, 'GET /admin/audit');
  });

  test('/products/:slug/review hydrates with no console errors', async ({ page }) => {
    test.skip(
      !reviewFixturePresent,
      `seed product ${PRODUCT_SLUG} absent — run \`pnpm --filter @aeci/api db:seed:fixtures:local\``,
    );
    const capture = attachConsoleCapture(page);
    const res = await page.goto(`/products/${PRODUCT_SLUG}/review`);
    expect(res?.status()).toBe(200);
    // The real review form (signed-in) — both rating listboxes present.
    await expect(page.locator('form[novalidate]')).toBeVisible();
    await expect(page.locator('ul[aria-labelledby="overall-label"]')).toBeVisible();
    await waitForHydrationSettle(page);
    expectConsoleClean(capture, `GET /products/${PRODUCT_SLUG}/review`);
  });
});
