/**
 * `errorReason` (AECI-2326): the line a scheduled job records when a write or a
 * query throws. The 2026-12-02 metrics-snapshot run lost its D1 cause behind a
 * Drizzle params dump, so these pin that the cause leads and the dump is gone.
 */
import { describe, expect, it } from 'vitest';

import { ERROR_REASON_MAX_CHARS, errorReason } from './error-reason';

/** The shape Drizzle throws: SQL, then every bound param, the driver error below. */
function drizzleError(params: string, cause: unknown): Error {
  return new Error(
    `Failed query: update "job_runs" set "detail" = ? where "job_runs"."id" = ?\nparams: ${params}`,
    { cause },
  );
}

describe('errorReason', () => {
  it('leads with the driver cause and drops the params dump', () => {
    const reason = errorReason(
      drizzleError(
        `{"job":"metrics-snapshot","metrics":[${'"x",'.repeat(5000)}]},17346`,
        new Error('D1_ERROR: internal error'),
      ),
    );
    expect(reason.startsWith('D1_ERROR: internal error')).toBe(true);
    expect(reason).toContain('[during: Failed query: update "job_runs"');
    expect(reason).not.toContain('params:');
    expect(reason).not.toContain('metrics-snapshot');
  });

  it('keeps the whole chain, deepest cause first', () => {
    const inner = new Error('SQLITE_BUSY');
    const outer = new Error('D1_ERROR: database is locked', { cause: inner });
    expect(errorReason(drizzleError('1', outer))).toMatch(
      /^SQLITE_BUSY: D1_ERROR: database is locked \[during: /,
    );
  });

  it('returns a plain message unchanged', () => {
    expect(errorReason(new Error('boom'))).toBe('boom');
  });

  it('strips the params dump even with no cause', () => {
    expect(errorReason(new Error('Failed query: select 1\nparams: a,b'))).toBe(
      'Failed query: select 1',
    );
  });

  it('prints a thrown non-error', () => {
    expect(errorReason('plain string')).toBe('plain string');
    expect(errorReason(undefined)).toBe('undefined');
  });

  it('stops on a cyclic cause chain', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(errorReason(a)).toBe('b [during: a]');
  });

  it('caps the line', () => {
    const reason = errorReason(new Error('x'.repeat(5000)));
    expect(reason).toHaveLength(ERROR_REASON_MAX_CHARS);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('collapses newlines so the line stays one line', () => {
    expect(errorReason(new Error('first\nsecond'))).toBe('first second');
  });
});
