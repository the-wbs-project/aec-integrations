/**
 * Order-independent table checksum for pg-load verify (AECI-2641, DRAFT, AECI-2594).
 *
 * Each row becomes one canonical serialisation: a JSON array of `canonicalToken` values in
 * the target's column order. Its SHA-256 is cut to 128 bits and added into the table's sum
 * modulo 2^128. Addition does not care about row order, and unlike XOR a duplicated row
 * does not cancel itself out. Both sides compute it in this process from values converted
 * to the same shape, so the SQLite export and Postgres produce the same digest when, and
 * only when, they hold the same rows.
 */
import { createHash } from 'node:crypto';

import { canonicalToken, type Converted, type TargetColumn } from './convert';

const MOD = 1n << 128n;

/** The canonical serialisation of one row. Exported for the unit tests. */
export function canonicalRow(values: readonly Converted[], cols: readonly TargetColumn[]): string {
  return JSON.stringify(values.map((v, i) => canonicalToken(v, cols[i]!)));
}

/** The 128-bit hash of one canonical row. */
export function rowHash(serialised: string): bigint {
  const digest = createHash('sha256').update(serialised, 'utf8').digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  return view.getBigUint64(0) * (1n << 64n) + view.getBigUint64(8);
}

export class TableChecksum {
  private sum = 0n;
  count = 0;

  constructor(private readonly cols: readonly TargetColumn[]) {}

  add(values: readonly Converted[]): void {
    this.sum = (this.sum + rowHash(canonicalRow(values, this.cols))) % MOD;
    this.count++;
  }

  /** 32 hex digits. */
  digest(): string {
    return this.sum.toString(16).padStart(32, '0');
  }
}
