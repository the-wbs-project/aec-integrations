/**
 * AECI-2018: the integrations wheel in the product hero (DESIGN.md §5 "The hero
 * diagram", mock-up 9w). It replaced the AECI-1787 category hub and pair finder.
 *
 * Local seed data: `fixture-long-list` has 14 products in three categories plus one with
 * none, all unclaimed. `fixture-hybrid-via` has 25 products and no category: two rings
 * beside the text, one ring on a 390px phone, dots at 320px. `autocad` has no
 * integrations. The order and the geometry are pinned in the unit specs
 * (`on-page-ordering-firewall.spec.ts`, `integration-wheel.spec.ts`); this spec pins what
 * only a browser shows: the server HTML, stepping, the title list, the keyboard, the
 * card, the lines, no-script, motion, layout shift and axe.
 *
 * The shared fixture (`fixtures.ts`) keeps every request off the local stack, in the
 * contexts this spec opens too. Nothing is submitted and nothing signs in.
 */
import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, test } from './fixtures';

import { untilHydrated } from './hydration';
import { expectNoSidewaysScroll } from './no-sideways-scroll';

const LONG = 'fixture-long-list';
const MANY = 'fixture-hybrid-via';
const ZERO = 'autocad';
const ORDER_LINE = 'Shown A to Z. Position is not a ranking.';
const LOGO_LINE =
  'Logos identify products only and imply no endorsement or affiliation. Listings may be unclaimed.';
const DOTS_LINE = 'Too many to show as tiles. Each dot is one integration.';

const wheel = (page: Page) => page.getByTestId('product-hero-wheel');
const tiles = (page: Page) => page.getByTestId('product-hero-wheel-tile');

/**
 * The wheel is hydrated. `data-live` is set only by the hydrated component
 * (`afterNextRender`), so it is the hydration gate here. The layout itself is the
 * server's: the browser keeps the same width bands.
 */
async function live(page: Page): Promise<void> {
  await expect(wheel(page)).toHaveAttribute('data-live', '', { timeout: 15_000 });
}

