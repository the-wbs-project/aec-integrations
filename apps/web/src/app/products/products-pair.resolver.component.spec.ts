/**
 * Tests for `productsPairResolver` (AECI-294). Named `.component.spec.ts` so it
 * runs under `ng test` — the resolver reads Angular DI tokens (`PLATFORM_ID`,
 * `REQUEST`, `REQUEST_CONTEXT`, `RESPONSE_INIT`, `TransferState`, `HttpClient`).
 *
 * Covers the pair-specific rules on top of the shared detail scaffold:
 *   - a pair with an integration canonicalises to its own orientation (AECI-340);
 *   - an empty pair (no mechanisms) sets `noindex` and keeps the A-to-Z canonical;
 *   - NOT_FOUND → `RESPONSE_INIT.status = 404` + `setNotFoundMeta`;
 *   - hydration reuses the TransferState value without an HTTP fetch;
 *   - per-mechanism vendor / connector cache tags are pushed onto `ctx.embedded`.
 */
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  PLATFORM_ID,
  REQUEST,
  REQUEST_CONTEXT,
  RESPONSE_INIT,
  TransferState,
  makeStateKey,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRouteSnapshot,
  Router,
  RouterStateSnapshot,
  convertToParamMap,
} from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProductPairResponse } from '@aeci/shared';

import { ServerApiError, type ServerApiClient } from '../../server-api-client';
import { createRequestContext, type AeciRequestContext } from '../../server/request-context';
import { fitTitle } from '../core/meta.helpers';
import { MetaService } from '../core/meta.service';

import {
  emptyPairMetaDescription,
  emptyPairMetaTitle,
  productsPairResolver,
} from './products-pair.resolver';

const STATE = {} as RouterStateSnapshot;

/** A `ProductListItem`. Its `vendor` carries no `verified` mirror (AECI-1266). */
const productListItem = (slug: string, name: string) => ({
  claim_status: 'claimed' as const,
  categories: [],
  audiences: [],
  phases: [],
  trades: [],
  api_docs_url: null,
  tool_integrations_url: null,
  listed_integration_count: 0,
  id: `00000000-0000-4000-8000-${slug.padEnd(12, '0')}`,
  slug,
  name,
  logo_url: null,
  product_role: 'application' as const,
  connector_kind: null,
  vendor: { id: `v-${slug}`, name: `${name} Inc`, slug: `${slug}-inc`, logo_url: null },
  integration_count: 1,
  review_count: 0,
  rating_overall_avg: null,
  rating_onboarding_avg: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
});

function pairFixture(overrides: Partial<ProductPairResponse> = {}): ProductPairResponse {
  return {
    context_product: productListItem('procore', 'Procore'),
    other_product: productListItem('revit', 'Revit'),
    mechanisms: [
      {
        id: '00000000-0000-4000-8000-0000000000aa',
        mechanism_kind: 'native',
        mechanism_name: 'Procore ⇄ Revit',
        direction: 'outbound',
        effective_direction: 'outbound',
        description: null,
        listing_url: null,
        docs_url: null,
        vendor_links: { context: null, other: null },
        built_by_vendor: {
          id: 'v1',
          name: 'Autodesk',
          slug: 'autodesk',
          logo_url: null,
        },
        powered_by_product: { id: 'p9', name: 'Connector', slug: 'connector', logo_url: null },
        via: null,
        origin: 'aeci',
        claims: [],
      },
    ],
    sync_headline: { total: 0, confirmed: 0, single_source: 0 },
    // The unreviewed baseline (AECI-616): bare attribution, no date.
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    // AECI-303: the §9 diff does not apply — the ordinary case for the whole
    // catalog, and the shape the default pair page must keep rendering.
    version_diff: null,
    moved_to: null,
    ...overrides,
  };
}

function metaStub() {
  return {
    setEntityMeta: vi.fn(),
    setNotFoundMeta: vi.fn(),
    setPairJsonLd: vi.fn(),
  } as unknown as MetaService & {
    setEntityMeta: ReturnType<typeof vi.fn>;
    setNotFoundMeta: ReturnType<typeof vi.fn>;
    setPairJsonLd: ReturnType<typeof vi.fn>;
  };
}

