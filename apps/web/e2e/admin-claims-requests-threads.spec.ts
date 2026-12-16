/**
 * AECI-2111: `/admin/claims`, `/admin/claims/:id`, `/admin/requests`,
 * `/admin/threads` and `/admin/threads/:id` on the console recipe.
 *
 * Two halves, as in `admin-review-updates.spec.ts`.
 *
 * 1. The SSR auth gate. No session needed, always runs.
 *
 * 2. As a minted admin (`auth-session.ts`), each page with its list rows from
 *    `admin-claims-requests-threads.fixtures.ts`: axe (WCAG 2.2 AA) at 1440, 390 and
 *    320 with a row open, and no sideways page scroll at 320 (the tables scroll
 *    inside their own region). The local seed has no claims, requests or threads,
 *    so the fixtures answer the pages' browser-side reads. Every write is refused by
 *    the stub, so nothing here can approve, decline or change a local D1 row. It
 *    SKIPS (never red) when a session cannot be minted.
 *
 * Locally: `pnpm dev:agent`, then
 * `AECI_WEB_PORT=<web port> pnpm --filter web exec playwright test admin-claims-requests-threads`.
 */
import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, test } from './fixtures';

import { mintSessionCookies } from './auth-session';
import {
  CLAIM_CONFLICT_ID,
  CLAIM_OPEN_ID,
  CORRECTION_ID,
  LICENSE_RELEASE_ID,
  MOVE_REQUESTS,
  MOVE_REQUEST_ID,
  PRODUCT_REQUEST_ID,
  THREAD_ID,
  stubAdminA1bApi,
} from './admin-claims-requests-threads.fixtures';

/** Each page, and a word that shows once its browser-side fetch has rendered. */
const PAGES = [
  { path: '/admin/claims', ready: 'Procore' },
  { path: `/admin/claims/${CLAIM_OPEN_ID}`, ready: 'Procore' },
  { path: `/admin/claims/${CLAIM_CONFLICT_ID}`, ready: 'Fieldline Software' },
  { path: '/admin/requests', ready: 'Trimble Connect' },
  { path: '/admin/threads', ready: 'Submittal' },
  { path: `/admin/threads/${THREAD_ID}`, ready: 'Do yours come back to us?' },
] as const;

test.describe('claims, requests and threads — SSR auth gate (AECI-2111)', () => {
  for (const path of ['/admin/claims', '/admin/requests', '/admin/threads']) {
    test(`${path} redirects a logged-out visitor to sign in`, async ({ request }) => {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status()).toBe(303);
      expect(res.headers()['location']).toBe(`/auth/login?return=${encodeURIComponent(path)}`);
      expect(res.headers()['cache-control']).toBe('private, no-store');
    });
  }
});

/** Why the session half did not run. Shown in the report, never silent. */
const NO_SESSION =
  'No admin session could be minted: SUPABASE_URL, SUPABASE_ANON_KEY or SUPABASE_TEST_USER_EMAIL/PASSWORD is unset, or sign-in failed. The axe, reflow and focus checks for these pages did NOT run.';

/**
 * Open every expandable row on the page, so axe sees the detail rows too.
 *
 * Reads every toggle's target first, then opens each by its own id and waits for it
 * to report open. Clicking `toggles.first()` in a loop races the zoneless render: a
 * click that lands before `aria-expanded` flips re-resolves to the same button and
 * closes it again (same fix as `preview-admin-axe.spec.ts`).
 */
async function openEveryRow(page: Page): Promise<void> {
  const toggles = page.locator('aec-admin-disclosure-button button[aria-expanded="false"]');
  const targets = await toggles.evaluateAll((els) =>
    els.map((el) => el.getAttribute('aria-controls') ?? ''),
  );
  for (const target of targets) {
    const button = page.locator(`aec-admin-disclosure-button button[aria-controls="${target}"]`);
    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
  }
}

