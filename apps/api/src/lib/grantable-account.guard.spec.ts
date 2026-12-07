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
 *    `as unknown as GrantableAccount`), except the mint in `lib/authz.ts` and the test
 *    factory in `lib/grantable-account.testing.ts`;
 *  - only specs import `grantable-account.testing`.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/** Vitest runs with cwd = apps/api. */
const SRC = join(process.cwd(), 'src');

const MINT = 'lib/authz.ts';
const TEST_FACTORY = 'lib/grantable-account.testing.ts';

function tsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(full, acc);
    else if (entry.name.endsWith('.ts')) acc.push(relative(SRC, full));
  }
  return acc;
}

const isSpec = (file: string) => file.endsWith('.spec.ts');
const FILES = tsFiles(SRC).map((file) => ({ file, source: readFileSync(join(SRC, file), 'utf8') }));

const CAST = /\bas\s+(unknown\s+as\s+)?GrantableAccount\b/;
const BRAND = /\bgrantableBrand\b/;
const TESTING_IMPORT = /from\s+['"][^'"]*grantable-account\.testing['"]/;

describe('GrantableAccount is minted only by assertGrantableAccount', () => {
  it('finds the scan inputs', () => {
    expect(FILES.find((f) => f.file === MINT)?.source).toMatch(BRAND);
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

  it('lets only specs import the test factory', () => {
    const offenders = FILES.filter((f) => !isSpec(f.file) && TESTING_IMPORT.test(f.source)).map(
      (f) => f.file,
    );
    expect(offenders).toEqual([]);
  });

  it('flags the forgeries it exists to catch', () => {
    expect(CAST.test('const a = { userId } as GrantableAccount;')).toBe(true);
    expect(CAST.test('const a = x as unknown as GrantableAccount;')).toBe(true);
    expect(
      TESTING_IMPORT.test("import { grantableForTest } from './grantable-account.testing';"),
    ).toBe(true);
  });
});
