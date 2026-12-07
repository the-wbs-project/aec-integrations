/**
 * AECI-587 / Phase 8.3 §12 closeout — `axis.ts` as pure functions, no rendering
 * (`docs/ADMIN_PANEL_SPEC.md` §11).
 *
 * §11 names "scales, paths, **ticks**, empty and single-point series" as the
 * chart-geometry test surface. `geometry.spec.ts` and `format.spec.ts` cover the
 * primitives; `buildTimeAxis` is the composition both time-series charts actually
 * render from, and it was the one pure module with no spec of its own.
 *
 * Runs in the **plain Vitest runner** (`apps/web/vitest.config.ts`, node
 * environment), not `ng test`, because `axis.ts` imports nothing from Angular.
 * If a future change adds an Angular import there, this file stops running
 * silently — the import discipline is the load-bearing part (§8.1).
 *
 * The two properties worth guarding here are the ones a primitive spec cannot
 * see, because they only exist once the primitives are composed: the stacked
 * y-domain must accommodate the per-index TOTAL, and every SVG coordinate must
 * have a matching percentage for the HTML label overlay.
 */
import { describe, expect, it } from 'vitest';

import {
  LABEL_GAP_PX,
  LABEL_TIERS,
  VALUE_AXIS_PX,
  VALUE_LABEL_PX,
  VALUE_LABEL_TIERS,
  buildTimeAxis,
  categoryLabels,
  clampedCentrePx,
  fittingLabels,
  fittingValueTicks,
  labelWidthPx,
  valueLabels,
  type TimeAxisOptions,
  type ValueLabel,
} from './axis';
import type { ChartBox } from './geometry';

const BOX: ChartBox = {
  width: 600,
  height: 200,
  padding: { top: 8, right: 8, bottom: 24, left: 40 },
};

/** `buildTimeAxis` with the two required-but-uninteresting fields defaulted. */
function axis(overrides: Partial<TimeAxisOptions> = {}) {
  return buildTimeAxis({
    box: BOX,
    count: 7,
    series: [[1, 2, 3, 4, 5, 6, 7]],
    stacked: false,
    ...overrides,
  });
}

describe('buildTimeAxis — plot and domain', () => {
  it('lays the plot out inside the box padding', () => {
    expect(axis().plot).toEqual({ x: 40, y: 8, width: 552, height: 168 });
  });

  it('anchors the value domain at zero and ends it on the top tick above the max', () => {
    // Ticks at 0/5/10/15/20 for a max of 17, so the domain ends at 20 (AECI-2371).
    expect(axis({ series: [[3, 17, 9]], count: 3 }).domain).toEqual({ min: 0, max: 20 });
  });

  it('takes the max ACROSS series when overlaid', () => {
    const overlaid = axis({
      series: [
        [1, 2, 3],
        [9, 4, 2],
      ],
      count: 3,
      stacked: false,
    });
    // The max is 9. The top tick, and so the domain, is 10.
    expect(overlaid.domain.max).toBe(10);
    expect(overlaid.domain.max).toBeGreaterThanOrEqual(9);
  });

  it('takes the per-index TOTAL when stacked, not the tallest single series', () => {
    // The classic stacked-chart bug: a domain built from the tallest series (9)
    // instead of the tallest column (1+9=10 at index 0) clips the top segment
    // above its own axis. Guard the sum, not the max.
    const stacked = axis({
      series: [
        [1, 2, 3],
        [9, 4, 2],
      ],
      count: 3,
      stacked: true,
    });
    expect(stacked.domain.max).toBe(10);
  });

  it('takes the per-index TOTAL when stacked, then ends on the tick above it', () => {
    // Totals 11, 6, 5. A domain from the tallest single series (9) would end on 10
    // and clip the first column. From the total it ends on the tick above 11.
    const stacked = axis({
      series: [
        [2, 2, 3],
        [9, 4, 2],
      ],
      count: 3,
      stacked: true,
    });
    expect(stacked.domain.max).toBe(12);
    expect(stacked.ticks.at(-1)!.value).toBe(12);
  });
});

