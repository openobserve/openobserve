// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from "vitest";
import { mount, VueWrapper, flushPromises, config } from "@vue/test-utils";
import { createI18n } from "vue-i18n";

// Set up i18n so OTable sub-components (loading, error, etc.) can use useI18n()
const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {
      search: { noData: "No data available" },
      common: { loading: "Loading..." },
      components: {
        table: {
          selectedOfTotal: "{selected} of {total} selected",
          selectedCount: "{selected} selected",
        },
      },
    },
  },
});

// Register i18n globally so every mount gets it
beforeAll(() => {
  config.global.plugins.unshift([i18n as any]);
});

import { defineComponent, h, nextTick, reactive } from "vue";
import OTable from "./OTable.vue";
import { TABLE_FORBIDDEN_STATE_KEY } from "./tableForbiddenState";
import OTableHeader from "./sub-components/OTableHeader.vue";
import OTableBody from "./sub-components/OTableBody.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { I18nText } from "@/types/i18n";
import type { OTableColumnDef, OTableExposed } from "./OTable.types";
import { raw } from "@/types/i18n";
import { LOADER_DELAY_MS } from "@/lib/styles/motion";

interface TestRow {
  id: number;
  name: string;
  email: string;
  status: string;
}

function makeColumns(): OTableColumnDef<TestRow>[] {
  return [
    { id: "id", header: "ID", accessorKey: "id", sortable: true, size: 60 },
    { id: "name", header: "Name", accessorKey: "name", sortable: true, size: 200 },
    { id: "email", header: "Email", accessorKey: "email", size: 250 },
    { id: "status", header: "Status", accessorKey: "status", size: 100 },
  ];
}

// Region loaders (skeleton, progress line) appear only once a load outlasts LOADER_DELAY_MS; needs fake timers.
async function passLoaderDelay(): Promise<void> {
  await nextTick();
  vi.advanceTimersByTime(LOADER_DELAY_MS);
  await nextTick();
}

function makeRows(count: number = 10): TestRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    name: `User ${i + 1}`,
    email: `user${i + 1}@example.com`,
    status: i % 2 === 0 ? "Active" : "Inactive",
  }));
}

