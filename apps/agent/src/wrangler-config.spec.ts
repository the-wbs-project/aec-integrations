/**
 * Every deployed wrangler block must carry the Cloudflare Access vars that
 * `src/access.ts` reads.
 *
 * Without BOTH `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, `requireAccess()` skips
 * JWT verification entirely, so a user who has signed in through Access still
 * gets a 403. Every other spec injects `env` by hand, which is exactly why the
 * first deploy shipped without them and the suite stayed green. `vars` is not
 * inherited into a named environment, so the base block and `env.production`
 * are checked separately.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { indexNamesFor } from '@aeci/shared/algolia';

const RAW = readFileSync(join(__dirname, '..', 'wrangler.jsonc'), 'utf8');

type Vars = Record<string, string | undefined>;

type Migration = { tag: string; new_sqlite_classes?: string[]; deleted_classes?: string[] };

type D1Binding = { binding: string; database_name: string; database_id: string; remote?: boolean };

type ServiceBinding = { binding: string; service: string; remote?: boolean };

type Block = {
  vars?: Vars;
  preview_urls?: boolean;
  d1_databases?: D1Binding[];
  services?: ServiceBinding[];
  migrations_dir?: string;
};

/** Strip whole-line `//` comments and trailing commas. Sound only while no
 *  comment shares a line with code, which the first test asserts. */
function parseWrangler(): Block & {
  migrations?: Migration[];
  env: Record<string, Block>;
} {
  const stripped = RAW.split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(stripped) as ReturnType<typeof parseWrangler>;
}

const config = parseWrangler();

const BLOCKS: { label: string; vars: Vars; block: Block }[] = [
  { label: 'base (preview)', vars: config.vars ?? {}, block: config },
  {
    label: 'production',
    vars: config.env['production']?.vars ?? {},
    block: config.env['production'] ?? {},
  },
];

describe('wrangler.jsonc Access vars', () => {
  it('has no inline comments, so the parser above is sound', () => {
    const offenders = RAW.split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => {
        const idx = line.indexOf('//');
        if (idx <= 0) return false;
        if (line.slice(Math.max(0, idx - 1), idx + 2) === '://') return false;
        return line.slice(0, idx).trim().length > 0;
      });
    expect(offenders.map((o) => o.n)).toEqual([]);
  });

  it.each(BLOCKS)('$label sets a real ACCESS_AUD', ({ vars }) => {
    expect(vars['ACCESS_AUD']).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(BLOCKS)('$label sets a real ACCESS_TEAM_DOMAIN', ({ vars }) => {
    expect(vars['ACCESS_TEAM_DOMAIN']).toMatch(/^[a-z0-9-]+\.cloudflareaccess\.com$/);
  });
});

describe('wrangler.jsonc agent classes and model config', () => {
  it('declares exactly one agent class, the Claude agent', () => {
    // Guards: AECI-2485 retired the Workers AI agent. The spike was never
    // deployed, so its tag is removed outright. A `deleted_classes` tag for a
    // class Cloudflare never saw would fail the deploy.
    expect(config.migrations).toEqual([
      { tag: 'flue-class-FlueCatalogClaudeAgent', new_sqlite_classes: ['FlueCatalogClaudeAgent'] },
    ]);
  });

  it.each(BLOCKS)('$label starts the model at low effort', ({ vars }) => {
    expect(vars['MODEL_EFFORT']).toBe('low');
  });

  it.each(BLOCKS)('$label checks answers with Clef by default (AECI-2496)', ({ vars }) => {
    // Plan question 13a: measure both checkers. Clef is the default; the eval
    // suite asks for Sonnet per request.
    expect(vars['ACCURACY_CHECKER']).toBe('clef');
  });
});

describe('wrangler.jsonc version preview URLs (AECI-2506)', () => {
  it.each(BLOCKS)('$label turns version preview URLs off', ({ block }) => {
    // Guards: a preview hostname is `<version>-aeci-agent….workers.dev`, which
    // the `aeci-*` Access app does not cover. Omitting the key leaves whatever
    // the account has, so it must be written as `false` in both blocks.
    expect(block.preview_urls).toBe(false);
  });
});

describe('wrangler.jsonc data bindings (AECI-2486)', () => {
  it.each(BLOCKS)('$label reads the production app database', ({ block }) => {
    expect(block.d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'aeci-app-production',
        database_id: '1f4378db-dabb-4724-b5b8-d0a9ab6c6a3b',
        // `vite dev` reads the real database, not an empty local one.
        remote: true,
      },
    ]);
  });

  it.each(BLOCKS)('$label calls the production API Worker', ({ block }) => {
    expect(block.services).toEqual([
      { binding: 'API', service: 'aeci-api-production', remote: true },
    ]);
  });

  it.each(BLOCKS)('$label declares no migrations_dir', ({ block }) => {
    // Guards: this Worker must never run D1 migrations. apps/api owns the schema.
    expect(block.migrations_dir).toBeUndefined();
  });

  it('binds no retired preview resource anywhere', () => {
    // AECI-1268 retired `aeci-app-preview` and `aeci-api-preview`. Checked on
    // the parsed config, so a comment may still name them.
    expect(JSON.stringify(config)).not.toMatch(
      /aeci-app-preview|aeci-api-preview|40b2021f-9023-4f4a-affb-9d2c657bb7e3/,
    );
  });
});

describe('wrangler.jsonc PostHog vars (AECI-2492)', () => {
  it.each(BLOCKS)('$label sets the PostHog ingest host, not the management host', ({ vars }) => {
    expect(vars['POSTHOG_HOST']).toBe('https://us.i.posthog.com');
  });

  it.each(BLOCKS)('$label sets a publishable phc_ project key', ({ vars }) => {
    expect(vars['POSTHOG_PROJECT_KEY']).toMatch(/^phc_[A-Za-z0-9]+$/);
  });

  it.each(BLOCKS)(
    '$label reports to the dev PostHog project while Phase A is internal',
    ({ vars }) => {
      // Ruling on PR #1785: Phase A is an internal tool, so even the production
      // block reports to `aec-integrations-dev` (525793), not the production project.
      expect(vars['POSTHOG_PROJECT_KEY']).toBe('phc_pY8FDQ9FNAmFUJFFd85jNKAAUCMvndUsyGMMV8TR97MD');
    },
  );
});

describe('wrangler.jsonc Algolia name matching (AECI-2489)', () => {
  it.each(BLOCKS)('$label matches names against the production products index', ({ vars }) => {
    // Guards: both blocks read the production database (AECI-2486), so a
    // matched slug must come from the same tier's index.
    expect(vars['ALGOLIA_PRODUCTS_INDEX']).toBe(indexNamesFor('production').products);
  });

  it('puts no Algolia key in a committed var', () => {
    // Guards: the app id and the search key are secrets, as on apps/web, so
    // their values stay out of git. The management key never belongs here.
    for (const { vars } of BLOCKS) {
      expect(Object.keys(vars).filter((k) => /ALGOLIA_.*(KEY|APP_ID)/.test(k))).toEqual([]);
    }
  });
});
