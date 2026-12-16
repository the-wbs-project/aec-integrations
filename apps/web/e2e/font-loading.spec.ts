/**
 * AECI-1892: the web fonts are self-hosted, and the text that paints before they
 * arrive takes the same space as the text after.
 *
 * - `index.html` declares every `@font-face`: the two web fonts from `/fonts/`, and
 *   the size-matched fallback faces. They must sit in the server HTML. The SSR
 *   critical-CSS pass (Beasties) drops `@font-face` rules from the inlined styles,
 *   so a face moved into `styles.css` would only exist once the late stylesheet
 *   loads, and the text would move twice.
 * - Every fallback family the token stacks in `styles.css` name must be declared.
 * - No font is preloaded (a preload delayed first paint, see index.html).
 * - The font files carry a one-year immutable Cache-Control (`public/_headers`).
 * - With the web fonts blocked, the first heading and the block under it sit where
 *   they sit with the fonts loaded. That check needs the local fallback fonts
 *   (Georgia or Noto Serif), so it skips on a machine with neither. CI installs Noto
 *   Serif, Android's serif (AECI-2054).
 * - On an Android page, the sans line under the first heading sits where it sits with
 *   the fonts loaded. The test removes the Arial and Georgia faces from the HTML,
 *   because Android ships neither, so the Roboto and Noto Serif faces paint. It skips
 *   on a machine without Roboto and Noto Serif. CI installs both (AECI-2397).
 * - On a Linux page, the same holds with the Liberation faces (AECI-2074, AECI-1901).
 *   The test removes the Georgia and Noto Serif faces, so the serif paints in the
 *   Liberation Serif face, as on a Linux desktop or Chromebook with no Noto Serif, and
 *   the sans in the Arial face's Liberation Sans. It skips on a machine without
 *   Liberation Sans and Liberation Serif. The Playwright image CI runs in ships both
 *   (`fonts-liberation`, one of the image's own font packages), so it runs in CI.
 *
 * Paths are `baseURL`-relative: never hardcode a port.
 */
import { type Browser } from '@playwright/test';
import { expect, test } from './fixtures';

const FONT_FILE = /\.woff2(?:\?|$)/;

/** `@font-face` blocks in the server HTML. The inlined critical CSS carries none. */
function fontFaces(html: string): { family: string; src: string }[] {
  return [...html.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => ({
    family: m[1].match(/font-family:\s*'([^']+)'/)?.[1] ?? '',
    src: m[1].match(/src:\s*([^;]+);/)?.[1] ?? '',
  }));
}

test.describe('self-hosted web fonts (AECI-1892)', () => {
  test('the server HTML declares every face and preloads none', async ({ request }) => {
    for (const path of ['/', '/products/revit']) {
      const html = await (await request.get(path)).text();
      expect(html, `${path}: no Google Fonts request`).not.toMatch(
        /fonts\.(googleapis|gstatic)\.com/,
      );

      // No font preload: one delayed first paint without making the fonts arrive sooner
      // (index.html). The critical-CSS pass adds none either.
      expect(html, `${path}: no font preload`).not.toMatch(/<link[^>]*as="font"[^>]*>/);

      const families = new Set(fontFaces(html).map((f) => f.family));
      expect(families.has('Source Serif 4'), 'Source Serif 4 face').toBe(true);
      expect(families.has('Atkinson Hyperlegible Next'), 'Atkinson face').toBe(true);

      // Every fallback family a token stack names (in the inlined :root block) is
      // declared in the HTML.
      const named = new Set(
        [
          ...html.matchAll(
            /["'](Source Serif 4 (?:Noto |Liberation )?Fallback \d+|Atkinson Hyperlegible Next(?: Caps)?(?: Roboto)? Fallback)["']/g,
          ),
        ].map((m) => m[1]),
      );
      // Serif 24, 32, 40 and 60, the Atkinson face and its caps face. AECI-1927 moved the
      // display-scale roles onto the 60 face and removed the 48 and 56 bands. AECI-2054
      // added the four Noto Serif bands for Android, AECI-2397 the two Roboto faces,
      // AECI-2074 the four Liberation Serif bands for Linux and ChromeOS.
      expect(named.size, 'the stacks name fallback faces').toBeGreaterThanOrEqual(16);
      for (const family of named) expect(families.has(family), `${family} is declared`).toBe(true);
    }
  });

  test('the font files are served from /fonts/ with a one-year immutable cache', async ({
    request,
  }) => {
    const html = await (await request.get('/')).text();
    const urls = new Set(
      fontFaces(html).flatMap((f) => [...f.src.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1])),
    );
    expect(urls.size, 'ten font files').toBe(10);
    for (const url of urls) {
      expect(url, 'same origin, under /fonts/').toMatch(/^\/fonts\/[a-z0-9-]+\.woff2$/);
      const res = await request.get(url);
      expect(res.status(), url).toBe(200);
      expect(res.headers()['content-type'], url).toBe('font/woff2');
      expect(res.headers()['cache-control'], url).toBe('public, max-age=31536000, immutable');
    }
  });
});

