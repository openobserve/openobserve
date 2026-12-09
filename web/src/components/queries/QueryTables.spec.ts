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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";
import store from "@/test/unit/helpers/store";
import RunningQueriesList from "./RunningQueriesList.vue";
import SummaryList from "./SummaryList.vue";
import UserQueriesTable from "./UserQueriesTable.vue";
import { groupByUser, toRow, type RunningQueryRow } from "./queryRows";

const NOW_MS = 1_700_000_000_000;
const secondsAgo = (s: number) => (NOW_MS - s * 1000) * 1000;

const row = (overrides: Partial<RunningQueryRow> & { trace_id: string }): RunningQueryRow => ({
  ...toRow({
    trace_id: overrides.trace_id,
    org_id: "org-a",
    user_id: "a@x.com",
    status: "processing",
    search_type: "ui",
    work_group: "short",
    stream_type: "logs",
    created_at: secondsAgo(90),
    started_at: secondsAgo(60),
    query: { sql: "SELECT 1", start_time: secondsAgo(3600), end_time: secondsAgo(0) },
  }),
  ...overrides,
});

const running = row({ trace_id: "run" });
const waiting = row({ trace_id: "wait", status: "waiting", started_at: 0, user_id: "" });
const dashboard = row({
  trace_id: "dash",
  user_id: "b@x.com",
  source: "dashboards",
  source_detail: "Infra / K8s",
});

// Renders every cell slot and the expansion slot for each row, like OTable does.
const TableStub = defineComponent({
  name: "OTable",
  props: ["data", "columns", "rowActions", "selectedIds", "expandedIds", "columnVisibility"],
  emits: ["row-click", "update:selected-ids", "update:expandedIds", "retry"],
  template: `
    <div>
      <slot name="toolbar" />
      <slot name="toolbar-trailing" />
      <div v-if="!data.length"><slot name="empty" /></div>
      <div v-for="(item, i) in data" :key="i" data-test="stub-row">
        <span v-for="col in columns" :key="col.id" :data-test="'cell-' + col.id">
          <slot :name="'cell-' + col.id" :row="item" />
        </span>
        <slot name="expansion" :row="item" />
      </div>
      <slot name="selection-actions" />
    </div>`,
});

const EmptyStub = defineComponent({
  name: "OEmptyState",
  emits: ["action"],
  template: '<div data-test="empty-stub" />',
});

const mountWith = (component: any, props: object) =>
  mount(component, {
    props,
    global: { plugins: [store], stubs: { OTable: TableStub, OEmptyState: EmptyStub } },
  });

const table = (wrapper: ReturnType<typeof mount>) => wrapper.findComponent(TableStub);
const column = (wrapper: ReturnType<typeof mount>, id: string) =>
  (table(wrapper).props("columns") as any[]).find((col) => col.id === id);
const action = (wrapper: ReturnType<typeof mount>, id: string) =>
  (table(wrapper).props("rowActions") as any[]).find((a) => a.id === id);
const sortValue = (wrapper: ReturnType<typeof mount>, id: string, r: RunningQueryRow) =>
  column(wrapper, id).accessorFn(r);

describe("RunningQueriesList", () => {
  const mountList = (rows = [running, waiting, dashboard]) =>
    mountWith(RunningQueriesList, { rows, now: NOW_MS, selectedIds: [], filtered: true });

  it("shows the source type, its name, and a waiting tag in place of a run time", () => {
    const wrapper = mountList();
    const cells = (id: string) => wrapper.findAll(`[data-test="cell-${id}"]`).map((c) => c.text());

    expect(cells("source")).toEqual(["UI", "UI", "Dashboards"]);
    expect(cells("source_detail")).toEqual(["—", "—", "Infra / K8s"]);
    expect(cells("running_for")[0]).toBe("1m");
    expect(cells("running_for")[1]).toContain("Waiting");
    expect(cells("queued")[0]).toBe("30s");
    expect(cells("query_range")[0]).toContain("1h");
  });

  it("hides SQL by default and keeps the old columns visible", () => {
    const wrapper = mountList();

    expect(table(wrapper).props("columnVisibility")).toMatchObject({ sql: false, trace_id: false });
    expect(column(wrapper, "org_id")).toBeTruthy();
    expect(column(wrapper, "work_group")).toBeTruthy();
  });

  it("sorts waiting queries above started ones by queue time, and last by run time", () => {
    const wrapper = mountList();

    expect(sortValue(wrapper, "queued", waiting)).toBeGreaterThan(
      sortValue(wrapper, "queued", running),
    );
    expect(sortValue(wrapper, "running_for", waiting)).toBe(Number.NEGATIVE_INFINITY);
    expect(sortValue(wrapper, "running_for", running)).toBe(-running.started_at);
    expect(sortValue(wrapper, "source", dashboard)).toBe("Dashboards");
  });

  it("opens and cancels from the row actions and the row itself", async () => {
    const wrapper = mountList();

    action(wrapper, "details").onSelect(running);
    action(wrapper, "cancel").onSelect(waiting);
    table(wrapper).vm.$emit("row-click", dashboard);

    expect(wrapper.emitted("open")).toEqual([[running], [dashboard]]);
    expect(wrapper.emitted("cancel")).toEqual([[waiting]]);
    expect(action(wrapper, "details").dataTest()).toBe("queryList-btn");
    expect(action(wrapper, "cancel").dataTest()).toBe("cancelQuery-btn");
  });

  it("passes selection, bulk cancel, retry and clear-filters up", async () => {
    const wrapper = mountList();

    table(wrapper).vm.$emit("update:selected-ids", ["org-a/run"]);
    table(wrapper).vm.$emit("retry");
    await wrapper.find('[data-test="qm-multiple-cancel-query-btn"]').trigger("click");

    expect(wrapper.emitted("update:selectedIds")).toEqual([[["org-a/run"]]]);
    expect(wrapper.emitted("retry")).toHaveLength(1);
    expect(wrapper.emitted("cancel:selected")).toHaveLength(1);

    const empty = mountList([]);
    empty.findComponent(EmptyStub).vm.$emit("action", "clear-filters");
    expect(empty.emitted("clear:filters")).toHaveLength(1);
  });
});

