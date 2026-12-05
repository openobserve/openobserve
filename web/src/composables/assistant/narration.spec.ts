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

import { describe, expect, it } from "vitest";

import type { ContentBlock } from "@/ts/interfaces/chat";

import { stepsOf } from "./evidence";
import { narrationLine, narrationOf, narrationPlain, rowNarration } from "./narration";

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const shown = (blocks: ContentBlock[]) => blocks.filter((block) => block.type !== "tool_call");
const tool = (callId: string, name = "o2_SearchSQL"): ContentBlock => ({
  type: "tool_call",
  tool: name,
  call_id: callId,
  success: true,
});
const approval: ContentBlock = {
  type: "approval",
  approval: { id: "a1", tool: "o2_CreateDashboard", kind: "create" } as never,
};
const approvalResult: ContentBlock = {
  type: "approval_result",
  resolved: { id: "a1", approved: true } as never,
};

// The order a dashboard-building turn records: narration around each tool, a card, then the answer.
const schema = text("I'll start by checking the schema of the default stream.");
const validate = text("Let me validate the queries before building panels.");
const proposal = text("I propose a dashboard with 4 panels. Shall I create it?");
const loadSkill = text("All queries validated. Let me load the dashboard skill.");
const answer = text("Your dashboard **Default overview** is ready with 4 panels.");
const turn: ContentBlock[] = [
  schema,
  tool("c1", "o2_GetSchema"),
  validate,
  tool("c2"),
  approval,
  proposal,
  approvalResult,
  loadSkill,
  tool("c3", "o2_LoadSkill"),
  answer,
];

describe("narrationOf", () => {
  it("folds text that precedes a step into that step and keeps the final answer in the body", () => {
    const split = narrationOf(turn);
    expect(shown(split.body)).toEqual([approval, proposal, approvalResult, answer]);
    expect(split.byStep.get("c1")).toEqual([schema.text]);
    expect(split.byStep.get("c2")).toEqual([validate.text]);
    expect(split.byStep.get("c3")).toEqual([loadSkill.text]);
  });

  it("keeps the body blocks as the same objects, so render keys stay stable", () => {
    const split = narrationOf(turn);
    expect(split.body.at(-1)).toBe(answer);
  });

  it("keys narration by the ids the steps trail uses, including steps with no call id", () => {
    const blocks = [text("Looking up streams."), { type: "tool_call", tool: "o2_ListStreams" }];
    const split = narrationOf(blocks as ContentBlock[]);
    const [step] = stepsOf(
      { role: "assistant", content: "" as never, contentBlocks: blocks as ContentBlock[] },
      "",
    );
    expect(split.byStep.get(step.callId)).toEqual(["Looking up streams."]);
  });

  it("keeps text written just before a pending card, so the waiting card has its question", () => {
    const pending: ContentBlock = { ...tool("c9", "o2_CreateAlert"), pendingConfirmation: true };
    const ask = text("Should I create this alert?");
    const split = narrationOf([schema, tool("c1"), ask, pending, approval]);
    expect(shown(split.body)).toEqual([ask, approval]);
  });

  it("keeps a turn with no steps exactly as recorded", () => {
    const blocks = [text("Hello."), text("Nothing to run.")];
    const split = narrationOf(blocks);
    expect(split.body).toEqual(blocks);
    expect(split.byStep.size).toBe(0);
    expect(split.latest).toBeNull();
  });

  it("does not fold text before a policy-refused call, which renders in the body as its notice", () => {
    const denied: ContentBlock = { ...tool("c4"), errorType: "permission_denied_tool" };
    const why = text("Trying the restricted stream.");
    expect(narrationOf([why, denied]).body).toEqual([why, denied]);
  });

  it("names the newest narration while the agent works, and none once text follows the last step", () => {
    const working = narrationOf([schema, tool("c1"), validate, tool("c2")]);
    expect(working.latest).toBe(validate.text);
    expect(narrationOf(turn).latest).toBeNull();
  });

  it("drops empty text instead of folding it", () => {
    const split = narrationOf([text("  \n"), tool("c1"), answer]);
    expect(split.byStep.has("c1")).toBe(false);
  });
});

describe("narrationLine", () => {
  it("is the last line of the narration without markdown marks", () => {
    expect(narrationLine("Schema read.\n\n**Now** checking `logs` table.\n")).toBe(
      "Now checking logs table.",
    );
  });
});

describe("narrationPlain", () => {
  it("keeps every word of the narration, including a fenced query, as plain lines", () => {
    expect(narrationPlain("## Plan\nRunning:\n```sql\nSELECT 1\n```\nDone.")).toBe(
      "Plan\nRunning:\nSELECT 1\nDone.",
    );
  });
});

describe("rowNarration", () => {
  it("joins a folded row's narration in step order, so a fold drops no words", () => {
    const split = narrationOf(turn);
    expect(rowNarration(split.byStep, ["c1", "c3"])).toEqual([schema.text, loadSkill.text]);
  });
});
