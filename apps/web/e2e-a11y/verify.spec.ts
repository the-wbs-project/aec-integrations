/** Scratch branch only: measures AECI-2195, 2196, 2197 and 2189 in three browsers. */
import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, test } from '../e2e/fixtures';
import urls from './verify-urls.json';
import { untilAppStable } from '../e2e/hydration';
import { SURFACES } from './surfaces';
import { formatFinding, measureWalk } from './support/focus-check';
import { fakeHeaderSearch, guardWrites } from './support/page-guards';
import { openSurface, signInAs } from './support/surface-page';
import { tabWalk } from './support/tab-walk';

const rec = (key: string, value: string) =>
  test.info().annotations.push({ type: `v:${key}`, description: value });
const who = () => test.info().project.name;

const BANNER = '[aria-label="Analytics consent"]';

// ── AECI-2195 and 2197: every Tab stop of every surface ─────────────────────
for (const surface of SURFACES) {
  test(`walk ${surface.id}`, async ({ context, page }) => {
    test.skip(who() !== 'firefox', 'measured in run 51236625861');
    test.setTimeout(180_000);
    await signInAs(context, surface.persona);
    await guardWrites(page);
    await fakeHeaderSearch(page);
    await openSurface(page, surface, { settle: true });
    await expect(page.locator(BANNER)).toBeVisible();
    const bad: string[] = [];
    let n = 0;
    const walk = await tabWalk(page, {
      atDocumentEnd: 'stop',
      onStop: async (stop) => {
        n++;
        await page.waitForTimeout(50);
        const r = await page.evaluate((sel) => {
          const el = document.activeElement as HTMLElement | null;
          const region = document.querySelector(sel);
          const card = region?.querySelector('.aec-popover');
          if (!el || !region || !card) return null;
          const s = getComputedStyle(el);
          const b = el.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          const inside = region.contains(el);
          const hit = document.elementFromPoint(
            b.x + b.width / 2,
            Math.min(b.y + b.height / 2, innerHeight - 1),
          );
          const across = b.right > c.left && b.left < c.right;
          return {
            inside,
            covered: !inside && !!hit && region.contains(hit),
            part: !inside && across && b.top < c.bottom ? Math.round(b.bottom - c.top) : 0,
            auto: s.outlineStyle === 'auto',
            outline: `${s.outlineWidth} ${s.outlineStyle} ${s.outlineColor}`,
            h: Math.round(b.height),
          };
        }, BANNER);
        if (!r) return;
        const id = `${stop.role} "${stop.name.slice(0, 40)}"`;
        if (r.covered) bad.push(`COVERED ${id}`);
        else if (r.part > 0 && r.h < 400) bad.push(`PART ${r.part}px of ${r.h} ${id}`);
        if (r.auto) bad.push(`AUTO ${r.outline} ${id}`);
      },
    });
    rec('walk', `${who()} ${surface.id} ${n} stops ${walk.end}: ${bad.join('; ') || 'clean'}`);
  });
}

// ── The nightly's own pixel check, on the surfaces the two issues name ───────
const PIXELS: Record<string, string[]> = {
  chromium: ['not-found', 'login', 'integration-detail'],
  firefox: ['not-found', 'account'],
  webkit: ['not-found', 'login', 'categories-index', 'integration-detail'],
};
for (const surface of SURFACES.filter((s) => Object.values(PIXELS).flat().includes(s.id))) {
  test(`pixels ${surface.id}`, async ({ context, page }) => {
    test.skip(who() !== 'firefox' || !PIXELS[who()].includes(surface.id), 'not this browser');
    test.setTimeout(600_000);
    await signInAs(context, surface.persona);
    await guardWrites(page);
    await fakeHeaderSearch(page);
    await openSurface(page, surface, { settle: true });
    const m = await measureWalk(page, false);
    const f = m.findings.map((x) => formatFinding(x).slice(0, 260));
    rec(
      'pixels',
      `${who()} ${surface.id} ${m.measured} measured ${m.end}: ${f.join(' ;; ') || 'clean'}`,
    );
  });
}

