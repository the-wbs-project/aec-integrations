/**
 * pg-load conversion rules (AECI-2641, DRAFT for the AECI-2594 move, pending AECI-2600).
 *
 * THE TARGET DATABASE DRIVES CONVERSION. Each target column's Postgres type, read from the
 * catalog, picks one `ColumnKind`. A source value is checked against that kind and then
 * converted. A value that does not fit is reported, never coerced.
 *
 *   boolean          integer 0 or 1 only
 *   integer          integer (smallint, integer, bigint), inside the type's range
 *   float            integer or real (real, double precision)
 *   numeric          integer or real, passed as its decimal text
 *   json             JSON text, passed through byte for byte
 *   jsonb            JSON text. Postgres re-encodes it, so it is compared canonicalised
 *   bytea            blob
 *   text             text. Every other type (text, varchar, uuid, date, timestamp, ...)
 *
 * Every text value (text, json, jsonb) must be valid UTF-8 and hold no U+0000. Postgres
 * `text` cannot store U+0000. A NULL is allowed only in a nullable column.
 *
 * The same converted value feeds both the COPY encoder and the checksum, and the Postgres
 * side reads back into the same shape (`fromPg`), so both sides hash identically.
 */

/** SQLite's storage classes, as `typeof()` names them. */
export type SqliteStorage = 'null' | 'integer' | 'real' | 'text' | 'blob';

/** One value read from the SQLite source: its storage class and its raw value. */
export interface SourceValue {
  storage: SqliteStorage;
  /**
   * null, bigint (integer, read with safeIntegers), number (real), bytes (text read as
   * bytes, so invalid UTF-8 is visible, or blob).
   */
  value: null | bigint | number | Uint8Array;
}

export type ColumnKind =
  | 'boolean'
  | 'integer'
  | 'float'
  | 'numeric'
  | 'json'
  | 'jsonb'
  | 'bytea'
  | 'text';

export interface TargetColumn {
  name: string;
  /** `pg_type.typname` (information_schema `udt_name`), for example `int8` or `jsonb`. */
  udtName: string;
  nullable: boolean;
  /** varchar(n) / char(n) length limit, in characters. */
  maxLength: number | null;
}

/** A converted value, the same on both sides once read back. */
export type Converted = null | boolean | bigint | number | string | Uint8Array;

export type ConvertResult = { ok: true; value: Converted } | { ok: false; reason: string };

const INT_RANGE: Record<string, [bigint, bigint]> = {
  int2: [-32768n, 32767n],
  int4: [-2147483648n, 2147483647n],
  int8: [-9223372036854775808n, 9223372036854775807n],
};