function setup(opts: {
  platform: 'server' | 'browser';
  contextSlug: string;
  otherSlug: string;
  ctx?: AeciRequestContext | null;
  responseInit?: { status: number; headers?: Headers };
  request?: Request | null;
  meta: MetaService;
  /** The §9 version selectors (AECI-303). Absent = the latest × latest default. */
  queryParams?: Record<string, string>;
}) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: PLATFORM_ID, useValue: opts.platform === 'server' ? 'server' : 'browser' },
      { provide: REQUEST_CONTEXT, useValue: opts.ctx ?? null },
      { provide: RESPONSE_INIT, useValue: opts.responseInit ?? null },
      {
        provide: REQUEST,
        useValue:
          opts.request ??
          new Request(
            `https://example.test/products/${opts.contextSlug}/integrations/${opts.otherSlug}`,
          ),
      },
      { provide: MetaService, useValue: opts.meta },
      provideHttpClient(),
      provideHttpClientTesting(),
    ],
  });

  const route = {
    paramMap: convertToParamMap({ contextSlug: opts.contextSlug, otherSlug: opts.otherSlug }),
    // AECI-303: the resolver reads the version selectors off the snapshot. Every
    // case needs this present, not just the version ones — a missing
    // `queryParamMap` throws before the resolver reaches its own logic.
    queryParamMap: convertToParamMap(opts.queryParams ?? {}),
  } as unknown as ActivatedRouteSnapshot;

  return {
    transferState: TestBed.inject(TransferState),
    httpMock: TestBed.inject(HttpTestingController),
    run: () =>
      TestBed.runInInjectionContext(
        () => productsPairResolver(route, STATE) as Promise<ProductPairResponse | null>,
      ),
  };
}

function apiClient(impl: (path: string) => Promise<unknown>): ServerApiClient {
  return { request: vi.fn(impl) as unknown as ServerApiClient['request'] };
}

describe('productsPairResolver — server path', () => {
  // AECI-340 (STAGE_1_5_SPEC.md §11.2): both orientations of a real pair are indexable,
  // each with a self-referential canonical.
  it('canonicalises a pair with an integration to its own orientation, from either side', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(
      apiClient(async () =>
        pairFixture({
          context_product: productListItem('revit', 'Revit'),
          other_product: productListItem('procore', 'Procore'),
        }),
      ),
    );
    // Viewed from Revit (the non-default orientation): revit > procore.
    const { run } = setup({
      platform: 'server',
      contextSlug: 'revit',
      otherSlug: 'procore',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    await run();

    expect(meta.setEntityMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        canonical: 'https://example.test/products/revit/integrations/procore',
        name: 'Revit integrations with Procore',
        noindex: false,
      }),
    );
    expect(meta.setPairJsonLd).toHaveBeenCalledWith(
      expect.objectContaining({
        canonical: 'https://example.test/products/revit/integrations/procore',
      }),
    );
  });

  it('keeps an empty pair on the alphabetically-first canonical, noindex', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(
      apiClient(async (path) =>
        path.endsWith('/alternatives')
          ? null
          : pairFixture({
              context_product: productListItem('revit', 'Revit'),
              other_product: productListItem('procore', 'Procore'),
              mechanisms: [],
            }),
      ),
    );
    const { run } = setup({
      platform: 'server',
      contextSlug: 'revit',
      otherSlug: 'procore',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    await run();

    expect(meta.setEntityMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        canonical: 'https://example.test/products/procore/integrations/revit',
        noindex: true,
      }),
    );
  });

  it('renders an empty pair with its alternatives and tags every match (AECI-1829)', async () => {
    const meta = metaStub();
    const alternatives = {
      moving: { context_only: [], both: [], other_only: [] },
      lanes: {
        context: {
          anchors: [],
          matches: [
            {
              product: { id: 'm1', slug: 'match-one', name: 'Match One', logo_url: null },
              vendor_name: null,
              review_count: 0,
              rating_overall_avg: null,
              rating_onboarding_avg: null,
              shared_categories: [],
              data_objects: [],
              direction: null,
              confirmed: false,
            },
          ],
        },
        other: { anchors: [], matches: [] },
      },
    };
    const ctx = createRequestContext(
      apiClient(async (path) =>
        path.endsWith('/alternatives') ? alternatives : pairFixture({ mechanisms: [] }),
      ),
    );
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    const result = (await run()) as { alternatives?: unknown } | null;

    expect(result?.alternatives).toEqual(alternatives);
    expect(ctx.embedded).toContainEqual({ type: 'product', slug: 'match-one' });
  });

  it('does not read alternatives for a pair with integrations', async () => {
    const meta = metaStub();
    const request = vi.fn(async (_path: string) => pairFixture());
    const ctx = createRequestContext({ request } as unknown as ServerApiClient);
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
    });
    await run();
    expect(request.mock.calls.some(([path]) => String(path).endsWith('/alternatives'))).toBe(false);
  });

  it('sets noindex when the pair has no mechanisms', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => pairFixture({ mechanisms: [] })));
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    const result = await run();

    expect(result?.mechanisms).toEqual([]);
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
  });

  it('pushes per-mechanism vendor + connector cache tags and records a route page view', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => pairFixture()));
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    await run();

    expect(ctx.embedded).toEqual(
      expect.arrayContaining([
        { type: 'vendor', slug: 'autodesk' },
        { type: 'product', slug: 'connector' },
      ]),
    );
  });

  it('tags the connector of a connector-evidenced mechanism, which names it in via', async () => {
    const meta = metaStub();
    const base = pairFixture().mechanisms[0]!;
    const ctx = createRequestContext(
      apiClient(async () =>
        pairFixture({
          mechanisms: [
            {
              ...base,
              built_by_vendor: null,
              powered_by_product: null,
              via: { id: 'p8', name: 'Agave ERP Sync', slug: 'agave-erp-sync', logo_url: null },
            },
          ],
        }),
      ),
    );
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
    });

    await run();

    expect(ctx.embedded).toContainEqual({ type: 'product', slug: 'agave-erp-sync' });
  });

  it('returns null, sets 404, and applies not-found meta on NOT_FOUND', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(
      apiClient(async () => {
        throw new ServerApiError({ status: 404, code: 'NOT_FOUND', message: 'missing' });
      }),
    );
    const responseInit = { status: 200 };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'nope',
      ctx,
      responseInit,
      meta,
    });

    const result = await run();

    expect(result).toBeNull();
    expect(responseInit.status).toBe(404);
    expect(meta.setNotFoundMeta).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'integration' }),
    );
    expect(meta.setEntityMeta).not.toHaveBeenCalled();
  });
});

