// Copyright 2026 OpenObserve Inc.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";
import AiRefreshControls from "./AiRefreshControls.vue";
import { resetManager, useShortcuts } from "@/lib/vue-shortcut-manager";

const mountControls = (props: Record<string, unknown>) =>
  mount(AiRefreshControls, {
    props: { dataTest: "page", isLoading: false, ...props },
  });

describe("AiRefreshControls", () => {
  it("is one outline refresh button that carries the age, swapped for Cancel while loading", async () => {
    const w = mountControls({ lastRunAt: Date.now() - 8_000 });
    const btn = () => w.find('[data-test="page-refresh-btn"]');
    expect(w.find('[data-test="page-last-refreshed"]').exists()).toBe(false);
    expect(btn().attributes("data-o2-variant")).toBe("outline");
    expect(btn().text()).toContain("8s ago");
    await btn().trigger("click");
    expect(w.emitted("refresh")).toHaveLength(1);

    await w.setProps({ isLoading: true });
    expect(btn().text()).toContain("Cancel");
    expect(btn().attributes("disabled")).toBeUndefined();
    await btn().trigger("click");
    expect(w.emitted("cancel")).toHaveLength(1);
    expect(w.emitted("refresh")).toHaveLength(1);
  });

  it("shows no age before the first load", () => {
    const w = mountControls({});
    expect(w.find('[data-test="page-refresh-btn"]').text()).not.toMatch(/ago|just now/i);
  });

  it("without Cancel stays the refresh button and ignores clicks while loading", async () => {
    const w = mountControls({ cancellable: false, isLoading: true, lastRunAt: null });
    const btn = w.find('[data-test="page-refresh-btn"]');
    expect(btn.text()).not.toContain("Cancel");
    await btn.trigger("click");
    expect(w.emitted("refresh")).toBeUndefined();
    await w.setProps({ isLoading: false });
    await w.find('[data-test="page-refresh-btn"]').trigger("click");
    expect(w.emitted("refresh")).toHaveLength(1);
  });

  it("matches the date picker's height in a page header", async () => {
    const w = mountControls({ size: "header", lastRunAt: Date.now() });
    expect(w.find('[data-test="page-refresh-btn"]').classes()).toContain("h-8.5!");
    await w.setProps({ isLoading: true });
    expect(w.find('[data-test="page-refresh-btn"]').classes()).toContain("h-8.5!");
  });

  // Page header: Dashboards' primary Refresh; toolbars and drawers keep the refresh-with-age button.
  it("is the primary Refresh in a page header and the outline age button everywhere else", () => {
    const variant = (props: Record<string, unknown>) =>
      mountControls({ lastRunAt: Date.now(), ...props })
        .find('[data-test="page-refresh-btn"]')
        .attributes("data-o2-variant");
    expect(variant({ size: "header" })).toBe("primary");
    expect(variant({ size: "header", inDrawer: true })).toBe("outline");
    expect(variant({})).toBe("outline");
  });

  it("keeps one width before the first load, with an age and as Cancel", async () => {
    const w = mountControls({ lastRunAt: null });
    const cls = () => w.find('[data-test="page-refresh-btn"]').classes();
    expect(cls()).toContain("md:min-w-26");
    await w.setProps({ isLoading: true });
    expect(w.find('[data-test="page-refresh-btn"]').text()).toContain("Cancel");
    expect(cls()).toContain("md:min-w-26");
    await w.setProps({ isLoading: false, lastRunAt: Date.now() });
    expect(cls()).toContain("md:min-w-26");
  });

  it("keeps keyboard focus on the control when Refresh turns into Cancel and back", async () => {
    const w = mount(AiRefreshControls, {
      props: { dataTest: "page", isLoading: false, lastRunAt: Date.now() },
      attachTo: document.body,
    });
    const btn = () => w.find<HTMLButtonElement>('[data-test="page-refresh-btn"]').element;
    btn().focus();
    await w.setProps({ isLoading: true });
    await nextTick();
    expect(document.activeElement).toBe(btn());
    await w.setProps({ isLoading: false });
    await nextTick();
    expect(document.activeElement).toBe(btn());
    w.unmount();
  });

  describe("R inside a detail drawer", () => {
    afterEach(() => resetManager());

    const press = (target: EventTarget = document.body) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));

    const mountPage = (onPageRefresh: () => void) =>
      mount(
        defineComponent({
          props: { drawerOpen: { type: Boolean, default: false } },
          emits: ["drawerRefresh"],
          setup(props, { emit }) {
            useShortcuts([{ id: "aiPageRefresh", handler: onPageRefresh }]);
            return () =>
              props.drawerOpen
                ? h("div", { role: "dialog" }, [
                    h(AiRefreshControls, {
                      dataTest: "drawer",
                      isLoading: false,
                      inDrawer: true,
                      onRefresh: () => emit("drawerRefresh"),
                    }),
                    h("input", { "data-test": "drawer-input" }),
                  ])
                : null;
          },
        }),
        { attachTo: document.body },
      );

    it("refreshes the open drawer instead of the page, and the page again once it closes", async () => {
      const onPageRefresh = vi.fn();
      const w = mountPage(onPageRefresh);
      press();
      expect(onPageRefresh).toHaveBeenCalledTimes(1);

      await w.setProps({ drawerOpen: true });
      press(w.find('[data-test="drawer-refresh-btn"]').element);
      expect(w.emitted("drawerRefresh")).toHaveLength(1);
      expect(onPageRefresh).toHaveBeenCalledTimes(1);

      await w.setProps({ drawerOpen: false });
      press();
      expect(onPageRefresh).toHaveBeenCalledTimes(2);
      expect(w.emitted("drawerRefresh")).toHaveLength(1);
      w.unmount();
    });

    it("leaves R to a field the user is typing in", async () => {
      const onPageRefresh = vi.fn();
      const w = mountPage(onPageRefresh);
      await w.setProps({ drawerOpen: true });
      const input = w.find<HTMLInputElement>('[data-test="drawer-input"]').element;
      input.focus();
      press(input);
      expect(w.emitted("drawerRefresh")).toBeUndefined();
      expect(onPageRefresh).not.toHaveBeenCalled();
      w.unmount();
    });

    it("shows the R shortcut on the drawer's refresh tooltip", () => {
      const w = mountControls({ inDrawer: true });
      expect(
        w.findComponent({ name: "ORefreshButton" }).findComponent({ name: "OTooltip" }).props(),
      ).toMatchObject({ shortcutId: "aiDrawerRefresh" });
    });
  });
});
