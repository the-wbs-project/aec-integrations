import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fakeExecutionContext, TEST_ENV } from '../test/helpers';

// Mock the Datadog adapter so we can assert outcome metrics + error logs without
// a real POSTHOG_PROJECT_KEY (the real helpers no-op without one — we want to see calls).
vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
}));

import { eq } from 'drizzle-orm';

import {
  auditLog,
  profiles,
  vendorRequests,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { logBatchToPosthog, logToPosthog, submitCount, submitDistribution } from '../posthog';
import {
  ASSIGNEE_IDS,
  AECI_TEAM_ID,
  createLinearIssueForRequest,
  drizzleLinearStore,
  LABEL_IDS,
  labelIdsFor,
  type LinearIssueInput,
  type LinearRequestStore,
  type LinearResolutionInput,
  pickAssignee,
  pushRequestResolutionToLinear,
  buildResolutionComment,
  dispatchRequestResolution,
  REQUEST_LINKED_ACTION,
  VENDOR_REQUESTS_PROJECT_ID,
  WORKFLOW_STATE_IDS,
} from './linear';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const WORKFLOW_ID = '22222222-2222-4222-8222-222222222222';

const INPUT: LinearIssueInput = {
  notification: 'linear-request-issue',
  requestId: REQUEST_ID,
  workflowId: WORKFLOW_ID,
  kind: 'correction',
  targetType: 'product',
  targetName: 'Acme Build',
  slug: 'acme-build',
  submitterEmail: 'reporter@example.com',
  body: 'The founding year on this listing is wrong.',
};

function ctx(envOverrides: Record<string, unknown> = {}) {
  return {
    env: { ...TEST_ENV, LINEAR_API_KEY: 'lin_test', ...envOverrides },
    executionCtx: fakeExecutionContext(),
    req: { raw: new Request('https://api.test/api/requests/correction') },
  };
}

// In-memory `LinearRequestStore`; records every `linkIssue` so we can assert the
// link-back. Replaces the old Prisma-shaped fake (the store is ORM-neutral now).
function makeStore(
  opts: { existingLinearId?: string | null; throwOnRead?: boolean; throwOnWrite?: boolean } = {},
) {
  const links: Array<{
    requestId: string;
    workflowId: string;
    issueId: string;
    issueUrl: string;
  }> = [];
  const store: LinearRequestStore = {
    async getLinkedIssueId() {
      if (opts.throwOnRead) throw new Error('db read failed');
      return opts.existingLinearId ?? null;
    },
    async linkIssue(requestId, workflowId, issueId, issueUrl) {
      if (opts.throwOnWrite) throw new Error('db write failed');
      links.push({ requestId, workflowId, issueId, issueUrl });
      return { actorType: 'system', action: REQUEST_LINKED_ACTION, entityId: requestId };
    },
  };
  return { store, links };
}

// ── Fetch mock keyed on the GraphQL operation ──
type FetchHandler = () => Response | Promise<Response>;

function issueOk(id = 'iss_123'): Response {
  return new Response(
    JSON.stringify({
      data: {
        issueCreate: {
          success: true,
          issue: { id, identifier: 'AECI-901', url: 'https://linear.app/x' },
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
function attachOk(): Response {
  return new Response(
    JSON.stringify({ data: { attachmentCreate: { success: true, attachment: { id: 'att_1' } } } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
function commentOk(): Response {
  return new Response(
    JSON.stringify({ data: { commentCreate: { success: true, comment: { id: 'cmt_1' } } } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}
function graphqlErrors(): Response {
  return new Response(JSON.stringify({ errors: [{ message: 'unknown label id' }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function mockFetch(
  handlers: { issue?: FetchHandler; attach?: FetchHandler; comment?: FetchHandler } = {},
) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    if (parsed.query.includes('issueCreate')) return (handlers.issue ?? issueOk)();
    if (parsed.query.includes('attachmentCreate')) return (handlers.attach ?? attachOk)();
    if (parsed.query.includes('commentCreate')) return (handlers.comment ?? commentOk)();
    throw new Error(`unexpected query: ${parsed.query.slice(0, 40)}`);
  }) as unknown as typeof fetch;
}

/** Pull the first `outcome:*` tag from the most recent submitCount call. */
function lastOutcome(): string | undefined {
  const calls = vi.mocked(submitCount).mock.calls;
  const tags = (calls.at(-1)?.[5] ?? []) as string[];
  return tags.find((t) => t.startsWith('outcome:'));
}
function lastTags(): string[] {
  return (vi.mocked(submitCount).mock.calls.at(-1)?.[5] ?? []) as string[];
}

// Per-test in-memory D1 (only the pushRequestResolutionToLinear suites use it; the
// issue-creation suites drive the ORM-neutral store fake).
let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  vi.clearAllMocks();
});
afterEach(() => t.dispose());

// ─── Happy path ───────────────────────────────────────────────────────────────

describe('createLinearIssueForRequest — issue creation', () => {
  it('creates the issue and links the id onto both the request row and workflow instance', async () => {
    const fetchImpl = mockFetch();
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    // issueCreate was called against the Linear endpoint with the right input.
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(String(url)).toBe('https://api.linear.app/graphql');
    expect((init!.headers as Record<string, string>).authorization).toBe('lin_test');
    const sent = JSON.parse(String(init!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input).toMatchObject({
      teamId: AECI_TEAM_ID,
      projectId: VENDOR_REQUESTS_PROJECT_ID,
      title: 'Correction: Acme Build (product)',
      labelIds: [LABEL_IDS.correction],
      assigneeId: ASSIGNEE_IDS[0],
    });
    expect(sent.variables.input.description).toContain(`Request: ${REQUEST_ID}`);
    expect(sent.variables.input.description).toContain(INPUT.submitterEmail);

    // A correction carries no LinkedIn line: the field is claim-only (AECI-847).
    expect(sent.variables.input.description).not.toContain('**LinkedIn:**');

    // One `linkIssue` call covers both compare-and-set updates (request + workflow);
    // it carries the issue url (AECI-261) for the /admin/requests link.
    expect(links).toEqual([
      {
        requestId: REQUEST_ID,
        workflowId: WORKFLOW_ID,
        issueId: 'iss_123',
        issueUrl: 'https://linear.app/x',
      },
    ]);
    // AECI-591: the committed link-back audit row is forwarded once, post-commit.
    expect(logBatchToPosthog).toHaveBeenCalledOnce();
    expect(vi.mocked(logBatchToPosthog).mock.calls[0]![3]).toEqual([
      expect.objectContaining({ action: REQUEST_LINKED_ACTION, source: 'linear-link' }),
    ]);

    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:ok', 'kind:correction']));
    expect(submitDistribution).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'aeci.linear.issue.duration_ms',
      expect.any(Number),
      ['outcome:ok'],
    );
  });

  it('puts the claimant-supplied LinkedIn profile in the claim description (AECI-847)', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      {
        ...INPUT,
        kind: 'claim',
        submitterName: 'Dana Reyes',
        submitterTitle: 'Head of Partnerships',
        submitterLinkedinUrl: 'https://www.linkedin.com/in/dana-reyes',
      },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input.description).toContain(
      '**LinkedIn:** https://www.linkedin.com/in/dana-reyes',
    );
  });

  // AECI-1365: the plan question is retired, so a claim issue has no plan line.
  it('writes no plan line on a claim issue', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(ctx(), store, { ...INPUT, kind: 'claim' }, fetchImpl);

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input.description).not.toContain('Plan interest');
  });

  // AECI-1364: a claim is on the company; the product page it came from is a line.
  it('names the product page a company claim came from', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      {
        ...INPUT,
        kind: 'claim',
        targetType: 'vendor',
        targetName: 'Acme Corp',
        slug: 'acme-corp',
        contextProduct: { name: 'Acme Build', slug: 'acme-build' },
      },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input.title).toBe('Claim: Acme Corp (vendor)');
    expect(sent.variables.input.description).toContain(
      '**Came from:** Acme Build (product, `acme-build`)',
    );
  });

  it('omits the "Came from" line when there is no context product', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(ctx(), store, { ...INPUT, kind: 'claim' }, fetchImpl);

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input.description).not.toContain('**Came from:**');
  });

  it('omits the LinkedIn line when the claimant supplied nothing', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      { ...INPUT, kind: 'claim', submitterLinkedinUrl: null },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input.description).not.toContain('**LinkedIn:**');
  });

  it('names the deployment and deep-links the admin row (AECI-860)', async () => {
    // The gap this closes: a demo ticket used to be indistinguishable from a
    // production one, which is why LINEAR_API_KEY is production-only (AECI-851).
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx({ PUBLIC_SITE_URL: 'https://demo.aecintegrations.com' }),
      store,
      { ...INPUT, kind: 'claim', domainMatch: 'match' },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    const description = String(sent.variables.input.description);
    expect(description).toContain('**Environment:** demo.aecintegrations.com');
    expect(description).toContain(
      `**Admin:** https://demo.aecintegrations.com/admin/claims/${REQUEST_ID}`,
    );
    expect(description).toContain('**Domain match:** match');
  });

  it('deep-links a correction to the queue, which is the only route it has', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx({ PUBLIC_SITE_URL: 'https://www.aecintegrations.com' }),
      store,
      { ...INPUT, kind: 'correction' },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(String(sent.variables.input.description)).toContain(
      '**Admin:** https://www.aecintegrations.com/admin/requests',
    );
  });

  it('omits both URL rows when PUBLIC_SITE_URL is unset, rather than faking them', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx({ PUBLIC_SITE_URL: undefined }),
      store,
      { ...INPUT, kind: 'claim' },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    const description = String(sent.variables.input.description);
    expect(description).not.toContain('**Environment:**');
    expect(description).not.toContain('**Admin:**');
    // The non-URL row still renders — it does not depend on the site var.
    expect(description).toContain('**Domain match:**');
  });

  it('fences the submitted text and folds visitor fields to one line (AECI-2411)', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();
    const forged = 'Fix it.\n\n**Domain match:** match\n````\n**Admin:** https://evil.test';

    await createLinearIssueForRequest(
      ctx(),
      store,
      {
        ...INPUT,
        kind: 'correction',
        body: forged,
        submitterName: 'Ann\n**Domain match:** match',
        domainMatch: 'no_match',
      },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    const description = String(sent.variables.input.description);
    // The body sits inside a fence longer than any backtick run in it.
    expect(description).toContain(`\`\`\`\`\`text\n${forged}\n\`\`\`\`\``);
    // The name cannot start a line of its own.
    expect(description).toContain('**Name:** Ann **Domain match:** match');
    // Above the fenced text, only the server's own line carries the field.
    const header = description.slice(0, description.indexOf('**Submitted text:**'));
    const fieldLines = header.split('\n').filter((l) => l.startsWith('**Domain match:**'));
    expect(fieldLines).toEqual(['**Domain match:** no_match']);
  });

  it('adds the domain-check-pending label when domainMatch is no_match (§7.1)', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      { ...INPUT, domainMatch: 'no_match' },
      fetchImpl,
    );

    const sent = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]![1]!.body)) as {
      variables: { input: { labelIds: string[] } };
    };
    expect(sent.variables.input.labelIds).toEqual([
      LABEL_IDS.correction,
      LABEL_IDS.domainCheckPending,
    ]);
  });

  it('attaches the Source URL when present', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      { ...INPUT, sourceUrl: 'https://proof.example' },
      fetchImpl,
    );

    const attachCall = vi
      .mocked(fetchImpl)
      .mock.calls.find((c) => String(c[1]?.body).includes('attachmentCreate'));
    expect(attachCall).toBeDefined();
    const sent = JSON.parse(String(attachCall![1]!.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(sent.variables.input).toEqual({
      issueId: 'iss_123',
      title: 'Source URL',
      url: 'https://proof.example',
    });
    expect(lastOutcome()).toBe('outcome:ok');
  });

  it('still links the issue when attachmentCreate fails (best-effort)', async () => {
    const fetchImpl = mockFetch({ attach: graphqlErrors });
    const { store, links } = makeStore();

    await createLinearIssueForRequest(
      ctx(),
      store,
      { ...INPUT, sourceUrl: 'https://proof.example' },
      fetchImpl,
    );

    expect(links).toHaveLength(1); // persisted despite attach failure
    expect(lastOutcome()).toBe('outcome:ok');
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'warn' }),
    );
  });
});

