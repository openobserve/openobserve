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

<!-- The "Suppress When" rule editor: catalog-driven conditions, an optional query, and Test. -->
<template>
  <div class="flex w-full min-w-0 flex-col gap-3" data-test="alert-suppression-editor">
    <div v-if="!isSet || disabled" class="flex flex-wrap items-center gap-2">
      <OButton
        variant="outline"
        size="sm"
        icon-left="add"
        :disabled="disabled || !functions.length"
        data-test="alert-suppression-add-first-condition"
        @click="addCondition"
      >
        {{ t("alerts.suppressWhen.addCondition") }}
      </OButton>
      <OButton
        variant="outline"
        size="sm"
        icon-left="code"
        :disabled="disabled"
        data-test="alert-suppression-add-first-query"
        @click="addQuery"
      >
        {{ t("alerts.suppressWhen.checkQuery") }}
      </OButton>
    </div>

    <template v-else>
      <div
        v-if="summary"
        class="border-border-default rounded-default bg-surface-panel flex items-center gap-2 border px-3 py-2"
        data-test="alert-suppression-summary"
      >
        <OIcon name="notifications-paused" size="sm" class="text-text-secondary shrink-0" />
        <span class="text-text-body text-compact min-w-0 flex-1"
          ><template v-for="(part, i) in summaryParts" :key="i"
            ><strong v-if="part.name" class="font-semibold">{{ raw(part.text) }}</strong
            ><template v-else>{{ raw(part.text) }}</template></template
          ></span
        >
        <OButton
          variant="outline"
          size="sm"
          icon-left="play-arrow"
          :loading="evaluate.isPending.value"
          :disabled="!canTest"
          data-test="alert-suppression-test"
          @click="runTest"
        >
          {{ t("alerts.suppressWhen.test") }}
        </OButton>
      </div>

      <template v-if="value.items.length">
        <div class="text-text-body text-compact flex flex-wrap items-center gap-2">
          <span>{{ t("alerts.suppressWhen.lead") }}</span>
          <OToggleGroup
            :model-value="value.match"
            :aria-label="t('alerts.suppressWhen.matchLabel')"
            data-test="alert-suppression-match"
            @update:model-value="patch({ match: $event as SuppressionMatch })"
          >
            <OToggleGroupItem value="any" size="xs" data-test="alert-suppression-match-any">
              {{ t("alerts.suppressWhen.matchAny") }}
            </OToggleGroupItem>
            <OToggleGroupItem value="all" size="xs" data-test="alert-suppression-match-all">
              {{ t("alerts.suppressWhen.matchAll") }}
            </OToggleGroupItem>
          </OToggleGroup>
          <span>{{ t("alerts.suppressWhen.ofTheseAreTrue") }}</span>
        </div>

        <SuppressionConditionRow
          v-for="(item, index) in value.items"
          :key="index"
          :item="item"
          :index="index"
          :functions="functions"
          :alerts="alertRows"
          :alerts-loaded="alertsQuery.isSuccess.value"
          :alerts-loading="alertsQuery.isLoading.value"
          :folders="folderRows"
          :self-id="alertId"
          :errors="rowErrors(index)"
          @update:item="setItem(index, $event)"
          @remove="removeItem(index)"
        />
      </template>

      <div class="flex flex-wrap items-center gap-3">
        <div class="flex">
          <OTooltip v-if="atCap" :content="capReason" />
          <OButton
            variant="outline"
            size="sm"
            icon-left="add"
            :disabled="atCap || !functions.length"
            focusable-unavailable
            data-test="alert-suppression-add-condition"
            @click="addCondition"
          >
            {{ t("alerts.suppressWhen.addCondition") }}
            <template #unavailable-reason>{{ capReason }}</template>
          </OButton>
        </div>
        <OButton
          v-if="!value.query"
          variant="ghost-primary"
          size="sm"
          icon-left="code"
          data-test="alert-suppression-add-query"
          @click="addQuery"
        >
          {{ t("alerts.suppressWhen.alsoCheckQuery") }}
        </OButton>
      </div>
      <div
        v-for="path in ['suppression.items', 'suppression']"
        v-show="allErrors[path]"
        :key="path"
        class="text-input-error-text flex items-center gap-1 text-xs"
        role="alert"
        :data-test="
          path === 'suppression' ? 'alert-suppression-rule-error' : 'alert-suppression-items-error'
        "
      >
        <OIcon name="error-outline" size="xs" />
        <span>{{ allErrors[path] }}</span>
      </div>

      <template v-if="value.query">
        <div v-if="value.items.length" class="flex flex-col gap-2">
          <div class="text-text-body text-compact flex flex-wrap items-center gap-2">
            <span>{{ t("alerts.suppressWhen.lead") }}</span>
            <OToggleGroup
              :model-value="value.combine"
              :aria-label="t('alerts.suppressWhen.combineLabel')"
              data-test="alert-suppression-combine"
              @update:model-value="patch({ combine: $event as SuppressionCombine })"
            >
              <OToggleGroupItem value="or" size="xs" data-test="alert-suppression-combine-or">
                {{ t("alerts.suppressWhen.combineEither") }}
              </OToggleGroupItem>
              <OToggleGroupItem value="and" size="xs" data-test="alert-suppression-combine-and">
                {{ t("alerts.suppressWhen.combineBoth") }}
              </OToggleGroupItem>
            </OToggleGroup>
          </div>
          <span class="text-text-secondary text-xs" data-test="alert-suppression-combine-help">{{
            value.combine === "and"
              ? t("alerts.suppressWhen.combineBothHelp")
              : t("alerts.suppressWhen.combineEitherHelp")
          }}</span>
        </div>
        <SuppressionQueryBox
          :sql="value.query.sql"
          :stream-type="streamType"
          :period-minutes="periodMinutes"
          :window-text="windowText"
          :error="allErrors['suppression.query.sql']"
          @update:sql="patch({ query: { sql: $event } })"
          @remove="patch({ query: null })"
        />
      </template>

      <div
        v-if="testError"
        class="text-input-error-text flex items-center gap-1 text-xs"
        role="alert"
        data-test="alert-suppression-test-error"
      >
        <OIcon name="error-outline" size="xs" />
        <span>{{ testError }}</span>
      </div>
      <div
        v-else-if="testResult"
        class="border-border-default rounded-default flex flex-col border"
        data-test="alert-suppression-test-result"
      >
        <div
          class="bg-surface-panel rounded-t-default border-border-subtle flex items-center gap-2 border-b px-3 py-1.5"
        >
          <span class="text-text-heading text-compact font-medium">{{
            t("alerts.suppressWhen.testResult")
          }}</span>
          <span class="text-text-secondary text-xs">{{
            t("alerts.suppressWhen.testAgainst", { time: testedAt })
          }}</span>
          <span class="flex-1" />
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="close"
            :aria-label="t('alerts.suppressWhen.closeResult')"
            data-test="alert-suppression-test-close"
            @click="testResult = null"
          />
        </div>
        <SuppressionResultTable
          class="rounded-t-none border-0"
          :record="testResult"
          mode="test"
          :functions="functions"
          :stream="queryStream"
          :window-text="windowText"
          :has-query="!!value.query"
        />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type {
  SuppressionCombine,
  SuppressionFormValue,
  SuppressionItem,
  SuppressionMatch,
  SuppressionRecord,
} from "@/ts/interfaces/alert";
import {
  suppressionEvaluateMutation,
  suppressionFunctionsQuery,
} from "@/services/alert_suppression.queries";
import { firingAlertsQuery } from "@/services/alerts.queries";
import { foldersQuery } from "@/services/common.queries";
import { durationText } from "@/utils/alerts/alertCopy";
import { formatTimestampInTimezoneOrLocal } from "@/utils/date";
import {
  SUPPRESSION_MAX_CONDITIONS,
  emptySuppressionForm,
  isSuppressionSet,
  partErrorText,
  placeSuppressionError,
  sqlStream,
  SUMMARY_MARK,
  summarySegments,
  suppressionIssues,
  suppressionSummary,
  suppressionToWire,
  type SuppressionErrorMap,
} from "@/utils/alerts/suppression";
import SuppressionConditionRow from "./SuppressionConditionRow.vue";
import SuppressionQueryBox from "./SuppressionQueryBox.vue";
import SuppressionResultTable from "./SuppressionResultTable.vue";
import {
  newItem,
  type SuppressionAlertRow,
  type SuppressionFolderRow,
  alertReferenceProblem,
} from "./suppressionEditor";

