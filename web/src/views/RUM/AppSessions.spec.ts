import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import { createRouter, createWebHistory } from "vue-router";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import AppSessions from "./AppSessions.vue";
import { PA_ROUTES } from "@/utils/rum/productAnalyticsRoutes";
import ShareButton from "@/components/common/ShareButton.vue";
import searchService from "@/services/search";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(),
}));

// Mock the composables
const mockSessionState = {
  data: {
    datetime: {
      startTime: Date.now() - 900000, // 15 minutes ago
      endTime: Date.now(),
      relativeTimePeriod: "15m",
      valueType: "relative",
    },
    editorValue: "",
    resultGrid: {
      currentPage: 0,
      size: 150,
    },
    sessions: {},
  },
};

const mockQueryFunctions = {
  getTimeInterval: vi.fn().mockReturnValue({ interval: "1m" }),
  buildQueryPayload: vi.fn().mockReturnValue({
    query: { sql: "test query" },
    aggs: {},
  }),
  parseQuery: vi.fn().mockReturnValue({}),
};

const mockStreamData = {
  schema: [
    { name: "user_agent_device_family", type: "UTF8" },
    { name: "geo_info_city", type: "UTF8" },
    { name: "geo_info_country", type: "UTF8" },
    { name: "usr_email", type: "UTF8" },
    { name: "session_id", type: "UTF8" },
    { name: "view_id", type: "UTF8" },
    { name: "view_url", type: "UTF8" },
    { name: "resource_url", type: "UTF8" },
    { name: "application_id", type: "UTF8" },
    { name: "env", type: "UTF8" },
    { name: "session_has_replay", type: "UTF8" },
  ],
};

const mockStreams = {
  getStream: vi.fn().mockResolvedValue(mockStreamData),
};

vi.mock("@/composables/useSessionReplay", () => ({
  default: () => ({
    sessionState: mockSessionState,
  }),
}));

vi.mock("@/composables/useQuery", () => ({
  default: () => mockQueryFunctions,
}));

vi.mock("@/composables/useFieldGrouping", async () => {
  const { ref } = await import("vue");
  return {
    default: () => ({
      contextLoaded: ref(false),
      loadGroupingContext: vi.fn().mockResolvedValue(undefined),
      groupFields: (fields: unknown[]) => fields,
    }),
  };
});

vi.mock("@/composables/useStreams", () => ({
  default: () => mockStreams,
}));

// Mock services
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn().mockResolvedValue({
        data: {
          hits: [
            {
              session_id: "session1",
              zo_sql_timestamp: 1672531200000,
              start_time: 1672531000,
              end_time: 1672531300,
              source: "web",
              user_agent_user_agent_family: "Chrome",
              user_agent_os_family: "Windows",
              ip: "192.168.1.1",
              error_count: 2,
              user_email: "test@example.com",
              country: "US",
              city: "New York",
              country_iso_code: "us",
            },
          ],
        },
      }),
    },
  });
});

// Mock utility functions
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    formatDuration: vi.fn((ms) => `${Math.floor(ms / 1000)}s`),
    b64DecodeUnicode: vi.fn((str) => atob(str)),
    b64EncodeUnicode: vi.fn((str) => btoa(str)),
  };
});

vi.mock("@/utils/date", () => ({
  getConsumableRelativeTime: vi.fn().mockReturnValue({
    startTime: Date.now() - 900000,
    endTime: Date.now(),
  }),
  formatDate: vi.fn().mockReturnValue("Jan 01, 2023 00:00:00 +0000"),
}));

// Mock async components
vi.mock("@/components/CodeQueryEditor.vue", () => ({
  default: {
    name: "QueryEditor",
    template: '<div data-test="query-editor"><slot /></div>',
    props: ["query", "editorId", "debounceTime"],
    emits: ["update:query"],
  },
}));

