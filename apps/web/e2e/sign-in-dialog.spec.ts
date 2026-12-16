/**
 * The sign-in dialog (AECI-2477, mock-up 1b). Every in-page sign-in prompt opens it over
 * the page; `/auth/login` stays for direct visits. The form, the methods and the Terms
 * line are pinned in the component specs; this covers the real overlay, focus and axe.
 */
import AxeBuilder from '@axe-core/playwright';

import { expect, test } from './fixtures';
import { untilHydrated } from './hydration';

const TERMS_LINE = 'By signing in, you agree to our Terms of Service and Privacy Policy.';

test.describe('Sign-in dialog (AECI-2477)', () => {
  test('the header Sign in opens the dialog on its title and Escape returns focus', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/methodology');
    const signIn = page.locator('header a[data-sign-in-dialog-trigger]:not(aec-nav-menu *)');
    await expect(signIn).toHaveAttribute('href', '/auth/login?return=%2Fmethodology');
    await untilHydrated(signIn);
    await signIn.click();

    const dialog = page.getByRole('dialog', { name: 'Sign in to AEC Integrations' });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/methodology$/);
    await expect(dialog.getByRole('heading', { level: 2 })).toBeFocused();
    await expect(dialog.getByTestId('login-terms-line')).toHaveText(TERMS_LINE);

    const axe = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual(
      [],
    );

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(signIn).toBeFocused();
  });

  test('the mobile menu Sign in closes the menu and returns focus to its toggle', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/methodology');
    const toggle = page.locator('[data-nav-menu-toggle]');
    await untilHydrated(toggle);
    await toggle.click();
    await page.locator('aec-nav-menu a[data-sign-in-dialog-trigger]').click();

    const dialog = page.getByRole('dialog', { name: 'Sign in to AEC Integrations' });
    await expect(dialog).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(toggle).toBeFocused();
  });

  test('a direct visit to /auth/login still renders the full page', async ({ page }) => {
    await page.goto('/auth/login?return=%2Faccount');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in to AEC Integrations');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('login-terms-line')).toHaveText(TERMS_LINE);
  });
});