test.describe('claims, requests and threads — console recipe as an admin (AECI-2111)', () => {
  let cookies: Awaited<ReturnType<typeof mintSessionCookies>> = null;

  test.beforeAll(async () => {
    const baseURL = test.info().project.use.baseURL;
    if (baseURL) cookies = await mintSessionCookies(baseURL);
    // Loud, once: a run without credentials must not read as a pass.
    if (!cookies) console.warn(`\n[admin-claims-requests-threads] SKIPPED: ${NO_SESSION}\n`);
  });

  // The one skip for this block. Every case below needs the session, so a run without
  // one shows each case as skipped with this reason and a warning annotation.
  test.beforeEach(async () => {
    if (!cookies) test.info().annotations.push({ type: 'warning', description: NO_SESSION });
    test.skip(!cookies, NO_SESSION);
  });

  for (const width of [1440, 390, 320]) {
    for (const { path, ready } of PAGES) {
      test(`${path} at ${width}: zero axe violations with rows open, no sideways scroll`, async ({
        page,
        context,
      }) => {
        await context.addCookies(cookies!);
        await page.setViewportSize({ width, height: 900 });
        await stubAdminA1bApi(page);
        await page.goto(path);
        await expect(page.locator('h2').first()).toBeVisible();
        // The lists and the detail fetch in the browser; wait for the fixture rows.
        await expect(page.getByText(ready).first()).toBeVisible();
        await openEveryRow(page);

        const results = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze();
        expect(
          results.violations.map(
            (v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
          ),
        ).toEqual([]);

        if (width === 320) {
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
        }
      });
    }
  }

  test('/admin/requests: every decision opens a confirm dialog first, with zero axe violations (AECI-1950, AECI-2483)', async ({
    page,
    context,
  }) => {
    await context.addCookies(cookies!);
    await stubAdminA1bApi(page);
    await page.goto('/admin/requests');
    // Each section fetches on its own. Wait for a row in all three before opening them.
    for (const section of [
      'Correction',
      'Product request',
      'Early-unassign request',
      'Move request',
    ]) {
      await expect(
        page.getByRole('button', { name: new RegExp(`^${section} (on|for) `) }).first(),
      ).toBeVisible();
    }
    await openEveryRow(page);

    // Each section offers the page's one tab set. Corrections add In review (AECI-1948).
    await expect(page.locator('[aria-labelledby="admin-requests-status-label"] button')).toHaveText(
      ['Open', 'In review', 'Accepted', 'Declined'],
    );
    for (const labelId of [
      'admin-product-requests-status-label',
      'admin-license-releases-status-label',
      'admin-move-requests-status-label',
    ]) {
      await expect(page.locator(`[aria-labelledby="${labelId}"] button`)).toHaveText([
        'Open',
        'Accepted',
        'Declined',
      ]);
    }

    // AECI-2483: every decision opens its section's dialog, never a form under the row.
    // An accept opens on its title. Escape closes it and returns focus to its opener.
    const dialog = page.locator('[data-testid="request-decision-dialog"]');
    const title = dialog.getByRole('heading', { level: 2 });
    const resolve = page.locator(`#request-${CORRECTION_ID}-resolve`);
    await resolve.click();
    await expect(title).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(resolve).toBeFocused();

    // A decline in every section, one dialog at a time: it opens on its title, an empty
    // reason is refused in place before any request, axe runs inside it, then Cancel.
    for (const { opener, reason, error } of [
      {
        opener: `#request-${CORRECTION_ID}-reject`,
        reason: `#request-${CORRECTION_ID}-reason`,
        error: `#request-${CORRECTION_ID}-error`,
      },
      {
        opener: `#product-request-${PRODUCT_REQUEST_ID}-declined`,
        reason: `#product-request-${PRODUCT_REQUEST_ID}-reason`,
        error: `#product-request-${PRODUCT_REQUEST_ID}-error`,
      },
      {
        opener: `#license-release-${LICENSE_RELEASE_ID}-decline`,
        reason: `#license-release-${LICENSE_RELEASE_ID}-reason`,
        error: `#license-release-${LICENSE_RELEASE_ID}-error`,
      },
      {
        opener: `#move-request-${MOVE_REQUEST_ID}-decline`,
        reason: `#move-request-${MOVE_REQUEST_ID}-reason`,
        error: `#move-request-${MOVE_REQUEST_ID}-error`,
      },
    ]) {
      await page.locator(opener).click();
      await expect(title).toBeFocused();
      await expect(page.locator('[data-testid="request-decision-panel"]')).toHaveCount(1);
      await dialog.locator('[data-testid="request-decision-confirm"]').click();
      await expect(page.locator(error)).toContainText('Enter a reason');
      await expect(page.locator(reason)).toBeFocused();

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(
        results.violations.map(
          (v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
        ),
      ).toEqual([]);

      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.locator(opener)).toBeFocused();
    }
  });

  test('/admin/requests: an admin moves an integration from the move request queue (AECI-2452)', async ({
    page,
    context,
  }) => {
    await context.addCookies(cookies!);
    await stubAdminA1bApi(page);
    // This one write answers as the API does. Nothing reaches the local D1.
    let sent: unknown = null;
    await page.route(`**/api/admin/move-requests/${MOVE_REQUEST_ID}`, async (route) => {
      sent = route.request().postDataJSON();
      const decided = {
        ...MOVE_REQUESTS[0],
        status: 'moved',
        decision_reason: 'Summit Legacy was retired.',
        decided_at: '2026-12-09T09:00:00.000Z',
      };
      await route.fulfill({ status: 200, json: { request: decided, lane: 2 } });
    });
    await page.goto('/admin/requests');
    const toggle = page.getByRole('button', { name: /^Move request for Procore for Summit BIM/ });
    await toggle.click();
    await page.locator(`#move-request-${MOVE_REQUEST_ID}-move`).click();
    // AECI-2483: the section's dialog opens on its title.
    const dialog = page.locator('[data-testid="request-decision-dialog"]');
    await expect(dialog.getByRole('heading', { level: 2 })).toBeFocused();
    await page
      .locator(`#move-request-${MOVE_REQUEST_ID}-reason`)
      .fill('Summit Legacy was retired.');
    await page.locator(`#move-request-${MOVE_REQUEST_ID}-internal-note`).fill('Ticket 4411');
    await dialog.locator('[data-testid="request-decision-confirm"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(`#move-request-${MOVE_REQUEST_ID}-outcome`)).toHaveText(
      'Moved. Reason: Summit Legacy was retired.',
    );
    await expect(page.locator(`#move-request-${MOVE_REQUEST_ID}-outcome`)).toBeFocused();
    expect(sent).toEqual({
      action: 'move',
      reason: 'Summit Legacy was retired.',
      internalNote: 'Ticket 4411',
    });
  });

  test('a claim row opens, Reject opens its dialog, and Escape returns focus', async ({
    page,
    context,
  }) => {
    await context.addCookies(cookies!);
    await stubAdminA1bApi(page);
    await page.goto('/admin/claims');
    const toggle = page.getByRole('button', { name: /^Claim on Procore by Sam Rivera$/ });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.locator(`#claim-${CLAIM_OPEN_ID}-reject`).click();
    // AECI-2549: the queue's Reject dialog opens on its title, named for the claim.
    const dialog = page.locator('[data-testid="claim-reject-dialog"]');
    await expect(dialog.getByRole('heading', { level: 2 })).toBeFocused();
    await expect(dialog).toContainText('Claim on Procore by Sam Rivera');
    await expect(dialog.locator(`#claim-reason-${CLAIM_OPEN_ID}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(`#claim-${CLAIM_OPEN_ID}-reject`)).toBeFocused();
  });
});
