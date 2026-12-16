/**
 * The `GrantableAccount` brand cannot be forged (AECI-2405, plan P3).
 *
 * The three seat builders take a `GrantableAccount`, so a new grant path cannot write a
 * seat without passing the sign-in check. That only holds while nothing but
 * `assertGrantableAccount` mints one. This is a source scan, because the type system
 * cannot stop a cast:
 *
 *  - the brand symbol (`grantableBrand`) appears in `lib/authz.ts` alone;
 *  - no non-spec code casts to the type (`as GrantableAccount`,
 *    `as unknown as GrantableAccount`, `<GrantableAccount>x`), except the mint in
 *    `lib/authz.ts` and the test factory in `lib/grantable-account.testing.ts`;
 *  - no non-spec code passes a builder an `account:` silenced with `as never` /
 *    `as any` / `<any>`;
 *  - only specs import `grantable-account.testing`.
 *
 * It scans `src/` and `scripts/`: an ops script is code that could compose a builder.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/** Vitest runs with cwd = apps/api. Paths below are relative to it. */
const ROOT = process.cwd();
const SCANNED = ['src', 'scripts'];

const MINT = 'src/lib/authz.ts';
const TEST_FACTORY = 'src/lib/grantable-account.testing.ts';

function codeFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') codeFiles(full, acc);
    } else if (/\.(ts|mts|mjs)$/.test(entry.name)) acc.push(relative(ROOT, full));
  }
  return acc;
}

const isSpec = (file: string) => /\.(spec|test)\.(ts|mts|mjs)$/.test(file);
const FILES = SCANNED.flatMap((dir) => codeFiles(join(ROOT, dir))).map((file) => ({
  file,
  source: readFileSync(join(ROOT, file), 'utf8'),
}));

/** `as GrantableAccount`, `as unknown as GrantableAccount`, or an angle-bracket cast.
 *  The angle form must not follow an identifier, so `Promise<GrantableAccount>` and
 *  `fn<GrantableAccount>()` are generics, not casts. */
const CAST = /\bas\s+(unknown\s+as\s+)?GrantableAccount\b|(?<![\w$.\]>)])<\s*GrantableAccount\s*>/;
/** A builder's `account:` argument silenced past the type check. */
const SILENCED_ACCOUNT = /\baccount\s*:\s*(<\s*(never|any)\s*>|[^,\n]*\bas\s+(never|any)\b)/;
const BRAND = /\bgrantableBrand\b/;
const TESTING_IMPORT = /from\s+['"][^'"]*grantable-account\.testing['"]/;

describe('GrantableAccount is minted only by assertGrantableAccount', () => {
  it('finds the scan inputs', () => {
    expect(FILES.find((f) => f.file === MINT)?.source).toMatch(BRAND);
    expect(FILES.some((f) => f.file.startsWith('scripts/'))).toBe(true);
    expect(FILES.find((f) => f.file === TEST_FACTORY)?.source).toMatch(CAST);
  });

  it('keeps the brand symbol inside lib/authz.ts', () => {
    const offenders = FILES.filter(
      (f) => f.file !== MINT && !isSpec(f.file) && BRAND.test(f.source),
    ).map((f) => f.file);
    expect(offenders).toEqual([]);
  });

  it('allows no cast to GrantableAccount in non-spec code', () => {
    const offenders = FILES.filter(
      (f) => f.file !== MINT && f.file !== TEST_FACTORY && !isSpec(f.file) && CAST.test(f.source),
    ).map((f) => f.file);
    expect(offenders).toEqual([]);
  });

  it('allows no silenced account argument in non-spec code', () => {
    const offenders = FILES.filter((f) => !isSpec(f.file) && SILENCED_ACCOUNT.test(f.source)).map(
      (f) => f.file,
    );
    expect(offenders).toEqual([]);
  });

  it('lets only specs import the test factory', () => {
    const offenders = FILES.filter((f) => !isSpec(f.file) && TESTING_IMPORT.test(f.source)).map(
      (f) => f.file,
    );
    expect(offenders).toEqual([]);
  });

  it('flags the forgeries it exists to catch', () => {
    expect(CAST.test('const a = { userId } as GrantableAccount;')).toBe(true);
    expect(CAST.test('const a = x as unknown as GrantableAccount;')).toBe(true);
    expect(CAST.test('const a = <GrantableAccount>{ userId };')).toBe(true);
    expect(CAST.test('f(<GrantableAccount>(x as unknown));')).toBe(true);
    expect(CAST.test('): Promise<GrantableAccount> {')).toBe(false);
    expect(CAST.test('const xs: Array<GrantableAccount> = [];')).toBe(false);
    expect(CAST.test('const g = make<GrantableAccount>();')).toBe(false);
    expect(SILENCED_ACCOUNT.test('grantSeatStatements(db, { account: { userId } as never,')).toBe(
      true,
    );
    expect(SILENCED_ACCOUNT.test('  account: x as any,')).toBe(true);
    expect(SILENCED_ACCOUNT.test('  account: <any>x,')).toBe(true);
    expect(SILENCED_ACCOUNT.test('  account: grantable,')).toBe(false);
    expect(SILENCED_ACCOUNT.test('  account: grantableForTest(id),')).toBe(false);
    expect(
      TESTING_IMPORT.test("import { grantableForTest } from './grantable-account.testing';"),
    ).toBe(true);
  });
});
