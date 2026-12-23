/**
 * Client for the Stage 2 vendor-portal endpoints (AECI-520 / `/api/vendor/*`),
 * consumed by the vendor dashboard (AECI-522).
 *
 * Like `AdminReviewsApi` / `AccountApi`, these are browser-side reads/mutations
 * over the SSR Worker's `/api/*` passthrough (service binding). The same-origin
 * requests carry the HttpOnly Supabase session cookie automatically, so the API
 * Worker's `requireVendor()` authenticates + authorizes them and scopes every
 * row to the session's `vendor_id` — no vendor id is ever threaded by hand, and
 * the frontend never decides which vendor a user administers. Only ever called
 * from user actions / `afterNextRender`, never during SSR render (the gate + the
 * dashboard payload SSR via `vendorMeResolver`).
 *
 * Provided as a class (not just a function bag) so the dev-only preview
 * (`preview/vendor-dashboard/`) can shadow it with a fixture-backed subclass via
 * DI (`{ provide: VendorApi, useClass: PreviewVendorApi }`) and exercise the same
 * components without a real vendor session.
 */
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import type {
  IntegrationMoveCheckResponse,
  MoveIntegrationRequest,
  MoveIntegrationResponse,
  CreateIntegrationMoveRequest,
  IntegrationMoveRequestResponse,
  ListVendorIntegrationMoveRequestsResponse,
  VendorSharedIntegrationsResponse,
  AddOwnerFlowInput,
  ChangeOwnerFlowInput,
  OwnerFlowHistory,
  OwnerFlowsResponse,
  AcceptLegalVersionRequest,
  AcceptLegalVersionResponse,
  VendorLegalAcceptanceResponse,
  AcceptSeatClaimResponse,
  GetVendorIntegrationThreadsResponse,
  GetVendorThreadByIdResponse,
  ListVendorThreadsResponse,
  VendorThreadListStatus,
  GetVendorThreadResponse,
  VendorThreadResult,
  PostThreadMessage,
  THREAD_ACK_TEXT_VERSION,
  ContestAnchorKind,
  RetireIntegrationResponse,
  ClaimIntegrationResponse,
  CreateVendorIntegrationInput,
  CreateVendorIntegrationResponse,
  CreateSyncServicePairInput,
  CreateSyncServicePairResponse,
  PossibleDuplicatesResponse,
  CreateVendorProductInput,
  CreateVendorProductResponse,
  CreateProductRequestInput,
  CreateProductRequestResponse,
  ListVendorProductRequestsResponse,
  ProductListItem,
  ProductsListResponse,
  CreateVendorClaimInput,
  UpdateVendorIntegrationInput,
  UpdateVendorIntegrationResponse,
  DecideContestInput,
  FileContestProtestInput,
  ReplyContestProtestInput,
  IntegrationLinkKind,
  IntegrationLinkResponse,
  ListVendorContestsResponse,
  SubmitIntegrationContestInput,
  VendorContestResponse,
  ListDataObjectsResponse,
  ListProductVersionsResponse,
  ListVendorIntegrationsResponse,
  ListVendorNotificationsResponse,
  ListVendorHistoryFollowUpResponse,
  ListVendorHistoryResponse,
  VendorHistoryKind,
  NotificationPreferencesResponse,
  CreateSeatInviteResponse,
  ResendSeatInviteResponse,
  ListVendorSeatsResponse,
  TaxonomyResponse,
  UpdateVendorProductInput,
  UpdateVendorProductResponse,
  UpdateVendorProfileInput,
  UpdateVendorProfileResponse,
  UpsertVendorAttestationInput,
  VendorClaimResponse,
  VendorMeResponse,
  VendorProductConnectorsResponse,
  ListVendorDeliveredPairsResponse,
  VendorUpdatesResponse,
  VendorNeedsResponse,
  VendorConnectorStubMappingEditResponse,
  UpdateConnectorStubMappingInput,
  VendorConnectorCatalogResponse,
  AdminConnectorStubState,
  ReviewVendorProfileResponse,
  ReviewVendorProductResponse,
  ReviewVendorProductIntegrationsResponse,
  VendorChecklistResponse,
  VendorProductChecklistResponse,
  CreateRemovalElectionResponse,
  RemovalElectionResponse,
  ListVendorReviewsResponse,
  ReviewReplyStatusFilter,
  VendorReviewResponseResult,
  VendorBillingResponse,
  VendorAgreementAcceptancesResponse,
  UpdateBillingEmailRequest,
  UpdateVendorLegalNameRequest,
  AssignLicenseRequest,
  UpdateLicenseRequest,
  VendorLicenseResponse,
  CreateLicenseReleaseRequest,
  CreateLicenseReleaseRequestResponse,
  ListVendorProposalsResponse,
  AcceptVendorProposalResponse,
  StripeBillingInterval,
  StripeCheckoutRequest,
  StripeRedirectResponse,
  AddStripeLicensesRequest,
  AddStripeLicensesResponse,
  AcceptLicenseGrantInput,
  AcceptLicenseGrantResponse,
  VetoWriteResponse,
  VendorVetoesResponse,
  FileVetoObjectionInput,
  RemovalReasonCode,
  VetoObjectionResponse,
  SubmitPairContestInput,
  PairContestResponse,
  VendorPairContestsResponse,
  DecidePairContestInput,
  FilePairProtestInput,
  ReplyPairProtestInput,
} from '@aeci/shared';

/** The Reviews tab's filter set for {@link VendorApi.listReviews} (AECI-1179). */
export interface VendorReviewsFilters {
  readonly page: number;
  readonly perPage: number;
  /** One owned product. Absent means every owned product (the overview's count). */
  readonly productId?: string;
  readonly replyStatus?: ReviewReplyStatusFilter | null;
}

/** The change-history filter set for {@link VendorApi.listHistory} (AECI-1194).
 *  `from` and `to` are inclusive UTC days, `YYYY-MM-DD`. */
export interface VendorHistoryFilters {
  readonly kind?: VendorHistoryKind;
  readonly from?: string | null;
  readonly to?: string | null;
}

/** The query string both history routes share. Pagination is the JSON route's only. */
function historyParams(filters: VendorHistoryFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.kind && filters.kind !== 'all') params.set('kind', filters.kind);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  return params;
}

/** `GET /api/vendor/history.csv` for the given filters, for a download link
 *  (AECI-1194). Same-origin, so the session cookie rides along. */
export function vendorHistoryCsvUrl(filters: VendorHistoryFilters = {}): string {
  const query = historyParams(filters).toString();
  return query ? `/api/vendor/history.csv?${query}` : '/api/vendor/history.csv';
}

/** The Catalogue tab's filter set for {@link VendorApi.getConnectorCatalog}. */
export interface VendorConnectorCatalogFilters {
  readonly page: number;
  readonly perPage: number;
  readonly state: AdminConnectorStubState | null;
  readonly search: string;
}