export function columnKind(udtName: string): ColumnKind {
  switch (udtName) {
    case 'bool':
      return 'boolean';
    case 'int2':
    case 'int4':
    case 'int8':
      return 'integer';
    case 'float4':
    case 'float8':
      return 'float';
    case 'numeric':
      return 'numeric';
    case 'json':
      return 'json';
    case 'jsonb':
      return 'jsonb';
    case 'bytea':
      return 'bytea';
    default:
      return 'text';
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Decode bytes as strict UTF-8, or return null when they are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** Check and decode a text value: valid UTF-8, no U+0000. */
function textOf(src: SourceValue): { ok: true; text: string } | { ok: false; reason: string } {
  const bytes = src.value as Uint8Array;
  const text = decodeUtf8(bytes);
  if (text === null) return { ok: false, reason: 'invalid UTF-8' };
  if (bytes.includes(0)) return { ok: false, reason: 'contains U+0000' };
  return { ok: true, text };
}

function mismatch(src: SourceValue, col: TargetColumn): ConvertResult {
  return { ok: false, reason: `type mismatch: ${src.storage} into ${col.udtName}` };
}

/** True when the JSON text holds a `\u0000` escape, which `jsonb` rejects. */
export function hasNulEscape(json: string): boolean {
  // Count the backslashes before each match: `\\u0000` is an escaped backslash, not NUL.
  for (const m of json.matchAll(/\\u0000/gi)) {
    let slashes = 0;
    for (let i = m.index - 1; i >= 0 && json[i] === '\\'; i--) slashes++;
    if (slashes % 2 === 0) return true;
  }
  return false;
}

/**
 * Check one source value against its target column and convert it. Never coerces: a value
 * that does not fit returns a reason.
 */
export function convertValue(src: SourceValue, col: TargetColumn): ConvertResult {
  if (src.storage === 'null') {
    return col.nullable
      ? { ok: true, value: null }
      : { ok: false, reason: 'NULL in NOT NULL column' };
  }
  const kind = columnKind(col.udtName);
  switch (kind) {
    case 'boolean': {
      if (src.storage !== 'integer') return mismatch(src, col);
      const v = src.value as bigint;
      if (v === 0n) return { ok: true, value: false };
      if (v === 1n) return { ok: true, value: true };
      return { ok: false, reason: `boolean out of range: ${v}` };
    }
    case 'integer': {
      if (src.storage !== 'integer') return mismatch(src, col);
      const v = src.value as bigint;
      const [lo, hi] = INT_RANGE[col.udtName]!;
      if (v < lo || v > hi) return { ok: false, reason: `out of ${col.udtName} range: ${v}` };
      return { ok: true, value: v };
    }
    case 'float': {
      if (src.storage === 'integer') return { ok: true, value: Number(src.value as bigint) };
      if (src.storage === 'real') return { ok: true, value: src.value as number };
      return mismatch(src, col);
    }
    case 'numeric': {
      if (src.storage === 'integer') return { ok: true, value: String(src.value as bigint) };
      if (src.storage === 'real') {
        const n = src.value as number;
        if (!Number.isFinite(n)) return { ok: false, reason: `non-finite numeric: ${n}` };
        return { ok: true, value: String(n) };
      }
      return mismatch(src, col);
    }
    case 'json':
    case 'jsonb': {
      if (src.storage !== 'text') return mismatch(src, col);
      const t = textOf(src);
      if (!t.ok) return t;
      try {
        JSON.parse(t.text);
      } catch {
        return { ok: false, reason: 'invalid JSON' };
      }
      if (kind === 'jsonb' && hasNulEscape(t.text)) {
        return { ok: false, reason: 'JSON holds \\u0000, which jsonb rejects' };
      }
      return { ok: true, value: t.text };
    }
    case 'bytea': {
      if (src.storage !== 'blob') return mismatch(src, col);
      return { ok: true, value: src.value as Uint8Array };
    }
    case 'text': {
      if (src.storage !== 'text') return mismatch(src, col);
      const t = textOf(src);
      if (!t.ok) return t;
      if (col.maxLength !== null && [...t.text].length > col.maxLength) {
        return { ok: false, reason: `longer than ${col.udtName}(${col.maxLength})` };
      }
      return { ok: true, value: t.text };
    }
  }
}

/** Postgres `bytea` hex form: `\\x` and two hex digits per byte. */
export function byteaHex(bytes: Uint8Array): string {
  let out = '\\x';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Postgres float text for a JS number. `String` gives the shortest exact form. */
function numberText(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  return String(n);
}

/** Encode a converted value as one CSV field for `COPY ... (FORMAT csv)`. NULL is unquoted. */
export function toCsvField(value: Converted): string {
  if (value === null) return '';
  let s: string;
  if (typeof value === 'boolean') s = value ? 't' : 'f';
  else if (typeof value === 'bigint') s = value.toString();
  else if (typeof value === 'number') s = numberText(value);
  else if (value instanceof Uint8Array) s = byteaHex(value);
  else s = value;
  return `"${s.split('"').join('""')}"`;
}

/**
 * Read one value as `pg` returns it with every type parser set to identity (text format),
 * into the converted shape `convertValue` produces.
 */
export function fromPg(raw: string | null, col: TargetColumn): Converted {
  if (raw === null) return null;
  switch (columnKind(col.udtName)) {
    case 'boolean':
      return raw === 't' || raw === 'true';
    case 'integer':
      return BigInt(raw);
    case 'float':
      return Number(raw);
    case 'bytea':
      return hexBytes(raw.startsWith('\\x') ? raw.slice(2) : raw);
    default:
      return raw;
  }
}

/** Byte order. For identifiers and JSON keys, never prose, so case is not folded. */
export function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** JSON text with object keys sorted at every level, so key order does not matter. */
export function canonicalJson(text: string): string {
  return JSON.stringify(sortKeys(JSON.parse(text)));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort(byteOrder)) {
      out[k] = sortKeys((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

/**
 * The canonical token for one converted value, as it enters the row serialisation.
 * Booleans are JSON true/false. NULL is JSON null, distinct from the empty string.
 * Integers and floats are their decimal text. `json` is its raw text, byte for byte.
 * `jsonb` is canonical JSON, because Postgres reorders keys and drops whitespace.
 * `numeric` is compared as a number, because Postgres keeps trailing zeros.
 */
export function canonicalToken(value: Converted, col: TargetColumn): string | boolean | null {
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return numberText(value);
  if (value instanceof Uint8Array) return byteaHex(value);
  const kind = columnKind(col.udtName);
  if (kind === 'jsonb') return canonicalJson(value);
  if (kind === 'numeric') return numberText(Number(value));
  return value;
}
