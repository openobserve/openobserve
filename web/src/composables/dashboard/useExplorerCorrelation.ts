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

import { ref, watch, type Ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { buildChipDimensionsFromFilters, chipDimensionGroups } from "@/services/service_streams";
import { correlationDisplayProps } from "@/types/serviceRef";
import {
  placeMissToast,
  placeScope,
  type PlaceChoice,
} from "@/plugins/correlation/correlationHeader";
import { toast } from "@/lib/feedback/Toast/useToast";
import { buildWorkloadChipDimensions } from "@/composables/useMetricSubjectButtons";
import { extractSeverity } from "@/utils/sourceEventSeverity";
import type { TelemetryContext, TelemetryType } from "@/utils/telemetryCorrelation";

/** The correlated Logs / Metrics / Traces tabs of one explorer event, fetched when a tab opens. */
export function useExplorerCorrelation(options: {
  sourceType: TelemetryType;
  stream: () => string;
  /** The open event; a new one drops the previous event's correlation. */
  selected: Ref<Record<string, any> | null>;
  ftsFields?: string[];
}) {
  const { t } = useI18nTyped();
  const correlationDashboardProps = ref<any>(null);
  const correlationLoading = ref(false);
  const correlationError = ref<string | null>(null);
  const correlationFetchInProgress = ref(false);
  const {
    findRelatedTelemetry,
    semanticGroups,
    noMatch: correlationNoMatch,
    error: serviceCorrelationError,
  } = useServiceCorrelation();
  const { locked: correlationLocked } = useLicenseLock("correlation");

  // Each event and each fetch is a new request; an older one's answer, error or cleanup is dropped.
  let request = 0;

  // Fresh correlation per event (mirrors the Logs page reset on row change).
  watch(options.selected, () => {
    request += 1;
    correlationDashboardProps.value = null;
    correlationLoading.value = false;
    correlationError.value = null;
    correlationFetchInProgress.value = false;
  });

  // Lazy correlation fetch — replicated from SearchResult.vue's openCorrelationFromLog.
  async function openCorrelation(eventData: any, asked: PlaceChoice = {}) {
    if (correlationFetchInProgress.value || correlationLocked.value) return;
    request += 1;
    const call = request;
    try {
      correlationFetchInProgress.value = true;
      correlationLoading.value = true;
      correlationError.value = null;
      const context: TelemetryContext = {
        timestamp: eventData._timestamp || Date.now() * 1000,
        fields: eventData,
      };
      const timeWindowMicros = 5 * 60 * 1000000;
      const startTimeMicros = context.timestamp - timeWindowMicros;
      let endTimeMicros = context.timestamp + timeWindowMicros;
      const currentTimeMicros = Date.now() * 1000;
      if (endTimeMicros > currentTimeMicros) endTimeMicros = currentTimeMicros;
      const stream = options.stream();
      const lookup = { place: asked.chosen, orByName: true };
      const result = await findRelatedTelemetry(
        context,
        options.sourceType,
        5,
        stream,
        { start: startTimeMicros, end: endTimeMicros },
        lookup,
      );
      if (call !== request) return;
      // A place pick that comes back empty keeps the view it was picked from.
      if (!result && asked.from) {
        const failure = correlationNoMatch.value ? null : serviceCorrelationError.value;
        toast(placeMissToast(t, failure, asked.from, asked.chosen, semanticGroups.value));
        return;
      }
      if (!result) {
        correlationDashboardProps.value = null;
        correlationError.value = correlationNoMatch.value
          ? t("logs.searchResult.noMatchingService")
          : serviceCorrelationError.value || t("logs.searchResult.unableToRetrieveCorrelation");
        return;
      }
      if (!result.correlationData) {
        correlationError.value = t("logs.searchResult.unableToRetrieveCorrelation");
        return;
      }
      const logFilters = result.correlationData.related_streams.logs?.[0]?.filters || {};
      const actualMatchedDimensions =
        Object.keys(logFilters).length > 0 ? logFilters : result.correlationData.matched_dimensions;
      correlationDashboardProps.value = {
        serviceName: result.correlationData.service_name,
        ...correlationDisplayProps(result.correlationData),
        placeScope: placeScope(
          result.correlationData,
          { byName: result.byName, ...asked },
          (chosen) =>
            openCorrelation(eventData, {
              chosen,
              from: correlationDashboardProps.value?.placeScope,
            }),
        ),
        matchedDimensions: actualMatchedDimensions,
        additionalDimensions: {},
        matchedSetId: result.correlationData.matched_set_id,
        chipGroups: chipDimensionGroups(result.correlationData, semanticGroups.value),
        chipDimensions: {
          ...buildChipDimensionsFromFilters(result.correlationData, semanticGroups.value),
          ...buildWorkloadChipDimensions(
            result.correlationData.matched_set_id,
            semanticGroups.value,
            eventData,
          ),
        },
        sourceEvent: {
          timestamp: eventData._timestamp,
          severity: extractSeverity(eventData) ?? undefined,
          message: eventData.body || eventData.message || eventData.log || eventData.msg,
        },
        metricStreams: result.correlationData.related_streams.metrics || [],
        logStreams: result.correlationData.related_streams.logs || [],
        traceStreams: result.correlationData.related_streams.traces || [],
        sourceStream: options.stream(),
        sourceType: options.sourceType,
        availableDimensions: { ...logFilters, ...context.fields },
        semanticGroups: semanticGroups.value,
        ...(options.ftsFields ? { ftsFields: options.ftsFields } : {}),
        timeRange: { startTime: startTimeMicros, endTime: endTimeMicros },
        checkMetricData: async (
          range: { startTime: number; endTime: number },
          streams: string[],
          signal?: AbortSignal,
        ) => {
          const window = { start: range.startTime, end: range.endTime };
          const checked = await findRelatedTelemetry(
            context,
            options.sourceType,
            5,
            stream,
            window,
            {
              ...lookup,
              checkData: true,
              checkStreams: streams,
              signal,
            },
          );
          return checked?.correlationData?.related_streams.metrics ?? [];
        },
      };
    } catch (err: any) {
      if (call !== request) return;
      const failure = t("logs.searchResult.correlationError", { error: err?.message || err });
      if (asked.from) {
        toast(placeMissToast(t, failure, asked.from, asked.chosen, semanticGroups.value));
        return;
      }
      correlationError.value = failure;
      correlationDashboardProps.value = null;
    } finally {
      if (call === request) {
        correlationLoading.value = false;
        correlationFetchInProgress.value = false;
      }
    }
  }

  return { correlationDashboardProps, correlationLoading, correlationError, openCorrelation };
}
