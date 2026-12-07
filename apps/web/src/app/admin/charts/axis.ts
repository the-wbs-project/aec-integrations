/**
 * The time-series axis model — AECI-578 / Phase 8.3 P1.4.
 *
 * Composes `geometry.ts` (primitives) and `format.ts` (label thinning) into the
 * one shape both time-series charts render. Pure and Angular-free like its
 * siblings, so it tests in the fast runner.
 *
 * ─── Why every position is also a percentage ─────────────────────────────────
 *
 * Axis tick labels and date labels are rendered as **HTML positioned over the
 * SVG**, not as `<text>` inside it. The reason is legibility, and it is not
 * cosmetic: an SVG scaled by `viewBox` scales its text too, so a chart in a
 * narrow column renders 6px axis labels — below any reasonable reading size,
 * invisible to axe, and unfixable without the JS resize handler §8 forbids. HTML
 * labels stay at their CSS size at every width.
 *
 * That is what `pct` is for. The SVG is laid out in user units; the HTML overlay
 * is positioned in percentages of the same box. Because the `<svg>` is
 * `width: 100%; height: auto` with a fixed `viewBox`, the two coordinate systems
 * are the same box scaled uniformly — so a percentage lands exactly where the
 * user-unit coordinate does, at any width, with nothing measured.
 */

import { axisLabelIndices } from './format';
import {
  bandScale,
  linearScale,
  niceTicks,
  plotArea,
  stackTotals,
  valueDomain,
  type Band,
  type ChartBox,
  type Domain,
  type PlotArea,
} from './geometry';

/** A value-axis tick, with both the SVG coordinate and the HTML overlay percent. */
export interface AxisTick {
  value: number;
  /** SVG user units. */
  y: number;
  /** Percentage of the box height, for the HTML label overlay. */
  pct: number;
}

/** A category-axis label position. */
export interface AxisCategory {
  index: number;
  /** SVG user units. */
  x: number;
  /** Percentage of the box width, for the HTML label overlay. */
  pct: number;
}

export interface TimeAxis {
  box: ChartBox;
  plot: PlotArea;
  /** The value range the y scale maps onto the plot: zero to the top tick, which is
   *  at or above the data max (AECI-2371). */
  domain: Domain;
  bands: Band[];
  ticks: AxisTick[];
  /** Only the indices that get a visible label — thinned to avoid collision. */
  labelled: AxisCategory[];
  /** Value → SVG y. */
  y: (value: number) => number;
  /** True when there is nothing to plot; the chart renders its empty state. */
  isEmpty: boolean;
}

export interface TimeAxisOptions {
  box: ChartBox;
  /** Number of category slots (days). */
  count: number;
  /** Every series' values. Stacked charts pass all of them; the domain must
   *  accommodate the STACK TOTAL, not the tallest single series, or the top
   *  segment renders above its own axis. */
  series: ReadonlyArray<readonly number[]>;
  /** Stacked charts sum per index; overlaid charts take the max. */
  stacked: boolean;
  /** Surface gap between touching marks, in user units. */
  gap?: number;
  targetTicks?: number;
  maxLabels?: number;
}

