/**
 * AECI-2219 — "Works with my stack" and the match count on the browse pages
 * (`docs/MY_STACK_SPEC.md` §13, `CACHE_STRATEGY.md` §6.1).
 *
 * 1. **The cached HTML is the same with and without a stack.** Reads the raw SSR HTML
 *    of `/products` and a category page (`request.get`, no JS), which is what the edge
 *    caches, as a signed-out reader and as a real signed-in reader whose stack holds
 *    products, and compares the whole browse layout. Neither holds the filter or a
 *    match count.
 * 2. **Signed in, after hydration**: the filter shows, turns on, scopes to a group,
 *    and the page has no serious or critical axe violation with it on. AECI-2509 adds
 *    the rebuilt parts (mock-ups 5a to 5e): the count line, the compact match line and
 *    its expansion, the "In your stack" mark, the phone chip, and the empty-stack
 *    prompt.
 *
 * The signed-in cases need a minted Supabase session (`auth-session.ts`) and skip
 * without one. They set the test user's stack through the API first: this runs on
 * local dev and CI's local D1 only, where `MY_STACK_ENABLED` is "true".
 *
 * 3. **Several groups and "Most matches" (AECI-2564)**: ticking two groups, "any"
 *    against "all" changes the count, "Most matches with my stack" orders the rows by
 *    their match count, none of it reaches the URL, and a reload clears it all.
 *
 * Set `STACK_SCREENSHOT_DIR` to save the three states as PNGs (filter off, on, one
 * group) for a PR.
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { expect, test } from './fixtures';
import { setupWrite } from './stack-setup-write';

const GROUP_LABEL = 'Field tools';
/** AECI-2564: a second group, so "any" and "all" of two can differ. */
const GROUP_2_LABEL = 'East office';

// One test user's stack is shared by every test here, and the empty-stack test clears
// it. In parallel, one worker's seed or clear would race another's reads.
test.describe.configure({ mode: 'serial' });

let sessionCookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;
let categoryPath: string | null = null;
/** True once the test user's stack holds a product with at least one match on `/products`. */
let stackReady = false;
/** The API's totals for the two groups under "any" and "all", from the seed. */
let twoGroups = { any: 0, all: 0 };