describe("OTable", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  // ── Basic Rendering ──────────────────────────────────────────

  // ── Streaming data (in-place mutation) ──────────────────────
  // Logs streams partitions by PUSHING onto the same `hits` array. TanStack
  // memoises its core row model on the array's identity, so a mutated array
  // silently leaves the table frozen at whatever count existed when the memo
  // last ran — 0 rows if the first partition hadn't landed yet.
  describe("data mutated in place", () => {
    // `reactive` mirrors the real caller: logs' hits live on a reactive store,
    // so pushes are tracked — but the array's IDENTITY never changes, which is
    // what defeats TanStack's memo.
    it("should render rows appended to the same array reference", async () => {
      const rows = reactive(makeRows(3));
      wrapper = mount(OTable, {
        props: { data: rows, columns: makeColumns() },
      });
      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(3);

      rows.push(...makeRows(2).map((r, i) => ({ ...r, id: 100 + i })));
      await nextTick();
      await flushPromises();

      expect(wrapper.props("data")).toHaveLength(5);
      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(5);
    });

    it("should render rows that arrive after mounting with an empty array", async () => {
      const rows = reactive<TestRow[]>([]);
      wrapper = mount(OTable, {
        props: { data: rows, columns: makeColumns() },
      });
      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(0);

      rows.push(...makeRows(4));
      await nextTick();
      await flushPromises();

      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(4);
    });
  });

  describe("basic rendering", () => {
    it("renders the table with correct data-test attribute", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table"]').exists()).toBe(true);
    });

    it("renders all column headers", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      expect(wrapper.find('[data-test="o2-table-th-id"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-th-name"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-th-email"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-th-status"]').exists()).toBe(true);
    });

    it("renders data rows", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      const rows = wrapper.findAll('[data-test^="o2-table-row-"]');
      expect(rows.length).toBe(5);
    });

    it("should follow the parent's order when the columns prop is reordered in place", async () => {
      // Same ids, new order — the dashboard column_order config does exactly
      // this. The internal columnOrder state must adopt the prop order (it
      // previously kept the first-render order and the reorder never applied).
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
      });
      const headerIds = () =>
        wrapper
          .findAll("thead th[data-test^='o2-table-th-']")
          .map((th) => th.attributes("data-test"));
      expect(headerIds()).toEqual([
        "o2-table-th-id",
        "o2-table-th-name",
        "o2-table-th-email",
        "o2-table-th-status",
      ]);

      const reordered = makeColumns();
      reordered.push(reordered.shift()!); // [name, email, status, id]
      await wrapper.setProps({ columns: reordered });
      await nextTick();

      expect(headerIds()).toEqual([
        "o2-table-th-name",
        "o2-table-th-email",
        "o2-table-th-status",
        "o2-table-th-id",
      ]);
    });

    it("should keep the user's drag order when the columns prop changes afterwards", async () => {
      // After a user drag, the prop order is no longer authoritative: a columns
      // recompute (new array, ids unchanged or extended) must preserve the
      // dragged arrangement and only append genuinely new columns.
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
      });
      const headerIds = () =>
        wrapper
          .findAll("thead th[data-test^='o2-table-th-']")
          .map((th) => th.attributes("data-test"));

      // Simulate the header's drag-reorder event: [status, id, name, email]
      wrapper
        .findComponent(OTableHeader)
        .vm.$emit("update:column-order", ["status", "id", "name", "email"]);
      await nextTick();
      expect(headerIds()).toEqual([
        "o2-table-th-status",
        "o2-table-th-id",
        "o2-table-th-name",
        "o2-table-th-email",
      ]);

      // Parent re-emits its columns in original order plus a new column — the
      // dragged order must survive, with the new column appended.
      const next = makeColumns();
      next.push({ id: "extra", header: "Extra", accessorKey: "status", size: 80 });
      await wrapper.setProps({ columns: next });
      await nextTick();

      expect(headerIds()).toEqual([
        "o2-table-th-status",
        "o2-table-th-id",
        "o2-table-th-name",
        "o2-table-th-email",
        "o2-table-th-extra",
      ]);
    });

    it("renders cell content", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
      });
      const firstRow = wrapper.find('[data-test="o2-table-row-0"]');
      expect(firstRow.text()).toContain("User 1");
      expect(firstRow.text()).toContain("user1@example.com");
    });
  });

  // ── Client-Side Pagination ──────────────────────────────────

  describe("pagination: client", () => {
    beforeEach(() => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(25),
          columns: makeColumns(),
          pagination: "client",
          pageSize: 10,
        },
      });
    });

    it("renders the pagination footer", () => {
      expect(wrapper.find('[data-test="o2-table-pagination-bottom"]').exists()).toBe(true);
    });

    it("shows only the first page of rows", () => {
      const rows = wrapper.findAll('[data-test^="o2-table-row-"]');
      expect(rows.length).toBe(10);
    });

    it("shows correct row count in pagination info", () => {
      const info = wrapper.find('[data-test="o2-table-pagination-info"]');
      expect(info.text()).toContain("10");
      expect(info.text()).toContain("25");
    });

    it("has page size select", () => {
      expect(wrapper.find('[data-test="o2-table-page-size-select"]').exists()).toBe(true);
    });

    it("has prev/next buttons", () => {
      expect(wrapper.find('[data-test="o2-table-prev-page-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-next-page-btn"]').exists()).toBe(true);
    });
  });

  describe("pagination: client with filters", () => {
    const INFO = '[data-test="o2-table-pagination-info"]';
    const filterableColumns = (): OTableColumnDef<TestRow>[] =>
      makeColumns().map((c) => (c.id === "status" ? { ...c, filterable: true } : c));
    const rowsWithFourPending = (): TestRow[] =>
      makeRows(16).map((r, i) => (i < 4 ? { ...r, status: "Pending" } : r));
    const footerText = () => wrapper.find(INFO).text().replace(/\s+/g, " ");

    it("counts only rows matching the global filter", async () => {
      wrapper = mount(OTable, {
        props: {
          data: rowsWithFourPending(),
          columns: makeColumns(),
          pagination: "client",
          pageSize: 10,
          globalFilter: "Pending",
        },
      });
      await nextTick();
      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(4);
      expect(footerText()).toMatch(/1 - 4 \S+ 4$/);
    });

    it("counts only rows matching a column filter", async () => {
      wrapper = mount(OTable, {
        props: {
          data: rowsWithFourPending(),
          columns: filterableColumns(),
          pagination: "client",
          pageSize: 10,
        },
      });
      expect(footerText()).toMatch(/1 - 10 \S+ 16$/);

      (wrapper.vm as any).table.getColumn("status").setFilterValue(["Pending"]);
      await nextTick();
      expect(wrapper.findAll('[data-test^="o2-table-row-"]').length).toBe(4);
      expect(footerText()).toMatch(/1 - 4 \S+ 4$/);
    });

    it("applies the active column filters to rows it does not hold", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: filterableColumns() },
      });
      const vm = wrapper.vm as unknown as OTableExposed<TestRow> & {
        table: { getColumn: (id: string) => { setFilterValue: (v: unknown) => void } };
      };
      const outside = rowsWithFourPending();

      expect(vm.filterRows(outside)).toHaveLength(16);
      vm.table.getColumn("status").setFilterValue(["Pending"]);
      await nextTick();
      expect(vm.filterRows(outside).map((r) => r.status)).toEqual(Array(4).fill("Pending"));
    });

    it("ignores filters the table itself ignores: missing or non-filterable columns", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: filterableColumns() },
      });
      const vm = wrapper.vm as unknown as OTableExposed<TestRow> & {
        table: { setColumnFilters: (filters: { id: string; value: unknown }[]) => void };
      };
      vm.table.setColumnFilters([
        { id: "gone", value: ["x"] },
        { id: "name", value: ["User 1"] },
      ]);
      await nextTick();

      expect(vm.getRows()).toHaveLength(2);
      expect(vm.filterRows(rowsWithFourPending())).toHaveLength(16);
    });
  });

  // ── Server-Side Pagination ──────────────────────────────────

  describe("pagination: server", () => {
    it("emits pagination-change on page size change", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 100,
          pageSize: 20,
          currentPage: 1,
        },
      });

      // Find the OSelect inside the pagination footer and trigger a value change
      const select = wrapper.findComponent(OSelect);
      expect(select.exists()).toBe(true);

      // Programmatically change the page size to 50
      select.vm.$emit("update:modelValue", 50);
      await flushPromises();

      expect(wrapper.emitted("update:pageSize")).toBeTruthy();
    });

    it("shows total count from props (not data length)", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 200,
        },
      });
      const info = wrapper.find('[data-test="o2-table-pagination-info"]');
      expect(info.text()).toContain("200");
    });

    it("supports lower-bound totals without pretending the last page is known", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(20),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 21,
          totalCountExact: false,
          pageSize: 20,
          currentPage: 1,
        },
      });

      expect(wrapper.find('[data-test="o2-table-pagination-info"]').text()).toContain("21+");
      expect(wrapper.find('[data-test="o2-table-first-page-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-last-page-btn"]').exists()).toBe(false);

      await wrapper.find('[data-test="o2-table-next-page-btn"]').trigger("click");
      const events = wrapper.emitted("pagination-change") as any[][];
      expect(events.at(-1)![0]).toEqual({ page: 2, size: 20 });
    });

    it("gives every pagination control an accessible name", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(20),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 100,
          totalCountExact: true,
          pageSize: 20,
          currentPage: 2,
        },
      });

      const names = {
        first: "First page",
        prev: "Previous page",
        next: "Next page",
        last: "Last page",
      };
      for (const [id, name] of Object.entries(names)) {
        expect(wrapper.find(`[data-test="o2-table-${id}-page-btn"]`).attributes("aria-label")).toBe(
          name,
        );
      }
      expect(wrapper.find("nav[aria-label]").exists()).toBe(true);
      expect(
        wrapper.find('[data-test="o2-table-page-size-select-trigger"]').attributes("aria-label"),
      ).toBe("Records per page");
    });

    it("should reflect a pageSize prop change in the footer", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 45,
          pageSize: 20,
          currentPage: 1,
        },
      });
      expect(wrapper.find('[data-test="o2-table-pagination-info"]').text()).toContain("1 - 20");

      await wrapper.setProps({ pageSize: 10 });

      expect(wrapper.find('[data-test="o2-table-pagination-info"]').text()).toContain("1 - 10");
      expect(wrapper.findComponent(OSelect).props("modelValue")).toBe(10);
    });

    it("should emit the updated pageSize when paging after a pageSize change", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 45,
          pageSize: 20,
          currentPage: 1,
        },
      });

      // Server mode: the parent owns page size, so it echoes the change back as a prop.
      await wrapper.setProps({ pageSize: 10 });
      await wrapper.find('[data-test="o2-table-next-page-btn"]').trigger("click");

      const events = wrapper.emitted("pagination-change") as any[][];
      expect(events.at(-1)![0]).toEqual({ page: 2, size: 10 });
    });

    it("should reflect a pageSizeOptions prop change in the footer select", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          pagination: "server",
          totalCount: 45,
          pageSize: 20,
          pageSizeOptions: [20, 50],
        },
      });

      await wrapper.setProps({ pageSizeOptions: [10, 20] });

      expect(wrapper.findComponent(OSelect).props("options")).toEqual([
        { label: "10", value: 10 },
        { label: "20", value: 20 },
      ]);
    });
  });

  // ── Column reorder ──────────────────────────────────────────

  describe("column reorder", () => {
    // vue-draggable-next derives drop positions from the <tr>'s DOM children, so
    // the list it sorts has to include the gutter <th>s (expand / select /
    // row-drag) or every index is shifted right by their count.
    function getDraggable(w: VueWrapper) {
      return w.findComponent({ name: "VueDraggableNext" });
    }

    it("should pad the draggable model with one entry per gutter header", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          expansion: "multiple",
          selection: "multiple",
        },
      });
      const model = getDraggable(wrapper).props("modelValue") as string[];
      // 2 gutters (expand + select) then the four data columns, in DOM order.
      expect(model.slice(2)).toEqual(["id", "name", "email", "status"]);
      expect(model.slice(0, 2).every((id) => id.startsWith("__o2-gutter-"))).toBe(true);
    });

    it("should emit the reordered columns without the gutter entries", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          expansion: "multiple",
        },
      });
      const draggable = getDraggable(wrapper);
      const model = draggable.props("modelValue") as string[];
      const [gutter, id, name, email, status] = model;

      // Drop "email" between "id" and "name" — the gutter entry stays put.
      draggable.vm.$emit("update:modelValue", [gutter, id, email, name, status]);
      await nextTick();

      const emitted = wrapper.emitted("column-order-change") as any[][];
      expect(emitted).toBeTruthy();
      expect(emitted.at(-1)![0]).toEqual(["id", "email", "name", "status"]);
    });

    it("should keep the order correct when a column is dropped before the gutter", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          expansion: "multiple",
        },
      });
      const draggable = getDraggable(wrapper);
      const [gutter, id, name, email, status] = draggable.props("modelValue") as string[];

      draggable.vm.$emit("update:modelValue", [status, gutter, id, name, email]);
      await nextTick();

      const emitted = wrapper.emitted("column-order-change") as any[][];
      expect(emitted.at(-1)![0]).toEqual(["status", "id", "name", "email"]);
    });

    it("should mark the pinned-first column so Sortable filters it out of drags", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          pinnedFirstColumn: "id",
        },
      });
      expect(getDraggable(wrapper).attributes("filter")).toBe(".o2-table-th-pinned-first");
      expect(wrapper.find('[data-test="o2-table-th-id"]').classes()).toContain(
        "o2-table-th-pinned-first",
      );
      expect(wrapper.find('[data-test="o2-table-th-name"]').classes()).not.toContain(
        "o2-table-th-pinned-first",
      );
    });

    describe("a left-pinned column beside the expand column", () => {
      const mountPinned = (extra: Record<string, unknown> = {}) =>
        mount(OTable, {
          props: {
            data: makeRows(2),
            columns: makeColumns().map((col) =>
              col.id === "id" ? { ...col, pinned: "left" } : col,
            ),
            expansion: "multiple",
            ...extra,
          },
        });
      const styleOf = (w: ReturnType<typeof mountPinned>, test: string) =>
        w.find(`[data-test="${test}"]`).attributes("style") ?? "";

      it("pins the expand column and starts the pinned column after it", () => {
        wrapper = mountPinned();
        expect(wrapper.find('[data-test="o2-table-th-expand"]').classes()).toEqual(
          expect.arrayContaining(["sticky", "left-0"]),
        );
        expect(wrapper.find('[data-test="o2-table-expand-cell"]').classes()).toContain(
          "bg-table-cell-bg",
        );
        expect(styleOf(wrapper, "o2-table-expand-cell")).toContain("position: sticky");
        expect(styleOf(wrapper, "o2-table-th-id")).toContain("left: 24px");
        expect(styleOf(wrapper, "o2-table-cell-id")).toContain("left: 24px");
      });

      it("keeps the expand cell sticky inline on a row with a status color", () => {
        wrapper = mountPinned({ getRowStatusColor: () => "#ff0000" });
        const style = styleOf(wrapper, "o2-table-expand-cell");
        expect(style).toContain("position: sticky");
        expect(style).toContain("left: 0px");
      });

      it("repeats the keyboard-focus background on the expand cell of a clickable row", () => {
        wrapper = mountPinned({ onRowClick: vi.fn() });
        expect(wrapper.find('[data-test="o2-table-expand-cell"]').classes()).toContain(
          "group-focus-visible/row:bg-table-row-hover-bg",
        );
        wrapper.unmount();
        wrapper = mountPinned();
        expect(wrapper.find('[data-test="o2-table-expand-cell"]').classes()).not.toContain(
          "group-focus-visible/row:bg-table-row-hover-bg",
        );
      });

      it("leaves the expand column scrolling when nothing is pinned or nothing expands", () => {
        wrapper = mount(OTable, {
          props: { data: makeRows(2), columns: makeColumns(), expansion: "multiple" },
        });
        expect(styleOf(wrapper, "o2-table-expand-cell")).not.toContain("sticky");
        wrapper.unmount();
        wrapper = mountPinned({ expansion: "none" });
        expect(styleOf(wrapper, "o2-table-cell-id")).toContain("left: 0px");
      });
    });

    it("should pull the pinned column back to the front when a drop displaces it", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          pinnedFirstColumn: "id",
        },
      });
      const draggable = getDraggable(wrapper);
      const [id, name, email, status] = draggable.props("modelValue") as string[];

      // "status" dropped in front of the pinned "id".
      draggable.vm.$emit("update:modelValue", [status, id, name, email]);
      await nextTick();

      const emitted = wrapper.emitted("column-order-change") as any[][];
      expect(emitted.at(-1)![0]).toEqual(["id", "status", "name", "email"]);
    });

    it("should leave the order alone when the pinned column is already first", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          pinnedFirstColumn: "id",
        },
      });
      const draggable = getDraggable(wrapper);
      const [id, name, email, status] = draggable.props("modelValue") as string[];

      draggable.vm.$emit("update:modelValue", [id, status, name, email]);
      await nextTick();

      const emitted = wrapper.emitted("column-order-change") as any[][];
      expect(emitted.at(-1)![0]).toEqual(["id", "status", "name", "email"]);
    });

    it("should not mark any header when no column is pinned", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: makeColumns(), enableColumnReorder: true },
      });
      expect(wrapper.findAll(".o2-table-th-pinned-first")).toHaveLength(0);
    });

    it("should have no gutter entries when the table has no gutter headers", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          enableColumnReorder: true,
          expansion: "none",
        },
      });
      expect(getDraggable(wrapper).props("modelValue")).toEqual(["id", "name", "email", "status"]);
    });
  });

  // ── Cell context menu ───────────────────────────────────────

  describe("cell-contextmenu", () => {
    it("should emit the clicked cell's column, row and value", async () => {
      const rows = makeRows(2);
      wrapper = mount(OTable, {
        props: { data: rows, columns: makeColumns() },
      });

      await wrapper.find('[data-test="o2-table-cell-email"]').trigger("contextmenu");

      const emitted = wrapper.emitted("cell-contextmenu") as any[][];
      expect(emitted).toBeTruthy();
      expect(emitted[0][0]).toEqual({
        columnId: "email",
        row: rows[0],
        value: rows[0].email,
      });
    });

    it("should not prevent the native event, leaving the decision to the consumer", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]');
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      cell.element.dispatchEvent(event);
      await nextTick();

      expect(event.defaultPrevented).toBe(false);
    });
  });

  // ── Exposed API ─────────────────────────────────────────────

  describe("exposed hasResizedColumns", () => {
    it("resizes a column with Shift and an arrow key on its sort button", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns(), enableColumnResize: true },
      });
      const trigger = wrapper.get(
        '[data-test="o2-table-th-name"] [data-test="o2-table-th-sort-trigger"]',
      );
      expect(trigger.attributes("aria-keyshortcuts")).toBe("Shift+ArrowLeft Shift+ArrowRight");
      const size = () => (wrapper.vm as any).table.getColumn("name").getSize();
      await trigger.trigger("keydown", { key: "ArrowRight" });
      expect(wrapper.vm.hasResizedColumns).toBe(false);
      await trigger.trigger("keydown", { key: "ArrowRight", shiftKey: true });
      const grown = size();
      await trigger.trigger("keydown", { key: "ArrowLeft", shiftKey: true });
      expect(size()).toBe(grown - 16);
    });

    it("gives a column without a sort button a focusable resize handle", async () => {
      const columns = makeColumns().map((column) => ({ ...column, sortable: false }));
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns, enableColumnResize: true },
      });
      const handle = wrapper.get('[data-test="o2-table-th-name"] [role="separator"]');
      expect(handle.attributes("tabindex")).toBe("0");
      expect(Number(handle.attributes("aria-valuemax"))).toBeGreaterThanOrEqual(
        Number(handle.attributes("aria-valuenow")),
      );
      await handle.trigger("keydown", { key: "ArrowRight", shiftKey: true });
      expect(wrapper.vm.hasResizedColumns).toBe(true);
    });

    it("should expose false until a column is resized, then true", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableColumnResize: true,
        },
      });
      expect(wrapper.vm.hasResizedColumns).toBe(false);

      // No public API for a drag in jsdom — drive TanStack's sizing state directly.
      (wrapper.vm as any).table.setColumnSizing({ name: 300 });
      await nextTick();

      expect(wrapper.vm.hasResizedColumns).toBe(true);
    });

    it("should expose false when column resizing is disabled", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableColumnResize: false,
        },
      });
      (wrapper.vm as any).table.setColumnSizing({ name: 300 });
      await nextTick();

      expect(wrapper.vm.hasResizedColumns).toBe(false);
    });

    it("should go back to false after resetColumnSizes", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableColumnResize: true,
        },
      });
      (wrapper.vm as any).table.setColumnSizing({ name: 300 });
      await nextTick();
      expect(wrapper.vm.hasResizedColumns).toBe(true);

      (wrapper.vm as any).resetColumnSizes();
      await nextTick();

      expect(wrapper.vm.hasResizedColumns).toBe(false);
    });
  });

  // ── Client-Side Sorting ────────────────────────────────────

  describe("sorting: client", () => {
    it("renders sortable header with sort trigger", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          sorting: "client",
        },
      });
      // The ID column is sortable, so it should have sort trigger
      expect(wrapper.find('[data-test="o2-table-th-sort-trigger"]').exists()).toBe(true);
    });

    it("displays sort icons on sortable columns when sortBy is provided", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          sorting: "client",
          sortBy: "id",
          sortOrder: "asc",
        },
      });
      // Should have active sort icon on the sorted column
      const activeIcon = wrapper.find('[data-test="o2-table-sort-icon-active"]');
      expect(activeIcon.exists()).toBe(true);
      // The active icon must expose its direction for e2e sort assertions.
      expect(activeIcon.attributes("data-test-sort-direction")).toBe("asc");
    });

    it("exposes data-test-sort-direction on every sort icon (asc/desc/none)", () => {
      // e2e tests read this attribute to detect sort state. Missing it makes
      // sortByColumn() time out (as it did in CI), so lock it in here.
      const asc = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          sorting: "client",
          sortBy: "id",
          sortOrder: "asc",
        },
      });
      expect(
        asc.find('[data-test="o2-table-sort-icon-active"]').attributes("data-test-sort-direction"),
      ).toBe("asc");

      const desc = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          sorting: "client",
          sortBy: "id",
          sortOrder: "desc",
        },
      });
      expect(
        desc.find('[data-test="o2-table-sort-icon-active"]').attributes("data-test-sort-direction"),
      ).toBe("desc");

      // An unsorted sortable column shows the inactive icon with direction none.
      const none = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          sorting: "client",
        },
      });
      expect(
        none
          .find('[data-test="o2-table-sort-icon-inactive"]')
          .attributes("data-test-sort-direction"),
      ).toBe("none");
    });

    const shuffled = (): TestRow[] =>
      ["Carol", "Alice", "Bob"].map((name, i) => ({
        id: i + 1,
        name,
        email: `${name.toLowerCase()}@example.com`,
        status: "Active",
      }));
    const columnText = (w: VueWrapper, id: string) =>
      w.findAll(`[data-test="o2-table-cell-${id}"]`).map((c) => c.text());
    const nameTrigger = (w: VueWrapper) =>
      w.findAll('[data-test="o2-table-th-sort-trigger"]').find((t) => t.text().includes("Name"))!;

    it("emits the post-toggle sort on a header click and reorders the rows", async () => {
      wrapper = mount(OTable, {
        props: { data: shuffled(), columns: makeColumns(), sorting: "client" },
      });

      await nameTrigger(wrapper).trigger("click");
      expect(columnText(wrapper, "name")).toEqual(["Alice", "Bob", "Carol"]);
      expect(wrapper.emitted("update:sortBy")?.at(-1)).toEqual(["name"]);
      expect(wrapper.emitted("update:sortOrder")?.at(-1)).toEqual(["asc"]);
      expect(wrapper.emitted("sort-change")?.at(-1)).toEqual([{ column: "name", order: "asc" }]);

      await nameTrigger(wrapper).trigger("click");
      expect(columnText(wrapper, "name")).toEqual(["Carol", "Bob", "Alice"]);
      expect(wrapper.emitted("sort-change")?.at(-1)).toEqual([{ column: "name", order: "desc" }]);

      await nameTrigger(wrapper).trigger("click");
      expect(columnText(wrapper, "name")).toEqual(["Carol", "Alice", "Bob"]);
      expect(wrapper.emitted("update:sortBy")?.at(-1)).toEqual([""]);
      expect(wrapper.emitted("sort-change")?.at(-1)).toEqual([{ column: "", order: "asc" }]);
    });

    it("applies a later sortBy/sortOrder prop change without emitting", async () => {
      wrapper = mount(OTable, {
        props: { data: shuffled(), columns: makeColumns(), sorting: "client" },
      });

      await wrapper.setProps({ sortBy: "name", sortOrder: "desc" });
      expect(columnText(wrapper, "name")).toEqual(["Carol", "Bob", "Alice"]);
      await wrapper.setProps({ sortOrder: "asc" });
      expect(columnText(wrapper, "name")).toEqual(["Alice", "Bob", "Carol"]);

      expect(wrapper.emitted("update:sortBy")).toBeUndefined();
      expect(wrapper.emitted("update:sortOrder")).toBeUndefined();
      expect(wrapper.emitted("sort-change")).toBeUndefined();
    });

    it("keeps undefined values last in both directions with sortUndefined: last", async () => {
      const columns: OTableColumnDef<TestRow>[] = [
        ...makeColumns(),
        {
          id: "score",
          header: "Score",
          accessorFn: (r) => (r.id % 2 === 0 ? undefined : r.id),
          sortable: true,
          sortUndefined: "last",
        },
      ];
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns,
          sorting: "client",
          sortBy: "score",
          sortOrder: "asc",
        },
      });
      expect(columnText(wrapper, "id")).toEqual(["1", "3", "5", "2", "4"]);

      await wrapper.setProps({ sortOrder: "desc" });
      expect(columnText(wrapper, "id")).toEqual(["5", "3", "1", "2", "4"]);
    });

    it("sorts with a column's sortingFn and reverses it for desc", async () => {
      const byIdModThree = (a: TestRow, b: TestRow) => (a.id % 3) - (b.id % 3) || a.id - b.id;
      const columns: OTableColumnDef<TestRow>[] = makeColumns().map((c) =>
        c.id === "name" ? { ...c, sortingFn: byIdModThree } : c,
      );
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns,
          sorting: "client",
          sortBy: "name",
          sortOrder: "asc",
        },
      });
      expect(columnText(wrapper, "id")).toEqual(["3", "1", "4", "2", "5"]);

      await wrapper.setProps({ sortOrder: "desc" });
      expect(columnText(wrapper, "id")).toEqual(["5", "2", "4", "1", "3"]);
    });
  });

  // ── Server-Side Sorting ────────────────────────────────────

  describe("sorting: server", () => {
    it("emits sort-change when sort header is clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          sorting: "server",
          sortBy: undefined,
          sortOrder: undefined,
        },
      });
      const sortTrigger = wrapper.find('[data-test="o2-table-th-sort-trigger"]');
      await sortTrigger.trigger("click");
      expect(wrapper.emitted("sort-change")).toBeTruthy();
      expect(wrapper.emitted("sort-change")?.[0][0]).toEqual({
        column: "id",
        order: "asc",
      });
    });

    it.each([
      ["reorderable", true],
      ["fixed-order", false],
    ])("wraps a plain label header in the sort button, %s header (M15)", (_label, reorder) => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          sorting: "server",
          enableColumnReorder: reorder,
        },
      });
      const th = wrapper.find('[data-test="o2-table-th-id"]');
      const trigger = th.find('[data-test="o2-table-th-sort-trigger"]');
      expect(trigger.find("[data-o2-th-label]").exists()).toBe(true);
      expect(th.find('[data-test="o2-table-th-custom-header"]').exists()).toBe(false);
    });

    it.each([
      ["reorderable", true],
      ["fixed-order", false],
    ])(
      "keeps a component header outside a separate, labelled sort button, %s header (M15)",
      async (_label, reorder) => {
        const HeaderWithControl = defineComponent({
          render: () => h("span", [h("span", "Score"), h("button", { type: "button" }, "info")]),
        });
        const columns: OTableColumnDef<any>[] = [
          { id: "id", header: HeaderWithControl as any, accessorKey: "id", sortable: true },
          { id: "name", header: raw("Name"), accessorKey: "name" },
        ];
        wrapper = mount(OTable, {
          props: { data: makeRows(3), columns, sorting: "server", enableColumnReorder: reorder },
          attachTo: document.body,
        });
        const th = wrapper.find('[data-test="o2-table-th-id"]');
        const trigger = th.find('[data-test="o2-table-th-sort-trigger"]');
        const content = th.find('[data-test="o2-table-th-custom-header"]');
        expect(trigger.exists()).toBe(true);
        expect(content.text()).toContain("Score");
        expect(trigger.findAll("button")).toHaveLength(0);
        expect(trigger.text()).not.toContain("Score");
        expect(trigger.attributes("aria-labelledby")).toBe(content.attributes("id"));
        expect(document.getElementById(content.attributes("id")!)).not.toBeNull();
        await trigger.trigger("click");
        expect(wrapper.emitted("sort-change")?.[0][0]).toEqual({ column: "id", order: "asc" });
      },
    );

    it("toggles sort order on second click", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10),
          columns: makeColumns(),
          sorting: "server",
          sortBy: "id",
          sortOrder: "asc",
        },
      });
      const sortTrigger = wrapper.find('[data-test="o2-table-th-sort-trigger"]');
      await sortTrigger.trigger("click");
      expect(wrapper.emitted("sort-change")?.[0][0]).toEqual({
        column: "id",
        order: "desc",
      });
    });
  });

  describe("applyColumnVisibility", () => {
    beforeEach(() => localStorage.clear());

    it("hides a column for the session without persisting the choice", async () => {
      const columns = makeColumns().map((c) => (c.id === "email" ? { ...c, hideable: true } : c));
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns,
          tableId: "apply-visibility",
          persistColumns: true,
        },
      });
      const stored = localStorage.getItem("o2-tables-column-state-v1");
      expect(wrapper.findAll('[data-test="o2-table-cell-email"]').length).toBe(3);

      (wrapper.vm as any).applyColumnVisibility({ email: false });
      await nextTick();

      expect(wrapper.findAll('[data-test="o2-table-cell-email"]').length).toBe(0);
      expect(localStorage.getItem("o2-tables-column-state-v1")).toBe(stored);
    });
  });

  describe("persisted columns", () => {
    beforeEach(() => localStorage.clear());

    /// A column removed from a table must not break a layout saved while it existed.
    it("ignores saved state for a column the table no longer has", () => {
      localStorage.setItem(
        "o2-tables-column-state-v1",
        JSON.stringify({ "gone-column": { visibility: { state: true }, sizes: { state: 160 } } }),
      );
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          tableId: "gone-column",
          persistColumns: true,
        },
      });

      expect(wrapper.findAll('[data-test="o2-table-cell-email"]').length).toBe(2);
      expect(wrapper.find('[data-test="o2-table-cell-state"]').exists()).toBe(false);
    });
  });

  // ── Row Selection ──────────────────────────────────────────

  describe("selection", () => {
    it("renders checkbox column when selection is multiple", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
        },
      });
      expect(wrapper.find('[data-test="o2-table-select-cell"]').exists()).toBe(true);
    });

    it("names the select-all and row checkboxes", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns(), selection: "multiple" },
      });
      const all = wrapper.find('[data-test="o2-table-select-all"] [role="checkbox"]');
      expect(all.attributes("aria-label")).toBe("Select all rows");
      const labels = wrapper
        .findAll('[data-test="o2-table-select-cell"] [role="checkbox"]')
        .map((c) => c.attributes("aria-label"));
      expect(labels).toEqual([
        "Select row 1, User 1",
        "Select row 2, User 2",
        "Select row 3, User 3",
      ]);
    });

    it("keeps rows that share a title apart by their position", () => {
      wrapper = mount(OTable, {
        props: {
          data: [
            { priority: 2, title: "Disk full" },
            { priority: 2, title: "Disk full" },
            { priority: 3, title: "CPU high" },
          ],
          columns: [
            { id: "priority", header: "Priority", accessorKey: "priority" },
            { id: "title", header: "Title", accessorKey: "title" },
          ],
          selection: "multiple",
        },
      });
      const labels = wrapper
        .findAll('[data-test="o2-table-select-cell"] [role="checkbox"]')
        .map((c) => c.attributes("aria-label"));
      expect(labels).toEqual([
        "Select row 1, Disk full",
        "Select row 2, Disk full",
        "Select row 3, CPU high",
      ]);
    });

    it("names a row by position alone when it has no text cell, never by a number cell", () => {
      wrapper = mount(OTable, {
        props: {
          data: [
            { priority: 4, title: "" },
            { priority: 4, title: "  " },
          ],
          columns: [
            { id: "priority", header: "Priority", accessorKey: "priority" },
            { id: "title", header: "Title", accessorKey: "title" },
          ],
          selection: "multiple",
        },
      });
      const labels = wrapper
        .findAll('[data-test="o2-table-select-cell"] [role="checkbox"]')
        .map((c) => c.attributes("aria-label"));
      expect(labels).toEqual(["Select row 1", "Select row 2"]);
    });

    it("does not render checkbox column when selection is none", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "none",
        },
      });
      expect(wrapper.find('[data-test="o2-table-select-cell"]').exists()).toBe(false);
    });

    it("hides the header select-all but keeps its cell when showSelectAll is false", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
          showSelectAll: false,
        },
      });
      const header = wrapper.find('[data-test="o2-table-th-select"]');
      // The cell stays so the body's selection gutter keeps its width; only the
      // checkbox goes.
      expect(header.exists()).toBe(true);
      expect(header.find('[data-test="o2-table-select-all"]').exists()).toBe(false);
    });

    it("renders the header select-all by default", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
        },
      });
      expect(
        wrapper
          .find('[data-test="o2-table-th-select"]')
          .find('[data-test="o2-table-select-all"]')
          .exists(),
      ).toBe(true);
    });

    it("emits update:selectedIds when a row checkbox is toggled", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
          onRowClick: vi.fn(),
        },
      });
      await wrapper.find('[data-test="o2-table-select-0"] button').trigger("click");
      expect(wrapper.emitted("update:selectedIds")?.[0][0]).toEqual(["1"]);
      expect(wrapper.emitted("row-click")).toBeFalsy();
    });

    it("toggles selection without a row-click when the select cell padding is clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
          onRowClick: vi.fn(),
        },
      });
      const cell = wrapper.findAll('[data-test="o2-table-select-cell"]')[1];
      await cell.trigger("click");
      expect(wrapper.emitted("update:selectedIds")?.[0][0]).toEqual(["2"]);
      await cell.trigger("click");
      expect(wrapper.emitted("update:selectedIds")?.[1][0]).toEqual([]);
      expect(wrapper.emitted("row-click")).toBeFalsy();
    });

    it("ignores select cell clicks on rows that are not selectable", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          selection: "multiple",
          isRowSelectable: (row: TestRow) => row.id !== 1,
          onRowClick: vi.fn(),
        },
      });
      await wrapper.findAll('[data-test="o2-table-select-cell"]')[0].trigger("click");
      expect(wrapper.emitted("update:selectedIds")).toBeFalsy();
      expect(wrapper.emitted("row-click")).toBeFalsy();
    });

    it("toggles all rows when the header select cell padding is clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          selection: "multiple",
        },
      });
      await wrapper.find('[data-test="o2-table-th-select"]').trigger("click");
      expect(wrapper.emitted("update:selectedIds")?.[0][0]).toEqual(["1", "2", "3"]);
    });
  });

  // ── Row Expansion ──────────────────────────────────────────

  describe("expansion", () => {
    it("renders expand button when expansion is enabled", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          expansion: "single",
        },
      });
      expect(wrapper.find('[data-test="o2-table-expand-cell"]').exists()).toBe(true);
    });

    it("does not render expand button when expansion is none", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          expansion: "none",
        },
      });
      expect(wrapper.find('[data-test="o2-table-expand-cell"]').exists()).toBe(false);
    });
  });

  // ── Empty State ────────────────────────────────────────────

  describe("empty state", () => {
    it("shows empty state when data is empty and not loading", () => {
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          loading: false,
        },
      });
      expect(wrapper.find('[data-test="o2-table-empty"]').exists()).toBe(true);
    });

    it("uses custom empty message when provided", () => {
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          emptyMessage: "Nothing here",
        },
      });
      expect(wrapper.find('[data-test="o2-table-empty"]').text()).toContain("Nothing here");
    });
  });

  // ── Loading State ──────────────────────────────────────────

  describe("loading state", () => {
    it("shows loading when loading is true and no rows", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          loading: true,
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      // OTableLoading renders a skeleton tbody with data-test="o2-table-skeleton-body"
      expect(wrapper.find('[data-test="o2-table-skeleton-body"]').exists()).toBe(true);
    });

    it("draws as many skeleton rows as skeletonRows asks for", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: { data: [], columns: makeColumns(), loading: true, skeletonRows: 2 },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      expect(wrapper.findAll('[data-test="o2-table-skeleton-body"] > tr')).toHaveLength(2);
    });

    it("shows loading overlay when loading is true with existing rows", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          loading: true,
        },
      });
      // When loading=true, heldLoading activates and the skeleton replaces the body
      // The outer <table> element is still rendered
      expect(wrapper.find('[data-test="o2-table"]').exists()).toBe(true);
    });
  });

  // ── Error State ────────────────────────────────────────────

  describe("error state", () => {
    it("shows error when error prop is set", () => {
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          error: "Failed to load data",
        },
      });
      expect(wrapper.find('[data-test="o2-table-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-error"]').text()).toContain("Failed to load data");
    });

    it("shows error instead of empty when both error and empty data", () => {
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          error: "API Error",
        },
      });
      expect(wrapper.find('[data-test="o2-table-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-empty"]').exists()).toBe(false);
    });

    it("emits retry from the error state's Retry, for client-side data too", async () => {
      wrapper = mount(OTable, {
        props: { data: [], columns: makeColumns(), error: "API Error", pagination: "client" },
      });
      await wrapper.find('[data-test="o2-table-error-retry-btn"]').trigger("click");
      expect(wrapper.emitted("retry")).toHaveLength(1);
    });
  });

  // ── Header over a non-row state ────────────────────────────

  describe("header over a non-row state", () => {
    const isPinned = (w: VueWrapper) =>
      w.find('[data-test="o2-table"]').classes().includes("sticky");

    it("pins the header-only table above the empty state", () => {
      wrapper = mount(OTable, { props: { data: [], columns: makeColumns() } });
      expect(wrapper.find('[data-test="o2-table-empty"]').exists()).toBe(true);
      expect(isPinned(wrapper)).toBe(true);
    });

    it("pins it above the error and no-access states too", async () => {
      wrapper = mount(OTable, { props: { data: [], columns: makeColumns(), error: "API Error" } });
      expect(isPinned(wrapper)).toBe(true);
      await wrapper.setProps({ error: null, forbidden: true });
      expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(true);
      expect(isPinned(wrapper)).toBe(true);
    });

    it("shows the generic no-access state when no app state is provided", () => {
      wrapper = mount(OTable, { props: { data: [], columns: makeColumns(), forbidden: true } });
      const forbidden = wrapper.find('[data-test="o2-table-forbidden"]');
      expect(forbidden.findComponent({ name: "OEmptyState" }).props("preset")).toBe("no-access");
    });

    it("renders the app's no-access state with the table's resource when one is provided", () => {
      const AppLock = defineComponent({
        props: { resource: { type: String, default: undefined } },
        setup: (props) => () => h("div", { "data-test": "app-lock" }, props.resource ?? "none"),
      });
      wrapper = mount(OTable, {
        props: { data: [], columns: makeColumns(), forbidden: true, forbiddenResource: "alerts" },
        global: { provide: { [TABLE_FORBIDDEN_STATE_KEY as symbol]: AppLock } },
      });
      const forbidden = wrapper.find('[data-test="o2-table-forbidden"]');
      expect(forbidden.find('[data-test="app-lock"]').text()).toBe("alerts");
      expect(forbidden.findComponent({ name: "OEmptyState" }).exists()).toBe(false);
    });

    it("names the missing features instead of the no-access copy for a license denial", async () => {
      wrapper = mount(OTable, { props: { data: [], columns: makeColumns(), forbidden: true } });
      expect(wrapper.find('[data-test="o2-table-license-denied"]').exists()).toBe(false);
      await wrapper.setProps({ forbidden: ["dashboards"] });
      const denied = wrapper.find('[data-test="o2-table-license-denied"]');
      expect(denied.exists()).toBe(true);
      expect(denied.text()).toContain("dashboards");
    });

    it("leaves pinning to the <thead> while rows show", () => {
      wrapper = mount(OTable, { props: { data: makeRows(5), columns: makeColumns() } });
      expect(isPinned(wrapper)).toBe(false);
    });

    it("stays unpinned when the header is not sticky or not shown", async () => {
      wrapper = mount(OTable, { props: { data: [], columns: makeColumns(), stickyHeader: false } });
      expect(isPinned(wrapper)).toBe(false);
      await wrapper.setProps({ stickyHeader: true, showHeader: false });
      expect(isPinned(wrapper)).toBe(false);
    });
  });

  // ── Column Features ────────────────────────────────────────

  describe("column features", () => {
    it("applies align class from column meta", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id", meta: { align: "center" } },
        { id: "name", header: "Name", accessorKey: "name", meta: { align: "right" } },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: cols },
      });

      const idCell = wrapper.find('[data-test="o2-table-cell-id"]');
      expect(idCell.classes()).toContain("text-center");

      const nameCell = wrapper.find('[data-test="o2-table-cell-name"]');
      expect(nameCell.classes()).toContain("text-right");
    });
  });

  // ── Row Events ─────────────────────────────────────────────

  describe("row events", () => {
    it("emits row-click when a row is clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
        },
      });
      const row = wrapper.find('[data-test="o2-table-row-0"]');
      await row.trigger("click");
      expect(wrapper.emitted("row-click")).toBeTruthy();
      expect(wrapper.emitted("row-click")?.[0][0]).toEqual(expect.objectContaining({ id: 1 }));
    });

    it("emits row-dblclick when a row is double-clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
        },
      });
      const row = wrapper.find('[data-test="o2-table-row-0"]');
      await row.trigger("dblclick");
      expect(wrapper.emitted("row-dblclick")).toBeTruthy();
    });

    it("emits cell-click when a cell is clicked", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
        },
      });
      const cell = wrapper.find('[data-test="o2-table-cell-id"]');
      await cell.trigger("click");
      expect(wrapper.emitted("cell-click")).toBeTruthy();
    });
  });

  // ── Custom Cell Slots ──────────────────────────────────────

  describe("cell slots", () => {
    it("renders custom cell content via slot", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(1),
          columns: [...makeColumns().slice(0, 1), { id: "actions", header: "", isAction: true }],
        },
        slots: {
          "cell-actions": `<span data-test="custom-action">Edit</span>`,
        },
      });
      expect(wrapper.find('[data-test="custom-action"]').exists()).toBe(true);
    });

    it("a custom actions slot wins over rowActions", () => {
      const columns = [...makeColumns().slice(0, 1), { id: "actions", header: "", isAction: true }];
      const rowActions = [{ id: "edit", label: raw("Edit"), icon: "edit", onSelect: vi.fn() }];
      const drawn = mount(OTable, { props: { data: makeRows(1), columns, rowActions } as any });
      expect(drawn.find('[data-row-action="edit"]').exists()).toBe(true);
      drawn.unmount();

      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns, rowActions } as any,
        slots: { "cell-actions": `<span data-test="custom-action">Edit</span>` },
      });
      expect(wrapper.find('[data-test="custom-action"]').exists()).toBe(true);
      expect(wrapper.find('[data-row-action="edit"]').exists()).toBe(false);
    });

    it("sizes the actions column by the declared actions and lets a slot replace named rows", () => {
      const columns = [...makeColumns().slice(0, 1), { id: "actions", header: "", isAction: true }];
      const one = (id: string, visible?: (row: TestRow) => boolean) => ({
        id,
        label: raw(id),
        icon: "edit",
        onSelect: vi.fn(),
        visible,
      });
      const widthOf = (rowActions: unknown[], rows = 2) => {
        const table = mount(OTable, {
          props: { data: makeRows(rows), columns, rowActions, loading: rows === 0 } as any,
        });
        const width = (table.vm.$ as any).setupState.table.getColumn("actions").getSize();
        table.unmount();
        return width;
      };
      const odd = (row: TestRow) => row.id % 2 === 1;
      const even = (row: TestRow) => row.id % 2 === 0;
      const exclusive = [one("edit"), one("block", odd), one("revoke", even)];
      const all = widthOf([one("edit"), one("block"), one("revoke")]);
      // Loading and loaded share one width, whatever each row shows, so data columns never move.
      expect([widthOf(exclusive, 0), widthOf(exclusive)]).toEqual([all, all]);
      expect(widthOf([one("edit"), one("delete")])).toBeLessThan(all);
      expect(widthOf([one("edit"), one("a"), one("b"), one("c"), one("delete")])).toBe(all);

      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns,
          rowActions: [one("edit")],
          rowActionsSlot: odd,
          rowActionsMoreDataTest: "users-row-more",
        } as any,
        slots: { "row-actions": `<span data-test="managed">Managed</span>` },
      });
      const cells = wrapper.findAll('[data-test="o2-table-cell-actions"]');
      expect(cells.map((c) => c.find('[data-test="managed"]').exists())).toEqual([true, false]);
      expect(cells.map((c) => c.find('[data-row-action="edit"]').exists())).toEqual([false, true]);
    });

    it("a link column opens the item and does not fire row-click", async () => {
      const open = vi.fn();
      const columns = makeColumns();
      columns[1].meta = { link: (row: TestRow) => (row.id === 1 ? () => open(row.id) : undefined) };
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns },
        attrs: { "data-test": "users-table" },
      });

      const links = wrapper.findAll('[data-test="users-table-name-link"]');
      expect(links.map((l) => l.element.tagName)).toEqual(["BUTTON"]);
      expect(wrapper.findAll('[data-test="o2-table-cell-name"]')[1].text()).toBe("User 2");
      await links[0].trigger("click");
      expect(open).toHaveBeenCalledWith(1);
      expect(wrapper.emitted("row-click")).toBeUndefined();
    });
  });

  // ── Cut-off cell tooltip ──────────────────────────────

  describe("cut-off cell tooltip", () => {
    // jsdom has no layout, so a test sets the two widths the cut-off check compares.
    const setWidths = (el: Element, scrollWidth: number, clientWidth: number) => {
      Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
      Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
    };
    const bubbles = () => document.body.querySelectorAll('[data-test="o-tooltip-content"]');
    const hoverPastDelay = async (cell: Element) => {
      cell.dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(700);
      await nextTick();
      await nextTick();
    };
    const nameSlot = (inner: string) => ({
      "cell-name": `<template #cell-name="{ row }">${inner}</template>`,
    });

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("shows the full value in one shared tooltip after hovering a cut cell", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.findAll('[data-test="o2-table-cell-email"]')[0].element;
      setWidths(cell, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(1);
      expect(bubbles()[0].textContent).toContain("user1@example.com");
    });

    it("opens and closes the tooltip without re-rendering the table body", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.findAll('[data-test="o2-table-cell-email"]')[0].element;
      setWidths(cell, 400, 120);
      const body = wrapper.findComponent(OTableBody).vm.$;
      const renderedBody = body.subTree;

      await hoverPastDelay(cell);
      expect(bubbles()).toHaveLength(1);
      expect(body.subTree).toBe(renderedBody);

      cell.dispatchEvent(new MouseEvent("mouseleave"));
      for (let i = 0; i < 4; i++) await nextTick();
      expect(bubbles()).toHaveLength(0);
      expect(body.subTree).toBe(renderedBody);
    });

    it("opens nothing when the cell's text fits", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 120, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("never shows a cut cell in a column that opts out, as a secret column does", async () => {
      const columns = makeColumns().map((c) =>
        c.id === "email" ? { ...c, meta: { cellOverflowTooltip: false } } : c,
      );
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("never shows a cut cell when the whole table turns the tooltip off", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns(), cellOverflowTooltip: false },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("closes an open tooltip when the table turns the tooltip off", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);
      await hoverPastDelay(cell);
      expect(bubbles()).toHaveLength(1);

      await wrapper.setProps({ cellOverflowTooltip: false });
      // reka removes a closed bubble a few ticks after `open` turns false.
      for (let i = 0; i < 4; i++) await nextTick();

      expect(bubbles()).toHaveLength(0);
    });

    it("measures the slot wrapper for custom cell content", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<b>{{ row.name }}</b>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()[0]?.textContent).toContain("User 1");
    });

    it("leaves cut text alone when it already carries its own title", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<span :title="row.name">{{ row.name }}</span>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("still shows cut text when the cell's only other title is a text-less copy button", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<span>{{ row.name }}</span><button title="Copy"></button>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()[0]?.textContent).toContain("User 1");
    });

    it("never shows text from inside an element marked off, as a secret is", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<span data-o-tooltip-off="">{{ row.name }}</span>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("shows the cut wrapper's text when an overflow-only tooltip inside it is not cut itself", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<span data-o-tooltip-trigger="overflow">{{ row.name }}</span>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()[0]?.textContent).toContain("User 1");
    });

    it("opens nothing when the cut cell has no text, such as an icon", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: nameSlot(`<i class="icon"></i>`),
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-name"]').element;
      setWidths(cell.querySelector("[data-o2-cell-clip]")!, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()).toHaveLength(0);
    });

    it("opens below the cell when the cell's hover toolbar sits above it", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: { "cell-hover-actions": `<span class="hover-act">A</span>` },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);

      await hoverPastDelay(cell);

      expect(document.querySelector(".hover-act")).not.toBeNull();
      expect(bubbles()[0]?.getAttribute("data-side")).toBe("bottom");
    });

    it("opens above the cell when there is no hover toolbar", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);

      await hoverPastDelay(cell);

      expect(bubbles()[0]?.getAttribute("data-side")).toBe("top");
    });

    it("closes the tooltip when the pointer leaves the cell", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);
      await hoverPastDelay(cell);
      expect(bubbles()).toHaveLength(1);

      cell.dispatchEvent(new MouseEvent("mouseleave"));
      // reka removes a closed bubble a few ticks after `open` turns false.
      for (let i = 0; i < 4; i++) await nextTick();

      expect(bubbles()).toHaveLength(0);
    });

    it("closes the tooltip when the table scrolls", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      const cell = wrapper.find('[data-test="o2-table-cell-email"]').element;
      setWidths(cell, 400, 120);
      await hoverPastDelay(cell);
      expect(bubbles()).toHaveLength(1);

      await wrapper.find('[data-test="o2-table-scroll-container"]').trigger("scroll");
      await nextTick();

      expect(bubbles()).toHaveLength(0);
    });
  });

  describe("cut-off header text", () => {
    const setWidths = (el: Element, scrollWidth: number, clientWidth: number) => {
      Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth });
      Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
    };
    const bubbles = () => document.body.querySelectorAll('[data-test="o-tooltip-content"]');
    const hoverPastDelay = async (el: Element) => {
      el.dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(700);
      await nextTick();
      await nextTick();
    };
    const withHelp = (subLabel?: string) =>
      makeColumns().map((c) =>
        c.id === "email"
          ? {
              ...c,
              // Without row reorder, only a sortable header draws its sub-label.
              sortable: !!subLabel,
              meta: {
                headerTooltip: raw("Where we send alerts"),
                ...(subLabel ? { headerSubLabel: raw(subLabel) } : {}),
              },
            }
          : c,
      );
    const th = () => wrapper.find('[data-test="o2-table-th-email"]').element;
    const label = () => th().querySelector("[data-o2-th-label]")!;

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("shows a cut column name in a cut-only tooltip instead of an always-on title", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });
      expect(label().getAttribute("title")).toBeNull();
      expect(label().getAttribute("data-o-tooltip-trigger")).toBe("overflow");

      setWidths(label(), 400, 120);
      await hoverPastDelay(label());

      expect(bubbles()).toHaveLength(1);
      expect(bubbles()[0].textContent).toContain("Email");
    });

    it("opens nothing on a column name that fits", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        attachTo: document.body,
      });

      await hoverPastDelay(label());

      expect(bubbles()).toHaveLength(0);
    });

    it("starts the help bubble with a cut name, so only one bubble opens", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: withHelp() },
        attachTo: document.body,
      });
      expect(label().hasAttribute("data-o-tooltip-off")).toBe(true);
      setWidths(label(), 400, 120);

      await hoverPastDelay(th());

      expect(bubbles()).toHaveLength(1);
      const name = bubbles()[0].querySelector('[data-test="o2-table-th-tooltip-name"]');
      expect(name?.textContent).toBe("Email");
      expect(bubbles()[0].textContent).toContain("Where we send alerts");
    });

    it("leaves the help bubble unchanged when the name fits", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: withHelp() },
        attachTo: document.body,
      });

      await hoverPastDelay(th());

      expect(bubbles()).toHaveLength(1);
      expect(bubbles()[0].querySelector('[data-test="o2-table-th-tooltip-name"]')).toBeNull();
      expect(bubbles()[0].textContent).toContain("Where we send alerts");
      expect(bubbles()[0].textContent).not.toContain("Email");
    });

    it("adds a cut sub-label under the name in the help bubble", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: withHelp("delivery address") },
        attachTo: document.body,
      });
      setWidths(th().querySelector("[data-o2-th-sublabel]")!, 400, 120);

      await hoverPastDelay(th());

      expect(
        bubbles()[0].querySelector('[data-test="o2-table-th-tooltip-name"]')?.textContent,
      ).toBe("Email");
      expect(
        bubbles()[0].querySelector('[data-test="o2-table-th-tooltip-sublabel"]')?.textContent,
      ).toBe("delivery address");
    });
  });

  // ── Cell hover-action overlay ─────────────────────────

  describe("cell hover actions", () => {
    it("teleports one cell-hover-actions toolbar, only for the hovered cell", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: makeColumns() },
        slots: {
          "cell-hover-actions": `<span class="hover-act" :data-active="active">A</span>`,
        },
      });

      // The toolbar floats clear of the hovered row, so it lives in <body> and exists
      // only while a cell is hovered — never one overlay per cell.
      const toolbars = () =>
        document.querySelectorAll('[data-test^="o2-table-cell-hover-actions-"]');
      expect(toolbars().length).toBe(0);

      await wrapper.find('[data-test="o2-table-cell-id"]').trigger("mouseenter");
      vi.advanceTimersByTime(250);
      await nextTick();
      expect(toolbars().length).toBe(1);
      expect(document.querySelectorAll('.hover-act[data-active="true"]').length).toBe(1);

      await wrapper.find('[data-test="o2-table-cell-id"]').trigger("mouseleave");
      vi.advanceTimersByTime(200);
      await nextTick();
      expect(toolbars().length).toBe(0);
      vi.useRealTimers();
    });

    it("stays hidden on cells where the slot renders nothing", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns() },
        slots: {
          "cell-hover-actions": `<span v-if="column.id === 'name'" class="hover-act">A</span>`,
        },
      });

      // Hovering the 'id' cell yields only a v-if comment — no empty box should float.
      await wrapper.find('[data-test="o2-table-cell-id"]').trigger("mouseenter");
      vi.advanceTimersByTime(250);
      await nextTick();
      expect(document.querySelectorAll('[data-test^="o2-table-cell-hover-actions-"]').length).toBe(
        0,
      );

      await wrapper.find('[data-test="o2-table-cell-name"]').trigger("mouseenter");
      vi.advanceTimersByTime(250);
      await nextTick();
      expect(document.querySelectorAll('[data-test^="o2-table-cell-hover-actions-"]').length).toBe(
        1,
      );
      vi.useRealTimers();
    });

    it("does not collide with a per-column '#cell-actions' slot (id: 'actions')", () => {
      // A column with id 'actions' renders its cell content via #cell-actions;
      // the hover overlay must not hijack that slot name.
      wrapper = mount(OTable, {
        props: {
          data: makeRows(1),
          columns: [...makeColumns().slice(0, 1), { id: "actions", header: "", isAction: true }],
        },
        slots: {
          "cell-actions": `<span data-test="col-actions">Edit</span>`,
        },
      });
      expect(wrapper.find('[data-test="col-actions"]').exists()).toBe(true);
      expect(document.querySelectorAll('[data-test^="o2-table-cell-hover-actions-"]').length).toBe(
        0,
      );
    });

    describe("placement", () => {
      const realRect = Element.prototype.getBoundingClientRect;

      // The td, the thead and the toolbar are the only rects the placement reads.
      function stubRects(cellTop: number, cellBottom: number, headerBottom: number) {
        Element.prototype.getBoundingClientRect = function () {
          const el = this as HTMLElement;
          if (el.tagName === "THEAD") {
            return { top: 0, bottom: headerBottom, height: headerBottom } as DOMRect;
          }
          if (el.classList?.contains("o2-table-cell-hover-actions")) {
            return { top: 0, bottom: 34, left: 0, right: 120, width: 120, height: 34 } as DOMRect;
          }
          if (el.tagName === "TD") {
            return {
              top: cellTop,
              bottom: cellBottom,
              left: 100,
              right: 300,
              width: 200,
              height: cellBottom - cellTop,
            } as DOMRect;
          }
          return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
        } as any;
      }

      async function hoverCell(
        cellTop: number,
        cellBottom: number,
        headerBottom: number,
        clientX: number,
      ) {
        stubRects(cellTop, cellBottom, headerBottom);
        wrapper = mount(OTable, {
          props: { data: makeRows(3), columns: makeColumns() },
          slots: { "cell-hover-actions": `<span class="hover-act">A</span>` },
        });
        vi.useFakeTimers();
        await wrapper
          .find('[data-test="o2-table-cell-id"]')
          .trigger("mouseenter", { clientX, clientY: 999 });
        vi.advanceTimersByTime(150);
        vi.useRealTimers();
        await nextTick();
        await nextTick();
        await nextTick();
        return document.querySelector('[data-test^="o2-table-cell-hover-actions-"]') as HTMLElement;
      }

      const arrowOf = (bar: HTMLElement) =>
        bar.querySelector('[data-test^="o2-table-cell-hover-arrow-"]') as HTMLElement;

      beforeEach(() => {
        Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
      });

      afterEach(() => {
        Element.prototype.getBoundingClientRect = realRect;
        document.querySelectorAll(".o2-table-cell-hover-actions").forEach((n) => n.remove());
      });

      it("anchors to the row's top edge, not the pointer, and points the arrow down", async () => {
        const bar = await hoverCell(300, 324, 40, 200);
        // clientY was 999 — a pointer-anchored toolbar would have landed there.
        expect(bar.style.top).toBe("300px");
        expect(bar.style.transform).toBe("translate(-50%, -100%)");
        expect(arrowOf(bar).className).toContain("-bottom-1");
      });

      it("flips below the row when the toolbar would cover the sticky header", async () => {
        const bar = await hoverCell(50, 74, 40, 200);
        expect(bar.style.top).toBe("74px");
        expect(bar.style.transform).toBe("translate(-50%, 0)");
        expect(arrowOf(bar).className).toContain("-top-1");
      });

      it("clamps the toolbar to the window but keeps the arrow over the pointer", async () => {
        const bar = await hoverCell(300, 324, 40, 795);
        // Half-width is 60, so the centre can go no further than 800 - 60.
        expect(bar.style.left).toBe("740px");
        // Pointer 795 sits 115px into a 120px bar; the arrow stops 10px short of the corner.
        expect(arrowOf(bar).style.left).toBe("110px");
      });

      it("centres the arrow and clips it to the half outside the bar", async () => {
        const bar = await hoverCell(300, 324, 40, 400);
        expect(bar.style.left).toBe("400px");
        // `left` is the arrow's centre (`-ms-1`); unclipped, the rotated square's
        // upper half notches any filled control in the bar (the AI chip).
        expect(arrowOf(bar).style.left).toBe("60px");
        expect(arrowOf(bar).className).toContain("-ms-1");
        expect(arrowOf(bar).className).toContain("[clip-path:polygon(0_100%");
      });
    });
  });

  // ── Dense / Bordered / Striped ─────────────────────────────

  describe("display variants", () => {
    it("uses dense row height when dense is true", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          dense: true,
        },
      });
      // dense mode sets row height to 2.25rem via CSS variable on the table
      const tableEl = wrapper.find('[data-test="o2-table"]');
      expect(tableEl.attributes("style")).toContain("2.25rem");
    });

    it("uses the compact row token and unpadded cells when compact is true", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns(), compact: true },
      });
      const tableEl = wrapper.find('[data-test="o2-table"]');
      expect(tableEl.attributes("style")).toContain("var(--table-row-height-compact, 1.5625rem)");
      const cell = wrapper.find('td[data-test^="o2-table-cell-"]');
      expect(cell.classes()).toContain("px-0");
      expect(cell.classes()).not.toContain("px-2");
      expect(wrapper.find('th[data-test^="o2-table-th-"]').classes()).toContain("h-6");
    });

    it("keeps padded cells and the default header height without compact", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
      });
      expect(wrapper.find('td[data-test^="o2-table-cell-"]').classes()).toContain("px-2");
      expect(wrapper.find('th[data-test^="o2-table-th-"]').classes()).toContain("h-8");
    });

    it("draws the pager hairline by default and drops it with paginationBordered false", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns(), pageSize: 2 },
      });
      const pager = () => wrapper.find('[data-test="o2-table-pagination-bottom"]');
      expect(pager().classes()).toContain("border-t");

      await wrapper.setProps({ paginationBordered: false });
      expect(pager().classes()).not.toContain("border-t");
    });
  });

  // ── Pagination: none ───────────────────────────────────────

  describe("pagination: none", () => {
    it("does not render pagination footer", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          pagination: "none",
        },
      });
      expect(wrapper.find('[data-test="o2-table-pagination-bottom"]').exists()).toBe(false);
    });
  });

  // ── Exposed API ────────────────────────────────────────────

  describe("exposed API", () => {
    it("exposes the TanStack table instance", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      const vm = wrapper.vm as any;
      expect(vm.table).toBeDefined();
    });

    it("exposes toggleAllRows for selection", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          selection: "multiple",
        },
      });
      const vm = wrapper.vm as any;
      expect(typeof vm.toggleAllRows).toBe("function");
      expect(typeof vm.clearSelection).toBe("function");
    });

    it("exposes getRows returning all visible rows", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      const vm = wrapper.vm as any;
      expect(typeof vm.getRows).toBe("function");
      const rows = vm.getRows();
      expect(rows).toHaveLength(5);
      expect(rows[0]).toEqual(expect.objectContaining({ id: 1 }));
    });
  });

  // ── Virtual Scroll ──────────────────────────────────────────

  describe("virtual scroll", () => {
    it("renders rows when virtual scroll is enabled", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(100),
          columns: makeColumns(),
          virtualScroll: true,
          maxHeight: 400,
        },
      });
      // Virtual scroll still renders visible rows
      expect(wrapper.find('[data-test="o2-table"]').exists()).toBe(true);
    });

    it("renders correctly with virtual scroll and small dataset", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          virtualScroll: true,
          maxHeight: 400,
        },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });

    // Variable-height virtual rows can't be asserted in jsdom: with no real
    // scroll-element size the virtualizer returns 0 virtual items, so the
    // branch carrying the measurement wiring never renders.
  });

  describe("windowed row model with row expansion", { timeout: 15000 }, () => {
    // jsdom has no layout: a zero-height viewport yields no virtual rows, and the body then renders every row.
    beforeEach(() => {
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        return new DOMRect(0, 0, 600, this.hasAttribute("data-index") ? 54 : 400);
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    // Just past the 200-row fallback window, so windowing is observable without mounting thousands.
    const ROWS = 210;
    const mountWindowed = (extra: Record<string, unknown>) =>
      mount(OTable, {
        props: {
          data: makeRows(ROWS),
          columns: makeColumns().slice(0, 2),
          virtualScroll: true,
          windowRowModel: true,
          pagination: "none",
          sorting: "server",
          expansion: "multiple",
          rowKey: (row: TestRow) => String(row.id),
          overscan: 5,
          ...extra,
        },
        slots: { expansion: "<div data-test='detail'>detail</div>" },
      });
    const rowModelSize = (w: VueWrapper) => (w.vm as any).table.getRowModel().rows.length as number;

    it("keeps the row model windowed when expanded rows are measured", () => {
      wrapper = mountWindowed({ measureExpandedRows: true });
      expect(rowModelSize(wrapper)).toBeLessThan(ROWS);
    });

    it("still builds every row for an expandable table that does not opt in", () => {
      wrapper = mountWindowed({});
      expect(rowModelSize(wrapper)).toBe(ROWS);
    });

    it("counts every row in the footer while the row model is windowed", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(ROWS),
          columns: makeColumns().slice(0, 2),
          virtualScroll: true,
          windowRowModel: true,
          overscan: 5,
          pagination: "none",
          sorting: "server",
        },
        slots: {
          "pagination-bar": `<template #pagination-bar="s"><span data-test="total-rows">{{ s.totalRows }}</span></template>`,
        },
      });
      await nextTick();
      expect(rowModelSize(wrapper)).toBeLessThan(ROWS);
      expect(wrapper.find('[data-test="total-rows"]').text()).toBe(String(ROWS));
    });

    it("never windows a tree", () => {
      wrapper = mountWindowed({ measureExpandedRows: true, expansion: "tree" });
      expect(rowModelSize(wrapper)).toBe(ROWS);
    });

    it("marks the detail row so the virtualizer can measure it with its data row", async () => {
      wrapper = mountWindowed({ measureExpandedRows: true });
      await wrapper.find('[data-test="o2-table-expand-0"]').trigger("click");
      await nextTick();
      const detail = wrapper.find("[data-row-expansion]");
      expect(detail.attributes("data-test")).toBe("o2-table-expanded-row-0");
      expect(detail.element.previousElementSibling?.getAttribute("data-test")).toBe(
        "o2-table-row-0",
      );
    });
  });

  describe("rows drawn beyond the visible window", { timeout: 15000 }, () => {
    beforeEach(() => {
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        return new DOMRect(0, 0, 600, this.hasAttribute("data-index") ? 54 : 400);
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    // A 400 px box shows 8 rows of 54 px; at the top only the rows below it are spare.
    it.each([
      ["a list over 100 rows draws 20 spare rows", 101, {}, 20, 40],
      ["a list of 100 rows is drawn whole, so find-in-page reaches every row", 100, {}, 100, 100],
      [
        "expandable rows that are not measured keep the wide margin",
        150,
        { expansion: "multiple" },
        101,
        125,
      ],
      [
        "expandable rows that are measured draw 20 spare rows",
        150,
        { expansion: "multiple", measureExpandedRows: true },
        20,
        40,
      ],
      ["an explicit overscan wins", 150, { overscan: 5 }, 5, 19],
    ])("%s", async (_name, count, extra, atLeast, atMost) => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(count),
          columns: makeColumns().slice(0, 1),
          virtualScroll: true,
          pagination: "none",
          ...extra,
        },
        slots: { expansion: "<div>detail</div>" },
      });
      await nextTick();
      const drawn = wrapper.findAll(`tbody tr[data-test^="o2-table-row-"]`).length;
      expect(drawn).toBeGreaterThanOrEqual(atLeast);
      expect(drawn).toBeLessThanOrEqual(atMost);
    });
  });

  // ── Column Management ──────────────────────────────────────

  describe("bounded elastic (fillRemaining) column width", () => {
    // A scrolling table sizes columns to max-content, so without a clamp the
    // filler stretches to its longest value instead of taking the leftover.
    const longValue = "x".repeat(4000);
    // Built, not written literally: a bare `var(--header-x-size)` in source
    // trips scripts/check-css-tokens.mjs (no static `--header-x-size:` decl).
    const sizeVar = (id: string) => `var(--header-${id}-size)`;

    function mountElastic(
      props: Record<string, unknown> = {},
      fillMeta: Record<string, unknown> = { autoWidth: true, fillRemaining: true },
    ) {
      const cols: OTableColumnDef<any>[] = [
        { id: "ts", header: "Timestamp", accessorKey: "ts", size: 236 },
        {
          id: "body",
          header: "Body",
          accessorKey: "body",
          size: 800,
          minSize: 800,
          meta: fillMeta,
        },
      ];
      return mount(OTable, {
        props: {
          data: [{ ts: "2026-07-31 10:00:00.000", body: longValue }],
          columns: cols,
          horizontalScroll: true,
          ...props,
        },
      });
    }

    it("should clamp the elastic column to the leftover width when scrolling", () => {
      wrapper = mountElastic();
      const cell = wrapper.find('[data-test="o2-table-cell-body"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style")).toContain("max-width: 0");
      expect(cell.attributes("style")).toContain("min-width: 800px");
      expect(cell.classes()).toContain("text-ellipsis");
      expect(cell.classes()).toContain("overflow-hidden");
    });

    it("should clamp the elastic header in step with its cells", () => {
      wrapper = mountElastic();
      const th = wrapper.find('[data-test="o2-table-th-body"]');
      expect(th.exists()).toBe(true);
      expect(th.attributes("style")).toContain("max-width: 0");
    });

    it("should pin sized columns beside it, since the table loses min-w-max", () => {
      wrapper = mountElastic();
      const cell = wrapper.find('[data-test="o2-table-cell-ts"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style")).not.toContain("max-width: 0");
      expect(cell.attributes("style")).toContain(`min-width: ${sizeVar("ts")}`);
    });

    // Regression: once another field is selected `body` becomes an ordinary
    // sized column, and nothing capped those — its own text stretched it to
    // ~3000px and dragged the row into horizontal scroll.
    it("should pin a long-valued sized column at its size instead of its content", () => {
      wrapper = mountElastic({
        columns: [
          { id: "ts", header: "Timestamp", accessorKey: "ts", size: 236 },
          // no longer last, so it is sized — and its value is enormous
          { id: "body", header: "Body", accessorKey: "body", size: 800 },
          {
            id: "level",
            header: "Level",
            accessorKey: "level",
            size: 150,
            minSize: 150,
            meta: { autoWidth: true, fillRemaining: true },
          },
        ],
        data: [{ ts: "2026-07-31 10:00:00.000", body: longValue, level: "INFO" }],
      });
      const cell = wrapper.find('[data-test="o2-table-cell-body"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style")).toContain(`width: ${sizeVar("body")}`);
      expect(cell.attributes("style")).toContain(`min-width: ${sizeVar("body")}`);
      expect(cell.attributes("style")).toContain(`max-width: ${sizeVar("body")}`);
      expect(cell.classes()).toContain("text-ellipsis");
      const th = wrapper.find('[data-test="o2-table-th-body"]');
      expect(th.attributes("style")).toContain(`max-width: ${sizeVar("body")}`);
    });

    it("should size the table to the container rather than max-content", () => {
      wrapper = mountElastic();
      const table = wrapper.find("table");
      expect(table.classes()).toContain("w-full");
      expect(table.classes()).not.toContain("min-w-max");
    });

    it("should leave a plain autoWidth column content-sized and scrolling", () => {
      wrapper = mountElastic({}, { autoWidth: true });
      const cell = wrapper.find('[data-test="o2-table-cell-body"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style") ?? "").not.toContain("max-width: 0");
      expect(wrapper.find("table").classes()).toContain("min-w-max");
    });

    it("should release the clamp while wrapping so the text can reflow", () => {
      wrapper = mountElastic({ wrap: true });
      const cell = wrapper.find('[data-test="o2-table-cell-body"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style") ?? "").not.toContain("max-width: 0");
      expect(cell.classes()).toContain("whitespace-normal");
    });

    it("should leave non-scrolling tables to the container-bounded layout", () => {
      wrapper = mountElastic({ horizontalScroll: false });
      const cell = wrapper.find('[data-test="o2-table-cell-body"]');
      expect(cell.exists()).toBe(true);
      expect(cell.attributes("style") ?? "").not.toContain("max-width: 0");
    });
  });

  describe("column resize", () => {
    it("shows resize handle on resizable columns", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id", resizable: true },
        { id: "name", header: "Name", accessorKey: "name" },
      ];
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: cols,
          enableColumnResize: true,
        },
      });
      expect(wrapper.find(".resizer").exists()).toBe(true);
    });

    it("does not show resize handles when column resize is disabled", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableColumnResize: false,
        },
      });
      expect(wrapper.find(".resizer").exists()).toBe(false);
    });
  });

  describe("column reorder", () => {
    it("renders drag wrapper when column reorder is enabled", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableColumnReorder: true,
        },
      });
      // vuedraggable adds a draggable wrapper
      expect(wrapper.find('[data-test="o2-table-header"]').exists()).toBe(true);
    });
  });

  describe("column visibility", () => {
    it("hides columns specified in columnVisibility", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          columnVisibility: { email: false },
        },
      });
      // Email column header should not be rendered
      expect(wrapper.find('[data-test="o2-table-th-email"]').exists()).toBe(false);
    });

    it("shows columns by default when no visibility specified", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
      });
      expect(wrapper.find('[data-test="o2-table-th-email"]').exists()).toBe(true);
    });
  });

  describe("column close", () => {
    it("renders a close button only for meta.closable columns and emits close-column", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: [
            { id: "id", header: "ID", accessorKey: "id" },
            {
              id: "name",
              header: "Name",
              accessorKey: "name",
              meta: { closable: true },
            },
          ] as OTableColumnDef<TestRow>[],
        },
      });
      // Only the closable column gets a remove button
      expect(wrapper.find('[data-test="o2-table-th-remove-name-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-th-remove-id-btn"]').exists()).toBe(false);

      await wrapper.find('[data-test="o2-table-th-remove-name-btn"]').trigger("click");
      const ev = wrapper.emitted("close-column");
      expect(ev).toBeTruthy();
      expect((ev![0][0] as OTableColumnDef).id).toBe("name");
    });
  });

  describe("column pinning", () => {
    it("pins left-pinned columns", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id", pinned: "left" },
        { id: "name", header: "Name", accessorKey: "name" },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: cols },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });

    it("auto-pins isAction columns to right", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id" },
        { id: "actions", header: "", isAction: true },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: cols },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });

    it("switches a pinned cell's background instantly, in step with its row", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id" },
        { id: "actions", header: "", isAction: true },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: cols, selection: "multiple", selectedIds: ["2"] },
      });
      const pinnedCell = (row: number) =>
        wrapper.find(`[data-test="o2-table-row-${row}"] [data-test="o2-table-cell-actions"]`);
      expect(pinnedCell(0).classes()).toContain("group-hover/row:bg-table-row-hover-bg");
      expect(pinnedCell(1).classes()).toContain("bg-table-row-selected-bg");
      for (const row of [0, 1]) {
        const motion = pinnedCell(row)
          .classes()
          .filter((c) => /(^|:)(transition|duration-)/.test(c));
        expect(motion).toEqual([]);
      }
    });

    it("paints a pinned cell with its row's active, striped and keyboard-focus backgrounds", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id" },
        { id: "actions", header: "", isAction: true },
      ];
      wrapper = mount(OTable, {
        props: {
          data: makeRows(4),
          columns: cols,
          striped: true,
          activeRowIndex: 2,
          onRowClick: vi.fn(),
        },
      });
      const pinnedCell = (row: number) =>
        wrapper
          .find(`[data-test="o2-table-row-${row}"] [data-test="o2-table-cell-actions"]`)
          .classes();
      expect(pinnedCell(2)).toContain("bg-table-row-selected-bg");
      expect(pinnedCell(2)).not.toContain("group-hover/row:bg-table-row-hover-bg");
      expect(pinnedCell(1)).toContain("bg-table-row-striped-bg");
      expect(pinnedCell(1)).not.toContain("bg-table-cell-bg");
      expect(pinnedCell(0)).toContain("bg-table-cell-bg");
      expect(pinnedCell(0)).toContain("group-focus-visible/row:bg-table-row-hover-bg");
    });

    it("leaves keyboard-focus fill off a pinned cell whose row cannot take focus", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        { id: "id", header: "ID", accessorKey: "id" },
        { id: "actions", header: "", isAction: true },
      ];
      wrapper = mount(OTable, { props: { data: makeRows(2), columns: cols } });
      const pinned = wrapper.find(
        '[data-test="o2-table-row-0"] [data-test="o2-table-cell-actions"]',
      );
      expect(pinned.classes()).not.toContain("group-focus-visible/row:bg-table-row-hover-bg");
    });
  });

  // ── Highlighting ────────────────────────────────────────────

  describe("highlighting", () => {
    it("renders highlighted text in cells", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          highlightText: "User",
        },
      });
      // Cells containing "User" should have highlighted spans
      const cell = wrapper.find('[data-test="o2-table-cell-name"]');
      expect(cell.html()).toContain("User");
    });

    it("limits highlighting to specific fields", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          highlightText: "Active",
          highlightFields: ["status"],
        },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });
  });

  // ── Streaming Indicator ─────────────────────────────────────

  describe("streaming", () => {
    it("shows streaming indicator when streaming with data", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          streaming: true,
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      expect(wrapper.find('[data-test="o2-table-streaming-bar"]').exists()).toBe(true);
    });

    it("does not show streaming indicator when not streaming", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          streaming: false,
        },
      });
      expect(wrapper.find('[data-test="o2-table-streaming-bar"]').exists()).toBe(false);
    });
  });

  // ── Loading Banner ──────────────────────────────────────────

  describe("loading banner", () => {
    it("renders loading banner slot when streaming with existing data", () => {
      // The loading-banner slot is rendered when streaming=true and data exists,
      // not when loading=true (loading uses the skeleton overlay instead)
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          streaming: true,
        },
        slots: {
          "loading-banner": '<div data-test="custom-loading-banner">Refreshing...</div>',
        },
      });
      expect(wrapper.find('[data-test="custom-loading-banner"]').exists()).toBe(true);
    });

    it("suppresses the default banner for an empty loading-banner slot but keeps the streaming bar", async () => {
      vi.useFakeTimers();
      // An empty slot still counts as "provided" — consumers can opt out of the default banner entirely.
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          streaming: true,
        },
        slots: {
          "loading-banner": "",
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      expect(wrapper.findAll('[data-test="o2-table-loading-banner"]').length).toBe(0);
      expect(wrapper.find('[data-test="o2-table-streaming-bar"]').exists()).toBe(true);
    });

    it("renders the default banner while streaming when no loading-banner slot is supplied", () => {
      // Pairs with the empty-slot case: together they pin the opt-out as a contract.
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          streaming: true,
        },
      });
      expect(wrapper.find('[data-test="o2-table-loading-banner"]').exists()).toBe(true);
    });
  });

  // ── Trailing body row ──────────────────────────────────────

  describe("body-end slot", () => {
    const END = '<tr data-test="end-row"><td colspan="9">Catch-all</td></tr>';

    it("renders as the body's last row, above the pager", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns: makeColumns() },
        slots: { "body-end": END },
      });
      const rows = wrapper.find('[data-test="o2-table-body"]').findAll("tr");
      expect(rows[rows.length - 1].attributes("data-test")).toBe("end-row");
      expect(wrapper.find('[data-test="o2-table-pagination-note"]').exists()).toBe(false);
    });

    it("paints in place of the empty state, as a row of its own", () => {
      wrapper = mount(OTable, {
        props: { data: [], columns: makeColumns() },
        slots: { "body-end": END },
      });
      expect(wrapper.find('[data-test="end-row"]').exists()).toBe(true);
    });
  });

  // ── Footer start side ──────────────────────────────────────

  describe("footer start side", () => {
    const BAR = '[data-test="o2-table-pagination-bottom"]';
    const SELECTION = '[data-test="o2-table-pagination-selection"]';
    const COUNT = '[data-test="o2-table-selected-count"]';
    const NOTE = '[data-test="o2-table-pagination-note"]';
    const ACTIONS = { "selection-actions": '<button data-test="bulk-delete">Delete</button>' };
    const NOTE_SLOT = { "footer-note": '<span data-test="cap-note">Showing the first 25</span>' };

    const mountFooter = (props: Record<string, unknown> = {}, slots: Record<string, string> = {}) =>
      mount(OTable, {
        props: { data: makeRows(25), columns: makeColumns(), selection: "multiple", ...props },
        slots,
      });

    it("renders the pager alone when neither slot is provided", () => {
      wrapper = mountFooter({ selectedIds: ["1"] });
      expect(wrapper.find(BAR).element.children).toHaveLength(1);
      expect(wrapper.find(SELECTION).exists()).toBe(false);
      expect(wrapper.find(NOTE).exists()).toBe(false);
    });

    it("prints no total label ahead of the pager", () => {
      wrapper = mountFooter();
      const info = wrapper.find('[data-test="o2-table-pagination-info"]').text();
      expect(wrapper.find(BAR).text().indexOf(info)).toBe(0);
    });

    it("renders the pager alone until a row is selected", () => {
      wrapper = mountFooter({}, ACTIONS);
      expect(wrapper.find(BAR).element.children).toHaveLength(1);
      expect(wrapper.find('[data-test="bulk-delete"]').exists()).toBe(false);
    });

    it("shows the selected count of the total beside the actions", () => {
      wrapper = mountFooter({ selectedIds: ["1", "2"] }, ACTIONS);
      const count = wrapper.find(COUNT);
      expect(count.text()).toBe("2 of 25 selected");
      expect(count.attributes("role")).toBe("status");
      expect(wrapper.find(SELECTION).find('[data-test="bulk-delete"]').exists()).toBe(true);
    });

    it("follows the selection as rows are toggled", async () => {
      wrapper = mountFooter({}, ACTIONS);
      const checkbox = wrapper.find('[data-test="o2-table-select-0"] button');

      await checkbox.trigger("click");
      expect(wrapper.find(COUNT).text()).toBe("1 of 25 selected");

      await checkbox.trigger("click");
      expect(wrapper.find(SELECTION).exists()).toBe(false);
    });

    it("drops the total when the selection outnumbers it", () => {
      wrapper = mountFooter({ data: makeRows(2), selectedIds: ["1", "2", "9"] }, ACTIONS);
      expect(wrapper.find(COUNT).text()).toBe("3 selected");
    });

    it("counts against totalCount in server mode", () => {
      wrapper = mountFooter(
        { data: makeRows(20), pagination: "server", totalCount: 137, selectedIds: ["1", "2"] },
        ACTIONS,
      );
      expect(wrapper.find(COUNT).text()).toBe("2 of 137 selected");
    });

    it("marks a lower-bound total", () => {
      wrapper = mountFooter(
        { pagination: "server", totalCount: 40, totalCountExact: false, selectedIds: ["1", "2"] },
        ACTIONS,
      );
      expect(wrapper.find(COUNT).text()).toBe("2 of 40+ selected");
    });

    it("shows the note when one is provided", () => {
      wrapper = mountFooter({}, NOTE_SLOT);
      expect(wrapper.find(NOTE).find('[data-test="cap-note"]').text()).toBe("Showing the first 25");
      expect(wrapper.find(SELECTION).exists()).toBe(false);
    });

    it("gives the start side to the selection over the note", async () => {
      wrapper = mountFooter({ selectedIds: ["1"] }, { ...ACTIONS, ...NOTE_SLOT });
      expect(wrapper.find(COUNT).text()).toBe("1 of 25 selected");
      expect(wrapper.find(NOTE).exists()).toBe(false);

      await wrapper.setProps({ selectedIds: [] });
      expect(wrapper.find(SELECTION).exists()).toBe(false);
      expect(wrapper.find('[data-test="cap-note"]').exists()).toBe(true);
    });

    it("keeps the note when rows are selected but the table has no bulk actions", () => {
      wrapper = mountFooter({ selectedIds: ["1"] }, NOTE_SLOT);
      expect(wrapper.find(COUNT).exists()).toBe(false);
      expect(wrapper.find('[data-test="cap-note"]').exists()).toBe(true);
    });

    it("withholds the selection and the note while the table is loading", () => {
      wrapper = mountFooter({ loading: true, selectedIds: ["1"] }, { ...ACTIONS, ...NOTE_SLOT });
      expect(wrapper.find(BAR).element.children).toHaveLength(1);
      expect(wrapper.find('[data-test="bulk-delete"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="cap-note"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="o2-table-pagination-info-skel"]').exists()).toBe(true);
    });

    it("picks up a note the page provides after mount", async () => {
      const Host = defineComponent({
        components: { OTable },
        props: { capped: Boolean },
        setup: () => ({ rows: makeRows(25), columns: makeColumns() }),
        template: `<OTable :data="rows" :columns="columns">
          <template v-if="capped" #footer-note><span data-test="cap-note">Capped</span></template>
        </OTable>`,
      });
      wrapper = mount(Host);
      expect(wrapper.find(NOTE).exists()).toBe(false);

      await wrapper.setProps({ capped: true });
      expect(wrapper.find(NOTE).find('[data-test="cap-note"]').exists()).toBe(true);

      await wrapper.setProps({ capped: false });
      expect(wrapper.find(NOTE).exists()).toBe(false);
    });
  });

  // ── Caller-drawn pagination bar ────────────────────────────

  describe("pagination-bar slot", () => {
    const CUSTOM_BAR = '[data-test="custom-bar"]';
    const mountWithBar = (props: Record<string, unknown> = {}) =>
      mount(OTable, {
        props: { data: makeRows(25), columns: makeColumns(), pageSize: 10, ...props },
        slots: {
          "pagination-bar": (scope: any) =>
            h(
              "button",
              { "data-test": "custom-bar", onClick: scope.nextPage },
              `${scope.currentPage}/${scope.totalPages} of ${scope.totalRows}`,
            ),
        },
      });

    it("replaces the built-in bar when pagination is on", async () => {
      wrapper = mountWithBar({ pagination: "client" });
      expect(wrapper.find('[data-test="o2-table-pagination-bottom"]').exists()).toBe(false);
      expect(wrapper.find(CUSTOM_BAR).text()).toBe("1/3 of 25");

      await wrapper.find(CUSTOM_BAR).trigger("click");
      expect(wrapper.find(CUSTOM_BAR).text()).toBe("2/3 of 25");
    });

    it("still renders when pagination is off", () => {
      wrapper = mountWithBar({ pagination: "none" });
      expect(wrapper.find('[data-test="o2-table-pagination-bottom"]').exists()).toBe(false);
      expect(wrapper.find(CUSTOM_BAR).text()).toContain("of 25");
    });
  });

  // ── getCellStyle ────────────────────────────────────────────

  describe("getCellStyle", () => {
    it("applies custom cell styles via getCellStyle callback", () => {
      const getCellStyle = vi.fn(({ columnId, value }) => {
        if (columnId === "status" && value === "Active") {
          return { backgroundColor: "var(--color-status-success-bg)" };
        }
        return {};
      });
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          getCellStyle,
        },
      });
      // The callback should have been called for each cell
      expect(getCellStyle).toHaveBeenCalled();
    });
  });

  // ── meta.format ─────────────────────────────────────────────

  describe("meta.format", () => {
    it("formats cell values using meta.format function", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        {
          id: "name",
          header: "Name",
          accessorKey: "name",
          meta: { format: (value: string) => value.toUpperCase() },
        },
        { id: "email", header: "Email", accessorKey: "email" },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: cols },
      });
      const nameCell = wrapper.find('[data-test="o2-table-cell-name"]');
      // The format function uppercases the name
      expect(nameCell.text()).toContain("USER 1");
    });
  });

  // ── Row Styling ─────────────────────────────────────────────

  describe("row styling", () => {
    it("applies static rowClass to rows", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          rowClass: "custom-row-class",
        },
      });
      const row = wrapper.find('[data-test="o2-table-row-0"]');
      expect(row.classes()).toContain("custom-row-class");
    });

    it("applies dynamic rowClass function", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          rowClass: (row: TestRow) => (row.status === "Active" ? "row-active" : "row-inactive"),
        },
      });
      const activeRow = wrapper.find('[data-test="o2-table-row-0"]');
      expect(activeRow.classes()).toContain("row-active");
      const inactiveRow = wrapper.find('[data-test="o2-table-row-1"]');
      expect(inactiveRow.classes()).toContain("row-inactive");
    });

    it("applies status bar color via getRowStatusColor", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          getRowStatusColor: (row: TestRow) => (row.status === "Active" ? "#00ff00" : "#ff0000"),
        },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });
  });

  // ── Cell Copy ───────────────────────────────────────────────

  describe("cell copy", () => {
    it("shows copy button on cells when enableCellCopy is true", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableCellCopy: true,
        },
      });
      expect(wrapper.find('[data-test="o2-table-cell-copy-id"]').exists()).toBe(true);
    });

    it("does not show copy button when enableCellCopy is false", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          enableCellCopy: false,
        },
      });
      expect(wrapper.find('[data-test="o2-table-cell-copy-id"]').exists()).toBe(false);
    });

    it("should not render a copy button when the cell value is empty", () => {
      wrapper = mount(OTable, {
        props: {
          data: [{ id: 1, name: "", email: "a@b.c", status: "Active" }],
          columns: makeColumns(),
          enableCellCopy: true,
        },
      });
      expect(wrapper.find('[data-test="o2-table-cell-copy-name"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="o2-table-cell-copy-email"]').exists()).toBe(true);
    });

    it("should place the copy button before the value when the column is right-aligned", () => {
      const columns = makeColumns();
      columns[0].meta = { align: "right" };
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns, enableCellCopy: true },
      });
      const copyBtn = wrapper.find('[data-test="o2-table-cell-copy-id"]');
      expect(copyBtn.exists()).toBe(true);
      expect(copyBtn.classes()).toContain("order-first");
    });

    it("should place the copy button after the value when the column is left-aligned", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns(), enableCellCopy: true },
      });
      const copyBtn = wrapper.find('[data-test="o2-table-cell-copy-id"]');
      expect(copyBtn.exists()).toBe(true);
      expect(copyBtn.classes()).not.toContain("order-first");
    });

    it("should keep the copy button in flow so it cannot overlap the cell text", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(1), columns: makeColumns(), enableCellCopy: true },
      });
      const copyBtn = wrapper.find('[data-test="o2-table-cell-copy-id"]');
      expect(copyBtn.classes()).not.toContain("absolute");
      expect(copyBtn.element.parentElement?.className).toContain("flex");
    });
  });

  // ── Footer Totals ───────────────────────────────────────────

  describe("footer totals", () => {
    it("renders footer when columns have aggregate and footer configured", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        {
          id: "id",
          header: "ID",
          accessorKey: "id",
          aggregate: "count",
          footer: () => "Count",
        },
        { id: "name", header: "Name", accessorKey: "name" },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: cols },
      });
      // Footer renders when at least one column has a footer renderer
      expect(wrapper.find('[data-test="o2-table-footer"]').exists()).toBe(true);
    });

    it("renders footer cell for the column with footer configured", () => {
      const cols: OTableColumnDef<TestRow>[] = [
        {
          id: "id",
          header: "ID",
          accessorKey: "id",
          aggregate: "count",
          footer: () => "5",
        },
        { id: "name", header: "Name", accessorKey: "name" },
      ];
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: cols },
      });
      const footerCells = wrapper.findAll('[data-test^="o2-table-footer-cell-"]');
      expect(footerCells.length).toBeGreaterThan(0);
    });

    it("does not render footer when no column has footer configured", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(5), columns: makeColumns() },
      });
      expect(wrapper.find('[data-test="o2-table-footer"]').exists()).toBe(false);
    });
  });

  // ── Pivot Headers ───────────────────────────────────────────

  describe("pivot headers", () => {
    it("renders custom pivot multi-level headers when pivotHeaderLevels is provided", () => {
      const pivotHeaderLevels = [
        {
          isLeaf: false,
          cells: [
            { label: "Group A", colspan: 2, hasBorder: false },
            { label: "Group B", colspan: 2, hasBorder: true },
          ],
        },
        {
          isLeaf: true,
          cells: [
            { label: "Count", colspan: 1, _sortColumn: "A_count" },
            { label: "Sum", colspan: 1, _sortColumn: "A_sum" },
            { label: "Count", colspan: 1, _sortColumn: "B_count" },
            { label: "Sum", colspan: 1, _sortColumn: "B_sum" },
          ],
        },
      ];

      const cols: OTableColumnDef<TestRow>[] = [
        { id: "name", header: "Name", accessorKey: "name" },
        { id: "A_count", header: "Count", accessorKey: "A_count" },
        { id: "A_sum", header: "Sum", accessorKey: "A_sum" },
        { id: "B_count", header: "Count", accessorKey: "B_count" },
        { id: "B_sum", header: "Sum", accessorKey: "B_sum" },
      ];

      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: cols,
          pivotHeaderLevels,
          pivotRowColumns: [cols[0]],
        },
      });

      // Should render pivot header instead of standard header
      expect(wrapper.find('[data-test="o2-table-pivot-header"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-header"]').exists()).toBe(false);
    });

    it("merges consecutive same-value cells with a single pivotRowColumns entry", () => {
      // Single row-field regression: rows of a run share identical row-field
      // values, so a value-keyed merge map collided and hid the whole run
      // (including the first row). Keyed by row identity, the first row keeps
      // its content and only continuation rows blank out.
      const rows: TestRow[] = [
        { id: 1, name: "svc-a", email: "a1@example.com", status: "Active" },
        { id: 2, name: "svc-a", email: "a2@example.com", status: "Active" },
        { id: 3, name: "svc-b", email: "b1@example.com", status: "Active" },
      ];
      wrapper = mount(OTable, {
        props: {
          data: rows,
          columns: makeColumns(),
          pivotRowColumns: [{ name: "name" }],
        },
      });

      const nameCells = wrapper
        .findAll('[data-test="o2-table-cell-name"]')
        .map((c) => c.text().trim());
      expect(nameCells).toEqual(["svc-a", "", "svc-b"]);
      // Non-merged columns are untouched
      const emailCells = wrapper
        .findAll('[data-test="o2-table-cell-email"]')
        .map((c) => c.text().trim());
      expect(emailCells).toEqual(["a1@example.com", "a2@example.com", "b1@example.com"]);
    });

    it("renders one sticky total row for an object and one per entry for an array", () => {
      const totals = (stickyTotalRow: any) => {
        wrapper = mount(OTable, {
          props: { data: makeRows(2), columns: makeColumns(), stickyTotalRow },
        });
        const rows = wrapper.findAll('[data-test="o2-table-pivot-total-foot"] tr');
        const names = wrapper
          .findAll('[data-test="o2-table-pivot-total-cell-name"]')
          .map((cell) => cell.text());
        wrapper.unmount();
        return { rows: rows.length, names };
      };
      expect(totals({ name: "Total" })).toEqual({ rows: 1, names: ["Total"] });
      expect(totals([{ name: "Sum" }, { name: "Max" }])).toEqual({
        rows: 2,
        names: ["Sum", "Max"],
      });
      expect(totals(null).rows).toBe(0);
      expect(totals([]).rows).toBe(0);
    });

    it("mutes a calculated-totals row's label and makes its values bold", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(2),
          columns: makeColumns(),
          stickyTotalRow: [
            { name: "Sum", id: "3", __labelKey: "name" },
            { name: "Total", id: "9" },
          ],
        },
      });
      const cell = (id: string, row: number) =>
        wrapper.findAll(`[data-test="o2-table-pivot-total-cell-${id}"]`)[row].classes();
      expect(cell("name", 0)).toContain("text-text-secondary");
      expect(cell("name", 0)).not.toContain("font-semibold");
      expect(cell("id", 0)).toContain("font-semibold");
      expect(cell("name", 1)).not.toContain("text-text-secondary");
      expect(cell("id", 1)).not.toContain("font-semibold");
    });

    it("separates borders on a bordered table only while sticky total rows are pinned", () => {
      const tableClasses = (extra: Record<string, any>) => {
        wrapper = mount(OTable, {
          props: { data: makeRows(2), columns: makeColumns(), bordered: true, ...extra },
        });
        const classes = wrapper.find("table").classes();
        wrapper.unmount();
        return classes;
      };
      const totals = [{ name: "Sum", id: "3", __labelKey: "name" }];
      expect(tableClasses({})).not.toContain("border-separate");
      expect(tableClasses({ stickyTotalRow: totals })).not.toContain("border-separate");
      expect(tableClasses({ stickyTotalRow: totals, stickyRowTotals: true })).toContain(
        "border-separate",
      );
    });

    it("renders standard header when pivotHeaderLevels is empty", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          pivotHeaderLevels: [],
        },
      });
      expect(wrapper.find('[data-test="o2-table-header"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-pivot-header"]').exists()).toBe(false);
    });
  });

  // ── scrollEl / scrollMargin ─────────────────────────────────

  describe("scrollEl prop", () => {
    it("accepts scrollEl and scrollMargin props without error", () => {
      const scrollContainer = document.createElement("div");
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          scrollEl: scrollContainer,
          scrollMargin: 50,
          virtualScroll: true,
        },
      });
      expect(wrapper.find('[data-test="o2-table-root"]').exists()).toBe(true);
    });
  });

  // ── update:columnSizes ─────────────────────────────────────

  describe("column sizes emit", () => {
    it("does not emit update:columnSizes when column resize is disabled", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          enableColumnResize: false,
        },
      });
      // Should not have emitted column sizes
      expect(wrapper.emitted("update:columnSizes")).toBeFalsy();
    });
  });

  // ── Row Grouping / Tree ─────────────────────────────────────

  describe("row grouping / tree", () => {
    it("renders expand buttons when expansion is tree mode", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          expansion: "tree",
          getSubRows: (row: TestRow) =>
            row.id === 1
              ? [
                  {
                    id: 10,
                    name: "Sub 1",
                    email: "sub1@example.com",
                    status: "Active",
                  },
                ]
              : [],
        },
      });
      // Should have expand cells
      expect(wrapper.find('[data-test="o2-table-expand-cell"]').exists()).toBe(true);
    });

    it("expands and collapses tree rows", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(3),
          columns: makeColumns(),
          expansion: "multiple",
          getSubRows: (row: TestRow) =>
            row.id === 1
              ? [
                  {
                    id: 10,
                    name: "Sub 1",
                    email: "sub1@example.com",
                    status: "Active",
                  },
                ]
              : [],
        },
      });

      // Click expand button on first row
      const expandBtn = wrapper.find('[data-test="o2-table-expand-0"]');
      expect(expandBtn.exists()).toBe(true);
      await expandBtn.trigger("click");
      expect(wrapper.emitted("update:expandedIds")).toBeTruthy();
    });
  });

  // ── Keyboard Navigation ─────────────────────────────────────

  describe("keyboard navigation", () => {
    it("renders table with keyboard-navigable rows", () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
        },
      });
      const scrollContainer = wrapper.find('[data-test="o2-table-scroll-container"]');
      expect(scrollContainer.exists()).toBe(true);
      expect(scrollContainer.attributes("tabindex")).toBeUndefined();
    });

    it("makes the scroller a named focusable region when scrollLabel is set", () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(2), columns: makeColumns(), scrollLabel: "Table" },
      });
      expect(wrapper.get('[data-test="o2-table-scroll-container"]').attributes()).toMatchObject({
        tabindex: "0",
        role: "region",
        "aria-label": "Table",
      });
    });
  });

  // ── Data Refresh with Loading ────────────────────────────────

  describe("data refresh", () => {
    it("shows skeleton body when loading is true while data exists", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: {
          data: makeRows(5),
          columns: makeColumns(),
          loading: true,
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      // When loading=true, heldLoading activates and the skeleton replaces rows
      expect(wrapper.find('[data-test="o2-table"]').exists()).toBe(true);
      // OTableLoading (skeleton) is shown instead of actual rows
      expect(wrapper.find('[data-test="o2-table-skeleton-body"]').exists()).toBe(true);
    });

    it("shows skeleton body when loading with no data", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          loading: true,
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      // OTableLoading skeleton renders inside the table with data-test="o2-table-skeleton-body"
      expect(wrapper.find('[data-test="o2-table-skeleton-body"]').exists()).toBe(true);
    });
  });

  // ── Per-column value filter ────────────────────────
  describe("per-column value filter", () => {
    function filterableColumns(): OTableColumnDef<TestRow>[] {
      return makeColumns().map((c) => (c.id === "status" ? { ...c, filterable: true } : c));
    }

    it("filters rows to the selected values through the column API", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(10), // 5 Active, 5 Inactive
          columns: filterableColumns(),
          enableColumnFilter: true,
          pagination: "none",
          sorting: "none",
        },
      });
      await nextTick();
      const table = (wrapper.vm as any).table;

      expect(table.getColumn("status").getCanFilter()).toBe(true);
      expect(table.getColumn("email").getCanFilter()).toBe(false);
      expect(table.getFilteredRowModel().rows.length).toBe(10);

      table.getColumn("status").setFilterValue(["Active"]);
      await nextTick();
      const rows = table.getFilteredRowModel().rows;
      expect(rows.length).toBe(5);
      expect(rows.every((r: any) => r.original.status === "Active")).toBe(true);

      // Multi-select is a union of the chosen values.
      table.getColumn("status").setFilterValue(["Active", "Inactive"]);
      await nextTick();
      expect(table.getFilteredRowModel().rows.length).toBe(10);

      // Clearing restores every row.
      table.getColumn("status").setFilterValue(undefined);
      await nextTick();
      expect(table.getFilteredRowModel().rows.length).toBe(10);
    });

    it("shows the filter button only on filterable columns when enabled", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(4),
          columns: filterableColumns(),
          enableColumnFilter: true,
          pagination: "none",
          sorting: "none",
        },
      });
      await nextTick();
      expect(wrapper.find('[data-test="o2-table-column-filter-btn-status"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-column-filter-btn-email"]').exists()).toBe(false);
    });

    it("renders no filter buttons when enableColumnFilter is off", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(4),
          columns: filterableColumns(),
          pagination: "none",
          sorting: "none",
        },
      });
      await nextTick();
      expect(wrapper.find('[data-test="o2-table-column-filter-btn-status"]').exists()).toBe(false);
    });
  });

  // ── Column close "x" gating ────────────────────────
  describe("column close (x) affordance", () => {
    it("does NOT show the close x on a hideable column by default", async () => {
      const columns: OTableColumnDef<TestRow>[] = makeColumns().map((c) =>
        c.id === "name" ? { ...c, hideable: true } : c,
      );
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns, pagination: "none", sorting: "none" },
      });
      await nextTick();
      // hideable must not imply closable, or every table's headers show a dead "x".
      expect(wrapper.find('[data-test="o2-table-th-remove-name-btn"]').exists()).toBe(false);
    });

    it("shows the close x only when a column opts in via meta.closable", async () => {
      const columns: OTableColumnDef<TestRow>[] = makeColumns().map((c) =>
        c.id === "name" ? { ...c, hideable: true, meta: { closable: true } } : c,
      );
      wrapper = mount(OTable, {
        props: { data: makeRows(3), columns, pagination: "none", sorting: "none" },
      });
      await nextTick();
      expect(wrapper.find('[data-test="o2-table-th-remove-name-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-th-remove-email-btn"]').exists()).toBe(false);
    });
  });

  // ── Column reorder ────────────────────────────────
  describe("column reorder", () => {
    it("re-emits column-order-change when the header updates the order", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(4),
          columns: makeColumns(),
          enableColumnReorder: true,
          pagination: "none",
          sorting: "none",
        },
      });
      await nextTick();
      const header = wrapper.findComponent(OTableHeader);
      const newOrder = ["status", "id", "name", "email"];
      header.vm.$emit("update:column-order", newOrder);
      await nextTick();
      const emitted = wrapper.emitted("column-order-change");
      expect(emitted).toBeTruthy();
      expect(emitted![emitted!.length - 1][0]).toEqual(newOrder);
    });
  });

  // currentPage only lands if it's present at mount alongside the real data — data arriving after mount loses the race to TanStack's own deferred autoResetPageIndex, so async callers must remount (e.g. via :key) rather than update data in place.
  describe("controlled currentPage (client mode)", () => {
    it("restores the given page when mounted directly with data already present", async () => {
      wrapper = mount(OTable, {
        props: {
          data: makeRows(20),
          columns: makeColumns(),
          pagination: "client",
          pageSize: 5,
          currentPage: 3,
        },
      });
      await nextTick();
      expect((wrapper.vm as any).table.getState().pagination.pageIndex).toBe(2);
    });

    it("does NOT restore the page if data arrives after mount (documents the race)", async () => {
      vi.useFakeTimers();
      wrapper = mount(OTable, {
        props: {
          data: [],
          columns: makeColumns(),
          pagination: "client",
          pageSize: 5,
          currentPage: 3,
          loading: true,
        },
      });
      await passLoaderDelay();
      vi.useRealTimers();
      await wrapper.setProps({ data: makeRows(20), loading: false });
      await nextTick();
      await nextTick();
      expect((wrapper.vm as any).table.getState().pagination.pageIndex).toBe(0);
    });

    it("restorePage lands on the requested page when it exists, without touching the parent", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(20), columns: makeColumns(), pagination: "client", pageSize: 5 },
      });
      (wrapper.vm as any).restorePage(3);
      await nextTick();
      expect((wrapper.vm as any).table.getState().pagination.pageIndex).toBe(2);
      expect(wrapper.emitted("update:currentPage")).toBeUndefined();
    });

    it("restorePage falls back to page 1 and tells the parent when the page is past the end", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(7), columns: makeColumns(), pagination: "client", pageSize: 5 },
      });
      (wrapper.vm as any).restorePage(3);
      await nextTick();
      expect((wrapper.vm as any).table.getState().pagination.pageIndex).toBe(0);
      expect(wrapper.emitted("update:currentPage")).toEqual([[1]]);
    });

    it("restorePage treats a page below 1 like one past the end", async () => {
      wrapper = mount(OTable, {
        props: { data: makeRows(7), columns: makeColumns(), pagination: "client", pageSize: 5 },
      });
      (wrapper.vm as any).restorePage(0);
      await nextTick();
      expect((wrapper.vm as any).table.getState().pagination.pageIndex).toBe(0);
      expect(wrapper.emitted("update:currentPage")).toEqual([[1]]);
    });
  });
});

