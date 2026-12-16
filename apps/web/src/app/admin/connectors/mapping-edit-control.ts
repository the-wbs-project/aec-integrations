import { HttpErrorResponse } from '@angular/common/http';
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
  type OnInit,
} from '@angular/core';

import {
  CONNECTOR_DECISION_STATUSES,
  CONNECTOR_MAPPING_CONFIDENCES,
  CONNECTOR_MAPPING_STATUSES,
  type AdminConnectorMapping,
  type ConnectorStubMappingEditResponse,
  type LinkRef,
  type UpdateConnectorStubMappingInput,
} from '@aeci/shared';

import { AecSelect, type AecSelectOption } from '../../shared/aec-select/aec-select';
import {
  ProductCombobox,
  type ProductComboboxItem,
  type ProductComboboxSearch,
} from '../../shared/product-combobox/product-combobox';
import { mappingConfidenceLabel, mappingStatusLabel } from './connector-labels';
import { MappingEditApi } from './mapping-edit-api';
import { AecFormSubmit } from '../../shared/form-field/form-submit';
import { AecButton } from '../../shared/button/button';
import {
  FIELD_HINT_CLASS,
  FIELD_INPUT_CLASS,
  FIELD_LABEL_CLASS,
} from '../../shared/form-field/form-field-classes';

/**
 * Edit one mapping on a VENDOR-MANAGED catalogue (AECI-724 — `ADMIN_PANEL_SPEC.md`
 * §5.9), over `PATCH /api/admin/connector-stub-mappings/:id`.
 *
 * ── THE HOST DECIDES WHETHER IT EXISTS ─────────────────────────────────────
 * `/admin/connectors/:id` renders this only when `managed_by = 'vendor'`. On a
 * `review`-managed catalogue the endpoint answers 409 `CATALOG_REVIEW_MANAGED`,
 * because the next sync page would overwrite the edit. A control that could only
 * ever fail is not rendered. The 409 is still handled here, for the lane being
 * reclaimed while the form is open.
 *
 * ── WHAT IT EDITS ───────────────────────────────────────────────────────────
 * The product pointer (status + product) and the depth (confidence + evidence),
 * the product found with the shared type-ahead `ProductCombobox` (AECI-1244),
 * the four columns the endpoint accepts. It sends all four on save; the server
 * answers an unchanged row as a 200 no-op that writes nothing. It says out loud
 * that saving stamps the operator as the decider, because that is what makes a
 * `mapped` row publishable on the public reach line.
 *
 * ── THE BODY OF THE HOST'S DIALOG (AECI-2549) ──────────────────────────────
 * The form, and nothing that opens it. `/admin/connectors/:id` keeps one Edit button
 * per mapping and one `aec-admin-form-dialog` outside the table, whose subtitle names
 * the listing; this is that dialog's body (DESIGN.md "The Detached-Form Rule"). The
 * dialog recreates it on every open, so it seeds its fields from `mapping` once.
 *
 * The host owns the chrome: `busyChange` keeps the dialog open while the PATCH runs,
 * `saved` hands over the sentence the host's `finish()` speaks, `cancelled` closes it,
 * and `announce` carries the product search's counts to the dialog's region. A
 * refusal stays here, in a `role="alert"` under the buttons, and the dialog stays open.
 */
@Component({
  selector: 'aec-mapping-edit-control',
  imports: [AecButton, AecFormSubmit, AecSelect, ProductCombobox],
  templateUrl: './mapping-edit-control.html',
})
export class MappingEditControl implements OnInit {
  private readonly api = inject(MappingEditApi);
  private readonly injector = inject(Injector);

  protected readonly labelClass = FIELD_LABEL_CLASS;
  protected readonly inputClass = FIELD_INPUT_CLASS;
  protected readonly hintClass = FIELD_HINT_CLASS;

  readonly mapping = input.required<AdminConnectorMapping>();
  /** The listing's label, for copy that names what is being edited. */
  readonly listing = input.required<string>();
  /** Stem for the form's `id`/`for` pairs. One control per mapping row. */
  readonly idPrefix = input.required<string>();

  /** The committed row. Emitted rather than refetched: the PATCH returns it. */
  readonly changed = output<ConnectorStubMappingEditResponse>();
  /** The save landed: what the host's dialog says as it closes. */
  readonly saved = output<string>();
  /** The product search's counts, for the dialog's live region. */
  readonly announce = output<string>();
  /** Cancel. The host closes the dialog. */
  readonly cancelled = output<void>();
  /** The PATCH is in flight: the host's dialog cannot be dismissed. */
  readonly busyChange = output<boolean>();

  protected readonly pending = signal(false);
  protected readonly failedMessage = signal('');

  protected readonly status = signal<string>('mapped');
  protected readonly product = signal<LinkRef | null>(null);
  protected readonly confidence = signal<string | null>(null);
  protected readonly evidenceUrl = signal('');

  private readonly changeButton = viewChild<ElementRef<HTMLButtonElement>>('changeButton');
  private readonly combobox = viewChild(ProductCombobox);

