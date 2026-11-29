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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { nextTick } from "vue";
import { applyFilterTerm } from "@/utils/traces/filterUtils";

const node = document.createElement("div");
node.setAttribute("id", "app");
node.style.height = "1024px";
document.body.appendChild(node);

// ── vi.mock calls must be at the top level so Vitest can hoist them ──────────

// Mock useTraces composable — vi.mock (not vi.doMock) so it is hoisted
vi.mock("@/composables/useTraces", async () => {
  const { reactive, ref } = await import("vue");
  return {
    default: () => ({
      searchObj: reactive(mockSearchObj),
      tracesParser: ref(null),
      updatedLocalLogFilterField: vi.fn(),
    }),
    DEFAULT_TRACE_COLUMNS: {
      traces: ["service_name", "operation_name", "duration", "spans", "status", "service_latency"],
      spans: ["service_name", "operation_name", "duration", "status", "status_code", "method"],
    },
  };
});

const fieldExpansionReset = vi.hoisted(() => vi.fn());

const fieldValuesApi = vi.hoisted(() => ({
  fetchFieldValues: vi.fn(),
  cancelFieldStream: vi.fn(),
  resetFieldValues: vi.fn(),
  fetchPercentiles: vi.fn(),
  cancelPercentileFetch: vi.fn(),
}));

vi.mock("@/composables/useFieldValuesStream", async () => {
  const { ref } = await import("vue");
  return {
    default: () => ({
      fieldValues: ref({}),
      fetchFieldValues: fieldValuesApi.fetchFieldValues,
      cancelFieldStream: fieldValuesApi.cancelFieldStream,
      resetFieldValues: fieldValuesApi.resetFieldValues,
    }),
  };
});

vi.mock("@/composables/useDurationPercentiles", async (importOriginal) => {
  const { ref } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@/composables/useDurationPercentiles")>()),
    default: () => ({
      percentiles: ref({ p25: null, p50: null, p75: null, p95: null, p99: null, max: null }),
      isLoading: ref(false),
      errMsg: ref(""),
      fetchPercentiles: fieldValuesApi.fetchPercentiles,
      cancelFetch: fieldValuesApi.cancelPercentileFetch,
    }),
  };
});

// Mock stream service
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      tracesFieldValues: vi.fn(),
      fieldValues: vi.fn(),
    },
  });
});

const mockFetchStream = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetchStream,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

// Mock SQL parser
vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: () =>
      Promise.resolve({
        astify: vi.fn().mockReturnValue({
          type: "select",
          columns: "*",
          from: [{ table: "test_stream" }],
          where: {
            type: "binary_expr",
            operator: "IN",
            left: { column: "service_name" },
            right: { value: ["service1", "service2"] },
          },
        }),
        sqlify: vi
          .fn()
          .mockReturnValue(
            "SELECT * FROM test_stream WHERE service_name IN ('service1', 'service2')",
          ),
      }),
  }),
}));

// Mock zincutils
vi.mock("@/utils/zincutils", async (importOriginal: any) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getImageURL: vi.fn().mockReturnValue("/test-image.png"),
    formatLargeNumber: vi.fn().mockImplementation((num: any) => num.toString()),
    b64EncodeUnicode: vi.fn().mockImplementation((str: string) => btoa(str)),
    mergeRoutes: vi
      .fn()
      .mockImplementation((route1: any, route2: any) => [...(route1 || []), ...(route2 || [])]),
  };
});

// ── Shared mock state — must be defined before the vi.mock factory runs ──────
// The factory for useTraces references mockSearchObj via closure.
const mockFieldValues = {
  service_name: {
    values: [],
    selectedValues: [],
    isLoading: false,
    isOpen: false,
    size: 5,
    searchKeyword: "",
  },
  operation_name: {
    values: [],
    selectedValues: [],
    isLoading: false,
    isOpen: false,
    size: 5,
    searchKeyword: "",
  },
  custom_field: {
    values: [],
    selectedValues: [],
    isLoading: false,
    isOpen: false,
    size: 5,
    searchKeyword: "",
  },
};

const mockSearchObj: any = {
  data: {
    stream: {
      selectedStream: { label: "test_stream", value: "test_stream" },
      selectedFields: ["field1", "field2"],
      streamLists: [
        { label: "stream1", value: "stream1" },
        { label: "stream2", value: "stream2" },
        { label: "test_stream", value: "test_stream" },
      ],
      filterField: "",
      addToFilter: "",
      sqlFieldFilter: null as { field: string; values: string[]; exclude: boolean } | null,
      fieldValues: mockFieldValues,
    },
    editorValue: "",
    advanceFiltersQuery: "",
    query: "",
    datetime: {
      startTime: Date.now() - 900000,
      endTime: Date.now(),
    },
    resultGrid: {
      currentPage: 0,
    },
  },
  meta: {
    resultGrid: {
      wrapCells: false,
    },
    searchMode: "traces",
  },
  organizationIdentifier: "default",
  loadingStream: false,
};

// ── Import component AFTER all vi.mock calls ─────────────────────────────────
import IndexList from "@/plugins/traces/IndexList.vue";
import en from "@/locales/languages/en-US.json";

