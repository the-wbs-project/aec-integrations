import { DatePipe, DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import {
  ADMIN_REASON_MAX,
  AdminReasonSchema,
  HttpsUrlSchema,
  OWNER_EDITABLE_MECHANISM_KINDS,
  fieldOverrideFieldsFor,
  DATA_OBJECT_LIST_OVERRIDE_FIELD,
  DATA_OBJECT_VOCABULARY_SIZE,
  isFacetOverrideField,
  isHttpsUrl,
  parseFieldOverrideValue,
  type AdminFieldOverride,
  type FieldOverrideEntityType,
  type FieldOverrideField,
  type FieldOverrideValue,
  type ProductFacetOverrideField,
  type ProductTaxonomyFacetOverrideField,
  type TaxonomyFacetKey,
  type TaxonomyResponse,
} from '@aeci/shared';

import { compareText } from '@aeci/shared/text-sort';

import { mechanismKindLabel } from '../../search/mechanism-labels';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { fieldOverrideLabel } from '../../vendor/components/field-override-labels';
import { AdminVendorsApi } from './admin-vendors-api';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecButton } from '../../shared/button/button';
import {
  CHOICE_INPUT_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
  injectRefocus,
} from '../console/admin-form-dialog';
import { CONSOLE_CAPTION_CLASS, CONSOLE_TABLE } from '../console/console-table';
import { QUEUE_FAILED_CLASS } from '../reviews/queue-classes';
import { queueFocusAfterRemoval } from '../reviews/queue-focus';
import {
  VENDOR_ACTIONS_CLASS,
  VENDOR_FIELD_CLASS,
  VENDOR_FORM_CLASS,
} from './vendor-console-classes';
import {
  CONSOLE_FAILED_TEXT_CLASS,
  CONSOLE_LOAD_FAILED_CLASS,
  CONSOLE_STATUS_LINE_CLASS,
} from '../console/console-detail';

/**
 * The class constants the two override sections share (AECI-2112): Field
 * corrections and Values under review render the same table and form recipe.
 */
export const FIELD_OVERRIDE_CLASSES = {
  t: CONSOLE_TABLE,
  caption: CONSOLE_CAPTION_CLASS,
  statusLine: CONSOLE_STATUS_LINE_CLASS,
  loadFailed: CONSOLE_LOAD_FAILED_CLASS,
  failedText: CONSOLE_FAILED_TEXT_CLASS,
  form: VENDOR_FORM_CLASS,
  field: VENDOR_FIELD_CLASS,
  label: FIELD_LABEL_CLASS,
  hint: FIELD_HINT_CLASS,
  input: FIELD_INPUT_CLASS,
  error: FIELD_ERROR_CLASS,
  choice: CHOICE_INPUT_CLASS,
  failed: QUEUE_FAILED_CLASS,
  actions: VENDOR_ACTIONS_CLASS,
  /** A source link in a cell: the cell's second-line type, underlined. */
  sourceLink:
    'inline-flex items-center gap-1 rounded-mark break-all text-t-13 font-semibold text-(--text-secondary) underline decoration-(--border-strong) underline-offset-4 hover:text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)',
} as const;

/** One record the form can correct: the company, a product, or a held integration. */
export interface CorrectableRecord {
  /** `${entityType}:${id}`, the select's value. */
  readonly key: string;
  readonly entityType: FieldOverrideEntityType;
  readonly id: string;
  readonly label: string;
  /** The two endpoint names, for the `direction` choices. Integrations only. */
  readonly source?: string;
  readonly target?: string;
  /** A connector-powered integration or a pair: `mechanism_kind` is frozen there
   *  (AECI-1040 ruling 5), so the server refuses it and the picker leaves it out. */
  readonly connectorPowered?: boolean;
  /** The product's current term slugs per facet, and its data list (AECI-2353), to
   *  pre-tick the terms control (AECI-1382). Products only. */
  readonly facets?: Readonly<Record<ProductFacetOverrideField, readonly string[]>>;
  /** AECI-2353: the product may carry a data list (a module or a platform), or still
   *  stores one a correction may clear. The picker offers the field only then. */
  readonly dataListOffered?: boolean;
}

/** The largest term set a field takes: the facet cap, or the whole data vocabulary. */
function maxTermsFor(field: string): number {
  return field === DATA_OBJECT_LIST_OVERRIDE_FIELD ? DATA_OBJECT_VOCABULARY_SIZE : MAX_FACET_TERMS;
}

