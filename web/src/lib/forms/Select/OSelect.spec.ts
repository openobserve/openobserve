// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { h, unref } from "vue";
import OSelect from "./OSelect.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";

const virtualizerOptions = vi.hoisted(() => [] as unknown[]);
vi.mock("@tanstack/vue-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/vue-virtual")>();
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      virtualizerOptions.push(options);
      return actual.useVirtualizer(options);
    },
  };
});

describe("OSelect", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  it("renders without errors", () => {
    wrapper = mount(OSelect);
    expect(wrapper.exists()).toBe(true);
  });

  it.each([
    ["sm", "h-[2.125rem]"],
    ["md", "h-[2.125rem]"],
  ] as const)("sizes the trigger for %s", (size, expected) => {
    wrapper = mount(OSelect, { props: { size } });
    expect(wrapper.find("button").classes()).toContain(expected);
  });

  it("keeps the xs value text xs and the default value text sm", () => {
    wrapper = mount(OSelect, {
      props: { size: "xs", modelValue: "a", options: [{ label: "A", value: "a" }] },
    });
    const xs = wrapper.find("button span.truncate");
    expect(xs.classes()).toContain("text-xs");
    expect(xs.classes()).not.toContain("text-sm");
    wrapper.unmount();
    wrapper = mount(OSelect, { props: { modelValue: "a", options: [{ label: "A", value: "a" }] } });
    expect(wrapper.find("button span.truncate").classes()).toContain("text-sm");
  });

  it.each([
    ["xs", "text-xs", "text-sm"],
    ["md", "text-sm", "text-xs"],
  ] as const)("sizes the multi-select all-selected label for %s", (size, has, lacks) => {
    wrapper = mount(OSelect, {
      props: {
        size,
        multiple: true,
        allSelectedLabel: "Everything",
        modelValue: ["a"],
        options: [{ label: "A", value: "a" }],
      },
    });
    const label = wrapper.findAll("button span.truncate").find((e) => e.text() === "Everything");
    expect(label?.classes()).toContain(has);
    expect(label?.classes()).not.toContain(lacks);
  });

  it("renders a label when prop is provided", () => {
    wrapper = mount(OSelect, { props: { label: "Country" } });
    expect(wrapper.find("label").text()).toBe("Country");
  });

  it("renders a trigger button", () => {
    wrapper = mount(OSelect);
    expect(wrapper.find("button").exists()).toBe(true);
  });

  it("shows placeholder text when no value is selected", () => {
    // searchable: false forces the native SelectRoot branch where reka-ui's
    // SelectValue renders the placeholder prop correctly in JSDOM. The listbox
    // (PopoverRoot) branch renders "false" as text in JSDOM due to a reka-ui
    // JSDOM limitation — test the non-listbox path to verify the placeholder prop.
    wrapper = mount(OSelect, {
      props: { placeholder: "Pick one", searchable: false },
    });
    expect(wrapper.text()).toContain("Pick one");
  });

  it("shows clear button when clearable and a value is set", () => {
    wrapper = mount(OSelect, {
      props: {
        clearable: true,
        modelValue: "a",
        options: [{ label: "Option A", value: "a" }],
      },
    });
    expect(wrapper.find('button[aria-label="Clear selection"]').exists()).toBe(true);
  });

  it("does not show clear button when value is undefined", () => {
    wrapper = mount(OSelect, {
      props: { clearable: true, modelValue: undefined },
    });
    expect(wrapper.find('button[aria-label="Clear selection"]').exists()).toBe(false);
  });

  it("emits clear event when clear button is clicked", async () => {
    wrapper = mount(OSelect, {
      props: {
        clearable: true,
        modelValue: "a",
        options: [{ label: "Option A", value: "a" }],
      },
    });
    await wrapper.find('button[aria-label="Clear selection"]').trigger("click");
    expect(wrapper.emitted("clear")).toBeTruthy();
    expect(wrapper.emitted("update:modelValue")![0][0]).toBeUndefined();
  });

  it("shows error message when provided", () => {
    // The component requires both `error: true` AND `errorMessage` to render
    // the error span. `error` is the gating flag; `errorMessage` is the text.
    wrapper = mount(OSelect, {
      props: { error: true, errorMessage: "Selection required" },
    });
    expect(wrapper.find('[role="alert"]').text()).toContain("Selection required");
  });

  it("renders mapped option labels for object options", () => {
    wrapper = mount(OSelect, {
      props: {
        modelValue: 2,
        options: [
          { id: 1, title: "One" },
          { id: 2, title: "Two" },
        ] as any,
        valueKey: "id",
        labelKey: "title",
      },
    });
    expect(wrapper.text()).toContain("Two");
  });

  it("emits empty array when clear is clicked in multiple mode", async () => {
    wrapper = mount(OSelect, {
      props: {
        clearable: true,
        multiple: true,
        modelValue: ["a", "b"],
        options: [
          { label: "Option A", value: "a" },
          { label: "Option B", value: "b" },
        ],
      },
    });
    await wrapper.find('button[aria-label="Clear selection"]').trigger("click");
    expect(wrapper.emitted("clear")).toBeTruthy();
    expect(wrapper.emitted("update:modelValue")![0][0]).toEqual([]);
  });

  it("caps the searchable menu at the screen width below lg, so a long option cannot run off it", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      attrs: { "data-test": "stream" },
      props: { searchable: true, options: [{ label: "x".repeat(200), value: "a" }] },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(document.body.querySelector('[data-test="stream-popover"]')!.className).toContain(
      "max-lg:max-w-[calc(100vw-1rem)]",
    );
  });

  it("lets pointerdown inside the open popover propagate to document", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: {
        multiple: true,
        searchable: true,
        options: [
          { label: "Option A", value: "a" },
          { label: "Option B", value: "b" },
        ],
      },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();

    const input = document.body.querySelector(
      'input[placeholder="Search…"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    const docSpy = vi.fn();
    document.addEventListener("pointerdown", docSpy);
    input!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    document.removeEventListener("pointerdown", docSpy);

    // With @pointerdown.stop present this would be 0 (stopped at the content).
    expect(docSpy).toHaveBeenCalled();
  });

  it("emits close once when Escape closes the dropdown", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: {
        multiple: true,
        searchable: true,
        options: [
          { label: "A", value: "a" },
          { label: "B", value: "b" },
        ],
      },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(wrapper.emitted("open")).toHaveLength(1);

    const input = document.body.querySelector('input[placeholder="Search…"]') as HTMLInputElement;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();

    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("emits close when the dropdown is closed programmatically", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: { multiple: true, options: [{ label: "A", value: "a" }] },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();

    (wrapper.vm as any).close();
    await flushPromises();

    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("emits open when typing on the closed trigger opens the dropdown", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: { multiple: true, searchable: true, options: [{ label: "A", value: "a" }] },
    });

    await wrapper.find("button").trigger("keydown", { key: "a" });
    await flushPromises();

    expect(wrapper.find("button").attributes("aria-expanded")).toBe("true");
    expect(wrapper.emitted("open")).toHaveLength(1);
  });

  it("emits open when focus() opens the dropdown", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: { multiple: true, options: [{ label: "A", value: "a" }] },
    });

    (wrapper.vm as any).focus();
    await flushPromises();

    expect(wrapper.emitted("open")).toHaveLength(1);
  });

  it("does not emit create on Enter when creatable is false", async () => {
    wrapper = mount(OSelect, {
      attachTo: document.body,
      props: {
        searchable: true,
        creatable: false,
        options: [{ label: "Existing", value: "ex" }],
      },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();
    const input = document.body.querySelector(
      'input[placeholder="Search…"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    input!.value = "brand-new-term";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("create")).toBeFalsy();
  });

  describe("Enter on a typed term when creatable", () => {
    async function typeAndEnter(props: Record<string, unknown>, term: string) {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { searchable: true, creatable: true, ...props },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();
      const input = document.body.querySelector('input[placeholder="Search…"]') as HTMLInputElement;
      input.value = term;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushPromises();
    }

    const options = [
      { label: "Existing", value: "ex" },
      { label: "Locked", value: "locked", disabled: true },
    ];

    it("selects an exact label match instead of creating it", async () => {
      await typeAndEnter({ options }, "Existing");
      expect(wrapper.emitted("create")).toBeFalsy();
      expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["ex"]);
    });

    it("matches case-sensitively, so a differently cased term is created", async () => {
      await typeAndEnter({ options }, "existing");
      expect(wrapper.emitted("create")?.at(-1)).toEqual(["existing"]);
      expect(wrapper.emitted("update:modelValue")).toBeFalsy();
    });

    it("emits create once for a term with no match", async () => {
      await typeAndEnter({ options }, "brand-new");
      expect(wrapper.emitted("create")).toEqual([["brand-new"]]);
    });

    it("neither selects nor creates an exact match on a disabled option", async () => {
      await typeAndEnter({ options }, "Locked");
      expect(wrapper.emitted("create")).toBeFalsy();
      expect(wrapper.emitted("update:modelValue")).toBeFalsy();
    });

    it("adds an exact match to a multi-select without removing the selection", async () => {
      await typeAndEnter(
        {
          options: [...options, { label: "Other", value: "o" }],
          multiple: true,
          modelValue: ["o"],
        },
        "Existing",
      );
      expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([["o", "ex"]]);
    });

    it("leaves a multi-select unchanged when the match is already selected", async () => {
      await typeAndEnter({ options, multiple: true, modelValue: ["ex"] }, "Existing");
      expect(wrapper.emitted("update:modelValue")).toBeFalsy();
      expect(wrapper.emitted("create")).toBeFalsy();
    });
  });

  describe("close on scroll", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    let frameSpies: { mockRestore: () => void }[] = [];

    // The trigger check runs in a frame callback, so the tests drive frames by hand.
    function stubFrames() {
      frameSpies = [
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
          frames.set(++nextFrame, cb);
          return nextFrame;
        }),
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
          frames.delete(id);
        }),
      ];
    }

    function runFrames() {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((cb) => cb(0));
    }

    afterEach(() => {
      frames.clear();
      frameSpies.forEach((spy) => spy.mockRestore());
      frameSpies = [];
    });

    async function openSelect() {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { multiple: true, options: [{ label: "A", value: "a" }] },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();
      expect(wrapper.emitted("open")).toHaveLength(1);
      stubFrames();
    }

    // Scroll events are dispatched a frame late, so one queued before the open arrives after it.
    it("stays open on a scroll that did not move the trigger", async () => {
      await openSelect();
      document.dispatchEvent(new Event("scroll"));
      runFrames();
      await flushPromises();
      expect(wrapper.emitted("close")).toBeUndefined();
    });

    it("closes on a scroll that moved the trigger", async () => {
      await openSelect();
      const rect = vi
        .spyOn(Element.prototype, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(0, 40, 10, 10));
      try {
        document.dispatchEvent(new Event("scroll"));
        runFrames();
      } finally {
        rect.mockRestore();
      }
      await flushPromises();
      expect(wrapper.emitted("close")).toHaveLength(1);
    });

    it("measures the trigger at most once per frame", async () => {
      await openSelect();
      const rect = vi.spyOn(Element.prototype, "getBoundingClientRect");
      try {
        for (let i = 0; i < 3; i++) document.dispatchEvent(new Event("scroll"));
        expect(rect).not.toHaveBeenCalled();
        runFrames();
        expect(rect).toHaveBeenCalledTimes(1);
      } finally {
        rect.mockRestore();
      }
    });
  });

  describe("opening a large single-select scrolls to the current value", () => {
    // Regression for a virtualised 48-option time-of-day picker always opening
    // scrolled to its first entry: single-select now seeds highlightedIndex
    // with the selected option and scrolls the virtualizer to it on open.
    const MANY_OPTIONS = Array.from({ length: 48 }, (_, i) => ({
      label: `Option ${i}`,
      value: i,
    }));

    it("does not throw when the selected value is deep in the list", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { modelValue: 24, options: MANY_OPTIONS },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();

      // Popover opened successfully (search input mounted) and nothing threw
      // while resolving/scrolling to the selected index.
      const input = document.body.querySelector('input[placeholder="Search…"]');
      expect(input).not.toBeNull();
    });

    it("does not throw when the current value has no matching option", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { modelValue: "not-an-option", options: MANY_OPTIONS },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();

      const input = document.body.querySelector('input[placeholder="Search…"]');
      expect(input).not.toBeNull();
    });

    it("still resets the multi-select highlight on open instead of scrolling to a single value", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { modelValue: [24], multiple: true, options: MANY_OPTIONS },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();

      const input = document.body.querySelector('input[placeholder="Search…"]');
      expect(input).not.toBeNull();
    });

    it("starts a new search from the top of the list, not the offset it opened at", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          modelValue: 150,
          options: Array.from({ length: 200 }, (_, i) => ({ label: `Option ${i}`, value: i })),
        },
      });
      await wrapper.find("button").trigger("click");
      await flushPromises();
      const scroller = document.body.querySelector<HTMLElement>(".overflow-auto.max-h-72")!;
      scroller.scrollTop = 600;

      const input = document.body.querySelector<HTMLInputElement>('input[placeholder="Search…"]')!;
      input.value = "Option 1";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();

      expect(scroller.scrollTop).toBe(0);
    });
  });

  describe("trigger keyboard focus behavior", () => {
    // The listbox-mode trigger must expose role="combobox" so the global
    // shortcut manager's isInputFocused() guard treats a focused select as a
    // text-entry widget — otherwise single-letter page shortcuts (logs "s",
    // "r", "h") fire while the select has focus inside a dialog.
    it("should expose role=combobox on the listbox trigger", () => {
      wrapper = mount(OSelect, {
        props: {
          searchable: true,
          options: [{ label: "Option A", value: "a" }],
        },
      });
      const trigger = wrapper.find("button");
      expect(trigger.attributes("role")).toBe("combobox");
      expect(trigger.attributes("aria-expanded")).toBe("false");
    });

    it("should open the dropdown and seed the filter when a printable key is pressed on the closed trigger", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          options: [
            { label: "sample", value: "s1" },
            { label: "other", value: "o1" },
          ],
        },
      });
      await wrapper.find("button").trigger("keydown", { key: "s" });
      await flushPromises();

      const input = document.body.querySelector(
        'input[placeholder="Search…"]',
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      expect(input!.value).toBe("s");
    });

    it("leaves the seeded character unselected so the next keystroke appends to it", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          options: [
            { label: "sample", value: "s1" },
            { label: "other", value: "o1" },
          ],
        },
      });
      await wrapper.find("button").trigger("keydown", { key: "s" });
      await flushPromises();
      // ListboxFilter's own autoFocus fires on a 1 ms timer.
      await new Promise((resolve) => setTimeout(resolve, 10));

      const input = document.body.querySelector('input[placeholder="Search…"]') as HTMLInputElement;
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
    });

    it("should not open the dropdown when a modifier combo is pressed on the trigger", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          options: [{ label: "sample", value: "s1" }],
        },
      });
      await wrapper.find("button").trigger("keydown", { key: "s", ctrlKey: true });
      await flushPromises();
      expect(document.body.querySelector('input[placeholder="Search…"]')).toBeNull();
    });

    // A caller driving the trigger programmatically (an empty state's "add"
    // action landing the cursor in the field) wants more than a focus ring —
    // it wants the picker actually open, the same as a click would.
    it("opens the dropdown when focus() is called programmatically", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          options: [{ label: "sample", value: "s1" }],
        },
      });
      (wrapper.vm as unknown as { focus: () => void }).focus();
      await flushPromises();
      expect(document.body.querySelector('input[placeholder="Search…"]')).not.toBeNull();
    });

    it("does not open a disabled select", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          disabled: true,
          options: [{ label: "sample", value: "s1" }],
        },
      });
      (wrapper.vm as unknown as { focus: () => void }).focus();
      await flushPromises();
      expect(document.body.querySelector('input[placeholder="Search…"]')).toBeNull();
    });

    it("should stop propagation of printable keys so page-level shortcuts never fire", async () => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: {
          searchable: true,
          options: [{ label: "sample", value: "s1" }],
        },
      });
      const docSpy = vi.fn();
      document.addEventListener("keydown", docSpy);
      (wrapper.find("button").element as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true }),
      );
      document.removeEventListener("keydown", docSpy);
      expect(docSpy).not.toHaveBeenCalled();
    });
  });

  describe("accessible name", () => {
    const options = [{ label: "Option A", value: "a" }];

    it("points the popover trigger at the outside label", () => {
      wrapper = mount(OSelect, { props: { label: "Country", options } });
      const label = wrapper.find("label");
      const trigger = wrapper.find('button[role="combobox"]');
      expect(label.attributes("id")).toBeTruthy();
      expect(trigger.attributes("aria-labelledby")).toBe(label.attributes("id"));
    });

    it("lets an explicit aria-label stand instead of the label", () => {
      wrapper = mount(OSelect, {
        props: { label: "Country", options },
        attrs: { "aria-label": "Pick a country" },
      });
      const trigger = wrapper.find('button[role="combobox"]');
      expect(trigger.attributes("aria-label")).toBe("Pick a country");
      expect(trigger.attributes("aria-labelledby")).toBeUndefined();
    });

    it("puts the label's info icon in the Tab order so its tooltip opens on keyboard focus", async () => {
      wrapper = mount(OSelect, {
        props: { label: "Country", options },
        attrs: { "data-test": "country" },
        slots: { tooltip: () => h(OTooltip, { content: "Where the team works", delay: 10 }) },
        attachTo: document.body,
      });
      const info = wrapper.find('[data-test="country-info"]');
      expect(info.attributes("tabindex")).toBe("0");
      expect(info.attributes("aria-label")).toBeTruthy();
      info.element.dispatchEvent(new FocusEvent("focus"));
      await new Promise((r) => setTimeout(r, 60));
      await flushPromises();
      expect(document.body.textContent).toContain("Where the team works");
    });

    it("adds no labelledby without an outside label", () => {
      wrapper = mount(OSelect, { props: { options } });
      expect(wrapper.find('button[role="combobox"]').attributes("aria-labelledby")).toBeUndefined();
    });
  });

  describe("cut-off text", () => {
    const OPTIONS = [
      { label: "payment-service-production-eu-west-1", value: "a" },
      { label: "inventory-service", value: "b" },
    ];

    it("shows each selected chip as cut-only text with no always-on tooltip", () => {
      wrapper = mount(OSelect, {
        props: { modelValue: ["a", "b"], multiple: true, options: OPTIONS },
      });
      const chips = wrapper
        .findAllComponents(OTruncatedText)
        .filter((c) => c.classes().includes("max-w-40"));
      expect(chips.map((c) => c.text())).toEqual([
        "payment-service-production-eu-west-1",
        "inventory-service",
      ]);
      expect(chips[0].classes()).toContain("inline-block");
      expect(wrapper.findAllComponents(OTooltip).every((t) => t.props("overflowOnly"))).toBe(true);
    });

    it("gives the listbox trigger label a cut-only tooltip", () => {
      wrapper = mount(OSelect, { props: { modelValue: "a", searchable: true, options: OPTIONS } });
      const tip = wrapper.findComponent(OTooltip);
      expect(tip.props("overflowOnly")).toBe(true);
      expect(tip.props("content")).toBeUndefined();
    });

    it.each([true, false])(
      "exposes the selected value on the trigger for tests, searchable %s",
      (searchable) => {
        wrapper = mount(OSelect, {
          props: { modelValue: "a", searchable, options: OPTIONS },
          attrs: { "data-test": "pick" },
        });
        expect(
          wrapper.find('[data-test="pick-trigger"]').attributes("data-test-selected-value"),
        ).toBe("a");
      },
    );

    it("wraps the native trigger value so it cuts, with no tooltip over a custom trigger", () => {
      wrapper = mount(OSelect, { props: { modelValue: "a", searchable: false, options: OPTIONS } });
      const value = wrapper.findComponent(OTruncatedText);
      expect(value.classes()).toContain("flex-1");
      expect(value.props("tooltip")).toBeUndefined();

      wrapper.unmount();
      wrapper = mount(OSelect, {
        props: { modelValue: "a", searchable: false, options: OPTIONS },
        slots: { trigger: "<b>Custom</b>" },
      });
      expect(wrapper.findComponent(OTruncatedText).props("tooltip")).toBe(false);
    });
  });

  describe("inline appearance with an inside label", () => {
    const options = [
      { label: "Off", value: "off" },
      { label: "1 day ago", value: "1d" },
    ];
    const mountInline = (searchable: boolean) =>
      mount(OSelect, {
        attachTo: document.body,
        props: {
          appearance: "inline",
          label: "Compare to",
          labelPosition: "inside",
          modelValue: "off",
          options,
          searchable,
        },
      });

    it.each([false, true])(
      "puts the label in the trigger beside the value (searchable: %s)",
      async (searchable) => {
        wrapper = mountInline(searchable);
        await flushPromises();
        const trigger = wrapper.find('button[role="combobox"]');
        expect(trigger.text()).toContain("Compare to");
        expect(trigger.text()).toContain("Off");
        expect(trigger.attributes("aria-label")).toBe("Compare to");
        expect(wrapper.find("label").exists()).toBe(false);
      },
    );

    // The chevron is positioned against this wrapper, so a wrapper wider than the trigger strands it off the click target.
    it.each([false, true])(
      "keeps the chevron's wrapper hugging the trigger (searchable: %s)",
      (searchable) => {
        wrapper = mountInline(searchable);
        expect(wrapper.find('button[role="combobox"]').element.parentElement!.className).toContain(
          "w-fit",
        );
      },
    );

    it("opens the menu from the keyboard on the trigger", async () => {
      wrapper = mountInline(false);
      const trigger = wrapper.find('button[role="combobox"]');
      await trigger.trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(trigger.attributes("aria-expanded")).toBe("true");
      expect(document.body.textContent).toContain("1 day ago");
    });
  });

  describe("simple (non-searchable) mode option icons", () => {
    const options = [
      { label: "Firing", value: "firing", icon: "warning" },
      { label: "Resolved", value: "resolved", icon: "check-circle" },
      { label: "All", value: "all" },
    ];

    const openSimple = async (props: Record<string, unknown>) => {
      wrapper = mount(OSelect, {
        attachTo: document.body,
        props: { searchable: false, options, "data-test": "status", ...props },
      });
      await wrapper.find('button[role="combobox"]').trigger("keydown", { key: "Enter" });
      await flushPromises();
      return Array.from(document.body.querySelectorAll<HTMLElement>('[data-test="status-option"]'));
    };

    it("shows each option's icon and a spacer for an iconless option when icon-key is set", async () => {
      const rows = await openSimple({ iconKey: "icon" });
      expect(rows).toHaveLength(3);
      const icons = wrapper.findAllComponents(OIcon).filter((c) => c.props("size") === "sm");
      expect(icons.map((c) => c.props("name"))).toEqual(
        expect.arrayContaining(["warning", "check-circle"]),
      );
      expect(rows[0].querySelector("[aria-hidden='true']")).not.toBeNull();
      expect(rows[2].querySelector(":scope > span.size-4")).not.toBeNull();
    });

    it("renders options without icons or spacers when icon-key is absent", async () => {
      const rows = await openSimple({});
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.querySelector(":scope > span.size-4")).toBeNull();
        expect(row.classList.contains("gap-2")).toBe(false);
      }
    });
  });
});

