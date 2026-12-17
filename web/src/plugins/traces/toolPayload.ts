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

/** One `key: value` line of a tool call's arguments or result. */
export interface PayloadLine {
  key: string;
  value: string;
}

const TEXT_VALUE = /"text":\s*"((?:[^"\\]|\\.)*)/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return `"${value}"`;
  return JSON.stringify(value) ?? String(value);
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

// A stored payload is often cut mid-JSON; its text items are still worth reading.
function textItemsOf(text: string): Record<string, unknown> | undefined {
  const found = [...text.matchAll(TEXT_VALUE)].map((m) => unescapeJsonString(m[1]));
  if (found.length === 0) return undefined;
  const cut = text.trim().endsWith("…") ? " …" : "";
  return { content: found.map((t) => ({ type: "text", text: t + cut })) };
}

function parse(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return textItemsOf(trimmed);
  }
}

/**
 * A tool payload as `key: value` lines: one per top-level key, and one `text`
 * line per MCP text item. Undefined when the payload is plain or unreadable
 * text, which the caller shows as it is.
 */
export function payloadLines(raw: unknown): PayloadLine[] | undefined {
  const value = parse(raw);
  if (value === undefined || value === null) return undefined;
  const lines: PayloadLine[] = [];
  if (isRecord(value) && Array.isArray(value.content)) {
    for (const item of value.content) {
      if (isRecord(item) && item.type === "text") {
        lines.push({ key: "text", value: formatValue(item.text) });
      } else {
        lines.push({ key: "content", value: formatValue(item) });
      }
    }
    for (const [key, v] of Object.entries(value)) {
      if (key !== "content") lines.push({ key, value: formatValue(v) });
    }
    return lines;
  }
  if (isRecord(value)) {
    for (const [key, v] of Object.entries(value)) lines.push({ key, value: formatValue(v) });
    return lines;
  }
  return [{ key: "value", value: formatValue(value) }];
}

/** How many text lines the payload lines take on screen. */
export function payloadLineCount(lines: PayloadLine[]): number {
  return lines.reduce((n, l) => n + l.value.split("\n").length, 0);
}

/** The first `max` screen lines of the payload, the last value cut where the limit falls. */
export function firstPayloadLines(lines: PayloadLine[], max: number): PayloadLine[] {
  const out: PayloadLine[] = [];
  let left = max;
  for (const line of lines) {
    if (left <= 0) break;
    const kept = line.value.split("\n").slice(0, left);
    out.push({ key: line.key, value: kept.join("\n") });
    left -= kept.length;
  }
  return out;
}

const ERROR_TYPE_FIELDS = ["error_type", "error.type", "status_message", "status_code"];

/** What the failed call's span says went wrong: its error type, else its status message or code. */
export function toolErrorType(span: Record<string, unknown>): string | undefined {
  for (const field of ERROR_TYPE_FIELDS) {
    const value = span[field];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number") return String(value);
  }
  return undefined;
}
