/**
 * AECI-1682: what one axe scan in the e2e suite found, kept for the dated record.
 *
 * Every e2e spec runs axe through `new AxeBuilder({ page }).analyze()`. The
 * `_axeCapture` fixture in `fixtures.ts` wraps `analyze()` so each scan's URL and
 * violations reach the test's `axe-scans` attachment. `axe-summary-reporter.ts`
 * collects those attachments into `apps/web/e2e-axe-summary.json`, one per shard.
 * `scripts/axe-run-record.mjs` reads the shard files into
 * `axe-run-records.jsonl` on the `axe-records` branch.
 *
 * A scan records what axe returned, not what the spec asserted. A spec that
 * tolerates a violation (an allowlist, an impact filter) still shows it here.
 */

/** The attachment name the fixture writes and the reporter reads. */
export const AXE_ATTACHMENT = 'axe-scans';

/**
 * The fixture's list of main-frame documents a test committed (path and query).
 * The nightly `summary-reporter.ts` reads it to say whether a test reached its route.
 */
export const NAVIGATIONS_ATTACHMENT = 'page-navigations';

export const IMPACTS = ['critical', 'serious', 'moderate', 'minor'] as const;
export type Impact = (typeof IMPACTS)[number];

export type ViolationsByImpact = Record<Impact, number>;

export interface AxeScan {
  /** Path and query of the scanned page. The origin is always the local stack. */
  readonly url: string;
  /** Violated rules, counted once per rule. */
  readonly violationsByImpact: ViolationsByImpact;
  readonly violations: ReadonlyArray<{
    readonly ruleId: string;
    readonly impact: Impact | null;
    readonly nodes: number;
  }>;
}

/** The slice of axe's results this module reads. */
export interface AxeResultsLike {
  readonly url?: string;
  readonly violations?: ReadonlyArray<{
    readonly id: string;
    readonly impact?: string | null;
    readonly nodes?: readonly unknown[];
  }>;
}

export function zeroByImpact(): ViolationsByImpact {
  return { critical: 0, serious: 0, moderate: 0, minor: 0 };
}

function isImpact(value: unknown): value is Impact {
  return typeof value === 'string' && (IMPACTS as readonly string[]).includes(value);
}

/** Path and query of a URL; the input unchanged when it does not parse. */
export function pathOf(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

export function scanOf(results: AxeResultsLike): AxeScan {
  const byImpact = zeroByImpact();
  const violations = (results.violations ?? []).map((v) => {
    const impact = isImpact(v.impact) ? v.impact : null;
    if (impact) byImpact[impact] += 1;
    return { ruleId: v.id, impact, nodes: v.nodes?.length ?? 0 };
  });
  return { url: pathOf(results.url), violationsByImpact: byImpact, violations };
}
