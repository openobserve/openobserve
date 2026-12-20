<!-- Copyright 2026 OpenObserve Inc.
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
// along with this program.  If not, see <http://www.gnu.org/licenses/>. -->

<!--
  Read-only configuration summary on the alert status page.

  Deliberately a summary, not an editor: it answers "what is this alert
  actually watching" at a glance, and the Edit action in the page header owns
  every change.
-->
<template>
  <div class="grid grid-cols-1 gap-4 lg:flex lg:max-h-full" data-test="alerts-alertconfigsummary">
    <OCard v-for="section in sections" :key="section.key" class="lg:min-w-0 lg:flex-1">
      <OCardSection role="body" scrollable class="@container">
        <h3 class="text-text-heading mb-3 text-lg">{{ section.title }}</h3>
        <div class="grid grid-cols-1 gap-x-4 gap-y-5 @sm:grid-cols-2">
          <div
            v-for="field in section.fields"
            :key="field.key"
            class="flex min-w-0 flex-col gap-1"
            :class="fieldSpan(field)"
            :data-test="`alerts-alertconfigsummary-${field.key}`"
          >
            <span
              :id="labelId(field.key)"
              class="text-compact text-text-secondary leading-tight font-medium"
              >{{ field.label }}</span
            >
            <OCodeBlock
              v-if="field.code"
              :code="field.value"
              :lang="field.code"
              :max-lines="6"
              wrap
              inset
              role="group"
              :aria-labelledby="labelId(field.key)"
              class="my-0!"
              :data-test="`alerts-alertconfigsummary-${field.key}-code`"
            />
            <div v-else-if="field.href" class="flex min-h-7 items-center text-sm wrap-anywhere">
              <a
                :href="field.href"
                target="_blank"
                rel="noopener noreferrer"
                :data-test="`alerts-alertconfigsummary-${field.key}-link`"
                >{{ field.value }}</a
              >
            </div>
            <div v-else-if="field.badge" class="flex h-7 items-center">
              <OTag :type="field.badge" :value="field.value" size="sm" />
            </div>
            <div
              v-else
              class="flex min-h-7 items-center gap-1 text-sm wrap-anywhere"
              :class="shownValue(field.value) ? 'text-text-heading' : 'text-text-muted'"
              :data-test="`alerts-alertconfigsummary-${field.key}-value`"
            >
              {{ shownValue(field.value) || t("alerts.configNotSet") }}
              <!-- Unstyled: base-elements.css owns the link colour and its hover shade. -->
              <router-link
                v-if="field.link"
                :to="field.link"
                :aria-label="t('alerts.openSlo')"
                :title="t('alerts.openSlo')"
                class="flex items-center"
                :data-test="`alerts-alertconfigsummary-${field.key}-link`"
              >
                <OIcon name="open-in-new" size="sm" />
              </router-link>
            </div>
          </div>
        </div>
      </OCardSection>
    </OCard>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";

import OCard from "@/lib/core/Card/OCard.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import {
  alertConditionIsQuery,
  alertConditionText,
  alertWarningConditionText,
} from "@/utils/alerts/alertCondition";
import {
  buildAnomalyFilterExpression,
  operatorNeedsValue,
} from "@/utils/alerts/anomalyFilterOperators";
import { burnWindowLabel } from "@/utils/alerts/sloAlertPayload";
import {
  ANOMALY_BAND_GROUPING_KEYS,
  ANOMALY_DIRECTION_KEYS,
  anomalySensitivityModel,
  anomalyWindowShareEffective,
  isAnomalyDataReadinessStatus,
} from "@/components/anomaly_detection/steps/AnomalyDetectionConfig.schema";
import { sloDetailRoute } from "@/utils/alerts/sloAlertRouting";
import { formatTimestampInTimezone } from "@/utils/date";

