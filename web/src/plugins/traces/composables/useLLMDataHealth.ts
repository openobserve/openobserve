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

import { computed, getCurrentScope, onScopeDispose, ref, shallowRef } from "vue";
import { isAxiosError } from "axios";
import {
  getDataHealth,
  type DataHealthCheckId,
  type DataHealthParams,
  type DataHealthResponse,
} from "@/services/gen-ai-data-health.service";
import { createSelectionCache, windowKey } from "../llmInsightsCache";
import type { InsightsView } from "./useInsightsLoad";
import { isCancelledRequest } from "./useLLMStreamQuery";
import type { TimeWindow } from "../llmDataTrust.utils";

export type DataHealthSamples = Partial<Record<DataHealthCheckId, string[]>>;

interface CachedDataHealth {
  data: DataHealthResponse;
  checkedWindow: TimeWindow;
  params: DataHealthParams;
}

const dataHealthCache = createSelectionCache<CachedDataHealth>();

function cacheKey(orgId: string, p: DataHealthParams, period: string | null | undefined): string {
  return JSON.stringify([
    orgId,
    p.stream_name,
    p.agent || "",
    p.agent_id || "",
    p.env || "",
    p.version || "",
    windowKey(p.start_time, p.end_time, period),
  ]);
}

/** What a response describes: org, scope and window, but not `refresh`. */
function scopeKey(orgId: string, p: DataHealthParams): string {
  return JSON.stringify([
    orgId,
    p.stream_name,
    p.agent,
    p.agent_id,
    p.env,
    p.version,
    p.start_time,
    p.end_time,
  ]);
}

/** Sample trace ids per check, as the server returned them. */
function samplesOf(res: DataHealthResponse): DataHealthSamples {
  return Object.fromEntries(res.checks.map((c) => [c.id, c.samples ?? []]));
}

/**
 * Samples cost a query per failing check, so they load on demand unless a load sets `include_samples`.
 * `fits` says whether a check asked for a view of the page may show on it now; `numbers` is the view of the
 * totals on the page, which a check stands beside.
 */
