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

import type { ChatMessage } from "@/ts/interfaces/chat";

import { latestFollowUps, splitFollowUps } from "./followUpsText";

const BODY = "Upstream B causes the spikes.";

describe("splitFollowUps", () => {
  it("strips the plain, colon and fenced variants", () => {
    for (const tail of [
      'follow_ups ["a", "b"]',
      'follow_ups: ["a", "b"]',
      '```json\nfollow_ups: ["a", "b"]\n```',
    ])
      expect(splitFollowUps(`${BODY}\n\n${tail}  \n`)).toEqual({ text: BODY, items: ["a", "b"] });
  });

  it("strips a fence whose info string is follow_ups, as a reload after a card shows it", () => {
    const fenced = '```follow_ups\n["Show the alert history", "Check the alert query"]\n```';
    for (const text of [`${BODY}\n\n${fenced}`, `${BODY}\n${fenced}\n`])
      expect(splitFollowUps(text)).toEqual({
        text: BODY,
        items: ["Show the alert history", "Check the alert query"],
      });
    expect(splitFollowUps(fenced)).toEqual({
      text: "",
      items: ["Show the alert history", "Check the alert query"],
    });
  });

  it("works when the whole text is the follow-ups", () => {
    expect(splitFollowUps('follow_ups ["a"]')).toEqual({ text: "", items: ["a"] });
  });

  it("leaves malformed JSON, non-strings and non-final position untouched", () => {
    for (const text of [
      `${BODY}\nfollow_ups ["a", `,
      `${BODY}\nfollow_ups [1, 2]`,
      `${BODY}\nfollow_ups ["a"]\nMore prose.`,
      `${BODY} we saw follow_ups ["a"]`,
    ])
      expect(splitFollowUps(text)).toEqual({ text, items: [] });
  });
});

describe("latestFollowUps", () => {
  const ask = (turnId: string): ChatMessage => ({ role: "user", content: "q", turnId }) as never;
  const answer = (blocks: unknown[], versions?: ChatMessage[]): ChatMessage =>
    ({ role: "assistant", content: "a", contentBlocks: blocks, versions }) as never;
  const typed = (...items: string[]) => ({ type: "follow_ups", followUps: items });

  it("reads the latest answer's typed list, else the one trailing its text, three at most", () => {
    expect(latestFollowUps([ask("t1"), answer([typed("a", "b", "c", "d")])], {})).toEqual([
      "a",
      "b",
      "c",
    ]);
    const text = {
      type: "text",
      text: `Done.

follow_ups ["x"]`,
    };
    expect(latestFollowUps([ask("t1"), answer([text])], {})).toEqual(["x"]);
  });

  it("offers two under findings and none after a failed answer or before one", () => {
    const findings = { type: "findings", findings: {} };
    expect(latestFollowUps([ask("t1"), answer([findings, typed("a", "b", "c")])], {})).toEqual([
      "a",
      "b",
    ]);
    const failed = { type: "error", errorType: "server_error" };
    expect(latestFollowUps([ask("t1"), answer([typed("a"), failed])], {})).toEqual([]);
    expect(latestFollowUps([ask("t1")], {})).toEqual([]);
  });

  it("follows the version the reader picked", () => {
    const old = answer([typed("old")]);
    const messages = [ask("t1"), answer([typed("new")], [old])];
    expect(latestFollowUps(messages, {})).toEqual(["new"]);
    expect(latestFollowUps(messages, { t1: 1 })).toEqual(["old"]);
  });
});