  /** The public product search, A to Z. */
  protected readonly search: ProductComboboxSearch = (query) => this.api.searchProducts(query);

  /** §9a.4: `mapped` / `ruled_out` name a product, the decision statuses name none. */
  protected readonly namesProduct = computed(
    () => !(CONNECTOR_DECISION_STATUSES as readonly string[]).includes(this.status()),
  );

  protected readonly statusOptions: readonly AecSelectOption[] = CONNECTOR_MAPPING_STATUSES.map(
    (value) => ({ value, label: mappingStatusLabel(value) }),
  );
  protected readonly confidenceOptions: readonly AecSelectOption[] = [
    { value: null, label: mappingConfidenceLabel(null) },
    ...CONNECTOR_MAPPING_CONFIDENCES.map((value) => ({
      value,
      label: mappingConfidenceLabel(value),
    })),
  ];

  /** Seed the fields from the row the dialog opened on. */
  ngOnInit(): void {
    const m = this.mapping();
    this.status.set(m.status);
    this.product.set(m.product);
    this.confidence.set(m.confidence);
    this.evidenceUrl.set(m.evidence_url ?? '');
  }

  protected cancel(): void {
    if (this.pending()) return;
    this.cancelled.emit();
  }

  /**
   * Escape on an open list (the product search's or a select's) closes that list
   * only. The CDK closes the dialog from a listener on the document, so the event
   * stops here. The list's own handler has already run.
   */
  protected onEscape(event: Event): void {
    const target = event.target as HTMLElement | null;
    if (target?.getAttribute('aria-expanded') !== 'true') return;
    event.stopPropagation();
  }

  protected onStatusChange(value: string | null): void {
    if (value) this.status.set(value);
  }

  protected onConfidenceChange(value: string | null): void {
    this.confidence.set(value);
  }

  protected onEvidenceInput(event: Event): void {
    this.evidenceUrl.set((event.target as HTMLInputElement).value);
  }

  protected chooseProduct(product: ProductComboboxItem): void {
    this.product.set({ id: product.id, name: product.name, slug: product.slug });
    // The picker unmounts, so focus moves to the control that brings it back.
    afterNextRender(() => this.changeButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected clearProduct(): void {
    this.product.set(null);
    afterNextRender(() => this.combobox()?.focus(), { injector: this.injector });
  }

  protected async submit(): Promise<void> {
    if (this.pending()) return;
    const namesProduct = this.namesProduct();
    const product = namesProduct ? this.product() : null;
    if (namesProduct && !product) {
      this.failedMessage.set(
        $localize`:@@admin.connectors.mapping.error.needsProduct:Choose the product this listing is, or pick a status that names none.`,
      );
      return;
    }
    const evidence = this.evidenceUrl().trim();
    const body: UpdateConnectorStubMappingInput = {
      status: this.status() as UpdateConnectorStubMappingInput['status'],
      productId: product?.id ?? null,
      confidence: this.confidence() as UpdateConnectorStubMappingInput['confidence'],
      evidenceUrl: evidence === '' ? null : evidence,
    };

    this.failedMessage.set('');
    this.setPending(true);
    try {
      const result = await this.api.updateMapping(this.mapping().id, body);
      this.setPending(false);
      this.changed.emit(result);
      const listing = this.listing();
      this.saved.emit(
        result.changed
          ? $localize`:@@admin.connectors.mapping.announce.saved:Mapping for ${listing}:LISTING: saved.`
          : $localize`:@@admin.connectors.mapping.announce.unchanged:Nothing changed on the mapping for ${listing}:LISTING:.`,
      );
    } catch (err) {
      this.setPending(false);
      this.failedMessage.set(messageForError(err));
    }
  }

  /** Set before the PATCH and cleared before any output, so the host's dialog is
   *  closable again by the time `saved` asks it to finish. */
  private setPending(value: boolean): void {
    this.pending.set(value);
    this.busyChange.emit(value);
  }
}

/** The endpoint's refusals, each in words the operator can act on. */
function messageForError(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    const code = (err.error as { error?: { code?: string; message?: string } } | null)?.error;
    if (code?.code === 'CATALOG_REVIEW_MANAGED') {
      return $localize`:@@admin.connectors.mapping.error.reviewManaged:This catalogue went back to the review app, so the edit was not saved. Reload to see where it stands.`;
    }
    if (code?.code === 'MAPPING_CONFLICT') {
      return $localize`:@@admin.connectors.mapping.error.conflict:This listing already has that mapping, or already carries a listing-level decision. Edit that row instead.`;
    }
    if (err.status === 422 || err.status === 400) {
      return $localize`:@@admin.connectors.mapping.error.invalid:Check the product and the evidence link. The evidence link must start with https://.`;
    }
    if (err.status === 404) {
      return $localize`:@@admin.connectors.mapping.error.gone:This mapping no longer exists. Reload the page.`;
    }
    if (err.status === 403) {
      return $localize`:@@admin.connectors.mapping.error.forbidden:You do not have permission to edit mappings.`;
    }
  }
  return $localize`:@@admin.connectors.mapping.error.failed:Something went wrong. Please try again.`;
}
