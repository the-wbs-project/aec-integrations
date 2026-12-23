/**
 * The one catalog slug pattern (AECI-2667): lower-case letters and digits, in
 * words joined by single hyphens. Product, vendor and taxonomy slugs all take
 * this form (`@aeci/shared/slug`, `docs/DATA_OBJECT_VOCABULARY.md`).
 *
 * Every slug a tool takes from the model is checked against it, and so is the
 * software list's slug (`src/lib/stack.ts`). A slug that passes cannot hold `/`,
 * `.` or `%`, so it cannot climb out of the API path it is put in.
 */
import * as v from 'valibot';

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Longest slug accepted. Far above any real slug; it only bounds the input. */
export const MAX_SLUG_LENGTH = 120;

export function isSlug(value: string): boolean {
  return value.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(value);
}

/** A tool argument that must be a catalog slug. The pattern reaches the model's JSON schema. */
export function slugArg(description: string) {
  return v.pipe(
    v.string(),
    v.maxLength(MAX_SLUG_LENGTH),
    v.regex(SLUG_PATTERN, 'Use a catalog slug: lower-case words joined by hyphens.'),
    v.description(description),
  );
}
