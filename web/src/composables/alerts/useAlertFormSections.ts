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

import { computed, type ComputedRef, type Ref } from "vue";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { sectionOfField, type AlertSectionId } from "@/components/alerts/alertFormSections";
import { countRuleText } from "@/utils/alerts/countComparison";
import { hasDeliveryTarget } from "@/utils/alerts/deliveryTarget";
import {
  dataNoun,
  durationWords,
  formatNumber,
  joinListMore,
  shortName,
} from "@/utils/alerts/alertCopy";
import { conditionGap, eventCountText, type ReadBackAlert } from "@/utils/alerts/alertReadBack";
import { describeDestinations } from "@/utils/alerts/destinationDescription";
import { promqlByLabels, sqlGroupByLabels } from "@/utils/alerts/queryGroupLabels";

/** The org's destination objects, as the picker lists them. */
export type AlertDestinationObjects = Parameters<typeof describeDestinations>[0];

export type FieldMetaMap = Record<string, { errors?: readonly unknown[] } | undefined>;

/** The slice of the alert form the sections read. */
export interface AlertSectionsFormData extends Omit<
  ReadBackAlert,
  "is_real_time" | "query_condition"
> {
  query_condition?: ReadBackAlert["query_condition"] & { promql_multi_alert?: boolean };
  is_real_time?: string | boolean;
  _ui?: { forecast?: unknown } | null;
}

/** The slice of the anomaly config the sections read. */
export interface AlertSectionsAnomalyConfig {
  alert_enabled?: boolean;
  alert_destination_ids?: string[];
}

/** The bits of the alert form the sections read; `formData` is the form's read-view. */
export interface AlertFormSectionsInput {
  /** The form's per-field meta (`form.useStore((s) => s.fieldMeta)`). */
  fieldMeta: Readonly<Ref<FieldMetaMap | undefined>>;
  formData: Ref<AlertSectionsFormData>;
  /** The org's destinations, so a picked one can be named with its kind. */
  destinationObjects?: Readonly<Ref<AlertDestinationObjects | undefined>>;
  anomalyConfig: Ref<AlertSectionsAnomalyConfig>;
  /** The names of the AutoResolves picked in Destinations, which are targets too. */
  autoResolves?: Readonly<Ref<readonly I18nText[]>>;
  /** Builder/SQL threshold on an aggregate rather than on the event count. */
  isAggregationEnabled: Ref<boolean>;
  /** Problems a save found outside the form's field meta, counted per section. */
  extraErrors?: Readonly<Ref<Partial<Record<AlertSectionId, number>>>>;
  /** The server rejected the query (SQL check or preview run), so no rule can be read from it. */
  queryFailed?: Readonly<Ref<boolean>>;
  t: TranslateFn;
}

/** A sentence with its parts filled in; a strong part is a value the user chose. */
export interface AlertGroupedCondition {
  keypath: I18nKey;
  parts: Record<string, { text: I18nText; strong?: boolean }>;
  plural: number;
}

/** What a starter saves with unless the user opens a setting; null parts do not apply. */
export interface AlertSaveDefaults {
  targets: I18nText | null;
  every: I18nText | null;
  repeat: I18nText | null;
  group: I18nText | null;
  /** `targets` and `group` with each long name cut, for the one-line summary. */
  short: { targets: I18nText | null; group: I18nText | null };
}

const hasValue = (v: unknown): boolean => v !== null && v !== undefined && String(v).trim() !== "";

