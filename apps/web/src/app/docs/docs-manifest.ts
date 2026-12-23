import { InjectionToken, inject } from '@angular/core';

import { MY_STACK_ON } from '../account/stack/my-stack-flag';
import { type DocsManifest, docsManifestFor } from './docs-content';

/**
 * The docs manifest this tier shows (AECI-2661). Every docs component reads this, never
 * the full `DOCS_SECTIONS`, so a page or passage that needs a feature the tier has off is
 * absent from the routes, the sidebar, the home, the section indexes and the pager.
 *
 * It depends on the tier's switch alone, never on the visitor, so it may shape cached HTML
 * (`docs/CACHE_STRATEGY.md` §9 "Per-tier switches rely on it too").
 */
export const DOCS_MANIFEST = new InjectionToken<DocsManifest>('DOCS_MANIFEST', {
  providedIn: 'root',
  factory: () => docsManifestFor(inject(MY_STACK_ON) ? ['my-stack'] : []),
});
