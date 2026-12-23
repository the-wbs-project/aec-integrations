/**
 * AECI-2661: the My stack help page and passages follow the tier's switch.
 *
 * `*.component.spec.ts` because the manifest imports `.md` files. Rendered through the real
 * `DOCS_ROUTES` beside the app's `**`, so what is proven is what a visitor gets.
 */
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { describe, expect, it } from 'vitest';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { NotFound } from '../not-found/not-found';
import { DOCS_ROUTES } from './docs.routes';

const PAGE = '/docs/account/my-stack';

async function renderAt(url: string, switchOn: boolean) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        { path: 'docs', loadChildren: () => Promise.resolve(DOCS_ROUTES) },
        { path: '**', component: NotFound },
      ]),
      { provide: MY_STACK_ON, useValue: switchOn },
    ],
  });
  const harness = await RouterTestingHarness.create();
  const routed = await harness.navigateByUrl(url);
  await harness.fixture.whenStable();
  harness.fixture.detectChanges();
  return { routed, host: harness.fixture.nativeElement as HTMLElement };
}

const next = (host: HTMLElement) =>
  host.querySelector('nav[aria-label="Previous and next articles"] a[rel="next"]');

describe('the My stack help page', () => {
  it('is the site 404 with the switch off, exactly as an unknown docs page', async () => {
    const off = await renderAt(PAGE, false);
    expect(off.routed).toBeInstanceOf(NotFound);
    const offHtml = off.host.innerHTML;
    const unknown = await renderAt('/docs/account/nope', false);
    expect(unknown.routed).toBeInstanceOf(NotFound);
    expect(offHtml).toBe(unknown.host.innerHTML);
  });

  it('renders with the switch on, marked current in the sidebar', async () => {
    const { host } = await renderAt(PAGE, true);
    expect(host.querySelector('h1')?.textContent?.trim()).toBe('My stack');
    expect(
      host
        .querySelector('nav[aria-label="Help center"] a[aria-current="page"]')
        ?.getAttribute('href'),
    ).toBe(PAGE);
  });
});

describe('the pages around it', () => {
  it.each([
    '/docs',
    '/docs/account',
    '/docs/account/signing-in',
    '/docs/account/your-data',
    '/docs/getting-started/taxonomy',
  ])('%s says nothing of My stack with the switch off, and does with it on', async (url) => {
    // The whole rendered page: article, sidebar, section list and pager.
    const off = await renderAt(url, false);
    expect(off.routed).not.toBeInstanceOf(NotFound);
    expect(off.host.innerHTML).not.toMatch(/my.stack/i);
    if (url === '/docs') return; // The home lists sections, not pages.
    const on = await renderAt(url, true);
    expect(on.host.innerHTML).toContain(`href="${PAGE}"`);
  });

  it('pages on from your-data only where the My stack page exists', async () => {
    expect(next((await renderAt('/docs/account/your-data', false)).host)).toBeNull();
    expect(next((await renderAt('/docs/account/your-data', true)).host)?.getAttribute('href')).toBe(
      PAGE,
    );
  });
});
