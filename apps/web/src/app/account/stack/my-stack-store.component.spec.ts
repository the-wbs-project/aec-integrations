/**
 * AECI-2218: `MyStackStore`, the web app's one reader of My stack.
 *
 * Pins the off switch (a `404` hides the feature), the first-save notice trigger, the
 * browser-only read, and that the analytics it sends carry counts only: never a
 * product id from the list, a group id or a label (`MY_STACK_SPEC.md` §4.4, §16 A).
 */
import { HttpErrorResponse } from '@angular/common/http';
import { PLATFORM_ID, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MyStackResponse } from '@aeci/shared';

import { Analytics } from '../../analytics/analytics';
import { AuthService } from '../../auth/auth.service';
import { SessionStatus } from '../../auth/session-status';
import { AccountApi } from '../account-api';
import { MyStackStore, STACK_NOTICE_OPEN_KEY } from './my-stack-store';
import { MY_STACK_ON } from './my-stack-flag';

const PRODUCT_ID = '00000000-0000-4000-8000-0000000000p1';
const GROUP_ID = '00000000-0000-4000-8000-0000000000g1';
const LABEL = 'Field tools';

function stackFixture(overrides: Partial<MyStackResponse> = {}): MyStackResponse {
  return {
    items: [
      {
        id: 'item-1',
        group_id: GROUP_ID,
        added_at: '2026-12-01T00:00:00.000Z',
        product: { id: PRODUCT_ID, name: 'Procore', slug: 'procore', logo_url: null, listed: true },
      },
    ],
    groups: [{ id: GROUP_ID, label: LABEL, position: 0 }],
    settings: { excluded_from_totals: false, notice_seen_at: null },
    limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
    ...overrides,
  };
}

function notFound(): HttpErrorResponse {
  return new HttpErrorResponse({
    status: 404,
    error: { error: { code: 'NOT_FOUND', message: 'Not found' } },
  });
}

function setup(
  api: Partial<Record<keyof AccountApi, unknown>>,
  platform = 'browser',
  switchOn = true,
  liveSession = false,
) {
  const sessionStatus = { markSignedOut: vi.fn() };
  const analytics = {
    stackItemAdded: vi.fn(),
    stackEdited: vi.fn(),
    stackDeleted: vi.fn(),
    stackDownloaded: vi.fn(),
    stackTotalsSwitchChanged: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      // AECI-2474: the tier switch, on by default as on local dev and staging.
      { provide: MY_STACK_ON, useValue: switchOn },
      { provide: PLATFORM_ID, useValue: platform },
      { provide: AccountApi, useValue: api },
      { provide: Analytics, useValue: analytics },
      {
        provide: AuthService,
        useValue: { sessionSnapshot: vi.fn(async () => ({ signedIn: liveSession })) },
      },
      { provide: SessionStatus, useValue: sessionStatus },
    ],
  });
  return { store: TestBed.inject(MyStackStore), analytics, sessionStatus };
}

