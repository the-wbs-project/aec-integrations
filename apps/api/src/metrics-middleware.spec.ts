import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from './env';
import { errorHandler } from './errors';
import { metricsMiddleware, SLOW_REQUEST_METRIC, SLOW_REQUEST_MS } from './metrics-middleware';

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    POSTHOG_PROJECT_KEY: 'phc_test_token',
    POSTHOG_HOST: 'https://us.i.posthog.com',
    ENV: 'staging',
    ...overrides,
  };
}

function makeCtx(): {
  ctx: { waitUntil: ReturnType<typeof vi.fn>; passThroughOnException: ReturnType<typeof vi.fn> };
  promises: Promise<unknown>[];
} {
  const promises: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: vi.fn((p: Promise<unknown>) => {
        promises.push(p);
      }),
      passThroughOnException: vi.fn(),
    },
    promises,
  };
}

/**
 * Mirror the production wiring: the timing middleware lives on the parent app;
 * a sub-router owns its own `onError`, so thrown errors become responses before
 * control returns to the middleware's `finally`.
 */
function makeApp() {
  const sub = new Hono<{ Bindings: Env }>();
  sub.onError(errorHandler());
  sub.get('/api/products/:slug', (c) => c.json({ ok: true }));
  sub.get('/api/boom', () => {
    throw new Error('kaboom');
  });

  const app = new Hono<{ Bindings: Env }>();
  app.use('*', metricsMiddleware());
  app.route('/', sub);
  return app;
}

/** The PostHog OTLP metrics intake — the only telemetry destination (AECI-651). */
function posthogMetricCalls(fetchSpy: ReturnType<typeof vi.fn>) {
  return fetchSpy.mock.calls.filter((c) => String(c[0]).endsWith('/i/v1/metrics'));
}

type OtlpAttribute = { key: string; value: { stringValue?: string; doubleValue?: number } };

function posthogPointTags(fetchSpy: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const call = posthogMetricCalls(fetchSpy)[0]!;
  const body = JSON.parse(call[1]!.body as string);
  const point = body.resourceMetrics[0].scopeMetrics[0].metrics[0].histogram.dataPoints[0];
  return Object.fromEntries(
    point.attributes.map((a: OtlpAttribute) => [a.key, a.value.doubleValue ?? a.value.stringValue]),
  );
}

