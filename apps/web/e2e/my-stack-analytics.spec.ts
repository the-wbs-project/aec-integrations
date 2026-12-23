/**
 * AECI-2550 — what reaches PostHog when a reader uses My stack (`docs/MY_STACK_SPEC.md`
 * §4.4). The Privacy Policy says "neither your list nor your group names are sent to our
 * search provider or our analytics provider".
 *
 * A signed-in reader who accepted analytics saves into a group from the hover list and the
 * arrow's list, moves it from the "In my stack" menu, removes and undoes on a product
 * page, creates and renames a group on `/account/stack`, presses "Leave me out", and turns
 * the browse filter on. AECI-2564: on the browse page they also tick two groups, switch
 * "any" to "all" and back, and sort by "Most matches with my stack". The shared fixture
 * answers every PostHog request and keeps its decoded text (`fixtures.ts`). The test then
 * reads every event:
 *
 *  - no `stack_*` event comes from a product page, and none carries a product address;
 *  - no `stack_*` event carries the product's id, slug or name;
 *  - no request at all carries a group name or a group id;
 *  - no request carries the "any" or "all" choice, the stack sort, a row's match line or
 *    the second saved product (AECI-2564), and `stack_filter_changed` says only
 *    `groups`, never which or how many;
 *  - no heatmap point, dead click, rage click or autocapture comes from a product page or
 *    `/account/stack`. The fake project config turns heatmaps and dead clicks on, as
 *    production's project has them, and heatmaps still reach PostHog from other pages;
 *  - no event from `/account/stack`, its page view too, names the product page the reader
 *    came from (AECI-2681);
 *  - no heatmap point from the browse page sits where a My stack control was clicked, and
 *    points beside the controls still arrive (AECI-2681);
 *  - no autocapture or replay event is sent at all;
 *  - no web-vitals target on a product page points at a stack control.
 *
 * The ordinary page view of the product page is allowed. It is browsing, which the policy
 * covers under "Usage and analytics data", not the list.
 *
 * Skips without a minted session or the seeded `fixture-procore`, like `my-stack.spec.ts`.
 * It fails, not skips, when no stack event reached the fake PostHog at all: that would
 * mean the check ran against nothing.
 */
import { request as playwrightRequest, type Page } from '@playwright/test';

import { mintSessionCookies } from './auth-session';
import { E2E_BASE_URL as BASE_URL } from './base-url';
import { expect, test } from './fixtures';
import { untilHydrated } from './hydration';
import { postHogEvents, type PostHogEvent } from './outside-hosts';
import { provokeException } from './posthog-probe';
import { setupWrite } from './stack-setup-write';

const PRODUCT_SLUG = 'fixture-procore';
const PRODUCT_PATH = `/products/${PRODUCT_SLUG}`;
const PRODUCT_NAME = 'Fixture Procore';
/** `fixture-procore`'s id in `apps/api/seed/phase2-fixtures.sql`. */
const PRODUCT_ID = '00000000-0000-4000-8000-000000000062';
const GROUP_LABEL = 'Quantity takeoff kit';
const NEW_GROUP_LABEL = 'Estimating shelf';
const RENAMED_LABEL = 'Estimating shelf two';
const WRITE_HEADERS = { origin: BASE_URL };
const CONSENT_STORAGE_KEY = 'aeci_analytics_consent';

/** Events PostHog's own capture would send if it were on. Autocapture and replay are off. */
const AUTOMATIC_EVENTS = ['$autocapture', '$snapshot'];
/** Click events that name their page. None may come from a private page. */
const CLICK_EVENTS = ['$rageclick', '$dead_click'];
/** The pages with a My stack control that could pair a reader with a product. */
const PRIVATE_PAGE = /\/products\/fixture-procore\/?(?:[?#]|$)|\/account\/stack\/?(?:[?#]|$)/;

test.describe.configure({ mode: 'serial' });

// posthog-js drops every capture from a browser it takes for a bot: a user agent or a
// `userAgentData` brand on its list ("HeadlessChrome" is), or `navigator.webdriver`.
// Playwright's headless Chromium shows all three, so without this the SDK sends nothing
// and the check would run against nothing. The init script in `beforeEach` hides the
// other two.
//
// AECI-2550: the fake project config turns heatmaps and dead clicks on, as production's
// PostHog project has them. The client no longer pins them off, so this is what a reader
// on production gets, and `before_send` must keep them off the two private pages.
test.use({
  postHogRemoteConfig: { heatmaps: true, captureDeadClicks: true },
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
});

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

/** Empty the reader's stack and add one group, so the hero's group menus show. */
async function resetStack(page: Page): Promise<string[]> {
  const del = await setupWrite(() =>
    page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }),
  );
  expect(del.ok()).toBe(true);
  const res = await setupWrite(() =>
    page.request.post('/api/account/stack/groups', {
      headers: WRITE_HEADERS,
      data: { label: GROUP_LABEL },
    }),
  );
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { groups: { id: string }[] };
  return body.groups.map((g) => g.id);
}

