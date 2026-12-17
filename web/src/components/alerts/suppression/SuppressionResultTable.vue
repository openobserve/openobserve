<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- One rule's evaluation, part by part: the Test result and a run's details both read it. -->
<template>
  <div
    class="border-border-default rounded-default bg-surface-overlay flex flex-col border"
    :data-test="dataTest"
  >
    <div
      v-for="(row, index) in conditionRows"
      :key="index"
      class="border-border-subtle text-compact flex items-center gap-3 border-b px-3 py-1.5"
      :data-test="`${dataTest}-condition-${index}`"
    >
      <div class="w-28 shrink-0">
        <OTag
          :variant="STATE_VARIANT[row.state]"
          size="xs"
          :icon="row.state === 'error' ? 'error-outline' : undefined"
          :label="stateLabel(row.state)"
        />
      </div>
      <OTruncatedText class="text-text-body min-w-0 flex-1">{{ row.phrase }}</OTruncatedText>
      <span
        v-if="row.detail"
        class="max-w-[55%] min-w-0 text-end text-xs break-words"
        :class="row.state === 'error' ? 'text-input-error-text' : 'text-text-secondary'"
        :data-test="`${dataTest}-condition-${index}-detail`"
        >{{ row.detail }}</span
      >
    </div>

    <div
      v-if="record.query && (record.query.ran || record.query.error || hasQuery)"
      class="border-border-subtle text-compact flex items-center gap-3 border-b px-3 py-1.5"
      :data-test="`${dataTest}-query`"
    >
      <div class="w-28 shrink-0">
        <OTag
          :variant="STATE_VARIANT[queryState]"
          size="xs"
          :icon="queryState === 'error' ? 'error-outline' : undefined"
          :label="stateLabel(queryState)"
        />
      </div>
      <OTruncatedText class="text-text-body min-w-0 flex-1">{{ queryPhrase }}</OTruncatedText>
      <span
        class="max-w-[55%] min-w-0 text-end text-xs break-words"
        :class="queryState === 'error' ? 'text-input-error-text' : 'text-text-secondary'"
        :data-test="`${dataTest}-query-detail`"
        >{{ queryDetail }}</span
      >
    </div>

    <div
      class="bg-surface-panel text-compact rounded-b-default flex items-center gap-3 px-3 py-2"
      :data-test="`${dataTest}-verdict`"
    >
      <div class="w-28 shrink-0">
        <OTag
          v-if="mode === 'history'"
          type="alertState"
          :value="record.verdict ? 'suppressed' : 'firing'"
          size="xs"
        />
        <OTag
          v-else
          :variant="record.verdict ? 'default-soft' : 'blue-soft'"
          :icon="record.verdict ? 'notifications-paused' : 'notifications'"
          size="xs"
          :label="
            record.verdict
              ? t('alerts.suppressWhen.result.wouldSuppress')
              : t('alerts.suppressWhen.result.wouldNotify')
          "
        />
      </div>
      <span class="text-text-heading min-w-0 flex-1 font-medium">{{ verdictText }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import type { SuppressionFunction, SuppressionRecord } from "@/ts/interfaces/alert";
import { formatTimestampInTimezoneOrLocal } from "@/utils/date";
import {
  conditionPhrase,
  conditionState,
  failedConditionIndex,
  partErrorText,
  passOneOf,
  recordErrorMessage,
  rowsText,
} from "@/utils/alerts/suppression";

const props = withDefaults(
  defineProps<{
    record: SuppressionRecord;
    /** `test` = the editor's dry run (all parts evaluated); `history` = what a run recorded. */
    mode: "test" | "history";
    functions?: readonly SuppressionFunction[];
    /** The stream the query reads, when the caller knows the SQL. */
    stream?: string | null;
    /** Display text of the alert's own window, for the query row of a test. */
    windowText?: I18nText | null;
    /** The rule has a query, when the record alone can't say so. */
    hasQuery?: boolean;
    dataTest?: string;
  }>(),
  {
    functions: () => [],
    stream: null,
    windowText: null,
    hasQuery: false,
    dataTest: "alert-suppression-result",
  },
);

const { t } = useI18nTyped();
const store = useStore();

type RowState = "true" | "false" | "notrun" | "error";
const STATE_VARIANT: Record<RowState, BadgeVariant> = {
  true: "error-soft",
  false: "default-soft",
  notrun: "default-soft",
  error: "error-soft",
};
const STATE_KEYS: Record<RowState, I18nKey> = {
  true: "alerts.suppressWhen.result.true",
  false: "alerts.suppressWhen.result.false",
  notrun: "alerts.suppressWhen.result.notRun",
  error: "alerts.suppressWhen.result.error",
};
const stateLabel = (state: RowState) => t(STATE_KEYS[state]);

const OUTCOME_KEYS: Record<string, I18nKey> = {
  firing: "components.badge.alertState.firing",
  notify_failed: "components.badge.alertState.notifyfailed",
  normal: "components.badge.alertState.normal",
  error: "common.error",
  skipped: "components.badge.alertState.skipped",
  pending: "components.badge.alertState.pending",
  suppressed: "components.badge.alertState.suppressed",
};

const clock = (micros: number) =>
  raw(formatTimestampInTimezoneOrLocal(micros, "HH:mm", store.state.timezone));

const failedIndex = computed(() => failedConditionIndex(props.record));
const errorMessage = computed(() => recordErrorMessage(props.record));

const conditionRows = computed(() =>
  props.record.conditions.map((c, index) => {
    const state = conditionState(c, failedIndex.value, index);
    const fn = props.functions.find((f) => f.name === c.fn);
    // A failed check has no name; the alert or folder id it was given stands in.
    const name =
      c.label ??
      (Object.values(c.args ?? {}).find((v) => typeof v === "string") as string | undefined);
    const phrase = conditionPhrase({ fn: c.fn, negate: !!c.negate }, name, fn, t);
    let detail: I18nText | null = c.detail ? raw(c.detail) : null;
    if (state === "error" && c.error) detail = partErrorText(c.error, t);
    else if (state === "error" && errorMessage.value) detail = raw(errorMessage.value);
    else if (c.last_outcome) {
      const key = OUTCOME_KEYS[c.last_outcome];
      const outcome = key ? t(key) : raw(c.last_outcome);
      detail = c.last_run_at
        ? t("alerts.suppressWhen.result.lastRun", { outcome, time: clock(c.last_run_at) })
        : outcome;
    } else if (props.mode === "test" && c.last_outcome === null) {
      detail = t("alerts.suppressWhen.result.neverRun");
    }
    return { state, phrase, detail };
  }),
);

const passOne = computed(() => passOneOf(props.record));
const queryRan = computed(() => !!props.record.query?.ran);
const queryTrue = computed(
  () => queryRan.value && !!props.record.query?.rows && props.record.query.rows !== "0",
);
const queryError = computed(() => props.record.query?.error ?? null);
const queryState = computed<RowState>(() => {
  if (queryError.value) return "error";
  if (!queryRan.value) return "notrun";
  return queryTrue.value ? "true" : "false";
});

const queryPhrase = computed(() => {
  if (props.mode === "test" && queryRan.value && !queryError.value)
    return t("alerts.suppressWhen.result.queryReturned", {
      rows: rowsText(props.record.query?.rows, t),
    });
  return props.stream
    ? t("alerts.suppressWhen.result.queryOn", { stream: props.stream })
    : t("alerts.suppressWhen.result.queryAny");
});

const queryDetail = computed<I18nText>(() => {
  if (queryError.value) return partErrorText(queryError.value, t);
  if (!queryRan.value)
    return props.record.combine === "and"
      ? t("alerts.suppressWhen.result.skippedAnd")
      : t("alerts.suppressWhen.result.skippedOr");
  if (props.mode === "test" && props.windowText)
    return t("alerts.suppressWhen.result.lastWindow", { window: props.windowText });
  return rowsText(props.record.query?.rows, t);
});

// A history record says `{ran: false, rows: null}` both for "no query" and "skipped"; the caller's SQL tells them apart.
const hasQuery = computed(() => !!props.stream || !!props.record.query?.ran || props.hasQuery);
const combineWord = computed(() =>
  props.record.combine === "and"
    ? t("alerts.suppressWhen.combineBoth")
    : t("alerts.suppressWhen.combineEither"),
);
const matchWord = computed(() =>
  props.record.match === "all"
    ? t("alerts.suppressWhen.matchAll")
    : t("alerts.suppressWhen.matchAny"),
);

const verdictText = computed<I18nText>(() => {
  const r = props.record;
  const anyError = failedIndex.value !== null || !!errorMessage.value || !!queryError.value;
  if (anyError && !r.verdict)
    return props.mode === "test"
      ? t("alerts.suppressWhen.result.verdictErrorTest")
      : t("alerts.suppressWhen.result.verdictError");
  // A run record does not carry `match`; the line names it only when it is known.
  if (props.mode === "history" && r.verdict && r.match) {
    if (r.query?.ran !== undefined && r.conditions.length && hasQuery.value)
      return t("alerts.suppressWhen.result.matchLine", {
        match: matchWord.value,
        combine: combineWord.value,
      });
    return t("alerts.suppressWhen.result.matchOnly", { match: matchWord.value });
  }
  if (props.mode === "history" && r.verdict && r.conditions.length && hasQuery.value)
    return combineWord.value;
  if (!r.verdict) return t("alerts.suppressWhen.result.verdictNotify");
  if (!r.conditions.length) return t("alerts.suppressWhen.result.verdictQueryOnly");
  if (passOne.value && queryTrue.value && r.combine === "and")
    return t("alerts.suppressWhen.result.verdictBoth");
  if (!passOne.value && queryTrue.value) return t("alerts.suppressWhen.result.verdictQuery");
  return t("alerts.suppressWhen.result.verdictCondition");
});
</script>
