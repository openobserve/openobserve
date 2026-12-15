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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { approvalOf } from "@/composables/assistant/reducer";
import { shownTurns } from "@/composables/assistant/historyRecords";
import { projectRecord, type StoredTurn } from "@/composables/assistant/record";
import { parseChatDetail } from "@/services/assistant";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";
import { b64DecodeUnicode } from "@/utils/formatters";

import { assistantApprovalsHostKey } from "../approvals/approvals.types";
import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantMessage, {
  registerBlockRenderer,
  resetBlockRenderersForTests,
} from "./AssistantMessage.vue";
import {
  markdownParseCount,
  resetMarkdownForTests,
  setMarkdownParserForTests,
  syncMarkdownParserForTests,
  type ParserEvents,
} from "./markdown";
import { parseBlock, type ParseRequest } from "./markdownCore";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;
const HISTORY = join(__dirname, "../../../composables/assistant/__fixtures__/history.json");

const { track } = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: (...args: unknown[]) => track(...args),
}));

const user = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  role: "user",
  content: raw("**not bold** <img src=x onerror=alert(1)>"),
  sentAt: Date.UTC(2026, 9, 18, 8, 30),
  ...over,
});

const answer = (
  blocks: ChatMessage["contentBlocks"],
  over: Partial<ChatMessage> = {},
): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: blocks,
  ...over,
});

// The app's entity routes as the real router nests them, under the `/web` base.
function entityRouter() {
  const blank = { render: () => null };
  return createRouter({
    history: createMemoryHistory("/web"),
    routes: [
      {
        path: "/",
        component: blank,
        children: [
          { path: "logs", name: "logs", component: blank },
          { path: "traces", name: "traces", component: blank },
          { path: "alerts/detail/:alert_id", name: "alertDetail", component: blank },
          { path: "/dashboards/view", name: "viewDashboard", component: blank },
          { path: "settings", name: "settings", component: blank },
        ],
      },
    ],
  });
}

const mountMessage = (message: ChatMessage, props: Record<string, unknown> = {}) =>
  mount(AssistantMessage, { props: { message, turnId: "t1", ...props }, attachTo: document.body });

