/**
 * Reads a guard refusal (`src/lib/chat-guard.ts`): HTTP 422 in Flue's error
 * envelope, `{ error: { type: 'message_refused', message, meta: { reason } } }`.
 * Both drivers use this, so a refusal reads the same in dry and live runs.
 */
import type { GateRefusal } from '../types';

export function gateRefusalOf(status: number, body: unknown): GateRefusal | null {
  if (status !== 422 || typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const e = error as { type?: unknown; message?: unknown; meta?: unknown };
  if (e.type !== 'message_refused') return null;
  const meta = (typeof e.meta === 'object' && e.meta !== null ? e.meta : {}) as {
    reason?: unknown;
  };
  return {
    reason: typeof meta.reason === 'string' ? meta.reason : 'unknown',
    message: typeof e.message === 'string' ? e.message : '',
  };
}
