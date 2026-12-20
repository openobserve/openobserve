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

import type { ContentBlock } from "@/ts/interfaces/chat";

import { isStepBlock } from "./evidence";

export interface NarrationSplit {
  /** The blocks the answer body shows, as the same objects in record order. */
  body: ContentBlock[];
  /** Narration texts by the `callId` of the step they lead into, as the steps trail names it. */
  byStep: Map<string, string[]>;
  /** The newest narration while no text follows the last step yet. */
  latest: string | null;
}

const MARKS = /\*\*|__|`|^#{1,6}\s+/g;
const FENCE = /^\s*(```|~~~)/;

/** Splits an answer's text into the work it narrates (before a step) and the answer itself. */
export function narrationOf(blocks: readonly ContentBlock[]): NarrationSplit {
  const body: ContentBlock[] = [];
  const byStep = new Map<string, string[]>();
  let held: string[] = [];
  let latest: string | null = null;
  let stepN = 0;
  const nextStep = blocks.map(() => -1);
  for (let i = blocks.length - 1, next = -1; i >= 0; i -= 1) {
    nextStep[i] = next;
    if (isStepBlock(blocks[i])) next = i;
  }
  blocks.forEach((block, i) => {
    if (isStepBlock(block)) {
      stepN += 1;
      const callId = block.call_id || `step-${stepN}`;
      if (held.length) byStep.set(callId, held);
      held = [];
      body.push(block);
      return;
    }
    if (block.type !== "text" || nextStep[i] < 0 || tiedToCard(blocks, i)) {
      body.push(block);
      if (block.type === "text" && block.text?.trim()) latest = null;
      return;
    }
    if (!block.text?.trim()) return;
    held.push(block.text);
    latest = block.text;
  });
  return { body, byStep, latest };
}

/** A narration as plain lines for the steps trail: markdown marks and fence lines drop, the words stay. */
export function narrationPlain(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.trim() && !FENCE.test(line))
    .map((line) => line.replace(MARKS, "").trim())
    .join("\n");
}

/** The plain narration a trail row shows: its own step's, then each folded step's, so no words drop with the fold. */
export function rowNarration(byStep: Map<string, string[]>, ids: readonly string[]): string[] {
  return ids.flatMap((id) => (byStep.get(id) ?? []).map(narrationPlain));
}

/** The live status form of a narration: its last line, without markdown marks. */
export function narrationLine(text: string): string {
  return narrationPlain(text).split("\n").at(-1) ?? "";
}

// A card's question is the text written right before it or right after it, so a held card keeps its explanation.
function tiedToCard(blocks: readonly ContentBlock[], at: number): boolean {
  for (let i = at + 1; i < blocks.length && blocks[i].type !== "text"; i += 1) {
    if (blocks[i].type === "approval" || blocks[i].pendingConfirmation) return true;
    if (blocks[i].type !== "steer") break;
  }
  for (let i = at - 1; i >= 0; i -= 1) {
    if (blocks[i].type === "approval") return true;
    if (blocks[i].type !== "steer" && blocks[i].type !== "approval_result") break;
  }
  return false;
}
