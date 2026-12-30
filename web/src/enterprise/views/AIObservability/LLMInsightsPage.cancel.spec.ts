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
import { getCurrentInstance, nextTick, reactive } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

/** What one request was sent for. `n` stands for it in the numbers and texts it answers with. */
interface Asked {
  n: number;
  agent: string;
  /** The user the page filter names; "" without one. */
  filter: string;
  start: number;
  end: number;
  round: number;
}
const KINDS = {
  filterCheck: /LIMIT 1$/,
  watch: /AS (msg|sessions)/,
  filterTraces: /^SELECT DISTINCT trace_id/,
  taskDuration: /as trace_p50/,
  strip: /as request_count/,
  counts: /^SELECT approx_distinct\(trace_id\) as trace_count/,
  agentUsage: /as agent_tokens/,
  topErrors: /status_message/,
  failingTools: /gen_ai_tool_name/,
  attribution: /AS unpriced/,
  costTrend: /as cost FROM/,
  chart: /./,
} as const;
const net = vi.hoisted(() => ({
  asked: [] as any[],
  requests: [] as string[],
  round: 0,
  hold: new Set<string>(),
  fail: "",
  /** Whether the counts find agent runs; without them the task duration has a query of its own. */
  runs: true,
  /** The kinds whose answers have no rows. */
  empty: [] as string[],
  /** The kind whose first rows land at once while the end of its answer waits. */
  split: "",
  held: [] as Array<(() => void) & { kind: string }>,
  /** What each kind asked for, and got, in order. */
  sent: {} as Record<string, any[]>,
  landed: {} as Record<string, any[]>,
  /** The kind whose streams end before all of their rows came. */
  cut: "",
  /** Streams the page stopped. The charts rely on the transport to end theirs; every other part drops it itself. */
  stopped: new Set<string>(),
  /** The cost panel's dimension in each of its requests. */
  dims: [] as string[],
}));

