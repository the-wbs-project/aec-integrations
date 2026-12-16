import { describe, expect, it } from 'vitest';

import { createCatalogTools } from './index';
import { DENIED_COLUMNS, DENIED_TABLES, findDeniedKeys } from '../lib/columns';
import { makeApiStub } from '../test/api-stub';
import {
  addCategory,
  addEvidencedPair,
  addIntegration,
  IDS,
  seedCatalog,
} from '../test/catalog-fixture';
import type { ShimHandle } from '../test/d1';

/**
 * The privacy assertion, and the reason the tools live behind a registry.
 *
 * This suite is DATA-DRIVEN twice over: it iterates every tool
 * `createCatalogTools()` returns, and it checks their output against every name
 * in `DENIED_COLUMNS`. Adding a tool to the registry puts it under this test for
 * free; a tool that is not in the registry is not mounted on either agent
 * either, so there is no way to ship one this suite has not seen.
 *
 * AECI-779 is why the check is on OUTPUT and not on the SQL: `attestations.note`
 * was suppressed in one mapper and not the other, and the leak was only visible
 * in the payload.
 */

/**
 * A FAITHFUL stub of the API Worker's public payload.
 *
 * Not a leaky one, deliberately. The three entity tools do not re-filter their
 * upstream — the whole design is that `GET /api/products/:slug` and friends
 * already apply the shipped allowlists and mappers, so a second copy of that
 * rule here would be the AECI-779 shape all over again (one rule, two places,
 * one of them wrong). What this suite proves about those tools is that the
 * WRAPPER adds no denied key; what proves the payload itself is clean is
 * `apps/api`'s own test suite over those handlers.
 *
 * `note` is present on purpose: the public pair payload carries that KEY (its
 * value is always null, AECI-1139), so the key must NOT be on the denylist.
 */
