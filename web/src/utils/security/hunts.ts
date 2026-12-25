// Copyright 2026 OpenObserve Inc.
//
// hunts.ts — a saved hunt as Events opens it, and a row as a bookmark keeps it.

import type {
  HuntDraft,
  HuntQuerySpec,
  HuntTemplate,
  HuntTimeRange,
  StoredPlan,
} from "@/services/securityHunts";
import { MAX_BOOKMARK_FIELDS } from "@/services/securityHunts";
import { relativeToMicros } from "@/composables/security/useEventsViewState";
import { b64EncodeUnicode } from "@/utils/formatters";
import { huntLinkQuery } from "./huntLink";
import type { StreamPlan } from "./streamPlan";

/** Shown first and ticked first, so a bookmark keeps the columns an analyst reads first. */
const PREFERRED_FIELDS = [
  "_timestamp",
  "severity_id",
  "class_name",
  "activity_name",
  "actor_user_name",
  "src_endpoint_ip",
  "dst_endpoint_ip",
  "device_hostname",
  "status",
  "message",
];

/** The URL key Events reads the active hunt from. */
export const HUNT_ID_PARAM = "hunt_id";

/** An Events period for a relative window: whole days or hours when it divides evenly. */
export function periodOfMinutes(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

export function minutesOfPeriod(period: string): number {
  return Math.round(relativeToMicros(period) / 60_000_000);
}

/** The Events window keys of a hunt's range. */
export function rangeQuery(range: HuntTimeRange): Record<string, string> {
  if ("relativeMinutes" in range) return { period: periodOfMinutes(range.relativeMinutes) };
  return { from: String(range.start), to: String(range.end) };
}

/** The stream a SQL query reads first; a hunt stores it, this covers one that does not. */
export function sqlStream(sql: string): string {
  const m = /\bfrom\s+(?:"([^"]+)"|([A-Za-z0-9_.-]+))/i.exec(sql);
  return m?.[1] ?? m?.[2] ?? "";
}

/** The Events URL query that runs one of a hunt's queries, with the hunt kept active. */
export function huntEventsQuery(
  huntId: string,
  range: HuntTimeRange,
  spec: HuntQuerySpec,
): Record<string, string> {
  const shared = { ...rangeQuery(range), [HUNT_ID_PARAM]: huntId };
  if (spec.kind === "cross") return { ...huntLinkQuery(spec.query), ...shared };
  const stream = spec.stream || sqlStream(spec.sql);
  return {
    ...(stream ? { stream } : {}),
    sql_mode: "true",
    query: b64EncodeUnicode(spec.sql.trim()) ?? "",
    ...shared,
  };
}

/** Plans as a hunt stores them: what the hunt SQL reads, without stats. */
export function storedPlans(plans: StreamPlan[]): StoredPlan[] {
  return plans.map((p) => ({
    stream: p.stream,
    columns: p.columns,
    failure: p.failure,
    actionColumn: p.actionColumn ?? null,
    messageColumn: p.messageColumn ?? null,
    dstIpColumns: p.dstIpColumns ?? [],
    urlColumns: p.urlColumns ?? [],
  }));
}

/** A template as a new hunt, owned by whoever creates it. */
export function templateDraft(template: HuntTemplate): HuntDraft {
  return {
    name: template.name,
    hypothesis: template.hypothesis,
    techniques: [...template.techniques],
    status: "active",
    outcome: null,
    timeRange: template.timeRange,
    queries: template.queries.map((q) => ({ ...q })),
    schedule: null,
    templateId: template.id,
  };
}

const populated = (value: unknown) =>
  value !== null && value !== undefined && String(value).trim() !== "" && String(value) !== "-";

/** A row's fields in bookmark order: preferred columns first, then by name. */
export function bookmarkFieldOrder(fields: Record<string, unknown>): string[] {
  const rank = (name: string) => {
    const at = PREFERRED_FIELDS.indexOf(name);
    return at === -1 ? PREFERRED_FIELDS.length : at;
  };
  return Object.keys(fields).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The fields ticked by default: the populated ones, up to the server's cap. */
export function defaultBookmarkFields(fields: Record<string, unknown>): string[] {
  return bookmarkFieldOrder(fields)
    .filter((name) => populated(fields[name]))
    .slice(0, MAX_BOOKMARK_FIELDS);
}

/** The id a row carries, so a bookmark can find it again; none when the row has none. */
export function eventIdOf(fields: Record<string, unknown>): string | null {
  for (const key of ["_o2_id", "id"]) {
    const v = fields[key];
    if (populated(v) && (typeof v === "string" || typeof v === "number")) return String(v);
  }
  return null;
}

/** Only the picked fields, in the order offered. */
export function pickFields(
  fields: Record<string, unknown>,
  picked: string[],
): Record<string, unknown> {
  const wanted = new Set(picked);
  return Object.fromEntries(
    bookmarkFieldOrder(fields)
      .filter((name) => wanted.has(name))
      .slice(0, MAX_BOOKMARK_FIELDS)
      .map((name) => [name, fields[name]]),
  );
}

/** The SQL queries of a hunt, with their position, the only ones that can become a detection. */
export function sqlQueries(queries: HuntQuerySpec[]) {
  return queries.flatMap((q, index) => (q.kind === "sql" ? [{ ...q, index }] : []));
}
