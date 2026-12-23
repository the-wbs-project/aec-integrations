import { env } from 'cloudflare:workers';
import { setProvider } from '@flue/runtime';
import { createAgentRouter } from '@flue/runtime/routing';
import { Hono } from 'hono';

// The internal test chat page, inlined into the bundle at build time. Serving it
// from the Worker rather than from a Cloudflare `assets` binding is deliberate:
// assets are served AHEAD of the Worker, which would put an ungated page on a
// Worker whose whole point is that nothing on it is public. `vite.config.ts`
// sets `publicDir: false` so this file has exactly one delivery path.
import chatRender from '../public/chat-render.js?raw';
import chatPageSource from '../public/index.html?raw';
import { requireAccess, type AccessVariables } from './access';
import { CatalogClaude } from './agents/catalog';
import type { Env } from './env';
import { chatGuard, countTurnsFromRouter } from './lib/chat-guard';
import { registerUsageObserver } from './lib/usage-observer';
import { catalogModelProvider } from './model';
import { createCheckRoutes } from './routes/check';
import { reindexRoutes } from './routes/reindex';
import { stackRoutes } from './routes/stack';
import { aiGatewayOptions } from './lib/gateway';
import { withReadOnlyDb } from './lib/read-only-d1';

/**
 * The AI Gateway every model call from this Worker routes through.
 *
 * ── WHY IT IS PINNED, AND WHY HERE ──────────────────────────────────────────
 * Flue's `cloudflare` provider omits `gateway` by default, which routes through
 * Cloudflare's ACCOUNT-DEFAULT gateway — shared with everything else on the
 * account. Pinning a named gateway isolates this spike's traffic in AI Gateway
 * analytics and logs, which is the whole reason it is named after the spike.
 *
 * The provider's `gateway` option is tri-state: omitted means the default
 * gateway, an options object replaces it, and `false` bypasses the gateway
 * entirely. We pass an options object.
 *
 * **One constant, one registration.** `setProvider()` is module-scope and
 * process-wide, so this covers every agent — the id is not repeated in
 * `agents/catalog.ts`, and a second agent would inherit it. A user
 * registration wins over the generated worker entry's, which is why this must
 * live in `app.ts` rather than in an agent module.
 *
 * It rides the EXISTING `AI` binding. No new binding, no secret: AI Gateway
 * authenticates the Anthropic call against Cloudflare Unified Billing credits.
 *
 * The provider itself is built in `src/model.ts`, which also turns prompt
 * caching on and fixes the model id the binding receives.
 *
 * A plain constant rather than a var, deliberately: an unset var would silently
 * fall back to the default gateway, which is exactly the outcome this exists to
 * prevent, and it would do so with nothing logged.
 */
const AI_GATEWAY_ID = 'aeci-agent-spike';

/**
 * The page's helpers (`public/chat-render.js`: the Markdown renderer and the cost sums,
 * AECI-2556), inlined at the marker so the page makes no second request. A `<script src>` would
 * not carry the bearer token the page uses in local development. A missing marker throws at
 * module load rather than serve a page without its renderer.
 */
const CHAT_RENDER_MARKER = '<!-- CHAT_RENDER -->';
if (!chatPageSource.includes(CHAT_RENDER_MARKER)) {
  throw new Error('[agent] public/index.html has no CHAT_RENDER marker.');
}
const chatPage = chatPageSource.replace(
  CHAT_RENDER_MARKER,
  () => `<script>\n${chatRender}</script>`,
);

setProvider(
  catalogModelProvider({
    binding: (env as unknown as Env).AI,
    gateway: aiGatewayOptions(AI_GATEWAY_ID),
  }),
);

// One usage record per question, sent to PostHog (AECI-2492, `src/lib/usage-observer.ts`).
// Registered here because Flue runs `app.ts` in every agent Durable Object isolate.
registerUsageObserver();

