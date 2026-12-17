/**
 * The admin MCP server's entry from the Worker's `fetch` (AECI-2574). Only the paths
 * `isAdminMcpPath` names come here. They go through the OAuth provider, which answers
 * the protocol endpoints itself, checks the bearer on `/api/mcp/admin` and hands everything
 * else to `defaultHandler`. Every other path skips the provider, so an OAuth fault
 * cannot take the API down with it.
 *
 * Off on a tier (`ADMIN_MCP_ENABLED` not `"true"`), these paths go to the Hono app,
 * which has no route for them and answers its usual `404 NOT_FOUND`.
 */

import type { Env } from '../../env';
import { handleAuthorize } from './authorize';
import { ApiError } from '../../errors';
import { enforceRateLimit } from '../../rate-limit-middleware';
import { AUTHORIZE_PATH, REGISTER_PATH, adminMcpEnabled, oauthOrigin } from './config';
import { providerFor, type FetchHandler } from './provider';
import { createAdminMcpHandler } from './server';

type AppFetch = (request: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

const MCP_HANDLER = createAdminMcpHandler();

export async function handleAdminMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  appFetch: AppFetch,
  mcpHandler: FetchHandler = MCP_HANDLER,
): Promise<Response> {
  if (!adminMcpEnabled(env)) return appFetch(request, env, ctx);
  if (!env.OAUTH_KV) {
    console.error('[admin-mcp] ADMIN_MCP_ENABLED is "true" but OAUTH_KV is not bound');
    return new Response(
      JSON.stringify({
        error: 'temporarily_unavailable',
        error_description: 'Sign-in store missing.',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
    );
  }
  // Registration is open by design (OAuth dynamic client registration), so it is the one
  // anonymous write here. It spends the per-IP `token` budget, as the other public token
  // routes do. Reads and the token-holding paths take none.
  if (request.method === 'POST' && new URL(request.url).pathname === REGISTER_PATH) {
    try {
      await enforceRateLimit(
        'token',
        { by: 'ip' },
        {
          env,
          executionCtx: ctx,
          request,
          path: REGISTER_PATH,
          userId: null,
          vendorId: null,
        },
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        return new Response(
          JSON.stringify({ error: 'slow_down', error_description: 'Too many registrations.' }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': String(error.retryAfterSeconds ?? 60),
            },
          },
        );
      }
      throw error;
    }
  }
  const defaultHandler = {
    fetch: (req: Request, e: Env, c: ExecutionContext) =>
      new URL(req.url).pathname === AUTHORIZE_PATH ? handleAuthorize(req, e) : appFetch(req, e, c),
  };
  const response = await providerFor(oauthOrigin(request.url), mcpHandler, defaultHandler).fetch(
    request,
    env,
    ctx,
  );
  return withNoStoreDefault(response);
}

/**
 * Every answer on these paths is per-client or per-sign-in. The library leaves some
 * with no `Cache-Control` (the discovery documents, some errors), and a shared cache
 * may then apply its own heuristics. An edge-cached authorize redirect would hand one
 * client's `state` to every other sign-in, because the SSR cache key drops the query.
 * So any answer without the header gets `no-store`. One that sets it keeps its own.
 */
export function withNoStoreDefault(response: Response): Response {
  if (response.headers.has('Cache-Control')) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
