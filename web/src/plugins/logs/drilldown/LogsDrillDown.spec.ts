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

import { dismissAll, toastRecords } from "@/lib/feedback/Toast/useToast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { h, ref, type Ref } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import { fieldChartStorageKey } from "@/utils/fieldChartKind";
import LogsDrillDown from "./LogsDrillDown.vue";
import type { DrillDownAnalysisState, DrillDownRange, DrillDownRow } from "./types";

const mocks = vi.hoisted(() => ({
  state: null as Ref<DrillDownAnalysisState> | null,
  run: vi.fn(),
  cancel: vi.fn(),
  loadBins: vi.fn(),
  scoreFields: vi.fn(),
  rescoreField: vi.fn(),
  setVisibleFields: vi.fn(),
  loadMore: vi.fn(),
  isMobile: null as Ref<boolean> | null,
}));

vi.mock("@/composables/useBreakpoint", async () => {
  const { computed, ref } = await import("vue");
  mocks.isMobile = ref(false);
  const isMobile = mocks.isMobile;
  return {
    default: () => ({
      isMobile: computed(() => isMobile.value),
      isTablet: computed(() => false),
      isDesktop: computed(() => !isMobile.value),
      mdUp: computed(() => !isMobile.value),
      lgUp: computed(() => !isMobile.value),
    }),
  };
});

type ObserverCallback = (entries: { isIntersecting: boolean }[]) => void;

// Panels mount their charts on viewport entry; by default every panel is on screen.
const observers: { callback: ObserverCallback; target: Element | null }[] = [];
let autoIntersect = true;

// Scrolls the load-more spinner into view, as the user reaching the end of the grid does.
const reachEnd = async () => {
  const sentinel = [...observers]
    .reverse()
    .find((entry) => entry.target?.getAttribute("data-test") === "logs-drilldown-show-more");
  sentinel?.callback([{ isIntersecting: true }]);
  await flushPromises();
};

class FakeIntersectionObserver {
  private entry: { callback: ObserverCallback; target: Element | null };
  constructor(callback: ObserverCallback) {
    this.entry = { callback, target: null };
    observers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.target = target;
    // Only panels auto-intersect; specs reach the load-more spinner with reachEnd().
    const isPanel = target.getAttribute("data-test") === "logs-drilldown-card";
    if (autoIntersect && isPanel) this.entry.callback([{ isIntersecting: true }]);
  }
  disconnect() {}
  unobserve() {}
}

// afterEach unstubs every global, the setup's ResizeObserver included, so each test puts it back.
const SetupResizeObserver = globalThis.ResizeObserver;

type LegendHandler = (params: { name?: string }) => void;
// Stands in for the ECharts instance ChartRenderer exposes, so specs can click the canvas legend.
const legendHandlers = new Set<LegendHandler>();
const fakeChart = {
  on: (_event: string, handler: LegendHandler) => legendHandlers.add(handler),
  off: (_event: string, handler: LegendHandler) => legendHandlers.delete(handler),
};

// `__esModule` is load-bearing: the strip reaches this through defineAsyncComponent.
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: {
    name: "ChartRenderer",
    props: ["data", "label"],
    emits: ["updated:dataZoom", "click", "finished"],
    setup: () => ({ chart: fakeChart }),
    template: '<div class="chart-renderer-stub" />',
  },
}));

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    props: ["panelSchema", "injectedPromqlData", "selectedTimeObj", "variablesData"],
    emits: ["chart-click", "updated:data-zoom"],
    template: '<div class="panel-schema-renderer-stub"><div data-test="chart-renderer" /></div>',
  },
}));

// Where a plot click lands on the ECharts grid, as the chart instance reports it.
const chartHit = vi.hoisted(() => ({ inGrid: true, at: [0, 0] as number[] }));
vi.mock("echarts/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("echarts/core")>()),
  getInstanceByDom: () => ({
    containPixel: () => chartHit.inGrid,
    convertFromPixel: () => chartHit.at,
  }),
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

interface StripOptions {
  series: { name: string; stack?: string; data: [unknown, number][]; markArea?: unknown }[];
  legend?: { show?: boolean; selected?: Record<string, boolean> };
}

const stripChart = async () => {
  await import("@/components/dashboards/panels/ChartRenderer.vue");
  await flushPromises();
  return wrapper!
    .findAllComponents({ name: "ChartRenderer" })
    .find((component) => component.props("label") === "Events over time")!;
};

// The brushed band's edges and a bucket's start, as epoch ms on the strip's x axis.
type BandEdge = { xAxis: number | string | Date };
const bandEdges = (options: StripOptions): number[] =>
  ((options.series[0].markArea as { data: BandEdge[][] }).data[0] ?? []).map((edge) =>
    new Date(edge.xAxis).getTime(),
  );
const bucketAt = (options: StripOptions, index: number): number =>
  new Date(options.series[0].data[index][0] as string).getTime();

const stripOptions = async (): Promise<StripOptions> =>
  (await stripChart()).props("data").options as StripOptions;

// Clicks a canvas legend entry the way ECharts reports it.
const clickLegend = async (name: string) => {
  (await stripChart()).vm.$emit("finished");
  legendHandlers.forEach((handler) => handler({ name }));
  await flushPromises();
};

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
    setVisibleFields: mocks.setVisibleFields,
    loadMore: mocks.loadMore,
  }),
}));

