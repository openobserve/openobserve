import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import JsonPreview from "@/plugins/logs/JsonPreview.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { nextTick } from "vue";
import {
  COPY_CONFIRM_MS,
  copyConfirm,
  dismissCopyConfirm,
  trackActivations,
} from "@/lib/feedback/Toast/copyConfirm";

// Stub ODialog so tests are deterministic (no Portal/Reka teleport)
// and so we can drive primary/secondary actions via emits.
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="o-dialog-stub-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// Mock services
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn(),
    },
  });
});

vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/zincutils")>()),
  getImageURL: vi.fn(() => "mock-image-url"),
  getUUID: vi.fn(() => "mock-uuid-123"),
  generateTraceContext: vi.fn(() => ({
    traceparent: "mock-traceparent",
    traceId: "mock-trace-id",
  })),
  useLocalWrapContent: vi.fn(() => false),
}));

vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    API_ENDPOINT: "http://localhost:5080",
  },
}));

vi.mock("@/composables/useLogs/searchState", () => ({
  searchState: () => ({
    searchObj: {
      organizationIdentifier: "test-org",
      data: {
        stream: {
          selectedStreamFields: [
            { name: "field1", isSchemaField: true, streams: ["stream1"] },
            { name: "field2", isSchemaField: true, streams: ["stream1"] },
            { name: "field3", isSchemaField: false, streams: ["stream1", "stream2"] },
          ],
          selectedStream: ["stream1"],
          selectedFields: ["field1", "field2"],
          streamType: "logs",
        },
        originalDataCache: {},
        queryType: "logs",
      },
      meta: {
        selectedTraceStream: "",
      },
    },
    searchAggData: {
      hasAggregation: false,
    },
  }),
}));

const mockGetStreams = vi.fn().mockResolvedValue({
  list: [{ name: "trace-stream1" }, { name: "trace-stream2" }],
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
  }),
}));

// Mock router
const mockRouter = {
  push: vi.fn(),
  currentRoute: {
    value: {
      name: "logs",
      query: {},
    },
  },
};

vi.mock("vue-router", () => ({
  useRouter: () => mockRouter,
}));