export function useLLMDataHealth(
  fits: (view: { key: string }) => boolean = () => true,
  numbers: () => Pick<InsightsView, "key" | "startTime" | "endTime"> | null = () => null,
) {
  interface ShownHealth {
    /** `scopeKey` of the request it answers. */
    key: string;
    /** The page's view it was asked for. */
    viewKey: string;
    orgId: string;
    params: DataHealthParams;
    /** null when the check failed. */
    data: DataHealthResponse | null;
    window: TimeWindow;
    /** The window its load asked for; a cached check is up to a minute older. */
    asked: TimeWindow;
    unsupported: boolean;
    /** Per check; null until requested. */
    samples: DataHealthSamples | null;
  }
  // The last check that answered. It shows only while it is the one wanted, and stays for a Cancel until then.
  const last = shallowRef<ShownHealth | null>(null);
  // The check of the numbers on the page, once one that answered before its own numbers replaced it.
  let ofNumbers: ShownHealth | null = null;
  const wanted = shallowRef({ key: "", viewKey: "" });
  const shown = computed(() => {
    const held = last.value;
    return held && held.key === wanted.value.key && fits({ key: held.viewKey }) ? held : null;
  });
  const loading = ref(false);
  const samplesRunning = ref(false);
  /** Samples per check for the shown check; null until requested. */
  const samples = computed(() => shown.value?.samples ?? null);
  // Another check's samples can only be asked for once it answers.
  const samplesLoading = computed(() => samplesRunning.value || (loading.value && !shown.value));
  const health = computed(() => shown.value?.data ?? null);
  /** The window `health` was checked over, so links can open the same window. */
  const checkedWindow = computed(() => (health.value ? shown.value!.window : null));
  /** The stream `health` was checked on, for the same links. */
  const checkedStream = computed(() => (health.value ? shown.value!.params.stream_name : ""));
  const error = computed(() => !loading.value && !!shown.value && !shown.value.data);
  /** The last load failed with 404: the server predates the data health endpoint. */
  const unsupported = computed(() => error.value && shown.value!.unsupported);
  let healthController: AbortController | null = null;
  let samplesController: AbortController | null = null;

  function stopSamples() {
    samplesController?.abort();
    samplesController = null;
    samplesRunning.value = false;
  }

  function isOfNumbers(check: ShownHealth | null) {
    const view = numbers();
    return (
      !!check &&
      !!view &&
      check.viewKey === view.key &&
      check.asked.start === view.startTime &&
      check.asked.end === view.endTime
    );
  }

  function replaceLast(next: ShownHealth | null) {
    if (isOfNumbers(last.value)) ofNumbers = last.value;
    last.value = next;
  }

  function show(next: ShownHealth | null) {
    healthController?.abort();
    healthController = null;
    loading.value = false;
    stopSamples();
    replaceLast(next);
    wanted.value = { key: next?.key ?? "", viewKey: next?.viewKey ?? "" };
  }

  async function fetchHealth(
    orgId: string,
    params: DataHealthParams,
    { viewKey = "", period }: { viewKey?: string; period?: string | null } = {},
  ): Promise<void> {
    if (!orgId || !params.stream_name || !params.start_time || !params.end_time) {
      reset();
      return;
    }
    const { refresh, include_samples: withSamples = false } = params;
    const key = scopeKey(orgId, params);
    const ck = cacheKey(orgId, params, period);
    const window: TimeWindow = { start: params.start_time, end: params.end_time };
    const isWanted = key === wanted.value.key;
    wanted.value = { key, viewKey };
    // A page filter does not narrow the check, so the one shown or running answers the new view too.
    if (!refresh && !withSamples && isWanted) {
      if (loading.value) return;
      if (last.value?.data) {
        replaceLast({ ...last.value, viewKey });
        return;
      }
    }
    const cached = !refresh && !withSamples ? dataHealthCache.get(ck) : undefined;
    if (cached !== undefined) {
      show({
        key,
        viewKey,
        orgId,
        params: cached.params,
        data: cached.data,
        window: cached.checkedWindow,
        asked: window,
        unsupported: false,
        samples: null,
      });
      return;
    }
    const cacheGen = dataHealthCache.getGeneration();
    healthController?.abort();
    stopSamples();
    const controller = new AbortController();
    healthController = controller;
    const baseParams: DataHealthParams = { ...params, include_samples: false };
    loading.value = true;
    const answered = (data: DataHealthResponse | null, isUnsupported = false) =>
      show({
        key,
        viewKey: wanted.value.viewKey,
        orgId,
        params: baseParams,
        data,
        window,
        asked: window,
        unsupported: isUnsupported,
        samples: data && withSamples ? samplesOf(data) : null,
      });
    try {
      const { data } = await getDataHealth(
        orgId,
        { ...baseParams, include_samples: withSamples },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      dataHealthCache.set(ck, { data, checkedWindow: window, params: baseParams }, cacheGen);
      answered(data);
    } catch (e) {
      if (controller.signal.aborted || isCancelledRequest(e)) return;
      console.error("LLM data health fetch error:", e);
      answered(null, isAxiosError(e) && e.response?.status === 404);
    }
  }

  /** Stops the running check; the last one is the one wanted again. */
  function cancel() {
    stopSamples();
    if (loading.value) show(last.value);
  }

  /** The page's Cancel: of the last checks, only the one of the numbers that stay on the page stays with them. */
  function keepOfNumbers() {
    show([last.value, ofNumbers].find(isOfNumbers) ?? null);
  }

  /** Sample trace ids for the shown check; a no-op once loaded or loading. */
  async function fetchSamples(): Promise<void> {
    const check = shown.value;
    if (!check || samples.value !== null || samplesLoading.value) return;
    const controller = new AbortController();
    samplesController = controller;
    samplesRunning.value = true;
    let loaded: DataHealthSamples = {};
    try {
      const res = await getDataHealth(
        check.orgId,
        { ...check.params, include_samples: true },
        controller.signal,
      );
      loaded = samplesOf(res.data);
    } catch (e) {
      if (!controller.signal.aborted) console.error("LLM data health samples fetch error:", e);
    }
    if (controller.signal.aborted) return;
    stopSamples();
    last.value = { ...check, viewKey: last.value!.viewKey, samples: loaded };
  }

  function reset() {
    show(null);
    ofNumbers = null;
  }

  if (getCurrentScope()) onScopeDispose(reset);

  return {
    health,
    checkedWindow,
    checkedStream,
    loading,
    error,
    unsupported,
    samples,
    samplesLoading,
    fetchHealth,
    fetchSamples,
    reset,
    cancel,
    keepOfNumbers,
  };
}
