/**
 * AECI-821: the production promote provisions the Bing Webmaster Tools key, and no
 * other tier receives it.
 *
 * The key is RECOMMENDED, not required: absent, the search ingest's Bing lane is
 * skipped and says so on its heartbeat. But the push step is the only thing that
 * gets the key onto the Worker, and the PR suite never runs the promote workflow,
 * so this file keeps the wiring from being deleted silently. It also pins the
 * secret's name, `BWT_API_KEY_PRODUCTION`, which the operator creates by hand.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isWwwBingSite } from './lib/search-ingest-bing';

const ROOT = join(__dirname, '..', '..', '..');
const WORKFLOWS = join(ROOT, '.github', 'workflows');
const readWorkflow = (name: string): string => readFileSync(join(WORKFLOWS, name), 'utf8');
const PROD = readWorkflow('promote-to-prod.yml');

function secretList(raw: string, key: string): string[] {
  const match = raw.match(new RegExp(`^\\s*${key}:\\s*'([^']*)'`, 'm'));
  if (!match) throw new Error(`${key} not found in workflow`);
  return match[1]!.split(/\s+/).filter(Boolean);
}

describe('AECI-821: BWT_API_KEY is provisioned by the production promote', () => {
  it('maps the GH secret into the preflight step and lists it as recommended', () => {
    expect(PROD).toContain('BWT_API_KEY_PRODUCTION: ${{ secrets.BWT_API_KEY_PRODUCTION }}');
    expect(secretList(PROD, 'RECOMMENDED_SECRETS')).toContain('BWT_API_KEY_PRODUCTION');
    expect(secretList(PROD, 'REQUIRED_SECRETS')).not.toContain('BWT_API_KEY_PRODUCTION');
  });

  it('pushes it to the production API Worker, and skips with a warning when empty', () => {
    expect(PROD).toMatch(/wrangler secret put BWT_API_KEY --env production/);
    expect(PROD).toContain('BWT_API_KEY_VALUE: ${{ secrets.BWT_API_KEY_PRODUCTION }}');
    expect(PROD).toMatch(
      /if \[ -z "\$BWT_API_KEY_VALUE" \]; then\s+echo "::warning::BWT_API_KEY_PRODUCTION not set[^\n]*"\s+exit 0/,
    );
  });

  it.each(['deploy.yml', 'promote-to-demo.yml'])('never pushes the key from %s', (name) => {
    expect(readWorkflow(name)).not.toMatch(/BWT_API_KEY/);
  });

  it('documents the key in .dev.vars.example, empty', () => {
    const example = readFileSync(join(ROOT, 'apps', 'api', '.dev.vars.example'), 'utf8');
    expect(example).toMatch(/^BWT_API_KEY=$/m);
  });
});

/**
 * AECI-2075: the key travels in the request URL as `?apikey=`. A staging read on
 * 2026-11-26 showed that `redact_query_string` strips the query string from an
 * outbound fetch span too (`url.full` without it, `url.query` empty). That setting
 * is the only thing keeping the key out of Cloudflare's stored traces, so every
 * observability block in the API Worker's config must keep it.
 */
describe('AECI-2075: every API observability block redacts query strings', () => {
  // Parsed, not pattern-matched, so a commented-out setting does not count. Same
  // comment-strip as wrangler-legal-publish.spec.ts.
  type Block = { observability?: { redact_query_string?: unknown } };
  const raw = readFileSync(join(ROOT, 'apps', 'api', 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as Block & { env: Record<string, Block> };

  it('has no environment block beyond staging, demo and production', () => {
    expect(Object.keys(config.env).sort()).toEqual(['demo', 'production', 'staging']);
  });

  it.each(['root', 'staging', 'demo', 'production'])('sets it to true in %s', (name) => {
    const block = name === 'root' ? config : config.env[name];
    expect(block?.observability?.redact_query_string).toBe(true);
  });
});

/**
 * AECI-936: Chris read the registered site from BWT on 2026-12-16. Production sets
 * it, exactly, and it passes the lane's own `www.` gate. No other block sets it: no
 * other tier holds the key, and a stray value would only mislead.
 */
describe('AECI-936: BWT_SITE_URL is set on production only', () => {
  type VarsBlock = { vars?: Record<string, unknown> };
  const raw = readFileSync(join(ROOT, 'apps', 'api', 'wrangler.jsonc'), 'utf8');
  const config = JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  ) as VarsBlock & { env: Record<string, VarsBlock> };

  it('names the site exactly as BWT registered it, and the lane accepts it', () => {
    const value = config.env.production?.vars?.BWT_SITE_URL;
    expect(value).toBe('https://www.aecintegrations.com/');
    expect(isWwwBingSite(value as string)).toBe(true);
  });

  it.each(['root', 'staging', 'demo'])('leaves it unset in %s', (name) => {
    const block = name === 'root' ? config : config.env[name];
    expect(block?.vars?.BWT_SITE_URL).toBeUndefined();
  });
});