describe('MyStackStore (AECI-2218)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('reads the list and reports a stack', async () => {
    const getStack = vi.fn(async () => stackFixture());
    const { store } = setup({ getStack });
    await store.load();

    expect(store.availability()).toBe('ready');
    expect(store.hasStack()).toBe(true);
    expect(store.listedProductIds().has(PRODUCT_ID)).toBe(true);
  });

  it('coalesces concurrent reads and does not re-read a loaded list', async () => {
    const getStack = vi.fn(async () => stackFixture());
    const { store } = setup({ getStack });
    await Promise.all([store.load(), store.load()]);
    await store.load();

    expect(getStack).toHaveBeenCalledTimes(1);
  });

  it('hides the feature when the API answers 404 (MY_STACK_ENABLED off)', async () => {
    const getStack = vi.fn(async () => {
      throw notFound();
    });
    const { store } = setup({ getStack });
    await store.load();

    expect(store.availability()).toBe('off');
    expect(store.hasStack()).toBe(false);
  });

  // AECI-2474: the page says the switch is off, so no request leaves the browser, not
  // even a forced read (the `/account` page and `/account/stack` force one).
  it('sends no request while the tier switch is off', async () => {
    const getStack = vi.fn(async () => stackFixture());
    const { store } = setup({ getStack }, 'browser', false);
    await store.load();
    await store.load(true);

    expect(getStack).not.toHaveBeenCalled();
    expect(store.availability()).toBe('off');
    expect(store.hasStack()).toBe(false);
  });

  it('never reads during SSR', async () => {
    const getStack = vi.fn(async () => stackFixture());
    const { store } = setup({ getStack }, 'server');
    await store.load();

    expect(getStack).not.toHaveBeenCalled();
    expect(store.availability()).toBe('unknown');
  });

  it('does not count a product that left the catalog toward the stack', async () => {
    const res = stackFixture();
    const unlisted = {
      ...res.items[0]!,
      product: { ...res.items[0]!.product, listed: false, slug: null },
    };
    const { store } = setup({ getStack: vi.fn(async () => ({ ...res, items: [unlisted] })) });
    await store.load();

    expect(store.savedProductIds().has(PRODUCT_ID)).toBe(true);
    expect(store.hasStack()).toBe(false);
  });

  it('shows the notice on the first save, on the surface that saved', async () => {
    const addStackItem = vi.fn(async () => stackFixture());
    const { store } = setup({ addStackItem });
    const outcome = await store.save(PRODUCT_ID, 'product_page');

    expect(outcome).toBe('added');
    expect(addStackItem).toHaveBeenCalledWith(PRODUCT_ID, null);
    expect(store.noticeSurface()).toBe('product_page');
  });

  it('does not show the notice once it has been seen', async () => {
    const seen = stackFixture({
      settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
    });
    const { store } = setup({ addStackItem: vi.fn(async () => seen) });
    await store.save(PRODUCT_ID, 'stack_page');

    expect(store.noticeSurface()).toBeNull();
  });

  it('reports the 200-product cap as a limit', async () => {
    const addStackItem = vi.fn(async () => {
      throw new HttpErrorResponse({
        status: 422,
        error: { error: { code: 'STACK_LIMIT', message: 'Full', details: { limit: 'items' } } },
      });
    });
    const { store } = setup({ addStackItem });

    expect(await store.save(PRODUCT_ID, 'stack_page')).toBe('limit');
  });

  it('a 404 on a save re-reads, and lands in off when the switch is off', async () => {
    const { store } = setup({
      addStackItem: vi.fn(async () => {
        throw notFound();
      }),
      getStack: vi.fn(async () => {
        throw notFound();
      }),
    });

    expect(await store.save(PRODUCT_ID, 'product_page')).toBe('off');
    expect(store.availability()).toBe('off');
  });

  it('sends analytics with counts only: no product id, no group id, no label', async () => {
    const { store, analytics } = setup({ addStackItem: vi.fn(async () => stackFixture()) });
    await store.save(PRODUCT_ID, 'product_page', GROUP_ID);

    expect(analytics.stackItemAdded).toHaveBeenCalledTimes(1);
    const payload = analytics.stackItemAdded.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toEqual({
      surface: 'product_page',
      first_save: true,
      item_count: 1,
      group_count: 1,
    });
    const sent = JSON.stringify(payload);
    expect(sent).not.toContain(PRODUCT_ID);
    expect(sent).not.toContain(GROUP_ID);
    expect(sent).not.toContain(LABEL);
    expect(sent).not.toContain('Procore');
  });

  it('stamps notice-seen once per session', async () => {
    const markStackNoticeSeen = vi.fn(async () =>
      stackFixture({
        settings: { excluded_from_totals: false, notice_seen_at: '2026-12-01T00:00:00.000Z' },
      }),
    );
    const { store } = setup({ markStackNoticeSeen });
    await store.markNoticeSeen();
    await store.markNoticeSeen();

    expect(markStackNoticeSeen).toHaveBeenCalledTimes(1);
    expect(store.settings()?.notice_seen_at).not.toBeNull();
  });
});