interface Geometry {
  heading: number[];
  next: number[];
  fallbackFaces: string[];
  /** AECI-2054: Noto Serif is installed on this machine (CI installs it). */
  notoSerifInstalled: boolean;
  /** AECI-2397: the first sans line after the h1, as [top, height]. */
  sansLine: number[];
  /** AECI-2397: Roboto is installed on this machine (CI installs it). */
  robotoInstalled: boolean;
  /** AECI-2074: Liberation Sans and Liberation Serif are installed (CI's image has both). */
  liberationInstalled: boolean;
}

/**
 * AECI-2397: the `src` of every Arial and Georgia fallback face. Android ships neither.
 * The Arial faces' `src` runs over several lines, so the pattern allows a line break.
 */
const DESKTOP_FACE_SRC = /src:\s*local\('(?:Arial|Georgia)[^;]*;/g;

/**
 * AECI-2074: the `src` of every Georgia and Noto Serif fallback face. A Linux desktop or a
 * Chromebook has no Georgia, and many have no Noto Serif. The Arial faces stay: on Linux
 * their `local('Liberation Sans')` (on ChromeOS `local('Arimo')`) is what loads.
 */
const NON_LINUX_SERIF_SRC = /src:\s*local\('(?:Georgia|Noto Serif)[^;]*;/g;

async function geometry(
  browser: Browser,
  url: string,
  width: number,
  fonts: 'blocked' | 'loaded',
  device: 'any' | 'android' | 'linux' = 'any',
): Promise<Geometry> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(() =>
    globalThis.localStorage.setItem('aeci_analytics_consent', 'denied'),
  );
  const page = await context.newPage();
  if (fonts === 'blocked') await page.route(FONT_FILE, (route) => route.abort());
  // An Android page: the Arial and Georgia faces point at no font, so the stacks fall
  // through to the Roboto and Noto Serif faces, as on a phone.
  // A Linux page: the Georgia and Noto Serif faces point at no font, so the serif stacks
  // fall through to the Liberation Serif faces.
  if (device !== 'any') {
    const absent = device === 'android' ? DESKTOP_FACE_SRC : NON_LINUX_SERIF_SRC;
    await page.route(url, async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(absent, "src: local('aeci-absent');");
      await route.fulfill({ response, body });
    });
  }
  await page.goto(url, { waitUntil: 'load' });
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    const box = (el: Element | null) => {
      if (!el) return [];
      const r = el.getBoundingClientRect();
      return [r.y + scrollY, r.height].map((v) => Math.round(v));
    };
    const heading = document.querySelector('main h1');
    let next = heading?.nextElementSibling ?? null;
    while (next && next.getBoundingClientRect().height === 0) next = next.nextElementSibling;
    // The first element after the h1 that draws its own text in the sans.
    const sansLine = heading
      ? [...document.querySelectorAll('main *')].find(
          (el) =>
            heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING &&
            !heading.contains(el) &&
            el.getBoundingClientRect().height > 0 &&
            getComputedStyle(el).fontFamily.startsWith('"Atkinson') &&
            [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()),
        )
      : undefined;
    // A probe face, not added to the document: it loads only if the font is installed.
    const notoSerifInstalled = await new FontFace(
      'aeci-probe',
      "local('Noto Serif'), local('NotoSerif-Regular')",
    )
      .load()
      .then(() => true)
      .catch(() => false);
    const robotoInstalled = await new FontFace(
      'aeci-probe',
      "local('Roboto'), local('Roboto-Regular')",
    )
      .load()
      .then(() => true)
      .catch(() => false);
    const installed = (src: string) =>
      new FontFace('aeci-probe', src)
        .load()
        .then(() => true)
        .catch(() => false);
    const liberationInstalled =
      (await installed("local('Liberation Sans'), local('LiberationSans')")) &&
      (await installed("local('Liberation Serif'), local('LiberationSerif')"));
    return {
      heading: box(heading),
      next: box(next),
      fallbackFaces: [...document.fonts]
        .filter((f) => f.family.includes('Fallback') && f.status === 'loaded')
        .map((f) => f.family),
      notoSerifInstalled,
      sansLine: box(sansLine ?? null),
      robotoInstalled,
      liberationInstalled,
    };
  });
  await context.close();
  return result;
}

