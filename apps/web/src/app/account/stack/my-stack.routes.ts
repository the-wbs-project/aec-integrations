import type { Routes } from '@angular/router';

import { notFoundResolver } from '../../not-found/not-found.resolver';
import { myStackOnMatch } from './my-stack-flag';

/**
 * `/account/stack` (AECI-2218), loaded as children so its switch check stays out of the
 * initial bundle (AECI-2474).
 *
 * With My stack off the first child does not match and the second one does: the same
 * component and resolver as the app's `**` route, so the page is the not-found page
 * with a 404, exactly like `/account/nope`. The fallback has to be here. The router
 * does not go back to `**` when no child of a matched empty-path parent matches: it
 * renders the parent with no child, a blank 200.
 */
export default [
  {
    path: '',
    canMatch: [myStackOnMatch],
    loadComponent: () => import('./my-stack-page').then((m) => m.MyStackPage),
  },
  {
    path: '',
    loadComponent: () => import('../../not-found/not-found').then((m) => m.NotFound),
    resolve: { _: notFoundResolver },
  },
] satisfies Routes;
