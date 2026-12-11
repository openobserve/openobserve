import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import ODropdownSeparator from "./ODropdownSeparator.vue";

describe("ODropdownSeparator", () => {
  it("renders a separator element", () => {
    const wrapper = mount(ODropdownSeparator);
    expect(wrapper.element).toBeTruthy();
  });

  it("applies separator bg class", () => {
    const wrapper = mount(ODropdownSeparator);
    expect(wrapper.classes().join(" ")).toContain("bg-dropdown-separator");
  });

  it("keeps the default spacing unless compact is set", () => {
    expect(mount(ODropdownSeparator).classes()).toContain("my-1");
    const compact = mount(ODropdownSeparator, { props: { compact: true } });
    expect(compact.classes()).toContain("my-[0.09375rem]");
    expect(compact.classes()).not.toContain("my-1");
  });
});
