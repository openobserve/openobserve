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
import { ref } from "vue";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { gt } from "@/types/i18n";
import { buildGroupsColumns } from "@/plugins/traces/composables/tracesGroupsColumns";
import { applyFilterTerm } from "@/utils/traces/filterUtils";
import TracesGroupsTable from "./TracesGroupsTable.vue";

const { mockSearch, mockCancelAll, mockCopy, sharedSearchObj } = vi.hoisted(() => ({
  mockSearch: vi.fn(),
  mockCancelAll: vi.fn(),
  mockCopy: vi.fn(),
  sharedSearchObj: {
    meta: { groupBy: "service_name", sqlMode: false },
    data: {
      editorValue: "",
      stream: {
        addToFilter: "",
        addToFilterMode: "replace",
        selectedStream: { value: "default" },
        selectedStreamFields: [] as { name: string; dataType: string }[],
        sqlFieldConditions: {} as Record<string, unknown>,
        sqlFieldFilter: null as unknown,
      },
    },
  },
}));

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery: mockSearch, cancelAll: mockCancelAll }),
}));

vi.mock("@/utils/clipboard", () => ({ copyToClipboard: mockCopy }));

vi.mock("@/composables/useTraces", async () => {
  const { Parser } = await import("@openobserve/node-sql-parser/build/datafusionsql");
  const tracesParser = { value: new Parser() };
  return { default: () => ({ searchObj: sharedSearchObj, tracesParser }) };
});

// Every live table shares `hoveredColumn`, so a leaked one renders CellActions on each later hover.
enableAutoUnmount(afterEach);

const HOUR_US = 3_600_000_000;
const START = 1_793_640_000_000_000;

const request = (over: Record<string, unknown> = {}) => ({
  stream: "default",
  key: "service_name",
  filter: "duration > 10",
  scope: "",
  startTime: START,
  endTime: START + HOUR_US,
  runId: 1,
  ...over,
});

const hit = (value: string | null, spans: number, errors: number) => ({
  ...(value === null ? {} : { value }),
  spans,
  errors,
  p50: 1500,
  p95: 2_000_000,
  p99: 3_000_000,
});

// The column whose cells the stub shows hover actions for, as OTable does for the hovered cell.
const hoveredColumn = ref<string | null>(null);

const OTableStub = {
  name: "OTable",
  props: ["data", "columns", "sortBy", "sortOrder", "loading"],
  emits: ["row-click", "sort-change", "cell-contextmenu"],
  setup: () => ({ hoveredColumn }),
  template: `<div>
    <div v-for="(row, i) in data" :key="i" data-test="row" @click="$emit('row-click', row)">
      <span v-for="col in columns" :key="col.id" :data-test="'cell-' + col.id">
        <slot :name="'cell-' + col.id" :row="row" />
        <span v-if="hoveredColumn === col.id" :data-test="'hover-' + col.id">
          <slot name="cell-hover-actions" :row="row" :column="col" :active="true" />
        </span>
      </span>
    </div>
    <slot v-if="!data.length" name="empty" />
  </div>`,
};

const sqlOf = (call: number) => mockSearch.mock.calls[call][0] as string;

const respond = (...responses: Array<Record<string, unknown>[] | Error>) => {
  for (const response of responses) {
    if (response instanceof Error) mockSearch.mockRejectedValueOnce(response);
    else mockSearch.mockResolvedValueOnce(response);
  }
};

const mountTable = async (props: Record<string, unknown> = {}) => {
  const wrapper = mount(TracesGroupsTable, {
    props: {
      request: request(),
      sort: { by: "errors", order: "desc" },
      columns: buildGroupsColumns("service_name", gt),
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        OTable: OTableStub,
        OContextMenu: { template: '<div><slot name="trigger" /><slot /></div>' },
        OContextMenuItem: {
          props: ["iconLeft"],
          emits: ["select"],
          template: "<button @click=\"$emit('select')\"><slot /></button>",
        },
        OContextMenuLabel: { template: "<div><slot /></div>" },
        OContextMenuSeparator: { template: "<hr />" },
        OSparkline: { name: "OSparkline", props: ["points"], template: "<i />" },
        QueryErrorState: {
          name: "QueryErrorState",
          props: ["errorMsg", "errorCode", "errorDetail", "filter"],
          template: "<div />",
        },
      },
    },
  });
  await flushPromises();
  return wrapper;
};