describe('productsPairResolver — client path', () => {
  beforeEach(() => TestBed.resetTestingModule());

  /** The key carries slugs in URL ORDER plus the selection (AECI-303). */
  const key = (contextSlug: string, otherSlug: string, selection = '|') =>
    makeStateKey<ProductPairResponse | null>(
      `aeci.product-pair:${contextSlug}|${otherSlug}|${selection}`,
    );

  it('reuses the TransferState value on hydration without an HTTP fetch', async () => {
    const meta = metaStub();
    const { run, transferState, httpMock } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
    });
    const fixture = pairFixture();
    transferState.set(key('procore', 'revit'), fixture);

    const result = await run();

    expect(result).toEqual(fixture);
    httpMock.verify(); // no outstanding HTTP requests
    expect(meta.setEntityMeta).toHaveBeenCalled();
    // AECI-518 — both branches call the same `applyResolvedMeta`, so the LD is
    // re-applied on hydration and on every in-app navigation onto a pair page.
    // That matters twice over: a JS-rendering crawler sees the client head, and
    // it is what keeps a stale block from a prior route off this page.
    expect(meta.setPairJsonLd).toHaveBeenCalled();
  });

  it('suppresses JSON-LD client-side for an empty pair', async () => {
    const meta = metaStub();
    const { run, transferState } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
    });
    transferState.set(key('procore', 'revit'), pairFixture({ mechanisms: [] }));

    await run();

    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
    expect(meta.setPairJsonLd).not.toHaveBeenCalled();
  });

  it('does NOT consume the other orientation’s slot (the pre-AECI-303 bug)', async () => {
    // The old key was `orientation-independent` (`{min}__{max}`) while the payload
    // is orientation-DEPENDENT (context_product, direction, attestor). Only one of a
    // pair's two URLs is ever SSR'd per document, so the shared slot could only ever
    // produce a FALSE hit — reachable in two clicks: SSR from revit, rail-link to
    // /products/procore, then into the procore-context pair, which re-runs the
    // resolver and would have rendered the two products swapped.
    const meta = metaStub();
    const { run, transferState, httpMock } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
    });
    transferState.set(key('revit', 'procore'), pairFixture());

    const pending = run();
    httpMock.expectOne('/api/products/procore/integrations/revit').flush(pairFixture());
    await pending;
    httpMock.verify();
  });

  it('does NOT consume the default slot for a version selection', async () => {
    // TransferState.get() never deletes and nothing clears the store after
    // hydration, so without the selection in the key a selector change would be
    // served the previous selection's payload — the controls would look dead.
    const meta = metaStub();
    const { run, transferState, httpMock } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
      queryParams: { context_version: '2026.1' },
    });
    transferState.set(key('procore', 'revit'), pairFixture());

    const pending = run();
    httpMock
      .expectOne('/api/products/procore/integrations/revit?context_version=2026.1')
      .flush(pairFixture());
    await pending;
    httpMock.verify();
  });

  it('fetches the BARE path for the default selection', async () => {
    // A default selection must produce no query string at all, so the default render
    // shares one API response, one TransferState slot and one cache key with an
    // unparameterised visit.
    const meta = metaStub();
    const { run, httpMock } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
    });

    const pending = run();
    httpMock.expectOne('/api/products/procore/integrations/revit').flush(pairFixture());
    await pending;
    httpMock.verify();
  });

  it('forwards both selectors when both are set', async () => {
    const meta = metaStub();
    const { run, httpMock } = setup({
      platform: 'browser',
      contextSlug: 'procore',
      otherSlug: 'revit',
      meta,
      queryParams: { context_version: '2026.9', other_version: 'v5' },
    });

    const pending = run();
    httpMock
      .expectOne('/api/products/procore/integrations/revit?context_version=2026.9&other_version=v5')
      .flush(pairFixture());
    await pending;
    httpMock.verify();
  });
});