describe("OTable row rail + row tone", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    wrapper?.unmount();
  });

  function mountWith(props: Record<string, unknown>) {
    return mount(OTable, {
      props: {
        data: makeRows(3),
        columns: makeColumns(),
        pagination: "none",
        sorting: "none",
        ...props,
      },
    });
  }

  // V2: the rail used to be a JS colour string injected as an inline boxShadow,
  // which forced the call site to reach a raw var() and a ramp primitive.
  it("paints a token-backed rail per row", async () => {
    wrapper = mountWith({ rowRailTone: (row: TestRow) => (row.id === 1 ? "p1" : null) });
    await nextTick();
    const rows = wrapper.findAll("tbody tr");
    expect(rows[0].classes().join(" ")).toContain("border-s-priority-p1");
    expect(rows[1].classes().join(" ")).not.toContain("border-s-priority-p1");
  });

  it.each([
    ["p3", "border-s-priority-p3"],
    ["error", "border-s-icon-chip-error-text"],
    ["neutral", "border-s-border-default"],
    ["amber", "border-s-badge-amber-soft-text"],
  ])("rails tone %s with its own token", async (tone, expected) => {
    wrapper = mountWith({ rowRailTone: () => tone });
    await nextTick();
    expect(wrapper.find("tbody tr").classes().join(" ")).toContain(expected);
  });

  // V12: the old muted row was `!bg-surface-panel` — an !important override onto
  // a library row, which the next OTable row-state feature would silently lose to.
  it("mutes a row without an !important override", async () => {
    wrapper = mountWith({ rowTone: (row: TestRow) => (row.id === 2 ? "muted" : null) });
    await nextTick();
    const rows = wrapper.findAll("tbody tr");
    expect(rows[1].classes()).toContain("bg-surface-panel");
    expect(rows[1].classes().join(" ")).not.toContain("!bg-surface-panel");
  });

  it("keeps a caller's own rowClass alongside both", async () => {
    wrapper = mountWith({
      rowRailTone: () => "p2",
      rowTone: () => "muted",
      rowClass: (row: TestRow) => `custom-${row.id}`,
    });
    await nextTick();
    const classes = wrapper.find("tbody tr").classes().join(" ");
    expect(classes).toContain("border-s-priority-p2");
    expect(classes).toContain("bg-surface-panel");
    expect(classes).toContain("custom-1");
  });

  it("adds nothing when neither prop is passed", async () => {
    wrapper = mountWith({});
    await nextTick();
    const classes = wrapper.find("tbody tr").classes().join(" ");
    expect(classes).not.toContain("border-s-");
    expect(classes).not.toContain("bg-surface-panel");
  });
});

