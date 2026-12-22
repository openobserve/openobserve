// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import CompositeAlertPreview from "./CompositeAlertPreview.vue";
import i18n from "@/locales";

const diagnostic = (overrides: Record<string, unknown> = {}) => ({
  alert_id: "id-a",
  name: "High error rate",
  alert_type: "scheduled",
  folder_id: "default",
  enabled: true,
  accessible: true,
  level: "critical",
  level_at: 1_786_500_000_000_000,
  stale_deadline: 1_786_500_180_000_000,
  effective_cadence_seconds: 60,
  stale: false,
  truth: true,
  ...overrides,
});

const preview = (
  children: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) => ({
  valid: true,
  canonical_expression: "({id-a} && {id-b})",
  result: true,
  result_level: "critical",
  stale_child_policy: "use_last_state",
  warning_counts_as_firing: true,
  children,
  warnings: [],
  errors: [],
  ...overrides,
});

const mountPreview = (value: Record<string, unknown>) =>
  mount(CompositeAlertPreview, {
    props: { preview: value },
    global: { plugins: [i18n] },
  });

describe("CompositeAlertPreview", () => {
  it("renders server validation errors and warning diagnostics without treating warnings as blockers", () => {
    const wrapper = mountPreview(
      preview([diagnostic({ enabled: false })], {
        valid: false,
        result: null,
        result_level: null,
        warnings: [{ code: "child_disabled", child_alert_id: "id-a" }],
        errors: [{ code: "child_is_composite", message: "Child alert c1 is a composite alert" }],
      }),
    );

    expect(
      wrapper.find('[data-test="alerts-composite-preview-warning-child_disabled"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-test="alerts-composite-preview-error-child_is_composite"]').text(),
    ).toContain("Child alert c1 is a composite alert");
    expect(
      wrapper.find('[data-test="alerts-composite-preview-result"]').attributes("aria-live"),
    ).toBe("polite");
  });

  it("surfaces a stale child as a compact banner", () => {
    const wrapper = mountPreview(
      preview([
        diagnostic({
          stale: true,
          truth: true,
          policy_decision: "used_last_state",
        }),
      ]),
    );
    const banner = wrapper.find('[data-test="alerts-composite-preview-stale-id-a"]');

    expect(banner.exists()).toBe(true);
    expect(banner.text()).toMatch(/stale/i);
    expect(banner.text()).toContain("High error rate");
  });

  it("spells operators as AND/OR words, never && or ||", () => {
    const wrapper = mount(CompositeAlertPreview, {
      props: {
        preview: preview([diagnostic(), diagnostic({ alert_id: "id-b", name: "Slow" })]),
        expression: "{id-a} && {id-b} || {id-a}",
        selectedChildren: [
          { alert_id: "id-a", name: "High error rate" },
          { alert_id: "id-b", name: "Slow" },
        ],
      },
      global: { plugins: [i18n] },
    });
    const text = wrapper.text();
    expect(text).not.toMatch(/&&|\|\|/);
    expect(wrapper.get('[data-test="alerts-composite-preview-steps"]').text()).toContain(
      "A AND B OR A",
    );
  });

  it("stays quiet for a fresh child", () => {
    const wrapper = mountPreview(preview([diagnostic()]));

    expect(wrapper.find('[data-test="alerts-composite-preview-stale-id-a"]').exists()).toBe(false);
  });

  it("uses theme tokens rather than a theme-specific render branch", async () => {
    document.documentElement.classList.add("dark");
    const dark = mountPreview(preview([diagnostic()])).html();
    document.documentElement.classList.remove("dark");
    const light = mountPreview(preview([diagnostic()])).html();

    expect(dark).toBe(light);
    expect(dark).not.toContain("body--dark");
  });
});
