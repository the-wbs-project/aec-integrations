/**
 * Client for the admin claim offer endpoints (AECI-2428, ADR 0062), used by the
 * vendor page's Claim offers panel. Same-origin requests over the SSR Worker's
 * `/api/*` passthrough carry the session cookie, so `requireAdmin()` decides who
 * may call them. Only ever called from user actions or `afterNextRender`.
 */
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  AdminClaimOffersResponse,
  CreateClaimOfferInput,
  CreateClaimOfferResponse,
  CreateEmailOptOutInput,
  CreateEmailOptOutResponse,
  EraseClaimInvitationDataResponse,
  UpdateClaimOfferResponse,
} from '@aeci/shared';

@Injectable({ providedIn: 'root' })
export class ClaimOffersApi {
  private readonly http = inject(HttpClient);

  list(vendorId: string): Promise<AdminClaimOffersResponse> {
    return firstValueFrom(
      this.http.get<AdminClaimOffersResponse>(
        `/api/admin/vendors/${encodeURIComponent(vendorId)}/claim-offers`,
      ),
    );
  }

  /** The response's `link` is shown once: only the token's hash is stored. */
  create(vendorId: string, body: CreateClaimOfferInput): Promise<CreateClaimOfferResponse> {
    return firstValueFrom(
      this.http.post<CreateClaimOfferResponse>(
        `/api/admin/vendors/${encodeURIComponent(vendorId)}/claim-offers`,
        body,
      ),
    );
  }

  cancel(offerId: string): Promise<UpdateClaimOfferResponse> {
    return firstValueFrom(
      this.http.patch<UpdateClaimOfferResponse>(
        `/api/admin/claim-offers/${encodeURIComponent(offerId)}`,
        { action: 'cancel' },
      ),
    );
  }

  /** Record a reply opt-out. With `claim_offer_id`, a live offer is cancelled with it. */
  recordOptOut(body: CreateEmailOptOutInput): Promise<CreateEmailOptOutResponse> {
    return firstValueFrom(
      this.http.post<CreateEmailOptOutResponse>('/api/admin/email-opt-outs', body),
    );
  }

  /** Delete every claim offer and the opt-out for an address, on the person's request. */
  erase(email: string): Promise<EraseClaimInvitationDataResponse> {
    return firstValueFrom(
      this.http.post<EraseClaimInvitationDataResponse>('/api/admin/claim-offers/erase', {
        email,
      }),
    );
  }
}