function cookieHeader(cookies: { name: string; value: string }[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

interface ListRow {
  id: string;
  slug: string;
  integration_count: number;
}

/** The test user's stack: cleared, then one group and two products with integrations. */
async function seedStack(api: APIRequestContext): Promise<boolean> {
  const headers = { cookie: cookieHeader(sessionCookies!), origin: BASE_URL };
  const read = await api.get('/api/account/stack', { headers });
  if (!read.ok()) return false; // the switch is off on this tier, or no profile
  await setupWrite(() => api.delete('/api/account/stack', { headers }));

  const list = await api.get('/api/products?perPage=100&sort=name');
  if (!list.ok()) return false;
  // The most connected products first, so the group's product has a live match.
  const rows = ((await list.json()) as { data: ListRow[] }).data
    .filter((r) => r.integration_count > 0)
    .sort((a, b) => b.integration_count - a.integration_count);
  if (rows.length < 2) return false;

  const group = await setupWrite(() =>
    api.post('/api/account/stack/groups', {
      headers,
      data: { label: GROUP_LABEL },
    }),
  );
  if (!group.ok()) return false;
  const groupId = ((await group.json()) as StackBody).groups.find(
    (g) => g.label === GROUP_LABEL,
  )?.id;
  if (!groupId) return false;

  // Put the first product that matches something into the group. An
  // `integration_count` can include edges the match never counts (a hidden partner).
  let grouped: string | null = null;
  for (const row of rows.slice(0, 10)) {
    const added = await setupWrite(() =>
      api.post('/api/account/stack/items', {
        headers,
        data: { product_id: row.id, group_id: groupId },
      }),
    );
    const item = ((await added.json()) as StackBody).items.find(
      (i) => i.product.id === row.id && i.group_id === groupId,
    );
    const scoped = await api.get(`/api/account/stack/products?perPage=1&group_ids=${groupId}`, {
      headers,
    });
    if (((await scoped.json()) as { total: number }).total > 0) {
      grouped = row.id;
      break;
    }
    if (item)
      await setupWrite(() => api.delete(`/api/account/stack/items/${item.id}`, { headers }));
  }
  if (grouped === null) return false;

  // AECI-2564: a second group whose product makes "all" of the two narrower than "any".
  const group2 = await setupWrite(() =>
    api.post('/api/account/stack/groups', {
      headers,
      data: { label: GROUP_2_LABEL },
    }),
  );
  if (!group2.ok()) return false;
  const group2Id = ((await group2.json()) as StackBody).groups.find(
    (g) => g.label === GROUP_2_LABEL,
  )?.id;
  if (!group2Id) return false;
  const total = async (query: string): Promise<number> => {
    const res = await api.get(`/api/account/stack/products?perPage=1&${query}`, { headers });
    return ((await res.json()) as { total: number }).total;
  };
  let second: string | null = null;
  for (const row of rows.filter((r) => r.id !== grouped).slice(0, 15)) {
    const added = await setupWrite(() =>
      api.post('/api/account/stack/items', {
        headers,
        data: { product_id: row.id, group_id: group2Id },
      }),
    );
    const item = ((await added.json()) as StackBody).items.find(
      (i) => i.product.id === row.id && i.group_id === group2Id,
    );
    const both = `group_ids=${groupId},${group2Id}`;
    const any = await total(both);
    const all = await total(`${both}&group_match=all`);
    if (all > 0 && any > all) {
      second = row.id;
      twoGroups = { any, all };
      break;
    }
    if (item)
      await setupWrite(() => api.delete(`/api/account/stack/items/${item.id}`, { headers }));
  }
  if (second === null) return false;

  // And one product in no group, so the whole stack is wider than the groups.
  const other = rows.find((r) => r.id !== grouped && r.id !== second)!;
  await setupWrite(() =>
    api.post('/api/account/stack/items', { headers, data: { product_id: other.id } }),
  );
  return true;
}

interface StackBody {
  groups: { id: string; label: string }[];
  items: { id: string; group_id: string | null; product: { id: string } }[];
}

test.beforeAll(async () => {
  sessionCookies = await mintSessionCookies(BASE_URL, 'admin');
  const api = await playwrightRequest.newContext({ baseURL: BASE_URL });
  try {
    const categories = await api.get('/api/categories');
    if (categories.ok()) {
      const body = (await categories.json()) as {
        data: { slug: string; product_count?: number }[];
      };
      const term = body.data.find((c) => (c.product_count ?? 0) > 0) ?? body.data[0];
      if (term) categoryPath = `/categories/${term.slug}`;
    }
    if (sessionCookies) stackReady = await seedStack(api);
  } finally {
    await api.dispose();
  }
});

/** The browse layout: the header, the filter rail and the list. What the filter changes. */
function browseRegion(html: string): string {
  const start = html.indexOf('<aec-browse-layout');
  const end = html.indexOf('</aec-browse-layout>', start);
  expect(start, 'the browse layout is in the SSR HTML').toBeGreaterThan(-1);
  // A module counter numbers each refinement list's id, so two renders in one isolate
  // differ there by design. The rest must match byte for byte.
  return html.slice(start, end).replace(/aec-refinement-list-\d+/g, 'aec-refinement-list-N');
}

test.describe('My stack browse — the cached HTML is the same with and without a stack (AECI-2219)', () => {
  for (const which of ['/products', 'category'] as const) {
    test(`${which}: the SSR browse layout is identical, and holds no filter or count`, async ({
      request,
    }) => {
      const path = which === 'category' ? categoryPath : which;
      test.skip(path === null, 'no category in the dev catalog');

      const anonymous = await (await request.get(path!, { maxRedirects: 0 })).text();
      const forged = await (
        await request.get(path!, {
          maxRedirects: 0,
          headers: { cookie: 'sb-proj-auth-token=forged' },
        })
      ).text();
      const renders = [anonymous, forged];
      if (sessionCookies && stackReady) {
        const real = await request.get(path!, {
          maxRedirects: 0,
          headers: { cookie: cookieHeader(sessionCookies) },
        });
        expect(real.status()).toBe(200);
        renders.push(await real.text());
      }

      for (const html of renders) {
        expect(html).not.toContain('Works with my stack');
        expect(html).not.toContain('data-testid="stack-browse-filter"');
        expect(html).not.toContain('data-testid="stack-match-list"');
        expect(html).not.toContain(GROUP_LABEL);
        // AECI-2509: none of the rebuilt parts is in the server HTML either.
        for (const id of ['stack-filter-chip', 'stack-empty-prompt', 'stack-saved-mark']) {
          expect(html).not.toContain(`data-testid="${id}"`);
        }
        expect(html).not.toContain('work with your stack');
        expect(html).not.toContain('Save the software you use');
      }
      const region = browseRegion(anonymous);
      for (const html of renders.slice(1)) expect(browseRegion(html)).toBe(region);
    });
  }
});

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env['STACK_SCREENSHOT_DIR'];
  if (!dir) return;
  // Let the list's 200ms un-dim transition finish.
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${dir}/my-stack-browse-${name}.png`, fullPage: false });
}

async function axeBlocking(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .exclude('aec-site-header')
    .analyze();
  return results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.help}`);
}

