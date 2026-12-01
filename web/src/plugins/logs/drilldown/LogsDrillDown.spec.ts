// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { ref, type Ref } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import { fieldChartStorageKey, resetFieldChartOverrides } from "@/utils/fieldChartKind";
import LogsDrillDown from "./LogsDrillDown.vue";
import type { DrillDownAnalysisState, DrillDownRange, DrillDownRow } from "./types";

const mocks = vi.hoisted(() => ({
  state: null as Ref<DrillDownAnalysisState> | null,
  run: vi.fn(),
  cancel: vi.fn(),
  loadBins: vi.fn(),
  scoreFields: vi.fn(),
  rescoreField: vi.fn(),
}));

// `__esModule` is load-bearing: the components reach this through defineAsyncComponent.
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    props: ["data", "label"],
    emits: ["updated:dataZoom", "click"],
    template: '<div class="chart-renderer-stub" />',
  },
}));

vi.mock("./useDrilldownAnalysis", () => ({
  useDrilldownAnalysis: () => ({
    state: mocks.state,
    run: mocks.run,
    cancel: mocks.cancel,
    loadBins: mocks.loadBins,
    scoreFields: mocks.scoreFields,
    rescoreField: mocks.rescoreField,
  }),
}));

const RANGE_START = 1_700_000_000_000_000;
const STEP = 100_000;
const range: DrillDownRange = { start: RANGE_START, end: RANGE_START + 10 * STEP };

const categoricalRow = (field: string, score: number): DrillDownRow => ({
  field,
  kind: "categorical",
  score,
  selectionCoverage: 1,
  baselineCoverage: 1,
  values: [
    {
      value: "500",
      raw: "500",
      selectionCount: 18,
      baselineCount: 3,
      selectionShare: 0.18,
      baselineShare: 0.03,
    },
    {
      value: "(no value)",
      raw: null,
      selectionCount: 2,
      baselineCount: 0,
      selectionShare: 0.02,
      baselineShare: 0,
    },
  ],
  bins: [],
  binsLoading: false,
  pinned: false,
});

const makeState = (): DrillDownAnalysisState => ({
  sides: { mode: "brush", common: "", selection: "a", baseline: "b" },
  comparing: true,
  histogram: Array.from({ length: 10 }, (_, i) => ({ ts: RANGE_START + i * STEP, count: i + 1 })),
  histogramInterval: null,
  histogramLoading: false,
  rows: [categoricalRow("status", 0.6), categoricalRow("service", 0.2)],
  pendingFields: 0,
  together: null,
  selectionTotal: 100,
  baselineTotal: 900,
  errorsPresetAvailable: false,
  error: null,
});

let wrapper: VueWrapper | null = null;

const mountDrillDown = (
  selection: DrillDownRange | null = null,
  extra: Record<string, unknown> = {},
  slots: Record<string, string> = {},
) => {
  wrapper = mount(LogsDrillDown, {
    attachTo: document.body,
    slots,
    props: {
      streamName: "app_logs",
      streamType: "logs",
      range,
      baseFilter: "",
      fields: [{ name: "status" }, { name: "service" }],
      samples: [],
      pinned: [],
      selection,
      preset: null,
      hideBaselineOnly: false,
      runKey: 0,
      ...extra,
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        ...dropdownStubs,
        ODropdownSeparator: { name: "ODropdownSeparator", template: "<hr />" },
        ODropdownSub: {
          name: "ODropdownSub",
          template: "<div><slot name='trigger' /><slot /></div>",
        },
      },
    },
  });
  return wrapper;
};

