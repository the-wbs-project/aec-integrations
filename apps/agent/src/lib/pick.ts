/**
 * Small readers for picking named fields out of an API payload (AECI-2561).
 *
 * The entity lookups rebuild their result from named fields, one at a time,
 * rather than passing the API payload on. Each reader returns `null` (or `[]`)
 * for a missing or wrongly typed value, so a payload without a field gives a
 * result without it, never a throw.
 */

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A `{ slug, name }` reference, or `null` without a slug. */
export function slugName(value: unknown): { slug: string; name: string | null } | null {
  if (!isRecord(value)) return null;
  const slug = str(value.slug);
  return slug ? { slug, name: str(value.name) } : null;
}

/** Every `{ slug, name }` in a list, in order. Ids and logos are left behind. */
export function slugNames(value: unknown): { slug: string; name: string | null }[] {
  return list(value).flatMap((item) => slugName(item) ?? []);
}
