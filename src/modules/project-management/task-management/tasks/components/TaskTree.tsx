"use client";

import { Fragment, useCallback, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, ListTree, RotateCcw, TriangleAlert } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { flattenVisible, type TreeNode } from "../utils/tree";
import { useTaskColumnWidths } from "../hooks/useTaskColumnWidths";

import { AssigneeStack } from "./AssigneeStack";
import { CatalogStatusIcon } from "./CatalogStatusIcon";
import { ColumnResizeHandle } from "./ColumnResizeHandle";
import { isResizableTaskColumnKey, minTaskColumnWidth } from "./task-column-widths";
import {
    FROZEN_EDGE_CLASS,
    FROZEN_HEADER_CELL_CLASS,
    FROZEN_TASK_COLUMN_KEYS,
    frozenTaskColumnOffsets,
    isFrozenTaskColumnKey,
} from "./task-frozen-columns";
import {
    INDENT_STEP_PX,
    MAX_INDENT_DEPTH,
    TaskRow,
    formatTaskDate,
    formatTaskFieldValue,
    type TaskRowPatch,
    type TaskRowProps,
    type TaskRowView,
} from "./TaskRow";
import { TaskPriorityBadge, TaskStatusBadge } from "./TaskRowBadges";
import { TaskCombobox, type TaskComboboxOption } from "./TaskCombobox";
import { resolveTaskTags, TaskTagStack } from "./TaskTags";
import type { CellEditRequest, CellMemberOption } from "./TaskCellEditor";
import type { TaskCatalogs, TaskField } from "../hooks/useTasks";

function subtaskLabel(count: number): string {
    return `${count} sub-task${count === 1 ? "" : "s"}`;
}

interface TaskTreeColumn {
    key: string;
    label: string;
    /** Column holds no visible title (a control or an actions gutter). */
    srOnly?: boolean;
    /**
     * Overrides the header's default left alignment. The actions gutter is the only right-aligned
     * column; assignees is centred so its label sits over its centred cell content.
     */
    align?: "right" | "center";
}

/**
 * The fixed columns, in order — the custom columns and the actions gutter are appended at render
 * time, so this is only the part that never varies.
 *
 * There are no width classes here any more: every column's width is a RUNTIME number applied through
 * the table's `<colgroup>` (see `task-column-widths.ts` for the defaults and floors). The defaults
 * are the INITIAL layout only — the page is full-width now, so once the department's columns (custom
 * columns included) outgrow the viewport the grid scrolls inside its own container instead.
 *
 * Order: task title, tags and assignees, then start, due, priority, status;
 * the custom columns follow the fixed set and the actions gutter is appended last. Tags and
 * assignees are the two at-a-glance "what is this and who has it" cells, so they sit immediately
 * after the name; the scheduling and catalog cells follow.
 */
const BASE_COLUMNS: readonly TaskTreeColumn[] = [
    { key: "title", label: "Task" },
    { key: "tags", label: "Tags", align: "center" },
    { key: "assignees", label: "Assignees", align: "center" },
    { key: "start", label: "Start" },
    { key: "due", label: "Due" },
    { key: "priority", label: "Priority" },
    { key: "status", label: "Status" },
];

/** The actions gutter is always last, whatever the department has added. */
const ACTIONS_COLUMN: TaskTreeColumn = {
    key: "actions",
    label: "Actions",
    srOnly: true,
    align: "right",
};

/**
 * The rendered columns: the fixed set, then one per custom column, then the actions gutter.
 *
 * A custom column's key is the `field-<id>` form the width store persists, so a resized custom
 * column is remembered individually rather than sharing the fixed set's widths.
 */
function buildColumns(fields: readonly TaskField[]): TaskTreeColumn[] {
    return [
        ...BASE_COLUMNS,
        ...fields.map((field) => ({
            key: `field-${field.id}`,
            label: field.label,
        })),
        ACTIONS_COLUMN,
    ];
}

interface SiblingPosition {
    posInSet: number;
    setSize: number;
}

