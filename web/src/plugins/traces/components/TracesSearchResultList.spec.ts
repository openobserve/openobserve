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

import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import appStore from "@/stores";
import { applyFilterTerm } from "@/utils/traces/filterUtils";
import { buildTracesValueFilter } from "@/components/common/fieldPanel/tracesValueFilters";
import { NULL_CELL_KEY } from "@/utils/query/fieldValueKeys";

// ─── Clipboard mock — intercept copyToClipboard ────────────────────────────────
// vi.mock is hoisted by Vitest, so the factory runs before any const declarations.
// Use vi.hoisted() to create the spy in the hoisted scope so it's available
// both inside the factory and in test assertions.
//
// cellActionsColumnRef drives the column passed to the cell-actions slot in the
// TenstackTable stub.  The component uses `column.id` and `row[column.id]`
// directly in its @copy handler (not event args), so each copy test must set
// the right column.id + include the matching field in the hit before mounting.
const { mockQCopyToClipboard, cellActionsColumnRef } = vi.hoisted(() => ({
  mockQCopyToClipboard: vi.fn().mockResolvedValue(undefined),
  cellActionsColumnRef: {
    id: undefined as string | undefined,
    // #cell-hover-actions passes the OTableColumnDef directly, so `meta` lives
    // at the top level.
    meta: { disableCellAction: false },
  },
}));
vi.mock("@/components/ai-assistant/entry/AiEntryButton.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      inheritAttrs: false,
      setup:
        (_, { attrs }) =>
        () =>
          h("i", { "data-test": attrs.dataTest }),
    }),
  };
});

vi.mock("@/utils/clipboard", () => ({
  copyToClipboard: mockQCopyToClipboard,
}));
// ─── Shared searchObj reference — lets tests read addToFilter after mutation ─
const sharedSearchObj = {
  meta: {
    refreshInterval: 0,
    resultGrid: {
      navigation: {
        currentRowIndex: 0 as number | null,
        selectionActive: false,
        pendingPageSelection: null as any,
        lastOpenedId: null as string | null,
      },
    },
  },
  data: {
    editorValue: "",
    stream: {
      selectedStream: { value: "default" },
      selectedStreamFields: [] as any[],
      addToFilter: "",
      addToFilterMode: "replace",
      sqlFieldConditions: {} as Record<string, any>,
      sqlFieldFilter: null as any,
    },
    resultGrid: { columns: [] as any[], pageRequest: null as any, pageLoad: null as any },
  },
};

vi.mock("@/composables/useTraces", async () => {
  const { Parser } = await import("@openobserve/node-sql-parser/build/datafusionsql");
  const tracesParser = { value: new Parser() };
  return {
    default: () => ({
      searchObj: sharedSearchObj,
      tracesParser,
      updatedLocalLogFilterField: vi.fn(),
      loadLocalLogFilterField: vi.fn(),
    }),
    DEFAULT_TRACE_COLUMNS: {
      traces: ["service_name", "operation_name", "duration", "spans", "status", "service_latency"],
      spans: ["service_name", "operation_name", "duration", "span_status"],
    },
  };
});

vi.mock("@/plugins/traces/composables/useTracesTableColumns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/traces/composables/useTracesTableColumns")>()),
  useTracesTableColumns: () => ({
    buildColumns: vi.fn(() => []),
  }),
}));

// ─── CellActions stub — emits copy/add-search-term with the field + value
// that are passed down from the component via its @copy / @add-search-term
// bindings on the real CellActions component.  The stub captures the props
// and re-emits them verbatim so tests can trigger the component's handlers
// with explicit field/value pairs via wrapper.vm.$emit on the stub.
vi.mock("@/plugins/logs/data-table/CellActions.vue", () => ({
  default: {
    name: "CellActions",
    props: ["column", "row", "selectedStreamFields", "hideSearchTermActions", "hideAi"],
    emits: ["copy", "add-search-term", "send-to-ai-chat"],
    template: `<div data-test="stub-cell-actions" />`,
  },
}));

// ─── OTable stub — renders loading/empty/cell slots ─────────
// Also renders the cell-hover-actions slot so CellActions can be exercised.
// setup() exposes cellActionsColumnRef so each test can control column.id — the
// component's @copy handler uses column.id + row[column.id] from the slot scope,
// not the event args emitted by CellActions.
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: [
      "columns",
      "data",
      "rowClass",
      "getRowStatusColor",
      "loading",
      "sortBy",
      "sortOrder",
      "sortFieldMap",
      "sorting",
      "rowHeight",
      "virtualScroll",
      "fillHeight",
      "scrollEl",
      "scrollMargin",
      "enableColumnReorder",
      "defaultColumns",
      "showGlobalFilter",
      "selectedStreamFields",
      "wrap",
    ],
    emits: ["row-click", "row-auxclick", "sort-change", "close-column", "column-order-change"],
    setup() {
      return { cellActionsColumn: cellActionsColumnRef };
    },
    // Mirror the loading skeleton + cell slots so slot-split tests can assert on
    // rendered output.
    template: `
      <div data-test="stub-traces-table">
        <div v-if="loading && (!$slots.loading)" data-test="tenstack-table-skeleton-body">Skeleton loading...</div>
        <slot v-if="loading && (!data || data.length === 0) && $slots.loading" name="loading" />
        <slot v-else-if="!loading" name="empty" />
        <template v-if="data && data.length">
          <div data-test="stub-cell-operation_name"><slot name="cell-operation_name" :row="data[0]" /></div>
          <div data-test="stub-cell-span_status"><slot name="cell-span_status" :row="data[0]" /></div>
          <div data-test="stub-cell-status"><slot name="cell-status" :row="data[0]" /></div>
          <div data-test="stub-cell-actions-wrapper">
            <slot name="cell-hover-actions" :row="data[0]" :column="cellActionsColumn" :active="true" />
          </div>
        </template>
      </div>
    `,
  },
}));

