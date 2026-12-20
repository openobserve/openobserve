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
import { afterEach, describe, expect, it } from "vitest";

import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import AssistantTurnCredits from "./AssistantTurnCredits.vue";
import AssistantTurnFooter from "./AssistantTurnFooter.vue";

const answer = (footer: ContentBlock["footer"] = {}): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: [
    { type: "text", text: "x" },
    { type: "footer", footer },
  ],
});

describe("AssistantTurnFooter", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountFooter = (
    message: ChatMessage,
    turn: Record<string, unknown> = {},
    creditMode?: "free" | "exhausted" | "pay_as_you_go",
  ) => {
    const evidence = fakeEvidence(creditMode ? { creditMode } : {});
    return mount(AssistantTurnFooter, {
      props: { message, turn: evidence.turn(turn) },
      global: { provide: evidence.provide },
    });
  };

  it("draws nothing on an ordinary finished answer: the answer's own lines say it all", () => {
    expect(mountFooter(answer()).find('[data-test="assistant-turn-footer"]').exists()).toBe(false);
  });

  it("says an answer was not saved", () => {
    const wrapper = mountFooter(answer(), { outcome: "done_not_saved" });
    expect(wrapper.get('[data-test="assistant-turn-footer-not-saved"]').text()).toBe("not saved");
  });

  it("is absent while the turn runs", () => {
    const wrapper = mountFooter(answer(), { outcome: "live" }, "pay_as_you_go");
    expect(wrapper.find('[data-test="assistant-turn-footer"]').exists()).toBe(false);
  });
});

describe("AssistantTurnCredits", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountCredits = (
    message: ChatMessage,
    turn: Record<string, unknown> = {},
    creditMode: "free" | "exhausted" | "pay_as_you_go" | undefined = "pay_as_you_go",
    readonly = false,
  ) => {
    const evidence = fakeEvidence(creditMode ? { creditMode } : {});
    return mount(AssistantTurnCredits, {
      props: { message, turn: evidence.turn(turn), readonly },
      global: { provide: evidence.provide },
      attachTo: document.body,
    });
  };
  const chip = '[data-test="assistant-turn-footer-credits"]';

  it("states the credit on Cloud, 1 until the server counts one", () => {
    expect(mountCredits(answer()).get(chip).text()).toBe("1 credit");
    expect(
      mountCredits(answer({ usage: { credits: 3 } }))
        .get(chip)
        .text(),
    ).toBe("3 credits");
  });

  it("calls them included on the free plan", () => {
    expect(mountCredits(answer(), {}, "free").get(chip).text()).toBe("1 included credit");
  });

  it("says a refund only on a stopped or failed turn the server counted as 0", () => {
    const free = answer({ usage: { credits: 0 } });
    expect(mountCredits(free, { outcome: "stopped" }).text()).toBe("0 credits · refunded");
    expect(mountCredits(free, { outcome: "failed" }).text()).toBe("0 credits · refunded");
    expect(mountCredits(free).text()).toBe("0 credits");
  });

  it("is absent without a credit mode, on a shared page and while the turn runs", () => {
    const evidence = fakeEvidence();
    const plain = mount(AssistantTurnCredits, {
      props: { message: answer(), turn: evidence.turn() },
      global: { provide: evidence.provide },
    });
    expect(plain.find(chip).exists()).toBe(false);
    expect(mountCredits(answer(), {}, "free", true).find(chip).exists()).toBe(false);
    expect(mountCredits(answer(), { outcome: "live" }).find(chip).exists()).toBe(false);
  });

  it("explains the count and never states tokens", async () => {
    const wrapper = mountCredits(answer({ usage: { credits: 1 } }));
    await wrapper.get(chip).trigger("click");
    await flushPromises();
    expect(document.body.textContent).toContain("Credits are counted when a request is accepted.");
    expect(document.body.textContent).not.toMatch(/token|model call/i);
  });

  it("hides with the actions on an older answer", () => {
    const row = '[data-test="assistant-turn-credits"]';
    expect(mountCredits(answer()).get(row).classes()).not.toContain("opacity-0");
    expect(mountCredits(answer(), { isLast: false }).get(row).classes()).toContain("opacity-0");
  });
});
