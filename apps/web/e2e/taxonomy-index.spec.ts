import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { TRADE_PUBLISH_MIN_PRODUCTS } from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { untilHydrated } from './hydration';

// AECI-61 / AECI-157 / AECI-544 — the four taxonomy flat-index pages
// (`/categories`, `/audiences`, `/phases`, `/trades`): every term with its
// product count, rendered as an editorial card grid. One generalized
// `TaxonomyIndexPage` serves all four.
// Verifies SSR render (title, canonical, breadcrumb), the §4 cache headers/tags,
// accessibility, and that a card navigates to its `/{segment}/:slug` browse page.
//
// Resilient to a populated or empty local DB: card-navigation and count
// assertions only run when at least one term is seeded for that facet.

interface Facet {
  segment: 'categories' | 'audiences' | 'phases' | 'trades';
  title: string;
  /** Key into `GET /api/taxonomy`. */
  apiKey: 'categories' | 'audiences' | 'phases' | 'trades';
  /**
   * Minimum `product_count` for a term to be LISTED on the index. Only trades
   * have a publication floor (`TRADE_PUBLISH_MIN_PRODUCTS`,
   * TRADES_VOCABULARY.md §6) — the API returns every term ungated and the page
   * filters, so the expected card count is the filtered count, not the raw one.
   */
  publishFloor: number;
}

const FACETS: Facet[] = [
  { segment: 'categories', title: 'Categories', apiKey: 'categories', publishFloor: 0 },
  { segment: 'audiences', title: 'Audiences', apiKey: 'audiences', publishFloor: 0 },
  { segment: 'phases', title: 'Phases', apiKey: 'phases', publishFloor: 0 },
  {
    segment: 'trades',
    title: 'Trades',
    apiKey: 'trades',
    publishFloor: TRADE_PUBLISH_MIN_PRODUCTS,
  },
];

