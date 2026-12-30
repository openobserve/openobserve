// Copyright 2026 OpenObserve Inc.

// Timeline events arrive serde-tagged ({ timestamp, type, data }); each becomes one readable line.

import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { securityTime } from "@/utils/security/time";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import type { SeverityTone } from "./severity";
import { NO_FURTHER_ACTIVITY_REASON, visibleEvents } from "./caseGrouping";
import { responseEvent } from "@/utils/autoresolve/responseText";
import { asNotable, type RiskNotable } from "@/utils/security/risk";
import type { AutoResolveEntityRef } from "@/services/autoresolve";

export type CaseStatus = "open" | "acknowledged" | "resolved";

export const CASE_STATUSES: CaseStatus[] = ["open", "acknowledged", "resolved"];

export function toneOfPriority(priority: string | null | undefined): SeverityTone {
  switch (String(priority ?? "").toUpperCase()) {
    case "P1":
      return "critical";
    case "P2":
      return "high";
    case "P3":
      return "medium";
    case "P4":
      return "low";
    default:
      return "unknown";
  }
}

export const STATUS_VARIANT: Record<CaseStatus, BadgeVariant> = {
  open: "error-soft",
  acknowledged: "warning-soft",
  resolved: "success-soft",
};

/** Transitions offered from each status; mirrors the server's status enum. */
export const TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  open: ["acknowledged", "resolved"],
  acknowledged: ["resolved", "open"],
  resolved: ["open"],
};

/** Closing verdicts the server accepts for a case; mirrors `CaseVerdict`. */
export const CASE_VERDICTS = [
  "true_positive",
  "false_positive",
  "benign",
  "duplicate",
  "stale",
] as const;
export type CaseVerdict = (typeof CASE_VERDICTS)[number];

/** The account the server closes cases as when no person did. */
export const SYSTEM_USER = "system@openobserve.ai";

/** Closed cases with a verdict a detection needs before its false-positive rate is shown. */
export const MIN_FP_SAMPLE = 5;

export interface IncidentEventRaw {
  timestamp: number;
  type?: string;
  data?: Record<string, any> | null;
  [key: string]: unknown;
}

export interface TimelineEntry {
  timestamp: number;
  kind:
    | "created"
    | "alert"
    | "severity"
    | "status"
    | "comment"
    | "title"
    | "assignment"
    | "evidence"
    | "analysis"
    | "link"
    | "warning"
    | "response"
    | "responseDone"
    | "other";
  icon: IconName;
  /** i18n key under siem.cases.event and its params; a full key for a `response` entry. */
  key: string;
  params: Record<string, string | number>;
  /** Free text written by a person (comments), shown as-is. */
  body?: string;
  /** Alert names a line lists, which the page turns into detection titles. */
  alertNames?: string[];
  /** The alert a firing or Overflow line is about; a deleted detection's name can be reused. */
  alertId?: string;
  actor?: string;
  /** Written by an AutoResolve response; `key` is then a full key. */
  response?: boolean;
  /** A response entry's run and the entities it covers, for its second line. */
  runId?: string;
  entities?: AutoResolveEntityRef[];
  /** `key` is a full i18n key, not one under siem.cases.event. */
  fullKey?: boolean;
  /** A risk notable's rules and contributions, for the case's risk reasons. */
  risk?: RiskNotable;
}

/** A response's tone as a timeline kind: failed red, waiting amber, approved and done blue, the rest muted. */
const RESPONSE_KIND = {
  error: "alert",
  warning: "warning",
  success: "responseDone",
  neutral: "response",
} as const satisfies Record<string, TimelineEntry["kind"]>;

const LINK_EVENT_KEY: Record<string, string> = {
  ContinuationOf: "continues",
  ContinuedAs: "continuedIn",
  RecurrenceOf: "recurrenceOf",
  RecurredAs: "recurredAs",
  PromotedFrom: "promotedFrom",
  PromotedTo: "promotedTo",
  EscalatedTo: "escalatedTo",
};
/** Link lines that carry their own icon; the rest read as a plain link. */
const LINK_EVENT_ICON: Record<string, IconName> = {
  EscalatedTo: "campaign",
  PromotedFrom: "alt-route",
  PromotedTo: "alt-route",
};

