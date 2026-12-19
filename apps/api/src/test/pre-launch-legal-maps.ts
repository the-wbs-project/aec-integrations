/**
 * AECI-2479: the legal version maps as they stood before the first in-force versions
 * became current. Every version is a draft, no version is dated, and nothing is upcoming.
 *
 * Many specs were written for that world: they build their own published rows, upcoming
 * entries and acceptances on top of it. Since bump day the real maps date Vendor Terms 1.5,
 * Managed Plan Agreement 1.2, Terms 1.2 and Privacy 1.2, so a spec that read them would
 * see versions in force with no row. A spec that needs the old world pins it:
 *
 *   vi.mock('@aeci/shared/api/agreements', async (importOriginal) => ({
 *     ...(await importOriginal<typeof import('@aeci/shared/api/agreements')>()),
 *     ...(await import('../test/pre-launch-legal-maps')).PRE_LAUNCH_LEGAL_MAPS,
 *   }));
 *
 * The mock reaches `LEGAL_IN_FORCE_MAPS` too, because `legal-in-force.ts` imports the same
 * module. Text hashes are not pinned: every version keeps its hash for good.
 */
const AGREEMENT_EFFECTIVE_ON: Record<string, Record<string, string | null>> = {
  vendor_terms: { '1.0': null, '1.1': null, '1.2': null, '1.3': null, '1.4': null },
  managed_plan: { '1.0': null, '1.1': null },
};
const AGREEMENT_KNOWN: Record<string, readonly string[]> = {
  vendor_terms: ['1.0', '1.1', '1.2', '1.3', '1.4'],
  managed_plan: ['1.0', '1.1'],
};
const POLICY_KNOWN: Record<string, readonly string[]> = {
  listing_accuracy: ['1.0', '1.1'],
  review_guidelines: ['1.0', '1.1'],
};

/**
 * The exports the old world changes. The three functions are re-implemented over the pinned
 * maps, because the real ones read the module's own constants, which a mock cannot reach.
 */
export const PRE_LAUNCH_LEGAL_MAPS = {
  legalAgreementEffectiveOn: (document: string, version: string): string | null =>
    AGREEMENT_EFFECTIVE_ON[document]?.[version] ?? null,
  isKnownLegalAgreementVersion: (document: string, version: string): boolean =>
    (AGREEMENT_KNOWN[document] ?? []).includes(version),
  isKnownLegalPolicyVersion: (
    policy: string,
    version: string,
    upcoming: Readonly<Record<string, { version: string } | undefined>> = {},
  ): boolean =>
    (POLICY_KNOWN[policy] ?? []).includes(version) || upcoming[policy]?.version === version,
  LEGAL_AGREEMENT_CURRENT_VERSIONS: { vendor_terms: '1.4', managed_plan: '1.1' },
  LEGAL_AGREEMENT_UPCOMING_VERSIONS: {},
  LEGAL_AGREEMENT_KNOWN_VERSIONS: AGREEMENT_KNOWN,
  LEGAL_AGREEMENT_EFFECTIVE_ON: AGREEMENT_EFFECTIVE_ON,
  LEGAL_POLICY_CURRENT_VERSIONS: { listing_accuracy: '1.1', review_guidelines: '1.1' },
  LEGAL_POLICY_UPCOMING_VERSIONS: {},
  LEGAL_POLICY_KNOWN_VERSIONS: POLICY_KNOWN,
  LEGAL_READER_CURRENT_VERSIONS: { terms: '1.1', privacy: '1.1' },
  LEGAL_READER_UPCOMING_VERSIONS: {},
  LEGAL_READER_KNOWN_VERSIONS: { terms: ['1.0', '1.1'], privacy: ['1.0', '1.1'] },
  LEGAL_READER_EFFECTIVE_ON: {
    terms: { '1.0': null, '1.1': null },
    privacy: { '1.0': null, '1.1': null },
  },
};
