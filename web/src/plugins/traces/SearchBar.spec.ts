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
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { ref, computed, reactive } from "vue";
import store from "@/test/unit/helpers/store";
import appStore from "@/stores";
import router from "@/test/unit/helpers/router";
import config from "@/aws-exports";

// ---------------------------------------------------------------------------
// Module-level mocks — vi.mock is hoisted by Vitest; never use vi.doMock here
// ---------------------------------------------------------------------------

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (k: string) => k }),
}));

vi.mock("@/services/product_analytics", () => ({
  default: { track: vi.fn() },
}));

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "true" },
}));

const nlFilterMock = vi.hoisted(() =>
  vi.fn((_sql: string, _parser: unknown): string | null => null),
);
vi.mock("@/plugins/traces/utils/nlSqlToTracesFilter", () => ({
  nlSqlToTracesFilter: nlFilterMock,
}));

// getImageURL is called by the metricsIcon computed; stub to avoid asset loading.
// Use importOriginal so mergeRoutes (used by router.ts) is not lost.
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    getImageURL: (path: string) => `/mocked/${path}`,
    b64EncodeUnicode: (s: string) => btoa(s),
    b64EncodeStandard: (s: string) => btoa(s),
    useLocalTraceFilterField: () => ({ value: null }),
    timestampToTimezoneDate: () => "2024-01-01",
  };
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn().mockResolvedValue({
      name: "default",
      schema: [{ name: "timestamp" }, { name: "trace_id" }],
    }),
  }),
}));

// The last autoCompleteData the component created, so tests can read the stream context it was given.
const suggestState = vi.hoisted(() => ({
  autoCompleteData: null as any,
  setValuesTimeRange: vi.fn(),
  resolveFieldValuesDetailed: vi.fn(),
  updateFieldKeywords: null as any,
}));
const editorDiagnostics = vi.hoisted(() => ({ last: null as any }));

vi.mock("@/composables/useSuggestions", () => ({
  default: () => ({
    autoCompleteData: (suggestState.autoCompleteData = ref({
      query: "",
      cursorIndex: 0,
      fieldValues: {},
      popup: { open: vi.fn() },
      org: "",
      streamType: "",
      streamName: "",
    })),
    autoCompleteKeywords: ref(["SELECT", "FROM", "WHERE"]),
    effectiveKeywords: ref([]),
    getSuggestions: vi.fn(),
    updateFieldKeywords: (suggestState.updateFieldKeywords = vi.fn()),
    updateStreamKeywords: vi.fn(),
    setValuesTimeRange: suggestState.setValuesTimeRange,
    resolveFieldValuesDetailed: suggestState.resolveFieldValuesDetailed,
  }),
}));

// useParser is dynamically imported inside onBeforeUnmount; stub the module.
vi.mock("@/composables/useParser", () => ({
  default: () => ({
    sqlParser: vi.fn().mockResolvedValue({
      astify: vi.fn().mockReturnValue({ from: [{ table: "default" }] }),
    }),
  }),
}));

const { downloadFileMock, toastMock } = vi.hoisted(() => ({
  downloadFileMock: vi.fn(),
  toastMock: vi.fn(),
}));

vi.mock("@/utils/dom", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  downloadFile: downloadFileMock,
}));

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  toast: toastMock,
}));

const {
  mockSavedViewsGet,
  mockSavedViewsPost,
  mockSavedViewsPut,
  mockSavedViewsDelete,
  mockGetViewDetail,
  mockConfirm,
} = vi.hoisted(() => ({
  mockSavedViewsGet: vi.fn(),
  mockSavedViewsPost: vi.fn(),
  mockSavedViewsPut: vi.fn(),
  mockSavedViewsDelete: vi.fn(),
  mockGetViewDetail: vi.fn(),
  mockConfirm: vi.fn(),
}));

vi.mock("@/services/saved_views", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get: mockSavedViewsGet,
      post: mockSavedViewsPost,
      put: mockSavedViewsPut,
      delete: mockSavedViewsDelete,
      getViewDetail: mockGetViewDetail,
    },
  });
});

vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm }),
}));

// Read at setup time, so set it before mounting.
const breakpointState = vi.hoisted(() => ({ lgUp: true }));

vi.mock("@/composables/useBreakpoint", () => ({
  default: () => ({
    isMobile: { value: false },
    isTablet: { value: !breakpointState.lgUp },
    isDesktop: { value: breakpointState.lgUp },
    mdUp: { value: true },
    lgUp: { value: breakpointState.lgUp },
  }),
}));

// ---------------------------------------------------------------------------
// Shared mutable searchObj — reset to a fresh copy in every beforeEach so
// that mutations in one test cannot affect the next.
// ---------------------------------------------------------------------------

const makeSearchObj = () =>
  reactive({
    organizationIdentifier: "default",
    runQuery: false,
    loading: false,
    loadingStream: false,
    searchApplied: false,
    config: {},
    meta: {
      showFields: true,
      showQuery: true,
      showHistogram: true,
      showDetailTab: false,
      showTraceDetails: false,
      sqlMode: false,
      scope: "all" as "all" | "root" | "entrypoint",
      groupBy: "",
      searchMode: "traces" as "traces" | "spans" | "service-graph" | "services-catalog",
      queryEditorPlaceholderFlag: true,
      metricsRangeFilters: new Map<string, { panelTitle: string; start: number; end: number }>(),
      resultGrid: {
        wrapCells: false,
        manualRemoveFields: false,
        rowsPerPage: 25,
        showPagination: false,
        sortBy: "start_time",
        sortOrder: "desc",
        chartInterval: "1 second",
        chartKeyFormat: "HH:mm:ss",
        navigation: { currentRowIndex: 0 },
      },
      scrollInfo: {},
      serviceColors: {},
      redirectedFromLogs: false,
      searchApplied: false,
      serviceGraphVisualizationType: "tree" as "tree" | "graph",
      serviceGraphLayoutType: "horizontal" as string,
      liveMode: false,
      lastRunSignature: null as string | null,
    },
    data: {
      query: "",
      editorValue: "",
      advanceFiltersQuery: "",
      parsedQuery: {},
      errorMsg: "",
      errorCode: 0,
      errorDetail: "",
      additionalErrorMsg: "",
      stream: {
        streamLists: [],
        selectedStream: { label: "default", value: "default" },
        selectedStreamFields: [
          { name: "timestamp" },
          { name: "trace_id" },
          { name: "span_id" },
          { name: "service_name" },
        ],
        selectedFields: [] as string[],
        hasParentColumn: false,
        filterField: "",
        addToFilter: "",
        removeFilterField: "",
        sqlFieldFilter: null as { field: string; values: string[]; exclude: boolean } | null,
        sqlFieldConditions: {} as Record<
          string,
          { text: string; values: string[]; exclude: boolean }
        >,
        refusedSqlPicks: 0,
        fieldsInAll: {} as Record<string, string>,
        functions: [],
        filters: [] as any[],
        fieldValues: {} as Record<
          string,
          {
            isLoading: boolean;
            values: any[];
            selectedValues: string[];
            size: number;
            isOpen: boolean;
            searchKeyword: string;
          }
        >,
      },
      resultGrid: {
        currentDateTime: new Date(),
        currentPage: 0,
        columns: [] as any[],
      },
      queryPayload: {} as any,
      transforms: [] as any[],
      queryResults: {
        hits: [
          {
            trace_id: "trace-1",
            span_id: "span-1",
            service_name: "svc-a",
            timestamp: 1700000000000,
          },
          {
            trace_id: "trace-2",
            span_id: "span-2",
            service_name: "svc-b",
            timestamp: 1700000001000,
          },
        ],
      },
      sortedQueryResults: [] as any[],
      streamResults: [] as any[],
      histogram: {} as any,
      datetime: {
        startTime: Date.now() - 900_000,
        endTime: Date.now(),
        relativeTimePeriod: "15m",
        type: "relative",
        queryRangeRestrictionInHour: 0,
        queryRangeRestrictionMsg: "",
      },
      searchAround: { indexTimestamp: 0, size: 10, histogramHide: false },
      traceDetails: {
        selectedTrace: null,
        traceId: "",
        spanList: [],
        isLoadingTraceMeta: false,
        isLoadingTraceDetails: false,
        selectedSpanId: "",
        expandedSpans: [] as string[],
        showSpanDetails: false,
        selectedLogStreams: [] as string[],
      },
    },
  });

// This variable is reassigned in beforeEach; the mock factory reads it at
// call-time so every mount gets the fresh instance.
let searchObjInstance = makeSearchObj();

const tracesParserRef = vi.hoisted(() => ({ value: { astify: (() => ({})) as any } }));

// The real two-text state over each test's searchObj, shared like the module singleton it stands for.
const sqlTextsByObj = new WeakMap<object, ReturnType<typeof createTracesSqlTexts>>();
const sqlTextsOf = (obj: any) => {
  if (!sqlTextsByObj.has(obj)) sqlTextsByObj.set(obj, createTracesSqlTexts(obj, tracesParserRef));
  return sqlTextsByObj.get(obj)!;
};

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    ...sqlTextsOf(searchObjInstance),
    resetSqlTexts: sqlTextsOf(searchObjInstance).reset,
    get searchObj() {
      return searchObjInstance;
    },
    tracesParser: tracesParserRef,
    tracesShareURL: computed(() => "http://localhost/traces?shared=1"),
    resetSearchObj: vi.fn(),
    updatedLocalLogFilterField: vi.fn(),
    getUrlQueryParams: vi.fn().mockReturnValue({}),
    copyTracesUrl: vi.fn(),
    buildQueryDetails: vi.fn(),
    navigateToLogs: vi.fn(),
    formatTracesMetaData: vi.fn().mockReturnValue([]),
  }),
}));

const alertAction = vi.hoisted(() => ({
  createAlert: vi.fn(),
  disabledReason: { value: null as string | null },
  queryNotRun: { value: false },
}));

vi.mock("@/plugins/traces/composables/useTracesAlertAction", async () => {
  const { computed } = await import("vue");
  return {
    useTracesAlertAction: () => ({
      createAlert: alertAction.createAlert,
      disabledReason: computed(() => alertAction.disabledReason.value),
      queryNotRun: computed(() => alertAction.queryNotRun.value),
    }),
  };
});

// ---------------------------------------------------------------------------
// Import the component AFTER all vi.mock declarations.
import queryHistory from "@/services/query_history";
import { queryClient } from "@/composables/query/queryClient";
// ---------------------------------------------------------------------------
import SearchBar from "@/plugins/traces/SearchBar.vue";
import SqlFilterBuilder from "@/components/filterBar/SqlFilterBuilder.vue";
import analytics from "@/services/product_analytics";
import SavedViewsSubmenu from "@/components/savedViews/SavedViewsSubmenu.vue";
import { useToolbarPins } from "@/composables/useToolbarPins";
import { placeCaret } from "@/test/unit/helpers/monacoCaret";
import { tracesSearchRunSignature } from "@/plugins/traces/tracesSearchBar.utils";
import { createTracesSqlTexts } from "@/utils/traces/tracesSqlTexts";

// ---------------------------------------------------------------------------
// DOM anchor node required by attachTo
// ---------------------------------------------------------------------------
const appNode = document.createElement("div");
appNode.setAttribute("id", "app");
document.body.appendChild(appNode);

// ---------------------------------------------------------------------------
// Stubs shared across all mounts — one place to update when the template changes
// ---------------------------------------------------------------------------
const sharedStubs = {
  DateTime: {
    template: '<div data-test="logs-search-bar-date-time-dropdown" />',
    props: {
      autoApply: null,
      defaultType: null,
      defaultAbsoluteTime: null,
      defaultRelativeTime: null,
      queryRangeRestrictionInHour: null,
      queryRangeRestrictionMsg: null,
      calendarPresets: Boolean,
      disable: Boolean,
    },
    emits: ["on:date-change", "on:timezone-change"],
    setup() {
      return {
        setRelativeTime: vi.fn(),
        setAbsoluteTime: vi.fn(),
        setDateType: vi.fn(),
        refresh: vi.fn(),
      };
    },
  },
  UnifiedQueryEditor: {
    // Monaco's caret element: the recent-searches dropdown opens at it.
    template:
      '<div data-test="code-query-editor-stub"><div class="monaco-editor"><div class="cursors-layer"><div class="cursor" /></div></div></div>',
    mounted(this: { $el: Element }) {
      placeCaret(this.$el.querySelector(".cursor"));
    },
    props: [
      "editorId",
      "query",
      "keywords",
      "functions",
      "language",
      "class",
      "filterMode",
      "debounceTime",
      "fieldValueResolver",
      "hideNlToggle",
      "nlpMode",
      "transformGeneratedQuery",
      "fullTextSearch",
      "valuesTimeRange",
    ],
    emits: ["update:query", "run-query", "focus", "blur", "user-edit", "update:nlpMode"],
    setup(_: unknown, { emit }: { emit: (event: "focus") => void }) {
      return {
        setValue: vi.fn(),
        getCursorIndex: vi.fn().mockReturnValue(0),
        triggerAutoComplete: vi.fn(),
        addErrorDiagnostics: (ranges: unknown) => (editorDiagnostics.last = ranges),
        // Monaco fires its focus event inside focus(), in the same tick.
        focus: () => emit("focus"),
      };
    },
  },
  SyntaxGuide: {
    template:
      '<div data-test="traces-search-bar-syntax-guide-btn" class="syntax-guide-stub" :data-stream="stream" />',
    props: ["sqlmode", "menuItem", "stream"],
  },
  ShareButton: {
    template: '<button data-test="logs-search-bar-share-link-btn" class="share-btn-stub" />',
    props: ["url", "buttonClass", "buttonSize"],
  },
  // OToggleGroup: stub to render inline without Reka UI context requirements
  OToggleGroup: {
    name: "OToggleGroup",
    template:
      '<div class="o-toggle-group-stub logs-visualize-toggle button-group" v-bind="$attrs"><slot /></div>',
    props: ["modelValue"],
    emits: ["update:modelValue"],
  },
  // OToggleGroupItem: stub that emits the value up to the parent OToggleGroup
  OToggleGroupItem: {
    name: "OToggleGroupItem",
    template: `<button
      class="o-toggle-group-item-stub"
      :class="{ selected: isSelected }"
      :data-state="isSelected ? 'on' : 'off'"
      v-bind="$attrs"
      @click="$parent.$emit('update:modelValue', value)"
    ><slot name="icon-left" /><slot /></button>`,
    props: ["value", "size"],
    computed: {
      isSelected() {
        return this.$parent?.modelValue === this.value;
      },
    },
  },
  // ODropdown stub to render portal content inline
  ODropdown: {
    name: "ODropdown",
    template: '<div class="o-dropdown-stub" v-bind="$attrs"><slot name="trigger" /><slot /></div>',
    emits: ["update:open"],
    props: ["open", "side", "align", "sideOffset"],
  },
  ODropdownItem: {
    name: "ODropdownItem",
    template:
      '<div class="o-dropdown-item-stub" v-bind="$attrs" @click="$emit(\'select\')"><slot name="icon-left" /><slot /><slot name="icon-right" /></div>',
    emits: ["select"],
  },
  ODropdownGroup: {
    template: '<div v-bind="$attrs"><slot name="label-action" /><slot /></div>',
  },
  ODropdownSeparator: { template: "<hr />" },
  AddToDashboard: {
    name: "AddToDashboard",
    template: '<div data-test="traces-add-to-dashboard-stub" />',
    props: ["open", "panels", "notice", "dashboardPanelData"],
  },
  ODropdownSub: {
    name: "ODropdownSub",
    template:
      '<div class="o-dropdown-sub-stub" v-bind="$attrs"><slot name="icon-left" /><slot name="trigger" /><slot name="icon-right" /><slot /></div>',
    props: ["open", "textValue", "description"],
  },
};

// ---------------------------------------------------------------------------
// Mount factory — eliminates per-test stub duplication
// ---------------------------------------------------------------------------
function mountSearchBar(props: Record<string, unknown> = {}): VueWrapper {
  return mount(SearchBar, {
    attachTo: "#app",
    props: {
      fieldValues: {},
      isLoading: false,
      ...props,
    },
    global: {
      plugins: [store, router],
      stubs: sharedStubs,
    },
  });
}

// jsdom reports zero widths, so the pinned saved-views group would always fall back into More.
function mockToolbarWidth(width: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { width: this.classList.contains("justify-between") ? width : 0 } as DOMRect;
  });
}

