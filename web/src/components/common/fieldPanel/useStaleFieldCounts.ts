// Copyright 2026 OpenObserve Inc.

import { ref, watch, type Ref } from "vue";
import type { FieldValueEntry, FieldValuesState } from "@/composables/useFieldValuesStream";
import type { FieldValuesStatus } from "./fieldPanel.types";

interface RecountBackup<T> {
  values: FieldValueEntry[];
  hasMore: boolean;
  request: T;
}

export interface StaleFieldCountsOptions<T> {
  fieldValues: Ref<Record<string, FieldValuesState>>;
  /** True when the field's counts match the last run, or there is no run to compare with. */
  matchesLastRun: (name: string) => boolean;
  /** The field's pinned request, kept while it is recounted. */
  saveRequest: (name: string) => T;
  /** Puts back the request an unfinished recount replaced, so paging stays on it. */
  restoreRequest: (name: string, request: T) => void;
  cancelRequest: (name: string) => void;
  /** True when a settled recount asked nothing, so it brought no counts. */
  askedNothing?: (name: string) => boolean;
}

/** The locale key of each status, one text wherever it is shown. */
export const VALUES_STATUS_TEXT = {
  stale: "search.countsFromEarlierRun",
  refreshing: "search.updatingCounts",
  failed: "search.countsUpdateFailed",
} as const;

// `isLoading` drops at the first part, so only `settled` tells that every request ended.
const isFetchPending = (state: FieldValuesState | undefined): boolean =>
  !!state &&
  (state.isLoading || (state.generation !== undefined && state.settled !== state.generation));

/** Open fields' counts against the last run: stale, being counted, or a count that failed. */
export function useStaleFieldCounts<T>(options: StaleFieldCountsOptions<T>) {
  const { fieldValues } = options;
  const staleFields = ref(new Set<string>());
  const countingFields = ref(new Set<string>());
  const failedFields = ref(new Set<string>());
  // Fields whose first load failed, with its error: they have no counts to go back to, so no run can clear them.
  const uncountedFields = ref(new Map<string, string>());
  // An unfinished recount puts back the old list and the request it came from; a first load that showed nothing has none.
  const backups = ref<Record<string, RecountBackup<T>>>({}) as Ref<
    Record<string, RecountBackup<T>>
  >;
  // Fields being counted for a query that a run has already replaced.
  const outdated = new Set<string>();

  const clearStatus = (name: string) => {
    delete backups.value[name];
    outdated.delete(name);
    for (const fields of [staleFields, countingFields, failedFields, uncountedFields]) {
      fields.value.delete(name);
    }
  };

  const clearAll = () => {
    backups.value = {};
    outdated.clear();
    uncountedFields.value = new Map();
    for (const fields of [staleFields, countingFields, failedFields]) fields.value = new Set();
  };

  const markStale = (name: string) => {
    const matches = options.matchesLastRun(name);
    if (countingFields.value.has(name)) {
      if (matches) outdated.delete(name);
      else outdated.add(name);
      return;
    }
    if (uncountedFields.value.has(name)) return;
    if (!matches) {
      if (!failedFields.value.has(name)) staleFields.value.add(name);
      return;
    }
    staleFields.value.delete(name);
    if (failedFields.value.delete(name) && fieldValues.value[name]) {
      fieldValues.value[name].errMsg = "";
    }
  };

  /** Follows a field's first load, which has no older counts to keep. */
  const trackLoad = (name: string) => {
    if (countingFields.value.has(name)) return;
    outdated.delete(name);
    countingFields.value.add(name);
  };

  // One field, one request: the old counts stay dimmed until the new ones land.
  const recount = (name: string, start: () => void) => {
    const state = fieldValues.value[name];
    if (!uncountedFields.value.has(name) || state?.values.length) {
      backups.value[name] = {
        values: [...(state?.values ?? [])],
        hasMore: !!state?.hasMore,
        request: options.saveRequest(name),
      };
    }
    failedFields.value.delete(name);
    staleFields.value.delete(name);
    outdated.delete(name);
    start();
    countingFields.value.add(name);
  };

  const takeBackup = (name: string): boolean => {
    const backup = backups.value[name];
    const state = fieldValues.value[name];
    delete backups.value[name];
    if (!backup || !state) return false;
    state.values = backup.values;
    state.hasMore = backup.hasMore;
    options.restoreRequest(name, backup.request);
    return true;
  };

  const settle = (name: string) => {
    countingFields.value.delete(name);
    const newer = outdated.delete(name);
    const state = fieldValues.value[name];
    const recounted = !!backups.value[name];
    if (state?.errMsg || (recounted && options.askedNothing?.(name))) {
      const restored = takeBackup(name);
      if (!restored || uncountedFields.value.has(name)) {
        uncountedFields.value.set(name, state?.errMsg ?? "");
      }
      failedFields.value.add(name);
      return;
    }
    delete backups.value[name];
    uncountedFields.value.delete(name);
    // A marked field that only loaded its old request again is as old as before.
    const wasFailed = failedFields.value.delete(name);
    const wasStale = staleFields.value.delete(name);
    if (newer || ((wasFailed || wasStale) && !options.matchesLastRun(name))) {
      staleFields.value.add(name);
    }
  };

  watch(
    () => [...countingFields.value].filter((name) => !isFetchPending(fieldValues.value[name])),
    (settled) => settled.forEach(settle),
  );

  /** Stops a recount: old counts come back, read against the last run again; a field that never had any stays failed. */
  const cancelRecount = (name: string): boolean => {
    const firstError = uncountedFields.value.get(name);
    const retrying = firstError !== undefined && countingFields.value.has(name);
    if (!retrying && !backups.value[name]) return false;
    options.cancelRequest(name);
    countingFields.value.delete(name);
    outdated.delete(name);
    if (retrying) {
      failedFields.value.add(name);
      const stopped = { values: [], hasMore: false, isLoading: false, errMsg: firstError };
      Object.assign(fieldValues.value[name] ?? {}, stopped);
      takeBackup(name);
      return true;
    }
    takeBackup(name);
    Object.assign(fieldValues.value[name] ?? {}, { errMsg: "", isLoading: false });
    markStale(name);
    return true;
  };

  /** Ends a count whose request is gone, its old counts still marked; true when that count was a recount. */
  const dropCount = (name: string): boolean => {
    if (cancelRecount(name)) return true;
    if (countingFields.value.delete(name)) {
      outdated.delete(name);
      markStale(name);
    }
    return false;
  };

  const valuesStatus = (name: string): FieldValuesStatus | null => {
    if (countingFields.value.has(name)) {
      const state = fieldValues.value[name];
      const shown = !!state?.values.length || !!state?.hasValues;
      return shown || backups.value[name] || uncountedFields.value.has(name) ? "refreshing" : null;
    }
    if (failedFields.value.has(name)) return "failed";
    return staleFields.value.has(name) ? "stale" : null;
  };

  return {
    clearStatus,
    clearAll,
    markStale,
    trackLoad,
    recount,
    cancelRecount,
    dropCount,
    valuesStatus,
  };
}
