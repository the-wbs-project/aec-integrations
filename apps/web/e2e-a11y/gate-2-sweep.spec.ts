/**
 * AECI-1819: accessibility gate 2, measurement run. TEMPORARY.
 *
 * Runs once through a manual `a11y-nightly` dispatch so the sweep gets a real
 * browser. It records, never asserts: every finding is printed as one
 * `GATE2 {json}` line and attached to the test, so a finding cannot hide a later
 * one behind a failed test. Removed again before the PR is ready.
 *
 * Route list: `apps/web/scripts/baseline-screenshots.mjs`, the checklist AECI-1819
 * names, plus the two surfaces gate 1 could not reach (a hybrid product and the
 * long-list product).
 */
import AxeBuilder from '@axe-core/playwright';
import type { Page, TestInfo } from '@playwright/test';
import { test } from '../e2e/fixtures';
import { waitForHydrationSettle } from '../e2e/console-capture';
import { untilHydrated } from '../e2e/hydration';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

const ROUTES: [string, string][] = [
  ['home', '/'],
  ['products', '/products'],
  ['product-normal', '/products/dynamo-for-revit'],
  ['product-many', '/products/revit'],
  ['product-zero', '/products/pyrevit'],
  ['product-long-list', '/products/fixture-long-list'],
  ['product-hybrid', '/products/fixture-hybrid-via'],
  ['pair-with', '/products/fixture-procore/integrations/fixture-acme-connector'],
  ['pair-without', '/products/revit/integrations/dynamo-for-revit'],
  ['vendor', '/vendors/autodesk'],
  ['categories', '/categories'],
  ['category-term', '/categories/accounting-erp'],
  ['audiences', '/audiences'],
  ['audience-term', '/audiences/accounting-finance'],
  ['phases', '/phases'],
  ['phase-term', '/phases/concept-planning'],
  ['trades', '/trades'],
  ['trade-term', '/trades/concrete'],
  ['search', '/search'],
  ['about', '/about'],
  ['methodology', '/methodology'],
  ['updates', '/updates'],
  ['roadmap', '/roadmap'],
  ['vendor-program', '/vendor-program'],
  ['list-your-product', '/vendor-program/list-your-product'],
  ['contact', '/contact'],
  ['docs-home', '/docs'],
  ['docs-section', '/docs/getting-started'],
  ['docs-article', '/docs/getting-started/taxonomy'],
  ['legal-terms', '/legal/terms'],
  ['legal-privacy', '/legal/privacy'],
  ['legal-review-guidelines', '/legal/review-guidelines'],
  ['legal-listing-accuracy', '/legal/listing-accuracy'],
  ['legal-vendor-terms', '/legal/vendor-terms'],
  ['legal-managed-plan-agreement', '/legal/managed-plan-agreement'],
  ['sign-in', '/auth/login'],
  ['not-found', '/this-page-does-not-exist'],
];

const WIDTHS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

function emit(testInfo: TestInfo, kind: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({ kind, ...data });
  console.log(`GATE2 ${line}`);
  testInfo.annotations.push({ type: 'gate2', description: line.slice(0, 2000) });
}

async function presetConsent(page: Page): Promise<void> {
  await page.addInitScript(() => {
    globalThis.localStorage.setItem('aeci_analytics_consent', 'denied');
  });
}

/** Scroll through once so `@defer (on viewport)` blocks render, then back to the top. */
async function loadLazy(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 500) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 50));
    }
    window.scrollTo(0, 0);
  });
  await waitForHydrationSettle(page);
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
}

async function axe(page: Page, include?: string) {
  let builder = new AxeBuilder({ page }).withTags(TAGS);
  if (include) builder = builder.include(include);
  const res = await builder.analyze();
  return res.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    tags: v.tags.filter((t) => t.startsWith('wcag') || t === 'best-practice'),
    count: v.nodes.length,
    nodes: v.nodes.slice(0, 6).map((n) => ({
      target: n.target.join(' '),
      html: n.html.slice(0, 200),
      summary: (n.failureSummary ?? '').slice(0, 300),
    })),
  }));
}

interface Stop {
  i: number;
  desc: string;
  hidden: boolean;
  ring: boolean;
  obscured: 'no' | 'partly' | 'fully';
  coveredBy: string | null;
  sameAsPrev: boolean;
}

