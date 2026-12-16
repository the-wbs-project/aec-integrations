/**
 * The store-backed half of "Needs you now" (AECI-1952, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6.26). One function that turns {@link VendorPortalStore} into the
 * {@link NeedsNowInput} both readers use: the Overview's list and the shell's tab
 * counts. Two readers, one input, one builder (`buildNeedsNow`), so a tab count and the
 * list behind it cannot disagree.
 */
import type { ListVendorContestsResponse, VendorMeResponse } from '@aeci/shared';

import type { VendorPortalStore } from '../vendor-portal-store';
import type { NeedsNowInput } from './vendor-overview-model';

/** Open change requests routed to the vendor (AECI-1008), the Received list's rule. */
export function contestsToDecide(contests: ListVendorContestsResponse): number {
  return contests.received.filter((c) => c.status === 'open').length;
}

/** Open protests on the vendor's decisions with no reply yet and the due date still
 *  ahead (AECI-1009). */
export function protestsToReply(contests: ListVendorContestsResponse, nowMs: number): number {
  return contests.received.filter(
    (c) =>
      c.protest?.status === 'open' &&
      c.protest.reply === null &&
      Date.parse(c.protest.reply_due_at) > nowMs,
  ).length;
}

/**
 * The "Needs you now" input from the store. `integrationsReady` is false while the
 * integrations read is idle, loading or failed, so no conflict is claimed from a list
 * the store does not hold. Read inside a `computed`, so every store change lands.
 */
export function needsNowInputFrom(store: VendorPortalStore, me: VendorMeResponse): NeedsNowInput {
  const status = store.integrationsStatus();
  const contests = store.contests();
  return {
    me,
    integrations: store.integrations(),
    integrationsReady: status !== 'idle' && status !== 'loading' && status !== 'failed',
    contestsToDecide: contestsToDecide(contests),
    protestsToReply: protestsToReply(contests, Date.now()),
    counterpartAddedUnanswered: store.counterpartAddedUnanswered(),
    needs: store.needs(),
  };
}
