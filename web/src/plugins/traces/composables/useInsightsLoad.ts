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

import { inject, onBeforeUnmount, provide, ref, watch, type InjectionKey } from "vue";
import { useAiCancelViewState, useAiViewKey } from "@/enterprise/composables/useAiCancelView";

/** What a result was asked for. It travels with the result: drills, restores and Cancel read it from there. */
export interface InsightsView {
  /** What the page stood on when it asked: organization, stream, scope, filters and picked range. */
  key: string;
  /** Names the same data in the page's caches. */
  cacheKey: string;
  stream: string;
  /** Bare scope predicate (agent + filters); "" for the whole stream. */
  scope: string;
  /** `scope` with the page filter as a subquery, not as the trace ids it matched in this window. */
  rawScope: string;
  startTime: number;
  endTime: number;
  refreshKey: number;
  /** Set for the usage panels: whether only agent spans carry some of the window's usage. */
  includeAgentOnly?: boolean;
}

/** Keeps the object of an unchanged view, so handing it down again reloads nothing. */
export const sameView = <V extends InsightsView>(next: V, prev: V | undefined): V =>
  prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;

export interface InsightsLoad {
  /** The page load a request belongs to. An answer that arrives after it is aborted is dropped. */
  signal: () => AbortSignal;
  /** `InsightsView.key` of what the page stands on now. */
  viewKey: () => string;
  /** Whether a result asked for `view` may show: only while the page names that view. Nothing else decides. */
  fits: (view: Pick<InsightsView, "key"> | null | undefined) => boolean;
  /** The page loads, so a panel with nothing that fits is waiting for it. */
  isLoading: () => boolean;
  /** The last load was ended and none began since: a panel that mounts now would ask outside of any load. */
  isStopped: () => boolean;
  /** Runs when the load ends, to stop requests and settle what is shown. */
  onEnd: (handler: () => void) => void;
}

const INSIGHTS_LOAD: InjectionKey<InsightsLoad> = Symbol("insightsLoad");

/** The page's one load token: `end` (Cancel, another organization, leaving) drops every answer still on its way. */
export function provideInsightsLoad(selection: () => unknown, isLoading: () => boolean) {
  const page = useAiCancelViewState();
  useAiViewKey(selection);
  const handlers = new Set<() => void>();
  let controller = new AbortController();
  let closed = false;
  const stopped = ref(false);
  watch(isLoading, (loading) => loading && (stopped.value = false), { flush: "sync" });

  function end() {
    stopped.value = true;
    controller.abort();
    if (!closed) controller = new AbortController();
    handlers.forEach((handler) => handler());
  }

  const viewKey = () => page?.viewKey() ?? JSON.stringify(selection());
  const load: InsightsLoad = {
    signal: () => controller.signal,
    viewKey,
    fits: (view) => view?.key === viewKey(),
    isLoading,
    isStopped: () => stopped.value,
    onEnd: (handler) => {
      handlers.add(handler);
      onBeforeUnmount(() => handlers.delete(handler));
    },
  };
  provide(INSIGHTS_LOAD, load);
  onBeforeUnmount(() => {
    closed = true;
    end();
  });
  return { ...load, end };
}

/** The page load, for the panels that ask on their own; outside the page nothing ends it. */
export function useInsightsLoad(): InsightsLoad {
  return inject(
    INSIGHTS_LOAD,
    () => ({
      signal: () => new AbortController().signal,
      viewKey: () => "",
      fits: (view) => !!view,
      isLoading: () => false,
      isStopped: () => false,
      onEnd: () => {},
    }),
    true,
  );
}
