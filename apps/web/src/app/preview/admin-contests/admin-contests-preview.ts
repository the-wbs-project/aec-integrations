import { Component, Injectable } from '@angular/core';

import type {
  AdminDecidePairContestInput,
  AdminDecidePairProtestInput,
  AdminDecideVetoObjectionInput,
  AdminPairContest,
  AdminPairContestResponse,
  AdminPairContestsResponse,
  AdminVeto,
  AdminVetoesResponse,
  AdminContest,
  ContestProtest,
  DecideContestInput,
  DecideContestProtestInput,
  ListAdminContestsQuery,
  ListAdminContestsResponse,
  PairRightPair,
  RemovalEndReason,
  VetoObjectionResponse,
  VetoWriteResponse,
} from '@aeci/shared';

import { AdminContestsApi } from '../../admin/contests/admin-contests-api';
import { ContestQueue } from '../../admin/contests/contest-queue';

/**
 * AECI-1009 — the `/admin/contests` queue, fed synthetic rows through a
 * component-provided fake of {@link AdminContestsApi}, so the Protests view and
 * its decision form, and the Sync Service section's four lists (AECI-2245: reports,
 * retractions, reviews of an owner's answer and removals, one record or more each),
 * can be reviewed, axe-scanned and `impeccable detect`-ed
 * without an admin session (the real route is behind the SSR admin gate, which a
 * dev server cannot pass without minting a real session).
 *
 * Dev-only, like every `/preview` route: blocked on the public tiers by the SSR
 * Worker (`isPreviewPath`). Decisions resolve locally and write nothing.
 */
const DAY = 86_400_000;
const days = (n: number): string => new Date(Date.now() + n * DAY).toISOString();
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const PROCORE = { id: uuid(11), name: 'Procore', slug: 'procore', logo_url: null };
const SUMMIT = {
  id: uuid(12),
  name: 'Summit Estimating',
  slug: 'summit-estimating',
  logo_url: null,
};

function contest(over: Partial<AdminContest> & { id: string }): AdminContest {
  return {
    integration: {
      id: uuid(20),
      name: 'Procore Sync for Summit',
      source_product: PROCORE,
      target_product: SUMMIT,
      pair_path: '/products/procore/integrations/summit-estimating',
      anchor: 'integration',
      connector: null,
    },
    field: 'docs_url',
    current_value: 'https://support.procore.com/old-guide',
    proposed_value: 'https://support.procore.com/summit-setup',
    current_label: null,
    proposed_label: null,
    live_value: 'https://support.procore.com/old-guide',
    live_label: null,
    value_stale: false,
    accept_note_required: false,
    accept_source_required: false,
    reason: 'The old guide was retired in August and now redirects to a blank page.',
    routed_to: 'aeci',
    status: 'open',
    submitter_vendor: { id: uuid(101), name: 'Summit Estimating' },
    owner_vendor: { id: uuid(102), name: 'Procore Technologies' },
    decision_note: null,
    decided_at: null,
    upstream_linear_issue_id: null,
    upstream_linear_issue_url: null,
    created_at: days(-2),
    updated_at: days(-2),
    protest: null,
    owner_changed: false,
    ...over,
  };
}

const OPEN_PROTEST: ContestProtest = {
  status: 'open',
  basis: 'declined',
  reason:
    'Both the App Store listing and the setup guide use the longer name, and customers search for it by that name.',
  evidence_urls: ['https://apps.example.com/summit-listing', 'https://docs.example.com/setup'],
  protested_at: days(-3),
  reply_due_at: days(11),
  reply: null,
  reply_evidence_urls: [],
  replied_at: null,
  decision_note: null,
  decided_at: null,
};

const PROTESTS: readonly AdminContest[] = [
  contest({
    id: uuid(301),
    field: 'name',
    current_value: 'Procore Sync',
    proposed_value: 'Procore Sync for Summit Estimating',
    live_value: 'Procore Sync',
    routed_to: 'owner',
    status: 'declined',
    decision_note: 'Our release notes use the short name.',
    decided_at: days(-5),
    created_at: days(-9),
    protest: OPEN_PROTEST,
  }),
  contest({
    id: uuid(302),
    field: 'maturity',
    current_value: 'Beta',
    proposed_value: 'Generally available',
    live_value: 'Beta',
    reason: 'It left beta in 2026.2.',
    routed_to: 'owner',
    status: 'declined',
    created_at: days(-50),
    decided_at: days(-20),
    protest: {
      ...OPEN_PROTEST,
      basis: 'silence',
      reason: 'Our release notes call it generally available, and the owner never answered.',
      evidence_urls: [],
      protested_at: days(-18),
      reply_due_at: days(-4),
      reply: 'The Procore half is still gated behind a beta flag.',
      replied_at: days(-10),
    },
  }),
];

