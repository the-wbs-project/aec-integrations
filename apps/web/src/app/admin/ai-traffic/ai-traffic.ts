import { Component, afterNextRender, computed, inject, linkedSignal, signal } from '@angular/core';
import { Title } from '@angular/platform-browser';

import type { AdminAiCrawlerPurpose, AdminAiTrafficResponse } from '@aeci/shared';

import type { ChartCategory, ChartSeries, ChartSlot } from '../charts/chart-types';
import { dayLabel } from '../charts/day-label';
import { formatInstant, formatThousands } from '../charts/format';
import { HorizontalBarChart } from '../charts/horizontal-bar-chart';
import { StackedSeriesChart } from '../charts/stacked-series-chart';
import { StatTile } from '../charts/stat-tile';
import { AdminNotes } from '../admin-notes';
import { AecButton } from '../../shared/button/button';
import { AecIcon } from '../../shared/icon/icon';
import { AecSelect } from '../../shared/aec-select/aec-select';
import { CONSOLE_FILTER } from '../console/console-filter';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { AdminAiTrafficApi } from './admin-ai-traffic-api';

/** The Traffic screen's window presets. */
const RANGE_OPTIONS = [7, 30, 90] as const;
type RangeDays = (typeof RANGE_OPTIONS)[number];

/** Each purpose in stack order. Slots 3 to 5 are skipped: they need visible value labels
 *  (`DESIGN.md`, "The relief rule"). */
const PURPOSES: readonly { key: AdminAiCrawlerPurpose; label: string; slot: ChartSlot }[] = [
  {
    key: 'training',
    label: $localize`:@@admin.aiTraffic.purpose.training:AI training`,
    slot: 2,
  },
  {
    key: 'index',
    label: $localize`:@@admin.aiTraffic.purpose.index:AI search indexing`,
    slot: 7,
  },
  {
    key: 'assistant_fetch',
    label: $localize`:@@admin.aiTraffic.purpose.fetch:Assistant fetch`,
    slot: 6,
  },
  {
    key: 'mixed',
    label: $localize`:@@admin.aiTraffic.purpose.mixed:Mixed (old label)`,
    slot: 'other',
  },
];

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * `/admin/ai-traffic` (AECI-2544, `docs/ADMIN_PANEL_SPEC.md` §5.3a): AI crawler requests by
 * purpose and by crawler, and visits by people whom an AI assistant sent.
 *
 * Follows `/admin/traffic`: the gate and nav SSR through the parent route, the shell paints
 * first, and one read runs in `afterNextRender`. It writes nothing.
 */
@Component({
  selector: 'aec-admin-ai-traffic',
  imports: [
    AdminNotes,
    AecButton,
    AecIcon,
    AecSelect,
    HorizontalBarChart,
    StackedSeriesChart,
    StatTile,
  ],
  templateUrl: './ai-traffic.html',
  host: { class: 'aec-charts block' },
})
export class AdminAiTraffic {
  private readonly api = inject(AdminAiTrafficApi);
  private readonly title = inject(Title);

  protected readonly f = CONSOLE_FILTER;
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly noteClass = 'max-w-measure text-t-13 text-(--text-secondary)';
  protected readonly rangeOptions = RANGE_OPTIONS;

  protected readonly rangeDays = signal<RangeDays>(30);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly data = signal<AdminAiTrafficResponse | null>(null);

  /** Bumped on every load, so an older load never overwrites a newer one. */
  private loadSeq = 0;

  constructor() {
    this.title.setTitle(
      $localize`:@@admin.aiTraffic.metaTitle:AI traffic · Admin · AEC Integrations`,
    );
    afterNextRender(() => void this.load());
  }

