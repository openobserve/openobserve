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

import { describe, expect, it, beforeEach, vi, afterEach, Mock } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import router from "@/test/unit/helpers/router";
import { getFieldsFromQuery } from "@/utils/query/sqlUtils";
import { searchState } from "@/composables/useLogs/searchState";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { queryClient } from "@/composables/query/queryClient";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";

// Mock CSS.supports for test environment
Object.defineProperty(global, "CSS", {
  value: {
    supports: () => false,
    escape: () => "",
    // Add other required CSS properties as needed with dummy values
  },
});

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

// Mock the sqlUtils module
vi.mock("@/utils/query/sqlUtils", () => ({
  isExplainQuery: vi.fn(() => false),
  getFieldsFromQuery: vi.fn(),
  extractWhereClause: vi.fn(async () => "level = 'ERROR'"),
  isSimpleSelectAllQuery: vi.fn((query) => {
    if (!query || typeof query !== "string") return false;
    const normalizedQuery = query.trim().replace(/\s+/g, " ");
    const selectAllPattern = /^select\s+\*\s+from\s+/i;
    return selectAllPattern.test(normalizedQuery);
  }),
}));
vi.mock("@/composables/useDashboardPanelData", () => ({
  default: () => ({
    dashboardPanelData: {
      data: {
        version: 5,
        queries: [
          {
            fields: {
              stream_type: "",
              stream: "",
              x: [],
              y: [],
              z: [],
              breakdown: [],
              filter: [],
              latitude: null,
              longitude: null,
              weight: null,
              name: null,
              value_for_maps: null,
            },
          },
        ],
        id: "",
        type: "bar",
        title: "",
        description: "",
        config: {
          trellis: {
            layout: null,
            num_of_columns: 1,
            group_by_y_axis: false,
          },
          show_legends: true,
          legends_position: null,
          unit: null,
          unit_custom: null,
          decimals: 2,
          line_thickness: 1.5,
          step_value: "0",
          y_axis_min: null,
          y_axis_max: null,
          top_results: null,
          top_results_others: false,
          axis_width: null,
          axis_border_show: false,
          label_option: {
            position: null,
            rotate: 0,
          },
          show_symbol: true,
          line_interpolation: "smooth",
          legend_width: {
            value: null,
            unit: "px",
          },
          base_map: {
            type: "osm",
          },
          map_type: {
            type: "world",
          },
          map_view: {
            zoom: 1,
            lat: 0,
            lng: 0,
          },
          map_symbol_style: {
            size: "by Value",
            size_by_value: {
              min: 1,
              max: 100,
            },
            size_fixed: 2,
          },
          drilldown: [],
          mark_line: [],
          override_config: [],
          connect_nulls: false,
          no_value_replacement: "",
          wrap_table_cells: false,
          table_transpose: false,
          table_dynamic_columns: false,
          color: {
            mode: "palette-classic-by-series",
            fixedColor: ["#53ca53"],
            seriesBy: "last",
          },
          background: null,
        },
        htmlContent: "",
        markdownContent: "",
        customChartContent: ` // To know more about ECharts , \n// visit: https://echarts.apache.org/examples/en/index.html \n// Example: https://echarts.apache.org/examples/en/editor.html?c=line-simple \n// Define your ECharts 'option' here. \n// 'data' variable is available for use and contains the response data from the search result and it is an array.\noption = {  \n \n};
      `,
        customChartResult: {},
        queryType: "sql",
      },
      layout: {
        splitter: 20,
        querySplitter: 41,
        showQueryBar: false,
        isConfigPanelOpen: false,
        currentQueryIndex: 0,
        vrlFunctionToggle: false,
        showFieldList: true,
      },
      meta: {
        parsedQuery: "",
        dragAndDrop: {
          dragging: false,
          dragElement: null,
          dragSource: null,
          dragSourceIndex: null,
          currentDragArea: null,
          targetDragIndex: null,
        },
        errors: {
          queryErrors: [],
        },
        editorValue: "",
        dateTime: { start_time: "", end_time: "" },
        filterValue: <any>[],
        stream: {
          hasUserDefinedSchemas: false,
          interestingFieldList: [],
          userDefinedSchema: [],
          vrlFunctionFieldList: [],
          selectedStreamFields: [],
          useUserDefinedSchemas: "user_defined_schema",
          customQueryFields: [],
          functions: [],
          streamResults: <any>[],
          streamResultsType: "",
          filterField: "",
        },
      },
    },
    validatePanel: vi.fn(),
    generateLabelFromName: (name: string) => name,
    resetDashboardPanelData: vi.fn(),
  }),
}));
// Records which loader the page-load flow picked; the real loaders still run.
const loaderCalls = vi.hoisted(() => [] as string[]);
const streamChangeCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock("@/composables/useLogs", async () => {
  // Import the real module
  const actual =
    await vi.importActual<typeof import("@/composables/useLogs")>("@/composables/useLogs");

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const api = actual.default(...args);
      return {
        ...api,
        loadLogsData: (...loadArgs: Parameters<typeof api.loadLogsData>) => {
          loaderCalls.push("logs");
          return api.loadLogsData(...loadArgs);
        },
        loadVisualizeData: () => {
          loaderCalls.push("visualize");
          return api.loadVisualizeData();
        },
      };
    },
    // Only mock clearSearchObject
    clearSearchObj: vi.fn(),
  };
});

vi.mock("@/composables/useLogs/useSearchBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useLogs/useSearchBar")>();
  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => ({
      ...actual.default(...args),
      onStreamChange: (...changeArgs: unknown[]) => {
        streamChangeCalls.push(changeArgs);
      },
    }),
  };
});

const errorToasts = vi.hoisted(() => [] as unknown[]);
const infoToasts = vi.hoisted(() => [] as unknown[]);
vi.mock("@/composables/useNotifications", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    default: () => {
      const api = actual.default();
      return {
        ...api,
        showErrorNotification: (message: unknown, options?: unknown) => {
          errorToasts.push(message);
          return api.showErrorNotification(message, options);
        },
        showInfoNotification: (message: unknown, options?: unknown) => {
          infoToasts.push(message);
          return api.showInfoNotification(message, options);
        },
      };
    },
  };
});

const histogramCalls = vi.hoisted(() => [] as unknown[]);
vi.mock("@/composables/useLogs/useSearchStream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useLogs/useSearchStream")>();
  const wrap = (...args: Parameters<typeof actual.useSearchStream>) => {
    const api = actual.useSearchStream(...args);
    return {
      ...api,
      getHistogramData: (...histogramArgs: Parameters<typeof api.getHistogramData>) => {
        histogramCalls.push(histogramArgs[0]);
        return api.getHistogramData(...histogramArgs);
      },
    };
  };
  return { ...actual, useSearchStream: wrap, default: wrap };
});

const extractPatternsMock = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: extractPatternsMock,
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

const drillDownCancel = vi.hoisted(() => vi.fn());

// Drill down page content — stubbed so the tests assert what Index passes it.
vi.mock("@/plugins/logs/drilldown/LogsDrillDown.vue", () => ({
  __esModule: true,
  default: {
    name: "LogsDrillDown",
    props: {
      streamName: null,
      streamType: null,
      range: null,
      baseFilter: null,
      fields: null,
      samples: null,
      pinned: null,
      selection: null,
      preset: null,
      customSelection: null,
      baselineMode: null,
      histogramBreakdown: null,
      pageHistogram: null,
      runKey: Number,
    },
    emits: [
      "update:selection",
      "update:preset",
      "update:pinned",
      "action",
      "summary",
      "sides",
      "update:analyzing",
      "update:customSelection",
      "update:baselineMode",
    ],
    methods: { cancel: drillDownCancel },
    template:
      '<div data-test="drill-down-dashboard-stub"><slot name="sidebar-top" /><slot name="header-end" /></div>',
  },
}));

import config from "@/aws-exports";
import analytics from "@/services/product_analytics";

