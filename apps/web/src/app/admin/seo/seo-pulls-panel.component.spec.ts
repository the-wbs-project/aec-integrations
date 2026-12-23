/**
 * AECI-936. `SeoPullsPanel`, Panel 4 of `/admin/seo` (`ADMIN_PANEL_SPEC.md` §5.24.7a).
 * One case per state, the copied text, and the retry.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SearchConsolePullsResponseSchema, type SearchConsolePullsResponse } from '@aeci/shared';

import {
  FRESH,
  GAPS,
  HEALTHY,
  NOT_CONFIGURED,
  NOT_CONFIGURED_COPY,
  STALE_FAILED,
} from '../../preview/admin-seo-pulls/seo-pulls.fixtures';
import { provideAdminChipTones } from '../console/chip-tones';
import { AdminSeoApi } from './admin-seo.api';
import { SeoPullsPanel } from './seo-pulls-panel';

const settle = () => new Promise((resolve) => setTimeout(resolve));

async function setup(read: () => Promise<SearchConsolePullsResponse>) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideAdminChipTones(),
      { provide: AdminSeoApi, useValue: { searchConsolePulls: vi.fn(read) } },
    ],
  });
  const fixture = TestBed.createComponent(SeoPullsPanel);
  const announced: string[] = [];
  fixture.componentInstance.announce.subscribe((m) => announced.push(m));
  const flush = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  await flush();
  return { el: fixture.nativeElement as HTMLElement, announced, flush };
}

const text = (el: Element | null | undefined) =>
  (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const part = (el: HTMLElement, id: string) =>
  el.querySelector<HTMLElement>(`[data-testid="admin-seo-pulls-${id}"]`);
const commands = (el: HTMLElement) => [...el.querySelectorAll('pre')].map((p) => p.textContent);
const month = (el: HTMLElement, strip: string, key: string) =>
  text(part(el, strip)?.querySelector(`[data-month="${key}"] td`));

describe('SeoPullsPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses fixtures the response contract accepts', () => {
    for (const f of [HEALTHY, GAPS, STALE_FAILED, FRESH, NOT_CONFIGURED, NOT_CONFIGURED_COPY]) {
      expect(() => SearchConsolePullsResponseSchema.parse(f)).not.toThrow();
    }
  });

  it('healthy: up to date, nothing to pull again, and recent days are not failures', async () => {
    const { el } = await setup(async () => HEALTHY);
    const status = text(part(el, 'status'));
    expect(status).toContain('Newest day stored Dec 17, 2026');
    expect(status).toContain('Dec 20, 2026, 10:01 PM UTC Up to date');
    expect(status).toContain('Out of date after 8 days.');
    expect(status).toContain('Sun, Dec 27, 10:00 PM UTC');
    expect(text(part(el, 'repull'))).toContain(
      'Nothing. Every day and query window from Jul 5, 2026 to Dec 17, 2026 is stored.',
    );
    expect(commands(el)).toEqual([]);
    expect(month(el, 'days', '2026-12')).toBe(
      '17 of 23 stored, 3 waiting for the next run, 3 not reported yet',
    );
    expect(el.querySelector('[data-date][data-state="missing"]')).toBeNull();
    expect(part(el, 'runs')!.querySelectorAll('tbody tr')).toHaveLength(10);
  });

  it('gaps: names each hole and prints its command alone, then one for everything', async () => {
    const { el } = await setup(async () => GAPS);
    const box = text(part(el, 'repull'));
    expect(box).toContain('4 missing days: Oct 10, 2026 to Oct 13, 2026');
    expect(box).toContain('Missing day: Nov 26, 2026');
    expect(box).toContain('2 missing query windows: ending Oct 17, 2026 to Oct 24, 2026');
    expect(commands(el)).toEqual([
      ...GAPS.gaps.map((g) => g.repull_command),
      GAPS.repull_all_command,
    ]);
    for (const c of commands(el)) expect(c).not.toMatch(/[#$<>\n]/);
    expect(month(el, 'days', '2026-10')).toBe('27 of 31 stored, 4 missing');
    expect(month(el, 'windows', '2026-10')).toBe('3 of 5 stored, 2 missing');
    expect(text(part(el, 'truncated'))).toContain('One stored day or query window');
    expect(text(part(el, 'runs')!.querySelector('tbody th'))).toContain('Run by hand, part 2');
  });

  it('stale and failed: says out of date, and gives the reason, the counts and the commands', async () => {
    const { el } = await setup(async () => STALE_FAILED);
    expect(text(part(el, 'status'))).toContain('Out of date');
    expect(commands(el)).toEqual([
      STALE_FAILED.repull_weekly_command,
      STALE_FAILED.runs[0]!.repull_command,
    ]);
    const rows = part(el, 'runs')!.querySelectorAll('tbody tr');
    const failed = text(rows[0]);
    expect(failed).toContain('Failed');
    expect(failed).toContain('0 written, 3 failed');
    expect(failed).toContain('Not written: day 2026-12-08');
    expect(failed).not.toContain('pnpm');
    expect(text(rows[1])).toContain('No finish recorded');
    expect(text(rows[1])).toContain('Not recorded');
  });

  it('fresh install: no failure, no strip, and the command that starts everything', async () => {
    const { el } = await setup(async () => FRESH);
    expect(text(part(el, 'status'))).toContain('None yet');
    expect(text(part(el, 'repull'))).toContain('The first pull');
    expect(text(part(el, 'repull'))).toContain('Nothing has been pulled yet.');
    expect(commands(el)).toEqual([FRESH.repull_all_command]);
    expect(el.textContent).toContain('The shell needs CLOUDFLARE_ACCOUNT_ID');
    expect(part(el, 'days')).toBeNull();
    expect(part(el, 'legend')).toBeNull();
    expect(text(part(el, 'runs'))).toContain('No run recorded.');
  });

  it('no Google key: says so, and shows no command and no lateness', async () => {
    const { el } = await setup(async () => NOT_CONFIGURED);
    expect(text(part(el, 'status'))).toContain('Not configured on this tier');
    expect(part(el, 'repull')).toBeNull();
    expect(part(el, 'days')).toBeNull();
    expect(text(el)).not.toContain('Out of date');
  });

  it('no Google key but copied rows: shows the days, and still no production command', async () => {
    const { el } = await setup(async () => NOT_CONFIGURED_COPY);
    expect(text(part(el, 'status'))).toContain('a copy or sample data');
    expect(month(el, 'days', '2026-10')).toContain('4 missing');
    expect(month(el, 'days', '2026-12')).toContain('17 not pulled here');
    expect(text(part(el, 'legend'))).not.toContain('next run');
    expect(commands(el)).toEqual([]);
  });

  it('copies the command alone and announces it, or says how to copy it by hand', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { el, announced, flush } = await setup(async () => GAPS);
    const button = part(el, 'repull')!.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe(
      'Copy the command: 4 missing days: Oct 10, 2026 to Oct 13, 2026',
    );
    button.click();
    await flush();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(GAPS.gaps[0]!.repull_command);
    expect(text(button)).toBe('Copied');
    expect(announced.at(-1)).toContain('Copied the command');

    writeText.mockRejectedValueOnce(new Error('denied'));
    button.click();
    await flush();
    expect(text(button)).toBe('Copy');
    expect(announced.at(-1)).toContain('copy it by hand');
  });

  it('a failed load keeps to its own box, and a retry reports how it went', async () => {
    let ok = false;
    const { el, announced, flush } = await setup(async () => {
      if (!ok) throw new Error('503');
      return HEALTHY;
    });
    expect(text(el.querySelector('[role="alert"]'))).toContain(
      "We couldn't load the Google pull status.",
    );
    el.querySelector('button')!.click();
    await flush();
    expect(announced).toEqual(['The Google pull status still could not load.']);
    ok = true;
    el.querySelector('button')!.click();
    await flush();
    expect(announced.at(-1)).toBe('Google pull status loaded.');
    expect(part(el, 'status')).not.toBeNull();
  });
});