/** Error counts per section, the save defaults and the grouped-count sentence of the sectioned alert editor. */
export function useAlertFormSections(input: AlertFormSectionsInput): {
  errorCounts: ComputedRef<Record<AlertSectionId, number>>;
  defaults: ComputedRef<AlertSaveDefaults>;
  groupedCondition: ComputedRef<AlertGroupedCondition | null>;
} {
  const { t } = input;
  const { fieldMeta } = input;

  const mode = computed(() => String(input.formData.value?.is_real_time ?? "false"));

  const errorCounts = computed(() => {
    const counts: Record<AlertSectionId, number> = {
      watch: 0,
      condition: 0,
      notify: 0,
    };
    for (const [name, meta] of Object.entries(fieldMeta.value ?? {})) {
      // The name is set in the page header, which shows its own error.
      if (name === "name") continue;
      if (meta?.errors?.some((e) => e !== null && e !== undefined && e !== "")) {
        counts[sectionOfField(name)] += 1;
      }
    }
    for (const [id, extra] of Object.entries(input.extraErrors?.value ?? {})) {
      counts[id as AlertSectionId] += extra ?? 0;
    }
    return counts;
  });

  // The payload keeps a SQL measure only for one alert per row, and a builder one only while it is on.
  const sqlRowValue = (fd: AlertSectionsFormData): boolean => {
    const qc = fd.query_condition ?? {};
    return (
      qc.type === "sql" && !!qc.aggregation?.multi_alert && hasValue(qc.aggregation?.having?.column)
    );
  };
  const builderMeasure = (fd: AlertSectionsFormData): boolean => {
    const qc = fd.query_condition ?? {};
    return (
      (qc.type ?? "custom") === "custom" && input.isAggregationEnabled.value && !!qc.aggregation
    );
  };
  // "count" with no column is the builder's count of every matching event.
  const countsAllEvents = (fd: AlertSectionsFormData): boolean => {
    const agg = fd.query_condition?.aggregation;
    const column = agg?.having?.column;
    // Every row of a group carries the group's own field, so counting it counts the group's events.
    return (
      agg?.function === "count" && (!hasValue(column) || groupLabels(fd).includes(column ?? ""))
    );
  };
  const groupLabels = (fd: AlertSectionsFormData): string[] => {
    const qc = fd.query_condition ?? {};
    if (qc.type === "promql") return promqlByLabels(qc.promql ?? "");
    if (qc.type === "sql") return sqlGroupByLabels(qc.sql ?? "");
    if (!builderMeasure(fd)) return [];
    const logFields = fd.stream_type !== "metrics" ? fd.logGroupBy : undefined;
    const fields = logFields?.length ? logFields : qc.aggregation?.group_by;
    return (fields ?? []).filter((field) => field?.trim());
  };
  const perGroup = (fd: AlertSectionsFormData): boolean => {
    const qc = fd.query_condition ?? {};
    if (qc.type === "promql") return !!qc.promql_multi_alert && !fd._ui?.forecast;
    if (qc.type === "sql") return sqlRowValue(fd);
    return builderMeasure(fd) && !!qc.aggregation?.multi_alert && groupLabels(fd).length > 0;
  };
  // "50 or more events", "more than 50 events": a count in the words the operator menu uses.
  const countWords = (operator: string | undefined, value: unknown, streamType?: string) =>
    !operator || operator === ">="
      ? t("alerts.sections.review.atLeastCount", {
          count: formatNumber(value),
          noun: dataNoun(streamType, "custom", 2, t),
        })
      : eventCountText({ operator, threshold: value as number }, t, streamType);

  // Set only for one alert over groups of events, the rule the SQL on screen cannot show.
  const groupedCondition = computed<AlertGroupedCondition | null>(() => {
    const fd = input.formData.value ?? {};
    if (["true", "anomaly", "composite"].includes(mode.value)) return null;
    const gap = conditionGap(fd, {
      queryFailed: input.queryFailed?.value === true,
      aggregationEnabled: input.isAggregationEnabled.value,
    });
    const agg = fd.query_condition?.aggregation;
    if (gap || !builderMeasure(fd) || agg?.multi_alert || !countsAllEvents(fd)) return null;
    const labels = groupLabels(fd);
    if (!labels.length) return null;
    const tc = fd.trigger_condition ?? {};
    return {
      keypath: "alerts.sections.review.firesSomeGroupsCount",
      parts: {
        count: { text: countRuleText(tc.operator, tc.threshold, t), strong: true },
        groups: { text: joinListMore(labels, t), strong: true },
        window: { text: durationWords(Number(tc.period ?? 0), t) },
        condition: {
          text: countWords(agg?.having?.operator, agg?.having?.value, fd.stream_type),
          strong: true,
        },
      },
      plural: Number(tc.threshold ?? 1),
    };
  });

  const destinationTypes = computed(() =>
    describeDestinations(input.destinationObjects?.value ?? [], t),
  );

  const targetNames = (fd: AlertSectionsFormData): I18nText[] => {
    const named = (name: string, type: I18nText | null) =>
      type ? t("alerts.sections.review.destinationTyped", { name: raw(name), type }) : raw(name);
    const typeOf = (name: string) => destinationTypes.value[name]?.type ?? null;
    if (mode.value === "anomaly") {
      const anomaly = input.anomalyConfig.value ?? {};
      const ids = anomaly.alert_enabled ? (anomaly.alert_destination_ids ?? []) : [];
      return ids.map((name) => named(name, typeOf(name)));
    }
    const names = (fd.destinations ?? []).map((name) => named(name, typeOf(name)));
    const team = fd.oncall_team?.trim();
    if (team && hasDeliveryTarget({ oncall_team: team })) {
      names.push(named(team, t("alerts.tiers.names.oncall")));
    }
    // As the Destinations status line names them: one by name, several as a count.
    const autoResolves = input.autoResolves?.value ?? [];
    if (autoResolves.length === 1) names.push(autoResolves[0]);
    else if (autoResolves.length > 1) {
      names.push(
        t(
          "alerts.autoresolve.destinations.count",
          { count: autoResolves.length },
          autoResolves.length,
        ),
      );
    }
    return names;
  };

  // A setting reads exactly, so 90 minutes is never "1 h".
  const exactly = (minutes: number) => {
    if (minutes % 1440 === 0) return t("alerts.copy.dayCompact", { count: minutes / 1440 });
    if (minutes % 60 === 0) return t("alerts.form.preview.hrCompact", { count: minutes / 60 });
    return t("alerts.form.preview.minCompact", { count: minutes });
  };
  const defaults = computed<AlertSaveDefaults>(() => {
    const fd = input.formData.value ?? {};
    const tc = fd.trigger_condition ?? {};
    const targets = targetNames(fd);
    const silence = Number(tc.silence ?? 0);
    const labels = mode.value === "false" && perGroup(fd) ? groupLabels(fd) : [];
    return {
      targets: targets.length ? joinListMore(targets, t) : null,
      every:
        mode.value === "false" && tc.frequency_type !== "cron"
          ? exactly(Number(tc.frequency ?? 10))
          : null,
      repeat: silence > 0 && fd.suppress_repeats !== true ? exactly(silence) : null,
      group: labels.length ? joinListMore(labels, t) : null,
      short: {
        targets: targets.length ? joinListMore(targets.map(shortName), t) : null,
        group: labels.length ? joinListMore(labels.map(shortName), t) : null,
      },
    };
  });

  return { errorCounts, defaults, groupedCondition };
}
