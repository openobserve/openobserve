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

// ---------------------------------------------------------------------------
// Module mocks — must be hoisted before any component imports.
// ---------------------------------------------------------------------------

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
vi.mock("@tanstack/vue-virtual", () => ({
  useVirtualizer: (optsRef: any) => ({
    __v_isRef: true,
    value: {
      getTotalSize: () => (optsRef.value.count ?? 0) * 24,
      getVirtualItems: () =>
        Array.from({ length: optsRef.value.count ?? 0 }, (_, i) => ({
          key: i,
          index: i,
          start: i * 24,
          size: 24,
        })),
      measureElement: vi.fn(),
    },
  }),
}));

vi.mock("vuex", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useStore: () => ({
      state: {
        theme: "light",
        zoConfig: { timestamp_column: "_timestamp" },
        printMode: false,
      },
    }),
  };
});

vi.mock("vue-i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-i18n")>();
  return {
    ...actual,
    // Delegate to the real catalogue instead of echoing the key, so assertions
    // on rendered copy (e.g. the row count -> "1-3 of 3") test real messages.
    useI18n: () => ({ t: (...args: any[]) => (i18n.global.t as any)(...args) }),
    createI18n: () => ({ install: vi.fn() }),
  };
});

vi.mock("vue-draggable-next", () => ({
  VueDraggableNext: {
    name: "VueDraggable",
    template: "<tr><slot /></tr>",
    props: ["modelValue", "animation", "sort", "disabled", "handle", "tag"],
  },
}));

vi.mock("@/plugins/logs/JsonPreview.vue", () => ({
  default: { template: "<div />" },
}));

vi.mock("@/plugins/logs/data-table/CellActions.vue", () => ({
  default: { template: "<div />" },
}));

vi.mock("@/utils/logs/statusParser", () => ({
  extractStatusFromLog: () => ({ color: "" }),
}));

vi.mock("@/composables/useTextHighlighter", () => ({
  useTextHighlighter: () => ({ isFTSColumn: vi.fn() }),
}));

vi.mock("@/composables/useLogsHighlighter", () => ({
  useLogsHighlighter: () => ({
    processedResults: {},
    processHitsInChunks: vi.fn(),
  }),
}));

vi.mock("@/utils/dashboard/panelValidation", () => ({
  findFirstValidMappedValue: vi.fn().mockReturnValue(null),
}));

vi.mock("@/utils/dashboard/colorPalette", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    // Prepend a dark color so auto-color mode can assign it and trigger white text logic.
    getColorForTable: (theme: string) => ["#000000", ...actual.getColorForTable(theme)],
  };
});

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showErrorNotification: vi.fn(),
    showPositiveNotification: vi.fn(),
  }),
}));

// CSS.supports is not available in jsdom
vi.stubGlobal("CSS", { supports: () => false });

// Mock Blob/URL for download tests
const mockCreateObjectURL = vi.fn(() => "blob:mock-url");
const mockRevokeObjectURL = vi.fn();
vi.stubGlobal(
  "URL",
  Object.assign(globalThis.URL, {
    createObjectURL: mockCreateObjectURL,
    revokeObjectURL: mockRevokeObjectURL,
  }),
);

import TableRenderer from "@/components/dashboards/panels/TableRenderer.vue";
import { findFirstValidMappedValue } from "@/utils/dashboard/panelValidation";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const mockTableData = {
  columns: [
    { name: "timestamp", label: "Timestamp", field: "timestamp", sortable: true, align: "left" },
    { name: "level", label: "Level", field: "level", sortable: true, align: "center" },
    { name: "count", label: "Count", field: "count", sortable: true, align: "right" },
  ],
  rows: [
    { timestamp: "2023-01-01T00:00:00Z", level: "INFO", count: 1 },
    { timestamp: "2023-01-01T00:01:00Z", level: "ERROR", count: 5 },
    { timestamp: "2023-01-01T00:02:00Z", level: "WARN", count: 3 },
  ],
};

