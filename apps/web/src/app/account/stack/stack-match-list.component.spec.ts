/**
 * AECI-2509: the compact match line on a browse row (`docs/MY_STACK_SPEC.md` §13,
 * mock-up 5a).
 *
 * Pins the closed line for one, two and more matches, the in-place expansion that
 * reaches every match with its verification label (so the reader can check the
 * number), "Show fewer", the focus moves, and that each row's open state is its own.
 */
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import type { StackMatch } from '@aeci/shared';

import type { StackFilterScope } from '../../analytics/analytics';
import { StackMatchList } from './stack-match-list';

function match(n: number, agreement: StackMatch['agreement'] = null): StackMatch {
  return {
    product: { id: `p${n}`, name: `Product ${n}`, slug: `product-${n}` },
    agreement,
  };
}

@Component({
  imports: [StackMatchList],
  template: `
    @for (row of rows(); track $index) {
      <aec-stack-match-list [matches]="row" [scope]="scope()" />
    }
  `,
})
class Host {
  readonly rows = signal<readonly (readonly StackMatch[])[]>([]);
  readonly scope = signal<StackFilterScope>('stack');
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function mount(rows: readonly (readonly StackMatch[])[], scope: StackFilterScope = 'stack') {
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.rows.set(rows);
  fixture.componentInstance.scope.set(scope);
  document.body.appendChild(fixture.nativeElement as HTMLElement);
  fixture.detectChanges();
  await fixture.whenStable();
  const root = fixture.nativeElement as HTMLElement;
  const lists = () => [...root.querySelectorAll<HTMLElement>('aec-stack-match-list')];
  const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const toggle = (i = 0) =>
    lists()[i]!.querySelector<HTMLButtonElement>('[data-testid="stack-match-toggle"]')!;
  const click = async (i = 0) => {
    toggle(i).click();
    fixture.detectChanges();
    await fixture.whenStable();
    await settle();
  };
  return { fixture, root, lists, text, toggle, click };
}

beforeEach(() => {
  TestBed.resetTestingModule();
  document.body.innerHTML = '';
});

describe('aec-stack-match-list: closed', () => {
  it('renders nothing for no matches', async () => {
    const t = await mount([[]]);
    expect(t.root.querySelector('[data-testid="stack-match-list"]')).toBeNull();
  });

  it('names one match and offers Details, with no label shown', async () => {
    const t = await mount([[match(1, 'confirmed')]]);
    const el = t.lists()[0]!;
    expect(t.text(el)).toBe('Works with 1 product in your stack Product 1 Details');
    expect(el.querySelector('aec-agreement-badge')).toBeNull();
    expect(t.toggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('joins two matches with "and" and offers Details', async () => {
    const t = await mount([[match(1), match(2)]]);
    expect(t.text(t.lists()[0]!)).toBe(
      'Works with 2 products in your stack Product 1 and Product 2 Details',
    );
  });

  it('names the first two and counts the rest as "and N more"', async () => {
    const t = await mount([[match(1), match(2), match(3), match(4), match(5)]]);
    expect(t.text(t.lists()[0]!)).toBe(
      'Works with 5 products in your stack Product 1, Product 2 and 3 more',
    );
  });

  it('says "in this group" when the count is scoped to a group', async () => {
    const t = await mount([[match(1), match(2), match(3)]], 'group');
    expect(t.text(t.lists()[0]!)).toContain('Works with 3 products in this group');
  });
});

describe('aec-stack-match-list: open', () => {
  it('expands in place to every match with its label, then "Show fewer"', async () => {
    const t = await mount([[match(1, 'confirmed'), match(2, null), match(3, 'single_source')]]);
    await t.click();

    const el = t.lists()[0]!;
    const items = [...el.querySelectorAll('[data-testid="stack-match-full"] li')];
    expect(items.map((li) => li.querySelector('span')?.textContent?.trim())).toEqual([
      'Product 1',
      'Product 2',
      'Product 3',
    ]);
    expect(el.querySelectorAll('aec-agreement-badge')).toHaveLength(3);
    expect(t.text(items[0]!)).toContain('Confirmed by both companies');
    // No flow to agree on reads as AECi's own listing.
    expect(t.text(items[1]!)).toContain('Listed by AEC Integrations');
    expect(t.toggle().textContent?.trim()).toBe('Show fewer');
    expect(t.toggle().getAttribute('aria-expanded')).toBe('true');
    expect(t.toggle().getAttribute('aria-controls')).toBe(
      el.querySelector('[data-testid="stack-match-full"]')!.id,
    );
  });

  it('moves focus to the list on open and back to the button on close', async () => {
    const t = await mount([[match(1), match(2), match(3)]]);
    await t.click();
    expect(document.activeElement).toBe(
      t.lists()[0]!.querySelector('[data-testid="stack-match-full"]'),
    );

    await t.click();
    expect(t.toggle().textContent?.trim()).toBe('and 1 more');
    expect(document.activeElement).toBe(t.toggle());
    expect(t.lists()[0]!.querySelector('aec-agreement-badge')).toBeNull();
  });

  it('opens one row only: each row keeps its own state', async () => {
    const t = await mount([
      [match(1), match(2), match(3)],
      [match(4), match(5), match(6)],
    ]);
    await t.click(1);
    expect(t.lists()[0]!.querySelector('[data-testid="stack-match-full"]')).toBeNull();
    expect(t.lists()[1]!.querySelector('[data-testid="stack-match-full"]')).not.toBeNull();
  });

  it('keeps the buttons above a card link that covers the card', async () => {
    const t = await mount([[match(1), match(2), match(3)]]);
    expect(t.toggle().className).toContain('relative');
    expect(t.toggle().className).toContain('z-10');
    expect(t.toggle().className).toContain('min-h-11');
  });
});
