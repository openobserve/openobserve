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

import type { I18nKey } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";

export type AlertSectionId = "watch" | "condition" | "notify";

/** Slots in the sectioned alert editor that step components teleport a slice of themselves into. */
export type AlertSectionSlot =
  | "watchMode"
  | "watchMeasure"
  | "watchFilters"
  | "watchWindow"
  | "watchGroup"
  | "watchThreshold"
  | "watchNote"
  | "whereNote"
  | "anomalyFilters"
  | "anomalyWindow"
  | "compositeChildren"
  | "conditionWarning"
  | "conditionGroup"
  | "conditionForecast"
  | "conditionCooldown"
  | "conditionFiring"
  | "queryCondition"
  | "querySchedule"
  | "settingsHold"
  | "settingsNotify"
  | "settingsNotifyMore"
  | "settingsNotifyOptional"
  | "advancedMessage"
  | "advancedOncall"
  | "advancedDetails"
  | "anomalyMode"
  | "anomalyCondition"
  | "anomalyTraining"
  | "anomalyConditionMore"
  | "anomalySchedule"
  | "compositeCondition"
  | "compositeOptional"
  | "previewRange"
  | "compositePreview"
  | "anomalyDetails"
  | "narrowPreview";

/** Teleport targets a step renders its slices into; absent or null keeps the slice inline. */
export type AlertSectionTargets = Partial<Record<AlertSectionSlot, HTMLElement | null>>;

export interface AlertSectionDef {
  id: AlertSectionId;
  /** The question the section asks, as its heading. */
  titleKey: I18nKey;
  /** The same question in a few words, for the section list and the Next button. */
  navKey: I18nKey;
  /** One sentence under the heading that tells the user how little this step asks. */
  helpKey: I18nKey;
  icon: IconName;
}

export const ALERT_SECTIONS: readonly AlertSectionDef[] = [
  {
    id: "watch",
    titleKey: "alerts.sections.watch.title",
    navKey: "alerts.sections.watch.nav",
    helpKey: "alerts.sections.watch.help",
    icon: "shield-alert-outline",
  },
  {
    id: "condition",
    titleKey: "alerts.sections.condition.title",
    navKey: "alerts.sections.condition.nav",
    helpKey: "alerts.sections.condition.help",
    icon: "rule",
  },
  {
    id: "notify",
    titleKey: "alerts.sections.notify.title",
    navKey: "alerts.sections.notify.nav",
    helpKey: "alerts.sections.notify.helpNamed",
    icon: "location-on",
  },
];

/** Change-tracking key for the measure on/off switch, which lives beside the form values. */
export const AGGREGATION_ENABLED_FIELD = "aggregation_enabled";

// First match wins, so a leaf of `query_condition` or `trigger_condition` comes before its parent.
const FIELD_SECTION_PREFIXES: ReadonlyArray<[string, AlertSectionId]> = [
  [AGGREGATION_ENABLED_FIELD, "watch"],
  ["stream_type", "watch"],
  ["stream_name", "watch"],
  ["is_real_time", "watch"],
  ["children", "watch"],
  ["query_condition.aggregation.warning_value", "condition"],
  ["query_condition.aggregation.multi_alert", "condition"],
  ["query_condition.promql_warning_value", "condition"],
  ["query_condition.promql_multi_alert", "condition"],
  ["query_condition.promql_rule_mode", "condition"],
  ["query_condition.multi_time_range", "condition"],
  ["query_condition.aggregation.group_by", "watch"],
  ["query_condition", "watch"],
  ["logGroupBy", "watch"],
  ["_ui.durationValue", "watch"],
  ["trigger_condition.period", "watch"],
  // The count threshold; the group count rule and PromQL series count share these paths but sit in section 2.
  ["trigger_condition.threshold", "watch"],
  ["trigger_condition.operator", "watch"],
  ["trigger_condition.warning", "condition"],
  ["composite_condition", "condition"],
  ["pending_period_sec", "condition"],
  ["_ui.forecast", "condition"],
  ["_ui.pendingPeriod", "condition"],
  ["trigger_condition.silence", "condition"],
  ["row_template", "notify"],
  ["trigger_condition", "condition"],
  ["_ui", "condition"],
  ["destinations", "notify"],
  ["workflows", "notify"],
  ["recovery_destinations", "notify"],
  ["warning_destinations", "notify"],
  ["notify_on_recovery", "notify"],
  ["keep_firing_for", "condition"],
  ["creates_incident", "notify"],
  ["incident_title_template", "notify"],
  ["template", "notify"],
  ["context_attributes", "notify"],
  ["oncall_team", "notify"],
  ["suppress_repeats", "condition"],
  ["name", "notify"],
  ["description", "notify"],
  ["priority", "notify"],
  ["tags", "notify"],
];

/** Which section owns a form field, by its `name=` path; unknown paths belong to the first section. */
export function sectionOfField(name: string): AlertSectionId {
  const hit = FIELD_SECTION_PREFIXES.find(
    ([prefix]) =>
      name === prefix ||
      name.startsWith(`${prefix}.`) ||
      name.startsWith(`${prefix}[`) ||
      name.startsWith(`${prefix}_`),
  );
  return hit ? hit[1] : "watch";
}
