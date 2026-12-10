import type { AdminThreadRow, ThreadCloseCause, ThreadClosedReason } from '@aeci/shared';

/**
 * Why a thread closed, as the operator reads it (§15.10). A move closes through the
 * `claim_removed` path, so its cause decides the label: the data was not removed, the
 * integration moved (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9, AECI-2466).
 */
export function closedReasonLabel(
  reason: ThreadClosedReason,
  cause: ThreadCloseCause | null = null,
): string {
  if (cause === 'integration_moved') {
    return $localize`:@@admin.threads.closed.moved:Closed: integration moved`;
  }
  switch (reason) {
    case 'retired':
      return $localize`:@@admin.threads.closed.retired:Closed: integration retired`;
    case 'withdrawn':
      return $localize`:@@admin.threads.closed.withdrawn:Closed: row withdrawn by its adder`;
    case 'claim_removed':
      return $localize`:@@admin.threads.closed.removed:Closed: row removed`;
    case 'not_attestable':
      return $localize`:@@admin.threads.closed.notAttestable:Closed: now connector-powered`;
  }
}

/** The row's state in one word or phrase: open, or closed and why. */
export function threadStateLabel(
  thread: Pick<AdminThreadRow, 'closed_reason' | 'closed_cause'>,
): string {
  return thread.closed_reason
    ? closedReasonLabel(thread.closed_reason, thread.closed_cause)
    : $localize`:@@admin.threads.state.open:Open`;
}

/** What the thread is about: its data object, or a fallback when the vocabulary lost it. */
export function threadSubject(thread: Pick<AdminThreadRow, 'data_object'>): string {
  return thread.data_object?.name ?? $localize`:@@admin.threads.subject.unknown:Unknown data row`;
}

/** "{Company A} and {Company B}", the two companies stamped on the thread. */
export function threadCompanies(thread: Pick<AdminThreadRow, 'vendor_a' | 'vendor_b'>): string {
  const a = thread.vendor_a.name;
  const b = thread.vendor_b.name;
  return $localize`:@@admin.threads.companies:${a}:A: and ${b}:B:`;
}
