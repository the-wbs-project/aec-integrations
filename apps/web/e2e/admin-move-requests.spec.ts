/**
 * AECI-2452: the "Move requests" section of `/admin/requests`, through
 * `/preview/admin-move-requests` (the section over a fake API, no session needed).
 * One admin move from the queue, end to end in the browser: open the row, "Move it",
 * which opens the section's dialog (AECI-2483), the required reason, the internal
 * note, the confirm, and the outcome line once the dialog has closed. Then axe
 * (WCAG 2.2 AA) over the page with the dialog open.
 *
 * `admin-claims-requests-threads.spec.ts` runs the same move on the real page, as a
 * minted admin. It skips when no session can be minted. This one always runs.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

const REQUEST = '00000000-0000-4000-8000-000000007201';
const STALE = '00000000-0000-4000-8000-000000007203';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.describe('admin move requests (AECI-2452)', () => {
  test('an admin moves an integration from the queue', async ({ page }) => {
    await page.goto('/preview/admin-move-requests');
    const toggle = page.getByRole('button', {
      name: /^Move request for Procore Project Financials for Sage 300 from Sage$/,
    });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const move = page.locator(`#move-request-${REQUEST}-move`);
    await move.click();
    // AECI-2483: a dialog, never a form under the row. It opens on its title, and its
    // description says what the move does.
    const dialog = page.locator('[data-testid="request-decision-dialog"]');
    await expect(dialog.getByRole('heading', { level: 2 })).toBeFocused();
    await expect(dialog).toContainText('moves from Procore Project Financials to Procore');
    await expect(page.locator(`[data-move-request="${REQUEST}"] form`)).toHaveCount(0);

    // AECI-2481: the name starts with the old product swapped for the new one.
    await expect(page.locator(`#move-request-${REQUEST}-name`)).toHaveValue('Procore for Sage 300');

    // An empty reason sends nothing and keeps focus on the field.
    const confirm = dialog.locator('[data-testid="request-decision-confirm"]');
    await confirm.click();
    await expect(page.locator(`#move-request-${REQUEST}-error`)).toContainText('Enter a reason');
    await expect(page.locator(`#move-request-${REQUEST}-reason`)).toBeFocused();

    await page
      .locator(`#move-request-${REQUEST}-reason`)
      .fill('The integration runs on the Procore platform.');
    await page.locator(`#move-request-${REQUEST}-internal-note`).fill('Checked with Procore.');

    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(
      results.violations.map(
        (v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
      ),
    ).toEqual([]);

    await confirm.click();
    await expect(dialog).toHaveCount(0);
    const outcome = page.locator(`#move-request-${REQUEST}-outcome`);
    await expect(outcome).toHaveText(
      'Moved. Reason: The integration runs on the Procore platform.',
    );
    await expect(outcome).toBeFocused();
    await expect(page.locator('[data-testid="move-request-queue"] [role="status"]')).toContainText(
      'moved. The vendors have been told.',
    );
  });

  test('a stale request cannot be moved, and says why', async ({ page }) => {
    await page.goto('/preview/admin-move-requests');
    await page
      .getByRole('button', { name: /^Move request for Procore for Sage 300 from Sage$/ })
      .click();
    await expect(page.locator(`#move-request-${STALE}-move`)).toBeDisabled();
    await expect(
      page.locator(`[data-move-request="${STALE}"] [data-testid="move-request-stale"]`),
    ).toContainText('no longer has the products');
  });
});
