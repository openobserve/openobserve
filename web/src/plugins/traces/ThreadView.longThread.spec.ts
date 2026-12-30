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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { createStore } from "vuex";
import i18n from "@/locales";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import ThreadView from "./ThreadView.vue";

const START_NS = 1_700_000_000_000_000_000;
const message = (role: string, content: string) => JSON.stringify([{ role, content }]);
const RESULT = JSON.stringify(
  Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field${i}`, i])),
);

function llm(trace: string, span: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    trace_id: trace,
    span_id: span,
    gen_ai_operation_name: "chat",
    gen_ai_input_messages: message("user", `Question of ${trace}`),
    gen_ai_output_messages: message("assistant", `Answer **${span}**`),
    gen_ai_response_model: "model-a",
    gen_ai_usage_total_tokens: 100,
    start_time: START_NS + at * 1_000_000,
    end_time: START_NS + at * 1_000_000 + 500_000,
    duration: 500,
    span_status: "UNSET",
    ...extra,
  };
}
function tool(trace: string, span: string, at: number) {
  return {
    ...llm(trace, span, at),
    gen_ai_operation_name: "execute_tool",
    gen_ai_tool_name: "lookup",
    gen_ai_input_messages: '{"q":"x"}',
    gen_ai_output_messages: RESULT,
  };
}

describe("ThreadView with many turns", () => {
  let wrapper: VueWrapper;
  let observer: ReturnType<typeof installFakeIntersectionObserver>;

  beforeEach(() => {
    observer = installFakeIntersectionObserver();
  });
  afterEach(() => {
    wrapper.unmount();
    observer.restore();
    vi.restoreAllMocks();
  });

  function show(spans: unknown[], props: Record<string, unknown> = {}) {
    wrapper = mount(ThreadView, {
      props: { spans, ...props },
      attachTo: document.body,
      global: {
        plugins: [i18n, createStore({ state: { theme: "light", timezone: "UTC" } })],
        stubs: { OTooltip: true },
      },
    });
  }
  const testId = (id: string) => wrapper.find(`[data-test="${id}"]`);
  const turnAt = (index: number) => wrapper.findAll<HTMLElement>(".thread-turn")[index];
  const isFull = (index: number) => turnAt(index).find(".markdown-body").exists();
  const fullTurns = () => wrapper.findAll(".thread-turn .markdown-body").length;
  const move = async (index: number, near: boolean) => {
    observer.setVisible(turnAt(index).element, near);
    await nextTick();
  };
  const longThread = () =>
    Array.from({ length: 60 }, (_, i) => [
      llm("t1", `llm-${i}`, i * 10),
      tool("t1", `tool-${i}`, i * 10 + 5),
    ]).flat();

  const press = async (init: KeyboardEventInit, taken = false) => {
    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    if (taken) event.preventDefault();
    document.body.dispatchEvent(event);
    await nextTick();
    return event;
  };
  /** Shows a thread whose scroller is at this place in the window. */
  const showAt = (top: number, height: number, spans = longThread()) => {
    show(spans);
    vi.spyOn(wrapper.find(".thread-scroll-body").element, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, top, 800, height),
    );
  };

  it("mounts every turn, but only the first ones and the last with their full content", async () => {
    show(longThread());
    expect(wrapper.findAll(".thread-turn")).toHaveLength(60);
    expect(fullTurns()).toBe(7);
    expect(isFull(0)).toBe(true);
    expect(isFull(59)).toBe(true);
  });

  it("shows an answer up to its first markup at once, and all of its start after the first paint", async () => {
    show(longThread());
    const preview = () => turnAt(40).find('[data-test="thread-turn-preview"]').text();
    expect(preview()).toBe("Answer");
    await vi.waitFor(() => expect(preview()).toBe("Answer llm-40"));
  });

  it("fills a turn when it comes near, and leaves it as it is from then on", async () => {
    show(longThread());
    await move(40, false);
    expect(isFull(40)).toBe(false);
    await move(40, true);
    expect(isFull(40)).toBe(true);
    expect(isFull(41)).toBe(false);
    await testId("thread-tool-toggle-tool-40").trigger("click");
    await move(40, false);
    expect(isFull(40)).toBe(true);
    expect(testId("thread-tool-toggle-tool-40").attributes("aria-expanded")).toBe("false");
  });

  it("fills the turns on both sides of the focus, so Tab reaches them in either direction", async () => {
    show(longThread());
    await nextTick();
    const focusIn = async (index: number) => {
      turnAt(index).find<HTMLElement>(".thread-turn__view-span").element.focus();
      await nextTick();
    };
    await focusIn(59);
    expect([57, 58].map(isFull)).toEqual([false, true]);
    await focusIn(58);
    expect([56, 57].map(isFull)).toEqual([false, true]);
    await focusIn(5);
    expect([6, 7].map(isFull)).toEqual([true, false]);
  });

  it("fills a turn that came in beside the focus before Tab moves on", async () => {
    const spans = longThread();
    showAt(100, 500, [...spans.slice(0, 12), ...spans.slice(14)]);
    await nextTick();
    turnAt(5).find<HTMLElement>(".thread-turn__view-span").element.focus();
    await wrapper.setProps({ spans });
    expect(isFull(6)).toBe(false);
    await press({ key: "Tab" });
    expect(isFull(6)).toBe(true);
  });

  it("fills nothing for a focus outside the thread, whatever its scroller holds", async () => {
    const page = document.body.appendChild(document.createElement("div"));
    const button = page.appendChild(document.createElement("button"));
    show(longThread(), { scroller: page });
    page.appendChild(wrapper.element);
    vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
    await nextTick();
    button.focus();
    for (let i = 0; i < 20; i++) await press({ key: "Tab" });
    expect(fullTurns()).toBe(7);
    page.remove();
  });

  it("fills the new last turn when the thread grows or gets shorter", async () => {
    const spans = longThread();
    show(spans.slice(0, 40));
    expect(isFull(19)).toBe(true);
    await wrapper.setProps({ spans });
    expect([19, 20, 59].map(isFull)).toEqual([true, false, true]);
    await wrapper.setProps({ spans: spans.slice(0, 60) });
    expect([28, 29].map(isFull)).toEqual([false, true]);
  });

  it("holds a turn's answer once, under the same label, before and after it is filled", async () => {
    show(longThread());
    await nextTick();
    const labels = () =>
      turnAt(40)
        .findAll(".sr-only")
        .map((label) => label.text());
    const answers = () =>
      turnAt(40)
        .text()
        .match(/llm-40/g);
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(labels()).toEqual(["Assistant"]);
    await move(40, true);
    expect(isFull(40)).toBe(true);
    expect(labels()).toEqual(["Assistant"]);
    expect(answers()).toHaveLength(1);
    expect(wrapper.findAll("[aria-live], [role=status], [role=log]")).toHaveLength(0);
  });

  it("gives a turn without an answer the same model name before and after it is filled", async () => {
    const spans = longThread();
    const span = spans.find((s: any) => s.span_id === "llm-40") as Record<string, unknown>;
    Object.assign(span, { gen_ai_output_messages: "", gen_ai_response_model: " " });
    show(spans);
    await nextTick();
    expect(turnAt(40).get('[data-test="thread-turn-preview"]').text()).toBe("unknown");
    await move(40, true);
    expect(turnAt(40).get(".thread-metric--model").text()).toBe("unknown");
  });

  it("looks ahead in the element that scrolls: its own body, or the one its host names", async () => {
    show(longThread());
    await nextTick();
    const isRoot = (root: Element) => (options: IntersectionObserverInit) =>
      options.root === root && options.rootMargin === "1000px 0px";
    const body = wrapper.find(".thread-scroll-body").element;
    observer.setVisible(turnAt(40).element, true, isRoot(body));
    await nextTick();
    expect(isFull(40)).toBe(true);

    const page = document.createElement("div");
    await wrapper.setProps({ scroller: page });
    observer.setVisible(turnAt(41).element, true, isRoot(body));
    await nextTick();
    expect(isFull(41)).toBe(false);
    observer.setVisible(turnAt(41).element, true, isRoot(page));
    await nextTick();
    expect(isFull(41)).toBe(true);
  });

  describe("a copy", () => {
    /** Not async: the browser reads the selection as soon as the event ends. */
    const copy = (from: Node, to: Node, taken = false) => {
      document.getSelection()!.setBaseAndExtent(from, 0, to, to.childNodes.length);
      const event = new Event("copy", { bubbles: true, cancelable: true });
      if (taken) event.preventDefault();
      document.body.dispatchEvent(event);
      return event;
    };

    it("fills the turns inside the selection first, and keeps both of its ends", () => {
      show(longThread());
      const event = copy(turnAt(3).element, turnAt(30).element);
      expect(event.defaultPrevented).toBe(false);
      expect([3, 6, 29].map(isFull)).toEqual([true, true, true]);
      expect([30, 31, 58].map(isFull)).toEqual([false, false, false]);
      expect(document.getSelection()!.toString()).toContain("field0");
      expect(turnAt(30).element.contains(document.getSelection()!.focusNode)).toBe(true);
    });

    it("fills every turn for the whole page", () => {
      show(longThread());
      copy(document.body, document.body);
      expect(fullTurns()).toBe(60);
    });

    it("fills nothing for a selection elsewhere, or a copy that another part of the page took", () => {
      show(longThread());
      copy(turnAt(0).element, turnAt(2).element);
      copy(document.body, document.body, true);
      expect(fullTurns()).toBe(7);
    });
  });

  it("names each trace's first turn by its number in the session", () => {
    const spans = [llm("t1", "a", 0), llm("t1", "b", 10), llm("t2", "c", 20)];
    show(spans, { turnNumbers: new Map([["t2", 7]]) });
    expect(wrapper.findAll(".thread-turn").map((turn) => turn.attributes("id"))).toEqual([
      undefined,
      undefined,
      "pretty-turn-7",
    ]);
  });

  it("fills every turn before the browser prints", async () => {
    show(longThread());
    window.dispatchEvent(new Event("beforeprint"));
    await nextTick();
    expect(fullTurns()).toBe(60);
  });

  describe("when the browser's find opens", () => {
    it.each([{ ctrlKey: true }, { metaKey: true }])("fills every turn on %o", async (modifier) => {
      showAt(100, 500);
      const event = await press({ key: "f", ...modifier });
      expect(fullTurns()).toBe(60);
      expect(event.defaultPrevented).toBe(false);
    });

    it("fills turns that arrive later too, because the find bar can still be open", async () => {
      const spans = longThread();
      showAt(100, 500, spans.slice(0, 80));
      await press({ key: "f", ctrlKey: true });
      await wrapper.setProps({ spans });
      expect(fullTurns()).toBe(60);
    });

    it("fills every turn of a thread that its host shows again while the find bar can be open", async () => {
      showAt(100, 500);
      await press({ key: "f", ctrlKey: true });
      expect(wrapper.emitted("update:findOpened")).toEqual([[true]]);
      wrapper.unmount();
      show(longThread(), { findOpened: true });
      await nextTick();
      expect(fullTurns()).toBe(60);
    });

    it("fills nothing while the thread is not on screen", async () => {
      showAt(5000, 500);
      await press({ key: "f", ctrlKey: true });
      expect(fullTurns()).toBe(7);
    });

    it("fills nothing for a plain f or a find that another part of the page took", async () => {
      showAt(100, 500);
      await press({ key: "f" });
      await press({ key: "f", ctrlKey: true }, true);
      expect(fullTurns()).toBe(7);
    });
  });

  it("opens a long message only in its own trace when two traces share a span id", async () => {
    const long = message("assistant", "word ".repeat(200));
    show(
      ["t1", "t2"].map((t, i) => llm(t, "same", i * 10, { gen_ai_output_messages: long })),
      { clampMessages: true },
    );
    const buttons = () =>
      wrapper.findAll('[data-test="thread-more-a-same-0"]').map((b) => b.text());
    await wrapper.find('[data-test="thread-more-a-same-0"]').trigger("click");
    expect(buttons()).toEqual(["Show less", "Show more"]);
  });

  it("gives each trace its own cache use when two traces share a span id", () => {
    show(
      [10, 20].map((read, i) =>
        llm(`t${i}`, "same", i * 10, { gen_ai_usage_cache_read_input_tokens: read }),
      ),
    );
    const read = wrapper
      .findAllComponents({ name: "LLMCacheChip" })
      .map((chip) => chip.props("cache").readTokens);
    expect(read).toEqual([10, 20]);
  });
});