export function buildTimeAxis(options: TimeAxisOptions): TimeAxis {
  const { box, count, series, stacked } = options;
  const plot = plotArea(box);

  // A stacked chart's y-domain is driven by the per-index TOTAL. Using the
  // tallest single series instead is the classic stacked-chart bug: the sum
  // exceeds the axis and the top segment is clipped.
  const domainValues = stacked ? stackTotals(series) : series.flatMap((s) => [...s]);
  const data = valueDomain(domainValues);

  // AECI-2371: the ticks run to the first round step at or above the data max.
  // The scale must end on that top tick, not on the data max. Otherwise the top
  // gridline and its label land above the plot, and the label can cover the
  // legend or the panel above. A chart whose max is already a tick (a percent
  // chart's 100%) does not move.
  const tickValues = niceTicks(data, options.targetTicks ?? 4);
  const domain: Domain = { min: data.min, max: Math.max(data.max, tickValues.at(-1) ?? data.max) };

  const y = linearScale(domain, plot.y + plot.height, plot.y);
  const bands = bandScale(count, plot.x, plot.width, options.gap ?? 0);

  const ticks: AxisTick[] = tickValues.map((value) => {
    const py = y(value);
    return { value, y: py, pct: box.height > 0 ? (py / box.height) * 100 : 0 };
  });

  const labelled: AxisCategory[] = axisLabelIndices(count, options.maxLabels ?? 7).map((index) => {
    const x = bands[index]?.center ?? plot.x;
    return { index, x, pct: box.width > 0 ? (x / box.width) * 100 : 0 };
  });

  return { box, plot, domain, bands, ticks, labelled, y, isEmpty: count === 0 };
}

// ─── Date labels on a narrow chart (AECI-2091) ──────────────────────────────
//
// `labelled` caps the count at about seven, which fits a desktop chart. On a
// phone the plot is about 160 to 250px wide and seven dates overlap. The fix
// cannot measure anything (§8: no DOM measurement, no resize handler), so it
// works from estimates and CSS container queries:
//
// 1. Each label's width is estimated from its character count.
// 2. For each container-width tier below, the labels that fit at the tier's
//    NARROWEST width are worked out here, in pure code.
// 3. Each label carries the classes that hide it in the tiers where it does
//    not fit. The date row is the `@container`, so the browser picks the tier.
//
// The newest date is kept in every tier. Each label is centred on its point
// but clamped inside the row, so the newest date never runs off the right edge.

/** Estimated width of one character of a 12px (`text-t-12`) date label. On the
 *  high side on purpose: a wrong guess must leave a gap, never an overlap. */
export const LABEL_CHAR_PX = 7;
/** The smallest gap kept between two date labels. */
export const LABEL_GAP_PX = 8;

/**
 * Container-width tiers for the date row, narrowest first. `minPx` is the
 * narrowest plot width the tier covers, which is the width the fit is worked out
 * at. `hide` hides a label in that tier only. The ranges follow Tailwind's
 * container sizes: 16rem, 20rem, 24rem, 28rem, 36rem, 48rem. The first tier has
 * no lower bound. 160px is the plot width at a 320px viewport, the WCAG 1.4.10
 * reflow floor, so it is the narrowest width that is promised.
 *
 * The class strings are written out in full so Tailwind's scanner finds them.
 */
export const LABEL_TIERS: ReadonlyArray<{ minPx: number; hide: string }> = [
  { minPx: 160, hide: '@max-3xs:hidden' },
  { minPx: 256, hide: '@min-3xs:@max-xs:hidden' },
  { minPx: 320, hide: '@min-xs:@max-sm:hidden' },
  { minPx: 384, hide: '@min-sm:@max-md:hidden' },
  { minPx: 448, hide: '@min-md:@max-xl:hidden' },
  { minPx: 576, hide: '@min-xl:@max-3xl:hidden' },
  { minPx: 768, hide: '@min-3xl:hidden' },
];

/** A date label ready to render. */
export interface CategoryLabel {
  index: number;
  /** CSS `left` for the label's centre: its point, clamped inside the row. */
  left: string;
  /** Container-query classes that hide it where it would overlap. Empty when
   *  it shows at every width. */
  hide: string;
}

/** Estimated rendered width of a label, in px. */
export function labelWidthPx(text: string): number {
  return text.length * LABEL_CHAR_PX;
}

/**
 * Where a label's centre lands in a row `rowPx` wide. Its point when there is
 * room, else pulled in so the label stays inside the row. The same sum as the
 * CSS `clamp()` in {@link categoryLabels}, so the fit is worked out where the
 * label is drawn. In a row narrower than the label the lower bound wins, as it
 * does in CSS, and the label starts at the row's left edge.
 */
