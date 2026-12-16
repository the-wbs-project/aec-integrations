/**
 * AECI-722 — `ConnectorDetail` logic + structural a11y.
 *
 * Four groups earn their keep beyond the happy path:
 *
 *  1. **The handover is present or absent, never stale.** A catalogue reclaimed
 *     to `review` must show NO handover block even though the `managed_by_vendor`
 *     audit row survives forever — the server suppresses it, and this asserts the
 *     screen does not reintroduce it from somewhere else.
 *  2. **A never-fetched action inventory reads as "Not fetched", not as zero.**
 *     §9a.3: a reader treating null as "none" would publish "this connector does
 *     nothing" about most of the catalogue.
 *  3. **The two pair lanes are two TABLES.** §13.3 requires one `<table>` per
 *     lane: a group-header row inside one `<tbody>` has no accessible name
 *     relationship to the rows beneath it, so the grouping would be visual only.
 *  4. **Sections fail independently.** Five fetches, five loading/failed pairs —
 *     a broken triage query must not blank the catalogue basics.
 *  5. **`derived` is not a flavour of `unknown` (AECI-906).** `unknown` means a
 *     page exists and nobody has read it; `derived` means no page exists and the
 *     pair was enumerated from a closed list. The label switch had no `derived`
 *     case and its default returned "Unclassified", so a derived row would have
 *     claimed triage was outstanding where there is none — and it would have done
 *     so with a green build, because nothing here is an exhaustive switch.
 */
import { provideZonelessChangeDetection, type Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminConnectorCatalogDetail,
  AdminConnectorCounts,
  AdminConnectorStubRow,
} from '@aeci/shared';

import { AdminConnectorsApi } from './admin-connectors-api';
import { ConnectorDetail } from './connector-detail';
import { MappingEditApi } from './mapping-edit-api';

const CATALOG = 'cat-mindcloud';
const PRODUCT = {
  id: '00000000-0000-4000-8000-000000000010',
  name: 'MindCloud',
  slug: 'mindcloud',
};
const VENDOR = { id: '00000000-0000-4000-8000-000000000020', name: 'MindCloud Inc.', slug: 'mc' };

const COUNTS: AdminConnectorCounts = {
  surfaces: 1,
  stubs_total: 3,
  stubs_removed: 0,
  stubs_undecided: 1,
  mappings_mapped: 2,
  mappings_ruled_out: 0,
  mappings_out_of_scope: 0,
  mappings_no_record: 0,
  mappings_ambiguous_parked: 0,
  mappings_publishable: 1,
  pairs_curated: 1,
  pairs_generated: 0,
  pairs_derived: 0,
  pairs_unknown: 0,
  evidenced_pairs: 0,
};

function makeCatalog(over: Partial<AdminConnectorCatalogDetail> = {}): AdminConnectorCatalogDetail {
  return {
    id: CATALOG,
    connector_product: PRODUCT,
    connector_authorship: 'platform',
    managed_by: 'review',
    notes: null,
    last_ingested_at: '2026-08-29T02:00:00.000Z',
    counts: COUNTS,
    updated_at: '2026-08-30T00:00:00.000Z',
    surfaces: [
      {
        id: 'surf-1',
        surface_role: 'apps',
        index_kind: 'sitemap',
        index_url: 'https://example.com/apps.xml',
        last_ingested_at: '2026-08-29T02:00:00.000Z',
        notes: null,
      },
    ],
    handover: null,
    advisories: [],
    actor_emails_available: true,
    ...over,
  };
}

function makeStub(over: Partial<AdminConnectorStubRow> = {}): AdminConnectorStubRow {
  return {
    id: 'stub-1',
    slug: 'procore',
    label: 'Procore',
    url: 'https://example.com/procore',
    direction_role: 'both',
    action_count: null,
    actions_fetched: false,
    actions_fetched_at: null,
    first_seen_at: '2026-07-01T00:00:00.000Z',
    last_seen_at: '2026-08-30T00:00:00.000Z',
    removed_at: null,
    mappings: [],
    ...over,
  };
}

interface ApiMock {
  getCatalog: ReturnType<typeof vi.fn>;
  listStubs: ReturnType<typeof vi.fn>;
  listPairs: ReturnType<typeof vi.fn>;
  listAudit: ReturnType<typeof vi.fn>;
}

