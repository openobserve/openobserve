import { DateTime } from "luxon";
import type {
  IncidentBrief,
  IncidentContext,
  IncidentEvent,
  IncidentWithAlerts,
  RcaEvidenceTarget,
} from "@/services/incidents";
import { runbookOf } from "./incidentAlertPanel";
import { respondMessage } from "./respondRules";
import type { RespondMessage } from "./respondRules.types";

interface RespondWireGaps {
  trafficSeries: [number, number][] | undefined;
  trafficRatio: number | undefined;
  failedRequestsPerMinute: number | undefined;
  failedRequestsTotal: number | undefined;
  impactUnit: "percent" | undefined;
  topEdgeErrorShare: number | undefined;
  topEdgeName: string | undefined;
  changeCreator: string | undefined;
  pastFixes: readonly string[] | undefined;
  alertResultRows: number | undefined;
  alertResultBuckets: [number, number][] | undefined;
  changeEventsSetupRoute: string | undefined;
  analysisBusyCount: number | undefined;
  nextCheckText: string | undefined;
  nextCheckEvidence: RcaEvidenceTarget | undefined;
  causeCheckedSources: readonly string[] | undefined;
  causeUnavailableCapabilities: readonly string[] | undefined;
  causeTheoryChangedAt: number | undefined;
  causeTheoryPostedAt: number | undefined;
  nextActionCitations:
    readonly { optionKey: string; evidence: RcaEvidenceTarget; label: string }[] | undefined;
  pageQuietedEvents: readonly IncidentEvent[] | undefined;
  acknowledgementSource: string | undefined;
}

export const respondWireGaps: RespondWireGaps = {
  trafficSeries: undefined,
  trafficRatio: undefined,
  failedRequestsPerMinute: undefined,
  failedRequestsTotal: undefined,
  impactUnit: undefined,
  topEdgeErrorShare: undefined,
  topEdgeName: undefined,
  changeCreator: undefined,
  pastFixes: undefined,
  alertResultRows: undefined,
  alertResultBuckets: undefined,
  changeEventsSetupRoute: undefined,
  analysisBusyCount: undefined,
  nextCheckText: undefined,
  nextCheckEvidence: undefined,
  causeCheckedSources: undefined,
  causeUnavailableCapabilities: undefined,
  causeTheoryChangedAt: undefined,
  causeTheoryPostedAt: undefined,
  nextActionCitations: undefined,
  pageQuietedEvents: undefined,
  acknowledgementSource: undefined,
};

export interface StartedHereSource {
  kind: NonNullable<IncidentContext["kind"]> | "alert";
  title?: string;
  target?: IncidentContext["target"];
  origin?: IncidentContext["origin"];
  rows?: number;
  buckets?: [number, number][];
  detectedAt?: number;
  start?: number;
  end?: number;
  summary: RespondMessage;
}

export function respondTime(at: number, timezone: string, format = "HH:mm") {
  return DateTime.fromMillis(at / 1_000, { zone: timezone }).toFormat(format);
}

export function respondDuplicates(brief: IncidentBrief | undefined) {
  return brief?.related_active;
}

export function eventText(event: IncidentEvent | undefined, field: string) {
  const value = event?.data?.[field];
  return typeof value === "string" ? value : undefined;
}

export function firstFiring(incident: IncidentWithAlerts) {
  const first = (incident.triggers ?? []).reduce<
    IncidentWithAlerts["triggers"][number] | undefined
  >(
    (earliest, firing) =>
      !earliest || firing.alert_fired_at < earliest.alert_fired_at ? firing : earliest,
    undefined,
  );
  const alert = first
    ? incident.alerts?.find((item) => item.id === first.alert_id)
    : incident.alerts?.[0];
  return { first, alert };
}

export function respondRunbook(incident: IncidentWithAlerts) {
  const href = runbookOf({ alerts: incident.alerts ?? [], triggers: incident.triggers ?? [] });
  const alert = incident.alerts?.find((item) => item.runbook_url?.trim() === href);
  if (!href || !alert) return;
  const service =
    incident.topology_context?.nodes.find((node) => node.alert_id === alert.id)?.service_name ??
    incident.group_values?.service;
  return { href, alert: alert.name, service };
}

