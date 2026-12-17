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

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computed, nextTick, reactive } from "vue";

import { createWalkthroughHost } from "@/composables/assistant";
import {
  assistantSessionSourceKey,
  assistantTranscriptHostKey,
  assistantWalkthroughKey,
  projectRecord,
  type AssistantSession,
  type AssistantTranscriptHost,
  type TurnState,
} from "@/composables/assistant/pure";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import { composerUi } from "@/components/ai-assistant/composer/composerUi";

import AssistantTranscript from "./AssistantTranscript.vue";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;
// A stubbed observer is put back alone; unstubAllGlobals would also drop the setup's ResizeObserver.
const SETUP_INTERSECTION_OBSERVER = globalThis.IntersectionObserver;

vi.mock("./AssistantMessageActions.vue", () => ({
  __esModule: true,
  default: {
    name: "ActionsStub",
    props: ["fresh", "variant", "rateable"],
    template:
      '<div data-test="actions-stub-bar" :data-variant="variant" :data-rateable="rateable ? \'\' : undefined"><slot name="versions" /></div>',
  },
}));

// Packs are on, and the pack rows are a double that shows which message they were handed.
vi.mock("@/constants/starterPacks", () => ({ STARTER_PACKS_ENABLED: true }));
vi.mock("@/components/starterPacks/StarterPackTurnRows.vue", () => ({
  __esModule: true,
  default: {
    name: "PackRowsStub",
    props: ["request", "org"],
    template: '<div data-test="pack-rows-stub" :data-org="org">{{ request.content }}</div>',
  },
}));

const COMPACTED = join(
  __dirname,
  "../../../composables/assistant/__fixtures__/record/compacted/frames.json",
);

const prompt = (text: string, turnId: string): ChatMessage => ({
  role: "user",
  content: raw(text),
  sentAt: 0,
  turnId,
});

const reply = (text: string, extra: ChatMessage["contentBlocks"] = []): ChatMessage => ({
  role: "assistant",
  content: raw(text),
  contentBlocks: [{ type: "text", text }, ...extra],
});

function liveSession(
  messages: ChatMessage[],
  turn: TurnState = { state: "done", saved: "server" },
) {
  return reactive({
    sid: "s1",
    org: "acme",
    messages,
    turn,
    turnMeta: {
      turnId: "t2",
      serverTurnId: null,
      ownedByThisTab: true,
      startedAt: 0,
      firstByteAt: null,
      traceId: null,
      lastSeq: null,
      usage: null,
      contextUsed: null,
      lastFrameAt: Date.now(),
    },
    ui: { expandedSteps: [], follow: true, unseen: 0, activeVersion: {} as Record<string, number> },
    scroll: { top: "bottom" },
  }) as unknown as AssistantSession;
}

function mountLive(
  session: AssistantSession,
  over: Partial<AssistantTranscriptHost> = {},
  extra: Record<symbol, unknown> = {},
) {
  const host: AssistantTranscriptHost = {
    session: () => session,
    setFollow: vi.fn(),
    setScroll: vi.fn(),
    selectVersion: vi.fn((_sid, turnId, n) => (session.ui.activeVersion[turnId] = n)),
    outcomeAction: vi.fn(),
    isAdmin: () => true,
    persistence: () => true,
    online: () => true,
    focusComposer: vi.fn(),
    canRetry: () => true,
    ...over,
  };
  const wrapper = mount(AssistantTranscript, {
    props: { sid: "s1" },
    global: {
      provide: {
        [assistantSessionSourceKey as symbol]: () => computed(() => session.messages),
        [assistantTranscriptHostKey as symbol]: host,
        ...extra,
      },
    },
    attachTo: document.body,
  });
  return { wrapper, host };
}

const log = (wrapper: ReturnType<typeof mountLive>["wrapper"]) =>
  wrapper.get('[data-test="assistant-transcript"]');

