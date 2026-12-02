/**
 * `ops:rename-slug` core (AECI-1960). The statements run against a real SQLite built
 * from every migration (`test/d1.ts`), in one transaction, the way the CLI's single
 * `wrangler d1 execute` runs them as one D1 batch.
 */
import { describe, expect, it } from 'vitest';

import { makeTestDb } from '../test/d1';

import {
  buildPreflightSql,
  buildQueuedUrlSql,
  buildRenameStatements,
  buildVerifySql,
  isOldSlugUrl,
  isPreconditionAbort,
  newSlugProblem,
  parsePreflight,
  parseRenameArgs,
  refusal,
  renameCacheTags,
  renameFollowUps,
  verifyProblems,
  type PreflightRow,
  type RenameEntity,
  type RenameFollowUpOptions,
  type VerifyRow,
} from './rename-slug';

const TS = "'2026-09-01T00:00:00.000Z'";
const AUDIT_ID = '00000000-0000-4000-8000-000000000001';

type TestDb = Awaited<ReturnType<typeof makeTestDb>>;

async function seeded(): Promise<TestDb> {
  const t = await makeTestDb();
  t.raw.exec(
    `INSERT INTO vendors (id, slug, company_name, created_at, updated_at) VALUES ('v1', 'coda', 'Coda', ${TS}, ${TS}), ('v2', 'other', 'Other', ${TS}, ${TS});`,
  );
  t.raw.exec(
    `INSERT INTO products (id, slug, name, created_at, updated_at) VALUES ('p1', 'coda', 'Coda', ${TS}, ${TS}), ('p2', 'taken', 'Taken', ${TS}, ${TS});`,
  );
  t.raw.exec(
    `INSERT INTO product_vendors (product_id, vendor_id, is_primary, created_at) VALUES ('p1', 'v1', 1, ${TS});`,
  );
  return t;
}

function preflight(t: TestDb, entity: RenameEntity, id: string, newSlug: string) {
  return parsePreflight(
    t.raw.prepare(buildPreflightSql(entity, id, newSlug)).all() as PreflightRow[],
  );
}

/** Run the batch the CLI would, in one transaction. */
function apply(t: TestDb, entity: RenameEntity, id: string, newSlug: string, auditId = AUDIT_ID) {
  const p = preflight(t, entity, id, newSlug);
  if (!p) throw new Error('no row');
  const statements = buildRenameStatements({
    entity,
    preflight: p,
    newSlug,
    auditId,
    now: '2026-12-02T00:00:00.000Z',
    operator: 'ops@example.com',
    issue: 'AECI-1960',
    reason: "O'Brien rebrand",
  });
  t.raw.transaction(() => t.raw.exec(statements.join('\n')))();
  return { p, statements };
}

/** The redirects these tests touch. Migrations 0039 and 0112 seed others. */
function redirects(t: TestDb) {
  const mine = `('coda', 'superhuman', 'old-coda')`;
  return t.raw
    .prepare(
      `SELECT entity, from_slug, to_slug, reason FROM slug_redirects WHERE from_slug IN ${mine} OR to_slug IN ${mine} ORDER BY entity, from_slug`,
    )
    .all() as { entity: string; from_slug: string; to_slug: string; reason: string }[];
}

describe('parseRenameArgs', () => {
  const base = ['--vendor', 'v1', '--to', 'superhuman', '--env', 'staging'];

  it('defaults to a dry run', () => {
    expect(parseRenameArgs(base)).toMatchObject({
      kind: 'run',
      entity: 'vendor',
      id: 'v1',
      newSlug: 'superhuman',
      env: 'staging',
      apply: false,
    });
  });

  it('accepts demo, the = form, and the pnpm separator', () => {
    expect(
      parseRenameArgs(['--', '--product=p1', '--to=x', '--env=demo', '--apply']),
    ).toMatchObject({
      kind: 'run',
      entity: 'product',
      env: 'demo',
      apply: true,
    });
  });

  it('refuses a production write without --allow-production, and allows the dry run', () => {
    const prod = ['--product', 'p1', '--to', 'x', '--env', 'production'];
    expect(parseRenameArgs(prod)).toMatchObject({ kind: 'run', apply: false });
    expect(parseRenameArgs([...prod, '--apply'])).toMatchObject({ kind: 'error' });
    expect(parseRenameArgs([...prod, '--apply', '--allow-production'])).toMatchObject({
      kind: 'run',
      apply: true,
    });
  });

  it('takes --local in place of --env, never both', () => {
    expect(parseRenameArgs(['--vendor', 'v1', '--to', 'x', '--local'])).toMatchObject({
      kind: 'run',
      env: undefined,
    });
    expect(parseRenameArgs([...base, '--local'])).toMatchObject({ kind: 'error' });
  });

  it.each([
    [['--to', 'x', '--env', 'staging'], 'exactly one'],
    [['--vendor', 'v1', '--product', 'p1', '--to', 'x', '--env', 'staging'], 'exactly one'],
    [['--vendor', 'v1', '--env', 'staging'], '--to'],
    [['--vendor', 'v1', '--to', 'x', '--env', 'preview'], '--env'],
    [['--vendor', 'v1', '--to', 'x'], '--env'],
    [[...base, '--aply'], 'Unknown argument'],
    [[...base, '--reason', 'a; b'], 'semicolon'],
    [['--vendor', 'v1', '--to', 'Super Human', '--env', 'staging'], 'canonical'],
    [['--vendor', 'v1', '--to', 'admin', '--env', 'staging'], 'reserved'],
  ])('refuses %j', (argv, message) => {
    const r = parseRenameArgs(argv);
    expect(r.kind).toBe('error');
    expect(r.kind === 'error' && r.message).toContain(message);
  });
});

