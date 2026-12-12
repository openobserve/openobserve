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

import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import CorrelationAlertChart from "./CorrelationAlertChart.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    props: ["panelSchema"],
    emits: ["error", "series-data-update", "loading-state-change"],
    template: "<div data-test='panel' />",
  },
}));

describe("CorrelationAlertChart", () => {
  const alert = { id: "a1", name: "CPU high", query_type: "promql", query: "node_cpu > 90" };
  const mountChart = () =>
    mount(CorrelationAlertChart, {
      props: {
        stream: { stream_name: "node_cpu", stream_type: "metrics", filters: {}, alerts: [alert] },
        chart: { key: "node_cpu:a1", alerts: [alert], query: alert.query, queryType: "promql" },
        firings: [],
        timeObj: { start_time: new Date(0), end_time: new Date(60_000) },
      },
      global: { plugins: [i18n, store] },
    });
  const mark = { data: [[0, null]] };

  it.each([
    {
      run: "a series with values",
      series: [{ name: "n1", data: [[0, 95]] }, mark],
      empty: false,
      error: "",
    },
    { run: "only the mark line series", series: [mark], empty: true, error: "" },
    { run: "a failure", series: undefined, empty: false, error: "bad query" },
  ])("reports after $run whether the query found nothing, or its error", async (run) => {
    const { series, empty, error } = run;
    const chart = mountChart();
    const panel = chart.findComponent({ name: "PanelSchemaRenderer" }).vm;
    panel.$emit("loading-state-change", true);
    panel.$emit("error", { message: "", code: "" });
    // The renderer's loading flag drops before the run's converted series arrive.
    panel.$emit("loading-state-change", false);
    await flushPromises();
    expect(chart.emitted("empty")).toBeUndefined();
    if (series) panel.$emit("series-data-update", { options: { series } });
    else panel.$emit("error", { message: "bad query" });
    await flushPromises();
    expect(chart.emitted("empty")).toEqual([[empty, error]]);
  });

  it.each([
    { alert: "a deleted alert", period_secs: undefined, note: true },
    { alert: "a live alert the server couldn't read", period_secs: 600, note: false },
  ])("says the alert was deleted only for $alert", ({ period_secs, note }) => {
    const gone = { id: "a2", name: "Gone", query_type: "sql", period_secs };
    const chart = mount(CorrelationAlertChart, {
      props: {
        stream: { stream_name: "node_cpu", stream_type: "metrics", filters: {}, alerts: [gone] },
        chart: { key: "node_cpu:a2", alerts: [gone], queryType: "sql" },
        firings: [],
        timeObj: { start_time: new Date(0), end_time: new Date(60_000) },
      },
      global: { plugins: [i18n, store] },
    });
    expect(chart.find('[data-test="correlation-alert-chart-deleted"]').exists()).toBe(note);
  });

  it.each([
    { chart: "a PromQL alert's own query", alertRef: { ...alert, threshold: 90, operator: ">=" } },
    {
      chart: "a SQL alert's average line",
      alertRef: {
        id: "a3",
        name: "CPU high",
        query_type: "sql",
        query: "SELECT avg(value) FROM m HAVING avg(value) >= 90",
      },
    },
  ])("marks the threshold on $chart", async ({ alertRef }) => {
    const chart = mount(CorrelationAlertChart, {
      props: {
        stream: {
          stream_name: "node_cpu",
          stream_type: "metrics",
          filters: {},
          alerts: [alertRef],
        },
        chart: {
          key: "node_cpu:a",
          alerts: [alertRef],
          query: alertRef.query,
          queryType: alertRef.query_type,
        },
        firings: [{ alert_id: alertRef.id, fired_at: 30_000_000, labels: {} }],
        timeObj: { start_time: new Date(0), end_time: new Date(60_000) },
        fallbackPanel: { config: { mark_line: [] }, layout: {} },
      },
      global: { plugins: [i18n, store] },
    });
    const panel = () => chart.findComponent({ name: "PanelSchemaRenderer" });
    await vi.waitFor(() => expect(panel().exists()).toBe(true));
    const marks = panel().props("panelSchema").config.mark_line;
    expect(marks.map((m: any) => [m.type, m.type === "yAxis" ? m.value : 0])).toEqual([
      ["yAxis", 90],
      ["xAxis", 0],
    ]);
  });

  it("shows a failed alert query in red with a Retry that runs it again", async () => {
    const chart = mountChart();
    const panel = () => chart.findComponent({ name: "PanelSchemaRenderer" });
    const first = panel().vm;

    panel().vm.$emit("error", { message: "unknown label in query", code: "400" });
    await flushPromises();
    const failed = chart.findComponent(OEmptyState);
    expect(failed.props("variant")).toBe("error");
    expect(failed.text()).toContain("unknown label in query");

    await chart.get('[data-test="correlation-alert-chart-retry"]').trigger("click");
    expect(chart.findComponent(OEmptyState).exists()).toBe(false);
    expect(panel().vm).not.toBe(first);
  });
});
