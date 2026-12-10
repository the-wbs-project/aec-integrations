/**
 * Ambient type for the side-effect-only web-vitals attribution build that
 * `posthog-js` ships without a `.d.ts` (AECI-2502). Imported by
 * `app/analytics/posthog-client.ts`; it registers its callbacks on
 * `window.__PosthogExtensions__` and exports nothing.
 *
 * This MUST stay a script (no top-level `import`/`export`) so the declaration
 * is a true ambient module. Covered by `tsconfig.app.json`'s `src` glob, and
 * listed explicitly by both spec tsconfigs, like `markdown.d.ts`.
 */
declare module 'posthog-js/dist/web-vitals-with-attribution';
