/**
 * A per-call watchdog for an outbound request (AECI-2076).
 *
 * `settleWithin(run, ms)` starts `run` and returns a promise that always settles:
 * with `run`'s value, with `run`'s rejection, or with `{ timedOut: true }` once
 * `ms` has passed. It is the `dispatchHook` pattern (`routes/promote.ts`) turned
 * into a value the caller can record.
 *
 * ─── Why a timer, and not only an abort ─────────────────────────────────────
 *
 * A `fetch` the runtime cancels for holding a connection too long returns a
 * promise that never settles. An `AbortSignal` cannot help with that promise,
 * because nothing is listening to it any more. So the timer is what ends the wait.
 * The pending timer also keeps the event loop busy, so the runtime does not kill
 * the invocation as hung while the caller still has work to do.
 *
 * The signal handed to `run` is still aborted on the timeout. That is best effort:
 * where the request is merely slow, it frees the connection and cancels the body
 * read. Nothing waits on that abort.
 *
 * ─── What the caller owns ───────────────────────────────────────────────────
 *
 * `run` keeps running after a timeout, and its result is dropped. So `run` must
 * consume or discard every response body it receives, on its own, whichever way it
 * ends. Then a response that arrives late still releases its connection. `run`
 * must not write anything, because a late write would land after the caller has
 * recorded the call as failed.
 *
 * Imports nothing from the Worker runtime, so a transport that uses it can still
 * run under Node.
 */

export type Watched<T> = { timedOut: false; value: T } | { timedOut: true };

export function settleWithin<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<Watched<T>> {
  const controller = new AbortController();
  return new Promise<Watched<T>>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({ timedOut: true });
      controller.abort();
    }, timeoutMs);
    let task: Promise<T>;
    try {
      task = run(controller.signal);
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    // A settle after the timeout is a no-op on an already settled promise. Both
    // branches have a handler, so a late rejection is never unhandled.
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
