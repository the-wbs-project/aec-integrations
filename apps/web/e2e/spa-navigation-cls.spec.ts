import type { Page } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { findCatalogPair } from './catalog-pairs';
import { expect, test } from './fixtures';
import { untilAppStable } from './hydration';

/**
 * AECI-2503: Back and Forward must not shift the page.
 *
 * On Back the router swaps the page and restores scroll in the same frame. Before
 * AECI-2503 the footer and the consent-banner reserve persisted across routes, so they
 * landed on screen somewhere new. Chrome scored that about 0.82 at 1256×790, and the
 * Back button is not input on the page, so the browser never excused it. Field CLS
 * after in-app navigation sat at p75 1.0 (AECI-2470). The fix re-creates both nodes on
 * every navigation (`footerKey` in `app.ts`); the browser does not score a node
 * inserted in that frame.
 *
 * Every hop is a client-side navigation off one document, so one observer sees all of
 * them. Only shifts after the Back starts are counted, and only those the browser does
 * not excuse as recent input.
 */

const VIEWPORT = { width: 1256, height: 790 };

interface Shift {
  t: number;
  value: number;
  input: boolean;
  sources: string[];
}

async function observeShifts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __shifts: Shift[] };
    w.__shifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        startTime: number;
        value: number;
        hadRecentInput: boolean;
        sources: { node: Node | null }[];
      }[]) {
        w.__shifts.push({
          t: entry.startTime,
          value: entry.value,
          input: entry.hadRecentInput,
          sources: entry.sources.map((s) => s.node?.nodeName ?? '?'),
        });
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
}

/** Goes Back without input on the page, then returns the unexcused CLS it caused. */
async function backAndMeasure(page: Page, expectedPath: string): Promise<Shift[]> {
  const start = await page.evaluate(() => performance.now());
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL((url) => url.pathname === expectedPath);
  // A fixed wait on purpose: the observer needs a window to watch.
  await page.waitForTimeout(1500);
  const shifts = await page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts);
  return shifts.filter((s) => s.t >= start && !s.input);
}

function total(shifts: Shift[]): number {
  return shifts.reduce((sum, s) => sum + s.value, 0);
}

function describe(shifts: Shift[]): string {
  return shifts.map((s) => `${s.value.toFixed(4)} [${s.sources.join(',')}]`).join('; ');
}

test.describe('Back and Forward do not shift the page (AECI-2503)', () => {
  test.use({ viewport: VIEWPORT });

  test('pair page at its bottom → footer link to /legal/terms → Back', async ({
    page,
    request,
  }) => {
    const pair = await findCatalogPair(request);
    test.skip(pair === null, 'no integration in the local catalog to build a pair from');
    const pairPath = `/products/${pair!.context}/integrations/${pair!.other}`;

    await observeShifts(page);
    await page.goto(pairPath, { waitUntil: 'networkidle' });
    await untilAppStable(page);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.locator('aec-site-footer a[href="/legal/terms"]').click();
    await expect(page).toHaveURL(/\/legal\/terms$/);
    await expect(page.locator('h1')).toBeVisible();
    await page.waitForTimeout(500);

    const shifts = await backAndMeasure(page, pairPath);
    expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
  });

  test('product page at its bottom → pair page → Back', async ({ page, request }) => {
    const pair = await findCatalogPair(request);
    test.skip(pair === null, 'no integration in the local catalog to build a pair from');
    const productPath = `/products/${pair!.context}`;
    const pairPath = `${productPath}/integrations/${pair!.other}`;

    await observeShifts(page);
    await page.goto(productPath, { waitUntil: 'networkidle' });
    await untilAppStable(page);

    const link = page.locator(`#main a[href="${pairPath}"]`).first();
    test.skip((await link.count()) === 0, 'the product page lists no link to the pair');
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await link.click();
    await expect(page).toHaveURL((url) => url.pathname === pairPath);
    await page.waitForTimeout(500);

    const shifts = await backAndMeasure(page, productPath);
    expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
  });
});

/**
 * AECI-2504: a link to a listing swaps in at full height.
 *
 * The listing resolver used to prefetch page 1 on the server only. After a client
 * navigation `/products` activated with no rows and grew about 0.4s later, which
 * pushed the mailing-list band out of view (0.22 on production). The resolver now
 * fetches page 1 in the browser before the route activates.
 *
 * The click is synthetic (`element.click()`), so the browser does not excuse the
 * shifts that follow it as recent input. A real click excuses the first 500ms, and
 * a local API answers inside that window, so a real click would hide the regression
 * here even though slower field connections pay for it.
 */