describe('buildTimeAxis — ticks', () => {
  it('places ticks at round values, top tick at or above the max', () => {
    const { ticks } = axis({ series: [[0, 437, 874]], count: 3 });
    expect(ticks.map((t) => t.value)).toEqual([0, 200, 400, 600, 800, 1000]);
  });

  it('maps each tick to a descending y — larger value, smaller SVG y', () => {
    const { ticks, plot } = axis({ series: [[0, 100]], count: 2 });
    const ys = ticks.map((t) => t.y);
    expect(ys).toEqual([...ys].sort((a, b) => b - a));
    // The zero tick sits on the plot floor; the top tick on its ceiling.
    expect(ticks[0]!.y).toBeCloseTo(plot.y + plot.height);
    expect(ticks.at(-1)!.y).toBeCloseTo(plot.y);
  });

  it('puts the top tick on the plot ceiling, never above it (AECI-2371)', () => {
    // 6,000-ish traffic and 1,200-ish traffic: the shapes the bug was seen on.
    for (const series of [[[0, 5230, 4100]], [[0, 1040, 700]], [[3, 17, 9]], [[42]], [[0, 0]]]) {
      const { ticks, plot, box } = axis({ series, count: series[0]!.length });
      const top = ticks.at(-1)!;
      expect(top.y).toBeCloseTo(plot.y);
      for (const tick of ticks) {
        expect(tick.y).toBeGreaterThanOrEqual(plot.y - 1e-9);
        expect(tick.y).toBeLessThanOrEqual(plot.y + plot.height + 1e-9);
        expect(tick.pct).toBeGreaterThanOrEqual((plot.y / box.height) * 100 - 1e-9);
      }
    }
  });

  it('honours targetTicks', () => {
    const sparse = axis({ series: [[0, 100]], count: 2, targetTicks: 2 });
    const dense = axis({ series: [[0, 100]], count: 2, targetTicks: 10 });
    expect(dense.ticks.length).toBeGreaterThan(sparse.ticks.length);
  });
});

describe('buildTimeAxis — label thinning', () => {
  it('labels every slot when the count fits under maxLabels', () => {
    expect(axis({ count: 5, series: [[1, 2, 3, 4, 5]] }).labelled.map((l) => l.index)).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });

  it('thins a 90-day window and always ends on the last index', () => {
    const { labelled } = axis({ count: 90, series: [Array.from({ length: 90 }, (_, i) => i)] });
    // `maxLabels` is a target, not a hard cap: the stride lands on 78, and the
    // always-label-the-last rule appends 89 rather than dropping it, because the
    // gap (11) is more than half a stride. So 7 can become 8 — by design. What
    // must hold is that both ends are labelled and the stride is even.
    expect(labelled.length).toBeLessThanOrEqual(8);
    expect(labelled[0]!.index).toBe(0);
    expect(labelled.at(-1)!.index).toBe(89);
    expect(labelled.map((l) => l.index)).toEqual([0, 13, 26, 39, 52, 65, 78, 89]);
  });

  it('positions each label at its band centre', () => {
    const { labelled, bands } = axis({ count: 3, series: [[1, 2, 3]] });
    for (const label of labelled) expect(label.x).toBeCloseTo(bands[label.index]!.center);
  });
});

describe('buildTimeAxis — the HTML overlay percentages (§8.1)', () => {
  // Labels render as HTML positioned over the SVG, so every user-unit coordinate
  // needs a percentage twin. A `pct` that disagrees with its coordinate puts the
  // label somewhere the mark is not — and it only shows up at some widths.
  it('derives tick pct from y over the box height', () => {
    const { ticks } = axis();
    for (const tick of ticks) expect(tick.pct).toBeCloseTo((tick.y / BOX.height) * 100);
  });

  it('derives category pct from x over the box width', () => {
    const { labelled } = axis();
    for (const label of labelled) expect(label.pct).toBeCloseTo((label.x / BOX.width) * 100);
  });

  it('returns 0 rather than NaN or Infinity when the box has no extent', () => {
    const flat = axis({ box: { width: 0, height: 0, padding: BOX.padding } });
    for (const tick of flat.ticks) expect(tick.pct).toBe(0);
    for (const label of flat.labelled) expect(label.pct).toBe(0);
  });
});

