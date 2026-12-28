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

import { suggestedResolveCause } from "@/components/alerts/incidentDetail/header/incidentHeader";
import type { Incident, IncidentRecordedCause, RcaBand } from "@/services/incidents";
import type { ResolutionCause } from "@/ts/interfaces/oncall";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { SYSTEM_ACTOR } from "@/utils/downtimes/quickMute";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import type { IncidentTargetKind } from "@/utils/incidents/incidentTarget";
import type { NoisyAlert } from "@/utils/incidents/noisyAlerts";
import { isLiveRca } from "@/utils/incidents/rcaCell";

const DAY_US = 86_400_000_000;

/** A cell of a main line and an optional quieter second line. */
export interface CellText {
  primary: I18nText;
  secondary?: I18nText;
  /** Nothing to say: the main line is quiet too. */
  muted?: boolean;
  /** The second line is good news. */
  good?: boolean;
}

/** How a person reads in a row; `me` is the viewer's email. */
export interface People {
  me: string;
  nameOf: (email: string) => string;
}

const LIST = "alerts.incidents.v8.list";

const TARGET_WORD: Record<IncidentTargetKind, I18nKey> = {
  workload: `${LIST}.target.workload`,
  node: `${LIST}.target.node`,
  job: `${LIST}.target.job`,
  service: `${LIST}.target.service`,
  host: `${LIST}.target.host`,
  other: `${LIST}.target.other`,
};

const NTH: Partial<Record<Intl.LDMLPluralRule, I18nKey>> = {
  one: `${LIST}.nth.one`,
  two: `${LIST}.nth.two`,
  few: `${LIST}.nth.few`,
};
// The words are English until they are translated, so the rule that picks them is too.
const ordinalRule = new Intl.PluralRules("en", { type: "ordinal" });

const ordinal = (t: TranslateFn, n: number) =>
  t(NTH[ordinalRule.select(n)] ?? `${LIST}.nth.other`, { n });

/** "3rd time on this node", or null when the server did not count. */
export function seenBefore(
  t: TranslateFn,
  repeat: Incident["repeat"],
  kind: IncidentTargetKind,
  now: number,
): { text: I18nText; tooltip: I18nText } | null {
  if (!repeat) return null;
  const { count, position, since } = repeat;
  const days = Math.max(1, Math.round((now * 1000 - since) / DAY_US));
  const target = t(TARGET_WORD[kind]);
  return {
    text:
      position <= 1
        ? t(`${LIST}.firstTime`, { target, days }, days)
        : t(`${LIST}.timesOn`, { target, nth: ordinal(t, position) }),
    tooltip: t(`${LIST}.timesTooltip`, { count, days }, count),
  };
}

/** What an incident promoted from an on-call page says instead; it came from no repeating alert. */
export const fromPageText = (
  t: TranslateFn,
  incident: Pick<Incident, "group_values" | "alert_count">,
): I18nText | null =>
  incident.group_values?.oncall_response_id
    ? joined(
        t(`${LIST}.fromPage`),
        incident.alert_count
          ? t(`${LIST}.alertsLinked`, { count: incident.alert_count }, incident.alert_count)
          : null,
      )
    : null;

export const incidentTitle = (
  t: TranslateFn,
  incident: Pick<Incident, "title" | "group_values">,
): I18nText => {
  if (incident.title) return raw(incident.title);
  const labels = Object.entries(incident.group_values ?? {});
  return labels.length
    ? raw(labels.map(([key, value]) => `${key}=${value}`).join(", "))
    : t("common.unknown");
};

const causeLabel = (t: TranslateFn, cause: ResolutionCause) => t(`oncall.cause_${cause}`);
const joined = (...parts: (string | null | undefined)[]) =>
  raw(parts.filter((part) => !!part?.trim()).join(" · "));

const byWhom = (t: TranslateFn, email: string, people: People): I18nText =>
  email === people.me
    ? t(`${LIST}.byYou`)
    : t(`${LIST}.byPerson`, { who: raw(people.nameOf(email)) });

