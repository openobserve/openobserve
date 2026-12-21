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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { effectScope, watch, type EffectScope } from "vue";

/**
 * The two bugs covered here are both SELF-SEALING — the grid ends up in a state
 * it cannot leave on its own — which is exactly why neither showed up as a test
 * failure or a console error. They were found by reading the code and confirmed
 * against a running org.
 */

const HIST = [
  {
    name: "lat_seconds",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Histogram",
      metric_family_name: "lat_seconds",
      help: "",
      unit: "s",
    },
    stats: { doc_num: 0 },
  },
  {
    name: "lat_seconds_bucket",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Counter",
      metric_family_name: "lat_seconds_bucket",
      help: "",
      unit: "",
    },
    stats: { doc_num: 100 },
  },
  {
    name: "lat_seconds_count",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Counter",
      metric_family_name: "lat_seconds_count",
      help: "",
      unit: "",
    },
    stats: { doc_num: 100 },
  },
];

const STREAMS = [
  ...HIST,
  {
    // A declared unit the metric NAME cannot express. Name inference alone gives
    // "numbers"; only the declared `Cel` says Celsius.
    name: "cpu_temperature",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Gauge",
      metric_family_name: "cpu_temperature",
      help: "Core temperature.",
      unit: "Cel",
    },
    stats: { doc_num: 100 },
  },
  {
    name: "target_info",
    stream_type: "metrics",
    metrics_meta: { metric_type: "Info", metric_family_name: "target_info", help: "", unit: "" },
    stats: { doc_num: 100 },
  },
  {
    name: "http_requests_total",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Counter",
      metric_family_name: "http_requests_total",
      help: "",
      unit: "",
    },
    stats: { doc_num: 100 },
  },
  {
    name: "idle_metric_total",
    stream_type: "metrics",
    metrics_meta: {
      metric_type: "Counter",
      metric_family_name: "idle_metric_total",
      help: "",
      unit: "",
    },
    stats: { doc_num: 100 },
  },
];

/** Every in-flight streaming query, so a test can land or strand each one. */
const inFlight: Array<{
  query: string;
  start: number;
  end: number;
  step: string;
  queryType: string;
  complete: (result: any) => void;
  fail: (error: any) => void;
}> = [];

const storeState: any = {
  selectedOrganization: { identifier: "org1" },
  theme: "light",
  zoConfig: { max_dashboard_series: 100 },
  // The same field the panel substitution resolves `$__rate_interval` against.
  organizationData: { organizationSettings: { scrape_interval: 15 } },
};

vi.mock("vuex", () => ({
  useStore: () => ({ state: storeState }),
}));

// Hoisted so a test can hand it a different org (see the query-storm tests).
const { captureMetricVisitScope, recordMetricVisit } = vi.hoisted(() => ({
  captureMetricVisitScope: vi.fn(() => ({ key: "deployment/alice/org1", epoch: 1, org: "org1" })),
  recordMetricVisit: vi.fn(),
}));
vi.mock("@/components/commandPalette/useRecentlyViewed", () => ({
  captureRecentVisitScope: captureMetricVisitScope,
  recordLoadedStream: recordMetricVisit,
}));

const { getStreamsMock } = vi.hoisted(() => ({ getStreamsMock: vi.fn() }));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: getStreamsMock }),
}));

// Hoisted (unlike a fresh vi.fn() per `cacheFor(card)` call) so a test can both
// observe what a real query persisted AND inject it back as a stale read —
// the only way to get an exact `cacheIdentity` match without duplicating the
// composable's own step/query-string derivation.
const { getPanelCacheMock, savePanelCacheMock } = vi.hoisted(() => ({
  getPanelCacheMock: vi.fn().mockResolvedValue(null),
  savePanelCacheMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      inFlight.push({
        query: payload.queryReq.query,
        start: payload.queryReq.start_time,
        end: payload.queryReq.end_time,
        step: payload.queryReq.step,
        queryType: payload.queryReq.query_type,
        complete: (result: any) => {
          handlers.data({}, { type: "promql_response", content: { results: result } });
          handlers.complete();
        },
        fail: (error: any) => handlers.error({}, error),
      });
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

const { createPromQLChunkProcessor } = vi.hoisted(() => ({
  createPromQLChunkProcessor: vi.fn((_options: { maxSeries: number }) => ({
    processChunk: (_acc: any, chunk: any) => chunk,
  })),
}));
vi.mock("@/composables/dashboard/promqlChunkProcessor", () => ({ createPromQLChunkProcessor }));

// No IndexedDB in the test env; every card starts with nothing cached unless a
// test sets `getPanelCacheMock` itself.
vi.mock("@/composables/dashboard/usePanelCache", () => ({
  usePanelCache: () => ({
    getPanelCache: getPanelCacheMock,
    savePanelCache: savePanelCacheMock,
  }),
}));

// The factory is hoisted above STREAMS, so the resolved value is set per test.
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { nameList: vi.fn() } });
});
vi.mock("@/services/metrics", () => ({
  default: { labels: vi.fn(), labelValues: vi.fn(), metadata: vi.fn(), getOrgMetricUsage: vi.fn() },
}));

// Interval probes stay out of `inFlight` unless a test opts in, so query counts elsewhere hold.
const { intervalProbes } = vi.hoisted(() => ({
  intervalProbes: { measure: false, cache: null as any },
}));
vi.mock("./metricExportInterval", async (importOriginal) => {
  const actual = await importOriginal<any>();
  intervalProbes.cache = actual.createExportIntervalCache();
  return {
    ...actual,
    exportIntervalCache: {
      peek: (key: string) => intervalProbes.cache.peek(key),
      detect: (key: string, measure: () => Promise<number | null>) =>
        intervalProbes.measure ? intervalProbes.cache.detect(key, measure) : Promise.resolve(null),
      clear: () => intervalProbes.cache.clear(),
    },
  };
});

// Every queue the composable creates, so a test can spy on the grid's scheduler.
const { createdQueues } = vi.hoisted(() => ({ createdQueues: [] as any[] }));
vi.mock("./useMetricsPreviewQueue", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    createPreviewQueue: (...args: any[]) => {
      const queue = actual.createPreviewQueue(...args);
      createdQueues.push(queue);
      return queue;
    },
  };
});

vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  generateTraceContext: () => ({ traceId: "trace-1", traceparent: "" }),
}));

import useMetricsExplorerGrid, {
  INITIAL_PAGE_SIZE,
  PAGE_SIZE_INCREMENT,
  SHOW_MORE_MAX_BATCHES,
  SWEEP_DEBOUNCE_MS,
} from "./useMetricsExplorerGrid";
import StreamService from "@/services/stream";
import metricsService from "@/services/metrics";
import i18nInstance from "@/locales";
import { PRIORITY, isCancelled } from "./useMetricsPreviewQueue";
const t = (i18nInstance.global as any).t;

const SERIES = {
  resultType: "matrix",
  result: [{ metric: {}, values: [[1, "1"]] }],
};
const NO_SERIES = { resultType: "matrix", result: [] };

const flush = () => new Promise((r) => setTimeout(r, 0));

/**
 * Lands every query ONE preview fires — not just the round in flight when it is
 * first awaited.
 *
 * A rate-based card asks a second question before it will call itself empty: its
 * first result coming back with no samples does not prove the metric is empty,
 * because `rate()` yields nothing when fewer than two samples fall inside its
 * window. So it follows up with a presence probe (`buildPresenceQuery`) — and a
 * test that answers only the first round leaves the preview awaiting a probe
 * nobody ever replies to.
 *
 * Every round gets the same `result`, so answering with `NO_SERIES` still means
 * "this metric is genuinely empty" — the probe comes back empty too.
 */
const landPreview = async (preview: Promise<any>, result: any) => {
  for (let round = 0; round < 5; round++) {
    await flush();
    if (!inFlight.length) break;
    inFlight.splice(0, inFlight.length).forEach((q) => q.complete(result));
  }
  await preview;
};

const HOUR_US = 3_600_000_000;
const NOW_US = 1_700_000_000_000_000;

// Every grid created via `createGrid` runs inside its own scope, stopped in
// `afterEach` — otherwise its debounced sweep (`SWEEP_DEBOUNCE_MS`) outlives
// the test that scheduled it and can fire during a LATER test, pushing
// surprise entries into the shared `inFlight` array. Vue's own `onScopeDispose`
// cleanup already clears that timer; it just needs a scope to run inside, since
// these composables are otherwise called bare, outside any component.
let activeScopes: EffectScope[] = [];
const createGrid = (translate: typeof t) => {
  const scope = effectScope(true);
  activeScopes.push(scope);
  return scope.run(() => useMetricsExplorerGrid(translate))!;
};

