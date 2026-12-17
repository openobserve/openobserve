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
import type { AlertSectionId } from "./alertFormSections";
import { isLibraryAttribute } from "@/components/alertLibrary/libraryInstall";

export type AlertKind = "scheduled" | "realtime" | "anomaly" | "composite";
export type AlertQueryShape = "filters" | "sql" | "promql" | "anomaly" | "composite";

export type AlertSettingId =
  | "vrl"
  | "warning"
  | "groupBy"
  | "ruleExpression"
  | "forecast"
  | "compareWithPast"
  | "holdFor"
  | "anomalyDirection"
  | "anomalyWindow"
  | "compositeWarningCounts"
  | "compositeStalePolicy"
  | "createsIncident"
  | "template"
  | "rowTemplate"
  | "variables"
  | "anomalyTemplate"
  | "recovery"
  | "warningDestinations"
  | "keepFiring"
  | "suppressRepeats"
  | "suppressWhen"
  | "oncall"
  | "anomalyRecordOnly"
  | "description"
  | "cooldown"
  | "tags"
  | "priority"
  | "anomalyTags"
  | "anomalyPriority";

export interface AlertSettingTierDef {
  id: AlertSettingId;
  section: AlertSectionId;
  /** The owning step renders its "+ name" link beside the control it extends. */
  inline?: boolean;
  /** Lives folded in Alert Rules; every other setting without `inline` lives on the Advanced tab. */
  rules?: boolean;
}

export interface AlertTierContext {
  kind: AlertKind;
  shape: AlertQueryShape;
  incidentsEnabled: boolean;
  oncallEnabled: boolean;
  suppressRepeatsEnabled: boolean;
}

/** The form fields the tier rules read; structural, so the loosely typed form fits. */
export interface AlertTierForm {
  description?: unknown;
  tags?: unknown[];
  priority?: unknown;
  template?: unknown;
  row_template?: unknown;
  context_attributes?: unknown[];
  creates_incident?: boolean;
  notify_on_recovery?: boolean;
  recovery_destinations?: unknown[];
  warning_destinations?: unknown[];
  keep_firing_for?: unknown;
  suppress_repeats?: boolean;
  suppression?: { items?: unknown[]; query?: unknown } | null;
  oncall_team?: unknown;
  pending_period_sec?: unknown;
  logGroupBy?: unknown[];
  _ui?: { forecast?: unknown } | null;
  trigger_condition?: {
    warning_threshold?: unknown;
    frequency_type?: string;
    silence?: unknown;
  } | null;
  query_condition?: {
    vrl_function?: unknown;
    multi_time_range?: unknown[];
    multi_alert?: boolean;
    promql_rule_mode?: boolean;
    promql_warning_value?: unknown;
    aggregation?: { group_by?: unknown[]; warning_value?: unknown } | null;
  } | null;
  composite_condition?: {
    warning_counts_as_firing?: boolean;
    stale_child_policy?: string;
  } | null;
}

export interface AnomalyTierForm {
  alert_direction?: string;
  alert_window_buckets?: unknown;
  alert_window_fire_pct?: unknown;
  alert_window_recover_pct?: unknown;
  alert_enabled?: boolean;
  template?: unknown;
  tags?: unknown[];
  priority?: unknown;
}

export interface AlertTierValues {
  form: AlertTierForm;
  anomaly: AnomalyTierForm | null;
}

// One fixed home each: `rules` and `inline` in Alert Rules, the rest on the Advanced tab.
export const ALERT_SETTING_TIERS: readonly AlertSettingTierDef[] = [
  { id: "holdFor", section: "condition", rules: true },
  { id: "groupBy", section: "condition", rules: true },
  { id: "compareWithPast", section: "condition" },
  { id: "vrl", section: "condition", inline: true },
  { id: "ruleExpression", section: "condition" },
  { id: "anomalyDirection", section: "condition" },
  { id: "anomalyWindow", section: "condition" },
  { id: "compositeWarningCounts", section: "condition", rules: true },
  { id: "compositeStalePolicy", section: "condition", rules: true },
  { id: "warning", section: "condition", inline: true },
  { id: "forecast", section: "condition", inline: true },
  { id: "cooldown", section: "condition", rules: true },
  { id: "keepFiring", section: "condition", rules: true },
  { id: "suppressRepeats", section: "condition", rules: true },
  { id: "suppressWhen", section: "condition", rules: true },
  { id: "recovery", section: "notify", rules: true },
  { id: "warningDestinations", section: "notify", rules: true },
  { id: "oncall", section: "notify" },
  { id: "anomalyRecordOnly", section: "notify", rules: true },
  { id: "createsIncident", section: "notify", rules: true },
  { id: "template", section: "notify" },
  { id: "rowTemplate", section: "notify" },
  { id: "variables", section: "notify" },
  { id: "anomalyTemplate", section: "notify" },
  { id: "tags", section: "notify" },
  { id: "priority", section: "notify" },
  { id: "anomalyTags", section: "notify" },
  { id: "anomalyPriority", section: "notify" },
  { id: "description", section: "notify" },
];