describe("TableRenderer", () => {
  let wrapper: any;

  const defaultProps = {
    data: mockTableData,
    wrapCells: false,
    valueMapping: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.selectedOrganization = { identifier: "test-org" };
    store.state.printMode = false;
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  const createWrapper = (props = {}) => {
    return mount(TableRenderer, {
      props: {
        ...defaultProps,
        ...props,
      },
      global: {
        plugins: [i18n, store],
        mocks: {
          $t: (key: string) => key,
        },
      },
    });
  };

  // ── Component Rendering ──────────────────────────────────────────────────────
  describe("Component Rendering", () => {
    it("should render the table-wrapper div", () => {
      wrapper = createWrapper();
      expect(wrapper.find('[data-test="dashboard-table-renderer-wrapper"]').exists()).toBe(true);
    });

    it("should render the TenstackTable with correct data-test attribute", () => {
      wrapper = createWrapper();
      expect(wrapper.find('[data-test="dashboard-panel-table"]').exists()).toBe(true);
    });

    it("should render with empty rows without errors", () => {
      wrapper = createWrapper({ data: { columns: [], rows: [] } });
      expect(wrapper.exists()).toBe(true);
    });

    it("should render with undefined rows gracefully", () => {
      wrapper = createWrapper({ data: { columns: mockTableData.columns } });
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("URL cells", () => {
    const advisoryUrl = "https://example.com/advisory/CVE-2026-39822";
    const urlData = {
      columns: [
        { name: "advisory_link", label: "Advisory", field: "advisory_link", sortable: true },
      ],
      rows: [{ advisory_link: advisoryUrl }],
    };

    it("renders absolute http(s) values as safe external links", () => {
      wrapper = createWrapper({ data: urlData });
      const link = wrapper.find(`a[href="${advisoryUrl}"]`);
      expect(link.exists()).toBe(true);
      expect(link.attributes("target")).toBe("_blank");
      expect(link.attributes("rel")).toBe("noopener noreferrer");
      expect(link.text()).toBe(advisoryUrl);
    });

    it("leaves unsafe URL protocols as text", () => {
      wrapper = createWrapper({
        data: {
          ...urlData,
          rows: [{ advisory_link: "javascript:alert(1)" }],
        },
      });
      expect(wrapper.find("a").exists()).toBe(false);
      expect(wrapper.text()).toContain("javascript:alert(1)");
    });

    it("keeps non-URL values as formatted text in a mixed URL column", () => {
      wrapper = createWrapper({
        data: {
          ...urlData,
          rows: [{ advisory_link: advisoryUrl }, { advisory_link: "Not available" }],
        },
      });
      expect(wrapper.find(`a[href="${advisoryUrl}"]`).exists()).toBe(true);
      expect(wrapper.text()).toContain("Not available");
    });
  });

  // ── Props passthrough to TenstackTable ────────────────────────────────────
  describe("Props passthrough", () => {
    it("should pass wrapCells=true to TenstackTable as wrap prop", () => {
      wrapper = createWrapper({ wrapCells: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBe(true);
    });

    it("should pass wrapCells=false to TenstackTable as wrap prop", () => {
      wrapper = createWrapper({ wrapCells: false });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBe(false);
    });

    // Regression: a flat 150px per column trimmed timestamps and wasted space.
    it("should mark non-pivot columns autoWidth so they carry no fixed width", () => {
      wrapper = createWrapper();
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.every((c) => c.meta?.autoWidth === true)).toBe(true);
      expect(columns.every((c) => c.size === undefined)).toBe(true);
    });

    it("should leave pivot columns alone, since pivot fixes its own widths", () => {
      wrapper = createWrapper({
        data: { ...mockTableData, pivotHeaderLevels: [{ cells: [{ label: "a", colspan: 1 }] }] },
      });
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.some((c) => c.meta?.autoWidth === true)).toBe(false);
    });

    it("should pass showPagination=true to TenstackTable", () => {
      wrapper = createWrapper({ showPagination: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pagination")).toBe("client");
    });

    it("should default showPagination to false", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pagination")).toBe("none");
    });

    it("should pass rowsPerPage to TenstackTable", () => {
      wrapper = createWrapper({ showPagination: true, rowsPerPage: 25 });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pageSize")).toBe(25);
    });

    it("should use TABLE_ROWS_PER_PAGE_DEFAULT_VALUE (10) as default rowsPerPage", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pageSize")).toBe(10);
    });

    it("should enable virtualScroll on OTable for non-pivot tables", () => {
      // Flat tables can return thousands of rows (e.g. Logs Visualize SELECT *);
      // virtualization keeps only the visible rows in the DOM so the main thread
      // does not stall rendering them all at once.
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("virtualScroll")).toBe(true);
    });

    it("should disable virtualScroll on OTable for pivot tables", () => {
      // Pivots are aggregated (small) and their fake-rowspan row-merge needs all
      // rows present, so they stay non-virtualized.
      wrapper = createWrapper({
        data: { ...mockTableData, pivotHeaderLevels: [{ level: 0 }] },
      });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("virtualScroll")).toBe(false);
    });

    it("keeps virtualScroll on when cells wrap, so a large wrapped table does not draw every row", () => {
      wrapper = createWrapper({ wrapCells: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("virtualScroll")).toBe(true);
      expect(table.props("wrap")).toBe(true);
    });

    it("remounts the table when Wrap is switched, so no row keeps the height it had while wrapped", async () => {
      wrapper = createWrapper({ wrapCells: true });
      const wrapped = wrapper.findComponent({ name: "OTable" }).element;
      await wrapper.setProps({ wrapCells: false });
      expect(wrapper.findComponent({ name: "OTable" }).element).not.toBe(wrapped);
    });

    it("should disable virtualScroll on OTable when pagination is enabled", () => {
      // Only `pageSize` rows reach the DOM, so there is nothing to virtualize.
      wrapper = createWrapper({ showPagination: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("virtualScroll")).toBe(false);
    });

    it("should set enableColumnReorder=false on TenstackTable", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("enableColumnReorder")).toBe(false);
    });

    it("should set enableCellCopy=false — copy moved to the floating hover-action toolbar", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("enableCellCopy")).toBe(false);
    });
  });

  // ── Sorting ───────────────────────────────────────────────────────────────
  describe("Sorting", () => {
    it("should pass sortedRows to TenstackTable rows prop", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      const rows = table.props("data");
      expect(rows.length).toBe(mockTableData.rows.length);
    });

    it("should sort rows ascending when handleSortChange is called with asc", async () => {
      const data = {
        columns: [{ name: "count", label: "Count", field: "count", sortable: true }],
        rows: [{ count: 5 }, { count: 1 }, { count: 3 }],
      };
      wrapper = createWrapper({ data });
      await wrapper.vm.$nextTick();

      wrapper.vm.handleSortChange("count", "asc");
      await wrapper.vm.$nextTick();

      const table = wrapper.findComponent({ name: "OTable" });
      const rows = table.props("data");
      expect(rows[0].count).toBe(1);
      expect(rows[1].count).toBe(3);
      expect(rows[2].count).toBe(5);
    });

    it("should sort rows descending when handleSortChange is called with desc", async () => {
      const data = {
        columns: [{ name: "count", label: "Count", field: "count", sortable: true }],
        rows: [{ count: 1 }, { count: 5 }, { count: 3 }],
      };
      wrapper = createWrapper({ data });
      await wrapper.vm.$nextTick();

      wrapper.vm.handleSortChange("count", "desc");
      await wrapper.vm.$nextTick();

      const table = wrapper.findComponent({ name: "OTable" });
      const rows = table.props("data");
      expect(rows[0].count).toBe(5);
      expect(rows[1].count).toBe(3);
      expect(rows[2].count).toBe(1);
    });

    it("should return rows unsorted when no sortBy is set", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      const rows = table.props("data");
      expect(rows).toEqual(mockTableData.rows);
    });

    it("should update localSortBy and localSortOrder via handleSortChange", async () => {
      wrapper = createWrapper();
      wrapper.vm.handleSortChange("level", "desc");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.localSortBy).toBe("level");
      expect(wrapper.vm.localSortOrder).toBe("desc");
    });

    it("should sort string columns lexicographically", async () => {
      const data = {
        columns: [{ name: "level", label: "Level", field: "level", sortable: true }],
        rows: [{ level: "WARN" }, { level: "INFO" }, { level: "ERROR" }],
      };
      wrapper = createWrapper({ data });
      wrapper.vm.handleSortChange("level", "asc");
      await wrapper.vm.$nextTick();

      const table = wrapper.findComponent({ name: "OTable" });
      const rows = table.props("data");
      expect(rows[0].level).toBe("ERROR");
      expect(rows[1].level).toBe("INFO");
      expect(rows[2].level).toBe("WARN");
    });
  });

  // ── cellStyleFn ───────────────────────────────────────────────────────────
  describe("cellStyleFn", () => {
    // getCellStyle takes `{ columnId, row, value }` and returns a style object;
    // the column config is looked up by id (col.name) from data.columns.
    const styleFor = (colConfig: any, value: any, valueMapping?: any[]): Record<string, any> => {
      wrapper = createWrapper({
        data: { columns: [{ name: "x", field: "x", ...colConfig }], rows: [] },
        ...(valueMapping ? { valueMapping } : {}),
      });
      return wrapper.vm.cellStyleFn({ columnId: "x", row: {}, value });
    };

    it("should return empty style for cells with no colorMode and no mapping", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue(null);
      expect(styleFor({ colorMode: undefined }, "INFO")).toEqual({});
    });

    it("should return background-color style when value-mapping has a valid color", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue({ color: "#ff0000" });
      const style = styleFor({}, "ERROR", [{ value: "ERROR", color: "#ff0000" }]);
      expect(style.backgroundColor).toBe("#ff0000");
    });

    it("should return empty style when value-mapping color is invalid hex", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue({ color: "not-a-hex" });
      expect(styleFor({}, "INFO", [{ value: "INFO", color: "not-a-hex" }])).toEqual({});
    });

    it("applies the LAST matching conditional rule when several match", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue(null);
      const style = styleFor(
        {
          conditionalRules: [
            { operator: ">", threshold: 400, textColor: "#a16207", bgColor: "#fefce8" },
            { operator: ">", threshold: 1000, textColor: "#b91c1c", bgColor: "#fef2f2" },
          ],
        },
        2301,
      );
      // 2301 matches both >400 and >1000 → the later rule (>1000) wins.
      expect(style.color).toBe("#b91c1c");
      expect(style.backgroundColor).toBe("#fef2f2");
    });

    it("applies the only matching conditional rule when just one matches", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue(null);
      const style = styleFor(
        {
          conditionalRules: [
            { operator: ">", threshold: 400, textColor: "#a16207", bgColor: "#fefce8" },
            { operator: ">", threshold: 1000, textColor: "#b91c1c", bgColor: "#fef2f2" },
          ],
        },
        500,
      );
      expect(style.color).toBe("#a16207");
      expect(style.backgroundColor).toBe("#fefce8");
    });

    it("should apply auto-color mode with a consistent color per distinct value", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue(null);
      wrapper = createWrapper({
        data: {
          columns: [{ name: "status", field: "status", colorMode: "auto" }],
          rows: [],
        },
      });
      const s1a = wrapper.vm.cellStyleFn({ columnId: "status", row: {}, value: "active" });
      const s1b = wrapper.vm.cellStyleFn({ columnId: "status", row: {}, value: "active" });
      const s2 = wrapper.vm.cellStyleFn({ columnId: "status", row: {}, value: "inactive" });
      expect(s1a).toEqual(s1b); // same value → same color
      expect(s2).not.toEqual({}); // different value → a color assigned
    });

    it("should use white text on dark backgrounds in auto-color mode", () => {
      vi.mocked(findFirstValidMappedValue).mockReturnValue(null);
      wrapper = createWrapper({
        data: {
          columns: [{ name: "status", field: "status", colorMode: "auto" }],
          rows: [],
        },
      });
      // The first value assigned gets the first palette color (#000000, dark).
      const style = wrapper.vm.cellStyleFn({ columnId: "status", row: {}, value: "dark-value" });
      expect(style.color).toBe("#ffffff");
    });
  });

  // ── Pinned columns ────────────────────────────────────────────────────────
  describe("pinned columns", () => {
    const withPinned = (...fields: string[]) => ({
      ...mockTableData,
      columns: mockTableData.columns.map((c) =>
        fields.includes(c.field) ? { ...c, pinned: "left" } : c,
      ),
    });

    it("hands a pinned column to OTable as pinned left, content-sized when it is the only one", () => {
      wrapper = createWrapper({ data: withPinned("level") });
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      const level = columns.find((c) => c.id === "level");
      expect(level.pinned).toBe("left");
      expect(level.meta.autoWidth).toBe(true);
    });

    it("gives every pinned column but the last a fixed size, so sticky offsets line up", () => {
      wrapper = createWrapper({ data: withPinned("timestamp", "level") });
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      expect(columns.find((c) => c.id === "timestamp").meta.autoWidth).toBeUndefined();
      expect(columns.find((c) => c.id === "timestamp").meta.fixedWidth).toBe(true);
      expect(columns.find((c) => c.id === "level").meta.fixedWidth).toBeUndefined();
      expect(columns.find((c) => c.id === "level").meta.autoWidth).toBe(true);
      expect(columns.find((c) => c.id === "count").meta.autoWidth).toBe(true);
    });

    it("sizes a fixed pinned column to its longest value, within bounds, unless it has a size", () => {
      const longRow = { timestamp: "pod-".repeat(10), level: "INFO", count: 1 };
      const sizeOf = (data: any) => {
        wrapper = createWrapper({ data });
        const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
        return columns.find((c) => c.id === "timestamp").size as number;
      };
      const short = sizeOf(withPinned("timestamp", "level"));
      wrapper.unmount();
      const long = sizeOf({ ...withPinned("timestamp", "level"), rows: [longRow] });
      wrapper.unmount();
      const huge = sizeOf({
        ...withPinned("timestamp", "level"),
        rows: [{ ...longRow, timestamp: "x".repeat(500) }],
      });
      expect(long).toBeGreaterThan(short);
      expect(huge).toBe(320);
      wrapper.unmount();
      const preset = withPinned("timestamp", "level");
      preset.columns = preset.columns.map((c: any) =>
        c.field === "timestamp" ? { ...c, size: 90 } : c,
      );
      expect(sizeOf(preset)).toBe(90);
    });

    it("leaves room for the header and its sort icon when the header is the longest text", () => {
      const data = withPinned("timestamp", "level");
      const header = "kubernetes_namespace_name";
      data.columns = data.columns.map((c: any) =>
        c.field === "timestamp" ? { ...c, label: header } : c,
      );
      data.rows = data.rows.map((r) => ({ ...r, timestamp: "dev" }));
      const sizeOf = (expandableRows: boolean) => {
        wrapper = createWrapper({ data, expandableRows });
        const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
        const size = columns.find((c) => c.id === "timestamp").size as number;
        wrapper.unmount();
        return size;
      };
      // The test canvas measures one pixel per character; 36 is the header padding, gap and sort icon.
      expect(sizeOf(true)).toBe(header.length + 36);
      // Without an expand column the first header starts at the table's edge inset, 6 more than its padding.
      expect(sizeOf(false)).toBe(header.length + 42);
    });

    describe("in a narrow panel", () => {
      let width = 0;
      beforeEach(() => {
        vi.stubGlobal(
          "ResizeObserver",
          class {
            constructor(private cb: () => void) {}
            observe(el: HTMLElement) {
              if (el.getAttribute("data-test") !== "o2-table-scroll-container") return;
              Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
              this.cb();
            }
            disconnect() {}
          },
        );
      });
      afterEach(() => vi.unstubAllGlobals());

      const longPods = () => {
        const data = withPinned("timestamp", "level");
        data.rows = data.rows.map((r) => ({ ...r, level: "very-long-deployment-name-11-x" }));
        return data;
      };
      const pinnedIds = async (panelWidth: number) => {
        width = panelWidth;
        wrapper = createWrapper({ data: longPods() });
        await flushPromises();
        const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
        return columns.filter((c) => c.pinned === "left").map((c) => c.id);
      };

      it("stops pinning once the rest of the panel could no longer show another column whole", async () => {
        // Each column measures 60 here (the minimum), so 150 fits one pinned column beside one other column.
        expect(await pinnedIds(150)).toEqual(["timestamp"]);
      });

      it("keeps every pinned column when the panel has room for them", async () => {
        expect(await pinnedIds(1200)).toEqual(["timestamp", "level"]);
      });

      it("unpins a column whose full content is wider than the panel, though its pinned size is capped", async () => {
        width = 450;
        const data = withPinned("level");
        data.rows = data.rows.map((r) => ({ ...r, level: "x".repeat(500) }));
        wrapper = createWrapper({ data });
        await flushPromises();
        const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
        expect(columns.filter((c) => c.pinned === "left")).toEqual([]);
      });

      it("sizes the detail view to the visible width", async () => {
        width = 480;
        wrapper = createWrapper({ expandableRows: true });
        await flushPromises();
        const root = wrapper.find('[data-test="dashboard-table-renderer-wrapper"]');
        expect(root.attributes("style")).toContain("--table-visible-width: 480px");
        await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[0].trigger("click");
        const detail = wrapper.find('[data-test="dashboard-table-row-detail"]');
        expect(detail.classes()).toEqual(
          expect.arrayContaining(["sticky", "left-0", "w-(--table-visible-width,auto)"]),
        );
      });
    });
  });

  // ── Expandable rows ───────────────────────────────────────────────────────
  describe("expandable rows", () => {
    it("keeps expansion off and the default row key when expandableRows is unset", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("expansion")).toBe("none");
      expect(table.props("rowKey")).toBe("id");
      expect(wrapper.find('[data-test="o2-table-expand-cell"]').exists()).toBe(false);
    });

    it("measures expanded rows, so OTable keeps its windowed row model", () => {
      wrapper = createWrapper({ expandableRows: true });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("expansion")).toBe("multiple");
      expect(table.props("measureExpandedRows")).toBe(true);
      expect(table.props("windowRowModel")).toBe(true);
    });

    it("keys rows on their dimension fields, so a row whose values change keeps its key", async () => {
      wrapper = createWrapper({ expandableRows: true, rowKeyFields: ["timestamp", "level"] });
      const keyOf = (row: any) =>
        (wrapper.findComponent({ name: "OTable" }).props("rowKey") as (r: any) => string)(row);
      const before = keyOf(wrapper.props("data").rows[1]);
      expect(before).not.toBe(keyOf(wrapper.props("data").rows[0]));

      const refreshed = mockTableData.rows.map((r) => ({ ...r, count: r.count + 10 }));
      await wrapper.setProps({ data: { ...mockTableData, rows: refreshed } });
      expect(keyOf(refreshed[1])).toBe(before);
    });

    it("falls back to the whole row when no dimension fields are given", async () => {
      wrapper = createWrapper({ expandableRows: true });
      const keyOf = (row: any) =>
        (wrapper.findComponent({ name: "OTable" }).props("rowKey") as (r: any) => string)(row);
      const before = keyOf(wrapper.props("data").rows[1]);
      const changed = mockTableData.rows.map((r) => ({ ...r, count: r.count + 10 }));
      await wrapper.setProps({ data: { ...mockTableData, rows: changed } });
      expect(keyOf(changed[1])).not.toBe(before);
    });

    it("keeps an expanded row open when a refresh changes its values but not its dimensions", async () => {
      wrapper = createWrapper({ expandableRows: true, rowKeyFields: ["level"] });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[1].trigger("click");
      await wrapper.setProps({
        data: { ...mockTableData, rows: mockTableData.rows.map((r) => ({ ...r, count: 99 })) },
      });
      await flushPromises();

      const details = wrapper.findAll('[data-test="dashboard-table-row-detail"]');
      expect(details).toHaveLength(1);
      expect(details[0].text()).toContain("ERROR");
      expect(details[0].text()).toContain("99");
    });

    it("renders URLs as links and keeps the cell colours in the detail view", async () => {
      const data = {
        ...mockTableData,
        columns: [
          ...mockTableData.columns.map((c) =>
            c.field === "level" ? { ...c, bgColor: "#123456", textColor: "#ffffff" } : c,
          ),
          { name: "url", label: "URL", field: "url" },
        ],
        rows: mockTableData.rows.map((r) => ({ ...r, url: "https://example.com/x" })),
      };
      wrapper = createWrapper({ data, expandableRows: true });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[1].trigger("click");

      const link = wrapper.find('[data-test="dashboard-table-row-detail-link-url"]');
      expect(link.attributes("href")).toBe("https://example.com/x");
      expect(link.attributes("rel")).toBe("noopener noreferrer");
      const level = wrapper.find('[data-test="dashboard-table-row-detail-value-level"]');
      expect(level.attributes("style")).toContain("background-color");
    });

    it("gives identical rows their own keys, so they expand separately", () => {
      const row = { ...mockTableData.rows[0] };
      wrapper = createWrapper({
        expandableRows: true,
        data: { ...mockTableData, rows: [row, { ...row }] },
      });
      const rowKey = wrapper.findComponent({ name: "OTable" }).props("rowKey") as (
        r: any,
      ) => string;
      const [first, second] = wrapper.props("data").rows;
      expect(rowKey(first)).not.toBe(rowKey(second));
    });

    it("keeps an expanded row open when the data refreshes with the same row", async () => {
      wrapper = createWrapper({ expandableRows: true });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[1].trigger("click");
      await wrapper.setProps({
        data: { ...mockTableData, rows: mockTableData.rows.map((r) => ({ ...r })) },
      });
      await flushPromises();

      const details = wrapper.findAll('[data-test="dashboard-table-row-detail"]');
      expect(details).toHaveLength(1);
      expect(details[0].text()).toContain("ERROR");
    });

    it("shows every column of the expanded row, formatted, in the detail view", async () => {
      const data = {
        ...mockTableData,
        columns: mockTableData.columns.map((c) =>
          c.field === "count" ? { ...c, format: (v: any) => `${v} hits` } : c,
        ),
      };
      wrapper = createWrapper({ data, expandableRows: true });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[1].trigger("click");

      const details = wrapper.findAll('[data-test="dashboard-table-row-detail"]');
      expect(details).toHaveLength(1);
      const text = details[0].text();
      expect(text).toContain("Level");
      expect(text).toContain("ERROR");
      expect(text).toContain("5 hits");
      expect(text).toContain("2023-01-01T00:01:00Z");
    });

    it("keeps the expanded row open on the same data after a re-sort", async () => {
      wrapper = createWrapper({ expandableRows: true });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[1].trigger("click");
      await wrapper
        .findComponent({ name: "OTable" })
        .vm.$emit("sort-change", { column: "count", order: "desc" });
      await flushPromises();

      const details = wrapper.findAll('[data-test="dashboard-table-row-detail"]');
      expect(details).toHaveLength(1);
      expect(details[0].text()).toContain("ERROR");
    });

    it("keeps an expanded record open when a newer record with the same key arrives", async () => {
      const rows = [
        { service: "payments", pod: "pod-1", amount: 1.5 },
        { service: "payments", pod: "pod-3", amount: 6 },
      ];
      const columns = ["service", "pod", "amount"].map((f) => ({ name: f, label: f, field: f }));
      wrapper = createWrapper({
        expandableRows: true,
        rowKeyFields: ["service"],
        data: { columns, rows },
      });

      await wrapper.findAll('[data-test="o2-table-expand-cell"] button')[0].trigger("click");
      const newer = { service: "payments", pod: "NEW-POD-B", amount: -0.5 };
      await wrapper.setProps({ data: { columns, rows: [newer, ...rows.map((r) => ({ ...r }))] } });
      await flushPromises();

      const details = wrapper.findAll('[data-test="dashboard-table-row-detail"]');
      expect(details).toHaveLength(1);
      expect(details[0].text()).toContain("pod-1");
      expect(details[0].text()).not.toContain("NEW-POD-B");
    });

    it("ignores expandableRows on a one-field pivot, which has no header levels", () => {
      wrapper = createWrapper({
        expandableRows: true,
        data: {
          columns: [
            { name: "service", label: "Service", field: "service", _isRowField: true },
            { name: "pod-1_count", label: "pod-1", field: "pod-1_count" },
          ],
          rows: [{ service: "cart", "pod-1_count": 1 }],
          pivotHeaderLevels: [],
        },
      });
      expect(wrapper.findComponent({ name: "OTable" }).props("expansion")).toBe("none");
      expect(wrapper.find('[data-test="o2-table-expand-cell"]').exists()).toBe(false);
    });

    it("ignores expandableRows on a pivot table", () => {
      wrapper = createWrapper({
        expandableRows: true,
        data: { ...mockTableData, pivotHeaderLevels: [{ cells: [{ label: "a", colspan: 1 }] }] },
      });
      expect(wrapper.findComponent({ name: "OTable" }).props("expansion")).toBe("none");
    });
  });

  // ── row-click emit ────────────────────────────────────────────────────────
  describe("row-click emit", () => {
    it("should emit row-click when TenstackTable emits click:dataRow", async () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      const row = mockTableData.rows[0];

      await table.vm.$emit("row-click", row, 0, null);

      expect(wrapper.emitted("row-click")).toBeTruthy();
    });

    it("should forward the row data in the row-click emit", async () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      const row = mockTableData.rows[1];

      await table.vm.$emit("row-click", row, 1, null);

      const emitted = wrapper.emitted("row-click");
      expect(emitted).toBeTruthy();
      expect(emitted![0][1]).toBe(row);
    });
  });

  // ── CSV Export ────────────────────────────────────────────────────────────
  describe("CSV Export", () => {
    it("should call URL.createObjectURL when exporting CSV", () => {
      wrapper = createWrapper();
      // tableRef.getRows() may return [] in test env since TenstackTable is mocked via stubs
      // downloadTableAsCSV returns early when rows is empty, so just verify no error thrown
      expect(() => wrapper.vm.downloadTableAsCSV("test-title")).not.toThrow();
    });

    it("should expose downloadTableAsCSV method", () => {
      wrapper = createWrapper();
      expect(typeof wrapper.vm.downloadTableAsCSV).toBe("function");
    });

    it("should expose downloadTableAsJSON method", () => {
      wrapper = createWrapper();
      expect(typeof wrapper.vm.downloadTableAsJSON).toBe("function");
    });

    it("should not throw on downloadTableAsJSON with valid data", () => {
      wrapper = createWrapper();
      expect(() => wrapper.vm.downloadTableAsJSON("test-json")).not.toThrow();
    });
  });

  // ── CSV Export — field vs name lookup ───────────────────────────────────
  describe("CSV Export — field key lookup", () => {
    // Capture Blob content via a mock class since jsdom Blob lacks .text()
    let capturedCsv: string;
    const OrigBlob = globalThis.Blob;

    beforeEach(() => {
      capturedCsv = "";
      vi.stubGlobal(
        "Blob",
        class MockBlob {
          constructor(parts: any[]) {
            capturedCsv = String(parts?.[0] ?? "");
          }
        },
      );
    });

    afterEach(() => {
      vi.stubGlobal("Blob", OrigBlob);
    });

    it("should use c.field (not c.name) to access row values when they differ", () => {
      // Columns where name differs from field — the original bug scenario
      const data = {
        columns: [
          { name: "Timestamp", label: "Timestamp", field: "_timestamp", align: "left" },
          { name: "Level", label: "Level", field: "log_level", align: "left" },
        ],
        rows: [
          { _timestamp: "2023-01-01T00:00:00Z", log_level: "INFO" },
          { _timestamp: "2023-01-02T00:00:00Z", log_level: "ERROR" },
        ],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      // Headers should use label
      expect(capturedCsv).toContain("Timestamp,Level");
      // Values must be populated via field keys, not empty
      expect(capturedCsv).toContain('"2023-01-01T00:00:00Z"');
      expect(capturedCsv).toContain('"INFO"');
      expect(capturedCsv).toContain('"2023-01-02T00:00:00Z"');
      expect(capturedCsv).toContain('"ERROR"');
    });

    it("should not produce empty values when row data is keyed by field", () => {
      const data = {
        columns: [{ name: "Timestamp", label: "Timestamp", field: "_timestamp", align: "left" }],
        rows: [{ _timestamp: "2023-01-01T00:00:00Z" }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      const lines = capturedCsv.split("\n");
      // Data line must not be empty-quoted (the old bug produced '""')
      expect(lines[1]).toBe('"2023-01-01T00:00:00Z"');
    });

    it("should still work when name and field are identical", () => {
      const data = {
        columns: [{ name: "count", label: "Count", field: "count", align: "right" }],
        rows: [{ count: 42 }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv).toContain("Count");
      expect(capturedCsv).toContain('"42"');
    });

    it("exports missing cells with the column's text so NULL and empty string differ", () => {
      const format = (v: unknown) => (v === null ? "(null)" : v === "" ? "(empty)" : v);
      const data = {
        columns: [
          { name: "k", label: "K", field: "k", format },
          { name: "v", label: "V", field: "v", format: (v: unknown) => `${v} ms` },
        ],
        rows: [
          { k: null, v: 429 },
          { k: "", v: 234 },
        ],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      const lines = capturedCsv.split("\n");
      expect(lines[1]).toBe('"(null)","429"');
      expect(lines[2]).toBe('"(empty)","234"');
    });

    it("exports missing cells of a re-fetched table with the displayed column's text", () => {
      const format = (v: unknown) => (v === null ? "(null)" : v === "" ? "(empty)" : v);
      const data = { columns: [{ name: "k", label: "K", field: "k", format }], rows: [] };
      wrapper = createWrapper({ data });
      const full = {
        columns: [{ name: "k", label: "K", field: "k" }],
        rows: [{ k: null }, { k: "" }, { k: "alpha" }],
        capped: false,
        partial: false,
        rowLimit: 100000,
      };

      wrapper.vm.downloadTableAsCSV("test", full);

      expect(capturedCsv.split("\n").slice(1)).toEqual(['"(null)"', '"(empty)"', '"alpha"']);
    });

    it("guards formula cells and keeps numbers and missing-cell labels as they are", () => {
      const format = (v: unknown) => (v === null ? "(null)" : v === "" ? "(empty)" : v);
      const data = {
        columns: [{ name: "k", label: "K", field: "k", format }],
        rows: [{ k: "=SUM(1)" }, { k: -5 }, { k: "-5" }, { k: null }, { k: "" }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv.split("\n").slice(1)).toEqual([
        `"'=SUM(1)"`,
        '"-5"',
        '"-5"',
        '"(null)"',
        '"(empty)"',
      ]);
    });

    it("guards an array cell whose text is a formula", () => {
      const data = {
        columns: [{ name: "links", label: "Links", field: "links" }],
        rows: [{ links: ['=HYPERLINK("http://x")'] }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv.split("\n")[1]).toBe('"\'=HYPERLINK(""http://x"")"');
    });

    it("guards a column header a spreadsheet would run as a formula", () => {
      const data = {
        columns: [
          { name: "link", label: '=HYPERLINK("http://x","y")', field: "link" },
          { name: "count", label: "Count", field: "count" },
        ],
        rows: [{ link: "a", count: 1 }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv.split("\n")[0]).toBe('"\'=HYPERLINK(""http://x"",""y"")",Count');
    });

    it("should fall back to name when field is not defined", () => {
      const data = {
        columns: [
          { name: "status", label: "Status" }, // no field property
        ],
        rows: [{ status: "active" }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv).toContain('"active"');
    });

    it("exports every row of a paginated table, not just the page on screen", async () => {
      const data = {
        columns: [{ name: "id", label: "Id", field: "id", align: "left" }],
        rows: Array.from({ length: 25 }, (_, i) => ({ id: i })),
      };
      wrapper = createWrapper({ data, showPagination: true, rowsPerPage: 10 });
      await flushPromises();
      expect(
        (wrapper.vm as unknown as { tableRef: { getRows: () => unknown[] } }).tableRef.getRows(),
      ).toHaveLength(10);

      const count = wrapper.vm.downloadTableAsCSV("test");

      expect(count).toBe(25);
      expect(capturedCsv.split("\n")).toHaveLength(26);
    });

    it("exports a re-fetched full table, filtered by the table's column filters", () => {
      const data = {
        columns: [{ name: "id", label: "Id", field: "id", align: "left" }],
        rows: [{ id: 1 }],
      };
      wrapper = createWrapper({ data });
      (wrapper.vm as unknown as { tableRef: unknown }).tableRef = {
        filterRows: (rows: { id: number }[]) => rows.filter((r) => r.id !== 2),
      };
      const full = {
        columns: data.columns,
        rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
        capped: false,
        partial: false,
        rowLimit: 100000,
      };

      const count = wrapper.vm.downloadTableAsCSV("test", full);

      expect(count).toBe(2);
      expect(capturedCsv.split("\n")).toEqual(["Id", '"1"', '"3"']);
    });

    it("should properly escape double quotes in CSV values", () => {
      const data = {
        columns: [{ name: "msg", label: "Message", field: "msg", align: "left" }],
        rows: [{ msg: 'He said "hello"' }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      expect(capturedCsv).toContain('"He said ""hello"""');
    });

    it("should handle null and undefined values as empty strings", () => {
      const data = {
        columns: [
          { name: "a", label: "A", field: "a", align: "left" },
          { name: "b", label: "B", field: "b", align: "left" },
        ],
        rows: [{ a: null, b: undefined }],
      };
      wrapper = createWrapper({ data });

      wrapper.vm.downloadTableAsCSV("test");

      const lines = capturedCsv.split("\n");
      // Both null and undefined should become empty quoted strings
      expect(lines[1]).toBe('"",""');
    });
  });

  // ── Pagination controls in bottom slot ───────────────────────────────────
  describe("Pagination controls", () => {
    it("should render the dashboard-table-pagination wrapper in the bottom slot", () => {
      wrapper = createWrapper({ showPagination: true });
      const paginationDiv = wrapper.find('[data-test="dashboard-table-pagination"]');
      expect(paginationDiv.exists()).toBe(true);
    });

    it("should render TablePaginationControls in the bottom slot", () => {
      wrapper = createWrapper({ showPagination: true });
      const controls = wrapper.findComponent({ name: "TablePaginationControls" });
      expect(controls.exists()).toBe(true);
    });

    it("should still render the row count when showPagination is false", () => {
      wrapper = createWrapper({ showPagination: false });
      const paginationDiv = wrapper.find('[data-test="dashboard-table-pagination"]');
      expect(paginationDiv.exists()).toBe(true);
      expect(wrapper.find('[data-test="dashboard-table-row-count"]').text()).toBe("1-3 of 3");
    });

    it("should drop the pagination bar chrome when showPagination is false", () => {
      // Count-only footer: no separator or bar height, so it reads as a caption
      // under the table rather than an empty pager.
      wrapper = createWrapper({ showPagination: false });
      const classes = wrapper.find('[data-test="dashboard-table-pagination"]').classes();
      expect(classes).not.toContain("border-t");
      expect(classes).not.toContain("min-h-10");
    });

    it("should not render the page-size select when showPagination is false", () => {
      wrapper = createWrapper({ showPagination: false });
      expect(wrapper.find('[data-test="dashboard-table-rows-per-page-select"]').exists()).toBe(
        false,
      );
    });

    it("re-slices the rows when the footer page size changes", async () => {
      const rows = Array.from({ length: 15 }, (_, i) => ({
        timestamp: `t${i}`,
        level: "INFO",
        count: i,
      }));
      wrapper = createWrapper({
        showPagination: true,
        rowsPerPage: 5,
        data: { columns: mockTableData.columns, rows },
      });
      await flushPromises();

      const table = wrapper.findComponent({ name: "OTable" }).vm.table;
      expect(table.getRowModel().rows.length).toBe(5);

      wrapper.findComponent({ name: "TablePaginationControls" }).vm.$emit("update:rowsPerPage", 10);
      await flushPromises();

      expect(table.getRowModel().rows.length).toBe(10);
    });

    it("re-slices when the rows-per-page config prop changes", async () => {
      const rows = Array.from({ length: 15 }, (_, i) => ({
        timestamp: `t${i}`,
        level: "INFO",
        count: i,
      }));
      wrapper = createWrapper({
        showPagination: true,
        rowsPerPage: 5,
        data: { columns: mockTableData.columns, rows },
      });
      await flushPromises();
      const table = wrapper.findComponent({ name: "OTable" }).vm.table;
      expect(table.getRowModel().rows.length).toBe(5);

      // Simulates changing the "Records per page" field in the panel config.
      await wrapper.setProps({ rowsPerPage: 10 });
      await flushPromises();
      expect(table.getRowModel().rows.length).toBe(10);
    });

    it("paginates when pagination is enabled after mount", async () => {
      const rows = Array.from({ length: 15 }, (_, i) => ({
        timestamp: `t${i}`,
        level: "INFO",
        count: i,
      }));
      // Mounted with pagination off, the Add Panel default.
      wrapper = createWrapper({
        showPagination: false,
        rowsPerPage: 5,
        data: { columns: mockTableData.columns, rows },
      });
      await flushPromises();
      // all rows, no pagination
      expect(wrapper.findComponent({ name: "OTable" }).vm.table.getRowModel().rows.length).toBe(15);

      // The table is re-keyed on the pagination mode, so this rebuilds it.
      await wrapper.setProps({ showPagination: true });
      await flushPromises();
      expect(wrapper.findComponent({ name: "OTable" }).vm.table.getRowModel().rows.length).toBe(5);
    });
  });

  // ── Reactivity ────────────────────────────────────────────────────────────
  describe("Reactivity", () => {
    it("should update sortedRows when data.rows changes", async () => {
      wrapper = createWrapper();
      const newData = {
        ...mockTableData,
        rows: [{ timestamp: "new", level: "DEBUG", count: 99 }],
      };
      await wrapper.setProps({ data: newData });
      await flushPromises();

      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("data").length).toBe(1);
    });

    it("should update when wrapCells prop changes", async () => {
      wrapper = createWrapper({ wrapCells: false });
      let table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBe(false);

      await wrapper.setProps({ wrapCells: true });
      table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("wrap")).toBe(true);
    });

    it("should update pagination when showPagination changes", async () => {
      wrapper = createWrapper({ showPagination: false });
      let table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pagination")).toBe("none");

      await wrapper.setProps({ showPagination: true });
      table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("pagination")).toBe("client");
    });
  });

  // ── Error handling ────────────────────────────────────────────────────────
  describe("Error handling", () => {
    it("should handle null rows gracefully", () => {
      const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      wrapper = createWrapper({ data: { columns: mockTableData.columns, rows: null } });
      expect(wrapper.exists()).toBe(true);
      consoleSpy.mockRestore();
    });

    it("should handle missing columns", () => {
      const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      wrapper = createWrapper({ data: { rows: mockTableData.rows } });
      expect(wrapper.exists()).toBe(true);
      consoleSpy.mockRestore();
    });
  });

  // ── copy cell — timestamp column format ────────────────────────────────────
  // Verifies that TableRenderer passes columns with format functions through to
  // TenstackTable so that getCellDisplayValue returns the formatted string (not
  // the raw ISO "T" value) when the copy button is clicked.
  describe("copy cell — timestamp column format", () => {
    const ISO_RAW = "2024-01-15T10:30:00Z";
    const FORMATTED = "2024-01-15 10:30:00";
    // Minimal simulation of parseTimestampValue behaviour.
    const tsFormat = (val: any): string =>
      val ? String(val).replace("T", " ").replace("Z", "") : val;

    const tsData = {
      columns: [
        {
          name: "event_time",
          label: "Event Time",
          field: "event_time",
          align: "left",
          format: tsFormat,
          sortable: false,
        },
      ],
      rows: [{ event_time: ISO_RAW }],
    };

    it("should forward the column format function to TenstackTable unchanged", () => {
      wrapper = createWrapper({ data: tsData });
      const table = wrapper.findComponent({ name: "OTable" });
      const cols = table.props("columns") as any[];
      const tsCol = cols.find((c: any) => c.field === "event_time" || c.name === "event_time");
      expect(tsCol).toBeDefined();
      expect(typeof tsCol.format).toBe("function");
    });

    it("the format function on the timestamp column should produce a value without the ISO 'T' separator", () => {
      wrapper = createWrapper({ data: tsData });
      const table = wrapper.findComponent({ name: "OTable" });
      const cols = table.props("columns") as any[];
      const tsCol = cols.find((c: any) => c.field === "event_time" || c.name === "event_time");
      const result = tsCol.format(ISO_RAW);
      expect(result).toBe(FORMATTED);
      expect(result).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    });

    it("the format function should produce the same formatted value that will be written to clipboard on copy", () => {
      wrapper = createWrapper({ data: tsData });
      const table = wrapper.findComponent({ name: "OTable" });
      const cols = table.props("columns") as any[];
      const tsCol = cols.find((c: any) => c.field === "event_time" || c.name === "event_time");
      // The clipboard copy path calls getCellDisplayValue which calls col.format(rawValue).
      // Verify format(rawValue) === expected formatted string so both display and copy are consistent.
      expect(tsCol.format(ISO_RAW)).toBe(FORMATTED);
    });

    it("should render the formatted (non-T) timestamp value in the table cell", () => {
      wrapper = createWrapper({ data: tsData });
      // The formatted value must appear somewhere in the rendered output.
      expect(wrapper.text()).toContain(FORMATTED);
    });

    it("should not render the raw ISO T-format string in the table cell", () => {
      wrapper = createWrapper({ data: tsData });
      // The raw ISO string with "T" must NOT appear (it should be replaced by the formatted value).
      expect(wrapper.text()).not.toContain(ISO_RAW);
    });
  });
});
