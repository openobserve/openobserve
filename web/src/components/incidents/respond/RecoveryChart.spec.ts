import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import { createStore } from "vuex";
import type { IncidentRecoveryCheck } from "@/services/incidents";
import { raw } from "@/types/i18n";
import { chartColor, chartTextColor } from "@/utils/chartTheme";
import RecoveryChart from "./RecoveryChart.vue";

vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: { name: "ChartRenderer", props: ["data"], template: "<div />" },
}));

const at = 1_700_000_000_000_000;
const check: IncidentRecoveryCheck = {
  check_id: "check-1",
  attempt_id: "attempt-1",
  state: "checking",
  timestamps: {
    created_at: at,
    updated_at: at,
    trigger_at: at,
    effect_from_at: at,
    deadline_at: at + 600_000_000,
    verified_at: null,
    soak_until: null,
    last_checked_at: at,
    pass_started_at: null,
  },
  measure: { unit: "%" },
  recent_samples: [
    {
      ts: at,
      verdict: "breach",
      value: 11.2,
      volume_pct: 100,
      cv: 1,
      generation: 1,
      eligible: true,
      verification_blocked: false,
    },
  ],
};

it("rounds the recovery axis and turns the whole series neutral during monitoring", async () => {
  await import("@/components/dashboards/panels/ChartRenderer.vue");
  const wrapper = mount(RecoveryChart, {
    props: { check, events: [], label: raw("Recovery"), timezone: "UTC" },
    global: { plugins: [createStore({ state: { theme: "dark" } })] },
  });
  try {
    await flushPromises();
    const chart = { name: "ChartRenderer" };
    await vi.waitFor(() => expect(wrapper.findComponent(chart).exists()).toBe(true));
    const options = () => wrapper.getComponent(chart).props("data").options;
    expect(options()).toMatchObject({
      backgroundColor: "transparent",
      yAxis: { min: 0, max: 16, interval: 8 },
      series: [{ lineStyle: { color: chartColor("--color-status-negative") } }],
    });

    await wrapper.setProps({ check: { ...check, state: "soaking" } });
    expect(options()).toMatchObject({
      series: [{ lineStyle: { color: chartTextColor() } }],
    });
    expect(wrapper.text()).not.toContain("recorded");
  } finally {
    wrapper.unmount();
  }
});