export function startedHereSource(
  incident: IncidentWithAlerts,
  context: IncidentContext | undefined,
  declared: boolean,
  onset?: number,
  generatedSql?: string,
): StartedHereSource | undefined {
  if (declared) {
    if (!context) return undefined;
    const kind = respondMessage(`started.kind.${context.kind}`);
    const rows = context.result_summary?.rows;
    return {
      kind: context.kind,
      title: context.title,
      target: context.target,
      origin: context.origin,
      start: context.start_at,
      end: context.end_at,
      detectedAt: onset,
      rows,
      buckets: context.result_summary?.buckets,
      summary:
        rows === undefined
          ? kind
          : respondMessage("summary.startedRows", {
              params: { source: kind, rows: respondMessage("started.rows", { plural: rows }) },
            }),
    };
  }
  const { first, alert } = firstFiring(incident);
  const name = first?.alert_name ?? alert?.name;
  if (!name) return undefined;
  const condition = alert?.query_condition;
  const trigger = alert?.trigger_condition;
  const rawPeriod =
    trigger && typeof trigger === "object" && "period" in trigger ? trigger.period : undefined;
  const end = first?.alert_fired_at ?? incident.first_alert_at;
  const start = typeof rawPeriod === "number" ? end - rawPeriod * 60_000_000 : undefined;
  const stream = alert?.stream_name;
  const type = alert?.stream_type;
  const signal = type === "metrics" || type === "traces" ? type : "logs";
  const sql =
    condition &&
    typeof condition === "object" &&
    "sql" in condition &&
    "type" in condition &&
    condition.type === "sql" &&
    typeof condition.sql === "string"
      ? condition.sql
      : alert
        ? generatedSql
        : undefined;
  const promql =
    condition &&
    typeof condition === "object" &&
    "promql" in condition &&
    "type" in condition &&
    condition.type === "promql" &&
    typeof condition.promql === "string"
      ? condition.promql
      : undefined;
  const metadata = stream ?? respondMessage(`started.kind.${first?.alert_kind ?? "alert"}`);
  const rows = respondWireGaps.alertResultRows;
  return {
    kind: "alert",
    title: name,
    detectedAt: alert ? (onset ?? end) : undefined,
    start,
    end,
    rows,
    buckets: respondWireGaps.alertResultBuckets,
    target:
      sql || promql
        ? { signal, streams: stream ? [stream] : [], start_us: start, end_us: end, sql, promql }
        : undefined,
    summary: respondMessage("summary.alertSource", {
      params: {
        name,
        summary:
          rows === undefined
            ? metadata
            : respondMessage("summary.startedRows", {
                params: {
                  source: metadata,
                  rows: respondMessage("started.rows", { plural: rows }),
                },
              }),
      },
    }),
  };
}

export function impactPercent(value: number) {
  return respondMessage("impact.percent", { params: { value: Number(value.toFixed(2)) } });
}

export function impactHasPercent(source: NonNullable<IncidentBrief["impact"]>["source"]) {
  return (
    source?.kind === "slo" ||
    source?.kind === "traces_red" ||
    respondWireGaps.impactUnit === "percent"
  );
}

export function impactMeasurement(
  value: number,
  source: NonNullable<IncidentBrief["impact"]>["source"],
) {
  return impactHasPercent(source)
    ? impactPercent(value)
    : respondMessage("summary.value", {
        params: { value: Number(value.toFixed(2)) },
      });
}

export function impactSummary(impact: IncidentBrief["impact"]): RespondMessage | undefined {
  if (!impact) return undefined;
  if (impact.availability === "error") return respondMessage("loadFailed");
  if (impact.availability === "no_data" || impact.value === undefined)
    return respondMessage("impact.missing");
  return impact.trend && impact.trend !== "steady"
    ? respondMessage("join", {
        params: {
          first: impactMeasurement(impact.value, impact.source),
          second: respondMessage(`impact.trend.${impact.trend}`),
        },
      })
    : impactMeasurement(impact.value, impact.source);
}
