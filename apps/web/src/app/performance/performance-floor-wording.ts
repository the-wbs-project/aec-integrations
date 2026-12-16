import { SMALL_GROUP_FLOOR, SMALL_SAMPLE_VIEWS } from '@aeci/shared/api/vendor-performance-rules';

/**
 * PENDING RULING 2026-12-15. The operator's words for a source or country cell a vendor
 * does not see (`VENDOR_PERFORMANCE_SPEC.md` §2.4, "As built, the operator marker"). The
 * vendor's own words, "Hidden for privacy", were ruled on 2026-12-16 (ruling O).
 *
 * A vendor sees every hidden cell as "Hidden for privacy", whether it counts under the
 * floor or was hidden to protect one (`planSuppression`), so a vendor cannot tell the two
 * apart. The operator marker quotes what the vendor sees, and a reason beside it tells
 * the operator which of the two the cell is. The exact count stays in the cell.
 *
 * Every operator string about hidden cells is here, so a ruling changes one block. The
 * vendor's own words ("Hidden for privacy") are `hiddenCell`, ruled 2026-12-16.
 */
export const performanceFloorWording = () =>
  ({
    /** What the vendor sees on a hidden cell. Ruled 2026-12-16 (ruling O). */
    hiddenCell: $localize`:@@performance.floor.hiddenCell:Hidden for privacy`,
    /** The operator marker on a hidden cell: the vendor's words, quoted. */
    marker: $localize`:@@performance.floor.markerSees:Vendor sees: Hidden for privacy`,
    /** The reason beside it, for a cell under the floor. */
    reasonBelow: $localize`:@@performance.floor.reasonBelow:Under ${SMALL_GROUP_FLOOR}:FLOOR:`,
    /** The reason beside it, for a cell of the floor or more hidden to protect one. */
    reasonProtects: $localize`:@@performance.floor.reasonProtects:Protects a cell under ${SMALL_GROUP_FLOOR}:FLOOR:`,
    /** The marker on a table the vendor sees withheld for too few views. One per cause. */
    markerWithheldFew: $localize`:@@performance.floor.markerWithheldFew:Vendor sees: Too few views to break down`,
    /** Beside that marker. */
    withheldFootFew: $localize`:@@performance.floor.withheldFootFew:The period has fewer than ${SMALL_SAMPLE_VIEWS}:MIN: views, so the vendor sees no table here.`,
    /** The marker on a table the vendor sees withheld to protect small groups. */
    markerWithheldGroups: $localize`:@@performance.floor.markerWithheldGroups:Vendor sees: Withheld to protect small groups`,
    /** Beside that marker. More views would not necessarily show it. */
    withheldFootGroups: $localize`:@@performance.floor.withheldFootGroups:Too few cells could be hidden safely, so the vendor sees no table here. More views in the period would not necessarily show it.`,
    /** The legend under the two tables, operator mode. */
    operatorFoot: $localize`:@@performance.floor.operatorFootSees:"Vendor sees: Hidden for privacy" marks a cell the vendor page and its CSV show with no count, listed last. "Under ${SMALL_GROUP_FLOOR}:FLOOR:" means the cell counts fewer than ${SMALL_GROUP_FLOOR}:FLOOR:. "Protects a cell under ${SMALL_GROUP_FLOOR}:FLOOR:" means it counts ${SMALL_GROUP_FLOOR}:FLOOR: or more and is hidden so that at least 2 cells, together counting ${SMALL_GROUP_FLOOR}:FLOOR: or more, are hidden. You see the exact count here, and a total row. The vendor gets no total, because it would reveal those cells.`,
    /** The first item of the operator note at the top of the page. */
    operatorDiff: $localize`:@@performance.operator.diffHidden:Where the vendor sees "Hidden for privacy", you see the exact count, marked "Vendor sees: Hidden for privacy" with the reason it is hidden, and the table totals.`,
    /** The `small_group_suppressed` note, operator mode. */
    operatorNote: $localize`:@@performance.note.floorOperatorSees:A vendor sees the marked source and country cells as "Hidden for privacy". Some count fewer than ${SMALL_GROUP_FLOOR}:FLOOR:, and others are hidden beside them so the hidden cells together count ${SMALL_GROUP_FLOOR}:FLOOR: or more.`,
  }) as const;
