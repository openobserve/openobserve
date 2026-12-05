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

import type { ChatMessage } from "@/ts/interfaces/chat";

import { answerOf, groupTurns, outcomeRecordsOf } from "./transcriptTurns";

// follow_ups [..] / follow_ups: [..] / a fenced json or follow_ups block, only as the very end of the text.
const TRAILING =
  /(?:^|\n)[ \t]*(?:```[ \t]*follow[_-]?ups?[ \t]*\n|(?:```(?:json)?[ \t]*\n)?[ \t]*follow[_-]?ups?[ \t]*:?)[ \t]*(\[[\s\S]*\])[ \t]*(?:\n[ \t]*```)?\s*$/i;

/** Splits a trailing `follow_ups [...]` of strings off an answer; anything looser is left as written. */
export function splitFollowUps(text: string): { text: string; items: string[] } {
  const match = TRAILING.exec(text);
  if (!match) return { text, items: [] };
  try {
    const items: unknown = JSON.parse(match[1]);
    if (!Array.isArray(items) || !items.every((item) => typeof item === "string"))
      return { text, items: [] };
    return {
      text: text.slice(0, match.index).trimEnd(),
      items: items.map((i) => i.trim()).filter(Boolean),
    };
  } catch {
    return { text, items: [] };
  }
}

/** An answer's follow-ups: at most three, and two under findings, which already fill the turn. */
export function followUpsOfAnswer(answer: ChatMessage | null): string[] {
  const blocks = answer?.contentBlocks ?? [];
  const typed = blocks.find((block) => block.type === "follow_ups")?.followUps;
  const lastText = blocks.findLast((block) => block.type === "text")?.text;
  const items = typed?.length ? typed : splitFollowUps(lastText ?? "").items;
  return items.slice(0, blocks.some((block) => block.type === "findings") ? 2 : 3);
}

/** The latest answer's follow-ups, in the version shown; an answer that failed or stopped offers none. */
export function latestFollowUps(
  messages: ChatMessage[],
  activeVersion: Record<string, number>,
): string[] {
  const last = groupTurns(messages).at(-1);
  const stored = last ? answerOf(last.answers) : null;
  if (!last || !stored) return [];
  const count = (stored.versions?.length ?? 0) + 1;
  const current = Math.min(Math.max(activeVersion[last.turnId] ?? count, 1), count);
  const answer = current === count ? stored : stored.versions![current - 1];
  if (outcomeRecordsOf(answer.contentBlocks ?? []).length) return [];
  return followUpsOfAnswer(answer);
}
