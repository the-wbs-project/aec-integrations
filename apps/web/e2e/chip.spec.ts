/**
 * AECI-1763: the one chip, rendered.
 *
 * A static chip sets no cursor of its own, so a chip on a product card shows the
 * pointer of the card's link. Since AECI-1765 that link sits on the title and is
 * stretched over the card, so the check reads the cursor of whatever is on top
 * at the chip's centre. A rendered check is the only way to prove it: the recipe
 * lives in the global stylesheet, which a component spec does not load.
 */
import AxeBuilder from '@axe-core/playwright';

import { expect, test } from './fixtures';

test.describe('aec-chip (AECI-1763)', () => {
  // AECI-2027: both /products reads share one load, one step each.
  test('a chip on /products shows the link pointer and is a pill with no shadow', async ({
    page,
  }) => {
    await page.goto('/products');
    // Hydration keeps the server-rendered card grid (AECI-1863), so the chips
    // read here stays attached. No wait for the network to go idle.

    await test.step('a static chip on a product card shows the link pointer', async () => {
      const chip = page.locator('.aec-card span.aec-chip').first();
      await expect(chip).toBeVisible();
      await chip.scrollIntoViewIfNeeded();
      const probe = await chip.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          own: getComputedStyle(el).cursor,
          onTop: top ? getComputedStyle(top).cursor : null,
          onTopIsLink: !!top?.closest('a[href^="/products/"]'),
        };
      });
      // The chip never forces an arrow, and the stretched card link is what a
      // pointer meets there.
      expect(probe.own).not.toBe('default');
      expect(probe.onTopIsLink).toBe(true);
      expect(probe.onTop).toBe('pointer');
    });

    await test.step('a chip is a pill with no shadow', async () => {
      const style = await page
        .locator('.aec-chip')
        .first()
        .evaluate((el) => {
          const cs = getComputedStyle(el);
          return { radius: cs.borderTopLeftRadius, shadow: cs.boxShadow };
        });
      expect(parseFloat(style.radius)).toBeGreaterThan(100);
      expect(style.shadow).toBe('none');
    });
  });

  test('a taxonomy link chip shows a 3px focus ring at 3px offset', async ({ page }) => {
    await page.goto('/products/fixture-procore');
    const chip = page.locator('a.aec-chip').first();
    await chip.focus();
    const ring = await chip.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { width: cs.outlineWidth, offset: cs.outlineOffset, style: cs.outlineStyle };
    });
    expect(ring).toEqual({ width: '3px', offset: '3px', style: 'solid' });
  });
});

/**
 * AECI-1896: every interactive chip and view-toggle button is a 44px target, the
 * redesign's floor for a control. A link chip draws at about 31px and a toggle button
 * at 36px, so the target is an empty box around each one (`::after` in `styles.css`).
 * The check is a hit test: a point 21px above and below each control's centre must land
 * on that control, so 44px holds without a neighbour's box covering it. Static chips are
 * not controls and are not checked. No page may scroll sideways at 320px.
 */
const TARGET_PAGES = [
  '/',
  '/products',
  '/search?q=revit',
  '/products/revit',
  '/products/fixture-long-list',
  '/products/revit/integrations/procore',
  // The portal's segmented controls share the toggle class (`portal-segmented.ts`).
  '/preview/vendor-dashboard/history',
  '/preview/vendor-dashboard/products/summit-model-coordination/integrations',
  '/preview/vendor-dashboard/products/summit-model-coordination/integrations/00000000-0000-4000-8000-000000005310',
];

test.describe('chips and view toggles are 44px targets (AECI-1896)', () => {
  for (const path of TARGET_PAGES) {
    for (const width of [320, 390, 1440]) {
      test(`${path} at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 1000 });
        await page.goto(path, { waitUntil: 'networkidle' });
        // axe first, at the top of the page: the hit test below scrolls, and a sticky bar
        // over a scrolled control is not what this checks.
        const axe = await new AxeBuilder({ page }).withRules(['target-size']).analyze();
        expect(axe.violations).toEqual([]);
        // The preview's own control bar is sticky and wraps tall on a phone, covering the
        // middle of the screen. The live portal has no such bar.
        await page.addStyleTag({
          content: 'app-vendor-dashboard-preview > div.sticky { position: static !important; }',
        });
        const result = await page.evaluate(() => {
          const misses: string[] = [];
          let checked = 0;
          for (const el of document.querySelectorAll(
            'a.aec-chip, button.aec-chip, .aec-view-toggle-btn',
          )) {
            el.scrollIntoView({ block: 'center' });
            const box = el.getBoundingClientRect();
            if (box.width === 0) continue;
            checked++;
            const x = box.left + box.width / 2;
            const y = box.top + box.height / 2;
            for (const dy of [-21, 21]) {
              const hit = document.elementFromPoint(x, y + dy);
              if (!hit || !el.contains(hit)) {
                misses.push(`"${el.textContent?.trim().slice(0, 30)}" ${dy}px`);
              }
            }
          }
          const root = document.documentElement;
          return { checked, misses, sideways: root.scrollWidth > root.clientWidth };
        });
        expect(result.misses, 'points 21px from a control centre that miss it').toEqual([]);
        if (width === 320) expect(result.sideways, 'no sideways scroll at 320px').toBe(false);
      });
    }
  }
});
