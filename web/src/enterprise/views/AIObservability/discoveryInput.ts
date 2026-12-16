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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isRecord(part) && typeof part.text === "string") return part.text;
        return "";
      })
      .filter((text) => text !== "")
      .join(" ");
  }
  if (isRecord(content) && typeof content.text === "string") return content.text;
  return "";
}

function toMessages(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed)) {
    if (Array.isArray(parsed.messages)) return parsed.messages;
    return [parsed];
  }
  return [];
}

/** The first user message of a chat-messages JSON payload, or the raw value when it isn't one. */
export function discoveryInputText(value: string | null | undefined): string {
  const source = value ?? "";
  const trimmed = source.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return source;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return source;
  }
  const messages = toMessages(parsed).filter(isRecord);
  const first =
    messages.find((message) => message.role === "user" && contentText(message.content) !== "") ??
    messages.find((message) => contentText(message.content) !== "");
  const text = first ? contentText(first.content).replace(/\s+/g, " ").trim() : "";
  return text === "" ? source : text;
}
