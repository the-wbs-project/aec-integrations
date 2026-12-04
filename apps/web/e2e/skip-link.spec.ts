import { type APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures';
import { untilHydrated } from './hydration';

// AECI-1839: with `<base href="/">` a bare `href="#main"` resolved to `/#main`, so the skip
// link loaded the home page on every route except `/`. These specs pin the path-preserving
// href in the server HTML (pre-hydration) and the hydrated Tab + Enter behaviour.

const PAGES = ['/docs', '/docs/reviewers/requests-and-corrections', '/legal/terms'];

// Listing, pair and search routes keep query params in the SSR href (AECI-1839).
// One listing case runs (AECI-2027): the utm case below takes the same route and
// runtime branch, and `skip-link.component.spec.ts` pins the page and sort href.
const QUERY_CASES: readonly [string, string][] = [
  [
    '/products/revit/integrations/procore?view=basic',
    '/products/revit/integrations/procore?view=basic#main',
  ],
  ['/search?q=x', '/search?q=x#main'],
  // AECI-1848: the /unsubscribe token case is pinned by the Enter test below, which follows
  // the SSR href with JavaScript off and lands on ?token=x#main.
  // AECI-1848 review — /contact is not edge-cached, so its 200 render keeps the topic.
  ['/contact?topic=add-product', '/contact?topic=add-product#main'],
  ['/products?utm_source=x&page=2', '/products?page=2#main'],
];

async function firstProductPath(request: APIRequestContext): Promise<string | null> {
  const html = await (await request.get('/products')).text();
  return html.match(/href="(\/products\/[a-z0-9-]+)"/)?.[1] ?? null;
}

test.describe('skip link (AECI-1839)', () => {
  test.describe('with JavaScript off', () => {
    test.use({ javaScriptEnabled: false });
    for (const [url, expected] of QUERY_CASES) {
      test(`${url} renders ${expected}`, async ({ page }) => {
        await page.goto(url);
        await expect(page.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute(
          'href',
          expected,
        );
      });
    }

    // AECI-1848 — with JavaScript off, Enter on the skip link is a real navigation. It must
    // keep the token, or the page falls back to the "open the link in the email" state.
    test('Enter on the skip link keeps the unsubscribe token', async ({ page }) => {
      await page.goto('/unsubscribe?token=x');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/unsubscribe\?token=x#main$/);
      await expect(page.getByRole('button', { name: 'Unsubscribe' })).toBeVisible();
    });
  });

  test('server HTML carries a path-preserving href, never a bare fragment', async ({ request }) => {
    const product = await firstProductPath(request);
    test.skip(product === null, 'no products seeded in this environment');
    for (const path of [product as string, ...PAGES]) {
      const html = await (await request.get(`${path}?utm_source=x`)).text();
      const href = html.match(/<a[^>]*href="([^"]*)"[^>]*>\s*Skip to main content/)?.[1];
      expect(href, `skip link href on ${path}`).toBe(`${path}#main`);
    }
  });

  for (const target of ['product', ...PAGES]) {
    test(`Tab then Enter on ${target} stays on the page and focuses main`, async ({
      page,
      request,
    }) => {
      const path = target === 'product' ? await firstProductPath(request) : target;
      test.skip(path === null, 'no products seeded in this environment');
      await page.goto(`${path}?probe=1`);
      const link = page.getByRole('link', { name: 'Skip to main content' });
      // The skip link has no listener, so it never carries `jsaction`. The hydrated href is the
      // gate: it carries the query, which the server render does not.
      await expect(link).toHaveAttribute('href', `${path}?probe=1#main`, { timeout: 15_000 });

      let documentLoads = 0;
      page.on('request', (r) => {
        if (r.resourceType() === 'document') documentLoads++;
      });
      const pathname = new URL(page.url()).pathname;

      await page.keyboard.press('Tab');
      await expect(link).toBeFocused();

      // AECI-1777, folded in here for /docs (AECI-2027): the focused skip link is a 44px
      // target with the 12px control radius and a 3px ring at a 3px offset.
      if (target === '/docs') {
        await test.step('is 44px high with a 12px radius and a 3px ring when focused', async () => {
          const style = await link.evaluate((el) => {
            const s = getComputedStyle(el);
            return {
              height: el.getBoundingClientRect().height,
              radius: s.borderTopLeftRadius,
              outlineWidth: s.outlineWidth,
              outlineStyle: s.outlineStyle,
              outlineOffset: s.outlineOffset,
            };
          });
          expect(style.height).toBe(44);
          expect(style.radius).toBe('12px');
          expect(style.outlineStyle).toBe('solid');
          expect(style.outlineWidth).toBe('3px');
          expect(style.outlineOffset).toBe('3px');
        });
      }

      await page.keyboard.press('Enter');

      await expect(page.locator('main#main')).toBeFocused();
      const after = new URL(page.url());
      expect(after.pathname).toBe(pathname);
      expect(after.search).toBe('?probe=1');
      expect(after.hash).toBe('#main');
      expect(documentLoads).toBe(0);
    });
  }

  test('still correct after a client-side navigation', async ({ page, request }) => {
    const product = await firstProductPath(request);
    test.skip(product === null, 'no products seeded in this environment');
    await page.goto('/products');
    const row = page.locator(`#main a[href="${product}"]`).first();
    await untilHydrated(row);
    await row.click();
    await expect(page).toHaveURL(new RegExp(`${product}$`));
    await expect(page.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute(
      'href',
      `${product}#main`,
    );
  });
});
