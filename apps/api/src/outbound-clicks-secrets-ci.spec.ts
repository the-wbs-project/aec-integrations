/**
 * AECI-940 — the production promote provisions the outbound click export's ingest
 * token, the export workflow presents the same GitHub secret, no other tier receives
 * it, and the PostHog key never reaches a Worker (ADR 0024).
 *
 * The PR suite never runs the promote workflow, so this file is the gate that keeps
 * the wiring from being deleted or widened silently.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const WORKFLOWS = join(__dirname, '..', '..', '..', '.github', 'workflows');
const readWorkflow = (name: string): string => readFileSync(join(WORKFLOWS, name), 'utf8');
const PROD = readWorkflow('promote-to-prod.yml');
const EXPORT = readWorkflow('outbound-clicks-export.yml');

function secretList(raw: string, key: string): string[] {
  const match = raw.match(new RegExp(`^\\s*${key}:\\s*'([^']*)'`, 'm'));
  if (!match) throw new Error(`${key} not found in workflow`);
  return match[1]!.split(/\s+/).filter(Boolean);
}

describe('AECI-940: OUTBOUND_CLICKS_INGEST_TOKEN is provisioned by the production promote', () => {
  it('maps the GH secret into the preflight step and lists it as recommended', () => {
    expect(PROD).toContain(
      'OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION: ${{ secrets.OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION }}',
    );
    expect(secretList(PROD, 'RECOMMENDED_SECRETS')).toContain(
      'OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION',
    );
    expect(secretList(PROD, 'REQUIRED_SECRETS')).not.toContain(
      'OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION',
    );
  });

  it('pushes it to the production API Worker', () => {
    expect(PROD).toMatch(/wrangler secret put OUTBOUND_CLICKS_INGEST_TOKEN --env production/);
  });

  it.each(['deploy.yml', 'promote-to-demo.yml'])('never pushes the token from %s', (name) => {
    expect(readWorkflow(name)).not.toMatch(/secret put OUTBOUND_CLICKS_INGEST_TOKEN/);
  });

  it('the export workflow presents the same secret, against production, daily', () => {
    expect(EXPORT).toContain(
      'OUTBOUND_CLICKS_INGEST_TOKEN: ${{ secrets.OUTBOUND_CLICKS_INGEST_TOKEN_PRODUCTION }}',
    );
    expect(EXPORT).toContain(
      'ops:outbound-clicks-export -- --site https://www.aecintegrations.com',
    );
    expect(EXPORT).toMatch(/cron: '20 2 \* \* \*'/);
  });

  it('keeps the PostHog key a GitHub secret of the export job only', () => {
    expect(EXPORT).toContain(
      'POSTHOG_OUTBOUND_CLICKS_API_KEY: ${{ secrets.POSTHOG_OUTBOUND_CLICKS_API_KEY }}',
    );
    for (const name of ['promote-to-prod.yml', 'promote-to-demo.yml', 'deploy.yml']) {
      expect(readWorkflow(name), name).not.toContain('POSTHOG_OUTBOUND_CLICKS_API_KEY');
    }
  });
});
