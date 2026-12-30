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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, provide, ref, watch } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import config from "@/aws-exports";
import { usePanelDataLoader } from "./usePanelDataLoader";
import {
  createDashboardFreshOnOpen,
  DASHBOARD_FRESH_ON_OPEN,
  type DashboardFreshOnOpen,
} from "./dashboardFreshOnOpen";
import { PANEL_CACHE_WHOLE_ONLY } from "./panelCacheWholeOnly";
import { isEffectivePanelTimeRelative } from "@/utils/dashboard/panelTimeUtils";
import {
  isSkippedByPanelRefresh,
  panelRefreshTargets,
} from "@/utils/dashboard/convertCustomChartData";

// Real loader, executors and search handlers; only the cache, the stream transport and the network are fakes.
const fakes = vi.hoisted(() => ({
  cache: new Map<string, any>(),
  saves: [] as any[],
  streams: [] as { payload: any; handlers: any }[],
  cancelStream: null as any,
  deleteRunningQueries: null as any,
  traceCounter: 0,
  streamLookup: null as any,
  annotations: [] as any[] | Promise<any[]>,
}));

vi.mock("./usePanelCache", () => ({
  usePanelCache: (_folderId: string, _dashboardId: string, panelId: string) => ({
    getPanelCache: async () => fakes.cache.get(panelId) ?? null,
    savePanelCache: async (key: any, value: any, cacheTimeRange: any) => {
      const entry = JSON.parse(JSON.stringify({ key, value, cacheTimeRange }));
      fakes.saves.push(entry);
      fakes.cache.set(panelId, entry);
    },
  }),
}));

vi.mock("../useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      fakes.streams.push({ payload, handlers });
    },
    cancelStreamQueryBasedOnRequestId: (...args: any[]) => fakes.cancelStream(...args),
  }),
}));

vi.mock("../../services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      delete_running_queries: (...args: any[]) => fakes.deleteRunningQueries(...args),
    },
  });
});

vi.mock("./useAnnotations", () => ({
  useAnnotations: () => ({ refreshAnnotations: async () => fakes.annotations }),
}));

vi.mock("@/utils/query/sqlUtils", () => ({
  addLabelsToSQlQuery: async (query: string) => query,
  getStreamFromQuery: (...args: any[]) => fakes.streamLookup(...args),
}));

vi.mock("@/composables/useLogs/logsUtils", () => ({
  default: () => ({ checkTimestampAlias: () => true }),
}));

vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/zincutils")>()),
  generateTraceContext: () => ({
    traceparent: "tp",
    traceId: `trace-${++fakes.traceCounter}`,
  }),
}));

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "org-1" },
      zoConfig: {},
      timezone: "UTC",
      organizationData: { organizationSettings: { scrape_interval: 15 } },
    },
  }),
}));

const NOW = new Date("2026-10-12T10:00:00Z").getTime();
const FIFTEEN_MINUTES = 15 * 60 * 1000;

const windowEndingAt = (end: number, span = FIFTEEN_MINUTES) => ({
  start_time: new Date(end - span),
  end_time: new Date(end),
});

const sqlPanel = (config: Record<string, any> = {}) => ({
  id: "panel-1",
  title: "Requests",
  type: "line",
  queryType: "sql",
  config,
  queries: [
    {
      query: "SELECT histogram(_timestamp) AS x, count(*) AS y FROM logs GROUP BY x",
      fields: { stream_type: "logs", x: [] },
      config: {},
    },
  ],
});

const RELATIVE = { valueType: "relative", relativeTimePeriod: "15m" };
const ABSOLUTE = { valueType: "absolute", startTime: 1, endTime: 2 };

// Mirrors ViewDashboard's provide: the Auto Run toggle plus the panel's effective range.
const createVisit = (autoRun = { value: true }, globalTime: any = RELATIVE, query: any = {}) =>
  createDashboardFreshOnOpen({
    isAutoRunOn: () => autoRun.value,
    isRelativeRange: (panel) => isEffectivePanelTimeRelative(panel, query, globalTime),
  });

const AUTO_RUN_OFF = { value: false };

const AD_HOC_FILTER = [
  {
    type: "dynamic_filters",
    name: "Dynamic filters",
    value: [{ name: "service", operator: "=", value: "api" }],
    isLoading: false,
    isVariableLoadingPending: false,
  },
];

const mounted: VueWrapper[] = [];