/** One `Tab` press and a description of where focus landed. Runs in the page. */
async function tabOnce(page: Page, key = 'Tab'): Promise<Stop & { id: number }> {
  await page.keyboard.press(key);
  return page.evaluate(() => {
    const w = window as unknown as { __g2?: Map<Element, number>; __g2prev?: number };
    w.__g2 ??= new Map();
    const el = document.activeElement as HTMLElement | null;
    const isBody = !el || el === document.body || el === document.documentElement;
    let id = -1;
    if (el && !isBody) {
      if (!w.__g2.has(el)) w.__g2.set(el, w.__g2.size);
      id = w.__g2.get(el)!;
    }
    const sameAsPrev = w.__g2prev === id && id !== -1;
    w.__g2prev = id;
    if (!el || isBody) {
      return {
        i: 0,
        id,
        desc: 'BODY',
        hidden: false,
        ring: true,
        obscured: 'no' as const,
        coveredBy: null,
        sameAsPrev: false,
      };
    }
    const name = (
      el.getAttribute('aria-label') ||
      el.textContent ||
      el.getAttribute('placeholder') ||
      el.getAttribute('name') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50);
    const cls = (el.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.');
    const desc = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''} "${name}"`;
    const rect = el.getBoundingClientRect();
    const visible =
      rect.width > 0 &&
      rect.height > 0 &&
      (el.checkVisibility
        ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        : true);
    // A focus indicator on the element, its parent, or a pseudo-element.
    const hasRing = (s: CSSStyleDeclaration) =>
      (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) ||
      (s.boxShadow !== 'none' && s.boxShadow !== '') ||
      false;
    const own = getComputedStyle(el);
    const ring =
      hasRing(own) ||
      hasRing(getComputedStyle(el, '::after')) ||
      hasRing(getComputedStyle(el, '::before')) ||
      (el.parentElement ? hasRing(getComputedStyle(el.parentElement)) : false) ||
      Array.from(el.children).some((c) => hasRing(getComputedStyle(c)));
    // Obscured by a fixed or sticky layer that does not contain it (2.4.11).
    let obscured: 'no' | 'partly' | 'fully' = 'no';
    let coveredBy: string | null = null;
    if (visible) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pts: [number, number][] = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + 2, rect.top + 2],
        [rect.right - 2, rect.top + 2],
        [rect.left + 2, rect.bottom - 2],
        [rect.right - 2, rect.bottom - 2],
      ];
      let covered = 0;
      let inView = 0;
      for (const [x, y] of pts) {
        if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
        inView++;
        const top = document.elementFromPoint(x, y);
        if (!top || top === el || el.contains(top) || top.contains(el)) continue;
        // Find a fixed or sticky ancestor of the covering element.
        let n: Element | null = top;
        let layer: Element | null = null;
        while (n && n !== document.body) {
          const p = getComputedStyle(n).position;
          if (p === 'fixed' || p === 'sticky') {
            layer = n;
            break;
          }
          n = n.parentElement;
        }
        if (layer && !layer.contains(el)) {
          covered++;
          coveredBy = `${layer.tagName.toLowerCase()}${layer.id ? '#' + layer.id : ''}.${(layer.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.')}`;
        }
      }
      if (inView === 0) obscured = 'fully';
      else if (covered === inView) obscured = 'fully';
      else if (covered > 0) obscured = 'partly';
    }
    return { i: 0, id, desc, hidden: !visible, ring, obscured, coveredBy, sameAsPrev };
  });
}

test.describe.configure({ timeout: 180_000 });

// Run 2: follow-ups on what run 1 flagged, plus reflow with text spacing at 320.

