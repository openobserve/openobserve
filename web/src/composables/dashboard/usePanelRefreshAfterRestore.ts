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

import {
  computed,
  hasInjectionContext,
  inject,
  ref,
  watch,
  type Ref,
  type WritableComputedRef,
} from "vue";
import { DASHBOARD_FRESH_ON_OPEN } from "./dashboardFreshOnOpen";
import { parseCalendarToken } from "@/utils/dashboard/calendarPeriods";

// Result fields a refresh after a cache restore keeps showing from the cache until its run has rows of its own.
const HELD_RESULT_KEYS = [
  "data",
  "metadata",
  "resultMetaData",
  "annotations",
  "errorDetail",
  "queryFailures",
  "sparklineData",
  "sparklineWarning",
  "lastTriggeredAt",
  "isCachedDataDifferWithCurrentTimeRange",
  "isPartialData",
] as const;

type HeldKey = (typeof HELD_RESULT_KEYS)[number];

// A run clears these at start and fills them after its first rows, so the cached ones stay until it does.
const LATE_FILLED_KEYS: readonly HeldKey[] = ["annotations", "sparklineData", "sparklineWarning"];

const isFilled = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : typeof value === "string" ? value !== "" : !!value;

type PanelLoaderState = Record<HeldKey, any> & {
  loading: boolean;
  isOperationCancelled: boolean;
};

type TimeWindow =
  | { start_time?: unknown; end_time?: unknown; relativeTimePeriod?: string | null }
  | null
  | undefined;

/** Whether a panel result holds any rows: SQL hits per query, or a PromQL result per query. */
export const hasResultRows = (data: unknown): boolean =>
  Array.isArray(data) &&
  data.some((queryData) =>
    Array.isArray(queryData)
      ? queryData.length > 0
      : ((queryData as { result?: unknown[] } | null)?.result?.length ?? 0) > 0,
  );

const toMs = (time: unknown) => (time instanceof Date ? time.getTime() : Number(time));

const isSameWindow = (a: TimeWindow, b: TimeWindow) =>
  toMs(a?.start_time) === toMs(b?.start_time) && toMs(a?.end_time) === toMs(b?.end_time);

// Without a host-provided check, read calendar-ness off the window itself so a host with no
// DASHBOARD_FRESH_ON_OPEN provider still rejects a differently-dated same-span calendar period.
const isCalendarWindow = (window: TimeWindow) =>
  parseCalendarToken(window?.relativeTimePeriod) !== null;

/** Whether restored data covers another range than the one selected; a calendar period so far keeps its start while it grows. */
export const cachedWindowDiffers = (
  cachedWindow: TimeWindow,
  selectedWindow: TimeWindow,
  isCalendarRange: boolean,
): boolean => {
  const span = (w: TimeWindow) => toMs(w?.end_time) - toMs(w?.start_time);
  if (span(cachedWindow) === span(selectedWindow)) return false;
  return !(isCalendarRange && toMs(cachedWindow?.start_time) === toMs(selectedWindow?.start_time));
};