describe("SummaryList", () => {
  const groups = groupByUser([running, waiting, dashboard]);
  const mountSummary = (rows = groups, expandedIds: string[] = []) => {
    const wrapper = mountWith(SummaryList, {
      rows,
      now: NOW_MS,
      selectedIds: [],
      filtered: false,
    });
    table(wrapper).vm.$emit("update:expandedIds", expandedIds);
    return wrapper;
  };

  it("lists each user's counts, sources and longest run", () => {
    const wrapper = mountSummary();
    const cells = (id: string) => wrapper.findAll(`[data-test="cell-${id}"]`).map((c) => c.text());

    expect(cells("waiting")).toEqual(["0", "1", "0"]);
    expect(cells("sources")).toEqual(["UI", "UI", "Dashboards"]);
    expect(cells("longest")[0]).toBe("1m");
    expect(cells("longest")[1]).toBe("—");
  });

  it("sorts the longest run by start, with waiting-only users last", () => {
    const wrapper = mountSummary();
    const waitingOnly = groups.find((g) => g.user_id === "")!;
    const started = groups.find((g) => g.user_id === "a@x.com")!;

    expect(sortValue(wrapper as any, "longest", waitingOnly as any)).toBe(Number.NEGATIVE_INFINITY);
    expect(sortValue(wrapper as any, "longest", started as any)).toBe(-running.started_at);
    expect(column(wrapper, "sources").accessorFn(started)).toBe("ui");
  });

  it("forwards open and cancel from a user's expanded queries", () => {
    const wrapper = mountSummary();
    const nested = wrapper.findAllComponents(UserQueriesTable)[0];

    nested.vm.$emit("open", running);
    nested.vm.$emit("cancel", running);

    expect(wrapper.emitted("open")).toEqual([[running]]);
    expect(wrapper.emitted("cancel:query")).toEqual([[running]]);
  });

  it("cancels a whole user and passes bulk actions up", async () => {
    const wrapper = mountSummary();

    action(wrapper, "cancel").onSelect(groups[0]);
    table(wrapper).vm.$emit("update:selected-ids", ["a@x.com"]);
    table(wrapper).vm.$emit("retry");
    await wrapper.find('[data-test="qm-multiple-cancel-query-btn"]').trigger("click");

    expect(wrapper.emitted("cancel")).toEqual([[groups[0]]]);
    expect(action(wrapper, "cancel").dataTest()).toBe("cancelQuery-btn");
    expect(wrapper.emitted("update:selectedIds")).toEqual([[["a@x.com"]]]);
    expect(wrapper.emitted("retry")).toHaveLength(1);
    expect(wrapper.emitted("cancel:selected")).toHaveLength(1);

    const empty = mountSummary([]);
    empty.findComponent(EmptyStub).vm.$emit("action", "clear-filters");
    expect(empty.emitted("clear:filters")).toHaveLength(1);
  });
});

describe("UserQueriesTable", () => {
  const mountNested = () =>
    mountWith(UserQueriesTable, { rows: [running, waiting, dashboard], now: NOW_MS });

  it("shows each query's org, source, name and times", () => {
    const wrapper = mountNested();
    const cells = (id: string) => wrapper.findAll(`[data-test="cell-${id}"]`).map((c) => c.text());

    expect(cells("source")).toEqual(["UI", "UI", "Dashboards"]);
    expect(cells("source_detail")).toEqual(["—", "—", "Infra / K8s"]);
    expect(cells("queued")[0]).toBe("30s");
    expect(cells("running_for")[1]).toContain("Waiting");
  });

  it("opens and cancels a query", () => {
    const wrapper = mountNested();

    action(wrapper, "details").onSelect(running);
    action(wrapper, "cancel").onSelect(waiting);
    table(wrapper).vm.$emit("row-click", dashboard);

    expect(wrapper.emitted("open")).toEqual([[running], [dashboard]]);
    expect(wrapper.emitted("cancel")).toEqual([[waiting]]);
    expect(action(wrapper, "details").dataTest()).toBe("running-queries-user-query-details-btn");
    expect(action(wrapper, "cancel").dataTest()).toBe("running-queries-user-query-cancel-btn");
  });
});
