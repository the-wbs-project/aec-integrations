/**
 * AECI-2380: the product page's links into the extensions and modules help page.
 *
 * A fragment that matches no heading id still loads the page, at the top, with no
 * error anywhere. These tests are what catch a renamed heading or a moved page.
 */
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import { getDocsPageByPath } from '../docs/docs-content';

import {
  ProductRelationHelp,
  RELATION_HELP_LINK_CLASS,
  RELATION_HELP_LINKS_FRAGMENT,
  RELATION_HELP_PATH,
  RELATION_HELP_THROUGH_FRAGMENT,
} from './product-relation-help';

beforeEach(() => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), provideRouter([])],
  });
});

describe('the extensions and modules help page', () => {
  it('is served at the path the product page links', () => {
    expect(getDocsPageByPath(RELATION_HELP_PATH)).toBeDefined();
  });

  it.each([RELATION_HELP_LINKS_FRAGMENT, RELATION_HELP_THROUGH_FRAGMENT])(
    'has a heading with the id %s',
    (fragment) => {
      const ids = getDocsPageByPath(RELATION_HELP_PATH)!.headings.map((h) => h.id);
      expect(ids).toContain(fragment);
    },
  );
});

describe('ProductRelationHelp', () => {
  function render(): HTMLElement {
    const fixture = TestBed.createComponent(ProductRelationHelp);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('reads as one sentence with the link inside it', () => {
    const el = render();
    expect(el.textContent!.replace(/\s+/g, ' ').trim()).toBe('Read how we link products.');
    expect(el.querySelector('a')!.textContent!.trim()).toBe('how we link products');
  });

  it('links the "Two kinds of link" heading in the same tab', () => {
    const link = render().querySelector('a')!;
    expect(link.getAttribute('href')).toBe(`${RELATION_HELP_PATH}#${RELATION_HELP_LINKS_FRAGMENT}`);
    expect(link.hasAttribute('target')).toBe(false);
    expect(link.hasAttribute('rel')).toBe(false);
  });

  // DESIGN.md, the Link Treatment Rule: an in-text link is accent with a permanent
  // underline, and takes no size or weight of its own.
  it('draws the in-text link recipe', () => {
    const link = render().querySelector('a')!;
    for (const cls of RELATION_HELP_LINK_CLASS.split(' ')) {
      expect(link.classList).toContain(cls);
    }
    expect(link.className).not.toMatch(/\btext-t-|\bfont-(semibold|medium|bold)\b/);
  });
});
