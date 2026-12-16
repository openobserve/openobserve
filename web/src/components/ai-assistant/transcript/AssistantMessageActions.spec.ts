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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { computed } from "vue";

import type { ChatMessage } from "@/ts/interfaces/chat";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import { queryClient } from "@/composables/query/queryClient";
import { copyConfirm, dismissCopyConfirm } from "@/lib/feedback/Toast/copyConfirm";
import { chatSharesQuery } from "@/services/ai_chat_share.queries";
import assistant from "@/services/assistant";
import { raw } from "@/types/i18n";

import { fakeAssistant } from "../__tests__/fakeAssistant";
import AssistantMessageActions, { COPIED_MS } from "./AssistantMessageActions.vue";
import { setMarkdownParserForTests, syncMarkdownParserForTests } from "./markdown";

const { fake, copy, track, branch, toast } = vi.hoisted(() => ({
  fake: { current: null as any },
  copy: vi.fn(),
  track: vi.fn(),
  branch: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("./useBranchChat", async () => {
  const { ref } = await import("vue");
  return { useBranchChat: () => ({ pending: ref(false), branch }) };
});

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantStore: () => fake.current.store,
  useAssistantCapability: () => fake.current.handle,
}));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: (...args: unknown[]) => copy(...args) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: (...args: unknown[]) => toast(...args) }));
vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: (...args: unknown[]) => track(...args),
}));

const prompt: ChatMessage = { role: "user", content: raw("why 5xx?"), sentAt: 0, turnId: "t1" };
const answer: ChatMessage = {
  role: "assistant",
  content: raw(""),
  contentBlocks: [
    {
      type: "tool_call",
      tool: "SearchSQL",
      message: raw("Querying default"),
      context: { stream_name: "default" },
      stepState: "done",
    },
    { type: "text", text: "## Checkout 5xx spike\n\nThe **cart** failed." },
  ],
};

function mountActions(props: Record<string, unknown>) {
  return mount(AssistantMessageActions, {
    props: { sid: fake.current.sid, isLast: true, ...props },
    attachTo: document.body,
  });
}