/**
 * A complete attestation position, for `PUT /api/vendor/claims/:id/attestation`.
 *
 * **Every field is required, and that is the point.** The wire schema
 * (`UpsertVendorAttestationSchema`) marks `note` and both version stamps
 * `.nullable().optional()`, and the endpoint **replaces** rather than patches —
 * "an omitted `note` or version stamp lands as `null` on the new row". So the
 * natural-looking `upsertAttestation(id, { asserted: false })` does not record a
 * denial; it records a denial **and silently destroys** the note and version
 * stamps the vendor wrote earlier.
 *
 * That is an easy bug to write here specifically, because every neighbouring
 * `/api/vendor/*` write on this dashboard is a PATCH that takes only changed
 * fields (`vendor-profile-form.ts`, `vendor-product-form.ts`). Making the fields
 * required turns the mistake into a compile error instead of a data-loss report.
 * The `satisfies` at the call site keeps it honest against the wire type.
 *
 * Callers should build this through `IntegrationDetailState`'s answer methods
 * (`answerYes` / `answerWithNote`) rather than by hand.
 */
export interface VendorAttestationPosition {
  readonly asserted: boolean;
  readonly note: string | null;
  readonly introduced_version_id: string | null;
  readonly deprecated_version_id: string | null;
}

@Injectable({ providedIn: 'root' })
export class VendorApi {
  protected readonly http = inject(HttpClient);

  /** `GET /api/vendor/me` — the dashboard payload (vendor + owned products +
   *  claim/correction status + seat count). */
  getMe(): Promise<VendorMeResponse> {
    return firstValueFrom(this.http.get<VendorMeResponse>('/api/vendor/me'));
  }

  /** `GET /api/vendor/updates` — the per-scope freshness cursor (AECI-627): seven
   *  revisions plus the server's clock at read, in one D1 round trip and with no
   *  writes. Polled by `VendorLiveSync` (AECI-629), which diffs the revisions
   *  against the last seen and refetches only what moved. Each value is an ISO
   *  string or `null` ("no rows of that kind"), compared as a string. */
  getUpdates(): Promise<VendorUpdatesResponse> {
    return firstValueFrom(this.http.get<VendorUpdatesResponse>('/api/vendor/updates'));
  }

  /** `GET /api/vendor/needs` (AECI-1952): one count per kind of pending work no other
   *  portal read carries, for this seat. The Overview's list and the tab counts read it.
   *  Owner-only kinds are `0` on a member seat. */
  getNeeds(): Promise<VendorNeedsResponse> {
    return firstValueFrom(this.http.get<VendorNeedsResponse>('/api/vendor/needs'));
  }

  /** `GET /api/vendor/seats` — the read-only seat roster. Loaded lazily after
   *  first paint because it needs the Supabase email lookup. */
  getSeats(): Promise<ListVendorSeatsResponse> {
    return firstValueFrom(this.http.get<ListVendorSeatsResponse>('/api/vendor/seats'));
  }

  /** `GET /api/vendor/billing` (AECI-1387, E5.1): the billing account, its licenses
   *  and the products a pool license can go on. Owner seats only (`403` otherwise),
   *  so the Billing tab never calls it for a member seat. */
  getBilling(): Promise<VendorBillingResponse> {
    return firstValueFrom(this.http.get<VendorBillingResponse>('/api/vendor/billing'));
  }

  /** `GET /api/vendor/billing/acceptances`: the agreements the company accepted,
   *  newest first. Owner seats only. */
  getAcceptances(): Promise<VendorAgreementAcceptancesResponse> {
    return firstValueFrom(
      this.http.get<VendorAgreementAcceptancesResponse>('/api/vendor/billing/acceptances'),
    );
  }

  /** `GET /api/vendor/proposals` (AECI-1417): the open product proposals addressed to
   *  the company, oldest first. Owner seats only. */
  listProposals(): Promise<ListVendorProposalsResponse> {
    return firstValueFrom(this.http.get<ListVendorProposalsResponse>('/api/vendor/proposals'));
  }

  /** `POST /api/vendor/proposals/:id/accept` (AECI-1417): create the product exactly as
   *  proposed. The answer names the new product and every value it dropped. */
  acceptProposal(proposalId: string): Promise<AcceptVendorProposalResponse> {
    return firstValueFrom(
      this.http.post<AcceptVendorProposalResponse>(
        `/api/vendor/proposals/${encodeURIComponent(proposalId)}/accept`,
        null,
      ),
    );
  }

