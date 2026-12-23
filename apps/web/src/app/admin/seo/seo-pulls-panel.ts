import { DatePipe, NgTemplateOutlet, formatDate } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import type { SearchConsolePullRun, SearchConsolePullsResponse } from '@aeci/shared';
import { SEARCH_CONSOLE_STALE_DAYS } from '@aeci/shared/api/vendor-performance-rules';

import { AecButton } from '../../shared/button/button';
import { Chip, type ConsoleChipTone } from '../../shared/chip/chip';
import { formatThousands } from '../charts/format';
import { AdminCommandBlock } from '../console/command-block';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { adminStatusTone } from '../console/status-tones';
import { AdminSeoApi } from './admin-seo.api';
import {
  PULL_STATES,
  dayMonths,
  offersEverything,
  reasonWithoutCommand,
  repullItems,
  shiftIsoDay,
  windowMonths,
  type PullMonth,
  type PullState,
  type RepullItem,
} from './seo-pulls-view';

interface MonthView {
  key: string;
  label: string;
  cells: PullMonth['cells'];
  /** The strip in words: "28 of 31 stored, 3 missing". The figure, not the marks. */
  text: string;
  hasMissing: boolean;
}

interface StripView {
  key: 'days' | 'windows';
  heading: string;
  help: string;
  columnLabel: string;
  caption: string;
  gridClass: string;
  months: MonthView[];
}

interface RepullView {
  key: string;
  title: string;
  detail: string | null;
  command: string;
}

interface RunView {
  key: string;
  startedAt: string;
  trigger: string;
  outcome: string;
  tone: ConsoleChipTone;
  days: string;
  windows: string;
  rows: string;
  reason: string | null;
}

/** Each state's mark. The shapes differ as well as the colours, so the strip reads
 *  in greyscale: solid, hollow with a heavy edge, a light box, a line. */
const MARK: Readonly<Record<PullState, string>> = {
  stored: 'bg-(--accent-primary)',
  missing: 'border-2 border-(--status-error) bg-(--surface-base)',
  waiting: 'border border-(--border-input) bg-(--surface-sunken)',
  unreported: 'border-b-2 border-(--border-input)',
};

/**
 * Panel 4 of `/admin/seo`, "Is the Google data complete?" (AECI-936,
 * `ADMIN_PANEL_SPEC.md` §5.24.7a).
 *
 * Chris ruled on 2026-12-16 that the per-page pull may delete and replace its rows
 * only while a hole can be fixed with one action and no failure is silent. The panel
 * shows both: every day and query window with its state, and for each hole the exact
 * `ops:search-console-repull` command to copy.
 *
 * It reads and never starts a job (§13 D8). The command is run by hand, in a shell.
 *
 * ── A RECENT DAY WITH NO DATA IS NOT A FAILURE ──────────────────────────────
 * Google finishes a day 2 to 3 days late and the pull is weekly. So a day above the
 * newest stored one is "waiting" or "not reported yet", never "missing". The rules
 * are in `seo-pulls-view.ts`.
 *
 * ── THE STRIP IS DECORATION, THE TEXT IS THE FIGURE ─────────────────────────
 * Each month is a row of a real table, and its cell says the counts in words. The
 * marks are `aria-hidden`, the reasoning in `seo-funnel-panel.ts`.
 *
 * Fetches after render and fails on its own, like the panels above it.
 */
@Component({
  selector: 'aec-seo-pulls-panel',
  imports: [AdminCommandBlock, AecButton, Chip, DatePipe, NgTemplateOutlet],
  templateUrl: './seo-pulls-panel.html',
  styles: [':host { display: block; }'],
})
export class SeoPullsPanel {
  private readonly api = inject(AdminSeoApi);
  private readonly locale = inject(LOCALE_ID);
  private readonly injector = inject(Injector);

  /** Prefix for every element id in the panel, so two instances on one page
   *  (the preview's state gallery) never share an id. */
  readonly idPrefix = input('admin-seo');
  /** Text for the page's polite live region. */
  readonly announce = output<string>();

  /** The console recipe (`console/console-table.ts`). */
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly noteClass = 'text-t-13 text-(--text-secondary)';
  protected readonly mark = MARK;
  protected readonly staleDays = SEARCH_CONSOLE_STALE_DAYS;
  protected readonly staleTone = adminStatusTone('overdue');
  protected readonly freshTone = adminStatusTone('passing');

  protected readonly allLabel = $localize`:@@admin.seo.pulls.repull.all:Everything since the first day`;

  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  protected readonly data = signal<SearchConsolePullsResponse | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** A tier that cannot pull has no next run, so nothing there is "waiting" for one. */
  private readonly configured = computed(() => this.data()?.configured ?? true);
  protected readonly everPulled = computed(() => {
    const d = this.data();
    return d !== null && d.newest_pulled_day !== null;
  });
  protected readonly stale = computed(() => this.data()?.freshness.note === 'search_console_stale');
  protected readonly newestDay = computed(() => {
    const day = this.data()?.newest_pulled_day;
    return day ? this.dateLabel(day) : null;
  });
  protected readonly floorDay = computed(() => {
    const d = this.data();
    return d ? this.dateLabel(d.floor) : '';
  });