describe("AssistantMessageActions", () => {
  beforeEach(() => {
    setMarkdownParserForTests(syncMarkdownParserForTests);
    fake.current = fakeAssistant();
    fake.current.sid = fake.current.store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    copy.mockReset().mockResolvedValue(true);
    track.mockReset();
    // A copy bubble still open from the last test would toast once its anchor leaves the page.
    dismissCopyConfirm();
    document.body.innerHTML = "";
  });

  it("copies the answer as plain text and shows Copied for a moment (EB-09 AC 1, AC 5)", async () => {
    vi.useFakeTimers();
    const wrapper = mountActions({ message: answer });
    const button = wrapper.get('[data-test="assistant-msg-copy-answer"]');
    expect(button.text()).toBe("");
    expect(button.attributes("aria-label")).toBe("Copy answer");
    await button.trigger("click");
    await flushPromises();
    expect(copy.mock.calls[0][0]).toBe("Checkout 5xx spike\n\nThe cart failed.");
    expect(track).toHaveBeenCalledWith("ai_thread_action", { action: "copy_answer" });
    expect(button.attributes("aria-label")).toBe("Copied");
    vi.advanceTimersByTime(COPIED_MS);
    await flushPromises();
    expect(button.attributes("aria-label")).toBe("Copy answer");
    vi.useRealTimers();
  });

  it("adds an icon-only Re-run on the latest answer that resends the prompt (H5)", async () => {
    const regenerate = vi
      .spyOn(fake.current.store, "regenerate")
      .mockResolvedValue({ state: "done", saved: "server" });
    const wrapper = mountActions({ message: answer, prompt });
    const ids = [
      ...wrapper.get('[data-test="assistant-msg-actions"]').element.querySelectorAll("[data-test]"),
    ].map((el) => el.getAttribute("data-test"));
    expect(ids).toEqual(["assistant-msg-copy-answer", "assistant-msg-regenerate"]);
    const rerun = wrapper.get('[data-test="assistant-msg-regenerate"]');
    expect(rerun.text()).toBe("");
    expect(rerun.attributes("aria-label")).toBe("Re-run");
    await rerun.trigger("click");
    expect(regenerate).toHaveBeenCalledWith(fake.current.sid);
    expect(track).toHaveBeenCalledWith("ai_thread_action", { action: "regenerate" });
    for (const props of [{ isLast: false }, { canRegenerate: false }, { prompt: null }])
      expect(
        mountActions({ message: answer, prompt, ...props })
          .find('[data-test="assistant-msg-regenerate"]')
          .exists(),
      ).toBe(false);
  });

  it("re-runs a stale answer once, over its range ending now, never as a regenerate", async () => {
    const dispatch = vi.spyOn(fake.current.store, "dispatch").mockResolvedValue({} as never);
    const regenerate = vi.spyOn(fake.current.store, "regenerate");
    const fresh = { turnId: "t1", range: raw("08:00–08:15") };
    const wrapper = mountActions({ message: answer, prompt, fresh, canRegenerate: false });
    expect(wrapper.find('[data-test="assistant-msg-regenerate"]').exists()).toBe(false);
    const rerun = wrapper.get('[data-test="assistant-rerun"]');
    expect(rerun.attributes("aria-label")).toBe("Re-run for 08:00–08:15");
    await rerun.trigger("click");
    expect(dispatch).toHaveBeenCalledWith(fake.current.sid, { kind: "rerun_now", turnId: "t1" });
    expect(regenerate).not.toHaveBeenCalled();
    expect(
      mountActions({ message: answer, prompt, fresh, isLast: false })
        .find('[data-test="assistant-rerun"]')
        .exists(),
    ).toBe(false);
  });

  it("disables Re-run with the credits or sign-out reason, Copy still works (EB-09 AC 8)", () => {
    const base = fake.current.capability.value;
    fake.current.capability.value = { ...base, creditMode: "exhausted" };
    const bar = mountActions({ message: answer, prompt });
    expect(bar.get('[data-test="assistant-msg-regenerate"]').attributes("aria-disabled")).toBe(
      "true",
    );
    expect(bar.text()).toContain("AI credits are used up for this organization");
    expect(
      bar.get('[data-test="assistant-msg-copy-answer"]').attributes("aria-disabled"),
    ).toBeUndefined();
    fake.current.capability.value = base;
    setRuntimeHandle({
      lifecycle: { signedOutElsewhere: computed(() => true), turnLock: () => "signed_out" },
    } as never);
    expect(mountActions({ message: answer, prompt }).text()).toContain(
      "You signed out in another tab.",
    );
    setRuntimeHandle(null);
  });

  it("keeps an older answer's row in place and in the Tab order, shown on hover or focus, always on touch (`30` §8)", () => {
    const row = (props: Record<string, unknown>) =>
      mountActions({ message: answer, ...props }).get('[data-test="assistant-msg-actions"]');
    expect(row({}).classes()).toContain("flex");
    expect(row({}).classes()).not.toContain("opacity-0");
    const older = row({ isLast: false });
    expect(older.classes()).toEqual(
      expect.arrayContaining([
        "opacity-0",
        "group-hover/message:opacity-100",
        "group-focus-within/message:opacity-100",
        "pointer-coarse:opacity-100",
      ]),
    );
    expect(older.classes()).not.toContain("sr-only");
    expect(older.get('[data-test="assistant-msg-copy-answer"]').attributes("tabindex")).not.toBe(
      "-1",
    );
  });

  describe("the full answer row", () => {
    beforeEach(() => {
      branch.mockReset().mockResolvedValue(null);
    });
    afterEach(() => vi.unstubAllGlobals());

    it("offers a role that cannot chat no Re-run or Branch, only what reads", () => {
      fake.current.capability.value = { ...fake.current.capability.value, gate: "no_permission" };
      const wrapper = mount(AssistantMessageActions, {
        props: { sid: fake.current.sid, isLast: true, message: answer, prompt, turnId: "t1" },
      });
      expect(wrapper.find('[data-test="assistant-msg-regenerate"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="assistant-msg-branch"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="assistant-msg-copy-answer"]').exists()).toBe(true);
    });

    it("orders Copy, Regenerate, the stepper, Branch, Share link", () => {
      const wrapper = mount(AssistantMessageActions, {
        props: { sid: fake.current.sid, isLast: true, message: answer, prompt, turnId: "t1" },
        slots: { versions: '<span data-test="stepper" />' },
      });
      const ids = [
        ...wrapper
          .get('[data-test="assistant-msg-actions"]')
          .element.querySelectorAll("[data-test]"),
      ].map((el) => el.getAttribute("data-test"));
      expect(ids).toEqual([
        "assistant-msg-copy-answer",
        "assistant-msg-regenerate",
        "stepper",
        "assistant-msg-branch",
        "assistant-msg-share-link",
      ]);
    });

    // The link's audience shows in the copy bubble beside the button, so it never covers the composer.
    const linkSaid = () => String(copyConfirm.message);

    it("copies the answer's private link and says only its owner can open it", async () => {
      toast.mockClear();
      const wrapper = mountActions({ message: answer, turnId: "t1" });
      const button = wrapper.get('[data-test="assistant-msg-share-link"]');
      expect(button.attributes("aria-label")).toBe("Copy link to this answer");
      await button.trigger("click");
      await flushPromises();
      expect(String(copy.mock.calls[0][0])).toContain("#answer-t1");
      expect(String(copy.mock.calls[0][0])).toContain("thread=");
      expect(track).toHaveBeenCalledWith("ai_answer_link", { result: "copied" });
      expect(linkSaid()).toBe("Link copied · only you can open it");
      expect(copyConfirm.anchor).toBe(button.element);
    });

    it("copies the chat's share link when the chat has an active one, else the private thread link (WT-03)", async () => {
      const share = {
        id: "s1",
        url_path: "/web/ai/shared/tok1",
        mode: "live",
        visibility: "org",
        snapshot_seq: null,
        expires_at: null,
        created_at: 1,
        updated_at: 1,
        access_count: 0,
        last_accessed_at: null,
        session_id: fake.current.sid,
        title: "t",
        redact_tools: true,
      };
      const key = chatSharesQuery("", fake.current.sid).queryKey;
      queryClient.setQueryData(key, [share]);
      onTestFinished(() => queryClient.removeQueries({ queryKey: key }));
      const wrapper = mountActions({ message: answer, turnId: "t1" });
      await wrapper.get('[data-test="assistant-msg-share-link"]').trigger("click");
      await flushPromises();
      expect(String(copy.mock.calls[0][0])).toMatch(/\/ai\/shared\/tok1#answer-t1$/);
      expect(linkSaid()).toMatch(
        /^Link copied · people in .* with shared-chat access can open it$/,
      );
      queryClient.setQueryData(key, [{ ...share, visibility: "public" }]);
      await wrapper.get('[data-test="assistant-msg-share-link"]').trigger("click");
      await flushPromises();
      expect(linkSaid()).toBe("Link copied · anyone with the link can open it");
    });

    it("branches at the shown answer's own server id, else at the turn and the version shown", async () => {
      const message: ChatMessage = {
        ...answer,
        contentBlocks: [
          ...answer.contentBlocks!,
          { type: "footer", footer: { serverTurnId: "srv-1" } },
        ],
      };
      const version = { current: 1, count: 2 };
      const own = mountActions({ message, turnId: "t1", version });
      await own.get('[data-test="assistant-msg-branch"]').trigger("click");
      expect(branch).toHaveBeenLastCalledWith({ sid: fake.current.sid, turnId: "srv-1" });
      const stored = mountActions({ message: answer, turnId: "t1", version });
      await stored.get('[data-test="assistant-msg-branch"]').trigger("click");
      expect(branch).toHaveBeenLastCalledWith({ sid: fake.current.sid, turnId: "t1", version: 1 });
    });
  });

  describe("thumbs up and down", () => {
    // The dropdown's own spec covers opening; here its trigger and reasons render in place.
    const stubs = {
      ODropdown: { template: '<div data-test="menu"><slot name="trigger" /><slot /></div>' },
      ODropdownGroup: {
        props: ["label"],
        template: '<div data-test="reasons" :aria-label="label"><slot /></div>',
      },
      ODropdownItem: {
        emits: ["select"],
        template: '<div role="menuitem" @click="$emit(\'select\')"><slot /></div>',
      },
    };
    let sent: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      sent = vi.spyOn(assistant, "answerFeedback").mockResolvedValue({ stored: true });
      toast.mockReset();
    });
    afterEach(() => sent.mockRestore());
    const feedbackTracked = () =>
      track.mock.calls.filter(([name]) => name === "ai_answer_feedback");
    const mountRated = (props: Record<string, unknown> = {}) =>
      mount(AssistantMessageActions, {
        props: {
          sid: fake.current.sid,
          isLast: true,
          message: answer,
          turnId: "t1",
          rateable: true,
          ...props,
        },
        attachTo: document.body,
        global: { stubs },
      });

    it("follows Share link on a completed answer only", () => {
      const ids = (wrapper: ReturnType<typeof mountRated>) =>
        [
          ...wrapper
            .get('[data-test="assistant-msg-actions"]')
            .element.querySelectorAll("[data-test]"),
        ]
          .map((el) => el.getAttribute("data-test"))
          .filter((id) => id !== "menu" && id !== "reasons");
      expect(ids(mountRated()).slice(-7)).toEqual([
        "assistant-msg-share-link",
        "assistant-msg-helpful",
        "assistant-msg-not-helpful",
        "assistant-msg-not-helpful-wrong_data",
        "assistant-msg-not-helpful-wrong_query",
        "assistant-msg-not-helpful-too_slow",
        "assistant-msg-not-helpful-other",
      ]);
      expect(ids(mountRated({ rateable: false })).at(-1)).toBe("assistant-msg-share-link");
    });

    it("sends a thumbs up once to the feedback API with its chat and turn, then tracks it", async () => {
      // The page keeps votes by chat and turn, so each case rates its own turn.
      const wrapper = mountRated({
        turnId: "t-up",
        message: {
          ...answer,
          contentBlocks: [
            ...answer.contentBlocks!,
            { type: "footer", footer: { traceId: "tr-1", serverTurnId: "srv-1" } },
          ],
        },
      });
      const up = wrapper.get('[data-test="assistant-msg-helpful"]');
      expect(up.attributes("aria-label")).toBe("Helpful");
      expect(up.attributes("aria-pressed")).toBe("false");
      await up.trigger("click");
      expect(up.attributes("aria-pressed")).toBe("true");
      await flushPromises();
      expect(sent).toHaveBeenCalledWith(expect.any(String), {
        rating: "up",
        feedback_type: "thumbs_up",
        turn_id: "srv-1",
        session_id: fake.current.sid,
        trace_id: "tr-1",
      });
      expect(track).toHaveBeenCalledWith(
        "ai_answer_feedback",
        { vote: "up" },
        { sid: fake.current.sid, turnId: "t-up", traceId: "tr-1" },
      );
      await up.trigger("click");
      await flushPromises();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(feedbackTracked()).toHaveLength(1);
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("takes a vote back and says so when the server did not take it", async () => {
      sent.mockRejectedValue(Object.assign(new Error("down"), { response: { status: 502 } }));
      const wrapper = mountRated({ turnId: "t-fail" });
      const up = wrapper.get('[data-test="assistant-msg-helpful"]');
      await up.trigger("click");
      await flushPromises();
      expect(up.attributes("aria-pressed")).toBe("false");
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: "Couldn't save your feedback. Try again.",
      });
      expect(feedbackTracked()).toHaveLength(0);
    });

    it("takes a vote back when the server could not store it with the chat", async () => {
      sent.mockResolvedValue({ stored: false, stored_reason: "unavailable" });
      const wrapper = mountRated({ turnId: "t-unstored" });
      const up = wrapper.get('[data-test="assistant-msg-helpful"]');
      await up.trigger("click");
      await flushPromises();
      expect(up.attributes("aria-pressed")).toBe("false");
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: "Couldn't save your feedback. Try again.",
      });
      expect(feedbackTracked()).toHaveLength(0);
    });

    it("keeps a vote the AI service took when the chat has no stored turn to keep it with", async () => {
      for (const reason of ["history_disabled", "unknown_turn"] as const) {
        sent.mockResolvedValue({ stored: false, stored_reason: reason });
        const up = mountRated({ turnId: `t-${reason}` }).get('[data-test="assistant-msg-helpful"]');
        await up.trigger("click");
        await flushPromises();
        expect(up.attributes("aria-pressed")).toBe("true");
      }
      expect(toast).not.toHaveBeenCalled();
      expect(feedbackTracked()).toHaveLength(2);
    });

    it("saves one vote at a time and falls back to the last one the server took", async () => {
      const pending: Array<(ok: boolean) => void> = [];
      sent.mockImplementation(
        () =>
          new Promise((resolve, reject) =>
            pending.push((ok) => (ok ? resolve({ stored: true }) : reject(new Error("down")))),
          ),
      );
      const wrapper = mountRated({ turnId: "t-overlap" });
      const up = wrapper.get('[data-test="assistant-msg-helpful"]');
      const down = wrapper.get('[data-test="assistant-msg-not-helpful"]');
      await up.trigger("click");
      await wrapper.get('[data-test="assistant-msg-not-helpful-too_slow"]').trigger("click");
      await wrapper.get('[data-test="assistant-msg-not-helpful-other"]').trigger("click");
      await flushPromises();
      expect(sent).toHaveBeenCalledTimes(1);
      pending[0](true);
      await flushPromises();
      expect(sent).toHaveBeenCalledTimes(2);
      pending[1](false);
      await flushPromises();
      expect(toast).not.toHaveBeenCalled();
      expect(down.attributes("aria-label")).toBe("Not helpful: Other");
      expect(sent).toHaveBeenCalledTimes(3);
      pending[2](false);
      await flushPromises();
      expect(up.attributes("aria-pressed")).toBe("true");
      expect(down.attributes("aria-label")).toBe("Not helpful");
      expect(toast).toHaveBeenCalledTimes(1);
    });

    it("shows the vote a reopened chat carries, with the reason picked", () => {
      const stored = (turnId: string, feedback: ChatMessage["feedback"]) =>
        mountRated({ turnId, message: { ...answer, feedback } });
      const down = stored("t-down", { rating: "down", comment: "too_slow" });
      expect(down.get('[data-test="assistant-msg-not-helpful"]').attributes("aria-label")).toBe(
        "Not helpful: Too slow",
      );
      expect(down.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "false",
      );
      const up = stored("t-stored-up", { rating: "up" });
      expect(up.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe("true");
      const unexplained = stored("t-plain", { rating: "down" });
      expect(
        unexplained.get('[data-test="assistant-msg-not-helpful"]').attributes("aria-label"),
      ).toBe("Not helpful");
    });

    it("asks what went wrong on thumbs down and records the reason picked", async () => {
      const wrapper = mountRated();
      const down = wrapper.get('[data-test="assistant-msg-not-helpful"]');
      expect(down.attributes("aria-label")).toBe("Not helpful");
      expect(wrapper.get('[data-test="reasons"]').attributes("aria-label")).toBe(
        "What went wrong?",
      );
      expect(wrapper.findAll('[role="menuitem"]').map((item) => item.text())).toEqual([
        "Wrong data",
        "Wrong query",
        "Too slow",
        "Other",
      ]);
      await wrapper.get('[data-test="assistant-msg-helpful"]').trigger("click");
      await wrapper.get('[data-test="assistant-msg-not-helpful-wrong_query"]').trigger("click");
      await flushPromises();
      expect(sent).toHaveBeenLastCalledWith(expect.any(String), {
        rating: "down",
        feedback_type: "thumbs_down",
        comment: "wrong_query",
        turn_id: "t1",
        session_id: fake.current.sid,
      });
      expect(track).toHaveBeenLastCalledWith(
        "ai_answer_feedback",
        { vote: "down", reason: "wrong_query" },
        { sid: fake.current.sid, turnId: "t1", traceId: undefined },
      );
      expect(down.attributes("aria-label")).toBe("Not helpful: Wrong query");
      expect(wrapper.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "false",
      );
    });

    it("shows the stored vote a reload brings over one cast here before", async () => {
      const wrapper = mountRated({ turnId: "t-reload" });
      await wrapper.get('[data-test="assistant-msg-helpful"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "true",
      );
      await wrapper.setProps({
        message: { ...answer, feedback: { rating: "down", comment: "too_slow" } },
      });
      expect(wrapper.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "false",
      );
      expect(wrapper.get('[data-test="assistant-msg-not-helpful"]').attributes("aria-label")).toBe(
        "Not helpful: Too slow",
      );
    });

    it("never shows a vote cast here to another user or org", async () => {
      const first = mountRated({ turnId: "t-account" });
      await first.get('[data-test="assistant-msg-helpful"]').trigger("click");
      await flushPromises();
      first.unmount();
      const before = fake.current.store.state.userOrgKey;
      fake.current.store.state.userOrgKey = "someone-else:other-org";
      const again = mountRated({ turnId: "t-account" });
      expect(again.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "false",
      );
      fake.current.store.state.userOrgKey = before;
    });

    it("keeps a vote when the row mounts again, and rates each answer version on its own", async () => {
      const first = mountRated({ version: { current: 1, count: 2 } });
      await first.get('[data-test="assistant-msg-helpful"]').trigger("click");
      first.unmount();
      const again = mountRated({ version: { current: 1, count: 2 } });
      expect(again.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "true",
      );
      const other = mountRated({ version: { current: 2, count: 2 } });
      expect(other.get('[data-test="assistant-msg-helpful"]').attributes("aria-pressed")).toBe(
        "false",
      );
    });
  });

  it("gives a sent message Copy and Edit; Edit puts its words in the composer and sets the draft aside", async () => {
    const store = fake.current.store;
    const session = store.state.sessions[fake.current.sid];
    const second: ChatMessage = { role: "user", content: raw("and 4xx?"), sentAt: 1, turnId: "t2" };
    session.messages.push(prompt, answer, second, answer);
    store.setDraft(fake.current.sid, { text: "half a thought" });
    const wrapper = mountActions({ message: second, variant: "prompt" });
    const row = wrapper.get('[data-test="assistant-msg-actions"]');
    expect(row.findAll("[data-test]").map((el) => el.attributes("data-test"))).toEqual([
      "assistant-msg-copy-prompt",
      "assistant-msg-edit",
    ]);
    await row.get('[data-test="assistant-msg-copy-prompt"]').trigger("click");
    await flushPromises();
    expect(copy.mock.calls[0][0]).toBe("and 4xx?");
    await row.get('[data-test="assistant-msg-edit"]').trigger("click");
    expect(session.composer.text).toBe("and 4xx?");
    expect(session.composer.editing).toMatchObject({ from: 2, draft: { text: "half a thought" } });
  });
});
