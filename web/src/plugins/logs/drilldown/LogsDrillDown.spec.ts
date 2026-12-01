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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { ref, type Ref } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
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

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    props: ["panelSchema", "injectedPromqlData", "selectedTimeObj", "variablesData"],
    emits: ["chart-click", "updated:data-zoom"],
    template: '<div class="panel-schema-renderer-stub" />',
  },
}));

interface PanelStub {
  props: (key: string) => unknown;
  vm: { $emit: (event: string, payload: unknown) => void };
}

type InjectedRows = { data: Record<string, unknown>[][] };

const panels = (): PanelStub[] =>
  wrapper!.findAllComponents({ name: "PanelSchemaRenderer" }) as unknown as PanelStub[];

const panelById = (id: string): PanelStub | undefined =>
  panels().find((panel) => (panel.props("panelSchema") as { id: string }).id === id);

// The ⋮ menu's entry actions open once the menu reports it has closed.
const openFirstEntry = async () => {
  await wrapper!.findAll('[data-test="logs-drilldown-entry"]')[0].trigger("click");
  wrapper!
    .findAllComponents({ name: "ODropdown" })
    .forEach((menu) => menu.vm.$emit("close-auto-focus", new Event("focus")));
  await flushPromises();
};

const injectedRows = (panel: PanelStub | undefined) =>
  (panel!.props("injectedPromqlData") as InjectedRows).data[0];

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

  it("hands each card its value shares as an h-bar panel with baseline and selection series", async () => {
    mountDrillDown();
    await flushPromises();

    const cards = wrapper!.findAll('[data-test="logs-drilldown-card"]');
    expect(cards.map((card) => card.attributes("data-field"))).toEqual(["status", "service"]);
    const panel = panelById("logs-drilldown-status");
    const schema = panel!.props("panelSchema") as {
      type: string;
      queryType: string;
      queries: { fields: { x: { alias: string }[]; y: { alias: string; label: string }[] } }[];
      config: {
        unit: string;
        show_gridlines: boolean;
        color: { colorBySeries: { value: string }[] };
      };
    };
    expect(schema.type).toBe("h-bar");
    expect(schema.queryType).toBe("sql");
    expect(schema.config.unit).toBe("percent");
    expect(schema.config.show_gridlines).toBe(true);
    expect(schema.queries[0].fields.x.map((field) => field.alias)).toEqual(["x_axis_1"]);
    expect(schema.queries[0].fields.y.map((field) => [field.alias, field.label])).toEqual([
      ["y_axis_1", "Baseline"],
      ["y_axis_2", "Selected"],
    ]);
    expect(schema.config.color.colorBySeries.map((entry) => entry.value)).toEqual([
      "Baseline",
      "Selected",
    ]);
    expect(injectedRows(panel)).toEqual([
      { x_axis_1: "500", y_axis_1: 3, y_axis_2: 18 },
      { x_axis_1: "(no value)", y_axis_1: 0, y_axis_2: 2 },
    ]);
  });

  it("opens a value's actions from a click on its row", async () => {
    mountDrillDown();
    await flushPromises();

    panelById("logs-drilldown-status")!.vm.$emit("chart-click", {
      dataIndex: 0,
      event: { offsetX: 20, offsetY: 30 },
    });
    await flushPromises();
    const config = (
      panelById("logs-drilldown-status")!.props("panelSchema") as {
        config: { bar_width?: number; custom_chart_options?: { tooltip: { show: boolean } } };
      }
    ).config;
    expect(config.bar_width).toBe(10);
    expect(config.custom_chart_options?.tooltip.show).toBe(false);
    await wrapper!.find('[data-test="logs-drilldown-point-exclude"]').trigger("click");

    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "exclude", field: "status", raw: "500" },
    ]);
  });

  it("opens a value's actions from the ⋮ menu and emits include", async () => {
    mountDrillDown();
    await flushPromises();

    await openFirstEntry();
    await wrapper!.findAll('[data-test="logs-drilldown-point-include"]')[0].trigger("click");

    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "include", field: "status", raw: "500" },
    ]);
  });

  it("draws buckets in UTC rows, paints the brushed ones as the selection and reads the brush in the user's zone", async () => {
    mocks.state!.value.histogramInterval = STEP;
    store.state.timezone = "Asia/Kolkata";
    mountDrillDown({ start: RANGE_START + 2 * STEP, end: RANGE_START + 3 * STEP - 1 });
    await flushPromises();
    const strip = panelById("logs-drilldown-histogram");
    const rows = injectedRows(strip);
    const shift = 5.5 * 3600 * 1000;

    const stripSchema = strip!.props("panelSchema") as {
      type: string;
      config: { unit: string; decimals: number };
    };
    expect(stripSchema.type).toBe("stacked");
    expect(stripSchema.config).toMatchObject({
      unit: "numbers",
      decimals: 0,
      show_gridlines: true,
      custom_chart_options: { yAxis: { splitNumber: 2 } },
    });
    expect(rows[0]).toEqual({
      x_axis_1: new Date(RANGE_START / 1000).toISOString().slice(0, 19),
      breakdown_1: "Events",
      y_axis_1: 1,
    });
    expect(rows[2]).toMatchObject({ breakdown_1: "Selected", y_axis_1: 3 });

    strip!.vm.$emit("updated:data-zoom", {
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

    panelById("logs-drilldown-histogram")!.vm.$emit("updated:data-zoom", {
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
    const bins = panelById("logs-drilldown-latency");
    expect((bins!.props("panelSchema") as { type: string }).type).toBe("bar");
    expect(injectedRows(bins)).toEqual([
      { x_axis_1: "0", y_axis_1: 60, y_axis_2: 20 },
      { x_axis_1: "10", y_axis_1: 40, y_axis_2: 80 },
    ]);

    bins!.vm.$emit("chart-click", { dataIndex: 1 });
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

  it("leaves cancelling to the page: no inline cancel, an analyzing flag and an exposed cancel", async () => {
    mocks.state!.value.pendingFields = 3;
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-cancel"]').exists()).toBe(false);
    expect(wrapper!.emitted("update:analyzing")?.at(-1)).toEqual([true]);

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);

    mocks.state!.value.pendingFields = 0;
    await flushPromises();
    expect(wrapper!.emitted("update:analyzing")?.at(-1)).toEqual([false]);
  });

  it("stays analyzing while the analysis reports fields being rescored", async () => {
    mountDrillDown();
    await flushPromises();
    expect(wrapper!.emitted("update:analyzing")?.at(-1)).toEqual([false]);

    mocks.state!.value.rescoringFields = ["status"];
    await flushPromises();
    expect(wrapper!.emitted("update:analyzing")?.at(-1)).toEqual([true]);

    mocks.state!.value.rescoringFields = [];
    await flushPromises();
    expect(wrapper!.emitted("update:analyzing")?.at(-1)).toEqual([false]);
  });

  it("shows the cancelled state instead of an empty result after a cancel, and resumes on run", async () => {
    mocks.state!.value.rows = [];
    mocks.state!.value.histogram = [];
    mocks.state!.value.pendingFields = 4;
    mountDrillDown();
    await flushPromises();

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    mocks.state!.value.pendingFields = 0;
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-cancelled-state"]').exists()).toBe(true);
    expect(wrapper!.find('[data-test="logs-drilldown-empty"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-strip"]').exists()).toBe(false);

    await wrapper!.find('[data-test="logs-drilldown-cancelled-state"] button').trigger("click");
    await flushPromises();
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(wrapper!.find('[data-test="logs-drilldown-cancelled-state"]').exists()).toBe(false);
  });

  it("keeps partial panels after a cancel under a cancelled notice", async () => {
    mountDrillDown();
    await flushPromises();

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-cancelled-notice"]').exists()).toBe(true);
    expect(wrapper!.findAll('[data-test="logs-drilldown-card"]')).toHaveLength(2);
  });

  it("shows a failing field's error in its own panel and retries only that field", async () => {
    Object.assign(mocks.state!.value, {
      fieldErrors: { status: { message: "Search SQL execute error" } },
    });
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-error"]').exists()).toBe(false);
    const panel = wrapper!.find('[data-field="status"]');
    expect(panel.find('[data-test="logs-drilldown-card-error"]').exists()).toBe(true);
    expect(
      wrapper!.find('[data-field="service"] [data-test="logs-drilldown-card-error"]').exists(),
    ).toBe(false);
    await panel.find('[data-test="logs-drilldown-card-retry"]').trigger("click");
    expect(mocks.rescoreField).toHaveBeenCalledWith("status");
  });

  it("shows the query error state with a retry that skips the cache when the analysis fails", async () => {
    mocks.state!.value.rows = [];
    mocks.state!.value.error = "Search SQL execute error";
    mountDrillDown();
    await flushPromises();

    const error = wrapper!.find('[data-test="logs-drilldown-error"]');
    expect(error.exists()).toBe(true);
    expect(wrapper!.find('[data-test="logs-drilldown-empty"]').exists()).toBe(false);
    await error.find('[data-test="logs-drilldown-retry"]').trigger("click");
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.run.mock.calls[1][0].runKey).not.toBe(mocks.run.mock.calls[0][0].runKey);
  });

  it("replaces the panels and Seen together with one notice when the baseline is empty", async () => {
    mocks.state!.value.baselineTotal = 0;
    mocks.state!.value.together = {
      pairs: [{ field: "status", value: "500", raw: "500" }],
      selectionShare: 1,
      baselineShare: 0,
    };
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-selection-empty"]').text()).toContain(
      "every row matches the selection",
    );
    expect(wrapper!.find('[data-test="logs-drilldown-card"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-together"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-strip"]').exists()).toBe(true);
  });

  it("shows no data instead of a loader when a numeric field's bins come back empty", async () => {
    // Without an observer the card asks for bins at once, as it does once scrolled into view.
    vi.stubGlobal("IntersectionObserver", undefined);
    mocks.state!.value.rows = [
      { ...categoricalRow("latency", 0.4), kind: "numeric", values: [], bins: [] },
    ];
    mountDrillDown();
    await flushPromises();
    vi.unstubAllGlobals();

    expect(mocks.loadBins).toHaveBeenCalledWith("latency");
    expect(wrapper!.find('[data-test="logs-drilldown-card-no-data"]').exists()).toBe(true);
    expect(wrapper!.find('[data-test="logs-drilldown-card-placeholder"]').exists()).toBe(false);
  });

  it("names the loading panels of checked fields that are still being scored", async () => {
    mocks.state!.value.pendingFields = 2;
    mountDrillDown(null, { pinned: ["zone"] });
    await flushPromises();

    const shells = wrapper!.findAll('[data-test="logs-drilldown-card-skeleton"]');
    expect(shells.map((shell) => shell.text())).toEqual(["zone"]);
  });

  it("keeps a checked field's row and the list scroll in place while it is scored", async () => {
    mountDrillDown();
    await flushPromises();
    await wrapper!.setProps({
      fields: [{ name: "status" }, { name: "service" }, { name: "alpha" }, { name: "zone" }],
    });
    mocks.state!.value.runId = 1;
    await flushPromises();
    const order = () =>
      wrapper!
        .findAll('[data-test^="logs-drilldown-dimension-checkbox-"]')
        .map((item) =>
          item.attributes("data-test")!.replace("logs-drilldown-dimension-checkbox-", ""),
        );
    const scroller = wrapper!.find('[data-test="logs-drilldown-dimensions-list"]').element
      .parentElement as HTMLElement;
    scroller.scrollTop = 120;
    const before = order();

    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-zone"]').trigger("click");
    mocks.state!.value.rows = [...mocks.state!.value.rows, categoricalRow("zone", 0.9)];
    await flushPromises();

    expect(mocks.scoreFields).toHaveBeenCalledWith(["zone"]);
    expect(order()).toEqual(before);
    expect(order().indexOf("zone")).toBe(before.indexOf("zone"));
    expect(scroller.scrollTop).toBe(120);
  });

  it("makes the field list one tab stop and moves through it with the arrow keys", async () => {
    mountDrillDown();
    await flushPromises();
    const boxes = () =>
      wrapper!.findAll('[data-test="logs-drilldown-dimensions-list"] [role="checkbox"]');

    expect(boxes().map((box) => (box.element as HTMLElement).tabIndex)).toEqual([0, -1]);
    await wrapper!.find('[data-test="logs-drilldown-dimensions-list"]').trigger("keydown", {
      key: "ArrowDown",
    });
    await flushPromises();

    expect(boxes().map((box) => (box.element as HTMLElement).tabIndex)).toEqual([-1, 0]);
    expect(document.activeElement).toBe(boxes()[1].element);
  });

  it("keeps the previous panels and histogram drawn while a new run starts", async () => {
    mountDrillDown();
    await flushPromises();

    mocks.state!.value.rows = [];
    mocks.state!.value.histogram = [];
    mocks.state!.value.histogramLoading = true;
    mocks.state!.value.pendingFields = 5;
    await flushPromises();

    expect(
      wrapper!
        .findAll('[data-test="logs-drilldown-card"]')
        .map((card) => card.attributes("data-field")),
    ).toEqual(["status", "service"]);
    expect(wrapper!.find('[data-test="logs-drilldown-card-skeleton"]').exists()).toBe(false);
    expect(injectedRows(panelById("logs-drilldown-histogram"))).toHaveLength(10);
  });

  it("labels a custom selection, offers the baseline choice and clears it with ×", async () => {
    const customSelection = { sql: "duration > 1000", label: "Heatmap box" };
    mountDrillDown(null, { customSelection, baselineMode: "rest" });
    await flushPromises();

    expect(mocks.run.mock.calls[0][0]).toMatchObject({ customSelection, baselineMode: "rest" });
    expect(wrapper!.find('[data-test="logs-drilldown-selected-chip"]').text()).toContain(
      "Heatmap box",
    );
    expect(wrapper!.find('[data-test="logs-drilldown-preset-custom"]').exists()).toBe(true);

    await wrapper!.find('[data-test="logs-drilldown-baseline-mode-before"]').trigger("click");
    expect(wrapper!.emitted("update:baselineMode")?.[0]).toEqual(["before"]);

    await wrapper!.find('[data-test="logs-drilldown-strip-clear"]').trigger("click");
    expect(wrapper!.emitted("update:customSelection")?.[0]).toEqual([null]);
  });

  it("hides the baseline choice without a brush or custom selection", async () => {
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-baseline-mode-rest"]').exists()).toBe(false);
  });

  it("uses the page's label for the show-logs action", async () => {
    mountDrillDown(null, { actionLabels: { showLogs: "Show spans" } });
    await flushPromises();
    await openFirstEntry();

    expect(wrapper!.findAll('[data-test="logs-drilldown-point-value-show-logs"]')[0].text()).toBe(
      "Show spans",
    );
  });

  it("reads bin edges and medians of a duration field in time units", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("duration", 0.4),
        kind: "numeric",
        unit: "us",
        values: [],
        bins: [
          { from: 0, to: 1500, selectionShare: 0.2, baselineShare: 0.6 },
          { from: 1500, to: 3000, selectionShare: 0.8, baselineShare: 0.4 },
        ],
        selectionMedian: 12_000,
        baselineMedian: 900,
      },
    ];
    mountDrillDown();
    await flushPromises();

    expect(injectedRows(panelById("logs-drilldown-duration")).map((row) => row.x_axis_1)).toEqual([
      "0us",
      "1.50ms",
    ]);
    const median = wrapper!.find('[data-test="logs-drilldown-card-median"]').text();
    expect(median).toContain("12.00ms");
    expect(median).toContain("900.00us");
  });

  it("never promotes another field into view when one is unchecked", async () => {
    mocks.state!.value.rows = Array.from({ length: 14 }, (_, i) =>
      categoricalRow(`field_${i}`, 0.9 - i * 0.01),
    );
    mountDrillDown();
    await flushPromises();
    const shown = () => wrapper!.findAll('[data-test="logs-drilldown-card"]').length;
    const count = () => wrapper!.find('[data-test="logs-drilldown-dimensions-count"]').text();
    expect(shown()).toBe(12);

    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-field_0"]').trigger("click");
    await flushPromises();

    expect(shown()).toBe(11);
    expect(count()).toContain("11 selected");
  });

  it("formats a bytes field as sizes", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("bytes_sent", 0.4),
        kind: "numeric",
        unit: "bytes",
        values: [],
        bins: [{ from: 2048, to: 4096, selectionShare: 1, baselineShare: 1 }],
        selectionMedian: 3 * 1024 * 1024,
        baselineMedian: 512,
      },
    ];
    mountDrillDown();
    await flushPromises();

    expect(injectedRows(panelById("logs-drilldown-bytes_sent")).map((row) => row.x_axis_1)).toEqual(
      ["2 KB"],
    );
    const median = wrapper!.find('[data-test="logs-drilldown-card-median"]').text();
    expect(median).toContain("3 MB");
    expect(median).toContain("512 B");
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
