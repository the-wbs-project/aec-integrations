/**
 * AECI-946 — `ReindexList` logic + structural a11y.
 *
 * The live axe pass runs in Playwright / static-serve on rendered routes (the
 * repo's component-level a11y convention). What is covered here is the logic the
 * rendered surface cannot be read for: the server's order is rendered verbatim,
 * Done removes the row and ticks the nav badge down, a 404 removes the row and
 * does NOT, the reason fallback survives a slug this build has never seen, and
 * the empty state says an empty list is the good outcome.
 *
 * ── WHY THE 404 CASE HAS ITS OWN TEST ────────────────────────────────────────
 * Done deletes. Two operators walking the same worklist is the ordinary case, not
 * an edge case, and the second one's `DELETE` 404s. Dropping the row is right;
 * decrementing again is not, because the first operator's own action already did.
 * A double decrement walks the badge below the real backlog and nothing resyncs
 * it until the next full visit to `/admin`.
 *
 * AECI-1185: Done opens a dialog asking whether indexing was requested. Each
 * answer sends its `outcome`, and Cancel sends nothing.
 *
 * Harness mirrors `request-queue.component.spec.ts`: zoneless + a macrotask
 * `settle()` drains `afterNextRender`'s async load.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ListReindexQueueResponse, ReindexQueueRow } from '@aeci/shared';

import { expectTitleFirstDialog } from '../../core/testing/title-first-dialog.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminReindexApi } from './admin-reindex.api';
import { ReindexList } from './reindex-list';

function makeRow(over: Partial<ReindexQueueRow> & { id: number }): ReindexQueueRow {
  return {
    id: over.id,
    url: over.url ?? `https://www.aecintegrations.com/products/product-${over.id}`,
    priority: over.priority ?? 2,
    reason: over.reason ?? 'product.updated',
    source: over.source ?? 'promote',
    queued_at: over.queued_at ?? new Date(Date.now() - 90 * 60_000).toISOString(),
    last_changed_at: over.last_changed_at ?? null,
    inspected_at: over.inspected_at ?? null,
    last_crawl_at: over.last_crawl_at ?? null,
    inspect_reason: over.inspect_reason ?? null,
  };
}

interface ApiMock {
  list: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
  /** The history section (AECI-1188) has its own spec; here it only has to load. */
  submissions: ReturnType<typeof vi.fn>;
}

function makeApiMock(rows: ReindexQueueRow[], total = rows.length): ApiMock {
  const page: ListReindexQueueResponse = { data: rows, page: 1, perPage: 25, total };
  return {
    list: vi.fn(async () => structuredClone(page)),
    clear: vi.fn(async () => undefined),
    submissions: vi.fn(async () => ({ data: [], page: 1, perPage: 25, total: 0 })),
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function setup(api: ApiMock) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminReindexApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const fixture = TestBed.createComponent(ReindexList);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, store, el: fixture.nativeElement as HTMLElement };
}

function bodyRows(el: HTMLElement): HTMLTableRowElement[] {
  return [...el.querySelectorAll<HTMLTableRowElement>('tbody tr')];
}

function rowFor(el: HTMLElement, url: string): HTMLTableRowElement {
  const row = bodyRows(el).find((r) => r.querySelector('th')?.textContent?.includes(url));
  if (!row) throw new Error(`No row for "${url}"`);
  return row;
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`No button "${text}"`);
  return btn;
}

/** The open Done dialog, mounted in the CDK overlay container on
 *  `document.body`. A closing container lingers empty for its close delay, so
 *  "open" means a dialog that still renders its title. */
function dialogEl(): HTMLElement | null {
  const open = [...document.body.querySelectorAll<HTMLElement>('[role="alertdialog"]')].filter(
    (d) => d.querySelector('h2'),
  );
  return open.at(-1) ?? null;
}

const REQUESTED = 'Requested indexing in Search Console';
const NOT_REQUESTED = 'Cleared without a request';

