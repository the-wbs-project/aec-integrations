import { expect, test } from './fixtures';

/**
 * AECI-2680: a dismissed legal notice band never paints.
 *
 * The band is in the cached SSR HTML and its dismissal is in localStorage. It
 * used to paint, then go at hydration, and the whole page moved up by its height
 * (0.077 at 390px). An inline script in `index.html` now hides each dismissed
 * band before first paint.
 *
 * Skips when no notice is active: the band then renders nothing at all.
 */
test.describe('a dismissed legal notice band (AECI-2680)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('stays hidden on the next full load, and nothing moves', async ({ page }) => {
    await page.goto('/', { waitUntil: 'networkidle' });
    const dismiss = page.getByTestId('legal-notice-dismiss');
    test.skip((await dismiss.count()) === 0, 'no legal notice is active today');
    await dismiss.first().click();
    await expect(page.getByTestId('legal-notice')).toHaveCount(0);

    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number; __bandShown: boolean };
      w.__cls = 0;
      w.__bandShown = false;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as {
          value: number;
          hadRecentInput: boolean;
        }[])
          if (!e.hadRecentInput) w.__cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
      // Record whether the band was ever laid out before hydration removed it.
      new MutationObserver(() => {
        const band = document.querySelector('[data-testid="legal-notice"]');
        if (band && band.getBoundingClientRect().height > 0) w.__bandShown = true;
      }).observe(document, { childList: true, subtree: true });
    });
    await page.reload({ waitUntil: 'networkidle' });
    // A fixed wait on purpose: the observer needs a window to watch.
    await page.waitForTimeout(1500);

    const { cls, shown } = await page.evaluate(() => {
      const w = window as unknown as { __cls: number; __bandShown: boolean };
      return { cls: w.__cls, shown: w.__bandShown };
    });
    expect(shown, 'the dismissed band was laid out').toBe(false);
    expect(cls).toBeLessThan(0.01);
  });
});
