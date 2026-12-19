/**
 * AECI-1008 — `ContestQueue` logic and structural a11y.
 *
 * Asserts the load and both filters (status tabs, "Decided by"), how a row renders
 * (pair link, field label, value display per field, the owner vendor names, the
 * Linear link or "Linear issue pending"), the owner-routed read-only rows, the
 * pessimistic accept and decline calls with their badge decrement, and the two
 * 409s. Harness mirrors `claim-queue.component.spec.ts`: a macrotask `settle()`
 * drains `afterNextRender`'s async load.
 *
 * AECI-2549: every decision opens the section's one dialog, which renders into the
 * CDK overlay on `document.body`, so its form is queried on the document.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminContest, DecideContestInput, ListAdminContestsResponse } from '@aeci/shared';

import { AdminSummaryStore } from '../admin-summary.store';
import { AdminContestsApi } from './admin-contests-api';
import { ContestQueue } from './contest-queue';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SUMMIT = { id: uuid(101), name: 'Summit Estimating' };
const PROCORE_CO = { id: uuid(102), name: 'Procore Technologies' };

function makeContest(over: Partial<AdminContest> & { id: string }): AdminContest {
  return {
    id: over.id,
    integration: over.integration ?? {
      id: uuid(1),
      name: 'Procore Sync',
      source_product: { id: uuid(11), name: 'Procore', slug: 'procore', logo_url: null },
      target_product: { id: uuid(12), name: 'Summit', slug: 'summit', logo_url: null },
      pair_path: '/products/procore/integrations/summit',
      anchor: 'integration',
      connector: null,
    },
    field: over.field ?? 'docs_url',
    current_value: 'current_value' in over ? over.current_value! : 'https://old.example.com',
    proposed_value: 'proposed_value' in over ? over.proposed_value! : 'https://new.example.com',
    current_label: over.current_label ?? null,
    proposed_label: over.proposed_label ?? null,
    // AECI-1006: live equals recorded unless a test says otherwise.
    live_value:
      'live_value' in over
        ? over.live_value!
        : 'current_value' in over
          ? over.current_value!
          : 'https://old.example.com',
    live_label: over.live_label ?? over.current_label ?? null,
    value_stale: over.value_stale ?? false,
    accept_note_required: over.accept_note_required ?? false,
    accept_source_required: over.accept_source_required ?? false,
    reason: over.reason ?? 'The old link 404s.',
    routed_to: over.routed_to ?? 'aeci',
    status: over.status ?? 'open',
    submitter_vendor: over.submitter_vendor ?? SUMMIT,
    owner_vendor: 'owner_vendor' in over ? over.owner_vendor! : PROCORE_CO,
    decision_note: over.decision_note ?? null,
    decided_at: over.decided_at ?? null,
    upstream_linear_issue_id: over.upstream_linear_issue_id ?? null,
    upstream_linear_issue_url: over.upstream_linear_issue_url ?? null,
    created_at: over.created_at ?? '2026-09-18T00:00:00.000Z',
    updated_at: over.updated_at ?? '2026-09-18T00:00:00.000Z',
    protest: over.protest ?? null,
    owner_changed: over.owner_changed ?? false,
  };
}

interface ApiMock {
  listContests: ReturnType<typeof vi.fn>;
  decide: ReturnType<typeof vi.fn>;
  decideProtest: ReturnType<typeof vi.fn>;
}

function makeApiMock(rows: AdminContest[], total = rows.length): ApiMock {
  const page: ListAdminContestsResponse = { data: rows, page: 1, perPage: 100, total };
  return {
    listContests: vi.fn(async () => structuredClone(page)),
    decide: vi.fn(async (id: string, input: DecideContestInput) =>
      makeContest({ id, status: input.decision === 'accept' ? 'accepted' : 'declined' }),
    ),
    decideProtest: vi.fn(async (id: string) => makeContest({ id, status: 'declined' })),
  };
}

function apiError(status: number, code: string, field?: string): HttpErrorResponse {
  return new HttpErrorResponse({ status, error: { error: { code, message: code, field } } });
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve));
}

async function setup(api: ApiMock) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([]),
      { provide: AdminContestsApi, useValue: api },
    ],
  });
  const store = TestBed.inject(AdminSummaryStore);
  const fixture = TestBed.createComponent(ContestQueue);
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
  return { fixture, api, store, el: fixture.nativeElement as HTMLElement };
}

async function flush(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  fixture.detectChanges();
  await fixture.whenStable();
  await settle();
  fixture.detectChanges();
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll('button')]
    .filter((b) => !b.closest('form[hidden]'))
    .find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`No button "${text}"`);
  return btn as HTMLButtonElement;
}

/** The section's decision dialog, in the CDK overlay. */
const dialog = () => document.querySelector<HTMLElement>('[data-testid="contest-decision-dialog"]');

/** BrnDialog closes after its 100ms close delay; `(closed)` runs after it. */
async function afterClose(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
  await new Promise((resolve) => setTimeout(resolve, 150));
  await flush(fixture);
  await flush(fixture);
}