/** The nearest ancestor (or the element) that paints a ring while it has focus. */
async function ringSource(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { focus: 'BODY', ringOn: null };
    const paints = (s: CSSStyleDeclaration) =>
      (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) ||
      (s.boxShadow !== 'none' && s.boxShadow !== '');
    let n: HTMLElement | null = el;
    let depth = 0;
    while (n && depth < 8) {
      const s = getComputedStyle(n);
      if (paints(s)) {
        return {
          focus: `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50)}"`,
          ringOn: `${n.tagName.toLowerCase()}.${(n.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.')}`,
          depth,
          outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`,
          offset: s.outlineOffset,
          focusVisible: el.matches(':focus-visible'),
        };
      }
      n = n.parentElement;
      depth++;
    }
    return {
      focus: el.tagName.toLowerCase(),
      ringOn: null,
      focusVisible: el.matches(':focus-visible'),
    };
  });
}

for (const vp of WIDTHS) {
  for (const [path, sel] of [
    ['/products', 'a.after\\:absolute'],
    ['/categories', 'a.after\\:absolute'],
    ['/products/revit', 'a.after\\:absolute'],
    ['/products/fixture-hybrid-via', 'a.after\\:absolute'],
  ] as const) {
    test(`card ring ${path} @${vp.width}`, async ({ page }, testInfo) => {
      await presetConsent(page);
      await page.setViewportSize(vp);
      await page.goto(path);
      await waitForHydrationSettle(page);
      await loadLazy(page);
      const out: unknown[] = [];
      let shots = 0;
      for (let i = 0; i < 160 && out.length < 3; i++) {
        await page.keyboard.press('Tab');
        const isCard = await page.evaluate((s) => !!document.activeElement?.matches(s), sel);
        if (!isCard) continue;
        const r = await ringSource(page);
        out.push(r);
        if (shots < 1) {
          const box = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement;
            const card = el.closest('[class*="has-focus-visible"]') ?? el.parentElement ?? el;
            const b = (card as HTMLElement).getBoundingClientRect();
            return { x: b.x, y: b.y, w: b.width, h: b.height };
          });
          const clip = {
            x: Math.max(0, box.x - 12),
            y: Math.max(0, box.y - 12),
            width: Math.min(vp.width - Math.max(0, box.x - 12), box.w + 24),
            height: Math.max(1, box.h + 24),
          };
          await testInfo.attach(`card-ring-${path.replace(/\W+/g, '_')}-${vp.width}.png`, {
            body: await page.screenshot({ clip }),
            contentType: 'image/png',
          });
          shots++;
        }
      }
      emit(testInfo, 'card-ring', { route: path, width: vp.width, samples: out });
    });
  }
}

for (const vp of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test(`banner obscuring on list-your-product @${vp.width}`, async ({ page }, testInfo) => {
    await page.setViewportSize(vp);
    await page.goto('/vendor-program/list-your-product');
    await waitForHydrationSettle(page);
    await page.waitForTimeout(500);
    const hits: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      const s = await tabOnce(page);
      if (s.desc === 'BODY') break;
      if (s.obscured === 'no') continue;
      const detail = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement;
        const r = el.getBoundingClientRect();
        const banner = document.querySelector('aec-consent-banner [role="region"] .aec-popover');
        const b = banner?.getBoundingClientRect();
        let scroller: string | null = null;
        let n = el.parentElement;
        while (n && n !== document.body) {
          const st = getComputedStyle(n);
          if (/(auto|scroll)/.test(st.overflowY) && n.scrollHeight > n.clientHeight) {
            scroller = `${n.tagName.toLowerCase()}.${(n.getAttribute('class') || '').split(/\s+/).slice(0, 3).join('.')}`;
            break;
          }
          n = n.parentElement;
        }
        return {
          el: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} "${(el.textContent || '').trim().slice(0, 30)}"`,
          elTop: Math.round(r.top),
          elBottom: Math.round(r.bottom),
          bannerTop: b ? Math.round(b.top) : null,
          viewport: window.innerHeight,
          scrollY: Math.round(window.scrollY),
          maxScroll: document.documentElement.scrollHeight - window.innerHeight,
          reserveAttr: document.documentElement.hasAttribute('data-consent-reserve'),
          reserve: document.documentElement.style.getPropertyValue('--aec-consent-reserve'),
          scrollMarginBottom: getComputedStyle(el).scrollMarginBottom,
          scroller,
        };
      });
      hits.push({ ...s, detail });
      await testInfo.attach(`banner-${vp.width}-${hits.length}.png`, {
        body: await page.screenshot(),
        contentType: 'image/png',
      });
      // Can the visitor reveal it without moving focus? Try Escape.
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      const afterEsc = await page.evaluate(() => ({
        bannerStill: !!document.querySelector('aec-consent-banner [role="region"]'),
        focus: document.activeElement?.tagName.toLowerCase(),
      }));
      (hits[hits.length - 1] as Record<string, unknown>)['afterEscape'] = afterEsc;
      if (hits.length >= 3) break;
    }
    emit(testInfo, 'banner-obscure', { width: vp.width, hits });
  });
}