const mountPanel = ({
  visit,
  panel = sqlPanel(),
  time = windowEndingAt(NOW),
  withoutCache = false,
  variables = [],
  injected = undefined,
  withAnnotations = false,
  wholeOnly = false,
}: {
  visit?: DashboardFreshOnOpen | null;
  panel?: any;
  time?: any;
  withoutCache?: boolean;
  variables?: any[];
  injected?: any;
  withAnnotations?: boolean;
  wholeOnly?: boolean;
} = {}) => {
  let loader: any;
  const selectedTimeObj = ref(time);
  const Panel = defineComponent({
    setup() {
      const chartPanelRef = ref(null);
      loader = usePanelDataLoader(
        ref(panel),
        selectedTimeObj,
        ref({ isVariablesLoading: false, values: variables }),
        chartPanelRef,
        ref(false),
        ref("dashboards"),
        ref("dashboard-1"),
        ref("folder-1"),
        ref(null), // reportId
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref("Dashboard"),
        ref("Folder"),
        ref(withoutCache),
        ref(null), // regionClusterParams
        ref(withAnnotations), // allowAnnotationsAPI
        injected ? ref(injected) : undefined,
      );
      return () => h("div", { ref: chartPanelRef });
    },
  });
  const Host = defineComponent({
    setup() {
      if (visit) provide(DASHBOARD_FRESH_ON_OPEN, visit);
      if (wholeOnly) provide(PANEL_CACHE_WHOLE_ONLY, true);
      return () => h(Panel);
    },
  });
  const wrapper = mount(Host);
  mounted.push(wrapper);
  return { wrapper, loader, selectedTimeObj };
};

// Past the observer tick and the debounce; small steps let each awaited stage queue its next timer.
const settle = async () => {
  for (let step = 0; step < 20; step++) await vi.advanceTimersByTimeAsync(20);
};

const hits = (value: number) => [{ x: "2026-10-12T09:50:00", y: value }];

const sendHits = (streamIndex: number, value: number) => {
  const { payload, handlers } = fakes.streams[streamIndex];
  handlers.data(payload, { type: "search_response", content: { results: { hits: hits(value) } } });
};

const endStream = (streamIndex: number) => {
  const { payload, handlers } = fakes.streams[streamIndex];
  handlers.data(payload, { type: "end" });
};

// A cold load in its own earlier visit leaves a complete entry in the cache.
const seedCache = async (
  value: number,
  {
    time = windowEndingAt(NOW - 10 * 60 * 1000),
    visit = createVisit(),
    variables = [] as any[],
  } = {},
) => {
  vi.setSystemTime(time.end_time);
  const { wrapper } = mountPanel({ visit, time, variables });
  await settle();
  sendHits(fakes.streams.length - 1, value);
  endStream(fakes.streams.length - 1);
  await settle();
  wrapper.unmount();
  vi.setSystemTime(NOW);
  fakes.streams.length = 0;
  fakes.saves.length = 0;
};