const props = withDefaults(
  defineProps<{
    modelValue: SuppressionFormValue | null;
    /** The alert being edited; it is left out of the picker and sent with Test. */
    alertId?: string | null;
    streamType?: string;
    /** The alert's own window, which the query runs over. */
    periodMinutes?: number;
    /** Schema errors by form path (`suppression.items[0].args.alert_id`). */
    errors?: Record<string, I18nText | undefined>;
    /** Real-time alerts: the add buttons show, unavailable. */
    disabled?: boolean;
  }>(),
  {
    alertId: null,
    streamType: "logs",
    periodMinutes: 0,
    errors: () => ({}),
    disabled: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: SuppressionFormValue | null];
  /** Rows flagged from the alert list (deleted or real-time), which the schema can't see. */
  "update:referenceProblems": [count: number];
}>();
const { t } = useI18nTyped();
const store = useStore();
const org = computed(() => store.state.selectedOrganization?.identifier ?? "");

const value = computed<SuppressionFormValue>(() => props.modelValue ?? emptySuppressionForm());
const isSet = computed(() => isSuppressionSet(props.modelValue));

const functionsQuery = useQuery(() => ({
  ...suppressionFunctionsQuery(org.value),
  enabled: !!org.value && !props.disabled,
}));
const functions = computed(() => functionsQuery.data.value ?? []);

