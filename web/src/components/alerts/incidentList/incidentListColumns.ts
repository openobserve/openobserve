// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { useTableColumnPersistence } from "@/lib/core/Table/composables/useTableColumnPersistence";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { Incident } from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import {
  DEFAULT_SORT,
  FIRST_ORDER,
  type IncidentListSort,
  type IncidentView,
} from "./incidentListState";
import type { IncidentRow } from "./useIncidentListData";

export const TABLE_ID = "alerts-incident-list";

type ColumnId =
  | "title"
  | "severity"
  | "status"
  | "ai_analysis"
  | "reason"
  | "incidents"
  | "last_cause"
  | "calibration"
  | "owner"
  | "firings"
  | "resolved"
  | "last_firing"
  | "dimensions"
  | "actions";

const STATUS_COLUMNS: ColumnId[] = [
  "title",
  "severity",
  "status",
  "ai_analysis",
  "owner",
  "firings",
  "dimensions",
  "actions",
];
const VIEW_COLUMNS: Record<IncidentView, ColumnId[]> = {
  active: STATUS_COLUMNS,
  open: STATUS_COLUMNS,
  acknowledged: STATUS_COLUMNS,
  all: STATUS_COLUMNS,
  resolved: [
    "title",
    "severity",
    "status",
    "ai_analysis",
    "reason",
    "owner",
    "firings",
    "resolved",
    "dimensions",
    "actions",
  ],
  recurring: [
    "title",
    "severity",
    "status",
    "ai_analysis",
    "incidents",
    "last_cause",
    "calibration",
    "owner",
    "last_firing",
    "dimensions",
    "actions",
  ],
};
const PANEL_COLUMNS: ColumnId[] = ["title", "severity", "ai_analysis", "actions"];

export interface ColumnOptions {
  view: IncidentView;
  /** The analysis panel takes a third of the page, so the table keeps four columns. */
  panelOpen: boolean;
  /** Alert calibration is on and this user may read it. */
  calibration: boolean;
  /** The Triage button is shown. */
  autoResolve: boolean;
}

/** Column headers that sort, with the server's field for each. */
export const SORT_FIELD_MAP: Record<string, IncidentListSort["field"]> = {
  severity: "severity",
  firings: "last_alert",
  resolved: "resolved",
};

export function incidentColumns(
  t: TranslateFn,
  { view, panelOpen, calibration, autoResolve }: ColumnOptions,
): OTableColumnDef<IncidentRow>[] {
  const sortable = view !== "recurring";
  const list = "alerts.incidents.v8.list.columns";
  const defs: Record<ColumnId, Omit<OTableColumnDef<IncidentRow>, "id">> = {
    title: {
      header: t("alerts.incidents.incident"),
      accessorKey: "title",
      size: 300,
      minSize: 220,
      meta: { align: "left", flex: true },
    },
    severity: {
      header: t("alerts.incidents.severity"),
      accessorKey: "severity",
      sortable,
      size: 96,
      meta: { align: "left" },
    },
    status: {
      header: t("alerts.incidents.status"),
      accessorKey: "status",
      hideable: true,
      size: 124,
      meta: { align: "left" },
    },
    ai_analysis: {
      header: t("alerts.incidents.aiAnalysis.column"),
      hideable: true,
      size: 330,
      minSize: 240,
      meta: { align: "left", flex: true },
    },
    reason: {
      header: t(`${list}.reasonCause`),
      hideable: true,
      size: 210,
      meta: { align: "left" },
    },
    incidents: {
      header: t(`${list}.incidents`),
      hideable: true,
      size: 90,
      meta: { align: "right" },
    },
    last_cause: {
      header: t(`${list}.lastCause`),
      hideable: true,
      size: 200,
      meta: { align: "left" },
    },
    calibration: {
      header: t(`${list}.calibration`),
      hideable: true,
      size: 172,
      meta: { align: "left" },
    },
    owner: {
      header: t(`${list}.owner`),
      accessorKey: "assigned_to",
      hideable: true,
      size: 112,
      meta: { align: "left" },
    },
    firings: {
      header: t(`${list}.firings`),
      accessorKey: "alert_count",
      sortable,
      hideable: true,
      size: view === "resolved" ? 100 : 120,
      meta: { align: "left" },
    },
    resolved: {
      header: t(`${list}.resolved`),
      accessorKey: "resolved_at",
      sortable,
      hideable: true,
      size: 150,
      meta: { align: "left" },
    },
    last_firing: {
      header: t(`${list}.lastFiring`),
      accessorKey: "last_alert_at",
      hideable: true,
      size: 130,
      meta: { align: "left" },
    },
    dimensions: {
      header: t("alerts.incidents.stableDimensions"),
      accessorKey: "group_values",
      hideable: true,
      size: 224,
      meta: { align: "left" },
    },
    actions: {
      header: t("alerts.incidents.actions"),
      isAction: true,
      pinned: "right",
      size: 100,
      // The column is sized by its button count.
      meta: { align: "center", actionCount: autoResolve ? 3 : 2 },
    },
  };
  return (panelOpen ? PANEL_COLUMNS : VIEW_COLUMNS[view])
    .filter((id) => id !== "calibration" || calibration)
    .map((id) => ({
      resizable: id !== "actions",
      ...defs[id],
      id,
      // Cells hold two or three lines, so they need their own space from the row's borders.
      meta: { ...defs[id].meta, cellClass: "py-2 align-top" },
    }));
}

/** A header click: the field's natural direction, then the other one, then the default sort. */
export function headerSort(current: IncidentListSort, column: string): IncidentListSort {
  // The table reports a third click as no column at all.
  const field = Object.values(SORT_FIELD_MAP).find((each) => each === column) ?? current.field;
  if (field !== current.field) return { field, order: FIRST_ORDER[field] };
  return current.order === FIRST_ORDER[field]
    ? { field, order: current.order === "asc" ? "desc" : "asc" }
    : { ...DEFAULT_SORT };
}

/** Incident and Severity could be hidden before; nothing in the menu would bring them back now. */
export function showLockedColumns(): void {
  const saved = useTableColumnPersistence({ tableId: TABLE_ID, enabled: true });
  const visibility = saved.loadColumnVisibility();
  if (!visibility || (visibility.title !== false && visibility.severity !== false)) return;
  const { title: _title, severity: _severity, ...rest } = visibility;
  saved.saveColumnVisibility(rest);
}

const RAIL: Record<Incident["severity"], string> = {
  P1: "var(--color-error-500)",
  P2: "var(--color-orange-500)",
  P3: "var(--color-amber-500)",
  P4: "var(--color-blue-500)",
};

/** The row's left edge: how urgent it is, or green once nothing is left to do. */
export const severityRail = (
  row: Pick<Incident, "severity" | "status">,
): Record<string, string> => {
  const color =
    row.status === "resolved"
      ? "var(--color-success-500)"
      : (RAIL[row.severity] ?? "var(--color-grey-400)");
  return { boxShadow: `var(--shadow-rail-geom) ${color}` };
};