// ── AECI-2196: a slow press on submit, on every form ─────────────────────────
async function slowPress(page: Page, form: number, field: string, value: string) {
  const f = page.locator('main form, aec-mailing-list-signup form').nth(form);
  const input = f.locator(field).last();
  const submit = f.locator('button[type="submit"]').last();
  if (
    !(await input.isVisible().catch(() => false)) ||
    !(await submit.isVisible().catch(() => false))
  )
    return 'no field';
  if (!(await submit.isEnabled())) return 'submit disabled';
  await input.fill(value);
  await submit.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const w = window as unknown as { __clicks: number };
    w.__clicks = 0;
    addEventListener(
      'click',
      (e) => {
        if ((e.target as Element).closest?.('button[type="submit"]')) w.__clicks++;
      },
      true,
    );
  });
  // Not under the consent banner, which is fixed to the viewport's foot.
  await submit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await input.focus({ timeout: 2000 }).catch(() => undefined);
  await submit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(150);
  const a = (await submit.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(150);
  const b = (await submit.boundingBox())!;
  await page.mouse.up();
  await page.waitForTimeout(100);
  const clicks = await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks);
  return `${clicks ? 'ok' : 'LOST'} moved ${Math.round(b.y - a.y)}px`;
}
const FORMS = [
  '/auth/login',
  '/updates',
  '/products',
  '/contact',
  '/products/fixture-procore/correction',
  '/vendors/fixture-procore-technologies/claim',
  '/vendor-program/list-your-product',
  '/',
];
for (const route of FORMS) {
  test(`press ${route}`, async ({ page }) => {
    test.setTimeout(150_000);
    await guardWrites(page);
    await page.addInitScript(() => localStorage.setItem('aeci_analytics_consent', 'denied'));
    const out: string[] = [];
    await page.goto(route);
    const count = await page.locator('main form, aec-mailing-list-signup form').count();
    for (let i = 0; i < Math.min(count, 4); i++) {
      for (const [field, value] of [
        ['input[type="email"]', 'x'],
        ['textarea', 'x'],
      ] as const) {
        await page.goto(route);
        await untilAppStable(page, 30_000);
        const r = await slowPress(page, i, field, value).catch(
          (e: Error) => `error ${e.message.slice(0, 80)}`,
        );
        if (r !== 'no field') out.push(`form${i} ${field}: ${r}`);
      }
    }
    rec('press', `${who()} ${route}: ${out.join('; ') || 'none'}`);
  });
}
for (const where of ['asis', 'centre'] as const) {
  test(`login press ${where}`, async ({ page }) => {
    await guardWrites(page);
    await page.goto('/auth/login');
    const submit = page.getByRole('button', { name: 'Email me a sign-in link' });
    await expect(submit).toBeEnabled({ timeout: 30_000 });
    await untilAppStable(page, 20_000).catch(() => undefined);
    await page.locator('#login-email').fill('not-an-email');
    if (where === 'asis') await submit.scrollIntoViewIfNeeded();
    else await submit.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const log: string[] = [];
      (window as unknown as { __log: string[] }).__log = log;
      for (const t of ['mousedown', 'mouseup', 'click', 'submit', 'focusin', 'focusout', 'scroll'])
        addEventListener(
          t,
          (e) => {
            const el = e.target as Element;
            log.push(`${t}:${el.id || el.tagName}@${Math.round(scrollY)}`);
          },
          true,
        );
    });
    const box = (await submit.boundingBox())!;
    const hit = await page.evaluate(
      ([x, y]) => {
        const e = document.elementFromPoint(x, y);
        return `${e?.tagName} ${e?.closest('[aria-label]')?.getAttribute('aria-label') ?? ''}`;
      },
      [box.x + box.width / 2, box.y + box.height / 2],
    );
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(150);
    const mid = (await submit.boundingBox())!;
    await page.mouse.up();
    const err = page.locator('#login-email-error');
    const seen: string[] = [];
    for (const ms of [50, 200, 1000]) {
      await page.waitForTimeout(ms);
      seen.push(String(await err.isVisible()));
    }
    const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
    const focused = await page.evaluate(() => document.activeElement?.id);
    rec(
      'login',
      `${who()} ${where}: y ${Math.round(box.y)} hit ${hit}, moved ${Math.round(mid.y - box.y)}, error ${seen.join('/')}, focus ${focused}, ${log.join(' ')}`,
    );
  });
}

// ── AECI-2189: p-as-heading on every URL the e2e suite scans ─────────────────
const SIZE = 8;
for (let i = 0; i < urls.length; i += SIZE) {
  const part = urls.slice(i, i + SIZE);
  test(`axe ${i / SIZE}`, async ({ browser, baseURL }) => {
    test.skip(true, 'measured in run 51236625861');
    test.setTimeout(240_000);
    for (const url of part) {
      const context = await browser.newContext({ baseURL });
      try {
        const persona =
          url.startsWith('/admin') || url.startsWith('/account')
            ? 'admin'
            : url.startsWith('/vendor/')
              ? 'vendor'
              : null;
        if (persona) await signInAs(context, persona);
        const page = await context.newPage();
        await guardWrites(page);
        await page.goto(url);
        await untilAppStable(page, 20_000).catch(() => undefined);
        await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        const res = await new AxeBuilder({ page }).withRules(['p-as-heading']).analyze();
        for (const n of res.violations.flatMap((v) => v.nodes)) {
          const c = /class="([^"]*)"/.exec(n.html)?.[1].slice(0, 110) ?? '(none)';
          const t = await page
            .locator(String(n.target[0]))
            .first()
            .innerText()
            .catch(() => '');
          rec('axe', JSON.stringify({ u: url, c, t: t.slice(0, 40) }));
        }
      } catch (e) {
        rec('axeerr', `${url} ${(e as Error).message.slice(0, 100)}`);
      } finally {
        await context.close();
      }
    }
  });
}
