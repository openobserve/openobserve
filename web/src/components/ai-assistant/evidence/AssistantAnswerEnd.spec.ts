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
import { afterEach, describe, expect, it } from "vitest";

import { turnAnnotationKey } from "@/composables/assistant/pure";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantAnswerEnd from "./AssistantAnswerEnd.vue";

const query = (callId: string, stream: string, rows = 4): ContentBlock => ({
  type: "tool_call",
  tool: "SearchSQL",
  call_id: callId,
  stepState: "done",
  callArgs: { stream_name: stream, sql: `SELECT * FROM "${stream}"` },
  summary: { count: rows, took: 1 } as never,
  result: { hits: [], total: rows },
});

const message = (blocks: ContentBlock[]): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: blocks,
});

describe("AssistantAnswerEnd", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountEnd = (
    blocks: ContentBlock[],
    props: Record<string, unknown> = {},
    annotate?: (evidence: ReturnType<typeof fakeEvidence>) => void,
    isAdmin?: boolean,
  ) => {
    const evidence = fakeEvidence({ isAdmin });
    annotate?.(evidence);
    const wrapper = mount(AssistantAnswerEnd, {
      props: { message: message(blocks), turn: evidence.turn(), ...props },
      slots: { default: '<span data-test="facts">10:59</span>' },
      global: { plugins: [fakeRouter([])], provide: evidence.provide },
    });
    return { wrapper, ...evidence };
  };

  it("holds the answer's facts and actions, and nothing when it has none", () => {
    const { wrapper } = mountEnd([query("a", "default")]);
    expect(wrapper.get('[data-test="assistant-answer-end"] [data-test="facts"]').text()).toBe(
      "10:59",
    );
    const empty = mount(AssistantAnswerEnd, {
      props: { message: message([]) },
      global: { plugins: [fakeRouter([])] },
    });
    expect(empty.find('[data-test="assistant-answer-end"]').exists()).toBe(false);
  });

  it("offers the wider window before the facts after an empty default window, and only the click sends", async () => {
    const { wrapper, host, sid } = mountEnd([query("a", "default", 0)], {}, (evidence) =>
      evidence.store.annotate(evidence.sid, turnAnnotationKey("t1", "window"), {
        homeDefaultWindow: true,
      }),
    );
    const offer = wrapper.get('[data-test="assistant-rerun-wider"]');
    const facts = wrapper.get('[data-test="facts"]');
    expect(
      offer.element.compareDocumentPosition(facts.element) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(host.dispatch).not.toHaveBeenCalled();
    await offer.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(sid, { kind: "rerun_wider", turnId: "t1" });
  });

  it("explains unavailable citations under the facts, naming the stream the answer read", () => {
    const { wrapper } = mountEnd([query("a", "app_logs")], { unavailable: 2, readonly: true });
    expect(wrapper.get('[data-test="assistant-queries-no-access"]').text()).toContain(
      "2 citations unavailable: no access to app_logs",
    );
    expect(
      mountEnd([query("a", "app_logs")])
        .wrapper.find('[data-test="assistant-queries-no-access"]')
        .exists(),
    ).toBe(false);
  });

  it("offers Ask an admin to a member, never to an admin", () => {
    const member = mountEnd([query("a", "app_logs")], { unavailable: 1 }, undefined, false);
    const line = (wrapper: typeof member.wrapper) =>
      wrapper.get('[data-test="assistant-queries-no-access"]').text();
    expect(line(member.wrapper)).toContain("·");
    const admin = mountEnd([query("a", "app_logs")], { unavailable: 1 });
    expect(line(admin.wrapper)).toBe("1 citation unavailable: no access to app_logs");
  });
});
