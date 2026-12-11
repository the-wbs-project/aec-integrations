# My stack mock-ups, December 2026

Chris signed off this set on 2026-12-10. It is the design contract for the My stack UI rebuild
(AECI-2476 and its sub-issues). `docs/MY_STACK_SPEC.md` §6 and §13 describe the same design in
words.

**The screenshots in `shots/` are the reference.** Each screen has a `<screen>-1440.png` and a
`<screen>-390.png`, the desktop and phone widths. A build matches those images.

The HTML screens need the running app's styles to render fully. Each one is a server-rendered page
of the app with the mock-up markup put in, and it links `assets/app.css` and the app's fonts. Those
files are not in the repo (Chris, 2026-12-10): with them and the build scripts the folder was
18 MB. Opened as they are, the screens show their structure and text in fallback fonts with most
styles missing. Use them to read the markup and the copy, not the look.

- `index.html` lists every screen with its two screenshots.
- `PLAN.md` is the plan the mock-ups were drawn from. Its "Rulings after sign-off" section records
  what changed once Chris reviewed the screens. Those rulings win where the plan's older text
  differs.
- `assets/mock.css` holds the mock-up-only classes. Classes named `mk-*` are not app classes. A
  build uses the app's own components and tokens to reach the same result.
- Labels such as "Mock-up label: default state" mark a state drawn side by side. The real page shows
  one state at a time.

The screenshots were recompressed without loss when they were committed. Together they are about
6.4 MB.
