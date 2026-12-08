import { Component, afterNextRender, inject, signal } from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { NewTabIcon } from '../shared/new-tab-icon/new-tab-icon';
import { claimPageContext, type ClaimPageContext } from './claim-target.resolver';
import { RequestFormBody } from './request-form-body';

type Entity = 'product' | 'vendor';
type Kind = 'claim' | 'correction';

/**
 * Routed host for the claim & correction forms (AECI-128) at
 * `/products|vendors/:slug/{claim,correction}`. One component renders all four
 * routes, keyed by the static route `data` ({ entity, kind }); the target is
 * addressed by `(entity, slug)` from the route — never a UUID.
 *
 * Thin wrapper: it owns the page chrome (`<title>` + `robots: noindex`, the
 * 7xl canvas and the context rail, AECI-987), and delegates the form to `RequestFormBody`
 * (`variant="page"`). The same body renders inside `RequestDrawer` for the
 * in-place CTA on detail pages — so this route stays as the no-JS / deep-link /
 * SSR fallback. See `docs/adr/0009-signal-forms.md` and `ANGULAR_STYLE_GUIDE.md`
 * §13.
 */
@Component({
  selector: 'aec-request-form',
  imports: [NewTabIcon, RequestFormBody, RouterLink],
  templateUrl: './request-form.html',
})
export class RequestForm {
  private readonly route = inject(ActivatedRoute);
  private readonly titleSvc = inject(Title);
  private readonly metaSvc = inject(Meta);

  protected readonly entity = this.route.snapshot.data['entity'] as Entity;
  protected readonly kind = this.route.snapshot.data['kind'] as Kind;
  protected readonly slug = this.route.snapshot.paramMap.get('slug') ?? '';
  /** AECI-1364: the company the claim names, and the product page it came from,
   *  off the claim route's resolver. Empty on the correction routes (no resolver). */
  protected readonly context: ClaimPageContext = claimPageContext(
    this.entity,
    this.route.snapshot.data['target'],
  );

  /** True once the body reports the request sent. The rail then leaves (AECI-987). */
  protected readonly sent = signal(false);

  /**
   * AECI-2428: the visitor came from a claim offer link that is expired, cancelled or
   * used (`/claims/offer` sends them here with `?invitation=expired`). Read in the
   * browser only: the param is not in the cache key, so SSR must not render it.
   */
  protected readonly invitationExpired = signal(false);
  /** The rail's docs link (AECI-987). Opens a new tab so a half-filled form survives.
   *  The in-text link look with a 44px target, as the claim receipt page (AECI-1807). */
  protected readonly docsLinkClass =
    'mt-2 inline-flex min-h-11 items-center gap-2 text-t-14 font-semibold text-(--accent-primary) ' +
    'underline underline-offset-2 hover:text-(--accent-primary-hover) focus-visible:outline-2 ' +
    'focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';

  constructor() {
    this.titleSvc.setTitle(this.metaTitle());
    // Utility form pages stay out of the index, mirroring the PlaceholderPage
    // they replace.
    this.metaSvc.updateTag({ name: 'robots', content: 'noindex' });
    afterNextRender(() => {
      if (this.route.snapshot.queryParamMap.get('invitation') === 'expired') {
        this.invitationExpired.set(true);
      }
    });
  }

  private metaTitle(): string {
    if (this.kind !== 'claim') {
      return $localize`:@@requests.correction.metaTitle:Suggest a correction · AEC Integrations`;
    }
    // AECI-1364: a claim is on the company, so the title names it once known.
    const company = this.context.company;
    return company
      ? $localize`:@@requests.claim.metaTitle.company:Claim ${company}:company: · AEC Integrations`
      : $localize`:@@requests.claim.metaTitle:Claim your company · AEC Integrations`;
  }
}
