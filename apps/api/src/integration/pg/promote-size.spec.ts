/**
 * AECI-2634: does the largest promote finish inside Hyperdrive's 60-second query limit?
 *
 * WHAT THIS DOES NOT PROVE. There is no real promote payload in the repo, so this times
 * the largest REALISTIC SYNTHETIC bundle built from the promote contract
 * (`PromotePayloadSchema`) on a local Postgres. The check against a real payload, through
 * Hyperdrive to PlanetScale, stays open (AECI-2597 owns the cluster measurements).
 *
 * The size: on 2026-12-23 the largest product in the review app was Procore Project
 * Management with 367 integrations (the review app's `integrationCount`). This bundle
 * carries 750, about twice that, each with four claims, every free-text field filled,
 * three vendors and every taxonomy facet from the reference seeds. It is a first-time
 * promote (every row is created), which writes the most rows.
 *
 * Two numbers are checked: the whole commit step, and the slowest single statement.
 * Hyperdrive's limit is per query. The client also sends a 50 s `statement_timeout`
 * (`STATEMENT_TIMEOUT_MS`), so a statement over it would fail here first.
 *
 * A third number is printed, not checked: the batch is one round trip per statement
 * (about 14,000 here), so its wall time through Hyperdrive is roughly the statement
 * count times the round-trip latency. Locally that latency is near zero.
 */

import { join } from 'node:path';

import { PromotePayloadSchema } from '@aeci/shared';
import { beforeAll, describe, expect, it } from 'vitest';

import { STATEMENT_TIMEOUT_MS, withDbInvocation } from '../../db/client';
import { fakeExecutionContext } from '../../test/helpers';
import {
  runPromoteWorkflow,
  type PromoteStepRunner,
  type PromoteWorkflowParams,
} from '../../workflows/promote-workflow';
import {
  applySqlFile,
  clearStatements,
  connectionName,
  envFor,
  resetDatabase,
  sqlQuery,
  statements,
} from './harness';

const HYPERDRIVE_QUERY_LIMIT_MS = 60_000;
const INTEGRATIONS = 750;
const CLAIMS_PER_INTEGRATION = 4;
const SEED_DIR = join(__dirname, '..', '..', '..', 'seed');

const prose = (n: number, seed: string) =>
  `${seed}: ${'Synchronises project records between the two systems in both directions. '.repeat(n)}`.trim();
const endpointId = (i: number) => `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`;

const fakeStep: PromoteStepRunner = {
  do: (async (_name: string, second: unknown, third?: unknown) => {
    const callback = (typeof second === 'function' ? second : third) as () => Promise<unknown>;
    return callback();
  }) as PromoteStepRunner['do'],
};

let payload: ReturnType<typeof PromotePayloadSchema.parse>;

beforeAll(async () => {
  await resetDatabase();
  for (const seed of ['taxonomy.sql', 'data-objects.sql', 'trades.sql']) {
    await applySqlFile(join(SEED_DIR, seed));
  }
  // The other endpoint of every integration is an already-promoted product.
  await sqlQuery(
    `INSERT INTO products (id, slug, name, created_at, updated_at)
     SELECT '00000000-0000-4000-9000-' || lpad(g::text, 12, '0'), 'endpoint-' || g,
            'Endpoint product ' || g, now()::text, now()::text
     FROM generate_series(1, $1::int) g`,
    [INTEGRATIONS],
  );
  const slugs = async (table: string) =>
    (await sqlQuery<{ slug: string }>(`SELECT slug FROM ${table} ORDER BY slug`)).map(
      (r) => r.slug,
    );
  const [categories, audiences, phases, trades, dataObjects] = await Promise.all([
    slugs('taxonomy_categories'),
    slugs('taxonomy_audiences'),
    slugs('taxonomy_phases'),
    slugs('taxonomy_trades'),
    slugs('taxonomy_data_objects'),
  ]);
  expect(dataObjects.length).toBeGreaterThanOrEqual(CLAIMS_PER_INTEGRATION);

  const vendor = (ref: string, name: string) => ({
    ref,
    companyName: name,
    description: prose(6, name),
    website: `https://${ref}.example.com`,
    headquarters: 'San Francisco, CA, USA',
    foundedYear: 2003,
    linkedinUrl: `https://www.linkedin.com/company/${ref}`,
    sourceUrl: `https://${ref}.example.com/about`,
    contactEmail: `partners@${ref}.example.com`,
  });
  payload = PromotePayloadSchema.parse({
    vendors: [
      vendor('v1', 'Largest Vendor'),
      vendor('v2', 'Partner One'),
      vendor('v3', 'Partner Two'),
    ],
    product: {
      ref: 'p1',
      name: 'Largest Product',
      description: prose(12, 'Largest Product'),
      website: 'https://v1.example.com/product',
      toolIntegrationsUrl: 'https://v1.example.com/marketplace',
      apiDocsUrl: 'https://developers.v1.example.com',
      categories: categories.slice(0, 12),
      audiences,
      phases,
      trades: trades.slice(0, 20),
      dataObjects,
    },
    integrations: Array.from({ length: INTEGRATIONS }, (_, i) => ({
      ref: `i${i + 1}`,
      name: `Largest Product for Endpoint product ${i + 1}`,
      sourceProduct: i % 2 === 0 ? { ref: 'p1' } : { supabaseId: endpointId(i + 1) },
      targetProduct: i % 2 === 0 ? { supabaseId: endpointId(i + 1) } : { ref: 'p1' },
      builtByVendor: { ref: 'v1' },
      mechanismKind: 'native',
      mechanismName: 'REST API connector',
      direction: 'both',
      description: prose(4, `Integration ${i + 1}`),
      listingUrl: `https://v1.example.com/marketplace/${i + 1}`,
      docsUrl: `https://docs.v1.example.com/integrations/${i + 1}`,
      pricingModel: 'Included',
      maturity: 'GA',
      claims: Array.from({ length: CLAIMS_PER_INTEGRATION }, (_, c) => ({
        dataObject: dataObjects[(i + c) % dataObjects.length],
        direction: 'both',
        attestations: [{ source: 'aeci', asserted: true, note: 'From the vendor listing.' }],
      })),
    })),
  });
});

