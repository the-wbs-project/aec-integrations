/**
 * AECI-941 follow-up: every "Worth a look" suggestion `href` the API builds resolves to a
 * real vendor-portal page. The API builds them with `SUGGESTION_HREFS`, and this spec
 * walks each one through the portal's own route table, so a renamed route fails here
 * instead of shipping a link that lands on a 404.
 *
 * The walk is a plain segment matcher over `VENDOR_ROUTES`: a literal segment matches
 * itself, a `:param` matches any one segment, a `redirectTo` is not a destination, and
 * the match must end on a route that renders a page.
 */
import type { Route, Routes } from '@angular/router';
import { describe, expect, it } from 'vitest';

import { SUGGESTION_HREFS } from '@aeci/shared/api/vendor-performance-rules';

import { VENDOR_ROUTES } from './vendor.routes';

/** The leaf route a path lands on, or null when nothing renders it. */
function resolve(routes: Routes, segments: readonly string[]): Route | null {
  for (const route of routes) {
    const parts = (route.path ?? '').split('/').filter(Boolean);
    if (parts.length > segments.length) continue;
    if (route.pathMatch === 'full' && parts.length !== segments.length) continue;
    const matched = parts.every((p, i) => p.startsWith(':') || p === segments[i]);
    if (!matched) continue;
    const rest = segments.slice(parts.length);
    if (rest.length === 0) {
      if (route.redirectTo !== undefined) continue;
      if (route.loadComponent || route.component) return route;
    }
    if (route.children) {
      const child = resolve(route.children, rest);
      if (child) return child;
    }
  }
  return null;
}

function landOn(href: string): Route | null {
  const [root, ...rest] = href.split('?')[0]!.split('/').filter(Boolean);
  expect(root).toBe('vendor');
  return resolve(VENDOR_ROUTES, rest);
}

describe('suggestion hrefs', () => {
  it('lands the integrations list on its page', () => {
    expect(landOn(SUGGESTION_HREFS.integrations('acme', 'revu'))?.path).toBe('integrations');
  });

  it('lands one integration on its detail page', () => {
    expect(landOn(SUGGESTION_HREFS.integration('acme', 'revu', 'int-1'))?.path).toBe(
      'integrations/:integrationId',
    );
  });

  it('lands "How teams use it" on a facet tab that edits the points', () => {
    const route = landOn(SUGGESTION_HREFS.usefulness('acme', 'revu'));
    // The points live on the Audiences and Phases tabs (AECI-994).
    expect(['audiences', 'phases']).toContain(route?.data?.['facet']);
  });

  it('does not resolve a path the portal has no page for', () => {
    expect(landOn('/vendor/acme/products/revu/usefulness')).toBeNull();
  });
});