/**
 * Maps every node to its 1-based position among its siblings and its level's size.
 *
 * Taken from the FULL tree, not from the visible projection: `aria-setsize` must not shrink when
 * a sibling is collapsed. Iterative breadth-first, so an arbitrarily deep tree cannot overflow the
 * call stack.
 */
function computeSiblingPositions(
    roots: readonly TreeNode<TaskRowView>[],
): Map<number, SiblingPosition> {
    const positions = new Map<number, SiblingPosition>();
    let frontier: TreeNode<TaskRowView>[][] = roots.length > 0 ? [[...roots]] : [];

    while (frontier.length > 0) {
        const next: TreeNode<TaskRowView>[][] = [];
        for (const siblings of frontier) {
            siblings.forEach((node, index) => {
                positions.set(node.id, { posInSet: index + 1, setSize: siblings.length });
                if (node.children.length > 0) next.push(node.children);
            });
        }
        frontier = next;
    }

    return positions;
}

export interface TaskTreeProps {
    /**
     * The department's (already filtered) forest from `buildTree` / `pruneForest` — never a
     * flattened list. Even when `rows` is supplied this stays the FULL forest: it is what supplies
     * each rendered row's `children` (the chevron and the subtask-count badge) and the sibling
     * positions behind `aria-posinset` / `aria-setsize`, so both stay correct when a page boundary
     * splits a sibling set.
     */
    roots: readonly TreeNode<TaskRowView>[];
    /**
     * The rows to render, in render order. Omit it and the tree flattens `roots` itself through
     * `flattenVisible` (the everything-fits case). The pager supplies an explicit page slice here,
     * because the pager counts ROWS: the rows rendered must be exactly the rows it counted, so the
     * tree must not re-expand a sliced row and pull in children beyond the page.
     */
    rows?: readonly TreeNode<TaskRowView>[];
    /** Ids whose children are currently shown. */
    expandedIds: ReadonlySet<number>;
    onToggleExpand: (id: number) => void;
    isLoading?: boolean;
    /** A non-empty string renders the persistent error state (with `onRetry` when supplied). */
    error?: string | null;
    onRetry?: () => void;
    /** One short sentence for the empty state. */
    emptyMessage?: string;
    /** Slot for the dnd-kit handle in each wide row's leading gutter. */
    renderDragHandle?: (node: TreeNode<TaskRowView>) => ReactNode;
    /** Slot for each row's actions menu. */
    renderActions?: (node: TreeNode<TaskRowView>) => ReactNode;
    /**
     * Overrides how a data row is rendered. Defaults to `TaskRow`; the List view passes a wrapper
     * that renders it inside its sortable shell, while the tree keeps owning the aria/computed props.
     */
    renderRow?: (props: TaskRowProps) => ReactNode;
    /** The department's custom columns — one extra table column and one extra card field each. */
    fields?: readonly TaskField[];
    /**
     * In-place editing seam. When `onStartCellEdit` is supplied the WIDE table's data cells become
     * editable; the narrow-viewport card below `xl` stays a read-only projection, because it has no
     * per-column cell to swap an editor into.
     */
    catalogs?: TaskCatalogs;
    members?: readonly CellMemberOption[];
    editingCell?: { readonly taskId: number; readonly column: string } | null;
    cellPatches?: ReadonlyMap<string, TaskRowPatch>;
    onStartCellEdit?: (taskId: number, column: string) => void;
    onCancelCellEdit?: () => void;
    onCommitCellEdit?: (taskId: number, column: string, request: CellEditRequest) => void;
    /**
     * Opens a row's tag modal — the same one-click affordance the assignees cell has. The stack is
     * the button's face, so a 180px column never has to grow to fit a picker.
     */
    onEditTags?: (taskId: number) => void;
    /** Opens the new-subtask dialog for a row, from the `+` beside its name. */
    onAddSubtask?: (taskId: number) => void;
    /**
     * Ids on screen only as the ancestor path of a match. Their rows render muted: they are the
     * hierarchy the match lives in, not results. Empty when nothing is filtered.
     */
    contextIds?: ReadonlySet<number>;
    /**
     * How many subtasks each row really has, for rows whose children the active filter is holding
     * back. A matched parent renders without children in the pruned forest, so this is what keeps
     * its chevron — and the count it carries — on screen. Empty when nothing is filtered.
     */
    hiddenChildCount?: ReadonlyMap<number, number>;
    className?: string;
    /** Accessible name of the grid. */
    "aria-label"?: string;
}

