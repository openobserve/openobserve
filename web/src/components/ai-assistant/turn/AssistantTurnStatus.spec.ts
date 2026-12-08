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

import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnMeta, TurnState } from "@/composables/assistant/pure";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import AssistantTurnStatus from "./AssistantTurnStatus.vue";

const meta = (over: Partial<TurnMeta> = {}): TurnMeta => ({
  turnId: "t1",
  serverTurnId: null,
  ownedByThisTab: true,
  startedAt: 0,
  firstByteAt: null,
  traceId: null,
  lastSeq: null,
  usage: null,
  contextUsed: null,
  lastFrameAt: 0,
  ...over,
});

function mountStatus(
  turn: TurnState,
  over: {
    meta?: Partial<TurnMeta>;
    now?: number;
    variant?: "block" | "line" | "card";
    owned?: boolean;
    answer?: ChatMessage | null;
  } = {},
) {
  return mount(AssistantTurnStatus, {
    props: {
      turn,
      meta: meta(over.meta),
      variant: over.variant ?? "block",
      ownedByThisTab: over.owned ?? true,
      answer: over.answer ?? null,
      now: () => over.now ?? 1_000,
    },
  });
}

const answerOf = (...states: ContentBlock["stepState"][]): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: states.map((stepState, index) => ({
    type: "tool_call",
    tool: "SearchSQL",
    call_id: `c${index + 1}`,
    stepState,
    context: { stream_name: "default" },
  })),
});

const text = (wrapper: ReturnType<typeof mountStatus>) =>
  wrapper.find('[data-test="assistant-turn-status-text"]').text();

const timer = (wrapper: ReturnType<typeof mountStatus>) =>
  wrapper.find('[data-test="assistant-turn-status-elapsed"]');

const seconds = (wrapper: ReturnType<typeof mountStatus>) =>
  timer(wrapper).text().replace(/^·\s*/, "");

