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
import { queryClient } from "@/composables/query/queryClient";
import LogsDrillDown from "@/plugins/logs/drilldown/LogsDrillDown.vue";
import type { DrillDownAnalysisState } from "@/plugins/logs/drilldown/types";
import TracesDrillDown from "./TracesDrillDown.vue";
import { emptyTracesDrillDownState, type TracesDrillDownState } from "./tracesDrillDownState";

const mocks = vi.hoisted(() => ({
  state: null as Ref<DrillDownAnalysisState> | null,
  run: vi.fn(),
  cancel: vi.fn(),
  schema: vi.fn(),
}));

vi.mock("@/plugins/logs/drilldown/useDrilldownAnalysis", () => ({
  useDrilldownAnalysis: () => ({
    state: mocks.state,
    run: mocks.run,
    cancel: mocks.cancel,
    loadBins: vi.fn(),
    scoreFields: vi.fn(),
    rescoreField: vi.fn(),
  }),
}));

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    props: ["panelSchema", "injectedPromqlData", "selectedTimeObj", "variablesData"],
    template: "<div />",
  },
}));

vi.mock("@/services/stream", () => ({
  default: { schema: (...args: unknown[]) => mocks.schema(...args) },
}));

const S = 1_000_000;
const T = Date.UTC(2026, 9, 6, 10, 0, 0) * 1000;
const range = { start: T, end: T + 600 * S };

const makeState = (): DrillDownAnalysisState => ({
  sides: { mode: "none", common: "", selection: "", baseline: "" },
  comparing: false,
  histogram: [],
  histogramInterval: null,
  histogramLoading: false,
  rows: [],
  pendingFields: 0,
  together: null,
  selectionTotal: null,
  baselineTotal: null,
  errorsPresetAvailable: true,
  error: null,
});

let wrapper: VueWrapper | null = null;

const mountPage = (state: Partial<TracesDrillDownState> = {}) => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  wrapper = mount(TracesDrillDown, {
    attachTo: host,
    props: {
      streamName: "default",
      streams: [{ name: "default" }, { name: "other" }],
      range,
      baseFilter: "service_name = 'a'",
      runKey: 3,
      samples: [{ service_name: "a" }],
      state: { ...emptyTracesDrillDownState(), ...state },
    },
    global: { plugins: [i18n, store], stubs: { ...dropdownStubs } },
  });
  return wrapper;
};

const drillDown = () => wrapper!.findComponent(LogsDrillDown);

// Reads a binding whether LogsDrillDown declares it as a prop or still takes it as an attribute.
const bound = (name: string, attr: string): unknown => {
  const props = drillDown().props() as Record<string, unknown>;
  return name in props ? props[name] : drillDown().vm.$attrs[attr];
};