function viewOf(agent: string, filter: string, start: number, end: number): Asked {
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
  const failed = !!net.fail && [kind, asked.agent].includes(net.fail);
  const land = () => {
    if (!failed) (net.landed[kind] ??= []).push(asked);
    (failed ? fail : answer)();
  };
  // The check of a filter comes before the change it makes.
  const isHeld = net.hold.has(kind) || (net.hold.has("everything") && kind !== "filterCheck");
  if (isHeld) net.held.push(Object.assign(land, { kind }));
  else queueMicrotask(land);
}
const NOBODY = { n: 0, agent: "", filter: "", start: 0, end: 0 };
/** The user of the page filter: as typed, or in the id of the trace it was resolved to. */
const filterOf = (sql: string) => /(?:user_id = '|trace_id IN \('t-)(\w)'/.exec(sql)?.[1] ?? "";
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
      // Version compare reads one version at a time, as Release watch does.
      const arm = version && !KINDS.watch.test(sql) && "arms";
      const kind = arm || Object.entries(KINDS).find(([, pattern]) => pattern.test(sql))![0];
      const agent = (/gen_ai_agent_name = '(\w+)'/.exec(sql)?.[1] ?? "") + (version ?? "");
      const asked = viewOf(agent, filterOf(sql), query.start_time, query.end_time);
      const { n } = asked;
      const dim = /tenant_id/.test(sql) ? "tenant" : "model";
      if (kind === "attribution") net.dims.push(dim);
      const land = () => {
        if (kind === "chart" && net.stopped.has(payload.traceId)) return;
        const hit = {
          ...{ ts: "2026-10-12T09:50:00", request_count: n, trace_count: n, total_tokens: n },
          ...{ model: "m", ok: n, errored: 0, p95: n },
          ...{
            trace_id: `t-${asked.filter}`,
            llm_tokens: n,
            p95_duration: n * 1000,
            ...{ ttft_p50: n / 1000, ttft_p95: n / 100, trace_p50: n * 1000, trace_p95: n * 9000 },
            ...(net.runs ? { run_p50: n * 1000, run_p95: n * 9000 } : {}),
            message: String(n),
            described: 1,
            operation: "chat",
            tool: String(n),
          },
          ...{
            v: dim === "tenant" ? `-${n}` : String(n),
            n_values: 1,
            tokens: n,
            cost: n,
            traces: 1,
            total_cost: 1,
            sessions: n,
          },
        };
        const hits = net.empty.includes(kind) ? [] : [hit];
        // Counts cut short cannot say that there is no agent run, so the traces would not be asked.
        const isCut = isPartial(asked) && (net.runs || kind !== "counts");
        const results = { hits, ...(isCut ? { is_partial: true } : {}) };
        // The server marks the answer in its metadata, which comes before the rows.
        if (isCut) {
          const marked = {
            type: "search_response_metadata",
            content: { results: { is_partial: true } },
          };
          handlers.data(payload, marked);
        }
        handlers.data(payload, { type: "search_response_hits", content: { results } });
        const end = () => {
          if (net.cut === kind) return handlers.complete(payload, { type: "end", partial: true });
          handlers.data(payload, { type: "end" });
          handlers.complete(payload, { type: "end" });
        };
        if (net.split === kind) net.held.push(Object.assign(end, { kind }));
        else end();
      };
      deliver(kind, asked, land, () => handlers.error(payload, { content: { message: "failed" } }));
    },
    cancelStreamQueryBasedOnRequestId: ({ trace_id }: { trace_id: string }) => {
      net.stopped.add(trace_id);
    },
  }),
}));
vi.mock("@/composables/query/persisters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query/persisters")>()),
  // The charts' cache stays on; only its copy on disk is off.
  idbPersister: {},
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
        const asked = viewOf(`${a.agent_name}${a.version}`, "", a.start_time, a.end_time);
        const metric = { a: asked.n, b: 1, delta: 0, ci_low: 0, ci_high: 0 };
        const land = () => {
          const sketch = { ...metric, insufficient: false };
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
      const { round } = net;
      return new Promise((resolve, reject) => {
        const asked = isHealth
          ? viewOf(params!.agent ?? "", "", start, end)
          : { n: 0, agent: "", filter: "", start, end, round };
        const land = () => {
          const agents = ["alpha", "beta", "gamma"].flatMap((name) =>
            [1, 2, 3].map((version) => ({
              ...{ name, version: String(version), env: "prod", source_stream: "default" },
              source_stream_type: "traces",
              // Each version ran for an hour of its own, then a minute more per refresh.
              first_seen: NOW * 1000 - (12 - 2 * version) * HOUR,
              last_seen: lastSeen(version, round),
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
  default: () => {
    // Top errors reads the stream's columns before it asks, so that read is a request of its own.
    const isTopErrors = getCurrentInstance()?.type.__name === "LLMTopErrorsTable";
    const kind = isTopErrors ? "errorColumns" : "schema";
    return {
      getStreams: async () => ({ list: [{ name: "default", stats: STATS }] }),
      getStream: () =>
        new Promise((resolve) => {
          const fields = [
            ...["gen_ai_response_model", "tenant_id", "trace_id", "status_message"],
            ...["gen_ai_response_time_to_first_chunk", "gen_ai_root_agent_name"],
            "gen_ai_agent_name",
          ];
          const land = () => resolve({ schema: fields.map((name) => ({ name, type: "Utf8" })) });
          deliver(kind, { ...NOBODY, round: net.round }, land, land);
        }),
    };
  },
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
import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import { DEFAULT_AI_DATE_STATE, useAiDateRange } from "@/enterprise/composables/useAiDateRange";
import {
  clearInsightsCaches,
  costAttributionCache,
  panelTableCache,
  topErrorsCache,
} from "@/plugins/traces/llmInsightsCache";
import LLMCostAttribution from "@/plugins/traces/LLMCostAttribution.vue";
import LLMFailingToolsTable from "@/plugins/traces/LLMFailingToolsTable.vue";
import LLMInsightsDashboard from "@/plugins/traces/LLMInsightsDashboard.vue";
import LLMTopErrorsTable from "@/plugins/traces/LLMTopErrorsTable.vue";
import ReleaseWatchCard from "@/enterprise/components/AIObservability/ReleaseWatchCard.vue";
import LLMInsightsPage from "./LLMInsightsPage.vue";

const NOW = Date.UTC(2026, 9, 12, 10);
const HOUR = 3_600_000_000;
const lastSeen = (version: number, minutes: number) =>
  NOW * 1000 - (11 - 2 * version) * HOUR + minutes * 60_000_000;
// Hours picked by their bounds, as long as the relative one the page opens on.
const HOURS = [5, 7].map((ago) => ({
  startTime: NOW * 1000 - ago * HOUR,
  endTime: NOW * 1000 - (ago - 1) * HOUR,
}));
let page: VueWrapper;
// What the page names. `hour` is an index in HOURS, or null for the relative one.
let picked = { agent: "alpha", filter: "", hour: null as number | null };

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
  vi.setSystemTime(Date.now() + 120_000);
  await press();
}
async function pickAgent(name: string) {
  picked.agent = name;
  (page.findComponent(LLMInsightsDashboard).vm as any).selectedAgentName = name;
  await settle();
}
async function pickHour(hour: number | null) {
  picked.hour = hour;
  page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
    userChangedValue: true,
    ...(hour === null
      ? { valueType: "relative", relativeTimePeriod: "1h" }
      : { valueType: "absolute", ...HOURS[hour] }),
  });
  await settle();
}
async function applyFilter(user: string) {
  picked.filter = user;
  const bar = page.findComponent({ name: "LLMInsightsSearchBar" });
  bar.vm.$emit("apply", user && `user_id = '${user}'`);
  await settle();
}
const CHANGES = {
  "a plain refresh": refresh,
  "another agent": () => pickAgent("beta"),
  "another hour": () => pickHour(0),
  "a filter": () => applyFilter("u"),
};
type Change = keyof typeof CHANGES;

/** Whether an answer belongs to what is picked now; a relative hour stays the same pick as it moves. */
const isPicked = (asked?: Asked) =>
  !!asked &&
  asked.agent === picked.agent &&
  asked.filter === picked.filter &&
  HOURS.findIndex((hour) => hour.startTime === asked.start) === (picked.hour ?? -1);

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
/** The number in the chart that is drawn, not in the rows it was last given. */
const inChart = (id: string) => () => {
  const chart = page
    .findAllComponents(PanelSchemaRenderer)
    .find((c) => c.props("panelSchema").id === `llm-${id}`);
  if (!chart || chart.classes("invisible")) return undefined;
  const drawn = chart.findComponent({ name: "ChartRenderer" });
  const series = drawn.exists() ? (drawn.props("data") as any)?.options?.series : undefined;
  const values = (series ?? []).flatMap((of: any) => (of.data ?? []).map((at: any) => at?.[1]));
  const n = values.find((value: unknown) => Number(value) > 0);
  return n && { n: Number(n), open: () => chart.vm.$emit("chart-click", {}) };
};
const tile = (id: string) => page.find(`[data-test="llm-insights-kpi-${id}"]`);
const inTile = (id: string) => {
  const value = tile(id).exists() && tile(id).find('[data-test="llm-insights-kpi-value"]');
  const [n] = (value && value.exists() && /\d+/.exec(value.text())) || [];
  return n === undefined ? undefined : Number(n);
};

/** What each region of the page shows: the number of its answer, and the click that drills into it. */
const REGIONS: Record<string, () => { n: number; open: () => unknown } | undefined> = {
  strip: () => {
    if (!tile("traces").exists() || page.find('[data-test="llm-insights-not-run"]').exists())
      return undefined;
    const [n, tokens, ttft] = ["traces", "tokens", "ttft"].map(inTile) as number[];
    expect([tokens, ttft]).toEqual([n, n]);
    // Never the duration of another load beside these totals.
    expect([n, undefined]).toContain(inTile("task-duration"));
    return { n, open: () => tile("traces").trigger("click") };
  },
  taskDuration: () => {
    const n = inTile("task-duration");
    if (n === undefined || page.find('[data-test="llm-insights-not-run"]').exists())
      return undefined;
    return { n, open: () => tile("task-duration").trigger("click") };
  },
  topErrors: inTable(LLMTopErrorsTable, "message"),
  failingTools: inTable(LLMFailingToolsTable, "tool"),
  attribution: inTable(LLMCostAttribution, "value"),
  chart: inChart("traces-over-time"),
  // Waits for the totals to say which usage it must count.
  costTrend: inChart("cost-trend"),
};
const CHARTS = ["chart", "costTrend"];
// Tiles of the strip: one warning speaks for both.
const TILES = ["strip", "taskDuration"];
// Ask for themselves, once for each load.
const PANELS = ["attribution", "failingTools", "topErrors"];

/** The cost panel and the usage charts wait for the totals of the view the page just committed. */
const waitsForUsage = () => {
  const costs = page.findComponent(LLMCostAttribution);
  return costs.exists() && !!costs.props("pending");
};
/** What each region should show: the answer to its last request, unless Cancel stopped that or it no longer fits. */
function expected(region: string): Asked | undefined {
  if (region === "taskDuration" && net.runs) return expected("strip");
  const landed = net.landed[region] ?? [];
  if (region !== "strip") {
    const last = landed.at(-1);
    if (last !== net.sent[region]?.at(-1)) return undefined;
    // Top errors asks only once it knows the stream's columns, so its last load may still wait for those.
    if (region === "topErrors" && net.held.some((answer) => answer.kind === "errorColumns"))
      return undefined;
    if (["attribution", "costTrend"].includes(region) && waitsForUsage()) return undefined;
    return isPicked(last) ? last : undefined;
  }
  // The strip shows a view once every query behind its totals has answered.
  const totals = ["counts", "agentUsage"];
  const last = landed.findLast((asked) =>
    totals.every((kind) => !net.sent[kind]?.includes(asked) || net.landed[kind]?.includes(asked)),
  );
  return isPicked(last) ? last : undefined;
}

async function checkRegion(region: string, asked: Asked | undefined) {
  const shown = REGIONS[region]();
  expect([region, shown?.n]).toEqual([region, asked?.n]);
  if (!shown || !asked) return;
  expect([region, isPicked(asked)]).toEqual([region, true]);
  if (CHARTS.includes(region) && isPartial(asked)) {
    // Its points miss rows, so a click opens no list of their traces.
    const { selection: before } = drawer().props();
    await shown.open();
    await nextTick();
    expect([region, drawer().props("selection")]).toEqual([region, before]);
    return;
  }
  await shown.open();
  await nextTick();
  const { stream, scope, selection } = page.findComponent({ name: "LLMTraceListDrawer" }).props();
  expect([region, stream, selection.startTime, selection.endTime]).toEqual([
    ...[region, "default"],
    ...[asked.start, asked.end],
  ]);
  expect(scope).toContain(`gen_ai_agent_name = '${asked.agent}'`);
  expect(filterOf(scope)).toBe(asked.filter);
}

async function checkPage(want: Record<string, Asked | undefined>) {
  for (const region of Object.keys(REGIONS)) await checkRegion(region, want[region]);
  if (want.strip && !want.taskDuration && !isLoading())
    expect(tile("task-duration").text()).toContain("taskDurationNotLoaded");
  // A chip for each region that shows a partial answer, and no other.
  const warned = Object.entries(want).filter(
    ([region, a]) => ![...CHARTS, "taskDuration"].includes(region) && a && isPartial(a),
  );
  const chips = page
    .findAll('[data-test="llm-partial-chip"]')
    .filter((chip) => !chip.element.closest('[data-test="release-watch-card"]'));
  expect(chips).toHaveLength(warned.length);
}

/** The answer behind the number a region shows. */
const answerOf = (region: string, n?: number) => {
  const answers = TILES.includes(region) ? net.asked : net.landed[region];
  return n === undefined ? undefined : answers?.find((asked) => asked.n === Math.abs(n));
};
/** What the Release watch card compares: a request of its own per version, over the first day of each. */
const watched = () => {
  const card = page.findComponent(ReleaseWatchCard);
  return card.exists()
    ? answerOf("watch", (card.vm as any).measures?.next?.sessions as number)
    : undefined;
};
/** At any time, loading or not: whatever a region shows was asked for what the page names now. */
function checkFits() {
  const cost = REGIONS.attribution()?.n;
  if (cost) expect(["dimension", cost < 0]).toEqual(["dimension", dimension() === "tenant"]);
  for (const [region, read] of Object.entries(REGIONS)) {
    const n = read()?.n;
    if (n === undefined) continue;
    const asked = answerOf(region, n);
    expect([region, asked, isPicked(asked)]).toEqual([region, asked, true]);
  }
  // The table keeps the rows of its last load on screen while the next one runs.
  for (const [region, table] of Object.entries(TABLES)) {
    const panel = page.findComponent(table);
    const row = panel.exists() && panel.find('[data-test="o2-table-row-0"] td');
    if (!row || !row.exists()) continue;
    const n = Number(row.text());
    if (region === "attribution")
      expect(["painted", n < 0]).toEqual(["painted", dimension() === "tenant"]);
    const asked = answerOf(region, n);
    expect(["painted", region, asked, isPicked(asked)]).toEqual(["painted", region, asked, true]);
  }
  const { health } = page.findComponent({ name: "LLMDataHealthStrip" }).exists()
    ? page.findComponent({ name: "LLMDataHealthStrip" }).props()
    : { health: undefined };
  if (health) {
    const asked = answerOf("health", health.checked_at)!;
    expect(["health", isPicked({ ...asked, filter: picked.filter })]).toEqual(["health", true]);
  }
  const card = watched();
  if (card) expect(card.agent).toMatch(new RegExp(`^${picked.agent}`));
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
  if (watched()) expect(["watch", watched()!.round]).toEqual(["watch", net.round]);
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

const BLOCKS_PAGE = ["strip", "counts", "agentUsage", "filterTraces", "agents", "schema"];
const REQUESTS = [
  ...BLOCKS_PAGE,
  "health",
  "versions",
  "watch",
  "errorColumns",
  ...REGION_NAMES.slice(1),
];
// `held`: the request is still out from the change when the page is refreshed. `landed`: only the refresh waits.
const CASES = REQUESTS.flatMap((request) =>
  Object.keys(CHANGES).flatMap((change) =>
    ["held", "landed"].map((order) => [change as Change, request, order] as const),
  ),
);

// From the first view (A) to a second (B), and before all of B has answered to a third, or back to A.
const TRIPS = {
  agent: { B: () => pickAgent("beta"), A: () => pickAgent("alpha"), C: () => pickAgent("gamma") },
  hour: { B: () => pickHour(0), A: () => pickHour(null), C: () => pickHour(1) },
  filter: { B: () => applyFilter("u"), A: () => applyFilter(""), C: () => applyFilter("w") },
};
const TRIP_CASES = REQUESTS.flatMap((request) =>
  Object.keys(TRIPS).flatMap((kind) =>
    (["A", "C"] as const).map((last) => [kind as keyof typeof TRIPS, last, request] as const),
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
const compareResult = () => compareView().props("result");
async function leaveCompare() {
  (page.findComponent(LLMInsightsDashboard).vm as any).exitCompareMode();
  await settle();
}
async function enterCompare() {
  await page.find('[data-test="llm-insights-compare-entry"]').trigger("click");
  await settle();
}

const scopeBar = () => page.findComponent({ name: "AiScopeBar" });
let agentBefore = "";
const WALK = {
  ...{ hold: () => void net.hold.add("everything"), land: () => release() },
  ...{ filter: TRIPS.filter.B, agent: TRIPS.agent.B, hour: TRIPS.hour.B },
  ...{ "no filter": TRIPS.filter.A, "first agent": TRIPS.agent.A, "first hour": TRIPS.hour.A },
  ...{ refresh: () => (isLoading() ? undefined : refresh()), toggle: STEPS.toggle },
  cancel: () => (isLoading() ? press() : undefined),
  ...{ empty: () => void (net.empty = REGION_NAMES.slice(1)), full: () => void (net.empty = []) },
  ...{ fail: () => void (net.fail = "strip"), heal: () => void (net.fail = "") },
  // The whole stream, which is too large to ask for.
  oversized: async () => {
    state.zoConfig = { llm_insights_large_stream_bytes: 1 };
    agentBefore = picked.agent;
    picked.agent = "";
    scopeBar().vm.$emit("filter-mode-change", "stream");
    await settle();
    if (!picked.filter)
      expect(page.find('[data-test="llm-insights-large-stream-notice"]').exists()).toBe(true);
  },
  "back to agents": async () => {
    picked.agent = agentBefore;
    scopeBar().vm.$emit("filter-mode-change", "agent");
    await settle();
  },
  ...{ compare: () => enterCompare(), leave: () => leaveCompare() },
  // Only the answers of the cost panel that were asked for so far.
  "land costs": async () => {
    const isCost = ({ kind }: { kind: string }) => kind === "attribution";
    const late = net.held.filter(isCost);
    net.held = net.held.filter((answer) => !isCost(answer));
    late.forEach((answer) => answer());
    await settle();
  },
};
type Step = keyof typeof WALK;
const MIDDLES = ["", "fail", "oversized, back to agents", "compare, leave", "toggle"];
const WALKS = [
  ...[
    ["filter", "no filter"],
    ["agent", "first agent"],
    ["hour", "first hour"],
  ].flatMap(([away, back]) =>
    MIDDLES.flatMap((middle) =>
      ["land", `${back}, land`, `${back}, cancel, land`, "cancel, land"].map((end) =>
        middle === "fail"
          ? `fail, ${away}, hold, ${end}`
          : ["hold", away, middle, end].filter(Boolean).join(", "),
      ),
    ),
  ),
  "fail, agent, heal, oversized, hold, back to agents, cancel, land",
  "fail, hour, heal, oversized, hold, back to agents, cancel, land",
  "fail, agent, heal, oversized, hold, back to agents, first agent, cancel, land",
  "hold, filter, no filter, toggle, land",
  "hold, filter, no filter, toggle, cancel, land",
  "hold, toggle, refresh, toggle, land costs, land",
  "hold, toggle, filter, toggle, land costs, land",
  "hold, refresh, toggle, land costs, cancel, land",
  "toggle, hold, filter, toggle, no filter, land",
  "compare, hold, leave, refresh, cancel, compare, land, leave",
  "empty, filter, full, no filter, filter, no filter",
  "empty, agent, full, first agent, agent, first agent",
  "empty, hour, full, first hour, hour, hold, first hour, cancel, land",
  "empty, filter, full, no filter, hold, agent, first agent, filter, cancel, land",
];

/** The regions with nothing to show say why: only a page that loads may show a placeholder. */
function checkSettled() {
  if (isLoading()) return;
  expect(page.findAllComponents({ name: "LLMInsightsSkeleton" })).toHaveLength(0);
  expect(page.findAll('[data-test="llm-panel-pending"]')).toHaveLength(0);
}

describe("LLMInsightsPage — Cancel", () => {
  const edition = config.isEnterprise;
  async function open() {
    page = mount(LLMInsightsPage, {
      global: {
        stubs: {
          // The only part without a canvas in jsdom; it is handed the chart it would draw.
          ChartRenderer: stub("ChartRenderer", ["data"]),
          OPageLayout: { template: "<div><slot name='actions' /><slot /></div>" },
          DateTime: stub("DateTime"),
          LLMInsightsSearchBar: stub("LLMInsightsSearchBar"),
          LLMTraceListDrawer: stub("LLMTraceListDrawer", ["stream", "scope", "selection"]),
          LLMDataHealthStrip: stub("LLMDataHealthStrip", ["health", "checkedWindow"]),
          AiTraceDrawer: stub("AiTraceDrawer", ["trace"]),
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
  }
  /** Opens the page again as if for the first time. */
  async function reopen() {
    page.unmount();
    clearInsightsCaches();
    queryClient.clear();
    await open();
  }
  /** Opens a stream without agent runs, whose traces are timed after its totals. */
  async function openWithoutRuns() {
    net.runs = false;
    await reopen();
    expect(net.sent.taskDuration).toHaveLength(1);
  }
  beforeEach(async () => {
    config.isEnterprise = "true";
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    queryClient.clear();
    clearInsightsCaches();
    useAiDateRange().state.value = { ...DEFAULT_AI_DATE_STATE, relativeTimePeriod: "1h" };
    picked = { agent: "alpha", filter: "", hour: null };
    Object.assign(net, { asked: [], requests: [], round: 0, held: [], sent: {}, landed: {} });
    Object.assign(net, { fail: "", split: "", cut: "", empty: [], dims: [], runs: true });
    net.stopped.clear();
    state.zoConfig = {};
    net.hold.clear();
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = () => callback([{ isIntersecting: true }]);
      this.disconnect = vi.fn();
      this.unobserve = vi.fn();
    }) as any;
    await open();
  });
  afterEach(() => {
    page.unmount();
    // Recorded calls (matchMedia listeners) would keep every page of the run in memory.
    vi.clearAllMocks();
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
      if (request === "taskDuration") await openWithoutRuns();
      if (order === "held") net.hold.add(request);
      await CHANGES[change]();
      if (order === "landed") expect(isLoading()).toBe(false);
      checkFits();
      if (!isLoading()) {
        // Something must keep the page loading, or there is nothing to cancel.
        for (const kind of order === "held" ? ["everything"] : [request, "strip"])
          net.hold.add(kind);
        await refresh();
      }
      expect(isLoading()).toBe(true);
      const want = everyRegion(expected);
      const isTokenTrendStopped = !want.chart || waitsForUsage();
      // It is part of the cost tile, so the one of the totals' window stays, also when a newer one answered before them.
      const wantHealth = net.landed.health.findLast(
        (a) => isPicked({ ...a, filter: picked.filter }) && a.end === want.strip?.end,
      );
      const wantVersions = net.landed.versions.at(-1);
      const wantWatch = watched();

      await press();
      const sent = [...net.requests];
      await release();
      expect(net.requests).toEqual(sent);
      expect(isLoading()).toBe(false);

      const cancelled = page.find('[data-test="llm-insights-cancelled"]').exists();
      // Without totals for what the page names there is nothing to stand on.
      expect(cancelled).toBe(!want.strip);
      checkFits();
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
        // Traces and latency are asked together; cost and tokens once the totals say which usage to count.
        const stopped = [!want.chart, !want.chart, !want.costTrend, isTokenTrendStopped];
        expect(page.findAll('[data-test="llm-panel-cancelled"]')).toHaveLength(
          stopped.filter(Boolean).length,
        );
        await checkHealth(wantHealth);
        expect(watched()).toBe(wantWatch);
        const { variants } = page.findComponent(ReleaseWatchCard).props();
        // Every refresh so far listed them as seen a minute longer.
        expect(variants[0].last_seen).toBe(lastSeen(1, wantVersions.round));
      }

      // The agent list is no result of a view: the picker keeps it.
      expect(pickerAgents()).not.toHaveLength(0);

      const before = net.requests.length;
      await refresh();
      await checkNewest();
      const asked = net.requests.slice(before).filter((kind) => PANELS.includes(kind));
      expect(asked.sort()).toEqual(PANELS);
    },
  );

  it.each(TRIP_CASES)(
    "from one %s to a second and on to %s, Cancel shows nothing of another view (%s held)",
    async (kind, last, request) => {
      if (request === "taskDuration") await openWithoutRuns();
      net.hold.add(request);
      await TRIPS[kind].B();
      checkFits();
      net.hold.add("everything");
      await TRIPS[kind][last]();
      checkFits();
      const want = everyRegion(expected);

      // A view that is all in the caches loads nothing.
      const isCancelled = isLoading();
      if (isCancelled) await press();
      checkFits();
      const sent = [...net.requests];
      await release();
      if (isCancelled) expect(net.requests).toEqual(sent);
      expect(isLoading()).toBe(false);
      checkFits();
      const shown = everyRegion((region) => answerOf(region, REGIONS[region]()?.n));
      await checkPage(shown);
      const cancelled = page.find('[data-test="llm-insights-cancelled"]').exists();
      expect(cancelled).toBe(!shown.strip);
      // What still fits stays.
      for (const region of cancelled ? ["strip"] : REGION_NAMES)
        if (want[region]) expect([region, shown[region]]).toEqual([region, want[region]]);

      await refresh();
      await checkNewest();
    },
  );

  it("checks the window of the numbers that stay when the check is run again after a Cancel", async () => {
    const first = net.landed.strip.at(-1);
    net.hold.add("strip");
    await refresh();
    expect(net.landed.health.at(-1).end).not.toBe(first.end);
    await press();
    await checkHealth(first);

    page.findComponent({ name: "LLMDataHealthStrip" }).vm.$emit("rerun");
    await settle();
    const { checkedWindow } = page.findComponent({ name: "LLMDataHealthStrip" }).props();
    expect(checkedWindow).toEqual({ start: first.start, end: first.end });
  });

  it("back on a view before the second one answered, Cancel keeps the first one's totals and health check", async () => {
    const first = net.landed.strip.at(-1);
    net.hold.add("strip").add("health");
    await pickHour(0);
    const late = net.held.splice(0);
    expect(late).toHaveLength(2);
    // The way back waits for its agents, so it has not asked for its own totals yet.
    net.hold.add("agents");
    await pickHour(null);
    late.forEach((answer) => answer());
    await settle();
    expect(isLoading()).toBe(true);

    await press();
    const sent = [...net.requests];
    // A second Cancel starts nothing; the button reads Refresh by now.
    (page.findComponent(LLMInsightsDashboard).vm as any).cancel();
    await release();
    expect(net.requests).toEqual(sent);
    await checkRegion("strip", first);
    await checkHealth(first);
    checkFits();

    await refresh();
    await checkNewest();
  });

  it.each(TOGGLES)(
    "shows the cost panel's newest request after %s, with the oldest answer %s",
    async (steps, order) => {
      let dim = "model";
      net.hold.add("everything");
      for (const step of steps.split(", ") as (keyof typeof STEPS)[]) {
        await STEPS[step]();
        if (step === "toggle") dim = dim === "model" ? "tenant" : "model";
      }
      await release(order === "last");
      // The panel asks once the totals say which usage to count, so its last request may come now.
      const newest = steps.endsWith("cancel") ? undefined : net.sent.attribution.at(-1);
      // A request of its own asks for what the page names, whatever load came before it.
      if (newest) expect([isPicked(newest), net.dims.at(-1)]).toEqual([true, dim]);

      expect(isLoading()).toBe(false);
      expect(dimension()).toBe(dim);
      const shown = REGIONS.attribution();
      expect(shown?.n).toBe(newest && (dim === "tenant" ? -newest.n : newest.n));
      if (newest) {
        shown!.open();
        await nextTick();
        const { seriesSql, startTime: from } = drawer().props("selection");
        expect(seriesSql.includes("tenant_id")).toBe(dim === "tenant");
        expect(from).toBe(newest.start);
      }

      if (dimension() === "tenant") await toggle();
      await refresh();
      await checkNewest();
    },
  );

  it.each(Object.keys(KINDS).filter((kind) => !kind.startsWith("filter")))(
    "leaves nothing pending when the %s query fails, and recovers on the next refresh",
    async (kind) => {
      if (kind === "taskDuration") await openWithoutRuns();
      net.fail = kind;
      await refresh();
      expect(isLoading()).toBe(false);
      if (["strip", "counts", "agentUsage"].includes(kind)) {
        // The page says so instead of its panels.
        expect(page.find('[data-test="llm-insights-empty-error"]').exists()).toBe(true);
        expect(Object.values(REGIONS).map((region) => region())).toEqual(
          REGION_NAMES.map(() => undefined),
        );
      } else {
        const newest = net.asked.findLast(isPicked);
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

  it("loads the hour the page names on leaving a comparison made after Cancel", async () => {
    await enterCompare();
    await align("sameWallClock");
    net.hold.add("strip");
    await CHANGES["another hour"]();
    await press();
    await release();
    // The comparison is of the new hour; the page behind it never loaded that one.
    compareView().findComponent({ name: "VersionCompareBar" }).vm.$emit("update:a", "1");
    await settle();
    expect(compareResult()).not.toBeNull();
    await leaveCompare();
    await checkNewest();
  });

  it.each([
    ["filter, toggle", "filterTraces"],
    ["filter, toggle, cancel", "filterTraces"],
    ["filter, toggle, cancel, toggle", "filterTraces"],
    ["filter, toggle, refresh", "filterTraces"],
    ["agent, toggle", "agents"],
    ["agent, toggle", "agentUsage"],
    ["hour, toggle", "agents"],
    ["hour, toggle, cancel, toggle", "agents"],
  ])(
    "asks and shows no cost of another view while a change waits: %s (%s held)",
    async (steps, request) => {
      net.hold.add(request);
      const changes = { filter: "a filter", agent: "another agent", hour: "another hour" } as const;
      for (const step of steps.split(", ") as (keyof typeof changes | keyof typeof STEPS)[]) {
        const before = (net.sent.attribution ?? []).length;
        if (step === "refresh" && isLoading()) await press();
        if (step === "toggle" && !page.findComponent(LLMCostAttribution).exists()) continue;
        await (
          step in changes ? CHANGES[changes[step as keyof typeof changes]] : STEPS[step as "toggle"]
        )();
        checkFits();
        for (const asked of (net.sent.attribution ?? []).slice(before))
          expect(isPicked(asked)).toBe(true);
      }
      await release();
      checkFits();
      if (!isLoading() && page.find('[data-test="llm-insights-cancelled"]').exists())
        await refresh();
      checkFits();
      const shown = REGIONS.attribution()!;
      expect(shown.n < 0).toBe(dimension() === "tenant");
      expect(isPicked(answerOf("attribution", shown.n))).toBe(true);
    },
  );

  it("asks again for the view it returns to when a Cancel in between stopped its panels", async () => {
    await applyFilter("u");
    // Without the second filter's totals the page goes on standing on the first one's.
    ["topErrors", "strip"].forEach((kind) => net.hold.add(kind));
    await applyFilter("w");
    clearInsightsCaches();
    queryClient.clear();
    net.hold.add("everything");
    await applyFilter("u");
    await press();
    await release();
    // Its search for the second filter was stopped, and the way back had not asked yet.
    expect(REGIONS.topErrors()).toBeUndefined();
    await applyFilter("w");
    checkFits();
    expect(REGIONS.topErrors()).toBeDefined();
  });

  it.each(WALKS)(
    "shows only what the page names, and says why when that is nothing: %s",
    async (steps) => {
      for (const step of steps.split(", ") as Step[]) {
        // A page that failed or was cancelled has no cost panel to turn.
        if (step === "toggle" && !page.findComponent(LLMCostAttribution).exists()) continue;
        if (step === "compare" && !page.find('[data-test="llm-insights-compare-entry"]').exists())
          continue;
        await WALK[step]();
        if (!compareView().exists()) checkFits();
        checkSettled();
      }
      expect(isLoading()).toBe(false);
      const costs = page.findComponent(LLMCostAttribution);
      const isCancelled = steps.includes("cancel");
      if (costs.exists() && !isCancelled) expect(REGIONS.attribution()).toBeDefined();

      net.fail = "";
      await refresh();
      if (dimension() === "tenant") await toggle();
      await checkNewest();
    },
  );

  it("says so when its first load fails, instead of showing zeros", async () => {
    net.fail = "strip";
    await reopen();
    expect(page.find('[data-test="llm-insights-empty-error"]').exists()).toBe(true);
    expect(tile("traces").exists()).toBe(false);
    net.fail = "";
    await refresh();
    await checkNewest();
  });

  it("loads the page on leaving a comparison made after its first load was cancelled", async () => {
    ["strip", "health"].forEach((kind) => net.hold.add(kind));
    await reopen();
    await press();
    await release();
    await enterCompare();
    expect(compareResult()).not.toBeNull();
    await leaveCompare();
    await checkNewest();
  });

  it.each(["agent", "filter", "hour"] as const)(
    "asks nothing for the panels a second Cancel brings back on the way back from another %s",
    async (kind) => {
      net.hold.add("everything");
      await TRIPS[kind].B();
      await press();
      net.held = [];
      // The panels are gone, so they mount again; nothing of the first view is left in their caches.
      clearInsightsCaches();
      queryClient.clear();
      await TRIPS[kind].A();
      expect(isLoading()).toBe(true);
      const sent = [...net.requests];
      await press();
      expect(net.requests).toEqual(sent);
      checkFits();
      checkSettled();
      await release();
      expect(net.requests).toEqual(sent);
      expect(REGIONS.strip()).toBeDefined();
      checkFits();
      checkSettled();

      await refresh();
      await checkNewest();
    },
  );

  it.each(["agent", "filter", "hour"] as const)(
    "loads the dimension picked after Cancel on the way back from another %s",
    async (kind) => {
      ["strip", "attribution"].forEach((request) => net.hold.add(request));
      await TRIPS[kind].B();
      // The way back waits for its agents again, so the page still stands on the second view.
      net.hold.add("everything");
      queryClient.clear();
      await TRIPS[kind].A();
      await press();
      const { length } = net.dims;
      await toggle();
      expect(net.dims.slice(length)).toEqual(["tenant"]);
      await release();
      checkFits();
      expect(REGIONS.attribution()!.n).toBeLessThan(0);
    },
  );

  it("shows a cached answer without rows as such after a chart that had some", async () => {
    const chart = page
      .findAllComponents(PanelSchemaRenderer)
      .find((c) => c.props("panelSchema").id === "llm-traces-over-time")!;
    net.empty = ["chart"];
    await applyFilter("u");
    net.empty = [];
    await applyFilter("");
    expect(REGIONS.chart()).toBeDefined();
    const { length } = net.sent.chart;
    await applyFilter("u");
    expect(net.sent.chart).toHaveLength(length);
    checkSettled();
    expect(chart.classes("invisible")).toBe(false);
    expect(REGIONS.chart()).toBeUndefined();
    expect(chart.find('[data-test="no-data"]').exists()).toBe(true);
  });

  it.each(["land", "back, land"])(
    "draws no first rows of a view over the chart of another: filter, %s",
    async (then) => {
      const chart = page
        .findAllComponents(PanelSchemaRenderer)
        .find((c) => c.props("panelSchema").id === "llm-traces-over-time")!;
      const drawnBefore = chart.findComponent({ name: "ChartRenderer" }).props("data");
      net.split = "chart";
      await applyFilter("u");
      // The rows of the second view are in the renderer, laid over the first view's chart.
      expect(chart.findComponent({ name: "ChartRenderer" }).props("data")).not.toBe(drawnBefore);
      expect(REGIONS.chart()).toBeUndefined();
      net.split = "";
      if (then.startsWith("back")) await applyFilter("");
      checkFits();
      await release();
      checkFits();
      expect(REGIONS.chart()).toBeDefined();
      checkSettled();
    },
  );

  it("shows no chart of another view when a failed one is asked again", async () => {
    net.fail = "chart";
    await applyFilter("u");
    expect(REGIONS.chart()).toBeUndefined();
    net.fail = "";
    net.hold.add("chart");
    await refresh();
    checkFits();
    expect(REGIONS.chart()).toBeUndefined();
    await release();
    await checkNewest();
  });

  it("draws a chart again for another filter that matches the same traces", async () => {
    await pickHour(0);
    await applyFilter("u");
    const bar = page.findComponent({ name: "LLMInsightsSearchBar" });
    bar.vm.$emit("apply", "(user_id = 'u')");
    await settle();
    expect(REGIONS.chart()).toBeDefined();
    checkSettled();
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

  it("shows each picked window its own data, although both round to the same minutes", async () => {
    // As the picker replays a link: nothing is refreshed, so what is cached may serve.
    const open = async (startTime: number) => {
      page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
        ...{ valueType: "absolute", startTime, endTime: startTime + 60_000_000 },
        userChangedValue: false,
      });
      await settle();
      return net.asked.findLast((asked: Asked) => asked.agent && asked.start === startTime);
    };
    const S = 1_000_000;
    const start = NOW * 1000 - HOUR;
    const checkOwn = async (asked: Asked) => {
      HOURS.push({ startTime: asked.start, endTime: asked.end });
      picked.hour = HOURS.length - 1;
      await checkPage(everyRegion(() => asked));
      await checkHealth(asked);
      HOURS.pop();
    };
    // Only a whole answer is cached, and every other view answers in part.
    for (const second of [1, 30, 59]) await checkOwn(await open(start + second * S));
  });

  it("shows Today and the last hour their own data, although both round to the same minutes", async () => {
    const midnight = Date.UTC(2026, 9, 13);
    const show = async (period: string, seconds: number, start: number) => {
      vi.setSystemTime(midnight + (3_600 + seconds) * 1000);
      page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
        ...{ valueType: "relative", relativeTimePeriod: period, userChangedValue: false },
      });
      await settle();
      const asked = net.asked.findLast((a: Asked) => a.agent === "alpha" && a.start === start);
      await checkPage(everyRegion(() => asked));
      await checkHealth(asked);
      return asked;
    };
    // Only a whole answer is cached, and every other view answers in part.
    if (net.asked.length % 2) net.asked.push(NOBODY);
    expect(isPartial(await show("calendar:day:0", 20, midnight * 1000))).toBe(false);
    await show("1h", 40, (midnight + 40_000) * 1000);
  });

  it("asks nothing for a chart that comes into view after its load was cancelled", async () => {
    const seen: ((isIntersecting: boolean) => void)[] = [];
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      seen.push((isIntersecting) => callback([{ isIntersecting }]));
      this.observe = () => callback([{ isIntersecting: false }]);
      this.disconnect = vi.fn();
    }) as any;
    await reopen();
    net.hold.add("strip");
    await refresh();
    const sent = [...net.requests];
    await press();
    seen.forEach((show) => show(true));
    await settle();
    expect(net.requests).toEqual(sent);
    expect(page.findAll('[data-test="llm-panel-cancelled"]')).toHaveLength(4);

    net.hold.clear();
    net.held = [];
    await refresh();
    seen.forEach((show) => show(true));
    await settle();
    await checkNewest();
  });

  it("keeps a chart that landed after its refresh replaced one still running", async () => {
    await pickHour(0);
    // The totals land, so the page can be refreshed while the charts still run.
    net.hold.add("chart");
    await refresh();
    expect(isLoading()).toBe(false);
    net.hold.clear();
    net.hold.add("strip");
    await refresh();
    await press();
    await release();
    expect(net.sent.chart.at(-1).round).toBe(net.round);
    await checkRegion("chart", net.sent.chart.at(-1));
    expect(page.findAll('[data-test="llm-panel-cancelled"]')).toHaveLength(0);
  });

  it.each([
    ["cut short", "chart", false],
    ["whole", "", true],
  ])(
    "while a refresh waits, a click on a chart that is %s opens its traces only if it is whole",
    async (_, cut, isOpened) => {
      await pickHour(0);
      net.cut = cut;
      await refresh();
      net.cut = "";
      net.hold.add("chart");
      await refresh();
      expect(isLoading()).toBe(false);
      expect(net.sent.chart.at(-1).round).toBe(net.round);
      const isListOpen = async () => {
        await REGIONS.chart()!.open();
        return !!drawer().props("selection");
      };
      expect(await isListOpen()).toBe(isOpened);
      // Another timezone draws the same rows again.
      state.timezone = "Asia/Kolkata";
      await settle();
      state.timezone = "UTC";
      await settle();
      expect(await isListOpen()).toBe(isOpened);
      await release();
      // Every other view answers in part, which opens nothing.
      if (isPartial(net.sent.chart.at(-1))) await refresh();
      expect(await isListOpen()).toBe(true);
    },
  );

  it("does not keep a chart whose stream was cut short when Cancel ends its load", async () => {
    net.cut = "chart";
    net.hold.add("strip");
    await refresh();
    // Its rows are not all there, so a click opens no list of their traces.
    await REGIONS.chart()!.open();
    expect(drawer().props("selection")).toBeFalsy();
    await press();
    expect(REGIONS.chart()).toBeUndefined();
    expect(page.findAll('[data-test="llm-panel-cancelled"]').length).toBeGreaterThan(0);

    net.cut = "";
    await release();
    await refresh();
    await checkNewest();
  });

  it.each(["cancel, another agent, back", "another agent, back"])(
    "restores no chart that landed for the load before while a refresh waits for its agents: %s",
    async (then) => {
      await pickHour(0);
      net.hold.add("chart");
      await refresh();
      expect(isLoading()).toBe(false);
      net.hold.add("agents");
      await refresh();
      const isChart = ({ kind }: { kind: string }) => kind === "chart";
      const before = net.held.filter(isChart);
      net.held = net.held.filter((answer) => !isChart(answer));
      before.forEach((answer) => answer());
      await settle();
      if (then.startsWith("cancel")) await press();
      else {
        // The refresh asks for its own charts, which another agent replaces before they answer.
        net.hold.delete("agents");
        net.held.splice(0).forEach((answer) => answer());
        await settle();
        expect(net.sent.chart.at(-1).round).toBe(net.round);
      }
      await pickAgent("beta");
      await release();
      await pickAgent("alpha");
      await checkNewest();
      expect(net.landed.chart.at(-1)).toMatchObject({ agent: "alpha", round: net.round });
    },
  );

  it("restores no chart of an agent that is picked again after a Cancel and refreshed before it loads", async () => {
    await pickHour(0);
    net.hold.add("strip").add("counts").add("agentUsage");
    await pickAgent("beta");
    await press();
    net.held = [];
    net.hold.clear();
    net.hold.add("agents");
    queryClient.removeQueries({ predicate: ({ queryKey }) => !queryKey.includes("panels") });
    await pickAgent("alpha");
    net.round++;
    (page.findComponent(LLMInsightsDashboard).vm as any).refresh();
    await settle();
    await release();
    await checkNewest();
    expect(net.landed.costTrend.at(-1)).toMatchObject({ agent: "alpha", round: net.round });
  });

  it("asks for the charts of another agent again after a refresh, as for its totals", async () => {
    await pickHour(0);
    await pickAgent("beta");
    await refresh();
    await pickAgent("alpha");
    await checkNewest();
    expect(net.landed.chart.at(-1)).toMatchObject({ agent: "alpha", round: net.round });
  });

  it("asks for a chart that is first seen after a refresh, instead of restoring its answer from before", async () => {
    await pickHour(0);
    await pickAgent("beta");
    const seen: (() => void)[] = [];
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      seen.push(() => callback([{ isIntersecting: true }]));
      this.observe = () => callback([{ isIntersecting: false }]);
      this.disconnect = vi.fn();
    }) as any;
    await pickAgent("alpha");
    await refresh();
    seen.forEach((show) => show());
    await settle();
    await checkNewest();
    expect(net.landed.chart.at(-1)).toMatchObject({ agent: "alpha", round: net.round });
  });

  it("asks a stopped chart again over the same hour, instead of its answer from before", async () => {
    await pickHour(0);
    net.hold.add("chart").add("strip");
    await refresh();
    await press();
    await release();
    expect(REGIONS.chart()).toBeUndefined();

    await refresh();
    expect(net.landed.chart.at(-1).round).toBe(net.round);
    await checkRegion("chart", net.landed.chart.at(-1));
  });

  it("asks every panel for the window of the cached totals that chose its SQL", async () => {
    const [first] = net.asked;
    await CHANGES["another agent"]();
    vi.setSystemTime(NOW + 25_000);
    page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      ...{ valueType: "relative", relativeTimePeriod: "1h", userChangedValue: false },
    });
    // The totals stay cached; the other panels ask again.
    [costAttributionCache, panelTableCache, topErrorsCache, queryClient].forEach((cache) =>
      cache.clear(),
    );
    const kinds = [...PANELS, ...CHARTS];
    kinds.forEach((kind) => (net.sent[kind] = []));
    const { length } = net.sent.strip;
    await pickAgent("alpha");
    expect(net.sent.strip).toHaveLength(length);
    for (const kind of kinds)
      expect([kind, net.sent[kind][0]?.start, net.sent[kind][0]?.end]).toEqual([
        ...[kind, first.start, first.end],
      ]);
    await checkPage(everyRegion(() => first));
    await checkHealth(first);
  });

  it("keeps the window of a cached answer for its drill", async () => {
    const [first] = net.asked;
    await CHANGES["another agent"]();
    vi.setSystemTime(NOW + 25_000);
    page.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
      ...{ valueType: "relative", relativeTimePeriod: "1h", userChangedValue: false },
    });
    await pickAgent("alpha");
    const { startTime } = page.findComponent(LLMInsightsDashboard).props();
    expect(startTime).toBeGreaterThan(first.start);
    await checkPage(everyRegion(() => first));
    await checkHealth(first);
  });
});