describe('awkward series (ADMIN_PANEL_SPEC §11)', () => {
  it('empty — flags isEmpty and emits no bands or labels', () => {
    const empty = axis({ count: 0, series: [] });
    expect(empty.isEmpty).toBe(true);
    expect(empty.bands).toEqual([]);
    expect(empty.labelled).toEqual([]);
  });

  it('single point — one band, one label, still not empty', () => {
    const single = axis({ count: 1, series: [[42]] });
    expect(single.isEmpty).toBe(false);
    expect(single.bands).toHaveLength(1);
    expect(single.labelled.map((l) => l.index)).toEqual([0]);
    // Ticks at 0/10/…/50 for a max of 42, so the domain ends at 50 (AECI-2371).
    expect(single.domain).toEqual({ min: 0, max: 50 });
  });

  it('all zero — falls back to a unit domain rather than a zero-height one', () => {
    // A zero-height domain makes every `(v - min) / (max - min)` a 0/0 → NaN,
    // and the browser silently drops an SVG path containing NaN. The unit
    // fallback renders a correct empty-looking plot instead.
    const zeroed = axis({ count: 3, series: [[0, 0, 0]] });
    expect(zeroed.domain).toEqual({ min: 0, max: 1 });
    expect(zeroed.ticks.length).toBeGreaterThan(1);
    for (const tick of zeroed.ticks) {
      expect(Number.isFinite(tick.y)).toBe(true);
      expect(Number.isFinite(tick.pct)).toBe(true);
    }
    expect(zeroed.isEmpty).toBe(false); // three days of zero traffic IS data
  });

  it('dominant outlier — the domain follows the outlier, small values stay finite', () => {
    const spiky = axis({ count: 4, series: [[1, 1, 1, 9000]] });
    expect(spiky.domain.max).toBeGreaterThanOrEqual(9000);
    expect(Number.isFinite(spiky.y(1))).toBe(true);
    expect(spiky.y(1)).toBeGreaterThan(spiky.y(9000)); // 1 sits below 9000 on screen
  });

  it('a count with no matching series still produces bands (zero-fill case)', () => {
    // The snapshot zero-fills days with no data, so a 30-day window can carry
    // fewer value entries than slots. Bands must still exist or the axis renders
    // narrower than its window.
    const gappy = axis({ count: 30, series: [[5, 3]] });
    expect(gappy.bands).toHaveLength(30);
    expect(gappy.labelled.at(-1)!.index).toBe(29);
  });
});

// ─── AECI-2091 ───────────────────────────────────────────────────────────────

/** The box both time-series charts draw in (`line-chart.ts`, `stacked-series-chart.ts`). */
const CHART_BOX: ChartBox = {
  width: 720,
  height: 220,
  padding: { top: 12, right: 12, bottom: 8, left: 8 },
};

/** `count` day labels shaped like the real ones ("3 Dec"), newest last. */
function dayLabels(count: number, text = (i: number) => `${(i % 28) + 1} Dec`): string[] {
  return Array.from({ length: count }, (_, i) => text(i));
}

function chartAxis(count: number) {
  return buildTimeAxis({
    box: CHART_BOX,
    count,
    series: [Array.from({ length: count }, (_, i) => i)],
    stacked: false,
  });
}

/** The px spans of the kept labels in a row `rowPx` wide, left to right. */
function keptSpans(count: number, texts: string[], rowPx: number) {
  const { labelled } = chartAxis(count);
  return fittingLabels(labelled, texts, rowPx).map((i) => {
    const label = labelled[i]!;
    const width = labelWidthPx(texts[label.index]!);
    const centre = clampedCentrePx(label.pct, width, rowPx);
    return { start: centre - width / 2, end: centre + width / 2 };
  });
}

