import AxeBuilder from '@axe-core/playwright';
import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './fixtures';

import { untilAppStable } from './hydration';

/**
 * AECI-2453: the "Change product" wizard (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10), in a
 * real browser on the ungated dev preview. The preview's fake API runs a small copy of
 * the server's status check, so each path is the one a vendor would take:
 *
 *   - a Sync Service moves one end of a pair it delivers (lane 1) and reaches the
 *     receipt, with "Move another" offering its other row on the product it left;
 *   - an owner moves its own side to another of its products, which clears another
 *     company's answers (lane 2), so the confirm is "Move it" in danger;
 *   - the pair a company removed cannot move (lane 5), and the wizard says why.
 *
 * Focus lands on the dialog title (the Title-First Dialog Rule) and axe finds nothing
 * serious with it open, at 1440 and at 320. The shared fixture keeps every request
 * off the local stack.
 */
const SYNC = '?fixture=sync-service';
const SYNC_ROW = '00000000-0000-4000-8000-000000005263';
const SYNC_PAGE = `/preview/vendor-dashboard/products/summit-sync/integrations/${SYNC_ROW}${SYNC}`;
const VETOED_ROW = '00000000-0000-4000-8000-000000005271';
const VETOED_PAGE = `/preview/vendor-dashboard/products/summit-sync/integrations/${VETOED_ROW}${SYNC}`;
const OWNED_ROW = '00000000-0000-4000-8000-00000000531c';
const OWNED_PAGE = `/preview/vendor-dashboard/products/summit-model-coordination/integrations/${OWNED_ROW}`;
const TITLE = 'Change product';

/** Click until the target shows: a click between SSR paint and hydration is dropped. */
async function open(page: Page, trigger: string, shows: string): Promise<void> {
  await expect(async () => {
    await page.locator(trigger).first().click();
    await expect(page.locator(shows).first()).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

/** The dev-only fixture switcher is sticky and covers buttons at 320px. */
async function unstickSwitcher(page: Page): Promise<void> {
  await page
    .locator('[aria-label="Concept switcher (dev only)"]')
    .evaluate((el) => el.closest<HTMLElement>('.sticky')?.style.setProperty('position', 'static'));
}

async function openWizard(page: Page, url: string): Promise<Locator> {
  await page.goto(url);
  await untilAppStable(page);
  await unstickSwitcher(page);
  await open(page, '[data-testid="move-open"]', '[role="alertdialog"]');
  const dialog = page.getByRole('alertdialog', { name: TITLE });
  await expect(dialog.getByText('Which product should change?')).toBeVisible();
  return dialog;
}

/** Step 1: pick the side, then search for and pick the new product. */
async function pick(dialog: Locator, side: string, query: string, product: string): Promise<void> {
  await dialog.getByRole('radio', { name: new RegExp(side) }).check();
  const search = dialog.getByRole('combobox');
  await search.fill(query);
  await dialog
    .getByRole('option', { name: new RegExp(product) })
    .first()
    .click();
  await expect(dialog.getByTestId('move-new-product')).toContainText(product);
}

async function step(dialog: Locator, n: number): Promise<void> {
  await expect(dialog.getByTestId('move-progress')).toContainText(`Step ${n} of 4`);
}

async function axeSerious(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .include('[role="alertdialog"]')
    .analyze();
  return result.violations
    .filter((v) => v.impact === 'critical' || v.impact === 'serious')
    .map((v) => v.id);
}

for (const width of [1440, 320]) {
  test(`the wizard opens on its title, and axe is clean at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const dialog = await openWizard(page, SYNC_PAGE);
    await expect(dialog.getByRole('heading', { name: TITLE, level: 2 })).toBeFocused();
    await step(dialog, 1);
    expect(await axeSerious(page)).toEqual([]);
  });
}

test('a Sync Service moves one end of its pair, then sees "Move another"', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dialog = await openWizard(page, SYNC_PAGE);
  await pick(dialog, 'Acumatica', 'Autodesk', 'Autodesk Build');
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 2);
  await expect(dialog.getByTestId('move-status')).toBeVisible();
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 3);
  await expect(dialog.getByTestId('move-stays')).toContainText('Stays');
  await expect(dialog.getByTestId('move-cleared')).toContainText('Is cleared');
  await expect(dialog.getByTestId('move-moves')).toContainText('Moves to the new product');
  expect(await axeSerious(page)).toEqual([]);
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 4);
  // AECI-2481: the name is offered in the same step, labelled, and axe stays clean.
  await expect(dialog.getByRole('textbox', { name: 'Integration name' })).toBeVisible();
  expect(await axeSerious(page)).toEqual([]);
  const confirm = dialog.getByTestId('move-confirm');
  await expect(confirm).toHaveText('Move it');
  await expect(confirm).toHaveAttribute('data-variant', 'primary');
  await confirm.click();

  await expect(dialog.getByRole('heading', { name: 'It moved' })).toBeVisible();
  await expect(dialog.getByTestId('move-public-page')).toHaveAttribute(
    'href',
    '/products/procore/integrations/autodesk-build',
  );
  await expect(dialog.getByTestId('move-another')).toContainText('Move another from Acumatica');
  expect(await axeSerious(page)).toEqual([]);
  await dialog.getByTestId('move-done').click();
  await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
});

test('an owner moves its own side, which clears answers, so the confirm is danger', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dialog = await openWizard(page, OWNED_PAGE);
  await pick(dialog, 'Summit Model Coordination', 'Summit', 'Summit Field');
  await dialog.getByTestId('move-continue').click();
  await step(dialog, 2);
  await dialog.getByTestId('move-continue').click();
  await step(dialog, 3);
  await expect(dialog.getByTestId('move-cleared')).toContainText('confirmed');
  await dialog.getByTestId('move-continue').click();
  await step(dialog, 4);
  const confirm = dialog.getByTestId('move-confirm');
  await expect(confirm).toHaveText('Move it');
  await expect(confirm).toHaveAttribute('data-variant', 'danger');
  // The loss sits beside the danger button, not one step back.
  await expect(dialog.getByTestId('move-confirm-clears')).toContainText('confirmed');
  await confirm.click();
  await expect(dialog.getByRole('heading', { name: 'It moved' })).toBeVisible();
});

test('a pair a company removed cannot move, and the wizard says why', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const dialog = await openWizard(page, VETOED_PAGE);
  await pick(dialog, 'Acumatica', 'Sage', 'Sage Intacct');
  await dialog.getByTestId('move-continue').click();
  await step(dialog, 2);
  // The finding that stops the move is marked before step 3 says so.
  await expect(dialog.locator('[data-status="removal"]')).toHaveAttribute('data-blocks', 'true');
  await dialog.getByTestId('move-continue').click();
  await step(dialog, 3);
  await expect(dialog.getByTestId('move-stop')).toContainText('removed this integration');
  await expect(dialog.getByTestId('move-confirm')).toHaveCount(0);
  await dialog.getByTestId('move-close').click();
  await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
  await expect(page.getByTestId('move-open')).toBeFocused();
});
