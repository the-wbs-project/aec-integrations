import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';

import type { AlgoliaVendorRecord } from '@aeci/shared/algolia-records';

import { SearchVendorCard } from './search-vendor-card';

const baseRecord: AlgoliaVendorRecord = {
  objectID: '00000000-0000-4000-8000-000000010001',
  company_name: 'Procore Technologies',
  company_name_sort: 'procore technologies', // AECI-825 — replica sort key
  slug: 'procore-technologies',
  description: 'Construction software vendor.',
  headquarters: 'Carpinteria, CA',
  founded_year: 2002,
  product_count: 8,
  integration_count: 412,
  logo_url: null,
};

@Component({
  imports: [SearchVendorCard],
  template: `<aec-search-vendor-card [record]="record()" />`,
})
class Host {
  record = signal<AlgoliaVendorRecord>(baseRecord);
}

function setup(initial: AlgoliaVendorRecord = baseRecord) {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(Host);
  fixture.componentInstance.record.set(initial);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('SearchVendorCard', () => {
  it('links the company name to /vendors/:slug', () => {
    const el = setup();
    const link = el.querySelector('a[href="/vendors/procore-technologies"]');
    expect(link?.textContent).toContain('Procore Technologies');
  });

  it('shows headquarters and the integration badge', () => {
    const el = setup();
    expect(el.textContent).toContain('Carpinteria, CA');
    expect(el.textContent).toContain('412');
  });

  it('carries only the /products tile fields: no description, product count or founded year', () => {
    const el = setup();
    expect(el.textContent).not.toContain('2002');
    expect(el.textContent).not.toContain('Products');
    expect(el.querySelector('dl')).toBeNull();
  });

  it('never renders the account label (AECI-1131)', () => {
    // The record carries no plan mirror since AECI-1266, so there is nothing to show.
    const el = setup();
    expect(el.querySelector('aec-vendor-account-badge')).toBeNull();
    expect(el.textContent).not.toContain('Active on AEC Integrations');
    expect(el.textContent).not.toContain('account active');
  });
});

describe('SearchVendorCard surface (AECI-1765)', () => {
  it('is a lifting card in a static hover host, with the link on the company name alone', () => {
    const el = setup();
    const host = el.querySelector('aec-search-vendor-card')!;
    expect(host.classList.contains('group/card')).toBe(true);
    const card = el.querySelector('div')!;
    expect(card.classList.contains('shadow-card')).toBe(true);
    expect(card.classList.contains('motion-safe:group-hover/card:-translate-y-1')).toBe(true);
    const link = el.querySelector('a')!;
    expect(link.textContent?.trim()).toBe('Procore Technologies');
    expect(link.hasAttribute('aria-label')).toBe(false);
    expect(link.classList.contains('after:inset-0')).toBe(true);
    // Headquarters and the count are text outside the link name.
    expect(card.textContent).toContain('Carpinteria, CA');
    expect(card.textContent).toContain('412');
    expect(link.textContent).not.toContain('Carpinteria');
    const title = el.querySelector('h2 > span')!;
    expect(title.classList.contains('text-t-20')).toBe(true);
    expect(title.classList.contains('leading-tight')).toBe(true);
  });
});
