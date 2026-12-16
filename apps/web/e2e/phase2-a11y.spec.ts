/**
 * AECI-65 / Phase 2.19 — accessibility (axe) success-path coverage for every
 * live Phase 2 page type, against the committed seed fixtures
 * (`apps/api/seed/phase2-fixtures.sql`, seeded into the local D1 by `dev:bound`).
 *
 * This is the spec the per-entity detail specs deliberately defer their
 * success-path coverage to (see `products-detail.spec.ts` header). The 404 and
 * empty-state paths stay in those seed-free specs; this one needs data.
 *
 * COVERAGE — 14 representative URLs (15 axe assertions incl. the open Browse
 *   nav) = zero WCAG-AA violations:
 *   product index/detail, vendor index/detail, integration index/detail, the
 *   product-PAIR page (AECI-303), category/audience/phase browse, the three flat
 *   taxonomy indexes (/categories, /audiences, /phases — AECI-157), and the 404
 *   page.
 *
 * FIXTURE GATING — the four fixture pages (products/:slug, vendors/:slug,
 *   integrations/:id, products/:slug/integrations/:other) 404 when their row is
 *   absent. A `beforeAll` probe checks
 *   whether the fixtures are present in the D1 the app reads. Locally + in CI the
 *   `dev:bound` server seeds them into the local D1 automatically
 *   (`db:setup:local` → `db:seed:fixtures:local`), so they're normally present;
 *   the guard stays defensive for a run pointed at a deployed URL
 *   (`PLAYWRIGHT_BASE_URL`) whose D1 lacks them — the detail cases then self-skip
 *   with a loud warning rather than fail. Index / browse / flat-index / 404 pages
 *   need no fixtures and always run.
 *
 * SITE CHROME — both the HEADER (incl. the AECI-155 taxonomy-driven flyout nav,
 *   a new interactive a11y surface present on every page) and the FOOTER are in
 *   scope. The footer's former `.exclude('aec-site-footer')` carve-out was for
 *   dark-theme contrast debt only; AECI-226 removed the dark theme and verified
 *   the footer is WCAG-AA clean in the (now sole) light theme, so the carve-out
 *   was dropped.
 *
 * CONTRAST — AECI-166 fixed the detail-page design-token contrast debt
 *   (`--text-tertiary` labels → `--text-secondary`) at the source and removed
 *   the former foreground-color allowlist. The suite enforces zero AA violations
 *   across the whole page.
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest, type Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { untilHydrated } from './hydration';

const WCAG_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * Fixture identities — the single source of truth is
 * `apps/api/seed/phase2-fixtures.sql`. The taxonomy slugs are existing
 * reference data (`apps/api/seed/taxonomy.sql`). Keep in sync with
 * `.lighthouserc.cjs`.
 */
const FIXTURE = {
  productSlug: 'fixture-procore',
  vendorSlug: 'fixture-procore-technologies',
  integrationId: '00000000-0000-4000-8000-000000000065',
  /** The fixture integration's target endpoint — the other half of the pair. */
  otherProductSlug: 'fixture-acme-connector',
  categorySlug: 'project-management',
  audienceSlug: 'general-contracting',
  phaseSlug: 'construction',
} as const;

interface Phase2Page {
  readonly name: string;
  readonly path: string;
  /** Detail pages 404 without their fixture row; gate them on the probe. */
  readonly needsFixture: boolean;
}

const PAGES: readonly Phase2Page[] = [
  { name: 'product index', path: '/products', needsFixture: false },
  { name: 'product detail', path: `/products/${FIXTURE.productSlug}`, needsFixture: true },
  { name: 'vendor index', path: '/vendors', needsFixture: false },
  { name: 'vendor detail', path: `/vendors/${FIXTURE.vendorSlug}`, needsFixture: true },
  { name: 'integration index', path: '/integrations', needsFixture: false },
  {
    name: 'integration detail',
    path: `/integrations/${FIXTURE.integrationId}`,
    needsFixture: true,
  },
  // AECI-303: the product-PAIR page was absent from this sweep entirely, which is
  // how the design checklist's axe step went unenforced in CI for the surface that
  // owns the claim lanes — and is now gaining its first combobox (the §9 version
  // selectors). Added here rather than only in `products-pair.spec.ts` so the whole
  // page, header and footer included, is held to zero AA violations like every other
  // route in this list.
  {
    name: 'product pair',
    path: `/products/${FIXTURE.productSlug}/integrations/${FIXTURE.otherProductSlug}`,
    needsFixture: true,
  },
  { name: 'category browse', path: `/categories/${FIXTURE.categorySlug}`, needsFixture: false },
  { name: 'audience browse', path: `/audiences/${FIXTURE.audienceSlug}`, needsFixture: false },
  { name: 'phase browse', path: `/phases/${FIXTURE.phaseSlug}`, needsFixture: false },
  { name: 'categories index', path: '/categories', needsFixture: false },
  { name: 'audiences index', path: '/audiences', needsFixture: false },
  { name: 'phases index', path: '/phases', needsFixture: false },
  { name: '404', path: '/aeci-65-no-such-page', needsFixture: false },
];

