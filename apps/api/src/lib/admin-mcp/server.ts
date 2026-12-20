/**
 * The admin MCP endpoint, `POST /api/mcp/admin` (AECI-2574, ADR 0064).
 *
 * The OAuth provider (`provider.ts`) has already checked the bearer token before this
 * runs, and hands over the grant's `props`: the admin who approved it. This handler then
 * checks in D1 that the account is still an admin and is not banned, on every call, so
 * a demoted admin loses access at once rather than when the grant ends.
 *
 * Stateless: a fresh `McpServer` and transport per request, no session id, JSON answers
 * and no server-sent event stream. It needs no Durable Object and no Agents SDK
 * (ADR 0023). A `GET` or `DELETE` answers `405`, which tells clients there is no stream
 * and no session to end.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js';
import { eq } from 'drizzle-orm';
import { ZodError } from 'zod';

import { getDb, type Db } from '../../db/client';
import { profiles } from '../../db/schema';
import type { Env } from '../../env';
import { ApiError } from '../../errors';
import type { resolveClaimantIdentity } from '../claimant-identity';
import type { DbFactory } from '../handler-utils';
import type { ForwardContext } from '../moderation-forward';
import { MCP_PATH } from './config';
import {
  CREATE_CLAIM_OFFER_DESCRIPTION,
  CREATE_CLAIM_OFFER_TOOL,
  createClaimOfferInputShape,
  runCreateClaimOffer,
} from './create-claim-offer-tool';
import type { AdminMcpProps } from './provider';
import {
  REINDEX_MARK_DONE_DESCRIPTION,
  REINDEX_MARK_DONE_TOOL,
  REINDEX_NEXT_DESCRIPTION,
  REINDEX_NEXT_TOOL,
  REINDEX_RECORD_QUOTA_STOP_DESCRIPTION,
  REINDEX_RECORD_QUOTA_STOP_TOOL,
  REINDEX_STATUS_DESCRIPTION,
  REINDEX_STATUS_TOOL,
  REINDEX_SUBMISSIONS_DESCRIPTION,
  REINDEX_SUBMISSIONS_TOOL,
  reindexMarkDoneInputShape,
  reindexNextInputShape,
  reindexQuotaStopInputShape,
  reindexSubmissionsInputShape,
  runReindexMarkDone,
  runReindexNext,
  runReindexRecordQuotaStop,
  runReindexStatus,
  runReindexSubmissions,
} from './reindex-tools';

export const ADMIN_MCP_SERVER_NAME = 'aeci-admin';

/** True when the account exists, is an admin, and is not banned. */
export async function isActiveAdmin(db: Db, userId: string): Promise<boolean> {
  const profile = await db.query.profiles.findFirst({
    columns: { role: true, bannedAt: true },
    where: eq(profiles.id, userId),
  });
  return profile?.role === 'admin' && !profile.bannedAt;
}

/**
 * A failure as a tool error the agent can read and act on: an `ApiError` or a validation
 * failure with its code, anything else as `INTERNAL_ERROR` with no detail.
 */
