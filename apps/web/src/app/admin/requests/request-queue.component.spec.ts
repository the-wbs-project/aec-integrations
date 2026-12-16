/**
 * AECI-217 / Phase 6.10 — `RequestQueue` logic + structural a11y.
 *
 * The live axe pass runs in Playwright / static-serve on rendered routes (the
 * repo's component-level a11y convention — cf. `review-queue.component.spec.ts`).
 * Here we assert the moderation logic (load, the Open / Accepted / Declined tabs and
 * their API statuses, target link + fallback, duplicate flag, the AECI-1950 confirm
 * on Resolve and Reject, in the section's dialog since AECI-2483, the required reject
 * reason, the decided row that stays with its outcome once the dialog has closed, the
 * badge decrement, the 422 race reload, the retryable error) and the
 * structural invariants axe relies on (heading order, the filter group's accessible
 * name, the polite live region).
 *
 * ── WHAT AECI-922 CHANGED HERE ───────────────────────────────────────────────
 * This screen is CORRECTIONS ONLY now. The kind filter is gone, the request pins
 * `kind: 'correction'`, and with it went the kind chip and the claim-only
 * domain-match hint. The reason is arithmetic, not tidying: the nav badges one
 * count per Operations screen and SUMS them on the category trigger, and
 * corrections and claims are two kinds of one `vendor_requests` table — so a
 * Requests queue that still listed claims would put every open claim into that
 * sum twice. The first test below is what pins the predicate.
 *
 * Harness mirrors `review-queue.component.spec.ts`: browser platform + a macrotask
 * `settle()` drains `afterNextRender`'s async load.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminVendorRequest, ListVendorRequestsResponse } from '@aeci/shared';

import { expectLoadFailurePanel } from '../console/load-failure.harness';
import { AdminSummaryStore } from '../admin-summary.store';
import { AdminRequestsApi } from './admin-requests-api';
import { RequestQueue } from './request-queue';

function makeRequest(over: Partial<AdminVendorRequest> & { id: string }): AdminVendorRequest {
  return {
    id: over.id,
    // Corrections by default since AECI-922 — this screen asks for nothing else,
    // so a fixture defaulting to `claim` would describe a page that cannot occur.
    kind: over.kind ?? 'correction',
    status: over.status ?? 'open',
    target_type: over.target_type ?? 'product',
    target_id: over.target_id ?? `t-${over.id}`,
    target:
      'target' in over ? over.target! : { id: `t-${over.id}`, name: 'Procore', slug: 'procore' },
    pair_product: over.pair_product ?? null,
    // AECI-1948: the vendor whose admin page holds the fix. Held by default.
    record_vendor:
      'record_vendor' in over ? over.record_vendor! : { id: 'v-1', name: 'Acme', held: true },
    submitter_email: over.submitter_email ?? 'submitter@vendor.test',
    submitter_name: over.submitter_name ?? 'Sam Submitter',
    submitter_role: over.submitter_role ?? 'Product Manager',
    submitter_title: null,
    company_legal_name: null,
    submitter_linkedin_url: over.submitter_linkedin_url ?? null,
    domain_match: over.domain_match ?? 'pending',
    body: over.body ?? 'We build this product and would like to claim the listing.',
    source_url: over.source_url ?? null,
    is_duplicate: over.is_duplicate ?? false,
    // AECI-527 reviewer signal; unrendered here — AECI-521's /admin/claims owns it.
    has_auth_account: over.has_auth_account ?? null,
    linear_issue_id: over.linear_issue_id ?? null,
    linear_issue_url: over.linear_issue_url ?? null,
    created_at: over.created_at ?? '2026-06-01T00:00:00.000Z',
    resolved_at: over.resolved_at ?? null,
    resolved_by: over.resolved_by ?? null,
  };
}

interface ApiMock {
  listRequests: ReturnType<typeof vi.fn>;
  moderate: ReturnType<typeof vi.fn>;
  listProductRequests: ReturnType<typeof vi.fn>;
  /** AECI-1373: the third section's list, empty here; pinned in its own spec. */
  listLicenseReleaseRequests: ReturnType<typeof vi.fn>;
  /** AECI-2452: the fourth section's list, empty here; pinned in its own spec. */
  listMoveRequests: ReturnType<typeof vi.fn>;
}

