/**
 * AECI-2474: the SSR Worker's copy of the My stack switch, and the page script that
 * tells the browser. Off, the page carries nothing at all.
 */
import { describe, expect, it } from 'vitest';

import type { WebEnv } from './env';
import {
  buildMyStackBootstrapScript,
  buildMyStackPublicConfig,
  injectMyStackBootstrap,
  webMyStackEnabled,
} from './my-stack-bootstrap-inject';

function makeEnv(overrides: Partial<WebEnv> = {}): WebEnv {
  return {
    ASSETS: {} as Fetcher,
    API: {} as Fetcher,
    MY_STACK_ENABLED: 'true',
    ENV: 'staging',
    ...overrides,
  };
}

function html(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  });
}

const PAGE = '<html><head><title>x</title></head><body></body></html>';
const SCRIPT = '<script>window.__AECI_MY_STACK__={"enabled":true};</script>';

describe('webMyStackEnabled (AECI-2474)', () => {
  it.each([undefined, '', 'false', 'TRUE', ' true', '1'])('is off for %j', (value) => {
    expect(webMyStackEnabled({ MY_STACK_ENABLED: value })).toBe(false);
    expect(buildMyStackPublicConfig(makeEnv({ MY_STACK_ENABLED: value }))).toBeNull();
    expect(buildMyStackBootstrapScript(makeEnv({ MY_STACK_ENABLED: value }))).toBeNull();
  });

  it('is on only for the literal "true", and the script carries nothing else', () => {
    expect(webMyStackEnabled({ MY_STACK_ENABLED: 'true' })).toBe(true);
    expect(buildMyStackPublicConfig(makeEnv())).toEqual({ enabled: true });
    expect(buildMyStackBootstrapScript(makeEnv())).toBe(SCRIPT);
  });
});

describe('injectMyStackBootstrap (AECI-2474)', () => {
  it('splices the script before </head> and drops content-length', async () => {
    const res = html(PAGE, { headers: { 'content-type': 'text/html', 'content-length': '55' } });
    const out = await injectMyStackBootstrap(res, makeEnv());
    expect(await out.text()).toBe(
      `<html><head><title>x</title>${SCRIPT}</head><body></body></html>`,
    );
    expect(out.headers.get('content-length')).toBeNull();
  });

  it('also marks a 404 page, so a session that starts there knows the switch', async () => {
    const out = await injectMyStackBootstrap(html(PAGE, { status: 404 }), makeEnv());
    expect(out.status).toBe(404);
    expect(await out.text()).toContain(SCRIPT);
  });

  it('leaves the page byte-for-byte alone when the switch is off', async () => {
    const res = html(PAGE);
    const out = await injectMyStackBootstrap(res, makeEnv({ MY_STACK_ENABLED: 'false' }));
    expect(out).toBe(res);
  });

  it.each([
    ['a 5xx', html(PAGE, { status: 503 })],
    ['a redirect', new Response(null, { status: 303, headers: { location: '/' } })],
    ['JSON', new Response('{}', { headers: { 'content-type': 'application/json' } })],
    ['HTML with no </head>', html('<p>hi</p>')],
  ])('leaves %s alone', async (_label, res) => {
    expect(await injectMyStackBootstrap(res, makeEnv())).toBe(res);
  });
});