describe("AssistantTranscript", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names a stale answer's Re-run by its step window's length, as the rerun applier takes it", async () => {
    const to = Date.now() - 3 * 3_600_000;
    const query = {
      type: "tool_call" as const,
      tool: "SearchSQL",
      call_id: "c1",
      stepState: "done" as const,
      callArgs: {
        stream_name: "app",
        sql: "SELECT 1",
        start_time: (to - 900_000) * 1000,
        end_time: to * 1000,
      },
    };
    const { wrapper } = mountLive(
      liveSession([prompt("why 5xx?", "t1"), reply("Because.", [query])]),
    );
    await flushPromises();
    const bar = wrapper
      .findAllComponents({ name: "ActionsStub" })
      .find((stub) => stub.props("variant") !== "prompt")!;
    const fresh = bar.props("fresh") as { range: string };
    expect(String(fresh.range)).toBe("the last 15 min");
  });

  it("is the one named log, masked, focusable as a scroll region and silent (`95` §1, HT-10 AC 1)", () => {
    const { wrapper } = mountLive(liveSession([prompt("why 5xx?", "t1"), reply("Because.")]));
    const el = log(wrapper);
    expect(el.element.tagName).toBe("SECTION");
    expect(el.attributes()).toMatchObject({
      role: "log",
      "aria-live": "off",
      "aria-label": `Conversation with ${brandNames.autobot}`,
      tabindex: "0",
      "data-dd-privacy": "mask",
    });
  });

  it("renders turns as articles keyed by turn id, the answer named and focusable (`30` §1.6, X-28)", () => {
    const { wrapper } = mountLive(
      liveSession([
        prompt("why 5xx?\nsecond line", "t1"),
        reply("Because."),
        prompt("and now?", "t2"),
        reply("Fine."),
      ]),
    );
    const turns = wrapper.findAll("article[data-turn-id]");
    expect(turns.map((turn) => turn.attributes("data-test"))).toEqual([
      "assistant-turn-t1",
      "assistant-turn-t2",
    ]);
    expect(turns[0].attributes("aria-label")).toBe("Turn 1: why 5xx?");
    const answer = wrapper.get('[data-test="assistant-answer-t1"]');
    expect(answer.attributes("tabindex")).toBe("-1");
    expect(answer.attributes("aria-label")).toBe(`${brandNames.autobot}, answer to why 5xx?`);
    expect((wrapper.vm as unknown as { focusLatestAnswer(): boolean }).focusLatestAnswer()).toBe(
      true,
    );
    expect(document.activeElement).toBe(wrapper.get('[data-test="assistant-answer-t2"]').element);
  });

  it("is aria-busy with the status row under the running prompt, and drops both on every terminal (HT-10 AC 3)", async () => {
    const session = liveSession([prompt("why?", "t1")], { state: "connecting" });
    const { wrapper } = mountLive(session);
    expect(log(wrapper).attributes("aria-busy")).toBe("true");
    expect(wrapper.find('[data-test="assistant-turn-status"]').exists()).toBe(true);
    for (const turn of [
      {
        state: "failed",
        error: { code: "unknown", phase: "post_admission", retryable: true, action: "retry" },
      },
      { state: "stopped", steps: 0, partial: false },
      { state: "done", saved: "server" },
    ] as TurnState[]) {
      session.turn = turn;
      await flushPromises();
      expect(log(wrapper).attributes("aria-busy")).toBeUndefined();
      expect(wrapper.find('[data-test="assistant-turn-status"]').exists()).toBe(false);
    }
  });

  it("puts the live line inside the running answer, never as a row between prompt and answer (D3-b)", async () => {
    const session = liveSession([prompt("why?", "t1")], { state: "connecting" });
    const { wrapper } = mountLive(session);
    await flushPromises();
    const answer = wrapper.get('[data-test="assistant-turn-t1"] [data-answer]');
    expect(answer.find("[data-status-row]").exists()).toBe(true);
    session.messages.push(reply("partial"));
    session.turn = { state: "responding.writing" };
    await flushPromises();
    const rows = wrapper.findAll("[data-status-row]");
    expect(rows).toHaveLength(1);
    expect(rows[0].element.closest("[data-answer]")).not.toBeNull();
  });

  it("observes the status row of every running turn, not only the first (HT-01 AC 8)", async () => {
    const observed: Element[] = [];
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe(el: Element) {
          if (!el.matches("[data-status-row]")) return;
          observed.push(el);
          callbacks.push(this.cb);
        }
        disconnect() {}
      },
    );
    const session = liveSession([prompt("one", "t1")], { state: "connecting" });
    const { wrapper } = mountLive(session);
    await flushPromises();
    expect(observed).toHaveLength(1);
    session.turn = { state: "done", saved: "server" };
    session.messages.push(reply("first"));
    await flushPromises();
    session.messages.push(prompt("two", "t2"));
    session.turn = { state: "connecting" };
    await flushPromises();
    expect(observed).toHaveLength(2);
    expect(wrapper.get('[data-test="assistant-turn-t2"] [data-status-row]').element).toBe(
      observed[1],
    );
    callbacks[1](
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(wrapper.emitted("status-visible")?.at(-1)).toEqual([true]);
    vi.stubGlobal("IntersectionObserver", SETUP_INTERSECTION_OBSERVER);
  });

  it("brings the row back below the answered record and reports it visible once a card is answered (A1, A3)", async () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(el: Element) {
          if (el.matches("[data-status-row]")) observed.push(el);
        }
        disconnect() {}
      },
    );
    const session = liveSession([prompt("one", "t1"), reply("first")], {
      state: "awaiting_approval",
      callId: "q1",
      question: true,
    });
    Object.assign(session, { pendingApproval: { id: "q1" } });
    const { wrapper } = mountLive(session);
    await flushPromises();
    expect(wrapper.find("[data-status-row]").exists()).toBe(false);
    Object.assign(session, { pendingApproval: null });
    session.turn = { state: "responding.thinking" };
    await flushPromises();
    const row = wrapper.get("[data-status-row]").element;
    expect(observed.at(-1)).toBe(row);
    expect(wrapper.emitted("status-visible")?.at(-1)).toEqual([true]);
    const answer = wrapper.get('[data-test="assistant-answer-t1"]').element;
    expect(answer.lastElementChild).toBe(row);
    vi.stubGlobal("IntersectionObserver", SETUP_INTERSECTION_OBSERVER);
  });

  it("leaves a followed turn's status to the shell's elsewhere row", async () => {
    const session = liveSession([prompt("one", "t1")], { state: "responding.thinking" });
    session.turnMeta.ownedByThisTab = false;
    const { wrapper } = mountLive(session);
    await flushPromises();
    expect(wrapper.find("[data-status-row]").exists()).toBe(false);
  });

  it("observes the latest answer and reports when it leaves the view, so Go to answer shows only then", async () => {
    const observed: Element[] = [];
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          callbacks.push(cb);
        }
        observe(el: Element) {
          observed.push(el);
        }
        disconnect() {}
      },
    );
    const session = liveSession([prompt("one", "t1"), reply("first")], {
      state: "done",
      saved: "server",
    });
    const { wrapper } = mountLive(session);
    await flushPromises();
    session.messages.push(prompt("two", "t2"), reply("second"));
    await flushPromises();
    const latest = wrapper.get('[data-test="assistant-answer-t2"]').element;
    expect(observed.at(-1)).toBe(latest);
    const callback = callbacks.at(-1);
    callback?.(
      [{ isIntersecting: false } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(wrapper.emitted("answer-visible")?.at(-1)).toEqual([false]);
    callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(wrapper.emitted("answer-visible")?.at(-1)).toEqual([true]);
    vi.stubGlobal("IntersectionObserver", SETUP_INTERSECTION_OBSERVER);
  });

  it("renders a stored outcome after its answer and routes its action to the host", async () => {
    const session = liveSession(
      [
        prompt("why?", "t1"),
        reply("partial", [
          {
            type: "turn_outcome",
            outcome: {
              kind: "failed",
              code: "stream_dropped",
              action: "retry",
              elapsedMs: 40_000,
              at: 0,
            },
          },
        ]),
      ],
      {
        state: "failed",
        error: {
          code: "stream_dropped",
          phase: "post_admission",
          retryable: true,
          action: "retry",
        },
      },
    );
    const { wrapper, host } = mountLive(session);
    const outcome = wrapper.get('[data-test="assistant-turn-outcome"]');
    expect(outcome.attributes("data-code")).toBe("stream_dropped");
    expect(outcome.text()).toContain("Connection lost. The answer above is incomplete.");
    await wrapper.get('[data-test="assistant-turn-outcome-action"]').trigger("click");
    expect(host.outcomeAction).toHaveBeenCalledWith(
      "s1",
      "retry",
      expect.objectContaining({ code: "stream_dropped" }),
    );
  });

  it("explains why Continue is unavailable until the current answer ends", async () => {
    const session = liveSession(
      [
        prompt("first", "t1"),
        reply("partial", [{ type: "turn_outcome", outcome: { kind: "stopped" } }]),
        prompt("next", "t2"),
      ],
      { state: "responding.thinking" },
    );
    const { wrapper, host } = mountLive(session);
    const action = wrapper.get('[data-test="assistant-turn-outcome-action"]');
    expect(action.attributes("aria-disabled")).toBe("true");
    expect(wrapper.text()).toContain("Wait for this answer to finish, or stop it.");
    await action.trigger("click");
    expect(host.outcomeAction).not.toHaveBeenCalled();

    session.turn = { state: "done", saved: "server" };
    await nextTick();
    await action.trigger("click");
    expect(host.outcomeAction).toHaveBeenCalledWith("s1", "continue", expect.anything());
  });

  it("marks a compacted turn with a divider above its prompt, from the stored record", () => {
    const record = JSON.parse(readFileSync(COMPACTED, "utf8"));
    const messages = projectRecord(record.turns, "owner", { timezone: "UTC" });
    const { wrapper } = mountLive(liveSession(messages));
    const dividers = wrapper.findAll('[data-test="assistant-compaction-divider"]');
    expect(dividers).toHaveLength(1);
    expect(dividers[0].text()).toMatch(
      new RegExp(`^Earlier context was summarised by ${brandNames.autobot} at `),
    );
    const turn = wrapper.get('[data-test="assistant-turn-t-cmp-2"]');
    expect(turn.find('[data-test="assistant-compaction-divider"]').exists()).toBe(true);
  });

  it("claims kept findings only when answer text shows, never for steps alone (U6)", () => {
    const steps: ChatMessage = {
      role: "assistant",
      content: raw(""),
      contentBlocks: [
        { type: "tool_call", tool: "SearchSQL", stepState: "done" },
        { type: "tool_call", tool: "StreamList", stepState: "done" },
        { type: "turn_outcome", outcome: { kind: "stopped", steps: 2 } },
      ],
    };
    const { wrapper } = mountLive(liveSession([prompt("q", "t1"), steps]));
    expect(wrapper.get('[data-test="assistant-turn-outcome-title"]').text()).toBe(
      "Stopped after 2 steps, incomplete",
    );
  });

  it("says a stop another session made as a stop, with the local Stop's Continue (#3955)", () => {
    const stopped = reply("so far", [
      { type: "turn_outcome", outcome: { kind: "stopped", steps: 1, elsewhere: true } },
    ]);
    const { wrapper } = mountLive(
      liveSession([prompt("q", "t1"), stopped], { state: "stopped", steps: 1, partial: true }),
    );
    const outcome = wrapper.get('[data-test="assistant-turn-outcome"]');
    expect(outcome.attributes("data-kind")).toBe("stopped");
    expect(wrapper.get('[data-test="assistant-turn-outcome-title"]').text()).toBe(
      "Stopped from another session",
    );
    expect(outcome.find('[data-test="assistant-turn-outcome-action"]').text()).toBe("Continue");
  });

  it("counts the steps of a reloaded stopped answer, as the live one did (TA1-02)", () => {
    const reloaded: ChatMessage = {
      role: "assistant",
      content: raw("so far"),
      contentBlocks: [
        { type: "tool_call", tool: "StreamList", stepState: "done" },
        { type: "tool_call", tool: "SearchSQL", stepState: "done" },
        { type: "tool_call", tool: "SearchSQL", stepState: "interrupted" },
        { type: "text", text: "so far" },
        { type: "status", turnStatus: "stopped" },
      ],
    };
    const { wrapper } = mountLive(liveSession([prompt("q", "t1"), reloaded]));
    expect(wrapper.get('[data-test="assistant-turn-outcome-title"]').text()).toBe(
      "Stopped after 3 steps, incomplete",
    );
  });

  it.each([
    ["status marker", { type: "status" as const, turnStatus: "stopped" as const }],
    [
      "typed outcome",
      { type: "turn_outcome" as const, outcome: { kind: "stopped" as const, steps: 17 } },
    ],
  ])("states the step count the trail chip opens to, from a %s (TA3-02)", (_name, end) => {
    const schema = (name: string) => ({
      type: "tool_call" as const,
      tool: "StreamSchema",
      call_id: name,
      context: { stream_name: name },
      success: true,
      stepState: "done" as const,
    });
    const stopped: ChatMessage = {
      role: "assistant",
      content: raw("so far"),
      contentBlocks: [
        { type: "tool_call", tool: "StreamList", call_id: "l", success: true, stepState: "done" },
        ...["a", "b", "c", "d", "e"].map(schema),
        { type: "tool_call", tool: "", stepState: "done" },
        { type: "tool_call", tool: "CreateAlert", pendingConfirmation: true, stepState: "running" },
        { type: "text", text: "so far" },
        end,
      ],
    };
    const { wrapper } = mountLive(liveSession([prompt("q", "t1"), stopped]));
    expect(wrapper.get('[data-test="assistant-turn-outcome-title"]').text()).toBe(
      "Stopped after 2 steps, incomplete",
    );
    expect(wrapper.get('[data-test="assistant-queries-line"]').text()).toContain("2 steps");
  });

  it("says when the running turn gains an outcome, never for a chat that opens with one (U12)", async () => {
    const outcome = {
      type: "turn_outcome" as const,
      outcome: { kind: "failed" as const, code: "unknown" },
    };
    const opened = liveSession([prompt("q", "t1"), reply("x", [outcome])]);
    const first = mountLive(opened);
    await flushPromises();
    expect(first.wrapper.emitted("outcome-shown")).toBeUndefined();
    first.wrapper.unmount();
    const session = liveSession([prompt("q", "t1"), reply("partial")], { state: "connecting" });
    const { wrapper } = mountLive(session);
    await flushPromises();
    session.messages[1].contentBlocks!.push(outcome);
    session.turn = {
      state: "failed",
      error: { code: "unknown", phase: "post_admission", retryable: true, action: "retry" },
    };
    await flushPromises();
    expect(wrapper.emitted("outcome-shown")).toHaveLength(1);
  });

  it("adds the not-saved block to the last answer from the live state (HT-01 AC 6)", () => {
    const { wrapper } = mountLive(
      liveSession([prompt("q", "t1"), reply("a")], { state: "done", saved: "not_saved" }),
    );
    expect(wrapper.get('[data-test="assistant-turn-outcome"]').attributes("data-kind")).toBe(
      "doneNotSaved",
    );
  });

  it("shows the answer row on a settled answer, Copy and Edit on the prompt, and drops both while a turn runs (H3)", async () => {
    const session = liveSession([prompt("q", "t1"), reply("a")]);
    const { wrapper } = mountLive(session);
    await flushPromises();
    const bars = wrapper.findAll('[data-test="actions-stub-bar"]');
    expect(bars.map((bar) => bar.attributes("data-variant") ?? "answer")).toEqual([
      "prompt",
      "answer",
    ]);
    expect(
      wrapper.find('[data-test="assistant-answer-t1"] [data-test="actions-stub-bar"]').exists(),
    ).toBe(true);
    session.turn = { state: "responding.writing" };
    await flushPromises();
    expect(wrapper.find('[data-test="actions-stub-bar"]').exists()).toBe(false);
  });

  it("offers a thumbs vote on a completed answer, never on a stopped one", async () => {
    const answerBar = async (session: AssistantSession) => {
      const { wrapper } = mountLive(session);
      await flushPromises();
      return wrapper.get('[data-test="assistant-answer-t1"] [data-test="actions-stub-bar"]');
    };
    const done = await answerBar(liveSession([prompt("q", "t1"), reply("a")]));
    expect(done.attributes("data-rateable")).toBe("");
    const stopped = await answerBar(
      liveSession([
        prompt("q", "t1"),
        reply("partial", [{ type: "turn_outcome", outcome: { kind: "stopped", steps: 1 } }]),
      ]),
    );
    expect(stopped.attributes("data-rateable")).toBeUndefined();
  });

  it("B-conversation-15: gives a findings-only answer, as the server stores it, its action row", async () => {
    const findings = {
      type: "findings",
      likely_cause: "Shared db upstream is resetting connections, failing inventory and checkout",
      confidence: "medium",
      evidence: [{ text: "All 32 checkout 5xx name upstream inventory", kind: "inferred" }],
      ruled_out: [],
      unknowns: [],
      next_steps: ["Check the db connection pool"],
    };
    const turn = {
      turn_id: "t-find",
      status: "completed",
      created: 1,
      user: { text: "Analyze the 5xx errors", images: [] },
      frames: [
        { type: "message_delta", content: "\n\n" },
        findings,
        { type: "follow_ups", items: ["Show db errors"] },
        { type: "complete" },
      ],
    };
    const messages = projectRecord([turn] as never, "owner", { timezone: "UTC" });
    const { wrapper } = mountLive(liveSession(messages));
    await flushPromises();
    expect(
      wrapper.find('[data-test="assistant-answer-t-find"] [data-test="actions-stub-bar"]').exists(),
    ).toBe(true);
  });

  it("switches the shown attempt through the version picker (`30` §8.2)", async () => {
    const latest = reply("second try");
    latest.versions = [reply("first try")];
    const session = liveSession([prompt("q", "t1"), latest]);
    const { wrapper, host } = mountLive(session);
    await flushPromises();
    expect(
      wrapper
        .get('[data-test="assistant-answer-t1"] [data-test="actions-stub-bar"]')
        .find('[data-test="assistant-version-picker"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.get('[data-test="assistant-version-count"]').text()).toBe("2 of 2");
    await wrapper.get('[data-test="assistant-version-prev"]').trigger("click");
    expect(host.selectVersion).toHaveBeenCalledWith("s1", "t1", 1);
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-answer-t1"]').text()).toContain("first try");
    expect(composerUi("s1").status?.text).toBe("Version 1 of 2");
  });

  it("renders a record readonly: no status, no busy, no bars, outcomes as one line (`30` §11)", async () => {
    const wrapper = mount(AssistantTranscript, {
      props: {
        readonly: true,
        messages: [
          prompt("q", "t1"),
          reply("a", [{ type: "error", errorType: "agent_unavailable" }]),
        ],
      },
    });
    await flushPromises();
    expect(log(wrapper as never).attributes("data-readonly")).toBe("");
    expect(wrapper.find('[data-test^="actions-stub"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-turn-outcome"]').text()).toBe(
      `Failed: ${brandNames.autobot} didn't respond. Nothing was changed.`,
    );
  });

  it("leads each finished answer with steps with one steps control in the full page, opening the pane", async () => {
    const step = {
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: "c1",
      stepState: "done" as const,
    };
    const session = liveSession([
      prompt("q", "t1"),
      reply("a", [step, { type: "text", text: "Found 3 streams." }]),
      prompt("q2", "t2"),
      reply("b"),
    ]);
    const walkthrough = createWalkthroughHost({
      sid: () => "s1" as never,
      userOrgKey: () => "u:o",
    });
    const { wrapper } = mountLive(
      session,
      {},
      { [assistantWalkthroughKey as symbol]: walkthrough },
    );
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-walkthrough-chip"]').exists()).toBe(false);
    const controls = wrapper.findAll('[data-test="assistant-queries-line"]');
    expect(controls).toHaveLength(1);
    const answer = wrapper.get('[data-test="assistant-message-assistant"]');
    const text = answer.get('[data-test="assistant-block-text"]').element;
    expect(
      controls[0].element.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await controls[0].trigger("click");
    expect(walkthrough.turnId.value).toBe("t1");
    expect(walkthrough.entry.value?.message.contentBlocks?.[1]).toMatchObject({ call_id: "c1" });
    expect(controls[0].attributes("aria-expanded")).toBe("true");
    expect(controls[0].text()).toContain("Listed streams");
  });

  it("carries a running turn's status in its chip instead of a second status line", async () => {
    const running: TurnState = {
      state: "running_tool",
      tool: "StreamList",
      target: null,
      callId: "c1",
    };
    const step = {
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: "c1",
      stepState: "running" as const,
    };
    const session = liveSession([prompt("q", "t1"), reply("", [step])], running);
    const walkthrough = createWalkthroughHost({
      sid: () => "s1" as never,
      userOrgKey: () => null,
    });
    const { wrapper } = mountLive(
      session,
      {},
      { [assistantWalkthroughKey as symbol]: walkthrough },
    );
    await flushPromises();
    const chip = wrapper.get('[data-test="assistant-walkthrough-chip"]');
    expect(chip.find('[data-test="assistant-turn-status"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="assistant-turn-status"]')).toHaveLength(1);
    // Its accessible name is its text: the action, then the step and elapsed time it shows.
    expect(chip.attributes("aria-label")).toBeUndefined();
    const line = chip.get('[data-test="assistant-turn-status-text"]').text();
    expect(line).not.toBe("");
    expect(chip.text().startsWith("Show agent walkthrough")).toBe(true);
    expect(chip.text()).toContain(line);
  });

  it.each([
    ["an approval is pending", { pendingApproval: { id: "q1" } }],
    ["another tab owns the turn", { turnMeta: { ownedByThisTab: false } }],
  ])("keeps a running turn's chip with its steps while %s", async (_name, over) => {
    const running: TurnState = {
      state: "running_tool",
      tool: "GetAlert",
      target: null,
      callId: "c2",
    };
    const step = {
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: "c1",
      stepState: "done" as const,
    };
    const session = liveSession([prompt("q", "t1"), reply("", [step])], running);
    session.turnMeta.turnId = "t1";
    const { turnMeta, ...rest } = over as { turnMeta?: object };
    Object.assign(session, rest);
    if (turnMeta) Object.assign(session.turnMeta, turnMeta);
    const walkthrough = createWalkthroughHost({ sid: () => "s1" as never, userOrgKey: () => null });
    const { wrapper } = mountLive(
      session,
      {},
      { [assistantWalkthroughKey as symbol]: walkthrough },
    );
    await flushPromises();
    const chip = wrapper.get('[data-test="assistant-walkthrough-chip"]');
    expect(chip.find('[data-test="assistant-turn-status"]').exists()).toBe(false);
    await chip.trigger("click");
    expect(walkthrough.turnId.value).toBe("t1");
  });

  it("hands the pane a new entry only when its turn, message or state changes, not on each delta", async () => {
    const running: TurnState = { state: "responding.writing" };
    const step = {
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: "c1",
      stepState: "done" as const,
    };
    const session = liveSession([prompt("q", "t1"), reply("a", [step])], running);
    session.turnMeta.turnId = "t1";
    const walkthrough = createWalkthroughHost({ sid: () => "s1" as never, userOrgKey: () => null });
    walkthrough.toggle("t1");
    mountLive(session, {}, { [assistantWalkthroughKey as symbol]: walkthrough });
    await flushPromises();
    const first = walkthrough.entry.value;
    expect(first?.live).toBe(true);
    const answer = session.messages[1];
    answer.content = raw("a and more");
    const text = answer.contentBlocks?.find((block) => block.type === "text");
    if (text) text.text = "a and more";
    await flushPromises();
    expect(walkthrough.entry.value).toBe(first);
    Object.assign(session, { turn: { state: "done", saved: "server" } });
    await flushPromises();
    expect(walkthrough.entry.value).not.toBe(first);
    expect(walkthrough.entry.value?.live).toBe(false);
  });

  it("moves an open pane to an answer live sync adopted when it showed the one before", async () => {
    const step = (callId: string) => ({
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: callId,
      stepState: "done" as const,
    });
    const session = liveSession([prompt("q", "t1"), reply("a", [step("c1")])]);
    const walkthrough = createWalkthroughHost({ sid: () => "s1" as never, userOrgKey: () => null });
    walkthrough.toggle("t1");
    mountLive(session, {}, { [assistantWalkthroughKey as symbol]: walkthrough });
    await flushPromises();
    session.messages.push(prompt("q2", "t2"), reply("b", [step("c2")]));
    await flushPromises();
    expect(walkthrough.turnId.value).toBe("t2");
    expect(walkthrough.entry.value?.message.contentBlocks?.[1]).toMatchObject({ call_id: "c2" });
    // A reader of an older answer keeps their place.
    walkthrough.toggle("t1");
    session.messages.push(prompt("q3", "t3"), reply("c", [step("c3")]));
    await flushPromises();
    expect(walkthrough.turnId.value).toBe("t1");
  });

  it("keeps the pane on the last answer with steps until a new one takes its first step", async () => {
    const step = (callId: string) => ({
      type: "tool_call" as const,
      tool: "StreamList",
      call_id: callId,
      stepState: "done" as const,
    });
    const session = liveSession([prompt("q", "t1"), reply("a", [step("c1")])]);
    const walkthrough = createWalkthroughHost({ sid: () => "s1" as never, userOrgKey: () => null });
    walkthrough.toggle("t1");
    mountLive(session, {}, { [assistantWalkthroughKey as symbol]: walkthrough });
    await flushPromises();
    session.messages.push(prompt("q2", "t2"), reply(""));
    session.turn = { state: "responding.writing" };
    await flushPromises();
    expect(walkthrough.turnId.value).toBe("t1");
    session.turn = { state: "done", saved: "server" };
    await flushPromises();
    expect(walkthrough.turnId.value).toBe("t1");
    session.messages.push(prompt("q3", "t3"), reply(""));
    session.turn = { state: "responding.writing" };
    await flushPromises();
    session.messages[5].contentBlocks!.push(step("c3"));
    await flushPromises();
    expect(walkthrough.turnId.value).toBe("t3");
  });

  it("offers Jump to latest only while the reader has scrolled up, and jumps through the scroll model", async () => {
    const session = liveSession([prompt("q", "t1"), reply("a")]);
    const { wrapper, host } = mountLive(session);
    expect(wrapper.find('[data-test="assistant-transcript-jump-latest"]').exists()).toBe(false);
    session.ui.follow = false;
    session.ui.unseen = 2;
    await flushPromises();
    const pill = wrapper.get('[data-test="assistant-transcript-jump-latest"]');
    expect(pill.attributes("aria-label")).toContain("2");
    await pill.trigger("click");
    expect(host.setFollow).toHaveBeenCalledWith("s1", true);
  });

  it("gives Jump to latest a 2.75 rem target both ways on touch and below md", async () => {
    const session = liveSession([prompt("q", "t1"), reply("a")]);
    const { wrapper } = mountLive(session);
    session.ui.follow = false;
    await flushPromises();
    const classes = wrapper.get('[data-test="assistant-transcript-jump-latest"]').classes();
    expect(classes).toEqual(expect.arrayContaining(TOUCH_TARGET_CLASS.split(" ")));
    // A phone's answer actions span the middle, so the button keeps to the end, clear of them.
    expect(wrapper.get('[data-test="assistant-transcript-jump-row"]').classes()).toEqual(
      expect.arrayContaining(["max-md:justify-end", "max-md:pe-3"]),
    );
  });

  it("ends the log in a band under Jump to latest that takes the clicks, so nothing hidden there is live (#18031)", async () => {
    const session = liveSession([prompt("q", "t1"), reply("a")]);
    const { wrapper } = mountLive(session);
    const band = () => log(wrapper).find('[data-test="assistant-transcript-jump-band"]');
    const pad = "scroll-pb-[calc(var(--o-composer-h,0rem)+4.75rem)]";
    expect(band().exists()).toBe(false);
    session.ui.follow = false;
    await flushPromises();
    // In the log, so a wheel over it scrolls; stacked over the turns with no height of its own, so it moves no line.
    expect(band().classes()).toEqual(
      expect.arrayContaining(["sticky", "z-40", "h-0", "-bottom-3"]),
    );
    expect(band().classes()).not.toContain("pointer-events-none");
    // It reaches past the 2.75 rem button's top, and a control tabbed to under it scrolls clear of it.
    expect(band().get("div").classes()).toContain("h-19");
    expect(log(wrapper).classes()).toContain(pad);
    expect(
      log(wrapper)
        .classes()
        .some((name) => name.startsWith("mask-")),
    ).toBe(false);
    expect(wrapper.get('[data-test="assistant-transcript-jump-row"]').classes()).toEqual(
      expect.arrayContaining(["bottom-[calc(var(--o-composer-h,0rem)+0.75rem)]", "justify-center"]),
    );
    await wrapper.setProps({ density: "roomy" });
    expect(band().classes()).toContain("-bottom-4");
    session.ui.follow = true;
    await flushPromises();
    expect(band().exists()).toBe(false);
    expect(log(wrapper).classes()).not.toContain(pad);
  });

  it("gives each answer the anchor its share link lands on", async () => {
    const { wrapper } = mountLive(liveSession([prompt("q", "t1"), reply("a")]));
    expect(wrapper.get('[data-test="assistant-answer-t1"]').attributes("id")).toBe("answer-t1");
  });

  it("lands on the answer a share link names, by its turn or the server's turn id", async () => {
    window.location.hash = "#answer-srv-2";
    const answer = reply("second", [{ type: "footer", footer: { serverTurnId: "srv-2" } }]);
    const wrapper = mount(AssistantTranscript, {
      props: {
        readonly: true,
        messages: [prompt("q1", "t1"), reply("first"), prompt("q2", "t2"), answer],
      },
      attachTo: document.body,
    });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[data-test="assistant-answer-t2"]').element);
    window.location.hash = "";
  });

  it("mounts only the latest 40 turns above 150 blocks, and Show earlier adds 40 more (`30` §1.4)", async () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 100; i++) messages.push(prompt(`q${i}`, `t${i}`), reply(`a${i}`));
    const { wrapper } = mountLive(liveSession(messages));
    expect(wrapper.findAll("article[data-turn-id]")).toHaveLength(40);
    expect(wrapper.get('[data-test="assistant-transcript-window"]').text()).toContain(
      "120 earlier messages",
    );
    await wrapper.get('[data-test="assistant-transcript-earlier"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll("article[data-turn-id]")).toHaveLength(80);
  });
});

