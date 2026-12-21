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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import EnrichmentTableList from "./EnrichmentTableList.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import streamService from "@/services/stream";
import analytics from "@/services/product_analytics";

// ── Hoist mocks so they can be referenced in vi.mock factories ─────────────────

const {
  mockGetAllEnrichmentTableStatuses,
  mockGetStreams,
  mockResetStreamType,
  mockGetStream,
  mockPush,
  mockReplace,
} = vi.hoisted(() => ({
  mockGetAllEnrichmentTableStatuses: vi.fn().mockResolvedValue({ data: {} }),
  mockGetStreams: vi.fn().mockResolvedValue({ list: [] }),
  mockResetStreamType: vi.fn(),
  mockGetStream: vi.fn(),
  mockPush: vi.fn(),
  mockReplace: vi.fn(),
}));

// ── Service mocks ──────────────────────────────────────────────────────────────

vi.mock("@/services/jstransform", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_all_enrichment_table_statuses: mockGetAllEnrichmentTableStatuses,
    },
  });
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
    getStreamsFetchedAt: vi.fn(async () => undefined),
    resetStreamType: mockResetStreamType,
    getStream: mockGetStream,
  }),
}));

vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { delete: vi.fn() },
  });
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "test-org" } } },
}));

vi.mock("@/utils/zincutils", () => ({
  formatSizeFromMB: vi.fn((v) => v + " MB"),
  getImageURL: vi.fn((u) => u),
  verifyOrganizationStatus: vi.fn(),
}));

// ── Toast mock ─────────────────────────────────────────────────────────────────

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  useToast: () => ({
    toast: vi.fn(() => vi.fn()),
  }),
}));

// ── Router mock ────────────────────────────────────────────────────────────────

vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    currentRoute: { value: { query: {}, name: "enrichmentTables" } },
  }),
  useRoute: () => ({ params: {}, query: {} }),
}));

// ── Component stubs ────────────────────────────────────────────────────────────

const globalStubs = {
  AddEnrichmentTable: {
    name: "AddEnrichmentTable",
    template: '<div data-test="add-enrichment-table-stub" />',
    props: ["open", "modelValue", "isUpdating"],
  },
  NoData: { template: '<div data-test="no-data-stub">No Data</div>' },
  ConfirmDialog: {
    name: "ConfirmDialog",
    template: '<div data-test="confirm-dialog-stub" />',
    props: ["modelValue", "title", "okVariant"],
    emits: ["update:modelValue", "update:ok", "update:cancel"],
  },
  EnrichmentSchema: {
    template: '<div data-test="enrichment-schema-stub" />',
    props: ["open", "selectedEnrichmentTable"],
    emits: ["update:open"],
  },
  ODrawer: {
    template: '<div data-test="o-drawer-stub" :data-open="String(open)"><slot /></div>',
    props: ["open", "size"],
    emits: ["update:open"],
  },
};

// ── Factory helpers ────────────────────────────────────────────────────────────

const makeTable = (overrides: Record<string, any> = {}) => ({
  name: "test_table",
  doc_num: "100",
  storage_size: "1 MB",
  compressed_size: "0.5 MB",
  urlJobs: [],
  aggregateStatus: null,
  stream_type: "enrichment_tables",
  "#": "01",
  ...overrides,
});

// ── Store + mount helpers ──────────────────────────────────────────────────────

let store: any;

const makeStore = () =>
  createStore({
    state: {
      selectedOrganization: { identifier: "test-org" },
      userInfo: { email: "test@test.com" },
      organizations: [],
      theme: "light",
    },
    modules: {
      logs: {
        namespaced: true,
        actions: { setIsInitialized: vi.fn() },
      },
    },
  });

const mountComponent = (extraStubs: Record<string, unknown> = {}) =>
  mount(EnrichmentTableList, {
    global: {
      plugins: [i18n, store],
      stubs: { ...globalStubs, ...extraStubs },
    },
  });

// ── Test suite ─────────────────────────────────────────────────────────────────