/** Dashboard-view restore policy: an absolute range restores only its own window; a relative one restores, then re-queries. */
export const usePanelRefreshAfterRestore = <S extends PanelLoaderState>({
  state,
  panelSchema,
  dashboardId,
}: {
  state: S;
  panelSchema: Ref<any>;
  dashboardId?: Ref<any>;
}) => {
  const freshOnOpen = hasInjectionContext() ? inject(DASHBOARD_FRESH_ON_OPEN, null) : null;
  const panelKey = () => `${dashboardId?.value}/${panelSchema.value?.id}`;

  let queued = false;
  // The executors keep writing to state; this is what the panel shows until the run has rows of its own.
  const heldResult = ref<Pick<S, HeldKey> | null>(null);
  // Latched, so a superseding run that clears its rows keeps the last drawn chart instead of the older cache.
  const handedOver = ref(false);

  // The cache key has no time range, so another absolute window of the same length would pass for this one.
  const isCalendarRange = (selectedWindow?: TimeWindow) =>
    freshOnOpen?.isCalendarRange
      ? !!freshOnOpen.isCalendarRange(panelSchema.value)
      : isCalendarWindow(selectedWindow);

  const acceptsCachedWindow = (cachedWindow: TimeWindow, selectedWindow: TimeWindow) => {
    if (freshOnOpen?.isRelativeRange(panelSchema.value) === false) {
      return isSameWindow(cachedWindow, selectedWindow);
    }
    // A calendar period has fixed bounds, so data from any other window is not that period's data.
    if (isCalendarRange(selectedWindow)) {
      return toMs(cachedWindow?.start_time) === toMs(selectedWindow?.start_time);
    }
    return true;
  };

  // A restore from another window length is not fresh, even for a panel already refreshed this visit.
  const queueRefresh = () => {
    queued =
      !!freshOnOpen?.appliesTo(panelSchema.value) &&
      (!freshOnOpen.wasRefreshed(panelKey()) || !!state.isCachedDataDifferWithCurrentTimeRange);
    return queued;
  };

  // Held at query start, not at restore, so a run superseded while waiting for variables still holds.
  const holdIfQueued = () => {
    if (!queued) return;
    queued = false;
    const restored = Object.fromEntries(HELD_RESULT_KEYS.map((key) => [key, state[key]]));
    heldResult.value = restored as Pick<S, HeldKey>;
    handedOver.value = false;
    state.lastTriggeredAt = new Date().getTime();
  };

  const release = (keepRestored: boolean) => {
    queued = false;
    const held = heldResult.value;
    if (!held) return false;
    heldResult.value = null;
    handedOver.value = false;
    if (keepRestored) Object.assign(state, held);
    return true;
  };

  watch(
    () => {
      const held = heldResult.value;
      return !!held && state.data !== held.data && hasResultRows(state.data);
    },
    (hasOwnRows) => {
      if (hasOwnRows) handedOver.value = true;
    },
    { flush: "sync" },
  );

  // Sync, so the settled result replaces the restored one before any consumer sees the gap.
  watch(
    () => state.loading,
    (loading) => {
      if (!loading) release(false);
    },
    { flush: "sync" },
  );

  // "Refresh cache & reload" stays set until the panel loads, but this refresh must read the server cache.
  const clearCacheUnlessHolding = (shouldRefreshWithoutCache?: Ref<any>) =>
    computed(() => heldResult.value === null && !!shouldRefreshWithoutCache?.value);

  // Any complete result cached this visit is fresh, whichever run produced it.
  const markIfComplete = () => {
    const isComplete =
      !state.loading &&
      !state.isPartialData &&
      !state.isOperationCancelled &&
      !state.errorDetail?.message;
    if (!isComplete) return;
    freshOnOpen?.markRefreshed(panelKey());
    freshOnOpen?.onLoadCompleted?.(panelSchema.value?.id);
  };

  const writeTarget = () => (heldResult.value && !handedOver.value ? heldResult.value : state);

  const shownResult = Object.fromEntries(
    HELD_RESULT_KEYS.map((key) => [
      key,
      computed({
        get: () => {
          const held = heldResult.value;
          if (!held) return state[key];
          if (!handedOver.value) return held[key];
          return LATE_FILLED_KEYS.includes(key) && !isFilled(state[key]) ? held[key] : state[key];
        },
        set: (value: any) => {
          (writeTarget() as Record<HeldKey, any>)[key] = value;
        },
      }),
    ]),
  ) as { [K in HeldKey]: WritableComputedRef<S[K]> };

  return {
    acceptsCachedWindow,
    isCalendarRange,
    queueRefresh,
    holdIfQueued,
    release,
    clearCacheUnlessHolding,
    markIfComplete,
    shownResult,
  };
};