describe('MyStackStore: the notice stays until "Got it" (AECI-2508)', () => {
  const SEEN = '2026-12-01T00:00:00.000Z';
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
  });

  it('opens the notice on the first save and keeps it across a reload once stamped', async () => {
    const seen = stackFixture({ settings: { excluded_from_totals: false, notice_seen_at: SEEN } });
    const { store } = setup({
      addStackItem: vi.fn(async () => stackFixture()),
      markStackNoticeSeen: vi.fn(async () => seen),
    });
    await store.save(PRODUCT_ID, 'product_page');
    expect(store.noticeOpen()).toBe(true);
    // Not before the API has recorded it.
    expect(localStorage.getItem(STACK_NOTICE_OPEN_KEY)).toBeNull();

    await store.markNoticeSeen();
    expect(localStorage.getItem(STACK_NOTICE_OPEN_KEY)).toBe('1');

    // A reload: a fresh store reads the list and opens the notice again.
    TestBed.resetTestingModule();
    const { store: reloaded } = setup({ getStack: vi.fn(async () => seen) });
    await reloaded.load();
    expect(reloaded.noticeOpen()).toBe(true);
  });

  it('"Got it" closes it everywhere and forgets the flag', async () => {
    localStorage.setItem(STACK_NOTICE_OPEN_KEY, '1');
    const seen = stackFixture({ settings: { excluded_from_totals: false, notice_seen_at: SEEN } });
    const { store } = setup({ getStack: vi.fn(async () => seen) });
    await store.load();
    expect(store.noticeOpen()).toBe(true);

    store.dismissNotice();
    expect(store.noticeOpen()).toBe(false);
    expect(localStorage.getItem(STACK_NOTICE_OPEN_KEY)).toBeNull();
  });

  it('never opens from the flag for a list whose notice was never recorded', async () => {
    localStorage.setItem(STACK_NOTICE_OPEN_KEY, '1');
    const { store } = setup({ getStack: vi.fn(async () => stackFixture()) });
    await store.load();

    expect(store.noticeOpen()).toBe(false);
  });
});

