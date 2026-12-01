import { DateTime } from "luxon";
import type { Router } from "vue-router";
import type {
  IncidentBrief,
  IncidentChat,
  IncidentContext,
  IncidentEvent,
  IncidentEventData,
  IncidentWithAlerts,
  RcaEvidenceEntry,
} from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import { runbookOf } from "./incidentAlertPanel";
import { rcaEvidenceLink } from "./rcaEvidenceLinks";
import { respondMessage } from "./respondRules";
import type { RespondMessage } from "./respondRules.types";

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

export function incidentEventIs<Type extends keyof IncidentEventData>(
  event: IncidentEvent,
  type: Type,
): event is IncidentEvent<Type> {
  return event.type === type && event.data != null;
}

export function incidentChatEventText(
  event: IncidentEvent,
  chat: readonly IncidentChat[] | undefined,
  t: TranslateFn,
) {
  const channelId = eventText(event, "channel");
  if (!channelId) return undefined;
  const channelName = chat?.find(({ channel_id }) => channel_id === channelId)?.channel_name;
  const channel = (channelName || channelId).replace(/^#/, "");
  if (incidentEventIs(event, "ChatRoomCreated")) {
    return t("alerts.incidents.chat.timelineCreated", { channel });
  }
  if (incidentEventIs(event, "ChatRoomArchived")) {
    return t("alerts.incidents.chat.timelineArchived", {
      channel,
      reason: t(`alerts.incidents.chat.archiveReason.${event.data.reason}`),
    });
  }
  return undefined;
}

export function respondEvidenceHref(
  router: Router,
  entry: RcaEvidenceEntry,
  org: string,
  incident: string,
  back?: string,
) {
  const ev = String(entry.number);
  const origin = back ? router.resolve(back) : undefined;
  const incidentBack = origin
    ? router.resolve({ path: origin.path, query: { ...origin.query, ev } }).fullPath
    : undefined;
  const link = rcaEvidenceLink(entry.link, org, { incident, back: incidentBack });
  if (!link) return undefined;
  if (
    typeof link.route === "object" &&
    "name" in link.route &&
    link.route.name &&
    !router.hasRoute(link.route.name)
  ) {
    return undefined;
  }
  const destination = router.resolve(link.route);
  return router.resolve({ path: destination.path, query: { ...destination.query, ev } }).href;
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
    if (!context || context.role === "alert") return undefined;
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
  if (context?.role === "alert") {
    const target = context.target;
    const start = context.start_at ?? target?.start_us;
    const end = context.end_at ?? target?.end_us;
    const title = context.title ?? first?.alert_name;
    const rows = context.result_summary?.rows;
    const source = target?.streams[0] ?? respondMessage(`started.kind.${context.kind}`);
    const summary =
      rows === undefined
        ? source
        : respondMessage("summary.startedRows", {
            params: { source, rows: respondMessage("started.rows", { plural: rows }) },
          });
    return {
      kind: "alert",
      title,
      detectedAt: onset ?? end,
      start,
      end,
      target: target ? { ...target, start_us: start, end_us: end } : undefined,
      origin: context.origin,
      rows,
      buckets: context.result_summary?.buckets,
      summary: respondMessage("summary.alertSource", {
        params: { name: title ?? respondMessage("started.kind.alert"), summary },
      }),
    };
  }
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
  return {
    kind: "alert",
    title: name,
    detectedAt: alert ? (onset ?? end) : undefined,
    start,
    end,
    target:
      sql || promql
        ? { signal, streams: stream ? [stream] : [], start_us: start, end_us: end, sql, promql }
        : undefined,
    summary: respondMessage("summary.alertSource", { params: { name, summary: metadata } }),
  };
}

export function impactPercent(value: number) {
  return respondMessage("impact.percent", { params: { value: Number(value.toFixed(2)) } });
}

type Impact = NonNullable<IncidentBrief["impact"]>;

export function impactHasPercent(source: Impact["source"], unit?: Impact["unit"]) {
  return unit ? unit === "percent" : source?.kind === "slo" || source?.kind === "traces_red";
}

export function impactMeasurement(value: number, source: Impact["source"], unit?: Impact["unit"]) {
  return impactHasPercent(source, unit)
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
          first: impactMeasurement(impact.value, impact.source, impact.unit),
          second: respondMessage(`impact.trend.${impact.trend}`),
        },
      })
    : impactMeasurement(impact.value, impact.source, impact.unit);
}