function makeApiMock(rows: AdminVendorRequest[], total = rows.length): ApiMock {
  const page: ListVendorRequestsResponse = { data: rows, page: 1, perPage: 100, total };
  return {
    listRequests: vi.fn(async () => structuredClone(page)),
    moderate: vi.fn(
      async (id: string, input: { action: string }): Promise<AdminVendorRequest> =>
        makeRequest({ id, status: input.action === 'resolve' ? 'resolved' : 'rejected' }),
    ),
    listProductRequests: vi.fn(async () => ({ data: [], page: 1, perPage: 100, total: 0 })),
    listLicenseReleaseRequests: vi.fn(async () => ({
      data: [],
      page: 1,
      perPage: 100,
      total: 0,
    })),
    listMoveRequests: vi.fn(async () => ({ data: [], page: 1, perPage: 100, total: 0 })),
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}
/** BrnDialog closes after its 100ms close delay. */
const closeDelay = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

/** AECI-2483: the decision dialog renders into the CDK overlay on `document.body`. */
function dialog(): HTMLElement | null {
  return document.querySelector('[data-testid="request-decision-dialog"]');
}

async function setup(api: ApiMock) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminRequestsApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const fixture = TestBed.createComponent(RequestQueue);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, store, el: fixture.nativeElement as HTMLElement };
}

/** AECI-2111: one `<tbody>` per request, its row and its always-rendered detail row. */
const RECORD = 'tbody[data-testid="request-record"]';

function cardFor(el: HTMLElement, targetName: string): HTMLElement {
  const record = [...el.querySelectorAll(RECORD)].find((b) =>
    b.querySelector('th[scope="row"]')?.textContent?.includes(targetName),
  );
  if (!record) throw new Error(`No row for "${targetName}"`);
  return record as HTMLElement;
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`No button "${text}"`);
  return btn as HTMLButtonElement;
}

async function render(fixture: { detectChanges(): void }): Promise<void> {
  for (let i = 0; i < 3; i++) {
    fixture.detectChanges();
    await settle();
  }
}

/** Click a row's decision opener, as a pointer would (focus first), and return the dialog. */
async function openDecision(
  fixture: { detectChanges(): void },
  card: HTMLElement,
  label: string,
): Promise<HTMLElement> {
  const opener = buttonByText(card, label);
  opener.focus();
  opener.click();
  await render(fixture);
  return dialog()!;
}

/** Submit the open decision dialog. */
async function submitPanel(fixture: { detectChanges(): void }): Promise<void> {
  dialog()!
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
  await render(fixture);
}

/** Wait out the dialog's close, then let `(closed)` and the refocus land. */
async function afterClose(fixture: { detectChanges(): void }): Promise<void> {
  await closeDelay();
  await render(fixture);
}

const escape = (target: EventTarget) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );

function filterButton(el: HTMLElement, labelId: string, text: string): HTMLButtonElement {
  const group = el.querySelector(`[aria-labelledby="${labelId}"]`) as HTMLElement;
  return buttonByText(group, text);
}

