// Copyright 2026 OpenObserve Inc.

import { computed, ref, watch, type Ref } from "vue";
import type { FieldValuesStatus } from "./fieldPanel.types";

export interface RefreshQueueOptions {
  expandedFields: Ref<string[]>;
  /** Must stay "refreshing" until the whole request ends, not only its first part. */
  statusOf: (name: string) => FieldValuesStatus | null;
  /** Must set the status to "refreshing" before it returns; otherwise the queue passes the field. */
  refresh: (name: string) => void;
  cancel: (name: string) => void;
}

export interface RefreshAllState {
  open: number;
  /** Open fields with old counts, the failed ones included. */
  old: number;
  failed: number;
  /** Null while no refresh is running. */
  progress: { current: number; total: number } | null;
}

/** Refreshes the open fields with old counts one after another. */
export function useRefreshQueue({
  expandedFields,
  statusOf,
  refresh,
  cancel,
}: RefreshQueueOptions) {
  const running = ref<string | null>(null);
  const waiting = ref<string[]>([]);
  // Fields the queue is done with, refreshed or not, so the total stays the same to the end.
  const passed = ref(0);

  const isOpen = (name: string) => expandedFields.value.includes(name);
  const isFailed = (name: string) => statusOf(name) === "failed";
  const isOld = (name: string) => statusOf(name) === "stale" || isFailed(name);

  const runNext = () => {
    running.value = null;
    while (waiting.value.length) {
      const [next, ...rest] = waiting.value;
      waiting.value = rest;
      if (isOld(next)) {
        refresh(next);
        if (statusOf(next) === "refreshing") {
          running.value = next;
          return;
        }
      }
      passed.value += 1;
    }
    passed.value = 0;
  };

  const runningEnded = () =>
    running.value !== null && (!isOpen(running.value) || statusOf(running.value) !== "refreshing");

  watch([() => [...expandedFields.value], runningEnded], ([, ended]) => {
    waiting.value = waiting.value.filter(isOpen);
    if (!ended || running.value === null) return;
    if (isOpen(running.value)) passed.value += 1;
    runNext();
  });

  const refreshAll = (order: string[]) => {
    if (running.value !== null) return;
    const old = expandedFields.value.filter(isOld);
    // An open field can be off the list (another page, a field search), so it goes last.
    waiting.value = [
      ...order.filter((name) => old.includes(name)),
      ...old.filter((name) => !order.includes(name)),
    ];
    runNext();
  };

  const stop = () => {
    const name = running.value;
    running.value = null;
    waiting.value = [];
    passed.value = 0;
    if (name !== null) cancel(name);
  };

  const refreshAllState = computed<RefreshAllState>(() => ({
    open: expandedFields.value.length,
    old: expandedFields.value.filter(isOld).length,
    failed: expandedFields.value.filter(isFailed).length,
    progress:
      running.value === null
        ? null
        : { current: passed.value + 1, total: passed.value + 1 + waiting.value.length },
  }));

  return { refreshAll, stop, refreshAllState };
}