describe('newSlugProblem', () => {
  it('accepts a canonical slug', () => {
    expect(newSlugProblem('superhuman-docs')).toBeNull();
  });
  it('names the canonical form of a non-canonical slug', () => {
    expect(newSlugProblem('Superhuman_Docs')).toContain('"superhuman-docs"');
  });
});

describe('preflight', () => {
  it('reads the row, a held slug, and a product vendors with owned_at', async () => {
    const t = await seeded();
    t.raw.exec(`UPDATE vendors SET owned_at = ${TS} WHERE id = 'v1'`);
    const p = preflight(t, 'product', 'p1', 'taken')!;
    expect(p.row).toEqual({ id: 'p1', slug: 'coda', name: 'Coda', ownedAt: null });
    expect(p.taken).toEqual({ id: 'p2', name: 'Taken' });
    expect(p.vendors).toEqual([
      { id: 'v1', slug: 'coda', name: 'Coda', ownedAt: '2026-09-01T00:00:00.000Z' },
    ]);
    expect(refusal(p, 'taken')).toContain('already held by Taken');
    expect(refusal(p, 'coda')).toContain('already has the slug');
    t.dispose();
  });

  it('returns null for an unknown id', async () => {
    const t = await seeded();
    expect(preflight(t, 'vendor', 'nope', 'x')).toBeNull();
    t.dispose();
  });
});