/** The settings each section's Optional Settings group holds, in row order. */
export type OptionalItemId =
  | "compositeWarningCounts"
  | "compositeStalePolicy"
  | "holdFor"
  | "warning"
  | "forecast"
  | "cooldown"
  | "keepFiring"
  | "suppressRepeats"
  | "suppressWhen"
  | "createsIncident"
  | "recovery"
  | "warningDestinations";
export const OPTIONAL_CONDITION_ITEMS: readonly OptionalItemId[] = [
  "compositeWarningCounts",
  "compositeStalePolicy",
  "holdFor",
  "warning",
  "forecast",
  "cooldown",
  "keepFiring",
  "suppressRepeats",
  "suppressWhen",
];
export const OPTIONAL_NOTIFY_ITEMS: readonly OptionalItemId[] = [
  "createsIncident",
  "recovery",
  "warningDestinations",
];
export const OPTIONAL_ITEM_NAMES: Record<OptionalItemId, I18nKey> = {
  compositeWarningCounts: "alerts.tiers.names.compositeWarningCounts",
  compositeStalePolicy: "alerts.tiers.names.compositeStalePolicy",
  holdFor: "alerts.tiers.names.holdFor",
  warning: "alerts.form.warning.label",
  forecast: "alerts.forecast.modeForecast",
  cooldown: "alerts.form.remind.label",
  keepFiring: "alerts.tiers.names.keepFiring",
  suppressRepeats: "alerts.tiers.names.suppressRepeats",
  suppressWhen: "alerts.tiers.names.suppressWhen",
  createsIncident: "alerts.plain.openIncident",
  recovery: "alerts.tiers.names.recovery",
  warningDestinations: "alerts.tiers.names.warningDestinations",
};

// A setting with no row while another one is set: forecast replaces the query, record only the message.
const REPLACED_BY: Partial<Record<AlertSettingId, AlertSettingId>> = {
  ruleExpression: "forecast",
  anomalyTemplate: "anomalyRecordOnly",
};
// Matches the new alert's `trigger_condition.silence` in useAlertForm.
const DEFAULT_SILENCE_MINUTES = 10;

/** Its home is the Advanced tab: not shown in the steps of Alert Rules. */
export const isAdvancedHome = (def: AlertSettingTierDef): boolean => !def.inline && !def.rules;

export interface AlertTierState {
  /** The setting applies to this alert type and build at all. */
  available: (id: AlertSettingId) => boolean;
  /** The setting holds a non-default value, so it always shows. */
  isSet: (id: AlertSettingId) => boolean;
  revealed: ReadonlySet<AlertSettingId>;
  expanded: (section: AlertSectionId) => boolean;
}

const defOf = (id: AlertSettingId) => ALERT_SETTING_TIERS.find((d) => d.id === id);
const has = (v: unknown) => v !== undefined && v !== null && v !== "";
const filled = (list: unknown[] | undefined) => (list ?? []).some(has);

export function alertTierContext(input: {
  isRealTime: string;
  queryType?: string;
  incidentsEnabled: boolean;
  oncallEnabled: boolean;
  suppressRepeatsEnabled: boolean;
}): AlertTierContext {
  const { isRealTime, queryType, ...flags } = input;
  const kind: AlertKind =
    isRealTime === "true"
      ? "realtime"
      : isRealTime === "anomaly" || isRealTime === "composite"
        ? isRealTime
        : "scheduled";
  let shape: AlertQueryShape = "filters";
  if (kind === "anomaly" || kind === "composite") shape = kind;
  else if (kind === "scheduled" && (queryType === "sql" || queryType === "promql"))
    shape = queryType;
  return { kind, shape, ...flags };
}

export function tierAvailable(id: AlertSettingId, ctx: AlertTierContext): boolean {
  const scheduled = ctx.kind === "scheduled";
  switch (id) {
    case "groupBy":
      return scheduled && ctx.shape === "filters";
    case "vrl":
    case "compareWithPast":
      return scheduled && ctx.shape === "sql";
    case "ruleExpression":
    case "forecast":
      return scheduled && ctx.shape === "promql";
    case "warning":
    case "recovery":
    case "warningDestinations":
    case "keepFiring":
      return scheduled;
    // Same build gate as Suppress Repeats: both are enforced only by the enterprise server.
    case "suppressRepeats":
    case "suppressWhen":
      return scheduled && ctx.suppressRepeatsEnabled;
    case "holdFor":
      return scheduled || ctx.kind === "composite";
    case "createsIncident":
      return ctx.kind !== "anomaly" && ctx.incidentsEnabled;
    case "oncall":
      return ctx.kind !== "anomaly" && ctx.kind !== "composite" && ctx.oncallEnabled;
    // A composite reads no rows, so the server refuses a row text.
    case "rowTemplate":
      return ctx.kind !== "anomaly" && ctx.kind !== "composite";
    case "anomalyDirection":
    case "anomalyWindow":
    case "anomalyTemplate":
    case "anomalyRecordOnly":
    case "anomalyTags":
    case "anomalyPriority":
      return ctx.kind === "anomaly";
    case "compositeWarningCounts":
    case "compositeStalePolicy":
      return ctx.kind === "composite";
    default:
      return ctx.kind !== "anomaly";
  }
}