/** The kind every entity of a digest shares, else `mixed`, which picks the noun its line uses. */
function entityKindOf(entities: { kind?: unknown }[]): string {
  const kinds = new Set(entities.map((e) => String(e?.kind ?? "")));
  const [only] = kinds;
  return kinds.size === 1 && ["ip", "user", "host"].includes(only) ? only : "mixed";
}

/** One readable timeline line per server event; unknown types are kept, not dropped. */
export function toTimelineEntry(event: IncidentEventRaw): TimelineEntry {
  const d = (event.data ?? {}) as Record<string, any>;
  const base = {
    timestamp: Number(event.timestamp) || 0,
    params: {} as Record<string, string | number>,
  };
  switch (event.type) {
    case "Created":
      return { ...base, kind: "created", icon: "add-circle-outline", key: "created" };
    case "Alert":
      return {
        ...base,
        kind: "alert",
        icon: "notifications-active",
        key: "alert",
        params: { name: String(d.alert_name ?? ""), n: Math.max(1, Number(d.count) || 1) },
        alertId: d.alert_id ? String(d.alert_id) : undefined,
      };
    case "SeverityUpgrade":
      return {
        ...base,
        kind: "severity",
        icon: "trending-up",
        key: "severityUpgrade",
        params: {
          from: String(d.from ?? ""),
          to: String(d.to ?? ""),
          reason: String(d.reason ?? ""),
        },
      };
    case "SeverityOverride":
      return {
        ...base,
        kind: "severity",
        icon: "tune",
        key: "severityOverride",
        params: { from: String(d.from ?? ""), to: String(d.to ?? "") },
        actor: d.user_id,
      };
    case "Acknowledged":
      return { ...base, kind: "status", icon: "visibility", key: "acknowledged", actor: d.user_id };
    case "Resolved": {
      const byPerson = !!d.user_id && d.user_id !== SYSTEM_USER;
      const quiet = !byPerson && d.reason === NO_FURTHER_ACTIVITY_REASON;
      return {
        ...base,
        kind: "status",
        icon: "task-alt",
        key: byPerson ? "resolved" : quiet ? "closedQuiet" : "autoResolved",
        actor: byPerson ? d.user_id : undefined,
      };
    }
    case "Reopened":
      return {
        ...base,
        kind: "status",
        icon: "replay",
        key: "reopened",
        params: { reason: String(d.reason ?? "") },
        actor: d.user_id,
      };
    case "TitleChanged":
      return {
        ...base,
        kind: "title",
        icon: "edit",
        key: "titleChanged",
        params: { to: String(d.to ?? "") },
        actor: d.user_id,
      };
    case "AssignmentChanged":
      return {
        ...base,
        kind: "assignment",
        icon: "person",
        key: d.to ? "assigned" : "unassigned",
        params: { to: String(d.to ?? "") },
        actor: d.user_id ?? undefined,
      };
    case "Verdict":
      return {
        ...base,
        kind: "status",
        icon: "fact-check",
        key: `verdict.${String(d.verdict ?? "")}`,
        body: String(d.reason ?? ""),
        actor: d.user_id && d.user_id !== SYSTEM_USER ? d.user_id : undefined,
      };
    case "DetectionJoined": {
      const from = String(d.from_severity ?? "");
      const to = String(d.to_severity ?? "");
      return {
        ...base,
        kind: "alert",
        icon: "data-info-alert",
        key: from && to && from !== to ? "detectionJoinedRaised" : "detectionJoined",
        params: {
          rule: String(d.rule || d.alert_name || ""),
          level: String(d.level || "—"),
          from,
          to,
        },
      };
    }
    case "AlertsAttached":
      return {
        ...base,
        kind: "alert",
        icon: "library-add",
        key: "alertsAttached",
        alertNames: (Array.isArray(d.alert_names) ? d.alert_names : []).map(String),
        actor: d.user_id,
      };
    case "EventAttached":
      return {
        ...base,
        kind: "evidence",
        icon: "manage-search",
        key: "eventAttached",
        params: {
          stream: String(d.stream ?? ""),
          at: d.event_at ? securityTime(Number(d.event_at) / 1000) : "",
        },
        actor: d.user_id,
      };
    case "hunt_bookmark":
      return {
        ...base,
        kind: "evidence",
        icon: "bookmark-add",
        key: "huntBookmark",
        params: {
          hunt: String(d.hunt_name ?? d.hunt_id ?? ""),
          huntId: String(d.hunt_id ?? ""),
          bookmarkId: String(d.bookmark_id ?? ""),
          stream: String(d.stream ?? ""),
          at: d.event_at ? securityTime(Number(d.event_at) / 1000) : "",
        },
        body: d.note ? String(d.note) : undefined,
        actor: d.user_id,
      };
    case "RiskNotable": {
      const risk = asNotable(d);
      return {
        ...base,
        kind: "warning",
        icon: "trending-up",
        key: "siem.risk.timeline.notable",
        fullKey: true,
        params: { entity: String(d.entity ?? "") },
        ...(risk ? { risk } : {}),
      };
    }
    case "Comment":
      return {
        ...base,
        kind: "comment",
        icon: "chat",
        key: "comment",
        body: String(d.comment ?? ""),
        actor: d.user_id,
      };
    case "ContinuationOf":
    case "ContinuedAs":
    case "RecurrenceOf":
    case "RecurredAs":
    case "PromotedFrom":
    case "PromotedTo":
    case "EscalatedTo":
      return {
        ...base,
        kind: "link",
        icon: LINK_EVENT_ICON[event.type] ?? "link",
        key: LINK_EVENT_KEY[event.type],
        params: {
          id: String(d.incident_id ?? ""),
          ...(d.entity?.value ? { entity: String(d.entity.value) } : {}),
        },
        actor: d.user_id ?? undefined,
      };
    case "EscalatedFrom":
      return {
        ...base,
        kind: "link",
        icon: "campaign",
        key: "escalatedFrom",
        params: { id: String(d.case_id ?? "") },
        actor: d.user_id ?? undefined,
      };
    case "Overflow":
      return {
        ...base,
        kind: "warning",
        icon: "call-merge",
        key: "overflow",
        params: { name: String(d.alert_name ?? ""), n: Number(d.limit ?? 0) },
        alertId: d.alert_id ? String(d.alert_id) : undefined,
      };
    case "EntitiesDigest": {
      const entities = Array.isArray(d.entities) ? d.entities : [];
      return {
        ...base,
        kind: "alert",
        icon: "mail",
        key: `entitiesDigest.${entityKindOf(entities)}`,
        params: { n: entities.length },
      };
    }
    case "ai_analysis_begin":
      return { ...base, kind: "analysis", icon: "psychology", key: "analysisBegin" };
    case "ai_analysis_complete":
      return { ...base, kind: "analysis", icon: "psychology", key: "analysisComplete" };
    case "ai_analysis_failed":
      return {
        ...base,
        kind: "analysis",
        icon: "error-outline",
        key: "analysisFailed",
        params: { reason: String(d.reason ?? "") },
      };
    case "ai_analysis_cancelled":
      return { ...base, kind: "analysis", icon: "cancel", key: "analysisCancelled" };
    case "autoresolve_proposed":
    case "autoresolve_decided":
    case "autoresolve_ended": {
      const r = responseEvent(event);
      const kind = RESPONSE_KIND[r.tone];
      return {
        ...base,
        kind,
        icon: r.icon,
        key: r.key,
        params: r.params,
        response: true,
        runId: r.runId,
        entities: r.entities,
        ...(r.reason ? { body: r.reason } : {}),
      };
    }
    default:
      return {
        ...base,
        kind: "other",
        icon: "info-outline",
        key: "other",
        params: { type: String(event.type ?? "") },
      };
  }
}