export function toolError(error: unknown): CallToolResult {
  if (error instanceof ApiError) {
    const body = { code: error.code, message: error.message, details: error.details ?? null };
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
  if (error instanceof ZodError) {
    const issues = error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    const body = {
      code: 'VALIDATION_FAILED',
      message: 'The input is not valid.',
      details: { issues },
    };
    return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
  // Anything else is ours. Log it here and give the agent no internals.
  console.error('[admin-mcp] tool failed', error);
  const body = {
    code: 'INTERNAL_ERROR',
    message: 'The tool failed. Nothing was written.',
    details: null,
  };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
}

/** A tool's result as `structuredContent` and as JSON text, or its failure as a tool error. */
async function asToolResult(run: () => Promise<object>): Promise<CallToolResult> {
  try {
    const result = await run();
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result as Record<string, unknown>,
    };
  } catch (error) {
    return toolError(error);
  }
}

function siteOrigin(env: Env, request: Request): string {
  const configured = env.PUBLIC_SITE_URL?.trim();
  return configured ? configured.replace(/\/$/, '') : new URL(request.url).origin;
}

function plainJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

/** Build the server with every tool, for one request and one verified admin. */
export function buildAdminMcpServer(
  db: Db,
  env: Env,
  caller: {
    userId: string;
    request: Request;
    executionCtx: ExecutionContext;
    resolveIdentity?: typeof resolveClaimantIdentity;
  },
): McpServer {
  const server = new McpServer(
    { name: ADMIN_MCP_SERVER_NAME, version: env.COMMIT_SHA ?? 'unknown' },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const forward: ForwardContext = {
    executionCtx: caller.executionCtx,
    env,
    req: { raw: caller.request },
  };

  server.registerTool(
    CREATE_CLAIM_OFFER_TOOL,
    {
      title: 'Create a claim offer',
      description: CREATE_CLAIM_OFFER_DESCRIPTION,
      inputSchema: createClaimOfferInputShape,
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await runCreateClaimOffer(db, env, input, {
          userId: caller.userId,
          siteOrigin: siteOrigin(env, caller.request),
          forward,
          path: MCP_PATH,
          resolveIdentity: caller.resolveIdentity,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // The Google re-crawl worklist (AECI-2585). Reads first, then the two writes.
  const reindexCaller = { userId: caller.userId, forward, path: MCP_PATH };
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  server.registerTool(
    REINDEX_STATUS_TOOL,
    {
      title: 'Re-crawl worklist status',
      description: REINDEX_STATUS_DESCRIPTION,
      inputSchema: {},
      annotations: read,
    },
    () => asToolResult(() => runReindexStatus(db)),
  );
  server.registerTool(
    REINDEX_NEXT_TOOL,
    {
      title: 'Next page to request in Search Console',
      description: REINDEX_NEXT_DESCRIPTION,
      inputSchema: reindexNextInputShape,
      annotations: read,
    },
    (input) => asToolResult(() => runReindexNext(db, input)),
  );
  server.registerTool(
    REINDEX_SUBMISSIONS_TOOL,
    {
      title: 'Search engine submission history',
      description: REINDEX_SUBMISSIONS_DESCRIPTION,
      inputSchema: reindexSubmissionsInputShape,
      annotations: read,
    },
    (input) => asToolResult(() => runReindexSubmissions(db, input)),
  );
  server.registerTool(
    REINDEX_MARK_DONE_TOOL,
    {
      title: 'Mark a worklist row done',
      description: REINDEX_MARK_DONE_DESCRIPTION,
      inputSchema: reindexMarkDoneInputShape,
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input) => asToolResult(() => runReindexMarkDone(db, env, input, reindexCaller)),
  );
  server.registerTool(
    REINDEX_RECORD_QUOTA_STOP_TOOL,
    {
      title: 'Record a Search Console quota stop',
      description: REINDEX_RECORD_QUOTA_STOP_DESCRIPTION,
      inputSchema: reindexQuotaStopInputShape,
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input) => asToolResult(() => runReindexRecordQuotaStop(db, env, input, reindexCaller)),
  );
  return server;
}

/** The handler the OAuth provider calls for `/api/mcp/admin` once the token is valid. */
export function createAdminMcpHandler(
  dbFor: DbFactory = getDb,
  resolveIdentity?: typeof resolveClaimantIdentity,
): {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
} {
  return {
    async fetch(request, env, ctx) {
      if (request.method !== 'POST') {
        return plainJson(
          405,
          { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null },
          { Allow: 'POST' },
        );
      }
      const props = (ctx as ExecutionContext & { props?: Partial<AdminMcpProps> }).props;
      const userId = props?.userId;
      if (!userId) {
        return plainJson(401, {
          error: 'invalid_token',
          error_description: 'No caller on the token.',
        });
      }
      // Reads before a write, so read the primary.
      const { db } = dbFor(env, { constraint: 'first-primary' });
      if (!(await isActiveAdmin(db, userId))) {
        console.warn(`[admin-mcp] 403 caller is no longer an active admin user=${userId}`);
        return plainJson(403, {
          error: 'insufficient_scope',
          error_description: 'This account is not an AECi admin.',
        });
      }
      const server = buildAdminMcpServer(db, env, {
        userId,
        request,
        executionCtx: ctx,
        resolveIdentity,
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  };
}
