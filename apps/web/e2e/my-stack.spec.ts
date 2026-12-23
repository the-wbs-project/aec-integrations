/**
 * AECI-2218 — My stack on the web (`docs/MY_STACK_SPEC.md` §4.5, §6, §16 A).
 *
 * 1. **The cached product page does not change.** The server renders one neutral "Add
 *    to my stack" sign-in link for every visitor (AECI-2508); the signed-in button, its
 *    menus, its status row and the notice mount after hydration only. These read the raw SSR HTML
 *    (`request.get`, no JS), which is what the edge caches, and compare the hero
 *    for a signed-out reader, a session-shaped cookie and, when one can be minted, a real
 *    session.
 * 2. **`/account/stack` is private.** A signed-out visitor is sent to sign in and the
 *    answer is `private, no-store`.
 * 3. **axe** on `/account/stack` and on the product hero with the button, for a real
 *    signed-in reader. Skips when no session can be minted (`auth-session.ts`).
 * 4. **The product hero's menus (AECI-2565).** "In my stack" opens a menu and never
 *    removes. With groups, the arrow and a resting mouse open "Add to <group>", and the
 *    arrow appearing moves nothing in the hero. axe on each open menu.
 *
 * Fixture-gated like `product-reviews.spec.ts`: self-skips when the dev DB has not
 * seeded `fixture-procore`.
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { expect, test } from './fixtures';
import { untilHydrated } from './hydration';
import { setupWrite } from './stack-setup-write';

const PRODUCT_SLUG = 'fixture-procore';
const PRODUCT_PATH = `/products/${PRODUCT_SLUG}`;

// Several tests write to the one signed-in reader's stack. Run the file in order, so a
// local `fullyParallel` run never races two of them.
test.describe.configure({ mode: 'default' });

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

/** `fixture-procore`'s id in `apps/api/seed/phase2-fixtures.sql`. */
const PRODUCT_ID = '00000000-0000-4000-8000-000000000062';

/** A write needs a same-origin `Origin` header, as the browser sends one. */
const WRITE_HEADERS = { origin: BASE_URL };

/** Empty the signed-in reader's stack, then save `fixture-procore` into Ungrouped. */
async function resetStack(page: import('@playwright/test').Page): Promise<void> {
  const del = await setupWrite(() =>
    page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }),
  );
  expect(del.ok()).toBe(true);
  const add = await setupWrite(() =>
    page.request.post('/api/account/stack/items', {
      headers: WRITE_HEADERS,
      data: { product_id: PRODUCT_ID, group_id: null },
    }),
  );
  expect(add.ok()).toBe(true);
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
      // AECI-2565: the group arrow and its menus are never in the server HTML.
      expect(html).not.toContain('stack-save-choose-group');
      expect(html).not.toContain('Choose a group');
    }
    const region = heroActionsRegion(anonymous);
    for (const html of renders.slice(1)) expect(heroActionsRegion(html)).toBe(region);
  });
});