describe('RequestQueue', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  it('loads the open CORRECTIONS queue and renders each request in full', async () => {
    const { el, api } = await setup(
      makeApiMock([makeRequest({ id: 'r1', submitter_email: 'amy@vendor.test' })]),
    );
    // The `kind` predicate is the whole point (AECI-922). Without it this screen
    // is a superset of /admin/claims and the Operations badge double-counts.
    expect(api.listRequests).toHaveBeenCalledWith({
      kind: 'correction',
      status: 'open',
      page: 1,
      perPage: 100,
    });
    expect(el.textContent).toContain('Procore');
    expect(el.textContent).toContain('amy@vendor.test');
    expect(el.textContent).toContain('claim the listing');
    // No kind chip: every row here is a correction, so a chip saying so on all of
    // them labels nothing. Scoped to the CARD — the h2 legitimately says
    // "Correction requests".
    // No kind chip: every chip on the row is the status or the duplicate flag.
    const chips = [...cardFor(el, 'Procore').querySelectorAll('aec-chip')].map((c) =>
      c.textContent?.trim(),
    );
    expect(chips).not.toContain('Correction');
    // AECI-1948: the target opens the admin record, at Field corrections.
    expect(el.querySelector('th[scope="row"] a')?.getAttribute('href')).toBe(
      '/admin/vendors/v-1#admin-vendor-field-corrections',
    );
    // The product names its vendor, and the public page stays one click away.
    expect(
      cardFor(el, 'Procore').querySelector('[data-testid="request-record-vendor"]')?.textContent,
    ).toContain('Acme');
    expect(
      cardFor(el, 'Procore')
        .querySelector('[data-testid="request-public-link"]')
        ?.getAttribute('href'),
    ).toBe('/products/procore');
  });

  it('offers no kind filter at all', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
    expect(el.querySelector('[aria-labelledby="admin-requests-kind-label"]')).toBeNull();
    expect(el.textContent).not.toContain('All kinds');
    // And the heading says which queue this is, rather than claiming both.
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('Correction requests');
  });

  it('links a vendor target to its admin page, with no vendor line (AECI-1948)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeRequest({
          id: 'r1',
          target_type: 'vendor',
          target: { id: 'v1', name: 'Autodesk', slug: 'autodesk' },
          record_vendor: { id: 'v1', name: 'Autodesk', held: true },
        }),
      ]),
    );
    expect(el.querySelector('th[scope="row"] a')?.getAttribute('href')).toBe(
      '/admin/vendors/v1#admin-vendor-field-corrections',
    );
    const card = cardFor(el, 'Autodesk');
    expect(card.querySelector('[data-testid="request-record-vendor"]')).toBeNull();
    expect(card.querySelector('[data-testid="request-held-by-aeci"]')).toBeNull();
    expect(card.querySelector('[data-testid="request-public-link"]')?.getAttribute('href')).toBe(
      '/vendors/autodesk',
    );
  });

  it('says the fix is made in the review app when AECi holds the record (AECI-1948)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeRequest({ id: 'r1', record_vendor: { id: 'v-2', name: 'Acme', held: false } }),
      ]),
    );
    const card = cardFor(el, 'Procore');
    // Still the admin record: the vendor page is where an operator acts on a vendor.
    expect(card.querySelector('th[scope="row"] a')?.getAttribute('href')).toBe(
      '/admin/vendors/v-2#admin-vendor-field-corrections',
    );
    expect(card.querySelector('[data-testid="request-held-by-aeci"]')?.textContent).toContain(
      'AEC Integrations holds this record. Make the fix in the review app.',
    );
  });

  it('names a product with no vendor without a link, held by AECi (AECI-1948)', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1', record_vendor: null })]));
    const card = cardFor(el, 'Procore');
    expect(card.querySelector('th[scope="row"] a')).toBeNull();
    expect(card.querySelector('[data-testid="request-held-by-aeci"]')).not.toBeNull();
  });

  it('renders a non-linked fallback when the target is missing', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1', target: null })]));
    expect(el.querySelector('th[scope="row"] a')).toBeNull();
    expect(cardFor(el, 'Unknown product').textContent).toContain('Unknown product');
    expect(el.querySelector('[data-testid="request-held-by-aeci"]')).toBeNull();
    expect(el.querySelector('[data-testid="request-public-link"]')).toBeNull();
  });

  it('names the pair product of a correction sent from an empty pair page (AECI-1828)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeRequest({
          id: 'r1',
          pair_product: { id: 'p2', name: 'Sage 300 CRE', slug: 'sage-300-cre' },
        }),
      ]),
    );
    const line = el.querySelector('[data-testid="request-pair-product"]')!;
    expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('Pair with Sage 300 CRE');
    expect(line.querySelector('a')!.getAttribute('href')).toBe('/products/sage-300-cre');
  });

  it('flags a likely duplicate', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1', is_duplicate: true })]));
    expect(el.textContent).toContain('Possible duplicate');
  });

  // The domain-match chip left with the kind filter (AECI-922). It compared the
  // CLAIMANT's email domain to the vendor's, and a correction identifies nobody —
  // so on this screen it was always the "pending" variant, a chip that said only
  // that the check does not apply.
  it('renders no domain-match hint', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1', domain_match: 'no_match' })]));
    const card = cardFor(el, 'Procore');
    expect(card.textContent).not.toContain('Domain mismatch');
    expect(card.textContent).not.toContain('Domain check pending');
  });

  it('renders a real Linear link when linear_issue_url is present (AECI-261)', async () => {
    const url = 'https://linear.app/aec-integrations/issue/AECI-901';
    const { el } = await setup(
      makeApiMock([makeRequest({ id: 'r1', linear_issue_id: 'iss_123', linear_issue_url: url })]),
    );
    const link = cardFor(el, 'Procore').querySelector<HTMLAnchorElement>('a[href*="linear.app"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(url);
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toContain('noopener');
    expect(link!.textContent).toContain('Tracked in Linear');
    // AECI-980: the chip carries the shared new-tab cue, so its text now also
    // holds the sr-only disclosure and a drawn arrow beside it.
    expect(link!.textContent).toContain('opens in a new tab');
    expect(link!.querySelector('svg')).not.toBeNull();
  });

  it('falls back to a non-clickable indicator when linear_issue_url is null', async () => {
    const { el } = await setup(
      makeApiMock([makeRequest({ id: 'r1', linear_issue_id: 'iss_123', linear_issue_url: null })]),
    );
    const card = cardFor(el, 'Procore');
    expect(card.querySelector('a[href*="linear.app"]')).toBeNull();
    expect(card.textContent).toContain('Tracked in Linear');
  });

  it('offers the page tab set and maps it to the API statuses, kind pinned (AECI-1950)', async () => {
    const { el, fixture, api } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
    const group = el.querySelector('[aria-labelledby="admin-requests-status-label"]')!;
    expect([...group.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
      'Open',
      'In review',
      'Accepted',
      'Declined',
    ]);
    // AECI-1948: In review lists the rows the Linear webhook moved there.
    filterButton(el, 'admin-requests-status-label', 'In review').click();
    await render(fixture);
    expect(api.listRequests).toHaveBeenLastCalledWith({
      kind: 'correction',
      status: 'in_review',
      page: 1,
      perPage: 100,
    });
    filterButton(el, 'admin-requests-status-label', 'Accepted').click();
    await render(fixture);
    expect(api.listRequests).toHaveBeenLastCalledWith({
      kind: 'correction',
      status: 'resolved',
      page: 1,
      perPage: 100,
    });
    expect(
      filterButton(el, 'admin-requests-status-label', 'Accepted').getAttribute('aria-pressed'),
    ).toBe('true');
    filterButton(el, 'admin-requests-status-label', 'Declined').click();
    await render(fixture);
    expect(api.listRequests).toHaveBeenLastCalledWith({
      kind: 'correction',
      status: 'rejected',
      page: 1,
      perPage: 100,
    });
  });

  it('resolves only after the confirm dialog, then keeps the row with its outcome', async () => {
    const api = makeApiMock([
      makeRequest({ id: 'r1' }),
      makeRequest({ id: 'r2', target: { id: 't2', name: 'Bluebeam', slug: 'bluebeam' } }),
    ]);
    const { el, fixture, store } = await setup(api);
    document.body.appendChild(el);
    store.seed({ requests: 3 });
    const d = await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    // AECI-1950: nothing acts on one click. AECI-2483: the decision opens a dialog,
    // never a form under the row, on its title, and says what Resolve does.
    expect(api.moderate).not.toHaveBeenCalled();
    expect(cardFor(el, 'Procore').querySelector('form')).toBeNull();
    const title = d.querySelector('h2')!;
    expect(title.textContent?.trim()).toBe('Resolve the correction on Procore');
    expect(document.activeElement).toBe(title);
    expect(d.textContent).toContain('marked Resolved');
    await submitPanel(fixture);
    expect(api.moderate).toHaveBeenCalledWith('r1', { action: 'resolve' });
    // AECI-922: the nav badge ticks down without a round-trip, as soon as it commits.
    expect(store.pendingRequests()).toBe(2);
    // The page announces only once the dialog has closed (AECI-2126).
    expect(el.querySelector('[role="status"]')?.textContent).not.toContain('Request resolved.');
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    // The decided row stays, with its exact outcome as a chip and a line.
    expect(el.querySelectorAll(RECORD)).toHaveLength(2);
    const card = cardFor(el, 'Procore');
    expect(card.querySelector('aec-chip')?.textContent?.trim()).toBe('Resolved');
    const outcome = card.querySelector<HTMLElement>('[data-testid="request-outcome"]')!;
    expect(outcome.textContent?.trim()).toBe('Resolved.');
    expect(document.activeElement).toBe(outcome);
    expect(card.querySelector('[data-decision]')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Request resolved.');
    el.remove();
  });

  it('sends the optional Resolve note, trimmed, and says it is emailed (AECI-1948)', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    const { el, fixture } = await setup(api);
    const d = await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    const note = d.querySelector<HTMLTextAreaElement>('[data-testid="request-decision-note"]')!;
    expect(note).not.toBeNull();
    expect(note.hasAttribute('aria-required')).toBe(false);
    expect(d.querySelector(`label[for="${note.id}"]`)?.textContent).toContain(
      'Note to the sender (optional)',
    );
    expect(d.textContent).toContain('The sender is emailed the outcome, with your note');
    note.value = '  We updated the file formats.  ';
    note.dispatchEvent(new Event('input'));
    await render(fixture);
    await submitPanel(fixture);
    expect(api.moderate).toHaveBeenCalledWith('r1', {
      action: 'resolve',
      reason: 'We updated the file formats.',
    });
  });

  it('rejects only with a reason (AECI-1950): an empty one sends nothing', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    const { el, fixture } = await setup(api);
    document.body.appendChild(el);
    const d = await openDecision(fixture, cardFor(el, 'Procore'), 'Reject');
    const textarea = d.querySelector('textarea') as HTMLTextAreaElement;
    // Title first, as on every decision: the consequence is read before the field.
    expect(document.activeElement).toBe(d.querySelector('h2'));
    // AECI-1948: the reason is emailed to the sender, and the dialog says so.
    expect(d.textContent).toContain(
      'Emailed to the sender with the outcome, and recorded in the audit log.',
    );
    expect(d.textContent).toContain('emailed the outcome with your reason');
    await submitPanel(fixture);
    expect(api.moderate).not.toHaveBeenCalled();
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('Enter a reason');
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(textarea);

    textarea.value = '  Not a real error.  ';
    textarea.dispatchEvent(new Event('input'));
    await render(fixture);
    await submitPanel(fixture);
    expect(api.moderate).toHaveBeenCalledWith('r1', {
      action: 'reject',
      reason: 'Not a real error.',
    });
    await afterClose(fixture);
    const card = cardFor(el, 'Procore');
    expect(card.querySelector('aec-chip')?.textContent?.trim()).toBe('Rejected');
    expect(card.querySelector('[data-testid="request-outcome"]')?.textContent?.trim()).toBe(
      'Rejected. The reason is in the audit log.',
    );
    el.remove();
  });

  it('Cancel and Escape close the dialog and return focus to its opener', async () => {
    const { el, fixture, api } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
    document.body.appendChild(el);
    let d = await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    escape(d.querySelector('h2')!);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('request-r1-resolve');
    d = await openDecision(fixture, cardFor(el, 'Procore'), 'Reject');
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(document.activeElement?.id).toBe('request-r1-reject');
    expect(api.moderate).not.toHaveBeenCalled();
    expect(el.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
    el.remove();
  });

  it('keeps one dialog for the section, outside the rows, showing the row that opened it', async () => {
    const api = makeApiMock([
      makeRequest({ id: 'r1' }),
      makeRequest({ id: 'r2', target: { id: 't2', name: 'Bluebeam', slug: 'bluebeam' } }),
    ]);
    const { el, fixture } = await setup(api);
    let d = await openDecision(fixture, cardFor(el, 'Procore'), 'Reject');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Reject the correction on Procore');
    expect(el.querySelectorAll('form')).toHaveLength(0);
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    d = await openDecision(fixture, cardFor(el, 'Bluebeam'), 'Resolve');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Resolve the correction on Bluebeam');
    expect(document.querySelectorAll('[data-testid="request-decision-panel"]')).toHaveLength(1);
  });

  it('cannot be dismissed while the decision runs', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    let resolveCall: (value: AdminVendorRequest) => void = () => undefined;
    api.moderate.mockImplementationOnce(
      () => new Promise<AdminVendorRequest>((resolve) => (resolveCall = resolve)),
    );
    const { el, fixture } = await setup(api);
    const d = await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    await submitPanel(fixture);
    expect(d.getAttribute('aria-busy')).toBe('true');
    expect(buttonByText(d, 'Resolving…').disabled).toBe(true);
    expect(buttonByText(d, 'Cancel').disabled).toBe(true);
    escape(d.querySelector('textarea')!);
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    resolveCall(makeRequest({ id: 'r1', status: 'resolved' }));
    await render(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(cardFor(el, 'Procore').querySelector('[data-testid="request-outcome"]')).not.toBeNull();
  });

  it('shows the outcome on decided (resolved/rejected) rows, with no actions', async () => {
    const { el } = await setup(makeApiMock([makeRequest({ id: 'r1', status: 'resolved' })]));
    const cardButtons = [...cardFor(el, 'Procore').querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(cardButtons).not.toContain('Resolve');
    expect(cardButtons).not.toContain('Reject');
    expect(
      cardFor(el, 'Procore').querySelector('[data-testid="request-outcome"]')?.textContent?.trim(),
    ).toBe('Resolved.');
  });

  it('handles a 422 (already decided) by closing, reloading, and not decrementing', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    api.moderate.mockRejectedValueOnce(new HttpErrorResponse({ status: 422 }));
    const { el, fixture, store } = await setup(api);
    store.seed({ requests: 3 });
    await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    await submitPanel(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api.listRequests).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'Already decided. The list has been reloaded.',
    );
    // The admin who raced us already decremented; the count resyncs on the next
    // full visit to /admin.
    expect(store.pendingRequests()).toBe(3);
  });

  // `pending_requests` counts `open` corrections. `isActionable` also admits
  // `in_review`, a status no tab selects today — but if it ever can, deciding one
  // must not walk the badge below the real backlog.
  it('does not decrement when the decided row was in_review, not open', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1', status: 'in_review' })]);
    const { el, fixture, store } = await setup(api);
    store.seed({ requests: 3 });
    await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    await submitPanel(fixture);
    expect(api.moderate).toHaveBeenCalledWith('r1', { action: 'resolve' });
    expect(store.pendingRequests()).toBe(3);
  });

  it('keeps the dialog open, with a retryable alert, on a generic failure', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    api.moderate.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    const { el, fixture } = await setup(api);
    document.body.appendChild(el);
    await openDecision(fixture, cardFor(el, 'Procore'), 'Resolve');
    await submitPanel(fixture);
    await afterClose(fixture);
    const d = dialog()!;
    expect(d).not.toBeNull();
    expect(d.querySelector('form')).not.toBeNull();
    const alert = d.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain('Something went wrong');
    expect(document.activeElement).toBe(alert);
    el.remove();
  });

  it('renders the empty state when nothing matches', async () => {
    const { el } = await setup(makeApiMock([], 0));
    expect(el.textContent).toContain('No requests match');
    expect(el.querySelector(RECORD)).toBeNull();
  });

  it('shows a retryable state when the initial load fails, then recovers', async () => {
    const api = makeApiMock([makeRequest({ id: 'r1' })]);
    api.listRequests.mockRejectedValueOnce(new Error('boom'));
    const { el, fixture } = await setup(api);
    expectLoadFailurePanel(
      el,
      "We couldn't load the requests queue. Your session may have expired.",
    );
    buttonByText(el, 'Try again').click();
    await settle();
    fixture.detectChanges();
    expect(el.querySelectorAll(RECORD)).toHaveLength(1);
  });

  describe('accessibility (structural)', () => {
    it('names the listing on every decision button (AECI-2111)', async () => {
      const { el, fixture } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
      const card = cardFor(el, 'Procore');
      const described = (b: HTMLButtonElement) =>
        el.querySelector(`[id="${b.getAttribute('aria-describedby')}"]`)?.textContent?.trim();
      expect(described(buttonByText(card, 'Resolve'))).toBe('Procore');
      expect(described(buttonByText(card, 'Reject'))).toBe('Procore');
      expect(buttonByText(card, 'Reject').getAttribute('aria-haspopup')).toBe('dialog');
      const d = await openDecision(fixture, card, 'Reject');
      // AECI-2483: the dialog's title names the decision and the listing.
      expect(d.querySelector('h2')?.textContent?.trim()).toBe('Reject the correction on Procore');
      expect(buttonByText(d, 'Confirm rejection')).toBeTruthy();
      // The reason is described by who sees it. What Reject does is the dialog's own
      // description, read with its title.
      const reason = d.querySelector('textarea')!;
      const ids = (reason.getAttribute('aria-describedby') ?? '').split(' ');
      expect(ids).toEqual(['request-r1-reason-hint']);
    });

    it('uses one h2 per section and a console table row per request (AECI-2111)', async () => {
      const { el } = await setup(
        makeApiMock([
          makeRequest({ id: 'r1' }),
          makeRequest({ id: 'r2', target: { id: 't2', name: 'Bluebeam', slug: 'bluebeam' } }),
        ]),
      );
      expect(el.querySelectorAll('h1')).toHaveLength(0);
      // Corrections, then the AECI-1377 product requests and the AECI-1373
      // early-unassign requests (both empty here). AECI-1705 removed the listing
      // requests section. AECI-2452 added the move requests section.
      expect([...el.querySelectorAll('h2')].map((h) => h.textContent?.trim())).toEqual([
        'Correction requests',
        'Product requests from vendors',
        'Early-unassign requests',
        'Move requests',
      ]);
      // The table replaced the h3 cards: no heading below the section h2s.
      expect(el.querySelector('h3, h4, h5, h6')).toBeNull();
      expect(el.querySelectorAll(RECORD)).toHaveLength(2);
      const card = cardFor(el, 'Procore');
      const toggle = card.querySelector<HTMLButtonElement>(
        'button[aria-controls="request-r1-detail"]',
      )!;
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(card.querySelector<HTMLElement>('#request-r1-detail')!.hidden).toBe(true);
      expect(card.querySelector('#request-r1-detail td')?.getAttribute('colspan')).toBe(
        String(el.querySelectorAll('#admin-requests-caption ~ thead th').length),
      );
    });

    it('gives the filter control an accessible group name', async () => {
      const { el } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
      // One status group per section: AECI-922 retired the kind filter, AECI-1377
      // added the product requests section, and AECI-1373 the early-unassign section.
      // AECI-1705 removed the listing requests section and its group. AECI-2452 added
      // the move requests section.
      const groups = [...el.querySelectorAll('[role="group"]')];
      expect(groups).toHaveLength(4);
      for (const g of groups) {
        const labelId = g.getAttribute('aria-labelledby');
        expect(labelId).toBeTruthy();
        expect(el.querySelector(`#${labelId}`)?.textContent?.trim()).toBeTruthy();
      }
    });

    it('exposes a polite live region for action outcomes', async () => {
      const { el } = await setup(makeApiMock([makeRequest({ id: 'r1' })]));
      const live = el.querySelector('[role="status"]');
      expect(live?.getAttribute('aria-live')).toBe('polite');
    });
  });
});