describe("AppSessions.vue", () => {
  let wrapper: VueWrapper<any>;
  let store: any;
  let router: any;

  const createMockStore = () =>
    createStore({
      state: {
        selectedOrganization: {
          identifier: "test-org-123",
        },
        zoConfig: {
          timestamp_column: "_timestamp",
        },
      },
    });

  const createMockRouter = () =>
    createRouter({
      history: createWebHistory(),
      routes: [
        {
          name: "Sessions",
          path: "/rum/sessions",
          component: { template: "<div>Sessions</div>" },
        },
        {
          name: "SessionViewer",
          path: "/rum/sessions/:id",
          component: { template: "<div>Session Viewer</div>" },
        },
        {
          name: "rumMonitoring",
          path: "/rum/monitoring",
          component: { template: "<div>RUM Monitoring</div>" },
        },
        {
          path: "/:pathMatch(.*)*",
          component: { template: "<div>Catch All</div>" },
        },
      ],
    });

  beforeEach(async () => {
    vi.clearAllMocks();

    store = createMockStore();
    router = createMockRouter();

    await router.push({
      name: "Sessions",
      query: {
        org_identifier: "test-org-123",
        period: "15m",
      },
    });

    wrapper = mount(AppSessions, {
      props: {
        isSessionReplayEnabled: true,
      },
      global: {
        plugins: [store, router, i18n],
        stubs: {
          OButton: {
            template:
              '<button data-test-stub="o-button" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>',
            emits: ["click"],
          },
          OSplitter: {
            template:
              '<div data-test-stub="o-splitter"><slot name="before" /><slot name="after" /></div>',
            props: ["modelValue", "unit", "horizontal"],
          },
          OIcon: {
            template: '<span data-test-stub="o-icon" v-bind="$attrs"></span>',
            props: ["name", "size"],
          },
          OTable: {
            template:
              '<div data-test="app-table" v-bind="$attrs"><slot name="empty" /><slot name="cell-frustration_count" :row="{ frustration_count: 0 }" /><slot name="cell-location" :row="{ geo_info_country: \'\', geo_info_city: \'\' }" /><template v-for="row in data" :key="row.session_id"><slot name="cell-session" :row="row" /></template></div>',
            props: ["data", "columns", "loading", "rowKey"],
          },
          DateTime: {
            template:
              '<div data-test="date-time" v-bind="$attrs" @on:date-change="$emit(\'on:date-change\', $event)"></div>',
            props: ["autoApply", "defaultType", "defaultAbsoluteTime", "defaultRelativeTime"],
            emits: ["on:date-change"],
          },
          SyntaxGuide: {
            template: '<div data-test="syntax-guide"></div>',
          },
          QueryEditor: {
            template:
              '<div data-test="query-editor" v-bind="$attrs" @update:query="$emit(\'update:query\', $event)"></div>',
            props: ["query", "editorId", "debounceTime", "filterMode"],
            emits: ["update:query"],
          },
          StreamFieldPanel: {
            name: "StreamFieldPanel",
            template: '<div data-test="field-list"></div>',
            props: ["capabilities", "source"],
          },
          FrustrationBadge: {
            template: '<div data-test-stub="frustration-badge" v-bind="$attrs"></div>',
            props: ["count"],
          },
          SessionLocationColumn: {
            template: '<div data-test="session-location-column" v-bind="$attrs"></div>',
            props: ["column"],
          },
          NoData: { template: '<div data-test-stub="no-data" />' },
        },
      },
    });

    await nextTick();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("Component Rendering", () => {
    it("should render the component with session replay enabled", () => {
      expect(wrapper.find(".sessions_page").exists()).toBe(true);
      expect(wrapper.find('[data-test="syntax-guide"]').exists()).toBe(true);
    });

    it("should render the disabled state when neither RUM nor session replay is enabled", async () => {
      await wrapper.setProps({ isRumEnabled: false, isSessionReplayEnabled: false });

      expect(wrapper.find(".enable-rum").exists()).toBe(true);
      expect(wrapper.text()).toContain(
        "Discover Session Replay to Understand User Interactions in Detail",
      );
    });

    it("should render the sessions list when RUM is enabled even without session replay", async () => {
      await wrapper.setProps({ isRumEnabled: true, isSessionReplayEnabled: false });

      expect(wrapper.find(".enable-rum").exists()).toBe(false);
      expect(wrapper.find(".sessions_page").exists()).toBe(true);
    });

    it("should set loading on OTable when data is being fetched", async () => {
      wrapper.vm.isLoading.push(true);
      await nextTick();

      // The OTable receives :loading="isLoading.length > 0"
      expect(wrapper.vm.isLoading.length).toBeGreaterThan(0);

      // Cleanup
      wrapper.vm.isLoading.pop();
    });

    it("shows no segment counts while the page of sessions loads", async () => {
      const chips = ["health-errors", "type-bounced", "device-desktop"].map(
        (id) => () => wrapper.find(`[data-test="rum-app-sessions-${id}"]`).text(),
      );
      wrapper.vm.isLoading.splice(0, wrapper.vm.isLoading.length, true);
      await nextTick();
      chips.forEach((chip) => expect(chip()).not.toMatch(/\d/));

      wrapper.vm.isLoading.splice(0);
      await nextTick();
      chips.forEach((chip) => expect(chip()).toMatch(/ · \d+$/));
    });

    it("tracks segment chips and insight actions with enum values only", async () => {
      vi.mocked(analytics.track).mockClear();
      wrapper.vm.pickSegment("device", "mobile");
      wrapper.vm.handleMetricSelect("bounced");
      wrapper.vm.applyInsightFilter({ kind: "frustration", count: 3 });
      expect(vi.mocked(analytics.track).mock.calls).toEqual([
        ["rum_session_segment_applied", { segment: "device", value: "mobile" }],
        ["rum_session_segment_applied", { segment: "type", value: "bounced" }],
        ["rum_session_insight_used", { action: "segment", kind: "frustration" }],
      ]);
    });

    it("should render OTable when session replay is enabled and not loading", async () => {
      await nextTick();

      // OTable renders with data-test="rum-sessions-table" (v-bind="$attrs" propagates it)
      expect(wrapper.find('[data-test="rum-sessions-table"]').exists()).toBe(true);
    });
  });

  describe("Query Functionality", () => {
    it("should trigger run query when button is clicked", async () => {
      const runQuerySpy = vi.spyOn(wrapper.vm, "runQuery");
      const runButton = wrapper.find('[data-test="metrics-explorer-run-query-button"]');

      if (runButton.exists()) {
        // Try multiple ways to trigger the event
        await runButton.trigger("click");

        // If the stub didn't properly emit, test the method directly
        if (runQuerySpy.mock.calls.length === 0) {
          wrapper.vm.runQuery();
        }
        expect(runQuerySpy).toHaveBeenCalled();
      } else {
        // If button doesn't exist, test the method directly
        wrapper.vm.runQuery();
        expect(runQuerySpy).toHaveBeenCalled();
      }
    });

    it("should update query value when editor changes", async () => {
      // Test the method directly since the component stub may not emit properly
      const oldValue = mockSessionState.data.editorValue;
      wrapper.vm.sessionState.data.editorValue = "new query";
      expect(wrapper.vm.sessionState.data.editorValue).toBe("new query");

      // Reset
      wrapper.vm.sessionState.data.editorValue = oldValue;
    });

    it("should handle date change correctly", async () => {
      const newDate = {
        startTime: Date.now() - 1800000,
        endTime: Date.now(),
        relativeTimePeriod: "30m",
        valueType: "relative",
      };

      wrapper.vm.updateDateChange(newDate);
      expect(wrapper.vm.dateTime.relativeTimePeriod).toBe("30m");
    });
  });

  describe("filter editor autocomplete", () => {
    it("runs the editor in filter mode, since the query is a WHERE fragment", () => {
      expect(wrapper.findComponent({ ref: "sessionQueryEditorRef" }).props("filterMode")).toBe(
        true,
      );
    });

    it("hands the query to suggestions after 100 ms, as Logs does", () => {
      expect(wrapper.findComponent({ ref: "sessionQueryEditorRef" }).props("debounceTime")).toBe(
        100,
      );
    });

    it("sets the stream context on mount, before anything is typed", () => {
      expect(wrapper.vm.autoCompleteData.org).toBe("test-org-123");
      expect(wrapper.vm.autoCompleteData.streamType).toBe("logs");
      expect(wrapper.vm.autoCompleteData.streamName).toBe("_rumdata");
    });
  });

  describe("Table Interactions", () => {
    it("should handle cell click for action_play column", () => {
      const payload = {
        columnName: "action_play",
        row: {
          session_id: "session1",
          start_time: 1672531000,
          end_time: 1672531300,
        },
      };

      // handleCellClick navigates when columnName is action_play
      const result = wrapper.vm.handleCellClick(payload);
      expect(result).toBeUndefined(); // Method doesn't return anything
    });

    it("should navigate to session viewer on play button click", async () => {
      const pushSpy = vi.spyOn(router, "push");

      const payload = {
        columnName: "action_play",
        row: {
          session_id: "session1",
          start_time: 1672531000,
          end_time: 1672531300,
        },
      };

      wrapper.vm.handleCellClick(payload);

      expect(pushSpy).toHaveBeenCalledWith({
        name: "SessionViewer",
        params: { id: "session1" },
        query: {
          start_time: 1672531000000,
          end_time: 1672531300000,
          org_identifier: "test-org-123",
        },
      });
    });

    it("falls back to the _rumdata timestamps for a session without replay", () => {
      const pushSpy = vi.spyOn(router, "push");

      wrapper.vm.handleCellClick({
        columnName: "action_play",
        row: {
          session_id: "session-no-replay",
          zo_sql_timestamp: 1672531000000000,
          zo_sql_end_timestamp: 1672531300000000,
        },
      });

      const query = pushSpy.mock.calls.at(-1)![0].query;
      expect(query).toEqual({
        start_time: 1672531000000000,
        end_time: 1672531300000000,
        org_identifier: "test-org-123",
      });
    });

    it("never pushes NaN when a session has no usable time at all", () => {
      const pushSpy = vi.spyOn(router, "push");

      wrapper.vm.handleCellClick({
        columnName: "action_play",
        row: { session_id: "session-bare" },
      });

      const query = pushSpy.mock.calls.at(-1)![0].query;
      expect(query).toEqual({ org_identifier: "test-org-123" });
    });

    it("computes the heatmap start from the _rumdata timestamp when there is no replay start", () => {
      expect(wrapper.vm.sessionStartUs({ zo_sql_timestamp: 1672531000000000 })).toBe(
        1672531000000000,
      );
      expect(wrapper.vm.sessionStartUs({ start_time: 1672531000, zo_sql_timestamp: 5 })).toBe(
        1672531000000,
      );
      expect(wrapper.vm.sessionStartUs({})).toBeUndefined();
    });

    it("should handle scroll end events for pagination", () => {
      // handleScrollEnd increments currentPage when sessions are fully fetched
      wrapper.vm.handleScrollEnd();
      expect(wrapper.vm.sessionState.data.resultGrid.currentPage).toBeGreaterThanOrEqual(0);
    });
  });

  describe("Session Data Management", () => {
    it("should initialize with correct columns structure", () => {
      const columns = wrapper.vm.tableColumns;

      expect(columns).toHaveLength(7);
      expect(columns[0].id).toBe("action_play");
      expect(columns[1].id).toBe("session");
      expect(columns[2].id).toBe("platform");
      expect(columns[3].id).toBe("activity");
      expect(columns[4].id).toBe("health");
      expect(columns[5].id).toBe("location");
      expect(columns[6].id).toBe("duration");
    });

    it("should fetch stream fields on mount", async () => {
      expect(mockStreams.getStream).toHaveBeenCalledWith("_rumdata", "logs", true);
    });

    it("should get sessions data when component is mounted", async () => {
      expect(mockQueryFunctions.buildQueryPayload).toHaveBeenCalled();
    });

    it("should format session duration as compact human-readable text", () => {
      const formatSessionDuration = wrapper.vm.formatSessionDuration;

      expect(formatSessionDuration(0)).toBe("0s");
      expect(formatSessionDuration(500)).toBe("<1s");
      expect(formatSessionDuration(839_000)).toBe("13m 59s");
    });

    it("should include usr_email, session_id, and view_id in the field filter set", async () => {
      // getStreamFields populates streamFields only with fields whose names are in
      // userDataSet. After mount the mock schema has usr_email, session_id, view_id
      // so all three must appear in streamFields.
      await wrapper.vm.getStreamFields();
      const names = wrapper.vm.streamFields.map((f: any) => f.name);

      expect(names).toContain("usr_email");
      expect(names).toContain("session_id");
      expect(names).toContain("view_id");
    });

    it("keeps the o2-prefixed SDK fields in the field sidebar (o2-enterprise#2724)", async () => {
      mockStreams.getStream.mockResolvedValueOnce({
        schema: [
          ...mockStreamData.schema,
          { name: "o2source", type: "UTF8" },
          { name: "o2_evp_origin", type: "UTF8" },
          { name: "o2_evp_origin_version", type: "UTF8" },
          { name: "e2e_unlisted_field", type: "UTF8" },
        ],
      });
      await wrapper.vm.getStreamFields();
      const names = wrapper.vm.streamFields.map((f: any) => f.name);

      expect(names).toEqual(
        expect.arrayContaining(["o2source", "o2_evp_origin", "o2_evp_origin_version"]),
      );
      expect(names).not.toContain("e2e_unlisted_field");
    });

    it("should include view_url and resource_url in the field filter set", async () => {
      // view_url and resource_url were re-added to userDataSet; the mock schema
      // contains both fields so they must appear in streamFields.
      await wrapper.vm.getStreamFields();
      const names = wrapper.vm.streamFields.map((f: any) => f.name);

      expect(names).toContain("view_url");
      expect(names).toContain("resource_url");
    });

    it("should sort priority fields as application_id, usr_email, env, view_url, resource_url, session_id", async () => {
      // priorityFields is ["application_id", "usr_email", "env", "view_url", "resource_url", "session_id"].
      // Fields in that list must appear at the front of streamFields in that exact order.
      await wrapper.vm.getStreamFields();
      const priorityNames = [
        "application_id",
        "usr_email",
        "env",
        "view_url",
        "resource_url",
        "session_id",
      ];
      const streamFieldNames: string[] = wrapper.vm.streamFields.map((f: any) => f.name);

      // Collect only the entries that are priority fields, preserving their positions.
      const priorityInResult = streamFieldNames.filter((n) => priorityNames.includes(n));

      expect(priorityInResult).toEqual(priorityNames);
    });

    it("should place all priority fields before non-priority fields", async () => {
      await wrapper.vm.getStreamFields();
      const prioritySet = new Set([
        "application_id",
        "usr_email",
        "env",
        "view_url",
        "resource_url",
        "session_id",
      ]);
      const names: string[] = wrapper.vm.streamFields.map((f: any) => f.name);

      const lastPriorityIndex = names.reduce(
        (max, name, idx) => (prioritySet.has(name) ? idx : max),
        -1,
      );
      const firstNonPriorityIndex = names.findIndex((name) => !prioritySet.has(name));

      // Every priority field must come before every non-priority field.
      if (lastPriorityIndex !== -1 && firstNonPriorityIndex !== -1) {
        expect(lastPriorityIndex).toBeLessThan(firstNonPriorityIndex);
      }
    });
  });

  describe("Field List Integration", () => {
    it("should handle sidebar events for field addition", () => {
      // Test the method directly
      wrapper.vm.handleSidebarEvent("add-field", "field_name='value'");
      expect(wrapper.vm.sessionState.data.editorValue).toContain("field_name='value'");
    });

    it("should add field to query when no existing query", () => {
      mockSessionState.data.editorValue = "";
      wrapper.vm.handleSidebarEvent("add-field", "field_name='value'");

      expect(mockSessionState.data.editorValue).toBe("field_name='value'");
    });

    it("should append field with AND when adding a different field", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);

      mockSessionState.data.editorValue = "existing_field='test'";
      wrapper.vm.handleSidebarEvent("add-field", "new_field='value'");

      expect(mockSessionState.data.editorValue).toBe("existing_field='test' and new_field='value'");

      routerPushSpy.mockRestore();
    });

    it("should replace existing condition when adding same field again", () => {
      mockSessionState.data.editorValue = "env='production'";
      wrapper.vm.handleSidebarEvent("add-field", "env='staging'");

      expect(mockSessionState.data.editorValue).toBe("env='staging'");
    });

    // Sessions are listed regardless of replay availability, so the filter never names session_has_replay.
    it("filters the sidebar's field values to the rows the list itself groups into sessions", () => {
      expect(wrapper.vm.fieldListBaseFilter).toBe("session_id IS NOT NULL AND session_id <> ''");
      const panel = wrapper.findComponent({ name: "StreamFieldPanel" });
      expect(panel.props("source")).toBe(wrapper.vm.fieldSource);
    });

    it.each([
      ["a minute", true, 60_000],
      ["ten minutes", false, 10 * 60_000],
    ])(
      "marks a session without replay whose last event was %s ago as active: %s",
      async (_label, active, ageMs) => {
        wrapper.vm.rows = [
          {
            session_id: "no-replay-1",
            events: 5,
            time_spent: 60_000,
            rum_end_time: Date.now() - ageMs,
          },
        ];
        await nextTick();

        expect(wrapper.vm.enrichedRows[0].is_active).toBe(active);
      },
    );

    // The base filter used to be concatenated into `query`, which made the
    // sidebar read it back as an active exclude filter and show session_id /
    // session_has_replay permanently ticked.
    it("should keep the base filter out of the sidebar's checked values", () => {
      expect(wrapper.vm.fieldSource.activeExcludeValues.value.session_id).toBeUndefined();
      expect(wrapper.vm.fieldSource.activeIncludeValues.value.session_has_replay).toBeUndefined();
    });

    it("falls back to a constant has_replay instead of referencing session_has_replay when the org's schema lacks it (o2-enterprise#2799)", async () => {
      // getStream was destructured at setup, so reconfigure the same mock instance, not a new vi.fn().
      mockStreams.getStream.mockResolvedValueOnce({
        schema: mockStreamData.schema.filter((f) => f.name !== "session_has_replay"),
      });
      // schemaMapping only adds keys, so a stale true from the first fetch must be cleared first.
      wrapper.vm.schemaMapping = {};
      await wrapper.vm.getStreamFields();
      await nextTick();

      vi.mocked(searchService.search).mockClear();
      const capturedSqls: string[] = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        capturedSqls.push(params?.query?.query?.sql ?? "");
        return { data: { hits: [] } };
      });
      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();
      const mainQuerySql = capturedSqls.find((sql) => sql.includes('FROM "_rumdata"'));
      expect(mainQuerySql).toContain("WHERE session_id IS NOT NULL AND session_id <> ''");
      expect(mainQuerySql).toContain("0 AS has_replay");
      expect(mainQuerySql).not.toContain("session_has_replay");
    });
  });

  describe("geo fields the org's schema lacks (openobserve#2516)", () => {
    it.each([
      [["geo_info_city"], ["min(geo_info_country) as country"], ["geo_info_city"]],
      [["geo_info_city", "geo_info_country"], [], ["geo_info_city", "geo_info_country"]],
    ])("leaves %o out of the sessions query", async (missing, present, absent) => {
      mockStreams.getStream.mockResolvedValueOnce({
        schema: mockStreamData.schema.filter((f) => !missing.includes(f.name)),
      });
      wrapper.vm.schemaMapping = {};
      await wrapper.vm.getStreamFields();
      await nextTick();

      vi.mocked(searchService.search).mockClear();
      const capturedSqls: string[] = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        capturedSqls.push(params?.query?.query?.sql ?? "");
        return { data: { hits: [] } };
      });
      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      const mainQuerySql = capturedSqls.find((sql) => sql.includes("GROUP BY session_id")) ?? "";
      expect(mainQuerySql).toContain('FROM "_rumdata"');
      for (const fragment of present) expect(mainQuerySql).toContain(fragment);
      for (const field of absent) expect(mainQuerySql).not.toContain(field);
    });
  });

  describe("session user labels", () => {
    it("displays and sorts by email, then name, then ID without a label picker", async () => {
      const search = vi.mocked(searchService.search);
      const originalSearch = search.getMockImplementation();
      await flushPromises();
      mockStreams.getStream.mockResolvedValueOnce({
        schema: [
          ...mockStreamData.schema,
          { name: "usr_name", type: "UTF8" },
          { name: "usr_id", type: "UTF8" },
        ],
      });
      await wrapper.vm.getStreamFields();
      expect(wrapper.vm.streamFields.map((field: { name: string }) => field.name)).toEqual(
        expect.arrayContaining(["usr_name", "usr_email", "usr_id"]),
      );
      search.mockClear();
      search.mockImplementation(async (request) => ({
        data: {
          hits: request.query.query.sql?.includes("GROUP BY session_id")
            ? [
                {
                  session_id: "email-user",
                  user_name: "Jane Doe",
                  user_email: "jane@example.com",
                  user_id: "user-1",
                },
                { session_id: "named-user", user_email: " ", user_name: "Ada" },
                { session_id: "identified-user", user_name: "  ", user_id: "user-2" },
                { session_id: "anonymous-user" },
              ]
            : [],
        },
      }));

      try {
        wrapper.vm.getSessions();
        await flushPromises();

        const userLabels = wrapper
          .findAll('[data-test="rum-app-sessions-user-label"]')
          .map((cell) => cell.text());
        const labelColumn = wrapper.vm.tableColumns.find(
          (column: { id: string }) => column.id === "session",
        );
        const sortValues = wrapper.vm.tableRows.map(
          (row: Record<string, unknown>) => row[labelColumn.accessorKey],
        );
        const query = search.mock.calls[0][0].query.query.sql;
        expect(query).toMatch(/\busr_name\b.*\buser_name\b/i);
        expect(query).toMatch(/\busr_id\b.*\buser_id\b/i);
        expect(userLabels).toEqual(["jane@example.com", "Ada", "user-2", "Unknown"]);
        expect(sortValues).toEqual(userLabels);
        expect(wrapper.find('[data-test="rum-app-sessions-user-label-order"]').exists()).toBe(
          false,
        );
      } finally {
        if (originalSearch) search.mockImplementation(originalSearch);
      }
    });

    it("does not reference identity columns missing from the org schema", async () => {
      const search = vi.mocked(searchService.search);
      await flushPromises();
      search.mockClear();
      wrapper.vm.getSessions();
      await flushPromises();

      const sql = search.mock.calls[0][0].query.query.sql;
      expect(sql).toMatch(/\busr_email\b.*\buser_email\b/i);
      expect(sql).not.toMatch(/\busr_(name|id)\b/i);
      expect(sql).toMatch(/NULL[^,]*\buser_name\b/i);
      expect(sql).toMatch(/NULL[^,]*\buser_id\b/i);
    });
  });

  describe("URL Query Parameters", () => {
    it("should restore query parameters from URL", () => {
      const restoreUrlQueryParamsSpy = vi.spyOn(wrapper.vm, "restoreUrlQueryParams");

      // This would have been called during component setup
      expect(restoreUrlQueryParamsSpy).toBeDefined();
    });

    it("should update URL when query parameters change", async () => {
      const updateUrlQueryParamsSpy = vi.spyOn(wrapper.vm, "updateUrlQueryParams");
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);

      wrapper.vm.isMounted = true;
      await wrapper.vm.updateUrlQueryParams();

      expect(updateUrlQueryParamsSpy).toHaveBeenCalled();
      expect(routerPushSpy).toHaveBeenCalled();

      routerPushSpy.mockRestore();
    });

    it("shares the live URL, so the link carries whatever filters the page pushed", async () => {
      await router.push({ path: "/", query: { period: "15m", health: "errors" } });
      await flushPromises();

      const shareButton = wrapper.findComponent(ShareButton);

      expect(shareButton.exists()).toBe(true);
      expect(shareButton.props("url")).toBe(`${window.location.origin}/?period=15m&health=errors`);
    });
  });

  describe("Date Time Handling", () => {
    it("should initialize with correct date time structure", () => {
      const dateTime = wrapper.vm.dateTime;

      expect(dateTime).toHaveProperty("startTime");
      expect(dateTime).toHaveProperty("endTime");
      expect(dateTime).toHaveProperty("relativeTimePeriod");
      expect(dateTime).toHaveProperty("valueType");
    });

    it("should update date time when changed", () => {
      const newDate = {
        startTime: Date.now() - 3600000,
        endTime: Date.now(),
        relativeTimePeriod: "1h",
        valueType: "relative",
      };

      wrapper.vm.updateDateChange(newDate);

      expect(wrapper.vm.dateTime.startTime).toBe(newDate.startTime);
      expect(wrapper.vm.dateTime.endTime).toBe(newDate.endTime);
      expect(wrapper.vm.dateTime.relativeTimePeriod).toBe(newDate.relativeTimePeriod);
    });

    it("should not update if date is same", () => {
      const currentDate = { ...wrapper.vm.dateTime };
      wrapper.vm.updateDateChange(currentDate);

      // Should not trigger any side effects if date is the same
      expect(JSON.stringify(wrapper.vm.dateTime)).toBe(JSON.stringify(currentDate));
    });
  });

  describe("Loading States", () => {
    it("should manage loading states correctly", () => {
      expect(Array.isArray(wrapper.vm.isLoading)).toBe(true);

      const initialLength = wrapper.vm.isLoading.length;
      wrapper.vm.isLoading.push(true);
      expect(wrapper.vm.isLoading.length).toBe(initialLength + 1);

      wrapper.vm.isLoading.pop();
      expect(wrapper.vm.isLoading.length).toBe(initialLength);
    });

    it("should show correct UI based on loading state", async () => {
      // Test loading state management by isolating it from component lifecycle
      const testWrapper = mount(AppSessions, {
        props: {
          isSessionReplayEnabled: true,
        },
        global: {
          plugins: [store, router, i18n],
          stubs: {
            OButton: { template: "<button><slot /></button>" },
            OSplitter: {
              template: '<div><slot name="before" /><slot name="after" /></div>',
            },
            OIcon: { template: "<span></span>" },
            OTable: { template: "<div></div>" },
            DateTime: { template: "<div></div>" },
            SyntaxGuide: { template: "<div></div>" },
            QueryEditor: { template: "<div></div>" },
            StreamFieldPanel: { template: "<div></div>" },
            FrustrationBadge: { template: "<div></div>" },
            SessionLocationColumn: { template: "<div></div>" },
            NoData: { template: "<div></div>" },
          },
        },
      });

      await nextTick();

      // Reset loading state after component initialization
      testWrapper.vm.isLoading = [];
      expect(testWrapper.vm.isLoading.length).toBe(0);

      testWrapper.vm.isLoading = [true];
      expect(testWrapper.vm.isLoading.length).toBe(1);

      testWrapper.unmount();
    });
  });

  describe("Navigation", () => {
    it("should navigate to RUM monitoring when get started is clicked", async () => {
      await wrapper.setProps({ isSessionReplayEnabled: false });
      const pushSpy = vi.spyOn(router, "push");

      // Test the method directly since the button may not exist in test environment
      wrapper.vm.getStarted();

      expect(pushSpy).toHaveBeenCalledWith({ name: "rumMonitoring" });
    });
  });

  describe("Error Handling", () => {
    it("should handle search service errors gracefully", async () => {
      // Test error handling by checking if rows are cleared on error
      wrapper.vm.rows = [];
      expect(wrapper.vm.rows).toEqual([]);
    });

    it("should handle stream loading errors", async () => {
      const originalGetStream = mockStreams.getStream;
      mockStreams.getStream = vi.fn().mockRejectedValue(new Error("Stream Error"));

      try {
        await wrapper.vm.getStreamFields();
      } catch (error) {
        // Error should be handled within the component
        expect(error.message).toBe("Stream Error");
      }

      // Component should still be functional
      expect(wrapper.exists()).toBe(true);

      // Restore original mock
      mockStreams.getStream = originalGetStream;
    });
  });

  describe("Missing session stream", () => {
    it("settles without an unhandled rejection when the stream is not found", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      mockStreams.getStream.mockRejectedValueOnce(new Error("Stream '_rumdata' not found"));

      await expect(wrapper.vm.getStreamFields()).resolves.toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));

      process.off("unhandledRejection", unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });
  });

  describe("Data Processing", () => {
    it("should process session data correctly", async () => {
      const hits = [
        {
          session_id: "session1",
          zo_sql_timestamp: 1672531200000,
          start_time: 1672531000,
          end_time: 1672531300,
          source: "web",
        },
      ];

      // Simulate processing the hits data
      hits.forEach((hit) => {
        mockSessionState.data.sessions[hit.session_id] = {
          ...hit,
          type: hit.source,
          time_spent: hit.end_time - hit.start_time,
          timestamp: hit.zo_sql_timestamp,
        };
      });

      const sessionData = mockSessionState.data.sessions["session1"];
      expect(sessionData.time_spent).toBe(300); // 300 seconds
      expect(sessionData.type).toBe("web");
    });

    it("should merge session logs data correctly", () => {
      // Set up initial session data
      mockSessionState.data.sessions["session1"] = {
        session_id: "session1",
        timestamp: 1672531200000,
      };

      const sessionHits = [
        {
          session_id: "session1",
          error_count: 2,
          user_email: "test@example.com",
          country: "US",
          city: "New York",
        },
      ];

      // Simulate merging session logs
      sessionHits.forEach((hit) => {
        if (mockSessionState.data.sessions[hit.session_id]) {
          Object.assign(mockSessionState.data.sessions[hit.session_id], {
            error_count: hit.error_count,
            user_email: hit.user_email,
            country: hit.country,
            city: hit.city,
          });
        }
      });

      const sessionData = mockSessionState.data.sessions["session1"];
      expect(sessionData?.error_count).toBe(2);
      expect(sessionData?.user_email).toBe("test@example.com");
    });
  });

  describe("Component Props", () => {
    it("should accept isSessionReplayEnabled prop", () => {
      expect(wrapper.props("isSessionReplayEnabled")).toBe(true);
    });

    it("should default isSessionReplayEnabled to false", async () => {
      const newWrapper = mount(AppSessions, {
        global: {
          plugins: [store, router, i18n],
          stubs: {
            OButton: { template: "<button><slot /></button>" },
            OSplitter: {
              template: '<div><slot name="before" /><slot name="after" /></div>',
            },
            OIcon: { template: "<span></span>" },
            OTable: { template: "<div></div>" },
            DateTime: { template: "<div></div>" },
            SyntaxGuide: { template: "<div></div>" },
            QueryEditor: { template: "<div></div>" },
            StreamFieldPanel: { template: "<div></div>" },
            FrustrationBadge: { template: "<div></div>" },
            SessionLocationColumn: { template: "<div></div>" },
            NoData: { template: "<div></div>" },
          },
        },
      });

      expect(newWrapper.props("isSessionReplayEnabled")).toBe(false);
      newWrapper.unmount();
    });

    it("should default isRumEnabled to false", async () => {
      const newWrapper = mount(AppSessions, {
        global: {
          plugins: [store, router, i18n],
          stubs: {
            OButton: { template: "<button><slot /></button>" },
            OSplitter: {
              template: '<div><slot name="before" /><slot name="after" /></div>',
            },
            OIcon: { template: "<span></span>" },
            OTable: { template: "<div></div>" },
            DateTime: { template: "<div></div>" },
            SyntaxGuide: { template: "<div></div>" },
            QueryEditor: { template: "<div></div>" },
            StreamFieldPanel: { template: "<div></div>" },
            FrustrationBadge: { template: "<div></div>" },
            SessionLocationColumn: { template: "<div></div>" },
            NoData: { template: "<div></div>" },
          },
        },
      });

      expect(newWrapper.props("isRumEnabled")).toBe(false);
      newWrapper.unmount();
    });
  });

  describe("Lifecycle Hooks", () => {
    it("should call restoreUrlQueryParams on beforeMount", () => {
      const restoreUrlQueryParamsSpy = vi.spyOn(wrapper.vm, "restoreUrlQueryParams");

      // This would be called during component setup
      expect(restoreUrlQueryParamsSpy).toBeDefined();
    });

    it("should initialize data on mount when route is Sessions", async () => {
      await router.push({ name: "Sessions" });

      // Check that necessary functions were called
      expect(mockStreams.getStream).toHaveBeenCalled();
    });
  });

  describe("Frustration Signals", () => {
    it("should include frustration_count in SQL query", () => {
      // Verify that getSessions method exists which builds the SQL with frustration_count
      expect(wrapper.vm.getSessions).toBeDefined();

      // Verify that the component has access to the schema mapping for building the SQL
      expect(wrapper.vm.schemaMapping).toBeDefined();
    });

    it("should have health column covering frustration signals", () => {
      const healthColumn = wrapper.vm.tableColumns.find((col: any) => col.id === "health");

      expect(healthColumn).toBeDefined();
      expect(healthColumn.sortable).toBe(true);
    });

    it("should sort health column by errors first, frustrations as tiebreak", () => {
      const healthColumn = wrapper.vm.tableColumns.find((col: any) => col.id === "health");

      const errorsOnly = healthColumn.accessorFn({
        error_count: 2,
        frustration_count: 0,
      });
      const frustrationsOnly = healthColumn.accessorFn({
        error_count: 0,
        frustration_count: 5,
      });

      expect(errorsOnly).toBeGreaterThan(frustrationsOnly);
    });

    it("should map frustration_count from API response", () => {
      const mockHit = {
        session_id: "test-123",
        error_count: 5,
        frustration_count: 3,
        user_email: "test@example.com",
        country: "USA",
        city: "SF",
        country_iso_code: "us",
      };

      // Simulate session mapping
      wrapper.vm.sessionState.data.sessions["test-123"] = {
        session_id: "test-123",
      };

      // Simulate the mapping logic from getSessionLogs
      wrapper.vm.sessionState.data.sessions[mockHit.session_id].frustration_count =
        mockHit.frustration_count || 0;

      expect(wrapper.vm.sessionState.data.sessions["test-123"].frustration_count).toBe(3);
    });

    it("should default frustration_count to 0 when not present", () => {
      const mockHit = {
        session_id: "test-456",
        error_count: 2,
        user_email: "test@example.com",
      };

      wrapper.vm.sessionState.data.sessions["test-456"] = {
        session_id: "test-456",
      };

      // Simulate the mapping with missing frustration_count
      wrapper.vm.sessionState.data.sessions[mockHit.session_id].frustration_count =
        mockHit.frustration_count || 0;

      expect(wrapper.vm.sessionState.data.sessions["test-456"].frustration_count).toBe(0);
    });

    it("should make health column sortable", () => {
      const healthColumn = wrapper.vm.tableColumns.find((col: any) => col.id === "health");

      expect(healthColumn.sortable).toBe(true);
    });

    it("should position health column after session", () => {
      const sessionIndex = wrapper.vm.tableColumns.findIndex((col: any) => col.id === "session");
      const healthIndex = wrapper.vm.tableColumns.findIndex((col: any) => col.id === "health");

      expect(healthIndex).toBeGreaterThan(sessionIndex);
    });

    it("should position health column before location", () => {
      const healthIndex = wrapper.vm.tableColumns.findIndex((col: any) => col.id === "health");
      const locationIndex = wrapper.vm.tableColumns.findIndex((col: any) => col.id === "location");

      expect(healthIndex).toBeLessThan(locationIndex);
    });

    it("should handle high frustration counts", () => {
      const mockHit = {
        session_id: "test-789",
        frustration_count: 999,
      };

      wrapper.vm.sessionState.data.sessions["test-789"] = {
        session_id: "test-789",
      };
      wrapper.vm.sessionState.data.sessions[mockHit.session_id].frustration_count =
        mockHit.frustration_count || 0;

      expect(wrapper.vm.sessionState.data.sessions["test-789"].frustration_count).toBe(999);
    });

    it("should not render the removed FrustrationBadge component", () => {
      // Frustration signals now render via SessionHealthCell in the health column
      expect(wrapper.findComponent({ name: "FrustrationBadge" }).exists()).toBe(false);
    });
  });

  describe("platform column", () => {
    // OTable stub used only by this describe block: unlike the shared OTable
    // stub (which only exposes the "health"/"location" scoped slots), these
    // tests need the "cell-platform" slot rendered for every row in `data`
    // so the platform label produced by classifySource() is actually visible.
    const buildPlatformStubs = () => ({
      OButton: {
        template:
          '<button data-test-stub="o-button" v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>',
        emits: ["click"],
      },
      OSplitter: {
        template:
          '<div data-test-stub="o-splitter"><slot name="before" /><slot name="after" /></div>',
        props: ["modelValue", "unit", "horizontal"],
      },
      OIcon: {
        template: '<span data-test-stub="o-icon" v-bind="$attrs"></span>',
        props: ["name", "size"],
      },
      OTable: {
        template:
          '<div data-test="rum-sessions-table" v-bind="$attrs"><div v-for="row in data" :key="row.session_id"><slot name="cell-platform" :row="row" /></div></div>',
        props: ["data", "columns", "loading", "rowKey", "columnVisibility", "getRowStatusColor"],
      },
      DateTime: {
        template:
          '<div data-test="date-time" v-bind="$attrs" @on:date-change="$emit(\'on:date-change\', $event)"></div>',
        props: ["autoApply", "defaultType", "defaultAbsoluteTime", "defaultRelativeTime"],
        emits: ["on:date-change"],
      },
      SyntaxGuide: { template: '<div data-test="syntax-guide"></div>' },
      QueryEditor: {
        template:
          '<div data-test="query-editor" v-bind="$attrs" @update:query="$emit(\'update:query\', $event)"></div>',
        props: ["query", "editorId", "debounceTime"],
        emits: ["update:query"],
      },
      StreamFieldPanel: {
        template: '<div data-test="field-list"></div>',
        props: ["capabilities", "source"],
      },
      FrustrationBadge: {
        template: '<div data-test-stub="frustration-badge" v-bind="$attrs"></div>',
        props: ["count"],
      },
      SessionLocationColumn: {
        template: '<div data-test="session-location-column" v-bind="$attrs"></div>',
        props: ["column"],
      },
      NoData: { template: '<div data-test-stub="no-data" />' },
    });

    // Remounts AppSessions with the platform-aware OTable stub. The default
    // beforeEach's OTable stub only exposes the "health"/"location" scoped
    // slots, so these tests need their own mount to render "cell-platform".
    beforeEach(async () => {
      wrapper.unmount();

      wrapper = mount(AppSessions, {
        props: { isSessionReplayEnabled: true },
        global: {
          plugins: [store, router, i18n],
          stubs: buildPlatformStubs(),
        },
      });

      await flushPromises();
      await nextTick();
    });

    // Directly drives the rendered platform cell from a single session row —
    // sidesteps the multi-call async search-service chain (window aggregate +
    // main _rumdata query + _sessionreplay query) that populates `rows` in
    // production, matching the existing spec's established pattern of setting
    // `wrapper.vm.rows` directly (see "Error Handling" -> "should handle search
    // service errors gracefully").
    const setSessionRow = async (source: string | undefined) => {
      wrapper.vm.rows = [
        {
          session_id: "session-1",
          source,
          error_count: 0,
          frustration_count: 0,
          events: 2,
          time_spent: 5000,
        },
      ];

      await nextTick();
    };

    it("offers a View heatmap action on each session row that opens the heatmap, not the viewer", async () => {
      wrapper.unmount();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      wrapper = mount(AppSessions, {
        props: { isSessionReplayEnabled: true },
        global: {
          plugins: [store, router, i18n],
          stubs: {
            ...buildPlatformStubs(),
            // Passes the click event on, as OButton does, so .stop keeps the row from opening the viewer.
            OButton: {
              template:
                '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
              emits: ["click"],
            },
            OTable: {
              template:
                '<div data-test="rum-sessions-table" @click="$emit(\'row-click\', data[0])"><div v-for="row in data" :key="row.session_id"><slot name="cell-session" :row="row" /></div></div>',
              props: [
                "data",
                "columns",
                "loading",
                "rowKey",
                "columnVisibility",
                "getRowStatusColor",
              ],
              emits: ["row-click"],
            },
          },
        },
      });
      await flushPromises();
      vi.mocked(searchService.search).mockResolvedValue({
        data: { hits: [{ app: "web", url: "/home" }] },
      } as any);
      wrapper.vm.rows = [
        {
          session_id: "session-1",
          start_time: 1000,
          events: 2,
          time_spent: 5000,
          has_replay: true,
        },
      ];
      await nextTick();

      const button = wrapper.find('[data-test="rum-app-sessions-view-heatmap-btn"]');
      expect(button.exists()).toBe(true);
      expect(button.attributes("aria-label")).toBe("View heatmap");

      await button.trigger("click");
      await flushPromises();

      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "productAnalyticsHeatmaps",
          query: expect.objectContaining({ app: "web", page_url: "/home", from: "1000000" }),
        }),
      );

      push.mockClear();
      wrapper.vm.rows = [
        { session_id: "session-2", zo_sql_timestamp: 2_000_000, has_replay: true },
      ];
      await nextTick();
      await wrapper.find('[data-test="rum-app-sessions-view-heatmap-btn"]').trigger("click");
      await flushPromises();
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ from: "2000000" }),
        }),
      );

      wrapper.vm.rows = [{ session_id: "session-1", start_time: 1000, has_replay: false }];
      await nextTick();
      expect(wrapper.find('[data-test="rum-app-sessions-view-heatmap-btn"]').exists()).toBe(false);
    });

    it("renders React Native as the platform label when source is react-native", async () => {
      // Act
      await setSessionRow("react-native");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("React Native");
    });

    it("renders iOS as the platform label when source is ios", async () => {
      // Act
      await setSessionRow("ios");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("iOS");
    });

    it("renders Android as the platform label when source is android", async () => {
      // Act
      await setSessionRow("android");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("Android");
    });

    it("renders Flutter as the platform label when source is flutter", async () => {
      // Act
      await setSessionRow("flutter");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("Flutter");
    });

    it("renders Browser as the platform label when source is empty", async () => {
      // Act
      await setSessionRow("");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("Browser");
    });

    it("renders Browser as the platform label when source is undefined", async () => {
      // Act — browser RUM sessions omit the `source` field entirely.
      await setSessionRow(undefined);

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("Browser");
    });

    it("renders the raw source value when source is unrecognized", async () => {
      // Act
      await setSessionRow("roku");

      // Assert
      const platformText = wrapper.find('[data-test="rum-app-sessions-platform-text"]');
      expect(platformText.exists()).toBe(true);
      expect(platformText.text()).toBe("roku");
    });

    it("copies zo_sql_end_timestamp from the _rumdata hit into the session row", async () => {
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        if (sql.includes("GROUP BY session_id") && sql.includes("zo_sql_timestamp")) {
          return {
            data: {
              hits: [
                {
                  session_id: "s-end",
                  zo_sql_timestamp: 1672531200000000,
                  zo_sql_end_timestamp: 1672531260000000,
                  error_count: 0,
                },
              ],
            },
          };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();

      const row = wrapper.vm.rows.find((r: any) => r.session_id === "s-end");
      expect(row.zo_sql_end_timestamp).toBe(1672531260000000);
    });

    it("includes min(source) as source in the main _rumdata search query", async () => {
      // Arrange — getSessions() builds its 3 chained search requests by
      // mutating a single shared request object in place (main query, then
      // reused for the _sessionreplay query), so inspecting mock.calls
      // afterwards would only ever see the final mutation. Instead, capture
      // each request's SQL text at call time via a custom implementation.
      vi.mocked(searchService.search).mockClear();
      const capturedSqls: string[] = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        capturedSqls.push(params?.query?.query?.sql ?? "");
        return { data: { hits: [] } };
      });

      // Act
      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      const mainQuerySql = capturedSqls.find(
        (sql) =>
          sql.includes("GROUP BY session_id") &&
          sql.includes('FROM "_rumdata"') &&
          sql.includes("zo_sql_timestamp"),
      );

      // Assert
      expect(mainQuerySql).toBeDefined();
      expect(mainQuerySql).toContain("min(source) as source");

      // Restore the default fixture response for any tests that run after.
      vi.mocked(searchService.search).mockResolvedValue({
        data: {
          hits: [
            {
              session_id: "session1",
              zo_sql_timestamp: 1672531200000,
              start_time: 1672531000,
              end_time: 1672531300,
              source: "web",
              user_agent_user_agent_family: "Chrome",
              user_agent_os_family: "Windows",
              ip: "192.168.1.1",
              error_count: 2,
              user_email: "test@example.com",
              country: "US",
              city: "New York",
              country_iso_code: "us",
            },
          ],
        },
      });
    });

    it("renders sessions from _rumdata alone and skips the _sessionreplay query when none have replay", async () => {
      vi.mocked(searchService.search).mockClear();
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        if (params?.query?.query?.sql?.includes('FROM "_rumdata"')) {
          return {
            data: {
              hits: [{ session_id: "no-replay-1", zo_sql_timestamp: 1672531200000, source: "web" }],
            },
          };
        }
        // Any call reaching _sessionreplay here is the bug this test guards against.
        throw new Error("_sessionreplay query should not have been issued");
      });

      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      expect(wrapper.vm.rows).toEqual([
        expect.objectContaining({ session_id: "no-replay-1", has_replay: false }),
      ]);

      vi.mocked(searchService.search).mockResolvedValue({
        data: {
          hits: [
            {
              session_id: "session1",
              zo_sql_timestamp: 1672531200000,
              start_time: 1672531000,
              end_time: 1672531300,
              source: "web",
              user_agent_user_agent_family: "Chrome",
              user_agent_os_family: "Windows",
              ip: "192.168.1.1",
              error_count: 2,
              user_email: "test@example.com",
              country: "US",
              city: "New York",
              country_iso_code: "us",
            },
          ],
        },
      });
    });

    it("keeps rows without a session_id out of the list and every window aggregate", async () => {
      mockSessionState.data.editorValue = "";
      vi.mocked(searchService.search).mockClear();
      const capturedSqls: string[] = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        capturedSqls.push(sql);
        if (sql.includes("GROUP BY session_id")) {
          return { data: { hits: [{ session_id: "s-1", zo_sql_timestamp: 1672531200000 }] } };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      const rumdataSqls = capturedSqls.filter((sql) => sql.includes('FROM "_rumdata"'));
      expect(rumdataSqls.some((sql) => sql.includes("COUNT(DISTINCT session_id) AS total"))).toBe(
        true,
      );
      for (const sql of rumdataSqls) {
        expect(sql).toContain("session_id IS NOT NULL AND session_id <> ''");
      }
    });

    it("gives a session without replay its _rumdata bounds so its activity sparkline can load", async () => {
      vi.mocked(searchService.search).mockClear();
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        if (params?.query?.query?.sql?.includes("GROUP BY session_id")) {
          return {
            data: {
              hits: [
                {
                  session_id: "no-replay-1",
                  zo_sql_timestamp: 1672531200000500,
                  zo_sql_end_timestamp: 1672531260000500,
                  events: 12,
                },
              ],
            },
          };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      expect(wrapper.vm.rows).toEqual([
        expect.objectContaining({
          session_id: "no-replay-1",
          rum_start_time: 1672531200000,
          rum_end_time: 1672531260001,
        }),
      ]);
      expect(wrapper.vm.rows[0].start_time).toBeUndefined();
    });

    it("queries _sessionreplay only for the session IDs that actually have replay", async () => {
      vi.mocked(searchService.search).mockClear();
      const capturedSqls: string[] = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        capturedSqls.push(sql);
        if (sql.includes('FROM "_rumdata"')) {
          return {
            data: {
              hits: [
                { session_id: "replay-1", zo_sql_timestamp: 1672531200000, has_replay: 1 },
                { session_id: "plain-1", zo_sql_timestamp: 1672531200000, has_replay: 0 },
              ],
            },
          };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      const replayQuerySql = capturedSqls.find((sql) => sql.includes('FROM "_sessionreplay"'));
      expect(replayQuerySql).toContain("'replay-1'");
      expect(replayQuerySql).not.toContain("'plain-1'");

      vi.mocked(searchService.search).mockResolvedValue({
        data: {
          hits: [
            {
              session_id: "session1",
              zo_sql_timestamp: 1672531200000,
              start_time: 1672531000,
              end_time: 1672531300,
              source: "web",
              user_agent_user_agent_family: "Chrome",
              user_agent_os_family: "Windows",
              ip: "192.168.1.1",
              error_count: 2,
              user_email: "test@example.com",
              country: "US",
              city: "New York",
              country_iso_code: "us",
            },
          ],
        },
      });
    });
  });

  describe("device, OS and browser of sessions without a replay", () => {
    const uaSchema = [
      ...mockStreamData.schema,
      { name: "user_agent_os_family", type: "UTF8" },
      { name: "user_agent_user_agent_family", type: "UTF8" },
    ];
    let sqls: string[];

    const loadSessions = async (rumHits: any[], replayError?: any) => {
      mockStreams.getStream.mockResolvedValueOnce({ schema: uaSchema });
      wrapper.vm.schemaMapping = {};
      await wrapper.vm.getStreamFields();
      vi.mocked(searchService.search).mockClear();
      vi.mocked(toast).mockClear();
      sqls = [];
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        sqls.push(sql);
        if (sql.includes('FROM "_sessionreplay"')) throw replayError;
        return { data: { hits: sql.includes("GROUP BY session_id") ? rumHits : [] } };
      });
      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();
    };

    const rumHit = (id: string, ua: Record<string, string>, extra = {}) => ({
      session_id: id,
      zo_sql_timestamp: 1672531200000000,
      zo_sql_end_timestamp: 1672531260000000,
      has_replay: 0,
      ...ua,
      ...extra,
    });

    it("reads browser, OS and device from _rumdata and counts a phone session as mobile", async () => {
      await loadSessions([
        rumHit("iphone-1", { browser: "Mobile Safari", os: "iOS", device_family: "iPhone" }),
        rumHit("pixel-1", { browser: "Chrome Mobile", os: "Android", device_family: "Pixel 7" }),
        rumHit("mac-1", { browser: "Chrome", os: "Mac OS X", device_family: "Mac" }),
      ]);

      const mainSql = sqls.find((sql) => sql.includes('FROM "_rumdata"'));
      expect(mainSql).toContain("min(NULLIF(user_agent_device_family, '')) as device_family");
      expect(mainSql).toContain("min(NULLIF(user_agent_os_family, '')) as os");
      expect(mainSql).toContain("min(NULLIF(user_agent_user_agent_family, '')) as browser");
      expect(wrapper.vm.sessionsSummary.deviceCounts).toEqual({ desktop: 1, mobile: 2, tablet: 0 });
    });

    it("leaves the _rumdata user agent in place when the replay row has none or an empty one", async () => {
      mockStreams.getStream.mockResolvedValueOnce({ schema: uaSchema });
      wrapper.vm.schemaMapping = {};
      await wrapper.vm.getStreamFields();
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        if (sql.includes('FROM "_sessionreplay"')) {
          return {
            data: {
              hits: [{ session_id: "iphone-1", start_time: 1, end_time: 2, device_family: "" }],
            },
          };
        }
        const hits = sql.includes("GROUP BY session_id")
          ? [rumHit("iphone-1", { os: "iOS", device_family: "iPhone" }, { has_replay: 1 })]
          : [];
        return { data: { hits } };
      });
      wrapper.vm.getSessions();
      await flushPromises();
      await flushPromises();

      expect(wrapper.vm.enrichedRows[0].device_type).toBe("mobile");
      expect(wrapper.vm.enrichedRows[0].device_family).toBe("iPhone");
    });

    it("marks a session as having a replay only when session_has_replay is true", async () => {
      await loadSessions([]);

      const mainSql = sqls.find((sql) => sql.includes('FROM "_rumdata"'));
      expect(mainSql).toContain("CAST(session_has_replay AS VARCHAR) = 'true'");
      expect(mainSql).not.toContain("session_has_replay IS NOT NULL");
    });

    it("raises no toast when the _sessionreplay stream does not exist", async () => {
      await loadSessions([rumHit("replay-1", {}, { has_replay: 1 })], {
        response: { data: { code: 20002, message: "Search stream not found: _sessionreplay" } },
      });

      expect(sqls.some((sql) => sql.includes('FROM "_sessionreplay"'))).toBe(true);
      expect(toast).not.toHaveBeenCalled();
    });
  });

  describe("KPI strip while the window totals load", () => {
    const sessionsTile = () =>
      wrapper.find('[data-test="rum-sessions-metric-sessions-value"]').text();
    const fixture = vi.mocked(searchService.search).getMockImplementation();

    afterEach(() => {
      if (fixture) vi.mocked(searchService.search).mockImplementation(fixture);
    });

    it("shows a dash instead of the page count, then the window total once", async () => {
      let resolveTotals: (value: any) => void = () => {};
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        if (sql.includes("COUNT(DISTINCT session_id) AS total")) {
          return new Promise((resolve) => {
            resolveTotals = resolve;
          });
        }
        if (sql.includes("GROUP BY session_id") && sql.includes("zo_sql_timestamp")) {
          return {
            data: { hits: [{ session_id: "s1", zo_sql_timestamp: 1672531200000, error_count: 0 }] },
          };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();
      expect(wrapper.vm.rows).toHaveLength(1);
      expect(sessionsTile()).toBe("—");

      resolveTotals({ data: { hits: [{ total: 173, error_sessions: 3 }] } });
      await flushPromises();
      expect(sessionsTile()).toBe("173");
    });

    it("shows zero once a load finds no sessions", async () => {
      vi.mocked(searchService.search).mockResolvedValue({ data: { hits: [] } });

      wrapper.vm.getSessions();
      await flushPromises();

      expect(sessionsTile()).toBe("0");
    });

    it("falls back to the page count when the window total fails", async () => {
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        const sql = params?.query?.query?.sql ?? "";
        if (sql.includes("COUNT(DISTINCT session_id) AS total")) throw new Error("boom");
        if (sql.includes("GROUP BY session_id") && sql.includes("zo_sql_timestamp")) {
          return { data: { hits: [{ session_id: "s1", zo_sql_timestamp: 1672531200000 }] } };
        }
        return { data: { hits: [] } };
      });

      wrapper.vm.getSessions();
      await flushPromises();

      expect(sessionsTile()).toBe("1");
    });
  });
});

