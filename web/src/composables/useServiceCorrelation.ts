// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref, computed } from "vue";
import { gt } from "@/types/i18n";
import { useStore } from "vuex";
import { omit } from "lodash-es";
import { featureState } from "@/utils/featureGate";
import { queryClient } from "@/composables/query/queryClient";
import { correlationQuery } from "@/services/service_streams.queries";
import serviceStreamsApi from "@/services/service_streams";
import settingsApi from "@/services/settings";
import { SERVICE_GROUP_ID } from "@/plugins/correlation/correlationVersions";
import type {
  ServiceMetadata,
  FieldAlias,
  CorrelationRequest,
  ServiceIdentityConfig,
  StreamInfo,
} from "@/services/service_streams";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";
import type {
  TelemetryContext,
  TelemetryType,
  CorrelationResult,
} from "@/utils/telemetryCorrelation";
import {
  extractSemanticDimensions,
  generateCorrelationQueries,
  filterDimensionsForCorrelation,
} from "@/utils/telemetryCorrelation";
import {
  loadIdentityConfig,
  clearIdentityConfigCache,
  clearAllIdentityConfigCache,
} from "@/utils/identityConfig";
import type { ServiceDetectionConfig } from "@/ts/interfaces/traces/serviceDetection.types";
import {
  loadSemanticGroups as loadSemanticGroupsCached,
  getCachedSemanticGroups,
  clearSemanticGroupsCache,
  clearSemanticGroupsCacheForOrg,
  getSemanticGroupsCacheStatus as readSemanticGroupsCacheStatus,
  SEMANTIC_GROUPS_CACHE_TTL_MS,
} from "@/utils/semanticGroupsCache";

// ---------------------------------------------------------------------------
// Key fields config — per-stream-type pinned fields (fields + groups)
// ---------------------------------------------------------------------------

export interface KeyFieldsSpec {
  fields: string[];
  groups: string[];
  service_detection?: ServiceDetectionConfig;
}
export type KeyFieldsConfig = Record<string, KeyFieldsSpec>;

export interface FieldGroupingConfig {
  prefix_aliases: Record<string, string>;
  group_labels: Record<string, string>;
}

interface KeyFieldsCacheEntry {
  data: KeyFieldsConfig;
  timestamp: number;
}

interface FieldGroupingCacheEntry {
  data: FieldGroupingConfig;
  timestamp: number;
}

const keyFieldsGlobalCache = new Map<string, KeyFieldsCacheEntry>();
const pendingKeyFieldsRequests = new Map<string, Promise<KeyFieldsConfig>>();

const fieldGroupingGlobalCache = new Map<string, FieldGroupingCacheEntry>();
const pendingFieldGroupingRequests = new Map<string, Promise<FieldGroupingConfig>>();

export interface RelatedTelemetryOptions {
  checkData?: boolean;
  /** With `checkData`, only these metric streams are checked. */
  checkStreams?: string[];
  /** Semantic dimensions the user chose, over the record's own. */
  place?: Record<string, string> | null;
  /** Without a match, look for the record's service wherever it runs. */
  orByName?: boolean;
  /** Cancels the request; the call then rejects instead of reporting a failure. */
  signal?: AbortSignal;
  /** Gets the settings this lookup uses, for `isLookupCurrent`. */
  onSettings?: (settings: LookupSettings) => void;
}

/** The settings a lookup used, each under its cache key, and when the first of them is due again. */
export interface LookupSettings {
  used: [queryKey: readonly unknown[], data: FieldAlias[] | ServiceIdentityConfig][];
  expiresAt: number;
}

function lookupSettings(
  org: string,
  groups: FieldAlias[],
  identity: ServiceIdentityConfig,
): LookupSettings {
  const used: LookupSettings["used"] = [
    [serviceStreamKeys.semanticGroups(org), groups],
    [serviceStreamKeys.identityConfig(org), identity],
  ];
  const loadedAt = used.map(([key]) => queryClient.getQueryState(key)?.dataUpdatedAt ?? 0);
  return { used, expiresAt: Math.min(...loadedAt) + SEMANTIC_GROUPS_CACHE_TTL_MS };
}