test.describe('My stack — signed out, the button opens the sign-in dialog (AECI-2508, AECI-2477)', () => {
  test('a press records the intent and opens the dialog; Cancel forgets it', async ({ page }) => {
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await page.goto(PRODUCT_PATH);
    const link = page.getByTestId('stack-save-sign-in');
    await expect(link).toHaveText('Add to my stack');
    // The no-script fallback: a plain link to sign-in with the product as the return.
    await expect(link).toHaveAttribute('href', '/auth/login?return=%2Fproducts%2Ffixture-procore');
    // Before hydration the server's link is a plain link: it goes to sign-in and records
    // nothing, as with no script (§6). The dialog and the intent are the hydrated link's
    // job, so press that one.
    await untilHydrated(link);
    await link.click();
    const dialog = page.getByRole('dialog', { name: 'Sign in to save your stack' });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${PRODUCT_PATH}$`));
    const intent = await page.evaluate(() => localStorage.getItem('aeci.myStack.saveIntent'));
    expect(JSON.parse(intent ?? 'null')).toEqual({ productId: PRODUCT_ID, at: expect.any(Number) });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('aeci.myStack.saveIntent'))).toBeNull();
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

  test('/account/stack with an open dialog has no serious or critical axe violation', async ({
    page,
  }) => {
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await resetStack(page);
    await page.goto('/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');
    await page.getByTestId('stack-delete-trigger').click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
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

test.describe('My stack — the stack page flows (AECI-2507, mock-ups 3b to 3i)', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await context.addCookies(sessionCookies!);
  });

  test.afterEach(async ({ page }) => {
    if (sessionCookies) {
      await setupWrite(() => page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }));
    }
  });

  test('new group, move with the row menu, remove, then undo', async ({ page }) => {
    await resetStack(page);
    await page.goto('/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');

    // No group yet: no "Ungrouped" heading, and the row menu holds Remove only.
    await expect(page.getByRole('heading', { name: 'Ungrouped' })).toHaveCount(0);

    // "New group" opens the inline input with the neutral placeholder.
    await page.getByTestId('stack-new-group').click();
    const name = page.locator('#stack-new-group');
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute('placeholder', 'Preconstruction');
    await name.fill('Field tools');
    await name.press('Enter');
    await expect(page.getByTestId('stack-status')).toContainText('Added the group Field tools.');
    await expect(page.getByRole('heading', { name: 'Ungrouped' })).toBeVisible();

    // A duplicate name, ignoring case, is refused on the page.
    await page.getByTestId('stack-new-group').click();
    await page.locator('#stack-new-group').fill('field TOOLS');
    await page.locator('#stack-new-group').press('Enter');
    await expect(page.getByTestId('stack-group-error')).toHaveText(
      'You already have a group called Field tools.',
    );
    await page.locator('#stack-new-group').press('Escape');

    // Move with the row menu: the row confirms, and focus follows it.
    await page.getByRole('button', { name: 'Actions for Fixture Procore' }).click();
    await page.getByRole('button', { name: 'Move to Field tools' }).click();
    await expect(page.getByTestId('stack-item-moved')).toContainText('Moved to Field tools.');
    await expect(page.getByTestId('stack-item-link')).toBeFocused();

    // Remove turns the row into an undo line in place. Undo puts it back in the group.
    await page.getByRole('button', { name: 'Actions for Fixture Procore' }).click();
    await page.getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByTestId('stack-undo-line')).toContainText('Removed Fixture Procore.');
    await expect(page.getByTestId('stack-undo')).toBeFocused();
    await page.getByTestId('stack-undo').click();
    await expect(page.getByTestId('stack-status')).toContainText(
      'Fixture Procore is back in your stack.',
    );
    const group = page.getByTestId('stack-group').filter({ hasText: 'Field tools' });
    await expect(group.getByTestId('stack-item')).toHaveCount(1);
  });
});

/** No serious or critical axe violation on the stack page, the header left out. */
async function expectNoBlockingAxe(page: import('@playwright/test').Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .exclude('aec-site-header')
    .analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(blocking.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

test.describe('My stack — edge cases from the pre-launch test (AECI-2551)', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await context.addCookies(sessionCookies!);
  });

  test.afterEach(async ({ context, page }) => {
    // Some tests end the session: put it back so the cleanup can run.
    await context.addCookies(sessionCookies!);
    await setupWrite(() => page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }));
  });

  test('stack page: an expired session says so and offers sign-in back here', async ({
    context,
    page,
  }) => {
    await resetStack(page);
    await page.goto('/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');

    // The session ends while the page is open.
    await context.clearCookies();
    await page.getByRole('button', { name: 'Actions for Fixture Procore' }).click();
    await page.getByRole('button', { name: 'Remove' }).click();

    const step = page.getByTestId('stack-session-ended');
    await expect(step).toHaveCount(1);
    await expect(step).toHaveText(/Your session has ended\.\s+Sign in again/);
    await expect(page.getByTestId('stack-edit-error')).toHaveCount(0);
    await expect(page.getByTestId('stack-session-sign-in')).toHaveAttribute(
      'href',
      '/auth/login?return=%2Faccount%2Fstack',
    );
    await expectNoBlockingAxe(page);

    // A download saves no error file: no download starts, and the step stays.
    let downloaded = false;
    page.on('download', () => {
      downloaded = true;
    });
    await page.getByTestId('stack-download-json').click();
    await expect(step).toHaveCount(1);
    await expect(page.getByTestId('stack-download-error')).toHaveCount(0);
    expect(downloaded).toBe(false);
  });

  test('product page: an expired session offers sign-in and keeps the press', async ({
    context,
    page,
  }) => {
    await setupWrite(() => page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }));
    await page.goto(PRODUCT_PATH);
    const toggle = page.getByTestId('stack-save-button');
    await expect(toggle).toHaveText('Add to my stack');
    await untilHydrated(toggle);

    await context.clearCookies();
    await toggle.click();

    await expect(page.getByTestId('stack-session-ended')).toBeVisible();
    await expect(page.getByTestId('stack-save-status-row')).not.toContainText('Try again');
    await expect(page.getByTestId('stack-session-sign-in')).toHaveAttribute(
      'href',
      `/auth/login?return=${encodeURIComponent(PRODUCT_PATH)}`,
    );
    const intent = await page.evaluate(() => localStorage.getItem('aeci.myStack.saveIntent'));
    expect(JSON.parse(intent ?? '{}')).toMatchObject({ productId: PRODUCT_ID });
  });

  test('a download with a live session saves the file the API sent', async ({ page }) => {
    await resetStack(page);
    await page.goto('/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('stack-download-csv').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^my-stack-\d{4}-\d{2}-\d{2}\.csv$/);
  });

  test('a full stack and a full set of groups each say why their control is off', async ({
    page,
  }) => {
    // 200 products and 20 groups, served in place of the real read. The page reads
    // the list and the matches, nothing else.
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `e2e-item-${i}`,
      group_id: null,
      added_at: '2026-12-01T00:00:00.000Z',
      product: {
        id: `e2e-product-${i}`,
        name: `Product ${String(i).padStart(3, '0')}`,
        slug: null,
        logo_url: null,
        vendor_name: null,
        listed: false,
      },
    }));
    const groups = Array.from({ length: 20 }, (_, i) => ({
      id: `e2e-group-${i}`,
      label: `Group ${i + 1}`,
      position: i,
    }));
    await page.route('**/api/account/stack', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            json: {
              items,
              groups,
              settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00Z' },
              limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
            },
            headers: { 'Cache-Control': 'private, no-store' },
          })
        : route.continue(),
    );
    await page.route('**/api/account/stack/matches?*', (route) =>
      route.fulfill({ json: { data: [] } }),
    );
    await page.goto('/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');

    const hint = page.locator('#stack-add-hint');
    await expect(hint).toHaveText('Your stack is full. Remove a product to add another.');
    await expect(page.locator('#stack-add-product')).toHaveAttribute(
      'aria-describedby',
      /stack-add-hint/,
    );

    const newGroup = page.getByTestId('stack-new-group');
    await expect(newGroup).toHaveAttribute('aria-disabled', 'true');
    await expect(newGroup).toHaveAttribute('aria-describedby', 'stack-groups-full');
    await expect(page.getByTestId('stack-groups-full')).toHaveText('You can have up to 20 groups.');
    await expectNoBlockingAxe(page);
  });
});

/** Empty the reader's stack and give it these groups. Returns their ids by label. */
async function stackWithGroups(
  page: import('@playwright/test').Page,
  labels: string[],
): Promise<Record<string, string>> {
  const del = await setupWrite(() =>
    page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }),
  );
  expect(del.ok()).toBe(true);
  const ids: Record<string, string> = {};
  for (const label of labels) {
    const res = await setupWrite(() =>
      page.request.post('/api/account/stack/groups', {
        headers: WRITE_HEADERS,
        data: { label },
      }),
    );
    expect(res.ok(), `create the group ${label}`).toBe(true);
    for (const g of ((await res.json()) as { groups: { id: string; label: string }[] }).groups) {
      ids[g.label] = g.id;
    }
  }
  return ids;
}

/** axe on the hero and the open menu, which the overlay draws at the end of the page. */
async function expectNoBlockingAxeOnHero(page: import('@playwright/test').Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .include('aec-product-hero')
    .include('.cdk-overlay-container')
    .analyze();
  const blocking = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(blocking.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

test.describe('My stack — the product hero button and its menus (AECI-2565)', () => {
  // Room for setupWrite to wait out the write limiter.
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  test.beforeEach(async ({ context, page }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await context.addCookies(sessionCookies!);
    await page.setViewportSize({ width: 1440, height: 1000 });
  });

  test.afterEach(async ({ page }) => {
    if (sessionCookies) {
      await setupWrite(() => page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }));
    }
  });

  test('no groups: a press saves, and "In my stack" opens a menu that never removes on a press', async ({
    page,
  }) => {
    await stackWithGroups(page, []);
    await page.goto(PRODUCT_PATH);
    const button = page.getByTestId('stack-save-button');
    await expect(button).toHaveText('Add to my stack');
    await untilHydrated(button);
    await expect(page.getByTestId('stack-save-choose-group')).toHaveCount(0);

    await button.click();
    await expect(page.getByTestId('stack-save-status')).toHaveText('Saved to your stack.');
    await expect(button).toHaveText('In my stack');
    await expect(button).toHaveAttribute('aria-haspopup', 'menu');
    await expect(button).toHaveAttribute('aria-expanded', 'false');

    await button.click();
    const menu = page.getByRole('menu', { name: 'In my stack' });
    await expect(menu).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.getByRole('menuitem')).toHaveText(['Remove from my stack', 'View my stack']);
    await expect(menu.getByRole('menuitemradio')).toHaveCount(0);
    // AECI-2681: a second Enter must not remove, so focus starts on the link.
    await expect(menu.getByRole('menuitem', { name: 'View my stack' })).toBeFocused();
    // Nothing was removed by the press.
    await expect(page.getByTestId('stack-save-status')).toHaveText('Saved to your stack.');
    await expectNoBlockingAxeOnHero(page);

    // Escape closes it and returns focus to the button.
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(button).toBeFocused();

    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: 'View my stack' })).toBeFocused();
    await page.keyboard.press('Home');
    await expect(menu.getByRole('menuitem', { name: 'Remove from my stack' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('stack-save-status')).toHaveText('Removed from your stack.');
    await expect(button).toHaveText('Add to my stack');
    await expect(button).toBeFocused();
    await page.getByTestId('stack-save-undo').click();
    await expect(page.getByTestId('stack-save-status')).toHaveText('Back in your stack.');
    await expect(button).toHaveText('In my stack');
  });

  test('with groups: hover and the arrow open "Add to <group>", and the menu moves it', async ({
    page,
  }) => {
    await stackWithGroups(page, ['Field tools', 'Preconstruction']);
    await page.goto(PRODUCT_PATH);
    const button = page.getByTestId('stack-save-button');
    await untilHydrated(button);
    const arrow = page.getByTestId('stack-save-choose-group');
    await expect(arrow).toBeVisible();
    await expect(arrow).toHaveAttribute('aria-haspopup', 'menu');
    await expect(arrow).toHaveAccessibleName('Choose a group');
    const list = page.getByRole('menu', { name: 'Choose a group' });

    // Hover with a mouse opens the list after a short rest, and moves no focus.
    await button.hover();
    await expect(list).toBeVisible();
    await expect(list.getByRole('menuitem')).toHaveText([
      'Add to Field tools',
      'Add to Preconstruction',
      'Ungrouped',
    ]);
    await expect(button).not.toBeFocused();
    // It never covers the button.
    const b = (await button.boundingBox())!;
    const l = (await list.boundingBox())!;
    expect(l.y >= b.y + b.height || l.y + l.height <= b.y).toBe(true);
    // The pointer crosses into the list: it stays.
    await list.getByRole('menuitem', { name: 'Ungrouped' }).hover();
    await page.waitForTimeout(400);
    await expect(list).toBeVisible();
    await expectNoBlockingAxeOnHero(page);
    // Escape closes it without a pointer move.
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await page.mouse.move(1, 1);

    // The keyboard: the arrow opens it on its first item.
    await arrow.focus();
    await page.keyboard.press('Enter');
    await expect(list.getByRole('menuitem', { name: 'Add to Field tools' })).toBeFocused();
    await expectNoBlockingAxeOnHero(page);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('stack-save-status')).toHaveText('Saved to Field tools.');
    await expect(button).toBeFocused();
    await expect(arrow).toHaveCount(0);

    // "In my stack": the Group set ticks Field tools. Choosing another moves it.
    await button.click();
    const menu = page.getByRole('menu', { name: 'In my stack' });
    const set = menu.getByRole('group', { name: 'Group' });
    await expect(set.getByRole('menuitemradio')).toHaveText([
      'Field tools',
      'Preconstruction',
      'Ungrouped',
    ]);
    await expect(set.getByRole('menuitemradio', { name: 'Field tools' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expectNoBlockingAxeOnHero(page);
    await set.getByRole('menuitemradio', { name: 'Preconstruction' }).click();
    await expect(page.getByTestId('stack-save-status')).toHaveText('Moved to Preconstruction.');
    const res = await page.request.get('/api/account/stack');
    const body = (await res.json()) as { items: { group_id: string | null }[] };
    expect(body.items).toHaveLength(1);
  });

  test('Enter twice on "In my stack" moves nothing, and the set names Ungrouped (AECI-2681)', async ({
    page,
  }) => {
    const ids = await stackWithGroups(page, ['Field tools', 'Preconstruction']);
    const save = (group_id: string | null) =>
      setupWrite(() =>
        page.request.post('/api/account/stack/items', {
          headers: WRITE_HEADERS,
          data: { product_id: PRODUCT_ID, group_id },
        }),
      );
    const places = async () => {
      const body = (await (await page.request.get('/api/account/stack')).json()) as {
        items: { group_id: string | null }[];
      };
      return body.items.map((i) => i.group_id);
    };
    expect((await save(ids['Preconstruction']!)).ok()).toBe(true);
    await page.goto(PRODUCT_PATH);
    const button = page.getByTestId('stack-save-button');
    await expect(button).toHaveText('In my stack');
    await untilHydrated(button);
    await button.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'In my stack' });
    await expect(menu.getByRole('menuitemradio', { name: 'Preconstruction' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    expect(await places()).toEqual([ids['Preconstruction']]);

    // In one group and in no group: two places, one group.
    expect((await save(null)).ok()).toBe(true);
    await page.reload();
    await expect(button).toHaveText('In my stack');
    await untilHydrated(button);
    await button.click();
    await expect(menu.getByRole('group', { name: 'In 1 group and Ungrouped' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'View my stack' })).toBeFocused();
    expect(await places()).toHaveLength(2);
  });

  test('with many groups, both menus stay on a short screen and scroll (AECI-2681)', async ({
    page,
  }) => {
    const longName = 'W'.repeat(40);
    const labels = [longName, ...Array.from({ length: 7 }, (_, i) => `Office ${i + 1}`)];
    await stackWithGroups(page, labels);
    const sizes = [
      { width: 1366, height: 650 },
      { width: 1440, height: 780 },
      { width: 390, height: 664 },
    ];
    const button = page.getByTestId('stack-save-button');
    const fits = async (menu: import('@playwright/test').Locator, height: number) => {
      await expect(menu).toBeVisible();
      const m = (await menu.boundingBox())!;
      const b = (await button.boundingBox())!;
      expect(m.y, 'the top is on screen').toBeGreaterThanOrEqual(0);
      expect(m.y + m.height, 'the bottom is on screen').toBeLessThanOrEqual(height);
      expect(m.y >= b.y + b.height || m.y + m.height <= b.y, 'off the button').toBe(true);
      const items = await menu.locator('[role^="menuitem"]').evaluateAll((els) =>
        els.map((el) => ({
          height: el.getBoundingClientRect().height,
          cut: el.scrollWidth > el.clientWidth + 1,
        })),
      );
      expect(items.every((i) => i.height >= 44 && !i.cut)).toBe(true);
      // The keyboard brings the last and first items into view.
      await page.keyboard.press('End');
      await expect(menu.locator('[role^="menuitem"]').last()).toBeInViewport({ ratio: 0.9 });
      await page.keyboard.press('Home');
      await expect(menu.locator('[role^="menuitem"]').first()).toBeInViewport({ ratio: 0.9 });
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    };
    const open = async (size: { width: number; height: number }) => {
      await page.setViewportSize(size);
      await page.goto(PRODUCT_PATH);
      await untilHydrated(button);
      await button.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    };
    for (const size of sizes) {
      await open(size);
      await page.getByTestId('stack-save-choose-group').press('Enter');
      await fits(page.getByRole('menu', { name: 'Choose a group' }), size.height);
    }
    await button.click();
    await expect(button).toHaveText('In my stack');
    for (const size of sizes) {
      await open(size);
      await button.press('Enter');
      await fits(page.getByRole('menu', { name: 'In my stack' }), size.height);
    }
  });

  test('a quick click with groups still saves in no group', async ({ page }) => {
    await stackWithGroups(page, ['Field tools']);
    await page.goto(PRODUCT_PATH);
    const button = page.getByTestId('stack-save-button');
    await untilHydrated(button);
    await expect(page.getByTestId('stack-save-choose-group')).toBeVisible();
    await button.click();
    await expect(page.getByTestId('stack-save-status')).toHaveText('Saved to your stack.');
    const body = (await (await page.request.get('/api/account/stack')).json()) as {
      items: { group_id: string | null }[];
    };
    expect(body.items.map((i) => i.group_id)).toEqual([null]);
  });

  // The arrow appears after the list loads. It must move nothing in the hero: the hero
  // with groups lays out exactly as the hero without (CACHE_STRATEGY.md §6.1, CLS). Two
  // writes in all, so the run stays under the 30-a-minute write limiter.
  test('the arrow appearing moves nothing in the hero, at every width', async ({ page }) => {
    test.setTimeout(240_000);
    const widths = [320, 390, 480, 616, 640, 768, 1024, 1120, 1440];
    const layout = async () => {
      const out: Record<number, unknown> = {};
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(PRODUCT_PATH);
        const button = page.getByTestId('stack-save-button');
        await untilHydrated(button);
        await expect(page.getByTestId('stack-save-status-row')).toBeVisible();
        out[width] = await page.evaluate(() => {
          const rect = (id: string) => {
            const r = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
            return [r.x, r.y, r.height].map(Math.round);
          };
          return {
            actions: rect('hero-band-actions'),
            control: rect('stack-save-control'),
            button: [rect('stack-save-button')[2]],
            status: rect('stack-save-status-row'),
            grid: rect('hero-band-grid'),
          };
        });
      }
      return out;
    };
    await stackWithGroups(page, []);
    const without = await layout();
    await stackWithGroups(page, ['Field tools']);
    const withGroups = await layout();
    await expect(page.getByTestId('stack-save-choose-group')).toBeVisible();
    expect(withGroups).toEqual(without);

    // The narrowest share of the row (176px at 616): "In my stack" stays one 44px line.
    await page.setViewportSize({ width: 616, height: 900 });
    await page.goto(PRODUCT_PATH);
    const button = page.getByTestId('stack-save-button');
    await untilHydrated(button);
    await button.click();
    await expect(button).toHaveText('In my stack');
    expect((await button.boundingBox())!.height).toBe(44);
  });
});