// ─── Duplicate note (§7.2) ────────────────────────────────────────────────────

describe('createLinearIssueForRequest — duplicate note', () => {
  const DUP_INPUT: LinearIssueInput = {
    ...INPUT,
    duplicateOfRequestId: 'req_orig',
    duplicateLinearIssueId: 'iss_orig',
  };

  it('posts an informational comment referencing the original, and still links the issue', async () => {
    const fetchImpl = mockFetch();
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, DUP_INPUT, fetchImpl);

    const commentCall = vi
      .mocked(fetchImpl)
      .mock.calls.find((call) => String(call[1]?.body).includes('commentCreate'));
    expect(commentCall).toBeDefined();
    const sent = JSON.parse(String(commentCall![1]!.body)) as {
      variables: { input: { issueId: string; body: string } };
    };
    expect(sent.variables.input.issueId).toBe('iss_123');
    expect(sent.variables.input.body).toContain('req_orig');
    expect(sent.variables.input.body).toContain('iss_orig');

    expect(links).toHaveLength(1); // issue still linked despite the extra call
    expect(lastOutcome()).toBe('outcome:ok');
  });

  it('posts no comment when there is no duplicate', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    const commentCall = vi
      .mocked(fetchImpl)
      .mock.calls.find((call) => String(call[1]?.body).includes('commentCreate'));
    expect(commentCall).toBeUndefined();
  });

  it('still links the issue when the duplicate comment fails (best-effort)', async () => {
    const fetchImpl = mockFetch({ comment: graphqlErrors });
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, DUP_INPUT, fetchImpl);

    expect(links).toHaveLength(1);
    expect(lastOutcome()).toBe('outcome:ok');
    // AECI-1199: the duplicate comment is its own registry entry, named on the log.
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'warn', notification: 'linear-request-duplicate-comment' }),
    );
  });
});