  protected async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loadFailed.set(false);
    this.loading.set(true);
    // Browser-only: the clock is never read during SSR.
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.parse(to) - (this.rangeDays() - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    try {
      const data = await this.api.read({ from, to });
      if (seq === this.loadSeq) this.data.set(data);
    } catch {
      if (seq === this.loadSeq) this.loadFailed.set(true);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  protected setRange(days: RangeDays): void {
    if (this.rangeDays() === days) return;
    this.rangeDays.set(days);
    void this.load();
  }

  protected readonly dayLabels = computed(() => (this.data()?.days ?? []).map(dayLabel));

  protected readonly windowLabel = computed(() => {
    const w = this.data()?.window;
    return w ? `${formatInstant(w.from, 'UTC')} → ${formatInstant(w.to, 'UTC')}` : '';
  });

  // ── Crawlers ───────────────────────────────────────────────────────────────

  /** One series per purpose that has a request in the window. */
  protected readonly purposeSeries = computed<ChartSeries[]>(() => {
    const d = this.data();
    if (!d) return [];
    return PURPOSES.map((p) => {
      const rows = d.crawlers.filter((c) => c.purpose === p.key);
      return { ...p, values: d.days.map((_, i) => sum(rows.map((c) => c.daily[i] ?? 0))) };
    }).filter((s) => sum(s.values) > 0);
  });

  protected readonly crawlDaily = computed(() =>
    (this.data()?.days ?? []).map((_, i) =>
      sum((this.data()?.crawlers ?? []).map((c) => c.daily[i] ?? 0)),
    ),
  );
  protected readonly crawlTotal = computed(() => sum(this.crawlDaily()));
  protected readonly fetchDaily = computed(
    () =>
      this.purposeSeries().find((s) => s.key === 'assistant_fetch')?.values ??
      (this.data()?.days ?? []).map(() => 0),
  );
  protected readonly fetchTotal = computed(() => sum(this.fetchDaily()));

  protected readonly crawlerRows = computed(() =>
    (this.data()?.crawlers ?? []).map((c) => ({
      name: c.bot_name,
      purpose: PURPOSES.find((p) => p.key === c.purpose)!.label,
      total: formatThousands(c.total),
    })),
  );

  protected readonly crawlerOptions = computed(() =>
    (this.data()?.crawlers ?? []).map((c) => ({ value: c.bot_name, label: c.bot_name })),
  );

  /** The crawler shown in detail. Kept across a range change while it still has requests. */
  protected readonly crawlerName = linkedSignal<readonly string[], string | null>({
    source: () => (this.data()?.crawlers ?? []).map((c) => c.bot_name),
    computation: (names, previous) =>
      previous?.value && names.includes(previous.value) ? previous.value : (names[0] ?? null),
  });

  protected readonly crawler = computed(
    () => this.data()?.crawlers.find((c) => c.bot_name === this.crawlerName()) ?? null,
  );

  protected readonly crawlerSeries = computed<ChartSeries[]>(() => {
    const c = this.crawler();
    if (!c) return [];
    const { slot } = PURPOSES.find((p) => p.key === c.purpose)!;
    return [{ key: c.bot_name, label: c.bot_name, slot, values: c.daily }];
  });

  protected readonly crawlerPages = computed(() => pageRows(this.crawler()?.top_pages));
  protected readonly crawlerChartLabel = computed(
    () =>
      $localize`:@@admin.aiTraffic.aria.crawler:Requests per UTC day by ${this.crawlerName() ?? ''}:CRAWLER:`,
  );
  protected readonly crawlerPagesLabel = computed(
    () =>
      $localize`:@@admin.aiTraffic.aria.crawlerPages:Most requested pages by ${this.crawlerName() ?? ''}:CRAWLER:`,
  );

  // ── Visits ─────────────────────────────────────────────────────────────────

  protected readonly visitTotal = computed(() => this.data()?.visits.total ?? 0);
  protected readonly visitDaily = computed(() =>
    (this.data()?.days ?? []).map((_, i) =>
      sum((this.data()?.visits.assistants ?? []).map((a) => a.daily[i] ?? 0)),
    ),
  );
  /** Slot 1 is always people (`DESIGN.md`). One series: the table names each assistant. */
  protected readonly visitSeries = computed<ChartSeries[]>(() => [
    { key: 'visits', label: this.visitTileLabel, slot: 1, values: this.visitDaily() },
  ]);
  protected readonly assistantRows = computed(() =>
    [...(this.data()?.visits.assistants ?? [])]
      .sort((a, b) => b.total - a.total)
      .map((a) => ({ name: a.assistant, total: formatThousands(a.total) })),
  );
  protected readonly visitPages = computed(() => pageRows(this.data()?.visits.top_pages));

  // Plain inputs, so composed here: an interpolated `i18n-*` attribute renders nothing
  // in this app (AECI-166).
  protected readonly crawlTileLabel = $localize`:@@admin.aiTraffic.tile.crawls:AI crawler requests`;
  protected readonly fetchTileLabel = $localize`:@@admin.aiTraffic.tile.fetches:Assistant fetches`;
  protected readonly fetchCaveat = $localize`:@@admin.aiTraffic.tile.fetchesCaveat:An assistant read one of our pages because a person asked it something.`;
  protected readonly visitTileLabel = $localize`:@@admin.aiTraffic.tile.visits:Visits from AI assistants`;
  protected readonly visitCaveat = $localize`:@@admin.aiTraffic.tile.visitsCaveat:Counted only when the assistant told us it sent the visitor. The real number is higher.`;
  protected readonly dayHeader = $localize`:@@admin.aiTraffic.header.day:Day (UTC)`;
  protected readonly pageHeader = $localize`:@@admin.aiTraffic.header.page:Page`;
  protected readonly requestsHeader = $localize`:@@admin.aiTraffic.header.requests:Requests`;
  protected readonly visitsHeader = $localize`:@@admin.aiTraffic.header.visits:Visits`;
  protected readonly crawlerLabel = $localize`:@@admin.aiTraffic.header.crawler:Crawler`;
  protected readonly purposeChartLabel = $localize`:@@admin.aiTraffic.aria.purpose:AI crawler requests per UTC day, by purpose`;
  protected readonly visitChartLabel = $localize`:@@admin.aiTraffic.aria.visits:Visits from AI assistants per UTC day`;
  protected readonly visitPagesLabel = $localize`:@@admin.aiTraffic.aria.visitPages:Pages AI assistants sent visitors to`;
  protected readonly noCrawls = $localize`:@@admin.aiTraffic.empty.crawls:No AI crawler requests in this window.`;
  protected readonly noVisits = $localize`:@@admin.aiTraffic.empty.visits:No visits from an AI assistant in this window.`;
}

function pageRows(pages: readonly { path: string; count: number }[] | undefined): ChartCategory[] {
  return (pages ?? []).map((p) => ({ key: p.path, label: p.path, value: p.count }));
}