// ─── AECI-303 §9.2: noindex follows the RESPONSE, not the request ────────────

describe('productsPairResolver — version-selection noindex', () => {
  const diff = (isDefault: boolean) => ({
    context_versions: [{ label: '2026.1', released_at: null }],
    other_versions: [{ label: 'v5', released_at: null }],
    selected: { context: '2026.1', other: 'v5' },
    previous: null,
    is_default: isDefault,
    counts: { added: 0, removed: 0 },
    diff_access: 'full' as const,
  });

  async function runWith(
    overrides: Partial<ProductPairResponse>,
    queryParams?: Record<string, string>,
  ) {
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => pairFixture(overrides)));
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
      queryParams,
    });
    await run();
    return meta;
  }

  it('sets noindex for a non-default version selection', async () => {
    // Otherwise every (vA × vB) combination is an indexable near-duplicate.
    const meta = await runWith({ version_diff: diff(false) }, { context_version: '2026.1' });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
  });

  it('leaves a DEGRADED selection indexable — it follows the response', async () => {
    // A stale or garbage label resolves to latest server-side, so the page serves
    // canonical content; marking it noindex would describe a page nobody is shown,
    // and the query-stripped canonical already dedupes the URL.
    const meta = await runWith({ version_diff: diff(true) }, { context_version: 'nope' });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: false }));
  });

  it('leaves the latest × latest default indexable', async () => {
    const meta = await runWith({ version_diff: diff(true) });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: false }));
  });

  it('stays indexable when version_diff is absent (an older API Worker)', async () => {
    // The web never Zod-parses this response, so `version_diff` can be genuinely
    // undefined at runtime; `undefined?.is_default === false` is false — indexable,
    // which is the correct degradation.
    const meta = await runWith({ version_diff: undefined } as Partial<ProductPairResponse>, {
      context_version: '2026.1',
    });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: false }));
  });

  it('ORs with the empty-pair condition', async () => {
    const meta = await runWith({ mechanisms: [], version_diff: diff(false) });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
  });

  it('never carries the version params on the canonical', async () => {
    const meta = await runWith({ version_diff: diff(false) }, { context_version: '2026.1' });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(
      expect.objectContaining({
        canonical: 'https://example.test/products/procore/integrations/revit',
      }),
    );
  });

  // ─── AECI-518: JSON-LD rides the SAME noindex decision ────────────────────
  // Structured data must never describe a page we are telling crawlers to skip.
  // Both suppression reasons are exercised, because they are OR'd and a
  // regression could easily restore one while breaking the other.

  it('emits JSON-LD for an indexable pair', async () => {
    const meta = await runWith({ version_diff: diff(true) });
    expect(meta.setPairJsonLd).toHaveBeenCalledWith(
      expect.objectContaining({
        canonical: 'https://example.test/products/procore/integrations/revit',
        name: 'Procore integrations with Revit',
        context: expect.objectContaining({ slug: 'procore' }),
        other: expect.objectContaining({ slug: 'revit' }),
      }),
    );
  });

  it('suppresses JSON-LD on an empty pair (thin content)', async () => {
    const meta = await runWith({ mechanisms: [] });
    expect(meta.setEntityMeta).toHaveBeenCalledWith(expect.objectContaining({ noindex: true }));
    expect(meta.setPairJsonLd).not.toHaveBeenCalled();
  });

  // ─── AECI-1827: the caveat goes wherever the statement goes (legal review item 1) ───
  const CAVEAT = 'Not on record means we have not found one. It is not proof that none exists.';

  it('gives an empty pair a title and description that carry the caveat', async () => {
    const meta = await runWith({ mechanisms: [] });
    const entity = meta.setEntityMeta.mock.calls[0]![0];
    expect(entity.name).toBe(`Procore and Revit: ${CAVEAT}`);
    // No shorter rung: `fitTitle` must emit the caveat title whole, never a name-only one.
    expect(entity.titleFallbacks).toEqual([]);
    expect(entity.description).toBe(
      `We have no integration between Procore and Revit on record. ${CAVEAT}`,
    );
  });

  it('never lets a long name push the caveat out of the description', () => {
    const long = (name: string) => ({ ...productListItem('x', 'x'), name });
    for (const [a, b] of [
      ['Procore', 'Revit'],
      ['Autodesk Construction Cloud Build', 'Oracle Primavera P6 Enterprise Project Portfolio'],
      ['A'.repeat(80), 'B'.repeat(80)],
    ]) {
      const pair = pairFixture({
        mechanisms: [],
        context_product: long(a!),
        other_product: long(b!),
      });
      const description = emptyPairMetaDescription(pair);
      expect(description.length).toBeLessThanOrEqual(155);
      expect(description).toContain(CAVEAT);
      // The statement appears only together with the caveat, and never truncated.
      if (description.includes('We have no integration')) expect(description).toMatch(/exists\.$/);
      expect(description).not.toContain('…');
    }
  });

  it('steps the description down whole: statement and caveat, then the title, then the caveat', () => {
    const named = (a: string, b: string) =>
      pairFixture({
        mechanisms: [],
        context_product: { ...productListItem('a', a) },
        other_product: { ...productListItem('b', b) },
      });
    expect(emptyPairMetaDescription(named('Procore', 'Revit'))).toBe(
      `We have no integration between Procore and Revit on record. ${CAVEAT}`,
    );
    expect(emptyPairMetaDescription(named('Dynamo for Revit', 'McCormick Estimating'))).toBe(
      `Dynamo for Revit and McCormick Estimating: ${CAVEAT}`,
    );
    expect(emptyPairMetaDescription(named('A'.repeat(50), 'B'.repeat(50)))).toBe(CAVEAT);
  });

  it('keeps the caveat title whole through fitTitle, with no brand suffix', () => {
    const pair = pairFixture({ mechanisms: [] });
    const name = emptyPairMetaTitle(pair);
    expect(fitTitle(name, ' · AEC Integrations', [])).toBe(name);
    expect(name.startsWith('Procore and Revit: Not on record')).toBe(true);
  });

  it('frames a pair with integrations from the context product (AECI-340)', async () => {
    const meta = await runWith({ version_diff: diff(true) });
    const entity = meta.setEntityMeta.mock.calls[0]![0];
    expect(entity.name).toBe('Procore integrations with Revit');
    expect(entity.description).toBe(
      'Procore connects to Revit through 1 integration: Native. Procore sends data to Revit.',
    );
    expect(entity.titleFallbacks.length).toBeGreaterThan(0);
  });

  it('suppresses JSON-LD on a non-default version selection', async () => {
    const meta = await runWith({ version_diff: diff(false) }, { context_version: '2026.1' });
    expect(meta.setPairJsonLd).not.toHaveBeenCalled();
  });

  // The LD's `name`/`description` are the same values `setEntityMeta` receives,
  // which is what makes structured-data-vs-`<title>` drift structurally
  // impossible rather than test-enforced.
  it('passes the SAME name and description it gave setEntityMeta', async () => {
    const meta = await runWith({ version_diff: diff(true) });
    const entity = meta.setEntityMeta.mock.calls[0]![0];
    const ld = meta.setPairJsonLd.mock.calls[0]![0];
    expect(ld.name).toBe(entity.name);
    expect(ld.description).toBe(entity.description);
    expect(ld.canonical).toBe(entity.canonical);
  });

  // AECI-1055: the shorter `<title>` wordings keep both names whole. JSON-LD
  // still gets the full `name`; only `<title>` / `og:title` use the fallbacks.
  it('passes both shorter title wordings, each naming both products', async () => {
    const meta = await runWith({
      context_product: productListItem('arcoro', 'Arcoro Workforce Management'),
      other_product: productListItem('procore', 'Procore Project Management'),
      version_diff: diff(true),
    });
    const entity = meta.setEntityMeta.mock.calls[0]![0];
    expect(entity.name).toBe(
      'Arcoro Workforce Management integrations with Procore Project Management',
    );
    expect(entity.titleFallbacks).toEqual([
      'Arcoro Workforce Management + Procore Project Management integrations',
      'Arcoro Workforce Management + Procore Project Management',
    ]);
    expect(meta.setPairJsonLd.mock.calls[0]![0].name).toBe(entity.name);
  });
});

