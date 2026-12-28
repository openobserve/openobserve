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

import { resolveLogSeverity } from "@/utils/logs/statusParser";

/** Where shippers put a line's text, the plainest name first. */
const MESSAGE_FIELDS = ["message", "msg", "body", "log", "content"];
const ERROR_LEVELS = new Set<string>(["error", "critical", "alert", "emergency"]);

const textOf = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() ? value : null;
  return value && typeof value === "object" ? JSON.stringify(value) : null;
};

/** What a line says: its message field, else the whole record. */
export function logMessage(
  row: Record<string, unknown>,
  fullTextFields: readonly string[] = [],
): string {
  for (const field of [...MESSAGE_FIELDS, ...fullTextFields]) {
    const text = textOf(row[field]);
    if (text) return text;
  }
  return JSON.stringify(row);
}

export const isErrorLog = (row: Record<string, unknown>): boolean =>
  ERROR_LEVELS.has(resolveLogSeverity(row).level);
