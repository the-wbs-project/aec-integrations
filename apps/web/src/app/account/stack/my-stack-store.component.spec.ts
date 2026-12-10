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
import { AccountApi } from '../account-api';
import { MyStackStore } from './my-stack-store';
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
) {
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
    ],
  });
  return { store: TestBed.inject(MyStackStore), analytics };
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
