/**
 * AECI-1996 / AECI-2092: the one Playwright `test` every e2e spec imports.
 *
 * It guards every browser context the suite opens, including the ones a spec makes
 * with `browser.newContext()` or `browser.newPage()`. On each context:
 *
 *   - A request to the stack under test passes.
 *   - A request to a PostHog host is answered here with an empty payload (empty
 *     config, empty flags). CI boots the stack with the committed `phc_` key, so the
 *     client starts on every page. This is the only place in `e2e/` that handles a
 *     PostHog host.
 *   - Every other outside request is aborted, so a page load never waits on the
 *     network and no spec reaches a real third party.
 *
 * It also fails a test when a PostHog request carried a value the test typed into
 * a text field. The values are recorded in the page (`recordTypedValues`) and checked
 * once the test ends, so a request sent after the last keystroke is still caught.
 *
 * Import `test` and `expect` from here, never from `@playwright/test`. ESLint enforces
 * it for `e2e/**` (`apps/web/eslint.config.mjs`). Types still come from
 * `@playwright/test`. The rule itself lives in `outside-hosts.ts`.
 */
import { test as base, expect, type BrowserContext } from '@playwright/test';

import {
  TYPED_BINDING,
  findLeaks,
  isPostHogHost,
  outsideOriginPattern,
  postHogAnswer,
  postHogRequestText,
  recordTypedValues,
} from './outside-hosts';

/** What the running test's contexts saw. Typed values are the latest per element. */
interface Sink {
  readonly typed: Map<string, string>;
  readonly analytics: { line: string; text: string }[];
}

/**
 * The running test's sink. A worker runs one test at a time, so a module variable is
 * enough. Outside a test (a `beforeAll` crawl) it is `null`: requests are still
 * answered or aborted, and nothing is recorded.
 */
let current: Sink | null = null;

/** Install the guard on one context. Runs before the context opens any page. */
async function guardContext(context: BrowserContext, baseURL: string | undefined): Promise<void> {
  await context.exposeBinding(TYPED_BINDING, (_source, id: string, value: string) => {
    current?.typed.set(id, value);
  });
  await context.addInitScript(recordTypedValues, TYPED_BINDING);
  await context.route(outsideOriginPattern(baseURL), (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!isPostHogHost(url.hostname)) return route.abort('blockedbyclient');
    current?.analytics.push({
      line: `${request.method()} ${url.origin}${url.pathname}`,
      text: postHogRequestText(request.url(), request.postDataBuffer()),
    });
    const answer = postHogAnswer(url);
    return route.fulfill({ status: 200, contentType: answer.contentType, body: answer.body });
  });
}

export const test = base.extend<{ _outsideHosts: void }, { _guardedBrowser: void }>({
  // Every context in the worker, the default one included, comes from
  // `browser.newContext()`; `browser.newPage()` calls it too. Wrapping it here is
  // what reaches the contexts a spec makes for itself.
  _guardedBrowser: [
    async ({ browser }, use, workerInfo) => {
      const baseURL = workerInfo.project.use.baseURL;
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        await guardContext(context, options?.baseURL ?? baseURL);
        return context;
      };
      await use();
      browser.newContext = newContext;
    },
    { scope: 'worker', auto: true },
  ],

  _outsideHosts: [
    // Playwright reads a fixture's dependencies from this pattern; this one has none.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const sink: Sink = { typed: new Map(), analytics: [] };
      current = sink;
      await use();
      current = null;
      expect(
        findLeaks(sink.typed.values(), sink.analytics),
        'no value the test typed reached a PostHog request',
      ).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