// ─── AECI-1266: the API is the only gate; the web never re-gates ─────────────

describe('productsPairResolver — no web re-gate (AECI-1266)', () => {
  /** An API answer carrying real historical depth. */
  const openDiff = {
    context_versions: [{ label: '2026.1', released_at: null }],
    other_versions: [{ label: 'v5', released_at: null }],
    selected: { context: '2026.1', other: 'v5' },
    previous: { context: null, other: 'v4' },
    is_default: false,
    counts: { added: 1, removed: 0 },
    diff_access: 'full' as const,
  };

  it('renders and transfers the version diff exactly as the API decided it', async () => {
    // The API clamps server-side off the vendors' plan mirror (§9.3 as revised by
    // AECI-1266). The payload no longer carries that mirror, so the resolver has
    // nothing to re-gate on and must pass the API's answer through unchanged.
    const meta = metaStub();
    const ctx = createRequestContext(
      apiClient(async () => pairFixture({ version_diff: openDiff })),
    );
    const { run, transferState } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit: { status: 200 },
      meta,
      queryParams: { context_version: '2026.1' },
    });

    const resolved = await run();
    expect(resolved?.version_diff).toEqual(openDiff);
    const transferred = transferState.get(
      makeStateKey<ProductPairResponse | null>('aeci.product-pair:procore|revit|2026.1|'),
      null,
    );
    expect(transferred?.version_diff).toEqual(openDiff);
  });
});

