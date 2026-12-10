import AxeBuilder from '@axe-core/playwright';
import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './fixtures';

import { untilAppStable } from './hydration';

/**
 * AECI-2456: the request to AEC Integrations (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8,
 * §4.9.10), in a real browser on the ungated dev preview. Summit makes one of the two
 * products on the Procore integration, and Procore Technologies keeps it up to date,
 * so Summit's Settings offers "Report wrong product". The preview's fake API runs a
 * small copy of the server's status check, so the dialog lands on lane 4 and ends in
 * "Send request".
 *
 * The walk: report, send with a note, see the open request in Settings with its date
 * and Withdraw, open nothing else while it is open, then withdraw and get the opener
 * back. axe finds nothing serious with the dialog open and with the open request on
 * the page.
 */
const PROCORE_ROW = '00000000-0000-4000-8000-000000005310';
const PAGE_URL = `/preview/vendor-dashboard/products/summit-model-coordination/integrations/${PROCORE_ROW}`;
const TITLE = 'Report wrong product';

/** Click until the target shows: a click between SSR paint and hydration is dropped. */
async function open(page: Page, trigger: Locator, shows: Locator): Promise<void> {
  await expect(async () => {
    await trigger.click();
    await expect(shows).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

async function unstickSwitcher(page: Page): Promise<void> {
  await page
    .locator('[aria-label="Concept switcher (dev only)"]')
    .evaluate((el) => el.closest<HTMLElement>('.sticky')?.style.setProperty('position', 'static'));
}

async function axeSerious(page: Page, include: string): Promise<string[]> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .include(include)
    .analyze();
  return result.violations
    .filter((v) => v.impact === 'critical' || v.impact === 'serious')
    .map((v) => v.id);
}

async function step(dialog: Locator, n: number): Promise<void> {
  await expect(dialog.getByTestId('move-progress')).toContainText(`Step ${n} of 4`);
}

test('a company that does not keep the integration reports the wrong product, then withdraws', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(PAGE_URL);
  await untilAppStable(page);
  await unstickSwitcher(page);

  const settings = page.locator('#settings [data-testid="settings-move"]');
  const opener = settings.getByRole('button', { name: TITLE });
  await expect(opener).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Change product' })).toHaveCount(0);

  const dialog = page.getByRole('alertdialog', { name: TITLE });
  await open(page, opener, dialog);
  await expect(dialog.getByRole('heading', { name: TITLE, level: 2 })).toBeFocused();
  await step(dialog, 1);

  await dialog.getByRole('radio', { name: /Summit Model Coordination/ }).check();
  await dialog.getByRole('combobox').fill('Bluebeam');
  await dialog
    .getByRole('option', { name: /Bluebeam Revu/ })
    .first()
    .click();
  await expect(dialog.getByTestId('move-new-product')).toContainText('Bluebeam Revu');
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 2);
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 3);
  await expect(
    dialog.getByRole('heading', { name: 'Why AEC Integrations makes this move' }),
  ).toBeVisible();
  await expect(dialog.getByTestId('move-stop')).toContainText('that is not your company');
  await dialog
    .getByLabel('Note for AEC Integrations (optional)')
    .fill('It belongs on Bluebeam Revu.');
  expect(await axeSerious(page, '[role="alertdialog"]')).toEqual([]);
  await dialog.getByTestId('move-continue').click();

  await step(dialog, 4);
  await expect(dialog.getByTestId('move-request-note-review')).toContainText(
    'It belongs on Bluebeam Revu.',
  );
  const send = dialog.getByTestId('move-confirm');
  await expect(send).toHaveText('Send request');
  await expect(send).toHaveAttribute('data-variant', 'primary');
  await send.click();

  await expect(dialog.getByRole('heading', { name: 'Request sent' })).toBeVisible();
  await expect(dialog).toContainText('AEC Integrations will move it or tell you why not.');
  expect(await axeSerious(page, '[role="alertdialog"]')).toEqual([]);
  await dialog.getByTestId('move-done').click();
  await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);

  // The open request takes the opener's place, with its date and Withdraw.
  const request = settings.getByTestId('move-request-open');
  await expect(request).toContainText('You asked AEC Integrations to move it');
  await expect(request).toContainText('From Summit Model Coordination to Bluebeam Revu');
  await expect(request).toContainText('Sent Dec 8, 2026');
  await expect(settings.getByRole('button', { name: TITLE })).toHaveCount(0);
  await expect(page.getByTestId('move-request-heading')).toBeFocused();
  expect(await axeSerious(page, '#settings')).toEqual([]);

  // Withdraw confirms inline, then the opener comes back.
  await settings.getByTestId('move-request-withdraw').click();
  const confirm = settings.getByTestId('move-request-withdraw-confirm');
  await expect(confirm).toBeFocused();
  await expect(confirm).toHaveAttribute('data-variant', 'danger');
  await confirm.click();
  await expect(settings.getByRole('button', { name: TITLE })).toBeFocused();
  await expect(settings.getByTestId('move-request-open')).toHaveCount(0);
});
