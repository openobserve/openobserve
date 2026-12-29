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
import { mount, flushPromises } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import CorrelatedLogsTable from "./CorrelatedLogsTable.vue";
import store from "@/test/unit/helpers/store";
import rootStore from "@/stores";
import { nextTick, ref } from "vue";

const { clipboardMock } = vi.hoisted(() => ({ clipboardMock: vi.fn() }));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: clipboardMock }));

// Mock the useCorrelatedLogs composable
vi.mock("@/composables/useCorrelatedLogs", () => ({
  useCorrelatedLogs: vi.fn(() => ({
    loading: { value: false },
    error: { value: null },
    searchResults: { value: [] },
    pagedResults: { value: [] },
    totalHits: { value: 0 },
    took: { value: 0 },
    currentFilters: { value: {} },
    currentPage: { value: 1 },
    currentTimeRange: { value: { startTime: 0, endTime: 0 } },
    primaryStream: undefined,
    logStreamsCount: { value: 1 },
    hasResults: { value: false },
    isLoading: { value: false },
    hasError: { value: false },
    isEmpty: { value: true },
    fetchCorrelatedLogs: vi.fn(),
    updateFilter: vi.fn(),
    updateFilters: vi.fn(),
    refresh: vi.fn(),
    isMatchedDimension: vi.fn(() => false),
    isAdditionalDimension: vi.fn(() => false),
  })),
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
const assistantEnv = await vi.hoisted(async () => ({
  gate: (await import("vue")).ref("available"),
  add: (await import("vitest")).vi.fn(),
}));
vi.mock("@/composables/assistant/pure", async (importOriginal) => {
  const { computed } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@/composables/assistant/pure")>()),
    useAssistantGate: () => computed(() => assistantEnv.gate.value),
  };
});
vi.mock("@/plugins/logs/logsDoors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/logs/logsDoors")>()),
  addDoorToChat: assistantEnv.add,
  currentUserOrgKey: () => "u|org-a",
}));
vi.mock("@/components/common/O2AIContextAddBtn.vue", () => ({
  default: {
    props: ["label"],
    emits: ["sendToAiChat"],
    template:
      '<button data-test="sparkle-stub" :aria-label="label" @click="$emit(\'sendToAiChat\')" />',
  },
}));

// Mock useServiceCorrelation composable
vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: vi.fn(() => ({
    loadKeyFields: vi.fn().mockResolvedValue({}),
  })),
  clearSemanticGroupsCaches: vi.fn(),
  getSemanticGroupsCacheStatus: vi.fn(),
}));

// Mock OTable
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    template: "<div data-test='tenstack-table'><slot /></div>",
  },
}));

// Mock DimensionFiltersBar component
vi.mock("./DimensionFiltersBar.vue", () => ({
  default: {
    name: "DimensionFiltersBar",
    template: "<div data-test='dimension-filters-bar'><slot /></div>",
  },
}));

const mockTranslations = {
  "search.timestamp": "Timestamp",
  "search.source": "Source",
  "search.showHideColumns": "Show/Hide Columns",
  "correlation.logs.filtersLabel": "Filters",
  "correlation.logs.unstableDimension": "Unstable Dimension",
  "correlation.logs.allValues": "All Values",
  "common.apply": "Apply",
  "assistant.entry.addLogRow": "Add log row to chat",
  "assistant.entry.addField": "Add field to chat",
};

const i18n = createI18n({
  locale: "en",
  legacy: false,
  messages: {
    en: mockTranslations,
  },
});

const withResults = async (rows: any[]) => {
  const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
  (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
    ...mockUseCorrelatedLogs.useCorrelatedLogs(),
    searchResults: { value: rows },
    pagedResults: { value: rows },
    hasResults: { value: true },
    isEmpty: { value: false },
  });
};

