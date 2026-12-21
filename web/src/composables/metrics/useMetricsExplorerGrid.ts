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

import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from "vue";
import { type TranslateFn, I18nText } from "@/types/i18n";
import {
  filterGroupsOf,
  hasFilterGroups,
  INVERSE,
  type LabelMatchOp,
} from "@/components/promql/labelBoolean";
import { useStore } from "vuex";
import {
  captureRecentVisitScope,
  recordLoadedStream,
} from "@/components/commandPalette/useRecentlyViewed";
import useStreams from "@/composables/useStreams";
import useHttpStreamingSearch from "@/composables/useStreamingSearch";
import { createPromQLChunkProcessor } from "@/composables/dashboard/promqlChunkProcessor";
import { usePanelCache } from "@/composables/dashboard/usePanelCache";
import { isEqual } from "lodash-es";
import { generateTraceContext } from "@/utils/zincutils";
import { parseSearchError, toSearchErrorObject } from "@/utils/query/searchError";
import StreamService from "@/services/stream";
import metricsService, { type MetricUsageCounts } from "@/services/metrics";
import {
  buildMetricCards,
  labelsOf,
  operandStreamsOf,
  type MetricCard,
  type MetricStream,
} from "@/utils/metrics/metricFamily";
import {
  computePrefixAssignment,
  computeSuffixGroups,
  MISC_GROUP_ID,
  matchesSearch,
  matchesSearchName,
  type PrefixGroup,
  type SuffixGroup,
} from "@/utils/metrics/prefixGrouping";
import {
  buildExportIntervalQuery,
  buildPresenceQuery,
  computeAlignedStepSeconds,
  computeRateWindow,
  computePercentileWindow,
  computeWidenedRateWindows,
  DEFAULT_SCRAPE_INTERVAL_SECONDS,
  EXPORT_INTERVAL_PROBE_WINDOWS,
  MIN_STEP_SECONDS,
  snapExportInterval,
  baseNameOf,
  getMetricDefaults,
  inferUnit,
  isRateBasedKind,
  normalizeDeclaredUnit,
  resolveVariant,
  toO2Unit,
} from "@/utils/metrics/metricDefaults";
import {
  createPreviewQueue,
  isCancelled,
  PreviewCancelledError,
  PRIORITY,
} from "./useMetricsPreviewQueue";
import { useMetricsExplorerExemplars } from "./useMetricsExplorerExemplars";
import { exportIntervalCache } from "./metricExportInterval";
import { useMetricDataNames } from "./useMetricDataNames";

export interface LabelFilter {
  label: I18nText;
  value: string;
  operator?: string;
  /** The OR group; absent means the base list every group is ANDed with. */
  group?: number;
  /** Set on every filter of a negated group. */
  negate?: boolean;
}

/**
 * A filter's identity. NOT its label: a label can carry several matchers
 * (`status=~"5.."` and `status!="503"` are two filters, not one overwriting the
 * other), so the whole triple is what distinguishes one chip from another.
 */
export const labelFilterKey = (filter: LabelFilter): string =>
  // `\u0000` as the separator, written as an ESCAPE and never as a raw byte.
  // A NUL cannot appear inside a label name or a matcher value, so the key is
  // collision-proof in a way a space or a pipe would not be. But a literal NUL in
  // the source makes git classify the whole file as BINARY: no line-by-line diff
  // in review, and some editors refuse to open it at all. Same runtime value,
  // plain-text source.
  `${filter.label}\u0000${filter.operator ?? "="}\u0000${filter.value}${
    filter.group ? `\u0000${filter.group}` : ""
  }`;

export type ExplorerSort = "a-z" | "z-a" | "dashboards" | "alerts";

/** Narrows the grid to metrics that some object of this kind reads. */
export type UsageFilter = "dashboards" | "alerts" | "slos";

/** A facet row: `total` is every metric in it, `count` those with data, or `null` while that is not known. */
export interface FacetTally {
  id: string;
  label: I18nText;
  count: number | null;
  total: number;
}

/** The org's usage counts, fetched at most once per org in a session: a full scan of the org. */
const orgUsageCache = new Map<string, Promise<Record<string, MetricUsageCounts>>>();

/** A query window other than the grid's own, in µs. */
export interface QueryWindow {
  start: number;
  end: number;
}

export type PreviewStatus =
  | "idle"
  | "loading"
  | "done"
  | "error"
  /**
   * The metric is understood, but its effective variant has nothing a card can
   * draw — an info metric's label table renders through a component the card
   * does not use. A STATE, not a silent return: skipping the preview left the
   * card on its loading skeleton forever, which reads as a broken chart.
   */
  | "unavailable";

export interface CardPreview {
  status: PreviewStatus;
  /** One entry per query in the effective variant. */
  results: any[];
  /** A sentence fit to show the user — the envelope is already unwrapped. */
  error: string;
  /** The backend's internal cause. Shown under the message, dimmed. */
  errorDetail?: string;
  /** Correlates with the backend logs; the first thing support asks for. */
  errorTraceId?: string;
  /** The queries that failed. The user never typed them, so only we know them. */
  errorQueries?: string[];
  chartType: string;
  unit: string;
  bucketUnit: string | null;
  /** True when the last refresh failed but a previous result is still shown. */
  stale: boolean;
  /** The first query came back all-NaN; this is the guarded re-query's result. */
  nanGuardApplied: boolean;
  /**
   * The metric HAS samples in the window, but its rate-based default query could
   * not produce a single point from them — `rate()` needs two samples inside its
   * window, and there are not two to be had (a one-off scrape, or a scrape
   * interval longer than the window). Raised only after retrying with widened
   * windows (see `computeWidenedRateWindows`) also produced nothing — or the
   * retries failed, in which case sparse is still the best answer in hand.
   *
   * Emphatically NOT "no data": the card stays visible and says what is actually
   * wrong, instead of being hidden as empty and taking a real, ingested metric
   * out of the UI with it. Survives the persisted cache, because the restore path
   * decides emptiness too. See `buildPresenceQuery`.
   */
  sparse: boolean;
  /**
   * The rate window that actually charted this data, when the standard one
   * could not — the widened-retry rung that succeeded (e.g. "4m"), else `null`.
   *
   * Carried for the drill-in: the editor normally receives `$__rate_interval`
   * and re-derives the window from the org's scrape interval — the very value
   * whose overstatement forced the widening — so it would resolve straight back
   * to the window that just returned nothing. A card that needed widening hands
   * the editor this concrete window instead. Survives the persisted cache for
   * the same reason `nanGuardApplied` does: a restore fires no query, so it has
   * no way to re-learn it.
   */
  widenedRateWindow: string | null;
  /**
   * When the data was actually fetched (ms). Survives the persisted cache, so a
   * card restored from it reports the true age of what it shows — the same
   * contract as a dashboard panel's "Last Refreshed" clock.
   */
  lastTriggeredAt: number | null;
  /** Cached data whose window is a different LENGTH from the selected one. */
  cachedDataDiffersFromTimeRange: boolean;
  /** A refresh of this preview was cancelled before it answered, so the next request must still reach the backend. */
  pendingRefresh?: boolean;
  /**
   * The window this preview's data was FETCHED for (µs), when it came from the
   * persisted cache — `null` on the live path, where the fetched window IS the
   * selected one.
   *
   * The card's x-axis is pinned to this in preference to the selected window, so
   * cached points are drawn against the time they actually describe.
   */
  cachedTimeRange?: { start_time: number; end_time: number } | null;
  /** The function actually in effect — reflects a ⚙ override, not the default. */
  footerLabel: string;
  /** The results describe the window before a range change; dims while the new window loads. */
  windowStale?: boolean;
  /** Epoch ms of the refresh that failed while `stale` keeps the previous result. */
  failedAt?: number | null;
}

export interface FnOverride {
  variantId: string;
  options?: Record<string, any>;
}

/** True when an (unwrapped) response carries at least one sample. */
export function hasSamples(response: any): boolean {
  const series = response?.result ?? [];
  return series.some((s: any) => (s?.values?.length ?? 0) > 0 || s?.value);
}

/**
 * True when a response has samples but every one of them is NaN.
 *
 * NaN is contagious inside an aggregation: a single NaN sample in the input
 * makes the whole of `avg(metric)` NaN, so a populated metric can come back as
 * nothing but NaN. The card would then show a blank chart, or be hidden as "no
 * data", for a metric that genuinely has data — hence the re-query with the NaN
 * guard. Distinct from genuinely empty: no samples at all is NOT all-NaN.
 */
export function isAllNaN(response: any): boolean {
  const series = response?.result ?? [];
  let sawSample = false;
  for (const s of series) {
    for (const [, raw] of s?.values ?? []) {
      sawSample = true;
      if (!Number.isNaN(parseFloat(raw))) return false;
    }
    if (s?.value && !Number.isNaN(parseFloat(s.value[1]))) return false;
  }
  return sawSample;
}

/**
 * Record fields OpenObserve writes alongside the real Prometheus labels. They
 * come back from the labels endpoint but are not user labels.
 */
const INTERNAL_LABEL_FIELDS = new Set([
  "_timestamp",
  "value",
  "exemplars",
  "aggregation_temporality",
  "is_monotonic",
  "start_time",
  "flag",
]);

/**
 * Namespace for the explorer inside the dashboards' IndexedDB panel cache.
 *
 * Dashboards cache each panel's last result under `folderId:dashboardId:panelId`
 * (see usePanelCache) so a revisited panel paints instantly instead of
 * re-querying. The explorer wants exactly that, so it reuses the same store
 * rather than growing a second one: the "folder" is this reserved id, the
 * "dashboard" is the org, and the "panel" is the metric name. It is therefore
 * also cleared by the existing `window._o2_removeDashboardCache()` hook.
 */
const EXPLORER_CACHE_FOLDER = "__metrics_explorer";

/** Rendered previews retained before the least-recent are evicted. */
const PREVIEW_STATE_LIMIT = 300;

/**
 * Page one holds this many cards; "Show more" reveals another increment.
 *
 * This is an upfront query budget: `hideEmptyPanels` defaults on and emptiness
 * is only knowable by asking, so `sweepSlice` queries the WHOLE slice on load —
 * not just what is on screen. Kept small because the backend already times out
 * on heavy metrics and most answers are thrown away (a typical org hides two
 * thirds as empty).
 *
 * 8 is four rows of the 2-up grid — a bit more than a screenful — and divides
 * evenly by both column counts the grid uses (2, and 1 when narrow).
 */
export const INITIAL_PAGE_SIZE = 8;

/**
 * How long the slice must hold still before we query what is in it. Long enough
 * that typing a search does not fire a slice of queries per keystroke, short
 * enough that it feels like part of the same paint.
 */
export const SWEEP_DEBOUNCE_MS = 250;
/**
 * Cards revealed per "Show more" click — three rows of the 2-up grid.
 *
 * Six lands just past the fold, so the click feels like "a bit more" rather than
 * "a whole new page". The button's label is computed from this constant.
 */
export const PAGE_SIZE_INCREMENT = 6;
/**
 * A single "Show more" may pull at most this many budget batches while
 * stepping over no-data cards. A guard, not a target: it stops a long run of
 * empty metrics from walking the whole list in one click. ~8 batches is the
 * same order as a handful of manual clicks, never the query storm an unbounded
 * fill would cost on a sparse org.
 */
export const SHOW_MORE_MAX_BATCHES = 8;

/** Cards are ~40-60 points wide; a coarse step keeps preview responses tiny. */
const PREVIEW_POINTS = 50;
/** Card heatmaps use a coarser step still. */
const HEATMAP_POINTS = 40;

/** The label-values picker fans out over at most this many matching streams. */
const LABEL_VALUE_FANOUT = 10;
const LABEL_VALUE_CAP = 100;

const storageKey = (kind: string, org: string) => `o2.metricsExplorer.${kind}.${org}`;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode / quota. Overrides are a convenience, never a correctness
    // requirement — losing them must not break the grid.
  }
}

/** PromQL reads an absent label as "", so a matcher that passes "" never needs the label. */
function passesAbsent(op: LabelMatchOp, value: string): boolean {
  if (op === "=") return value === "";
  if (op === "!=") return value !== "";
  try {
    return new RegExp(`^(?:${value})$`).test("") === (op === "=~");
  } catch {
    return false;
  }
}

/** A kept chart with nothing in flight behind it is settled; with no chart there is nothing to keep. */
function settledSnapshot(preview: CardPreview): CardPreview | null {
  return preview.results.length ? { ...preview, status: "done" } : null;
}