// The page batches panel visibility reports this long before telling the engine.
const VISIBLE_DEBOUNCE_MS = 100;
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
    mocks.loadBins.mockClear();
    mocks.scoreFields.mockClear();
    mocks.rescoreField.mockClear();
    mocks.setVisibleFields.mockClear();
    mocks.loadMore.mockClear();
    observers.length = 0;
    autoIntersect = true;
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("ResizeObserver", SetupResizeObserver);
    localStorage.clear();
  });

  afterEach(() => {
    dismissAll();
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    store.state.timezone = "UTC";
    if (mocks.isMobile) mocks.isMobile.value = false;
  });

  it("tells each panel's info tooltip that a traces run is estimated from a capped sample", async () => {
    mocks.state.value = {
      ...makeState(),
      sample: {
        size: 3_987,
        estimated: true,
        cappedBaseline: { start: RANGE_START, end: RANGE_START + 5 * STEP },
      },
    };
    mountDrillDown();
    await flushPromises();

    const info = wrapper!.findAll('[data-test="logs-drilldown-card-info"]')[0].text();
    expect(info).toContain("Estimated from a sample of 3,987 rows");
    expect(info).toContain("Baseline limited to");
    expect(info).toContain("up to 3 h either side of the selection");
  });

  it("adds no sample line when the run read exact aggregates", async () => {
    mountDrillDown();
    await flushPromises();

    const info = wrapper!.findAll('[data-test="logs-drilldown-card-info"]')[0].text();
    expect(info).not.toContain("sample");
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

  it("anchors a bar's menu at the pointer in the page's own rem size, and hands its widest label to the axis", async () => {
    document.documentElement.style.fontSize = "20px";
    mountDrillDown();
    await flushPromises();

    panelById("logs-drilldown-status")!.vm.$emit("chart-click", {
      dataIndex: 0,
      event: { offsetX: 40, offsetY: 60 },
    });
    await flushPromises();
    const anchor = wrapper!
      .find('[data-test="logs-drilldown-card"][data-field="status"]')
      .find('span[aria-hidden="true"].absolute');
    expect(anchor.attributes("style")).toContain("--point-x: 2rem");
    expect(anchor.attributes("style")).toContain("--point-y: 3rem");
    document.documentElement.style.fontSize = "";

    const config = (
      panelById("logs-drilldown-status")!.props("panelSchema") as {
        config: { category_label_width?: number };
      }
    ).config;
    expect(config.category_label_width).toBeGreaterThan(0);
  });

  it("opens a value's actions from a click anywhere in its row, beside a short bar", async () => {
    mountDrillDown();
    await flushPromises();
    const plot = wrapper!.find(
      '[data-test="logs-drilldown-card"][data-field="status"] [data-test="logs-drilldown-card-plot"]',
    );

    chartHit.inGrid = false;
    await plot.trigger("click");
    expect(wrapper!.find('[data-test="logs-drilldown-point-header"]').exists()).toBe(false);

    chartHit.inGrid = true;
    chartHit.at = [40, 1];
    await plot.trigger("click");
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-point-header"]').text()).toContain(
      "(no value)",
    );
  });

  it("opens a bar's actions from a click on its hover tooltip", async () => {
    mountDrillDown();
    await flushPromises();
    const tip = document.createElement("div");
    tip.className = "o2-echarts-tooltip";
    tip.innerHTML =
      '<div data-drilldown-tip="logs-drilldown-status" data-drilldown-tip-index="0">500</div>';
    document.body.appendChild(tip);

    (tip.firstElementChild as HTMLElement).click();
    await flushPromises();
    tip.remove();

    expect(wrapper!.find('[data-test="logs-drilldown-point-header"]').text()).toContain("500");
    await wrapper!.find('[data-test="logs-drilldown-point-include"]').trigger("click");
    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "include", field: "status", raw: "500" },
    ]);
  });

  it("ends a laid-out panel whose field has no rows as No data, with its header controls", async () => {
    mocks.state!.value.candidateFields = ["status", "service", "ghost"];
    mocks.state!.value.rows = [
      ...mocks.state!.value.rows,
      {
        ...categoricalRow("ghost", 0),
        selectionCoverage: 0,
        baselineCoverage: 0,
        values: [
          {
            value: "(no value)",
            raw: null,
            selectionCount: 10,
            baselineCount: 90,
            selectionShare: 1,
            baselineShare: 1,
          },
        ],
      },
    ];
    mountDrillDown();
    await flushPromises();

    const card = wrapper!.find('[data-test="logs-drilldown-card"][data-field="ghost"]');
    expect(card.find('[data-test="logs-drilldown-card-no-data"]').exists()).toBe(true);
    expect(card.find('[data-test="logs-drilldown-card-menu"]').exists()).toBe(true);
    expect(card.find('[data-test="logs-drilldown-card-remove"]').exists()).toBe(true);
    expect(wrapper!.find('[data-test="logs-drilldown-card-skeleton"]').exists()).toBe(false);
  });

  it("keeps panels where they were first shown while a run fills them in and re-runs", async () => {
    const fields = () =>
      wrapper!
        .findAll('[data-test="logs-drilldown-rows"] > [data-field]')
        .map((el) => el.attributes("data-field"));
    mocks.state!.value.rows = [];
    mocks.state!.value.candidateFields = ["a", "b", "c"];
    mountDrillDown(null, { fields: [{ name: "a" }, { name: "b" }, { name: "c" }] });
    await flushPromises();
    expect(fields()).toEqual(["a", "b", "c"]);

    mocks.state!.value.rows = [categoricalRow("c", 0.9)];
    await flushPromises();
    mocks.state!.value.rows = [
      categoricalRow("c", 0.9),
      categoricalRow("b", 0.5),
      categoricalRow("a", 0.1),
    ];
    mocks.state!.value.runId = 1;
    await flushPromises();
    expect(fields()).toEqual(["a", "b", "c"]);

    await wrapper!.setProps({ runKey: 1 });
    mocks.state!.value.rows = [...mocks.state!.value.rows];
    mocks.state!.value.runId = 2;
    await flushPromises();
    expect(fields()).toEqual(["a", "b", "c"]);

    await wrapper!.setProps({ preset: "errors" });
    mocks.state!.value.rows = [...mocks.state!.value.rows];
    await flushPromises();
    expect(fields()).toEqual(["c", "b", "a"]);
  });

  it("spells out a cut chip in its tooltip and leaves an uncut one without", async () => {
    mocks.state!.value.rule = { selection: "level = 'error'", baseline: "everything else" };
    mocks.state!.value.baselineTotal = 4_700_000;
    mountDrillDown();
    await flushPromises();
    const chip = wrapper!.find('[data-test="logs-drilldown-baseline-chip"]');
    const tooltip = () =>
      wrapper!
        .findAllComponents({ name: "OTooltip" })
        .find((c) => chip.element.contains(c.element) && c.props("side") === "bottom")!;

    await chip.trigger("pointerenter");
    expect(tooltip().props("disabled")).toBe(true);

    const rule = chip.find('[data-test="o-truncated-text"]').element;
    Object.defineProperty(rule, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(rule, "clientWidth", { configurable: true, value: 100 });
    await chip.trigger("pointerenter");
    expect(tooltip().props("disabled")).toBe(false);
  });

  it("hides counts and moves the chips to their own line by the toolbar's width, not the window's", async () => {
    mocks.state!.value.rule = { selection: "17:01 → 17:14", baseline: "rest of the range" };
    mountDrillDown(null, {}, { "header-end": '<span data-test="explain-stub">Explain</span>' });
    await flushPromises();

    const toolbar = wrapper!.find('[data-test="logs-drilldown-dimensions-toggle"]').element
      .parentElement!;
    expect(toolbar.classList).toContain("@container");
    expect(toolbar.classList).toContain("flex-wrap");
    expect(toolbar.querySelectorAll('[class*="max-xl:"]')).toHaveLength(0);
    const counts = [...toolbar.querySelectorAll<HTMLElement>(".tabular-nums")];
    expect(counts).toHaveLength(2);
    for (const count of counts) expect(count.classList).toContain("@max-[58rem]:hidden");
    expect(wrapper!.find('[data-test="logs-drilldown-chips"]').classes()).toEqual(
      expect.arrayContaining([
        "@max-[45rem]:basis-full",
        "@max-[45rem]:order-last",
        "@max-[45rem]:flex-wrap",
        "max-lg:contents",
      ]),
    );
    const explain = wrapper!.find('[data-test="explain-stub"]').element.parentElement!;
    expect(explain.classList).toContain("shrink-0");
  });

  it("caps the Selected chip like the Baseline one, so a long rule cannot squeeze the other chip's count", async () => {
    mocks.state!.value.rule = {
      selection:
        "service_name = 'checkout' AND k8s_namespace_name = 'payments-prod' AND level = 'error'",
      baseline: "not matching",
    };
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-selected-chip"]').classes()).toContain(
      "max-w-96",
    );
    // Flex shrinks by content width, so an unbounded rule would push the whole cut onto the other chip.
    expect(wrapper!.find('[data-test="logs-drilldown-selected-rule"]').classes()).toContain(
      "max-w-80",
    );
    expect(wrapper!.find('[data-test="logs-drilldown-baseline-chip"]').classes()).toContain(
      "max-w-96",
    );
  });

  it("lists a chip's count in its tooltip once the toolbar is too narrow to show it", async () => {
    mocks.state!.value.rule = { selection: "17:01 → 17:14", baseline: "rest of the range" };
    mountDrillDown();
    await flushPromises();
    const chipTooltip = (testId: string) => {
      const chip = wrapper!.find(`[data-test="${testId}"]`);
      const tooltip = wrapper!
        .findAllComponents({ name: "OTooltip" })
        .find((c) => chip.element.contains(c.element) && c.props("side") === "bottom")!;
      const text = () => mount({ render: () => h("div", tooltip.vm.$slots.content!()) }).text();
      return { chip, tooltip, text };
    };
    const selected = chipTooltip("logs-drilldown-selected-chip");
    const baseline = chipTooltip("logs-drilldown-baseline-chip");

    await selected.chip.trigger("pointerenter");
    await baseline.chip.trigger("pointerenter");
    expect(selected.text()).not.toContain("100 rows");
    expect(baseline.tooltip.props("disabled")).toBe(true);

    for (const { chip } of [selected, baseline]) {
      (chip.find(".tabular-nums").element as HTMLElement).style.display = "none";
      await chip.trigger("pointerenter");
    }
    expect(selected.text()).toContain("100 rows");
    expect(baseline.tooltip.props("disabled")).toBe(false);
    expect(baseline.text()).toContain("900 rows");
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

  it("offers Group by only when the host can group the search by a field", async () => {
    mountDrillDown();
    await flushPromises();
    await openFirstEntry();
    expect(wrapper!.find('[data-test="logs-drilldown-point-value-group-by"]').exists()).toBe(true);

    mountDrillDown(null, { hideGroupBy: true });
    await flushPromises();
    await openFirstEntry();
    expect(wrapper!.find('[data-test="logs-drilldown-point-value-group-by"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-point-include"]').exists()).toBe(true);
  });

  it("draws the Logs histogram, bands the brushed window and reads the brush in the user's zone", async () => {
    mocks.state!.value.histogramInterval = STEP;
    store.state.timezone = "Asia/Kolkata";
    mountDrillDown({ start: RANGE_START + 2 * STEP, end: RANGE_START + 3 * STEP - 1 });
    await flushPromises();
    const strip = await stripChart();
    const options = await stripOptions();
    const shift = 5.5 * 3600 * 1000;

    expect(options.series).toHaveLength(1);
    expect(options.series[0].data.map((point) => point[1])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(bandEdges(options)).toEqual([bucketAt(options, 2), bucketAt(options, 3) - 1]);

    strip.vm.$emit("updated:dataZoom", {
      start: (RANGE_START + 2.2 * STEP) / 1000 + shift,
      end: (RANGE_START + 4.5 * STEP) / 1000 + shift,
    });

    expect(wrapper!.emitted("update:selection")?.[0]).toEqual([
      { start: RANGE_START + 2 * STEP, end: RANGE_START + 5 * STEP - 1 },
    ]);
  });

  it("lists Window before any drag and waits for the user's window", async () => {
    mocks.state!.value.histogramInterval = STEP;
    mocks.state!.value.histogram = Array.from({ length: 10 }, (_, i) => ({
      ts: RANGE_START + i * STEP,
      count: i === 4 ? 50 : 1,
    }));
    mountDrillDown();
    await flushPromises();

    await wrapper!.find('[data-test="logs-drilldown-preset-window"]').trigger("click");
    await flushPromises();

    expect(wrapper!.emitted("update:selection")).toBeUndefined();
    expect(wrapper!.find('[data-test="logs-drilldown-awaiting-window"]').exists()).toBe(true);
    expect(
      toastRecords.some((r) => r.open && r.message === "Drag on the histogram to select a window"),
    ).toBe(true);
    expect(wrapper!.find('[data-test="logs-drilldown-rows"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-selected-chip"]').exists()).toBe(false);
    expect(wrapper!.find('[data-test="logs-drilldown-preset"]').text()).toContain(
      "Window vs the rest",
    );

    await wrapper!.setProps({
      selection: { start: RANGE_START + 4 * STEP, end: RANGE_START + 5 * STEP },
    });
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-awaiting-window"]').exists()).toBe(false);
    expect(
      toastRecords.some((r) => r.open && r.message === "Drag on the histogram to select a window"),
    ).toBe(false);
  });

  const pickWindow = async () => {
    await wrapper!.find('[data-test="logs-drilldown-preset-window"]').trigger("click");
    await flushPromises();
  };
  const awaiting = () => wrapper!.find('[data-test="logs-drilldown-awaiting-window"]').exists();
  const windowToastOpen = () =>
    toastRecords.some((r) => r.open && r.message === "Drag on the histogram to select a window");

  it("leaves the window prompt and its toast on Escape", async () => {
    mountDrillDown();
    await flushPromises();
    await pickWindow();
    await wrapper!.find('[data-test="logs-drilldown"]').trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(awaiting()).toBe(false);
    expect(windowToastOpen()).toBe(false);
  });

  it("drops the window prompt when the stream changes", async () => {
    mountDrillDown();
    await flushPromises();
    await pickWindow();
    await wrapper!.setProps({ streamName: "other" });
    await flushPromises();
    expect(awaiting()).toBe(false);
  });

  it("drops the window prompt when a comparison arrives from outside, like a link", async () => {
    mountDrillDown();
    await flushPromises();
    await pickWindow();
    await wrapper!.setProps({ preset: "recent" });
    await flushPromises();
    expect(awaiting()).toBe(false);
  });

  it("drops the window prompt when the histogram comes back empty, leaving nothing to drag on", async () => {
    mocks.state!.value.histogram = [{ ts: RANGE_START, count: 1 }];
    mountDrillDown();
    await flushPromises();
    await pickWindow();
    mocks.state!.value.histogram = [];
    await flushPromises();
    expect(awaiting()).toBe(false);
  });

  it("closes the window toast on unmount", async () => {
    mountDrillDown();
    await flushPromises();
    await pickWindow();
    wrapper!.unmount();
    wrapper = null;
    expect(windowToastOpen()).toBe(false);
  });

  it("leaves the window prompt when another comparison is picked", async () => {
    mountDrillDown();
    await flushPromises();
    await wrapper!.find('[data-test="logs-drilldown-preset-window"]').trigger("click");
    await flushPromises();
    await wrapper!.find('[data-test="logs-drilldown-preset-recent"]').trigger("click");
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-awaiting-window"]').exists()).toBe(false);
    expect(wrapper!.emitted("update:preset")?.[0]).toEqual(["recent"]);
  });

  it("bands the recent half of the range on the histogram for Recent vs earlier", async () => {
    mountDrillDown(null, { preset: "recent" });
    await flushPromises();
    const options = await stripOptions();
    expect(bandEdges(options)).toEqual([bucketAt(options, 5), range.end / 1000]);

    mountDrillDown();
    await flushPromises();
    expect((await stripOptions()).series[0].markArea).toBeUndefined();
  });

  it("tells the histogram tooltip reader they can drag to compare", async () => {
    mountDrillDown();
    await flushPromises();
    const options = (await stripChart()).props("data").options as {
      tooltip: { formatter: (params: unknown[]) => string };
    };

    const html = options.tooltip.formatter([
      { axisValueLabel: "12:00", marker: "", value: [0, 1200] },
    ]);
    expect(html).toContain("12:00");
    expect(html).toContain("Drag to compare a window");
  });

  it("emits the brushed window snapped to whole buckets", async () => {
    mountDrillDown();
    await flushPromises();

    (await stripChart()).vm.$emit("updated:dataZoom", {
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
      { x_axis_1: "0 – 10", y_axis_1: 60, y_axis_2: 20 },
      { x_axis_1: "10 – 20", y_axis_1: 40, y_axis_2: 80 },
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
      "logs-drilldown-preset-none",
      "logs-drilldown-preset-window",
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
    // The preset follows once the clear has landed, so a host patching from its last state keeps it cleared.
    expect(wrapper!.emitted("update:preset")).toBeUndefined();
    await wrapper!.setProps({ selection: null });
    expect(wrapper!.emitted("update:preset")).toEqual([["recent"]]);
  });

  it("returns to all events when a window dragged over a preset is cleared", async () => {
    mountDrillDown(
      { start: RANGE_START + STEP, end: RANGE_START + 2 * STEP },
      { preset: "errors" },
    );
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-preset"]').text()).toContain("Window");

    await wrapper!.find('[data-test="logs-drilldown-strip-clear"]').trigger("click");
    expect(wrapper!.emitted("update:selection")).toEqual([[null]]);
    await wrapper!.setProps({ selection: null });

    expect(wrapper!.emitted("update:preset")).toEqual([[null]]);
  });

  it("returns to all events when a box over a preset is cleared, or All events is picked over it", async () => {
    const customSelection = { sql: "duration > 1000", label: "Heatmap box" };
    mountDrillDown(null, { customSelection, preset: "slow" });
    await flushPromises();

    await wrapper!.find('[data-test="logs-drilldown-preset-none"]').trigger("click");
    expect(wrapper!.emitted("update:customSelection")).toEqual([[null]]);
    expect(wrapper!.emitted("update:preset")).toBeUndefined();
    await wrapper!.setProps({ customSelection: null });

    expect(wrapper!.emitted("update:preset")).toEqual([[null]]);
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

  it("resumes the held-back work when a field is ticked after a cancel", async () => {
    mountDrillDown();
    await flushPromises();
    await wrapper!.setProps({
      fields: [{ name: "status" }, { name: "service" }, { name: "zone" }],
    });
    mocks.state!.value.runId = 1;
    await flushPromises();
    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    await flushPromises();
    mocks.setVisibleFields.mockClear();

    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-zone"]').trigger("click");
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-cancelled-notice"]').exists()).toBe(false);
    expect(mocks.setVisibleFields).toHaveBeenCalled();
    expect(mocks.scoreFields).toHaveBeenCalledWith(["zone"]);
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

    // The notice's one next step opens the compare menu.
    const compareMenuOpen = () =>
      wrapper!
        .findAllComponents({ name: "ODropdown" })
        .some((menu) => menu.attributes("open") === "true");
    expect(compareMenuOpen()).toBe(false);
    await wrapper!.find('[data-test="o2-empty-state-action-change-comparison"]').trigger("click");
    expect(compareMenuOpen()).toBe(true);
  });

  it("names the uncompared view after what it shows: all events, or all spans on Traces", async () => {
    mountDrillDown();
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-preset-none"]').text()).toContain(
      "All events",
    );

    mountDrillDown(null, { streamType: "traces" });
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-preset-none"]').text()).toContain("All spans");
  });

  it("fills Compare with the accent until any comparison choice is made", async () => {
    const compareVariant = () =>
      wrapper!
        .findAllComponents({ name: "OButton" })
        .find((button) => button.attributes("data-test") === "logs-drilldown-preset")!
        .props("variant");
    mountDrillDown();
    await flushPromises();
    expect(compareVariant()).toBe("primary");

    await wrapper!.find('[data-test="logs-drilldown-preset-none"]').trigger("click");
    expect(compareVariant()).toBe("outline");

    mountDrillDown(null, { preset: "errors" });
    await flushPromises();
    expect(compareVariant()).toBe("outline");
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
    expect((await stripOptions()).series[0].data).toHaveLength(10);
  });

  it("labels a custom selection, offers the baseline choice and clears it with ×", async () => {
    const customSelection = { sql: "duration > 1000", label: "Heatmap box" };
    const window = { start: RANGE_START + STEP, end: RANGE_START + 2 * STEP };
    mountDrillDown(window, { customSelection, baselineMode: "rest" });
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

  it("offers no baseline choice for a custom selection without a time window", async () => {
    mountDrillDown(null, { customSelection: { sql: "a = 1", label: "a = 1" } });
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-baseline-mode-before"]').exists()).toBe(false);
  });

  it("drops a before baseline once a value selection replaces the brushed window", async () => {
    const window = { start: RANGE_START + STEP, end: RANGE_START + 2 * STEP };
    mountDrillDown(window, { baselineMode: "before" });
    await flushPromises();
    expect(mocks.run.mock.calls.at(-1)?.[0]).toMatchObject({ baselineMode: "before" });

    vi.useFakeTimers();
    await wrapper!.setProps({
      selection: null,
      customSelection: { sql: `"level" = 'error'`, label: "level = error" },
    });
    vi.advanceTimersByTime(200);
    await flushPromises();

    expect(wrapper!.emitted("update:baselineMode")).toEqual([["rest"]]);
    expect(mocks.run.mock.calls.at(-1)?.[0]).toMatchObject({ baselineMode: "rest" });
  });

  it("keeps a before baseline for a box that has a time window", async () => {
    const window = { start: RANGE_START + STEP, end: RANGE_START + 2 * STEP };
    mountDrillDown(window, {
      customSelection: { sql: "duration > 1000", label: "Heatmap box" },
      baselineMode: "before",
    });
    await flushPromises();

    expect(wrapper!.emitted("update:baselineMode")).toBeUndefined();
    expect(mocks.run.mock.calls.at(-1)?.[0]).toMatchObject({ baselineMode: "before" });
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
      "0us – 1.50ms",
      "1.50 – 3.00ms",
    ]);
    const median = wrapper!.find('[data-test="logs-drilldown-card-median"]').text();
    expect(median).toContain("12.00ms");
    expect(median).toContain("900.00us");
  });

  it("hides a panel from the ranked list with × when no filters are set, without touching filters", async () => {
    mocks.state!.value.rows = Array.from({ length: 14 }, (_, i) =>
      categoricalRow(`field_${i}`, 0.9 - i * 0.01),
    );
    mountDrillDown();
    await flushPromises();
    const fields = () =>
      wrapper!.findAll('[data-test="logs-drilldown-card"]').map((c) => c.attributes("data-field"));
    expect(fields()).toHaveLength(12);

    await wrapper!
      .find('[data-field="field_0"] [data-test="logs-drilldown-card-remove"]')
      .trigger("click");
    await flushPromises();

    expect(fields()).not.toContain("field_0");
    expect(wrapper!.emitted("update:pinned")).toBeUndefined();
  });

  it("loads more ranked panels without checking any field", async () => {
    mocks.state!.value.rows = Array.from({ length: 14 }, (_, i) =>
      categoricalRow(`field_${i}`, 0.9 - i * 0.01),
    );
    mountDrillDown();
    await flushPromises();

    await reachEnd();

    expect(wrapper!.findAll('[data-test="logs-drilldown-card"]')).toHaveLength(14);
    expect(wrapper!.emitted("update:pinned")).toBeUndefined();
    expect(wrapper!.find('[data-test="logs-drilldown-dimensions-count"]').text()).toContain(
      "0 selected",
    );
  });

  it("reads a non-negative first bin as a range and a one-value bin as that value", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("size", 0.4),
        kind: "numeric",
        unit: "bytes",
        values: [],
        bins: [
          { from: 0, to: 1, selectionShare: 0.5, baselineShare: 0.5, openStart: true },
          { from: 1, to: 1, selectionShare: 0.5, baselineShare: 0.5 },
        ],
      },
    ];
    mountDrillDown();
    await flushPromises();

    await openFirstEntry();
    const header = wrapper!.find('[data-test="logs-drilldown-point-header"]').text();
    expect(header).not.toContain("<");
  });

  it("formats every share adaptively on the axis, tooltip and pointer", async () => {
    mountDrillDown();
    await flushPromises();
    const config = (
      panelById("logs-drilldown-status")!.props("panelSchema") as {
        config: {
          custom_chart_options: {
            tooltip: {
              formatter: (params: unknown) => string;
              axisPointer: { label: { formatter: (p: { value: unknown }) => string } };
            };
            xAxis: { axisLabel: { formatter: (value: unknown) => string } };
          };
        };
      }
    ).config.custom_chart_options;

    expect(config.xAxis.axisLabel.formatter(0.0091)).toBe("0.0091%");
    expect(config.tooltip.axisPointer.label.formatter({ value: 0.0091 })).toBe("0.0091%");
    expect(config.xAxis.axisLabel.formatter(97.34)).toBe("97.3%");
    expect(config.xAxis.axisLabel.formatter(0)).toBe("0%");
    const html = config.tooltip.formatter([
      { name: "a<b", seriesName: "Selected", marker: "", value: 0.0091 },
    ]);
    expect(html).toContain("a&lt;b");
    expect(html).toContain("0.0091%");
  });

  it("plots a sparse numeric field by the share of rows that have it", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("took_wait_in_queue", 0.4),
        kind: "numeric",
        values: [],
        bins: [
          {
            from: 0,
            to: 10,
            selectionShare: 0.0006,
            baselineShare: 0.0003,
            selectionFieldShare: 0.5,
            baselineFieldShare: 0.25,
          },
          {
            from: 10,
            to: 20,
            selectionShare: 0.0006,
            baselineShare: 0.0009,
            selectionFieldShare: 0.5,
            baselineFieldShare: 0.75,
          },
        ],
      },
    ];
    mountDrillDown();
    await flushPromises();

    expect(injectedRows(panelById("logs-drilldown-took_wait_in_queue"))).toEqual([
      { x_axis_1: "0 – 10", y_axis_1: 25, y_axis_2: 50 },
      { x_axis_1: "10 – 20", y_axis_1: 75, y_axis_2: 50 },
    ]);
  });

  it("draws a one-value numeric field as that value at the thin bar width, a full histogram at auto width", async () => {
    const numeric = (field: string, bins: DrillDownRow["bins"]): DrillDownRow => ({
      ...categoricalRow(field, 0.4),
      kind: "numeric",
      values: [],
      bins,
    });
    mocks.state!.value.rows = [
      numeric("cost", [
        {
          from: 5,
          to: 5,
          selectionShare: 0.01,
          baselineShare: 0.02,
          openStart: true,
          openEnd: true,
        },
      ]),
      numeric(
        "duration",
        Array.from({ length: 24 }, (_, i) => ({
          from: i,
          to: i + 1,
          selectionShare: 0.01,
          baselineShare: 0.01,
        })),
      ),
    ];
    mountDrillDown();
    await flushPromises();

    const config = (id: string) =>
      (panelById(id)!.props("panelSchema") as { config: { bar_width?: number } }).config;
    expect(injectedRows(panelById("logs-drilldown-cost"))[0].x_axis_1).toBe("5");
    expect(config("logs-drilldown-cost").bar_width).toBe(10);
    expect(config("logs-drilldown-duration").bar_width).toBeUndefined();
  });

  it("labels closed bins from their first to their largest value, one value as itself", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("size", 0.4),
        kind: "numeric",
        unit: "bytes",
        values: [],
        bins: [
          { from: 1, to: 2, last: 1, selectionShare: 0.4, baselineShare: 0.4 },
          { from: 2, to: 4, last: 3, selectionShare: 0.4, baselineShare: 0.4 },
          { from: 4, to: 8, selectionShare: 0.2, baselineShare: 0.2, openEnd: true },
        ],
      },
    ];
    mountDrillDown();
    await flushPromises();

    expect(injectedRows(panelById("logs-drilldown-size")).map((row) => row.x_axis_1)).toEqual([
      "1 B",
      "2 – 3 B",
      "≥ 4 B",
    ]);
  });

  it("shows no data for numeric bins that hold no rows", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("retries", 0.4),
        kind: "numeric",
        values: [],
        bins: [{ from: 0, to: 1, selectionShare: 0, baselineShare: 0 }],
      },
    ];
    mountDrillDown();
    await flushPromises();

    expect(wrapper!.find('[data-test="logs-drilldown-card-no-data"]').exists()).toBe(true);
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
      ["2 – 4 KB"],
    );
    const median = wrapper!.find('[data-test="logs-drilldown-card-median"]').text();
    expect(median).toContain("3 MB");
    expect(median).toContain("512 B");
  });

  it("holds a not-yet-queried field's place with a placeholder that reports when it is on screen", async () => {
    autoIntersect = false;
    mocks.state.value = { ...makeState(), candidateFields: ["status", "service", "zone"] };
    mountDrillDown();
    await flushPromises();

    const shell = wrapper!.find('[data-test="logs-drilldown-card-skeleton"][data-field="zone"]');
    expect(shell.exists()).toBe(true);
    expect(wrapper!.findAll('[data-test="logs-drilldown-card"]')).toHaveLength(2);
    vi.useFakeTimers();
    observers.find((entry) => entry.target === shell.element)!.callback([{ isIntersecting: true }]);
    vi.advanceTimersByTime(VISIBLE_DEBOUNCE_MS);
    expect(mocks.setVisibleFields).toHaveBeenLastCalledWith(["zone"]);
  });

  it("names the waiting patterns panel and reports it once on screen, so patterns extract only then", async () => {
    autoIntersect = false;
    mocks.state.value = { ...makeState(), candidateFields: ["status", "service", "__patterns"] };
    mountDrillDown();
    await flushPromises();

    const shell = wrapper!.find(
      '[data-test="logs-drilldown-card-skeleton"][data-field="__patterns"]',
    );
    expect(shell.text()).toContain("Log patterns");
    vi.useFakeTimers();
    observers.find((entry) => entry.target === shell.element)!.callback([{ isIntersecting: true }]);
    vi.advanceTimersByTime(VISIBLE_DEBOUNCE_MS);
    expect(mocks.setVisibleFields).toHaveBeenLastCalledWith(["__patterns"]);
  });

  it("mounts a panel's chart only once the panel scrolls into view and reports it as visible", async () => {
    autoIntersect = false;
    mountDrillDown();
    await flushPromises();

    expect(panelById("logs-drilldown-status")).toBeUndefined();
    const status = wrapper!.find('[data-field="status"]').element;
    vi.useFakeTimers();
    observers.find((entry) => entry.target === status)!.callback([{ isIntersecting: true }]);
    await flushPromises();

    expect(panelById("logs-drilldown-status")).toBeDefined();
    expect(panelById("logs-drilldown-service")).toBeUndefined();
    vi.advanceTimersByTime(VISIBLE_DEBOUNCE_MS);
    expect(mocks.setVisibleFields).toHaveBeenLastCalledWith(["status"]);
  });

  it("orders unscored sidebar fields by the engine's pre-rank after the scored ones", async () => {
    mocks.state!.value.preRank = ["zeta", "alpha"];
    mountDrillDown(null, {
      fields: [{ name: "status" }, { name: "service" }, { name: "alpha" }, { name: "zeta" }],
    });
    await flushPromises();

    const order = wrapper!
      .findAll('[data-test^="logs-drilldown-dimension-checkbox-"]')
      .map((item) =>
        item.attributes("data-test")!.replace("logs-drilldown-dimension-checkbox-", ""),
      );
    expect(order).toEqual(["status", "service", "zeta", "alpha"]);
  });

  it("asks the engine for more fields only when the ranked list runs short and nothing is pending", async () => {
    mocks.state!.value.rows = Array.from({ length: 14 }, (_, i) =>
      categoricalRow(`field_${i}`, 0.9 - i * 0.01),
    );
    mocks.state!.value.remainingFields = 30;
    mountDrillDown();
    await flushPromises();

    // The first page already shows 12 of 14 scored fields; reaching the end shows the rest, the next time asks the engine.
    const more = reachEnd;
    await more();
    expect(mocks.loadMore).not.toHaveBeenCalled();
    await more();
    expect(mocks.loadMore).toHaveBeenCalledTimes(1);
    mocks.state!.value.pendingFields = 4;
    await more();
    expect(mocks.loadMore).toHaveBeenCalledTimes(1);
  });

  it("loads nothing on its own after Cancel query and offers Load more instead", async () => {
    mocks.state!.value.rows = Array.from({ length: 12 }, (_, i) =>
      categoricalRow(`field_${i}`, 0.9 - i * 0.01),
    );
    mocks.state!.value.remainingFields = 30;
    mountDrillDown();
    await flushPromises();

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    await flushPromises();
    await reachEnd();
    expect(mocks.loadMore).not.toHaveBeenCalled();

    const loadMore = wrapper!.find('[data-test="logs-drilldown-load-more"]');
    expect(loadMore.exists()).toBe(true);
    await loadMore.trigger("click");
    expect(mocks.loadMore).toHaveBeenCalledTimes(1);
    expect(wrapper!.find('[data-test="logs-drilldown-load-more"]').exists()).toBe(false);
  });

  it("keeps a numeric panel's placeholder while Cancel query holds its bins, and loads them on Load more", async () => {
    autoIntersect = false;
    mocks.state!.value.rows = [
      { ...categoricalRow("latency", 0.95), kind: "numeric", values: [], bins: [] },
      ...Array.from({ length: 11 }, (_, i) => categoricalRow(`field_${i}`, 0.9 - i * 0.01)),
    ];
    mocks.state!.value.remainingFields = 30;
    mountDrillDown();
    await flushPromises();

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();
    await flushPromises();
    const latency = wrapper!.find('[data-test="logs-drilldown-card"][data-field="latency"]');
    observers
      .find((entry) => entry.target === latency.element)!
      .callback([{ isIntersecting: true }]);
    await flushPromises();

    expect(mocks.loadBins).not.toHaveBeenCalled();
    expect(latency.find('[data-test="logs-drilldown-card-placeholder"]').exists()).toBe(true);
    expect(latency.find('[data-test="logs-drilldown-card-no-data"]').exists()).toBe(false);

    await wrapper!.find('[data-test="logs-drilldown-load-more"]').trigger("click");
    await flushPromises();
    expect(mocks.loadBins).toHaveBeenCalledWith("latency");
  });

  describe("histogram breakdown", () => {
    const withBreakdown = (customSelection: { sql: string; label: string } | null = null) => {
      mocks.state!.value.histogramSeries = ["critical", ""];
      mocks.state!.value.histogram = [
        { ts: RANGE_START, count: 5, series: { critical: 3, "": 2 } },
        { ts: RANGE_START + STEP, count: 3, series: { critical: 3 } },
      ];
      return mountDrillDown(null, {
        histogramBreakdown: { field: "severity" },
        customSelection,
        fields: [
          { name: "status" },
          { name: "service" },
          { name: "severity", type: "Utf8" },
          { name: "level", type: "Int64" },
        ],
      });
    };
    it("stacks the strip by the breakdown with the Logs converter and its legend", async () => {
      withBreakdown();
      await flushPromises();

      const options = await stripOptions();
      expect(options.series.map((entry) => [entry.name, entry.stack])).toEqual([
        ["critical", "total"],
        ["(empty)", "total"],
      ]);
      expect(options.legend?.show).toBe(true);
      expect(options.legend?.selected).toBeUndefined();
    });

    it("emits a structured value selection with quoted SQL, empty covering missing values", async () => {
      withBreakdown();
      await flushPromises();

      await clickLegend("critical");
      await clickLegend("(empty)");

      expect(wrapper!.emitted("update:customSelection")).toEqual([
        [
          {
            kind: "value",
            field: "severity",
            value: "critical",
            sql: `"severity" = 'critical'`,
            label: "severity = critical",
          },
        ],
        [
          {
            kind: "value",
            field: "severity",
            value: "",
            sql: `("severity" IS NULL OR "severity" = '')`,
            label: "severity = (empty)",
          },
        ],
      ]);
      expect(wrapper!.find('[data-test="logs-drilldown-baseline-mode-before"]').exists()).toBe(
        false,
      );
    });

    it("selects only NULL for the empty group of a numeric breakdown field", async () => {
      mocks.state!.value.histogramSeries = ["4", ""];
      mocks.state!.value.histogram = [{ ts: RANGE_START, count: 3, series: { "4": 2, "": 1 } }];
      mountDrillDown(null, {
        histogramBreakdown: { field: "level" },
        fields: [{ name: "level", type: "Int64" }],
      });
      await flushPromises();

      await clickLegend("(empty)");
      expect(wrapper!.emitted("update:customSelection")?.[0]?.[0]).toMatchObject({
        sql: `"level" IS NULL`,
      });
    });

    it("hides the legend when the breakdown has a single series or only the empty group", async () => {
      mocks.state!.value.histogramSeries = [""];
      mocks.state!.value.histogram = [{ ts: RANGE_START, count: 3, series: { "": 3 } }];
      mountDrillDown(null, { histogramBreakdown: { field: "severity" } });
      await flushPromises();

      const options = await stripOptions();
      expect(options.series).toHaveLength(1);
      expect(options.legend?.show).not.toBe(true);
    });

    it("isolates the compared value in the legend and clears it on a second click", async () => {
      withBreakdown({
        kind: "value",
        field: "severity",
        value: "critical",
        sql: `"severity" = 'critical'`,
        label: "severity = critical",
      } as { sql: string; label: string });
      await flushPromises();

      expect((await stripOptions()).legend?.selected).toEqual({ critical: true, "(empty)": false });
      expect(wrapper!.find('[data-test="logs-drilldown-selected-chip"]').text()).toContain(
        "severity = critical",
      );
      await clickLegend("critical");
      expect(wrapper!.emitted("update:customSelection")?.[0]).toEqual([null]);
    });
  });

  it("titles Seen together with its shares, joins pairs with a translated and, and shows it only for a clear lift", async () => {
    mocks.state!.value.together = {
      pairs: [
        { field: "status", value: "503", raw: "503" },
        { field: "flags", value: "UC", raw: "UC" },
      ],
      selectionShare: 0.95,
      baselineShare: 0.0004,
    };
    mountDrillDown();
    await flushPromises();

    const card = wrapper!.find('[data-test="logs-drilldown-together"]');
    expect(card.text()).toContain("In 95% of selected rows · 0.04% of baseline");
    expect(card.text()).toContain("503andflags");
    wrapper!.unmount();

    mocks.state!.value.together = { ...mocks.state!.value.together, baselineShare: 0.8 };
    mountDrillDown();
    await flushPromises();
    expect(wrapper!.find('[data-test="logs-drilldown-together"]').exists()).toBe(false);
  });

  it("shows a loader only on panels the new run has not re-scored yet", async () => {
    mountDrillDown();
    await flushPromises();
    await wrapper!.setProps({ runKey: 1 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await flushPromises();
    const rescoring = (field: string) =>
      wrapper!
        .findAllComponents({ name: "DrilldownFieldCard" })
        .find((card) => card.props("row").field === field)!
        .props("rescoring");
    expect(rescoring("status")).toBe(true);

    mocks.state!.value.rows = [{ ...categoricalRow("status", 0.6) }, mocks.state!.value.rows[1]];
    await flushPromises();
    expect(rescoring("status")).toBe(false);
    expect(rescoring("service")).toBe(true);
  });

  it("shows the loader on every panel from the comparison switch itself, before the run starts", async () => {
    mountDrillDown();
    await flushPromises();
    mocks.run.mockClear();

    await wrapper!.setProps({ preset: "recent" });
    const cards = wrapper!.findAllComponents({ name: "DrilldownFieldCard" });

    expect(mocks.run).not.toHaveBeenCalled();
    expect(cards.map((card) => card.props("rescoring"))).toEqual([true, true]);
    const line = cards[0].findComponent({ name: "LoadingProgress" });
    expect(line.props()).toMatchObject({ loading: true, indeterminate: true });
  });

  describe("fields with no value", () => {
    const fields = [
      { name: "status" },
      { name: "service", isInterestingField: true },
      { name: "zone" },
    ];
    const shown = () =>
      wrapper!
        .findAll('[data-test="logs-drilldown-rows"] > [data-field]')
        .map((panel) => panel.attributes("data-field"));

    const absentSamples = [{ status: "500", service: "api", zone: null }];
    const skeleton = (field: string) =>
      wrapper!.find(`[data-test="logs-drilldown-card-skeleton"][data-field="${field}"]`);

    it("keeps a field absent from the loaded rows out of the grid and unqueried while scrolling", async () => {
      vi.useFakeTimers();
      mocks.state!.value = { ...makeState(), candidateFields: ["status", "service", "zone"] };
      mountDrillDown(null, { fields, samples: absentSamples });
      await flushPromises();
      await reachEnd();
      await reachEnd();
      vi.advanceTimersByTime(VISIBLE_DEBOUNCE_MS);

      expect(shown()).toEqual(["status", "service"]);
      expect(skeleton("zone").exists()).toBe(false);
      expect(mocks.setVisibleFields.mock.calls.flat(2)).not.toContain("zone");
      expect(mocks.scoreFields).not.toHaveBeenCalled();
      expect(wrapper!.find('[data-test="logs-drilldown-load-more"]').exists()).toBe(true);
    });

    it("lays out absent fields on Load more, queries them on screen and keeps the empty ones as No data", async () => {
      vi.useFakeTimers();
      mocks.state!.value = {
        ...makeState(),
        candidateFields: ["status", "service", "zone", "region"],
      };
      mountDrillDown(null, {
        fields: [...fields, { name: "region" }],
        samples: absentSamples,
      });
      await flushPromises();

      await wrapper!.find('[data-test="logs-drilldown-load-more"]').trigger("click");
      expect(shown()).toEqual(["status", "service", "zone", "region"]);
      expect(wrapper!.find('[data-test="logs-drilldown-load-more"]').exists()).toBe(false);

      for (const field of ["zone", "region"]) {
        observers
          .find((entry) => entry.target?.getAttribute("data-field") === field)
          ?.callback([{ isIntersecting: true }]);
      }
      vi.advanceTimersByTime(VISIBLE_DEBOUNCE_MS);
      expect(mocks.setVisibleFields).toHaveBeenLastCalledWith(
        expect.arrayContaining(["zone", "region"]),
      );

      mocks.state!.value.rows = [
        ...mocks.state!.value.rows,
        { ...categoricalRow("zone", 0), selectionCoverage: 0, baselineCoverage: 0 },
        categoricalRow("region", 0.4),
      ];
      await flushPromises();
      expect(shown()).toEqual(["status", "service", "zone", "region"]);
      expect(
        wrapper!
          .find('[data-test="logs-drilldown-card"][data-field="zone"]')
          .find('[data-test="logs-drilldown-card-no-data"]')
          .exists(),
      ).toBe(true);
    });

    it("drops the no-fields state once Load more lays out the absent fields", async () => {
      // An id-like field is never a default panel, so the only candidate left is the empty one.
      mocks.state!.value = {
        ...makeState(),
        rows: [
          categoricalRow("request_id", 0.5),
          { ...categoricalRow("zone", 0), selectionCoverage: 0, baselineCoverage: 0 },
        ],
        candidateFields: ["request_id", "zone"],
      };
      mountDrillDown(null, {
        fields: [{ name: "request_id" }, { name: "zone" }],
        samples: [{ request_id: "r1", zone: null }],
      });
      await flushPromises();
      expect(wrapper!.find('[data-test="logs-drilldown-empty"]').exists()).toBe(true);

      await wrapper!.find('[data-test="logs-drilldown-load-more"]').trigger("click");
      expect(shown()).toEqual(["zone"]);
      expect(wrapper!.find('[data-test="logs-drilldown-empty"]').exists()).toBe(false);
    });

    it("shows and queries an absent field once it is ticked", async () => {
      mocks.state!.value = { ...makeState(), candidateFields: ["status", "service", "zone"] };
      mountDrillDown(null, { fields, samples: absentSamples });
      await flushPromises();

      await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-zone"]').trigger("click");
      expect(mocks.scoreFields).toHaveBeenCalledWith(["zone"]);
      await wrapper!.setProps({ pinned: ["zone"] });
      expect(shown()).toEqual(["zone"]);
    });

    it("keeps every field when quick mode loaded only the interesting ones", async () => {
      autoIntersect = false;
      mocks.state!.value = { ...makeState(), candidateFields: ["status", "service", "zone"] };
      mountDrillDown(null, { fields, samples: [{ _timestamp: 1, service: "api" }] });
      await flushPromises();

      expect(shown()).toEqual(["status", "service", "zone"]);
    });

    it("leaves a traces field with no coverage in the sample out of the default grid", async () => {
      mocks.state!.value = {
        ...makeState(),
        rows: [
          categoricalRow("status", 0.6),
          { ...categoricalRow("service", 0.2), selectionCoverage: 0, baselineCoverage: 0 },
        ],
      };
      mountDrillDown(null, { streamType: "traces", fields });
      await flushPromises();

      expect(shown()).toEqual(["status"]);
      await wrapper!.setProps({ pinned: ["service"] });
      expect(shown()).toEqual(["service"]);
    });
  });

  it("cuts a long field name in its middle so names sharing a prefix stay apart", async () => {
    mountDrillDown(null, { fields: [{ name: "service_k8s_pod_name" }] });
    await flushPromises();

    const name = wrapper!
      .find('[data-test="logs-drilldown-dimension-service_k8s_pod_name"]')
      .findComponent({ name: "OTruncatedText" });
    expect(name.props()).toMatchObject({ truncate: "middle", text: "service_k8s_pod_name" });
  });

  it("names what the sidebar's figure means: difference while comparing, coverage otherwise", async () => {
    mocks.state!.value = { ...makeState(), rows: [categoricalRow("status", 0.6)] };
    mountDrillDown(null, {});
    await flushPromises();

    const info = () =>
      wrapper!.find('[data-test="logs-drilldown-dimensions-metric-info"]').text().trim();
    const row = wrapper!.find('[data-test="logs-drilldown-dimension-status"]');
    expect(row.attributes("data-dimension")).toBe("status");
    expect(row.find('[data-test="logs-drilldown-dimension-metric"]').text()).toBe("60%");
    expect(info()).toBe(
      "Percent beside each field: how much its values differ between Selected and Baseline",
    );

    mocks.state!.value = { ...mocks.state!.value, comparing: false };
    await flushPromises();
    expect(row.find('[data-test="logs-drilldown-dimension-metric"]').text()).toBe("100%");
    expect(info()).toBe("Percent beside each field: share of rows that have it");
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

  describe("dimension rail on a phone", () => {
    const drawerList = () =>
      document.querySelector(
        '[data-test="logs-drilldown-dimensions-drawer"] [data-test="logs-drilldown-dimensions"]',
      );

    it("gives the rail no splitter width and opens the list in a drawer from the toggle", async () => {
      mocks.isMobile!.value = true;
      mountDrillDown(
        null,
        { sidebarWidth: 30 },
        { "sidebar-top": '<div data-test="stream-slot" />' },
      );
      await flushPromises();

      const splitter = wrapper!.findComponent({ name: "OSplitter" });
      expect(splitter.props("modelValue")).toBe(0);
      expect(splitter.props("limits")).toEqual([0, 0]);
      expect(splitter.find('[data-test="logs-drilldown-dimensions"]').exists()).toBe(false);
      expect(drawerList()).toBeNull();

      await wrapper!.find('[data-test="logs-drilldown-dimensions-toggle"]').trigger("click");
      await flushPromises();
      expect(drawerList()).not.toBeNull();
      expect(drawerList()!.querySelector('[data-test="stream-slot"]')).not.toBeNull();
      expect(wrapper!.emitted("update:sidebarWidth")).toBeUndefined();

      await wrapper!.find('[data-test="logs-drilldown-dimensions-toggle"]').trigger("click");
      await flushPromises();
      expect(wrapper!.findComponent({ name: "ODrawer" }).props("open")).toBe(false);
    });

    it("keeps the desktop rail inside the splitter at the host width", async () => {
      mountDrillDown(null, { sidebarWidth: 30 });
      await flushPromises();

      const splitter = wrapper!.findComponent({ name: "OSplitter" });
      expect(splitter.props("modelValue")).toBe(30);
      expect(splitter.props("limits")).toEqual([15, 40]);
      expect(splitter.find('[data-test="logs-drilldown-dimensions"]').exists()).toBe(true);
      expect(wrapper!.findComponent({ name: "ODrawer" }).exists()).toBe(false);
    });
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

  it("treats checkboxes as filters: checking emits the set, a set shows only its fields, Clear empties it", async () => {
    mountDrillDown();
    await flushPromises();
    const cards = () =>
      wrapper!.findAll('[data-test="logs-drilldown-card"]').map((c) => c.attributes("data-field"));
    expect(cards()).toEqual(["status", "service"]);
    expect(wrapper!.find('[data-test="logs-drilldown-dimensions-count"]').text()).toContain(
      "0 selected",
    );

    await wrapper!.find('[data-test="logs-drilldown-dimension-checkbox-service"]').trigger("click");
    expect(wrapper!.emitted("update:pinned")?.[0]).toEqual([["service"]]);
    await wrapper!.setProps({ pinned: ["service"] });
    await flushPromises();

    expect(cards()).toEqual(["service"]);
    expect(wrapper!.find('[data-test="logs-drilldown-dimensions-count"]').text()).toContain(
      "1 selected",
    );
    await wrapper!.find('[data-test="logs-drilldown-dimensions-clear"]').trigger("click");
    expect(wrapper!.emitted("update:pinned")?.at(-1)).toEqual([[]]);
  });

  it("offers no comparison at the top of the compare menu and clears the preset", async () => {
    mountDrillDown(null, { preset: "errors" });
    await flushPromises();

    await wrapper!.find('[data-test="logs-drilldown-preset-none"]').trigger("click");
    expect(wrapper!.emitted("update:preset")?.[0]).toEqual([null]);
  });

  it("shows the engine's value names while filters keep the raw value", async () => {
    mocks.state!.value.rows = [
      {
        ...categoricalRow("span_kind", 0.5),
        values: [
          {
            value: "2",
            label: "SERVER",
            raw: "2",
            selectionCount: 1,
            baselineCount: 1,
            selectionShare: 0.5,
            baselineShare: 0.5,
          },
        ],
      },
    ];
    mountDrillDown(null, { streamType: "traces" });
    await flushPromises();

    expect(injectedRows(panelById("logs-drilldown-span_kind"))[0].x_axis_1).toBe("SERVER");
    await openFirstEntry();
    await wrapper!.find('[data-test="logs-drilldown-point-include"]').trigger("click");
    expect(wrapper!.emitted("action")?.[0]).toEqual([
      { type: "include", field: "span_kind", raw: "2" },
    ]);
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

  it("tells the summary which baseline and custom selection the run scored", async () => {
    const custom = { sql: "duration > 1000", label: "Heatmap box" };
    mountDrillDown(
      { start: RANGE_START + STEP, end: RANGE_START + 2 * STEP },
      { baselineMode: "before", customSelection: custom },
    );

    mocks.state!.value.runId = 1;
    await flushPromises();

    expect(wrapper!.emitted("summary")?.at(-1)?.[0]).toMatchObject({
      baselineMode: "before",
      customSelection: custom,
    });
  });

  it("reports the compared sides as soon as the run sets them, before it completes", async () => {
    mountDrillDown();
    await flushPromises();
    const slow = { mode: "slow" as const, common: "", selection: '"took" > 900', baseline: "x" };

    mocks.state!.value.sides = slow;
    await flushPromises();

    expect(wrapper!.emitted("sides")?.at(-1)).toEqual([slow]);
    expect(wrapper!.emitted("summary")).toBeUndefined();
  });

  it("keeps the last compared sides while a slow threshold is still pending", async () => {
    mountDrillDown();
    await flushPromises();
    const count = wrapper!.emitted("sides")?.length ?? 0;

    mocks.state!.value.sides = { mode: "none", common: "", selection: "", baseline: "" };
    await flushPromises();

    expect(wrapper!.emitted("sides")?.length ?? 0).toBe(count);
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
      baselineMode: "rest",
      customSelection: null,
    });
  });
});
