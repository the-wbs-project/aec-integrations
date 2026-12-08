import {
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import {
  DATA_OBJECT_LIST_OVERRIDE_FIELD,
  UpdateVendorProductSchema,
  lockedField,
  type DataObjectOption,
  type LockedField,
  type UpdateVendorProductInput,
  type VendorProduct,
  type VendorSharedIntegrationsResponse,
  type VendorSharedRow,
} from '@aeci/shared';
import { PRODUCT_FIELD_CAPABILITIES } from '@aeci/shared/entitlements';
import { compareText } from '@aeci/shared/text-sort';

import { isReplayedEvent } from '../../core/event-replay';
import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { Chip } from '../../shared/chip/chip';
import { AecIcon } from '../../shared/icon/icon';
import {
  PORTAL_FORM_CLASS,
  PORTAL_SAVE_BAR_CLASS,
  PORTAL_SAVE_BUTTON_CLASS,
  PORTAL_SAVE_STATUS_CLASS,
} from '../shared/portal-form';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorApi } from '../vendor-api';
import { productCan } from '../vendor-capabilities';
import { VendorPortalStore } from '../vendor-portal-store';
import { VendorLockedNote } from './vendor-locked-note';

interface DataRow {
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly checked: boolean;
}

/** Why the API refused the list (`details.reason`, §14.7), or a generic failure. */
type SaveFailure = 'platform_wide' | 'unknown' | 'no_family' | 'other';

/**
 * The data a module or a platform holds, edited on the product's Data tab (AECI-2345,
 * `STAGE_1_5_SPEC.md` §14.7). Modelled on `vendor-product-facet-editor.ts`: the whole
 * vocabulary renders as one checklist, nothing persists until Save, and Save sends ONE
 * `PATCH /api/vendor/products/:id` carrying `data_object_slugs`.
 *
 * ── WHICH TERMS ARE OFFERED ────────────────────────────────────────────────
 * The closed `data_object` vocabulary from `GET /api/vendor/data-objects`, A to Z by
 * name (`compareText`), as the integration flow picker shows it. On a module, the
 * platform's own list is left out, with one line naming it: that data is shared by
 * every product on the platform and the API refuses it here (§14.5). A platform's own
 * list offers every term.
 *
 * A module whose stored list already holds a term the platform's list later gained
 * seeds without it. Readers subtract the platform's list anyway, so the page does not
 * change, and the next save drops the term instead of answering 400.
 *
 * ── STAGING ─────────────────────────────────────────────────────────────────
 * As the facet editor: the draft registers with {@link VendorPortalStore.markDirty}
 * under `productId:data`, so a revalidation is stashed rather than trampling it, and
 * the save echo is spliced into the store's `me`.
 *
 * ── GATE ────────────────────────────────────────────────────────────────────
 * `product.listing.edit`, which every plan holds (`PRODUCT_FIELD_CAPABILITIES`). A
 * seat without it reads the list with every box disabled.
 */
