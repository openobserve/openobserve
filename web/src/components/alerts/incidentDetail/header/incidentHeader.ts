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

import type {
  Incident,
  IncidentAlert,
  IncidentWithAlerts,
  RcaOutcome,
  RcaSummary,
} from "@/services/incidents";
import type { I18nText, TranslateFn } from "@/types/i18n";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import type { QuickMuteAlertContext } from "@/utils/downtimes/quickMute";

/** The longest resolve note the server takes. */
export const MAX_RESOLVE_NOTE_CHARS = 2_000;

const OUTCOMES_WITH_A_CAUSE = new Set<RcaOutcome>([
  "root_cause_identified",
  "multiple_root_causes",
  "contributing_factor",
]);

/** The likely cause the latest finished analysis names, or null when it named none. */
export function suggestedResolveCause(rca: RcaSummary | null | undefined): string | null {
  if (!rca) return null;
  const { outcome, headline } =
    rca.state === "completed"
      ? { outcome: rca.outcome, headline: rca.summary?.headline }
      : { outcome: rca.summary?.previous?.outcome, headline: rca.summary?.previous?.headline };
  return outcome && OUTCOMES_WITH_A_CAUSE.has(outcome) ? headline?.trim() || null : null;
}

/** Only the detail of a security case carries its related cases. */
export const isSecurityCase = (incident: IncidentWithAlerts): boolean =>
  incident.related_cases !== undefined;

const labelsText = (labels: IncidentAlert["labels"]) =>
  Object.entries(labels ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join(", ");

/** The incident's own alerts a mute can take, latest firing first, each with its firing groups. */
export function muteTargets(
  triggers: readonly IncidentAlert[],
  definitions: readonly { id?: string | null; folder_id?: string }[],
): QuickMuteAlertContext[] {
  const folders = new Map(definitions.map((alert) => [alert.id, alert.folder_id]));
  const targets = new Map<string, QuickMuteAlertContext>();
  const latestFirst = [...triggers].sort((a, b) => b.alert_fired_at - a.alert_fired_at);
  for (const firing of latestFirst) {
    // An outside system's alert and an AutoObserve finding have no alert here to mute.
    if ((firing.alert_kind ?? "internal") !== "internal") continue;
    const { alert_id: alertId, group_key: key } = firing;
    const target = targets.get(alertId) ?? {
      alertId,
      name: firing.alert_name,
      folderId: folders.get(alertId),
    };
    targets.set(alertId, target);
    if (!key || target.groups?.some((group) => group.key === key)) continue;
    target.groupKey ??= key;
    target.groups = [...(target.groups ?? []), { key, labelsText: labelsText(firing.labels) }];
  }
  return [...targets.values()];
}

export const severityWord = (t: TranslateFn, severity: Incident["severity"]): I18nText | null => {
  switch (severity) {
    case "P1":
      return t("components.badge.severity.critical");
    case "P2":
      return t("components.badge.severity.high");
    case "P3":
      return t("components.badge.severity.medium");
    case "P4":
      return t("components.badge.severity.low");
    default:
      return null;
  }
};

export const isAnalysisLive = (rca: RcaSummary | null | undefined) => isLiveRca(rca) && !rca?.stale;
