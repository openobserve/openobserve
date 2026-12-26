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

import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, KeepAlive, nextTick, ref, type Component } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import ODialog from "./Dialog/ODialog.vue";
import ODrawer from "./Drawer/ODrawer.vue";
import { DialogRoot } from "reka-ui";
import OContextMenu from "./ContextMenu/OContextMenu.vue";
import ODropdown from "./Dropdown/ODropdown.vue";
import OPopover from "./Popover/OPopover.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { raw } from "@/types/i18n";

const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await nextTick();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe.each([
  ["ODialog", ODialog, "o-dialog-close-btn"],
  ["ODrawer", ODrawer, "o-drawer-close-btn"],
] as [string, Component, string][])("%s in a kept-alive view", (_name, Overlay, closeId) => {
  let wrapper: VueWrapper | null = null;
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("hides while its view is away and comes back open, without reporting a close", async () => {
    const shown = ref(true);
    const onOpen = vi.fn();
    const View = defineComponent({
      name: "KeptView",
      setup: () => () =>
        h(
          Overlay,
          { open: true, title: "Kept", "onUpdate:open": onOpen },
          { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
        ),
    });
    wrapper = mount(
      defineComponent({ setup: () => () => h(KeepAlive, null, shown.value ? [h(View)] : []) }),
      { attachTo: document.body },
    );
    await settle();
    const body = () => document.querySelector('[data-test="kept-overlay-body"]');
    expect(body()).not.toBeNull();
    shown.value = false;
    await settle();
    expect(body()).toBeNull();
    shown.value = true;
    await settle();
    expect(body()).not.toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("re-attaches its scroll shadow to the body that remounts on return (F3)", async () => {
    const shown = ref(true);
    const View = defineComponent({
      name: "KeptView",
      setup: () => () =>
        h(
          Overlay,
          { open: true, title: "Kept" },
          { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
        ),
    });
    wrapper = mount(
      defineComponent({ setup: () => () => h(KeepAlive, null, shown.value ? [h(View)] : []) }),
      { attachTo: document.body },
    );
    await settle();
    const add = vi.spyOn(HTMLElement.prototype, "addEventListener");
    const remove = vi.spyOn(HTMLElement.prototype, "removeEventListener");
    const scrollOn = (spy: typeof add, el: Element | null) =>
      spy.mock.calls.some(
        (c, i) => c[0] === "scroll" && !!el && (spy.mock.contexts[i] as Element).contains(el),
      );
    try {
      const before = document.querySelector('[data-test="kept-overlay-body"]');
      shown.value = false;
      await settle();
      expect(scrollOn(remove, before)).toBe(true);
      shown.value = true;
      await settle();
      const after = document.querySelector('[data-test="kept-overlay-body"]');
      expect(after).not.toBeNull();
      expect(scrollOn(add, after)).toBe(true);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  const body = () => document.querySelector('[data-test="kept-overlay-body"]');
  const overlay = (open: () => boolean, onOpen: (v: boolean) => void) =>
    defineComponent({
      name: "Host",
      setup: () => () =>
        h(
          Overlay,
          { open: open(), title: "Kept", "onUpdate:open": onOpen },
          { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
        ),
    });

  it("outside keep-alive opens, closes and reports a close exactly as before", async () => {
    const open = ref(true);
    const onOpen = vi.fn((v: boolean) => (open.value = v));
    wrapper = mount(
      overlay(() => open.value, onOpen),
      { attachTo: document.body },
    );
    await settle();
    expect(body()).not.toBeNull();
    document.querySelector<HTMLButtonElement>(`[data-test="${closeId}"]`)!.click();
    await settle();
    expect(onOpen).toHaveBeenCalledWith(false);
    expect(body()).toBeNull();
    open.value = true;
    await settle();
    expect(body()).not.toBeNull();
    // reka's root sees exactly the open state it saw before, so focus and dismissal are reka's as before.
    expect(wrapper.findComponent(DialogRoot).props("open")).toBe(true);
    open.value = false;
    await settle();
    expect(wrapper.findComponent(DialogRoot).props("open")).toBe(false);
  });

  it("in an active kept-alive view, the close button still closes and reports it", async () => {
    const open = ref(true);
    const onOpen = vi.fn((v: boolean) => (open.value = v));
    const Host = overlay(() => open.value, onOpen);
    wrapper = mount(defineComponent({ setup: () => () => h(KeepAlive, null, [h(Host)]) }), {
      attachTo: document.body,
    });
    await settle();
    expect(body()).not.toBeNull();
    document.querySelector<HTMLButtonElement>(`[data-test="${closeId}"]`)!.click();
    await settle();
    expect(onOpen).toHaveBeenCalledWith(false);
    expect(body()).toBeNull();
  });
});

describe.each([
  ["ODialog", ODialog, "o-dialog-close-btn"],
  ["ODrawer", ODrawer, "o-drawer-close-btn"],
] as [string, Component, string][])(
  "%s while its kept-alive view is away",
  (_name, Overlay, closeId) => {
    let wrapper: VueWrapper | null = null;
    afterEach(() => {
      wrapper?.unmount();
      wrapper = null;
      document.body.innerHTML = "";
    });

    const mountKept = (shown: { value: boolean }, open: { value: boolean }) => {
      const View = defineComponent({
        name: "KeptView",
        setup: () => () =>
          h("div", [
            h(
              "button",
              { "data-test": "kept-trigger", onClick: () => (open.value = true) },
              "Open",
            ),
            h(
              Overlay,
              {
                open: open.value,
                title: "Kept",
                "onUpdate:open": (v: boolean) => (open.value = v),
              },
              { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
            ),
          ]),
      });
      return mount(
        defineComponent({ setup: () => () => h(KeepAlive, null, shown.value ? [h(View)] : []) }),
        { attachTo: document.body },
      );
    };

    it("stops intercepting focus events on the page that replaced it", async () => {
      const shown = ref(true);
      const open = ref(true);
      wrapper = mountKept(shown, open);
      await settle();
      shown.value = false;
      await settle();
      const popper = document.createElement("div");
      popper.setAttribute("data-reka-popper-content-wrapper", "");
      const input = document.createElement("input");
      popper.appendChild(input);
      document.body.appendChild(popper);
      const seen = vi.fn();
      document.addEventListener("focusin", seen);
      try {
        input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        expect(seen).toHaveBeenCalled();
      } finally {
        document.removeEventListener("focusin", seen);
      }
    });

    it("returns focus to the original trigger when closed after a round trip", async () => {
      const shown = ref(true);
      const open = ref(false);
      wrapper = mountKept(shown, open);
      await settle();
      const trigger = document.querySelector<HTMLButtonElement>('[data-test="kept-trigger"]')!;
      trigger.focus();
      trigger.click();
      await settle();
      expect(document.querySelector('[data-test="kept-overlay-body"]')).not.toBeNull();
      shown.value = false;
      await settle();
      const elsewhere = document.createElement("input");
      document.body.appendChild(elsewhere);
      elsewhere.focus();
      shown.value = true;
      await settle();
      document.querySelector<HTMLButtonElement>(`[data-test="${closeId}"]`)!.click();
      await settle();
      expect(open.value).toBe(false);
      expect(document.activeElement).toBe(document.querySelector('[data-test="kept-trigger"]'));
    });
  },
);

describe("ODrawer anchored or inline in a kept-alive view", () => {
  let wrapper: VueWrapper | null = null;
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("re-measures its anchor on return instead of keeping a resize taken while away", async () => {
    const anchor = document.createElement("div");
    document.body.appendChild(anchor);
    let top = 120;
    anchor.getBoundingClientRect = () => ({ top, bottom: top + 10 }) as DOMRect;
    const shown = ref(true);
    const View = defineComponent({
      name: "KeptView",
      setup: () => () =>
        h(
          ODrawer,
          { open: true, title: "Kept", anchor },
          { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
        ),
    });
    wrapper = mount(
      defineComponent({ setup: () => () => h(KeepAlive, null, shown.value ? [h(View)] : []) }),
      { attachTo: document.body },
    );
    await settle();
    const panel = () => document.querySelector<HTMLElement>("[data-o2-drawer]");
    expect(panel()?.style.top).toBe("120px");
    shown.value = false;
    await settle();
    top = 0;
    window.dispatchEvent(new Event("resize"));
    top = 120;
    shown.value = true;
    await settle();
    expect(panel()?.style.top).toBe("120px");
  });

  it("keeps an inline drawer open while away, since it moves with its host", async () => {
    const shown = ref(true);
    const View = defineComponent({
      name: "KeptView",
      setup: () => () =>
        h(
          ODrawer,
          { open: true, title: "Kept", inline: true },
          { default: () => h("div", { "data-test": "kept-overlay-body" }, "Body") },
        ),
    });
    wrapper = mount(
      defineComponent({ setup: () => () => h(KeepAlive, null, shown.value ? [h(View)] : []) }),
      { attachTo: document.body },
    );
    await settle();
    const panel = document.querySelector<HTMLElement>("[data-o2-drawer]")!;
    expect(panel.getAttribute("data-state")).toBe("open");
    shown.value = false;
    await settle();
    expect(panel.getAttribute("data-state")).toBe("open");
  });
});

describe("menus, selects and popovers of a kept-alive view", () => {
  let wrapper: VueWrapper | null = null;
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  type Render = () => ReturnType<typeof h>;
  /** Two pages behind one KeepAlive; the first is on screen until `page` turns 1. */
  const pages = (first: Render, second: Render = () => h("div")) => {
    const page = ref(0);
    const views = [first, second].map((render, i) =>
      defineComponent({ name: `Page${i}`, setup: () => render }),
    );
    wrapper = mount(
      defineComponent({ setup: () => () => h(KeepAlive, null, () => h(views[page.value])) }),
      { attachTo: document.body },
    );
    return page;
  };
  const trigger = (id: string) => () => h("button", { "data-test": id }, id);
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
  const overlay = (
    Overlay: Component,
    id: string,
    props: Record<string, unknown> = {},
    body: () => unknown = () => "Body",
  ) =>
    h(Overlay, props, {
      trigger: trigger(`${id}-trigger`),
      default: () => h("div", { "data-test": id }, [body() as string]),
    });
  const go = async (page: { value: number }, to: number) => {
    page.value = to;
    await settle();
  };

  describe.each([
    ["OPopover", OPopover],
    ["ODropdown", ODropdown],
  ] as [string, Component][])("%s", (_name, Overlay) => {
    it("closes with its page, reports it once, and stays closed on return", async () => {
      const open = ref(true);
      const onOpen = vi.fn((v: boolean) => (open.value = v));
      const page = pages(() =>
        overlay(Overlay, "menu", { open: open.value, "onUpdate:open": onOpen }),
      );
      await settle();
      expect(find("menu")).not.toBeNull();
      await go(page, 1);
      expect(find("menu")).toBeNull();
      expect(onOpen.mock.calls).toEqual([[false]]);
      await go(page, 0);
      expect(find("menu")).toBeNull();
      open.value = true;
      await settle();
      expect(find("menu")).not.toBeNull();
    });

    it("reports nothing when it was closed", async () => {
      const onOpen = vi.fn();
      const page = pages(() => overlay(Overlay, "menu", { "onUpdate:open": onOpen }));
      await settle();
      await go(page, 1);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it("no longer listens or takes part once its page is away", async () => {
      const onOpen = vi.fn();
      const open = ref(false);
      const page = pages(
        () => overlay(Overlay, "menu", { open: open.value, "onUpdate:open": onOpen }),
        () => overlay(ODropdown, "sibling", { open: page.value === 1 && sibling.value }),
      );
      const sibling = ref(false);
      const add = vi.spyOn(window, "addEventListener");
      const remove = vi.spyOn(window, "removeEventListener");
      const scrollers = () => {
        const count = (spy: { mock: { calls: unknown[][] } }) =>
          spy.mock.calls.filter(([type]) => type === "scroll").length;
        return count(add) - count(remove);
      };
      try {
        open.value = true;
        await settle();
        expect(scrollers()).toBeGreaterThan(0);
        await go(page, 1);
        expect(scrollers()).toBeLessThanOrEqual(0);
        onOpen.mockClear();
        sibling.value = true;
        await settle();
        expect(find("sibling")).not.toBeNull();
        expect(onOpen).not.toHaveBeenCalled();
      } finally {
        add.mockRestore();
        remove.mockRestore();
      }
    });

    it("leaves the focus of the next page alone, and returns it to the trigger as before", async () => {
      const page = pages(
        () => overlay(Overlay, "menu"),
        () => h("input", { "data-test": "next-input" }),
      );
      await settle();
      const button = find("menu-trigger")!;
      button.focus();
      button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      button.click();
      await settle();
      if (!find("menu")) {
        button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settle();
      }
      expect(find("menu")).not.toBeNull();
      page.value = 1;
      await nextTick();
      find("next-input")!.focus();
      await settle();
      expect(find("menu")).toBeNull();
      expect(document.activeElement).toBe(find("next-input"));

      await go(page, 0);
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      if (Overlay === OPopover) button.click();
      await settle();
      expect(find("menu")).not.toBeNull();
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await settle();
      expect(find("menu")).toBeNull();
      expect(document.activeElement).toBe(button);
    });
  });

  it("closes a menu inside a popover, and both open again after the return", async () => {
    const outer = ref(true);
    const inner = ref(true);
    const page = pages(() =>
      overlay(
        OPopover,
        "outer",
        { open: outer.value, "onUpdate:open": (v: boolean) => (outer.value = v) },
        () =>
          overlay(ODropdown, "inner", {
            open: inner.value,
            "onUpdate:open": (v: boolean) => (inner.value = v),
          }),
      ),
    );
    await settle();
    expect(find("inner")).not.toBeNull();
    await go(page, 1);
    expect([find("outer"), find("inner"), outer.value]).toEqual([null, null, false]);
    await go(page, 0);
    outer.value = true;
    await settle();
    inner.value = false;
    await settle();
    inner.value = true;
    await settle();
    expect([find("outer"), find("inner")]).not.toContain(null);
  });

  it("closes a menu inside a dialog, while the dialog comes back open", async () => {
    const menu = ref(false);
    const page = pages(() =>
      h(
        ODialog,
        { open: true, title: "Kept" },
        {
          default: () =>
            h("div", { "data-test": "dialog-body" }, [
              overlay(ODropdown, "menu", {
                open: menu.value,
                "onUpdate:open": (v: boolean) => (menu.value = v),
              }),
            ]),
        },
      ),
    );
    await settle();
    menu.value = true;
    await settle();
    expect(find("menu")).not.toBeNull();
    await go(page, 1);
    expect([find("dialog-body"), find("menu")]).toEqual([null, null]);
    await go(page, 0);
    expect(find("dialog-body")).not.toBeNull();
    expect(find("menu")).toBeNull();
  });

  it.each([false, true])("OSelect closes with its page (searchable: %s)", async (searchable) => {
    const onValue = vi.fn();
    const page = pages(() =>
      h(OSelect, {
        label: raw("Stream"),
        modelValue: "a",
        searchable,
        options: [
          { label: raw("a"), value: "a" },
          { label: raw("b"), value: "b" },
        ],
        "onUpdate:modelValue": onValue,
      }),
    );
    const list = () => document.querySelector('[role="listbox"]');
    await settle();
    document.querySelector<HTMLElement>("label")!.click();
    await settle();
    expect(list()).not.toBeNull();
    await go(page, 1);
    expect(list()).toBeNull();
    await go(page, 0);
    expect(list()).toBeNull();
    expect(onValue).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "OSelect reports its open and close once (searchable: %s)",
    async (searchable) => {
      const events: string[] = [];
      const page = pages(() =>
        h(OSelect, {
          label: raw("Stream"),
          searchable,
          options: [{ label: raw("a"), value: "a" }],
          onOpen: () => events.push("open"),
          onClose: () => events.push("close"),
        }),
      );
      await settle();
      const open = async () => {
        document.querySelector<HTMLElement>("label")!.click();
        await settle();
      };
      await open();
      await go(page, 1);
      expect(events).toEqual(["open", "close"]);
      await go(page, 0);
      expect(events).toEqual(["open", "close"]);
      await open();
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await settle();
      expect(events).toEqual(["open", "close", "open", "close"]);
    },
  );

  describe("OContextMenu", () => {
    const rightClick = async () => {
      find("menu-trigger")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
      );
      await settle();
      expect(find("menu")).not.toBeNull();
    };

    it("closes with its page, reports it once, and opens again after the return", async () => {
      const onOpen = vi.fn();
      const page = pages(() => overlay(OContextMenu, "menu", { "onUpdate:open": onOpen }));
      await settle();
      await rightClick();
      await go(page, 1);
      expect(find("menu")).toBeNull();
      expect(onOpen.mock.calls).toEqual([[true], [false]]);
      await go(page, 0);
      expect(find("menu")).toBeNull();
      await rightClick();
    });

    it("sends no Escape that another overlay or the next page would take", async () => {
      const page = pages(() => overlay(OContextMenu, "menu"));
      await settle();
      await rightClick();
      const onKey = vi.fn();
      window.addEventListener("keydown", onKey, true);
      try {
        await go(page, 1);
        expect(find("menu")).toBeNull();
        expect(onKey).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("keydown", onKey, true);
      }
    });

    it("leaves the focus of the next page alone, and returns it when the reader closes the menu", async () => {
      // Outside the page, like the link of the main menu: still there to take the focus back.
      const link = document.body.appendChild(document.createElement("button"));
      const page = pages(
        () => overlay(OContextMenu, "menu"),
        () => h("input", { "data-test": "next-input" }),
      );
      await settle();
      link.focus();
      await rightClick();
      page.value = 1;
      await nextTick();
      find("next-input")!.focus();
      await settle();
      expect(document.activeElement).toBe(find("next-input"));

      await go(page, 0);
      link.focus();
      await rightClick();
      window.dispatchEvent(new Event("scroll"));
      await settle();
      expect(find("menu")).toBeNull();
      expect(document.activeElement).toBe(link);
    });
  });
});
