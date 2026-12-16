/**
 * AECI-1810 — the Vendor Overview in the new design language (mock-up 13).
 *
 * The rules under test are layout rules the owner ruled on 2026-11-24: the
 * "What needs you" rows share ONE card divided by hairlines, each row carries a
 * dense `aec-chip`, and a vendor with nothing outstanding sees the all-clear card
 * and no list card. The row logic itself is `vendor-overview-model.spec.ts`.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import type { VendorMeResponse, VendorNeedsResponse } from '@aeci/shared';

import { VendorApi } from '../vendor-api';
import { VENDOR_ME_FIXTURE } from '../vendor-fixtures';
import { VendorPortalStore } from '../vendor-portal-store';
import { VendorOverviewSection } from './vendor-overview-section';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const NO_NEEDS: VendorNeedsResponse = {
  unread_threads: 0,
  reports_to_answer: 0,
  removals_to_object: 0,
  seat_claims: 0,
  license_grants: 0,
  proposals: 0,
  replies_not_published: [],
};

/** AECI-1952: every kind from `GET /api/vendor/needs`, once each or more. */
const EVERY_NEED: VendorNeedsResponse = {
  unread_threads: 3,
  reports_to_answer: 1,
  removals_to_object: 1,
  seat_claims: 1,
  license_grants: 1,
  proposals: 2,
  replies_not_published: [
    {
      product: {
        id: VENDOR_ME_FIXTURE.products[0]!.id,
        slug: 'summit-model',
        name: 'Summit Model',
      },
      count: 1,
    },
  ],
};

/** What the fake `GET /api/vendor/needs` answers. Reset per test. */
let needs: VendorNeedsResponse = NO_NEEDS;

const api = {
  getNeeds: async () => needs,
  getIntegrations: async () => ({ integrations: [], owned: [], counterpart_added_unanswered: 0 }),
  getSeats: async () => ({
    seats: [],
    pending_invites: [],
    can_manage_seats: true,
    pending_claims: [],
  }),
  getContests: async () => ({ submitted: [], received: [] }),
  getChecklist: async () => {
    throw new Error('not under test');
  },
  listReviews: async () => ({ items: [], total: 0, page: 1, per_page: 1 }),
};

/** Every gap the overview reports, filled: nothing is outstanding. */
const CLEAR_ME: VendorMeResponse = {
  ...VENDOR_ME_FIXTURE,
  requests: [],
  vendor: {
    ...VENDOR_ME_FIXTURE.vendor,
    description: 'A company.',
    website: 'https://example.com',
    logo_url: 'https://example.com/logo.png',
    headquarters: 'Austin, Texas',
  },
  products: VENDOR_ME_FIXTURE.products.map((p) => ({
    ...p,
    description: 'A product.',
    website: 'https://example.com',
    logo_url: 'https://example.com/logo.png',
    category_slugs: p.category_slugs.length > 0 ? p.category_slugs : ['bim-authoring'],
  })),
};

beforeEach(() => {
  needs = NO_NEEDS;
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: VendorApi, useValue: api },
      VendorPortalStore,
    ],
  });
});

async function render(me: VendorMeResponse): Promise<HTMLElement> {
  TestBed.inject(VendorPortalStore).seed(me);
  const fixture = TestBed.createComponent(VendorOverviewSection);
  fixture.detectChanges();
  for (let i = 0; i < 4; i++) {
    await flush();
    fixture.detectChanges();
    await fixture.whenStable();
  }
  return fixture.nativeElement as HTMLElement;
}