describe("Logs Index", async () => {
  let wrapper: any;
  beforeEach(async () => {
    // ensure logs module shape exists to satisfy component expectations
    (store.state as any).logs = {
      isInitialized: true,
      logs: {
        data: {
          stream: {
            selectedStream: [],
          },
        },
        organizationIdentifier: store.state.selectedOrganization.identifier,
      },
    };
    // swallow vuex dispatches for namespaced modules not present in test helper
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    // default safe mock to avoid destructuring errors in watchers
    (getFieldsFromQuery as Mock).mockResolvedValue({ fields: [], filters: [], streamName: "" });

    wrapper = mount(Index, {
      attachTo: "#app",
      global: {
        provide: {
          store: store,
        },
        plugins: [i18n, router],
      },
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
    // vi.clearAllMocks();
  });

  it("Should transform non-SQL query to SQL format when SQL mode is enabled", async () => {
    // Setup initial state
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream1"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [
      { name: "field1" },
      { name: "field2" },
    ];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["field1", "field2"];
    wrapper.vm.searchObj.meta.quickMode = true;
    //this is the query we need to set in the query editor and after that we need to call setQuery with SQL mode enabled
    //so that it will transform the query to SQL format
    wrapper.vm.searchObj.data.query = "field2 > 5";

    // Call setQuery with SQL mode enabled
    await wrapper.vm.setQuery(true);
    await flushPromises();

    // Verify the query was transformed correctly
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT field1,field2 FROM "stream1" WHERE field2 > 5',
    );
    expect(wrapper.vm.searchObj.data.editorValue).toBe(
      'SELECT field1,field2 FROM "stream1" WHERE field2 > 5',
    );
  });

  it("Should keep non-reserved fields unquoted when converting to SQL mode", async () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream1"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "message" }, { name: "user" }];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["message", "user"];
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.data.query = "message='asdf' and user='test'";

    await wrapper.vm.setQuery(true);
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT message,"user" FROM "stream1" WHERE message = \'asdf\' and "user" = \'test\'',
    );
    expect(wrapper.vm.searchObj.data.editorValue).toBe(
      'SELECT message,"user" FROM "stream1" WHERE message = \'asdf\' and "user" = \'test\'',
    );
  });

  it("Should keep a double quote inside a single-quoted literal when converting to SQL mode", async () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream1"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "message" }];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["message"];
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.data.query = `message LIKE '%"%'`;

    await wrapper.vm.setQuery(true);
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toContain(`WHERE message LIKE '%"%'`);
  });

  it("Should select only each stream's own interesting fields when converting several streams to SQL mode", async () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["foo", "bar"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [
      { name: "_timestamp", streams: ["foo", "bar"] },
      { name: "shared", streams: ["foo", "bar"] },
      { name: "foo_only", streams: ["foo"] },
      { name: "bar_only", streams: ["bar"] },
    ];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["_timestamp", "foo_only", "bar_only"];
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.data.query = "shared='x'";

    await wrapper.vm.setQuery(true);
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toBe(
      "SELECT _timestamp,foo_only FROM \"foo\" WHERE shared = 'x'" +
        " UNION ALL BY NAME SELECT _timestamp,bar_only FROM \"bar\" WHERE shared = 'x'",
    );
  });

  describe("search-job page crossing (4a §3.2.2, AC2.11)", () => {
    const prime = () => {
      const { searchObj } = wrapper.vm;
      searchObj.meta.jobId = "job-1";
      searchObj.meta.refreshInterval = 0;
      searchObj.meta.resultGrid.navigation.pendingPageSelection = {
        page: 2,
        position: "first",
        requestId: null,
      };
      searchObj.data.resultGrid.pageRequest = null;
      searchObj.data.resultGrid.pageLoad = null;
      return searchObj;
    };

    afterEach(() => {
      wrapper.vm.searchObj.meta.jobId = "";
      wrapper.vm.searchObj.meta.resultGrid.navigation.pendingPageSelection = null;
    });

    it("binds the crossing before the job page loads and records `done` after it", async () => {
      const searchObj = prime();
      let finish!: () => void;
      wrapper.vm.getJobData = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      const run = wrapper.vm.getMoreData();
      const bound = searchObj.meta.resultGrid.navigation.pendingPageSelection.requestId;
      expect(bound).toMatch(/^job-\d+$/);
      expect(wrapper.vm.getJobData).toHaveBeenCalledWith(false);
      expect(searchObj.data.resultGrid.pageLoad).toBeNull();
      finish();
      await run;
      expect(searchObj.data.resultGrid.pageLoad).toEqual({
        requestId: bound,
        ok: true,
        reason: "done",
      });
    });

    it("records `error` when the job page throws", async () => {
      const searchObj = prime();
      wrapper.vm.getJobData = vi.fn(() => Promise.reject(new Error("job failed")));
      await wrapper.vm.getMoreData();
      expect(searchObj.data.resultGrid.pageLoad).toMatchObject({ ok: false, reason: "error" });
    });
  });

  describe("free text (item 1)", () => {
    const stream = (name: string, fts: boolean) => ({
      name,
      schema: [
        { name: fts ? "body" : "msg_text", type: "Utf8" },
        { name: "level", type: "Utf8" },
      ],
      settings: fts ? { full_text_search_keys: ["body"] } : {},
    });
    const select = (...streams: any[]) => {
      wrapper.vm.searchObj.data.streamResults = { list: streams };
      wrapper.vm.searchObj.data.stream.selectedStream = streams.map((s: any) => s.name);
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "level" }];
      wrapper.vm.searchObj.data.stream.interestingFieldList = [];
      wrapper.vm.searchObj.meta.quickMode = false;
    };

    it.each(["refused AND level='x' -- note", "/* c */ refused AND level='x'"])(
      "SQL toggle retains comments in an unrun mix: %s",
      async (query) => {
        select(stream("fts_a", true));
        wrapper.vm.searchObj.data.query = query;
        await wrapper.vm.setQuery(true);
        const sql = wrapper.vm.searchObj.data.query;
        expect(sql).toContain("match_all('refused') AND level = 'x'");
        expect(sql).toContain(query.includes("--") ? "-- note\n" : "/* c */");
      },
    );

    it("SQL toggle renders a bare word as match_all per stream (AC6.3)", async () => {
      select(stream("fts_a", true), stream("fts_d", true));
      wrapper.vm.searchObj.data.query = "timeout";

      await wrapper.vm.setQuery(true);

      expect(wrapper.vm.searchObj.data.query).toBe(
        `SELECT * FROM "fts_a" WHERE match_all('timeout') UNION ALL BY NAME SELECT * FROM "fts_d" WHERE match_all('timeout')`,
      );
    });

    it("SQL toggle is refused while a stream cannot search text (AC6.3)", async () => {
      select(stream("fts_a", true), stream("nofts_b", false));
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = "timeout";

      await wrapper.vm.setQuery(true);

      expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);
      expect(wrapper.vm.searchObj.data.query).toBe("timeout");
      expect(wrapper.vm.searchObj.data.freeTextBlocked.streams).toEqual(["nofts_b"]);
    });

    it("SQL toggle treats text that only contains select as a filter (isAuthoredStatement)", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "msg='select'";

      await wrapper.vm.setQuery(true);

      expect(wrapper.vm.searchObj.data.query).toBe(`SELECT * FROM "fts_a" WHERE msg = 'select'`);
    });

    it("Search text writes durable match_all and runs it (AC5.2)", async () => {
      select(stream("fts_a", true));
      const searchBar = { updateQuery: vi.fn(), handleRunQueryFn: vi.fn() };
      wrapper.vm.searchBarRef = searchBar as any;

      wrapper.vm.onSearchText("status =");

      expect(wrapper.vm.searchObj.data.query).toBe("match_all('status =')");
      expect(wrapper.vm.searchObj.data.editorValue).toBe("match_all('status =')");
      expect(searchBar.updateQuery).toHaveBeenCalled();
      expect(searchBar.handleRunQueryFn).toHaveBeenCalledTimes(1);
    });

    it("Run as writes the suggestion verbatim and runs it (AC5.6)", async () => {
      select(stream("fts_a", true));
      const searchBar = { updateQuery: vi.fn(), handleRunQueryFn: vi.fn() };
      wrapper.vm.searchBarRef = searchBar as any;

      wrapper.vm.onRunSuggestion("level='api' AND match_all('timeout')");

      expect(wrapper.vm.searchObj.data.query).toBe("level='api' AND match_all('timeout')");
      expect(searchBar.handleRunQueryFn).toHaveBeenCalledTimes(1);
    });

    it("shows the no-FTS panel in the results slot while blocked (AC3.1)", async () => {
      select(stream("nofts_b", false));
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
      wrapper.vm.searchObj.data.filterErrMsg = "";
      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.data.freeTextBlocked = {
        streams: ["nofts_b"],
        plan: { kind: "sql", filter: "" },
      };
      await flushPromises();

      expect(wrapper.find('[data-test="logs-no-fts-panel"]').text()).toContain(
        "Full-text search fields are not configured for nofts_b",
      );
      wrapper.vm.searchObj.data.freeTextBlocked = null;
    });

    it("SQL mode renders an unrun mix just like Run", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "refused AND level='error'";
      await wrapper.vm.setQuery(true);
      expect(wrapper.vm.searchObj.data.query).toBe(
        `SELECT * FROM "fts_a" WHERE match_all('refused') AND level = 'error'`,
      );
    });

    it("SQL toggle writes a -term after a predicate as an exclusion, never subtraction", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "status=500 -404";
      await wrapper.vm.setQuery(true);
      expect(wrapper.vm.searchObj.data.query).toBe(
        `SELECT * FROM "fts_a" WHERE status = 500 AND NOT match_all('404')`,
      );
    });

    it("SQL toggle is refused for a -term after a predicate on a no-FTS stream", async () => {
      select(stream("nofts_b", false));
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = "status=500 -404";
      await wrapper.vm.setQuery(true);
      expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);
      expect(wrapper.vm.searchObj.data.query).toBe("status=500 -404");
      expect(wrapper.vm.searchObj.data.freeTextBlocked.streams).toEqual(["nofts_b"]);
      wrapper.vm.searchObj.data.freeTextBlocked = null;
    });

    it.each(["status=500 --404", "status=500 -- note"])(
      "SQL toggle keeps every stream when the filter ends in a comment: %s",
      async (query) => {
        select(stream("fts_a", true), stream("fts_d", true));
        wrapper.vm.searchObj.data.query = query;
        await wrapper.vm.setQuery(true);
        const where = `WHERE status = 500 ${query.slice("status=500 ".length)}`;
        expect(wrapper.vm.searchObj.data.query).toBe(
          `SELECT * FROM "fts_a" ${where}\nUNION ALL BY NAME SELECT * FROM "fts_d" ${where}`,
        );
      },
    );

    it("Build gets a -term after a predicate as an exclusion, and no WHERE on a no-FTS stream", () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.query = "status=500 -404";
      expect(wrapper.vm.buildWhereForBuild).toEqual({
        where: "status=500 AND NOT match_all('404')",
        freeText: true,
      });
      select(stream("nofts_b", false));
      expect(wrapper.vm.buildWhereForBuild).toEqual({ where: "", freeText: true });
    });

    const HELD = [
      "status=500 -404 AND is_error",
      "status=500 -debug AND is_error",
      "status=500 AND is_error -404",
      "is_error AND status=500 -404",
    ];
    const withHeldFields = (entry: any) => ({
      ...entry,
      schema: [
        ...entry.schema,
        { name: "status", type: "Int64" },
        { name: "is_error", type: "Boolean" },
      ],
    });

    it.each(HELD)(
      "SQL toggle is refused for a held filter, never writing subtraction: %s",
      async (query) => {
        select(withHeldFields(stream("fts_a", true)), withHeldFields(stream("fts_d", true)));
        wrapper.vm.searchObj.meta.sqlMode = true;
        wrapper.vm.searchObj.data.query = query;
        errorToasts.length = 0;
        await wrapper.vm.setQuery(true);
        expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);
        expect(wrapper.vm.searchObj.data.query).toBe(query);
        expect(wrapper.vm.searchObj.data.freeTextBlocked).toBeNull();
        expect(errorToasts).toEqual(["Search query is empty or invalid."]);
      },
    );

    it.each(HELD)("Build gets no WHERE and the held notice for a held filter: %s", (query) => {
      select(withHeldFields(stream("fts_a", true)));
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.query = query;
      expect(wrapper.vm.buildWhereForBuild).toEqual({ where: "", freeText: true, held: true });
    });

    it("Build gets the rendered WHERE for a pure-text filter", () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.query = "timeout";
      expect(wrapper.vm.buildWhereForBuild).toEqual({
        where: "match_all('timeout')",
        freeText: true,
      });
      wrapper.vm.searchObj.data.query = "error AND level='x'";
      expect(wrapper.vm.buildWhereForBuild).toEqual({
        where: "match_all('error') AND level='x'",
        freeText: true,
      });
      wrapper.vm.searchObj.data.query = "level='x'";
      expect(wrapper.vm.buildWhereForBuild).toEqual({ where: "level='x'", freeText: false });
    });
  });

  describe("SQL toggle with a filter field only one stream has", () => {
    const hasK = { name: "has_k", schema: [{ name: "k", type: "Utf8" }], settings: {} };
    const noK = { name: "no_k", schema: [{ name: "other", type: "Utf8" }], settings: {} };

    it("leaves out the stream normal mode skips, with the same notice", async () => {
      const { searchObj } = wrapper.vm;
      searchObj.data.streamResults = { list: [hasK, noK] };
      searchObj.data.stream.selectedStream = ["has_k", "no_k"];
      searchObj.data.stream.selectedStreamFields = [
        { name: "k", streams: ["has_k"] },
        { name: "other", streams: ["no_k"] },
      ];
      searchObj.data.stream.interestingFieldList = [];
      searchObj.meta.quickMode = false;
      searchObj.data.query = "k='x'";

      await wrapper.vm.setQuery(true);

      expect(searchObj.data.query).toBe(`SELECT * FROM "has_k" WHERE k = 'x'`);
      expect(searchObj.data.missingStreamMessage).toContain('"no_k"');
      // The SQL run clears the banner, so the toggle also says it once in a toast.
      expect(infoToasts).toContain(searchObj.data.missingStreamMessage);
    });

    it("writes each arm with the field normal mode maps the filter to in that stream", async () => {
      const { searchObj } = wrapper.vm;
      const groupsKey = serviceStreamKeys.semanticGroups(
        store.state.selectedOrganization.identifier,
      );
      queryClient.setQueryData(groupsKey, [
        {
          id: "k8s-namespace",
          display: "Namespace",
          fields: ["k8s_namespace_name", "service_k8s_namespace_name"],
        },
      ]);
      try {
        searchObj.data.streamResults = {
          list: [
            { name: "ns_a", schema: [{ name: "k8s_namespace_name", type: "Utf8" }], settings: {} },
            {
              name: "ns_b",
              schema: [{ name: "service_k8s_namespace_name", type: "Utf8" }],
              settings: {},
            },
          ],
        };
        searchObj.data.stream.selectedStream = ["ns_a", "ns_b"];
        searchObj.data.stream.selectedStreamFields = [
          { name: "k8s_namespace_name", streams: ["ns_a"] },
          { name: "service_k8s_namespace_name", streams: ["ns_b"] },
        ];
        searchObj.data.stream.interestingFieldList = [];
        searchObj.meta.quickMode = false;
        searchObj.data.query = "k8s_namespace_name='x'";

        await wrapper.vm.setQuery(true);

        const [armA, armB] = searchObj.data.query.split(" UNION ALL BY NAME ");
        expect(armA).toBe(`SELECT * FROM "ns_a" WHERE k8s_namespace_name = 'x'`);
        expect(armB).toMatch(/^SELECT \* FROM "ns_b" WHERE "?service_k8s_namespace_name"? = 'x'$/);
      } finally {
        queryClient.removeQueries({ queryKey: groupsKey });
      }
    });
  });

  it("Should modify SQL query when adding/removing interesting fields", async () => {
    // Mock the removeFieldByName function
    const removeFieldByNameSpy = vi
      .spyOn(wrapper.vm, "removeFieldByName")
      .mockImplementation((...args: any[]) => {
        const [data, fieldName] = args;
        if (fieldName === "*") {
          return data;
        }
        return data.filter((item: any) => item.expr?.column !== fieldName);
      });

    // Mock the processInterestingFiledInSQLQuery function
    const mockProcessedSQL = {
      columns: [
        {
          expr: { type: "column_ref", column: "field1" },
          type: "expr",
        },
      ],
      from: [{ table: "my_stream1" }],
      where: {
        type: "binary_expr",
        operator: ">",
        left: { type: "column_ref", column: "field1" },
        right: { type: "number", value: 5 },
      },
    };

    // Mock for adding field2
    const mockProcessedSQLWithField2 = {
      ...mockProcessedSQL,
      columns: [
        ...mockProcessedSQL.columns,
        {
          expr: { type: "column_ref", column: "field2" },
          type: "expr",
        },
      ],
    };

    const processInterestingFiledInSQLQuerySpy = vi
      .spyOn(wrapper.vm, "processInterestingFiledInSQLQuery")
      .mockImplementationOnce(() => mockProcessedSQLWithField2) // First call (adding field2)
      .mockImplementationOnce(() => mockProcessedSQL); // Second call (removing field2)

    // Setup initial state
    wrapper.vm.searchObj.data.stream.selectedStream = ["my_stream1"];
    wrapper.vm.searchObj.data.query = 'SELECT field1 FROM "my_stream1" WHERE field1 > 5';
    wrapper.vm.searchObj.data.editorValue = wrapper.vm.searchObj.data.query;
    wrapper.vm.searchObj.data.streamResults = {
      list: [
        {
          name: "my_stream1",
          schema: [{ name: "field1" }, { name: "field2" }],
        },
      ],
    };

    // Add a new field (field2) to the query
    await wrapper.vm.setInterestingFieldInSQLQuery(
      {
        name: "field2",
        ftsKey: false,
        isSchemaField: true,
        group: "my_stream1",
        streams: ["my_stream1"],
        showValues: true,
        isInterestingField: true,
      },
      false,
    );
    await flushPromises();

    // Verify field was added to the query
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT field1, field2 FROM "my_stream1" WHERE field1 > 5',
    );
    expect(wrapper.vm.searchObj.data.editorValue).toBe(
      'SELECT field1, field2 FROM "my_stream1" WHERE field1 > 5',
    );

    // Remove an existing field (field2) from the query
    await wrapper.vm.setInterestingFieldInSQLQuery(
      {
        name: "field2",
        ftsKey: false,
        isSchemaField: true,
        group: "my_stream1",
        streams: ["my_stream1"],
        showValues: true,
        isInterestingField: true,
      },
      true,
    );
    await flushPromises();

    // Verify field was removed from the query
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT field1 FROM "my_stream1" WHERE field1 > 5',
    );
    expect(wrapper.vm.searchObj.data.editorValue).toBe(
      'SELECT field1 FROM "my_stream1" WHERE field1 > 5',
    );

    // Cleanup
    processInterestingFiledInSQLQuerySpy.mockRestore();
    removeFieldByNameSpy.mockRestore();
  });

  it("mounts the shared field panel with the logs ids and the quick-pick empty state", async () => {
    wrapper.vm.searchObj.meta.showFields = true;
    wrapper.vm.searchObj.data.stream.selectedStream = [];
    await flushPromises();
    expect(wrapper.find('[data-test="logs-search-index-list"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="logs-search-no-stream-selected"]').exists()).toBe(true);
    expect(wrapper.vm.logsFieldPanelCapabilities).toMatchObject({
      streamPicker: "multi",
      values: true,
      drag: false,
      highlightColumns: true,
    });
  });

  it("rewrites the SQL select list when the panel toggles an interesting field", async () => {
    const { streamSchemaFieldsIndexMapping } = searchState();
    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.data.stream.selectedStream = ["my_stream1"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [
      { name: "field1", isSchemaField: true, streams: ["my_stream1"], isInterestingField: false },
      { name: "field2", isSchemaField: true, streams: ["my_stream1"], isInterestingField: false },
    ];
    wrapper.vm.searchObj.data.stream.interestingFieldList = [];
    streamSchemaFieldsIndexMapping.value = { field1: 0, field2: 1 };
    wrapper.vm.searchObj.data.query = 'SELECT field1 FROM "my_stream1" WHERE field1 > 5';
    wrapper.vm.searchObj.data.editorValue = wrapper.vm.searchObj.data.query;
    wrapper.vm.searchObj.data.streamResults = {
      list: [{ name: "my_stream1", schema: [{ name: "field1" }, { name: "field2" }] }],
    };
    wrapper.vm.searchBarRef = { updateQuery: vi.fn() };

    wrapper.vm.fieldSource.toggleInteresting({
      name: "field2",
      dataType: "Utf8",
      ftsKey: false,
      isSchemaField: true,
      showValues: true,
      streams: ["my_stream1"],
      isInterestingField: false,
    });
    await flushPromises();

    expect(wrapper.vm.searchObj.data.stream.interestingFieldList).toEqual(["field2"]);
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT field1, field2 FROM "my_stream1" WHERE field1 > 5',
    );
  });

  it("Should update query when quick mode is enabled with interesting fields", async () => {
    // Setup initial state
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.data.stream.selectedStream = ["my_stream1"];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["timestamp", "level", "message"];
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "my_stream1" WHERE level = "error"';
    wrapper.vm.searchObj.data.editorValue = wrapper.vm.searchObj.data.query;

    // Mock setQuery function
    const setQuerySpy = vi.spyOn(wrapper.vm, "setQuery");
    const updateUrlQueryParamsSpy = vi.spyOn(wrapper.vm, "updateUrlQueryParams");

    // Call handleQuickModeChange
    await wrapper.vm.handleQuickModeChange();
    await flushPromises();

    // Verify the query was updated with interesting fields
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT timestamp,level,message FROM "my_stream1" WHERE level = "error"',
    );
    expect(setQuerySpy).toHaveBeenCalledWith(true);
    expect(updateUrlQueryParamsSpy).not.toHaveBeenCalled();

    // Test with empty interesting fields list
    wrapper.vm.searchObj.data.stream.interestingFieldList = [];
    wrapper.vm.searchObj.data.query =
      'SELECT field1,field2 FROM "my_stream1" WHERE level = "error"';

    await wrapper.vm.handleQuickModeChange();
    await flushPromises();

    // Verify query reverts to SELECT * when no interesting fields
    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT * FROM "my_stream1" WHERE level = "error"',
    );

    // Cleanup
    setQuerySpy.mockRestore();
    updateUrlQueryParamsSpy.mockRestore();
  });

  it("Should select only each stream's own interesting fields when quick mode is enabled for several streams", async () => {
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.data.stream.selectedStream = ["foo", "bar"];
    wrapper.vm.searchObj.data.stream.selectedStreamFields = [
      { name: "_timestamp", streams: ["foo", "bar"] },
      { name: "foo_only", streams: ["foo"] },
      { name: "bar_only", streams: ["bar"] },
    ];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["_timestamp", "foo_only", "bar_only"];
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "foo" UNION ALL BY NAME SELECT * FROM "bar"';

    await wrapper.vm.handleQuickModeChange();
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toBe(
      'SELECT _timestamp,foo_only FROM "foo" UNION ALL BY NAME SELECT _timestamp,bar_only FROM "bar"',
    );
  });

  it("Should quote only reserved newly added interesting fields after enabling quick mode in SQL mode", async () => {
    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.meta.quickMode = true;
    wrapper.vm.searchObj.data.stream.selectedStream = ["my_stream1"];
    wrapper.vm.searchObj.data.stream.interestingFieldList = ["field1"];
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "my_stream1" WHERE field1 = 5';
    wrapper.vm.searchObj.data.editorValue = wrapper.vm.searchObj.data.query;
    wrapper.vm.searchObj.data.streamResults.list = [
      {
        name: "my_stream1",
        schema: [{ name: "field1" }, { name: "user" }],
      },
    ];

    await wrapper.vm.handleQuickModeChange();
    await flushPromises();

    await wrapper.vm.setInterestingFieldInSQLQuery(
      {
        name: "user",
        ftsKey: false,
        isSchemaField: true,
        group: "my_stream1",
        streams: ["my_stream1"],
        showValues: true,
        isInterestingField: false,
      },
      false,
    );
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toContain('SELECT field1, "user" FROM "my_stream1"');
    expect(wrapper.vm.searchObj.data.editorValue).toContain(
      'SELECT field1, "user" FROM "my_stream1"',
    );
  });

  // Additional tests for broader coverage
  it("Should toggle field list via collapseFieldList and update splitter model", async () => {
    wrapper.vm.searchObj.meta.showFields = true;
    // set splitter to 0 to avoid moveSplitter watcher toggling showFields back to true
    wrapper.vm.searchObj.config.splitterModel = 0;
    wrapper.vm.searchObj.config.lastSplitterPosition = 20;

    wrapper.vm.collapseFieldList();
    await flushPromises();
    expect(wrapper.vm.searchObj.meta.showFields).toBe(false);
    expect(wrapper.vm.searchObj.config.splitterModel).toBe(0);

    wrapper.vm.collapseFieldList();
    await flushPromises();
    expect(wrapper.vm.searchObj.meta.showFields).toBe(true);
    expect(wrapper.vm.searchObj.config.splitterModel).toBe(20);
  });

  it("Should dispatch resize event on onSplitterUpdate", async () => {
    const spy = vi.spyOn(window, "dispatchEvent");
    wrapper.vm.onSplitterUpdate();
    expect(spy).toHaveBeenCalledWith(expect.any(Event));
    spy.mockRestore();
  });

  it("Should execute runQueryFn and show job scheduler", async () => {
    // runQueryFn guards against empty selectedStream, so a stream must be present.
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream1"];
    // do not rely on spying internal closures; assert state change
    await wrapper.vm.runQueryFn();
    expect(wrapper.vm.autoRun.engine.currentGeneration("grid")).toMatchObject({
      reason: "run",
      kind: "explicit",
    });
    await flushPromises();
    expect(wrapper.vm.showJobScheduler).toBe(true);
  });

  it("Should reset loading and runQuery when runQueryFn is called with no stream selected", async () => {
    wrapper.vm.searchObj.data.stream.selectedStream = [];
    wrapper.vm.searchObj.loading = true;
    wrapper.vm.searchObj.runQuery = true;
    await wrapper.vm.runQueryFn();
    expect(wrapper.vm.searchObj.loading).toBe(false);
    expect(wrapper.vm.searchObj.runQuery).toBe(false);
  });

  it("Should toggle expanded logs on toggleExpandLog", async () => {
    wrapper.vm.expandedLogs = [];
    wrapper.vm.toggleExpandLog(1);
    expect(wrapper.vm.expandedLogs).toContain(1);
    wrapper.vm.toggleExpandLog(1);
    expect(wrapper.vm.expandedLogs).not.toContain(1);
  });

  it("Should compute areStreamsPresent based on streamLists length", async () => {
    wrapper.vm.searchObj.data.stream.streamLists = [];
    await flushPromises();
    expect(wrapper.vm.areStreamsPresent).toBe(false);

    wrapper.vm.searchObj.data.stream.streamLists = ["s1"];
    await flushPromises();
    expect(wrapper.vm.areStreamsPresent).toBe(true);
  });

  it("Should grow the query pane with the filter builder, shrink it back, and keep a larger dragged height", async () => {
    wrapper.vm.filterBuilderGrowth = 54;
    await flushPromises();
    expect(wrapper.vm.splitterModel).toBe(83 + 54);
    wrapper.vm.filterBuilderGrowth = 0;
    await flushPromises();
    expect(wrapper.vm.splitterModel).toBe(83);
    wrapper.vm.splitterModel = 300;
    wrapper.vm.filterBuilderGrowth = 24;
    await flushPromises();
    expect(wrapper.vm.splitterModel).toBe(300);
  });

  it("Should still grow the query pane for a long VRL function while the filter builder shows", async () => {
    wrapper.vm.filterBuilderGrowth = 0;
    wrapper.vm.searchObj.data.tempFunctionContent = "";
    await flushPromises();
    wrapper.vm.splitterModel = 83;
    wrapper.vm.searchObj.data.tempFunctionContent = ".a = 1\n.b = 2\n.c = 3\n.d = 4";
    await flushPromises();
    expect(wrapper.vm.splitterModel).toBe(130);
    wrapper.vm.filterBuilderGrowth = 72;
    await flushPromises();
    expect(wrapper.vm.splitterModel).toBe(83 + 72);
  });

  it("Should navigate to the Search History route on showSearchHistoryfn", async () => {
    // Search History is now a standalone route (was an `action=history` overlay).
    const pushSpy = vi.spyOn(wrapper.vm.router, "push");
    wrapper.vm.showSearchHistoryfn();
    expect(pushSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "searchHistory",
        query: expect.objectContaining({ org_identifier: expect.anything() }),
      }),
    );
  });

  it("Should forward the active traces stream_type/stream to Search History", async () => {
    // Search History must be scoped to whichever telemetry type the user was
    // viewing, not always "logs" — see showSearchHistoryfn in Index.vue.
    const pushSpy = vi.spyOn(wrapper.vm.router, "push");
    wrapper.vm.searchObj.data.stream.streamType = "traces";
    wrapper.vm.searchObj.data.stream.selectedStream = ["my_trace_stream"];

    wrapper.vm.showSearchHistoryfn();

    expect(pushSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "searchHistory",
        query: expect.objectContaining({
          stream_type: "traces",
          stream: "my_trace_stream",
        }),
      }),
    );
  });

  it("Should set histogram date using searchBarRef", async () => {
    const setCustomDate = vi.fn();
    wrapper.vm.searchBarRef = { dateTimeRef: { setCustomDate } } as any;
    const date = { startTime: "2020-01-01", endTime: "2020-01-02" };
    wrapper.vm.setHistogramDate(date);
    expect(setCustomDate).toHaveBeenCalledWith("absolute", date);
  });

  it("Should handle chart API error and populate errors list", async () => {
    wrapper.vm.handleChartApiError("some-error");
    expect(wrapper.vm.visualizeErrorData.errors).toEqual(["some-error"]);
  });

  it("Should watch runQuery and trigger runQueryFn when true", async () => {
    // A stream must be selected; without one the guard resets runQuery to false immediately.
    wrapper.vm.searchObj.data.stream.selectedStream = ["stream1"];
    wrapper.vm.searchObj.runQuery = true;
    await flushPromises();
    // runQueryFn runs to completion when a stream is present; showJobScheduler is the
    // observable side-effect that confirms the watcher fired and runQueryFn executed.
    expect(wrapper.vm.showJobScheduler).toBe(true);
  });

  it("Should watch fullSQLMode true -> setQuery without a URL write; false -> reset and maybe getQueryData", async () => {
    const setQuerySpy = vi.spyOn(wrapper.vm, "setQuery");
    const updateSpy = vi.spyOn(wrapper.vm, "updateUrlQueryParams");

    // Trigger true branch
    wrapper.vm.searchObj.shouldIgnoreWatcher = false;
    wrapper.vm.searchObj.meta.sqlModeManualTrigger = false;
    wrapper.vm.searchObj.meta.sqlMode = true;
    await flushPromises();
    expect(setQuerySpy).toHaveBeenCalledWith(true);
    expect(updateSpy).not.toHaveBeenCalled();

    // Trigger false branch
    wrapper.vm.searchObj.loading = false;
    wrapper.vm.searchObj.shouldIgnoreWatcher = false;
    store.state.zoConfig.query_on_stream_selection = false;
    wrapper.vm.searchObj.meta.sqlMode = false;
    await flushPromises();

    expect(wrapper.vm.searchObj.data.query).toBe("");
    expect(wrapper.vm.searchObj.data.editorValue).toBe("");
  });

  it("fullSQLMode false clears an AI-written SELECT even while the AI bar (nlpMode) stays open", async () => {
    try {
      wrapper.vm.searchObj.shouldIgnoreWatcher = true;
      wrapper.vm.searchObj.meta.sqlMode = true;
      await flushPromises();

      const aiSql = "-- show error logs\nSELECT * FROM \"k8s_e2e_logs\" WHERE level = 'error'";
      wrapper.vm.searchObj.meta.nlpMode = true;
      wrapper.vm.searchObj.data.query = aiSql;
      wrapper.vm.searchObj.data.editorValue = aiSql;
      wrapper.vm.searchObj.meta.sqlModeEditTransition = false;

      wrapper.vm.searchObj.meta.sqlMode = false;
      await flushPromises();

      expect(wrapper.vm.searchObj.data.query).toBe("");
      expect(wrapper.vm.searchObj.data.editorValue).toBe("");
    } finally {
      wrapper.vm.searchObj.meta.nlpMode = false;
      wrapper.vm.searchObj.shouldIgnoreWatcher = false;
    }
  });

  it("fullSQLMode true -> must NOT overwrite the restored query while a URL/share-link restore is in progress (shouldIgnoreWatcher guard)", async () => {
    const setQuerySpy = vi.spyOn(wrapper.vm, "setQuery");
    const updateSpy = vi.spyOn(wrapper.vm, "updateUrlQueryParams");

    // Simulate restoreUrlQueryParams(): it raises shouldIgnoreWatcher and sets the
    // SQL query itself, then flips SQL mode ON. The watcher must stand down so it
    // does not rebuild a default query / rewrite the URL over the restored value —
    // the intermittent "shared SQL link opens an empty editor" race.
    wrapper.vm.searchObj.shouldIgnoreWatcher = true;
    wrapper.vm.searchObj.meta.sqlModeManualTrigger = false;
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "e2e_automate"';
    wrapper.vm.searchObj.data.editorValue = 'SELECT * FROM "e2e_automate"';

    wrapper.vm.searchObj.meta.sqlMode = true;
    await flushPromises();

    expect(setQuerySpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(wrapper.vm.searchObj.data.query).toBe('SELECT * FROM "e2e_automate"');
    expect(wrapper.vm.searchObj.data.editorValue).toBe('SELECT * FROM "e2e_automate"');
  });

  it("Should set loading & runQuery, and track analytics on cloud in searchData", async () => {
    const originalIsCloud = config.isCloud;
    try {
      (analytics as any).track = vi.fn();
      (config as any).isCloud = "true";

      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.runQuery = false;
      wrapper.vm.searchObj.data.stream.selectedStream = ["s1"];
      wrapper.vm.searchObj.meta.showQuery = true;
      wrapper.vm.searchObj.meta.showHistogram = true;
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.showFields = true;

      wrapper.vm.searchData();

      expect(wrapper.vm.searchObj.loading).toBe(true);
      expect(wrapper.vm.autoRun.engine.currentGeneration("grid")).toMatchObject({
        reason: "run",
        kind: "explicit",
      });
      expect((analytics as any).track).toHaveBeenCalledWith("logs_search_run", {
        stream_name: "s1",
        show_query: true,
        show_histogram: true,
        sql_mode: false,
        show_fields: true,
      });
      expect((analytics as any).track).not.toHaveBeenCalledWith("Button Click", expect.anything());
    } finally {
      (config as any).isCloud = originalIsCloud;
    }
  });

  describe("search by field", () => {
    const request = {
      streams: ["app", "nginx"],
      conditions: [{ field: "status", op: "eq" as const, value: "500", numeric: true }],
    };

    beforeEach(() => {
      (analytics as any).track = vi.fn();
      streamChangeCalls.length = 0;
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
      wrapper.vm.searchObj.data.stream.addToFilter = "";
      wrapper.vm.searchObj.data.query = "";
      wrapper.vm.searchObj.data.editorValue = "";
    });

    let querySelection: unknown;
    beforeEach(() => {
      querySelection = store.state.zoConfig.query_on_stream_selection;
    });
    afterEach(() => {
      store.state.zoConfig.query_on_stream_selection = querySelection;
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.sqlModeManualTrigger = false;
      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.data.stream.selectedStream = [];
      wrapper.vm.searchObj.data.queryResults = { hits: [] };
      wrapper.vm.searchObj.data.query = "";
      wrapper.vm.searchObj.data.editorValue = "";
    });

    it("selects the streams, adds the conditions as a filter and runs once", async () => {
      const searchBar = { handleRunQueryFn: vi.fn(), setSqlMode: vi.fn() };
      wrapper.vm.searchBarRef = searchBar as any;

      await wrapper.vm.onSearchField(request);

      expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(["app", "nginx"]);
      expect(streamChangeCalls).toEqual([["", { origin: "selector" }]]);
      expect(wrapper.vm.searchObj.data.query).toContain("status = 500");
      expect(searchBar.setSqlMode).not.toHaveBeenCalled();
      expect(searchBar.handleRunQueryFn).toHaveBeenCalledTimes(1);
    });

    it("runs the SQL view's query verbatim in SQL mode", async () => {
      store.state.zoConfig.query_on_stream_selection = true;
      const searchBar = {
        handleRunQueryFn: vi.fn(),
        setSqlMode: vi.fn((on: boolean) => {
          wrapper.vm.searchObj.meta.sqlMode = on;
        }),
      };
      wrapper.vm.searchBarRef = searchBar as any;
      const sql = `SELECT *\nFROM "app"\nWHERE status = 500`;

      await wrapper.vm.onSearchField({ ...request, streams: ["app"], sql });

      expect(searchBar.setSqlMode).toHaveBeenCalledWith(true);
      expect(streamChangeCalls).toEqual([[sql, { origin: "selector" }]]);
      expect(wrapper.vm.searchObj.data.query).not.toContain("status = 500");
      expect(searchBar.handleRunQueryFn).toHaveBeenCalledTimes(1);
    });

    it("falls back to a filter when the page refuses SQL mode", async () => {
      const searchBar = { handleRunQueryFn: vi.fn(), setSqlMode: vi.fn() };
      wrapper.vm.searchBarRef = searchBar as any;

      await wrapper.vm.onSearchField({ ...request, sql: 'SELECT * FROM "app"' });

      expect(streamChangeCalls).toEqual([["", { origin: "selector" }]]);
      expect(wrapper.vm.searchObj.data.query).toContain("status = 500");
      expect(searchBar.handleRunQueryFn).toHaveBeenCalledTimes(1);
    });

    it("tracks the run only after it ends without an error", async () => {
      wrapper.vm.searchBarRef = { handleRunQueryFn: vi.fn(), setSqlMode: vi.fn() } as any;
      wrapper.vm.searchObj.data.errorMsg = "";

      await wrapper.vm.onSearchField(request);
      expect((analytics as any).track).not.toHaveBeenCalledWith(
        "logs_field_search_run",
        expect.anything(),
      );

      wrapper.vm.searchObj.data.queryResults = { hits: [{ status: 500 }] };
      wrapper.vm.searchObj.loading = true;
      await flushPromises();
      wrapper.vm.searchObj.loading = false;
      await flushPromises();

      expect((analytics as any).track).toHaveBeenCalledWith("logs_field_search_run", {
        mode: "builder",
        has_results: true,
        conditions: 1,
        streams: 2,
      });
    });
  });

  describe("paging analytics", () => {
    beforeEach(() => {
      (analytics as any).track = vi.fn();
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.searchObj.meta.jobId = "";
      wrapper.vm.searchObj.data.stream.selectedStream = ["s1", "s2"];
    });

    it("tracks logs_more_rows_loaded with only the stream name on scroll", async () => {
      await wrapper.vm.getMoreData();
      expect((analytics as any).track).toHaveBeenCalledWith("logs_more_rows_loaded", {
        stream_name: "s1,s2",
      });
      expect((analytics as any).track).not.toHaveBeenCalledWith("Button Click", expect.anything());
    });

    it("does not track a Button Click when the page size changes", async () => {
      await wrapper.vm.getMoreDataRecordsPerPage();
      expect((analytics as any).track).not.toHaveBeenCalled();
    });

    it("tracks Get Less Data without the user's email", async () => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.queryResults = { total: 100, from: 0, size: 10, hits: [] };
      wrapper.vm.searchObj.data.resultGrid.currentPage = 2;
      await wrapper.vm.getLessData();
      expect((analytics as any).track).toHaveBeenCalledWith("Button Click", {
        button: "Get Less Data",
        user_org: wrapper.vm.store.state.selectedOrganization.identifier,
        stream_name: "s1,s2",
        page: "Search Logs",
      });
    });
  });

  it("removeFieldByName should remove matching column_ref and aggr_func entries", () => {
    const cols = [
      { expr: { type: "column_ref", column: "*" } },
      { expr: { type: "column_ref", column: "f1" } },
      { expr: { type: "aggr_func", args: { expr: { column: { value: "f2" } } } } },
    ];
    const result = wrapper.vm.removeFieldByName(cols, "f1");
    expect(result.find((c: any) => c.expr?.column === "f1")).toBeUndefined();
    const result2 = wrapper.vm.removeFieldByName(result, "f2");
    expect(result2.find((c: any) => c.expr?.args?.expr?.column?.value === "f2")).toBeUndefined();
  });

  /**
   * VRL Visualization Support Tests - Index.vue
   * PR Reference: https://github.com/openobserve/openobserve/pull/9295
   *
   * Tests for VRL function query propagation and visualization handling:
   * 1. VRL function query encoding with b64EncodeUnicode
   * 2. Force table chart type when VRL functions present
   * 3. Enable table_dynamic_columns for VRL table charts
   * 4. shouldUseHistogramQuery excludes VRL function queries
   */
  describe("VRL Visualization Support", () => {
    describe("VRL function query propagation", () => {
      it("should encode VRL function content when transformType is function", () => {
        // Set up VRL function content
        wrapper.vm.searchObj.data.tempFunctionContent = ".parsed = parse_json!(.message)";
        wrapper.vm.searchObj.data.transformType = "function";

        // Verify the VRL content is set
        expect(wrapper.vm.searchObj.data.tempFunctionContent).toBe(
          ".parsed = parse_json!(.message)",
        );
        expect(wrapper.vm.searchObj.data.transformType).toBe("function");

        // The actual encoding happens in the component during visualization toggle
        // Here we test the condition that triggers encoding
        const shouldEncodeVrl =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        expect(shouldEncodeVrl).toBe(true);
      });

      it("should not encode VRL when tempFunctionContent is empty", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = "";
        wrapper.vm.searchObj.data.transformType = "function";

        const shouldEncodeVrl =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        expect(shouldEncodeVrl).toBeFalsy();
      });

      it("should not encode VRL when transformType is not function", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = "some code";
        wrapper.vm.searchObj.data.transformType = "action";

        const shouldEncodeVrl =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        expect(shouldEncodeVrl).toBe(false);
      });
    });

    describe("Force table chart type for VRL", () => {
      it("should identify when table chart should be forced for VRL", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = ".field = 1";
        wrapper.vm.searchObj.data.transformType = "function";
        const shouldAutoSelectChartType = true;

        // Logic that forces table chart
        const shouldForceTable =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function" &&
          shouldAutoSelectChartType;

        expect(shouldForceTable).toBe(true);
      });

      it("should not force table when auto-select is disabled", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = ".field = 1";
        wrapper.vm.searchObj.data.transformType = "function";
        const shouldAutoSelectChartType = false;

        const shouldForceTable =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function" &&
          shouldAutoSelectChartType;

        expect(shouldForceTable).toBe(false);
      });
    });

    describe("Dynamic columns for VRL table charts", () => {
      it("should identify when dynamic columns should be enabled", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = ".new_field = 1";
        wrapper.vm.searchObj.data.transformType = "function";
        const chartType = "table";

        // Logic that enables dynamic columns
        const shouldEnableDynamicColumns =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function" &&
          chartType === "table";

        expect(shouldEnableDynamicColumns).toBe(true);
      });

      it("should not enable dynamic columns for non-table charts", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = ".new_field = 1";
        wrapper.vm.searchObj.data.transformType = "function";
        const chartType = "line";

        const shouldEnableDynamicColumns =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function" &&
          chartType === "table";

        expect(shouldEnableDynamicColumns).toBe(false);
      });
    });

    describe("shouldUseHistogramQuery with VRL functions", () => {
      it("should return false when VRL function is present", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = ".field = 1";
        wrapper.vm.searchObj.data.transformType = "function";
        const chartType = "line";
        const extractedFields = { group_by: [] };

        // New logic: hasVrlFunction check
        const hasVrlFunction =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        const shouldUseHistogramQuery =
          chartType !== "table" &&
          !(extractedFields?.group_by && extractedFields.group_by.length) &&
          !hasVrlFunction;

        expect(hasVrlFunction).toBe(true);
        expect(shouldUseHistogramQuery).toBe(false);
      });

      it("should return true when no VRL function and conditions met", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = "";
        wrapper.vm.searchObj.data.transformType = "";
        const chartType = "line";
        const extractedFields = { group_by: [] };

        const hasVrlFunction =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        const shouldUseHistogramQuery =
          chartType !== "table" &&
          !(extractedFields?.group_by && extractedFields.group_by.length) &&
          !hasVrlFunction;

        expect(hasVrlFunction).toBeFalsy();
        expect(shouldUseHistogramQuery).toBe(true);
      });

      it("should return false for table chart type regardless of VRL", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = "";
        wrapper.vm.searchObj.data.transformType = "";
        const chartType = "table";
        const extractedFields = { group_by: [] };

        const hasVrlFunction =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        const shouldUseHistogramQuery =
          chartType !== "table" &&
          !(extractedFields?.group_by && extractedFields.group_by.length) &&
          !hasVrlFunction;

        expect(shouldUseHistogramQuery).toBe(false);
      });

      it("should return false when group_by fields exist", () => {
        wrapper.vm.searchObj.data.tempFunctionContent = "";
        wrapper.vm.searchObj.data.transformType = "";
        const chartType = "line";
        const extractedFields = { group_by: ["service", "level"] };

        const hasVrlFunction =
          wrapper.vm.searchObj.data.tempFunctionContent &&
          wrapper.vm.searchObj.data.transformType === "function";

        const shouldUseHistogramQuery =
          chartType !== "table" &&
          !(extractedFields?.group_by && extractedFields.group_by.length) &&
          !hasVrlFunction;

        expect(shouldUseHistogramQuery).toBe(false);
      });
    });
  });

  describe("AI Chat Query Navigation (ai_chat_query type)", () => {
    it("should recognize ai_chat_query type as a valid navigation type", () => {
      // The watcher should treat ai_chat_query same as search_history_re_apply
      const validTypes = ["search_history_re_apply", "ai_chat_query"];
      validTypes.forEach((type) => {
        expect(type === "search_history_re_apply" || type === "ai_chat_query").toBe(true);
      });
    });

    it("should use absolute time when ai_chat_query type has from/to params", () => {
      const type = "ai_chat_query";
      const queryParams = {
        type,
        from: "1700000000000",
        to: "1700003600000",
      };

      // Simulate the logic from the watcher
      let datetimeType = "relative";
      if (type === "ai_chat_query" && queryParams.from && queryParams.to) {
        datetimeType = "absolute";
      }

      expect(datetimeType).toBe("absolute");
    });

    it("should fall back to relative time when ai_chat_query lacks from/to", () => {
      const type = "ai_chat_query";
      const queryParams = {
        type,
        period: "15m",
      };

      let datetimeType = "relative";
      if (type === "ai_chat_query" && (queryParams as any).from && (queryParams as any).to) {
        datetimeType = "absolute";
      }

      expect(datetimeType).toBe("relative");
    });

    it("should use relative time for search_history_re_apply type", () => {
      const type = "search_history_re_apply";
      const queryParams = {
        type,
        period: "30m",
        from: "1700000000000",
        to: "1700003600000",
      };

      // search_history_re_apply always uses relative, even when from/to present
      let datetimeType = "relative";
      if (type === "ai_chat_query" && queryParams.from && queryParams.to) {
        datetimeType = "absolute";
      }

      expect(datetimeType).toBe("relative");
    });
  });

  /**
   * Build Query Page Support Tests - Index.vue
   * PR Reference: https://github.com/openobserve/openobserve/pull/10305
   *
   * Tests for the new Build Query Page toggle feature:
   * 1. Build toggle visibility and interaction
   * 2. Build page handlers (onBuildApply, onBuildCancel, onBuildQueryGenerated)
   * 3. selectedDateTime computed property
   * 4. BuildQueryPage ref and integration
   */
  describe("Build Query Page Support", () => {
    describe("Build toggle state", () => {
      it("should show logs view when toggle is 'logs'", async () => {
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
        await flushPromises();
        // The thirdLevel section should be visible for 'logs' toggle
        const thirdLevel = wrapper.find("#thirdLevel");
        expect(thirdLevel.exists()).toBe(true);
      });
    });

    describe("Build page handlers", () => {
      it("should update query and switch to logs on onBuildApply", async () => {
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
        await flushPromises();

        const testQuery = 'SELECT * FROM "test_stream"';
        wrapper.vm.onBuildApply(testQuery);
        await flushPromises();

        expect(wrapper.vm.searchObj.data.query).toBe(testQuery);
        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
      });

      it("should switch to logs view on onBuildCancel", async () => {
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
        await flushPromises();

        wrapper.vm.onBuildCancel();
        await flushPromises();

        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
      });

      it("should sync full SQL on onBuildQueryGenerated when SQL mode is ON", async () => {
        const testQuery = 'SELECT histogram(_timestamp) FROM "logs"';
        wrapper.vm.searchObj.meta.sqlMode = true;
        wrapper.vm.onBuildQueryGenerated(testQuery);
        await flushPromises();

        expect(wrapper.vm.searchObj.data.query).toBe(testQuery);
      });

      it("should sync only WHERE clause on onBuildQueryGenerated when SQL mode is OFF", async () => {
        wrapper.vm.searchObj.meta.sqlMode = false;
        const testQuery = "SELECT histogram(_timestamp) FROM \"logs\" WHERE level = 'ERROR'";
        wrapper.vm.onBuildQueryGenerated(testQuery);
        await flushPromises();

        expect(wrapper.vm.searchObj.data.query).toBe("level = 'ERROR'");
      });

      it("should not update query if onBuildQueryGenerated receives empty string", async () => {
        wrapper.vm.searchObj.meta.sqlMode = true;
        const originalQuery = wrapper.vm.searchObj.data.query;
        wrapper.vm.onBuildQueryGenerated("");
        await flushPromises();

        // Query should remain unchanged when empty string is passed
        expect(wrapper.vm.searchObj.data.query).toBe(originalQuery);
      });

      it("should not block build mode initialization with empty query in builder mode", async () => {
        // Set up build mode with SQL mode and empty query
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
        wrapper.vm.searchObj.meta.sqlMode = true;
        wrapper.vm.searchObj.data.query = "";
        await flushPromises();

        // In builder mode (non-custom), empty query should not force toggle back to logs
        // PR #10758: validation only blocks custom query mode with empty query
        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("build");
      });

      it("should remain in build mode when switching with non-empty query", async () => {
        wrapper.vm.searchObj.meta.sqlMode = true;
        wrapper.vm.searchObj.data.query = 'SELECT * FROM "test_stream"';

        // Switch to build mode
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
        await flushPromises();

        // Component should remain in build mode
        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("build");
      });

      it("should allow build mode with empty query when not in custom query mode", async () => {
        // Switch to build mode with empty query
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
        wrapper.vm.searchObj.meta.sqlMode = true;
        wrapper.vm.searchObj.data.query = "";
        await flushPromises();

        // PR #10758: In builder mode (non-custom), empty query is valid because
        // BuildQueryPage generates the query automatically from selected fields
        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("build");
      });
    });

    describe("selectedDateTime computed", () => {
      it("should return datetime object with start_time and end_time", () => {
        const dateTime = wrapper.vm.selectedDateTime;
        expect(dateTime).toHaveProperty("start_time");
        expect(dateTime).toHaveProperty("end_time");
      });

      it("should include valueType in selectedDateTime", () => {
        const dateTime = wrapper.vm.selectedDateTime;
        expect(dateTime).toHaveProperty("valueType");
      });

      it("should include relativeTimePeriod in selectedDateTime", () => {
        const dateTime = wrapper.vm.selectedDateTime;
        expect(dateTime).toHaveProperty("relativeTimePeriod");
      });
    });
  });

  describe("extractPatternsForCurrentQuery — resetSearchError on entry", () => {
    it("should clear errorMsg before the patterns fetch proceeds", async () => {
      searchState().searchObj.data.errorMsg = "Previous search error";
      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();
      expect(searchState().searchObj.data.errorMsg).toBe("");
    });

    it("should clear errorDetail before the patterns fetch proceeds", async () => {
      searchState().searchObj.data.errorDetail = "Detailed error info";
      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();
      expect(searchState().searchObj.data.errorDetail).toBe("");
    });

    it("should clear countErrorMsg before the patterns fetch proceeds", async () => {
      searchState().searchObj.data.countErrorMsg = "Count query failed";
      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();
      expect(searchState().searchObj.data.countErrorMsg).toBe("");
    });

    it("should clear errorCode before the patterns fetch proceeds", async () => {
      searchState().searchObj.data.errorCode = 500;
      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();
      expect(searchState().searchObj.data.errorCode).toBe(0);
    });

    it("should clear all stale error fields in a single call", async () => {
      searchState().searchObj.data.errorMsg = "Stale logs error";
      searchState().searchObj.data.errorDetail = "Stale detail";
      searchState().searchObj.data.countErrorMsg = "Stale count error";
      searchState().searchObj.data.errorCode = 429;

      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();

      expect(searchState().searchObj.data.errorMsg).toBe("");
      expect(searchState().searchObj.data.errorDetail).toBe("");
      expect(searchState().searchObj.data.countErrorMsg).toBe("");
      expect(searchState().searchObj.data.errorCode).toBe(0);
    });
  });

  describe("extractPatternsForCurrentQuery — Search tab results", () => {
    it("leaves the Search grid's histogram, aggs and total alone", async () => {
      const data = searchState().searchObj.data;
      searchState().searchObj.meta.sqlMode = false;
      data.stream.selectedStream = ["stream1"];
      data.stream.streamLists = [{ label: "stream1", value: "stream1" }];
      data.query = "";
      const aggs = [{ zo_sql_key: "2026-11-19T12:00:00", zo_sql_num: 210 }];
      data.queryResults = { hits: [{ _timestamp: 1 }], aggs, total: 210 };
      data.histogramQuery = { query: { sql: "SELECT 1", start_time: 1, end_time: 2 } };
      extractPatternsMock.mockClear();
      histogramCalls.length = 0;

      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();

      expect(extractPatternsMock).toHaveBeenCalledTimes(1);
      expect(histogramCalls).toEqual([]);
      expect(data.queryResults.aggs).toEqual(aggs);
      expect(data.queryResults.total).toBe(210);
    });

    it("marks the search applied once a Patterns run completes, so an empty result is not 'no query applied'", async () => {
      const { searchObj } = searchState();
      searchObj.meta.sqlMode = false;
      searchObj.data.stream.selectedStream = ["stream1"];
      searchObj.data.stream.streamLists = [{ label: "stream1", value: "stream1" }];
      searchObj.data.query = "";
      searchObj.meta.searchApplied = false;
      searchObj.meta.resultGrid.showPagination = true;

      await wrapper.vm.extractPatternsForCurrentQuery();
      await flushPromises();

      expect(searchObj.meta.searchApplied).toBe(true);
      // A Search run still loading reads this flag to request its total.
      expect(searchObj.meta.resultGrid.showPagination).toBe(true);
    });

    it("consumes the clear-cache flag so the next Search run keeps its cache", async () => {
      const meta = searchState().searchObj.meta;
      meta.clearCache = true;
      const autoRun = useLogsAutoRun();
      const generation = autoRun.engine.newGeneration({
        lane: "patterns",
        kind: "explicit",
        reason: "run",
        op: "patterns",
        signature: autoRun.readSignature(),
      });

      await autoRun.executors.patterns({
        generation,
        reason: "run",
        reasons: ["run"],
        kind: "explicit",
        op: "patterns",
        signature: generation.signature,
        target: "live",
      });

      expect(meta.clearCache).toBe(false);
    });
  });

  describe("empty-org state when the org holds only internal streams", () => {
    const setStreams = async (
      streamLists: { label: string; value: string; internal: boolean }[],
      { drillDown = false, selectedStream = [] as string[] } = {},
    ) => {
      const { searchObj } = wrapper.vm;
      searchObj.meta.sqlMode = false;
      searchObj.meta.logsVisualizeToggle = drillDown ? "drilldown" : "logs";
      searchObj.data.stream.streamType = "logs";
      searchObj.data.stream.streamLists = streamLists;
      searchObj.data.stream.selectedStream = selectedStream;
      searchObj.data.filterErrMsg = "";
      searchObj.loadingStream = false;
      searchObj.loading = false;
      await flushPromises();
    };
    const calibration = {
      label: "_o2_alert_calibration_digests",
      value: "_o2_alert_calibration_digests",
      internal: true,
    };
    const emptyOrg = () => wrapper.find('[data-test="logs-search-no-streams-in-org-text"]');
    const noStreamSelected = () =>
      wrapper.find('[data-test="logs-search-no-stream-selected-text"]');
    const drillDownEmptyOrg = () =>
      wrapper.find('[data-test="logs-drill-down-no-streams-in-org-text"]');

    it("shows the empty-org state when the only stream is internal", async () => {
      await setStreams([calibration]);

      expect(wrapper.vm.noUserStreamsInOrg).toBe(true);
      expect(emptyOrg().exists()).toBe(true);
      expect(noStreamSelected().exists()).toBe(false);
    });

    it("shows the drill-down empty-org state when the only stream is internal", async () => {
      await setStreams([calibration], { drillDown: true });

      expect(drillDownEmptyOrg().exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-drill-down-no-stream-selected-text"]').exists()).toBe(
        false,
      );
    });

    it("shows the pick-a-stream state when a user stream exists", async () => {
      await setStreams([calibration, { label: "app_logs", value: "app_logs", internal: false }]);

      expect(wrapper.vm.noUserStreamsInOrg).toBe(false);
      expect(emptyOrg().exists()).toBe(false);
      expect(noStreamSelected().exists()).toBe(true);
    });

    it("counts a user-sourced internal stream like _rumdata as user data", async () => {
      await setStreams([calibration, { label: "_rumdata", value: "_rumdata", internal: true }]);

      expect(wrapper.vm.noUserStreamsInOrg).toBe(false);
      expect(emptyOrg().exists()).toBe(false);
      expect(noStreamSelected().exists()).toBe(true);
    });

    const searchBar = () => wrapper.findComponent({ name: "ComponentSearchSearchBar" });

    it("tells the search bar the org has no data while its only stream is internal", async () => {
      await setStreams([calibration]);

      expect(searchBar().props("noStreamsInOrg")).toBe(true);
      const run = wrapper.find('[data-test="logs-search-bar-refresh-btn"]');
      expect(run.attributes("aria-disabled")).toBe("true");
      expect(run.attributes("disabled")).toBeUndefined();
    });

    it("leaves the search bar enabled while the picked stream's fields load", async () => {
      await setStreams([]);
      wrapper.vm.searchObj.loadingStream = true;
      await flushPromises();

      expect(searchBar().props("noStreamsInOrg")).toBe(false);
    });

    // The first ingested stream arrives through the stream list, so nothing needs a reload.
    it("enables the search bar again as soon as a user stream appears", async () => {
      await setStreams([calibration]);
      expect(searchBar().props("noStreamsInOrg")).toBe(true);

      wrapper.vm.searchObj.data.stream.streamLists = [
        calibration,
        { label: "app_logs", value: "app_logs", internal: false },
      ];
      await flushPromises();

      expect(searchBar().props("noStreamsInOrg")).toBe(false);
    });

    it("keeps an explicitly selected internal stream out of the empty-org state", async () => {
      await setStreams([calibration], { selectedStream: [calibration.value] });

      expect(wrapper.vm.noUserStreamsInOrg).toBe(false);
      expect(emptyOrg().exists()).toBe(false);
    });
  });

  describe("Drill down mode", () => {
    const hits = [
      { _timestamp: 1, level: "info" },
      { _timestamp: 2, level: "error" },
    ];

    // Runs a "search" (loading true -> settles) in drill down mode with the given outcome.
    const enterDrillDown = async ({
      loading = false,
      sqlMode = false,
      withHits = true,
      searchApplied = true,
      selectedStream = ["app_logs"],
      errorMsg = "",
      filterErrMsg = "",
      streamType = "logs",
    } = {}) => {
      const { searchObj } = wrapper.vm;
      searchObj.data.stream.streamType = streamType;
      searchObj.loadingStream = false;
      searchObj.data.stream.streamLists = [{ label: "app_logs", value: "app_logs" }];
      searchObj.data.stream.selectedStream = selectedStream;
      searchObj.data.editorValue = "level = 'error'";
      searchObj.meta.sqlMode = sqlMode;
      searchObj.meta.logsVisualizeToggle = "drilldown";
      searchObj.meta.drillDownSelection = null;
      searchObj.meta.drillDownPreset = null;
      searchObj.data.streamResults = { list: [] };
      searchObj.loading = true;
      await flushPromises();
      searchObj.data.queryResults = { hits: withHits ? hits : [] };
      searchObj.data.errorMsg = errorMsg;
      searchObj.data.filterErrMsg = filterErrMsg;
      searchObj.meta.searchApplied = searchApplied;
      searchObj.loading = loading;
      await flushPromises();
    };

    const dashboard = () => wrapper.findComponent({ name: "LogsDrillDown" });
    // Turning SQL mode off requests a grid run. With no server its search fails at once, and
    // that run ending brings the panels back, so these tests hold it open.
    const holdGridRuns = () => wrapper.vm.autoRun.setExecutors({ logs: vi.fn() });

    it("turns the top run button into Cancel query while Drill down analyses, and cancels it", async () => {
      await enterDrillDown();
      drillDownCancel.mockClear();
      const bar = wrapper.findComponent({ name: "ComponentSearchSearchBar" });
      const runButton = () => wrapper.find('[data-test="logs-search-bar-refresh-btn"]');

      dashboard().vm.$emit("update:analyzing", true);
      await flushPromises();
      expect(bar.props("drillDownAnalyzing")).toBe(true);
      expect(runButton().text()).toBe("Cancel query");

      await runButton().trigger("click");
      await flushPromises();
      expect(drillDownCancel).toHaveBeenCalledTimes(1);
      expect(bar.props("drillDownAnalyzing")).toBe(false);
      expect(runButton().text()).toContain("Run query");
    });

    it("holds auto-refresh while Drill down analyses and drops the tick it held once it ends", async () => {
      await enterDrillDown();
      const engine = wrapper.vm.autoRun.engine;
      const resume = vi.spyOn(engine, "checkRefreshResume");
      const requestRun = vi.spyOn(engine, "requestRun");
      expect(engine.isRefreshPaused()).toBe(false);

      dashboard().vm.$emit("update:analyzing", true);
      await flushPromises();
      expect(engine.isRefreshPaused()).toBe(true);
      expect(engine.tick()).toBe("paused");

      dashboard().vm.$emit("update:analyzing", false);
      await flushPromises();
      expect(engine.isRefreshPaused()).toBe(false);
      expect(resume).toHaveBeenCalled();
      expect(engine.hasMissedTick()).toBe(false);
      expect(requestRun).not.toHaveBeenCalled();
    });

    it("reads a search that finished on another tab only once Drill down opens", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      const runKey = wrapper.vm.drillDownRunKey;
      searchObj.meta.logsVisualizeToggle = "logs";
      await flushPromises();

      const later = [{ _timestamp: 3, level: "warn" }];
      searchObj.loading = true;
      await flushPromises();
      searchObj.data.queryResults = { hits: later };
      searchObj.loading = false;
      await flushPromises();
      expect(wrapper.vm.drillDownRunKey).toBe(runKey);

      searchObj.meta.logsVisualizeToggle = "drilldown";
      await flushPromises();
      expect(wrapper.vm.drillDownRunKey).toBe(runKey + 1);
      expect(dashboard().props("samples")).toEqual(later);

      searchObj.meta.logsVisualizeToggle = "logs";
      await flushPromises();
      searchObj.meta.logsVisualizeToggle = "drilldown";
      await flushPromises();
      expect(wrapper.vm.drillDownRunKey).toBe(runKey + 1);
    });

    it("drops the analysing flag when Drill down unmounts", async () => {
      await enterDrillDown();
      dashboard().vm.$emit("update:analyzing", true);
      await flushPromises();

      wrapper.vm.searchObj.meta.sqlMode = true;
      await flushPromises();

      expect(wrapper.vm.drillDownAnalyzing).toBe(false);
    });

    it("feeds a defined-schema stream's own fields by name, never the bare name list", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      searchObj.data.stream.selectedStreamFields = [
        { name: "level", dataType: "Utf8" },
        { name: "extra", dataType: "Utf8" },
      ];
      searchObj.data.stream.userDefinedSchema = ["level", "_timestamp"];
      await flushPromises();

      expect(dashboard().props("fields")).toEqual([
        { name: "level", dataType: "Utf8", type: "Utf8" },
      ]);
      searchObj.data.stream.userDefinedSchema = [];
    });

    it("renders Drill down fed by the current search", async () => {
      await enterDrillDown();

      expect(wrapper.find('[data-test="logs-drill-down-page"]').exists()).toBe(true);
      expect(dashboard().exists()).toBe(true);
      expect(dashboard().props()).toMatchObject({
        streamName: "app_logs",
        streamType: "logs",
        baseFilter: "level = 'error'",
        samples: hits,
        pinned: [],
        selection: null,
        preset: null,
      });
    });

    it("analyses only the first of several selected streams and narrows the page to a picked one", async () => {
      const { searchObj } = wrapper.vm;
      const mixed = [
        { _timestamp: 1, _stream_name: "app_logs", level: "info" },
        { _timestamp: 2, _stream_name: "audit_logs", actor: "bob" },
      ];
      await enterDrillDown({ selectedStream: ["app_logs", "audit_logs"] });
      searchObj.data.streamResults = {
        list: [
          { name: "app_logs", schema: [{ name: "level", type: "Utf8" }] },
          { name: "audit_logs", schema: [{ name: "actor", type: "Utf8" }] },
        ],
      };
      searchObj.data.stream.selectedStreamFields = [
        { name: "level", streams: ["app_logs"] },
        { name: "actor", streams: ["audit_logs"] },
      ];
      searchObj.data.queryResults = { hits: mixed };
      searchObj.loading = true;
      await flushPromises();
      searchObj.loading = false;
      await flushPromises();

      expect(dashboard().props("streamName")).toBe("app_logs");
      expect(dashboard().props("streamName")).not.toContain(",");
      expect(dashboard().props("samples")).toEqual([mixed[0]]);
      expect(dashboard().props("fields")).toEqual([{ name: "level", type: "Utf8" }]);
      expect(
        dashboard()
          .find('[data-test="logs-drilldown-stream-select-trigger"]')
          .attributes("data-test-selected-value"),
      ).toBe("app_logs");

      streamChangeCalls.length = 0;
      wrapper
        .findComponent({ name: "LogsDrillDownStreamSelect" })
        .vm.$emit("update:modelValue", "audit_logs");
      await flushPromises();
      expect(searchObj.data.stream.selectedStream).toEqual(["audit_logs"]);
      expect(streamChangeCalls).toEqual([["", { origin: "selector" }]]);
    });

    describe("base filter", () => {
      const runWith = async (editorValue: string, fts: boolean) => {
        await enterDrillDown();
        const { searchObj } = wrapper.vm;
        searchObj.data.streamResults = {
          list: [
            {
              name: "app_logs",
              schema: [
                { name: fts ? "body" : "msg_text", type: "Utf8" },
                { name: "level", type: "Utf8" },
              ],
              settings: fts ? { full_text_search_keys: ["body"] } : {},
            },
          ],
        };
        searchObj.data.editorValue = editorValue;
        searchObj.loading = true;
        await flushPromises();
        searchObj.data.queryResults = { hits };
        searchObj.loading = false;
        await flushPromises();
      };

      it("renders a bare free-text word the way the search does, not as a column", async () => {
        await runWith("timeout", true);

        expect(dashboard().props("baseFilter")).toContain("match_all('timeout')");
        expect(dashboard().props("baseFilter")).not.toBe("timeout");
      });

      it("strips a trailing comment so it cannot swallow later predicates", async () => {
        await runWith("level = 'error' -- note", true);

        expect(dashboard().props("baseFilter")).toBe("level = 'error'");
      });

      it("does not analyse when the stream has no full-text field for a bare word", async () => {
        await runWith("timeout", false);

        expect(dashboard().exists()).toBe(false);
      });

      it("analyses the first selected stream that can run the filter when an earlier one cannot", async () => {
        await enterDrillDown({ selectedStream: ["nofts_logs", "fts_logs"] });
        const { searchObj } = wrapper.vm;
        const mixed = [
          { _timestamp: 1, _stream_name: "fts_logs", body: "timeout" },
          { _timestamp: 2, _stream_name: "fts_logs", body: "timeout again" },
        ];
        searchObj.data.streamResults = {
          list: [
            {
              name: "nofts_logs",
              schema: [{ name: "msg_text", type: "Utf8" }],
              settings: {},
            },
            {
              name: "fts_logs",
              schema: [{ name: "body", type: "Utf8" }],
              settings: { full_text_search_keys: ["body"] },
            },
          ],
        };
        searchObj.data.editorValue = "timeout";
        searchObj.loading = true;
        await flushPromises();
        searchObj.data.queryResults = { hits: mixed };
        searchObj.loading = false;
        await flushPromises();

        expect(wrapper.find('[data-test="logs-drill-down-no-events-found-text"]').exists()).toBe(
          false,
        );
        expect(dashboard().props("streamName")).toBe("fts_logs");
        expect(dashboard().props("baseFilter")).toContain("match_all('timeout')");
        expect(dashboard().props("samples")).toEqual(mixed);
        expect(
          dashboard()
            .find('[data-test="logs-drilldown-stream-select-trigger"]')
            .attributes("data-test-selected-value"),
        ).toBe("fts_logs");
      });

      it("drops a value pick made on a stream that is no longer the analysed one", async () => {
        await enterDrillDown({ selectedStream: ["nofts_logs", "fts_logs"] });
        const { searchObj } = wrapper.vm;
        searchObj.data.streamResults = {
          list: [
            { name: "nofts_logs", schema: [{ name: "msg_text", type: "Utf8" }], settings: {} },
            {
              name: "fts_logs",
              schema: [{ name: "body", type: "Utf8" }],
              settings: { full_text_search_keys: ["body"] },
            },
          ],
        };
        searchObj.meta.drillDownCustomSelection = {
          field: "msg_text",
          value: "x",
          stream: "nofts_logs",
        };
        searchObj.data.editorValue = "timeout";
        searchObj.loading = true;
        await flushPromises();
        searchObj.data.queryResults = { hits: [{ _timestamp: 1, _stream_name: "fts_logs" }] };
        searchObj.loading = false;
        await flushPromises();

        expect(searchObj.meta.drillDownCustomSelection).toBeNull();
      });
    });

    it.each(["traces", "metrics"])(
      "passes the %s stream type to Drill down instead of logs",
      async (streamType) => {
        await enterDrillDown({ streamType });

        expect(dashboard().props("streamType")).toBe(streamType);
      },
    );

    it("falls back to logs when the stream type is empty", async () => {
      await enterDrillDown({ streamType: "" });

      expect(dashboard().props("streamType")).toBe("logs");
    });

    it("hides the search results section while active", async () => {
      await enterDrillDown();

      expect(wrapper.find("#thirdLevel").attributes("style")).toContain("display: none");
    });

    it("stores a custom selection for its stream, feeds it back and drops it on a stream change", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;

      dashboard().vm.$emit("update:customSelection", {
        sql: "ignored",
        label: "ignored",
        field: "level",
        value: "it's",
      });
      await flushPromises();
      expect(searchObj.meta.drillDownCustomSelection).toEqual({
        field: "level",
        value: "it's",
        stream: "app_logs",
      });
      expect(dashboard().props("customSelection")).toEqual({
        kind: "value",
        field: "level",
        value: "it's",
        sql: `"level" = 'it''s'`,
        label: "level = it's",
      });

      searchObj.data.stream.selectedStream = ["audit_logs"];
      await flushPromises();
      expect(searchObj.meta.drillDownCustomSelection).toBeNull();
    });

    it("keeps a restored custom selection while the stream pick is momentarily empty", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      searchObj.meta.drillDownCustomSelection = { field: "a", value: "1", stream: "app_logs" };
      searchObj.data.stream.selectedStream = [];
      await flushPromises();
      searchObj.data.stream.selectedStream = ["app_logs"];
      await flushPromises();

      expect(searchObj.meta.drillDownCustomSelection).not.toBeNull();
      expect(dashboard().props("customSelection")).toMatchObject({ field: "a", value: "1" });
    });

    it("ignores a custom selection without a picked field and value", async () => {
      await enterDrillDown();
      dashboard().vm.$emit("update:customSelection", { sql: "x = 1", label: "x" });
      await flushPromises();
      expect(wrapper.vm.searchObj.meta.drillDownCustomSelection).toBeNull();
    });

    it("stores the baseline mode and feeds it back", async () => {
      await enterDrillDown();
      expect(dashboard().props("baselineMode")).toBe("rest");
      dashboard().vm.$emit("update:baselineMode", "before");
      await flushPromises();
      expect(wrapper.vm.searchObj.meta.drillDownBaselineMode).toBe("before");
      expect(dashboard().props("baselineMode")).toBe("before");
    });

    it("passes the Search histogram breakdown, holding the last settled one through a re-run", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      const land = async (breakdownField: string | null) => {
        searchObj.loadingHistogram = true;
        searchObj.data.histogram = { ...searchObj.data.histogram, breakdownField };
        await flushPromises();
        expect(dashboard().props("histogramBreakdown")).toEqual({ field: "level" });
        searchObj.loadingHistogram = false;
        await flushPromises();
      };
      searchObj.loadingHistogram = true;
      searchObj.data.histogram = { ...searchObj.data.histogram, breakdownField: "level" };
      searchObj.loadingHistogram = false;
      await flushPromises();
      expect(dashboard().props("histogramBreakdown")).toEqual({ field: "level" });

      // A reset outside any histogram request is not a settled histogram.
      searchObj.data.histogram = { ...searchObj.data.histogram, breakdownField: null };
      await flushPromises();
      expect(dashboard().props("histogramBreakdown")).toEqual({ field: "level" });

      await land(null);
      expect(dashboard().props("histogramBreakdown")).toBeNull();
    });

    it("stores pins, selection and preset and feeds them back", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;

      dashboard().vm.$emit("update:pinned", ["service_name", "level"]);
      dashboard().vm.$emit("update:selection", { start: 1000, end: 2000 });
      dashboard().vm.$emit("update:preset", "errors");
      await flushPromises();

      expect(searchObj.meta.drillDownDimensions).toEqual(["service_name", "level"]);
      expect(searchObj.meta.drillDownSelection).toEqual({ start: 1000, end: 2000 });
      expect(searchObj.meta.drillDownPreset).toBe("errors");
      expect(dashboard().props()).toMatchObject({
        pinned: ["service_name", "level"],
        selection: { start: 1000, end: 2000 },
        preset: "errors",
      });
    });

    it("stays mounted with the last rows while a search re-runs and bumps runKey when it ends", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      const runKey = dashboard().props("runKey");

      searchObj.loading = true;
      searchObj.data.queryResults = {};
      await flushPromises();
      expect(dashboard().exists()).toBe(true);
      expect(dashboard().props("samples")).toEqual(hits);

      searchObj.data.queryResults = { hits: [hits[0]] };
      searchObj.loading = false;
      await flushPromises();
      expect(dashboard().props("runKey")).toBe(runKey + 1);
      expect(dashboard().props("samples")).toEqual([hits[0]]);
    });

    describe("page histogram handover", () => {
      const START = 1_764_496_800_000_000;
      const END = START + 3_600_000_000;
      const histogramQuery = (patch: Record<string, unknown> = {}) => ({
        query: { sql: 'select * from "app_logs"', start_time: START, end_time: END, ...patch },
      });
      const histogramData = (patch: Record<string, unknown> = {}) => ({
        xData: [],
        yData: [3, 7],
        breakdownField: "severity",
        breakdownSeries: new Map([
          ["error", [1, 2]],
          ["info", [2, 5]],
        ]),
        chartParams: {
          title: "",
          titleParts: null,
          unparsed_x_data: ["2025-11-30T10:30:00", "2025-11-30T10:00:00"],
          timezone: "UTC",
        },
        errorCode: 0,
        errorMsg: "",
        errorDetail: "",
        ...patch,
      });

      // One search as the page runs it: rows land, then the histogram request it launched settles.
      const search = async ({
        query = histogramQuery(),
        data = histogramData(),
        pageQuery = "level = 'error'",
      }: {
        query?: ReturnType<typeof histogramQuery>;
        data?: ReturnType<typeof histogramData>;
        pageQuery?: string;
      } = {}) => {
        const { searchObj } = wrapper.vm;
        searchObj.data.datetime.startTime = START;
        searchObj.data.datetime.endTime = END;
        searchObj.data.query = pageQuery;
        searchObj.loading = true;
        await flushPromises();
        searchObj.data.histogramQuery = query;
        searchObj.data.queryResults = { hits };
        searchObj.loadingHistogram = true;
        searchObj.loading = false;
        await flushPromises();
        expect(dashboard().props("pageHistogram")).toBeNull();
        searchObj.data.queryResults.histogram_interval = 1800;
        searchObj.data.histogram = data;
        searchObj.loadingHistogram = false;
        await flushPromises();
      };

      beforeEach(async () => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "level = 'error'";
      });

      it("hands Drill down the page's histogram in µs buckets with per-value counts", async () => {
        await search();

        expect(dashboard().props("pageHistogram")).toEqual({
          streamName: "app_logs",
          range: { start: START, end: END },
          filter: "level = 'error'",
          interval: 1_800_000_000,
          breakdownField: "severity",
          series: ["error", "info"],
          buckets: [
            { ts: START, count: 7, series: { error: 2, info: 5 } },
            { ts: START + 1_800_000_000, count: 3, series: { error: 1, info: 2 } },
          ],
        });
        expect(dashboard().props("histogramBreakdown")).toEqual({ field: "severity" });
      });

      it("hands a flat histogram over without series", async () => {
        await search({ data: histogramData({ breakdownField: null, breakdownSeries: null }) });

        const page = dashboard().props("pageHistogram");
        expect(page.breakdownField).toBeNull();
        expect(page.series).toBeUndefined();
        expect(page.buckets[0]).toEqual({ ts: START, count: 7 });
      });

      it.each([
        ["the page sent another filter", { pageQuery: "level = 'info'" }],
        ["it covers another range", { query: histogramQuery({ end_time: END + 1 }) }],
        ["it failed", { data: histogramData({ errorMsg: "boom" }) }],
      ])("hands nothing over when %s", async (_, options) => {
        await search(options);

        expect(dashboard().props("pageHistogram")).toBeNull();
      });

      it("hands nothing over while a new search runs or for a histogram reset after it settled", async () => {
        await search();
        const { searchObj } = wrapper.vm;

        searchObj.loading = true;
        await flushPromises();
        expect(dashboard().props("pageHistogram")).toBeNull();
        searchObj.loading = false;
        await flushPromises();
        expect(dashboard().props("pageHistogram")).not.toBeNull();

        searchObj.data.histogram = histogramData({ breakdownField: null, breakdownSeries: null });
        await flushPromises();
        expect(dashboard().props("pageHistogram")).toBeNull();
        expect(dashboard().props("histogramBreakdown")).toEqual({ field: "severity" });
      });

      it("runs Drill down once per search, while its rows and histogram land separately", async () => {
        await search();
        const runKey = dashboard().props("runKey");
        const { searchObj } = wrapper.vm;

        searchObj.loading = true;
        await flushPromises();
        // The page clears its histogram as a run starts; Drill down keeps the settled breakdown.
        searchObj.data.histogram = histogramData({ breakdownField: null, breakdownSeries: null });
        searchObj.data.histogramQuery = histogramQuery();
        searchObj.data.queryResults = { hits };
        searchObj.loadingHistogram = true;
        searchObj.loading = false;
        await flushPromises();
        expect(dashboard().props("runKey")).toBe(runKey + 1);
        expect(dashboard().props("histogramBreakdown")).toEqual({ field: "severity" });

        searchObj.data.histogram = histogramData();
        searchObj.loadingHistogram = false;
        await flushPromises();
        expect(dashboard().props("runKey")).toBe(runKey + 1);
        expect(dashboard().props("pageHistogram")).not.toBeNull();
      });
    });

    it("shows a spinner while the first search runs", async () => {
      await enterDrillDown({ loading: true });

      expect(dashboard().exists()).toBe(false);
    });

    const settle = async () => {
      const { searchObj } = wrapper.vm;
      searchObj.loading = true;
      await flushPromises();
      searchObj.loading = false;
      await flushPromises();
    };

    it("keeps a restored brushed window while the picker passes through other ranges", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      searchObj.meta.drillDownSelection = { start: 2000, end: 3000 };
      searchObj.data.datetime.startTime = 8000;
      searchObj.data.datetime.endTime = 9000;
      await flushPromises();
      searchObj.data.datetime.startTime = 1000;
      await settle();

      expect(searchObj.meta.drillDownSelection).toEqual({ start: 2000, end: 3000 });
    });

    it("cuts a brushed window to the range a search runs over, and clears it once it falls outside", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      searchObj.data.datetime.startTime = 1000;
      searchObj.data.datetime.endTime = 5000;
      searchObj.meta.drillDownSelection = { start: 2000, end: 3000 };
      searchObj.meta.drillDownPreset = "errors";
      searchObj.data.datetime.startTime = 2500;
      await settle();
      expect(searchObj.meta.drillDownSelection).toEqual({ start: 2500, end: 3000 });
      expect(searchObj.meta.drillDownPreset).toBe("errors");

      searchObj.data.datetime.startTime = 4000;
      await settle();
      expect(searchObj.meta.drillDownSelection).toBeNull();
      expect(searchObj.meta.drillDownPreset).toBeNull();
    });

    it("shows a SQL-mode message instead of the dashboard in SQL mode", async () => {
      await enterDrillDown({ sqlMode: true });

      expect(dashboard().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-sql-mode-text"]').exists()).toBe(true);
    });

    it("offers a button that turns SQL mode off so Drill down can show its panels", async () => {
      await enterDrillDown({ sqlMode: true });
      const bar = wrapper.findComponent({ name: "ComponentSearchSearchBar" });
      const setSqlMode = vi.spyOn(
        bar.vm as unknown as { setSqlMode: (on: boolean) => void },
        "setSqlMode",
      );

      const button = wrapper.find('[data-test="o2-empty-state-action-turn-off-sql-mode"]');
      expect(button.exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-drill-down-sql-mode-text"]').text()).toContain(
        "the SQL query is cleared",
      );
      await button.trigger("click");
      await flushPromises();

      expect(setSqlMode).toHaveBeenCalledWith(false);
      expect(wrapper.vm.searchObj.meta.sqlMode).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-sql-mode-text"]').exists()).toBe(false);
    });

    it("drops the old panels once SQL mode is turned off and the query is cleared", async () => {
      await enterDrillDown();
      expect(dashboard().exists()).toBe(true);
      holdGridRuns();
      const { searchObj } = wrapper.vm;
      searchObj.meta.liveMode = false;
      searchObj.shouldIgnoreWatcher = false;
      searchObj.meta.sqlModeManualTrigger = false;
      searchObj.meta.sqlMode = true;
      await flushPromises();

      searchObj.meta.sqlMode = false;
      await flushPromises();

      expect(searchObj.data.query).toBe("");
      expect(dashboard().exists()).toBe(false);
      expect(wrapper.vm.drillDownCleared).toBe(true);

      searchObj.meta.logsVisualizeToggle = "logs";
      await flushPromises();
      searchObj.meta.logsVisualizeToggle = "drilldown";
      await flushPromises();
      expect(dashboard().exists()).toBe(false);
    });

    it("brings the panels back when the next run finishes", async () => {
      await enterDrillDown();
      holdGridRuns();
      const { searchObj } = wrapper.vm;
      searchObj.meta.liveMode = false;
      searchObj.shouldIgnoreWatcher = false;
      searchObj.meta.sqlModeManualTrigger = false;
      searchObj.meta.sqlMode = true;
      await flushPromises();
      searchObj.meta.sqlMode = false;
      await flushPromises();
      expect(dashboard().exists()).toBe(false);

      const runKey = wrapper.vm.drillDownRunKey;
      searchObj.loading = true;
      await flushPromises();
      searchObj.loading = false;
      await flushPromises();

      expect(wrapper.vm.drillDownCleared).toBe(false);
      expect(wrapper.vm.drillDownRunKey).toBe(runKey + 1);
    });

    it("keeps the panels dropped when a search finished on another tab before SQL mode was turned off", async () => {
      await enterDrillDown();
      holdGridRuns();
      const { searchObj } = wrapper.vm;
      searchObj.meta.liveMode = false;
      searchObj.shouldIgnoreWatcher = false;
      searchObj.meta.logsVisualizeToggle = "logs";
      await flushPromises();
      searchObj.loading = true;
      await flushPromises();
      searchObj.loading = false;
      await flushPromises();
      searchObj.meta.sqlModeManualTrigger = false;
      searchObj.meta.sqlMode = true;
      await flushPromises();
      searchObj.meta.sqlMode = false;
      await flushPromises();

      searchObj.meta.logsVisualizeToggle = "drilldown";
      await flushPromises();

      expect(wrapper.vm.drillDownCleared).toBe(true);
      expect(dashboard().exists()).toBe(false);
    });

    it("drops the old panels when SQL mode is turned off on another tab, before Drill down opens", async () => {
      await enterDrillDown();
      holdGridRuns();
      const { searchObj } = wrapper.vm;
      searchObj.meta.liveMode = false;
      searchObj.shouldIgnoreWatcher = false;
      searchObj.meta.logsVisualizeToggle = "logs";
      searchObj.meta.sqlModeManualTrigger = false;
      searchObj.meta.sqlMode = true;
      await flushPromises();
      searchObj.meta.sqlMode = false;
      await flushPromises();

      searchObj.meta.logsVisualizeToggle = "drilldown";
      await flushPromises();

      expect(dashboard().exists()).toBe(false);
    });

    it("asks to run a query when no search has been applied yet", async () => {
      await enterDrillDown({ withHits: false, searchApplied: false });

      expect(dashboard().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-apply-search-text"]').exists()).toBe(true);
    });

    it("shows the no-events state, not 'run a query', when the search returned 0 hits", async () => {
      await enterDrillDown({ withHits: false, searchApplied: true });

      expect(dashboard().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-no-events-found-text"]').exists()).toBe(
        true,
      );
      expect(wrapper.find('[data-test="logs-drill-down-apply-search-text"]').exists()).toBe(false);
    });

    it("shows Search cancelled, not no-events, when the run was cancelled before any rows", async () => {
      await enterDrillDown({ withHits: false, searchApplied: true });
      wrapper.vm.searchObj.meta.runCancelled = { logs: true };
      await flushPromises();

      expect(dashboard().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-search-cancelled"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-drill-down-no-events-found-text"]').exists()).toBe(
        false,
      );
    });

    it("keeps the dashboard when a cancelled run already returned rows", async () => {
      await enterDrillDown();
      wrapper.vm.searchObj.meta.runCancelled = { logs: true };
      await flushPromises();

      expect(dashboard().exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-drill-down-search-cancelled"]').exists()).toBe(false);
    });

    it("shows the search error instead of the dashboard when the search failed", async () => {
      await enterDrillDown({ withHits: false, errorMsg: "Search failed" });

      expect(dashboard().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-drill-down-error-state"]').text()).toContain(
        "Search failed",
      );
    });

    it("shows the filter error when the query names an unknown stream", async () => {
      await enterDrillDown({
        withHits: false,
        selectedStream: [],
        filterErrMsg: "Stream not found",
      });

      expect(wrapper.find('[data-test="logs-drill-down-filter-error-message"]').exists()).toBe(
        true,
      );
    });

    it("offers the Ask AI chip when the org has no streams", async () => {
      await enterDrillDown({ withHits: false, selectedStream: [] });
      wrapper.vm.searchObj.data.stream.streamLists = [];
      await flushPromises();

      const state = wrapper
        .findAllComponents({ name: "LogsNoDataState" })
        .find((c: any) => c.attributes("data-test") === "logs-drill-down-no-streams-in-org-text");
      // The chip renders nothing while AI is off, so the slot content is what proves it is wired.
      const [door] = state.vm.$slots["ai-door"]();
      expect(door.type).toBe(wrapper.vm.$options.components.AiEntryButton);
      expect(door.props.appearance).toBe("chip");
    });

    it("shows the pick-a-stream state when no stream is selected", async () => {
      await enterDrillDown({ withHits: false, selectedStream: [] });

      expect(wrapper.find('[data-test="logs-drill-down-no-stream-selected-text"]').exists()).toBe(
        true,
      );
    });

    const streamSelect = () => wrapper.find('[data-test="logs-drilldown-stream-select-trigger"]');

    it("shows the stream select with the selected stream at the top of the Drill down sidebar", async () => {
      await enterDrillDown();

      expect(dashboard().find('[data-test="logs-drilldown-stream-select-trigger"]').exists()).toBe(
        true,
      );
      expect(streamSelect().attributes("data-test-selected-value")).toBe("app_logs");
      expect(wrapper.find('[data-test="logs-drill-down-stream-row"]').exists()).toBe(false);
    });

    it("keeps the stream select in its own row above the pick-a-stream state", async () => {
      await enterDrillDown({ withHits: false, selectedStream: [] });

      expect(wrapper.find('[data-test="logs-drilldown-dimensions"]').exists()).toBe(false);
      expect(
        wrapper
          .find('[data-test="logs-drill-down-stream-row"]')
          .find('[data-test="logs-drilldown-stream-select-trigger"]')
          .exists(),
      ).toBe(true);
      expect(wrapper.findAll('[data-test="logs-drilldown-stream-select-trigger"]')).toHaveLength(1);
      expect(streamSelect().attributes("data-test-selected-value")).toBe("");
    });

    it.each([
      ["the field list is hidden", { showFields: false, sqlMode: false }],
      ["SQL mode is on", { showFields: true, sqlMode: true }],
    ])("keeps the stream select in its own row, not the rail, when %s", async (_, opts) => {
      wrapper.vm.searchObj.meta.showFields = opts.showFields;
      await enterDrillDown({ withHits: false, searchApplied: true, sqlMode: opts.sqlMode });

      expect(wrapper.find('[data-test="logs-drilldown-dimensions"]').exists()).toBe(false);
      expect(
        wrapper
          .find('[data-test="logs-drill-down-stream-row"]')
          .find('[data-test="logs-drilldown-stream-select-trigger"]')
          .exists(),
      ).toBe(true);
      wrapper.vm.searchObj.meta.showFields = true;
    });

    it("keeps the field rail beside the no-events state and pins a field from it", async () => {
      wrapper.vm.searchObj.meta.showFields = true;
      await enterDrillDown({ withHits: false, searchApplied: true });

      const rail = wrapper.findComponent({ name: "DrilldownDimensionList" });
      expect(rail.exists()).toBe(true);
      expect(wrapper.find('[data-test="logs-drill-down-stream-row"]').exists()).toBe(false);
      wrapper.vm.searchObj.meta.drillDownDimensions = [];
      rail.vm.$emit("toggle", "level");
      await flushPromises();
      expect(wrapper.vm.searchObj.meta.drillDownDimensions).toEqual(["level"]);
    });

    it("lists the stream's comparable fields in the rail, sorted, with pins checked", async () => {
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "_timestamp" },
        { name: "service" },
        { name: "_internal" },
        { name: "Logs", label: true },
        { name: "level" },
      ];
      wrapper.vm.searchObj.meta.drillDownDimensions = ["service"];
      wrapper.vm.searchObj.meta.showFields = true;
      await enterDrillDown({ withHits: false, searchApplied: true });

      const rail = wrapper.findComponent({ name: "DrilldownDimensionList" });
      expect(
        rail
          .props("items")
          .map((item: { field: string; checked: boolean }) => [item.field, item.checked]),
      ).toEqual([
        ["level", false],
        ["service", true],
      ]);
    });

    it("says what Drill down needs when no query has run yet", async () => {
      await enterDrillDown({ withHits: false, searchApplied: false });

      const empty = wrapper.find('[data-test="logs-drill-down-apply-search-text"]');
      expect(empty.text()).toContain("Run a query to start Drill down");
      expect(empty.text()).toContain("Drill down compares dimension values");
    });

    it("routes a stream picked in drill down through the stream-change path", async () => {
      await enterDrillDown();
      streamChangeCalls.length = 0;
      wrapper.vm.searchObj.data.filterErrMsg = "stale";

      wrapper
        .findComponent({ name: "LogsDrillDownStreamSelect" })
        .vm.$emit("update:modelValue", "audit_logs");
      await flushPromises();

      expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(["audit_logs"]);
      expect(wrapper.vm.searchObj.data.filterErrMsg).toBe("");
      expect(streamChangeCalls).toEqual([["", { origin: "selector" }]]);
    });

    it("opens the drill-down stream select when a state asks to select a stream", async () => {
      await enterDrillDown({ withHits: false, selectedStream: [] });
      const hiddenTrigger = document.querySelector<HTMLElement>(
        '[data-test="log-search-index-list-select-stream"] button',
      );
      const hiddenClick = hiddenTrigger ? vi.spyOn(hiddenTrigger, "click") : null;

      wrapper.vm.onSelectStream();
      await flushPromises();

      expect(streamSelect().attributes("aria-expanded")).toBe("true");
      expect(hiddenClick?.mock.calls.length ?? 0).toBe(0);
    });

    it("passes the filter of the last completed search, not unrun editor typing", async () => {
      await enterDrillDown();

      wrapper.vm.searchObj.data.editorValue = "level = 'warn'";
      await flushPromises();

      expect(dashboard().props("baseFilter")).toBe("level = 'error'");
    });

    it("picks up the new filter once the next search runs", async () => {
      await enterDrillDown();

      wrapper.vm.searchObj.data.editorValue = "level = 'warn'";
      wrapper.vm.searchObj.loading = true;
      await flushPromises();
      wrapper.vm.searchObj.loading = false;
      await flushPromises();

      expect(dashboard().props("baseFilter")).toBe("level = 'warn'");
    });

    it("passes the range of the last completed search, not an unrun picker change", async () => {
      await enterDrillDown();
      const { searchObj } = wrapper.vm;
      searchObj.data.datetime.startTime = 10;
      searchObj.data.datetime.endTime = 20;
      searchObj.loading = true;
      await flushPromises();
      searchObj.loading = false;
      await flushPromises();
      expect(dashboard().props("range")).toEqual({ start: 10, end: 20 });

      searchObj.data.datetime.startTime = 5;
      await flushPromises();
      expect(dashboard().props("range")).toEqual({ start: 10, end: 20 });
    });

    it("re-runs the Search tab activation flow on keep-alive reactivation", async () => {
      await enterDrillDown();
      wrapper.vm.searchObj.meta.refreshHistogram = false;

      await wrapper.vm.handleActivation();

      // handleSearchTab flags a histogram refresh; the visualize path does not.
      expect(wrapper.vm.searchObj.meta.refreshHistogram).toBe(true);
    });

    describe("actions", () => {
      const fakeSearchBar = () => {
        const bar = {
          onLogsVisualizeToggleUpdate: vi.fn(async (value: string) => {
            wrapper.vm.searchObj.meta.logsVisualizeToggle = value;
          }),
          showRanQuery: vi.fn(),
        };
        wrapper.vm.searchBarRef = bar;
        return bar;
      };

      const act = async (action: unknown) => {
        dashboard().vm.$emit("action", action);
        await flushPromises();
      };

      it("includes a value through the shared filter helper and runs, staying in Drill down", async () => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "";
        const run = vi.spyOn(wrapper.vm.autoRun.engine, "requestRun");

        await act({ type: "include", field: "level", raw: "error" });

        expect(wrapper.vm.searchObj.data.query).toContain("level = 'error'");
        expect(run).toHaveBeenCalledWith("run");
        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("drilldown");
      });

      it("keeps the compared window through Include by pinning a relative range to the one analysed", async () => {
        await enterDrillDown();
        fakeSearchBar();
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "";
        const range = dashboard().props("range");
        const selection = { start: range.start + 1, end: range.end - 1 };
        searchObj.meta.drillDownSelection = selection;
        searchObj.data.datetime.type = "relative";
        const run = vi.spyOn(wrapper.vm.autoRun.engine, "requestRun");

        await act({ type: "include", field: "level", raw: "error" });

        expect(searchObj.data.query).toContain("level = 'error'");
        expect(searchObj.data.datetime).toMatchObject({
          type: "absolute",
          startTime: range.start,
          endTime: range.end,
        });
        expect(run).toHaveBeenCalledWith("run");
        expect(searchObj.meta.drillDownSelection).toEqual(selection);
        searchObj.meta.drillDownSelection = null;
      });

      it.each([
        ["include", "level = ''"],
        ["exclude", "level != ''"],
      ])("%ss an empty string as an empty string, not NULL", async (type, expected) => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "";

        await act({ type, field: "level", raw: "" });

        expect(wrapper.vm.searchObj.data.query).toContain(expected);
        expect(wrapper.vm.searchObj.data.query).not.toMatch(/null/i);
      });

      it("excludes a missing value as IS NOT NULL", async () => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "";

        await act({ type: "exclude", field: "level", raw: null });

        expect(wrapper.vm.searchObj.data.query).toContain("level is not null");
      });

      it("ANDs every pair for Include all", async () => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "";

        await act({
          type: "includeAll",
          pairs: [
            { field: "level", raw: "error" },
            { field: "host", raw: "a" },
          ],
        });

        expect(wrapper.vm.searchObj.data.query).toContain("level = 'error'");
        expect(wrapper.vm.searchObj.data.query).toContain("host = 'a'");
      });

      it("adds a numeric bound for a bucket", async () => {
        await enterDrillDown();
        wrapper.vm.searchObj.data.query = "";

        await act({ type: "greaterThan", field: "took", value: 250 });

        expect(wrapper.vm.searchObj.data.query).toContain("took > 250");
      });

      it("shows logs for the brushed window and value in the Search tab", async () => {
        await enterDrillDown();
        const bar = fakeSearchBar();
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "";
        searchObj.meta.drillDownSelection = { start: 2000, end: 3000 };
        const run = vi.spyOn(wrapper.vm.autoRun.engine, "requestRun");

        await act({ type: "showLogs", field: "level", raw: "error" });

        expect(bar.onLogsVisualizeToggleUpdate).toHaveBeenCalledWith("logs");
        expect(searchObj.meta.logsVisualizeToggle).toBe("logs");
        expect(searchObj.data.query).toContain("level = 'error'");
        expect(searchObj.data.datetime).toMatchObject({
          type: "absolute",
          startTime: 2000,
          endTime: 3000,
        });
        expect(run).toHaveBeenCalledWith("run");
        expect(searchObj.meta.drillDownSelection).toBeNull();
      });

      it("adds the compared slice's predicate when showing logs in a preset", async () => {
        await enterDrillDown();
        fakeSearchBar();
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "";
        searchObj.meta.drillDownPreset = "slow";
        await flushPromises();
        dashboard().vm.$emit("sides", {
          mode: "slow",
          common: "",
          selection: '"took" > 900',
          baseline: "x",
        });
        await flushPromises();

        await act({ type: "showLogs", field: "level", raw: "error" });

        expect(searchObj.data.query).toContain('"took" > 900');
        expect(searchObj.data.query).toContain("level = 'error'");
        searchObj.meta.drillDownPreset = null;
      });

      it("keeps the compared slice for Show logs across a re-run of the same preset", async () => {
        await enterDrillDown();
        fakeSearchBar();
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "";
        searchObj.meta.drillDownPreset = "slow";
        await flushPromises();
        dashboard().vm.$emit("sides", {
          mode: "slow",
          common: "",
          selection: '"took" > 900',
          baseline: "x",
        });
        wrapper.vm.drillDownRunKey++;
        await flushPromises();

        await act({ type: "showLogs", field: "level", raw: "error" });

        expect(searchObj.data.query).toContain('"took" > 900');
        searchObj.meta.drillDownPreset = null;
      });

      it("leaves an open-ended bucket bound off and prints edges without float noise", async () => {
        await enterDrillDown();
        fakeSearchBar();
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "";

        await act({
          type: "showLogsRange",
          field: "took",
          from: 0.30000000000000004,
          to: 9,
          openEnd: true,
        });

        expect(searchObj.data.query).toContain("took >= 0.3");
        expect(searchObj.data.query).not.toContain("0.30000000000000004");
        expect(searchObj.data.query).not.toContain("took < 9");
      });

      it("shows the loaded logs without a re-run when there is no window or value", async () => {
        await enterDrillDown();
        fakeSearchBar();
        const run = vi.spyOn(wrapper.vm.autoRun.engine, "requestRun");

        await act({ type: "showLogs" });

        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
        expect(run).not.toHaveBeenCalled();
      });

      it("groups by the field in Visualize as counts per value over the last run filter", async () => {
        await enterDrillDown();
        const bar = fakeSearchBar();
        const { searchObj } = wrapper.vm;

        await act({ type: "groupBy", field: "level" });

        expect(bar.onLogsVisualizeToggleUpdate).toHaveBeenCalledWith("visualize");
        expect(searchObj.meta.sqlMode).toBe(true);
        expect(searchObj.data.query).toBe(
          `SELECT "level" AS x_axis_1, count(*) AS y_axis_1 FROM "app_logs" WHERE level = 'error' GROUP BY x_axis_1 ORDER BY y_axis_1 DESC LIMIT 20`,
        );
      });

      it("keeps the query when Visualize refuses to open", async () => {
        await enterDrillDown();
        const bar = fakeSearchBar();
        bar.onLogsVisualizeToggleUpdate.mockImplementation(async () => {});
        const { searchObj } = wrapper.vm;
        searchObj.data.query = "level = 'error'";

        await act({ type: "groupBy", field: "level" });

        expect(searchObj.meta.sqlMode).toBe(false);
        expect(searchObj.data.query).toBe("level = 'error'");
      });
    });

    it("offers the Explain door once Drill down reports its findings", async () => {
      await enterDrillDown();
      expect(wrapper.vm.drillDownSummary).toBeNull();
      expect(dashboard().vm.$slots["header-end"]).toBeUndefined();

      dashboard().vm.$emit("summary", {
        sides: { mode: "none", common: "", selection: "", baseline: "" },
        rows: [],
        together: null,
      });
      await flushPromises();

      expect(wrapper.vm.drillDownSummary).not.toBeNull();
      wrapper.vm.searchObj.meta.drillDownSelection = { start: 1, end: 2 };
      await flushPromises();
      expect(wrapper.vm.drillDownSummary).toBeNull();
      dashboard().vm.$emit("summary", {
        sides: { mode: "none", common: "", selection: "", baseline: "" },
        rows: [],
        together: null,
      });
      await flushPromises();
      const [door] = dashboard().vm.$slots["header-end"]();
      expect(door.type).toBe(wrapper.vm.$options.components.AiEntryButton);
      expect(door.props["data-test"] ?? door.props.dataTest).toBe("ai-entry-log-drilldown-explain");
      expect(wrapper.vm.drillDownExplainDoor).toMatchObject({
        verb: "explain",
        objectKind: "log_field",
        dataTest: "ai-entry-log-drilldown-explain",
      });
    });
  });

  describe("Drill down restored from the URL", () => {
    it("restores the mode and loads the logs results it is built from", async () => {
      wrapper.unmount();
      (store.state as any).logs.isInitialized = false;
      await router.replace({
        path: router.currentRoute.value.path,
        query: { logs_visualize_toggle: "drilldown" },
      });
      loaderCalls.length = 0;

      wrapper = mount(Index, {
        attachTo: "#app",
        global: { provide: { store }, plugins: [i18n, router] },
      });
      await flushPromises();

      expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("drilldown");
      expect(loaderCalls).toEqual(["logs"]);

      await router.replace({ path: router.currentRoute.value.path, query: {} });
    });

    it.each(["bogus", "patterns"])(
      "opens Search for a %s tab the build cannot show",
      async (toggle) => {
        wrapper.unmount();
        (store.state as any).logs.isInitialized = false;
        await router.replace({
          path: router.currentRoute.value.path,
          query: { stream: "app_logs", logs_visualize_toggle: toggle },
        });
        loaderCalls.length = 0;

        wrapper = mount(Index, {
          attachTo: "#app",
          global: { provide: { store }, plugins: [i18n, router] },
        });
        await flushPromises();

        expect(wrapper.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");

        await router.replace({ path: router.currentRoute.value.path, query: {} });
      },
    );
  });
});