const CONTESTS: readonly AdminContest[] = [
  contest({ id: uuid(201) }),
  // AECI-1191: the owner claimed this row, so an accept changes their listing and
  // the form requires a note.
  contest({
    id: uuid(203),
    field: 'name',
    current_value: 'Procore Sync',
    proposed_value: 'Procore Sync for Summit Estimating',
    live_value: 'Procore Sync',
    reason: 'Customers search for the integration by its full name.',
    accept_note_required: true,
    accept_source_required: true,
  }),
  // AECI-1092: a contest on a connector-evidenced pair, routed to AECi.
  contest({
    id: uuid(202),
    integration: {
      id: uuid(21),
      name: 'Procore to Summit via Kroo',
      source_product: PROCORE,
      target_product: SUMMIT,
      pair_path: '/products/procore/integrations/summit-estimating',
      anchor: 'evidenced_pair',
      connector: { id: uuid(13), name: 'Kroo Connector', slug: 'kroo-connector', logo_url: null },
    },
    field: 'direction',
    current_value: 'a_to_b',
    proposed_value: 'both',
    live_value: 'a_to_b',
    reason: 'Kroo syncs cost codes back from Summit too.',
    owner_vendor: { id: uuid(103), name: 'Kroo' },
  }),
];

/**
 * The Sync Service section's records (AECI-2042, `ADMIN_PANEL_SPEC.md` §5.12). AECI-2245:
 * every list holds a record, so axe reads each console table and its chips in a real
 * browser, contrast included.
 */
const PAIR: PairRightPair = {
  integration_id: uuid(530),
  anchor: 'evidenced_pair',
  name: 'Procore and Acumatica (Rivets Sync)',
  connector: { id: uuid(520), slug: 'rivets-sync', name: 'Rivets Sync' },
  product_a: { id: uuid(510), slug: 'procore', name: 'Procore' },
  product_b: { id: uuid(511), slug: 'acumatica', name: 'Acumatica' },
};
/** A pair with no listing name, so the section names it from its products. */
const SAGE_PAIR: PairRightPair = {
  integration_id: uuid(531),
  anchor: 'evidenced_pair',
  name: null,
  connector: { id: uuid(521), slug: 'agave', name: 'Agave' },
  product_a: { id: uuid(512), slug: 'sage-intacct', name: 'Sage Intacct' },
  product_b: { id: uuid(513), slug: 'summit-estimating', name: 'Summit Estimating' },
};

function pairContest(over: Partial<AdminPairContest> & { id: string }): AdminPairContest {
  return {
    kind: 'existence',
    pair: PAIR,
    flow: null,
    reason: 'We have never offered this integration.',
    submitter_vendor_id: uuid(503),
    submitter_name: 'Acumatica Inc',
    routed_to: 'aeci',
    owner_vendor_id: null,
    owner_name: null,
    status: 'open',
    decision_note: null,
    decided_at: null,
    accept_mode: null,
    protest: null,
    protest_closes_at: null,
    cooldown_until: null,
    created_at: days(-4),
    updated_at: days(-4),
    key_rows: null,
    retract_by: null,
    ...over,
  };
}

/** Open reports: one AEC Integrations decides, with the accept preview's listings, and
 *  one with the owner of a claimed pair, read-only here. */
