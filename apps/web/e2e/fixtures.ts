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
 * AECI-1682: it also keeps what every axe scan found. `AxeBuilder.prototype.analyze` is
 * wrapped once per worker, and each test's scans are attached as `axe-scans`
 * (`axe-capture.ts`). `axe-summary-reporter.ts` turns them into the shard's summary
 * for the dated axe-run record. The wrapper returns axe's results unchanged.
 *
 * Import `test` and `expect` from here, never from `@playwright/test`. ESLint enforces
 * it for `e2e/**` (`apps/web/eslint.config.mjs`). Types still come from
 * `@playwright/test`. The rule itself lives in `outside-hosts.ts`.
 */
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type BrowserContext } from '@playwright/test';

import {
  AXE_ATTACHMENT,
  NAVIGATIONS_ATTACHMENT,
  pathOf,
  scanOf,
  type AxeScan,
} from './axe-capture';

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
  /** The PostHog project config the fake answers with (`postHogRemoteConfig`). */
  readonly remoteConfig: Readonly<Record<string, unknown>>;
}

/**
 * The running test's sink. A worker runs one test at a time, so a module variable is
 * enough. Outside a test (a `beforeAll` crawl) it is `null`: requests are still
 * answered or aborted, and nothing is recorded.
 */
let current: Sink | null = null;

/** The running test's axe scans. `null` outside a test, so a `beforeAll` scan is not kept. */
let axeScans: AxeScan[] | null = null;

/**
 * Path and query of every main-frame document the running test's pages committed, in
 * order. It is the evidence that a test reached a route: a test that failed while
 * minting a session never navigates, and a redirect commits the target, not the
 * route asked for. `null` outside a test.
 */
let navigations: string[] | null = null;

// Wrapped once, when the worker first loads this module. Every spec imports this
// module before it builds an `AxeBuilder`, and both resolve the same package copy.
const analyze = AxeBuilder.prototype.analyze;
AxeBuilder.prototype.analyze = async function analyzeAndKeep(this: AxeBuilder) {
  const results = await analyze.call(this);
  axeScans?.push(scanOf(results));
  return results;
};

/** Install the guard on one context. Runs before the context opens any page. */
async function guardContext(context: BrowserContext, baseURL: string | undefined): Promise<void> {
  await context.exposeBinding(TYPED_BINDING, (_source, id: string, value: string) => {
    current?.typed.set(id, value);
  });
  await context.addInitScript(recordTypedValues, TYPED_BINDING);
  context.on('page', (page) => {
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations?.push(pathOf(frame.url()));
    });
  });
  await context.route(outsideOriginPattern(baseURL), (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!isPostHogHost(url.hostname)) return route.abort('blockedbyclient');
    current?.analytics.push({
      line: `${request.method()} ${url.origin}${url.pathname}`,
      text: postHogRequestText(request.url(), request.postDataBuffer()),
    });
    const answer = postHogAnswer(url, current?.remoteConfig);
    return route.fulfill({ status: 200, contentType: answer.contentType, body: answer.body });
  });
}

/** One PostHog request a test's pages sent: its method and path, and its decoded text. */
export interface PostHogRequest {
  readonly line: string;
  readonly text: string;
}

export const test = base.extend<
  {
    _outsideHosts: void;
    _axeCapture: void;
    postHogRequests: readonly PostHogRequest[];
    postHogRemoteConfig: Readonly<Record<string, unknown>>;
  },
  { _guardedBrowser: void }
>({
  // AECI-2550: the PostHog project config the fake answers with. Empty, as the non-prod
  // project is close to. A spec sets it with `test.use()`, for example `{ heatmaps: true }`
  // to run heatmaps as production's project does.
  postHogRemoteConfig: [{}, { option: true }],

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
    async ({ postHogRemoteConfig }, use) => {
      const sink: Sink = { typed: new Map(), analytics: [], remoteConfig: postHogRemoteConfig };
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

  // AECI-2550: the PostHog requests the running test's pages sent so far, for a spec that
  // checks what reached the analytics provider. A live view: it grows as the test runs.
  postHogRequests: async ({ _outsideHosts }, use) => {
    void _outsideHosts;
    await use(current?.analytics ?? []);
  },

  // AECI-1682: attach the test's axe scans for `axe-summary-reporter.ts`, and the
  // documents its pages committed for the nightly `summary-reporter.ts`. A test that
  // ran no scan, or opened no page, attaches nothing for it.
  _axeCapture: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, testInfo) => {
      const scans: AxeScan[] = [];
      const visited: string[] = [];
      axeScans = scans;
      navigations = visited;
      await use();
      axeScans = null;
      navigations = null;
      if (visited.length > 0) {
        await testInfo.attach(NAVIGATIONS_ATTACHMENT, {
          body: JSON.stringify(visited),
          contentType: 'application/json',
        });
      }
      if (scans.length > 0) {
        await testInfo.attach(AXE_ATTACHMENT, {
          body: JSON.stringify(scans),
          contentType: 'application/json',
        });
      }
    },
    { auto: true },
  ],
});

export { expect };
