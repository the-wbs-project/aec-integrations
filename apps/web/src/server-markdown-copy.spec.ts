/**
 * The Markdown copies through the gateway (AECI-1433, `docs/STAGE_2_5_SPEC.md` §7.3), and
 * `GET /llms.txt` (AECI-785).
 */
import { describe, expect, it, vi } from 'vitest';

import { cacheGateway, createApp, type Bindings, type SsrRenderer } from './server-runtime';

const ORIGIN = 'https://www.aecintegrations.com';

const PAGE = `<!doctype html><html><head><title>Revit · AEC Integrations</title>
  <link rel="canonical" href="${ORIGIN}/products/revit"></head>
  <body><main id="main"><h1>Revit</h1><p>BIM authoring.</p></main></body></html>`;

function fakeExecutionContext(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
    exports: {},
  } as unknown as ExecutionContext;
}

const env = {
  API: { fetch: vi.fn(async () => new Response('{}', { status: 200 })) },
  ASSETS: {},
  ALLOW_INDEXING: 'true',
} as unknown as Bindings;

function htmlRenderer(
  body = PAGE,
  status = 200,
  headers: Record<string, string> = {},
): SsrRenderer {
  return async () =>
    new Response(body, {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
    });
}

/** Run a request through the gateway, recording what it asked `Renderer` for. */
async function viaGateway(
  renderer: SsrRenderer,
  request: Request,
): Promise<{
  res: Response;
  rendered: { url: string; cacheKey?: string; accept: string | null }[];
}> {
  const app = createApp({ ssrRenderer: renderer });
  const ctx = fakeExecutionContext();
  const rendered: { url: string; cacheKey?: string; accept: string | null }[] = [];
  const gatewayCtx = {
    ...ctx,
    exports: {
      Renderer: {
        fetch: async (req: Request, init?: { cf?: { cacheKey?: string } }) => {
          rendered.push({
            url: req.url,
            cacheKey: init?.cf?.cacheKey,
            accept: req.headers.get('accept'),
          });
          return app.fetch(req, env, ctx);
        },
      },
    },
  } as unknown as ExecutionContext;
  const res = await cacheGateway.fetch(request, env, gatewayCtx);
  return { res, rendered };
}