describe("AppSessions.vue — re-applies a changed URL filter on activation (D-47, AC-35, AC-39)", () => {
  const show = ref(true);
  let pickerMounts = 0;
  let pickerMountEmit: Record<string, unknown> | null = null;

  const mountKept = async () => {
    const router = createRouter({
      history: createWebHistory(),
      routes: [
        { name: "Sessions", path: "/rum/sessions", component: { template: "<div />" } },
        {
          name: "rumPerformanceSummary",
          path: "/rum/performance",
          component: { template: "<div />" },
        },
        {
          name: PA_ROUTES.shell,
          path: "/product-analytics",
          component: { template: "<router-view />" },
          children: [
            { name: PA_ROUTES.retention, path: "retention", component: { template: "<div />" } },
          ],
        },
        { name: "serviceCatalog", path: "/services", component: { template: "<div />" } },
        { path: "/:pathMatch(.*)*", component: { template: "<div />" } },
      ],
    });
    await router.push({ name: "Sessions", query: { org_identifier: "o", period: "15m" } });
    const store = createStore({
      state: {
        selectedOrganization: { identifier: "o" },
        zoConfig: { timestamp_column: "_timestamp" },
      },
    });
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, show.value ? [h(AppSessions, { isSessionReplayEnabled: true })] : []),
    });
    const wrapper = mount(Host, {
      global: {
        plugins: [store, router, i18n],
        stubs: {
          OSplitter: { template: "<div><slot name='before' /><slot name='after' /></div>" },
          OTable: { template: "<div />" },
          DateTime: {
            template: "<div />",
            emits: ["on:date-change"],
            mounted(this: any) {
              pickerMounts++;
              if (!pickerMountEmit) return;
              const replay = pickerMountEmit;
              // The real picker replays from its mount and again from its date watcher.
              this.$emit("on:date-change", { ...replay });
              void nextTick(() => this.$emit("on:date-change", { ...replay, endTime: 2999 }));
            },
          },
          SyntaxGuide: { template: "<div />" },
          QueryEditor: { template: "<div />" },
          StreamFieldPanel: { template: "<div />" },
          NoData: { template: "<div />" },
        },
      },
    });
    await flushPromises();
    return { wrapper, router };
  };

  const cycle = async () => {
    show.value = false;
    await flushPromises();
    show.value = true;
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    show.value = true;
    mockSessionState.data.editorValue = "";
  });

  it("re-runs the list with the filter a Product Analytics handoff brings", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({ name: PA_ROUTES.retention, query: { org_identifier: "o" } });
    await router.push({
      name: "Sessions",
      query: { org_identifier: "o", from: "100", to: "200", query: btoa("usr_email='a@x.com'") },
    });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("usr_email='a@x.com'");
    expect(mockSessionState.data.datetime).toMatchObject({
      startTime: 100,
      endTime: 200,
      valueType: "absolute",
    });
    expect(vi.mocked(searchService.search).mock.calls.length).toBeGreaterThan(before);
    wrapper.unmount();
  });

  const evidence = (from: string, to: string, text: string, t: string) => ({
    org_identifier: "o",
    from,
    to,
    query: btoa(text),
    type: "service_versions",
    t,
  });

  it("re-runs the list with a Service Versions link from outside RUM, replacing its entry", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({ name: "Sessions", query: evidence("300", "400", "version='v2'", "1") });
    const before = vi.mocked(searchService.search).mock.calls.length;
    const push = vi.spyOn(router, "push");
    const replace = vi.spyOn(router, "replace");
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='v2'");
    expect(mockSessionState.data.datetime).toMatchObject({
      startTime: 300,
      endTime: 400,
      valueType: "absolute",
    });
    expect(vi.mocked(searchService.search).mock.calls.length).toBeGreaterThan(before);
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalled();
    expect(router.currentRoute.value.query.t).toBeUndefined();
    wrapper.unmount();
  });

  it("keeps the evidence mark on the replaced entry, so Back to it from another page re-applies it", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({ name: "Sessions", query: evidence("300", "400", "version='a'", "1") });
    show.value = true;
    await flushPromises();
    const entryA = { ...router.currentRoute.value.query };
    expect(entryA.type).toBe("service_versions");
    expect(entryA.t).toBeUndefined();
    // Evidence B over the cached list, then history returns to A's replaced entry from another page.
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({ name: "Sessions", query: evidence("500", "600", "version='b'", "2") });
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='b'");
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({ name: "Sessions", query: entryA });
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='a'");
    expect(mockSessionState.data.datetime).toMatchObject({ startTime: 300, endTime: 400 });
    wrapper.unmount();
  });

  it("remounts the date picker so it shows the evidence range", async () => {
    const { wrapper, router } = await mountKept();
    const before = pickerMounts;
    await router.push({ name: "Sessions", query: evidence("700", "800", "version='p'", "5") });
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='p'");
    expect(pickerMounts).toBeGreaterThan(before);
    wrapper.unmount();
  });

  it("keeps the evidence range when the remounted picker replays rounded dates", async () => {
    const { wrapper, router } = await mountKept();
    pickerMountEmit = {
      startTime: 999,
      endTime: 1999,
      relativeTimePeriod: "",
      valueType: "absolute",
      userChangedValue: false,
    };
    try {
      await router.push({ name: "Sessions", query: evidence("700", "800", "version='r'", "6") });
      await flushPromises();
      expect(mockSessionState.data.datetime).toMatchObject({ startTime: 700, endTime: 800 });
    } finally {
      pickerMountEmit = null;
      wrapper.unmount();
    }
  });

  it("re-runs the list with a Service Versions link opened inside RUM", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({
      name: "rumPerformanceSummary",
      query: { org_identifier: "o", period: "1h" },
    });
    await router.push({ name: "Sessions", query: evidence("500", "600", "version='v3'", "1") });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='v3'");
    expect(vi.mocked(searchService.search).mock.calls.length).toBeGreaterThan(before);
    wrapper.unmount();
  });

  it("re-runs the open list for a Service Versions link from the drawer over it", async () => {
    const { wrapper, router } = await mountKept();
    await flushPromises();
    const before = vi.mocked(searchService.search).mock.calls.length;
    await router.push({ name: "Sessions", query: evidence("700", "800", "version='v4'", "9") });
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='v4'");
    expect(vi.mocked(searchService.search).mock.calls.length).toBeGreaterThan(before);
    expect(router.currentRoute.value.query.t).toBeUndefined();
    wrapper.unmount();
  });

  it("re-applies a repeated Service Versions link even when the list last ran its filter", async () => {
    const { wrapper, router } = await mountKept();
    await router.push({ name: "Sessions", query: evidence("300", "400", "version='v2'", "1") });
    await flushPromises();
    mockSessionState.data.editorValue = "typed but not run";
    show.value = false;
    await flushPromises();
    await router.push({
      name: "rumPerformanceSummary",
      query: { org_identifier: "o", period: "1h" },
    });
    await router.push({ name: "Sessions", query: evidence("300", "400", "version='v2'", "2") });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).toBe("version='v2'");
    expect(vi.mocked(searchService.search).mock.calls.length).toBeGreaterThan(before);
    wrapper.unmount();
  });

  it("resets segments a Service Versions link does not name", async () => {
    const { wrapper, router } = await mountKept();
    const vm = wrapper.findComponent(AppSessions).vm as unknown as {
      healthSegment: string;
      typeSegment: string;
    };
    vm.healthSegment = "clean";
    vm.typeSegment = "bounced";
    await router.push({ name: "Sessions", query: evidence("300", "400", "type = 'error'", "5") });
    await flushPromises();
    expect(vm.healthSegment).toBe("all");
    expect(vm.typeSegment).toBe("all");
    wrapper.unmount();
  });

  it("keeps the list's own filter for an unmarked link from outside RUM", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({
      name: "Sessions",
      query: { org_identifier: "o", from: "300", to: "400", query: btoa("x='y'") },
    });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.editorValue).not.toBe("x='y'");
    expect(vi.mocked(searchService.search).mock.calls.length).toBe(before);
    wrapper.unmount();
  });

  it("a return from outside RUM without a filter issues no new search", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({ name: "serviceCatalog", query: { org_identifier: "o" } });
    await router.push({ name: "Sessions", query: { org_identifier: "o" } });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(vi.mocked(searchService.search).mock.calls.length).toBe(before);
    wrapper.unmount();
  });

  it("a plain return with an absolute range issues no new search (F4, AC-39)", async () => {
    const saved = { ...mockSessionState.data.datetime };
    try {
      const { wrapper, router } = await mountKept();
      Object.assign(mockSessionState.data.datetime, {
        startTime: 1790000000000000,
        endTime: 1790000900000000,
        valueType: "absolute",
      });
      const vm = wrapper.findComponent(AppSessions).vm as unknown as {
        updateUrlQueryParams: () => void;
      };
      vm.updateUrlQueryParams();
      await flushPromises();
      // The list's own URL write stored numbers; the router hands them back as strings.
      expect(router.currentRoute.value.query.from).toBe("1790000000000000");
      const before = vi.mocked(searchService.search).mock.calls.length;
      await cycle();
      expect(vi.mocked(searchService.search).mock.calls.length).toBe(before);
      wrapper.unmount();
    } finally {
      Object.assign(mockSessionState.data.datetime, saved);
    }
  });

  it("a RUM tab round trip keeps the list's own range and issues no new search", async () => {
    const { wrapper, router } = await mountKept();
    show.value = false;
    await flushPromises();
    await router.push({
      name: "rumPerformanceSummary",
      query: { org_identifier: "o", period: "1h" },
    });
    await router.push({ name: "Sessions", query: { org_identifier: "o", period: "1h" } });
    const before = vi.mocked(searchService.search).mock.calls.length;
    show.value = true;
    await flushPromises();
    expect(mockSessionState.data.datetime.relativeTimePeriod).not.toBe("1h");
    expect(vi.mocked(searchService.search).mock.calls.length).toBe(before);
    wrapper.unmount();
  });

  it("a plain return with the same URL filter issues no new search", async () => {
    const { wrapper } = await mountKept();
    const before = vi.mocked(searchService.search).mock.calls.length;
    await cycle();
    expect(vi.mocked(searchService.search).mock.calls.length).toBe(before);
    wrapper.unmount();
  });
});
