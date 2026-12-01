/**
 * The per-call watchdog (AECI-2076). What must hold: the returned promise always
 * settles, even when the task never does; a timeout aborts the task's signal; a
 * task that settles in time clears its timer; and a task that settles late, either
 * way, changes nothing and raises no unhandled rejection.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { settleWithin } from './settle-within';

const never = () => new Promise<never>(() => {});

afterEach(() => {
  vi.useRealTimers();
});

describe('settleWithin', () => {
  it('returns the value of a task that settles in time, and clears its timer', async () => {
    vi.useFakeTimers();
    const result = await settleWithin(async () => 42, 1_000);
    expect(result).toEqual({ timedOut: false, value: 42 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on a rejection that arrives in time', async () => {
    vi.useFakeTimers();
    await expect(
      settleWithin(async () => {
        throw new Error('boom');
      }, 1_000),
    ).rejects.toThrow('boom');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on a synchronous throw from the task', async () => {
    await expect(
      settleWithin(() => {
        throw new Error('sync');
      }, 1_000),
    ).rejects.toThrow('sync');
  });

  it('settles as timed out when the task never settles, and aborts its signal', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const pending = settleWithin((signal) => {
      seen = signal;
      return never();
    }, 30_000);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ timedOut: true });
    expect(seen?.aborted).toBe(true);
  });

  it('drops a value or a rejection that arrives after the timeout', async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let lateReject!: (e: Error) => void;
      const rejected = settleWithin(
        () => new Promise<never>((_, reject) => (lateReject = reject)),
        10,
      );
      let lateResolve!: (v: number) => void;
      const resolved = settleWithin(
        () => new Promise<number>((resolve) => (lateResolve = resolve)),
        10,
      );
      await vi.advanceTimersByTimeAsync(10);
      lateReject(new Error('late'));
      lateResolve(7);
      await vi.advanceTimersByTimeAsync(0);
      expect(await rejected).toEqual({ timedOut: true });
      expect(await resolved).toEqual({ timedOut: true });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
