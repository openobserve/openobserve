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

import { computed, onBeforeUnmount, ref, shallowRef } from "vue";
import type { CachedAnswer, SelectionCache } from "../llmInsightsCache";
import { useInsightsLoad, type InsightsView } from "./useInsightsLoad";
import { useLLMStreamQuery } from "./useLLMStreamQuery";

/** One answer with everything said about it, so none of it can outlive or precede the rest. */
export interface ShownAnswer<V extends InsightsView, A> {
  view: V;
  /** null when the load failed. */
  answer: A | null;
  /** The server's reasons (maybe none) when the answer was cut short; null when it was whole. */
  partialReasons: string[] | null;
}

/**
 * The answer of a panel that asks on its own: cached, superseded by the next load, settled by the page's Cancel.
 * `isNamed`: whether a view is also the one the panel's own controls name. `isPending`: the panel waits for
 * the page to decide its next view, so it has not asked yet.
 */
export function useShownAnswer<V extends InsightsView, A>(
  cache: SelectionCache<CachedAnswer<A>>,
  isNamed: (view: V) => boolean = () => true,
  isPending: () => boolean = () => false,
) {
  const page = useInsightsLoad();
  const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
  const last = shallowRef<ShownAnswer<V, A> | null>(null);
  // A Cancel stopped the load that was to replace `last`.
  const isStopped = ref(false);
  const held = computed(() => (page.fits(last.value?.view) ? last.value : null));
  // null: nothing is known of what the page names, which a panel must not report as "none".
  const shown = computed(() =>
    held.value && !isStopped.value && isNamed(held.value.view) ? held.value : null,
  );
  const asking = ref(false);
  const loading = computed(() => asking.value || (page.isLoading() && !shown.value));
  let seq = 0;
  let lastRefreshKey: number | undefined;

  function show(next: ShownAnswer<V, A>) {
    last.value = next;
    isStopped.value = false;
  }
  function stop() {
    seq++;
    cancelAll();
    asking.value = false;
  }

  /**
   * Shows the answer for `view`; `ask` runs only when it is not cached or the page was refreshed. A view the
   * page no longer names asks nothing: the load under way brings the one it does. Nor does a panel that mounts
   * after a Cancel, whose query the header could not cancel; `isPicked`: the user asks for it on the panel.
   */
  async function load(
    view: V,
    cacheKey: string,
    ask: (run: (sql: string) => Promise<any[]>) => Promise<A>,
    isPicked = false,
  ) {
    if (!page.fits(view)) return;
    const forced = lastRefreshKey !== undefined && view.refreshKey !== lastRefreshKey;
    lastRefreshKey = view.refreshKey;
    stop();
    const cached = forced ? undefined : cache.get(cacheKey);
    if (cached) {
      const { answer, startTime, endTime } = cached;
      show({ view: { ...view, startTime, endTime }, answer, partialReasons: null });
      return;
    }
    if (page.isStopped() && !isPicked) return;
    const mine = seq;
    const signal = page.signal();
    const isLate = () => signal.aborted || mine !== seq;
    const generation = cache.getGeneration();
    asking.value = true;
    let answer: A | null = null;
    let partialReasons: string[] | null = null;
    let asked = false;
    try {
      answer = await ask((sql) => {
        // `ask` may wait before it queries; a load dropped meanwhile must not start one.
        if (isLate()) return new Promise(() => {});
        asked = true;
        return executeQuery(sql, view.startTime, view.endTime, "traces", {
          onIncomplete: (reasons) => (partialReasons = reasons),
        });
      });
    } catch (e) {
      if (!isLate()) console.error("[LLM Insights panel] fetch error", e);
    }
    if (isLate()) return;
    if (asked && answer !== null && !partialReasons) {
      cache.set(cacheKey, { answer, startTime: view.startTime, endTime: view.endTime }, generation);
    }
    show({ view, answer, partialReasons });
    asking.value = false;
  }

  // The answer before stays only where nothing newer was asked for: beside parts that did load it would pass for new.
  page.onEnd(() => {
    if (asking.value || isPending()) isStopped.value = true;
    stop();
  });
  onBeforeUnmount(stop);

  return { shown, held, loading, load, viewKey: page.viewKey };
}
