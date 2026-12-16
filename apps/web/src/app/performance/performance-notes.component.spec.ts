/**
 * AECI-941 follow-up: the vendor page's note prose. The unclassified-days note names
 * what it counts against, the days with views in both periods, so it is never read as
 * a share of the calendar days.
 */
import { describe, expect, it } from 'vitest';

import { performanceNoteText } from './performance-notes';

describe('performanceNoteText', () => {
  it('says the unclassified days are a part of the days with views', () => {
    const text = (days: number) =>
      performanceNoteText(
        {
          code: 'days_unclassified',
          severity: 'info',
          message: 'fallback',
          params: { days, days_with_views: 12 },
        },
        'en-US',
      );
    expect(text(1)).toBe(
      '1 of the 12 days with views in this period and the one before has not been checked for automated requests yet, so its views are not filtered.',
    );
    expect(text(3)).toBe(
      '3 of the 12 days with views in this period and the one before have not been checked for automated requests yet, so their views are not filtered.',
    );
  });

  it('says degraded days stay in the totals, over both periods', () => {
    const text = performanceNoteText(
      {
        code: 'series_spans_degraded_days',
        severity: 'warn',
        message: 'fallback',
        params: { degraded_days: 3, requested: 60 },
      },
      'en-US',
    );
    expect(text).toBe(
      '3 of the 60 days in this period and the one before were measured with part of our recording down. They are gaps in the chart, but their views are still in the totals, which may be too high.',
    );
    expect(text).not.toContain('left out of the counts');
  });
});