function publicApiStub() {
  return makeApiStub(() => ({
    status: 200,
    body: {
      id: IDS.zoho,
      slug: 'zoho',
      name: 'Zoho',
      company_name: 'Acme Software',
      // The KEY is on the real public pair payload (its value is always null
      // there, AECI-1139), so denying the key `note` outright would be wrong.
      note: null,
      maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
      // The product payload's integration rows and "Similar products" cards,
      // which list_integrations and similar_products read (AECI-2488/2489).
      integrations_as_source: [
        {
          id: '10000000-0000-4000-8000-000000000001',
          name: 'Zoho to eSUB',
          mechanism_kind: 'api',
          mechanism_name: null,
          direction: 'source_to_target',
          source: { id: IDS.zoho, slug: 'zoho', name: 'Zoho', logo_url: null },
          target: { id: IDS.esub, slug: 'esub', name: 'eSUB', logo_url: null },
          via: null,
          context_direction: 'outbound',
          powered_by_product: null,
          data_object_slugs: ['rfis'],
          data_objects: [{ slug: 'rfis', name: 'RFIs' }],
          partner_categories: [],
          partner_vendor_name: 'Hidden Co',
          partner_vendor_slug: 'hidden-co',
          agreement: 'unverified',
          under_review: [],
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      integrations_as_target: [],
      related_products: [
        {
          id: IDS.isqft,
          slug: 'isqft',
          name: 'iSqFt',
          logo_url: null,
          product_role: 'application',
          connector_kind: null,
          vendor: { id: IDS.vendorAcme, slug: 'acme', name: 'Acme Software' },
          integration_count: 1,
          review_count: 0,
          rating_overall_avg: null,
          rating_onboarding_avg: null,
        },
      ],
    },
  }));
}

async function invokeEveryTool(
  t: ShimHandle,
  stub: ReturnType<typeof makeApiStub>,
): Promise<{ name: string; output: unknown }[]> {
  addCategory(t, 'c-crm', 'crm', 'CRM', [IDS.zoho]);
  const tools = createCatalogTools({
    DB: t.db,
    API: stub.fetcher as unknown as Fetcher,
  });

  const args: Record<string, unknown> = {
    find_products: {},
    count_integrations: { productSlug: 'zoho' },
    get_product: { slug: 'zoho' },
    get_vendor: { slug: 'acme' },
    get_pair: { slug: 'zoho', otherSlug: 'esub' },
    // `trade` makes the D1 half of list_integrations run too.
    list_integrations: { productSlug: 'zoho', trade: 'roofing' },
    resolve_terms: { term: 'roofing' },
    similar_products: { slug: 'zoho' },
    // Zoho (in `crm`) integrates with eSUB and iSqFt; iSqFt is in `estimating`.
    integrations_between_categories: { category: 'crm', partnerCategory: 'estimating' },
    // `esub` is a real promoted slug, so the partner check in D1 runs too (AECI-2561).
    integrations_with_partners: { productSlugs: ['zoho', 'isqft'], partnerSlugs: ['esub'] },
  };

  const out: { name: string; output: unknown }[] = [];
  for (const tool of tools) {
    const data = args[tool.name];
    expect(data, `no fixture arguments for tool "${tool.name}"`).toBeDefined();
    const envelope = await (tool.run as (ctx: { data: unknown }) => Promise<{ output?: unknown }>)({
      data,
    });
    out.push({ name: tool.name, output: envelope.output });
  }
  return out;
}

describe('catalog tool registry', () => {
  it('registers exactly the ten Phase A tools, with unique names', () => {
    // Guards: a duplicate name throws at tool-set assembly inside Flue, which is
    // a runtime failure in the agent rather than a build one.
    const stub = publicApiStub();
    const names = createCatalogTools({
      DB: {} as D1Database,
      API: stub.fetcher as unknown as Fetcher,
    }).map((t) => t.name);
    expect(names).toEqual([
      'find_products',
      'count_integrations',
      'get_product',
      'get_vendor',
      'get_pair',
      'list_integrations',
      'resolve_terms',
      'similar_products',
      'integrations_between_categories',
      'integrations_with_partners',
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('does not register search_catalog (AECI-2487)', () => {
    // Guards: plan question 7. The corpus search_catalog reads copies
    // vendor-written text verbatim, and Phase A leaves vendor text out of every
    // lookup. Registering it again needs the corpus to change first.
    const stub = publicApiStub();
    const names = createCatalogTools({
      DB: {} as D1Database,
      API: stub.fetcher as unknown as Fetcher,
    }).map((t) => t.name);
    expect(names).not.toContain('search_catalog');
  });

  it('every tool has a description the model can act on', () => {
    // Guards: the description is the model's ONLY documentation for a tool.
    const stub = publicApiStub();
    for (const tool of createCatalogTools({
      DB: {} as D1Database,
      API: stub.fetcher as unknown as Fetcher,
    })) {
      expect(tool.description.length).toBeGreaterThan(60);
    }
  });

  it('NO tool emits any denied column name', async () => {
    // Guards: the point of the spike. Every row in D1 is public; the risk is an
    // INTERNAL COLUMN on a public table. The two D1 tools build their own output
    // here, so this catches a widened SELECT directly; the three entity tools are
    // checked for a wrapper that adds a key of its own.
    const t = await seedCatalog();
    addIntegration(t, 'i1', IDS.zoho, IDS.esub, 'api');
    addEvidencedPair(t, 'e1', IDS.zoho, IDS.isqft);
    const stub = publicApiStub();

    for (const { name, output } of await invokeEveryTool(t, stub)) {
      expect(findDeniedKeys(output), `tool "${name}" leaked a denied column`).toEqual([]);
    }
    t.dispose();
  });

  it.each(DENIED_COLUMNS)('no tool output contains the denied column "%s"', async (column) => {
    // Guards: the same assertion pivoted per column, so a failure names the
    // column rather than the tool. Adding a name to DENIED_COLUMNS extends the
    // suite without touching it.
    const t = await seedCatalog();
    addIntegration(t, 'i1', IDS.zoho, IDS.esub, 'api');
    const stub = publicApiStub();

    for (const { name, output } of await invokeEveryTool(t, stub)) {
      const leaked = findDeniedKeys(output).filter((path) => path.endsWith(`.${column}`));
      expect(leaked, `tool "${name}" leaked "${column}"`).toEqual([]);
    }
    t.dispose();
  });

  it.each(DENIED_TABLES)('no tool names the denied table "%s" in its SQL', async (table) => {
    // Guards: the whole-table ban. Checked against the SOURCE because a denied
    // table only shows up in output once someone selects from it, and by then it
    // has already shipped.
    const { readdirSync } = await import('node:fs');
    const { readSourceWithoutComments } = await import('../test/source-scan');
    const dir = new URL('.', import.meta.url);
    const sources = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .map((f) => readSourceWithoutComments(new URL(f, dir)))
      .join('\n');
    expect(sources).not.toMatch(new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+${table}\\b`, 'i'));
  });
});