describe("TracesGroupsTable", () => {
  beforeEach(() => {
    mockSearch.mockReset();
    sharedSearchObj.meta.groupBy = "service_name";
    sharedSearchObj.data.stream.addToFilter = "";
    sharedSearchObj.data.stream.addToFilterMode = "replace";
    sharedSearchObj.data.editorValue = "";
    hoveredColumn.value = null;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("streams the groups query over the request's window, then the sparklines for the visible keys", async () => {
    respond([hit("cart", 200, 10), hit(null, 5, 0)], []);
    const wrapper = await mountTable();
    expect(mockSearch.mock.calls[0].slice(1, 3)).toEqual([START, START + HOUR_US]);
    expect(sqlOf(0)).toContain('GROUP BY "service_name" ORDER BY errors DESC, spans DESC LIMIT 50');
    expect(sqlOf(0)).toContain("WHERE duration > 10");
    expect(sqlOf(1)).toContain("histogram(_timestamp");
    expect(sqlOf(1)).toContain(`"service_name" IN ('cart') OR "service_name" IS NULL`);
    expect(wrapper.findAll('[data-test="row"]')).toHaveLength(2);
  });

  it("asks for no value count when fewer than 50 values came back", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable();
    expect(mockSearch).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="traces-groups-footer"]').exists()).toBe(false);
  });

  it("says how many values exist when the top 50 is only part of them", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => hit(`svc-${i}`, 100 - i, 0));
    respond(fifty, [], [{ n: 1234 }]);
    const wrapper = await mountTable();
    const distinctCall = mockSearch.mock.calls.findIndex((c) =>
      String(c[0]).startsWith("SELECT approx_distinct"),
    );
    expect(sqlOf(distinctCall)).toBe(
      'SELECT approx_distinct("service_name") AS n FROM "default" WHERE duration > 10',
    );
    expect(wrapper.find('[data-test="traces-groups-footer"]').text()).toBe(
      "Showing 50 of ~1.2K values",
    );
    expect(wrapper.emitted("update:count")!.at(-1)).toEqual([1234]);
  });

  it("stays loading until the distinct total past the row limit lands", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => hit(`svc-${i}`, 100 - i, 0));
    let landDistinct: (hits: Record<string, unknown>[]) => void = () => {};
    respond(fifty, []);
    mockSearch.mockReturnValueOnce(new Promise((resolve) => (landDistinct = resolve)));
    const wrapper = await mountTable();
    expect(wrapper.emitted("update:loading")!.at(-1)).toEqual([true]);
    landDistinct([{ n: 1234 }]);
    await flushPromises();
    expect(wrapper.emitted("update:loading")!.at(-1)).toEqual([false]);
    expect(wrapper.emitted("update:count")!.at(-1)).toEqual([1234]);
  });

  it("stops reporting loading when it leaves mid-load", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => hit(`svc-${i}`, 100 - i, 0));
    respond(fifty, []);
    mockSearch.mockReturnValueOnce(new Promise(() => {}));
    const wrapper = await mountTable();
    expect(wrapper.emitted("update:loading")!.at(-1)).toEqual([true]);
    wrapper.unmount();
    expect(wrapper.emitted("update:loading")!.at(-1)).toEqual([false]);
  });

  it("reports fetching only while the rows load, not during the distinct count", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => hit(`svc-${i}`, 100 - i, 0));
    let landRows: (hits: Record<string, unknown>[]) => void = () => {};
    mockSearch.mockReturnValueOnce(new Promise((resolve) => (landRows = resolve)));
    respond([]);
    mockSearch.mockReturnValueOnce(new Promise(() => {}));
    const wrapper = await mountTable();
    expect(wrapper.emitted("update:fetching")!.at(-1)).toEqual([true]);
    landRows(fifty);
    await flushPromises();
    expect(wrapper.emitted("update:loading")!.at(-1)).toEqual([true]);
    expect(wrapper.emitted("update:fetching")!.at(-1)).toEqual([false]);
  });

  it("stops reporting fetching when it leaves while the rows load", async () => {
    mockSearch.mockReturnValueOnce(new Promise(() => {}));
    const wrapper = await mountTable();
    expect(wrapper.emitted("update:fetching")!.at(-1)).toEqual([true]);
    wrapper.unmount();
    expect(wrapper.emitted("update:fetching")!.at(-1)).toEqual([false]);
  });

  it("shows no footer when the count is not above 50", async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => hit(`svc-${i}`, 100 - i, 0));
    respond(fifty, [], [{ n: 49 }]);
    const wrapper = await mountTable();
    expect(wrapper.find('[data-test="traces-groups-footer"]').exists()).toBe(false);
  });

  it("draws one sparkline per row from the histogram counts", async () => {
    respond([hit("cart", 200, 10)], [{ ts: "2026-11-02T17:22:30", value: "cart", spans: 9 }]);
    const wrapper = await mountTable();
    const points = wrapper.findComponent({ name: "OSparkline" }).props("points") as number[];
    expect(points.reduce((a, b) => a + b, 0)).toBe(9);
    expect(points.length).toBeGreaterThanOrEqual(24);
  });

  it("keeps the table without sparklines when the sparkline query fails", async () => {
    respond([hit("cart", 200, 10)], new Error("boom"));
    const wrapper = await mountTable();
    expect(wrapper.findAll('[data-test="row"]')).toHaveLength(1);
    expect(wrapper.findComponent({ name: "OSparkline" }).props("points")).toEqual([]);
    expect(wrapper.findComponent({ name: "QueryErrorState" }).exists()).toBe(false);
  });

  it("reports how many groups it shows once they load, and none while loading or failed", async () => {
    respond([hit("cart", 200, 10), hit(null, 5, 0)], []);
    const wrapper = await mountTable();
    expect(wrapper.emitted("update:count")).toEqual([[null], [2]]);
    respond(new Error("boom"));
    await wrapper.setProps({ request: request() });
    await flushPromises();
    expect(wrapper.emitted("update:count")!.at(-1)).toEqual([null]);
  });

  it("shows the error when the groups query fails", async () => {
    respond(
      Object.assign(new Error("Search SQL execute error"), {
        code: 20008,
        raw: { content: { error_detail: "bad column" } },
      }),
    );
    const wrapper = await mountTable();
    const errorState = wrapper.findComponent({ name: "QueryErrorState" });
    expect(errorState.props("errorMsg")).toBe("Search SQL execute error");
    expect(errorState.props("errorCode")).toBe(20008);
    expect(errorState.props("errorDetail")).toBe("bad column");
    expect(errorState.props("filter")).toBe("duration > 10");
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it("cancels the in-flight streams on a new load and on unmount", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable();
    const before = mockCancelAll.mock.calls.length;
    respond([hit("cart", 200, 10)], []);
    await wrapper.setProps({ sort: { by: "p95", order: "asc" } });
    expect(mockCancelAll.mock.calls.length).toBe(before + 1);
    wrapper.unmount();
    expect(mockCancelAll.mock.calls.length).toBe(before + 2);
  });

  it("labels an empty key (no value) and formats durations like the span list", async () => {
    respond([hit(null, 5, 0), hit("", 3, 0)], []);
    const wrapper = await mountTable();
    const values = wrapper.findAll('[data-test="cell-value"]').map((c) => c.text());
    expect(values).toEqual(["(no value)", "(no value)"]);
    expect(wrapper.find('[data-test="cell-p50"]').text()).toBe("1.50ms");
  });

  it("lets a cancelled load finish even though the cancelled stream never answers", async () => {
    mockSearch.mockReturnValue(new Promise(() => {}));
    const wrapper = await mountTable();
    const stale = (wrapper.vm as any).load() as Promise<void>;
    let settled = false;
    void stale.then(() => (settled = true));
    await wrapper.setProps({ sort: { by: "p95", order: "asc" } });
    await flushPromises();
    expect(settled).toBe(true);
    const current = (wrapper.vm as any).load() as Promise<void>;
    let unmountSettled = false;
    void current.then(() => (unmountSettled = true));
    wrapper.unmount();
    await flushPromises();
    expect(unmountSettled).toBe(true);
    mockSearch.mockReset();
  });

  it("names span_kind values like the span list, and filters on the stored number", async () => {
    respond([hit("2", 200, 10)], []);
    const wrapper = await mountTable({ request: request({ key: "span_kind" }) });
    expect(wrapper.find('[data-test="traces-groups-value"]').text()).toBe("Server");
    wrapper
      .findComponent(OTableStub)
      .vm.$emit("row-click", { value: "2" }, new MouseEvent("click"));
    expect(wrapper.emitted("open-group")).toEqual([["span_kind = '2'"]]);
  });

  it("shows a duration value like its percentiles", async () => {
    respond([hit("52", 200, 10)], []);
    const wrapper = await mountTable({ request: request({ key: "duration", textKey: false }) });
    expect(wrapper.find('[data-test="traces-groups-value"]').text()).toBe("52.00us");
  });

  it("shows a start_time value as a date, and filters on the exact nanoseconds", async () => {
    respond([hit("1797179849281479675", 200, 10)], []);
    const wrapper = await mountTable({ request: request({ key: "start_time", textKey: false }) });
    expect(wrapper.find('[data-test="traces-groups-value"]').text()).toBe(
      "2026-12-13 16:37:29.281",
    );
    wrapper.findComponent(OTableStub).vm.$emit("row-click", { value: "1797179849281479675" });
    expect(wrapper.emitted("open-group")).toEqual([["start_time = '1797179849281479675'"]]);
  });

  it("colours Error % red from 5 % and mutes zero", async () => {
    respond([hit("a", 100, 5), hit("b", 100, 4), hit("c", 100, 0)], []);
    const wrapper = await mountTable();
    const cells = wrapper.findAll('[data-test="traces-groups-error-pct"]');
    expect(cells.map((c) => c.text())).toEqual(["5.0%", "4.0%", "0%"]);
    expect(cells[0].classes()).toContain("text-status-error-text");
    expect(cells[1].classes()).not.toContain("text-status-error-text");
    expect(cells[2].classes()).toContain("text-text-muted");
  });

  it("re-runs with a new sort and emits it from a header click", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable();
    wrapper.findComponent(OTableStub).vm.$emit("sort-change", { column: "p95", order: "asc" });
    expect(wrapper.emitted("update:sort")).toEqual([[{ by: "p95", order: "asc" }]]);
    respond([hit("cart", 200, 10)], []);
    await wrapper.setProps({ sort: { by: "p95", order: "asc" } });
    await flushPromises();
    expect(sqlOf(2)).toContain("ORDER BY p95 ASC");
  });

  it("flips the order when the table clears the sort", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable();
    wrapper.findComponent(OTableStub).vm.$emit("sort-change", { column: "", order: "asc" });
    expect(wrapper.emitted("update:sort")).toEqual([[{ by: "errors", order: "asc" }]]);
  });

  it("row click opens the list filtered to the value, leaving the run to the page", async () => {
    respond([hit("it's", 200, 10)], []);
    const wrapper = await mountTable();
    wrapper
      .findComponent(OTableStub)
      .vm.$emit("row-click", { value: "it's" }, new MouseEvent("click"));
    expect(wrapper.emitted("open-group")).toEqual([["service_name = 'it''s'"]]);
    expect(sharedSearchObj.data.stream.addToFilter).toBe("");
  });

  it("row click on (no value) matches both null and empty", async () => {
    respond([hit(null, 5, 0)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    wrapper
      .findComponent(OTableStub)
      .vm.$emit("row-click", { value: null }, new MouseEvent("click"));
    expect(wrapper.emitted("open-group")).toEqual([
      ["(service_name IS NULL OR service_name = '')"],
    ]);
  });

  it("row click on (no value) of a non-text key matches null only", async () => {
    respond([hit(null, 5, 0)], []);
    const wrapper = await mountTable({ request: request({ key: "status_code", textKey: false }) });
    wrapper
      .findComponent(OTableStub)
      .vm.$emit("row-click", { value: null }, new MouseEvent("click"));
    expect(wrapper.emitted("open-group")).toEqual([["status_code IS NULL"]]);
  });

  const openMenu = async (value: string | null) => {
    respond([hit(value, 200, 10)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    wrapper.findComponent(OTableStub).vm.$emit("cell-contextmenu", {
      columnId: "spans",
      row: { value },
      value: 200,
    });
    await flushPromises();
    return wrapper;
  };

  const keyboardMenuOn = async (wrapper: any, testId: string) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-test", testId);
    wrapper.find(".contents").element.appendChild(tr);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    tr.dispatchEvent(event);
    await flushPromises();
    return event;
  };

  it("opens the menu for a focused row from the keyboard (Shift+F10)", async () => {
    respond([hit("cart", 200, 10), hit("checkout", 100, 0)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    const event = await keyboardMenuOn(wrapper, "o2-table-row-1");
    expect(event.defaultPrevented).toBe(false);
    await wrapper.find('[data-test="traces-groups-context-include-term"]').trigger("click");
    expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name='checkout'");
  });

  const pressOn = async (wrapper: any, init: KeyboardEventInit, inside = false) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-test", "o2-table-row-1");
    const button = tr.appendChild(document.createElement("button"));
    wrapper.find(".contents").element.appendChild(tr);
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    (inside ? button : tr).dispatchEvent(event);
    await flushPromises();
    return event;
  };

  const onPlatform = (platform: string) =>
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);

  it("leaves the menu keys to the browser off macOS, where it sends its own contextmenu", async () => {
    onPlatform("Win32");
    respond([hit("cart", 200, 10), hit("checkout", 100, 0)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    const event = await pressOn(wrapper, { key: "ContextMenu" });
    expect(event.defaultPrevented).toBe(false);
    expect(wrapper.find('[data-test="traces-groups-context-include-term"]').exists()).toBe(false);
  });

  it.each([
    ["Shift+F10", { key: "F10", shiftKey: true }],
    ["the ContextMenu key", { key: "ContextMenu" }],
  ])("opens the menu for a focused row on %s", async (_name, init) => {
    onPlatform("MacIntel");
    respond([hit("cart", 200, 10), hit("checkout", 100, 0)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    const event = await pressOn(wrapper, init);
    expect(event.defaultPrevented).toBe(true);
    await wrapper.find('[data-test="traces-groups-context-include-term"]').trigger("click");
    expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name='checkout'");
  });

  it("opens no menu on a plain F10, or on Shift+F10 from a control inside the row", async () => {
    onPlatform("MacIntel");
    respond([hit("cart", 200, 10), hit("checkout", 100, 0)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    const plain = await pressOn(wrapper, { key: "F10" });
    const inside = await pressOn(wrapper, { key: "F10", shiftKey: true }, true);
    expect(plain.defaultPrevented).toBe(false);
    expect(inside.defaultPrevented).toBe(false);
    expect(wrapper.find('[data-test="traces-groups-context-include-term"]').exists()).toBe(false);
  });

  it("opens no keyboard menu on a kept row while the groups reload", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    mockSearch.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.setProps({ request: request({ textKey: true, runId: 2 }) });
    const event = await keyboardMenuOn(wrapper, "o2-table-row-0");
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.find('[data-test="traces-groups-context-include-term"]').exists()).toBe(false);
  });

  it("still suppresses the menu outside a row or a data cell", async () => {
    respond([hit("cart", 200, 10)], []);
    const wrapper = await mountTable({ request: request({ textKey: true }) });
    const event = await keyboardMenuOn(wrapper, "something-else");
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.find('[data-test="traces-groups-context-include-term"]').exists()).toBe(false);
  });

  it("right-click Include term filters and stays in Groups", async () => {
    const wrapper = await openMenu("cart");
    await wrapper.find('[data-test="traces-groups-context-include-term"]').trigger("click");
    expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name='cart'");
    expect(sharedSearchObj.meta.groupBy).toBe("service_name");
  });

  // Applies the written term the way the search bar does, then clears it.
  const pick = async (value: string | null, term: "include" | "exclude") => {
    const wrapper = await openMenu(value);
    await wrapper.find(`[data-test="traces-groups-context-${term}-term"]`).trigger("click");
    const { addToFilter, addToFilterMode } = sharedSearchObj.data.stream;
    sharedSearchObj.data.editorValue = applyFilterTerm(
      addToFilter,
      sharedSearchObj.data.editorValue,
      addToFilterMode as "replace" | "append",
    );
    sharedSearchObj.data.stream.addToFilter = "";
    wrapper.unmount();
  };

  it("a second Include on the grouped field merges into the field's one condition", async () => {
    sharedSearchObj.data.editorValue = "duration > 10";
    await pick("cart", "include");
    await pick("checkout", "include");
    expect(sharedSearchObj.data.editorValue).toBe(
      "duration > 10 and (service_name='cart' or service_name='checkout')",
    );
  });

  it("a second Exclude on the grouped field keeps the first", async () => {
    await pick("batch-export", "exclude");
    await pick("mail-worker", "exclude");
    expect(sharedSearchObj.data.editorValue).toBe(
      "(service_name!='batch-export' and service_name!='mail-worker')",
    );
  });

  it("Include of an excluded value moves it to the included values", async () => {
    await pick("cart", "exclude");
    await pick("mail-worker", "exclude");
    await pick("cart", "include");
    expect(sharedSearchObj.data.editorValue).toBe(
      "(service_name='cart' and service_name!='mail-worker')",
    );
  });

  it("right-click Exclude term filters the value out and stays in Groups", async () => {
    const wrapper = await openMenu("cart");
    await wrapper.find('[data-test="traces-groups-context-exclude-term"]').trigger("click");
    expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name!='cart'");
    expect(sharedSearchObj.meta.groupBy).toBe("service_name");
  });

  it("right-click Open traces opens the list filtered to the value", async () => {
    const wrapper = await openMenu(null);
    await wrapper.find('[data-test="traces-groups-context-open-traces"]').trigger("click");
    expect(wrapper.emitted("open-group")).toEqual([
      ["(service_name IS NULL OR service_name = '')"],
    ]);
    expect(sharedSearchObj.data.stream.addToFilter).toBe("");
  });

  it("offers no Open in new tab or Copy item", async () => {
    const wrapper = await openMenu("cart");
    expect(wrapper.findAll("button").map((b) => b.text())).toEqual([
      "Include Term",
      "Exclude Term",
      "Open traces",
    ]);
  });

  describe("cell hover actions", () => {
    const hoverOn = async (column: string, value: string | null, key = "service_name") => {
      respond([hit(value, 200, 10)], []);
      const wrapper = await mountTable({ request: request({ key, textKey: true }) });
      hoveredColumn.value = column;
      await flushPromises();
      return wrapper;
    };
    const actions = (wrapper: any, column = "value") =>
      wrapper.find(`[data-test="hover-${column}"]`);

    it("offers Copy, Include and Exclude on the grouped field's cell", async () => {
      const wrapper = await hoverOn("value", "cart");
      const cell = actions(wrapper);
      expect(cell.find('[data-test="logs-cell-actions-copy-btn"]').exists()).toBe(true);
      expect(cell.find('[data-test="log-details-include-field-cart"]').exists()).toBe(true);
      expect(cell.find('[data-test="log-details-exclude-field-cart"]').exists()).toBe(true);
    });

    it.each(["spans", "errors", "p50", "p95", "p99"])("offers none on the %s column", async (c) => {
      const wrapper = await hoverOn(c, "cart");
      expect(actions(wrapper, c).exists()).toBe(true);
      expect(actions(wrapper, c).find('[data-test="logs-cell-actions-copy-btn"]').exists()).toBe(
        false,
      );
    });

    it("Include adds the context menu's filter and opens no traces", async () => {
      const wrapper = await hoverOn("value", "it's");
      await actions(wrapper)
        .find("[data-test='log-details-include-field-it\\'s']")
        .trigger("click");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name='it''s'");
      expect(wrapper.emitted("open-group")).toBeUndefined();
    });

    it("Exclude on (no value) filters out the null value alone, as a Logs cell does", async () => {
      const wrapper = await hoverOn("value", null);
      await actions(wrapper).find('[data-test^="log-details-exclude-field-"]').trigger("click");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name is not null");
      expect(wrapper.emitted("open-group")).toBeUndefined();
    });

    it.each([
      ["duration", "52"],
      ["start_time", "1797179849281479675"],
    ])("Copy copies the exact %s, not its formatted text", async (key, value) => {
      const wrapper = await hoverOn("value", value, key);
      await actions(wrapper).find('[data-test="logs-cell-actions-copy-btn"]').trigger("click");
      expect(mockCopy).toHaveBeenCalledWith(value, expect.any(Function));
    });

    it("Copy copies the shown value without opening traces", async () => {
      const wrapper = await hoverOn("value", "2", "span_kind");
      await actions(wrapper).find('[data-test="logs-cell-actions-copy-btn"]').trigger("click");
      expect(mockCopy).toHaveBeenCalledWith("Server", expect.any(Function));
      expect(wrapper.emitted("open-group")).toBeUndefined();
    });
  });
});
