// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { computed } from "vue";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { useIntentState } from "@/composables/alerts/useIntentState";
import AlertDefaultsLine from "./AlertDefaultsLine.vue";

const mountLine = (value: string, group: string) => {
  const form = {
    useStore: <R>(pick: (s: any) => R) =>
      computed(() => pick({ values: { stream_name: "default", stream_type: "logs" } })),
  };
  const state = useIntentState(form as never);
  state.intent = "countWhere";
  Object.assign(state.slots, { field: "service", values: [value], groups: [group] });
  return mount(AlertDefaultsLine, {
    props: {
      defaults: {
        targets: raw("ops"),
        every: raw("10 min"),
        repeat: raw("10 min"),
        group: raw(group),
        short: { targets: raw("ops"), group: raw(group) },
      },
    },
    global: {
      plugins: [i18n],
      provide: { [FORM_CONTEXT_KEY as symbol]: form },
      stubs: {
        OTooltip: { props: ["content"], template: '<i data-tip :data-content="content" />' },
      },
    },
  });
};

describe("AlertDefaultsLine", () => {
  it("shows short names whole, with nothing on hover", () => {
    const wrapper = mountLine("gateway-helm", "k8s_app_instance");
    expect(wrapper.get('[data-test="add-alert-defaults-watches"]').text()).toBe(
      "Count of gateway-helm events per k8s_app_instance",
    );
    expect(wrapper.find("[data-tip]").exists()).toBe(false);
  });

  it("cuts each long name in its middle and gives the whole sentence on hover", () => {
    const value = `payments-${"x".repeat(80)}-prod`;
    const group = `k8s_${"y".repeat(80)}_instance`;
    const watches = mountLine(value, group).get('[data-test="add-alert-defaults-watches"]');
    expect(watches.text()).toMatch(/^Count of payments-x+…x+-prod events per k8s_y+…y+_instance$/);
    expect(watches.text().length).toBeLessThan(85);
    expect(watches.get("[data-tip]").attributes("data-content")).toBe(
      `Count of ${value} events per ${group}`,
    );
  });
});