// ── Reusable mount factory ────────────────────────────────────────────────────
function mountIndexList(props: Record<string, unknown> = {}) {
  return mount(IndexList, {
    attachTo: "#app",
    props: {
      fieldList: [
        {
          name: "field1",
          label: "Field 1",
          showValues: false,
          ftsKey: true,
        },
        {
          name: "service_name",
          label: "Service Name",
          showValues: true,
          ftsKey: false,
        },
        {
          name: "operation_name",
          label: "Operation Name",
          showValues: true,
          ftsKey: false,
        },
        {
          name: "custom_field",
          label: "Custom Field",
          showValues: true,
          ftsKey: false,
        },
      ],
      ...props,
    },
    global: {
      plugins: [i18n, router],
      provide: { store },
      stubs: {
        // GroupedFieldList stub renders the field-row slot for each field
        GroupedFieldList: {
          template: `<div data-test="grouped-field-list">
            <slot
              v-for="(row, idx) in fields"
              :key="idx"
              name="field-row"
              :row="row"
            />
            <slot name="before-list" />
            <slot name="after-list" :currentPage="1" :totalPages="1" :isFirstPage="true" :isLastPage="true" />
            <slot name="loading" />
          </div>`,
          props: [
            "fields",
            "search",
            "loading",
            "theme",
            "showPagination",
            "pageSize",
            "currentPage",
          ],
        },
        // FieldRow stub exposes the expansion slot so FieldExpansion renders
        FieldRow: {
          name: "FieldRow",
          template: '<div class="field_list"><slot name="expansion" :field="field" /></div>',
          props: [
            "field",
            "selectedFields",
            "timestampColumn",
            "theme",
            "showQuickMode",
            "showVisibilityToggle",
            "showGroupBy",
            "showFilterIcon",
            "grouped",
          ],
          emits: ["group-by"],
        },
        FieldExpansion: {
          name: "FieldExpansion",
          template:
            '<div data-test="field-expansion">Field Expansion<slot name="caption" /><slot name="body" /></div>',
          methods: { reset: fieldExpansionReset },
          props: [
            "field",
            "fieldValues",
            "activeIncludeValues",
            "activeExcludeValues",
            "selectedFields",
            "showVisibilityToggle",
            "showFilterIcon",
            "showMultiSelect",
            "showQuickMode",
            "valueMapper",
            "showGroupBy",
            "grouped",
          ],
          emits: ["group-by"],
        },
        OTable: {
          template: `<div data-test-stub='o-table' :data-test='$attrs["data-test"]'>
            <div data-test="table-top"><slot name="top"></slot></div>
            <div data-test="table-body">
              <slot name="cell-name" v-for="row in data" :key="row.name" v-bind="{row: row}"></slot>
            </div>
          </div>`,
          props: ["data", "columns", "rowKey", "pagination", "showGlobalFilter", "rowClass"],
          emits: ["row-click"],
        },
      },
    },
  });
}

