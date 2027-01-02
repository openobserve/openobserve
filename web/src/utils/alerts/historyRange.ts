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

import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { getConsumableRelativeTime } from "@/utils/date";

/** `relative` is a period like `24h`; `start` and `end` are microseconds, read only when it is null. */
export interface HistoryRange {
  relative: string | null;
  start: number;
  end: number;
}

/** What a history table exposes so the page can draw its column selector beside the range. */
export interface HistoryTableColumns {
  columns: OTableColumnDef[];
  columnVisibility: Record<string, boolean>;
  setColumnVisibility: (visibility: Record<string, boolean>) => void;
  hasResizedColumns: boolean;
  resetColumnSizes: () => void;
}

export const DEFAULT_HISTORY_RANGE: HistoryRange = { relative: "1h", start: 0, end: 0 };

/** The most level changes one read asks for; the server returns the newest. */
export const TRANSITIONS_LIMIT = 1000;

/** A relative range ends at the moment of the call, so a refresh moves it forward. */
export const historyRangeBounds = (range: HistoryRange) => {
  const rolling = range.relative ? getConsumableRelativeTime(range.relative) : null;
  return rolling
    ? { startTime: rolling.startTime, endTime: rolling.endTime }
    : { startTime: range.start, endTime: range.end };
};
