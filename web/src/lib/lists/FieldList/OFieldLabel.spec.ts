import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import OFieldLabel from "./OFieldLabel.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

const render = (type?: string) => {
  const wrapper = mount(OFieldLabel, {
    props: { field: { name: "f", type }, showTypeIcon: true },
  });
  const icon = wrapper.findComponent(OIcon);
  // The hover tooltip names the type with the same text screen readers get.
  expect(icon.findComponent(OTooltip).props("content")).toBe(icon.attributes("aria-label"));
  return { name: icon.props("name"), label: icon.attributes("aria-label") };
};

describe("OFieldLabel type icon", () => {
  it.each([
    "Int8",
    "Int16",
    "Int32",
    "Int64",
    "UInt8",
    "UInt16",
    "UInt32",
    "UInt64",
    "Float16",
    "Float32",
    "Float64",
    "Decimal128(38, 10)",
    "Decimal256(76, 10)",
    "int",
    "float",
    "number",
  ])("shows %s as a number", (type) => {
    expect(render(type)).toEqual({ name: "tag", label: "Number" });
  });

  it.each(["Timestamp(Microsecond, None)", "timestamp", "Date32", "Date64", "Time64(Nanosecond)"])(
    "shows %s as a timestamp",
    (type) => {
      expect(render(type)).toEqual({ name: "schedule", label: "Timestamp" });
    },
  );

  it.each(["Boolean", "bool"])("shows %s as a boolean without a switch glyph", (type) => {
    expect(render(type)).toEqual({ name: "rule", label: "Boolean" });
  });

  it.each(["Utf8", "LargeUtf8", "string", undefined])("shows %s as text", (type) => {
    expect(render(type)).toEqual({ name: "text-fields", label: "Text" });
  });

  it("has no type icon unless asked", () => {
    const wrapper = mount(OFieldLabel, { props: { field: { name: "f", type: "Int64" } } });
    expect(wrapper.findComponent(OIcon).exists()).toBe(false);
  });
});
