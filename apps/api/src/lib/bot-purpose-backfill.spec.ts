/**
 * `scripts/ops/2026-12-page-view-bot-purpose-backfill/` (AECI-762) against the in-memory
 * D1 harness, migrated through 0159.
 *
 * The backfill gives old bot rows the purpose ingest gives new ones. It has to agree
 * with `botPurposeOf`, or an old row and a new row with the same label would read
 * differently. It also has to leave every label in `LEGACY_MERGED_LABELS` NULL, because
 * those rows mixed purposes. Plus the properties only a backfill needs: it touches no
 * other column, a re-run changes nothing, and the projection names what it would write.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { botPurposeEntries, botPurposeOf, LEGACY_MERGED_LABELS } from './bot-classification';

const DIR = join(process.cwd(), '../../scripts/ops/2026-12-page-view-bot-purpose-backfill');
const strip = (sql: string) =>
  sql
    .split('\n')
    .filter((l) => !l.startsWith('--'))
    .join('\n');
const BACKFILL_SQL = strip(readFileSync(join(DIR, 'backfill.sql'), 'utf8'));
const PROJECTION_SQL = strip(readFileSync(join(DIR, 'projection.sql'), 'utf8'));
const REMAINING_SQL = strip(readFileSync(join(DIR, 'remaining.sql'), 'utf8'));

/** The candidate predicate: from `FROM page_views` to the line before ORDER BY / `)`. */
function candidateWhere(sql: string): string {
  const m = sql.match(/FROM page_views\s+(WHERE[\s\S]*?Googlebot'\))/);
  return m?.[1] ?? '';
}
const AT = '2026-11-01T00:00:00.000Z';

/** The labels of a `NOT IN (...)` list in a file. */
function notInList(sql: string): string[] {
  // A label can hold a parenthesis, so match quoted items, not "anything up to `)`".
  const list = sql.match(/bot_name NOT IN \(((?:'[^']*'(?:,\s*)?)+)\)/)?.[1] ?? '';
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

/** Run the chunked statement the way run.sh does: until a run changes nothing. */
async function runBackfill(): Promise<number> {
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const changed = (await t.run(BACKFILL_SQL)).changes;
    if (changed === 0) return total;
    total += changed;
  }
  throw new Error('backfill did not converge');
}

async function seed(rows: Partial<typeof pageViews.$inferInsert>[]) {
  await t.db
    .insert(pageViews)
    .values(rows.map((r) => ({ path: '/products/:slug', createdAt: AT, ...r })));
}

describe('2026-12-page-view-bot-purpose-backfill', () => {
  it('maps every label the way ingest does, less the mixed ones', () => {
    const arms = [...BACKFILL_SQL.matchAll(/WHEN '([^']+)' THEN '([^']+)'/g)].map(
      ([, label, purpose]) => [label!, purpose!] as const,
    );
    const expected = botPurposeEntries().filter(([label]) => !LEGACY_MERGED_LABELS.has(label));
    expect(new Map(arms)).toEqual(new Map(expected));
    expect(arms).toHaveLength(expected.length);
    expect(BACKFILL_SQL).toContain("ELSE 'other'");
    // `botPurposeOf` gives an unlisted label `other` too.
    expect(botPurposeOf('Datacenter (Example)')).toBe('other');
  });

  it('excludes exactly the mixed labels, in both files', () => {
    expect(new Set(notInList(BACKFILL_SQL))).toEqual(LEGACY_MERGED_LABELS);
    expect(notInList(PROJECTION_SQL)).toEqual(notInList(BACKFILL_SQL));
  });

  // AECI-2624: the four database tests are skipped on the Postgres flip draft. The script's
  // SQL is D1 SQL (`is_bot = 1`, `COLLATE NOCASE`) and run.sh calls `wrangler d1`.
  // AECI-2636 decides whether the D1 ops scripts are ported or marked historical.
  // The two text tests above still guard the label map.
  it.skip('stops run.sh on the same predicate the write uses', async () => {
    expect(candidateWhere(BACKFILL_SQL)).not.toBe('');
    expect(candidateWhere(REMAINING_SQL)).toBe(candidateWhere(BACKFILL_SQL));
    const more = async () => ((await t.get(REMAINING_SQL)) as { more: number }).more;
    await seed([
      { isBot: true, botName: 'Applebot' },
      { isBot: true, botName: 'OpenAI' },
    ]);
    expect(await more()).toBe(1);
    await runBackfill();
    expect(await more()).toBe(0);
  });

  it.skip('gives each old bot row the purpose ingest would, and leaves the rest alone', async () => {
    await seed([
      { isBot: true, botName: 'GPTBot (OpenAI)' },
      { isBot: true, botName: 'Claude-User (Anthropic)' },
      { isBot: true, botName: 'Bingbot' },
      { isBot: true, botName: 'Datacenter (AWS)', cfAsn: 16509 },
      { isBot: true, botName: 'LinkedIn (link preview)', cfAsn: 40793 },
      { isBot: true, botName: 'Other bot' },
      // Mixed labels: no knowable purpose.
      ...[...LEGACY_MERGED_LABELS].map((botName) => ({ isBot: true, botName })),
      // Not bots, or no label.
      { isBot: false, botName: null },
      { isBot: null, botName: null },
      { isBot: true, botName: null },
      // Written by ingest already. The backfill never overwrites.
      { isBot: true, botName: 'Bingbot', botPurpose: 'other' },
    ]);

    expect(await runBackfill()).toBe(6);

    const rows = await t.db.select().from(pageViews);
    for (const r of rows) {
      if (r.botPurpose === 'other' && r.botName === 'Bingbot') continue;
      if (r.isBot === true && r.botName !== null && !LEGACY_MERGED_LABELS.has(r.botName)) {
        expect(r.botPurpose, r.botName).toBe(botPurposeOf(r.botName));
      } else {
        expect(r.botPurpose, String(r.botName)).toBeNull();
      }
    }
    expect(rows.find((r) => r.botName === 'Bingbot' && r.botPurpose === 'other')).toBeDefined();
    // Nothing else moved: is_bot and bot_name are as seeded.
    expect(rows.filter((r) => r.isBot === true)).toHaveLength(14);
    expect(rows.filter((r) => r.botName === null)).toHaveLength(3);
    expect(await runBackfill()).toBe(0);
  });

  it.skip('writes in chunks of 20,000 and converges', async () => {
    expect(BACKFILL_SQL).toContain('LIMIT 20000');
    await seed(Array.from({ length: 30 }, () => ({ isBot: true, botName: 'Applebot' })));
    expect(await runBackfill()).toBe(30);
  });

  it.skip('projects what it would write, by label', async () => {
    await seed([
      { isBot: true, botName: 'Applebot' },
      { isBot: true, botName: 'Applebot' },
      { isBot: true, botName: 'OpenAI' },
      { isBot: false, botName: null },
    ]);
    const before = (await t.all(PROJECTION_SQL)) as {
      bot_name: string;
      outcome: string;
      rows: number;
    }[];
    expect(before.map((r) => [r.bot_name, r.outcome, r.rows])).toEqual([
      ['Applebot', 'backfilled', 2],
      ['OpenAI', 'left NULL', 1],
    ]);

    await runBackfill();
    const after = (await t.all(PROJECTION_SQL)) as { outcome: string }[];
    expect(after.map((r) => r.outcome)).toEqual(['left NULL']);
  });
});