describe("LogsDrillDown", () => {
  beforeAll(async () => {
    await import("@/components/dashboards/panels/ChartRenderer.vue");
  });

  beforeEach(() => {
    mocks.state = ref(makeState());
    mocks.run.mockClear();
    mocks.cancel.mockClear();
    mocks.scoreFields.mockClear();
    mocks.rescoreField.mockClear();
    localStorage.clear();
    resetFieldChartOverrides();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    store.state.timezone = "UTC";
  });

  it("runs the analysis on mount with the org and timestamp column", () => {
    mountDrillDown();

    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run.mock.calls[0][0]).toMatchObject({
      org: "default",
      streamName: "app_logs",
      timestampColumn: "_timestamp",
      range,
    });
  });

  it("renders ranked cards whose value rows pair a baseline bar above a selection bar", async () => {
    mountDrillDown();
    await flushPromises();

    const cards = wrapper!.findAll('[data-test="logs-drilldown-card"]');
    expect(cards.map((card) => card.attributes("data-field"))).toEqual(["status", "service"]);
    const firstValue = cards[0].findAll('[data-test="logs-drilldown-value"]')[0];
    const bars = firstValue.findAllComponents(OProgressBar);
    expect(bars.map((bar) => bar.attributes("data-test"))).toEqual([
      "logs-drilldown-value-baseline",
      "logs-drilldown-value-selection",
    ]);
    expect(bars.map((bar) => bar.props("value"))).toEqual([0.03, 0.18]);
    expect(firstValue.text()).toContain("18% · 3%");
  });

  it("opens a value's actions from a click on its row", async () => {
    mountDrillDown();
    await flushPromises();

    await wrapper!
      .find('[data-field="status"] [data-test="logs-drilldown-value"]')
      .trigger("click", { clientX: 20, clientY: 30 });
    await flushPromises();
    await wrapper!.find('[data-test="logs-drilldown-point-exclude"]').trigger("click");

    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "exclude", field: "status", raw: "500" },
    ]);
  });

  it("emits an include action from a value menu", async () => {
    mountDrillDown();

    await wrapper!.findAll('[data-test="logs-drilldown-include"]')[0].trigger("click");

    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "include", field: "status", raw: "500" },
    ]);
  });

  it("draws every bucket in the user's zone without pinning the axis once the interval is known", async () => {
    mocks.state!.value.histogramInterval = STEP;
    store.state.timezone = "Asia/Kolkata";
    mountDrillDown();
    await flushPromises();
    const strip = wrapper!
      .findAllComponents({ name: "ChartRenderer" })
      .find((chart) => chart.props("label") === "Events over time");
    const options = strip!.props("data").options as {
      xAxis: Record<string, unknown>;
      series: { data: { value: [number, number] }[] }[];
    };
    const shift = 5.5 * 3600 * 1000;

    expect(options.xAxis.min).toBeUndefined();
    expect(options.series[0].data[0].value).toEqual([RANGE_START / 1000 + shift, 1]);

    strip!.vm.$emit("updated:dataZoom", {
      start: (RANGE_START + 2.2 * STEP) / 1000 + shift,
      end: (RANGE_START + 4.5 * STEP) / 1000 + shift,
    });

    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([
      { start: RANGE_START + 2 * STEP, end: RANGE_START + 5 * STEP - 1 },
    ]);
  });

  it("emits the brushed window snapped to whole buckets", async () => {
    mountDrillDown();
    await flushPromises();
    const strip = wrapper!
      .findAllComponents({ name: "ChartRenderer" })
      .find((chart) => chart.props("label") === "Events over time");

    strip!.vm.$emit("updated:dataZoom", {
      start: (RANGE_START + 2.2 * STEP) / 1000,
      end: (RANGE_START + 4.5 * STEP) / 1000,
    });

    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([
      { start: RANGE_START + 2 * STEP, end: RANGE_START + 5 * STEP - 1 },
    ]);
  });

  it("opens a numeric bin's menu from a bar click and shows its logs", async () => {
    mocks.state!.value.rows = [
      {
        field: "latency",
        kind: "numeric",
        score: 0.4,
        selectionCoverage: 1,
        baselineCoverage: 1,
        values: [],
        bins: [
          { from: 0, to: 10, selectionShare: 0.2, baselineShare: 0.6 },
          { from: 10, to: 20, selectionShare: 0.8, baselineShare: 0.4 },
        ],
        binsLoading: false,
        selectionMedian: 12,
        baselineMedian: 6,
        pinned: false,
      },
    ];
    mountDrillDown();
    await flushPromises();
    const bins = wrapper!
      .findAllComponents({ name: "ChartRenderer" })
      .find((chart) => chart.props("label") === "latency");
    const series = bins!.props("data").options.series as Record<string, unknown>[];
    expect(series.map((entry) => entry.barGap ?? entry.stack ?? null)).toEqual(
      series.map(() => null),
    );
    expect(
      series.map((entry) => (entry.data as { value: number }[]).map((point) => point.value)),
    ).toEqual(
      series.length === 2
        ? [
            [0.6, 0.4],
            [0.2, 0.8],
          ]
        : [[0.2, 0.8]],
    );

    bins!.vm.$emit("click", { dataIndex: 1 });
    await flushPromises();
    await wrapper!.find('[data-test="logs-drilldown-point-bin-show-logs"]').trigger("click");

    expect(wrapper!.emitted("action")?.[0]).toEqual([
      {
        type: "showLogsRange",
        field: "latency",
        from: 10,
        to: 20,
        openStart: undefined,
        openEnd: undefined,
      },
    ]);
  });

  it("labels an empty-string value apart from a missing one", () => {
    mocks.state!.value.rows[0].values[0] = {
      ...mocks.state!.value.rows[0].values[0],
      value: "",
      raw: "",
    };
    mountDrillDown();

    const labels = wrapper!
      .findAll('[data-test="logs-drilldown-entry"]')
      .slice(0, 2)
      .map((entry) => entry.text());
    expect(labels[0]).toContain("(empty)");
    expect(labels[1]).toContain("(no value)");
  });

  it("shows an empty state instead of rows when the selection has no rows", async () => {
    mocks.state!.value.selectionTotal = 0;
    mocks.state!.value.sides = { mode: "errors", common: "", selection: "e", baseline: "b" };
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.text()).toContain("No errors in this range");
    expect(wrapper!.find('[data-test="logs-drilldown-card"]').exists()).toBe(false);
  });

  it("offers every available comparison, ticks the active one and emits a pick", async () => {
    mocks.state!.value.slowPresetAvailable = true;
    mocks.state!.value.slowPresetField = "duration";
    mocks.state!.value.errorsPresetAvailable = true;
    mocks.state!.value.presetRules = { errors: "response_code ≥ 500" };
    mountDrillDown(null, { preset: "errors" });
    await flushPromises();

    const items = wrapper!.findAll('[data-test^="logs-drilldown-preset-"]');
    expect(items.map((item) => item.attributes("data-test"))).toEqual([
      "logs-drilldown-preset-errors",
      "logs-drilldown-preset-slow",
      "logs-drilldown-preset-recent",
    ]);
    expect(wrapper!.find('[data-test="logs-drilldown-preset"]').text()).toContain(
      "Errors vs the rest",
    );
    await wrapper!.find('[data-test="logs-drilldown-preset-slow"]').trigger("click");
    expect(wrapper!.emitted("update:preset")?.[0]).toEqual(["slow"]);
  });

  it("drops the brush when a preset is picked over it", async () => {
    mountDrillDown({ start: RANGE_START + STEP, end: RANGE_START + 2 * STEP });
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-preset-window"]').exists()).toBe(true);
    await wrapper!.find('[data-test="logs-drilldown-preset-recent"]').trigger("click");

    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([null]);
    expect(wrapper!.emitted("update:preset")?.[0]).toEqual(["recent"]);
  });

  it("names each side's rule and row count in the chips", async () => {
    mocks.state!.value.rule = { selection: "response_code ≥ 500", baseline: "everything else" };
    mocks.state!.value.selectionTotal = 674;
    mocks.state!.value.baselineTotal = 4_700_000;
    mountDrillDown();
    await flushPromises();

    const selected = wrapper!.find('[data-test="logs-drilldown-selected-chip"]').text();
    const baseline = wrapper!.find('[data-test="logs-drilldown-baseline-chip"]').text();
    expect(selected).toContain("response_code ≥ 500");
    expect(selected).toContain("674 rows");
    expect(baseline).toContain("everything else");
    expect(baseline).toContain("4.7M rows");
  });

  it("switches a panel to a histogram, stores the choice and rescores only that field", async () => {
    mountDrillDown();
    await flushPromises();

    await wrapper!
      .find('[data-field="status"] [data-test="logs-drilldown-card-chart-kind"]')
      .trigger("click");

    expect(mocks.rescoreField).toHaveBeenCalledWith("status");
    expect(mocks.run).toHaveBeenCalledTimes(1);
    const key = fieldChartStorageKey({ org: "default", streamType: "logs", stream: "app_logs" });
    expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ status: "numeric" });
  });

  it("forgets the override when a panel goes back to its default chart", async () => {
    mocks.state!.value.rows = [{ ...categoricalRow("status", 0.6), kind: "numeric" }];
    mountDrillDown();
    await flushPromises();

    await wrapper!
      .find('[data-field="status"] [data-test="logs-drilldown-card-chart-kind"]')
      .trigger("click");

    const key = fieldChartStorageKey({ org: "default", streamType: "logs", stream: "app_logs" });
    expect(localStorage.getItem(key)).toBeNull();
    expect(mocks.rescoreField).toHaveBeenCalledWith("status");
  });

  it("offers no histogram for a field whose type holds no numbers", async () => {
    mocks.state!.value.rows = [{ ...categoricalRow("status", 0.6), numericCapable: false }];
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-card-chart-kind"]').exists()).toBe(false);
  });

  it("shows no pin controls and puts the sidebar-top slot above the field search", async () => {
    mountDrillDown(null, {}, { "sidebar-top": '<div data-test="stream-slot" />' });
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-card-pin"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-card-pinned"]').exists()).toBe(false);
    const sidebar = wrapper!.find('[data-test="logs-drilldown-dimensions"]');
    expect(sidebar.find('[data-test="stream-slot"]').exists()).toBe(true);

    await wrapper!.find('[data-test="logs-drilldown-dimensions-toggle"]').trigger("click");
    expect(wrapper!.find('[data-test="logs-drilldown-dimensions"]').exists()).toBe(false);
  });

  it("hides a card closed with its remove button", async () => {
    mountDrillDown();

    await wrapper!
      .find('[data-field="status"] [data-test="logs-drilldown-card-remove"]')
      .trigger("click");

    const fields = wrapper!
      .findAll('[data-test="logs-drilldown-card"]')
      .map((card) => card.attributes("data-field"));
    expect(fields).toEqual(["service"]);
  });

  it("pins a field checked in the dimensions list and hides one unchecked", async () => {
    mountDrillDown();
    await flushPromises();

    await wrapper!
      .find(
        '[data-test="logs-drilldown-dimension-checkbox-status"] button, [data-test="logs-drilldown-dimension-checkbox-status"]',
      )
      .trigger("click");
    await flushPromises();
    expect(
      wrapper!.findAll('[data-test="logs-drilldown-card"]').map((c) => c.attributes("data-field")),
    ).toEqual(["service"]);
    expect(wrapper!.find('[data-test="logs-drilldown-dimensions-count"]').text()).toContain(
      "1 selected",
    );
  });

  it("keeps panels and dimensions in rank order whatever is pinned", async () => {
    mocks.state!.value.rows = [
      { ...categoricalRow("service", 0.2), pinned: true },
      categoricalRow("status", 0.6),
    ];
    mountDrillDown();
    await flushPromises();

    const cards = wrapper!
      .findAll('[data-test="logs-drilldown-card"]')
      .map((card) => card.attributes("data-field"));
    expect(cards).toEqual(["status", "service"]);
    const dimensions = wrapper!
      .findAll('[data-test^="logs-drilldown-dimension-checkbox-"]')
      .map((item) => item.attributes("data-test"));
    expect(dimensions.slice(0, 2)).toEqual([
      "logs-drilldown-dimension-checkbox-status",
      "logs-drilldown-dimension-checkbox-service",
    ]);
  });

  it("leaves ID-like fields unchecked by default", async () => {
    mocks.state!.value.rows = [categoricalRow("request_id", 0.9), categoricalRow("status", 0.6)];
    mountDrillDown();
    await flushPromises();

    const cards = wrapper!
      .findAll('[data-test="logs-drilldown-card"]')
      .map((card) => card.attributes("data-field"));
    expect(cards).toEqual(["status"]);
  });

  it("checks a scored field without running the analysis again", async () => {
    vi.useFakeTimers();
    mocks.state!.value.rows = [
      categoricalRow("status", 0.6),
      ...Array.from({ length: 12 }, (_, i) => categoricalRow(`field_${i}`, 0.5 - i * 0.01)),
      categoricalRow("late", 0.01),
    ];
    mountDrillDown();
    await flushPromises();

    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-late"]').trigger("click");
    expect(wrapper!.emitted("update:pinned")?.[0]).toEqual([["late"]]);
    await wrapper!.setProps({ pinned: ["late"] });
    vi.advanceTimersByTime(500);
    await flushPromises();

    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.scoreFields).not.toHaveBeenCalled();
    expect(wrapper!.find('[data-field="late"][data-test="logs-drilldown-card"]').exists()).toBe(
      true,
    );
    vi.useRealTimers();
  });

  it("scores a checked field that has no result yet", async () => {
    mountDrillDown();
    await flushPromises();

    await wrapper!.setProps({
      fields: [{ name: "status" }, { name: "service" }, { name: "zone" }],
    });
    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-zone"]').trigger("click");

    expect(mocks.scoreFields).toHaveBeenCalledWith(["zone"]);
  });

  it("clears the selection on Escape", async () => {
    mountDrillDown({ start: RANGE_START + STEP, end: RANGE_START + 2 * STEP });

    await wrapper!.find('[data-test="logs-drilldown"]').trigger("keydown", { key: "Escape" });

    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([null]);
  });

  it("leaves the selection alone on Escape inside a text input", async () => {
    mountDrillDown({ start: RANGE_START + STEP, end: RANGE_START + 2 * STEP });
    const input = document.createElement("input");
    wrapper!.find('[data-test="logs-drilldown"]').element.appendChild(input);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(wrapper!.emitted("update:selection")).toBeUndefined();
  });

  it("emits a summary every time a run completes", async () => {
    mountDrillDown();

    mocks.state!.value.runId = 1;
    await flushPromises();
    mocks.state!.value.runId = 2;
    await flushPromises();

    expect(wrapper!.emitted("summary")).toHaveLength(2);
    expect(wrapper!.emitted("summary")?.[0]?.[0]).toMatchObject({
      rows: mocks.state!.value.rows,
      together: null,
    });
  });
});
