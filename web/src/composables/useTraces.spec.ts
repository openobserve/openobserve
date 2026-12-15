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
import { nextTick } from "vue";
import { createMemoryHistory, createRouter, useRouter } from "vue-router";
import { flushPromises } from "@vue/test-utils";
import { trackPendingNavigation } from "@/utils/pendingNavigation";
import i18nInstance from "@/locales";
import type { TranslateFn } from "@/types/i18n";

const t = (i18nInstance.global as any).t as TranslateFn;

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn();
const mockStoreDispatch = vi.fn();
const mockCurrentRoute = {
  value: {
    query: { trace_id: "trace-abc", span_id: "span-xyz" },
  } as { name?: string; query: Record<string, unknown> },
};

vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: vi.fn(() => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    currentRoute: mockCurrentRoute,
  })),
}));

// The span/trace id column names are org-configurable. Kept as one stable
// mutable object so tests can repoint them and prove the query builders read
// settings rather than hardcoding the defaults.
const { mockOrgSettings } = vi.hoisted(() => ({
  mockOrgSettings: {
    span_id_field_name: "span_id",
    trace_id_field_name: "trace_id",
  } as Record<string, string | undefined>,
}));

vi.mock("vuex", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    useStore: vi.fn(() => ({
      state: {
        selectedOrganization: { identifier: "test-org" },
        zoConfig: { timestamp_column: "_timestamp", sql_reserved_keywords: [] },
        organizationData: {
          organizationSettings: mockOrgSettings,
        },
      },
      dispatch: mockStoreDispatch,
    })),
  };
});

vi.mock("@/utils/clipboard", () => ({
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));

// useLocalTraceFilterField behaves like a ref: called with no args it returns the
// current value; called with an arg it writes the new value.  We simulate that
// contract so tests can inspect what was written.
// vi.hoisted() ensures these declarations are available when vi.mock() factories run.
const { localTraceFilterStore, mockUseLocalTraceFilterField } = vi.hoisted(() => {
  const localTraceFilterStore = { value: {} as Record<string, any> };
  const mockUseLocalTraceFilterField = vi.fn((newVal?: any) => {
    if (newVal !== undefined) {
      localTraceFilterStore.value = newVal;
    }
    return localTraceFilterStore;
  });
  return { localTraceFilterStore, mockUseLocalTraceFilterField };
});

vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    b64EncodeStandard: vi.fn((s: string) => `b64std:${s}`),
    b64EncodeUnicode: vi.fn((s: string) => `b64uni:${s}`),
    useLocalTraceFilterField: mockUseLocalTraceFilterField,
  };
});

vi.mock("@/utils/traces/traceColors", () => ({
  getSpanColorHex: vi.fn((index: number) => `#color-${index}`),
}));

// navigateToCorrelatedLogs resolves field names through the org's semantic
// groups; tests drive that lookup by setting mockSemanticGroups.
const { mockLoadSemanticGroups, mockSemanticGroups } = vi.hoisted(() => {
  const mockSemanticGroups = { value: [] as any[] };
  const mockLoadSemanticGroups = vi.fn(async () => mockSemanticGroups.value);
  return { mockLoadSemanticGroups, mockSemanticGroups };
});

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: vi.fn(() => ({
    loadSemanticGroups: mockLoadSemanticGroups,
  })),
}));

// navigateToCorrelatedLogs counts span logs first and falls back to the trace's logs when none.
const { mockSearch, mockShowInfoNotification, mockToast } = vi.hoisted(() => ({
  mockSearch: vi.fn(),
  mockShowInfoNotification: vi.fn(),
  mockToast: vi.fn(),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/services/search", () => ({
  default: { search: mockSearch },
}));

vi.mock("@/composables/useNotifications", () => ({
  default: vi.fn(() => ({ showInfoNotification: mockShowInfoNotification })),
}));

// Mock serviceColorRegistry so the singleton internal registry does not
// leak state between tests.  The composable imports
//   `import { getOrSetServiceColor as registryGetOrSetServiceColor }`
// which we replace with a controlled fn that delegates to the mocked
// getSpanColorHex.
const { mockRegistryGetOrSetServiceColor } = vi.hoisted(() => {
  const localRegistry = new Map<string, string>();
  let localColorIndex = 0;
  const mockRegistryGetOrSetServiceColor = vi.fn((name: string) => {
    if (!name) return "";
    if (!localRegistry.has(name)) {
      // Delegate to the mocked getSpanColorHex — but since we can't
      // reference it inside a hoisted factory, we use a simple formula.
      localRegistry.set(name, `#color-${localColorIndex}`);
      localColorIndex++;
    }
    return localRegistry.get(name)!;
  });
  return { mockRegistryGetOrSetServiceColor };
});

vi.mock("@/utils/traces/serviceColorRegistry", () => ({
  getOrSetServiceColor: mockRegistryGetOrSetServiceColor,
  clearServiceColorRegistry: vi.fn(),
}));

import { getSpanColorHex } from "@/utils/traces/traceColors";
import { copyToClipboard } from "@/utils/clipboard";
import useTraces, { DEFAULT_TRACE_COLUMNS } from "./useTraces";
import { encodeColumns } from "@/composables/useLogs/useLogsUrl";

// ---------------------------------------------------------------------------

