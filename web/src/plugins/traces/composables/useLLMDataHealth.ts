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

import { getCurrentScope, onScopeDispose, ref } from "vue";
import { isAxiosError } from "axios";
import {
  getDataHealth,
  type DataHealthCheckId,
  type DataHealthParams,
  type DataHealthResponse,
} from "@/services/gen-ai-data-health.service";
import { bucketRange, createSelectionCache } from "../llmInsightsCache";
import { isCancelledRequest } from "./useLLMStreamQuery";
import type { TimeWindow } from "../llmDataTrust.utils";

export type DataHealthSamples = Partial<Record<DataHealthCheckId, string[]>>;

interface CachedDataHealth {
  data: DataHealthResponse;
  checkedWindow: TimeWindow;
  params: DataHealthParams;
}

const dataHealthCache = createSelectionCache<CachedDataHealth>();

function cacheKey(orgId: string, p: DataHealthParams): string {
  const { start, end } = bucketRange(p.start_time, p.end_time);
  return JSON.stringify([
    orgId,
    p.stream_name,
    p.agent || "",
    p.agent_id || "",
    p.env || "",
    p.version || "",
    start,
    end,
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

const spanOf = (p?: DataHealthParams) => (p ? p.end_time - p.start_time : 0);

/** Sample trace ids per check, as the server returned them. */
function samplesOf(res: DataHealthResponse): DataHealthSamples {
  return Object.fromEntries(res.checks.map((c) => [c.id, c.samples ?? []]));
}

/** Samples cost a query per failing check, so they load on demand unless a load sets `include_samples`. */
export function useLLMDataHealth() {
  const health = ref<DataHealthResponse | null>(null);
  /** The window `health` was checked over, so links can open the same window. */
  const checkedWindow = ref<TimeWindow | null>(null);
  const loading = ref(false);
  const error = ref(false);
  /** The last load failed with 404: the server predates the data health endpoint. */
  const unsupported = ref(false);
  /** Samples per check for the last fetched scope + window; null until requested. */
  const samples = ref<DataHealthSamples | null>(null);
  const samplesLoading = ref(false);
  let seq = 0;
  let samplesSeq = 0;
  let healthController: AbortController | null = null;
  let samplesController: AbortController | null = null;
  type Scope = { orgId: string; params: DataHealthParams };
  let last: Scope | null = null;
  let lastKey = "";
  interface Shown {
    health: DataHealthResponse | null;
    checkedWindow: TimeWindow | null;
    key: string;
    last: Scope | null;
    samples: DataHealthSamples | null;
    error: boolean;
    unsupported: boolean;
  }
  const NOTHING_SHOWN: Shown = {
    health: null,
    checkedWindow: null,
    key: "",
    last: null,
    samples: null,
    error: false,
    unsupported: false,
  };
  // What showed before the load in flight; Cancel puts it back so samples match the restored check.
  let shown = NOTHING_SHOWN;
  // The load in flight is for another selection than `shown`, not a refresh of it.
  let selectionChanged = false;

  function clearSamples() {
    samplesSeq++;
    samplesController?.abort();
    samplesController = null;
    samples.value = null;
    samplesLoading.value = false;
  }

  async function fetchHealth(orgId: string, params: DataHealthParams): Promise<void> {
    if (!orgId || !params.stream_name || !params.start_time || !params.end_time) {
      reset();
      return;
    }
    const key = scopeKey(orgId, params);
    const ck = cacheKey(orgId, params);
    const withSamples = !!params.include_samples;
    const cached = !params.refresh && !withSamples ? dataHealthCache.get(ck) : undefined;
    if (cached !== undefined) {
      healthController?.abort();
      healthController = null;
      seq++;
      clearSamples();
      lastKey = key;
      last = { orgId, params: cached.params };
      health.value = cached.data;
      checkedWindow.value = cached.checkedWindow;
      loading.value = false;
      error.value = false;
      unsupported.value = false;
      return;
    }
    if (!loading.value)
      shown = {
        health: health.value,
        checkedWindow: checkedWindow.value,
        key: lastKey,
        last,
        samples: samples.value,
        error: error.value,
        unsupported: unsupported.value,
      };
    // A refresh of a selection that never answered must not put the one before it back.
    else if (selectionChanged) shown = NOTHING_SHOWN;
    selectionChanged = !params.refresh || spanOf(params) !== spanOf(last?.params);
    if (key !== lastKey) {
      // Another scope's answer must not show while this one loads.
      health.value = null;
      checkedWindow.value = null;
      lastKey = key;
    }
    const mine = ++seq;
    const cacheGen = dataHealthCache.getGeneration();
    healthController?.abort();
    const controller = new AbortController();
    healthController = controller;
    const baseParams: DataHealthParams = { ...params, include_samples: false };
    last = { orgId, params: baseParams };
    clearSamples();
    loading.value = true;
    error.value = false;
    unsupported.value = false;
    try {
      const res = await getDataHealth(
        orgId,
        { ...baseParams, include_samples: withSamples },
        controller.signal,
      );
      if (mine !== seq || controller.signal.aborted) return;
      const window: TimeWindow = { start: params.start_time, end: params.end_time };
      dataHealthCache.set(
        ck,
        { data: res.data, checkedWindow: window, params: baseParams },
        cacheGen,
      );
      health.value = res.data;
      checkedWindow.value = window;
      if (withSamples) samples.value = samplesOf(res.data);
    } catch (e) {
      if (mine !== seq || controller.signal.aborted || isCancelledRequest(e)) return;
      console.error("LLM data health fetch error:", e);
      health.value = null;
      checkedWindow.value = null;
      error.value = true;
      unsupported.value = isAxiosError(e) && e.response?.status === 404;
    } finally {
      if (mine === seq) {
        if (healthController === controller) healthController = null;
        loading.value = false;
      }
    }
  }

  function cancel() {
    if (samplesLoading.value || samplesController) clearSamples();
    if (!loading.value) return;
    seq++;
    healthController?.abort();
    healthController = null;
    loading.value = false;
    health.value = shown.health;
    checkedWindow.value = shown.checkedWindow;
    error.value = shown.error;
    unsupported.value = shown.unsupported;
    lastKey = shown.key;
    last = shown.last;
    clearSamples();
    samples.value = shown.samples;
  }

  /** Sample trace ids for the last scope + window; a no-op once loaded or loading. */
  async function fetchSamples(): Promise<void> {
    if (!last || samples.value !== null || samplesLoading.value) return;
    const { orgId, params } = last;
    const mine = ++samplesSeq;
    samplesController?.abort();
    const controller = new AbortController();
    samplesController = controller;
    samplesLoading.value = true;
    try {
      const res = await getDataHealth(
        orgId,
        { ...params, include_samples: true },
        controller.signal,
      );
      if (mine !== samplesSeq || controller.signal.aborted) return;
      samples.value = samplesOf(res.data);
    } catch (e) {
      if (mine !== samplesSeq || controller.signal.aborted || isCancelledRequest(e)) return;
      console.error("LLM data health samples fetch error:", e);
      samples.value = {};
    } finally {
      if (mine === samplesSeq) {
        if (samplesController === controller) samplesController = null;
        samplesLoading.value = false;
      }
    }
  }

  function reset() {
    seq++;
    healthController?.abort();
    healthController = null;
    last = null;
    lastKey = "";
    clearSamples();
    health.value = null;
    checkedWindow.value = null;
    loading.value = false;
    error.value = false;
    unsupported.value = false;
  }

  if (getCurrentScope()) onScopeDispose(reset);

  return {
    health,
    checkedWindow,
    loading,
    error,
    unsupported,
    samples,
    samplesLoading,
    fetchHealth,
    fetchSamples,
    reset,
    cancel,
  };
}