/** Availability for this alert as filled in: the one rule the rows read. */
export function tierApplies(
  id: AlertSettingId,
  ctx: AlertTierContext,
  values: AlertTierValues,
): boolean {
  const replacedBy = REPLACED_BY[id];
  return tierAvailable(id, ctx) && !(replacedBy && tierIsSet(replacedBy, values));
}

function anomalyIsSet(id: AlertSettingId, a: AnomalyTierForm): boolean {
  switch (id) {
    case "anomalyDirection":
      return has(a.alert_direction) && a.alert_direction !== "both";
    case "anomalyWindow":
      return (
        (has(a.alert_window_buckets) && Number(a.alert_window_buckets) !== 1) ||
        (has(a.alert_window_fire_pct) && Number(a.alert_window_fire_pct) !== 100) ||
        has(a.alert_window_recover_pct)
      );
    case "anomalyTemplate":
      return has(a.template);
    case "anomalyRecordOnly":
      return a.alert_enabled === false;
    case "anomalyTags":
      return filled(a.tags);
    case "anomalyPriority":
      return has(a.priority);
    default:
      return false;
  }
}

export function tierIsSet(id: AlertSettingId, v: AlertTierValues): boolean {
  if (id.startsWith("anomaly")) return v.anomaly ? anomalyIsSet(id, v.anomaly) : false;
  const fd = v.form;
  const qc = fd.query_condition ?? {};
  switch (id) {
    case "vrl":
      return has(qc.vrl_function);
    case "warning":
      return (
        has(fd.trigger_condition?.warning_threshold) ||
        has(qc.aggregation?.warning_value) ||
        has(qc.promql_warning_value)
      );
    case "groupBy":
      return filled(fd.logGroupBy) || filled(qc.aggregation?.group_by) || qc.multi_alert === true;
    case "ruleExpression":
      return qc.promql_rule_mode === true;
    case "forecast":
      return has(fd._ui?.forecast);
    case "compareWithPast":
      return (qc.multi_time_range ?? []).length > 0;
    case "holdFor":
      return Number(fd.pending_period_sec) > 0;
    case "compositeWarningCounts":
      return fd.composite_condition?.warning_counts_as_firing === false;
    case "compositeStalePolicy":
      return has(fd.composite_condition?.stale_child_policy)
        ? fd.composite_condition?.stale_child_policy !== "use_last_state"
        : false;
    case "createsIncident":
      return fd.creates_incident === true;
    case "template":
      return has(fd.template);
    case "rowTemplate":
      return has(fd.row_template);
    case "variables":
      return (fd.context_attributes ?? []).some(
        (a) => !isLibraryAttribute((a as { key?: unknown } | null)?.key),
      );
    case "recovery":
      return fd.notify_on_recovery === true || (fd.recovery_destinations ?? []).length > 0;
    case "warningDestinations":
      return filled(fd.warning_destinations);
    case "keepFiring":
      return Number(fd.keep_firing_for) > 0;
    case "suppressRepeats":
      return fd.suppress_repeats === true;
    case "suppressWhen":
      return (fd.suppression?.items ?? []).length > 0 || !!fd.suppression?.query;
    case "oncall":
      return has(fd.oncall_team);
    case "cooldown":
      // An empty or broken value counts as set, so its error stays on screen.
      return Number(fd.trigger_condition?.silence) !== DEFAULT_SILENCE_MINUTES;
    case "description":
      return has(fd.description);
    case "tags":
      return filled(fd.tags);
    case "priority":
      return has(fd.priority);
    default:
      return false;
  }
}

/** Whether a tiered control renders; unknown ids always render. */
export function isTierVisible(id: AlertSettingId, state: AlertTierState): boolean {
  const def = defOf(id);
  if (!def || state.isSet(id) || state.revealed.has(id)) return true;
  return !!def.rules && state.available(id) && state.expanded(def.section);
}

export type AdvancedGroupId = "message" | "condition" | "organize";
/** The Advanced tab's cards and their rows, in row order; every Advanced-home setting is in one. */
export const ADVANCED_GROUPS: Record<AdvancedGroupId, readonly AlertSettingId[]> = {
  message: ["template", "anomalyTemplate", "rowTemplate", "variables", "description"],
  condition: ["compareWithPast", "ruleExpression", "anomalyDirection", "anomalyWindow"],
  organize: ["tags", "anomalyTags", "priority", "anomalyPriority", "oncall"],
};
export const ADVANCED_GROUP_NAMES: Record<AdvancedGroupId, I18nKey> = {
  message: "alerts.sections.advanced.message",
  condition: "alerts.sections.advanced.condition",
  organize: "alerts.sections.advanced.organize",
};