/** Loose on purpose: per-row literal inference would split the list into a union the template cannot read. */
interface SummaryField {
  key: string;
  label: I18nText;
  value: any;
  /** Highlighting language; set only on a whole query, which renders as a code block. */
  code?: QueryLang;
  wide?: boolean;
  badge?: string;
  link?: Record<string, any>;
  /** An address outside the app, shown as the value itself and opened in a new tab. */
  href?: string;
}

type QueryLang = "sql" | "promql";

interface SummarySection {
  key: string;
  title: I18nText;
  fields: SummaryField[];
}

const props = defineProps<{
  alert: any;
  /** The SLO's human name. The single alert GET carries only `slo_id`, so the
   *  page resolves this separately and may legitimately not have it — the
   *  summary then shows the id rather than nothing. */
  sloName?: string;
}>();

const { t } = useI18nTyped();
const store = useStore();

const EMPTY = "—";

// The single-alert GET calls this `query_condition`; the list calls the same
// object `condition`. Accept either.
const queryCondition = computed(() => props.alert?.query_condition || props.alert?.condition);
const aggregation = computed(() => queryCondition.value?.aggregation);

const isBlank = (v: any) => v === undefined || v === null || v === "";

// An unset field stays empty so the input's placeholder, not a dash, says so.
const shownValue = (v: any): string => (isBlank(v) || v === EMPTY ? "" : String(v));

const LONG_VALUE_CHARS = 32;
const fieldSpan = (field: SummaryField): string => {
  if (field.code || field.wide) return "col-span-full";
  return shownValue(field.value).length > LONG_VALUE_CHARS ? "@sm:col-span-2" : "";
};

const idPrefix = useId();
const labelId = (key: string) => `${idPrefix}-${key}-label`;

/** Renders a minutes-granularity duration with its unit — minutes normally,
 *  hours when the value is a whole multiple of 60. `period` / `frequency` /
 *  `silence` / the pending-period-in-minutes are all whole minutes on the
 *  wire, so the sub-minute branch never actually fires today; it stays for
 *  correctness if that ever changes, rather than silently dropping to "0 min". */
const formatMinutesDuration = (minutes: number | null | undefined): string => {
  if (minutes == null || Number.isNaN(minutes)) return EMPTY;
  if (minutes > 0 && minutes < 1) {
    return t("common.secShort", { count: Math.round(minutes * 60) });
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    return t("common.hrShort", { count: minutes / 60 });
  }
  return t("common.minShort", { count: minutes });
};

// Shared with the on-call page detail, which asks the same "what fired"
// question of the same alert.
const conditionText = computed(() => alertConditionText(props.alert));
const warningText = computed(() => alertWarningConditionText(props.alert));
const conditionIsQuery = computed(() => alertConditionIsQuery(props.alert));
const conditionLang = computed<QueryLang | undefined>(() => {
  if (!conditionIsQuery.value || conditionText.value === EMPTY) return undefined;
  return queryCondition.value?.type === "promql" ? "promql" : "sql";
});
// A threshold PromQL alert's condition is only the comparison, so its expression is shown on its own.
const promqlThresholdQuery = computed<string>(() =>
  queryCondition.value?.type === "promql" && !queryCondition.value?.promql_rule_mode
    ? String(queryCondition.value?.promql ?? "").trim()
    : "",
);

// ── SLO alerts (Feature 5, Phase 3.3) ───────────────────────────────────────
// This family has no stream, no SQL and no aggregation, so the generic source
// section answered "what is this alert watching?" with a column of em dashes.
// What it DOES have is an SLO, a condition kind, thresholds and burn windows.
const sloCondition = computed(() => queryCondition.value?.slo_condition);
const isSloAlertConfig = computed(() => queryCondition.value?.type === "slo");
const sloId = computed(() => sloCondition.value?.slo_id || "");

// `=== true`, not truthiness: `zoConfig` is empty until /config resolves, so
// "not false" is also "we have not been told yet" — and a link into a module
// this deployment may not serve is a dead link.
const sloLinkable = computed(() => !!sloId.value);

