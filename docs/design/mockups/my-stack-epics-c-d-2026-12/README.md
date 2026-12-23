# My stack epics C and D: mock-ups and plan, December 2026

**Status: waiting for Chris.** Nothing here is signed off and nothing is built. Epic C is AECI-2210.
Epic D is AECI-2211. The governing spec is `docs/MY_STACK_SPEC.md` §7 to §12.

1. Read `RULINGS.md`. It holds the decisions that block the build.
2. Open `index.html` in a browser. It shows every screen and links each one.
3. Read `PLAN.md` for the build order.

**The screenshots in `shots/` are the reference.** Each screen has a `<screen>-1440.png` and a
`<screen>-390.png`, the desktop and phone widths.

- Each HTML file holds its own styles. The fonts are not in this folder. The files read them from
  `apps/web/public/fonts/` in the repo, and fall back to system fonts anywhere else.
- A dashed yellow label is a note for the reader, not product UI. A green label marks the
  recommended option.
- The styles are hand-written copies of the `DESIGN.md` tokens. A build uses the app's own components.
- People, companies, dates and counts are invented. No stack table was read to make them.