describe("OTable body sections", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  function mountSectioned(props: Record<string, any> = {}) {
    return mount(OTable, {
      props: {
        data: makeRows(4),
        columns: makeColumns(),
        rowSection: (row: TestRow) => (row.id % 2 === 0 ? "even" : "odd"),
        sectionOrder: ["odd", "even"],
        ...props,
      },
      slots: {
        "group-header": `<template #group-header="{ sectionKey, rows }">
          <span :data-test="'hdr-' + sectionKey">{{ sectionKey }}:{{ rows.length }}</span>
        </template>`,
      },
    }) as unknown as VueWrapper;
  }

  it("renders one heading per section, in the given order", () => {
    wrapper = mountSectioned();

    const headings = wrapper.findAll("[data-test^='hdr-']").map((el) => el.text());
    expect(headings).toEqual(["odd:2", "even:2"]);
  });

  /// Rows have to sit under their own heading, or the heading is describing
  /// whatever happened to follow it.
  it("gathers each section's rows contiguously", () => {
    wrapper = mountSectioned();

    // Section rows are addressable by the heading row that precedes them.
    const rowText = wrapper.findAll("tbody tr").map((tr) => tr.text());
    const oddAt = rowText.findIndex((t) => t.includes("odd:2"));
    const evenAt = rowText.findIndex((t) => t.includes("even:2"));
    expect(oddAt).toBe(0);
    // Two data rows between the two headings.
    expect(evenAt).toBe(3);
  });

  /// A key nobody listed renders after every key that was, so a new state stays
  /// visible instead of disappearing because the caller forgot it.
  it("puts an unlisted section after the listed ones", () => {
    wrapper = mountSectioned({
      data: [...makeRows(2), { id: 99, name: "New", email: "n@e.com", status: "Other" }],
      rowSection: (row: TestRow) => (row.id === 99 ? "surprise" : "odd"),
      sectionOrder: ["odd"],
    });

    const headings = wrapper.findAll("[data-test^='hdr-']").map((el) => el.text());
    expect(headings[headings.length - 1]).toContain("surprise");
  });

  /// A heading over no rows reads as a load that failed rather than a state
  /// nothing happens to be in.
  it("renders no heading for a section with no rows", () => {
    wrapper = mountSectioned({
      data: makeRows(2).filter((r) => r.id % 2 === 1),
      sectionOrder: ["odd", "even"],
    });

    expect(wrapper.find("[data-test='hdr-even']").exists()).toBe(false);
    expect(wrapper.find("[data-test='hdr-odd']").exists()).toBe(true);
  });

  /// Returning null drops a row from the body as well as from every heading —
  /// otherwise it would render under whichever section happened to precede it.
  it("drops a row no section claims", () => {
    wrapper = mountSectioned({
      rowSection: (row: TestRow) => (row.id === 1 ? null : "kept"),
      sectionOrder: ["kept"],
    });

    expect(wrapper.text()).not.toContain("User 1");
    expect(wrapper.find("[data-test='hdr-kept']").text()).toBe("kept:3");
  });

  /// Every row's section is hidden (a caller filtering to a section nothing
  /// currently matches) — the page has data, so `data.length` alone cannot
  /// say the table is empty. It has to fall back to what the body actually
  /// has left, or the reader sees neither rows nor an empty state.
  it("shows the empty state when every row's section is filtered out", () => {
    wrapper = mountSectioned({
      rowSection: () => null,
      sectionOrder: ["odd", "even"],
    });

    expect(wrapper.findAll("[data-test^='hdr-']")).toHaveLength(0);
    expect(wrapper.find('[data-test="o2-table-empty"]').exists()).toBe(true);
  });

  /// Without the prop nothing changes — the plain body is the same one every
  /// other table in the app renders.
  it("renders no headings when no section resolver is given", () => {
    wrapper = mountSectioned({ rowSection: undefined });

    expect(wrapper.findAll("[data-test^='hdr-']")).toHaveLength(0);
    expect(wrapper.findAll("tbody tr")).toHaveLength(4);
  });
});

