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

import { steersAtParagraphEnd } from "./transcriptTurns";

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const steer = {
  type: "steer",
  steer: { id: "s1", text: "check eu too", state: "read" },
} as ContentBlock;

describe("steersAtParagraphEnd", () => {
  it("shows a steer that cut a sentence after the end of that paragraph", () => {
    const before = text("The cause is unknown");
    const after = text(" until resumed.\n\nNext I checked eu.");
    const placed = steersAtParagraphEnd([before, steer, after]);
    expect(placed.blocks.map((block) => block.text ?? block.type)).toEqual([
      "The cause is unknown until resumed.",
      "steer",
      "\n\nNext I checked eu.",
    ]);
    expect(placed.keyOf.get(placed.blocks[0])).toBe(before);
    expect(placed.keyOf.get(placed.blocks[2])).toBe(after);
  });

  it("shows it after the whole text when the paragraph has not ended yet", () => {
    const before = text("Unknown");
    const placed = steersAtParagraphEnd([before, steer, text(" until resumed.")]);
    expect(placed.blocks.map((block) => block.text ?? block.type)).toEqual([
      "Unknown until resumed.",
      "steer",
    ]);
    expect(placed.keyOf.get(placed.blocks[0])).toBe(before);
  });

  it("keeps the joined text's key when its paragraph ends mid-stream", () => {
    const before = text("Unknown");
    const streaming = steersAtParagraphEnd([before, steer, text(" until")]);
    const ended = steersAtParagraphEnd([before, steer, text(" until.\n\nNext.")]);
    expect(streaming.keyOf.get(streaming.blocks[0])).toBe(before);
    expect(ended.keyOf.get(ended.blocks[0])).toBe(before);
  });

  it("moves every steer of a chain that cut the same paragraph", () => {
    const second = { ...steer, steer: { id: "s2", text: "and us", state: "read" } } as ContentBlock;
    const first = text("The cause");
    const last = text(" resumed.\n\nNext.");
    const placed = steersAtParagraphEnd([first, steer, text(" is"), second, last]);
    expect(placed.blocks.map((block) => block.text ?? block.steer?.id)).toEqual([
      "The cause is resumed.",
      "s1",
      "s2",
      "\n\nNext.",
    ]);
    expect(placed.keyOf.get(placed.blocks[0])).toBe(first);
    expect(placed.keyOf.get(placed.blocks[3])).toBe(last);
  });

  it("leaves a steer that already sits between paragraphs or steps where it is", () => {
    const blocks = [text("Done.\n\n"), steer, text("Next.")];
    expect(steersAtParagraphEnd(blocks).blocks).toEqual(blocks);
    const step = { type: "tool_call", tool: "o2_SearchSQL" } as ContentBlock;
    expect(steersAtParagraphEnd([text("Half"), steer, step]).blocks).toEqual([
      text("Half"),
      steer,
      step,
    ]);
  });
});
