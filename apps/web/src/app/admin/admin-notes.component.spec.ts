/**
 * AECI-576 / Phase 8.3 P1.2 — `AdminNotes` (extended by AECI-579 / P1.5).
 *
 * The contract worth protecting here is the one §1.1 / §9.4 of
 * `docs/ADMIN_PANEL_SPEC.md` set up together: the API's `code` + `params` are the
 * contract, its `message` is an untranslated operator fallback, and the UI renders
 * localized prose from the code. So the load-bearing assertion is that **every
 * code produces prose and no response's `message` ever reaches the DOM** — if a
 * new code were ever added without a UI string, the map would fail to compile,
 * but a regression that started echoing `message` would otherwise look fine.
 */
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { AdminNoteCodeSchema, type AdminNote, type AdminNoteCode } from '@aeci/shared';

import { AdminNotes } from './admin-notes';

/**
 * The params the API actually sends, per code. Codes that send none are absent.
 *
 * AECI-752 — this used to be a hand-written list of codes that CLAIMED to be
 * "every code in the shared enum" and was eleven short, so the test below passed
 * while never rendering several codes (two since retired by AECI-1460), the
 * audience pair or any of the four connector codes. Deriving the list from
 * `AdminNoteCodeSchema.options` makes that impossible: a code added to the enum
 * is rendered here whether or not anyone remembers to add it. `NOTE_PROSE` being
 * an exhaustive `Record` already forces a *string* to exist; this forces it to
 * actually be exercised.
 */
const PARAMS_BY_CODE: Partial<Record<AdminNoteCode, AdminNote['params']>> = {
  partial_day: { day: '2026-08-13' },
  bot_classification_incomplete: { rows: 42, window_from: '2026-08-12', window_to: '2026-08-13' },
  referrer_source_incomplete: { rows: 7 },
  catalog_series_is_additions_only: { metric: 'catalog.products_created' },
  catalog_series_starts_at: { earliest_day: '2026-05-01' },
  internal_filter_applied: { asns: '23700' },
  // AECI-827 — the trailing window is not final (ADR 0027).
  series_within_operator_lookback: { days: 10, requested: 30, lookback_days: 30 },
  // AECI-579 / P1.5 — catalog coverage.
  funnel_is_promoted_cohort_only: { promoted: 171 },
  trade_facet_sparse_by_design: { untagged: 171, universe: 171 },
  api_docs_flag_inconsistent: { rows: 3 },
  // AECI-581 / P2.1.
  series_partly_reconstructed: { reconstructed_days: 4, reconstructed_through: '2026-08-05' },
  // AECI-580 / P1.6 — system status.
  cron_liveness_unavailable: { unknown: 2, total: 14 },
  stored_result_unreadable: { job: 'algolia-drift' },
  // AECI-586 / P5.1 — audience.
  utm_attribution_incomplete: { missing: 12, total: 40 },
  // AECI-869 / AECI-877 — realistic params, so the sweep exercises the
  // interpolation rather than rendering "0 of 0".
  arrival_telemetry_unavailable: { arrivals_with_asn: 12, arrivals: 680 },
  series_spans_degraded_days: { degraded_days: 4, requested: 30 },
  // AECI-722 — the connector surface.
  stub_actions_never_fetched: { never_fetched: 90, total: 120 },
  // AECI-818 — the search console.
  crawler_label_unverified: { since: '2026-10-14T00:00:00.000Z' },
  crawl_window_clamped: { from: '2026-08-18T03:49:00.000Z' },
  // AECI-940 — the vendor Performance report.
  days_unclassified: { days: 2, days_with_views: 5 },
  search_console_not_connected: { engine: 'bing' },
  search_console_stale: { engine: 'google', last_pulled_at: '2026-11-28T06:00:00.000Z' },
  pair_attribution_starts_at: { since: '2026-10-09' },
  partial_failure: { section: 'crawls' },
  window_partly_measured: { measured_from: '2026-11-20', measured_days: 25, days: 30 },
  outbound_clicks_partial: { days_collected: 12, days: 30, since: '2026-12-03' },
  outbound_clicks_truncated: { days: 2 },
};

