import { describe, it, expect, vi, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { computed, h, nextTick, ref } from "vue";

const narrow = vi.hoisted(() => ({ page: false }));
vi.mock("@/composables/useNarrowPage", () => ({ default: () => computed(() => narrow.page) }));

const breakpoint = vi.hoisted(() => ({ forceMobile: false }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  return {
    ...actual,
    default: () =>
      breakpoint.forceMobile
        ? { ...actual.default(), isMobile: computed(() => true) }
        : actual.default(),
  };
});

import OToggleGroup from "./OToggleGroup.vue";
import OToggleGroupItem from "./OToggleGroupItem.vue";

function mountGroup(
  groupProps: Record<string, unknown> = {},
  items: Array<{ value: string; label: string; disabled?: boolean }> = [],
) {
  return mount(OToggleGroup, {
    props: groupProps,
    slots: {
      default: items.map((item) =>
        h(OToggleGroupItem, { value: item.value, disabled: item.disabled }, () => item.label),
      ),
    },
  });
}

describe("OToggleGroup", () => {
  // --- Defaults ---

  it("renders without crashing", () => {
    const wrapper = mountGroup();
    expect(wrapper.exists()).toBe(true);
  });

  it("applies horizontal flex class by default", () => {
    const wrapper = mountGroup();
    const element = wrapper.find("div").element as HTMLElement;
    expect(element.getAttribute("class") || "").toContain("flex-row");
  });

  it("applies outer border class", () => {
    const wrapper = mountGroup();
    const element = wrapper.find("div").element as HTMLElement;
    expect(element.getAttribute("class") || "").toContain("border");
  });

  // --- Orientation ---

  it('applies vertical flex class when orientation="vertical"', () => {
    const wrapper = mountGroup({ orientation: "vertical" });
    const element = wrapper.find("div").element as HTMLElement;
    expect(element.getAttribute("class") || "").toContain("flex-col");
  });

  // --- Children ---

  it("renders OToggleGroupItem children", () => {
    const wrapper = mountGroup({}, [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ]);
    expect(wrapper.text()).toContain("A");
    expect(wrapper.text()).toContain("B");
  });

  // --- Controlled value ---

  it("emits update:modelValue when an item is clicked", async () => {
    const wrapper = mountGroup({ modelValue: "" }, [{ value: "left", label: "Left" }]);
    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("update:modelValue")).toBeDefined();
  });

  it("keeps a single selection unless the group is deselectable", async () => {
    const items = [{ value: "left", label: "Left" }];
    const locked = mountGroup({ modelValue: "left" }, items);
    await locked.find("button").trigger("click");
    expect(locked.emitted("update:modelValue")).toBeUndefined();
    const clearable = mountGroup({ modelValue: "left", deselectable: true }, items);
    await clearable.find("button").trigger("click");
    expect(clearable.emitted("update:modelValue")).toEqual([[null]]);
  });

  // --- v-model: active item has data-state=on ---

  it('marks the active item with data-state="on"', async () => {
    const wrapper = mountGroup({ modelValue: "left" }, [
      { value: "left", label: "Left" },
      { value: "right", label: "Right" },
    ]);
    const buttons = wrapper.findAll("button");
    expect(buttons[0].attributes("data-state")).toBe("on");
    expect(buttons[1].attributes("data-state")).toBe("off");
  });

  // --- Drag to reorder (opt-in via `reorderable`) ---

  describe("reorderable", () => {
    /**
     * jsdom has no DataTransfer implementation, so drag events carry this
     * stand-in. Only setData/getData and the two effect fields are used.
     */
    function makeDataTransfer() {
      const store: Record<string, string> = {};
      return {
        effectAllowed: "",
        dropEffect: "",
        setData: (key: string, value: string) => {
          store[key] = value;
        },
        getData: (key: string) => store[key] ?? "",
      };
    }

    /**
     * jsdom reports a zero-sized rect for every element, which would make the
     * before/after midpoint test meaningless. Give the item a real box so the
     * pointer coordinate decides the drop side.
     */
    function stubRect(el: Element, box: { left: number; top: number }) {
      const WIDTH = 100;
      const HEIGHT = 20;
      el.getBoundingClientRect = () =>
        ({
          left: box.left,
          top: box.top,
          width: WIDTH,
          height: HEIGHT,
          right: box.left + WIDTH,
          bottom: box.top + HEIGHT,
          x: box.left,
          y: box.top,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    function itemAt(wrapper: ReturnType<typeof mountGroup>, value: string) {
      return wrapper.get(`[data-otoggle-value="${value}"]`);
    }

    /** Drags `from` onto `to`, releasing at the given viewport coordinate. */
    async function dragOnto(
      wrapper: ReturnType<typeof mountGroup>,
      from: string,
      to: string,
      pointer: { clientX?: number; clientY?: number } = {},
    ) {
      const dataTransfer = makeDataTransfer();
      const target = itemAt(wrapper, to);
      stubRect(target.element, { left: 0, top: 0 });

      await itemAt(wrapper, from).trigger("dragstart", { dataTransfer });
      await target.trigger("dragover", {
        dataTransfer,
        clientX: 0,
        clientY: 0,
        ...pointer,
      });
      await target.trigger("drop", { dataTransfer });
    }

    const ITEMS = [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ];

    it("does not mark items draggable by default", () => {
      const wrapper = mountGroup({}, ITEMS);
      expect(itemAt(wrapper, "a").attributes("draggable")).toBeUndefined();
    });

    it("marks items draggable when reorderable", () => {
      const wrapper = mountGroup({ reorderable: true }, ITEMS);
      expect(itemAt(wrapper, "a").attributes("draggable")).toBe("true");
    });

    it("overlays the grip on hover instead of giving it layout space when reorderGrip is hover", () => {
      const inline = itemAt(mountGroup({ reorderable: true }, ITEMS), "a");
      expect(inline.find("span.absolute[aria-hidden='true']").exists()).toBe(false);
      const hover = itemAt(mountGroup({ reorderable: true, reorderGrip: "hover" }, ITEMS), "a");
      expect(hover.classes()).toContain("group/otoggle");
      expect(hover.find("span.absolute[aria-hidden='true']").classes()).toContain("opacity-0");
    });

    it("never marks a disabled item draggable", () => {
      const wrapper = mountGroup({ reorderable: true }, [
        { value: "a", label: "A" },
        { value: "b", label: "B", disabled: true },
      ]);
      expect(itemAt(wrapper, "b").attributes("draggable")).toBeUndefined();
    });

    it("emits reorder with before=true when dropped on the target's leading half", async () => {
      const wrapper = mountGroup({ reorderable: true }, ITEMS);
      // Item spans x 0..100; release at x=10 → leading half.
      await dragOnto(wrapper, "a", "c", { clientX: 10 });

      expect(wrapper.emitted("reorder")).toHaveLength(1);
      expect(wrapper.emitted("reorder")![0][0]).toEqual({
        from: "a",
        to: "c",
        before: true,
      });
    });

    it("emits reorder with before=false when dropped on the target's trailing half", async () => {
      const wrapper = mountGroup({ reorderable: true }, ITEMS);
      // Release at x=90 → past the midpoint, so the item lands after the target.
      await dragOnto(wrapper, "a", "c", { clientX: 90 });

      expect(wrapper.emitted("reorder")![0][0]).toEqual({
        from: "a",
        to: "c",
        before: false,
      });
    });

    it("uses the vertical midpoint when orientation is vertical", async () => {
      const wrapper = mountGroup({ reorderable: true, orientation: "vertical" }, ITEMS);
      // Item spans y 0..20. x is deliberately past the horizontal midpoint to
      // prove the vertical axis is the one being consulted.
      await dragOnto(wrapper, "a", "c", { clientX: 90, clientY: 2 });

      expect(wrapper.emitted("reorder")![0][0]).toMatchObject({ before: true });
    });

    it("does not emit reorder when an item is dropped on itself", async () => {
      const wrapper = mountGroup({ reorderable: true }, ITEMS);
      await dragOnto(wrapper, "a", "a", { clientX: 10 });

      expect(wrapper.emitted("reorder")).toBeUndefined();
    });

    it("does not emit reorder when reorderable is false", async () => {
      const wrapper = mountGroup({}, ITEMS);
      await dragOnto(wrapper, "a", "c", { clientX: 10 });

      expect(wrapper.emitted("reorder")).toBeUndefined();
    });

    it("dims the dragged item and clears the state on dragend", async () => {
      const wrapper = mountGroup({ reorderable: true }, ITEMS);
      const dragged = itemAt(wrapper, "a");

      await dragged.trigger("dragstart", { dataTransfer: makeDataTransfer() });
      expect(dragged.classes()).toContain("opacity-40");

      await dragged.trigger("dragend");
      expect(itemAt(wrapper, "a").classes()).not.toContain("opacity-40");
    });
  });

  // --- Sliding selection indicator ---

  describe("sliding indicator", () => {
    const ITEM_WIDTH = 100;

    /**
     * jsdom lays nothing out: every rect is zero-sized and `offsetParent` is
     * always null, so `measure()` would bail. Give the track and its items a
     * synthetic box where each item's left edge is derived from its *current*
     * position in the DOM — that is what makes a reorder observable here.
     */
    function stubGeometry(track: HTMLElement) {
      const rect = (left: number, width: number) =>
        ({
          left,
          top: 0,
          width,
          height: 20,
          right: left + width,
          bottom: 20,
          x: left,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      track.getBoundingClientRect = () => rect(0, ITEM_WIDTH * 3);
      for (const el of track.querySelectorAll<HTMLElement>("[data-otoggle-value]")) {
        Object.defineProperty(el, "offsetParent", {
          get: () => document.body,
          configurable: true,
        });
        el.getBoundingClientRect = () => {
          const order = Array.from(track.querySelectorAll<HTMLElement>("[data-otoggle-value]"));
          return rect(order.indexOf(el) * ITEM_WIDTH, ITEM_WIDTH);
        };
      }
    }

    /** Lets Vue move the DOM node, the MutationObserver fire, and the raf settle. */
    async function settle() {
      await nextTick();
      await Promise.resolve();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }

    it("follows the active item when the items are reordered", async () => {
      const order = ref(["a", "b", "c"]);
      const wrapper = mount(
        {
          components: { OToggleGroup, OToggleGroupItem },
          setup: () => ({ order }),
          template: `
            <OToggleGroup model-value="b">
              <OToggleGroupItem v-for="value in order" :key="value" :value="value">
                {{ value }}
              </OToggleGroupItem>
            </OToggleGroup>`,
        },
        { attachTo: document.body },
      );

      // The multi-root template above makes `wrapper.element` the VTU parent, so
      // reach the ToggleGroupRoot (the indicator's offset parent) explicitly.
      const track = wrapper.get("[data-variant]").element as HTMLElement;
      stubGeometry(track);
      const indicator = () => track.firstElementChild as HTMLElement;

      // "b" dragged to the front — the pill must sit on it at index 0.
      order.value = ["b", "a", "c"];
      await settle();
      expect(indicator().style.transform).toBe("translate(0px, 0px)");
      expect(indicator().style.width).toBe(`${ITEM_WIDTH}px`);

      // …and back to the end, without any selection change in between.
      order.value = ["a", "c", "b"];
      await settle();
      expect(indicator().style.transform).toBe(`translate(${ITEM_WIDTH * 2}px, 0px)`);

      wrapper.unmount();
    });

    it("stays on the active item when the track is scrolled", async () => {
      const selected = ref("a");
      const wrapper = mount(
        {
          components: { OToggleGroup, OToggleGroupItem },
          setup: () => ({ selected }),
          template: `
            <OToggleGroup :model-value="selected">
              <OToggleGroupItem v-for="value in ['a', 'b', 'c']" :key="value" :value="value">
                {{ value }}
              </OToggleGroupItem>
            </OToggleGroup>`,
        },
        { attachTo: document.body },
      );
      const track = wrapper.get("[data-variant]").element as HTMLElement;
      stubGeometry(track);
      const onScreen = track.querySelector<HTMLElement>('[data-otoggle-value="c"]')!;
      onScreen.getBoundingClientRect = () =>
        ({ left: ITEM_WIDTH, top: 0, width: ITEM_WIDTH, height: 20 }) as DOMRect;
      Object.defineProperty(track, "scrollLeft", { value: ITEM_WIDTH, configurable: true });
      selected.value = "c";
      await settle();
      expect((track.firstElementChild as HTMLElement).style.transform).toBe(
        `translate(${ITEM_WIDTH * 2}px, 0px)`,
      );
      wrapper.unmount();
    });

    it("hides the indicator when the value matches no item", async () => {
      const selected = ref("b");
      const wrapper = mount(
        {
          components: { OToggleGroup, OToggleGroupItem },
          setup: () => ({ selected }),
          template: `
            <OToggleGroup :model-value="selected">
              <OToggleGroupItem v-for="value in ['a', 'b', 'c']" :key="value" :value="value">
                {{ value }}
              </OToggleGroupItem>
            </OToggleGroup>`,
        },
        { attachTo: document.body },
      );

      const track = wrapper.get("[data-variant]").element as HTMLElement;
      stubGeometry(track);
      const indicator = () => track.firstElementChild as HTMLElement;

      // The mount measure() ran before the geometry stub existed, so select a
      // real item to get a first laid-out placement.
      selected.value = "a";
      await settle();
      expect(indicator().classList.contains("opacity-100")).toBe(true);

      // Nothing matches "zzz" — the pill must not stay painted over "a".
      selected.value = "zzz";
      await settle();
      expect(indicator().classList.contains("opacity-0")).toBe(true);

      wrapper.unmount();
    });
  });
});

describe("OToggleGroup labelled group", () => {
  it("names the group by its label", () => {
    const wrapper = mountGroup({ label: "Tier" }, [{ value: "a", label: "A" }]);
    const group = wrapper.find('[role="group"]');
    const labelId = group.attributes("aria-labelledby");
    expect(labelId).toBeTruthy();
    expect(wrapper.find(`[id="${labelId}"]`).text()).toBe("Tier");
  });

  it("marks a disabled labelled group aria-disabled, so its dimmed label counts as inactive", () => {
    const group = (disabled: boolean) =>
      mountGroup({ label: "Tier", disabled }, [{ value: "a", label: "A" }]).find('[role="group"]');
    expect(group(true).attributes("aria-disabled")).toBe("true");
    expect(group(false).attributes("aria-disabled")).toBeUndefined();
  });

  it("puts aria-describedby on the group a screen reader enters", () => {
    const wrapper = mount(OToggleGroup, {
      props: { label: "Tier" },
      attrs: { "aria-describedby": "line-1" },
      slots: { default: () => h(OToggleGroupItem, { value: "a" }, () => "A") },
    });
    expect(wrapper.find('[role="group"]').attributes("aria-describedby")).toBe("line-1");
  });

  it("leaves aria-describedby off the layout wrapper, which still takes the other attributes", () => {
    const labelled = mount(OToggleGroup, {
      props: { label: "Tier" },
      attrs: { "aria-describedby": "line-1", "data-test": "tier", class: "mt-2" },
      slots: { default: () => h(OToggleGroupItem, { value: "a" }, () => "A") },
    });
    expect(labelled.findAll("[aria-describedby]")).toHaveLength(1);
    const wrapperEl = labelled.get('[data-test="tier"]');
    expect(wrapperEl.attributes("role")).toBeUndefined();
    expect(wrapperEl.attributes("aria-describedby")).toBeUndefined();
    expect(wrapperEl.classes()).toContain("mt-2");
    const bare = mount(OToggleGroup, {
      attrs: { "aria-describedby": "line-1", "data-test": "tier" },
      slots: { default: () => h(OToggleGroupItem, { value: "a" }, () => "A") },
    });
    expect(bare.get('[role="group"]').attributes("aria-describedby")).toBe("line-1");
    expect(bare.get('[role="group"]').attributes("data-test")).toBe("tier");
  });
});

describe("OToggleGroup as a mobile dropdown", () => {
  afterEach(() => {
    breakpoint.forceMobile = false;
    narrow.page = false;
  });

  it('folds on a narrow page only when asked with "narrow"', () => {
    narrow.page = true;
    const folded = (mobileDropdown: boolean | "narrow") =>
      mount(OToggleGroup, {
        props: { mobileDropdown, type: "single", modelValue: "a" },
        attrs: { "data-test": "tier" },
        slots: { default: () => h(OToggleGroupItem, { value: "a" }, () => "A") },
      })
        .find('[data-test="tier-dropdown-btn"]')
        .exists();
    expect(folded("narrow")).toBe(true);
    expect(folded(true)).toBe(false);
  });

  it("puts aria-describedby on the dropdown trigger a screen reader enters, once", () => {
    breakpoint.forceMobile = true;
    const wrapper = mount(OToggleGroup, {
      props: { mobileDropdown: true, type: "single", modelValue: "a" },
      attrs: { "aria-describedby": "line-1", "data-test": "tier" },
      slots: {
        default: () => [
          h(OToggleGroupItem, { value: "a" }, () => "A"),
          h(OToggleGroupItem, { value: "b" }, () => "B"),
        ],
      },
    });
    const trigger = wrapper.get('[data-test="tier-dropdown-btn"]');
    expect(trigger.attributes("aria-describedby")).toBe("line-1");
    expect(wrapper.findAll("[aria-describedby]")).toHaveLength(1);
  });
});