export function useMetricsExplorerGrid(t: TranslateFn) {
  const store = useStore();
  const { getStreams } = useStreams(t);
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } =
    useHttpStreamingSearch();

  const org = computed(() => store.state.selectedOrganization?.identifier ?? "");

  /* ---------------------------------------------------------------- state */

  const loading = ref(false);
  const loadError = ref("");
  const loadDenied = ref(false);
  const streams = shallowRef<MetricStream[]>([]);
  const cards = shallowRef<MetricCard[]>([]);

  const searchTerm = ref("");
  const selectedPrefixes = ref<Set<string>>(new Set());
  const selectedSuffixes = ref<Set<string>>(new Set());
  const selectedTypes = ref<Set<string>>(new Set());
  const labelFilters = ref<LabelFilter[]>([]);
  const sortBy = ref<ExplorerSort>("a-z");
  const usageFilters = ref<Set<UsageFilter>>(new Set());
  const viewMode = ref<"grid" | "rows">("grid");
  /**
   * The rail is exactly three filter panels. `""` means every panel is closed —
   * clicking the active rail icon toggles its panel shut.
   */
  const activeRail = ref<"" | "prefix" | "suffix" | "type">("prefix");

  /**
   * Narrows the grid to pinned metrics. Not one of the three selector panels —
   * it is a view toggle that composes with whatever filters are active.
   */
  const showFavoritesOnly = ref(false);

  /**
   * The grid is not on screen (e.g. the page is in Visualize mode). While paused,
   * slice changes do NOT sweep: there is no visible grid to fill, and re-querying
   * every card for a hidden view is pure waste. The caller sets this from its mode.
   */
  const paused = ref(false);

  /**
   * Drop cards whose query came back with no samples. On by default: a grid of
   * hatched "No data" placeholders is noise, and most orgs carry a long tail of
   * metrics that are registered but never written to.
   *
   * Necessarily a POST-query filter — emptiness is not knowable from the stream
   * list, only from the response. So an empty card is fetched, then removed. A
   * card that has not been queried yet (below the fold) is never hidden, since
   * we cannot yet know it is empty.
   */
  const hideEmptyPanels = ref(true);

  /** Microseconds, as the Prometheus services expect. */
  const timeRange = ref<{ start_time: number; end_time: number }>({
    start_time: 0,
    end_time: 0,
  });
  const refreshIntervalSec = ref(0);

  const dataNames = useMetricDataNames({
    org,
    range: () => timeRange.value,
    enabled: () => hideEmptyPanels.value,
  });

  const previews = ref<Record<string, CardPreview>>({});
  const queue = createPreviewQueue();

  /**
   * Bounds the rendered-preview map.
   *
   * Each entry holds a full result set, and browsing a 3,000-metric org would
   * otherwise retain one per card visited for the life of the page. Evicting the
   * least-recently-requested is safe: the response itself stays in the queue's
   * LRU cache, so a card scrolled back into view re-renders from cache rather
   * than re-querying. The cap sits far above the ~20 cards on screen, so a
   * visible card is never the eviction target.
   */
  let previewOrder: string[] = [];

  const rememberPreview = (name: string) => {
    previewOrder = previewOrder.filter((n) => n !== name);
    previewOrder.push(name);
    while (previewOrder.length > PREVIEW_STATE_LIMIT) {
      const oldest = previewOrder.shift();
      if (oldest && oldest !== name) delete previews.value[oldest];
    }
  };

  /* ------------------------------------------------- local (per-browser) */

  const overrides = ref<Record<string, FnOverride>>({});

  // The scratchpad's pinned metrics — a persisted (localStorage, org-keyed)
  // working set of hand-picked metrics. `toggleFavorite` is its writer, and the
  // Workspace tab shows exactly this set (via showFavoritesOnly).
  const favorites = ref<string[]>([]);

  const loadLocalState = () => {
    const id = org.value;
    if (!id) return;
    overrides.value = readJson(storageKey("fnOverrides", id), {});
    favorites.value = readJson<string[]>(storageKey("favorites", id), []);
  };

  /** Entries for since-deleted metrics are dropped once the list is known. */
  const pruneLocalState = () => {
    const known = new Set(cards.value.map((c) => c.name));
    const id = org.value;

    const keptFavorites = favorites.value.filter((n) => known.has(n));
    if (keptFavorites.length !== favorites.value.length) {
      favorites.value = keptFavorites;
      writeJson(storageKey("favorites", id), keptFavorites);
    }

    const keptOverrides: Record<string, FnOverride> = {};
    for (const [name, ov] of Object.entries(overrides.value)) {
      if (known.has(name)) keptOverrides[name] = ov;
    }
    if (Object.keys(keptOverrides).length !== Object.keys(overrides.value).length) {
      overrides.value = keptOverrides;
      writeJson(storageKey("fnOverrides", id), keptOverrides);
    }
  };

  const toggleFavorite = (name: string) => {
    const next = favorites.value.includes(name)
      ? favorites.value.filter((n) => n !== name)
      : [...favorites.value, name];
    favorites.value = next;
    writeJson(storageKey("favorites", org.value), next);
  };

  const setOverride = (name: string, override: FnOverride | null) => {
    // The keys of the override we are REPLACING, captured before the write.
    // `previewKeysOf` derives them from `overrides.value`, so asking after the
    // assignment returns the keys of the new query — which nothing is running
    // yet. The superseded request would then keep its slot, and its result
    // would still land: `requestPreview` is sitting in `await runQueries(...)`
    // on it and writes the OLD variant's results, chartType and footer label
    // into the card when it resolves. It usually resolves last, too, because
    // the new query is typically a cache hit — the ⚙ dialog's own tile just ran
    // it — so the card would flash the new function and then revert to the old.
    const supersededKeys = previewKeysOfName(name);

    const next = { ...overrides.value };
    if (override) next[name] = override;
    else delete next[name];
    overrides.value = next;
    writeJson(storageKey("fnOverrides", org.value), next);

    // The cache is keyed on the generated query string, which the override
    // changes — so simply re-running the card picks up the new query.
    invalidatePreview(name, supersededKeys);
  };

  /* --------------------------------------------------------- stream load */

  /**
   * Bumped on every org switch. Every async load captures it and drops its result
   * if it changed while the request was in flight.
   *
   * Without this, a slow response from the PREVIOUS org installs its cards after
   * the switch: the grid then shows the old org's metrics, queries those names
   * against the new org, and writes the answers into the new org's cache. The
   * requests are indistinguishable once they land — only the generation says which
   * org asked.
   */
  let orgGeneration = 0;

  const loadStreams = async (force = false) => {
    const generation = orgGeneration;
    const requestedOrg = org.value;
    loading.value = true;
    loadError.value = "";
    loadDenied.value = false;
    try {
      const response = (await getStreams("metrics", false, false, force)) as {
        list?: MetricStream[];
      };
      if (generation !== orgGeneration || requestedOrg !== org.value) return;

      streams.value = response?.list ?? [];
      cards.value = buildMetricCards(streams.value);
      loadLocalState();
      pruneLocalState();
      // Not awaited: the counts follow the first paint and never gate it.
      dataNames.schedule();
    } catch (error: any) {
      if (generation !== orgGeneration || requestedOrg !== org.value) return;
      if (error?.response?.status === 403) loadDenied.value = true;
      else
        loadError.value =
          error?.response?.data?.message ?? error?.message ?? t("metrics.failedToLoadMetrics");
      streams.value = [];
      cards.value = [];
    } finally {
      if (generation === orgGeneration) loading.value = false;
    }
  };

  /* ------------------------------------------------- deferred schema load */

  /**
   * Label membership is not free: the bulk stream list forces `fetchSchema=false`
   * and the backend then omits field lists. So the first filter interaction —
   * never the landing path — pays for one `fetchSchema=true` load, cached for the
   * session.
   */
  const schemaLoading = ref(false);
  const schemaLoaded = ref(false);
  const labelsByStream = shallowRef<Record<string, string[]>>({});

  /**
   * The load currently in flight, so a second caller AWAITS it instead of
   * returning early — callers like `loadLabelValues` read `labelsByStream`
   * immediately after awaiting, so an early return would hand them an empty map.
   */
  let schemaInFlight: Promise<boolean> | null = null;

  /** Resolves `false` when the load failed; it is then not marked loaded, so the next call tries again. */
  const ensureSchemas = (): Promise<boolean> => {
    if (schemaLoaded.value) return Promise.resolve(true);
    if (schemaInFlight) return schemaInFlight;
    // Self-comparing clear: an org switch nulls the slot and a new load may
    // claim it before THIS one settles — its finally must not evict the
    // successor.
    const self: Promise<boolean> = doEnsureSchemas().finally(() => {
      if (schemaInFlight === self) schemaInFlight = null;
    });
    schemaInFlight = self;
    return self;
  };

  const doEnsureSchemas = async (): Promise<boolean> => {
    const generation = orgGeneration;
    schemaLoading.value = true;
    try {
      // Called directly: useStreams cannot request schemas on a bulk fetch.
      const response = await StreamService.nameList(org.value, "metrics", true);
      // The org may have changed while this was in flight; its cards are not ours.
      if (generation !== orgGeneration) return false;
      const list = (response?.data?.list ?? []) as MetricStream[];

      // An empty list is not an answer, it is a failure that did not throw — and
      // rebuilding the cards from it would replace a working grid with nothing,
      // on a path the user only reached by touching a filter. The `catch` below
      // cannot help here because nothing was thrown. Keep the cards we have; the
      // filter then fails open (see `isLabelEligible`), which is the same
      // outcome as a rejected request.
      if (!list.length) return false;

      cards.value = buildMetricCards(list);
      const map: Record<string, string[]> = {};
      for (const card of cards.value) {
        if (card.labels) map[card.name] = card.labels;
      }
      labelsByStream.value = map;
      schemaLoaded.value = true;
      return true;
    } catch {
      // Fail open: without membership data every card stays eligible. The chips
      // still work; we just cannot narrow the grid.
      return false;
    } finally {
      if (generation === orgGeneration) schemaLoading.value = false;
    }
  };

  const streamSchemaInFlight = new Map<string, Promise<void>>();

  /** One stream's labels from its own schema; a failure leaves it unknown, so readers fail open. */
  const loadStreamSchema = (name: string): Promise<void> => {
    const generation = orgGeneration;
    const recentScope = captureRecentVisitScope();
    // Keyed by org generation: a request still pending for the previous org must not stand in for this one.
    const key = `${generation}:${name}`;
    const pending = streamSchemaInFlight.get(key);
    if (pending) return pending;
    const request = StreamService.schema(org.value, name, "metrics")
      .then((response: any) => {
        if (generation !== orgGeneration) return;
        const labels = labelsOf({ ...(response?.data ?? {}), name } as MetricStream);
        if (labels) labelsByStream.value = { ...labelsByStream.value, [name]: labels };
        recordLoadedStream(recentScope, "metrics", name);
      })
      .catch(() => undefined)
      .finally(() => {
        if (streamSchemaInFlight.get(key) === request) streamSchemaInFlight.delete(key);
      });
    streamSchemaInFlight.set(key, request);
    return request;
  };

  /** Labels for just these streams, without the org-wide schema sweep `ensureSchemas` runs. */
  const ensureStreamSchemas = async (names: string[]): Promise<void> => {
    const recentScope = captureRecentVisitScope();
    const uniqueNames = [...new Set(names)];
    for (const name of uniqueNames) {
      if (
        labelsByStream.value[name] ||
        (schemaLoaded.value && cards.value.some((card) => card.name === name))
      )
        recordLoadedStream(recentScope, "metrics", name);
    }
    if (schemaLoaded.value) return;
    const missing = uniqueNames.filter((name) => !labelsByStream.value[name]);
    await Promise.all(missing.map(loadStreamSchema));
  };

  /* ------------------------------------------------------------ filtering */

  /**
   * Do we KNOW the label membership — not "did we finish trying to find out".
   * `schemaLoaded` is set even when the load FAILS, so it cannot answer this:
   * without membership data we cannot prove a card ineligible, so we do not
   * claim it is (fail open).
   *
   * A `computed`, NOT an `Object.keys` call inside `isLabelEligible`: that runs
   * once per card across five separate passes, so materialising a 3,000-element
   * key array in it cost ~90ms per keystroke on a large org. `labelsByStream` is
   * a shallowRef, so this recomputes only when the map is actually replaced.
   */
  const membershipKnown = computed(() => Object.keys(labelsByStream.value).length > 0);

  /**
   * A card is eligible for a label filter only when EVERY stream its effective
   * variant reads carries that label.
   *
   * The PromQL engine silently ignores a matcher on a stream that lacks the
   * label (`apply_matchers` in src/promql/src/utils.rs), so an ineligible
   * card would quietly render unfiltered data. Narrowing the grid — rather than
   * charting a lie — is what makes the chips safe.
   */
  const isLabelEligible = (card: MetricCard): boolean => labelFit(card).eligible;

  /** The base filters this card's streams lack a label of; OR groups run as written, so never listed. */
  const inapplicableLabelFilters = (card: MetricCard): LabelFilter[] => labelFit(card).inapplicable;

  /** A stream with no known schema cannot be proven to carry the label. */
  const carriedBy = (streams: string[], filter: LabelFilter): boolean =>
    streams.every((stream) => {
      const labels = labelsByStream.value[stream];
      return !!labels && labels.includes(filter.label);
    });

  /** Built once per filter change; `labelFit` runs for every card on every grid pass. */
  const labelGroups = computed(() =>
    hasFilterGroups(labelFilters.value)
      ? filterGroupsOf(labelFilters.value).map(({ negate, members }) => ({
          negate,
          members: members.map((filter) => {
            const op = (filter.operator ?? "=") as LabelMatchOp;
            return { filter, absentOk: passesAbsent(negate ? INVERSE[op] : op, filter.value) };
          }),
        }))
      : null,
  );

  const labelFit = (card: MetricCard): { eligible: boolean; inapplicable: LabelFilter[] } => {
    if (labelFilters.value.length === 0 || !membershipKnown.value) {
      return { eligible: true, inapplicable: [] };
    }

    // The streams the EFFECTIVE variant reads — not the card kind's default ones.
    // A ⚙ override changes the operands: a histogram switched to "Rate of count"
    // queries `X_count`, not `X_bucket`. Checking the default operands would clear
    // a card whose real query reads a stream that does not carry the label — and
    // the PromQL engine silently IGNORES a matcher on a stream that lacks it, so
    // the card would chart unfiltered data under an active filter chip. That is
    // the exact lie this whole eligibility rule exists to prevent.
    const operands = operandStreamsOfVariant(card);
    const missing = labelFilters.value.filter((filter) => !carriedBy(operands, filter));
    const groups = labelGroups.value;
    if (!groups) return { eligible: missing.length === 0, inapplicable: missing };
    // Grid narrowing only: the query keeps every group, since a negated or empty-matching one still matches here.
    const baseMissing = missing.filter((f) => (f.group ?? 0) <= 0);
    const fits = ({ filter, absentOk }: { filter: LabelFilter; absentOk: boolean }) =>
      absentOk || carriedBy(operands, filter);
    // A negated group pushes down to one branch per inverted member, so any one fitting suffices.
    const someGroupFits = groups.some(({ negate, members }) =>
      negate ? members.some(fits) : members.every(fits),
    );
    return { eligible: !baseMissing.length && someGroupFits, inapplicable: baseMissing };
  };

  /**
   * Every stream the card's EFFECTIVE variant actually queries.
   *
   * `operandStreamsOf` answers this for a card's DEFAULT variant. Once a ⚙
   * override is in play the query can read entirely different streams, so the
   * operands are read off the resolved builder state — the only thing that knows
   * what will really be sent.
   */
  const operandStreamsOfVariant = (card: MetricCard): string[] => {
    const override = overrides.value[card.name];
    if (!override) return operandStreamsOf(card);

    const { resolved } = effectiveVariant(card);
    const streamsRead = (resolved?.queries ?? [])
      .map((q: any) => q.builder?.metric)
      .filter(Boolean) as string[];

    // A variant with no builder state (the mean pair divides two vectors) cannot
    // report its operands this way; fall back to the card-kind answer, which for
    // that kind is already both streams.
    return streamsRead.length ? [...new Set(streamsRead)] : operandStreamsOf(card);
  };

  /**
   * Metrics whose completed query carried no samples.
   *
   * Maintained incrementally rather than derived from `previews`. Deriving it
   * would make it — and therefore `passesExcept`, `filteredCards`, `sortedCards`
   * and all three facet computeds — a dependency of every preview response, so a
   * 60-card first screen would re-filter AND re-sort all 3,000+ cards sixty
   * times over.
   */
  const emptyMetrics = ref<Set<string>>(new Set());
  /** Slice cards whose sweep request has settled in this window, preview or not. */
  const sweptNames = ref<Set<string>>(new Set());

  /**
   * Metrics whose settled-empty preview has already spent its one bounded
   * re-query on revisit (see `requestPreview`). Without this, a metric whose
   * first query raced ingestion and landed empty would fire a real query on
   * EVERY future revisit forever — the very query storm the settled-cache
   * guard exists to prevent — instead of getting exactly one extra chance.
   */
  const emptyRecheckedCards = ref<Set<string>>(new Set());

  /**
   * Bumped every time the previews map is emptied wholesale — an org switch, a
   * time-range change, any invalidation.
   *
   * `requestPreview` holds a reference to the preview it is REPLACING (`existing`)
   * so a cancelled request can put the old chart back rather than leaving the card
   * wedged on a skeleton. But a bulk clear is exactly what cancels those requests:
   * `invalidateAll` empties the map and then aborts everything in flight, so each
   * abort ran the restore and wrote its stale preview straight back into the map
   * that had just been emptied. Switching org resurrected the previous org's
   * charts; widening the time range put the old window's data back on screen.
   *
   * So a write is only allowed if the map has not been reset out from under it.
   */
  let previewsEpoch = 0;

  const markEmptiness = (name: string, isEmpty: boolean) => {
    if (emptyMetrics.value.has(name) === isEmpty) return;
    const next = new Set(emptyMetrics.value);
    if (isEmpty) next.add(name);
    else next.delete(name);
    emptyMetrics.value = next;
  };

  const markRechecked = (name: string, spent: boolean) => {
    if (emptyRecheckedCards.value.has(name) === spent) return;
    const next = new Set(emptyRecheckedCards.value);
    if (spent) next.add(name);
    else next.delete(name);
    emptyRecheckedCards.value = next;
  };

  /** `null` until the org's usage has loaded; only a usage sort or filter asks for it. */
  const metricUsage = shallowRef<Record<string, MetricUsageCounts> | null>(null);
  const usageLoading = ref(false);
  const usageError = ref(false);
  const needsUsage = computed(
    () => sortBy.value === "dashboards" || sortBy.value === "alerts" || usageFilters.value.size > 0,
  );

  const loadUsage = async () => {
    const orgId = org.value;
    if (!orgId) return;
    let request = orgUsageCache.get(orgId);
    if (!request) {
      request = metricsService
        .getOrgMetricUsage({ org_identifier: orgId })
        .then((res) => res.data?.metrics ?? {});
      orgUsageCache.set(orgId, request);
    }
    usageLoading.value = true;
    usageError.value = false;
    try {
      const usage = await request;
      if (org.value === orgId) metricUsage.value = usage;
    } catch {
      // Not cached, so a retry scans again.
      orgUsageCache.delete(orgId);
      if (org.value === orgId) usageError.value = true;
    } finally {
      if (org.value === orgId) usageLoading.value = false;
    }
  };

  watch(
    [needsUsage, org],
    ([needed], [, previousOrg]) => {
      if (org.value !== previousOrg) {
        metricUsage.value = null;
        usageLoading.value = false;
        usageError.value = false;
      }
      if (needed && !metricUsage.value) loadUsage();
    },
    { immediate: true },
  );

  /** Fails open until usage has loaded, so a pending or failed scan never empties the grid. */
  const passesUsage = (card: MetricCard): boolean => {
    if (!usageFilters.value.size || !metricUsage.value) return true;
    const counts = metricUsage.value[card.name];
    return !!counts && [...usageFilters.value].every((kind) => counts[kind] > 0);
  };

  /** Everything except one facet — for that facet's "how many more" counts. */
  const passesExcept = (card: MetricCard, except: string): boolean => {
    if (except !== "search" && !matchesSearch(card.name, card.help, searchTerm.value)) return false;
    const applyFacets = !showFavoritesOnly.value;
    if (
      applyFacets &&
      except !== "type" &&
      selectedTypes.value.size > 0 &&
      !selectedTypes.value.has(card.typeFilterBucket)
    )
      return false;
    if (
      applyFacets &&
      except !== "prefix" &&
      selectedPrefixes.value.size > 0 &&
      !selectedPrefixes.value.has(prefixOf(card.name))
    )
      return false;
    if (
      applyFacets &&
      except !== "suffix" &&
      selectedSuffixes.value.size > 0 &&
      !selectedSuffixes.value.has(suffixOf(card.name))
    )
      return false;
    if (except !== "label" && !isLabelEligible(card)) return false;
    // The Workspace tab (showFavoritesOnly) narrows to the scratchpad's pins.
    if (showFavoritesOnly.value && !favorites.value.includes(card.name)) return false;
    if (except !== "empty" && hideEmptyPanels.value && emptyMetrics.value.has(card.name))
      return false;
    if (!passesUsage(card)) return false;
    return true;
  };

  /**
   * How many cards the no-data filter is actually withholding *right now*.
   *
   * Counted against the other active filters, not across the whole org — a
   * global count would claim results are hidden from a search that none of them
   * matched anyway, and would light up the "Show no-data panels" escape button
   * when it cannot help.
   */
  const emptyHiddenCount = computed(() => {
    if (!hideEmptyPanels.value || emptyMetrics.value.size === 0) return 0;
    return cards.value.filter(
      (card) => emptyMetrics.value.has(card.name) && passesExcept(card, "empty"),
    ).length;
  });

  // Derived once per stream list, not per card test. The assignment comes from
  // the grouping module itself — re-deriving it here would let the rail's facet
  // counts drift out of step with what the grid actually filters.
  const prefixAssignment = computed(() =>
    computePrefixAssignment(
      cards.value.map((c) => c.name),
      t,
    ),
  );

  const prefixOf = (name: string) => prefixAssignment.value.groupOf.get(name) ?? MISC_GROUP_ID;
  const suffixOf = (name: string) => {
    const parts = name.split("_");
    return parts.length > 1 ? parts[parts.length - 1] : "";
  };

  const sortCards = (list: MetricCard[]): MetricCard[] => {
    const out = [...list];
    out.sort((a, b) => a.name.localeCompare(b.name));
    if (sortBy.value === "z-a") out.reverse();
    const kind = sortBy.value;
    if ((kind === "dashboards" || kind === "alerts") && metricUsage.value) {
      const usage = metricUsage.value;
      // Stable over the A–Z order above, so equally used metrics stay alphabetical.
      out.sort((a, b) => (usage[b.name]?.[kind] ?? 0) - (usage[a.name]?.[kind] ?? 0));
    }
    const query = searchTerm.value;
    if (!query) return out;
    // Stable, so each group keeps the order chosen above; help-only hits otherwise fill page one.
    const nameHits = new Set(
      out.filter((c) => matchesSearchName(c.name, query)).map((c) => c.name),
    );
    out.sort((a, b) => Number(nameHits.has(b.name)) - Number(nameHits.has(a.name)));
    return out;
  };

  /**
   * Every card the filters allow, EXCLUDING the no-data filter — the list the page
   * budget is taken from.
   *
   * This is the distinction that stops a query storm. Hiding no-data cards is a
   * POST-query filter: a card has to be queried before we know it is empty. If the
   * page slice were taken from the already-hidden list, then every card removed as
   * empty would pull a fresh one into the window, which would query, which might
   * also be empty... On a sparse org that cascade walks the entire metric list —
   * a "30 card" page quietly firing a thousand queries, which is precisely the
   * cost the page size exists to bound.
   *
   * So the budget is counted BEFORE the no-data filter and the hiding happens
   * WITHIN the slice: at most `pageSize` cards are ever rendered, and hiding
   * empties shrinks the visible grid rather than refilling it. "Show more" is how
   * the user asks to spend more, and its look-ahead is the only thing that queries
   * past the slice, in bounded batches; it also runs once per page generation
   * when a page resolves to nothing visible.
   */
  const sortedCandidates = computed(() =>
    sortCards(cards.value.filter((card) => passesExcept(card, "empty"))),
  );

  // A reload rebuilds every card, so array identity changes even when the list itself did not.
  const candidatesKey = computed(() => sortedCandidates.value.map((card) => card.name).join("\n"));

  const isHiddenAsEmpty = (card: MetricCard) =>
    hideEmptyPanels.value && emptyMetrics.value.has(card.name);

  /** Everything the filters allow, no-data filter included. Counts only. */
  const filteredCards = computed(() =>
    sortedCandidates.value.filter((card) => !isHiddenAsEmpty(card)),
  );

  const sortedCards = computed(() => filteredCards.value);

  /**
   * Facet counts answer "how many more would this add", so each is recomputed
   * against every OTHER active filter.
   */
  const prefixEligible = computed(() => cards.value.filter((c) => passesExcept(c, "prefix")));
  const suffixEligible = computed(() => cards.value.filter((c) => passesExcept(c, "suffix")));

  // With "With data" on, no count shows until the name lookup answers: unknown is never a zero.
  const countsState = computed<"pending" | "failed" | "ready">(() => {
    if (!hideEmptyPanels.value) return "ready";
    const state = dataNames.status.value;
    return state === "ready" || state === "failed" ? state : "pending";
  });
  const countsPending = computed(() => countsState.value === "pending");
  const countsFailed = computed(() => countsState.value === "failed");

  const tallyFacet = (eligible: MetricCard[], groupOf: (name: string) => string) => {
    const listed = hideEmptyPanels.value ? dataNames.names.value : null;
    const counts = new Map<string, { count: number; total: number }>();
    for (const card of eligible) {
      const id = groupOf(card.name);
      const entry = counts.get(id) ?? { count: 0, total: 0 };
      entry.total++;
      if (!listed || listed.has(card.name)) entry.count++;
      counts.set(id, entry);
    }
    return counts;
  };

  const facetRow = <G extends { id: string; label: I18nText }>(
    group: G,
    tally: { count: number; total: number } | undefined,
  ) => ({
    ...group,
    count: countsState.value === "ready" ? (tally?.count ?? 0) : null,
    total: tally?.total ?? 0,
  });

  // Rank by total until counts are known, so rows hold still while they load; then by count.
  const facetOrder = (a: FacetTally, b: FacetTally): number =>
    (b.count ?? b.total) - (a.count ?? a.total) || a.label.localeCompare(b.label);

  const prefixFacets = computed<(Omit<PrefixGroup, "count"> & FacetTally)[]>(() => {
    const counts = tallyFacet(prefixEligible.value, prefixOf);
    return prefixAssignment.value.groups
      .map((g) => facetRow(g, counts.get(g.id)))
      .sort((a, b) =>
        a.id === MISC_GROUP_ID ? 1 : b.id === MISC_GROUP_ID ? -1 : facetOrder(a, b),
      );
  });

  const suffixFacets = computed<(Omit<SuffixGroup, "count"> & FacetTally)[]>(() => {
    const eligible = suffixEligible.value;
    const counts = tallyFacet(eligible, suffixOf);
    return computeSuffixGroups(eligible.map((c) => c.name))
      .map((g) => facetRow(g, counts.get(g.id)))
      .sort(facetOrder);
  });

  const typeFacets = computed(() => {
    const eligible = cards.value.filter((c) => passesExcept(c, "type"));
    const counts = new Map<string, number>();
    for (const card of eligible) {
      counts.set(card.typeFilterBucket, (counts.get(card.typeFilterBucket) ?? 0) + 1);
    }
    return ["counter", "gauge", "histogram", "summary", "other"].map((id) => ({
      id,
      count: counts.get(id) ?? 0,
    }));
  });

  /* ---------------------------------------------------------- pagination */

  const pageSize = ref(INITIAL_PAGE_SIZE);

  /**
   * The page's committed query budget: at most `pageSize` cards, chosen BEFORE the
   * no-data filter. Nothing outside it is rendered; only a "Show more" look-ahead
   * queries past it, in bounded batches, before committing a larger slice.
   */
  const pageSlice = computed(() => sortedCandidates.value.slice(0, pageSize.value));

  /** The slice actually rendered. Colour index is position in this same order. */
  const pagedCards = computed(() => pageSlice.value.filter((card) => !isHiddenAsEmpty(card)));

  /** Emptiness is known: the card has an answer for this window, or its sweep ended without one. */
  const isResolved = (card: MetricCard): boolean => {
    if (card.unsupported) return true;
    const preview = previews.value[card.name];
    if (!preview) return sweptNames.value.has(card.name);
    if (preview.status === "loading") return false;
    // A kept chart whose new-window request was cancelled waits for its next visit, not the grid.
    return !preview.windowStale || sweptNames.value.has(card.name);
  };

  /** The slice's emptiness sweep has not settled, so the count waits and unknown slots stay placeholders (M-1). */
  const holding = computed(
    () => hideEmptyPanels.value && pageSlice.value.some((card) => !isResolved(card)),
  );

  const namesOf = (list: MetricCard[]) => list.map((card) => card.name);
  const startsWith = (list: string[], head: string[]) =>
    head.length <= list.length && head.every((name, i) => list[i] === name);

  /** The slice's cards with data, in order, up to the first card whose emptiness is still unknown. */
  const knownPrefix = computed(() => {
    const names: string[] = [];
    for (const card of pageSlice.value) {
      if (!isResolved(card)) break;
      if (!isHiddenAsEmpty(card)) names.push(card.name);
    }
    return names;
  });

  const gridView = shallowRef<{
    slice: string[];
    filtered: boolean;
    shown: string[];
    placeholders: number;
  }>({ slice: [], filtered: false, shown: [], placeholders: 0 });
  // Pre-flush, not sync: a preview write and its emptiness mark land in the same tick and must be read together.
  watch(
    [holding, pagedCards, knownPrefix, hideEmptyPanels],
    () => {
      const slice = namesOf(pageSlice.value);
      const filtered = hideEmptyPanels.value;
      if (!holding.value) {
        gridView.value = { slice, filtered, shown: namesOf(pagedCards.value), placeholders: 0 };
        return;
      }
      const previous = gridView.value;
      const sameSearch =
        previous.filtered && previous.slice.length > 0 && startsWith(slice, previous.slice);
      const prefix = knownPrefix.value;
      // Within a search the grid only appends, so a drawn card never moves or leaves (M-1).
      const shown = !sameSearch || startsWith(prefix, previous.shown) ? prefix : previous.shown;
      const placeholders = Math.max(0, pagedCards.value.length - shown.length);
      gridView.value = { slice, filtered, shown, placeholders };
    },
    { immediate: true },
  );

  /** What the grid draws: the cards known in order, then same-size placeholders for the slots still unknown. */
  const displayed = computed<{
    cards: MetricCard[];
    placeholders: number;
    /** Drawn cards whose new answer is empty: each keeps its slot as a placeholder until the slice settles. */
    emptyHeld: Set<string>;
  }>(() => {
    if (!holding.value) return { cards: pagedCards.value, placeholders: 0, emptyHeld: new Set() };
    const byName = new Map(pageSlice.value.map((card) => [card.name, card]));
    const view = gridView.value;
    const cards = view.shown.map((name) => byName.get(name)).filter((c): c is MetricCard => !!c);
    return {
      cards,
      placeholders: view.placeholders,
      // Empty cards are never shown with "With data" on, and a drawn slot never closes up mid-search (M-1).
      emptyHeld: new Set(namesOf(cards.filter(isHiddenAsEmpty))),
    };
  });

  const hasMore = computed(() => sortedCandidates.value.length > pageSize.value);
  const remainingCount = computed(() =>
    Math.max(0, sortedCandidates.value.length - pageSize.value),
  );

  /** True while a "Show more" click is resolving; drives the button's spinner. */
  const showingMore = ref(false);

  // Bumped whenever the look-ahead is owed again (page reset, new window, filter off), so an older walk never commits.
  let pageGeneration = 0;
  // Generation whose look-ahead walk committed: one walk per generation, then only Show more.
  let autoAdvancedFor: number | null = null;

  /**
   * Reveal one more page.
   *
   * With no-data panels hidden, the budget is spent on candidates BEFORE they
   * are known to be empty, so a fixed +12 bump can land entirely on rows that
   * are then hidden — the grid does not grow and the click looks dead. So when
   * the filter is on, look ahead: query candidate batches until enough with-data
   * cards are found (or SHOW_MORE_MAX_BATCHES caps the walk), and only THEN
   * commit the budget. One commit per click — committing per batch made the
   * grid grow in visible steps, and rendering cards before their emptiness was
   * known made the count tick back down as they resolved. The auto-advance below
   * calls this too, at most once per page generation.
   */
  const showMore = async () => {
    if (!hideEmptyPanels.value) {
      pageSize.value += PAGE_SIZE_INCREMENT;
      return;
    }
    if (showingMore.value) return;
    showingMore.value = true;
    try {
      const cands = sortedCandidates.value;
      const generation = pageGeneration;
      // A reload or usage re-sort changes the list without a page reset, and `cursor` indexes the old one.
      const key = candidatesKey.value;
      // Paused means nobody is looking; the auto-advance re-runs the walk on unpause if it is still owed.
      const abandoned = () =>
        pageGeneration !== generation || candidatesKey.value !== key || paused.value;
      let cursor = pageSize.value;
      let revealed = 0;
      let batches = 0;
      while (
        batches < SHOW_MORE_MAX_BATCHES &&
        cursor < cands.length &&
        revealed < PAGE_SIZE_INCREMENT
      ) {
        if (abandoned()) return;
        const next = Math.min(cands.length, cursor + PAGE_SIZE_INCREMENT);
        await Promise.all(
          cands
            .slice(cursor, next)
            .map((card) => requestPreview(card, { priority: PRIORITY.PREFETCH }).catch(() => {})),
        );
        revealed += cands.slice(cursor, next).filter((c) => !emptyMetrics.value.has(c.name)).length;
        cursor = next;
        batches++;
      }
      // The list changed while we were querying (filter edit, org switch) — the
      // reset watcher already chose the right page size for the new list.
      if (abandoned()) return;
      pageSize.value = cursor;
      autoAdvancedFor = generation;
    } finally {
      showingMore.value = false;
    }
  };

  /**
   * Any change to what the list contains starts over at page one — otherwise a
   * user who paged deep into one filter would land mid-list on the next.
   */
  watch(
    [
      searchTerm,
      selectedPrefixes,
      selectedSuffixes,
      selectedTypes,
      labelFilters,
      sortBy,
      usageFilters,
      showFavoritesOnly,
    ],
    () => {
      pageGeneration++;
      pageSize.value = INITIAL_PAGE_SIZE;
    },
    { deep: true },
  );

  watch(hideEmptyPanels, (on) => {
    // Turning it back on then finds this generation unwalked, so the same list earns a fresh auto-advance.
    if (!on) {
      pageGeneration++;
      dataNames.cancel();
    } else if (cards.value.length) dataNames.schedule();
  });

  // After the page-one reset (watchers flush in creation order); `showingMore` re-runs it so an aborted walk is retried.
  watch([pagedCards, pageSlice, hasMore, hideEmptyPanels, paused, showingMore], () => {
    if (!hideEmptyPanels.value || paused.value || showingMore.value) return;
    if (!hasMore.value || !pageSlice.value.length || pagedCards.value.length) return;
    if (autoAdvancedFor === pageGeneration) return;
    void showMore();
  });

  const clearFilters = () => {
    searchTerm.value = "";
    selectedPrefixes.value = new Set();
    selectedSuffixes.value = new Set();
    selectedTypes.value = new Set();
    labelFilters.value = [];
    usageFilters.value = new Set();
    // Otherwise unpinning your last favorite while this is on strands you on an
    // empty grid with no visible way out.
    showFavoritesOnly.value = false;
  };

  const activeFilterCount = computed(
    () =>
      selectedPrefixes.value.size +
      selectedSuffixes.value.size +
      selectedTypes.value.size +
      labelFilters.value.length +
      usageFilters.value.size +
      (searchTerm.value ? 1 : 0) +
      (showFavoritesOnly.value ? 1 : 0),
  );

  /* -------------------------------------------------------- query context */

  const streamNameSet = computed(() => new Set(streams.value.map((s) => s.name)));

  const rangeSeconds = computed(() =>
    Math.max(0, (timeRange.value.end_time - timeRange.value.start_time) / 1_000_000),
  );

  /**
   * The org's scrape interval — the SAME field the panel substitution resolves
   * `$__rate_interval` against (usePanelVariableSubstitution).
   *
   * The rate window is `max(step + scrape, 4 * scrape)`. One source of truth, so
   * a card charts a metric with the same smoothing as the panel you land on when
   * you click it, rather than two places that disagree.
   */
  const scrapeIntervalSeconds = computed(
    () =>
      store.state.organizationData?.organizationSettings?.scrape_interval ??
      DEFAULT_SCRAPE_INTERVAL_SECONDS,
  );

  const streamByName = computed(() => new Map(streams.value.map((s) => [s.name, s])));

  /**
   * How many points a card's preview asks for. Heatmaps are coarser.
   *
   * EVERY derivation must go through this. The rate window is computed from the
   * point count, and above ~2h of range the 4x-scrape floor stops dominating, so
   * 40 points and 50 points produce genuinely different queries (at 6h, `[10m]`
   * against `[8m12s]`). A caller using a different point count would generate a
   * query the card, editor and dialog tile could not share via the cache.
   */
  const pointsFor = (card: MetricCard) =>
    card.chartType === "heatmap" ? HEATMAP_POINTS : PREVIEW_POINTS;

  /** Intervals measured by this grid; reactive per key, so a landing measurement re-renders only its cards. */
  const measuredIntervals = reactive(new Map<string, number>());

  /** Keyed on the stream the card's default query reads: a histogram card's own name holds no samples. */
  const exportIntervalKey = (card: MetricCard) =>
    `${org.value}|${operandStreamsOf(card)[0] ?? card.name}`;

  /** The interval a card's step aligns to: measured when known, else the org's scrape interval, so the first query already fits it. */
  const exportIntervalFor = (card: MetricCard): number => {
    const key = exportIntervalKey(card);
    return (
      measuredIntervals.get(key) || exportIntervalCache.peek(key) || scrapeIntervalSeconds.value
    );
  };

  /** A card's step: from the range, aligned to the metric's export interval once known. */
  const stepFor = (card: MetricCard, points = pointsFor(card)) =>
    computeAlignedStepSeconds(rangeSeconds.value, points, exportIntervalFor(card));

  const exemplars = useMetricsExplorerExemplars({
    queue,
    org,
    timeRange,
    queriesOf: (card) =>
      ((effectiveVariant(card as MetricCard).resolved?.queries ?? []) as any[]).map((q) => ({
        expr: q.expr,
        legend: q.legendTemplate && !q.legendTemplate.includes("{") ? q.legendTemplate : undefined,
      })),
    stepOf: (card) => stepFor(card as MetricCard),
    valueUnitOf: (card) => {
      const model = card as MetricCard;
      const bucketUnit = effectiveVariant(model).defaults?.bucketUnit;
      return toO2Unit(
        bucketUnit ??
          normalizeDeclaredUnit(model.declaredUnit) ??
          inferUnit(baseNameOf(model.name)),
      );
    },
  });

  /** A heatmap card draws its percentiles variant while exemplars are on. */
  const exemplarSwapsVariant = (card: MetricCard): boolean =>
    effectiveVariant(card, pointsFor(card), { ignoreExemplars: true }).resolved?.variant?.id ===
    "heatmap";

  const exemplarEligible = (card: MetricCard): boolean => {
    if (card.unsupported || previews.value[card.name]?.status === "error") return false;
    if (exemplarSwapsVariant(card)) return true;
    return effectiveVariant(card).resolved?.chartType === "line";
  };

  /** Flips one card's exemplars; a heatmap card re-runs its preview as percentiles. */
  const toggleExemplars = (card: MetricCard) => {
    const swaps = exemplarSwapsVariant(card);
    const ownKeys = new Set(exemplars.exemplarKeysOf(card));
    // Captured before the flip: afterwards previewKeysOf names the other variant's queries.
    const supersededKeys = swaps ? previewKeysOf(card).filter((k) => !ownKeys.has(k)) : [];
    exemplars.toggle(card);
    if (swaps) {
      for (const key of supersededKeys) queue.cancel(key, card.name);
      delete previews.value[card.name];
      void requestPreview(card);
    }
  };

  /**
   * Everything a resolved variant depends on. When this changes, every memo is
   * stale; while it holds, a card's variant cannot change.
   */
  const variantEpoch = computed(() =>
    JSON.stringify([
      // `org` and the stream list belong here as much as the filters do: another
      // org can carry the same NUMBER of metrics, and a memo keyed only on the
      // count would then answer for the wrong one.
      org.value,
      streams.value.length,
      schemaLoaded.value,
      labelFilters.value,
      overrides.value,
      rangeSeconds.value,
      scrapeIntervalSeconds.value,
    ]),
  );

  /**
   * Bounded, for the same reason `previews` is: each entry holds a metric's
   * whole rule set (every variant, expression and operation chain), and an
   * unbounded memo would retain one for every card visited while browsing a
   * 3,000-metric org. The cap sits far above the ~15 cards on screen (and the
   * handful of extra keys `previewKeysOf` adds per card), so a visible card is
   * never the eviction target.
   */
  const VARIANT_CACHE_LIMIT = 400;
  const variantCache = new Map<string, { defaults: any; resolved: any }>();
  let cachedEpoch: string | null = null;

  /**
   * The effective variant for a card: the user's persisted ⚙ override when it
   * still resolves, else the rule-set default.
   *
   * Memoized because it is not cheap and it is on the render path: the template
   * asks every visible card for its queries on every re-render, and a preview
   * landing on any card in a row re-renders that row. Each call was scanning the
   * whole stream list and rebuilding the metric's entire rule set — on a
   * 3,000-metric org, thousands of elements walked to answer a question whose
   * answer had not changed. `previewKeysOf` calls it twice more per card.
   *
   * The memo also stabilises the identity of the returned `queries` array, which
   * is what stops the card's `:queries` prop from looking new on every render.
   */
  const effectiveVariant = (
    card: MetricCard,
    points = pointsFor(card),
    opts?: {
      applyNanGuard?: boolean;
      rateWindow?: string;
      percentileWindow?: string;
      ignoreExemplars?: boolean;
    },
  ) => {
    const epoch = variantEpoch.value;
    if (epoch !== cachedEpoch) {
      variantCache.clear();
      cachedEpoch = epoch;
    }
    const exemplarsOn = !opts?.ignoreExemplars && exemplars.enabled(card.name);
    const interval = exportIntervalFor(card);
    const cacheKey = `${card.name}|${points}|${opts?.applyNanGuard ? 1 : 0}|${opts?.rateWindow ?? ""}|${opts?.percentileWindow ?? ""}|${exemplarsOn ? 1 : 0}|${interval}`;
    const hit = variantCache.get(cacheKey);
    if (hit) return hit;

    const family = streamByName.value.get(card.name);
    const defaults = getMetricDefaults(
      card.name,
      family?.metrics_meta?.metric_type,
      // The DECLARED unit the family join resolved — NOT `undefined`, and not the
      // canonical `card.unit`. Passing `undefined` made the preview re-derive the
      // unit from the metric NAME alone, so an OTLP `Cel`, or a byte counter whose
      // name carries no unit segment, silently degraded to "numbers" / "count/s".
      // The card reads `preview.unit` in preference to `card.unit`, so this is the
      // value the user actually sees. (Handing back `card.unit` would be worse than
      // nothing: it is already canonical — and, for a counter, already RATED — so
      // it would either miss the alias table or re-rate a rated unit.)
      card.declaredUnit,
      {
        streamNames: streamNameSet.value,
        familyType: card.familyType,
        filters: labelFilters.value,
        // A concrete window by default — the explorer executes its own previews
        // and nothing substitutes variables for them. The handoff asks for
        // `$__rate_interval` instead, because a PANEL resolves that itself.
        rateWindow:
          opts?.rateWindow ??
          computeRateWindow(rangeSeconds.value, points, scrapeIntervalSeconds.value, interval),
        // Wider than the rate window on purpose — a quantile needs samples, not
        // just two points. See `computePercentileWindow`.
        percentileWindow:
          opts?.percentileWindow ??
          computePercentileWindow(
            rangeSeconds.value,
            points,
            scrapeIntervalSeconds.value,
            interval,
          ),
        labels: card.labels ?? labelsByStream.value[card.name],
        applyNanGuard: opts?.applyNanGuard,
      },
    );
    // The card's unit already came from the family-joined rule-set pass; keep it
    // rather than re-deriving from a sub-stream's fallback metadata.
    const override = overrides.value[card.name];
    let resolved = resolveVariant(
      defaults,
      override?.variantId ?? defaults.variants[0]?.id,
      override?.options,
    );
    // Exemplars draw on a line chart, so a heatmap card shows its percentiles while they are on; the ⚙ override is never rewritten.
    if (exemplarsOn && resolved?.variant?.id === "heatmap") {
      resolved = resolveVariant(defaults, "percentiles", undefined) ?? resolved;
    }

    const result = { defaults, resolved };
    variantCache.set(cacheKey, result);
    while (variantCache.size > VARIANT_CACHE_LIMIT) {
      // Map preserves insertion order, so the first key is the oldest.
      const oldest = variantCache.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === cacheKey) break;
      variantCache.delete(oldest);
    }
    return result;
  };

  /* ------------------------------------------------------------- previews */

  const previewCacheKey = (query: string, step: number, window?: QueryWindow, instant = false) =>
    `${org.value}|${query}|${window?.start ?? timeRange.value.start_time}|${window?.end ?? timeRange.value.end_time}|${step}${instant ? "|instant" : ""}`;

  /**
   * Drops a card's rendered preview and abandons whatever it still has running.
   *
   * The queue is keyed on the generated query string, never on the card name, so
   * cancellation must go through the card's query keys.
   *
   * @param alsoCancel keys the card occupied under a state it has since left.
   *   `previewKeysOf` can only describe the CURRENT state, so a caller that
   *   changes what the card queries (see `setOverride`) has to hand over the
   *   keys of the state it is leaving, or that request is never cancelled.
   */
  const invalidatePreview = (name: string, alsoCancel: string[] = []) => {
    const card = cards.value.find((c) => c.name === name);
    const keys = new Set([...alsoCancel, ...(card ? previewKeysOf(card) : [])]);
    for (const key of keys) queue.cancel(key, name);
    delete previews.value[name];
  };

  /**
   * Runs one PromQL query over the streaming endpoint, the same path the
   * dashboards use (`use_streaming=true`).
   *
   * Chunks arrive as `promql_response` events and are merged by the shared
   * chunk processor, which accumulates into the `{ resultType, result }` shape
   * the chart converters already consume — so nothing downstream changes.
   *
   * Cancellation goes through the stream's trace id rather than an HTTP abort:
   * the queue's AbortSignal is what the grid already fires on scroll-away,
   * filter change and refresh, so it is bridged to `cancelStreamQueryBasedOnRequestId`.
   */
  const streamQuery = (
    query: string,
    step: number,
    signal: AbortSignal,
    seriesLimit?: number,
    window?: QueryWindow,
    queryType: "range" | "instant" = "range",
  ) =>
    new Promise<any>((resolve, reject) => {
      const { traceId } = generateTraceContext();
      const maxSeries = seriesLimit ?? store.state?.zoConfig?.max_dashboard_series ?? 100;
      const chunkProcessor = createPromQLChunkProcessor({
        maxSeries,
        enableLogging: false,
      });

      let accumulated: any = null;
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        fn();
      };

      function onAbort() {
        cancelStreamQueryBasedOnRequestId({
          trace_id: traceId,
          org_id: org.value,
        });
        finish(() => {
          const error = new Error(`stream cancelled: ${traceId}`);
          error.name = "AbortError";
          reject(error);
        });
      }

      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort);

      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            query,
            start_time: window?.start ?? timeRange.value.start_time,
            end_time: window?.end ?? timeRange.value.end_time,
            step: `${step}s`,
            query_type: queryType,
          },
          type: "promql",
          traceId,
          org_id: org.value,
        },
        {
          data: (_payload: any, res: any) => {
            if (res?.type !== "promql_response") return;
            accumulated = chunkProcessor.processChunk(accumulated, res?.content?.results);
          },
          error: (_payload: any, err: any) => {
            // Parsed HERE, not in the catch upstream: rejecting with a plain
            // Error would throw away the payload's code and trace id, leaving
            // only a message string to re-derive them from.
            const parsed = parseSearchError(err);
            // The stream's own trace id, when the payload did not carry one.
            finish(() =>
              reject(
                toSearchErrorObject({
                  ...parsed,
                  traceId: parsed.traceId ?? traceId,
                }),
              ),
            );
          },
          complete: () => finish(() => resolve(accumulated ?? { result: [] })),
          reset: () => {},
        },
      );
    });

  /**
   * Runs one variant's queries through the scheduler, owned by `owner`.
   *
   * The owner is what makes cancellation safe: two cards can generate the same
   * PromQL (an ExponentialHistogram `X_bucket` fallback and its `X_count`
   * sibling both emit `sum(rate(X_count[W]))`), so they share one request. Only
   * the owner that asked for it may drop it.
   */
  const runQueries = (
    queries: any[],
    step: number,
    owner: string,
    priority: number = PRIORITY.VISIBLE,
    refresh = false,
  ) =>
    Promise.all(
      queries.map((q: any) =>
        queue.run(
          previewCacheKey(q.expr, step),
          priority,
          (signal) => streamQuery(q.expr, step, signal),
          // `refresh` makes "skip the cache" mean it all the way down. The
          // persisted panel cache is only half of what answers a card; the
          // queue's own LRU is the other half, and it holds the very result the
          // refresh is trying to replace.
          { owner, refresh },
        ),
      ),
    );

  /**
   * Does the metric carry ANY sample in the window, whatever its card's
   * aggregation made of them?
   *
   * Asked only when a RATE-BASED card came back with nothing. An empty `avg()` is
   * proof the metric is empty; an empty `rate()` is not — `rate()` needs two
   * samples inside its window to compute a delta, so a metric scraped once, or
   * scraped less often than the window is wide, yields nothing from a query whose
   * data is sitting right there in the range. Hiding that card as "no data" is
   * how a fully-ingested Prometheus histogram ends up rendering no card at all
   * (its base is a metadata-only phantom, and `_bucket`/`_sum`/`_count` are each
   * rate-based), which puts real data beyond reach of the UI.
   *
   * Probes the streams the EFFECTIVE variant reads, not the card's own name: a
   * mean pair divides `X_sum` by `X_count`, and an ExponentialHistogram card
   * reads `X_count` rather than itself. Those are the streams whose samples the
   * empty result is a statement about.
   *
   * Costs one extra query per empty rate card, and only for cards the stream list
   * already says have been written to — so the long tail of registered-but-empty
   * metrics the "With data" filter exists to hide is still answered for free, from
   * `doc_num`, and never probed.
   */
  const hasSamplesInWindow = async (
    card: MetricCard,
    step: number,
    opts?: { skipCache?: boolean; priority?: number },
  ): Promise<boolean> => {
    const probes = operandStreamsOfVariant(card).map((stream) => ({
      expr: buildPresenceQuery(stream, labelFilters.value),
    }));
    if (!probes.length) return false;

    try {
      const probed = await runQueries(
        probes,
        step,
        card.name,
        opts?.priority ?? PRIORITY.VISIBLE,
        !!opts?.skipCache,
      );
      return probed.some(hasSamples);
    } catch {
      // A probe that failed proves nothing either way. Fall back to what the
      // card's own query said, which is the behaviour without this check at all.
      return false;
    }
  };

  const probeWindow = (): QueryWindow => ({
    start: timeRange.value.end_time,
    end: timeRange.value.end_time,
  });
  const probeKey = (expr: string) => previewCacheKey(expr, MIN_STEP_SECONDS, probeWindow(), true);
  const probeKeysOf = (card: MetricCard) =>
    EXPORT_INTERVAL_PROBE_WINDOWS.map((s) =>
      probeKey(buildExportIntervalQuery(operandStreamsOf(card)[0] ?? card.name, s)),
    );

  /** The stream's export interval, from the most samples one series holds at the window's end. */
  const measureExportInterval = async (stream: string, owner: string): Promise<number | null> => {
    for (const windowSeconds of EXPORT_INTERVAL_PROBE_WINDOWS) {
      const expr = buildExportIntervalQuery(stream, windowSeconds);
      const window = probeWindow();
      let response: any;
      try {
        response = await queue.run(
          probeKey(expr),
          PRIORITY.BACKGROUND,
          (signal) => streamQuery(expr, MIN_STEP_SECONDS, signal, 1, window, "instant"),
          { owner, cache: false },
        );
      } catch (error) {
        // Only a cancel stays uncached: the next request measures again.
        if (isCancelled(error)) throw error;
        return null;
      }
      const series = response?.result?.[0];
      const count = Number((series?.value ?? series?.values?.at(-1))?.[1]);
      const interval = snapExportInterval(windowSeconds, count);
      if (interval !== null) return interval;
    }
    return null;
  };

  /** The step each card's last request charted at. */
  const previewSteps = new Map<string, number>();

  /** Cards with a realign request in flight, so a landing result cannot queue another. */
  const realigning = new Set<string>();

  /** A settled card asks again, keeping its chart up, only when the measured interval does not divide the step it ran. */
  const realignIfStale = (card: MetricCard) => {
    const used = previewSteps.get(card.name);
    if (!used || previews.value[card.name]?.status !== "done") return;
    const measured = measuredIntervals.get(exportIntervalKey(card));
    if (!measured || used % measured === 0) return;
    // An interval wider than the range leaves the step unaligned, and asking again would only repeat it.
    if (stepFor(card) === used || realigning.has(card.name)) return;
    realigning.add(card.name);
    void requestPreview(card, { realign: true }).finally(() => realigning.delete(card.name));
  };

  /** Measures an on-screen card's export interval once its chart has landed, behind every preview in the queue. */
  const ensureExportInterval = (card: MetricCard, priority: number) => {
    // A prefetched card is not on screen, and one still loading must chart before it is measured.
    if (priority === PRIORITY.PREFETCH || previews.value[card.name]?.status !== "done") return;
    // A never-written metric has no cadence to find, and the long tail of them would each cost two probes.
    if (!card.hasData) return;
    const key = exportIntervalKey(card);
    const stream = operandStreamsOf(card)[0] ?? card.name;
    const epoch = previewsEpoch;
    exportIntervalCache
      .detect(key, () => measureExportInterval(stream, card.name))
      .then((interval) => {
        if (epoch !== previewsEpoch) return;
        measuredIntervals.set(key, interval ?? 0);
        realignIfStale(card);
      })
      .catch(() => {
        // Cancelled with the state that asked; that card keeps its unaligned step.
      });
  };

  /* -------------------------------------------------- persistent card cache */

  const cacheFor = (card: MetricCard) =>
    usePanelCache(EXPLORER_CACHE_FOLDER, org.value, card.name, org.value);

  /**
   * What the cached result is a result OF. A mismatch means re-query.
   *
   * The generated query strings already fold in the label filters, the ⚙
   * override and the rate window, so they are the whole identity — there is no
   * separate variables/schema object to compare, as there is for a dashboard
   * panel.
   *
   * `v` is the SHAPE version of the cached value, bumped when the preview
   * grows a field a restore cannot reconstruct. v2: `widenedRateWindow` — a
   * pre-v2 entry can hold results a widened retry fetched with no memory of
   * the window that fetched them, and restoring it hands the drill-in
   * `$__rate_interval`, which resolves back to the window that returned
   * nothing: the card charts, the editor opens blank. Missing the cache once
   * and re-learning the window live is the cheap way out.
   */
  const cacheIdentity = (queries: any[], step: number) => ({
    v: 2,
    queries: queries.map((q: any) => q.expr),
    step,
    org: org.value,
  });

  /**
   * Paints a card from the last persisted result, exactly as a dashboard panel
   * does on revisit — no query at all.
   *
   * The cache is accepted whenever its IDENTITY matches (same queries, same
   * step, same org). The window is not part of that identity: as on a dashboard
   * panel, a result fetched for an equally-long window a while ago is still
   * shown rather than blanking the card until a query returns. What the card
   * does NOT do is pass it off as live — `lastTriggeredAt` carries the true
   * fetch time (that is why it is persisted), so the footer's "Last Refreshed"
   * clock reports the real age, and a window of a different LENGTH additionally
   * raises `cachedDataDiffersFromTimeRange`, the same warning a panel raises.
   */
  const restoreFromCache = async (
    card: MetricCard,
    resolved: any,
    defaults: any,
    step: number,
    /** The caller's `previewsEpoch`; see `requestPreview`. */
    epoch: number,
  ): Promise<"painted" | "miss" | "recheck"> => {
    const identity = cacheIdentity(resolved.queries, step);
    let cached: any = null;
    try {
      // The identity is part of the storage key, so it must be the same value
      // `savePanelCache` wrote under; the isEqual below still verifies it.
      cached = await cacheFor(card).getPanelCache(identity);
    } catch {
      return "miss";
    }
    if (!cached?.value) return "miss";
    if (!isEqual(cached.key, identity)) return "miss";
    // IndexedDB answered after the grid moved on. Painting now would restore the
    // previous org's — or the previous window's — chart into a map that was
    // deliberately emptied.
    if (epoch !== previewsEpoch) return "miss";

    const window = timeRange.value;
    const range = cached.cacheTimeRange ?? {};

    // Same rule the dashboards use (usePanelDataLoader.ts:853): compare the
    // DURATION of the window, not its absolute bounds. Cached data fetched for an
    // older window is still shown — the card reports exactly how old it is
    // through `lastTriggeredAt`, the way a panel's "Last Refreshed" clock does —
    // and the ⚠ is raised only when the selected range is a different LENGTH from
    // the one it was fetched for.
    //
    // Bounds drift is NOT flagged here, and must not be: re-opening the grid on a
    // relative range ("Past 15 Minutes") re-stamps the window to `now` on every
    // mount, so every restored card would wear a warning that told the user
    // nothing. The honest answer to drift is to draw the data on ITS OWN axis
    // (`cachedTimeRange` below) and let `lastTriggeredAt` say how old it is.
    const differs = window.end_time - window.start_time !== range.end_time - range.start_time;

    // An empty entry is painted only once a recheck confirmed it (persisted, so it survives reloads); concurrent rechecks join in the queue.
    const cachedEmpty = !cached.value.sparse && !(cached.value.results ?? []).some(hasSamples);
    if (cachedEmpty) markRechecked(card.name, true);
    if (cachedEmpty && !cached.value.rechecked) return "recheck";

    previews.value[card.name] = {
      status: "done",
      results: cached.value.results ?? [],
      error: "",
      chartType: resolved.chartType,
      unit: resolved.unit,
      bucketUnit: defaults.bucketUnit,
      stale: false,
      nanGuardApplied: !!cached.value.nanGuardApplied,
      /**
       * The window this data was actually FETCHED for — not the one currently
       * selected. The card pins its x-axis to this so a relative range that
       * re-stamps `timeRange` to `now` on every mount does not march the axis
       * forward while the cached points underneath stay put. Same idea as the
       * dashboards restoring `metadata` and pinning from the QUERY's window
       * (usePanelDataLoader.ts:841), carried on the preview.
       */
      cachedTimeRange:
        range.start_time && range.end_time
          ? { start_time: range.start_time, end_time: range.end_time }
          : null,
      // Persisted, because this path decides emptiness too — and it fires no
      // query, so it has no way to re-derive it. Without it a sparse card would
      // paint fine on the live path and then vanish from the grid on the next
      // visit, when the cache answered instead.
      sparse: !!cached.value.sparse,
      widenedRateWindow: cached.value.widenedRateWindow ?? null,
      lastTriggeredAt: cached.value.lastTriggeredAt ?? cached.timestamp ?? null,
      cachedDataDiffersFromTimeRange: differs,
      footerLabel: resolved.footerLabel,
    };
    markEmptiness(
      card.name,
      !(cached.value.results ?? []).some(hasSamples) && !cached.value.sparse,
    );
    rememberPreview(card.name);
    return "painted";
  };

  const persistToCache = (card: MetricCard, preview: CardPreview, queries: any[], step: number) => {
    void cacheFor(card)
      .savePanelCache(
        cacheIdentity(queries, step),
        {
          results: preview.results,
          nanGuardApplied: preview.nanGuardApplied,
          sparse: preview.sparse,
          widenedRateWindow: preview.widenedRateWindow,
          lastTriggeredAt: preview.lastTriggeredAt,
          rechecked: emptyRecheckedCards.value.has(card.name),
        },
        {
          start_time: timeRange.value.start_time,
          end_time: timeRange.value.end_time,
        },
      )
      .catch(() => {
        // A cache write is never worth failing a chart the user can already see.
      });
  };

  const requestPreview = async (
    card: MetricCard,
    opts?: { skipCache?: boolean; priority?: number; realign?: boolean },
  ) => {
    if (card.unsupported) return;
    if (!timeRange.value.end_time) return;
    exemplars.ensure(card, opts?.priority ?? PRIORITY.VISIBLE);

    // Captured before the first await. Every write into `previews` below happens
    // after one, by which time a bulk clear may have emptied the map and
    // cancelled this request — and a write that lands then resurrects a state the
    // user has already left. See `previewsEpoch`.
    const epoch = previewsEpoch;

    // Through `pointsFor`, never a second copy of its rule: the step derived
    // from it goes into the cache key, so a card that computed its points any
    // other way than `previewKeysOf` / `dialogStepFor` do would occupy keys
    // neither of them can name — cancellation would cancel nothing and the
    // dialog tile would re-fetch what the card already had.
    const points = pointsFor(card);
    const { defaults, resolved } = effectiveVariant(card, points);
    if (!resolved || !resolved.queries.length) return;

    // The RESOLVED variant, not the card's default: a ⚙ override can select a
    // variant that has nothing previewable about it (an info metric's label
    // table), and asking the card's ECharts renderer to draw one produces a
    // blank canvas. Say so instead.
    if (resolved.variant?.previewable === false) {
      previews.value[card.name] = {
        status: "unavailable",
        results: [],
        error: "",
        chartType: resolved.chartType,
        unit: resolved.unit,
        bucketUnit: defaults.bucketUnit,
        stale: false,
        nanGuardApplied: false,
        sparse: false,
        widenedRateWindow: null,
        lastTriggeredAt: null,
        cachedDataDiffersFromTimeRange: false,
        footerLabel: resolved.footerLabel,
      };
      rememberPreview(card.name);
      return;
    }

    const step = stepFor(card, points);
    const priority = opts?.priority ?? PRIORITY.VISIBLE;

    // Already resolved — reuse it, fire NO query. A card that already has a
    // SETTLED preview (done/no-data/unavailable) is just being re-triggered
    // because it scrolled back into view or its body remounted (e.g. flipping
    // Explore↔Visualize). Re-running would flash a loading state and re-hit the
    // backend for a result the card already shows — exactly what a dashboard
    // panel avoids on revisit.
    //
    // This is safe without a per-query validity check because previews are
    // WINDOW-scoped: any time-range change wipes `previews.value` (see
    // `setTimeRange`), and a ⚙ override re-requests with `skipCache`. So an
    // existing settled preview is always valid for the current query+window.
    // `skipCache` (refresh / time-range change / override) still forces a real
    // re-query, and an `error`/`loading` preview falls through to retry.
    const settled = previews.value[card.name];
    const pendingRefresh = !!settled?.pendingRefresh;
    let forcedRecheck = false;
    // A refresh re-queries, and its probe follows the chart; queued first it would take the chart's slot.
    if (!opts?.skipCache && !pendingRefresh) ensureExportInterval(card, priority);

    if (
      !opts?.skipCache &&
      !opts?.realign &&
      !pendingRefresh &&
      !settled?.windowStale &&
      settled &&
      settled.status !== "loading" &&
      settled.status !== "error"
    ) {
      // EXCEPT a settled-EMPTY preview, once: a metric queried moments after its
      // first write can race ingestion and come back with no samples even
      // though the write succeeded — the exact "No Data" report this guards
      // against otherwise wedges forever, since nothing else ever re-asks. A
      // revisit (scroll-back / mode toggle) is the only signal such a card gets
      // without an explicit refresh or time-range change, so it gets ONE real
      // re-query from it. `sparse` is excluded: that path already re-probed
      // before settling and a stale answer there is not "no data".
      const settledEmpty = !settled.sparse && !settled.results.some(hasSamples);
      if (!settledEmpty || emptyRecheckedCards.value.has(card.name)) return;
      markRechecked(card.name, true);
      forcedRecheck = true;
    }

    // Paint from the persisted result and fire no query at all — the same deal a
    // dashboard panel gets on revisit. Matters more here than there: a first
    // screenful is ~60 queries against a backend that already times out on the
    // heavy metrics.
    previewSteps.set(card.name, step);
    // A realign may paint from the persisted aligned result over the chart it replaces.
    if (!opts?.skipCache && (opts?.realign || !previews.value[card.name])) {
      const restored = await restoreFromCache(card, resolved, defaults, step, epoch);
      if (restored === "painted") return ensureExportInterval(card, priority);
      if (restored === "recheck") forcedRecheck = true;
    }

    // Threaded into every downstream `runQueries`/probe call in place of `opts`:
    // the recheck must reach the backend, not just get past the guards above —
    // `queue.run`'s own `cache: true, refresh: false` default would otherwise
    // hand back the very cached empty answer this recheck exists to get past.
    // The queue caches by query and step, so an answer for the previous window must not be served back.
    const queryOpts =
      forcedRecheck || pendingRefresh || settled?.windowStale ? { ...opts, skipCache: true } : opts;
    // The MISS path of the await above: a restore that painted checks the epoch
    // itself, but a cache miss fell through to the loading write below — and if
    // the map was cleared while IndexedDB was answering, that write resurrects
    // an entry into a state the user has already left.
    if (epoch !== previewsEpoch) return;

    const existing = previews.value[card.name];

    previews.value[card.name] = {
      status: "loading",
      results: existing?.results ?? [],
      error: "",
      chartType: resolved.chartType,
      unit: resolved.unit,
      bucketUnit: defaults.bucketUnit,
      stale: false,
      nanGuardApplied: false,
      // Describes the kept `results`, so a sparse answer stays "too few samples" while it reloads.
      sparse: !!existing?.sparse && !!existing.results.length,
      // Carried like `results`: the old (possibly widened) chart stays on
      // screen while the re-query runs, so a drill-in during that window must
      // still hand the editor the window that chart is true of.
      widenedRateWindow: existing?.widenedRateWindow ?? null,
      lastTriggeredAt: existing?.lastTriggeredAt ?? null,
      cachedDataDiffersFromTimeRange: false,
      // Carried with `results` above: a re-query keeps the OLD chart on screen
      // while it runs, so the axis must keep describing that old data until the
      // new data lands.
      cachedTimeRange: existing?.cachedTimeRange ?? null,
      footerLabel: resolved.footerLabel,
      windowStale: !!existing?.windowStale && !!existing.results.length,
    };

    try {
      let results = await runQueries(
        resolved.queries,
        step,
        card.name,
        queryOpts?.priority ?? PRIORITY.VISIBLE,
        !!queryOpts?.skipCache,
      );
      let nanGuardApplied = false;

      // All-NaN but not empty: the metric HAS data, the aggregation just
      // underflowed on extremely small values. Re-run once with the selector
      // guarded against NaN samples rather than showing a blank chart (or
      // hiding the card as "no data", which would be a lie).
      if (defaults.supportsNanGuard && results.length > 0 && results.every(isAllNaN)) {
        const guarded = effectiveVariant(card, points, {
          applyNanGuard: true,
        });
        if (guarded.resolved?.queries.length) {
          const retried = await runQueries(
            guarded.resolved.queries,
            step,
            card.name,
            queryOpts?.priority ?? PRIORITY.VISIBLE,
            !!queryOpts?.skipCache,
          );
          if (retried.some((r) => !isAllNaN(r))) {
            results = retried;
            nanGuardApplied = true;
          }
        }
      }

      // Empty, and the card's default query is one `rate()` cannot answer with:
      // ask the metric itself whether it has any samples in the window before
      // calling it empty and hiding it. Gated on `card.hasData` so the long tail
      // of registered-but-never-written metrics — the ones the "With data" filter
      // is FOR — is settled from the stream list without a second query.
      let sparse =
        !results.some(hasSamples) &&
        isRateBasedKind(defaults.cardKind) &&
        card.hasData &&
        (await hasSamplesInWindow(card, step, queryOpts));

      // The samples are THERE — the probe just said so — the window is merely
      // too narrow to catch two of them, which means the org's configured
      // scrape interval overstates how often this metric actually arrives.
      // Before settling for the "too few samples" card, re-ask with wider
      // windows and chart the data if any of them can. The step stays the
      // same on purpose: the retry changes how far back each point may look,
      // not which points the chart is made of.
      let widenedRateWindow: string | null = null;
      if (sparse) {
        for (const rateWindow of computeWidenedRateWindows(
          rangeSeconds.value,
          points,
          scrapeIntervalSeconds.value,
          exportIntervalFor(card),
        )) {
          const widened = effectiveVariant(card, points, { rateWindow });
          if (!widened.resolved?.queries.length) break;
          let retried: any[];
          try {
            retried = await runQueries(
              widened.resolved.queries,
              step,
              card.name,
              queryOpts?.priority ?? PRIORITY.VISIBLE,
              !!queryOpts?.skipCache,
            );
          } catch (error) {
            // A cancel means the user left this state — abort like any other
            // request. Any OTHER failure must not escape to the error handler:
            // the card's own query already succeeded and its honest answer —
            // sparse — is in hand, so a retry that merely tried to improve on
            // it settles for it instead of repainting the card as an error.
            if (isCancelled(error)) throw error;
            break;
          }
          if (retried.some(hasSamples)) {
            results = retried;
            sparse = false;
            widenedRateWindow = rateWindow;
            break;
          }
        }
      }

      // The response outlived the state that asked for it: a bulk clear empties
      // the map and cancels what is in flight, but a request that had ALREADY
      // resolved is past the point of cancelling and would write the old org's
      // results into the new org's grid.
      if (epoch !== previewsEpoch) return;

      previews.value[card.name] = {
        status: "done",
        results,
        error: "",
        chartType: resolved.chartType,
        unit: resolved.unit,
        bucketUnit: defaults.bucketUnit,
        stale: false,
        nanGuardApplied,
        sparse,
        widenedRateWindow,
        // Stamped on the real fetch, and persisted — this is what lets a
        // cache-restored card tell the user how old its data actually is.
        lastTriggeredAt: Date.now(),
        cachedDataDiffersFromTimeRange: false,
        // A real fetch just answered for the SELECTED window, so the card's axis
        // must go back to tracking it. Stated rather than left undefined: this
        // object replaces a possibly cache-restored one, and inheriting its
        // window would pin a freshly-queried chart to a stale axis.
        cachedTimeRange: null,
        footerLabel: resolved.footerLabel,
      };
      markEmptiness(card.name, !results.some(hasSamples) && !sparse);
      rememberPreview(card.name);
      persistToCache(card, previews.value[card.name], resolved.queries, step);
      ensureExportInterval(card, priority);
    } catch (error: any) {
      // A cancelled request belongs to a state the user has already left; it is
      // not an error the card should show. Restore whatever was on screen before
      // rather than leaving the card wedged on its loading skeleton.
      if (isCancelled(error)) {
        // The cancel came FROM a bulk clear (org switch, range change): the state
        // this preview described is gone, and restoring it would put the old org's
        // chart back into the new org's grid.
        if (epoch !== previewsEpoch) return;
        // A recheck that never answered has not been spent, or the stale empty answer it restores sticks for good.
        if (forcedRecheck) markRechecked(card.name, false);
        // A card remounted by a grid reflow (a sibling hidden as no-data) cancels its own refresh; the remount must re-ask, not reuse this.
        // A loading snapshot restored here has no request left behind it, so it would read as loading forever.
        const restored = existing?.status === "loading" ? settledSnapshot(existing) : existing;
        if (restored) {
          previews.value[card.name] = queryOpts?.skipCache
            ? { ...restored, pendingRefresh: true }
            : restored;
        } else delete previews.value[card.name];
        return;
      }

      // The backend hands back its internal envelope rather than a sentence
      // ("Error during planning: ErrorCode# {...}"), and drops the trace id on
      // the floor. This digs both out.
      const parsed = parseSearchError(error);

      if (epoch !== previewsEpoch) return;
      if (forcedRecheck) markRechecked(card.name, false);

      const previous = existing?.results ?? [];
      previews.value[card.name] = {
        status: previous.length ? "done" : "error",
        results: previous,
        error: parsed.message,
        errorDetail: parsed.detail,
        errorTraceId: parsed.traceId,
        // The query is the first thing anyone diagnosing this asks for, and the
        // card is the only place that knows it — the user never typed it.
        errorQueries: resolved.queries.map((query: any) => query.expr),
        chartType: resolved.chartType,
        unit: resolved.unit,
        bucketUnit: defaults.bucketUnit,
        // A failed auto-refresh leaves the previous chart up, flagged stale,
        // rather than blanking a chart the user was reading.
        stale: previous.length > 0,
        failedAt: previous.length > 0 ? Date.now() : null,
        nanGuardApplied: existing?.nanGuardApplied ?? false,
        sparse: existing?.sparse ?? false,
        widenedRateWindow: existing?.widenedRateWindow ?? null,
        lastTriggeredAt: existing?.lastTriggeredAt ?? null,
        cachedDataDiffersFromTimeRange: existing?.cachedDataDiffersFromTimeRange ?? false,
        // Carried with `results`: this path KEEPS the previous chart up, so it
        // must keep the window that chart is true of. Dropping it would pin the
        // surviving points to the selected window — the drift bug again, but only
        // for cards whose refresh failed.
        cachedTimeRange: existing?.cachedTimeRange ?? null,
        footerLabel: resolved.footerLabel,
      };
    }
  };

  /**
   * Every cache key the card's effective variant can occupy.
   *
   * Includes the NaN-guarded rewrite: when the first query comes back all-NaN we
   * re-run a *different* query string, so its result lives under a different
   * key. Omitting it here would let a refresh re-serve the stale guarded
   * response from cache and appear to do nothing. The widened-window retries
   * (see `computeWidenedRateWindows`) are extra query strings for the same
   * reason, and omitting THEM would be worse than a no-op refresh: the standard
   * window re-runs live, comes back empty as ever, and the retry then replays
   * the stale widened response from cache — a refresh that lies.
   */
  const previewKeysOf = (card: MetricCard): string[] => {
    const points = pointsFor(card);
    const step = stepFor(card, points);
    const keys = new Set<string>(exemplars.exemplarKeysOf(card));

    for (const guarded of [false, true]) {
      const { resolved } = effectiveVariant(card, points, {
        applyNanGuard: guarded,
      });
      for (const q of (resolved?.queries ?? []) as any[]) {
        keys.add(previewCacheKey(q.expr, step));
      }
    }
    for (const rateWindow of computeWidenedRateWindows(
      rangeSeconds.value,
      points,
      scrapeIntervalSeconds.value,
      exportIntervalFor(card),
    )) {
      const { resolved } = effectiveVariant(card, points, { rateWindow });
      for (const q of (resolved?.queries ?? []) as any[]) {
        keys.add(previewCacheKey(q.expr, step));
      }
    }
    return [...keys];
  };

  /** As above, by metric name. Empty for a metric that is not in the list. */
  const previewKeysOfName = (name: string): string[] => {
    const card = cards.value.find((c) => c.name === name);
    return card ? previewKeysOf(card) : [];
  };

  /**
   * Re-runs one card against the backend.
   *
   * Its cached responses are dropped first — the query string and time window
   * are unchanged, so the cache would otherwise answer instantly and the
   * refresh would do nothing. The rendered chart is left in place while the new
   * one loads (`requestPreview` keeps the previous series), so a single-card
   * refresh does not flash a skeleton.
   */
  const refreshCard = (card: MetricCard) => {
    for (const key of previewKeysOf(card)) {
      queue.cancel(key, card.name);
      queue.invalidate(key);
    }
    // `skipCache`: a refresh must reach the backend, not replay the persisted
    // result it wrote last time.
    return requestPreview(card, { skipCache: true });
  };

  const cancelPreview = (card: MetricCard) => {
    for (const key of [...previewKeysOf(card), ...probeKeysOf(card)]) queue.cancel(key, card.name);
  };

  /** Time or filters changed: every in-flight preview is now for the wrong state. */
  const invalidateAll = () => {
    previewsEpoch++;
    queue.cancelAll();
    exemplars.clearAll();
    previews.value = {};
    previewSteps.clear();
    previewOrder = [];
    emptyMetrics.value = new Set();
    emptyRecheckedCards.value = new Set();
    pageGeneration++;
    sweptNames.value = new Set();
  };

  /**
   * Drops cached responses without clearing the rendered previews.
   *
   * A manual refresh (or an auto-refresh tick on an absolute range) reuses the
   * same query string and time window, so without this the cache would answer
   * instantly and "refresh" would be a no-op. Keeping the previews means the
   * card updates in place — `requestPreview` holds the old series while the new
   * one loads, so there is no skeleton flash on a chart the user is reading.
   */
  const clearPreviewCache = () => {
    queue.clearCache();
  };

  /** Distinguishes dialog interest from card interest on the same query. */
  const DIALOG_OWNER = "\u0000dialog";

  /**
   * The step the dialog must use for a given card.
   *
   * It has to match the card's own step exactly, or the two produce different
   * cache keys for the same query — the tile would re-fetch what the grid has
   * already loaded, and `cancelDialogQueries` would compute keys that match
   * nothing and cancel nothing.
   */
  const dialogStepFor = (card: MetricCard) => stepFor(card);

  /**
   * Runs one query for a ⚙-dialog tile.
   *
   * Shares the grid's scheduler and cache — dialog tiles outrank background grid
   * work, and a tile whose query the grid already ran is a cache hit rather than
   * a second request. It registers under its OWN owner, so closing the dialog
   * cannot abort the card's in-flight preview, whose default variant is the very
   * same query.
   */
  const runDialogQuery = (expr: string, card: MetricCard) => {
    const step = dialogStepFor(card);
    return queue.run(
      previewCacheKey(expr, step),
      PRIORITY.DIALOG,
      (signal) => streamQuery(expr, step, signal),
      DIALOG_OWNER,
    );
  };

  /** Dialog closed: its tiles are no longer worth finishing. */
  const cancelDialogQueries = (exprs: string[], card: MetricCard) => {
    const step = dialogStepFor(card);
    for (const expr of exprs) {
      queue.cancel(previewCacheKey(expr, step), DIALOG_OWNER);
    }
  };

  /** The metric detail view's queries: dialog-grade priority, their own owner. */
  const DETAIL_OWNER = "\u0000detail";
  let detailRequests = 0;

  /** One owner per request, so the queue drops only the aborting chart's waiter from a shared job. */
  const runDetailQuery = (
    expr: string,
    card: MetricCard,
    signal: AbortSignal,
    opts?: { maxSeries?: number; window?: QueryWindow; instantAt?: number },
  ) => {
    const step = dialogStepFor(card);
    // The streaming transport reads an instant query's time from end_time, so start and end are both T.
    const window =
      opts?.instantAt === undefined ? opts?.window : { start: opts.instantAt, end: opts.instantAt };
    const instant = opts?.instantAt !== undefined;
    // The window is in the key, so a shifted request gets its own job instead of joining the current one.
    const key = previewCacheKey(expr, step, window, instant);
    if (signal.aborted) return Promise.reject(new PreviewCancelledError(key));
    const owner = `${DETAIL_OWNER}:${++detailRequests}`;
    const onAbort = () => queue.cancel(key, owner);
    signal.addEventListener("abort", onAbort, { once: true });
    return queue
      .run(
        key,
        PRIORITY.DIALOG,
        (abort) =>
          streamQuery(expr, step, abort, opts?.maxSeries, window, instant ? "instant" : "range"),
        owner,
      )
      .finally(() => signal.removeEventListener("abort", onAbort));
  };

  /** The rate window the card charts with, widened if it was, so a breakdown measures alike. */
  const rateWindowFor = (card: MetricCard): string =>
    previews.value[card.name]?.widenedRateWindow ??
    computeRateWindow(
      rangeSeconds.value,
      pointsFor(card),
      scrapeIntervalSeconds.value,
      exportIntervalFor(card),
    );

  /** The family map the cards were built from (`buildMetricFamilies`). */
  const familyByName = computed(() => new Map(cards.value.map((c) => [c.name, c.familyName])));
  const familyOf = (name: string) => familyByName.value.get(name) ?? name;

  /* ------------------------------------------------------ label filtering */

  const labelNames = ref<string[]>([]);
  const labelNamesLoading = ref(false);

  /**
   * Bumped whenever the answer to "what labels exist?" changes underneath us —
   * an org switch, or a new window.
   *
   * The names are WINDOW-SCOPED: `labels` is asked over `start_time`/`end_time`,
   * so a label that only exists on a job that ran last week is absent from a
   * 15-minute window and present in a 30-day one — the picker must re-ask when
   * the window changes.
   *
   * A plain `labelNames.value = []` is not enough: a request already in flight
   * for the OLD window would land afterwards and repopulate the list with the
   * stale answer. The generation lets that late response identify itself as
   * obsolete and do nothing.
   */
  let labelNamesGeneration = 0;

  const loadLabelNames = async () => {
    if (labelNames.value.length || labelNamesLoading.value) return;
    const generation = labelNamesGeneration;
    labelNamesLoading.value = true;
    try {
      const { start_time, end_time } = timeRange.value;
      const DAY_US = 24 * 3600 * 1_000_000;
      // Walked only while the answer is empty; a rung that ERRORS is walked
      // past too. Always BOUNDED: an unbounded ask (`start=0` or an omitted
      // range) makes the backend scan the whole file list, which it rejects
      // as an invalid time range or 502s. Thirty days covers any realistic
      // index lag at a cost the backend actually serves.
      const windows = [
        { start_time, end_time },
        { start_time: Math.min(start_time, end_time - DAY_US), end_time },
        { start_time: Math.min(start_time, end_time - 30 * DAY_US), end_time },
      ];
      for (let attempt = 0; attempt < windows.length; attempt++) {
        let names: string[] = [];
        try {
          const response = await metricsService.labels({
            org_identifier: org.value,
            ...windows[attempt],
          });
          // Another org's labels, or another window's.
          if (generation !== labelNamesGeneration) return;
          // The endpoint returns every record field, which includes OpenObserve's
          // internal columns (`aggregation_temporality`, `_timestamp`, `value`, …).
          // Those are not labels and filtering on them is meaningless, so they are
          // kept out of the picker.
          names = (response?.data?.data ?? []).filter(
            (l: string) => l && !l.startsWith("__") && !INTERNAL_LABEL_FIELDS.has(l),
          );
        } catch {
          if (generation !== labelNamesGeneration) return;
        }
        if (names.length || attempt === windows.length - 1) {
          labelNames.value = names;
          return;
        }
      }
    } finally {
      if (generation === labelNamesGeneration) labelNamesLoading.value = false;
    }
  };

  /**
   * Suggested values per label, for the CURRENT org, window and prefix scope.
   *
   * Keyed by the label ALONE, and emptied whenever the org, the window or the
   * selected prefixes change.
   *
   * It used to key the org and the time range into the string and never drop
   * anything but on an org switch. That grew without bound — one permanent entry
   * per label per window, for the life of the page — and it grew for a cache that
   * could never serve those entries again: a stale window's key is a key nothing
   * will ask for. Bounding it by clearing is what makes the rest of the key
   * redundant, and dropping the key is what makes the bound impossible to forget.
   *
   * The values really are per-window: `job` has the values it had IN the window
   * that was queried, which is not what it had over the last 30 days.
   */
  const labelValueCache = new Map<string, string[]>();

  /** Prefix groups the value suggestions sample from, as a key; "" is org-wide (none selected, or Workspace). */
  const labelValueScope = computed(() =>
    showFavoritesOnly.value ? "" : [...selectedPrefixes.value].sort().join("\u0000"),
  );

  const inLabelValueScope = (name: string) =>
    !labelValueScope.value || selectedPrefixes.value.has(prefixOf(name));

  /** Bumped whenever the cache is emptied (scope, window or org), so an answer asked before never refills it. */
  let labelValueGeneration = 0;

  /** Queue keys of the label-value requests in flight; a scope change cancels them and starts a new set. */
  let labelValueKeys = new Set<string>();

  // Sync, so a load issued in the same tick as the prefix change never reads the old scope's answers.
  watch(
    labelValueScope,
    () => {
      labelValueGeneration++;
      labelValueCache.clear();
      // No owner: everything queued here was asked for the old scope, and would hold DIALOG slots.
      for (const key of labelValueKeys) queue.cancel(key);
      labelValueKeys = new Set();
    },
    { flush: "sync" },
  );

  /**
   * Best-effort value suggestions.
   *
   * `label/{label}/values` returns nothing without a `match[]`, and accepts only
   * one selector per request — so this is a bounded fan-out over a deterministic
   * sample of matching streams in the selected prefixes (alphabetical, each prefix in turn), unioned
   * and capped. Failure is fail-open: the chip stays usable as free text. Safety
   * comes from the grid narrowing above, not from these suggestions.
   */
  const loadLabelValues = async (label: string): Promise<string[]> => {
    const cached = labelValueCache.get(label);
    if (cached) return cached;

    // Without the stream labels an empty sample is a failure, not a cacheable "none".
    if (!(await ensureSchemas())) return [];

    const generation = labelValueGeneration;
    const inFlight = labelValueKeys;
    const turns = new Map<string, number>();
    // One stream per selected prefix in turn (the sort is stable), so a large prefix cannot fill the sample alone.
    const matching = Object.entries(labelsByStream.value)
      .filter(([name, labels]) => labels.includes(label) && inLabelValueScope(name))
      .map(([name]) => name)
      .sort()
      .map((name) => {
        const group = labelValueScope.value ? prefixOf(name) : "";
        const turn = turns.get(group) ?? 0;
        turns.set(group, turn + 1);
        return { name, turn };
      })
      .sort((a, b) => a.turn - b.turn)
      .slice(0, LABEL_VALUE_FANOUT)
      .map(({ name }) => name);

    // The same widening ladder as the label names, for the same reason: the
    // label index lags ingestion, so a short recent window answers empty while
    // a wider ask over the same streams has the values. Without it, the empty
    // blink got CACHED and suppressed this label's suggestions all session.
    // Bounded like the names ladder — an unbounded ask makes the backend scan
    // the whole file list, which it rejects or 502s. A rung whose fan-out
    // fails is walked past (allSettled), same as an empty one.
    const { start_time, end_time } = timeRange.value;
    const DAY_US = 24 * 3600 * 1_000_000;
    const windows = [
      { start_time, end_time },
      { start_time: Math.min(start_time, end_time - DAY_US), end_time },
      { start_time: Math.min(start_time, end_time - 30 * DAY_US), end_time },
    ];

    let values: string[] = [];
    let anyFulfilled = false;
    for (let attempt = 0; attempt < windows.length; attempt++) {
      const win = windows[attempt];
      // The QUEUE's key, which is a different thing from the cache's. It
      // identifies an in-flight request, so it has to name the exact question
      // being asked — org, label, window, stream — or a request issued for one
      // window would be deduplicated against, and answered by, a request for
      // another.
      const requestKey = `${org.value}|${label}|${win.start_time}|${win.end_time}`;
      const keys = matching.map((stream) => `labelvalues:${requestKey}:${stream}`);
      for (const key of keys) inFlight.add(key);

      const responses = await Promise.allSettled(
        matching.map((stream, i) =>
          queue.run(
            keys[i],
            PRIORITY.DIALOG,
            (signal) =>
              metricsService
                .labelValues({
                  org_identifier: org.value,
                  label,
                  match: stream,
                  start_time: win.start_time,
                  end_time: win.end_time,
                  signal,
                })
                .then((r: any) => r.data?.data ?? []),
            // These are label strings, not chart data. Letting them into the preview
            // LRU meant each label's fan-out evicted `LABEL_VALUE_FANOUT` cards' worth of query
            // results from a cache sized for charts — and they have their own cache
            // (`labelValueCache`) anyway. Use the queue for its concurrency limit and
            // cancellation, not for its cache.
            { cache: false },
          ),
        ),
      );
      for (const key of keys) inFlight.delete(key);

      const union = new Set<string>();
      anyFulfilled = false;
      for (const response of responses) {
        if (response.status !== "fulfilled") continue;
        anyFulfilled = true;
        for (const value of response.value as string[]) union.add(value);
      }
      values = [...union].sort().slice(0, LABEL_VALUE_CAP);

      if (values.length || matching.length === 0 || generation !== labelValueGeneration) break;
    }

    // The scope, window or org changed mid-flight: this answer belongs to a cache that was emptied.
    if (generation !== labelValueGeneration) return values;

    // Only cache an ANSWER. If every request failed, `values` is empty because we
    // learned nothing — not because the label has no values — and caching that
    // would suppress this label's suggestions for the rest of the session on the
    // strength of one transient error. A fan-out with nothing to ask (no matching
    // stream) is a real, cacheable "none".
    if (anyFulfilled || matching.length === 0) {
      labelValueCache.set(label, values);
    }
    return values;
  };

  /**
   * Several matchers on ONE label are allowed, because PromQL allows them and
   * they are how you say the useful things: `status=~"5.."` AND `status!="503"`,
   * or `pod=~"api-.*"` AND `pod!~".*-canary"`. Replacing on label — as this used
   * to — meant the second chip silently swallowed the first, and the grid then
   * filtered on something narrower than what the user could see on screen.
   *
   * Only an EXACT repeat is dropped: same label, same operator, same value. That
   * matcher is already in the selector, so adding it again would change nothing
   * but the chip count.
   */
  const addLabelFilter = async (filter: LabelFilter) => {
    await ensureSchemas();

    // Already applied: leave the bar exactly as it is. Removing and re-appending
    // would shuffle the chip to the far right and slide the others along, for a
    // click that changed nothing.
    const key = labelFilterKey(filter);
    if (labelFilters.value.some((f) => labelFilterKey(f) === key)) return;

    labelFilters.value = [...labelFilters.value, filter];
    invalidateAll();
  };

  /** Swaps one filter in place, so an edited chip keeps its position. */
  const replaceLabelFilter = async (previous: LabelFilter, next: LabelFilter) => {
    await ensureSchemas();
    const key = labelFilterKey(previous);
    const nextKey = labelFilterKey(next);
    labelFilters.value = labelFilters.value
      .filter((f) => labelFilterKey(f) === key || labelFilterKey(f) !== nextKey)
      .map((f) => (labelFilterKey(f) === key ? next : f));
    invalidateAll();
  };

  /** By identity, not by label — several filters can share a label. */
  const removeLabelFilter = (filter: LabelFilter) => {
    const key = labelFilterKey(filter);
    labelFilters.value = labelFilters.value.filter((f) => labelFilterKey(f) !== key);
    invalidateAll();
  };

  const setLabelGroupNegated = (group: number, negate: boolean) => {
    labelFilters.value = labelFilters.value.map((f) => {
      if (f.group !== group) return f;
      const next = { ...f };
      if (negate) next.negate = true;
      else delete next.negate;
      return next;
    });
    invalidateAll();
  };

  /* ------------------------------------------------------------- lifecycle */

  /**
   * @param keepPreviews retain the rendered charts while the new ones load.
   *
   * A refresh advances the window by a few seconds and re-runs the same charts,
   * so blanking them to skeletons every tick would make a chart you are reading
   * flicker. In-flight requests are still cancelled — they are for the previous
   * window — but `requestPreview` holds the old series until the new one lands.
   * A deliberate time-range *change* is different: that really is different
   * data, so it wipes.
   */
  /* ------------------------------------------------------- the slice sweep */

  /**
   * Cards we asked for that the user never scrolled to. Kept so a slice change
   * can cancel the ones that are no longer reachable.
   */
  const prefetching = new Map<string, MetricCard>();
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Resolve emptiness for the WHOLE page slice, not just the cards that happen
   * to be on screen.
   *
   * Hiding no-data cards is a POST-query filter: a card is only known empty once
   * something has queried it. But the only thing that queried a card was its own
   * IntersectionObserver — so a card that had never been scrolled to was, by
   * definition, "not known empty", which renders as SHOWN. Both halves of the
   * bug came from that:
   *
   *   - On a fresh load nothing is known empty, so the full slice renders and the
   *     no-data cards blink out one at a time as the user scrolls past them.
   *   - A manual refresh used to CLEAR the set outright (`forgetEmptiness`), on
   *     the theory that a metric which has started emitting must be able to come
   *     back. It could only come back by being un-hidden first, so every no-data
   *     card in the slice jumped back into the grid — and only the ones that
   *     landed on screen re-queried and re-hid. The rest just sat there. "Hide
   *     no-data panels" visibly stopped hiding no-data panels.
   *
   * So the sweep asks on the card's behalf. A hidden empty card is re-queried
   * WITHOUT being un-hidden, and `markEmptiness` lets it back into the grid only
   * if it now has samples — which is the outcome `forgetEmptiness` was reaching
   * for, minus the flash.
   *
   * Bounded by construction: the slice IS the page's query budget (at most
   * `pageSize` cards), which is the same bound the comment on `sortedCandidates`
   * already promises. It runs at PREFETCH priority, so the cards the user is
   * actually looking at still queue ahead of it.
   *
   * Only while the filter is ON. With it off, emptiness changes nothing about
   * what is displayed, so there is no reason to pay for the answer — the lazy
   * per-card load is right there.
   *
   * @param skipCache a MANUAL refresh: re-ask even for cards already known
   *   empty. An auto-refresh tick passes nothing, so it re-queries only what is
   *   still unresolved; making every tick re-run the whole slice would triple
   *   its cost to tell the user something that almost never changes.
   */
  const sweepSlice = (opts?: { skipCache?: boolean }) => {
    if (!hideEmptyPanels.value) return;

    const slice = pageSlice.value;
    const inSlice = new Set(slice.map((card) => card.name));

    // Anything that fell out of the slice cannot be rendered — `pagedCards` is a
    // subset of it — so a request still in flight for it is work nobody will
    // ever see. A user typing in the search box re-slices on every keystroke.
    for (const [name, card] of prefetching) {
      if (!inSlice.has(name)) {
        cancelPreview(card);
        prefetching.delete(name);
      }
    }

    const epoch = previewsEpoch;
    for (const card of slice) {
      const known = previews.value[card.name];
      const resolved = !!known && !known.windowStale;
      const recheck = !!opts?.skipCache && emptyMetrics.value.has(card.name);
      if (resolved && !recheck) continue;

      prefetching.set(card.name, card);
      void requestPreview(card, {
        skipCache: opts?.skipCache,
        priority: PRIORITY.PREFETCH,
      }).finally(() => {
        // Settled: there is nothing left to cancel.
        prefetching.delete(card.name);
        if (epoch === previewsEpoch) sweptNames.value = new Set(sweptNames.value).add(card.name);
      });
    }
  };

  /**
   * The slice moved. Debounced because it moves on every keystroke of a search,
   * and each one would otherwise fire — then immediately cancel — a slice's worth
   * of queries.
   *
   * Skipped entirely while `paused` — the grid is not on screen (the page is in
   * Visualize), so there is nothing to sweep FOR. Without this, merely switching
   * away re-computes the slice (the pinned-only narrowing flips, filters are
   * re-applied) and the grid answers by re-querying every card — ~40 requests for
   * a view the user just left.
   */
  // Also on un-pause: a placeholder is not a card, so nothing else asks for a slot left unresolved while paused.
  watch([pageSlice, hideEmptyPanels, paused], () => {
    if (paused.value) return;
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      if (paused.value) return;
      sweepSlice();
    }, SWEEP_DEBOUNCE_MS);
  });

  onScopeDispose(() => {
    if (sweepTimer) clearTimeout(sweepTimer);
    dataNames.cancel();
  });

  /** Keeps each drawn chart, pinned to the window it describes, until its new window lands. */
  const keepPreviewsAsStale = (previous: { start_time: number; end_time: number }) => {
    previewsEpoch++;
    const slice = new Set(pageSlice.value.map((card) => card.name));
    const kept: Record<string, CardPreview> = {};
    for (const [name, preview] of Object.entries(previews.value)) {
      if (!preview.results.length) continue;
      kept[name] = {
        ...preview,
        // The request that wrote "loading" is cancelled below, so the kept chart is settled until its next visit.
        status: "done",
        windowStale: true,
        stale: false,
        failedAt: null,
        cachedTimeRange: preview.cachedTimeRange ?? previous,
      };
    }
    previews.value = kept;
    previewOrder = previewOrder.filter((name) => name in kept);
    sweptNames.value = new Set();
    // The slice's answers hold the grid still until its sweep settles; off-slice answers cannot be rechecked.
    emptyMetrics.value = new Set([...emptyMetrics.value].filter((name) => slice.has(name)));
  };

  /** `windowChanged` with `keepPreviews`: a new window, drawn over the previous charts (ruling 10). */
  const setTimeRange = (
    range: { start_time: number; end_time: number },
    opts?: { keepPreviews?: boolean; keepPage?: boolean; windowChanged?: boolean },
  ) => {
    const previous = timeRange.value;
    timeRange.value = range;
    queue.cancelAll();
    if (opts?.keepPreviews && !opts.windowChanged) return;

    // The names describe the old window; the stream list is still good, so only the lookup is redone.
    dataNames.reset();
    if (cards.value.length) dataNames.schedule();

    if (opts?.keepPreviews) {
      keepPreviewsAsStale(previous);
      resetWindowCaches(opts.keepPage);
      return;
    }

    previewsEpoch++;
    previews.value = {};
    previewOrder = [];
    sweptNames.value = new Set();
    // Emptiness is a property of the WINDOW, not of the metric, and this set is
    // self-sealing: a card in it is filtered out of the grid, so it never
    // renders, never re-queries, and can never clear itself. Carried across a
    // range change, a metric with no samples in the last 15 minutes stayed
    // hidden after the user widened the window to 30 days — which is the whole
    // reason anyone widens a window. So a new window starts with nothing known
    // to be empty, and the cards prove it again as they render.
    //
    // Only on a real range CHANGE. A refresh (`keepPreviews`) re-runs the same
    // window, so its answers still hold; clearing there would un-hide every
    // no-data card on each auto-refresh tick just to re-hide it a moment later.
    emptyMetrics.value = new Set();
    resetWindowCaches(opts?.keepPage);
  };

  const resetWindowCaches = (keepPage?: boolean) => {
    // A new window deserves its own bounded recheck, not one already spent by
    // the window just left.
    emptyRecheckedCards.value = new Set();
    // Cards empty in the old window may have data in this one; a zoom keeps its page so the dragged card stays.
    pageGeneration++;
    if (!keepPage) pageSize.value = INITIAL_PAGE_SIZE;

    // Label VALUES are a property of the window too — `job` has the values it had
    // in the last 15 minutes, which is not what it had over 30 days. Their cache
    // keys the window in, so leaving them behind both serves the wrong window's
    // suggestions back (never, since the key misses) and grows the map forever
    // (always, since nothing else drops them).
    labelValueCache.clear();
    labelValueGeneration++;

    // And so are the label NAMES, for the same reason: the endpoint is asked over
    // the window. Dropping the values but keeping the names left the picker
    // offering the first window's labels for the life of the page.
    labelNamesGeneration++;
    labelNames.value = [];
    labelNamesLoading.value = false;
  };

  /** A manual refresh re-asks which metrics have data, even for a window already answered. */
  const refreshFacetCounts = () => dataNames.schedule({ force: true });

  const setRefreshInterval = (seconds: number) => {
    refreshIntervalSec.value = seconds;
    queue.setTtl(seconds > 0 ? seconds * 1000 : 60_000);
  };

  const onOrgChange = () => {
    // Anything already in flight belongs to the previous org. Bumping this makes
    // every one of those responses land on the floor instead of in this org.
    orgGeneration++;
    previewsEpoch++;
    dataNames.reset();
    queue.cancelAll();
    queue.clearCache();
    previews.value = {};
    // The eviction order for `previews`, and just as org-specific. Left behind,
    // it holds the previous org's metric names and the 300-entry cap stops
    // meaning what it says.
    previewOrder = [];
    emptyMetrics.value = new Set();
    emptyRecheckedCards.value = new Set();
    pageGeneration++;
    sweptNames.value = new Set();
    pageSize.value = INITIAL_PAGE_SIZE;
    schemaLoaded.value = false;
    // The in-flight guards, not just the loaded flags.
    //
    // `ensureSchemas` early-returns while `schemaLoading` is true, and its `finally`
    // only clears the flag when the generation still matches — which, after this
    // bump, it never will. So a request in flight across an org switch would strand
    // the flag at `true` and every future call would return early: label membership
    // would never load again for the life of the page, and the filters would fail
    // open forever. The generation check in the `finally` stays (it stops a stale
    // run from clearing a FRESH run's flag); clearing them here is what makes the
    // new org able to start at all.
    schemaLoading.value = false;
    // The memoized in-flight load belongs to the previous org: a caller who
    // awaited it would read the old org's (empty, generation-dropped) map and
    // cache wrong answers for the new org. Dropping the memo makes the next
    // ensureSchemas start a fresh load for THIS org.
    schemaInFlight = null;
    labelNamesLoading.value = false;
    labelNamesGeneration++;
    labelsByStream.value = {};
    labelNames.value = [];
    labelValueCache.clear();
    labelValueGeneration++;
    clearFilters();
  };

  return {
    // data
    loading,
    loadError,
    loadDenied,
    cards,
    sortedCards,
    filteredCards,
    pagedCards,
    displayed,
    holding,
    /** The page's query budget — exposed so the cap can be asserted directly. */
    pageSlice,
    hasMore,
    remainingCount,
    showMore,
    showingMore,
    pageSize,
    previews,
    streamNameSet,

    // filter state
    searchTerm,
    selectedPrefixes,
    selectedSuffixes,
    selectedTypes,
    labelFilters,
    sortBy,
    usageFilters,
    usageLoading,
    usageError,
    retryUsage: loadUsage,
    viewMode,
    activeRail,
    showFavoritesOnly,
    paused,
    hideEmptyPanels,
    emptyHiddenCount,
    activeFilterCount,
    clearFilters,

    // facets
    prefixFacets,
    suffixFacets,
    typeFacets,
    countsPending,
    countsFailed,
    refreshFacetCounts,

    // label filtering
    labelNames,
    labelNamesLoading,
    schemaLoading,
    schemaLoaded,
    loadLabelNames,
    loadLabelValues,
    labelValueScope,
    addLabelFilter,
    replaceLabelFilter,
    removeLabelFilter,
    setLabelGroupNegated,
    ensureSchemas,
    ensureStreamSchemas,
    isLabelEligible,
    inapplicableLabelFilters,

    // local state
    overrides,
    favorites,
    setOverride,
    toggleFavorite,

    exemplarsEnabled: exemplars.enabled,
    exemplarStateOf: exemplars.stateOf,
    exemplarKeysOf: exemplars.exemplarKeysOf,
    retryExemplars: exemplars.retry,
    ensureExemplars: exemplars.ensure,
    exemplarEligible,
    exemplarSwapsVariant,
    toggleExemplars,

    // previews
    requestPreview,
    refreshCard,
    cancelPreview,
    invalidateAll,
    clearPreviewCache,
    effectiveVariant,
    runDialogQuery,
    cancelDialogQueries,
    runDetailQuery,
    detailStepFor: dialogStepFor,
    rateWindowFor,

    labelsByStream,
    prefixAssignment,
    prefixOf,
    familyOf,

    // lifecycle
    loadStreams,
    sweepSlice,
    setTimeRange,
    setRefreshInterval,
    onOrgChange,
    timeRange,
    rangeSeconds,
  };
}

export default useMetricsExplorerGrid;