/** `operator` is part of the threshold, not decoration — `>` and `>=` are
 *  genuinely different alerts, and the backend stores it on every condition. */
const sloThreshold = (level: "critical" | "warning"): string => {
  const cond = sloCondition.value;
  const raw = cond?.[level];
  if (isBlank(raw)) return EMPTY;
  const budget = cond?.kind === "error_budget";
  const noun = budget ? t("slos.alert.budgetConsumed") : t("slos.alert.burnRate");
  const suffix = budget ? "%" : "";
  return `${noun} ${cond?.operator || ""} ${raw}${suffix}`.replace(/\s+/g, " ").trim();
};

const sloKindLabel = computed(() => {
  const kind = sloCondition.value?.kind;
  if (kind === "burn_rate") return t("slos.alert.kind.burnRate");
  if (kind === "error_budget") return t("slos.alert.kind.errorBudget");
  // A stored condition can be NULL while the discriminator says "slo". Naming a
  // kind here would be an invention, and "undefined" would be worse.
  return EMPTY;
});

const sloFields = computed(() => {
  const cond = sloCondition.value;
  const fields: SummaryField[] = [
    {
      key: "slo",
      label: t("alerts.sloColumn"),
      value: props.sloName || sloId.value || EMPTY,
      link: sloLinkable.value
        ? sloDetailRoute(sloId.value, store.state.selectedOrganization?.identifier)
        : undefined,
    },
    { key: "slo-kind", label: t("alerts.sloKind"), value: sloKindLabel.value },
    {
      key: "condition",
      label: t("alerts.groups.criticalCondition"),
      value: sloThreshold("critical"),
    },
    {
      key: "warning",
      label: t("alerts.groups.warningCondition"),
      value: sloThreshold("warning"),
    },
  ];
  // An error-budget condition carries no windows at all — the backend rejects
  // them — so rendering two more dashes would imply a knob that cannot exist.
  // Own labels rather than `slos.alert.long`/`.short`: those two read as inline
  // fragments in the SLO form's sentence ("in both windows — long … short …")
  // and land here as bare lowercase words next to "Critical condition".
  if (cond?.long_window_secs) {
    fields.push({
      key: "long-window",
      label: t("alerts.sloLongWindow"),
      value: burnWindowLabel(cond.long_window_secs) || EMPTY,
    });
  }
  if (cond?.short_window_secs) {
    fields.push({
      key: "short-window",
      label: t("alerts.sloShortWindow"),
      value: burnWindowLabel(cond.short_window_secs) || EMPTY,
    });
  }
  return fields;
});

// The GET falls back to the flat config row, which has none of the generic fields.
const isAnomalyConfig = computed(() => props.alert?.alert_type === "anomaly_detection");

const anomalyFiltersText = computed(() => {
  const filters = props.alert?.filters;
  if (!Array.isArray(filters)) return EMPTY;
  const parts = filters
    // Matches the SQL preview's guard, so the two agree on what counts as configured.
    .filter((f: any) => f?.field && (operatorNeedsValue(f.operator) ? f.value : true))
    .map((f: any) => buildAnomalyFilterExpression(f.field, f.operator, f.value))
    .filter(Boolean);
  return parts.length ? parts.join(" AND ") : EMPTY;
});

// band_width overrides the trained k live, so it is the k in force; unset is Auto.
const anomalyBandWidth = (a: any): string => {
  const set = isBlank(a?.band_width) ? NaN : Number(a.band_width);
  if (Number.isFinite(set)) return `${Math.round(set * 100) / 100}σ`;
  const model = anomalySensitivityModel(a);
  const trained = model.current ? model.level : null;
  return trained === null
    ? t("alerts.anomaly.sensitivityAuto")
    : t("alerts.anomaly.sensitivityAutoTrained", { k: trained });
};

