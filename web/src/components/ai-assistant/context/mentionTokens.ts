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

/** One chip's `@label` token in a text; `end` is exclusive. */
export interface MentionRange {
  start: number;
  end: number;
  chipId: string;
}

/** A run of the text, either plain or one mention token, which names its chip. */
export interface MentionPart {
  text: string;
  token: boolean;
  start: number;
  chipId?: string;
}

/** Where each token stands after an edit, and the chips whose token the edit broke. */
export interface CarriedMentions {
  at: Map<string, number>;
  lost: ContextChip[];
}

/** An edit that unstaged chips, with the text before it, so an undo back to that text stages them again. */
export interface MentionLoss {
  text: string;
  chips: ContextChip[];
}

/** The `@query` the caret is typing; a pick replaces `[at, end)`, so the word under the caret goes too. */
export interface TypedMention {
  at: number;
  query: string;
  end: number;
}

/** The token look shared by the composer's underlay and the sent bubble. */
export const MENTION_TOKEN_CLASS = "rounded-default bg-assistant-primary/15";

// Enough for a run of undos; an older loss is past what anyone undoes back to.
const MAX_LOSSES = 20;

// A token is a whole word: `ops@acme` or `@checkouts` holds no `@acme` or `@checkout` token.
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Each chip's token that stands whole at its `tokenAt`, left to right; a chip no pick placed has none. */
export function mentionRanges(text: string, chips: readonly ContextChip[]): MentionRange[] {
  return chips
    .map((chip) => rangeOf(text, chip))
    .filter((range): range is MentionRange => range !== null)
    .sort((a, b) => a.start - b.start);
}