/** Whether the settings are not due and still the cached ones; a fallback for failed settings never is. */
export function isLookupCurrent({ used, expiresAt }: LookupSettings): boolean {
  return (
    Date.now() < expiresAt &&
    used.every(([key, data]) => {
      const state = queryClient.getQueryState(key);
      return state?.data === data && !state?.isInvalidated;
    })
  );
}

/**
 * Composable for telemetry correlation using service_streams
 *
 * Provides functionality to find related logs, traces, and metrics
 * based on service discovery data
 */
export function useServiceCorrelation() {
  const store = useStore();
  const orgIdentifier = computed(() => store.state.selectedOrganization.identifier);

  const error = ref<string | null>(null);
  // True when the last correlation call completed successfully but matched no
  // service (backend 200-null). Distinct from `error` so callers can render an
  // informational empty state instead of a failure (F28).
  const noMatch = ref(false);

  /**
   * Load semantic field groups with TTL-based caching
   * Uses a global cache to avoid redundant API calls across all composable instances
   */
  async function loadSemanticGroups(): Promise<FieldAlias[]> {
    error.value = null;
    return await loadSemanticGroupsCached(orgIdentifier.value, (err: any) => {
      error.value = gt("traces.semanticGroupsLoadFailed", { error: err.message || err });
    });
  }

  /**
   * Find related telemetry for a given context using the new _correlate API
   *
   * This is the main correlation function that:
   * 1. Extracts semantic dimensions from the context
   * 2. Calls the _correlate API which handles:
   *    - Finding the service using stream name + minimal dimensions
   *    - Categorizing dimensions (matched vs additional)
   *    - Returning all related streams
   * 3. Returns the correlation response for UI display
   */
  async function findRelatedTelemetry(
    context: TelemetryContext,
    sourceType: TelemetryType,
    timeWindowMinutes: number = 5,
    currentStream?: string,
    window?: { start: number; end: number },
    {
      checkData = false,
      checkStreams,
      place,
      orByName = false,
      signal,
      onSettings,
    }: RelatedTelemetryOptions = {},
  ): Promise<CorrelationResult | null> {
    error.value = null;
    noMatch.value = false;
    // Identity config and _correlate are correlation APIs; a locked license would 403 both.
    if (featureState(store.state.zoConfig?.features, "correlation") === "locked") return null;

    try {
      // Validate inputs
      if (!currentStream) {
        error.value = gt("traces.streamNameRequiredForCorrelation");
        return null;
      }

      // Load semantic groups and identity config
      const [semanticGroups, identityConfig] = await Promise.all([
        loadSemanticGroups(),
        loadIdentityConfig(orgIdentifier.value),
      ]);
      onSettings?.(lookupSettings(orgIdentifier.value, semanticGroups, identityConfig));

      if (semanticGroups.length === 0) {
        error.value = gt("traces.noSemanticGroupsAvailable");
        return null;
      }

      // Extract ALL semantic dimensions from context (stable + unstable)
      // Backend will categorize them into matched_dimensions (stable) and additional_dimensions (unstable)
      // UI will use matched_dimensions with actual values, additional_dimensions with _o2_all wildcard
      const allDimensions = extractSemanticDimensions(context, semanticGroups, false);

      if (Object.keys(allDimensions).length === 0) {
        error.value = gt("traces.noRecognizableDimensionsForCorrelation");
        return null;
      }

      // Filter dimensions to only include fields that are used for disambiguation
      // This matches the backend logic and reduces unnecessary data sent to API
      const dimensions = filterDimensionsForCorrelation(allDimensions, identityConfig);

      // The record's own service is picked from every dimension it carries, tracked or not.
      const ask = async (available: Record<string, string>, source: Record<string, string>) => {
        const correlationRequest: CorrelationRequest = {
          source_stream: currentStream,
          source_type: sourceType,
          available_dimensions: { ...available, ...place },
          // A chosen place is lowercased; the server matches in any case what only the request names.
          source_dimensions: omit(source, Object.keys(place ?? {})),
          resolve_from_source: true,
          start_time: window?.start,
          end_time: window?.end,
          ...(checkData && window ? { check_data: true, check_streams: checkStreams } : {}),
        };
        // A data check is its caller's own request, so one caller's abort never ends another's.
        if (correlationRequest.check_data) {
          const answer = await serviceStreamsApi.correlate(
            orgIdentifier.value,
            correlationRequest,
            signal,
          );
          return answer.data ?? null;
        }
        return queryClient.fetchQuery(correlationQuery(orgIdentifier.value, correlationRequest));
      };

      let correlationData = await ask(dimensions, allDimensions);
      const recordService = allDimensions[SERVICE_GROUP_ID];
      const byName = !correlationData && orByName && !!recordService;
      if (byName) {
        const named = { [SERVICE_GROUP_ID]: recordService };
        correlationData = await ask(named, named);
      }

      // API returned 200-null: a successful call with no matching service.
      // This is NOT an error — flag it separately so callers show an
      // informational empty state rather than a failure/retry UI (F28).
      if (!correlationData) {
        noMatch.value = true;
        console.warn(
          "[useServiceCorrelation] Correlation API returned null - no matching service found",
        );
        return null;
      }

      // Convert correlation response to the format expected by the UI
      // Create a "virtual" ServiceMetadata from the correlation result
      // IMPORTANT: Only use matched_dimensions for SQL queries (they are the stable dimensions)
      // Additional dimensions are transient and should not be used for correlation
      const service: ServiceMetadata = {
        service_name: correlationData.service_name,
        dimensions: correlationData.matched_dimensions, // Only stable dimensions for SQL WHERE clause
        streams: {
          logs: correlationData.related_streams.logs.map((s: StreamInfo) => s.stream_name),
          traces: correlationData.related_streams.traces.map((s: StreamInfo) => s.stream_name),
          metrics: correlationData.related_streams.metrics.map((s: StreamInfo) => s.stream_name),
          profiles: correlationData.related_streams.profiles.map((s: StreamInfo) => s.stream_name),
        },
        first_seen: 0,
        last_seen: 0,
      };

      // Generate correlation queries using the existing utility
      // Pass correlationData so it uses exact field names from StreamInfo.filters
      const queries = generateCorrelationQueries(
        service,
        context,
        sourceType,
        semanticGroups,
        timeWindowMinutes,
        correlationData,
      );

      return {
        service,
        queries,
        // Add the new correlation data for enhanced UI
        correlationData,
        byName,
      };
    } catch (err: any) {
      if (signal?.aborted) throw err;
      // Provide user-friendly error messages
      if (err.response?.status === 403) {
        error.value = gt("traces.serviceDiscoveryNotEnabled");
      } else if (err.response?.status === 404) {
        // The backend signals "no match" with 200-null, never 404 — a genuine
        // 404 means the endpoint/org is wrong and must not be presented as
        // "no matching service" (F28).
        error.value = gt("traces.correlationServiceNotFound");
      } else if (err.message?.includes("host") || err.code === "ERR_NETWORK") {
        error.value = gt("traces.unableToConnectToServer");
      } else if (!error.value) {
        error.value = gt("traces.correlationFailed", { error: err.message || err });
      }
      console.error("Error finding related telemetry:", err);
      return null;
    }
  }

  /**
   * Clear caches for current org
   * Call this when semantic groups or identity config are updated in settings
   */
  function clearCache() {
    const org = orgIdentifier.value;
    clearSemanticGroupsCacheForOrg(org);
    keyFieldsGlobalCache.delete(org);
    pendingKeyFieldsRequests.delete(org);
    fieldGroupingGlobalCache.delete(org);
    pendingFieldGroupingRequests.delete(org);
    clearIdentityConfigCache(org);
  }

  /**
   * Clear all caches for all organizations
   * Use when switching organizations or on logout
   */
  function clearAllCaches() {
    clearSemanticGroupsCache();
    keyFieldsGlobalCache.clear();
    pendingKeyFieldsRequests.clear();
    fieldGroupingGlobalCache.clear();
    pendingFieldGroupingRequests.clear();
    clearAllIdentityConfigCache();
  }

  /**
   * Check if correlation is available (semantic groups loaded)
   */
  async function isCorrelationAvailable(): Promise<boolean> {
    try {
      const groups = await loadSemanticGroups();
      return groups.length > 0;
    } catch {
      return false;
    }
  }

  async function loadKeyFields(): Promise<KeyFieldsConfig> {
    const org = orgIdentifier.value;

    if (keyFieldsGlobalCache.has(org)) {
      const cached = keyFieldsGlobalCache.get(org)!;
      if (Date.now() - cached.timestamp < SEMANTIC_GROUPS_CACHE_TTL_MS) {
        return cached.data;
      }
      keyFieldsGlobalCache.delete(org);
    }

    if (pendingKeyFieldsRequests.has(org)) {
      return pendingKeyFieldsRequests.get(org)!;
    }

    const requestPromise = (async (): Promise<KeyFieldsConfig> => {
      try {
        const response = await settingsApi.getSetting(org, "key_fields");
        const data: KeyFieldsConfig = response.data?.setting_value ?? {};
        keyFieldsGlobalCache.set(org, { data, timestamp: Date.now() });
        return data;
      } catch {
        return {};
      } finally {
        pendingKeyFieldsRequests.delete(org);
      }
    })();

    pendingKeyFieldsRequests.set(org, requestPromise);
    return requestPromise;
  }

  async function loadFieldGrouping(): Promise<FieldGroupingConfig> {
    const org = orgIdentifier.value;
    const empty: FieldGroupingConfig = { prefix_aliases: {}, group_labels: {} };

    if (fieldGroupingGlobalCache.has(org)) {
      const cached = fieldGroupingGlobalCache.get(org)!;
      if (Date.now() - cached.timestamp < SEMANTIC_GROUPS_CACHE_TTL_MS) {
        return cached.data;
      }
      fieldGroupingGlobalCache.delete(org);
    }

    if (pendingFieldGroupingRequests.has(org)) {
      return pendingFieldGroupingRequests.get(org)!;
    }

    const requestPromise = (async (): Promise<FieldGroupingConfig> => {
      try {
        const response = await settingsApi.getSetting(org, "field_grouping");
        const data: FieldGroupingConfig = response.data?.setting_value ?? empty;
        fieldGroupingGlobalCache.set(org, { data, timestamp: Date.now() });
        return data;
      } catch {
        return empty;
      } finally {
        pendingFieldGroupingRequests.delete(org);
      }
    })();

    pendingFieldGroupingRequests.set(org, requestPromise);
    return requestPromise;
  }

  return {
    // State
    error,
    noMatch,
    semanticGroups: computed(() => getCachedSemanticGroups(orgIdentifier.value) ?? []),

    // Methods
    findRelatedTelemetry,
    loadSemanticGroups,
    loadKeyFields,
    loadFieldGrouping,
    loadIdentityConfig,
    clearCache,
    clearAllCaches,
    isCorrelationAvailable,
  };
}

/**
 * Export utility to clear all caches (for use outside composable)
 * Useful for logout or org switching
 */
export function clearSemanticGroupsCaches() {
  clearSemanticGroupsCache();
  clearAllIdentityConfigCache();
}

/**
 * Get semantic groups cache status for debugging purposes
 * Returns information about cached entries and their ages
 */
export function getSemanticGroupsCacheStatus(): Record<
  string,
  { age_seconds: number; expired: boolean; groups_count: number }
> {
  return readSemanticGroupsCacheStatus();
}
