import { useQuery } from "@tanstack/vue-query";
import { computed, toValue, type MaybeRefOrGetter } from "vue";
import type { IncidentInsightTime, IncidentInsightsParams } from "@/services/incidents";
import { incidentInsightsQuery } from "@/services/incidents.queries";
import { formatMicrosDuration } from "@/utils/formatters";

export const insightSeverities = ["P1", "P2", "P3", "P4"] as const;
export type InsightRange = 30 | 90 | 365;
const dayUs = 86_400_000_000;

export function incidentInsightsRange(days: InsightRange, nowMs: number): IncidentInsightsParams {
  const end = nowMs * 1_000;
  return { start_time: end - days * dayUs, end_time: end };
}

export function useIncidentInsightsAvailability(
  org: MaybeRefOrGetter<string>,
  enabled: MaybeRefOrGetter<boolean>,
) {
  const params = incidentInsightsRange(365, Date.now());
  const active = computed(() => Boolean(toValue(enabled) && toValue(org)));
  const query = useQuery(() => ({
    ...incidentInsightsQuery(toValue(org), params),
    enabled: active.value,
  }));
  return computed(
    () =>
      active.value &&
      Boolean(query.data.value?.by_severity_week.length || query.data.value?.ai_accuracy),
  );
}

export function formatInsightTime(
  cell: IncidentInsightTime | undefined,
  list: Intl.ListFormat,
): string | undefined {
  if (!cell?.n) return undefined;
  if (cell.n < 10) return list.format((cell.raw ?? []).map(formatMicrosDuration)) || undefined;
  if (cell.median === undefined || cell.p90 === undefined) return undefined;
  return `${formatMicrosDuration(cell.median)} · ${formatMicrosDuration(cell.p90)}`;
}