for (const facet of FACETS) {
  const path = `/${facet.segment}`;

  test.describe(`${path} — taxonomy index (AECI-157)`, () => {
    test('renders SSR HTML with title, canonical, breadcrumb, and the heading', async ({
      request,
    }) => {
      const res = await request.get(path);
      expect(res.status(), `GET ${path} must return 200`).toBe(200);
      const html = await res.text();

      expect(html, `<title> must include "${facet.title} · AEC Integrations"`).toMatch(
        new RegExp(`<title[^>]*>[^<]*${facet.title}[^<]*· AEC Integrations[^<]*</title>`, 'i'),
      );
      // Canonical is self-referential — the serving origin, not a hardcoded apex (ADR 0011).
      const origin = new URL(res.url()).origin;
      const canonical = html.match(/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/)?.[1];
      expect(canonical, `canonical <link> must point at ${path} on the serving origin`).toBe(
        `${origin}${path}`,
      );
      expect(html, 'og:type must be "website" for an index page').toMatch(
        /<meta[^>]+property="og:type"[^>]+content="website"/,
      );
      expect(html).toMatch(new RegExp(`<h1[^>]*>[^<]*${facet.title}[^<]*</h1>`, 'i'));
      expect(html, 'breadcrumb must mention Home').toMatch(/Home/);
    });

    test(`emits §4 cache headers — s-maxage=300, max-age=0, Cache-Tag route:index,index:${facet.segment},taxonomy`, async ({
      request,
    }) => {
      const res = await request.get(path);
      expect(res.status()).toBe(200);

      const cacheControl = res.headers()['cache-control'] ?? '';
      expect(cacheControl, `got: ${cacheControl}`).toContain('s-maxage=300');
      expect(cacheControl, `got: ${cacheControl}`).toContain('max-age=0');

      const cacheTag = res.headers()['cache-tag'] ?? '';
      expect(cacheTag, `got: ${cacheTag}`).toContain('route:index');
      expect(cacheTag, `got: ${cacheTag}`).toContain(`index:${facet.segment}`);
      expect(cacheTag, `got: ${cacheTag}`).toContain('taxonomy');
    });

    // One page load for both checks (AECI-2027). The click runs last because it
    // leaves the page.
    test('lists every term with a product count, and a card navigates to its browse page', async ({
      page,
      request,
    }) => {
      const taxonomy = (await (await request.get('/api/taxonomy')).json()) as Record<
        string,
        Array<{ slug: string; product_count: number }>
      >;
      const terms = (taxonomy[facet.apiKey] ?? []).filter(
        (t) => t.product_count >= facet.publishFloor,
      );
      test.skip(terms.length === 0, `no listable ${facet.segment} seeded in this environment`);

      await page.goto(path);
      await expect(page.locator('app-root')).toBeAttached();

      // Scope to the <main id="main"> content region: the header's Browse menu
      // (AECI-1774) renders the same `/{segment}/:slug` links in the global
      // <header>, which sits outside #main. An unscoped selector would also match
      // those seven menu links and inflate the count (AECI-164).
      const cards = page.locator(`#main a[href^="${path}/"]`);

      await test.step('lists every term with a product count', async () => {
        await expect(cards).toHaveCount(terms.length);
        // `products?` — the card says "1 product" in the singular, so an
        // environment whose first term happens to carry exactly one would fail a
        // plural-only match. The count sits on the card, outside the title link
        // (the card recipe, AECI-1795), so read the card's list item.
        await expect(cards.first().locator('xpath=ancestor::li[1]')).toContainText(/\bproducts?\b/);
      });

      await test.step('clicking a card navigates to the browse page', async () => {
        const firstCard = cards.first();
        const href = await firstCard.getAttribute('href');
        expect(href, `card link must point at ${path}/:slug`).toMatch(
          new RegExp(`^${path}/[^/]+$`),
        );
        await firstCard.click();
        await expect(page).toHaveURL(new RegExp(`${path}/[^/]+$`));
      });
    });

    // Two facets drive the sort combobox (AECI-2027). Phases has its own Project
    // order, and categories stands for the plain A to Z facets. Audiences and
    // trades take the same modes, pinned in `taxonomy-index.component.spec.ts`,
    // including the trades publish floor.
    if (facet.segment === 'phases' || facet.segment === 'categories') {
      test('sorts the grid and restores its URL state', async ({ page, request }) => {
        const taxonomy = (await (await request.get('/api/taxonomy')).json()) as Record<
          string,
          Array<{ slug: string; name: string; product_count: number; integration_count?: number }>
        >;
        const terms = (taxonomy[facet.apiKey] ?? []).filter(
          (t) => t.product_count >= facet.publishFloor,
        );
        test.skip(terms.length < 2, `needs 2+ listable ${facet.segment} to observe an ordering`);

        await page.goto(`${path}?ref=share`);
        await expect(page.locator('app-root')).toBeAttached();

        const cards = page.locator(`#main a[href^="${path}/"]`);
        const slugs = async () =>
          (await cards.evaluateAll((links) =>
            links.map((l) => l.getAttribute('href')?.split('/').pop() ?? ''),
          )) as string[];

        // Read through `expect.poll`, never a bare `await slugs()`: a click sets a
        // signal and Angular reconciles the `@for` asynchronously, so a one-shot
        // `evaluateAll` can snapshot the grid mid-move and see a short list.
        // Polling asserts the settled order, which is the actual claim.
        const expectOrder = async (expected: string[], label: string) =>
          expect.poll(slugs, { message: `grid must settle into ${label} order` }).toEqual(expected);

        const apiOrder = terms.map((t) => t.slug);
        // Derived from `name`, not from the slug: a slug is a transliteration
        // (`Punch List & QA/QC` becomes `punch-list-qa-qc`), so slug order and
        // display-name order are not the same sequence in general.
        const alphabetical = [...terms]
          // Through the SAME comparator the component uses (AECI-825), so the
          // oracle cannot drift from the implementation it is checking.
          .sort((a, b) => compareText(a.name, b.name))
          .map((t) => t.slug);
        const byProducts = [...terms]
          .sort(
            (a, b) =>
              b.product_count - a.product_count ||
              (b.integration_count ?? 0) - (a.integration_count ?? 0) ||
              compareText(a.name, b.name),
          )
          .map((t) => t.slug);

        // Each facet's DEFAULT is what SSR emitted: the curated sequence for
        // phases, A→Z for the other three (which do not offer "Project order" at all).
        const isPhases = facet.segment === 'phases';
        await expectOrder(
          isPhases ? apiOrder : alphabetical,
          isPhases ? 'the API sequence' : 'A→Z',
        );

        // The shared sort control (ruling 7 of 2026-11-16, AECI-1795): an Aria
        // combobox whose listbox opens in the top layer.
        const trigger = page.locator('#main aec-listing-sort-select button[role="combobox"]');
        await expect(trigger).toHaveText(isPhases ? 'Project order' : 'Name (A–Z)');
        const choose = async (label: string) => {
          await untilHydrated(trigger);
          await expect(async () => {
            if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
            await page.getByRole('option', { name: label, exact: true }).click({ timeout: 2_000 });
            await expect(trigger).toHaveText(label, { timeout: 1_000 });
          }).toPass({ timeout: 15_000 });
        };

        await untilHydrated(trigger);
        await trigger.click();
        // A retrying assertion: the listbox renders after the click. The active
        // option also carries a decorative tick, so match each label's start.
        const labels = isPhases
          ? ['Project order', 'Name (A–Z)', 'Products']
          : ['Name (A–Z)', 'Products'];
        await expect(page.getByRole('option')).toHaveText(
          labels.map((l) => new RegExp(`^${l.replace(/[()]/g, '\\$&')}`)),
        );
        await page.keyboard.press('Escape');

        if (!isPhases) await page.evaluate(() => window.scrollTo(0, 200));
        const scrollBeforeSort = await page.evaluate(() => window.scrollY);
        await choose('Products');
        if (!isPhases) {
          expect(scrollBeforeSort).toBeGreaterThan(0);
          expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeSort);
        }
        // Sorting must reorder, never add or drop a card, so the set is invariant.
        await expect.poll(async () => [...(await slugs())].sort()).toEqual([...apiOrder].sort());
        await expectOrder(byProducts, 'product count');

        expect(new URL(page.url()).searchParams.get('sort')).toBe('products');
        expect(new URL(page.url()).searchParams.get('ref')).toBe('share');

        await choose('Name (A–Z)');
        await expectOrder(alphabetical, 'alphabetical');
        await expect(page).toHaveURL(/sort=name/);
        await page.goBack();
        await expect(trigger).toHaveText('Products');
        await expectOrder(byProducts, 'product count after Back');
        await page.goForward();
        await expect(trigger).toHaveText('Name (A–Z)');
        await expectOrder(alphabetical, 'alphabetical after Forward');

        if (isPhases) {
          await choose('Project order');
          await expectOrder(apiOrder, 'the API sequence again');
        }

        // A direct request must carry the chosen order in SSR HTML as well as
        // after hydration, while the canonical stays on the bare index path.
        const response = await request.get(`${path}?sort=products`);
        const html = await response.text();
        const server = await page.evaluate(
          ({ html, path }) => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return {
              slugs: [...doc.querySelectorAll(`#main a[href^="${path}/"]`)].map(
                (link) => link.getAttribute('href')?.split('/').pop() ?? '',
              ),
              canonical: doc.querySelector('link[rel="canonical"]')?.getAttribute('href'),
            };
          },
          { html, path },
        );
        expect(server.slugs).toEqual(byProducts);
        expect(server.canonical).toBe(`${new URL(response.url()).origin}${path}`);
        await page.goto(`${path}?sort=products`);
        await untilHydrated(trigger);
        await expect(trigger).toHaveText('Products');
        await expectOrder(byProducts, 'product count after hydration');
      });
    }

    test('has zero axe AA violations', async ({ page }) => {
      await page.goto(path);
      await expect(page.locator('app-root')).toBeAttached();

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();

      expect(results.violations, formatViolations(results.violations)).toEqual([]);
    });
  });
}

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
