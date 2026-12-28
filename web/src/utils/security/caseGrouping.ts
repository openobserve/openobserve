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

// How cases group, go quiet and link to each other, read the same way by the list, the case page and the detection.

import type { CaseOptions } from "@/services/securitySigma";
import type { I18nText, TranslateFn } from "@/types/i18n";
import { withoutUnranApprovals } from "@/utils/autoresolve/responseText";
import type { CaseEntityKind, IncidentEventRaw, TimelineEntry } from "./cases";
import { securityClock, securityTime } from "./time";

export const DEFAULT_QUIET_AFTER_HOURS = 24;
export const MAX_QUIET_AFTER_HOURS = 168;
export const DEFAULT_AUTO_CLOSE_LOW_PRIORITY_DAYS = 7;
export const MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS = 90;
export const DEFAULT_SPAN_MINUTES = 7 * 24 * 60;
export const MIN_SPAN_MINUTES = 60;
export const MAX_SPAN_MINUTES = 30 * 24 * 60;
/** Alerts closer than this read as one run on the timeline. */
export const RUN_GAP_US = 3_600_000_000;
/** The server's `Resolved` reason when the sweep closes a quiet case. */
export const NO_FURTHER_ACTIVITY_REASON = "No further activity";
/** The most entities the server lists on one case (`MAX_LISTED_ENTITIES`); a full list may hold more. */
export const MAX_LISTED_ENTITIES = 25;
/** The most related cases a case lists (`MAX_RELATED_CASES`); the rest are only counted. */
export const MAX_RELATED_CASES = 10;
/** Split-out cases a detection's case names in its header before counting the rest. */
export const MAX_SPLIT_LINKS = 2;

/** Detection attributes the server stores case options in; mirrors `CaseOptions::of_attributes`. */
const ATTRIBUTE = {
  grouping: "siem_case_grouping",
  reopen: "siem_case_reopen",
  span: "siem_case_span_minutes",
  notify: "siem_notify_new_entities",
} as const;

/** Server bookkeeping that is not activity a person reads. */
const HIDDEN_EVENT_TYPES = new Set(["EntitiesJoined", "EntitiesDigestClaimed"]);

/** What each link calls the other record: by title once loaded, else by which way it points. */
const LINK_NAME = {
  continues: ["case", "earlierCase"],
  recurrenceOf: ["case", "earlierCase"],
  continuedIn: ["case", "laterCase"],
  recurredAs: ["case", "laterCase"],
  promotedFrom: ["detection", "detectionCase"],
  promotedTo: ["entity", "aCase"],
  escalatedTo: ["incident", "anIncident"],
  escalatedFrom: ["case", "aCase"],
} as const;

/** The `siem.cases.links` key of a link whose text key differs from its link key. */
const LINK_TEXT: Partial<Record<keyof typeof LINK_NAME, string>> = {
  promotedFrom: "movedFrom",
  promotedTo: "movedOut",
};

export type SpanUnit = "minutes" | "hours" | "days";
export type LinkKey = keyof typeof LINK_NAME;

export interface EntitySummary {
  count: number;
  /** The kind every entity shares, else null. */
  kind: CaseEntityKind | null;
  /** The entities the cell names, a searched one first. */
  shown: { kind: CaseEntityKind; value: string; match: boolean }[];
  /** The list is at the server's cap, so the case may name more than `count`. */
  capped: boolean;
}

/** The other cases a case's events point to. */
export interface CaseLinks {
  continues: string | null;
  continuedIn: string | null;
  recurrenceOf: string | null;
  recurredAs: string | null;
  /** The detection's case an entity's own case was split out of. */
  promotedFrom: string | null;
  /** The entity cases split out of a detection's case, newest first, with the entity an event names. */
  promotedTo: { id: string; entity: string | null }[];
}

/** True once an open case has had no alert for the org's quiet period; a closed case never reads quiet. */
export function isQuiet(
  c: { status?: string; last_alert_at?: number },
  nowMs: number,
  quietAfterHours: number,
): boolean {
  const last = Number(c.last_alert_at) || 0;
  if (c.status === "resolved" || !last) return false;
  return nowMs - last / 1000 >= quietAfterHours * 3_600_000;
}