vi.mock("./TraceTimestampCell.vue", () => ({
  default: {
    name: "TraceTimestampCell",
    props: ["item"],
    template: "<span />",
  },
}));
vi.mock("./TraceServiceCell.vue", () => ({
  default: { name: "TraceServiceCell", props: ["item"], template: "<span />" },
}));
vi.mock("./TraceLatencyCell.vue", () => ({
  default: { name: "TraceLatencyCell", props: ["item"], template: "<span />" },
}));
vi.mock("./TraceStatusCell.vue", () => ({
  default: { name: "TraceStatusCell", props: ["item"], template: "<span />" },
}));
vi.mock("./SpanStatusPill.vue", () => ({
  default: { name: "SpanStatusPill", props: ["status"], template: "<span />" },
}));
vi.mock("./SpanStatusCodeBadge.vue", () => ({
  default: {
    name: "SpanStatusCodeBadge",
    props: ["code", "grpcCode"],
    template: "<span />",
  },
}));

// Reka UI portals menu content into <body>; render it inline so tests can query it.
vi.mock("reka-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("reka-ui")>();
  return { ...actual, ContextMenuPortal: actual.ContextMenuContent };
});

import TracesSearchResultList from "./TracesSearchResultList.vue";

const makeHit = (id: string, errors = 0) => ({
  trace_id: id,
  service_name: "frontend",
  operation_name: "GET /",
  duration: 120000,
  spans: 3,
  errors,
  services: { frontend: { duration: 120000 } },
  trace_start_time: Date.now() * 1000,
});