describe('buildRenameStatements against the migrated schema', () => {
  it('renames a vendor, leaves the redirect and one audit row, and moves updated_at', async () => {
    const t = await seeded();
    apply(t, 'vendor', 'v1', 'superhuman');

    const v = t.raw.prepare(`SELECT slug, updated_at FROM vendors WHERE id = 'v1'`).get() as {
      slug: string;
      updated_at: string;
    };
    expect(v.slug).toBe('superhuman');
    expect(v.updated_at > '2026-09-01T00:00:00.000Z').toBe(true);

    expect(redirects(t)).toEqual([
      {
        entity: 'vendor',
        from_slug: 'coda',
        to_slug: 'superhuman',
        reason: "AECI-1960: O'Brien rebrand (ops:rename-slug).",
      },
    ]);
    const audit = t.raw.prepare(`SELECT * FROM audit_log WHERE id = '${AUDIT_ID}'`).get() as Record<
      string,
      string | null
    >;
    expect(audit).toMatchObject({
      actor_type: 'system',
      action: 'vendor.updated',
      entity_type: 'vendor',
      entity_id: 'v1',
      vendor_id: 'v1',
      product_id: null,
      before_state: '{"slug":"coda"}',
      after_state: '{"slug":"superhuman"}',
    });
    expect(JSON.parse(audit.metadata!)).toMatchObject({
      source: 'ops',
      script: 'ops:rename-slug',
      operator: 'ops@example.com',
      issue: 'AECI-1960',
      redirect: { from: 'coda', to: 'superhuman' },
    });

    const verify = t.raw
      .prepare(buildVerifySql('vendor', 'v1', 'coda', AUDIT_ID))
      .all() as VerifyRow[];
    expect(verifyProblems(verify, 'superhuman')).toEqual([]);
    t.dispose();
  });

  it('renames a product and names its one vendor on the audit row', async () => {
    const t = await seeded();
    apply(t, 'product', 'p1', 'superhuman-docs');
    expect(t.raw.prepare(`SELECT slug FROM products WHERE id = 'p1'`).get()).toEqual({
      slug: 'superhuman-docs',
    });
    expect(t.raw.prepare(`SELECT vendor_id, product_id, action FROM audit_log`).get()).toEqual({
      vendor_id: 'v1',
      product_id: 'p1',
      action: 'product.updated',
    });
    t.dispose();
  });

  it('never stamps updated_at at or behind the stored products watermark', async () => {
    const t = await seeded();
    t.raw.exec(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES ('algolia_sync_watermark', '{"products":"2999-01-01T00:00:00.000Z","vendors":"2999-01-01T00:00:00.000Z","integrations":"2999-01-01T00:00:00.000Z"}', ${TS})`,
    );
    apply(t, 'product', 'p1', 'superhuman-docs');
    expect(t.raw.prepare(`SELECT updated_at FROM products WHERE id = 'p1'`).get()).toEqual({
      updated_at: '2999-01-01T00:00:00.001Z',
    });
    t.dispose();
  });

  it('aborts the whole batch when the slug moved since the dry run', async () => {
    const t = await seeded();
    const p = preflight(t, 'vendor', 'v1', 'superhuman')!;
    t.raw.exec(`UPDATE vendors SET slug = 'moved' WHERE id = 'v1'`);
    const statements = buildRenameStatements({
      entity: 'vendor',
      preflight: p,
      newSlug: 'superhuman',
      auditId: AUDIT_ID,
      now: '2026-12-02T00:00:00.000Z',
      operator: undefined,
      issue: undefined,
      reason: undefined,
    });
    let message = '';
    try {
      t.raw.transaction(() => t.raw.exec(statements.join('\n')))();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(isPreconditionAbort(message)).toBe(true);
    expect(redirects(t)).toEqual([]);
    expect(t.raw.prepare('SELECT count(*) AS n FROM audit_log').get()).toEqual({ n: 0 });
    t.dispose();
  });

  it('aborts when another row took the new slug since the dry run', async () => {
    const t = await seeded();
    const p = preflight(t, 'product', 'p1', 'fresh')!;
    t.raw.exec(`UPDATE products SET slug = 'fresh' WHERE id = 'p2'`);
    const statements = buildRenameStatements({
      entity: 'product',
      preflight: p,
      newSlug: 'fresh',
      auditId: AUDIT_ID,
      now: '2026-12-02T00:00:00.000Z',
      operator: undefined,
      issue: undefined,
      reason: undefined,
    });
    expect(() => t.raw.transaction(() => t.raw.exec(statements.join('\n')))()).toThrow(
      /malformed JSON/i,
    );
    expect(t.raw.prepare(`SELECT slug FROM products WHERE id = 'p1'`).get()).toEqual({
      slug: 'coda',
    });
    t.dispose();
  });

  it('a rename back removes the redirect from the live slug, so no cycle is left', async () => {
    const t = await seeded();
    apply(t, 'vendor', 'v1', 'superhuman');
    const back = apply(t, 'vendor', 'v1', 'coda', '00000000-0000-4000-8000-000000000002');
    expect(back.p.redirectFromNew).toBe('superhuman');
    expect(redirects(t).map((r) => [r.from_slug, r.to_slug])).toEqual([['superhuman', 'coda']]);
    const meta = t.raw
      .prepare(`SELECT metadata FROM audit_log WHERE id = '00000000-0000-4000-8000-000000000002'`)
      .get() as { metadata: string };
    expect(JSON.parse(meta.metadata).removed_redirect).toEqual({ from: 'coda', to: 'superhuman' });
    t.dispose();
  });

  it('keeps an earlier redirect into the old slug, which the resolver follows as a chain', async () => {
    const t = await seeded();
    t.raw.exec(
      `INSERT INTO slug_redirects (entity, from_slug, to_slug, reason, created_at) VALUES ('vendor', 'old-coda', 'coda', 'x', ${TS})`,
    );
    apply(t, 'vendor', 'v1', 'superhuman');
    expect(redirects(t).map((r) => [r.from_slug, r.to_slug])).toEqual([
      ['coda', 'superhuman'],
      ['old-coda', 'coda'],
    ]);
    t.dispose();
  });
});

describe('verifyProblems', () => {
  it('names each missing part', () => {
    expect(verifyProblems([{ kind: 'row', a: 'coda', b: null }], 'superhuman')).toEqual([
      'slug reads "coda", not "superhuman"',
      'no redirect row from the old slug to the new one',
      'no audit_log row',
    ]);
  });
});

describe('cache tags and URLs', () => {
  it('purges the old and new entity tags and route:404', () => {
    expect(renameCacheTags('product', 'coda', 'superhuman-docs')).toEqual([
      'product:coda',
      'product:superhuman-docs',
      'route:404',
    ]);
  });

  it.each([
    ['vendor', 'https://www.aecintegrations.com/vendors/coda', true],
    ['vendor', 'https://www.aecintegrations.com/vendors/coda-2', false],
    ['vendor', 'https://www.aecintegrations.com/products/coda', false],
    ['product', 'https://www.aecintegrations.com/products/coda', true],
    ['product', 'https://www.aecintegrations.com/products/coda/', true],
    ['product', 'https://www.aecintegrations.com/products/coda/integrations/claude', true],
    ['product', 'https://www.aecintegrations.com/products/claude/integrations/coda', true],
    ['product', 'https://www.aecintegrations.com/products/codas/integrations/claude', false],
    ['product', 'not a url', false],
  ] as const)('%s %s → %s', (entity, url, expected) => {
    expect(isOldSlugUrl(entity, 'coda', url)).toBe(expected);
  });

  it('reads the Search Console queue rows that name the old slug', async () => {
    const t = await seeded();
    const urls = [
      'https://www.aecintegrations.com/products/coda',
      'https://www.aecintegrations.com/products/claude/integrations/coda',
      'https://www.aecintegrations.com/products/coda-pro',
      'https://www.aecintegrations.com/products/procore',
    ];
    for (const u of urls) {
      t.raw.exec(
        `INSERT INTO gsc_recrawl_queue (url, priority, reason, source, queued_at) VALUES ('${u}', 1, 'r', 's', ${TS})`,
      );
    }
    const rows = t.raw.prepare(buildQueuedUrlSql('product', 'coda')).all() as { url: string }[];
    const kept = rows.map((r) => r.url).filter((u) => isOldSlugUrl('product', 'coda', u));
    expect(kept.sort()).toEqual(urls.slice(0, 2).sort());
    t.dispose();
  });
});

describe('renameFollowUps', () => {
  const base: RenameFollowUpOptions = {
    entity: 'product',
    env: 'production',
    oldSlug: 'coda',
    newSlug: 'superhuman-docs',
    tags: ['product:coda', 'product:superhuman-docs', 'route:404'],
    purged: true,
    cacheSkipped: false,
    sitemapMarked: true,
    sitemapCommand: 'pnpm exec wrangler kv key put sitemap:dirty …',
    owned: false,
    queuedOldUrls: [],
  };

  it('lists promote, the dependent watermark reset and the URL check on production, in that order', () => {
    const steps = renameFollowUps(base);
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain('Promote the product from the review app');
    expect(steps[1]).toContain(
      'db:algolia-reset-watermark -- --env production --entity integrations',
    );
    expect(steps[1]).toContain('--apply --allow-production');
    expect(steps[2]).toContain(
      'https://www.aecintegrations.com/products/coda/integrations/<other-slug>',
    );
  });

  it('puts the sitemap and purge first when the command could not do them', () => {
    const steps = renameFollowUps({ ...base, purged: false, sitemapMarked: false });
    expect(steps[0]).toContain('Mark the sitemap dirty');
    expect(steps[1]).toContain('POST https://www.aecintegrations.com/admin/purge');
    expect(steps[1]).toContain('"product:coda"');
  });

  it('says promote skips an owned vendor, and resets products for a vendor rename', () => {
    const steps = renameFollowUps({ ...base, entity: 'vendor', owned: true });
    expect(steps[0]).toContain('owned_at set');
    expect(steps[1]).toContain('--entity products');
  });

  it('reports queued old-slug URLs and does not delete them', () => {
    const steps = renameFollowUps({
      ...base,
      queuedOldUrls: ['https://www.aecintegrations.com/products/coda'],
    });
    const queue = steps.find((s) => s.includes('Search Console'))!;
    expect(queue).toContain('Delete them only on a ruling');
    expect(queue).toContain('https://www.aecintegrations.com/products/coda');
  });

  it('has no promote or URL step off production and locally', () => {
    const staging = renameFollowUps({ ...base, env: 'staging' });
    expect(staging.join('\n')).not.toContain('Promote');
    expect(staging.at(-1)).toContain('https://staging.aecintegrations.com/products/coda');
    const local = renameFollowUps({ ...base, env: undefined, purged: false });
    expect(local).toHaveLength(1);
    expect(local[0]).toContain('-- --local --entity integrations');
  });
});