test.describe('My stack browse — signed in, with a stack (AECI-2219)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!stackReady, 'The test stack could not be set (switch off, or no integrations).');
    await context.addCookies(sessionCookies!);
  });

  test('the filter turns on, scopes to a group, and passes axe with it on', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto('/products');
    // Out of the screenshots: the consent banner sits over the list.
    const decline = page.getByRole('button', { name: 'Decline' });
    if (await decline.isVisible().catch(() => false)) await decline.click();
    const filter = page.getByTestId('stack-browse-filter');
    await expect(filter).toBeVisible();
    const toggle = page.getByTestId('stack-filter-toggle');
    await expect(toggle).not.toBeChecked();
    await shoot(page, 'off');

    const filtered = page.waitForResponse((r) => r.url().includes('/api/account/stack/products?'));
    await toggle.check();
    expect((await filtered).ok()).toBe(true);
    await expect(page.getByTestId('stack-match-list').first()).toBeVisible();
    // AECI-2509: the count line reads the filtered total.
    await expect(page.getByTestId('stack-result-count')).toHaveText(
      /^\d+ products? works? with your stack$/,
    );
    // The compact line expands in place to every match with its label.
    const first = page.getByTestId('stack-match-list').first();
    await expect(first.locator('aec-agreement-badge')).toHaveCount(0);
    await first.getByTestId('stack-match-toggle').click();
    await expect(first.getByTestId('stack-match-full')).toBeFocused();
    await expect(first.locator('aec-agreement-badge').first()).toBeVisible();
    await first.getByTestId('stack-match-toggle').click();
    await expect(first.locator('aec-agreement-badge')).toHaveCount(0);
    // The state never reaches the URL (§15 ruling 7).
    expect(new URL(page.url()).search).toBe('');
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, 'on');
    expect(await axeBlocking(page)).toEqual([]);

    const scoped = page.waitForResponse((r) => r.url().includes('group_ids='));
    await page.getByTestId('stack-filter-scope').getByLabel(GROUP_LABEL).check();
    const res = await scoped;
    expect(res.ok(), `${res.status()} ${res.url()}`).toBe(true);
    // The group goes by id, never by its label.
    expect(res.url()).not.toContain(encodeURIComponent(GROUP_LABEL));
    await expect(page.getByTestId('stack-match-list').first()).toContainText('in this group');
    // The reset's dim ends once the scoped page is in.
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, 'group');
    expect(await axeBlocking(page)).toEqual([]);
  });
});

/** The number a row's match line names: "Works with 3 products in …". */
async function rowCounts(page: Page): Promise<number[]> {
  const all = await page
    .getByTestId('stack-match-list')
    .evaluateAll((els) => els.map((el) => el.querySelector('p')?.textContent ?? ''));
  return all.map((text) => Number(/Works with (\d+) product/.exec(text)?.[1] ?? NaN));
}

/** The count line's number. */
async function countLine(page: Page): Promise<number> {
  const text = (await page.getByTestId('stack-result-count').textContent()) ?? '';
  return Number(/^(\d+) products? works?/.exec(text.trim())?.[1] ?? NaN);
}

