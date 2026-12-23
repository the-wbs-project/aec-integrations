import { isPlatformBrowser } from '@angular/common';
import { Component, PLATFORM_ID, computed, inject, input, output, signal } from '@angular/core';

import { AecButton } from '../../shared/button/button';

/**
 * One shell command for the operator to paste, with a Copy button (AECI-936,
 * `DESIGN.md` §5 "Operator console").
 *
 * The block holds the command and nothing else: no `#` comment, no `$` prompt and no
 * placeholder (`AGENTS.md` "Commands you hand to the operator"). Say what it does in
 * prose above it. The command wraps instead of scrolling, so no part of it is hidden.
 * It wraps at spaces only, never inside a flag, because a flag broken at its hyphen
 * reads as two. It is selectable by hand when the browser refuses the clipboard.
 *
 * It never runs anything. `label` names what the command does, already localised, and
 * completes the button's accessible name, so two blocks on one screen can be told
 * apart. `announce` carries the outcome to the screen's polite live region.
 *
 * ```html
 * <aec-admin-command-block [command]="c" [label]="'days Dec 8 to Dec 9'" (announce)="say($event)" />
 * ```
 */
@Component({
  selector: 'aec-admin-command-block',
  imports: [AecButton],
  template: `
    <div
      class="flex flex-col items-start gap-3 rounded-control bg-(--surface-sunken) p-3 sm:flex-row"
    >
      <pre
        class="m-0 min-w-0 flex-1 self-center font-mono text-t-13 whitespace-pre-wrap text-(--text-primary)"
      ><code>@for (w of words(); track $index) {<span class="whitespace-nowrap">{{ w }}</span>{{ $last ? '' : ' ' }}}</code></pre>
      <button
        aecButton
        variant="secondary"
        compact
        type="button"
        class="shrink-0"
        [attr.aria-label]="buttonLabel()"
        (click)="copy()"
      >
        @if (copied()) {
          <span i18n="@@admin.command.copied">Copied</span>
        } @else {
          <span i18n="@@admin.command.copy">Copy</span>
        }
      </button>
    </div>
  `,
  styles: [':host { display: block; }'],
})
export class AdminCommandBlock {
  /** The copy action touches `navigator`, which does not exist during SSR. */
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly command = input.required<string>();
  readonly label = input.required<string>();
  readonly announce = output<string>();

  protected readonly words = computed(() => this.command().split(' '));

  /** The command last copied, so a changed `command` drops the "Copied" state. */
  private readonly copiedCommand = signal<string | null>(null);

  protected copied(): boolean {
    return this.copiedCommand() === this.command();
  }

  protected buttonLabel(): string {
    const label = this.label();
    return this.copied()
      ? $localize`:@@admin.command.copiedAria:Copied the command: ${label}:LABEL:`
      : $localize`:@@admin.command.copyAria:Copy the command: ${label}:LABEL:`;
  }

  protected async copy(): Promise<void> {
    const command = this.command();
    if (!this.isBrowser || !navigator.clipboard) {
      this.announce.emit(
        $localize`:@@admin.command.unavailable:This browser will not let us copy. Select the command and copy it by hand.`,
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(command);
      this.copiedCommand.set(command);
      this.announce.emit(
        $localize`:@@admin.command.announceCopied:Copied the command: ${this.label()}:LABEL:`,
      );
    } catch {
      this.copiedCommand.set(null);
      this.announce.emit(
        $localize`:@@admin.command.failed:We could not copy the command. Select it and copy it by hand.`,
      );
    }
  }
}