export function ownerText(
  t: TranslateFn,
  incident: Pick<Incident, "assigned_to" | "acknowledged_by" | "status">,
  people: People,
): CellText {
  const { assigned_to: owner, acknowledged_by: ackedBy, status } = incident;
  if (owner) {
    const secondary =
      status === "resolved"
        ? undefined
        : t(status === "acknowledged" ? `${LIST}.acknowledged` : `${LIST}.notAcknowledged`);
    return { primary: raw(people.nameOf(owner)), secondary };
  }
  const primary = t("alerts.incidents.v8.header.noOwner");
  if (status !== "acknowledged" || !ackedBy) return { primary, muted: true };
  const secondary =
    ackedBy === people.me
      ? t(`${LIST}.acknowledgedByYou`)
      : t(`${LIST}.acknowledgedBy`, { who: raw(people.nameOf(ackedBy)) });
  return { primary, secondary, muted: true, good: true };
}

/** How it was closed, then the cause that was recorded. */
export function reasonText(
  t: TranslateFn,
  incident: Pick<Incident, "status" | "resolved_by" | "resolve_cause" | "resolve_note">,
): CellText {
  const { resolved_by: by, resolve_cause: cause, resolve_note: note } = incident;
  const secondary = cause
    ? joined(causeLabel(t, cause), note)
    : note?.trim()
      ? raw(note.trim())
      : t(`${LIST}.noCause`);
  if (!by) return { primary: t(`${LIST}.notRecorded`), secondary, muted: true };
  return {
    primary: t(by === SYSTEM_ACTOR ? `${LIST}.resolvedOnItsOwn` : `${LIST}.resolvedByPerson`),
    secondary,
  };
}

export function resolvedText(
  t: TranslateFn,
  incident: Pick<Incident, "resolved_at" | "resolved_by">,
  zone: string,
  people: People,
): CellText {
  const { resolved_at: at, resolved_by: by } = incident;
  const secondary = !by
    ? t(`${LIST}.notRecorded`)
    : by === SYSTEM_ACTOR
      ? t(`${LIST}.automatically`)
      : byWhom(t, by, people);
  return at
    ? { primary: raw(incidentTime(zone, at)), secondary }
    : { primary: t(`${LIST}.notRecorded`), secondary: by ? secondary : undefined, muted: true };
}

/** The cause somebody recorded for an earlier incident of the same alert and target. */
export function lastCauseText(
  t: TranslateFn,
  last: IncidentRecordedCause | null | undefined,
  zone: string,
  people: People,
): CellText {
  if (!last) return { primary: t(`${LIST}.noCause`), muted: true };
  const who = last.by && last.by !== SYSTEM_ACTOR ? raw(people.nameOf(last.by)) : null;
  return {
    primary: joined(causeLabel(t, last.cause), last.note),
    secondary: joined(who, incidentTime(zone, last.at)),
  };
}

/** The first of the incident's alerts that calibration called noisy; the opening alert when known. */
export function noisyAlertOf(
  incident: Pick<Incident, "alert_groups">,
  noisy: ReadonlyMap<string, NoisyAlert>,
  openingAlertId?: string,
): NoisyAlert | null {
  if (openingAlertId) return noisy.get(openingAlertId) ?? null;
  for (const { alert_id: id } of incident.alert_groups ?? []) {
    const found = noisy.get(id);
    if (found) return found;
  }
  return null;
}

/** The cause a finished analysis named, with how sure it is; null while a run is live. */
export function aiHeadline(rca: Incident["rca"]): { text: string; band: RcaBand | null } | null {
  if (isLiveRca(rca)) return null;
  const text = suggestedResolveCause(rca);
  if (!rca || !text) return null;
  const band = rca.state === "completed" ? rca.confidence : rca.summary.previous?.confidence;
  return { text, band: band ?? null };
}
