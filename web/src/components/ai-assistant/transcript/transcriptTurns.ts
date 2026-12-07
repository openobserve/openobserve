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

import { isApprovalResumePrompt, stepsOf, trailRowCount } from "@/composables/assistant/pure";
import type { ChatMessage, ContentBlock, TurnOutcomeRecord } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

const PARAGRAPH_END = /(^|\n)\s*$/;

/** Groups a flat record into turns; a turn starts at each user message (`30` §0 decision 1).
 * A resumed turn keeps its own turn but shows no prompt, so it reads as the agent going on. */
export function groupTurns(messages: ChatMessage[]): {
  turnId: string;
  user: ChatMessage | null;
  answers: ChatMessage[];
}[] {
  const turns: { turnId: string; user: ChatMessage | null; answers: ChatMessage[] }[] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" || turns.length === 0) {
      const id = message.turnId ?? `m${index}`;
      const shown = message.role === "user" && !isApprovalResumePrompt(message);
      turns.push({ turnId: id, user: shown ? message : null, answers: [] });
      if (message.role === "user") return;
    }
    turns[turns.length - 1].answers.push(message);
  });
  return turns;
}

/** The answer of a turn as one message; a legacy record may hold several assistant messages. */
export function answerOf(answers: ChatMessage[]): ChatMessage | null {
  if (answers.length === 0) return null;
  if (answers.length === 1) return answers[0];
  const last = answers[answers.length - 1];
  return { ...last, contentBlocks: answers.flatMap((answer) => answer.contentBlocks ?? []) };
}

/** The stored ends of a turn: typed blocks, and the replay markers `record.ts` writes for old turns. */
export function outcomeRecordsOf(blocks: ContentBlock[]): TurnOutcomeRecord[] {
  const answerStepCount = () =>
    trailRowCount(stepsOf({ role: "assistant", content: raw(""), contentBlocks: blocks }, ""));
  return blocks.flatMap<TurnOutcomeRecord>((block) => {
    // "After N steps" is counted from the answer as shown, so it matches the trail chip in any record.
    if (block.type === "turn_outcome" && block.outcome)
      return [
        block.outcome.kind === "stopped"
          ? { ...block.outcome, steps: answerStepCount() }
          : block.outcome,
      ];
    if (block.type === "status" && block.turnStatus === "stopped")
      return [{ kind: "stopped", steps: answerStepCount() }];
    if (block.type === "error" && block.errorType) {
      const kind = block.errorType === "cancelled_elsewhere" ? "cancelledElsewhere" : "failed";
      return [{ kind, code: block.errorType }];
    }
    // A legacy chat wrote its failures as text; the cause is kept only for Details (constraint 12).
    if (block.type === "error")
      return [
        {
          kind: "failed",
          code: "unknown",
          ...(block.message && { serverMessage: String(block.message) }),
        },
      ];
    return [];
  });
}

// A steer lands where the stream was, often mid-sentence, so it shows after that paragraph instead.
// Only the view moves: `keyOf` names the stored block whose key each joined text keeps.
export function steersAtParagraphEnd(blocks: readonly ContentBlock[]): {
  blocks: ContentBlock[];
  keyOf: Map<ContentBlock, ContentBlock>;
} {
  const work = [...blocks];
  const keyOf = new Map<ContentBlock, ContentBlock>();
  const origin = (block: ContentBlock) => keyOf.get(block) ?? block;
  for (let i = 0; i < work.length; i += 1) {
    const block = work[i];
    let end = i + 1;
    while (work[end]?.type === "steer") end += 1;
    const next = work[end];
    if (block.type !== "text" || end === i + 1 || next?.type !== "text") continue;
    if (PARAGRAPH_END.test(block.text ?? "")) continue;
    const rest = next.text ?? "";
    const at = rest.indexOf("\n\n");
    const joined = { ...next, text: (block.text ?? "") + (at < 0 ? rest : rest.slice(0, at)) };
    keyOf.set(joined, origin(block));
    const tail = at < 0 ? [] : [{ ...next, text: rest.slice(at) }];
    if (tail.length) keyOf.set(tail[0], origin(next));
    work.splice(i, end - i + 1, joined, ...work.slice(i + 1, end), ...tail);
    // A joined text that still ends mid-sentence may run into the next steer of a chain.
    i = at < 0 ? i - 1 : end - 1;
  }
  return { blocks: work, keyOf };
}