for (const vp of WIDTHS) {
  test(`section nav next Tab @${vp.width}`, async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize(vp);
    await page.goto('/products/revit');
    await waitForHydrationSettle(page);
    const links = page.locator('aec-section-nav a[href*="#"]');
    const count = await links.count();
    const results: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const link = links.nth(i);
      if (!(await link.isVisible())) continue;
      const label = (await link.innerText()).replace(/\s+/g, ' ').trim();
      await link.focus();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(500);
      const hash = await page.evaluate(() => location.hash.slice(1));
      await page.keyboard.press('Tab');
      const next = await page.evaluate((h) => {
        const el = document.activeElement as HTMLElement | null;
        const target = h ? document.getElementById(h) : null;
        const after =
          !!target &&
          !!el &&
          !!(
            target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING ||
            target.contains(el)
          );
        const inNav = !!el?.closest('aec-section-nav');
        return {
          next: el
            ? `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`
            : 'none',
          landsAfterTarget: after,
          inNav,
          ariaCurrent: document
            .querySelector('aec-section-nav [aria-current="location"]')
            ?.textContent?.replace(/\s+/g, ' ')
            .trim(),
        };
      }, hash);
      results.push({ label, hash, ...next });
    }
    emit(testInfo, 'section-nav-2', { width: vp.width, count, results });
  });
}

for (const path of ['/products/fixture-long-list', '/products/fixture-hybrid-via']) {
  test(`integration filters by keyboard ${path}`, async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(path);
    await waitForHydrationSettle(page);
    await loadLazy(page);
    const panel = page.locator('[data-testid="integrations-filter-panel"]');
    const present = await panel.count();
    const results: unknown[] = [];
    const live = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('main [role="status"], main [aria-live]'))
          .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 200),
      );
    if (present) {
      const input = panel.locator('input').first();
      if (await input.count()) {
        await untilHydrated(input);
        await input.focus();
        const before = await live();
        await page.keyboard.type('zz', { delay: 30 });
        await page.waitForTimeout(800);
        results.push({
          control: 'search',
          liveBefore: before,
          liveAfter: await live(),
          focusStays: await input.evaluate((el) => el === document.activeElement),
        });
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(500);
      }
      const chips = panel.locator('button');
      const n = await chips.count();
      for (let i = 0; i < Math.min(n, 4); i++) {
        const chip = chips.nth(i);
        if (!(await chip.isVisible())) continue;
        await chip.focus();
        const name = (await chip.innerText()).replace(/\s+/g, ' ').trim();
        const before = await chip.getAttribute('aria-pressed');
        const liveBefore = await live();
        await page.keyboard.press('Space');
        await page.waitForTimeout(600);
        results.push({
          control: name,
          pressedBefore: before,
          pressedAfter: await chip.getAttribute('aria-pressed').catch(() => 'gone'),
          focus: await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            return el && el !== document.body
              ? `${el.tagName.toLowerCase()} "${(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`
              : 'BODY';
          }),
          liveBefore,
          liveAfter: await live(),
        });
        if (before !== null) {
          await chip.focus().catch(() => undefined);
          await page.keyboard.press('Space');
          await page.waitForTimeout(300);
        }
      }
    }
    emit(testInfo, 'filters', { route: path, present, results, violations: await axe(page) });
  });
}