describe("AssistantTranscript: agents (MULTI-AGENT-03, 04, 05)", () => {
  const handedPrompt = (over: Partial<ChatMessage> = {}): ChatMessage => ({
    ...prompt("look deeper", "t2"),
    agentId: "sre",
    handoffFrom: "o2-ai",
    ...over,
  });

  it("names each answer by its own turn's agent, in a byline only for an agent other than the default", () => {
    const session = liveSession([
      { ...prompt("first", "t1"), agentId: "o2-ai" },
      reply("one"),
      handedPrompt(),
      reply("two"),
    ]);
    const { wrapper } = mountLive(session);
    const metas = wrapper.findAll('[data-test="assistant-agent-identity"]');
    expect(metas.map((meta) => meta.attributes("data-agent"))).toEqual(["sre"]);
    expect(wrapper.get('[data-test="assistant-answer-t1"]').attributes("aria-label")).toMatch(
      /, answer to first$/,
    );
    expect(wrapper.get('[data-test="assistant-answer-t2"]').attributes("aria-label")).toBe(
      `${brandNames.autoInvestigate}, answer to look deeper`,
    );
  });

  it("writes the marker before the handed turn with what was carried, and says to whom once", () => {
    const session = liveSession([
      prompt("first", "t1"),
      reply("one"),
      handedPrompt(),
      reply("two"),
    ]);
    const { wrapper } = mountLive(session);
    const turn = wrapper.get('[data-test="assistant-turn-t2"]');
    expect(turn.element.firstElementChild?.getAttribute("data-test")).toBe(
      "assistant-handoff-marker",
    );
    expect(wrapper.findAll('[data-test="assistant-handoff-marker"]')).toHaveLength(1);
    expect(turn.get('[data-test="assistant-handoff-given-panel"]').text()).toContain(
      "1 questions, 1 answers",
    );
    expect(turn.get('[data-test="assistant-message-meta"]').text()).toBe(
      `To ${brandNames.autoInvestigate}`,
    );
  });

  it("renders no marker without the echo", () => {
    const session = liveSession([prompt("first", "t1"), reply("one")]);
    const { wrapper } = mountLive(session);
    expect(wrapper.find('[data-test="assistant-handoff-marker"]').exists()).toBe(false);
  });

  it("shows one failed row for a failed hand-off, in the marker's place", () => {
    const failed = handedPrompt({
      handoffFrom: undefined,
      agentId: "o2-ai",
      handoffFailed: { from: "o2-ai", to: "sre" },
    });
    const session = liveSession([prompt("first", "t1"), reply("one"), failed, reply("two")]);
    session.nextAgentId = "sre";
    const { wrapper } = mountLive(session);
    expect(wrapper.find('[data-test="assistant-handoff-marker"]').exists()).toBe(false);
    const row = wrapper.get('[data-code="handoff_failed"]');
    expect(row.text()).toContain(`Couldn't hand this chat to ${brandNames.autoInvestigate}.`);
    expect(row.get('[data-test="assistant-turn-outcome-action"]').attributes("aria-label")).toBe(
      "Try again",
    );
    expect(row.find('[data-test="assistant-turn-outcome-agent-fallback"]').exists()).toBe(true);
  });

  it("settles the failed row once Next is gone", () => {
    const failed = handedPrompt({
      handoffFrom: undefined,
      agentId: "o2-ai",
      handoffFailed: { from: "o2-ai", to: "sre" },
    });
    const session = liveSession([failed, reply("two")]);
    const { wrapper } = mountLive(session);
    expect(wrapper.get('[data-code="handoff_failed"]').attributes("data-readonly")).toBe("");
  });

  it("shows a live suggestion after the last answer only, and never on a readonly page", () => {
    const session = liveSession([prompt("first", "t1"), reply("one")]);
    session.turnMeta.handoffSuggestion = { agent: "sre", reason: "root cause" };
    const { wrapper } = mountLive(session);
    expect(
      wrapper
        .get('[data-test="assistant-turn-t1"]')
        .find('[data-test="assistant-handoff-suggestion"]')
        .exists(),
    ).toBe(true);
    const readonly = mount(AssistantTranscript, {
      props: { readonly: true, messages: session.messages },
    });
    expect(readonly.find('[data-test="assistant-handoff-suggestion"]').exists()).toBe(false);
  });

  it("puts the last answer's follow-ups after the answer and any pending card, outside the answer", async () => {
    const answer = reply("Here is the plan.", [
      { type: "follow_ups", followUps: ["Show db errors"] } as never,
    ]);
    const session = liveSession([prompt("one", "t1"), answer]);
    Object.assign(session, { pendingApproval: { id: "a1" } });
    const host = {
      session: () => session,
      setFollow: vi.fn(),
      setScroll: vi.fn(),
      selectVersion: vi.fn(),
      outcomeAction: vi.fn(),
      isAdmin: () => true,
      persistence: () => true,
      online: () => true,
      focusComposer: vi.fn(),
      canRetry: () => true,
    } as AssistantTranscriptHost;
    const wrapper = mount(AssistantTranscript, {
      props: { sid: "s1" },
      slots: { cards: '<div data-test="card-stub" />' },
      global: {
        provide: {
          [assistantSessionSourceKey as symbol]: () => computed(() => session.messages),
          [assistantTranscriptHostKey as symbol]: host,
        },
      },
      attachTo: document.body,
    });
    await flushPromises();
    await new Promise((r) => setTimeout(r, 50));
    const logEl = log(wrapper).element;
    const card = logEl.querySelector('[data-test="card-stub"]');
    const followUps = logEl.querySelector('[data-test="assistant-follow-ups"]');
    expect(followUps).not.toBeNull();
    expect(
      card!.compareDocumentPosition(followUps!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      wrapper.find('[data-test="assistant-answer-t1"] [data-test="assistant-follow-ups"]').exists(),
    ).toBe(false);
    expect(wrapper.findAll('[data-test="assistant-follow-up"]').map((b) => b.text())).toEqual([
      "Show db errors",
    ]);
  });
});

describe("AssistantTranscript starter pack rows", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const DIGEST = "Starter packs for your data: Kubernetes\n\nPack: Kubernetes (id: kubernetes)";
  const packPrompt = (turnId: string): ChatMessage => ({
    ...prompt("Which packs fit?", turnId),
    chips: [
      {
        id: "starter-pack-digest",
        kind: "pasted_text",
        label: raw("Starter packs for your data"),
        data: DIGEST,
        sizeBytes: DIGEST.length,
        provenance: "attach",
        sent: "serialized",
      },
    ],
  });

  it("shows the pack rows under an answer to a message that sent the digest, and only there", async () => {
    const session = liveSession([
      packPrompt("t1"),
      reply("Kubernetes fits."),
      prompt("Thanks", "t2"),
      reply("You're welcome."),
    ]);
    const { wrapper } = mountLive(session);
    await flushPromises();
    const rows = wrapper.findAll('[data-test="pack-rows-stub"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toBe("Which packs fit?");
    expect(rows[0].attributes("data-org")).toBe("acme");
    expect(rows[0].element.closest('[data-test="assistant-answer-t1"]')).not.toBeNull();
  });

  it("waits for the answer to finish before showing them", async () => {
    const session = liveSession([packPrompt("t2"), reply("Kubernetes")], {
      state: "streaming",
    } as unknown as TurnState);
    const { wrapper } = mountLive(session);
    await flushPromises();
    expect(wrapper.find('[data-test="pack-rows-stub"]').exists()).toBe(false);
  });

  it("shows none under a failed or stopped turn", async () => {
    const failed = liveSession([packPrompt("t1"), reply("")], {
      state: "failed",
      error: { code: "http_400" },
    } as unknown as TurnState);
    const { wrapper } = mountLive(failed);
    await flushPromises();
    expect(wrapper.find('[data-test="pack-rows-stub"]').exists()).toBe(false);

    const stopped = liveSession([
      packPrompt("t1"),
      reply("Kuber", [{ type: "turn_outcome", outcome: { kind: "stopped", steps: 1 } }]),
      prompt("Thanks", "t2"),
      reply("You're welcome."),
    ]);
    const second = mountLive(stopped).wrapper;
    await flushPromises();
    expect(second.find('[data-test="pack-rows-stub"]').exists()).toBe(false);
  });
});