/** The group ids the reader holds now. */
async function groupIds(page: Page): Promise<string[]> {
  const res = await page.request.get('/api/account/stack');
  if (!res.ok()) return [];
  return ((await res.json()) as { groups: { id: string }[] }).groups.map((g) => g.id);
}

/** The id of the reader's group with this label, or `null`. */
async function groupIdByLabel(page: Page, label: string): Promise<string | null> {
  const res = await page.request.get('/api/account/stack');
  if (!res.ok()) return null;
  const body = (await res.json()) as { groups: { id: string; label: string }[] };
  return body.groups.find((g) => g.label === label)?.id ?? null;
}

/** A listed product with integrations that is not `fixture-procore`. */
async function secondProduct(
  page: Page,
): Promise<{ id: string; slug: string; name: string } | null> {
  const res = await page.request.get('/api/products?perPage=100&sort=name');
  if (!res.ok()) return null;
  const rows = (
    (await res.json()) as {
      data: { id: string; slug: string; name: string; integration_count: number }[];
    }
  ).data
    .filter((r) => r.integration_count > 0 && r.slug !== PRODUCT_SLUG)
    .sort((a, b) => b.integration_count - a.integration_count);
  return rows[0] ?? null;
}

/** posthog-js's heatmap flush interval (`DEFAULT_FLUSH_INTERVAL`), plus a margin. */
const HEATMAP_FLUSH_MS = 6_000;

/** posthog-js sends its queue every few seconds and on leaving a page. */
async function flushAnalytics(page: Page): Promise<void> {
  await page.waitForTimeout(3_500);
}

function pathOf(event: PostHogEvent): string {
  const props = event.properties ?? {};
  const path = props['$pathname'] ?? props['$current_url'] ?? '';
  return String(path);
}