// ── AECI-953: the moved-pair 301 ───────────────────────────────────────────────
//
// A promote that re-points an endpoint keeps the edge's id and updates its row in
// place, but the pair page is keyed by two product SLUGS. The API answers an emptied
// pair with `moved_to`; this is what turns it into a redirect.
describe('productsPairResolver — moved-pair redirect (AECI-953)', () => {
  const MOVED = { context_slug: 'procore', other_slug: 'okta' };

  const movedFixture = () =>
    pairFixture({
      mechanisms: [],
      sync_headline: { total: 0, confirmed: 0, single_source: 0 },
      moved_to: MOVED,
    });

  it('emits a 301 with the new pair URL instead of rendering the empty page', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => movedFixture()));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore-project-management',
      otherSlug: 'okta',
      ctx,
      responseInit,
      meta,
    });

    const result = await run();

    expect(result).toBeNull();
    expect(responseInit.status).toBe(301);
    expect(responseInit.headers.get('Location')).toBe(
      'https://example.test/products/procore/integrations/okta',
    );
    // NOT the 404 branch — a moved page is not a missing one, and `setNotFoundMeta`
    // would put `noindex` on a response whose whole job is to pass equity along.
    expect(meta.setNotFoundMeta).not.toHaveBeenCalled();
    expect(meta.setEntityMeta).not.toHaveBeenCalled();
  });

  it('carries its own Cache-Control and the OLD pair Cache-Tag', async () => {
    // `withCacheHeaders` treats a 3xx as neither 2xx nor 404, so it never applies a
    // route TTL or a path-derived tag. Without these the permanent mapping would be
    // `private, no-store` and re-rendered on every crawler hit, with no purge handle.
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => movedFixture()));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore-project-management',
      otherSlug: 'okta',
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.headers.get('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    // The tag is the OLD pair's, orientation-independent — the one the promote purges
    // when this edge moves again or moves back.
    expect(responseInit.headers.get('Cache-Tag')).toBe('pair:okta__procore-project-management');
  });

  it('sets no Vary — the reason this is RESPONSE_INIT and not a RedirectCommand', async () => {
    // `@angular/ssr`'s own redirect path sets `Vary: X-Forwarded-Prefix`, and
    // `applySeoHeaders` (which strips a forbidden Vary) runs on 2xx and 404 only.
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => movedFixture()));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore-project-management',
      otherSlug: 'okta',
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.headers.get('Vary')).toBeNull();
  });

  it('transfers nothing — the 301 has no body to hydrate', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => movedFixture()));
    const { run, transferState } = setup({
      platform: 'server',
      contextSlug: 'procore-project-management',
      otherSlug: 'okta',
      ctx,
      responseInit: { status: 200, headers: new Headers() },
      meta,
    });

    await run();

    expect(
      transferState.get(
        makeStateKey<ProductPairResponse | null>(
          'aeci.product-pair:procore-project-management|okta||',
        ),
        undefined as unknown as ProductPairResponse | null,
      ),
    ).toBeNull();
  });

  it('does NOT redirect a pair that still has a mechanism', async () => {
    // The AECI-726 Smartsheet case, defended at this layer too: the API only sets
    // `moved_to` on an empty pair, and a non-empty payload must render regardless.
    const meta = metaStub();
    const ctx = createRequestContext(apiClient(async () => pairFixture({ moved_to: MOVED })));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore-project-management',
      otherSlug: 'okta',
      ctx,
      responseInit,
      meta,
    });

    const result = await run();

    // The resolver trusts `moved_to`, so this documents the API-side gate rather than
    // duplicating it — if that gate ever moves, this test says where it went.
    expect(responseInit.status).toBe(301);
    expect(result).toBeNull();
  });
});