function makeApiMock(over: Partial<ApiMock> = {}): ApiMock {
  return {
    getCatalog: vi.fn(async () => makeCatalog()),
    listStubs: vi.fn(async () => ({
      data: [makeStub()],
      page: 1,
      perPage: 25,
      total: 1,
      advisories: [],
    })),
    listPairs: vi.fn(async (_id: string, q: Record<string, unknown>) =>
      q['lane'] === 'evidenced'
        ? { lane: 'evidenced', data: [], page: 1, perPage: 25, total: 0, advisories: [] }
        : { lane: 'reachable', data: [], page: 1, perPage: 25, total: 0, advisories: [] },
    ),
    listAudit: vi.fn(async () => ({
      data: [],
      page: 1,
      perPage: 25,
      total: 0,
      actor_emails_available: true,
    })),
    ...over,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function setup(api: ApiMock, extra: Provider[] = []) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      ...extra,
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminConnectorsApi, useValue: api },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { paramMap: new Map([['id', CATALOG]]) } },
      },
    ],
  });
  const fixture = TestBed.createComponent(ConnectorDetail);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, el: fixture.nativeElement as HTMLElement };
}

describe('ConnectorDetail', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  describe('the heading names the entity (AECI-777)', () => {
    it('shows the connector product name once loaded', async () => {
      const { el } = await setup(makeApiMock());
      // Not the generic "Connector catalogue" — the breadcrumb already says which
      // section you are in, so the heading is free to say which catalogue.
      expect(el.querySelector('#admin-connector-heading')?.textContent?.trim()).toBe('MindCloud');
    });

    it('no longer renders a bespoke back link', async () => {
      const { el } = await setup(makeApiMock());
      const hrefs = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'));
      expect(hrefs).not.toContain('/admin/connectors');
    });
  });

  it('links the audit section into the global log on this catalogue (AECI-653)', async () => {
    const { el } = await setup(makeApiMock());
    const hrefs = [...el.querySelectorAll('#admin-connector-audit ~ p a')].map((a) =>
      a.getAttribute('href'),
    );
    expect(hrefs).toEqual([`/admin/audit?entity_type=connector_catalog&entity_id=${CATALOG}`]);
  });

  it('renders all five sections', async () => {
    const { el } = await setup(makeApiMock());
    expect([...el.querySelectorAll('h3')].map((h) => h.textContent?.trim())).toEqual([
      'Catalogue',
      'Feed surfaces',
      'Listings',
      'Pairs',
      'Audit trail',
    ]);
  });

  it('distinguishes a missing catalogue from a failed load', async () => {
    const notFound = await setup(
      makeApiMock({
        getCatalog: vi.fn(async () => Promise.reject({ status: 404 })),
      }),
    );
    expect(notFound.el.textContent).toContain('could not find that catalogue');
    expect(notFound.el.querySelector('[role="alert"]')).toBeNull();

    const failed = await setup(
      makeApiMock({
        getCatalog: vi.fn(async () => Promise.reject({ status: 500 })),
      }),
    );
    expect(failed.el.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('renders the handover while the lane is frozen', async () => {
    const { el } = await setup(
      makeApiMock({
        getCatalog: vi.fn(async () =>
          makeCatalog({
            managed_by: 'vendor',
            handover: {
              vendor: VENDOR,
              reason: 'Partnership track',
              actor: { id: 'a', display_name: 'Chris', email: null },
              at: '2026-08-30T10:00:00.000Z',
            },
          }),
        ),
      }),
    );
    expect(el.textContent).toContain('Handed over to');
    expect(el.textContent).toContain('MindCloud Inc.');
    expect(el.textContent).toContain('Partnership track');
  });

  it('renders NO handover once the lane is reclaimed', async () => {
    // The server suppresses it; this asserts the screen does not reintroduce a
    // stale handover from anywhere else.
    const { el } = await setup(makeApiMock());
    expect(el.textContent).not.toContain('Handed over to');
  });

  it('renders a never-fetched action inventory as "Not fetched", not as zero', async () => {
    const { el } = await setup(makeApiMock());
    const row = el.querySelector('tbody tr')!;
    expect(el.textContent).toContain('Not fetched');
    expect(row.textContent).not.toContain('Not yet reviewed0');
  });

  it('renders a listing with no decision as not yet reviewed', async () => {
    const { el } = await setup(makeApiMock());
    expect(el.textContent).toContain('Not yet reviewed');
  });

  it('renders the two pair lanes as SEPARATE tables, never one interleaved body', async () => {
    const { el } = await setup(
      makeApiMock({
        listPairs: vi.fn(async (_id: string, q: Record<string, unknown>) =>
          q['lane'] === 'evidenced'
            ? {
                lane: 'evidenced',
                data: [
                  {
                    id: '00000000-0000-4000-8000-000000000099',
                    product_a: { id: 'a', name: 'Procore', slug: 'procore' },
                    product_b: { id: 'b', name: 'Sage', slug: 'sage' },
                    name: null,
                    built_by_vendor: null,
                    mechanism_name: null,
                    direction: 'both',
                    listing_url: null,
                    last_reviewed_at: null,
                    maintained_by: 'aeci',
                  },
                ],
                page: 1,
                perPage: 25,
                total: 1,
                advisories: [],
              }
            : {
                lane: 'reachable',
                data: [
                  {
                    id: 'pair-1',
                    surface: 'curated',
                    side_a: {
                      stub_id: 's1',
                      slug: 'procore',
                      label: 'Procore',
                      product: null,
                      publishable: false,
                    },
                    side_b: {
                      stub_id: 's2',
                      slug: 'sage',
                      label: 'Sage',
                      product: null,
                      publishable: false,
                    },
                    url_a_to_b: null,
                    url_b_to_a: null,
                    classified_at: null,
                    first_seen_at: '2026-07-01T00:00:00.000Z',
                    last_seen_at: '2026-08-30T00:00:00.000Z',
                    removed_at: null,
                  },
                ],
                page: 1,
                perPage: 25,
                total: 1,
                advisories: [],
              },
        ),
      }),
    );
    const pairsSection = el.querySelector('section[aria-labelledby="admin-connector-pairs"]')!;
    expect(pairsSection.querySelectorAll('table')).toHaveLength(2);
    // Each table names itself, so a screen-reader user knows which lane they are in.
    for (const table of pairsSection.querySelectorAll('table')) {
      expect(table.querySelector('caption')?.textContent?.trim()).toBeTruthy();
    }
  });

  it('keeps the catalogue readable when the triage query fails', async () => {
    const { el } = await setup(
      makeApiMock({ listStubs: vi.fn(async () => Promise.reject(new Error('nope'))) }),
    );
    // Basics still rendered…
    expect(el.textContent).toContain('MindCloud');
    // …and the failure is scoped to its own section.
    expect(el.textContent).toContain('could not load the listings');
  });

  it('shows an error with retry for a failed pairs load, never the empty state', async () => {
    // A failed fetch must not read as "nothing delivered" — that is exactly the
    // loaded misreading the connector_evidenced_pairs_empty advisory guards
    // against, so both lanes surface an alert + retry like the other sections.
    const { el } = await setup(
      makeApiMock({ listPairs: vi.fn(async () => Promise.reject(new Error('nope'))) }),
    );
    const pairsSection = el.querySelector('section[aria-labelledby="admin-connector-pairs"]')!;
    expect(pairsSection.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(pairsSection.textContent).toContain('could not load the delivered pairs');
    expect(pairsSection.textContent).toContain('could not load these pairs');
    expect(pairsSection.textContent).not.toContain('Nothing has been recorded as delivered');
    expect(pairsSection.textContent).not.toContain('publishes no pair pages');
  });

  describe('the derived surface (AECI-906)', () => {
    /** One reachable row on `surface`, with the delivered lane left empty so the
     *  pairs section holds exactly one table. */
    function withReachableSurface(surface: string) {
      return makeApiMock({
        listPairs: vi.fn(async (_id: string, q: Record<string, unknown>) =>
          q['lane'] === 'evidenced'
            ? { lane: 'evidenced', data: [], page: 1, perPage: 25, total: 0, advisories: [] }
            : {
                lane: 'reachable',
                data: [
                  {
                    id: 'pair-1',
                    surface,
                    side_a: {
                      stub_id: 's1',
                      slug: 'procore',
                      label: 'Procore',
                      product: null,
                      publishable: false,
                    },
                    side_b: {
                      stub_id: 's2',
                      slug: 'sage',
                      label: 'Sage',
                      product: null,
                      publishable: false,
                    },
                    url_a_to_b: null,
                    url_b_to_a: null,
                    classified_at: null,
                    first_seen_at: '2026-07-01T00:00:00.000Z',
                    last_seen_at: '2026-08-30T00:00:00.000Z',
                    removed_at: null,
                  },
                ],
                page: 1,
                perPage: 25,
                total: 1,
                advisories: [],
              },
        ),
      });
    }

    /** The "Page kind" cell of the reachable lane's only row. */
    function pageKindCell(el: HTMLElement): string {
      const pairs = el.querySelector('section[aria-labelledby="admin-connector-pairs"]')!;
      const cells = pairs.querySelectorAll('tbody tr td');
      return cells[cells.length - 1]!.textContent!.trim();
    }

    it('labels a derived row on its own terms, never as "Unclassified"', async () => {
      const { el } = await setup(withReachableSurface('derived'));
      // The regression: the switch's default returned the `unknown` label, so a
      // derived row read as work outstanding rather than as a reach-only pair.
      expect(pageKindCell(el)).toBe('Derived (no page)');
      expect(pageKindCell(el)).not.toBe('Unclassified');
    });

    it('still labels a genuinely unclassified row "Unclassified"', async () => {
      const { el } = await setup(withReachableSurface('unknown'));
      expect(pageKindCell(el)).toBe('Unclassified');
    });

    it('renders a surface a future vocabulary adds, rather than mislabelling it', async () => {
      // The default no longer absorbs an unrecognised value into the `unknown`
      // label. It echoes the raw token, which reads as a defect instead of as a
      // measurement — the same shape `statusLabel` already uses.
      const { el } = await setup(withReachableSurface('syndicated'));
      expect(pageKindCell(el)).toBe('syndicated');
    });

    it('tallies derived pairs as their own line in the surface split', async () => {
      const { el } = await setup(
        makeApiMock({
          getCatalog: vi.fn(async () =>
            makeCatalog({
              // A derived-only catalogue: Kroo Connector and Trimble AppXchange
              // are exactly this. Before AECI-906 every one of these rows was
              // dropped from the tallies, so the screen reported four zeros.
              counts: { ...COUNTS, pairs_curated: 0, pairs_derived: 42 },
            }),
          ),
        }),
      );
      const pairs = el.querySelector('section[aria-labelledby="admin-connector-pairs"]')!;
      const split = [...pairs.querySelectorAll('dl div')].map((d) => [
        d.querySelector('dt')!.textContent!.trim(),
        d.querySelector('dd')!.textContent!.trim(),
      ]);
      expect(split).toEqual([
        ['Curated', '0'],
        ['Auto-generated', '0'],
        ['Derived (no page)', '42'],
        ['Unclassified', '0'],
      ]);
    });
  });

  describe('mapping authoring (AECI-724)', () => {
    const mapped = {
      id: 'map-1',
      status: 'mapped' as const,
      product: { id: '00000000-0000-4000-8000-000000000030', name: 'Procore', slug: 'procore' },
      confidence: 'high' as const,
      evidence_url: null,
      decided_by: 'auto-name-match',
      decided_at: null,
      checked_at: null,
      notes: null,
      publishable: false,
    };
    const withMapping = (managed_by: 'review' | 'vendor') =>
      makeApiMock({
        getCatalog: vi.fn(async () => makeCatalog({ managed_by })),
        listStubs: vi.fn(async () => ({
          data: [makeStub({ mappings: [mapped] })],
          page: 1,
          perPage: 25,
          total: 1,
          advisories: [],
        })),
      });

    it('renders an Edit opener per mapping on a vendor-managed catalogue', async () => {
      const { el } = await setup(withMapping('vendor'));
      const edit = el.querySelector<HTMLButtonElement>('#map-map-1-edit');
      expect(edit?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Edit mapping for Procore');
      // AECI-2549: the form is the page's dialog, never inline under the row.
      expect(el.querySelector('aec-mapping-edit-control')).toBeNull();
    });

    describe('the mapping dialog (AECI-2549)', () => {
      const dialog = () =>
        document.querySelector<HTMLElement>('[data-testid="mapping-edit-dialog"]');
      const flush = async (fixture: { detectChanges(): void }) => {
        for (let i = 0; i < 3; i++) {
          fixture.detectChanges();
          await new Promise((resolve) => setTimeout(resolve));
        }
      };
      /** BrnDialog closes after its 100ms close delay. */
      const afterClose = async (fixture: { detectChanges(): void }) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        await flush(fixture);
      };
      const byText = (root: HTMLElement, text: string) =>
        [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

      afterEach(() => {
        document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
      });

      async function open(api: ReturnType<typeof withMapping>, extra: Provider[] = []) {
        const ctx = await setup(api, extra);
        const edit = ctx.el.querySelector<HTMLButtonElement>('#map-map-1-edit')!;
        edit.focus();
        edit.click();
        await flush(ctx.fixture);
        return { ...ctx, edit, d: dialog()! };
      }

      it('opens on its title, names the listing, and Cancel returns focus to Edit', async () => {
        const { fixture, edit, d } = await open(withMapping('vendor'));
        expect(d.querySelector('h2')?.textContent?.trim()).toBe('Edit mapping');
        expect(document.activeElement).toBe(d.querySelector('h2'));
        expect(d.textContent).toContain('Procore');
        expect(d.querySelector('aec-mapping-edit-control form')).not.toBeNull();
        byText(d, 'Cancel').click();
        await afterClose(fixture);
        expect(dialog()).toBeNull();
        expect(document.activeElement).toBe(edit);
      });

      it('stays open while saving, then closes, swaps the row and announces', async () => {
        const api = withMapping('vendor');
        let resolve!: (value: unknown) => void;
        const updateMapping = vi.fn(() => new Promise((r) => (resolve = r)));
        const { el, fixture, d } = await open(api, [
          {
            provide: MappingEditApi,
            useValue: { updateMapping, searchProducts: vi.fn(async () => ({ data: [] })) },
          },
        ]);
        d.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
        await flush(fixture);
        expect(d.getAttribute('aria-busy')).toBe('true');
        d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await afterClose(fixture);
        expect(dialog()).not.toBeNull();

        resolve({
          catalog_id: 'c',
          stub_id: makeStub().id,
          mapping: { ...mapped, status: 'ruled_out', decided_by: 'aeci-operator' },
          changed: true,
        });
        await flush(fixture);
        await afterClose(fixture);
        expect(dialog()).toBeNull();
        expect(el.querySelector('tbody li [data-tone]')?.textContent?.trim()).not.toBe('Matched');
        expect(el.querySelector('[role="status"]')?.textContent).toContain(
          'Mapping for Procore saved.',
        );
      });
    });

    it('shows the mapping status as a console chip in its ruled tone (AECI-2125)', async () => {
      const { el } = await setup(withMapping('review'));
      const chip = el.querySelector('tbody li [data-tone]');
      expect(chip?.textContent?.trim()).toBe('Matched');
      expect(chip?.getAttribute('data-tone')).toBe('positive');
    });

    it('renders NO edit control on a review-managed catalogue: the sync would clobber it', async () => {
      const { el } = await setup(withMapping('review'));
      expect(el.querySelector('aec-mapping-edit-control')).toBeNull();
    });
  });

  describe('accessibility (structural)', () => {
    it('uses one h2 and no h1, with sections below it', async () => {
      const { el } = await setup(makeApiMock());
      expect(el.querySelectorAll('h1')).toHaveLength(0);
      expect(el.querySelectorAll('h2')).toHaveLength(1);
    });

    it('exposes EXACTLY ONE polite live region for the whole page', async () => {
      const { el } = await setup(makeApiMock());
      const regions = el.querySelectorAll('[role="status"]');
      expect(regions).toHaveLength(1);
      expect(regions[0]!.getAttribute('aria-live')).toBe('polite');
    });

    it('names and scopes every table it renders', async () => {
      const { el } = await setup(makeApiMock());
      for (const table of el.querySelectorAll('table')) {
        expect(table.querySelector('caption')?.textContent?.trim()).toBeTruthy();
        // AECI-2125: each table sits in a focusable region named by its caption.
        const region = table.closest('[role="region"]');
        expect(region?.getAttribute('tabindex')).toBe('0');
        expect(region?.getAttribute('aria-labelledby')).toBe(table.querySelector('caption')?.id);
        for (const th of table.querySelectorAll('thead th')) {
          expect(th.getAttribute('scope')).toBe('col');
        }
      }
    });

    it('draws the two listing toggles as independent 44px buttons, not a choice of one (AECI-2125)', async () => {
      const { el, fixture } = await setup(makeApiMock());
      const toggles = [...el.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].filter(
        (b) => /Machine proposals only|Include removed/.test(b.textContent ?? ''),
      );
      expect(toggles).toHaveLength(2);
      for (const toggle of toggles) {
        expect(toggle.getAttribute('aria-pressed')).toBe('false');
        expect(toggle.className).toContain('min-h-11');
        // Not inside a segmented frame or a group that would read as one-of-several.
        expect(toggle.closest('[role="group"]')).toBeNull();
        expect(toggle.parentElement?.className).not.toContain('rounded-control');
      }
      toggles[0]!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(toggles[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(toggles[0]!.querySelector('aec-icon')).not.toBeNull();
      expect(toggles[1]!.getAttribute('aria-pressed')).toBe('false');
    });
  });
});
