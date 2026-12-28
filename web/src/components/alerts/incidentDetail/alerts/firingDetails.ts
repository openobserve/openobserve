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

import type { IncidentAlert, IncidentAlertDefinition } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  alertNeedsWords,
  firingValueWords,
  isRowCount,
  type PanelAlert,
} from "@/utils/incidents/incidentAlertPanel";
import { buildLogsRoute } from "@/utils/metrics/metricDrilldown";

const AROUND_US = 15 * 60_000_000;

const isComposite = (rule: IncidentAlertDefinition) => rule.alert_type === "composite";
const panelAlertOf = (rule: IncidentAlertDefinition) => rule as PanelAlert;

/** The value that fired it, in rows when the alert counts rows; null when it was not recorded. */
export function firingValue(
  t: TranslateFn,
  trigger: IncidentAlert,
  rule: IncidentAlertDefinition | null,
  locale: string,
): I18nText | null {
  if (typeof trigger.actual_value !== "number") return null;
  const hit = { timestamp: trigger.alert_fired_at, actual_value: trigger.actual_value };
  const rows = !!rule && !isComposite(rule) && isRowCount(panelAlertOf(rule));
  return firingValueWords(t, hit, rows, locale)?.value ?? null;
}

/** "Needs > 10 over 5 min"; null when the rule is unknown or says too little. */
export const firingCondition = (
  t: TranslateFn,
  rule: IncidentAlertDefinition | null,
  locale: string,
) => (rule && !isComposite(rule) ? alertNeedsWords(t, panelAlertOf(rule), locale, true) : null);

/** What another tool says its alert means; its rule itself is not sent. */
export function firingDescription(trigger: IncidentAlert): I18nText | null {
  const { description, summary } = trigger.annotations ?? {};
  const text = description?.trim() || summary?.trim();
  return text ? raw(text) : null;
}

/** The alert's log stream around one firing; null for an alert that reads no logs. */
export function firingLogs(
  org: string,
  trigger: IncidentAlert,
  rule: IncidentAlertDefinition | null,
  now: number,
) {
  if (!rule?.stream_name || rule.stream_type !== "logs") return null;
  const from = trigger.alert_fired_at - AROUND_US;
  const to = Math.max(trigger.alert_fired_at, Math.min(trigger.alert_fired_at + AROUND_US, now));
  // Only a filter-built alert's labels are sure to be fields of its stream.
  const custom = (rule.query_condition?.type ?? "custom") === "custom";
  const route = buildLogsRoute({
    stream: rule.stream_name,
    filters: custom ? (trigger.labels ?? {}) : {},
    timeRange: { start_time: from, end_time: to },
    org,
  });
  return { route, from, to };
}

/** A link another tool sent, only when it opens a web page. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  return /^https?:$/.test(new URL(url).protocol) ? url : null;
}