describe("IndexList Component", () => {
  let wrapper: VueWrapper;
  let mockStreamService: any;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Reset shared mock state to known defaults before each test
    mockSearchObj.data.stream.selectedStream = {
      label: "test_stream",
      value: "test_stream",
    };
    mockSearchObj.data.stream.selectedFields = ["field1", "field2"];
    mockSearchObj.data.query = "";
    mockSearchObj.data.editorValue = "";
    mockSearchObj.data.resultGrid.currentPage = 0;
    mockSearchObj.data.stream.addToFilter = "";
    mockSearchObj.data.stream.sqlFieldFilter = null;
    mockSearchObj.loadingStream = false;

    // Setup mock stream service
    const { default: streamService } = await import("@/services/stream");
    mockStreamService = streamService;

    mockStreamService.tracesFieldValues.mockResolvedValue({
      data: {
        hits: [
          {
            field: "service_name",
            values: [
              { zo_sql_key: "service1", zo_sql_num: 100 },
              { zo_sql_key: "service2", zo_sql_num: 200 },
            ],
          },
        ],
      },
    });

    mockStreamService.fieldValues.mockResolvedValue({
      data: {
        hits: [
          {
            field: "custom_field",
            values: [
              { zo_sql_key: "value1", zo_sql_num: 50 },
              { zo_sql_key: "value2", zo_sql_num: 75 },
            ],
          },
        ],
      },
    });

    wrapper = mountIndexList();

    await flushPromises();
    await wrapper.vm.$nextTick();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  describe("Component Mounting", () => {
    it("should mount successfully", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it("should render stream select dropdown", () => {
      const streamSelect = wrapper.find('[data-test="log-search-index-list-select-stream"]');
      expect(streamSelect.exists()).toBe(true);
    });

    it("should render fields table", () => {
      const fieldsTable = wrapper.find('[data-test="log-search-index-list-fields-table"]');
      expect(fieldsTable.exists()).toBe(true);
    });

    it("should render GroupedFieldList for field display", () => {
      const groupedFieldList = wrapper.find('[data-test="grouped-field-list"]');
      expect(groupedFieldList.exists()).toBe(true);
    });
  });

  describe("Props and Data", () => {
    it("should receive fieldList prop correctly", () => {
      expect(wrapper.props("fieldList")).toHaveLength(4);
      expect((wrapper.props("fieldList") as any[])[0].name).toBe("field1");
      expect((wrapper.props("fieldList") as any[])[1].name).toBe("service_name");
    });

    it("should have searchObj available", () => {
      expect(wrapper.vm.searchObj).toBeDefined();
      expect(wrapper.vm.searchObj.data).toBeDefined();
      expect(wrapper.vm.searchObj.data.stream).toBeDefined();
    });

    it("should have streamOptions available as array", () => {
      expect(Array.isArray(wrapper.vm.streamOptions)).toBe(true);
    });
  });

  describe("Field Display", () => {
    it("should display fields in the table", () => {
      const fieldCells = wrapper.findAll(".field_list");
      expect(fieldCells.length).toBeGreaterThan(0);
    });

    it("should show FieldExpansion for fields with showValues=true", () => {
      const basicFilters = wrapper.findAll('[data-test="field-expansion"]');
      expect(basicFilters.length).toBeGreaterThan(0);
    });
  });

  describe("Field value count caption", () => {
    const captions = () => wrapper.findAll('[data-test="traces-field-values-count-caption"]');

    const valueFields = [
      { name: "service_name", label: "Service Name", showValues: true, ftsKey: false },
      { name: "duration", label: "Duration", showValues: true, ftsKey: false },
    ];

    it("says the value counts are spans in the Traces view", () => {
      expect(captions().length).toBeGreaterThan(0);
      expect(captions()[0].text()).toBe("Counts are spans with this value, in the current range");
    });

    it("says the value counts are spans in the Spans view", async () => {
      wrapper.unmount();
      mockSearchObj.meta.searchMode = "spans";
      try {
        wrapper = mountIndexList();
        await flushPromises();
        expect(captions().length).toBeGreaterThan(0);
        expect(captions()[0].text()).toBe("Counts are spans with this value, in the current range");
      } finally {
        mockSearchObj.meta.searchMode = "traces";
      }
    });

    it.each(["traces", "spans"])("is not shown for duration in the %s view", async (mode) => {
      wrapper.unmount();
      mockSearchObj.meta.searchMode = mode;
      try {
        wrapper = mountIndexList({ fieldList: valueFields });
        await flushPromises();
        expect(captions()).toHaveLength(1);
      } finally {
        mockSearchObj.meta.searchMode = "traces";
      }
    });
  });

  describe("Stream Selection", () => {
    it("should show correct stream in dropdown", () => {
      const streamSelect = wrapper.find('[data-test="log-search-index-list-select-stream"]');
      expect(streamSelect.exists()).toBe(true);
    });

    it("holds back the select-stream label while the list loads, so picking the stream shifts nothing", async () => {
      const label = () =>
        wrapper
          .findAllComponents({ name: "OSelect" })
          .find((c) => c.attributes("data-test") === "log-search-index-list-select-stream")
          ?.props("label");
      wrapper.unmount();
      mockSearchObj.data.stream.selectedStream = { label: "", value: "" };
      mockSearchObj.loadingStream = true;
      wrapper = mountIndexList();
      await flushPromises();
      expect(label()).toBe("");

      wrapper.unmount();
      mockSearchObj.loadingStream = false;
      wrapper = mountIndexList();
      await flushPromises();
      expect(label()).toBeTruthy();
    });
  });

  describe("Set by assistant", () => {
    const tag = () => wrapper.find('[data-test="traces-assistant-set-stream"]');

    it("labels the stream the assistant set", async () => {
      expect(tag().exists()).toBe(false);
      wrapper.unmount();
      wrapper = mountIndexList({ assistantSet: new Set(["stream"]) });
      await flushPromises();
      expect(tag().text()).toContain("Set by assistant");
      expect(tag().attributes("aria-label")).toBe(`Stream was set by ${en.brand.autobot}`);
    });

    it("reports the label cleared when the user picks another stream", async () => {
      wrapper.unmount();
      wrapper = mountIndexList({ assistantSet: new Set(["stream", "time"]) });
      await flushPromises();
      wrapper.vm.onStreamChange("other");
      expect(wrapper.emitted("assistant-set-cleared")).toEqual([["stream"]]);
    });

    it("reports nothing when the stream was not the assistant's", async () => {
      wrapper.unmount();
      wrapper = mountIndexList({ assistantSet: new Set(["time"]) });
      await flushPromises();
      wrapper.vm.onStreamChange("other");
      expect(wrapper.emitted("assistant-set-cleared")).toBeUndefined();
    });
  });

  describe("Field Search", () => {
    it("should update filterField in searchObj when GroupedFieldList emits update:search", async () => {
      // The search is now managed by GroupedFieldList internally and exposed via
      // the @update:search event which writes to searchObj.data.stream.filterField
      expect(wrapper.vm.searchObj.data.stream.filterField).toBe("");
      wrapper.vm.searchObj.data.stream.filterField = "service";
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.searchObj.data.stream.filterField).toBe("service");
    });

    it("should pass filterField from searchObj to GroupedFieldList as search prop", () => {
      // filterField is now managed by GroupedFieldList internally via the search prop
      mockSearchObj.data.stream.filterField = "service";
      expect(wrapper.vm.searchObj.data.stream.filterField).toBe("service");
    });
  });

  describe("Field Actions", () => {
    it("should have addToFilter function", () => {
      expect(typeof wrapper.vm.addToFilter).toBe("function");
    });

    it("should update addToFilter state when addToFilter is called", () => {
      const testFilter = "field1=''";
      wrapper.vm.addToFilter(testFilter);
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(testFilter);
    });
  });

  describe("Computed Properties", () => {
    it("should expose duration with slider.min and slider.max", () => {
      expect(wrapper.vm.duration).toHaveProperty("slider");
      expect(wrapper.vm.duration.slider).toHaveProperty("min");
      expect(wrapper.vm.duration.slider).toHaveProperty("max");
    });

    it("should expose duration with input.min and input.max", () => {
      expect(wrapper.vm.duration).toHaveProperty("input");
      expect(wrapper.vm.duration.input).toHaveProperty("min");
      expect(wrapper.vm.duration.input).toHaveProperty("max");
    });
  });

  describe("Stream Filtering", () => {
    it("should filter streams using filterStreamFn", () => {
      const updateFn = vi.fn((callback) => callback());
      wrapper.vm.filterStreamFn("stream1", updateFn);
      expect(updateFn).toHaveBeenCalled();
      expect(wrapper.vm.streamOptions.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe("Field Values Management — dead code removed", () => {
    it("should not have getFieldValues function", () => {
      expect(wrapper.vm.getFieldValues).toBeUndefined();
    });

    it("should not have getSpecialFieldsValues function", () => {
      expect(wrapper.vm.getSpecialFieldsValues).toBeUndefined();
    });
  });

  describe("Query Building", () => {
    it("should expose updateQueryFilter when present", () => {
      // updateQueryFilter is optional; assert its type when present
      if (wrapper.vm.updateQueryFilter !== undefined) {
        expect(typeof wrapper.vm.updateQueryFilter).toBe("function");
      }
    });
  });

  describe("UI Interactions", () => {
    it("should not crash when stream options are cleared", async () => {
      wrapper.vm.streamOptions = [];
      await wrapper.vm.$nextTick();
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Component Lifecycle", () => {
    it("should accept updated fieldList prop", async () => {
      const newFieldList = [
        {
          name: "new_field",
          label: "New Field",
          showValues: true,
          ftsKey: false,
        },
      ];
      await wrapper.setProps({ fieldList: newFieldList });
      expect(wrapper.props("fieldList")).toEqual(newFieldList);
    });
  });

  describe("Accessibility — data-test attributes", () => {
    it("should have data-test on stream select", () => {
      expect(wrapper.find('[data-test="log-search-index-list-select-stream"]').exists()).toBe(true);
    });

    it("should have data-test on fields table", () => {
      expect(wrapper.find('[data-test="log-search-index-list-fields-table"]').exists()).toBe(true);
    });

    it("should have data-test on GroupedFieldList", () => {
      expect(wrapper.find('[data-test="grouped-field-list"]').exists()).toBe(true);
    });
  });

  describe("Integration", () => {
    it("should emit update:changeStream when stream changes", async () => {
      const newStream = { label: "new_stream", value: "new_stream" };
      await wrapper.vm.onStreamChange(newStream);
      expect(wrapper.emitted("update:changeStream")).toBeTruthy();
    });

    it("should have store accessible", () => {
      expect(wrapper.vm.store).toBeDefined();
      expect(wrapper.vm.store.state).toBeDefined();
    });

    it("should have router accessible", () => {
      expect(wrapper.vm.router).toBeDefined();
    });

    it("should have t translation function", () => {
      expect(typeof wrapper.vm.t).toBe("function");
    });
  });

  // ─── normalizedFieldList computed ────────────────────────────────────────────

  describe("normalizedFieldList computed property", () => {
    it("should add isSchemaField: true to every field", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      expect(normalized.length).toBe(4);
      for (const field of normalized) {
        expect(field.isSchemaField).toBe(true);
      }
    });

    it("should preserve original field properties", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      const field1 = normalized.find((f: any) => f.name === "field1");
      expect(field1).toBeDefined();
      expect(field1.label).toBe("Field 1");
      expect(field1.ftsKey).toBe(true);
    });

    it("should set enableVisibility: false for service_name (locked trace column)", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      const serviceNameField = normalized.find((f: any) => f.name === "service_name");
      expect(serviceNameField).toBeDefined();
      expect(serviceNameField.enableVisibility).toBe(false);
    });

    it("should set enableVisibility: false for operation_name (locked trace column)", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      const field = normalized.find((f: any) => f.name === "operation_name");
      expect(field).toBeDefined();
      expect(field.enableVisibility).toBe(false);
    });

    it("should set enableVisibility: true for custom_field (non-locked)", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      const customField = normalized.find((f: any) => f.name === "custom_field");
      expect(customField).toBeDefined();
      expect(customField.enableVisibility).toBe(true);
    });

    it("should set enableVisibility: true for field1 (non-locked)", () => {
      const normalized: any[] = wrapper.vm.normalizedFieldList;
      const field = normalized.find((f: any) => f.name === "field1");
      expect(field).toBeDefined();
      expect(field.enableVisibility).toBe(true);
    });

    it("should update when fieldList prop changes", async () => {
      await wrapper.setProps({
        fieldList: [
          {
            name: "span_status",
            label: "Span Status",
            showValues: true,
            ftsKey: false,
          },
          {
            name: "my_custom",
            label: "My Custom",
            showValues: true,
            ftsKey: false,
          },
        ],
      });

      const normalized: any[] = wrapper.vm.normalizedFieldList;
      expect(normalized).toHaveLength(2);

      const spanStatus = normalized.find((f: any) => f.name === "span_status");
      expect(spanStatus.enableVisibility).toBe(false);

      const myCustom = normalized.find((f: any) => f.name === "my_custom");
      expect(myCustom.enableVisibility).toBe(true);
    });
  });

  // ─── TRACES_LOCKED_FIELD_NAMES — locked columns ───────────────────────────

  describe("TRACES_LOCKED_FIELD_NAMES locked set", () => {
    it("should expose TRACES_LOCKED_FIELD_NAMES as a Set", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES).toBeInstanceOf(Set);
    });

    it("should lock service_name", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("service_name")).toBe(true);
    });

    it("should lock operation_name", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("operation_name")).toBe(true);
    });

    it("should lock duration", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("duration")).toBe(true);
    });

    it("should lock spans", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("spans")).toBe(true);
    });

    it("should lock span_status (mapped from 'status' column ID)", () => {
      // The column ID "status" maps to field name "span_status"
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("span_status")).toBe(true);
    });

    it("should NOT lock the raw 'status' column ID — only span_status", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("status")).toBe(false);
    });

    it("should lock service_latency", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("service_latency")).toBe(true);
    });

    it("should NOT lock an arbitrary custom field", () => {
      expect(wrapper.vm.TRACES_LOCKED_FIELD_NAMES.has("custom_field")).toBe(false);
    });
  });

  // ─── toggleField method ───────────────────────────────────────────────────

  describe("toggleField method", () => {
    it("should expose toggleField as a function", () => {
      expect(typeof wrapper.vm.toggleField).toBe("function");
    });

    it("should emit update:selectedFields with the field when called", async () => {
      const testField = {
        name: "custom_field",
        label: "Custom Field",
        isSchemaField: true,
        enableVisibility: true,
      };

      await wrapper.vm.toggleField(testField);

      const emitted = wrapper.emitted("update:selectedFields");
      expect(emitted).toBeTruthy();
      expect(emitted![0][0]).toEqual(testField);
    });

    it("should emit update:selectedFields each time toggleField is called", async () => {
      const fieldA = { name: "field_a", enableVisibility: true };
      const fieldB = { name: "field_b", enableVisibility: true };

      await wrapper.vm.toggleField(fieldA);
      await wrapper.vm.toggleField(fieldB);

      const emitted = wrapper.emitted("update:selectedFields");
      expect(emitted).toHaveLength(2);
      expect(emitted![0][0]).toEqual(fieldA);
      expect(emitted![1][0]).toEqual(fieldB);
    });
  });

  // ─── fnMarkerLabel computed ───────────────────────────────────────────────

  describe("fnMarkerLabel computed property", () => {
    it("should be defined and be an array", () => {
      expect(Array.isArray(wrapper.vm.fnMarkerLabel)).toBe(true);
    });

    it("should return exactly 5 markers", () => {
      expect(wrapper.vm.fnMarkerLabel).toHaveLength(5);
    });

    it("each marker should have label and value properties", () => {
      for (const marker of wrapper.vm.fnMarkerLabel) {
        expect(marker).toHaveProperty("label");
        expect(marker).toHaveProperty("value");
      }
    });

    it("first marker value should equal duration.slider.min", () => {
      const { min } = wrapper.vm.duration.slider;
      expect(wrapper.vm.fnMarkerLabel[0].value).toBe(min);
    });

    it("last marker value should equal duration.slider.max", () => {
      const { max } = wrapper.vm.duration.slider;
      expect(wrapper.vm.fnMarkerLabel[4].value).toBe(max);
    });

    it("marker labels should end with 'ms'", () => {
      for (const marker of wrapper.vm.fnMarkerLabel) {
        expect(marker.label).toMatch(/ms$/);
      }
    });

    it("should recalculate when duration slider values change", async () => {
      wrapper.vm.duration.slider.min = 100;
      wrapper.vm.duration.slider.max = 500;
      await nextTick();

      const markers = wrapper.vm.fnMarkerLabel;
      expect(markers[0].value).toBe(100);
      expect(markers[4].value).toBe(500);
    });
  });

  // ─── addSearchTerm method ─────────────────────────────────────────────────

  describe("addSearchTerm method", () => {
    it("should be defined and callable", () => {
      expect(typeof wrapper.vm.addSearchTerm).toBe("function");
    });

    it("should update searchObj.data.stream.addToFilter with the supplied term", () => {
      const term = "service_name='test'";
      wrapper.vm.addSearchTerm(term);
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(term);
    });

    it("should accept empty string without throwing", () => {
      expect(() => wrapper.vm.addSearchTerm("")).not.toThrow();
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("");
    });
  });

  // ─── handleAddSearchTerm / handleAddMultipleSearchTerms quote escaping ────

  describe("duration percentile filters", () => {
    it("filters on the exact microseconds while the label stays rounded", async () => {
      wrapper.unmount();
      wrapper = mountIndexList({
        fieldList: [{ name: "duration", label: "Duration", showValues: true, ftsKey: false }],
      });
      await flushPromises();
      (wrapper.vm as any).durationPercentiles = {
        p25: 1000,
        p50: 2000,
        p75: 3000,
        p95: 4000,
        p99: 5000,
        max: 1234567,
      };
      await flushPromises();

      const atMost = wrapper
        .findAll("button")
        .find((b) => b.attributes("title") === "duration <= 1.23s");
      expect(atMost, "the Max row's ≤ button keeps its rounded label").toBeTruthy();
      await atMost!.trigger("click");
      expect((wrapper.vm as any).searchObj.data.stream.addToFilter).toBe("duration<=1234567");

      const atLeast = wrapper
        .findAll("button")
        .find((b) => b.attributes("title") === "duration >= 5.00ms");
      await atLeast!.trigger("click");
      expect((wrapper.vm as any).searchObj.data.stream.addToFilter).toBe("duration>=5000");
    });

    it("offers no filter for a percentile the server did not return", async () => {
      wrapper.unmount();
      wrapper = mountIndexList({
        fieldList: [{ name: "duration", label: "Duration", showValues: true, ftsKey: false }],
      });
      await flushPromises();
      (wrapper.vm as any).durationPercentiles = {
        p25: null,
        p50: 2000,
        p75: 3000,
        p95: 4000,
        p99: 5000,
        max: 6000,
      };
      await flushPromises();

      for (const button of wrapper.findAll("button")) await button.trigger("click");
      const written = (wrapper.vm as any).searchObj.data.stream.addToFilter;
      expect(wrapper.text()).not.toContain("P25");
      expect(wrapper.findAll("button").map((b) => b.attributes("title"))).not.toContain(
        "duration >= ",
      );
      expect(written).not.toContain("null");
    });
  });

  describe("handleAddSearchTerm value escaping", () => {
    it("escapes an embedded single quote when including a value", () => {
      wrapper.vm.handleAddSearchTerm("service_name", "notificationHandling's", "include");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "service_name='notificationHandling''s'",
      );
    });

    it("escapes an embedded single quote when excluding a value", () => {
      wrapper.vm.handleAddSearchTerm("service_name", "notificationHandling's", "exclude");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "service_name!='notificationHandling''s'",
      );
    });

    it("leaves the numeric comparison untouched for the duration field", () => {
      wrapper.vm.handleAddSearchTerm("duration", "100", "include");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("duration>=100");
    });

    it("writes the stored span_kind value, not its label, in SQL mode", () => {
      mockSearchObj.meta.sqlMode = true;
      wrapper.vm.handleAddSearchTerm("span_kind", "Server", "include");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("span_kind='2'");
      wrapper.vm.handleAddSearchTerm("span_kind", "Client", "exclude");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("span_kind!='3'");
      mockSearchObj.meta.sqlMode = false;
      wrapper.vm.handleAddSearchTerm("span_kind", "Server", "include");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("span_kind='Server'");
    });
  });

  describe("handleAddMultipleSearchTerms value escaping", () => {
    it("escapes an embedded single quote in each OR'd include expression", () => {
      wrapper.vm.handleAddMultipleSearchTerms("service_name", ["o'brien", "plain"], "include");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "(service_name='o''brien' or service_name='plain')",
      );
    });

    it.each([
      ["include", "(code is null or code='200')"],
      ["exclude", "(code is not null and code!='200')"],
    ])("checks the null row for missing values next to another value (%s)", (action, expr) => {
      wrapper.vm.handleAddMultipleSearchTerms("code", ["null", "200"], action);
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(expr);
    });

    it("replaces the null row's group when a third value is ticked", () => {
      wrapper.vm.handleAddMultipleSearchTerms("code", ["null", "200"], "include");
      const first = applyFilterTerm(wrapper.vm.searchObj.data.stream.addToFilter, "x='1'");
      wrapper.vm.handleAddMultipleSearchTerms("code", ["null", "200", "500"], "include");
      expect(applyFilterTerm(wrapper.vm.searchObj.data.stream.addToFilter, first)).toBe(
        "x='1' and (code is null or code='200' or code='500')",
      );
    });
  });

  describe("field-values where clause with AND inside a quoted value (issue 11966)", () => {
    const valuesSql = async (editorValue: string, field: string) => {
      mockSearchObj.data.editorValue = editorValue;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: field });
      await flushPromises();
      return atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql);
    };
    const clause = "service_name = 'x and y' AND status = '1'";

    it("keeps a remaining condition whose value contains AND", async () => {
      expect(await valuesSql(clause, "status")).toBe(
        `SELECT * FROM "test_stream" WHERE service_name = 'x and y'`,
      );
    });

    it("does not rewrite a quoted value when removing the other field", async () => {
      expect(await valuesSql(clause, "service_name")).toBe(
        `SELECT * FROM "test_stream" WHERE status = '1'`,
      );
    });
  });

  describe("field-values where clause with brackets", () => {
    const valuesSql = async (editorValue: string, field: string) => {
      mockSearchObj.data.editorValue = editorValue;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: field });
      await flushPromises();
      return atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql);
    };
    const clause = "(service_name='a' AND span_status='ERROR') OR duration > 1000";

    it.each([
      ["service_name", "(span_status='ERROR') OR duration > 1000"],
      ["span_status", "(service_name='a') OR duration > 1000"],
      ["http_status_code", clause],
    ])("keeps the brackets balanced when the values of %s load", async (field, where) => {
      expect(await valuesSql(clause, field)).toBe(`SELECT * FROM "test_stream" WHERE ${where}`);
    });

    it.each([
      "(code is null or code='200') and service_name='a'",
      "(code is not null and code!='200') and service_name='a'",
      "code is null and service_name='a'",
    ])("drops the field's own null check from %s when its values load", async (editor) => {
      expect(await valuesSql(editor, "code")).toBe(
        `SELECT * FROM "test_stream" WHERE service_name='a'`,
      );
    });
  });

  describe("value include/exclude in SQL mode", () => {
    afterEach(() => {
      mockSearchObj.meta.sqlMode = false;
    });

    it("hides the plain field rows' filter plus in SQL mode only", async () => {
      for (const sqlMode of [true, false]) {
        mockSearchObj.meta.sqlMode = sqlMode;
        const w = mountIndexList();
        await flushPromises();
        expect(w.findComponent({ name: "FieldRow" }).props("showFilterIcon")).toBe(!sqlMode);
        w.unmount();
      }
    });

    it("offers the value include/exclude checkboxes without the put-it-in-WHERE hint", async () => {
      mockSearchObj.meta.sqlMode = true;
      const w = mountIndexList();
      await flushPromises();
      const expansion = w.findComponent({ name: "FieldExpansion" });
      expect(expansion.props("showMultiSelect")).not.toBe(false);
      expect(w.find('[data-test="traces-field-values-sql-hint"]').exists()).toBe(false);
      w.unmount();
    });

    it("hands the ticked values to the search bar, which owns the condition it writes", async () => {
      mockSearchObj.meta.sqlMode = true;
      const w = mountIndexList({ activeIncludeFieldValues: { service_name: ["api"] } });
      await flushPromises();
      (w.vm as any).handleAddMultipleSearchTerms("service_name", ["api", "o'k"], "include");
      expect(mockSearchObj.data.stream.sqlFieldFilter).toEqual({
        field: "service_name",
        values: ["api", "o'k"],
        exclude: false,
      });
      (w.vm as any).handleAddMultipleSearchTerms("service_name", ["a"], "exclude");
      expect(mockSearchObj.data.stream.sqlFieldFilter).toEqual({
        field: "service_name",
        values: ["a"],
        exclude: true,
      });
      expect(mockSearchObj.data.stream.addToFilter).toBe("");
      w.unmount();
    });
  });

  describe("fields stored in _all", () => {
    const note = (w: any) => w.find('[data-test="traces-sql-all-fields-note"]');

    afterEach(() => {
      mockSearchObj.meta.sqlMode = false;
    });

    it("notes _all in SQL mode when the stream stores extra fields there", async () => {
      mockSearchObj.meta.sqlMode = true;
      const w = mountIndexList({ storesExtraFieldsInAll: true });
      await flushPromises();
      expect(note(w).text()).toBe(
        "Fields outside the stream schema are stored in _all. Use json_get_str(_all, 'field').",
      );
      w.unmount();
    });

    it("has no note in filter mode or for a stream without a schema limit", async () => {
      const filterMode = mountIndexList({ storesExtraFieldsInAll: true });
      await flushPromises();
      expect(note(filterMode).exists()).toBe(false);
      filterMode.unmount();
      mockSearchObj.meta.sqlMode = true;
      const noUds = mountIndexList({ storesExtraFieldsInAll: false });
      await flushPromises();
      expect(note(noUds).exists()).toBe(false);
      noUds.unmount();
    });
  });

  describe("field-values query in SQL mode", () => {
    afterEach(() => {
      mockSearchObj.meta.sqlMode = false;
      mockSearchObj.data.editorValue = "";
    });

    it("reads the stream without its alias, as the values API reads the stream itself", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT * FROM "s" a WHERE a.duration > 1`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "s" WHERE duration > 1`,
      );
    });

    it("drops the typed FROM alias from the WHERE it reads", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT * FROM "test_stream" d WHERE d.status = '1' ORDER BY d.start_time`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE status = '1'`,
      );
    });

    it("drops the opened field's own condition when it is written with the alias", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT * FROM "test_stream" d WHERE d.status = '1' AND "d"."service_name" = 'a' AND (d.status = '2' OR d.status = '3')`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "status" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE "service_name" = 'a'`,
      );
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE status = '1' AND (status = '2' OR status = '3')`,
      );
    });

    it("drops the IN list a sidebar tick wrote for the opened field, so its other values still show", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT * FROM "test_stream" WHERE a = 1 AND service_name IN ('x','y') AND service_name IS NOT NULL`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE a = 1`,
      );
    });

    it("reads the stream alone for a CTE, as the values API drops the WHERE of a WITH query", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `WITH slow AS (SELECT * FROM "test_stream" WHERE duration > 5) SELECT * FROM slow WHERE status = '1' ORDER BY start_time`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream"`,
      );
    });

    it("reads the stream alone for the duration percentiles of a CTE", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `WITH slow AS (SELECT * FROM "test_stream" WHERE duration > 5) SELECT * FROM slow WHERE status = '1'`;
      fieldValuesApi.fetchPercentiles.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "duration" });
      await flushPromises();
      expect(fieldValuesApi.fetchPercentiles.mock.calls[0][0].whereClause).toBe("");
    });

    it("reads the stream alone for a JOIN, as its names could belong to either side", async () => {
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT a.trace_id FROM "test_stream" a JOIN "test_stream" b ON a.trace_id = b.trace_id WHERE status = '1'`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream"`,
      );
    });

    it("keeps the opened field's IN condition in filter mode, dropping only its null check", async () => {
      mockSearchObj.data.editorValue = `a = 1 AND service_name IN ('x','y') AND service_name IS NOT NULL`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE a = 1 AND service_name IN ('x','y')`,
      );
    });

    it("keeps a qualified condition in filter mode, as before", async () => {
      mockSearchObj.data.editorValue = `d.status = '1' AND service_name = 'a'`;
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "status" });
      await flushPromises();
      expect(atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql)).toBe(
        `SELECT * FROM "test_stream" WHERE d.status = '1' AND service_name = 'a'`,
      );
    });
  });

  describe("field-values query follows the Spans view scope", () => {
    const ENTRY =
      "(CAST(span_kind AS VARCHAR) IN ('2','5') OR (reference_parent_span_id IS NULL OR reference_parent_span_id = ''))";

    const valuesSql = async (field: string) => {
      fieldValuesApi.fetchFieldValues.mockClear();
      wrapper.vm.openFilterCreator({}, { name: field });
      await flushPromises();
      return atob(fieldValuesApi.fetchFieldValues.mock.calls[0][0].sql);
    };

    beforeEach(() => {
      mockSearchObj.meta.searchMode = "spans";
      mockSearchObj.meta.scope = "entrypoint";
      mockSearchObj.data.stream.hasParentColumn = true;
      mockSearchObj.data.editorValue = "span_kind = 'Server' AND service_name = 'a'";
    });

    afterEach(() => {
      mockSearchObj.meta.searchMode = "traces";
      mockSearchObj.meta.scope = "all";
      mockSearchObj.meta.sqlMode = false;
      mockSearchObj.data.stream.hasParentColumn = false;
      mockSearchObj.data.editorValue = "";
    });

    it("adds the scope after the span_kind rewrite and the opened field's removal", async () => {
      expect(await valuesSql("service_name")).toBe(
        `SELECT * FROM "test_stream" WHERE (span_kind='2') AND ${ENTRY}`,
      );
    });

    it("keeps the scope when the opened field is span_kind", async () => {
      expect(await valuesSql("span_kind")).toBe(
        `SELECT * FROM "test_stream" WHERE (service_name = 'a') AND ${ENTRY}`,
      );
    });

    it("is the scope alone when the filter is empty", async () => {
      mockSearchObj.data.editorValue = "";
      expect(await valuesSql("service_name")).toBe(`SELECT * FROM "test_stream" WHERE ${ENTRY}`);
    });

    it("passes the scope to the duration percentiles", async () => {
      mockSearchObj.data.editorValue = "";
      fieldValuesApi.fetchPercentiles.mockClear();
      wrapper.vm.openFilterCreator({}, { name: "duration" });
      await flushPromises();
      expect(fieldValuesApi.fetchPercentiles.mock.calls[0][0].whereClause).toBe(ENTRY);
    });

    it("adds no scope in the Traces view or in SQL mode", async () => {
      mockSearchObj.meta.searchMode = "traces";
      expect(await valuesSql("service_name")).toBe(
        `SELECT * FROM "test_stream" WHERE span_kind='2'`,
      );
      mockSearchObj.meta.searchMode = "spans";
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.data.editorValue = `SELECT * FROM "test_stream" WHERE a = 1`;
      expect(await valuesSql("service_name")).toBe(`SELECT * FROM "test_stream" WHERE a = 1`);
    });
  });

  // ─── onStreamChange side-effects ──────────────────────────────────────────

  describe("onStreamChange side-effects", () => {
    it("should reset query to empty string on stream change", async () => {
      wrapper.vm.searchObj.data.query = "some query";
      await wrapper.vm.onStreamChange({ label: "s1", value: "s1" });
      expect(wrapper.vm.searchObj.data.query).toBe("");
    });

    it("should reset editorValue to empty string on stream change", async () => {
      wrapper.vm.searchObj.data.editorValue = "SELECT *";
      await wrapper.vm.onStreamChange({ label: "s1", value: "s1" });
      expect(wrapper.vm.searchObj.data.editorValue).toBe("");
    });

    it("should reset resultGrid.currentPage to 0 on stream change", async () => {
      wrapper.vm.searchObj.data.resultGrid.currentPage = 3;
      await wrapper.vm.onStreamChange({ label: "s1", value: "s1" });
      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(0);
    });

    it("should update selectedStream on stream change", async () => {
      // onStreamChange now takes a string value (post OSelect migration)
      // and looks up the stream from streamLists
      const newStream = { label: "new_stream", value: "new_stream" };
      wrapper.vm.searchObj.data.stream.streamLists = [newStream];
      await wrapper.vm.onStreamChange("new_stream");
      expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(newStream);
    });
  });

  describe("open field values follow the selected stream", () => {
    const streamFields = [{ name: "service_name" }, { name: "duration" }];

    afterEach(() => {
      mockSearchObj.data.stream.selectedStream = { label: "test_stream", value: "test_stream" };
      delete mockSearchObj.data.stream.selectedStreamFields;
    });

    const loadStream = (value: string, fields = streamFields) => {
      wrapper.vm.searchObj.data.stream.selectedStream = { label: value, value };
      wrapper.vm.searchObj.data.stream.selectedStreamFields = fields;
      wrapper.vm.refreshOpenFieldValues();
    };

    it("re-fetches an open field's values from the new stream", async () => {
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      vi.clearAllMocks();

      loadStream("stream2");

      expect(fieldValuesApi.cancelFieldStream).toHaveBeenCalledWith("service_name");
      expect(fieldValuesApi.resetFieldValues).toHaveBeenCalledWith("service_name", true);
      expect(fieldValuesApi.fetchFieldValues).toHaveBeenCalledTimes(1);
      expect(fieldValuesApi.fetchFieldValues.mock.calls[0][0]).toMatchObject({
        fields: ["service_name"],
        stream_name: "stream2",
        from: 0,
      });
      expect(wrapper.vm.expandedFields.service_name).toBe(true);
    });

    it("fetches nothing while the picker swaps the stream, before its fields and query land", async () => {
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      vi.clearAllMocks();

      wrapper.vm.searchObj.data.stream.streamLists = [{ label: "stream2", value: "stream2" }];
      wrapper.vm.onStreamChange("stream2");
      await flushPromises();

      expect(fieldValuesApi.fetchFieldValues).not.toHaveBeenCalled();
    });

    it("clears the open field's value search along with its keyword", async () => {
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      wrapper.vm.handleSearchFieldValues("service_name", "checkout");
      vi.clearAllMocks();

      loadStream("stream2");

      expect(fieldValuesApi.fetchFieldValues.mock.calls[0][0].keyword).toBeUndefined();
      expect(fieldExpansionReset).toHaveBeenCalledTimes(1);
    });

    it("does not fetch values for fields that are closed", async () => {
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      wrapper.vm.cancelFilterCreator({ name: "service_name" });
      vi.clearAllMocks();

      loadStream("stream2");

      expect(fieldValuesApi.fetchFieldValues).not.toHaveBeenCalled();
    });

    it("fetches nothing when the stream is cleared", async () => {
      wrapper.vm.openFilterCreator({}, { name: "service_name" });
      vi.clearAllMocks();

      loadStream("", []);

      expect(fieldValuesApi.fetchFieldValues).not.toHaveBeenCalled();
    });

    it("closes an open field the new stream does not have instead of fetching it", async () => {
      wrapper.vm.openFilterCreator({}, { name: "custom_field" });
      vi.clearAllMocks();

      loadStream("stream2");

      expect(fieldValuesApi.fetchFieldValues).not.toHaveBeenCalled();
      expect(fieldValuesApi.cancelFieldStream).toHaveBeenCalledWith("custom_field");
      expect(wrapper.vm.expandedFields.custom_field).toBe(false);
    });

    it("re-fetches open duration percentiles from the new stream", async () => {
      wrapper.vm.openFilterCreator({}, { name: "duration" });
      vi.clearAllMocks();

      loadStream("stream2");

      expect(fieldValuesApi.fetchPercentiles).toHaveBeenCalledTimes(1);
      expect(fieldValuesApi.fetchPercentiles.mock.calls[0][0].streamName).toBe("stream2");
      expect(fieldValuesApi.fetchFieldValues).not.toHaveBeenCalled();
    });
  });

  // ─── Loading stream indicator ─────────────────────────────────────────────

  describe("Loading stream indicator", () => {
    it("should not crash when searchObj.loadingStream is true", async () => {
      mockSearchObj.loadingStream = true;
      await wrapper.vm.$nextTick();
      expect(wrapper.exists()).toBe(true);
      mockSearchObj.loadingStream = false;
    });

    it("should not crash when loadingStream transitions from true to false", async () => {
      mockSearchObj.loadingStream = true;
      await wrapper.vm.$nextTick();
      mockSearchObj.loadingStream = false;
      await wrapper.vm.$nextTick();
      expect(wrapper.exists()).toBe(true);
    });
  });

  // ─── duration reactive object ─────────────────────────────────────────────

  describe("duration reactive object", () => {
    it("should expose slider sub-object with number min and max", () => {
      expect(wrapper.vm.duration.slider).toBeDefined();
      expect(typeof wrapper.vm.duration.slider.min).toBe("number");
      expect(typeof wrapper.vm.duration.slider.max).toBe("number");
    });

    it("should expose input sub-object with number min and max", () => {
      expect(wrapper.vm.duration.input).toBeDefined();
      expect(typeof wrapper.vm.duration.input.min).toBe("number");
      expect(typeof wrapper.vm.duration.input.max).toBe("number");
    });

    it("input.max default should be 100000", () => {
      expect(wrapper.vm.duration.input.max).toBe(100000);
    });
  });

  describe("Group by shortcut", () => {
    const fieldList = [
      { name: "Common", label: true },
      { name: "_timestamp", showValues: false },
      { name: "service_name", showValues: true },
      { name: "http_method", showValues: false },
    ];
    const rowProps = (w: VueWrapper) =>
      Object.fromEntries(
        w
          .findAllComponents({ name: "FieldRow" })
          .map((row) => [
            row.props("field").name,
            [row.props("showGroupBy"), row.props("grouped")],
          ]),
      );

    afterEach(() => {
      mockSearchObj.meta.searchMode = "traces";
      delete (mockSearchObj.meta as any).sqlMode;
      delete (mockSearchObj.meta as any).groupBy;
    });

    it("is offered on field rows in the Spans view, but not on header rows or the timestamp", () => {
      mockSearchObj.meta.searchMode = "spans";
      (mockSearchObj.meta as any).groupBy = "service_name";
      wrapper.unmount();
      wrapper = mountIndexList({ fieldList });
      expect(rowProps(wrapper)).toEqual({
        Common: [false, false],
        _timestamp: [false, false],
        service_name: [true, true],
        http_method: [true, false],
      });
      const expansions = Object.fromEntries(
        wrapper
          .findAllComponents({ name: "FieldExpansion" })
          .map((e) => [e.props("field").name, [e.props("showGroupBy"), e.props("grouped")]]),
      );
      expect(expansions.service_name).toEqual([true, true]);
      expect(expansions.Common).toEqual([false, false]);
    });

    it("is not offered in SQL mode or in the Traces view", () => {
      mockSearchObj.meta.searchMode = "spans";
      (mockSearchObj.meta as any).sqlMode = true;
      wrapper.unmount();
      wrapper = mountIndexList({ fieldList });
      expect(Object.values(rowProps(wrapper)).every(([shown]) => !shown)).toBe(true);
      (mockSearchObj.meta as any).sqlMode = false;
      mockSearchObj.meta.searchMode = "traces";
      wrapper.unmount();
      wrapper = mountIndexList({ fieldList });
      expect(Object.values(rowProps(wrapper)).every(([shown]) => !shown)).toBe(true);
    });

    it("passes a picked field up from a row and from a field with values", () => {
      mockSearchObj.meta.searchMode = "spans";
      wrapper.unmount();
      wrapper = mountIndexList({ fieldList });
      wrapper.findAllComponents({ name: "FieldRow" })[3].vm.$emit("group-by", "http_method");
      wrapper.findAllComponents({ name: "FieldExpansion" })[2].vm.$emit("group-by", "service_name");
      expect(wrapper.emitted("group-by")).toEqual([["http_method"], ["service_name"]]);
    });

    it("does nothing when the field already grouped is picked again", () => {
      mockSearchObj.meta.searchMode = "spans";
      (mockSearchObj.meta as any).groupBy = "service_name";
      wrapper.unmount();
      wrapper = mountIndexList({ fieldList });
      wrapper.findAllComponents({ name: "FieldExpansion" })[2].vm.$emit("group-by", "service_name");
      wrapper.findAllComponents({ name: "FieldRow" })[2].vm.$emit("group-by", "service_name");
      expect(wrapper.emitted("group-by")).toBeUndefined();
      wrapper.findAllComponents({ name: "FieldRow" })[3].vm.$emit("group-by", "http_method");
      expect(wrapper.emitted("group-by")).toEqual([["http_method"]]);
    });
  });
});