  /** `POST /api/vendor/proposals/:id/decline` (AECI-1417): 204, nothing is created. */
  declineProposal(proposalId: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/vendor/proposals/${encodeURIComponent(proposalId)}/decline`, null),
    );
  }

  /** `PUT /api/vendor/billing/email` (E5.3): set the billing email, or clear it with
   *  `null`. The caller re-reads the billing payload rather than trusting an echo. */
  setBillingEmail(email: string | null): Promise<void> {
    const body: UpdateBillingEmailRequest = { billing_email: email };
    return firstValueFrom(this.http.put<unknown>('/api/vendor/billing/email', body)).then(
      () => undefined,
    );
  }

  /** `PUT /api/vendor/billing/legal-name` (AECI-1625): set or clear the company's
   *  legal name. `null` clears it. */
  setLegalName(legalName: string | null): Promise<void> {
    const body: UpdateVendorLegalNameRequest = { legal_name: legalName };
    return firstValueFrom(this.http.put<unknown>('/api/vendor/billing/legal-name', body)).then(
      () => undefined,
    );
  }

  /** `POST /api/vendor/billing/checkout` (AECI-1501, E9.3): a Stripe Checkout Session
   *  for a new subscription. The caller sends the browser to `url`. */
  startCheckout(
    quantity: number,
    interval: StripeBillingInterval,
    signerTitle: string,
    unusedAcknowledged?: number,
  ): Promise<StripeRedirectResponse> {
    const body: StripeCheckoutRequest = {
      quantity,
      interval,
      signer_title: signerTitle,
      // AECI-1865: the unused count the owner accepted, sent only when above zero.
      ...(unusedAcknowledged ? { unused_acknowledged: unusedAcknowledged } : {}),
    };
    return firstValueFrom(
      this.http.post<StripeRedirectResponse>('/api/vendor/billing/checkout', body),
    );
  }

  /** `POST /api/vendor/billing/licenses/add` (E9.3): raise the subscription's quantity.
   *  The licenses land with the webhook, so the caller re-reads billing until they do. */
  addStripeLicenses(
    quantity: number,
    unusedAcknowledged?: number,
  ): Promise<AddStripeLicensesResponse> {
    const body: AddStripeLicensesRequest = {
      quantity,
      ...(unusedAcknowledged ? { unused_acknowledged: unusedAcknowledged } : {}),
    };
    return firstValueFrom(
      this.http.post<AddStripeLicensesResponse>('/api/vendor/billing/licenses/add', body),
    );
  }

  /** `POST /api/vendor/billing/portal` (E9.3): a Stripe Customer Portal session. */
  openBillingPortal(): Promise<StripeRedirectResponse> {
    return firstValueFrom(
      this.http.post<StripeRedirectResponse>('/api/vendor/billing/portal', null),
    );
  }

  /** `POST /api/vendor/license-grants/:id/accept` (AECI-1615): an owner seat accepts a
   *  granted subscription. The licenses exist once it answers, so the caller re-reads
   *  billing. `409 LICENSE_GRANT_VERSION_CHANGED` and `422 LICENSE_GRANT_NOT_PENDING`
   *  mean this tab is out of date. */
  acceptLicenseGrant(
    grantId: string,
    body: AcceptLicenseGrantInput,
  ): Promise<AcceptLicenseGrantResponse> {
    return firstValueFrom(
      this.http.post<AcceptLicenseGrantResponse>(
        `/api/vendor/license-grants/${encodeURIComponent(grantId)}/accept`,
        body,
      ),
    );
  }

  /** `GET /api/vendor/legal-acceptance` (AECI-1677): what this session must or may accept
   *  on the acceptance screen. Any seat. */
  getLegalAcceptance(): Promise<VendorLegalAcceptanceResponse> {
    return firstValueFrom(
      this.http.get<VendorLegalAcceptanceResponse>('/api/vendor/legal-acceptance'),
    );
  }

  /** `POST /api/vendor/legal-acceptance` (AECI-1677): an owner seat accepts one pending
   *  version. `422 LEGAL_ACCEPTANCE_NOT_PENDING` means this tab is out of date. */
  acceptLegalVersion(body: AcceptLegalVersionRequest): Promise<AcceptLegalVersionResponse> {
    return firstValueFrom(
      this.http.post<AcceptLegalVersionResponse>('/api/vendor/legal-acceptance', body),
    );
  }

  /** `POST /api/vendor/licenses/:id/assign` (AECI-1388, E5.2): put a pool license on
   *  one of the vendor's products. The answer carries the license only, so the caller
   *  re-reads billing (`assignable_products` moved) and `/me` (the product's plan). */
  assignLicense(licenseId: string, productId: string): Promise<VendorLicenseResponse> {
    const body: AssignLicenseRequest = { product_id: productId };
    return firstValueFrom(
      this.http.post<VendorLicenseResponse>(
        `/api/vendor/licenses/${encodeURIComponent(licenseId)}/assign`,
        body,
      ),
    );
  }

  /** `PATCH /api/vendor/licenses/:id` (AECI-1388, E5.2): set or clear the
   *  release-at-renewal flag (decision 11). */
  setReleaseAtRenewal(licenseId: string, release: boolean): Promise<VendorLicenseResponse> {
    const body: UpdateLicenseRequest = { release_at_renewal: release };
    return firstValueFrom(
      this.http.patch<VendorLicenseResponse>(
        `/api/vendor/licenses/${encodeURIComponent(licenseId)}`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/licenses/:id/release-request` (AECI-1373): ask AECi to take a
   *  live license off its product before renewal. `201 { request }`. */
  requestLicenseRelease(
    licenseId: string,
    reason: string,
  ): Promise<CreateLicenseReleaseRequestResponse> {
    const body: CreateLicenseReleaseRequest = { reason };
    return firstValueFrom(
      this.http.post<CreateLicenseReleaseRequestResponse>(
        `/api/vendor/licenses/${encodeURIComponent(licenseId)}/release-request`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/seats/invites` — invite a colleague (AECI-664 / §11a).
   *  Owner-only server-side; any address is accepted (§11a.3 dropped the domain
   *  gate). A refusal is an `ApiError` the caller renders, never something this
   *  client pre-empts. */
  inviteSeat(email: string): Promise<CreateSeatInviteResponse> {
    return firstValueFrom(
      this.http.post<CreateSeatInviteResponse>('/api/vendor/seats/invites', { email }),
    );
  }

  /** `POST /api/vendor/seats/invites/:id/resend` — mail a pending invite again
   *  (AECI-927 / §11a.9). Same token, refreshed expiry. Owner-only server-side,
   *  and refused with a 429 inside the per-invite cooldown or a 422 once the
   *  lifetime send cap is reached — both rendered by the caller. */
  resendInvite(inviteId: string): Promise<ResendSeatInviteResponse> {
    return firstValueFrom(
      this.http.post<ResendSeatInviteResponse>(
        `/api/vendor/seats/invites/${inviteId}/resend`,
        // No body: the invite is named by the path and everything else is server
        // policy. `HttpClient.post` requires the argument, so it is an explicit
        // `null` rather than an empty object that implies a shape.
        null,
      ),
    );
  }

  /** `DELETE /api/vendor/seats/invites/:id` — revoke a pending invite (204). */
  revokeInvite(inviteId: string): Promise<void> {
    return firstValueFrom(this.http.delete<void>(`/api/vendor/seats/invites/${inviteId}`));
  }

  /** `POST /api/vendor/seats/claims/:id/accept` (AECI-1368): an owner accepts a claim
   *  routed to their company. 201 with the seat invite issued to the claimant. */
  acceptSeatClaim(claimId: string): Promise<AcceptSeatClaimResponse> {
    return firstValueFrom(
      this.http.post<AcceptSeatClaimResponse>(`/api/vendor/seats/claims/${claimId}/accept`, null),
    );
  }

  /** `POST /api/vendor/seats/claims/:id/decline` (AECI-1368): an owner declines it.
   *  204; the claimant gets the neutral claim-rejected email. */
  declineSeatClaim(claimId: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/vendor/seats/claims/${claimId}/decline`, null),
    );
  }

  /** `DELETE /api/vendor/seats/:userId` — remove a colleague's seat (204). */
  removeSeat(userId: string): Promise<void> {
    return firstValueFrom(this.http.delete<void>(`/api/vendor/seats/${userId}`));
  }

  /** `PATCH /api/vendor/profile` — edit own vendor content within guard-rails.
   *  Send only changed fields (the endpoint requires ≥1). Echoes post-edit
   *  state. */
  updateProfile(input: UpdateVendorProfileInput): Promise<UpdateVendorProfileResponse> {
    return firstValueFrom(
      this.http.patch<UpdateVendorProfileResponse>('/api/vendor/profile', input),
    );
  }

  /** `PATCH /api/vendor/products/:id` — edit an owned product within guard-rails.
   *  Taxonomy arrays are full-set replacement. Echoes post-edit state. */
  updateProduct(id: string, input: UpdateVendorProductInput): Promise<UpdateVendorProductResponse> {
    return firstValueFrom(
      this.http.patch<UpdateVendorProductResponse>(
        `/api/vendor/products/${encodeURIComponent(id)}`,
        input,
      ),
    );
  }

  /** `GET /api/vendor/checklist` (AECI-1217, `STAGE_2_PAID_TIERS_SPEC.md` §13.10):
   *  the vendor-level steps, plus one score per owned product for the Products
   *  list. A read, never rate-limited. */
  getChecklist(): Promise<VendorChecklistResponse> {
    return firstValueFrom(this.http.get<VendorChecklistResponse>('/api/vendor/checklist'));
  }

  /** `GET /api/vendor/products/:id/checklist` (AECI-1217): one owned product's
   *  steps and score. */
  getProductChecklist(productId: string): Promise<VendorProductChecklistResponse> {
    return firstValueFrom(
      this.http.get<VendorProductChecklistResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/checklist`,
      ),
    );
  }

  /** `GET /api/vendor/products/:id/removal-election` (AECI-1618): the owner seat's window. */
  getRemovalElection(productId: string): Promise<RemovalElectionResponse> {
    return firstValueFrom(
      this.http.get<RemovalElectionResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/removal-election`,
      ),
    );
  }

