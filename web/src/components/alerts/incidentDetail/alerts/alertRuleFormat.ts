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

import type { IncidentAlertTrigger } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { buildConditionsString } from "@/utils/alerts/conditionsFormatter";

const MISSING = raw("N/A");
const NO_CONDITIONS = "--";

const formatSeconds = (t: TranslateFn, total: number | null | undefined): I18nText => {
  if (!total) return MISSING;
  if (total < 60) return t("alerts.incidents.periodSeconds", { seconds: total });
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0
    ? t("alerts.incidents.periodMinutes", { minutes })
    : t("alerts.incidents.periodMinutesSeconds", { minutes, seconds });
};

/** The stored alert keeps `period` in minutes but `frequency` in seconds. */
export const formatPeriod = (t: TranslateFn, minutes: number | null | undefined): I18nText =>
  formatSeconds(t, minutes ? minutes * 60 : undefined);

export const formatFrequency = (
  t: TranslateFn,
  trigger: IncidentAlertTrigger | null | undefined,
): I18nText => {
  if (trigger?.frequency_type === "cron") return trigger.cron ? raw(trigger.cron) : MISSING;
  return formatSeconds(t, trigger?.frequency);
};

export const formatThreshold = (threshold: number | null | undefined): I18nText =>
  typeof threshold === "number" ? raw(String(threshold)) : MISSING;

export const formatSilence = (t: TranslateFn, minutes: number | null | undefined): I18nText =>
  typeof minutes === "number" ? t("alerts.incidents.periodMinutes", { minutes }) : MISSING;

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const quoted = (value: unknown) => (typeof value === "string" ? `'${value}'` : String(value));

/** The oldest format: a flat list, all of it required. */
const flatConditions = (items: unknown[]): string =>
  `(${items
    .filter(isFields)
    .map((item) => `${item.column || "field"} ${item.operator || "="} ${quoted(item.value)}`)
    .join(" AND ")})`;

/** `{or: […]}` or `{and: […]}`, nested to any depth. */
const nestedConditions = (group: Fields): string | null => {
  const [key, ...others] = Object.keys(group);
  const items = key === undefined ? undefined : group[key];
  if (others.length || !Array.isArray(items)) return null;
  const parts = items
    .filter(isFields)
    .map((item) =>
      item.and || item.or
        ? nestedConditions(item)
        : `${item.column} ${item.operator} ${quoted(item.value)}`,
    );
  return `(${parts.join(` ${key.toUpperCase()} `)})`;
};

/** The builder's format: `{filterType: "group", logicalOperator, conditions}`. */
const builderConditions = (group: unknown): string => {
  const text = buildConditionsString(group);
  return text ? `(${text})` : text;
};

/** An alert's custom conditions as one readable line, whichever format they were stored in. */
export const formatConditions = (conditions: unknown): string => {
  if (typeof conditions === "string" && conditions) return conditions;
  if (Array.isArray(conditions)) {
    return conditions.length ? flatConditions(conditions) : NO_CONDITIONS;
  }
  if (!isFields(conditions)) return NO_CONDITIONS;
  if (conditions.filterType === "group") return builderConditions(conditions);
  if (conditions.version === 2 && conditions.conditions) {
    return builderConditions(conditions.conditions);
  }
  if (conditions.or || conditions.and) return nestedConditions(conditions) ?? NO_CONDITIONS;
  return NO_CONDITIONS;
};
