// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import DowntimeTargetsCell from "./DowntimeTargetsCell.vue";

describe("DowntimeTargetsCell", () => {
  it("ends a long chip label with an ellipsis and keeps the full text in its tooltip", () => {
    const tag = "team:" + "payments-platform-".repeat(8);
    const wrapper = mount(DowntimeTargetsCell, {
      props: { targets: [{ module: "alerts", folders: { kind: "all" }, tags: [tag] }] },
      global: { plugins: [store] },
    });
    const chip = wrapper.get('[data-test="downtime-targets-alerts"]');
    const label = chip.get("span.truncate");
    expect(label.classes()).toContain("min-w-0");
    expect(label.text()).toContain(tag);
    const tooltip = chip.findComponent({ name: "OTooltip" });
    expect(tooltip.exists()).toBe(true);
    expect(String(tooltip.props("content"))).toContain(tag);
    wrapper.unmount();
  });
});
