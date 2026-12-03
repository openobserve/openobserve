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

import type { ContextChip } from "@/composables/assistant";

/** One `@label` in a text; `end` is exclusive. */
export interface MentionRange {
  start: number;
  end: number;
  label: string;
}

/** A run of the text, either plain or one mention token. */
export interface MentionPart {
  text: string;
  token: boolean;
  start: number;
}

/** The token look shared by the composer's underlay and the sent bubble. */
export const MENTION_TOKEN_CLASS = "rounded-default bg-assistant-primary/15";

// A token is a whole word: `ops@acme` or `@checkouts` holds no `@acme` or `@checkout` token.
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** The labels of the chips picked from the `@` menu. */
export function mentionLabels(chips: readonly ContextChip[]): string[] {
  return chips
    .filter((chip) => chip.provenance === "mention")
    .map((chip) => String(chip.label))
    .filter((label) => label !== "");
}

/** Every `@label` in the text, left to right; where two labels start at one `@`, the longer wins. */
export function mentionRanges(text: string, labels: readonly string[]): MentionRange[] {
  const longestFirst = [...new Set(labels)]
    .filter((label) => label !== "")
    .sort((a, b) => b.length - a.length);
  const ranges: MentionRange[] = [];
  if (longestFirst.length === 0) return ranges;
  let at = text.indexOf("@");
  while (at !== -1) {
    const label = WORD_CHAR.test(text[at - 1] ?? "")
      ? undefined
      : longestFirst.find((name) => wholeAt(text, name, at + 1));
    const end = label === undefined ? at + 1 : at + 1 + label.length;
    if (label !== undefined) ranges.push({ start: at, end, label });
    at = text.indexOf("@", end);
  }
  return ranges;
}

/** The text after a pick: `@label` in place of `[at, end)`, one space after it, the caret past that space. */
export function insertMention(
  text: string,
  at: number,
  end: number,
  label: string,
): { text: string; caret: number } {
  const rest = text.slice(end);
  const token = `@${label}${rest.startsWith(" ") ? "" : " "}`;
  return { text: text.slice(0, at) + token + rest, caret: at + label.length + 2 };
}

/** The text as plain runs and tokens, in order; joined, the parts are the text. */
export function mentionParts(text: string, labels: readonly string[]): MentionPart[] {
  const parts: MentionPart[] = [];
  let from = 0;
  for (const range of mentionRanges(text, labels)) {
    if (range.start > from)
      parts.push({ text: text.slice(from, range.start), token: false, start: from });
    parts.push({ text: text.slice(range.start, range.end), token: true, start: range.start });
    from = range.end;
  }
  if (from < text.length || parts.length === 0)
    parts.push({ text: text.slice(from), token: false, start: from });
  return parts;
}

/** The token a Backspace right after it, or a Delete right before it, removes whole. */
export function tokenToDelete(
  text: string,
  caret: number,
  key: "Backspace" | "Delete",
  labels: readonly string[],
): MentionRange | null {
  const ranges = mentionRanges(text, labels);
  const found =
    key === "Backspace"
      ? ranges.find((range) => range.end === caret)
      : ranges.find((range) => range.start === caret);
  return found ?? null;
}

/** The token holding the caret, inside it or at its end. */
export function tokenAround(
  text: string,
  caret: number,
  labels: readonly string[],
): MentionRange | null {
  return mentionRanges(text, labels).find((r) => r.start < caret && caret <= r.end) ?? null;
}

/** The mention chips this text shows as tokens, so the chip row leaves them out.
 *  Each token covers one chip of its label, the latest staged first; a chip left without one keeps its pill. */
export function inlineMentionIds(text: string, chips: readonly ContextChip[]): Set<string> {
  const left = tokenCounts(text, chips);
  const ids = new Set<string>();
  for (const chip of [...chips].reverse()) {
    const label = String(chip.label);
    const count = left.get(label) ?? 0;
    if (chip.provenance !== "mention" || count === 0) continue;
    left.set(label, count - 1);
    ids.add(chip.id);
  }
  return ids;
}

/** The mention chips an edit unstages: inline in `before`, no longer covered by a token in `after`. */
export function lostMentions(
  before: string,
  after: string,
  chips: readonly ContextChip[],
): ContextChip[] {
  const was = inlineMentionIds(before, chips);
  const now = inlineMentionIds(after, chips);
  return chips.filter((chip) => was.has(chip.id) && !now.has(chip.id));
}

/** A plain Backspace after a token, or Delete before it, selects the whole token, so the browser's own delete removes it. */
export function selectTokenToDelete(
  event: KeyboardEvent,
  field: HTMLTextAreaElement,
  labels: readonly string[],
): boolean {
  if (event.key !== "Backspace" && event.key !== "Delete") return false;
  if (event.ctrlKey || event.metaKey || event.altKey || field.readOnly) return false;
  const caret = field.selectionStart ?? 0;
  if (caret !== field.selectionEnd) return false;
  const token = tokenToDelete(field.value, caret, event.key, labels);
  if (token) field.setSelectionRange(token.start, token.end);
  return !!token;
}

function wholeAt(text: string, label: string, at: number): boolean {
  return text.startsWith(label, at) && !WORD_CHAR.test(text[at + label.length] ?? "");
}

function tokenCounts(text: string, chips: readonly ContextChip[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const range of mentionRanges(text, mentionLabels(chips)))
    counts.set(range.label, (counts.get(range.label) ?? 0) + 1);
  return counts;
}