/** The count and first entities of a case, the one matching the entity search first. */
export function entitySummary(
  entities: { kind: CaseEntityKind; value: string }[],
  searched = "",
  max = 2,
): EntitySummary {
  const needle = searched.trim().toLowerCase();
  const matches = (value: string) => !!needle && value.toLowerCase().includes(needle);
  const ordered = needle
    ? [...entities.filter((e) => matches(e.value)), ...entities.filter((e) => !matches(e.value))]
    : entities;
  const kinds = new Set(entities.map((e) => e.kind));
  return {
    count: entities.length,
    kind: kinds.size === 1 ? entities[0].kind : null,
    shown: ordered.slice(0, max).map((e) => ({ ...e, match: matches(e.value) })),
    capped: entities.length >= MAX_LISTED_ENTITIES,
  };
}

/** The other record a link points to, by its title, never its id. */
export function linkedName(t: TranslateFn, key: LinkKey, title?: string | null): I18nText {
  const [kind, unnamed] = LINK_NAME[key];
  const name = title?.trim();
  return name
    ? t(`siem.cases.linkedName.${kind}`, { title: name })
    : t(`siem.cases.linkedName.${unnamed}`);
}

/** A link's sentence, as the header chip and the timeline both read it. */
export function linkText(t: TranslateFn, key: LinkKey, title?: string | null): I18nText {
  return t(`siem.cases.links.${LINK_TEXT[key] ?? key}`, { name: linkedName(t, key, title) });
}

/** "Shares 2 source IPs: a and b"; past the listed entities it reads "and N more" and names no single kind. */
export function sharedEntitiesText(
  t: TranslateFn,
  locale: string,
  shared: { kind: CaseEntityKind; value: string }[],
  sharedCount: number,
): I18nText {
  const summary = entitySummary(shared, "", shared.length);
  const count = Math.max(sharedCount, summary.count);
  const kind = count === summary.count ? (summary.kind ?? "mixed") : "mixed";
  const more = count - summary.count;
  const names: string[] = summary.shown.map((e) => e.value);
  const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    more > 0 ? [...names, t("siem.cases.related.moreEntities", { n: more })] : names,
  );
  return t("siem.cases.related.shares", {
    entities: t(`siem.cases.entityCount.${kind}`, { n: count }, count),
    list,
  });
}

/** Continuation, recurrence and split links in a case's events; the latest of each single link wins. */
export function caseLinksOf(events: IncidentEventRaw[] | null | undefined): CaseLinks {
  const links: CaseLinks = {
    continues: null,
    continuedIn: null,
    recurrenceOf: null,
    recurredAs: null,
    promotedFrom: null,
    promotedTo: [],
  };
  const field: Record<string, Exclude<keyof CaseLinks, "promotedTo">> = {
    ContinuationOf: "continues",
    ContinuedAs: "continuedIn",
    RecurrenceOf: "recurrenceOf",
    RecurredAs: "recurredAs",
    PromotedFrom: "promotedFrom",
  };
  const ordered = [...(events ?? [])].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  for (const event of ordered) {
    const type = String(event.type ?? "");
    const id = event.data?.incident_id;
    if (typeof id !== "string" || !id) continue;
    if (type === "PromotedTo") {
      const value = (event.data?.entity as { value?: unknown } | undefined)?.value;
      const entity = typeof value === "string" && value ? value : null;
      links.promotedTo = [{ id, entity }, ...links.promotedTo.filter((p) => p.id !== id)];
    }
    const key = field[type];
    if (key) links[key] = id;
  }
  return links;
}

/** The case whose escalation opened this incident, else null; a case linked into an existing incident is not it. */
export function openedFromCase(
  events: readonly { type?: string; data?: Record<string, unknown> | null }[] | null | undefined,
): string | null {
  // The server sets `announced` only on the escalation that opened the incident.
  const opened = (events ?? []).find(
    (e) => e.type === "EscalatedFrom" && Array.isArray(e.data?.announced),
  );
  const id = opened?.data?.case_id;
  return typeof id === "string" && id ? id : null;
}

/** Whose analysis an incident shows: an opening case's, its own, or unknown until its events load. */
export function analysisSource(
  events: Parameters<typeof openedFromCase>[0],
  eventsFailed: boolean,
  linked: boolean,
): { caseId: string } | "own" | "loading" | "failed" {
  if (events) {
    const caseId = openedFromCase(events);
    return caseId ? { caseId } : "own";
  }
  // Only a linked incident can have been opened by a case's escalation.
  if (!linked) return "own";
  return eventsFailed ? "failed" : "loading";
}