describe("OTable activeRowIndex", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    wrapper?.unmount();
  });

  const RING = ["bg-table-row-selected-bg", "ring-2", "ring-inset", "ring-focus-ring-accent"];

  it("marks only the matching row with aria-current, data-active-row and the ring", () => {
    wrapper = mount(OTable, {
      props: { data: makeRows(5), columns: makeColumns(), activeRowIndex: 2 },
    });
    const active = wrapper.find('[data-test="o2-table-row-2"]');
    expect(active.attributes("aria-current")).toBe("true");
    expect(active.attributes("data-active-row")).toBe("true");
    for (const cls of RING) expect(active.classes()).toContain(cls);

    for (const i of [0, 1, 3, 4]) {
      const row = wrapper.find(`[data-test="o2-table-row-${i}"]`);
      expect(row.attributes("aria-current")).toBeUndefined();
      expect(row.attributes("data-active-row")).toBeUndefined();
      expect(row.classes()).not.toContain("ring-2");
      expect(row.classes()).not.toContain("bg-table-row-selected-bg");
    }
  });

  it("renders no active state when the prop is absent or null", async () => {
    wrapper = mount(OTable, { props: { data: makeRows(4), columns: makeColumns() } });
    expect(wrapper.findAll("[aria-current]")).toHaveLength(0);
    expect(wrapper.findAll("[data-active-row]")).toHaveLength(0);
    expect(wrapper.findAll("tr.ring-2")).toHaveLength(0);

    await wrapper.setProps({ activeRowIndex: null });
    expect(wrapper.findAll("[aria-current]")).toHaveLength(0);
  });

  it("moves the highlight when the index changes, and clears it on null", async () => {
    wrapper = mount(OTable, {
      props: { data: makeRows(4), columns: makeColumns(), activeRowIndex: 0 },
    });
    await wrapper.setProps({ activeRowIndex: 3 });
    expect(wrapper.find('[data-test="o2-table-row-0"]').attributes("aria-current")).toBeUndefined();
    expect(wrapper.find('[data-test="o2-table-row-3"]').attributes("aria-current")).toBe("true");

    await wrapper.setProps({ activeRowIndex: null });
    expect(wrapper.findAll("[data-active-row]")).toHaveLength(0);
  });

  it("keeps the row's existing attributes and test ids", () => {
    wrapper = mount(OTable, {
      props: {
        data: makeRows(3),
        columns: makeColumns(),
        activeRowIndex: 1,
        rowClass: "custom-row-class",
        onRowClick: () => {},
      },
    });
    const row = wrapper.find('[data-test="o2-table-row-1"]');
    expect(row.classes()).toContain("custom-row-class");
    expect(row.attributes("tabindex")).toBe("0");
  });

  it("does not stripe the active row", () => {
    wrapper = mount(OTable, {
      props: { data: makeRows(4), columns: makeColumns(), striped: true, activeRowIndex: 1 },
    });
    expect(wrapper.find('[data-test="o2-table-row-1"]').classes()).not.toContain(
      "bg-table-row-striped-bg",
    );
    expect(wrapper.find('[data-test="o2-table-row-3"]').classes()).toContain(
      "bg-table-row-striped-bg",
    );
  });

  it("names the row expand button and reports its state (axe button-name on the J/K highlight)", async () => {
    const wrapper = mount(OTable, {
      props: { data: makeRows(2), columns: makeColumns(), expansion: "multiple" },
    });
    const button = wrapper.find('[data-test="o2-table-expand-0"]');
    expect(button.attributes("aria-label")).toBe("Expand");
    expect(button.attributes("aria-expanded")).toBe("false");
    await button.trigger("click");
    await nextTick();
    expect(wrapper.find('[data-test="o2-table-expand-0"]').attributes("aria-label")).toBe(
      "Collapse",
    );
    expect(wrapper.find('[data-test="o2-table-expand-0"]').attributes("aria-expanded")).toBe(
      "true",
    );
    wrapper.unmount();
  });

  it("highlights the active row in the virtual-scroll body branch", () => {
    const host = mount(OTable, { props: { data: makeRows(6), columns: makeColumns() } });
    const table = (host.vm as any).table;
    const virtualRows = [2, 3, 4].map((index) => ({
      index,
      start: index * 36,
      size: 36,
      key: index,
    }));
    const body = mount(OTableBody, {
      props: { rows: table.getRowModel().rows, table, virtualRows, activeRowIndex: 3 },
      attachTo: document.createElement("table"),
    });
    const active = body.findAll("[data-active-row]");
    expect(active).toHaveLength(1);
    expect(active[0].attributes("data-test")).toBe("o2-table-row-3");
    expect(active[0].attributes("aria-current")).toBe("true");
    body.unmount();
    host.unmount();
  });
});