describe("CorrelatedLogsTable.vue", () => {
  let wrapper: any;

  const defaultProps = {
    matchedDimensions: { service: "api" },
    additionalDimensions: { region: "us-west" },
    logStreams: [{ name: "test-stream", stream_type: "logs" }],
    sourceStream: "logs",
    sourceType: "logs",
    timeRange: {
      startTime: Date.now() - 3600000,
      endTime: Date.now(),
    },
  };

  const createWrapper = (props = {}, options = {}) => {
    return mount(CorrelatedLogsTable, {
      props: {
        ...defaultProps,
        ...props,
      },
      global: {
        plugins: [i18n, store],
        stubs: {
          OTable: true,
          DimensionFiltersBar: true,
          // Render ODropdown inline so data-test attrs are findable in tests
          ODropdown: {
            name: "ODropdown",
            template:
              '<div class="o-dropdown-stub" v-bind="$attrs"><slot name="trigger" /><slot /></div>',
            emits: ["update:open"],
            props: ["open", "side", "align", "sideOffset"],
          },
          ODropdownItem: {
            name: "ODropdownItem",
            template:
              '<div class="o-dropdown-item-stub" v-bind="$attrs" @click="$emit(\'select\')"><slot /></div>',
            emits: ["select"],
          },
        },
      },
      ...options,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("AI doors (as on main: add to chat only)", () => {
    const mountHovers = async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      const row = { _timestamp: 1234567890, field1: "value1" };
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: { value: [row] },
        pagedResults: { value: [row] },
        hasResults: { value: true },
        isEmpty: { value: false },
      });
      const hover = (id: string, closable: boolean) =>
        `<div data-test="hover-${id}"><slot name="cell-hover-actions" :row='${JSON.stringify(row)}' :column="{ id: '${id}', meta: { closable: ${closable} } }" :active="true" /></div>`;
      wrapper = createWrapper(
        {},
        {
          global: {
            plugins: [i18n, store],
            stubs: {
              DimensionFiltersBar: true,
              OTable: {
                name: "OTable",
                template: `<div>${hover("_timestamp", false)}${hover("field1", true)}</div>`,
              },
            },
          },
        },
      );
      await vi.dynamicImportSettled();
      await flushPromises();
    };

    beforeEach(() => {
      assistantEnv.gate.value = "available";
    });

    it("offers main's sparkle on the timestamp hover and on a field hover, adding the row or the field", async () => {
      await mountHovers();
      const ts = wrapper.find('[data-test="hover-_timestamp"]');
      const field = wrapper.find('[data-test="hover-field1"]');
      expect(ts.findAll('[data-test="sparkle-stub"]')).toHaveLength(1);
      expect(field.findAll('[data-test="sparkle-stub"]')).toHaveLength(1);
      expect(ts.get('[data-test="sparkle-stub"]').attributes("aria-label")).toBe(
        "Add log row to chat",
      );
      expect(field.get('[data-test="sparkle-stub"]').attributes("aria-label")).toBe(
        "Add field to chat",
      );
      expect(wrapper.find('[data-test$="-explain"]').exists()).toBe(false);
      await ts.get('[data-test="sparkle-stub"]').trigger("click");
      expect(assistantEnv.add.mock.lastCall?.[0]).toMatchObject({
        objectKind: "log_row",
        boundOrg: expect.any(String),
      });
      expect(assistantEnv.add.mock.lastCall?.[1]).toBe("u|org-a");
      await field.get('[data-test="sparkle-stub"]').trigger("click");
      expect(assistantEnv.add.mock.lastCall?.[0]).toMatchObject({ objectKind: "log_field" });
    });

    it("hides the sparkle while the assistant is not entitled", async () => {
      assistantEnv.gate.value = "not_entitled";
      await mountHovers();
      expect(wrapper.find('[data-test="sparkle-stub"]').exists()).toBe(false);
    });
  });

  describe("Column Visibility Management", () => {
    it("should initialize visible columns with only timestamp by default", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: {
          value: [{ _timestamp: 1234567890, field1: "value1", field2: "value2" }],
        },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      await nextTick();
      await flushPromises();

      // Initially only timestamp should be visible (key fields mock returns empty)
      expect(wrapper.vm.visibleColumns.has("_timestamp")).toBe(true);
      expect(wrapper.vm.visibleColumns.size).toBe(1);
    });

    it("should include key fields in default columns when they match available fields", async () => {
      // Mock loadKeyFields to return matching key fields for logs
      const mockUseSC = await import("@/composables/useServiceCorrelation");
      vi.mocked(mockUseSC.useServiceCorrelation).mockReturnValue({
        loadKeyFields: vi.fn().mockResolvedValue({
          logs: { fields: ["field1"], groups: [] },
        }),
        clearSemanticGroupsCaches: vi.fn(),
        getSemanticGroupsCacheStatus: vi.fn(),
      } as any);

      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: {
          value: [{ _timestamp: 1234567890, field1: "value1", field2: "value2" }],
        },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      await nextTick();
      await flushPromises();

      expect(wrapper.vm.visibleColumns.has("_timestamp")).toBe(true);
      expect(wrapper.vm.visibleColumns.has("field1")).toBe(true);
      expect(wrapper.vm.visibleColumns.size).toBe(2);
    });

    it("should fall back to source column when no key fields match available fields", async () => {
      // Mock loadKeyFields to return key fields that don't exist in data
      const mockUseSC = await import("@/composables/useServiceCorrelation");
      vi.mocked(mockUseSC.useServiceCorrelation).mockReturnValue({
        loadKeyFields: vi.fn().mockResolvedValue({
          logs: { fields: ["nonexistent_field"], groups: [] },
        }),
        clearSemanticGroupsCaches: vi.fn(),
        getSemanticGroupsCacheStatus: vi.fn(),
      } as any);

      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: {
          value: [{ _timestamp: 1234567890, field1: "value1" }],
        },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      await nextTick();
      await flushPromises();

      // Should only have _timestamp (fallback to source column behavior)
      expect(wrapper.vm.visibleColumns.has("_timestamp")).toBe(true);
      expect(wrapper.vm.visibleColumns.has("field1")).toBe(false);
      expect(wrapper.vm.visibleColumns.size).toBe(1);
    });

    it("should not override user-customized columns when key fields load", async () => {
      const mockUseSC = await import("@/composables/useServiceCorrelation");
      vi.mocked(mockUseSC.useServiceCorrelation).mockReturnValue({
        loadKeyFields: vi.fn().mockResolvedValue({
          logs: { fields: ["field1"], groups: [] },
        }),
        clearSemanticGroupsCaches: vi.fn(),
        getSemanticGroupsCacheStatus: vi.fn(),
      } as any);

      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: {
          value: [{ _timestamp: 123, field1: "a", field2: "b" }],
        },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      // Simulate user having previously customized columns (e.g., from localStorage)
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field2"]);
      await nextTick();
      await flushPromises();

      // Should respect user's customization (field2), not replace with key fields (field1)
      expect(wrapper.vm.visibleColumns.has("_timestamp")).toBe(true);
      expect(wrapper.vm.visibleColumns.has("field2")).toBe(true);
      expect(wrapper.vm.visibleColumns.has("field1")).toBe(false);
    });

    it("should toggle column visibility when toggleColumnVisibility is called", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1"]);

      // Toggle field1 off
      wrapper.vm.toggleColumnVisibility("field1");
      await nextTick();
      expect(wrapper.vm.visibleColumns.has("field1")).toBe(false);

      // Toggle field1 back on
      wrapper.vm.toggleColumnVisibility("field1");
      await nextTick();
      expect(wrapper.vm.visibleColumns.has("field1")).toBe(true);
    });

    it("should not allow hiding timestamp column", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);

      wrapper.vm.toggleColumnVisibility("_timestamp");
      await nextTick();

      // Timestamp should still be visible
      expect(wrapper.vm.visibleColumns.has("_timestamp")).toBe(true);
    });
  });

  describe("Source Column Display", () => {
    it("should show source column when only timestamp is visible", async () => {
      await withResults([{ _timestamp: 1, field1: "a" }]);
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);

      const columns = wrapper.vm.tableColumns;
      const sourceColumn = columns.find((col: any) => col.id === "source");

      expect(sourceColumn).toBeDefined();
      expect(sourceColumn.header).toBe("_source");
    });

    it("should keep the source column last, filling the width, when other fields are visible", async () => {
      await withResults([{ _timestamp: 1, field1: "a" }]);
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1"]);

      const columns = wrapper.vm.tableColumns;
      const last = columns[columns.length - 1];

      expect(columns.map((col: any) => col.id)).toEqual(["_timestamp", "field1", "source"]);
      expect(last.id).toBe("source");
      expect(last.meta.autoWidth).toBe(true);
      expect(last.enableResizing).toBe(false);
    });
  });

  describe("Add Field to Table", () => {
    it("should add field to visible columns when handleAddFieldToTable is called", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);

      wrapper.vm.handleAddFieldToTable("newField");
      await nextTick();

      expect(wrapper.vm.visibleColumns.has("newField")).toBe(true);
    });

    it("should show info notification when field already exists", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "existingField"]);

      wrapper.vm.handleAddFieldToTable("existingField");
      await nextTick();

      // Field should still be there (not duplicated)
      expect(wrapper.vm.visibleColumns.has("existingField")).toBe(true);
      expect(wrapper.vm.visibleColumns.size).toBe(2);
    });
  });

  describe("Close Column", () => {
    it("should remove column from visible columns when handleCloseColumn is called", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1", "field2"]);

      wrapper.vm.handleCloseColumn({ id: "field1" });
      await nextTick();

      expect(wrapper.vm.visibleColumns.has("field1")).toBe(false);
      expect(wrapper.vm.visibleColumns.has("field2")).toBe(true);
    });

    it("should handle column definition with name property", async () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1"]);

      wrapper.vm.handleCloseColumn({ name: "field1" });
      await nextTick();

      expect(wrapper.vm.visibleColumns.has("field1")).toBe(false);
    });
  });

  describe("Table Columns Generation", () => {
    it("should generate timestamp column with correct properties", () => {
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);

      const columns = wrapper.vm.tableColumns;
      const timestampColumn = columns.find((col: any) => col.id === "_timestamp");

      expect(timestampColumn).toBeDefined();
      expect(timestampColumn.sortable).toBeUndefined();
      expect(timestampColumn.size).toBe(236);
      expect(timestampColumn.enableResizing).toBe(false);
      expect(timestampColumn.meta.closable).toBe(false);
    });
  });

  describe("Dimension Filters", () => {
    it("should call updateFilters when handleApplyFilters is called", async () => {
      const mockUpdateFilters = vi.fn();
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        updateFilters: mockUpdateFilters,
      });

      wrapper = createWrapper();
      wrapper.vm.pendingFilters = { service: "api", region: "us-west" };

      wrapper.vm.handleApplyFilters();
      await nextTick();

      expect(mockUpdateFilters).toHaveBeenCalledWith({
        service: "api",
        region: "us-west",
      });
    });
  });

  describe("Row Expansion", () => {
    it("should expand row when handleExpandRow is called for collapsed row", async () => {
      wrapper = createWrapper();
      const row = { _timestamp: 123, field: "value" };

      wrapper.vm.handleExpandRow(row);
      await nextTick();

      expect(wrapper.vm.expandedRows.length).toBe(1);
      expect(wrapper.vm.expandedRows[0]).toStrictEqual(row);
    });

    it("should collapse row when handleExpandRow is called for expanded row", async () => {
      wrapper = createWrapper();
      const row = { _timestamp: 123, field: "value" };
      wrapper.vm.expandedRows = [row];

      wrapper.vm.handleExpandRow(row);
      await nextTick();

      expect(wrapper.vm.expandedRows).not.toContain(row);
    });

    describe("expand on row click", () => {
      const expandOnRowClickFn = (w: any) => {
        const table = w.findComponent({ name: "OTable" });
        return (table.vm.$attrs["expand-on-row-click"] ?? table.vm.$attrs.expandOnRowClick) as (
          row: any,
        ) => boolean;
      };

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("expands the row on a plain click", () => {
        vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "" } as Selection);
        wrapper = createWrapper();
        expect(expandOnRowClickFn(wrapper)({ _timestamp: 1 })).toBe(true);
      });

      it("does not expand the row when the click ends a text selection", () => {
        vi.spyOn(window, "getSelection").mockReturnValue({
          toString: () => "selected text",
        } as Selection);
        wrapper = createWrapper();
        expect(expandOnRowClickFn(wrapper)({ _timestamp: 1 })).toBe(false);
      });
    });
  });

  describe("Computed Properties", () => {
    it("should compute availableFields from search results", async () => {
      const mockResults = [
        { _timestamp: 123, field1: "a", field2: "b" },
        { _timestamp: 456, field1: "c", field3: "d" },
      ];

      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: { value: mockResults },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      await nextTick();

      const fields = wrapper.vm.availableFields;
      expect(fields).toContain("_timestamp");
      expect(fields).toContain("field1");
      expect(fields).toContain("field2");
      expect(fields).toContain("field3");
    });

    it("keeps _timestamp selected after selecting all and deselecting all fields", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        searchResults: {
          value: [{ _timestamp: 123, field1: "a", field2: "b" }],
        },
        hasResults: { value: true },
      });

      wrapper = createWrapper();
      await nextTick();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);

      wrapper.vm.toggleSelectAll();
      await nextTick();
      expect([...wrapper.vm.visibleColumns].sort()).toEqual(["_timestamp", "field1", "field2"]);

      wrapper.vm.toggleSelectAll();
      await nextTick();
      expect([...wrapper.vm.visibleColumns]).toEqual(["_timestamp"]);
    });
  });

  describe("hasPendingChanges computed", () => {
    it("should be false when pendingFilters matches currentFilters", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        currentFilters: { value: { service: "api" } },
      });

      wrapper = createWrapper();
      wrapper.vm.pendingFilters = { service: "api" };
      await nextTick();

      expect(wrapper.vm.hasPendingChanges).toBe(false);
    });

    it("should be true when pendingFilters differs from currentFilters", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        currentFilters: { value: { service: "api" } },
      });

      wrapper = createWrapper();
      wrapper.vm.pendingFilters = { service: "new-api" };
      await nextTick();

      expect(wrapper.vm.hasPendingChanges).toBe(true);
    });
  });

  describe("highlightQuery computed", () => {
    it("should exclude SELECT_ALL_VALUE (*) from highlight query", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        currentFilters: { value: { service: "_o2_all_", region: "us-west" } },
      });

      wrapper = createWrapper();
      await nextTick();

      const query = wrapper.vm.highlightQuery;
      // service = SELECT_ALL_VALUE should be excluded
      expect(query).not.toContain("service");
    });

    it("should exclude fields starting with underscore from highlight query", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        currentFilters: { value: { _timestamp: "12345", service: "api" } },
      });

      wrapper = createWrapper();
      await nextTick();

      const query = wrapper.vm.highlightQuery;
      expect(query).not.toContain("_timestamp");
    });

    it("should return empty string when all filters are wildcards", async () => {
      const mockUseCorrelatedLogs = await import("@/composables/useCorrelatedLogs");
      (mockUseCorrelatedLogs.useCorrelatedLogs as any).mockReturnValue({
        ...mockUseCorrelatedLogs.useCorrelatedLogs(),
        currentFilters: { value: { service: "_o2_all_" } },
      });

      wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.highlightQuery).toBe("");
    });
  });

  describe("getFilterOptions", () => {
    it("should always include wildcard option", () => {
      wrapper = createWrapper();
      const options = wrapper.vm.getFilterOptions("service", "api");
      expect(options.some((o: any) => o.value === "_o2_all_")).toBe(true);
    });

    it("should include original matched dimension value", () => {
      wrapper = createWrapper({
        matchedDimensions: { service: "api" },
      });
      const options = wrapper.vm.getFilterOptions("service", "api");
      expect(options.some((o: any) => o.value === "api")).toBe(true);
    });

    it("should include current value when different from original", () => {
      wrapper = createWrapper({
        matchedDimensions: { service: "api" },
      });
      const options = wrapper.vm.getFilterOptions("service", "different-api");
      expect(options.some((o: any) => o.value === "different-api")).toBe(true);
    });

    it("should not duplicate values in options", () => {
      wrapper = createWrapper({
        matchedDimensions: { service: "api" },
      });
      const options = wrapper.vm.getFilterOptions("service", "api");
      const values = options.map((o: any) => o.value);
      const uniqueValues = new Set(values);
      expect(values.length).toBe(uniqueValues.size);
    });
  });

  describe("Drag and Drop Column Reordering", () => {
    it("should reorder columns when handleDrop is called", async () => {
      wrapper = createWrapper();
      wrapper.vm.columnOrder = ["_timestamp", "field1", "field2", "field3"];
      wrapper.vm.draggedIndex = 1; // dragging "field1"

      const mockEvent = { preventDefault: vi.fn() } as unknown as DragEvent;
      wrapper.vm.handleDrop(mockEvent, 3); // dropping at index 3
      await nextTick();

      expect(wrapper.vm.columnOrder).toEqual(["_timestamp", "field2", "field3", "field1"]);
    });

    it("should not reorder when draggedIndex is null", async () => {
      wrapper = createWrapper();
      wrapper.vm.columnOrder = ["_timestamp", "field1"];
      wrapper.vm.draggedIndex = null;

      const mockEvent = { preventDefault: vi.fn() } as unknown as DragEvent;
      wrapper.vm.handleDrop(mockEvent, 0);
      await nextTick();

      expect(wrapper.vm.columnOrder).toEqual(["_timestamp", "field1"]);
    });
  });

  describe("Copy", () => {
    it("copies a text cell value without surrounding quotes", () => {
      wrapper = createWrapper();

      wrapper.vm.handleCopy("slackb.com");

      expect(clipboardMock).toHaveBeenCalledWith(
        "slackb.com",
        expect.anything(),
        expect.anything(),
      );
    });

    it("still copies an object as JSON", () => {
      wrapper = createWrapper();

      wrapper.vm.handleCopy({ env: "prod" });

      expect(clipboardMock).toHaveBeenCalledWith(
        '{"env":"prod"}',
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("Wrap Button", () => {
    it("should toggle wrapTableCells when wrap button is clicked", async () => {
      wrapper = createWrapper();
      expect(wrapper.vm.wrapTableCells).toBe(false);

      // Trigger click directly on the element found by data-test
      const btn = wrapper.find('[data-test="correlated-logs-table-wrap-content-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      await nextTick();

      expect(wrapper.vm.wrapTableCells).toBe(true);
    });
  });

  describe("columnMaxCap computed", () => {
    it("caps a field column at the width beside the timestamp, less a scrollbar", async () => {
      wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.columnMaxCap).toBe(Math.max(0, wrapper.vm.containerWidth - 236 - 30));
    });
  });

  describe("logs page table settings", () => {
    it("keeps a field column at least 150px wide in a narrow panel", async () => {
      const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        font: "",
        measureText: (s: string) => ({ width: s.length * 7 }),
      } as any);
      await withResults([{ _timestamp: 1, field1: "x".repeat(400) }]);
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.containerWidth = 200;
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1"]);
      await nextTick();

      expect(wrapper.vm.columnMaxCap).toBe(0);
      expect(wrapper.vm.tableColumns.find((col: any) => col.id === "field1").size).toBe(150);

      wrapper.vm.containerWidth = 5000;
      await nextTick();
      expect(wrapper.vm.tableColumns.find((col: any) => col.id === "field1").size).toBe(800);
      getContext.mockRestore();
    });

    it("passes the dense row height and no sorting to its own table", async () => {
      await withResults([{ _timestamp: 1, stream_name: "a" }]);
      wrapper = createWrapper();
      await nextTick();

      const table = wrapper.find('[data-test="correlated-logs-table-results"]');
      expect(table.exists()).toBe(true);
      expect(table.attributes("row-height")).toBe("20");
      expect(table.attributes("sorting")).toBe("none");
      expect(table.classes()).toContain("logs-results-otable");
    });

    it("hides the stream column when every hit comes from one stream", async () => {
      await withResults([
        { _timestamp: 1, stream_name: "a" },
        { _timestamp: 2, stream_name: "a" },
      ]);
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp"]);
      await nextTick();

      const ids = wrapper.vm.tableColumns.map((col: any) => col.id);
      expect(ids).toEqual(["_timestamp", "source"]);
      expect(wrapper.vm.availableFields).not.toContain("stream_name");
    });

    it("shows the stream column beside the timestamp when hits span streams", async () => {
      await withResults([
        { _timestamp: 1, stream_name: "a", field1: "x" },
        { _timestamp: 2, stream_name: "b", field1: "y" },
      ]);
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["_timestamp", "field1"]);
      await nextTick();

      const columns = wrapper.vm.tableColumns;
      expect(columns.map((col: any) => col.id)).toEqual([
        "_timestamp",
        "stream_name",
        "field1",
        "source",
      ]);
      expect(columns[1].size).toBe(180);
      expect(columns[1].meta.closable).toBe(false);
      expect(columns.every((col: any) => !col.sortable)).toBe(true);
      expect(wrapper.vm.availableFields).not.toContain("stream_name");
    });

    it("still shows the stream column when the timestamp column is hidden", async () => {
      await withResults([
        { _timestamp: 1, stream_name: "a", field1: "x" },
        { _timestamp: 2, stream_name: "b", field1: "y" },
      ]);
      wrapper = createWrapper();
      wrapper.vm.visibleColumns = new Set(["field1"]);
      await nextTick();

      expect(wrapper.vm.tableColumns.map((col: any) => col.id)).toEqual([
        "stream_name",
        "field1",
        "source",
      ]);
    });

    it("stores only real fields when the table reports a header drag", async () => {
      await withResults([{ _timestamp: 1, stream_name: "a", field1: "x", field2: "y" }]);
      wrapper = createWrapper();
      await nextTick();

      wrapper.vm.handleColumnOrderChange([
        "_timestamp",
        "source",
        "stream_name",
        "field2",
        "field1",
      ]);

      expect(wrapper.vm.columnOrder).toEqual(["_timestamp", "field2", "field1"]);
    });
  });

  describe("severity spine and the inference kill switch (F3)", () => {
    afterEach(() => {
      rootStore.commit("setConfig", {});
    });

    const statusColorFn = (w: any) => {
      const table = w.findComponent({ name: "OTable" });
      return (table.vm.$attrs["get-row-status-color"] ?? table.vm.$attrs.getRowStatusColor) as (
        row: any,
      ) => string;
    };

    it("paints no inferred spine when /config disables inference before any Logs mount", () => {
      rootStore.commit("setConfig", { ui_logs_severity_inference: false });
      wrapper = createWrapper();
      const colour = statusColorFn(wrapper);
      expect(colour({ message: "[ERROR] x" })).toBe("transparent");
      expect(colour({ level: "error" })).toBe("var(--color-log-severity-error-indicator)");
    });

    it("infers a solid spine when the flag is absent", () => {
      rootStore.commit("setConfig", {});
      wrapper = createWrapper();
      expect(statusColorFn(wrapper)({ message: "[WARN] y" })).toBe(
        "var(--color-log-severity-warning-indicator)",
      );
    });
  });

  it("keeps its pager in view only for a host that asks for it", async () => {
    await withResults([{ _timestamp: 1, message: "x" }]);
    const logs = vi.mocked((await import("@/composables/useCorrelatedLogs")).useCorrelatedLogs);
    logs.mockReturnValue({ ...(logs as any)(), totalPages: ref(4), currentPage: ref(1) } as any);
    wrapper = createWrapper();
    await flushPromises();
    const pager = () => wrapper.find('[data-test="correlated-logs-pagination"]');
    expect(pager().classes()).not.toContain("sticky");
    expect(wrapper.classes()).toContain("overflow-hidden");

    await wrapper.setProps({ stickyPagination: true });
    expect(pager().classes()).toEqual(expect.arrayContaining(["sticky", "bottom-0"]));
    expect(wrapper.classes()).not.toContain("overflow-hidden");
  });

  describe("readable lines (opt-in)", () => {
    const columnsOf = (w: any) =>
      w
        .findComponent({ name: "OTable" })
        .vm.$attrs.columns.map((column: { id: string }) => column.id);
    const header = (w: any) => w.findComponent({ name: "CorrelationEventHeader" });

    it("shows time, stream and message, and leaves the header to the host", async () => {
      await withResults([{ _timestamp: 1, message: "timeout" }]);
      wrapper = createWrapper({ readable: true, hideHeader: true });
      await flushPromises();
      const ids = columnsOf(wrapper);
      expect(ids[0]).toBe("_timestamp");
      expect(ids.at(-1)).toBe("log_message");
      expect(ids).toHaveLength(3);
      expect(header(wrapper).exists()).toBe(false);
    });

    it("changes nothing for hosts that don't ask for it", async () => {
      await withResults([{ _timestamp: 1, message: "timeout" }]);
      wrapper = createWrapper();
      await flushPromises();
      expect(columnsOf(wrapper)).not.toContain("log_message");
      expect(header(wrapper).exists()).toBe(true);
    });

    it("reports the time of the line under the pointer", async () => {
      await withResults([{ _timestamp: 7, message: "timeout" }]);
      wrapper = createWrapper({ readable: true });
      await flushPromises();
      const table = wrapper.findComponent({ name: "OTable" }).vm.$attrs;
      table.onRowMouseenter({ _timestamp: 7 });
      table.onRowMouseleave();
      expect(wrapper.emitted("rowHover")).toEqual([[7], [null]]);
    });
  });
});
