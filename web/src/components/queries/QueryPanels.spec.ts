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

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import store from "@/test/unit/helpers/store";
import RunningQueriesFilters from "./RunningQueriesFilters.vue";
import RunningQueriesRefresh from "./RunningQueriesRefresh.vue";
import RunningQueryDetails from "./RunningQueryDetails.vue";
import RunningDuration from "./RunningDuration.vue";
import { toRow } from "./queryRows";

const NOW_MS = 1_700_000_000_000;
const secondsAgo = (s: number) => (NOW_MS - s * 1000) * 1000;

describe("RunningQueriesFilters", () => {
  const mountFilters = (sources: string[] = []) =>
    mount(RunningQueriesFilters, {
      props: {
        counts: { total: 5, processing: 3, waiting: 2 },
        sourceCounts: { ui: 3, alerts: 2 },
        view: "all",
        search: "",
        sources,
        states: [],
      } as any,
      global: {
        plugins: [store],
        stubs: {
          OToggleGroup: true,
          OToggleGroupItem: true,
          OInput: true,
          OSelect: true,
          OStatStrip: true,
          OIcon: true,
        },
      },
    });

  const sourceSelect = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findComponent('[data-test="running-queries-source-filter"]') as any;

  it("offers only sources with running queries, plus any already picked", () => {
    const options = (sources: string[]) =>
      (sourceSelect(mountFilters(sources)).props("options") as any[]).map((o) => [
        o.value,
        String(o.suffix),
      ]);

    expect(options([])).toEqual([
      ["ui", "3"],
      ["alerts", "2"],
    ]);
    expect(options(["reports"])).toEqual([
      ["ui", "3"],
      ["alerts", "2"],
      ["reports", "0"],
    ]);
  });

  it("counts each state chip", () => {
    const items = mountFilters().findComponent({ name: "OStatStrip" }).props("items") as any[];

    expect(items.map((i) => [i.key, i.value])).toEqual([
      ["processing", 3],
      ["waiting", 2],
      ["total", 5],
    ]);
  });

  it("reports view, search, source and state changes", () => {
    const wrapper = mountFilters();

    wrapper.findComponent({ name: "OToggleGroup" }).vm.$emit("update:modelValue", "summary");
    wrapper.findComponent({ name: "OInput" }).vm.$emit("update:modelValue", "alice");
    sourceSelect(wrapper).vm.$emit("update:modelValue", ["ui"]);
    wrapper.findComponent({ name: "OStatStrip" }).vm.$emit("update:selectedKeys", ["waiting"]);

    expect(wrapper.emitted("update:view")).toEqual([["summary"]]);
    expect(wrapper.emitted("update:search")).toEqual([["alice"]]);
    expect(wrapper.emitted("update:sources")).toEqual([[["ui"]]]);
    expect(wrapper.emitted("update:states")).toEqual([[["waiting"]]]);
  });
});

describe("RunningQueriesFilters search field", () => {
  const mountFilters = (props: object = {}) =>
    mount(RunningQueriesFilters, {
      props: {
        counts: { total: 0, processing: 0, waiting: 0 },
        sourceCounts: {},
        view: "all",
        search: "abc",
        sources: [],
        states: [],
        ...props,
      } as any,
      global: { plugins: [store] },
    });
  const fieldSelect = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findComponent('[data-test="running-queries-search-fields-select"]') as any;
  const thresholdSelect = (wrapper: ReturnType<typeof mount>) =>
    wrapper.findComponent('[data-test="running-queries-duration-select"]') as any;

  it("swaps the search box for the thresholds and clears the old filter", async () => {
    const wrapper = mountFilters();
    expect(thresholdSelect(wrapper).exists()).toBe(false);

    fieldSelect(wrapper).vm.$emit("update:modelValue", "exec_duration");
    await flushPromises();

    expect(wrapper.emitted("update:field")).toEqual([["exec_duration"]]);
    expect(wrapper.emitted("update:search")).toEqual([[""]]);
    expect(wrapper.find('[data-test="running-queries-search-input"]').exists()).toBe(false);
    expect(
      thresholdSelect(wrapper)
        .props("options")
        .map((o: any) => o.label),
    ).toEqual([
      "> 1 second",
      "> 5 seconds",
      "> 15 seconds",
      "> 30 seconds",
      "> 1 minute",
      "> 5 minutes",
      "> 10 minutes",
    ]);

    thresholdSelect(wrapper).vm.$emit("update:modelValue", 60);
    expect(wrapper.emitted("update:minExec")).toEqual([[60]]);
  });

  it("offers query range thresholds and drops them on leaving the field", async () => {
    const wrapper = mountFilters({ field: "query_range", minRange: 86_400 });

    expect(fieldSelect(wrapper).props("modelValue")).toBe("query_range");
    expect(thresholdSelect(wrapper).props("modelValue")).toBe(86_400);
    expect(thresholdSelect(wrapper).props("options").at(-1)).toEqual({
      value: 2_592_000,
      label: "> 1 month",
    });

    fieldSelect(wrapper).vm.$emit("update:modelValue", "all");
    await flushPromises();
    expect(wrapper.emitted("update:minRange")).toEqual([[null]]);
    expect(wrapper.find('[data-test="running-queries-search-input"]').exists()).toBe(true);
  });
});