// Minimal RFC 4180 reader so the test checks column alignment independently of the writer.
function csvToRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (quoted) {
      if (ch === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------
describe("SearchBar", () => {
  let wrapper: VueWrapper;
  let desktopWidthSpy: ReturnType<typeof mockToolbarWidth>;

  beforeEach(() => {
    // Fresh searchObj per test — mutations cannot bleed across tests.
    searchObjInstance = makeSearchObj();
    // A desktop-wide bar by default; jsdom's zero width is the narrowest collapse stage.
    desktopWidthSpy = mockToolbarWidth(1600);

    // Spy on router so updateDateTime's route guard does not early-return.
    vi.spyOn(router, "currentRoute", "get").mockReturnValue({
      value: {
        name: "traces",
        query: { stream: "default", org_identifier: "default" },
      },
    } as any);
  });

  afterEach(() => {
    wrapper?.unmount();
    desktopWidthSpy.mockRestore();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  describe("smoke render", () => {
    it("should mount without errors", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find(".search-bar-component").exists()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("toolbar row height", () => {
    it("reads the shared toolbar-row height the AI side panel's header also uses", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.get("#searchBarComponent > div").classes()).toContain("lg:h-toolbar-row");
    });
  });

  // -------------------------------------------------------------------------
  describe("tab toggle visibility", () => {
    it("should render tab toggle buttons on enterprise", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      // OToggleGroup replaces the old .button-group.logs-visualize-toggle div.
      // All four modes render as in-page tabs — Service Graph and Services
      // Catalog switch views inline on the Traces page (`?tab=`).
      expect(wrapper.find(".o-toggle-group-stub").exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-mode-traces-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-service-graph-toggle"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-mode-services-catalog-btn"]').exists()).toBe(
        true,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Service Graph toggle on an OSS build", () => {
    afterEach(() => {
      config.isEnterprise = "true";
    });

    it("omits the toggle when the build is not enterprise and not cloud", async () => {
      config.isEnterprise = "false";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-service-graph-toggle"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-search-mode-traces-btn"]').exists()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("search mode toggle emits (update:searchMode)", () => {
    it("should emit update:searchMode with 'service-graph' when the service-graph button is clicked", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const sgBtn = wrapper.find('[data-test="traces-service-graph-toggle"]');
      expect(sgBtn.exists()).toBe(true);
      await sgBtn.trigger("click");

      expect(wrapper.emitted("update:searchMode")).toBeTruthy();
      expect(wrapper.emitted("update:searchMode")![0]).toEqual(["service-graph"]);
    });

    it("should emit update:searchMode with 'services-catalog' when the services-catalog button is clicked", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const scBtn = wrapper.find('[data-test="traces-search-mode-services-catalog-btn"]');
      expect(scBtn.exists()).toBe(true);
      await scBtn.trigger("click");

      expect(wrapper.emitted("update:searchMode")).toBeTruthy();
      expect(wrapper.emitted("update:searchMode")![0]).toEqual(["services-catalog"]);
    });
  });

  // -------------------------------------------------------------------------
  describe("searchMode conditional rendering", () => {
    it("should show search controls when searchMode is 'traces'", async () => {
      searchObjInstance.meta.searchMode = "traces";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-search-bar-date-time-dropdown"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    });

    it("should hide search controls when searchMode is 'service-graph'", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="logs-search-bar-date-time-dropdown"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(false);
    });

    it("should hide search controls when searchMode is 'services-catalog'", async () => {
      searchObjInstance.meta.searchMode = "services-catalog";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="logs-search-bar-date-time-dropdown"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(false);
    });

    it("should re-show controls when searchMode changes back to 'traces'", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(false);

      searchObjInstance.meta.searchMode = "traces";
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("per-mode toolbars", () => {
    it("should show the Service Graph toolbar (DateTime, refresh, view toggles) in service-graph mode", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="service-graph-date-time-picker"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="service-graph-refresh-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="service-graph-tree-view-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="service-graph-graph-view-btn"]').exists()).toBe(true);
      // Services Catalog toolbar is not co-mounted
      expect(wrapper.find('[data-test="services-catalog-date-time-picker"]').exists()).toBe(false);
    });

    it("should show the Services Catalog toolbar (DateTime, refresh) in services-catalog mode", async () => {
      searchObjInstance.meta.searchMode = "services-catalog";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-date-time-picker"]').exists()).toBe(true);
      // Service Graph toolbar is not co-mounted
      expect(wrapper.find('[data-test="service-graph-date-time-picker"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-graph-refresh-btn"]').exists()).toBe(false);
    });

    it.each(["service-graph", "services-catalog"])(
      "keeps a shared calendar range on the %s picker by offering calendar presets",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        wrapper = mountSearchBar();
        await flushPromises();

        const picker = wrapper.findComponent(`[data-test="${mode}-date-time-picker"]`);
        expect(picker.props("calendarPresets")).toBe(true);
      },
    );

    it("should emit services-catalog-refresh from the toolbar refresh button in services-catalog mode", async () => {
      searchObjInstance.meta.searchMode = "services-catalog";
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="services-catalog-refresh-btn"]').trigger("click");

      expect(wrapper.emitted("services-catalog-refresh")).toHaveLength(1);
      expect(wrapper.emitted("service-graph-refresh")).toBeFalsy();
    });

    it.each([
      ["service-graph", "service-graph-refresh-btn"],
      ["services-catalog", "services-catalog-refresh-btn"],
    ])(
      "shows one refresh button beside the %s time picker with the tab's own load state",
      async (mode, testId) => {
        searchObjInstance.meta.searchMode = mode;
        wrapper = mountSearchBar({ refreshLoading: true, refreshLastRunAt: 1_700_000_000_000 });
        await flushPromises();

        const buttons = wrapper.findAllComponents({ name: "ORefreshButton" });
        expect(buttons).toHaveLength(1);
        expect(buttons[0].props()).toMatchObject({
          dataTest: testId,
          layout: "inline",
          loading: true,
          lastRunAt: 1_700_000_000_000,
        });
        const picker = wrapper.find(`[data-test="${mode}-date-time-picker"]`).element;
        expect(picker.nextElementSibling?.getAttribute("data-test")).toBe(testId);
      },
    );

    it("should emit service-graph-refresh when the graph refresh button is clicked", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="service-graph-refresh-btn"]').trigger("click");

      expect(wrapper.emitted("service-graph-refresh")).toBeTruthy();
    });

    it("disables the Service Graph refresh with the reason while the org has no trace stream", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar({ noStreamsInOrg: true });
      await flushPromises();

      expect(wrapper.findComponent({ name: "ORefreshButton" }).props()).toMatchObject({
        disabled: true,
        tooltip: "search.sendDataFirst",
      });
    });

    it("shows how long ago the Service Graph last loaded beside its refresh control", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      const lastRunAt = Date.now() - 3 * 60 * 1000;
      wrapper = mountSearchBar({ refreshLastRunAt: lastRunAt });
      await flushPromises();

      const refresh = wrapper.findComponent({ name: "ORefreshButton" });
      expect(refresh.props("lastRunAt")).toBe(lastRunAt);
      expect(refresh.find('[data-test="service-graph-refresh-btn"]').exists()).toBe(true);
      // vue-i18n is mocked to return keys, so the age renders as its key.
      expect(refresh.text()).toContain("refreshButton.minutesAgo");
    });

    it("marks the Service Graph refresh control busy while the graph loads", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar({ refreshLoading: true });
      await flushPromises();

      expect(wrapper.findComponent({ name: "ORefreshButton" }).props("loading")).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("search mode toggle (update:searchMode)", () => {
    it("should emit update:searchMode with 'traces' when Traces button is clicked", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const tracesBtn = wrapper.find('[data-test="traces-search-mode-traces-btn"]');
      expect(tracesBtn.exists()).toBe(true);
      await tracesBtn.trigger("click");

      expect(wrapper.emitted("update:searchMode")).toBeTruthy();
      expect(wrapper.emitted("update:searchMode")![0]).toEqual(["traces"]);
    });

    it("should emit update:searchMode with 'spans' when Spans button is clicked", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const spansBtn = wrapper.find('[data-test="traces-search-mode-spans-btn"]');
      expect(spansBtn.exists()).toBe(true);
      await spansBtn.trigger("click");

      expect(wrapper.emitted("update:searchMode")).toBeTruthy();
      expect(wrapper.emitted("update:searchMode")![0]).toEqual(["spans"]);
    });

    it("should apply 'selected' class to Traces button when searchMode is 'traces'", async () => {
      searchObjInstance.meta.searchMode = "traces";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-mode-traces-btn"]').classes()).toContain(
        "selected",
      );
      expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').classes()).not.toContain(
        "selected",
      );
    });

    it("should apply 'selected' class to Spans button when searchMode is 'spans'", async () => {
      searchObjInstance.meta.searchMode = "spans";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').classes()).toContain(
        "selected",
      );
      expect(wrapper.find('[data-test="traces-search-mode-traces-btn"]').classes()).not.toContain(
        "selected",
      );
    });

    it("should apply 'selected' class to Services Catalog button when searchMode is 'services-catalog'", async () => {
      searchObjInstance.meta.searchMode = "services-catalog";
      wrapper = mountSearchBar();
      await flushPromises();

      expect(
        wrapper.find('[data-test="traces-search-mode-services-catalog-btn"]').classes(),
      ).toContain("selected");
      expect(wrapper.find('[data-test="traces-search-mode-traces-btn"]').classes()).not.toContain(
        "selected",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("RED Metrics toggle", () => {
    it("should render the metrics toggle inside the More menu, not on the toolbar", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const menuItem = wrapper.find('[data-test="traces-search-bar-menu-metrics-btn"]');
      expect(menuItem.exists()).toBe(true);
      expect(menuItem.text()).toContain("traces.redMetrics");
      expect(
        menuItem.find('[data-test="traces-search-bar-show-metrics-toggle-btn"]').exists(),
      ).toBe(true);
      expect(
        wrapper.findAll('[data-test="traces-search-bar-show-metrics-toggle-btn"]'),
      ).toHaveLength(1);
    });

    it("should toggle showHistogram when the menu item is selected", async () => {
      searchObjInstance.meta.showHistogram = true;
      wrapper = mountSearchBar();
      await flushPromises();

      const item = wrapper
        .findAllComponents({ name: "ODropdownItem" })
        .find((c) => c.attributes("data-test") === "traces-search-bar-menu-metrics-btn")!;
      item.vm.$emit("select", new Event("select"));
      await flushPromises();
      expect(searchObjInstance.meta.showHistogram).toBe(false);

      item.vm.$emit("select", new Event("select"));
      await flushPromises();
      expect(searchObjInstance.meta.showHistogram).toBe(true);
    });

    it("should flip showHistogram exactly once when the switch itself is clicked", async () => {
      searchObjInstance.meta.showHistogram = true;
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper
        .find(
          '[data-test="traces-search-bar-menu-metrics-btn"] [data-test="traces-search-bar-show-metrics-toggle-btn"]',
        )
        .trigger("click");
      await flushPromises();

      expect(searchObjInstance.meta.showHistogram).toBe(false);
    });

    it("should keep the Syntax Guide in the More menu", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-syntax-guide-btn"]').exists()).toBe(true);
    });

    it("should pass the selected stream to the Syntax Guide", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const guide = wrapper.find('[data-test="traces-search-bar-syntax-guide-btn"]');
      expect(guide.attributes("data-stream")).toBe("default");
    });

    it.each(["service-graph", "services-catalog"] as const)(
      "should hide the metrics toggle in %s mode",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        wrapper = mountSearchBar();
        await flushPromises();

        expect(wrapper.find('[data-test="traces-search-bar-menu-metrics-btn"]').exists()).toBe(
          false,
        );
      },
    );
  });

  // -------------------------------------------------------------------------
  describe("RED Metrics pin", () => {
    const { isPinned, togglePin } = useToolbarPins("traces");
    let widthSpy: ReturnType<typeof mockToolbarWidth>;

    const pinBtn = () => wrapper.find('[data-test="traces-search-bar-menu-pin-metrics-btn"]');
    const pinnedBtn = () => wrapper.find('[data-test="traces-search-bar-metrics-pinned-btn"]');
    const savedViewsGroup = () => wrapper.find('[data-test="traces-search-bar-saved-views"]');
    const menuItem = () => wrapper.find('[data-test="traces-search-bar-menu-metrics-btn"]');
    const resetPins = () => {
      if (isPinned("histogram")) togglePin("histogram");
      if (isPinned("sqlMode")) togglePin("sqlMode");
      if (!isPinned("savedViews")) togglePin("savedViews");
    };
    const useWidth = (width: number) => {
      widthSpy.mockRestore();
      widthSpy = mockToolbarWidth(width);
    };

    beforeEach(() => {
      mockSavedViewsGet.mockResolvedValue({ data: { views: [] } });
      searchObjInstance.meta.searchMode = "spans";
      breakpointState.lgUp = true;
      resetPins();
      widthSpy = mockToolbarWidth(1600);
    });

    afterEach(() => {
      widthSpy.mockRestore();
      breakpointState.lgUp = true;
      resetPins();
    });

    it("offers a pin in the More item and no toolbar copy by default", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(pinBtn().exists()).toBe(true);
      expect(pinBtn().findComponent({ name: "OTooltip" }).props("content")).toBe(
        "search.pinToToolbar",
      );
      expect(pinBtn().findComponent({ name: "OIcon" }).props("name")).toBe("keep-outline");
      expect(pinnedBtn().exists()).toBe(false);
    });

    it("pins without selecting the menu item, and unpins", async () => {
      searchObjInstance.meta.showHistogram = true;
      wrapper = mountSearchBar();
      await flushPromises();

      const item = wrapper
        .findAllComponents({ name: "ODropdownItem" })
        .find((c) => c.attributes("data-test") === "traces-search-bar-menu-metrics-btn")!;
      await pinBtn().trigger("click");
      await flushPromises();

      expect(item.emitted("select")).toBeUndefined();
      expect(searchObjInstance.meta.showHistogram).toBe(true);
      expect(pinnedBtn().exists()).toBe(true);
      expect(pinBtn().findComponent({ name: "OTooltip" }).props("content")).toBe(
        "search.unpinFromToolbar",
      );
      expect(pinBtn().findComponent({ name: "OIcon" }).props("name")).toBe("keep");
      expect(menuItem().exists()).toBe(true);

      await pinBtn().trigger("click");
      await flushPromises();
      expect(pinnedBtn().exists()).toBe(false);
    });

    it("flips showHistogram from the pinned button and its switch exactly once", async () => {
      searchObjInstance.meta.showHistogram = true;
      togglePin("histogram");
      wrapper = mountSearchBar();
      await flushPromises();

      await pinnedBtn().trigger("click");
      await flushPromises();
      expect(searchObjInstance.meta.showHistogram).toBe(false);

      await pinnedBtn().find('[role="switch"]').trigger("click");
      await flushPromises();
      expect(searchObjInstance.meta.showHistogram).toBe(true);
    });

    it("keeps a single show-metrics toggle data-test while pinned", async () => {
      togglePin("histogram");
      wrapper = mountSearchBar();
      await flushPromises();

      expect(pinnedBtn().exists()).toBe(true);
      expect(
        wrapper.findAll('[data-test="traces-search-bar-show-metrics-toggle-btn"]'),
      ).toHaveLength(1);
    });

    it.each(["service-graph", "services-catalog"] as const)(
      "hides the pinned copy on the %s tab",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        togglePin("histogram");
        wrapper = mountSearchBar();
        await flushPromises();

        expect(pinnedBtn().exists()).toBe(false);
      },
    );

    it("shows the pinned copy below lg without a width budget", async () => {
      useWidth(0);
      breakpointState.lgUp = false;
      togglePin("histogram");
      wrapper = mountSearchBar();
      await flushPromises();

      expect(pinnedBtn().exists()).toBe(true);
      expect(savedViewsGroup().exists()).toBe(true);
    });

    it("falls back to More at a narrow lg width", async () => {
      useWidth(300);
      togglePin("histogram");
      wrapper = mountSearchBar();
      await flushPromises();

      expect(pinnedBtn().exists()).toBe(false);
      expect(menuItem().exists()).toBe(true);
    });

    it.each([
      [359, false],
      [360, true],
    ])(
      "admits the pinned copy at width %i only when its full width fits: %s",
      async (width, shown) => {
        togglePin("savedViews");
        togglePin("histogram");
        useWidth(width);
        wrapper = mountSearchBar();
        await flushPromises();

        expect(pinnedBtn().exists()).toBe(shown);
        expect(menuItem().exists()).toBe(true);
      },
    );

    it("keeps RED Metrics before Saved Views when only one fits", async () => {
      useWidth(400);
      wrapper = mountSearchBar();
      await flushPromises();
      expect(savedViewsGroup().exists()).toBe(true);

      togglePin("histogram");
      await flushPromises();
      expect(pinnedBtn().exists()).toBe(true);
      expect(savedViewsGroup().exists()).toBe(false);
      expect(
        wrapper.find('[data-test="traces-search-bar-menu-list-saved-views-btn"]').exists(),
      ).toBe(true);
    });

    it("shrinks the toggle labels for the pinned RED Metrics width", async () => {
      togglePin("savedViews");
      togglePin("histogram");
      useWidth(660);
      wrapper = mountSearchBar();
      await flushPromises();

      expect(pinnedBtn().exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').text()).not.toContain(
        "traces.spansTab",
      );

      togglePin("histogram");
      await flushPromises();
      expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').text()).toContain(
        "traces.spansTab",
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("Drill down tab", () => {
    const tab = () => wrapper.find('[data-test="traces-search-mode-drilldown-btn"]');
    const applySearch = () => {
      searchObjInstance.searchApplied = true;
      searchObjInstance.data.errorMsg = "";
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
    };

    it.each(["spans", "traces"] as const)(
      "is the last tab of the view group in %s mode, with the Logs Drill down icon and label",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        applySearch();
        wrapper = mountSearchBar();
        await flushPromises();

        const items = wrapper.findAll(".o-toggle-group-item-stub");
        expect(items.at(-1)!.attributes("data-test")).toBe("traces-search-mode-drilldown-btn");
        expect(tab().attributes("aria-label")).toBe("search.drillDown");
        expect(tab().findComponent({ name: "OIcon" }).props("name")).toBe("query-stats");
        expect(tab().attributes("data-state")).toBe("off");
      },
    );

    it("emits drill-down when picked, and never a search mode", async () => {
      applySearch();
      wrapper = mountSearchBar();
      await flushPromises();

      await tab().trigger("click");
      expect(wrapper.emitted("drill-down")).toHaveLength(1);
      expect(wrapper.emitted("update:searchMode")).toBeUndefined();
    });

    it("is the selected tab while Drill down is shown, and another tab leaves it", async () => {
      searchObjInstance.meta.searchMode = "spans";
      applySearch();
      wrapper = mountSearchBar({ drillDownActive: true });
      await flushPromises();

      expect(tab().attributes("data-state")).toBe("on");
      expect(
        wrapper.find('[data-test="traces-search-mode-spans-btn"]').attributes("data-state"),
      ).toBe("off");
      await wrapper.find('[data-test="traces-search-mode-spans-btn"]').trigger("click");
      expect(wrapper.emitted("update:searchMode")).toEqual([["spans"]]);
    });

    it.each(["service-graph", "services-catalog"] as const)(
      "stays available in %s mode, where the page runs the Spans search first",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        applySearch();
        searchObjInstance.searchApplied = false;
        wrapper = mountSearchBar();
        await flushPromises();

        expect(tab().attributes("disabled")).toBeUndefined();
        await tab().trigger("click");
        expect(wrapper.emitted("drill-down")).toHaveLength(1);
      },
    );

    it.each([
      ["no search is applied yet", () => (searchObjInstance.searchApplied = false)],
      ["the search errored", () => (searchObjInstance.data.errorMsg = "boom")],
      ["streams are loading", () => (searchObjInstance.loadingStream = true)],
      [
        "no stream is selected",
        () => (searchObjInstance.data.stream.selectedStream = { label: "", value: "" }),
      ],
    ])("is disabled with a run-a-query reason when %s", async (_, set) => {
      applySearch();
      set();
      wrapper = mountSearchBar();
      await flushPromises();

      expect(tab().attributes("disabled")).toBeDefined();
      expect(tab().attributes("tooltip")).toBe("search.drillDownRunTitle");
      (wrapper.vm as unknown as { onSearchModeChange: (value: string) => void }).onSearchModeChange(
        "drilldown",
      );
      expect(wrapper.emitted("drill-down")).toBeUndefined();
    });

    it("is disabled in SQL mode, with the reason as its tooltip", async () => {
      applySearch();
      searchObjInstance.meta.sqlMode = true;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(tab().attributes("disabled")).toBeDefined();
      expect(tab().attributes("tooltip")).toBe("search.drillDownUnavailableInSqlMode");
      searchObjInstance.meta.sqlMode = false;
    });

    it("is not rendered when the org has no trace streams", async () => {
      applySearch();
      searchObjInstance.data.stream.streamLists = [];
      wrapper = mountSearchBar();
      await flushPromises();

      expect(tab().exists()).toBe(false);
      expect((wrapper.vm as unknown as { drillDownSlot: boolean }).drillDownSlot).toBe(false);
    });

    it("offers Cancel while Drill down analyses, and cancels only the analysis", async () => {
      applySearch();
      wrapper = mountSearchBar({ drillDownAnalyzing: true });
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-cancel-btn"]').trigger("click");
      expect(wrapper.emitted("cancel-drill-down")).toHaveLength(1);
      expect(wrapper.emitted("cancel-query")).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  describe("error-only toggle", () => {
    it("should not render the error-only toggle in SearchBar (moved to SearchResult)", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-error-only-toggle-btn"]').exists()).toBe(
        false,
      );
    });

    it("should emit error-only-toggled with true when onErrorOnlyToggle(true) is called", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).onErrorOnlyToggle(true);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("error-only-toggled")).toBeTruthy();
      expect(wrapper.emitted("error-only-toggled")![0]).toEqual([true]);
    });

    it("should emit error-only-toggled with false when onErrorOnlyToggle(false) is called", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).onErrorOnlyToggle(false);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("error-only-toggled")).toBeTruthy();
      expect(wrapper.emitted("error-only-toggled")![0]).toEqual([false]);
    });
  });

  // -------------------------------------------------------------------------
  describe("reset filters", () => {
    it("should render the reset filters button", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').exists()).toBe(true);
    });

    it("should clear editorValue and advanceFiltersQuery when clicked", async () => {
      searchObjInstance.data.editorValue = "some query";
      searchObjInstance.data.advanceFiltersQuery = "some filter";
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(searchObjInstance.data.editorValue).toBe("");
      expect(searchObjInstance.data.advanceFiltersQuery).toBe("");
    });

    it("should clear selectedValues and searchKeyword on all fieldValues entries when clicked", async () => {
      searchObjInstance.data.stream.fieldValues = {
        service_name: {
          isLoading: false,
          values: [],
          selectedValues: ["svc-a"],
          size: 10,
          isOpen: false,
          searchKeyword: "keyword",
        },
        status_code: {
          isLoading: false,
          values: [],
          selectedValues: ["200"],
          size: 10,
          isOpen: false,
          searchKeyword: "",
        },
      };
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(searchObjInstance.data.stream.fieldValues.service_name.selectedValues).toEqual([]);
      expect(searchObjInstance.data.stream.fieldValues.service_name.searchKeyword).toBe("");
      expect(searchObjInstance.data.stream.fieldValues.status_code.selectedValues).toEqual([]);
    });

    it("should clear metricsRangeFilters Map when clicked", async () => {
      searchObjInstance.meta.metricsRangeFilters.set("panel-1", {
        panelTitle: "CPU",
        start: 1000,
        end: 2000,
      });
      wrapper = mountSearchBar();
      await flushPromises();

      expect(searchObjInstance.meta.metricsRangeFilters.size).toBe(1);

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(searchObjInstance.meta.metricsRangeFilters.size).toBe(0);
    });

    it("returns Group by to None", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.groupBy = "service_name";
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(searchObjInstance.meta.groupBy).toBe("");
    });

    it("returns the scope to All spans", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.scope = "entrypoint";
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(searchObjInstance.meta.scope).toBe("all");
    });

    it("should emit filters-reset when the reset button is clicked", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");

      expect(wrapper.emitted("filters-reset")).toBeTruthy();
      expect(wrapper.emitted("filters-reset")).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  describe("run query button", () => {
    it("should render the run query button", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    });

    it("should emit searchdata when clicked and searchObj.loading is false", async () => {
      searchObjInstance.loading = false;
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();

      await wrapper.find('[data-test="logs-search-bar-refresh-btn"]').trigger("click");

      expect(wrapper.emitted("searchdata")).toEqual([["run"]]);
    });

    it("moves focus from Run to Cancel and back as the run starts and ends", async () => {
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();
      const run = () => wrapper.find('[data-test="logs-search-bar-refresh-btn"]');
      const cancel = () => wrapper.find('[data-test="traces-search-bar-cancel-btn"]');
      (run().element as HTMLElement).focus();
      expect(document.activeElement).toBe(run().element);

      await wrapper.setProps({ isLoading: true });
      await flushPromises();
      expect(cancel().exists()).toBe(true);
      expect(cancel().attributes("aria-busy")).toBe("true");
      expect(document.activeElement).toBe(cancel().element);

      await wrapper.setProps({ isLoading: false });
      await flushPromises();
      expect(document.activeElement).toBe(run().element);
    });

    it("leaves focus alone when it was outside the run control", async () => {
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();

      await wrapper.setProps({ isLoading: true });
      await flushPromises();

      expect(document.activeElement).toBe(outside);
      outside.remove();
    });

    it("should show cancel button when isLoading prop is true on enterprise", async () => {
      wrapper = mountSearchBar({ isLoading: true });
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-cancel-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(false);
    });

    it("emits searchdata during a load so Cmd+Enter restarts the run with the new text", async () => {
      searchObjInstance.loading = true;
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();

      (wrapper.vm as any).searchData();
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("searchdata")).toBeTruthy();
      searchObjInstance.loading = false;
    });

    it("should emit searchdata when searchData() is called directly", async () => {
      searchObjInstance.loading = false;
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).searchData();
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("searchdata")).toBeTruthy();
    });
  });

  describe("run query pending state", () => {
    const runBtn = () => wrapper.find('[data-test="logs-search-bar-refresh-btn"]');
    const markRun = () => {
      searchObjInstance.meta.lastRunSignature = tracesSearchRunSignature(searchObjInstance);
    };
    const setAutoRun = (on: boolean) => {
      store.state.zoConfig = { ...store.state.zoConfig, auto_query_enabled: true };
      searchObjInstance.meta.liveMode = on;
    };

    afterEach(() => {
      store.state.zoConfig = { ...store.state.zoConfig, auto_query_enabled: false };
    });

    it("disables Run query and the time range with the reason while the org has no trace stream", async () => {
      wrapper = mountSearchBar({ noStreamsInOrg: true });
      await flushPromises();
      expect(runBtn().attributes("aria-disabled")).toBe("true");
      expect(runBtn().findComponent({ name: "OTooltip" }).props("content")).toBe(
        "search.sendDataFirst",
      );
      expect(wrapper.findComponent(sharedStubs.DateTime as any).props("disable")).toBe(true);
    });

    it("keeps the unavailable Run query reachable by keyboard, with the reason as its description", async () => {
      wrapper = mountSearchBar({ noStreamsInOrg: true });
      await flushPromises();
      expect(runBtn().attributes("disabled")).toBeUndefined();
      const reason = wrapper.find(`[id="${runBtn().attributes("aria-describedby")}"]`);
      expect(reason.text()).toBe("search.sendDataFirst");
    });

    // The forced primary fill would hide OButton's disabled look and make the dead button read as live.
    it("draws the unavailable Run query in the disabled fill, not the forced primary one", async () => {
      wrapper = mountSearchBar({ noStreamsInOrg: true });
      await flushPromises();
      expect(runBtn().classes()).toContain("bg-button-primary-disabled");
      expect(runBtn().classes()).not.toContain("bg-button-primary!");
      expect(runBtn().classes()).not.toContain("hover:opacity-90");
    });

    it("disables the Run query menu caret in the disabled fill while the org has no trace stream", async () => {
      setAutoRun(false);
      wrapper = mountSearchBar({ noStreamsInOrg: true });
      await flushPromises();
      const caret = wrapper.find('[aria-label="common.moreOptions"]');
      expect(caret.attributes("disabled")).toBeDefined();
      expect(caret.classes()).toContain("disabled:bg-button-primary-disabled");
      expect(caret.classes()).not.toContain("bg-button-primary!");
      expect(caret.classes()).not.toContain("hover:opacity-90");
    });

    it("leaves Run query and the time range alone once a trace stream exists", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      expect(runBtn().attributes("disabled")).toBeUndefined();
      expect(runBtn().attributes("aria-disabled")).toBeUndefined();
      expect(runBtn().classes()).toContain("bg-button-primary!");
      expect(wrapper.findComponent(sharedStubs.DateTime as any).props("disable")).toBeFalsy();
    });

    it("describes the Auto Run item through ODropdownItem's description, not hand-styled lines", async () => {
      setAutoRun(true);
      wrapper = mountSearchBar();
      await flushPromises();
      const item = wrapper.find('[data-test="traces-search-bar-live-mode-toggle-btn"]');
      expect(item.attributes("description")).toBe("search.liveModeDescription");
      expect(item.find(".text-2xs").exists()).toBe(false);
      expect(item.find(".font-medium").exists()).toBe(false);
    });

    it("shows pending with auto-run off once a staged edit differs from the last run", async () => {
      setAutoRun(false);
      markRun();
      wrapper = mountSearchBar();
      await flushPromises();
      expect(runBtn().attributes("data-run-pending")).toBeUndefined();

      searchObjInstance.data.editorValue = "service_name = 'checkout'";
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBe("true");
      expect(runBtn().attributes("aria-label")).toBe("search.runQueryPendingLabel");
      expect(runBtn().findComponent({ name: "OTooltip" }).props("content")).toBe(
        "search.autoRunPendingDot",
      );
    });

    it.each([
      ["time range", () => (searchObjInstance.data.datetime.relativeTimePeriod = "1h")],
      ["stream", () => (searchObjInstance.data.stream.selectedStream.value = "other")],
    ])("shows pending with auto-run off after a %s change", async (_label, edit) => {
      setAutoRun(false);
      markRun();
      wrapper = mountSearchBar();
      await flushPromises();

      edit();
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBe("true");
    });

    it("stages a click-to-filter from the field panel as pending, without searching", async () => {
      setAutoRun(false);
      markRun();
      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.stream.addToFilter = "service_name='checkout'";
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toContain("service_name='checkout'");
      expect(runBtn().attributes("data-run-pending")).toBe("true");
      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("clears pending once the staged state runs", async () => {
      setAutoRun(false);
      markRun();
      searchObjInstance.data.editorValue = "service_name = 'checkout'";
      wrapper = mountSearchBar();
      await flushPromises();
      expect(runBtn().attributes("data-run-pending")).toBe("true");

      markRun();
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBeUndefined();
    });

    it("never shows pending with auto-run on", async () => {
      setAutoRun(true);
      markRun();
      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.editorValue = "service_name = 'checkout'";
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBeUndefined();
    });

    it.each([true, false])(
      "shows pending for a staged edit when the server turns auto-run off (live mode %s)",
      async (liveMode) => {
        store.state.zoConfig = { ...store.state.zoConfig, auto_query_enabled: false };
        searchObjInstance.meta.liveMode = liveMode;
        markRun();
        wrapper = mountSearchBar();
        await flushPromises();
        expect(runBtn().attributes("data-run-pending")).toBeUndefined();

        searchObjInstance.data.editorValue = "service_name = 'checkout'";
        await flushPromises();

        expect(runBtn().attributes("data-run-pending")).toBe("true");
      },
    );

    it("clears pending with auto-run off on the server once the staged state runs", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, auto_query_enabled: false };
      markRun();
      searchObjInstance.data.editorValue = "service_name = 'checkout'";
      wrapper = mountSearchBar();
      await flushPromises();
      expect(runBtn().attributes("data-run-pending")).toBe("true");

      markRun();
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBeUndefined();
    });

    it("shows no pending before the first run", async () => {
      setAutoRun(false);
      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.editorValue = "service_name = 'checkout'";
      await flushPromises();

      expect(runBtn().attributes("data-run-pending")).toBeUndefined();
    });
  });

  describe("share link of an unrun query", () => {
    const shareBtn = () => wrapper.find('[data-test="logs-search-bar-share-link-btn"]');
    const markRun = () => {
      searchObjInstance.meta.lastRunSignature = tracesSearchRunSignature(searchObjInstance);
    };
    const mountWithShare = () =>
      mount(SearchBar, {
        attachTo: "#app",
        props: { fieldValues: {}, isLoading: false },
        global: { plugins: [store, router], stubs: { ...sharedStubs, ShareButton: false } },
      });

    beforeEach(() => {
      store.state.zoConfig = { ...store.state.zoConfig, web_url: "http://localhost" };
    });

    afterEach(() => {
      store.state.zoConfig = { ...store.state.zoConfig, web_url: "" };
    });

    it("disables Share with the Logs reason once a builder chip waits for Run", async () => {
      markRun();
      wrapper = mountWithShare();
      await flushPromises();
      expect(shareBtn().attributes("aria-disabled")).toBeUndefined();

      expect((wrapper.vm as any).onFilterBuilderQuery("operation_name = 'POST /checkout'")).toBe(
        false,
      );
      await flushPromises();

      expect(shareBtn().attributes("aria-disabled")).toBe("true");
      expect(shareBtn().text()).toContain("search.autoRunPersistNeedsRun");

      markRun();
      await flushPromises();

      expect(shareBtn().attributes("aria-disabled")).toBeUndefined();
    });

    it("disables Share before the first run", async () => {
      wrapper = mountWithShare();
      await flushPromises();

      expect(shareBtn().attributes("aria-disabled")).toBe("true");
    });
  });

  describe("toolbar collapse stages", () => {
    let widthSpy: ReturnType<typeof mockToolbarWidth>;
    const { isPinned, togglePin } = useToolbarPins("traces");
    const spansBtn = () => wrapper.find('[data-test="traces-search-mode-spans-btn"]');
    const resetBtn = () => wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]');
    const menuReset = () => wrapper.find('[data-test="traces-search-bar-menu-reset-filters-btn"]');
    const drillDown = () => wrapper.find('[data-test="traces-search-mode-drilldown-btn"]');
    // The bar reports `width`; the left section gets width minus the 14px bar padding.
    const mountAt = async (width: number) => {
      widthSpy = mockToolbarWidth(width + 14);
      wrapper = mountSearchBar();
      await flushPromises();
    };

    beforeEach(() => {
      mockSavedViewsGet.mockResolvedValue({ data: { views: [] } });
      if (isPinned("histogram")) togglePin("histogram");
      if (isPinned("sqlMode")) togglePin("sqlMode");
      if (isPinned("savedViews")) togglePin("savedViews");
      searchObjInstance.searchApplied = true;
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
    });

    afterEach(() => {
      widthSpy?.mockRestore();
      if (!isPinned("savedViews")) togglePin("savedViews");
      breakpointState.lgUp = true;
    });

    it("keeps every label at full width", async () => {
      await mountAt(1200);
      expect(spansBtn().text()).toContain("traces.spansTab");
      expect(drillDown().text()).toContain("search.drillDown");
      expect(resetBtn().text()).toContain("common.reset");
      expect(menuReset().exists()).toBe(false);
    });

    it("drops the button labels first and keeps the view toggle labels", async () => {
      await mountAt(700);
      expect(spansBtn().text()).toContain("traces.spansTab");
      expect(drillDown().text()).toContain("search.drillDown");
      expect(resetBtn().text()).not.toContain("common.reset");
    });

    it("then shows the view toggle as icons", async () => {
      await mountAt(500);
      expect(spansBtn().text()).not.toContain("traces.spansTab");
      expect(resetBtn().exists()).toBe(true);
    });

    it("names every icon-only tab for screen readers and on hover", async () => {
      await mountAt(500);
      for (const [id, name] of [
        ["traces-search-mode-spans-btn", "traces.spansTab"],
        ["traces-search-mode-traces-btn", "traces.tracesTab"],
        ["traces-service-graph-toggle", "traces.serviceGraphTab"],
        ["traces-search-mode-services-catalog-btn", "traces.servicesCatalog.tabLabel"],
        ["traces-search-mode-drilldown-btn", "search.drillDown"],
      ]) {
        const tab = wrapper.find(`[data-test="${id}"]`);
        expect(tab.text()).not.toContain(name);
        expect(tab.attributes("aria-label")).toBe(name);
        expect(tab.attributes("tooltip")).toBe(name);
      }
    });

    it("finally moves Reset into More, where it still resets", async () => {
      searchObjInstance.data.editorValue = "service_name = 'a'";
      await mountAt(300);
      expect(resetBtn().exists()).toBe(false);

      await menuReset().trigger("click");

      expect(searchObjInstance.data.editorValue).toBe("");
      expect(wrapper.emitted("filters-reset")).toHaveLength(1);
    });

    it("keeps Reset on the bar below lg, where the bar wraps", async () => {
      breakpointState.lgUp = false;
      await mountAt(0);
      expect(resetBtn().exists()).toBe(true);
      expect(menuReset().exists()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe("download button", () => {
    it("should render the download button", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-export-btn"]').exists()).toBe(true);
    });

    it("should be disabled when queryResults.hits is empty", async () => {
      searchObjInstance.data.queryResults.hits = [];
      wrapper = mountSearchBar();
      await flushPromises();

      const btn = wrapper.find('[data-test="traces-search-bar-export-btn"]');
      expect(btn.exists()).toBe(true);
      expect(btn.attributes("disabled")).toBe("true");
    });

    it("should be enabled when queryResults.hits has entries", async () => {
      searchObjInstance.data.queryResults.hits = [
        {
          trace_id: "t-1",
          span_id: "s-1",
          service_name: "svc",
          timestamp: 1700000000000,
        },
      ];
      wrapper = mountSearchBar();
      await flushPromises();

      const btn = wrapper.find('[data-test="traces-search-bar-export-btn"]');
      expect(btn.exists()).toBe(true);
      expect(btn.attributes("disabled")).toBe("false");
    });

    it("should export a traces-mode hit with a services object as aligned CSV", async () => {
      downloadFileMock.mockReturnValue(true);
      searchObjInstance.data.queryResults.hits = [
        {
          trace_id: "t-1",
          services: { "svc-a": { count: 1, duration: 0 }, "svc-b": { count: 2, duration: 5 } },
          spans: [3, 1],
          zo_sql_timestamp: 1700000000000,
        },
        { trace_id: "t-2", services: { "svc-c": { count: 1, duration: 2 } }, extra: "a,b" },
      ];
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).downloadLogs();

      expect(downloadFileMock).toHaveBeenCalledTimes(1);
      const [fileName, csv, mimeType] = downloadFileMock.mock.calls[0];
      expect(fileName).toBe("traces-data.csv");
      expect(mimeType).toBe("text/csv");
      const rows = csvToRows(csv);
      expect(rows[0]).toEqual(["trace_id", "services", "spans", "zo_sql_timestamp", "extra"]);
      expect(rows).toHaveLength(3);
      rows.forEach((row) => expect(row).toHaveLength(rows[0].length));
      expect(rows[1][1]).toBe(
        JSON.stringify({ "svc-a": { count: 1, duration: 0 }, "svc-b": { count: 2, duration: 5 } }),
      );
      expect(rows[2][4]).toBe("a,b");
      expect(toastMock).not.toHaveBeenCalled();
    });

    it("exports a typed SQL result as its table shows it: no hidden columns, exact-ns end_time", async () => {
      downloadFileMock.mockReturnValue(true);
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.queryResults.sql = `SELECT trace_id, end_time FROM "default" LIMIT 1`;
      searchObjInstance.data.queryResults.hits = [
        { _timestamp: 1, trace_id: "t-1", end_time: 1, _end_time_ns: "1764000000123604922" },
      ];
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).downloadLogs();

      const [fileName, csv] = downloadFileMock.mock.calls[0];
      expect(fileName).toBe("traces-data.csv");
      expect(csvToRows(csv)).toEqual([
        ["trace_id", "end_time"],
        ["t-1", "1764000000123604922"],
      ]);
      delete searchObjInstance.data.queryResults.sql;
    });

    it("should not download or throw when there are no hits", async () => {
      searchObjInstance.data.queryResults.hits = [];
      wrapper = mountSearchBar();
      await flushPromises();

      expect(() => (wrapper.vm as any).downloadLogs()).not.toThrow();
      expect(downloadFileMock).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
    });

    it("should show an error toast when the download fails", async () => {
      downloadFileMock.mockReturnValue(false);
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).downloadLogs();

      expect(downloadFileMock).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith({
        message: "traces.exportTracesFailed",
        variant: "error",
      });
    });
  });

  // -------------------------------------------------------------------------
  describe("more actions menu", () => {
    const moreBtn = () => wrapper.find('[data-test="traces-search-bar-more-actions-btn"]');
    const alertItem = () => wrapper.find('[data-test="traces-create-alert-btn"]');
    const redItem = () => wrapper.find('[data-test="traces-add-red-to-dashboard-btn"]');

    beforeEach(() => {
      alertAction.createAlert.mockReset();
      alertAction.disabledReason.value = null;
      alertAction.queryNotRun.value = false;
    });

    it("renders the more actions trigger with Export, Create alert and Add RED charts inside", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      expect(moreBtn().exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-bar-export-btn"]').exists()).toBe(true);
      expect(alertItem().exists()).toBe(true);
      expect(redItem().exists()).toBe(true);
      expect(wrapper.find('[title="traces.exportTraces"]').exists()).toBe(false);
    });

    it("exports from the menu item", async () => {
      downloadFileMock.mockReturnValue(true);
      wrapper = mountSearchBar();
      await flushPromises();
      await wrapper.find('[data-test="traces-search-bar-export-btn"]').trigger("click");
      expect(downloadFileMock).toHaveBeenCalledTimes(1);
    });

    it("hides the menu outside the spans and traces views", async () => {
      searchObjInstance.meta.searchMode = "service-graph";
      wrapper = mountSearchBar();
      await flushPromises();
      expect(moreBtn().exists()).toBe(false);
    });

    it("creates a matches alert on select", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      await alertItem().trigger("click");
      expect(alertAction.createAlert).toHaveBeenCalledWith("matches");
    });

    it("disables Create alert with the reason when no stream is picked", async () => {
      alertAction.disabledReason.value = "Pick a stream first";
      wrapper = mountSearchBar();
      await flushPromises();
      expect(alertItem().attributes("disabled")).toBe("true");
      expect(alertItem().attributes("description")).toBe("Pick a stream first");
      await alertItem().trigger("click");
      expect(alertAction.createAlert).not.toHaveBeenCalled();
    });

    it("notes when the query has not run yet", async () => {
      alertAction.queryNotRun.value = true;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(alertItem().attributes("description")).toBe("search.queryActions.usesUnrunQuery");
    });

    it("opens Add to dashboard with Rate, Errors and Duration panels and the bucket notice", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      await redItem().trigger("click");
      await flushPromises();
      const dialog = wrapper.findComponent({ name: "AddToDashboard" });
      expect(dialog.exists()).toBe(true);
      const panels = dialog.props("panels") as any[];
      expect(panels.map((p) => p.title.split(" · ")[0])).toEqual(["Rate", "Errors", "Duration"]);
      expect(panels.every((p) => p.queries[0].fields.stream_type === "traces")).toBe(true);
      expect(dialog.props("notice")).toBe("traces.redActions.bucketNotice.seconds");
    });

    it("narrows the Spans view's RED panels to the scope", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.scope = "root";
      searchObjInstance.data.stream.hasParentColumn = true;
      searchObjInstance.data.editorValue = "service_name = 'api'";
      wrapper = mountSearchBar();
      await flushPromises();
      await redItem().trigger("click");
      await flushPromises();
      const panels = wrapper.findComponent({ name: "AddToDashboard" }).props("panels") as any[];
      for (const panel of panels) {
        expect(panel.queries[0].query).toContain(
          "(service_name = 'api') AND (reference_parent_span_id IS NULL OR reference_parent_span_id = '')",
        );
      }
      expect(panels[0].title).toBe("Rate · service_name = 'api'");
    });

    it("disables Add RED charts when no stream is picked", async () => {
      searchObjInstance.data.stream.selectedStream = { label: "", value: "" };
      wrapper = mountSearchBar();
      await flushPromises();
      expect(redItem().attributes("disabled")).toBe("true");
    });
  });

  // -------------------------------------------------------------------------
  describe("structural elements", () => {
    it("should render the date-time dropdown", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-bar-date-time-dropdown"]').exists()).toBe(true);
    });

    it("should render the syntax guide (SQL mode toggle)", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-syntax-guide-btn"]').exists()).toBe(true);
    });

    it("should render the share link button", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-bar-share-link-btn"]').exists()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  describe("query editor visibility (showQuery)", () => {
    it("should render the query editor when showQuery is true", async () => {
      searchObjInstance.meta.showQuery = true;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="code-query-editor-stub"]').exists()).toBe(true);
    });

    it("should hide the query editor when showQuery is false", async () => {
      searchObjInstance.meta.showQuery = false;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="code-query-editor-stub"]').exists()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe("filter builder free text", () => {
    afterEach(() => localStorage.removeItem("o2.traces.queryInput"));

    it("never offers a search-text row, since trace streams have no full-text fields", async () => {
      localStorage.setItem("o2.traces.queryInput", "builder");
      searchObjInstance.meta.showQuery = true;
      searchObjInstance.meta.sqlMode = false;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.findComponent(SqlFilterBuilder).props("freeText")).toBe(false);
    });

    it("passes the lookup's cap on, so an empty capped list names the window searched", async () => {
      localStorage.setItem("o2.traces.queryInput", "builder");
      searchObjInstance.meta.showQuery = true;
      searchObjInstance.meta.sqlMode = false;
      const capped = { values: [], cappedToHours: 24 };
      suggestState.resolveFieldValuesDetailed.mockResolvedValueOnce(capped);
      wrapper = mountSearchBar();
      await flushPromises();

      const loadValues = wrapper.findComponent(SqlFilterBuilder).props("loadValues");
      await expect(loadValues("service_name", "che")).resolves.toEqual(capped);
      expect(suggestState.resolveFieldValuesDetailed).toHaveBeenCalledWith("service_name", {
        prefix: "che",
      });
    });
  });

  describe("filter builder growth", () => {
    let rectSpy: ReturnType<typeof vi.spyOn> | undefined;

    afterEach(() => {
      rectSpy?.mockRestore();
      localStorage.removeItem("o2.traces.queryInput");
    });

    it("reports how far the builder grew past one line, and null once the editor is back", async () => {
      localStorage.setItem("o2.traces.queryInput", "builder");
      rectSpy = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const builder = this.getAttribute("data-test") === "traces-search-bar-filter-builder";
          return { height: builder ? 84 : 0, width: 0 } as DOMRect;
        });
      searchObjInstance.meta.showQuery = true;
      searchObjInstance.meta.sqlMode = false;
      wrapper = mountSearchBar();
      await flushPromises();

      // Three 1.875rem lines measure 84px; one line is the pane's own height.
      expect(wrapper.emitted("filterBuilderGrowth")?.at(-1)).toEqual([54]);
      await wrapper.find('[data-test="traces-search-bar-filter-builder-toggle"]').trigger("click");
      await flushPromises();
      expect(wrapper.emitted("filterBuilderGrowth")?.at(-1)).toEqual([null]);
    });
  });

  // -------------------------------------------------------------------------
  describe("plain-English filter (Ask AI) on the query editor", () => {
    const editor = () => wrapper.findComponent({ ref: "queryEditorRef" });

    afterEach(() => {
      config.isEnterprise = "true";
      delete store.state.zoConfig.ai_enabled;
      nlFilterMock.mockReset();
    });

    it("keeps the Monaco host id the e2e helpers look for", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      expect(editor().props("editorId")).toBe("traces-query-editor");
    });

    it("shows the AI toggle on an enterprise build with AI enabled", async () => {
      store.state.zoConfig.ai_enabled = true;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(editor().props("hideNlToggle")).toBe(false);
    });

    it("hides the AI toggle when AI is off", async () => {
      store.state.zoConfig.ai_enabled = false;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(editor().props("hideNlToggle")).toBe(true);
    });

    it("hides the AI toggle on a non-enterprise build", async () => {
      store.state.zoConfig.ai_enabled = true;
      config.isEnterprise = "false";
      wrapper = mountSearchBar();
      await flushPromises();
      expect(editor().props("hideNlToggle")).toBe(true);
    });

    it("writes only the WHERE part of the generated SQL into the editor", async () => {
      nlFilterMock.mockReturnValue("service_name = 'querier'");
      wrapper = mountSearchBar();
      await flushPromises();
      const sql = "SELECT * FROM default WHERE service_name = 'querier' LIMIT 100";
      expect(editor().props("transformGeneratedQuery")(sql)).toBe("service_name = 'querier'");
      expect(nlFilterMock).toHaveBeenCalledWith(sql, tracesParserRef.value);
      expect(toastMock).not.toHaveBeenCalled();
    });

    it("writes the full generated SQL into the editor in SQL mode, without running it", async () => {
      searchObjInstance.meta.sqlMode = true;
      wrapper = mountSearchBar();
      await flushPromises();
      const sql = "SELECT service_name, count(*) FROM default GROUP BY service_name";
      expect(editor().props("transformGeneratedQuery")(sql)).toBe(sql);
      expect(nlFilterMock).not.toHaveBeenCalled();
      expect(wrapper.emitted("searchdata")).toBeUndefined();
      searchObjInstance.meta.sqlMode = false;
    });

    it("writes the generated SQL itself when no filter fits, and Spans turns SQL Mode on", async () => {
      nlFilterMock.mockReturnValue(null);
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = false;
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
      wrapper = mountSearchBar();
      await flushPromises();
      const sql = "SELECT service_name, count(*) FROM default GROUP BY service_name";
      const written = editor().props("transformGeneratedQuery")(sql);
      expect(written).toBe(sql);
      expect(toastMock).not.toHaveBeenCalled();

      editor().vm.$emit("update:query", written);
      await flushPromises();
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(searchObjInstance.data.editorValue).toBe(sql);
      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("turns SQL Mode on for generated SQL whose stream the page does not list, keeping the filter", async () => {
      nlFilterMock.mockReturnValue(null);
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = false;
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
      wrapper = mountSearchBar();
      await flushPromises();
      editor().vm.$emit("update:query", "service_name = 'cart'");
      const sql =
        "SELECT extract(hour FROM _timestamp) AS h, count(*) FROM default GROUP BY extract(hour FROM _timestamp)";
      editor().vm.$emit("update:query", editor().props("transformGeneratedQuery")(sql));
      await flushPromises();
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(searchObjInstance.data.editorValue).toBe(sql);
      wrapper.vm.setSqlMode(false);
      expect(searchObjInstance.data.editorValue).toBe("service_name = 'cart'");
    });

    it("gives back a filter that came from a link and never ran when SQL Mode turns off", async () => {
      nlFilterMock.mockReturnValue(null);
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = false;
      wrapper = mountSearchBar();
      await flushPromises();
      editor().vm.$emit("update:query", "duration > 10");
      searchObjInstance.data.editorValue = "service_name = 'cart'";
      editor().props("transformGeneratedQuery")("SELECT count(*) FROM default");
      wrapper.vm.setSqlMode(false);
      expect(searchObjInstance.data.editorValue).toBe("service_name = 'cart'");
    });

    it("leaves SQL Mode off in the Traces view when the generated SQL needs it", async () => {
      nlFilterMock.mockReturnValue(null);
      searchObjInstance.meta.searchMode = "traces";
      searchObjInstance.meta.sqlMode = false;
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
      wrapper = mountSearchBar();
      await flushPromises();
      const sql = "SELECT service_name, count(*) FROM default GROUP BY service_name";
      const written = editor().props("transformGeneratedQuery")(sql);
      expect(written).toBe(sql);

      editor().vm.$emit("update:query", written);
      await flushPromises();
      expect(searchObjInstance.meta.sqlMode).toBe(false);
      expect(toastMock).not.toHaveBeenCalled();
    });

    it("keeps the builder toggle beside the AI button in both modes, and hides it in AI mode", async () => {
      store.state.zoConfig.ai_enabled = true;
      searchObjInstance.meta.showQuery = true;
      searchObjInstance.meta.sqlMode = false;
      localStorage.setItem("o2.traces.queryInput", "query");
      try {
        wrapper = mountSearchBar();
        await flushPromises();
        const toggle = () => wrapper.find('[data-test="traces-search-bar-filter-builder-toggle"]');
        expect(toggle().attributes("style")).toContain("right: 2.375rem");

        await toggle().trigger("click");
        await flushPromises();
        expect(toggle().attributes("style")).toContain("right: 2.375rem");
        expect(wrapper.find('[data-test="traces-search-bar-filter-builder-ai-btn"]').exists()).toBe(
          true,
        );

        await wrapper
          .find('[data-test="traces-search-bar-filter-builder-ai-btn"]')
          .trigger("click");
        await flushPromises();
        editor().vm.$emit("update:nlpMode", true);
        await flushPromises();
        expect(toggle().exists()).toBe(false);
      } finally {
        localStorage.removeItem("o2.traces.queryInput");
      }
    });

    it("opens AI mode when the builder's AI button is clicked before the query editor has loaded", async () => {
      store.state.zoConfig.ai_enabled = true;
      searchObjInstance.meta.showQuery = true;
      searchObjInstance.meta.sqlMode = false;
      localStorage.setItem("o2.traces.queryInput", "builder");
      try {
        wrapper = mountSearchBar();
        await flushPromises();
        (wrapper.vm as any).queryEditorRef = null;
        await flushPromises();
        await wrapper
          .find('[data-test="traces-search-bar-filter-builder-ai-btn"]')
          .trigger("click");
        expect((wrapper.vm as any).nlpMode).toBe(true);
        await flushPromises();
        expect(wrapper.find('[data-test="traces-search-bar-filter-builder-ai-btn"]').exists()).toBe(
          false,
        );
      } finally {
        localStorage.removeItem("o2.traces.queryInput");
      }
    });
  });

  // -------------------------------------------------------------------------
  describe("query editor autocomplete wiring", () => {
    const editorProps = () => wrapper.findComponent({ ref: "queryEditorRef" });

    it("runs the editor in filter mode, since the traces query is a bare WHERE fragment", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(editorProps().props("filterMode")).toBe(true);
    });

    it("never offers match_all for a typed word, since trace streams have no full-text fields", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(editorProps().props("fullTextSearch")).toBe(false);
    });

    it("looks up values over the selected range, cut to its latest day", async () => {
      const HOUR = 3_600_000_000;
      const end = 29_000_000 * 60_000_000;
      searchObjInstance.data.datetime.type = "absolute";
      searchObjInstance.data.datetime.startTime = end - 7 * 24 * HOUR;
      searchObjInstance.data.datetime.endTime = end;
      wrapper = mountSearchBar();
      await flushPromises();

      const window = { startTime: end - 24 * HOUR, endTime: end, capped: true };
      const readRange = suggestState.setValuesTimeRange.mock.calls.at(-1)![0];
      expect(readRange()).toEqual(window);
      expect(editorProps().props("valuesTimeRange")).toEqual(window);
    });

    it("looks up a relative range from the time of the lookup", async () => {
      const MINUTE = 60_000_000;
      const end = 29_000_000 * MINUTE;
      searchObjInstance.data.datetime.type = "relative";
      searchObjInstance.data.datetime.startTime = end - 15 * MINUTE;
      searchObjInstance.data.datetime.endTime = end;
      wrapper = mountSearchBar();
      await flushPromises();

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime((end + 60 * MINUTE) / 1000);
        const readRange = suggestState.setValuesTimeRange.mock.calls.at(-1)![0];
        expect(readRange()).toEqual({
          startTime: end + 45 * MINUTE,
          endTime: end + 60 * MINUTE,
          capped: false,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("hands the query to suggestions after 100 ms, as Logs does", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(editorProps().props("debounceTime")).toBe(100);
    });

    it("sets the stream context on mount, before anything is typed", async () => {
      wrapper = mountSearchBar({ fieldValues: { service_name: new Set(["api"]) } });
      await flushPromises();

      const data = suggestState.autoCompleteData.value;
      expect(data.org).toBe(store.state.selectedOrganization.identifier);
      expect(data.streamType).toBe("traces");
      expect(data.streamName).toBe("default");
      expect([...data.fieldValues.service_name]).toEqual(["api"]);
    });

    it("adds units to the time fields in SQL mode only", async () => {
      searchObjInstance.data.stream.selectedStreamFields = [
        { name: "duration", dataType: "Int64" },
        { name: "service_name", dataType: "Utf8" },
      ] as any;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(suggestState.updateFieldKeywords).toHaveBeenLastCalledWith([
        { name: "duration", dataType: "Int64" },
        { name: "service_name", dataType: "Utf8" },
      ]);
      searchObjInstance.meta.sqlMode = true;
      await flushPromises();
      expect(suggestState.updateFieldKeywords).toHaveBeenLastCalledWith([
        { name: "duration", dataType: "Int64", type: "Int64 · µs" },
        { name: "service_name", dataType: "Utf8" },
      ]);
      searchObjInstance.meta.sqlMode = false;
    });

    it("follows a stream change without waiting for the query to change", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.stream.selectedStream = { label: "other", value: "other" };
      await flushPromises();

      expect(suggestState.autoCompleteData.value.streamName).toBe("other");
    });

    it("picks up span values that arrive after mount", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.setProps({ fieldValues: { service_name: new Set(["checkout"]) } });

      expect([...suggestState.autoCompleteData.value.fieldValues.service_name]).toEqual([
        "checkout",
      ]);
    });
  });

  // -------------------------------------------------------------------------
  describe("Set by assistant labels", () => {
    const tag = (field: string) => wrapper.find(`[data-test="traces-assistant-set-${field}"]`);

    it("labels the query and the time range the assistant set", async () => {
      wrapper = mountSearchBar({ assistantSet: new Set(["query", "time"]) });
      await flushPromises();
      // This suite's i18n echoes keys.
      expect(tag("query").text()).toContain("traces.assistantSet.label");
      expect(tag("query").attributes("role")).toBe("note");
      expect(tag("time").exists()).toBe(true);
    });

    it("shows no label for a field the assistant did not set", async () => {
      wrapper = mountSearchBar({ assistantSet: new Set(["stream"]) });
      await flushPromises();
      expect(tag("query").exists()).toBe(false);
      expect(tag("time").exists()).toBe(false);
    });

    it("reports the query label cleared on the user's edit", async () => {
      wrapper = mountSearchBar({ assistantSet: new Set(["query", "time"]) });
      await flushPromises();
      wrapper
        .findComponent(sharedStubs.UnifiedQueryEditor as any)
        .vm.$emit("user-edit", false, false);
      expect(wrapper.emitted("assistant-set-cleared")).toEqual([["query"]]);
    });

    it("reports the time label cleared on the user's date change, not on a replay", async () => {
      wrapper = mountSearchBar({ assistantSet: new Set(["time"]) });
      await flushPromises();
      const picker = wrapper.findComponent(sharedStubs.DateTime as any);
      picker.vm.$emit("on:date-change", { startTime: 1, endTime: 2, userChangedValue: false });
      await flushPromises();
      expect(wrapper.emitted("assistant-set-cleared")).toBeUndefined();
      picker.vm.$emit("on:date-change", { startTime: 1, endTime: 3, userChangedValue: true });
      await flushPromises();
      expect(wrapper.emitted("assistant-set-cleared")).toEqual([["time"]]);
    });

    it.each([
      ["Reset", (vm: any) => vm.resetFilters()],
      ["an applied filter", (vm: any) => vm.applyFilters(["span_status = 'ERROR'"], true)],
    ])("reports the query label cleared on %s", async (_name, act) => {
      wrapper = mountSearchBar({ assistantSet: new Set(["query", "time"]) });
      await flushPromises();
      act(wrapper.vm);
      expect(wrapper.emitted("assistant-set-cleared")).toEqual([["query"]]);
    });

    it("reports nothing for a field the assistant did not set", async () => {
      wrapper = mountSearchBar({ assistantSet: new Set(["stream"]) });
      await flushPromises();
      wrapper
        .findComponent(sharedStubs.UnifiedQueryEditor as any)
        .vm.$emit("user-edit", false, false);
      expect(wrapper.emitted("assistant-set-cleared")).toBeUndefined();
    });
  });

  describe("updateDateTime", () => {
    it("should update datetime with absolute times when relativeTimePeriod is absent", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const startTime = Date.now() - 3_600_000;
      const endTime = Date.now();

      await (wrapper.vm as any).updateDateTime({
        startTime,
        endTime,
        relativeTimePeriod: undefined,
        userChangedValue: false,
      });

      expect(searchObjInstance.data.datetime.startTime).toBe(startTime);
      expect(searchObjInstance.data.datetime.endTime).toBe(endTime);
      expect(searchObjInstance.data.datetime.type).toBe("absolute");
    });

    it("should update datetime with relative period when relativeTimePeriod is provided", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      await (wrapper.vm as any).updateDateTime({
        startTime: 0,
        endTime: 0,
        relativeTimePeriod: "1h",
        userChangedValue: false,
      });

      expect(searchObjInstance.data.datetime.relativeTimePeriod).toBe("1h");
      expect(searchObjInstance.data.datetime.type).toBe("relative");
    });

    it("should not update datetime when route name is not 'traces'", async () => {
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: { name: "logs", query: {} },
      } as any);

      wrapper = mountSearchBar();
      await flushPromises();

      const originalStart = searchObjInstance.data.datetime.startTime;

      await (wrapper.vm as any).updateDateTime({
        startTime: 9_999_999,
        endTime: 9_999_999,
        relativeTimePeriod: undefined,
        userChangedValue: false,
      });

      expect(searchObjInstance.data.datetime.startTime).toBe(originalStart);
    });

    it("should emit searchdata on a user-driven relative date change in live mode", async () => {
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;

      wrapper = mountSearchBar();
      await flushPromises();

      // Control `prev` so isDatetimeChanged() is true for the "1h" change.
      searchObjInstance.data.datetime.relativeTimePeriod = "15m";

      await (wrapper.vm as any).updateDateTime({
        startTime: 0,
        endTime: 0,
        relativeTimePeriod: "1h",
        valueType: "relative",
        userChangedValue: true,
      });

      expect(wrapper.emitted("searchdata")).toEqual([[]]);
    });

    it("should NOT emit searchdata for a programmatic date change (userChangedValue false) in live mode", async () => {
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;

      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.datetime.relativeTimePeriod = "15m";

      await (wrapper.vm as any).updateDateTime({
        startTime: 0,
        endTime: 0,
        relativeTimePeriod: "1h",
        valueType: "relative",
        userChangedValue: false,
      });

      expect(wrapper.emitted("searchdata")).toBeFalsy();
    });

    it("tracks a user relative change as traces_time_range_changed without the raw value", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      vi.mocked(analytics.track).mockClear();

      await (wrapper.vm as any).updateDateTime({
        startTime: 0,
        endTime: 0,
        relativeTimePeriod: "1h",
        valueType: "relative",
        userChangedValue: true,
      });

      expect(analytics.track).toHaveBeenCalledWith("traces_time_range_changed", {
        stream_name: "default",
        value_type: "relative",
        relative_period: "1h",
      });
      expect(analytics.track).not.toHaveBeenCalledWith("Button Click", expect.anything());
    });

    it("keeps a queued absolute change when only the Cancel state turns on, as a groups re-sort does", async () => {
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();
      vi.useFakeTimers();
      try {
        await (wrapper.vm as any).updateDateTime({
          startTime: 1000,
          endTime: 2000,
          valueType: "absolute",
          userChangedValue: true,
        });
        await wrapper.setProps({ isLoading: true });
        await vi.advanceTimersByTimeAsync(3000);
        expect(wrapper.emitted("searchdata")).toEqual([[]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("discards queued absolute changes on Run without a loading transition", async () => {
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;
      wrapper = mountSearchBar({ isLoading: true });
      await flushPromises();
      vi.useFakeTimers();
      try {
        const bar = wrapper.vm as any;
        await bar.updateDateTime({
          startTime: 10,
          endTime: 20,
          valueType: "absolute",
          userChangedValue: true,
        });
        bar.cancelPendingDateRun();
        await vi.advanceTimersByTimeAsync(3000);
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("tracks a debounced user absolute change in live mode as traces_time_range_changed", async () => {
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;
      wrapper = mountSearchBar();
      await flushPromises();
      vi.mocked(analytics.track).mockClear();
      vi.useFakeTimers();
      try {
        await (wrapper.vm as any).updateDateTime({
          startTime: 1_000,
          endTime: 2_000,
          relativeTimePeriod: null,
          valueType: "absolute",
          userChangedValue: true,
        });
        await vi.advanceTimersByTimeAsync(2600);
      } finally {
        vi.useRealTimers();
      }

      expect(analytics.track).toHaveBeenCalledWith("traces_time_range_changed", {
        stream_name: "default",
        value_type: "absolute",
        relative_period: null,
      });
      expect(analytics.track).not.toHaveBeenCalledWith("Button Click", expect.anything());
    });
  });

  describe("updateDateTime over the Max Query Range", () => {
    const HOUR_US = 3_600_000_000;
    const endTime = 1_700_000_000_000_000;
    const pickAbsolute = async (startTime: number) => {
      const value = {
        startTime,
        endTime,
        relativeTimePeriod: null,
        valueType: "absolute",
        userChangedValue: true,
        selectedDate: { from: "2023/11/14", to: "2023/11/14" },
        selectedTime: { startTime: "00:00", endTime: "22:13" },
      };
      await (wrapper.vm as any).updateDateTime(value);
      return value;
    };

    it("keeps the end, moves the start and says so with the Logs toast", async () => {
      searchObjInstance.data.datetime.queryRangeRestrictionInHour = 1;
      wrapper = mountSearchBar();
      await flushPromises();

      const value = await pickAbsolute(endTime - 6 * HOUR_US);

      expect(searchObjInstance.data.datetime.startTime).toBe(endTime - HOUR_US);
      expect(value.selectedDate.from).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
      expect(searchObjInstance.data.datetime.endTime).toBe(endTime);
      expect(toastMock).toHaveBeenCalledWith({
        variant: "warning",
        message: "logs.searchBar.rangeExceedsLimit",
      });
    });

    it("leaves a pick that fits alone, with no toast", async () => {
      searchObjInstance.data.datetime.queryRangeRestrictionInHour = 1;
      wrapper = mountSearchBar();
      await flushPromises();

      await pickAbsolute(endTime - HOUR_US / 2);

      expect(searchObjInstance.data.datetime.startTime).toBe(endTime - HOUR_US / 2);
      expect(toastMock).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  describe("updateTimezone", () => {
    it("should emit onChangeTimezone when updateTimezone is called", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).updateTimezone();
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("onChangeTimezone")).toBeTruthy();
      expect(wrapper.emitted("onChangeTimezone")).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  describe("setEditorValue", () => {
    it("should call setValue on queryEditorRef with the given string", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      (wrapper.vm as any).setEditorValue("SELECT * FROM traces");

      expect(mockSetValue).toHaveBeenCalledWith("SELECT * FROM traces");
    });

    it("should not throw when queryEditorRef is null", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).queryEditorRef = null;

      expect(() => (wrapper.vm as any).setEditorValue("query")).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe("addToFilter watcher (query building)", () => {
    it("should append filter with 'and' when the pipe section already has content", async () => {
      searchObjInstance.data.editorValue = "SELECT * FROM traces | WHERE a='1'";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "b='2'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.stream.addToFilter).toBe("");
      expect(mockSetValue).toHaveBeenCalled();
    });

    it("should set filter directly when the pipe section is empty", async () => {
      searchObjInstance.data.editorValue = "SELECT * FROM traces | ";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "field='val'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.stream.addToFilter).toBe("");
      expect(searchObjInstance.data.editorValue).toContain("field='val'");
    });

    it("should keep the text null a quoted value in the filter", async () => {
      searchObjInstance.data.editorValue = "";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "field='null'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("field='null'");
    });

    it("should use the filter as the full query when there is no existing query and no pipe", async () => {
      searchObjInstance.data.editorValue = "";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "service_name='svc-a'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("service_name='svc-a'");
    });

    it("should not duplicate the filter when the same condition already exists in the query", async () => {
      searchObjInstance.data.editorValue = "span_status='ERROR'";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "span_status='ERROR'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("span_status='ERROR'");
    });

    it("should replace an existing condition for the same field rather than appending", async () => {
      searchObjInstance.data.editorValue = "span_status='ERROR'";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "span_status='OK'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("span_status='OK'");
    });

    it("should append with 'and' when the filter field does not exist in the current query", async () => {
      searchObjInstance.data.editorValue = "service_name='svc-a'";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      searchObjInstance.data.stream.addToFilter = "span_status='ERROR'";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe(
        "service_name='svc-a' and span_status='ERROR'",
      );
    });

    it("should append filter when the filter expression has no parseable field name", async () => {
      // A bare keyword without an operator (=, !=, >=, etc.) causes
      // getFieldFromExpression to return null. With the new logic the caller
      // treats a null field as "no replacement possible" and falls through to
      // the append path, producing: <existing> and <filter>.
      searchObjInstance.data.editorValue = "service_name='svc-a'";
      wrapper = mountSearchBar();
      await flushPromises();

      const mockSetValue = vi.fn();
      (wrapper.vm as any).queryEditorRef = { setValue: mockSetValue };

      // "some bare keyword" has no operator — getFieldFromExpression returns null
      searchObjInstance.data.stream.addToFilter = "some bare keyword";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("service_name='svc-a' and some bare keyword");
    });

    it("appends a term written in append mode, then goes back to replace", async () => {
      searchObjInstance.data.editorValue = "service_name != 'batch'";
      wrapper = mountSearchBar();
      await flushPromises();

      searchObjInstance.data.stream.addToFilterMode = "append";
      searchObjInstance.data.stream.addToFilter = "service_name != 'mail'";
      await flushPromises();
      expect(searchObjInstance.data.editorValue).toBe(
        "service_name != 'batch' and service_name != 'mail'",
      );
      expect(searchObjInstance.data.stream.addToFilterMode).toBe("replace");

      searchObjInstance.data.stream.addToFilter = "(service_name='a' or service_name='b')";
      await flushPromises();
      expect(searchObjInstance.data.editorValue).toBe("(service_name='a' or service_name='b')");
    });
  });

  // -------------------------------------------------------------------------
  describe("tooltips on icon-only buttons", () => {
    it("names the Drill down tab in a tooltip once the tabs show as icons", async () => {
      searchObjInstance.searchApplied = true;
      searchObjInstance.data.stream.streamLists = [{ label: "default", value: "default" }] as any;
      breakpointState.lgUp = false;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(
        wrapper.find('[data-test="traces-search-mode-drilldown-btn"]').attributes("tooltip"),
      ).toBe("search.drillDown");
      breakpointState.lgUp = true;
    });
  });

  // -------------------------------------------------------------------------
  // [auto-generated] Props
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  describe("props", () => {
    it("should accept updated fieldValues without errors", async () => {
      wrapper = mountSearchBar({ fieldValues: {} });
      await flushPromises();

      await wrapper.setProps({
        fieldValues: {
          service_name: {
            values: [{ key: "svc-a", count: "10" }],
            selectedValues: [],
          },
        },
      });

      expect(wrapper.props("fieldValues")).toHaveProperty("service_name");
    });

    it("should switch to cancel button when isLoading changes to true on enterprise", async () => {
      wrapper = mountSearchBar({ isLoading: false });
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);

      await wrapper.setProps({ isLoading: true });
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-cancel-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  describe("applyFilters function", () => {
    beforeEach(async () => {
      // Setup auto-search enabled + live mode
      store.state.zoConfig = { auto_query_enabled: true };
      searchObjInstance.meta.liveMode = true;

      wrapper = mountSearchBar();
      await flushPromises();
    });

    it("should emit searchdata when skipSearch=false and auto-search enabled", async () => {
      const testTerms = ["service_name = 'test-service'"];

      wrapper.vm.applyFilters(testTerms, false);

      expect(wrapper.emitted("searchdata")).toHaveLength(1);
      expect(searchObjInstance.data.editorValue).toContain("service_name = 'test-service'");
    });

    it("should not emit searchdata when skipSearch=true", async () => {
      const testTerms = ["duration > 100ms"];

      wrapper.vm.applyFilters(testTerms, true);

      expect(wrapper.emitted("searchdata")).toBeUndefined();
      expect(searchObjInstance.data.editorValue).toContain("duration > 100ms");
    });

    it("should preserve existing behavior when skipSearch parameter omitted", async () => {
      const testTerms = ["span_status = 'ERROR'"];

      wrapper.vm.applyFilters(testTerms);

      expect(wrapper.emitted("searchdata")).toHaveLength(1);
      expect(searchObjInstance.data.editorValue).toContain("span_status = 'ERROR'");
    });

    it("should not emit searchdata when auto-search disabled", async () => {
      store.state.zoConfig.auto_query_enabled = false;
      const testTerms = ["service_name = 'test'"];

      wrapper.vm.applyFilters(testTerms, false);

      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("should not emit searchdata when live mode is OFF", async () => {
      searchObjInstance.meta.liveMode = false;
      const testTerms = ["http_method = 'POST'"];

      wrapper.vm.applyFilters(testTerms, false);

      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });
  });

  describe("saved views", () => {
    const tracesView = {
      view_id: "t1",
      view_name: "checkout errors",
      view_type: "traces",
      org_id: "default",
    };
    const tracesView2 = {
      view_id: "t2",
      view_name: "Alpha latency",
      view_type: "traces",
      org_id: "default",
    };
    const logsView = { view_id: "l1", view_name: "logs view" };

    const { isPinned, togglePin } = useToolbarPins("traces");
    let widthSpy: ReturnType<typeof mockToolbarWidth>;

    const expectedData = () => ({
      version: 1,
      stream: { label: "default", value: "default" },
      editorValue: "span_status = 'ERROR'",
      datetime: { type: "relative", relativeTimePeriod: "1h", startTime: 10, endTime: 20 },
      searchMode: "spans",
      sortBy: "duration",
      sortOrder: "asc",
      selectedFields: ["service_name", "duration"],
    });
    const expectedV2Data = () => ({
      ...expectedData(),
      version: 2,
      sqlMode: false,
      scope: "all",
      groupBy: "",
    });

    beforeEach(() => {
      mockSavedViewsGet.mockResolvedValue({ data: { views: [tracesView, logsView] } });
      mockSavedViewsPost.mockResolvedValue({ status: 200, data: { view_id: "n1" } });
      mockSavedViewsPut.mockResolvedValue({ status: 200, data: {} });
      mockSavedViewsDelete.mockResolvedValue({ status: 200, data: {} });
      mockConfirm.mockResolvedValue(true);

      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.editorValue = "span_status = 'ERROR'";
      searchObjInstance.data.datetime = {
        startTime: 10,
        endTime: 20,
        relativeTimePeriod: "1h",
        type: "relative",
        queryRangeRestrictionInHour: 0,
        queryRangeRestrictionMsg: "",
      };
      searchObjInstance.meta.resultGrid.sortBy = "duration";
      searchObjInstance.meta.resultGrid.sortOrder = "asc";
      searchObjInstance.data.stream.selectedFields = ["service_name", "duration"];

      breakpointState.lgUp = true;
      if (isPinned("sqlMode")) togglePin("sqlMode");
      if (!isPinned("savedViews")) togglePin("savedViews");
      widthSpy = mockToolbarWidth(1600);
      localStorage.removeItem("savedViews");
    });

    afterEach(() => {
      widthSpy.mockRestore();
      breakpointState.lgUp = true;
      if (!isPinned("savedViews")) togglePin("savedViews");
    });

    it("lists only traces views", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-saved-views-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-saved-view-apply-t1"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-saved-view-apply-l1"]').exists()).toBe(false);
    });

    it("marks the saved-views button as a menu with a drop-down caret, as logs does", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const icons = wrapper
        .find('[data-test="traces-search-bar-saved-views-btn"]')
        .findAllComponents({ name: "OIcon" })
        .map((c) => c.props("name"));
      expect(icons).toEqual(["saved-search", "arrow-drop-down"]);
    });

    it("opens the save dialog from the save button beside the menu, as logs does", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const saveBtn = wrapper.find('[data-test="traces-search-bar-saved-views-create-btn"]');
      expect(saveBtn.exists()).toBe(true);
      await saveBtn.trigger("click");
      expect((wrapper.vm as any).saveViewDialogOpen).toBe(true);
    });

    it("separates the menu and the save button with a divider", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const group = wrapper.find('[data-test="traces-search-bar-saved-views"]');
      const separator = group.findComponent({ name: "OSeparator" });
      expect(separator.exists()).toBe(true);
      expect(separator.props("vertical")).toBe(true);
    });

    it("is as tall as Reset and More: a hairline border around full-height children", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      const group = wrapper.find('[data-test="traces-search-bar-saved-views"]');
      expect(group.classes()).toContain("border");
      expect(group.classes()).toContain("p-0");
      expect(group.classes()).toContain("h-8.5");
      expect(group.find('[data-test="traces-search-bar-saved-views-btn"]').classes()).toContain(
        "h-full!",
      );
      expect(
        group.find('[data-test="traces-search-bar-saved-views-create-btn"]').classes(),
      ).toContain("h-full!");
      for (const neighbour of [
        "traces-search-bar-reset-filters-btn",
        "traces-search-bar-more-menu-btn",
      ]) {
        expect(wrapper.find(`[data-test="${neighbour}"]`).classes()).toContain("h-8.5");
      }
    });

    it.each(["service-graph", "services-catalog"])("is hidden on the %s tab", async (mode) => {
      searchObjInstance.meta.searchMode = mode as any;
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-search-bar-saved-views-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-search-bar-saved-views-create-btn"]').exists()).toBe(
        false,
      );
    });

    it("save serialises exactly the view fields", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "checkout errors";
      await (wrapper.vm as any).saveAsNewView();

      expect(mockSavedViewsPost).toHaveBeenCalledTimes(1);
      expect(mockSavedViewsPost.mock.calls[0][1]).toEqual({
        view_name: "checkout errors",
        view_type: "traces",
        data: expectedData(),
      });
    });

    it("saves a plain view as version 1 without the sqlMode, scope and groupBy keys", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "plain view";
      await (wrapper.vm as any).saveAsNewView();

      const data = mockSavedViewsPost.mock.calls[0][1].data;
      expect(data.version).toBe(1);
      expect(data).not.toHaveProperty("sqlMode");
      expect(data).not.toHaveProperty("scope");
      expect(data).not.toHaveProperty("groupBy");
    });

    it("saves a view with an unknown scope as version 1", async () => {
      searchObjInstance.meta.scope = "bogus" as any;
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "odd scope";
      await (wrapper.vm as any).saveAsNewView();

      expect(mockSavedViewsPost.mock.calls[0][1].data).toEqual(expectedData());
    });

    it("saves a Traces view as version 1 when Spans left a scope and Group by behind", async () => {
      searchObjInstance.meta.searchMode = "traces";
      searchObjInstance.meta.scope = "root";
      searchObjInstance.meta.groupBy = "service_name";
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "traces view";
      await (wrapper.vm as any).saveAsNewView();

      expect(mockSavedViewsPost.mock.calls[0][1].data).toEqual({
        ...expectedData(),
        searchMode: "traces",
      });
    });

    it("saves the Spans view's Group by with the view as version 2", async () => {
      searchObjInstance.meta.groupBy = "service_name";
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "grouped view";
      await (wrapper.vm as any).saveAsNewView();

      expect(mockSavedViewsPost.mock.calls[0][1].data).toEqual({
        ...expectedV2Data(),
        groupBy: "service_name",
      });
    });

    it.each(["root", "entrypoint"] as const)(
      "saves the Spans view's %s scope with the view as version 2",
      async (scope) => {
        searchObjInstance.meta.scope = scope;
        wrapper = mountSearchBar();
        await flushPromises();

        (wrapper.vm as any).newViewName = "scoped view";
        await (wrapper.vm as any).saveAsNewView();

        expect(mockSavedViewsPost.mock.calls[0][1].data).toEqual({
          ...expectedV2Data(),
          scope,
        });
      },
    );

    it("saves SQL mode with the view as version 2", async () => {
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = `SELECT * FROM "default"`;
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "sql view";
      await (wrapper.vm as any).saveAsNewView();

      expect(mockSavedViewsPost.mock.calls[0][1].data).toEqual({
        ...expectedV2Data(),
        sqlMode: true,
        editorValue: `SELECT * FROM "default"`,
      });
      searchObjInstance.meta.sqlMode = false;
    });

    it("marks a just-created view as applied when the response has its id", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).newViewName = "fresh";
      await (wrapper.vm as any).saveAsNewView();

      expect((wrapper.vm as any).appliedSavedViewId).toBe("n1");
    });

    it("apply emits apply-saved-view with the stored data", async () => {
      mockGetViewDetail.mockResolvedValue({ data: { ...tracesView, data: expectedData() } });
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-saved-view-apply-t1"]').trigger("click");
      await flushPromises();

      expect(mockGetViewDetail).toHaveBeenCalledWith(expect.any(String), "t1");
      expect(wrapper.emitted("apply-saved-view")?.[0]).toEqual([expectedData()]);
    });

    it("emits only the latest view when an earlier detail resolves last", async () => {
      let resolveA!: (value: unknown) => void;
      mockGetViewDetail
        .mockReturnValueOnce(new Promise((resolve) => (resolveA = resolve)))
        .mockResolvedValueOnce({ data: { data: { ...expectedData(), editorValue: "view-b" } } });
      wrapper = mountSearchBar();
      await flushPromises();

      const applyA = (wrapper.vm as any).applySavedView({ view_id: "a" });
      const applyB = (wrapper.vm as any).applySavedView({ view_id: "b" });
      await applyB;
      resolveA({ data: { data: { ...expectedData(), editorValue: "view-a" } } });
      await applyA;
      await flushPromises();

      const emitted = wrapper.emitted("apply-saved-view") ?? [];
      expect(emitted).toHaveLength(1);
      expect((emitted[0][0] as any).editorValue).toBe("view-b");
    });

    it("update overwrites the view with the current state", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      await wrapper.find('[data-test="traces-saved-view-update-t1"]').trigger("click");
      await flushPromises();

      expect(mockSavedViewsPut).toHaveBeenCalledWith(expect.any(String), "t1", {
        view_name: "checkout errors",
        data: expectedData(),
      });
      expect(wrapper.emitted("apply-saved-view")).toBeUndefined();
    });

    it("pinned dropdown offers a delete action beside update", async () => {
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-saved-view-update-t1"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-saved-view-delete-t1"]').exists()).toBe(true);
    });

    it("pinned dropdown lists favourites first, then by name, with a star on favourites", async () => {
      mockSavedViewsGet.mockResolvedValue({ data: { views: [tracesView, tracesView2, logsView] } });
      localStorage.setItem("savedViews", JSON.stringify({ t1: tracesView }));
      wrapper = mountSearchBar();
      await flushPromises();

      const items = wrapper
        .findAll('[data-test^="traces-saved-view-apply-"]')
        .map((item) => item.attributes("data-test"));
      expect(items).toEqual(["traces-saved-view-apply-t1", "traces-saved-view-apply-t2"]);
      const label = (id: string) =>
        wrapper.find(`[data-test="traces-saved-view-favorite-${id}"]`).attributes("aria-label");
      expect(label("t1")).toBe("search.unfavoriteViewNamed");
      expect(label("t2")).toBe("search.favoriteViewNamed");
    });

    it("pinned dropdown shows a loading row while the list loads", async () => {
      mockSavedViewsGet.mockReturnValue(new Promise(() => {}));
      wrapper = mountSearchBar();
      await flushPromises();

      expect(wrapper.find('[data-test="traces-saved-view-loading"]').exists()).toBe(true);
    });

    describe("in the More menu", () => {
      const moreGroup = () => wrapper.findComponent(SavedViewsSubmenu);
      const toolbarGroup = () => wrapper.find('[data-test="traces-search-bar-saved-views"]');
      const dialog = () => wrapper.findComponent(SavedViewsSubmenu);

      it("shows the saved-views submenu with Create and the pin button", async () => {
        wrapper = mountSearchBar();
        await flushPromises();

        expect(moreGroup().exists()).toBe(true);
        expect(
          moreGroup().find('[data-test="traces-search-bar-menu-saved-views-delete-t1"]').exists(),
        ).toBe(true);
        expect(
          moreGroup().find('[data-test="traces-search-bar-menu-manage-saved-views-btn"]').exists(),
        ).toBe(false);
        expect(
          moreGroup().find('[data-test="traces-search-bar-menu-create-saved-view-btn"]').exists(),
        ).toBe(true);
        expect(
          moreGroup().find('[data-test="traces-search-bar-menu-pin-saved-views-btn"]').exists(),
        ).toBe(true);
        expect(
          moreGroup().find('[data-test="traces-search-bar-menu-saved-views-apply-t1"]').exists(),
        ).toBe(true);
      });

      it("deletes from the submenu through the confirmation flow while unpinned", async () => {
        togglePin("savedViews");
        wrapper = mountSearchBar();
        await flushPromises();
        expect(toolbarGroup().exists()).toBe(false);

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();

        expect(mockConfirm).toHaveBeenCalledTimes(1);
        expect(mockSavedViewsDelete).toHaveBeenCalledWith(expect.any(String), "t1");
      });

      it("applies and updates views from the submenu", async () => {
        mockGetViewDetail.mockResolvedValue({ data: { ...tracesView, data: expectedData() } });
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("apply", tracesView);
        await flushPromises();
        expect(wrapper.emitted("apply-saved-view")?.[0]).toEqual([expectedData()]);

        dialog().vm.$emit("update", tracesView);
        await flushPromises();
        expect(mockSavedViewsPut).toHaveBeenCalledWith(expect.any(String), "t1", {
          view_name: "checkout errors",
          data: expectedData(),
        });
      });

      it("marks a view applied after a successful quick update, not after a failed one", async () => {
        mockSavedViewsPut.mockRejectedValueOnce(new Error("boom"));
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("update", tracesView);
        await flushPromises();
        expect((wrapper.vm as any).appliedSavedViewId).toBeNull();

        dialog().vm.$emit("update", tracesView);
        await flushPromises();
        expect((wrapper.vm as any).appliedSavedViewId).toBe("t1");
      });

      it("refetches the list when the More submenu or the pinned dropdown opens", async () => {
        wrapper = mountSearchBar();
        await flushPromises();
        mockSavedViewsGet.mockClear();

        dialog().vm.$emit("open");
        await flushPromises();
        expect(mockSavedViewsGet).toHaveBeenCalledTimes(1);

        (wrapper.vm as any).onSavedViewsDropdownOpenChange(true);
        await flushPromises();
        expect(mockSavedViewsGet).toHaveBeenCalledTimes(2);
        expect((wrapper.vm as any).savedViewsDropdownOpen).toBe(true);

        (wrapper.vm as any).onSavedViewsDropdownOpenChange(false);
        await flushPromises();
        expect(mockSavedViewsGet).toHaveBeenCalledTimes(2);
      });

      it("prunes favourites deleted elsewhere once the list loads, freeing the cap", async () => {
        const favourites: Record<string, unknown> = {
          l1: { ...logsView, org_id: "default" },
        };
        for (let i = 0; i < 9; i++) {
          favourites[`gone${i}`] = { ...tracesView, view_id: `gone${i}` };
        }
        favourites.t1 = tracesView;
        localStorage.setItem("savedViews", JSON.stringify(favourites));
        wrapper = mountSearchBar();
        await flushPromises();

        expect(dialog().props("favoriteIds")).toEqual(["t1"]);
        expect(Object.keys(JSON.parse(localStorage.getItem("savedViews") || "{}"))).toEqual([
          "l1",
          "t1",
        ]);

        dialog().vm.$emit("toggle-favorite", tracesView2, false);
        await flushPromises();
        expect(dialog().props("favoriteIds")).toEqual(["t1", "t2"]);
      });

      it("keeps every favourite when the list fails to load", async () => {
        mockSavedViewsGet.mockRejectedValue(new Error("boom"));
        const gone = { ...tracesView, view_id: "gone" };
        localStorage.setItem("savedViews", JSON.stringify({ t1: tracesView, gone }));
        wrapper = mountSearchBar();
        await flushPromises();

        expect(dialog().props("views")).toEqual([]);
        expect(dialog().props("favoriteIds")).toEqual(["t1", "gone"]);
        expect(JSON.parse(localStorage.getItem("savedViews") || "{}")).toEqual({
          t1: tracesView,
          gone,
        });
      });

      it("reports a successful delete even when localStorage rejects the write", async () => {
        localStorage.setItem("savedViews", JSON.stringify({ t1: tracesView }));
        wrapper = mountSearchBar();
        await flushPromises();
        const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
          throw new DOMException("quota", "QuotaExceededError");
        });

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();
        setItem.mockRestore();

        expect(mockSavedViewsDelete).toHaveBeenCalledWith(expect.any(String), "t1");
        expect(dialog().props("favoriteIds")).toEqual([]);
        expect(toastMock).toHaveBeenCalledWith({
          message: "search.viewDeletedSuccessfully",
          variant: "success",
        });
      });

      it("passes the traces data-test prefix, views and favourites to the submenu", async () => {
        localStorage.setItem(
          "savedViews",
          JSON.stringify({ t1: tracesView, l1: { ...logsView, org_id: "default" } }),
        );
        wrapper = mountSearchBar();
        await flushPromises();

        expect(dialog().props("dataTestPrefix")).toBe("traces-search-bar-menu-saved-views");
        expect(dialog().props("favoriteIds")).toEqual(["t1"]);
      });

      it("delete from the submenu confirms, and drops the favourite", async () => {
        localStorage.setItem("savedViews", JSON.stringify({ t1: tracesView }));
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();

        expect(mockConfirm).toHaveBeenCalledWith({
          title: "search.deleteSavedView",
          messageKeypath: "search.deleteSavedViewConfirm",
          messageName: tracesView.view_name,
          confirmVariant: "destructive",
        });
        expect(mockSavedViewsDelete).toHaveBeenCalledWith(expect.any(String), "t1");
        expect(dialog().props("favoriteIds")).toEqual([]);
        expect(JSON.parse(localStorage.getItem("savedViews") || "{}")).toEqual({});
      });

      it("closes the More menu and the pinned dropdown before deleting", async () => {
        let release!: (value: boolean) => void;
        mockConfirm.mockReturnValueOnce(new Promise<boolean>((resolve) => (release = resolve)));
        wrapper = mountSearchBar();
        await flushPromises();
        (wrapper.vm as any).moreMenuOpen = true;
        (wrapper.vm as any).savedViewsDropdownOpen = true;

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();

        expect((wrapper.vm as any).moreMenuOpen).toBe(false);
        expect((wrapper.vm as any).savedViewsDropdownOpen).toBe(false);
        expect(mockSavedViewsDelete).not.toHaveBeenCalled();
        release(false);
      });

      it("marks the applied view only after its detail loads", async () => {
        mockGetViewDetail.mockRejectedValueOnce(new Error("boom"));
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("apply", tracesView);
        await flushPromises();
        expect((wrapper.vm as any).appliedSavedViewId).toBeNull();

        mockGetViewDetail.mockResolvedValueOnce({ data: { ...tracesView, data: expectedData() } });
        dialog().vm.$emit("apply", tracesView);
        await flushPromises();
        expect((wrapper.vm as any).appliedSavedViewId).toBe("t1");
      });

      it("deleting the applied view clears the applied check", async () => {
        mockGetViewDetail.mockResolvedValueOnce({ data: { ...tracesView, data: expectedData() } });
        wrapper = mountSearchBar();
        await flushPromises();
        dialog().vm.$emit("apply", tracesView);
        await flushPromises();
        expect((wrapper.vm as any).appliedSavedViewId).toBe("t1");

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();

        expect((wrapper.vm as any).appliedSavedViewId).toBeNull();
      });

      describe("applied check follows the live search", () => {
        const applyView = async () => {
          mockGetViewDetail.mockResolvedValueOnce({
            data: { ...tracesView, data: expectedData() },
          });
          wrapper = mountSearchBar();
          await flushPromises();
          dialog().vm.$emit("apply", tracesView);
          await flushPromises();
          expect((wrapper.vm as any).appliedSavedViewId).toBe("t1");
        };

        it("clears when the query text is edited", async () => {
          await applyView();
          searchObjInstance.data.editorValue = "span_status = 'OK'";
          await flushPromises();
          expect((wrapper.vm as any).appliedSavedViewId).toBeNull();
        });

        it("clears when the stream changes", async () => {
          await applyView();
          searchObjInstance.data.stream.selectedStream = { label: "other", value: "other" };
          await flushPromises();
          expect((wrapper.vm as any).appliedSavedViewId).toBeNull();
          searchObjInstance.data.stream.selectedStream = { label: "default", value: "default" };
        });

        it("clears on Reset", async () => {
          await applyView();
          (wrapper.vm as any).resetFilters();
          await flushPromises();
          expect((wrapper.vm as any).appliedSavedViewId).toBeNull();
        });
      });

      it("overwrite asks for confirmation naming the view and keeps focus on Cancel", async () => {
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("update", tracesView);
        await flushPromises();

        expect(mockConfirm).toHaveBeenCalledWith(
          expect.objectContaining({
            messageKeypath: "search.overwriteSavedViewConfirm",
            messageName: "checkout errors",
            focusCancel: true,
          }),
        );
        expect(mockSavedViewsPut).toHaveBeenCalledTimes(1);
      });

      it("a cancelled overwrite leaves the view untouched", async () => {
        mockConfirm.mockResolvedValue(false);
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("update", tracesView);
        await flushPromises();

        expect(mockSavedViewsPut).not.toHaveBeenCalled();
        expect((wrapper.vm as any).appliedSavedViewId).toBeNull();
      });

      it("delete from the submenu does nothing when not confirmed", async () => {
        mockConfirm.mockResolvedValue(false);
        localStorage.setItem("savedViews", JSON.stringify({ t1: tracesView }));
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("delete", tracesView);
        await flushPromises();

        expect(mockSavedViewsDelete).not.toHaveBeenCalled();
        expect(dialog().props("favoriteIds")).toEqual(["t1"]);
      });

      it("toggles a favourite from the submenu", async () => {
        wrapper = mountSearchBar();
        await flushPromises();

        dialog().vm.$emit("toggle-favorite", tracesView, false);
        await flushPromises();
        expect(dialog().props("favoriteIds")).toEqual(["t1"]);

        dialog().vm.$emit("toggle-favorite", tracesView, true);
        await flushPromises();
        expect(dialog().props("favoriteIds")).toEqual([]);
      });

      it("pin click toggles the toolbar group without closing the menu", async () => {
        wrapper = mountSearchBar();
        await flushPromises();
        expect(toolbarGroup().exists()).toBe(true);

        const bubbled = vi.fn();
        moreGroup().element.addEventListener("click", bubbled);
        await moreGroup()
          .find('[data-test="traces-search-bar-menu-pin-saved-views-btn"]')
          .trigger("click");

        expect(isPinned("savedViews")).toBe(false);
        expect(toolbarGroup().exists()).toBe(false);
        expect(bubbled).not.toHaveBeenCalled();

        await moreGroup()
          .find('[data-test="traces-search-bar-menu-pin-saved-views-btn"]')
          .trigger("click");
        expect(toolbarGroup().exists()).toBe(true);
      });

      it("opens the save dialog from Create saved view", async () => {
        wrapper = mountSearchBar();
        await flushPromises();

        await wrapper
          .find('[data-test="traces-search-bar-menu-create-saved-view-btn"]')
          .trigger("click");
        expect((wrapper.vm as any).saveViewDialogOpen).toBe(true);
      });

      it.each(["service-graph", "services-catalog"])(
        "hides the group but keeps More on the %s tab",
        async (mode) => {
          searchObjInstance.meta.searchMode = mode as any;
          wrapper = mountSearchBar();
          await flushPromises();

          expect(wrapper.find('[data-test="traces-search-bar-more-menu-btn"]').exists()).toBe(true);
          expect(moreGroup().exists()).toBe(false);
        },
      );

      it("keeps the toolbar group off when unpinned", async () => {
        togglePin("savedViews");
        wrapper = mountSearchBar();
        await flushPromises();

        expect(toolbarGroup().exists()).toBe(false);
        expect(moreGroup().exists()).toBe(true);
      });

      it("shows the pinned group below lg without a width budget", async () => {
        widthSpy.mockRestore();
        widthSpy = mockToolbarWidth(0);
        breakpointState.lgUp = false;
        wrapper = mountSearchBar();
        await flushPromises();

        expect(toolbarGroup().exists()).toBe(true);
      });

      it("shrinks the toggle labels before the pinned group falls back", async () => {
        widthSpy.mockRestore();
        widthSpy = mockToolbarWidth(660);
        wrapper = mountSearchBar();
        await flushPromises();

        expect(toolbarGroup().exists()).toBe(true);
        expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').text()).not.toContain(
          "traces.spansTab",
        );

        togglePin("savedViews");
        await flushPromises();
        expect(wrapper.find('[data-test="traces-search-mode-spans-btn"]').text()).toContain(
          "traces.spansTab",
        );
      });

      it("falls back to More at desktop width when the toolbar has no room", async () => {
        widthSpy.mockRestore();
        widthSpy = mockToolbarWidth(360);
        wrapper = mountSearchBar();
        await flushPromises();

        expect(toolbarGroup().exists()).toBe(false);
        expect(moreGroup().exists()).toBe(true);
      });
    });
  });
  describe("updateQueryValue with unparsable SQL", () => {
    it("keeps SQL mode on when the parser throws mid-typing", async () => {
      searchObjInstance.meta.sqlMode = true;
      tracesParserRef.value.astify = vi.fn(() => {
        throw new Error('Expected end of input but "(" found.');
      });
      wrapper = mountSearchBar();
      await flushPromises();

      expect(() => (wrapper.vm as any).updateQueryValue("SELECT * FROM (")).not.toThrow();
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(wrapper.emitted("sql-stream-change")).toBeUndefined();
    });
  });

  describe("updateQueryValue with a leading bracket", () => {
    it("keeps SQL Mode on while a statement is typed inside brackets", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = "(";
      wrapper = mountSearchBar();
      await flushPromises();

      for (const text of ["(", "( SEL", '( SELECT * FROM "default" )']) {
        (wrapper.vm as any).updateQueryValue(text);
        expect(searchObjInstance.meta.sqlMode).toBe(true);
      }

      (wrapper.vm as any).updateQueryValue("(service_name = 'api')");
      expect(searchObjInstance.meta.sqlMode).toBe(false);
    });
  });

  describe("recent-searches dropdown and the editor placeholder", () => {
    it("hides the typing placeholder while the dropdown is open, so only one list changes", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.editorValue = "";
      searchObjInstance.meta.queryEditorPlaceholderFlag = true;
      const vm = wrapper.vm as unknown as { recentFocusOpen: boolean };
      vm.recentFocusOpen = false;
      await flushPromises();
      expect(wrapper.find(".query-editor-placeholder-overlay").exists()).toBe(true);

      vm.recentFocusOpen = true;
      await flushPromises();
      expect(wrapper.find(".query-editor-placeholder-overlay").exists()).toBe(false);

      vm.recentFocusOpen = false;
      await flushPromises();
      expect(wrapper.find(".query-editor-placeholder-overlay").exists()).toBe(true);
    });

    it("types no placeholder while the stream loads, so a restored query paints first", async () => {
      searchObjInstance.loadingStream = true;
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.editorValue = "";
      searchObjInstance.meta.queryEditorPlaceholderFlag = true;
      await flushPromises();
      expect(wrapper.find(".query-editor-placeholder-overlay").exists()).toBe(false);

      searchObjInstance.loadingStream = false;
      await flushPromises();
      expect(wrapper.find(".query-editor-placeholder-overlay").exists()).toBe(true);
    });

    it("never starts typing Select a stream first while the stream list may still pick one", async () => {
      vi.useFakeTimers();
      try {
        searchObjInstance.loadingStream = true;
        searchObjInstance.data.stream.selectedStream = { label: "", value: "" };
        wrapper = mountSearchBar();
        await vi.advanceTimersByTimeAsync(5000);
        const typed = () => wrapper.find(".query-editor-placeholder-typewriter").text?.() ?? "";
        expect((wrapper.vm as any).traceEditorPlaceholder).not.toMatch(/^Sel/);

        searchObjInstance.data.stream.selectedStream = { label: "default", value: "default" };
        searchObjInstance.loadingStream = false;
        for (let i = 0; i < 20; i++) {
          await vi.advanceTimersByTimeAsync(100);
          expect(typed()).not.toMatch(/^Sel/);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("recent searches with the filter builder on", () => {
    const entry = {
      id: "a",
      source: "traces",
      query: "service_name = 'api'",
      status: "ok",
      starred: false,
      context: {},
      updated_at: Date.now() * 1000,
      created_at: Date.now() * 1000,
      run_count: 1,
    };
    const DT = "traces-search-bar-filter-builder-bar";
    const row = (key: string) =>
      document.body.querySelector<HTMLElement>(`[data-test="${DT}-suggest-item-${key}"]`);

    it("lists them above the fields and hands the picked row to the page", async () => {
      const list = vi
        .spyOn(queryHistory, "list")
        .mockResolvedValue({ data: [entry] } as Awaited<ReturnType<typeof queryHistory.list>>);
      const count = vi
        .spyOn(queryHistory, "count")
        .mockResolvedValue({ data: { count: 0 } } as Awaited<
          ReturnType<typeof queryHistory.count>
        >);
      store.state.zoConfig.query_history_enabled = true;
      queryClient.clear();
      localStorage.setItem("o2.traces.queryInput", "builder");
      searchObjInstance.data.editorValue = "";
      wrapper = mountSearchBar();
      await flushPromises();

      document.body.querySelector<HTMLInputElement>(`[data-test="${DT}-input"]`)!.click();
      await vi.waitFor(() => expect(row("extra-recent-a")).not.toBeNull());
      row("extra-recent-a")!.click();
      await flushPromises();

      expect(wrapper.emitted("recent-restore")![0].slice(0, 1)).toEqual([
        expect.objectContaining({ id: "a" }),
      ]);
      expect(wrapper.emitted("recent-restore")![0][2]).toBe(true);
      localStorage.removeItem("o2.traces.queryInput");
      delete store.state.zoConfig.query_history_enabled;
      list.mockRestore();
      count.mockRestore();
    });
  });

  describe("Recent searches opened by a Command K pick", () => {
    const arrive = (query: Record<string, string>) => {
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: { name: "traces", query: { org_identifier: "default", ...query } },
      } as any);
      return vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
    };
    const listed = () =>
      vi
        .spyOn(queryHistory, "list")
        .mockResolvedValue({ data: [] } as Awaited<ReturnType<typeof queryHistory.list>>);

    it("opens the drawer once and drops the intent from the URL", async () => {
      store.state.zoConfig.query_history_enabled = true;
      queryClient.clear();
      const list = listed();
      const replace = arrive({ action: "recent_searches", palette_intent: "n1" });
      wrapper = mountSearchBar();
      await flushPromises();
      expect(list).toHaveBeenCalledWith("default", expect.objectContaining({ source: "traces" }));
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith({ query: { org_identifier: "default" } });
      delete store.state.zoConfig.query_history_enabled;
      list.mockRestore();
    });

    it("leaves the drawer closed when the action came without a pick", async () => {
      store.state.zoConfig.query_history_enabled = true;
      queryClient.clear();
      const list = listed();
      const replace = arrive({ action: "recent_searches" });
      wrapper = mountSearchBar();
      await flushPromises();
      expect(list).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      delete store.state.zoConfig.query_history_enabled;
      list.mockRestore();
    });
  });

  describe("the Run button once the editor differs from the searched query", () => {
    const runButton = () => wrapper.find('[data-test="logs-search-bar-refresh-btn"]');

    it("shows the pending state for a typed edit or a loaded recent search, and clears it when they match again", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.appliedEditorValue = "service_name='a'";
      searchObjInstance.data.editorValue = "service_name='a'";
      await flushPromises();
      expect(runButton().attributes("data-run-pending")).toBeUndefined();

      searchObjInstance.data.editorValue = "service_name='b'";
      await flushPromises();
      expect(runButton().attributes("data-run-pending")).toBe("true");
      expect(runButton().attributes("aria-label")).toBe("search.runQueryPendingLabel");

      searchObjInstance.data.editorValue = "service_name='a' ";
      await flushPromises();
      expect(runButton().attributes("data-run-pending")).toBeUndefined();
    });

    it("shows no pending state before the first search", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.appliedEditorValue = null;
      searchObjInstance.data.editorValue = "service_name='b'";
      await flushPromises();
      expect(runButton().attributes("data-run-pending")).toBeUndefined();
    });
  });

  describe("recent-searches dropdown on an edit that empties the editor", () => {
    it("does not open when the text is cleared, and closes an open list on the next character", async () => {
      store.state.zoConfig.query_history_enabled = true;
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.editorValue = "service_name='api'";
      const vm = wrapper.vm as unknown as { recentFocusOpen: boolean };
      const editor = wrapper.findComponent('[data-test="code-query-editor-stub"]');
      editor.vm.$emit("focus");
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(false);

      editor.vm.$emit("user-edit", true, false);
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(false);

      searchObjInstance.data.editorValue = "";
      editor.vm.$emit("focus");
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(true);
      editor.vm.$emit("user-edit", false, true);
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(false);
      editor.vm.$emit("user-edit", true, false);
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(false);
      delete store.state.zoConfig.query_history_enabled;
    });

    it("stays closed when Escape in the list hands focus back to the editor, until the next real focus", async () => {
      store.state.zoConfig.query_history_enabled = true;
      wrapper = mountSearchBar();
      await flushPromises();
      searchObjInstance.data.editorValue = "";
      const vm = wrapper.vm as unknown as { recentFocusOpen: boolean };
      const editor = wrapper.findComponent('[data-test="code-query-editor-stub"]');
      editor.vm.$emit("focus");
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(true);

      const dropdown = wrapper.findComponent({ name: "RecentSearchesFocusDropdown" });
      dropdown.vm.$emit("update:open", false);
      dropdown.vm.$emit("dismiss");
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(false);

      editor.vm.$emit("focus");
      await flushPromises();
      expect(vm.recentFocusOpen).toBe(true);
      delete store.state.zoConfig.query_history_enabled;
    });
  });

  // -------------------------------------------------------------------------
  describe("Scope and Group by", () => {
    it("are not under the query editor; the results bar holds them", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = false;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(wrapper.find('[data-test="traces-search-bar-scope-row"]').exists()).toBe(false);
      expect(wrapper.findComponent({ name: "TracesScopeSelect" }).exists()).toBe(false);
      expect(wrapper.findComponent({ name: "TracesGroupBySelect" }).exists()).toBe(false);
    });
  });

  describe("SQL mode", () => {
    const { isPinned, togglePin } = useToolbarPins("traces");
    const pinnedBtn = () => wrapper.find('[data-test="traces-search-bar-sql-mode-pinned-btn"]');
    const menuItem = () => wrapper.find('[data-test="traces-search-bar-menu-sql-mode-toggle-btn"]');
    const setPinned = (pinned: boolean) => {
      if (isPinned("sqlMode") !== pinned) togglePin("sqlMode");
    };
    let shownParser: any;

    beforeEach(async () => {
      mockSavedViewsGet.mockResolvedValue({ data: { views: [] } });
      if (isPinned("histogram")) togglePin("histogram");
      if (isPinned("savedViews")) togglePin("savedViews");
      setPinned(true);
      const mod = await import("@openobserve/node-sql-parser/build/datafusionsql");
      shownParser = tracesParserRef.value;
      tracesParserRef.value = new mod.default.Parser();
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.stream.streamLists = [
        { label: "default", value: "default" },
        { label: "other", value: "other" },
      ] as any;
    });

    afterEach(() => {
      tracesParserRef.value = shownParser;
      setPinned(true);
      if (!isPinned("savedViews")) togglePin("savedViews");
    });

    it("flags a keyword between the stream and WHERE on blur", async () => {
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = `SELECT * FROM "default" AND WHERE a = 1`;
      editorDiagnostics.last = null;
      wrapper = mountSearchBar();
      await flushPromises();
      await (wrapper.vm as any).onQueryEditorBlur();
      await flushPromises();
      expect(editorDiagnostics.last).toEqual([
        expect.objectContaining({ startLine: 1, column: 25, endColumn: 28 }),
      ]);
      searchObjInstance.meta.sqlMode = false;
    });

    it("flags nothing on a JOIN over a long range on blur", async () => {
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = `SELECT * FROM "default" c JOIN "default" p ON c.a = p.a`;
      searchObjInstance.data.datetime.startTime = 0;
      searchObjInstance.data.datetime.endTime = 24 * 3_600_000_000;
      editorDiagnostics.last = null;
      wrapper = mountSearchBar();
      await flushPromises();
      await (wrapper.vm as any).onQueryEditorBlur();
      await flushPromises();
      expect(editorDiagnostics.last).toEqual([]);
      searchObjInstance.meta.sqlMode = false;
    });

    it("shows the pinned switch on the bar by default", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      expect(pinnedBtn().exists()).toBe(true);
      expect(menuItem().exists()).toBe(true);
    });

    it("pre-fills SQL from the filter on switching on, without running it", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.editorValue = "service_name = 'api'";
      wrapper = mountSearchBar();
      await flushPromises();

      await pinnedBtn().trigger("click");
      await flushPromises();

      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(searchObjInstance.data.editorValue).toBe(
        `SELECT * FROM "default" WHERE service_name = 'api' ORDER BY start_time DESC`,
      );
      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("moves the Traces view to Spans with the switch, which never shows on there", async () => {
      searchObjInstance.meta.searchMode = "traces";
      searchObjInstance.data.editorValue = "duration > '5ms'";
      wrapper = mountSearchBar();
      await flushPromises();
      const switchBtn = () => pinnedBtn().find('[role="switch"]');

      await switchBtn().trigger("click");
      await flushPromises();

      expect(wrapper.emitted("open-spans-sql")).toHaveLength(1);
      expect(searchObjInstance.meta.sqlMode).toBe(false);
      expect(searchObjInstance.data.editorValue).toBe("duration > '5ms'");
      expect(switchBtn().attributes("aria-checked")).toBe("false");
      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("resolves duration units in the pre-filled WHERE and leaves an empty editor empty", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.editorValue = "duration > '5ms'";
      wrapper = mountSearchBar();
      await flushPromises();
      await (wrapper.vm as any).setSqlMode(true);
      expect(searchObjInstance.data.editorValue).toBe(
        `SELECT * FROM "default" WHERE duration > 5000 ORDER BY start_time DESC`,
      );

      searchObjInstance.meta.sqlMode = false;
      searchObjInstance.data.editorValue = "";
      sqlTextsOf(searchObjInstance).clearSqlText();
      await (wrapper.vm as any).setSqlMode(true);
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(searchObjInstance.data.editorValue).toBe("");
    });

    it("pre-fills only the first time, and brings the stored SQL text back after that", async () => {
      searchObjInstance.data.editorValue = "service_name = 'api'";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      const edited = `SELECT service_name, count(*) FROM "default" GROUP BY service_name`;
      searchObjInstance.data.editorValue = edited;
      vm.updateQueryValue(edited);

      await vm.setSqlMode(false);
      expect(searchObjInstance.data.editorValue).toBe("service_name = 'api'");
      searchObjInstance.data.editorValue = "duration > 1";
      await vm.setSqlMode(true);

      expect(searchObjInstance.data.editorValue).toBe(edited);
      expect(sqlTextsOf(searchObjInstance).sqlTexts.filter).toBe("duration > 1");
    });

    it("sets Group by back to None when SQL mode turns on", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.groupBy = "service_name";
      searchObjInstance.data.editorValue = "service_name = 'api'";
      wrapper = mountSearchBar();
      await flushPromises();
      await (wrapper.vm as any).setSqlMode(true);
      expect(searchObjInstance.meta.groupBy).toBe("");
    });

    it("drops the shown Groups table when SQL mode turns on, so turning it off shows no stale table", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.groupBy = "service_name";
      searchObjInstance.data.groupsRequest = { key: "service_name" } as any;
      wrapper = mountSearchBar();
      await flushPromises();
      await (wrapper.vm as any).setSqlMode(true);
      await (wrapper.vm as any).setSqlMode(false);
      expect(searchObjInstance.data.groupsRequest).toBeNull();
    });

    it("Reset Filters clears the stored SQL text too, so no kept line stays", async () => {
      searchObjInstance.meta.searchMode = "traces";
      wrapper = mountSearchBar();
      await flushPromises();
      const texts = sqlTextsOf(searchObjInstance);
      texts.sqlTexts.sql = `SELECT * FROM "default" WHERE a = 1`;
      (wrapper.vm as any).resetFilters();
      expect(texts.sqlTexts.sql).toBe("");
      expect(searchObjInstance.data.editorValue).toBe("");
    });

    it("Reset Filters drops the shown Groups table with Group by", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.groupBy = "service_name";
      searchObjInstance.data.groupsRequest = { key: "service_name" } as any;
      wrapper = mountSearchBar();
      await flushPromises();
      (wrapper.vm as any).resetFilters();
      expect(searchObjInstance.meta.groupBy).toBe("");
      expect(searchObjInstance.data.groupsRequest).toBeNull();
    });

    it("Reset Filters drops the Groups run's count with Group by, and runs nothing with auto-run off", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.groupBy = "service_name";
      searchObjInstance.data.groupsRequest = { key: "service_name" } as any;
      searchObjInstance.data.queryResults = { hits: [], total: 17200 } as any;
      searchObjInstance.searchApplied = true;
      wrapper = mountSearchBar();
      await flushPromises();
      (wrapper.vm as any).resetFilters();
      expect(searchObjInstance.data.queryResults.total).toBeUndefined();
      // Index shows the not-run prompt only for an unapplied search with no rows.
      expect(searchObjInstance.searchApplied).toBe(false);
      expect(searchObjInstance.data.queryResults.hits?.length ?? 0).toBe(0);
      expect(wrapper.emitted("searchdata")).toBeUndefined();
    });

    it("Reset Filters in SQL Mode drops the SQL run's count, so no 0 count shows before a run", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.groupsRequest = null;
      searchObjInstance.data.editorValue = `SELECT * FROM "default"`;
      searchObjInstance.data.queryResults = {
        hits: [{ span_id: "s1" }],
        total: 1,
        sql: "x",
      } as any;
      searchObjInstance.searchApplied = true;
      wrapper = mountSearchBar();
      await flushPromises();
      (wrapper.vm as any).resetFilters();
      expect(searchObjInstance.searchApplied).toBe(false);
      expect(searchObjInstance.data.queryResults.total).toBeUndefined();
      searchObjInstance.meta.sqlMode = false;
    });

    it("Reset Filters keeps a shown span search applied when no Group by ran", async () => {
      searchObjInstance.meta.searchMode = "spans";
      searchObjInstance.data.groupsRequest = null;
      searchObjInstance.data.queryResults = { hits: [{ span_id: "s1" }], total: 1 } as any;
      searchObjInstance.searchApplied = true;
      wrapper = mountSearchBar();
      await flushPromises();
      (wrapper.vm as any).resetFilters();
      expect(searchObjInstance.searchApplied).toBe(true);
    });

    describe("with a scope", () => {
      const ROOT = "(reference_parent_span_id IS NULL OR reference_parent_span_id = '')";
      const ENTRY = `(CAST(span_kind AS VARCHAR) IN ('2','5') OR ${ROOT})`;

      beforeEach(() => {
        searchObjInstance.data.stream.hasParentColumn = true;
      });

      it("writes the scope into the pre-filled WHERE, and the select steps back to All spans", async () => {
        searchObjInstance.meta.scope = "root";
        searchObjInstance.data.editorValue = "service_name = 'api' or duration > '5ms'";
        wrapper = mountSearchBar();
        await flushPromises();
        await (wrapper.vm as any).setSqlMode(true);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE (service_name = 'api' or duration > 5000) AND ${ROOT} ORDER BY start_time DESC`,
        );
        expect(searchObjInstance.meta.scope).toBe("all");
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("pre-fills the scope alone over an empty editor", async () => {
        searchObjInstance.meta.scope = "entrypoint";
        searchObjInstance.data.editorValue = "";
        wrapper = mountSearchBar();
        await flushPromises();
        await (wrapper.vm as any).setSqlMode(true);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE ${ENTRY} ORDER BY start_time DESC`,
        );
      });

      it("keeps typed SQL as it is, and the scope with it", async () => {
        searchObjInstance.meta.scope = "root";
        const typed = `SELECT * FROM "default" WHERE a = 1`;
        searchObjInstance.data.editorValue = typed;
        wrapper = mountSearchBar();
        await flushPromises();
        await (wrapper.vm as any).setSqlMode(true);
        expect(searchObjInstance.data.editorValue).toBe(typed);
        expect(searchObjInstance.meta.scope).toBe("root");
      });
    });

    it("shows no Examples menu in SQL mode", async () => {
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = `SELECT trace_id FROM "default"`;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(wrapper.find('[data-test="traces-sql-examples-btn"]').exists()).toBe(false);
    });

    it("keeps an already typed statement on switching on", async () => {
      const typed = `SELECT count(*) AS n FROM "default"`;
      searchObjInstance.data.editorValue = typed;
      wrapper = mountSearchBar();
      await flushPromises();
      await wrapper.find('[data-test="traces-search-bar-sql-mode-toggle"]').trigger("click");
      await flushPromises();
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      expect(searchObjInstance.data.editorValue).toBe(typed);
    });

    it("turns SQL off with no dialog: the shared filter shows and runs, and the SQL text is kept", async () => {
      const grouped = `SELECT service_name, count(*) AS n FROM "default" WHERE a = 1 GROUP BY service_name`;
      searchObjInstance.data.editorValue = "b = 2";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      searchObjInstance.data.editorValue = grouped;
      vm.updateQueryValue(grouped);

      await pinnedBtn().find('[role="switch"]').trigger("click");
      await flushPromises();

      expect(mockConfirm).not.toHaveBeenCalled();
      expect(searchObjInstance.meta.sqlMode).toBe(false);
      expect(searchObjInstance.data.editorValue).toBe("b = 2");
      expect(sqlTextsOf(searchObjInstance).sqlTexts.sql).toBe(grouped);
      expect(wrapper.emitted("searchdata")).toHaveLength(1);
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "traces.sqlMode.sqlKept" }),
      );
    });

    it("drops an untouched pre-fill on the way off, with no SQL-kept toast", async () => {
      searchObjInstance.data.editorValue = "b = 2";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      expect(searchObjInstance.meta.sqlMode).toBe(true);

      await vm.setSqlMode(false);
      await flushPromises();

      expect(searchObjInstance.data.editorValue).toBe("b = 2");
      expect(sqlTextsOf(searchObjInstance).sqlTexts.sql).toBe("");
      expect(wrapper.emitted("searchdata")).toHaveLength(1);
      expect(toastMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: "traces.sqlMode.sqlKept" }),
      );
    });

    it("never turns a plain SELECT * into a filter on the way off", async () => {
      searchObjInstance.data.editorValue = "";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      const plain = `SELECT * FROM "default" WHERE a = 1 ORDER BY start_time DESC`;
      searchObjInstance.data.editorValue = plain;
      vm.updateQueryValue(plain);

      await vm.setSqlMode(false);

      expect(searchObjInstance.data.editorValue).toBe("");
      expect(sqlTextsOf(searchObjInstance).sqlTexts.sql).toBe(plain);
    });

    it("keeps More a plain label while SQL mode is on and unpinned", async () => {
      setPinned(false);
      wrapper = mountSearchBar();
      searchObjInstance.meta.sqlMode = true;
      await flushPromises();
      expect(pinnedBtn().exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-search-bar-more-menu-btn"]').text()).toBe(
        "search.menuMore",
      );
    });

    it("turns SQL on while typing a statement on a real stream, and off when SELECT goes", async () => {
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      vm.updateQueryValue("service_name = 'api'");
      vm.updateQueryValue("SEL");

      vm.updateQueryValue(`SELECT * FROM "missing"`);
      expect(searchObjInstance.meta.sqlMode).toBe(false);

      vm.updateQueryValue(`SELECT * FROM "default" WHERE a = 1`);
      expect(searchObjInstance.meta.sqlMode).toBe(true);
      // The typed text is the SQL text; the filter keeps its value from before the typing.
      expect(sqlTextsOf(searchObjInstance).sqlTexts.filter).toBe("service_name = 'api'");

      searchObjInstance.data.editorValue = "a = 1";
      vm.updateQueryValue("a = 1");
      expect(searchObjInstance.meta.sqlMode).toBe(false);
      expect(searchObjInstance.data.editorValue).toBe("a = 1");
    });

    it("keeps SQL on while the first letters of a keyword are typed into an empty editor", async () => {
      searchObjInstance.data.editorValue = "";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      for (const typed of ["S", "Se", "w", "Expl"]) {
        searchObjInstance.data.editorValue = typed;
        vm.updateQueryValue(typed);
        expect(searchObjInstance.meta.sqlMode).toBe(true);
      }
    });

    it.each(["w = 1", "exp(duration) > 1", "explain = 'x'"])(
      "turns SQL off when %s replaces the statement",
      async (text) => {
        searchObjInstance.data.editorValue = "";
        wrapper = mountSearchBar();
        await flushPromises();
        const vm = wrapper.vm as any;
        await vm.setSqlMode(true);
        searchObjInstance.data.editorValue = text;
        vm.updateQueryValue(text);
        expect(searchObjInstance.meta.sqlMode).toBe(false);
      },
    );

    it("keeps the filter while the SELECT keyword is retyped over a pre-fill", async () => {
      searchObjInstance.data.editorValue = "service_name='a'";
      wrapper = mountSearchBar();
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.setSqlMode(true);
      const rest = String(searchObjInstance.data.editorValue).replace(/^SELECT/, "");
      for (const word of ["s", "se", "sel", "sele", "selec", "select"]) {
        searchObjInstance.data.editorValue = word + rest;
        vm.updateQueryValue(word + rest);
        expect(searchObjInstance.meta.sqlMode).toBe(true);
      }
      await vm.setSqlMode(false);
      expect(searchObjInstance.data.editorValue).toBe("service_name='a'");
    });

    it("never turns SQL on while typing in the Traces view, which runs only a filter", async () => {
      searchObjInstance.meta.searchMode = "traces";
      wrapper = mountSearchBar();
      await flushPromises();
      const typed = `SELECT * FROM "default" WHERE a = 1`;
      searchObjInstance.data.editorValue = typed;
      (wrapper.vm as any).updateQueryValue(typed);
      expect(searchObjInstance.meta.sqlMode).toBe(false);
      expect(searchObjInstance.data.editorValue).toBe(typed);
    });

    it.each(["spans"] as const)(
      "keeps SQL mode on for a statement that starts with a comment in the %s view",
      async (mode) => {
        searchObjInstance.meta.searchMode = mode;
        wrapper = mountSearchBar();
        await flushPromises();
        const vm = wrapper.vm as any;

        const lineComment = `-- slow ones\nSELECT trace_id FROM "default"`;
        vm.updateQueryValue(lineComment);
        expect(searchObjInstance.meta.sqlMode).toBe(true);

        const blockComment = `/* slow */ SELECT trace_id FROM "default"`;
        searchObjInstance.data.editorValue = blockComment;
        vm.updateQueryValue(blockComment);
        expect(searchObjInstance.meta.sqlMode).toBe(true);

        await vm.setSqlMode(false);
        searchObjInstance.data.editorValue = lineComment;
        await vm.setSqlMode(true);
        expect(searchObjInstance.data.editorValue).toBe(lineComment);
      },
    );

    it("asks to switch the stream when FROM names another real stream", async () => {
      searchObjInstance.meta.sqlMode = true;
      wrapper = mountSearchBar();
      await flushPromises();

      (wrapper.vm as any).updateQueryValue(`SELECT * FROM "other"`);
      (wrapper.vm as any).updateQueryValue(`SELECT * FROM "nope"`);

      expect(wrapper.emitted("sql-stream-change")).toEqual([["other"]]);
    });

    it("disables Create alert and Add RED charts with a reason", async () => {
      alertAction.disabledReason.value = null;
      searchObjInstance.meta.sqlMode = true;
      wrapper = mountSearchBar();
      await flushPromises();
      for (const id of ["traces-create-alert-btn", "traces-add-red-to-dashboard-btn"]) {
        const item = wrapper.find(`[data-test="${id}"]`);
        expect(item.attributes("disabled")).toBe("true");
        expect(item.attributes("description")).toBe("traces.sqlMode.actionUnavailable");
      }
    });

    describe("click-to-filter into typed SQL", () => {
      const mountTyped = async (typed: string) => {
        searchObjInstance.meta.sqlMode = true;
        searchObjInstance.meta.searchMode = "spans";
        searchObjInstance.data.editorValue = typed;
        wrapper = mountSearchBar();
        await flushPromises();
        const setValue = vi.fn();
        (wrapper.vm as any).queryEditorRef = { setValue };
        toastMock.mockClear();
        return setValue;
      };
      const lastToast = () => toastMock.mock.calls.at(-1)?.[0];

      it("inserts the condition into the top-level WHERE and runs, with no toast", async () => {
        const typed = `SELECT service_name, count(*) AS n FROM "default" WHERE a = 1 GROUP BY service_name`;
        const setValue = await mountTyped(typed);

        searchObjInstance.data.stream.addToFilter = "service_name = 'api'";
        await flushPromises();

        const inserted = `SELECT service_name, count(*) AS n FROM "default" WHERE a = 1 AND service_name = 'api' GROUP BY service_name`;
        expect(searchObjInstance.data.stream.addToFilter).toBe("");
        expect(searchObjInstance.data.editorValue).toBe(inserted);
        expect(setValue).toHaveBeenLastCalledWith(inserted);
        expect(wrapper.emitted("searchdata")).toHaveLength(1);
        expect(toastMock).not.toHaveBeenCalled();
      });

      it("inserts the exclude form and creates a WHERE when there is none", async () => {
        await mountTyped(`SELECT * FROM "default" ORDER BY start_time DESC`);
        searchObjInstance.data.stream.addToFilter = "span_status != 'ERROR'";
        await flushPromises();
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE span_status != 'ERROR' ORDER BY start_time DESC`,
        );
      });

      it("reads a field stored in _all through json_get", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        searchObjInstance.data.stream.fieldsInAll = { http_status_code: "Int64" };
        searchObjInstance.data.stream.addToFilter = "http_status_code = '500'";
        await flushPromises();
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE json_get_int(_all, 'http_status_code') = '500'`,
        );
      });

      it("leaves SQL with no single WHERE as it is and says why", async () => {
        const typed = `SELECT a FROM "x" UNION SELECT a FROM "y"`;
        await mountTyped(typed);
        searchObjInstance.data.stream.addToFilter = "service_name = 'api'";
        await flushPromises();
        expect(searchObjInstance.data.editorValue).toBe(typed);
        expect(wrapper.emitted("searchdata")).toBeUndefined();
        expect(lastToast()).toMatchObject({ message: "traces.sqlMode.putConditionInWhere" });
      });

      const tick = async (field: string, values: string[], exclude = false) => {
        searchObjInstance.data.stream.sqlFieldFilter = { field, values, exclude };
        await flushPromises();
      };
      const toastMessages = () => toastMock.mock.calls.map((call: any[]) => call[0]?.message);

      it("counts a refused tick, so the field list unticks it, for each SQL shape it cannot edit", async () => {
        const shapes = [
          `SELECT * FROM "default" a JOIN "default" b ON a.trace_id = b.trace_id`,
          `WITH s AS (SELECT * FROM "default") SELECT * FROM s`,
          `SELECT * FROM "default" a, "default" b`,
          `SELECT * FROM (SELECT trace_id FROM "default") t`,
        ];
        for (const [index, typed] of shapes.entries()) {
          await mountTyped(typed);
          searchObjInstance.data.stream.refusedSqlPicks = 0;
          await tick("service_name", ["api"]);
          expect(searchObjInstance.data.editorValue).toBe(typed);
          expect(searchObjInstance.data.stream.refusedSqlPicks, `shape ${index}`).toBe(1);
          expect(searchObjInstance.data.stream.sqlFieldConditions.service_name).toBeUndefined();
          wrapper.unmount();
        }
      });

      it("writes one condition per field that it owns, and a later tick updates only that one", async () => {
        const typed = `SELECT * FROM "default" WHERE a = 1 ORDER BY start_time DESC`;
        await mountTyped(typed);
        await tick("service_name", ["api"]);
        expect(searchObjInstance.data.stream.sqlFieldFilter).toBeNull();
        const one = `SELECT * FROM "default" WHERE a = 1 AND service_name = 'api' ORDER BY start_time DESC`;
        expect(searchObjInstance.data.editorValue).toBe(one);
        await tick("service_name", ["api", "o'k"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE a = 1 AND service_name IN ('api','o''k') ORDER BY start_time DESC`,
        );
        expect(wrapper.emitted("searchdata")).toHaveLength(2);
        expect(searchObjInstance.data.stream.sqlFieldConditions.service_name).toEqual({
          text: "service_name IN ('api','o''k')",
          values: ["api", "o'k"],
          exclude: false,
        });
        expect(toastMessages()).not.toContain("traces.sqlMode.editWhereToRemove");
      });

      it("writes a sidebar tick into the SQL and runs it, with no toast", async () => {
        await mountTyped(`SELECT * FROM "default" WHERE a = 1`);
        await tick("service_name", ["api"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE a = 1 AND service_name = 'api'`,
        );
        expect(wrapper.emitted("searchdata")).toHaveLength(1);
        expect(toastMock).not.toHaveBeenCalled();
      });

      it("never rewrites a condition the user typed: it appends with AND and says to edit the WHERE", async () => {
        await mountTyped(`SELECT * FROM "default" WHERE service_name = 'api'`);
        await tick("service_name", ["db"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE service_name = 'api' AND service_name = 'db'`,
        );
        expect(toastMessages()).toContain("traces.sqlMode.editWhereToRemove");
      });

      it("writes excluded values as NOT IN, and one as !=", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        await tick("service_name", ["a", "b"], true);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE service_name NOT IN ('a','b')`,
        );
        await tick("service_name", ["a"], true);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE service_name != 'a'`,
        );
      });

      it("reads a field stored in _all through json_get in the IN list", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        searchObjInstance.data.stream.fieldsInAll = { http_route: "Utf8" };
        await tick("http_route", ["/a", "/b"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE json_get_str(_all, 'http_route') IN ('/a','/b')`,
        );
      });

      it("quotes a field name that is an SQL word or not a plain name", async () => {
        const keywords = appStore.state.zoConfig.sql_reserved_keywords;
        appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: ["ORDER"] };
        try {
          await mountTyped(`SELECT * FROM "default"`);
          await tick("order", ["o2"]);
          expect(searchObjInstance.data.editorValue).toBe(
            `SELECT * FROM "default" WHERE "order" = 'o2'`,
          );
          await tick("9abc", ["x"]);
          expect(searchObjInstance.data.editorValue).toBe(
            `SELECT * FROM "default" WHERE "order" = 'o2' AND "9abc" = 'x'`,
          );
        } finally {
          appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: keywords };
        }
      });

      it("writes the blank row of an _all number field as IS NULL and its values bare", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        searchObjInstance.data.stream.fieldsInAll = { n: "Int64" };
        await tick("n", ["\u0000null", "5"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE (json_get_int(_all, 'n') = 5 OR json_get_int(_all, 'n') IS NULL)`,
        );
      });

      it("reads the field type from the stream fields when the field is not in _all", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        searchObjInstance.data.stream.selectedStreamFields = [
          { name: "status_code", dataType: "Int64" },
        ] as any;
        await tick("status_code", ["\u0000null", "500"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE (status_code = 500 OR status_code IS NULL)`,
        );
      });

      it("unticking takes the value out of its list, and the last one removes the condition", async () => {
        await mountTyped(`SELECT * FROM "default" WHERE a = 1`);
        await tick("service_name", ["api", "db"]);
        await tick("service_name", ["db"]);
        const one = `SELECT * FROM "default" WHERE a = 1 AND service_name = 'db'`;
        expect(searchObjInstance.data.editorValue).toBe(one);
        searchObjInstance.data.stream.removeFilterField = "service_name";
        await flushPromises();
        expect(searchObjInstance.data.stream.removeFilterField).toBe("");
        expect(searchObjInstance.data.editorValue).toBe(`SELECT * FROM "default" WHERE a = 1`);
        expect(searchObjInstance.data.stream.sqlFieldConditions.service_name).toBeUndefined();
        expect(wrapper.emitted("searchdata")).toHaveLength(3);
        expect(toastMock).not.toHaveBeenCalled();
      });

      it("removes nothing the user typed and says to edit the WHERE", async () => {
        const typed = `SELECT * FROM "default" WHERE service_name = 'api' AND a = 1`;
        await mountTyped(typed);
        searchObjInstance.data.stream.removeFilterField = "service_name";
        await flushPromises();
        expect(searchObjInstance.data.editorValue).toBe(typed);
        expect(wrapper.emitted("searchdata")).toBeUndefined();
        expect(lastToast()).toMatchObject({ message: "traces.sqlMode.editWhereToRemove" });
      });

      it("treats its own condition as typed once the user edits it", async () => {
        await mountTyped(`SELECT * FROM "default" WHERE a = 1`);
        await tick("service_name", ["api"]);
        searchObjInstance.data.editorValue = `SELECT * FROM "default" WHERE a = 1 AND service_name = 'web'`;
        await tick("service_name", ["db"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE a = 1 AND service_name = 'web' AND service_name = 'db'`,
        );
      });

      describe("a SELECT typed in Traces over the stored SQL", () => {
        const stored = `SELECT * FROM "default" WHERE service_name = 'cart'`;
        const typed = `SELECT * FROM "default" WHERE service_name = 'frontend'`;
        const storedSql = { sql: stored, conditions: {}, prefill: null, scopeBeforePrefill: null };

        it("offers Undo that brings the stored SQL back without running", async () => {
          const setValue = await mountTyped(typed);
          (wrapper.vm as any).offerSqlBack(storedSql);
          expect(lastToast()).toMatchObject({
            message: "traces.sqlMode.sqlReplaced",
            action: { label: "traces.sqlMode.undo" },
          });
          lastToast().action.handler();
          await flushPromises();
          expect(searchObjInstance.meta.sqlMode).toBe(true);
          expect(searchObjInstance.data.editorValue).toBe(stored);
          expect(setValue).toHaveBeenLastCalledWith(stored);
          expect(wrapper.emitted("searchdata")).toBeUndefined();
        });

        it.each([
          ["there was no stored SQL", ""],
          ["the stored SQL equals the SELECT", typed],
        ])("says nothing when %s", async (_case, previous) => {
          await mountTyped(typed);
          (wrapper.vm as any).offerSqlBack({ ...storedSql, sql: previous });
          expect(toastMock).not.toHaveBeenCalled();
        });

        it("closes the Undo toast once the SELECT is edited", async () => {
          const real = await vi.importActual<typeof import("@/lib/feedback/Toast/useToast")>(
            "@/lib/feedback/Toast/useToast",
          );
          await mountTyped(typed);
          toastMock.mockImplementationOnce(real.toast);
          (wrapper.vm as any).offerSqlBack(storedSql);
          const undoToast = real.toastRecords.at(-1);
          expect(undoToast?.open).toBe(true);
          searchObjInstance.data.editorValue = `${typed} LIMIT 5`;
          await flushPromises();
          expect(undoToast?.open).toBe(false);
          real.dismissAll();
        });

        it("closes the Undo toast once SQL mode is turned off", async () => {
          const real = await vi.importActual<typeof import("@/lib/feedback/Toast/useToast")>(
            "@/lib/feedback/Toast/useToast",
          );
          await mountTyped(typed);
          toastMock.mockImplementationOnce(real.toast);
          (wrapper.vm as any).offerSqlBack(storedSql);
          const undoToast = real.toastRecords.at(-1);
          searchObjInstance.meta.sqlMode = false;
          await flushPromises();
          expect(undoToast?.open).toBe(false);
          real.dismissAll();
        });

        it.each([
          ["closes on its timer", (record: any) => (record.open = false)],
          ["the search bar unmounts", () => wrapper.unmount()],
        ])("stops watching the editor once the Undo toast %s", async (_case, end) => {
          const real = await vi.importActual<typeof import("@/lib/feedback/Toast/useToast")>(
            "@/lib/feedback/Toast/useToast",
          );
          await mountTyped(typed);
          const dismiss = vi.fn();
          toastMock.mockImplementationOnce((options: any) => {
            const close = real.toast(options);
            return Object.assign((...args: any[]) => (dismiss(), close(...args)), { id: close.id });
          });
          (wrapper.vm as any).offerSqlBack(storedSql);
          end(real.toastRecords.at(-1));
          await flushPromises();
          dismiss.mockClear();
          searchObjInstance.data.editorValue = "SELECT 1";
          await flushPromises();
          expect(dismiss).not.toHaveBeenCalled();
          real.dismissAll();
        });

        it("keeps one Undo toast open when it is offered twice", async () => {
          const real = await vi.importActual<typeof import("@/lib/feedback/Toast/useToast")>(
            "@/lib/feedback/Toast/useToast",
          );
          await mountTyped(typed);
          toastMock.mockImplementation(real.toast);
          (wrapper.vm as any).offerSqlBack(storedSql);
          (wrapper.vm as any).offerSqlBack(storedSql);
          expect(real.toastRecords.filter((r) => r.open)).toHaveLength(1);
          toastMock.mockReset();
          real.dismissAll();
        });

        it("Undo gives the sidebar its own condition back, so a later tick edits it", async () => {
          const base = `SELECT * FROM "default"`;
          await mountTyped(base);
          await tick("service_name", ["cart"]);
          const texts = sqlTextsOf(searchObjInstance);
          texts.leaveSql();
          const snapshot = {
            sql: texts.sqlTexts.sql,
            conditions: { ...searchObjInstance.data.stream.sqlFieldConditions },
            prefill: texts.sqlTexts.prefill,
            scopeBeforePrefill: texts.sqlTexts.scopeBeforePrefill,
          };
          texts.takeTypedSql(typed);
          toastMock.mockClear();
          (wrapper.vm as any).offerSqlBack(snapshot);
          lastToast().action.handler();
          await flushPromises();
          expect(searchObjInstance.data.editorValue).toBe(stored);
          await tick("service_name", ["cart", "api"]);
          expect(searchObjInstance.data.editorValue).toBe(
            `SELECT * FROM "default" WHERE service_name IN ('cart','api')`,
          );
          await tick("service_name", []);
          expect(searchObjInstance.data.editorValue).toBe(base);
        });
      });

      it("writes stored span_kind values and keeps the labels for the ticks", async () => {
        await mountTyped(`SELECT * FROM "default"`);
        await tick("span_kind", ["Server", "Client"]);
        expect(searchObjInstance.data.editorValue).toBe(
          `SELECT * FROM "default" WHERE span_kind IN ('2','3')`,
        );
        expect(searchObjInstance.data.stream.sqlFieldConditions.span_kind).toEqual({
          text: "span_kind IN ('2','3')",
          values: ["Server", "Client"],
          exclude: false,
        });
      });

      it("keeps the Errors bar and Duration brush out of typed SQL", async () => {
        const typed = `SELECT * FROM "default" WHERE a = 1`;
        await mountTyped(typed);
        (wrapper.vm as any).applyFilters(["span_status = 'ERROR'"]);
        expect(searchObjInstance.data.editorValue).toBe(typed);
      });
    });

    it("marks fields stored in _all in autocomplete and inserts their json_get expression", async () => {
      searchObjInstance.data.stream.selectedStreamFields = [
        { name: "service_name", dataType: "Utf8" },
        { name: "http_route", dataType: "Utf8" },
      ] as any;
      searchObjInstance.data.stream.fieldsInAll = { http_route: "Utf8" };
      searchObjInstance.meta.sqlMode = true;
      wrapper = mountSearchBar();
      await flushPromises();
      expect(suggestState.updateFieldKeywords).toHaveBeenLastCalledWith([
        { name: "service_name", dataType: "Utf8" },
        {
          name: "http_route",
          dataType: "Utf8",
          type: "Utf8 · traces.sqlMode.inAllColumn",
          insertText: "json_get_str(_all, 'http_route')",
        },
      ]);
      searchObjInstance.meta.sqlMode = false;
      await flushPromises();
      expect(suggestState.updateFieldKeywords).toHaveBeenLastCalledWith([
        { name: "service_name", dataType: "Utf8" },
        { name: "http_route", dataType: "Utf8" },
      ]);
    });

    describe("a time change with auto-run on", () => {
      const ran = `SELECT * FROM "default" WHERE a = 1`;

      const mountAutoRun = async () => {
        store.state.zoConfig = { auto_query_enabled: true };
        searchObjInstance.meta.liveMode = true;
        searchObjInstance.data.datetime.relativeTimePeriod = "15m";
        wrapper = mountSearchBar();
        await flushPromises();
      };

      const mountSql = async (text: string, lastRun: string | null, lastRunInSql = true) => {
        searchObjInstance.meta.sqlMode = lastRunInSql;
        searchObjInstance.data.editorValue = lastRun;
        searchObjInstance.meta.lastRunSignature =
          lastRun === null ? null : tracesSearchRunSignature(searchObjInstance);
        searchObjInstance.data.appliedEditorValue = lastRun;
        searchObjInstance.meta.sqlMode = true;
        searchObjInstance.data.editorValue = text;
        await mountAutoRun();
      };

      const pickAbsolute = () =>
        (wrapper.vm as any).updateDateTime({
          startTime: 1000,
          endTime: 2000,
          valueType: "absolute",
          userChangedValue: true,
        });

      const pickPeriod = (userChangedValue = true) =>
        (wrapper.vm as any).updateDateTime({
          startTime: 0,
          endTime: 0,
          relativeTimePeriod: "1h",
          valueType: "relative",
          userChangedValue,
        });

      it("re-runs the SQL that ran last", async () => {
        await mountSql(ran, ran);
        await pickPeriod();
        expect(wrapper.emitted("searchdata")).toHaveLength(1);
      });

      it("runs an untouched pre-filled SELECT", async () => {
        searchObjInstance.meta.searchMode = "spans";
        searchObjInstance.data.editorValue = "service_name = 'api'";
        searchObjInstance.data.appliedEditorValue = "service_name = 'api'";
        await mountAutoRun();
        await pinnedBtn().trigger("click");
        await flushPromises();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
        await pickPeriod();
        expect(wrapper.emitted("searchdata")).toHaveLength(1);
      });

      it.each([
        ["edited since the last run", `${ran} AND b = 2`, ran],
        ["never run", ran, null],
        ["empty", "", ""],
      ])("waits for Run when the SQL is %s", async (_name, text, applied) => {
        await mountSql(text, applied);
        await pickPeriod();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("waits for Run when the same text was last run, and blocked, in the Traces view", async () => {
        await mountSql(ran, ran, false);
        await pickPeriod();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("re-runs once after an absolute range settles", async () => {
        await mountSql(ran, ran);
        vi.useFakeTimers();
        await pickAbsolute();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
        vi.advanceTimersByTime(2500);
        vi.useRealTimers();
        expect(wrapper.emitted("searchdata")).toHaveLength(1);
      });

      it("runs nothing more once the page drops the waiting absolute range", async () => {
        await mountSql(ran, ran);
        vi.useFakeTimers();
        await pickAbsolute();
        (wrapper.vm as any).cancelPendingDateRun();
        vi.advanceTimersByTime(2500);
        vi.useRealTimers();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("waits for Run when the SQL is edited before an absolute range settles", async () => {
        await mountSql(ran, ran);
        vi.useFakeTimers();
        await pickAbsolute();
        searchObjInstance.data.editorValue = `${ran} AND b = 2`;
        vi.advanceTimersByTime(2500);
        vi.useRealTimers();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("drops a filter's pending absolute-range search when SQL mode turns on", async () => {
        searchObjInstance.meta.searchMode = "spans";
        searchObjInstance.data.editorValue = "service_name = 'api'";
        await mountAutoRun();
        vi.useFakeTimers();
        await pickAbsolute();
        await pinnedBtn().trigger("click");
        expect(searchObjInstance.meta.sqlMode).toBe(true);
        vi.advanceTimersByTime(2500);
        vi.useRealTimers();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("waits for Run when the live mode toggle is off", async () => {
        await mountSql(ran, ran);
        searchObjInstance.meta.liveMode = false;
        await pickPeriod();
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });

      it("runs nothing when the page, not the user, sets the time", async () => {
        await mountSql(ran, ran);
        await pickPeriod(false);
        expect(wrapper.emitted("searchdata")).toBeUndefined();
      });
    });

    it("turns SQL mode off on Reset", async () => {
      searchObjInstance.meta.sqlMode = true;
      searchObjInstance.data.editorValue = `SELECT * FROM "default"`;
      wrapper = mountSearchBar();
      await flushPromises();
      await wrapper.find('[data-test="traces-search-bar-reset-filters-btn"]').trigger("click");
      expect(searchObjInstance.meta.sqlMode).toBe(false);
    });
  });
});