const anomalyTimestamp = (us: unknown): string => {
  const n = Number(us);
  if (!Number.isFinite(n) || n <= 0) return EMPTY;
  try {
    // formatInTimeZone throws on a bad zone; inside a computed that blanks the tab.
    return formatTimestampInTimezone(n, "YYYY-MM-DD HH:mm:ss", store.state.timezone || "UTC");
  } catch {
    return EMPTY;
  }
};

const anomalySourceFields = computed(() => {
  const a = props.alert;
  const customSql = a?.query_mode === "custom_sql";
  const fields: SummaryField[] = [
    { key: "stream-type", label: t("alerts.streamType"), value: a?.stream_type || EMPTY },
    { key: "stream", label: t("alerts.streamName"), value: a?.stream_name || EMPTY },
    {
      key: "query-mode",
      label: t("alerts.anomaly.queryMode"),
      value: customSql ? t("alerts.customSql") : t("alerts.anomaly.filters"),
    },
  ];
  // The modes are exclusive: the unused one's dash reads as a missing setting.
  if (customSql) {
    fields.push({
      key: "custom-sql",
      label: t("alerts.customSql"),
      value: a?.custom_sql || EMPTY,
      code: a?.custom_sql ? "sql" : undefined,
    });
  } else {
    fields.push(
      {
        key: "detection-function",
        label: t("alerts.detectionFunction"),
        value: a?.detection_function || EMPTY,
      },
      {
        key: "filters",
        label: t("alerts.anomaly.filters"),
        value: anomalyFiltersText.value,
        code: anomalyFiltersText.value === EMPTY ? undefined : "sql",
      },
    );
  }
  // Budget mode: the enforced cap. Otherwise the band width in force.
  const budget = isBlank(a?.alert_budget_per_day) ? NaN : Number(a.alert_budget_per_day);
  const roundBudget = (n: number) => Math.round(n * 1e6) / 1e6;
  const sensitivityValue =
    Number.isFinite(budget) && budget > 0
      ? budget < 1
        ? t("alerts.anomaly.summaryBudgetPerWeek", { count: roundBudget(budget * 7) })
        : t("alerts.anomaly.summaryBudgetPerDay", { count: roundBudget(budget) })
      : anomalyBandWidth(a);
  fields.push({
    key: "sensitivity",
    label: t("alerts.sensitivity"),
    value: sensitivityValue,
  });
  return fields;
});

const anomalyScheduleFields = computed(() => {
  const a = props.alert;
  // Number(null) is 0, and 0 is the stored value for "retrain never".
  const retrainDays = isBlank(a?.retrain_interval_days) ? NaN : Number(a.retrain_interval_days);
  const trainingDays = isBlank(a?.training_window_days) ? NaN : Number(a.training_window_days);
  return [
    {
      key: "schedule-interval",
      label: t("alerts.anomaly.checkEvery"),
      value: a?.schedule_interval || EMPTY,
    },
    {
      key: "histogram-interval",
      label: t("alerts.anomaly.detectionResolution"),
      value: a?.histogram_interval || EMPTY,
    },
    {
      key: "detection-window",
      label: t("alerts.anomaly.lookBackWindow"),
      value: burnWindowLabel(a?.detection_window_seconds) || EMPTY,
    },
    {
      key: "training-window",
      label: t("alerts.trainingWindow"),
      value: Number.isFinite(trainingDays)
        ? t("alerts.anomaly.nDays", { days: trainingDays }, trainingDays)
        : EMPTY,
    },
    {
      key: "retrain-interval",
      label: t("alerts.anomaly.retrainEvery"),
      value: !Number.isFinite(retrainDays)
        ? EMPTY
        : retrainDays === 0
          ? t("alerts.anomaly.retrainNever")
          : t("alerts.anomaly.nDays", { days: retrainDays }, retrainDays),
    },
    {
      key: "notifications",
      label: t("alerts.anomaly.notifications"),
      value: a?.alert_enabled ? t("alerts.anomaly.enabled") : t("alerts.anomaly.disabled"),
    },
    {
      key: "destinations",
      // Anomaly configs deliver through `alert_destinations`, not `destinations`.
      label: t("alerts.destination"),
      value:
        Array.isArray(a?.alert_destinations) && a.alert_destinations.length
          ? a.alert_destinations.join(", ")
          : EMPTY,
    },
    {
      key: "alert-direction",
      label: t("alerts.anomaly.alertDirection"),
      value: t((ANOMALY_DIRECTION_KEYS[a?.alert_direction] ?? ANOMALY_DIRECTION_KEYS.both) as any),
    },
    {
      key: "window-share",
      label: t("alerts.anomaly.windowShare"),
      value: t("alerts.anomaly.windowShareCompact", anomalyWindowShareEffective(a)),
    },
  ];
});