describe('value-axis label alignment (AECI-2091)', () => {
  // A tick label's top is `pct` of its column's height. The gridline is drawn at
  // `y` user units in an SVG scaled to its rendered height. The two meet only
  // when the column is exactly the SVG's height, so the column must not also
  // hold the date row.
  const rendered = (svgPx: number, columnPx: number) =>
    chartAxis(30).ticks.map((tick) => ({
      label: (tick.pct / 100) * columnPx,
      gridline: tick.y * (svgPx / CHART_BOX.height),
    }));

  it('puts every label on its gridline when the column is the SVG height', () => {
    for (const svgPx of [49, 70, 156, 347]) {
      for (const { label, gridline } of rendered(svgPx, svgPx)) {
        expect(label).toBeCloseTo(gridline, 6);
      }
    }
  });

  it('misses by a share of the date row when the column also holds it', () => {
    // The fault as found: the 20px date row (h-4 + mt-1) inside the column put
    // the zero label 19px below the zero line.
    const bottom = rendered(70, 70 + 20).sort((a, b) => b.gridline - a.gridline)[0]!;
    expect(bottom.label - bottom.gridline).toBeGreaterThan(19);
  });
});

describe('date label thinning (AECI-2091)', () => {
  it('keeps every label when the row is wide enough', () => {
    const { labelled } = chartAxis(30);
    expect(fittingLabels(labelled, dayLabels(30), 1100)).toEqual(labelled.map((_, i) => i));
  });

  it('always keeps the newest label, at every tier and window length', () => {
    for (const count of [1, 2, 7, 12, 30, 90]) {
      const { labelled } = chartAxis(count);
      for (const tier of LABEL_TIERS) {
        expect(fittingLabels(labelled, dayLabels(count), tier.minPx).at(-1)).toBe(
          labelled.length - 1,
        );
      }
    }
  });

  it('never overlaps two kept labels at a tier width, for short and long labels', () => {
    const shapes = [(i: number) => `${(i % 28) + 1} Dec`, (i: number) => `Week of ${i + 1} Dec`];
    for (const text of shapes) {
      for (let count = 1; count <= 95; count++) {
        for (const tier of LABEL_TIERS) {
          const spans = keptSpans(count, dayLabels(count, text), tier.minPx);
          for (let j = 1; j < spans.length; j++) {
            expect(spans[j]!.start - spans[j - 1]!.end).toBeGreaterThanOrEqual(LABEL_GAP_PX);
          }
        }
      }
    }
  });

  it('keeps every label inside the row, so the newest date is never cut off', () => {
    for (const count of [7, 12, 30, 90]) {
      for (const tier of LABEL_TIERS) {
        for (const span of keptSpans(count, dayLabels(count), tier.minPx)) {
          expect(span.start).toBeGreaterThanOrEqual(0);
          expect(span.end).toBeLessThanOrEqual(tier.minPx);
        }
      }
    }
  });

  it('spaces the kept labels evenly, apart from the newest', () => {
    // 30 days: the base set is days 0, 5, 10, 15, 20, 25, 29. A phone keeps fewer.
    const { labelled } = chartAxis(30);
    const kept = fittingLabels(labelled, dayLabels(30), 160);
    expect(kept.at(-1)).toBe(6);
    expect(kept.length).toBeLessThan(labelled.length);
    const days = kept.map((i) => labelled[i]!.index);
    const steps = days.slice(1, -1).map((d, j) => d - days[j]!);
    expect(new Set(steps).size).toBeLessThanOrEqual(1);
  });

  it('drops a crowded second-to-last label rather than halving the rest', () => {
    // 12 weeks: the base set is weeks 0, 2, 4, 6, 8, 10, 11. At 448px weeks 10
    // and 11 collide, and every other pair fits. Dropping week 10 keeps six.
    const { labelled } = chartAxis(12);
    const kept = fittingLabels(labelled, dayLabels(12), 448).map((i) => labelled[i]!.index);
    expect(kept).toEqual([0, 2, 4, 6, 8, 11]);
  });

  it('falls back to the newest label alone when nothing else fits', () => {
    const { labelled } = chartAxis(7);
    expect(
      fittingLabels(
        labelled,
        dayLabels(7, () => 'A very long label'),
        160,
      ),
    ).toEqual([6]);
  });

  it('returns nothing for an empty axis', () => {
    expect(fittingLabels([], [], 320)).toEqual([]);
    expect(categoryLabels([], [])).toEqual([]);
  });
});

