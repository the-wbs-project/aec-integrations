import { Injectable, signal } from '@angular/core';

/**
 * The page's one polite live region (AECI-941). Every part of the page hands its
 * sentence here ("Showing 35 of 100 products"), so a screen reader hears one voice,
 * not a region per table. Provided by `<aec-performance-page>`, so each mount has its own.
 */
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- one per page mount, provided by `aec-performance-page`
@Injectable()
export class PerformanceLive {
  readonly message = signal('');
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Clear first, then set, so the same sentence twice is still read twice. */
  announce(text: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.message.set('');
    this.timer = setTimeout(() => {
      this.timer = null;
      this.message.set(text);
    }, 50);
  }
}
