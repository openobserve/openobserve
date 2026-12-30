// Copyright 2026 OpenObserve Inc.

import { watch, type Ref } from "vue";

/**
 * Drops selected ids the table no longer shows. It reconciles once loading has finished, whether
 * it succeeded or failed, so an in-flight refresh never wipes the selection.
 */
export function usePruneSelection(
  selected: Ref<string[]>,
  visibleIds: () => string[],
  settled: () => boolean,
) {
  watch([visibleIds, settled], ([ids, ready]) => {
    if (!ready || !selected.value.length) return;
    const visible = new Set(ids);
    const kept = selected.value.filter((id) => visible.has(id));
    if (kept.length !== selected.value.length) selected.value = kept;
  });
}