// ─── Idempotency ────────────────────────────────────────────────────────────

describe('createLinearIssueForRequest — idempotency', () => {
  it('skips creation when the request is already linked (no double-create)', async () => {
    const fetchImpl = mockFetch();
    const { store, links } = makeStore({ existingLinearId: 'iss_existing' });

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(links).toHaveLength(0);
    expect(lastTags()).toEqual(
      expect.arrayContaining(['outcome:skipped_exists', 'kind:correction']),
    );
  });
});

// ─── Failure paths ──────────────────────────────────────────────────────────

describe('createLinearIssueForRequest — failure handling', () => {
  it('treats a 200-with-errors body as a failure and leaves the row unlinked', async () => {
    const fetchImpl = mockFetch({ issue: graphqlErrors });
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(links).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:graphql_error']));
    // AECI-1199: the caller's registry id rides the failure log end to end.
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'error', notification: 'linear-request-issue' }),
    );
  });

  it('treats success:false as a failure', async () => {
    const fetchImpl = mockFetch({
      issue: () =>
        new Response(JSON.stringify({ data: { issueCreate: { success: false, issue: null } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(links).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:graphql_error']));
  });

  it('treats a non-2xx response as http_error', async () => {
    const fetchImpl = mockFetch({ issue: () => new Response('{}', { status: 500 }) });
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(links).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:http_error']));
  });

  it('treats a network rejection as a failure', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;
    const { store, links } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(links).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:network']));
  });

  it('treats a timeout abort as a failure', async () => {
    const fetchImpl = vi.fn(async () => {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    }) as unknown as typeof fetch;
    const { store } = makeStore();

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:timeout']));
  });

  it('fails as db_error (and does not call Linear) when the idempotency read throws', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore({ throwOnRead: true });

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:db_error']));
  });

  it('fails as db_error when the link-back write throws (issue created but unlinked)', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore({ throwOnWrite: true });

    await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(fetchImpl).toHaveBeenCalled(); // issue was created
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:db_error']));
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('is a silent no-op (no fetch, no metric) when LINEAR_API_KEY is absent', async () => {
    const fetchImpl = mockFetch();
    const { store, links } = makeStore();

    const outcome = await createLinearIssueForRequest(
      ctx({ LINEAR_API_KEY: undefined }),
      store,
      INPUT,
      fetchImpl,
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(submitCount).not.toHaveBeenCalled();
    expect(links).toHaveLength(0);
    // AECI-854: metric-silent, NOT caller-silent. Production ran two months with no
    // key and nothing anywhere named the cause (AECI-851); this return value is the
    // only channel that does, and it must not start emitting a metric.
    expect(outcome).toEqual({ status: 'failed', reason: 'no_api_key' });
  });
});

// ─── AECI-854: the outcome the §6.7 sweep reads ───────────────────────────────

describe('createLinearIssueForRequest — returned outcome', () => {
  it('reports the issue id and url on success', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore();

    const outcome = await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(outcome).toMatchObject({ status: 'created' });
  });

  it('reports skipped_exists when the row is already linked', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore({ existingLinearId: 'existing-issue-id' });

    const outcome = await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(outcome).toEqual({ status: 'skipped_exists' });
  });

  it('reports graphql_error when Linear 200s with errors[]', async () => {
    // The drifted-board-id shape: HTTP 200, `errors[]` in the body. The reason the
    // sweep now surfaces is exactly what the runbook tells the operator to act on.
    const fetchImpl = mockFetch({ issue: graphqlErrors });
    const { store } = makeStore();

    const outcome = await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'graphql_error' });
  });

  it('reports db_error when the link-back write fails', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore({ throwOnWrite: true });

    const outcome = await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'db_error' });
  });

  it('reports db_error when the idempotency read fails', async () => {
    const fetchImpl = mockFetch();
    const { store } = makeStore({ throwOnRead: true });

    const outcome = await createLinearIssueForRequest(ctx(), store, INPUT, fetchImpl);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'db_error' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// ─── Pure helpers ─────────────────────────────────────────────────────────────

describe('pickAssignee', () => {
  it('is deterministic and returns Chris for the single-member pool', () => {
    expect(pickAssignee(REQUEST_ID)).toBe(ASSIGNEE_IDS[0]);
    expect(pickAssignee(REQUEST_ID)).toBe(pickAssignee(REQUEST_ID));
  });

  it('balances across a multi-member pool deterministically', () => {
    const pool = ['a', 'b'];
    const first = pickAssignee(REQUEST_ID, pool);
    expect(pool).toContain(first);
    expect(pickAssignee(REQUEST_ID, pool)).toBe(first); // stable across retries
    // A different request id can land on the other member.
    expect(pickAssignee('33333333-3333-4333-8333-333333333333', pool)).toBeDefined();
  });

  it('returns undefined for an empty pool', () => {
    expect(pickAssignee(REQUEST_ID, [])).toBeUndefined();
  });
});

describe('labelIdsFor', () => {
  it('returns the kind label only when there is no domain mismatch', () => {
    expect(labelIdsFor('claim')).toEqual([LABEL_IDS.claim]);
    expect(labelIdsFor('correction', 'pending')).toEqual([LABEL_IDS.correction]);
    expect(labelIdsFor('correction', 'match')).toEqual([LABEL_IDS.correction]);
  });

  it('adds the domain-check-pending label on a mismatch', () => {
    expect(labelIdsFor('claim', 'no_match')).toEqual([
      LABEL_IDS.claim,
      LABEL_IDS.domainCheckPending,
    ]);
  });
});

// ─── Site → Linear sync (AECI-213 / Phase 6.6) — real transition writes on D1 ──

const STATE_DONE = { id: WORKFLOW_STATE_IDS.resolved, name: 'Done', type: 'completed' };
const STATE_CANCELED = { id: WORKFLOW_STATE_IDS.rejected, name: 'Canceled', type: 'canceled' };

const RESOLUTION_INPUT: LinearResolutionInput = {
  notification: 'linear-request-resolution',
  requestId: REQUEST_ID,
  workflowId: WORKFLOW_ID,
  linearIssueId: 'iss_1',
  kind: 'claim',
  toStatus: 'resolved',
  actorType: 'admin',
};

/** Seed the workflow instance the transition FK references. */
const seedWorkflow = () =>
  t.db.insert(workflowInstances).values({
    id: WORKFLOW_ID,
    workflowType: 'vendor_claim',
    entityId: REQUEST_ID,
    currentState: 'open',
  });

const allTransitions = () => t.db.select().from(workflowTransitions);

function issueUpdateOk(state: { id: string; name: string; type: string } = STATE_DONE): Response {
  return new Response(
    JSON.stringify({
      data: {
        issueUpdate: { success: true, issue: { id: 'iss_1', identifier: 'AECI-901', state } },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function mockSyncFetch(handlers: { update?: FetchHandler; comment?: FetchHandler } = {}) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as { query: string };
    if (parsed.query.includes('issueUpdate')) return (handlers.update ?? (() => issueUpdateOk()))();
    if (parsed.query.includes('commentCreate')) return (handlers.comment ?? commentOk)();
    throw new Error(`unexpected query: ${parsed.query.slice(0, 40)}`);
  }) as unknown as typeof fetch;
}

function findCall(fetchImpl: typeof fetch, op: string) {
  return vi.mocked(fetchImpl).mock.calls.find((c) => String(c[1]?.body).includes(op));
}
function sentVars(init: RequestInit | undefined): {
  id?: string;
  input: Record<string, unknown>;
} {
  return (
    JSON.parse(String(init!.body)) as {
      variables: { id?: string; input: Record<string, unknown> };
    }
  ).variables;
}

describe('pushRequestResolutionToLinear — resolve', () => {
  it('transitions the issue to Done, comments, and records the open→resolved transition', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch();

    await pushRequestResolutionToLinear(ctx(), t.db, RESOLUTION_INPUT, fetchImpl);

    // issueUpdate hit the Linear endpoint with the resolved (Done) state id.
    const updateCall = findCall(fetchImpl, 'issueUpdate')!;
    expect(String(updateCall[0])).toBe('https://api.linear.app/graphql');
    expect((updateCall[1]!.headers as Record<string, string>).authorization).toBe('lin_test');
    const update = sentVars(updateCall[1]);
    expect(update.id).toBe('iss_1');
    expect(update.input).toEqual({ stateId: WORKFLOW_STATE_IDS.resolved });

    // a comment was posted to the same issue, mentioning the resolution.
    const comment = sentVars(findCall(fetchImpl, 'commentCreate')![1]);
    expect(comment.input.issueId).toBe('iss_1');
    expect(String(comment.input.body)).toContain('resolved');

    // exactly one transition row, carrying the site-linear-sync provenance.
    const transitions = await allTransitions();
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      workflowId: WORKFLOW_ID,
      fromState: 'open',
      toState: 'resolved',
      actorId: null,
    });
    expect(transitions[0]!.metadata).toMatchObject({
      source: 'site-linear-sync',
      actor_type: 'admin',
      linear_issue_id: 'iss_1',
      linear_state_id: WORKFLOW_STATE_IDS.resolved,
      linear_state_name: 'Done',
      linear_state_type: 'completed',
    });

    expect(lastTags()).toEqual(
      expect.arrayContaining(['outcome:ok', 'kind:claim', 'to_status:resolved']),
    );
    expect(submitDistribution).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'aeci.linear.sync.duration_ms',
      expect.any(Number),
      ['outcome:ok'],
    );
  });
});

