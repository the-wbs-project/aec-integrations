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
import { attachConsoleCapture, waitForHydrationSettle } from '../e2e/console-capture';
import { untilHydrated } from '../e2e/hydration';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
const MAX_STOPS = 160;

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

/** Tab from the top of the page until the cycle closes or MAX_STOPS. */
async function walk(page: Page, testInfo: TestInfo, label: string, scope?: string) {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    window.scrollTo(0, 0);
    const w = window as unknown as { __g2?: Map<Element, number>; __g2prev?: number };
    w.__g2 = new Map();
    w.__g2prev = undefined;
  });
  const stops: Stop[] = [];
  let firstId = -1;
  let closed = false;
  let traps = 0;
  for (let i = 0; i < MAX_STOPS; i++) {
    const s = await tabOnce(page);
    s.i = i;
    if (s.desc === 'BODY') {
      // Focus left the document (end of the cycle in headless Chromium).
      if (stops.length > 0) {
        closed = true;
        break;
      }
      continue;
    }
    if (firstId === -1) firstId = s.id;
    else if (s.id === firstId) {
      closed = true;
      break;
    }
    if (s.sameAsPrev) traps++;
    stops.push(s);
    if (traps >= 3) break;
  }
  const outOfScope =
    scope === undefined
      ? 0
      : await page.evaluate((sel) => {
          const root = document.querySelector(sel);
          const el = document.activeElement;
          return root && el && !root.contains(el) ? 1 : 0;
        }, scope);
  const problems = stops.filter((s) => s.hidden || !s.ring || s.obscured !== 'no');
  emit(testInfo, 'keys', {
    label,
    stops: stops.length,
    closed,
    trapSuspect: traps >= 3,
    hidden: stops.filter((s) => s.hidden).map((s) => s.desc),
    noRing: stops.filter((s) => !s.hidden && !s.ring).map((s) => s.desc),
    fullyObscured: stops
      .filter((s) => s.obscured === 'fully')
      .map((s) => `${s.desc} by ${s.coveredBy}`),
    partlyObscured: stops
      .filter((s) => s.obscured === 'partly')
      .map((s) => `${s.desc} by ${s.coveredBy}`),
    outOfScope,
  });
  return { stops, problems, closed };
}

async function structure(page: Page) {
  return page.evaluate(() => {
    const h1 = Array.from(document.querySelectorAll('h1')).filter(
      (h) => (h as HTMLElement).checkVisibility?.() ?? true,
    ).length;
    const levels = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
      .filter((h) => (h as HTMLElement).checkVisibility?.() ?? true)
      .map((h) => Number(h.tagName[1]));
    const skips: string[] = [];
    for (let i = 1; i < levels.length; i++) {
      if (levels[i] > levels[i - 1] + 1) skips.push(`h${levels[i - 1]}->h${levels[i]}`);
    }
    const sideways = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    return { h1, skips: [...new Set(skips)], sideways };
  });
}

test.describe.configure({ timeout: 180_000 });

for (const vp of WIDTHS) {
  test.describe(`gate 2 at ${vp.width}px`, () => {
    test.use({ viewport: vp, reducedMotion: 'reduce' });

    for (const [name, path] of ROUTES) {
      test(`${name} ${path}`, async ({ page }, testInfo) => {
        await presetConsent(page);
        const consoleCap = attachConsoleCapture(page);
        const res = await page.goto(path);
        await waitForHydrationSettle(page);
        await loadLazy(page);
        const status = res?.status() ?? 0;
        const violations = await axe(page);
        const struct = await structure(page);
        emit(testInfo, 'axe', { route: path, width: vp.width, status, violations });
        emit(testInfo, 'structure', { route: path, width: vp.width, ...struct });
        await walk(page, testInfo, `${path} @${vp.width}`);
        emit(testInfo, 'console', {
          route: path,
          width: vp.width,
          errors: consoleCap.errors.slice(0, 5),
          pageErrors: consoleCap.pageErrors.slice(0, 5),
        });
      });
    }
  });
}

// First visit, consent banner up (the gate 1 R1 class).
for (const path of ['/', '/products/revit', '/vendor-program/list-your-product']) {
  for (const vp of [
    { width: 390, height: 844 },
    { width: 320, height: 640 },
  ]) {
    test(`banner first visit ${path} @${vp.width}`, async ({ page }, testInfo) => {
      await page.setViewportSize(vp);
      await page.goto(path);
      await waitForHydrationSettle(page);
      const violations = await axe(page);
      emit(testInfo, 'axe', { route: `${path} (banner)`, width: vp.width, violations });
      await walk(page, testInfo, `${path} banner @${vp.width}`);
    });
  }
}

