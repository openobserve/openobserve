// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { h } from "vue";
import AlertSectionScroll from "./AlertSectionScroll.vue";

const tops: Record<string, number> = { one: 0, two: 400, three: 800 };

const rect = (top: number) =>
  ({ top, bottom: top + 300, left: 0, right: 0, height: 300 }) as DOMRect;

describe("AlertSectionScroll", () => {
  let wrapper: VueWrapper | null = null;
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  const mountScroll = (scrollTop = 0) => {
    wrapper = mount(AlertSectionScroll, {
      attachTo: document.body,
      slots: {
        default: () =>
          Object.keys(tops).map((id) => h("section", { "data-snap-section": id, id }, id)),
      },
    });
    const root = wrapper.find('[data-test="alert-section-scroll"]').element as HTMLElement;
    for (const [id, top] of Object.entries(tops)) {
      root.querySelector<HTMLElement>(`#${id}`)!.getBoundingClientRect = () =>
        rect(top - scrollTop);
    }
    const three = root.querySelector<HTMLElement>("#three")!;
    const scrollIntoView = vi.fn();
    three.scrollIntoView = scrollIntoView;
    return {
      root,
      three,
      scrollIntoView,
      vm: wrapper.vm as unknown as InstanceType<typeof AlertSectionScroll>,
    };
  };

  it("scrolls a section's start to the top on request", () => {
    const { vm, scrollIntoView } = mountScroll();
    vm.scrollToSection("three");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
  });

  it("under reduced motion jumps instantly", () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({ matches: query.includes("reduce") }) as MediaQueryList) as typeof window.matchMedia;
    try {
      const { vm, scrollIntoView } = mountScroll();
      vm.scrollToSection("three");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "instant" });
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("moves focus to the section's heading without scrolling again", () => {
    const { vm, three, scrollIntoView } = mountScroll();
    const heading = document.createElement("h2");
    heading.setAttribute("data-snap-heading", "");
    heading.tabIndex = -1;
    const focus = vi.spyOn(heading, "focus");
    three.appendChild(heading);
    vm.scrollToSection("three");
    expect(document.activeElement).toBe(heading);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("reports the section in view as the user scrolls", async () => {
    const { root } = mountScroll(400);
    root.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    const emitted = wrapper!.emitted("update:active") ?? [];
    expect(emitted[emitted.length - 1]).toEqual(["two"]);
  });

  it("centres a revealed element instantly", () => {
    const { vm, three } = mountScroll();
    const inner = document.createElement("input");
    three.appendChild(inner);
    inner.scrollIntoView = vi.fn();
    vm.revealElement(inner);
    expect(inner.scrollIntoView).toHaveBeenCalledWith({ behavior: "instant", block: "center" });
  });

  it("ignores an element outside the scroller", () => {
    const { vm } = mountScroll();
    const outside = document.createElement("div");
    outside.scrollIntoView = vi.fn();
    vm.revealElement(outside);
    expect(outside.scrollIntoView).not.toHaveBeenCalled();
  });
});