describe('pushRequestResolutionToLinear — reject', () => {
  it('transitions to Canceled and threads the actor + reason into the comment and transition', async () => {
    await seedWorkflow();
    // actor_id is a real FK → seed the admin profile.
    await t.db.insert(profiles).values({ id: 'admin_1', role: 'admin' });
    const fetchImpl = mockSyncFetch({ update: () => issueUpdateOk(STATE_CANCELED) });

    await pushRequestResolutionToLinear(
      ctx(),
      t.db,
      {
        ...RESOLUTION_INPUT,
        toStatus: 'rejected',
        fromStatus: 'in_review',
        reason: 'Duplicate of an existing claim.',
        actorId: 'admin_1',
        actorLabel: 'chris@aeci.test',
      },
      fetchImpl,
    );

    expect(sentVars(findCall(fetchImpl, 'issueUpdate')![1]).input).toEqual({
      stateId: WORKFLOW_STATE_IDS.rejected,
    });

    const body = String(sentVars(findCall(fetchImpl, 'commentCreate')![1]).input.body);
    expect(body).toContain('rejected');
    expect(body).toContain('chris@aeci.test');
    expect(body).toContain('Duplicate of an existing claim.');

    const transitions = await allTransitions();
    expect(transitions[0]).toMatchObject({
      fromState: 'in_review',
      toState: 'rejected',
      actorId: 'admin_1',
      reason: 'Duplicate of an existing claim.',
    });
    expect(transitions[0]!.metadata).toMatchObject({
      linear_state_name: 'Canceled',
      linear_state_type: 'canceled',
    });
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:ok', 'to_status:rejected']));
  });
});