test.describe('interactive patterns by keyboard', () => {
  test.use({ reducedMotion: 'reduce' });

  test('Browse menu at 1440', async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    const nav = page.locator('aec-site-header').getByRole('navigation', { name: 'Primary' });
    const browse = nav.getByRole('link', { name: 'Browse', exact: true });
    await untilHydrated(browse);
    await browse.focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(400);
    const open = await browse.getAttribute('aria-expanded');
    const focusIn = await page.evaluate(
      () => !!document.querySelector('#browse-menu-panel')?.contains(document.activeElement),
    );
    const violations = await axe(page);
    let stops = 0;
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(
        () => !!document.querySelector('#browse-menu-panel')?.contains(document.activeElement),
      );
      if (!inside) break;
      stops++;
    }
    // Back into the panel, then Escape.
    await browse.focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const afterEsc = await page.evaluate(() => ({
      focusedBrowse: document.activeElement?.textContent?.trim() === 'Browse',
      expanded: document
        .querySelector('aec-site-header [aria-controls="browse-menu-panel"]')
        ?.getAttribute('aria-expanded'),
    }));
    emit(testInfo, 'pattern', {
      pattern: 'browse-menu',
      openedByArrowDown: open === 'true',
      focusMovedIn: focusIn,
      panelStops: stops,
      afterEscape: afterEsc,
      violations,
    });
  });

  test('mobile menu at 390', async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const toggle = page.locator('aec-nav-menu [data-nav-menu-toggle]');
    await untilHydrated(toggle);
    await toggle.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    const expanded = await toggle.getAttribute('aria-expanded');
    const dialog = await page.getByRole('dialog', { name: 'Menu' }).count();
    const violations = await axe(page);
    // Expand every section by keyboard, then walk: focus must stay in the menu.
    const sections = page.locator('#nav-menu-panel button[aria-expanded="false"]');
    const n = await sections.count();
    for (let i = 0; i < n; i++) {
      await page
        .locator('#nav-menu-panel button[aria-expanded="false"]')
        .first()
        .focus()
        .catch(() => undefined);
      await page.keyboard.press('Enter');
    }
    await page.waitForTimeout(300);
    const violationsExpanded = await axe(page);
    let escaped = 0;
    let stops = 0;
    for (let i = 0; i < 120; i++) {
      await page.keyboard.press('Tab');
      stops++;
      const inMenu = await page.evaluate(() => {
        const el = document.activeElement;
        const panel = document.querySelector('#nav-menu-panel');
        const t = document.querySelector('aec-nav-menu [data-nav-menu-toggle]');
        return !!el && (panel?.contains(el) || el === t);
      });
      if (!inMenu) escaped++;
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const afterEsc = await page.evaluate(() => ({
      focusOnToggle:
        document.activeElement === document.querySelector('aec-nav-menu [data-nav-menu-toggle]'),
      expanded: document
        .querySelector('aec-nav-menu [data-nav-menu-toggle]')
        ?.getAttribute('aria-expanded'),
    }));
    emit(testInfo, 'pattern', {
      pattern: 'mobile-menu',
      openedByEnter: expanded === 'true',
      dialogNamed: dialog,
      sectionsExpanded: n,
      tabPresses: stops,
      focusLeftMenu: escaped,
      afterEscape: afterEsc,
      violations,
      violationsExpanded,
    });
  });

  for (const vp of WIDTHS) {
    test(`section nav on a product page at ${vp.width}`, async ({ page }, testInfo) => {
      await presetConsent(page);
      await page.setViewportSize(vp);
      await page.goto('/products/revit');
      await waitForHydrationSettle(page);
      const links = page.locator('aec-section-nav a[href*="#"]');
      const count = await links.count();
      const results: Record<string, unknown>[] = [];
      for (let i = 0; i < Math.min(count, 6); i++) {
        const link = links.nth(i);
        if (!(await link.isVisible())) continue;
        await link.focus();
        const label = (await link.textContent())?.replace(/\s+/g, ' ').trim();
        await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
        results.push({
          label,
          ...(await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            const hash = location.hash.slice(1);
            const target = hash ? document.getElementById(hash) : null;
            let targetUnderLayer = false;
            if (target) {
              const r = target.getBoundingClientRect();
              const top = document.elementFromPoint(r.left + 4, Math.max(r.top + 4, 0));
              let n: Element | null = top;
              while (n && n !== document.body) {
                const p = getComputedStyle(n).position;
                if ((p === 'fixed' || p === 'sticky') && !n.contains(target)) {
                  targetUnderLayer = true;
                  break;
                }
                n = n.parentElement;
              }
            }
            return {
              hash,
              focus: el ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}` : 'none',
              focusInTarget: !!target && !!el && (target === el || target.contains(el)),
              targetTopUnderStickyLayer: targetUnderLayer,
            };
          })),
        });
      }
      emit(testInfo, 'pattern', { pattern: 'section-nav', width: vp.width, count, results });
    });
  }

  test('integration filters on a product page at 1440', async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/products/fixture-long-list');
    await waitForHydrationSettle(page);
    await loadLazy(page);
    const controls = page.locator(
      'aec-integration-filter button, aec-integration-filter input, aec-integration-filter [role="checkbox"], aec-integration-filter [role="radio"]',
    );
    const count = await controls.count();
    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < Math.min(count, 4); i++) {
      const c = controls.nth(i);
      if (!(await c.isVisible())) continue;
      await c.focus();
      const before = await c.evaluate((el) => ({
        pressed: el.getAttribute('aria-pressed'),
        checked: (el as HTMLInputElement).checked ?? null,
        ariaChecked: el.getAttribute('aria-checked'),
        name: (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim(),
      }));
      const live = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[role="status"],[aria-live]'))
          .map((n) => n.textContent?.replace(/\s+/g, ' ').trim())
          .join(' | '),
      );
      await page.keyboard.press('Space');
      await page.waitForTimeout(400);
      const after = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
          focus: el
            ? `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`
            : 'none',
          onBody: !el || el === document.body,
          live: Array.from(document.querySelectorAll('[role="status"],[aria-live]'))
            .map((n) => n.textContent?.replace(/\s+/g, ' ').trim())
            .join(' | '),
        };
      });
      const state = await c
        .evaluate((el) => ({
          pressed: el.getAttribute('aria-pressed'),
          checked: (el as HTMLInputElement).checked ?? null,
          ariaChecked: el.getAttribute('aria-checked'),
        }))
        .catch(() => null);
      results.push({ before, state, liveChanged: live !== after.live, ...after });
      // Undo.
      await c.focus().catch(() => undefined);
      await page.keyboard.press('Space');
      await page.waitForTimeout(300);
    }
    const violations = await axe(page);
    emit(testInfo, 'pattern', { pattern: 'integration-filters', count, results, violations });
  });

  for (const vp of WIDTHS) {
    test(`closest matches toggle at ${vp.width}`, async ({ page }, testInfo) => {
      await presetConsent(page);
      await page.setViewportSize(vp);
      await page.goto('/products/revit/integrations/dynamo-for-revit');
      await waitForHydrationSettle(page);
      await loadLazy(page);
      const keeps = page.locator('[data-testid^="pair-matches-keep-"]');
      const count = await keeps.count();
      let result: Record<string, unknown> = { reached: false };
      if (count >= 2) {
        const second = keeps.nth(1);
        await untilHydrated(second);
        await second.focus();
        await page.keyboard.press('Enter');
        await page.waitForTimeout(400);
        result = {
          reached: true,
          secondPressed: await second.getAttribute('aria-pressed'),
          firstPressed: await keeps.nth(0).getAttribute('aria-pressed'),
          focusStill: await page.evaluate(() =>
            (document.activeElement?.getAttribute('data-testid') ?? '').startsWith(
              'pair-matches-keep-',
            ),
          ),
          violations: await axe(page),
        };
      }
      emit(testInfo, 'pattern', { pattern: 'closest-matches', width: vp.width, count, ...result });
    });
  }

  test('claim dialog by keyboard at 1440 and 390', async ({ page }, testInfo) => {
    await presetConsent(page);
    for (const vp of WIDTHS) {
      await page.setViewportSize(vp);
      await page.goto('/vendor-program');
      await waitForHydrationSettle(page);
      const trigger = page
        .locator('aec-plan-cards section[aria-labelledby="plan-card-managed"]')
        .getByRole('link', { name: 'Claim your listing' });
      await untilHydrated(trigger);
      const dialog = page.getByRole('dialog');
      let opened = false;
      for (let i = 0; i < 5 && !opened; i++) {
        await trigger.focus();
        await page.keyboard.press('Enter');
        opened = await dialog
          .waitFor({ state: 'visible', timeout: 2000 })
          .then(() => true)
          .catch(() => false);
      }
      const focusInDialog = await page.evaluate(
        () => !!document.querySelector('[role="dialog"]')?.contains(document.activeElement),
      );
      const violations = opened ? await axe(page) : [];
      let left = 0;
      for (let i = 0; i < 40 && opened; i++) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(
          () => !!document.querySelector('[role="dialog"]')?.contains(document.activeElement),
        );
        if (!inside) left++;
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const closed = !(await dialog.isVisible().catch(() => false));
      const focusBack = await trigger.evaluate((el) => el === document.activeElement);
      emit(testInfo, 'pattern', {
        pattern: 'claim-dialog',
        width: vp.width,
        opened,
        focusInDialog,
        focusLeftDialog: left,
        closedByEscape: closed,
        focusBackOnTrigger: focusBack,
        violations,
      });
    }
  });

  test('correction drawer by keyboard at 1440 and 390', async ({ page }, testInfo) => {
    await presetConsent(page);
    for (const vp of WIDTHS) {
      await page.setViewportSize(vp);
      await page.goto('/products/dynamo-for-revit');
      await waitForHydrationSettle(page);
      const trigger = page.getByRole('link', { name: 'Suggest a correction' }).first();
      await untilHydrated(trigger);
      const drawer = page.locator('.aec-drawer');
      let opened = false;
      for (let i = 0; i < 5 && !opened; i++) {
        await trigger.focus();
        await page.keyboard.press('Enter');
        opened = await drawer
          .waitFor({ state: 'visible', timeout: 2000 })
          .then(() => true)
          .catch(() => false);
      }
      const focusIn = await page.evaluate(
        () => !!document.querySelector('.aec-drawer')?.contains(document.activeElement),
      );
      const violations = opened ? await axe(page) : [];
      let left = 0;
      for (let i = 0; i < 40 && opened; i++) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(
          () => !!document.querySelector('.aec-drawer')?.contains(document.activeElement),
        );
        if (!inside) left++;
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      const closed = !(await drawer.isVisible().catch(() => false));
      const focusBack = await trigger.evaluate((el) => el === document.activeElement);
      emit(testInfo, 'pattern', {
        pattern: 'correction-drawer',
        width: vp.width,
        opened,
        focusIn,
        focusLeftDrawer: left,
        closedByEscape: closed,
        focusBackOnTrigger: focusBack,
        violations,
      });
    }
  });

  // Forms: submit by keyboard with nothing filled. Nothing is sent on an empty form.
  for (const path of ['/auth/login', '/vendor-program/list-your-product', '/contact']) {
    for (const vp of WIDTHS) {
      test(`empty submit by keyboard ${path} @${vp.width}`, async ({ page }, testInfo) => {
        await presetConsent(page);
        await page.setViewportSize(vp);
        await page.goto(path);
        await waitForHydrationSettle(page);
        const submit = page.locator('main form button[type="submit"]').first();
        const has = (await submit.count()) > 0;
        if (has) {
          await untilHydrated(submit).catch(() => undefined);
          await submit.focus();
          await page.keyboard.press('Enter');
          await page.waitForTimeout(800);
        }
        const state = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          const invalid = Array.from(document.querySelectorAll('main [aria-invalid="true"]'));
          const dangling: string[] = [];
          for (const f of invalid) {
            for (const id of (f.getAttribute('aria-describedby') || '').split(/\s+/)) {
              if (id && !document.getElementById(id)) dangling.push(id);
            }
          }
          return {
            focus: el
              ? `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} invalid=${el.getAttribute('aria-invalid')}`
              : 'none',
            invalidCount: invalid.length,
            focusIsFirstInvalid: invalid.length > 0 && invalid[0] === el,
            alerts: document.querySelectorAll('main [role="alert"]').length,
            danglingDescribedBy: dangling,
          };
        });
        const violations = await axe(page);
        emit(testInfo, 'pattern', {
          pattern: 'empty-submit',
          route: path,
          width: vp.width,
          hasSubmit: has,
          ...state,
          violations,
        });
      });
    }
  }

  test('sign-in sent state by keyboard', async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.addInitScript(() => {
      (window as unknown as { __AECI_SUPABASE__: unknown }).__AECI_SUPABASE__ = {
        url: 'https://stub.supabase.test',
        anonKey: 'e2e-anon-key',
      };
    });
    await page.route('**/auth/v1/otp**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/auth/login');
    const submit = page.getByRole('button', { name: 'Email me a sign-in link' });
    await submit.waitFor({ state: 'visible' });
    await page.waitForFunction(
      () =>
        !(
          Array.from(document.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('Email me a sign-in link'),
          ) as HTMLButtonElement | undefined
        )?.disabled,
      undefined,
      { timeout: 15000 },
    );
    await page.locator('#login-email').focus();
    await page.keyboard.type('pm@example.com');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);
    const state = await page.evaluate(() => ({
      focus: `${document.activeElement?.tagName.toLowerCase()} "${document.activeElement?.textContent?.trim().slice(0, 40)}"`,
    }));
    const violations = await axe(page);
    emit(testInfo, 'pattern', { pattern: 'sign-in-sent', ...state, violations });
  });
});
