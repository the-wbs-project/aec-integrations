/**
 * Class sets for controls on the Forest header (AECI-1771). One place, so the
 * link row, the flyout triggers, the account trigger and Sign in cannot drift.
 * Tokens only: Bone ink, the Bone wash for hover, and the Bone focus ring. A
 * Forest ring on a Forest ground is invisible (DESIGN.md §2 "Forest grounds").
 */

/**
 * Bone ring, 3px at a 3px offset, on every control sitting on Forest. A plain
 * utility works because the global `:focus-visible` colour sits in
 * `@layer base` (AECI-1845). Rings inside white panels stay Forest.
 */
export const ON_FOREST_FOCUS_RING =
  'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--focus-ring-on-brand)';

/**
 * A text link in the header row. The `after` copy reserves the weight-600
 * width, so the row does not shift when an item turns active. The caller sets
 * `data-label` to the visible text. The active weight comes from
 * `HEADER_LINK_ACTIVE`.
 */
export const HEADER_LINK =
  'inline-flex flex-col items-center rounded-control px-2.5 py-2.5 text-base font-normal whitespace-nowrap text-(--text-on-brand) transition-colors hover:bg-(--surface-on-brand-wash) after:invisible after:block after:h-0 after:overflow-hidden after:font-semibold after:content-[attr(data-label)] ' +
  ON_FOREST_FOCUS_RING;

/**
 * Fixed widths for the row's text items (AECI-2006). Each is the item's width in
 * Atkinson Hyperlegible Next at weight 600, plus 2px. The fallback face that
 * paints before the web font fits a label only within about 3%, so a width that
 * follows the text moved the nav a few px when the font arrived. A fixed width keeps
 * every item where it is. A new or reworded label needs its own width: measure it in
 * the web font at 600, add 2px, and round up to 0.125rem. The row's 1024px fit must
 * still hold (DESIGN.md §5 Navigation).
 */
export const HEADER_ITEM_WIDTH = {
  /** "Browse", 78px. */
  browse: 'w-[5rem]',
  /** "How we rank", 118px. */
  howWeRank: 'w-[7.5rem]',
  /** "For vendors", 112px. */
  forVendors: 'w-[7.125rem]',
  /** "Sign in", 14px with 16px sides, 78px. */
  signIn: 'w-[5rem]',
} as const;

/** The active route is weight 600 plus `aria-current`, never colour alone. */
export const HEADER_LINK_ACTIVE = 'font-semibold';