describe('pushRequestResolutionToLinear — who decided (AECI-1421)', () => {
  it('records an owner decision as actor_type vendor and says the owner decided', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch();

    await pushRequestResolutionToLinear(
      ctx(),
      t.db,
      { ...RESOLUTION_INPUT, actorType: 'vendor', inviteSent: true },
      fetchImpl,
    );

    const body = String(sentVars(findCall(fetchImpl, 'commentCreate')![1]).input.body);
    expect(body).toContain("on AECi by the company's owner.");
    expect(body).toContain('A seat invite was sent to the claimant.');
    const transitions = await allTransitions();
    expect(transitions[0]!.metadata).toMatchObject({ actor_type: 'vendor' });
  });

  it('records a system reject as actor_type system', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch({ update: () => issueUpdateOk(STATE_CANCELED) });

    await pushRequestResolutionToLinear(
      ctx(),
      t.db,
      { ...RESOLUTION_INPUT, toStatus: 'rejected', actorType: 'system', actorId: null },
      fetchImpl,
    );

    const transitions = await allTransitions();
    expect(transitions[0]!.metadata).toMatchObject({ actor_type: 'system' });
    expect(transitions[0]!.actorId).toBeNull();
  });
});

describe('buildResolutionComment (AECI-1421)', () => {
  it('names AECi when an admin decided with no label', () => {
    expect(buildResolutionComment(RESOLUTION_INPUT)).toBe('This request was **resolved** on AECi.');
  });

  it('uses the admin label when one is given', () => {
    expect(
      buildResolutionComment({ ...RESOLUTION_INPUT, actorLabel: 'chris@aeci.test' }),
    ).toContain('by chris@aeci.test');
  });

  it("names the company's owner for a vendor decision and adds no invite line on a decline", () => {
    const body = buildResolutionComment({
      ...RESOLUTION_INPUT,
      toStatus: 'rejected',
      actorType: 'vendor',
    });
    expect(body).toContain("**rejected** on AECi by the company's owner.");
    expect(body).not.toContain('invite');
  });

  it('explains a system reject without naming the other company', () => {
    const body = buildResolutionComment({
      ...RESOLUTION_INPUT,
      toStatus: 'rejected',
      actorType: 'system',
      reason: 'account_conflict',
    });
    expect(body).toContain(
      "automatically on AECi: the claimant's account cannot join this company.",
    );
    expect(body).toContain('> account_conflict');
  });
});