describe("AssistantMessage", () => {
  beforeEach(() => {
    setMarkdownParserForTests(syncMarkdownParserForTests);
    resetMarkdownForTests();
    resetBlockRenderersForTests();
    track.mockReset();
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows a legacy answer that has only message content and no blocks", async () => {
    const wrapper = mountMessage({
      role: "assistant",
      content: raw("The gateway ran out of connections."),
    });
    await flushPromises();
    expect(wrapper.text()).toContain("The gateway ran out of connections.");
    const typed = mountMessage(
      answer([{ type: "text", text: "Typed answer." }], { content: raw("Typed answer.") }),
    );
    await flushPromises();
    expect(typed.text().split("Typed answer.")).toHaveLength(2);
  });

  it("F1: shows a message the user added mid-answer in place, with whether the agent read it", async () => {
    const wrapper = mountMessage(
      answer([
        { type: "text", text: "Looking at checkout." },
        { type: "steer", steer: { id: "stg_a", text: "also check the deploy", state: "read" } },
        { type: "steer", steer: { id: "stg_b", text: "keep it to 6 h", state: "sent" } },
        { type: "steer", steer: { id: "stg_c", text: "and 14:00", state: "pending" } },
      ]),
      { live: true },
    );
    await flushPromises();
    const steers = wrapper.findAll('[data-test="assistant-steer"]');
    expect(steers.map((steer) => steer.attributes("data-state"))).toEqual([
      "read",
      "sent",
      "pending",
    ]);
    expect(steers[2]!.get('[data-test="assistant-steer-tag"]').text()).toBe(
      "Not read yet · the agent sees it with your next message",
    );
    expect(steers[0]!.get('[data-test="assistant-steer-text"]').text()).toBe(
      "also check the deploy",
    );
    expect(steers[0]!.get('[data-test="assistant-steer-tag"]').text()).toBe("Read by the agent");
    expect(steers[1]!.get('[data-test="assistant-steer-tag"]').text()).toBe(
      "Sent · the agent reads it at its next step",
    );
  });

  it("heads an answer with its agent only when that is not the default one", () => {
    const message = { role: "assistant", content: raw("hi") } as const;
    const handed = mount(AssistantMessage, {
      props: { message, turnId: "t1", agent: "sre", live: true },
    });
    expect(handed.get('[data-test="assistant-agent-identity"]').attributes("data-agent")).toBe(
      "sre",
    );
    const plain = mount(AssistantMessage, { props: { message, turnId: "t1", live: true } });
    expect(plain.find('[data-test="assistant-agent-identity"]').exists()).toBe(false);
  });

  it("says to whom only on the prompt that handed over", () => {
    const prompt = { role: "user", content: raw("q") } as const;
    const handed = mount(AssistantMessage, {
      props: { message: { ...prompt, agentId: "sre", handoffFrom: "o2-ai" }, turnId: "t1" },
    });
    expect(handed.get('[data-test="assistant-message-meta"]').text()).toBe(
      `To ${brandNames.autoInvestigate}`,
    );
    const later = mount(AssistantMessage, {
      props: { message: { ...prompt, agentId: "sre" }, turnId: "t1" },
    });
    expect(later.find('[data-test="assistant-message-meta"]').exists()).toBe(false);
  });

  it("gives a long run break points with <wbr>, keeping the text exactly as sent", () => {
    setMarkdownParserForTests(null);
    const text = "token " + "a".repeat(200) + " end";
    const wrapper = mountMessage({
      role: "assistant",
      content: raw(""),
      contentBlocks: [{ type: "text", text }],
    });
    const plain = wrapper.get('[data-test="assistant-block-plain"]');
    expect(plain.element.textContent).toBe(text);
    expect(plain.findAll("wbr")).toHaveLength(3);
  });

  it("shows a block as one text node, never parsing it here, when no worker can parse it (X5, X9)", () => {
    setMarkdownParserForTests(null);
    const text = "Some **bold** <b>x</b>";
    const wrapper = mountMessage({
      role: "assistant",
      content: raw(""),
      contentBlocks: [{ type: "text", text }],
    });
    const plain = wrapper.get('[data-test="assistant-block-plain"]');
    expect(plain.element.childNodes).toHaveLength(1);
    expect(plain.element.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(plain.text()).toBe(text);
    expect(wrapper.find("strong").exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-block-text"]').attributes("aria-hidden")).toBe(
      undefined,
    );
  });

  it("#17506-24: keeps a block's raw Markdown from screen readers until the worker renders it", async () => {
    let held: { requests: ParseRequest[]; events: ParserEvents } | null = null;
    setMarkdownParserForTests({
      run: (requests, events) => void (held = { requests, events }),
      reset: () => undefined,
    });
    // Its own turn id: a message an earlier spec left mounted re-renders its `t1` blocks on reset.
    const wrapper = mountMessage(answer([{ type: "text", text: "| a |\n| --- |\n| 1 |" }]), {
      turnId: "t24",
    });
    await flushPromises();
    const block = () => wrapper.get('[data-test="assistant-block-text"]');
    expect(block().attributes("aria-busy")).toBe("true");
    expect(block().attributes("aria-hidden")).toBe("true");
    expect(wrapper.get('[data-test="assistant-block-pending"]').text()).toBe("Loading answer");
    const { requests, events } = held!;
    events.start(0);
    events.done(0, parseBlock(requests[0]));
    await flushPromises();
    expect(block().attributes("aria-busy")).toBeUndefined();
    expect(block().attributes("aria-hidden")).toBeUndefined();
    expect(wrapper.find('[data-test="assistant-block-pending"]').exists()).toBe(false);
    expect(wrapper.find("table").exists()).toBe(true);
  });

  it("shows no time range under the question, only a right-aligned tinted bubble", () => {
    const last = mountMessage(user());
    expect(last.find('[data-test="assistant-message-range"]').exists()).toBe(false);
    expect(last.find('[data-test="assistant-message-meta"]').exists()).toBe(false);
    expect(last.classes()).toContain("items-end");
    const bubble = last.get('[data-test="assistant-message-text"]');
    expect(bubble.classes()).toEqual(
      expect.arrayContaining([
        "bg-assistant-user-bg",
        "rounded-surface",
        "max-w-[80%]",
        "text-text-body",
      ]),
    );
    expect(bubble.classes()).not.toContain("rounded-ee-default");
  });

  it("keeps a sent message's action row at a fixed height and shows no time under the bubble", () => {
    const wrapper = mount(AssistantMessage, {
      props: { message: user({ sentAt: 1_772_417_580_000 }), turnId: "t1" },
      slots: { actions: '<div data-test="prompt-actions" />' },
    });
    const line = wrapper.get('[data-test="assistant-message-user-line"]');
    expect(line.classes()).toContain("min-h-6");
    expect(line.find('[data-test="prompt-actions"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-message-user-time"]').exists()).toBe(false);
    const bare = mount(AssistantMessage, { props: { message: user({ sentAt: 1 }), turnId: "t2" } });
    expect(bare.find('[data-test="assistant-message-user-line"]').exists()).toBe(false);
  });

  it("names the agent above an answer only when another agent answered, never the main assistant", () => {
    const answer: ChatMessage = { role: "assistant", content: raw("Hi"), contentBlocks: [] };
    const main = mount(AssistantMessage, { props: { message: answer, turnId: "a" } });
    expect(main.find('[data-test="assistant-message-head"]').exists()).toBe(false);
    const other = mount(AssistantMessage, {
      props: { message: answer, turnId: "b", agent: "sre" },
    });
    expect(other.get('[data-test="assistant-agent-identity"]').attributes("data-agent")).toBe(
      "sre",
    );
  });

  it("places the author line and then the sent-context line below the bubble", () => {
    const wrapper = mount(AssistantMessage, {
      props: {
        message: user({
          author: "ada@example.com",
          chips: [
            {
              id: "c1",
              kind: "log_row",
              label: raw("Log row · cart"),
              sizeBytes: 3,
              provenance: "door",
              sent: "serialized",
            },
          ],
        }),
        turnId: "t1",
      },
    });
    const order = ["text", "meta", "chips"].map(
      (id) => wrapper.get(`[data-test="assistant-message-${id}"]`).element,
    );
    expect(
      order[0].compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      order[1].compareDocumentPosition(order[2]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(order[0].contains(order[1])).toBe(false);
    expect(wrapper.get('[data-test="assistant-message-meta"]').text()).toBe("ada@example.com");
    expect(wrapper.get('[data-test="assistant-message-meta"]').classes()).toContain("text-end");
    expect(wrapper.get('[data-test="assistant-message-chips"]').classes()).toContain("justify-end");
  });

  it("shows the user's text as plain text, never Markdown, and the answer's end time on its line", () => {
    const wrapper = mountMessage(user());
    const body = wrapper.get('[data-test="assistant-message-text"]');
    expect(body.text()).toBe("**not bold** <img src=x onerror=alert(1)>");
    expect(body.element.querySelector("strong, img")).toBeNull();
    expect(body.classes()).toContain("whitespace-pre-wrap");
    expect(wrapper.find('[data-test="assistant-message-meta"]').exists()).toBe(false);
    expect(wrapper.attributes("data-test")).toBe("assistant-message-user");
    const sentAt = Date.UTC(2026, 0, 2, 3, 4);
    const blocks: NonNullable<ChatMessage["contentBlocks"]> = [
      { type: "text", text: "a" },
      { type: "footer", footer: { durationMs: 90_000 } },
    ];
    const reply = mountMessage(answer(blocks), { turn: { prompt: user({ sentAt }) } as never });
    const time = reply.get('[data-test="assistant-answer-time"]');
    expect(time.attributes("datetime")).toBe(new Date(sentAt + 90_000).toISOString());
    expect(time.text()).toMatch(/\d{2}:\d{2}/);
    const streaming = mountMessage(answer(blocks), {
      live: true,
      turn: { prompt: user({ sentAt }) } as never,
    });
    expect(streaming.find('[data-test="assistant-answer-time"]').exists()).toBe(false);
  });

  it("names the author of a Slack-era record and lists sent chips read-only (CT-02 AC 10)", () => {
    const wrapper = mountMessage(
      user({
        author: "ada@example.com",
        chips: [
          {
            id: "c1",
            kind: "log_row",
            label: raw("Log row · cart"),
            sizeBytes: 3,
            provenance: "door",
            sent: "serialized",
          },
        ],
      }),
    );
    expect(wrapper.get('[data-test="assistant-message-meta"]').text()).toBe("ada@example.com");
    expect(wrapper.get('[data-test="assistant-message-chips"]').text()).toBe("Log row · cart");
    expect(wrapper.find('[data-test="assistant-context-chip-remove"]').exists()).toBe(false);
  });

  describe("mention tokens", () => {
    const mention = (id: string, label: string, tokenAt?: number) => ({
      id,
      kind: "panel" as const,
      label: raw(label),
      sizeBytes: label.length,
      provenance: "mention" as const,
      sent: "whitelist" as const,
      ...(tokenAt !== undefined && { tokenAt }),
    });
    const door = {
      id: "c1",
      kind: "log_row" as const,
      label: raw("Log row · cart"),
      sizeBytes: 3,
      provenance: "door" as const,
      sent: "serialized" as const,
    };

    it("draws each picked token as a chip with its kind icon in place of the @", () => {
      const content = "is @Checkout slower than @Checkout (prod) or @Checkout?";
      const chips = [mention("m1", "Checkout", 3), mention("m2", "Checkout (prod)", 25), door];
      const wrapper = mountMessage(user({ content: raw(content), chips }));
      const bubble = wrapper.get('[data-test="assistant-message-text"]');
      // The last `@Checkout` was typed, not picked, so it stays plain text.
      expect(bubble.element.textContent).toBe(
        "is Checkout slower than Checkout (prod) or @Checkout?",
      );
      const tokens = bubble.findAll('[data-test="assistant-mention-token"]');
      expect(tokens.map((token) => token.text())).toEqual(["Checkout", "Checkout (prod)"]);
      expect(
        tokens.every((t) => t.find('[data-test="assistant-mention-token-icon"]').exists()),
      ).toBe(true);
      // Chips on two lines would touch at the text's own line height.
      expect(bubble.classes()).toContain("leading-6.5");
      expect(wrapper.get('[data-test="assistant-message-chips"]').text()).toBe("Log row · cart");
    });

    it("drops the chips line when every chip is inline, and keeps it for an older message", () => {
      const inline = mountMessage(
        user({ content: raw("what is on @Checkout?"), chips: [mention("m1", "Checkout", 11)] }),
      );
      expect(inline.find('[data-test="assistant-message-chips"]').exists()).toBe(false);
      const older = mountMessage(
        user({ content: raw("what is on @Checkout?"), chips: [mention("m1", "Checkout")] }),
      );
      expect(older.get('[data-test="assistant-message-chips"]').text()).toBe("Checkout");
      expect(older.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
    });
  });

  describe("a long message (#3955)", () => {
    const BUBBLE = '[data-test="assistant-message-text"]';
    const TOGGLE = '[data-test="assistant-message-text-toggle"]';
    const content = `look at @Checkout\n${"GET /cart 500 upstream timed out\n".repeat(250)}`;
    const long = () =>
      user({
        content: raw(content),
        chips: [
          {
            id: "m1",
            kind: "panel",
            label: raw("Checkout"),
            sizeBytes: 8,
            provenance: "mention",
            sent: "whitelist",
            tokenAt: 8,
          },
        ],
      });
    // The cut is measured: a box taller than its clamp is cut, one that fits is not.
    const measured = (scrollHeight: number) => {
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 240,
      });
    };

    afterEach(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
      Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    });

    it("folds behind Show more, keeps its mention chips, and opens in full", async () => {
      measured(8_000);
      const wrapper = mountMessage(long());
      await flushPromises();
      const bubble = wrapper.get(BUBBLE);
      const toggle = wrapper.get(TOGGLE);
      expect(bubble.classes()).toContain("line-clamp-12");
      expect(toggle.element.tagName).toBe("BUTTON");
      expect(toggle.text()).toBe("Show more");
      expect(toggle.attributes("aria-expanded")).toBe("false");
      expect(toggle.attributes("aria-controls")).toBe(bubble.attributes("id"));
      expect(bubble.get('[data-test="assistant-mention-token"]').text()).toBe("Checkout");

      await toggle.trigger("click");
      expect(bubble.classes()).not.toContain("line-clamp-12");
      expect(toggle.text()).toBe("Show less");
      expect(toggle.attributes("aria-expanded")).toBe("true");
      expect(bubble.element.textContent).toBe(content.replace("@Checkout", "Checkout"));
    });

    it("folds again on Show less and brings the message back into view", async () => {
      measured(8_000);
      const scrolled = vi.fn();
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: scrolled,
      });
      const wrapper = mountMessage(long());
      await flushPromises();
      await wrapper.get(TOGGLE).trigger("click");
      expect(scrolled).not.toHaveBeenCalled();
      await wrapper.get(TOGGLE).trigger("click");
      await flushPromises();
      expect(wrapper.get(BUBBLE).classes()).toContain("line-clamp-12");
      expect(wrapper.get(TOGGLE).attributes("aria-expanded")).toBe("false");
      expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
      expect(scrolled.mock.contexts[0]).toBe(wrapper.get(BUBBLE).element);
    });

    it("has no toggle when the message fits its clamp", async () => {
      measured(240);
      const wrapper = mountMessage(long());
      await flushPromises();
      expect(wrapper.find(TOGGLE).exists()).toBe(false);
    });
  });

  it("renders a legacy record's delimiter blocks as attachment blocks, not text (CT-02 AC 9)", () => {
    const legacy: ChatMessage = {
      role: "user",
      content: raw('why?\n\n--- Log Entry ---\n{"a":1}\n--- end ---'),
    };
    const wrapper = mountMessage(legacy);
    expect(wrapper.get('[data-test="assistant-message-text"]').text()).toBe("why?");
    expect(wrapper.findAll('[data-test="assistant-attachment-block"]')).toHaveLength(1);
  });

  it("keeps a v2 message's typed text whole even when it looks like a block", () => {
    const typed = user({ content: raw("--- Log Entry ---\nx\n--- end ---") });
    expect(mountMessage(typed).findAll('[data-test="assistant-attachment-block"]')).toHaveLength(0);
  });

  it("shows the edited caption without B-12 (EB-09 AC 4) and image thumbnails with alt", () => {
    const wrapper = mountMessage(
      user({
        editedFrom: 3,
        images: [{ id: "i1", data: "AAAA", mimeType: "image/png", filename: "shot.png", size: 3 }],
      }),
    );
    expect(wrapper.get('[data-test="assistant-message-edited"]').text()).toBe(
      "Edited from message 3",
    );
    expect(wrapper.get('[data-test="assistant-message-image"] img').attributes("alt")).toBe(
      "shot.png",
    );
  });

  it("renders an answer flush under the mark, its text through the strict renderer", () => {
    const wrapper = mountMessage(
      answer([
        {
          type: "text",
          text: "## Checkout 5xx spike\n\n![x](https://evil.example/p.gif)\n\n```sql\nSELECT 1\n```",
        },
      ]),
    );
    expect(wrapper.attributes("data-test")).toBe("assistant-message-assistant");
    expect(wrapper.get("h2").text()).toBe("Checkout 5xx spike");
    expect(wrapper.element.querySelector("img")).toBeNull();
    // A closed SQL fence is a runnable query block, never a code block with a Retry.
    const block = wrapper.get('[data-test="assistant-query-block"]');
    expect(block.attributes("role")).toBe("group");
    expect(block.get('[data-test="assistant-query-text-lang"]').text()).toBe("SQL");
    expect(wrapper.find('[data-test="assistant-code-block"]').exists()).toBe(false);
  });

  it("keeps a closed non-query fence as a copyable code block", () => {
    const wrapper = mountMessage(answer([{ type: "text", text: "```bash\nls\n```" }]));
    expect(wrapper.get('[data-test="assistant-code-block"]').attributes("aria-label")).toBe(
      "Code, Bash",
    );
  });

  it("gives a JSON fence the padded chrome and upper-case label the query cards have", () => {
    const wrapper = mountMessage(answer([{ type: "text", text: '```json\n{"a": 1}\n```' }]));
    const block = wrapper.get('[data-test="assistant-code-block"]');
    expect(block.text()).toContain("JSON");
    expect(block.find("pre").classes().join(" ")).toMatch(/\bp[xs]?-/);
  });

  it("sets only the opening paragraph as the lead, not the prose after a code fence", () => {
    const wrapper = mountMessage(
      answer([{ type: "text", text: "Lead line.\n\n```json\n{}\n```\n\nClosing paragraph." }]),
    );
    const parts = wrapper.findAll(
      '[data-test="assistant-block-text"] > :not([data-test="assistant-code-block"])',
    );
    const html = parts.map((part) => part.html());
    expect(html.filter((h) => h.includes('data-test="assistant-lead"'))).toHaveLength(1);
    expect(html.find((h) => h.includes("Closing paragraph."))).not.toContain(
      'data-test="assistant-lead"',
    );
  });

  it("gives no lead to text that comes before a tool step, as it narrates the work", () => {
    const wrapper = mountMessage(
      answer([
        { type: "text", text: "I'll list your streams." },
        { type: "tool_call", tool: "StreamList", stepState: "done" },
        { type: "text", text: "You have 47 streams." },
      ]),
    );
    expect(wrapper.find('[data-test="assistant-lead"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("You have 47 streams.");
  });

  it("folds narration into the steps trail and shows only the final answer in the body", async () => {
    const wrapper = mountMessage(
      answer([
        { type: "text", text: "I'll list your streams." },
        { type: "tool_call", tool: "StreamList", call_id: "c1", stepState: "done" },
        { type: "text", text: "Let me count **errors**." },
        { type: "tool_call", tool: "SearchSQL", call_id: "c2", stepState: "done" },
        { type: "text", text: "You have 47 streams." },
      ]),
    );
    const body = wrapper.findAll('[data-test="assistant-block-text"]').map((item) => item.text());
    expect(body).toEqual(["You have 47 streams."]);
    expect(wrapper.find('[data-test="assistant-queries-narration"]').exists()).toBe(false);
    await wrapper.get('[data-test="assistant-queries-line"]').trigger("click");
    const folded = wrapper.findAll('[data-test="assistant-queries-narration"]');
    expect(folded.map((item) => item.text())).toEqual([
      "I'll list your streams.",
      "Let me count errors.",
    ]);
  });

  it("shows only the newest narration as one status line while the turn works", () => {
    const wrapper = mountMessage(
      answer([
        { type: "text", text: "I'll list your streams." },
        { type: "tool_call", tool: "StreamList", call_id: "c1", stepState: "done" },
        { type: "text", text: "Let me count errors." },
        { type: "tool_call", tool: "SearchSQL", call_id: "c2", stepState: "running" },
      ]),
      { live: true },
    );
    expect(wrapper.findAll('[data-test="assistant-block-text"]')).toHaveLength(0);
    const lines = wrapper.findAll('[data-test="assistant-message-narration"]');
    expect(lines.map((line) => line.text())).toEqual(["Let me count errors."]);
    expect(
      mountMessage(answer([{ type: "text", text: "Let me count errors." }]), { live: true })
        .find('[data-test="assistant-message-narration"]')
        .exists(),
    ).toBe(false);
  });

  it("B-conversation-17: sets only the lead sentence in medium weight, never a callout's paragraph or the rest of the lead paragraph", () => {
    const text = [
      "Checkout fails because **inventory** resets connections. The db pool is full at **5xx** peaks.",
      "",
      "> **Root cause:** the db pool is exhausted.",
      "",
      "> **Next step:** raise the pool size.",
    ].join("\n");
    const wrapper = mountMessage(answer([{ type: "text", text }]));
    const leads = wrapper.findAll('[data-test="assistant-lead"]');
    expect(leads).toHaveLength(1);
    expect(leads[0].text()).toBe("Checkout fails because inventory resets connections.");
    expect(leads[0].classes()).toEqual(expect.arrayContaining(["font-medium"]));
    const html = wrapper.get('[data-test="assistant-block-text"]').html();
    expect(html).not.toMatch(/p:first-child\]:font-semibold/);
    const callouts = wrapper.findAll("blockquote, [class*='assistant-callout']");
    for (const callout of callouts)
      expect(callout.find('[data-test="assistant-lead"]').exists()).toBe(false);
  });

  it("B-conversation-19: renders same-origin app links as entity links with their type glyph, first mention only", () => {
    const o = window.location.origin;
    const text = [
      `Errors start in [checkout](${o}/web/traces?org_identifier=default&tab=services-catalog&service=checkout), `,
      `logged to [ta_logs](/web/logs?org_identifier=default&stream_type=logs&stream=ta_logs). `,
      `See [Checkout board](/web/dashboards/view?org_identifier=default&dashboard=d1) and `,
      `[checkout_5xx](/web/alerts/detail/a1?org_identifier=default). [checkout](${o}/web/traces?org_identifier=default&tab=services-catalog&service=checkout) again; `,
      `[settings](/web/settings) is no entity.`,
    ].join("");
    const wrapper = mount(AssistantMessage, {
      props: {
        message: answer([{ type: "text", text }]),
        turnId: "t1",
        turn: { prompt: user(), org: "chat-org" } as never,
      },
      global: { plugins: [entityRouter()] },
      attachTo: document.body,
    });
    const links = wrapper.findAll("a[data-entity]");
    expect(links.map((a) => [a.text(), a.attributes("data-entity")])).toEqual([
      ["checkout", "service"],
      ["ta_logs", "stream"],
      ["Checkout board", "dashboard"],
      ["checkout_5xx", "alert"],
    ]);
    expect(links[1].attributes("href")).toBe(
      "/web/logs?stream=ta_logs&stream_type=logs&period=15m&type=ai_chat_query&org_identifier=chat-org",
    );
    expect(links[0].attributes("target")).toBeUndefined();
    for (const link of links) expect(link.find("span").classes()).toContain("bg-current");
    expect(wrapper.findAll("a").map((a) => a.text())).not.toContain("settings");
  });

  it.each([
    ["a chat of another org", { org: "other-org" }],
    ["a page whose evidence cannot open", { openable: false }],
  ])("SR-03: renders entity links as text in %s", (_, patch) => {
    const evidence = fakeEvidence();
    const text = `Errors start in [ta_logs](/web/logs?stream=ta_logs&stream_type=logs).`;
    const wrapper = mount(AssistantMessage, {
      props: {
        message: answer([{ type: "text", text }]),
        turnId: "t1",
        turn: evidence.turn(patch),
      },
      global: { plugins: [entityRouter()], provide: evidence.provide },
      attachTo: document.body,
    });
    expect(wrapper.findAll("a")).toHaveLength(0);
    expect(wrapper.text()).toContain("Errors start in ta_logs.");
  });

  it("SR-03: keeps entity links in a chat of the current org", () => {
    const evidence = fakeEvidence();
    const text = `Errors start in [ta_logs](/web/logs?stream=ta_logs&stream_type=logs).`;
    const wrapper = mount(AssistantMessage, {
      props: { message: answer([{ type: "text", text }]), turnId: "t1", turn: evidence.turn() },
      global: { plugins: [entityRouter()], provide: evidence.provide },
      attachTo: document.body,
    });
    expect(wrapper.get("a[data-entity]").attributes("href")).toContain("org_identifier=default");
  });

  it("drops the navigation link line for a query the answer already shows as a card", () => {
    const sql = "SELECT service FROM logs WHERE code >= 500 ORDER BY service";
    const wrapper = mountMessage(
      answer([
        {
          type: "link",
          link: {
            resourceType: "logs",
            action: "load_query",
            label: "Open in Logs",
            target: { query: sql, sql_mode: true, stream: "logs", from: 1, to: 2 },
          },
        } as never,
        {
          type: "text",
          text: "```sql\nSELECT service\nFROM logs\nWHERE code >= 500\nORDER BY service\n```",
        },
      ]),
    );
    expect(wrapper.find('[data-test="assistant-query-block"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-link-card"]').exists()).toBe(false);
  });

  it("opens a SQL card over a traces stream in Traces, from the stream type its step ran on", () => {
    const sql = 'SELECT service_name, duration FROM "default"';
    const step = {
      type: "tool_call",
      tool: "SearchSQL",
      call_id: "c1",
      stepState: "done",
      context: { type: "traces", sql },
    };
    const open = (blocks: unknown[]) =>
      mountMessage(answer(blocks as never)).get('[data-test="assistant-query-open"]');
    expect(open([step, { type: "text", text: `\`\`\`sql\n${sql}\n\`\`\`` }]).text()).toMatch(
      /^Open in Traces/,
    );
    const typed = { language: "sql", text: sql, from: 1, to: 2 };
    expect(open([step, { type: "query", query: typed }]).text()).toMatch(/^Open in Traces · /);
  });

  it("shows a query once when the server's query frame repeats the fence in the answer", () => {
    const sql = 'SELECT service FROM "default"\nGROUP BY service';
    const promql = 'sum by (pod) (container_memory_working_set_bytes{pod=~"payments-.*"})';
    const wrapper = mountMessage(
      answer([
        { type: "text", text: `Here it is:\n\n\`\`\`sql\n${sql}\n\`\`\`` },
        { type: "query", query: { language: "sql", text: sql } },
        { type: "query", query: { language: "promql", text: promql } },
        { type: "query", query: { language: "promql", text: `${promql};` } },
      ] as never),
    );
    expect(wrapper.findAll('[data-test="assistant-query-block"]')).toHaveLength(2);
  });

  it("#17506-3: makes one query block per statement of a SQL fence, each opening only its own", () => {
    const first = 'SELECT service, count(*) AS n FROM "default" GROUP BY service';
    const second = "SELECT msg FROM \"default\" WHERE msg = 'a;b'";
    const wrapper = mount(AssistantMessage, {
      props: {
        message: answer([
          { type: "text", text: `\`\`\`sql\n${first};\n\n${second};\n\`\`\`` },
          { type: "query", query: { language: "sql", text: second } },
        ] as never),
        turnId: "t1",
        turn: { prompt: user(), org: "default" } as never,
      },
      global: { plugins: [fakeRouter()] },
      attachTo: document.body,
    });
    const blocks = wrapper.findAll('[data-test="assistant-query-block"]');
    expect(blocks).toHaveLength(2);
    const opened = blocks.map((block) => {
      const href = block.get('[data-test="assistant-query-open"]').attributes("href")!;
      const query = new URL(href, "http://localhost").searchParams.get("query")!;
      return b64DecodeUnicode(query);
    });
    expect(opened).toEqual([first, second]);
    expect(new Set(blocks.map((block) => block.attributes("data-block-id"))).size).toBe(2);
  });

  it("#17506-3: shows no third card when the server's query frame repeats a whole two-statement fence", () => {
    const first = 'SELECT service, count(*) AS n FROM "default" GROUP BY service';
    const second = "SELECT msg FROM \"default\" WHERE level = 'error'";
    const whole = `${first};\n\n${second};`;
    const wrapper = mountMessage(
      answer([
        { type: "text", text: `\`\`\`sql\n${whole}\n\`\`\`` },
        { type: "query", query: { language: "sql", text: whole } },
        { type: "query", query: { language: "sql", text: `${first};\n${second}` } },
      ] as never),
    );
    expect(wrapper.findAll('[data-test="assistant-query-block"]')).toHaveLength(2);
  });

  it("#17506-3: drops a navigation link to a whole two-statement fence as well as one to a statement", () => {
    const first = 'SELECT service, count(*) AS n FROM "default" GROUP BY service';
    const second = "SELECT msg FROM \"default\" WHERE level = 'error'";
    const link = (query: string) => ({
      type: "link",
      link: {
        resourceType: "logs",
        action: "load_query",
        label: "Open in Logs",
        target: { query, sql_mode: true, stream: "default", from: 1, to: 2 },
      },
    });
    const fence = { type: "text", text: `\`\`\`sql\n${first};\n\n${second};\n\`\`\`` };
    for (const query of [`${first};\n${second};`, second]) {
      const wrapper = mountMessage(answer([link(query), fence] as never));
      expect(wrapper.findAll('[data-test="assistant-query-block"]')).toHaveLength(2);
      expect(wrapper.find('[data-test="assistant-link-card"]').exists(), query).toBe(false);
      wrapper.unmount();
    }
  });

  it("never shows the raw link a stopped answer was cut in, but keeps a complete answer as sent (TA1-02)", () => {
    const text = "Streams:\n- [_o2_x](/web/logs?stream=_o2_x_";
    const stopped = mountMessage(
      answer([
        { type: "text", text },
        { type: "status", turnStatus: "stopped" },
      ] as never),
    );
    expect(stopped.text()).not.toContain("](");
    expect(stopped.find("em").exists()).toBe(false);
    const complete = mountMessage(answer([{ type: "text", text }] as never));
    expect(complete.text()).toContain("](");
  });

  it("keeps two queries that differ only inside a quoted literal", () => {
    const wrapper = mountMessage(
      answer([
        { type: "query", query: { language: "sql", text: "SELECT * FROM t WHERE level='ERROR'" } },
        { type: "query", query: { language: "sql", text: "select *  from t where level='error'" } },
        { type: "query", query: { language: "sql", text: "SELECT * FROM t WHERE msg='a  b'" } },
        { type: "query", query: { language: "sql", text: "SELECT * FROM t WHERE msg='a b'" } },
        { type: "query", query: { language: "sql", text: "select * from t where level='ERROR';" } },
      ] as never),
    );
    expect(wrapper.findAll('[data-test="assistant-query-block"]')).toHaveLength(4);
  });

  it("is aria-busy and streams only its last text block while live (HT-10 AC 3, EB-01 AC 4)", async () => {
    const blocks = [
      { type: "text" as const, text: "first part" },
      { type: "tool_call" as const, tool: "SearchSQL", call_id: "c1", stepState: "done" as const },
      { type: "text" as const, text: "stream" },
    ];
    const wrapper = mountMessage(answer(blocks), { live: true });
    expect(wrapper.attributes("aria-busy")).toBe("true");
    const before = markdownParseCount();
    await wrapper.setProps({
      message: answer([...blocks.slice(0, 2), { type: "text", text: "streaming more" }]),
    });
    expect(markdownParseCount() - before).toBe(1);
    await wrapper.setProps({ live: false });
    expect(wrapper.attributes("aria-busy")).toBeUndefined();
  });

  it("says a policy refusal of a step as a quiet notice with its detail", () => {
    const wrapper = mountMessage(
      answer([
        {
          type: "tool_call",
          tool: "o2_UpdateAlert",
          stepState: "failed",
          errorType: "permission_denied_tool",
          details: { detail: "Writes are off for this organization.", policy: "admin" },
        },
      ]),
    );
    const notice = wrapper.get('[data-test="assistant-permission-denied"]');
    expect(notice.text()).toContain(
      "Blocked by policy: o2_UpdateAlert. Writes are off for this organization.",
    );
    expect(notice.text()).toContain("An admin can allow it.");
  });

  it("renders a registered kind through its renderer, and counts an unregistered kind once", () => {
    const blocks = [{ type: "query" as const, text: "SELECT 1" }];
    mountMessage(answer(blocks));
    mountMessage(answer(blocks));
    expect(track.mock.calls.filter(([name]) => name === "ai_block_invalid")).toEqual([
      ["ai_block_invalid", { block_kind: "query" }],
    ]);
    registerBlockRenderer(
      "query",
      defineComponent({
        props: ["block"],
        setup: (props) => () => h("pre", { "data-test": "query-stub" }, props.block.text),
      }),
    );
    expect(mountMessage(answer(blocks)).get('[data-test="query-stub"]').text()).toBe("SELECT 1");
  });

  it('B-approvals-rca-16: the decided record follows the model\'s "I proposed …" text, as a reloaded chat stores it', () => {
    const detail = parseChatDetail(JSON.parse(readFileSync(HISTORY, "utf8"))["decided-approval"]);
    const messages = projectRecord(shownTurns(detail, detail.turns as StoredTurn[]), "owner", {
      timezone: "UTC",
      approvals: detail.approvals,
    });
    registerBlockRenderer(
      "approval_result",
      defineComponent({ setup: () => () => h("p", { "data-test": "record-stub" }, "record") }),
    );
    const wrapper = mountMessage(messages.find((m) => m.role === "assistant")!);
    const html = wrapper.html();
    expect(html.indexOf("I proposed")).toBeGreaterThan(-1);
    expect(html.indexOf('data-test="record-stub"')).toBeGreaterThan(html.indexOf("I proposed"));
    expect(wrapper.text()).toContain('tester description v6".');
  });

  it("renders nothing for an outcome block; the transcript places it after the message", () => {
    const wrapper = mountMessage(answer([{ type: "turn_outcome", outcome: { kind: "stopped" } }]));
    expect(wrapper.find('[data-test="assistant-mark"]').exists()).toBe(false);
  });

  it("captions a Re-run prompt with the window it evaluates", () => {
    const from = Date.UTC(2026, 9, 14, 8, 40);
    const wrapper = mountMessage(user({ rerunFor: { from, to: from + 15 * 60_000 } }));
    expect(wrapper.get('[data-test="assistant-message-rerun"]').text()).toMatch(
      /^Re-run for \d\d:\d\d–\d\d:\d\d \S+$/,
    );
  });

  describe("evidence", () => {
    const routes = [
      { path: "/dashboards/view", name: "viewDashboard", component: { render: () => null } },
      { path: "/logout", name: "logout", component: { render: () => null } },
      { path: "/incidents", name: "incidentList", component: { render: () => null } },
    ];
    const steps: NonNullable<ChatMessage["contentBlocks"]> = [
      { type: "tool_call", tool: "StreamList", call_id: "call_1", stepState: "done" },
      {
        type: "tool_call",
        tool: "SearchSQL",
        call_id: "call_3",
        stepState: "done",
        context: { stream_name: "default" },
      },
    ];
    const mountLive = (
      blocks: NonNullable<ChatMessage["contentBlocks"]>,
      turn: Record<string, unknown> = {},
    ) => {
      const evidence = fakeEvidence();
      return mount(AssistantMessage, {
        props: { message: answer(blocks), turnId: "t1", turn: evidence.turn(turn) },
        attachTo: document.body,
        global: { plugins: [fakeRouter(routes)], provide: evidence.provide },
      });
    };

    it("B-shell3-6: a reloaded door follow-up's stored query card keeps the window its step ran on", async () => {
      const detail = parseChatDetail(JSON.parse(readFileSync(HISTORY, "utf8"))["door-followup"]);
      const messages = projectRecord(shownTurns(detail, detail.turns as StoredTurn[]), "owner", {
        timezone: "UTC",
      });
      const prompt = messages.findLast((m) => m.role === "user")!;
      const reply = messages.at(-1)!;
      expect(prompt.sentWindow).toEqual({ from: 1_794_240_205_000, to: 1_794_241_105_000 });
      const evidence = fakeEvidence();
      const wrapper = mount(AssistantMessage, {
        props: { message: reply, turnId: "t1", turn: evidence.turn({ prompt }) },
        attachTo: document.body,
        global: { plugins: [fakeRouter(routes)], provide: evidence.provide },
      });
      await flushPromises();
      const cards = wrapper.findAll('[data-test="assistant-query-block"]');
      expect(cards).toHaveLength(1);
      for (const card of cards) {
        expect(card.text()).not.toContain("range: unknown");
        expect(card.attributes("aria-label")).not.toContain("range: unknown");
      }
    });

    it("runs a fence the turn never ran on the window the turn evaluated, not a default", () => {
      const from = Date.UTC(2026, 11, 1, 14, 10);
      const to = from + 24 * 3_600_000;
      const wrapper = mountLive([
        {
          type: "tool_call",
          tool: "SearchSQL",
          call_id: "call_9",
          stepState: "done",
          query: {
            language: "sql",
            text: 'SELECT * FROM "app_logs"',
            stream: "app_logs",
            from,
            to,
          },
        } as never,
        { type: "text", text: '```sql\nSELECT count(*) FROM "other"\n```' },
      ]);
      const block = wrapper.findComponent({ name: "AssistantQueryBlock" }).props("block");
      expect(block.query).toMatchObject({ from, to });
    });

    it("leads the answer with what its steps did, and closes it with the facts line", () => {
      const wrapper = mountLive([
        { type: "text", text: "before" },
        ...steps,
        { type: "text", text: "after" },
      ]);
      expect(wrapper.find('[data-test="assistant-steps"]').exists()).toBe(false);
      const group = wrapper.get('[data-test="assistant-queries-group"]').element;
      const texts = wrapper.findAll('[data-test="assistant-block-text"]');
      expect(texts.map((text) => text.text())).toEqual(["after"]);
      expect(
        group.compareDocumentPosition(texts[0].element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(wrapper.get('[data-test="assistant-queries-line"]').text()).toBe(
        "Listed streams and ran 1 query · 2 steps",
      );
      const end = wrapper.get('[data-test="assistant-answer-end"]').element;
      expect(
        texts[0].element.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("renders claim markers as superscripts numbered in reading order, never the raw marker", async () => {
      const wrapper = mountLive([
        ...steps,
        { type: "text", text: "Reset by peer [^call_3] and [^call_3], see [^call_1]." },
      ]);
      await flushPromises();
      const root = wrapper.element as HTMLElement;
      expect(root.textContent).not.toContain("[^");
      const marks = Array.from(
        root.querySelectorAll<HTMLElement>('[data-test^="assistant-claim-"]'),
      );
      expect(marks.map((mark) => [mark.dataset.test, mark.dataset.callId])).toEqual([
        ["assistant-claim-1", "call_3"],
        ["assistant-claim-1", "call_3"],
        ["assistant-claim-2", "call_1"],
      ]);
      expect(marks.every((mark) => mark.closest("p span[data-claim] sup"))).toBe(true);
      expect(root.querySelector("p")?.textContent?.replace(/\s+/g, " ")).toBe(
        "Reset by peer1 and1, see2.",
      );
    });

    it("lists the cited steps under closed Sources after the answer, a mark opening it at its own", async () => {
      const from = Date.UTC(2026, 9, 14, 8, 13);
      const sql = "SELECT count(*) FROM \"checkout\"\n  WHERE level = 'error'";
      const wrapper = mountLive([
        { type: "tool_call", tool: "StreamList", call_id: "call_1", stepState: "done" },
        {
          type: "tool_call",
          tool: "SearchSQL",
          call_id: "call_3",
          stepState: "done",
          callArgs: {
            stream_name: "checkout",
            sql,
            start_time: from * 1000,
            end_time: (from + 3_600_000) * 1000,
          },
        },
        { type: "text", text: "646 errors [^call_3] across 3 streams [^call_1] [^call_9]." },
      ]);
      await flushPromises();
      const list = wrapper.get('[data-test="assistant-sources"]');
      const text = wrapper.get('[data-test="assistant-block-text"]').element;
      expect(
        text.compareDocumentPosition(list.element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(list.findAll("li")).toHaveLength(0);
      expect(list.get("button").text()).toBe("Sources (2)");
      const mark = wrapper.get('[data-test="assistant-claim-1"]');
      await mark.trigger("click");
      await flushPromises();
      const items = list.findAll("li");
      expect(
        items.map((item) => [item.attributes("value"), item.attributes("data-call-id")]),
      ).toEqual([
        ["1", "call_3"],
        ["2", "call_1"],
      ]);
      await vi.waitFor(() => expect(document.activeElement).toBe(items[0].element));
      expect(items[0].get('[data-test="assistant-source-title"]').text()).toMatch(
        /^Queried checkout · \d\d:\d\d–\d\d:\d\d /,
      );
      expect(items[0].get('[data-test="assistant-source-query"]').text()).toBe(
        "SELECT count(*) FROM \"checkout\" WHERE level = 'error'",
      );
      expect(items[0].get('[data-test="assistant-source-open-1"]').text()).toBe("Open in Logs");
      expect(items[1].find('[data-test="assistant-source-query"]').exists()).toBe(false);
      expect(mark.attributes("href")).toBe(`#${items[0].attributes("id")}`);
      expect(mark.attributes("aria-label")).toBe(
        `Source 1: ${items[0].get('[data-test="assistant-source-title"]').text()}`,
      );
      const missing = wrapper.get('[data-test="assistant-claim-3"]');
      expect(missing.attributes("aria-hidden")).toBe("true");
      expect(missing.find("a").exists()).toBe(false);
    });

    it("numbers the findings' citations first, as the findings lead the answer", async () => {
      const wrapper = mountLive([
        ...steps,
        {
          type: "findings",
          findings: {
            likelyCause: "payments resets connections",
            confidence: "high",
            evidence: [{ text: "92% are resets", callId: "call_1", kind: "verified" }],
            ruledOut: [],
            unknowns: [],
            nextSteps: [],
          },
        },
        { type: "text", text: "See [^call_3]." },
      ]);
      await flushPromises();
      expect(
        wrapper
          .get('[data-test="assistant-findings-evidence"] [data-test="assistant-claim-1"]')
          .attributes("data-call-id"),
      ).toBe("call_1");
      expect(wrapper.get('[data-test="assistant-claim-2"]').attributes("data-call-id")).toBe(
        "call_3",
      );
      await wrapper.get('[data-test="assistant-sources"] button').trigger("click");
      await flushPromises();
      expect(
        wrapper
          .findAll('[data-test="assistant-sources"] li')
          .map((li) => li.attributes("data-call-id")),
      ).toEqual(["call_1", "call_3"]);
    });

    it("reports a missing citation without blaming permissions or counting a cited write", async () => {
      const wrapper = mountLive([
        ...steps,
        { type: "tool_call", tool: "o2_alert_mute", call_id: "call_9", pendingConfirmation: true },
        { type: "text", text: "Paused it [^call_9], checked [^call_1], lost [^call_7]." },
      ]);
      await flushPromises();
      expect(wrapper.get('[data-test="assistant-citations-unavailable"]').text()).toBe(
        "1 citation unavailable",
      );
      expect(wrapper.find('[data-test="assistant-queries-ask-admin"]').exists()).toBe(false);
      const plain = mountLive([
        ...steps,
        { type: "tool_call", tool: "o2_alert_mute", call_id: "call_9", pendingConfirmation: true },
        { type: "text", text: "Paused it [^call_9], checked [^call_1]." },
      ]);
      await flushPromises();
      expect(plain.find('[data-test="assistant-citations-unavailable"]').exists()).toBe(false);
    });

    it("turns a navigation frame into one link card, deduped against the same Markdown link", () => {
      const wrapper = mountLive([
        {
          type: "link",
          link: {
            resourceType: "dashboard",
            action: "navigate_direct",
            target: { dashboard_id: "checkout", folder: "default" },
          },
        },
        {
          type: "text",
          text: "See [it](/dashboards/view?dashboard=checkout&folder=default) and [out](/logout).",
        },
      ]);
      const cards = wrapper.findAll('[data-test="assistant-link-card"]');
      expect(cards).toHaveLength(1);
      expect(cards[0].attributes("data-source")).toBe("navigation");
    });

    it("shows one card when a tool result and a navigation frame link the same dashboard", () => {
      const wrapper = mountLive([
        {
          type: "tool_call",
          tool: "CreateDashboard",
          call_id: "call_1",
          stepState: "done",
          success: true,
          navigationAction: {
            resource_type: "dashboard",
            action: "navigate_direct",
            label: raw("View Dashboard"),
            target: { dashboard_id: "checkout", folder: "default" },
          },
        },
        {
          type: "link",
          link: {
            resourceType: "dashboard",
            action: "navigate_direct",
            target: { dashboard_id: "checkout", folder: "f1", name: "Checkout" },
          },
        },
      ]);
      const cards = wrapper.findAll('[data-test="assistant-link-card"]');
      expect(cards).toHaveLength(1);
      expect(cards[0].attributes("data-source")).toBe("navigation");
    });

    describe("a dashboard the turn's approval created", () => {
      const created = (id: string) =>
        [
          {
            type: "approval",
            approval: approvalOf({
              type: "confirmation_required",
              id: "c1",
              tool: "CreateDashboard",
              kind: "create",
              targets: [{ type: "dashboard", name: "CreateDashboard" }],
              args: { request_body: { title: "Home overview" } },
            }),
          },
          {
            type: "approval_result",
            resolved: {
              id: "c1",
              approved: true,
              recorded: true,
              at: 1,
              outcome: "approved",
              items: [{ id, type: "dashboard", name: "Home overview", status: "done" }],
            },
          },
        ] as NonNullable<ChatMessage["contentBlocks"]>;
      const linkTo = (id: string) =>
        ({
          type: "link",
          link: {
            resourceType: "dashboard",
            action: "navigate_direct",
            target: { dashboard_id: id, folder: "default" },
          },
        }) as never;
      const mountWith = (blocks: NonNullable<ChatMessage["contentBlocks"]>) => {
        const message = answer(blocks);
        const evidence = fakeEvidence({ messages: [message] });
        const host = { pendingId: () => null, currentUser: () => "ada" } as never;
        return mount(AssistantMessage, {
          props: { message, turnId: "t1", turn: evidence.turn() },
          attachTo: document.body,
          global: {
            plugins: [fakeRouter(routes)],
            provide: { ...evidence.provide, [assistantApprovalsHostKey as symbol]: host },
          },
        });
      };

      it("renders one Open when the link names the object the approval created", async () => {
        const wrapper = mountWith([...created("d1"), linkTo("d1")]);
        await flushPromises();
        expect(wrapper.findAll('[data-test="assistant-approval-result-open"]')).toHaveLength(1);
        expect(wrapper.find('[data-test="assistant-link-card"]').exists()).toBe(false);
      });

      it("keeps the links of a batch write, whose result opens only the list", async () => {
        const batch = [
          {
            type: "approval",
            approval: approvalOf({
              type: "confirmation_required",
              id: "c2",
              tool: "UpdateDashboard",
              kind: "update",
              targets: [
                { type: "dashboard", name: "One", id: "d1" },
                { type: "dashboard", name: "Two", id: "d2" },
              ],
              args: {},
            }),
          },
          {
            type: "approval_result",
            resolved: {
              id: "c2",
              approved: true,
              recorded: true,
              at: 1,
              outcome: "approved",
              items: [
                { id: "d1", type: "dashboard", name: "One", status: "done" },
                { id: "d2", type: "dashboard", name: "Two", status: "done" },
              ],
            },
          },
        ] as NonNullable<ChatMessage["contentBlocks"]>;
        const wrapper = mountWith([...batch, linkTo("d1"), linkTo("d2")]);
        await flushPromises();
        expect(wrapper.findAll('[data-test="assistant-link-card"]')).toHaveLength(2);
      });

      it("keeps a link to another dashboard, which no approval result opens", async () => {
        const wrapper = mountWith([...created("d1"), linkTo("d2")]);
        await flushPromises();
        expect(wrapper.findAll('[data-test="assistant-approval-result-open"]')).toHaveLength(1);
        expect(wrapper.findAll('[data-test="assistant-link-card"]')).toHaveLength(1);
      });
    });

    describe("an approved write and the link its resumed turn sends", () => {
      const APPROVAL = "apr_0123456789abcdef0123";
      const chatRoutes = [
        ...routes,
        { path: "/dashboards", name: "dashboards", component: { render: () => null } },
        { path: "/pipeline/edit", name: "pipelineEditor", component: { render: () => null } },
        { path: "/pipelines", name: "pipelines", component: { render: () => null } },
      ];
      const required = (targets: Record<string, unknown>[], tool = "CreateDashboard") => ({
        type: "confirmation_required",
        id: APPROVAL,
        tool,
        kind: targets.length > 1 ? "update" : "create",
        targets,
        args: { request_body: { title: "Home overview" } },
      });
      const resolvedFrame = (items: Record<string, unknown>[]) => ({
        type: "confirmation_resolved",
        id: APPROVAL,
        approved: true,
        outcome: "approved",
        at: 1,
        items,
      });
      const navigation = (resource_type: string, target: Record<string, unknown>) => ({
        type: "navigation_action",
        resource_type,
        action: "navigate_direct",
        label: "Open",
        target,
      });
      const stored = (approvalFrames: unknown[], linkFrames: unknown[]): StoredTurn[] => [
        {
          turn_id: "t1",
          user: { text: "make a home dashboard" },
          frames: [...approvalFrames, { type: "complete" }],
          status: "completed",
        } as StoredTurn,
        {
          turn_id: "t2",
          user: { text: `[o2-approval-result ${APPROVAL}]\nThe write ran.` },
          frames: [
            ...linkFrames,
            { type: "message_delta", content: "Done." },
            { type: "complete" },
          ],
          status: "completed",
        } as StoredTurn,
      ];
      // Every answer of the chat, mounted as the transcript shows them, over one session.
      const mountChat = (
        messages: ChatMessage[],
        over: {
          readonly?: boolean;
          live?: Record<string, unknown>[];
          noHost?: boolean;
          ledger?: Record<string, unknown>[];
        } = {},
      ) => {
        const { readonly = false, live } = over;
        const evidence = fakeEvidence({ messages });
        if (live)
          evidence.store.annotate(evidence.sid, `approval:${APPROVAL}`, {
            approvalOutcome: { state: "done", at: 1 },
            approvalResult: { status: "done", items: live, resolvedBy: "ada", resolvedAt: 1 },
          } as never);
        if (over.ledger)
          evidence.store.state.sessions[evidence.sid]!.ledger.push(...(over.ledger as never[]));
        const host = over.noHost
          ? {}
          : {
              [assistantApprovalsHostKey as symbol]: {
                pendingId: () => null,
                currentUser: () => "ada",
              },
            };
        return messages
          .filter((message) => message.role === "assistant")
          .map((message) =>
            mount(AssistantMessage, {
              props: {
                message,
                turnId: message.turnId ?? "t1",
                turn: evidence.turn({ turnId: message.turnId ?? "t1" }),
                readonly,
              },
              attachTo: document.body,
              global: {
                plugins: [fakeRouter(chatRoutes)],
                provide: { ...evidence.provide, ...host },
              },
            }),
          );
      };
      const count = (wrappers: ReturnType<typeof mountChat>, test: string) =>
        wrappers.reduce((sum, wrapper) => sum + wrapper.findAll(`[data-test="${test}"]`).length, 0);
      const reload = (turns: StoredTurn[]) => projectRecord(turns, "owner", { timezone: "UTC" });
      const one = stored(
        [
          required([{ type: "dashboard", name: "Home overview" }]),
          resolvedFrame([{ id: "d1", type: "dashboard", name: "Home overview", status: "done" }]),
        ],
        [navigation("dashboard", { dashboard_id: "d1", name: "Home overview", folder: "default" })],
      );

      it("shows one Open after a reload, the approval's, for the resumed turn's link", async () => {
        const wrappers = mountChat(reload(one));
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("shows one Open live, where the approval and the link sit in two messages", async () => {
        // Live, this tab's decision lives in the session's annotations, not in a recorded answer.
        const live = reload(one).map((message) => ({
          ...message,
          contentBlocks: message.contentBlocks?.filter((block) => block.type !== "approval_result"),
        }));
        const wrappers = mountChat(live, {
          live: [{ id: "d1", type: "dashboard", name: "Home overview", status: "done" }],
        });
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("hides the resumed link to an approved pipeline, which the approval opens", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                required([{ type: "pipeline", name: "ingest" }], "CreatePipeline"),
                resolvedFrame([{ id: "p1", type: "pipeline", name: "ingest", status: "done" }]),
              ],
              [navigation("pipeline", { pipeline_id: "p1", name: "ingest" })],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("guard: keeps the link for a reader, who gets no approval Open", async () => {
        const wrappers = mountChat(reload(one), { readonly: true });
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(0);
        expect(count(wrappers, "assistant-link-card")).toBe(1);
      });

      it("guard: keeps a link per dashboard of a batch, whose result opens only the list", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                required(
                  [
                    { type: "dashboard", name: "One", id: "d1" },
                    { type: "dashboard", name: "Two", id: "d2" },
                  ],
                  "UpdateDashboard",
                ),
                resolvedFrame([
                  { id: "d1", type: "dashboard", name: "One", status: "done" },
                  { id: "d2", type: "dashboard", name: "Two", status: "done" },
                ]),
              ],
              [
                navigation("dashboard", { dashboard_id: "d1", folder: "default" }),
                navigation("dashboard", { dashboard_id: "d2", folder: "default" }),
              ],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-link-card")).toBe(2);
      });

      it("hides a link to the list when the approval of a create with no id checks that list", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                required([{ type: "dashboard", name: "Home overview" }]),
                resolvedFrame([{ type: "dashboard", name: "Home overview", status: "done" }]),
              ],
              [navigation("dashboards", { name: "Home overview" })],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-check-list")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("keeps the link where no approvals host offers the approval's Open", async () => {
        const wrappers = mountChat(reload(one), { noHost: true });
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(0);
        expect(count(wrappers, "assistant-link-card")).toBe(1);
      });

      it("hides an earlier turn's link once a later approval opens the same dashboard", async () => {
        const turns: StoredTurn[] = [
          {
            turn_id: "t1",
            user: { text: "find the home dashboard" },
            frames: [
              navigation("dashboard", { dashboard_id: "d1", folder: "default" }),
              { type: "complete" },
            ],
            status: "completed",
          } as StoredTurn,
          {
            turn_id: "t2",
            user: { text: "rename it" },
            frames: [
              required([{ type: "dashboard", name: "Home overview", id: "d1" }], "UpdateDashboard"),
              resolvedFrame([
                { id: "d1", type: "dashboard", name: "Home overview", status: "done" },
              ]),
              { type: "complete" },
            ],
            status: "completed",
          } as StoredTurn,
        ];
        const wrappers = mountChat(reload(turns));
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("keeps the link when a mixed-case result type leaves the approval with no Open", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                required([{ type: "dashboard", name: "Home overview" }]),
                resolvedFrame([
                  { id: "d1", type: "Dashboard", name: "Home overview", status: "done" },
                ]),
              ],
              [navigation("dashboard", { dashboard_id: "d1", folder: "default" })],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(0);
        expect(count(wrappers, "assistant-link-card")).toBe(1);
      });

      it("keeps the link hidden after an Undo deleted the created dashboard", async () => {
        const wrappers = mountChat(reload(one), {
          ledger: [
            {
              id: "l1",
              approvalId: APPROVAL,
              turnId: "t1",
              tool: "CreateDashboard",
              op: "create",
              resource: { type: "dashboard", id: "d1", name: "Home overview" },
              status: "undone",
              undoable: false,
              at: 1,
            },
          ],
        });
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(0);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("hides the link to the dashboard a new panel's Open lands on", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                {
                  ...required([{ type: "panel", name: "d1", id: "d1" }], "AddPanel"),
                  args: { dashboard_id: "d1", request_body: { panel: { title: "Errors" } } },
                },
                resolvedFrame([{ id: "d1", type: "panel", name: "d1", status: "done" }]),
              ],
              [navigation("dashboard", { dashboard_id: "d1", folder: "default" })],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("hides the link to the object a result opens by its own link, with no id", async () => {
        const live = reload(one).map((message) => ({
          ...message,
          contentBlocks: message.contentBlocks?.filter((block) => block.type !== "approval_result"),
        }));
        const wrappers = mountChat(live, {
          live: [
            {
              type: "dashboard",
              name: "Home overview",
              status: "done",
              link: "/dashboards/view?dashboard=d1&folder=default",
            },
          ],
        });
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-open")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(0);
      });

      it("keeps a folder's list link beside Check list, which opens the whole list", async () => {
        const wrappers = mountChat(
          reload(
            stored(
              [
                required([{ type: "dashboard", name: "Home overview" }]),
                resolvedFrame([{ type: "dashboard", name: "Home overview", status: "done" }]),
              ],
              [navigation("dashboards", { folder: "f1" })],
            ),
          ),
        );
        await flushPromises();
        expect(count(wrappers, "assistant-approval-result-check-list")).toBe(1);
        expect(count(wrappers, "assistant-link-card")).toBe(1);
      });

      it.each(["failed", "denied", "skipped"])(
        "keeps the link to an existing dashboard when the approved write %s",
        async (outcome) => {
          const wrappers = mountChat(
            reload(
              stored(
                [
                  required(
                    [{ type: "dashboard", name: "Home overview", id: "d1" }],
                    "UpdateDashboard",
                  ),
                  {
                    ...resolvedFrame([
                      { id: "d1", type: "dashboard", name: "Home overview", status: "failed" },
                    ]),
                    outcome,
                  },
                ],
                [navigation("dashboard", { dashboard_id: "d1", folder: "default" })],
              ),
            ),
          );
          await flushPromises();
          expect(count(wrappers, "assistant-approval-result-open")).toBe(0);
          expect(count(wrappers, "assistant-link-card")).toBe(1);
        },
      );
    });

    it("renders a redacted link with the fixed label and no query, stream, window or Open", () => {
      const wrapper = mountMessage(
        answer([
          {
            type: "link",
            link: { resourceType: "logs", action: "load_query", target: {}, redacted: true },
          },
        ]),
        { readonly: true },
      );
      const card = wrapper.get('[data-test="assistant-link-card"]');
      expect(card.attributes("data-kind")).toBe("redacted");
      expect(card.get('[data-test="assistant-link-card-title"]').text()).toBe(
        "A linked view (details hidden)",
      );
      expect(card.attributes("aria-label")).toBe("A linked view (details hidden)");
      expect(card.find('[data-test="assistant-link-card-details"]').exists()).toBe(false);
      expect(card.find("button, a").exists()).toBe(false);
    });

    it("offers an allowlisted Markdown link as a captioned card and the rest as text", () => {
      const wrapper = mountLive([
        { type: "text", text: "See [it](/incidents) and [out](/logout)." },
      ]);
      const card = wrapper.get('[data-test="assistant-link-card"]');
      expect(card.attributes("data-source")).toBe("markdown");
      expect(card.text()).toContain("Link in the answer");
      expect(wrapper.findAll('[data-test="assistant-link-card"]')).toHaveLength(1);
      expect(wrapper.find('a[href*="logout"]').exists()).toBe(false);
    });

    it("gives the first text the conclusion's weight, and leaves it to the findings when they exist", () => {
      const plain = mountLive([{ type: "text", text: "Checkout returned 121 errors." }]);
      expect(plain.get('[data-test="assistant-block-text"]').html()).toContain("text-text-heading");
      const withFindings = mountLive([
        { type: "text", text: "Some context." },
        {
          type: "findings",
          findings: {
            likelyCause: "Redis pool",
            confidence: "low",
            evidence: [],
            ruledOut: [],
            unknowns: [],
            nextSteps: [],
          },
        },
      ]);
      expect(withFindings.get('[data-test="assistant-block-text"]').html()).not.toContain(
        "text-text-heading",
      );
      const order = Array.from(
        withFindings.element.querySelectorAll(
          '[data-test="assistant-findings"], [data-test="assistant-block-text"]',
        ),
      ).map((el) => el.getAttribute("data-test"));
      expect(order).toEqual(["assistant-findings", "assistant-block-text"]);
    });

    it("drops the bare Findings label the cut-out findings fence leaves behind, never a sentence", () => {
      const card = {
        type: "findings" as const,
        findings: {
          likelyCause: "Redis pool",
          confidence: "low" as const,
          evidence: [],
          ruledOut: [],
          unknowns: [],
          nextSteps: [],
        },
      };
      const texts = (blocks: Parameters<typeof mountLive>[0]) =>
        mountLive(blocks)
          .findAll('[data-test="assistant-block-text"]')
          .map((el) => el.text().trim());
      expect(
        texts([{ type: "text", text: "Rests on 41 requests.\n\nFindings\n\n\n\n" }, card]),
      ).toEqual(["Rests on 41 requests."]);
      for (const label of ["**Findings**", "## Findings", "Findings:"])
        expect(texts([{ type: "text", text: `Flat.\n\n${label}\n` }, card])).toEqual(["Flat."]);
      expect(texts([card, { type: "text", text: "Findings" }])).toEqual([]);
      const kept = "Findings show the error rate is flat.";
      expect(texts([{ type: "text", text: kept }, card])).toEqual([kept]);
      expect(texts([{ type: "text", text: "Our findings" }, card])).toEqual(["Our findings"]);
      expect(texts([{ type: "text", text: "Done.\n\nFindings" }])[0]).toContain("Findings");
    });

    it("adds the answer line only once the turn is done, never with feedback", () => {
      const blocks = [
        ...steps,
        { type: "text" as const, text: "x" },
        { type: "footer" as const, footer: { traceId: "t" } },
      ];
      const done = mount(AssistantMessage, {
        props: { message: answer(blocks, { sentAt: 0 }), turnId: "t1" },
        slots: { actions: '<button data-test="actions">a</button>' },
      });
      const line = done.get('[data-test="assistant-answer-line"]');
      expect(line.find('[data-test="actions"]').exists()).toBe(true);
      const trigger = done.get('[data-test="assistant-queries-line"]').element;
      expect(
        trigger.compareDocumentPosition(line.element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(done.find('[data-test="assistant-feedback"]').exists()).toBe(false);
      const live = mount(AssistantMessage, {
        props: { message: answer(blocks, { sentAt: 0 }), turnId: "t1", live: true },
      });
      expect(live.find('[data-test="assistant-answer-line"]').exists()).toBe(false);
    });
  });
});

describe("AssistantMessage credit", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountStopped = (slots: Record<string, string> = {}) => {
    const evidence = fakeEvidence({ creditMode: "pay_as_you_go" });
    return mount(AssistantMessage, {
      props: {
        message: answer([{ type: "footer", footer: { usage: { credits: 0 } } }]),
        turnId: "t1",
        turn: evidence.turn({ outcome: "stopped" }),
      },
      slots,
      global: { provide: evidence.provide },
    });
  };

  it("puts the credit after the feedback buttons", () => {
    const wrapper = mountStopped({
      actions: '<button data-test="assistant-msg-not-helpful">no</button>',
    });
    const line = wrapper.get('[data-test="assistant-answer-line"]');
    const thumb = line.get('[data-test="assistant-msg-not-helpful"]').element;
    const credit = line.get('[data-test="assistant-turn-footer-credits"]').element;
    expect(thumb.compareDocumentPosition(credit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.find('[data-test="assistant-turn-credits-separator"]').exists()).toBe(true);
  });

  it("shows the credit on an answer that has no actions", () => {
    const wrapper = mountStopped();
    expect(wrapper.get('[data-test="assistant-turn-footer-credits"]').text()).toBe(
      "0 credits · refunded",
    );
    expect(wrapper.text()).not.toMatch(/token/i);
    expect(wrapper.find('[data-test="assistant-turn-credits-separator"]').exists()).toBe(false);
  });
});