describe('Markdown copies through the gateway (AECI-1433)', () => {
  it('serves /x.md from the HTML page, under the HTML cache key', async () => {
    const { res, rendered } = await viaGateway(
      htmlRenderer(),
      new Request(`${ORIGIN}/products/revit.md`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(rendered).toEqual([
      { url: `${ORIGIN}/products/revit`, cacheKey: '/products/revit', accept: 'text/html' },
    ]);
    const body = await res.text();
    expect(body).toContain('# Revit');
    expect(body).toContain('BIM authoring.');
    expect(res.headers.get('link')).toBe(`<${ORIGIN}/products/revit>; rel="canonical"`);
    // The suffix form shares the HTML page's caching, and never a Cache-Tag of its own.
    expect(res.headers.get('cache-control')).toContain('s-maxage=900');
    expect(res.headers.get('cache-tag')).toBeNull();
  });

  it('serves the home page copy at /index.md', async () => {
    const { res, rendered } = await viaGateway(htmlRenderer(), new Request(`${ORIGIN}/index.md`));
    expect(res.status).toBe(200);
    expect(rendered[0]!.url).toBe(`${ORIGIN}/`);
  });

  it('keeps the HTML page query in the cache key', async () => {
    const { rendered } = await viaGateway(
      htmlRenderer(),
      new Request(`${ORIGIN}/products.md?page=2&utm_source=x`),
    );
    expect(rendered[0]!.url).toBe(`${ORIGIN}/products?page=2&utm_source=x`);
    expect(rendered[0]!.cacheKey).toBe('/products?page=2');
  });

  it('serves the copy on the HTML URL when Accept prefers Markdown, privately and with no Vary', async () => {
    const { res, rendered } = await viaGateway(
      htmlRenderer(),
      new Request(`${ORIGIN}/products/revit`, {
        headers: { Accept: 'text/markdown, text/html;q=0.5' },
      }),
    );
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('private, max-age=0');
    expect(res.headers.get('content-location')).toBe('/products/revit.md');
    expect(res.headers.get('vary')).toBeNull();
    expect(rendered[0]!.cacheKey).toBe('/products/revit');
  });

  it('serves HTML to a browser Accept header', async () => {
    const { res } = await viaGateway(
      htmlRenderer(),
      new Request(`${ORIGIN}/products/revit`, {
        headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      }),
    );
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('link')).toContain(
      '</products/revit.md>; rel="alternate"; type="text/markdown"',
    );
  });

  it('gives a page with no copy no .md route', async () => {
    const { res, rendered } = await viaGateway(
      htmlRenderer('nope', 404),
      new Request(`${ORIGIN}/admin.md`),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).not.toContain('text/markdown');
    expect(rendered[0]!.url).toBe(`${ORIGIN}/admin.md`);
  });

  it('answers a missing page with a plain-text 404', async () => {
    const { res } = await viaGateway(
      htmlRenderer('<main>Not found</main>', 404),
      new Request(`${ORIGIN}/products/nope.md`),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Not found.\n');
  });

  it('points a redirect at the target page copy', async () => {
    const { res } = await viaGateway(
      htmlRenderer('', 301, { location: `${ORIGIN}/products/revit-2027` }),
      new Request(`${ORIGIN}/products/revit.md`),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/products/revit-2027.md');
  });

  it('marks the copy of a noindex page noindex', async () => {
    const html = PAGE.replace('</head>', '<meta name="robots" content="noindex"></head>');
    const { res } = await viaGateway(
      htmlRenderer(html),
      new Request(`${ORIGIN}/products/revit.md`),
    );
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('answers HEAD with headers only', async () => {
    const { res } = await viaGateway(
      htmlRenderer(),
      new Request(`${ORIGIN}/products/revit.md`, { method: 'HEAD' }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });
});

/** Run a request through the gateway against a `Renderer` that answers `respond(request)`. */
async function viaRenderer(
  respond: (request: Request) => Response,
  request: Request,
): Promise<{ res: Response; asked: Request[] }> {
  const asked: Request[] = [];
  const ctx = {
    ...fakeExecutionContext(),
    exports: {
      Renderer: {
        fetch: async (req: Request) => {
          asked.push(req);
          return respond(req);
        },
      },
    },
  } as unknown as ExecutionContext;
  return { res: await cacheGateway.fetch(request, env, ctx), asked };
}

describe('Markdown copies of a response that is not a page (AECI-2669)', () => {
  const RETIRED = '/products/autodesk-construction-cloud';

  // `Renderer` is stubbed as the runtime behaves: a `follow` request never surfaces the
  // 3xx. Every hop reuses the one `cf.cacheKey`, so a cached 301 answers every hop, and
  // the loopback throws "Too many redirects".
  function redirecting(status: number, location: string): (request: Request) => Response {
    return (request) => {
      if (request.redirect !== 'manual') throw new TypeError('Too many redirects.');
      return new Response(null, {
        status,
        headers: { Location: location, 'Cache-Control': 'public, max-age=0, s-maxage=900' },
      });
    };
  }

  it.each([301, 302, 303, 307, 308])(
    'answers a %i with the target copy address',
    async (status) => {
      const { res } = await viaRenderer(
        redirecting(status, '/products/autodesk-forma'),
        new Request(`${ORIGIN}${RETIRED}.md`),
      );
      expect(res.status).toBe(status);
      expect(res.headers.get('location')).toBe('/products/autodesk-forma.md');
      expect(res.headers.get('vary')).toBeNull();
    },
  );

  it('keeps the target query, and leaves a target with no copy alone', async () => {
    const taxonomy = await viaRenderer(
      redirecting(301, '/categories/bim?page=2'),
      new Request(`${ORIGIN}/categories/old-bim.md?page=2`),
    );
    expect(taxonomy.res.headers.get('location')).toBe('/categories/bim.md?page=2');
    const search = await viaRenderer(
      redirecting(301, '/search?q=x'),
      new Request(`${ORIGIN}${RETIRED}.md`),
    );
    expect(search.res.headers.get('location')).toBe('/search?q=x');
  });

  it('sends the Accept form to the target page itself, privately', async () => {
    const { res } = await viaRenderer(
      redirecting(301, '/products/autodesk-forma'),
      new Request(`${ORIGIN}${RETIRED}`, { headers: { Accept: 'text/markdown' } }),
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/products/autodesk-forma');
    expect(res.headers.get('cache-control')).toBe('private, max-age=0');
    expect(res.headers.get('vary')).toBeNull();
  });

  it('asks for the whole page, never a revalidation or a range', async () => {
    const { asked } = await viaRenderer(
      () => new Response(PAGE, { headers: { 'content-type': 'text/html' } }),
      new Request(`${ORIGIN}/products/revit`, {
        headers: {
          Accept: 'text/markdown',
          'If-None-Match': '"abc"',
          'If-Modified-Since': 'Wed, 23 Dec 2026 00:00:00 GMT',
          Range: 'bytes=0-10',
        },
      }),
    );
    for (const name of ['if-none-match', 'if-modified-since', 'range']) {
      expect(asked[0]!.headers.get(name)).toBeNull();
    }
  });

  const brokenBody = () =>
    new ReadableStream({
      start(controller) {
        controller.error(new Error('render aborted'));
      },
    });
  const html = { 'content-type': 'text/html' };

  it.each<[string, () => Response, number]>([
    ['a redirect with no Location', () => new Response(null, { status: 301 }), 500],
    [
      'a redirect with a malformed Location',
      () => new Response(null, { status: 301, headers: { Location: 'http://[' } }),
      500,
    ],
    ['a 304', () => new Response(null, { status: 304 }), 500],
    ['a 204', () => new Response(null, { status: 204 }), 500],
    ['a 200 that is not HTML', () => Response.json({ a: 1 }), 500],
    ['a 200 with no content type', () => new Response(null), 500],
    ['a body that fails mid-read', () => new Response(brokenBody(), { headers: html }), 500],
    ['a 410', () => new Response('gone', { status: 410, headers: html }), 410],
    ['a 503', () => new Response('down', { status: 503, headers: html }), 503],
  ])('answers %s with a plain-text error on both forms', async (_name, respond, status) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const request of [
      new Request(`${ORIGIN}/products/revit.md`),
      new Request(`${ORIGIN}/products/revit`, { headers: { Accept: 'text/markdown' } }),
      new Request(`${ORIGIN}/products/revit.md`, { method: 'HEAD' }),
    ]) {
      const { res } = await viaRenderer(respond, request);
      expect(res.status).toBe(status);
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('vary')).toBeNull();
      if (status >= 500) expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    errorLog.mockRestore();
  });

  it('releases the body of a response it does not read', async () => {
    const cancel = vi.fn();
    const { res } = await viaRenderer(
      () => new Response(new ReadableStream({ cancel }), { status: 503, headers: html }),
      new Request(`${ORIGIN}/products/revit.md`),
    );
    expect(res.status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('GET /llms.txt (AECI-785)', () => {
  it('serves the static index with absolute Markdown links', async () => {
    const app = createApp({ ssrRenderer: htmlRenderer() });
    const res = await app.fetch(new Request(`${ORIGIN}/llms.txt`), env, fakeExecutionContext());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const body = await res.text();
    expect(body.startsWith('# AEC Integrations\n')).toBe(true);
    expect(body).toContain(`(${ORIGIN}/methodology.md)`);
    expect(body).toContain(`(${ORIGIN}/products.md)`);
    expect(body).not.toContain('{{origin}}');
  });

  it('claims no vendor verification', async () => {
    const app = createApp({ ssrRenderer: htmlRenderer() });
    const body = await (
      await app.fetch(new Request(`${ORIGIN}/llms.txt`), env, fakeExecutionContext())
    ).text();
    expect(body.toLowerCase()).not.toMatch(/verif/);
  });
});