describe("EnrichmentTableList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetListViewState();
    mockGetStreams.mockResolvedValue({ list: [] });
    mockGetAllEnrichmentTableStatuses.mockResolvedValue({ data: {} });
    store = makeStore();
  });

  describe("create access", () => {
    const add = (wrapper: any) => wrapper.findComponent({ name: "AccessGatedButton" });

    it("gates Add on a refused list, naming enrichment tables", async () => {
      mockGetStreams.mockRejectedValue({ response: { status: 403 } });
      const wrapper = mountComponent();
      await flushPromises();

      expect(add(wrapper).attributes("data-test")).toBe("enrichment-tables-add-btn");
      expect(add(wrapper).props("forbidden")).toBe(true);
      expect(add(wrapper).props("resource")).toBe("enrichmentTables");
    });

    it("leaves Add open when the list loads", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      expect(add(wrapper).props("forbidden")).toBe(false);
    });
  });

  // ── rendering ──────────────────────────────────────────────────────────────

  describe("rendering", () => {
    it("mounts without errors", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("renders [data-test='enrichment-tables-list-page']", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect(wrapper.find('[data-test="enrichment-tables-list-page"]').exists()).toBe(true);
    });

    it("renders the section title in the standard OPageHeader", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      // Title now lives in the standard OPageHeader (row 1).
      expect(wrapper.find(".app-page-header h1").exists()).toBe(true);
    });

    it("renders [data-test='enrichment-tables-search-input']", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect(wrapper.find('[data-test="enrichment-tables-search-input"]').exists()).toBe(true);
    });

    it("renders [data-test='enrichment-tables-list-tabs']", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect(wrapper.find('[data-test="enrichment-tables-list-tabs"]').exists()).toBe(true);
    });

    it("renders [data-test='enrichment-tables-list-table']", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect(wrapper.find('[data-test="enrichment-tables-list-table"]').exists()).toBe(true);
    });
  });

  // ── data loading ───────────────────────────────────────────────────────────

  describe("data loading", () => {
    it("calls getStreams('enrichment_tables') on mount", async () => {
      mountComponent();

      await flushPromises();

      expect(mockGetStreams).toHaveBeenCalledWith("enrichment_tables", false, false, false);
    });

    it("calls get_all_enrichment_table_statuses on mount", async () => {
      mountComponent();

      await flushPromises();

      expect(mockGetAllEnrichmentTableStatuses).toHaveBeenCalledWith("test-org");
    });

    it("populates jsTransforms after successful load", async () => {
      mockGetStreams.mockResolvedValue({
        list: [
          {
            name: "my_table",
            stream_type: "enrichment_tables",
            stats: { doc_num: 50, storage_size: 1, compressed_size: 0.5 },
          },
        ],
      });

      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      expect(vm.jsTransforms.length).toBe(1);
      expect(vm.jsTransforms[0].name).toBe("my_table");
    });

    it("sets loading to false after load", async () => {
      const wrapper = mountComponent();

      await flushPromises();

      expect((wrapper.vm as any).loading).toBe(false);
    });

    it("handles API error gracefully (loading stays false)", async () => {
      mockGetStreams.mockRejectedValue(new Error("network error"));

      const wrapper = mountComponent();
      await flushPromises();

      expect((wrapper.vm as any).loading).toBe(false);
    });
  });

  // ── tab filtering ──────────────────────────────────────────────────────────

  describe("tab filtering", () => {
    const setupTables = (wrapper: any) => {
      const vm = wrapper.vm as any;
      vm.jsTransforms = [
        makeTable({ name: "uploaded_table", urlJobs: [] }),
        makeTable({
          name: "url_table",
          urlJobs: [{ id: "job1", status: "completed", url: "http://x.com" }],
        }),
      ];
    };

    it("visibleRows returns all rows when selectedFilter is 'all'", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      setupTables(wrapper);
      const vm = wrapper.vm as any;
      vm.selectedFilter = "all";

      expect(vm.visibleRows.length).toBe(2);
    });

    it("visibleRows returns only file rows when filter is 'uploaded' (no urlJobs)", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      setupTables(wrapper);
      const vm = wrapper.vm as any;
      vm.selectedFilter = "uploaded";

      expect(vm.visibleRows.length).toBe(1);
      expect(vm.visibleRows[0].name).toBe("uploaded_table");
    });

    it("visibleRows returns only url rows when filter is 'file_url' (has urlJobs)", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      setupTables(wrapper);
      const vm = wrapper.vm as any;
      vm.selectedFilter = "file_url";

      expect(vm.visibleRows.length).toBe(1);
      expect(vm.visibleRows[0].name).toBe("url_table");
    });
  });

  // ── text search ────────────────────────────────────────────────────────────

  describe("text search", () => {
    const populateTables = (vm: any) => {
      vm.jsTransforms = [
        makeTable({ name: "alpha_table" }),
        makeTable({ name: "beta_table" }),
        makeTable({ name: "gamma_table" }),
      ];
    };

    it("visibleRows returns all rows when filterQuery is empty", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      populateTables(wrapper.vm as any);
      const vm = wrapper.vm as any;
      vm.filterQuery = "";

      expect(vm.visibleRows.length).toBe(3);
    });

    it("visibleRows filters rows by name", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      populateTables(wrapper.vm as any);
      const vm = wrapper.vm as any;
      vm.filterQuery = "alpha";

      expect(vm.visibleRows.length).toBe(1);
      expect(vm.visibleRows[0].name).toBe("alpha_table");
    });

    it("filterData is case-insensitive", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      const rows = [makeTable({ name: "MyTable" }), makeTable({ name: "other" })];
      const result = vm.filterData(rows, "MYTABLE");

      expect(result.length).toBe(1);
      expect(result[0].name).toBe("MyTable");
    });

    it("filterData returns empty array when no match", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      const rows = [makeTable({ name: "abc" }), makeTable({ name: "xyz" })];
      const result = vm.filterData(rows, "zzz_no_match");

      expect(result).toHaveLength(0);
    });
  });

  // ── add/update form ────────────────────────────────────────────────────────

  describe("add/update form", () => {
    it("names the header create button like the empty-state action", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.find('[data-test="enrichment-tables-add-btn"]').text()).toBe("New table");
    });

    it("clicking add button calls showAddUpdateFn and sets showAddJSTransformDialog to true", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddUpdateFn({});

      expect(vm.showAddJSTransformDialog).toBe(true);
    });

    it("opens the form as a dialog over the list and remounts it on each open", async () => {
      const wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;

      vm.showAddUpdateFn(null);
      await flushPromises();
      const firstKey = vm.formKey;
      expect(wrapper.find('[data-test="enrichment-tables-list-table"]').exists()).toBe(true);
      expect(wrapper.findComponent({ name: "AddEnrichmentTable" }).props("open")).toBe(true);

      vm.hideForm();
      vm.showAddUpdateFn({ name: "t1" });
      await flushPromises();
      expect(vm.formKey).toBe(firstKey + 1);
    });

    it("showAddUpdateFn(null) sets isUpdated to false (new)", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddUpdateFn(null);

      expect(vm.isUpdated).toBe(false);
    });

    it("showAddUpdateFn({ name: 'x', ... }) sets isUpdated to true (update)", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddUpdateFn(makeTable({ name: "existing_table" }));

      expect(vm.isUpdated).toBe(true);
    });
  });

  // ── delete dialog ──────────────────────────────────────────────────────────

  describe("delete dialog", () => {
    it("showDeleteDialogFn(row) sets selectedDelete and confirmDelete", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      const row = makeTable({ name: "to_delete" });

      vm.showDeleteDialogFn(row);

      expect(vm.selectedDelete).toEqual(row);
      expect(vm.confirmDelete).toBe(true);
    });

    it("names the table in bold in the real confirm dialog with a destructive button", async () => {
      const wrapper = mountComponent({
        ConfirmDialog: false,
        ODialog: { template: "<div><slot /></div>" },
      });
      await flushPromises();

      (wrapper.vm as any).showDeleteDialogFn(makeTable({ name: "geo_ip" }));
      await flushPromises();

      const dialog = wrapper
        .findAllComponents(ConfirmDialog)
        .find((c) => c.props("messageKeypath") === "function.deleteEnrichmentTableConfirm");
      expect(dialog?.props("okVariant")).toBe("destructive");
      const name = dialog!.find('[data-test="confirm-dialog-name"]');
      expect(name.text()).toBe("geo_ip");
      expect(name.classes()).toContain("font-semibold");
      expect(dialog!.text()).toContain(
        "Are you sure you want to delete the geo_ip enrichment table?",
      );
    });

    it("confirmDelete is false initially", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      expect((wrapper.vm as any).confirmDelete).toBe(false);
    });
  });

  // ── URL jobs drawer ────────────────────────────────────────────────────────

  describe("URL jobs drawer", () => {
    it("showUrlJobsDialog(row) sets showUrlJobsDialogState to true and selectedTableForUrlJobs", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      const row = makeTable({
        name: "url_table",
        urlJobs: [{ id: "j1", status: "completed", url: "http://example.com" }],
      });

      vm.showUrlJobsDialog(row);

      expect(vm.showUrlJobsDialogState).toBe(true);
      expect(vm.selectedTableForUrlJobs).toEqual(row);
    });
  });

  describe("explore", () => {
    it("opens Logs with quick mode off so every column of the table is selected", async () => {
      mockGetStream.mockResolvedValue({ stats: {} });
      const wrapper = mountComponent();
      await flushPromises();

      await (wrapper.vm as any).exploreEnrichmentTable(makeTable({ name: "svc_owners" }));

      expect(mockPush).toHaveBeenCalledTimes(1);
      const { name, query } = mockPush.mock.calls[0][0];
      expect(name).toBe("logs");
      expect(query).toMatchObject({
        stream: "svc_owners",
        stream_type: "enrichment_tables",
        type: "stream_explorer",
        quick_mode: "false",
      });
    });
  });

  // ── bulk delete ────────────────────────────────────────────────────────────

  describe("bulk delete", () => {
    it("openBulkDeleteDialog() sets confirmBulkDelete to true", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;

      vm.openBulkDeleteDialog();

      expect(vm.confirmBulkDelete).toBe(true);
      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find(
          (c: any) =>
            c.props("title") === i18n.global.t("function.bulkDeleteEnrichmentTablesTitle"),
        );
      expect(dialog!.props("okVariant")).toBe("destructive");
    });

    it("selectedEnrichmentTableIds computed returns array of names from selectedEnrichmentTables", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedEnrichmentTables = [
        makeTable({ name: "table_a" }),
        makeTable({ name: "table_b" }),
      ];

      expect(vm.selectedEnrichmentTableIds).toEqual(["table_a", "table_b"]);
    });
  });

  describe("stream_deleted analytics", () => {
    const trackedDeletes = () =>
      vi.mocked(analytics.track).mock.calls.filter((c) => c[0] === "stream_deleted");

    it("tracks a confirmed single delete", async () => {
      vi.mocked(streamService.delete).mockResolvedValue({ data: { code: 200 } } as any);
      const vm = mountComponent().vm as any;
      await flushPromises();
      vm.showDeleteDialogFn(makeTable({ name: "t1" }));

      vm.deleteLookupTable();
      await flushPromises();

      expect(trackedDeletes()).toEqual([
        ["stream_deleted", { stream_type: "enrichment_tables", count: 1 }],
      ]);
    });

    it("does not track a single delete the server did not confirm", async () => {
      vi.mocked(streamService.delete).mockResolvedValue({ data: { code: 500 } } as any);
      const vm = mountComponent().vm as any;
      await flushPromises();
      vm.showDeleteDialogFn(makeTable({ name: "t1" }));

      vm.deleteLookupTable();
      await flushPromises();

      expect(trackedDeletes()).toEqual([]);
    });

    it("tracks one event per bulk delete, counting only confirmed deletions", async () => {
      vi.mocked(streamService.delete)
        .mockResolvedValueOnce({ data: { code: 200 } } as any)
        .mockRejectedValueOnce({ response: { status: 500 } })
        .mockResolvedValueOnce({ data: { code: 200 } } as any);
      const vm = mountComponent().vm as any;
      await flushPromises();
      vm.selectedEnrichmentTables = ["a", "b", "c"].map((name) => makeTable({ name }));

      vm.bulkDeleteEnrichmentTables();
      await flushPromises();

      expect(trackedDeletes()).toEqual([
        ["stream_deleted", { stream_type: "enrichment_tables", count: 2 }],
      ]);
    });

    it("does not track a bulk delete in which every delete failed", async () => {
      vi.mocked(streamService.delete).mockRejectedValue({ response: { status: 500 } });
      const vm = mountComponent().vm as any;
      await flushPromises();
      vm.selectedEnrichmentTables = ["a", "b"].map((name) => makeTable({ name }));

      vm.bulkDeleteEnrichmentTables();
      await flushPromises();

      expect(streamService.delete).toHaveBeenCalledTimes(2);
      expect(trackedDeletes()).toEqual([]);
    });
  });

  // ── page persistence across editor round trip (OTable pagination-reset fix) ─

  describe("page persistence across editor round trip (OTable pagination-reset fix)", () => {
    // 45 rows / pageSize 20 gives 3 pages, so page 3 is a real target to restore.
    const manyTables = {
      list: Array.from({ length: 45 }, (_, i) => ({
        name: `table${i + 1}`,
        stream_type: "enrichment_tables",
        stats: { doc_num: 10, storage_size: 1, compressed_size: 0.5 },
      })),
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("starts loading=true before the initial fetch resolves", () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      expect((wrapper.vm as any).loading).toBe(true);
    });

    it("defaults currentPage to 1", async () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      await flushPromises();
      expect((wrapper.vm as any).currentPage).toBe(1);
    });

    it("onPageChange updates currentPage", async () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;
      vm.onPageChange(3);
      expect(vm.currentPage).toBe(3);
    });

    it("restorePageIndex reasserts the page via a macrotask (setTimeout(0))", async () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      await flushPromises();
      vi.useFakeTimers();
      const vm = wrapper.vm as any;
      vm.currentPage = 3;
      const restorePage = vi.fn();
      vm.oTableRef = { restorePage };

      vm.restorePageIndex();
      expect(restorePage).not.toHaveBeenCalled();

      // Pending only: the refresh button's age interval would make runAllTimers loop forever.
      vi.runOnlyPendingTimers();
      expect(restorePage).toHaveBeenCalledWith(3);
    });

    it("keeps OTable mounted on its page while the form dialog is open and after Cancel", async () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;

      vm.onPageChange(3);
      await flushPromises();
      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);

      vm.showAddUpdateFn(null);
      await flushPromises();
      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);

      vm.hideForm();
      await flushPromises();

      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);
    });

    it("keeps the page after Save triggers an async refetch that races TanStack's own reset", async () => {
      mockGetStreams.mockResolvedValue(manyTables);
      const wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;

      vm.onPageChange(3);
      await flushPromises();
      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);

      vm.showAddJSTransformDialog = true;
      await flushPromises();

      mockGetStreams.mockResolvedValue(manyTables);
      vm.refreshList();
      await flushPromises();
      // flush the setTimeout(0) macrotask that restorePageIndex scheduled
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);
    });
  });

  // ── navigation ─────────────────────────────────────────────────────────────

  describe("navigation", () => {
    it("hideForm sets showAddJSTransformDialog to false", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddJSTransformDialog = true;

      vm.hideForm();

      expect(vm.showAddJSTransformDialog).toBe(false);
    });

    it("refreshList sets showAddJSTransformDialog to false and calls getLookupTables", async () => {
      const wrapper = mountComponent();
      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddJSTransformDialog = true;

      // Reset call counts from mount
      mockGetStreams.mockClear();

      vm.refreshList();
      await flushPromises();

      expect(vm.showAddJSTransformDialog).toBe(false);
      expect(mockGetStreams).toHaveBeenCalled();
    });
  });

  describe("view state restore", () => {
    it("restores search, tab, page, size and sort", async () => {
      useListViewState("enrichmentTables", {
        filterQuery: "geo",
        filter: "uploaded",
        pageSize: 50,
        currentPage: 2,
        sortBy: "name",
        sortOrder: "desc",
      });
      const wrapper = mountComponent();
      const vm = wrapper.vm as any;
      expect(vm.currentPage).toBe(2);
      await flushPromises();
      expect(vm.filterQuery).toBe("geo");
      expect(vm.selectedFilter).toBe("uploaded");
      expect(vm.selectedPerPage).toBe(50);
      expect(vm.sortBy).toBe("name");
      expect(vm.sortOrder).toBe("desc");
    });

    it("saves changes to the view state", async () => {
      const wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;
      vm.filterQuery = "abc";
      vm.selectedFilter = "file_url";
      await flushPromises();
      const saved: any = useListViewState("enrichmentTables", {});
      expect(saved.filterQuery).toBe("abc");
      expect(saved.filter).toBe("file_url");
    });
  });
});