const anomalyTrainingSpan = (a: any): string => {
  const start = anomalyTimestamp(a?.training_data_start_us);
  const end = anomalyTimestamp(a?.training_data_end_us);
  return start === EMPTY || end === EMPTY
    ? EMPTY
    : t("alerts.anomaly.trainingSpanValue", { start, end });
};

const anomalyModelFields = computed(() => {
  const a = props.alert;
  const groupingKey = ANOMALY_BAND_GROUPING_KEYS[a?.band_grouping];
  const fields: SummaryField[] = [
    {
      key: "status",
      label: t("alerts.status"),
      value: a?.status || EMPTY,
      // The same badge the list renders, so one status does not read two ways.
      badge: a?.status ? "alertStatus" : undefined,
    },
    {
      key: "last-trained",
      label: t("alerts.anomaly.lastTrained"),
      value: anomalyTimestamp(a?.training_completed_at),
    },
    {
      key: "training-span",
      label: t("alerts.anomaly.trainingSpan"),
      value: anomalyTrainingSpan(a),
    },
    {
      key: "band-grouping",
      label: t("alerts.anomaly.bandGrouping"),
      value: groupingKey ? t(groupingKey as any) : EMPTY,
    },
    {
      key: "model-version",
      label: t("alerts.anomaly.modelVersion"),
      // The column is NOT NULL and created as 0, so a never-trained config has
      // a version number without having a model.
      value: Number(a?.current_model_version) > 0 ? String(a.current_model_version) : EMPTY,
    },
  ];
  // A permanent empty row implies an error slot worth watching on a healthy model.
  if (a?.last_error) {
    // A data-readiness row carries an expected state here, which must not read as an error.
    const label = isAnomalyDataReadinessStatus(a.status)
      ? t("alerts.anomaly.dataReadinessReason")
      : t("alerts.anomaly.lastError");
    fields.push({ key: "last-error", label, value: a.last_error, wide: true });
  }
  return fields;
});

const anomalySections = computed<SummarySection[]>(() => [
  { key: "source", title: t("alerts.configuration"), fields: anomalySourceFields.value },
  { key: "schedule", title: t("alerts.groups.schedule"), fields: anomalyScheduleFields.value },
  { key: "model", title: t("alerts.anomaly.model"), fields: anomalyModelFields.value },
]);

