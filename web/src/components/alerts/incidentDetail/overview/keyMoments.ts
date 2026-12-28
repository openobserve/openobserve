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

import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { Incident, IncidentAlert } from "@/services/incidents";
import type { IncidentEvent } from "@/services/incidents.queries";
import type { OnCallResponse } from "@/ts/interfaces/oncall";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { unfoldDuration } from "@/utils/incidents/incidentUnfold";
import type { ActivityEntry, ActivityTone } from "../activity/activityTypes";
import { incidentActivity } from "../activity/incidentActivity";
import type { ChangeRow } from "./changeEvents";

export interface KeyMoment {
  key: string;
  at: number;
  icon: IconName;
  tone: ActivityTone;
  /** Leads the line in bold. */
  strong?: I18nText;
  text: I18nText;
}

export interface KeyMomentsInput {
  t: TranslateFn;
  incident: Pick<Incident, "first_alert_at" | "group_values" | "rca" | "status">;
  events: readonly IncidentEvent[];
  triggers: readonly IncidentAlert[];
  /** The owner's page, when the incident sent one. */
  page: OnCallResponse | null;
  teamNameFor: (teamId: string | null) => string;
  nameOf: (email: string) => string;
  momentOf: (us: number) => string;
  earliest: ChangeRow | null;
  /** The page's server clock, microseconds. */
  now: number;
}

// Routine lines: Activity has them, a summary does not need them.
const MINOR = new Set(["Created", "Alert", "Comment", "DimensionsUpgraded", "TitleChanged"]);

const pageText = ({ t, page, teamNameFor, nameOf }: KeyMomentsInput): I18nText | null => {
  if (!page) return null;
  const team = raw(teamNameFor(page.team_id));
  if (page.acked_by)
    return t("alerts.incidents.v8.overview.moments.pagedAcked", {
      team,
      who: raw(nameOf(page.acked_by)),
    });
  return page.exhausted_at
    ? t("alerts.incidents.v8.overview.moments.pagedNobody", { team })
    : t("alerts.incidents.v8.overview.moments.paged", { team });
};

/** The first firing with its page, and the first firing of every alert that joined later. */
function firingMoments(input: KeyMomentsInput): KeyMoment[] {
  const { t, triggers } = input;
  const firsts = new Map<string, IncidentAlert>();
  for (const trigger of triggers) {
    const known = firsts.get(trigger.alert_id);
    if (!known || trigger.alert_fired_at < known.alert_fired_at)
      firsts.set(trigger.alert_id, trigger);
  }
  const page = pageText(input);
  return [...firsts.values()]
    .sort((a, b) => a.alert_fired_at - b.alert_fired_at)
    .map(({ alert_id, alert_name, alert_fired_at }, index) => {
      const alert = raw(alert_name);
      const text = index
        ? t("alerts.incidents.v8.overview.moments.joined", { alert })
        : t("alerts.incidents.v8.overview.moments.firstFiring", { alert });
      return {
        key: `firing-${alert_id}`,
        at: alert_fired_at,
        icon: "notifications-active",
        tone: index ? "warning" : "critical",
        text: !index && page ? raw(`${text} ${page}`) : text,
      };
    });
}

const entryText = (t: TranslateFn, { sentence, text, message }: ActivityEntry): I18nText => {
  if (!sentence) return text ?? raw(message ?? "");
  const words = Object.fromEntries(
    Object.entries(sentence.parts).map(([name, part]) => [name, part.value]),
  );
  return sentence.plural === undefined
    ? t(sentence.key, words)
    : t(sentence.key, words, sentence.plural);
};

/** The incident's story in a few lines, oldest first, ending now while it is open. */
export function keyMoments(input: KeyMomentsInput): KeyMoment[] {
  const { t, incident, events, nameOf, momentOf, earliest, now } = input;
  // Without firings nothing else says when it began, so the opening stays.
  const told = events.filter(
    ({ type }) => !MINOR.has(type) || (type === "Created" && !input.triggers.length),
  );
  const actions = incidentActivity({ t, incident, events: told, triggers: [], nameOf, momentOf });
  const moments: KeyMoment[] = [
    ...firingMoments(input),
    ...actions.map((entry) => ({
      key: entry.id,
      at: entry.at,
      icon: entry.icon,
      tone: entry.tone,
      strong: entry.title,
      text: entryText(t, entry),
    })),
  ];
  if (earliest)
    moments.push({
      key: "earliest",
      at: earliest.at,
      icon: "warning",
      tone: "warning",
      strong: t("alerts.incidents.v8.overview.moments.earliest"),
      text: t("alerts.incidents.v8.overview.moments.earliestText", {
        reason: earliest.badge,
        object: raw(earliest.object),
        duration: unfoldDuration(t, incident.first_alert_at - earliest.at),
      }),
    });
  moments.sort((a, b) => a.at - b.at);
  if (incident.status !== "resolved")
    moments.push({
      key: "now",
      at: now,
      icon: "radio-button-unchecked",
      tone: "info",
      strong: t("alerts.incidents.v8.overview.moments.now"),
      text: raw(""),
    });
  return moments;
}

const HEAD = 4;
const TAIL = 8;

/** A long story keeps how it began and where it stands; Activity has the middle. */
export const foldMoments = (moments: readonly KeyMoment[]) =>
  moments.length <= HEAD + TAIL + 1
    ? { head: [...moments], hidden: 0, tail: [] }
    : {
        head: moments.slice(0, HEAD),
        hidden: moments.length - HEAD - TAIL,
        tail: moments.slice(-TAIL),
      };