describe('metricsMiddleware (AECI-66)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('emits aeci.api.query.duration_ms tagged by the matched route pattern + status_class', async () => {
    const { ctx, promises } = makeCtx();
    const res = await makeApp().fetch(
      new Request('http://api/api/products/procore'),
      makeEnv(),
      ctx as never,
    );
    expect(res.status).toBe(200);
    await Promise.all(promises);

    const calls = posthogMetricCalls(fetchSpy);
    expect(calls).toHaveLength(1);
    const metric = JSON.parse(calls[0]![1]!.body as string).resourceMetrics[0].scopeMetrics[0]
      .metrics[0];
    expect(metric.name).toBe('aeci.api.query.duration_ms');
    // endpoint is the *pattern* (low cardinality), not the concrete slug
    expect(posthogPointTags(fetchSpy)).toEqual({
      endpoint: '/api/products/:slug',
      status_class: '2xx',
    });
  });

  it('drops the raw `status` tag — it is a cardinality multiplier (AECI-642 / §3.5)', async () => {
    const { ctx, promises } = makeCtx();
    await makeApp().fetch(new Request('http://api/api/products/procore'), makeEnv(), ctx as never);
    await Promise.all(promises);

    // The exact code lives on the error log for the same request; a per-code
    // split of a duration histogram was never a real query.
    expect(posthogPointTags(fetchSpy)).not.toHaveProperty('status');
  });

  it('still emits with status_class:5xx when a handler throws (sub-router onError converts it first)', async () => {
    const { ctx, promises } = makeCtx();
    const res = await makeApp().fetch(new Request('http://api/api/boom'), makeEnv(), ctx as never);
    expect(res.status).toBe(500);
    await Promise.all(promises);

    expect(posthogMetricCalls(fetchSpy)).toHaveLength(1);
    expect(posthogPointTags(fetchSpy)).toEqual({
      endpoint: '/api/boom',
      status_class: '5xx',
    });
  });

  describe('with the production fall-through routes registered last', () => {
    // index.ts ends with `app.all('/api/*')` and `app.all('*')`. Both match every
    // request, so "the last matched route" would tag everything `*`. The tag must
    // be the route that answered, as `c.req.routePath` gave under Hono 4.
    function makeAppWithFallThrough() {
      const app = makeApp();
      app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));
      app.all('*', (c) => c.json({ error: 'not found' }, 404));
      return app;
    }

    async function endpointFor(path: string): Promise<unknown> {
      const { ctx, promises } = makeCtx();
      await makeAppWithFallThrough().fetch(
        new Request(`http://api${path}`),
        makeEnv(),
        ctx as never,
      );
      await Promise.all(promises);
      return posthogPointTags(fetchSpy).endpoint;
    }

    it('tags a matched request with its own route pattern', async () => {
      expect(await endpointFor('/api/products/procore')).toBe('/api/products/:slug');
    });

    it('tags an unmatched API path with the fall-through pattern', async () => {
      expect(await endpointFor('/api/nope')).toBe('/api/*');
    });
  });

  it('reaches no Datadog intake — the leg is gone, not merely unconfigured (AECI-651)', async () => {
    const { ctx, promises } = makeCtx();
    await makeApp().fetch(new Request('http://api/api/products/procore'), makeEnv(), ctx as never);
    await Promise.all(promises);

    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes('datadoghq'))).toBe(false);
  });

  describe('slow-request timer', () => {
    function makeHangingApp(gate: Promise<void>) {
      const sub = new Hono<{ Bindings: Env }>();
      sub.get('/api/products/:slug', async (c) => {
        await gate;
        return c.json({ ok: true });
      });
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', metricsMiddleware());
      app.route('/', sub);
      return app;
    }

    function metricNames() {
      return posthogMetricCalls(fetchSpy).map(
        (c) =>
          JSON.parse(c[1]!.body as string).resourceMetrics[0].scopeMetrics[0].metrics[0]
            .name as string,
      );
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports a request while it is still hanging', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { ctx, promises } = makeCtx();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const pending = makeHangingApp(gate).fetch(
        new Request('http://api/api/products/procore'),
        makeEnv(),
        ctx as never,
      );
      await vi.advanceTimersByTimeAsync(SLOW_REQUEST_MS);

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'api.request.slow',
          route: '/api/products/:slug',
          elapsed_ms: SLOW_REQUEST_MS,
          db_in_flight: expect.any(Number),
        }),
      );
      // AECI-2635: the database fields no longer name D1.
      expect(Object.keys(warn.mock.calls[0]![0] as object).filter((k) => /d1/.test(k))).toEqual([]);
      await Promise.all(promises);
      expect(metricNames()).toContain(SLOW_REQUEST_METRIC);

      release();
      await pending;
    });

    it('logs the route pattern, never a token in the path (AECI-2416)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { ctx, promises } = makeCtx();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sub = new Hono<{ Bindings: Env }>();
      sub.get('/api/seat-invites/:token', async (c) => {
        await gate;
        return c.json({ ok: true });
      });
      const app = new Hono<{ Bindings: Env }>();
      app.use('*', metricsMiddleware());
      app.route('/', sub);
      const token = 'secret-invite-token-123';

      const pending = app.fetch(
        new Request(`http://api/api/seat-invites/${token}`),
        makeEnv(),
        ctx as never,
      );
      await vi.advanceTimersByTimeAsync(SLOW_REQUEST_MS);
      release();
      await pending;
      await Promise.all(promises);

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'api.request.slow',
          route: '/api/seat-invites/:token',
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
      const bodies = fetchSpy.mock.calls.map((c) => String(c[1]?.body ?? ''));
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) expect(body).not.toContain(token);
    });

    it('stays silent when the request ends in time', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { ctx, promises } = makeCtx();

      await makeApp().fetch(
        new Request('http://api/api/products/procore'),
        makeEnv(),
        ctx as never,
      );
      await vi.advanceTimersByTimeAsync(SLOW_REQUEST_MS * 2);
      await Promise.all(promises);

      expect(warn).not.toHaveBeenCalled();
      expect(metricNames()).not.toContain(SLOW_REQUEST_METRIC);
    });
  });

  it('no-ops when the key is absent (never breaks the request)', async () => {
    const { ctx, promises } = makeCtx();
    const res = await makeApp().fetch(
      new Request('http://api/api/products/procore'),
      makeEnv({ POSTHOG_PROJECT_KEY: undefined }),
      ctx as never,
    );
    expect(res.status).toBe(200);
    await Promise.all(promises);
    expect(posthogMetricCalls(fetchSpy)).toHaveLength(0);
  });
});
