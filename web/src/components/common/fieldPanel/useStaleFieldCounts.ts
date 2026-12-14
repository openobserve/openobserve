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
  /** Puts back the request a failed recount replaced, so paging stays on it. */
  restoreRequest: (name: string, request: T) => void;
  /** True when a settled recount brought no counts; an error by default. */
  recountFailed?: (name: string, state: FieldValuesState) => boolean;
}

/** Open fields' counts against the last run: stale, being recounted, or a recount that failed. */
export function useStaleFieldCounts<T>(options: StaleFieldCountsOptions<T>) {
  const { fieldValues } = options;
  const recountFailed = options.recountFailed ?? ((_name, state) => !!state.errMsg);
  const staleFields = ref(new Set<string>());
  const recountingFields = ref(new Set<string>());
  const failedFields = ref(new Set<string>());
  // A failed recount puts back the old list and the request it came from.
  const backups: Record<string, RecountBackup<T>> = {};

  const clearStatus = (name: string) => {
    delete backups[name];
    staleFields.value.delete(name);
    recountingFields.value.delete(name);
    failedFields.value.delete(name);
  };

  const clearAll = () => {
    for (const name of Object.keys(backups)) delete backups[name];
    staleFields.value = new Set();
    recountingFields.value = new Set();
    failedFields.value = new Set();
  };

  // A run may land while a recount is out, so a settled recount is checked against the latest run.
  const markStale = (name: string) => {
    if (options.matchesLastRun(name)) {
      staleFields.value.delete(name);
      failedFields.value.delete(name);
    } else if (!failedFields.value.has(name)) {
      staleFields.value.add(name);
    }
  };

  const isRecounting = (name: string) => recountingFields.value.has(name);

  // One field, one request: the old counts stay dimmed until the new ones land.
  const recount = (name: string, start: () => void) => {
    const state = fieldValues.value[name];
    backups[name] = {
      values: [...(state?.values ?? [])],
      hasMore: !!state?.hasMore,
      request: options.saveRequest(name),
    };
    failedFields.value.delete(name);
    start();
    recountingFields.value.add(name);
  };

  watch(
    () => [...recountingFields.value].filter((name) => !fieldValues.value[name]?.isLoading),
    (settled) => {
      for (const name of settled) {
        recountingFields.value.delete(name);
        const state = fieldValues.value[name];
        const backup = backups[name];
        delete backups[name];
        if (!state || !backup || !recountFailed(name, state)) {
          markStale(name);
          continue;
        }
        failedFields.value.add(name);
        state.values = backup.values;
        state.hasMore = backup.hasMore;
        options.restoreRequest(name, backup.request);
      }
    },
  );

  const valuesStatus = (name: string): FieldValuesStatus | null => {
    if (recountingFields.value.has(name)) return "refreshing";
    if (failedFields.value.has(name)) return "failed";
    return staleFields.value.has(name) ? "stale" : null;
  };

  return { clearStatus, clearAll, markStale, isRecounting, recount, valuesStatus };
}
