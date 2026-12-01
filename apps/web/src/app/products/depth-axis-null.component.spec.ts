/**
 * AECI-711 null-case guard. The ruling on the issue (2026-09-22): the depth axis
 * renders direction and object coverage **only when present**, and a row with a
 * null direction and no object claims renders exactly as it did before the axis
 * existed. These snapshots were recorded against the pre-AECI-711 templates and
 * must never be updated to make a depth-axis change pass.
 *
 * `normalize` strips two things that are not content: Angular's generated
 * `_ngcontent-*` / `_nghost-*` / `ng-reflect-*` attributes (their counters shift
 * whenever any component is added to the build) and the `<!--container-->`
 * anchor comments control-flow blocks emit (an `@if` that renders nothing still
 * leaves one). Every element, attribute and text node a reader or a screen reader
 * can reach is compared byte for byte.
 *
 * One re-record, and it is not a depth-axis change. AECI-1079 (2026-09-24) gave
 * the row's partner-name link a 24px target (`-my-0.5 min-w-6 py-0.5`). The two
 * row snapshots changed in that `class` attribute and nowhere else.
 *
 * AECI-1928 (2026-11-18) re-recorded the two rows and the powered hub for the
 * Serif-Floor Rule, not a depth-axis change: the 32px initial tile's
 * `font-display` became `font-body`, and the group card count gained
 * `font-body`. Checked by diffing with those two classes removed: identical.
 *
 * AECI-1924 (2026-11-18) re-recorded the powered hub snapshot for its filter panel only:
 * the panel gained the Cards and Table toggle. Everything from the list row on, every
 * card included, is byte for byte the same. Recorded again when it met the shared card
 * recipe (#1392): the recording differs from the hold branch's in the toggle alone.
 *
 * AECI-1844 (2026-11-22) re-recorded all six for the radius and spacing sweep, not a
 * depth-axis change: `mt-0.5` became `mt-1`, `gap-x-1.5` became `gap-x-2`, `px-5`
 * became `px-6` and `rounded-sm` became `rounded-mark`. A word diff of the recording
 * shows those class tokens and nothing else.
 *
 * PR #1574 (2026-12-01) re-recorded the powered hub for spacing, not a depth-axis
 * change: the catalog-scope note under the table gained `pt-4`. That class token
 * is the whole diff.
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';

import type {
  PoweredIntegrationItem,
  ProductIntegrationItem,
  ProductLink,
  ProductPairResponse,
} from '@aeci/shared';

import { groupPoweredIntegrations, type PoweredHubView } from './powered-hub-grouping';
import { ProductIntegrationRow } from './product-integration-row';
import { ProductPoweredHub } from './product-powered-hub';
import { ProductsPairPage } from './products-pair';

function normalize(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s(?:_ngcontent|_nghost|ng-reflect)-[\w-]*(?:="[^"]*")?/g, '');
}

const OTHER: ProductLink = { id: 't1', slug: 'revit', name: 'Revit', logo_url: null };

/** Null direction, no claims: the population the ruling protects. */
const nullRow: ProductIntegrationItem = {
  id: '00000000-0000-4000-8000-000000071101',
  name: 'Procore and Revit',
  mechanism_kind: 'api',
  mechanism_name: null,
  direction: null,
  context_direction: null,
  source: { id: 's1', slug: 'procore', name: 'Procore', logo_url: null },
  target: OTHER,
  via: null,
  powered_by_product: null,
  data_object_slugs: [],
  data_objects: [],
  partner_categories: [],
  agreement: null,
  created_at: '2024-03-01T00:00:00.000Z',
  updated_at: '2024-06-15T00:00:00.000Z',
};

@Component({
  imports: [ProductIntegrationRow],
  template: `
    <table>
      <tbody>
        @if (merged()) {
          <tr
            aec-product-integration-row
            [integration]="integration()"
            [other]="other"
            contextSlug="procore"
            [mergedMechanismKinds]="[]"
            [mergedDirection]="null"
          ></tr>
        } @else {
          <tr
            aec-product-integration-row
            [integration]="integration()"
            [other]="other"
            contextSlug="procore"
          ></tr>
        }
      </tbody>
    </table>
  `,
})
class RowHost {
  integration = signal<ProductIntegrationItem>(nullRow);
  merged = signal(false);
  other = OTHER;
}

function renderRow(integration: ProductIntegrationItem, merged = false): string {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(RowHost);
  fixture.componentInstance.integration.set(integration);
  fixture.componentInstance.merged.set(merged);
  fixture.detectChanges();
  return normalize((fixture.nativeElement as HTMLElement).querySelector('tr')!.outerHTML);
}

const listItem = (slug: string, name: string) => ({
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
  vendor: null,
  integration_count: 1,
  review_count: 0,
  rating_overall_avg: null,
  rating_onboarding_avg: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
});

