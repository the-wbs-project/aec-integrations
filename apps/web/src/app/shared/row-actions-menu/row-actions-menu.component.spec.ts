/**
 * AECI-2213 — the shared row Actions menu (in `shared/` since AECI-2214). A `BrnPopover` of plain buttons,
 * not an Aria or CDK menu (ADR 0010, amendment 2026-10-16).
 *
 * What these pin: the labelled trigger with `aria-haspopup` / `aria-expanded`; the
 * list of items in order, with no `role="menu"`; focus moving into the menu and staying
 * there (the focus trap); Escape closing it with focus back on the trigger; a pick
 * focusing the trigger before it closes, then emitting the id.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RowActionsMenu, type RowAction } from './row-actions-menu';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

const ACTIONS: readonly RowAction[] = [
  { id: 'change', label: 'Change direction' },
  { id: 'history', label: 'View history' },
  { id: 'remove', label: 'Remove row', destructive: true },
];

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('RowActionsMenu', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  });

  afterEach(() => {
    document.querySelectorAll('.cdk-overlay-container').forEach((el) => el.remove());
    document.querySelectorAll('aec-row-actions-menu').forEach((el) => el.remove());
  });

  function render(
    actions: readonly RowAction[] = ACTIONS,
    extra: Record<string, unknown> = {},
  ): { fixture: ComponentFixture<RowActionsMenu>; picked: string[] } {
    const fixture = TestBed.createComponent(RowActionsMenu);
    fixture.componentRef.setInput('label', 'Actions for Invoices');
    fixture.componentRef.setInput('actions', actions);
    fixture.componentRef.setInput('testId', 'menu');
    for (const [name, value] of Object.entries(extra)) fixture.componentRef.setInput(name, value);
    const picked: string[] = [];
    fixture.componentInstance.picked.subscribe((id) => picked.push(id));
    fixture.detectChanges();
    document.body.appendChild(fixture.nativeElement as HTMLElement);
    return { fixture, picked };
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await flush();
    }
    await fixture.whenStable();
  }

  /** Spartan closes after its 100 ms `closeDelay`. */
  async function closed(fixture: ComponentFixture<unknown>): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settle(fixture);
  }

  /** As a keyboard user opens it: focus on the trigger, then activate it. */
  async function open(fixture: ComponentFixture<unknown>): Promise<void> {
    q('menu-trigger')!.focus();
    q('menu-trigger')!.click();
    await settle(fixture);
  }

  it('is one labelled icon button that announces a popup', () => {
    render();
    const trigger = q('menu-trigger')!;
    expect(trigger.getAttribute('aria-label')).toBe('Actions for Invoices');
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger.textContent?.trim()).toBe('');
    expect(q('menu-menu')).toBeNull();
  });

  it('opens a labelled list of buttons in order, with no role="menu"', async () => {
    const { fixture } = render();
    await open(fixture);
    expect(q('menu-trigger')!.getAttribute('aria-expanded')).toBe('true');
    const menu = q('menu-menu')!;
    expect(menu.getAttribute('aria-label')).toBe('Actions for Invoices');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const items = [...menu.querySelectorAll('button')];
    expect(items.map((b) => b.textContent!.trim())).toEqual([
      'Change direction',
      'View history',
      'Remove row',
    ]);
    expect(items.every((b) => b.getAttribute('tabindex') === null)).toBe(true);
    expect(q('menu-remove')!.className).toContain('--status-error');
  });

  it('moves focus into the menu and keeps it there (focus trap)', async () => {
    const { fixture } = render();
    await open(fixture);
    const panel = q('menu-menu')!.closest('.cdk-overlay-pane')!;
    expect(panel.contains(document.activeElement)).toBe(true);
    // The CDK focus trap's anchors bracket the content, so Tab wraps inside it.
    expect(panel.parentElement!.querySelectorAll('.cdk-focus-trap-anchor').length).toBeGreaterThan(
      0,
    );
  });

  it('closes on Escape and hands focus back to the trigger', async () => {
    const { fixture } = render();
    await open(fixture);
    const item = q('menu-change')!;
    item.focus();
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await closed(fixture);
    expect(q('menu-menu')).toBeNull();
    expect(document.activeElement).toBe(q('menu-trigger'));
  });

  it('focuses the trigger, closes, then emits the picked id', async () => {
    const { fixture, picked } = render();
    await open(fixture);
    q('menu-history')!.click();
    expect(document.activeElement).toBe(q('menu-trigger'));
    expect(picked).toEqual(['history']);
    await closed(fixture);
    expect(q('menu-menu')).toBeNull();
  });

  // AECI-2214: what the admin Products tab needs from the same menu.
  describe('the admin Products tab entries (AECI-2214)', () => {
    const ADMIN: readonly RowAction[] = [
      { id: 'view', label: 'View public page', href: '/products/revit' },
      { id: 'logo', label: 'Change logo…' },
      { id: 'why', label: 'Hidden with the company.', note: true, divided: true },
    ];

    it('takes a visible word on the trigger, with its own id, and keeps the label', () => {
      render(ACTIONS, { triggerText: 'Actions', triggerId: 'row-7-actions' });
      const trigger = q('menu-trigger')!;
      expect(trigger.textContent?.trim()).toBe('Actions');
      expect(trigger.id).toBe('row-7-actions');
      expect(trigger.getAttribute('aria-label')).toBe('Actions for Invoices');
    });

    it('gives each icon trigger an id of its own by default', () => {
      render();
      const first = q('menu-trigger')!.id;
      document.querySelectorAll('aec-row-actions-menu').forEach((el) => el.remove());
      render();
      expect(first).toMatch(/^aec-row-actions-\d+$/);
      expect(q('menu-trigger')!.id).not.toBe(first);
    });

    it('names the overlay pane after the list', async () => {
      const { fixture } = render();
      await open(fixture);
      const pane = q('menu-menu')!.closest('[role="dialog"]');
      expect(pane?.getAttribute('aria-label')).toBe('Actions for Invoices');
    });

    it('renders a link item that opens a new tab, closes the menu and emits nothing', async () => {
      const { fixture, picked } = render(ADMIN);
      await open(fixture);
      const view = q('menu-view') as HTMLAnchorElement;
      expect(view.tagName).toBe('A');
      expect(view.getAttribute('href')).toBe('/products/revit');
      expect(view.getAttribute('target')).toBe('_blank');
      expect(view.getAttribute('rel')).toBe('noopener');
      expect(view.textContent).toContain('opens in a new tab');
      view.addEventListener('click', (e) => e.preventDefault());
      view.click();
      await closed(fixture);
      expect(q('menu-menu')).toBeNull();
      expect(picked).toEqual([]);
    });

    it('renders a note as text, not an item, with a rule above a divided entry', async () => {
      const { fixture } = render(ADMIN);
      await open(fixture);
      const note = q('menu-why')!;
      expect(note.tagName).toBe('P');
      expect(note.closest('li')!.className).toContain('border-t');
      expect(q('menu-logo')!.closest('li')!.className).not.toContain('border-t');
      expect(q('menu-menu')!.querySelectorAll('button').length).toBe(1);
    });
  });
});