describe('the largest realistic synthetic promote (real-payload check still open)', () => {
  it(`commits ${INTEGRATIONS} integrations inside the 60 s Hyperdrive limit`, async () => {
    clearStatements();
    const name = connectionName('size');
    const jobId = 'it2634-largest-promote';
    const bytes = JSON.stringify(payload).length;
    const started = performance.now();
    await withDbInvocation(undefined, () =>
      runPromoteWorkflow(
        envFor(name),
        fakeExecutionContext(),
        {
          payload: {
            jobId,
            sourceUrl: 'http://localhost/api/promote',
            payload,
          } as PromoteWorkflowParams,
          instanceId: jobId,
        },
        fakeStep,
        {
          syncAlgolia: async () => {},
          notifyIndexNow: async () => {},
          refreshHomeStats: async () => {},
          notifyProposalOwners: async () => {},
          dispatchHooks: () => {},
        },
      ),
    );
    const totalMs = performance.now() - started;
    const wire = statements(name);
    const slowest = wire.reduce((a, b) => (b.ms > a.ms ? b : a));
    const begin = wire.findIndex((e) => /^BEGIN/i.test(e.sql));
    const commit = wire.findIndex((e) => /^COMMIT/i.test(e.sql));
    const batchMs = wire.slice(begin, commit + 1).reduce((sum, e) => sum + e.ms, 0);
    const [counts] = await sqlQuery<{ integrations: number; claims: number; audit: number }>(
      `SELECT (SELECT count(*) FROM integrations)::int AS integrations,
              (SELECT count(*) FROM claims)::int AS claims,
              (SELECT count(*) FROM audit_log)::int AS audit`,
    );
    // The numbers the report quotes. Written past the lane's `silent` setting on purpose,
    // so a run by hand and the CI log both show them.
    process.stderr.write(
      `${JSON.stringify({
        aeci2634_largest_promote: {
          payloadBytes: bytes,
          integrations: counts!.integrations,
          claims: counts!.claims,
          auditRows: counts!.audit,
          statements: wire.length,
          batchStatements: commit - begin + 1,
          totalMs: Math.round(totalMs),
          batchMs: Math.round(batchMs),
          slowestStatementMs: Math.round(slowest.ms),
          slowestStatement: slowest.sql.slice(0, 80),
          // Each statement is one round trip. Locally a round trip costs well under a
          // millisecond. Through Hyperdrive it costs the Worker-to-database latency, so
          // the batch's wall time grows with it. Not checked: we do not know that
          // latency until AECI-2597 measures it.
          batchMsAtRoundTripMs: Object.fromEntries(
            [1, 2, 5, 10].map((rtt) => [rtt, Math.round(batchMs + (commit - begin + 1) * rtt)]),
          ),
        },
      })}\n`,
    );
    expect(counts!.integrations).toBe(INTEGRATIONS);
    expect(counts!.claims).toBe(INTEGRATIONS * CLAIMS_PER_INTEGRATION);
    expect(totalMs).toBeLessThan(HYPERDRIVE_QUERY_LIMIT_MS);
    expect(slowest.ms).toBeLessThan(STATEMENT_TIMEOUT_MS);
  });
});
