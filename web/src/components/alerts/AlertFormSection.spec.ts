// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import AlertFormSection from "./AlertFormSection.vue";

const mountSection = (props: Record<string, unknown> = {}, slots = {}) =>
  mount(AlertFormSection, {
    props: { id: "condition", title: raw("T"), help: raw("H"), ...props },
    slots,
    global: { plugins: [i18n] },
  });

describe("AlertFormSection", () => {
  it("has no Back or Next buttons: sections replaced the step flow", () => {
    const wrapper = mountSection({}, { default: '<input data-test="last-field" />' });
    const card = wrapper.get('[data-test="add-alert-section-condition-card"]');
    expect(card.find('[data-test="add-alert-step-back"]').exists()).toBe(false);
    expect(card.find('[data-test="add-alert-step-next"]').exists()).toBe(false);
    expect(card.find('[data-test="add-alert-section-condition-prev"]').exists()).toBe(false);
    expect(card.find('[data-test="add-alert-section-condition-next"]').exists()).toBe(false);
  });

  it("shows the title and the about button on an open section", () => {
    const wrapper = mountSection();
    expect(wrapper.get('[data-test="add-alert-section-condition-title"]').text()).toBe("T");
    expect(wrapper.find('[data-test="add-alert-section-condition-about"]').exists()).toBe(true);
  });

  it("a locked section keeps its header and shows the locked line, without the about button", () => {
    const wrapper = mountSection({ lockedText: raw("Finish step 1") });
    expect(wrapper.get('[data-test="add-alert-section-condition-locked"]').text()).toContain(
      "Finish step 1",
    );
    expect(wrapper.find('[data-test="add-alert-section-condition-about"]').exists()).toBe(false);
  });

  it("shows section errors in the header", () => {
    const wrapper = mountSection({ errorText: raw("2 errors") });
    expect(wrapper.get('[data-test="add-alert-section-condition-errors"]').text()).toBe("2 errors");
  });
});