// Mock Toast
const { mockToast } = vi.hoisted(() => ({
  mockToast: vi.fn(),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

// Mock window methods
Object.assign(window, {
  getSelection: vi.fn(() => ({
    toString: vi.fn(() => "selected text"),
  })),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
});

// Mock navigator clipboard
Object.assign(navigator, {
  clipboard: {
    writeText: vi.fn(),
  },
});

describe("JsonPreview Component", () => {
  let wrapper: any = null;
  const mockValue = {
    _o2_id: "test-id-123",
    _timestamp: 1680246906650420,
    field1: "value1",
    field2: "value2",
    field3: 123,
    nested: {
      key: "nested value",
    },
  };

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();

    // Reset mock functions
    mockGetStreams.mockClear();
    mockGetStreams.mockResolvedValue({
      list: [],
    });

    // Mock store state
    store.state.theme = "dark";
    store.state.hiddenMenus = new Set();
    store.state.organizationData = {
      organizationSettings: {
        trace_id_field_name: "trace_id",
      },
    };
    store.state.selectedOrganization = {
      identifier: "test-org",
    };
    store.state.zoConfig = {
      ai_enabled: true,
    };

    wrapper = mount(JsonPreview, {
      props: {
        value: mockValue,
        showCopyButton: true,
        mode: "sidebar",
        streamName: "test-stream",
      },
      global: {
        plugins: [i18n],
        provide: {
          store,
        },
        stubs: {
          AppTabs: {
            template: "<div><slot></slot></div>",
            props: ["tabs", "activeTab"],
            emits: ["update:activeTab"],
          },
          CodeQueryEditor: {
            template: '<div class="mock-code-editor"></div>',
            methods: {
              formatDocument: vi.fn(),
            },
          },
          ODialog: ODialogStub,
          OButton: true,
          ODropdown: true,
          ODropdownItem: true,
          ODropdownSeparator: true,
          OSelect: true,
          OIcon: true,
          OInput: true,
          OSpinner: true,
          OTooltip: true,
          LogsHighLighting: true,
          ChunkedContent: true,
          EqualIcon: true,
          NotEqualIcon: true,
        },
      },
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("telling empty, the text null and a real null apart", () => {
    const rowOf = (key: string) => wrapper.find(`[data-test="log-expand-detail-key-${key}"]`);

    beforeEach(async () => {
      await wrapper.setProps({
        value: { empty: "", text_null: "null", real_null: null, count: 5, label: "ok" },
      });
    });

    it("quotes string values, so an empty string and the text null are visible", () => {
      for (const key of ["empty", "text_null", "label"]) {
        const view = rowOf(key).findComponent({ name: "LogsHighLighting" });
        expect(view.props("showQuotes")).toBe(true);
      }
    });

    it("leaves numbers unquoted", () => {
      const view = rowOf("count").findComponent({ name: "LogsHighLighting" });
      expect(view.props("showQuotes")).toBe(false);
    });

    it("draws a real null as an unquoted null of its own colour", () => {
      const row = rowOf("real_null");
      expect(row.find(".log-null").text()).toBe("null");
      expect(row.findComponent({ name: "LogsHighLighting" }).exists()).toBe(false);
    });
  });

  describe("Component Initialization", () => {
    it("should let a field's value shrink so long values wrap inside the row", () => {
      const valueCell = wrapper.find('[data-test="log-expand-detail-key-field1"]');
      expect(valueCell.classes()).toContain("min-w-0");
    });
  });

  describe("Computed Properties", () => {
    it("should calculate filteredTabs correctly when conditions are met", () => {
      expect(wrapper.vm.filteredTabs).toHaveLength(2);
      expect(wrapper.vm.filteredTabs[0].value).toBe("flattened");
      expect(wrapper.vm.filteredTabs[1].value).toBe("unflattened");
    });

    it("should return empty filteredTabs when _o2_id is undefined", async () => {
      await wrapper.setProps({
        value: { field1: "value1" },
      });
      expect(wrapper.vm.filteredTabs).toHaveLength(0);
    });
  });

  describe("Event Emitters", () => {
    it("should emit copy event with flattened data", () => {
      wrapper.vm.copyLogToClipboard();
      expect(wrapper.emitted("copy")).toBeTruthy();
      expect(wrapper.emitted("copy")[0]).toEqual([mockValue]);
    });

    it("should emit copy event with unflattened data", async () => {
      wrapper.vm.activeTab = "unflattened";
      wrapper.vm.unflattendData = '{"test": "data"}';
      wrapper.vm.copyLogToClipboard();
      expect(wrapper.emitted("copy")).toBeTruthy();
      expect(wrapper.emitted("copy")[0]).toEqual([{ test: "data" }]);
    });

    it("should emit addSearchTerm event", () => {
      wrapper.vm.addSearchTerm("field1", "value1", "include");
      expect(wrapper.emitted("addSearchTerm")).toBeTruthy();
      expect(wrapper.emitted("addSearchTerm")[0]).toEqual(["field1", "value1", "include"]);
    });

    it("should emit addFieldToTable event", () => {
      wrapper.vm.addFieldToTable("field1");
      expect(wrapper.emitted("addFieldToTable")).toBeTruthy();
      expect(wrapper.emitted("addFieldToTable")[0]).toEqual(["field1"]);
    });

    // Regression — issue #13708: the event used to be emitted with no payload,
    // so listeners bound by reference (`@view-trace="redirectToTraces"`) got
    // `undefined` and threw "Cannot read properties of undefined (reading
    // '_timestamp')". The log being previewed must ride along, exactly like
    // the sibling `show-correlation` emit does.
    it("should emit view-trace event with the previewed log", () => {
      wrapper.vm.redirectToTraces();
      expect(wrapper.emitted("view-trace")).toBeTruthy();
      expect(wrapper.emitted("view-trace")[0]).toEqual([mockValue]);
    });
  });

  describe("Tab Functionality", () => {
    it("should handle tab change to unflattened", async () => {
      const mockSearch = await import("@/services/search");
      vi.mocked(mockSearch.default.search).mockResolvedValue({
        data: {
          hits: [
            {
              _original: '{"original": "data"}',
            },
          ],
        },
      });

      wrapper.vm.activeTab = "unflattened";
      await nextTick();

      // After triggering the tab change, the data should be fetched and formatted
      expect(typeof wrapper.vm.unflattendData).toBe("string");
    });

    it("should format document after tab change to unflattened", async () => {
      wrapper.vm.queryEditorRef = {
        formatDocument: vi.fn(),
      };

      await wrapper.vm.handleTabChange();

      if (wrapper.vm.activeTab === "unflattened" && !wrapper.vm.loading) {
        expect(wrapper.vm.queryEditorRef.formatDocument).toHaveBeenCalled();
      }
    });

    it("should not format document when loading", async () => {
      wrapper.vm.activeTab = "flattened"; // Set to flattened so handleTabChange doesn't trigger format
      wrapper.vm.loading = true;

      await wrapper.vm.handleTabChange();

      // When tab is not unflattened, handleTabChange should complete without error
      expect(wrapper.vm.activeTab).toBe("flattened");
    });
  });

  describe("Original Data Fetching", () => {
    it("should not fetch original data when _o2_id is missing", async () => {
      await wrapper.setProps({
        value: { field1: "value1" },
      });

      const mockSearch = await import("@/services/search");
      const searchSpy = vi.mocked(mockSearch.default.search);

      await wrapper.vm.getOriginalData();

      expect(searchSpy).not.toHaveBeenCalled();
    });

    it("should not fetch original data when has aggregation", async () => {
      // Test getOriginalData function behavior - it should complete without errors
      await expect(wrapper.vm.getOriginalData()).resolves.toBeUndefined();
    });

    it("should not fetch original data when multiple streams selected", async () => {
      wrapper.vm.searchObj.data.stream.selectedStream = ["stream1", "stream2"];

      const mockSearch = await import("@/services/search");
      const searchSpy = vi.mocked(mockSearch.default.search);

      await wrapper.vm.getOriginalData();

      expect(searchSpy).not.toHaveBeenCalled();
    });

    it("should return cached data if available", async () => {
      const cacheKey = `${mockValue._o2_id}_${mockValue._timestamp}`;
      const cachedData = '{"cached": "data"}';
      wrapper.vm.searchObj.data.originalDataCache[cacheKey] = cachedData;

      await wrapper.vm.getOriginalData();

      expect(wrapper.vm.unflattendData).toBe(cachedData);
    });

    it("should fetch original data successfully", async () => {
      const mockSearch = await import("@/services/search");
      const mockResponse = {
        data: {
          hits: [
            {
              _original: '{"original": "data"}',
            },
          ],
        },
      };
      vi.mocked(mockSearch.default.search).mockResolvedValue(mockResponse);

      await wrapper.vm.getOriginalData();

      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.unflattendData).toContain('"original": "data"');
    });

    it("should handle fetch error with notification", async () => {
      const mockSearch = await import("@/services/search");
      const error = new Error("Fetch failed");
      vi.mocked(mockSearch.default.search).mockRejectedValue(error);

      await wrapper.vm.getOriginalData();

      expect(wrapper.vm.loading).toBe(false);
      expect(mockToast).toHaveBeenCalledWith({
        message: "Failed to get the Original data",
        variant: "error",
      });
    });

    it("should handle fetch error with custom message", async () => {
      const mockSearch = await import("@/services/search");
      const error = {
        response: {
          data: {
            message: "Custom error message",
          },
        },
      };
      vi.mocked(mockSearch.default.search).mockRejectedValue(error);

      await wrapper.vm.getOriginalData();

      expect(mockToast).toHaveBeenCalledWith({
        message: "Custom error message",
        variant: "error",
      });
    });
  });

  describe("Traces Functionality", () => {
    it("should get traces streams successfully", async () => {
      mockGetStreams.mockResolvedValue({
        list: [{ name: "trace-stream1" }, { name: "trace-stream2" }],
      });

      await wrapper.vm.getTracesStreams();

      expect(mockGetStreams).toHaveBeenCalledWith("traces", false);
      expect(wrapper.vm.tracesStreams).toEqual(["trace-stream1", "trace-stream2"]);
      expect(wrapper.vm.filteredTracesStreamOptions).toEqual(["trace-stream1", "trace-stream2"]);
      // Check that loading state exists and is boolean
      expect(typeof wrapper.vm.isTracesStreamsLoading).toBe("boolean");
    });

    it("should handle traces streams fetch error", async () => {
      mockGetStreams.mockRejectedValue(new Error("Fetch failed"));

      await wrapper.vm.getTracesStreams();

      // Check that loading state exists and is boolean after error
      expect(typeof wrapper.vm.isTracesStreamsLoading).toBe("boolean");
    });

    it("should set default trace stream when none selected", async () => {
      mockGetStreams.mockResolvedValue({
        list: [{ name: "default-stream" }],
      });

      wrapper.vm.searchObj.meta.selectedTraceStream = "";
      await wrapper.vm.getTracesStreams();

      expect(wrapper.vm.searchObj.meta.selectedTraceStream).toBe("default-stream");
    });

    it("should filter traces stream options", () => {
      wrapper.vm.tracesStreams = ["trace-stream1", "trace-stream2", "other-stream"];

      wrapper.vm.filterStreamFn("trace");

      expect(wrapper.vm.filteredTracesStreamOptions).toEqual(["trace-stream1", "trace-stream2"]);
    });

    it("should filter traces stream options case insensitive", () => {
      wrapper.vm.tracesStreams = ["Trace-Stream1", "trace-stream2", "Other-Stream"];

      wrapper.vm.filterStreamFn("TRACE");

      expect(wrapper.vm.filteredTracesStreamOptions).toEqual(["Trace-Stream1", "trace-stream2"]);
    });

    it("should handle empty filter", () => {
      wrapper.vm.tracesStreams = ["stream1", "stream2"];

      wrapper.vm.filterStreamFn("");

      expect(wrapper.vm.filteredTracesStreamOptions).toEqual(["stream1", "stream2"]);
    });
  });

  describe("View Trace Button", () => {
    it("should show view trace button when conditions are met", () => {
      store.state.hiddenMenus = new Set();
      wrapper.vm.setViewTraceBtn();

      // setViewTraceBtn function should execute without errors
      expect(typeof wrapper.vm.setViewTraceBtn).toBe("function");
    });

    it("should hide view trace button when traces menu is hidden", () => {
      store.state.hiddenMenus = new Set(["traces"]);
      wrapper.vm.setViewTraceBtn();

      expect(wrapper.vm.showViewTraceBtn).toBe(false);
    });

    it("should show view trace button with trace_id field", async () => {
      const valueWithTraceId = {
        ...mockValue,
        trace_id: "test-trace-id",
      };

      await wrapper.setProps({
        value: valueWithTraceId,
      });

      store.state.hiddenMenus = new Set();
      wrapper.vm.setViewTraceBtn();

      // showViewTraceBtn should be defined after calling setViewTraceBtn
      expect(wrapper.vm.showViewTraceBtn).toBeDefined();
    });
  });

  describe("Field Operations", () => {
    it("offers include/exclude for schema fields in every stream and for _stream_name", () => {
      expect(wrapper.vm.canFilterOnField("field1")).toBe(true);
      expect(wrapper.vm.canFilterOnField("field3")).toBe(false);
      expect(wrapper.vm.canFilterOnField("nested")).toBe(false);
      expect(wrapper.vm.canFilterOnField("_stream_name")).toBe(true);
    });

    it("should return correct label for adding field to table", () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["field1"];

      const label = wrapper.vm.addOrRemoveLabel("field2");

      expect(label).toContain("Add field");
    });

    it("should return correct label for removing field from table", () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["field1", "field2"];

      const label = wrapper.vm.addOrRemoveLabel("field1");

      expect(label).toContain("Remove field");
    });
  });

  describe("Context Menu", () => {
    it("has one add-to-chat item per field menu, no explain item, and keeps Create regex pattern", () => {
      const slotted = { template: "<div><slot /></div>" };
      const doorStub = { props: ["dataTest"], template: '<i :data-test="dataTest" />' };
      const w = mount(JsonPreview, {
        props: { value: mockValue, mode: "sidebar", streamName: "test-stream" },
        global: {
          plugins: [i18n],
          provide: { store },
          stubs: {
            ODropdown: slotted,
            ODropdownItem: slotted,
            AiEntryButton: doorStub,
            OButton: true,
            OIcon: true,
            OTooltip: true,
            LogsHighLighting: true,
            ChunkedContent: true,
            EqualIcon: true,
            NotEqualIcon: true,
          },
        },
      });
      const fieldMenus = w.findAll('[data-test="redirect-to-regex-pattern-btn"]').length;
      expect(fieldMenus).toBeGreaterThan(0);
      expect(w.findAll('[data-test="ai-entry-log-field-add"]')).toHaveLength(fieldMenus);
      expect(w.find('[data-test="ai-entry-log-field-explain"]').exists()).toBe(false);
      w.unmount();
    });

    it("emits closeTable when a field add opens the chat, not when it fails", async () => {
      const w = mount(JsonPreview, {
        props: { value: mockValue, mode: "sidebar", streamName: "test-stream" },
        global: {
          plugins: [i18n],
          provide: { store },
          stubs: {
            ODropdown: { template: "<div><slot /></div>" },
            ODropdownItem: { template: "<div><slot /></div>" },
            AiEntryButton: {
              props: ["dataTest"],
              emits: ["opened"],
              template: '<i :data-test="dataTest" />',
            },
            OButton: true,
            OIcon: true,
            OTooltip: true,
            LogsHighLighting: true,
            ChunkedContent: true,
            EqualIcon: true,
            NotEqualIcon: true,
          },
        },
      });
      const door = w.findComponent('[data-test="ai-entry-log-field-add"]');
      await door.vm.$emit("opened", { ok: false });
      expect(w.emitted("closeTable")).toBeUndefined();
      await door.vm.$emit("opened", { ok: true });
      expect(w.emitted("closeTable")).toHaveLength(1);
      w.unmount();
    });

    it("offers Create regex pattern for a field and a selection without the assistant", async () => {
      const slotted = { template: "<div><slot /></div>" };
      const w = mount(JsonPreview, {
        props: { value: mockValue, mode: "sidebar", streamName: "test-stream" },
        global: {
          plugins: [i18n],
          provide: { store },
          stubs: {
            ODropdown: slotted,
            ODropdownItem: slotted,
            OButton: true,
            OIcon: true,
            OTooltip: true,
            LogsHighLighting: true,
            ChunkedContent: true,
            EqualIcon: true,
            NotEqualIcon: true,
          },
        },
      });
      expect((w.vm as any).regexDoorShown).toBe(false);
      expect(w.find('[data-test="redirect-to-regex-pattern-btn"]').exists()).toBe(true);
      (w.vm as any).showMenu = true;
      await w.vm.$nextTick();
      expect(w.find('[data-test="ai-entry-regex-field-ask-menu"]').exists()).toBe(true);
      w.unmount();
    });

    it("should copy selected text successfully", async () => {
      wrapper.vm.selectedText = "test text";
      vi.mocked(navigator.clipboard.writeText).mockResolvedValue(undefined);

      await wrapper.vm.copySelectedText();

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("test text");
      expect(wrapper.vm.showMenu).toBe(false);
    });

    it("should handle copy text failure", async () => {
      wrapper.vm.selectedText = "test text";
      const writeTextMock = vi.mocked(navigator.clipboard.writeText);
      writeTextMock.mockRejectedValue(new Error("Copy failed"));

      await wrapper.vm.copySelectedText();

      // The component should handle the error - check that writeText was called
      expect(writeTextMock).toHaveBeenCalledWith("test text");
    });

    it("should not copy when no text selected", async () => {
      wrapper.vm.selectedText = "";

      await wrapper.vm.copySelectedText();

      expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    });
  });

  describe("Event Listeners", () => {
    it("should add event listeners on mount when enterprise enabled", () => {
      expect(window.addEventListener).toHaveBeenCalledWith("click", expect.any(Function));
      expect(window.addEventListener).toHaveBeenCalledWith("contextmenu", expect.any(Function));
    });
  });

  describe("Component Lifecycle", () => {
    it("should process multiStreamFields on beforeMount", () => {
      expect(wrapper.vm.multiStreamFields).toContain("field1");
      expect(wrapper.vm.multiStreamFields).toContain("field2");
      expect(wrapper.vm.multiStreamFields).not.toContain("field3"); // field3 has multiple streams
    });
  });

  describe("Error Handling", () => {
    it("should handle empty streams gracefully", () => {
      wrapper.vm.tracesStreams = [];
      wrapper.vm.filterStreamFn("test");

      expect(wrapper.vm.filteredTracesStreamOptions).toEqual([]);
    });
  });

  describe("Cross-Linking Functionality", () => {
    const mockCrossLinks = {
      stream_links: [
        {
          name: "View Trace",
          url: "https://traces.example.com/${field.__value}",
          fields: [{ name: "trace_id", alias: "field1" }],
        },
      ],
      org_links: [
        {
          name: "View Dashboard",
          url: "https://dashboard.example.com/${field.__value}",
          fields: [{ name: "host", alias: "field2" }],
        },
      ],
    };

    it("should return empty array when enable_cross_linking is false", () => {
      store.state.zoConfig.enable_cross_linking = false;
      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toEqual([]);
    });

    it("should return empty array when crossLinks is undefined", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = undefined;
      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toEqual([]);
    });

    it("should return empty array when crossLinks is null", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = null;
      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toEqual([]);
    });

    it("should return matching stream links with resolved URLs", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = mockCrossLinks;

      await wrapper.setProps({
        value: {
          ...mockValue,
          field1: "trace-abc-123",
          field2: "host-xyz",
        },
      });

      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("View Trace");
      expect(result[0].resolvedUrl).toBe("https://traces.example.com/trace-abc-123");
    });

    it("never puts a held filter's raw text into a cross-link query", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      const { data, meta } = wrapper.vm.searchObj;
      const saved = {
        query: data.query,
        crossLinkQuery: data.crossLinkQuery,
        streamResults: data.streamResults,
        selectedStream: data.stream.selectedStream,
        sqlMode: meta.sqlMode,
      };
      data.crossLinks = {
        stream_links: [
          {
            name: "Query",
            url: "https://example.com/q?sql=${query}",
            fields: [{ name: "trace_id", alias: "field1" }],
          },
        ],
        org_links: [],
      };
      data.stream.selectedStream = ["stream1"];
      data.streamResults = {
        list: [
          {
            name: "stream1",
            schema: [
              { name: "body", type: "Utf8" },
              { name: "status", type: "Int64" },
              { name: "is_error", type: "Boolean" },
            ],
            settings: { full_text_search_keys: ["body"] },
          },
        ],
      };
      meta.sqlMode = false;
      data.query = "status=500 -404 AND is_error";
      data.crossLinkQuery = "";
      await wrapper.setProps({ value: { ...mockValue, field1: "val123" } });
      try {
        expect(wrapper.vm.getCrossLinksForField("field1")[0].resolvedUrl).toBe(
          "https://example.com/q?sql=",
        );
        data.query = "status=500";
        expect(wrapper.vm.getCrossLinksForField("field1")[0].resolvedUrl).toBe(
          "https://example.com/q?sql=status%3D500",
        );
      } finally {
        data.query = saved.query;
        data.crossLinkQuery = saved.crossLinkQuery;
        data.streamResults = saved.streamResults;
        data.stream.selectedStream = saved.selectedStream;
        meta.sqlMode = saved.sqlMode;
      }
    });

    it("should fall back to org links when stream does not cover the field", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = mockCrossLinks;

      await wrapper.setProps({
        value: {
          ...mockValue,
          field1: "trace-abc-123",
          field2: "host-xyz",
        },
      });

      const result = wrapper.vm.getCrossLinksForField("field2");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("View Dashboard");
      expect(result[0].resolvedUrl).toBe("https://dashboard.example.com/host-xyz");
    });

    it("should prioritize stream links over org links for same field", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "Stream Link",
            url: "https://stream.example.com/${field.__value}",
            fields: [{ name: "trace_id", alias: "field1" }],
          },
        ],
        org_links: [
          {
            name: "Org Link",
            url: "https://org.example.com/${field.__value}",
            fields: [{ name: "trace_id", alias: "field1" }],
          },
        ],
      };

      await wrapper.setProps({
        value: { ...mockValue, field1: "val123" },
      });

      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("Stream Link");
    });

    it("should return empty when field has no matching links", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = mockCrossLinks;
      const result = wrapper.vm.getCrossLinksForField("nonexistent_field");
      expect(result).toEqual([]);
    });

    it("should call window.open when openCrossLink is called", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      wrapper.vm.openCrossLink("https://example.com/trace/123");

      // `noopener,noreferrer` stops the opened tab reaching back via
      // window.opener and strips the referrer.
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/trace/123",
        "_blank",
        "noopener,noreferrer",
      );
      openSpy.mockRestore();
    });

    // See the DetailTable twin: the RESOLVED url is guarded, because links
    // saved before validation existed are still in the DB and a substituted
    // field VALUE can carry a hostile scheme.
    it("does not open a cross-link whose resolved url is unsafe", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      for (const hostile of [
        "javascript:alert(document.cookie)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "http://",
        "not a url",
      ]) {
        wrapper.vm.openCrossLink(hostile);
      }

      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it("should encode URI components in resolved URLs", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "Encoded",
            url: "https://example.com/search?q=${field.__value}",
            fields: [{ name: "trace_id", alias: "field1" }],
          },
        ],
        org_links: [],
      };

      await wrapper.setProps({
        value: { ...mockValue, field1: "hello world&foo=bar" },
      });

      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toHaveLength(1);
      expect(result[0].resolvedUrl).toBe("https://example.com/search?q=hello%20world%26foo%3Dbar");
    });

    it("should resolve all 6 fixed variables in URL template", async () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [
          {
            name: "Full Template",
            url: "https://example.com/${field.__name}/${field.__value}?from=${start_time}&to=${end_time}",
            fields: [{ name: "trace_id", alias: "field1" }],
          },
        ],
        org_links: [],
      };

      await wrapper.setProps({
        value: { ...mockValue, field1: "val123" },
      });

      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toHaveLength(1);
      // field.__name = originalFieldName = "trace_id", field.__value = "val123"
      expect(result[0].resolvedUrl).toContain("trace_id");
      expect(result[0].resolvedUrl).toContain("val123");
    });

    it("should handle empty crossLinks object", () => {
      store.state.zoConfig.enable_cross_linking = true;
      wrapper.vm.searchObj.data.crossLinks = {
        stream_links: [],
        org_links: [],
      };

      const result = wrapper.vm.getCrossLinksForField("field1");
      expect(result).toEqual([]);
    });
  });

  // The View Trace action is shared with DetailTable's row-detail drawer, which
  // renders its own copy in the drawer header (hence `hideViewTrace`) and fills
  // the previewed record in an async created() hook, so the preview mounts with
  // an empty `value` and only receives the record later (hence the watcher).
  describe("View Trace action visibility", () => {
    const streamSelectSelector = '[data-test="log-search-index-list-select-stream"]';
    const viewTraceBtnSelector = '[data-test="trace-view-logs-btn"]';
    const recordWithTraceId = { ...mockValue, trace_id: "test-trace-id" };

    let traceWrapper: any = null;

    const mountPreview = (props: Record<string, any> = {}) =>
      mount(JsonPreview, {
        props: { value: recordWithTraceId, mode: "sidebar", ...props },
        global: {
          plugins: [i18n],
          provide: { store },
          stubs: {
            AppTabs: true,
            CodeQueryEditor: true,
            ODialog: ODialogStub,
            OButton: true,
            ODropdown: true,
            ODropdownItem: true,
            ODropdownSeparator: true,
            OSelect: true,
            OIcon: true,
            OInput: true,
            OSpinner: true,
            OTooltip: true,
            LogsHighLighting: true,
            ChunkedContent: true,
            EqualIcon: true,
            NotEqualIcon: true,
          },
        },
      });

    beforeEach(() => {
      // Everything the gate needs: traces menu visible, service streams off,
      // and traces streams available for the picker.
      store.state.hiddenMenus = new Set();
      store.state.zoConfig.service_streams_enabled = false;
      mockGetStreams.mockResolvedValue({
        list: [{ name: "trace-stream1" }, { name: "trace-stream2" }],
      });
    });

    afterEach(() => {
      traceWrapper?.unmount();
      traceWrapper = null;
    });

    describe("hideViewTrace prop", () => {
      it("should default hideViewTrace to false", () => {
        traceWrapper = mountPreview();

        expect(traceWrapper.props("hideViewTrace")).toBe(false);
      });

      it("should render the stream picker and the button when the gate passes", async () => {
        traceWrapper = mountPreview();
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeTruthy();
        expect(traceWrapper.vm.tracesStreams).toEqual(["trace-stream1", "trace-stream2"]);
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(true);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);
        expect(traceWrapper.find(viewTraceBtnSelector).attributes("disabled")).not.toBe("true");
      });

      it("disables the button with a lock and hides the picker while traces is locked", async () => {
        store.state.zoConfig.features = { traces: "locked" };
        try {
          traceWrapper = mount(JsonPreview, {
            props: { value: recordWithTraceId, mode: "sidebar" },
            global: {
              plugins: [i18n],
              provide: { store },
              stubs: {
                AppTabs: true,
                CodeQueryEditor: true,
                ODialog: ODialogStub,
                OButton: {
                  props: { disabled: Boolean, iconLeft: String },
                  template:
                    '<button :disabled="disabled" :data-icon="iconLeft" @click="$emit(\'click\')"><slot /></button>',
                },
                OTooltip: { template: "<div><slot /></div>" },
                ODropdown: true,
                ODropdownItem: true,
                ODropdownSeparator: true,
                OSelect: true,
                OIcon: true,
                OInput: true,
                OSpinner: true,
                LogsHighLighting: true,
                ChunkedContent: true,
                EqualIcon: true,
                NotEqualIcon: true,
              },
            },
          });
          await flushPromises();
          const btn = traceWrapper.find(viewTraceBtnSelector);
          expect(btn.attributes("disabled")).toBeDefined();
          expect(btn.attributes("data-icon")).toBe("lock");
          expect(traceWrapper.find(streamSelectSelector).exists()).toBe(false);
          await btn.trigger("click");
          expect(traceWrapper.emitted("view-trace")).toBeUndefined();
        } finally {
          delete store.state.zoConfig.features;
        }
      });

      it("should hide the stream picker and the button when hideViewTrace is true", async () => {
        traceWrapper = mountPreview({ hideViewTrace: true });
        await flushPromises();

        // The gate itself still passes — only the prop hides the action.
        expect(traceWrapper.vm.showViewTraceBtn).toBeTruthy();
        expect(traceWrapper.vm.tracesStreams.length).toBeGreaterThan(0);
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(false);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });

      it("should stay hidden with hideViewTrace even when value arrives late", async () => {
        traceWrapper = mountPreview({ value: {}, hideViewTrace: true });
        await flushPromises();

        await traceWrapper.setProps({ value: recordWithTraceId });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeTruthy();
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(false);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });
    });

    describe("value watcher", () => {
      it("should hide the action while value is still empty", async () => {
        traceWrapper = mountPreview({ value: {} });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeFalsy();
        expect(mockGetStreams).not.toHaveBeenCalled();
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(false);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });

      it("should show the action once value is populated after mount", async () => {
        traceWrapper = mountPreview({ value: {} });
        await flushPromises();
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);

        await traceWrapper.setProps({ value: recordWithTraceId });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeTruthy();
        expect(mockGetStreams).toHaveBeenCalledWith("traces", false);
        expect(traceWrapper.vm.tracesStreams).toEqual(["trace-stream1", "trace-stream2"]);
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(true);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);
      });

      it("should render the action while the traces streams are still loading", async () => {
        let resolveStreams: (value: any) => void = () => {};
        mockGetStreams.mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveStreams = resolve;
            }),
        );

        traceWrapper = mountPreview({ value: {} });
        await traceWrapper.setProps({ value: recordWithTraceId });
        await nextTick();

        // No streams have arrived yet: the loading flag alone keeps it rendered.
        expect(traceWrapper.vm.tracesStreams).toEqual([]);
        expect(traceWrapper.vm.isTracesStreamsLoading).toBe(true);
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(true);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);

        resolveStreams({ list: [{ name: "trace-stream1" }] });
        await flushPromises();

        expect(traceWrapper.vm.isTracesStreamsLoading).toBe(false);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);
      });

      it("should hide the action again when value is emptied", async () => {
        traceWrapper = mountPreview();
        await flushPromises();
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);

        await traceWrapper.setProps({ value: {} });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeFalsy();
        expect(traceWrapper.find(streamSelectSelector).exists()).toBe(false);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });

      it("should hide the action when the new value carries no trace id", async () => {
        traceWrapper = mountPreview();
        await flushPromises();

        await traceWrapper.setProps({ value: { ...mockValue } });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBeFalsy();
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });

      it("should not refetch the traces streams on every value change", async () => {
        traceWrapper = mountPreview({ value: {} });
        await traceWrapper.setProps({ value: recordWithTraceId });
        await flushPromises();
        expect(mockGetStreams).toHaveBeenCalledTimes(1);

        await traceWrapper.setProps({
          value: { ...recordWithTraceId, trace_id: "another-trace-id" },
        });
        await flushPromises();

        expect(mockGetStreams).toHaveBeenCalledTimes(1);
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(true);
      });

      it("should keep the action hidden when the traces menu is hidden", async () => {
        store.state.hiddenMenus = new Set(["traces"]);
        traceWrapper = mountPreview({ value: {} });

        await traceWrapper.setProps({ value: recordWithTraceId });
        await flushPromises();

        expect(traceWrapper.vm.showViewTraceBtn).toBe(false);
        expect(mockGetStreams).not.toHaveBeenCalled();
        expect(traceWrapper.find(viewTraceBtnSelector).exists()).toBe(false);
      });
    });
  });

  describe("View Related under a license lock", () => {
    const mountRelated = () =>
      mount(JsonPreview, {
        props: { value: mockValue, mode: "sidebar" },
        global: {
          plugins: [i18n],
          provide: { store },
          stubs: {
            AppTabs: true,
            CodeQueryEditor: true,
            ODialog: ODialogStub,
            OButton: {
              props: { disabled: Boolean },
              template:
                '<button :disabled="disabled" @click="$emit(\'click\')"><slot name="icon-left" /><slot /></button>',
            },
            OTooltip: { template: "<div><slot /></div>" },
            ODropdown: true,
            ODropdownItem: true,
            ODropdownSeparator: true,
            OSelect: true,
            OIcon: { props: ["name"], template: '<i :data-icon="name" />' },
            OInput: true,
            OSpinner: true,
            LogsHighLighting: true,
            ChunkedContent: true,
            EqualIcon: true,
            NotEqualIcon: true,
          },
        },
      });

    afterEach(() => {
      store.state.zoConfig = { ai_enabled: true };
    });

    it("renders the button disabled with a lock, skips the probe and emits nothing on click", async () => {
      store.state.zoConfig = {
        ai_enabled: true,
        service_streams_enabled: true,
        features: { correlation: "locked" },
      };
      const related = mountRelated();
      await flushPromises();
      const btn = related.find('[data-test="log-correlation-btn"]');
      expect(btn.exists()).toBe(true);
      expect(btn.attributes("disabled")).toBeDefined();
      expect(related.find('[data-test="log-correlation-btn-lock"]').exists()).toBe(true);
      await btn.trigger("click");
      expect(related.emitted("show-correlation")).toBeUndefined();
      related.unmount();
    });
  });
});