const ALL_CODES: ReadonlyArray<{ code: AdminNoteCode; params?: AdminNote['params'] }> =
  AdminNoteCodeSchema.options.map((code) => {
    const params = PARAMS_BY_CODE[code];
    return params ? { code, params } : { code };
  });

const OPERATOR_FALLBACK = 'UNTRANSLATED OPERATOR MESSAGE';

function makeNote(over: Partial<AdminNote> & { code: AdminNoteCode }): AdminNote {
  return {
    code: over.code,
    severity: over.severity ?? 'info',
    message: over.message ?? OPERATOR_FALLBACK,
    ...(over.params ? { params: over.params } : {}),
  };
}

function render(notes: readonly AdminNote[]): HTMLElement {
  TestBed.resetTestingModule();
  const fixture = TestBed.createComponent(AdminNotes);
  fixture.componentRef.setInput('notes', notes);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

describe('AdminNotes', () => {
  it('renders nothing at all when there are no notes', () => {
    const el = render([]);
    expect(el.querySelector('ul')).toBeNull();
    expect(el.textContent?.trim()).toBe('');
  });

  it('renders localized prose for every note code and never the wire `message`', () => {
    const el = render(
      ALL_CODES.map(({ code, params }) => makeNote({ code, ...(params ? { params } : {}) })),
    );

    const items = el.querySelectorAll('li');
    expect(items).toHaveLength(ALL_CODES.length);
    // AECI-835 gave this component a `?? n.message` fallback, so this assertion
    // now does double duty: it is the only thing proving the fallback is not
    // MASKING a hole in `NOTE_PROSE`. Retyping that map as `Partial` would delete
    // the compile error the component exists for, and every other test here would
    // stay green. Do not weaken this line.
    expect(el.textContent).not.toContain(OPERATOR_FALLBACK);
    for (const li of items) {
      // Each row is a severity chip plus real prose — never an empty cell.
      expect(li.textContent?.trim().length ?? 0).toBeGreaterThan(10);
    }
  });

  it('says which days the unclassified-days note counts against (AECI-941)', () => {
    const el = render([
      makeNote({ code: 'days_unclassified', params: PARAMS_BY_CODE.days_unclassified }),
    ]);
    expect(el.textContent).toContain('2 of the 5 days with counted views');
  });

  it('interpolates the telemetry-health counts rather than rendering zeros (AECI-877)', () => {
    const el = render(
      (['arrival_telemetry_unavailable', 'series_spans_degraded_days'] as const).map((code) =>
        makeNote({ code, severity: 'warn', params: PARAMS_BY_CODE[code] }),
      ),
    );
    expect(el.textContent).toContain('12 of 680 carried one');
    expect(el.textContent).toContain('4 of the 30 days');
    expect(el.textContent).not.toContain('0 of 0');
  });

  // AECI-752. The two internal-filter notes speak for `ANALYTICS_INTERNAL_ASNS`
  // and must not be readable as a claim about the screen. The old strings said
  // "every figure here is unfiltered" and "the unfiltered figure is always the
  // primary one", which sat directly above a headline the automation filter had
  // already reduced (AECI-745) and the operator-leak match had trimmed (AECI-683).
  //
  // Asserting the ABSENCE of the old phrasing is the point: any replacement that
  // generalises the same way trips this, whereas a positive assertion on the new
  // sentence would only pin today's wording.
  it('scopes the internal-filter notes to the ASN axis, never to every figure', () => {
    const el = render([
      makeNote({ code: 'internal_filter_unavailable' }),
      makeNote({ code: 'internal_filter_applied', params: { asns: '23700' } }),
    ]);
    const text = el.textContent ?? '';

    expect(text).not.toContain('every figure');
    expect(text).not.toContain('unfiltered');
    // And it must not explain WHY no exclusion ran. `internal_filter_unavailable`
    // also fires when the var IS set and the request simply did not ask, which
    // `/admin/catalog` reaches through `GET /api/admin/metrics/timeseries`.
    expect(text).not.toContain('not configured');
    // Each still names the thing it is actually about.
    expect(text).toContain('ASN');
    expect(text).toContain('company-network');
    // And the applied note still carries §13 D10 constraint 2, re-scoped: the
    // figure INCLUDING those networks stays primary. Dropping that claim would
    // be the opposite failure.
    expect(text).toContain('23700');
    expect(text).toContain('primary');
  });

  it('interpolates note params into the prose', () => {
    const el = render([
      makeNote({
        code: 'bot_classification_incomplete',
        severity: 'warn',
        params: { rows: 42, window_from: '2026-08-12', window_to: '2026-08-13' },
      }),
    ]);
    expect(el.textContent).toContain('42');
  });

  it('dates the Inspection Tool caveat only once the split date is recorded (AECI-2061)', () => {
    const undated = render([makeNote({ code: 'crawler_label_includes_inspection_tool' })]);
    expect(undated.textContent).toContain('got its own label');
    expect(undated.textContent).not.toContain('–');
    const dated = render([
      makeNote({
        code: 'crawler_label_includes_inspection_tool',
        params: { since: '2026-11-27T03:00:00.000Z' },
      }),
    ]);
    expect(dated.textContent).toContain('Rows before 2026-11-27T03:00:00.000Z');
  });

  it('substitutes a placeholder rather than "undefined" when a param is missing', () => {
    const el = render([makeNote({ code: 'partial_day' })]);
    expect(el.textContent).not.toContain('undefined');
  });

  it('distinguishes warn from info without relying on color alone', () => {
    const el = render([
      makeNote({ code: 'requires_recompute', severity: 'info' }),
      makeNote({ code: 'bot_classification_incomplete', severity: 'warn', params: { rows: 1 } }),
    ]);
    const chips = [...el.querySelectorAll('li span:first-child')].map((s) => s.textContent?.trim());
    expect(chips).toEqual(['Note', 'Caveat']);
  });

  // AECI-2101: a flex row stretches its items by default, so the chip grew to the
  // height of a wrapped note at 390px. The row aligns to the start and the chip
  // never shrinks, so it keeps its own height. jsdom has no layout, so this pins
  // the two classes that decide it.
  it('keeps the severity chip at its own height beside a wrapped note', () => {
    const el = render([makeNote({ code: 'requires_recompute', severity: 'info' })]);
    const row = el.querySelector('li')!;
    expect(row.classList).toContain('flex');
    expect(row.classList).toContain('items-start');
    expect(row.querySelector('aec-chip')!.classList).toContain('shrink-0');
  });

  it('keeps duplicate codes distinct instead of collapsing them', () => {
    const el = render([
      makeNote({ code: 'referrer_source_incomplete', params: { rows: 1 } }),
      makeNote({ code: 'referrer_source_incomplete', params: { rows: 2 } }),
    ]);
    expect(el.querySelectorAll('li')).toHaveLength(2);
  });

  // ── AECI-835 — the forward-compatible fallback ────────────────────────────
  // `NOTE_PROSE` is total over `AdminNoteCode`, so the ONLY way to reach the
  // fallback is a code the type system has never heard of: an API newer than this
  // build. That is a real state — the admin clients are `http.get<T>()`-typed and
  // never Zod-parse the response — and before AECI-835 it threw, taking the host
  // view with it. Untranslated beats swallowed, and swallowed beats nothing, but
  // a blank screen is worst of all.
  const FUTURE_CODE = 'a_code_from_a_newer_api' as unknown as AdminNoteCode;

  it('renders the wire message for a code this build predates, rather than throwing', () => {
    let el!: HTMLElement;
    expect(() => {
      el = render([makeNote({ code: FUTURE_CODE, message: 'A caveat from a newer API.' })]);
    }).not.toThrow();
    expect(el.querySelectorAll('li')).toHaveLength(1);
    expect(el.textContent).toContain('A caveat from a newer API.');
  });

  it('still carries the severity chip on a code it has no prose for', () => {
    // Severity is server-assigned and orthogonal to the prose map, so losing the
    // string must not also lose the "this one changes your reading" signal.
    const el = render([makeNote({ code: FUTURE_CODE, severity: 'warn', message: 'Newer.' })]);
    expect(el.querySelector('li span:first-child')?.textContent?.trim()).toBe('Caveat');
  });

  it('puts the fallback beside the exhaustive map, not instead of it', () => {
    const el = render([
      makeNote({ code: FUTURE_CODE, message: 'A caveat from a newer API.' }),
      makeNote({ code: 'algolia_credentials_absent' }),
    ]);
    expect(el.textContent).toContain('A caveat from a newer API.');
    expect(el.textContent).toContain('Algolia credentials are not configured');
  });

  it('names no screen-specific control when it tells the operator to recompute', () => {
    // AECI-835. TWO screens receive this code — `runExpensiveStatusItems` is called
    // from `admin-system.ts` and from `admin-overview.ts`, which merges its notes in
    // on every default load — and their controls are named differently:
    // `system-status.html` renders "Run data-quality checks", `overview.html` renders
    // "Recompute". Each pre-merge wording named the other screen's missing button.
    // Pins the ABSENCE of both, not today's sentence.
    const el = render([makeNote({ code: 'requires_recompute' })]);
    expect(el.textContent).not.toContain('Run data-quality checks');
    expect(el.textContent).not.toContain('Use Recompute');
    expect(el.textContent).not.toContain('below');
    expect(el.textContent).toContain('recompute control on this page');
  });

  // ── AECI-684: the two catalog notes branch on their params ────────────────
  describe('catalog provenance prose is metric-aware (AECI-684)', () => {
    it('keeps the plain audit-log wording for the three reconstructed series', () => {
      const el = render([
        makeNote({
          code: 'catalog_series_is_additions_only',
          params: { metric: 'catalog.integrations_created' },
        }),
      ]);
      expect(el.textContent).toContain('creation events from the audit log');
      expect(el.textContent).not.toContain('changes partway through');
    });

    it('names both sources when the series has a measured reconstructed segment', () => {
      const el = render([
        makeNote({
          code: 'catalog_series_is_additions_only',
          params: {
            metric: 'catalog.products_created',
            live_source: 'product.created',
            reconstructed_from: 'products.created_at',
          },
        }),
      ]);
      // The defect this replaces: telling a products reader the whole series
      // comes from the audit log.
      expect(el.textContent).toContain('products.created_at');
      expect(el.textContent).toContain('product.created');
      expect(el.textContent).toContain('changes partway through');
    });

    it('floors on the named source rather than on "the audit log"', () => {
      const el = render([
        makeNote({
          code: 'catalog_series_starts_at',
          params: { earliest_day: '2026-06-08', source: 'products.created_at' },
        }),
      ]);
      expect(el.textContent).toContain('products.created_at begins 2026-06-08');
      expect(el.textContent).not.toContain('The audit log begins');
    });

    it('says the leading zeros are unfilled when the stored floor is later', () => {
      const el = render([
        makeNote({
          code: 'catalog_series_starts_at',
          params: {
            earliest_day: '2026-06-08',
            stored_from: '2026-06-23',
            source: 'products.created_at',
          },
        }),
      ]);
      expect(el.textContent).toContain('2026-06-08');
      expect(el.textContent).toContain('2026-06-23');
      expect(el.textContent).toContain('never reconstructed');
    });
  });

  describe('accessibility (structural)', () => {
    it('is a named list, adds no headings, and introduces no nested landmark', () => {
      const el = render([makeNote({ code: 'requires_recompute' })]);
      const list = el.querySelector('ul[role="list"]');
      expect(list?.getAttribute('aria-label')).toBeTruthy();
      // Still true after AECI-835 pointed /admin/traffic, /admin/audience and
      // /admin/system at this component: their <section aria-labelledby> and <h3>
      // live in the CALLER's template, so the component still contributes no
      // heading and no landmark of its own.
      expect(el.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
      // An <aside> here nests a `complementary` landmark inside <main>, which
      // axe flags (landmark-complementary-is-top-level). The list carries the
      // accessible name instead.
      expect(el.querySelector('aside, section, nav')).toBeNull();
    });
  });
});