describe('clampedCentrePx (AECI-2091)', () => {
  it('centres a label on its point when there is room', () => {
    expect(clampedCentrePx(50, 40, 200)).toBe(100);
  });

  it('pulls an edge label inside the row', () => {
    expect(clampedCentrePx(99, 40, 200)).toBe(180);
    expect(clampedCentrePx(1, 40, 200)).toBe(20);
  });

  it('starts a label wider than the row at its left edge, as CSS clamp() does', () => {
    expect(clampedCentrePx(90, 300, 200)).toBe(150);
  });
});

describe('categoryLabels (AECI-2091)', () => {
  it('hides a label only in the tiers where it does not fit', () => {
    const texts = dayLabels(30);
    const { labelled } = chartAxis(30);
    const labels = categoryLabels(labelled, texts);
    expect(labels.map((l) => l.index)).toEqual(labelled.map((l) => l.index));
    for (const tier of LABEL_TIERS) {
      const kept = new Set(fittingLabels(labelled, texts, tier.minPx));
      labels.forEach((label, i) => {
        expect(label.hide.split(' ').includes(tier.hide)).toBe(!kept.has(i));
      });
    }
  });

  it('never hides the newest label', () => {
    for (const count of [1, 7, 12, 30, 90]) {
      const labels = categoryLabels(chartAxis(count).labelled, dayLabels(count));
      expect(labels.at(-1)!.hide).toBe('');
    }
  });

  it('shows every label on a desktop-width chart', () => {
    const widest = LABEL_TIERS.at(-1)!.hide;
    for (const label of categoryLabels(chartAxis(30).labelled, dayLabels(30))) {
      expect(label.hide.split(' ')).not.toContain(widest);
    }
  });

  it('clamps each label centre inside the row by half its estimated width', () => {
    const first = categoryLabels(chartAxis(30).labelled, dayLabels(30))[0]!;
    const half = labelWidthPx('1 Dec') / 2;
    expect(first.left.startsWith(`clamp(${half}px, `)).toBe(true);
    expect(first.left.endsWith(`%, calc(100% - ${half}px))`)).toBe(true);
  });
});

// ─── AECI-2386 ───────────────────────────────────────────────────────────────

/** A one-series chart axis whose data max is `max`, in the charts' real box. */
function valueAxis(max: number) {
  return buildTimeAxis({ box: CHART_BOX, count: 3, series: [[0, max / 2, max]], stacked: false });
}

/** Rendered px of each tick in a chart grid `gridPx` wide, zero first. */
function tickPx(ticks: readonly { y: number }[], gridPx: number): number[] {
  return ticks.map((tick) => tick.y * ((gridPx - VALUE_AXIS_PX) / CHART_BOX.width));
}

/** The labels of `labels` that show in `tier`, as indices. */
function shownIn(labels: readonly ValueLabel[], tier: { hide: string }): number[] {
  return labels.flatMap((label, i) => (label.hide.split(' ').includes(tier.hide) ? [] : [i]));
}

/** Data maxes that cover every tick count `niceTicks` returns here, 4 to 8. */
const MAXES = [0.5, 1, 1.21, 3, 7, 17, 99, 151, 316, 999, 1150, 1200, 4321, 99_999];