interface StatePanelProps {
    icon: ReactNode;
    message: ReactNode;
    pulse?: boolean;
    onRetry?: () => void;
}

/** The narrow-viewport counterpart of a table state row (below `xl` there is no table to put it in). */
function StatePanel({ icon, message, pulse = false, onRetry }: StatePanelProps) {
    return (
        <div
            data-slot="task-tree-state-panel"
            className="flex h-48 flex-col items-center justify-center gap-3 rounded-2xl border border-border/50 bg-card p-6 text-center shadow-sm"
        >
            {icon}
            <p className={cn("text-sm text-muted-foreground", pulse && "animate-pulse")}>{message}</p>
            {onRetry && (
                <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                    <RotateCcw className="size-4" aria-hidden="true" />
                    Try again
                </Button>
            )}
        </div>
    );
}

/**
 * The task tree's table shell.
 *
 * A tree cannot be expressed by the generic shared data table — that table has no expand rows, no
 * indentation and no `aria-level` — so this composes the raw `Table` primitives directly. It owns
 * the header, the loading / empty / error states and the horizontal-scroll wrapper, and delegates
 * each data row to `TaskRow`.
 *
 * Wide viewports get the table; below `xl` the same rows render as a stacked card list carrying the
 * same fields and the same actions, because a 7-column grid is unusable on a phone. Loading, empty
 * and error states are shown on BOTH surfaces so the narrow view is never blank.
 *
 * Purely presentational: rows, expansion state and catalogs arrive as props, so it mounts with
 * fixtures and no API.
 */
