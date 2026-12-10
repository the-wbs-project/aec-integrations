/**
 * The info pop-out's size and place (AECI-2022, DESIGN.md "Info pop-out"): a
 * `<button popovertarget>` "i" with `.aec-info-pop-trigger` and a native `[popover]`
 * panel with `.aec-popover .aec-info-pop`. The panel ships in the server HTML and
 * opens with no script.
 *
 * Each instance sets `--aec-pop-anchor` (a dashed ident, unique on the page) on both
 * the trigger and the panel, so many pop-outs on one page each hang under their own
 * "i". The browser draws the panel in the top layer, so no card edge clips it. With
 * CSS anchor positioning it opens under the "i", above it when the room below runs
 * out, and stays inside the screen edges. Without it (Firefox, 2026-11) it stays
 * centred, as a small dialog. Either way it scrolls inside itself on a short screen.
 *
 * A component `styles` entry, not a `styles.css` rule: every user is a lazy route, so
 * this stays out of the initial bundle and its budget.
 */
export const INFO_POP_STYLES = `
  .aec-info-pop {
    width: min(90vw, 22rem);
    max-height: min(80dvh, 32rem);
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  @supports (position-anchor: --a) {
    .aec-info-pop-trigger {
      anchor-name: var(--aec-pop-anchor);
    }
    .aec-info-pop {
      position-anchor: var(--aec-pop-anchor);
      inset: auto;
      /* The area under the "i", the full screen wide. Its height is the room left
         below, so max-height caps the panel there and it scrolls inside itself. The
         UA's popover height (fit-content) would not shrink to that room. */
      position-area: block-end span-all;
      height: auto;
      max-height: min(calc(100% - 1.125rem), 32rem);
      /* Under 96px of room the panel no longer fits, so flip-block moves it above. */
      min-height: 6rem;
      margin: 6px 0 0;
      /* Starts under the "i", and slides back in rather than run off a narrow screen. */
      left: clamp(0.75rem, anchor(left), calc(100% - min(90vw, 22rem) - 0.75rem));
      position-try-fallbacks: flip-block;
    }
  }
`;
