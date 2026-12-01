// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import OSelect from "./OSelect.vue";
import type { SelectOption } from "./OSelect.types";
import { raw } from "@/types/i18n";

// JSDOM has no layout: render every row, sized and placed by the real estimateSize.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options: any) =>
      computed(() => {
        const { count, estimateSize } = unref(options);
        const sizes = Array.from({ length: count }, (_, i) => estimateSize(i));
        const starts = sizes.map((_, i) => sizes.slice(0, i).reduce((a, b) => a + b, 0));
        return {
          getVirtualItems: () =>
            sizes.map((size, index) => ({
              index,
              key: index,
              start: starts[index],
              size,
              end: starts[index] + size,
              lane: 0,
            })),
          getTotalSize: () => sizes.reduce((a, b) => a + b, 0),
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

const OPTIONS: SelectOption[] = [
  { label: raw("Suggested"), header: true },
  { label: raw("default"), value: "default" },
  { label: raw("k8s"), value: "k8s", subLabel: raw("Kubernetes logs") },
  { label: raw("Internal"), header: true, headerCount: raw("1") },
  { label: raw("_rumdata"), value: "_rumdata" },
];

describe("OSelect row size and group header class", () => {
  let wrapper: VueWrapper;

  afterEach(() => wrapper?.unmount());

  const open = async (props: Record<string, unknown> = {}) => {
    wrapper = mount(OSelect, { attachTo: document.body, props: { options: OPTIONS, ...props } });
    await wrapper.find("button").trigger("click");
    await flushPromises();
  };
  const rows = () => Array.from(document.body.querySelectorAll<HTMLElement>("[data-vrow]"));
  const heights = () => rows().map((r) => r.style.height);
  const tops = () => rows().map((r) => r.style.transform);
  const plainHeader = () => rows()[0].firstElementChild as HTMLElement;
  const richHeader = () => rows()[3].firstElementChild as HTMLElement;

  it("keeps the built-in sizes and header classes when the props are unset", async () => {
    await open();
    expect(heights()).toEqual(["28px", "28px", "56px", "32px", "28px"]);
    expect(plainHeader().className).toBe(
      "text-select-item-text flex h-full w-full px-3 py-1 text-xs font-bold select-none bg-select-content-bg pointer-events-none",
    );
    expect(richHeader().className).not.toContain("band");
  });

  it("sizes every row with a number optionSize", async () => {
    await open({ optionSize: 40 });
    expect(heights()).toEqual(["40px", "40px", "40px", "40px", "40px"]);
    expect(tops()[4]).toBe("translateY(160px)");
  });

  it("sizes each row from its option with a function optionSize", async () => {
    await open({ optionSize: (o: SelectOption) => (o.header ? 28 : 48) });
    expect(heights()).toEqual(["28px", "48px", "48px", "28px", "48px"]);
    expect(tops()).toEqual([
      "translateY(0px)",
      "translateY(28px)",
      "translateY(76px)",
      "translateY(124px)",
      "translateY(152px)",
    ]);
  });

  it("appends groupHeaderClass to plain and count headers only", async () => {
    await open({ groupHeaderClass: "band" });
    expect(plainHeader().classList).toContain("band");
    expect(plainHeader().classList).toContain("font-bold");
    expect(richHeader().classList).toContain("band");
    expect(document.body.querySelectorAll(".band")).toHaveLength(2);
  });
});
