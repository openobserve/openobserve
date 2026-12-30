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

/** Module singleton: panels remount on every tab toggle, so a per-setup `Map` would never hit. */
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { onQueryPurge, quantizeRange } from "@/composables/query/queryClient";
import type { ShownInsights } from "./composables/useLLMInsights";
import type { InsightsView } from "./composables/useInsightsLoad";
import type { AttributionAnswer } from "./llmAttribution";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const MAX_ENTRIES = 60;
const cacheClearers = new Set<() => void>();

export function clearInsightsCaches(): void {
  for (const clear of cacheClearers) clear();
}

/** Matching trace IDs for a search filter, or null when truncated to use subquery fallback. */
export interface ResolvedSearchTraceIds {
  traceIds: string[] | null;
}

/** One KPI-strip result with the view it was asked for. */
export interface KpiSnapshot extends ShownInsights {
  view: InsightsView;
}

const BUCKET_MS = 60_000;

/**
 * Names a window in a cache key. That of a `period` ("1h", "calendar:day:0") moves with every visit, so it rounds
 * to the minute and carries the period, which tells it from another one that rounds to the same minutes. A picked
 * window, without a period, names its exact data.
 */
export function windowKey(start: number, end: number, period: string | null | undefined): string {
  if (!period) return `${start}-${end}`;
  const isMicros = String(Math.trunc(end)).length > 14;
  const bucket = isMicros ? BUCKET_MS * 1000 : BUCKET_MS;
  const span = end - start;
  // Keep exact bounds for sub-minute windows so disjoint short ranges never share a cached entry.
  const isShort = span > 0 && span < bucket;
  const { start: from, end: to } = isShort ? { start, end } : quantizeRange(start, end);
  return `${period}@${from}-${to}`;
}

export function selectionKey(
  org: string,
  stream: string,
  agent: string,
  start: number,
  end: number,
  period: string | null | undefined,
): string {
  return `${org}::${stream}::${agent}::${windowKey(start, end, period)}`;
}

/** A panel's answer with the window it was asked for, which a return within the same minute may differ from. */
export interface CachedAnswer<A> {
  answer: A;
  startTime: number;
  endTime: number;
}

/** Top errors' rows with the message expression they were grouped by, so a click selects the same spans. */
export interface TopErrorsAnswer {
  rows: any[];
  messageSql: string;
}

export type SelectionCache<T> = ReturnType<typeof createSelectionCache<T>>;

export function createSelectionCache<T>(ttlMs = MEDIUM_STALE_TIME) {
  const map = new Map<string, { value: T; expiresAt: number }>();
  let generation = 0;
  const clear = (): void => {
    generation++;
    map.clear();
  };
  cacheClearers.add(clear);
  // Drop entries on org switch and logout so no prior session's data survives.
  onQueryPurge(clear);

  const read = (key: string, touch = true): T | undefined => {
    const entry = map.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      map.delete(key);
      return undefined;
    }
    if (touch) {
      // Re-insert on read to maintain LRU eviction order.
      map.delete(key);
      map.set(key, entry);
    }
    return entry.value;
  };

  return {
    has: (key: string): boolean => read(key, false) !== undefined,
    get: (key: string): T | undefined => read(key, true),
    getGeneration: (): number => generation,
    set: (key: string, value: T, expectedGeneration?: number): void => {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return;
      const now = Date.now();
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= MAX_ENTRIES) {
        for (const [k, entry] of map) {
          if (now >= entry.expiresAt) map.delete(k);
        }
        if (map.size >= MAX_ENTRIES) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
      }
      map.set(key, { value, expiresAt: now + ttlMs });
    },
    clear,
  };
}

export const kpiCache = createSelectionCache<KpiSnapshot>();
export const topErrorsCache = createSelectionCache<CachedAnswer<TopErrorsAnswer>>();
export const panelTableCache = createSelectionCache<CachedAnswer<any[]>>();
export const costAttributionCache = createSelectionCache<CachedAnswer<AttributionAnswer>>();
export const releaseVersionsCache = createSelectionCache<GenAiAgentListItem[]>();
export const searchTraceIdsCache = createSelectionCache<ResolvedSearchTraceIds>();