describe("useMetricsExplorerGrid", () => {
  beforeEach(() => {
    inFlight.length = 0;
    intervalProbes.measure = false;
    intervalProbes.cache.clear();
    localStorage.clear();
    // The deferred `fetchSchema=true` load, which the label filters trigger.
    (StreamService.nameList as any).mockResolvedValue({ data: { list: STREAMS } });
    getStreamsMock.mockResolvedValue({ list: STREAMS });
    getPanelCacheMock.mockReset().mockResolvedValue(null);
    savePanelCacheMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    activeScopes.splice(0).forEach((scope) => scope.stop());
  });

  const setup = async () => {
    const grid = createGrid(t);
    grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
    await grid.loadStreams();
    return grid;
  };

  const cardNamed = (grid: any, name: string) =>
    grid.cards.value.find((c: any) => c.name === name)!;

  describe("a failed metric stream list", () => {
    const failWith = (status: number, message: string) =>
      getStreamsMock.mockRejectedValue(
        Object.assign(new Error(message), { response: { status, data: { message } } }),
      );

    it("marks a refusal as denied and shows no server text as the load error", async () => {
      failWith(403, "Unauthorized Access");
      const grid = createGrid(t);
      await grid.loadStreams();

      expect(grid.loadDenied.value).toBe(true);
      expect(grid.loadError.value).toBe("");
      expect(grid.cards.value).toEqual([]);
    });

    it("keeps the server message as the load error for any other failure", async () => {
      failWith(500, "disk on fire");
      const grid = createGrid(t);
      await grid.loadStreams();

      expect(grid.loadDenied.value).toBe(false);
      expect(grid.loadError.value).toBe("disk on fire");
    });

    it("clears the refusal once a later load succeeds", async () => {
      failWith(403, "Unauthorized Access");
      const grid = createGrid(t);
      await grid.loadStreams();
      getStreamsMock.mockResolvedValue({ list: STREAMS });
      await grid.loadStreams(true);

      expect(grid.loadDenied.value).toBe(false);
    });
  });

  describe("the Scratchpad (favorites) narrows the grid when showFavoritesOnly is on", () => {
    it("narrows sortedCards to the pinned scratchpad set (Workspace tab)", async () => {
      const grid = await setup();
      const names = grid.cards.value.map((c: any) => c.name);
      expect(names.length).toBeGreaterThan(1);

      grid.showFavoritesOnly.value = true;
      grid.favorites.value = [names[0]]; // scratchpad pins the first
      expect(grid.sortedCards.value.map((c: any) => c.name)).toEqual([names[0]]);

      // Pinning another metric adds it to the scratchpad view.
      grid.favorites.value = [names[0], names[1]];
      expect(grid.sortedCards.value.map((c: any) => c.name).sort()).toEqual(
        [names[0], names[1]].sort(),
      );
    });

    it("ignores prefix/suffix/type facets in Workspace — its panel is hidden there", async () => {
      // The facet panel is Explore-only. A selection left in the URL from an
      // Explore session used to keep filtering the pinned set with no visible
      // control to clear it — emptying Favorites for no discernible reason.
      const grid = await setup();
      const pinned = grid.cards.value[0].name;

      // A facet selection that matches NOTHING — in Explore it empties the grid.
      grid.selectedPrefixes.value = new Set(["__no_such_prefix__"]);
      grid.showFavoritesOnly.value = false;
      expect(grid.sortedCards.value).toHaveLength(0);

      // Workspace: the pinned metric survives the (hidden) facet selection.
      grid.showFavoritesOnly.value = true;
      grid.favorites.value = [pinned];
      expect(grid.sortedCards.value.map((c: any) => c.name)).toEqual([pinned]);

      // Type and suffix selections are ignored the same way.
      grid.selectedTypes.value = new Set(["__no_such_type__"]);
      grid.selectedSuffixes.value = new Set(["__no_such_suffix__"]);
      expect(grid.sortedCards.value.map((c: any) => c.name)).toEqual([pinned]);
    });

    it("still applies prefix/suffix/type in Explore mode", async () => {
      // The fix must not leak into Explore: a facet that matches nothing there
      // still empties the grid.
      const grid = await setup();
      grid.showFavoritesOnly.value = false;
      grid.selectedTypes.value = new Set(["__no_such_type__"]);
      expect(grid.sortedCards.value).toHaveLength(0);
    });
  });

  describe("a metric hidden as no-data must not stay hidden across a range change", () => {
    it("forgets what was empty when the window changes", async () => {
      // The set is self-sealing: a card in it is filtered OUT of the grid, so it
      // never renders, never re-queries, and can never clear itself. Carried
      // across a range change, a metric with nothing in the last 15 minutes
      // stayed hidden after the user widened to 30 days — which is the entire
      // reason anyone widens a window.
      const grid = await setup();

      await landPreview(grid.requestPreview(cardNamed(grid, "idle_metric_total")), NO_SERIES);

      expect(grid.emptyHiddenCount.value).toBe(1);
      expect(grid.sortedCards.value.map((c: any) => c.name)).not.toContain("idle_metric_total");

      grid.setTimeRange({
        start_time: NOW_US - 720 * HOUR_US, // 30 days
        end_time: NOW_US,
      });

      expect(grid.emptyHiddenCount.value).toBe(0);
      expect(grid.sortedCards.value.map((c: any) => c.name)).toContain("idle_metric_total");
    });

    it("keeps them hidden across a refresh, which re-runs the SAME window", async () => {
      // Otherwise every auto-refresh tick would un-hide every no-data card just
      // to re-hide it a moment later, and the grid would reshuffle under the
      // user's cursor once a minute.
      const grid = await setup();

      await landPreview(grid.requestPreview(cardNamed(grid, "idle_metric_total")), NO_SERIES);

      grid.setTimeRange(
        { start_time: NOW_US - HOUR_US + 5_000_000, end_time: NOW_US + 5_000_000 },
        { keepPreviews: true },
      );

      expect(grid.emptyHiddenCount.value).toBe(1);
    });
  });

  describe("changing the function must not let the previous one's result land", () => {
    it("cancels the query the override supersedes", async () => {
      // `previewKeysOf` reads `overrides.value`, so asking it for the keys to
      // cancel AFTER the override is written returns the keys of the NEW query —
      // which nothing is running yet. The superseded request would keep its slot
      // and still resolve: `requestPreview` is sitting in `await runQueries(...)`
      // on it and writes the OLD variant's results and footer label into the card.
      // It usually resolves last, too, because the new query is a cache hit (the
      // ⚙ dialog's own tile just ran it) — so the card flashed the new function
      // and then reverted to the old one.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      const first = grid.requestPreview(card);
      await flush();
      expect(inFlight).toHaveLength(1);
      const superseded = inFlight[0];
      expect(superseded.query).toContain("sum(rate("); // the default variant

      grid.setOverride("http_requests_total", { variantId: "increase" });
      await first; // resolves as cancelled — the card is not left on its skeleton

      const second = grid.requestPreview(card);
      await flush();
      const fresh = inFlight[inFlight.length - 1];
      expect(fresh.query).toContain("increase(");
      fresh.complete(SERIES);
      await second;

      expect(grid.previews.value["http_requests_total"].footerLabel).toContain("increase");

      // The superseded request lands LATE. It must be inert.
      superseded.complete(SERIES);
      await flush();

      // Still the function the user chose — not the one they replaced.
      expect(grid.previews.value["http_requests_total"].footerLabel).toContain("increase");
      expect(grid.previews.value["http_requests_total"].footerLabel).not.toContain("rate");
      expect(grid.previews.value["http_requests_total"].status).toBe("done");
    });
  });
  describe("a settled card is reused on re-request, not re-queried", () => {
    it("fires no new query when a done card is re-requested (scroll-back / mode toggle)", async () => {
      // The card unmounts and remounts when the Explore body is v-if'd out (e.g.
      // flipping Explore↔Visualize) or scrolled out and back. The remount
      // re-triggers requestPreview — but a card that already has a result must
      // reuse it and hit NO backend, the way a dashboard panel does on revisit.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      const first = grid.requestPreview(card);
      await flush();
      expect(inFlight).toHaveLength(1);
      inFlight[0].complete(SERIES);
      await first;
      expect(grid.previews.value["http_requests_total"].status).toBe("done");

      const before = inFlight.length;
      // Re-request (as a remount / scroll-back would) — no skipCache.
      await grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBe(before); // no new query fired

      // But a refresh (skipCache) still forces a real re-query.
      grid.requestPreview(card, { skipCache: true });
      await flush();
      expect(inFlight.length).toBe(before + 1);
    });
  });

  describe("a label can carry more than one matcher", () => {
    it("keeps both, and both reach the query", async () => {
      // `status=~"5.."` AND `status!="503"` is how you say the useful thing, and
      // PromQL accepts it. Replacing on label meant the second chip silently
      // swallowed the first and the grid filtered on something narrower than
      // what was on screen.
      const grid = await setup();

      await grid.addLabelFilter({ label: "code", value: "5..", operator: "=~" });
      await grid.addLabelFilter({ label: "code", value: "503", operator: "!=" });

      expect(grid.labelFilters.value).toHaveLength(2);

      const preview = grid.requestPreview(cardNamed(grid, "http_requests_total"));
      await flush();
      expect(inFlight[0].query).toContain('code=~"5.."');
      expect(inFlight[0].query).toContain('code!="503"');
      inFlight[0].complete(SERIES);
      await preview;
    });

    it("drops only an exact repeat of a matcher already applied", async () => {
      const grid = await setup();
      await grid.addLabelFilter({ label: "code", value: "500", operator: "=" });
      await grid.addLabelFilter({ label: "code", value: "500", operator: "=" });
      expect(grid.labelFilters.value).toHaveLength(1);
    });

    it("removes the matcher named, not every matcher on its label", async () => {
      const grid = await setup();
      const keep = { label: "code", value: "5..", operator: "=~" };
      const drop = { label: "code", value: "503", operator: "!=" };
      await grid.addLabelFilter(keep);
      await grid.addLabelFilter(drop);

      grid.removeLabelFilter(drop);

      expect(grid.labelFilters.value).toEqual([keep]);
    });

    it("replaces a matcher in place, dropping a duplicate of the new one", async () => {
      const grid = await setup();
      const job = { label: "job", value: "web", operator: "=" };
      const code = { label: "code", value: "500", operator: "!=" };
      const api = { label: "job", value: "api", operator: "=" };
      await grid.addLabelFilter(job);
      await grid.addLabelFilter(code);
      await grid.addLabelFilter(api);

      await grid.replaceLabelFilter(job, api);

      expect(grid.labelFilters.value).toEqual([api, code]);
    });
  });
  it("does not blank the grid when the schema load comes back empty", async () => {
    // An empty list is a failure that did not throw, so the catch cannot help:
    // rebuilding the cards from it replaced a working grid with nothing, on a
    // path the user only reached by touching a filter.
    const grid = await setup();
    const before = grid.cards.value.length;

    (StreamService.nameList as any).mockResolvedValueOnce({ data: { list: [] } });
    await grid.ensureSchemas();

    expect(grid.cards.value).toHaveLength(before);
  });
  describe("when the schema load gives us no membership data", () => {
    it("fails OPEN — a label filter must not blank the whole grid", async () => {
      // `schemaLoaded` is set even on failure (so it does not retry on every
      // keystroke), and the eligibility check gated on it — with an EMPTY
      // membership map behind it. Every card then failed the `labels.includes`
      // test and adding a single chip emptied the grid: no error, no
      // explanation, and the opposite of the fail-open it documents.
      const grid = await setup();
      (StreamService.nameList as any).mockRejectedValueOnce(new Error("500"));

      await grid.addLabelFilter({ label: "code", value: "500", operator: "=" });

      expect(grid.schemaLoaded.value).toBe(false); // a failure is not a load: the next call retries...
      // ...but we do not claim a card is ineligible when we cannot know.
      // (Against the CARD count, not the stream count: the histogram base is a
      // metadata-only phantom and is suppressed, so it never becomes a card.)
      expect(grid.sortedCards.value).toHaveLength(grid.cards.value.length);
    });

    it("reports a failed load, and fetches again on the next call", async () => {
      const grid = await setup();
      const calls = (StreamService.nameList as any).mock.calls.length;
      (StreamService.nameList as any).mockRejectedValueOnce(new Error("500"));
      expect(await grid.ensureSchemas()).toBe(false);

      (StreamService.nameList as any).mockResolvedValueOnce({
        data: { list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })) },
      });
      expect(await grid.ensureSchemas()).toBe(true);
      expect((StreamService.nameList as any).mock.calls.length).toBe(calls + 2);
      expect(grid.schemaLoaded.value).toBe(true);
    });

    it("treats an empty stream list as a failed load too", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({ data: { list: [] } });
      expect(await grid.ensureSchemas()).toBe(false);
      expect(grid.schemaLoaded.value).toBe(false);
    });

    it("narrows the grid once membership IS known", async () => {
      // The safety property this exists for: the PromQL engine silently ignores
      // a matcher on a stream that lacks the label, so a card that cannot carry
      // the filter would chart unfiltered data. With real membership data, it is
      // withheld rather than charting a lie.
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            // Only this one is known to carry `code`; membership cannot be
            // proven for the others, so they are withheld.
            stream.name === "http_requests_total"
              ? { ...stream, schema: [{ name: "code", type: "Utf8" }] }
              : stream,
          ),
        },
      });

      await grid.addLabelFilter({ label: "code", value: "500", operator: "=" });

      expect(grid.sortedCards.value.map((c: any) => c.name)).toEqual(["http_requests_total"]);
    });
  });

  describe("the point count a card is charted with is the one it hands off", () => {
    it("uses the card's own points by default, not the line-chart default", async () => {
      // The rate window derives from the point count, and a heatmap asks for
      // fewer points than a line. Past ~2h of range the two produce genuinely
      // different queries — so a histogram card CHARTED `[10m]` while clicking
      // through to the editor opened `[8m12s]`, and the dialog's tile could not
      // hit the cache entry the card had just filled.
      const grid = await setup();
      // 6h: long enough that the 4x-scrape floor no longer dominates.
      grid.setTimeRange({ start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US });

      const histogram = { ...cardNamed(grid, "http_requests_total"), chartType: "heatmap" };

      // What the default resolves to must equal what the preview path uses.
      const byDefault = grid.effectiveVariant(histogram).resolved.queries[0].expr;
      const asCharted = grid.effectiveVariant(histogram, 40).resolved.queries[0].expr;
      const asLine = grid.effectiveVariant(histogram, 50).resolved.queries[0].expr;

      expect(byDefault).toBe(asCharted);
      expect(asCharted).not.toBe(asLine); // the two really do differ at 6h
    });
  });

  describe("housekeeping", () => {
    it("re-adding an applied filter changes nothing, including the order", async () => {
      const grid = await setup();
      const first = { label: "code", value: "500", operator: "=" };
      const second = { label: "job", value: "api", operator: "=" };
      await grid.addLabelFilter(first);
      await grid.addLabelFilter(second);

      await grid.addLabelFilter({ ...first }); // an exact repeat

      // Not [second, first] — the chip must not shuffle to the end.
      expect(grid.labelFilters.value).toEqual([first, second]);
    });
  });
  describe("export-interval alignment", () => {
    const COUNTER = "http_requests_total";
    const probes = () => inFlight.filter((q) => q.queryType === "instant");
    const ranges = () => inFlight.filter((q) => q.queryType !== "instant");
    const counted = (n: number) => ({
      resultType: "vector",
      result: [{ metric: {}, value: [NOW_US / 1e6, String(n)] }],
    });
    const land = (q: (typeof inFlight)[number], result: any) => {
      inFlight.splice(inFlight.indexOf(q), 1);
      q.complete(result);
    };

    beforeEach(() => {
      intervalProbes.measure = true;
    });

    /** Requests the card's preview and lands it, leaving the probe that follows in flight. */
    const charted = async (grid: any, card: any, opts?: any) => {
      const preview = grid.requestPreview(card, opts);
      await flush();
      land(ranges()[0], SERIES);
      await preview;
      await flush();
    };

    it("charts at the range step first, probing only once that chart has landed", async () => {
      const grid = await setup();
      const card = cardNamed(grid, COUNTER);
      const preview = grid.requestPreview(card);
      await flush();

      // Nothing measures while the first chart is still loading.
      expect(probes()).toEqual([]);
      // 1h over 50 points is 72s, aligned to the org's 15s scrape: 75s, and a [1m30s] window.
      expect(ranges().map((q) => [q.query, q.step])).toEqual([
        [`sum(rate({__name__="${COUNTER}"}[1m30s]))`, "75s"],
      ]);
      land(ranges()[0], SERIES);
      await preview;
      expect(grid.previews.value[COUNTER].status).toBe("done");
      await flush();

      expect(probes().map((q) => q.query)).toEqual([
        `max(count_over_time({__name__="${COUNTER}"}[10m]))`,
      ]);
      expect(probes()[0].start).toBe(NOW_US);
      expect(probes()[0].end).toBe(NOW_US);

      // 10 samples in 10m: a 60s exporter does not divide 75s, so a 120s step and a [4m] window.
      land(probes()[0], counted(10));
      await flush();
      expect(ranges().map((q) => [q.query, q.step])).toEqual([
        [`sum(rate({__name__="${COUNTER}"}[4m]))`, "120s"],
      ]);
      // The previous chart stays up while the aligned one loads.
      expect(grid.previews.value[COUNTER].results).toEqual([SERIES]);
      land(ranges()[0], SERIES);
      await flush();
      await flush();
      expect(grid.previews.value[COUNTER].status).toBe("done");
      expect(inFlight).toEqual([]);

      // The detail view and Breakdown derive from the same aligned step and window.
      expect(grid.detailStepFor(card)).toBe(120);
      expect(grid.rateWindowFor(card)).toBe("4m");
    });

    it("never runs a probe ahead of a preview: it queues below every preview priority", async () => {
      const grid = await setup();
      const run = vi.spyOn(createdQueues.at(-1), "run");
      await charted(grid, cardNamed(grid, COUNTER));

      const calls = run.mock.calls.map(([key, priority]) => ({ key: String(key), priority }));
      const probe = calls.findIndex((c) => c.key.includes("count_over_time"));
      const chart = calls.findIndex((c) => c.key.includes("sum(rate("));
      expect(chart).toBeGreaterThanOrEqual(0);
      expect(probe).toBeGreaterThan(chart);
      expect(calls[probe].priority).toBe(PRIORITY.BACKGROUND);
      expect(PRIORITY.BACKGROUND).toBeGreaterThan(
        Math.max(PRIORITY.DIALOG, PRIORITY.VISIBLE, PRIORITY.PREFETCH),
      );
    });

    it("does not probe for a prefetched card", async () => {
      const grid = await setup();
      await charted(grid, cardNamed(grid, COUNTER), { priority: PRIORITY.PREFETCH });
      expect(probes()).toEqual([]);
    });

    it("probes a prefetched card once it comes on screen", async () => {
      const grid = await setup();
      const card = cardNamed(grid, COUNTER);
      await charted(grid, card, { priority: PRIORITY.PREFETCH });
      await grid.requestPreview(card);
      await flush();
      expect(probes()).toHaveLength(1);
    });

    it("drops a hidden card's probe, and measures again when it is next seen", async () => {
      const grid = await setup();
      const card = cardNamed(grid, COUNTER);
      await charted(grid, card);
      const stranded = probes()[0];
      grid.cancelPreview(card);
      await flush();
      land(stranded, counted(10));
      await flush();
      expect(ranges()).toEqual([]);
      expect(grid.detailStepFor(card)).toBe(75);

      await grid.requestPreview(card);
      await flush();
      expect(probes()).toHaveLength(1);
    });

    it("re-queries nothing when the scrape-aligned step already fits the measured interval", async () => {
      const grid = await setup();
      await charted(grid, cardNamed(grid, COUNTER));

      // 40 samples in 10m: a 15s exporter, which divides the 75s step already charted.
      land(probes()[0], counted(40));
      await flush();
      await flush();
      expect(inFlight).toEqual([]);
    });

    it("re-counts over an hour for a sparse metric, and does not align when it still cannot tell", async () => {
      const grid = await setup();
      await charted(grid, cardNamed(grid, COUNTER));

      land(probes()[0], counted(1));
      await flush();
      expect(probes().map((q) => q.query)).toEqual([
        `max(count_over_time({__name__="${COUNTER}"}[1h]))`,
      ]);
      land(probes()[0], counted(1));
      await flush();
      await flush();
      expect(inFlight).toEqual([]);
      expect(grid.detailStepFor(cardNamed(grid, COUNTER))).toBe(75);
    });

    it("aligns from the first query once the interval is cached", async () => {
      const grid = await setup();
      await charted(grid, cardNamed(grid, COUNTER));
      land(probes()[0], counted(10));
      await flush();
      inFlight.splice(0).forEach((q) => q.complete(SERIES));
      await flush();
      await flush();

      // A new window clears every preview; the cached interval aligns the very next query.
      grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US });
      inFlight.length = 0;
      const again = grid.requestPreview(cardNamed(grid, COUNTER));
      await flush();
      // 2h over 50 points is 144s, aligned to 180s.
      expect(ranges().map((q) => q.step)).toEqual(["180s"]);
      land(ranges()[0], SERIES);
      await again;
      await flush();
      expect(probes()).toEqual([]);
    });

    it("does not re-query when the measured interval is wider than the range", async () => {
      const grid = await setup();
      grid.setTimeRange({ start_time: NOW_US - 5 * 60 * 1e6, end_time: NOW_US });
      inFlight.length = 0;
      const card = cardNamed(grid, COUNTER);
      await charted(grid, card);
      const step = grid.detailStepFor(card);

      // One sample in 10m, then 6 in an hour: a 600s exporter, which cannot align a 5m range.
      land(probes()[0], counted(1));
      await flush();
      land(probes()[0], counted(6));
      for (let i = 0; i < 5; i++) await flush();

      expect(ranges()).toEqual([]);
      expect(grid.detailStepFor(card)).toBe(step);
    });

    it("queues a refresh's chart query before the probe of an expired interval", async () => {
      const grid = await setup();
      const card = cardNamed(grid, COUNTER);
      await charted(grid, card);
      land(probes()[0], counted(40));
      await flush();
      await flush();
      // The interval's TTL ran out.
      intervalProbes.cache.clear();
      const run = vi.spyOn(createdQueues.at(-1), "run");

      const refresh = grid.requestPreview(card, { skipCache: true });
      await flush();
      expect(probes()).toEqual([]);
      expect(ranges()).toHaveLength(1);
      const keys = run.mock.calls.map(([key]) => String(key));
      expect(keys.findIndex((k) => k.includes("count_over_time"))).toBe(-1);

      land(ranges()[0], SERIES);
      await refresh;
      await flush();
      expect(probes()).toHaveLength(1);
    });

    it("measures a stream once however often its card asks", async () => {
      const grid = await setup();
      const card = cardNamed(grid, COUNTER);
      await charted(grid, card);
      await grid.requestPreview(card);
      await flush();
      expect(probes()).toHaveLength(1);
    });
  });

  describe("an info metric", () => {
    it("previews as a COUNT of its series, not as nothing at all", async () => {
      // Its payload is its labels and its value is always 1, so the chart worth
      // drawing is how many of them there are. This card used to request no
      // preview at all and sat on a loading skeleton forever — a grey box for
      // every `*_info` metric in the org.
      const grid = await setup();

      const preview = grid.requestPreview(cardNamed(grid, "target_info"));
      await flush();
      expect(inFlight[0].query).toBe('count({__name__="target_info"})');
      inFlight[0].complete(SERIES);
      await preview;

      expect(grid.previews.value["target_info"].status).toBe("done");
      expect(grid.previews.value["target_info"].chartType).toBe("line");
    });

    it("says so when the effective variant is one a card cannot draw", async () => {
      // The label table, chosen from the ⚙ dialog. A card renders through
      // ECharts, which does not draw a table — so rather than silently skipping
      // the preview (which left the card on its skeleton), it reports the state
      // and the card tells the user to open it in the editor.
      const grid = await setup();
      grid.setOverride("target_info", { variantId: "series" });

      await grid.requestPreview(cardNamed(grid, "target_info"));

      expect(grid.previews.value["target_info"].status).toBe("unavailable");
      expect(inFlight).toHaveLength(0); // and it costs no query
    });
  });
  describe("the rate window: concrete for a card, a variable for a panel", () => {
    it("executes previews with a resolved window", async () => {
      // The explorer calls the search API directly; nothing substitutes
      // variables for it, so a `$__rate_interval` in a preview query would reach
      // the backend verbatim and fail to parse.
      const grid = await setup();

      const preview = grid.requestPreview(cardNamed(grid, "http_requests_total"));
      await flush();

      // A concrete PromQL duration (`1m27s`, `4m`, …) — never a template token.
      expect(inFlight[0].query).toMatch(/\[(\d+[hms])+\]/);
      expect(inFlight[0].query).not.toContain("$__rate_interval");
      inFlight[0].complete(SERIES);
      await preview;
    });

    it("hands the PANEL the variable instead", async () => {
      // A panel resolves `$__rate_interval` against its own range and pixel
      // width (usePanelVariableSubstitution), every PromQL query goes through
      // that substitution, and the builder's own rate() defaults to the same
      // token. Baking the card's window into the panel froze it at whatever the
      // range was at the moment of the click.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      const forPanel = grid.effectiveVariant(card, undefined, {
        rateWindow: "$__rate_interval",
      });

      expect(forPanel.resolved.queries[0].expr).toContain("[$__rate_interval]");
      expect(forPanel.resolved.queries[0].builder.operations[0]).toEqual({
        id: "rate",
        params: ["$__rate_interval"],
      });
    });
  });
  describe("the rate window comes from the ORG's scrape interval", () => {
    /** What usePanelVariableSubstitution computes for a panel. */
    const panelRateInterval = (rangeSeconds: number, scrape: number, widthPx = 1000) =>
      Math.max(Math.round(rangeSeconds / widthPx) + scrape, 4 * scrape);

    it("resolves the same window the panel would, at the same scrape interval", async () => {
      // The card charted `[4m]` while the editor it drilled into charted `[1m]`,
      // because the card assumed a 60s scrape while the panel used the org's 15s.
      // Same metric, same range, different smoothing — and the drill-in is
      // supposed to be what you clicked.
      storeState.organizationData.organizationSettings.scrape_interval = 15;
      const grid = await setup();
      grid.setTimeRange({ start_time: NOW_US - HOUR_US / 4, end_time: NOW_US }); // 15m

      const preview = grid.requestPreview(cardNamed(grid, "http_requests_total"));
      await flush();

      // 15 minutes, scrape 15s => max(step + 15, 60) => 60s.
      expect(panelRateInterval(900, 15)).toBe(60);
      expect(inFlight[0].query).toContain("[1m]");
      inFlight[0].complete(SERIES);
      await preview;
    });

    it("follows the org when it declares a slower scrape", async () => {
      storeState.organizationData.organizationSettings.scrape_interval = 60;
      const grid = await setup();
      grid.setTimeRange({ start_time: NOW_US - HOUR_US / 4, end_time: NOW_US });

      const preview = grid.requestPreview(cardNamed(grid, "http_requests_total"));
      await flush();

      expect(panelRateInterval(900, 60)).toBe(240);
      expect(inFlight[0].query).toContain("[4m]");
      inFlight[0].complete(SERIES);
      await preview;

      storeState.organizationData.organizationSettings.scrape_interval = 15;
    });
  });
  describe("the no-data filter must not cause a query storm", () => {
    /**
     * Hiding empty cards is a POST-query filter — a card must be queried before we
     * know it is empty. If the page slice is taken from the already-hidden list,
     * every card removed as empty pulls a fresh one into the window, which queries,
     * which may also be empty... On a sparse org that cascade walks the whole metric
     * list: a "30 card" page quietly firing hundreds of queries, which is exactly
     * the cost the page size exists to bound.
     */
    const sparseOrg = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        name: `metric_${String(i).padStart(4, "0")}_total`,
        stream_type: "metrics",
        metrics_meta: {
          metric_type: "Counter",
          metric_family_name: `metric_${String(i).padStart(4, "0")}_total`,
          help: "",
          unit: "",
        },
        stats: { doc_num: 100 },
      }));

    const answerAll = (answer: (query: string) => any, asked: number[]) => {
      for (const q of inFlight.splice(0, inFlight.length)) {
        const m = q.query.match(/metric_(\d+)_total/);
        if (m) asked.push(Number(m[1]));
        q.complete(answer(q.query));
      }
    };

    /** Answers every query, including showMore's batches, until nothing is in flight and no walk is running. */
    const drainWalk = async (grid: any, answer: (query: string) => any, asked: number[]) => {
      let quiet = 0;
      for (let round = 0; round < 500 && quiet < 5; round++) {
        await flush();
        if (!inFlight.length) {
          quiet = grid.showingMore.value ? 0 : quiet + 1;
          continue;
        }
        quiet = 0;
        answerAll(answer, asked);
      }
      expect(inFlight).toHaveLength(0);
      expect(grid.showingMore.value).toBe(false);
    };

    it("an all-empty page looks ahead once, within the Show more guard, never further", async () => {
      getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });

      const grid = createGrid(t);
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();

      expect(grid.pagedCards.value).toHaveLength(INITIAL_PAGE_SIZE);

      /**
       * Answer every query the grid fires for this preview, until it goes quiet.
       *
       * The shared `landPreview` caps itself at 5 rounds, which is not enough
       * here: partway through the loop below the grid's own debounced sweep
       * (SWEEP_DEBOUNCE_MS) fires and resolves the REST of the slice, six
       * queries at a time. Those batches arrive on later rounds, so a 5-round
       * cap stops answering and strands them, and the awaited preview never
       * settles — the test times out rather than failing an assertion. Draining
       * to quiescence is timing-independent; the round cap only exists so a
       * genuine storm terminates the test instead of hanging it.
       */
      /**
       * Count only the queries THIS org fires. Earlier tests in this file leave
       * their own grids' debounced sweeps running, and those land in the shared
       * `inFlight` array during the rounds below — they are this file's own
       * cross-talk (they name `cpu_temperature`, `lat_seconds_*`, `code="500"`
       * …, none of which exist in `sparseOrg`), not a storm from this grid.
       */
      const asked: number[] = [];
      const drain = async (preview: Promise<any>) => {
        for (let round = 0; round < 100; round++) {
          await flush();
          if (!inFlight.length) break;
          for (const q of inFlight) {
            const m = q.query.match(/metric_(\d+)_total/);
            if (m) asked.push(Number(m[1]));
          }
          inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES));
        }
        await preview;
      };

      // Every card on the page comes back empty — the worst case.
      const page = [...grid.pagedCards.value];
      for (const card of page) {
        await drain(grid.requestPreview(card));
        inFlight.length = 0;
      }

      // The emptied page auto-advances through showMore's look-ahead; drain it to quiescence.
      await drainWalk(grid, () => NO_SERIES, asked);

      // Exactly one guarded walk: page one plus SHOW_MORE_MAX_BATCHES increments, not the other ~440.
      const walked = INITIAL_PAGE_SIZE + SHOW_MORE_MAX_BATCHES * PAGE_SIZE_INCREMENT;
      expect(Math.max(...asked)).toBe(walked - 1);
      expect(new Set(asked).size).toBe(walked);
      // And each card is asked at most twice — the rate query, plus the presence
      // probe that confirms an empty rate() result is real.
      const perMetric = [...new Set(asked)].map((i) => asked.filter((a) => a === i).length);
      expect(Math.max(...perMetric)).toBeLessThanOrEqual(2);
      expect(asked).toHaveLength(2 * walked);

      // Still empty after the guard: the budget stops at the walk and Show more stays on offer.
      expect(grid.pagedCards.value).toHaveLength(0);
      expect(grid.pageSlice.value).toHaveLength(walked);
      expect(grid.hasMore.value).toBe(true);

      // No chained second walk, not even once the debounced sweep has run.
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 50));
      await flush();
      expect(inFlight).toHaveLength(0);
      expect(grid.pageSlice.value).toHaveLength(walked);
    });

    it("an all-empty first page reveals the matching metrics with data behind it", async () => {
      getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
      const grid = createGrid(t);
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();

      const firstWithData = 20;
      const answer = (query: string) => {
        const m = query.match(/metric_(\d+)_total/);
        return m && Number(m[1]) >= firstWithData ? SERIES : NO_SERIES;
      };

      // Resolve page one (all empty) the way the visible cards would; no showMore call from the test.
      const page = [...grid.pagedCards.value];
      expect(page).toHaveLength(INITIAL_PAGE_SIZE);
      for (const card of page) {
        let settled = false;
        const preview = grid.requestPreview(card).finally(() => (settled = true));
        for (let round = 0; round < 100 && !settled; round++) {
          await flush();
          answerAll(answer, []);
        }
        await preview;
      }
      await drainWalk(grid, answer, []);

      const shown = grid.pagedCards.value.map((c: any) => c.name);
      expect(shown).toHaveLength(PAGE_SIZE_INCREMENT);
      expect(shown[0]).toBe(`metric_${String(firstWithData).padStart(4, "0")}_total`);
      expect(grid.emptyHiddenCount.value).toBe(firstWithData);
      expect(grid.showingMore.value).toBe(false);
    });

    it("showMore is how the user asks to spend more budget", async () => {
      getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
      const grid = createGrid(t);
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();

      // With empties shown there is nothing to look ahead for: the bump is
      // immediate and exact.
      grid.hideEmptyPanels.value = false;
      expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
      grid.showMore();
      expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT);
    });

    // A budget bump of PAGE_SIZE_INCREMENT can land entirely on cards that turn
    // out empty and get hidden — the grid does not grow and the click looks
    // dead. So with the filter on, showMore keeps spending until the visible
    // grid has grown by a full increment, stepping over the no-data run.
    it("Show more steps over no-data cards so a click reveals a full page", async () => {
      getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
      const grid = createGrid(t);
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();

      // Everything past the first page is empty until index 54 — two full
      // increments' worth — then data resumes.
      const emptyIndex = (name: string) => {
        const i = Number(name.match(/metric_(\d+)_total/)![1]);
        return i >= INITIAL_PAGE_SIZE && i < INITIAL_PAGE_SIZE + 24;
      };

      // The first page renders unqueried, so a click asks for PAGE_SIZE_INCREMENT
      // more on top.
      expect(grid.pagedCards.value).toHaveLength(INITIAL_PAGE_SIZE);
      const target = INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT;

      const done = grid.showMore();
      // Drive each look-ahead batch's queries as showMore pulls them. A generous
      // fixed number of flushes — this is the harness draining batches, not the
      // increment, so it must not be tied to PAGE_SIZE_INCREMENT.
      for (let i = 0; i < 24; i++) {
        await flush();
        // Mid-flight the budget is untouched: the look-ahead resolves BEFORE
        // the commit, so the grid grows once — not batch by batch — and the
        // count never ticks back down as empties resolve.
        if (grid.showingMore.value) expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
        if (!inFlight.length) continue;
        inFlight.forEach((q) => {
          const m = q.query.match(/metric_(\d+)_total/);
          q.complete(m && emptyIndex(m[0]) ? NO_SERIES : SERIES);
        });
        inFlight.length = 0;
      }
      await done;

      // The grid grew by a full increment...
      expect(grid.pagedCards.value).toHaveLength(target);
      // ...and it had to spend past the two empty batches to get there.
      expect(grid.pageSlice.value.length).toBeGreaterThan(target);
    });

    describe("the one-shot auto-advance", () => {
      const walked = INITIAL_PAGE_SIZE + SHOW_MORE_MAX_BATCHES * PAGE_SIZE_INCREMENT;

      /** Resolves every visible card as empty, then lets the auto-advance it triggers run to quiescence. */
      const emptyVisibleAndDrain = async (grid: any, asked: number[]) => {
        for (const card of [...grid.pagedCards.value]) {
          let settled = false;
          const preview = grid.requestPreview(card).finally(() => (settled = true));
          for (let round = 0; round < 100 && !settled; round++) {
            await flush();
            answerAll(() => NO_SERIES, asked);
          }
          await preview;
        }
        await drainWalk(grid, () => NO_SERIES, asked);
      };

      const walkedGrid = async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();
        await emptyVisibleAndDrain(grid, []);
        expect(grid.pagedCards.value).toHaveLength(0);
        expect(grid.pageSlice.value).toHaveLength(walked);
        return grid;
      };

      it("a reload of the same metrics does not walk again", async () => {
        const grid = await walkedGrid();
        const before = grid.cards.value;

        await grid.loadStreams(true);
        expect(grid.cards.value).not.toBe(before);

        const asked: number[] = [];
        await drainWalk(grid, () => NO_SERIES, asked);
        expect(asked).toEqual([]);
        expect(grid.pageSlice.value).toHaveLength(walked);
      });

      it("a new time window earns the look-ahead again, from page one rather than on top of the old walk", async () => {
        const grid = await walkedGrid();

        grid.setTimeRange({ start_time: NOW_US - 24 * HOUR_US, end_time: NOW_US });
        expect(grid.pagedCards.value).toHaveLength(INITIAL_PAGE_SIZE);

        const asked: number[] = [];
        await emptyVisibleAndDrain(grid, asked);
        expect(Math.max(...asked)).toBe(walked - 1);
        expect(grid.pageSlice.value).toHaveLength(walked);
      });

      it("a time change returns to page one; a refresh of the same window keeps the page", async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();
        grid.hideEmptyPanels.value = false;
        grid.showMore();
        grid.showMore();
        const paged = INITIAL_PAGE_SIZE + 2 * PAGE_SIZE_INCREMENT;
        expect(grid.pageSlice.value).toHaveLength(paged);

        grid.setTimeRange(
          { start_time: NOW_US - HOUR_US, end_time: NOW_US },
          { keepPreviews: true },
        );
        expect(grid.pageSlice.value).toHaveLength(paged);

        grid.setTimeRange({ start_time: NOW_US - 24 * HOUR_US, end_time: NOW_US });
        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
      });

      it("a page reset that leaves the same metric names still earns the look-ahead", async () => {
        const grid = await walkedGrid();

        // Every metric matches, so the list is unchanged; only the page goes back to one.
        grid.searchTerm.value = "metric_";
        await flush();
        expect(grid.pageSlice.value.length + grid.remainingCount.value).toBe(500);

        await drainWalk(grid, () => NO_SERIES, []);
        expect(grid.pagedCards.value).toHaveLength(0);
        expect(grid.pageSlice.value).toHaveLength(walked);
      });

      it("a walk in flight across an org switch with the same metric names does not commit its budget", async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();

        const done = grid.showMore();
        for (let round = 0; round < 20 && !inFlight.length; round++) await flush();
        expect(inFlight.length).toBeGreaterThan(0);

        grid.onOrgChange();
        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
        await drainWalk(grid, () => NO_SERIES, []);
        await done;

        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
      });

      it("a list change that aborts a walk still auto-advances the new list once the walk ends", async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();
        for (const card of [...grid.pagedCards.value]) {
          let settled = false;
          const preview = grid.requestPreview(card).finally(() => (settled = true));
          for (let round = 0; round < 100 && !settled; round++) {
            await flush();
            answerAll(() => NO_SERIES, []);
          }
          await preview;
        }

        // Page one is empty, so the auto-advance's first batch is in flight.
        for (let round = 0; round < 20 && !inFlight.length; round++) await flush();
        expect(grid.showingMore.value).toBe(true);

        // metric_0000..0099: its page one is the same known-empty cards, with more behind it.
        grid.searchTerm.value = "metric_00";
        await flush();
        expect(grid.pageSlice.value.length + grid.remainingCount.value).toBe(100);
        expect(grid.showingMore.value).toBe(true);

        await drainWalk(grid, () => NO_SERIES, []);
        expect(grid.pagedCards.value).toHaveLength(0);
        expect(grid.pageSlice.value).toHaveLength(walked);
      });

      it("a list change mid-walk stops the remaining batches for the old list", async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();

        const done = grid.showMore();
        for (let round = 0; round < 20 && !inFlight.length; round++) await flush();
        const firstBatch = inFlight.map((q) => Number(q.query.match(/metric_(\d+)_total/)![1]));
        expect(Math.min(...firstBatch)).toBe(INITIAL_PAGE_SIZE);
        expect(Math.max(...firstBatch)).toBe(INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT - 1);

        grid.searchTerm.value = "metric_04";
        const asked: number[] = [];
        await drainWalk(grid, () => NO_SERIES, asked);
        await done;

        const oldList = asked.filter((i) => i < 400);
        expect(oldList.length).toBeGreaterThan(0);
        expect(Math.max(...oldList)).toBe(INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT - 1);
        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
      });

      it("a zoom's new window keeps the page, so the dragged card stays, and still earns the look-ahead", async () => {
        const grid = await walkedGrid();
        const before = grid.pageSlice.value.map((c: any) => c.name);

        grid.setTimeRange(
          { start_time: NOW_US - 60_000_000, end_time: NOW_US },
          { keepPage: true },
        );
        expect(grid.pageSlice.value.map((c: any) => c.name)).toEqual(before);
        expect(grid.pagedCards.value).toHaveLength(walked);

        const asked: number[] = [];
        await emptyVisibleAndDrain(grid, asked);
        expect(Math.max(...asked)).toBe(walked + SHOW_MORE_MAX_BATCHES * PAGE_SIZE_INCREMENT - 1);
        expect(grid.pageSlice.value).toHaveLength(
          walked + SHOW_MORE_MAX_BATCHES * PAGE_SIZE_INCREMENT,
        );
      });

      /** Resolves page one as empty and returns once the auto-advance's first batch is in flight. */
      const walkInFlight = async () => {
        getStreamsMock.mockResolvedValue({ list: sparseOrg(500) });
        const grid = createGrid(t);
        grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
        await grid.loadStreams();
        for (const card of [...grid.pagedCards.value]) {
          let settled = false;
          const preview = grid.requestPreview(card).finally(() => (settled = true));
          for (let round = 0; round < 100 && !settled; round++) {
            await flush();
            answerAll(() => NO_SERIES, []);
          }
          await preview;
        }
        for (let round = 0; round < 20 && !inFlight.length; round++) await flush();
        expect(grid.showingMore.value).toBe(true);
        return grid;
      };

      it("pausing mid-walk stops its queries without committing, and unpausing resumes it", async () => {
        const grid = await walkInFlight();

        grid.paused.value = true;
        const asked: number[] = [];
        await drainWalk(grid, () => NO_SERIES, asked);
        expect(Math.max(...asked)).toBe(INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT - 1);
        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);

        grid.paused.value = false;
        await drainWalk(grid, () => NO_SERIES, []);
        expect(grid.pagedCards.value).toHaveLength(0);
        expect(grid.pageSlice.value).toHaveLength(walked);
      });

      it("turning With data off mid-walk stops its queries without committing", async () => {
        const grid = await walkInFlight();

        grid.hideEmptyPanels.value = false;
        const asked: number[] = [];
        await drainWalk(grid, () => NO_SERIES, asked);
        expect(Math.max(...asked)).toBe(INITIAL_PAGE_SIZE + PAGE_SIZE_INCREMENT - 1);
        expect(grid.pageSlice.value).toHaveLength(INITIAL_PAGE_SIZE);
      });

      it("turning With data off and on again earns the same list one more walk", async () => {
        const grid = await walkedGrid();

        grid.hideEmptyPanels.value = false;
        await flush();
        expect(grid.pagedCards.value).toHaveLength(walked);
        grid.hideEmptyPanels.value = true;
        const asked: number[] = [];
        await drainWalk(grid, () => NO_SERIES, asked);
        expect(Math.min(...asked)).toBe(walked);
        expect(grid.pageSlice.value).toHaveLength(
          walked + SHOW_MORE_MAX_BATCHES * PAGE_SIZE_INCREMENT,
        );
      });
    });
  });
  describe("an org switch must not be polluted by the previous org", () => {
    it("drops a stream response that lands after the switch", async () => {
      // The requests are indistinguishable once they land — only a generation
      // counter knows which org asked. Without it the old org's cards install
      // themselves, get queried against the NEW org, and poison its cache.
      const grid = await setup();
      expect(grid.cards.value.map((c: any) => c.name)).toContain("target_info");

      // A slow response from the org we are leaving.
      let releaseOldOrg!: (v: any) => void;
      getStreamsMock.mockReturnValueOnce(
        new Promise((resolve) => {
          releaseOldOrg = resolve;
        }),
      );
      const inFlightLoad = grid.loadStreams(true);

      grid.onOrgChange(); // the user switches org mid-flight

      releaseOldOrg({
        list: [
          {
            name: "ghost_from_old_org",
            stream_type: "metrics",
            metrics_meta: { metric_type: "Counter" },
            stats: { doc_num: 1 },
          },
        ],
      });
      await inFlightLoad;

      expect(grid.cards.value.map((c: any) => c.name)).not.toContain("ghost_from_old_org");
    });
  });

  describe("a cleared state must stay cleared", () => {
    it("does not resurrect the previous org's chart when a request is cancelled by the switch", async () => {
      // `requestPreview` keeps the preview it is REPLACING so that a cancelled
      // request can put the old chart back instead of leaving a skeleton. But a
      // bulk clear is what CANCELS those requests: `onOrgChange` empties the map
      // and then aborts everything in flight, so every abort ran the restore and
      // wrote its stale preview back into the map that had just been emptied.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      // A card with a chart on screen...
      const first = grid.requestPreview(card);
      await flush();
      inFlight.forEach((q) => q.complete(SERIES));
      await first;
      expect(grid.previews.value["http_requests_total"]?.status).toBe("done");
      inFlight.length = 0;

      // ...is refreshed, and the user switches org while that is in flight.
      const second = grid.requestPreview(card, { skipCache: true });
      await flush();
      grid.onOrgChange();
      await second;
      await flush();

      // The new org starts with an empty grid, not with the old org's charts.
      expect(grid.previews.value["http_requests_total"]).toBeUndefined();
    });

    it("does not repaint the old window's data when the range changes mid-flight", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      const first = grid.requestPreview(card);
      await flush();
      inFlight.forEach((q) => q.complete(SERIES));
      await first;
      inFlight.length = 0;

      const second = grid.requestPreview(card, { skipCache: true });
      await flush();
      grid.setTimeRange({ start_time: NOW_US - 24 * HOUR_US, end_time: NOW_US });
      await second;
      await flush();

      expect(grid.previews.value["http_requests_total"]).toBeUndefined();
    });
  });

  describe("the label-value cache is a property of the window", () => {
    it("is dropped when the window changes, rather than growing a stale entry per range", async () => {
      // Its key embeds the time range, so nothing ever hit a stale entry — the
      // entries just accumulated, one per label per window, for the life of the
      // page. And they are wrong to keep anyway: `job`'s values over 15 minutes
      // are not its values over 30 days.
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((x) => ({
            ...x,
            schema: [{ name: "job", type: "Utf8" }],
          })),
        },
      });
      await grid.ensureSchemas();
      (metricsService.labelValues as any).mockResolvedValue({
        data: { data: ["api"] },
      });

      expect(await grid.loadLabelValues("job")).toEqual(["api"]);
      const callsAfterFirst = (metricsService.labelValues as any).mock.calls.length;

      // Same window: answered from cache, no second request.
      await grid.loadLabelValues("job");
      expect((metricsService.labelValues as any).mock.calls.length).toBe(callsAfterFirst);

      // New window: the cache is gone, so it asks again — and serves the NEW
      // window's answer. (Asserting "it asked again" would have proved nothing
      // while the window was part of the key: a new window was a new key, so it
      // re-asked whether or not anything was ever dropped. What the old code
      // actually did was keep the old entry forever, unreachable.)
      (metricsService.labelValues as any).mockResolvedValue({
        data: { data: ["web"] },
      });
      grid.setTimeRange({ start_time: NOW_US - 24 * HOUR_US, end_time: NOW_US });

      expect(await grid.loadLabelValues("job")).toEqual(["web"]);
      expect((metricsService.labelValues as any).mock.calls.length).toBeGreaterThan(
        callsAfterFirst,
      );
    });

    it("never offers the internal exemplars field as a label name", async () => {
      const grid = await setup();
      (metricsService.labels as any).mockResolvedValue({
        data: { data: ["job", "exemplars"] },
      });
      await grid.loadLabelNames();
      expect(grid.labelNames.value).toEqual(["job"]);
    });

    it("re-asks for the label NAMES on a new window, as it does for the values", async () => {
      // `labels` is asked over `start_time`/`end_time`, so the set of labels that
      // exist is a property of the window: a label carried only by a job that ran
      // last week is absent from a 15-minute window and present in a 30-day one.
      //
      // The names were fetched once and then never again — the guard was "do I
      // already have any?" — so the picker kept serving the first window's answer
      // for the life of the page. Widening the range to go looking for a label
      // left the label still missing, which is the one thing widening is for.
      const grid = await setup();

      (metricsService.labels as any).mockResolvedValue({
        data: { data: ["job"] },
      });
      await grid.loadLabelNames();
      expect(grid.labelNames.value).toEqual(["job"]);

      const callsAfterFirst = (metricsService.labels as any).mock.calls.length;

      // Same window: already answered, so it must not ask again.
      await grid.loadLabelNames();
      expect((metricsService.labels as any).mock.calls.length).toBe(callsAfterFirst);

      // A wider window exposes a label the narrow one never saw.
      (metricsService.labels as any).mockResolvedValue({
        data: { data: ["job", "pod"] },
      });
      grid.setTimeRange({
        start_time: NOW_US - 30 * 24 * HOUR_US,
        end_time: NOW_US,
      });

      await grid.loadLabelNames();
      expect((metricsService.labels as any).mock.calls.length).toBeGreaterThan(callsAfterFirst);
      expect(grid.labelNames.value).toEqual(["job", "pod"]);
    });

    it("widens the window when the backend answers success-but-empty", async () => {
      // The label index lags ingestion: a short recent window answers
      // `{status:"success", data:[]}` while a wider ask over the same org
      // returns hundreds of labels. Believing the windowed emptiness left the
      // picker at "No options found".
      const grid = await setup();

      (metricsService.labels as any).mockClear();
      (metricsService.labels as any)
        .mockResolvedValueOnce({ data: { data: [] } })
        .mockResolvedValueOnce({ data: { data: ["job", "pod"] } });

      await grid.loadLabelNames();

      const calls = (metricsService.labels as any).mock.calls;
      expect(calls.length).toBe(2);
      // The second ask reaches further back than the first.
      expect(calls[1][0].start_time).toBeLessThan(calls[0][0].start_time);
      expect(calls[1][0].end_time).toBe(calls[0][0].end_time);
      expect(grid.labelNames.value).toEqual(["job", "pod"]);
    });

    it("falls back to a bounded 30-day window when the widened window is empty", async () => {
      const grid = await setup();

      (metricsService.labels as any).mockClear();
      (metricsService.labels as any)
        .mockResolvedValueOnce({ data: { data: [] } })
        .mockResolvedValueOnce({ data: { data: [] } })
        .mockResolvedValueOnce({ data: { data: ["job"] } });

      await grid.loadLabelNames();

      const calls = (metricsService.labels as any).mock.calls;
      expect(calls.length).toBe(3);
      // Always bounded — an unbounded ask (`start=0` or an omitted range) makes
      // the backend scan the whole file list, which it rejects or 502s.
      expect(calls[2][0].start_time).toBeGreaterThan(0);
      expect(calls[2][0].start_time).toBeLessThan(calls[1][0].start_time);
      expect(grid.labelNames.value).toEqual(["job"]);
    });

    it("walks past a rung that errors instead of giving up", async () => {
      const grid = await setup();

      (metricsService.labels as any).mockClear();
      (metricsService.labels as any)
        .mockResolvedValueOnce({ data: { data: [] } })
        .mockRejectedValueOnce(new Error("502"))
        .mockResolvedValueOnce({ data: { data: ["job"] } });

      await grid.loadLabelNames();

      expect((metricsService.labels as any).mock.calls.length).toBe(3);
      expect(grid.labelNames.value).toEqual(["job"]);
      // The failure was a rung, not the answer: loading is settled.
      expect(grid.labelNamesLoading.value).toBe(false);
    });

    it("ignores a label-name response that lands after the window moved on", async () => {
      // Dropping the list alone would not be enough: a request already in flight
      // for the OLD window lands afterwards and repopulates it with exactly the
      // stale answer we were trying to be rid of.
      const grid = await setup();

      let resolveStale: (v: any) => void = () => {};
      (metricsService.labels as any).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
      );

      const inFlightLoad = grid.loadLabelNames(); // for the CURRENT window

      grid.setTimeRange({
        start_time: NOW_US - 30 * 24 * HOUR_US,
        end_time: NOW_US,
      });

      resolveStale({ data: { data: ["stale-label"] } });
      await inFlightLoad;

      expect(grid.labelNames.value).toEqual([]);
    });
  });

  describe("hiding no-data cards must not depend on the user scrolling to them", () => {
    const names = (grid: any) => grid.sortedCards.value.map((c: any) => c.name);

    /**
     * Answer everything the queue lets through, until it lets nothing more
     * through. The queue runs PREVIEW_CONCURRENCY at a time, so a sweep of the
     * slice arrives in batches — replying to only the first one leaves the rest
     * of the slice sitting in `waiting`, unanswered.
     */
    const drain = async (result: any) => {
      for (let round = 0; round < 20 && inFlight.length; round++) {
        const batch = inFlight.splice(0, inFlight.length);
        batch.forEach((q) => q.complete(result));
        await flush();
      }
    };

    /** Query `name` and answer with nothing, so it is known empty and hidden. */
    const hideAsEmpty = async (grid: any, name: string) => {
      await landPreview(grid.requestPreview(cardNamed(grid, name)), NO_SERIES);
      inFlight.length = 0;
      expect(names(grid)).not.toContain(name);
    };

    it("resolves the WHOLE slice, so an empty card the user never scrolled to is still hidden", async () => {
      // Emptiness is a POST-query fact, and the only thing that ever queried a
      // card was its own IntersectionObserver. So a card below the fold was
      // never queried, therefore never known empty, therefore SHOWN — and it
      // stayed shown until the user scrolled to it, at which point it vanished
      // under their cursor. On a fresh load that is every no-data card on the
      // page.
      const grid = await setup();
      expect(names(grid)).toContain("idle_metric_total"); // nothing known yet

      grid.sweepSlice(); // nobody scrolled anywhere
      await flush();
      await drain(NO_SERIES);

      expect(names(grid)).not.toContain("idle_metric_total");
    });

    it("a manual refresh does NOT put a still-empty card back on screen", async () => {
      // The reported bug. Refresh used to clear the whole set, which un-hid
      // every no-data card in the slice — so turning "hide no-data panels" on
      // and hitting refresh filled the grid with no-data panels.
      const grid = await setup();
      await hideAsEmpty(grid, "idle_metric_total");

      grid.sweepSlice({ skipCache: true });

      // Not even for an instant, and not while the answer is outstanding.
      expect(names(grid)).not.toContain("idle_metric_total");
      await flush();
      expect(names(grid)).not.toContain("idle_metric_total");

      await drain(NO_SERIES); // still nothing
      expect(names(grid)).not.toContain("idle_metric_total");
    });

    it("but a metric that HAS started emitting comes back", async () => {
      // The whole point of re-asking. This is what the old clear-the-set
      // approach was reaching for; it just showed the card before it had an
      // answer instead of after.
      const grid = await setup();
      await hideAsEmpty(grid, "idle_metric_total");

      grid.sweepSlice({ skipCache: true });
      await flush();
      expect(inFlight.length).toBeGreaterThan(0); // it really did re-ask
      await drain(SERIES);

      expect(names(grid)).toContain("idle_metric_total");
    });

    it("asks for nothing while the filter is off", async () => {
      // With the filter off, emptiness changes nothing about what is displayed,
      // so there is no reason to buy the answer — the lazy per-card load already
      // covers what the user can see.
      const grid = await setup();
      grid.hideEmptyPanels.value = false;

      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 50));
      inFlight.length = 0;

      grid.sweepSlice();
      await flush();

      expect(inFlight).toHaveLength(0);
    });
  });
  describe("an empty rate() is not proof of an empty metric", () => {
    const names = (grid: any) => grid.sortedCards.value.map((c: any) => c.name);

    /** Answers each round of one preview's queries with a different result. */
    const landRounds = async (preview: Promise<any>, ...rounds: any[]) => {
      for (const result of rounds) {
        await flush();
        inFlight.splice(0, inFlight.length).forEach((q) => q.complete(result));
      }
      await flush();
      await preview;
    };

    it("keeps a populated metric whose rate() came back empty, and says why", async () => {
      // The reported bug. `rate()` needs TWO samples inside its window to compute
      // a delta, so a metric scraped once — or scraped less often than the window
      // is wide — yields NOTHING from a rate-based card while its samples sit
      // right there in the selected range. That empty result was taken as proof
      // the metric was empty, and the "With data" filter (whose contract is
      // literally "only metrics with data in the selected time range") hid it.
      const grid = await setup();

      // Round 1: the card's own `sum(rate(...))` — empty.
      // Round 2: the presence probe — the metric is right there.
      // Rounds 3-4: the widened-window retries — still nothing to rate.
      await landRounds(
        grid.requestPreview(cardNamed(grid, "lat_seconds_count")),
        NO_SERIES,
        SERIES,
        NO_SERIES,
        NO_SERIES,
      );

      expect(names(grid)).toContain("lat_seconds_count");
      expect(grid.emptyHiddenCount.value).toBe(0);
      // Not "No data": the card says what is actually wrong with it.
      expect(grid.previews.value["lat_seconds_count"].sparse).toBe(true);
      // No rung worked, so the drill-in has nothing better than the default.
      expect(grid.previews.value["lat_seconds_count"].widenedRateWindow).toBe(null);
    });

    it("stays sparse while it reloads its kept answer, so the card never draws a chart with no line (CS10)", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "lat_seconds_count");
      await landRounds(grid.requestPreview(card), NO_SERIES, SERIES, NO_SERIES, NO_SERIES);
      expect(grid.previews.value["lat_seconds_count"].sparse).toBe(true);

      const reload = grid.requestPreview(card, { skipCache: true });
      await flush();
      expect(grid.previews.value["lat_seconds_count"].status).toBe("loading");
      expect(grid.previews.value["lat_seconds_count"].sparse).toBe(true);

      await landRounds(reload, NO_SERIES, SERIES, NO_SERIES, NO_SERIES);
      expect(grid.previews.value["lat_seconds_count"].status).toBe("done");
      expect(grid.previews.value["lat_seconds_count"].sparse).toBe(true);
    });

    it("so a histogram with real data never renders NO card at all", async () => {
      // The failure this all adds up to. A Prometheus histogram's base stream is
      // a metadata-only phantom that carries no series of its own, so it is
      // suppressed and never becomes a card. Every card the histogram HAS is one
      // of its rate-based components — so once each was hidden as "empty", the
      // whole histogram vanished from the product and its data was unreachable.
      const grid = await setup();

      expect(grid.cards.value.map((c: any) => c.name)).not.toContain("lat_seconds"); // the phantom base: correctly suppressed, so the components are all there is

      for (const member of ["lat_seconds_bucket", "lat_seconds_count"]) {
        await landRounds(
          grid.requestPreview(cardNamed(grid, member)),
          NO_SERIES,
          SERIES,
          NO_SERIES,
          NO_SERIES,
        );
      }

      expect(names(grid)).toEqual(
        expect.arrayContaining(["lat_seconds_bucket", "lat_seconds_count"]),
      );
    });

    it("probes for presence, not for a rate", async () => {
      const grid = await setup();
      const preview = grid.requestPreview(cardNamed(grid, "lat_seconds_count"));

      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES));
      await flush();

      // A yes/no question, asked of the stream the card actually reads — and
      // asked WITHOUT `rate()`, which is the whole point.
      expect(inFlight.map((q) => q.query)).toEqual(['count({__name__="lat_seconds_count"})']);

      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await flush();
      // The probe saying "samples exist" sends the card into the widened-window
      // retries; landing the first one settles the preview.
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await preview;
    });

    it("retries with a widened window and charts the data instead of giving up", async () => {
      // The org's scrape_interval setting is a claim, not a measurement. Data
      // arriving every 60s under a 15s setting gets a window that almost never
      // holds the two samples `rate()` needs — the card said "too few samples"
      // for a metric that charts perfectly well over a wider window.
      const grid = await setup();
      const preview = grid.requestPreview(cardNamed(grid, "lat_seconds_count"));

      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES)); // rate: empty
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES)); // probe: samples exist
      await flush();

      // 1h range, 50 points, 15s scrape → a 75s step aligned to the scrape, standard window [1m30s], first retry 4x.
      expect(inFlight.map((q) => q.query).join()).toContain("[6m]");
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await preview;

      const settled = grid.previews.value["lat_seconds_count"];
      expect(settled.sparse).toBe(false);
      expect(settled.results.some((r: any) => r.result.length)).toBe(true);
      expect(names(grid)).toContain("lat_seconds_count");
      // Carried for the drill-in: the editor resolves `$__rate_interval` from
      // the same overstated scrape interval, so it needs the window that
      // actually worked.
      expect(settled.widenedRateWindow).toBe("6m");
    });

    it("escalates to a second, wider window before conceding sparseness", async () => {
      const grid = await setup();
      const preview = grid.requestPreview(cardNamed(grid, "lat_seconds_count"));

      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES)); // rate
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES)); // probe
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES)); // 4x: still nothing
      await flush();

      expect(inFlight.map((q) => q.query).join()).toContain("[24m]"); // 16x
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await preview;

      expect(grid.previews.value["lat_seconds_count"].sparse).toBe(false);
      expect(grid.previews.value["lat_seconds_count"].widenedRateWindow).toBe("24m");
      expect(names(grid)).toContain("lat_seconds_count");
    });

    it("still hides a metric the probe agrees is empty", async () => {
      // The filter has to keep doing its job: an idle counter is still an idle
      // counter, and the grid must not fill up with no-data panels.
      const grid = await setup();

      await landRounds(
        grid.requestPreview(cardNamed(grid, "idle_metric_total")),
        NO_SERIES,
        NO_SERIES,
      );

      expect(names(grid)).not.toContain("idle_metric_total");
      expect(grid.previews.value["idle_metric_total"].sparse).toBe(false);
    });

    it("never probes a metric that has never been written to", async () => {
      // The long tail the "With data" filter EXISTS for. `doc_num` already
      // settles those from the stream list, for free — buying a second query per
      // card to re-confirm what we were just told would double the cost of
      // exactly the case the filter is an optimisation for.
      getStreamsMock.mockResolvedValue({
        list: [
          {
            name: "never_written_total",
            stream_type: "metrics",
            metrics_meta: {
              metric_type: "Counter",
              metric_family_name: "never_written_total",
              help: "",
              unit: "",
            },
            stats: { doc_num: 0 },
          },
        ],
      });
      const grid = createGrid(t);
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();

      const preview = grid.requestPreview(cardNamed(grid, "never_written_total"));
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES));
      await flush();

      expect(inFlight).toHaveLength(0); // no probe
      await preview;
      expect(names(grid)).not.toContain("never_written_total");
    });

    it("never probes a rate-free card, whose empty result IS conclusive", async () => {
      // `avg()` over a populated gauge cannot come back empty. If it did, the
      // metric really has nothing in the window, and there is nothing to ask.
      const grid = await setup();

      const preview = grid.requestPreview(cardNamed(grid, "cpu_temperature"));
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(NO_SERIES));
      await flush();

      expect(inFlight).toHaveLength(0);
      await preview;
      expect(names(grid)).not.toContain("cpu_temperature");
    });
  });

  describe("label eligibility must follow the EFFECTIVE variant", () => {
    it("re-checks operands when a ⚙ override changes which stream is queried", async () => {
      // The PromQL engine silently IGNORES a matcher on a stream that lacks the
      // label, so a card whose query reads a stream without it would chart
      // UNFILTERED data under an active filter chip. Eligibility was computed from
      // the card kind's default operands — but an override changes them: a
      // histogram switched to "Rate of count" queries `lat_seconds_count`, not
      // `lat_seconds_bucket`.
      const grid = await setup();

      // Only the BUCKET carries `le`; the count sibling does not.
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            stream.name === "lat_seconds_bucket"
              ? { ...stream, schema: [{ name: "le", type: "Utf8" }] }
              : { ...stream, schema: [{ name: "pod", type: "Utf8" }] },
          ),
        },
      });

      await grid.addLabelFilter({ label: "le", value: "0.5", operator: "=" });

      // The default histogram variant reads X_bucket, which HAS `le` -> eligible.
      expect(grid.sortedCards.value.map((c: any) => c.name)).toContain("lat_seconds_bucket");

      // Override it to the count line, which reads X_count — no `le` there.
      grid.setOverride("lat_seconds_bucket", { variantId: "count-rate" });

      expect(grid.sortedCards.value.map((c: any) => c.name)).not.toContain("lat_seconds_bucket");
    });
  });
  describe("the detail view reads eligibility per filter", () => {
    it("names the filters a card cannot apply, and exposes the predicate", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            stream.name === "lat_seconds_bucket"
              ? { ...stream, schema: [{ name: "le", type: "Utf8" }] }
              : { ...stream, schema: [{ name: "pod", type: "Utf8" }] },
          ),
        },
      });
      const le = { label: "le", value: "0.5", operator: "=" };
      const pod = { label: "pod", value: "a", operator: "=" };
      await grid.addLabelFilter(le);
      await grid.addLabelFilter(pod);

      const card = cardNamed(grid, "lat_seconds_bucket");
      expect(grid.inapplicableLabelFilters(card)).toEqual([pod]);
      expect(grid.isLabelEligible(card)).toBe(false);

      grid.removeLabelFilter(pod);
      expect(grid.inapplicableLabelFilters(card)).toEqual([]);
      expect(grid.isLabelEligible(card)).toBe(true);
    });
  });

  describe("OR groups narrow by any group a card can apply", () => {
    it("keeps a card one group fits, and queries every group as written", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            stream.name === "lat_seconds_bucket"
              ? { ...stream, schema: [{ name: "le", type: "Utf8" }] }
              : { ...stream, schema: [{ name: "pod", type: "Utf8" }] },
          ),
        },
      });
      const le = { label: "le", value: "0.5", operator: "=", group: 1 } as any;
      const pod = { label: "pod", value: "a", operator: "=", group: 2 } as any;
      await grid.addLabelFilter(le);
      await grid.addLabelFilter(pod);

      const card = cardNamed(grid, "lat_seconds_bucket");
      expect(grid.isLabelEligible(card)).toBe(true);
      expect(grid.inapplicableLabelFilters(card)).toEqual([]);
      // A group the stream cannot satisfy changes nothing, but a negated one would match every series.
      const expr = grid.effectiveVariant(card).resolved.queries[0].expr;
      expect(expr).toContain('le="0.5"');
      expect(expr).toContain('pod="a"');

      grid.removeLabelFilter(le);
      expect(grid.isLabelEligible(card)).toBe(false);
    });

    it("drops a card that lacks a base filter even when a group fits", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            stream.name === "lat_seconds_bucket"
              ? { ...stream, schema: [{ name: "le", type: "Utf8" }] }
              : { ...stream, schema: [{ name: "pod", type: "Utf8" }] },
          ),
        },
      });
      const pod = { label: "pod", value: "a", operator: "=" } as any;
      await grid.addLabelFilter(pod);
      await grid.addLabelFilter({ label: "le", value: "0.5", operator: "=", group: 1 } as any);

      const card = cardNamed(grid, "lat_seconds_bucket");
      expect(grid.isLabelEligible(card)).toBe(false);
      expect(grid.inapplicableLabelFilters(card)).toEqual([pod]);
    });

    const onlyLeOnBucket = () =>
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((stream) =>
            stream.name === "lat_seconds_bucket"
              ? { ...stream, schema: [{ name: "le", type: "Utf8" }] }
              : { ...stream, schema: [{ name: "pod", type: "Utf8" }] },
          ),
        },
      });

    it("keeps a card whose streams lack the label of a negated group", async () => {
      const grid = await setup();
      onlyLeOnBucket();
      await grid.addLabelFilter({
        label: "pod",
        value: "a",
        operator: "=",
        group: 1,
        negate: true,
      } as any);

      expect(grid.isLabelEligible(cardNamed(grid, "lat_seconds_bucket"))).toBe(true);
    });

    it("keeps a negated group fitting when any one inverted member fits", async () => {
      const grid = await setup();
      onlyLeOnBucket();
      await grid.addLabelFilter({
        label: "pod",
        value: ".*",
        operator: "=~",
        group: 1,
        negate: true,
      } as any);
      const card = cardNamed(grid, "lat_seconds_bucket");
      expect(grid.isLabelEligible(card)).toBe(false);

      await grid.addLabelFilter({
        label: "pod",
        value: "b",
        operator: "=",
        group: 1,
        negate: true,
      } as any);
      expect(grid.isLabelEligible(card)).toBe(true);
    });

    it("keeps a card for a != member, unless it only matches a present label", async () => {
      const grid = await setup();
      onlyLeOnBucket();
      const notA = { label: "pod", value: "a", operator: "!=", group: 1 } as any;
      await grid.addLabelFilter(notA);
      const card = cardNamed(grid, "lat_seconds_bucket");
      expect(grid.isLabelEligible(card)).toBe(true);

      grid.removeLabelFilter(notA);
      await grid.addLabelFilter({ label: "pod", value: "", operator: "!=", group: 1 } as any);
      expect(grid.isLabelEligible(card)).toBe(false);
    });

    it("keeps a card for a !~ member whose pattern rejects the empty value", async () => {
      const grid = await setup();
      onlyLeOnBucket();
      await grid.addLabelFilter({ label: "pod", value: "a.+", operator: "!~", group: 1 } as any);

      expect(grid.isLabelEligible(cardNamed(grid, "lat_seconds_bucket"))).toBe(true);
    });
  });

  describe("an org switch must not deadlock the deferred loads", () => {
    it("does not strand schemaLoading at true forever", async () => {
      // `ensureSchemas` early-returns while `schemaLoading` is true, and its
      // `finally` only clears the flag when the generation still matches — which,
      // after an org switch, it never will. Strand that flag and label membership
      // never loads AGAIN for the life of the page: the filters fail open forever
      // and the grid silently stops narrowing. A deadlock created by the very
      // guard that stops cross-org pollution.
      const grid = await setup();

      let releaseOldOrg!: (v: any) => void;
      (StreamService.nameList as any).mockReturnValueOnce(
        new Promise((resolve) => {
          releaseOldOrg = resolve;
        }),
      );
      const inFlight = grid.ensureSchemas();

      grid.onOrgChange(); // switch mid-flight
      expect(grid.schemaLoading.value).toBe(false); // the guard is clear again

      releaseOldOrg({ data: { list: [] } });
      await inFlight;

      // ...and the new org can actually load its membership.
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: { list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })) },
      });
      await grid.ensureSchemas();

      expect(grid.schemaLoaded.value).toBe(true);
      expect(grid.schemaLoading.value).toBe(false);
    });
  });

  describe("label-value suggestions", () => {
    it("does not cache 'no values' when every request failed", async () => {
      // An empty union after a wholly failed fan-out means we learned NOTHING, not
      // that the label has no values. Caching it suppressed that label's
      // suggestions for the rest of the session on one transient error.
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })),
        },
      });
      await grid.ensureSchemas();

      (metricsService.labelValues as any).mockRejectedValue(new Error("boom"));
      expect(await grid.loadLabelValues("pod")).toEqual([]);

      // The transient failure passes; the next ask must really ask.
      (metricsService.labelValues as any).mockResolvedValue({
        data: { data: ["api-1", "api-2"] },
      });
      expect(await grid.loadLabelValues("pod")).toEqual(["api-1", "api-2"]);
    });

    it("does not cache 'no values' when the schema load failed", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockRejectedValueOnce(new Error("500"));
      (metricsService.labelValues as any).mockResolvedValue({ data: { data: ["api-1"] } });
      expect(await grid.loadLabelValues("pod")).toEqual([]);

      // The endpoint recovers; the next ask must load the labels and really ask.
      (StreamService.nameList as any).mockResolvedValue({
        data: {
          list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })),
        },
      });
      expect(await grid.loadLabelValues("pod")).toEqual(["api-1"]);
    });

    it("widens the window when the fan-out answers success-but-empty", async () => {
      // Same index lag as the label names: a short recent window answers empty
      // with success, and the empty union used to get CACHED — suppressing the
      // label's suggestions for the whole session.
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })),
        },
      });
      await grid.ensureSchemas();

      const seen: Array<{ start: number; end: number }> = [];
      (metricsService.labelValues as any).mockImplementation((args: any) => {
        seen.push({ start: args.start_time, end: args.end_time });
        // First (windowed) round: success, no values. Later rounds: values.
        return Promise.resolve({
          data: { data: seen[0].start === args.start_time ? [] : ["api-1"] },
        });
      });

      expect(await grid.loadLabelValues("pod")).toEqual(["api-1"]);
      // The retry reached further back than the first ask.
      const starts = [...new Set(seen.map((s) => s.start))];
      expect(starts.length).toBeGreaterThan(1);
      expect(Math.min(...starts)).toBeLessThan(starts[0]);
    });

    it("awaits an in-flight schema load instead of answering from an empty map", async () => {
      // `ensureSchemas` used to return void while a load was in flight. The
      // values fan-out awaits it precisely to read `labelsByStream` on the next
      // line — so the early return handed it an empty map, no streams matched,
      // and `[]` was cached as the label's answer for the whole session.
      const grid = await setup();

      let releaseSchemas!: (v: any) => void;
      (StreamService.nameList as any).mockReturnValueOnce(
        new Promise((resolve) => {
          releaseSchemas = resolve;
        }),
      );

      // First caller starts the load…
      const first = grid.ensureSchemas();

      (metricsService.labelValues as any).mockClear();
      (metricsService.labelValues as any).mockResolvedValue({
        data: { data: ["api-1"] },
      });

      // …and the second must WAIT for it, not run against {}.
      const values = grid.loadLabelValues("pod");

      releaseSchemas({
        data: {
          list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })),
        },
      });
      await first;

      expect(await values).toEqual(["api-1"]);
      // It really fanned out — the bug's signature was zero labelValues calls.
      expect((metricsService.labelValues as any).mock.calls.length).toBeGreaterThan(0);
    });

    it("keeps label values out of the chart-result cache", async () => {
      // The preview LRU is sized for chart data. A label fan-out pushing one entry
      // per stream into it evicts that many cards' worth of results — and label
      // values have their own cache anyway.
      const grid = await setup();
      (StreamService.nameList as any).mockResolvedValueOnce({
        data: {
          list: STREAMS.map((x) => ({ ...x, schema: [{ name: "pod", type: "Utf8" }] })),
        },
      });
      await grid.ensureSchemas();
      (metricsService.labelValues as any).mockResolvedValue({
        data: { data: ["api-1"] },
      });

      await grid.loadLabelValues("pod");

      // A card's preview must still be a cache MISS — nothing evicted it, and the
      // label values did not take its slot.
      const preview = grid.requestPreview(cardNamed(grid, "http_requests_total"));
      await flush();
      expect(inFlight.length).toBeGreaterThan(0); // it really queried
      inFlight.forEach((q) => q.complete(SERIES));
      await preview;
    });

    describe("are sampled from the selected prefixes", () => {
      // container_* (Docker host only) sorts before system_* (every host); process_* lacks host_name.
      const gauge = (name: string, labels: string[]) => ({
        name,
        stream_type: "metrics",
        metrics_meta: { metric_type: "Gauge", metric_family_name: name, help: "", unit: "" },
        stats: { doc_num: 100 },
        schema: labels.map((label) => ({ name: label, type: "Utf8" })),
      });
      const CONTAINER = Array.from({ length: 12 }, (_, i) =>
        gauge(`container_metric_${String(i).padStart(2, "0")}`, ["host_name"]),
      );
      const HOST_ORG = [
        ...CONTAINER,
        gauge("system_cpu_time", ["host_name"]),
        gauge("system_memory_usage", ["host_name"]),
        gauge("process_threads", ["pid"]),
        gauge("process_open_fds", ["pid"]),
      ];
      const ALL_HOSTS = ["docker-host", "host-a", "host-b"];
      const hostsOf = (stream: string) =>
        stream.startsWith("container_") ? ["docker-host"] : ALL_HOSTS;

      const labelValues = metricsService.labelValues as any;
      const askedStreams = () => labelValues.mock.calls.map(([args]: any) => args.match);

      const setupHostOrg = async () => {
        getStreamsMock.mockResolvedValue({ list: HOST_ORG });
        (StreamService.nameList as any).mockResolvedValue({ data: { list: HOST_ORG } });
        const grid = await setup();
        await grid.ensureSchemas();
        labelValues
          .mockReset()
          .mockImplementation(({ match }: any) =>
            Promise.resolve({ data: { data: hostsOf(match) } }),
          );
        return grid;
      };

      it("finds every system_* host once container_* streams exist", async () => {
        const grid = await setupHostOrg();

        // No prefix: org-wide, and the ten-stream sample is all container_*.
        expect(await grid.loadLabelValues("host_name")).toEqual(["docker-host"]);
        expect(askedStreams().sort()).toEqual(CONTAINER.slice(0, 10).map((s) => s.name));

        labelValues.mockClear();
        grid.selectedPrefixes.value = new Set([grid.prefixOf("system_cpu_time")]);

        expect(await grid.loadLabelValues("host_name")).toEqual(ALL_HOSTS);
        expect(askedStreams().sort()).toEqual(["system_cpu_time", "system_memory_usage"]);
      });

      it("samples every selected prefix when one alone could fill the sample", async () => {
        const grid = await setupHostOrg();
        grid.selectedPrefixes.value = new Set([
          grid.prefixOf("container_metric_00"),
          grid.prefixOf("system_cpu_time"),
        ]);

        expect(await grid.loadLabelValues("host_name")).toEqual(ALL_HOSTS);
        expect(askedStreams()).toHaveLength(10);
        expect(askedStreams()).toEqual(
          expect.arrayContaining(["system_cpu_time", "system_memory_usage"]),
        );
      });

      it("re-samples when the prefix selection changes, instead of serving the cached answer", async () => {
        const grid = await setupHostOrg();
        const container = new Set([grid.prefixOf("container_metric_00")]);
        const system = new Set([grid.prefixOf("system_cpu_time")]);

        grid.selectedPrefixes.value = container;
        expect(await grid.loadLabelValues("host_name")).toEqual(["docker-host"]);

        grid.selectedPrefixes.value = system;
        expect(await grid.loadLabelValues("host_name")).toEqual(ALL_HOSTS);

        grid.selectedPrefixes.value = container;
        expect(await grid.loadLabelValues("host_name")).toEqual(["docker-host"]);
      });

      it("does not cache an answer that lands after the prefixes changed", async () => {
        const grid = await setupHostOrg();
        let openGate!: () => void;
        const gate = new Promise<void>((resolve) => (openGate = resolve));
        labelValues.mockImplementation(async ({ match }: any) => {
          if (match.startsWith("container_")) await gate;
          return { data: { data: hostsOf(match) } };
        });

        grid.selectedPrefixes.value = new Set([grid.prefixOf("container_metric_00")]);
        const stale = grid.loadLabelValues("host_name");
        await flush();

        grid.selectedPrefixes.value = new Set([grid.prefixOf("system_cpu_time")]);
        openGate();
        await stale;

        labelValues.mockClear();
        expect(await grid.loadLabelValues("host_name")).toEqual(ALL_HOSTS);
        expect(askedStreams().sort()).toEqual(["system_cpu_time", "system_memory_usage"]);
      });

      it.each([
        [
          "window",
          (grid: any) => grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US }),
        ],
        ["org", (grid: any) => grid.onOrgChange()],
      ])("does not cache an answer that lands after the %s changed", async (_, change) => {
        const grid = await setupHostOrg();
        // The first round hangs until the change cancels it; a widened retry would answer.
        let hold = true;
        labelValues.mockImplementation(({ match }: any) =>
          hold ? new Promise(() => {}) : Promise.resolve({ data: { data: hostsOf(match) } }),
        );
        const stale = grid.loadLabelValues("host_name");
        await flush();

        change(grid);
        hold = false;
        await stale;

        labelValues.mockClear();
        await grid.loadLabelValues("host_name");
        expect(labelValues).toHaveBeenCalled();
      });

      it("cancels the old prefixes' requests, so the new ones need not wait behind them", async () => {
        const grid = await setupHostOrg();
        const signals: AbortSignal[] = [];
        labelValues.mockImplementation(({ match, signal }: any) => {
          if (!match.startsWith("container_")) {
            return Promise.resolve({ data: { data: hostsOf(match) } });
          }
          signals.push(signal);
          return new Promise(() => {});
        });

        grid.selectedPrefixes.value = new Set([grid.prefixOf("container_metric_00")]);
        const stale = grid.loadLabelValues("host_name");
        await flush();

        grid.selectedPrefixes.value = new Set([grid.prefixOf("system_cpu_time")]);
        const fresh = grid.loadLabelValues("host_name");
        await flush();

        expect(signals.length).toBeGreaterThan(0);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(askedStreams()).toEqual(
          expect.arrayContaining(["system_cpu_time", "system_memory_usage"]),
        );
        expect(await fresh).toEqual(ALL_HOSTS);
        await stale;
      });

      it("returns no suggestions when no stream in the selected prefixes has the label", async () => {
        const grid = await setupHostOrg();
        grid.selectedPrefixes.value = new Set([grid.prefixOf("process_threads")]);

        expect(await grid.loadLabelValues("host_name")).toEqual([]);
        // No org-wide fallback: nothing outside the prefix is asked.
        expect(labelValues).not.toHaveBeenCalled();
      });

      it("samples org-wide in Workspace, which ignores the hidden prefix selection", async () => {
        const grid = await setupHostOrg();
        grid.selectedPrefixes.value = new Set([grid.prefixOf("process_threads")]);
        grid.showFavoritesOnly.value = true;

        expect(await grid.loadLabelValues("host_name")).toEqual(["docker-host"]);
        expect(askedStreams().sort()).toEqual(CONTAINER.slice(0, 10).map((s) => s.name));
      });
    });
  });
  describe("the declared unit must survive into the preview", () => {
    it("charts a Cel gauge as celsius, not as a bare number", async () => {
      // `effectiveVariant` passed `undefined` as the declared unit, so the preview
      // re-derived the unit from the metric NAME alone — and the card prefers
      // `preview.unit` over `card.unit`, so the family-joined answer was the one
      // the user never saw. A rule-set test cannot catch this: the rule set was
      // always right, the grid just did not ask it the question.
      const grid = await setup();
      const card = cardNamed(grid, "cpu_temperature");

      expect(card.declaredUnit).toBe("Cel");
      expect(card.unit).toBe("celsius");

      const { resolved } = grid.effectiveVariant(card);
      expect(resolved.unit).toBe("celsius"); // ...and so does what the chart uses
    });
  });

  describe("a freshly-ingested metric queried before indexing catches up gets one more chance", () => {
    it("re-queries a settled-EMPTY card on revisit (scroll-back / mode toggle), once", async () => {
      // Telegraf/remote-write scenario: the card's FIRST query lands milliseconds
      // after ingestion starts, before the write is searchable yet, so it settles
      // "done" with NO_SERIES even though the metric is genuinely being written.
      // The user opens the card's Visualize view (a separate pipeline,
      // usePanelDataLoader) which queries fresh and shows the data correctly.
      // Back in Explore, the same window is still active — no setTimeRange, no
      // skipCache — so a naive settled-cache guard would reuse the stale empty
      // preview forever. A settled-EMPTY card instead gets exactly one real
      // re-query on the next revisit.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      await landPreview(grid.requestPreview(card), NO_SERIES);
      expect(grid.previews.value["http_requests_total"].status).toBe("done");
      const hasSamplesIn = (results: any[]) => results.some((r) => r.result.length);
      expect(hasSamplesIn(grid.previews.value["http_requests_total"].results)).toBe(false);

      // Simulate: click into the card's Visualize view, then back to Explore.
      const revisit = grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0); // a real query DID fire
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await revisit;

      expect(hasSamplesIn(grid.previews.value["http_requests_total"].results)).toBe(true);
    });

    it("does not re-query the SAME card a second time if it is still empty", async () => {
      // The recheck is bounded: a metric that is genuinely empty must not turn
      // into a query fired on every single revisit — that is the query storm
      // the settled-cache guard exists to prevent in the first place.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      await landPreview(grid.requestPreview(card), NO_SERIES);
      await landPreview(grid.requestPreview(card), NO_SERIES); // the one bounded recheck, still empty

      const before = inFlight.length;
      await grid.requestPreview(card); // a third revisit
      await flush();
      expect(inFlight.length).toBe(before); // no new query fired
    });

    it("does not repaint a stale empty answer straight from the persisted disk cache either", async () => {
      // The in-memory guard above is not the only place a settled-empty answer
      // gets served without a query — a full remount (page reload, or however
      // Explore↔Visualize actually behaves) starts with NO in-memory `previews`
      // entry at all and paints straight from `restoreFromCache`'s IndexedDB
      // read instead. That path must get the SAME one-time recheck, or a metric
      // that raced ingestion on its very first (persisted) query stays "No
      // Data" across every future page load, not just every revisit.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      // A real query, so `persistToCache` writes a genuine (empty) entry under
      // the exact identity/step this card's variant actually uses — avoids
      // having to duplicate that derivation by hand.
      await landPreview(grid.requestPreview(card), NO_SERIES);
      const [key, , cacheTimeRange] = savePanelCacheMock.mock.calls.at(-1)!;
      getPanelCacheMock.mockResolvedValue({
        key,
        value: { results: [NO_SERIES], sparse: false },
        cacheTimeRange,
      });

      // Simulate a fresh mount: no in-memory preview, only the disk entry.
      delete grid.previews.value["http_requests_total"];

      const revisit = grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0); // a real query DID fire
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await revisit;

      const hasSamplesIn = (results: any[]) => results.some((r) => r.result.length);
      expect(hasSamplesIn(grid.previews.value["http_requests_total"].results)).toBe(true);
    });

    it("keeps the recheck available when it is cancelled before answering", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      await landPreview(grid.requestPreview(card), NO_SERIES);

      const cancelled = grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0);
      grid.cancelPreview(card); // scrolled out of view before the recheck answered
      inFlight.length = 0;
      await cancelled;

      const retry = grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0); // the recheck was not spent
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await retry;

      const hasSamplesIn = (results: any[]) => results.some((r) => r.result.length);
      expect(hasSamplesIn(grid.previews.value["http_requests_total"].results)).toBe(true);
    });

    it("does not let a concurrent disk read paint the stale empty answer over the recheck", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      await landPreview(grid.requestPreview(card), NO_SERIES);
      const [key, , cacheTimeRange] = savePanelCacheMock.mock.calls.at(-1)!;
      getPanelCacheMock.mockResolvedValue({
        key,
        value: { results: [NO_SERIES], sparse: false },
        cacheTimeRange,
      });

      const reloaded = await setup();
      const reloadedCard = cardNamed(reloaded, "http_requests_total");
      inFlight.length = 0;

      // Two requests both waiting on IndexedDB — a double visibility report, or the hide-no-data pre-fetch.
      const first = reloaded.requestPreview(reloadedCard);
      const second = reloaded.requestPreview(reloadedCard);
      await flush();
      expect(reloaded.previews.value["http_requests_total"].status).toBe("loading");
      expect(reloaded.emptyHiddenCount.value).toBe(0); // a hidden card unmounts and cancels the recheck

      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await Promise.all([first, second]);

      const hasSamplesIn = (results: any[]) => results.some((r) => r.result.length);
      expect(hasSamplesIn(reloaded.previews.value["http_requests_total"].results)).toBe(true);
    });

    it("serves a rechecked empty answer from disk after a reload instead of querying again", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");

      await landPreview(grid.requestPreview(card), NO_SERIES);
      await landPreview(grid.requestPreview(card), NO_SERIES); // the recheck, still empty
      const [key, value, cacheTimeRange] = savePanelCacheMock.mock.calls.at(-1)!;
      expect(value.rechecked).toBe(true);

      // A reload: fresh composable, empty in-memory state, only the disk entry.
      getPanelCacheMock.mockResolvedValue({ key, value, cacheTimeRange });
      const reloaded = await setup();
      inFlight.length = 0;
      await reloaded.requestPreview(cardNamed(reloaded, "http_requests_total"));
      await flush();

      expect(inFlight).toHaveLength(0);
      expect(reloaded.previews.value["http_requests_total"].status).toBe("done");
    });
  });

  describe("a refresh cancelled by a card remount still lands", () => {
    it("re-queries on the remount instead of reusing the pre-refresh preview", async () => {
      // Hiding a sibling as no-data reflows the grid, which remounts this card mid-refresh and cancels its query.
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), NO_SERIES);

      const refresh = grid.requestPreview(card, { skipCache: true });
      await flush();
      expect(inFlight.length).toBeGreaterThan(0);
      grid.cancelPreview(card);
      inFlight.length = 0;
      await refresh;
      expect(grid.previews.value["http_requests_total"].pendingRefresh).toBe(true);

      const remount = grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0);
      inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
      await remount;

      const preview = grid.previews.value["http_requests_total"];
      expect(preview.pendingRefresh).toBeUndefined();
      expect(preview.results.some((r: any) => r.result.length)).toBe(true);
    });

    it("still reuses a settled preview when no refresh was cancelled", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);

      await grid.requestPreview(card);
      await flush();
      expect(inFlight).toHaveLength(0);
      expect(grid.previews.value["http_requests_total"].pendingRefresh).toBeUndefined();
    });
  });

  describe("the slice holds still until its emptiness sweep settles (M-1)", () => {
    const shown = (grid: any) => grid.displayed.value.cards.map((c: any) => c.name);
    const answer = (q: { query: string }) =>
      q.query.includes("idle_metric_total") ? NO_SERIES : SERIES;
    const drainBy = async (pick: (q: any) => any) => {
      for (let round = 0; round < 20 && inFlight.length; round++) {
        inFlight.splice(0, inFlight.length).forEach((q) => q.complete(pick(q)));
        await flush();
      }
    };

    const answerFor = async (name: string, result: any) => {
      for (let round = 0; round < 5; round++) {
        const mine = inFlight.filter((q) => q.query.includes(name));
        if (!mine.length) break;
        for (const q of mine) {
          inFlight.splice(inFlight.indexOf(q), 1);
          q.complete(result);
        }
        await flush();
      }
    };
    const startsWith = (list: string[], head: string[]) => head.every((n, i) => list[i] === n);

    it("appends each card once it and every card before it are known, and never moves a drawn one", async () => {
      const grid = await setup();
      const order = grid.pageSlice.value.map((c: any) => c.name);
      expect(order.slice(0, 3)).toEqual([
        "cpu_temperature",
        "http_requests_total",
        "idle_metric_total",
      ]);
      const history: { cards: string[]; slots: number }[] = [];
      const stop = watch(
        () => grid.displayed.value,
        (view) =>
          history.push({
            cards: view.cards.map((c: any) => c.name),
            slots: view.cards.length + view.placeholders,
          }),
        { immediate: true },
      );

      grid.sweepSlice();
      await flush();
      expect(grid.holding.value).toBe(true);
      expect(shown(grid)).toEqual([]);
      expect(grid.displayed.value.placeholders).toBe(order.length);

      // The second card answers first: it waits for the first, so nothing can be drawn ahead of it.
      await answerFor("http_requests_total", SERIES);
      expect(shown(grid)).toEqual([]);

      await answerFor("cpu_temperature", SERIES);
      expect(shown(grid)).toEqual(["cpu_temperature", "http_requests_total"]);
      expect(grid.displayed.value.placeholders).toBe(order.length - 2);

      // An empty card is never drawn; one slot leaves from the end of the grid instead.
      await answerFor("idle_metric_total", NO_SERIES);
      expect(grid.previews.value.idle_metric_total?.status).toBe("done");
      expect(shown(grid).slice(0, 2)).toEqual(["cpu_temperature", "http_requests_total"]);
      expect(shown(grid)).not.toContain("idle_metric_total");
      expect(grid.displayed.value.cards.length + grid.displayed.value.placeholders).toBe(
        order.length - 1,
      );

      await drainBy(answer);
      await flush();
      stop();

      expect(grid.holding.value).toBe(false);
      expect(grid.displayed.value.placeholders).toBe(0);
      expect(shown(grid)).toEqual(grid.pagedCards.value.map((c: any) => c.name));
      expect(shown(grid)).not.toContain("idle_metric_total");
      for (let i = 1; i < history.length; i++) {
        expect(startsWith(history[i].cards, history[i - 1].cards)).toBe(true);
        expect(history[i].slots).toBeLessThanOrEqual(history[i - 1].slots);
      }
    });

    it("draws a new search's already-known card at once, ahead of a placeholder for the unknown one", async () => {
      const grid = await setup();
      await landPreview(grid.requestPreview(cardNamed(grid, "http_requests_total")), SERIES);

      grid.searchTerm.value = "_total";
      await flush();
      expect(grid.pageSlice.value.map((c: any) => c.name)).toEqual([
        "http_requests_total",
        "idle_metric_total",
      ]);
      expect(shown(grid)).toEqual(["http_requests_total"]);
      expect(grid.displayed.value.placeholders).toBe(1);

      grid.sweepSlice();
      await flush();
      await answerFor("idle_metric_total", NO_SERIES);
      await flush();
      expect(shown(grid)).toEqual(["http_requests_total"]);
      expect(grid.displayed.value.placeholders).toBe(0);
      expect(grid.holding.value).toBe(false);
    });

    it("keeps the settled cards (not placeholders) on screen while a window change re-sweeps", async () => {
      const grid = await setup();
      grid.sweepSlice();
      await flush();
      await drainBy(answer);
      const before = shown(grid);
      expect(before.length).toBeGreaterThan(0);

      grid.setTimeRange(
        { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US },
        { keepPreviews: true, windowChanged: true },
      );
      grid.sweepSlice({ skipCache: true });
      await flush();

      expect(grid.holding.value).toBe(true);
      expect(grid.displayed.value.placeholders).toBe(0);
      expect(shown(grid)).toEqual(before);

      await drainBy(answer);
      expect(grid.holding.value).toBe(false);
      expect(shown(grid)).toEqual(before);
    });

    it("holds a drawn card whose new window is empty as a placeholder slot, never as an empty card, until the slice settles (CS10)", async () => {
      const grid = await setup();
      grid.sweepSlice();
      await flush();
      await drainBy(answer);
      const before = shown(grid);
      expect(before[0]).toBe("cpu_temperature");
      expect(grid.displayed.value.emptyHeld.size).toBe(0);

      grid.setTimeRange(
        { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US },
        { keepPreviews: true, windowChanged: true },
      );
      grid.sweepSlice({ skipCache: true });
      await flush();
      await answerFor("cpu_temperature", NO_SERIES);

      expect(grid.holding.value).toBe(true);
      // Its slot stays where it was, so nothing drawn after it moves.
      expect(shown(grid)).toEqual(before);
      expect([...grid.displayed.value.emptyHeld]).toEqual(["cpu_temperature"]);

      await drainBy((q) => (q.query.includes("cpu_temperature") ? NO_SERIES : answer(q)));
      expect(grid.holding.value).toBe(false);
      expect(shown(grid)).not.toContain("cpu_temperature");
      expect(grid.displayed.value.emptyHeld.size).toBe(0);
    });

    it("does not hold with the no-data filter off: the lazy per-card load owns the grid", async () => {
      const grid = await setup();
      grid.hideEmptyPanels.value = false;
      expect(grid.holding.value).toBe(false);
      expect(grid.displayed.value.placeholders).toBe(0);
      expect(shown(grid).length).toBeGreaterThan(0);
    });

    it("ends the hold for a slice card whose sweep request ends without a preview", async () => {
      const grid = await setup();
      grid.sweepSlice();
      await flush();
      // A cancelled request writes no preview; its settled sweep still counts as an answer.
      const card = grid.pageSlice.value.find((c: any) => !c.unsupported)!;
      grid.cancelPreview(card);
      await flush();
      await drainBy(answer);
      expect(grid.holding.value).toBe(false);
    });
  });

  describe("slots left unresolved while the grid is paused", () => {
    it("are swept when the grid is shown again, so the placeholders are not left waiting", async () => {
      const grid = await setup();
      grid.paused.value = true;
      // A filter added from the detail view empties every preview while the grid is off screen.
      grid.invalidateAll();
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 50));
      inFlight.length = 0;
      expect(grid.holding.value).toBe(true);

      grid.paused.value = false;
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 50));
      expect(inFlight.length).toBeGreaterThan(0);
    });
  });

  describe("a kept chart whose new-window request is cancelled (scrolled away)", () => {
    const answer = (q: { query: string }) =>
      q.query.includes("idle_metric_total") ? NO_SERIES : SERIES;
    const drainBy = async (pick: (q: any) => any) => {
      for (let round = 0; round < 20 && inFlight.length; round++) {
        inFlight.splice(0, inFlight.length).forEach((q) => q.complete(pick(q)));
        await flush();
      }
    };

    it("ends the hold and keeps the chart drawn, so the grid is not left loading forever", async () => {
      const grid = await setup();
      grid.sweepSlice();
      await flush();
      await drainBy(answer);
      await flush();
      const before = grid.displayed.value.cards.map((c: any) => c.name);

      grid.setTimeRange(
        { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US },
        { keepPreviews: true, windowChanged: true },
      );
      grid.sweepSlice({ skipCache: true });
      await flush();
      const card = cardNamed(grid, "http_requests_total");
      grid.cancelPreview(card);
      await flush();
      await drainBy(answer);
      await flush();

      const kept = grid.previews.value.http_requests_total;
      expect(kept.status).not.toBe("loading");
      expect(kept.windowStale).toBe(true);
      expect(grid.holding.value).toBe(false);
      expect(grid.displayed.value.cards.map((c: any) => c.name)).toEqual(before);

      // Its next visit asks for the new window instead of reusing the old answer.
      void grid.requestPreview(card);
      await flush();
      expect(inFlight.some((q) => q.query.includes("http_requests_total"))).toBe(true);
    });
  });

  describe("no sequence of range changes, cancels and answers strands a card loading (F1)", () => {
    const H1 = { start_time: NOW_US - HOUR_US, end_time: NOW_US };
    const H6 = { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US };
    const H24 = { start_time: NOW_US - 24 * HOUR_US, end_time: NOW_US };
    const keep = { keepPreviews: true, windowChanged: true };
    const drain = async () => {
      for (let round = 0; round < 20 && inFlight.length; round++) {
        inFlight.splice(0, inFlight.length).forEach((q) => q.complete(SERIES));
        await flush();
      }
    };
    const drawn = async (hideEmpty: boolean) => {
      const grid = await setup();
      grid.hideEmptyPanels.value = hideEmpty;
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);
      return { grid, card };
    };

    it.each([
      ["With data off", false],
      ["With data on", true],
    ])(
      "%s: two range changes before the first lands, then the second request is cancelled",
      async (_label, hideEmpty) => {
        const { grid, card } = await drawn(hideEmpty);
        grid.setTimeRange(H6, keep);
        void grid.requestPreview(card);
        await flush();
        expect(grid.previews.value[card.name].status).toBe("loading");

        grid.setTimeRange(H24, keep);
        expect(grid.previews.value[card.name].status).toBe("done");
        void grid.requestPreview(card);
        await flush();
        grid.cancelPreview(card);
        await flush();

        const kept = grid.previews.value[card.name];
        expect(kept.status).toBe("done");
        expect(kept.windowStale).toBe(true);
        expect(kept.results.length).toBeGreaterThan(0);
        if (hideEmpty) {
          grid.sweepSlice({ skipCache: true });
          await flush();
          grid.cancelPreview(card);
          await drain();
          expect(grid.holding.value).toBe(false);
        }
      },
    );

    it("two range changes, then the second request lands: the chart is current and nothing is stale", async () => {
      const { grid, card } = await drawn(false);
      grid.setTimeRange(H6, keep);
      void grid.requestPreview(card);
      await flush();
      grid.setTimeRange(H24, keep);
      const next = grid.requestPreview(card);
      await landPreview(next, SERIES);

      const preview = grid.previews.value[card.name];
      expect(preview.status).toBe("done");
      expect(preview.windowStale).toBeFalsy();
      expect(inFlight.length).toBe(0);
    });

    it("three range changes in a row, each cancelling the last, then a cancel: still settled", async () => {
      const { grid, card } = await drawn(false);
      for (const range of [H6, H24, H1]) {
        grid.setTimeRange(range, keep);
        void grid.requestPreview(card);
        await flush();
      }
      grid.cancelPreview(card);
      await flush();
      expect(grid.previews.value[card.name].status).toBe("done");
      expect(grid.previews.value[card.name].windowStale).toBe(true);
    });

    it("a range change while a same-window refresh is in flight, then a cancel: settled", async () => {
      const { grid, card } = await drawn(false);
      void grid.requestPreview(card, { skipCache: true });
      await flush();
      expect(grid.previews.value[card.name].status).toBe("loading");

      grid.setTimeRange(H6, keep);
      void grid.requestPreview(card);
      await flush();
      grid.cancelPreview(card);
      await flush();
      expect(grid.previews.value[card.name].status).toBe("done");
    });

    it("a cancelled request whose own snapshot was a chartless loading entry leaves no loading entry behind", async () => {
      const grid = await setup();
      grid.hideEmptyPanels.value = false;
      const card = cardNamed(grid, "http_requests_total");
      void grid.requestPreview(card);
      await flush();
      void grid.requestPreview(card);
      await flush();
      grid.cancelPreview(card);
      await flush();
      await flush();
      expect(grid.previews.value[card.name]?.status).not.toBe("loading");
    });

    it("two refreshes of one chart, then a cancel: the chart is restored settled, not as the first refresh's loading", async () => {
      const { grid, card } = await drawn(false);
      void grid.requestPreview(card, { skipCache: true });
      await flush();
      void grid.requestPreview(card, { skipCache: true });
      await flush();
      grid.cancelPreview(card);
      await flush();
      await flush();
      expect(grid.previews.value[card.name].status).toBe("done");
      expect(grid.previews.value[card.name].results.length).toBeGreaterThan(0);
    });

    it("a settled kept chart answers its next visit for the new window", async () => {
      const { grid, card } = await drawn(false);
      grid.setTimeRange(H6, keep);
      void grid.requestPreview(card);
      await flush();
      grid.setTimeRange(H24, keep);
      inFlight.length = 0;
      await landPreview(grid.requestPreview(card), SERIES);
      expect(grid.previews.value[card.name].windowStale).toBeFalsy();
    });
  });

  describe("a window change keeps each chart until its new window lands (M-2)", () => {
    const OLD = { start_time: NOW_US - HOUR_US, end_time: NOW_US };
    const NEW = { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US };

    it("marks kept charts stale, pinned to the window they describe, until the new answer lands", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);

      grid.setTimeRange(NEW, { keepPreviews: true, windowChanged: true });
      const kept = grid.previews.value[card.name];
      expect(kept.results.length).toBeGreaterThan(0);
      expect(kept.windowStale).toBe(true);
      expect(kept.cachedTimeRange).toEqual(OLD);

      const next = grid.requestPreview(card);
      await flush();
      expect(grid.previews.value[card.name].status).toBe("loading");
      expect(grid.previews.value[card.name].windowStale).toBe(true);
      expect(inFlight.every((q) => q.start === NEW.start_time)).toBe(true);

      await landPreview(next, SERIES);
      expect(grid.previews.value[card.name].windowStale).toBeFalsy();
      expect(grid.previews.value[card.name].cachedTimeRange).toBeNull();
    });

    it("a lazily requested stale card re-queries instead of reusing its old-window answer", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);
      grid.setTimeRange(NEW, { keepPreviews: true, windowChanged: true });

      void grid.requestPreview(card);
      await flush();
      expect(inFlight.length).toBeGreaterThan(0);
    });

    it("a same-window refresh keeps the charts without marking them stale", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);

      grid.setTimeRange({ ...OLD, end_time: OLD.end_time + 5_000_000 }, { keepPreviews: true });
      expect(grid.previews.value[card.name].windowStale).toBeFalsy();
    });

    it("the default range change still wipes, so other callers keep today's behaviour", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);

      grid.setTimeRange(NEW);
      expect(grid.previews.value[card.name]).toBeUndefined();
    });
  });

  describe("a refresh that fails over a kept chart (ruling 18)", () => {
    it("records when it failed and keeps the data age of the chart still shown", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);
      const dataFrom = grid.previews.value[card.name].lastTriggeredAt;

      const refresh = grid.refreshCard(card);
      await flush();
      inFlight
        .splice(0, inFlight.length)
        .forEach((q) => q.fail({ status: 403, message: "Forbidden", code: 403 }));
      await refresh;

      const preview = grid.previews.value[card.name];
      expect(preview.stale).toBe(true);
      expect(preview.failedAt).toEqual(expect.any(Number));
      expect(preview.lastTriggeredAt).toBe(dataFrom);
      expect(preview.results.length).toBeGreaterThan(0);
    });

    it("a window change that fails leaves the kept chart live-looking: no stale-window flag, no hold", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      await landPreview(grid.requestPreview(card), SERIES);
      grid.setTimeRange(
        { start_time: NOW_US - 6 * HOUR_US, end_time: NOW_US },
        { keepPreviews: true, windowChanged: true },
      );

      const sweep = grid.sweepSlice();
      await flush();
      expect(grid.previews.value[card.name].windowStale).toBe(true);
      expect(grid.holding.value).toBe(true);
      for (let round = 0; round < 5 && inFlight.length; round++) {
        inFlight
          .splice(0, inFlight.length)
          .forEach((q) => q.fail({ status: 403, message: "Forbidden", code: 403 }));
        await flush();
      }
      await sweep;

      const preview = grid.previews.value[card.name];
      expect(preview.status).toBe("done");
      expect(preview.windowStale).toBeFalsy();
      expect(preview.stale).toBe(true);
      expect(preview.failedAt).toEqual(expect.any(Number));
      expect(grid.holding.value).toBe(false);
    });

    it("a first load that fails has nothing kept, so it is an error, not a failed refresh", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      const first = grid.requestPreview(card);
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.fail({ status: 400, message: "bad" }));
      await first;

      expect(grid.previews.value[card.name].status).toBe("error");
      expect(grid.previews.value[card.name].failedAt).toBeNull();
    });
  });

  describe("the detail view loads only its own metric's schema (M-5)", () => {
    it("records a successfully loaded metric using its pre-request identity scope", async () => {
      recordMetricVisit.mockClear();
      const scope = { key: "deployment/alice/org1", epoch: 1, org: "org1" };
      captureMetricVisitScope.mockReturnValue(scope);
      const grid = await setup();
      let complete!: (_value: { data: { schema: { name: string }[] } }) => void;
      const schema = vi.fn(
        () =>
          new Promise<{ data: { schema: { name: string }[] } }>((resolve) => {
            complete = resolve;
          }),
      );
      StreamService.schema = schema;
      const pending = grid.ensureStreamSchemas(["http_requests_total"]);
      captureMetricVisitScope.mockReturnValue({
        key: "deployment/bob/org1",
        epoch: 2,
        org: "org1",
      });
      complete({ data: { schema: [{ name: "method" }] } });
      await pending;
      expect(recordMetricVisit).toHaveBeenCalledWith(scope, "metrics", "http_requests_total");
      recordMetricVisit.mockClear();
      schema.mockRejectedValue(new Error("not found"));
      await grid.ensureStreamSchemas(["cpu_temperature"]);
      expect(recordMetricVisit).not.toHaveBeenCalled();
    });
    it("does not record a schema response from an abandoned organization", async () => {
      recordMetricVisit.mockClear();
      const grid = await setup();
      let complete!: (_value: { data: { schema: { name: string }[] } }) => void;
      StreamService.schema = vi.fn(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const pending = grid.ensureStreamSchemas(["http_requests_total"]);
      grid.onOrgChange();
      complete({ data: { schema: [{ name: "method" }] } });
      await pending;
      expect(recordMetricVisit).not.toHaveBeenCalled();
    });

    it("asks each named stream's schema once, merges its labels, and skips the org-wide list", async () => {
      const grid = await setup();
      (StreamService.nameList as any).mockClear();
      const schema = vi.fn().mockResolvedValue({
        data: { schema: [{ name: "method" }, { name: "_timestamp" }, { name: "__name__" }] },
      });
      (StreamService as any).schema = schema;

      await Promise.all([
        grid.ensureStreamSchemas(["http_requests_total", "http_requests_total"]),
        grid.ensureStreamSchemas(["http_requests_total"]),
      ]);

      expect(schema).toHaveBeenCalledTimes(1);
      expect(schema).toHaveBeenCalledWith("org1", "http_requests_total", "metrics");
      expect(grid.labelsByStream.value.http_requests_total).toEqual(["method"]);
      expect(StreamService.nameList).not.toHaveBeenCalled();

      await grid.ensureStreamSchemas(["http_requests_total"]);
      expect(schema).toHaveBeenCalledTimes(1);
    });

    it("does not let a schema request pending for the previous org stand in for the new org's", async () => {
      const grid = await setup();
      let landPrevious!: (value: any) => void;
      const schema = vi
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => (landPrevious = resolve)))
        .mockResolvedValueOnce({ data: { schema: [{ name: "region" }] } });
      (StreamService as any).schema = schema;

      const previous = grid.ensureStreamSchemas(["http_requests_total"]);
      grid.onOrgChange();
      await grid.ensureStreamSchemas(["http_requests_total"]);

      expect(schema).toHaveBeenCalledTimes(2);
      expect(grid.labelsByStream.value.http_requests_total).toEqual(["region"]);

      landPrevious({ data: { schema: [{ name: "method" }] } });
      await previous;
      expect(grid.labelsByStream.value.http_requests_total).toEqual(["region"]);
    });

    it("leaves a stream unknown when its schema request fails, so readers fail open", async () => {
      const grid = await setup();
      (StreamService as any).schema = vi.fn().mockRejectedValue({ response: { status: 403 } });

      await grid.ensureStreamSchemas(["http_requests_total"]);
      expect(grid.labelsByStream.value.http_requests_total).toBeUndefined();
    });
  });

  describe("exemplars on a histogram card", () => {
    const HIST_CARD = "lat_seconds_bucket";

    beforeEach(() => {
      sessionStorage.clear();
    });

    it("draws percentiles as a line while on and returns to heatmap when off, never touching fnOverrides", async () => {
      const grid = await setup();
      const card = cardNamed(grid, HIST_CARD);
      const overridesBefore = localStorage.getItem("o2.metricsExplorer.fnOverrides.default");
      expect(grid.effectiveVariant(card).resolved.variant.id).toBe("heatmap");
      expect(grid.exemplarSwapsVariant(card)).toBe(true);
      expect(grid.exemplarEligible(card)).toBe(true);

      grid.toggleExemplars(card);
      expect(grid.exemplarStateOf(HIST_CARD)?.valueUnit).toBe("seconds");
      const on = grid.effectiveVariant(card).resolved;
      expect(on.variant.id).toBe("percentiles");
      expect(on.chartType).toBe("line");
      expect(grid.exemplarsEnabled(HIST_CARD)).toBe(true);

      grid.toggleExemplars(card);
      expect(grid.effectiveVariant(card).resolved.variant.id).toBe("heatmap");
      expect(grid.overrides.value[HIST_CARD]).toBeUndefined();
      expect(localStorage.getItem("o2.metricsExplorer.fnOverrides.default")).toBe(overridesBefore);
    });

    it("adds the exemplar jobs to the card's keys so scroll-away cancels them", async () => {
      const grid = await setup();
      const card = cardNamed(grid, HIST_CARD);
      expect(grid.exemplarKeysOf(card)).toEqual([]);
      grid.toggleExemplars(card);
      const keys = grid.exemplarKeysOf(card);
      expect(keys).toHaveLength(3);
      expect(keys.every((k: string) => k.startsWith("exemplars|"))).toBe(true);
      grid.toggleExemplars(card);
    });
  });

  describe("the metric detail view", () => {
    it("runs a detail query at DIALOG priority on the card's own step, under its own owner", async () => {
      const grid = await setup();
      const queue = createdQueues.at(-1);
      const run = vi.spyOn(queue, "run");
      const card = cardNamed(grid, "http_requests_total");

      const pending = grid.runDetailQuery("sum(up)", card, new AbortController().signal);
      const call = run.mock.calls.at(-1)!;
      // Same key the card and the ⚙ dialog would use: the step is the card's.
      expect(call[0]).toContain("|sum(up)|");
      expect(call[1]).toBe(PRIORITY.DIALOG);
      const owner = call[3];
      expect(owner).toBeTruthy();
      expect(owner).not.toBe(card.name);

      // The dialog's owner is a different one: closing one never aborts the other.
      grid.runDialogQuery("sum(up)", card).catch(() => {});
      expect(run.mock.calls.at(-1)![3]).not.toBe(owner);

      pending.catch(() => {});
      inFlight.splice(0).forEach((q) => q.complete(SERIES));
    });

    it("streams a detail query under the series cap unless the caller lifts it", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      const maxSeriesOf = () => createPromQLChunkProcessor.mock.calls.at(-1)![0].maxSeries;

      grid.runDetailQuery("sum(capped)", card, new AbortController().signal).catch(() => {});
      await flush();
      expect(maxSeriesOf()).toBe(100);

      grid
        .runDetailQuery("sum(lifted)", card, new AbortController().signal, {
          maxSeries: Infinity,
        })
        .catch(() => {});
      await flush();
      expect(maxSeriesOf()).toBe(Infinity);
      inFlight.splice(0).forEach((q) => q.complete(SERIES));
    });

    it("cancels its own query by the key and owner it ran under when its signal aborts", async () => {
      const grid = await setup();
      const queue = createdQueues.at(-1);
      const run = vi.spyOn(queue, "run");
      const cancel = vi.spyOn(queue, "cancel");
      const card = cardNamed(grid, "http_requests_total");
      const controller = new AbortController();

      const pending = grid.runDetailQuery("sum(up)", card, controller.signal);
      const [key, , , owner] = run.mock.calls.at(-1)!;

      controller.abort();
      expect(cancel).toHaveBeenCalledWith(key, owner);
      await expect(pending).rejects.toSatisfy(isCancelled);
      inFlight.length = 0;
    });

    it("runs a shifted window as its own request, never joining the current window's", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      const { start_time, end_time } = grid.timeRange.value;
      const DAY_US = 86_400_000_000;
      const shifted = { start: start_time - DAY_US, end: end_time - DAY_US };

      grid.runDetailQuery("sum(up)", card, new AbortController().signal).catch(() => {});
      grid
        .runDetailQuery("sum(up)", card, new AbortController().signal, { window: shifted })
        .catch(() => {});
      await flush();

      const requests = inFlight.filter((q) => q.query === "sum(up)");
      expect(requests.map((q) => [q.start, q.end])).toEqual([
        [start_time, end_time],
        [shifted.start, shifted.end],
      ]);
      inFlight.splice(0).forEach((q) => q.complete(SERIES));
    });

    it("runs an instant query at T as its own request, with start and end both T", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      const T = grid.timeRange.value.end_time;

      grid.runDetailQuery("sum(up)", card, new AbortController().signal).catch(() => {});
      grid
        .runDetailQuery("sum(up)", card, new AbortController().signal, { instantAt: T })
        .catch(() => {});
      await flush();

      const requests = inFlight.filter((q) => q.query === "sum(up)");
      expect(requests.map((q) => [q.queryType, q.start, q.end])).toEqual([
        ["range", grid.timeRange.value.start_time, T],
        ["instant", T, T],
      ]);
      inFlight.splice(0).forEach((q) => q.complete(SERIES));
    });

    it("never starts a query whose signal already aborted", async () => {
      const grid = await setup();
      const controller = new AbortController();
      controller.abort();
      await expect(
        grid.runDetailQuery("sum(up)", cardNamed(grid, "http_requests_total"), controller.signal),
      ).rejects.toSatisfy(isCancelled);
      expect(inFlight).toHaveLength(0);
    });

    it("shares one request between two charts of the same query, and one cancelling leaves the other", async () => {
      const grid = await setup();
      const card = cardNamed(grid, "http_requests_total");
      const outcomes: string[] = ["pending", "pending"];
      const controllers = [new AbortController(), new AbortController()];
      controllers.forEach((controller, i) =>
        grid.runDetailQuery("sum(up)", card, controller.signal).then(
          () => (outcomes[i] = "landed"),
          (error: any) => (outcomes[i] = isCancelled(error) ? "cancelled" : "failed"),
        ),
      );
      await flush();
      expect(inFlight.filter((q) => q.query === "sum(up)")).toHaveLength(1);

      // The later joiner: a shared owner would drop the first waiter, not this one.
      controllers[1].abort();
      await flush();
      expect(outcomes).toEqual(["pending", "cancelled"]);

      inFlight.splice(0).forEach((q) => q.complete(SERIES));
      await flush();
      expect(outcomes).toEqual(["landed", "cancelled"]);
    });

    it("exposes what the detail view ranks and filters with", async () => {
      const grid = await setup();
      await grid.ensureSchemas();

      expect(grid.labelsByStream.value).toEqual(expect.any(Object));
      expect(grid.prefixOf("http_requests_total")).toEqual(expect.any(String));
      expect(grid.prefixAssignment.value.groupOf).toBeInstanceOf(Map);
      // The family map: a histogram's members share one family.
      expect(grid.familyOf("lat_seconds_bucket")).toBe(grid.familyOf("lat_seconds_count"));
      expect(grid.familyOf("http_requests_total")).not.toBe(grid.familyOf("lat_seconds_bucket"));
      // A concrete window for the breakdown query, sized like the card's own.
      expect(grid.rateWindowFor(cardNamed(grid, "http_requests_total"))).toMatch(/^\d+[smh]/);
    });
  });

  describe("usage sorts and filters", () => {
    const USAGE = {
      cpu_temperature: { dashboards: 1, alerts: 3, slos: 0, pipelines: 0 },
      http_requests_total: { dashboards: 5, alerts: 0, slos: 1, pipelines: 0 },
      idle_metric_total: { dashboards: 1, alerts: 1, slos: 0, pipelines: 0 },
    };
    const usageMock = () => (metricsService as any).getOrgMetricUsage as ReturnType<typeof vi.fn>;
    const names = (grid: any) => grid.sortedCards.value.map((c: any) => c.name);
    let orgSeq = 0;

    beforeEach(() => {
      // The usage cache lives for the session, so each test gets an org of its own.
      storeState.selectedOrganization = { identifier: `usage-org-${++orgSeq}` };
      usageMock()
        .mockReset()
        .mockResolvedValue({ data: { metrics: USAGE } });
    });
    afterEach(() => {
      storeState.selectedOrganization = { identifier: "org1" };
    });

    it("fetches nothing until a usage sort is picked, then ranks by dashboards with A–Z ties", async () => {
      const grid = await setup();
      await flush();
      expect(usageMock()).not.toHaveBeenCalled();

      grid.sortBy.value = "dashboards";
      await flush();
      expect(usageMock()).toHaveBeenCalledTimes(1);
      expect(usageMock().mock.calls[0][0]).toMatchObject({ org_identifier: `usage-org-${orgSeq}` });
      expect(names(grid).slice(0, 3)).toEqual([
        "http_requests_total",
        "cpu_temperature",
        "idle_metric_total",
      ]);
      expect(grid.usageLoading.value).toBe(false);
    });

    it("ranks by alerts", async () => {
      const grid = await setup();
      grid.sortBy.value = "alerts";
      await flush();
      expect(names(grid).slice(0, 2)).toEqual(["cpu_temperature", "idle_metric_total"]);
    });

    it("filters AND together, and fail open while the scan is in flight", async () => {
      let resolve!: (v: any) => void;
      usageMock().mockReturnValue(new Promise((r) => (resolve = r)));
      const grid = await setup();
      const all = names(grid);

      grid.usageFilters.value = new Set(["dashboards"]);
      await flush();
      expect(grid.usageLoading.value).toBe(true);
      expect(names(grid)).toEqual(all);

      resolve({ data: { metrics: USAGE } });
      await flush();
      expect(grid.usageLoading.value).toBe(false);
      expect(names(grid)).toEqual(["cpu_temperature", "http_requests_total", "idle_metric_total"]);

      grid.usageFilters.value = new Set(["dashboards", "alerts"]);
      expect(names(grid)).toEqual(["cpu_temperature", "idle_metric_total"]);
      grid.usageFilters.value = new Set(["slos"]);
      expect(names(grid)).toEqual(["http_requests_total"]);
      expect(grid.activeFilterCount.value).toBe(1);

      grid.clearFilters();
      expect(grid.usageFilters.value.size).toBe(0);
      expect(names(grid)).toEqual(all);
    });

    it("scans an org once per session, however many grids ask", async () => {
      const first = await setup();
      first.sortBy.value = "dashboards";
      await flush();
      const second = await setup();
      second.usageFilters.value = new Set(["alerts"]);
      await flush();
      expect(usageMock()).toHaveBeenCalledTimes(1);
      expect(names(second)).toEqual(["cpu_temperature", "idle_metric_total"]);
    });

    it("surfaces a failed scan, keeps the A–Z order, and retries without the failure cached", async () => {
      usageMock().mockRejectedValueOnce(new Error("boom"));
      const grid = await setup();
      const all = names(grid);
      grid.sortBy.value = "dashboards";
      await flush();
      expect(grid.usageError.value).toBe(true);
      expect(grid.usageLoading.value).toBe(false);
      expect(names(grid)).toEqual(all);

      await grid.retryUsage();
      expect(usageMock()).toHaveBeenCalledTimes(2);
      expect(grid.usageError.value).toBe(false);
      expect(names(grid)[0]).toBe("http_requests_total");
    });
  });

  describe("searching", () => {
    const stream = (name: string, help: string) => ({
      name,
      stream_type: "metrics",
      metrics_meta: { metric_type: "Gauge", metric_family_name: name, help, unit: "" },
      stats: { doc_num: 100 },
    });
    const names = (grid: any) => grid.sortedCards.value.map((c: any) => c.name);

    it("lists metrics whose name matches before those matching only by help text", async () => {
      getStreamsMock.mockResolvedValue({
        list: [
          stream("aaa_other", "Unrelated gauge"),
          stream("cnpg_blks_read", "Blocks read from disk"),
          stream("cnpg_blks_hit", "Blocks found in cache, not on disk"),
          stream("node_disk_io", "IO time"),
          stream("zz_disk_free", "Free bytes"),
        ],
      });
      const grid = await setup();

      expect(names(grid)).toEqual([
        "aaa_other",
        "cnpg_blks_hit",
        "cnpg_blks_read",
        "node_disk_io",
        "zz_disk_free",
      ]);

      grid.searchTerm.value = "disk";
      expect(names(grid)).toEqual([
        "node_disk_io",
        "zz_disk_free",
        "cnpg_blks_hit",
        "cnpg_blks_read",
      ]);
      expect(grid.pageSlice.value.map((c: any) => c.name)[0]).toBe("node_disk_io");

      grid.sortBy.value = "z-a";
      expect(names(grid)).toEqual([
        "zz_disk_free",
        "node_disk_io",
        "cnpg_blks_read",
        "cnpg_blks_hit",
      ]);

      grid.searchTerm.value = "";
      expect(names(grid)).toEqual([
        "zz_disk_free",
        "node_disk_io",
        "cnpg_blks_read",
        "cnpg_blks_hit",
        "aaa_other",
      ]);
    });

    it("counts every match, not just the loaded page, minus metrics known to be empty", async () => {
      const matching = Array.from({ length: 25 }, (_, i) =>
        stream(`node_disk_${String(i).padStart(2, "0")}`, "Disk stat"),
      );
      getStreamsMock.mockResolvedValue({
        list: [...matching, ...Array.from({ length: 10 }, (_, i) => stream(`cpu_${i}`, "CPU"))],
      });
      const grid = await setup();
      grid.searchTerm.value = "node_disk";

      expect(grid.pagedCards.value).toHaveLength(INITIAL_PAGE_SIZE);
      expect(grid.filteredCards.value).toHaveLength(25);

      await landPreview(grid.requestPreview(grid.pagedCards.value[0]), NO_SERIES);
      expect(grid.filteredCards.value).toHaveLength(24);

      grid.hideEmptyPanels.value = false;
      expect(grid.filteredCards.value).toHaveLength(25);
    });
  });

  describe("facet counts come from one name lookup, not a query per metric", () => {
    const gauge = (name: string) => ({
      name,
      stream_type: "metrics",
      metrics_meta: { metric_type: "Gauge", metric_family_name: name, help: "", unit: "" },
      stats: { doc_num: 100 },
    });
    // A–Z, page one (8) is all of svc0 and the first four of svc1; the rest are never queried.
    const SIZES: Record<string, number> = { svc0: 4, svc1: 6, svc2: 8, svc3: 10, svc4: 12 };
    const names = (prefix: string, n = SIZES[prefix]) =>
      Array.from({ length: n }, (_, i) => `${prefix}_m${i}`);
    const ORG40 = Object.keys(SIZES).flatMap((p) => names(p).map(gauge));

    interface NameCall {
      args: any;
      aborted: boolean;
      resolve: (names: string[]) => void;
      reject: (error: unknown) => void;
    }
    let nameCalls: NameCall[] = [];
    const labelValues = metricsService.labelValues as any;
    const debounce = () => new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 60));
    const counts = (list: any[]) => Object.fromEntries(list.map((f: any) => [f.id, f.count]));
    const order = (list: any[]) => list.map((f: any) => f.id);
    // The prefixes with data in the window, as the backend lists them.
    const WITH_DATA = [
      ...names("svc0"),
      ...names("svc1"),
      ...names("svc3", 2),
      ...names("svc4", 3),
    ];

    beforeEach(() => {
      nameCalls = [];
      labelValues.mockReset();
      labelValues.mockImplementation(
        (args: any) =>
          new Promise((resolve, reject) => {
            const call: NameCall = {
              args,
              aborted: false,
              resolve: (list) => resolve({ data: { status: "success", data: list } }),
              reject,
            };
            args.signal?.addEventListener("abort", () => {
              call.aborted = true;
              reject(Object.assign(new Error("canceled"), { name: "CanceledError" }));
            });
            nameCalls.push(call);
          }),
      );
      getStreamsMock.mockResolvedValue({ list: ORG40 });
    });

    it("asks once, for the window widened by the stats lag, and counts every prefix from the answer", async () => {
      const grid = await setup();
      await debounce();
      expect(nameCalls).toHaveLength(1);
      expect(nameCalls[0].args).toMatchObject({
        org_identifier: "org1",
        label: "__name__",
        start_time: Math.floor((NOW_US - HOUR_US) / 1e6) - 30 * 60,
        end_time: Math.floor(NOW_US / 1e6),
      });

      nameCalls[0].resolve(WITH_DATA);
      await flush();
      expect(grid.countsPending.value).toBe(false);
      expect(counts(grid.prefixFacets.value)).toEqual({
        svc0: 4,
        svc1: 6,
        svc2: 0,
        svc3: 2,
        svc4: 3,
      });
      expect(nameCalls).toHaveLength(1);
      expect(labelValues).toHaveBeenCalledTimes(1);
    });

    it("shows no number while the lookup is in flight, in an order that does not depend on it", async () => {
      const grid = await setup();
      expect(grid.countsPending.value).toBe(true);
      expect(grid.prefixFacets.value.map((f: any) => f.count)).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);
      const pending = order(grid.prefixFacets.value);
      expect(pending).toEqual(["svc4", "svc3", "svc2", "svc1", "svc0"]);

      await debounce();
      expect(grid.countsPending.value).toBe(true);
      await landPreview(grid.requestPreview(cardNamed(grid, "svc0_m0")), SERIES);
      expect(order(grid.prefixFacets.value)).toEqual(pending);
      expect(grid.suffixFacets.value.every((f: any) => f.count === null)).toBe(true);
    });

    it("a failed lookup is an error state, never a zero, and a window change retries", async () => {
      const grid = await setup();
      await debounce();
      nameCalls[0].reject(new Error("502"));
      await flush();
      expect(grid.countsPending.value).toBe(false);
      expect(grid.countsFailed.value).toBe(true);
      expect(grid.prefixFacets.value.map((f: any) => f.count)).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);

      grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US });
      await debounce();
      expect(nameCalls).toHaveLength(2);
      nameCalls[1].resolve(WITH_DATA);
      await flush();
      expect(grid.countsFailed.value).toBe(false);
      expect(counts(grid.prefixFacets.value).svc1).toBe(6);
    });

    it("a window change aborts the lookup in flight and asks once more after the debounce", async () => {
      const grid = await setup();
      await debounce();
      expect(nameCalls).toHaveLength(1);

      grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US });
      grid.setTimeRange({ start_time: NOW_US - 3 * HOUR_US, end_time: NOW_US });
      expect(nameCalls[0].aborted).toBe(true);
      expect(grid.countsPending.value).toBe(true);
      expect(nameCalls).toHaveLength(1);

      await debounce();
      expect(nameCalls).toHaveLength(2);
      expect(nameCalls[1].args.start_time).toBe(Math.floor((NOW_US - 3 * HOUR_US) / 1e6) - 30 * 60);
    });

    it("an org switch aborts the lookup, and the next org's list asks again", async () => {
      const grid = await setup();
      await debounce();
      grid.onOrgChange();
      expect(nameCalls[0].aborted).toBe(true);
      expect(grid.countsPending.value).toBe(true);

      await grid.loadStreams(true);
      await debounce();
      expect(nameCalls).toHaveLength(2);
    });

    it("stopping the grid aborts the lookup in flight", async () => {
      const grid = await setup();
      await debounce();
      activeScopes.splice(0).forEach((scope) => scope.stop());
      expect(nameCalls[0].aborted).toBe(true);
      expect(grid).toBeTruthy();
    });

    it("never asks while All metrics is on, and counts are plain totals", async () => {
      const grid = createGrid(t);
      grid.hideEmptyPanels.value = false;
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await grid.loadStreams();
      await debounce();
      expect(nameCalls).toHaveLength(0);
      expect(grid.countsPending.value).toBe(false);
      expect(counts(grid.prefixFacets.value)).toEqual({
        svc0: 4,
        svc1: 6,
        svc2: 8,
        svc3: 10,
        svc4: 12,
      });
    });

    it("a metric the answer lacks is a settled 0, not an unknown one", async () => {
      const grid = await setup();
      await debounce();
      nameCalls[0].resolve(WITH_DATA);
      await flush();
      const row = grid.prefixFacets.value.find((f: any) => f.id === "svc2");
      expect(row.count).toBe(0);
      expect(grid.countsPending.value).toBe(false);
    });

    it("a sweep that finds a listed metric empty only lowers the count, and a metric the answer lacks never raises it", async () => {
      const grid = await setup();
      // Paused, so the debounced sweep leaves the two cards below to this test.
      grid.paused.value = true;
      await debounce();
      nameCalls[0].resolve(WITH_DATA);
      await flush();

      await landPreview(grid.requestPreview(cardNamed(grid, "svc1_m0")), NO_SERIES);
      expect(counts(grid.prefixFacets.value).svc1).toBe(5);
      await landPreview(grid.requestPreview(cardNamed(grid, "svc2_m0")), SERIES);
      expect(counts(grid.prefixFacets.value).svc2).toBe(0);
    });

    it("a sweep does not ask again, and a manual refresh does", async () => {
      const grid = await setup();
      await debounce();
      nameCalls[0].resolve(WITH_DATA);
      await flush();

      grid.sweepSlice({ skipCache: true });
      await debounce();
      expect(nameCalls).toHaveLength(1);

      grid.refreshFacetCounts();
      await debounce();
      expect(nameCalls).toHaveLength(2);
      // The old answer keeps showing while the refresh is in flight.
      expect(grid.countsPending.value).toBe(false);
      expect(counts(grid.prefixFacets.value).svc1).toBe(6);
    });

    it("auto-refresh ticks never ask again, even as a relative window moves; a manual refresh does, once", async () => {
      const grid = await setup();
      await debounce();
      nameCalls[0].resolve(WITH_DATA);
      await flush();
      grid.setRefreshInterval(5);

      for (let tick = 1; tick <= 4; tick++) {
        // What the explorer's tick does: same window length, end moved on, previews kept.
        grid.setTimeRange(
          { start_time: NOW_US - HOUR_US + tick * 5_000_000, end_time: NOW_US + tick * 5_000_000 },
          { keepPreviews: true },
        );
        grid.sweepSlice();
        await debounce();
        expect(grid.countsPending.value).toBe(false);
        expect(counts(grid.prefixFacets.value).svc1).toBe(6);
      }
      expect(nameCalls).toHaveLength(1);

      grid.refreshFacetCounts();
      await debounce();
      expect(nameCalls).toHaveLength(2);
    });

    it("the same window is answered from memory", async () => {
      const grid = await setup();
      await debounce();
      nameCalls[0].resolve(WITH_DATA);
      await flush();

      grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US });
      grid.setTimeRange({ start_time: NOW_US - HOUR_US, end_time: NOW_US });
      await debounce();
      expect(nameCalls).toHaveLength(1);
      expect(grid.countsPending.value).toBe(false);
      expect(counts(grid.prefixFacets.value).svc1).toBe(6);
    });
  });

  describe("facet counts with data on never count a metric known to have no data (#17163)", () => {
    const gauge = (name: string) => ({
      name,
      stream_type: "metrics",
      metrics_meta: { metric_type: "Gauge", metric_family_name: name, help: "", unit: "" },
      stats: { doc_num: 100 },
    });
    // A–Z, the first page (INITIAL_PAGE_SIZE = 8) is alpha_* + beta_*; delta_*, omega_*, zeta_* and solo sit past it.
    const ORG = [
      ...["a", "b", "c", "d", "e"].map((s) => gauge(`alpha_${s}`)),
      ...["a", "b", "c"].map((s) => gauge(`beta_${s}`)),
      ...["a", "b"].map((s) => gauge(`delta_${s}`)),
      ...["a", "b", "c", "d"].map((s) => gauge(`zeta_${s}`)),
      ...["a", "b"].map((s) => ({
        ...gauge(`omega_${s}_info`),
        metrics_meta: {
          metric_type: "Info",
          metric_family_name: `omega_${s}_info`,
          help: "",
          unit: "",
        },
      })),
      gauge("solo"),
    ];
    const ALL = ORG.map((m) => m.name);
    const without = (prefix: string) => ALL.filter((n) => !n.startsWith(prefix));

    // The grid is paused so the debounced sweep leaves each card to the test that answers it.
    const orgGrid = async (listed: string[] = ALL) => {
      labelValues.mockReset();
      labelValues.mockResolvedValue({ data: { status: "success", data: listed } });
      getStreamsMock.mockResolvedValue({ list: ORG });
      const grid = await setup();
      grid.paused.value = true;
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 60));
      return grid;
    };
    const labelValues = metricsService.labelValues as any;
    const count = (list: any[], id: string) => list.find((f: any) => f.id === id)?.count;
    const answer = async (grid: any, name: string, result: any) => {
      await landPreview(grid.requestPreview(cardNamed(grid, name)), result);
      inFlight.length = 0;
    };

    it("counts every listed metric, queried or not", async () => {
      const grid = await orgGrid();
      expect(grid.pageSlice.value.map((c: any) => c.name)).not.toContain("zeta_a");
      expect(count(grid.prefixFacets.value, "zeta")).toBe(4);
      expect(count(grid.prefixFacets.value, "alpha")).toBe(5);
    });

    it("a prefix none of whose metrics is listed is a plain 0", async () => {
      const grid = await orgGrid(without("zeta"));
      expect(count(grid.prefixFacets.value, "zeta")).toBe(0);
      expect(grid.countsPending.value).toBe(false);
    });

    it("a listed metric whose query settles empty is taken back out", async () => {
      const grid = await orgGrid();
      await answer(grid, "zeta_a", SERIES);
      await answer(grid, "zeta_b", SERIES);
      await answer(grid, "zeta_c", NO_SERIES);
      expect(count(grid.prefixFacets.value, "zeta")).toBe(3);

      for (const s of ["a", "b"]) await answer(grid, `delta_${s}`, NO_SERIES);
      expect(count(grid.prefixFacets.value, "delta")).toBe(0);
    });

    it("a failed query leaves its metric counted, since its card still shows in the grid", async () => {
      const grid = await orgGrid();
      const preview = grid.requestPreview(cardNamed(grid, "delta_a"));
      await flush();
      inFlight.splice(0, inFlight.length).forEach((q) => q.fail({ message: "boom" }));
      await preview.catch(() => {});
      expect(count(grid.prefixFacets.value, "delta")).toBe(2);
    });

    it("a variant a card cannot draw stays counted, since its card still shows in the grid", async () => {
      const grid = await orgGrid();
      grid.setOverride("omega_a_info", { variantId: "series" });
      await grid.requestPreview(cardNamed(grid, "omega_a_info"));
      expect(grid.previews.value["omega_a_info"].status).toBe("unavailable");
      expect(count(grid.prefixFacets.value, "omega")).toBe(2);
    });

    it("an answer served from the panel cache that has samples keeps its metric counted", async () => {
      const first = await orgGrid();
      await answer(first, "zeta_a", SERIES);
      const [key, value, cacheTimeRange] = savePanelCacheMock.mock.calls.at(-1)!;

      getPanelCacheMock.mockResolvedValue({ key, value, cacheTimeRange });
      const reloaded = await orgGrid();
      inFlight.length = 0;
      await reloaded.requestPreview(cardNamed(reloaded, "zeta_a"));
      await flush();
      expect(inFlight).toHaveLength(0);
      expect(reloaded.previews.value["zeta_a"].status).toBe("done");
      expect(count(reloaded.prefixFacets.value, "zeta")).toBe(4);
    });

    it('with "All" on, counts are every eligible metric whatever the lookup says', async () => {
      const grid = await orgGrid(without("zeta"));
      grid.hideEmptyPanels.value = false;
      expect(count(grid.prefixFacets.value, "zeta")).toBe(4);
      expect(count(grid.suffixFacets.value, "d")).toBe(2);
    });

    it("ranks rows by total while counting, then by count once they are known", async () => {
      labelValues.mockReset();
      labelValues.mockReturnValue(new Promise(() => {}));
      getStreamsMock.mockResolvedValue({ list: ORG });
      const grid = await setup();
      const order = () => grid.prefixFacets.value.map((f: any) => f.id);
      expect(order()).toEqual(["alpha", "zeta", "beta", "delta", "omega", "misc"]);
      grid.paused.value = true;

      const settled = await orgGrid(
        without("delta").filter((n) => n !== "zeta_c" && n !== "zeta_d"),
      );
      expect(settled.prefixFacets.value.map((f: any) => [f.id, f.count])).toEqual([
        ["alpha", 5],
        ["beta", 3],
        ["omega", 2],
        ["zeta", 2],
        ["delta", 0],
        ["misc", 1],
      ]);
    });

    it("suffix facets count from the same lookup", async () => {
      const grid = await orgGrid(without("alpha"));
      expect(count(grid.suffixFacets.value, "a")).toBe(3);
      expect(count(grid.suffixFacets.value, "e")).toBe(0);
    });

    it("ticking a prefix pulls its metrics into the swept slice, so its row settles", async () => {
      const grid = await orgGrid();
      grid.selectedPrefixes.value = new Set(["zeta"]);
      grid.paused.value = false;
      await flush();
      expect(grid.pageSlice.value.map((c: any) => c.name)).toEqual([
        "zeta_a",
        "zeta_b",
        "zeta_c",
        "zeta_d",
      ]);
      expect(count(grid.prefixFacets.value, "zeta")).toBe(4);

      // No manual sweep: the debounced slice watch is what queries the ticked prefix.
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 50));
      const asked = new Set<string>();
      for (let round = 0, quiet = 0; round < 50 && quiet < 5; round++) {
        await flush();
        quiet = inFlight.length ? 0 : quiet + 1;
        for (const q of inFlight.splice(0, inFlight.length)) {
          asked.add(q.query.match(/[a-z]+_[a-z]+/)?.[0] ?? q.query);
          q.complete(NO_SERIES);
        }
      }
      expect([...asked].sort()).toEqual(["zeta_a", "zeta_b", "zeta_c", "zeta_d"]);
      expect(count(grid.prefixFacets.value, "zeta")).toBe(0);
    });

    it("a new window forgets the count until its own lookup answers", async () => {
      const grid = await orgGrid();
      expect(count(grid.prefixFacets.value, "zeta")).toBe(4);

      grid.setTimeRange({ start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US });
      expect(grid.countsPending.value).toBe(true);
      expect(count(grid.prefixFacets.value, "zeta")).toBeNull();
    });

    it("an org switch forgets the count", async () => {
      const grid = await orgGrid();
      grid.onOrgChange();
      expect(grid.countsPending.value).toBe(true);
      expect(count(grid.prefixFacets.value, "zeta")).toBeNull();
    });

    it("a window change that keeps charts asks again for its own window", async () => {
      const grid = await orgGrid();
      labelValues.mockClear();
      grid.setTimeRange(
        { start_time: NOW_US - 2 * HOUR_US, end_time: NOW_US },
        { keepPreviews: true, windowChanged: true },
      );
      expect(count(grid.prefixFacets.value, "alpha")).toBeNull();
      await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 60));
      expect(labelValues).toHaveBeenCalledTimes(1);
      expect(count(grid.prefixFacets.value, "alpha")).toBe(5);
    });
  });
});