const argTypes = computed(
  () =>
    new Set(
      value.value.items.flatMap(
        (item) => functions.value.find((f) => f.name === item.fn)?.args.map((a) => a.type) ?? [],
      ),
    ),
);
const alertsQuery = useQuery(() => ({
  ...firingAlertsQuery(org.value),
  enabled: !!org.value && argTypes.value.has("alert_id"),
}));
const alertRows = computed<SuppressionAlertRow[]>(
  () => (alertsQuery.data.value?.list ?? []) as SuppressionAlertRow[],
);
const folders = useQuery(() => ({
  ...foldersQuery(org.value, "alerts"),
  enabled: !!org.value && argTypes.value.has("folder_id"),
}));
const folderRows = computed<SuppressionFolderRow[]>(() =>
  (folders.data.value ?? []).map((f: any) => ({ folderId: f.folderId, name: f.name })),
);

const referenceProblems = computed(() => {
  const loaded = alertsQuery.isSuccess.value;
  return value.value.items.filter((item) =>
    (functions.value.find((f) => f.name === item.fn)?.args ?? []).some(
      (arg) =>
        arg.type === "alert_id" &&
        !!alertReferenceProblem(item.args[arg.name], alertRows.value, loaded),
    ),
  ).length;
});
watch(referenceProblems, (count) => emit("update:referenceProblems", count), { immediate: true });

const emitValue = (next: SuppressionFormValue) =>
  emit("update:modelValue", isSuppressionSet(next) ? next : null);
const patch = (part: Partial<SuppressionFormValue>) => emitValue({ ...value.value, ...part });