/** How a field's value is entered. `terms` is a facet's checklist (AECI-1382). */
type ValueControl =
  | 'text'
  | 'year'
  | 'ownership'
  | 'mechanism'
  | 'direction'
  | 'textarea'
  | 'terms';

/** The largest term set a facet takes: the vendor rule (`termSlugList`). */
export const MAX_FACET_TERMS = 10;

/** Which `GET /api/taxonomy` list holds a facet's vocabulary. The data list's is
 *  `GET /api/admin/data-objects` (AECI-2353). */
const FACET_VOCABULARY: Readonly<Record<ProductTaxonomyFacetOverrideField, TaxonomyFacetKey>> = {
  category_slugs: 'categories',
  audience_slugs: 'audiences',
  phase_slugs: 'phases',
  trade_slugs: 'trades',
};

/** What the dialog shows: the "Correct a field" form, or one lock's lift. */
type FieldDialog =
  | { readonly mode: 'correct' }
  | { readonly mode: 'lift'; readonly lock: AdminFieldOverride; readonly index: number };

/** One row of the terms checklist. */
interface TermOption {
  readonly slug: string;
  readonly name: string;
}

/**
 * "Field corrections" on `/admin/vendors/:id` (AECI-1237 / `ADMIN_PANEL_SPEC.md` §5.7,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5).
 *
 * Two parts. The active-lock list: every field AEC Integrations corrected and locked on
 * this vendor, its products and the integrations it holds, with a Lift action. And the
 * "Correct a field" form: the record, the field, the new value, the source AECi read it
 * from (public, required, AECI-1614), the reason shown to the vendor and an optional
 * internal note.
 *
 * Why one panel with a record picker: the admin has no product or integration page.
 * The vendor page is where an operator already acts on a vendor's records (the logo,
 * the retire), so every record the vendor holds is corrected from here.
 *
 * The pattern is the integrations panel's: an explicit second step, pessimistic writes,
 * and one announcement through the page's live region (`announce`). The labels are
 * AECI-1159's. Since AECI-2483 both forms open in the console's shared dialog
 * (`AdminFormDialog`, `DESIGN.md` "The Detached-Form Rule"), never inline under the
 * row: one instance at the section root, outside the list, so a reload cannot destroy
 * it mid-write. The outcome is announced once the dialog has closed.
 */
@Component({
  selector: 'aec-admin-field-corrections',
  imports: [AdminDialogBody, AdminFormDialog, AecButton, AecFormSubmit, DatePipe, NewTabIcon],
  templateUrl: './admin-field-corrections.html',
})
export class AdminFieldCorrections {
  readonly vendorId = input.required<string>();
  readonly vendorName = input.required<string>();
  readonly announce = output<string>();

  protected readonly c = FIELD_OVERRIDE_CLASSES;

  private readonly api = inject(AdminVendorsApi);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly refocus = injectRefocus();

  protected readonly locks = signal<readonly AdminFieldOverride[]>([]);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  /** The records the form offers, loaded on first open. */
  protected readonly records = signal<readonly CorrectableRecord[]>([]);
  /** What the dialog shows. Kept until `(closed)`, so the content does not vanish while
   *  the dialog closes. */
  protected readonly dialogFor = signal<FieldDialog | null>(null);
  protected readonly recordKey = signal('');
  protected readonly field = signal('');
  protected readonly value = signal('');
  protected readonly sourceUrl = signal('');
  protected readonly sourceError = signal(false);
  protected readonly reason = signal('');
  protected readonly internalNote = signal('');
  protected readonly pending = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly reasonError = signal(false);
  /** The ticked slugs when the field is a facet (AECI-1382). */
  protected readonly terms = signal<ReadonlySet<string>>(new Set());

  /** The four facet vocabularies, loaded once, on first need. */
  private readonly taxonomy = signal<TaxonomyResponse | null>(null);
  protected readonly taxonomyFailed = signal(false);
  protected readonly taxonomyReady = computed(() => this.taxonomy() !== null);
  /** AECI-2353: the data vocabulary, loaded with the facets. */
  private readonly dataObjects = signal<readonly TermOption[]>([]);
  private taxonomyLoad: Promise<void> | null = null;

