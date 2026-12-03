"use client";

import { useCallback, useMemo, type CSSProperties, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { ChevronRight, Pencil, Plus } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TableCell, TableRow } from "@/components/ui/table";
import { cn, formatDateLong } from "@/lib/utils";
import { CatalogChip } from "./CatalogChip";
import { CatalogStatusIcon } from "./CatalogStatusIcon";
import {
    FROZEN_BODY_CELL_CLASS,
    FROZEN_EDGE_CLASS,
    type FrozenTaskColumnOffsets,
} from "./task-frozen-columns";
import type { TreeNode } from "../utils/tree";

import { AssigneeStack, type TaskAssigneeView } from "./AssigneeStack";
import { resolveTaskTags, TaskTagStack } from "./TaskTags";
import { parseDateOnly } from "./SingleDatePicker";
import { TaskCombobox, type TaskComboboxOption } from "./TaskCombobox";
import {
    TaskCellEditor,
    type CellEditRequest,
    type CellMemberOption,
} from "./TaskCellEditor";
import {
    TaskPriorityBadge,
    TaskStatusBadge,
    type TaskCatalogRef,
} from "./TaskRowBadges";
import type { TaskCatalogs, TaskField, TaskFieldValue, TaskTagRef } from "../hooks/useTasks";

/**
 * Everything a single row renders. Structurally satisfies `TreeSourceRow`, so `buildTree` can
 * enrich it with the computed `depth` and `children` the row is rendered from.
 *
 * Status and priority arrive already resolved (or `null` when the referenced catalog row is not
 * live) — the row never looks a label up itself. The ids ride along anyway: the in-place editor
 * needs them to open the picker on the row's current value.
 */
export interface TaskRowView {
    id: number;
    parent_id: number | null;
    sort_order: number;
    title: string;
    start_date: string | null;
    end_date: string | null;
    status_id: number;
    priority_id: number;
    status: TaskCatalogRef | null;
    priority: TaskCatalogRef | null;
    assignees: readonly TaskAssigneeView[];
    /** The tags attached to this task — ids only; `catalogs.tags` supplies the labels and colours. */
    tags: readonly TaskTagRef[];
    /** This task's answers for the department's custom columns; a column with no answer is absent. */
    custom_values: readonly TaskFieldValue[];
    /** The server's per-row edit answer — the only thing an edit affordance may be gated on. */
    can_edit: boolean;
}

/**
 * A row's optimistic display patch for the one cell being saved.
 *
 * A cell commits in place, so the row must show the new value while the write is in flight — this
 * is the ONE deliberate exception to the module's "no optimistic patching" rule. The module drops
 * the patch once its refetch (or its failure) has produced the server's answer, which is what makes
 * a failed save revert.
 */
export interface TaskRowPatch {
    title?: string;
    status?: TaskCatalogRef | null;
    priority?: TaskCatalogRef | null;
    assignees?: readonly TaskAssigneeView[];
    start_date?: string | null;
    end_date?: string | null;
    custom_values?: readonly TaskFieldValue[];
}

/** The patch's value for a key, or the row's own when the key is absent (a `null` is a real value). */
function patched<T>(patch: TaskRowPatch | undefined, key: keyof TaskRowPatch, fallback: T): T {
    if (patch === undefined) return fallback;
    const value: unknown = patch[key];
    return value === undefined ? fallback : (value as T);
}

/**
 * The visual indent stops deepening after this level; deeper rows stay flush.
 *
 * This is presentation only. `aria-level` keeps reading the true computed depth, so a level-12
 * row is still announced as level 12 even though its gutter looks the same as a level-8 row.
 */
export const MAX_INDENT_DEPTH = 8;

/**
 * Pixels of left gutter per level of visual indent.
 *
 * Sized just wider than a parent's leading group — the 24px subtask-count slot plus the 6px gap —
 * so a child's status glyph and title always clear the parent's leading block, which is what makes
 * the level step legible. The step is a runtime number and stays an INLINE STYLE (see the padding
 * application below); it can never be a Tailwind class.
 *
 * Deep levels step the full amount until the leading group plus a readable stub of the name fills
 * the cell: the indent is clamped against `TITLE_CHROME_PX + TITLE_MIN_TEXT_PX`, not against a share
 * of the column, so two rows at one level share an x and a wide column keeps stepping instead of
 * freezing early. Past that point the icon pins and the name keeps its stub — the row never spills
 * into the next column, and the level step stops rather than the text vanishing.
 */
