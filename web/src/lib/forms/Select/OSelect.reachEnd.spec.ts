// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import OSelect from "./OSelect.vue";

// JSDOM has no layout, so the real virtualizer renders no rows; render them all.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options: any) =>
      computed(() => {
        const count = unref(options).count;
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 28,
              size: 28,
              end: (index + 1) * 28,
              lane: 0,
            })),
          getTotalSize: () => count * 28,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

const OPTIONS = Array.from({ length: 30 }, (_, i) => ({ label: `f${i}`, value: `f${i}` }));

describe("OSelect reach-end", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  const open = async () => {
    await wrapper.find("button").trigger("click");
    await flushPromises();
  };

  // JSDOM reports no layout, so the scroll geometry is set by hand.
  const scrollTo = (scrollTop: number, scrollHeight = 1000, clientHeight = 200) => {
    const list = document.body.querySelector<HTMLElement>('[role="listbox"]')!;
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: scrollHeight });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: clientHeight });
    list.scrollTop = scrollTop;
    list.dispatchEvent(new Event("scroll"));
  };

  const mountSelect = () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      attrs: { "data-test": "unit" },
      props: { options: OPTIONS, searchable: true },
    });
  };

  it("fires near the end of the list, not before", async () => {
    mountSelect();
    await open();
    scrollTo(100);
    expect(wrapper.emitted("reach-end")).toBeUndefined();
    scrollTo(760);
    expect(wrapper.emitted("reach-end")).toHaveLength(1);
  });

  it("fires once per list height, so further scrolling at the end adds no extra page", async () => {
    mountSelect();
    await open();
    scrollTo(760);
    scrollTo(800);
    expect(wrapper.emitted("reach-end")).toHaveLength(1);
    scrollTo(1560, 1800);
    expect(wrapper.emitted("reach-end")).toHaveLength(2);
  });

  it("fires again at the same height after the list is reopened", async () => {
    mountSelect();
    await open();
    scrollTo(760);
    await wrapper.find("button").trigger("click");
    await flushPromises();
    await open();
    scrollTo(760);
    expect(wrapper.emitted("reach-end")).toHaveLength(2);
  });
});
