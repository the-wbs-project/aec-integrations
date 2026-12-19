/**
 * AECI-941: one Performance table's state. What these pin:
 *   1. "Show 25 more" asks for offset = rows held, limit = 25, appends, asks for focus on
 *      the first new row and hands one "Showing" sentence to the live region.
 *   2. A sort change asks for the first 10 again under the new sort.
 *   3. Search waits 250 ms after the last keystroke and sends one request.
 *   4. A stale answer (an older sort, or anything before a new summary) is dropped.
 *   5. The no-activity rows stay folded until asked for, with `zero=only`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  PerformanceProductRow,
  PerformanceProductsPage,
} from '@aeci/shared/api/vendor-performance';

import type { PerformanceSource, PerformanceTableQuery } from './performance-source';
import { PERFORMANCE_SEARCH_DEBOUNCE_MS, PerformanceTableState } from './performance-table-state';

function row(i: number): PerformanceProductRow {
  return {
    product: { id: `p-${i}`, slug: `p-${i}`, name: `Product ${i}` },
  } as unknown as PerformanceProductRow;
}

function page(from: number, count: number, total = 100, zero = 7): PerformanceProductsPage {
  return {
    rows: Array.from({ length: count }, (_, i) => row(from + i)),
    total,
    zero_activity: zero,
  } as unknown as PerformanceProductsPage;
}

interface Pending {
  query: PerformanceTableQuery<'products'>;
  resolve: (p: PerformanceProductsPage) => void;
  reject: (e: unknown) => void;
}

function fakeSource() {
  const calls: Pending[] = [];
  const source = {
    summary: vi.fn(),
    exportHref: vi.fn(() => ''),
    table: vi.fn(
      (_kind: string, query: PerformanceTableQuery<'products'>) =>
        new Promise<PerformanceProductsPage>((resolve, reject) =>
          calls.push({ query, resolve, reject }),
        ),
    ),
  } as unknown as PerformanceSource;
  return { source, calls };
}

const flush = () => new Promise<void>((r) => setTimeout(r));

describe('PerformanceTableState', () => {
  let announce: ReturnType<typeof vi.fn<(text: string) => void>>;
  let state: PerformanceTableState<'products'>;
  let calls: Pending[];

  beforeEach(() => {
    const fake = fakeSource();
    calls = fake.calls;
    announce = vi.fn<(text: string) => void>();
    state = new PerformanceTableState(
      () => 'products',
      () => fake.source,
      announce,
      (shown, total) => `Showing ${shown} of ${total} products`,
      () => 'The table did not load.',
    );
    state.reset(page(0, 10), { from: '2026-11-01', to: '2026-11-30' });
  });

  afterEach(() => {
    vi.useRealTimers();
    state.dispose();
  });

  it('seeds from the summary and shows a search box only past 10 rows', () => {
    expect(state.rows()).toHaveLength(10);
    expect(state.remaining()).toBe(90);
    expect(state.hasSearch()).toBe(true);
    state.reset(page(0, 4, 4, 3), {});
    expect(state.hasSearch()).toBe(false);
  });

  it('asks for offset = rows held, limit = 25, appends, focuses the first new row and announces once', async () => {
    const pending = state.more();
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-30',
      offset: 10,
      limit: 25,
      zero: 'exclude',
      sort: 'views',
      dir: 'desc',
    });
    calls[0].resolve(page(10, 25));
    await pending;
    expect(state.rows()).toHaveLength(35);
    expect(state.rows()[10].product.id).toBe('p-10');
    expect(state.focusRequest()).toEqual({ list: 'main', index: 10 });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Showing 35 of 100 products');
  });

  it('ignores a second "Show more" while one is in flight', () => {
    void state.more();
    void state.more();
    expect(calls).toHaveLength(1);
  });

  it('reloads the first 10 under a new sort', async () => {
    const pending = state.setSort('name', 'asc');
    expect(calls[0].query).toMatchObject({ sort: 'name', dir: 'asc', offset: 0, limit: 10 });
    calls[0].resolve(page(50, 10));
    await pending;
    expect(state.rows()[0].product.id).toBe('p-50');
  });

  it('drops an answer to an older sort when a newer one is asked', async () => {
    state.setSort('name', 'asc');
    state.setSort('pair_views', 'desc');
    expect(calls).toHaveLength(2);
    calls[1].resolve(page(200, 10));
    await flush();
    calls[0].resolve(page(100, 10));
    await flush();
    expect(state.rows()[0].product.id).toBe('p-200');
    expect(state.sortKey()).toBe('pair_views');
  });

  it('drops a "Show more" answer that lands after a new summary', async () => {
    void state.more();
    state.reset(page(300, 10), {});
    calls[0].resolve(page(10, 25));
    await flush();
    expect(state.rows()).toHaveLength(10);
    expect(state.rows()[0].product.id).toBe('p-300');
  });

  it('waits 250 ms after the last keystroke, then sends one search', () => {
    vi.useFakeTimers();
    state.setSearch('s');
    state.setSearch('su');
    state.setSearch('sum');
    vi.advanceTimersByTime(PERFORMANCE_SEARCH_DEBOUNCE_MS - 1);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toMatchObject({ q: 'sum', offset: 0, limit: 10 });
  });

  it('keeps the no-activity rows folded until asked, then asks with zero=only', async () => {
    expect(state.zeroOpen()).toBe(false);
    const pending = state.toggleZero();
    expect(calls[0].query).toMatchObject({ zero: 'only', offset: 0, limit: 25 });
    calls[0].resolve(page(900, 7, 100, 7));
    await pending;
    expect(state.zeroRows()).toHaveLength(7);
    expect(state.focusRequest()).toEqual({ list: 'zero', index: 0 });
    await state.toggleZero();
    expect(state.zeroOpen()).toBe(false);
    expect(state.zeroRows()).toHaveLength(0);
  });

  it('marks the table failed and announces it when a page does not load', async () => {
    const pending = state.more();
    calls[0].reject(new Error('down'));
    await pending;
    expect(state.failed()).toBe(true);
    expect(state.rows()).toHaveLength(10);
    expect(announce).toHaveBeenCalledWith('The table did not load.');
  });
});
