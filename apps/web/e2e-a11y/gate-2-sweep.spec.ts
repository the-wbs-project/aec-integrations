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

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

export const ROUTES: [string, string][] = [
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

export const WIDTHS = [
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

export async function axe(page: Page, include?: string) {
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
export async function tabOnce(page: Page, key = 'Tab'): Promise<Stop & { id: number }> {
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

// Run 3: why a field ends under the consent banner, and what overflows at 320.

for (const vp of [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  for (const attempt of [1, 2]) {
    test(`banner timing on list-your-product @${vp.width} #${attempt}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(vp);
      await page.goto('/vendor-program/list-your-product');
      await waitForHydrationSettle(page);
      const rows: unknown[] = [];
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press('Tab');
        const snap = () =>
          page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            if (!el || el === document.body) return null;
            const r = el.getBoundingClientRect();
            const region = document.querySelector(
              'aec-consent-banner [role="region"] .aec-popover',
            );
            const top = region ? region.getBoundingClientRect().top : null;
            const errors = Array.from(
              document.querySelectorAll(
                '[data-testid="claim-dialog-body"] [id$="-error"], [data-testid="claim-dialog-body"] .text-\\(--text-danger\\)',
              ),
            ).filter((e) => (e as HTMLElement).checkVisibility?.()).length;
            return {
              el: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} "${(el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 25)}"`,
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
              bannerTop: top === null ? null : Math.round(top),
              scrollY: Math.round(window.scrollY),
              errors,
            };
          });
        const now = await snap();
        if (!now) break;
        await page.waitForTimeout(400);
        const later = await snap();
        if (
          now.bannerTop !== null &&
          (now.bottom > now.bannerTop ||
            (later && later.bannerTop !== null && later.bottom > later.bannerTop))
        ) {
          rows.push({
            now,
            later,
            fully: later && later.bannerTop !== null && later.top >= later.bannerTop,
          });
        }
      }
      emit(testInfo, 'banner-timing', { width: vp.width, attempt, rows });
    });
  }
}

const SPACING = `* { line-height: 1.5 !important; letter-spacing: 0.12em !important;
  word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }`;
for (const path of ['/contact', '/legal/privacy', '/', '/updates']) {
  test(`overflow source ${path} @320`, async ({ page }, testInfo) => {
    await presetConsent(page);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(path);
    await waitForHydrationSettle(page);
    await loadLazy(page);
    await page.addStyleTag({ content: SPACING });
    await page.waitForTimeout(300);
    const out = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const wide: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
        if (!el.checkVisibility?.()) continue;
        const r = el.getBoundingClientRect();
        if (r.right > vw + 1 && r.width > 0) {
          let clipped = false;
          let n = el.parentElement;
          while (n && n !== document.body) {
            if (
              getComputedStyle(n).overflowX !== 'visible' &&
              n.getBoundingClientRect().right <= vw + 1
            ) {
              clipped = true;
              break;
            }
            n = n.parentElement;
          }
          if (!clipped)
            wide.push(
              `${el.tagName.toLowerCase()}.${(el.getAttribute('class') || '').split(/\s+/).slice(0, 3).join('.')} right=${Math.round(r.right)} "${(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`,
            );
        }
      }
      return {
        sideways: document.documentElement.scrollWidth - vw,
        wide: wide.slice(-8),
        count: wide.length,
      };
    });
    await testInfo.attach(`overflow-${path.replace(/\W+/g, '_')}.png`, {
      body: await page.screenshot({ fullPage: false }),
      contentType: 'image/png',
    });
    emit(testInfo, 'overflow', { route: path, ...out });
  });
}
