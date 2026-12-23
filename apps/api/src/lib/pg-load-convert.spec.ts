/**
 * AECI-2641 (DRAFT, AECI-2594 move): the pure parts of `scripts/pg-load.ts`. Conversion
 * from SQLite storage classes to target column types, the CSV encoder, the canonical row
 * serialisation and checksum, the FK load order, and the argument parser. The real-server
 * run is `pg-load.spec.ts`.
 */
import { describe, expect, it } from 'vitest';

import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import { d1CountSql, parseD1Counts, parseLoadArgs } from '../../scripts/pg-load';
import { checkExpression, loadOrder, type TargetForeignKey } from '../../scripts/pg-load/catalog';
import { canonicalRow, rowHash, TableChecksum } from '../../scripts/pg-load/checksum';
import {
  canonicalJson,
  canonicalToken,
  convertValue,
  fromPg,
  hasNulEscape,
  toCsvField,
  type SourceValue,
  type TargetColumn,
} from '../../scripts/pg-load/convert';
import { findInvalidUtf8, isInternalTable } from '../../scripts/pg-load/source';

const col = (udtName: string, extra: Partial<TargetColumn> = {}): TargetColumn => ({
  name: 'c',
  udtName,
  nullable: true,
  maxLength: null,
  ...extra,
});
const int = (v: bigint | number): SourceValue => ({ storage: 'integer', value: BigInt(v) });
const real = (v: number): SourceValue => ({ storage: 'real', value: v });
const text = (s: string): SourceValue => ({ storage: 'text', value: Buffer.from(s, 'utf8') });
const bytes = (b: number[]): SourceValue => ({ storage: 'text', value: Buffer.from(b) });
const blob = (b: number[]): SourceValue => ({ storage: 'blob', value: Buffer.from(b) });
const NULL: SourceValue = { storage: 'null', value: null };

describe('convertValue', () => {
  it('turns 0 and 1 into booleans and refuses anything else', () => {
    expect(convertValue(int(0), col('bool'))).toEqual({ ok: true, value: false });
    expect(convertValue(int(1), col('bool'))).toEqual({ ok: true, value: true });
    expect(convertValue(int(2), col('bool'))).toEqual({
      ok: false,
      reason: 'boolean out of range: 2',
    });
    expect(convertValue(text('true'), col('bool'))).toEqual({
      ok: false,
      reason: 'type mismatch: text into bool',
    });
  });

  it('keeps integers exact past 2^53 and checks the range of the target type', () => {
    expect(convertValue(int(9007199254740993n), col('int8'))).toEqual({
      ok: true,
      value: 9007199254740993n,
    });
    expect(convertValue(int(2147483648n), col('int4'))).toEqual({
      ok: false,
      reason: 'out of int4 range: 2147483648',
    });
    expect(convertValue(int(-32769), col('int2')).ok).toBe(false);
  });

  it('never coerces a real or text into an integer column', () => {
    expect(convertValue(real(4), col('int4'))).toEqual({
      ok: false,
      reason: 'type mismatch: real into int4',
    });
    expect(convertValue(text('3'), col('int8')).ok).toBe(false);
  });

  it('accepts integers and reals into double precision', () => {
    expect(convertValue(int(4), col('float8'))).toEqual({ ok: true, value: 4 });
    expect(convertValue(real(0.1), col('float8'))).toEqual({ ok: true, value: 0.1 });
    expect(convertValue(text('0.1'), col('float8')).ok).toBe(false);
  });

  it('passes JSON text through unchanged for json and jsonb, and refuses bad JSON', () => {
    const raw = '{"b":1,  "a":2}';
    expect(convertValue(text(raw), col('json'))).toEqual({ ok: true, value: raw });
    expect(convertValue(text(raw), col('jsonb'))).toEqual({ ok: true, value: raw });
    expect(convertValue(text('{nope'), col('jsonb'))).toEqual({
      ok: false,
      reason: 'invalid JSON',
    });
  });

  it('refuses a \\u0000 escape in jsonb only', () => {
    const raw = '{"a":"x\\u0000y"}';
    expect(convertValue(text(raw), col('json')).ok).toBe(true);
    expect(convertValue(text(raw), col('jsonb')).ok).toBe(false);
    expect(hasNulEscape('{"a":"\\\\u0000"}')).toBe(false);
  });

  it('refuses U+0000 and invalid UTF-8 in text', () => {
    expect(convertValue(bytes([0x61, 0x00, 0x62]), col('text'))).toEqual({
      ok: false,
      reason: 'contains U+0000',
    });
    expect(convertValue(bytes([0xc3, 0x28]), col('text'))).toEqual({
      ok: false,
      reason: 'invalid UTF-8',
    });
    expect(convertValue(text('café ☕'), col('text'))).toEqual({ ok: true, value: 'café ☕' });
  });

  it('checks varchar length in characters, not bytes', () => {
    expect(convertValue(text('ééé'), col('varchar', { maxLength: 3 })).ok).toBe(true);
    expect(convertValue(text('éééé'), col('varchar', { maxLength: 3 })).ok).toBe(false);
  });

  it('allows NULL only in a nullable column, and keeps the empty string distinct', () => {
    expect(convertValue(NULL, col('text'))).toEqual({ ok: true, value: null });
    expect(convertValue(NULL, col('text', { nullable: false }))).toEqual({
      ok: false,
      reason: 'NULL in NOT NULL column',
    });
    expect(convertValue(text(''), col('text'))).toEqual({ ok: true, value: '' });
  });

  it('takes blobs into bytea only', () => {
    expect(convertValue(blob([1, 2]), col('bytea'))).toEqual({
      ok: true,
      value: Buffer.from([1, 2]),
    });
    expect(convertValue(blob([1]), col('text')).ok).toBe(false);
  });

  it('treats uuid, timestamps and other types as unchanged text', () => {
    expect(convertValue(text('2026-12-01T00:00:00.000Z'), col('text'))).toEqual({
      ok: true,
      value: '2026-12-01T00:00:00.000Z',
    });
    expect(convertValue(int(1), col('uuid')).ok).toBe(false);
  });
});

