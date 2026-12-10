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
 *    and the page has no serious or critical axe violation with it on.
 *
 * The signed-in cases need a minted Supabase session (`auth-session.ts`) and skip
 * without one. They set the test user's stack through the API first: this runs on
 * local dev and CI's local D1 only, where `MY_STACK_ENABLED` is "true".
 *
 * Set `STACK_SCREENSHOT_DIR` to save the three states as PNGs (filter off, on, one
 * group) for a PR.
 */
import AxeBuilder from '@axe-core/playwright';
import { request as playwrightRequest, type APIRequestContext, type Page } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { expect, test } from './fixtures';

const GROUP_LABEL = 'Field tools';

let sessionCookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;
let categoryPath: string | null = null;
/** True once the test user's stack holds a product with at least one match on `/products`. */
let stackReady = false;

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
  await api.delete('/api/account/stack', { headers });

  const list = await api.get('/api/products?perPage=100&sort=name');
  if (!list.ok()) return false;
  // The most connected products first, so the group's product has a live match.
  const rows = ((await list.json()) as { data: ListRow[] }).data
    .filter((r) => r.integration_count > 0)
    .sort((a, b) => b.integration_count - a.integration_count);
  if (rows.length < 2) return false;

  const group = await api.post('/api/account/stack/groups', {
    headers,
    data: { label: GROUP_LABEL },
  });
  if (!group.ok()) return false;
  const groupId = ((await group.json()) as StackBody).groups.find(
    (g) => g.label === GROUP_LABEL,
  )?.id;
  if (!groupId) return false;

  // Put the first product that matches something into the group. An
  // `integration_count` can include edges the match never counts (a hidden partner).
  let grouped: string | null = null;
  for (const row of rows.slice(0, 10)) {
    const added = await api.post('/api/account/stack/items', {
      headers,
      data: { product_id: row.id, group_id: groupId },
    });
    const item = ((await added.json()) as StackBody).items.find(
      (i) => i.product.id === row.id && i.group_id === groupId,
    );
    const scoped = await api.get(`/api/account/stack/products?perPage=1&group_id=${groupId}`, {
      headers,
    });
    if (((await scoped.json()) as { total: number }).total > 0) {
      grouped = row.id;
      break;
    }
    if (item) await api.delete(`/api/account/stack/items/${item.id}`, { headers });
  }
  if (grouped === null) return false;
  // And one product in no group, so the whole stack is wider than the group.
  const other = rows.find((r) => r.id !== grouped)!;
  await api.post('/api/account/stack/items', { headers, data: { product_id: other.id } });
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
    // The state never reaches the URL (§15 ruling 7).
    expect(new URL(page.url()).search).toBe('');
    await page.evaluate(() => window.scrollTo(0, 0));
    await shoot(page, 'on');
    expect(await axeBlocking(page)).toEqual([]);

    const scoped = page.waitForResponse((r) => r.url().includes('group_id='));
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
