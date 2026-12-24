import { VendorPortalAnnouncer } from '../vendor-announcer';
import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import {
  PRODUCT_SUMMARY_MAX,
  UpdateVendorProductSchema,
  hiddenField,
  normalizeSummary,
  lockedField,
  type HiddenField,
  type LockedField,
  type UpdateVendorProductInput,
  type VendorProduct,
} from '@aeci/shared';
import { PRODUCT_FIELD_CAPABILITIES } from '@aeci/shared/entitlements';

import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { VendorHiddenNote } from './vendor-hidden-note';
import { VendorLockedNote } from './vendor-locked-note';
import { VendorLogoField, type SaveLogo } from './vendor-logo-field';
import { RequestTrigger } from '../../requests/request-trigger';
import { VendorApi } from '../vendor-api';
import { VendorPortalStore } from '../vendor-portal-store';
import { productCan } from '../vendor-capabilities';
import { isReplayedEvent } from '../../core/event-replay';
import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import {
  FIELD_ERROR_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import { AecIcon } from '../../shared/icon/icon';
import {
  PORTAL_FIELD_CLASS,
  PORTAL_FORM_CLASS,
  PORTAL_FORM_GRID_CLASS,
  PORTAL_FORM_SPAN_CLASS,
  PORTAL_SAVE_BAR_CLASS,
  PORTAL_SAVE_BUTTON_CLASS,
  PORTAL_SAVE_STATUS_CLASS,
} from '../shared/portal-form';

type ProductTextKey =
  | 'summary'
  | 'description'
  | 'website'
  | 'tool_integrations_url'
  | 'api_docs_url'
  | 'logo_url';
type Control = 'url' | 'textarea' | 'line';

interface FieldConfig {
  readonly key: ProductTextKey;
  readonly label: string;
  readonly control: Control;
  /** A line under the label that says what the field is for. */
  readonly hint?: string;
}

/**
 * Edit-owned-product form for the vendor dashboard (AECI-522), backed by
 * `PATCH /api/vendor/products/:id` (AECI-520). Renders the vendor-editable
 * allow-list only — `name`/`slug` are AECi-owned (a rename breaks the URL, the
 * Algolia record, and every inbound link, so it stays a correction request) and
 * are shown read-only with a hint.
 *
 * Validation is the shared `UpdateVendorProductSchema` (single source of truth,
 * client + server); only changed fields are sent (the endpoint requires ≥1). The
 * PATCH echo re-seeds the baseline so the form settles clean. The confirmation
 * must NOT promise instant search — edits reach Algolia on the nightly sync
 * (≤24h) while SSR repaints immediately (AECI-529).
 *
 * ── TAXONOMY LIVES ELSEWHERE (AECI-994) ─────────────────────────────────────
 * This form is the product Profile tab only. Each taxonomy facet, and the "How
 * teams use it" points that hang off Audiences and Phases, is edited on its own
 * tab by `vendor-product-facet-editor.ts`, which owns its own dirty-diff and Save.
 *
 * ── PER-FIELD GATES (AECI-1214) ─────────────────────────────────────────────
 * Each field is gated by its own capability on THIS product's plan, read with
 * `productCan` from `PRODUCT_FIELD_CAPABILITIES` — the same table the server's
 * field gate reads. On the Free plan summary, description, website and logo are editable
 * and the two doc URLs are `readonly` (never `disabled`, so the value stays in
 * the accessibility tree). A locked field is never sent: the server refuses a
 * request naming one WHOLE. Since AECI-1218 each locked field carries a visible
 * reason under its label, tied to the control with `aria-describedby`, and one
 * notice above the fields names them all (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.18).
 *
 * ── UNSAVED EDITS vs. REVALIDATION (AECI-628) ───────────────────────────────
 * Same contract as `vendor-profile-form.ts`: the baseline re-seeds from the input so a clean form tracks the server,
 * and while `hasChanges()` is true the form registers with
 * {@link VendorPortalStore.markDirty} so a fresh `me` payload is stashed rather
 * than applied. The registration is keyed by PRODUCT ID, because the section
 * renders one of these per owned product and a clean sibling must not be able to
 * cancel a dirty one's protection.
 */
@Component({
  selector: 'aec-vendor-product-form',
  imports: [
    AecButton,
    AecCard,
    AecIcon,
    VendorLogoField,
    RequestTrigger,
    NewTabIcon,
    VendorHiddenNote,
    VendorLockedNote,
  ],
  template: `
    <div class="space-y-4">
      <!-- Read-only identity: rename is a correction request, not a vendor edit. -->
      <div [class]="noteClass">
        <div class="font-display text-t-20 text-(--text-primary)">{{ product().name }}</div>
        <p class="mt-1 text-xs text-(--text-secondary)">
          <span class="font-mono">/{{ product().slug }}</span>
        </p>
        <!--
          AECI-967 (section 6.9). The sentence named the action and gave no way
          to take it. The anchor opens the shared correction drawer in place
          (aecRequestTrigger); its href is the no-JS fallback and carries
          the new-tab treatment because that path really does navigate, and
          this form's unsaved state has no CanDeactivate guard behind it.

          The i18n stays on the <p>: Angular extracts the anchor as a
          placeholder, so the sentence remains ONE translatable message. No
          bodyPrefill: a correction already carries (target_type, slug), so
          there is no context here the request does not already have.
        -->
        <p
          class="mt-2 max-w-[52ch] text-xs leading-relaxed text-(--text-secondary)"
          i18n="@@vendor.product.renameHint"
        >
          To change the product name,
          <a
            aecRequestTrigger
            [entity]="'product'"
            [kind]="'correction'"
            [slug]="product().slug"
            [href]="'/products/' + product().slug + '/correction'"
            target="_blank"
            rel="noopener"
            class="text-(--accent-primary) underline underline-offset-2"
            >file a correction request
            <span class="inline-flex align-middle"><aec-new-tab-icon /></span></a
          >. Renaming would break its links and search entry.
        </p>
      </div>

      @if (updatedElsewhere()) {
        <div [class]="noteClass + ' flex flex-wrap items-center gap-3'">
          <p class="text-sm text-(--text-primary)" i18n="@@vendor.product.updatedElsewhere">
            This product changed somewhere else while you were editing. Your unsaved changes are
            still here.
          </p>
          <button
            aecButton
            variant="secondary"
            compact
            type="button"
            (click)="reloadSection()"
            i18n="@@vendor.product.reloadSection"
          >
            Reload this section
          </button>
        </div>
      }

      @if (!canEdit()) {
        <!--
          AECI-1218. Every known plan edits the description, website and logo
          (section 13.3), so this shows only for a plan block that holds none
          of the product capabilities, which the server does not serve today.
        -->
        <div [class]="noteClass">
          <p
            class="max-w-[52ch] text-sm leading-relaxed text-(--text-secondary)"
            i18n="@@vendor.product.readOnly"
          >
            This seat cannot edit this product right now. The product stays published exactly as it
            is, and everything on record is here to read.
          </p>
        </div>
      } @else if (lockedLabels().length > 0) {
        <!--
          AECI-1218 (STAGE_2_VENDOR_PORTAL_SPEC.md section 6.18): the Managed-only
          fields stay visible and readonly, each with its own reason below it.
          This line says once, up front, which ones and why.
        -->
        <div [class]="noteClass + ' flex items-start gap-3'" data-testid="product-locked-notice">
          <span class="flex shrink-0 text-(--text-secondary)"
            ><aec-icon name="lock" decorative [size]="4"
          /></span>
          <div class="max-w-[52ch] text-sm leading-relaxed">
            <p class="font-semibold text-(--text-primary)">{{ lockedNotice() }}</p>
            <p class="mt-1 text-(--text-secondary)" i18n="@@vendor.product.locked.correction">
              Spot something wrong in one of them?
              <a
                aecRequestTrigger
                [entity]="'product'"
                [kind]="'correction'"
                [slug]="product().slug"
                [href]="'/products/' + product().slug + '/correction'"
                target="_blank"
                rel="noopener"
                class="text-(--accent-primary) underline underline-offset-2"
                >Request a correction
                <span class="inline-flex align-middle"><aec-new-tab-icon /></span
              ></a>
              and we fix it.
            </p>
          </div>
        </div>
      }

      <!--
        AECI-1810: the portal form card (vendor/shared/portal-form.ts). Two columns
        from 768px. The order: logo, summary (AECI-2198), description, then
        website and the integrations page URL side by side, then the API documentation URL.
      -->
      <form
        aecCard
        phoneFlush
        method="dialog"
        novalidate
        [class]="formClass + ' p-6 md:p-8'"
        (submit)="onFormSubmit($event)"
      >
        <div [class]="gridClass">
          <!-- The logo saves from its own dialog, so it is not part of this form's diff. -->
          <aec-vendor-logo-field
            [class]="spanClass"
            [fieldId]="fieldId('logo_url')"
            [logoUrl]="product().logo_url"
            [canEdit]="editable()['logo_url']"
            [save]="saveLogo"
            (announce)="announcer.announce($event)"
          />

          @for (cfg of formFields; track cfg.key) {
            <div [class]="cfg.control === 'url' ? fieldClass : wideFieldClass">
              <label [for]="fieldId(cfg.key)" [class]="labelClass">{{ cfg.label }}</label>
              <!--
                AECI-2198: a field's hint sits under its label, above the control. Only the
                summary has one, and it spans both columns, so no row misaligns.
              -->
              @if (cfg.hint) {
                <p [id]="fieldId(cfg.key) + '-hint'" class="text-xs text-(--text-secondary)">
                  {{ cfg.hint }}
                </p>
              }
              @if (cfg.control === 'textarea') {
                <textarea
                  [id]="fieldId(cfg.key)"
                  rows="4"
                  [value]="model()[cfg.key]"
                  [readOnly]="!editable()[cfg.key] || !!aeciLock(cfg.key)"
                  (input)="onInput(cfg.key, $event)"
                  [attr.aria-invalid]="fieldErrors()[cfg.key] ? 'true' : null"
                  [attr.aria-describedby]="describedBy(cfg.key)"
                  [class]="inputClass"
                ></textarea>
              } @else if (cfg.control === 'line') {
                <!--
                  AECI-2198: one line. No maxlength, so a pasted value is never cut
                  silently: the count says how far over it is, and Save waits.
                -->
                <input
                  [id]="fieldId(cfg.key)"
                  type="text"
                  [value]="model()[cfg.key]"
                  [readOnly]="!editable()[cfg.key] || !!aeciLock(cfg.key)"
                  (input)="onInput(cfg.key, $event)"
                  [attr.aria-invalid]="fieldErrors()[cfg.key] ? 'true' : null"
                  [attr.aria-describedby]="describedBy(cfg.key)"
                  [class]="inputClass"
                />
                <p
                  [id]="fieldId(cfg.key) + '-count'"
                  class="text-xs text-(--text-secondary)"
                  data-testid="summary-count"
                >
                  {{ summaryCount() }}
                </p>
              } @else {
                <input
                  [id]="fieldId(cfg.key)"
                  type="url"
                  [value]="model()[cfg.key]"
                  [readOnly]="!editable()[cfg.key] || !!aeciLock(cfg.key)"
                  (input)="onInput(cfg.key, $event)"
                  [attr.aria-invalid]="fieldErrors()[cfg.key] ? 'true' : null"
                  [attr.aria-describedby]="describedBy(cfg.key)"
                  [class]="inputClass"
                />
              }
              @if (!editable()[cfg.key]) {
                <!--
                  AECI-1218: the locked field's reason, visible and tied to the
                  control with aria-describedby so a screen reader reads it too. It sits
                  below the control so locked and editable inputs line up across a row.
                -->
                <p
                  [id]="fieldId(cfg.key) + '-locked'"
                  class="flex items-center gap-2 text-xs text-(--text-secondary)"
                  data-testid="locked-reason"
                >
                  <aec-icon name="lock" decorative [size]="3.5" />
                  <span i18n="@@vendor.product.locked.reason"
                    >Part of Managed for this product. The current value stays published.</span
                  >
                </p>
              }
              @if (aeciLock(cfg.key); as lock) {
                <div [class]="lockRowClass">
                  <aec-icon name="lock" decorative [size]="4" />
                  <aec-vendor-locked-note
                    class="min-w-0 flex-1"
                    [lock]="lock"
                    [noteId]="fieldId(cfg.key) + '-aeci'"
                  />
                </div>
              }
              @if (aeciHide(cfg.key); as hide) {
                <aec-vendor-hidden-note [hide]="hide" [noteId]="fieldId(cfg.key) + '-hidden'" />
              }
              @if (fieldErrors()[cfg.key]; as err) {
                <p [id]="fieldId(cfg.key) + '-error'" [class]="errorClass" role="alert">
                  {{ err }}
                </p>
              }
            </div>
          }
        </div>

        <!--
          AECI-1810: the sticky save bar. The status line is plain text: the result
          is announced through the portal's one live region (VendorPortalAnnouncer).
          A refused save stays role="alert".
        -->
        @if (canEdit() || saved() || saveLocked() || saveError()) {
          <div [class]="saveBarClass">
            <div [class]="saveStatusClass">
              @if (saved()) {
                <p class="font-semibold text-(--accent-primary)">{{ savedMessage }}</p>
              } @else if (saveLocked()) {
                <p
                  class="font-semibold text-(--text-primary)"
                  role="alert"
                  i18n="@@vendor.product.saveLocked"
                >
                  AEC Integrations has locked a field you changed, so nothing was saved. Reload this
                  section to see the locked value.
                </p>
              } @else if (saveError()) {
                <p
                  class="font-semibold text-(--text-primary)"
                  role="alert"
                  i18n="@@vendor.product.saveError"
                >
                  Something went wrong saving your changes. Please try again.
                </p>
              }
            </div>
            @if (canEdit()) {
              <button aecButton type="submit" [disabled]="saveDisabled()" [class]="saveButtonClass">
                @if (saving()) {
                  <span i18n="@@vendor.product.saving">Saving…</span>
                } @else {
                  <span i18n="@@vendor.product.save">Save changes</span>
                }
              </button>
            }
          </div>
        }
      </form>
    </div>
  `,
  styles: [':host { display: block; }'],
})
export class VendorProductForm {
  /** A field's inline error: the shared recipe (AECI-1984). */
  protected readonly errorClass = FIELD_ERROR_CLASS;
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly destroyRef = inject(DestroyRef);

  readonly product = input.required<VendorProduct>();

  /** Field → may this product's plan edit it (AECI-1214, §13.3). */
  protected readonly editable = computed<Record<ProductTextKey, boolean>>(() => {
    const product = this.product();
    const out = {} as Record<ProductTextKey, boolean>;
    for (const cfg of this.textFields) {
      out[cfg.key] = productCan(product, PRODUCT_FIELD_CAPABILITIES[cfg.key]);
    }
    return out;
  });
  /** The labels of the fields this product's plan locks, in form order. */
  protected readonly lockedLabels = computed(() =>
    this.textFields.filter((cfg) => !this.editable()[cfg.key]).map((cfg) => cfg.label),
  );

  /** One sentence naming the locked fields (AECI-1218, §6.18). */
  protected readonly lockedNotice = computed(() => {
    const labels = this.lockedLabels();
    const fields =
      labels.length <= 1
        ? labels.join('')
        : $localize`:@@vendor.product.locked.list:${labels.slice(0, -1).join(', ')}:HEAD: and ${labels[labels.length - 1]}:LAST:`;
    return $localize`:@@vendor.product.locked.notice:Editing the ${fields}:FIELDS: needs Managed for this product.`;
  });

  /** The control's descriptions: its locked reason and its error, when shown. */
  protected describedBy(key: ProductTextKey): string | null {
    const ids: string[] = [];
    if (this.textFields.some((cfg) => cfg.key === key && cfg.hint)) {
      ids.push(`${this.fieldId(key)}-hint`);
    }
    if (key === 'summary') ids.push(`${this.fieldId(key)}-count`);
    if (!this.editable()[key]) ids.push(`${this.fieldId(key)}-locked`);
    if (this.aeciLock(key)) ids.push(`${this.fieldId(key)}-aeci`);
    if (this.aeciHide(key)) ids.push(`${this.fieldId(key)}-hidden`);
    if (this.fieldErrors()[key]) ids.push(`${this.fieldId(key)}-error`);
    return ids.length > 0 ? ids.join(' ') : null;
  }

  /**
   * AECI-1237 (§11d.5): AECi's lock on a field, when it corrected one. A separate
   * axis from `editable`, which is the plan: a plan lock says "needs Managed", an AECi
   * lock says who set the value and why.
   */
  protected aeciLock(key: string): LockedField | undefined {
    return lockedField(this.product().locked_fields, key);
  }

  /**
   * AECI-1238 (§11d.7): AECi's hide on a field while it checks it. The field stays
   * editable, on the plan's own terms: a save that changes it ends the hide.
   */
  protected aeciHide(key: string): HiddenField | undefined {
    return hiddenField(this.product().hidden_fields, key);
  }

  /** Any field editable: drives the Save button and the read-only notice. */
  protected readonly canEdit = computed(() => Object.values(this.editable()).some(Boolean));

  protected readonly textFields: readonly FieldConfig[] = [
    {
      key: 'summary',
      control: 'line',
      label: $localize`:@@vendor.product.field.summary:Summary`,
      hint: $localize`:@@vendor.product.field.summary.hint:One sentence shown under the product name. Up to 155 characters.`,
    },
    {
      key: 'description',
      control: 'textarea',
      label: $localize`:@@vendor.product.field.description:Description`,
    },
    { key: 'website', control: 'url', label: $localize`:@@vendor.product.field.website:Website` },
    {
      key: 'tool_integrations_url',
      control: 'url',
      label: $localize`:@@vendor.product.field.integrationsUrl:Integrations page URL`,
    },
    {
      key: 'api_docs_url',
      control: 'url',
      label: $localize`:@@vendor.product.field.apiDocsUrl:API documentation URL`,
    },
    { key: 'logo_url', control: 'url', label: $localize`:@@vendor.product.field.logo:Logo` },
  ];
  /** The fields this form renders and diffs. The logo is in {@link textFields} for
   *  the plan gate and the locked notice only: it saves from its own dialog. */
  protected readonly formFields = this.textFields.filter((cfg) => cfg.key !== 'logo_url');

  private readonly baseline = signal<VendorProduct | null>(null);
  protected readonly model = signal<Record<string, string>>({});

  protected readonly announcer = inject(VendorPortalAnnouncer);
  protected readonly saving = signal(false);
  protected readonly saved = signal(false);
  protected readonly saveError = signal(false);
  /** AECI-1237: the save was refused with `409 FIELD_LOCKED_BY_AECI`. */
  protected readonly saveLocked = signal(false);

  /** The save result, shown in the bar as plain text and announced through the
   *  portal's one live region (AECI-1810). Same message id and text as before. */
  protected readonly savedMessage = $localize`:@@vendor.product.saved:Product updated. Your listing shows the change now. Search on AEC Integrations updates within a day. Google and other search engines update on their own schedule.`;

  // AECI-1810: the portal form layout (vendor/shared/portal-form.ts) and the shared
  // field recipe (shared/form-field/form-field-classes.ts).
  protected readonly formClass = PORTAL_FORM_CLASS;
  protected readonly gridClass = PORTAL_FORM_GRID_CLASS;
  protected readonly spanClass = PORTAL_FORM_SPAN_CLASS;
  protected readonly fieldClass = PORTAL_FIELD_CLASS;
  protected readonly wideFieldClass = `${PORTAL_FIELD_CLASS} ${PORTAL_FORM_SPAN_CLASS}`;
  protected readonly saveBarClass = PORTAL_SAVE_BAR_CLASS;
  protected readonly saveStatusClass = PORTAL_SAVE_STATUS_CLASS;
  protected readonly saveButtonClass = PORTAL_SAVE_BUTTON_CLASS;
  protected readonly labelClass = FIELD_LABEL_CLASS;
  /**
   * The shared field recipe. A read-only field (a plan lock or an AECi lock) sits on
   * the sunken surface. The `read-only:` variant sorts after the recipe's
   * `bg-(--surface-base)`, so it wins whenever the control is read-only, and only then.
   */
  protected readonly inputClass = `${FIELD_INPUT_CLASS} read-only:bg-(--surface-sunken)`;
  /** A note above the form card: the sunken surface, the panel radius. */
  protected readonly noteClass =
    'rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4';
  /** An AECi lock under its field: the lock glyph beside the reason. */
  protected readonly lockRowClass = 'flex items-start gap-2 text-(--text-primary)';

  /** AECI-2198: the summary's length as it will be saved, one line. */
  private readonly summaryLength = computed(
    () => normalizeSummary(this.model()['summary'])?.length ?? 0,
  );

  /** "{n} of 155 characters", under the summary. */
  protected readonly summaryCount = computed(() => {
    const count = this.summaryLength();
    const max = PRODUCT_SUMMARY_MAX;
    return $localize`:@@vendor.product.field.summary.count:${count}:COUNT: of ${max}:MAX: characters`;
  });

  protected readonly fieldErrors = computed<Record<string, string | null>>(() => {
    const m = this.model();
    const out: Record<string, string | null> = {};
    for (const cfg of this.formFields) {
      const raw = (m[cfg.key] ?? '').trim();
      if (raw === '') {
        out[cfg.key] = null;
        continue;
      }
      if (cfg.key === 'summary') {
        const max = PRODUCT_SUMMARY_MAX;
        out[cfg.key] =
          this.summaryLength() > max
            ? $localize`:@@vendor.product.error.summaryTooLong:Keep the summary to ${max}:MAX: characters or fewer.`
            : null;
        continue;
      }
      const res = UpdateVendorProductSchema.safeParse({ [cfg.key]: raw });
      out[cfg.key] =
        cfg.control === 'url' && !res.success
          ? $localize`:@@vendor.product.error.url:Enter a URL starting with http:// or https://`
          : res.success
            ? null
            : $localize`:@@vendor.product.error.tooLong:This value is too long.`;
    }
    return out;
  });

  /**
   * The submit button's payload: the text fields. Facets and "How teams use it"
   * are PATCHed by `vendor-product-facet-editor.ts` on their own tabs.
   */
  protected readonly diff = computed<UpdateVendorProductInput>(() => {
    const base = this.baseline();
    const out: Record<string, unknown> = {};
    if (!base) return out as UpdateVendorProductInput;
    const m = this.model();
    const editable = this.editable();
    for (const cfg of this.formFields) {
      // A locked field is never sent, even if trimming made it look changed: the
      // server refuses the whole request when it names one.
      if (!editable[cfg.key]) continue;
      const raw = (m[cfg.key] ?? '').trim();
      // AECI-2198: the summary is compared as the server will store it,
      // one line, so a stray double space is not an edit.
      const next = cfg.key === 'summary' ? normalizeSummary(raw) : raw === '' ? null : raw;
      if (next !== ((base[cfg.key] as string | null) ?? null)) out[cfg.key] = next;
    }
    return out as UpdateVendorProductInput;
  });

  protected readonly hasChanges = computed(() => Object.keys(this.diff()).length > 0);

  protected readonly hasErrors = computed(() =>
    Object.values(this.fieldErrors()).some((e) => e !== null),
  );
  protected readonly saveDisabled = computed(
    () => !this.canEdit() || this.saving() || !this.hasChanges() || this.hasErrors(),
  );

  /** The store deferred a fresh `me` payload because THIS product form is
   *  holding it. Keyed by product id, so a sibling form's edits do not put a
   *  reload prompt on a product nobody touched. */
  protected readonly updatedElsewhere = computed(() =>
    this.store.isStale('products', this.product().id),
  );

  /** One-shot override for the re-seed guard: see `vendor-profile-form.ts`. */
  private readonly acceptNextPayload = signal(false);

  constructor() {
    // Re-seed from the input whenever the payload changes and there is nothing
    // unsaved to lose.
    effect(() => {
      const p = this.product();
      untracked(() => {
        if (this.hasChanges() && !this.acceptNextPayload()) return;
        this.acceptNextPayload.set(false);
        this.seed(p);
      });
    });

    // Register/withdraw this product's unsaved-edit protection.
    effect((onCleanup) => {
      const dirty = this.hasChanges();
      const id = untracked(() => this.product().id);
      untracked(() => {
        if (dirty) this.store.markDirty('products', id);
        else this.store.clearDirty('products', id);
      });
      // AECI-1943: a tab switch destroys this form. Its registration must not
      // outlive it, or the store would hold `me` (the products list, plan badges)
      // for a form nobody can see. Same pattern as the facet editor.
      onCleanup(() => untracked(() => this.store.clearDirty('products', id)));
    });
    // AECI-1943: the effect's cleanup also runs when `hasChanges` flips, so it
    // only withdraws the registration. Leaving the form for good also applies
    // the refresh the store set aside while it was dirty.
    this.destroyRef.onDestroy(() =>
      this.store.releaseDirty(
        'products',
        untracked(() => this.product().id),
      ),
    );
  }

  /** Take the server's copy and drop the unsaved edits. */
  protected reloadSection(): void {
    this.acceptNextPayload.set(true);
    void this.store.reload('products');
  }

  protected fieldId(key: string): string {
    return `vendor-product-${this.product().id}-${key.replace(/_/g, '-')}`;
  }

  /**
   * The logo dialog's save: `{ logo_url }` alone, so the rest of this form's
   * unsaved edits stay unsaved. Only the logo is spliced into `me`, for the same
   * reason: the echo's other fields would land under a dirty form.
   */
  protected readonly saveLogo: SaveLogo = async (logoUrl) => {
    const id = this.product().id;
    const res = await this.api.updateProduct(id, { logo_url: logoUrl });
    this.store
      .apply('me', (me) =>
        me
          ? {
              ...me,
              products: me.products.map((p) =>
                p.id === id ? { ...p, logo_url: res.product.logo_url } : p,
              ),
            }
          : me,
      )
      .commit();
    return res.product.logo_url;
  };

  protected onInput(key: string, event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    this.model.update((m) => ({ ...m, [key]: value }));
    this.saved.set(false);
  }

  /** The form's submit. Drops a replayed early submit. The form is `method="dialog"`,
   *  so the native submit did nothing (AECI-1919, `core/event-replay.ts`). */
  protected onFormSubmit(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    void this.onSave();
  }

  protected async onSave(): Promise<void> {
    // Enter from a focused (read-only, still focusable) field submits the form
    // even with no rendered submit button, so guard the handler too.
    if (!this.canEdit()) return;
    this.saved.set(false);
    this.saveError.set(false);
    this.saveLocked.set(false);
    const parsed = UpdateVendorProductSchema.safeParse(this.diff());
    if (!parsed.success) return; // guarded by saveDisabled; defensive
    this.saving.set(true);
    try {
      const res = await this.api.updateProduct(this.product().id, parsed.data);
      this.seed(res.product);
      // Splice the echo into `me` so the product's other tabs mount on the saved
      // value rather than waiting for the next poll (AECI-994).
      this.store
        .apply('me', (me) =>
          me
            ? {
                ...me,
                products: me.products.map((p) => (p.id === res.product.id ? res.product : p)),
              }
            : me,
        )
        .commit();
      this.saved.set(true);
      // AECI-1810: the bar's status line is plain text, so the result is announced
      // through the portal's one live region. A refusal is a role="alert" line.
      this.announcer.announce(this.savedMessage);
    } catch (err) {
      if (apiErrorCode(err) === 'FIELD_LOCKED_BY_AECI') this.saveLocked.set(true);
      else this.saveError.set(true);
    } finally {
      this.saving.set(false);
    }
  }

  private seed(p: VendorProduct): void {
    this.baseline.set(p);
    this.model.set({
      summary: p.summary ?? '',
      description: p.description ?? '',
      website: p.website ?? '',
      tool_integrations_url: p.tool_integrations_url ?? '',
      api_docs_url: p.api_docs_url ?? '',
    });
  }
}

/** The `code` from the API's `{ error: { code } }` envelope, read structurally. */
function apiErrorCode(err: unknown): string | null {
  const inner = (err as { error?: { error?: { code?: unknown } } } | null)?.error?.error;
  return typeof inner?.code === 'string' ? inner.code : null;
}