  protected readonly repulls = computed<RepullView[]>(() => {
    const d = this.data();
    return d ? repullItems(d).map((i) => this.repullView(i, d)) : [];
  });
  protected readonly offerAll = computed(() => {
    const d = this.data();
    return d !== null && offersEverything(d);
  });

  protected readonly strips = computed<StripView[]>(() => {
    const d = this.data();
    // Before the first pull every mark would read "waiting". The status line says it.
    if (!d || !this.everPulled()) return [];
    return [
      {
        key: 'days',
        heading: $localize`:@@admin.seo.pulls.days.heading:Days`,
        help: $localize`:@@admin.seo.pulls.days.help:Clicks and impressions for each page, one mark a day.`,
        columnLabel: $localize`:@@admin.seo.pulls.days.column:Days in the month`,
        caption: $localize`:@@admin.seo.pulls.days.caption:Days pulled from Google, by month, newest month first`,
        gridClass: 'grid-cols-[repeat(31,minmax(0,1fr))] sm:max-w-[36rem]',
        months: dayMonths(d).map((m) => this.monthView(m)),
      },
      {
        key: 'windows',
        heading: $localize`:@@admin.seo.pulls.windows.heading:Query windows`,
        help: $localize`:@@admin.seo.pulls.windows.help:Search terms over 28 days. One mark a week, under the month the window ends in.`,
        columnLabel: $localize`:@@admin.seo.pulls.windows.column:Windows ending in the month`,
        caption: $localize`:@@admin.seo.pulls.windows.caption:Query windows pulled from Google, by the month they end in, newest month first`,
        gridClass: 'grid-cols-[repeat(5,1rem)]',
        months: windowMonths(d).map((m) => this.monthView(m)),
      },
    ];
  });

  protected readonly legend = computed(() =>
    PULL_STATES.map((state) => ({ state, label: stateLabel(state, this.configured()) })),
  );

  /** Days and windows whose answer reached the job's page limit, so rows are missing
   *  from it. Pulling again returns the same rows, so there is no command. */
  protected readonly truncated = computed(() => {
    const d = this.data();
    return d ? [...d.days, ...d.windows].filter((x) => x.truncated).length : 0;
  });

  protected readonly runs = computed<RunView[]>(() =>
    (this.data()?.runs ?? []).map((r, i) => this.runView(r, i)),
  );

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  private async load(): Promise<boolean> {
    this.loadFailed.set(false);
    this.loading.set(true);
    try {
      this.data.set(await this.api.searchConsolePulls());
      return true;
    } catch {
      this.loadFailed.set(true);
      this.data.set(null);
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  /** Focus goes to the heading once a retry settles, because the Try again button
   *  unmounts, and the live region says how it went. */
  protected async retry(): Promise<void> {
    const ok = await this.load();
    this.announce.emit(
      ok
        ? $localize`:@@admin.seo.pulls.announce.loaded:Google pull status loaded.`
        : $localize`:@@admin.seo.pulls.announce.failed:The Google pull status still could not load.`,
    );
    afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector });
  }

  /** A bare Pacific date as "Nov 26, 2026", the same on the server and in any zone. */
  private dateLabel(day: string, format = 'mediumDate'): string {
    return formatDate(`${day}T00:00:00.000Z`, format, this.locale, 'UTC');
  }

  private monthView(m: PullMonth): MonthView {
    const { stored, missing, waiting, unreported } = m.counts;
    const parts = [
      $localize`:@@admin.seo.pulls.month.stored:${stored}:STORED: of ${m.cells.length}:TOTAL: stored`,
    ];
    if (missing) parts.push($localize`:@@admin.seo.pulls.month.missing:${missing}:COUNT: missing`);
    if (waiting)
      parts.push(
        this.configured()
          ? $localize`:@@admin.seo.pulls.month.waiting:${waiting}:COUNT: waiting for the next run`
          : $localize`:@@admin.seo.pulls.month.notPulled:${waiting}:COUNT: not pulled here`,
      );
    if (unreported)
      parts.push(
        $localize`:@@admin.seo.pulls.month.unreported:${unreported}:COUNT: not reported yet`,
      );
    return {
      key: m.month,
      label: this.dateLabel(`${m.month}-01`, 'MMM y'),
      cells: m.cells,
      text: parts.join(', '),
      hasMissing: missing > 0,
    };
  }