describe('fittingValueTicks (AECI-2386)', () => {
  it('keeps every label when they are at least a line box apart', () => {
    expect(fittingValueTicks([120, 100, 80, 60, 40, 20, 0])).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('keeps every other label, zero and the top, when seven ticks are crowded', () => {
    // The issue's case: 0 to 1,200 in steps of 200, about 11px apart on a phone.
    expect(fittingValueTicks([66, 55, 44, 33, 22, 11, 0])).toEqual([0, 2, 4, 6]);
  });

  it('keeps zero and the top for an even count, dropping the tick just below the top', () => {
    // 0 to 1,000 in steps of 200 keeps 0, 400 and 1,000. 800 is one step under the top.
    expect(fittingValueTicks([60, 48, 36, 24, 12, 0])).toEqual([0, 2, 5]);
  });

  it('falls back to the top label alone when zero and the top do not fit', () => {
    expect(fittingValueTicks([10, 5, 0])).toEqual([2]);
  });

  it('keeps a lone tick and returns nothing for no ticks', () => {
    expect(fittingValueTicks([0])).toEqual([0]);
    expect(fittingValueTicks([])).toEqual([]);
  });
});

describe('valueLabels (AECI-2386)', () => {
  it('keeps the tick values and positions, in order', () => {
    const axis = valueAxis(1150);
    expect(valueLabels(axis).map(({ value, pct }) => ({ value, pct }))).toEqual(
      axis.ticks.map(({ value, pct }) => ({ value, pct })),
    );
  });

  it('hides a label only in the tiers where it does not fit', () => {
    for (const max of MAXES) {
      const axis = valueAxis(max);
      const labels = valueLabels(axis);
      for (const tier of VALUE_LABEL_TIERS) {
        expect(shownIn(labels, tier)).toEqual(fittingValueTicks(tickPx(axis.ticks, tier.minPx)));
      }
    }
  });

  it('never leaves two shown labels closer than a line box, at any tier width', () => {
    for (const max of MAXES) {
      const axis = valueAxis(max);
      const labels = valueLabels(axis);
      for (const tier of VALUE_LABEL_TIERS) {
        const px = tickPx(axis.ticks, tier.minPx);
        const shown = shownIn(labels, tier);
        for (let j = 1; j < shown.length; j++) {
          expect(px[shown[j - 1]!]! - px[shown[j]!]!).toBeGreaterThanOrEqual(VALUE_LABEL_PX);
        }
      }
    }
  });

  it('shows zero and the top label at every tier', () => {
    for (const max of MAXES) {
      const labels = valueLabels(valueAxis(max));
      expect(labels[0]!.hide).toBe('');
      expect(labels.at(-1)!.hide).toBe('');
    }
  });

  it('shows every label on a desktop-width chart, for every tick count', () => {
    const widest = VALUE_LABEL_TIERS.at(-1)!;
    const counts = new Set<number>();
    for (const max of MAXES) {
      const labels = valueLabels(valueAxis(max));
      counts.add(labels.length);
      expect(shownIn(labels, widest)).toEqual(labels.map((_, i) => i));
    }
    expect([...counts].sort((a, b) => a - b)).toEqual([4, 5, 6, 7, 8]);
  });

  it('hides every other label of the 0 to 1,200 axis on a 390px phone', () => {
    // At a 390px viewport the chart grid is about 292px wide: the 18rem tier.
    const labels = valueLabels(valueAxis(1150));
    expect(labels.map((l) => l.value)).toEqual([0, 200, 400, 600, 800, 1000, 1200]);
    const phone = VALUE_LABEL_TIERS.find((tier) => tier.minPx === 288)!;
    expect(shownIn(labels, phone).map((i) => labels[i]!.value)).toEqual([0, 400, 800, 1200]);
  });

  it('gives an axis with no extent no NaN classes', () => {
    const flat = buildTimeAxis({
      box: { width: 0, height: 0, padding: CHART_BOX.padding },
      count: 3,
      series: [[1, 2, 3]],
      stacked: false,
    });
    for (const label of valueLabels(flat)) expect(label.hide).not.toContain('NaN');
  });
});