/** Newest first, the order a timeline is read in during an incident; bookkeeping events are left out. */
export function toTimeline(events: IncidentEventRaw[] | null | undefined): TimelineEntry[] {
  return visibleEvents(events)
    .map(toTimelineEntry)
    .sort((a, b) => b.timestamp - a.timestamp);
}

/** Prefix of the case-key fields the server writes for security cases. */
const CASE_KEY_PREFIX = "security_";
/** Case-key field holding the detection id a case was opened for; it is not an entity. */
export const CASE_DETECTION_KEY = "security_detection";
/** Case-key field holding a roll-up's entity list as a JSON string. */
const CASE_ENTITIES_KEY = "security_entities";

/** The detection id in a case's key, if the case was opened for one detection. */
export function caseDetectionId(groupValues: unknown): string | null {
  if (!groupValues || typeof groupValues !== "object" || Array.isArray(groupValues)) return null;
  const id = (groupValues as Record<string, unknown>)[CASE_DETECTION_KEY];
  return typeof id === "string" && id ? id : null;
}

/** Correlation dimensions as label/value pairs; the `security_` keys are read as entities or the detection instead. */
export function groupValueRows(groupValues: unknown): { key: string; value: string }[] {
  if (!groupValues || typeof groupValues !== "object" || Array.isArray(groupValues)) return [];
  return Object.entries(groupValues as Record<string, unknown>)
    .filter(([k, v]) => !k.startsWith(CASE_KEY_PREFIX) && v !== null && v !== undefined && v !== "")
    .map(([key, v]) => ({ key, value: typeof v === "object" ? JSON.stringify(v) : String(v) }));
}