/** Click a row's opener (focused first, as a pointer does) and return the dialog. */
async function openDecision(
  fixture: { detectChanges(): void; whenStable(): Promise<unknown> },
  root: HTMLElement,
  label: string,
): Promise<HTMLElement> {
  const opener = buttonByText(root, label);
  opener.focus();
  opener.click();
  await flush(fixture);
  await flush(fixture);
  const d = dialog();
  if (!d) throw new Error(`No dialog after "${label}"`);
  return d;
}

function typeNote(fixture: { detectChanges(): void }, root: HTMLElement, note: string): void {
  const textarea = root.querySelector('form:not([hidden]) textarea') as HTMLTextAreaElement;
  textarea.value = note;
  textarea.dispatchEvent(new Event('input'));
  fixture.detectChanges();
}

function submitForm(root: HTMLElement): void {
  (root.querySelector('form:not([hidden])') as HTMLFormElement).dispatchEvent(
    new Event('submit', { cancelable: true }),
  );
}

describe('ContestQueue', () => {
  beforeEach(() => TestBed.resetTestingModule());
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.cdk-overlay-container').forEach((n) => (n.innerHTML = ''));
  });

  it('loads the open AECi-routed queue by default and renders a row in full', async () => {
    const { el, api } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    expect(api.listContests).toHaveBeenCalledWith({
      status: 'open',
      routed_to: 'aeci',
      page: 1,
      perPage: 100,
    });
    const card = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    // AECI-2102: the pair is the row header of the record's summary row.
    const link = card.querySelector('th[scope="row"] a');
    expect(link?.textContent?.trim()).toBe('Procore and Summit');
    expect(link?.getAttribute('href')).toBe('/products/procore/integrations/summit');
    expect(card.textContent).toContain('Procore Sync');
    expect(card.textContent).toContain('Documentation link');
    expect(card.textContent).toContain('https://old.example.com');
    expect(card.textContent).toContain('https://new.example.com');
    expect(card.textContent).toContain('The old link 404s.');
    expect(card.textContent).toContain('Summit Estimating');
    expect(card.textContent).toContain('Offered by');
    expect(card.textContent).toContain('Procore Technologies');
  });

  it('renders the pair unlinked when the payload has no pair path', async () => {
    const base = makeContest({ id: 'k1' });
    const { el } = await setup(
      makeApiMock([makeContest({ id: 'k1', integration: { ...base.integration, pair_path: '' } })]),
    );
    expect(el.querySelector('[data-testid="contest-record"] th a')).toBeNull();
    expect(el.querySelector('[data-testid="contest-record"] th')?.textContent).toContain(
      'Procore and Summit',
    );
  });

  it('names the delivering connector on an evidenced-pair contest (AECI-1092)', async () => {
    const base = makeContest({ id: 'k1' });
    const connector = { id: uuid(13), name: 'Kroo Connector', slug: 'kroo', logo_url: null };
    const { el } = await setup(
      makeApiMock([
        makeContest({
          id: 'k1',
          integration: { ...base.integration, anchor: 'evidenced_pair', connector },
        }),
        makeContest({ id: 'k2' }),
      ]),
    );
    const cards = el.querySelectorAll('[data-testid="contest-record"]');
    expect(cards[0]!.querySelector('[data-testid="contest-connector"]')?.textContent).toContain(
      'Delivered through Kroo Connector',
    );
    // An integrations row names no connector.
    expect(cards[1]!.querySelector('[data-testid="contest-connector"]')).toBeNull();
  });

  it('labels the owner field "Owner" and shows vendor names, not ids', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({
          id: 'k1',
          field: 'owner',
          current_value: PROCORE_CO.id,
          current_label: PROCORE_CO.name,
          proposed_value: SUMMIT.id,
          proposed_label: SUMMIT.name,
        }),
        makeContest({
          id: 'k2',
          field: 'owner',
          current_value: null,
          proposed_value: null,
          owner_vendor: null,
        }),
      ]),
    );
    const [named, empty] = [
      ...el.querySelectorAll('[data-testid="contest-record"]'),
    ] as HTMLElement[];
    expect(named.textContent).toContain('Owner');
    expect(named.textContent).not.toContain('Builder');
    expect(named.textContent).not.toContain(SUMMIT.id);
    expect(named.querySelectorAll('dd')[1]?.textContent?.trim()).toBe('Summit Estimating');
    expect(empty.textContent).toContain('No owner on record');
    expect(empty.textContent).toContain('Neither endpoint vendor');
  });

  it('says plainly when the vendor on file says the row is not theirs (AECI-1225)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({
          id: 'k3',
          field: 'owner',
          current_value: SUMMIT.id,
          current_label: SUMMIT.name,
          proposed_value: null,
          submitter_vendor: SUMMIT,
          owner_vendor: SUMMIT,
        }),
      ]),
    );
    const article = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    expect(
      article.querySelector('[data-testid="contest-self-disclaim"]')?.textContent?.trim(),
    ).toBe('Summit Estimating is the vendor on file and says this integration is not theirs.');
    // "Offered by" would only repeat "Filed by".
    expect(article.textContent).not.toContain('Offered by');
  });

  it('renders a stored direction against the two product names', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({
          id: 'k1',
          field: 'direction',
          current_value: 'a_to_b',
          proposed_value: 'both',
        }),
      ]),
    );
    const card = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    expect(card.textContent).toContain('Procore sends to Summit');
    expect(card.textContent).toContain('Syncs both ways');
    expect(card.textContent).not.toContain('a_to_b');
  });

  it('re-fetches when the status tab changes', async () => {
    const { fixture, el, api } = await setup(makeApiMock([]));
    buttonByText(el, 'Accepted').click();
    await flush(fixture);
    expect(api.listContests).toHaveBeenLastCalledWith({
      status: 'accepted',
      routed_to: 'aeci',
      page: 1,
      perPage: 100,
    });
    expect(buttonByText(el, 'Accepted').getAttribute('aria-pressed')).toBe('true');
    expect(buttonByText(el, 'Open').getAttribute('aria-pressed')).toBe('false');
  });

  it('re-fetches owner-routed rows from the "Decided by" filter', async () => {
    const { fixture, el, api } = await setup(makeApiMock([]));
    buttonByText(el, 'The owner').click();
    await flush(fixture);
    expect(api.listContests).toHaveBeenLastCalledWith({
      status: 'open',
      routed_to: 'owner',
      page: 1,
      perPage: 100,
    });
  });

  it('shows owner-routed rows read-only: "With the owner", no decision buttons', async () => {
    const { el } = await setup(makeApiMock([makeContest({ id: 'k1', routed_to: 'owner' })]));
    const card = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    expect(card.textContent).toContain('With the owner');
    expect(card.textContent).toContain('cannot decide it');
    const labels = [...card.querySelectorAll('button')]
      .filter((b) => !b.closest('form[hidden]'))
      .map((b) => b.textContent?.trim());
    expect(labels).not.toContain('Accept');
    expect(labels).not.toContain('Decline');
  });

  it('lets AECi decide a stranded owner-routed row (owner vendor gone, AECI-1005)', async () => {
    const { el } = await setup(
      makeApiMock([makeContest({ id: 'k1', routed_to: 'owner', owner_vendor: null })]),
    );
    const card = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    expect(card.textContent).toContain('no longer exists');
    expect(card.textContent).not.toContain('cannot decide it');
    const labels = [...card.querySelectorAll('button')]
      .filter((b) => !b.closest('form[hidden]'))
      .map((b) => b.textContent?.trim());
    expect(labels).toContain('Accept');
    expect(labels).toContain('Decline');
  });

  it('explains on Accept when the live listing changes (AECI-1005)', async () => {
    const { el } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    const accept = buttonByText(el, 'Accept');
    const helpId = accept.getAttribute('aria-describedby');
    const help = el.querySelector(`#${helpId}`);
    expect(help?.textContent).toContain('changes only at the next promote');
    expect(help?.textContent).toContain('the change goes live now');
    expect(help?.textContent).toContain('AECI-1025');
  });

  it('accepts with a note in the dialog, then drops the row, decrements and announces', async () => {
    const { fixture, el, api, store } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    store.seed({ contests: 3 });
    const d = await openDecision(fixture, el, 'Accept');
    // AECI-2549: the dialog opens on its title and names the record; no form under the row.
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Accept the change request');
    expect(d.textContent).toContain('Procore and Summit');
    expect(d.textContent).toContain('Documentation link');
    expect(el.querySelector('form')).toBeNull();
    typeNote(fixture, d, 'Confirmed on their docs site.');
    submitForm(d);
    await flush(fixture);

    expect(api.decide).toHaveBeenCalledWith('k1', {
      decision: 'accept',
      note: 'Confirmed on their docs site.',
    });
    expect(store.pendingContests()).toBe(2);
    // The page speaks, and the row goes, once the dialog has closed (AECI-2126).
    expect(el.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(el.querySelector('[data-testid="contest-record"]')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Contest accepted');
    // No longer claims the listing is unchanged: on a claimed row it is (AECI-1005).
    expect(el.querySelector('[role="status"]')?.textContent).not.toContain(
      'The live listing has not changed',
    );
  });

  it('keeps the dialog open and busy while the decision runs', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    let release!: () => void;
    api.decide.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(makeContest({ id: 'k1', status: 'accepted' }));
        }),
    );
    const { fixture, el } = await setup(api);
    const d = await openDecision(fixture, el, 'Accept');
    submitForm(d);
    await flush(fixture);
    expect(d.getAttribute('aria-busy')).toBe('true');
    expect(d.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
    expect(d.textContent).toContain('Accepting…');
    release();
    await flush(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
  });

  it('declines in the shared danger form, without a note, and sends no note key', async () => {
    const { fixture, el, api, store } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    store.seed({ contests: 1 });
    const d = await openDecision(fixture, el, 'Decline');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Decline the change request');
    expect(d.textContent).toContain('Shown to the vendor that filed the contest');
    submitForm(d);
    await flush(fixture);

    expect(api.decide).toHaveBeenCalledWith('k1', { decision: 'decline' });
    expect(store.pendingContests()).toBe(0);
    await afterClose(fixture);
    expect(el.querySelector('[data-testid="contest-record"]')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Contest declined');
  });

  it('Cancel closes the dialog, sends nothing and returns focus to the opener', async () => {
    const { fixture, el, api } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    const d = await openDecision(fixture, el, 'Accept');
    buttonByText(d, 'Cancel').click();
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttonByText(el, 'Accept'));
  });

  it('on 409 CONTEST_NOT_OPEN says "Already decided" and reloads, without decrementing', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    const { fixture, el, store } = await setup(api);
    store.seed({ contests: 4 });
    api.decide.mockRejectedValueOnce(apiError(409, 'CONTEST_NOT_OPEN'));
    api.listContests.mockResolvedValueOnce({ data: [], page: 1, perPage: 100, total: 0 });

    const d = await openDecision(fixture, el, 'Decline');
    submitForm(d);
    await flush(fixture);
    await afterClose(fixture);

    expect(dialog()).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Already decided');
    expect(api.listContests).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[data-testid="contest-record"]')).toBeNull();
    expect(store.pendingContests()).toBe(4);
  });

  it('on 409 CONTEST_ROUTED_TO_OWNER keeps the dialog open and says the owner decides', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    const { fixture, el } = await setup(api);
    api.decide.mockRejectedValueOnce(apiError(409, 'CONTEST_ROUTED_TO_OWNER'));

    const d = await openDecision(fixture, el, 'Accept');
    submitForm(d);
    await flush(fixture);

    const alert = d.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("The integration's owner decides this contest");
    expect(document.activeElement).toBe(alert);
    await afterClose(fixture);
    expect(dialog()).not.toBeNull();
    expect(el.querySelector('[data-testid="contest-record"]')).not.toBeNull();
  });

  it('shows the live value beside the recorded one only when it moved (AECI-1006)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({ id: 'fresh' }),
        makeContest({ id: 'moved', live_value: 'https://owner.example.com' }),
      ]),
    );
    const [fresh, moved] = [...el.querySelectorAll('[data-testid="contest-record"]')];
    expect(fresh!.querySelector('[data-testid="contest-live-value"]')).toBeNull();
    expect(moved!.querySelector('[data-testid="contest-live-value"]')?.textContent).toContain(
      'https://owner.example.com',
    );
  });

  it('disables Accept on a stale contest, says why, and keeps Decline (AECI-1006)', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({ id: 'k1', live_value: 'https://owner.example.com', value_stale: true }),
      ]),
    );
    const accept = buttonByText(el, 'Accept');
    expect(accept.disabled).toBe(true);
    expect(accept.getAttribute('aria-describedby')).toContain('contest-k1-stale');
    expect(el.querySelector('[data-testid="contest-stale"]')?.textContent).toContain(
      'Accepting would overwrite that change',
    );
    expect(buttonByText(el, 'Decline').disabled).toBe(false);
  });

  it('on 409 CONTEST_VALUE_STALE closes the dialog, says why and reloads (AECI-1006)', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    const { fixture, el } = await setup(api);
    api.decide.mockRejectedValueOnce(apiError(409, 'CONTEST_VALUE_STALE'));
    const d = await openDecision(fixture, el, 'Accept');
    submitForm(d);
    await flush(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Not accepted');
    expect(api.listContests).toHaveBeenCalledTimes(2);
  });

  describe('the note on a vendor-held overwrite (AECI-1191)', () => {
    it('keeps the accept note optional on an unclaimed row', async () => {
      const { fixture, el, api } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
      const d = await openDecision(fixture, el, 'Accept');
      const area = d.querySelector('#contest-note-k1') as HTMLTextAreaElement;
      expect(d.querySelector('label[for="contest-note-k1"]')?.textContent).toContain('(optional)');
      expect(area.required).toBe(false);
      submitForm(d);
      await flush(fixture);
      expect(api.decide).toHaveBeenCalledWith('k1', { decision: 'accept' });
    });

    it('labels the note required and refuses an empty accept without a request', async () => {
      const { fixture, el, api } = await setup(
        makeApiMock([makeContest({ id: 'k1', accept_note_required: true })]),
      );
      const d = await openDecision(fixture, el, 'Accept');
      const area = d.querySelector('#contest-note-k1') as HTMLTextAreaElement;
      expect(d.querySelector('label[for="contest-note-k1"]')?.textContent).toContain('(required)');
      expect(area.required).toBe(true);

      typeNote(fixture, d, '   ');
      submitForm(d);
      await flush(fixture);

      expect(api.decide).not.toHaveBeenCalled();
      expect(area.getAttribute('aria-invalid')).toBe('true');
      expect(d.querySelector('#contest-note-k1-error')?.textContent).toContain(
        'Write a reason for the vendor',
      );
      expect(area.getAttribute('aria-describedby')).toContain('contest-note-k1-error');
      expect(document.activeElement).toBe(area);
    });

    it('sends the note once it is written', async () => {
      const { fixture, el, api } = await setup(
        makeApiMock([makeContest({ id: 'k1', accept_note_required: true })]),
      );
      const d = await openDecision(fixture, el, 'Accept');
      typeNote(fixture, d, 'Their docs show the new link.');
      submitForm(d);
      await flush(fixture);
      expect(api.decide).toHaveBeenCalledWith('k1', {
        decision: 'accept',
        note: 'Their docs show the new link.',
      });
    });

    it('labels the reason as shown to the vendor and sends the internal note (AECI-1159)', async () => {
      const { fixture, el, api } = await setup(
        makeApiMock([makeContest({ id: 'k1', accept_note_required: true })]),
      );
      const d = await openDecision(fixture, el, 'Accept');
      expect(d.querySelector('label[for="contest-note-k1"]')?.textContent).toContain(
        'Reason shown to the vendor (required)',
      );
      const note = d.querySelector('#contest-internal-note-k1') as HTMLTextAreaElement;
      expect(d.querySelector('label[for="contest-internal-note-k1"]')?.textContent).toContain(
        'Internal note (optional, never shown to the vendor)',
      );
      expect(note.required).toBe(false);
      typeNote(fixture, d, 'Their docs show the new link.');
      note.value = '  Checked by phone.  ';
      note.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      submitForm(d);
      await flush(fixture);
      expect(api.decide).toHaveBeenCalledWith('k1', {
        decision: 'accept',
        note: 'Their docs show the new link.',
        internalNote: 'Checked by phone.',
      });
    });

    it('asks for the note when the API says the row was claimed after load', async () => {
      const api = makeApiMock([makeContest({ id: 'k1' })]);
      const { fixture, el } = await setup(api);
      api.decide.mockRejectedValueOnce(apiError(400, 'VALIDATION_FAILED', 'note'));
      const d = await openDecision(fixture, el, 'Accept');
      submitForm(d);
      await flush(fixture);

      expect(d.querySelector('#contest-note-k1-error')?.textContent).toContain(
        'Write a reason for the vendor',
      );
      expect(d.querySelector('label[for="contest-note-k1"]')?.textContent).toContain('(required)');
      expect(dialog()).not.toBeNull();
      expect(el.querySelector('[data-testid="contest-record"]')).not.toBeNull();
    });
  });

  // AECI-1628: an accept that writes the owner's value here is shown publicly as AECi's
  // correction, so it names its source.
  describe('the source link on an applied-here accept (AECI-1628)', () => {
    const typeSource = (fixture: { detectChanges(): void }, d: HTMLElement, value: string) => {
      const input = d.querySelector('#contest-source-k1') as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const required = () =>
      makeApiMock([
        makeContest({ id: 'k1', accept_note_required: true, accept_source_required: true }),
      ]);

    it('shows no source field on an accept that records nothing', async () => {
      const { fixture, el } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
      const d = await openDecision(fixture, el, 'Accept');
      expect(d.querySelector('#contest-source-k1')).toBeNull();
    });

    it('labels the source required and refuses an accept without one', async () => {
      const { fixture, el, api } = await setup(required());
      const d = await openDecision(fixture, el, 'Accept');
      expect(d.querySelector('label[for="contest-source-k1"]')?.textContent).toContain(
        'Source link (required)',
      );
      typeNote(fixture, d, 'Their docs show the new link.');
      submitForm(d);
      await flush(fixture);
      expect(api.decide).not.toHaveBeenCalled();
      const input = d.querySelector('#contest-source-k1') as HTMLInputElement;
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')).toContain('contest-source-k1-error');
      expect(d.querySelector('#contest-source-k1-error')?.textContent).toContain(
        'Add the link where you read this value',
      );
      expect(document.activeElement).toBe(input);
    });

    it('refuses a link that is not https', async () => {
      const { fixture, el, api } = await setup(required());
      const d = await openDecision(fixture, el, 'Accept');
      typeNote(fixture, d, 'Their docs show the new link.');
      typeSource(fixture, d, 'http://docs.example.com');
      submitForm(d);
      await flush(fixture);
      expect(api.decide).not.toHaveBeenCalled();
      expect(d.querySelector('#contest-source-k1-error')?.textContent).toContain('https://');
    });

    it('sends the source once it is given', async () => {
      const { fixture, el, api } = await setup(required());
      const d = await openDecision(fixture, el, 'Accept');
      typeNote(fixture, d, 'Their docs show the new link.');
      typeSource(fixture, d, ' https://docs.example.com/new ');
      submitForm(d);
      await flush(fixture);
      expect(api.decide).toHaveBeenCalledWith('k1', {
        decision: 'accept',
        note: 'Their docs show the new link.',
        sourceUrl: 'https://docs.example.com/new',
      });
    });

    it('asks for the source when the API says the row was claimed after load', async () => {
      const api = makeApiMock([makeContest({ id: 'k1' })]);
      const { fixture, el } = await setup(api);
      api.decide.mockRejectedValueOnce(apiError(400, 'VALIDATION_FAILED', 'sourceUrl'));
      const d = await openDecision(fixture, el, 'Accept');
      submitForm(d);
      await flush(fixture);
      expect(d.querySelector('#contest-source-k1')).not.toBeNull();
      expect(d.querySelector('#contest-source-k1-error')?.textContent).toContain(
        'Add the link where you read this value',
      );
    });
  });

  it('treats a validation error on another field as a plain failure (AECI-1191)', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    const { fixture, el } = await setup(api);
    api.decide.mockRejectedValueOnce(apiError(400, 'VALIDATION_FAILED', 'decision'));
    const d = await openDecision(fixture, el, 'Accept');
    submitForm(d);
    await flush(fixture);
    expect(d.querySelector('#contest-note-k1-error')).toBeNull();
    expect(d.querySelector('#contest-k1-failed')?.textContent).toContain('try again');
  });

  it('shows a generic retryable error in the decline dialog on any other failure', async () => {
    const api = makeApiMock([makeContest({ id: 'k1' })]);
    const { fixture, el } = await setup(api);
    api.decide.mockRejectedValueOnce(new HttpErrorResponse({ status: 500 }));
    const d = await openDecision(fixture, el, 'Decline');
    submitForm(d);
    await flush(fixture);
    await flush(fixture);
    const alert = d.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('try again');
    expect(document.activeElement).toBe(alert);
    expect(dialog()).not.toBeNull();
  });

  it('links the Linear issue on an accepted row, or says it is pending', async () => {
    const { el } = await setup(
      makeApiMock([
        makeContest({
          id: 'k1',
          status: 'accepted',
          decided_at: '2026-09-18T01:00:00.000Z',
          decision_note: 'Checked.',
          upstream_linear_issue_id: 'AECI-2000',
          upstream_linear_issue_url: 'https://linear.app/aeci/issue/AECI-2000',
        }),
        makeContest({ id: 'k2', status: 'accepted', decided_at: '2026-09-18T01:00:00.000Z' }),
      ]),
    );
    const [filed, pending] = [
      ...el.querySelectorAll('[data-testid="contest-record"]'),
    ] as HTMLElement[];
    const link = filed.querySelector('a[target="_blank"]');
    expect(link?.getAttribute('href')).toBe('https://linear.app/aeci/issue/AECI-2000');
    expect(link?.getAttribute('rel')).toContain('noopener');
    expect(filed.textContent).toContain('Checked.');
    expect(pending.textContent).toContain('Linear issue pending');
    // A decided row carries no decision buttons.
    expect([...filed.querySelectorAll('[data-testid="contest-detail"] button')]).toHaveLength(0);
  });

  it('shows the load-failure state with a retry', async () => {
    const api = makeApiMock([]);
    api.listContests.mockRejectedValueOnce(new Error('network'));
    const { fixture, el } = await setup(api);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("couldn't load");
    buttonByText(el, 'Try again').click();
    await flush(fixture);
    expect(api.listContests).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('No change requests match these filters.');
  });

  it('notes a capped list when the server reports more rows than were loaded', async () => {
    const { el } = await setup(makeApiMock([makeContest({ id: 'k1' })], 140));
    expect(el.textContent).toContain('Showing the first 1 of 140 change requests');
  });

  it('keeps the structure axe relies on: one h2, named groups, one live region', async () => {
    // AECI-2191: the Sync Service lists are loaded too, one record each, so every table
    // on the page renders.
    const pair = {
      integration_id: uuid(30),
      anchor: 'evidenced_pair',
      name: 'Procore and Acumatica (Rivets Sync)',
      connector: { id: uuid(20), name: 'Rivets Sync', slug: 'rivets-sync' },
      product_a: { id: uuid(10), name: 'Procore', slug: 'procore' },
      product_b: { id: uuid(11), name: 'Acumatica', slug: 'acumatica' },
    };
    const report = {
      id: uuid(301),
      kind: 'existence',
      pair,
      flow: null,
      reason: 'Not offered.',
      submitter_name: 'Acumatica Inc',
      routed_to: 'aeci',
      owner_name: null,
      status: 'open',
      protest: null,
      key_rows: [],
      retract_by: null,
      decided_at: null,
      created_at: '2026-11-23T09:30:00.000Z',
    };
    const api = Object.assign(makeApiMock([makeContest({ id: 'k1' })]), {
      listPairContests: vi.fn(async (q: { protests?: boolean; retractions?: boolean } = {}) => ({
        data: [
          q.retractions
            ? {
                ...report,
                id: uuid(302),
                status: 'accepted',
                retract_by: '2026-12-02T05:00:00.000Z',
              }
            : q.protests
              ? {
                  ...report,
                  id: uuid(303),
                  status: 'declined',
                  protest: { status: 'open', reason: 'No.', protested_at: report.created_at },
                }
              : report,
        ],
      })),
      listVetoes: vi.fn(async () => ({
        data: [
          {
            id: uuid(401),
            pair,
            vendor_name: 'Procore Inc',
            reason_code: 'not_supported',
            reason: 'We do not support this integration',
            filed_at: '2026-11-21T09:30:00.000Z',
            objection: null,
            objection_answer_due: null,
            owner_name: null,
          },
        ],
      })),
    });
    const { el } = await setup(api);
    expect(el.querySelectorAll('h2')).toHaveLength(1);
    expect(el.querySelector('h1')).toBeNull();
    const groups = [...el.querySelectorAll('[role="group"]')];
    // Show (AECI-1009), Status, Decided by.
    expect(groups).toHaveLength(3);
    for (const g of groups) {
      const label = el.querySelector(`#${g.getAttribute('aria-labelledby')}`);
      expect(label?.textContent?.trim()).toBeTruthy();
    }
    expect(el.querySelectorAll('[aria-live]')).toHaveLength(1);
    // AECI-2191, as on /admin/requests: one heading per table and none below them, so no
    // exclusion. The Sync Service section nests under this page's h2, so its umbrella is
    // an h3 and each of its four tables an h4 (AECI-2170 added the retractions).
    expect(
      [...el.querySelectorAll('h2, h3, h4, h5, h6')].map(
        (h) => `${h.tagName} ${h.textContent?.trim()}`,
      ),
    ).toEqual([
      'H2 Change requests',
      'H3 Sync Service integrations',
      'H4 Reports',
      'H4 To retract in the review app',
      "H4 Reviews of an owner's answer",
      'H4 Removals in force',
    ]);
    expect(el.querySelector('table :is(h1, h2, h3, h4, h5, h6)')).toBeNull();
    // Five tables, each a region named by its caption; each record a row header.
    const regions = [...el.querySelectorAll('[role="region"]')];
    expect(
      regions.map((region) => {
        const caption = el.querySelector(`#${region.getAttribute('aria-labelledby')}`);
        return [
          caption?.tagName,
          caption?.textContent?.trim(),
          region.querySelectorAll('tbody th[scope="row"]').length,
        ];
      }),
    ).toEqual([
      ['CAPTION', 'Change requests', 1],
      ['CAPTION', 'Reports', 1],
      ['CAPTION', 'To retract in the review app', 1],
      ['CAPTION', "Reviews of an owner's answer", 1],
      ['CAPTION', 'Removals in force', 1],
    ]);
    expect(el.querySelectorAll('tbody th[scope="row"]')).toHaveLength(5);
  });

  it('is one table row per change request, its detail opened by a named disclosure (AECI-2102)', async () => {
    const { el, fixture } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
    const headers = [...el.querySelectorAll('thead th')].map((th) => th.textContent?.trim());
    expect(headers).toEqual(['Details', 'Integration', 'Field', 'Filed by', 'Submitted', 'Status']);
    const detail = el.querySelector('[data-testid="contest-detail"]') as HTMLElement;
    expect(detail.querySelector('td')?.getAttribute('colspan')).toBe(String(headers.length));
    const button = el.querySelector('button[aria-controls="contest-k1-detail"]') as HTMLElement;
    expect(detail.hidden).toBe(true);
    expect(button.textContent?.trim()).toBe(
      'Change request on Procore and Summit, Documentation link, filed by Summit Estimating',
    );
    button.click();
    fixture.detectChanges();
    expect(detail.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(
      el.querySelector('[data-testid="contest-row"] .aec-chip')?.getAttribute('data-tone'),
    ).toBe('waiting');
  });

  // ─── AECI-1009: protests ────────────────────────────────────────────────────

  const OPEN_PROTEST = {
    status: 'open' as const,
    basis: 'silence' as const,
    reason: 'The listing uses the longer name.',
    evidence_urls: ['https://example.test/listing'],
    protested_at: '2026-09-20T00:00:00.000Z',
    reply_due_at: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    reply: null,
    reply_evidence_urls: [],
    replied_at: null,
    decision_note: null,
    decided_at: null,
  };

  it('switches to the Appeals view and loads by protest status', async () => {
    const api = makeApiMock([]);
    const { fixture, el } = await setup(api);
    api.listContests.mockResolvedValueOnce({
      data: [
        makeContest({ id: 'p1', status: 'declined', routed_to: 'owner', protest: OPEN_PROTEST }),
      ],
      page: 1,
      perPage: 100,
      total: 1,
    });
    buttonByText(el, 'Appeals').click();
    await flush(fixture);
    expect(api.listContests).toHaveBeenLastCalledWith({
      protest_status: 'open',
      page: 1,
      perPage: 100,
    });
    const card = el.querySelector('[data-testid="contest-record"]') as HTMLElement;
    expect(card.textContent).toContain('did not answer the contest within 30 days');
    expect(card.textContent).toContain(OPEN_PROTEST.reason);
    expect(card.textContent).toContain('Reply due');
    // The help text says what the answer is, and that the owner may still reply.
    expect(card.textContent).toContain('Your answer is advice');
    expect(card.textContent).toContain('Deciding now means deciding without that reply');
  });

  it('requires a note, then records the answer and decrements the badge', async () => {
    const api = makeApiMock([
      makeContest({ id: 'p1', status: 'declined', routed_to: 'owner', protest: OPEN_PROTEST }),
    ]);
    const { fixture, el, store } = await setup(api);
    const decrement = vi.spyOn(store, 'decrement');
    buttonByText(el, 'Appeals').click();
    await flush(fixture);
    const d = await openDecision(fixture, el, 'Agree with the owner');
    expect(d.querySelector('h2')?.textContent?.trim()).toBe('Agree with the owner');
    submitForm(d);
    await flush(fixture);
    expect(api.decideProtest).not.toHaveBeenCalled();
    expect(d.querySelector('[role="alert"]')?.textContent).toContain('Write a note');

    typeNote(fixture, d, 'Procore says its half is beta.');
    submitForm(d);
    await flush(fixture);
    expect(api.decideProtest).toHaveBeenCalledWith('p1', {
      decision: 'reject',
      note: 'Procore says its half is beta.',
    });
    expect(decrement).toHaveBeenCalledWith('contests');
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(el.querySelector('[data-testid="contest-record"]')).toBeNull();
    expect(el.querySelector('[role="status"]')?.textContent).toContain(
      'AEC Integrations agrees with the owner',
    );
  });

  it('reloads on PROTEST_NOT_OPEN without decrementing', async () => {
    const api = makeApiMock([
      makeContest({ id: 'p1', status: 'declined', routed_to: 'owner', protest: OPEN_PROTEST }),
    ]);
    api.decideProtest.mockRejectedValueOnce(apiError(409, 'PROTEST_NOT_OPEN'));
    const { fixture, el, store } = await setup(api);
    const decrement = vi.spyOn(store, 'decrement');
    buttonByText(el, 'Appeals').click();
    await flush(fixture);
    const d = await openDecision(fixture, el, 'Agree with the submitter');
    typeNote(fixture, d, 'ok');
    submitForm(d);
    await flush(fixture);
    await afterClose(fixture);
    expect(dialog()).toBeNull();
    expect(decrement).not.toHaveBeenCalled();
    expect(el.querySelector('[role="status"]')?.textContent).toContain('Already decided');
  });
  describe('AECI-2102 focus after a decision, and the dialog (AECI-2549)', () => {
    const disclosure = (el: HTMLElement, id: string) =>
      el.querySelector(`button[aria-controls="contest-${id}-detail"]`) as HTMLButtonElement;
    const detail = (el: HTMLElement, id: string) =>
      el.querySelector(`[id="contest-${id}-detail"]`) as HTMLElement;

    it('moves focus to the next row after a decision, then to the heading', async () => {
      const { fixture, el } = await setup(
        makeApiMock([makeContest({ id: 'k1' }), makeContest({ id: 'k2' })]),
      );
      let d = await openDecision(fixture, detail(el, 'k1'), 'Decline');
      submitForm(d);
      await flush(fixture);
      await afterClose(fixture);
      expect(document.activeElement).toBe(disclosure(el, 'k2'));
      d = await openDecision(fixture, detail(el, 'k2'), 'Decline');
      submitForm(d);
      await flush(fixture);
      await afterClose(fixture);
      expect(document.activeElement?.id).toBe('admin-contests-heading');
    });

    it('moves focus to the alert in the dialog after a failed accept', async () => {
      const api = makeApiMock([makeContest({ id: 'k1' })]);
      api.decide.mockRejectedValueOnce(apiError(500, 'INTERNAL'));
      const { fixture, el } = await setup(api);
      const d = await openDecision(fixture, detail(el, 'k1'), 'Accept');
      submitForm(d);
      await flush(fixture);
      const alert = document.getElementById('contest-k1-failed');
      expect(d.contains(alert)).toBe(true);
      expect(alert?.getAttribute('role')).toBe('alert');
      expect(document.activeElement).toBe(alert);
      // Nothing under the row.
      expect(detail(el, 'k1').querySelector('[role="alert"]')).toBeNull();
    });

    it('moves focus to the appeal alert in the dialog after a failed answer', async () => {
      const api = makeApiMock([
        makeContest({ id: 'p1', status: 'declined', routed_to: 'owner', protest: OPEN_PROTEST }),
      ]);
      api.decideProtest.mockRejectedValueOnce(apiError(500, 'INTERNAL'));
      const { fixture, el } = await setup(api);
      buttonByText(el, 'Appeals').click();
      await flush(fixture);
      const d = await openDecision(fixture, detail(el, 'p1'), 'Agree with the owner');
      typeNote(fixture, d, 'Procore says its half is beta.');
      submitForm(d);
      await flush(fixture);
      const alert = document.getElementById('contest-p1-protest-failed');
      expect(d.contains(alert)).toBe(true);
      expect(document.activeElement).toBe(alert);
    });

    for (const opener of ['Accept', 'Decline'] as const) {
      it(`${opener} opens the dialog on its title; no form opens under the row`, async () => {
        const { fixture, el, api } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
        const button = buttonByText(detail(el, 'k1'), opener);
        expect(button.hasAttribute('aria-expanded')).toBe(false);
        const d = await openDecision(fixture, detail(el, 'k1'), opener);
        expect(document.activeElement).toBe(d.querySelector('h2'));
        expect(detail(el, 'k1').querySelector('form')).toBeNull();
        expect(api.decide).not.toHaveBeenCalled();
      });
    }

    it('Escape in the decline form closes the dialog and focus returns to Decline', async () => {
      const { fixture, el, api } = await setup(makeApiMock([makeContest({ id: 'k1' })]));
      const d = await openDecision(fixture, detail(el, 'k1'), 'Decline');
      d.querySelector('textarea')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await afterClose(fixture);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(buttonByText(detail(el, 'k1'), 'Decline'));
      expect(api.decide).not.toHaveBeenCalled();
    });

    it('an appeal answer opens the dialog, and Cancel returns focus to its opener', async () => {
      const api = makeApiMock([
        makeContest({ id: 'p1', status: 'declined', routed_to: 'owner', protest: OPEN_PROTEST }),
      ]);
      const { fixture, el } = await setup(api);
      buttonByText(el, 'Appeals').click();
      await flush(fixture);
      const d = await openDecision(fixture, detail(el, 'p1'), 'Agree with the submitter');
      expect(document.activeElement).toBe(d.querySelector('h2'));
      expect(d.querySelector('#protest-note-p1')).not.toBeNull();
      buttonByText(d, 'Cancel').click();
      await afterClose(fixture);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(
        buttonByText(detail(el, 'p1'), 'Agree with the submitter'),
      );
      expect(api.decideProtest).not.toHaveBeenCalled();
    });
  });
});