describe("useTraces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Re-implement getSpanColorHex after clearAllMocks so it still returns valid colors
    vi.mocked(getSpanColorHex).mockImplementation((index: number) => `#color-${index}`);
    // Re-implement registryGetOrSetServiceColor with a fresh internal state
    const localRegistry = new Map<string, string>();
    let localColorIndex = 0;
    mockRegistryGetOrSetServiceColor.mockImplementation((name: string) => {
      if (!name) return "";
      if (!localRegistry.has(name)) {
        localRegistry.set(name, `#color-${localColorIndex}`);
        localColorIndex++;
      }
      return localRegistry.get(name)!;
    });
    // Reset the in-memory localStorage simulation
    localTraceFilterStore.value = {};
    // Re-wire the mock after clearAllMocks so it still has the implementation
    mockUseLocalTraceFilterField.mockImplementation((newVal?: any) => {
      if (newVal !== undefined) {
        localTraceFilterStore.value = newVal;
      }
      return localTraceFilterStore;
    });
    mockSemanticGroups.value = [];
    mockLoadSemanticGroups.mockImplementation(async () => mockSemanticGroups.value);
    mockOrgSettings.span_id_field_name = "span_id";
    mockOrgSettings.trace_id_field_name = "trace_id";
    // Reset shared singleton state before each test
    const { resetSearchObj } = useTraces();
    resetSearchObj();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Return value structure
  // -------------------------------------------------------------------------
  describe("return value structure", () => {
    it("exposes all expected properties and functions", () => {
      const inst = useTraces();

      expect(inst).toHaveProperty("searchObj");
      expect(inst).toHaveProperty("resetSearchObj");
      expect(inst).toHaveProperty("updatedLocalLogFilterField");
      expect(inst).toHaveProperty("loadLocalLogFilterField");
      expect(inst).toHaveProperty("getUrlQueryParams");
      expect(inst).toHaveProperty("copyTracesUrl");
      expect(inst).toHaveProperty("buildQueryDetails");
      expect(inst).toHaveProperty("navigateToLogs");
      expect(inst).toHaveProperty("tracesShareURL");
      expect(inst).toHaveProperty("formatTracesMetaData");
      expect(inst).toHaveProperty("setServiceColors"); // [auto-generated]
      expect(inst).toHaveProperty("getOrSetServiceColor");
    });
  });

  // -------------------------------------------------------------------------
  // resetSearchObj — state after reset
  // -------------------------------------------------------------------------
  describe("resetSearchObj", () => {
    it("clears errorMsg", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.errorMsg = "some error";
      resetSearchObj();
      expect(searchObj.data.errorMsg).toBe("");
    });

    it("forgets the last run, so a new org shows no pending Run", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.meta.lastRunSignature = "ran";
      resetSearchObj();
      expect(searchObj.meta.lastRunSignature).toBeNull();
    });

    it("clears searchApplied, so a new org does not mount the Rate/Duration panels before a run", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.searchApplied = true;
      resetSearchObj();
      expect(searchObj.searchApplied).toBe(false);
    });

    it("clears errorDetail", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.errorDetail = "detail";
      resetSearchObj();
      expect(searchObj.data.errorDetail).toBe("");
    });

    it("resets streamLists to empty array", () => {
      const { searchObj, resetSearchObj } = useTraces();
      (searchObj.data.stream.streamLists as any) = [{ label: "s", value: "s" }];
      resetSearchObj();
      expect(searchObj.data.stream.streamLists).toEqual([]);
    });

    it("resets selectedStream to empty label/value", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.stream.selectedStream = { label: "svc", value: "svc" };
      resetSearchObj();
      expect(searchObj.data.stream.selectedStream).toEqual({
        label: "",
        value: "",
      });
    });

    it("resets selectedStreamFields to empty array", () => {
      const { searchObj, resetSearchObj } = useTraces();
      (searchObj.data.stream.selectedStreamFields as any) = [{ name: "f" }];
      resetSearchObj();
      expect(searchObj.data.stream.selectedStreamFields).toEqual([]);
    });

    it("resets sortedQueryResults to empty array", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.sortedQueryResults = [{ id: 1 }];
      resetSearchObj();
      expect(searchObj.data.sortedQueryResults).toEqual([]);
    });

    it("resets query to empty string", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.query = "SELECT *";
      resetSearchObj();
      expect(searchObj.data.query).toBe("");
    });

    it("resets editorValue to empty string", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.editorValue = "some editor content";
      resetSearchObj();
      expect(searchObj.data.editorValue).toBe("");
    });

    it("resets sqlMode to false", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.meta.sqlMode = true;
      resetSearchObj();
      expect(searchObj.meta.sqlMode).toBe(false);
    });

    it("resets runQuery to false", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.runQuery = true;
      resetSearchObj();
      expect(searchObj.runQuery).toBe(false);
    });

    it("resets histogram to object with xData and yData arrays", () => {
      const { searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      expect(searchObj.data.histogram).toMatchObject({
        xData: [],
        yData: [],
        chartParams: {
          title: "",
          unparsed_x_data: [],
          timezone: "",
        },
      });
    });

    it("resets isLoadingTraceDetails to false", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.traceDetails.isLoadingTraceDetails = true;
      resetSearchObj();
      expect(searchObj.data.traceDetails.isLoadingTraceDetails).toBe(false);
    });

    it("resets isLoadingTraceMeta to false", () => {
      const { searchObj, resetSearchObj } = useTraces();
      searchObj.data.traceDetails.isLoadingTraceMeta = true;
      resetSearchObj();
      expect(searchObj.data.traceDetails.isLoadingTraceMeta).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Initial state / config structure
  // -------------------------------------------------------------------------
  describe("initial state structure", () => {
    it("config.splitterModel is 20", () => {
      const { searchObj } = useTraces();
      expect(searchObj.config.splitterModel).toBe(20);
    });

    it("has no refresh-interval state: the traces page never rendered that control", () => {
      const { searchObj } = useTraces();
      expect(searchObj.config).not.toHaveProperty("refreshTimes");
      expect(searchObj.meta).not.toHaveProperty("refreshInterval");
      expect(searchObj.meta).not.toHaveProperty("refreshIntervalLabel");
    });

    it("meta.resultGrid default sortBy is start_time", () => {
      const { searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      // sortBy is on the object definition, not reset; check structural value
      expect(searchObj.meta.resultGrid.sortBy).toBe("start_time");
    });

    it("meta.resultGrid default sortOrder is desc", () => {
      const { searchObj } = useTraces();
      expect(searchObj.meta.resultGrid.sortOrder).toBe("desc");
    });

    it("data.datetime has relativeTimePeriod 15m and type relative", () => {
      const { searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      expect(searchObj.data.datetime.relativeTimePeriod).toBe("15m");
      expect(searchObj.data.datetime.type).toBe("relative");
    });

    it("data.searchAround.size is 10", () => {
      const { searchObj } = useTraces();
      expect(searchObj.data.searchAround.size).toBe(10);
    });

    it("meta.searchMode defaults to spans", () => {
      const { searchObj } = useTraces();
      expect(searchObj.meta.searchMode).toBe("spans");
    });
  });

  // -------------------------------------------------------------------------
  // getUrlQueryParams
  // -------------------------------------------------------------------------
  describe("getUrlQueryParams", () => {
    it("keeps the anomaly banner parameters of the current URL", () => {
      const saved = mockCurrentRoute.value.query;
      mockCurrentRoute.value.query = {
        ...saved,
        from_anomaly: "a1",
        anomaly_filter_applied: "0",
        anomaly_measure: "count(*) per 15 min",
      };
      try {
        const { getUrlQueryParams, resetSearchObj } = useTraces();
        resetSearchObj();
        const params = getUrlQueryParams(false);
        expect(params.from_anomaly).toBe("a1");
        expect(params.anomaly_filter_applied).toBe("0");
        expect(params.anomaly_measure).toBe("count(*) per 15 min");
      } finally {
        mockCurrentRoute.value.query = saved;
      }
    });

    describe("Drill down in the share link", () => {
      const drillDownQuery = {
        drilldown: "true",
        drilldown_sel: "1000-2000",
        drilldown_dur: "500-",
        drilldown_baseline: "before",
        drilldown_preset: "errors",
        drilldown_dims: "service_name",
      };
      const withRoute = (
        route: { name?: string; query: Record<string, unknown> },
        run: () => void,
      ) => {
        const saved = mockCurrentRoute.value;
        mockCurrentRoute.value = route;
        try {
          run();
        } finally {
          mockCurrentRoute.value = saved;
        }
      };

      it("carries the open Drill down's keys so the link reopens it", () =>
        withRoute({ name: "traces", query: drillDownQuery }, () => {
          const { getUrlQueryParams, resetSearchObj } = useTraces();
          resetSearchObj();
          expect(getUrlQueryParams(true)).toMatchObject(drillDownQuery);
        }));

      it("leaves stray keys out when the link does not open Drill down", () =>
        withRoute({ name: "traces", query: { drilldown_sel: "1000-2000" } }, () => {
          const { getUrlQueryParams, resetSearchObj } = useTraces();
          resetSearchObj();
          expect(getUrlQueryParams(true)).not.toHaveProperty("drilldown_sel");
        }));

      it("leaves them out of the page's own URL writes", () =>
        withRoute({ name: "traces", query: drillDownQuery }, () => {
          const { getUrlQueryParams, resetSearchObj } = useTraces();
          resetSearchObj();
          expect(getUrlQueryParams(false)).not.toHaveProperty("drilldown");
        }));

      it("leaves them out in SQL mode, where Drill down is unavailable", () =>
        withRoute({ name: "traces", query: drillDownQuery }, () => {
          const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
          resetSearchObj();
          searchObj.meta.sqlMode = true;
          expect(getUrlQueryParams(true)).not.toHaveProperty("drilldown");
        }));

      it("leaves them out of a link from another route, like trace details", () =>
        withRoute({ name: "traceDetails", query: drillDownQuery }, () => {
          const { getUrlQueryParams, resetSearchObj } = useTraces();
          resetSearchObj();
          expect(getUrlQueryParams(true)).not.toHaveProperty("drilldown_sel");
        }));
    });

    it("includes stream from selectedStream.value", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.stream.selectedStream = { label: "s", value: "my-stream" };
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      const params = getUrlQueryParams(false);
      expect(params.stream).toBe("my-stream");
    });

    it("includes period when type is relative and getShareLink is false", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "30m",
        startTime: 0,
        endTime: 0,
      };

      const params = getUrlQueryParams(false);
      expect(params.period).toBe("30m");
    });

    it("shares the picker override only for the filter that used it", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.searchMode = "traces";
      searchObj.data.queryPayload = { use_picker_range: true };
      searchObj.data.editorValue = "trace_id='abc'";
      searchObj.data.appliedEditorValue = searchObj.data.editorValue;
      expect(getUrlQueryParams(true).use_picker_range).toBe("true");
      searchObj.data.editorValue = "service_name='api'";
      expect(getUrlQueryParams(true).use_picker_range).toBeUndefined();
      searchObj.data.queryPayload = {};
      searchObj.meta.searchMode = "spans";
      resetSearchObj();
    });

    it("includes from/to when type is relative and getShareLink is true", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 1000,
        endTime: 2000,
      };

      const params = getUrlQueryParams(true);
      expect(params.from).toBe(1000);
      expect(params.to).toBe(2000);
    });

    it("includes from/to when type is absolute", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.datetime = {
        type: "absolute",
        relativeTimePeriod: "",
        startTime: 5000,
        endTime: 9000,
      };

      const params = getUrlQueryParams(false);
      expect(params.from).toBe(5000);
      expect(params.to).toBe(9000);
    });

    it("includes org_identifier from store", () => {
      const { getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      const params = getUrlQueryParams(false);
      expect(params.org_identifier).toBe("test-org");
    });

    it("includes trace_id from current route query", () => {
      const { getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      const params = getUrlQueryParams(false);
      expect(params.trace_id).toBe("trace-abc");
    });

    it("includes span_id from current route query when present", () => {
      const { getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      const params = getUrlQueryParams(false);
      expect(params.span_id).toBe("span-xyz");
    });

    it("includes tab=spans without the legacy search_mode parameter", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.searchMode = "spans";
      const params = getUrlQueryParams(false);
      expect(params.tab).toBe("spans");
      expect(params.search_mode).toBeUndefined();
    });

    it("includes tab=traces when searchMode is traces", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.searchMode = "traces";
      const params = getUrlQueryParams(false);
      expect(params.tab).toBe("traces");
      expect(params.search_mode).toBeUndefined();
    });

    it("includes tab=service-graph when searchMode is service-graph", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.searchMode = "service-graph";
      const params = getUrlQueryParams(false);
      expect(params.tab).toBe("service-graph");
      expect(params.search_mode).toBeUndefined();
    });

    it("encodes editorValue as base64 in query param", () => {
      const { searchObj, getUrlQueryParams, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.editorValue = "SELECT * FROM traces";
      const params = getUrlQueryParams(false);
      expect(params.query).toBe("b64uni:SELECT * FROM traces");
    });
  });

  // -------------------------------------------------------------------------
  // buildQueryDetails
  // -------------------------------------------------------------------------
  describe("buildQueryDetails", () => {
    it("returns object with stream, from, to, refresh, query, orgIdentifier", () => {
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["default"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace-abc",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const span = { spanId: "span-1", startTimeMs: 1000, endTimeMs: 2000 };
      const details = buildQueryDetails(span, true);

      expect(details).toHaveProperty("stream");
      expect(details).toHaveProperty("from");
      expect(details).toHaveProperty("to");
      expect(details).toHaveProperty("refresh");
      expect(details).toHaveProperty("query");
      expect(details).toHaveProperty("orgIdentifier");
    });

    it("builds span query using span_id_field_name and trace_id_field_name", () => {
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["my-logs"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace-xyz",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const span = { spanId: "s1", startTimeMs: 1000, endTimeMs: 2000 };
      const details = buildQueryDetails(span, true);

      // query should be b64std-encoded
      expect(String(details.query)).toContain("b64std:");
    });

    it("builds trace query (isSpan=false) using trace_id only", () => {
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace-xyz",
        trace_start_time: 0,
        trace_end_time: 0,
      };
      searchObj.data.traceDetails.selectedLogStreams = [] as any;

      const span = { startTimeMs: 100, endTimeMs: 200 };
      const details = buildQueryDetails(span, false);

      expect(String(details.query)).toContain("b64std:");
    });

    it("names the id columns from the org's configured field names", () => {
      mockOrgSettings.span_id_field_name = "custom_span_col";
      mockOrgSettings.trace_id_field_name = "custom_trace_col";
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["my-logs"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace-xyz",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const details = buildQueryDetails({ spanId: "s1", start_time: 1000, end_time: 2000 }, true);

      expect(String(details.query).replace(/^b64std:/, "")).toBe(
        "custom_span_col='s1' AND custom_trace_col='trace-xyz'",
      );
    });

    // Regression: an ingested span/trace id containing a literal ' must not
    // break out of the quoted SQL literal.
    it("escapes an embedded single quote in the span and trace ids", () => {
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["my-logs"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace'xyz",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const details = buildQueryDetails({ spanId: "s'1", start_time: 1000, end_time: 2000 }, true);

      expect(String(details.query).replace(/^b64std:/, "")).toBe(
        "span_id='s''1' AND trace_id='trace''xyz'",
      );
    });

    // Regression: the field names were previously interpolated as
    // String(settings.span_id_field_name) with no fallback, so an org missing
    // the setting produced a column literally named "undefined".
    it("falls back to span_id/trace_id instead of an 'undefined' column", () => {
      mockOrgSettings.span_id_field_name = undefined;
      mockOrgSettings.trace_id_field_name = undefined;
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["my-logs"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "trace-xyz",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const query = String(
        buildQueryDetails({ spanId: "s1", start_time: 1000, end_time: 2000 }, true).query,
      ).replace(/^b64std:/, "");

      expect(query).not.toContain("undefined");
      expect(query).toBe("span_id='s1' AND trace_id='trace-xyz'");
    });

    it("joins multiple log streams with comma", () => {
      const { searchObj, buildQueryDetails, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.traceDetails.selectedLogStreams = ["stream-a", "stream-b"] as any;
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "t",
        trace_start_time: 0,
        trace_end_time: 0,
      };

      const span = { spanId: "s", startTimeMs: 100, endTimeMs: 200 };
      const details = buildQueryDetails(span, true);

      expect(details.stream).toBe("stream-a,stream-b");
    });
  });

  // -------------------------------------------------------------------------
  // navigateToLogs
  // -------------------------------------------------------------------------
  describe("navigateToLogs", () => {
    it("calls router.push with /logs path", async () => {
      const { navigateToLogs } = useTraces();
      await navigateToLogs({
        stream: "default",
        from: 1000,
        to: 2000,
        refresh: 0,
        query: "abc",
        orgIdentifier: "test-org",
      });

      expect(mockRouterPush).toHaveBeenCalledWith(expect.objectContaining({ path: "/logs" }));
    });

    it("passes all query parameters to router.push", async () => {
      const { navigateToLogs } = useTraces();
      await navigateToLogs({
        stream: "my-stream",
        from: 500,
        to: 1000,
        refresh: 0,
        query: "encoded",
        orgIdentifier: "my-org",
      });

      const callArg = mockRouterPush.mock.calls[0][0];
      expect(callArg.query.stream).toBe("my-stream");
      expect(callArg.query.org_identifier).toBe("my-org");
      expect(callArg.query.query).toBe("encoded");
    });
  });

  // -------------------------------------------------------------------------
  // navigateToCorrelatedLogs
  // -------------------------------------------------------------------------
  describe("navigateToCorrelatedLogs", () => {
    const correlationProps = (filters: Record<string, string> = {}) => ({
      logStreams: [{ stream_name: "app-logs", filters }],
      timeRange: { startTime: 1000, endTime: 2000 },
    });

    // b64EncodeUnicode is mocked as `b64uni:<input>`, so the pushed query param
    // carries the raw WHERE clause.
    const pushedQuery = () =>
      String(mockRouterPush.mock.calls[0][0].query.query).replace(/^b64uni:/, "");

    const selectSpan = (spanId: string | null, traceId: string | null) => {
      const { searchObj } = useTraces();
      searchObj.data.traceDetails.selectedSpanId = spanId;
      searchObj.data.traceDetails.selectedTrace = traceId
        ? { trace_id: traceId, trace_start_time: 0, trace_end_time: 0 }
        : null;
    };

    // o2-enterprise#1280: without the reset, a second View Logs re-showed the first span's logs.
    it("resets the logs page before every View Logs navigation, one span after another", async () => {
      mockSearch.mockResolvedValue({ data: { hits: [{ zo_count: 3 }] } });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-A", "trace-A");
      await navigateToCorrelatedLogs({
        ...correlationProps(),
        timeRange: { startTime: 1000, endTime: 2000 },
      });
      selectSpan("span-B", "trace-B");
      await navigateToCorrelatedLogs({
        ...correlationProps(),
        timeRange: { startTime: 3000, endTime: 4000 },
      });

      const resetOrder = mockStoreDispatch.mock.calls
        .map((call, i) => ({ call, order: mockStoreDispatch.mock.invocationCallOrder[i] }))
        .filter(({ call }) => call[0] === "logs/setIsInitialized" && call[1] === false)
        .map(({ order }) => order);
      const pushOrder = mockRouterPush.mock.invocationCallOrder;
      expect(pushOrder).toHaveLength(2);
      expect(resetOrder).toHaveLength(2);
      expect(resetOrder[0]).toBeLessThan(pushOrder[0]);
      expect(resetOrder[1]).toBeGreaterThan(pushOrder[0]);
      expect(resetOrder[1]).toBeLessThan(pushOrder[1]);

      const pushed = mockRouterPush.mock.calls.map((c) => c[0].query);
      expect(String(pushed[0].query)).toContain("trace_id = 'trace-A'");
      expect(pushed[0]).toMatchObject({ from: "1000", to: "2000" });
      expect(String(pushed[1].query)).toContain("trace_id = 'trace-B'");
      expect(pushed[1]).toMatchObject({ from: "3000", to: "4000" });
    });

    const streams = (...names: string[]) => ({
      logStreams: names.map((stream_name) => ({ stream_name, filters: {} })),
      timeRange: { startTime: 1000, endTime: 2000 },
      traceTimeRange: { startTime: 500, endTime: 9000 },
    });
    const countFor = (stream: string, count: number) => (req: any) =>
      req.query.query.sql.includes(`FROM ${stream} `)
        ? Promise.resolve({ data: { hits: [{ zo_count: count }] } })
        : undefined;
    const badRequest = () =>
      Promise.reject({
        response: { status: 400, data: { message: "Field 'trace_id' does not exist" } },
      });

    beforeEach(() => {
      mockSearch.mockResolvedValue({ data: { hits: [{ zo_count: 3 }] } });
    });

    it("counts each eligible stream by trace id over the trace's window and opens the ones that hold it on that same window", async () => {
      mockSearch.mockImplementation(
        (req: any) =>
          countFor("app_logs", 4)(req) ?? Promise.resolve({ data: { hits: [{ zo_count: 0 }] } }),
      );
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-c", "trace-c");

      const outcome = await navigateToCorrelatedLogs(
        streams("_o2_db_stats", "app_logs", "web_logs"),
      );

      expect(outcome).toBe("opened");
      const sqls = mockSearch.mock.calls.map((c: any[]) => c[0].query.query.sql);
      expect(sqls).toEqual([
        "SELECT count(*) AS zo_count FROM app_logs WHERE trace_id = 'trace-c'",
        "SELECT count(*) AS zo_count FROM web_logs WHERE trace_id = 'trace-c'",
      ]);
      expect(mockSearch.mock.calls[0][0].org_identifier).toBe("test-org");
      expect(mockSearch.mock.calls[0][0].query.query).toMatchObject({
        start_time: 500,
        end_time: 9000,
      });
      expect(pushedQuery()).toBe("trace_id = 'trace-c'");
      expect(mockRouterPush.mock.calls[0][0].query).toMatchObject({
        stream: "app_logs",
        from: "500",
        to: "9000",
      });
      expect(mockShowInfoNotification).not.toHaveBeenCalled();
    });

    it("counts and opens on the span's window when the trace's window is unknown", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-u", "trace-u");

      await navigateToCorrelatedLogs(correlationProps());

      expect(mockSearch.mock.calls[0][0].query.query).toMatchObject({
        start_time: 1000,
        end_time: 2000,
      });
      expect(mockRouterPush.mock.calls[0][0].query).toMatchObject({ from: "1000", to: "2000" });
    });

    it("opens Logs on a window holding the log the count found, even outside the span's window", async () => {
      const logTimestamp = 8000;
      mockSearch.mockImplementation(async (req: any) => {
        const { start_time, end_time } = req.query.query;
        const inside = start_time <= logTimestamp && end_time >= logTimestamp;
        return { data: { hits: [{ zo_count: inside ? 1 : 0 }] } };
      });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("child-span", "trace-c");

      expect(await navigateToCorrelatedLogs(streams("app_logs"))).toBe("opened");
      const opened = mockRouterPush.mock.calls[0][0].query;
      expect(Number(opened.from)).toBeLessThanOrEqual(logTimestamp);
      expect(Number(opened.to)).toBeGreaterThanOrEqual(logTimestamp);
    });

    it("drops the stream dimension filters once the trace id is known", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-1", "trace-1");

      await navigateToCorrelatedLogs(correlationProps({ k8s_namespace_name: "prod" }));

      expect(pushedQuery()).toBe("trace_id = 'trace-1'");
    });

    it("keeps the stream dimension filters and the span id when there is no trace id, without probing", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-1b", null);

      const outcome = await navigateToCorrelatedLogs(
        correlationProps({ k8s_namespace_name: "prod" }),
      );

      expect(outcome).toBe("opened");
      expect(pushedQuery()).toBe("k8s_namespace_name = 'prod' and span_id = 'span-1b'");
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it("matches a stream dimension filter on each alias of it the stream holds", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-1c", null);

      await navigateToCorrelatedLogs({
        ...correlationProps(),
        logStreams: [
          {
            stream_name: "app-logs",
            filters: { namespace: "prod" },
            filter_aliases: { namespace: ["k8s_namespace_name"] },
          },
        ],
      });

      expect(pushedQuery()).toBe(
        "(namespace = 'prod' or k8s_namespace_name = 'prod') and span_id = 'span-1c'",
      );
    });

    it("stays put and reports none when no stream holds the trace", async () => {
      mockSearch.mockResolvedValue({ data: { hits: [{ zo_count: 0 }] } });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-f", "trace-f");

      const outcome = await navigateToCorrelatedLogs(streams("app_logs", "web_logs"));

      expect(outcome).toBe("none");
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockShowInfoNotification).not.toHaveBeenCalled();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("leaves out a stream whose probe answers 4xx and opens the one that holds the trace", async () => {
      mockSearch.mockImplementation((req: any) => countFor("app_logs", 2)(req) ?? badRequest());
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-k", "trace-k");

      const outcome = await navigateToCorrelatedLogs(streams("web_logs", "app_logs"));

      expect(outcome).toBe("opened");
      expect(mockRouterPush.mock.calls[0][0].query.stream).toBe("app_logs");
    });

    it("reports a denied probe as a failure, not as a stream without logs", async () => {
      const denied = { response: { status: 403, data: { message: "Forbidden" } } };
      mockSearch.mockRejectedValue(denied);
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-denied", "trace-denied");

      expect(await navigateToCorrelatedLogs(streams("private_logs"))).toEqual({
        failed: true,
        error: denied,
      });
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("opens the stream that holds the trace even when another probe is denied", async () => {
      mockSearch.mockImplementation(
        (req: any) => countFor("app_logs", 2)(req) ?? Promise.reject({ response: { status: 403 } }),
      );
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-d2", "trace-d2");

      expect(await navigateToCorrelatedLogs(streams("private_logs", "app_logs"))).toBe("opened");
      expect(mockRouterPush.mock.calls[0][0].query.stream).toBe("app_logs");
    });

    it("reports none when every probe answers 4xx", async () => {
      mockSearch.mockImplementation(() => badRequest());
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-e", "trace-e");

      const outcome = await navigateToCorrelatedLogs(streams("app_logs", "web_logs"));

      expect(outcome).toBe("none");
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("stops waiting for a stream that never answers and opens the counted ones", async () => {
      vi.useFakeTimers();
      try {
        mockSearch.mockImplementation(
          (req: any) =>
            countFor("app_logs", 4)(req) ??
            new Promise((_, reject) =>
              req.signal.addEventListener("abort", () => reject(new Error("aborted"))),
            ),
        );
        const { navigateToCorrelatedLogs } = useTraces();
        selectSpan("span-h", "trace-h");

        const done = navigateToCorrelatedLogs(streams("app_logs", "hung_logs"));
        await vi.advanceTimersByTimeAsync(5000);
        await done;

        expect(mockSearch.mock.calls[1][0].signal.aborted).toBe(true);
        expect(mockRouterPush.mock.calls[0][0].query.stream).toBe("app_logs");
      } finally {
        vi.useRealTimers();
      }
    });

    it("counts a partial positive count as holding the trace, never a zero, errored or non-numeric one", async () => {
      const responses: Record<string, any> = {
        a_logs: { data: { is_partial: true, hits: [{ zo_count: 2 }] } },
        b_logs: { data: { function_error: "vrl failed", hits: [{ zo_count: 5 }] } },
        c_logs: { data: { hits: [] } },
        d_logs: { data: { hits: [{ zo_count: "n/a" }] } },
        e_logs: { data: { is_partial: true, hits: [{ zo_count: 0 }] } },
      };
      mockSearch.mockImplementation(async (req: any) => {
        const stream = Object.keys(responses).find((n) =>
          req.query.query.sql.includes(`FROM ${n} `),
        );
        return responses[stream!];
      });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-p", "trace-p");

      await navigateToCorrelatedLogs(streams("a_logs", "b_logs", "c_logs", "d_logs", "e_logs"));

      expect(mockRouterPush.mock.calls[0][0].query.stream).toBe("a_logs");
    });

    it("reports a failure, not none, when every count is throttled", async () => {
      const throttled = { response: { status: 429 } };
      mockSearch.mockRejectedValue(throttled);
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-t", "trace-t");

      expect(await navigateToCorrelatedLogs(streams("app_logs", "web_logs"))).toEqual({
        failed: true,
        error: throttled,
      });
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("reports a failure with the server error when every probe answers 5xx", async () => {
      const serverError = { response: { status: 500, data: { message: "boom" } } };
      mockSearch.mockRejectedValue(serverError);
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-5", "trace-5");

      const outcome = await navigateToCorrelatedLogs(streams("app_logs", "web_logs"));

      expect(outcome).toEqual({ failed: true, error: serverError });
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("reports a timeout failure when every probe is cut off by the wait limit", async () => {
      vi.useFakeTimers();
      try {
        mockSearch.mockImplementation(
          (req: any) =>
            new Promise((_, reject) =>
              req.signal.addEventListener("abort", () => reject(new Error("canceled"))),
            ),
        );
        const { navigateToCorrelatedLogs } = useTraces();
        selectSpan("span-w", "trace-w");

        const done = navigateToCorrelatedLogs(streams("app_logs", "web_logs"));
        await vi.advanceTimersByTimeAsync(5000);

        expect(await done).toEqual({ failed: true, error: { code: "ETIMEDOUT" } });
        expect(mockRouterPush).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports the failure, not none, when one probe answers 4xx and another fails for a server reason", async () => {
      const unavailable = { response: { status: 503 } };
      mockSearch.mockImplementation((req: any) =>
        req.query.query.sql.includes("FROM app_logs ") ? badRequest() : Promise.reject(unavailable),
      );
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-m", "trace-m");

      expect(await navigateToCorrelatedLogs(streams("app_logs", "web_logs"))).toEqual({
        failed: true,
        error: unavailable,
      });
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("reports the failure, not none, when one stream counts zero and another is throttled", async () => {
      const throttled = { response: { status: 429 } };
      mockSearch.mockImplementation(
        (req: any) => countFor("app_logs", 0)(req) ?? Promise.reject(throttled),
      );
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-z", "trace-z");

      expect(await navigateToCorrelatedLogs(streams("app_logs", "web_logs"))).toEqual({
        failed: true,
        error: throttled,
      });
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it.each([
      ["a partial zero", { is_partial: true, hits: [{ zo_count: 0 }] }],
      ["a function error", { function_error: "execution failed", hits: [] }],
    ])("reports the failure, not none, when the only count is %s", async (_, data) => {
      mockSearch.mockResolvedValue({ data });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-i", "trace-i");

      expect(await navigateToCorrelatedLogs(streams("app_logs"))).toMatchObject({ failed: true });
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("runs at most four count queries at once", async () => {
      let inFlight = 0;
      let peak = 0;
      mockSearch.mockImplementation(async () => {
        peak = Math.max(peak, ++inFlight);
        await Promise.resolve();
        inFlight--;
        return { data: { hits: [{ zo_count: 1 }] } };
      });
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-l", "trace-l");

      await navigateToCorrelatedLogs(streams("s1", "s2", "s3", "s4", "s5", "s6", "s7"));

      expect(mockSearch).toHaveBeenCalledTimes(7);
      expect(peak).toBe(4);
    });

    it("excludes only internal system streams from the stream list", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-s", "trace-s");

      await navigateToCorrelatedLogs(
        streams("_o2_db_stats", "_agent_signals", "_redaction_evidence", "app_logs", "_my_app"),
      );

      expect(mockRouterPush.mock.calls[0][0].query.stream).toBe("app_logs,_my_app");
    });

    it("reports none without probing or a toast when only internal streams remain", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-n", "trace-n");

      const outcome = await navigateToCorrelatedLogs(streams("_o2_db_stats", "_agent_signals"));

      expect(outcome).toBe("none");
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockSearch).not.toHaveBeenCalled();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("does not navigate when the selected span changes while counting", async () => {
      const { navigateToCorrelatedLogs, searchObj } = useTraces();
      selectSpan("span-a", "trace-a");
      mockSearch.mockImplementation(async () => {
        searchObj.data.traceDetails.selectedSpanId = "span-b";
        return { data: { hits: [{ zo_count: 1 }] } };
      });

      expect(await navigateToCorrelatedLogs(streams("app_logs"))).toBe("moved");
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("escapes single quotes in id values", async () => {
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("sp'an", null);

      await navigateToCorrelatedLogs(correlationProps());

      expect(pushedQuery()).toBe("span_id = 'sp''an'");
    });

    it("emits one condition when an id field shares a semantic group with a stream filter", async () => {
      mockSemanticGroups.value = [{ id: "trace-id", fields: ["traceId", "trace_id"] }];
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan(null, "trace-4");

      await navigateToCorrelatedLogs(correlationProps({ traceId: "stale-value" }));

      expect(pushedQuery()).toBe("trace_id = 'trace-4'");
    });

    it("names the id columns from the org's configured field names", async () => {
      mockOrgSettings.span_id_field_name = "custom_span_col";
      mockOrgSettings.trace_id_field_name = "custom_trace_col";
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-5", "trace-5");
      await navigateToCorrelatedLogs(correlationProps());
      expect(pushedQuery()).toBe("custom_trace_col = 'trace-5'");

      mockRouterPush.mockClear();
      selectSpan("span-5", null);
      await navigateToCorrelatedLogs(correlationProps());
      expect(pushedQuery()).toBe("custom_span_col = 'span-5'");
    });

    it("falls back to span_id/trace_id when the org settings are absent", async () => {
      mockOrgSettings.span_id_field_name = undefined;
      mockOrgSettings.trace_id_field_name = undefined;
      const { navigateToCorrelatedLogs } = useTraces();
      selectSpan("span-6", "trace-6");

      await navigateToCorrelatedLogs(correlationProps());

      expect(pushedQuery()).toBe("trace_id = 'trace-6'");
    });
  });

  // -------------------------------------------------------------------------
  // copyTracesUrl
  // -------------------------------------------------------------------------
  describe("copyTracesUrl", () => {
    it("calls copyToClipboard with a URL string", () => {
      const { searchObj, copyTracesUrl, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.stream.selectedStream = { label: "s", value: "test-stream" };
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      copyTracesUrl(t);

      expect(vi.mocked(copyToClipboard)).toHaveBeenCalledWith(
        expect.stringContaining("http"),
        expect.any(Function),
        expect.objectContaining({ successMessage: expect.any(String) }),
      );
    });

    it("passes successMessage option to copyToClipboard", () => {
      const { searchObj, copyTracesUrl, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.stream.selectedStream = { label: "s", value: "test-stream" };
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      copyTracesUrl(t);

      expect(vi.mocked(copyToClipboard)).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Function),
        expect.objectContaining({
          successMessage: "Link Copied Successfully!",
          timeout: 5000,
        }),
      );
    });

    it("passes errorMessage option to copyToClipboard", () => {
      const { searchObj, copyTracesUrl, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.stream.selectedStream = { label: "s", value: "test-stream" };
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      copyTracesUrl(t);

      expect(vi.mocked(copyToClipboard)).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Function),
        expect.objectContaining({
          errorMessage: "Error while copying link.",
        }),
      );
    });

    it("overrides from/to with customTimeRange when provided", () => {
      const { searchObj, copyTracesUrl, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.data.stream.selectedStream = { label: "s", value: "test-stream" };
      searchObj.data.datetime = {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      copyTracesUrl(t, { from: "1000", to: "9999" });

      const clipboardArg = vi.mocked(copyToClipboard).mock.calls[0][0];
      expect(clipboardArg).toContain("from=1000");
      expect(clipboardArg).toContain("to=9999");
    });
  });

  // -------------------------------------------------------------------------
  // tracesShareURL computed
  // -------------------------------------------------------------------------
  describe("tracesShareURL", () => {
    it("returns a string starting with http", () => {
      const { tracesShareURL, resetSearchObj } = useTraces();
      resetSearchObj();
      expect(tracesShareURL.value).toMatch(/^https?:\/\//);
    });

    it("leaves trace_id out when the page has none", () => {
      const route = mockCurrentRoute.value;
      mockCurrentRoute.value = { ...route, query: {} };
      try {
        const { tracesShareURL, resetSearchObj } = useTraces();
        resetSearchObj();
        expect(new URL(tracesShareURL.value).searchParams.has("trace_id")).toBe(false);
      } finally {
        mockCurrentRoute.value = route;
      }
    });
  });

  // -------------------------------------------------------------------------
  // formatTracesMetaData
  // -------------------------------------------------------------------------
  describe("formatTracesMetaData", () => {
    it("returns empty array for empty input", () => {
      const { formatTracesMetaData } = useTraces();
      expect(formatTracesMetaData([])).toEqual([]);
    });

    it("returns same number of items as input", () => {
      const { formatTracesMetaData } = useTraces();
      const traces = [
        {
          trace_id: "t1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 1000,
          service_name: ["frontend"],
          spans: [5, 1],
          first_event: { service_name: "frontend", operation_name: "GET" },
        },
        {
          trace_id: "t2",
          start_time: 3_000_000,
          end_time: 4_000_000,
          duration: 500,
          service_name: ["backend"],
          spans: [3, 0],
          first_event: { service_name: "backend", operation_name: "POST" },
        },
      ];

      const result = formatTracesMetaData(traces);
      expect(result.length).toBe(2);
    });

    it("maps trace_id, spans, errors correctly", () => {
      const { formatTracesMetaData } = useTraces();
      const traces = [
        {
          trace_id: "trace-1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 1000,
          service_name: [],
          spans: [7, 2],
          first_event: { service_name: "svc", operation_name: "op" },
        },
      ];

      const [item] = formatTracesMetaData(traces);
      expect(item.trace_id).toBe("trace-1");
      expect(item.spans).toBe(7);
      expect(item.errors).toBe(2);
    });

    it("assigns service colors and populates services map", () => {
      const { formatTracesMetaData, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();

      const traces = [
        {
          trace_id: "t1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 500,
          service_name: ["frontend"],
          spans: [1, 0],
          first_event: { service_name: "frontend", operation_name: "GET" },
        },
      ];

      const [item] = formatTracesMetaData(traces);
      expect(searchObj.meta.serviceColors["frontend"]).toBeDefined();
      expect(item.services["frontend"]).toBeDefined();
    });

    it("handles service_name as array of objects with count and duration", () => {
      const { formatTracesMetaData } = useTraces();
      const traces = [
        {
          trace_id: "t1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 500,
          service_name: [{ service_name: "svc-a", count: 3, duration: 100 }],
          spans: [3, 0],
          first_event: { service_name: "svc-a", operation_name: "GET" },
        },
      ];

      const [item] = formatTracesMetaData(traces);
      expect(item.services["svc-a"]).toMatchObject({ count: 3, duration: 100 });
    });

    it("does not assign duplicate colors to same service", () => {
      const { formatTracesMetaData, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();

      const traces = [
        {
          trace_id: "t1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 500,
          service_name: ["shared-service"],
          spans: [1, 0],
          first_event: {
            service_name: "shared-service",
            operation_name: "GET",
          },
        },
        {
          trace_id: "t2",
          start_time: 3_000_000,
          end_time: 4_000_000,
          duration: 500,
          service_name: ["shared-service"],
          spans: [1, 0],
          first_event: {
            service_name: "shared-service",
            operation_name: "POST",
          },
        },
      ];

      formatTracesMetaData(traces);
      // Color should be assigned once and reused
      const colorKeys = Object.keys(searchObj.meta.serviceColors);
      const uniqueKeys = [...new Set(colorKeys)];
      expect(colorKeys.length).toBe(uniqueKeys.length);
    });

    it("maps LLM usage fields correctly", () => {
      const { formatTracesMetaData } = useTraces();
      const traces = [
        {
          trace_id: "t1",
          start_time: 1_000_000,
          end_time: 2_000_000,
          duration: 500,
          service_name: [],
          spans: [1, 0],
          first_event: {},
          gen_ai_usage_input_tokens: 100,
          gen_ai_usage_output_tokens: 200,
          gen_ai_usage_total_tokens: 300,
          gen_ai_usage_cost: 0.05,
        },
      ];

      const [item] = formatTracesMetaData(traces);
      expect(item.gen_ai_usage_input_tokens).toBe(100);
      expect(item.gen_ai_usage_output_tokens).toBe(200);
      expect(item.gen_ai_usage_total_tokens).toBe(300);
      expect(item.gen_ai_usage_cost).toBe(0.05);
    });
  });

  // -------------------------------------------------------------------------
  // DEFAULT_TRACE_COLUMNS — named export
  // -------------------------------------------------------------------------
  describe("DEFAULT_TRACE_COLUMNS", () => {
    it("has exactly the keys 'traces' and 'spans'", () => {
      expect(Object.keys(DEFAULT_TRACE_COLUMNS).sort()).toEqual(["spans", "traces"].sort());
    });

    it("traces columns is a non-empty array of strings", () => {
      expect(Array.isArray(DEFAULT_TRACE_COLUMNS.traces)).toBe(true);
      expect(DEFAULT_TRACE_COLUMNS.traces.length).toBeGreaterThan(0);
      DEFAULT_TRACE_COLUMNS.traces.forEach((col) => expect(typeof col).toBe("string"));
    });

    it("spans columns is a non-empty array of strings", () => {
      expect(Array.isArray(DEFAULT_TRACE_COLUMNS.spans)).toBe(true);
      expect(DEFAULT_TRACE_COLUMNS.spans.length).toBeGreaterThan(0);
      DEFAULT_TRACE_COLUMNS.spans.forEach((col) => expect(typeof col).toBe("string"));
    });

    it("traces columns contains the expected fields", () => {
      expect(DEFAULT_TRACE_COLUMNS.traces).toEqual([
        "service_name",
        "operation_name",
        "duration",
        "spans",
        "status",
        "service_latency",
      ]);
    });

    it("spans columns contains the expected fields", () => {
      expect(DEFAULT_TRACE_COLUMNS.spans).toEqual([
        "service_name",
        "operation_name",
        "duration",
        "span_status",
      ]);
    });

    it("spans columns uses span_status not status", () => {
      expect(DEFAULT_TRACE_COLUMNS.spans).toContain("span_status");
      expect(DEFAULT_TRACE_COLUMNS.spans).not.toContain("status");
    });
  });

  // -------------------------------------------------------------------------
  // updatedLocalLogFilterField — persists selected fields under nested key
  // -------------------------------------------------------------------------
  describe("updatedLocalLogFilterField", () => {
    it("should store selectedFields under all[key][searchMode] for traces mode", () => {
      const { searchObj, updatedLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = { label: "s", value: "my-stream" };
      searchObj.data.stream.selectedFields = ["service_name", "duration"];

      updatedLocalLogFilterField("traces");

      const saved = localTraceFilterStore.value["org1_my-stream"];
      expect(saved).toBeDefined();
      expect(saved.traces).toEqual(["service_name", "duration"]);
    });

    it("should store selectedFields under all[key][searchMode] for spans mode", () => {
      const { searchObj, updatedLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = { label: "s", value: "my-stream" };
      searchObj.data.stream.selectedFields = ["operation_name", "status"];

      updatedLocalLogFilterField("spans");

      const saved = localTraceFilterStore.value["org1_my-stream"];
      expect(saved).toBeDefined();
      expect(saved.spans).toEqual(["operation_name", "status"]);
    });

    it("should default searchMode to traces when no argument is provided", () => {
      const { searchObj, updatedLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "orgX";
      searchObj.data.stream.selectedStream = {
        label: "stream",
        value: "stream-val",
      };
      searchObj.data.stream.selectedFields = ["duration"];

      updatedLocalLogFilterField();

      const saved = localTraceFilterStore.value["orgX_stream-val"];
      expect(saved.traces).toEqual(["duration"]);
    });

    it("should preserve existing sibling mode data when updating one mode", () => {
      const { searchObj, updatedLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org2";
      searchObj.data.stream.selectedStream = { label: "s", value: "stream2" };

      // Write spans first
      searchObj.data.stream.selectedFields = ["method"];
      updatedLocalLogFilterField("spans");

      // Then write traces — spans entry must survive
      searchObj.data.stream.selectedFields = ["service_name", "status"];
      updatedLocalLogFilterField("traces");

      const saved = localTraceFilterStore.value["org2_stream2"];
      expect(saved.spans).toEqual(["method"]);
      expect(saved.traces).toEqual(["service_name", "status"]);
    });

    it("should use 'default' as org identifier when organizationIdentifier is empty", () => {
      const { searchObj, updatedLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "stream-val",
      };
      searchObj.data.stream.selectedFields = ["duration"];

      updatedLocalLogFilterField("traces");

      expect(localTraceFilterStore.value["default_stream-val"]).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // loadLocalLogFilterField — restores selectedFields or falls back to defaults
  // -------------------------------------------------------------------------
  describe("loadLocalLogFilterField", () => {
    it("should load saved traces fields from localStorage when they exist", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "my-stream",
      };

      // Pre-populate the store
      localTraceFilterStore.value["org1_my-stream"] = {
        traces: ["service_name", "spans"],
      };

      loadLocalLogFilterField("traces");

      expect(searchObj.data.stream.selectedFields).toEqual(["service_name", "spans"]);
    });

    it("should load saved spans fields from localStorage when they exist", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "my-stream",
      };

      localTraceFilterStore.value["org1_my-stream"] = {
        spans: ["operation_name", "method"],
      };

      loadLocalLogFilterField("spans");

      expect(searchObj.data.stream.selectedFields).toEqual(["operation_name", "method"]);
    });

    it("should fall back to DEFAULT_TRACE_COLUMNS.traces when no saved data exists", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org-new";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "unknown-stream",
      };

      // Store is empty — no entry for this key
      loadLocalLogFilterField("traces");

      expect(searchObj.data.stream.selectedFields).toEqual([...DEFAULT_TRACE_COLUMNS.traces]);
    });

    it("should fall back to DEFAULT_TRACE_COLUMNS.spans when no saved data exists for spans mode", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org-new";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "unknown-stream",
      };

      loadLocalLogFilterField("spans");

      expect(searchObj.data.stream.selectedFields).toEqual([...DEFAULT_TRACE_COLUMNS.spans]);
    });

    it("should fall back to defaults when the saved entry exists but the mode array is empty", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "my-stream",
      };

      // Key exists but mode array is empty
      localTraceFilterStore.value["org1_my-stream"] = { traces: [] };

      loadLocalLogFilterField("traces");

      expect(searchObj.data.stream.selectedFields).toEqual([...DEFAULT_TRACE_COLUMNS.traces]);
    });

    it("should default to traces mode when no argument is provided", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "my-stream",
      };

      localTraceFilterStore.value["org1_my-stream"] = {
        traces: ["service_name"],
      };

      loadLocalLogFilterField();

      expect(searchObj.data.stream.selectedFields).toEqual(["service_name"]);
    });

    it("should use 'default' as org identifier when organizationIdentifier is empty", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "stream-val",
      };

      localTraceFilterStore.value["default_stream-val"] = {
        traces: ["duration", "status"],
      };

      loadLocalLogFilterField("traces");

      expect(searchObj.data.stream.selectedFields).toEqual(["duration", "status"]);
    });

    it("should return a copy of the defaults so mutations do not affect DEFAULT_TRACE_COLUMNS", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org-copy";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "copy-stream",
      };

      loadLocalLogFilterField("traces");

      // Mutate the loaded value
      searchObj.data.stream.selectedFields.push("extra_field");

      // The original constant must be unchanged
      expect(DEFAULT_TRACE_COLUMNS.traces).not.toContain("extra_field");
    });

    it("should keep 'status' field as-is in spans mode (no migration)", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org-migrate";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "migrate-stream",
      };

      // Simulate a saved preference that has a "status" data field
      localTraceFilterStore.value["org-migrate_migrate-stream"] = {
        spans: ["operation_name", "status", "status_code"],
      };

      loadLocalLogFilterField("spans");

      // "status" is a regular data field in spans mode — must remain unchanged
      expect(searchObj.data.stream.selectedFields).toEqual([
        "operation_name",
        "status",
        "status_code",
      ]);
    });

    it("should NOT migrate 'status' to 'span_status' in traces mode", () => {
      const { searchObj, loadLocalLogFilterField, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.organizationIdentifier = "org-no-migrate";
      searchObj.data.stream.selectedStream = {
        label: "s",
        value: "no-migrate-stream",
      };

      localTraceFilterStore.value["org-no-migrate_no-migrate-stream"] = {
        traces: ["service_name", "status", "spans"],
      };

      loadLocalLogFilterField("traces");

      // "status" is a valid traces column — must remain unchanged
      expect(searchObj.data.stream.selectedFields).toContain("status");
      expect(searchObj.data.stream.selectedFields).not.toContain("span_status");
    });
  });

  // -------------------------------------------------------------------------
  // setServiceColors
  // -------------------------------------------------------------------------
  describe("setServiceColors", () => {
    it("empty array → no colors assigned", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      setServiceColors([]);

      expect(Object.keys(searchObj.meta.serviceColors)).toHaveLength(0);
    });

    it("spans mode: string service_name → assigns color", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      setServiceColors([{ service_name: "frontend" }]);

      expect(searchObj.meta.serviceColors["frontend"]).toBeDefined();
    });

    it("spans mode: hit with no service_name → no crash, no color assigned", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      expect(() => setServiceColors([{ operation_name: "GET" }])).not.toThrow();
      expect(Object.keys(searchObj.meta.serviceColors)).toHaveLength(0);
    });

    it("traces mode: array service_name (strings) → assigns colors", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      setServiceColors([{ service_name: ["svc-a", "svc-b"] }]);

      expect(searchObj.meta.serviceColors["svc-a"]).toBeDefined();
      expect(searchObj.meta.serviceColors["svc-b"]).toBeDefined();
    });

    it("traces mode: array service_name (objects with service_name property) → assigns colors", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      setServiceColors([
        {
          service_name: [
            { service_name: "obj-svc-a", count: 2, duration: 100 },
            { service_name: "obj-svc-b", count: 1, duration: 50 },
          ],
        },
      ]);

      expect(searchObj.meta.serviceColors["obj-svc-a"]).toBeDefined();
      expect(searchObj.meta.serviceColors["obj-svc-b"]).toBeDefined();
    });

    it("mixed: already-colored service not reassigned; new service gets next color index", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = { "existing-svc": "#color-0" };

      setServiceColors([{ service_name: "existing-svc" }, { service_name: "new-svc" }]);

      // Existing color must remain unchanged
      expect(searchObj.meta.serviceColors["existing-svc"]).toBe("#color-0");
      // New service should be assigned the next color
      expect(searchObj.meta.serviceColors["new-svc"]).toBeDefined();
    });

    it("color index starts from existing serviceColors count (not 0)", () => {
      // [auto-generated]
      const { setServiceColors, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      // Pre-populate 2 colors — registryGetOrSetServiceColor uses its own
      // internal registry, so the first call for "svc-3" gets index 0.
      searchObj.meta.serviceColors = {
        "svc-1": "#color-0",
        "svc-2": "#color-1",
      };

      setServiceColors([{ service_name: "svc-3" }]);

      // getSpanColorHex is mocked as (index) => `#color-${index}`
      // registryGetOrSetServiceColor("svc-3") calls getSpanColorHex(0)
      expect(searchObj.meta.serviceColors["svc-3"]).toBe("#color-0");
    });
  });

  // -------------------------------------------------------------------------
  // getOrSetServiceColor
  // -------------------------------------------------------------------------
  describe("getOrSetServiceColor", () => {
    it("should return existing color when service already has one", () => {
      const { getOrSetServiceColor, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = { "my-service": "#ff0000" };

      const color = getOrSetServiceColor("my-service");

      expect(color).toBe("#ff0000");
      // Verify the existing color was not overwritten
      expect(searchObj.meta.serviceColors["my-service"]).toBe("#ff0000");
      // Verify no new keys were added
      expect(Object.keys(searchObj.meta.serviceColors)).toHaveLength(1);
    });

    it("should create and return a new color when service is unknown", () => {
      const { getOrSetServiceColor, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      // registryGetOrSetServiceColor is mocked to return #color-0 for the
      // first unknown service (fresh beforeEach state).
      const color = getOrSetServiceColor("new-service");

      expect(color).toBe("#color-0");
      expect(searchObj.meta.serviceColors["new-service"]).toBe("#color-0");
    });

    it("should return empty string for empty string input", () => {
      const { getOrSetServiceColor, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      const color = getOrSetServiceColor("");

      // registryGetOrSetServiceColor("") returns "", and since serviceName
      // is falsy no entry is added to serviceColors. The fallback returns "".
      expect(color).toBe("");
      // Should not have added any color for empty string
      expect(Object.keys(searchObj.meta.serviceColors)).toHaveLength(0);
    });

    it("should initialize and assign a color when serviceColors starts empty", () => {
      const { getOrSetServiceColor, searchObj, resetSearchObj } = useTraces();
      resetSearchObj();
      searchObj.meta.serviceColors = {};

      const color = getOrSetServiceColor("valid-service");

      expect(color).toBe("#color-0");
      expect(searchObj.meta.serviceColors["valid-service"]).toBe("#color-0");
    });
  });

  // -------------------------------------------------------------------------
  // serviceGraph state initialization — localStorage-backed fields
  //
  // These fields are read at module evaluation time (module-level singleton),
  // so each test must reset modules and dynamically import a fresh copy of
  // useTraces to observe different localStorage values.
  // -------------------------------------------------------------------------
  describe("serviceGraph state initialization", () => {
    afterEach(() => {
      localStorage.clear();
      vi.resetModules();
    });

    it("should default serviceGraphVisualizationType to 'tree' when localStorage is empty", async () => {
      localStorage.clear();
      vi.resetModules();

      const { default: freshUseTraces } = await import("./useTraces");
      const { searchObj } = freshUseTraces();

      expect(searchObj.meta.serviceGraphVisualizationType).toBe("tree");
    });

    it("should read serviceGraphVisualizationType from localStorage when set", async () => {
      localStorage.setItem("serviceGraph_visualizationType", "graph");
      vi.resetModules();

      const { default: freshUseTraces } = await import("./useTraces");
      const { searchObj } = freshUseTraces();

      expect(searchObj.meta.serviceGraphVisualizationType).toBe("graph");
    });

    it("should default serviceGraphLayoutType to 'horizontal' when localStorage is empty", async () => {
      localStorage.clear();
      vi.resetModules();

      const { default: freshUseTraces } = await import("./useTraces");
      const { searchObj } = freshUseTraces();

      expect(searchObj.meta.serviceGraphLayoutType).toBe("horizontal");
    });

    it("should read serviceGraphLayoutType from localStorage when set", async () => {
      localStorage.setItem("serviceGraph_layoutType", "vertical");
      vi.resetModules();

      const { default: freshUseTraces } = await import("./useTraces");
      const { searchObj } = freshUseTraces();

      expect(searchObj.meta.serviceGraphLayoutType).toBe("vertical");
    });
  });

  // -------------------------------------------------------------------------
  // List view state in the URL (columns, rows, page, show_histogram, staged query)
  // -------------------------------------------------------------------------
  describe("list view URL state", () => {
    const originalRoute = mockCurrentRoute.value;
    const encodedColumns = (fields: string[]) => encodeColumns(fields);

    afterEach(() => {
      mockCurrentRoute.value = originalRoute;
    });

    const freshState = () => {
      const inst = useTraces();
      inst.resetSearchObj();
      inst.searchObj.meta.searchMode = "traces";
      inst.searchObj.meta.resultGrid.rowsPerPage = 25;
      inst.searchObj.data.resultGrid.currentPage = 0;
      inst.searchObj.meta.showHistogram = true;
      inst.searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.traces];
      return inst;
    };

    it("leaves every list key out of the URL while the view is at its defaults", () => {
      const { getUrlQueryParams } = freshState();
      const params = getUrlQueryParams();
      for (const key of ["columns", "rows", "page", "show_histogram"]) {
        expect(params).not.toHaveProperty(key);
      }
    });

    it("carries the changed list state in the URL and the share link", () => {
      const { searchObj, getUrlQueryParams } = freshState();
      searchObj.meta.resultGrid.rowsPerPage = 50;
      searchObj.data.resultGrid.currentPage = 1;
      searchObj.meta.showHistogram = false;
      searchObj.data.stream.selectedFields = ["service_name", "duration"];
      for (const params of [getUrlQueryParams(), getUrlQueryParams(true)]) {
        expect(params.rows).toBe(50);
        expect(params.page).toBe(2);
        expect(params.show_histogram).toBe(false);
        expect(params.columns).toBeTruthy();
      }
    });

    it("restores rows, histogram and columns from a link and returns its page", () => {
      const { searchObj, applyUrlListState } = freshState();
      const restored = applyUrlListState({
        rows: "100",
        page: "3",
        show_histogram: "false",
        columns: encodedColumns(["service_name", "http.method"]),
      });
      expect(restored.currentPage).toBe(2);
      expect(searchObj.meta.resultGrid.rowsPerPage).toBe(100);
      expect(searchObj.meta.showHistogram).toBe(false);
      expect(searchObj.data.stream.selectedFields).toEqual(["service_name", "http.method"]);
    });

    it("writes the Spans view's scope to the URL only when it is not All spans", () => {
      const { searchObj, getUrlQueryParams } = freshState();
      searchObj.meta.searchMode = "spans";
      searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.spans];
      expect(getUrlQueryParams()).not.toHaveProperty("scope");
      searchObj.meta.scope = "root";
      expect(getUrlQueryParams().scope).toBe("root");
      searchObj.meta.searchMode = "traces";
      searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.traces];
      expect(getUrlQueryParams()).not.toHaveProperty("scope");
    });

    it("restores the scope from a link, and reads a link without it as All spans", () => {
      const { searchObj, applyUrlListState } = freshState();
      applyUrlListState({ tab: "spans", scope: "entrypoint" });
      expect(searchObj.meta.scope).toBe("entrypoint");
      applyUrlListState({ tab: "spans" });
      expect(searchObj.meta.scope).toBe("all");
    });

    it("writes the Groups view to the URL only in the Spans view with SQL mode off", () => {
      const { searchObj, getUrlQueryParams } = freshState();
      searchObj.meta.searchMode = "spans";
      searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.spans];
      expect(getUrlQueryParams()).not.toHaveProperty("group_by");
      searchObj.meta.groupBy = "service_name";
      searchObj.meta.groupsSort = { by: "p99", order: "desc" };
      const query = getUrlQueryParams();
      expect(query.view).toBe("groups");
      expect(query.group_by).toBe("service_name");
      expect(query.group_sort).toBe("p99:desc");
      searchObj.meta.sqlMode = true;
      expect(getUrlQueryParams()).not.toHaveProperty("group_by");
      searchObj.meta.sqlMode = false;
      searchObj.meta.searchMode = "traces";
      searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.traces];
      expect(getUrlQueryParams()).not.toHaveProperty("view");
    });

    it("restores Group by and its sort from a link, and a link without them as the list", () => {
      const { searchObj, applyUrlListState } = freshState();
      applyUrlListState({
        tab: "spans",
        view: "groups",
        group_by: "http_method",
        group_sort: "p50:asc",
      });
      expect(searchObj.meta.groupBy).toBe("http_method");
      expect(searchObj.meta.groupsSort).toEqual({ by: "p50", order: "asc" });
      applyUrlListState({ tab: "spans" });
      expect(searchObj.meta.groupBy).toBe("");
      expect(searchObj.meta.groupsSort).toEqual({ by: "errors", order: "desc" });
    });

    it("opens an old link without list keys unchanged", () => {
      const { searchObj, applyUrlListState } = freshState();
      searchObj.data.stream.selectedFields = ["service_name"];
      const restored = applyUrlListState({ stream: "s", period: "15m", query: "", tab: "traces" });
      expect(restored.currentPage).toBeNull();
      expect(searchObj.meta.resultGrid.rowsPerPage).toBe(25);
      expect(searchObj.meta.showHistogram).toBe(true);
      expect(searchObj.data.stream.selectedFields).toEqual(["service_name"]);
    });

    it("keeps a link's columns when the saved local columns load after the first search", () => {
      const { searchObj, applyUrlListState, loadLocalLogFilterField } = freshState();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = { label: "s", value: "my-stream" };
      localTraceFilterStore.value = { "org1_my-stream": { traces: ["operation_name"] } };
      applyUrlListState({ columns: encodedColumns(["service_name", "http.method"]) });

      loadLocalLogFilterField("traces");
      expect(searchObj.data.stream.selectedFields).toEqual(["service_name", "http.method"]);
      expect(localTraceFilterStore.value["org1_my-stream"].traces).toEqual(["operation_name"]);

      loadLocalLogFilterField("spans");
      expect(searchObj.data.stream.selectedFields).toEqual(DEFAULT_TRACE_COLUMNS.spans);
    });

    it("drops a link's columns once the stream changes, so they never follow to another stream", () => {
      const { searchObj, applyUrlListState, loadLocalLogFilterField } = freshState();
      searchObj.organizationIdentifier = "org1";
      searchObj.data.stream.selectedStream = { label: "a", value: "stream-a" };
      localTraceFilterStore.value = { "org1_stream-a": { traces: ["operation_name"] } };
      applyUrlListState({ columns: encodedColumns(["service_name", "http.method"]) });

      searchObj.data.stream.selectedStream = { label: "b", value: "stream-b" };
      loadLocalLogFilterField("traces");
      expect(searchObj.data.stream.selectedFields).toEqual(DEFAULT_TRACE_COLUMNS.traces);

      searchObj.data.stream.selectedStream = { label: "a", value: "stream-a" };
      loadLocalLogFilterField("traces");
      expect(searchObj.data.stream.selectedFields).toEqual(["operation_name"]);
    });

    it("lets the user's own column change replace the link's columns", () => {
      const inst = freshState();
      inst.searchObj.organizationIdentifier = "org1";
      inst.searchObj.data.stream.selectedStream = { label: "s", value: "my-stream" };
      localTraceFilterStore.value = {};
      inst.applyUrlListState({ columns: encodedColumns(["service_name", "http.method"]) });
      inst.searchObj.data.stream.selectedFields = ["duration"];
      inst.updatedLocalLogFilterField("traces");
      inst.searchObj.data.stream.selectedFields = [];
      inst.loadLocalLogFilterField("traces");
      expect(inst.searchObj.data.stream.selectedFields).toEqual(["duration"]);
    });

    it("drops the previous picker override when a different trace ID is staged", async () => {
      const { searchObj, patchUrlViewState } = freshState();
      const applied = "trace_id='abc'";
      const next = "trace_id='01890f3a000070008000000000000001'";
      searchObj.data.appliedEditorValue = applied;
      searchObj.data.editorValue = next;
      mockCurrentRoute.value = {
        name: "traces",
        query: {
          stream: "s",
          query: "b64uni:" + applied,
          use_picker_range: "true",
          from: "10",
          to: "20",
        },
      };
      await patchUrlViewState();
      expect(mockRouterReplace).toHaveBeenCalledWith({
        query: { stream: "s", query: "b64uni:" + next, from: "10", to: "20" },
      });
    });

    it.each(["", "  "])(
      "restores the picker override after undo with trailing space %j",
      async (suffix) => {
        const { searchObj, getUrlQueryParams, patchUrlViewState } = freshState();
        const applied = "trace_id='01890f3a000070008000000000000001'";
        const edited = "trace_id='other'";
        const base = { stream: "s", from: "10", to: "20" };
        searchObj.data.stream.selectedStream = { label: "s", value: "s" };
        searchObj.data.queryPayload = { use_picker_range: true };
        searchObj.data.appliedEditorValue = applied;
        try {
          mockCurrentRoute.value = {
            name: "traces",
            query: { ...base, query: "b64uni:" + applied, use_picker_range: "true" },
          };
          searchObj.data.editorValue = edited;
          await patchUrlViewState();
          expect(mockRouterReplace).toHaveBeenLastCalledWith({
            query: { ...base, query: "b64uni:" + edited },
          });
          mockCurrentRoute.value = {
            name: "traces",
            query: mockRouterReplace.mock.calls.at(-1)?.[0].query,
          };
          searchObj.data.editorValue = applied + suffix;
          expect(getUrlQueryParams(true).use_picker_range).toBe("true");
          await patchUrlViewState();
          expect(mockRouterReplace).toHaveBeenLastCalledWith({
            query: { ...base, query: "b64uni:" + applied + suffix, use_picker_range: "true" },
          });
        } finally {
          searchObj.data.queryPayload = {};
          searchObj.data.appliedEditorValue = null;
        }
      },
    );

    it("replaces the URL with the list state and the staged query, keeping other keys", async () => {
      const { searchObj, patchUrlViewState } = freshState();
      mockCurrentRoute.value = {
        name: "traces",
        query: { stream: "s", period: "15m", tab: "traces", query: "b64uni:old", rows: "50" },
      };
      searchObj.data.editorValue = "duration > 10";
      searchObj.data.resultGrid.currentPage = 2;
      await patchUrlViewState();
      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockRouterReplace).toHaveBeenCalledWith({
        query: {
          stream: "s",
          period: "15m",
          tab: "traces",
          query: "b64uni:duration > 10",
          page: 3,
        },
      });
    });

    it("keeps the URL stream's columns while another stream is selected but not yet run", async () => {
      const { searchObj, patchUrlViewState, applyUrlListState } = freshState();
      const aColumns = encodedColumns(["service_name", "http.method"]);
      mockCurrentRoute.value = {
        name: "traces",
        query: { stream: "stream-a", query: "b64uni:", columns: aColumns },
      };
      searchObj.data.stream.selectedStream = { label: "b", value: "stream-b" };
      searchObj.data.stream.selectedFields = ["operation_name"];
      searchObj.meta.resultGrid.rowsPerPage = 50;
      await patchUrlViewState();
      const written = mockRouterReplace.mock.calls.at(-1)![0].query;
      expect(written).toEqual({
        stream: "stream-a",
        query: "b64uni:",
        columns: aColumns,
        rows: 50,
      });

      searchObj.data.stream.selectedStream = { label: "a", value: "stream-a" };
      applyUrlListState(written);
      expect(searchObj.data.stream.selectedFields).toEqual(["service_name", "http.method"]);
    });

    it("keeps the SQL that ran in the URL while SQL that has not run is in the editor", async () => {
      const { searchObj, patchUrlViewState } = freshState();
      searchObj.meta.searchMode = "spans";
      searchObj.data.stream.selectedStream = { label: "s", value: "s" };
      searchObj.data.stream.selectedFields = [...DEFAULT_TRACE_COLUMNS.spans];
      mockCurrentRoute.value = {
        name: "traces",
        query: { stream: "s", tab: "spans", query: "b64uni:a = 1" },
      };
      searchObj.data.appliedEditorValue = "a = 1";
      searchObj.meta.sqlMode = true;
      searchObj.data.editorValue = `SELECT * FROM "s"`;
      await patchUrlViewState();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      searchObj.data.appliedEditorValue = `SELECT * FROM "s"`;
      await patchUrlViewState();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({
        query: { stream: "s", tab: "spans", query: `b64uni:SELECT * FROM "s"`, sql_mode: "true" },
      });
    });

    it("never writes the one-shot run-query flag back into the URL", async () => {
      const { searchObj, patchUrlViewState } = freshState();
      searchObj.data.stream.selectedStream = { label: "s", value: "s" };
      mockCurrentRoute.value = {
        name: "traces",
        query: { stream: "s", query: "b64uni:old", "run-query": "true" },
      };
      searchObj.data.editorValue = "staged";
      await patchUrlViewState();
      expect(mockRouterReplace).toHaveBeenCalledWith({
        query: { stream: "s", query: "b64uni:staged" },
      });
    });

    it("does not touch the URL off the traces route or when nothing changed", async () => {
      const { searchObj, patchUrlViewState } = freshState();
      searchObj.data.editorValue = "a";
      mockCurrentRoute.value = { name: "traceDetails", query: { trace_id: "t" } };
      await patchUrlViewState();
      mockCurrentRoute.value = { name: "traces", query: { stream: "s", query: "b64uni:a" } };
      await patchUrlViewState();
      expect(mockRouterReplace).not.toHaveBeenCalled();
    });

    it("writes list and staged-query changes to the URL once they settle, with replace", async () => {
      vi.useFakeTimers();
      const { searchObj, syncUrlViewState } = freshState();
      mockCurrentRoute.value = { name: "traces", query: { stream: "s", query: "b64uni:" } };
      const stop = syncUrlViewState();
      try {
        searchObj.meta.resultGrid.rowsPerPage = 50;
        searchObj.data.editorValue = "dur";
        await nextTick();
        searchObj.data.editorValue = "duration > 1";
        await nextTick();
        expect(mockRouterReplace).not.toHaveBeenCalled();
        vi.advanceTimersByTime(300);
        expect(mockRouterReplace).toHaveBeenCalledTimes(1);
        expect(mockRouterReplace).toHaveBeenCalledWith({
          query: { stream: "s", query: "b64uni:duration > 1", rows: 50 },
        });
        expect(mockRouterPush).not.toHaveBeenCalled();
      } finally {
        stop();
        vi.useRealTimers();
      }
    });

    it("lets a held navigation away finish when the debounced write fires during it", async () => {
      const appRouter = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/traces", name: "traces", component: { template: "<div />" } },
          { path: "/logs", name: "logs", component: { template: "<div />" } },
        ],
      });
      await appRouter.push("/traces");
      trackPendingNavigation(appRouter);
      vi.mocked(useRouter).mockReturnValueOnce(appRouter);
      const { searchObj, syncUrlViewState } = freshState();
      const stop = syncUrlViewState();
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      appRouter.beforeEach(() => gate);
      const leaving = appRouter.push("/logs");
      await flushPromises();
      vi.useFakeTimers();
      try {
        searchObj.data.editorValue = "duration > 1";
        await nextTick();
        vi.advanceTimersByTime(300);
      } finally {
        vi.useRealTimers();
      }
      release();
      await leaving;
      await flushPromises();
      stop();
      expect(appRouter.currentRoute.value.fullPath).toBe("/logs");
    });

    it("writes a pending change at once when the sync stops, then stops writing", async () => {
      vi.useFakeTimers();
      const { searchObj, syncUrlViewState } = freshState();
      mockCurrentRoute.value = { name: "traces", query: { stream: "s" } };
      const stop = syncUrlViewState();
      searchObj.meta.showHistogram = false;
      await nextTick();
      stop();
      expect(mockRouterReplace).toHaveBeenCalledTimes(1);
      expect(mockRouterReplace).toHaveBeenCalledWith({
        query: { stream: "s", query: "b64uni:", show_histogram: false },
      });
      searchObj.meta.resultGrid.rowsPerPage = 50;
      await nextTick();
      vi.advanceTimersByTime(300);
      expect(mockRouterReplace).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });
  });

  describe("SQL mode in the URL", () => {
    const originalRoute = mockCurrentRoute.value;

    afterEach(() => {
      mockCurrentRoute.value = originalRoute;
    });

    const sqlState = (sqlMode: boolean, editorValue: string, view = "spans") => {
      const inst = useTraces();
      inst.resetSearchObj();
      inst.searchObj.meta.searchMode = view as any;
      inst.searchObj.meta.sqlMode = sqlMode;
      inst.searchObj.data.editorValue = editorValue;
      return inst;
    };

    it("writes sql_mode only in the Spans view, so a Traces link holds the filter only", () => {
      expect(sqlState(true, `SELECT * FROM "a"`, "traces").getUrlQueryParams()).not.toHaveProperty(
        "sql_mode",
      );
      const { searchObj, normalizeTracesView, getUrlQueryParams } = sqlState(
        true,
        `SELECT * FROM "a" WHERE b = 1`,
      );
      normalizeTracesView("traces", { kind: "move" });
      const query = getUrlQueryParams();
      expect(query).not.toHaveProperty("sql_mode");
      expect(query.query).toBe("b64uni:");
      expect(searchObj.data.editorValue).toBe("");
    });

    it.each(["service-graph", "services-catalog"])(
      "keeps sql_mode in a %s URL with SQL on, so a reload brings the SQL back",
      (view) => {
        const query = sqlState(true, `SELECT * FROM "a"`, view).getUrlQueryParams();
        expect(query.sql_mode).toBe("true");
        expect(query.tab).toBe(view);
      },
    );

    it("forgets the SQL text kept for Spans on an org change", () => {
      const { sqlTexts, normalizeTracesView, resetSearchObj } = sqlState(
        true,
        `SELECT * FROM "a" WHERE b = 1`,
      );
      normalizeTracesView("traces", { kind: "move" });
      expect(sqlTexts.sql).toBe(`SELECT * FROM "a" WHERE b = 1`);
      resetSearchObj();
      expect(sqlTexts.sql).toBe("");
    });

    it("writes sql_mode only while SQL mode is on with a query", () => {
      expect(sqlState(true, `SELECT * FROM "a"`).getUrlQueryParams().sql_mode).toBe("true");
      expect(sqlState(true, `SELECT * FROM "a"`).getUrlQueryParams(true).sql_mode).toBe("true");
      expect(sqlState(true, "  ").getUrlQueryParams()).not.toHaveProperty("sql_mode");
      expect(sqlState(false, "a = 1").getUrlQueryParams()).not.toHaveProperty("sql_mode");
    });

    it("adds and drops sql_mode as the URL follows the mode", async () => {
      const { searchObj, patchUrlViewState } = sqlState(true, `SELECT * FROM "a"`);
      searchObj.data.appliedEditorValue = `SELECT * FROM "a"`;
      mockCurrentRoute.value = { name: "traces", query: { stream: "a", tab: "spans" } };
      await patchUrlViewState();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({
        query: expect.objectContaining({ sql_mode: "true" }),
      });

      mockCurrentRoute.value = { name: "traces", query: { stream: "a", sql_mode: "true" } };
      searchObj.meta.sqlMode = false;
      searchObj.data.editorValue = "a = 1";
      await patchUrlViewState();
      expect(mockRouterReplace.mock.lastCall?.[0].query).not.toHaveProperty("sql_mode");
    });
  });
});