export type CaseEntityKind = "host" | "user" | "ip";

/** The fields of a case row the queue reads its entities from. */
export interface CaseEntitySource {
  group_values?: unknown;
  entity?: string | null;
  entity_kind?: CaseEntityKind | null;
  entities?: { kind: CaseEntityKind; value: string }[];
}

export const ENTITY_ICON: Record<CaseEntityKind, IconName> = {
  host: "computer",
  user: "person",
  ip: "lan",
};

const ENTITY_KEY_ORDER: CaseEntityKind[] = ["host", "user", "ip"];

/** Every entity on a case, primary first; reads the server's list, else the case key's `security_<kind>` values. */
export function caseEntities(row: CaseEntitySource): { kind: CaseEntityKind; value: string }[] {
  const out: { kind: CaseEntityKind; value: string }[] = [];
  const add = (kind: CaseEntityKind, value: unknown) => {
    const v = typeof value === "string" ? value.trim() : "";
    if (v && !out.some((e) => e.kind === kind && e.value === v)) out.push({ kind, value: v });
  };
  if (row.entity && row.entity_kind) add(row.entity_kind, row.entity);
  for (const e of row.entities ?? []) add(e.kind, e.value);
  const gv = row.group_values;
  if (!gv || typeof gv !== "object" || Array.isArray(gv)) return out;
  const keyed = gv as Record<string, unknown>;
  for (const e of listedEntities(keyed[CASE_ENTITIES_KEY])) add(e.kind, e.value);
  if (!out.length) for (const kind of ENTITY_KEY_ORDER) add(kind, keyed[`security_${kind}`]);
  return out;
}

/** The firing fields read from `IncidentWithAlerts.triggers`. */
export interface CaseTrigger {
  alert_id?: string;
  alert_name: string;
  alert_fired_at: number;
}

/** One detection's firings in a case, keyed by alert id. */
export interface CaseDetection {
  alertId: string;
  alertName: string;
  count: number;
  last: number;
}

/** A case's triggers by source: SIEM, missing from the caller's alert list, another listed alert,
 *  or `unknown` while that list hasn't loaded, when nothing can be claimed about them. */
