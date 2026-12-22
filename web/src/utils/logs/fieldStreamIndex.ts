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

// The logs page strips these from every schema, so they are never offered as fields.
const SYSTEM_COLUMNS = new Set(["_o2_id", "_original", "_all_values"]);

export interface FieldStream {
  stream: string;
  type: string;
}

export interface FieldStreams {
  name: string;
  streams: FieldStream[];
}

interface ListedStream {
  name?: unknown;
  is_internal?: unknown;
  schema?: unknown;
}

/** Maps each field name to the user streams that hold it; internal streams are left out. */
export const buildFieldStreamIndex = (list: ListedStream[], timestampColumn: string) => {
  const byField = new Map<string, FieldStream[]>();
  for (const entry of list) {
    if (typeof entry?.name !== "string" || entry.is_internal === true) continue;
    if (!Array.isArray(entry.schema)) continue;
    for (const column of entry.schema) {
      const name = column?.name;
      if (typeof name !== "string" || !name || name === timestampColumn) continue;
      if (SYSTEM_COLUMNS.has(name)) continue;
      const streams = byField.get(name) ?? [];
      if (streams.some((s) => s.stream === entry.name)) continue;
      streams.push({ stream: entry.name, type: String(column.type ?? "") });
      byField.set(name, streams);
    }
  }
  return [...byField.entries()]
    .map(([name, streams]) => ({
      name,
      streams: streams.sort((a, b) => a.stream.localeCompare(b.stream)),
    }))
    .sort((a, b) => b.streams.length - a.streams.length || a.name.localeCompare(b.name));
};