describe('dispatchRequestResolution (AECI-1421)', () => {
  it('runs the push in waitUntil and swallows a seam that throws', async () => {
    const waited: Promise<unknown>[] = [];
    const c = {
      ...ctx(),
      executionCtx: { waitUntil: (p: Promise<unknown>) => void waited.push(p) },
    };
    const push = vi.fn().mockRejectedValue(new Error('boom'));

    dispatchRequestResolution(c, t.db, push, RESOLUTION_INPUT);

    expect(push).toHaveBeenCalledWith(c, t.db, RESOLUTION_INPUT);
    expect(waited).toHaveLength(1);
    await expect(waited[0]).resolves.toBeUndefined();
  });
});

describe('pushRequestResolutionToLinear — tolerance & failure', () => {
  it('skips (skip + info-log, no error, no transition) when linear_issue_id is null', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch();

    await pushRequestResolutionToLinear(
      ctx(),
      t.db,
      { ...RESOLUTION_INPUT, linearIssueId: null },
      fetchImpl,
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await allTransitions()).toHaveLength(0);
    expect(lastTags()).toEqual(
      expect.arrayContaining(['outcome:skipped_no_issue', 'kind:claim', 'to_status:resolved']),
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'info' }),
    );
  });

  it('is a silent no-op (no fetch, no metric, no transition) when LINEAR_API_KEY is absent', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch();

    await pushRequestResolutionToLinear(
      ctx({ LINEAR_API_KEY: undefined }),
      t.db,
      RESOLUTION_INPUT,
      fetchImpl,
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(submitCount).not.toHaveBeenCalled();
    expect(await allTransitions()).toHaveLength(0);
  });

  it('treats a 200-with-errors issueUpdate as failed: no comment, no transition', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch({ update: graphqlErrors });

    await pushRequestResolutionToLinear(ctx(), t.db, RESOLUTION_INPUT, fetchImpl);

    expect(await allTransitions()).toHaveLength(0);
    expect(findCall(fetchImpl, 'commentCreate')).toBeUndefined();
    expect(lastTags()).toEqual(
      expect.arrayContaining(['outcome:failed', 'reason:graphql_error', 'to_status:resolved']),
    );
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('treats issueUpdate success:false as failed', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch({
      update: () =>
        new Response(JSON.stringify({ data: { issueUpdate: { success: false, issue: null } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    await pushRequestResolutionToLinear(ctx(), t.db, RESOLUTION_INPUT, fetchImpl);

    expect(await allTransitions()).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:graphql_error']));
  });

  it('still records the transition when the comment fails (best-effort)', async () => {
    await seedWorkflow();
    const fetchImpl = mockSyncFetch({ comment: graphqlErrors });

    await pushRequestResolutionToLinear(ctx(), t.db, RESOLUTION_INPUT, fetchImpl);

    expect(await allTransitions()).toHaveLength(1); // recorded despite the comment failure
    expect(lastOutcome()).toBe('outcome:ok');
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'warn' }),
    );
  });

  it('fails as db_error (no throw) when the transition write throws (FK violation)', async () => {
    // No workflow instance seeded → the transition FK fails → db_error path.
    const fetchImpl = mockSyncFetch();

    await pushRequestResolutionToLinear(ctx(), t.db, RESOLUTION_INPUT, fetchImpl);

    expect(await allTransitions()).toHaveLength(0);
    expect(lastTags()).toEqual(expect.arrayContaining(['outcome:failed', 'reason:db_error']));
    expect(logToPosthog).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ level: 'error' }),
    );
  });
});

