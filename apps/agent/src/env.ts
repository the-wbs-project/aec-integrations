/**
 * Worker bindings + vars for the AECi agent Worker (spike).
 *
 * Hand-written in the `apps/datatool` style rather than generated: `wrangler
 * types` would also emit Flue's generated `FLUE_*` Durable Object namespaces,
 * which are build outputs and must not be hand-authored or checked in.
 *
 * Everything below is APPLICATION-owned — the bindings this Worker declares in
 * its own `wrangler.jsonc`. Flue's per-agent Durable Object bindings are added
 * to the resolved config by the Vite plugin and are deliberately absent here.
 */

export type Env = {
  // ── D1: the application database (ADR 0016), read-only for this Worker ─────
  //    `aeci-app-production` on BOTH wrangler blocks (AECI-2486), with
  //    `remote: true` so `vite dev` reads it too. Read-only is enforced by our
  //    code, not the binding: `src/read-only.spec.ts` scans for write SQL. This
  //    Worker never migrates the schema; apps/api owns it, which is why there
  //    is no `migrations_dir` in wrangler.jsonc.
  DB: D1Database;

  // ── Workers AI binding ─────────────────────────────────────────────────────
  //    Flue reaches Claude through this binding (`cloudflare/anthropic/...`),
  //    routed through AI Gateway Unified Billing, so no provider API key is
  //    needed. See `src/model.ts`.
  AI: Ai;

  // ── AI Search (formerly AutoRAG) ───────────────────────────────────────────
  //    A NAMESPACE binding (`ai_search_namespaces`), not an instance binding:
  //    the namespace `default` always exists, so this can be declared before
  //    any instance is created. AI Search does not run locally, so the binding
  //    carries `remote: true` and `wrangler dev` proxies to the deployed
  //    service. Typed loosely because @cloudflare/workers-types does not yet
  //    ship a type for it.
  AI_SEARCH: unknown;

  // ── R2: the agent's corpus bucket ──────────────────────────────────────────
  //    Holds the documents indexed by AI Search. Populated in a later step.
  CORPUS: R2Bucket;

  // ── Service binding to the private API Worker ──────────────────────────────
  //    `aeci-api-production` on both blocks (AECI-2486), `remote: true` in dev.
  //    Same seam apps/web uses (`env.API`).
  API: Fetcher;

  // ── Vars (plain, public) ───────────────────────────────────────────────────
  /** `preview` or `production` — the deploy tier, not a Flue concept. */
  ENV?: string;
  /** Default effort level: `low`, `medium` or `high`. Absent or anything
   *  else → `low`. Read by `modelEffort()` in `src/model.ts`. A conversation
   *  created with `initialData.effort` overrides it (AECI-2557). */
  MODEL_EFFORT?: string;
  /** Which checker `POST /check` runs after an answer: `clef` or `sonnet` (AECI-2496). Absent or
   *  anything else → `clef`. Read by `accuracyCheckerOf()` in `src/lib/chat-config.ts`. */
  ACCURACY_CHECKER?: string;
  /** PostHog ingest origin (`https://us.i.posthog.com`), never the management host. Read by
   *  `src/lib/posthog-capture.ts` for the usage and gate records (AECI-2492). */
  POSTHOG_HOST?: string;
  /** Publishable `phc_` project token, a committed per-env var as in apps/api and apps/web.
   *  Absent → no record is sent. Unit tests run without it. */
  POSTHOG_PROJECT_KEY?: string;
  /** AECI-74: injected via `wrangler --var COMMIT_SHA:<sha>`; absent → "unknown". */
  COMMIT_SHA?: string;
  /** AECI-74: injected via `wrangler --var DEPLOYED_AT:<iso>`; absent → epoch. */
  DEPLOYED_AT?: string;
  /** Cloudflare Access application AUD (docs/access.md §1). The in-Worker JWT
   *  check requires the Cf-Access-Jwt-Assertion `aud` to equal this. */
  ACCESS_AUD?: string;
  /** `<team>.cloudflareaccess.com` — issues the Access JWKS used to verify the
   *  assertion. Absent/placeholder → the Access-JWT path can't verify (use
   *  TOOL_TOKEN). */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Algolia products index `find_products` matches typed names against
   *  (AECI-2489, `src/lib/algolia.ts`). `production_products` on both blocks,
   *  because both read the production database (AECI-2486). */
  ALGOLIA_PRODUCTS_INDEX?: string;

  // ── Secrets ────────────────────────────────────────────────────────────────
  //    Three, all optional: `TOOL_TOKEN` and the two public Algolia values
  //    (AECI-2489). There is NO model-provider secret: the model
  //    runs over the `AI` binding (`cloudflare/anthropic/...`), which AI Gateway
  //    authenticates against Cloudflare's own Unified Billing credits. The
  //    Worker holds no Anthropic key and there is no Anthropic account behind it.

  /** Optional shared-secret bearer fallback for curl/CI/local dev when the
   *  Cloudflare Access assertion isn't present. Compared constant-time in
   *  `src/access.ts`. Absent → only the Access JWT authenticates; a request
   *  carrying neither is 403. */
  TOOL_TOKEN?: string;

  /** Algolia application id (AECI-2489). A secret only to keep the value out
   *  of git, the same convention as `apps/web`. Absent → name matching skips
   *  Algolia and uses the D1 substring match. */
  ALGOLIA_APP_ID?: string;
  /** The production SEARCH-ONLY key: query-only, and already public in every
   *  page the site serves. Never the management key. Absent → D1 only. */
  ALGOLIA_SEARCH_KEY?: string;

  // ── Local development only ─────────────────────────────────────────────────
  /** Absolute origin of a LOCAL API Worker. Set it to work against a local
   *  API instead of the production one the `API` binding reaches under
   *  `vite dev` (`remote: true`, AECI-2486). See `src/lib/api-client.ts` and
   *  the README's "Local development reads production". Never set in a
   *  deployed environment — `wrangler.jsonc` declares none. */
  API_BASE_URL?: string;
};
