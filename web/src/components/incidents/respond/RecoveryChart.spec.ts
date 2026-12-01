import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import { createStore } from "vuex";
import type { IncidentBrief, IncidentRecoveryCheck } from "@/services/incidents";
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

it("scales from the post-fix peak and turns the series neutral during monitoring", async () => {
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
      yAxis: { min: 0 },
      series: [{ lineStyle: { color: chartColor("--color-status-negative") } }],
    });
    expect(options().yAxis.max).toBe(16);

    await wrapper.setProps({ check: { ...check, state: "soaking" } });
    expect(options()).toMatchObject({
      series: [{ lineStyle: { color: chartTextColor() } }],
    });
    expect(wrapper.text()).not.toContain("recorded");
  } finally {
    wrapper.unmount();
  }
});

it("clips pre-fix peaks at the post-fix scale and retains their true tooltip values", async () => {
  const minute = 60_000_000;
  const impact: IncidentBrief["impact"] = {
    availability: "measured",
    source: { kind: "alert" },
    unit: "count",
    series: [
      [at - 11 * minute, 100],
      [at - 10 * minute, 90],
      [at - minute, 5],
      [at, 200],
      [at + minute, 300],
    ],
  };
  const wrapper = mount(RecoveryChart, {
    props: {
      check: { ...check, source: "alert", measure: { unit: "count" }, alert_threshold: 20 },
      events: [],
      impact,
      impactStart: at - 20 * minute,
      label: raw("Recovery"),
      timezone: "UTC",
    },
    global: { plugins: [createStore({ state: { theme: "dark" } })] },
  });
  try {
    await flushPromises();
    const chart = { name: "ChartRenderer" };
    await vi.waitFor(() => expect(wrapper.findComponent(chart).exists()).toBe(true));
    const options = () => wrapper.getComponent(chart).props("data").options;
    expect(options().yAxis).toMatchObject({ min: 0, max: 40 });
    const series = options().series[0];
    expect(series).toMatchObject({
      encode: { x: "timestamp", y: "plotted", tooltip: "actual" },
      showSymbol: true,
      data: [
        { value: [(at - 10 * minute) / 1_000, 40, 90], symbol: "triangle" },
        [(at - minute) / 1_000, 5, 5],
        [at / 1_000, 11.2, 11.2],
      ],
    });
    const tooltipIndex = series.dimensions.indexOf(series.encode.tooltip);
    expect(options().tooltip.valueFormatter(series.data[0].value[tooltipIndex])).toBe("90 count");
    expect(wrapper.text()).toContain("off scale ↑");

    await wrapper.setProps({ impactStart: at - 5 * minute });
    expect(options().series[0].data).toEqual([
      [(at - minute) / 1_000, 5, 5],
      [at / 1_000, 11.2, 11.2],
    ]);
    expect(options().series[0].showSymbol).toBe(false);
    expect(wrapper.text()).not.toContain("off scale ↑");
  } finally {
    wrapper.unmount();
  }
});

it.each<{
  name: string;
  source: NonNullable<NonNullable<IncidentBrief["impact"]>["source"]>;
  checkSource: string;
  measureUnit: string;
}>([
  { name: "different source", source: { kind: "alert" }, checkSource: "query", measureUnit: "%" },
  { name: "different unit", source: { kind: "alert" }, checkSource: "alert", measureUnit: "count" },
  {
    name: "SLO errors versus success",
    source: { kind: "slo", id: "slo-1", name: "Checkout" },
    checkSource: "slo",
    measureUnit: "%",
  },
  {
    name: "request spans versus all spans",
    source: { kind: "traces_red", service: "checkout", stream: "spans" },
    checkSource: "traces_red",
    measureUnit: "%",
  },
])("omits pre-fix points for $name", async ({ source, checkSource, measureUnit }) => {
  const wrapper = mount(RecoveryChart, {
    props: {
      check: { ...check, source: checkSource, measure: { unit: measureUnit } },
      events: [],
      impact: {
        availability: "measured",
        source,
        unit: "percent",
        series: [[at - 60_000_000, 90]],
      },
      label: raw("Recovery"),
      timezone: "UTC",
    },
    global: { plugins: [createStore({ state: { theme: "dark" } })] },
  });
  try {
    await flushPromises();
    const chart = { name: "ChartRenderer" };
    await vi.waitFor(() => expect(wrapper.findComponent(chart).exists()).toBe(true));
    expect(wrapper.getComponent(chart).props("data").options.series[0].data).toEqual([
      [at / 1_000, 11.2, 11.2],
    ]);
    expect(wrapper.text()).not.toContain("off scale ↑");
  } finally {
    wrapper.unmount();
  }
});
