// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import OCheckbox from "./OCheckbox.vue";

describe("OCheckbox", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  it("renders without errors", () => {
    wrapper = mount(OCheckbox);
    expect(wrapper.exists()).toBe(true);
  });

  // The label re-clicks the box when a click's target leaves the page mid-click, re-checking it.
  it.each([
    [true, "checked"],
    ["indeterminate", "indeterminate"],
  ] as const)("lets a click on the %s mark reach the box itself", (modelValue) => {
    wrapper = mount(OCheckbox, { props: { modelValue } });
    const mark = wrapper.find('[role="checkbox"] > span');
    expect(mark.exists()).toBe(true);
    expect(mark.classes()).toContain("pointer-events-none");
  });

  it("renders a label when provided via prop", () => {
    wrapper = mount(OCheckbox, { props: { label: "Accept terms" } });
    expect(wrapper.text()).toContain("Accept terms");
  });

  it("names the control with ariaLabel when there is no visible label", () => {
    // A checkbox on a card cannot carry visible text, and the wrapping <label>
    // does not name a `button[role=checkbox]` — only an explicit aria-label on
    // that button does.
    wrapper = mount(OCheckbox, { props: { ariaLabel: "Select Pod OOM Killed" } });
    expect(wrapper.find('[role="checkbox"]').attributes("aria-label")).toBe(
      "Select Pod OOM Killed",
    );
  });

  it("leaves the control unnamed by aria when a visible label is used instead", () => {
    wrapper = mount(OCheckbox, { props: { label: "Accept terms" } });
    expect(wrapper.find('[role="checkbox"]').attributes("aria-label")).toBeUndefined();
  });

  it("renders a label slot when provided", () => {
    wrapper = mount(OCheckbox, {
      slots: { label: "<span>Custom label</span>" },
    });
    expect(wrapper.html()).toContain("Custom label");
  });

  it("emits update:modelValue with true when clicked on unchecked checkbox", async () => {
    wrapper = mount(OCheckbox, { props: { modelValue: false } });
    await wrapper.find("button").trigger("click");
    const emitted = wrapper.emitted("update:modelValue");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toBe(true);
  });

  it("is disabled when disabled prop is true", () => {
    wrapper = mount(OCheckbox, { props: { disabled: true } });
    const root = wrapper.find("button");
    expect(root.attributes("disabled")).toBeDefined();
  });

  it("draws a locked tick with the disabled-checked tokens", () => {
    wrapper = mount(OCheckbox, { props: { modelValue: true, disabled: true } });
    expect(wrapper.find("button").classes()).toContain(
      "disabled:data-[state=checked]:bg-checkbox-checked-disabled-bg",
    );
    expect(wrapper.find("button span").classes()).toContain("text-checkbox-checked-disabled-fg");
  });

  it("applies sm size classes", () => {
    wrapper = mount(OCheckbox, { props: { size: "sm" } });
    expect(wrapper.find("button").classes()).toContain("size-3.5");
  });

  it("applies xs size classes", () => {
    wrapper = mount(OCheckbox, { props: { size: "xs" } });
    expect(wrapper.find("button").classes()).toContain("size-3");
  });

  it("applies md size classes by default", () => {
    wrapper = mount(OCheckbox);
    expect(wrapper.find("button").classes()).toContain("size-4");
  });

  it("supports val alias with array model", async () => {
    wrapper = mount(OCheckbox, {
      props: {
        modelValue: ["a"],
        val: "b",
      },
    });

    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toEqual(["a", "b"]);
  });

  it("supports custom true/false values", async () => {
    wrapper = mount(OCheckbox, {
      props: {
        modelValue: "N",
        trueValue: "Y",
        falseValue: "N",
      },
    });

    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toBe("Y");
  });
});