/** How many entities the overview names before "and N more": at least `preview` and every one
 * waiting for a decision; a single leftover is named rather than counted. */
export function previewSize(
  entities: readonly { value: string }[],
  waiting: ReadonlySet<string>,
  preview: number,
): number {
  const size = Math.max(preview, entities.filter((e) => waiting.has(e.value)).length);
  return entities.length > size + 1 ? size : entities.length;
}

/** The entities with those waiting for a decision first, each group in its own order. */
export function decisionsFirst<T extends { value: string }>(
  entities: readonly T[],
  waiting: ReadonlySet<string>,
): T[] {
  const first = entities.filter((e) => waiting.has(e.value));
  return [...first, ...entities.filter((e) => !waiting.has(e.value))];
}

/** Drops the server's bookkeeping events before the timeline reads them. */
export function visibleEvents(events: IncidentEventRaw[] | null | undefined): IncidentEventRaw[] {
  const shown = (events ?? []).filter((e) => !HIDDEN_EVENT_TYPES.has(String(e.type ?? "")));
  return withoutUnranApprovals(shown);
}

const isDigest = (e: TimelineEntry) => e.key.startsWith("entitiesDigest.");
const foldable = (e: TimelineEntry) => e.key === "alert" || isDigest(e);

/** Folds newest-first alert and digest lines less than `gapUs` apart into one run; other lines stay. */
export function collapseRuns(entries: TimelineEntry[], gapUs = RUN_GAP_US): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  let run: TimelineEntry[] = [];
  const flush = () => {
    if (run.length > 1) out.push(runEntry(run));
    else out.push(...run);
    run = [];
  };
  for (const entry of entries) {
    const prev = run[run.length - 1];
    if (foldable(entry) && (!prev || prev.timestamp - entry.timestamp < gapUs)) {
      run.push(entry);
      continue;
    }
    flush();
    if (foldable(entry)) run.push(entry);
    else out.push(entry);
  }
  flush();
  return out;
}

function runEntry(run: TimelineEntry[]): TimelineEntry {
  const alerts = run.filter((e) => e.key === "alert");
  const n = alerts.reduce((sum, e) => sum + (Number(e.params.n) || 1), 0);
  const digests = run.length - alerts.length;
  const from = run[run.length - 1].timestamp / 1000;
  const to = run[0].timestamp / 1000;
  const sameDay = new Date(from).toDateString() === new Date(to).toDateString();
  return {
    timestamp: run[0].timestamp,
    kind: "alert",
    icon: "notifications-active",
    key: digests ? "alertRunDigests" : "alertRun",
    params: {
      n,
      from: securityTime(from),
      to: sameDay ? securityClock(to) : securityTime(to),
      digests,
    },
  };
}

/** Reads a detection's case options from its attributes; an unknown value reads as unset. */
export function caseOptionsOf(attributes: Record<string, unknown> | null | undefined): CaseOptions {
  const get = (key: string) =>
    String(attributes?.[key] ?? "")
      .trim()
      .toLowerCase();
  const grouping = get(ATTRIBUTE.grouping);
  const notify = get(ATTRIBUTE.notify);
  const span = Number.parseInt(get(ATTRIBUTE.span), 10);
  return {
    grouping: grouping === "entity" || grouping === "detection" ? grouping : null,
    reopen: get(ATTRIBUTE.reopen) === "true",
    span_minutes: Number.isFinite(span)
      ? Math.min(MAX_SPAN_MINUTES, Math.max(MIN_SPAN_MINUTES, span))
      : null,
    notify_new_entities: notify === "hourly" || notify === "off" ? notify : null,
  };
}

/** A span in the largest unit that holds it exactly, so a saved span never changes by rounding. */
export function spanField(minutes: number | null | undefined): { value: number; unit: SpanUnit } {
  const m = minutes ?? DEFAULT_SPAN_MINUTES;
  if (m % 1440 === 0) return { value: m / 1440, unit: "days" };
  return m % 60 === 0 ? { value: m / 60, unit: "hours" } : { value: m, unit: "minutes" };
}

export function spanMinutes(value: number, unit: SpanUnit): number {
  return value * { minutes: 1, hours: 60, days: 1440 }[unit];
}
