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

import type {
  SuppressionArgType,
  SuppressionFunction,
  SuppressionItem,
} from "@/ts/interfaces/alert";

/** The alert-list fields the editor reads (one read of every folder). */
export interface SuppressionAlertRow {
  alert_id: string;
  name: string;
  folder_id?: string;
  folder_name?: string;
  alert_type?: string;
  is_real_time?: boolean | string;
  enabled?: boolean;
  last_outcome?: string | null;
}

export interface SuppressionFolderRow {
  folderId: string;
  name: string;
}

const NOT_REFERABLE_TYPES = new Set(["composite", "anomaly_detection"]);

/** Alerts a condition may name: scheduled ones, minus the alert being edited. */
export const referableAlerts = (
  rows: readonly SuppressionAlertRow[],
  selfId: string | null | undefined,
): SuppressionAlertRow[] =>
  rows.filter(
    (row) =>
      row.alert_id &&
      row.alert_id !== selfId &&
      row.is_real_time !== true &&
      !NOT_REFERABLE_TYPES.has(String(row.alert_type ?? "").toLowerCase()),
  );

const DEFAULTS: Record<SuppressionArgType, unknown> = {
  alert_id: "",
  folder_id: "",
  string: "",
  number: "",
  bool: false,
};

/** A new condition of this function, every argument at its blank default. */
export const newItem = (fn: SuppressionFunction | undefined): SuppressionItem => ({
  fn: fn?.name ?? "",
  args: Object.fromEntries((fn?.args ?? []).map((arg) => [arg.name, DEFAULTS[arg.type] ?? ""])),
  negate: false,
});

/** Whether a picked alert reference is unusable, and why. */
export const alertReferenceProblem = (
  id: unknown,
  rows: readonly SuppressionAlertRow[],
  loaded: boolean,
): "missing" | "realtime" | null => {
  if (!loaded || typeof id !== "string" || !id) return null;
  const row = rows.find((r) => r.alert_id === id);
  if (!row) return "missing";
  return row.is_real_time === true ? "realtime" : null;
};