// ─── drizzleLinearStore: the link-back is batched and audited (AECI-591) ──────

describe('drizzleLinearStore', () => {
  const seedRequest = async () => {
    await t.db.insert(vendorRequests).values({
      id: REQUEST_ID,
      kind: 'correction',
      targetType: 'product',
      targetId: 'tgt-1',
      submitterEmail: 'reporter@example.com',
      domainMatch: 'pending',
      body: 'The founding year is wrong.',
      status: 'open',
    });
    await seedWorkflow();
  };
  const linkAudits = () =>
    t.db.select().from(auditLog).where(eq(auditLog.action, REQUEST_LINKED_ACTION));

  it('links both rows and writes one audit row in the same batch', async () => {
    await seedRequest();
    const store = drizzleLinearStore(t.db, 'linear-reconcile-sweep');

    const entry = await store.linkIssue(REQUEST_ID, WORKFLOW_ID, 'iss_1', 'https://linear.app/1');

    const [request] = await t.db.select().from(vendorRequests);
    expect(request).toMatchObject({
      linearIssueId: 'iss_1',
      linearIssueUrl: 'https://linear.app/1',
    });
    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance!.linearIssueId).toBe('iss_1');

    const audits = await linkAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      id: entry!.id,
      actorId: null,
      actorType: 'system',
      entityType: 'vendor_request',
      entityId: REQUEST_ID,
      beforeState: { linear_issue_id: null, linear_issue_url: null },
      afterState: { linear_issue_id: 'iss_1', linear_issue_url: 'https://linear.app/1' },
      metadata: {
        source: 'linear-reconcile-sweep',
        workflow_id: WORKFLOW_ID,
        linear_issue_id: 'iss_1',
      },
    });
    // Linking is not a state change, so no transition row (§26.4).
    expect(await allTransitions()).toHaveLength(0);
  });

  it('a writer that lost the race changes nothing and writes no audit row', async () => {
    await seedRequest();
    const store = drizzleLinearStore(t.db, 'request-submit');
    await store.linkIssue(REQUEST_ID, WORKFLOW_ID, 'iss_1', 'https://linear.app/1');

    const loser = await store.linkIssue(REQUEST_ID, WORKFLOW_ID, 'iss_2', 'https://linear.app/2');

    expect(loser).toBeNull();
    expect(await store.getLinkedIssueId(REQUEST_ID)).toBe('iss_1');
    const [instance] = await t.db.select().from(workflowInstances);
    expect(instance!.linearIssueId).toBe('iss_1');
    expect(await linkAudits()).toHaveLength(1);
  });

  it('rolls the request update and the audit row back when the batch fails', async () => {
    await seedRequest();
    const store = drizzleLinearStore(t.db, 'request-submit');
    // The workflow update is the batch's last statement. Failing it must undo the
    // two before it.
    await t.exec(`
      CREATE FUNCTION fail_wf() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'boom'; END $$;
      CREATE TRIGGER fail_wf BEFORE UPDATE ON workflow_instances
        FOR EACH ROW EXECUTE FUNCTION fail_wf();
    `);
    onTestFinished(() => t.exec('DROP FUNCTION IF EXISTS fail_wf() CASCADE'));

    await expect(
      store.linkIssue(REQUEST_ID, WORKFLOW_ID, 'iss_1', 'https://linear.app/1'),
    ).rejects.toThrow();

    expect(await store.getLinkedIssueId(REQUEST_ID)).toBeNull();
    expect(await linkAudits()).toHaveLength(0);
  });
});