describe("AssistantTurnStatus", () => {
  afterEach(() => vi.useRealTimers());

  it.each<[string, TurnState, string]>([
    ["queued", { state: "queued" }, "Sending…"],
    ["connecting", { state: "connecting" }, "Connecting…"],
    ["thinking", { state: "responding.thinking" }, "Thinking"],
    ["writing", { state: "responding.writing" }, "Writing the answer"],
    [
      "running_tool",
      { state: "running_tool", tool: "SearchSQL", target: "default", callId: "c1" },
      "Querying default",
    ],
    [
      "awaiting_approval",
      { state: "awaiting_approval", callId: "c1" },
      "Waiting for your approval",
    ],
    ["awaiting_consent", { state: "awaiting_consent" }, "Waiting for your decision on paid usage"],
    ["reconnecting", { state: "reconnecting", attempt: 1 }, "Reconnecting…"],
    ["stopping", { state: "stopping" }, "Stopping…"],
  ])("reads the %s row from turnStatusText only (`30` §3.1)", (_name, turn, line) => {
    const wrapper = mountStatus(turn);
    expect(text(wrapper)).toBe(line);
    expect(wrapper.attributes("aria-live")).toBe("off");
    expect(wrapper.attributes("data-state")).toBe(turn.state);
  });

  it("renders nothing for idle and every terminal (the outcome block owns those)", () => {
    for (const turn of [
      { state: "idle" },
      { state: "done", saved: "server" },
      { state: "stopped", steps: 0, partial: false },
    ] as TurnState[])
      expect(mountStatus(turn).find('[data-test="assistant-turn-status"]').exists()).toBe(false);
  });

  it("keeps the words still and the total in its own tabular slot; a stall says only itself (A2, HT-01 AC 3)", () => {
    const tool: TurnState = {
      state: "running_tool",
      tool: "SearchSQL",
      target: "default",
      callId: "c1",
    };
    const early = mountStatus(tool, { now: 4_000, meta: { lastFrameAt: 4_000 } });
    expect(text(early)).toBe("Querying default");
    expect(timer(early).text()).toBe("· 4 s");
    expect(timer(early).classes()).toEqual(
      expect.arrayContaining(["tabular-nums", "whitespace-nowrap"]),
    );
    expect(timer(early).classes()).not.toContain("ms-auto");
    const later = mountStatus(tool, { now: 12_000, meta: { lastFrameAt: 12_000 } });
    expect(text(later)).toBe("Querying default");
    expect(seconds(later)).toBe("12 s");
    const stalled = mountStatus(tool, { now: 31_000 });
    expect(text(stalled)).toBe("No response for 31 s");
    expect(stalled.attributes("data-tone")).toBe("warning");
    expect(stalled.classes()).toContain("text-status-warning-text");
    expect(timer(stalled).exists()).toBe(false);
  });

  it("names the running step's number, the steps beside it and the results it thinks about (D3-c)", () => {
    const running: TurnState = {
      state: "running_tool",
      tool: "SearchSQL",
      target: "default",
      callId: "c2",
    };
    const fresh = { lastFrameAt: 1_000 };
    expect(text(mountStatus(running, { meta: fresh, answer: answerOf("done", "running") }))).toBe(
      "Querying default · step 2",
    );
    expect(
      text(mountStatus(running, { meta: fresh, answer: answerOf("running", "running") })),
    ).toBe("Querying default and 1 more");
    const thinking: TurnState = { state: "responding.thinking" };
    // The finished trail lists a failed step as a row, so it is a result too (A4).
    expect(text(mountStatus(thinking, { meta: fresh, answer: answerOf("done", "failed") }))).toBe(
      "Thinking about 2 results",
    );
    expect(text(mountStatus(thinking, { meta: fresh }))).toBe("Thinking");
  });

  it("counts the rows the finished trail shows: schema reads fold into one, a running step waits (A4)", () => {
    const schema = (callId: string, stream: string): ContentBlock => ({
      type: "tool_call",
      tool: "StreamSchema",
      call_id: callId,
      stepState: "done",
      context: { stream_name: stream },
    });
    const answer: ChatMessage = {
      role: "assistant",
      content: raw(""),
      contentBlocks: [
        schema("s1", "default"),
        schema("s2", "other"),
        ...answerOf("done").contentBlocks!,
      ],
    };
    const thinking: TurnState = { state: "responding.thinking" };
    expect(text(mountStatus(thinking, { meta: { lastFrameAt: 1_000 }, answer }))).toBe(
      "Thinking about 2 results",
    );
    const withRunning = {
      ...answer,
      contentBlocks: [
        ...answer.contentBlocks!,
        ...answerOf("running").contentBlocks!.map((b) => ({ ...b, call_id: "c9" })),
      ],
    };
    expect(text(mountStatus(thinking, { meta: { lastFrameAt: 1_000 }, answer: withRunning }))).toBe(
      "Thinking about 2 results",
    );
  });

  it("times the whole turn, never the current state, so the words never change on a tick (A2)", () => {
    const thinking: TurnState = { state: "responding.thinking" };
    const wrapper = mountStatus(thinking, {
      now: 40_000,
      meta: { startedAt: 0, stateEnteredAt: 32_000, lastFrameAt: 39_000 },
    });
    expect(text(wrapper)).toBe("Thinking");
    expect(seconds(wrapper)).toBe("40 s");
  });

  it("stalls from the last data frame, so only a turn sending nothing but keepalives warns (R5)", () => {
    const thinking: TurnState = { state: "responding.thinking" };
    const alive = mountStatus(thinking, {
      now: 80_000,
      meta: { startedAt: 0, lastFrameAt: 0, lastByteAt: 75_000 },
    });
    expect(alive.attributes("data-tone")).toBe("neutral");
    const silent = mountStatus(thinking, {
      now: 80_000,
      meta: { startedAt: 0, lastFrameAt: 0, lastByteAt: 40_000 },
    });
    expect(text(silent)).toBe("No response for 40 s");
  });

  it("shows no timer under 3 s and the app's dots spinner in a hidden slot while it works", () => {
    const thinking: TurnState = { state: "responding.thinking" };
    const fresh = mountStatus(thinking, { now: 2_999, meta: { lastFrameAt: 2_999 } });
    expect(timer(fresh).exists()).toBe(false);
    expect(seconds(mountStatus(thinking, { now: 3_000, meta: { lastFrameAt: 3_000 } }))).toBe(
      "3 s",
    );
    const spinner = fresh.get('[data-test="assistant-turn-status-spinner"]');
    expect(spinner.findAll(".animate-bounce")).toHaveLength(3);
    expect(spinner.element.parentElement?.getAttribute("aria-hidden")).toBe("true");
    expect(spinner.element.parentElement?.className).toContain("motion-reduce:**:animate-none");
  });

  it("pauses with no motion while the turn waits on the user (HT-01 AC 4)", () => {
    const wrapper = mountStatus({ state: "awaiting_approval", callId: "c1" }, { now: 60_000 });
    expect(wrapper.find('[data-test="assistant-turn-status-spinner"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-turn-status-glyph"]').exists()).toBe(true);
    expect(wrapper.attributes("data-tone")).toBe("neutral");
  });

  it("draws the still retry glyph while reconnecting, never the pulse", () => {
    const wrapper = mountStatus({ state: "reconnecting", attempt: 1 });
    expect(wrapper.find('[data-test="assistant-turn-status-spinner"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-turn-status-glyph"]').exists()).toBe(true);
  });

  it("says another tab answers when this tab does not own the turn, with no timer of its own", () => {
    const wrapper = mountStatus({ state: "responding.writing" }, { owned: false });
    expect(text(wrapper)).toBe("Answering in another session");
    expect(timer(wrapper).exists()).toBe(false);
  });

  it("leaves Stop to the composer in the block variant; line and card render it (`30` §3.2)", async () => {
    expect(
      mountStatus({ state: "connecting" })
        .find('[data-test="assistant-turn-status-stop"]')
        .exists(),
    ).toBe(false);
    const line = mountStatus({ state: "connecting" }, { variant: "line" });
    await line.get('[data-test="assistant-turn-status-stop"]').trigger("click");
    expect(line.emitted("stop")).toHaveLength(1);
    const card = mountStatus({ state: "stopping" }, { variant: "card" });
    expect(card.get('[data-test="assistant-turn-status-stop"]').attributes("aria-disabled")).toBe(
      "true",
    );
  });

  describe("clock", () => {
    beforeEach(() => vi.useFakeTimers());

    it("redraws elapsed once a second while live and keeps no timer once ended (PERF-07)", async () => {
      let now = 6_000;
      const wrapper = mount(AssistantTurnStatus, {
        props: {
          turn: { state: "responding.thinking" },
          meta: meta({ lastFrameAt: 6_000 }),
          variant: "block",
          ownedByThisTab: true,
          now: () => now,
        },
      });
      expect(seconds(wrapper)).toBe("6 s");
      now = 7_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(text(wrapper)).toBe("Thinking");
      expect(seconds(wrapper)).toBe("7 s");
      await wrapper.setProps({ turn: { state: "done", saved: "server" } });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("host copy", () => {
    const mountCopy = (turn: TurnState, copy: "helper" | "rca", now: number, line?: string) =>
      mount(AssistantTurnStatus, {
        props: {
          turn,
          meta: meta({ startedAt: 0, lastFrameAt: now }),
          variant: "line",
          ownedByThisTab: true,
          copy,
          ...(line && { line: raw(line) }),
          now: () => now,
        },
      });
    const line = (wrapper: ReturnType<typeof mountCopy>) =>
      wrapper.get('[data-test="assistant-turn-status-text"]').text();

    it("words the helper's run in its own copy with whole seconds", () => {
      expect(line(mountCopy({ state: "connecting" } as TurnState, "helper", 500))).toBe("Sending…");
      expect(line(mountCopy({ state: "responding.writing" } as TurnState, "helper", 3_400))).toBe(
        "Generating… 3 s",
      );
    });

    it("words an analysis as starting, then analysing with its elapsed time", () => {
      expect(line(mountCopy({ state: "connecting" } as TurnState, "rca", 200))).toBe(
        "Starting analysis… 0 s",
      );
      expect(line(mountCopy({ state: "responding.writing" } as TurnState, "rca", 12_000))).toBe(
        "Analysing · 12 s",
      );
    });

    it("lets the host's own line win", () => {
      expect(
        line(
          mountCopy({ state: "responding.writing" } as TurnState, "rca", 1_000, "Reconnecting…"),
        ),
      ).toBe("Reconnecting…");
    });
  });

  it.each([
    { state: "connecting" },
    { state: "responding.thinking" },
    { state: "responding.writing" },
    { state: "running_tool", tool: "search_logs", target: "default" },
    { state: "reconnecting", attempt: 1 },
    { state: "stopping" },
    { state: "awaiting_consent" },
  ] as TurnState[])("words $state the same in the block, line and card variants", (turn) => {
    const looks = (["block", "line", "card"] as const).map((variant) => {
      const wrapper = mountStatus(turn, { variant, now: 40_000, meta: { lastFrameAt: 1_000 } });
      const root = wrapper.find('[data-test="assistant-turn-status"]');
      return {
        line: root.exists() ? root.get('[data-test="assistant-turn-status-text"]').text() : null,
        tone: root.attributes("data-tone") ?? null,
        glyph: root.find('[data-test="assistant-turn-status-glyph"]').exists()
          ? root.get('[data-test="assistant-turn-status-glyph"]').attributes("name")
          : null,
      };
    });
    expect(looks[1]).toEqual(looks[0]);
    expect(looks[2]).toEqual(looks[0]);
  });
});
