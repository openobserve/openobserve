// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import { defineComponent, h } from "vue";
import { mount } from "@vue/test-utils";
import AlertEditActions from "./AlertEditActions.vue";

const ItemStub = defineComponent({
  emits: ["select"],
  setup(_, { slots, emit, attrs }) {
    return () => h("button", { ...attrs, onClick: () => emit("select") }, slots.default?.());
  },
});

describe("AlertEditActions clone", () => {
  it("pre-fills a default name the server accepts: no spaces", async () => {
    const wrapper = mount(AlertEditActions, {
      props: {
        header: { setFireOpen() {}, fireOpen: false, fireNow() {}, clone() {} } as any,
        name: "cpu_high",
      },
      global: {
        stubs: {
          ODropdownItem: ItemStub,
          ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
          ODialog: { template: "<div><slot /></div>" },
          ExportResourceDialog: true,
        },
      },
    });
    await wrapper.find('[data-test="add-alert-more-clone"]').trigger("click");
    const input = wrapper.findComponent({ name: "OInput" });
    expect(input.props("modelValue")).toBe("cpu_high_copy");
  });
});