test.describe('My stack browse — several groups, any or all, most matches (AECI-2564)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!stackReady, 'The test stack could not be set (switch off, or no integrations).');
    await context.addCookies(sessionCookies!);
  });

  test('two groups: any against all changes the count, the sort orders rows, the URL never changes, a reload clears it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/products?sort=name');
    const decline = page.getByRole('button', { name: 'Decline' });
    if (await decline.isVisible().catch(() => false)) await decline.click();
    const toggle = page.getByTestId('stack-filter-toggle');
    await expect(toggle).toBeVisible();
    const on = page.waitForResponse((r) => r.url().includes('/api/account/stack/products?'));
    await toggle.check();
    await on;

    const scope = page.getByTestId('stack-filter-scope');
    await expect(scope.getByTestId('stack-filter-scope-hint')).toHaveText(
      'Leave all unticked to match your whole stack.',
    );
    await expect(page.getByTestId('stack-filter-match')).toHaveCount(0);

    // Tick both groups: "any" by default.
    let read = page.waitForResponse((r) => r.url().includes('group_ids='));
    await scope.getByLabel(GROUP_LABEL).check();
    await read;
    read = page.waitForResponse(
      (r) =>
        /group_ids=[^&]*%2C|group_ids=[^&]*,/.test(r.url()) && !r.url().includes('group_match'),
    );
    await scope.getByLabel(GROUP_2_LABEL).check();
    expect((await read).ok()).toBe(true);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    const any = page.getByTestId('stack-filter-match-any');
    await expect(any).toBeChecked();
    await expect(page.getByTestId('stack-result-count')).toContainText(
      `${GROUP_LABEL} or ${GROUP_2_LABEL}`,
    );
    // The phrase changes at once. The number changes when the list answers.
    await expect.poll(() => countLine(page)).toBe(twoGroups.any);
    await expect(page.getByTestId('stack-match-list').first()).toContainText('in these groups');
    expect(await axeBlocking(page)).toEqual([]);

    // "All": fewer products, and the line says "both".
    read = page.waitForResponse((r) => r.url().includes('group_match=all'));
    await page.getByTestId('stack-filter-match-all').check();
    expect((await read).ok()).toBe(true);
    await expect(page.getByTestId('stack-result-count')).toContainText(
      `both ${GROUP_LABEL} and ${GROUP_2_LABEL}`,
    );
    await expect.poll(() => countLine(page)).toBe(twoGroups.all);
    expect(twoGroups.all).toBeLessThan(twoGroups.any);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    expect(await axeBlocking(page)).toEqual([]);

    // Back to "any", then "Most matches with my stack" from the sort control.
    read = page.waitForResponse(
      (r) => r.url().includes('group_ids=') && !r.url().includes('group_match'),
    );
    await any.check();
    await read;
    const sort = page.getByRole('combobox', { name: /Sort/ });
    await sort.click();
    const option = page.getByRole('option', { name: 'Most matches with my stack' });
    await expect(option).toBeVisible();
    expect(await axeBlocking(page)).toEqual([]);
    read = page.waitForResponse((r) => r.url().includes('stack_sort=matches'));
    await option.click();
    expect((await read).ok()).toBe(true);
    await expect(sort).toContainText('Most matches with my stack');
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    // Each row's line counts its matches in scope. Most first, never rising.
    await expect(page.getByTestId('stack-match-list').first()).toBeVisible();
    await expect
      .poll(async () => (await rowCounts(page)).length, { timeout: 10_000 })
      .toBeGreaterThan(1);
    const counts = await rowCounts(page);
    expect(counts.every((n) => Number.isFinite(n))).toBe(true);
    for (let i = 1; i < counts.length; i++) expect(counts[i]!).toBeLessThanOrEqual(counts[i - 1]!);
    expect(await axeBlocking(page)).toEqual([]);

    // None of it is in the URL: the URL keeps the reader's last URL sort.
    expect(new URL(page.url()).search).toBe('?sort=name');

    // A reload starts with the filter off, nothing ticked, and the URL's sort.
    await page.reload();
    await expect(page.getByTestId('stack-filter-toggle')).not.toBeChecked();
    await expect(page.getByRole('combobox', { name: /Sort/ })).toContainText('Name (A–Z)');
    await page.getByTestId('stack-filter-toggle').check();
    for (const box of await page.getByTestId('stack-filter-group').all()) {
      await expect(box).not.toBeChecked();
    }
    await page.getByRole('combobox', { name: /Sort/ }).click();
    await expect(page.getByRole('option', { name: 'Most matches with my stack' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Name (A–Z)' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.keyboard.press('Escape');

    // Off again: the option is gone.
    await page.getByTestId('stack-filter-toggle').uncheck();
    await page.getByRole('combobox', { name: /Sort/ }).click();
    await expect(page.getByRole('option', { name: 'Most matches with my stack' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  test('ticking groups turns the filter on, and turning it off or "Clear filters" resets it all (AECI-2681)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/products');
    const decline = page.getByRole('button', { name: 'Decline' });
    if (await decline.isVisible().catch(() => false)) await decline.click();
    const toggle = page.getByTestId('stack-filter-toggle');
    await expect(toggle).not.toBeChecked();
    const scope = page.getByTestId('stack-filter-scope');
    const nothingChosen = async () => {
      await expect(toggle).not.toBeChecked();
      for (const box of await page.getByTestId('stack-filter-group').all()) {
        await expect(box).not.toBeChecked();
      }
      await expect(page.getByTestId('stack-filter-match')).toHaveCount(0);
      // An empty live region stays in the page.
      await expect(page.getByTestId('stack-result-count')).toHaveText('');
    };
    const tickBothForAll = async () => {
      await scope.getByLabel(GROUP_LABEL).check();
      await expect(toggle).toBeChecked();
      await scope.getByLabel(GROUP_2_LABEL).check();
      await page.getByTestId('stack-filter-match-all').check();
      await expect.poll(() => countLine(page)).toBe(twoGroups.all);
    };

    // The filter's own checkbox stays untouched: the group turns it on.
    await tickBothForAll();
    await toggle.uncheck();
    await nothingChosen();

    await tickBothForAll();
    const sort = page.getByRole('combobox', { name: /Sort/ });
    await sort.click();
    await page.getByRole('option', { name: 'Most matches with my stack' }).click();
    await expect(sort).toContainText('Most matches with my stack');
    await page.getByRole('button', { name: /clear filters/i }).click();
    await nothingChosen();
    await expect(sort).toContainText('Newest');
    // On again: the whole stack, not the groups from before.
    await toggle.check();
    await expect(page.getByTestId('stack-result-count')).toContainText('with your stack');
  });

  test('a session that ended shows the sign-in step in place of the list (AECI-2681)', async ({
    context,
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/products');
    const toggle = page.getByTestId('stack-filter-toggle');
    await expect(toggle).toBeVisible();
    await context.clearCookies();
    await toggle.check();

    const step = page.getByTestId('stack-session-ended');
    await expect(step).toHaveText(/Your session has ended\.\s+Sign in again/);
    await expect(page.getByTestId('stack-session-sign-in')).toHaveAttribute(
      'href',
      '/auth/login?return=%2Fproducts',
    );
    await expect(page.getByText("Couldn't load products")).toHaveCount(0);
    expect(await axeBlocking(page)).toEqual([]);
  });

  test('a page URL carrying the sort key is ignored', async ({ page }) => {
    const res = await page.goto('/products?sort=stack_matches');
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('combobox', { name: /Sort/ })).toContainText('Newest');
  });
});

test.describe('My stack browse — the phone chip and the empty-stack prompt (AECI-2509)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!stackReady, 'The test stack could not be set (switch off, or no integrations).');
    await context.addCookies(sessionCookies!);
  });

  test('on a phone, the chip shows while the filter is on and its close button turns it off', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/products');
    const decline = page.getByRole('button', { name: 'Decline' });
    if (await decline.isVisible().catch(() => false)) await decline.click();
    const filters = page.getByRole('button', { name: /^Filters/ });
    await filters.click();
    await page.getByTestId('stack-filter-toggle').check();
    await filters.click();

    const chip = page.getByTestId('stack-filter-chip');
    await expect(chip).toBeVisible();
    await expect(page.getByTestId('stack-result-count')).toBeVisible();
    await page.getByTestId('stack-filter-chip-close').click();
    await expect(chip).toHaveCount(0);
    // The checkbox sits in the closed drawer, so focus goes to the drawer's button.
    await expect(filters).toBeFocused();
    // The unfiltered list reloads dimmed. Axe reads the dim as low contrast, so wait it out.
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    expect(await axeBlocking(page)).toEqual([]);
  });

  test('an empty stack shows the prompt, in the panel on a wide screen and above the list on a phone', async ({
    page,
  }) => {
    const api = await playwrightRequest.newContext({ baseURL: BASE_URL });
    const headers = { cookie: cookieHeader(sessionCookies!), origin: BASE_URL };
    try {
      await setupWrite(() => api.delete('/api/account/stack', { headers }));
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.goto('/products');
      const panelPrompt = page.getByTestId('stack-browse-prompt');
      await expect(panelPrompt).toBeVisible();
      await expect(panelPrompt.getByRole('link')).toHaveAttribute('href', '/account/stack');
      await expect(page.getByTestId('stack-browse-filter')).toHaveCount(0);
      await expect(page.getByTestId('stack-empty-prompt')).toBeHidden();

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId('stack-empty-prompt')).toBeVisible();
      await expect(panelPrompt).toBeHidden();
      expect(await axeBlocking(page)).toEqual([]);
    } finally {
      stackReady = await seedStack(api);
      await api.dispose();
    }
  });
});
