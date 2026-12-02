/**
 * The `/preview/admin-contests` fake API (AECI-2245).
 *
 * What these pin:
 * - **The fake implements every `AdminContestsApi` method.** A method the preview does
 *   not override falls through to the real client, which has no session there and fails.
 *   A new method now fails this spec until it gets a fake.
 * - **Every Sync Service list has a record, on the wire's shape.** Each list parses
 *   through its shared Zod schema, so a fixture cannot drift from what the API sends.
 * - **The preview renders a row in each of the four lists, and no load error**, so the
 *   axe pass in `e2e/preview-admin-axe.spec.ts` reads every console table and its chips.
 */
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  AdminPairContestResponseSchema,
  AdminPairContestsResponseSchema,
  AdminVetoesResponseSchema,
  VetoObjectionResponseSchema,
  VetoWriteResponseSchema,
} from '@aeci/shared';

import { AdminContestsApi } from '../../admin/contests/admin-contests-api';

import { AdminContestsPreview, PreviewAdminContestsApi } from './admin-contests-preview';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

/** Every method a class declares on its own prototype, constructor aside. */
function ownMethods(proto: object): string[] {
  return Object.getOwnPropertyNames(proto).filter(
    (name) =>
      name !== 'constructor' &&
      typeof Object.getOwnPropertyDescriptor(proto, name)?.value === 'function',
  );
}

beforeEach(() => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideHttpClientTesting(),
      provideRouter([]),
      PreviewAdminContestsApi,
    ],
  });
});

describe('the admin contests preview fake (AECI-2245)', () => {
  it('overrides every AdminContestsApi method', () => {
    const missing = ownMethods(AdminContestsApi.prototype).filter(
      (name) => !ownMethods(PreviewAdminContestsApi.prototype).includes(name),
    );
    expect(missing).toEqual([]);
  });

  it('answers each Sync Service list with a record on the wire shape', async () => {
    const api = TestBed.inject(PreviewAdminContestsApi);
    const reports = AdminPairContestsResponseSchema.parse(await api.listPairContests());
    const protests = AdminPairContestsResponseSchema.parse(
      await api.listPairContests({ protests: true }),
    );
    const retractions = AdminPairContestsResponseSchema.parse(
      await api.listPairContests({ retractions: true }),
    );
    const vetoes = AdminVetoesResponseSchema.parse(await api.listVetoes());

    for (const list of [reports, protests, retractions, vetoes]) {
      expect(list.data.length).toBeGreaterThan(0);
    }
    expect(reports.data.map((r) => r.routed_to).sort()).toEqual(['aeci', 'owner']);
    expect(protests.data.every((r) => r.protest?.status === 'open')).toBe(true);
    expect(retractions.data.every((r) => r.status === 'accepted' && r.retract_by)).toBe(true);
    expect(vetoes.data.some((v) => v.objection?.status === 'open')).toBe(true);
  });

  it('resolves the Sync Service writes locally, on the wire shape', async () => {
    const api = TestBed.inject(PreviewAdminContestsApi);
    const [report] = (await api.listPairContests()).data;
    const [veto] = (await api.listVetoes()).data;

    const decided = AdminPairContestResponseSchema.parse(
      await api.decidePairContest(report!.id, {
        decision: 'accept',
        note: 'Confirmed.',
        source_url: 'https://example.com/proof',
      }),
    );
    expect(decided.contest.status).toBe('accepted');

    const lifted = VetoWriteResponseSchema.parse(
      await api.liftVeto(veto!.id, 'law_requires', 'Ended.'),
    );
    expect(lifted.veto.in_force).toBe(false);

    const objection = VetoObjectionResponseSchema.parse(
      await api.decideVetoObjection(veto!.objection!.id, { decision: 'decline', note: 'No.' }),
    );
    expect(objection.objection.status).toBe('declined');
  });

  it('renders a row in each of the four lists, with no load error', async () => {
    const fixture = TestBed.createComponent(AdminContestsPreview);
    fixture.detectChanges();
    await fixture.whenStable();
    await flush();
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('[data-admin-pair-report]').length).toBe(2);
    expect(el.querySelectorAll('[data-admin-retraction]').length).toBe(1);
    expect(el.querySelectorAll('[data-admin-pair-protest]').length).toBe(1);
    expect(el.querySelectorAll('[data-admin-veto]').length).toBe(2);
    expect(el.textContent).not.toContain('Could not load the Sync Service lists.');
  });
});