  /** The lock whose lift dialog is open, for the row's highlight. */
  protected readonly liftFor = computed(() => {
    const d = this.dialogFor();
    return d?.mode === 'lift' ? d.lock.id : null;
  });
  protected readonly liftReason = signal('');
  protected readonly liftNote = signal('');
  protected readonly liftError = signal<string | null>(null);

  protected readonly reasonMax = ADMIN_REASON_MAX;
  protected readonly mechanismKinds = OWNER_EDITABLE_MECHANISM_KINDS;

  private readonly dialog = viewChild.required(AdminFormDialog);
  private readonly sourceEl = viewChild<ElementRef<HTMLInputElement>>('sourceInput');
  private readonly reasonEl = viewChild<ElementRef<HTMLTextAreaElement>>('reasonInput');
  private readonly liftReasonEl = viewChild<ElementRef<HTMLTextAreaElement>>('liftReasonInput');

  protected readonly record = computed(
    () => this.records().find((r) => r.key === this.recordKey()) ?? null,
  );

  protected readonly fields = computed<readonly FieldOverrideField[]>(() => {
    const record = this.record();
    return record
      ? fieldOverrideFieldsFor(record.entityType, {
          connectorPowered: record.connectorPowered,
        }).filter((field) => field !== DATA_OBJECT_LIST_OVERRIDE_FIELD || record.dataListOffered)
      : [];
  });

  protected readonly control = computed<ValueControl>(() => controlFor(this.field()));

  protected readonly maxTerms = computed(() => maxTermsFor(this.field()));

  /**
   * The chosen facet's vocabulary, then any slug the product carries that the
   * vocabulary does not list, labelled with its slug, so a correction never drops a
   * term the admin cannot see.
   */
  protected readonly termOptions = computed<readonly TermOption[]>(() => {
    const field = this.field();
    if (!isFacetOverrideField(field)) return [];
    const known = this.vocabularyFor(field);
    const seen = new Set(known.map((t) => t.slug));
    const extra = [...(this.record()?.facets?.[field] ?? []), ...this.terms()]
      .filter((slug, i, all) => !seen.has(slug) && all.indexOf(slug) === i)
      .map((slug) => ({ slug, name: slug }));
    return [...known, ...extra];
  });

  /** The dialog's title, subtitle and description, by mode. */
  protected readonly dialogTitle = computed(() =>
    this.dialogFor()?.mode === 'lift'
      ? $localize`:@@admin.fieldCorrections.lift.title:Lift this lock?`
      : $localize`:@@admin.fieldCorrections.form.title:Correct a field`,
  );
  protected readonly dialogSubtitle = computed(() => {
    const d = this.dialogFor();
    return d?.mode === 'lift' ? (d.lock.entity_name ?? d.lock.entity_id) : null;
  });
  protected readonly dialogSubtitleDetail = computed(() => {
    const d = this.dialogFor();
    return d?.mode === 'lift'
      ? `${this.fieldLabel(d.lock.field)}: ${this.valueLabel(d.lock)}`
      : null;
  });
  protected readonly dialogDescription = computed(() =>
    this.dialogFor()?.mode === 'lift'
      ? $localize`:@@admin.fieldCorrections.lift.description:The vendor can edit the field again. The vendor reads your reason in its portal messages.`
      : $localize`:@@admin.fieldCorrections.form.description:The correction is locked until you lift it. The vendor is told, with your reason.`,
  );

  protected readonly termCounter = computed(
    () =>
      $localize`:@@admin.fieldCorrections.terms.counter:${this.terms().size}:COUNT: of ${this.maxTerms()}:MAX: selected`,
  );

  constructor() {
    afterNextRender(() => void this.loadLocks());
  }

