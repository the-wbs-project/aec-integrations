/**
 * Client for the vendor-request endpoints (AECI-128) — the app's first
 * browser-side mutation. Everything else in `apps/web` is read-only
 * (`httpResource` / SSR service-binding fetches); claim & correction submission
 * is the first write, so it goes through `HttpClient.post` here.
 *
 * The SSR Worker proxies `/api/*` to the private API Worker over the service
 * binding, so relative paths work both during SSR and after hydration. POSTs are
 * excluded from the hydration transfer cache (`withHttpTransferCacheOptions({
 * includePostRequests: false })`, `app.config.ts`) and only ever run from a user
 * action, never during render.
 */
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  ClaimFormInput,
  ClaimOfferPeekResponse,
  ClaimTargetResponse,
  ConfirmRequestResponse,
  CorrectionForm,
  ListingRequestInput,
  RequestSubmitResponse,
  RequestTargetType,
} from '@aeci/shared';

/** Addresses a request's target by `(type, slug)` — the form never holds a UUID. */
export interface RequestTargetRef {
  readonly targetType: RequestTargetType;
  readonly slug: string;
}

@Injectable({ providedIn: 'root' })
export class RequestsApi {
  private readonly http = inject(HttpClient);

  submitCorrection(
    target: RequestTargetRef,
    formValue: CorrectionForm,
    /** AECI-1828: the other product of an empty pair; the request records both. */
    pairSlug: string | null = null,
  ): Promise<RequestSubmitResponse> {
    return firstValueFrom(
      this.http.post<RequestSubmitResponse>('/api/requests/correction', {
        ...formValue,
        target_type: target.targetType,
        slug: target.slug,
        ...(pairSlug ? { pair_slug: pairSlug } : {}),
      }),
    );
  }

  /**
   * `ClaimFormInput`: every defaulted key (`body`, the LinkedIn URL) may be left
   * out, as the endpoint allows. `routed_notice_shown` (AECI-1972) is required here
   * so every caller states it: true only when the routed notice was on screen. The
   * API routes the claim to the company's owners only when it is true.
   */
  submitClaim(
    target: RequestTargetRef,
    formValue: ClaimFormInput & { routed_notice_shown: boolean; offer_token?: string },
  ): Promise<RequestSubmitResponse> {
    return firstValueFrom(
      this.http.post<RequestSubmitResponse>('/api/requests/claim', {
        ...formValue,
        target_type: target.targetType,
        slug: target.slug,
      }),
    );
  }

  /** `POST /api/requests/listing` (AECI-1293): a typed-in listing from the claim dialog. */
  submitListing(formValue: ListingRequestInput): Promise<RequestSubmitResponse> {
    return firstValueFrom(
      this.http.post<RequestSubmitResponse>('/api/requests/listing', formValue),
    );
  }

  /**
   * `POST /api/requests/confirm` (AECI-1435): send the claim or listing request the
   * emailed link names. Called only from the confirm button on `/claims/confirm`, never
   * during render, because mail scanners fetch the links they are sent. An unknown
   * token, an expired link or a vanished listing rejects with the API's error envelope.
   */
  confirmRequest(token: string): Promise<ConfirmRequestResponse> {
    return firstValueFrom(
      this.http.post<ConfirmRequestResponse>('/api/requests/confirm', { token }),
    );
  }

  /**
   * `POST /api/claim-offers/peek` (AECI-2428): what the claim offer page shows. Called
   * from the browser after render, never during SSR, so a mail scanner that fetches the
   * link without running scripts stamps nothing. A dead offer is a 200 with
   * `status: 'dead'`.
   */
  peekClaimOffer(token: string): Promise<ClaimOfferPeekResponse> {
    return firstValueFrom(
      this.http.post<ClaimOfferPeekResponse>('/api/claim-offers/peek', { token }),
    );
  }

  /** `POST /api/claim-offers/start` (AECI-2428): the offer page's button. */
  startClaimOffer(token: string): Promise<ClaimOfferPeekResponse> {
    return firstValueFrom(
      this.http.post<ClaimOfferPeekResponse>('/api/claim-offers/start', { token }),
    );
  }

  /**
   * `GET /api/requests/claim-target/:type/:slug` (AECI-1368): the company a claim on
   * this target would land on, and whether it already has an owner seat. `has_seats`
   * true means the form shows the routed notice, and a claim sent with
   * `routed_notice_shown: true` goes to the company's owners first. Read
   * `no-store`, so it reflects a seat granted a moment ago. A missing target rejects
   * with the 404 the claim submit would give.
   */
  getClaimTarget(target: RequestTargetRef): Promise<ClaimTargetResponse> {
    const type = encodeURIComponent(target.targetType);
    const slug = encodeURIComponent(target.slug);
    return firstValueFrom(
      this.http.get<ClaimTargetResponse>(`/api/requests/claim-target/${type}/${slug}`),
    );
  }
}
