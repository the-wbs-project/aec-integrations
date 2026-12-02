import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { stripComments } from './guard-allowlists/shrink-only.harness';

/**
 * AECI-2015: every field error takes `FIELD_ERROR_CLASS`
 * (`shared/form-field/form-field-classes.ts`), so the error look is set in one place.
 * AECI-1984 moved 20 components onto it. The mailing list signup and `/updates` kept a
 * hand copy until AECI-2015. This guard fails when `aec-field-error`, the class that
 * draws the icon, is written out anywhere in `src/app` but the constant's own file. A
 * hand copy would carry it, so a new one cannot drift from the shared look unseen.
 *
 * It reads every `.ts` and `.html` file in `src/app` except specs, with comments blanked.
 */

const SRC_DIR = dirname(fileURLToPath(import.meta.url)); // apps/web/src
const APP_DIR = join(SRC_DIR, 'app');
const HOME = 'shared/form-field/form-field-classes.ts';

function appSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|html)$/.test(name) && !name.endsWith('.spec.ts')) out.push(path);
    }
  };
  walk(APP_DIR);
  return out;
}

describe('field error class (AECI-2015)', () => {
  const files = appSources();

  it('reads the app sources and finds the constant', () => {
    expect(files.length).toBeGreaterThan(100);
    const home = readFileSync(join(APP_DIR, HOME), 'utf8');
    expect(home).toMatch(/export const FIELD_ERROR_CLASS =\s*'aec-field-error /);
  });

  it('writes `aec-field-error` out only in the constant, never as a hand copy', () => {
    const offenders = files
      .map((path) => relative(APP_DIR, path).split('\\').join('/'))
      .filter((rel) => rel !== HOME)
      .filter((rel) =>
        stripComments(readFileSync(join(APP_DIR, rel), 'utf8')).includes('aec-field-error'),
      );
    expect(offenders).toEqual([]);
  });
});