export function clampedCentrePx(pct: number, widthPx: number, rowPx: number): number {
  const half = widthPx / 2;
  const centre = (pct / 100) * rowPx;
  return Math.max(half, Math.min(centre, rowPx - half));
}

/**
 * The labels that fit in a row `rowPx` wide, as indices into `labelled`.
 *
 * Counts back from the newest label and keeps every k-th one, for the smallest
 * k at which no two kept labels overlap. Counting from the newest keeps it in
 * every result and keeps the spacing even back from it. When nothing else fits,
 * the result is the newest label alone.
 *
 * `axisLabelIndices` can leave the last two labels closer than its stride (it
 * always labels the last day). Each k is also tried without that crowded
 * second-to-last label, and the larger fitting set wins. Without that, one
 * crowded pair would halve the labels on a chart that has room for the rest.
 */
export function fittingLabels(
  labelled: readonly AxisCategory[],
  texts: readonly string[],
  rowPx: number,
): number[] {
  const n = labelled.length;
  if (n === 0) return [];
  const span = (i: number) => {
    const label = labelled[i]!;
    const width = labelWidthPx(texts[label.index] ?? '');
    const centre = clampedCentrePx(label.pct, width, rowPx);
    return { start: centre - width / 2, end: centre + width / 2 };
  };
  const fits = (kept: readonly number[]) =>
    kept.every((i, j) => j === 0 || span(kept[j - 1]!).end + LABEL_GAP_PX <= span(i).start);
  const everyKth = (base: readonly number[], k: number) =>
    base.filter((_, j) => (base.length - 1 - j) % k === 0);

  const all = labelled.map((_, i) => i);
  const bases = [all];
  const stride = n > 2 ? labelled[1]!.index - labelled[0]!.index : 0;
  if (n > 2 && labelled[n - 1]!.index - labelled[n - 2]!.index < stride) {
    bases.push(all.filter((i) => i !== n - 2));
  }
  let best: number[] = [n - 1];
  for (let k = 1; k < n; k++) {
    for (const base of bases) {
      const kept = everyKth(base, k);
      if (kept.length > best.length && fits(kept)) best = kept;
    }
  }
  return best;
}

/**
 * The date row's labels, each with its clamped position and the classes that
 * hide it in the tiers where it does not fit. Pure, so the SSR HTML is the
 * finished row.
 */
export function categoryLabels(
  labelled: readonly AxisCategory[],
  texts: readonly string[],
): CategoryLabel[] {
  const shown = LABEL_TIERS.map((tier) => new Set(fittingLabels(labelled, texts, tier.minPx)));
  return labelled.map((label, i) => {
    const half = labelWidthPx(texts[label.index] ?? '') / 2;
    return {
      index: label.index,
      left: `clamp(${half}px, ${round2(label.pct)}%, calc(100% - ${half}px))`,
      hide: LABEL_TIERS.filter((_, t) => !shown[t]!.has(i))
        .map((tier) => tier.hide)
        .join(' '),
    };
  });
}

// ─── Value labels on a short chart (AECI-2386) ──────────────────────────────
//
// The chart's height follows its width (`viewBox` 720×220, `height: auto`). On
// a phone the plot is about 50 to 70px tall, so seven value labels sit about 8
// to 11px apart. Each one is 20px tall, so they touch. The fix works like the
// date row. Pure code works out which labels fit at each tier's narrowest
// width. Each label carries the container-query classes that hide it where it
// does not fit. The chart's grid is the `@container`, so the tiers are grid
// widths. Gridlines stay at every width. Only labels hide, and `niceTicks` keeps
// every step, so the desktop scale is unchanged.

/** The line box of a 12px (`text-t-12`) value label. `--text-t-12--line-height`
 *  is 1.25rem. Two labels whose centres are this far apart do not touch. */
export const VALUE_LABEL_PX = 20;

