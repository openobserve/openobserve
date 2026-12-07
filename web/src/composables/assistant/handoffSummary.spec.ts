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

import { afterEach, describe, expect, it, vi } from "vitest";

import aiChatHandoff from "@/services/ai_chat_handoff";

import { cachedHandoffSummary, clearHandoffSummaries, handoffSummary } from "./handoffSummary";

vi.mock("@/services/ai_chat_handoff", () => ({ default: { summary: vi.fn() } }));

const summary = vi.mocked(aiChatHandoff.summary);
const answer = (text: string) =>
  Promise.resolve({ data: { text, turns_used: 2, turns_total: 5 } }) as ReturnType<
    typeof aiChatHandoff.summary
  >;

afterEach(() => {
  clearHandoffSummaries();
  summary.mockReset();
});

describe("handoffSummary", () => {
  it("says when the server cut the newest turn to fit", async () => {
    summary.mockReturnValue(
      Promise.resolve({
        data: { text: "x", turns_used: 1, turns_total: 1, truncated: true },
      }) as ReturnType<typeof aiChatHandoff.summary>,
    );
    await expect(handoffSummary("org", "s1", "t-cut")).resolves.toMatchObject({ truncated: true });
  });

  it("asks the server once per chat and newest answer, and redacts what comes back", async () => {
    summary.mockReturnValue(answer("use token=abc123 to call"));
    const first = await handoffSummary("org", "s1", "t1");
    expect(first).toEqual({
      text: "use token=[redacted] to call",
      turnsUsed: 2,
      turnsTotal: 5,
      truncated: false,
    });
    expect(cachedHandoffSummary("org", "s1", "t1")).toBe(true);
    await expect(handoffSummary("org", "s1", "t1")).resolves.toBe(first);
    expect(summary).toHaveBeenCalledTimes(1);
    expect(summary).toHaveBeenCalledWith("org", "s1", "t1");
  });

  it("drops claim markers outside code from the summary", async () => {
    summary.mockReturnValue(answer("Latency rose [^call_1].\n```\ngrep '[^a-z]'\n```"));
    const { text } = await handoffSummary("org", "s1", "t-claims");
    expect(text).toBe("Latency rose.\n```\ngrep '[^a-z]'\n```");
  });

  it("asks again after a new answer", async () => {
    summary.mockReturnValue(answer("x"));
    await handoffSummary("org", "s1", "t1");
    await handoffSummary("org", "s1", "t2");
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it("forgets a failed request so Retry asks again", async () => {
    summary.mockReturnValueOnce(Promise.reject(new Error("402")) as never);
    await expect(handoffSummary("org", "s1", "t1")).rejects.toThrow("402");
    expect(cachedHandoffSummary("org", "s1", "t1")).toBe(false);
    summary.mockReturnValue(answer("ok"));
    await expect(handoffSummary("org", "s1", "t1")).resolves.toMatchObject({ text: "ok" });
  });

  it("treats an empty summary as a failure, never cached", async () => {
    summary.mockReturnValueOnce(answer(" \n "));
    await expect(handoffSummary("org", "s1", "t1")).rejects.toThrow();
    expect(cachedHandoffSummary("org", "s1", "t1")).toBe(false);
    summary.mockReturnValue(answer("ok"));
    await expect(handoffSummary("org", "s1", "t1")).resolves.toMatchObject({ text: "ok" });
    expect(summary).toHaveBeenCalledTimes(2);
  });
});