export function splitCaseTriggers<T extends CaseTrigger>(
  triggers: T[] | null | undefined,
  siemIds: { has(id: string): boolean },
  listedIds: { has(id: string): boolean } | null,
): { siem: T[]; unavailable: T[]; unknown: T[]; other: T[] } {
  const out = { siem: [] as T[], unavailable: [] as T[], unknown: [] as T[], other: [] as T[] };
  for (const t of triggers ?? []) {
    const id = String(t.alert_id ?? "");
    let bucket: keyof typeof out = "other";
    if (siemIds.has(id)) bucket = "siem";
    else if (!listedIds || !id) bucket = "unknown";
    else if (!listedIds.has(id)) bucket = "unavailable";
    out[bucket].push(t);
  }
  return out;
}

/** Counted from `triggers`; the response's `alerts` are definitions with no firing time. */
export function caseDetections(triggers: CaseTrigger[] | null | undefined): CaseDetection[] {
  const seen = new Map<string, CaseDetection>();
  for (const t of triggers ?? []) {
    if (!t?.alert_name) continue;
    const alertId = String(t.alert_id ?? "");
    // A deleted detection's name can be reused, so only the id tells two detections apart.
    const key = alertId || `name:${t.alert_name}`;
    const entry = seen.get(key) ?? { alertId, alertName: t.alert_name, count: 0, last: 0 };
    entry.count += 1;
    entry.last = Math.max(entry.last, Number(t.alert_fired_at) || 0);
    seen.set(key, entry);
  }
  return [...seen.values()].sort((a, b) => b.count - a.count || b.last - a.last);
}

/** Span of the case's activity in microseconds; `null` when it is one moment. */
export function activitySpan(c: {
  first_alert_at?: number;
  last_alert_at?: number;
}): number | null {
  const first = Number(c.first_alert_at) || 0;
  const last = Number(c.last_alert_at) || 0;
  return first && last > first ? last - first : null;
}

/** A detection's false-positive rate, or `null` when too few of its cases were closed to tell. */
export function fpRateOf(v: { fp: number; total: number } | null | undefined): number | null {
  if (!v || v.total < MIN_FP_SAMPLE) return null;
  return v.fp / v.total;
}

/** Sorts shown rates by value, then detections with too few verdicts, then those with none. */
export function fpRateSortValue(v: { fp: number; total: number } | null | undefined): number {
  return fpRateOf(v) ?? (v?.total ? -1 : -2);
}

/** How long the case stayed open before it was closed, in microseconds. */
export function timeToClose(c: { created_at?: number; resolved_at?: number }): number | null {
  const opened = Number(c.created_at) || 0;
  const closed = Number(c.resolved_at) || 0;
  return opened && closed > opened ? closed - opened : null;
}

/** The firing-time range to search history in: case first/last are event time, not firing time. */
export function firingRange(
  triggers: CaseTrigger[] | null | undefined,
  c: { created_at?: number; updated_at?: number; resolved_at?: number },
  slackUs: number,
): { from: string; to: string } | null {
  const fired = (triggers ?? []).map((t) => Number(t.alert_fired_at)).filter((n) => n > 0);
  const from = fired.length ? Math.min(...fired) : Number(c.created_at) || 0;
  const to = fired.length
    ? Math.max(...fired)
    : Number(c.resolved_at ?? c.updated_at ?? c.created_at) || 0;
  if (!from || !to) return null;
  return { from: String(from - slackUs), to: String(to + slackUs) };
}

/** Firings newest first. */
export function caseFirings<T extends CaseTrigger>(triggers: T[] | null | undefined): T[] {
  return [...(triggers ?? [])].sort((a, b) => b.alert_fired_at - a.alert_fired_at);
}

/** A roll-up's stored entity list; anything that isn't one reads as none. */
function listedEntities(stored: unknown): { kind: CaseEntityKind; value: unknown }[] {
  let list = stored;
  if (typeof stored === "string") {
    try {
      list = JSON.parse(stored);
    } catch {
      return [];
    }
  }
  return (Array.isArray(list) ? list : []).filter((e) => ENTITY_KEY_ORDER.includes(e?.kind));
}