/** The part of the grid's width that is not the SVG: the 2.5rem value-axis
 *  column plus the `gap-x-2` gutter, in `line-chart.ts` and
 *  `stacked-series-chart.ts`. */
export const VALUE_AXIS_PX = 48;

/**
 * Container-width tiers for the value labels, narrowest first. The container is
 * the chart's grid, so `minPx` is a grid width. The SVG is `VALUE_AXIS_PX`
 * narrower. The floor tier is worked out at 208px, the same 160px plot
 * `LABEL_TIERS` starts at. The admin grid at a 320px viewport is 222px, so the
 * floor has room to spare. From 36rem (576px) up,
 * the plot is at least 147px tall. That holds the eight labels `niceTicks` can
 * return at 20px apart, so a desktop chart hides nothing.
 *
 * The class strings are written out in full so Tailwind's scanner finds them.
 */
export const VALUE_LABEL_TIERS: ReadonlyArray<{ minPx: number; hide: string }> = [
  { minPx: 208, hide: '@max-3xs:hidden' },
  { minPx: 256, hide: '@min-3xs:@max-2xs:hidden' },
  { minPx: 288, hide: '@min-2xs:@max-xs:hidden' },
  { minPx: 320, hide: '@min-xs:@max-sm:hidden' },
  { minPx: 384, hide: '@min-sm:@max-md:hidden' },
  { minPx: 448, hide: '@min-md:@max-lg:hidden' },
  { minPx: 512, hide: '@min-lg:@max-xl:hidden' },
  { minPx: 576, hide: '@min-xl:hidden' },
];

/** A value label ready to render. */
export interface ValueLabel {
  value: number;
  /** CSS `top`, as a percentage of the SVG's height. */
  pct: number;
  /** Container-query classes that hide it where it would touch a neighbour.
   *  Empty when it shows at every width. */
  hide: string;
}

/**
 * The value labels that fit when the ticks sit at `positionsPx`, as indices
 * into the ticks. Positions are rendered px, in tick order, zero first.
 *
 * Zero and the top tick are always kept. Between them, every k-th tick counting
 * up from zero is kept, for the smallest k at which no two kept labels are
 * closer than `VALUE_LABEL_PX`. A k-th tick less than k steps below the top is
 * dropped, so the last gap is never the smallest. When zero and the top do not
 * fit together, the top alone is kept, because it names the scale.
 */
export function fittingValueTicks(positionsPx: readonly number[]): number[] {
  const n = positionsPx.length;
  if (n <= 1) return positionsPx.map((_, i) => i);
  const top = n - 1;
  const fits = (kept: readonly number[]) =>
    kept.every(
      (i, j) => j === 0 || Math.abs(positionsPx[i]! - positionsPx[kept[j - 1]!]!) >= VALUE_LABEL_PX,
    );
  for (let k = 1; k < n; k++) {
    const kept = positionsPx
      .map((_, i) => i)
      .filter((i) => i === top || (i % k === 0 && top - i >= k));
    if (fits(kept)) return kept;
  }
  return [top];
}

/**
 * The value axis's labels, each with the classes that hide it in the tiers
 * where it would touch a neighbour. Pure, so the SSR HTML is the finished axis.
 */
export function valueLabels(axis: Pick<TimeAxis, 'box' | 'ticks'>): ValueLabel[] {
  const { box, ticks } = axis;
  const shown = VALUE_LABEL_TIERS.map((tier) => {
    // The SVG scales uniformly, so one user unit is this many px at the tier.
    const scale = box.width > 0 ? Math.max(0, tier.minPx - VALUE_AXIS_PX) / box.width : 0;
    return new Set(fittingValueTicks(ticks.map((tick) => tick.y * scale)));
  });
  return ticks.map((tick, i) => ({
    value: tick.value,
    pct: tick.pct,
    hide: VALUE_LABEL_TIERS.filter((_, t) => !shown[t]!.has(i))
      .map((tier) => tier.hide)
      .join(' '),
  }));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