describe('MyStackStore: remove and move from the product page (AECI-2508)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  const twoGroups = (): MyStackResponse =>
    stackFixture({
      items: [
        stackFixture().items[0]!,
        { ...stackFixture().items[0]!, id: 'item-2', group_id: null },
      ],
    });

  it('removes the product from every group it is in, with counts-only analytics', async () => {
    const removeStackItem = vi.fn(async () => stackFixture({ items: [] }));
    const { store, analytics } = setup({
      getStack: vi.fn(async () => twoGroups()),
      removeStackItem,
    });
    await store.load();
    const removed = await store.removeProduct(PRODUCT_ID);

    expect(removed.map((i) => i.id)).toEqual(['item-1', 'item-2']);
    expect(removeStackItem).toHaveBeenCalledWith('item-1');
    expect(removeStackItem).toHaveBeenCalledWith('item-2');
    expect(analytics.stackEdited).toHaveBeenCalledWith({
      change: 'item_removed',
      item_count: 0,
      group_count: 1,
    });
  });

  it('moves one item and reports the move with counts only', async () => {
    const moveStackItem = vi.fn(async () => stackFixture());
    const { store, analytics } = setup({ moveStackItem });
    await store.moveItem('item-1', GROUP_ID);

    expect(moveStackItem).toHaveBeenCalledWith('item-1', GROUP_ID);
    const payload = JSON.stringify(analytics.stackEdited.mock.calls[0]![0]);
    expect(payload).toContain('item_moved');
    expect(payload).not.toContain(GROUP_ID);
    expect(payload).not.toContain(LABEL);
  });

  // ─── AECI-2551 ──────────────────────────────────────────────────────────────

  function failure(status: number, code: string): HttpErrorResponse {
    return new HttpErrorResponse({ status, error: { error: { code, message: code } } });
  }

  it.each([
    [404, 'NOT_FOUND', 'stale'],
    [409, 'STACK_GROUP_DUPLICATE', 'duplicate'],
    [422, 'STACK_LIMIT', 'limit'],
  ])('re-reads the list after a %i, so the page shows the server', async (status, code, kind) => {
    const fresh = stackFixture({ groups: [] });
    const getStack = vi.fn(async () => fresh);
    getStack.mockResolvedValueOnce(stackFixture());
    const { store } = setup({ getStack });
    await store.load();
    const err = await store
      .write(async () => {
        throw failure(status, code);
      })
      .catch((e: unknown) => e);
    expect(getStack).toHaveBeenCalledTimes(2);
    expect(store.groups()).toEqual([]);
    expect(store.availability()).toBe('ready');
    expect(store.failureOf(err)).toBe(kind);
  });

  it('does not re-read after a 429 or a 500', async () => {
    for (const [status, code] of [
      [429, 'RATE_LIMITED'],
      [500, 'INTERNAL'],
    ] as const) {
      TestBed.resetTestingModule();
      const getStack = vi.fn(async () => stackFixture());
      const { store } = setup({
        getStack,
        removeStackItem: vi.fn(async () => {
          throw failure(status, code);
        }),
      });
      await store.load();
      await expect(store.removeProduct(PRODUCT_ID)).rejects.toBeInstanceOf(HttpErrorResponse);
      expect(getStack).toHaveBeenCalledTimes(1);
    }
  });

  it('a 401 with no session left ends the session and signs the header out', async () => {
    const add = vi.fn(async () => {
      throw failure(401, 'UNAUTHENTICATED');
    });
    const { store, sessionStatus } = setup({
      getStack: vi.fn(async () => stackFixture()),
      addStackItem: add,
    });
    await store.load();
    expect(await store.save(PRODUCT_ID, 'product_page')).toBe('session');
    expect(add).toHaveBeenCalledTimes(1);
    expect(store.sessionEnded()).toBe(true);
    expect(sessionStatus.markSignedOut).toHaveBeenCalledTimes(1);
  });

  it('a 401 the browser repairs is retried once', async () => {
    const add = vi.fn(async () => stackFixture());
    add.mockRejectedValueOnce(failure(401, 'UNAUTHENTICATED'));
    const { store, sessionStatus } = setup(
      { getStack: vi.fn(async () => stackFixture()), addStackItem: add },
      'browser',
      true,
      true,
    );
    await store.load();
    expect(await store.save(PRODUCT_ID, 'product_page')).toBe('added');
    expect(add).toHaveBeenCalledTimes(2);
    expect(store.sessionEnded()).toBe(false);
    expect(sessionStatus.markSignedOut).not.toHaveBeenCalled();
  });

  it('a retry that still answers 401 is a plain failure, never a sign-in loop', async () => {
    const add = vi.fn(async () => {
      throw failure(401, 'UNAUTHENTICATED');
    });
    const { store } = setup(
      { getStack: vi.fn(async () => stackFixture()), addStackItem: add },
      'browser',
      true,
      true,
    );
    await store.load();
    expect(await store.save(PRODUCT_ID, 'product_page')).toBe('error');
    expect(add).toHaveBeenCalledTimes(2);
    expect(store.sessionEnded()).toBe(false);
  });

  it('a read with no session left fails and ends the session', async () => {
    const { store } = setup({
      getStack: vi.fn(async () => {
        throw failure(401, 'UNAUTHENTICATED');
      }),
    });
    await store.load();
    expect(store.availability()).toBe('failed');
    expect(store.sessionEnded()).toBe(true);
  });

  it('treats a removal another tab already made as done', async () => {
    const getStack = vi.fn(async () => stackFixture({ items: [] }));
    getStack.mockResolvedValueOnce(stackFixture());
    const { store } = setup({
      getStack,
      removeStackItem: vi.fn(async () => {
        throw notFound();
      }),
    });
    await store.load();
    const removed = await store.removeProduct(PRODUCT_ID);
    expect(removed.map((i) => i.id)).toEqual(['item-1']);
    expect(store.items()).toEqual([]);
  });

  it('still throws a 404 on remove when the re-read keeps the item', async () => {
    const { store } = setup({
      getStack: vi.fn(async () => stackFixture()),
      removeStackItem: vi.fn(async () => {
        throw notFound();
      }),
    });
    await store.load();
    await expect(store.removeProduct(PRODUCT_ID)).rejects.toBeInstanceOf(HttpErrorResponse);
  });
});
