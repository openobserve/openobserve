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

// @vitest-environment jsdom
//
// Counts what the Insights page asks the server for. Everything runs for real down to the transport:
// the KPI queries, the panel loader, the tables and the caches; only the chart itself is left out.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, reactive, ref, toRef } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

const net = vi.hoisted(() => ({
  sql: [] as string[],
  agents: 0,
  versions: 0,
  health: 0,
  panelCache: new Map<string, any>(),
  traces: 0,
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      const query = payload.queryReq.query;
      const statements: string[] = Array.isArray(query.sql) ? query.sql : [query.sql];
      net.sql.push(...statements.map((s: any) => (typeof s === "string" ? s : s.sql)));
      queueMicrotask(() => {
        handlers.data(payload, {
          type: "search_response_hits",
          content: { results: { hits: [{ ts: "2026-10-12T09:50:00", request_count: 1 }] } },
        });
        handlers.data(payload, { type: "end" });
        handlers.complete(payload, { type: "end" });
      });
    },
    cancelStreamQueryBasedOnRequestId: () => {},
  }),
}));

vi.mock("@/composables/dashboard/usePanelCache", () => ({
  usePanelCache: (folder: string, dashboard: string, panel: string) => {
    const id = `${folder}/${dashboard}/${panel}`;
    return {
      getPanelCache: async () => net.panelCache.get(id) ?? null,
      savePanelCache: async (key: any, value: any, cacheTimeRange: any) => {
        net.panelCache.set(id, JSON.parse(JSON.stringify({ key, value, cacheTimeRange })));
      },
    };
  },
}));
vi.mock("@/composables/dashboard/useAnnotations", () => ({
  useAnnotations: () => ({ refreshAnnotations: async () => [] }),
}));
vi.mock("@/utils/query/sqlUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/query/sqlUtils")>()),
  addLabelsToSQlQuery: async (query: string) => query,
  getStreamFromQuery: async () => "default",
}));
vi.mock("@/composables/useLogs/logsUtils", () => ({
  default: () => ({ checkTimestampAlias: () => true }),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: async () => {
      net.agents++;
      return {
        agents: ["alpha", "beta"].map((name) => ({
          name,
          env: "prod",
          version: "1",
          source_stream: "default",
        })),
      };
    },
    listVersionsForCompare: async () => {
      net.versions++;
      return [];
    },
  },
}));
vi.mock("@/services/gen-ai-data-health.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/gen-ai-data-health.service")>()),
  getDataHealth: async () => {
    net.health++;
    return { status: "ok", checks: [], unpriced_models: [] };
  },
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({ list: [{ name: "default", settings: { is_llm_stream: true } }] }),
    getStream: async () => ({
      schema: ["gen_ai_response_model", "trace_id"].map((name) => ({ name })),
    }),
  }),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn(), replace: async () => {}, resolve: () => ({ href: "/" }) }),
  useRoute: () => ({ name: "aiLLMInsights", query: {} }),
}));
const state = reactive({
  selectedOrganization: { identifier: "org-1" },
  zoConfig: {},
  timezone: "UTC",
  organizationData: {
    organizationSettings: { scrape_interval: 15 },
    allDashboardData: {} as Record<string, unknown>,
  },
});
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state }),
}));

import config from "@/aws-exports";
import { queryClient } from "@/composables/query/queryClient";
import { usePanelDataLoader } from "@/composables/dashboard/usePanelDataLoader";
import { clearInsightsCaches } from "./llmInsightsCache";
import LLMInsightsDashboard from "./LLMInsightsDashboard.vue";

/** The panel renderer without its chart: it loads through the real loader. */
const PanelSchemaRenderer = defineComponent({
  props: ["panelSchema", "selectedTimeObj", "variablesData", "dashboardId", "folderId"],
  setup(props) {
    const el = ref(null);
    usePanelDataLoader(
      toRef(props, "panelSchema"),
      toRef(props, "selectedTimeObj"),
      ref({ isVariablesLoading: false, values: [] }),
      el,
      ref(false),
      ref("dashboards"),
      toRef(props, "dashboardId"),
      toRef(props, "folderId"),
      ref(null), // reportId
      ref(null), // runId
      ref(null), // tabId
      ref(null), // tabName
      ref(null), // searchResponse
      ref(false), // is_ui_histogram
      ref("Insights"),
      ref("Folder"),
      ref(false), // shouldRefreshWithoutCache
      ref(null), // regionClusterParams
      ref(false), // allowAnnotationsAPI
    );
    return () => h("div", { ref: el });
  },
});

const NOW = Date.UTC(2026, 9, 12, 10);
const WINDOW = { startTime: (NOW - 3_600_000) * 1000, endTime: NOW * 1000 };
let page: VueWrapper;

const settle = async () => {
  for (let step = 0; step < 40; step++) {
    await vi.advanceTimersByTimeAsync(20);
    await flushPromises();
  }
};

/** What `action` made the page ask for. */
async function requestsOf(action: () => unknown) {
  const before = { sql: net.sql.length, agents: net.agents, versions: net.versions };
  const healthBefore = net.health;
  await action();
  await settle();
  return {
    searches: net.sql.length - before.sql,
    agents: net.agents - before.agents,
    versions: net.versions - before.versions,
    health: net.health - healthBefore,
  };
}

const open = () => {
  page = mount(LLMInsightsDashboard, {
    props: { streamName: "default", ...WINDOW },
    global: {
      stubs: {
        PanelSchemaRenderer,
        CreateAlertAction: true,
        LLMInsightsSearchBar: true,
        LLMDataHealthStrip: true,
        KpiSparkline: true,
        OTable: true,
      },
    },
  });
  return (page.vm as any).refresh(undefined, undefined, false);
};
const pick = (name: string) => () => {
  (page.vm as any).selectedAgentName = name;
};

describe("LLMInsightsDashboard — requests to the server", () => {
  const edition = config.isEnterprise;
  beforeEach(() => {
    config.isEnterprise = "true";
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    queryClient.clear();
    clearInsightsCaches();
    net.panelCache.clear();
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = () => callback([{ isIntersecting: true }]);
      this.disconnect = vi.fn();
      this.unobserve = vi.fn();
    }) as any;
  });
  afterEach(() => {
    page.unmount();
    vi.useRealTimers();
    config.isEnterprise = edition;
  });

  it("counts a first load, a switch, a return, a refresh and a search", async () => {
    const counts = {
      firstLoad: await requestsOf(open),
      switchAgent: await requestsOf(pick("beta")),
      returnToFirst: await requestsOf(pick("alpha")),
      refresh: await requestsOf(() => (page.vm as any).refresh()),
      search: await requestsOf(() => (page.vm as any).applySearch("span_status = 'ERROR'")),
    };
    expect(counts).toEqual({
      firstLoad: { searches: 12, agents: 1, versions: 1, health: 1 },
      switchAgent: { searches: 12, agents: 0, versions: 1, health: 1 },
      returnToFirst: { searches: 0, agents: 0, versions: 0, health: 0 },
      refresh: { searches: 12, agents: 1, versions: 1, health: 1 },
      // One more search checks the filter's syntax first.
      search: { searches: 13, agents: 0, versions: 0, health: 0 },
    });
  });
});