describe("RunningQueriesRefresh", () => {
  it("passes the interval and refresh clicks up", () => {
    const wrapper = mount(RunningQueriesRefresh, {
      props: { interval: 10, lastRunAt: NOW_MS, failedAt: null, loading: false },
      global: { plugins: [store], stubs: { AutoRefreshInterval: true, ORefreshButton: true } },
    });

    expect(wrapper.findComponent({ name: "AutoRefreshInterval" }).props("modelValue")).toBe(10);
    wrapper.findComponent({ name: "AutoRefreshInterval" }).vm.$emit("update:modelValue", 30);
    wrapper.findComponent({ name: "ORefreshButton" }).vm.$emit("click");

    expect(wrapper.emitted("update:interval")).toEqual([[30]]);
    expect(wrapper.emitted("refresh")).toHaveLength(1);
  });
});

describe("RunningQueryDetails", () => {
  const query = toRow({
    trace_id: "7f3a91c2e4b8d1aa",
    org_id: "production",
    user_id: "alice@acme.com",
    status: "processing",
    search_type: "dashboards",
    work_group: "short",
    stream_type: "logs",
    created_at: secondsAgo(100),
    started_at: secondsAgo(70),
    query: { sql: "SELECT 1", start_time: 1_699_996_400_000_000, end_time: 1_700_000_000_000_000 },
    scan_stats: { files: 2310, records: 184_200_000, original_size: 49356, compressed_size: 6120 },
    search_event_context: { folder_name: "Infra", dashboard_name: "K8s" },
  });

  const mountDetails = (row = query) =>
    mount(RunningQueryDetails, {
      props: { query: row, now: NOW_MS },
      global: { plugins: [store], stubs: { OCodeBlock: true } },
    });

  it("shows the source name, the three durations and both raw timestamps", () => {
    const text = mountDetails().text();

    expect(text).toContain("alice@acme.com");
    expect(text).toContain("Dashboards · Infra / K8s");
    expect(text).toContain("30s");
    expect(text).toContain("1m 10s");
    expect(text).toContain("1m 40s");
    expect(text).toContain("(1699996400000000)");
    expect(text).toContain("(1700000000000000)");
    expect(text).toContain("184.2M");
    expect(text).toContain("7f3a91c2e4b8d1aa");
  });

  it("falls back to dashes for a waiting query without stats or a user", () => {
    const text = mountDetails({
      ...query,
      user_id: "",
      started_at: 0,
      source_detail: "",
      files: null,
      records: null,
      original_size: null,
      compressed_size: null,
      start_time: 0,
      end_time: 0,
    }).text();

    expect(text).toContain("No user");
    expect(text).not.toContain("·");
    expect(text.match(/—/g)?.length).toBeGreaterThanOrEqual(7);
  });

  it("filters the details by label or value, and keeps the SQL while it matches", async () => {
    const wrapper = mountDetails();
    const search = wrapper.find('[data-test="running-queries-details-search"] input');
    const labels = () => wrapper.findAll("dt").map((label) => label.text());
    const sqlShown = () => wrapper.findComponent({ name: "OCodeBlock" }).exists();

    await search.setValue("trace");
    expect(labels()).toEqual(["Trace ID"]);
    expect(sqlShown()).toBe(false);

    await search.setValue("ALICE");
    expect(labels()).toEqual(["User"]);

    await search.setValue("size");
    expect(labels()).toEqual(["Original size", "Compressed size"]);

    await search.setValue("select 1");
    expect(labels()).toEqual([]);
    expect(sqlShown()).toBe(true);
  });

  it("shows the no-match state, and its action clears the search", async () => {
    const wrapper = mountDetails();
    await wrapper.find('[data-test="running-queries-details-search"] input').setValue("zzz");

    const empty = wrapper.findComponent({ name: "OEmptyState" });
    expect(empty.exists()).toBe(true);
    empty.vm.$emit("action", "clear-filters");
    await flushPromises();

    expect(wrapper.find('[data-test="running-queries-details-no-match"]').exists()).toBe(false);
    expect(wrapper.findAll("dt")).toHaveLength(16);
    expect(wrapper.findComponent({ name: "OCodeBlock" }).exists()).toBe(true);
  });
});

describe("RunningDuration", () => {
  it("shows a dash before the span starts and the duration after", () => {
    expect(mount(RunningDuration, { props: { seconds: null } }).text()).toBe("—");
    expect(mount(RunningDuration, { props: { seconds: 65 } }).text()).toBe("1m 5s");
  });
});