test.describe('a link to a listing does not shift the page (AECI-2504)', () => {
  test.use({ viewport: VIEWPORT });

  /** Load `from`, click the first `selector` link, and return the non-input shifts. */
  async function clickAndMeasure(
    page: Page,
    from: string,
    selector: string,
    to: RegExp,
  ): Promise<Shift[]> {
    await observeShifts(page);
    await page.goto(from, { waitUntil: 'networkidle' });
    await untilAppStable(page);

    const start = await page.evaluate(() => performance.now());
    await page.evaluate((sel) => document.querySelector<HTMLAnchorElement>(sel)?.click(), selector);
    await expect(page).toHaveURL((url) => to.test(url.pathname));
    await page.waitForLoadState('networkidle');
    // A fixed wait on purpose: the observer needs a window to watch.
    await page.waitForTimeout(1500);

    return (
      await page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts)
    ).filter((s) => s.t >= start && !s.input);
  }

  test('/legal/terms → footer link to /products', async ({ page }) => {
    const shifts = await clickAndMeasure(
      page,
      '/legal/terms',
      'aec-site-footer a[href="/products"]',
      /^\/products$/,
    );
    expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
  });

  // The taxonomy browse grid fetches its first page with the term.
  test('/categories → a category page', async ({ page }) => {
    const shifts = await clickAndMeasure(
      page,
      '/categories',
      'main a[href^="/categories/"]',
      /^\/categories\/[a-z0-9-]+$/,
    );
    expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
  });
});

/**
 * AECI-2505: an admin screen loads without pushing the footer.
 *
 * Most admin screens fetch after render and show one "Loading…" line first. The
 * footer used to sit on screen during that state and was pushed down when the
 * table arrived. The shell's content pane is now at least one viewport tall, so
 * the footer starts below the fold and the growth happens off screen.
 */
test.describe('an admin screen loads without shifting the page (AECI-2505)', () => {
  test.use({ viewport: VIEWPORT });

  const NO_SESSION = 'admin session could not be minted (SUPABASE_TEST_USER_* unset)';
  let cookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;

  test.beforeAll(async () => {
    const baseURL = test.info().project.use.baseURL;
    if (baseURL) cookies = await mintSessionCookies(baseURL);
  });

  test.beforeEach(() => test.skip(!cookies, NO_SESSION));

  for (const path of ['/admin/overview', '/admin/reindex']) {
    test(`${path} as a direct load`, async ({ page, context }) => {
      await context.addCookies(cookies!);
      await observeShifts(page);
      await page.goto(path, { waitUntil: 'networkidle' });
      await untilAppStable(page);
      // A fixed wait on purpose: the observer needs a window to watch.
      await page.waitForTimeout(1500);

      const shifts = (
        await page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts)
      ).filter((s) => !s.input);
      expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
    });
  }
});

/**
 * AECI-2679: a link from one product page to another does not shift the page.
 *
 * The router reuses the product page when only the slug changes. The old hero,
 * facts card and bands moved into their new places in one frame (0.19 at 390px).
 * The page is now keyed on the product, so the swap inserts fresh nodes, which
 * the browser does not score.
 */
test.describe('a link from one product to another does not shift the page (AECI-2679)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('a product page → another product it links to', async ({ page }) => {
    await observeShifts(page);
    await page.goto('/products', { waitUntil: 'networkidle' });
    await untilAppStable(page);
    await page.evaluate(() =>
      document.querySelector<HTMLAnchorElement>('main a[href^="/products/"]')?.click(),
    );
    await expect(page).toHaveURL((url) => /^\/products\/[a-z0-9-]+$/.test(url.pathname));
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(500);

    const first = new URL(page.url()).pathname;
    const start = await page.evaluate(() => performance.now());
    const target = await page.evaluate((current) => {
      const link = [
        ...document.querySelectorAll<HTMLAnchorElement>('main a[href^="/products/"]'),
      ].find((a) => /^\/products\/[a-z0-9-]+$/.test(a.pathname) && a.pathname !== current);
      link?.click();
      return link?.pathname ?? null;
    }, first);
    test.skip(!target, `${first} links to no other product`);
    await expect(page).toHaveURL((url) => url.pathname === target);
    await page.waitForLoadState('networkidle');
    // A fixed wait on purpose: the observer needs a window to watch.
    await page.waitForTimeout(1500);

    const shifts = (
      await page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts)
    ).filter((s) => s.t >= start && !s.input);
    expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
  });
});