export const INDENT_STEP_PX = 26;

/**
 * The gutter the grip lives in, left of the row's leading glyph, in pixels.
 *
 * Every row reserves it, so the grip never sits against the cell edge at depth 0 and never drifts
 * with depth: it is always the same distance from the first thing the row draws.
 */
export const GRIP_GUTTER_PX = 18;

/**
 * Breathing room between the cell's left edge and the row's first pixel of content, in pixels.
 *
 * Depth 0 has no indent of its own, so without this a top-level name sits flush against the column
 * border while every child has room to breathe. It is added to the indent, not folded into the grip
 * gutter, because the grip must stay a fixed distance from the glyph it precedes.
 */
export const TITLE_LEFT_PAD_PX = 8;

/**
 * The leading group a row draws before its name, in pixels: the 24px chevron slot, its 6px gap, the
 * 24px subtask-count slot, its 6px gap, and the 16px status glyph, with the last 6px gap left out
 * because the name's own truncation absorbs it.
 */
export const TITLE_CHROME_PX = 76;

/**
 * The name space the indent must leave behind before it stops, in pixels — roughly a dozen
 * characters at the title's 14px medium weight (≈7px each). Without it a deep row's glyph would pin
 * against the border and the name would collapse to nothing, which reads as a broken row rather than
 * as a deep one.
 */
export const TITLE_MIN_TEXT_PX = 84;

/**
 * A `YYYY-MM-DD` task date as long-form display text.
 *
 * Parsing goes through `parseDateOnly` (local calendar parts), not `new Date(value)` — a bare
 * date-only string is read as UTC midnight, which would render the previous day west of UTC. A
 * missing or malformed value renders an em dash rather than an empty cell.
 */
export function formatTaskDate(value: string | null | undefined): string {
    const date = parseDateOnly(value);
    return date === undefined ? "—" : formatDateLong(date);
}

