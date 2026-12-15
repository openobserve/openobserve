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

import { quoteStream } from "@/composables/firstEvent/confirmQuery";

/** A one-row read of the stream under `filter`; the server parses and plans it even over an empty window. */
export function filterCheckSql(stream: string, filter: string): string {
  return `SELECT trace_id FROM ${quoteStream(stream)} WHERE (${filter}) LIMIT 1`;
}

interface HttpFailure {
  response?: { status?: number; data?: { message?: unknown; error?: unknown } };
  message?: unknown;
  /** A streamed search reports its failure in the error event's body, not the HTTP status. */
  status?: number;
  code?: number;
}

/** A 4xx refuses the filter itself; a network or server failure says nothing about it. */
export function isFilterRejection(error: unknown): boolean {
  const e = error as HttpFailure | null;
  const status = e?.response?.status ?? e?.status ?? e?.code;
  return typeof status === "number" && status >= 400 && status < 500;
}

export function filterRejectionMessage(error: unknown): string {
  const e = (error as HttpFailure | null) ?? {};
  const body = e.response?.data;
  const message = body?.message ?? body?.error ?? e.message;
  return typeof message === "string" ? message : "";
}

/** A dotted attribute name whose underscore form is a stream field: spans store `gen_ai.agent.version` as `gen_ai_agent_version`. */
export function dottedFieldHint(
  filter: string,
  fields: readonly string[],
): { field: string; name: string } | null {
  const known = new Set(fields);
  // Quoted text is a value, not a field name.
  const bare = filter.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, " ");
  for (const match of bare.matchAll(/[A-Za-z_]\w*(?:\.\w+)+/g)) {
    const name = match[0].replace(/\./g, "_");
    if (known.has(name)) return { field: match[0], name };
  }
  return null;
}
