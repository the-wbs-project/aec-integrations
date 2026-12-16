import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { describe, expect, it, vi } from 'vitest';

import type { CategoriesListResponse } from '@aeci/shared';

import { ListingSortSelect } from '../shared/listing-toolbar/listing-sort-select';
import { TaxonomyIndexPage } from './taxonomy-index';

const terms: CategoriesListResponse = {
  data: [
    {
      id: '1',
      slug: 'charlie',
      name: 'Charlie',
      description: null,
      display_order: 0,
      product_count: 5,
    },
    {
      id: '2',
      slug: 'alpha',
      name: 'Alpha',
      description: null,
      display_order: 1,
      product_count: 3,
    },
    {
      id: '3',
      slug: 'bravo',
      name: 'Bravo',
      description: null,
      display_order: 2,
      product_count: 9,
    },
  ],
};

const routes = [
  { path: 'categories', kind: 'category' },
  { path: 'audiences', kind: 'audience' },
  { path: 'phases', kind: 'phase' },
  { path: 'trades', kind: 'trade' },
] as const;

async function setup(url: string) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter(
        routes.map(({ path, kind }) => ({
          path,
          component: TaxonomyIndexPage,
          data: { kind, terms },
        })),
      ),
    ],
  });
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(url, TaxonomyIndexPage);
  const control = harness.routeDebugElement!.query(By.directive(ListingSortSelect))
    .componentInstance as ListingSortSelect;
  const order = () =>
    [...harness.routeNativeElement!.querySelectorAll('ul > li h2 span')].map((element) =>
      element.textContent?.trim(),
    );
  return { harness, control, order, router: TestBed.inject(Router) };
}

describe('taxonomy index URL sort', () => {
  it.each(routes)('restores a products sort on /$path', async ({ path }) => {
    const { control, order } = await setup(`/${path}?sort=products`);
    expect(control.value()).toBe('products');
    expect(order()).toEqual(['Bravo', 'Charlie', 'Alpha']);
  });

  it.each(routes)(
    'uses the correct /$path default for missing or invalid values',
    async ({ path, kind }) => {
      const { harness, control } = await setup(`/${path}`);
      const expected = kind === 'phase' ? 'sequence' : 'name';
      expect(control.value()).toBe(expected);
      await harness.navigateByUrl(`/${path}?sort=invalid`, TaxonomyIndexPage);
      expect(control.value()).toBe(expected);
      if (kind !== 'phase') {
        await harness.navigateByUrl(`/${path}?sort=sequence`, TaxonomyIndexPage);
        expect(control.value()).toBe(expected);
      }
    },
  );

  it('merges a selection, retains scroll, and follows later URL navigations', async () => {
    const { harness, control, order, router } = await setup('/phases?ref=share');
    const navigate = vi.spyOn(router, 'navigate');
    control.sortChange.emit('products');
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(router.url).toBe('/phases?ref=share&sort=products');
    expect(navigate).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: { sort: 'products' },
        queryParamsHandling: 'merge',
        scroll: 'manual',
      }),
    );
    expect(order()).toEqual(['Bravo', 'Charlie', 'Alpha']);

    await harness.navigateByUrl('/phases?ref=share&sort=name', TaxonomyIndexPage);
    expect(control.value()).toBe('name');
    expect(order()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    await harness.navigateByUrl('/phases?ref=share', TaxonomyIndexPage);
    expect(control.value()).toBe('sequence');
    expect(order()).toEqual(['Charlie', 'Alpha', 'Bravo']);

    control.sortChange.emit('invalid');
    expect(router.url).toBe('/phases?ref=share');
  });
});
