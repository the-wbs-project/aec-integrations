import { DatePipe, DecimalPipe } from '@angular/common';
import { Component, afterNextRender, computed, inject, signal } from '@angular/core';
import { Router, RouterLink, type UrlTree } from '@angular/router';

import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';

import type {
  AdminCronRun,
  AdminDataQualityCheck,
  AdminNote,
  AdminSystemResponse,
  VersionResponse,
} from '@aeci/shared';

import { AdminNotes } from '../admin-notes';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { adminStatusTone } from '../console/status-tones';
import { AdminSystemApi } from './admin-system-api';
import { CONSOLE_TEXT_LINK_CLASS } from '../console/console-detail';

/** The sentinel both version endpoints return when `COMMIT_SHA` was never
 *  injected (`wrangler --var`). Comparing two sentinels is not a match, and
 *  comparing one against a real SHA is not a mismatch — it is unknown. */
const UNKNOWN_SHA = 'unknown';

/**
 * AECI-580 / Phase 8.3 P1.6 — the §5.6 System status screen, rendered in the
 * `AdminShell` layout's outlet at `/admin/system`. "Effectively the daily
 * procedure in `POST_LAUNCH_MONITORING.md` turned into one screen."
 *
 * Like `ReviewerBans`, the gate + nav SSR via the parent `adminSummaryResolver`;
 * this page paints its shell during SSR and fetches client-side in
 * `afterNextRender`.
 *
 * ─── Three things this screen must never do ──────────────────────────────────
 *
 * **1. Report a green state it cannot see.** Cron outcomes do not exist in D1
 * until `job_runs` lands (§7.2 / AECI-583), so a row whose `source` is `unknown`
 * renders as *Unknown* — never as a tick, never as a blank that reads as fine.
 * {@link cronState} is deliberately total: there is no fallthrough that could
 * produce "ok".
 *
 * **2. Render one version and call it "the version".** `/api/version` and
 * `/_version` exist as a pair so a stale SSR deploy is detectable (AECI-92). The
 * two are fetched in parallel and compared; a mismatch is a `role="alert"` band.
 * A `/_version` failure degrades to "unavailable" for that card only — the rest
 * of a diagnostic page must survive one broken probe.
 *
 * **3. Hardcode the API's prose.** Notes cross the wire as `code` + `params`;
 * `message` is an untranslated operator fallback for curl and logs (§6, §9.4).
 * The UI localizes from the code, and since AECI-835 it does so in ONE place for
 * the whole panel: `AdminNotes` (`../admin-notes.ts`), whose map is exhaustive
 * over `AdminNoteCode` and whose fallback still degrades an unrecognized code to
 * the server's `message` rather than letting it vanish. This screen used to carry
 * its own five-case `noteText` with its own `@@admin.system.note.*` ids, which is
 * how the same caveat came to read differently here than on /admin/overview.
 * Neither screen's `requires_recompute` wording survived the merge: this one
 * named the "Run data-quality checks" button below, `AdminNotes`' named a
 * "Recompute" control, and `runExpensiveStatusItems` feeds BOTH screens, so each
 * sentence was false on the other. The merged string names no control by label
 * and no direction.
 *
 * The data-quality checks are opt-in (§13 **D8** / §6): the default load
 * omits them because `logo_404` HTTP-probes logo URLs and `algolia_index_drift` costs three
 * Algolia queries, and a dashboard should not do that on every visit. The button
 * re-requests with `?recompute=1`, which remains a pure read — it writes nothing
 * and sends nothing.
 */
@Component({
  selector: 'aec-system-status',
  imports: [DatePipe, DecimalPipe, AecButton, Chip, AdminNotes, NewTabIcon, RouterLink],
  templateUrl: './system-status.html',
})
export class SystemStatus {
  private readonly api = inject(AdminSystemApi);
  private readonly router = inject(Router);
  protected readonly sampleLinkClass = CONSOLE_TEXT_LINK_CLASS;

  /**
   * AECI-1951: the admin page a data-quality sample is about (`sample_links`, by index),
   * as a router tree so a `?tab=billing` survives. `null` where the record has no admin
   * page, and for every line of a check or a stored run that carries no links.
   */
  protected sampleLink(check: { sample_links?: (string | null)[] }, index: number): UrlTree | null {
    const path = check.sample_links?.[index];
    return path && path.startsWith('/admin/') ? this.router.parseUrl(path) : null;
  }

  /** The console recipe (AECI-1813). This page is its first real use. */
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;

  protected readonly system = signal<AdminSystemResponse | null>(null);
  /** The SSR Worker's own build metadata. Null when its probe failed — rendered
   *  as "unavailable", which is a different claim from a SHA mismatch. */
  protected readonly ssrVersion = signal<VersionResponse | null>(null);

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  /** In flight for `?recompute=1` only, so the button's state never borrows the
   *  first-load spinner (and vice versa). */
  protected readonly recomputing = signal(false);
  protected readonly recomputeFailed = signal(false);
  /** Polite live region — the checks appear well after the click. */
  protected readonly liveMessage = signal('');