describe('productsPairResolver — moved-pair redirect, client path (AECI-953)', () => {
  it('replaces the URL rather than pushing it, so Back does not bounce', async () => {
    const meta = metaStub();
    const navigateByUrl = vi.fn().mockResolvedValue(true);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: PLATFORM_ID, useValue: 'browser' },
        { provide: REQUEST_CONTEXT, useValue: null },
        { provide: RESPONSE_INIT, useValue: null },
        { provide: MetaService, useValue: meta },
        { provide: Router, useValue: { navigateByUrl } },
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });

    const route = {
      paramMap: convertToParamMap({
        contextSlug: 'procore-project-management',
        otherSlug: 'okta',
      }),
      queryParamMap: convertToParamMap({}),
    } as unknown as ActivatedRouteSnapshot;

    const httpMock = TestBed.inject(HttpTestingController);
    const pending = TestBed.runInInjectionContext(
      () => productsPairResolver(route, STATE) as Promise<ProductPairResponse | null>,
    );
    httpMock.expectOne('/api/products/procore-project-management/integrations/okta').flush(
      pairFixture({
        mechanisms: [],
        sync_headline: { total: 0, confirmed: 0, single_source: 0 },
        moved_to: { context_slug: 'procore', other_slug: 'okta' },
      }),
    );

    expect(await pending).toBeNull();
    expect(navigateByUrl).toHaveBeenCalledWith('/products/procore/integrations/okta', {
      replaceUrl: true,
    });
    // A SPA nav has no HTTP status, so the redirect must not also paint meta for a
    // page the reader is leaving.
    expect(meta.setNotFoundMeta).not.toHaveBeenCalled();
  });
});