test.describe('product hero integrations wheel (AECI-2018)', () => {
  test('the first slide is in the server HTML: a list of links, A to Z, one layout per width', async ({
    request,
  }) => {
    const res = await request.get(`/products/${LONG}`);
    expect(res.status()).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="product-hero-wheel"');
    expect(html).not.toContain('data-testid="product-category-hub"');
    expect(html).not.toContain('data-testid="product-pair-finder"');
    // Every band's mode, and a position per band on each tile.
    for (const k of ['0', '1', '2', '3', '4']) expect(html).toMatch(new RegExp(`data-m${k}="one"`));
    expect(html).toMatch(/--x0:[^;"]+;--y0:[^;"]+;--x1:/);
    // The tiles: links to the pair pages, A to Z, with no tab index before hydration.
    const hrefs = [
      ...html.matchAll(/data-testid="product-hero-wheel-tile"[^>]*href="([^"]+)"/g),
    ].map((m) => m[1]!);
    const alt = [...html.matchAll(/href="([^"]+)"[^>]*data-testid="product-hero-wheel-tile"/g)].map(
      (m) => m[1]!,
    );
    const links = hrefs.length ? hrefs : alt;
    expect(links).toHaveLength(14);
    expect(links.every((h) => h.startsWith(`/products/${LONG}/integrations/`))).toBe(true);
    expect(html).not.toMatch(/data-testid="product-hero-wheel-tile"[^>]*tabindex/);
    // Both lines, always, on a tile slide.
    expect(html).toContain(ORDER_LINE);
    expect(html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')).toContain(LOGO_LINE);
  });

  test('steps with the arrows, announces the slide, and wraps', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/products/${LONG}`);
    await live(page);
    const title = page.getByTestId('product-hero-wheel-title');
    await expect(title).toContainText('All integrations');
    await expect(title).toContainText('14 products');
    const next = page.getByTestId('product-hero-wheel-next');
    await expect(next).toHaveAttribute('aria-label', 'Next category: Zz Fixture Category Alpha');
    await next.click();
    await expect(title).toContainText('Zz Fixture Category Alpha');
    await expect(page.getByTestId('product-hero-wheel-live')).toHaveText(
      /Zz Fixture Category Alpha, \d+ products\. 2 of 4\./,
    );
    // A to Z on the slide too.
    const names = await tiles(page).evaluateAll((as) =>
      as.map((a) => a.querySelector('.aec-wheel-label')!.textContent!.trim()),
    );
    expect(names).toEqual(
      [...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
    );
    // Back twice wraps to the last category.
    await page.getByTestId('product-hero-wheel-prev').click();
    await page.getByTestId('product-hero-wheel-prev').click();
    await expect(title).toContainText('Zz Fixture Category Gamma');
  });

  // Both widths wrap "Zz Fixture Category Alpha" to two lines and keep "All integrations"
  // on one, with the arrows beside the title (the wheel is wider than 260px): a phone, and
  // the narrow column beside the text at 1024px.
  for (const width of [480, 1024]) {
    test(`the arrows stay put when the title wraps, and centre on a one-line title at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/products/${LONG}`);
      await live(page);
      const title = page.getByTestId('product-hero-wheel-title');
      const name = title.locator('.aec-wheel-name');
      const prev = page.getByTestId('product-hero-wheel-prev');
      const next = page.getByTestId('product-hero-wheel-next');
      const lines = async () =>
        name.evaluate((el) =>
          Math.round(
            el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
          ),
        );
      const arrowTops = async () => [(await prev.boundingBox())!.y, (await next.boundingBox())!.y];

      await expect(title).toContainText('All integrations');
      expect(await lines()).toBe(1);
      const before = await arrowTops();
      // One line: the arrows are centred on the title block, as they were before the pin.
      const t = (await title.boundingBox())!;
      const p = (await prev.boundingBox())!;
      expect(Math.abs(p.y + p.height / 2 - (t.y + t.height / 2))).toBeLessThanOrEqual(1);

      await next.click();
      await expect(title).toContainText('Zz Fixture Category Alpha');
      expect(await lines()).toBe(2);
      const after = await arrowTops();
      for (const i of [0, 1]) expect(Math.abs(after[i]! - before[i]!)).toBeLessThanOrEqual(0.5);

      await prev.click();
      await expect(title).toContainText('All integrations');
      const back = await arrowTops();
      for (const i of [0, 1]) expect(Math.abs(back[i]! - before[i]!)).toBeLessThanOrEqual(0.5);
    });
  }

  test('the title opens a flat A to Z list that jumps, and Escape closes it', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/products/${LONG}`);
    await live(page);
    const title = page.getByTestId('product-hero-wheel-title');
    await title.click();
    const list = page.getByRole('list', { name: 'Jump to a category' });
    await expect(list).toBeVisible();
    await expect(list.getByRole('button')).toHaveText([
      /All integrations/,
      /Zz Fixture Category Alpha/,
      /Zz Fixture Category Beta/,
      /Zz Fixture Category Gamma/,
    ]);
    await expect(list.getByRole('button').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(list).toBeHidden();
    await expect(title).toContainText('Zz Fixture Category Beta');
    await expect(title).toBeFocused();
    await title.click();
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await expect(title).toHaveAttribute('aria-expanded', 'false');
  });

  test('the ring is one tab stop; arrows, Home and End move within it, wrapping', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/products/${LONG}`);
    await live(page);
    await page.getByTestId('product-hero-wheel-next').focus();
    await page.keyboard.press('Tab');
    await expect(tiles(page).first()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(tiles(page).nth(1)).toBeFocused();
    await page.keyboard.press('End');
    await expect(tiles(page).last()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(tiles(page).first()).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tiles(page).last()).toBeFocused();
    // One stop: Tab leaves the ring.
    await page.keyboard.press('Tab');
    await expect(tiles(page).last()).not.toBeFocused();
    expect(await tiles(page).evaluateAll((as) => as.filter((a) => a.tabIndex === 0).length)).toBe(
      1,
    );
  });

  test('the card: name, Unclaimed and vendor; toward the centre, inside the stage; Escape closes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/products/${LONG}`);
    await live(page);
    for (const i of [0, 3, 7, 10]) {
      const tile = tiles(page).nth(i);
      await tile.hover();
      const card = page.getByTestId('product-hero-wheel-card');
      await expect(card).toBeVisible();
      // Measured after the hover, which may have scrolled the page.
      const stage = await page.locator('.aec-wheel-stage').boundingBox();
      const name = (await tile.locator('.aec-wheel-label').textContent())!.trim();
      await expect(card).toContainText(name);
      // The seed's partners are unclaimed, so the card says so, read with the name.
      await expect(card.getByTestId('product-hero-wheel-card-unclaimed')).toHaveText('Unclaimed');
      const box = (await card.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(stage!.y - 1);
      expect(box.y + box.height).toBeLessThanOrEqual(stage!.y + stage!.height + 1);
      // Toward the centre: the card's centre is nearer the wheel's centre than the tile's.
      const t = (await tile.boundingBox())!;
      const cx = stage!.x + stage!.width / 2;
      const cy = stage!.y + stage!.height / 2;
      const dist = (x: number, y: number) => Math.hypot(x - cx, y - cy);
      expect(dist(box.x + box.width / 2, box.y + box.height / 2)).toBeLessThan(
        dist(t.x + t.width / 2, t.y + t.height / 2),
      );
    }
    // Hoverable: the pointer can travel onto the card.
    await page.getByTestId('product-hero-wheel-card').hover();
    await expect(page.getByTestId('product-hero-wheel-card')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('product-hero-wheel-card')).toHaveCount(0);
    // WCAG 1.4.13: a press outside the card and its tile closes it too.
    await tiles(page).nth(2).hover();
    await expect(page.getByTestId('product-hero-wheel-card')).toBeVisible();
    await page.locator('h1').click();
    await expect(page.getByTestId('product-hero-wheel-card')).toHaveCount(0);
  });

  test('the two lines under a tile slide, the one dots line under a dots slide', async ({
    browser,
  }) => {
    for (const [width, slug, dots] of [
      [1440, LONG, false],
      [320, MANY, true],
    ] as const) {
      const ctx = await browser.newContext({ viewport: { width, height: 1200 } });
      const page = await ctx.newPage();
      await page.goto(`/products/${slug}`);
      await live(page);
      const tilesLines = page.getByTestId('product-hero-wheel-lines');
      const dotsLine = page.getByTestId('product-hero-wheel-dots-line');
      if (dots) {
        await expect(dotsLine).toBeVisible();
        await expect(dotsLine).toHaveText(DOTS_LINE);
        await expect(tilesLines).toBeHidden();
        // No category on record, so the centre says only how many integrations.
        await expect(page.getByTestId('product-hero-wheel-hub-count')).toHaveText(
          /^\s*25\s+integrations\s*$/,
        );
        // One slide (no category), so the static title names it.
        await expect(page.getByTestId('product-hero-wheel-static-title')).toContainText(
          '25 products',
        );
      } else {
        await expect(tilesLines).toBeVisible();
        await expect(tilesLines).toContainText(ORDER_LINE);
        await expect(tilesLines).toContainText('Logos identify products only');
        await expect(tilesLines).toContainText('Listings may be unclaimed.');
        await expect(dotsLine).toBeHidden();
        // The same size, weight and colour.
        const styles = await tilesLines.locator('.aec-wheel-line').evaluateAll((els) =>
          els.map((el) => {
            const s = getComputedStyle(el);
            return `${s.fontSize} ${s.fontWeight} ${s.color}`;
          }),
        );
        expect(new Set(styles).size).toBe(1);
      }
      await ctx.close();
    }
  });

  // A phone has an overlay scrollbar. Headless Chromium draws a 15px one, which takes a
  // 390px viewport's stage from 294px to 279px, one product short of 25 on one ring. So
  // the phone case runs at 414px: a 303px stage, still a phone (under 320px).
  test('two rings beside the text, one ring on a phone', async ({ browser }) => {
    for (const [width, mode] of [
      [1440, 'two'],
      [414, 'one'],
    ] as const) {
      const ctx = await browser.newContext({ viewport: { width, height: 1200 } });
      const page = await ctx.newPage();
      await page.goto(`/products/${MANY}`);
      await live(page);
      await expect(tiles(page)).toHaveCount(25);
      // Rings, read off the painted tiles: how many distinct radii their centres sit on.
      const rings = await page.locator('.aec-wheel-stage').evaluate((stage) => {
        const s = stage.getBoundingClientRect();
        const cx = s.left + s.width / 2;
        const cy = s.top + s.height / 2;
        const radii = [...stage.querySelectorAll('.aec-wheel-tile')].map((a) => {
          const r = a.getBoundingClientRect();
          return Math.round(Math.hypot(r.left + r.width / 2 - cx, r.top + r.height / 2 - cy));
        });
        return new Set(radii.map((r) => Math.round(r / 4))).size;
      });
      expect(rings, mode).toBe(mode === 'two' ? 2 : 1);
      await ctx.close();
    }
  });

  test('with no script a 320px phone gets the static title and tiles no smaller than 24px', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 320, height: 1200 },
      javaScriptEnabled: false,
    });
    const page = await ctx.newPage();
    await page.goto(`/products/${LONG}`);
    await expect(page.getByTestId('product-hero-wheel-static-title')).toBeVisible();
    await expect(page.getByTestId('product-hero-wheel-title')).toBeHidden();
    await expect(page.getByTestId('product-hero-wheel-next')).toBeHidden();
    const sizes = await tiles(page).evaluateAll((as) =>
      as.map((a) => a.getBoundingClientRect().width),
    );
    expect(sizes).toHaveLength(14);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(24);
    // Inside the stage: no tile spills out of the wheel.
    const stage = (await page.locator('.aec-wheel-stage').boundingBox())!;
    for (const box of await tiles(page).evaluateAll((as) =>
      as.map((a) => {
        const r = a.getBoundingClientRect();
        return { x: r.x, right: r.right };
      }),
    )) {
      expect(box.x).toBeGreaterThanOrEqual(stage.x - 1);
      expect(box.right).toBeLessThanOrEqual(stage.x + stage.width + 1);
    }
    await expectNoSidewaysScroll(page);
    await ctx.close();
  });

  // The AECI-1839 trap: under `<base href="/">` a bare `#integrations` resolves to
  // `/#integrations`, the home page.
  test("with no script a dots slide's link stays on the product page", async ({ browser }) => {
    const ctx = await browser.newContext({
      viewport: { width: 320, height: 1200 },
      javaScriptEnabled: false,
    });
    const page = await ctx.newPage();
    await page.goto(`/products/${MANY}`);
    const link = page.getByTestId('product-hero-wheel-see-all');
    await expect(link).toBeVisible();
    const resolved = await link.evaluate((a) => (a as HTMLAnchorElement).href);
    expect(new URL(resolved).pathname).toBe(`/products/${MANY}`);
    expect(new URL(resolved).hash).toBe('#integrations');
    await ctx.close();
  });

  // Ranking page 1.2: "A product with neither has no wheel." A product with no integration
  // at all gets no wheel and no hero panel: the text column is the whole hero, with nothing
  // beside it and no sideways scroll.
  for (const width of [1440, 375]) {
    test(`no integration at all: no wheel and no panel at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/products/${ZERO}`);
      await expect(wheel(page)).toHaveCount(0);
      await expect(page.locator('.aec-hero-panel')).toBeHidden();
      const grid = (await page.getByTestId('hero-band-grid').boundingBox())!;
      const text = (await page.getByTestId('hero-band-text').boundingBox())!;
      expect(Math.abs(text.width - grid.width)).toBeLessThan(2);
      await expectNoSidewaysScroll(page);
    });
  }

  // QA pass on AECI-2035: a pure connector (`fixture-connector-hub` powers pairs between
  // other products and is an endpoint of none) shows the products its pairs reach, so its
  // hero has no blank right half. Its count line is the reach line's number.
  test('a pure connector: the wheel shows the products its pairs reach', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/products/fixture-connector-hub');
    await expect(wheel(page)).toHaveCount(1);
    await expect(page.locator('.aec-hero-panel')).toBeVisible();
    await expect(wheel(page).locator('.aec-wheel-static .aec-wheel-name')).toHaveText(
      'Products it connects',
    );
    const count = await wheel(page).locator('.aec-wheel-static .aec-wheel-count').innerText();
    const n = Number(/\d+/.exec(count)![0]);
    await expect(page.locator('body')).toContainText(
      `Connects ${n} products in the AEC Integrations catalog`,
    );
    await expectNoSidewaysScroll(page);
  });

  test('one entrance, and none under reduced motion', async ({ browser }) => {
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      const ctx = await browser.newContext({
        reducedMotion,
        viewport: { width: 1280, height: 900 },
      });
      const page = await ctx.newPage();
      await page.goto(`/products/${LONG}`);
      const name = await page
        .locator('.aec-wheel-art')
        .evaluate((el) => getComputedStyle(el).animationName);
      if (reducedMotion === 'reduce') expect(name).toBe('none');
      else {
        // Unless it already finished and settled the wheel.
        const settled = await wheel(page).evaluate((el) => el.hasAttribute('data-settled'));
        expect(settled ? 'none' : name).toBe(settled ? 'none' : 'aec-wheel-in');
      }
      await ctx.close();
    }
  });

  // Every layout-shift source on the page counts after the wheel hydrates, not only the
  // wheel's. The seed's products cover the boundaries: 7 products (one ring, names under
  // the tiles), 14 (one ring), 21 and 24 (one ring on a phone, two from 336) and 25 (dots
  // on a narrow phone, one ring at 294). 360 and 430 are the widths where a server band and
  // a measured layout used to disagree.
  //
  // The web fonts load here, as for a visitor (AECI-2074). When a web font arrives, every
  // line of text on the page re-measures: the header nav, the hero name, the consent banner
  // and the wheel's text alike. Until AECI-2074 this test blocked the fonts, because Linux CI
  // had no size-matched fallback face and the swap moved text (seen at about 300ms in run
  // 45347285193). CI now paints the serif in the Noto Serif faces (AECI-2054) and the sans
  // in the Arial faces' Liberation Sans, which the Playwright image ships, and a machine
  // with neither serif uses the Liberation Serif faces. So a swap that moves the wheel, or
  // moves anything after hydration, fails here. The swap may still re-centre the wheel's
  // title by a pixel, which the check below allows up to the next test's bar. The next test holds the fonts until the
  // wheel is live and covers the wheel's title wrap point (AECI-2398).
  const SHIFT_SLUGS = [
    'fx-procore',
    LONG,
    'fixture-connector-lists-hub-two',
    'fixture-connector-lists-hub-one',
    MANY,
  ];
  for (const width of [1280, 1024, 430, 390, 375, 360, 320]) {
    test(`no layout shift anywhere on the page at ${width}px`, async ({ page }) => {
      // Five page loads, each waiting for the network to settle.
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        type Entry = { t: number; value: number; sources: string[]; inWheel: boolean };
        const w = window as unknown as { __entries: Entry[]; __hydratedAt: number | null };
        w.__entries = [];
        w.__hydratedAt = null;
        // When the wheel hydrates (`data-live` appears).
        new MutationObserver(() => {
          if (w.__hydratedAt === null && document.querySelector('.aec-wheel[data-live]')) {
            w.__hydratedAt = performance.now();
          }
        }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-live'] });
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as unknown as {
            startTime: number;
            value: number;
            hadRecentInput: boolean;
            sources?: { node?: Node | null }[];
          }[]) {
            if (e.hadRecentInput) continue;
            const nodes = (e.sources ?? []).map((s) => s.node ?? null);
            w.__entries.push({
              t: e.startTime,
              value: e.value,
              sources: nodes.map((n) =>
                n instanceof Element
                  ? `${n.tagName}.${String(n.className).slice(0, 40)}`
                  : String(n?.textContent ?? n).slice(0, 40),
              ),
              inWheel: nodes.some((n) => {
                const el = n instanceof Element ? n : (n?.parentElement ?? null);
                return !!el?.closest('.aec-wheel');
              }),
            });
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });
      for (const slug of SHIFT_SLUGS) {
        await page.goto(`/products/${slug}`, { waitUntil: 'networkidle' });
        await live(page);
        // A fixed wait on purpose: the observer needs a window to watch.
        await page.waitForTimeout(600);
        const { entries, hydratedAt } = await page.evaluate(() => {
          const w = window as unknown as {
            __entries: { t: number; value: number; sources: string[]; inWheel: boolean }[];
            __hydratedAt: number | null;
          };
          return { entries: w.__entries, hydratedAt: w.__hydratedAt };
        });
        const describe = (list: typeof entries) =>
          list.map((e) => `${Math.round(e.t)}ms ${e.value.toFixed(4)} ${e.sources.join(' | ')}`);
        // From hydration on, nothing on the page may move: every source counts.
        const after = entries.filter((e) => hydratedAt !== null && e.t >= hydratedAt);
        expect(
          after.reduce((sum, e) => sum + e.value, 0),
          `${slug} after hydration: ${describe(after).join('; ')}`,
        ).toBeLessThan(0.001);
        // At any time, before hydration or after, no node of the wheel moves on its own:
        // shifts whose sources include the wheel's title, stage, tiles or lines must stay
        // under the bar the next test sets. The font swap re-centres the title sideways by
        // a pixel, because the name's width changes by about 1%. In CI that scored 0.0001
        // to 0.0009 a page, the larger values being the frame that also re-measures the
        // header (run 47802725917). A late wrap or a layout jump scored 0.019 and fails. A
        // shift of the hero above it that carries the whole panel down (AECI-2054, the
        // first-paint hero text shift on narrow phones, seen on pages with no wheel too)
        // names the panel, not the wheel's nodes, and is reported, not failed here.
        const inWheel = entries.filter((e) => e.inWheel);
        expect(
          inWheel.reduce((sum, e) => sum + e.value, 0),
          `${slug}: ${describe(entries).join('; ')}`,
        ).toBeLessThan(0.002);
        test.info().annotations.push({
          type: 'layout-shift',
          description: `${width}px ${slug}: ${describe(entries).join('; ') || 'none'}`,
        });
        await expectNoSidewaysScroll(page);
      }
    });
  }

  // AECI-2398. The test above loads the fonts whenever they arrive, which on a local
  // server is usually before the wheel is live, so it rarely sees what happens when
  // Source Serif 4 arrives late. At 390px "All integrations" and its arrow fitted the title in
  // the fallback face and wrapped in Source Serif 4, about 2px wider than the room: the
  // title grew 26px and the stage under it moved (layout shift 0.019). Here the fonts are
  // held, not blocked, and released once the wheel is live, as on a slow phone.
  //
  // Two checks. The first needs a size-matched serif fallback face (Georgia's, or Noto
  // Serif's, which CI installs), as `font-loading.spec.ts` does: with another local serif
  // the first paint is not the one a visitor sees. The second needs only the web font: the
  // name must sit at least 3px clear of its wrap point, so a fallback that is a little
  // narrower or wider breaks the line in the same place.
  for (const width of [430, 393, 390, 375, 360, 320]) {
    test(`the title does not wrap late when the web font arrives at ${width}px`, async ({
      page,
    }) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(/\.woff2(\?|$)/, async (route) => {
        await held;
        await route.continue();
      });
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        const w = window as unknown as { __wheelShifts: { value: number; text: string }[] };
        w.__wheelShifts = [];
        new PerformanceObserver((list) => {
          for (const e of list.getEntries() as unknown as {
            startTime: number;
            value: number;
            sources?: { node?: Node | null }[];
          }[]) {
            const nodes = (e.sources ?? []).map((s) => s.node ?? null);
            const inWheel = nodes.some((n) => {
              const el = n instanceof Element ? n : (n?.parentElement ?? null);
              return !!el?.closest('.aec-wheel');
            });
            if (!inWheel) continue;
            const names = nodes.map((n) =>
              n instanceof Element ? `${n.tagName}.${String(n.className).slice(0, 30)}` : '#text',
            );
            w.__wheelShifts.push({
              value: e.value,
              text: `${Math.round(e.startTime)}ms ${e.value.toFixed(4)} ${names.join(' | ')}`,
            });
          }
        }).observe({ type: 'layout-shift', buffered: true });
      });
      // Not `load`: a held font delays the load event.
      await page.goto(`/products/${LONG}`, { waitUntil: 'domcontentloaded' });
      await live(page);

      const geometry = () =>
        page.evaluate(() => {
          const wheelBox = document.querySelector('.aec-wheel')!.getBoundingClientRect();
          const title = document.querySelector('.aec-wheel-title')!;
          const stage = document.querySelector('.aec-wheel-stage')!.getBoundingClientRect();
          const jump = title.querySelector('.aec-wheel-jump')!;
          const name = jump.querySelector('.aec-wheel-name')!;
          // The name's one-line width, measured on a copy that may not wrap.
          const copy = name.cloneNode(true) as HTMLElement;
          copy.style.cssText =
            'position:absolute;visibility:hidden;white-space:nowrap;max-width:none;width:max-content';
          jump.appendChild(copy);
          const natural = copy.getBoundingClientRect().width;
          copy.remove();
          const pad = getComputedStyle(jump);
          const room =
            title.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
          return {
            name: (name.textContent ?? '').trim(),
            titleHeight: Math.round(title.getBoundingClientRect().height),
            stageTop: Math.round(stage.top - wheelBox.top),
            natural,
            room,
            webFont: document.fonts.check('600 20px "Source Serif 4"'),
            serifFallback: [...document.fonts].some(
              (f) =>
                f.family.startsWith('Source Serif 4') &&
                f.family.includes('Fallback') &&
                f.status === 'loaded',
            ),
          };
        });

      const before = await geometry();
      expect(before.webFont, 'the web font is still held').toBe(false);
      release();
      await page.evaluate(async () => {
        await document.fonts.load('600 20px "Source Serif 4"');
        await document.fonts.ready;
      });
      // Two frames for the re-layout, then the observer's queue.
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      );
      const after = await geometry();
      expect(after.webFont, 'the web font has arrived').toBe(true);
      expect(after.name).toBe('All integrations');

      // The name sits clear of its wrap point in the web font, on one line or on two.
      expect(
        Math.abs(after.natural - after.room),
        `${width}px: "${after.name}" is ${after.natural.toFixed(1)}px in ${after.room.toFixed(1)}px of room`,
      ).toBeGreaterThanOrEqual(3);

      test.skip(
        !before.serifFallback,
        'no local serif fallback font (Georgia, Noto Serif) on this machine',
      );
      expect(after.titleHeight, `${width}px: the title height`).toBe(before.titleHeight);
      expect(after.stageTop, `${width}px: the stage top`).toBe(before.stageTop);
      // The swap still re-centres the title sideways by a few px, because the name's width
      // changes. That scores about 0.0003. A late wrap scored 0.019.
      const shifts = await page.evaluate(
        () =>
          (window as unknown as { __wheelShifts: { value: number; text: string }[] }).__wheelShifts,
      );
      expect(
        shifts.reduce((sum, e) => sum + e.value, 0),
        `${width}px: layout shifts in the wheel: ${shifts.map((e) => e.text).join('; ')}`,
      ).toBeLessThan(0.002);
    });
  }

  test('no axe violations with the title list open and with a card open (WCAG 2.2 AA)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/products/${LONG}`);
    await live(page);
    const axe = () =>
      new AxeBuilder({ page })
        .include('aec-hero-band')
        .include('.cdk-overlay-container')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
    await page.getByTestId('product-hero-wheel-title').click();
    await expect(page.getByRole('list', { name: 'Jump to a category' })).toBeVisible();
    expect((await axe()).violations, 'list open').toEqual([]);
    await page.keyboard.press('Escape');
    await tiles(page).first().focus();
    await expect(page.getByTestId('product-hero-wheel-card')).toBeVisible();
    expect((await axe()).violations, 'card open').toEqual([]);
  });

  // AECI-2028. The title list is the hero's one scroll region (`.aec-wheel-list`,
  // `max-height: 22.5rem`). No seed product has enough categories to fill it, so the
  // list never scrolled in CI or locally, and axe never saw it scroll. The old category
  // hub failed `scrollable-region-focusable` only once a dirty local database pushed it
  // past its edge. So the test caps the height itself: the list scrolls on any data,
  // and axe checks a keyboard can still reach its content.
  for (const width of [1440, 390]) {
    test(`the title list stays keyboard-reachable while it scrolls at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/products/${LONG}`);
      await live(page);
      await page.addStyleTag({ content: '.aec-wheel-list { max-height: 4rem !important; }' });
      await page.getByTestId('product-hero-wheel-title').click();
      const list = page.getByRole('list', { name: 'Jump to a category' });
      await expect(list).toBeVisible();
      const scrolls = await list.evaluate((el) => el.scrollHeight > el.clientHeight);
      expect(scrolls, 'the list scrolls').toBe(true);
      const results = await new AxeBuilder({ page })
        .include('aec-hero-band')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(results.violations).toEqual([]);
    });
  }

  for (const width of [1440, 390, 375, 320]) {
    test(`the hero has no axe violations at ${width}px (WCAG 2.2 AA)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      for (const slug of [LONG, MANY, ZERO]) {
        await page.goto(`/products/${slug}`);
        await untilHydrated(page.locator('aec-hero-band'));
        const results = await new AxeBuilder({ page })
          .include('aec-hero-band')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze();
        expect(results.violations, slug).toEqual([]);
      }
    });
  }
});
