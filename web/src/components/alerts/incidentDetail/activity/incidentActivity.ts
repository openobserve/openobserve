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

import type { Incident, IncidentAlert } from "@/services/incidents";
import type { IncidentEvent } from "@/services/incidents.queries";
import { RESOLUTION_CAUSES, type ResolutionCause } from "@/ts/interfaces/oncall";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  RESPONSE_EVENT_TYPES,
  responseEvent,
  withoutUnranApprovals,
} from "@/utils/autoresolve/responseText";
import { SYSTEM_ACTOR } from "@/utils/downtimes/quickMute";
import { findingLabels, isOncallLinkKey } from "@/utils/incidents/findingDimensions";
import { shortList } from "@/utils/shortList";
import { linkText, type LinkKey } from "@/utils/security/caseGrouping";
import { toTimelineEntry } from "@/utils/security/cases";
import type { ActivityEntry, ActivityTone } from "./activityTypes";
import { analysisEntries, type RunHeadline } from "./analysisActivity";
import { isAnalysisType } from "./analysisRuns";
import { firingEntries, firingsOf, type Firing } from "./firingActivity";

export interface IncidentActivityInput {
  t: TranslateFn;
  incident: Pick<Incident, "first_alert_at" | "group_values" | "rca">;
  events: readonly IncidentEvent[];
  triggers: readonly IncidentAlert[];
  /** An email as the person's name. */
  nameOf: (email: string) => string;
  /** A planned time, which may lie ahead. */
  untilOf: (us: number) => string;
  /** Set once the Security messages are loaded; until then a case's own events keep their type names. */
  caseLocale?: string;
}

const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Names the server signs its own events with; none of them is a person. */
const SYSTEM_ACTORS = new Set([SYSTEM_ACTOR, "system", "o2-engine"]);

/** The person behind an event, or undefined when the system did it. */
export const personOf = (event: IncidentEvent): string | undefined => {
  const user = words(event.data?.user_id);
  return user && !SYSTEM_ACTORS.has(user) ? user : undefined;
};

/** The server's bookkeeping for a case's digests, which no timeline shows. */
const HIDDEN_TYPES = new Set(["EntitiesJoined", "EntitiesDigestClaimed"]);

/** Events only a security case writes, worded as its own page words them. */
const CASE_TYPES = new Set([
  "Verdict",
  "DetectionJoined",
  "AlertsAttached",
  "EventAttached",
  "ContinuationOf",
  "ContinuedAs",
  "RecurrenceOf",
  "RecurredAs",
  "PromotedFrom",
  "PromotedTo",
  "EscalatedTo",
  "Overflow",
  "EntitiesDigest",
]);

/** Whether the list needs the Security messages, which load apart from the rest. */
export const hasCaseEvents = (events: readonly IncidentEvent[]) =>
  events.some((event) => CASE_TYPES.has(event?.type) || event?.type === "EscalatedFrom");

function caseLine(t: TranslateFn, event: IncidentEvent, locale: string) {
  const entry = toTimelineEntry({ ...event });
  const names = entry.alertNames;
  const text =
    entry.kind === "link"
      ? linkText(t, entry.key as LinkKey)
      : t(
          `siem.cases.event.${entry.key}`,
          names
            ? {
                names: shortList(names, 3, locale, (more) =>
                  t("siem.cases.event.moreAlerts", { n: more }),
                ),
              }
            : entry.params,
          Number(entry.params.n ?? 1),
        );
  return { icon: entry.icon, text, message: words(entry.body) || undefined };
}

const isCause = (value: unknown): value is ResolutionCause =>
  (RESOLUTION_CAUSES as readonly unknown[]).includes(value);

const INFERRED_BY: Record<string, I18nKey> = {
  ai: "alerts.incidents.timeline.inferredByAi",
  alert_history: "alerts.incidents.timeline.inferredFromAlertHistory",
  service_graph: "alerts.incidents.timeline.inferredFromServiceGraph",
  workload: "alerts.incidents.timeline.inferredFromWorkload",
};

const RESPONSE_TONE: Record<ReturnType<typeof responseEvent>["tone"], ActivityTone> = {
  warning: "warning",
  error: "critical",
  success: "ok",
  neutral: "neutral",
};

const headlinesOf = (rca: Incident["rca"]): RunHeadline[] => {
  const previous = rca?.summary?.previous;
  const runs = [
    { endedAt: rca?.report_run?.ended_at ?? rca?.updated_at, text: rca?.summary?.headline },
    { endedAt: previous?.ended_at, text: previous?.headline },
  ];
  return runs.filter((run): run is RunHeadline => !!run.endedAt && !!run.text);
};

