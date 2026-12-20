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

import { ref, shallowRef, type Ref } from "vue";
import { loadMetricNamesInWindow, STATS_LAG_SECONDS } from "@/utils/metrics/metricNamesInWindow";

export type DataNamesStatus = "idle" | "pending" | "ready" | "failed";

/** Window changes arrive in bursts (a picker drag, a zoom); only the last one is asked. */
export const DATA_NAMES_DEBOUNCE_MS = 250;

/** A hung request would leave the facet counts counting forever. */
export const DATA_NAMES_TIMEOUT_MS = 20_000;

/** Answers kept per (org, window); a revisit of a window is served from memory. */
const DATA_NAMES_CACHE_SIZE = 10;

interface DataNamesSource {
  org: Ref<string>;
  /** The grid's window, in microseconds. */
  range: () => { start_time: number; end_time: number };
  /** Off means no request is made and none is left in flight. */
  enabled: () => boolean;
}

interface ScheduleOptions {
  /** Ask again even if this window was answered before. */
  force?: boolean;
}

/** The names of the metrics with data in the grid's window, from one request off the render path. */
export function useMetricDataNames(source: DataNamesSource) {
  const names = shallowRef<ReadonlySet<string> | null>(null);
  const status = ref<DataNamesStatus>("idle");

  const cache = new Map<string, ReadonlySet<string>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let forceNext = false;

  const keyOf = (range: { start_time: number; end_time: number }) =>
    `${source.org.value}|${range.start_time}|${range.end_time}`;

  const stopRequest = () => {
    if (timeout) clearTimeout(timeout);
    timeout = null;
    controller?.abort();
    controller = null;
  };

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    forceNext = false;
  };

  const remember = (key: string, answer: ReadonlySet<string>) => {
    cache.delete(key);
    cache.set(key, answer);
    if (cache.size > DATA_NAMES_CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  };

  /** What this holds describes another window or org: drop it and any request for it. */
  const reset = () => {
    stopRequest();
    stopTimer();
    names.value = null;
    status.value = "idle";
  };

  /** Off: nothing in flight, nothing scheduled; the answer in hand stays for when it is on again. */
  const cancel = () => {
    stopRequest();
    stopTimer();
    if (status.value === "pending") status.value = names.value ? "ready" : "idle";
  };

  const run = async (force: boolean) => {
    if (!source.enabled()) return;
    const range = source.range();
    // An unset window would list nothing, and every count would read as a settled zero.
    if (!range.end_time) return;
    const key = keyOf(range);
    const hit = force ? undefined : cache.get(key);
    if (hit) {
      remember(key, hit);
      names.value = hit;
      status.value = "ready";
      return;
    }

    stopRequest();
    const mine = new AbortController();
    controller = mine;
    let timedOut = false;
    timeout = setTimeout(() => {
      timedOut = true;
      mine.abort();
    }, DATA_NAMES_TIMEOUT_MS);

    // A refresh keeps the answer on screen until the new one lands.
    if (!force || !names.value) status.value = "pending";
    try {
      const listed = await loadMetricNamesInWindow(
        {
          org_identifier: source.org.value,
          start_time: Math.floor(range.start_time / 1e6),
          end_time: Math.floor(range.end_time / 1e6),
          signal: mine.signal,
        },
        { startLagSeconds: STATS_LAG_SECONDS },
      );
      if (controller !== mine) return;
      const answer = new Set(listed.map(String));
      remember(key, answer);
      names.value = answer;
      status.value = "ready";
    } catch {
      // Aborted by a newer window or org: the one that replaced it owns the state.
      if (controller !== mine || (mine.signal.aborted && !timedOut)) return;
      names.value = null;
      status.value = "failed";
    } finally {
      if (controller === mine) {
        controller = null;
        if (timeout) clearTimeout(timeout);
        timeout = null;
      }
    }
  };

  /** Asks after the debounce; calls inside it collapse into one. */
  const schedule = (opts?: ScheduleOptions) => {
    if (!source.enabled()) return;
    forceNext = forceNext || !!opts?.force;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const force = forceNext;
      forceNext = false;
      void run(force);
    }, DATA_NAMES_DEBOUNCE_MS);
  };

  return { names, status, schedule, reset, cancel };
}