/**
 * The route map. Flue mounts nothing on its own: an agent is registered by the
 * `'use agent'` scan, but it is only reachable over HTTP because this file
 * mounts it.
 *
 * ── AUTH COVERS THE AGENT MOUNTS, AND THAT IS THE POINT ─────────────────────
 * A Flue agent router has NO built-in authentication — anyone who can reach a
 * conversation URL can read and drive that conversation. `requireAccess()` (the
 * byte-for-byte copy of `apps/datatool/src/access.ts`) is registered with
 * `app.use('*', …)` BEFORE every `app.route(...)` below, so it runs ahead of the
 * mounted routers too: `app.route()` merges a sub-app's routes into this router,
 * and Hono dispatches handlers in registration order, so a wildcard middleware
 * registered first matches every later path including the merged ones.
 *
 * Registration order is therefore load-bearing. `src/app.spec.ts` asserts a 403
 * on an agent path with no credential, so a future edit that moves the `use()`
 * below a `route()` fails a test rather than silently opening the agent.
 *
 * `/health` is deliberately INSIDE the gate as well. It is an unauthenticated
 * liveness probe for nobody — this Worker is hand-deployed and not routed — and
 * an open endpoint on a gated Worker is the thing that later gets "just one more
 * field" added to it.
 */
const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>();

app.use('*', requireAccess());

// Every route below reads D1 through the read-only handle (AECI-2667,
// `src/lib/read-only-d1.ts`): a statement that is not one plain read throws
// before D1 sees it. The agent's tools get the same wrap in `src/tools/index.ts`,
// because they run in the Durable Object and read their own `env`.
app.use('*', async (c, next) => {
  c.env = withReadOnlyDb(c.env);
  await next();
});

app.get('/health', (c) => c.json({ status: 'ok' }));

/**
 * `GET /` — the internal test chat page.
 *
 * It is a developer tool, not a product surface: no i18n, no design system, no
 * framework, no npm dependency. The rules in `AGENTS.md` that govern rendered UI
 * apply to `apps/web`, and this is not that. It posts to the agent mount below
 * and reads the reply from the documented SSE updates stream.
 *
 * It carries NO credential of its own. The browser reaches it the same way it
 * reaches every other route here — a Cloudflare Access assertion, or the bearer
 * token the page asks for and keeps in `sessionStorage`.
 */
app.get('/', (c) =>
  c.body(chatPage, 200, {
    'content-type': 'text/html; charset=utf-8',
    // Nothing on this Worker is public, and the page names the agent mount.
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
  }),
);

// One agent, one mount. The mount PATH is not part of the storage identity, so
// re-mounting needs no migration; the exported function NAME is, and does.
// `CatalogClaude` keeps its name (class `FlueCatalogClaudeAgent`) and moves to
// `/agents/catalog`, the path the retired Workers AI agent used.
//
// The guard in front of it (AECI-2490, `src/lib/chat-guard.ts`) runs the input
// caps and the Clef-flash gate on `POST /:id`, so a refused message is never
// admitted and never reaches Sonnet. It is registered after `requireAccess()` and
// before the mount, for the same registration-order reason.
const catalogRouter = createAgentRouter(CatalogClaude);
app.use(
  '/agents/catalog/:id',
  chatGuard({ gatewayId: AI_GATEWAY_ID, countTurns: countTurnsFromRouter(catalogRouter) }),
);
app.route('/agents/catalog', catalogRouter);

// The operator surface: `POST /admin/reindex` rebuilds the R2 corpus AI Search
// indexes. Mounted AFTER the `use('*', …)` above for the same registration-order
// reason the agent mounts are, and `src/routes/reindex.spec.ts` asserts the 403.
app.route('/admin', reindexRoutes);

// The test page's product-list resolver (AECI-2494). Behind the gate for the
// same registration-order reason; `src/routes/stack.spec.ts` asserts the 403.
app.route('/stack', stackRoutes);

// The accuracy check of a settled answer (AECI-2496, `src/routes/check.ts`). The
// page calls it after the answer ends, so it never holds up the stream. It reads
// the answer and its lookup results from the conversation's own snapshot through
// the agent router. Behind the gate for the same registration-order reason;
// `src/routes/check.spec.ts` asserts the 403.
app.route('/check', createCheckRoutes({ router: catalogRouter, gatewayId: AI_GATEWAY_ID }));

export default app;