/** Short month names, indexed by `Date.getMonth()`. A literal table, not `Intl` — see conventions §19. */
const MONTH_ABBREVIATIONS: readonly string[] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** A `YYYY-MM-DD` task date as short display text (`Sep 17, 2026`); `—` when missing or malformed. */
export function formatTaskDateCompact(value: string | null | undefined): string {
    const date = parseDateOnly(value);
    if (date === undefined) return "—";
    return `${MONTH_ABBREVIATIONS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/**
 * The start/end pair as one compact label for the read-only views. A one-sided range renders the
 * side that exists and an identical pair collapses to a single date. The editable task table does
 * NOT use this: it renders the two sides as separate, independently editable columns.
 */
export function formatTaskDateRange(
    start: string | null | undefined,
    end: string | null | undefined,
): string {
    const startDate = parseDateOnly(start);
    const endDate = parseDateOnly(end);

    if (startDate === undefined && endDate === undefined) return "—";
    if (endDate === undefined) return formatTaskDateCompact(start);
    if (startDate === undefined) return formatTaskDateCompact(end);

    const startText = formatTaskDateCompact(start);
    const endText = formatTaskDateCompact(end);
    return startText === endText ? startText : `${startText} – ${endText}`;
}

/**
 * One custom-column answer as display text.
 *
 * A `select` renders its choice's label, so a rename is reflected without touching a task row. A
 * stored id whose choice is no longer live renders the removed-choice placeholder rather than the
 * bare number — the same rule the status and priority badges follow for an unresolved reference.
 * A blank answer renders an em dash.
 */
export function formatTaskFieldValue(field: TaskField, value: string | null | undefined): string {
    if (value === null || value === undefined || value === "") return "—";
    if (field.field_type !== "select") return value;
    const option = field.options.find((candidate) => String(candidate.id) === value);
    return option?.label ?? "Removed choice";
}

/** The one display geometry of an editable cell's hit target: full-cell, left-aligned, quiet until hover. */
const CELL_BUTTON_CLASS =
    "block w-full min-w-0 cursor-pointer rounded px-1 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/**
 * A custom `select` answer as the module's chip: a live choice tints from and glyphs with its own
 * stored colour and icon. The icon is the option's identity — omitting it is what made every custom
 * column render the same fallback ring while the configuration list showed the real glyphs.
 */
function FieldChoiceChip({ field, value }: { field: TaskField; value: string | null }) {
    const option =
        value === null || value === ""
            ? undefined
            : field.options.find((candidate) => String(candidate.id) === value);

    if (option === undefined) {
        return (
            <CatalogChip
                value={null}
                placeholder={value === null || value === "" ? "Not set" : "Removed choice"}
                density="dense"
                className="max-w-full"
                data-slot={`task-field-${field.id}-badge`}
            />
        );
    }

    return (
        <CatalogChip
            value={{ label: option.label, color: option.color, icon: option.icon }}
            density="dense"
            className="max-w-full"
            data-slot={`task-field-${field.id}-badge`}
        />
    );
}

export interface TaskRowProps {
    /** The assembled node — `depth` is the true level and drives both `aria-level` and the gutter. */
    node: TreeNode<TaskRowView>;
    /** 1-based position among this node's siblings (`aria-posinset`). */
    posInSet: number;
    /** Number of siblings at this node's level (`aria-setsize`), taken from the full tree. */
    setSize: number;
    hasChildren: boolean;
    /**
     * Subtasks this row owns that the active filter is holding back. Non-zero means the chevron is
     * still drawn — a matched parent must be openable — and the badge counts these instead of the
     * children actually in the pruned node.
     */
    hiddenChildCount?: number;
    isExpanded: boolean;
    /**
     * True when the row is on-screen only as the ancestor path of a match beneath it. A filter never
     * turns a match into its subtree, so a dimmed row is context: kept for the hierarchy, not a hit.
     */
    isContext?: boolean;
    onToggleExpand: (id: number) => void;
    /** Slot for the row's overflow menu / actions. */
    actions?: ReactNode;
    /**
     * Draws the column-resize strip inside a body cell, the twin of the one in the header. Supplied
     * by `TaskTree`, which owns the width store; absent in a fixture render, where nothing resizes.
     */
    renderColumnResizeHandle?: (columnKey: string) => ReactNode;
    /**
     * The frozen-column `left` offsets, when the wide table is pinning its leading columns. Absent
     * for a plain render (a fixture, a preview), which leaves the row exactly as it was: the two
     * leading cells only become sticky when the caller supplies geometry to stick them against.
     */
    frozenColumns?: FrozenTaskColumnOffsets;
    /** The department's custom columns, rendered as extra cells after the status column. */
    fields?: readonly TaskField[];
    /** The department's catalogs — the status/priority editors' only source of options. */
    catalogs?: TaskCatalogs;
    members?: readonly CellMemberOption[];
    /**
     * The single cell currently being edited anywhere in the table (`{ taskId, column }`), or `null`.
     * Kept on the module so only ONE cell is ever open; a second click replaces it.
     */
    editingCell?: { readonly taskId: number; readonly column: string } | null;
    /** Optimistic display patches, keyed `"<taskId>:<column>"` — empty when nothing is saving. */
    cellPatches?: ReadonlyMap<string, TaskRowPatch>;
    /** Opens this row's cell editor. Absent (or `can_edit: false`) renders no edit affordance. */
    onStartCellEdit?: (taskId: number, column: string) => void;
    /** Leaves the open editor without writing. */
    onCancelCellEdit?: () => void;
    /** Saves one cell edit through the module's existing mutation path. */
    onCommitCellEdit?: (taskId: number, column: string, request: CellEditRequest) => void;
    /**
     * Opens this row's tag modal. Absent (or `can_edit: false`) leaves the Tags cell a read-only
     * stack — the same rule the assignees cell follows.
     */
    onEditTags?: (taskId: number) => void;
    /**
     * Opens the new-subtask dialog for this row, so a child is one click from the name instead of a
     * trip through the sheet. Absent (or `can_edit: false`) renders no `+` control.
     */
    onAddSubtask?: (taskId: number) => void;
    /**
     * The dnd-kit handle, supplied by the sortable wrapper. Kept as a slot so the row itself stays
     * presentational and never imports drag machinery — a row rendered without it is still a row.
     */
    dragHandle?: ReactNode;
    /** Forwarded to the `<tr>` so the sortable wrapper can measure and transform it. */
    rowRef?: Ref<HTMLTableRowElement>;
    /** Inline transform/transition from `useSortable`; empty for a plain render. */
    rowStyle?: CSSProperties;
    /** Drag-state classes merged onto the row — the row supplies nothing itself. */
    rowClassName?: string;
    /**
     * The drag activator's listeners, supplied by the sortable wrapper and spread on the `<tr>`.
     *
     * The WHOLE ROW is the activator on purpose: the user grabs the task name they are already
     * looking at, instead of aiming at a small grip in a gutter. Spread before the row's own
     * `role`/`aria-*` so the row keeps announcing itself as a row after a screen reader is told
     * "press space to pick up".
     */
    rowListeners?: HTMLAttributes<HTMLTableRowElement>;
    /**
     * The drop line this row carries, and which edge of it the line sits on. `null` on every row a
     * drag is not pointing into. One line, not a marker per intent: its distance from the left edge IS
     * the level a drop applies, so "where" and "how deep" are read from the same mark.
     */
}

/**
 * One tree row: a leading expand/collapse cell, the indented title, then the data cells.
 *
 * The expand chevron only renders for a node with children; a leaf keeps the same leading width
 * via an aria-hidden spacer so titles stay aligned across a level. Every text-bearing cell wraps
 * its value in a `max-w-full truncate` span (plus `title`) whose bound is the COLUMN's width: the
 * table is `table-fixed` and the column widths are the user's resizable ones, so a long value
 * ellipsizes to whatever the column is currently sized to and can never push its neighbours.
 *
 * When the server says the row `can_edit`, each data cell becomes an editable cell: clicking it
 * swaps the display for the column's own picker (see `TaskCellEditor`), and the row shows the new
 * value optimistically while the module saves it. The expand chevron lives in a
 * different cell and is a plain control — clicking it never opens an editor.
 */
export function TaskRow({
    node,
    posInSet,
    setSize,
    hasChildren,
    hiddenChildCount = 0,
    isExpanded,
    isContext = false,
    onToggleExpand,
    actions,
    renderColumnResizeHandle,
    frozenColumns,
    fields = [],
    catalogs,
    editingCell = null,
    cellPatches,
    onStartCellEdit,
    onCancelCellEdit,
    onCommitCellEdit,
    onEditTags,
    onAddSubtask,
    dragHandle,
    rowRef,
    rowStyle,
    rowClassName,
    rowListeners,
}: TaskRowProps) {
    const indentDepth = Math.min(node.depth, MAX_INDENT_DEPTH);
    // A filtered row can hold subtasks the pruner removed, so the badge and the chevron count the
    // real ones; without that a matched parent reads as a leaf and cannot be opened at all.
    const subtaskCount = node.children.length > 0 ? node.children.length : hiddenChildCount;
    const isHoldingHidden = node.children.length === 0 && hiddenChildCount > 0;
    const subtaskLabel = `${subtaskCount} sub-task${subtaskCount === 1 ? "" : "s"}${
        isHoldingHidden ? " hidden by the filter" : ""
    }`;
    const expandLabel = isExpanded
        ? `Collapse ${node.title}`
        : isHoldingHidden
          ? `Show ${subtaskLabel} of ${node.title}`
          : `Expand ${node.title}`;
    const titleFrozenLeft = frozenColumns?.title;

    const patchFor = useCallback(
        (column: string): TaskRowPatch | undefined => cellPatches?.get(`${node.id}:${column}`),
        [cellPatches, node.id],
    );

    const title = patched(patchFor("title"), "title", node.title);
    const statusPatch = patchFor("status");
    const status = patched(statusPatch, "status", node.status);
    const isStatusInFlight = statusPatch !== undefined;
    const priority = patched(patchFor("priority"), "priority", node.priority);
    const assignees = patched(patchFor("assignees"), "assignees", node.assignees);
    const startDate = patched(patchFor("start"), "start_date", node.start_date);
    const endDate = patched(patchFor("due"), "end_date", node.end_date);

    const statusOptions = useMemo<readonly TaskComboboxOption[]>(
        () =>
            (catalogs?.statuses ?? []).map((option) => ({
                value: String(option.id),
                label: option.label,
                color: option.color,
                icon: option.icon,
            })),
        [catalogs?.statuses],
    );

    // An edit affordance only exists when the row is editable AND the module wired the handlers —
    // a read-only row (or one rendered from fixtures) stays exactly as it was before.
    const editable =
        node.can_edit &&
        onStartCellEdit !== undefined &&
        onCancelCellEdit !== undefined &&
        onCommitCellEdit !== undefined;

    const isCellEditing = useCallback(
        (column: string): boolean =>
            editable &&
            editingCell !== null &&
            editingCell.taskId === node.id &&
            editingCell.column === column,
        [editable, editingCell, node.id],
    );

    const startEdit = useCallback(
        (column: string): void => onStartCellEdit?.(node.id, column),
        [onStartCellEdit, node.id],
    );
    const cancelEdit = useCallback((): void => onCancelCellEdit?.(), [onCancelCellEdit]);
    const commitEdit = useCallback(
        (column: string, request: CellEditRequest): void =>
            onCommitCellEdit?.(node.id, column, request),
        [onCommitCellEdit, node.id],
    );

    /*
     * The grip is the same element in both positions: before the chevron when the row has children,
     * before the status glyph when it does not. Zero-width so it never moves content, drawn 18px to
     * the left of whatever it precedes, which is what keeps its distance constant.
     */
    const gripSlot =
        dragHandle === undefined ? null : (
            <span
                aria-hidden="true"
                className="relative -mr-1.5 w-0 shrink-0 opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
            >
                <span className="pointer-events-auto absolute top-1/2 -translate-x-[18px] -translate-y-1/2">
                    {dragHandle}
                </span>
            </span>
        );
    return (
        <TableRow
            {...rowListeners}
            ref={rowRef}
            style={rowStyle}
            role="row"
            data-slot="task-tree-row"
            data-task-id={node.id}
            data-depth={node.depth}
            data-indent-depth={indentDepth}
            aria-level={node.depth + 1}
            aria-posinset={posInSet}
            aria-setsize={setSize}
            aria-expanded={hasChildren ? isExpanded : undefined}
            className={cn("group/row relative", rowClassName)}
        >
            <TableCell
                data-slot="task-title-cell"
                style={titleFrozenLeft === undefined ? undefined : { left: titleFrozenLeft }}
                className={cn(
                    "relative",
                    titleFrozenLeft === undefined
                        ? undefined
                        : cn(FROZEN_BODY_CELL_CLASS, FROZEN_EDGE_CLASS),
                )}
            >
                <div
                    className={cn(
                        "relative flex items-center gap-1.5",
                        isContext ? "text-muted-foreground" : undefined,
                    )}
                    style={{
                        paddingLeft: `min(${indentDepth * INDENT_STEP_PX + GRIP_GUTTER_PX + TITLE_LEFT_PAD_PX}px, max(0px, calc(100% - ${TITLE_CHROME_PX + TITLE_MIN_TEXT_PX}px)))`,
                    }}
                >
                    {/*
                     * The expander travels WITH the name, not in a fixed gutter: a deep row's chevron
                     * used to sit far left of its own title, which made the level step unreadable and
                     * left the reader clicking a control disconnected from its row. A leaf reserves
                     * the same 24px so siblings at one level still share a baseline.
                     */}
                    {hasChildren ? gripSlot : null}
                    {hasChildren ? (
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={expandLabel}
                            title={expandLabel}
                            aria-expanded={isExpanded}
                            data-slot="task-tree-expand"
                            onClick={() => onToggleExpand(node.id)}
                            className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
                        >
                            <ChevronRight
                                className={cn("size-3.5 transition-transform", isExpanded && "rotate-90")}
                                aria-hidden="true"
                            />
                        </Button>
                    ) : (
                        <span className="size-6 shrink-0" aria-hidden="true" />
                    )}
                    {/*
                     * The subtask-count badge follows the chevron, before the status glyph. It used
                     * to trail the title, where its position followed the resizable title column's
                     * width; anchored here it stays with the row's identity whatever the other
                     * columns are dragged to. Order: chevron, badge, status glyph, title.
                     *
                     * The badge sits in a reserved fixed-width slot on EVERY row, not only the rows
                     * that own one. A parent's leading group is [count][status][title] while a leaf's
                     * is [status][title], so without the slot a leaf's status glyph and title start
                     * one badge-width to the LEFT of its parent's — cancelling the level step and
                     * making the two levels look aligned. The slot keeps one baseline across a level.
                     */}
                    <span className="flex w-6 shrink-0 items-center justify-center">
                        {subtaskCount > 0 ? (
                            <Badge
                                variant="secondary"
                                data-slot="task-subtask-count"
                                title={subtaskLabel}
                                className="shrink-0 border-border/60 px-1.5 text-[10px] font-semibold tabular-nums text-muted-foreground"
                            >
                                <span aria-hidden="true">{subtaskCount}</span>
                                <span className="sr-only">{subtaskLabel}</span>
                            </Badge>
                        ) : null}
                    </span>
                    {/*
                     * The leading status glyph — after the subtask badge, before the title.
                     * Only a resolved FK draws one: an unresolved status already renders its own
                     * placeholder chip in the status column, so an empty slot here would merely
                     * shift the title. `density="dense"` holds the 20px row and the title truncates
                     * against the column's own width, so widening the column reveals more of it.
                     */}
                    {hasChildren ? null : gripSlot}
                    {status !== null ? (
                        editable && statusOptions.length > 0 ? (
                            <TaskCombobox
                                triggerVariant="icon"
                                ariaLabel={`Edit status for ${title}`}
                                triggerTitle={`Change status (${status.label})`}
                                searchPlaceholder="Search statuses..."
                                options={statusOptions}
                                value={String(node.status_id)}
                                disabled={isStatusInFlight}
                                clearable={false}
                                onValueChange={(next) => {
                                    if (next !== null) {
                                        commitEdit("status", { kind: "status", id: Number(next) });
                                    }
                                }}
                                triggerContent={
                                    <CatalogStatusIcon
                                        icon={status.icon}
                                        color={status.color}
                                        tone="status"
                                        density="dense"
                                    />
                                }
                            />
                        ) : (
                            <CatalogStatusIcon
                                icon={status.icon}
                                color={status.color}
                                tone="status"
                                density="dense"
                            />
                        )
                    ) : null}
                    {editable && isCellEditing("title") ? (
                        <div className="min-w-0 flex-1">
                            <TaskCellEditor
                                spec={{ kind: "title", value: title }}
                                label="Task title"
                                taskTitle={title}
                                onCommit={(request) => commitEdit("title", request)}
                                onCancel={cancelEdit}
                            />
                        </div>
                    ) : (
                        /*
                         * The name is text, not a control: renaming moved to the pencil beside it, and
                         * the row carries two hover affordances in one reserved strip so the title's
                         * truncation point does not jump between hover and rest. Hidden by opacity
                         * rather than unmounted, so tabbing to either button reveals the strip
                         * (`group-focus-within/row`) without a layout shift on mouse-over.
                         */
                        <>
                            <span className="min-w-0 flex-1 truncate font-medium" title={title}>
                                {title}
                            </span>
                            {editable ? (
                                /*
                                 * Pinned to the cell's trailing edge, not stacked after the name:
                                 * the strip used to hold 52px of layout width even while invisible,
                                 * which at a narrow title column left a deep row with no room to
                                 * print its own name. Out of flow it costs the title nothing.
                                 */
                                <span className="pointer-events-none absolute top-1/2 right-2 z-10 flex -translate-y-1/2 items-center gap-1 rounded-full bg-secondary px-1.5 py-0.5 opacity-0 ring-1 ring-border/70 shadow-sm transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                                    {onAddSubtask ? (
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon-xs"
                                            aria-label={`Add subtask to ${title}`}
                                            title="Add subtask"
                                            data-slot="task-row-add-subtask"
                                            className="cursor-pointer rounded-full bg-primary/10 text-primary transition-[transform,background-color,box-shadow,color] duration-150 hover:-translate-y-px hover:bg-primary/20 hover:shadow-sm active:translate-y-0 active:scale-90 active:bg-primary/25"
                                            onClick={() => onAddSubtask(node.id)}
                                        >
                                            <Plus className="size-3.5" aria-hidden="true" />
                                        </Button>
                                    ) : null}
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label={`Edit title for ${title}`}
                                        title={`Edit title for ${title}`}
                                        data-slot="task-row-edit-title"
                                        className="cursor-pointer rounded-full text-muted-foreground transition-[transform,background-color,box-shadow,color] duration-150 hover:-translate-y-px hover:bg-muted hover:text-foreground hover:shadow-sm active:translate-y-0 active:scale-90"
                                        onClick={() => startEdit("title")}
                                    >
                                        <Pencil className="size-3.5" aria-hidden="true" />
                                    </Button>
                                </span>
                            ) : null}
                        </>
                    )}
                </div>
                {renderColumnResizeHandle?.("title")}
            </TableCell>

            {/*
             * Tags sit immediately after the name, beside assignees: they are the at-a-glance
             * "what is this" pair with the avatars. A circle stack, and one click opens the same
             * kind of modal as assignees. The stack cannot grow the row, so the 180px default holds
             * however many tags a task carries; the `+N` pill accounts for the rest.
             */}
            <TableCell>
                {editable && onEditTags ? (
                    <button
                        type="button"
                        aria-label={`Edit tags for ${title}`}
                        title={`Edit tags for ${title}`}
                        data-slot="task-cell-edit"
                        className={cn(CELL_BUTTON_CLASS, "flex cursor-pointer justify-center")}
                        onClick={() => onEditTags(node.id)}
                    >
                        <TaskTagStack
                            tags={resolveTaskTags(node.tags, catalogs?.tags ?? [])}
                            emptyVariant="icon"
                        />
                    </button>
                ) : (
                    <div className="flex justify-center">
                        <TaskTagStack tags={resolveTaskTags(node.tags, catalogs?.tags ?? [])} />
                    </div>
                )}
            </TableCell>

            {/*
             * The assignees cell is DISPLAY ONLY: it shows the compact avatar stack. Clicking it
             * requests the assignees edit, which the module answers with the centered assignees
             * dialog — never an inline picker in this 160px column (a wrapping chip field here is
             * exactly what made the row tall and clumped before).
             *
             * Centred with its header label: the avatars are a horizontal cluster, so a centred
             * header over a left-aligned stack reads as misalignment. The edit button keeps its
             * full-cell hit target (`block w-full`) and centres its contents with flex instead.
             */}
            <TableCell className="text-center">
                {editable ? (
                    <button
                        type="button"
                        aria-label={`Edit assignees for ${title}`}
                        title={`Edit assignees for ${title}`}
                        data-slot="task-cell-edit"
                        className={cn(CELL_BUTTON_CLASS, "flex cursor-pointer justify-center")}
                        onClick={() => startEdit("assignees")}
                    >
                        <AssigneeStack assignees={assignees} emptyVariant="icon" />
                    </button>
                ) : (
                    <AssigneeStack assignees={assignees} emptyVariant="icon" className="mx-auto" />
                )}
            </TableCell>

            <TableCell>
                {editable && isCellEditing("start") ? (
                    <TaskCellEditor
                        spec={{ kind: "date", field: "start", value: startDate }}
                        label="Start date"
                        taskTitle={title}
                        onCommit={(request) => commitEdit("start", request)}
                        onCancel={cancelEdit}
                    />
                ) : editable ? (
                    <button
                        type="button"
                        aria-label={`Edit start date for ${title}`}
                        title={`Edit start date for ${title}`}
                        data-slot="task-cell-edit"
                        className={CELL_BUTTON_CLASS}
                        onClick={() => startEdit("start")}
                    >
                        <span className="block truncate text-muted-foreground">
                            {formatTaskDate(startDate)}
                        </span>
                    </button>
                ) : (
                    <span
                        className="block truncate text-muted-foreground"
                        title={`Start: ${formatTaskDate(startDate)}`}
                    >
                        {formatTaskDate(startDate)}
                    </span>
                )}
            </TableCell>

            <TableCell>
                {editable && isCellEditing("due") ? (
                    <TaskCellEditor
                        spec={{ kind: "date", field: "end", value: endDate }}
                        label="Due date"
                        taskTitle={title}
                        onCommit={(request) => commitEdit("due", request)}
                        onCancel={cancelEdit}
                    />
                ) : editable ? (
                    <button
                        type="button"
                        aria-label={`Edit due date for ${title}`}
                        title={`Edit due date for ${title}`}
                        data-slot="task-cell-edit"
                        className={CELL_BUTTON_CLASS}
                        onClick={() => startEdit("due")}
                    >
                        <span className="block truncate text-muted-foreground">
                            {formatTaskDate(endDate)}
                        </span>
                    </button>
                ) : (
                    <span
                        className="block truncate text-muted-foreground"
                        title={`Due: ${formatTaskDate(endDate)}`}
                    >
                        {formatTaskDate(endDate)}
                    </span>
                )}
            </TableCell>

            <TableCell>
                {editable && isCellEditing("priority") ? (
                    <TaskCellEditor
                        spec={{
                            kind: "catalog",
                            target: "priority",
                            options: catalogs?.priorities ?? [],
                            value: node.priority_id,
                        }}
                        label="Priority"
                        taskTitle={title}
                        onCommit={(request) => commitEdit("priority", request)}
                        onCancel={cancelEdit}
                    />
                ) : editable ? (
                    <button
                        type="button"
                        aria-label={`Edit priority for ${title}`}
                        title={`Edit priority for ${title}`}
                        data-slot="task-cell-edit"
                        className={CELL_BUTTON_CLASS}
                        onClick={() => startEdit("priority")}
                    >
                        <TaskPriorityBadge priority={priority} />
                    </button>
                ) : (
                    <TaskPriorityBadge priority={priority} />
                )}
            </TableCell>

            <TableCell>
                {editable && isCellEditing("status") ? (
                    <TaskCellEditor
                        spec={{
                            kind: "catalog",
                            target: "status",
                            options: catalogs?.statuses ?? [],
                            value: node.status_id,
                        }}
                        label="Status"
                        taskTitle={title}
                        onCommit={(request) => commitEdit("status", request)}
                        onCancel={cancelEdit}
                    />
                ) : editable ? (
                    <button
                        type="button"
                        aria-label={`Edit status for ${title}`}
                        title={`Edit status for ${title}`}
                        data-slot="task-cell-edit"
                        className={CELL_BUTTON_CLASS}
                        onClick={() => startEdit("status")}
                    >
                        <TaskStatusBadge status={status} />
                    </button>
                ) : (
                    <TaskStatusBadge status={status} />
                )}
            </TableCell>

            {fields.map((field) => {
                const column = `field-${field.id}`;
                const answer =
                    patched(patchFor(column), "custom_values", node.custom_values).find(
                        (entry) => entry.field_id === field.id,
                    )?.value ?? null;
                const text = formatTaskFieldValue(field, answer);
                const isChoice = field.field_type === "select";

                return (
                    <TableCell key={field.id}>
                        {editable && isCellEditing(column) ? (
                            <TaskCellEditor
                                spec={{ kind: "field", field, value: answer }}
                                label={field.label}
                                taskTitle={title}
                                onCommit={(request) => commitEdit(column, request)}
                                onCancel={cancelEdit}
                            />
                        ) : editable ? (
                            <button
                                type="button"
                                aria-label={`Edit ${field.label} for ${title}`}
                                title={`Edit ${field.label} for ${title}`}
                                data-slot="task-cell-edit"
                                className={CELL_BUTTON_CLASS}
                                onClick={() => startEdit(column)}
                            >
                                {isChoice ? (
                                    <FieldChoiceChip field={field} value={answer} />
                                ) : (
                                    <span className="block truncate text-muted-foreground" title={text}>
                                        {text}
                                    </span>
                                )}
                            </button>
                        ) : isChoice ? (
                            <FieldChoiceChip field={field} value={answer} />
                        ) : (
                            <span className="block truncate text-muted-foreground" title={text}>
                                {text}
                            </span>
                        )}
                    </TableCell>
                );
            })}

            <TableCell className="text-right">
                {actions ?? <span className="sr-only">No actions available</span>}
            </TableCell>
        </TableRow>
    );
}
