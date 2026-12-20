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
  DrillDownBaselineMode,
  DrillDownPreset,
  DrillDownRange,
} from "@/plugins/logs/drilldown/types";
import type { DrillDownValueSelection } from "@/plugins/logs/drilldown/drilldownValueSelection";
import { b64DecodeUnicode, b64EncodeUnicode } from "@/utils/formatters";

/** A picked value belongs to the stream it was picked on. */
export interface StoredDrillDownCustom extends DrillDownValueSelection {
  stream: string;
}

/** `drilldown_sel` as `<startUs>-<endUs>`. */
export function formatDrillDownSelection(range: DrillDownRange): string {
  return `${Math.round(range.start)}-${Math.round(range.end)}`;
}

/** A `drilldown_sel` value, or null when it is not two ordered positive integers. */
export function parseDrillDownSelection(value: unknown): DrillDownRange | null {
  if (typeof value !== "string") return null;
  const match = /^(\d+)-(\d+)$/.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) return null;
  return { start, end };
}

const PRESETS: readonly DrillDownPreset[] = ["errors", "filter", "recent", "slow"];

const isDrillDownPreset = (value: unknown): value is DrillDownPreset =>
  PRESETS.some((preset) => preset === value);

export function parseDrillDownPreset(value: unknown): DrillDownPreset | null {
  return isDrillDownPreset(value) ? value : null;
}

/** `drilldown_custom` as base64 JSON of the picked field, value and stream; the predicate is rebuilt on load. */
export function formatDrillDownCustom(custom: StoredDrillDownCustom): string {
  return (
    b64EncodeUnicode(
      JSON.stringify({
        kind: "value",
        field: custom.field,
        value: custom.value,
        stream: custom.stream,
      }),
    ) ?? ""
  );
}

/** A `drilldown_custom` value, or null unless it decodes to a value pick with a field and stream. */
export function parseDrillDownCustom(value: unknown): StoredDrillDownCustom | null {
  if (typeof value !== "string" || value === "") return null;
  const json = b64DecodeUnicode(value);
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { kind, field, value: picked, stream } = parsed as Record<string, unknown>;
    if (kind !== "value" || typeof field !== "string" || !field) return null;
    if (typeof picked !== "string" || typeof stream !== "string" || !stream) return null;
    return { field, value: picked, stream };
  } catch {
    return null;
  }
}

/** `drilldown_baseline`: only "before" is written, so anything else reads as the default "rest". */
export function parseDrillDownBaseline(value: unknown): DrillDownBaselineMode {
  return value === "before" ? "before" : "rest";
}

/** `drilldown_baseline`'s value; only a selected window has a baseline choice, so without one the param is dropped. */
export function formatDrillDownBaseline(
  mode: DrillDownBaselineMode,
  selection: DrillDownRange | null,
): "before" | null {
  return mode === "before" && selection !== null ? "before" : null;
}

/** Whether a brushed window still overlaps the page range. */
export function selectionOverlaps(selection: DrillDownRange, range: DrillDownRange): boolean {
  return selection.end > range.start && selection.start < range.end;
}
