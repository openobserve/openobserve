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

/** The most values one lookup may carry; the route refuses more. */
export const MAX_INTEL_VALUES = 100;

/** Columns that can hold an indicator: the OCSF ones the ingest matcher reads, then common raw names. */
const INTEL_COLUMNS = [
  "src_endpoint_ip",
  "dst_endpoint_ip",
  "src_endpoint_hostname",
  "dst_endpoint_hostname",
  "src_endpoint_domain",
  "dst_endpoint_domain",
  "http_request_url_hostname",
  "http_request_url_url_string",
  "url_hostname",
  "url_url_string",
  "query_hostname",
  "file_hashes",
  "process_file_hashes",
  "actor_process_file_hashes",
  "email_from",
  "email_to",
  "email_cc",
  "email_reply_to",
  "actor_user_email_addr",
  "user_email_addr",
  "o2_intel_indicators",
  "src_ip",
  "dst_ip",
  "source_ip",
  "dest_ip",
  "client_ip",
  "remote_ip",
  "domain",
  "url",
  "md5",
  "sha1",
  "sha256",
  "email",
];

function addValue(out: string[], value: unknown) {
  if (Array.isArray(value)) {
    value.forEach((item) => addValue(out, item));
    return;
  }
  if (value && typeof value === "object") {
    addValue(out, (value as Record<string, unknown>).value);
    return;
  }
  if (typeof value !== "string") return;
  const text = value.trim();
  if (!text) return;
  // Flattened arrays (hashes, recipients) are stored as JSON text.
  if (text.startsWith("[")) {
    try {
      addValue(out, JSON.parse(text));
      return;
    } catch {
      // Not JSON after all: keep it as one value.
    }
  }
  if (!out.includes(text)) out.push(text);
}

/** A row's values worth a lookup, plus `extra` ones, deduplicated and capped. */
export function intelObservables(row: object | null | undefined, extra: string[] = []): string[] {
  return everyObservable(row, extra).slice(0, MAX_INTEL_VALUES);
}

/** How many of the values a lookup would hold are past its cap, so it never checks them. */
export function intelObservablesLeftOut(
  row: object | null | undefined,
  extra: string[] = [],
): number {
  return Math.max(0, everyObservable(row, extra).length - MAX_INTEL_VALUES);
}

function everyObservable(row: object | null | undefined, extra: string[]): string[] {
  const out: string[] = [];
  extra.forEach((v) => addValue(out, v));
  if (row) {
    const cells = row as Record<string, unknown>;
    for (const column of INTEL_COLUMNS) addValue(out, cells[column]);
    // A firing's group label reads `column=value, ...`.
    const label = cells.group_label;
    if (typeof label === "string") {
      label
        .split(/[,;\s]+/)
        .map((part) => part.slice(part.indexOf("=") + 1))
        .forEach((v) => addValue(out, v));
    }
  }
  return out;
}