/** Click a row's Done, then one of the dialog's buttons. */
async function chooseDone(
  el: HTMLElement,
  fixture: { detectChanges: () => void; whenStable: () => Promise<unknown> },
  url: string,
  choice: string,
): Promise<void> {
  buttonByText(rowFor(el, url), 'Done').click();
  fixture.detectChanges();
  await fixture.whenStable();
  const dialog = dialogEl();
  if (!dialog) throw new Error('Done did not open the dialog');
  buttonByText(dialog, choice).click();
  await settle();
  fixture.detectChanges();
  await fixture.whenStable();
}

describe('ReindexList', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => vi.restoreAllMocks());

  it('renders the worklist in the order the server returned it', async () => {
    // The server orders priority ASC, then oldest first. The screen must not
    // re-sort: the top row IS the next action, and a client-side sort would make
    // that quietly untrue.
    const api = makeApiMock([
      makeRow({ id: 1, url: 'https://www.aecintegrations.com/products/procore', priority: 1 }),
      makeRow({ id: 2, url: 'https://www.aecintegrations.com/products/bluebeam', priority: 2 }),
      makeRow({ id: 3, url: 'https://www.aecintegrations.com/vendors/autodesk', priority: 4 }),
    ]);
    const { el } = await setup(api);
    expect(api.list).toHaveBeenCalledWith({ page: 1, perPage: 25 });
    const urls = bodyRows(el).map((r) => r.querySelector('th span')?.textContent?.trim());
    expect(urls).toEqual([
      'https://www.aecintegrations.com/products/procore',
      'https://www.aecintegrations.com/products/bluebeam',
      'https://www.aecintegrations.com/vendors/autodesk',
    ]);
  });

  // AECI-2665: the queue grows from one "Loading…" line to its table. A history
  // section already on screen was pushed down by it (0.39 in the field). It stays
  // mounted, so its own fetch starts at once, but hidden until the queue settles.
  it('keeps the history hidden but fetching until the queue has loaded', async () => {
    let answer!: (page: ListReindexQueueResponse) => void;
    const api = makeApiMock([]);
    api.list.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: AdminReindexApi, useValue: api },
      ],
    });
    const fixture = TestBed.createComponent(ReindexList);
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const wrapper = () => el.querySelector('aec-reindex-history')!.parentElement as HTMLElement;

    expect(wrapper().hidden).toBe(true);
    expect(api.submissions).toHaveBeenCalled();

    answer({ data: [makeRow({ id: 1 })], page: 1, perPage: 25, total: 1 });
    await settle();
    fixture.detectChanges();
    expect(wrapper().hidden).toBe(false);
  });

  it('shows the history after a failed queue load too', async () => {
    const api = makeApiMock([]);
    api.list.mockRejectedValue(new Error('down'));
    const { el } = await setup(api);
    expect((el.querySelector('aec-reindex-history')!.parentElement as HTMLElement).hidden).toBe(
      false,
    );
  });

  it('renders each priority tier as a chip, with tier 1 emphasised', async () => {
    const api = makeApiMock([
      makeRow({ id: 1, priority: 1 }),
      makeRow({ id: 2, priority: 2 }),
      makeRow({ id: 3, priority: 3 }),
      makeRow({ id: 4, priority: 4 }),
    ]);
    const { el } = await setup(api);
    const chips = bodyRows(el).map(
      (r) => r.querySelectorAll('td')[0].querySelector('[data-tone]') as HTMLElement,
    );
    expect(chips.map((c) => c.textContent?.trim())).toEqual(['1', '2', '3', '4']);
    // AECI-2125: tier 1 carries the console's attention tone (`topPriority`); 2 to 4
    // carry the neutral `priority` tone.
    expect(chips[0].getAttribute('data-tone')).toBe('attention');
    for (const chip of chips.slice(1)) {
      expect(chip.getAttribute('data-tone')).toBe('neutral');
    }
  });

  it('maps a known reason slug to a sentence', async () => {
    const { el } = await setup(makeApiMock([makeRow({ id: 1, reason: 'trade.published' })]));
    expect(el.textContent).toContain('Trade page published');
  });

  // Nothing ages a `gsc_recrawl_queue` row out, so a row can outlive the code that wrote
  // its reason. An unmapped slug must render as something, never as a blank cell.
  it('humanizes an unknown reason slug rather than rendering nothing', async () => {
    const { el } = await setup(makeApiMock([makeRow({ id: 1, reason: 'data_object.created' })]));
    const cell = rowFor(el, '/products/product-1').querySelectorAll('td')[1];
    expect(cell.textContent?.trim()).toBe('Data object created');
  });

  it('shows what Google said and its last crawl once a row is inspected (AECI-1236)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeRow({
          id: 1,
          inspected_at: '2026-10-05T12:00:00.000Z',
          inspect_reason: 'crawl_predates_change',
          last_crawl_at: '2026-09-25T08:00:00Z',
        }),
        makeRow({
          id: 2,
          inspected_at: '2026-10-05T12:00:00.000Z',
          inspect_reason: 'unknown_to_google',
        }),
        makeRow({ id: 3 }),
        makeRow({
          id: 4,
          inspected_at: '2026-10-05T12:00:00.000Z',
          inspect_reason: 'something_new',
        }),
      ]),
    );
    const cells = bodyRows(el).map((r) =>
      [...r.querySelectorAll('td')[2].querySelectorAll('span')].map((s) => s.textContent?.trim()),
    );
    expect(cells).toEqual([
      ['Indexed, but crawled before the change', 'Last crawl 2026-09-25'],
      ['Not known to Google', 'Never crawled'],
      ['Not checked yet'],
      ['Something new', 'Never crawled'],
    ]);
  });

  it('shows how long each URL has been waiting', async () => {
    const { el } = await setup(
      makeApiMock([
        makeRow({ id: 1, queued_at: new Date(Date.now() - 30 * 60_000).toISOString() }),
        makeRow({ id: 2, queued_at: new Date(Date.now() - 5 * 3_600_000).toISOString() }),
        makeRow({ id: 3, queued_at: new Date(Date.now() - 3 * 86_400_000).toISOString() }),
      ]),
    );
    const ages = bodyRows(el).map((r) => r.querySelectorAll('td')[3].textContent?.trim());
    expect(ages).toEqual(['30 min', '5 h', '3 d']);
  });

  it('copies a URL to the clipboard and announces it', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { el, fixture } = await setup(
      makeApiMock([makeRow({ id: 1, url: 'https://www.aecintegrations.com/products/procore' })]),
    );
    buttonByText(rowFor(el, '/products/procore'), 'Copy').click();
    await settle();
    fixture.detectChanges();
    expect(writeText).toHaveBeenCalledWith('https://www.aecintegrations.com/products/procore');
    expect(el.querySelector('[role="status"]')?.textContent).toContain('/products/procore');
    vi.unstubAllGlobals();
  });

  it('Done opens a titled, described dialog and calls nothing yet', async () => {
    const api = makeApiMock([
      makeRow({ id: 1, url: 'https://www.aecintegrations.com/products/procore' }),
    ]);
    const { el, fixture } = await setup(api);
    buttonByText(rowFor(el, '/products/procore'), 'Done').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const dialog = dialogEl();
    expect(dialog).not.toBeNull();
    // The title and description reach the dialog's accessible name and description.
    const titleId = dialog!.getAttribute('aria-labelledby');
    const descId = dialog!.getAttribute('aria-describedby');
    expect(document.getElementById(titleId!)?.textContent).toContain('Did you request indexing?');
    expect(document.getElementById(descId!)?.textContent).toContain('not whether Google');
    expect(dialog!.textContent).toContain('/products/procore');
    // The answers record an action. Neither claims the page was indexed.
    for (const b of dialog!.querySelectorAll('button')) {
      expect(b.textContent).not.toContain('indexed');
    }
    expect(api.clear).not.toHaveBeenCalled();
  });

  it('Done opens an alert dialog with focus on its title (AECI-1861)', async () => {
    const api = makeApiMock([
      makeRow({ id: 1, url: 'https://www.aecintegrations.com/products/procore' }),
    ]);
    const { el, fixture } = await setup(api);
    buttonByText(rowFor(el, '/products/procore'), 'Done').click();
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
    expectTitleFirstDialog('Did you request indexing?');
  });

  it('Requested: clears with outcome=requested, drops the row and ticks the badge down', async () => {
    const api = makeApiMock([
      makeRow({ id: 1, url: 'https://www.aecintegrations.com/products/procore' }),
      makeRow({ id: 2, url: 'https://www.aecintegrations.com/products/bluebeam' }),
    ]);
    const { el, fixture, store } = await setup(api);
    store.seed({ reindex: 5 });
    await chooseDone(el, fixture, '/products/procore', REQUESTED);
    expect(api.clear).toHaveBeenCalledWith(1, 'requested');
    expect(bodyRows(el)).toHaveLength(1);
    expect(el.textContent).toContain('/products/bluebeam');
    expect(store.pendingReindex()).toBe(4);
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'requested in Search Console',
    );
    expect(dialogEl()).toBeNull();
  });

  it('Cleared without a request: clears with outcome=not_requested', async () => {
    const api = makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })]);
    const { el, fixture, store } = await setup(api);
    store.seed({ reindex: 5 });
    await chooseDone(el, fixture, '/products/product-1', NOT_REQUESTED);
    expect(api.clear).toHaveBeenCalledWith(1, 'not_requested');
    expect(bodyRows(el)).toHaveLength(1);
    expect(store.pendingReindex()).toBe(4);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('without a request');
    expect(dialogEl()).toBeNull();
  });

  it('Cancel closes the dialog, calls nothing and keeps the row', async () => {
    const api = makeApiMock([makeRow({ id: 1 })]);
    const { el, fixture, store } = await setup(api);
    store.seed({ reindex: 5 });
    await chooseDone(el, fixture, '/products/product-1', 'Cancel');
    expect(api.clear).not.toHaveBeenCalled();
    expect(bodyRows(el)).toHaveLength(1);
    expect(store.pendingReindex()).toBe(5);
    expect(dialogEl()).toBeNull();
  });

  it('handles a 404 (already cleared) by dropping the row WITHOUT decrementing', async () => {
    const api = makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })]);
    api.clear.mockRejectedValueOnce(new HttpErrorResponse({ status: 404 }));
    const { el, fixture, store } = await setup(api);
    store.seed({ reindex: 5 });
    await chooseDone(el, fixture, '/products/product-1', REQUESTED);
    expect(bodyRows(el)).toHaveLength(1);
    expect(el.querySelector('[role="status"]')?.textContent).toContain('already cleared');
    // Whoever cleared it already decremented. Doing it again walks the badge
    // below the real backlog.
    expect(store.pendingReindex()).toBe(5);
  });

  it('keeps the row and offers a retry on any other failure', async () => {
    const api = makeApiMock([makeRow({ id: 1 })]);
    api.clear.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    const { el, fixture, store } = await setup(api);
    store.seed({ reindex: 5 });
    await chooseDone(el, fixture, '/products/product-1', NOT_REQUESTED);
    expect(bodyRows(el)).toHaveLength(1);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong');
    expect(store.pendingReindex()).toBe(5);
    expect(dialogEl()).toBeNull();
  });

  it('shows the total queued across every page, not just the rows on this one', async () => {
    const api = makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })], 42);
    const { el } = await setup(api);
    const total = () =>
      el.querySelector('[data-testid="admin-reindex-total"]')?.textContent?.replace(/\s+/g, ' ');
    expect(total()?.trim()).toBe('42 URLs in the queue');
  });

  it('ticks the total down on Done and names the tier when filtered', async () => {
    const api = makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })], 2);
    const { el, fixture } = await setup(api);
    const total = () =>
      el
        .querySelector('[data-testid="admin-reindex-total"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    await chooseDone(el, fixture, '/products/product-1', NOT_REQUESTED);
    expect(total()).toBe('1 URL in the queue');

    api.list.mockResolvedValueOnce({ data: [makeRow({ id: 3 })], page: 1, perPage: 25, total: 7 });
    const group = el.querySelector('[aria-labelledby="admin-reindex-priority-label"]')!;
    buttonByText(group as HTMLElement, '2').click();
    await settle();
    fixture.detectChanges();
    expect(total()).toBe('7 URLs at priority 2');
  });

  it('shows no total while the load has failed', async () => {
    const api = makeApiMock([makeRow({ id: 1 })]);
    api.list.mockRejectedValueOnce(new Error('boom'));
    const { el } = await setup(api);
    expect(el.querySelector('[data-testid="admin-reindex-total"]')).toBeNull();
  });

  it('says an empty list is the good outcome, and where rows come from', async () => {
    const { el } = await setup(makeApiMock([], 0));
    expect(el.querySelector('tbody')).toBeNull();
    expect(el.textContent).toContain('empty list is the good outcome');
    expect(el.textContent).toContain('changes a public page');
  });

  it('refetches with the priority filter, and returns to page one', async () => {
    const api = makeApiMock([makeRow({ id: 1, priority: 1 })]);
    const { el, fixture } = await setup(api);
    const group = el.querySelector('[aria-labelledby="admin-reindex-priority-label"]')!;
    buttonByText(group as HTMLElement, '1').click();
    await settle();
    fixture.detectChanges();
    expect(api.list).toHaveBeenLastCalledWith({ page: 1, perPage: 25, priority: 1 });
    expect(buttonByText(group as HTMLElement, '1').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a retryable state when the initial load fails, then recovers', async () => {
    const api = makeApiMock([makeRow({ id: 1 })]);
    api.list.mockRejectedValueOnce(new Error('boom'));
    const { el, fixture } = await setup(api);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('could not load');
    buttonByText(el, 'Try again').click();
    await settle();
    fixture.detectChanges();
    expect(bodyRows(el)).toHaveLength(1);
  });

  describe('accessibility (structural)', () => {
    it('uses one h2 per section and no lower heading (the shell owns the h1)', async () => {
      const { el } = await setup(makeApiMock([makeRow({ id: 1 })]));
      expect(el.querySelectorAll('h1')).toHaveLength(0);
      // The worklist, then the submission history (AECI-1188) as its sibling.
      expect([...el.querySelectorAll('h2')].map((h) => h.textContent?.trim())).toEqual([
        'Re-index queue',
        'Submission history',
      ]);
      expect(el.querySelector('h3, h4, h5, h6')).toBeNull();
    });

    it('names the table and scopes every header cell', async () => {
      const { el } = await setup(makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })]));
      expect(el.querySelector('caption')?.textContent?.trim()).toBeTruthy();
      const colHeaders = [...el.querySelectorAll('thead th')];
      expect(colHeaders).toHaveLength(6);
      for (const th of colHeaders) expect(th.getAttribute('scope')).toBe('col');
      // The URL is the row's identity, so it is a row header rather than a cell.
      for (const row of bodyRows(el)) {
        expect(row.querySelector('th')?.getAttribute('scope')).toBe('row');
      }
    });

    it('gives each copy button a row-specific description', async () => {
      const { el } = await setup(makeApiMock([makeRow({ id: 1 }), makeRow({ id: 2 })]));
      // The visible label is the same on every row, so the URL has to reach the
      // accessible description or the buttons are indistinguishable by name.
      const described = bodyRows(el).map((r) =>
        buttonByText(r, 'Copy').getAttribute('aria-describedby'),
      );
      expect(new Set(described).size).toBe(2);
      for (const id of described) expect(el.querySelector(`#${id}`)?.textContent).toContain('http');
    });

    it('gives the priority filter an accessible group name', async () => {
      const { el } = await setup(makeApiMock([makeRow({ id: 1 })]));
      const group = el.querySelector('[role="group"]')!;
      const labelId = group.getAttribute('aria-labelledby');
      expect(labelId).toBeTruthy();
      expect(el.querySelector(`#${labelId}`)?.textContent?.trim()).toBeTruthy();
    });

    it('exposes one polite live region for action outcomes', async () => {
      const { el } = await setup(makeApiMock([makeRow({ id: 1 })]));
      const live = [...el.querySelectorAll('[role="status"]')];
      expect(live).toHaveLength(1);
      expect(live[0].getAttribute('aria-live')).toBe('polite');
    });
  });
});