type Line = Omit<ActivityEntry, "id" | "at" | "category" | "actor"> &
  Partial<Pick<ActivityEntry, "category">>;

/** What one event says; an event type this build does not know keeps its own name. */
function lineOf(
  { t, incident, nameOf, untilOf, caseLocale }: IncidentActivityInput,
  event: IncidentEvent,
  openedBy: Firing | null,
): Line {
  const data: Record<string, unknown> = event.data ?? {};
  const person = personOf(event);
  const who = person ? raw(nameOf(person)) : undefined;
  const by = who
    ? t("alerts.incidents.v8.activity.byPerson", { who })
    : t("alerts.incidents.v8.activity.automatically");
  const reason = words(data.reason) ? [raw(words(data.reason))] : [];

  if (RESPONSE_EVENT_TYPES.has(event.type)) {
    const response = responseEvent(event);
    return {
      category: "ai",
      look: "line",
      tone: RESPONSE_TONE[response.tone],
      icon: response.icon,
      title: t("autoresolve.title"),
      text: response.reason
        ? t("autoresolve.response.event.declinedWithReason", response.params)
        : t(response.key, response.params),
    };
  }

  switch (event.type) {
    case "Created": {
      const labels = findingLabels(t, incident.group_values) ?? incident.group_values ?? {};
      return {
        look: "card",
        tone: "neutral",
        icon: "error-outline",
        title: t("alerts.incidents.v8.activity.opened"),
        sentence: openedBy
          ? {
              key: "alerts.incidents.v8.activity.openedBy",
              parts: { alert: { kind: "alert", value: openedBy.trigger.alert_name } },
            }
          : undefined,
        labels: Object.entries(labels).filter(([key, value]) => !!value && !isOncallLinkKey(key)),
      };
    }
    case "SplitFrom": {
      const source = INFERRED_BY[words(data.inferred_by)];
      return {
        look: "card",
        tone: "neutral",
        icon: "alt-route",
        title: t("alerts.incidents.timeline.badgeOpenedOnItsOwn"),
        sentence: {
          key: "alerts.incidents.timeline.splitFrom",
          parts: {
            alert: {
              kind: "alert",
              value: words(data.alert_name) || t("alerts.incidents.timeline.unnamedAlert"),
            },
            incident: {
              kind: "incident",
              value: words(data.from_title) || t("alerts.incidents.timeline.splitFromUntitled"),
              id: words(data.from_incident_id),
            },
          },
        },
        details: [...reason, ...(source ? [t(source)] : [])],
      };
    }
    // Only an alert without firing rows gets here; the rest show each firing.
    case "Alert": {
      const count = Number(data.count ?? 1);
      return {
        category: "firings",
        look: "firing",
        tone: "warning",
        icon: "notifications",
        title: t("alerts.incidents.v8.alerts.firing"),
        sentence: {
          key: "alerts.incidents.timeline.alertTriggered",
          parts: {
            alert: {
              kind: "alert",
              value: words(data.alert_name) || t("alerts.incidents.timeline.unnamedAlert"),
            },
            count: { kind: "text", value: String(count) },
          },
          plural: count,
        },
      };
    }
    case "SeverityUpgrade":
    case "SeverityOverride": {
      const change = { from: raw(words(data.from)), to: raw(words(data.to)) };
      return {
        look: "card",
        tone: "info",
        icon: "warning",
        title: t("alerts.incidents.v8.activity.severityChanged"),
        text: who
          ? t("alerts.incidents.v8.activity.severityFromToBy", { who, ...change })
          : t("alerts.incidents.v8.activity.severityFromTo", change),
        details: reason,
      };
    }
    case "Acknowledged":
      return {
        look: "line",
        tone: "ok",
        icon: "check-circle",
        title: t("alerts.incidents.timeline.badgeAcknowledged"),
        text: by,
      };
    case "AckEndedByPageResolve":
      return {
        look: "line",
        tone: "neutral",
        icon: "check",
        title: t("alerts.incidents.timeline.badgeAckEnded"),
        text: by,
        details: [t("alerts.incidents.timeline.ackEndedByPageResolve")],
      };
    case "Resolved": {
      const cause = isCause(data.cause)
        ? t("alerts.incidents.v8.activity.cause", { cause: t(`oncall.cause_${data.cause}`) })
        : who && t("alerts.incidents.v8.activity.causeNotRecorded");
      return {
        look: "card",
        tone: "ok",
        icon: "check-circle",
        title: t("alerts.incidents.timeline.badgeResolved"),
        text: by,
        details: [...reason, ...(cause ? [cause] : [])],
        message: words(data.note) || undefined,
      };
    }
    case "Reopened":
      return {
        look: "card",
        tone: "neutral",
        icon: "replay",
        title: t("alerts.incidents.timeline.badgeReopened"),
        text: by,
        details: reason,
      };
    case "TitleChanged": {
      const change = { from: raw(words(data.from)), to: raw(words(data.to)) };
      return {
        look: "line",
        tone: "neutral",
        icon: "edit",
        title: t("alerts.incidents.v8.activity.titleChanged"),
        text: who
          ? t("alerts.incidents.v8.activity.titleFromToBy", { who, ...change })
          : t("alerts.incidents.timeline.renamedFromTo", change),
      };
    }
    case "AssignmentChanged": {
      const owner = words(data.to) ? raw(nameOf(words(data.to))) : null;
      const reads = (): I18nText => {
        if (!owner) {
          return who
            ? t("alerts.incidents.v8.activity.ownerRemovedBy", { who })
            : t("alerts.incidents.timeline.assignmentRemoved");
        }
        return who
          ? t("alerts.incidents.v8.activity.ownerAssignedBy", { who, owner })
          : t("alerts.incidents.timeline.assignedTo", { user: owner });
      };
      return {
        look: "line",
        tone: "ok",
        icon: "person",
        title: t("alerts.incidents.v8.activity.ownerChanged"),
        text: reads(),
      };
    }
    case "DimensionsUpgraded":
      return {
        look: "line",
        tone: "neutral",
        icon: "arrow-upward",
        title: t("alerts.incidents.v8.activity.dimensionsChanged"),
        text: t("alerts.incidents.timeline.correlationKeyUpgraded"),
      };
    case "EscalatedFrom":
      return {
        look: "line",
        tone: "neutral",
        icon: "campaign",
        title: t("alerts.incidents.v8.activity.linkedCase"),
        text: linkText(t, "escalatedFrom"),
      };
    case "Comment":
      return {
        category: "notes",
        look: "line",
        tone: "info",
        icon: "chat",
        title: t("alerts.incidents.v8.activity.comment"),
        text: who,
        message: words(data.comment),
      };
    case "status_update": {
      const next = Number(data.next_update_at ?? 0);
      return {
        category: "notes",
        look: "card",
        tone: "accent",
        icon: "share",
        title: t("alerts.incidents.v8.activity.statusUpdate"),
        text: by,
        message: words(data.message),
        details: next
          ? [t("alerts.incidents.v8.activity.nextUpdate", { time: raw(untilOf(next)) })]
          : [],
      };
    }
    default:
      if (caseLocale && CASE_TYPES.has(event.type)) {
        const { icon, text, message } = caseLine(t, event, caseLocale);
        return { look: "line", tone: "neutral", icon, title: text, text: who && by, message };
      }
      return {
        look: "line",
        tone: "neutral",
        icon: "circle",
        title: raw(event.type),
        text: who && by,
        details: reason,
      };
  }
}