/** Set once in `beforeAll`; gates the four fixture-page success cases. */
let fixturesPresent = false;

test.beforeAll(async () => {
  const ctx = await playwrightRequest.newContext({ baseURL: BASE_URL });
  try {
    const res = await ctx.get(`/products/${FIXTURE.productSlug}`, { maxRedirects: 0 });
    fixturesPresent = res.status() === 200;
    if (!fixturesPresent) {
      console.warn(
        `[phase2-a11y] Fixtures absent: GET /products/${FIXTURE.productSlug} -> ${res.status()}. ` +
          'Detail-page (product/vendor/integration) success cases will be SKIPPED. ' +
          'Seed the local D1 via `pnpm --filter @aeci/api db:seed:fixtures:local` ' +
          '(run automatically by `dev:bound`) to enable them.',
      );
    }
  } finally {
    await ctx.dispose();
  }
});

type AxeViolations = Awaited<ReturnType<AxeBuilder['analyze']>>['violations'];

/**
 * Run axe at WCAG-AA on the current page and return all violations. The whole
 * page — header and footer included — enforces zero AA violations (the footer's
 * former dark-only carve-out went away with the dark theme in AECI-226).
 * AECI-166 removed the former known-contrast-debt foreground allowlist by fixing
 * the tokens at the source.
 */
async function aaViolations(page: Page): Promise<AxeViolations> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  return results.violations;
}

test.describe('Phase 2 page types — axe (WCAG AA)', () => {
  for (const p of PAGES) {
    test(`${p.name} has zero AA violations`, async ({ page }) => {
      test.skip(p.needsFixture && !fixturesPresent, 'fixtures not seeded — see beforeAll warning');
      await page.goto(p.path);
      await expect(page.locator('app-root')).toBeAttached();

      const violations = await aaViolations(page);
      expect(violations, formatViolations(violations)).toEqual([]);
    });
  }

  // AECI-1079 — WCAG 2.2 SC 2.5.8 target size on the integrations table. The
  // suite above runs the 2.0/2.1 AA tags only, and `target-size` is tagged
  // wcag22aa, which is how the partner-name link shipped at 20px tall. This case
  // runs that one rule on the section, at a desktop and a phone width, so the
  // row cannot regress without the rest of the site taking on WCAG 2.2.
  for (const width of [1280, 375]) {
    test(`product detail integration rows meet WCAG 2.2 target size at ${width}px`, async ({
      page,
    }) => {
      // AECI-2021: a one-row section has no Cards/Table toggle, and the fixture product
      // has one row, so this case reads the hybrid fixture's 25 rows instead
      // (seed/connector-lists-fixtures.sql). Its lane cards cover the nested cards too.
      await page.setViewportSize({ width, height: 900 });
      const res = await page.goto('/products/fixture-hybrid-via');
      test.skip(!res?.ok(), 'fixture-hybrid-via not seeded — run db:seed:connector-lists:local');
      // AECI-1782: cards are the default view and the table is one toggle away. Both run.
      await expect(
        page.locator('#integrations li[aec-product-integration-card]').first(),
      ).toBeVisible();
      const cards = await new AxeBuilder({ page })
        .include('#integrations')
        .withRules(['target-size'])
        .analyze();
      expect(cards.violations, formatViolations(cards.violations)).toEqual([]);

      const table = page.locator('#integrations aec-listing-view-toggle button', {
        hasText: 'Table',
      });
      await untilHydrated(table);
      await table.click();
      await expect(page.locator('#integrations tbody tr').first()).toBeVisible();

      const results = await new AxeBuilder({ page })
        .include('#integrations')
        .withRules(['target-size'])
        .analyze();
      expect(results.violations, formatViolations(results.violations)).toEqual([]);
    });
  }

  // The Browse menu (AECI-1774) — validate the OPEN panel, which the per-page
  // closed-state scans above never reach. Defensive: skips if the desktop row is
  // not rendered (e.g. a future layout change).
  //
  // Open via the KEYBOARD path (focus + ArrowDown), not click: "Browse" is a link
  // to /products, so a click navigates. ArrowDown is the documented a11y path
  // (`browse-menu.ts`).
  test('open Browse menu has zero AA violations', async ({ page }) => {
    await page.goto('/products');
    await expect(page.locator('app-root')).toBeAttached();

    const trigger = page.locator('aec-browse-menu a[aria-controls][aria-expanded]').first();
    test.skip(!(await trigger.isVisible()), 'desktop Browse trigger not shown at this viewport');

    await untilHydrated(trigger);
    await trigger.focus();
    await trigger.press('ArrowDown');
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#browse-menu-panel')).toBeVisible();

    const violations = await aaViolations(page);
    expect(violations, formatViolations(violations)).toEqual([]);
  });
});

function formatViolations(
  violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations'],
): string {
  if (violations.length === 0) return '';
  return violations
    .map(
      (v) =>
        `[${v.impact ?? '?'}] ${v.id}: ${v.help} (${v.nodes.length} node(s))\n` +
        v.nodes.map((n) => `  - ${n.target.join(', ')}\n    ${n.failureSummary ?? ''}`).join('\n'),
    )
    .join('\n\n');
}
