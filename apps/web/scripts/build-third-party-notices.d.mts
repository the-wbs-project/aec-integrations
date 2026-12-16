/**
 * Types for `build-third-party-notices.mjs` (AECI-2272).
 *
 * The script stays plain `.mjs` so it runs with bare `node` after `ng build`. This
 * declaration lets `src/third-party-notices.spec.ts` import it under `tsc --noEmit`.
 * Importing the module reads no file and does not call `process.exit`.
 */

export interface LicenseEntry {
  readonly name: string;
  readonly license: string | null;
  readonly text: string;
}

export interface CompleteLicenseEntry {
  readonly name: string;
  readonly license: string;
  readonly text: string;
}

export interface LicenseOverride {
  readonly license?: string;
  readonly textFile?: string;
  /** A copyright line put above the license text when the text lacks it. */
  readonly copyright?: string;
}

export declare const SEPARATOR: string;
export declare const LICENSE_OVERRIDES: Readonly<Record<string, LicenseOverride>>;
export declare const CSS_PACKAGES: readonly string[];

export declare function parseGeneratedLicenses(raw: string): LicenseEntry[];
export declare function repairEntries(
  entries: readonly LicenseEntry[],
  opts?: {
    overrides?: Readonly<Record<string, LicenseOverride>>;
    readOverrideText?: (file: string) => string;
    warn?: (msg: string) => void;
  },
): CompleteLicenseEntry[];
export declare function findPackageDirs(
  name: string,
  roots?: { web: string; repo: string },
): string[];
export declare function appendNotices(
  entries: readonly CompleteLicenseEntry[],
  find?: (name: string) => string[],
): CompleteLicenseEntry[];
export declare function entryFromPackage(
  name: string,
  find?: (name: string) => string[],
): CompleteLicenseEntry;
export declare function formatDate(date: Date): string;
export declare function renderNotices(input: {
  handWritten: string;
  entries: readonly CompleteLicenseEntry[];
  date: Date;
}): string;