const PAIR_REPORTS: readonly AdminPairContest[] = [
  pairContest({
    id: uuid(550),
    pair: SAGE_PAIR,
    reason: 'Agave lists no Summit Estimating connector, and we have never built one.',
    submitter_vendor_id: uuid(504),
    submitter_name: 'Summit Estimating',
    key_rows: [
      {
        id: uuid(551),
        anchor: 'evidenced_pair',
        name: 'Sage Intacct and Summit Estimating (Agave)',
        owner_vendor_id: uuid(505),
        owner_name: 'Agave',
        held: 'vendor',
        retired: false,
      },
      {
        id: uuid(552),
        anchor: 'integration',
        name: 'Summit Estimating to Sage Intacct',
        owner_vendor_id: null,
        owner_name: null,
        held: 'aeci',
        retired: false,
      },
    ],
  }),
  pairContest({
    id: uuid(555),
    kind: 'data_flow',
    flow: {
      claim_id: uuid(556),
      data_object_slug: 'submittals',
      data_object_name: 'Submittals',
      current_direction: 'both',
      proposed_direction: 'a_to_b',
    },
    reason: 'Submittals only go from Procore to Acumatica.',
    routed_to: 'owner',
    owner_vendor_id: uuid(501),
    owner_name: 'Rivets',
    created_at: days(-1),
    updated_at: days(-1),
  }),
];

/** An accepted existence report whose AECi-held listing is past its retract-by date. */
const PAIR_RETRACTIONS: readonly AdminPairContest[] = [
  pairContest({
    id: uuid(560),
    pair: { ...SAGE_PAIR, integration_id: uuid(561), name: 'Sage Intacct and Procore (Agave)' },
    status: 'accepted',
    decision_note: 'Agave confirmed it has no Procore connector for Sage Intacct.',
    decided_at: days(-9),
    created_at: days(-12),
    updated_at: days(-9),
    key_rows: [
      {
        id: uuid(562),
        anchor: 'integration',
        name: 'Sage Intacct and Procore',
        owner_vendor_id: null,
        owner_name: null,
        held: 'aeci',
        retired: false,
      },
    ],
    retract_by: days(-2),
  }),
];

/** AECI-2110: the review of an owner's answer, reply still open. */
const PAIR_PROTESTS: readonly AdminPairContest[] = [
  pairContest({
    id: uuid(540),
    kind: 'data_flow',
    flow: {
      claim_id: uuid(541),
      data_object_slug: 'rfis',
      data_object_name: 'RFIs',
      current_direction: 'a_to_b',
      proposed_direction: null,
    },
    reason: 'We do not send RFIs to this product.',
    routed_to: 'owner',
    owner_vendor_id: uuid(501),
    owner_name: 'Rivets',
    status: 'declined',
    decision_note: 'RFIs sync on the Pro plan.',
    decided_at: days(-3),
    protest: {
      status: 'open',
      basis: 'declined',
      reason: 'Rivets’ own help page lists RFIs as not supported.',
      evidence_urls: ['https://help.rivets.example/sync/rfis'],
      protested_at: days(-1),
      reply_due_at: days(13),
      reply: null,
      reply_evidence_urls: [],
      replied_at: null,
      decision_note: null,
      decided_at: null,
    },
    created_at: days(-10),
    updated_at: days(-1),
  }),
];

/** Removals in force: one with an objection past its answer-by date, one without. */
const VETOES: readonly AdminVeto[] = [
  {
    id: uuid(570),
    pair: PAIR,
    vendor_id: uuid(503),
    vendor_name: 'Acumatica Inc',
    reason_code: 'not_authorised',
    reason: 'We have not authorised it for our product',
    filed_at: days(-12),
    in_force: true,
    ended_at: null,
    ended_how: null,
    end_reason: null,
    end_note: null,
    objection: {
      id: uuid(571),
      ground: 'unauthorised_account',
      explanation: 'The removal was filed from a seat that left Acumatica in October.',
      source_url: null,
      vendor_name: 'Rivets',
      status: 'open',
      decision_note: null,
      decided_at: null,
      created_at: days(-9),
    },
    other_vetoes_in_force: 0,
    updated_at: days(-9),
    owner_name: 'Rivets',
    objection_answer_due: days(-1),
  },
  {
    id: uuid(575),
    pair: SAGE_PAIR,
    vendor_id: uuid(504),
    vendor_name: 'Summit Estimating',
    reason_code: 'no_longer_work_with',
    reason: 'We no longer work with this company',
    filed_at: days(-3),
    in_force: true,
    ended_at: null,
    ended_how: null,
    end_reason: null,
    end_note: null,
    objection: null,
    other_vetoes_in_force: 1,
    updated_at: days(-3),
    owner_name: null,
    objection_answer_due: null,
  },
];

// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- component-provided preview fake
@Injectable()
export class PreviewAdminContestsApi extends AdminContestsApi {
  override async listContests(
    query: Partial<ListAdminContestsQuery> = {},
  ): Promise<ListAdminContestsResponse> {
    const rows =
      query.protest_status !== undefined
        ? PROTESTS.filter((c) => c.protest?.status === query.protest_status)
        : CONTESTS.filter((c) => c.status === (query.status ?? 'open'));
    return { data: structuredClone([...rows]), page: 1, perPage: 100, total: rows.length };
  }

  override async listPairContests(
    query: { protests?: boolean; retractions?: boolean } = {},
  ): Promise<AdminPairContestsResponse> {
    const rows = query.protests
      ? PAIR_PROTESTS
      : query.retractions
        ? PAIR_RETRACTIONS
        : PAIR_REPORTS;
    return { data: structuredClone([...rows]) };
  }

  override async listVetoes(): Promise<AdminVetoesResponse> {
    return { data: structuredClone([...VETOES]) };
  }

  override async decidePairContest(
    id: string,
    input: AdminDecidePairContestInput,
  ): Promise<AdminPairContestResponse> {
    const row = PAIR_REPORTS.find((c) => c.id === id) ?? PAIR_REPORTS[0]!;
    return {
      contest: {
        ...row,
        status: input.decision === 'accept' ? 'accepted' : 'declined',
        decision_note: input.note ?? null,
        decided_at: new Date().toISOString(),
      },
    };
  }

  override async liftVeto(
    id: string,
    endReason: RemovalEndReason,
    note: string,
  ): Promise<VetoWriteResponse> {
    const {
      owner_name: _owner,
      objection_answer_due: _due,
      ...veto
    } = VETOES.find((v) => v.id === id) ?? VETOES[0]!;
    const now = new Date().toISOString();
    return {
      veto: {
        ...veto,
        in_force: false,
        ended_at: now,
        ended_how: 'lifted',
        end_reason: endReason,
        end_note: note,
        updated_at: now,
      },
      pair_public: veto.other_vetoes_in_force === 0,
    };
  }

  override async decideVetoObjection(
    id: string,
    body: AdminDecideVetoObjectionInput,
  ): Promise<VetoObjectionResponse> {
    const objection =
      VETOES.find((v) => v.objection?.id === id)?.objection ?? VETOES[0]!.objection!;
    return {
      objection: {
        ...objection,
        status: body.decision === 'accept' ? 'accepted' : 'declined',
        decision_note: body.note,
        decided_at: new Date().toISOString(),
      },
    };
  }

  override async decidePairProtest(
    id: string,
    input: AdminDecidePairProtestInput,
  ): Promise<AdminPairContestResponse> {
    const row = PAIR_PROTESTS.find((c) => c.id === id) ?? PAIR_PROTESTS[0]!;
    return {
      contest: {
        ...row,
        protest: row.protest && {
          ...row.protest,
          status: input.decision,
          decision_note: input.note,
          decided_at: new Date().toISOString(),
        },
      },
    };
  }

  override async decide(id: string, input: DecideContestInput): Promise<AdminContest> {
    return contest({ id, status: input.decision === 'accept' ? 'accepted' : 'declined' });
  }

  override async decideProtest(
    id: string,
    input: DecideContestProtestInput,
  ): Promise<AdminContest> {
    const row = PROTESTS.find((c) => c.id === id) ?? contest({ id });
    return {
      ...row,
      protest: row.protest && {
        ...row.protest,
        status: input.decision === 'uphold' ? 'upheld' : 'rejected',
        decision_note: input.note,
        decided_at: new Date().toISOString(),
      },
    };
  }
}

@Component({
  selector: 'app-admin-contests-preview',
  imports: [ContestQueue],
  providers: [{ provide: AdminContestsApi, useClass: PreviewAdminContestsApi }],
  template: `
    <div class="mx-auto max-w-5xl px-6 py-10">
      <h1
        class="mb-6 text-2xl font-bold text-(--text-primary)"
        i18n="@@preview.adminContests.heading"
      >
        Admin: change requests (preview)
      </h1>
      <aec-contest-queue />
    </div>
  `,
})
export class AdminContestsPreview {}
