import { afterEach, describe, it, expect, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

// Mutable per case, so the narrow-viewport tests can switch while every other test stays desktop.
const mockViewport = vi.hoisted(() => ({ mdUp: true, lgUp: true }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => !mockViewport.mdUp),
      isTablet: computed(() => mockViewport.mdUp && !mockViewport.lgUp),
      isDesktop: computed(() => mockViewport.lgUp),
      mdUp: computed(() => mockViewport.mdUp),
      lgUp: computed(() => mockViewport.lgUp),
    }),
  };
});

import OTabs from "./OTabs.vue";
import OTab from "./OTab.vue";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Mount OTabs with a set of OTab children */
function mountTabs(
  options: {
    modelValue?: string | number;
    orientation?: "horizontal" | "vertical";
    align?: "left" | "center" | "right" | "justify";
    dense?: boolean;
    bordered?: boolean;
    tabs?: Array<{ name: string; label?: string; disable?: boolean }>;
  } = {},
) {
  const tabs = options.tabs ?? [
    { name: "tab1", label: "Tab 1" },
    { name: "tab2", label: "Tab 2" },
    { name: "tab3", label: "Tab 3" },
  ];
  return mount(OTabs, {
    props: {
      modelValue: options.modelValue ?? "tab1",
      orientation: options.orientation,
      align: options.align,
      dense: options.dense,
      bordered: options.bordered,
    },
    slots: {
      default: tabs
        .map(
          (t) =>
            `<OTab name="${t.name}" label="${t.label ?? t.name}" ${t.disable ? "disable" : ""} />`,
        )
        .join(""),
    },
    global: {
      components: { OTab },
    },
    attachTo: document.body,
  });
}

// ─── OTabs ──────────────────────────────────────────────────────────────────

