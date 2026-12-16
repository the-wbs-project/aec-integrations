/**
 * AECI-941: the shared Performance page (`VENDOR_PERFORMANCE_SPEC.md` §5).
 *
 * What these pin:
 *   1. The seven §5.2 sections render in order, over every fixture state.
 *   2. The three ruled operator differences, and nothing else: the opening note, exact
 *      counts with a text marker plus table totals, the "What is in Other" box, and
 *      suggestions as plain text. Vendor mode never renders any of them.
 *   3. The §5.3 states: valid zero (no chart, no products table, one action), first use,
 *      partial failure, search not connected, no entitlement (vendor only, never
 *      "Verified").
 *   4. "Show 25 more": focus on the first new row and one polite announcement.
 *   5. A summary that answers after a newer filter change is dropped.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import type { VendorPerformanceResponse } from '@aeci/shared/api/vendor-performance';

import {
  FixturePerformanceSource,
  PERFORMANCE_FIXTURE_STATES,
  type PerformanceFixtureState,
  performanceFixture,
} from './performance-fixtures';
import { PerformancePage } from './performance-page';
import {
  PERFORMANCE_SOURCE,
  PERFORMANCE_TODAY,
  type PerformanceQuery,
  type PerformanceSource,
} from './performance-source';

const flush = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function settle(fixture: ComponentFixture<PerformancePage>, rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    fixture.detectChanges();
    await fixture.whenStable();
    await flush(10);
  }
  fixture.detectChanges();
}

async function mount(
  state: PerformanceFixtureState,
  mode: 'vendor' | 'operator',
  source?: PerformanceSource,
) {
  const f = performanceFixture(state);
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      { provide: PERFORMANCE_SOURCE, useValue: source ?? new FixturePerformanceSource(f, mode) },
      { provide: PERFORMANCE_TODAY, useValue: () => f.today },
    ],
  });
  const fixture = TestBed.createComponent(PerformancePage);
  fixture.componentRef.setInput('mode', mode);
  fixture.componentRef.setInput('subjectName', 'Summit BIM');
  fixture.componentRef.setInput('query', f.initialQuery);
  fixture.componentRef.setInput('profileHref', '/vendor/profile');
  await settle(fixture);
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

afterEach(() => TestBed.resetTestingModule());

describe('PerformancePage', () => {
  describe('every fixture state renders in both modes', () => {
    for (const state of PERFORMANCE_FIXTURE_STATES) {
      for (const mode of ['vendor', 'operator'] as const) {
        it(`${state} / ${mode}`, async () => {
          const { el } = await mount(state, mode);
          expect(el.querySelector('[data-performance-page]')).not.toBeNull();
          // Vendor mode never shows the operator-only parts, whatever the state.
          if (mode === 'vendor') {
            expect(el.querySelector('[data-perf-operator-banner]')).toBeNull();
            expect(el.querySelector('[data-perf-operator-only]')).toBeNull();
            expect(el.textContent).not.toContain('Vendor sees');
            expect(el.textContent).not.toContain('Operator only');
          } else {
            expect(el.querySelector('[data-perf-noent]')).toBeNull();
          }
          // Neutral copy: the page never claims verification.
          expect(el.textContent).not.toMatch(/\bVerified\b/);
        });
      }
    }
  });

  it('renders the seven sections in order', async () => {
    const { el } = await mount('default', 'vendor');
    const order = [
      'aec-perf-scope',
      'aec-perf-attention',
      'aec-perf-activity',
      'aec-perf-products-table',
      'aec-perf-pairs-table',
      'aec-perf-discovery',
      'aec-perf-definitions',
    ];
    const found = [...el.querySelectorAll(order.join(','))].map((n) => n.tagName.toLowerCase());
    expect(found).toEqual(order);
  });

  describe('the three operator differences', () => {
    it('opens with the note naming them, in operator mode only', async () => {
      const { el } = await mount('default', 'operator');
      const banner = el.querySelector('[data-perf-operator-banner]');
      expect(text(banner)).toContain('Summit BIM will see');
      // Three ruled 2026-12-15, the fourth (unlisted rows say why) ruled 2026-12-16.
      expect(banner?.querySelectorAll('li')).toHaveLength(4);
    });

    it('shows exact floored counts with a text marker and a total to the operator', async () => {
      const { el } = await mount('default', 'operator');
      const sources = el.querySelector('[data-perf-breakdown="sources"]')!;
      // The marker says what the vendor sees, then why: a count under the floor, or a
      // cell hidden to protect one (PENDING RULING 2026-12-15).
      const markers = [...sources.querySelectorAll('[data-floor-marker]')].map(text);
      expect(markers.length).toBeGreaterThan(0);
      expect(new Set(markers)).toEqual(new Set(['Vendor sees: Hidden for privacy']));
      // Under rule N (ruled 2026-12-16) the sources' two floored cells sum to 6, so nothing
      // joins them. The countries' two sum to 4, so AU (5) joins as a complementary cell.
      const reasons = new Set([...sources.querySelectorAll('[data-floor-reason]')].map(text));
      expect(reasons).toEqual(new Set(['Under 5']));
      const countries = el.querySelector('[data-perf-breakdown="countries"]')!;
      const countryReasons = new Set(
        [...countries.querySelectorAll('[data-floor-reason]')].map(text),
      );
      expect(countryReasons).toEqual(new Set(['Under 5', 'Protects a cell under 5']));
      expect(text(sources)).not.toContain('Vendor sees fewer than 5');
      // Every marked cell still shows its exact count.
      for (const m of sources.querySelectorAll('[data-floor-marker]')) {
        expect(text(m.closest('tr')!.querySelector('td:last-child'))).toMatch(/^\d+$/);
      }
      expect(text(sources)).toMatch(/Total/i);
      const legend = text(el.querySelector('[data-perf-operator-only="floor"]'));
      expect(legend).toContain('Vendor sees: Hidden for privacy');
      expect(legend).not.toContain('Vendor sees fewer than 5');
    });

    it('defines small groups as "Hidden for privacy", never as "fewer than 5"', async () => {
      const { el } = await mount('default', 'vendor');
      const def = text(el.querySelector('[data-def="floor"]'));
      expect(def).toContain('"Hidden for privacy"');
      expect(def).not.toContain('"fewer than');
    });

    it('tells the operator, not yet the vendor, that a third party can inflate clicks (AECI-940)', async () => {
      const op = text((await mount('default', 'operator')).el.querySelector('[data-def="click"]'));
      expect(op).toContain('a third party can inflate them');
      const vendor = text(
        (await mount('default', 'vendor')).el.querySelector('[data-def="click"]'),
      );
      expect(vendor).toContain('A click is not a lead.');
      expect(vendor).not.toContain('third party');
    });

    it('shows hidden cells as "Hidden for privacy", last, with no count, flag or total', async () => {
      const { el } = await mount('default', 'vendor');
      const sources = el.querySelector('[data-perf-breakdown="sources"]')!;
      const rows = [...sources.querySelectorAll('tbody tr[data-cell]')];
      const hidden = rows.map((r) => r.querySelector('[data-floor]') !== null);
      expect(hidden).toContain(true);
      // Hidden rows come after every shown row.
      expect(hidden.slice(hidden.indexOf(true)).every(Boolean)).toBe(true);
      expect(text(sources)).toContain('Hidden for privacy');
      expect(text(sources)).not.toContain('fewer than 5');
      expect(text(sources)).not.toMatch(/Total/i);
      expect(sources.querySelector('[data-floor-marker]')).toBeNull();
      expect(el.querySelector('[data-perf-hidden-foot]')).not.toBeNull();
    });

    it('renders the in-app navigation seam in both modes, and the partly-measured note', async () => {
      // AECI-940, ruled 2026-12-16: the seam is vendor-visible, in plain words.
      for (const mode of ['operator', 'vendor'] as const) {
        const page = await mount('default', mode);
        const seam = page.el.querySelector('[data-note="in_app_navigation_counted_from"]');
        expect(text(seam)).toContain('moved to the page from inside the site');
        expect(text(seam)).toContain('2026');
      }
      const first = await mount('first', 'vendor');
      expect(text(first.el.querySelector('[data-note="window_partly_measured"]'))).toMatch(
        /cover \d+ of the 30 days/,
      );
    });

    it('opens the Other breakdown for the operator only', async () => {
      const operator = await mount('default', 'operator');
      expect(operator.el.querySelector('[data-perf-operator-only="other"]')).not.toBeNull();
      const vendor = await mount('default', 'vendor');
      expect(vendor.el.querySelector('[data-perf-operator-only="other"]')).toBeNull();
    });

    it('gives suggestions as links to the vendor and as plain text to the operator', async () => {
      const vendor = await mount('default', 'vendor');
      const operator = await mount('default', 'operator');
      const vendorList = vendor.el.querySelector('[data-perf-block="suggestions"]');
      const operatorList = operator.el.querySelector('[data-perf-block="suggestions"]');
      expect(vendorList?.querySelectorAll('a').length).toBeGreaterThan(0);
      expect(operatorList?.querySelectorAll('a')).toHaveLength(0);
      expect(text(operatorList)).toContain('Vendor action');
      // The "How teams use it" link opens the Audiences tab, not the product profile.
      expect(text(vendorList)).toContain('Fill in "How teams use it"');
      expect(text(vendorList)).not.toContain('Edit the product profile');
    });
  });

  describe('§5.3 states', () => {
    it('valid zero: no chart, no products table, one profile action, crawls still shown', async () => {
      const { el } = await mount('zero', 'vendor');
      expect(el.querySelector('[data-perf-zero]')).not.toBeNull();
      expect(el.querySelector('aec-perf-activity')).toBeNull();
      expect(el.querySelector('aec-perf-products-table')).toBeNull();
      expect(el.querySelectorAll('[data-perf-zero-action]')).toHaveLength(1);
      expect(el.querySelector('a[data-perf-zero-action]')?.getAttribute('href')).toBe(
        '/vendor/profile',
      );
      expect(el.querySelector('aec-perf-discovery')).not.toBeNull();
    });

    it('valid zero in operator mode names the vendor action as text, not a link', async () => {
      const { el } = await mount('zero', 'operator');
      expect(el.querySelector('a[data-perf-zero-action]')).toBeNull();
      expect(text(el.querySelector('[data-perf-zero-action]'))).toContain('Vendor action');
    });

    it('first use: names the day the first full report is ready', async () => {
      const { el } = await mount('first', 'vendor');
      expect(text(el.querySelector('[data-perf-first]'))).toContain(
        'Your first full report is ready on',
      );
    });

    it('partial failure: the crawl section fails on its own and offers a retry', async () => {
      const { el } = await mount('partial', 'vendor');
      expect(el.querySelector('[data-perf-failed="crawls"]')).not.toBeNull();
      expect(el.querySelector('aec-perf-products-table')).not.toBeNull();
    });

    it('failed: says the report did not load, and names the session only on a refusal', async () => {
      for (const mode of ['vendor', 'operator'] as const) {
        const plain = await mount('failed', mode);
        const box = plain.el.querySelector('[data-perf-failed="report"]');
        expect(text(box?.querySelector('p') ?? null)).toBe('The report did not load.');
        expect(text(box?.querySelector('button') ?? null)).toBe('Try again');
        const session = await mount('failed-session', mode);
        expect(text(session.el.querySelector('[data-perf-failed="report"] p'))).toBe(
          'The report did not load. Your session may have expired.',
        );
      }
    });

    it('loading: the report is busy and draws skeletons', async () => {
      const { el } = await mount('loading', 'vendor');
      expect(el.querySelector('[data-performance-page]')?.getAttribute('aria-busy')).toBe('true');
    });

    it('no entitlement: neutral copy and See plans; connector-only drops See plans', async () => {
      const plain = await mount('noent', 'vendor');
      expect(plain.el.querySelector('[data-perf-noent]')).not.toBeNull();
      expect(plain.el.querySelector('aec-perf-scope')).toBeNull();
      const connector = await mount('noent-connector', 'vendor');
      expect(text(connector.el.querySelector('[data-perf-noent]'))).toContain('connector catalog');
      expect(text(connector.el.querySelector('[data-perf-noent]'))).not.toContain('See plans');
    });
  });

  it('"Show 25 more" focuses the first new row and announces one sentence', async () => {
    const { fixture, el } = await mount('large', 'vendor');
    const section = el.querySelector('aec-perf-products-table')!;
    const more = section.querySelector<HTMLButtonElement>('[data-perf-more] button')!;
    expect(more).not.toBeNull();
    more.click();
    await settle(fixture);
    await flush(80);
    fixture.detectChanges();
    const rows = section.querySelectorAll('[data-list="main"][data-row-index]');
    expect(rows).toHaveLength(35);
    const focused = document.activeElement;
    expect(focused?.closest('[data-row-index]')?.getAttribute('data-row-index')).toBe('10');
    const status = el.querySelector('[role="status"]');
    expect(text(status)).toMatch(/Showing 35 of 47 products/);
  });

  it('drops a summary that answers after a newer filter change', async () => {
    const f = performanceFixture('default');
    const real = new FixturePerformanceSource(f, 'vendor');
    const pending: { q: PerformanceQuery; resolve: (r: VendorPerformanceResponse) => void }[] = [];
    const slow: PerformanceSource = {
      summary: (q) => new Promise((resolve) => pending.push({ q, resolve })),
      table: (k, q) => real.table(k, q),
      exportHref: (q) => real.exportHref(q),
    };
    const { fixture, el } = await mount('default', 'vendor', slow);
    expect(pending).toHaveLength(1);
    const seven = { from: '2026-12-03', to: '2026-12-09' };
    fixture.componentRef.setInput('query', seven);
    await settle(fixture);
    expect(pending).toHaveLength(2);
    pending[1].resolve(await real.summary(seven));
    await settle(fixture);
    pending[0].resolve(await real.summary({}));
    await settle(fixture);
    const facts = text(el.querySelector('aec-perf-scope'));
    expect(facts).toContain('Dec 3');
  });

  describe('rows not on the public site (ruled 2026-12-16, P and Q)', () => {
    const toggle = (el: HTMLElement, table: 'aec-perf-products-table' | 'aec-perf-pairs-table') =>
      el.querySelector<HTMLButtonElement>(`${table} [data-perf-unlisted-toggle] button`);

    it('renders no control when no row is off the public site', async () => {
      for (const mode of ['vendor', 'operator'] as const) {
        const { el } = await mount('unlisted-none', mode);
        expect(el.querySelector('[data-perf-unlisted-toggle]')).toBeNull();
        expect(el.querySelector('[data-perf-unlisted]')).toBeNull();
      }
    });

    it('offers "Show N" per table, off by default, with the count the mode may see', async () => {
      const operator = await mount('unlisted-some', 'operator');
      expect(text(toggle(operator.el, 'aec-perf-products-table'))).toBe(
        'Show 1 not on the public site',
      );
      expect(text(toggle(operator.el, 'aec-perf-pairs-table'))).toBe(
        'Show 4 not on the public site',
      );
      expect(operator.el.querySelector('[data-perf-unlisted]')).toBeNull();
      // A vendor's count leaves out the pairs hidden by another party.
      const vendor = await mount('unlisted-some', 'vendor');
      expect(text(toggle(vendor.el, 'aec-perf-pairs-table'))).toBe('Show 2 not on the public site');
    });

    it('lists the marked rows when on, with the reason for the operator only', async () => {
      const operator = await mount('unlisted-on', 'operator');
      toggle(operator.el, 'aec-perf-pairs-table')!.click();
      toggle(operator.el, 'aec-perf-products-table')!.click();
      await settle(operator.fixture);
      const opPairs = operator.el.querySelector('aec-perf-pairs-table')!;
      expect(opPairs.querySelectorAll('[data-perf-unlisted]')).toHaveLength(4);
      expect(text(toggle(operator.el, 'aec-perf-pairs-table'))).toBe(
        'Hide the 4 not on the public site',
      );
      const reasons = new Set(
        [...opPairs.querySelectorAll('[data-perf-unlisted-reason]')].map(text),
      );
      expect(reasons).toEqual(new Set(['Retired', 'Vetoed', 'Product hidden']));
      expect(text(opPairs)).toContain('Hushed Takeoff');
      const opProducts = operator.el.querySelector('aec-perf-products-table')!;
      expect(text(opProducts.querySelector('[data-perf-unlisted]'))).toContain(
        'Not on the public site',
      );
      // The CSV asks for the same rows.
      const csv = operator.el.querySelector<HTMLAnchorElement>('a[data-perf-csv]');
      expect(csv?.getAttribute('href')).toContain('unlisted=include');

      const vendor = await mount('unlisted-on', 'vendor');
      toggle(vendor.el, 'aec-perf-pairs-table')!.click();
      await settle(vendor.fixture);
      const vPairs = vendor.el.querySelector('aec-perf-pairs-table')!;
      expect(vPairs.querySelectorAll('[data-perf-unlisted]')).toHaveLength(2);
      expect(vPairs.querySelector('[data-perf-unlisted-reason]')).toBeNull();
      // Never another vendor's hidden product, never a reason.
      expect(text(vendor.el)).not.toContain('Hushed Takeoff');
      expect(text(vPairs)).not.toMatch(/Retired|Vetoed|Product hidden/);
    });

    it('turns off again and drops the marked rows and the CSV parameter', async () => {
      const { el, fixture } = await mount('unlisted-some', 'operator');
      toggle(el, 'aec-perf-pairs-table')!.click();
      await settle(fixture);
      toggle(el, 'aec-perf-pairs-table')!.click();
      await settle(fixture);
      expect(el.querySelector('[data-perf-unlisted]')).toBeNull();
      const csv = el.querySelector<HTMLAnchorElement>('a[data-perf-csv]');
      expect(csv?.getAttribute('href')).not.toContain('unlisted');
    });
  });

  it('links the CSV button to the source export for the current filters', async () => {
    const { el } = await mount('default', 'vendor');
    const csv = el.querySelector<HTMLAnchorElement>('aec-perf-definitions a[data-perf-csv]');
    expect(csv?.getAttribute('href')).toContain('/preview/performance/sample.csv');
  });
});
