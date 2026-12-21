/**
 * Shared seed for the Performance report's slice specs (AECI-940): the export, the
 * suggestions and the composition. Real migrations, real rows. The reader's own spec
 * (`lib/vendor-performance.spec.ts`) keeps its own helpers.
 */

import { pageViews, products, productVendors, vendors } from '../db/schema';
import type { TestDb } from './d1';

export const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Today for every slice spec. The default window is 2026-11-15 to 2026-12-14. */
export const NOW = new Date('2026-12-15T12:00:00.000Z');
/** A day inside the default window. */
export const IN = '2026-12-01';
/** A day inside the default window's previous period (2026-10-16 to 2026-11-14). */
export const PREV = '2026-11-01';

export const V = u(1); // the vendor under test
export const W = u(2); // another vendor
export const P1 = u(11); // Alpha, V
export const P2 = u(12); // Beta, V
export const P3 = u(13); // Gamma, W

export const pairPage = { path: '/products/:a/integrations/:b' };

/** Two vendors, three products, and the platform's first row on `firstDay`. */
export async function seedPerformanceWorld(t: TestDb, firstDay = '2026-01-01'): Promise<void> {
  await t.db.insert(vendors).values([
    { id: V, slug: 'vendor-v', companyName: 'Vendor V', ownedAt: '2026-11-20T08:00:00.000Z' },
    { id: W, slug: 'vendor-w', companyName: 'Vendor W' },
  ]);
  await t.db.insert(products).values([
    { id: P1, slug: 'alpha', name: 'Alpha', promotionStatus: 'promoted' },
    { id: P2, slug: 'beta', name: 'Beta', promotionStatus: 'promoted' },
    { id: P3, slug: 'gamma', name: 'Gamma', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P1, vendorId: V },
    { productId: P2, vendorId: V },
    { productId: P3, vendorId: W },
  ]);
  await t.db.insert(pageViews).values({ path: '/', createdAt: `${firstDay}T00:00:00.000Z` });
}

/** Writes human arrivals, each unique by second, and returns their ids. */
export function makeViewWriter(t: TestDb) {
  let seq = 0;
  async function view(
    day: string,
    extra: Partial<typeof pageViews.$inferInsert> = {},
  ): Promise<number> {
    seq += 1;
    const s = String(seq % 60).padStart(2, '0');
    const m = String(Math.floor(seq / 60) % 60).padStart(2, '0');
    const h = String(Math.floor(seq / 3600) % 24).padStart(2, '0');
    const [row] = await t.db
      .insert(pageViews)
      .values({
        path: '/products/:slug',
        createdAt: `${day}T${h}:${m}:${s}.000Z`,
        isBot: false,
        userAgentHash: 'ua',
        cfAsn: 7713,
        navigation: 'arrival',
        referrerSource: 'Google',
        cfCountry: 'US',
        ...extra,
      })
      .returning({ id: pageViews.id });
    return row!.id;
  }
  async function views(n: number, day: string, extra: Partial<typeof pageViews.$inferInsert> = {}) {
    const ids: number[] = [];
    for (let i = 0; i < n; i += 1) ids.push(await view(day, extra));
    return ids;
  }
  return { view, views };
}

/** One classification row for a page view, on its own day. */
export async function classify(
  t: TestDb,
  pageViewId: number,
  cls: string,
  version: string,
): Promise<void> {
  const day = (
    (await t.get(
      `SELECT substr(created_at, 1, 10) AS d FROM page_views WHERE id = ?`,
      pageViewId,
    )) as { d: string }
  ).d;
  const at = `${day}T23:00:00.000Z`;
  await t.run(
    `INSERT INTO page_view_classifications
         (page_view_id, class, reason_codes, classifier_version, evaluated_at,
          evidence_from, evidence_to, view_day, created_at)
       VALUES (?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
    pageViewId,
    cls,
    version,
    at,
    `${day}T00:00:00.000Z`,
    `${day}T00:00:00.000Z`,
    day,
    at,
  );
}

/** A minimal RFC 4180 reader: quoted cells, doubled quotes, CRLF rows. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