describe('VendorOverviewSection — the new design language (AECI-1810)', () => {
  it('puts every "What needs you" row in one card, each with a dense chip', async () => {
    needs = EVERY_NEED;
    const el = await render(VENDOR_ME_FIXTURE);
    const cards = el.querySelectorAll('[data-testid="needs-card"]');
    const rows = el.querySelectorAll('[data-item]');

    expect(cards.length).toBe(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(cards[0]!.contains(row)).toBe(true);
      expect(row.querySelector('aec-chip [data-density="dense"]')).not.toBeNull();
    }
    expect(cards[0]!.classList.contains('aec-card')).toBe(true);
    // A chip with a clock on it (strong edge) carries the "!" mark, as on the
    // Integrations list. A quiet (sunken) chip carries none.
    const strong = el.querySelectorAll('[data-item] .aec-chip[data-tone="strong"]');
    expect(strong.length).toBeGreaterThan(0);
    for (const chip of strong) {
      expect(chip.hasAttribute('data-icon')).toBe(true);
      expect(chip.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    }
    for (const chip of el.querySelectorAll('[data-item] .aec-chip[data-tone="sunken"]')) {
      expect(chip.hasAttribute('data-icon')).toBe(false);
    }
    // No row is its own bordered box any more.
    expect(el.querySelector('[data-item].rounded-\\(--radius-md\\)')).toBeNull();
  });

  it('shows the all-clear card, and no list card, when nothing is outstanding', async () => {
    const el = await render(CLEAR_ME);
    const text = (el.textContent ?? '').replace(/\s+/g, ' ');

    expect(text).toContain('Nothing needs you right now.');
    expect(text).toContain('Nothing is outstanding.');
    expect(el.querySelector('[data-testid="needs-card"]')).toBeNull();
    expect(el.querySelectorAll('[data-item]').length).toBe(0);
  });

  it('keeps the glance band and the checklist before the list in the DOM, so phones read them first', async () => {
    const el = await render(VENDOR_ME_FIXTURE);
    const band = el.querySelector('aec-vendor-glance-band');
    const needs = el.querySelector('#vendor-overview-needs-h');
    expect(band && needs).toBeTruthy();
    expect(band!.compareDocumentPosition(needs!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('VendorOverviewSection — every kind of pending work (AECI-1952)', () => {
  const OWNER: VendorMeResponse = { ...VENDOR_ME_FIXTURE, seat_owner: true, threads_enabled: true };
  const MEMBER: VendorMeResponse = { ...OWNER, seat_owner: false };
  const group = (el: HTMLElement, heading: string) =>
    Array.from(el.querySelectorAll('[data-testid="needs-card"] h3')).find(
      (h) => h.textContent?.trim() === heading,
    )?.parentElement ?? null;
  const keysIn = (g: Element | null) =>
    Array.from(g?.querySelectorAll('[data-item]') ?? []).map((r) => r.getAttribute('data-item'));
  const row = (el: HTMLElement, key: string) =>
    el.querySelector<HTMLAnchorElement>(`[data-item="${key}"]`);
  const words = (n: Element | null) => (n?.textContent ?? '').replace(/\s+/g, ' ').trim();

  it('lists the five Needs you now kinds, each linked to where it is answered', async () => {
    needs = EVERY_NEED;
    const el = await render(OWNER);
    const now = keysIn(group(el, 'Needs you now'));
    expect(now).toEqual(
      expect.arrayContaining(['proposals', 'grants', 'seatClaims', 'unreadThreads', 'reports']),
    );
    expect(row(el, 'proposals')?.getAttribute('href')).toBe('/proposals');
    expect(row(el, 'grants')?.getAttribute('href')).toBe('/billing');
    expect(row(el, 'seatClaims')?.getAttribute('href')).toBe('/seats');
    expect(row(el, 'unreadThreads')?.getAttribute('href')).toBe('/threads?status=unread');
    expect(row(el, 'reports')?.getAttribute('href')).toBe('/messages');

    expect(words(row(el, 'proposals'))).toContain(
      'AEC Integrations found 2 products for you to review',
    );
    expect(words(row(el, 'seatClaims'))).toContain(
      `1 person asked to join ${OWNER.vendor.company_name}`,
    );
    expect(words(row(el, 'unreadThreads'))).toContain(
      '3 discussions have messages you have not read',
    );
    expect(words(row(el, 'unreadThreads'))).toContain('3 unread');
    expect(words(row(el, 'reports'))).toContain(
      '1 data flow report on your integrations needs your answer',
    );
  });

  it('lists removals and replies not published under Worth doing, with quiet chips', async () => {
    needs = EVERY_NEED;
    const el = await render(OWNER);
    const worth = keysIn(group(el, 'Worth doing'));
    const replyKey = `replies:${VENDOR_ME_FIXTURE.products[0]!.id}`;
    expect(worth).toEqual(expect.arrayContaining(['removals', replyKey]));
    expect(row(el, 'removals')?.getAttribute('href')).toBe('/messages');
    expect(row(el, replyKey)?.getAttribute('href')).toBe(
      '/products/summit-model/reviews?reply=rejected',
    );
    expect(words(row(el, replyKey))).toContain(
      'Your reply to a review of Summit Model was not published',
    );
    for (const key of ['removals', replyKey]) {
      expect(row(el, key)?.querySelector('.aec-chip')?.getAttribute('data-tone')).toBe('sunken');
    }
  });

  it('moves corrections to Worth doing with a quiet chip (ruled 2026-12-16)', async () => {
    const el = await render(OWNER);
    const corrections = VENDOR_ME_FIXTURE.requests.filter(
      (r) => r.kind === 'correction' && (r.status === 'open' || r.status === 'in_review'),
    );
    expect(corrections.length).toBeGreaterThan(0);
    const now = keysIn(group(el, 'Needs you now'));
    const worth = keysIn(group(el, 'Worth doing'));
    for (const r of corrections) {
      expect(now).not.toContain(`correction:${r.id}`);
      expect(worth).toContain(`correction:${r.id}`);
      expect(
        row(el, `correction:${r.id}`)?.querySelector('.aec-chip')?.getAttribute('data-tone'),
      ).toBe('sunken');
    }
  });

  it('never shows a member seat the owner-only kinds', async () => {
    needs = EVERY_NEED;
    const el = await render(MEMBER);
    for (const key of ['proposals', 'grants', 'seatClaims']) expect(row(el, key)).toBeNull();
    for (const key of ['unreadThreads', 'reports', 'removals']) expect(row(el, key)).not.toBeNull();
  });

  it('shows no unread row while the threads switch is off', async () => {
    needs = EVERY_NEED;
    const el = await render({ ...OWNER, threads_enabled: false });
    expect(row(el, 'unreadThreads')).toBeNull();
  });
});
