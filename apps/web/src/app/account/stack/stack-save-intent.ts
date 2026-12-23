/**
 * The signed-out "Add to my stack" intent (AECI-2508, `docs/MY_STACK_SPEC.md` §6).
 *
 * A signed-out reader presses "Add to my stack" on a product page. The button records
 * this intent and opens the sign-in dialog (AECI-2477), with a return path to the
 * product. Cancelling the dialog before a method starts removes the intent. Back on
 * that product page, signed in, the hero saves the product once and removes the intent.
 *
 * ── WHY LOCAL STORAGE, NOT THE URL ─────────────────────────────────────────
 * The product page is edge-cached by URL (`docs/CACHE_STRATEGY.md` §6.1). A flag in the
 * return URL would reach the analytics pageview with the product the reader saves
 * (`MY_STACK_SPEC.md` §4.4), and a shared or bookmarked copy of that URL would save the
 * product for whoever opened it later. So the return path stays the plain product path,
 * and the intent lives in this browser only. Local storage, not session storage: the
 * emailed sign-in link opens in a new tab, which session storage does not reach.
 *
 * ── LIMITS ─────────────────────────────────────────────────────────────────
 *  - One product. A new press replaces the old intent.
 *  - It expires after {@link STACK_SAVE_INTENT_TTL_MS}: long enough for an emailed link,
 *    the Terms tick box and `/welcome`, short enough that a later visit never saves.
 *  - It is taken once. The first signed-in product page that reads it removes it,
 *    whichever product that page shows, so it can never fire on a later visit.
 *  - It is written only while signed out, and read only once signed in, so it saves to
 *    the account that signed in after the press. A press whose session had ended counts
 *    as signed out: the hero writes the intent when the API answers `401` and the
 *    browser cannot repair the session (AECI-2551), so the save completes after sign-in.
 *
 * The value holds the public catalog product id and the time of the press. It is not an
 * identifier and is never sent to us.
 */

/** The local-storage key. */
export const STACK_SAVE_INTENT_KEY = 'aeci.myStack.saveIntent';

/** How long the intent lasts: 30 minutes. */
export const STACK_SAVE_INTENT_TTL_MS = 30 * 60 * 1000;

/** A clock that moved back by more than this makes an intent read as invalid. */
const CLOCK_SKEW_MS = 60 * 1000;

interface StoredIntent {
  readonly productId: string;
  readonly at: number;
}

/** Record that a signed-out reader pressed "Add to my stack" on `productId`. */
export function recordStackSaveIntent(productId: string, now: number = Date.now()): void {
  const value: StoredIntent = { productId, at: now };
  try {
    globalThis.localStorage?.setItem(STACK_SAVE_INTENT_KEY, JSON.stringify(value));
  } catch {
    // Storage blocked: sign-in still works, and the reader presses the button again.
  }
}

/** Remove any recorded intent: the reader cancelled the sign-in dialog (AECI-2477). */
export function clearStackSaveIntent(): void {
  try {
    globalThis.localStorage?.removeItem(STACK_SAVE_INTENT_KEY);
  } catch {
    // Storage blocked: nothing was recorded either.
  }
}

/**
 * Take the intent for `productId`: true when one was recorded for this product less
 * than {@link STACK_SAVE_INTENT_TTL_MS} ago. Removes any stored intent, matching or not.
 * Call it only for a signed-in reader whose list has loaded.
 */
export function takeStackSaveIntent(productId: string, now: number = Date.now()): boolean {
  let raw: string | null;
  try {
    raw = globalThis.localStorage?.getItem(STACK_SAVE_INTENT_KEY) ?? null;
    if (raw !== null) globalThis.localStorage?.removeItem(STACK_SAVE_INTENT_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  const intent = parse(raw);
  if (!intent || intent.productId !== productId) return false;
  const age = now - intent.at;
  return age >= -CLOCK_SKEW_MS && age < STACK_SAVE_INTENT_TTL_MS;
}

function parse(raw: string): StoredIntent | null {
  try {
    const value = JSON.parse(raw) as Partial<StoredIntent> | null;
    if (typeof value?.productId !== 'string' || typeof value.at !== 'number') return null;
    return { productId: value.productId, at: value.at };
  } catch {
    return null;
  }
}
