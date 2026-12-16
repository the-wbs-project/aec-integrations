import { describe, expect, it } from 'vitest';

import {
  hasMarkdownTwin,
  markdownTwinPath,
  markdownTwinSourcePath,
  prefersMarkdown,
} from './markdown-twin';

describe('markdown twin paths (AECI-1433)', () => {
  it.each([
    '/',
    '/about',
    '/methodology',
    '/vendor-program',
    '/legal/terms',
    '/docs',
    '/docs/trust/how-ranking-works',
    '/products',
    '/products/revit',
    '/products/revit/integrations/procore',
    '/vendors/autodesk',
    '/categories',
    '/categories/bim-authoring',
    '/audiences/architecture',
    '/phases/design',
    '/trades/electrical',
  ])('gives the public page %s a copy', (path) => {
    expect(hasMarkdownTwin(path)).toBe(true);
  });

  it.each([
    '/admin',
    '/vendor/autodesk',
    '/account',
    '/auth/login',
    '/search',
    '/products/revit/review',
    '/products/revit/claim',
    '/vendor-program/list-your-product',
    '/updates',
    '/products/',
  ])('gives %s no copy', (path) => {
    expect(hasMarkdownTwin(path)).toBe(false);
  });

  it('maps a page to its copy, and the home page to /index.md', () => {
    expect(markdownTwinPath('/products/revit')).toBe('/products/revit.md');
    expect(markdownTwinPath('/')).toBe('/index.md');
    expect(markdownTwinPath('/admin')).toBeNull();
  });

  it('maps a copy back to its page, only when the page has one', () => {
    expect(markdownTwinSourcePath('/products/revit.md')).toBe('/products/revit');
    expect(markdownTwinSourcePath('/index.md')).toBe('/');
    expect(markdownTwinSourcePath('/docs/vendors/plans.md')).toBe('/docs/vendors/plans');
    expect(markdownTwinSourcePath('/admin.md')).toBeNull();
    expect(markdownTwinSourcePath('/.md')).toBeNull();
    expect(markdownTwinSourcePath('/products/revit')).toBeNull();
  });
});

describe('prefersMarkdown (AECI-1433)', () => {
  it.each([
    'text/markdown',
    'text/markdown, text/html;q=0.9',
    'text/markdown;q=0.9, text/plain;q=0.5',
    'text/html;q=0.5, text/markdown',
  ])('selects Markdown for %s', (accept) => {
    expect(prefersMarkdown(accept)).toBe(true);
  });

  it.each([
    null,
    '',
    '*/*',
    'text/*',
    'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'text/html, text/markdown',
    'text/markdown;q=0.5, text/html',
    'text/markdown;q=0',
  ])('keeps HTML for %s', (accept) => {
    expect(prefersMarkdown(accept)).toBe(false);
  });
});
