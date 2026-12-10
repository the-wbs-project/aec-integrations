/**
 * AECI-2218 — My stack on the web (`docs/MY_STACK_SPEC.md` §4.5, §6, §16 A).
 *
 * 1. **The cached product page does not change.** The server renders one neutral "Add
 *    to my stack" sign-in link for every visitor (AECI-2508); the toggle, its status row
 *    and the notice mount after hydration only. These read the raw SSR HTML
 *    (`request.get`, no JS), which is what the edge caches, and compare the hero
 *    for a signed-out reader, a session-shaped cookie and, when one can be minted, a real
 *    session.
 * 2. **`/account/stack` is private.** A signed-out visitor is sent to sign in and the
 *    answer is `private, no-store`.
 * 3. **axe** on `/account/stack` and on the product hero with the button, for a real
 *    signed-in reader. Skips when no session can be minted (`auth-session.ts`).
 *
 * Fixture-gated like `product-reviews.spec.ts`: self-skips when the dev DB has not
 * seeded `fixture-procore`.
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { expect, test } from './fixtures';

const PRODUCT_SLUG = 'fixture-procore';
const PRODUCT_PATH = `/products/${PRODUCT_SLUG}`;

let productSeeded = false;
let sessionCookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;

test.beforeAll(async () => {
  const ctx = await playwrightRequest.newContext({ baseURL: BASE_URL });
  try {
    const res = await ctx.get(`/api/products/${PRODUCT_SLUG}`, { maxRedirects: 0 });
    productSeeded = res.ok();
  } finally {
    await ctx.dispose();
  }
  sessionCookies = await mintSessionCookies(BASE_URL, 'admin');
});

/** The hero from its actions row to the end of the band: where the button would sit. */
function heroActionsRegion(html: string): string {
  const start = html.indexOf('data-testid="hero-band-actions"');
  const end = html.indexOf('</aec-hero-band>', start);
  expect(start, 'the hero actions row is in the SSR HTML').toBeGreaterThan(-1);
  return html.slice(start, end);
}

function cookieHeader(cookies: { name: string; value: string }[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

test.describe('My stack — the cached product page is the same for every reader (AECI-2508)', () => {
  test('SSR HTML is the neutral sign-in link only, signed in or out', async ({ request }) => {
    test.skip(!productSeeded, 'fixture-procore not seeded');

    const anonymous = await (await request.get(PRODUCT_PATH, { maxRedirects: 0 })).text();
    const forged = await (
      await request.get(PRODUCT_PATH, {
        maxRedirects: 0,
        headers: { cookie: 'sb-proj-auth-token=forged' },
      })
    ).text();
    const renders = [anonymous, forged];
    if (sessionCookies) {
      const real = await request.get(PRODUCT_PATH, {
        maxRedirects: 0,
        headers: { cookie: cookieHeader(sessionCookies) },
      });
      renders.push(await real.text());
    }

    for (const html of renders) {
      // MY_STACK_ENABLED is "true" on local dev and staging, where this runs.
      expect(html).toContain('data-testid="stack-save-sign-in"');
      expect(html).toContain('/auth/login?return=%2Fproducts%2Ffixture-procore');
      expect(html).not.toContain('data-testid="stack-save-button"');
      expect(html).not.toContain('aec-stack-save-status');
      expect(html).not.toContain('aec-stack-notice');
      expect(html).not.toContain('In my stack');
    }
    const region = heroActionsRegion(anonymous);
    for (const html of renders.slice(1)) expect(heroActionsRegion(html)).toBe(region);
  });
});

test.describe('My stack — signed out, the button goes to sign-in (AECI-2508)', () => {
  test('a press records the intent for this product and opens sign-in', async ({ page }) => {
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await page.goto(PRODUCT_PATH);
    const link = page.getByTestId('stack-save-sign-in');
    await expect(link).toHaveText('Add to my stack');
    await link.click();
    await expect(page).toHaveURL(/\/auth\/login\?return=%2Fproducts%2Ffixture-procore$/);
    const intent = await page.evaluate(() => localStorage.getItem('aeci.myStack.saveIntent'));
    expect(intent).toContain('"productId"');
  });
});

test.describe('My stack — /account/stack is private (AECI-2218)', () => {
  test('a signed-out visitor is sent to sign in, never cached', async ({ request }) => {
    const res = await request.get('/account/stack', { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(res.headers()['location']).toBe('/auth/login?return=%2Faccount%2Fstack');
    expect(res.headers()['cache-control']).toBe('private, no-store');
  });
});

test.describe('My stack — signed in, axe (AECI-2218)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    await context.addCookies(sessionCookies!);
  });

  test('/account/stack has no serious or critical axe violation', async ({ page }) => {
    await page.goto('/account/stack');
    const live = page.getByTestId('stack-live');
    // MY_STACK_ENABLED is "true" on local dev and staging, where this runs.
    await expect(live).toContainText('Your stack has loaded.');
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .exclude('aec-site-header')
      .analyze();
    const blocking = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(blocking.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });

  test('the product hero with "Add to my stack" has no serious or critical axe violation', async ({
    page,
  }) => {
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await page.goto(PRODUCT_PATH);
    await expect(page.getByTestId('stack-save-button')).toBeVisible();
    await expect(page.getByTestId('stack-save-status-row')).toBeVisible();
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .include('aec-product-hero')
      .analyze();
    const blocking = results.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(blocking.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });
});
