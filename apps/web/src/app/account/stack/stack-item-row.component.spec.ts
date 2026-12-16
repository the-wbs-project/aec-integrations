/**
 * AECI-2510: a saved row on `/account/stack` shows the logo the stack read sends, and the
 * initial tile when it sends none (`docs/MY_STACK_SPEC.md` §6). The read applies the
 * public card's claimed test, so `logo_url: null` is how an unclaimed product arrives.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';

import type { StackItem } from '@aeci/shared';

import { StackItemRow } from './stack-item-row';

function item(product: Partial<StackItem['product']> = {}): StackItem {
  return {
    id: 'item-1',
    group_id: null,
    added_at: '2026-12-01T00:00:00.000Z',
    product: {
      id: 'p-1',
      name: 'Revit',
      slug: 'revit',
      logo_url: null,
      vendor_name: 'Autodesk',
      listed: true,
      ...product,
    },
  };
}

@Component({
  imports: [StackItemRow],
  template: `<ul>
    <li aec-stack-item-row [item]="item()" [groups]="[]"></li>
  </ul>`,
})
class Host {
  readonly item = signal<StackItem>(item());
}

async function render(value: StackItem): Promise<HTMLElement> {
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), provideRouter([])],
  });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.item.set(value);
  fixture.detectChanges();
  await fixture.whenStable();
  return fixture.nativeElement as HTMLElement;
}

describe('StackItemRow logo (AECI-2510)', () => {
  it('shows the logo the stack read sends', async () => {
    const el = await render(item({ logo_url: 'https://logo.example/revit.png' }));
    const img = el.querySelector('aec-logo-or-initial img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('https://logo.example/revit.png');
    // Decorative: the product name is the visible text beside it.
    expect(img!.getAttribute('alt')).toBe('');
    expect(el.querySelector('aec-logo-or-initial span')).toBeNull();
  });

  it('shows the initial tile when the read sends no logo', async () => {
    const el = await render(item({ logo_url: null }));
    expect(el.querySelector('aec-logo-or-initial img')).toBeNull();
    expect(el.querySelector('aec-logo-or-initial span')?.textContent?.trim()).toBe('R');
  });

  it('shows the initial tile for a product that left the catalog', async () => {
    const el = await render(
      item({ slug: null, logo_url: null, vendor_name: null, listed: false, name: 'Gone Tool' }),
    );
    expect(el.querySelector('aec-logo-or-initial img')).toBeNull();
    expect(el.querySelector('aec-logo-or-initial span')?.textContent?.trim()).toBe('G');
    expect(el.querySelector('[data-testid="stack-item-link"]')).toBeNull();
  });
});