describe("OTable sort header button", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    wrapper?.unmount();
  });

  const tsColumns = (): OTableColumnDef<TestRow>[] => [
    { id: "id", header: "ID", accessorKey: "id", sortable: true, size: 60 },
    { id: "name", header: "Name", accessorKey: "name", size: 200 },
  ];

  const mountServer = (props: Record<string, unknown> = {}) =>
    mount(OTable, {
      props: {
        data: makeRows(5),
        columns: tsColumns(),
        sorting: "server",
        sortBy: "id",
        sortOrder: "desc",
        ...props,
        "onUpdate:sortOrder": (order: "asc" | "desc") => wrapper.setProps({ sortOrder: order }),
      },
    });

  const trigger = () => wrapper.find('[data-test="o2-table-th-sort-trigger"]');
  const direction = () =>
    wrapper.find('[data-test="o2-table-sort-icon-active"]').attributes("data-test-sort-direction");

  it("T-A4: with sortClearable=false a sorted column goes desc → asc → desc, never cleared", async () => {
    wrapper = mountServer({ sortClearable: false });
    expect(direction()).toBe("desc");

    await trigger().trigger("click");
    await flushPromises();
    expect(direction()).toBe("asc");

    await trigger().trigger("click");
    await flushPromises();
    expect(direction()).toBe("desc");

    const changes = wrapper.emitted("sort-change")!.map((e) => e[0]);
    expect(changes).toEqual([
      { column: "id", order: "asc" },
      { column: "id", order: "desc" },
    ]);
    expect(wrapper.emitted("update:sortBy")!.every((e) => e[0] === "id")).toBe(true);
  });

  it("still clears a desc sort by default (sortClearable defaults to true)", async () => {
    wrapper = mountServer();
    await trigger().trigger("click");
    expect(wrapper.emitted("sort-change")?.[0][0]).toEqual({ column: "", order: "asc" });
  });

  it("T-A8: the trigger is a keyboard-operable button and the header carries aria-sort", async () => {
    wrapper = mountServer({ sortClearable: false });
    const button = trigger();
    expect(button.element.tagName).toBe("BUTTON");
    expect(button.attributes("type")).toBe("button");
    expect(button.attributes("aria-disabled")).toBeUndefined();
    expect(wrapper.find('[data-test="o2-table-th-id"]').attributes("aria-sort")).toBe("descending");
    expect(wrapper.find('[data-test="o2-table-th-name"]').attributes("aria-sort")).toBeUndefined();

    await button.trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="o2-table-th-id"]').attributes("aria-sort")).toBe("ascending");
  });

  it("reports aria-sort none on a sortable column that is not sorted", () => {
    wrapper = mountServer({ sortBy: "", sortOrder: undefined });
    expect(wrapper.find('[data-test="o2-table-th-id"]').attributes("aria-sort")).toBe("none");
  });

  it("T-A8: sortDisabled ignores clicks, sets aria-disabled and shows the reason tooltip", async () => {
    const reason = "Newest first while auto refresh is on." as I18nText;
    wrapper = mountServer({ sortClearable: false, sortDisabled: true, sortDisabledReason: reason });
    const button = trigger();
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(button.classes()).toContain("cursor-not-allowed");

    await button.trigger("click");
    expect(wrapper.emitted("sort-change")).toBeUndefined();
    expect(wrapper.emitted("update:sortOrder")).toBeUndefined();
    expect(direction()).toBe("desc");

    const tooltip = wrapper.findAllComponents(OTooltip).find((c) => c.props("content") === reason);
    expect(tooltip).toBeTruthy();
    expect(tooltip!.props("disabled")).toBe(false);
  });

  it("T-A8: the tooltip stays off while sorting is enabled", () => {
    wrapper = mountServer({ sortDisabledReason: "unused" as I18nText });
    const tooltip = wrapper
      .findAllComponents(OTooltip)
      .find((c) => c.props("content") === "unused");
    expect(tooltip).toBeUndefined();
    // A tooltip trigger on the sort button would mute the column's header help bubble.
    expect(trigger().attributes("data-o-tooltip-trigger")).toBeUndefined();
  });

  it("sortDisabled also blocks client-side sorting", async () => {
    wrapper = mount(OTable, {
      props: { data: makeRows(5), columns: tsColumns(), sorting: "client", sortDisabled: true },
    });
    await trigger().trigger("click");
    expect((wrapper.vm as any).table.getState().sorting).toEqual([]);
  });
});