  /**
   * True only when BOTH SHAs are known and differ. An unknown SHA (the
   * `wrangler --var` injection missing) is reported as unknown, not as a
   * mismatch — a false alarm on a diagnostic screen costs more than it saves.
   */
  protected readonly versionMismatch = computed(() => {
    const api = this.system()?.version.sha;
    const ssr = this.ssrVersion()?.sha;
    if (!api || !ssr) return false;
    if (api === UNKNOWN_SHA || ssr === UNKNOWN_SHA) return false;
    return api !== ssr;
  });

  protected readonly dataQuality = computed(() => this.system()?.data_quality ?? null);
  protected readonly crons = computed<readonly AdminCronRun[]>(() => this.system()?.crons ?? []);
  protected readonly notes = computed<readonly AdminNote[]>(() => this.system()?.notes ?? []);
  /** The last 09:00 drift job's orphan sweep (§7.2). Null means no run has
   *  recorded one — never "clean". */
  protected readonly orphanSweep = computed(() => this.system()?.algolia.orphan_sweep ?? null);

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  private async load(recompute = false): Promise<void> {
    if (recompute) {
      this.recomputeFailed.set(false);
      this.recomputing.set(true);
    } else {
      this.loadFailed.set(false);
      this.loading.set(true);
    }

    // `allSettled`, not `all`: the SSR-version probe is one of two independent
    // reads, and losing it must cost only its own card.
    const [systemResult, ssrResult] = await Promise.allSettled([
      this.api.getSystem({ recompute }),
      this.api.getSsrVersion(),
    ]);

    if (systemResult.status === 'fulfilled') {
      this.system.set(systemResult.value);
      if (recompute) {
        const failing = systemResult.value.data_quality?.failing ?? 0;
        this.liveMessage.set(
          failing === 0
            ? $localize`:@@admin.system.announce.checksClean:Data-quality checks finished. All checks passing.`
            : $localize`:@@admin.system.announce.checksFailing:Data-quality checks finished. ${failing}:count: check(s) need attention.`,
        );
      }
    } else if (recompute) {
      this.recomputeFailed.set(true);
    } else {
      this.loadFailed.set(true);
    }

    this.ssrVersion.set(ssrResult.status === 'fulfilled' ? ssrResult.value : null);

    this.recomputing.set(false);
    this.loading.set(false);
  }

  protected retry(): void {
    void this.load();
  }

  /** Run the §23.1 checks + the drift count live (§13 D8 — a pure read). */
  protected runChecks(): void {
    if (this.recomputing()) return;
    this.liveMessage.set(
      $localize`:@@admin.system.announce.checksRunning:Running data-quality checks…`,
    );
    void this.load(true);
  }

  /**
   * A check's outcome, as one of four mutually exclusive states. `error` and
   * `skipped` are distinct from a finding: a check that threw tells you nothing,
   * and a check skipped for want of credentials is not a failure (§5.6).
   */
  protected checkState(check: AdminDataQualityCheck): 'error' | 'skipped' | 'findings' | 'passing' {
    if (check.error !== undefined) return 'error';
    if (check.skipped) return 'skipped';
    return check.count > 0 ? 'findings' : 'passing';
  }

  protected checkStateLabel(check: AdminDataQualityCheck): string {
    switch (this.checkState(check)) {
      case 'error':
        return $localize`:@@admin.system.dq.state.error:Errored`;
      case 'skipped':
        return $localize`:@@admin.system.dq.state.skipped:Skipped`;
      case 'findings':
        return $localize`:@@admin.system.dq.state.findings:Needs attention`;
      case 'passing':
        // The AC: a check that returns zero rows reads as PASSING, not as empty.
        return $localize`:@@admin.system.dq.state.passing:Passing`;
    }
  }

  /**
   * A cron row's liveness state, as one of four. `in_flight` is a `job_runs` row
   * with no `finished_at` — the run is mid-flight, or the isolate was reclaimed
   * and never completed it. The API guarantees such a row carries no outcome, so
   * this can never be reached with a green tick behind it.
   */
  protected cronState(run: AdminCronRun): 'unknown' | 'derived' | 'in_flight' | 'recorded' {
    if (run.source === 'unknown') return 'unknown';
    if (run.source === 'derived') return 'derived';
    return run.run_state === 'in_flight' ? 'in_flight' : 'recorded';
  }

  /** Exhaustive by design: adding a state to {@link cronState} must not compile
   *  until it has a label. */
  protected cronStateLabel(run: AdminCronRun): string {
    switch (this.cronState(run)) {
      case 'unknown':
        return $localize`:@@admin.system.cron.state.unknown:Unknown`;
      case 'derived':
        return $localize`:@@admin.system.cron.state.derived:Inferred`;
      case 'in_flight':
        return $localize`:@@admin.system.cron.state.inFlight:In flight`;
      case 'recorded':
        return $localize`:@@admin.system.cron.state.recorded:Recorded`;
    }
  }