describe("OTabs", () => {
  it.each([
    { orientation: "horizontal", key: "ArrowRight", to: "tab3", before: false },
    { orientation: "horizontal", key: "ArrowLeft", to: "tab1", before: true },
    { orientation: "vertical", key: "ArrowDown", to: "tab3", before: false },
    { orientation: "vertical", key: "ArrowUp", to: "tab1", before: true },
  ] as const)("reorders a $orientation tab with Shift+$key", async (c) => {
    const wrapper = mountTabs({ orientation: c.orientation });
    const tab = wrapper.get('[data-otab-name="tab2"]');
    await tab.trigger("keydown", { key: c.key, shiftKey: true });
    expect(wrapper.emitted("reorder")).toBeUndefined();
    await wrapper.setProps({ reorderable: true });
    await tab.trigger("keydown", { key: c.key });
    expect(wrapper.emitted("reorder")).toBeUndefined();
    await tab.trigger("keydown", { key: c.key, shiftKey: true });
    expect(wrapper.emitted("reorder")).toEqual([[{ from: "tab2", to: c.to, before: c.before }]]);
    await flushPromises();
    expect(document.activeElement).toBe(tab.element);
    wrapper.unmount();
  });

  // --- ARIA ---

  it("renders a tablist", () => {
    const wrapper = mountTabs();
    expect(wrapper.find('[role="tablist"]').exists()).toBe(true);
  });

  it('sets aria-orientation="horizontal" by default', () => {
    const wrapper = mountTabs();
    expect(wrapper.find('[role="tablist"]').attributes("aria-orientation")).toBe("horizontal");
  });

  it('sets aria-orientation="vertical" when orientation is vertical', () => {
    const wrapper = mountTabs({ orientation: "vertical" });
    expect(wrapper.find('[role="tablist"]').attributes("aria-orientation")).toBe("vertical");
  });

  // --- Slots ---

  it("renders OTab children", () => {
    const wrapper = mountTabs();
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs).toHaveLength(3);
  });

  // --- Active state provided to children ---

  it("marks the first tab aria-selected when modelValue matches", () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs[0].attributes("aria-selected")).toBe("true");
    expect(tabs[1].attributes("aria-selected")).toBe("false");
  });

  it("marks the second tab aria-selected when modelValue is tab2", () => {
    const wrapper = mountTabs({ modelValue: "tab2" });
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs[0].attributes("aria-selected")).toBe("false");
    expect(tabs[1].attributes("aria-selected")).toBe("true");
  });

  // --- Emits ---
  // TabsTrigger activates on mousedown (not click), matching WAI-ARIA guidance.

  it("emits update:modelValue when a tab is activated", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[1].trigger("mousedown", { button: 0 });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["tab2"]);
  });

  it("emits change when a tab is activated", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[2].trigger("mousedown", { button: 0 });
    expect(wrapper.emitted("change")?.[0]).toEqual(["tab3"]);
  });

  // --- Keyboard navigation (horizontal) ---
  // RovingFocusGroup (from TabsList) handles keyboard events that bubble up from focused tabs.

  it("moves focus to next tab on ArrowRight", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[0].element.focus();
    await tabs[0].trigger("keydown", { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1].element);
  });

  it("moves focus to previous tab on ArrowLeft", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[1].element.focus();
    await tabs[1].trigger("keydown", { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[0].element);
  });

  it("wraps focus from last to first on ArrowRight", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[2].element.focus();
    await tabs[2].trigger("keydown", { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0].element);
  });

  it("focuses the first tab on Home key", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[2].element.focus();
    await tabs[2].trigger("keydown", { key: "Home" });
    expect(document.activeElement).toBe(tabs[0].element);
  });

  it("focuses the last tab on End key", async () => {
    const wrapper = mountTabs({ modelValue: "tab1" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[0].element.focus();
    await tabs[0].trigger("keydown", { key: "End" });
    expect(document.activeElement).toBe(tabs[2].element);
  });

  // --- Keyboard navigation (vertical) ---

  it("moves focus to next tab on ArrowDown in vertical mode", async () => {
    const wrapper = mountTabs({ modelValue: "tab1", orientation: "vertical" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[0].element.focus();
    await tabs[0].trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(tabs[1].element);
  });

  it("moves focus to previous tab on ArrowUp in vertical mode", async () => {
    const wrapper = mountTabs({ modelValue: "tab1", orientation: "vertical" });
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[1].element.focus();
    await tabs[1].trigger("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(tabs[0].element);
  });

  // --- o-tabs CSS class ---

  it("has o-tabs class on the tablist", () => {
    const wrapper = mountTabs();
    expect(wrapper.find(".o-tabs").exists()).toBe(true);
  });

  // --- bordered prop ---

  it("does not apply the bottom-border class on the outer wrapper by default (horizontal)", () => {
    const wrapper = mountTabs();
    const outer = wrapper.find(".flex.flex-row.items-stretch");
    expect(outer.exists()).toBe(true);
    expect(outer.classes()).not.toContain("border-b");
  });

  it("applies the bottom-border class on the outer wrapper when bordered is true (horizontal)", () => {
    const wrapper = mountTabs({ bordered: true });
    // The horizontal layout adds the border to the outer flex-row wrapper
    const outer = wrapper.find(".flex.flex-row.items-stretch");
    expect(outer.exists()).toBe(true);
    expect(outer.classes()).toContain("border-b");
    expect(outer.classes()).toContain("border-solid");
  });

  it("applies the bottom-border class on the tablist when bordered is true (vertical)", () => {
    const wrapper = mountTabs({ orientation: "vertical", bordered: true });
    const tablist = wrapper.find(".o-tabs");
    expect(tablist.classes()).toContain("border-b");
    expect(tablist.classes()).toContain("border-solid");
  });

  it("does not apply the bottom-border class on the tablist when bordered is false (vertical)", () => {
    const wrapper = mountTabs({ orientation: "vertical", bordered: false });
    const tablist = wrapper.find(".o-tabs");
    expect(tablist.classes()).not.toContain("border-b");
  });

  // --- Horizontal scroll arrows ---

  it("renders both scroll arrow buttons in horizontal mode", () => {
    const wrapper = mountTabs();
    // Two arrow buttons (left + right) in horizontal layout
    const arrows = wrapper.findAll('button[aria-hidden="true"]');
    expect(arrows).toHaveLength(2);
  });

  it("hides scroll arrows when there is no overflow (jsdom: scrollWidth === clientWidth)", () => {
    const wrapper = mountTabs();
    const arrows = wrapper.findAll('button[aria-hidden="true"]');
    // In jsdom, layout is not computed so hasOverflow is false → v-show hides via display:none
    for (const btn of arrows) {
      expect((btn.element as HTMLElement).style.display).toBe("none");
    }
  });

  it("renders no scroll arrows in vertical mode", () => {
    const wrapper = mountTabs({ orientation: "vertical" });
    const arrows = wrapper.findAll('button[aria-hidden="true"]');
    expect(arrows).toHaveLength(0);
  });

  it("arrow buttons are tabindex=-1 (not in tab order)", () => {
    const wrapper = mountTabs();
    const arrows = wrapper.findAll('button[aria-hidden="true"]');
    for (const btn of arrows) {
      expect(btn.attributes("tabindex")).toBe("-1");
    }
  });

  // --- Align classes ---

  it("applies left alignment class by default", () => {
    const wrapper = mountTabs();
    expect(wrapper.find(".o-tabs").classes()).toContain("justify-start");
  });

  it("applies center alignment class when align=center", () => {
    const wrapper = mountTabs({ align: "center" });
    expect(wrapper.find(".o-tabs").classes()).toContain("justify-center");
  });

  it("applies right alignment class when align=right", () => {
    const wrapper = mountTabs({ align: "right" });
    expect(wrapper.find(".o-tabs").classes()).toContain("justify-end");
  });

  it("applies justify alignment class when align=justify", () => {
    const wrapper = mountTabs({ align: "justify" });
    expect(wrapper.find(".o-tabs").classes()).toContain("justify-stretch");
  });

  // --- Inner padding for focus-ring spacing (horizontal) ---

  it("applies horizontal scroll-container top padding only (underline sits flush at the bottom)", () => {
    const wrapper = mountTabs();
    // Top-only padding keeps focus-ring spacing above the tabs while letting the
    // active underline sit flush at the bottom edge — so it lands exactly on any
    // border-b divider placed directly under the tabs (no -mb hacks needed).
    expect(wrapper.html()).toContain("pt-0.75");
    expect(wrapper.html()).not.toContain("py-[3px]");
  });

  it("applies horizontal tablist horizontal padding for focus spacing", () => {
    const wrapper = mountTabs();
    // The hardcoded arbitrary px-[3px] is now px-0.75 (0.1875rem = 3px) on the
    // rem-based scale, matching the pt-0.75 on the scroll container above.
    expect(wrapper.find(".o-tabs").classes()).toContain("px-0.75");
    expect(wrapper.html()).not.toContain("px-[3px]");
  });

  // --- Numeric modelValue ---

  it("accepts a numeric modelValue and emits a number back", async () => {
    const wrapper = mount(OTabs, {
      props: { modelValue: 1 },
      slots: {
        default: `
          <OTab :name="1" label="One" />
          <OTab :name="2" label="Two" />
        `,
      },
      global: { components: { OTab } },
      attachTo: document.body,
    });
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs[0].attributes("aria-selected")).toBe("true");
    await tabs[1].trigger("mousedown", { button: 0 });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([2]);
    expect(wrapper.emitted("change")?.[0]).toEqual([2]);
  });

  // --- Revealing the active tab on mount ---

  describe("a deep link to a tab the strip has scrolled out of view", () => {
    const scrollBy = vi.fn();
    const realRect = HTMLElement.prototype.getBoundingClientRect;

    // jsdom lays nothing out, so the strip is given a window 300 wide with the active tab beyond its right edge.
    function stubGeometry() {
      (HTMLElement.prototype as any).scrollBy = scrollBy;
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        const active = this.getAttribute("aria-selected") === "true";
        return { left: active ? 500 : 0, right: active ? 600 : 300 } as DOMRect;
      };
    }

    afterEach(() => {
      mockViewport.mdUp = true;
      mockViewport.lgUp = true;
      HTMLElement.prototype.getBoundingClientRect = realRect;
      delete (HTMLElement.prototype as any).scrollBy;
      scrollBy.mockClear();
    });

    it("scrolls it into view below lg, without animating", async () => {
      mockViewport.lgUp = false;
      stubGeometry();
      mountTabs({ modelValue: "tab3" });
      await flushPromises();

      expect(scrollBy).toHaveBeenCalledWith({ left: 308, behavior: "auto" });
    });

    it("scrolls far enough to show the active tab's trailing controls", async () => {
      mockViewport.lgUp = false;
      (HTMLElement.prototype as any).scrollBy = scrollBy;
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        if (this.hasAttribute("data-otab-trailing")) return { left: 290, right: 400 } as DOMRect;
        return { left: 0, right: this.getAttribute("role") === "tab" ? 290 : 300 } as DOMRect;
      };
      mount(OTabs, {
        props: { modelValue: "tab1" },
        slots: {
          default: `<OTab name="tab1" label="Tab 1"><template #trailing><button>x</button></template></OTab>`,
        },
        global: { components: { OTab } },
        attachTo: document.body,
      });
      await flushPromises();

      expect(scrollBy).toHaveBeenCalledWith({ left: 108, behavior: "auto" });
    });

    it("keeps it in view when the strip loses room, until the strip is scrolled by hand", async () => {
      const observers: ResizeObserverCallback[] = [];
      const realObserver = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        constructor(callback: ResizeObserverCallback) {
          observers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      const resize = () => observers.forEach((run) => run([], {} as ResizeObserver));
      mockViewport.lgUp = false;
      stubGeometry();
      const wrapper = mountTabs({ modelValue: "tab3" });
      await flushPromises();
      scrollBy.mockClear();

      resize();
      expect(scrollBy).toHaveBeenCalledWith({ left: 308, behavior: "auto" });

      scrollBy.mockClear();
      const strip = wrapper.get('[role="tablist"]').element.parentElement as HTMLElement;
      strip.dispatchEvent(new Event("wheel"));
      resize();
      expect(scrollBy).not.toHaveBeenCalled();
      globalThis.ResizeObserver = realObserver;
    });

    it("leaves the laptop strip where it is", async () => {
      stubGeometry();
      mountTabs({ modelValue: "tab3" });
      await flushPromises();

      expect(scrollBy).not.toHaveBeenCalled();
    });
  });

  describe("a tab with trailing controls", () => {
    // jsdom lays nothing out: the trigger spans 3–63 and its trailing controls 63–93.
    async function mountWithTrailing(stripWidth: number) {
      const wrapper = mount(OTabs, {
        props: { modelValue: "tab2" },
        slots: {
          default: `<OTab name="tab1" label="Tab 1"><template #trailing><button>x</button></template></OTab><OTab name="tab2" label="Tab 2" />`,
        },
        global: { components: { OTab } },
        attachTo: document.body,
      });
      const place = (el: Element, left: number, width: number) => {
        Object.defineProperty(el, "offsetLeft", { value: left });
        Object.defineProperty(el, "offsetWidth", { value: width });
      };
      const [first, second] = wrapper.findAll('[role="tab"]').map((t) => t.element);
      place(first, 3, 60);
      place(wrapper.find("[data-otab-trailing]").element, 63, 30);
      place(second, 0, 0);
      const strip = wrapper.find(".overflow-x-auto").element;
      Object.defineProperty(strip, "clientWidth", { value: stripWidth });
      await wrapper.setProps({ modelValue: "tab1" });
      await flushPromises();
      strip.dispatchEvent(new Event("scroll"));
      await flushPromises();
      return wrapper;
    }

    it("underlines the trigger and its trailing controls together", async () => {
      const wrapper = await mountWithTrailing(500);
      const bar = wrapper.find('[data-test="otabs-active-indicator"]').element as HTMLElement;
      expect(bar.style.width).toBe("90px");
      expect(bar.style.transform).toBe("translateX(3px)");
    });

    it("counts trailing controls when deciding the strip overflows", async () => {
      const wrapper = await mountWithTrailing(80);
      const arrow = wrapper.findAll('button[aria-hidden="true"]')[0].element as HTMLElement;
      expect(arrow.style.display).not.toBe("none");
    });
  });

  // --- Focusin with no target (bug: null-guard before getAttribute) ---

  describe("focusin handling", () => {
    // The real browser case this guards: focus moves away from a tab that was
    // unmounted/removed from the DOM in the same tick, which can deliver a
    // focusin event whose `target` is null by the time it reaches this
    // listener. Vue binds native events via addEventListener directly on the
    // DOM node, so there is no other way to reach that exact listener to
    // reproduce it — intercepting addEventListener captures the real one.
    it("does not throw when the focusin event has no target", () => {
      let capturedHandler: ((event: FocusEvent) => void) | null = null;
      const originalAddEventListener = HTMLElement.prototype.addEventListener;
      const addEventListenerSpy = vi
        .spyOn(HTMLElement.prototype, "addEventListener")
        .mockImplementation(function (
          this: HTMLElement,
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions,
        ) {
          if (type === "focusin") capturedHandler = listener as (event: FocusEvent) => void;
          return originalAddEventListener.call(this, type, listener, options);
        });

      mountTabs();
      addEventListenerSpy.mockRestore();

      expect(capturedHandler).not.toBeNull();
      expect(() => capturedHandler!({ target: null } as unknown as FocusEvent)).not.toThrow();
    });
  });
});
