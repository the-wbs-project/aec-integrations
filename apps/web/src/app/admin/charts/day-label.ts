import { dayKeyParts } from './format';

/** Short month names. Authored here rather than via `DatePipe` because the axis
 *  labels a `YYYY-MM-DD` bucket key, which is not an instant and must never be
 *  put through a timezone-aware formatter. */
const MONTHS: readonly string[] = [
  $localize`:@@admin.traffic.month.jan:Jan`,
  $localize`:@@admin.traffic.month.feb:Feb`,
  $localize`:@@admin.traffic.month.mar:Mar`,
  $localize`:@@admin.traffic.month.apr:Apr`,
  $localize`:@@admin.traffic.month.may:May`,
  $localize`:@@admin.traffic.month.jun:Jun`,
  $localize`:@@admin.traffic.month.jul:Jul`,
  $localize`:@@admin.traffic.month.aug:Aug`,
  $localize`:@@admin.traffic.month.sep:Sep`,
  $localize`:@@admin.traffic.month.oct:Oct`,
  $localize`:@@admin.traffic.month.nov:Nov`,
  $localize`:@@admin.traffic.month.dec:Dec`,
];

/** A chart's short day label for a `YYYY-MM-DD` UTC bucket key: `5 Aug`. */
export function dayLabel(key: string): string {
  const parts = dayKeyParts(key);
  return parts ? `${parts.day} ${MONTHS[parts.month - 1]}` : key;
}