  /**
   * The stored outcome, localized. Until AECI-583 `last_outcome` was null on every
   * row, so the template rendered the raw wire literal on a branch that could
   * never be reached; now that it can, the value needs translating like anything
   * else the operator reads.
   */
  protected cronOutcomeLabel(outcome: 'ok' | 'failed' | 'skipped'): string {
    switch (outcome) {
      case 'ok':
        return $localize`:@@admin.system.cron.outcome.ok:Succeeded`;
      case 'failed':
        return $localize`:@@admin.system.cron.outcome.failed:Failed`;
      case 'skipped':
        return $localize`:@@admin.system.cron.outcome.skipped:Skipped`;
    }
  }

  /** A check's chip tone, from the one status map (AECI-1813). */
  protected checkTone(check: AdminDataQualityCheck): ConsoleChipTone {
    switch (this.checkState(check)) {
      case 'error':
        return adminStatusTone('errored');
      case 'skipped':
        return adminStatusTone('skipped');
      case 'findings':
        return adminStatusTone('needsAttention');
      case 'passing':
        return adminStatusTone('passing');
    }
  }

  /** A cron outcome's chip tone. */
  protected cronOutcomeTone(outcome: 'ok' | 'failed' | 'skipped'): ConsoleChipTone {
    switch (outcome) {
      case 'ok':
        return adminStatusTone('succeeded');
      case 'failed':
        return adminStatusTone('failed');
      case 'skipped':
        return adminStatusTone('skipped');
    }
  }

  /** A cron row's chip tone when it has no stored outcome. */
  protected cronStateTone(run: AdminCronRun): ConsoleChipTone {
    switch (this.cronState(run)) {
      case 'unknown':
        return adminStatusTone('unknown');
      case 'derived':
        return adminStatusTone('inferred');
      case 'in_flight':
        return adminStatusTone('inFlight');
      case 'recorded':
        return adminStatusTone('recorded');
    }
  }

  /** Bytes → a short human string. Null renders as "Unknown" in the template —
   *  never approximated from the row counts. */
  protected formatBytes(bytes: number): string {
    const mb = bytes / 1_048_576;
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    if (mb >= 1) return `${mb.toFixed(2)} MB`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  /** Total rows across every table — the one figure the per-table list does not
   *  give at a glance. */
  protected readonly totalRows = computed(() =>
    (this.system()?.database.tables ?? []).reduce((sum, t) => sum + t.rows, 0),
  );

  /**
   * How much of the traffic the §7.6 ASN registry can actually speak to.
   *
   * Rendered next to the refresh date because the two answer different questions
   * and only one of them decays quietly: a registry refreshed this morning still
   * annotates nothing for every network that has arrived since it was built. A
   * null `coverage` means there are no ASNs to cover at all (an empty
   * `page_views`), which is "not applicable" rather than 0%.
   */
  protected readonly asnCoverageLabel = computed(() => {
    const registry = this.system()?.asn_registry;
    if (!registry) return '';
    const entries = registry.entries.toLocaleString();
    if (registry.coverage === null) {
      return $localize`:@@admin.system.db.asnRegistryNoTraffic:${entries}:ENTRIES: networks. No traffic to annotate yet.`;
    }
    const percent = Math.round(registry.coverage * 100).toString();
    return $localize`:@@admin.system.db.asnRegistryCoverage:${entries}:ENTRIES: networks, covering ${percent}:PERCENT:% of the networks seen in traffic.`;
  });

  /**
   * PostHog link-outs. The panel deliberately does not re-implement APM, web
   * vitals, or funnels (§2) — it links to them.
   *
   * These were six Datadog deep links until AECI-651 removed that plane. They
   * are deliberately SECTION links rather than per-dashboard deep links: the
   * eight boards are created BY NAME from `observability/posthog/insights.json`
   * via `apply.sh`, so their numeric ids are assigned at apply time and differ
   * between the prod and non-prod projects. A hardcoded board id would rot on
   * the next re-apply; the dashboards index always resolves.
   *
   * `PROJECT_ID` is the production project (`aec-integrations`, 354071) from
   * `observability/posthog/project-config.json` — non-secret, and the tier an
   * operator opening this panel actually wants. Keep in sync with
   * `docs/OBSERVABILITY.md`.
   */
  protected readonly externalLinks: readonly { label: string; url: string }[] = [
    {
      label: $localize`:@@admin.system.links.dashboards:PostHog: dashboards`,
      url: 'https://us.posthog.com/project/354071/dashboard',
    },
    {
      label: $localize`:@@admin.system.links.alerts:PostHog: alerts`,
      url: 'https://us.posthog.com/project/354071/insights',
    },
    {
      label: $localize`:@@admin.system.links.webVitals:PostHog: web vitals`,
      url: 'https://us.posthog.com/project/354071/web-vitals',
    },
    {
      label: $localize`:@@admin.system.links.errors:PostHog: error tracking`,
      url: 'https://us.posthog.com/project/354071/error_tracking',
    },
    {
      label: $localize`:@@admin.system.links.logs:PostHog: logs`,
      url: 'https://us.posthog.com/project/354071/logs',
    },
    {
      label: $localize`:@@admin.system.links.posthog:PostHog: product analytics`,
      url: 'https://us.posthog.com/project/354071',
    },
  ];
}
