import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import OInput from "./Input/OInput.vue";
import OSelect from "./Select/OSelect.vue";
import OCombobox from "./Combobox/OCombobox.vue";
import OChipInput from "./ChipInput/OChipInput.vue";
import OColor from "./Color/OColor.vue";
import ODate from "./Date/ODate.vue";
import OTime from "./Time/OTime.vue";
import ODateTimeRange from "./DateTimeRange/ODateTimeRange.vue";

const sources = import.meta.glob("./**/*.vue", { eager: true, query: "?raw", import: "default" });

describe("form field focus ring", () => {
  it("hugs a plain field with a 1px ring and keeps the focus border", () => {
    const wrapper = mount(OInput, { props: { modelValue: "" } });
    const classes = wrapper.get("div.items-stretch").classes();
    expect(classes).toContain("focus-within:border-input-border-focus");
    expect(classes).toContain("focus-within:ring-[0.0625rem]");
    expect(classes).toContain("focus-within:ring-focus-ring-accent");
    expect(classes).not.toContain("focus-within:ring-[0.125rem]");
  });

  it("keeps an opaque red ring on an errored field, also 1px", () => {
    const wrapper = mount(OInput, { props: { modelValue: "", error: "Required" } });
    const classes = wrapper.get("div.items-stretch").classes();
    expect(classes).toContain("focus-within:ring-[0.0625rem]");
    expect(classes).toContain("focus-within:ring-input-border-error");
    expect(classes.some((c) => /^focus-within:ring-input-border-error\//.test(c))).toBe(false);
    expect(classes).not.toContain("focus-within:ring-[0.125rem]");
  });

  it("has no ring-[0.125rem] utility in any form control source", () => {
    const offenders = Object.entries(sources)
      .filter(([, source]) => /ring-\[0\.125rem\]/.test(source as string))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  // Inner buttons with a ring-offset keep the keyboard-focus offset ring; only the field's own ring is 1px.
  const twoPxRing = /(^|:)ring-(2|\[0\.125rem\])$/;
  it.each([
    ["OInput", OInput, {}],
    ["OSelect", OSelect, {}],
    ["OCombobox", OCombobox, {}],
    ["OChipInput", OChipInput, { modelValue: [], suggestions: [] }],
    ["OColor", OColor, {}],
    ["ODate", ODate, {}],
    ["OTime", OTime, {}],
    ["ODateTimeRange", ODateTimeRange, {}],
  ] as const)(
    "%s renders no ring-2 / ring-[0.125rem] utility on any element without a ring-offset (popovers closed)",
    (_name, component, props) => {
      const wrapper = mount(component as never, { props, attachTo: document.body });
      const offenders = [wrapper.element, ...wrapper.element.querySelectorAll("*")]
        .map((el) => (el.getAttribute("class") ?? "").split(/\s+/))
        .filter((tokens) => !tokens.some((t) => t.startsWith("ring-offset")))
        .flatMap((tokens) => tokens.filter((t) => twoPxRing.test(t)));
      wrapper.unmount();
      expect(offenders).toEqual([]);
    },
  );
});