/** The ids of the chips this text shows as tokens, so the chip row leaves them out. */
export function inlineMentionIds(text: string, chips: readonly ContextChip[]): Set<string> {
  return new Set(mentionRanges(text, chips).map((range) => range.chipId));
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
export function mentionParts(text: string, chips: readonly ContextChip[]): MentionPart[] {
  const parts: MentionPart[] = [];
  let from = 0;
  for (const range of mentionRanges(text, chips)) {
    if (range.start < from) continue;
    if (range.start > from)
      parts.push({ text: text.slice(from, range.start), token: false, start: from });
    parts.push({
      text: text.slice(range.start, range.end),
      token: true,
      start: range.start,
      chipId: range.chipId,
    });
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
  chips: readonly ContextChip[],
): MentionRange | null {
  const ranges = mentionRanges(text, chips);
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
  chips: readonly ContextChip[],
): MentionRange | null {
  return mentionRanges(text, chips).find((r) => r.start < caret && caret <= r.end) ?? null;
}

/** The query that matched nothing while the text still holds it; once erased or sent, retyping opens the menu. */
export function heldEndedMention(
  text: string,
  ended: Pick<TypedMention, "at" | "query"> | null,
): Pick<TypedMention, "at" | "query"> | null {
  return ended && text.startsWith(`@${ended.query}`, ended.at) ? ended : null;
}

/** The `@query` before the caret, spaces and all; `ended` matched nothing, so a query grown from it stays shut. */
export function typedMention(
  text: string,
  caret: number,
  chips: readonly ContextChip[],
  ended?: Pick<TypedMention, "at" | "query"> | null,
): TypedMention | null {
  if (tokenAround(text, caret, chips)) return null;
  const before = text.slice(0, caret);
  const at = mentionStart(before);
  if (at === null) return null;
  const query = before.slice(at + 1);
  // `@ ` starts no mention, and a picked token after the `@` ends the one it started.
  if (/^\s/.test(query)) return null;
  if (mentionRanges(text, chips).some((range) => range.start >= at && range.start < caret))
    return null;
  // Every term must match, so words added to a query that matched nothing never match.
  if (ended?.at === at && query.startsWith(ended.query)) return null;
  const tail = /\s$/.test(before) ? 0 : text.slice(caret).search(/\s|$/);
  return { at, query, end: caret + tail };
}

/** Moves each token standing in `before` with the text around it; a token the edit touched is lost.
 *  `caret` is where the edit ends in `after`, so a token is never moved onto a twin of itself. */
export function carryMentions(
  before: string,
  after: string,
  chips: readonly ContextChip[],
  caret?: number,
): CarriedMentions {
  const edit = editSpan(before, after, caret);
  const shift = after.length - before.length;
  const at = new Map<string, number>();
  const lost: ContextChip[] = [];
  for (const chip of chips) {
    const range = rangeOf(before, chip);
    if (!range) continue;
    let start: number | null = null;
    if (range.end <= edit.from) start = range.start;
    else if (range.start >= edit.to) start = range.start + shift;
    if (start !== null && rangeOf(after, { ...chip, tokenAt: start })) at.set(chip.id, start);
    else lost.push(chip);
  }
  return { at, lost };
}

/** The chips with each token moved to its offset in `at`; the same array when none moved. */
export function placeTokens(chips: ContextChip[], at: ReadonlyMap<string, number>): ContextChip[] {
  let moved = false;
  const placed = chips.map((chip) => {
    const start = at.get(chip.id);
    if (start === undefined || start === chip.tokenAt) return chip;
    moved = true;
    return { ...chip, tokenAt: start };
  });
  return moved ? placed : chips;
}

/** Keeps an edit that unstaged chips, newest last, for an undo back to its text. */
export function recordLoss(losses: MentionLoss[], text: string, chips: ContextChip[]): void {
  if (chips.length === 0) return;
  losses.push({ text, chips });
  if (losses.length > MAX_LOSSES) losses.shift();
}

/** The chips an edit back to `text` stages again: the newest loss at that text, taken off the list. */
export function takeLoss(losses: MentionLoss[], text: string): ContextChip[] {
  for (let i = losses.length - 1; i >= 0; i -= 1) {
    if (losses[i].text !== text) continue;
    const [loss] = losses.splice(i, 1);
    return loss.chips.filter((chip) => rangeOf(text, chip) !== null);
  }
  return [];
}

/** The text with each chip's standing token taken out, with the space its pick put after it. */
export function withoutTokens(text: string, chips: readonly ContextChip[]): string {
  return mentionRanges(text, chips)
    .reverse()
    .reduce(
      (next, token) => next.slice(0, token.start) + next.slice(token.end + spaceAfter(next, token)),
      text,
    );
}

/** A plain Backspace after a token, or Delete before it, selects the whole token, so the browser's own delete removes it. */
export function selectTokenToDelete(
  event: KeyboardEvent,
  field: HTMLTextAreaElement,
  chips: readonly ContextChip[],
): boolean {
  if (event.key !== "Backspace" && event.key !== "Delete") return false;
  if (event.ctrlKey || event.metaKey || event.altKey || field.readOnly) return false;
  const caret = field.selectionStart ?? 0;
  if (caret !== field.selectionEnd) return false;
  const token = tokenToDelete(field.value, caret, event.key, chips);
  if (!token) return false;
  field.setSelectionRange(token.start, token.end + spaceAfter(field.value, token));
  return true;
}

function rangeOf(text: string, chip: ContextChip): MentionRange | null {
  const start = chip.tokenAt;
  const label = String(chip.label);
  if (typeof start !== "number" || !Number.isInteger(start) || start < 0 || label === "")
    return null;
  const end = start + 1 + label.length;
  if (text[start] !== "@" || !text.startsWith(label, start + 1)) return null;
  if (WORD_CHAR.test(text[start - 1] ?? "") || WORD_CHAR.test(text[end] ?? "")) return null;
  return { start, end, chipId: chip.id };
}

// The changed span of `before`; the caret caps both ends so repeated text is cut where the edit was.
function editSpan(before: string, after: string, caret?: number): { from: number; to: number } {
  // An unchanged text, as a cancelled IME composition leaves, has no edit even with the caret inside a token.
  if (before === after) return { from: before.length, to: before.length };
  const most = Math.min(before.length, after.length);
  let from = 0;
  while (from < Math.min(most, caret ?? most) && before[from] === after[from]) from += 1;
  const tailCap = Math.min(most - from, caret === undefined ? most : after.length - caret);
  let tail = 0;
  while (tail < tailCap && before[before.length - 1 - tail] === after[after.length - 1 - tail])
    tail += 1;
  return { from, to: before.length - tail };
}

// The last `@` on the caret's line that starts a word, so `ops@acme.com` holds none.
function mentionStart(before: string): number | null {
  const line = before.lastIndexOf("\n") + 1;
  for (let at = before.lastIndexOf("@"); at >= line; at = before.lastIndexOf("@", at - 1))
    if (at === line || /\s/.test(before[at - 1])) return at;
  return null;
}

// The space a pick put after a token goes with it when the token starts a word run, so no double space is left.
function spaceAfter(text: string, token: MentionRange): number {
  const opens = token.start === 0 || /\s/.test(text[token.start - 1]);
  return opens && text[token.end] === " " ? 1 : 0;
}