describe('toCsvField', () => {
  it('leaves NULL unquoted and quotes everything else, the empty string included', () => {
    expect(toCsvField(null)).toBe('');
    expect(toCsvField('')).toBe('""');
    expect(toCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(toCsvField(true)).toBe('"t"');
    expect(toCsvField(9007199254740993n)).toBe('"9007199254740993"');
    expect(toCsvField(Buffer.from([0xde, 0xad]))).toBe('"\\xdead"');
    expect(toCsvField(Infinity)).toBe('"Infinity"');
  });
});

describe('canonical serialisation and checksum', () => {
  const cols = [col('bool'), col('text'), col('jsonb'), col('json'), col('int8'), col('float8')];

  it('writes booleans as true/false and keeps NULL apart from the empty string', () => {
    expect(canonicalRow([true, '', null, '{}', 1n, 0.5], cols)).toBe(
      '[true,"",null,"{}","1","0.5"]',
    );
    expect(canonicalRow([false, null, null, '{}', 1n, 0.5], cols)).toBe(
      '[false,null,null,"{}","1","0.5"]',
    );
  });

  it('canonicalises jsonb and keeps json byte for byte', () => {
    expect(canonicalToken('{"b":1, "a":{"d":2,"c":3}}', col('jsonb'))).toBe(
      '{"a":{"c":3,"d":2},"b":1}',
    );
    expect(canonicalToken('{"b":1, "a":2}', col('json'))).toBe('{"b":1, "a":2}');
    expect(canonicalJson('[3, {"y":1,"x":2}]')).toBe('[3,{"x":2,"y":1}]');
  });

  it('gives a SQLite-side value and its Postgres read-back the same token', () => {
    // What Postgres prints for each, with every type parser set to identity.
    const pairs: [SourceValue, string, TargetColumn][] = [
      [int(1), 't', col('bool')],
      [int(0), 'f', col('bool')],
      [int(9007199254740993n), '9007199254740993', col('int8')],
      [int(4), '4', col('float8')],
      [real(0.1), '0.1', col('float8')],
      [real(-0), '-0', col('float8')],
      [text('{"b":1, "a":2}'), '{"a": 2, "b": 1}', col('jsonb')],
      [blob([0xde, 0xad]), '\\xdead', col('bytea')],
      [text('x'), 'x', col('text')],
    ];
    for (const [src, pgText, c] of pairs) {
      const converted = convertValue(src, c);
      expect(converted.ok).toBe(true);
      if (!converted.ok) continue;
      expect(canonicalToken(fromPg(pgText, c), c)).toEqual(canonicalToken(converted.value, c));
    }
  });

  it('does not depend on row order, and a duplicated row changes the sum', () => {
    const rows: [boolean, string][] = [
      [true, 'a'],
      [false, 'b'],
      [true, 'c'],
    ];
    const c2 = [col('bool'), col('text')];
    const a = new TableChecksum(c2);
    const b = new TableChecksum(c2);
    rows.forEach((r) => a.add(r));
    [...rows].reverse().forEach((r) => b.add(r));
    expect(a.digest()).toBe(b.digest());
    expect(a.digest()).toMatch(/^[0-9a-f]{32}$/);

    const dup = new TableChecksum(c2);
    [...rows, rows[0]!, rows[0]!].forEach((r) => dup.add(r));
    expect(dup.digest()).not.toBe(a.digest());
  });

  it('tells NULL from the empty string and true from "true"', () => {
    expect(rowHash(canonicalRow([null], [col('text')]))).not.toBe(
      rowHash(canonicalRow([''], [col('text')])),
    );
    expect(canonicalRow([true], [col('bool')])).not.toBe(canonicalRow(['true'], [col('text')]));
  });
});

describe('loadOrder', () => {
  const fk = (table: string, refTable: string, deferrable = false): TargetForeignKey => ({
    name: `${table}_${refTable}_fk`,
    table,
    columns: ['x'],
    refTable,
    refColumns: ['id'],
    deferrable,
  });

  it('puts parents first, ignores self-references, and breaks ties by name', () => {
    const r = loadOrder(
      ['audit_log', 'categories', 'products', 'vendors'],
      [fk('audit_log', 'vendors'), fk('products', 'vendors'), fk('categories', 'categories')],
    );
    expect(r).toEqual({
      ok: true,
      order: ['categories', 'vendors', 'audit_log', 'products'],
      deferred: [],
    });
  });

  it('refuses a cycle unless every FK on it is deferrable', () => {
    expect(loadOrder(['a', 'b'], [fk('a', 'b'), fk('b', 'a')])).toEqual({
      ok: false,
      cycle: ['a', 'b'],
    });
    expect(loadOrder(['a', 'b', 'c'], [fk('a', 'b', true), fk('b', 'a', true)])).toEqual({
      ok: true,
      order: ['c', 'a', 'b'],
      deferred: ['a', 'b'],
    });
  });
});

describe('small helpers', () => {
  it('strips CHECK and NOT VALID from a constraint definition', () => {
    expect(checkExpression('CHECK ((rank >= 0))')).toBe('((rank >= 0))');
    expect(checkExpression('CHECK ((a > 1)) NOT VALID')).toBe('((a > 1))');
  });

  it('skips the D1 internal tables', () => {
    expect(isInternalTable('_cf_KV')).toBe(true);
    expect(isInternalTable('d1_migrations')).toBe(true);
    expect(isInternalTable('sqlite_sequence')).toBe(true);
    expect(isInternalTable('audit_log')).toBe(false);
  });

  it('finds invalid UTF-8 by line and byte', () => {
    const buf = Buffer.concat([Buffer.from('ok\nab'), Buffer.from([0xff]), Buffer.from('c\n')]);
    expect(findInvalidUtf8(buf)).toEqual([{ line: 2, column: 3 }]);
    expect(findInvalidUtf8(Buffer.from('café\n'))).toEqual([]);
  });

  it('builds D1 count statements in chunks and reads wrangler --json output back', () => {
    const tables = Array.from({ length: 45 }, (_, i) => `t${i}`);
    const sql = d1CountSql(tables);
    expect(sql.split('\n')).toHaveLength(2);
    expect(sql).toContain('(SELECT count(*) FROM "t0") AS "t0"');
    const json = JSON.stringify([
      { results: [{ t0: 3, t1: 0 }], success: true, meta: {} },
      { results: [{ t40: 7 }], success: true, meta: {} },
    ]);
    expect([...parseD1Counts(`banner line\n${json}`)]).toEqual([
      ['t0', 3],
      ['t1', 0],
      ['t40', 7],
    ]);
  });
});

describe('parseLoadArgs', () => {
  it('needs a subcommand and an export file', () => {
    expect(parseLoadArgs(['--env', 'staging'], '/r')).toMatchObject({ ok: false });
    expect(parseLoadArgs(['load', '--env', 'staging'], '/r')).toEqual({
      ok: false,
      error: '--export <file> is required.',
    });
  });

  it('defaults the role per subcommand and makes load a dry run without --apply', () => {
    const pre = parseLoadArgs(['preflight', '--env', 'staging', '--export', 'x.sql'], '/r');
    expect(pre).toMatchObject({
      ok: true,
      args: { command: 'preflight', role: 'readonly', exportPath: '/r/x.sql', dryRun: false },
    });
    const load = parseLoadArgs(['load', '--env', 'demo', '--export=/abs.sql'], '/r');
    expect(load).toMatchObject({
      ok: true,
      args: { role: 'migrator', dryRun: true, envVar: pgUrlEnvVar('demo', 'migrator') },
    });
    const apply = parseLoadArgs(['load', '--env', 'demo', '--export', 'a', '--apply'], '/r');
    expect(apply).toMatchObject({ ok: true, args: { dryRun: false } });
  });

  it('refuses production without --allow-production, and unknown flags', () => {
    expect(parseLoadArgs(['verify', '--env', 'production', '--export', 'a'], '/r')).toMatchObject({
      ok: false,
    });
    expect(
      parseLoadArgs(['verify', '--env', 'production', '--export', 'a', '--allow-production'], '/r'),
    ).toMatchObject({ ok: true });
    expect(parseLoadArgs(['preflight', '--local', '--export', 'a', '--apply'], '/r')).toMatchObject(
      { ok: false },
    );
    expect(
      parseLoadArgs(['preflight', '--local', '--export', 'a', '--d1-counts', 'c'], '/r'),
    ).toMatchObject({ ok: false });
  });
});
