import {
  suggestMovedIntegrationName,
  type IntegrationMoveCheckResponse,
  type IntegrationMoveOutcomeItem,
  type IntegrationMoveProduct,
  type OwnedIntegration,
  type VendorIntegration,
  type VendorIntegrationMoveRequest,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { ownedRowTitle } from '../components/vendor-owned-row-model';
import { readVendorApiError } from '../vendor-api-error';

/**
 * The pure half of the "Change product" wizard (AECI-2453,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10). Every sentence the wizard shows about a
 * move is built here from the pre-check read (§4.9.6), so the dialog holds no lane
 * logic: it renders `lane`, `reason`, `status` and `outcome` as the server sent them.
 *
 * Plain words (§6.17.8): never attestation, lane, claim, pair key or endpoint. The
 * one exception is the confirm button "Claim and move", which §4.9.10 names.
 */

/** The row the wizard opens on. `title` names it on the "Move another" list. */
export interface MoveTarget {
  readonly id: string;
  readonly title: string;
}

/** What "Move another" carries into the next pass: the same side and new product. */
export interface MovePrefill {
  readonly fromProductId: string;
  readonly toProduct: IntegrationMoveProduct;
}

/** The four counted steps, then the receipt: of a move (`done`) or of a request (`sent`). */
export type MoveStep = 'pick' | 'check' | 'outcome' | 'confirm' | 'done' | 'sent';
export const MOVE_COUNTED_STEPS: readonly MoveStep[] = ['pick', 'check', 'outcome', 'confirm'];

export function moveStepName(step: MoveStep): string {
  switch (step) {
    case 'pick':
      return $localize`:@@vendor.move.step.pick:Pick`;
    case 'check':
      return $localize`:@@vendor.move.step.check:Status check`;
    case 'outcome':
      return $localize`:@@vendor.move.step.outcome:Outcome`;
    case 'confirm':
      return $localize`:@@vendor.move.step.confirm:Confirm`;
    case 'done':
      return $localize`:@@vendor.move.step.done:Moved`;
    case 'sent':
      return $localize`:@@vendor.move.step.sent:Request sent`;
  }
}

/** "1 row of data" or "3 rows of data". */
function count(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** The product the move changes, and the one it keeps, from a read that names a move. */
export function moveSides(check: IntegrationMoveCheckResponse): {
  from: IntegrationMoveProduct;
  unchanged: IntegrationMoveProduct;
  to: IntegrationMoveProduct | null;
} {
  const { a, b } = check.status.products;
  const fromIsA = check.status.from_product_id === a.id;
  return {
    from: fromIsA ? a : b,
    unchanged: fromIsA ? b : a,
    to: check.status.to_product,
  };
}

/** One line of the status check (step 2): a term and what was found. */
export interface MoveStatusLine {
  readonly key: string;
  readonly term: string;
  readonly detail: string;
  /** This finding stops the move (lane 5). Step 2 marks it before step 3 says so. */
  readonly blocks?: boolean;
}

/**
 * Step 2: a plain checklist of what the read found (§4.9.10). Who keeps it up to
 * date, how many rows of data, what another company confirmed, open requests and
 * conversations, links, any removal, and any integration already on the new pair.
 */
export function moveStatusLines(check: IntegrationMoveCheckResponse): MoveStatusLine[] {
  const s = check.status;
  const { from, unchanged, to } = moveSides(check);
  const toName = to?.name ?? '';
  const lines: MoveStatusLine[] = [];
  const owner = s.owner?.name ?? $localize`:@@vendor.move.status.noOwner:No company on file`;
  lines.push({
    key: 'owner',
    term: $localize`:@@vendor.move.status.owner:Kept up to date by`,
    detail: s.claim_and_move
      ? $localize`:@@vendor.move.status.ownerClaimAndMove:${owner}:owner:. Your company has not taken it on yet. Moving it does that first.`
      : owner,
  });
  if (s.connector) {
    const connector = s.connector.name;
    lines.push({
      key: 'connector',
      term: $localize`:@@vendor.move.status.connector:Delivered through`,
      detail: connector,
    });
  }
  const flows = s.data_flows;
  lines.push({
    key: 'flows',
    term: $localize`:@@vendor.move.status.flows:Rows of data`,
    detail:
      flows === 0
        ? $localize`:@@vendor.move.status.flowsNone:None listed`
        : count(
            flows,
            $localize`:@@vendor.move.status.flowsOne:1 row, kept on the move`,
            $localize`:@@vendor.move.status.flowsMany:${flows}:count: rows, kept on the move`,
          ),
  });
  if (s.delivery === 'direct') {
    const n = s.other_confirmations;
    lines.push({
      key: 'confirmations',
      term: $localize`:@@vendor.move.status.confirmations:Confirmed by another company`,
      detail:
        n === 0
          ? $localize`:@@vendor.move.status.confirmationsNone:None`
          : count(
              n,
              $localize`:@@vendor.move.status.confirmationsOne:1 answer`,
              $localize`:@@vendor.move.status.confirmationsMany:${n}:count: answers`,
            ),
    });
  }
  lines.push({
    key: 'contests',
    term: $localize`:@@vendor.move.status.contests:Open change requests`,
    detail: numberOrNone(s.open_contests),
  });
  if (s.delivery === 'sync_service') {
    lines.push({
      key: 'reports',
      term: $localize`:@@vendor.move.status.reports:Open data flow reports`,
      detail: numberOrNone(s.open_reports),
    });
  }
  if (s.delivery === 'direct') {
    lines.push({
      key: 'threads',
      term: $localize`:@@vendor.move.status.threads:Open conversations`,
      detail: numberOrNone(s.open_threads),
    });
  }
  if (s.delivery === 'direct' && s.changed_side_links !== null) {
    const fromName = from.name;
    lines.push({
      key: 'links',
      term: $localize`:@@vendor.move.status.links:Links for ${fromName}:product:`,
      detail: numberOrNone(s.changed_side_links),
    });
  }
  if (s.same_company !== null) {
    const fromName = from.name;
    lines.push({
      key: 'company',
      term: $localize`:@@vendor.move.status.company:Same company`,
      detail: s.same_company
        ? $localize`:@@vendor.move.status.companyYes:Yes. The company that makes ${fromName}:from: also makes ${toName}:to:.`
        : $localize`:@@vendor.move.status.companyNo:No. ${fromName}:from: and ${toName}:to: are made by different companies.`,
    });
  }
  if (s.in_family) {
    const fromName = from.name;
    lines.push({
      key: 'family',
      term: $localize`:@@vendor.move.status.family:One platform`,
      detail: $localize`:@@vendor.move.status.familyYes:${fromName}:from: and ${toName}:to: belong to one platform.`,
    });
  }
  const removal = s.vetoed
    ? $localize`:@@vendor.move.status.removed:A company removed this integration from its product.`
    : s.destination_vetoed
      ? $localize`:@@vendor.move.status.removedThere:A company removed an integration between ${unchanged.name}:other: and ${toName}:to:.`
      : $localize`:@@vendor.move.status.removedNone:None`;
  lines.push({
    key: 'removal',
    term: $localize`:@@vendor.move.status.removal:Removed by a company`,
    detail: removal,
    blocks: s.vetoed || s.destination_vetoed === true,
  });
  if (s.duplicates !== null) {
    const other = unchanged.name;
    const n = s.duplicates.length;
    lines.push({
      key: 'duplicates',
      term: $localize`:@@vendor.move.status.duplicates:Already listed between ${other}:other: and ${toName}:to:`,
      blocks: n > 0,
      detail:
        n === 0
          ? $localize`:@@vendor.move.status.duplicatesNone:None`
          : count(
              n,
              $localize`:@@vendor.move.status.duplicatesOne:1 integration`,
              $localize`:@@vendor.move.status.duplicatesMany:${n}:count: integrations`,
            ),
    });
  }
  return lines;
}

function numberOrNone(n: number): string {
  return n === 0 ? $localize`:@@vendor.move.status.none:None` : String(n);
}

/** One item of the outcome step's three lists, as a sentence. */
export function moveOutcomeItemText(
  item: IntegrationMoveOutcomeItem,
  check: IntegrationMoveCheckResponse,
): string {
  const n = item.count ?? 0;
  const { from, unchanged } = moveSides(check);
  switch (item.item) {
    case 'record':
      return $localize`:@@vendor.move.item.record:The integration and all its details`;
    case 'data_flows':
      return count(
        n,
        $localize`:@@vendor.move.item.flowsOne:1 row of data`,
        $localize`:@@vendor.move.item.flowsMany:${n}:count: rows of data`,
      );
    case 'owner_confirmations':
      return count(
        n,
        $localize`:@@vendor.move.item.ownerOne:Your company's answer on 1 row`,
        $localize`:@@vendor.move.item.ownerMany:Your company's answers on ${n}:count: rows`,
      );
    case 'other_confirmations':
      return count(
        n,
        $localize`:@@vendor.move.item.otherOne:1 answer another company confirmed`,
        $localize`:@@vendor.move.item.otherMany:${n}:count: answers other companies confirmed`,
      );
    case 'open_contests':
      return count(
        n,
        $localize`:@@vendor.move.item.contestsOne:1 open change request`,
        $localize`:@@vendor.move.item.contestsMany:${n}:count: open change requests`,
      );
    case 'open_reports':
      return count(
        n,
        $localize`:@@vendor.move.item.reportsOne:1 open data flow report`,
        $localize`:@@vendor.move.item.reportsMany:${n}:count: open data flow reports`,
      );
    case 'open_threads':
      return count(
        n,
        $localize`:@@vendor.move.item.threadsOne:1 open conversation`,
        $localize`:@@vendor.move.item.threadsMany:${n}:count: open conversations`,
      );
    case 'unchanged_side_links': {
      const name = unchanged.name;
      return count(
        n,
        $localize`:@@vendor.move.item.linksKeptOne:1 link for ${name}:product:`,
        $localize`:@@vendor.move.item.linksKeptMany:${n}:count: links for ${name}:product:`,
      );
    }
    case 'changed_side_links': {
      const name = from.name;
      return count(
        n,
        $localize`:@@vendor.move.item.linksOne:1 link for ${name}:product:`,
        $localize`:@@vendor.move.item.linksMany:${n}:count: links for ${name}:product:`,
      );
    }
    case 'hides_and_locks':
      return $localize`:@@vendor.move.item.hides:Anything AEC Integrations hid or locked on it`;
    case 'pair_address':
      return $localize`:@@vendor.move.item.address:Its page address`;
  }
}

/** The outcome's three lists (§4.9.10), less `pair_address`, which has its own line. */
export function moveOutcomeLists(check: IntegrationMoveCheckResponse): {
  stays: string[];
  cleared: string[];
  moves: string[];
} {
  const outcome = check.outcome;
  if (!outcome) return { stays: [], cleared: [], moves: [] };
  const text = (list: readonly IntegrationMoveOutcomeItem[]) =>
    list.filter((i) => i.item !== 'pair_address').map((i) => moveOutcomeItemText(i, check));
  return {
    stays: text(outcome.kept),
    cleared: text(outcome.cleared),
    moves: text(outcome.rekeyed),
  };
}

/** The module page's "Through" note (§4.9.5), or `null` when the read says none. */
export function moveThroughNote(check: IntegrationMoveCheckResponse): string | null {
  const through = check.status.module_through;
  if (!through) return null;
  const module = through.module.name;
  const platform = through.platform.name;
  const connector = check.status.connector?.name;
  return connector
    ? $localize`:@@vendor.move.through.via:${module}:module:'s page can still list it, in its "Through ${platform}:platform:" group, because it shares data that ${module}:module: holds. There it reads "Via ${connector}:connector:".`
    : $localize`:@@vendor.move.through:${module}:module:'s page can still list it, in its "Through ${platform}:platform:" group, because it shares data that ${module}:module: holds.`;
}

/**
 * What step 3 shows when the caller cannot make the move itself: lanes 3, 4 and 5.
 * `request` (lanes 3 and 4) goes on to a request to AEC Integrations (AECI-2456). The
 * other kinds stop the dialog on step 3.
 */
export interface MoveStop {
  readonly kind: 'restore' | 'duplicate' | 'removal' | 'request';
  readonly text: string;
  /** Lane 5 `duplicate`: the public page of the integration already on record. */
  readonly href: string | null;
}

export const SUPPORT_EMAIL = 'support@aecintegrations.com';

/**
 * Lanes 3, 4 and 5 (§4.9.10). Lane 5 gives the reason, with a link to the existing
 * record or to Restore. Lanes 3 and 4 say in plain words why AEC Integrations has to
 * make the move, and the dialog goes on to the request (§4.9.8). `null` on lanes 1
 * and 2.
 */
export function moveStop(check: IntegrationMoveCheckResponse): MoveStop | null {
  if (check.lane === null || check.lane === 1 || check.lane === 2) return null;
  const { unchanged, to } = moveSides(check);
  const other = unchanged.name;
  const toName = to?.name ?? '';
  switch (check.reason) {
    case 'retired':
      return {
        kind: 'restore',
        text: $localize`:@@vendor.move.stop.retired:This integration is retired. Restore it first, then move it.`,
        href: null,
      };
    case 'vetoed':
      return {
        kind: 'removal',
        text: $localize`:@@vendor.move.stop.vetoed:A company removed this integration from its product. It cannot move while that removal stands.`,
        href: null,
      };
    case 'destination_vetoed':
      return {
        kind: 'removal',
        text: $localize`:@@vendor.move.stop.destinationVetoed:A company removed an integration between ${other}:other: and ${toName}:to:. Nothing can move onto those two products while that removal stands.`,
        href: null,
      };
    case 'duplicate': {
      const live = (check.status.duplicates ?? []).some((d) => !d.retired);
      return {
        kind: 'duplicate',
        text: live
          ? $localize`:@@vendor.move.stop.duplicate:An integration between ${other}:other: and ${toName}:to: is already listed. Moving this one there would list it twice, so it cannot move.`
          : $localize`:@@vendor.move.stop.duplicateRetired:A retired integration between ${other}:other: and ${toName}:to: is already on record. Moving this one there would list it twice, so it cannot move.`,
        href: live && to ? `/products/${unchanged.slug}/integrations/${to.slug}` : null,
      };
    }
    case 'company_change': {
      const from = moveSides(check).from.name;
      return {
        kind: 'request',
        text: $localize`:@@vendor.move.request.companyChange:${toName}:to: is made by a different company than ${from}:from:. The company that makes ${from}:from: has confirmed data, sent a change request or started a conversation on this integration. A move would clear that, so AEC Integrations decides it. Send a request and we will move it or tell you why not.`,
        href: null,
      };
    }
    case 'connector_delivered':
      return {
        kind: 'request',
        text: $localize`:@@vendor.move.request.connector:A connector product delivers this integration, so only AEC Integrations can move it. Send a request and we will move it or tell you why not.`,
        href: null,
      };
    default:
      return {
        kind: 'request',
        text: $localize`:@@vendor.move.request.notOwner:Only the company that keeps this integration up to date can move it, and that is not your company. Send a request and AEC Integrations will move it or tell you why not.`,
        href: null,
      };
  }
}

/** Lanes 3 and 4 end in a request to AEC Integrations (§4.9.8, §4.9.10). */
export function moveIsRequest(check: IntegrationMoveCheckResponse | null): boolean {
  return check?.lane === 3 || check?.lane === 4;
}

/** The sentence above a re-rendered step 3 when a request was refused with a new read. */
export function moveRequestRefusalNotice(
  code: string | null,
  check: IntegrationMoveCheckResponse | null,
): string {
  if (code === 'INTEGRATION_MOVE_NOT_NEEDED' || check?.lane === 1 || check?.lane === 2) {
    return $localize`:@@vendor.move.request.refused.notNeeded:Something changed since you checked. Your company can now move it itself, so nothing was sent. Read the outcome, then continue.`;
  }
  if (code === 'INTEGRATION_CHANGED_WHILE_SAVING') {
    return $localize`:@@vendor.move.request.refused.whileSaving:The integration changed while the request was being sent, so nothing was sent. Read the outcome, then send again.`;
  }
  return $localize`:@@vendor.move.request.refused.changed:Something changed since you checked, so nothing was sent. This is what applies now.`;
}

/**
 * The open request a `409 INTEGRATION_MOVE_REQUEST_EXISTS` names: its id, `''` when the
 * body names none, or `null` for any other error.
 */
export function existingRequestIdFromError(err: unknown): string | null {
  const info = readVendorApiError(err);
  if (!info || info.code !== 'INTEGRATION_MOVE_REQUEST_EXISTS') return null;
  const id = info.details?.['request_id'];
  return typeof id === 'string' ? id : '';
}

/** The caller's open request on this row, or `null`. The newest wins. */
export function openMoveRequestFor(
  requests: readonly VendorIntegrationMoveRequest[],
  integrationId: string,
): VendorIntegrationMoveRequest | null {
  let found: VendorIntegrationMoveRequest | null = null;
  for (const r of requests) {
    if (r.status !== 'open' || r.integration_id !== integrationId) continue;
    if (!found || r.created_at > found.created_at) found = r;
  }
  return found;
}

/** "From {old} to {new}". A product gone from the catalog is named so. Shared with
 *  Messages, so the two read alike. */
export function moveRequestProductsLine(request: VendorIntegrationMoveRequest): string {
  const gone = $localize`:@@vendor.moveRequests.productGone:a product no longer listed`;
  const from = request.from_product?.name ?? gone;
  const to = request.to_product?.name ?? gone;
  return $localize`:@@vendor.moveRequests.products:From ${from}:FROM: to ${to}:TO:`;
}

/** "{A} and {B}": a row's two products, in the read's order. */
export function pairLine(a: IntegrationMoveProduct, b: IntegrationMoveProduct): string {
  const first = a.name;
  const second = b.name;
  return $localize`:@@vendor.move.pairLine:${first}:a: and ${second}:b:`;
}

/** Step 4's before and after lines. The new product takes the changed side's place. */
export function moveBeforeAfter(check: IntegrationMoveCheckResponse): {
  before: string;
  after: string;
} {
  const { a, b } = check.status.products;
  const to = check.status.to_product;
  const fromIsA = check.status.from_product_id === a.id;
  const before = pairLine(a, b);
  if (!to) return { before, after: before };
  return { before, after: fromIsA ? pairLine(to, b) : pairLine(a, to) };
}

// ─── The name in the move (AECI-2481, §4.9.15) ───────────────────────────────

/** Where the confirm step's "Integration name" field starts. */
export interface MoveNameStart {
  /** The row's name now, `null` when it has none. */
  readonly current: string | null;
  /** The field's first value: the suggestion, else the current name, else empty. */
  readonly value: string;
  /** The current name mentioned the old product, and `value` names the new one. */
  readonly suggested: boolean;
  /** AECi locked the name, so the field is read-only and the move never sends it. */
  readonly locked: boolean;
}

/**
 * The field's start for this move: `suggestMovedIntegrationName(name, from, to)`, else
 * the current name. A locked name starts, and stays, as it is. `null` when the read
 * names no move.
 */
export function moveNameStart(check: IntegrationMoveCheckResponse): MoveNameStart | null {
  const to = check.status.to_product;
  if (!to) return null;
  const current = check.status.name ?? null;
  const locked = check.status.name_locked ?? false;
  if (locked) return { current, value: current ?? '', suggested: false, locked };
  const suggestion = suggestMovedIntegrationName(current, moveSides(check).from.name, to.name);
  return { current, value: suggestion ?? current ?? '', suggested: suggestion !== null, locked };
}

/** The hint under the name field. Names both products when the suggestion applied. */
export function moveNameHint(check: IntegrationMoveCheckResponse, start: MoveNameStart): string {
  if (start.suggested) {
    const from = moveSides(check).from.name;
    const to = check.status.to_product?.name ?? '';
    return $localize`:@@vendor.move.name.hintSuggested:The name mentioned ${from}:from:, so we changed it to ${to}:to:. Edit it if you need to.`;
  }
  return $localize`:@@vendor.move.name.hint:Readers see this name on the integration's page. Edit it if it names the old product.`;
}

/** Why the typed name cannot be saved, or `null`. A name on record cannot be cleared. */
export function moveNameProblem(draft: string, start: MoveNameStart): string | null {
  if (start.locked || start.current === null || draft.trim() !== '') return null;
  return $localize`:@@vendor.move.name.required:Enter a name. An integration's name cannot be left empty.`;
}

/**
 * The `name` the move body carries: the trimmed draft when it differs from the
 * current name, else nothing. A locked name is never sent.
 */
export function moveNameToSend(draft: string, start: MoveNameStart): string | undefined {
  if (start.locked) return undefined;
  const name = draft.trim();
  if (name === (start.current ?? '')) return undefined;
  return name === '' ? undefined : name;
}

/** A refused save because AECi locked the name since the read (`409 FIELD_LOCKED_BY_AECI`). */
export function moveNameLockedText(): string {
  return $localize`:@@vendor.move.name.lockedNow:AEC Integrations set this integration's name while you were moving it, so nothing moved. The name stays as they set it. Confirm again to move it.`;
}

/** The read's body, when a refused save carried one in `error.details` (AECI-2448). */
export function moveCheckFromError(err: unknown): {
  check: IntegrationMoveCheckResponse | null;
  code: string | null;
  status: number | null;
} {
  const info = readVendorApiError(err);
  if (!info) return { check: null, code: null, status: null };
  const d = info.details;
  const looksLikeCheck =
    d !== null &&
    typeof d['status'] === 'object' &&
    d['status'] !== null &&
    'lane' in d &&
    'outcome' in d;
  return {
    check: looksLikeCheck ? (d as unknown as IntegrationMoveCheckResponse) : null,
    code: info.code,
    status: info.status,
  };
}

/** The sentence above a re-rendered step 3, by the refusal's code. */
export function moveRefusalNotice(code: string | null): string {
  switch (code) {
    case 'INTEGRATION_MOVE_OUTCOME_CHANGED':
      return $localize`:@@vendor.move.refused.outcomeChanged:Something changed since you checked. The move would now clear items. Read the new outcome, then confirm again.`;
    case 'INTEGRATION_CHANGED_WHILE_SAVING':
      return $localize`:@@vendor.move.refused.whileSaving:The integration changed while it was being moved, so nothing moved. Read the outcome, then confirm again.`;
    default:
      return $localize`:@@vendor.move.refused.changed:Something changed since you checked, so nothing moved. This is what applies now.`;
  }
}

/** A refused save with no new read behind it: the frame conflict of §4.9.7. */
export function moveFrameConflictText(): string {
  return $localize`:@@vendor.move.refused.frameConflict:One type of data on this integration is listed in each direction and as both ways at once, so it cannot be turned around for the new products. Nothing moved. To move it, email ${SUPPORT_EMAIL}:email:.`;
}

/**
 * The receipt's "Move another from {product}" list (§4.9.10): the caller's other
 * live rows on the product it just left, from the endpoint list and the owned list.
 * An owns-both row is listed once. A to Z, then by id.
 */
export function moveAnotherTargets(
  fromProductId: string,
  movedId: string,
  entries: readonly VendorIntegration[],
  owned: readonly OwnedIntegration[],
): MoveTarget[] {
  const seen = new Set<string>([movedId]);
  const out: MoveTarget[] = [];
  for (const e of entries) {
    if (!e.is_owner || e.retired_at !== null || seen.has(e.id)) continue;
    if (e.context_product.id !== fromProductId && e.other_product.id !== fromProductId) continue;
    seen.add(e.id);
    out.push({ id: e.id, title: e.name ?? pairLine(e.context_product, e.other_product) });
  }
  for (const row of owned) {
    if (row.retired_at !== null || seen.has(row.id)) continue;
    if (row.product_a.id !== fromProductId && row.product_b.id !== fromProductId) continue;
    seen.add(row.id);
    out.push({ id: row.id, title: ownedRowTitle(row) });
  }
  return out.sort((x, y) => compareText(x.title, y.title) || compareText(x.id, y.id));
}

/**
 * The slug the moved row's portal page sits under: the routed product while the row
 * still names it, else a product the caller holds on the new pair. An owned row the
 * caller holds no product of is listed on every product tab, so the routed product
 * serves it.
 */
export function movedContextSlug(input: {
  routed: { id: string; slug: string };
  products: { a: IntegrationMoveProduct; b: IntegrationMoveProduct };
  connectorId: string | null;
  mine: ReadonlySet<string>;
}): string {
  const { routed, products, connectorId, mine } = input;
  if (routed.id === products.a.id || routed.id === products.b.id || routed.id === connectorId) {
    return routed.slug;
  }
  if (mine.has(products.a.id)) return products.a.slug;
  if (mine.has(products.b.id)) return products.b.slug;
  return routed.slug;
}