const genericSections = computed<SummarySection[]>(() => [
  {
    key: "source",
    title: t("alerts.configuration"),
    fields: isSloAlertConfig.value
      ? sloFields.value
      : [
          {
            key: "stream-type",
            label: t("alerts.streamType"),
            value: props.alert?.stream_type || EMPTY,
          },
          {
            key: "stream",
            label: t("alerts.streamName"),
            value: props.alert?.stream_name || EMPTY,
          },
          ...(promqlThresholdQuery.value
            ? [
                {
                  key: "query",
                  label: t("alerts.alertDetails.promqlQuery"),
                  value: promqlThresholdQuery.value,
                  code: "promql" as const,
                },
              ]
            : []),
          {
            key: "condition",
            label: t("alerts.groups.criticalCondition"),
            value: conditionText.value,
            code: conditionLang.value,
          },
          // Beside a query, a dash Warning reads as a missing setting.
          ...(conditionIsQuery.value && warningText.value === EMPTY
            ? []
            : [
                {
                  key: "warning",
                  label: t("alerts.groups.warningCondition"),
                  value: warningText.value,
                },
              ]),
          {
            key: "group-by",
            label: t("alerts.groups.groupBy"),
            value: aggregation.value?.group_by?.length
              ? aggregation.value.group_by.join(", ")
              : EMPTY,
          },
          {
            key: "evaluation-mode",
            label: t("alerts.multiAlert.evaluationMode"),
            // Type-scoped like the backend `multi_alert_enabled()`: PromQL reads
            // promql_multi_alert (→ per-series), every other type reads
            // aggregation.multi_alert (→ per-group); otherwise simple. Branching on
            // type avoids a stale flag from the other family mislabelling the mode.
            value:
              queryCondition.value?.type === "promql"
                ? queryCondition.value?.promql_multi_alert
                  ? t("alerts.multiAlert.perSeries")
                  : t("alerts.multiAlert.simple")
                : aggregation.value?.multi_alert
                  ? t("alerts.multiAlert.perGroup")
                  : t("alerts.multiAlert.simple"),
          },
        ],
  },
  {
    key: "schedule",
    title: t("alerts.groups.schedule"),
    fields: [
      // `period` parameterizes a query time range. `evaluate_slo_alert` never
      // reads it and the SLO form does not offer it — the value stored is a
      // filler the request model demands — so showing it would advertise a
      // look-back window this family does not have.
      ...(isSloAlertConfig.value
        ? []
        : [
            {
              key: "period",
              label: t("alerts.period"),
              value: formatMinutesDuration(props.alert?.trigger_condition?.period),
            },
          ]),
      {
        key: "frequency",
        label: t("alerts.frequency"),
        value: formatMinutesDuration(props.alert?.trigger_condition?.frequency),
      },
      {
        key: "silence",
        label: t("alerts.silenceNotification"),
        value: formatMinutesDuration(props.alert?.trigger_condition?.silence),
      },
      {
        key: "pending-period",
        label: t("alerts.queryConfig.pendingPeriod"),
        // Seconds on the alert, minutes everywhere else in this summary.
        value: formatMinutesDuration(
          props.alert?.pending_period_sec != null ? props.alert.pending_period_sec / 60 : null,
        ),
      },
      {
        key: "destinations",
        label: t("alerts.destination"),
        value: props.alert?.destinations?.length ? props.alert.destinations.join(", ") : EMPTY,
      },
    ],
  },
]);

const queriesLast = (section: SummarySection): SummarySection => ({
  ...section,
  fields: [...section.fields.filter((f) => !f.code), ...section.fields.filter((f) => f.code)],
});

// Composite, anomaly and SLO alerts have no runbook field in their editors, so an empty row there would be a dead end.
const runbookEditable = computed(
  () =>
    props.alert?.alert_type !== "composite" && !isAnomalyConfig.value && !isSloAlertConfig.value,
);

// Only a web address becomes a link; anything stored before validation existed shows as text.
const runbookField = computed<SummaryField | null>(() => {
  const url = String(props.alert?.runbook_url ?? "").trim();
  if (!url && !runbookEditable.value) return null;
  const href = /^https?:\/\//i.test(url) ? url : undefined;
  return { key: "runbook", label: t("alerts.runbook"), value: url, href, wide: true };
});

const withRunbook = (section: SummarySection): SummarySection =>
  section.key === "source" && runbookField.value
    ? { ...section, fields: [...section.fields, runbookField.value] }
    : section;

const sections = computed(() =>
  (isAnomalyConfig.value ? anomalySections.value : genericSections.value)
    .map(withRunbook)
    .map(queriesLast),
);
</script>