describe("usePanelDataLoader: fresh on open", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    fakes.cache.clear();
    fakes.saves.length = 0;
    fakes.streams.length = 0;
    fakes.cancelStream = vi.fn();
    fakes.deleteRunningQueries = vi.fn().mockResolvedValue({});
    fakes.streamLookup = async () => "logs";
    fakes.annotations = [];
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = () => callback([{ isIntersecting: true }]);
      this.disconnect = vi.fn();
    }) as any;
  });

  afterEach(() => {
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    vi.useRealTimers();
  });

  describe("an answer the server itself marks as partial", () => {
    const clamp = "Query exceeded: reached max query range limit";
    const answer = async (results: Record<string, unknown>) => {
      const { payload, handlers } = fakes.streams.at(-1)!;
      handlers.data(payload, { type: "search_response_metadata", content: { results } });
      const rows = { hits: hits(10) };
      handlers.data(payload, { type: "search_response_hits", content: { results: rows } });
      handlers.data(payload, { type: "end" });
      handlers.complete(payload, { type: "end" });
      await settle();
    };

    it.each([[[]], [[clamp]]])(
      "is restored on a dashboard with its notices, and asked for again where only whole answers count: %j",
      async (function_error) => {
        const first = mountPanel();
        await settle();
        await answer({ is_partial: true, function_error });
        expect(fakes.cache.size).toBe(1);
        first.wrapper.unmount();
        const restored = mountPanel();
        await settle();
        expect(fakes.streams).toHaveLength(1);
        expect(restored.loader.resultMetaData.value[0][0].is_partial).toBe(true);

        // The entry of the dashboard is still there: only whole answers count on restore too.
        const { wrapper, loader } = mountPanel({ wholeOnly: true });
        await settle();
        expect(fakes.streams).toHaveLength(2);
        fakes.cache.clear();
        await answer({ is_partial: true, function_error });
        expect(loader.data.value).toEqual([hits(10)]);
        expect(fakes.cache.size).toBe(0);
        wrapper.unmount();
        mountPanel({ wholeOnly: true });
        await settle();
        expect(fakes.streams).toHaveLength(3);
        await answer({ is_partial: false });
        expect(fakes.cache.size).toBe(1);
      },
    );
  });

  describe("gating", () => {
    it("re-queries a restored panel when Auto Run is on and the range is relative", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(1);
      expect(fakes.streams[0].payload.queryReq.query.end_time).toBe(NOW);
      expect(fakes.streams[0].payload.clear_cache).toBe(false);
    });

    it("keeps today's restore-only open when Auto Run is off", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: createVisit({ value: false }) });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(0);
    });

    it("never re-queries outside a dashboard view", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: null });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(0);
    });

    it("leaves an absolute global range on its cached result", async () => {
      const absolute = createVisit({ value: true }, ABSOLUTE);
      await seedCache(10, { time: windowEndingAt(NOW), visit: absolute });
      const { loader } = mountPanel({ visit: absolute });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(0);
    });

    it("follows the panel's own relative time over an absolute global range", async () => {
      const panel = sqlPanel({
        panel_time_enabled: true,
        panel_time_range: { type: "relative", relativeTimePeriod: "15m" },
      });
      vi.setSystemTime(NOW - 60_000);
      const first = mountPanel({ visit: createVisit({ value: true }, ABSOLUTE), panel });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();
      vi.setSystemTime(NOW);
      fakes.streams.length = 0;

      mountPanel({ visit: createVisit({ value: true }, ABSOLUTE), panel });
      await settle();

      expect(fakes.streams).toHaveLength(1);
    });

    it("leaves a panel with its own absolute time alone under a relative global range", async () => {
      const panel = sqlPanel({
        panel_time_enabled: true,
        panel_time_range: { type: "absolute", startTime: 1, endTime: 2 },
      });
      const first = mountPanel({ visit: createVisit(), panel });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();
      fakes.streams.length = 0;

      mountPanel({ visit: createVisit(), panel });
      await settle();

      expect(fakes.streams).toHaveLength(0);
    });

    it("loads normally, with nothing held, when there is no cache entry", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      expect(fakes.streams).toHaveLength(1);
      sendHits(0, 7);
      expect(loader.data.value).toEqual([hits(7)]);
    });

    it("reads through the server cache even when Refresh cache & reload was used earlier", async () => {
      await seedCache(10);
      mountPanel({ visit: createVisit(), withoutCache: true });
      await settle();

      expect(fakes.streams).toHaveLength(1);
      expect(fakes.streams[0].payload.clear_cache).toBe(false);
    });

    it("still skips the server cache for a normal load that asked for it", async () => {
      mountPanel({ visit: createVisit(), withoutCache: true });
      await settle();

      expect(fakes.streams[0].payload.clear_cache).toBe(true);
    });

    it("reads the Auto Run gate when the panel loads, not live", async () => {
      await seedCache(10);
      const autoRun = { value: false };
      mountPanel({ visit: createVisit(autoRun) });
      await settle();
      autoRun.value = true;
      await settle();

      expect(fakes.streams).toHaveLength(0);
    });
  });

  describe("hold and swap", () => {
    it("keeps the restored chart and its age until the refresh streams rows, then shows them", async () => {
      await seedCache(10);
      const restoredAt = fakes.cache.get("panel-1").value.lastTriggeredAt;
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      expect(loader.loading.value).toBe(true);
      expect(loader.data.value).toEqual([hits(10)]);
      expect(loader.lastTriggeredAt.value).toBe(restoredAt);

      sendHits(0, 42);
      await settle();
      expect(loader.loading.value).toBe(true);
      expect(loader.data.value).toEqual([hits(42)]);
      expect(loader.lastTriggeredAt.value).toBeGreaterThan(restoredAt);
      expect(loader.isPartialData.value).toBe(false);
      expect(fakes.saves).toHaveLength(0);

      endStream(0);
      expect(loader.loading.value).toBe(false);
      expect(loader.data.value).toEqual([hits(42)]);
      await settle();
      expect(fakes.cache.get("panel-1").value.data).toEqual([hits(42)]);
    });

    it("replaces the restored chart with the error when the refresh fails", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      const { payload, handlers } = fakes.streams[0];
      handlers.error(payload, { content: { message: "querier timed out", code: 504 } });

      expect(loader.loading.value).toBe(false);
      expect(loader.errorDetail.value.message).toBe("querier timed out");
      expect(loader.data.value).not.toEqual([hits(10)]);
    });

    it("keeps the restored chart and its cache entry when the refresh is cancelled", async () => {
      await seedCache(10);
      const entryBefore = fakes.cache.get("panel-1");
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      sendHits(0, 42);
      await settle();

      window.dispatchEvent(new Event("cancelQuery"));

      expect(loader.loading.value).toBe(false);
      expect(loader.data.value).toEqual([hits(10)]);
      expect(loader.isPartialData.value).toBe(false);
      expect(fakes.cancelStream).toHaveBeenCalled();
      await settle();
      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });

    const unmountMidRefresh = async (edition: { isEnterprise: string; isCloud: string }) => {
      const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
      Object.assign(config, edition);
      try {
        const { wrapper } = mountPanel({ visit: createVisit() });
        await settle();
        sendHits(0, 42);
        await settle();

        wrapper.unmount();
        await settle();
      } finally {
        Object.assign(config, original);
      }
    };

    it("does not save the partial refresh over the cache when the panel unmounts mid-refresh", async () => {
      await seedCache(10);
      const entryBefore = fakes.cache.get("panel-1");
      await unmountMidRefresh({ isEnterprise: "true", isCloud: "false" });

      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
      expect(fakes.cancelStream).toHaveBeenCalled();
      expect(fakes.deleteRunningQueries).toHaveBeenCalled();
    });

    it("sends the server-side cancel at unmount on a cloud-only build", async () => {
      await seedCache(10);
      await unmountMidRefresh({ isEnterprise: "false", isCloud: "true" });

      expect(fakes.deleteRunningQueries).toHaveBeenCalled();
    });

    it("skips the server-side cancel at unmount on OSS, which has no query manager route", async () => {
      await seedCache(10);
      await unmountMidRefresh({ isEnterprise: "false", isCloud: "false" });

      expect(fakes.cancelStream).toHaveBeenCalled();
      expect(fakes.deleteRunningQueries).not.toHaveBeenCalled();
    });

    it("keeps holding when a newer run supersedes the refresh, until that run streams rows", async () => {
      await seedCache(10);
      const { loader, selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();

      selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await settle();
      expect(fakes.streams).toHaveLength(2);
      expect(loader.data.value).toEqual([hits(10)]);
      sendHits(1, 99);
      await settle();
      expect(loader.loading.value).toBe(true);
      expect(loader.data.value).toEqual([hits(99)]);

      endStream(1);
      expect(loader.data.value).toEqual([hits(99)]);
      expect(loader.loading.value).toBe(false);
    });
  });

  describe("once per visit", () => {
    it("restores a revisited tab's fresh entry without another query", async () => {
      await seedCache(10);
      const visit = createVisit();
      const first = mountPanel({ visit });
      await settle();
      sendHits(0, 42);
      endStream(0);
      await settle();
      first.wrapper.unmount();

      const revisit = mountPanel({ visit });
      await settle();

      expect(fakes.streams).toHaveLength(1);
      expect(revisit.loader.data.value).toEqual([hits(42)]);
    });

    it("refreshes again on a new visit", async () => {
      await seedCache(10);
      const first = mountPanel({ visit: createVisit() });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();

      mountPanel({ visit: createVisit() });
      await settle();

      expect(fakes.streams).toHaveLength(2);
    });

    it("refreshes a revisited tab whose earlier refresh never completed", async () => {
      await seedCache(10);
      const visit = createVisit();
      const first = mountPanel({ visit });
      await settle();
      first.wrapper.unmount();

      mountPanel({ visit });
      await settle();

      expect(fakes.streams).toHaveLength(2);
    });

    it("refreshes a revisited tab whose cached result is for another window length", async () => {
      await seedCache(10);
      const visit = createVisit();
      const first = mountPanel({ visit });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();

      mountPanel({ visit, time: windowEndingAt(NOW, 60 * 60 * 1000) });
      await settle();

      expect(fakes.streams).toHaveLength(2);
    });

    it("forgets the visit's refreshed panels on reset", async () => {
      await seedCache(10);
      const visit = createVisit();
      const first = mountPanel({ visit });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();

      visit.reset();
      mountPanel({ visit });
      await settle();

      expect(fakes.streams).toHaveLength(2);
    });
  });

  describe("an interrupted run keeps the last complete entry", () => {
    // A restored panel with Auto Run off, then a time change: a normal run, not a held refresh.
    const startNormalRun = async (visit: DashboardFreshOnOpen | null, variables: any[] = []) => {
      const panel = mountPanel({ visit, variables });
      await settle();
      expect(panel.loader.data.value).toEqual([hits(10)]);
      panel.selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await settle();
      return panel;
    };

    it("when the view unmounts mid-run", async () => {
      await seedCache(10, { visit: createVisit(AUTO_RUN_OFF) });
      const entryBefore = fakes.cache.get("panel-1");
      const { wrapper } = await startNormalRun(createVisit(AUTO_RUN_OFF));
      sendHits(0, 42);

      wrapper.unmount();
      await settle();

      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });

    it("when a first load is interrupted, by writing nothing", async () => {
      const { wrapper } = mountPanel({ visit: createVisit() });
      await settle();
      sendHits(0, 42);

      wrapper.unmount();
      await settle();

      expect(fakes.cache.size).toBe(0);
    });

    it("when the run is cancelled", async () => {
      await seedCache(10, { visit: createVisit(AUTO_RUN_OFF) });
      const entryBefore = fakes.cache.get("panel-1");
      await startNormalRun(createVisit(AUTO_RUN_OFF));
      sendHits(0, 42);

      window.dispatchEvent(new Event("cancelQuery"));
      await settle();

      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });

    const endPartialRun = async (panel: ReturnType<typeof mountPanel>, value: number) => {
      sendHits(0, value);
      const { payload, handlers } = fakes.streams[0];
      handlers.complete(payload, { type: "end", partial: true });
      await settle();
      expect(panel.loader.data.value).toEqual([hits(value)]);
      expect(panel.loader.isPartialData.value).toBe(true);
    };

    it("when the next load is cancelled while it waits and the shown rows are partial", async () => {
      const panel = mountPanel({ visit: createVisit(AUTO_RUN_OFF) });
      await settle();
      await endPartialRun(panel, 42);

      panel.selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(fakes.streams).toHaveLength(1);
      window.dispatchEvent(new Event("cancelQuery"));
      await settle();

      expect(panel.loader.data.value).toEqual([hits(42)]);
      expect(fakes.saves).toHaveLength(0);
    });

    it("when the next load is cancelled while it waits, so old rows keep their own window", async () => {
      const visit = createVisit(AUTO_RUN_OFF);
      const { selectedTimeObj } = mountPanel({ visit });
      await settle();
      sendHits(0, 42);
      endStream(0);
      await settle();
      const entry = fakes.cache.get("panel-1");
      expect(entry.cacheTimeRange.end_time).toBe(NOW);

      selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await vi.advanceTimersByTimeAsync(10);
      window.dispatchEvent(new Event("cancelQuery"));
      await settle();

      expect(fakes.cache.get("panel-1")).toBe(entry);
    });

    it("when Cancel reaches a panel whose last run failed", async () => {
      const { loader } = mountPanel({ visit: createVisit(AUTO_RUN_OFF) });
      await settle();
      const { payload, handlers } = fakes.streams[0];
      handlers.error(payload, { content: { message: "querier timed out", code: 504 } });
      expect(loader.errorDetail.value.message).toBe("querier timed out");

      window.dispatchEvent(new Event("cancelQuery"));
      await settle();

      expect(fakes.saves).toHaveLength(0);
    });

    it("when annotations are saved over partial rows while the next load waits", async () => {
      const panel = mountPanel({ visit: createVisit(AUTO_RUN_OFF), withAnnotations: true });
      await settle();
      await endPartialRun(panel, 42);

      panel.selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await vi.advanceTimersByTimeAsync(10);
      fakes.annotations = [{ annotation_id: "a1" }];
      await panel.loader.reloadAnnotations();

      expect(panel.loader.annotations.value).toEqual([{ annotation_id: "a1" }]);
      expect(fakes.saves).toHaveLength(0);
    });

    it("when the annotations of a cancelled refresh arrive over the restored rows", async () => {
      await seedCache(10);
      const entryBefore = fakes.cache.get("panel-1");
      let land: (annotations: any[]) => void = () => {};
      fakes.annotations = new Promise<any[]>((resolve) => (land = resolve));
      const { loader } = mountPanel({ visit: createVisit(), withAnnotations: true });
      await settle();
      expect(fakes.streams).toHaveLength(1);

      window.dispatchEvent(new Event("cancelQuery"));
      land([{ annotation_id: "a1" }]);
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(loader.annotations.value).toEqual([]);
      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });

    it("but annotations saved over the restored rows of a cancelled refresh, with the window of those rows", async () => {
      await seedCache(10);
      const { cacheTimeRange } = fakes.cache.get("panel-1");
      const first = mountPanel({ visit: createVisit(), withAnnotations: true });
      await settle();
      sendHits(0, 42);
      window.dispatchEvent(new Event("cancelQuery"));
      await settle();
      fakes.annotations = [{ annotation_id: "a1" }];
      await first.loader.reloadAnnotations();

      const entry = fakes.cache.get("panel-1");
      expect([entry.value.data, entry.value.annotations]).toEqual([
        [hits(10)],
        [{ annotation_id: "a1" }],
      ]);
      expect(entry.cacheTimeRange).toEqual(cacheTimeRange);

      first.wrapper.unmount();
      const { loader } = mountPanel({ visit: createVisit(AUTO_RUN_OFF), withAnnotations: true });
      await settle();
      expect(loader.data.value).toEqual([hits(10)]);
      expect(loader.annotations.value).toEqual([{ annotation_id: "a1" }]);
    });

    it("when saved annotations are read again and a newer run lands meanwhile", async () => {
      const panel = mountPanel({ visit: createVisit(AUTO_RUN_OFF), withAnnotations: true });
      await settle();
      sendHits(0, 42);
      endStream(0);
      await settle();
      let land: (annotations: any[]) => void = () => {};
      fakes.annotations = new Promise<any[]>((resolve) => (land = resolve));
      const reading = panel.loader.reloadAnnotations();
      fakes.annotations = [];

      panel.selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await settle();
      sendHits(1, 43);
      endStream(1);
      await settle();
      const entry = fakes.cache.get("panel-1");
      expect(entry.cacheTimeRange.end_time).toBe(NOW + 60_000);
      land([{ annotation_id: "old" }]);
      await reading;

      expect(panel.loader.annotations.value).toEqual([]);
      expect(fakes.cache.get("panel-1")).toBe(entry);
    });

    it("when the annotations of a run that was cut short arrive while the next load waits", async () => {
      let land: (annotations: any[]) => void = () => {};
      fakes.annotations = new Promise<any[]>((resolve) => (land = resolve));
      const panel = mountPanel({ visit: createVisit(AUTO_RUN_OFF), withAnnotations: true });
      await settle();
      await endPartialRun(panel, 42);

      panel.selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await vi.advanceTimersByTimeAsync(10);
      land([{ annotation_id: "a1" }]);
      await vi.advanceTimersByTimeAsync(10);

      expect(fakes.streams).toHaveLength(1);
      expect(panel.loader.annotations.value).toEqual([]);
      expect(fakes.saves).toHaveLength(0);
    });

    it("but not the late annotations of a run that had landed before Cancel", async () => {
      let land: (annotations: any[]) => void = () => {};
      fakes.annotations = new Promise<any[]>((resolve) => (land = resolve));
      mountPanel({ visit: createVisit(AUTO_RUN_OFF), withAnnotations: true });
      await settle();
      sendHits(0, 42);
      endStream(0);
      await settle();

      window.dispatchEvent(new Event("cancelQuery"));
      land([{ annotation_id: "a1" }]);
      await settle();

      const { value, cacheTimeRange } = fakes.cache.get("panel-1");
      expect([value.data, value.annotations]).toEqual([[hits(42)], [{ annotation_id: "a1" }]]);
      expect(cacheTimeRange.end_time).toBe(NOW);
    });

    it("and a restore that is cancelled while it reads the cache puts nothing on the panel", async () => {
      await seedCache(10);
      const entry = fakes.cache.get("panel-1");
      let land: (cached: unknown) => void = () => {};
      vi.spyOn(fakes.cache, "get").mockReturnValueOnce(new Promise((resolve) => (land = resolve)));
      const { loader } = mountPanel({ visit: createVisit(AUTO_RUN_OFF) });
      await settle();
      window.dispatchEvent(new Event("cancelQuery"));
      land(entry);
      await settle();
      expect(loader.data.value).toEqual([]);
      expect(fakes.streams).toHaveLength(0);
    });

    it("when the executor drops an aborted run before it streams", async () => {
      const visit = createVisit(AUTO_RUN_OFF);
      await seedCache(10, { visit, variables: AD_HOC_FILTER });
      const entryBefore = fakes.cache.get("panel-1");
      let finishLookup: (stream: string) => void = () => {};
      fakes.streamLookup = () => new Promise((resolve) => (finishLookup = resolve));
      const { wrapper } = await startNormalRun(visit, AD_HOC_FILTER);

      wrapper.unmount();
      finishLookup("logs");
      await settle();

      expect(fakes.streams).toHaveLength(0);
      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });

    it("when an editor run outside the dashboard view is interrupted", async () => {
      await seedCache(10);
      const entryBefore = fakes.cache.get("panel-1");
      const { wrapper } = await startNormalRun(null);
      sendHits(0, 42);

      wrapper.unmount();
      await settle();

      expect(fakes.saves).toHaveLength(0);
      expect(fakes.cache.get("panel-1")).toBe(entryBefore);
    });
  });

  describe("absolute ranges restore only their own window", () => {
    const absolute = () => createVisit({ value: true }, ABSOLUTE);
    const earlier = () => windowEndingAt(NOW - 5 * 60_000);

    it("restores the exact same window", async () => {
      await seedCache(10, { time: earlier(), visit: absolute() });
      const { loader } = mountPanel({ visit: absolute(), time: earlier() });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(0);
    });

    it("loads another window of the same length instead of restoring it", async () => {
      await seedCache(10, { time: earlier(), visit: absolute() });
      const { loader } = mountPanel({ visit: absolute(), time: windowEndingAt(NOW) });
      await settle();

      expect(fakes.streams).toHaveLength(1);
      expect(loader.data.value).not.toEqual([hits(10)]);
      sendHits(0, 7);
      expect(loader.data.value).toEqual([hits(7)]);
    });

    it("applies to a panel's own absolute time under a relative global range", async () => {
      const panel = sqlPanel({
        panel_time_enabled: true,
        panel_time_range: { type: "absolute", startTime: 1, endTime: 2 },
      });
      const first = mountPanel({ visit: createVisit(), panel, time: earlier() });
      await settle();
      endStream(0);
      await settle();
      first.wrapper.unmount();
      fakes.streams.length = 0;

      mountPanel({ visit: createVisit(), panel, time: windowEndingAt(NOW) });
      await settle();

      expect(fakes.streams).toHaveLength(1);
    });

    it("keeps restoring a relative range from an earlier window", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: createVisit(AUTO_RUN_OFF) });
      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(fakes.streams).toHaveLength(0);
    });
  });
  describe("the first load settles", () => {
    const LOADING_FILTER = [{ ...AD_HOC_FILTER[0], isLoading: true }];

    it("only with the restored result, in the same tick", async () => {
      await seedCache(10);
      const { loader } = mountPanel({ visit: createVisit(AUTO_RUN_OFF) });
      const settledWhenDataArrived: boolean[] = [];
      watch(loader.data, () => settledWhenDataArrived.push(loader.isFirstLoadSettled.value));
      expect(loader.isFirstLoadSettled.value).toBe(false);

      await settle();

      expect(loader.data.value).toEqual([hits(10)]);
      expect(loader.isFirstLoadSettled.value).toBe(true);
      expect(settledWhenDataArrived).toEqual([true]);
    });

    it("when a cold first load finishes", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      expect(loader.loading.value).toBe(true);
      expect(loader.isFirstLoadSettled.value).toBe(false);

      endStream(0);

      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("when the first streamed rows arrive, before the stream ends", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      expect(loader.isFirstLoadSettled.value).toBe(false);

      sendHits(0, 7);

      expect(loader.loading.value).toBe(true);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("when rows arrive as streamed hits, once the batch flushes", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      const { payload, handlers } = fakes.streams[0];

      handlers.data(payload, { type: "search_response_metadata", content: { results: {} } });
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: hits(4) } },
      });
      expect(loader.isFirstLoadSettled.value).toBe(false);
      vi.advanceTimersToNextFrame();

      expect(loader.data.value).toEqual([hits(4)]);
      expect(loader.loading.value).toBe(true);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("not on an empty chunk, so No Data cannot flash mid-stream", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      const { payload, handlers } = fakes.streams[0];

      handlers.data(payload, { type: "search_response", content: { results: { hits: [] } } });

      expect(loader.loading.value).toBe(true);
      expect(loader.isFirstLoadSettled.value).toBe(false);
      endStream(0);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("on rows from the second query of a multi-query panel", async () => {
      const panel = sqlPanel();
      panel.queries.push({ ...panel.queries[0] });
      const { loader } = mountPanel({ visit: createVisit(), panel });
      await settle();
      expect(fakes.streams).toHaveLength(1);
      const { payload, handlers } = fakes.streams[0];

      handlers.data(payload, {
        type: "search_response_metadata",
        content: { results: { query_index: 1 } },
      });
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { query_index: 1, hits: hits(3) } },
      });
      vi.advanceTimersToNextFrame();

      expect(loader.loading.value).toBe(true);
      expect(loader.data.value[1]).toEqual(hits(3));
      expect(loader.data.value[0]).toEqual([]);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("and stays settled when the stream fails after rows arrived", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();
      sendHits(0, 7);
      const { payload, handlers } = fakes.streams[0];

      handlers.error(payload, { content: { message: "querier timed out", code: 504 } });

      expect(loader.loading.value).toBe(false);
      expect(loader.isFirstLoadSettled.value).toBe(true);
      expect(loader.errorDetail.value.message).not.toBe("");
    });

    it("when the first load fails", async () => {
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      const { payload, handlers } = fakes.streams[0];
      handlers.error(payload, { content: { message: "querier timed out", code: 504 } });

      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("when the first load is cancelled before it queries", async () => {
      const { loader } = mountPanel({ visit: createVisit(), variables: LOADING_FILTER });
      await settle();
      expect(loader.isFirstLoadSettled.value).toBe(false);

      window.dispatchEvent(new Event("cancelQuery"));
      await settle();

      expect(fakes.streams).toHaveLength(0);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("with nothing to query", async () => {
      const panel = { ...sqlPanel(), queries: [{ query: "", fields: {}, config: {} }] };
      const { loader } = mountPanel({ visit: createVisit(), panel });
      await settle();

      expect(fakes.streams).toHaveLength(0);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("when the time range is not usable", async () => {
      const { loader } = mountPanel({ visit: createVisit(), time: {} });
      await settle();

      expect(fakes.streams).toHaveLength(0);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("with injected PromQL data", async () => {
      const injected = { data: [{ resultType: "matrix", result: [] }], metadata: { queries: [] } };
      const { loader } = mountPanel({ visit: null, injected });
      await settle();

      expect(loader.data.value).toEqual(injected.data);
      expect(loader.isFirstLoadSettled.value).toBe(true);
    });

    it("never while the panel is off screen", async () => {
      await seedCache(10);
      global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
        this.observe = () => callback([{ isIntersecting: false }]);
        this.disconnect = vi.fn();
      }) as any;
      const { loader } = mountPanel({ visit: createVisit() });
      await settle();

      expect(loader.data.value).toEqual([]);
      expect(loader.isFirstLoadSettled.value).toBe(false);
    });

    it("not from a call that a newer one superseded", async () => {
      const { loader, selectedTimeObj } = mountPanel({
        visit: createVisit(),
        variables: LOADING_FILTER,
      });
      await settle();

      selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await settle();

      expect(loader.isFirstLoadSettled.value).toBe(false);
    });
  });
  describe("a single-panel refresh target", () => {
    const refreshPanel = async (selectedTimeObj: any, id = "panel-1") => {
      panelRefreshTargets.set(id, false);
      selectedTimeObj.value = windowEndingAt(NOW + 60_000);
      await settle();
    };

    afterEach(() => {
      panelRefreshTargets.clear();
    });

    it("is cleared once its load finishes", async () => {
      const { selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();
      endStream(0);

      await refreshPanel(selectedTimeObj);
      expect(fakes.streams).toHaveLength(2);
      expect(panelRefreshTargets.get("panel-1")).toBe(false);

      endStream(1);

      expect(panelRefreshTargets.size).toBe(0);
    });

    it("is cleared when its load fails", async () => {
      const { selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();
      endStream(0);

      await refreshPanel(selectedTimeObj);
      const { payload, handlers } = fakes.streams[1];
      handlers.error(payload, { content: { message: "querier timed out", code: 504 } });

      expect(panelRefreshTargets.size).toBe(0);
    });

    it("is cleared when it has nothing to query", async () => {
      const panel = { ...sqlPanel(), queries: [{ query: "", fields: {}, config: {} }] };
      const { selectedTimeObj } = mountPanel({ visit: createVisit(), panel });
      await settle();

      await refreshPanel(selectedTimeObj);

      expect(fakes.streams).toHaveLength(0);
      expect(panelRefreshTargets.size).toBe(0);
    });

    it("is cleared when it unmounts mid-load", async () => {
      const { wrapper, selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();
      endStream(0);
      await refreshPanel(selectedTimeObj);

      wrapper.unmount();

      expect(panelRefreshTargets.size).toBe(0);
    });

    it("is settled while off screen, since it loads only once shown", async () => {
      global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
        this.observe = () => callback([{ isIntersecting: false }]);
        this.disconnect = vi.fn();
      }) as any;
      const { loader, selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();

      await refreshPanel(selectedTimeObj);

      expect(fakes.streams).toHaveLength(0);
      expect(panelRefreshTargets.size).toBe(0);
      expect(loader.isFirstLoadSettled.value).toBe(false);
    });

    it("is kept when another panel's load finishes", async () => {
      mountPanel({ visit: createVisit() });
      panelRefreshTargets.set("panel-2", false);
      await settle();

      endStream(0);

      expect([...panelRefreshTargets]).toEqual([["panel-2", false]]);
    });

    it("still runs once its load finishes after another panel's refresh started", async () => {
      const { selectedTimeObj } = mountPanel({ visit: createVisit() });
      await settle();
      endStream(0);
      await refreshPanel(selectedTimeObj);
      panelRefreshTargets.set("panel-2", false);

      endStream(1);

      expect(isSkippedByPanelRefresh("panel-1")).toBe(false);
      expect(isSkippedByPanelRefresh("panel-3")).toBe(true);
    });
  });
});
