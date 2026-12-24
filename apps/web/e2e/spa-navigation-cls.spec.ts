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
 * AECI-2666: a short page keeps the footer below the fold.
 *
 * On a page shorter than the window the footer used to start inside the first
 * screen, and content that rendered late pushed it out of view. Signed in, the
 * account page scored 0.55 and /welcome 0.34 locally. `main` is now at least one
 * viewport tall, so the footer starts below the fold.
 *
 * The pages are the ones PostHog named with the footer as the shift source since
 * the Dec 13 deploy. Each is loaded signed out and signed in where both render,
 * at the usual window and at a tall one from the field (1348×1194), where more
 * pages are shorter than the screen. `{product}` and `{adminVendor}` are filled
 * from the local catalog. The offer token is unknown, which still makes the page
 * ask the API and grow when it answers.
 *
 * Two checks: no shift may move the footer at all, and the page stays below 0.1.
 * Without the floor `/account`, `/welcome`, the offer page and the admin vendor
 * page moved the footer. Sign-in, list-your-product and product claim did not
 * reproduce locally. They stay here so a regression on them is caught.
 */
test.describe('a short page keeps the footer below the fold (AECI-2666)', () => {
  const NO_SESSION = 'admin session could not be minted (SUPABASE_TEST_USER_* unset)';
  let cookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;

  test.beforeAll(async () => {
    const baseURL = test.info().project.use.baseURL;
    if (baseURL) cookies = await mintSessionCookies(baseURL);
  });

  const PAGES: { path: string; signedIn: boolean }[] = [
    { path: '/auth/login', signedIn: false },
    { path: '/claims/offer?token=abcdefabcdefabcdefabcdef', signedIn: false },
    { path: '/claims/offer?token=abcdefabcdefabcdefabcdef', signedIn: true },
    { path: '/vendor-program/list-your-product', signedIn: false },
    { path: '/vendor-program/list-your-product', signedIn: true },
    { path: '/products/{product}/claim', signedIn: false },
    { path: '/products/{product}/claim', signedIn: true },
    { path: '/account', signedIn: true },
    { path: '/welcome', signedIn: true },
    { path: '/admin/vendors/{adminVendor}', signedIn: true },
  ];

  const WINDOWS = [VIEWPORT, { width: 1348, height: 1194 }];

  for (const viewport of WINDOWS)
    for (const { path, signedIn } of PAGES) {
      test(`${path} as a direct load, signed ${signedIn ? 'in' : 'out'}, ${viewport.width}×${viewport.height}`, async ({
        page,
        context,
        request,
      }) => {
        await page.setViewportSize(viewport);
        if (signedIn) {
          test.skip(!cookies, NO_SESSION);
          await context.addCookies(cookies!);
        }

        let url = path;
        if (url.includes('{product}')) {
          const res = await request.get('/api/products?perPage=1&sort=name');
          const slug = ((await res.json()) as { data?: { slug: string }[] }).data?.[0]?.slug;
          test.skip(!slug, 'the local catalog has no product');
          url = url.replace('{product}', slug!);
        }
        if (url.includes('{adminVendor}')) {
          await page.goto('/admin/vendors', { waitUntil: 'networkidle' });
          const href = await page
            .locator('main a[href^="/admin/vendors/"]')
            .first()
            .getAttribute('href');
          test.skip(!href, 'the local catalog has no vendor');
          url = href!;
        }

        // The local API answers before anything renders late, which hides the shift.
        // In the field a slow answer lands after first paint, so hold each browser
        // call to /api/ for 800ms, as a slow connection does.
        await page.route('**/api/**', async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 800));
          await route.continue();
        });
        await observeShifts(page);
        await page.goto(url, { waitUntil: 'networkidle' });
        await untilAppStable(page);
        // A fixed wait on purpose: the observer needs a window to watch.
        await page.waitForTimeout(1500);

        const shifts = (
          await page.evaluate(() => (window as unknown as { __shifts: Shift[] }).__shifts)
        ).filter((s) => !s.input);
        expect(
          shifts.filter((s) => s.sources.includes('AEC-SITE-FOOTER')),
          `the footer moved: ${describe(shifts)}`,
        ).toEqual([]);
        expect(total(shifts), describe(shifts)).toBeLessThan(0.1);
      });
    }
});