@Component({
  selector: 'aec-vendor-product-data-editor',
  imports: [AecButton, AecCard, Chip, AecIcon, VendorLockedNote],
  template: `
    <div class="space-y-4">
      <div class="space-y-2">
        <h2 [id]="headingId()" i18n="@@vendor.product.data.heading">Data it holds</h2>
        @if (product().module_of; as platform) {
          <p
            class="max-w-[52ch] text-pretty text-sm leading-relaxed text-(--text-secondary)"
            i18n="@@vendor.product.data.hint.module"
          >
            Tick the data {{ product().name }} keeps for its users. Integrations filed on
            {{ platform.name }} that move this data show on your product page, under "Through
            {{ platform.name }}". Pick only what this product holds, not everything it can read.
          </p>
        } @else {
          <p
            class="max-w-[52ch] text-pretty text-sm leading-relaxed text-(--text-secondary)"
            i18n="@@vendor.product.data.hint.platform"
          >
            Tick the data every product on {{ product().name }} shares, such as projects or the
            company directory. Each of those products leaves this data off its own list.
          </p>
        }
      </div>

      @if (updatedElsewhere()) {
        <div [class]="noteClass + ' flex flex-wrap items-center gap-3'">
          <p class="text-sm text-(--text-primary)" i18n="@@vendor.product.data.updatedElsewhere">
            This product changed somewhere else while you were editing. Your unsaved changes are
            still here.
          </p>
          <button
            aecButton
            variant="secondary"
            compact
            type="button"
            (click)="reloadSection()"
            i18n="@@vendor.product.data.reloadSection"
          >
            Reload this section
          </button>
        </div>
      }

      @if (!canEdit()) {
        <p
          [id]="lockedId()"
          [class]="noteClass + ' flex items-start gap-2 text-sm leading-relaxed'"
          data-testid="data-locked-reason"
        >
          <span class="flex shrink-0 text-(--text-secondary)"
            ><aec-icon name="lock" decorative [size]="4"
          /></span>
          <span i18n="@@vendor.product.data.readOnly"
            >This seat cannot edit this product right now. The list on record stays published, and
            you can read it here.</span
          >
        </p>
      }

      @if (aeciLock(); as lock) {
        <!--
          AECI-2353 (section 11d.5): AEC Integrations corrected this list and locked it,
          as it locks a facet. A separate cause from the plan note above.
        -->
        <div class="flex items-start gap-2 text-(--text-primary)">
          <aec-icon name="lock" decorative [size]="4" />
          <aec-vendor-locked-note class="min-w-0 flex-1" [lock]="lock" [noteId]="aeciLockId()" />
        </div>
      }

      <form
        aecCard
        phoneFlush
        method="dialog"
        novalidate
        [class]="formClass + ' p-6 md:p-8'"
        (submit)="onFormSubmit($event)"
      >
        <div class="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
          <p [id]="counterId()" class="text-t-14 text-(--text-secondary)">{{ counter() }}</p>
          @if (options() !== null && selectedRows().length > 0) {
            <ul
              class="m-0 flex list-none flex-wrap gap-2 p-0"
              [attr.aria-labelledby]="counterId()"
              data-testid="data-chosen"
            >
              @for (row of selectedRows(); track row.slug) {
                <li>
                  <aec-chip density="dense">{{ row.name }}</aec-chip>
                </li>
              }
            </ul>
          }
        </div>

        @if (sharedNames(); as shared) {
          <p
            [id]="sharedId()"
            class="mb-4 max-w-[52ch] text-pretty text-sm leading-relaxed text-(--text-secondary)"
            data-testid="data-platform-shared"
          >
            {{ shared }}
          </p>
        }

        @if (optionsFailed()) {
          <div class="flex flex-wrap items-center gap-3">
            <p
              class="text-sm text-(--text-primary)"
              role="alert"
              i18n="@@vendor.product.data.loadError"
            >
              Could not load the list of data types.
            </p>
            <button
              aecButton
              variant="secondary"
              compact
              type="button"
              (click)="loadOptions()"
              i18n="@@vendor.product.data.retry"
            >
              Try again
            </button>
          </div>
        } @else if (options() === null) {
          <p class="text-sm text-(--text-secondary)" i18n="@@vendor.product.data.loading">
            Loading options…
          </p>
        } @else {
          <fieldset class="m-0 min-w-0 border-0 p-0" [attr.aria-describedby]="termsDescribedBy()">
            <legend class="sr-only" i18n="@@vendor.product.data.legend">Data it holds</legend>
            <ul class="-mx-6 border-t border-(--border-default) md:-mx-8">
              @for (row of rows(); track row.slug) {
                <li class="border-b border-(--border-default) last:border-b-0">
                  <label [class]="rowLabelClass()">
                    <input
                      type="checkbox"
                      [class]="checkboxClass"
                      [checked]="row.checked"
                      [disabled]="!editable()"
                      (change)="onToggle(row)"
                    />
                    <span class="min-w-0 flex-1 sm:flex sm:items-start sm:gap-4">
                      <span
                        class="block text-sm font-semibold text-(--text-primary) sm:w-56 sm:shrink-0"
                        >{{ row.name }}</span
                      >
                      @if (row.description; as d) {
                        <span
                          class="mt-1 block text-xs leading-relaxed text-(--text-secondary) sm:mt-0 sm:min-w-0 sm:flex-1"
                          >{{ d }}</span
                        >
                      }
                    </span>
                  </label>
                </li>
              }
            </ul>
          </fieldset>
        }

        @if (previewShown()) {
          <!--
            AECI-2345 (section 14.7b): what the staged list does to the "Through {platform}"
            lane, from the public page's own match. Read-only; nothing is written.
          -->
          <div
            class="mt-6 rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4 text-sm leading-relaxed"
            data-testid="data-preview"
          >
            @if (preview(); as pv) {
              <p class="font-semibold text-(--text-primary)">{{ previewHeading() }}</p>
              @if (pv.added.length === 0 && pv.removed.length === 0) {
                <p class="mt-1 text-(--text-secondary)" data-testid="data-preview-none">
                  {{ previewNone() }}
                </p>
              }
              @if (pv.added.length > 0) {
                <p class="mt-2 text-(--text-primary)" i18n="@@vendor.product.data.preview.added">
                  Would show:
                </p>
                <ul class="mt-1 list-disc space-y-1 ps-5" data-testid="data-preview-added">
                  @for (row of pv.added; track row.id) {
                    <li>{{ previewRow(row) }}</li>
                  }
                </ul>
              }
              @if (pv.removed.length > 0) {
                <p class="mt-2 text-(--text-primary)" i18n="@@vendor.product.data.preview.removed">
                  Would no longer show:
                </p>
                <ul class="mt-1 list-disc space-y-1 ps-5" data-testid="data-preview-removed">
                  @for (row of pv.removed; track row.id) {
                    <li>{{ previewRow(row) }}</li>
                  }
                </ul>
              }
            } @else if (previewFailed()) {
              <p class="text-(--text-secondary)" i18n="@@vendor.product.data.preview.error">
                Could not work out what this change does to your page. You can still save it.
              </p>
            } @else {
              <p class="text-(--text-secondary)" i18n="@@vendor.product.data.preview.loading">
                Checking what this change does to your page…
              </p>
            }
          </div>
        }

        @if (editable() || saved() || saveFailure()) {
          <div [class]="saveBarClass">
            <div [class]="saveStatusClass + ' flex flex-wrap items-center gap-3'">
              @if (saveFailure(); as failure) {
                <p class="font-semibold text-(--text-primary)" role="alert">
                  {{ failureMessage(failure) }}
                </p>
              } @else if (saved()) {
                <p class="font-semibold text-(--accent-primary)">{{ savedMessage }}</p>
              }
            </div>
            @if (editable()) {
              <button aecButton type="submit" [disabled]="saveDisabled()" [class]="saveButtonClass">
                @if (saving()) {
                  <span i18n="@@vendor.product.data.saving">Saving…</span>
                } @else {
                  <span i18n="@@vendor.product.data.save">Save changes</span>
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
export class VendorProductDataEditor {
  private readonly api = inject(VendorApi);
  private readonly store = inject(VendorPortalStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly announcer = inject(VendorPortalAnnouncer);

  /** A module or a platform. The page renders this editor for no other product. */
  readonly product = input.required<VendorProduct>();

  /** The vocabulary, A to Z by name; `null` until it loads. */
  protected readonly options = signal<readonly DataObjectOption[] | null>(null);
  protected readonly optionsFailed = signal(false);

  protected readonly canEdit = computed(() =>
    productCan(this.product(), PRODUCT_FIELD_CAPABILITIES.data_object_slugs),
  );

  /** AECI-2353 (section 11d.5): AECi's lock on the list, when it corrected it. */
  protected readonly aeciLock = computed<LockedField | undefined>(() =>
    lockedField(this.product().locked_fields, DATA_OBJECT_LIST_OVERRIDE_FIELD),
  );
  protected readonly aeciLockId = computed(() => `${this.idBase()}-aeci`);

  /** The list can be changed: the seat may edit it and AECi has not locked it. */
  protected readonly editable = computed(() => this.canEdit() && !this.aeciLock());

  private readonly baseline = signal<VendorProduct | null>(null);
  private readonly draft = signal<ReadonlySet<string>>(new Set());

  protected readonly saving = signal(false);
  protected readonly saved = signal(false);
  protected readonly saveFailure = signal<SaveFailure | null>(null);

  protected readonly savedMessage = $localize`:@@vendor.product.data.saved:List saved. Your product page shows the change now.`;

  protected readonly formClass = PORTAL_FORM_CLASS;
  protected readonly saveBarClass = PORTAL_SAVE_BAR_CLASS;
  protected readonly saveStatusClass = PORTAL_SAVE_STATUS_CLASS;
  protected readonly saveButtonClass = PORTAL_SAVE_BUTTON_CLASS;
  protected readonly noteClass =
    'rounded-panel border border-(--border-default) bg-(--surface-sunken) p-4 text-(--text-primary)';
  protected readonly checkboxClass =
    'mt-1 size-4 shrink-0 accent-(--accent-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';

  protected readonly idBase = computed(() => `vendor-product-${this.product().id}-data`);
  protected readonly headingId = computed(() => `${this.idBase()}-heading`);
  protected readonly counterId = computed(() => `${this.idBase()}-count`);
  protected readonly sharedId = computed(() => `${this.idBase()}-shared`);
  protected readonly lockedId = computed(() => `${this.idBase()}-locked`);

  /** On a module, the slugs its platform's list holds. Empty on a platform. */
  private readonly platformWide = computed(
    () =>
      new Set(
        this.product().module_of
          ? this.product().platform_shared_data_objects.map((t) => t.slug)
          : [],
      ),
  );

  /** The line naming what the module's picker leaves out, or `null`. */
  protected readonly sharedNames = computed(() => {
    const platform = this.product().module_of;
    const shared = this.product().platform_shared_data_objects;
    if (!platform || shared.length === 0) return null;
    const names = [...shared]
      .map((t) => t.name)
      .sort(compareText)
      .join(', ');
    return $localize`:@@vendor.product.data.platformShared:Every ${platform.name}:PLATFORM: product shares this data, so it is not listed here: ${names}:NAMES:.`;
  });

  protected readonly termsDescribedBy = computed(() => {
    const ids: string[] = [];
    if (this.sharedNames()) ids.push(this.sharedId());
    if (!this.canEdit()) ids.push(this.lockedId());
    if (this.aeciLock()) ids.push(this.aeciLockId());
    return ids.length > 0 ? ids.join(' ') : null;
  });

  /**
   * Every offered term A to Z, then any stored slug the vocabulary read does not
   * carry (labelled with its slug), so a stale read never drops a stored term on save.
   */
  protected readonly rows = computed<readonly DataRow[]>(() => {
    const ticked = this.draft();
    const skip = this.platformWide();
    const offered = (this.options() ?? []).filter((o) => !skip.has(o.slug));
    const known = offered.map((o) => ({
      slug: o.slug,
      name: o.name,
      description: o.description,
      checked: ticked.has(o.slug),
    }));
    const seen = new Set(known.map((r) => r.slug));
    const extra = [...ticked]
      .filter((slug) => !seen.has(slug))
      .map((slug) => ({ slug, name: slug, description: null, checked: true }));
    return [...known, ...extra].sort((a, b) => compareText(a.name, b.name));
  });

  protected readonly selectedRows = computed(() => this.rows().filter((r) => r.checked));

  protected readonly counter = computed(
    () => $localize`:@@vendor.product.data.counter:${this.draft().size}:COUNT: selected`,
  );

  /** The stored list the draft is compared against: on a module, minus the
   *  platform's list (see the class doc). */
  private readonly storedSlugs = computed(() => {
    const skip = this.platformWide();
    return (this.baseline()?.data_object_slugs ?? []).filter((slug) => !skip.has(slug));
  });

  protected readonly diff = computed<UpdateVendorProductInput>(() => {
    if (!this.baseline()) return {} as UpdateVendorProductInput;
    const next = [...this.draft()].sort();
    const stored = [...this.storedSlugs()].sort();
    const same = next.length === stored.length && next.every((slug, i) => slug === stored[i]);
    return (same ? {} : { data_object_slugs: next }) as UpdateVendorProductInput;
  });

  protected readonly hasChanges = computed(() => Object.keys(this.diff()).length > 0);

  protected readonly saveDisabled = computed(
    () => !this.editable() || this.saving() || !this.hasChanges(),
  );

  private readonly owner = computed(() => `${this.product().id}:data`);
  protected readonly updatedElsewhere = computed(() =>
    this.store.isStale('products', this.owner()),
  );
  private readonly acceptNextPayload = signal(false);

  /** AECI-2345: the save-time preview of a staged list, on a module only. */
  protected readonly preview = signal<VendorSharedIntegrationsResponse['preview']>(null);
  protected readonly previewFailed = signal(false);
  protected readonly previewShown = computed(
    () => this.product().module_of !== null && this.hasChanges(),
  );
  /** Bumped per request, so a late answer for an older draft is dropped. */
  private previewSeq = 0;

  constructor() {
    effect(() => {
      const p = this.product();
      untracked(() => {
        if (this.hasChanges() && !this.acceptNextPayload()) return;
        this.acceptNextPayload.set(false);
        this.seed(p);
      });
    });

    effect((onCleanup) => {
      const dirty = this.hasChanges();
      const owner = this.owner();
      untracked(() => {
        if (dirty) this.store.markDirty('products', owner);
        else this.store.clearDirty('products', owner);
      });
      onCleanup(() => untracked(() => this.store.clearDirty('products', owner)));
    });
    // AECI-1943: leaving the form for good applies the refresh the store set aside.
    this.destroyRef.onDestroy(() =>
      this.store.releaseDirty(
        'products',
        untracked(() => this.owner()),
      ),
    );

    // Browser-only, after hydration, as the facet tabs load their taxonomy.
    afterNextRender(() => void this.loadOptions());

    // AECI-2345 (section 14.7b): preview the staged list against the lane, 400ms after
    // the last change. Reads only; the effect never writes. Runs in the browser only,
    // because a change needs a click.
    effect((onCleanup) => {
      const shown = this.previewShown();
      const staged = this.diff().data_object_slugs;
      untracked(() => {
        this.preview.set(null);
        this.previewFailed.set(false);
      });
      // Bumped before the early return too, so an answer still in flight for an
      // earlier draft is dropped when the vendor reverts to the saved list.
      const seq = ++this.previewSeq;
      if (!shown || staged === undefined) return;
      const timer = setTimeout(() => void this.loadPreview(seq, staged), 400);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected async loadOptions(): Promise<void> {
    this.optionsFailed.set(false);
    try {
      const res = await this.api.getDataObjects();
      this.options.set(res.data_objects);
    } catch {
      this.optionsFailed.set(true);
    }
  }

  private async loadPreview(seq: number, staged: readonly string[]): Promise<void> {
    try {
      const res = await this.api.getSharedIntegrations(this.product().id, staged);
      if (seq === this.previewSeq) this.preview.set(res.preview);
    } catch {
      if (seq === this.previewSeq) this.previewFailed.set(true);
    }
  }

  protected previewHeading(): string {
    const platform = this.product().module_of?.name ?? '';
    return $localize`:@@vendor.product.data.preview.heading:If you save this list, under "Through ${platform}:PLATFORM:" on your product page:`;
  }

  protected previewNone(): string {
    return $localize`:@@vendor.product.data.preview.none:Nothing changes. The same integrations show.`;
  }

  protected previewRow(row: VendorSharedRow): string {
    // AECI-2407: a connector-delivered pair names its connector, as its group does.
    if (row.via) {
      return $localize`:@@vendor.product.data.preview.row.via:${row.partner.name}:PARTNER: through ${row.via.name}:CONNECTOR:, from the integration filed on ${row.filed_on.name}:FILED_ON:`;
    }
    return $localize`:@@vendor.product.data.preview.row:${row.partner.name}:PARTNER:, from the integration filed on ${row.filed_on.name}:FILED_ON:`;
  }

  protected rowLabelClass(): string {
    const base = 'flex items-start gap-3 px-6 py-3 transition-colors md:px-8';
    return this.editable() ? `${base} cursor-pointer hover:bg-(--surface-sunken)` : base;
  }

  protected onToggle(row: DataRow): void {
    this.draft.update((s) => {
      const next = new Set(s);
      if (row.checked) next.delete(row.slug);
      else next.add(row.slug);
      return next;
    });
    this.saved.set(false);
    this.saveFailure.set(null);
  }

  protected failureMessage(failure: SaveFailure): string {
    switch (failure) {
      case 'platform_wide':
        return $localize`:@@vendor.product.data.error.platformWide:The platform now shares some of this data with every product, so nothing was saved. Reload this section and try again.`;
      case 'unknown':
        return $localize`:@@vendor.product.data.error.unknown:One of these data types no longer exists, so nothing was saved. Reload this section and try again.`;
      case 'no_family':
        return $localize`:@@vendor.product.data.error.noFamily:This product is no longer part of a platform, so it has no data list. Nothing was saved.`;
      case 'other':
        return $localize`:@@vendor.product.data.error.other:Something went wrong saving your changes. Please try again.`;
    }
  }

  protected reloadSection(): void {
    this.acceptNextPayload.set(true);
    void this.store.reload('products');
  }

  /** The form's submit. Drops a replayed early submit (AECI-1919). */
  protected onFormSubmit(event: Event): void {
    if (isReplayedEvent(event)) return;
    event.preventDefault();
    void this.onSave();
  }

  protected async onSave(): Promise<void> {
    if (this.saveDisabled()) return;
    this.saved.set(false);
    this.saveFailure.set(null);
    const parsed = UpdateVendorProductSchema.safeParse(this.diff());
    if (!parsed.success) return;
    this.saving.set(true);
    try {
      const res = await this.api.updateProduct(this.product().id, parsed.data);
      this.seed(res.product);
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
      this.announcer.announce(this.savedMessage);
    } catch (err) {
      this.saveFailure.set(refusalReason(err));
    } finally {
      this.saving.set(false);
    }
  }

  private seed(p: VendorProduct): void {
    this.baseline.set(p);
    const skip = new Set(p.module_of ? p.platform_shared_data_objects.map((t) => t.slug) : []);
    this.draft.set(new Set(p.data_object_slugs.filter((slug) => !skip.has(slug))));
  }
}

/** The §14.7 refusal reason from the API's error envelope, read structurally. */
function refusalReason(err: unknown): SaveFailure {
  const inner = (
    err as { error?: { error?: { field?: unknown; details?: { reason?: unknown } } } } | null
  )?.error?.error;
  const reason = inner?.field === 'data_object_slugs' ? inner.details?.reason : null;
  return reason === 'platform_wide' || reason === 'unknown' || reason === 'no_family'
    ? reason
    : 'other';
}