describe("TracesSearchResultList", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
    // Reset shared searchObj state between tests
    sharedSearchObj.data.stream.addToFilter = "";
    sharedSearchObj.data.stream.addToFilterMode = "replace";
    sharedSearchObj.data.stream.selectedStreamFields = [];
    sharedSearchObj.data.stream.sqlFieldConditions = {};
    sharedSearchObj.data.stream.sqlFieldFilter = null;
    sharedSearchObj.data.editorValue = "";
    sharedSearchObj.data.resultGrid.columns = [];
    // Reset the column ref so copy tests don't bleed into each other
    cellActionsColumnRef.id = undefined;
  });

  const mount_ = (props: { hits: any[]; loading: boolean } & Record<string, any>) =>
    mount(TracesSearchResultList, {
      props: props as any,
      global: { plugins: [i18n, store] },
    });

  // ─── Wrap toggle ──────────────────────────────────────────────────────────
  //
  // Long operation names are the reason this exists: a trace or span name is
  // often the widest thing on the row, and clipping it hides the part that
  // distinguishes one entry from the next. Same affordance the logs table has.
  describe("version column", () => {
    const hits = [{ trace_id: "t1", service_name: "svc", duration: 1, start_time: 1 }];
    beforeEach(() => {
      sharedSearchObj.data.resultGrid.columns = [{ id: "service_name" }, { id: "duration" }];
      sharedSearchObj.data.stream.selectedFields = ["service_name", "duration"];
    });

    it("adds a local Version column after the service only when asked", () => {
      wrapper = mount_({ hits, loading: false, versionColumn: true });
      const ids = (
        wrapper.findComponent({ name: "OTable" }).props("columns") as { id: string }[]
      ).map((column) => column.id);
      expect(ids).toEqual(["service_name", "o2_service_version", "duration"]);
      expect(sharedSearchObj.data.resultGrid.columns.map((c: { id: string }) => c.id)).toEqual([
        "service_name",
        "duration",
      ]);
      wrapper.unmount();
      wrapper = mount_({ hits, loading: false });
      expect(
        (wrapper.findComponent({ name: "OTable" }).props("columns") as { id: string }[]).length,
      ).toBe(2);
    });

    it("renders an empty cell when a trace carries no version and never persists the column", () => {
      wrapper = mount_({ hits, loading: false, versionColumn: true });
      const table = wrapper.findComponent({ name: "OTable" });
      const version = (table.props("columns") as any[]).find((c) => c.id === "o2_service_version");
      expect(version.accessorFn({ o2_service_version: "v1.1.0" })).toBe("v1.1.0");
      expect(version.accessorFn({})).toBe("");
      table.vm.$emit("column-order-change", ["o2_service_version", "service_name", "duration"]);
      expect(sharedSearchObj.data.stream.selectedFields).toEqual(["service_name", "duration"]);
    });
  });

  describe("wrap", () => {
    const row = {
      trace_id: "t1",
      operation_name: "GET /api/v2/organizations/default/very/long/operation/name/that/overflows",
      service_name: "svc",
      duration: 1234,
      spans: 3,
      errors: 0,
      start_time: 1,
    };

    // Columns come from the shared searchObj, not props — without them the
    // table renders no cells and the assertions below would pass vacuously.
    beforeEach(() => {
      sharedSearchObj.data.resultGrid.columns = [
        { id: "operation_name" },
        { id: "service_name" },
        { id: "duration" },
      ];
      sharedSearchObj.data.stream.selectedFields = ["operation_name", "service_name", "duration"];
    });

    it("does not wrap by default", () => {
      wrapper = mount_({ hits: [row], loading: false });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBeFalsy();
    });

    it("passes the wrap flag down to the table", () => {
      wrapper = mount_({ hits: [row], loading: false, wrap: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBe(true);
    });

    // The operation-name cell clips with `truncate` of its own, which would
    // survive the table-level wrap and keep the name cut off.
    it("stops truncating the operation name when wrapping", () => {
      wrapper = mount_({ hits: [row], loading: false, wrap: true });
      const cell = wrapper.find('[data-test="trace-row-operation-name"]');
      expect(cell.exists()).toBe(true);
      expect(cell.classes()).not.toContain("truncate");
    });

    it("still truncates the operation name when not wrapping", () => {
      wrapper = mount_({ hits: [row], loading: false, wrap: false });
      const cell = wrapper.find('[data-test="trace-row-operation-name"]');
      expect(cell.classes()).toContain("truncate");
    });
  });

  // ─── Loading state ────────────────────────────────────────────────────────
  describe("loading state", () => {
    it("shows skeleton while loading", () => {
      wrapper = mount_({ hits: [], loading: true });
      expect(wrapper.find('[data-test="tenstack-table-skeleton-body"]').exists()).toBe(true);
    });

    it("hides the empty state while loading", () => {
      wrapper = mount_({ hits: [], loading: true });
      expect(wrapper.text()).not.toContain("No traces found");
    });
  });

  // ─── Empty / no-results state ─────────────────────────────────────────────
  describe("empty state", () => {
    it("shows no-results message when search performed and hits are empty", () => {
      wrapper = mount_({ hits: [], loading: false, searchPerformed: true });
      expect(wrapper.text()).toContain("No traces found");
    });

    it("does not show spinner in empty state", () => {
      wrapper = mount_({ hits: [], loading: false, searchPerformed: true });
      expect(wrapper.find('[data-test="traces-search-result-loading-indicator"]').exists()).toBe(
        false,
      );
    });

    it("does not show the table in empty state", () => {
      wrapper = mount_({ hits: [], loading: false, searchPerformed: true });
      expect(wrapper.find('[data-test="traces-table-wrapper"]').exists()).toBe(false);
    });

    it("does not show no-results message when searchPerformed is false", () => {
      wrapper = mount_({ hits: [], loading: false, searchPerformed: false });
      expect(wrapper.text()).not.toContain("No traces found");
    });
  });

  // ─── Results state ────────────────────────────────────────────────────────
  describe("results state", () => {
    const hits = [makeHit("trace-1"), makeHit("trace-2")];

    it("shows the table wrapper when hits exist", () => {
      wrapper = mount_({ hits, loading: false, searchPerformed: true });
      expect(wrapper.find('[data-test="traces-table-wrapper"]').exists()).toBe(true);
    });

    it("does not show spinner when hits exist", () => {
      wrapper = mount_({ hits, loading: false, searchPerformed: true });
      expect(wrapper.find('[data-test="traces-search-result-loading-indicator"]').exists()).toBe(
        false,
      );
    });

    it("does not show the no-results message when hits exist", () => {
      wrapper = mount_({ hits, loading: false, searchPerformed: true });
      expect(wrapper.text()).not.toContain("No traces found");
    });
  });

  // ─── Open in a new tab ────────────────────────────────────────────────────
  describe("open in new tab", () => {
    const hit = makeHit("t-new-tab");
    const href = (row: any) => `/web/traces/trace?trace_id=${row.trace_id}`;

    beforeEach(() => {
      sharedSearchObj.data.resultGrid.columns = [{ id: "operation_name" }];
    });

    it("renders the operation name as a real link to the trace", () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      const link = wrapper.find('[data-test="trace-row-link"]');
      expect(link.exists()).toBe(true);
      expect(link.element.tagName).toBe("A");
      expect(link.attributes("href")).toBe("/web/traces/trace?trace_id=t-new-tab");
    });

    it("keeps the link out of the tab order because the row is already focusable", () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      expect(wrapper.find('[data-test="trace-row-link"]').attributes("tabindex")).toBe("-1");
    });

    it("keeps the in-app open on a plain click and blocks the full page load", async () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      wrapper.find('[data-test="trace-row-link"]').element.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(wrapper.emitted("row-click")![0]).toEqual([hit]);
      expect(wrapper.emitted("open-in-new-tab")).toBeFalsy();
    });

    it("leaves a ctrl/cmd click on the link to the browser", () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: true,
      });
      wrapper.find('[data-test="trace-row-link"]').element.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(wrapper.emitted("row-click")).toBeFalsy();
    });

    it("opens a new tab on ctrl/cmd click anywhere on the row", async () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("row-click", hit, { ctrlKey: true });
      await table.vm.$emit("row-click", hit, { metaKey: true });
      expect(wrapper.emitted("open-in-new-tab")).toEqual([[hit], [hit]]);
      expect(wrapper.emitted("row-click")).toBeFalsy();
    });

    it("renders no link and keeps ctrl click as a row click when the parent gives no href", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      expect(wrapper.find('a[data-test="trace-row-link"]').exists()).toBe(false);
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("row-click", hit, { ctrlKey: true });
      expect(wrapper.emitted("row-click")![0]).toEqual([hit]);
      expect(wrapper.emitted("open-in-new-tab")).toBeFalsy();
    });

    it("opens a new tab on a middle click on the row", async () => {
      wrapper = mount_({ hits: [hit], loading: false, rowHref: href });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("row-auxclick", hit, { button: 1 });
      expect(wrapper.emitted("open-in-new-tab")![0]).toEqual([hit]);
    });

    it("ignores a middle click on the row when the parent gives no href", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("row-auxclick", hit, { button: 1 });
      expect(wrapper.emitted("open-in-new-tab")).toBeFalsy();
    });

    describe("context menu", () => {
      const openMenu = async (props: Record<string, any>) => {
        wrapper = mount(TracesSearchResultList, {
          props: { hits: [hit], loading: false, ...props } as any,
          global: { plugins: [i18n, store] },
          attachTo: document.body,
        });
        const cell = document.createElement("td");
        cell.setAttribute("data-test", "o2-table-cell-operation_name");
        wrapper.find(".contents").element.appendChild(cell);
        cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        // The table records the right-clicked cell after the capture-phase reset, as in the app.
        const table = wrapper.findComponent({ name: "OTable" });
        await table.vm.$emit("cell-contextmenu", {
          columnId: "operation_name",
          row: hit,
          value: "x",
        });
        await nextTick();
        await nextTick();
        await flushPromises();
      };
      const item = () =>
        wrapper.element.querySelector('[data-test="trace-context-menu-open-new-tab"]');

      it("offers open in new tab with an href and emits the right-clicked row", async () => {
        await openMenu({ rowHref: href });
        expect(item()).not.toBeNull();
        item()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await flushPromises();
        expect(wrapper.emitted("open-in-new-tab")![0]).toEqual([hit]);
      });

      it("has no AI items, as on main", async () => {
        await openMenu({});
        expect(
          wrapper.element.querySelector('[data-test="trace-context-menu-field"]'),
        ).not.toBeNull();
        await vi.dynamicImportSettled();
        await flushPromises();
        expect(document.querySelector('[data-test^="ai-entry-trace-"]')).toBeNull();
      });

      it("omits open in new tab when the parent gives no href", async () => {
        await openMenu({});
        expect(
          wrapper.element.querySelector('[data-test="trace-context-menu-field"]'),
        ).not.toBeNull();
        expect(item()).toBeNull();
      });
    });
  });

  // ─── Events ───────────────────────────────────────────────────────────────
  describe("events", () => {
    it("re-emits row-click from TracesTable", async () => {
      const hits = [makeHit("t1")];
      wrapper = mount_({ hits, loading: false });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("row-click", hits[0]);
      expect(wrapper.emitted("row-click")).toBeTruthy();
      expect(wrapper.emitted("row-click")![0]).toEqual([hits[0]]);
    });
  });

  // ─── Row error status bar ─────────────────────────────────────────────────
  describe("row error status bar", () => {
    const ERROR_BAR = "var(--color-log-severity-error-indicator)";
    const statusColorFn = (w: any) =>
      w.findComponent({ name: "OTable" }).props("getRowStatusColor") as (
        row: any,
      ) => string | undefined;

    it("does not mark rows through a row class", () => {
      wrapper = mount_({ hits: [makeHit("t1", 2)], loading: false });
      expect(wrapper.findComponent({ name: "OTable" }).props("rowClass")).toBeUndefined();
    });

    it("gives rows with errors the Logs error status colour", () => {
      wrapper = mount_({ hits: [makeHit("t1", 2)], loading: false });
      expect(statusColorFn(wrapper)(makeHit("t1", 2))).toBe(ERROR_BAR);
    });

    it("gives rows without errors no status colour", () => {
      wrapper = mount_({ hits: [makeHit("t1", 0)], loading: false });
      expect(statusColorFn(wrapper)(makeHit("t1", 0))).toBeUndefined();
    });
  });

  describe("row error status bar — spans mode", () => {
    const ERROR_BAR = "var(--color-log-severity-error-indicator)";
    const statusColorFn = (w: any) =>
      w.findComponent({ name: "OTable" }).props("getRowStatusColor") as (
        row: any,
      ) => string | undefined;
    const makeSpanHit = (id: string, span_status = "OK") => ({
      trace_id: id,
      service_name: "frontend",
      operation_name: "GET /",
      duration: 120000,
      spans: 1,
      span_status,
      services: {},
      start_time: Date.now() * 1_000_000,
    });

    it("uses span_status='ERROR' for the error bar in spans mode", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false, searchMode: "spans" });
      expect(statusColorFn(wrapper)(makeSpanHit("s1", "ERROR"))).toBe(ERROR_BAR);
    });

    it("gives non-error spans no status colour in spans mode", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false, searchMode: "spans" });
      expect(statusColorFn(wrapper)(makeSpanHit("s1", "OK"))).toBeUndefined();
    });

    it("uses errors count (not span_status) for the error bar in traces mode", () => {
      wrapper = mount_({ hits: [makeHit("t1", 0)], loading: false, searchMode: "traces" });
      expect(statusColorFn(wrapper)({ ...makeHit("t1", 2), span_status: "OK" })).toBe(ERROR_BAR);
    });
  });

  // ─── onCloseColumn — sort reset ──────────────────────────────────────────
  describe("onCloseColumn — sort reset", () => {
    const makeSpanHit = (id: string) => ({
      trace_id: id,
      service_name: "frontend",
      operation_name: "GET /",
      duration: 120000,
      spans: 1,
      span_status: "OK",
      services: {},
      start_time: Date.now() * 1_000_000,
    });

    beforeEach(() => {
      // Set up columns so onCloseColumn has something to remove
      sharedSearchObj.data.resultGrid.columns = [
        { id: "service_name" },
        { id: "duration" },
        { id: "span_status" },
      ];
      sharedSearchObj.data.stream.selectedFields = ["service_name", "duration", "span_status"];
    });

    afterEach(() => {
      sharedSearchObj.data.resultGrid.columns = [];
      sharedSearchObj.data.stream.selectedFields = [];
    });

    it("should emit sort-change with defaults when the closed column is the active sort column", async () => {
      wrapper = mount_({
        hits: [makeSpanHit("s1")],
        loading: false,
        sortBy: "span_status",
        sortOrder: "asc",
        searchMode: "spans" as any,
      });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("close-column", { id: "span_status" });

      expect(wrapper.emitted("sort-change")).toBeTruthy();
      expect(wrapper.emitted("sort-change")![0]).toEqual(["start_time", "desc"]);
    });

    it("should NOT emit sort-change when the closed column is NOT the active sort column", async () => {
      wrapper = mount_({
        hits: [makeSpanHit("s1")],
        loading: false,
        sortBy: "duration",
        sortOrder: "desc",
        searchMode: "spans" as any,
      });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("close-column", { id: "span_status" });

      expect(wrapper.emitted("sort-change")).toBeFalsy();
    });

    it("should remove the column from selectedFields and resultGrid.columns when closed", async () => {
      wrapper = mount_({
        hits: [makeSpanHit("s1")],
        loading: false,
        sortBy: "duration",
        sortOrder: "desc",
        searchMode: "spans" as any,
      });
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("close-column", { id: "span_status" });

      expect(sharedSearchObj.data.stream.selectedFields).not.toContain("span_status");
      expect(sharedSearchObj.data.resultGrid.columns.some((c: any) => c.id === "span_status")).toBe(
        false,
      );
    });
  });

  describe("onCloseColumn — fill column", () => {
    afterEach(() => {
      sharedSearchObj.data.resultGrid.columns = [];
      sharedSearchObj.data.stream.selectedFields = [];
    });

    it("hands the remaining width to the new last column when the last one is closed", async () => {
      sharedSearchObj.data.resultGrid.columns = [
        { id: "service_name", size: 160, meta: {} },
        { id: "duration", size: 120, meta: {} },
        { id: "method", size: 160, minSize: 160, meta: { autoWidth: true, fillRemaining: true } },
      ];
      sharedSearchObj.data.stream.selectedFields = ["service_name", "duration", "method"];
      wrapper = mount_({ hits: [makeHit("t1")], loading: false, searchMode: "spans" as any });
      await wrapper.findComponent({ name: "OTable" }).vm.$emit("close-column", { id: "method" });

      const last = sharedSearchObj.data.resultGrid.columns.at(-1);
      expect(last.id).toBe("duration");
      expect(last.meta.fillRemaining).toBe(true);
      expect(last.minSize).toBe(120);
    });
  });

  describe("header sorting", () => {
    afterEach(() => {
      (sharedSearchObj.meta as any).sqlMode = false;
    });

    it("sorts on the server in the span list, and not for typed SQL, whose ORDER BY decides", () => {
      wrapper = mount_({ hits: [makeHit("t1")], loading: false, searchMode: "spans" as any });
      expect(wrapper.findComponent({ name: "OTable" }).props("sorting")).toBe("server");
      wrapper.unmount();

      (sharedSearchObj.meta as any).sqlMode = true;
      wrapper = mount_({ hits: [makeHit("t1")], loading: false, searchMode: "spans" as any });
      expect(wrapper.findComponent({ name: "OTable" }).props("sorting")).toBe("none");
    });
  });

  describe("table columns", () => {
    afterEach(() => {
      sharedSearchObj.data.resultGrid.columns = [];
    });

    it("passes the stored columns through", () => {
      sharedSearchObj.data.resultGrid.columns = [
        { id: "service_name", size: 160, meta: {} },
        { id: "method", size: 160, minSize: 160, meta: { autoWidth: true, fillRemaining: true } },
      ];
      wrapper = mount_({ hits: [makeHit("t1")], loading: false, searchMode: "spans" as any });

      expect(wrapper.findComponent({ name: "OTable" }).props("columns")).toBe(
        sharedSearchObj.data.resultGrid.columns,
      );
    });
  });

  describe("onColumnReorder — fill column", () => {
    afterEach(() => {
      sharedSearchObj.data.resultGrid.columns = [];
      sharedSearchObj.data.stream.selectedFields = [];
    });

    const fillIds = () =>
      sharedSearchObj.data.resultGrid.columns
        .filter((c: any) => c.meta?.fillRemaining)
        .map((c: any) => c.id);

    const reorder = async (order: string[], searchMode = "spans") => {
      sharedSearchObj.data.resultGrid.columns = [
        { id: "service_name", size: 160, meta: {} },
        { id: "span_status", size: 120, meta: {} },
        { id: "_span_error", size: 240, meta: {} },
        { id: "duration", size: 120, meta: {} },
        { id: "method", size: 160, minSize: 160, meta: { autoWidth: true, fillRemaining: true } },
      ];
      sharedSearchObj.data.stream.selectedFields = [
        "service_name",
        "span_status",
        "duration",
        "method",
      ];
      wrapper = mount_({ hits: [makeHit("t1")], loading: false, searchMode: searchMode as any });
      await wrapper.findComponent({ name: "OTable" }).vm.$emit("column-order-change", order);
    };

    it("moves the fill to the column dragged last and off the old filler", async () => {
      await reorder(["service_name", "method", "span_status", "_span_error", "duration"]);

      expect(fillIds()).toEqual(["duration"]);
      const method = sharedSearchObj.data.resultGrid.columns.find((c: any) => c.id === "method");
      expect(method.minSize).toBeUndefined();
      expect(method.meta.autoWidth).toBeUndefined();
    });

    it("fills a Spans-view error column that is dragged last", async () => {
      await reorder(["service_name", "span_status", "duration", "method", "_span_error"]);

      expect(fillIds()).toEqual(["_span_error"]);
      expect(sharedSearchObj.data.resultGrid.columns.at(-1).id).toBe("_span_error");
    });
  });

  // ─── Cell slot split: span_status vs status ──────────────────────────────
  describe("cell slot split — span_status and status", () => {
    const makeSpanHit = (id: string) => ({
      trace_id: id,
      service_name: "frontend",
      operation_name: "GET /",
      duration: 120000,
      spans: 1,
      span_status: "OK",
      status: "STATUS_CODE_OK",
      services: {},
      start_time: Date.now() * 1_000_000,
    });

    it("renders SpanStatusPill inside #cell-span_status slot", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false } as any);
      const cell = wrapper.find('[data-test="stub-cell-span_status"]');
      expect(cell.exists()).toBe(true);
      expect(cell.findComponent({ name: "SpanStatusPill" }).exists()).toBe(true);
    });

    it("passes item.span_status to SpanStatusPill in #cell-span_status slot", () => {
      const hit = makeSpanHit("s1");
      wrapper = mount_({ hits: [hit], loading: false } as any);
      const pill = wrapper
        .find('[data-test="stub-cell-span_status"]')
        .findComponent({ name: "SpanStatusPill" });
      expect(pill.props("status")).toBe("OK");
    });

    it("renders TraceStatusCell inside #cell-status slot", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false } as any);
      const cell = wrapper.find('[data-test="stub-cell-status"]');
      expect(cell.exists()).toBe(true);
      expect(cell.findComponent({ name: "TraceStatusCell" }).exists()).toBe(true);
    });

    it("does NOT render SpanStatusPill inside #cell-status slot", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false } as any);
      const statusCell = wrapper.find('[data-test="stub-cell-status"]');
      expect(statusCell.findComponent({ name: "SpanStatusPill" }).exists()).toBe(false);
    });

    it("does NOT render TraceStatusCell inside #cell-span_status slot", () => {
      wrapper = mount_({ hits: [makeSpanHit("s1")], loading: false } as any);
      const spanStatusCell = wrapper.find('[data-test="stub-cell-span_status"]');
      expect(spanStatusCell.findComponent({ name: "TraceStatusCell" }).exists()).toBe(false);
    });
  });

  // ─── copyToClipboard — span_kind translation ──────────────────────────────
  // The component's @copy handler is an inline expression:
  //   @copy="copyToClipboard(column.id, t, row[column.id])"
  // It uses column.id and row[column.id] from the slot scope — it does NOT
  // forward the args emitted by CellActions.  Each test therefore:
  //   1. Sets cellActionsColumnRef.id to the target field before mounting
  //   2. Passes a hit that contains that field with the desired value
  //   3. Emits "copy" with no args — the handler picks up field+value from scope
  describe("copyToClipboard — span_kind translation", () => {
    it("should copy the display label when field is span_kind and value maps to a known entry", async () => {
      // value "2" maps to "Server" in SPAN_KIND_MAP
      cellActionsColumnRef.id = "span_kind";
      wrapper = mount_({
        hits: [{ ...makeHit("t1"), span_kind: "2" }],
        loading: false,
      });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("copy");
      expect(mockQCopyToClipboard).toHaveBeenCalledWith("Server", expect.any(Function));
    });

    it("should copy the raw value when field is span_kind and value is not in the map", async () => {
      // value "99" has no mapping — raw string is copied unchanged
      cellActionsColumnRef.id = "span_kind";
      wrapper = mount_({
        hits: [{ ...makeHit("t1"), span_kind: "99" }],
        loading: false,
      });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("copy");
      expect(mockQCopyToClipboard).toHaveBeenCalledWith("99", expect.any(Function));
    });

    it("should copy the raw value without translation when field is not span_kind", async () => {
      // non-span_kind field — no translation applied
      cellActionsColumnRef.id = "some_other_field";
      wrapper = mount_({
        hits: [{ ...makeHit("t1"), some_other_field: "2" }],
        loading: false,
      });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("copy");
      expect(mockQCopyToClipboard).toHaveBeenCalledWith("2", expect.any(Function));
    });
  });

  // ─── addSearchTerm — span_kind translation in filter string ──────────────
  // The component handler is invoked by CellActions via its @add-search-term event.
  // We emit the event on the CellActions stub and assert the resulting
  // searchObj.data.stream.addToFilter string.
  // A host such as the dashboard Trace Explorer owns the columns and the filter.
  describe("host-owned columns", () => {
    const hostColumns = () => [
      { id: "service_name", size: 160, meta: {} },
      { id: "duration", size: 120, meta: {} },
      { id: "spans", size: 100, meta: {} },
    ];
    const pageColumns = [{ id: "page_only", size: 100, meta: {} }];

    beforeEach(() => {
      sharedSearchObj.data.resultGrid.columns = [...pageColumns];
      (sharedSearchObj.data.stream as any).selectedFields = ["page_only"];
    });

    const mountHosted = () =>
      mount_({
        hits: [makeHit("t1")],
        loading: false,
        columns: hostColumns(),
        streamFields: [{ name: "service_name", isSchemaField: true }],
        streamName: "otel",
      });

    it("renders the host's columns, not the Traces page's", () => {
      wrapper = mountHosted();
      const ids = wrapper
        .findComponent({ name: "OTable" })
        .props("columns")
        .map((c: any) => c.id);
      expect(ids).toEqual(["service_name", "duration", "spans"]);
    });

    it("reorders and closes columns locally, leaving the Traces page state alone", async () => {
      wrapper = mountHosted();
      const table = wrapper.findComponent({ name: "OTable" });
      await table.vm.$emit("column-order-change", ["spans", "service_name", "duration"]);
      await table.vm.$emit("close-column", { id: "duration" });

      expect(table.props("columns").map((c: any) => c.id)).toEqual(["spans", "service_name"]);
      expect(sharedSearchObj.data.resultGrid.columns).toEqual(pageColumns);
      expect((sharedSearchObj.data.stream as any).selectedFields).toEqual(["page_only"]);
    });

    it("sends include and exclude to the host instead of the Traces page query", async () => {
      wrapper = mountHosted();
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.props("selectedStreamFields")).toEqual([
        { name: "service_name", isSchemaField: true },
      ]);
      await cellActions.vm.$emit("add-search-term", "service_name", "cart", "exclude");

      expect(wrapper.emitted("add-filter")).toEqual([["service_name != 'cart'"]]);
      expect(sharedSearchObj.data.stream.addToFilter).toBe("");
    });

    it("labels span_kind for its own filter even while the Traces page is in SQL mode", async () => {
      (sharedSearchObj.meta as any).sqlMode = true;
      try {
        wrapper = mountHosted();
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "span_kind", "2", "include");
        expect(wrapper.emitted("add-filter")).toEqual([["span_kind = 'Server'"]]);
      } finally {
        (sharedSearchObj.meta as any).sqlMode = false;
      }
    });

    it("keeps its row selection out of the Traces page's navigation", () => {
      sharedSearchObj.meta.resultGrid.navigation.lastOpenedId = "t1";
      sharedSearchObj.meta.resultGrid.navigation.selectionActive = false;
      wrapper = mountHosted();
      expect(sharedSearchObj.meta.resultGrid.navigation.selectionActive).toBe(false);
      sharedSearchObj.meta.resultGrid.navigation.lastOpenedId = null;
    });
  });

  describe("addSearchTerm — span_kind translation", () => {
    const hit = makeHit("t1");

    it("should include display label in filter when field is span_kind and value maps to a known entry", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      // value "2" maps to "Server"
      await cellActions.vm.$emit("add-search-term", "span_kind", "2", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toContain("span_kind='Server'");
    });

    it("should include raw value in filter when field is span_kind and value is not in the map", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      // value "99" has no mapping — raw string used in filter
      await cellActions.vm.$emit("add-search-term", "span_kind", "99", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toContain("span_kind='99'");
    });

    it("should include raw value without translation when field is not span_kind", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      // non-span_kind field — no translation
      await cellActions.vm.$emit("add-search-term", "service_name", "my-svc", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toContain("service_name='my-svc'");
    });

    it("in SQL mode with a join, adds the cell's own condition and never takes over a typed one", async () => {
      (sharedSearchObj.meta as any).sqlMode = true;
      const base = `SELECT * FROM "a" JOIN "b" ON "a".k="b".k WHERE "b".level = 'info'`;
      try {
        sharedSearchObj.data.editorValue = base;
        sharedSearchObj.data.stream.sqlFieldConditions = {};
        wrapper = mount_({ hits: [hit], loading: false });
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "level", "error", "include");
        // No condition of its own yet, so the search bar inserts one beside the typed "b".level.
        expect(sharedSearchObj.data.stream.sqlFieldFilter).toEqual({
          field: "level",
          values: ["error"],
          exclude: false,
        });
        sharedSearchObj.data.editorValue = `${base} AND level = 'error'`;
        sharedSearchObj.data.stream.sqlFieldConditions = {
          level: { text: "level = 'error'", values: ["error"], exclude: false },
        };
        await cellActions.vm.$emit("add-search-term", "level", "warn", "include");
        // A join's WHERE holds no condition the page owns, so the cell is added on its own; "b".level stays.
        expect(sharedSearchObj.data.stream.sqlFieldFilter).toEqual({
          field: "level",
          values: ["warn"],
          exclude: false,
        });
      } finally {
        (sharedSearchObj.meta as any).sqlMode = false;
        sharedSearchObj.data.editorValue = "";
        sharedSearchObj.data.stream.sqlFieldConditions = {};
      }
    });

    it("hands SQL mode the span_kind label the field list uses; the search bar writes the stored value", async () => {
      (sharedSearchObj.meta as any).sqlMode = true;
      try {
        wrapper = mount_({ hits: [hit], loading: false });
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "span_kind", "2", "include");
        expect(sharedSearchObj.data.stream.sqlFieldFilter).toEqual({
          field: "span_kind",
          values: ["Server"],
          exclude: false,
        });
        expect(sharedSearchObj.data.stream.addToFilter).toBe("");
      } finally {
        (sharedSearchObj.meta as any).sqlMode = false;
      }
    });

    it.each([
      ["include", "my-svc"],
      ["exclude", "my-svc"],
      ["exclude", ""],
    ])(
      "writes %s of %j in append mode while the field has no picked values",
      async (action, value) => {
        wrapper = mount_({ hits: [hit], loading: false });
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "service_name", value, action);
        expect(sharedSearchObj.data.stream.addToFilterMode).toBe("append");
      },
    );

    it("writes in replace mode once the field has picked values", async () => {
      sharedSearchObj.data.editorValue = "service_name='a'";
      sharedSearchObj.data.stream.addToFilterMode = "append";
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      await cellActions.vm.$emit("add-search-term", "service_name", "b", "include");
      expect(sharedSearchObj.data.stream.addToFilterMode).toBe("replace");
    });

    it("should use != operator for exclude action", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("add-search-term", "span_kind", "2", "exclude");
      expect(sharedSearchObj.data.stream.addToFilter).toContain("span_kind!='Server'");
    });

    it("should use fieldValue directly for start_time without needing a row shadow field", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("add-search-term", "start_time", "1700000000123456789", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("start_time='1700000000123456789'");
    });

    it("should use fieldValue directly for end_time without needing a row shadow field", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("add-search-term", "end_time", "1700000000987654321", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("end_time='1700000000987654321'");
    });

    it("should set is null filter when fieldValue is null for start_time", async () => {
      sharedSearchObj.data.stream.selectedStreamFields = [
        { name: "start_time", dataType: "Int64" },
      ];
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("add-search-term", "start_time", "null", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("start_time is null");
    });

    it("should set is null filter when fieldValue is null for a generic field", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit("add-search-term", "service_name", "null", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("service_name is null");
    });

    it("filters an empty cell by '' alone and a null cell by null alone", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      await cellActions.vm.$emit("add-search-term", "customer", "", "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("customer=''");
      await cellActions.vm.$emit("add-search-term", "customer", "", "exclude");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("customer!=''");
      await cellActions.vm.$emit("add-search-term", "customer", null, "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("customer is null");
    });

    it("checks a blank numeric cell for null alone", async () => {
      sharedSearchObj.data.stream.selectedStreamFields = [{ name: "http_code", dataType: "Int64" }];
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      await cellActions.vm.$emit("add-search-term", "http_code", null, "include");
      expect(sharedSearchObj.data.stream.addToFilter).toBe("http_code is null");
    });

    it("quotes a field name that is an SQL word or not a plain name", async () => {
      const keywords = appStore.state.zoConfig.sql_reserved_keywords;
      appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: ["ORDER"] };
      try {
        wrapper = mount_({ hits: [hit], loading: false });
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "order", "o2", "include");
        expect(sharedSearchObj.data.stream.addToFilter).toBe(`"order"='o2'`);
        await cellActions.vm.$emit("add-search-term", "9abc", "null", "exclude");
        expect(sharedSearchObj.data.stream.addToFilter).toBe(`"9abc" is not null`);
      } finally {
        appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: keywords };
      }
    });

    it("should double an embedded single quote instead of backslash-escaping it", async () => {
      wrapper = mount_({ hits: [hit], loading: false });
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      expect(cellActions.exists()).toBe(true);
      await cellActions.vm.$emit(
        "add-search-term",
        "service_name",
        "notificationHandling's",
        "include",
      );
      expect(sharedSearchObj.data.stream.addToFilter).toBe(
        "service_name='notificationHandling''s'",
      );
    });
  });

  // Each pick is applied the way the search bar applies it, so the test reads the resulting filter.
  describe("addSearchTerm — merges into the field's condition", () => {
    const hit = makeHit("t1");

    const pick = async (field: string, value: any, action: "include" | "exclude") => {
      const cellActions = wrapper.findComponent({ name: "CellActions" });
      await cellActions.vm.$emit("add-search-term", field, value, action);
      const { addToFilter, addToFilterMode } = sharedSearchObj.data.stream;
      sharedSearchObj.data.editorValue = applyFilterTerm(
        addToFilter,
        sharedSearchObj.data.editorValue,
        addToFilterMode as "replace" | "append",
      );
      sharedSearchObj.data.stream.addToFilter = "";
    };

    beforeEach(() => {
      wrapper = mount_({ hits: [hit], loading: false });
    });

    it("ORs a second Include on the same field into one condition", async () => {
      sharedSearchObj.data.editorValue = "duration > 10";
      await pick("f", "a", "include");
      await pick("f", "b", "include");
      expect(sharedSearchObj.data.editorValue).toBe("duration > 10 and (f='a' or f='b')");
    });

    it("ANDs an Exclude of another value onto the Include", async () => {
      await pick("f", "a", "include");
      await pick("f", "c", "exclude");
      expect(sharedSearchObj.data.editorValue).toBe("(f='a' and f!='c')");
    });

    it("moves an excluded value to the included ones", async () => {
      await pick("f", "a", "exclude");
      await pick("f", "c", "exclude");
      await pick("f", "a", "include");
      expect(sharedSearchObj.data.editorValue).toBe("(f='a' and f!='c')");
    });

    it("writes the same condition the field list writes for the same picks", async () => {
      await pick("f", "a", "include");
      await pick("f", null, "include");
      await pick("f", "c", "exclude");
      expect(sharedSearchObj.data.editorValue).toBe(
        applyFilterTerm(buildTracesValueFilter("f", ["a", NULL_CELL_KEY], ["c"]), ""),
      );
    });

    it("keeps an empty cell's '' and a null cell's null apart when they merge", async () => {
      await pick("f", "", "include");
      await pick("f", "a", "include");
      expect(sharedSearchObj.data.editorValue).toBe("(f='' or f='a')");
      await pick("f", "", "exclude");
      expect(sharedSearchObj.data.editorValue).toBe("(f='a' and f!='')");
      sharedSearchObj.data.editorValue = "f is null";
      await pick("f", "a", "include");
      expect(sharedSearchObj.data.editorValue).toBe("(f is null or f='a')");
    });

    it("merges an empty cell into an = '' condition it already holds", async () => {
      sharedSearchObj.data.editorValue = "app_user_id = ''";
      await pick("app_user_id", "", "include");
      expect(sharedSearchObj.data.editorValue).toBe("app_user_id=''");
    });

    it("merges a null cell into the field list's blank row once", async () => {
      sharedSearchObj.data.editorValue = "(f is null or f = '')";
      await pick("f", "a", "include");
      expect(sharedSearchObj.data.editorValue).toBe("((f is null or f = '') or f='a')");
    });

    it("ANDs the cell onto a condition under NOT or beside another field", async () => {
      sharedSearchObj.data.editorValue = "f = 'a' and not f = 'b'";
      await pick("f", "c", "include");
      expect(sharedSearchObj.data.editorValue).toBe("f = 'a' and not f = 'b' and f='c'");
      sharedSearchObj.data.editorValue = "f = 'a' or g = 'x'";
      await pick("f", "a", "exclude");
      expect(sharedSearchObj.data.editorValue).toBe("(f = 'a' or g = 'x') and f!='a'");
    });

    it("keeps a typed range on the field and ANDs the cell's value onto it", async () => {
      sharedSearchObj.data.editorValue = "duration > 10";
      await pick("duration", 500, "include");
      expect(sharedSearchObj.data.editorValue).toBe("duration > 10 and duration='500'");
    });

    it("appends rather than replacing while the SQL parser is not loaded", async () => {
      const { tracesParser } = (await import("@/composables/useTraces")).default() as any;
      const loaded = tracesParser.value;
      tracesParser.value = null;
      try {
        sharedSearchObj.data.editorValue = "f='a'";
        await pick("f", "b", "include");
        expect(sharedSearchObj.data.editorValue).toBe("f='a' and f='b'");
      } finally {
        tracesParser.value = loaded;
      }
    });

    it("merges span_kind labels with the field list's span_kind picks", async () => {
      sharedSearchObj.data.editorValue = "span_kind='Client'";
      await pick("span_kind", "2", "include");
      expect(sharedSearchObj.data.editorValue).toBe("(span_kind='Client' or span_kind='Server')");
    });

    describe("in SQL mode", () => {
      beforeEach(() => {
        (sharedSearchObj.meta as any).sqlMode = true;
        sharedSearchObj.data.editorValue = `SELECT * FROM "default" WHERE service_name = 'a'`;
        sharedSearchObj.data.stream.sqlFieldConditions = {
          service_name: { text: "service_name = 'a'", values: ["a"], exclude: false },
        };
      });
      afterEach(() => {
        (sharedSearchObj.meta as any).sqlMode = false;
      });

      it("adds an Include to the values the panel wrote for the field", async () => {
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "service_name", "b", "include");
        expect(sharedSearchObj.data.stream.sqlFieldFilter).toEqual({
          field: "service_name",
          values: ["a", "b"],
          exclude: false,
        });
        expect(sharedSearchObj.data.stream.addToFilter).toBe("");
      });

      it("keeps only the included values when the field also has excluded ones, as the field list does", async () => {
        const cellActions = wrapper.findComponent({ name: "CellActions" });
        await cellActions.vm.$emit("add-search-term", "service_name", "c", "exclude");
        expect(sharedSearchObj.data.stream.sqlFieldFilter).toEqual({
          field: "service_name",
          values: ["a"],
          exclude: false,
        });
      });
    });
  });
});
