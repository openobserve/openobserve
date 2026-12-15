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

import { inject, onBeforeUnmount, provide, ref, watch, type InjectionKey, type Ref } from "vue";

interface AiCancelViewContext {
  /** The view changed before Cancel, so its data never loaded: the body shows the cancelled state. */
  cancelled: Ref<boolean>;
  /** Bumped by every Cancel, so the stamp freezes. */
  cancelCount: Ref<number>;
  /** The cancelled state's Refresh. */
  refresh: () => void;
  onRefresh: () => void;
  onCancel: () => void;
  addViewKey: (key: () => unknown) => () => void;
  addCancelHandler: (handler: () => void) => () => void;
}

const AI_CANCEL_VIEW: InjectionKey<AiCancelViewContext> = Symbol("aiCancelView");

/** Cancel rule: a cancelled Refresh keeps the data and its stamp; a cancelled view change clears both (AiCancelGate). */
export function provideAiCancelView(source: {
  isLoading: () => boolean;
  /** The page's own view inputs; descendants add theirs with `useAiViewKey`. */
  viewKey?: () => unknown;
  refresh: () => void;
}) {
  const keys = new Set<() => unknown>();
  const cancelHandlers = new Set<() => void>();
  const viewKey = () => JSON.stringify([source.viewKey?.(), ...[...keys].map((key) => key())]);

  const cancelled = ref(false);
  const cancelCount = ref(0);
  let shownView: string | null = null;
  let cancelPending = false;

  watch(source.isLoading, (loading, wasLoading) => {
    if (loading) {
      cancelled.value = false;
      cancelPending = false;
      return;
    }
    if (wasLoading && !cancelPending) shownView = viewKey();
  });

  // An idle page shows its current view, even one restored from a cache without a load.
  function onRefresh() {
    if (!source.isLoading() && !cancelled.value) shownView = viewKey();
  }

  function onCancel() {
    cancelPending = true;
    cancelled.value = shownView !== viewKey();
    cancelCount.value++;
    cancelHandlers.forEach((handler) => handler());
  }

  const refresh = () => {
    onRefresh();
    source.refresh();
  };

  provide(AI_CANCEL_VIEW, {
    cancelled,
    cancelCount,
    refresh,
    onRefresh,
    onCancel,
    addViewKey: (key) => {
      keys.add(key);
      return () => keys.delete(key);
    },
    addCancelHandler: (handler) => {
      cancelHandlers.add(handler);
      return () => cancelHandlers.delete(handler);
    },
  });

  return { cancelled, refresh };
}

/** Adds a descendant's view inputs (scope, filter, page, sort) to the page's Cancel rule. */
export function useAiViewKey(key: () => unknown) {
  const ctx = inject(AI_CANCEL_VIEW, null);
  if (!ctx) return;
  onBeforeUnmount(ctx.addViewKey(key));
}

/** Runs a descendant's own cancel with the page's, for panels that load on their own. */
export function useAiOnCancel(handler: () => void) {
  const ctx = inject(AI_CANCEL_VIEW, null);
  if (!ctx) return;
  onBeforeUnmount(ctx.addCancelHandler(handler));
}

export function useAiCancelViewState() {
  return inject(AI_CANCEL_VIEW, null);
}