const atCap = computed(() => value.value.items.length >= SUPPRESSION_MAX_CONDITIONS);
const capReason = computed(() =>
  atCap.value
    ? t("alerts.suppressWhen.errors.tooMany", { max: SUPPRESSION_MAX_CONDITIONS })
    : raw(""),
);

const addCondition = () => {
  if (atCap.value || !functions.value.length) return;
  patch({ items: [...value.value.items, newItem(functions.value[0])] });
};
const addQuery = () => patch({ query: { sql: "" } });
const setItem = (index: number, item: SuppressionItem) =>
  patch({ items: value.value.items.map((it, i) => (i === index ? item : it)) });
const removeItem = (index: number) =>
  patch({ items: value.value.items.filter((_, i) => i !== index) });

// Test rejections land on the same rows as save errors, until the rule changes.
const testErrors = ref<SuppressionErrorMap>({});
const allErrors = computed<Record<string, I18nText | undefined>>(() => ({
  ...testErrors.value,
  ...props.errors,
}));

const rowErrors = (index: number) => {
  const prefix = `suppression.items[${index}].`;
  return Object.fromEntries(
    Object.entries(allErrors.value)
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, message]) => [path.slice(prefix.length), message]),
  );
};

const nameOf = (item: SuppressionItem): string | undefined => {
  const fn = functions.value.find((f) => f.name === item.fn);
  for (const arg of fn?.args ?? []) {
    const id = item.args[arg.name];
    if (arg.type === "alert_id")
      return alertRows.value.find((a) => a.alert_id === id)?.name ?? (id ? String(id) : undefined);
    if (arg.type === "folder_id")
      return folderRows.value.find((f) => f.folderId === id)?.name ?? (id ? String(id) : undefined);
  }
  return undefined;
};

const summary = computed(() =>
  suppressionSummary(
    props.modelValue,
    { functions: functions.value, nameOf, mark: SUMMARY_MARK },
    t,
  ),
);
const summaryParts = computed(() => summarySegments(summary.value ?? ""));
const windowText = computed(() => durationText(Math.max(props.periodMinutes, 1) * 60, t));
const queryStream = computed(() => sqlStream(value.value.query?.sql));

const evaluate = useMutation(() => suppressionEvaluateMutation(org.value));
const testResult = ref<SuppressionRecord | null>(null);
const testError = ref<I18nText | null>(null);
const testedAt = ref<I18nText>(raw(""));
const canTest = computed(
  () => !!suppressionToWire(props.modelValue) && !suppressionIssues(props.modelValue, t).length,
);

// A result describes the rule it ran; editing the rule makes it stale.
watch(
  () => JSON.stringify(props.modelValue),
  () => {
    testResult.value = null;
    testError.value = null;
    testErrors.value = {};
  },
);

const KSUID = /^[0-9A-Za-z]{27}$/;

const runTest = async () => {
  const suppression = suppressionToWire(props.modelValue);
  if (!suppression) return;
  testError.value = null;
  testErrors.value = {};
  try {
    const result = await evaluate.mutateAsync({
      // An alert not saved yet has no id; the server takes only a KSUID.
      alert_id: props.alertId && KSUID.test(props.alertId) ? props.alertId : undefined,
      stream_type: props.streamType || "logs",
      period_minutes: Math.max(props.periodMinutes, 1),
      suppression,
    });
    testResult.value = result;
    if (result?.query?.error)
      testErrors.value = { "suppression.query.sql": partErrorText(result.query.error, t) };
    testedAt.value = raw(
      formatTimestampInTimezoneOrLocal(Date.now() * 1000, "HH:mm", store.state.timezone),
    );
  } catch (err: any) {
    testResult.value = null;
    const placed = placeSuppressionError(err, props.modelValue, props.alertId, t);
    if (placed && !placed.suppression) {
      testErrors.value = placed;
      return;
    }
    testError.value = t("alerts.suppressWhen.testFailed", {
      message: err?.response?.data?.message ?? err?.message ?? "",
    });
  }
};
</script>