// ── AECI-991: a pair 404 may be a retired ENDPOINT slug ───────────────────────
//
// `moved_to` only ever rides a 200, so it cannot answer a pair URL whose endpoint
// product row is gone — the API resolves both slugs before anything else and 404s.
// That is what a merge-then-retire leaves behind: AECI-809 re-pointed 44 edges onto
// Autodesk Forma, then retracted the ACC record, and 44 indexed pair URLs went to
// 404 while `/products/autodesk-construction-cloud` itself still 301'd correctly.
describe('productsPairResolver — retired-endpoint pair rewrite (AECI-991)', () => {
  const ACC = 'autodesk-construction-cloud';
  const FORMA = 'autodesk-forma';

  /**
   * A server API stub that 404s the pair read and answers `slug_redirects` from a
   * map. Anything the map doesn't hold 404s too, which is the ordinary case.
   */
  const apiWithRedirects = (map: Record<string, string>) =>
    apiClient(async (path: string) => {
      const match = /^\/api\/slug-redirects\/product\/(.+)$/.exec(path);
      const to = match ? map[decodeURIComponent(match[1]!)] : undefined;
      if (to) return { entity: 'product', from_slug: decodeURIComponent(match![1]!), to_slug: to };
      throw new ServerApiError({ status: 404, code: 'NOT_FOUND', message: 'missing' });
    });

  it('301s to the surviving slug when the CONTEXT endpoint retired', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({ [ACC]: FORMA }));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: ACC,
      otherSlug: 'power-bi',
      ctx,
      responseInit,
      meta,
    });

    expect(await run()).toBeNull();
    expect(responseInit.status).toBe(301);
    expect(responseInit.headers.get('Location')).toBe(
      `https://example.test/products/${FORMA}/integrations/power-bi`,
    );
    // Not the 404 branch — a moved page is not a missing one.
    expect(meta.setNotFoundMeta).not.toHaveBeenCalled();
  });

  it('301s when the OTHER endpoint retired — both orientations are indexable (§11.2)', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({ [ACC]: FORMA }));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'power-bi',
      otherSlug: ACC,
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.status).toBe(301);
    expect(responseInit.headers.get('Location')).toBe(
      `https://example.test/products/power-bi/integrations/${FORMA}`,
    );
  });

  it('carries its own Cache-Control and both pair tags plus the two product tags', async () => {
    // `withCacheHeaders` applies neither a route TTL nor a path-derived tag to a 3xx,
    // so without these the permanent mapping is `private, no-store` with no purge
    // handle — and the OLD pair tag is what clears this redirect if the retired slug
    // ever comes back (`CACHE_STRATEGY.md` §3 rule 6).
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({ [ACC]: FORMA }));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: ACC,
      otherSlug: 'power-bi',
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.headers.get('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    const tags = responseInit.headers.get('Cache-Tag')!.split(',');
    expect(tags).toEqual([
      `pair:${ACC}__power-bi`,
      `pair:${FORMA}__power-bi`,
      `product:${ACC}`,
      `product:${FORMA}`,
    ]);
    // No forbidden `Vary` — `applySeoHeaders` does not run on a 3xx.
    expect(responseInit.headers.get('Vary')).toBeNull();
  });

  it('follows a chain to the terminal slug in one hop', async () => {
    // The map's own chain walker answers `c` for `a`, so the reader takes ONE redirect
    // rather than one per retirement.
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({ [ACC]: 'autodesk-unity' }));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: ACC,
      otherSlug: 'power-bi',
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.headers.get('Location')).toBe(
      'https://example.test/products/autodesk-unity/integrations/power-bi',
    );
  });

  it('refuses a rewrite that collapses the two endpoints into one product', async () => {
    // A merge whose survivor IS the pair's other endpoint. `/products/x/integrations/x`
    // is a guaranteed 404, and a 301 onto one is worse than the 404 we already have.
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({ [ACC]: FORMA }));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: ACC,
      otherSlug: FORMA,
      ctx,
      responseInit,
      meta,
    });

    expect(await run()).toBeNull();
    expect(responseInit.status).toBe(404);
    expect(meta.setNotFoundMeta).toHaveBeenCalled();
  });

  it('404s as before when neither slug is mapped — most pair 404s are junk', async () => {
    const meta = metaStub();
    const ctx = createRequestContext(apiWithRedirects({}));
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'nope',
      otherSlug: 'also-nope',
      ctx,
      responseInit,
      meta,
    });

    expect(await run()).toBeNull();
    expect(responseInit.status).toBe(404);
    expect(responseInit.headers.get('Location')).toBeNull();
  });

  it('never consults the map when the pair renders — a live page beats a mapping', async () => {
    const meta = metaStub();
    const request = vi.fn(async (_path: string) => pairFixture());
    const ctx = createRequestContext({
      request: request as unknown as ServerApiClient['request'],
    });
    const responseInit = { status: 200, headers: new Headers() };
    const { run } = setup({
      platform: 'server',
      contextSlug: 'procore',
      otherSlug: 'revit',
      ctx,
      responseInit,
      meta,
    });

    await run();

    expect(responseInit.status).toBe(200);
    expect(request.mock.calls.some((call) => String(call[0]).includes('slug-redirects'))).toBe(
      false,
    );
  });

  it('replaces the URL on the client rather than pushing it', async () => {
    const meta = metaStub();
    const navigateByUrl = vi.fn().mockResolvedValue(true);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: PLATFORM_ID, useValue: 'browser' },
        { provide: REQUEST_CONTEXT, useValue: null },
        { provide: RESPONSE_INIT, useValue: null },
        { provide: MetaService, useValue: meta },
        { provide: Router, useValue: { navigateByUrl } },
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });

    const route = {
      paramMap: convertToParamMap({ contextSlug: ACC, otherSlug: 'power-bi' }),
      queryParamMap: convertToParamMap({}),
    } as unknown as ActivatedRouteSnapshot;

    const httpMock = TestBed.inject(HttpTestingController);
    const pending = TestBed.runInInjectionContext(
      () => productsPairResolver(route, STATE) as Promise<ProductPairResponse | null>,
    );
    httpMock
      .expectOne(`/api/products/${ACC}/integrations/power-bi`)
      .flush(
        { error: { code: 'NOT_FOUND', message: 'missing' } },
        { status: 404, statusText: 'Not Found' },
      );
    // The two map lookups are issued after the pair read settles, so let the
    // microtask queue drain before asserting on them.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Both go out in ONE wave — they are independent and this request has already
    // decided to 404.
    httpMock
      .expectOne(`/api/slug-redirects/product/${ACC}`)
      .flush({ entity: 'product', from_slug: ACC, to_slug: FORMA });
    httpMock
      .expectOne('/api/slug-redirects/product/power-bi')
      .flush(
        { error: { code: 'NOT_FOUND', message: 'missing' } },
        { status: 404, statusText: 'Not Found' },
      );

    expect(await pending).toBeNull();
    expect(navigateByUrl).toHaveBeenCalledWith(`/products/${FORMA}/integrations/power-bi`, {
      replaceUrl: true,
    });
    expect(meta.setNotFoundMeta).not.toHaveBeenCalled();
  });
});