test('sort popup by keyboard on /products', async ({ page }, testInfo) => {
  await presetConsent(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/products');
  await waitForHydrationSettle(page);
  const trigger = page.locator('aec-listing-sort-select').getByRole('combobox');
  await untilHydrated(trigger);
  const listbox = page.getByRole('listbox', { name: 'Sort' });
  const tries: Record<string, unknown> = {};
  for (const key of ['Enter', 'Space', 'ArrowDown', 'Alt+ArrowDown']) {
    await trigger.focus();
    await page.keyboard.press(key);
    const open = await listbox
      .waitFor({ state: 'visible', timeout: 1500 })
      .then(() => true)
      .catch(() => false);
    tries[key] = open;
    if (open) {
      await page.keyboard.press('Escape');
      await listbox.waitFor({ state: 'hidden', timeout: 1500 }).catch(() => undefined);
    }
  }
  await trigger.focus();
  await page.keyboard.press('Enter');
  await listbox.waitFor({ state: 'visible', timeout: 1500 }).catch(() => undefined);
  const active = await page.evaluate(() => ({
    activeDescendant: document
      .querySelector('aec-listing-sort-select [role="combobox"]')
      ?.getAttribute('aria-activedescendant'),
    focus: document.activeElement?.getAttribute('role'),
  }));
  const violationsOpen = await axe(page);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => ({
    url: location.pathname + location.search,
    focusOnTrigger:
      document.activeElement ===
      document.querySelector('aec-listing-sort-select [role="combobox"]'),
    value: document
      .querySelector('aec-listing-sort-select [role="combobox"]')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim(),
  }));
  emit(testInfo, 'sort', { opensWith: tries, ...active, after, violationsOpen });
});

for (const vp of WIDTHS) {
  test(`request form empty submit by keyboard @${vp.width}`, async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize(vp);
    await page.goto('/vendor-program/list-your-product');
    await waitForHydrationSettle(page);
    const primary = page.locator('[data-testid="claim-dialog-primary"]');
    await untilHydrated(primary);
    const steps: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      await primary.focus();
      const label = (await primary.innerText()).trim();
      const disabled = await primary.isDisabled();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(800);
      steps.push({
        label,
        disabled,
        ...(await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          const invalid = Array.from(document.querySelectorAll('main [aria-invalid="true"]'));
          const described = invalid.map((f) =>
            (f.getAttribute('aria-describedby') || '')
              .split(/\s+/)
              .filter(Boolean)
              .map(
                (id) =>
                  document.getElementById(id)?.textContent?.replace(/\s+/g, ' ').trim() ??
                  `MISSING ${id}`,
              ),
          );
          return {
            focus: el
              ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} invalid=${el.getAttribute('aria-invalid')}`
              : 'none',
            invalidCount: invalid.length,
            focusIsFirstInvalid: invalid.length > 0 && invalid[0] === el,
            described: described.slice(0, 4),
            alerts: Array.from(document.querySelectorAll('main [role="alert"]')).map((a) =>
              (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
            ),
            heading: document
              .querySelector('[data-testid="claim-dialog-body"] h3')
              ?.textContent?.trim(),
          };
        })),
      });
    }
    emit(testInfo, 'request-form', { width: vp.width, steps, violations: await axe(page) });
  });
}

// Reflow at 320, with and without WCAG 1.4.12 text spacing.
const SPACING = `* { line-height: 1.5 !important; letter-spacing: 0.12em !important;
  word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }`;
test.describe('reflow at 320', () => {
  test.use({ viewport: { width: 320, height: 640 } });
  for (const [, path] of ROUTES) {
    test(`reflow ${path}`, async ({ page }, testInfo) => {
      await presetConsent(page);
      await page.goto(path);
      await waitForHydrationSettle(page);
      await loadLazy(page);
      const measure = () =>
        page.evaluate(() => {
          const sideways =
            document.documentElement.scrollWidth - document.documentElement.clientWidth;
          const clipped: string[] = [];
          for (const el of Array.from(document.querySelectorAll<HTMLElement>('main *'))) {
            if (!el.checkVisibility?.()) continue;
            const s = getComputedStyle(el);
            const hides = s.overflow !== 'visible' || s.webkitLineClamp !== 'none';
            if (!hides) continue;
            const text = (el.textContent || '').trim();
            if (!text || el.children.length > 3) continue;
            if (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2) {
              clipped.push(
                `${el.tagName.toLowerCase()}.${(el.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.')} clamp=${s.webkitLineClamp} "${text.slice(0, 30)}"`,
              );
            }
          }
          return { sideways, clipped: clipped.slice(0, 6), clippedCount: clipped.length };
        });
      const plain = await measure();
      await page.addStyleTag({ content: SPACING });
      await page.waitForTimeout(200);
      const spaced = await measure();
      emit(testInfo, 'reflow', { route: path, plain, spaced });
    });
  }
});
