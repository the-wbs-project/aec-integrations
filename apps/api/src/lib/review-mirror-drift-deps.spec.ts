import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { createReviewMirrorDriftDeps } from './review-mirror-drift-deps';

describe('createReviewMirrorDriftDeps (AECI-1651)', () => {
  const env = {} as Env;

  it('reports only by default, so the admin recompute sends nothing', () => {
    expect(createReviewMirrorDriftDeps(env)).not.toHaveProperty('resend');
  });

  it('carries the repair when the cron passes one', () => {
    const resend = vi.fn(async () => {});
    expect(createReviewMirrorDriftDeps(env, resend).resend).toBe(resend);
  });
});