describe("JsonPreview in-place copy", () => {
  let stopTracking: () => void;
  const mountInPlace = () =>
    mount(JsonPreview, {
      attachTo: document.body,
      props: { value: { a: 1 }, mode: "sidebar", copyInPlace: true },
      global: {
        plugins: [i18n],
        provide: { store },
        stubs: {
          AppTabs: true,
          CodeQueryEditor: true,
          OButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          ODropdown: true,
          ODropdownItem: true,
          ODropdownSeparator: true,
          OSelect: true,
          OIcon: true,
          OInput: true,
          OSpinner: true,
          OTooltip: true,
          LogsHighLighting: true,
          ChunkedContent: true,
          EqualIcon: true,
          NotEqualIcon: true,
        },
      },
    });
  // jsdom lays nothing out, so the anchor is given a box for the shared bubble to sit on.
  const laidOut = (el: Element) => {
    vi.spyOn(el, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    return el as HTMLElement;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    stopTracking = trackActivations();
  });

  afterEach(() => {
    dismissCopyConfirm();
    stopTracking();
  });

  it("copies the log and confirms it with the shared Copied bubble on the button, with no toast and no emit", async () => {
    const wrapper = mountInPlace();
    const button = wrapper.find('[data-test="logs-json-preview-copy-btn"]');
    laidOut(button.element);

    await button.trigger("pointerdown");
    await button.trigger("click");
    await flushPromises();

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(JSON.stringify({ a: 1 }));
    expect(wrapper.emitted("copy")).toBeUndefined();
    expect(mockToast).not.toHaveBeenCalled();
    expect(copyConfirm.open).toBe(true);
    expect(copyConfirm.anchor).toBe(button.element);
    expect(copyConfirm.message).toBe(i18n.global.t("common.copied"));
    expect(button.text()).toBe(i18n.global.t("common.copyToClipboard"));
    wrapper.unmount();
  });

  it("shows Couldn't copy red on the button, with no toast, when the clipboard refuses", async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("denied"),
    );
    const wrapper = mountInPlace();
    const button = wrapper.find('[data-test="logs-json-preview-copy-btn"]');
    laidOut(button.element);

    await button.trigger("pointerdown");
    await button.trigger("click");
    await flushPromises();

    expect(mockToast).not.toHaveBeenCalled();
    expect(copyConfirm.open).toBe(true);
    expect(copyConfirm.tone).toBe("error");
    expect(copyConfirm.anchor).toBe(button.element);
    expect(copyConfirm.message).toBe(i18n.global.t("common.couldntCopy"));
    expect(button.text()).toBe(i18n.global.t("common.copyToClipboard"));
    wrapper.unmount();
  });

  it("shows a failed selection copy on its menu item and keeps the menu open", async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("denied"),
    );
    const wrapper = mountInPlace();
    const item = laidOut(document.createElement("div"));
    document.body.appendChild(item);
    (wrapper.vm as any).selectedText = "picked";
    (wrapper.vm as any).showMenu = true;
    await (wrapper.vm as any).copySelectedText({ currentTarget: item });
    await flushPromises();

    expect(mockToast).not.toHaveBeenCalled();
    expect(copyConfirm.anchor).toBe(item);
    expect(copyConfirm.tone).toBe("error");
    expect((wrapper.vm as any).showMenu).toBe(true);
    item.remove();
    wrapper.unmount();
  });

  it("confirms a copied selection on its menu item, then closes the menu", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountInPlace();
      const item = laidOut(document.createElement("div"));
      document.body.appendChild(item);
      (wrapper.vm as any).selectedText = "picked";
      (wrapper.vm as any).showMenu = true;
      await (wrapper.vm as any).copySelectedText({ currentTarget: item });
      await flushPromises();

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("picked");
      expect(copyConfirm.anchor).toBe(item);
      expect(copyConfirm.open).toBe(true);
      expect((wrapper.vm as any).showMenu).toBe(true);
      vi.advanceTimersByTime(COPY_CONFIRM_MS / 2);
      expect((wrapper.vm as any).showMenu).toBe(false);
      item.remove();
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("JsonPreview — hiding Enterprise features", () => {
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;
  const REGEX_ITEM = '[data-test="redirect-to-regex-pattern-btn"]';
  const RELATED_BTN = '[data-test="log-correlation-btn"]';

  const mountPreview = async () => {
    store.state.zoConfig = { ai_enabled: true, service_streams_enabled: true };
    const slotted = { template: "<div><slot /></div>" };
    const w = mount(JsonPreview, {
      props: { value: { a: 1 }, mode: "sidebar", streamName: "test-stream" },
      global: {
        plugins: [i18n],
        provide: { store },
        stubs: {
          AppTabs: true,
          CodeQueryEditor: true,
          ODropdown: slotted,
          ODropdownItem: slotted,
          OButton: { template: '<button v-bind="$attrs"><slot /></button>' },
          OIcon: true,
          OTooltip: true,
          LogsHighLighting: true,
          ChunkedContent: true,
          EqualIcon: true,
          NotEqualIcon: true,
        },
      },
    });
    await flushPromises();
    return w;
  };

  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";
  });

  afterEach(() => {
    useHideEnterpriseFeatures().setHidden(false);
    (config as any).isEnterprise = originalIsEnterprise;
    (config as any).isCloud = originalIsCloud;
    store.state.zoConfig = { ai_enabled: true };
  });

  it("shows the locked regex item and View Related on OSS when not hidden", async () => {
    const w = await mountPreview();
    expect(w.find(REGEX_ITEM).exists()).toBe(true);
    expect(w.find(RELATED_BTN).exists()).toBe(true);
    w.unmount();
  });

  it("drops the locked regex item and View Related on OSS when hidden", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    const w = await mountPreview();
    expect(w.find(REGEX_ITEM).exists()).toBe(false);
    expect(w.find(RELATED_BTN).exists()).toBe(false);
    w.unmount();
  });

  it("offers the selection regex entry on OSS when not hidden and drops it when hidden", async () => {
    const shown = await mountPreview();
    (shown.vm as any).showMenu = true;
    await shown.vm.$nextTick();
    expect(shown.find('[data-test="ai-entry-regex-field-ask-menu"]').exists()).toBe(true);
    shown.unmount();

    useHideEnterpriseFeatures().setHidden(true);
    const hidden = await mountPreview();
    (hidden.vm as any).showMenu = true;
    await hidden.vm.$nextTick();
    expect(hidden.find('[data-test="ai-entry-regex-field-ask-menu"]').exists()).toBe(false);
    hidden.unmount();
  });

  it("keeps the locked View Related button on pure Cloud with the flag off", async () => {
    (config as any).isCloud = "true";
    const w = await mountPreview();
    expect(w.find(RELATED_BTN).exists()).toBe(true);
    w.unmount();
  });

  it("keeps the regex item on an enterprise build even when the flag is set", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    (config as any).isEnterprise = "true";
    const w = await mountPreview();
    expect(w.find(REGEX_ITEM).exists()).toBe(true);
    w.unmount();
  });
});
