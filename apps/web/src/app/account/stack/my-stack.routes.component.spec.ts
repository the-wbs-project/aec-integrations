/**
 * AECI-2474: `/account/stack` with the tier's switch off is the not-found page.
 *
 * Pins the second child in `my-stack.routes.ts`. Without it the router matches the
 * empty-path parent, finds no child, and renders a blank 200 instead of falling back to
 * `**` (seen live on `pnpm dev:agent`, 2026-12-10). With the switch on, the page loads.
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Analytics } from '../../analytics/analytics';
import { NotFound } from '../../not-found/not-found';
import { MY_STACK_ON } from './my-stack-flag';
import { MyStackPage } from './my-stack-page';

async function navigate(switchOn: boolean) {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([
        { path: 'account/stack', loadChildren: () => import('./my-stack.routes') },
        { path: '**', component: NotFound },
      ]),
      { provide: MY_STACK_ON, useValue: switchOn },
      { provide: Analytics, useValue: new Proxy({}, { get: () => vi.fn() }) },
    ],
  });
  const harness = await RouterTestingHarness.create();
  return harness.navigateByUrl('/account/stack');
}

describe('/account/stack routes (AECI-2474)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('renders the not-found page while the switch is off', async () => {
    expect(await navigate(false)).toBeInstanceOf(NotFound);
  });

  it('renders My stack while the switch is on', async () => {
    expect(await navigate(true)).toBeInstanceOf(MyStackPage);
  });
});
