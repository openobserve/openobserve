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
// Cancel, for every request the Insights page sends. Each answer names the view it was asked for, so a
// result on screen can be checked against its warning, the window its drill opens and what is picked.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, reactive, ref, toRef, watch } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

/** What one request was sent for. `n` stands for it in the numbers and texts it answers with. */
interface Asked {
  n: number;
  agent: string;
  filter: boolean;
  start: number;
  end: number;
  round: number;
}
const KINDS = {
  filterCheck: /LIMIT 1$/,
  strip: /as request_count/,
  counts: /^SELECT approx_distinct\(trace_id\) as trace_count/,
  usage: /as total_tokens/,
  agentUsage: /as agent_tokens/,
  p95: /^SELECT COALESCE\(approx_percentile_cont/,
  topErrors: /status_message/,
  failingTools: /gen_ai_tool_name/,
  attribution: /AS unpriced/,
  chart: /./,
} as const;
// Version compare: both arms' totals, the comparison endpoint, and the raw samples it falls back to.
const COMPARE_KINDS = ["arms", "comparison", "samples"];
const net = vi.hoisted(() => ({
  asked: [] as any[],
  requests: [] as string[],
  round: 0,
  hold: new Set<string>(),
  fail: "",
  held: [] as Array<() => void>,
  /** What each kind asked for, and got, in order. */
  sent: {} as Record<string, any[]>,
  landed: {} as Record<string, any[]>,
  /** The cost panel's dimension in each of its requests. */
  dims: [] as string[],
  /** Whether the comparison endpoint can answer; else compare reads raw samples. */
  sketches: true,
  /** Minutes the versions were seen for since the first load. */
  seen: 0,
}));

function viewOf(agent: string, filter: boolean, start: number, end: number): Asked {
  const same = net.asked.find(
    (a: Asked) =>
      a.agent === agent && a.filter === filter && a.start === start && a.round === net.round,
  );
  if (same) return same;
  const next = { n: 101 + net.asked.length, agent, filter, start, end, round: net.round };
  net.asked.push(next);
  return next;
}
/** Answers now, or when the test says so while `kind` is held. */
function deliver(kind: string, asked: Asked, answer: () => void, fail: () => void) {
  net.requests.push(kind);
  (net.sent[kind] ??= []).push(asked);
  const failed = net.fail === kind;
  const land = () => {
    if (!failed) (net.landed[kind] ??= []).push(asked);
    (failed ? fail : answer)();
  };
  if (net.hold.has(kind) || net.hold.has("everything")) net.held.push(land);
  else queueMicrotask(land);
}
const STATS = { storage_size: 1, doc_time_min: 1, doc_time_max: Date.UTC(2027, 0) * 1000 };
// Every other view answers cut short.
const isPartial = (asked: Asked) => asked.n % 2 === 0;

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      const { query } = payload.queryReq;
      const [first] = Array.isArray(query.sql) ? query.sql : [query.sql];
      const sql: string = first.sql ?? first;
      const version = /gen_ai_agent_version = '(\w+)'/.exec(sql)?.[1];
      const arm = version && (/ORDER BY rand/.test(sql) ? "samples" : "arms");
      const kind = arm || Object.entries(KINDS).find(([, pattern]) => pattern.test(sql))![0];
      const agent = (/gen_ai_agent_name = '(\w+)'/.exec(sql)?.[1] ?? "") + (version ?? "");
      const asked = viewOf(agent, /user_id/.test(sql), query.start_time, query.end_time);
      const { n } = asked;
      const dim = /tenant_id/.test(sql) ? "tenant" : "model";
      if (kind === "attribution") net.dims.push(dim);
      const land = () => {
        const hit = {
          ...{ ts: "2026-10-12T09:50:00", request_count: n, trace_count: n, total_tokens: n },
          ...{
            llm_tokens: n,
            p95_duration: n * 1000,
            message: String(n),
            operation: "chat",
            tool: String(n),
          },
          ...{
            v: dim === "tenant" ? `-${n}` : String(n),
            n_values: 1,
            tokens: n,
            cost: 1,
            traces: 1,
            total_cost: 1,
          },
        };
        const results = { hits: [hit], ...(isPartial(asked) ? { is_partial: true } : {}) };
        handlers.data(payload, { type: "search_response_hits", content: { results } });
        handlers.data(payload, { type: "end" });
        handlers.complete(payload, { type: "end" });
      };
      deliver(kind, asked, land, () => handlers.error(payload, { content: { message: "failed" } }));
    },
    cancelStreamQueryBasedOnRequestId: () => {},
  }),
}));
vi.mock("@/composables/dashboard/usePanelCache", () => ({
  usePanelCache: () => ({ getPanelCache: async () => null, savePanelCache: async () => {} }),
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
vi.mock("@/services/http", () => ({
  default: () => ({
    put: async () => ({ data: {} }),
    post: (_url: string, { a }: { a: Record<string, any> }) =>
      new Promise((resolve, reject) => {
        const asked = viewOf(`${a.agent_name}${a.version}`, false, a.start_time, a.end_time);
        const metric = { a: asked.n, b: 1, delta: 0, ci_low: 0, ci_high: 0 };
        const land = () => {
          const sketch = { ...metric, insufficient: !net.sketches };
          resolve({ data: { p50: sketch, p95: sketch, p99: sketch, cost: sketch } });
        };
        deliver("comparison", asked, land, () => reject(new Error("failed")));
      }),
    get: (url: string, { params }: { params?: Record<string, any> } = {}) => {
      const isHealth = url.split("?")[0].endsWith("/gen_ai/data_health");
      if (!isHealth && !url.split("?")[0].endsWith("/gen_ai/agents")) {
        return Promise.resolve({ data: {} });
      }
      const { start_time: start, end_time: end } = params!;
      // Both lists come from one endpoint; the versions one reads a month.
      const wide = end - start > 86_400_000_000;
      const kind = isHealth ? "health" : wide ? "versions" : "agents";
      const { round, seen } = net;
      return new Promise((resolve, reject) => {
        const asked = isHealth
          ? viewOf(params!.agent, false, start, end)
          : { n: 0, agent: "", filter: false, start, end, round };
        const land = () => {
          const agents = ["alpha", "beta"].flatMap((name) =>
            [1, 2, 3].map((version) => ({
              ...{ name, version: String(version), env: "prod", source_stream: "default" },
              source_stream_type: "traces",
              // Each version ran for an hour of its own, then a little longer.
              first_seen: NOW * 1000 - (12 - 2 * version) * HOUR,
              last_seen: lastSeen(version, seen),
            })),
          );
          resolve({ data: isHealth ? { checked_at: asked.n, checks: [] } : { agents } });
        };
        deliver(kind, asked, land, () => reject(new Error("failed")));
      });
    },
  }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({ list: [{ name: "default", stats: STATS }] }),
    getStream: async () => ({
      schema: ["gen_ai_response_model", "tenant_id", "trace_id"].map((name) => ({ name })),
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
  zoConfig: {} as Record<string, unknown>,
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
import { DEFAULT_AI_DATE_STATE, useAiDateRange } from "@/enterprise/composables/useAiDateRange";
import { clearInsightsCaches } from "@/plugins/traces/llmInsightsCache";
import LLMCostAttribution from "@/plugins/traces/LLMCostAttribution.vue";
import LLMFailingToolsTable from "@/plugins/traces/LLMFailingToolsTable.vue";
import LLMInsightsDashboard from "@/plugins/traces/LLMInsightsDashboard.vue";
import LLMTopErrorsTable from "@/plugins/traces/LLMTopErrorsTable.vue";
import LLMInsightsPage from "./LLMInsightsPage.vue";

/** The panel renderer without its chart: it loads through the real loader. */
const PanelSchemaRenderer = defineComponent({
  name: "PanelSchemaRenderer",
  props: ["panelSchema", "selectedTimeObj", "variablesData", "dashboardId", "folderId"],
  emits: ["chart-click", "last-triggered-at-update"],
  setup(props, { emit, expose }) {
    const el = ref(null);
    const args = [
      toRef(props, "panelSchema"),
      toRef(props, "selectedTimeObj"),
      ref({ isVariablesLoading: false, values: [] }),
      el,
      ref(false),
      ref("dashboards"),
      toRef(props, "dashboardId"),
      toRef(props, "folderId"),
      // reportId, runId, tabId, tabName, searchResponse
      ...Array.from({ length: 5 }, () => ref(null)),
      ...[ref(false), ref("Insights"), ref("Folder"), ref(false), ref(null), ref(false)],
    ] as unknown as Parameters<typeof usePanelDataLoader>;
    const { data, lastTriggeredAt } = usePanelDataLoader(...args);
    watch(lastTriggeredAt, (at) => emit("last-triggered-at-update", at));
    expose({ data });
    return () => h("div", { ref: el });
  },
});

const NOW = Date.UTC(2026, 9, 12, 10);
const HOUR = 3_600_000_000;
const lastSeen = (version: number, minutes: number) =>
  NOW * 1000 - (11 - 2 * version) * HOUR + minutes * 60_000_000;
// Another hour, picked by its bounds: as long as the relative one the page opens on.
const PICKED = { startTime: NOW * 1000 - 5 * HOUR, endTime: NOW * 1000 - 4 * HOUR };
const FILTER = "user_id = 'u'";
let page: VueWrapper;
let picked = { agent: "alpha", filter: false, absolute: false };

const settle = async () => {
  for (let step = 0; step < 40; step++) {
    await vi.advanceTimersByTimeAsync(20);
    await flushPromises();
  }
};
const stub = (name: string, props: string[] = []) => ({ name, props, template: "<div />" });
const button = () => page.find('[data-test="ai-llm-insights-refresh-btn"]');
const isLoading = () => button().text().includes("common.cancel");

/** A click on the header's Refresh, or Cancel while the page loads. */
async function press() {
  await button().trigger("click");
  await settle();
}
async function refresh() {
  expect(isLoading()).toBe(false);
  net.round++;
  net.seen++;
  vi.setSystemTime(Date.now() + 120_000);
  await press();
}
const CHANGES = {
  "a plain refresh": refresh,
  "another agent": async () => {
    picked.agent = "beta";
    (page.findComponent(LLMInsightsDashboard).vm as any).selectedAgentName = "beta";
    await settle();
  },
  "another hour": async () => {
    picked.absolute = true;
    page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      ...{ valueType: "absolute", userChangedValue: true },
      ...PICKED,
    });
    await settle();
  },
  "a filter": async () => {
    picked.filter = true;
    page.findComponent({ name: "LLMInsightsSearchBar" }).vm.$emit("apply", FILTER);
    await settle();
  },
};
type Change = keyof typeof CHANGES;

/** Whether an answer belongs to what is picked now; a relative hour stays the same pick as it moves. */
const isPicked = (asked?: Asked) =>
  !!asked &&
  asked.agent === picked.agent &&
  asked.filter === picked.filter &&
  (asked.start === PICKED.startTime) === picked.absolute;

const drawer = () => page.findComponent({ name: "LLMTraceListDrawer" });
const inTable = (component: unknown, column: string) => () => {
  const panel = page.findComponent(component as typeof LLMTopErrorsTable);
  if (!panel.exists()) return undefined;
  const table = panel.findComponent({ name: "OTable" });
  const [first] = table.exists() ? (table.props("data") as Record<string, unknown>[]) : [];
  return first && { n: Number(first[column]), open: () => table.vm.$emit("row-click", first) };
};
const TABLES = {
  topErrors: LLMTopErrorsTable,
  failingTools: LLMFailingToolsTable,
  attribution: LLMCostAttribution,
};
const tile = (id: string) => page.find(`[data-test="llm-insights-kpi-${id}"]`);

/** What each region of the page shows: the number of its answer, and the click that drills into it. */
const REGIONS: Record<string, () => { n: number; open: () => unknown } | undefined> = {
  strip: () => {
    if (!tile("traces").exists()) return undefined;
    const [n, tokens] = ["traces", "tokens"].map((id) => Number(/\d+/.exec(tile(id).text())?.[0]));
    expect(tokens).toBe(n);
    return { n, open: () => tile("traces").trigger("click") };
  },
  topErrors: inTable(LLMTopErrorsTable, "message"),
  failingTools: inTable(LLMFailingToolsTable, "tool"),
  attribution: inTable(LLMCostAttribution, "value"),
  chart: () => {
    const chart = page
      .findAllComponents(PanelSchemaRenderer)
      .find((c) => c.props("panelSchema").id === "llm-traces-over-time");
    const first = (chart?.vm as any)?.data?.[0]?.[0];
    return first && { n: first.trace_count, open: () => chart!.vm.$emit("chart-click", {}) };
  },
};

const RESTARTED = ["topErrors", "failingTools"];
/** The answer each region should show: its last one before Cancel, if that is still what is picked. */
function expected(region: string): Asked | undefined {
  const landed = net.landed[region] ?? [];
  if (region !== "strip") {
    const last = landed.at(-1);
    // The ranking tables start over with every window, as the charts do.
    const start = page.findComponent(LLMInsightsDashboard).props("startTime");
    if (RESTARTED.includes(region) && last?.start !== start) return undefined;
    return isPicked(last) ? last : undefined;
  }
  // The strip shows a view once every query behind its totals has answered.
  const totals = ["counts", "usage", "agentUsage"];
  return landed.findLast((asked) =>
    totals.every((kind) => !net.sent[kind]?.includes(asked) || net.landed[kind]?.includes(asked)),
  );
}

async function checkRegion(region: string, asked: Asked | undefined) {
  const shown = REGIONS[region]();
  expect([region, shown?.n]).toEqual([region, asked?.n]);
  if (!shown || !asked) return;
  expect([region, isPicked(asked)]).toEqual([region, true]);
  await shown.open();
  await nextTick();
  const { stream, scope, selection } = page.findComponent({ name: "LLMTraceListDrawer" }).props();
  expect([region, stream, selection.startTime, selection.endTime]).toEqual([
    ...[region, "default"],
    ...[asked.start, asked.end],
  ]);
  expect(scope).toContain(`gen_ai_agent_name = '${asked.agent}'`);
  expect(scope.includes("user_id")).toBe(asked.filter);
}

async function checkPage(want: Record<string, Asked | undefined>) {
  for (const region of Object.keys(REGIONS)) await checkRegion(region, want[region]);
  // A chip for each region that shows a partial answer, and no other.
  const warned = Object.entries(want).filter(
    ([region, a]) => region !== "chart" && a && isPartial(a),
  );
  expect(page.findAll('[data-test="llm-partial-chip"]')).toHaveLength(warned.length);
}

const REGION_NAMES = Object.keys(REGIONS);
const everyRegion = (of: (region: string) => Asked | undefined) =>
  Object.fromEntries(REGION_NAMES.map((region) => [region, of(region)]));

/** Lets every held answer land, the newest first with `reverse`. */
async function release(reverse = false) {
  net.hold.clear();
  const held = net.held.splice(0);
  (reverse ? held.reverse() : held).forEach((answer) => answer());
  await settle();
}
const pickerAgents = () => (page.findComponent(LLMInsightsDashboard).vm as any).agents;
/** Every region shows the last view that was asked for, and nothing still loads. */
async function checkNewest() {
  const newest = net.asked.findLast((a) => a.agent === picked.agent && a.filter === picked.filter)!;
  expect(newest.round).toBe(net.round);
  expect(isLoading()).toBe(false);
  await checkPage(everyRegion(() => newest));
}

/** The health check is asked per agent and window; a page filter does not narrow it. */
async function checkHealth(asked: Asked | undefined) {
  const strip = page.findComponent({ name: "LLMDataHealthStrip" });
  const { health, checkedWindow } = strip.props();
  expect(["health", health?.checked_at]).toEqual(["health", asked?.n]);
  if (!asked) return;
  expect(checkedWindow).toEqual({ start: asked.start, end: asked.end });
  strip.vm.$emit("view-trace", "t");
  await nextTick();
  expect(page.findComponent({ name: "AiTraceDrawer" }).props("trace")).toMatchObject({
    ...{ stream: "default", startTime: asked.start, endTime: asked.end },
  });
}

const BLOCKS_PAGE = ["strip", "counts", "usage", "agentUsage", "p95", "agents"];
const REQUESTS = [...BLOCKS_PAGE, "health", "versions", ...REGION_NAMES.slice(1)];
// `held`: the request is still out from the change when the page is refreshed. `landed`: only the refresh waits.
const CASES = REQUESTS.flatMap((request) =>
  Object.keys(CHANGES).flatMap((change) =>
    ["held", "landed"].map((order) => [change as Change, request, order] as const),
  ),
);

const dimensions = () =>
  page.findComponent(LLMCostAttribution).findComponent({ name: "OToggleGroup" });
const dimension = () => dimensions().props("modelValue") as string;
/** The other dimension of the cost panel: a request of that panel alone, not of a page load. */
async function toggle() {
  dimensions().vm.$emit("update:modelValue", dimension() === "model" ? "tenant" : "model");
  await settle();
}
const STEPS = { refresh, toggle, cancel: press };
// Every answer waits for the end, then lands in the order it was asked for, or the other way round.
const TOGGLES = [
  "refresh, toggle",
  "toggle, refresh",
  "refresh, toggle, cancel",
  "toggle, refresh, cancel",
  "refresh, cancel, toggle",
  "refresh, toggle, cancel, toggle",
  "refresh, cancel, toggle, refresh",
  "refresh, cancel, refresh, toggle, toggle",
].flatMap((steps) => ["first", "last"].map((order) => [steps, order] as const));

const compareView = () => page.findComponent({ name: "VersionCompareView" });
const align = async (mode: string) => {
  compareView().findAllComponents({ name: "OToggleGroup" })[0].vm.$emit("update:modelValue", mode);
  await settle();
};
const COMPARE_CHANGES = {
  "a plain refresh": refresh,
  "other versions": async () => {
    compareView().findComponent({ name: "VersionCompareBar" }).vm.$emit("update:a", "1");
    await settle();
  },
  "another alignment": () => align("sameWallClock"),
  // Only this alignment reads the page's hour.
  "another hour": CHANGES["another hour"],
};
const COMPARE_CASES = ["versions", "strip", ...COMPARE_KINDS].flatMap((request) =>
  Object.keys(COMPARE_CHANGES).flatMap((change) =>
    ["held", "landed"].map(
      (order) => [change as keyof typeof COMPARE_CHANGES, request, order] as const,
    ),
  ),
);
/** The comparison on screen: its numbers with the windows and notes that describe them. */
function compared() {
  const { windows, result, errorDiff, sparklinesA, sparklinesB, sampledNote } =
    compareView().props();
  return JSON.parse(
    JSON.stringify({ windows, result, errorDiff, sparklinesA, sparklinesB, sampledNote }),
  );
}
const compareCancelled = () => page.find('[data-test="llm-insights-compare-cancelled"]').exists();
/** The comparison is of the versions and windows that were asked for last. */
function checkCompared() {
  const { a, b } = compareView().findComponent({ name: "VersionCompareBar" }).props();
  const { windows, result } = compared();
  const { startTime } = page.findComponent(LLMInsightsDashboard).props();
  const isWall = compareView().findComponent({ name: "OToggleGroup" }).props("modelValue");
  for (const [version, n, window] of [
    [a, result.nA, windows.a],
    [b, result.nB, windows.b],
  ]) {
    const asked = net.sent.arms.findLast((arm) => arm.agent === `alpha${version}`);
    expect(n).toBe(asked.n);
    expect(asked.start).toBe(isWall === "sameWallClock" ? startTime : window.start);
  }
  expect(compareCancelled()).toBe(false);
  expect(isLoading()).toBe(false);
}
async function enterCompare() {
  await page.find('[data-test="llm-insights-compare-entry"]').trigger("click");
  await settle();
}

describe("LLMInsightsPage — Cancel", () => {
  const edition = config.isEnterprise;
  beforeEach(async () => {
    config.isEnterprise = "true";
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    queryClient.clear();
    clearInsightsCaches();
    useAiDateRange().state.value = { ...DEFAULT_AI_DATE_STATE, relativeTimePeriod: "1h" };
    picked = { agent: "alpha", filter: false, absolute: false };
    Object.assign(net, { asked: [], requests: [], round: 0, held: [], sent: {}, landed: {} });
    Object.assign(net, { fail: "", dims: [], sketches: true, seen: 0 });
    state.zoConfig = {};
    net.hold.clear();
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = () => callback([{ isIntersecting: true }]);
      this.disconnect = vi.fn();
      this.unobserve = vi.fn();
    }) as any;
    page = mount(LLMInsightsPage, {
      global: {
        stubs: {
          PanelSchemaRenderer,
          OPageLayout: { template: "<div><slot name='actions' /><slot /></div>" },
          OTable: stub("OTable", ["data", "emptyMessage"]),
          DateTime: stub("DateTime"),
          LLMInsightsSearchBar: stub("LLMInsightsSearchBar"),
          LLMTraceListDrawer: stub("LLMTraceListDrawer", ["stream", "scope", "selection"]),
          LLMDataHealthStrip: stub("LLMDataHealthStrip", ["health", "checkedWindow"]),
          AiTraceDrawer: stub("AiTraceDrawer", ["trace"]),
          ReleaseWatchCard: stub("ReleaseWatchCard", ["variants"]),
          VersionCompareBar: stub("VersionCompareBar", ["a", "b"]),
          VersionWindowCard: true,
          VersionCompareBanner: true,
          VersionDeltaStrip: true,
          VersionErrorDiff: true,
          VersionOverlayChart: true,
          CreateAlertAction: true,
          KpiSparkline: true,
        },
      },
    });
    page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      ...{ valueType: "relative", relativeTimePeriod: "1h", userChangedValue: false },
    });
    await settle();
  });
  afterEach(() => {
    page.unmount();
    vi.useRealTimers();
    config.isEnterprise = edition;
  });

  it("shows one view everywhere once loaded", async () => {
    expect(isLoading()).toBe(false);
    await checkPage(everyRegion(() => net.asked[0]));
  });

  it.each(CASES)(
    "after %s and a refresh, Cancel drops a late %s answer (%s)",
    async (change, request, order) => {
      if (order === "held") net.hold.add(request);
      await CHANGES[change]();
      if (order === "landed") expect(isLoading()).toBe(false);
      let standing = JSON.stringify(picked);
      if (isLoading()) {
        // The change itself never finished, so nothing on the page belongs to it.
        if (change !== "a plain refresh") standing = "";
      } else {
        // Something must keep the page loading, or there is nothing to cancel.
        for (const kind of order === "held" ? ["everything"] : [request, "strip"])
          net.hold.add(kind);
        await refresh();
      }
      expect(isLoading()).toBe(true);
      const want = everyRegion(expected);
      const wantHealth = net.landed.health.findLast((a) =>
        isPicked({ ...a, filter: picked.filter }),
      );
      const wantVersions = net.landed.versions.at(-1);

      await press();
      const sent = [...net.requests];
      await release();
      expect(net.requests).toEqual(sent);
      expect(isLoading()).toBe(false);

      const cancelled = page.find('[data-test="llm-insights-cancelled"]').exists();
      expect(cancelled).toBe(standing === "");
      // Charts are not stopped by Cancel: each shows its own latest answer.
      want.chart = expected("chart");
      await checkPage(cancelled ? {} : want);
      if (!cancelled) {
        // Without an answer for this view a table says so, not that it found nothing.
        for (const [region, table] of Object.entries(TABLES)) {
          if (want[region]) continue;
          expect(page.findComponent(table).findComponent({ name: "OTable" }).props()).toMatchObject(
            {
              emptyMessage: "emptyState.searchCancelled.title",
            },
          );
        }
        await checkHealth(wantHealth);
        const { variants } = page.findComponent({ name: "ReleaseWatchCard" }).props();
        // Every refresh so far listed them as seen a minute longer.
        expect(variants[0].last_seen).toBe(lastSeen(1, wantVersions.round));
      }

      // The agent list is no result of a view: the picker keeps it.
      expect(pickerAgents()).not.toHaveLength(0);

      await refresh();
      await checkNewest();
    },
  );

  it.each(TOGGLES)(
    "shows the cost panel's newest request after %s, with the oldest answer %s",
    async (steps, order) => {
      const kept = { asked: net.landed.attribution.at(-1), dim: "model" };
      let newest = kept;
      net.hold.add("everything");
      for (const step of steps.split(", ") as (keyof typeof STEPS)[]) {
        await STEPS[step]();
        newest =
          step === "cancel" ? kept : { asked: net.sent.attribution.at(-1), dim: net.dims.at(-1)! };
      }
      // A request of its own asks for what the page names, whatever load came before it.
      const { startTime } = page.findComponent(LLMInsightsDashboard).props();
      if (!steps.endsWith("cancel")) expect(newest.asked.start).toBe(startTime);
      await release(order === "last");

      expect(isLoading()).toBe(false);
      expect(dimension()).toBe(newest.dim);
      const shown = REGIONS.attribution()!;
      expect(shown.n).toBe(newest.dim === "tenant" ? -newest.asked.n : newest.asked.n);
      shown.open();
      await nextTick();
      const { seriesSql, startTime: from } = drawer().props("selection");
      expect(seriesSql.includes("tenant_id")).toBe(newest.dim === "tenant");
      expect(from).toBe(newest.asked.start);

      if (dimension() === "tenant") await toggle();
      await refresh();
      await checkNewest();
    },
  );

  it.each(Object.keys(KINDS).filter((kind) => kind !== "filterCheck"))(
    "leaves nothing pending when the %s query fails, and recovers on the next refresh",
    async (kind) => {
      net.fail = kind;
      await refresh();
      expect(isLoading()).toBe(false);
      if (["strip", "counts", "usage", "agentUsage"].includes(kind)) {
        // The page says so instead of its panels.
        expect(page.find('[data-test="llm-insights-empty-error"]').exists()).toBe(true);
        expect(Object.values(REGIONS).map((region) => region())).toEqual(
          REGION_NAMES.map(() => undefined),
        );
      } else {
        const newest = net.asked.at(-1);
        await checkPage(everyRegion((region) => (region === kind ? undefined : newest)));
      }
      net.fail = "";
      await refresh();
      await checkNewest();
    },
  );

  it.each(["cancel, the same hour again", "a filter"])(
    "takes the answer of an agents request that an ended load started, after %s",
    async (then) => {
      net.hold.add("agents");
      await CHANGES["another hour"]();
      const asked = net.requests.length;
      if (then === "a filter") await CHANGES["a filter"]();
      else {
        await press();
        await CHANGES["another hour"]();
      }
      expect(net.requests.slice(asked)).not.toContain("agents");
      expect(isLoading()).toBe(true);
      await release();
      await checkNewest();
    },
  );

  it.each(COMPARE_CASES)(
    "comparing versions, after %s and a refresh, Cancel drops a late %s answer (%s)",
    async (change, request, order) => {
      await enterCompare();
      if (change === "another hour") await align("sameWallClock");
      checkCompared();
      net.sketches = request !== "samples";
      let before = compared();
      if (order === "held") net.hold.add(request);
      await COMPARE_CHANGES[change]();
      let isOther = change !== "a plain refresh";
      if (!isLoading()) {
        checkCompared();
        before = compared();
        isOther = false;
        for (const kind of order === "held" ? ["everything"] : [request, "strip"])
          net.hold.add(kind);
        await refresh();
      }
      expect(isLoading()).toBe(true);
      const isRunning = compareView().props("loading");
      const want = isRunning ? before : compared();

      await press();
      const sent = [...net.requests];
      await release();
      expect(net.requests).toEqual(sent);
      expect(isLoading()).toBe(false);
      expect(compareCancelled()).toBe(isRunning && isOther);
      if (!compareCancelled()) expect(compared()).toEqual(want);

      // Nothing in the list moved since, and the comparison still runs again.
      net.seen--;
      await refresh();
      checkCompared();
      expect(net.sent.arms.at(-1).round).toBe(net.round);
      (page.findComponent(LLMInsightsDashboard).vm as any).exitCompareMode();
      await settle();
      await checkNewest();
    },
  );

  it("says so when Cancel stops the list a comparison opens on, and compares on the next refresh", async () => {
    net.hold.add("everything");
    await refresh();
    await enterCompare();
    await press();
    await release();
    expect(compareCancelled()).toBe(true);
    await refresh();
    checkCompared();
  });

  it("loads the hour the page names on leaving a comparison made after Cancel", async () => {
    await enterCompare();
    await align("sameWallClock");
    net.hold.add("strip");
    await CHANGES["another hour"]();
    await press();
    await release();
    // The comparison is of the new hour; the page behind it never loaded that one.
    await COMPARE_CHANGES["other versions"]();
    checkCompared();
    (page.findComponent(LLMInsightsDashboard).vm as any).exitCompareMode();
    await settle();
    await checkNewest();
  });

  it("ends what is running when the next load has nothing to ask", async () => {
    [...Object.keys(KINDS), "health"].forEach((kind) => net.hold.add(kind));
    await refresh();
    state.zoConfig = { llm_insights_large_stream_bytes: 1 };
    const { vm } = page.findComponent(LLMInsightsDashboard) as any;
    vm.filterMode = "stream";
    void vm.refresh();
    await settle();
    expect(page.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);
    expect(isLoading()).toBe(false);
    await release();
    expect(isLoading()).toBe(false);
    vm.filterMode = "agent";
    await refresh();
    await checkNewest();
  });

  it("keeps the window of a cached answer for its drill", async () => {
    const [first] = net.asked;
    await CHANGES["another agent"]();
    vi.setSystemTime(NOW + 25_000);
    picked.agent = "alpha";
    page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      ...{ valueType: "relative", relativeTimePeriod: "1h", userChangedValue: false },
    });
    (page.findComponent(LLMInsightsDashboard).vm as any).selectedAgentName = "alpha";
    await settle();
    const { startTime } = page.findComponent(LLMInsightsDashboard).props();
    expect(startTime).toBeGreaterThan(first.start);
    // Charts have their own cache, off here, so they ask again.
    await checkPage(everyRegion((region) => (region === "chart" ? net.asked.at(-1) : first)));
    await checkHealth(first);
  });
});