describe("TracesDrillDown", () => {
  beforeEach(() => {
    mocks.state = ref(makeState());
    mocks.run.mockClear();
    mocks.cancel.mockClear();
    mocks.schema.mockReset();
    mocks.schema.mockResolvedValue({
      data: {
        schema: [
          { name: "_timestamp", type: "Int64" },
          { name: "service_name", type: "Utf8" },
          { name: "duration", type: "Int64" },
          { name: "start_time", type: "Int64" },
          { name: "events", type: "Utf8" },
        ],
      },
    });
    queryClient.clear();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("runs the shared analysis on the traces stream with its schema, range and filter", async () => {
    mountPage();
    await flushPromises();
    await flushPromises();

    expect(mocks.schema).toHaveBeenCalledWith("default", "default", "traces");
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run.mock.calls[0][0]).toMatchObject({
      streamName: "default",
      streamType: "traces",
      range,
      baseFilter: "service_name = 'a'",
      samples: [{ service_name: "a" }],
      runKey: 3,
    });
    expect(mocks.run.mock.calls[0][0].fields).toEqual([
      { name: "_timestamp", type: "Int64" },
      { name: "service_name", type: "Utf8", isInterestingField: true },
      { name: "duration", type: "Int64", isInterestingField: true },
    ]);
  });

  it("hands a heatmap box over as a custom selection, with the baseline mode and Show spans", async () => {
    mountPage({
      selection: { start: T, end: T + 40 * S },
      duration: { lo: 100_000, hi: 500_000 },
      baselineMode: "before",
    });
    await flushPromises();
    await flushPromises();

    expect(bound("customSelection", "custom-selection")).toEqual({
      sql: "duration >= 100000 AND duration < 500000",
      label: "100ms–500ms",
    });
    expect(bound("baselineMode", "baseline-mode")).toBe("before");
    expect(bound("actionLabels", "action-labels")).toEqual({ showLogs: "Show spans" });
    // The engine reads the end as inclusive, so the exclusive box end goes over one µs early.
    expect(drillDown().props("selection")).toEqual({ start: T, end: T + 40 * S - 1 });
  });

  it("drops the box's band when the user brushes a new window", async () => {
    mountPage({ selection: { start: T, end: T + 40 * S }, duration: { lo: 1, hi: 2 } });
    await flushPromises();
    await flushPromises();

    drillDown().vm.$emit("update:selection", { start: T, end: T + 10 * S - 1 });

    expect(wrapper!.emitted("update:state")!.at(-1)![0]).toMatchObject({
      selection: { start: T, end: T + 10 * S },
      duration: null,
    });
  });

  it("hands a brush or a restored link to the engine with an inclusive end", async () => {
    mountPage({ selection: { start: T, end: T + 60 * S } });
    await flushPromises();
    await flushPromises();

    expect(mocks.run.mock.calls.at(-1)![0].selection).toEqual({ start: T, end: T + 60 * S - 1 });
  });

  it("drops the box when a preset is picked, and keeps a plain window", async () => {
    mountPage({ selection: { start: T, end: T + 40 * S }, duration: { lo: 1, hi: 2 } });
    await flushPromises();
    await flushPromises();

    drillDown().vm.$emit("update:preset", "errors");

    expect(wrapper!.emitted("update:state")!.at(-1)![0]).toMatchObject({
      preset: "errors",
      selection: null,
      duration: null,
    });
  });

  it("clears the box, window included, when the shared chip clears the custom selection", async () => {
    mountPage({ selection: { start: T, end: T + 40 * S }, duration: { lo: 1, hi: 2 } });
    await flushPromises();
    await flushPromises();

    drillDown().vm.$emit("update:customSelection", null);

    expect(wrapper!.emitted("update:state")!.at(-1)![0]).toMatchObject({
      selection: null,
      duration: null,
    });
  });

  it("keeps the checked fields as the filter set, empty meaning all", async () => {
    mountPage({ pinned: [] });
    await flushPromises();
    await flushPromises();

    expect(drillDown().props("pinned")).toEqual([]);
    drillDown().vm.$emit("update:pinned", ["service_name", "duration"]);
    expect(wrapper!.emitted("update:state")!.at(-1)![0]).toMatchObject({
      pinned: ["service_name", "duration"],
    });
  });

  it("clears the selection and its box band on Esc, and Esc with nothing selected does nothing", async () => {
    mountPage({ selection: { start: T, end: T + 40 * S }, duration: { lo: 1, hi: 2 } });
    await flushPromises();
    await flushPromises();
    const root = wrapper!.find('[data-test="traces-drill-down"]');

    await root.trigger("keydown", { key: "Escape" });
    expect(wrapper!.emitted("update:state")).toHaveLength(1);
    expect(wrapper!.emitted("update:state")![0][0]).toMatchObject({
      selection: null,
      duration: null,
    });

    await wrapper!.setProps({ state: emptyTracesDrillDownState() });
    await root.trigger("keydown", { key: "Escape" });
    expect(wrapper!.emitted("update:state")).toHaveLength(1);
    expect(Object.keys(wrapper!.emitted())).not.toContain("close");
  });

  it("forwards actions with the fields they were scored on, and the analysis state", async () => {
    mountPage();
    await flushPromises();
    await flushPromises();

    drillDown().vm.$emit("action", { type: "include", field: "service_name", raw: "a" });
    drillDown().vm.$emit("update:analyzing", true);
    drillDown().vm.$emit("update:pinned", ["service_name"]);

    const [action, fields] = wrapper!.emitted("action")![0] as [unknown, { name: string }[]];
    expect(action).toEqual({ type: "include", field: "service_name", raw: "a" });
    expect(fields.map((f) => f.name)).toContain("duration");
    expect(wrapper!.emitted("update:analyzing")!.at(-1)).toEqual([true]);
    expect(wrapper!.emitted("update:state")!.at(-1)![0]).toMatchObject({
      pinned: ["service_name"],
    });
  });

  it("passes the compared sides up as soon as the shared component knows them", async () => {
    mountPage({ preset: "slow" });
    await flushPromises();
    await flushPromises();
    const slow = { mode: "slow" as const, common: "", selection: "duration > 900", baseline: "x" };

    mocks.state!.value.sides = slow;
    await flushPromises();

    expect(wrapper!.emitted("sides")?.at(-1)).toEqual([slow]);
  });

  it("cancels the analysis through the shared component", async () => {
    mountPage();
    await flushPromises();
    await flushPromises();

    (wrapper!.vm as unknown as { cancel: () => void }).cancel();

    expect(mocks.cancel).toHaveBeenCalled();
  });

  it("shows the schema failure with a retry instead of the analysis", async () => {
    mocks.schema.mockRejectedValue(new Error("schema down"));
    mountPage();
    await flushPromises();
    await flushPromises();

    expect(wrapper!.find('[data-test="traces-drill-down-schema-error"]').exists()).toBe(true);
    expect(drillDown().exists()).toBe(false);
  });
});