  /** `POST /api/vendor/products/:id/removal-election` (AECI-1618): blanks every eligible field. */
  createRemovalElection(productId: string): Promise<CreateRemovalElectionResponse> {
    return firstValueFrom(
      this.http.post<CreateRemovalElectionResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/removal-election`,
        {},
      ),
    );
  }

  /** `POST /api/vendor/profile/review` (AECI-1216, §13.8): "Looks right" on the
   *  company details. Stamps `last_reviewed_at`. Free on every plan. The body is
   *  `.strict()` server-side, so this sends an empty object and nothing else. */
  reviewProfile(): Promise<ReviewVendorProfileResponse> {
    return firstValueFrom(
      this.http.post<ReviewVendorProfileResponse>('/api/vendor/profile/review', {}),
    );
  }

  /** `POST /api/vendor/products/:id/review` (AECI-1216): "Looks right" on one
   *  product's details. */
  reviewProduct(productId: string): Promise<ReviewVendorProductResponse> {
    return firstValueFrom(
      this.http.post<ReviewVendorProductResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/review`,
        {},
      ),
    );
  }

  /** `POST /api/vendor/products/:id/integrations/review` (AECI-1216, §13.9):
   *  "Looks right" on one product's integration list. */
  reviewProductIntegrations(productId: string): Promise<ReviewVendorProductIntegrationsResponse> {
    return firstValueFrom(
      this.http.post<ReviewVendorProductIntegrationsResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/integrations/review`,
        {},
      ),
    );
  }

  /** `GET /api/taxonomy` — the full category/audience/phase vocabulary (with
   *  live counts) that powers the product editor's "assign existing term"
   *  pickers. A public read; vendors assign existing terms only (an unknown slug
   *  is a 400 server-side). */
  getTaxonomy(): Promise<TaxonomyResponse> {
    return firstValueFrom(this.http.get<TaxonomyResponse>('/api/taxonomy'));
  }

  // ─── Attestations (AECI-301 API, AECI-606 tab) ─────────────────────────────

  /** `GET /api/vendor/integrations` — every integration touching a product the
   *  caller owns, with its claims, each claim's computed `agreement`, the
   *  counterparty's position, and which slots are the caller's. Unpaginated
   *  (bounded by the vendor's own catalog) and **not** capability-gated: a
   *  vendor without active account access gets a real surface it cannot yet write to. */
  getIntegrations(): Promise<ListVendorIntegrationsResponse> {
    return firstValueFrom(
      this.http.get<ListVendorIntegrationsResponse>('/api/vendor/integrations'),
    );
  }

  /** `GET /api/vendor/data-objects` — the closed `data_object` vocabulary, in
   *  the vocabulary (`display_order`) order the claim lanes use. `data_object`
   *  is find-only server-side, so the picker offers this list rather than a text
   *  input (AECI-606 / §5.2). The picker itself re-sorts alphabetically by label
   *  — see `dataOptions` in `integration-detail/integration-shared-data.ts`. */
  getDataObjects(): Promise<ListDataObjectsResponse> {
    return firstValueFrom(this.http.get<ListDataObjectsResponse>('/api/vendor/data-objects'));
  }

  /** `GET /api/vendor/products/:id/versions` — an owned product's release
   *  labels, for the optional version stamps on an attestation. Only the
   *  caller's own endpoint product's versions may stamp a slot (§8.2), so this
   *  is never called for the counterpart product. */
  listProductVersions(productId: string): Promise<ListProductVersionsResponse> {
    return firstValueFrom(
      this.http.get<ListProductVersionsResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/versions`,
      ),
    );
  }

  /** `GET /api/vendor/products/:id/connectors` — the connectors that deliver
   *  or reach an owned product, grouped per connector (AECI-1013). Read-only and
   *  outside the live cursor, so it is fetched once per product and never
   *  polled. */
  listProductConnectors(productId: string): Promise<VendorProductConnectorsResponse> {
    return firstValueFrom(
      this.http.get<VendorProductConnectorsResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/connectors`,
      ),
    );
  }

  /** `GET /api/vendor/products/:id/shared-integrations` (AECI-2345, §14.7b): a module's
   *  "Through {platform}" lane and the rows a direct row hid. With `staged`, also the
   *  rows that list would add and drop. Read-only, outside the live cursor. */
  getSharedIntegrations(
    productId: string,
    staged?: readonly string[],
  ): Promise<VendorSharedIntegrationsResponse> {
    const options = staged ? { params: { data_object_slugs: staged.join(',') } } : {};
    return firstValueFrom(
      this.http.get<VendorSharedIntegrationsResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/shared-integrations`,
        options,
      ),
    );
  }

  /** `GET /api/vendor/products/:id/delivered-pairs` (AECI-2045): on a Sync Service
   *  product, the live pairs recorded as delivered through it whose owner is not the
   *  caller. Read-only, outside the live cursor, fetched when the tab mounts. */
  listDeliveredPairs(productId: string): Promise<ListVendorDeliveredPairsResponse> {
    return firstValueFrom(
      this.http.get<ListVendorDeliveredPairsResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/delivered-pairs`,
      ),
    );
  }

  /** `GET /api/vendor/products/:id/connector-catalog` — the connector catalogue
   *  seat's own catalogue (AECI-1083): one page of listings with their mappings,
   *  plus the catalogue's summary. Inside the live cursor as the `catalogue` scope,
   *  so the Catalogue tab re-reads its open page when that scope moves. */
  getConnectorCatalog(
    productId: string,
    filters: VendorConnectorCatalogFilters,
  ): Promise<VendorConnectorCatalogResponse> {
    const params = new URLSearchParams({
      page: String(filters.page),
      perPage: String(filters.perPage),
    });
    if (filters.state) params.set('state', filters.state);
    const search = filters.search.trim();
    if (search) params.set('search', search);
    return firstValueFrom(
      this.http.get<VendorConnectorCatalogResponse>(
        `/api/vendor/products/${encodeURIComponent(productId)}/connector-catalog?${params}`,
      ),
    );
  }

  /** `PATCH /api/vendor/connector-stub-mappings/:id` (AECI-724) — the seat's edit of
   *  one mapping. Answers in the vendor mapping shape (AECI-1127), the same one the
   *  catalogue read ships, so the echo splices in as is. `409 CATALOG_REVIEW_MANAGED` when
   *  AECi took the catalogue back, `409 MAPPING_CONFLICT` on a duplicate. */
  updateConnectorMapping(
    mappingId: string,
    input: UpdateConnectorStubMappingInput,
  ): Promise<VendorConnectorStubMappingEditResponse> {
    return firstValueFrom(
      this.http.patch<VendorConnectorStubMappingEditResponse>(
        `/api/vendor/connector-stub-mappings/${encodeURIComponent(mappingId)}`,
        input,
      ),
    );
  }

  /** `POST /api/vendor/claims` — create a claim **and** the caller's affirming
   *  attestation, in one batch. There is no `asserted` field: creating a claim
   *  IS affirming it. Returns 201 with the claim, agreement included.
   *
   *  A duplicate identity is a `400` carrying `details.claim_id` — the existing
   *  id, so the UI can route the vendor to that lane instead of dead-ending. */
  createClaim(input: CreateVendorClaimInput): Promise<VendorClaimResponse> {
    return firstValueFrom(this.http.post<VendorClaimResponse>('/api/vendor/claims', input));
  }

  /** `PUT /api/vendor/claims/:id/attestation` — state a position.
   *
   *  **Replaces, does not patch.** See `VendorAttestationPosition`: the whole
   *  position goes on every call, or the omitted parts are erased. */
  upsertAttestation(
    claimId: string,
    position: VendorAttestationPosition,
    contextProductId?: string | null,
  ): Promise<VendorClaimResponse> {
    // `context_product_id` frames the echoed claim only (AECI-666); it is not part
    // of the stored position, so it rides the wire body without joining
    // `VendorAttestationPosition`.
    const body = {
      ...position,
      context_product_id: contextProductId ?? null,
    } satisfies UpsertVendorAttestationInput;
    return firstValueFrom(
      this.http.put<VendorClaimResponse>(
        `/api/vendor/claims/${encodeURIComponent(claimId)}/attestation`,
        body,
      ),
    );
  }

  /** `DELETE /api/vendor/claims/:id/attestation` — withdraw the caller's own
   *  position. Retracts only rows this vendor wrote, never a co-owner's. `204`
   *  with no body, so the caller re-reads rather than reconstructing: the
   *  response carries no recomputed `agreement`, and the counterparty view is a
   *  lossy reduction that cannot be inverted (a third voter would be invisible).
   *  Nothing to retract is a `404`, deliberately not an idempotent `204`. */
  retractAttestation(claimId: string): Promise<void> {
    return firstValueFrom(
      this.http.delete<void>(`/api/vendor/claims/${encodeURIComponent(claimId)}/attestation`),
    );
  }

  /** `DELETE /api/vendor/claims/:id` — delete a row this vendor added (AECI-1245).
   *  `204`. A `409 CLAIM_NOT_DELETABLE` means another company or AECi has a live
   *  answer on it, so only the caller's own answer can still be withdrawn. */
  deleteClaim(claimId: string): Promise<void> {
    return firstValueFrom(
      this.http.delete<void>(`/api/vendor/claims/${encodeURIComponent(claimId)}`),
    );
  }

  /** `GET /api/vendor/notifications` — the last 90 days of detector nudges the
   *  §7 sweep emailed this vendor, read from the `audit_log` ledger. A
   *  historical record of what was sent, not live state. */
  getNotifications(): Promise<ListVendorNotificationsResponse> {
    return firstValueFrom(
      this.http.get<ListVendorNotificationsResponse>('/api/vendor/notifications'),
    );
  }

  /** `GET /api/vendor/history` — the vendor's change history, newest first
   *  (AECI-1194). Never gated: every plan sees what AECi changed. The CSV twin is
   *  {@link vendorHistoryCsvUrl}. */
  listHistory(
    page: number,
    perPage: number,
    filters: VendorHistoryFilters = {},
  ): Promise<ListVendorHistoryResponse> {
    const params = historyParams(filters);
    params.set('page', String(page));
    params.set('perPage', String(perPage));
    return firstValueFrom(
      this.http.get<ListVendorHistoryResponse>(`/api/vendor/history?${params}`),
    );
  }

  /** `GET /api/vendor/history/follow-up` — the search follow-up of one history
   *  page, keyed by the page's audit ids (AECI-1160). One read per page, never one
   *  per row. The API takes up to `VENDOR_HISTORY_FOLLOW_UP_MAX_IDS` ids. */
  getHistoryFollowUp(auditIds: readonly string[]): Promise<ListVendorHistoryFollowUpResponse> {
    const ids = auditIds.map(encodeURIComponent).join(',');
    return firstValueFrom(
      this.http.get<ListVendorHistoryFollowUpResponse>(`/api/vendor/history/follow-up?ids=${ids}`),
    );
  }

  /** `GET /api/vendor/notification-preferences` — the caller's OWN seat's nudge
   *  mute (AECI-1204). Per seat, not per vendor. A read that creates nothing. */
  getNotificationPreferences(): Promise<NotificationPreferencesResponse> {
    return firstValueFrom(
      this.http.get<NotificationPreferencesResponse>('/api/vendor/notification-preferences'),
    );
  }

  /** `PUT /api/vendor/notification-preferences` — mute or unmute the daily reminder
   *  digest for the caller's own seat. The server reads the seat from the session;
   *  no id is sent. Returns the state as stored. */
  updateNotificationPreferences(nudgesMuted: boolean): Promise<NotificationPreferencesResponse> {
    return firstValueFrom(
      this.http.put<NotificationPreferencesResponse>('/api/vendor/notification-preferences', {
        nudges_muted: nudgesMuted,
      }),
    );
  }

  // ─── Field contests (AECI-1008 / §11b) ──────────────────────────────────────

  /** `GET /api/vendor/contests` — what this vendor submitted and what routes to
   *  it as an integration's owner. Newest first, 100 per list. Seat-gated only.
   *
   *  `integrationId` (AECI-1153) narrows both lists to one anchor row, in either
   *  table, for the integration detail page's Change requests. An unknown or
   *  foreign id answers two empty lists, never a 404. Omitted, the list is
   *  vendor-wide, as the Messages tab reads it. */
  getContests(integrationId?: string): Promise<ListVendorContestsResponse> {
    const options = integrationId ? { params: { integration_id: integrationId } } : {};
    return firstValueFrom(
      this.http.get<ListVendorContestsResponse>('/api/vendor/contests', options),
    );
  }

  /** `POST /api/vendor/integrations/:id/contests` — contest one field (201).
   *  `proposed_value` is in wire form: `direction` caller-relative, `owner` a
   *  vendor id or `null`. The id may be a connector-evidenced pair's (AECI-1092): the
   *  server finds the table, as it does for the claim and the edit. `anchor` is only
   *  what the caller knows about the row; it does not change the request. */
  submitContest(
    integrationId: string,
    body: SubmitIntegrationContestInput,
    _anchor: ContestAnchorKind = 'integration',
  ): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/contests`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/integrations/:id/retire` (AECI-1010) — the owner withdraws a
   *  claimed integration from the public site. A retired row is
   *  `409 INTEGRATION_RETIRED`. Open contests on it close as withdrawn. */
  retireIntegration(integrationId: string): Promise<RetireIntegrationResponse> {
    return firstValueFrom(
      this.http.post<RetireIntegrationResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/retire`,
        null,
      ),
    );
  }

  /** `POST /api/vendor/integrations/:id/restore` (AECI-1010) — the owner brings a
   *  retired integration back. A live row is `409 INTEGRATION_NOT_RETIRED`. */
  restoreIntegration(integrationId: string): Promise<RetireIntegrationResponse> {
    return firstValueFrom(
      this.http.post<RetireIntegrationResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/restore`,
        null,
      ),
    );
  }

  /** `POST /api/vendor/contests/:id/withdraw` — the submitter withdraws an open
   *  contest. A closed one is `409 CONTEST_NOT_OPEN`. */
  withdrawContest(contestId: string): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/contests/${encodeURIComponent(contestId)}/withdraw`,
        null,
      ),
    );
  }

  // ─── Private row threads (AECI-1539 / `STAGE_2_ATTESTATIONS_SPEC.md` §15) ──

  /** `GET /api/vendor/claims/:claimId/thread` — the row's thread, `null` before the
   *  first message. Opening it marks it read for this seat (§15.8). */
  getThread(claimId: string): Promise<GetVendorThreadResponse> {
    return firstValueFrom(this.http.get<GetVendorThreadResponse>(threadPath(claimId)));
  }

  /** `GET /api/vendor/integrations/:id/threads` — a summary of every thread on the
   *  integration's rows, with no text. One read per page, and it marks nothing read
   *  (AECI-1546). */
  getIntegrationThreads(integrationId: string): Promise<GetVendorIntegrationThreadsResponse> {
    return firstValueFrom(
      this.http.get<GetVendorIntegrationThreadsResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/threads`,
      ),
    );
  }

  /** `GET /api/vendor/threads/:threadId` (AECI-1548) — one thread by its id, for
   *  its permanent page. Its row may be gone. `can_write` says whether the claim
   *  write routes would accept a post here (AECI-1551). */
  getThreadById(threadId: string): Promise<GetVendorThreadByIdResponse> {
    return firstValueFrom(
      this.http.get<GetVendorThreadByIdResponse>(
        `/api/vendor/threads/${encodeURIComponent(threadId)}`,
      ),
    );
  }

  /** `GET /api/vendor/threads` (AECI-1551) — one page of every thread the company
   *  is on, newest activity first. No text, and it marks nothing read. */
  listThreads(
    page: number,
    perPage: number,
    status: VendorThreadListStatus = 'all',
  ): Promise<ListVendorThreadsResponse> {
    const params = new URLSearchParams({ page: String(page), perPage: String(perPage) });
    if (status !== 'all') params.set('status', status);
    return firstValueFrom(
      this.http.get<ListVendorThreadsResponse>(`/api/vendor/threads?${params}`),
    );
  }

  /** `POST …/thread/messages` — post a plain-text message. The first one creates
   *  the thread (201). */
  postThreadMessage(
    claimId: string,
    body: string,
    acknowledgmentVersion?: typeof THREAD_ACK_TEXT_VERSION,
  ): Promise<VendorThreadResult> {
    // The first post to a company on an integration carries the acknowledgment
    // (AECI-1616). Without one on record the server answers `409 THREAD_ACK_REQUIRED`.
    const payload: PostThreadMessage =
      acknowledgmentVersion === undefined
        ? { body }
        : { body, acknowledgment_version: acknowledgmentVersion };
    return firstValueFrom(
      this.http.post<VendorThreadResult>(`${threadPath(claimId)}/messages`, payload),
    );
  }

  /** `DELETE …/thread/messages/:messageId` — soft-delete the caller's own message. */
  deleteThreadMessage(claimId: string, messageId: string): Promise<VendorThreadResult> {
    return firstValueFrom(
      this.http.delete<VendorThreadResult>(
        `${threadPath(claimId)}/messages/${encodeURIComponent(messageId)}`,
      ),
    );
  }

  /** `POST …/thread/help` — ask AEC Integrations to look. A second ask is a no-op. */
  requestThreadHelp(claimId: string): Promise<VendorThreadResult> {
    return firstValueFrom(this.http.post<VendorThreadResult>(`${threadPath(claimId)}/help`, {}));
  }

  // ─── Protests to AECi (AECI-1009 / §11b.12) ────────────────────────────────

  /** `POST /api/vendor/contests/:id/protest` — the submitter asks AECi to review
   *  an owner decline, or 30 days of the owner's silence. AECi's answer is advice. */
  fileContestProtest(
    contestId: string,
    body: FileContestProtestInput,
  ): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/contests/${encodeURIComponent(contestId)}/protest`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/contests/:id/protest/reply` — the owner replies, once,
   *  before the due date. */
  replyContestProtest(
    contestId: string,
    body: ReplyContestProtestInput,
  ): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/contests/${encodeURIComponent(contestId)}/protest/reply`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/contests/:id/protest/withdraw` — the submitter withdraws an
   *  open protest. No cooldown, and the contest cannot be protested again. */
  withdrawContestProtest(contestId: string): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/contests/${encodeURIComponent(contestId)}/protest/withdraw`,
        null,
      ),
    );
  }

  // ─── Integration ownership (AECI-1005 claim / AECI-1006 edit) ───────────────

  /** `POST /api/vendor/integrations/:id/claim` — the recorded owner takes the row
   *  (200). No body. From then on promote writes nothing to it. */
  // ── AECI-2039: the owner maintains a Sync Service pair's flows ────────────
  // `direction` is framed against the row's `product_a`, as `OwnedFlow` is.

  /** `POST /api/vendor/owned-integrations/:id/flows` — add a flow, which confirms it. */
  addOwnerFlow(integrationId: string, body: AddOwnerFlowInput): Promise<OwnerFlowsResponse> {
    return firstValueFrom(
      this.http.post<OwnerFlowsResponse>(
        `/api/vendor/owned-integrations/${encodeURIComponent(integrationId)}/flows`,
        body,
      ),
    );
  }

  /** `PUT /api/vendor/owned-flows/:claimId/answer` — Yes confirms, No removes it. */
  setOwnerFlowAnswer(claimId: string, asserted: boolean): Promise<OwnerFlowsResponse> {
    return firstValueFrom(
      this.http.put<OwnerFlowsResponse>(
        `/api/vendor/owned-flows/${encodeURIComponent(claimId)}/answer`,
        { asserted },
      ),
    );
  }

  /** `DELETE /api/vendor/owned-flows/:claimId/answer` — clear the owner's answer.
   *  No portal caller since AECI-2213; kept for the route's API clients and tests. */
  clearOwnerFlowAnswer(claimId: string): Promise<void> {
    return firstValueFrom(
      this.http.delete<void>(`/api/vendor/owned-flows/${encodeURIComponent(claimId)}/answer`),
    );
  }

  /** `GET /api/vendor/owned-integrations/:id/flows/history?data_object=` — one data
   *  type's history on the row, newest first (AECI-2213). */
  getOwnerFlowHistory(integrationId: string, dataObject: string): Promise<OwnerFlowHistory> {
    return firstValueFrom(
      this.http.get<OwnerFlowHistory>(
        `/api/vendor/owned-integrations/${encodeURIComponent(integrationId)}/flows/history`,
        { params: { data_object: dataObject } },
      ),
    );
  }

  /** `PATCH /api/vendor/owned-flows/:claimId` — change a flow's direction. */
  changeOwnerFlow(claimId: string, body: ChangeOwnerFlowInput): Promise<OwnerFlowsResponse> {
    return firstValueFrom(
      this.http.patch<OwnerFlowsResponse>(
        `/api/vendor/owned-flows/${encodeURIComponent(claimId)}`,
        body,
      ),
    );
  }

  /** `GET /api/vendor/integrations/:id/move-check` (AECI-2447, §4.9.6). The move's
   *  status check. With no products it answers the row's own facts (the wizard's
   *  step 1). A read: never rate limited. */
  moveCheck(
    integrationId: string,
    proposal?: { from_product_id: string; to_product_id: string },
  ): Promise<IntegrationMoveCheckResponse> {
    const params = new URLSearchParams();
    if (proposal) {
      params.set('from_product_id', proposal.from_product_id);
      params.set('to_product_id', proposal.to_product_id);
    }
    const query = params.toString();
    return firstValueFrom(
      this.http.get<IntegrationMoveCheckResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/move-check${query ? `?${query}` : ''}`,
      ),
    );
  }

  /** `POST /api/vendor/integrations/:id/move` (AECI-2448, §4.9.7). Every lane refusal
   *  carries the re-read check in `error.details`, so the wizard re-renders step 3. */
  moveIntegration(
    integrationId: string,
    body: MoveIntegrationRequest,
  ): Promise<MoveIntegrationResponse> {
    return firstValueFrom(
      this.http.post<MoveIntegrationResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/move`,
        body,
      ),
    );
  }

  // ─── Move requests to AECi (AECI-2449, §4.9.8) ─────────────────────────────

  /** `POST /api/vendor/integrations/:id/move-requests`. Ask AECi to make a move the
   *  caller cannot make itself. The reason comes from the server's status check. `409
   *  INTEGRATION_MOVE_NOT_NEEDED` carries the check in `error.details`. */
  createMoveRequest(
    integrationId: string,
    body: CreateIntegrationMoveRequest,
  ): Promise<IntegrationMoveRequestResponse> {
    return firstValueFrom(
      this.http.post<IntegrationMoveRequestResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/move-requests`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/move-requests/:id/withdraw`. `409
   *  INTEGRATION_MOVE_REQUEST_NOT_OPEN` once it is decided or closed. */
  withdrawMoveRequest(requestId: string): Promise<IntegrationMoveRequestResponse> {
    return firstValueFrom(
      this.http.post<IntegrationMoveRequestResponse>(
        `/api/vendor/move-requests/${encodeURIComponent(requestId)}/withdraw`,
        null,
      ),
    );
  }

  /** `GET /api/vendor/move-requests`. The vendor's requests, newest first, at most 100.
   *  Not a cursor scope: the list re-reads when `notifications` moves. */
  listMoveRequests(): Promise<ListVendorIntegrationMoveRequestsResponse> {
    return firstValueFrom(
      this.http.get<ListVendorIntegrationMoveRequestsResponse>('/api/vendor/move-requests'),
    );
  }

  claimIntegration(integrationId: string): Promise<ClaimIntegrationResponse> {
    return firstValueFrom(
      this.http.post<ClaimIntegrationResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/claim`,
        null,
      ),
    );
  }

  /** `PATCH /api/vendor/integrations/:id` — the claimed owner edits standard
   *  fields. Send only the changed ones; `direction` is framed by
   *  `context_product_id`. Goes live with no moderation. */
  updateIntegration(
    integrationId: string,
    body: UpdateVendorIntegrationInput,
  ): Promise<UpdateVendorIntegrationResponse> {
    return firstValueFrom(
      this.http.patch<UpdateVendorIntegrationResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/contests/:id/decision` — the owner accepts or declines an
   *  owner-routed contest. An accept writes the catalog in the same batch. */
  decideContest(contestId: string, body: DecideContestInput): Promise<VendorContestResponse> {
    return firstValueFrom(
      this.http.post<VendorContestResponse>(
        `/api/vendor/contests/${encodeURIComponent(contestId)}/decision`,
        body,
      ),
    );
  }

  // ─── Vendor create (AECI-1011) ─────────────────────────────────────────────

  /** `GET /api/vendor/integrations/possible-duplicates` (AECI-1953) — the strong
   *  matches the create would report for this pair, read before the create. The
   *  same `404` as the create for a product the caller cannot use. */
  getPossibleDuplicates(
    productId: string,
    counterpartProductId: string,
  ): Promise<PossibleDuplicatesResponse> {
    return firstValueFrom(
      this.http.get<PossibleDuplicatesResponse>('/api/vendor/integrations/possible-duplicates', {
        params: { product_id: productId, counterpart_product_id: counterpartProductId },
      }),
    );
  }

  /** `POST /api/vendor/integrations` — list a new integration between one of the
   *  caller's products and a promoted counterpart. Goes live with no moderation.
   *  `possible_duplicates` in the 201 is a warning, never a refusal. */
  createIntegration(body: CreateVendorIntegrationInput): Promise<CreateVendorIntegrationResponse> {
    return firstValueFrom(
      this.http.post<CreateVendorIntegrationResponse>('/api/vendor/integrations', body),
    );
  }

  /** `POST /api/vendor/sync-service-pairs` (AECI-2040): the caller's Sync Service adds
   *  a pair it delivers between two listed products. A duplicate is a `409`. */
  createSyncServicePair(body: CreateSyncServicePairInput): Promise<CreateSyncServicePairResponse> {
    return firstValueFrom(
      this.http.post<CreateSyncServicePairResponse>('/api/vendor/sync-service-pairs', body),
    );
  }

  // ── AECI-2042: an endpoint vendor's rights on a Sync Service pair ─────────

  /** `POST /api/vendor/integrations/:id/veto` — take the pair off our product (201).
   *  Since AECI-2192 the reason is one code from the fixed list. */
  fileVeto(integrationId: string, reasonCode: RemovalReasonCode): Promise<VetoWriteResponse> {
    return firstValueFrom(
      this.http.post<VetoWriteResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/veto`,
        { reason_code: reasonCode },
      ),
    );
  }

  /** `POST /api/vendor/vetoes/:id/objections` — the Sync Service objects (AECI-2192). */
  fileVetoObjection(vetoId: string, body: FileVetoObjectionInput): Promise<VetoObjectionResponse> {
    return firstValueFrom(
      this.http.post<VetoObjectionResponse>(
        `/api/vendor/vetoes/${encodeURIComponent(vetoId)}/objections`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/vetoes/:id/withdraw` — the pair returns when no veto is left. */
  withdrawVeto(vetoId: string): Promise<VetoWriteResponse> {
    return firstValueFrom(
      this.http.post<VetoWriteResponse>(
        `/api/vendor/vetoes/${encodeURIComponent(vetoId)}/withdraw`,
        {},
      ),
    );
  }

  /** `GET /api/vendor/vetoes` — vetoes filed, and vetoes on pairs this vendor owns. */
  listVetoes(): Promise<VendorVetoesResponse> {
    return firstValueFrom(this.http.get<VendorVetoesResponse>('/api/vendor/vetoes'));
  }

  /** `POST /api/vendor/integrations/:id/pair-contests` — an existence or data flow report. */
  submitPairContest(
    integrationId: string,
    body: SubmitPairContestInput,
  ): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/integrations/${encodeURIComponent(integrationId)}/pair-contests`,
        body,
      ),
    );
  }

  /** `GET /api/vendor/pair-contests` — reports filed, and data flow reports received. */
  listPairContests(): Promise<VendorPairContestsResponse> {
    return firstValueFrom(this.http.get<VendorPairContestsResponse>('/api/vendor/pair-contests'));
  }

  /** `POST /api/vendor/pair-contests/:id/withdraw`. */
  withdrawPairContest(id: string): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/pair-contests/${encodeURIComponent(id)}/withdraw`,
        {},
      ),
    );
  }

  /** `POST /api/vendor/pair-contests/:id/decision` — the owner accepts or declines. */
  decidePairContest(id: string, body: DecidePairContestInput): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/pair-contests/${encodeURIComponent(id)}/decision`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/pair-contests/:id/protest` — ask AECi to review a decline, with
   *  the vendor's own reason and up to three links (AECI-2110). */
  protestPairContest(id: string, body: FilePairProtestInput): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/pair-contests/${encodeURIComponent(id)}/protest`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/pair-contests/:id/protest/reply` — the owner's one reply (AECI-2110). */
  replyPairProtest(id: string, body: ReplyPairProtestInput): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/pair-contests/${encodeURIComponent(id)}/protest/reply`,
        body,
      ),
    );
  }

  /** `POST /api/vendor/pair-contests/:id/protest/withdraw` — the submitter withdraws. */
  withdrawPairProtest(id: string): Promise<PairContestResponse> {
    return firstValueFrom(
      this.http.post<PairContestResponse>(
        `/api/vendor/pair-contests/${encodeURIComponent(id)}/protest/withdraw`,
        {},
      ),
    );
  }

  /** `POST /api/vendor/products` (AECI-1424): an owner seat adds a product to its
   *  own company. `possible_duplicates` in the 201 is a warning, never a refusal. */
  createProduct(body: CreateVendorProductInput): Promise<CreateVendorProductResponse> {
    return firstValueFrom(
      this.http.post<CreateVendorProductResponse>('/api/vendor/products', body),
    );
  }

  /** The counterpart picker's search: the PUBLIC `GET /api/products?search=`, over
   *  the same-origin passthrough. Public on purpose: the counterpart is any
   *  published product, and this list is exactly what a visitor can see. The
   *  server re-checks that the pick is promoted. `sort=name` makes the page the
   *  first matches A to Z, not the newest (AECI-1244). */
  searchProducts(query: string, perPage = 8): Promise<ProductsListResponse> {
    const params = new URLSearchParams({
      search: query,
      perPage: String(perPage),
      sort: 'name',
    });
    return firstValueFrom(this.http.get<ProductsListResponse>(`/api/products?${params}`));
  }

  /** `GET /api/products/:slug`, the public product read, for the create form's
   *  `?counterpart={slug}` deep link (AECI-1377, §4.7.6). The response is a
   *  `ProductDetail`; the form reads only its list-item half. It does not filter on
   *  promotion, so the create's own `404` still catches an unpromoted product. */
  getProduct(slug: string): Promise<ProductListItem> {
    return firstValueFrom(
      this.http.get<ProductListItem>(`/api/products/${encodeURIComponent(slug)}`),
    );
  }

  /** The platform a product is a module of, from the public `GET /api/products/:slug`
   *  (`STAGE_1_5_SPEC.md` §14.9), or `null`. The create form's module prompt reads it
   *  when the vendor picks the other product (AECI-2454, §4.7.5). The public read
   *  leaves out a platform AECi hid. */
  async getProductPlatform(slug: string): Promise<ProductListItem | null> {
    const detail = await firstValueFrom(
      this.http.get<{ module_of?: ProductListItem | null }>(
        `/api/products/${encodeURIComponent(slug)}`,
      ),
    );
    return detail?.module_of ?? null;
  }

  // ─── Product requests (AECI-1377, §4.7.6) ──────────────────────────────────

  /** `POST /api/vendor/product-requests` — ask AECi to add the other product of an
   *  integration. A seat is the whole gate. `409 PRODUCT_REQUEST_EXISTS` when an
   *  open request already names it. */
  createProductRequest(body: CreateProductRequestInput): Promise<CreateProductRequestResponse> {
    return firstValueFrom(
      this.http.post<CreateProductRequestResponse>('/api/vendor/product-requests', body),
    );
  }

  /** `GET /api/vendor/product-requests` — the vendor's requests, newest first, at
   *  most 50. Not a cursor scope: the list re-reads when `notifications` moves. */
  listProductRequests(): Promise<ListVendorProductRequestsResponse> {
    return firstValueFrom(
      this.http.get<ListVendorProductRequestsResponse>('/api/vendor/product-requests'),
    );
  }

  // ─── Per-side integration links (AECI-1007) ────────────────────────────────

  /** `PUT /api/vendor/integrations/:id/links/:productId/:kind` — set the caller's
   *  own listing or docs link for its product on this integration. Seat-gated only. */
  putIntegrationLink(
    integrationId: string,
    productId: string,
    kind: IntegrationLinkKind,
    url: string,
  ): Promise<IntegrationLinkResponse> {
    return firstValueFrom(
      this.http.put<IntegrationLinkResponse>(integrationLinkPath(integrationId, productId, kind), {
        url,
      }),
    );
  }

  // ─── Vendor replies to reviews (AECI-1179, §11c.14) ───────────────────────

  /** `GET /api/vendor/reviews` — approved reviews of the caller's owned products,
   *  newest first, each with the caller's own reply and the co-owners' published
   *  ones. Never gated. Inside the live cursor as the `reviews` scope. */
  listReviews(filters: VendorReviewsFilters): Promise<ListVendorReviewsResponse> {
    const params = new URLSearchParams({
      page: String(filters.page),
      perPage: String(filters.perPage),
    });
    if (filters.productId) params.set('product_id', filters.productId);
    if (filters.replyStatus) params.set('reply_status', filters.replyStatus);
    return firstValueFrom(
      this.http.get<ListVendorReviewsResponse>(`/api/vendor/reviews?${params}`),
    );
  }

  /** `POST /api/vendor/reviews/:reviewId/response` — create the reply (201), or
   *  resubmit a rejected or withdrawn one on the same row (200). Lands `pending`. */
  submitReviewResponse(reviewId: string, body: string): Promise<VendorReviewResponseResult> {
    return firstValueFrom(
      this.http.post<VendorReviewResponseResult>(reviewResponsePath(reviewId), { body }),
    );
  }

  /** `PATCH /api/vendor/reviews/:reviewId/response` — edit a pending or published
   *  reply. Lands `pending`, so a published reply leaves the page (ruling 5). */
  editReviewResponse(reviewId: string, body: string): Promise<VendorReviewResponseResult> {
    return firstValueFrom(
      this.http.patch<VendorReviewResponseResult>(reviewResponsePath(reviewId), { body }),
    );
  }

  /** `POST …/response/withdraw` — take a pending or published reply down. Not
   *  capability-gated (§11c.9). */
  withdrawReviewResponse(reviewId: string): Promise<VendorReviewResponseResult> {
    return firstValueFrom(
      this.http.post<VendorReviewResponseResult>(`${reviewResponsePath(reviewId)}/withdraw`, {}),
    );
  }

  /** `DELETE …/links/:productId/:kind` — remove it. Removing an unset link is a
   *  200 that writes nothing. */
  deleteIntegrationLink(
    integrationId: string,
    productId: string,
    kind: IntegrationLinkKind,
  ): Promise<IntegrationLinkResponse> {
    return firstValueFrom(
      this.http.delete<IntegrationLinkResponse>(
        integrationLinkPath(integrationId, productId, kind),
      ),
    );
  }
}

function integrationLinkPath(
  integrationId: string,
  productId: string,
  kind: IntegrationLinkKind,
): string {
  return `/api/vendor/integrations/${encodeURIComponent(integrationId)}/links/${encodeURIComponent(productId)}/${kind}`;
}

function threadPath(claimId: string): string {
  return `/api/vendor/claims/${encodeURIComponent(claimId)}/thread`;
}

function reviewResponsePath(reviewId: string): string {
  return `/api/vendor/reviews/${encodeURIComponent(reviewId)}/response`;
}
