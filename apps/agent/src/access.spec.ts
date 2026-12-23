import { Hono } from 'hono';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

import { requireAccess, type AccessVariables } from './access';
import type { Env } from './env';

/**
 * `src/access.ts` is a BYTE-FOR-BYTE copy of `apps/datatool/src/access.ts`.
 * Divergence between the two copies is the risk this spike carries, so the first
 * test here is a file comparison, not a behaviour assertion.
 */

function appWith(env: Partial<Env>) {
  const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>();
  app.use('*', requireAccess());
  app.get('/guarded', (c) => c.json({ operator: c.get('operator') }));
  return (headers: Record<string, string> = {}) => app.request('/guarded', { headers }, env as Env);
}

describe('requireAccess', () => {
  it('is identical to the datatool copy', async () => {
    const { readFileSync } = await import('node:fs');
    const mine = readFileSync(new URL('./access.ts', import.meta.url), 'utf8');
    const theirs = readFileSync(new URL('../../datatool/src/access.ts', import.meta.url), 'utf8');
    expect(mine).toBe(theirs);
  });

  it('FAILS CLOSED with no credential at all', async () => {
    // Guards: the whole gate. A Flue agent router has no built-in auth, so an
    // open default here means anyone who can reach a conversation URL can drive it.
    const res = await appWith({ TOOL_TOKEN: 'secret' })();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: {
        code: 'FORBIDDEN',
        message: 'Cloudflare Access (or a valid tool token) required',
      },
    });
  });

  it('fails closed when NOTHING is configured either', async () => {
    // Guards: an unconfigured Worker must be shut, not open. `TOOL_TOKEN` is
    // optional, and absent means the bearer path cannot authenticate anyone.
    const res = await appWith({})({ Authorization: 'Bearer anything' });
    expect(res.status).toBe(403);
  });

  it('rejects a wrong bearer token', async () => {
    const res = await appWith({ TOOL_TOKEN: 'secret' })({ Authorization: 'Bearer wrong' });
    expect(res.status).toBe(403);
  });

  it('rejects a non-Bearer scheme carrying the right value', async () => {
    const res = await appWith({ TOOL_TOKEN: 'secret' })({ Authorization: 'Basic secret' });
    expect(res.status).toBe(403);
  });

  it('accepts the shared-secret bearer and records the operator', async () => {
    const res = await appWith({ TOOL_TOKEN: 'secret' })({ Authorization: 'Bearer secret' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ operator: 'tool-token' });
  });

  it('fails closed on an unverifiable Access assertion', async () => {
    // Guards: a forged or expired JWT must fall through to 403, never through.
    const res = await appWith({
      ACCESS_AUD: 'aud-value',
      ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
    })({ 'Cf-Access-Jwt-Assertion': 'not.a.jwt' });
    expect(res.status).toBe(403);
  });

  it('ignores an Access assertion when the team domain is a placeholder', async () => {
    const res = await appWith({
      ACCESS_AUD: 'aud-value',
      ACCESS_TEAM_DOMAIN: 'REPLACE_WITH_TEAM',
    })({ 'Cf-Access-Jwt-Assertion': 'anything' });
    expect(res.status).toBe(403);
  });

  describe('non-GET requests must be same-origin JSON (AECI-2422)', () => {
    function postApp() {
      const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>();
      app.use('*', requireAccess());
      app.post('/guarded', (c) => c.json({ operator: c.get('operator') }));
      return (headers: Record<string, string>) =>
        app.request(
          'https://tool.example.workers.dev/guarded',
          { method: 'POST', headers, body: '{}' },
          { TOOL_TOKEN: 'secret' } as Env,
        );
    }
    const AUTH = { Authorization: 'Bearer secret' };
    const JSON_TYPE = { 'content-type': 'application/json' };

    it('accepts a same-origin JSON post', async () => {
      const res = await postApp()({
        ...AUTH,
        ...JSON_TYPE,
        Origin: 'https://tool.example.workers.dev',
      });
      expect(res.status).toBe(200);
    });

    it('accepts a JSON post with no Origin, as curl sends it', async () => {
      const res = await postApp()({ ...AUTH, 'content-type': 'application/json; charset=utf-8' });
      expect(res.status).toBe(200);
    });

    // Guards: a sibling Worker on the same workers.dev subdomain is the same
    // site, so the browser sends the Access cookie with its POST.
    it.each([
      'https://evil.example.workers.dev',
      'https://example.com',
      'http://tool.example.workers.dev',
      'null',
    ])('rejects a post from origin %s, valid credential or not', async (origin) => {
      const res = await postApp()({ ...AUTH, ...JSON_TYPE, Origin: origin });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: {
          code: 'CROSS_SITE_REQUEST',
          message: "Requests must come from this tool's own page",
        },
      });
    });

    // Guards: the body types a cross-site HTML form can send without a preflight.
    it.each([undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data'])(
      'rejects content-type %s with 415',
      async (type) => {
        const headers: Record<string, string> = { ...AUTH };
        if (type) headers['content-type'] = type;
        const res = await postApp()(headers);
        expect(res.status).toBe(415);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
          'UNSUPPORTED_MEDIA_TYPE',
        );
      },
    );

    it('leaves GET alone, whatever the Origin', async () => {
      const res = await appWith({ TOOL_TOKEN: 'secret' })({
        ...AUTH,
        Origin: 'https://evil.example.workers.dev',
      });
      expect(res.status).toBe(200);
    });
  });

  describe('Access JWTs: a person alone, a service token only with the bearer (AECI-2667)', () => {
    const TEAM = 'example.cloudflareaccess.com';
    const AUD = 'aud-value';
    let getKey: JWTVerifyGetKey;
    let sign: (claims: Record<string, unknown>) => Promise<string>;

    beforeAll(async () => {
      const { privateKey, publicKey } = await generateKeyPair('RS256');
      const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
      getKey = createLocalJWKSet({ keys: [jwk] });
      sign = (claims) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
          .setIssuer(`https://${TEAM}`)
          .setAudience(AUD)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(privateKey);
    });

    function jwtApp(env: Partial<Env>) {
      const app = new Hono<{ Bindings: Env; Variables: AccessVariables }>();
      app.use('*', requireAccess({ getKey }));
      app.get('/guarded', (c) => c.json({ operator: c.get('operator') }));
      return (headers: Record<string, string>) =>
        app.request('/guarded', { headers }, {
          ACCESS_AUD: AUD,
          ACCESS_TEAM_DOMAIN: TEAM,
          ...env,
        } as Env);
    }

    const PERSON = { email: 'chris@example.com', type: 'app' };
    // The shape the edge issues for the shared `aeci-gh-actions` service token.
    const SERVICE = { common_name: 'a0591e50.access', type: 'app' };

    it("accepts a person's Access JWT alone and records their email", async () => {
      const res = await jwtApp({ TOOL_TOKEN: 'secret' })({
        'Cf-Access-Jwt-Assertion': await sign(PERSON),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ operator: 'chris@example.com' });
    });

    // Guards: the shared CI service token reaches every gated Worker on the
    // account. A valid signature alone proves only "some CI job".
    it('refuses a service-token JWT alone', async () => {
      const res = await jwtApp({ TOOL_TOKEN: 'secret' })({
        'Cf-Access-Jwt-Assertion': await sign(SERVICE),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    });

    it('refuses a service-token JWT with a wrong bearer token', async () => {
      const res = await jwtApp({ TOOL_TOKEN: 'secret' })({
        'Cf-Access-Jwt-Assertion': await sign(SERVICE),
        Authorization: 'Bearer wrong',
      });
      expect(res.status).toBe(403);
    });

    it('refuses a JWT whose email claim is empty or not a string', async () => {
      for (const email of ['', '   ', 42, null]) {
        const res = await jwtApp({})({
          'Cf-Access-Jwt-Assertion': await sign({ ...SERVICE, email }),
        });
        expect(res.status).toBe(403);
      }
    });

    it('accepts a service-token JWT together with the bearer token', async () => {
      const res = await jwtApp({ TOOL_TOKEN: 'secret' })({
        'Cf-Access-Jwt-Assertion': await sign(SERVICE),
        Authorization: 'Bearer secret',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ operator: 'tool-token' });
    });

    it("refuses a person's JWT for another audience", async () => {
      const res = await jwtApp({ ACCESS_AUD: 'other-aud' })({
        'Cf-Access-Jwt-Assertion': await sign(PERSON),
      });
      expect(res.status).toBe(403);
    });
  });
});
