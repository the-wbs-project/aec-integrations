import { CONSOLE_FILTER } from '../admin/console/console-filter';
import { CONSOLE_LABEL_CLASS, CONSOLE_TABLE } from '../admin/console/console-table';

/**
 * The Performance page's class strings (AECI-941). The wireframe reuses the portal's
 * white card, the console table recipe and the console's segmented toggle, so this file
 * re-exports those and adds the few pieces the page owns. One file, so both mounts draw
 * the same page (the admin tab "must look exactly like the vendor page", §1.1).
 */

export const PERF_TABLE = CONSOLE_TABLE;
export const PERF_SEG = CONSOLE_FILTER;
export const PERF_LABEL = CONSOLE_LABEL_CLASS;

/** The white card each section sits in. */
export const PERF_CARD =
  'min-w-0 rounded-card border border-(--border-default) bg-(--surface-base) p-4 md:p-6';

/** A section's one-line description under its heading. */
export const PERF_DESC = 'mt-1 max-w-measure text-t-14 text-(--text-secondary)';

/** A small note under a table. */
export const PERF_FOOT = 'mt-3 max-w-measure text-t-13 text-(--text-secondary)';

/** A big figure in a card. */
export const PERF_FIGURE =
  'mt-1 font-display text-t-24 font-semibold leading-tight tabular-nums lining-nums text-(--text-primary)';

/** A figure that is words, not a number ("Not applicable", "None recorded"). */
export const PERF_FIGURE_WORDS = 'mt-1 text-t-16 font-semibold text-(--text-secondary)';

/** The Bone box for a disclaimer or a cautionary line. */
export const PERF_NOTICE =
  'rounded-control border border-(--border-strong) bg-(--accent-warm) p-4 text-t-14 text-(--text-primary)';

/** The dashed box around operator-only content. Dashed and labelled, never colour alone. */
export const PERF_OPERATOR_BOX =
  'rounded-control border-2 border-dashed border-(--border-strong) p-4';

/** The text marker on a cell a vendor would see as hidden. Text, never colour alone. */
export const PERF_MARK =
  'ms-2 inline-block rounded-mark border border-dashed border-(--text-secondary) px-1.5 text-t-12 font-semibold whitespace-nowrap text-(--text-primary)';

/** The "Not on the public site" badge on an unlisted row, both modes. Solid, not the
 *  operator's dashed marker, because a vendor sees it too. Text, never colour alone. */
export const PERF_UNLISTED_BADGE =
  'inline-block rounded-mark border border-(--border-strong) bg-(--surface-sunken) px-1.5 text-t-12 font-semibold whitespace-nowrap text-(--text-primary)';

/** A loading block. */
export const PERF_SKELETON = 'block rounded-mark bg-(--surface-sunken) motion-safe:animate-pulse';

/** A meter bar's track and fill, beside a count. Decorative: the count carries the number. */
export const PERF_BAR_TRACK = 'block h-2 w-full overflow-hidden rounded-pill bg-(--surface-sunken)';
export const PERF_BAR_FILL = 'block h-full rounded-pill bg-(--accent-primary)';

/** A text-styled button: an action inside a sentence or a table foot. */
export const PERF_LINK_BUTTON =
  'cursor-pointer rounded-mark font-semibold text-(--accent-primary) underline underline-offset-3 hover:text-(--accent-primary-hover) focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary) disabled:cursor-not-allowed disabled:text-(--text-secondary)';

/** A table search box. */
export const PERF_SEARCH_INPUT =
  'aec-field-control w-full rounded-control border bg-(--surface-base) py-2 ps-9 pe-3 text-t-14 text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';