// AECI-2054: 360px (Android) and 430px (large iPhone) phones, and a product with no
// integrations wheel. The headings checked here are serif, so the test skips unless a
// serif fallback face loaded: Georgia's, Noto Serif's, which CI installs, or Liberation
// Serif's, which CI's Playwright image ships (AECI-2074).
test.describe('the fallback takes the web font’s space (AECI-1892)', () => {
  for (const path of ['/', '/products/revit', '/products/autocad']) {
    for (const width of [360, 390, 430, 1280]) {
      test(`${path} at ${width}px`, async ({ browser, baseURL }) => {
        const url = `${baseURL}${path}`;
        const first = await geometry(browser, url, width, 'blocked');
        const serifFace = first.fallbackFaces.some((family) => family.startsWith('Source Serif 4'));
        // Where Noto Serif is installed (CI), a serif face must load: a stack that stopped
        // naming the Noto faces would otherwise skip this test rather than fail it.
        if (first.notoSerifInstalled || first.liberationInstalled) {
          expect(
            serifFace,
            'a serif fallback face loads where Noto Serif or Liberation Serif is installed',
          ).toBe(true);
        }
        test.skip(
          !serifFace,
          'no local serif fallback font (Georgia, Noto Serif, Liberation Serif) on this machine',
        );
        const final = await geometry(browser, url, width, 'loaded');
        expect(final.heading.length, 'the page has an h1').toBe(2);
        expect(Math.abs(first.heading[1] - final.heading[1]), 'h1 height').toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[0] - final.next[0]),
          'the block after the h1, top',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[1] - final.next[1]),
          'the block after the h1, height',
        ).toBeLessThanOrEqual(1);
      });
    }
  }
});

// AECI-2397: Android ships no Arial, so the sans fallback there is the Roboto face. The
// check runs at Android phone widths, on an Android page (`geometry`), and needs Roboto
// and Noto Serif. Where both are installed (CI), the Roboto face must load: a stack that
// stopped naming it would otherwise skip this test rather than fail it.
test.describe('on Android the fallback takes the web font’s space (AECI-2397)', () => {
  for (const path of ['/', '/products/revit', '/products/autocad']) {
    for (const width of [360, 390]) {
      test(`${path} at ${width}px`, async ({ browser, baseURL }) => {
        const url = `${baseURL}${path}`;
        const first = await geometry(browser, url, width, 'blocked', 'android');
        test.skip(
          !first.robotoInstalled || !first.notoSerifInstalled,
          'Roboto or Noto Serif is not installed on this machine',
        );
        expect(
          first.fallbackFaces.includes('Atkinson Hyperlegible Next Roboto Fallback'),
          'the Roboto fallback face loads where Roboto is installed',
        ).toBe(true);
        const final = await geometry(browser, url, width, 'loaded');
        expect(final.sansLine.length, 'a sans line follows the h1').toBe(2);
        expect(
          Math.abs(first.sansLine[0] - final.sansLine[0]),
          'the sans line after the h1, top',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.sansLine[1] - final.sansLine[1]),
          'the sans line after the h1, height',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[0] - final.next[0]),
          'the block after the h1, top',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[1] - final.next[1]),
          'the block after the h1, height',
        ).toBeLessThanOrEqual(1);
      });
    }
  }
});

// AECI-2074 and AECI-1901: Linux and ChromeOS ship no Georgia and no Arial, and many have
// no Noto Serif. There the serif fallback is the Liberation Serif face (Tinos on ChromeOS)
// and the sans fallback is the Arial face's Liberation Sans (Arimo). The check runs on a
// Linux page (`geometry`), with the Georgia and Noto Serif faces removed, and needs
// Liberation Sans and Liberation Serif, which CI's Playwright image ships. Where both are
// installed the Liberation faces must load: a stack that stopped naming them would
// otherwise skip this test rather than fail it.
test.describe('on Linux the fallback takes the web font’s space (AECI-2074)', () => {
  for (const path of ['/', '/products/revit', '/products/autocad']) {
    for (const width of [360, 390, 1280]) {
      test(`${path} at ${width}px`, async ({ browser, baseURL }) => {
        const url = `${baseURL}${path}`;
        const first = await geometry(browser, url, width, 'blocked', 'linux');
        test.skip(
          !first.liberationInstalled,
          'Liberation Sans or Liberation Serif is not installed on this machine',
        );
        expect(
          first.fallbackFaces.some((family) => family.startsWith('Source Serif 4 Liberation')),
          'a Liberation Serif fallback face loads where Liberation Serif is installed',
        ).toBe(true);
        expect(
          first.fallbackFaces.includes('Atkinson Hyperlegible Next Fallback'),
          'the Arial face loads Liberation Sans where it is installed',
        ).toBe(true);
        const final = await geometry(browser, url, width, 'loaded');
        expect(final.heading.length, 'the page has an h1').toBe(2);
        expect(Math.abs(first.heading[1] - final.heading[1]), 'h1 height').toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[0] - final.next[0]),
          'the block after the h1, top',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.next[1] - final.next[1]),
          'the block after the h1, height',
        ).toBeLessThanOrEqual(1);
        expect(final.sansLine.length, 'a sans line follows the h1').toBe(2);
        expect(
          Math.abs(first.sansLine[0] - final.sansLine[0]),
          'the sans line after the h1, top',
        ).toBeLessThanOrEqual(1);
        expect(
          Math.abs(first.sansLine[1] - final.sansLine[1]),
          'the sans line after the h1, height',
        ).toBeLessThanOrEqual(1);
      });
    }
  }
});