  private repullView(item: RepullItem, d: SearchConsolePullsResponse): RepullView {
    const { command } = item;
    switch (item.kind) {
      case 'gap':
        return { key: command, title: this.gapTitle(item.gap), detail: null, command };
      case 'stale':
        return {
          key: command,
          title: $localize`:@@admin.seo.pulls.repull.stale:The last two weeks, ${this.dateLabel(d.weekly.start)}:FROM: to ${this.dateLabel(d.weekly.end)}:THROUGH:`,
          detail: $localize`:@@admin.seo.pulls.repull.stale.detail:No pull has finished in more than ${SEARCH_CONSOLE_STALE_DAYS}:DAYS: days.`,
          command,
        };
      case 'run':
        return {
          key: command,
          title: $localize`:@@admin.seo.pulls.repull.run:What the newest run did not finish`,
          detail: reasonWithoutCommand(item.run),
          command,
        };
    }
  }

  private gapTitle(gap: SearchConsolePullsResponse['gaps'][number]): string {
    const from = this.dateLabel(gap.from);
    const through = this.dateLabel(gap.through);
    if (gap.kind === 'days') {
      if (gap.from === gap.through)
        return $localize`:@@admin.seo.pulls.gap.day:Missing day: ${from}:DAY:`;
      const n = countSteps(gap.from, gap.through, 1);
      return $localize`:@@admin.seo.pulls.gap.days:${n}:COUNT: missing days: ${from}:FROM: to ${through}:THROUGH:`;
    }
    if (gap.from === gap.through)
      return $localize`:@@admin.seo.pulls.gap.window:Missing query window: the 28 days ending ${from}:DAY:`;
    const n = countSteps(gap.from, gap.through, 7);
    return $localize`:@@admin.seo.pulls.gap.windows:${n}:COUNT: missing query windows: ending ${from}:FROM: to ${through}:THROUGH:`;
  }

  private runView(r: SearchConsolePullRun, index: number): RunView {
    const c = r.counts;
    const none = $localize`:@@admin.seo.pulls.run.notRecorded:Not recorded`;
    const tally = (written: number, failed: number) =>
      failed > 0
        ? $localize`:@@admin.seo.pulls.run.tally:${written}:WRITTEN: written, ${failed}:FAILED: failed`
        : $localize`:@@admin.seo.pulls.run.written:${written}:WRITTEN: written`;
    return {
      key: `${r.started_at}-${index}`,
      startedAt: r.started_at,
      trigger: this.triggerLabel(r),
      outcome: outcomeLabel(r),
      tone: outcomeTone(r),
      days: c ? tally(c.days_written, c.days_failed) : none,
      windows: c ? tally(c.windows_written, c.windows_failed) : none,
      rows: c ? formatThousands(c.rows_written) : none,
      reason: reasonWithoutCommand(r),
    };
  }

  /** "Scheduled, part 2". A long pull is a chain of messages, one row each. The first
   *  is stored as chunk 0. */
  private triggerLabel(r: SearchConsolePullRun): string {
    const by =
      r.trigger === 'cron'
        ? $localize`:@@admin.seo.pulls.run.cron:Scheduled`
        : r.trigger === 'manual'
          ? $localize`:@@admin.seo.pulls.run.manual:Run by hand`
          : $localize`:@@admin.seo.pulls.run.unknownTrigger:Start not recorded`;
    return r.chunk
      ? $localize`:@@admin.seo.pulls.run.part:${by}:TRIGGER:, part ${r.chunk + 1}:PART:`
      : by;
  }
}

/** How many dates `step` days apart lie from `from` to `through`, both included. */
function countSteps(from: string, through: string, step: number): number {
  let n = 0;
  for (let d = from; d <= through; d = shiftIsoDay(d, step)) n += 1;
  return n;
}

function stateLabel(state: PullState, configured: boolean): string {
  switch (state) {
    case 'stored':
      return $localize`:@@admin.seo.pulls.state.stored:Stored`;
    case 'missing':
      return $localize`:@@admin.seo.pulls.state.missing:Missing`;
    case 'waiting':
      return configured
        ? $localize`:@@admin.seo.pulls.state.waiting:Waiting for the next run`
        : $localize`:@@admin.seo.pulls.state.notPulled:Not pulled here`;
    case 'unreported':
      return $localize`:@@admin.seo.pulls.state.unreported:Not reported by Google yet`;
  }
}

function outcomeLabel(r: SearchConsolePullRun): string {
  switch (r.outcome) {
    case 'ok':
      return $localize`:@@admin.seo.pulls.outcome.ok:Succeeded`;
    case 'failed':
      return $localize`:@@admin.seo.pulls.outcome.failed:Failed`;
    case 'skipped':
      return $localize`:@@admin.seo.pulls.outcome.skipped:Skipped`;
    case null:
      return $localize`:@@admin.seo.pulls.outcome.inFlight:No finish recorded`;
    default:
      return r.outcome;
  }
}

function outcomeTone(r: SearchConsolePullRun): ConsoleChipTone {
  switch (r.outcome) {
    case 'ok':
      return adminStatusTone('succeeded');
    case 'failed':
      return adminStatusTone('failed');
    case 'skipped':
      return adminStatusTone('skipped');
    case null:
      return adminStatusTone('inFlight');
    default:
      return adminStatusTone('unknown');
  }
}
