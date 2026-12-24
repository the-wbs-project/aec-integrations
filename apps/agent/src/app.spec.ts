import { describe, expect, it } from 'vitest';

import app from './app';
import type { Env } from './env';

/**
 * The one question this file exists to answer: does the access gate actually
 * cover the FLUE AGENT MOUNTS, or only the routes this app declares itself?
 *
 * Flue's `createAgentRouter()` returns an ordinary Hono sub-app and `app.route()`
 * merges its routes into the parent router. Hono dispatches matching handlers in
 * REGISTRATION order, so a wildcard middleware registered before the `route()`
 * calls runs ahead of every merged handler. That is an ordering property, not a
 * structural one — which is exactly why it is asserted rather than assumed. Move
 * `app.use('*', requireAccess())` below the mounts in `src/app.ts` and these
 * tests go red instead of the agent going open.
 */

const ENV = { TOOL_TOKEN: 'secret' } as Env;

/** The one agent mount (AECI-2485 retired the Workers AI mount). */
const AGENT_PATHS = ['/agents/catalog/conversation-1'];

/** The spike's second mount. It must not answer, even with a credential. */
const RETIRED_AGENT_PATH = '/agents/catalog-claude/conversation-1';

describe('the app gate', () => {
  it.each(AGENT_PATHS)('403s %s with no credential', async (path) => {
    const res = await app.request(path, { method: 'GET' }, ENV);
    expect(res.status).toBe(403);
  });

  it.each(AGENT_PATHS)('403s a POST to %s with no credential', async (path) => {
    // Guards: a conversation is DRIVEN by POST, so the read path being shut is
    // only half the answer.
    const res = await app.request(
      path,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      ENV,
    );
    expect(res.status).toBe(403);
  });

  it.each(AGENT_PATHS)('403s %s with a WRONG token', async (path) => {
    const res = await app.request(path, { headers: { Authorization: 'Bearer wrong' } }, ENV);
    expect(res.status).toBe(403);
  });

  it('403s an unknown path too, rather than 404ing it', async () => {
    // Guards: a 404 on an unauthenticated request leaks which routes exist.
    const res = await app.request('/agents/nope', {}, ENV);
    expect(res.status).toBe(403);
  });

  it('403s /health as well — nothing on this Worker is public', async () => {
    const res = await app.request('/health', {}, ENV);
    expect(res.status).toBe(403);
  });

  it('lets /health through WITH the token, proving the gate is not blanket-denying', async () => {
    // Guards: the negative tests above would pass just as well if every route
    // 403'd unconditionally. This is the control.
    const res = await app.request('/health', { headers: { Authorization: 'Bearer secret' } }, ENV);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('403s the chat page at / with no credential', async () => {
    // Guards: the test chat page is inlined into the Worker bundle rather than
    // served from a Cloudflare `assets` binding precisely so this holds. Assets
    // are served AHEAD of the Worker, so an `assets` binding would put an
    // ungated page on a Worker whose premise is that nothing here is public.
    const res = await app.request('/', {}, ENV);
    expect(res.status).toBe(403);
  });

  it('serves the chat page at / WITH the token', async () => {
    const res = await app.request('/', { headers: { Authorization: 'Bearer secret' } }, ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    // The page addresses the one mount and nothing else.
    expect(html).toContain("'/agents/catalog'");
    expect(html).not.toContain('/agents/catalog-claude');
    expect(html).toContain('view=updates');
  });

  it('inlines the Markdown renderer and cost helpers into the page (AECI-2556)', async () => {
    const res = await app.request('/', { headers: { Authorization: 'Bearer secret' } }, ENV);
    const html = await res.text();
    expect(html).not.toContain('<!-- CHAT_RENDER -->');
    expect(html).toContain('root.ChatRender = {');
    // The helpers come before the page script that uses them.
    expect(html.indexOf('root.ChatRender = {')).toBeLessThan(
      html.indexOf("var MOUNT = '/agents/catalog'"),
    );
    // No external script: the page works offline from the Worker alone.
    expect(html).not.toMatch(/<script[^>]+src=/i);
  });

  it('reaches the Flue router WITH the token', async () => {
    // Guards: the same control for the mounted agents. Anything other than 403
    // proves the request got PAST the gate and into Flue's router; what Flue
    // then answers for a non-existent conversation is its business, not ours.
    //
    // This test prints a Flue error to stderr ("Agent route invoked before the
    // runtime was configured"). That line IS the evidence: it can only be
    // emitted from inside the mounted router, so seeing it proves the gate
    // forwarded the request rather than short-circuiting it.
    for (const path of AGENT_PATHS) {
      const res = await app.request(path, { headers: { Authorization: 'Bearer secret' } }, ENV);
      expect(res.status).not.toBe(403);
    }
  });

  it('runs the chat guard on a signed-in POST, ahead of the Flue router (AECI-2490)', async () => {
    // Guards: the guard is registered between `requireAccess()` and the mount.
    // A message over the character cap is refused with no Clef call, so a 422
    // `message_refused` here can only come from the guard. Were it registered
    // after the mount, Flue would have admitted the message instead.
    const res = await app.request(
      AGENT_PATHS[0]!,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'user', body: 'a'.repeat(501) }),
      },
      ENV,
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { type: string; meta: { reason: string } } };
    expect(body.error.type).toBe('message_refused');
    expect(body.error.meta.reason).toBe('message_too_long');
  });

  it('no longer mounts the retired second agent path', async () => {
    // Guards: AECI-2485 mount map. With a valid credential the request clears
    // the gate, so a 404 here means no router is mounted at that path.
    const res = await app.request(
      RETIRED_AGENT_PATH,
      { headers: { Authorization: 'Bearer secret' } },
      ENV,
    );
    expect(res.status).toBe(404);
  });
});