  protected async loadLocks(): Promise<void> {
    this.loading.set(true);
    this.failed.set(false);
    try {
      const res = await this.api.listFieldOverrides(this.vendorId());
      this.locks.set(res.overrides);
      // A facet lock's value is a slug set; the vocabulary turns it into names.
      if (res.overrides.some((lock) => Array.isArray(lock.value))) void this.loadTaxonomy();
    } catch {
      this.failed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  /** "Correct a field". Opens from the click, never from an effect (NG0602), on the
   *  dialog's title; the records load behind it on first open. */
  protected async openForm(): Promise<void> {
    this.resetForm();
    this.dialogFor.set({ mode: 'correct' });
    this.dialog().open();
    if (this.records().length === 0) await this.loadRecords();
  }

  /** Cancel. The dialog ignores it while a write is in flight. */
  protected closeDialog(): void {
    this.dialog().close();
  }

  /**
   * The dialog has closed, so the page's region can speak (AECI-2126). Focus goes back
   * to the opener through the CDK; when a lift removed that row, to the row that took
   * its place, or the section intro when none is left (AECI-2112).
   */
  protected async onDialogClosed(result: AdminFormDialogResult): Promise<void> {
    const open = this.dialogFor();
    this.dialogFor.set(null);
    this.resetForm();
    this.liftError.set(null);
    if (result.message) this.announce.emit(result.message);
    if (!open) return;
    if (open.mode === 'correct') {
      this.refocus([this.id('open')]);
      return;
    }
    if (result.reload) await this.loadLocks();
    const next = queueFocusAfterRemoval(open.index, 1, 1, this.locks());
    this.refocus([
      this.liftTriggerId(open.lock),
      next.kind === 'row' ? this.liftTriggerId(next.row) : null,
      this.id('heading'),
    ]);
  }

  private resetForm(): void {
    this.recordKey.set('');
    this.field.set('');
    this.value.set('');
    this.terms.set(new Set());
    this.sourceUrl.set('');
    this.sourceError.set(false);
    this.reason.set('');
    this.internalNote.set('');
    this.formError.set(null);
    this.reasonError.set(false);
  }

  private async loadRecords(): Promise<void> {
    const loaded = await loadCorrectableRecords(this.api, this.vendorId(), this.vendorName());
    this.records.set(loaded.records);
    if (loaded.failed) {
      this.formError.set(
        $localize`:@@admin.fieldCorrections.error.records:Could not load this vendor's products and integrations. Only the company can be corrected for now.`,
      );
    }
  }

  protected onRecord(event: Event): void {
    this.recordKey.set((event.target as HTMLSelectElement).value);
    this.field.set('');
    this.value.set('');
    this.terms.set(new Set());
  }

  protected onField(event: Event): void {
    const field = (event.target as HTMLSelectElement).value;
    this.field.set(field);
    this.value.set('');
    // A facet starts from the product's current terms, so the admin unticks or
    // ticks the difference rather than rebuilding the set.
    this.terms.set(
      isFacetOverrideField(field) ? new Set(this.record()?.facets?.[field] ?? []) : new Set(),
    );
    if (isFacetOverrideField(field)) void this.loadTaxonomy();
  }

  protected onTerm(slug: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.terms.update((set) => {
      const next = new Set(set);
      if (checked) next.add(slug);
      else next.delete(slug);
      return next;
    });
  }

  /** At the cap, an unticked term cannot be ticked; a ticked one can always be
   *  unticked, so a set promote stored over the cap can be brought back under it. */
  protected termDisabled(slug: string): boolean {
    return this.pending() || (!this.terms().has(slug) && this.terms().size >= this.maxTerms());
  }

  /** Loads the vocabulary once. A failure leaves the slugs as labels and says so. */
  protected loadTaxonomy(): Promise<void> {
    if (this.taxonomy()) return Promise.resolve();
    // AECI-2353: the data vocabulary loads with the four facets, so one control and one
    // retry serve every set-valued field.
    this.taxonomyLoad ??= Promise.all([this.api.getTaxonomy(), this.api.getDataObjects()])
      .then(([t, d]) => {
        this.dataObjects.set(
          d.data_objects
            .map(({ slug, name }) => ({ slug, name }))
            .sort((a, b) => compareText(a.name, b.name)),
        );
        this.taxonomy.set(t);
        this.taxonomyFailed.set(false);
      })
      .catch(() => {
        this.taxonomyFailed.set(true);
        this.taxonomyLoad = null;
      });
    return this.taxonomyLoad;
  }

  private vocabularyFor(field: ProductFacetOverrideField): readonly TermOption[] {
    if (field === DATA_OBJECT_LIST_OVERRIDE_FIELD) return this.dataObjects();
    const t = this.taxonomy();
    return t ? t[FACET_VOCABULARY[field]] : [];
  }

  protected onValue(event: Event): void {
    this.value.set((event.target as HTMLInputElement | HTMLSelectElement).value);
  }

  protected onSource(event: Event): void {
    this.sourceUrl.set((event.target as HTMLInputElement).value);
    if (this.sourceError()) this.sourceError.set(false);
  }

  protected onReason(event: Event): void {
    this.reason.set((event.target as HTMLTextAreaElement).value);
    if (this.reasonError()) this.reasonError.set(false);
  }

  protected onNote(event: Event): void {
    this.internalNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected async submit(): Promise<void> {
    if (this.pending()) return;
    const record = this.record();
    const field = this.field() as FieldOverrideField;
    if (!record || !field) {
      this.formError.set(
        $localize`:@@admin.fieldCorrections.error.pick:Choose the record and the field to correct.`,
      );
      return;
    }
    const raw = this.value().trim();
    const value: FieldOverrideValue =
      this.control() === 'terms'
        ? [...this.terms()]
        : raw === ''
          ? null
          : this.control() === 'year'
            ? Number(raw)
            : raw;
    if (this.control() === 'terms' && this.terms().size > this.maxTerms()) {
      this.formError.set(
        $localize`:@@admin.fieldCorrections.error.tooManyTerms:Too many terms are ticked. Untick some to get back under ${this.maxTerms()}:MAX:.`,
      );
      return;
    }
    const parsed = parseFieldOverrideValue(record.entityType, field, value);
    if (!parsed.ok) {
      this.formError.set(
        $localize`:@@admin.fieldCorrections.error.value:This value is not valid for this field. Use the same format the vendor's own form takes.`,
      );
      return;
    }
    const source = HttpsUrlSchema.safeParse(this.sourceUrl());
    if (!source.success) {
      this.sourceError.set(true);
      this.sourceEl()?.nativeElement.focus();
      return;
    }
    if (!AdminReasonSchema.safeParse(this.reason()).success) {
      this.reasonError.set(true);
      this.reasonEl()?.nativeElement.focus();
      return;
    }
    this.pending.set(true);
    this.formError.set(null);
    try {
      const res = await this.api.setFieldOverride({
        entityType: record.entityType,
        entityId: record.id,
        field,
        value: parsed.value,
        sourceUrl: source.data,
        reason: this.reason().trim(),
        internalNote: this.internalNote(),
      });
      this.locks.update((list) => [res.override, ...list]);
      // A facet's set is now AECi's: the next correction on this page (after a lift)
      // pre-ticks it, not the set loaded before this one (AECI-1382).
      if (isFacetOverrideField(field) && Array.isArray(parsed.value)) {
        const slugs = parsed.value;
        this.records.update((list) =>
          list.map((r) =>
            r.key === record.key && r.facets
              ? { ...r, facets: { ...r.facets, [field]: slugs } }
              : r,
          ),
        );
      }
      this.dialog().finish(
        $localize`:@@admin.fieldCorrections.announce.saved:Field corrected and locked. The vendor was told, with your reason.`,
      );
    } catch (err) {
      this.formError.set(fieldCorrectionErrorMessage(err));
      // The disabled submit drops focus: move it to the refusal (AECI-1994).
      this.focusAfterRender(this.id('form-error'));
    } finally {
      this.pending.set(false);
    }
  }

  private focusAfterRender(id: string): void {
    afterNextRender(() => this.document.getElementById(id)?.focus(), { injector: this.injector });
  }

  /** A row's Lift. Opens from the click, never from an effect (NG0602). */
  protected openLift(lock: AdminFieldOverride): void {
    this.liftReason.set('');
    this.liftNote.set('');
    this.liftError.set(null);
    this.dialogFor.set({
      mode: 'lift',
      lock,
      index: this.locks().findIndex((l) => l.id === lock.id),
    });
    this.dialog().open();
  }

  protected onLiftReason(event: Event): void {
    this.liftReason.set((event.target as HTMLTextAreaElement).value);
  }

  protected onLiftNote(event: Event): void {
    this.liftNote.set((event.target as HTMLTextAreaElement).value);
  }

  protected async lift(lock: AdminFieldOverride): Promise<void> {
    if (this.pending()) return;
    if (!AdminReasonSchema.safeParse(this.liftReason()).success) {
      this.liftError.set(
        $localize`:@@admin.fieldCorrections.lift.reasonRequired:Enter a reason for the vendor. The vendor reads it in its portal messages.`,
      );
      this.liftReasonEl()?.nativeElement.focus();
      return;
    }
    this.pending.set(true);
    this.liftError.set(null);
    try {
      await this.api.liftFieldOverride(lock.id, this.liftReason().trim(), this.liftNote());
      // The row is gone: `(closed)` sends focus to the row that took its place.
      this.locks.update((list) => list.filter((l) => l.id !== lock.id));
      this.dialog().finish(
        $localize`:@@admin.fieldCorrections.announce.lifted:Lock lifted. The vendor can edit the field again and was told why.`,
      );
    } catch (err) {
      // Lost a race: someone lifted it first. Close, say so and reload the list.
      if (errorCode(err) === 'FIELD_OVERRIDE_LIFTED') {
        this.dialog().finish(fieldCorrectionErrorMessage(err), { reload: true });
      } else {
        this.liftError.set(fieldCorrectionErrorMessage(err));
        this.focusAfterRender(this.liftFormId(lock, 'error'));
      }
    } finally {
      this.pending.set(false);
    }
  }

  /** https only: a stored value that is anything else renders no link. */
  protected sourceHref(lock: AdminFieldOverride): string | null {
    return lock.source_url && isHttpsUrl(lock.source_url) ? lock.source_url : null;
  }

  protected fieldLabel(field: string): string {
    return fieldOverrideLabel(field);
  }

  protected entityLabel(type: string): string {
    switch (type) {
      case 'vendor':
        return $localize`:@@admin.fieldCorrections.entity.vendor:Company`;
      case 'product':
        return $localize`:@@admin.fieldCorrections.entity.product:Product`;
      default:
        return $localize`:@@admin.fieldCorrections.entity.integration:Integration`;
    }
  }

  protected valueLabel(lock: AdminFieldOverride): string {
    const { value, field } = lock;
    if (Array.isArray(value)) {
      if (value.length === 0) return $localize`:@@admin.fieldCorrections.value.noTerms:No terms`;
      const names = new Map(
        isFacetOverrideField(field) ? this.vocabularyFor(field).map((t) => [t.slug, t.name]) : [],
      );
      return value.map((slug) => names.get(slug) ?? slug).join(', ');
    }
    return value === null
      ? $localize`:@@admin.fieldCorrections.value.cleared:Cleared`
      : String(value);
  }

  protected directionOptions(): ReadonlyArray<{ value: string; label: string }> {
    const record = this.record();
    const a = record?.source ?? 'A';
    const b = record?.target ?? 'B';
    return [
      {
        value: 'a_to_b',
        label: $localize`:@@admin.fieldCorrections.direction.aToB:${a}:a: to ${b}:b:`,
      },
      {
        value: 'b_to_a',
        label: $localize`:@@admin.fieldCorrections.direction.bToA:${b}:b: to ${a}:a:`,
      },
      { value: 'both', label: $localize`:@@admin.fieldCorrections.direction.both:Both ways` },
    ];
  }

  protected mechanismLabel(kind: string): string {
    return mechanismKindLabel(kind);
  }

  protected id(part: string): string {
    return `admin-field-corrections-${this.vendorId()}-${part}`;
  }

  protected liftTriggerId(lock: AdminFieldOverride): string {
    return `admin-field-lock-lift-${lock.id}`;
  }

  protected liftFormId(lock: AdminFieldOverride, part: string): string {
    return `admin-field-lock-${lock.id}-${part}`;
  }
}

/** The largest page the admin list routes serve (`PageQuerySchema`). */
const PICKER_PAGE_SIZE = 100;

/**
 * Every row of a paged admin list. The picker must offer every record the vendor
 * holds, and the two lists have no search, so it reads `total` from page 1 and
 * walks the rest one page at a time. A large vendor costs a few sequential reads.
 */
export async function fetchAllPages<T>(
  fetchPage: (query: {
    page: number;
    perPage: number;
  }) => Promise<{ data: readonly T[]; total: number }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let page = 1; ; page++) {
    const res = await fetchPage({ page, perPage: PICKER_PAGE_SIZE });
    rows.push(...res.data);
    if (res.data.length === 0 || rows.length >= res.total) return rows;
  }
}

/**
 * The records a picker offers: the company, its products and its integrations. Shared by
 * "Field corrections" and "Values under review" (AECI-1238). `held` (Field corrections)
 * lists the integrations the vendor holds. `hideable` (Values under review, AECI-2315)
 * also lists every live integration touching one of its products, held or not. A
 * failed read leaves the company alone, with `failed` set.
 */
export async function loadCorrectableRecords(
  api: AdminVendorsApi,
  vendorId: string,
  vendorName: string,
  scope: 'held' | 'hideable' = 'held',
): Promise<{ records: CorrectableRecord[]; failed: boolean }> {
  const company: CorrectableRecord = {
    key: `vendor:${vendorId}`,
    entityType: 'vendor',
    id: vendorId,
    label: $localize`:@@admin.fieldCorrections.record.company:${vendorName}:name: (company)`,
  };
  try {
    const [products, integrations] = await Promise.all([
      fetchAllPages((query) => api.listProducts(vendorId, query)),
      fetchAllPages((query) => api.listIntegrations(vendorId, { ...query, scope })),
    ]);
    return {
      failed: false,
      records: [
        company,
        ...products.map(
          (p): CorrectableRecord => ({
            key: `product:${p.id}`,
            entityType: 'product',
            id: p.id,
            label: $localize`:@@admin.fieldCorrections.record.product:${p.name}:name: (product)`,
            facets: {
              category_slugs: p.category_slugs,
              audience_slugs: p.audience_slugs,
              phase_slugs: p.phase_slugs,
              trade_slugs: p.trade_slugs,
              // An API older than AECI-2353 sends neither field: no data list offered.
              data_object_slugs: p.data_object_slugs ?? [],
            },
            dataListOffered: !!p.in_product_family || (p.data_object_slugs?.length ?? 0) > 0,
          }),
        ),
        ...integrations.map((row): CorrectableRecord => {
          const entityType: FieldOverrideEntityType =
            row.anchor === 'evidenced_pair' ? 'connector_evidenced_pair' : 'integration';
          const name = row.name ?? `${row.source.name} ↔ ${row.target.name}`;
          return {
            key: `${entityType}:${row.id}`,
            entityType,
            id: row.id,
            label: $localize`:@@admin.fieldCorrections.record.integration:${name}:name: (integration)`,
            source: row.source.name,
            target: row.target.name,
            connectorPowered: row.connector_powered,
          };
        }),
      ],
    };
  } catch {
    return { records: [company], failed: true };
  }
}

function controlFor(field: string): ValueControl {
  switch (field) {
    case 'founded_year':
      return 'year';
    case 'ownership_type':
      return 'ownership';
    case 'mechanism_kind':
      return 'mechanism';
    case 'direction':
      return 'direction';
    case 'description':
      return 'textarea';
    default:
      return isFacetOverrideField(field) ? 'terms' : 'text';
  }
}

export function errorBody(err: unknown): { code: string | null; field: string | null } {
  const inner = (err as { error?: { error?: { code?: unknown; field?: unknown } } } | null)?.error
    ?.error;
  return {
    code: typeof inner?.code === 'string' ? inner.code : null,
    field: typeof inner?.field === 'string' ? inner.field : null,
  };
}

function errorCode(err: unknown): string | null {
  return errorBody(err).code;
}

/** One message per refusal the two admin routes can answer. */
export function fieldCorrectionErrorMessage(err: unknown): string {
  const { code, field } = errorBody(err);
  if (code === 'VALIDATION_FAILED' && field === 'field') {
    return $localize`:@@admin.fieldCorrections.error.field:This field cannot be corrected on this record. Choose another field.`;
  }
  if (code === 'VALIDATION_FAILED' && field === 'sourceUrl') {
    return $localize`:@@admin.fieldCorrections.error.source:The source must be a full https:// link.`;
  }
  switch (code) {
    case 'FIELD_OVERRIDE_ACTIVE':
      return $localize`:@@admin.fieldCorrections.error.active:This field is already locked. Lift the lock below before correcting it again.`;
    case 'FIELD_OVERRIDE_LIFTED':
      return $localize`:@@admin.fieldCorrections.error.lifted:This lock was already lifted. The list has been reloaded.`;
    case 'FIELD_OVERRIDE_NOT_VENDOR_HELD':
      return $localize`:@@admin.fieldCorrections.error.notVendorHeld:No vendor holds this record, so the review app and promote write it. Correct it there instead.`;
    case 'VALIDATION_FAILED':
      return $localize`:@@admin.fieldCorrections.error.validation:Check the field, the value, the source and the reason. The reason can be up to 1,000 characters.`;
    case 'RATE_LIMITED':
      return $localize`:@@admin.fieldCorrections.error.rate:Too many requests in a short time. Wait a minute and try again.`;
    default:
      return $localize`:@@admin.fieldCorrections.error.generic:Could not save the change. Try again.`;
  }
}
