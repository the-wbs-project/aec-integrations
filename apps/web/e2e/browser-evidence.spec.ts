/**
 * AECI-1714 — the browser report on the local tier (`BROWSER_EVIDENCE_ENABLED` is
 * `"true"` in the top-level `wrangler.jsonc` block).
 *
 * `wrangler dev` sends no inbound `cf-ray`, so the gateway would stamp no
 * `Server-Timing: cfray` and the tracker would post nothing (`docs/local-dev.md`
 * §4.4). The test supplies the header itself. The gateway stamps that ray, and the
 * API stores it on the arrival row as `cf_ray`, which is exactly what Cloudflare
 * does with a real one.
 *
 * It then reads the row back from this workspace's local Postgres database (AECI-2631)
 * with `apps/api/scripts/local-pg.ts query`, the same database the local API Worker
 * reaches through its HYPERDRIVE binding. So it checks the whole loop: the browser's
 * gate, both posts, and the API's UPDATE. The helper runs in apps/api, so apps/web needs
 * no Postgres driver. With `AECI_PG_URL_LOCAL_READONLY` set (CI) it reads that server.
 *
 * Local only. A deployed tier has a real ray and no local database, so the file
 * skips when `PLAYWRIGHT_BASE_URL` is set. It also skips when the gateway stamped
 * `geo;desc="eu"`, because `wrangler dev` fills `request.cf` from the machine's real
 * location and a held region rightly sends nothing.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { request as playwrightRequest } from '@playwright/test';
import { expect, test } from './fixtures';

import { E2E_BASE_URL, E2E_WEB_PORT } from './base-url';

/** apps/api, where the local Postgres helper lives. Playwright runs from apps/web. */
const API_DIR = join(process.cwd(), '..', 'api');

/** A fresh Ray ID in Cloudflare's shape, so the row this run writes is its own. */
function freshRay(): string {
  const hex = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join(
    '',
  );
  return `${hex}-DEV`;
}

/** The arrival row's `browser_evidence`: undefined when no row exists yet. */
function evidenceFor(ray: string): string | null | undefined {
  const res = spawnSync(
    join(API_DIR, 'node_modules', '.bin', 'tsx'),
    [
      'scripts/local-pg.ts',
      'query',
      "SELECT browser_evidence FROM page_views WHERE cf_ray = $1 AND writer_provenance = 'ssr-arrival'",
      ray,
    ],
    { cwd: API_DIR, encoding: 'utf8', env: process.env },
  );
  expect(res.status, `local-pg.ts query failed: ${res.stderr}`).toBe(0);
  const rows = JSON.parse(res.stdout) as { browser_evidence: string | null }[];
  return rows.length === 0 ? undefined : rows[0].browser_evidence;
}

test.describe('browser report (AECI-1714)', () => {
  test.skip(!!process.env['PLAYWRIGHT_BASE_URL'], 'local tier only: reads the local database');

  test('a landing view posts ran, then interacted after a click, onto its arrival row', async ({
    browser,
  }) => {
    const ray = freshRay();
    // A user agent unique to this run. The API drops a second arrival for the same
    // page, user agent and network inside 10–20 s, so a re-run or an earlier spec on
    // the same page would otherwise leave this load with no row to update.
    const probeContext = await browser.newContext();
    const defaultUa = await (await probeContext.newPage()).evaluate(() => navigator.userAgent);
    await probeContext.close();
    const context = await browser.newContext({
      baseURL: E2E_BASE_URL,
      userAgent: `${defaultUa} aeci-e2e/${ray}`,
      extraHTTPHeaders: { 'cf-ray': ray },
    });
    const page = await context.newPage();

    const api = await playwrightRequest.newContext();

    // A product page when the fixture is seeded, else the index: both are cacheable,
    // so the gateway writes an arrival row for either. The probe is a HEAD, which
    // writes no row.
    const probe = await api.head(`http://localhost:${E2E_WEB_PORT}/products/fixture-procore`);
    const path = probe.status() === 200 ? '/products/fixture-procore' : '/products';

    const ranPost = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/page-views/browser-evidence') &&
        req.postDataJSON()?.evidence === 'ran',
    );
    await page.goto(path);

    const held = await page.evaluate(() =>
      (
        performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
      )?.serverTiming?.some((t) => t.name === 'geo' && t.description === 'eu'),
    );
    test.skip(held === true, 'this machine is in a held region: the report is rightly not sent');

    const ran = await ranPost;
    expect(ran.postDataJSON()).toEqual({ cf_ray: ray, evidence: 'ran' });
    expect((await ran.response())?.status()).toBe(204);
    await expect.poll(() => evidenceFor(ray), { timeout: 15_000 }).toBe('ran');

    const interactedPost = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/page-views/browser-evidence') &&
        req.postDataJSON()?.evidence === 'interacted',
    );
    await page.locator('h1').first().click();
    const interacted = await interactedPost;
    expect(interacted.postDataJSON()).toEqual({ cf_ray: ray, evidence: 'interacted' });
    await expect.poll(() => evidenceFor(ray), { timeout: 15_000 }).toBe('interacted');

    // Once per page load: a second interaction posts nothing more.
    let extra = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/page-views/browser-evidence')) extra += 1;
    });
    await page.locator('h1').first().click();
    await page.keyboard.press('Shift');
    // A fixed wait on purpose. The test proves that no second post is sent, and no
    // condition marks the end of "nothing happened". The window has to pass.
    await page.waitForTimeout(500);
    expect(extra).toBe(0);

    // Nothing was written to the browser's storage.
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => /evidence/i.test(k)),
      session: Object.keys(sessionStorage).filter((k) => /evidence/i.test(k)),
    }));
    expect(stored).toEqual({ local: [], session: [] });

    await api.dispose();
    await context.close();
  });
});