function nullPair(via: ProductLink | null): ProductPairResponse {
  return {
    context_product: listItem('procore', 'Procore'),
    other_product: listItem('revit', 'Revit'),
    mechanisms: [
      {
        id: '00000000-0000-4000-8000-0000000711aa',
        mechanism_kind: via ? null : 'api',
        mechanism_name: 'Procore and Revit',
        direction: null,
        effective_direction: null,
        description: 'A mechanism with no direction and no claims.',
        listing_url: null,
        docs_url: null,
        built_by_vendor: null,
        powered_by_product: null,
        via,
        origin: 'aeci',
        vendor_links: { context: null, other: null },
        claims: [],
      },
    ],
    sync_headline: { total: 0, confirmed: 0, single_source: 0 },
    maintenance: { maintained_by: 'aeci', last_reviewed_at: null },
    version_diff: null,
    moved_to: null,
  };
}

function renderPair(pair: ProductPairResponse, view: 'basic' | 'detailed'): string {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      {
        provide: ActivatedRoute,
        useValue: {
          data: of({ pair }),
          snapshot: { data: { pair } },
          queryParamMap: of(convertToParamMap({ view })),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(ProductsPairPage);
  fixture.detectChanges();
  return normalize((fixture.nativeElement as HTMLElement).querySelector('article')!.outerHTML);
}

const ZAPIER: ProductLink = { id: 'z1', slug: 'zapier', name: 'Zapier', logo_url: null };

/**
 * AECI-1080: the powered hub's null case. A connector page whose powered edges
 * carry no direction and no claims. Two edges share Procore, so it earns a hub
 * card, and a third pair shares no endpoint and lands in the flat card. Both row
 * shapes are pinned. Recorded before the hub learned the depth axis.
 *
 * Re-recorded ONCE, deliberately, by AECI-1117, which is not a depth-axis
 * change: the trailing `→` became the chevron, the card header learned to wrap,
 * and the row name now says "direction not listed". The depth axis still adds
 * nothing to this null case, which is what this snapshot exists to hold.
 */
const PROCORE: ProductLink = { id: 's1', slug: 'procore', name: 'Procore', logo_url: null };
const SAGE: ProductLink = { id: 's2', slug: 'sage', name: 'Sage Intacct', logo_url: null };
const ACUMATICA: ProductLink = { id: 's3', slug: 'acumatica', name: 'Acumatica', logo_url: null };
const BLUEBEAM: ProductLink = { id: 's4', slug: 'bluebeam', name: 'Bluebeam', logo_url: null };
const FIELDWIRE: ProductLink = { id: 's5', slug: 'fieldwire', name: 'Fieldwire', logo_url: null };

function nullPoweredEdge(
  n: number,
  source: ProductLink,
  target: ProductLink,
): PoweredIntegrationItem {
  return {
    id: `00000000-0000-4000-8000-0000001080${String(n).padStart(2, '0')}`,
    name: `${source.name} and ${target.name}`,
    mechanism_kind: null,
    mechanism_name: null,
    direction: null,
    source,
    target,
    via: null,
    data_object_slugs: [],
    created_at: '2024-03-01T00:00:00.000Z',
    updated_at: '2024-06-15T00:00:00.000Z',
  };
}

@Component({
  imports: [ProductPoweredHub],
  template: `<section aec-product-powered-hub [view]="view" slug="agave-erp-sync"></section>`,
})
class HubHost {
  view: PoweredHubView = groupPoweredIntegrations(
    [
      nullPoweredEdge(1, PROCORE, SAGE),
      nullPoweredEdge(2, PROCORE, ACUMATICA),
      nullPoweredEdge(3, BLUEBEAM, FIELDWIRE),
    ],
    'agave-erp-sync',
  );
}

function renderHub(): string {
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), provideRouter([])],
  });
  const fixture = TestBed.createComponent(HubHost);
  fixture.detectChanges();
  return normalize((fixture.nativeElement as HTMLElement).querySelector('section')!.outerHTML);
}

describe('AECI-711 depth axis: the null case renders exactly as before', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('integration row, direct lane (integrations arm)', () => {
    expect(renderRow(nullRow)).toMatchSnapshot();
  });

  it('integration row, collapsed Via lane (connector_evidenced_pairs arm)', () => {
    expect(renderRow({ ...nullRow, mechanism_kind: null, via: ZAPIER }, true)).toMatchSnapshot();
  });

  // AECI-1142 re-baselined the three pair-card snapshots: the kind chip and the
  // "Powered by" byline moved into the card's At a glance strip ("How you get
  // it"). The depth-axis guarantee is unchanged: no direction or object chip.
  // AECI-1798 re-baselined them again for mock-up 12: the shared card, the card
  // title as an h3 with its size on an inner span, and At a glance as an h4 on a
  // nested fill. Same words, same chips (none), same order.
  it('pair page mechanism card, integrations arm, Detailed view', () => {
    expect(renderPair(nullPair(null), 'detailed')).toMatchSnapshot();
  });

  it('pair page mechanism card, integrations arm, Basic view', () => {
    expect(renderPair(nullPair(null), 'basic')).toMatchSnapshot();
  });

  it('pair page mechanism card, connector_evidenced_pairs arm, Detailed view', () => {
    expect(renderPair(nullPair(ZAPIER), 'detailed')).toMatchSnapshot();
  });

  it('powered hub, hub-card and flat rows (AECI-1080)', () => {
    expect(renderHub()).toMatchSnapshot();
  });
});