export function TaskTree({
    roots,
    rows,
    expandedIds,
    onToggleExpand,
    isLoading = false,
    error = null,
    onRetry,
    emptyMessage = "No tasks found.",
    renderDragHandle,
    renderActions,
    renderRow,
    fields = [],
    catalogs,
    members,
    editingCell = null,
    cellPatches,
    onStartCellEdit,
    onCancelCellEdit,
    onCommitCellEdit,
    onEditTags,
    onAddSubtask,
    contextIds,
    hiddenChildCount,
    className,
    "aria-label": ariaLabel = "Task list",
}: TaskTreeProps) {
    // The pager's slice is rendered verbatim when given; otherwise the tree flattens the forest
    // itself. `roots` is still the FULL forest either way, so `positions` stays whole-forest.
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

    const visible = useMemo(
        () => rows ?? flattenVisible(roots, expandedIds),
        [rows, roots, expandedIds],
    );
    const positions = useMemo(() => computeSiblingPositions(roots), [roots]);
    const columns = useMemo(() => buildColumns(fields), [fields]);

    const { widthFor, setColumnWidth } = useTaskColumnWidths();

    /**
     * The width each column is showing WHILE it is being dragged, overriding the committed store.
     * It lives here, not in the hook, so a pointer move re-renders the grid without writing storage;
     * a release clears the entry and commits the final number through the hook.
     */
    const [liveWidths, setLiveWidths] = useState<Readonly<Partial<Record<string, number>>>>({});

    const widthOf = useCallback(
        (columnKey: string): number => liveWidths[columnKey] ?? widthFor(columnKey),
        [liveWidths, widthFor],
    );

    const handleColumnResize = useCallback((columnKey: string, width: number): void => {
        setLiveWidths((previous) => ({ ...previous, [columnKey]: width }));
    }, []);

    const handleColumnResizeCommit = useCallback(
        (columnKey: string, width: number): void => {
            setLiveWidths((previous) => {
                if (!(columnKey in previous)) return previous;
                const next = { ...previous };
                delete next[columnKey];
                return next;
            });
            setColumnWidth(columnKey, width);
        },
        [setColumnWidth],
    );

    /**
     * Widths are stored in pixels but rendered as SHARES of the row, so the grid always fits its
     * container. A horizontal scroll box would be the sticky labels' scrollport, and they would
     * ride away with the rows; fitting instead keeps every column on screen. Dragging a boundary
     * still changes how much of the row that column takes.
     */
    const columnWidthPercent = useMemo(() => {
        const total = columns.reduce((sum, column) => sum + widthOf(column.key), 0);
        return new Map(
            columns.map((column) => [column.key, (widthOf(column.key) / total) * 100] as const),
        );
    }, [columns, widthOf]);

    const columnLabelByKey = useMemo(
        () => new Map(columns.map((column) => [column.key, column.label] as const)),
        [columns],
    );

    /**
     * The SAME handle the header draws, repeated inside the TASK NAME cell so the boundary is
     * grabbable where the rows are — the header scrolls away, and users reach for the line they see.
     * Only that one column: every other body boundary would be a permanent rule the grid never had.
     * Pointer-only: one tab stop per cell per row would bury every other control in the table.
     */
    const renderColumnResizeHandle = useCallback(
        (columnKey: string): ReactNode => {
            if (columnKey !== "title") return null;
            return (
                <ColumnResizeHandle
                    columnKey={columnKey}
                    label={columnLabelByKey.get(columnKey) ?? columnKey}
                    width={widthOf(columnKey)}
                    minWidth={minTaskColumnWidth(columnKey)}
                    onResize={handleColumnResize}
                    onResizeCommit={handleColumnResizeCommit}
                    isKeyboardReachable={false}
                    tone="cell"
                />
            );
        },
        [columnLabelByKey, widthOf, handleColumnResize, handleColumnResizeCommit],
    );

    /**
     * The frozen leading columns' offsets, resolved from the SAME `widthOf` the `<colgroup>` uses —
     * including a live drag width, so the offset moves on the very frame the column does. The
     * title's `left` is the cumulative width of everything frozen before it, never a literal.
     */
    const frozenOffsets = useMemo(() => frozenTaskColumnOffsets(widthOf), [widthOf]);
    const lastFrozenColumnKey = FROZEN_TASK_COLUMN_KEYS[FROZEN_TASK_COLUMN_KEYS.length - 1];

    const showError = error !== null && error !== "";
    const isEmpty = !isLoading && !showError && visible.length === 0;
    const columnCount = columns.length;

    const loadingRow = (
        <TableRow data-slot="task-tree-loading">
            <TableCell colSpan={columnCount} className="h-48 text-center">
                <div className="flex flex-col items-center justify-center gap-3">
                    <Spinner className="size-6 text-muted-foreground" />
                    <p className="animate-pulse text-sm text-muted-foreground">Loading tasks…</p>
                </div>
            </TableCell>
        </TableRow>
    );

    const emptyRow = (
        <TableRow data-slot="task-tree-empty">
            <TableCell colSpan={columnCount} className="h-48 text-center">
                <div className="flex flex-col items-center justify-center gap-2">
                    <ListTree className="size-8 text-muted-foreground/50" aria-hidden="true" />
                    <p className="text-sm text-muted-foreground">{emptyMessage}</p>
                </div>
            </TableCell>
        </TableRow>
    );

    const errorRow = (
        <TableRow data-slot="task-tree-error">
            <TableCell colSpan={columnCount} className="h-48 text-center">
                <div className="flex flex-col items-center justify-center gap-3" role="alert">
                    <TriangleAlert className="size-8 text-destructive" aria-hidden="true" />
                    <p className="text-sm text-muted-foreground">{error}</p>
                    {onRetry && (
                        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                            <RotateCcw className="size-4" aria-hidden="true" />
                            Try again
                        </Button>
                    )}
                </div>
            </TableCell>
        </TableRow>
    );

    return (
        <div data-slot="task-tree" className={cn("space-y-3", className)}>
            <div className="xl:hidden">
                {isLoading ? (
                    <StatePanel
                        icon={<Spinner className="size-6 text-muted-foreground" />}
                        message="Loading tasks…"
                        pulse
                    />
                ) : showError ? (
                    <StatePanel
                        icon={<TriangleAlert className="size-8 text-destructive" aria-hidden="true" />}
                        message={error}
                        onRetry={onRetry}
                    />
                ) : isEmpty ? (
                    <StatePanel
                        icon={<ListTree className="size-8 text-muted-foreground/50" aria-hidden="true" />}
                        message={emptyMessage}
                    />
                ) : (
                    <ul
                        data-slot="task-tree-cards"
                        className="divide-y divide-border rounded-2xl border border-border/50 bg-card shadow-sm"
                    >
                        {visible.map((node) => {
                            const position = positions.get(node.id) ?? { posInSet: 1, setSize: 1 };
                            const hiddenCount = hiddenChildCount?.get(node.id) ?? 0;
                            const hasChildren = node.children.length > 0 || hiddenCount > 0;
                            const isExpanded = expandedIds.has(node.id);
                            const indentDepth = Math.min(node.depth, MAX_INDENT_DEPTH);
                            const expandLabel = isExpanded ? `Collapse ${node.title}` : `Expand ${node.title}`;
                            const startText = formatTaskDate(node.start_date);
                            const endText = formatTaskDate(node.end_date);
                            const cardStatusPatch = cellPatches?.get(`${node.id}:status`);
                            const cardStatus =
                                cardStatusPatch?.status !== undefined
                                    ? cardStatusPatch.status
                                    : node.status;
                            const isCardStatusInFlight = cardStatusPatch !== undefined;

                            return (
                                <li
                                    key={node.id}
                                    data-slot="task-tree-card"
                                    data-task-id={node.id}
                                    data-depth={node.depth}
                                    data-indent-depth={indentDepth}
                                    aria-level={node.depth + 1}
                                    aria-posinset={position.posInSet}
                                    aria-setsize={position.setSize}
                                    className="p-3"
                                >
                                    <div
                                        className="flex items-start gap-2"
                                        style={{ paddingLeft: indentDepth * INDENT_STEP_PX }}
                                    >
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
                                                className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                                            >
                                                <ChevronRight
                                                    className={cn(
                                                        "size-3.5 transition-transform",
                                                        isExpanded && "rotate-90",
                                                    )}
                                                    aria-hidden="true"
                                                />
                                            </Button>
                                        ) : (
                                            /*
                                             * A leaf reserves the chevron's 24px so its content starts at
                                             * the same x as a sibling that owns one. In this inline card —
                                             * unlike the wide table, which holds the chevron in a separate
                                             * expand column — the missing chevron would exactly cancel the
                                             * level step and land a depth-1 child on its parent's content.
                                             */
                                            <span className="size-6 shrink-0" aria-hidden="true" />
                                        )}

                                        <div className="min-w-0 flex-1 space-y-1.5">
                                            <div className="flex items-center gap-1.5">
                                                {/*
                                                 * The subtask-count badge leads the card's heading row
                                                 * (chevron, badge, status glyph, title) so it stays
                                                 * anchored to the row's identity instead of trailing
                                                 * the flexible title. Like the wide table it sits in a
                                                 * reserved fixed-width slot on every row, so a leaf's
                                                 * status glyph and title share a parent's baseline.
                                                 */}
                                                <span className="flex w-6 shrink-0 items-center justify-center">
                                                    {hasChildren ? (
                                                        <Badge
                                                            variant="secondary"
                                                            data-slot="task-subtask-count"
                                                            title={subtaskLabel(node.children.length)}
                                                            className="shrink-0 border-border/60 px-1.5 text-[10px] font-semibold tabular-nums text-muted-foreground"
                                                        >
                                                            <span aria-hidden="true">{node.children.length}</span>
                                                            <span className="sr-only">
                                                                {subtaskLabel(node.children.length)}
                                                            </span>
                                                        </Badge>
                                                    ) : null}
                                                </span>
                                                {/*
                                                 * The card's leading status glyph, mirroring the wide
                                                 * table: after the subtask badge, before the title.
                                                 * An unresolved FK draws nothing — the badge strip
                                                 * below already carries the placeholder.
                                                 */}
                                                {cardStatus !== null ? (
                                                    node.can_edit &&
                                                    onCommitCellEdit !== undefined &&
                                                    statusOptions.length > 0 ? (
                                                        <TaskCombobox
                                                            triggerVariant="icon"
                                                            ariaLabel={`Edit status for ${node.title}`}
                                                            triggerTitle={`Change status (${cardStatus.label})`}
                                                            searchPlaceholder="Search statuses..."
                                                            options={statusOptions}
                                                            value={String(node.status_id)}
                                                            disabled={isCardStatusInFlight}
                                                            clearable={false}
                                                            onValueChange={(next) => {
                                                                if (next !== null) {
                                                                    onCommitCellEdit(
                                                                        node.id,
                                                                        "status",
                                                                        {
                                                                            kind: "status",
                                                                            id: Number(next),
                                                                        },
                                                                    );
                                                                }
                                                            }}
                                                            triggerContent={
                                                                <CatalogStatusIcon
                                                                    icon={cardStatus.icon}
                                                                    color={cardStatus.color}
                                                                    tone="status"
                                                                    density="dense"
                                                                />
                                                            }
                                                        />
                                                    ) : (
                                                        <CatalogStatusIcon
                                                            icon={cardStatus.icon}
                                                            color={cardStatus.color}
                                                            tone="status"
                                                            density="dense"
                                                        />
                                                    )
                                                ) : null}
                                                <p
                                                    className="min-w-0 break-words text-sm font-medium"
                                                    title={node.title}
                                                >
                                                    {node.title}
                                                </p>
                                            </div>
                                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                                <AssigneeStack assignees={node.assignees} max={2} emptyVariant="icon" />
                                                <span title={`Start: ${startText}`}>Start: {startText}</span>
                                                <span title={`Due: ${endText}`}>Due: {endText}</span>
                                            </div>
                                            <div
                                                data-slot="task-row-badges"
                                                className="flex flex-wrap items-center gap-1.5"
                                            >
                                                <TaskPriorityBadge priority={node.priority} />
                                                <TaskStatusBadge status={cardStatus} />
                                                {node.can_edit && onEditTags ? (
                                                    <button
                                                        type="button"
                                                        aria-label={`Edit tags for ${node.title}`}
                                                        title={`Edit tags for ${node.title}`}
                                                        className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                                        onClick={() => onEditTags(node.id)}
                                                    >
                                                        <TaskTagStack
                                                            tags={resolveTaskTags(node.tags, catalogs?.tags ?? [])}
                                                            emptyVariant="icon"
                                                        />
                                                    </button>
                                                ) : (
                                                    <TaskTagStack
                                                        tags={resolveTaskTags(node.tags, catalogs?.tags ?? [])}
                                                    />
                                                )}
                                            </div>
                                            {fields.length > 0 ? (
                                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                                    {fields.map((field) => {
                                                        const answer =
                                                            node.custom_values.find(
                                                                (entry) => entry.field_id === field.id,
                                                            )?.value ?? null;
                                                        return (
                                                            <span key={field.id} className="inline-flex items-center gap-1">
                                                                <span className="font-medium">{field.label}:</span>
                                                                <span>{formatTaskFieldValue(field, answer)}</span>
                                                            </span>
                                                        );
                                                    })}
                                                </div>
                                            ) : null}
                                        </div>

                                        {renderActions?.(node)}
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>

            {/* The labels pin against the WINDOW, and the rows scroll with the page — no inner scroll
                box. That needs no scrollport between the header and the viewport, so the shared
                `Table`'s own `overflow-x-auto` container is neutralised here; a wide table then
                scrolls horizontally with the page like any other content. */}
            <div className="hidden xl:block [&_[data-slot=table-container]]:overflow-visible">
                <div className="isolate rounded-2xl border border-border/50 bg-card shadow-sm">
                    {/*
                     * `table-fixed` makes the `<colgroup>` the single source of column geometry, so
                     * the header and every body cell share it and cannot drift; the widths are the
                     * live runtime numbers from `useTaskColumnWidths`.
                     */}
                    <Table
                        role="treegrid"
                        aria-label={ariaLabel}
                        className="table-fixed"
                    >
                        <colgroup>
                            {columns.map((column) => (
                                <col
                                    key={column.key}
                                    style={{ width: `${(columnWidthPercent.get(column.key) ?? 0).toFixed(4)}%` }}
                                />
                            ))}
                        </colgroup>
                        <TableHeader className="bg-muted/30">
                            <TableRow>
                                {columns.map((column) => {
                                    const columnKey = column.key;
                                    const frozenLeft = isFrozenTaskColumnKey(columnKey)
                                        ? frozenOffsets[columnKey]
                                        : undefined;
                                    return (
                                        <TableHead
                                            key={columnKey}
                                            scope="col"
                                            style={frozenLeft === undefined ? undefined : { left: frozenLeft }}
                                            className={cn(
                                                // `sticky` is a positioned box, so it anchors the resize
                                                // handle just as the old `relative` did. Every header cell
                                                // is pinned vertically as well — the labels stay on screen
                                                // when the table scrolls — and carries its own background or
                                                // the rows would show through it.
                                                frozenLeft === undefined
                                                    ? "sticky -top-4 z-20 bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))]"
                                                    : FROZEN_HEADER_CELL_CLASS,
                                                frozenLeft !== undefined &&
                                                    columnKey === lastFrozenColumnKey &&
                                                    FROZEN_EDGE_CLASS,
                                                column.align === "right" && "text-right",
                                                column.align === "center" && "text-center",
                                            )}
                                        >
                                            {column.srOnly ? <span className="sr-only">{column.label}</span> : column.label}
                                            {/*
                                             * Only data columns are resizable. The structural gutters
                                             * (`expand`, `actions`) render no handle — their widths are
                                             * fixed layout geometry, not a user preference — so they can
                                             * never be dragged or keyboard-nudged. `isResizableTaskColumnKey`
                                             * is the single source of truth shared with the width store.
                                             */}
                                            {isResizableTaskColumnKey(columnKey) ? (
                                                <ColumnResizeHandle
                                                    columnKey={column.key}
                                                    label={column.label}
                                                    width={widthOf(column.key)}
                                                    minWidth={minTaskColumnWidth(column.key)}
                                                    onResize={handleColumnResize}
                                                    onResizeCommit={handleColumnResizeCommit}
                                                />
                                            ) : null}
                                        </TableHead>
                                    );
                                })}
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {isLoading
                                ? loadingRow
                                : showError
                                  ? errorRow
                                  : isEmpty
                                    ? emptyRow
                                    : visible.map((node) => {
                                          const position = positions.get(node.id) ?? { posInSet: 1, setSize: 1 };
                                          const hiddenCount = hiddenChildCount?.get(node.id) ?? 0;
                                          const hasChildren = node.children.length > 0 || hiddenCount > 0;
                                          const rowProps: TaskRowProps = {
                                              node,
                                              posInSet: position.posInSet,
                                              setSize: position.setSize,
                                              hasChildren,
                                              hiddenChildCount: hiddenCount,
                                              isContext: contextIds?.has(node.id) ?? false,
                                              isExpanded: expandedIds.has(node.id),
                                              onToggleExpand,
                                              dragHandle: renderDragHandle?.(node),
                                              actions: renderActions?.(node),
                                              frozenColumns: frozenOffsets,
                                              fields,
                                              catalogs,
                                              members,
                                              editingCell,
                                              cellPatches,
                                              onStartCellEdit,
                                              onCancelCellEdit,
                                              onCommitCellEdit,
                                              onEditTags,
                                              onAddSubtask,
                                              renderColumnResizeHandle,
                                          };
                                          const rendered = renderRow
                                              ? renderRow(rowProps)
                                              : <TaskRow {...rowProps} />;
                                          return <Fragment key={node.id}>{rendered}</Fragment>;
                                      })}
                        </TableBody>
                    </Table>
                </div>
            </div>
        </div>
    );
}
