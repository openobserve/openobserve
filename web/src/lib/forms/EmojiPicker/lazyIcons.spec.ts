// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount as mountHost } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { h, type Component } from "vue";

import { lazyIcons } from "./lazyIcons";

const icons: Record<"a" | "b", Component> = {
  a: () => h("svg", { id: "a" }),
  b: () => h("svg", { id: "b" }),
};
// A failed load reaches the app's error handler; the retry is what these tests read.
const mount = (icon: Component, attrs = {}) =>
  mountHost(() => h("div", [h(icon, attrs)]), {
    global: { config: { errorHandler: () => {}, warnHandler: () => {} } },
  });

describe("lazyIcons", () => {
  it("loads the chunk once for all its icons, and only when one renders", async () => {
    const load = vi.fn(async () => icons);
    const icon = lazyIcons(load);
    const [A, B] = [icon("a"), icon("b")];
    expect(load).not.toHaveBeenCalled();
    const a = mount(A);
    const b = mount(B);
    await flushPromises();
    expect(load).toHaveBeenCalledTimes(1);
    expect([a.find("#a").exists(), b.find("#b").exists()]).toEqual([true, true]);
  });

  it("keeps the icon's box while the chunk loads", async () => {
    const icon = lazyIcons(async () => icons);
    const wrapper = mount(icon("a"), { class: "size-4" });
    expect(wrapper.find("svg.size-4").exists()).toBe(true);
    expect(wrapper.find("#a").exists()).toBe(false);
    await flushPromises();
    expect(wrapper.find("svg.size-4#a").exists()).toBe(true);
  });

  it("asks again after a failed load, for the same icon and for another", async () => {
    const load = vi.fn(async () => icons).mockRejectedValueOnce(new Error("offline"));
    const icon = lazyIcons(load);
    const [A, B] = [icon("a"), icon("b")];
    const failed = mount(A);
    await flushPromises();
    expect(failed.find("#a").exists()).toBe(false);

    const again = mount(A);
    const other = mount(B);
    await flushPromises();
    expect(load).toHaveBeenCalledTimes(2);
    expect([again.find("#a").exists(), other.find("#b").exists()]).toEqual([true, true]);
  });
});
