# ADR 0064: An admin MCP server in the API Worker, behind its own OAuth

- Status: **Accepted.** Built. On in production since 2026-12-18 (`aeci-admin-mcp-oauth` bound as `OAUTH_KV`). Off on staging and demo.
- Date: 2026-12-17
- Issue: AECI-2574
- Rulings: Chris, 2026-12-17: host it in the API Worker with OAuth sign-in on an admin consent page; production only; any admin; legal impact `none`
- Relates to: ADR 0062 (claim offers), ADR 0023 (no Durable Objects, no Agents SDK), ADR 0022 (the audit invariant), ADR 0026 (rate limiting); AECI-2337 (the parked vendor API and MCP epic), AECI-2547 (the review app's MCP OAuth); `docs/AUTH_AND_RLS.md`, `docs/API_CONTRACTS.md` §6.16a, `docs/runbooks/claim-offers.md`

## Context

MCP is the Model Context Protocol, the standard that lets an AI agent call our tools. The review app already has an MCP server for curation. The live app had none. Chris wants an agent to do operator work in the live app, one tool at a time, starting with making a claim offer.

This is not the vendor epic AECI-2337. That one is for vendors, is parked until last, and needs a public API first. This server is for AECi admins only.

## Decision

1. **The server lives in the API Worker.** `POST /api/mcp/admin`, code in `apps/api/src/lib/admin-mcp/`. The address ends in `/admin` so a vendor portal server and a catalog server can sit beside it later, at `/api/mcp/vendor` and `/api/mcp/catalog`, each with its own tools and its own permission check (Chris, 2026-12-17). A tool calls the same shared function the admin route calls, never the route over HTTP. The first is `createClaimOffer` (`lib/claim-offer-create.ts`). It takes the actor and the audit source as values, which is the shared-function rule recorded on AECI-2337.
2. **The API Worker stays private.** Every MCP and OAuth path sits under `/api/`, so the SSR Worker's passthrough carries it. The only addition to the SSR Worker is a forward for `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource`, which clients look for at the host root. Both forwards are never edge-cached.
3. **The Worker is its own OAuth 2.1 server**, on `@cloudflare/workers-oauth-provider`, the library the review app uses. Only `isAdminMcpPath` paths go through the provider. Everything else goes straight to Hono, so an OAuth fault cannot take the API down.
4. **Consent is an admin page.** `GET /api/oauth/authorize` redirects to `/admin/oauth/consent/:handle`. The handle is in the path because the SSR Worker's sign-in bounce keeps the path and drops the query. The page answers through `/api/admin/oauth/consent` behind `requireAdmin()`. The handle also needs the `__Host-` binding cookie the authorize step set in that browser, and works once. An approval writes one `admin_mcp.grant_approved` audit row naming the admin and the client.
5. **Only known clients get tokens.** Redirect hosts are claude.ai, claude.com, api.conductor.build, or a loopback address. Registration and authorize both check. Access tokens last one hour. A grant lasts 24 hours from approval.
6. **The admin role is checked on every call.** The grant holds the admin's user id. Each `POST /api/mcp/admin` reads `profiles` and refuses a caller who is no longer an admin or is banned. The review app checks only at approval.
7. **Stateless.** A fresh `McpServer` and transport per request, no session id, JSON answers, no event stream. `GET` and `DELETE` answer `405`. No Durable Object and no Agents SDK (ADR 0023). JSON Schema validation uses the Workers-safe `@cfworker/json-schema` validator, not Ajv.
8. **A write tool is rate-limited like its route.** `enforceRateLimit('write', …)` (`rate-limit-middleware.ts`), keyed by the admin. `tools/list` and other reads are not limited.
9. **Every refusal is a tool error.** An `ApiError` becomes `isError: true` with its code, message and details, and nothing is written. The agent can read the code and act on it.
10. **One switch per tier.** `ADMIN_MCP_ENABLED` is `"true"` locally. Staging and demo are `"false"` and bind no store. Production is `"true"` and binds its `aeci-admin-mcp-oauth` namespace (2026-12-18). Off, every MCP and OAuth path reaches Hono and answers `404`. On with no store bound, it answers `503`.

## Consequences

- An admin can make a claim offer from Claude. The offer, its audit row and every refusal are those of the admin form. The audit row's `source` is `admin-mcp`.
- A prospect's email address passes through Anthropic when an admin uses the tool. Chris ruled this `none` for legal impact on 2026-12-17: the Privacy Policy's processor list is "for example", and the operator already handles these addresses in Claude.
- The OAuth store is a new KV namespace on production. It holds client registrations, grants and hashed tokens, written by the library. No D1 table is added.
- A new tool is a new `registerTool` call in `server.ts` over a shared function. A tool over a route whose logic still sits in its handler moves that logic out first.
- Cloudflare's AI Crawl Control can block Anthropic's servers on the zone (`docs/waf-rate-limits.md`, AECI-800). The first production connection must be checked.

## Alternatives rejected

- **A separate Worker on its own host.** It would need its own D1 binding and a copy of, or a package for, every shared function. Or it would call the API over HTTP, which the AECI-2337 rule forbids.
- **The review app's shared bearer token.** One secret for every admin cannot tell callers apart, and the audit row must name the admin.
- **Supabase as the OAuth server.** The site's own sign-in already proves an admin, and the library is proven in the review app. A second identity flow would be new risk for no gain.
- **The Agents SDK's `McpAgent`.** It needs a Durable Object, which ADR 0023 declined. A stateless server needs neither.

## Amendment 2026-12-19: the re-crawl worklist tools (AECI-2585)

Five tools join `create_claim_offer`: `reindex_status`, `reindex_next`, `reindex_mark_done`, `reindex_record_quota_stop` and `reindex_submissions` (`lib/admin-mcp/reindex-tools.ts`, `API_CONTRACTS.md` §6.16a). The brief proposed a new scoped bearer token with a service actor. Chris ruled on 2026-12-19 to reuse this server instead, for the reason under "Alternatives rejected": the audit row must name the admin. No new secret. The clear runs the Done button's batch through `buildClearReindexBatch` (`lib/reindex-worklist.ts`). A quota stop is one `reindex.quota_stopped` audit row, not a new table.
