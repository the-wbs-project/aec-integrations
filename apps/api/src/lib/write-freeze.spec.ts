/**
 * AECI-2618: the write-freeze flag. Parsing, the per-isolate cache, the fail-open read,
 * and the synchronous fast path the database guard relies on.
 */

import { ApiErrorCode } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../errors';
import {
  DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS,
  MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS,
  WRITE_FREEZE_CACHE_MS,
  WRITE_FREEZE_KEY,
  WriteFrozenError,
  findWriteFrozenError,
  parseWriteFreeze,
  readWriteFreeze,
  resetWriteFreezeCacheForTests,
  writeFreezeCheck,
} from './write-freeze';

function fakeKv(value: string | null | (() => Promise<string | null>)) {
  const get = vi.fn(typeof value === 'function' ? value : async () => value);
  return { kv: { get } as unknown as KVNamespace, get };
}

beforeEach(() => resetWriteFreezeCacheForTests());
afterEach(() => vi.restoreAllMocks());

describe('parseWriteFreeze', () => {
  it('reads an absent or blank value as not frozen', () => {
    expect(parseWriteFreeze(null).frozen).toBe(false);
    expect(parseWriteFreeze(undefined).frozen).toBe(false);
    expect(parseWriteFreeze('  ').frozen).toBe(false);
  });

  it('reads the JSON reason and retry_after_seconds', () => {
    expect(parseWriteFreeze('{"reason":"PG cutover","retry_after_seconds":120.2}')).toEqual({
      frozen: true,
      reason: 'PG cutover',
      retryAfterSeconds: 121,
    });
  });

  it('freezes with the defaults on any other value, JSON or not', () => {
    for (const raw of ['1', 'true', 'on', '[]', '{"retry_after_seconds":"60"}', '{']) {
      expect(parseWriteFreeze(raw), raw).toEqual({
        frozen: true,
        retryAfterSeconds: DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS,
      });
    }
  });

  it('caps retry_after_seconds at the longest queue retry delay and ignores values under 1', () => {
    expect(parseWriteFreeze('{"retry_after_seconds":999999}').retryAfterSeconds).toBe(
      MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS,
    );
    expect(parseWriteFreeze('{"retry_after_seconds":0}').retryAfterSeconds).toBe(
      DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS,
    );
  });
});

describe('readWriteFreeze', () => {
  it('is not frozen when TAXONOMY_KV is not bound', async () => {
    expect((await readWriteFreeze({})).frozen).toBe(false);
  });

  it('reads the ops:write-freeze key once per isolate per cache window', async () => {
    const { kv, get } = fakeKv('{"reason":"drill"}');
    const env = { TAXONOMY_KV: kv };
    const t0 = 1_000_000;
    expect((await readWriteFreeze(env, t0)).frozen).toBe(true);
    await readWriteFreeze(env, t0 + WRITE_FREEZE_CACHE_MS - 1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(WRITE_FREEZE_KEY);
    await readWriteFreeze(env, t0 + WRITE_FREEZE_CACHE_MS);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('shares one KV read between concurrent callers', async () => {
    const { kv, get } = fakeKv(null);
    const env = { TAXONOMY_KV: kv };
    await Promise.all([readWriteFreeze(env, 5), readWriteFreeze(env, 5), readWriteFreeze(env, 5)]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('fails open with a warning when KV throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv } = fakeKv(async () => {
      throw new Error('KV down');
    });
    expect((await readWriteFreeze({ TAXONOMY_KV: kv })).frozen).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'aeci.write_freeze.read_failed', reason: 'KV down' }),
    );
  });
});

describe('writeFreezeCheck', () => {
  it('asks KV when cold, then answers synchronously from the cache', async () => {
    const { kv, get } = fakeKv(null);
    const check = writeFreezeCheck({ TAXONOMY_KV: kv });
    const first = check();
    expect(first).toBeInstanceOf(Promise);
    await first;
    expect(check()).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rejects when cold and frozen, then throws synchronously while cached', async () => {
    const { kv } = fakeKv('{"retry_after_seconds":90}');
    const check = writeFreezeCheck({ TAXONOMY_KV: kv });
    await expect(check()).rejects.toBeInstanceOf(WriteFrozenError);
    expect(() => check()).toThrow(WriteFrozenError);
  });

  it('never asks when TAXONOMY_KV is not bound', () => {
    expect(writeFreezeCheck({})()).toBeUndefined();
  });
});

describe('WriteFrozenError', () => {
  it('is a 503 WRITE_FROZEN ApiError carrying Retry-After', () => {
    const error = new WriteFrozenError({ retryAfterSeconds: 42 });
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(error.code).toBe(ApiErrorCode.WRITE_FROZEN);
    expect(error.retryAfterSeconds).toBe(42);
  });

  it('is found down a cause chain, as Drizzle wraps it', () => {
    const frozen = new WriteFrozenError({ retryAfterSeconds: 1 });
    const wrapped = new Error('Failed query', { cause: new Error('mid', { cause: frozen }) });
    expect(findWriteFrozenError(wrapped)).toBe(frozen);
    expect(findWriteFrozenError(new Error('other'))).toBeNull();
  });
});
