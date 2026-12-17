import { HttpErrorResponse } from '@angular/common/http';
import { Component, InjectionToken, afterNextRender, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import type { AdminOAuthConsentView } from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { CONSOLE_CAPTION_CLASS, CONSOLE_PANEL_CLASS } from '../console/console-table';
import { AdminOAuthApi } from './admin-oauth-api';

type LoadState = 'loading' | 'ready' | 'invalid' | 'failed';

/** Sends the browser back to the MCP client. A token so a test can see the URL. */
export const OAUTH_CONSENT_NAVIGATE = new InjectionToken<(url: string) => void>(
  'OAUTH_CONSENT_NAVIGATE',
  { providedIn: 'root', factory: () => (url: string) => window.location.assign(url) },
);

/**
 * `/admin/oauth/consent/:handle` (AECI-2574, ADR 0064): an admin approves or denies an
 * MCP client's sign-in to the admin MCP server. The admin shell's resolver is the gate,
 * so only an admin reaches this page. Approving lets the app act as this admin through
 * the server's tools until the grant ends 24 hours later.
 *
 * The client's name is chosen by the client, so the page shows where the tokens go as
 * the fact to check, and warns when that is a program on this computer.
 */
@Component({
  selector: 'aec-admin-oauth-consent',
  imports: [AecButton],
  templateUrl: './oauth-consent.html',
})
export class AdminOAuthConsent {
  private readonly api = inject(AdminOAuthApi);
  private readonly route = inject(ActivatedRoute);
  private readonly navigate = inject(OAUTH_CONSENT_NAVIGATE);

  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;

  protected readonly state = signal<LoadState>('loading');
  protected readonly view = signal<AdminOAuthConsentView | null>(null);
  protected readonly busy = signal(false);
  protected readonly decideFailed = signal(false);
  protected readonly liveMessage = signal('');

  private readonly handle = this.route.snapshot.paramMap.get('handle') ?? '';

  constructor() {
    afterNextRender(() => void this.load());
  }

  private async load(): Promise<void> {
    if (!this.handle) {
      this.state.set('invalid');
      return;
    }
    try {
      this.view.set(await this.api.view(this.handle));
      this.state.set('ready');
    } catch (error) {
      this.state.set(isInvalidConsent(error) ? 'invalid' : 'failed');
    }
  }

  protected retry(): void {
    this.state.set('loading');
    void this.load();
  }

  protected async decide(decision: 'approve' | 'deny'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.decideFailed.set(false);
    try {
      const { redirect_to } = await this.api.decide({ handle: this.handle, decision });
      this.liveMessage.set(
        decision === 'approve'
          ? $localize`:@@admin.oauthConsent.approved:Approved. Returning you to the app.`
          : $localize`:@@admin.oauthConsent.denied:Denied. Returning you to the app.`,
      );
      this.navigate(redirect_to);
    } catch (error) {
      if (isInvalidConsent(error)) this.state.set('invalid');
      else this.decideFailed.set(true);
      this.busy.set(false);
    }
  }
}

function isInvalidConsent(error: unknown): boolean {
  return (
    error instanceof HttpErrorResponse &&
    (error.error as { error?: { code?: string } } | null)?.error?.code === 'OAUTH_CONSENT_INVALID'
  );
}