/** Everything that happened on the incident except its pages, oldest first. */
export function incidentActivity(input: IncidentActivityInput): ActivityEntry[] {
  const { t, incident, triggers, nameOf } = input;
  // A stored event this build cannot read may miss its type or time; one such row must not cost the list.
  const events = withoutUnranApprovals(
    input.events.filter(
      (event) => typeof event?.type === "string" && Number.isFinite(event.timestamp),
    ),
  );
  const firings = firingsOf(triggers);
  const first = firings[0];
  const openedBy =
    first &&
    first.trigger.alert_fired_at === incident.first_alert_at &&
    events.some((event) => event.type === "Created")
      ? first
      : null;
  const listed = new Set(triggers.map((trigger) => trigger.alert_id));

  const entries = events
    .filter(
      (event) =>
        !isAnalysisType(event.type) &&
        !HIDDEN_TYPES.has(event.type) &&
        !(event.type === "Alert" && listed.has(words(event.data?.alert_id))),
    )
    .map((event, index): ActivityEntry => {
      const person = personOf(event);
      return {
        id: `event-${event.type}-${event.timestamp}-${index}`,
        at: event.timestamp,
        category: "status",
        actor: person && nameOf(person),
        ...lineOf(input, event, openedBy),
      };
    });
  return byTime([
    ...entries,
    ...analysisEntries(t, events, nameOf, headlinesOf(incident.rca)),
    ...firingEntries(firings, t("alerts.incidents.v8.alerts.firing"), openedBy),
  ]);
}

/** Oldest first; entries of one moment keep the order they came in. */
export const byTime = (entries: readonly ActivityEntry[]) =>
  [...entries].sort((a, b) => a.at - b.at);
