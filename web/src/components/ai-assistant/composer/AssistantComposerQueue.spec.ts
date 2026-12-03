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

import AssistantComposerQueue from "./AssistantComposerQueue.vue";
import type { QueuedMessage } from "./useComposerQueue";

const item = (text: string): QueuedMessage => ({
  text,
  at: 1,
  snapshot: { text, chips: [], images: [], mentions: [], timeOverride: null },
});

function render(props: Partial<InstanceType<typeof AssistantComposerQueue>["$props"]> = {}) {
  return mount(AssistantComposerQueue, {
    props: { items: [item("one"), item("two")], held: false, sendable: false, ...props },
    attachTo: document.body,
  });
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AssistantComposerQueue", () => {
  it("labels the list with a short count and keeps the sentence for assistive tech", () => {
    const wrapper = render();
    expect(wrapper.get('[data-test="assistant-composer-queue-header"]').text()).toBe("Queued · 2");
    expect(wrapper.get('[data-test="assistant-composer-queue"]').attributes("aria-label")).toBe(
      "Queued · sent when this answer finishes",
    );
    expect(wrapper.findAll('[data-test="assistant-composer-queue-item"]')[0]!.text()).toBe("one");
  });

  it("offers Send now only on rows that can go, and names the row it sends", async () => {
    const wrapper = render({ canSendNow: (row: QueuedMessage) => row.text === "two" });
    const buttons = wrapper.findAll('[data-test="assistant-composer-queue-send-now"]');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.attributes("aria-label")).toBe("Send now");
    await buttons[0]!.trigger("click");
    expect(wrapper.emitted("send-now")).toEqual([[1]]);
  });

  it("has no Send now by default", () => {
    const wrapper = render();
    expect(wrapper.find('[data-test="assistant-composer-queue-send-now"]').exists()).toBe(false);
  });

  it("says a refused send was not sent, and only a stop as stopped", () => {
    const refused = render({
      held: true,
      items: [{ ...item("one"), held: true, heldBy: "refused" }],
    });
    expect(refused.get('[data-test="assistant-composer-queue"]').attributes("aria-label")).toBe(
      "Held · this message was not sent",
    );
    const stopped = render({ held: true, items: [{ ...item("one"), held: true }] });
    expect(stopped.get('[data-test="assistant-composer-queue"]').attributes("aria-label")).toBe(
      "Held · you stopped the answer",
    );
  });

  it("shows Held with Send n once nothing runs", () => {
    const wrapper = render({ held: true, sendable: true });
    expect(wrapper.get('[data-test="assistant-composer-queue-header"]').text()).toBe("Held · 2");
    expect(wrapper.get('[data-test="assistant-composer-queue-send"]').text()).toBe("Send 2");
  });
});