describe("OTable row entrance", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  it("fades the body in when rows replace the loading skeleton", async () => {
    vi.useFakeTimers();
    wrapper = mount(OTable, { props: { data: [], columns: makeColumns(), loading: true } });
    await wrapper.setProps({ data: makeRows(3), loading: false });
    // The skeleton holds for a minimum time before the body replaces it.
    await vi.runAllTimersAsync();
    vi.useRealTimers();

    const body = wrapper.find('[data-test="o2-table-body"]');
    expect(body.exists()).toBe(true);
    expect(body.classes()).toContain("motion-safe:animate-in");
  });

  it("keeps the same body element across a re-sort, so the fade does not replay", async () => {
    wrapper = mount(OTable, { props: { data: makeRows(3), columns: makeColumns() } });
    const before = wrapper.find('[data-test="o2-table-body"]').element;
    await wrapper.setProps({ data: makeRows(3).reverse() });
    await flushPromises();

    expect(wrapper.find('[data-test="o2-table-body"]').element).toBe(before);
  });
});

describe("OTable toolbar", () => {
  it("lays the slot content and trailing actions out as one wrapping row", () => {
    const w = mount(OTable, {
      props: { data: makeRows(1), columns: makeColumns() },
      slots: {
        toolbar: '<input data-test="search" />',
        "toolbar-trailing": '<button data-test="refresh" />',
      },
    });
    const bar = w.get('[data-test="o2-table-toolbar"]');
    const content = bar.get('[data-test="o2-table-toolbar-content"]');
    expect(bar.classes()).toContain("flex-wrap");
    expect(content.classes()).toEqual(["contents"]);
    expect(content.find('[data-test="search"]').exists()).toBe(true);
    expect(content.find('[data-test="refresh"]').exists()).toBe(false);
    expect(bar.find('[data-test="refresh"]').exists()).toBe(true);
    w.unmount();
  });
});