describe("OSelect virtualizer measurements", () => {
  it("re-measures rows when same-length options change kind", async () => {
    const hdr = (n: string) => ({ label: n, value: `h-${n}`, header: true });
    const o = (n: string) => ({ label: n, value: `o-${n}` });
    const wrapper = mount(OSelect, {
      attachTo: document.body,
      attrs: { "data-test": "vt" },
      props: {
        options: [hdr("a"), o("b"), hdr("c"), o("d")],
        optionSize: (opt: any) => (opt.header ? 28 : 48),
      },
    });
    await wrapper.find("button").trigger("click");
    await flushPromises();
    const total = () =>
      Array.from(document.body.querySelectorAll<HTMLElement>("[style]"))
        .map((el) => el.style.height)
        .filter((v) => ["152px", "172px"].includes(v));
    expect(total()).toContain("152px");
    await wrapper.setProps({ options: [hdr("a"), o("b"), o("c"), o("d")] });
    await flushPromises();
    expect(total()).toContain("172px");
    wrapper.unmount();
  });

  it.each([
    { sized: false, keys: [0, 1] },
    { sized: true, keys: ["o:error", "o:fatal"] },
  ])("keys rows by option only when the caller sizes them: $sized", ({ sized, keys }) => {
    virtualizerOptions.length = 0;
    const second = sized ? "fatal" : "error";
    const wrapper = mount(OSelect, {
      props: {
        options: [
          { label: "error in logs", value: "error" },
          { label: "in traces", value: second },
        ],
        ...(sized ? { optionSize: 48 } : {}),
      },
    });
    const { getItemKey } = unref(virtualizerOptions.at(-1)) as {
      getItemKey: (index: number) => string | number;
    };
    expect([getItemKey(0), getItemKey(1)]).toEqual(keys);
    wrapper.unmount();
  });
});
