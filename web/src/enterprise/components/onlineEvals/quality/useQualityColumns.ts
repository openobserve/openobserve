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

import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import {
  healthSortValue,
  typicalSortValue,
  unhealthyShare,
  type QualityRow,
} from "../utils/qualityFormat";

/** The Quality list's table id; saved column choices live under it. */
export const QUALITY_TABLE_ID = "quality-score-configs-v3";

/** The Quality list's columns, shared by the table and the page's column picker. */
export function useQualityColumns() {
  const { t } = useI18nTyped();
  return computed<OTableColumnDef<QualityRow>[]>(() =>
    (
      [
        {
          id: "name",
          header: t("onlineEvals.quality.table.columns.scoreConfig"),
          accessorKey: "name",
          sortable: true,
          size: COL.name,
          // Fixed sizes plus this floor keep Score config through Unhealthy inside a 1024px window.
          minSize: 170,
          meta: { align: "left", flex: true },
        },
        {
          id: "health",
          header: t("onlineEvals.quality.table.columns.health"),
          accessorFn: healthSortValue,
          sortable: true,
          size: 140,
          minSize: 140,
        },
        {
          id: "typical",
          header: t("onlineEvals.quality.table.columns.typicalScore"),
          accessorFn: typicalSortValue,
          sortable: true,
          size: 130,
          minSize: 120,
        },
        {
          id: "unhealthy",
          header: t("onlineEvals.quality.table.columns.unhealthy"),
          accessorFn: (row: QualityRow) => unhealthyShare(row) ?? -1,
          sortable: true,
          size: 140,
          minSize: 140,
        },
        {
          id: "scores",
          header: t("onlineEvals.quality.table.columns.scores"),
          accessorKey: "total",
          sortable: true,
          size: 110,
          minSize: 110,
        },
        {
          id: "updated",
          header: t("onlineEvals.quality.table.columns.updated"),
          accessorFn: (row: QualityRow) => row.lastScoredAt ?? 0,
          sortable: true,
          size: 110,
          minSize: 100,
        },
        { id: "actions", header: raw(""), isAction: true, size: 104 },
      ] satisfies OTableColumnDef<QualityRow>[]
    ).map((column: OTableColumnDef<QualityRow>) => ({
      ...column,
      meta: { align: "left" as const, ...column.meta },
      hideable: column.id !== "name" && column.id !== "actions",
    })),
  );
}
