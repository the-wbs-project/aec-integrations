/** AECI-2544: `/admin/ai-traffic`, over a mocked API. The axe pass runs in Playwright. */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AdminAiTrafficQuery, AdminAiTrafficResponse } from '@aeci/shared';

import { aiTrafficFixture } from '../../preview/admin-ai-traffic/admin-ai-traffic-fixtures';
import { AdminAiTrafficApi } from './admin-ai-traffic-api';
import { AdminAiTraffic } from './ai-traffic';

type Read = (q: AdminAiTrafficQuery) => Promise<AdminAiTrafficResponse>;

const settle = () => new Promise((resolve) => setTimeout(resolve));
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function setup(read: Read) {
  const api = { read: vi.fn(read) };
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), { provide: AdminAiTrafficApi, useValue: api }],
  });
  const fixture = TestBed.createComponent(AdminAiTraffic);
  const flush = async () => {
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
  };
  await flush();
  return { api, flush, el: fixture.nativeElement as HTMLElement };
}

const range = (el: HTMLElement, days: number) =>
  [...el.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((b) =>
    text(b).startsWith(`${days} `),
  )!;

describe('AdminAiTraffic', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists each crawler with its purpose and total, and says visits undercount', async () => {
    const { api, el } = await setup(async (q) => aiTrafficFixture(q));
    const q = api.read.mock.calls[0]![0];
    expect((Date.parse(q.to) - Date.parse(q.from)) / 86_400_000).toBe(29);
    const want = aiTrafficFixture(q);
    const rows = [
      ...el.querySelectorAll('[aria-labelledby="admin-ai-crawlers-heading"] tbody tr'),
    ].map(text);
    expect(rows).toHaveLength(want.crawlers.length);
    expect(rows.find((r) => r.startsWith('OpenAI'))).toContain('Mixed (old label)');
    expect(rows.find((r) => r.startsWith('Claude-User'))).toContain('Assistant fetch');
    expect(text(el)).toContain('It is an undercount.');
    expect(text(el)).toContain('It does not mean the page was indexed');
    // Every assistant is listed, zeros included, busiest first.
    const assistants = [...el.querySelectorAll('[data-ai-assistants] tbody tr')].map(text);
    expect(assistants).toHaveLength(5);
    expect(assistants[0]).toMatch(/^ChatGPT/);
    expect(assistants.at(-1)).toMatch(/^Copilot\s*0$/);
  });

  it('re-reads on a range change, and not on the range already shown', async () => {
    const { api, el, flush } = await setup(async (q) => aiTrafficFixture(q));
    range(el, 30).click();
    await flush();
    expect(api.read).toHaveBeenCalledTimes(1);
    range(el, 7).click();
    await flush();
    const q = api.read.mock.calls[1]![0];
    expect((Date.parse(q.to) - Date.parse(q.from)) / 86_400_000).toBe(6);
    expect(range(el, 7).getAttribute('aria-pressed')).toBe('true');
  });

  it('never lets an older load overwrite a newer one', async () => {
    const waiting: (() => void)[] = [];
    const { el, flush } = await setup(
      (q) => new Promise((resolve) => waiting.push(() => resolve(aiTrafficFixture(q)))),
    );
    range(el, 7).click();
    waiting[1]!();
    await flush();
    const shown = text(el);
    waiting[0]!();
    await flush();
    expect(text(el)).toBe(shown);
  });

  it('shows an empty window in words, with no crawler panels', async () => {
    const { el } = await setup(async (q) => aiTrafficFixture(q, true));
    expect(text(el)).toContain('No AI crawler requests in this window.');
    expect(text(el)).toContain('No visits from an AI assistant in this window.');
    expect(el.querySelector('#admin-ai-crawlers-heading')).toBeNull();
    expect(el.querySelector('[data-ai-assistants]')).toBeNull();
  });

  it('offers a retry when the read fails', async () => {
    let fail = true;
    const { el, flush } = await setup(async (q) => {
      if (fail) throw new Error('down');
      return aiTrafficFixture(q);
    });
    const alert = el.querySelector('[role="alert"]')!;
    expect(text(alert)).toContain('could not be loaded');
    fail = false;
    alert.querySelector('button')!.click();
    await flush();
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector('#admin-ai-crawlers-heading')).not.toBeNull();
  });
});