test.describe('My stack — nothing about the list reaches PostHog (AECI-2550)', () => {
  test.beforeEach(async ({ context }) => {
    test.skip(!sessionCookies, 'No minted Supabase session — see docs/environments.md.');
    test.skip(!productSeeded, 'fixture-procore not seeded');
    await context.addCookies(sessionCookies!);
    // The reader accepted analytics, so the client runs at Tier 3 with an identity.
    await context.addInitScript(
      ([key]) => localStorage.setItem(key, 'granted'),
      [CONSENT_STORAGE_KEY],
    );
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
      Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
    });
  });

  test.afterEach(async ({ page }) => {
    if (!sessionCookies) return;
    await setupWrite(() =>
      page.request.patch('/api/account/stack/settings', {
        headers: WRITE_HEADERS,
        data: { excluded_from_totals: false },
      }),
    );
    await setupWrite(() => page.request.delete('/api/account/stack', { headers: WRITE_HEADERS }));
  });

  test('save, move, remove, undo, group create and rename, Leave me out, filter on', async ({
    page,
    postHogRequests,
  }) => {
    test.setTimeout(120_000);
    const groups = new Set(await resetStack(page));

    // ── The product page: save into a group from each menu, move, remove, undo ──
    // AECI-2565: the group is chosen from the hover list of "Add to my stack" and from
    // the "In my stack" menu. Both draw group names in an overlay outside the button.
    await page.goto(PRODUCT_PATH);
    const toggle = page.getByTestId('stack-save-button');
    await expect(toggle).toBeVisible();
    await untilHydrated(toggle);
    await toggle.hover();
    await page.getByRole('menuitem', { name: `Add to ${GROUP_LABEL}` }).click();
    await expect(page.getByTestId('stack-save-status')).toContainText(`Saved to ${GROUP_LABEL}.`);

    await toggle.click();
    await page.getByRole('menuitemradio', { name: 'Ungrouped' }).click();
    await expect(page.getByTestId('stack-save-status')).toContainText('Moved to Ungrouped.');
    await toggle.click();
    await page.getByRole('menuitemradio', { name: GROUP_LABEL }).click();
    await expect(page.getByTestId('stack-save-status')).toContainText(`Moved to ${GROUP_LABEL}.`);

    await toggle.click();
    await page.getByRole('menuitem', { name: 'Remove from my stack' }).click();
    await expect(page.getByTestId('stack-save-status')).toContainText('Removed from your stack.');
    await page.getByTestId('stack-save-undo').click();
    await expect(page.getByTestId('stack-save-status')).toContainText('Back in your stack.');

    // The arrow's list, by keyboard, once the product is out again.
    await toggle.click();
    await page.getByRole('menuitem', { name: 'Remove from my stack' }).click();
    await expect(page.getByTestId('stack-save-status')).toContainText('Removed from your stack.');
    await page.getByTestId('stack-save-choose-group').focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: `Add to ${GROUP_LABEL}` })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('stack-save-status')).toContainText(`Saved to ${GROUP_LABEL}.`);
    // Past one heatmap flush, so the product page's points reach `before_send` while
    // the reader is still on it, and the check below has something to drop.
    await page.waitForTimeout(HEATMAP_FLUSH_MS);
    await flushAnalytics(page);

    // ── The stack page: a new group, a rename, and "Leave me out" ───────────────
    // From the product page's own menu, so the product page is the previous page.
    await toggle.click();
    await page.getByRole('menuitem', { name: 'View my stack' }).click();
    await page.waitForURL('**/account/stack');
    await expect(page.getByTestId('stack-live')).toContainText('Your stack has loaded.');
    await page.getByTestId('stack-new-group').click();
    await page.locator('#stack-new-group').fill(NEW_GROUP_LABEL);
    await page.locator('#stack-new-group').press('Enter');
    await expect(page.getByTestId('stack-status')).toContainText(
      `Added the group ${NEW_GROUP_LABEL}.`,
    );

    await page.getByRole('button', { name: `Actions for the ${NEW_GROUP_LABEL} group` }).click();
    await page.getByTestId('stack-group-actions-rename').click();
    const rename = page.locator('[id^="stack-rename-"]');
    await expect(rename).toBeFocused();
    await rename.fill(RENAMED_LABEL);
    await rename.press('Enter');
    await expect(page.getByTestId('stack-status')).toContainText(
      `Renamed the group to ${RENAMED_LABEL}.`,
    );
    for (const id of await groupIds(page)) groups.add(id);

    // AECI-2564: a second listed product in the renamed group, so the browse page offers
    // two groups to tick. Through the API: the add box is not what this test checks.
    const renamedId = await groupIdByLabel(page, RENAMED_LABEL);
    const second = await secondProduct(page);
    expect(renamedId && second, 'a second product and the renamed group').toBeTruthy();
    const added = await setupWrite(() =>
      page.request.post('/api/account/stack/items', {
        headers: WRITE_HEADERS,
        data: { product_id: second!.id, group_id: renamedId },
      }),
    );
    expect(added.ok()).toBe(true);

    await page.getByTestId('stack-totals-button').click();
    await expect(page.getByTestId('stack-totals-button')).toHaveText('Count me in');
    await flushAnalytics(page);

    // ── A browse page: "Works with my stack" on ─────────────────────────────────
    await page.goto('/products');
    const filter = page.getByTestId('stack-filter-toggle');
    await expect(filter).toBeVisible();
    await untilHydrated(filter);
    // AECI-2681: where the controls are clicked, as posthog-js would report each click.
    await page.evaluate(() => {
      const w = window as unknown as { __stackClicks: string[] };
      w.__stackClicks = [];
      window.addEventListener(
        'click',
        (e) => {
          if (!(e.target as Element).closest?.('.ph-no-capture')) return;
          w.__stackClicks.push(`${e.clientX + scrollX},${e.clientY + scrollY}`);
          w.__stackClicks.push(`${e.clientX},${e.clientY}`);
        },
        true,
      );
    });
    await filter.check();
    await expect(page.getByTestId('stack-result-count')).toBeVisible();

    // AECI-2564: tick both groups, "all" and back to "any", then the stack sort.
    const scope = page.getByTestId('stack-filter-scope');
    await scope.getByLabel(GROUP_LABEL).check();
    await scope.getByLabel(RENAMED_LABEL).check();
    await page.getByTestId('stack-filter-match-all').check();
    await page.getByTestId('stack-filter-match-any').check();
    await page.getByRole('combobox', { name: /Sort/ }).click();
    const sorted = page.waitForResponse((r) => r.url().includes('stack_sort=matches'));
    await page.getByRole('option', { name: 'Most matches with my stack' }).click();
    await sorted;
    await expect(page.getByRole('combobox', { name: /Sort/ })).toContainText(
      'Most matches with my stack',
    );
    // posthog-js sends heatmap points every 5 seconds (`src/heatmaps.ts`), then its
    // queue sends them. Wait past both, so the browse page's points arrive and prove
    // heatmaps ran.
    await page.waitForTimeout(HEATMAP_FLUSH_MS);
    await flushAnalytics(page);
    const controlClicks = await page.evaluate(
      () => (window as unknown as { __stackClicks: string[] }).__stackClicks,
    );
    expect(controlClicks.length, 'clicks on My stack controls').toBeGreaterThan(0);
    // Leaving the page sends what is still queued.
    await page.goto('/about');
    await flushAnalytics(page);

    // ── What reached the fake PostHog ──────────────────────────────────────────
    const events = postHogRequests.flatMap((r) => postHogEvents(r.text));
    const stackEvents = events.filter((e) => e.event.startsWith('stack_'));
    const names = stackEvents.map((e) => `${e.event}:${String(e.properties?.['change'] ?? '')}`);
    // The check ran against real events: the stack page and the browse page still send.
    const seen = `requests: ${postHogRequests.map((r) => `${r.line} (${r.text.length})`).join(', ')}; events: ${events.map((e) => e.event).join(', ')}; first body: ${postHogRequests.find((r) => r.line.startsWith('POST'))?.text.slice(0, 300) ?? ''}`;
    expect(names, `stack events that reached PostHog. ${seen}`).toEqual(
      expect.arrayContaining([
        'stack_edited:group_created',
        'stack_edited:group_renamed',
        'stack_totals_switch_changed:',
        'stack_filter_changed:',
      ]),
    );

    // Nothing from the product page: not the saves, the moves, the removal or the undo.
    for (const event of stackEvents) {
      expect(event.properties?.['surface'], event.event).not.toBe('product_page');
      expect(JSON.stringify(event), event.event).not.toContain('/products/');
      for (const secret of [PRODUCT_ID, PRODUCT_SLUG, PRODUCT_NAME]) {
        expect(JSON.stringify(event), `${event.event} holds ${secret}`).not.toContain(secret);
      }
    }

    // No group name or group id in any request at all.
    const everything = postHogRequests.map((r) => r.text).join('\n');
    for (const secret of [GROUP_LABEL, NEW_GROUP_LABEL, RENAMED_LABEL, ...groups]) {
      expect(everything, `a PostHog request holds ${secret}`).not.toContain(secret);
    }

    // AECI-2564: nor the scope's shape, the sort, a row's match line or the second product.
    for (const secret of [
      'group_ids',
      'group_match',
      'stack_sort',
      'stack_matches',
      'Most matches with my stack',
      'Works with any of these',
      'Works with all of these',
      'in these groups',
      second!.id,
      second!.slug,
      second!.name,
    ]) {
      expect(everything, `a PostHog request holds ${secret}`).not.toContain(secret);
    }
    const scopes = stackEvents
      .filter((e) => e.event === 'stack_filter_changed')
      .map((e) => e.properties?.['scope']);
    expect(scopes).toEqual(expect.arrayContaining(['stack', 'group', 'groups']));
    for (const event of stackEvents.filter((e) => e.event === 'stack_filter_changed')) {
      expect(Object.keys(event.properties ?? {}).filter((k) => !k.startsWith('$'))).toEqual(
        expect.arrayContaining(['enabled', 'scope']),
      );
      for (const key of ['group_match', 'match', 'sort', 'group_ids', 'groups_ticked']) {
        expect(event.properties ?? {}, key).not.toHaveProperty(key);
      }
    }

    // No autocapture of element text, and no replay.
    expect(events.filter((e) => AUTOMATIC_EVENTS.includes(e.event)).map((e) => e.event)).toEqual(
      [],
    );

    // Heatmaps ran, so the check below ran against real points: the browse page and the
    // stack page were clicked, and only the browse page's points may arrive.
    const heatmaps = events.filter((e) => e.event === '$$heatmap');
    const heatmapPages = heatmaps.flatMap((e) =>
      Object.keys((e.properties?.['$heatmap_data'] as Record<string, unknown> | undefined) ?? {}),
    );
    expect(heatmapPages, `heatmap pages. ${seen}`).toEqual(
      expect.arrayContaining([expect.stringMatching(/\/products\/?$/)]),
    );
    // AECI-2681: no point sits where a My stack control was clicked.
    const points = heatmaps.flatMap((e) =>
      Object.values(
        (e.properties?.['$heatmap_data'] as Record<string, { x: number; y: number }[]>) ?? {},
      ).flat(),
    );
    expect(points.length, 'heatmap points').toBeGreaterThan(0);
    const rounded = (key: string) => key.split(',').map(Number).map(Math.round).join();
    const onControls = new Set(controlClicks.map(rounded));
    expect(points.filter((p) => onControls.has(rounded(`${p.x},${p.y}`)))).toEqual([]);

    // AECI-2681: the stack page's events do not say which product page came before.
    const fromStackPage = events.filter((e) => /^\/account\/stack\/?$/.test(pathOf(e)));
    expect(fromStackPage.map((e) => e.event)).toContain('$pageview');
    for (const event of fromStackPage) {
      expect(JSON.stringify(event), event.event).not.toContain('/products/');
    }

    // No heatmap point, dead click or rage click from a product page or the stack page.
    for (const page of heatmapPages) expect(page).not.toMatch(PRIVATE_PAGE);
    for (const event of events.filter((e) => CLICK_EVENTS.includes(e.event))) {
      expect(pathOf(event), event.event).not.toMatch(PRIVATE_PAGE);
    }

    // On the product page, the only events are ordinary browsing ones, and a web-vitals
    // target never points at a stack control.
    for (const event of events.filter((e) => pathOf(e).includes(PRODUCT_PATH))) {
      expect(event.event.startsWith('stack_'), event.event).toBe(false);
      const text = JSON.stringify(event);
      expect(text, event.event).not.toContain('aec-stack-');
      expect(text, event.event).not.toContain('ph-no-capture');
    }
  });
});

// AECI-2550: heatmaps and dead clicks are usage data, which the Privacy Policy says
// depends on consent. The fake project config turns both on, as production's does. Before
// any consent choice the client runs at Tier 2 and must send neither, on any page.
test.describe('Heatmaps and dead clicks wait for consent (AECI-2550)', () => {
  test('a visitor who has not accepted analytics sends no heatmap or dead click', async ({
    page,
    context,
    postHogRequests,
  }) => {
    test.setTimeout(60_000);
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
      Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined });
    });
    await page.goto('/about');
    // The client boots after hydration and reads the project config.
    await page.waitForTimeout(3_000);
    await provokeException(page);
    await page.mouse.click(400, 500);
    await page.mouse.move(420, 520);
    await page.waitForTimeout(HEATMAP_FLUSH_MS);
    await flushAnalytics(page);
    const events = postHogRequests.flatMap((r) => postHogEvents(r.text)).map((e) => e.event);
    // The client ran: the operational slice still reports the probe error (AECI-2568).
    expect(events, 'events that reached PostHog').toContain('$exception');
    expect(events).not.toContain('app_started');
    expect(events.filter((e) => ['$$heatmap', '$dead_click', '$rageclick'].includes(e))).toEqual(
      [],
    );
  });
});
