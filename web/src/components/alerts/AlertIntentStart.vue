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

<!-- Section 1 after the stream pick: intent chips whose slots fill from this stream, then the sentence they fill. -->
<template>
  <div
    class="flex min-w-0 flex-col"
    :class="!sentence && 'pb-3'"
    data-test="add-alert-intent-start"
  >
    <!-- The label column matches the rows above (6.5rem), so the chips start where the selects do. -->
    <div
      class="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 @max-[36rem]/stream-config:grid-cols-1 @max-[36rem]/stream-config:gap-y-1"
      role="group"
      :aria-label="questionText"
    >
      <span
        class="text-input-label-text text-compact flex h-6 items-center font-medium whitespace-nowrap"
        aria-hidden="true"
        data-test="add-alert-intent-question"
        >{{ t("alerts.intent.lead") }}</span
      >
      <div class="flex min-w-0 flex-col gap-3">
        <div class="flex min-w-0 flex-col items-start gap-1">
          <div class="flex min-w-0 flex-wrap items-center gap-1.5" @pointerleave="hovered = null">
            <OButton
              v-for="id in intents"
              :key="id"
              variant="outline"
              size="chip"
              :class="picked === id && SELECTED"
              :aria-pressed="picked === id"
              :data-test="`add-alert-intent-${id}`"
              @pointerenter="hovered = id"
              @focus="hovered = id"
              @blur="hovered = null"
              @click="choose(id)"
              >{{ intentLabel(id) }}</OButton
            >
            <!-- Set apart from the starters: it skips them rather than being one. -->
            <span
              v-if="intents.length"
              aria-hidden="true"
              class="bg-border-default mx-1.5 h-4 w-px self-center"
            />
            <OButton
              v-if="isMetrics && howItChecks !== 'true'"
              variant="outline"
              size="chip"
              icon-left="code"
              :class="picked === 'promql' && SELECTED"
              :aria-pressed="picked === 'promql'"
              data-test="add-alert-intent-promql"
              @pointerenter="hovered = 'promql'"
              @focus="hovered = 'promql'"
              @blur="hovered = null"
              @click="pickScratch('promql')"
              >{{ t("alerts.intent.promql.label") }}</OButton
            >
            <OButton
              variant="outline"
              size="chip"
              icon-left="edit"
              :class="picked === 'scratch' && SELECTED"
              :aria-pressed="picked === 'scratch'"
              data-test="add-alert-start-from-scratch"
              @pointerenter="hovered = 'scratch'"
              @focus="hovered = 'scratch'"
              @blur="hovered = null"
              @click="pickScratch()"
              >{{ t("alerts.intent.scratch.label") }}</OButton
            >
          </div>
          <!-- Fixed one-line height, so hovering or picking never moves the rows below. -->
          <p
            class="text-text-secondary m-0 h-4 max-w-full truncate text-xs leading-4"
            :role="loadingText ? 'status' : undefined"
            :data-test="loadingText ? 'add-alert-intent-loading' : 'add-alert-intent-help'"
          >
            {{ loadingText ?? helpText }}
          </p>
        </div>

        <!-- What the filter fields cannot say: values not seen lately and better spellings. They read as the note of the row they explain. -->
        <Teleport :to="helpersTo" :disabled="!helpersTo">
          <div
            v-if="
              !sentence &&
              active &&
              (familyNote || unseenValues.length || swapOffer || otherSpellings.length)
            "
            class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm"
            data-test="add-alert-intent-helpers"
          >
            <span
              v-if="familyNote"
              class="text-text-secondary text-xs"
              data-test="add-alert-intent-family"
              >{{ familyNote }}</span
            >
            <OTag
              v-if="unseenValues.length"
              variant="warning-soft"
              size="xs"
              :label="t('alerts.intent.notSeen', { values: joinListMore(unseenValues, t) })"
              data-test="add-alert-intent-value-not-seen"
            />
            <OButton
              v-if="swapOffer"
              variant="ghost-primary"
              size="chip"
              data-test="add-alert-intent-use-instead"
              @click="swapValue"
              >{{ t("alerts.intent.useInstead", { value: raw(swapOffer) }) }}</OButton
            >
            <OButton
              v-if="otherSpellings.length"
              variant="ghost-primary"
              size="chip"
              data-test="add-alert-intent-also-match"
              @click="addSpellings"
              >{{
                t("alerts.intent.alsoMatch", { values: joinListMore(otherSpellings, t) })
              }}</OButton
            >
          </div>
        </Teleport>

        <slot v-if="offersDefaults && !sentence" name="defaults" />
      </div>
    </div>

    <div
      v-if="sentence && active"
      class="text-text-body flex min-w-0 flex-col pt-2 text-sm"
      data-test="add-alert-intent-sentence"
    >
      <OSettingRow :label="t('alerts.intent.rows.watch')" data-test="add-alert-intent-row-watch">
        <i18n-t :keypath="watchKey" tag="span" scope="global" class="contents">
          <template #noun>{{ active === "anyEvent" ? nounOne : noun }}</template>
          <template #metric>
            <span class="text-text-heading min-w-0 font-medium wrap-anywhere">{{
              raw(streamName)
            }}</span>
          </template>
          <template #bucket>{{ bucketWords }}</template>
          <template #measure>
            <span v-if="isMetrics" class="text-text-heading min-w-0 font-medium wrap-anywhere">{{
              raw(streamName)
            }}</span>
            <OSelect
              v-else
              :model-value="slots.measure ?? ''"
              :options="measureOptions"
              size="sm"
              searchable
              :class="SLOT_SHORT"
              :placeholder="t('alerts.intent.rows.pickField')"
              :aria-label="t('alerts.intent.slots.measure')"
              :dropdown-style="SLOT_MENU"
              :error="missingShown === 'measure'"
              data-test="add-alert-intent-slot-measure"
              @update:model-value="setSlot('measure', $event)"
              ><template v-if="choosing && !slots.measure" #trigger
                ><OSkeleton
                  class="h-4 w-20"
                  data-test="add-alert-intent-measure-loading" /></template
            ></OSelect>
          </template>
          <template #agg>
            <OSelect
              :model-value="shownAgg"
              :options="aggOptions"
              size="sm"
              searchable
              :class="SLOT_SHORT"
              :aria-label="t('alerts.queryConfig.aggregationFunction')"
              :dropdown-style="SLOT_MENU"
              data-test="add-alert-intent-slot-agg"
              @update:model-value="setSlot('agg', $event)"
            />
          </template>
        </i18n-t>
        <template v-if="missingShown === 'measure'" #note>
          <AlertMessageLine
            :error="t('alerts.intent.missingMeasure')"
            error-data-test="add-alert-intent-measure-error"
            data-test="add-alert-intent-measure-message"
          />
        </template>
        <template v-else-if="active === 'ratio' && familyText.length" #note>
          <span data-test="add-alert-intent-family">{{
            t("alerts.intent.ratio.alsoCovers", { metrics: joinListMore(familyText, t) })
          }}</span>
        </template>
      </OSettingRow>

      <OSettingRow
        v-if="wantsValueSlot || (active === 'unusualVolume' && groupCandidates.all.length)"
        :label="t('alerts.intent.rows.where')"
        data-test="add-alert-intent-row-where"
      >
        <OSelect
          v-if="active === 'unusualVolume' && !scoped"
          :model-value="NO_GROUP"
          :options="fieldOptions"
          size="sm"
          searchable
          :class="SLOT_FIELD"
          :aria-label="t('alerts.intent.slots.field')"
          :dropdown-style="SLOT_MENU"
          data-test="add-alert-intent-slot-field"
          @update:model-value="setSlot('field', $event)"
        />
        <i18n-t
          v-else
          :keypath="isMetrics ? 'alerts.intent.rows.labelMatches' : 'alerts.intent.rows.fieldIs'"
          tag="span"
          scope="global"
          class="contents"
        >
          <template #field>
            <OSelect
              :model-value="slots.field ?? ''"
              :options="fieldOptions"
              size="sm"
              searchable
              :class="SLOT_FIELD"
              :placeholder="t('alerts.intent.rows.pickField')"
              :aria-label="t('alerts.intent.slots.field')"
              :dropdown-style="SLOT_MENU"
              data-test="add-alert-intent-slot-field"
              @update:model-value="setSlot('field', $event)"
              ><template v-if="choosing && !slots.field" #trigger
                ><OSkeleton class="h-4 w-32" data-test="add-alert-intent-field-loading" /></template
            ></OSelect>
          </template>
          <template #label>
            <OSelect
              :model-value="slots.label ?? ''"
              :options="labelOptions"
              size="sm"
              searchable
              :class="SLOT_FIELD"
              :placeholder="t('alerts.intent.rows.pickLabel')"
              :aria-label="t('alerts.intent.slots.label')"
              :dropdown-style="LABEL_MENU"
              data-test="add-alert-intent-slot-label"
              @update:model-value="setSlot('label', $event)"
              ><template v-if="choosing && !slots.label" #trigger
                ><OSkeleton class="h-4 w-32" data-test="add-alert-intent-label-loading" /></template
            ></OSelect>
          </template>
          <template #value>
            <OSelect
              :model-value="slots.values ?? []"
              :options="valueOptions"
              multiple
              searchable
              creatable
              size="sm"
              :class="SLOT_FIELD"
              :loading="valuesLoading && !fieldValues.length"
              :disabled="!valueSource"
              :placeholder="t('alerts.intent.slots.valuePlaceholder')"
              :aria-label="t('alerts.intent.slots.value')"
              :dropdown-style="SLOT_MENU"
              :error="missingShown === 'value'"
              data-test="add-alert-intent-slot-value"
              @update:model-value="setValues($event)"
              @create="addValue($event)"
              :search-debounce="300"
              @search="valueSearch = $event"
              @open="openValues"
              @close="closeValues"
              ><template #trigger
                ><OSkeleton
                  v-if="valueSuggesting"
                  class="h-4 w-32"
                  data-test="add-alert-intent-value-loading"
                /><span
                  v-else
                  class="min-w-0 truncate text-start text-sm"
                  :class="slots.values?.length ? 'text-select-text' : 'text-select-placeholder'"
                  >{{ valuesText }}</span
                ></template
              ><template #option="{ option }"
                ><OTruncatedText class="min-w-0 flex-1">{{ option.label }}</OTruncatedText
                ><span
                  v-if="option.suffix"
                  class="text-text-secondary ms-2 shrink-0 text-xs tabular-nums"
                  >{{ option.suffix }}</span
                ><OSkeleton
                  v-else-if="option.countPending"
                  class="ms-2 h-3 w-8 shrink-0"
                  aria-hidden="true"
                  data-test="add-alert-intent-value-count-loading" /></template
              ><template #after-options
                ><p
                  class="text-text-secondary border-border-default m-0 w-0 min-w-full border-t px-3 py-2 text-xs"
                  data-test="add-alert-intent-slot-value-help"
                >
                  {{ valueHelp }}
                </p></template
              ></OSelect
            >
          </template>
        </i18n-t>
        <OTag
          v-if="unseenValues.length"
          variant="warning-soft"
          size="xs"
          :label="t('alerts.intent.notSeen', { values: joinListMore(unseenValues, t) })"
          data-test="add-alert-intent-value-not-seen"
        />
        <OButton
          v-if="swapOffer"
          variant="link"
          size="sm"
          data-test="add-alert-intent-use-instead"
          @click="swapValue"
          >{{ t("alerts.intent.useInstead", { value: raw(swapOffer) }) }}</OButton
        >
        <OButton
          v-if="otherSpellings.length"
          variant="link"
          size="sm"
          data-test="add-alert-intent-also-match"
          @click="addSpellings"
          >{{ t("alerts.intent.alsoMatch", { values: joinListMore(otherSpellings, t) }) }}</OButton
        >
        <template v-if="missingShown === 'value'" #note>
          <AlertMessageLine
            :error="t('alerts.intent.missingValue')"
            error-data-test="add-alert-intent-value-error"
            data-test="add-alert-intent-value-message"
          />
        </template>
      </OSettingRow>

      <OSettingRow
        v-if="offersGroup"
        :label="t('alerts.intent.rows.per')"
        data-test="add-alert-intent-row-per"
      >
        <AlertGroupByPicker
          :model-value="slots.groups ?? []"
          :options="groupOptions"
          size="sm"
          :placeholder="t('alerts.intent.noGroup')"
          :class="SLOT_FIELD"
          :dropdown-style="SLOT_MENU"
          data-test="add-alert-intent-slot-group"
          @update:model-value="setGroups"
        />
      </OSettingRow>

      <OSettingRow
        v-if="showsWindow"
        :label="t('alerts.intent.rows.over')"
        data-test="add-alert-intent-row-over"
      >
        <i18n-t keypath="alerts.intent.rows.lastMinutes" tag="span" scope="global" class="contents">
          <template #n>
            <AlertWindowAmount
              :minutes="periodMinutes"
              :error="!(periodMinutes > 0)"
              data-test="add-alert-intent-slot-window"
              @update:minutes="setWindow"
            />
          </template>
        </i18n-t>
      </OSettingRow>

      <OSettingRow
        v-if="active === 'compareLastWeek'"
        :label="t('alerts.intent.rows.alertWhen')"
        data-test="add-alert-intent-row-when"
      >
        <i18n-t
          keypath="alerts.intent.rows.timesLastWeek"
          tag="span"
          scope="global"
          class="contents"
        >
          <template #factor>
            <OInput
              :model-value="factorText ?? slots.factor ?? DEFAULT_FACTOR"
              type="number"
              size="sm"
              fit-content
              :min="1"
              :aria-label="t('alerts.intent.slots.factor')"
              data-test="add-alert-intent-slot-factor"
              @update:model-value="setFactor($event)"
              @blur="factorText = null"
            />
          </template>
        </i18n-t>
      </OSettingRow>

      <OSettingRow
        v-if="thresholdKind && (threshold || needsChoice || choosing)"
        :label="t('alerts.intent.rows.alertWhen')"
        data-test="add-alert-intent-row-when"
      >
        <template v-if="threshold && guide">
          <OFormSelect
            :name="threshold.operator"
            :options="guide.operators.value"
            size="sm"
            :searchable="false"
            :class="SLOT_SHORT"
            :aria-label="t('alerts.form.names.comparison')"
            :dropdown-style="SLOT_MENU"
            data-test="add-alert-intent-slot-operator"
            @update:model-value="typeThreshold(threshold.operator, $event)"
          />
          <span class="inline-flex" data-error-focus>
            <!-- A form field binds its path once, so a measure turning into a duration needs a new field. -->
            <OFormInput
              :key="guide.spanDuration.value ? DURATION_PATH : threshold.value"
              :name="guide.spanDuration.value ? DURATION_PATH : threshold.value"
              type="number"
              size="sm"
              fit-content
              class="min-w-28!"
              :placeholder="t('alerts.placeholders.value')"
              :aria-label="t('alerts.alertIfNoOfEvents')"
              data-test="add-alert-intent-slot-threshold-input"
              @update:model-value="
                typeThreshold(guide.spanDuration.value ? DURATION_PATH : threshold.value, $event)
              "
            >
              <template #error />
            </OFormInput>
          </span>
          <OSelect
            v-if="guide.spanDuration.value"
            :model-value="guide.durationUnit.value"
            :options="guide.durationUnits.value"
            size="sm"
            :searchable="false"
            :class="SLOT_SHORT"
            :aria-label="t('common.unitFor', { label: t('alerts.alertIfNoOfEvents') })"
            data-test="add-alert-intent-slot-threshold-unit-select"
            @update:model-value="guide.setDurationUnit($event)"
          />
          <span v-else-if="unitWord" data-test="add-alert-intent-slot-threshold-unit">{{
            unitWord
          }}</span>
          <OTag
            v-if="thresholdMissing"
            v-bind="STATE_TAG"
            :label="t('alerts.sections.condition.noThreshold')"
          />
        </template>
        <OSkeleton
          v-else-if="choosing"
          class="h-8 w-28"
          data-test="add-alert-intent-threshold-loading"
        />
        <span
          v-else
          class="text-text-secondary leading-8.5"
          data-test="add-alert-intent-threshold-waits"
          >{{ waitsText }}</span
        >
        <template #note>
          <AlertMessageLine
            :error="threshold ? thresholdError : null"
            error-data-test="add-alert-intent-threshold-error"
            :note="threshold ? guide?.note.value : null"
            :help="threshold ? guide?.help.value : null"
            data-test="add-alert-intent-threshold-message"
          />
        </template>
      </OSettingRow>

      <div v-if="offersDefaults" class="pt-1">
        <slot name="defaults" />
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, toRefs, watch } from "vue";
import { get } from "lodash-es";
import { useStore } from "vuex";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import AlertWindowAmount from "@/components/alerts/AlertWindowAmount.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import AlertMessageLine from "./AlertMessageLine.vue";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";
import { shownFieldError } from "@/composables/alerts/shownFieldError";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { firingAlertsQuery } from "@/services/alerts.queries";
import {
  SERIES_CAP,
  promqlDaySeriesQuery,
  promqlHourSeriesQuery,
} from "@/services/alert_preview.queries";
import {
  QUICK_WINDOW_US,
  cachedValueCounts,
  fieldValueList,
  keepOrder,
  loadFieldValues,
  loadValueCounts,
  type ValueCountContext,
} from "@/composables/alerts/useStreamDiscovery";
import { useAlertStreamQuery } from "@/composables/alerts/useAlertStreamQuery";
import AlertGroupByPicker from "@/components/alerts/AlertGroupByPicker.vue";
import { publishGroupRanking } from "@/composables/alerts/groupRanking";
import { useIntentState } from "@/composables/alerts/useIntentState";
import {
  dataNoun,
  durationWords,
  compactNumber,
  functionWord,
  joinListMore,
  joinListOrMore,
  suggestedTag,
} from "@/utils/alerts/alertCopy";
import {
  ANOMALY_BUCKET_MINUTES,
  BUCKET_LABEL,
  DEFAULT_FACTOR,
  SHAPE_NUMBER_CAP,
  SHAPE_STRING_CAP,
  SHAPE_WINDOW_US,
  SAMPLE_ROWS,
  aggsFor,
  buildEventFill,
  buildMetricFill,
  compareRule,
  defaultAgg,
  demote,
  describeIntent,
  errorRateValues,
  fieldsBySamplePresence,
  intentCheck,
  intentsFor,
  isCounterLike,
  labelPattern,
  patternText,
  labelProfile,
  familyMember,
  labelSpellings,
  metricFamilySiblings,
  metricPromql,
  rankCategory,
  rankGroup,
  rankMeasure,
  rankMetricCategory,
  rankMetricGroup,
  orgGroupUse,
  pickedValues,
  spellingVariants,
  starterAlternative,
  starterValue,
  readFieldShapes,
  shapeQuerySql,
  slotFields,
  slotsFromForm,
  thresholdPaths,
  withCaseVariants,
  hasCaseVariants,
  histogramSiblings,
  type IntentFill,
  type IntentId,
  type IntentSlots,
  type MetricFamilyMember,
  type MetricStreamInfo,
  type Ranked,
  type StreamKind,
} from "@/utils/alerts/alertIntents";
import { getUUID } from "@/utils/zincutils";
import type { SeriesLabels } from "@/utils/alerts/promqlNoSeries";

const props = defineProps<{
  streamType: string;
  streamName: string;
  columns: readonly { value: string; type?: string }[];
  /** The stream's fields are on their way; `columns` may still be the last stream's. */
  columnsLoading?: boolean;
  metricStreams: readonly MetricStreamInfo[];
  periodMinutes: number;
  anomalyAvailable: boolean;
  /** The intent the form was last filled from; null once the user starts from scratch. */
  active: IntentId | null;
  /** An intent or card wrote the form, so the sentence reads its picks back from the form. */
  applied?: boolean;
  /** The type picked above the chips (`is_real_time`): "false", "true" or "anomaly". */
  howItChecks?: string;
  /** The form is still what the chip wrote, so its picks read as the sentence; otherwise step 2's rows show them. */
  sentence?: boolean;
  /** The form still holds its default condition, a plain count of matching events. */
  plainCount?: boolean;
  /** The form already shows the builder, pressed here or not. */
  builtByHand?: boolean;
  /** A saved alert keeps its Alert Type, so the starters of another type are not offered. */
  typeLocked?: boolean;
  /** `active` is the type's default starter nobody pressed yet, so nothing has been written. */
  defaultPick?: boolean;
  /** The note slot of the row the helpers explain; absent keeps them under the chips. */
  helpersTo?: HTMLElement | null;
}>();

const emit = defineEmits<{
  (e: "apply", payload: { fill: IntentFill; label: I18nText }): void;
  /** The chosen intent has a slot nothing on this stream passes for; the form waits for the user's pick. */
  (e: "pending", payload: { intent: IntentId; label: I18nText }): void;
  /** With `promql`, the PromQL editor opens with a starter query for the metric. */
  (e: "scratch", promql?: string): void;
  /** The sentence's window is the alert's look back. */
  (e: "update:period", minutes: number | ""): void;
  /** The user typed a threshold in the sentence, so it is theirs as if typed in step 2. */
  (e: "threshold"): void;
  /** A press on a stream whose fields never loaded asks for them again. */
  (e: "reload-columns"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const queryClient = useQueryClient();

const FAMILY_CAP = 5;
const NO_GROUP = "__none__";
// The inline slot is as narrow as its word, so its menu takes room for full field names.
const SLOT_MENU = { minWidth: "min(18rem, calc(100vw - 2rem))" };
// Room for two spellings of one label side by side.
const LABEL_MENU = { minWidth: "min(28rem, calc(100vw - 2rem))" };
// Fixed width so a long field name never resizes the dropdown; the menu keeps its own min width.
const SLOT_FIELD = "w-60! max-w-full";
const SLOT_SHORT = "w-32! max-w-full";
const STATE_TAG = {
  variant: "default-soft",
  size: "xs",
  "data-test": "add-alert-intent-sentence-state",
} as const;

const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const isMetrics = computed(() => props.streamType === "metrics");
// Step 1 unmounts when it folds away, so its picks live with the form, not with this component.
const form = inject(FORM_CONTEXT_KEY, null);
const state = useIntentState(form);
const slots = state.slots;
const { seeded, alternative, typeAtPick } = toRefs(state);
// A histogram's bucket series carry the bucket label; the schema says so before any series load.
const isBucket = computed(
  () => isMetrics.value && props.columns.some((c) => c.value === BUCKET_LABEL),
);
const intents = computed(() =>
  intentsFor(props.streamType, {
    anomaly: props.anomalyAvailable,
    howItChecks:
      props.active && !props.defaultPick && !props.typeLocked
        ? typeAtPick.value
        : props.howItChecks,
    typeLocked: props.typeLocked,
    bucket: isBucket.value,
  }),
);
const noun = computed(() => dataNoun(props.streamType, "custom", 2, t));
const nounOne = computed(() => dataNoun(props.streamType, "custom", 1, t));
const questionText = computed(() => t("alerts.intent.question", { stream: raw(props.streamName) }));
const bucketWords = computed(() => durationWords(ANOMALY_BUCKET_MINUTES, t));

// The chip pressed while its empty slots are still being ranked and seeded; the user can fill them first.
const choosing = ref<IntentId | null>(null);

// The org's alerts say which fields it already groups by; the list page caches the same read.
const orgAlerts = useQuery(() =>
  Object.assign(firingAlertsQuery(org.value), { enabled: !!org.value }),
);
const orgUse = computed(() =>
  orgGroupUse((orgAlerts.data.value?.list ?? []) as Parameters<typeof orgGroupUse>[0]),
);

// ── Logs and traces: slot candidates by type, ranked by one shape search ──────
// Recent events pick the fields worth asking about, then one aggregate measures their shape.
const sampleSearch = useAlertStreamQuery();
const shapeSearch = useAlertStreamQuery();
const schemaFields = computed(() => props.columns.map((c) => ({ name: c.value, type: c.type })));
const carried = computed(() =>
  fieldsBySamplePresence(
    sampleSearch.hits.value,
    schemaFields.value.map((f) => f.name),
  ),
);
const byPresence = (names: string[]) => {
  const order = new Map(carried.value.map((name, i) => [name, i]));
  return [...names].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
};
const stringFields = computed(() => byPresence(slotFields(schemaFields.value, "string")));
const numberFields = computed(() => byPresence(slotFields(schemaFields.value, "number")));
// Step 2 filters, groups and counts on any field; text fields lead because the rankings read them.
const anyFields = computed(() => [
  ...stringFields.value,
  ...numberFields.value,
  ...byPresence(slotFields(schemaFields.value, "boolean")),
]);
const askedStrings = computed(() =>
  stringFields.value.filter((f) => carried.value.includes(f)).slice(0, SHAPE_STRING_CAP),
);
const askedNumbers = computed(() =>
  numberFields.value.filter((f) => carried.value.includes(f)).slice(0, SHAPE_NUMBER_CAP),
);
const shapes = computed(() =>
  readFieldShapes(
    shapeSearch.hits.value[0],
    askedStrings.value,
    askedNumbers.value,
    sampleSearch.hits.value,
  ),
);
// One kind of event wants the field naming the most kinds; a count or a share wants a rare minority.
const categoriesFor = (id: IntentId | null): Ranked =>
  id === "unusualVolume"
    ? groupCandidates.value
    : demote(
        isMetrics.value
          ? rankMetricCategory(profile.value, {
              groups: slots.groups,
              series: series.value[props.streamName],
              outcome: id === "ratio",
            })
          : rankCategory(anyFields.value, shapes.value, id === "anyEvent" ? "variety" : "split"),
        ...(slots.groups ?? []),
      );
const categoryCandidates = computed(() => categoriesFor(props.active));
const groupCandidates = computed<Ranked>(() =>
  isMetrics.value
    ? rankMetricGroup(profile.value, { metric: props.streamName, orgUse: orgUse.value })
    : demote(rankGroup(anyFields.value, shapes.value, orgUse.value), slots.field),
);
// A count reads any field, as step 2's column picker allows; every other function a number.
const measureCandidates = computed(() =>
  rankMeasure(slots.agg === "count" ? anyFields.value : numberFields.value, shapes.value),
);
// Defaults come only from a ranking over the data, so a chip waits for its searches to answer.
const rankingSettled = computed(() => {
  if (props.columnsLoading) return false;
  // Failed fields leave nothing to rank, so the chip says so at once.
  if (isMetrics.value && !props.columns.length) return true;
  if (orgAlerts.isPending.value && orgAlerts.fetchStatus.value !== "idle") return false;
  if (isMetrics.value) return !props.streamName || !!series.value[props.streamName];
  const sample = sampleSearch.state.value;
  if (!props.columns.length || sample === "failed") return true;
  if (sample !== "ready") return false;
  if (!(askedStrings.value.length + askedNumbers.value.length)) return true;
  return shapeSearch.state.value === "ready" || shapeSearch.state.value === "failed";
});
const whenRanked = () =>
  new Promise<void>((resolve) => {
    if (rankingSettled.value) return resolve();
    const stop = watch(rankingSettled, (done) => {
      if (!done) return;
      stop();
      resolve();
    });
  });

const lastHour = () => {
  const end = Date.now() * 1000;
  return { startTime: end - SHAPE_WINDOW_US, endTime: end };
};
watch(
  () =>
    `${props.streamType}/${props.streamName}/${props.columnsLoading ? "" : props.columns.length}`,
  () => {
    sampleSearch.cancel();
    shapeSearch.cancel();
    if (isMetrics.value || !props.streamName || props.columnsLoading || !props.columns.length)
      return;
    sampleSearch.run({
      sql: `SELECT * FROM "${props.streamName.replace(/"/g, '""')}"`,
      streamType: props.streamType,
      size: SAMPLE_ROWS,
      ...lastHour(),
    });
  },
  { immediate: true },
);
watch(
  () => sampleSearch.state.value,
  (state) => {
    if (state !== "ready" || !(askedStrings.value.length + askedNumbers.value.length)) return;
    shapeSearch.run({
      sql: shapeQuerySql(props.streamName, askedStrings.value, askedNumbers.value),
      streamType: props.streamType,
      size: 1,
      ...lastHour(),
    });
  },
);

const valueContext = computed<ValueCountContext>(() => ({
  org: org.value,
  streamType: props.streamType,
  streamName: props.streamName,
}));
const fieldValues = computed(() =>
  slots.field && !isMetrics.value ? fieldValueList(valueContext.value, slots.field).values : [],
);
const valuesLoading = computed(
  () =>
    !isMetrics.value && !!slots.field && fieldValueList(valueContext.value, slots.field).loading,
);

// ── Metrics: labels and values from the metric's own series ──────────────────
const series = ref<Record<string, SeriesLabels[]>>({});
// Whether `series` is everything the last 24 hours had; unset while only the last hour was read.
const dayComplete = ref<Record<string, boolean>>({});
const loadDaySeries = async (metric: string, now = Date.now() * 1000) => {
  const rows = await queryClient.fetchQuery(promqlDaySeriesQuery(org.value, metric, now));
  dayComplete.value = { ...dayComplete.value, [metric]: rows.length < SERIES_CAP };
  return rows;
};
const loadSeries = async (metric: string) => {
  if (series.value[metric]) return series.value[metric];
  try {
    const now = Date.now() * 1000;
    const recent = await queryClient.fetchQuery(promqlHourSeriesQuery(org.value, metric, now));
    // Only a metric quiet for the last hour needs the whole day read.
    const rows = recent.length ? recent : await loadDaySeries(metric, now);
    series.value = { ...series.value, [metric]: rows };
    return rows;
  } catch {
    dayComplete.value = { ...dayComplete.value, [metric]: false };
    series.value = { ...series.value, [metric]: [] };
    return [];
  }
};
const profile = computed(() => labelProfile(series.value[props.streamName] ?? []));
// Step 2's group-by picker lists in this order, so both pickers lead with the same fields.
const groupOrder = computed(() =>
  isMetrics.value
    ? rankMetricGroup(profile.value, { metric: props.streamName, orgUse: orgUse.value }).all
    : rankGroup(stringFields.value, shapes.value, orgUse.value).all,
);
watch(
  () =>
    rankingSettled.value && props.streamName
      ? [props.streamType, props.streamName, ...groupOrder.value].join("\n")
      : "",
  (order) => {
    if (!order) return;
    const key = { org: org.value, streamType: props.streamType, streamName: props.streamName };
    publishGroupRanking(key, groupOrder.value);
  },
);
const pickedMetric = computed(() => props.metricStreams.find((s) => s.name === props.streamName));
const siblings = computed(() =>
  pickedMetric.value
    ? metricFamilySiblings(pickedMetric.value, props.metricStreams).slice(0, FAMILY_CAP)
    : [],
);
// A naming generation joins the share only where its series carry the label under some spelling.
const family = computed<MetricFamilyMember[]>(() => {
  const label = slots.label;
  const memberOf = (metric: string): MetricFamilyMember[] => {
    const rows = series.value[metric] ?? [];
    const member = label ? familyMember(label, rows) : undefined;
    const groupOk = (slots.groups ?? []).every((g) => rows.some((one) => one[g] !== undefined));
    return member && groupOk ? [{ metric, ...member }] : [];
  };
  const own = memberOf(props.streamName)[0] ?? {
    metric: props.streamName,
    labels: label ? [label] : [],
    whole: true,
  };
  return label ? [own, ...siblings.value.flatMap(memberOf)] : [own];
});
// The other naming generations are named before a label is picked, not only once it is.
const familyText = computed(() =>
  slots.label
    ? family.value.slice(1).map((m) =>
        m.labels.length === 1 && m.labels[0] === slots.label
          ? m.metric
          : t("alerts.intent.ratio.memberReads", {
              metric: raw(m.metric),
              labels: joinListOrMore(m.labels, t),
            }),
      )
    : [...siblings.value],
);
// The share also covers the metric's other naming generations, which step 2 does not name.
const familyNote = computed(() =>
  props.active === "ratio" && familyText.value.length
    ? t("alerts.intent.ratio.alsoCovers", { metrics: joinListMore(familyText.value, t) })
    : null,
);
const labelValues = computed(
  () => profile.value.find((p) => p.label === slots.label)?.values ?? [],
);

watch(
  () => `${props.streamType}/${props.streamName}`,
  async (stream) => {
    choosing.value = null;
    if (state.stream !== stream) {
      state.stream = stream;
      for (const key of Object.keys(slots) as (keyof IntentSlots)[]) delete slots[key];
      seeded.value = [];
      alternative.value = undefined;
      state.scratch = false;
    }
    if (isMetrics.value && props.streamName) await loadSeries(props.streamName);
  },
  { immediate: true },
);

watch(
  () => props.active,
  (id) => (state.intent = id),
  { immediate: true },
);

// ── Options for the slot pickers ─────────────────────────────────────────────
const asOptions = (names: string[]): SelectOption[] =>
  names.map((name) => ({ label: raw(name), value: name }));
const fieldOptions = computed<SelectOption[]>(() =>
  props.active === "unusualVolume"
    ? [
        { label: t("alerts.intent.noFilter"), value: NO_GROUP },
        ...asOptions(categoryCandidates.value.all),
      ]
    : asOptions(categoryCandidates.value.all),
);
const groupOptions = computed<SelectOption[]>(() => asOptions(groupCandidates.value.all));
const measureOptions = computed(() => asOptions(measureCandidates.value.all));
// Spellings of one label from two naming generations are read together, so they are one choice.
const labelOptions = computed<SelectOption[]>(() =>
  labelSpellings(categoryCandidates.value.all, series.value[props.streamName] ?? []).map(
    (spellings) => ({
      label: spellings.length > 1 ? joinListOrMore(spellings, t) : raw(spellings[0]),
      value: spellings.find((l) => l === slots.label) ?? spellings[0],
    }),
  ),
);
const valueSource = computed(() => (isMetrics.value ? slots.label : slots.field));
// The top values come back capped, so a typed search also asks the server for values containing it.
const valueSearch = ref("");
watch(valueSearch, (text) => {
  const ctx = valueContext.value;
  const entry = slots.field ? cachedValueCounts(ctx, slots.field) : undefined;
  if (isMetrics.value || !slots.field || !text.trim() || !entry?.truncated) return;
  void loadValueCounts(ctx, slots.field, text.trim());
});
const searchedValues = computed(() =>
  slots.field && valueSearch.value.trim() && !isMetrics.value
    ? (cachedValueCounts(valueContext.value, slots.field, valueSearch.value.trim())?.values ?? [])
    : [],
);
const valuesOpen = ref(false);
const shownValues = ref<string[]>([]);
watch(
  [fieldValues, valuesOpen],
  ([values, open]) => {
    const names = values.map((v) => v.value);
    shownValues.value = open ? keepOrder(shownValues.value, names) : names;
  },
  { immediate: true },
);
const valueOptions = computed<SelectOption[]>(() => {
  const counted =
    isMetrics.value || (!!slots.field && fieldValueList(valueContext.value, slots.field).counted);
  const listedValues = isMetrics.value
    ? labelValues.value
    : keepOrder(
        shownValues.value,
        fieldValues.value.map((v) => v.value),
      ).map((name) => fieldValues.value.find((v) => v.value === name)!);
  const extra = searchedValues.value.filter((v) => !listedValues.some((b) => b.value === v.value));
  const seen = [...listedValues, ...extra];
  const listed = seen
    .filter((v) => v.value !== "")
    .map((v) => ({
      label: raw(v.value),
      value: v.value,
      suffix:
        (counted && !("recentOnly" in v)) || extra.includes(v) ? compactNumber(v.count) : undefined,
      countPending: valuesLoading.value && !counted,
    }));
  const typed = (slots.values ?? [])
    .filter((v) => !seen.some((s) => s.value === v))
    .map((v) => ({ label: raw(patternText(v, slots.patterns)), value: v }));
  return [...patternOptions.value, ...typed, ...listed];
});

// A "5xx" typed for a metric label offers every value it covers, since the query reads values as a regex.
const patternOptions = computed<SelectOption[]>(() => {
  const search = valueSearch.value.trim();
  if (!isMetrics.value || !search) return [];
  const regex = labelPattern(
    search,
    labelValues.value.map((v) => v.value),
  );
  if (regex === search || slots.values?.includes(regex)) return [];
  const re = new RegExp(`^(?:${regex})$`);
  const covered = labelValues.value.filter((v) => re.test(v.value));
  return [
    {
      label: t("alerts.intent.slots.patternOption", { pattern: raw(search) }),
      value: regex,
      suffix: compactNumber(covered.reduce((sum, v) => sum + v.count, 0)),
    },
  ];
});
const valueState = computed(() =>
  slots.field && !isMetrics.value
    ? cachedValueCounts(valueContext.value, slots.field)?.state
    : undefined,
);
// A failed or never loaded list loads when the menu opens.
const openValues = () => {
  valuesOpen.value = true;
  if (slots.field && !isMetrics.value && valueState.value !== "ready")
    void loadFieldValues(valueContext.value, slots.field);
};
const closeValues = () => {
  valuesOpen.value = false;
  reapply();
};
const valueHelp = computed(() =>
  isMetrics.value
    ? t("alerts.intent.slots.valueHelpSeries", { example: raw("5xx") })
    : valueState.value === "failed"
      ? t(
          fieldValues.value.length
            ? "alerts.intent.slots.valueHelpCountsFailed"
            : "alerts.intent.slots.valueHelpFailed",
        )
      : valueState.value === "ready" && !fieldValues.value.some((v) => v.value !== "")
        ? t("alerts.intent.slots.valueHelpNone", {
            noun: noun.value,
            field: raw(slots.field ?? ""),
          })
        : hasCaseVariants(fieldValues.value)
          ? t("alerts.intent.slots.valueHelpEventsCaseAdded", { noun: noun.value })
          : t("alerts.intent.slots.valueHelpEvents", { noun: noun.value }),
);

// The picked values read as one joined phrase, so the field sizes to them like the other slots.
const valuesText = computed<I18nText>(() =>
  slots.values?.length
    ? joinListOrMore(
        slots.values.map((v) => patternText(v, slots.patterns)),
        t,
      )
    : t("alerts.intent.slots.valuePlaceholder"),
);

// Main's "total events" has no group-by, so its sentence has no Per row either.
const offersGroup = computed(
  () => !!props.active && wantsGroup(props.active) && shownAgg.value !== "total_events",
);
const scoped = computed(() => props.active === "unusualVolume" && slots.field !== undefined);
const wantsValueSlot = computed(() => !!props.active && (wantsValue(props.active) || scoped.value));
// Only a type the metric declares turns "above a value" into a rate; an unknown one keeps the average.
const isCounter = computed(
  () =>
    isMetrics.value &&
    !!pickedMetric.value?.metrics_meta?.metric_type &&
    isCounterLike(pickedMetric.value),
);
const WATCH: Record<IntentId, I18nKey> = {
  countWhere: "alerts.intent.rows.countOf",
  percentile: "alerts.intent.rows.aggOfMeasure",
  anyEvent: "alerts.intent.rows.eachEvent",
  unusualVolume: "alerts.intent.rows.unusualNumber",
  compareLastWeek: "alerts.intent.rows.countOf",
  metricAbove: "alerts.intent.rows.aggOf",
  ratio: "alerts.intent.rows.shareOf",
  unusualChange: "alerts.intent.rows.unusualChange",
};
const streamKind = computed<StreamKind>(() =>
  !isMetrics.value ? "events" : isBucket.value ? "bucket" : isCounter.value ? "counter" : "gauge",
);
const histogram = computed(() =>
  isBucket.value
    ? histogramSiblings(
        props.streamName,
        props.metricStreams.map((s) => s.name),
      )
    : {},
);
// The save line and the suggested name describe the query from the picks, so they carry how the stream reads.
watch(
  () =>
    [props.streamType, props.streamName, streamKind.value, JSON.stringify(histogram.value)].join(
      "\n",
    ),
  () => {
    slots.kind = streamKind.value;
    slots.histogram = histogram.value;
  },
  { immediate: true },
);

// A counter's window functions read its rate; "total events" counts what matches, so no field.
const watchKey = computed<I18nKey>(() => {
  const active = props.active ?? "countWhere";
  if (active !== "percentile" && active !== "metricAbove") return WATCH[active];
  if (describeIntent(active, slots, describeCtx.value).reads === "ofRate")
    return "alerts.intent.rows.aggOfRate";
  return isMetrics.value || shownAgg.value === "total_events"
    ? "alerts.intent.rows.aggOf"
    : WATCH[active];
});
const WINDOWED = new Set<IntentId>([
  "countWhere",
  "percentile",
  "compareLastWeek",
  "metricAbove",
  "ratio",
]);
const showsWindow = computed(() => !!props.active && WINDOWED.has(props.active));
// A chip keeps to a few words so the row fits one line; the help line below explains it.
const SHORT: Partial<Record<IntentId, I18nKey>> = {
  countWhere: "alerts.intent.countWhere.short",
  percentile: "alerts.intent.percentile.short",
  anyEvent: "alerts.intent.anyEvent.short",
  ratio: "alerts.intent.ratio.short",
};
const fullLabel = (id: IntentId) =>
  id === "percentile" && isMetrics.value
    ? t(isBucket.value ? "alerts.intent.percentile.labelMetric" : "alerts.intent.percentile.short")
    : t(`alerts.intent.${id}.label` as I18nKey, { noun: noun.value });
// A metric's percentile chip uses the full label unless it is a histogram.
const shortKey = (id: IntentId) =>
  id === "percentile" && isMetrics.value && !isBucket.value ? undefined : SHORT[id];
const intentLabel = (id: IntentId) => {
  const short = shortKey(id);
  return short ? t(short, { noun: noun.value }) : fullLabel(id);
};

// ── Filling the form ─────────────────────────────────────────────────────────
const fillFor = (id: IntentId): IntentFill =>
  isMetrics.value
    ? buildMetricFill(
        id,
        {
          ...slots,
          metric: props.streamName,
          family: family.value,
          counter: id === "ratio" ? isCounterLike(pickedMetric.value) : isCounter.value,
          bucket: isBucket.value,
        },
        { periodMinutes: props.periodMinutes, id: getUUID },
      )
    : buildEventFill(id, slots, {
        stream: props.streamName,
        id: getUUID,
        // Another pick in the sentence keeps the user's answer to "only once the past window has data".
        needsBaseline: compareRule(String(read("query_condition.vrl_function") ?? ""))
          ?.needsBaseline,
      });

const wantsGroup = (id: IntentId) =>
  ["countWhere", "percentile", "metricAbove", "ratio"].includes(id);
const wantsValue = (id: IntentId) =>
  ["countWhere", "anyEvent", "compareLastWeek", "ratio"].includes(id);
// A saved alert on every event has no filter to miss, until the user picks a field for one.
const openedUnfiltered = ref<IntentId | null>(null);
watch(
  () => (props.typeLocked && props.applied ? props.active : null),
  (id) => (openedUnfiltered.value = id && !valueSource.value ? id : null),
  { immediate: true },
);
// A metric always has fields, so none means they failed to load; a histogram would read as a plain metric.
const fieldsUnknown = computed(
  () => isMetrics.value && (!props.columns.length || (!!choosing.value && !!props.columnsLoading)),
);
/** What the intent cannot run without: the metric's own fields, or a slot that is still empty. */
const missingSlotFor = (id: IntentId): "fields" | "value" | "measure" | null =>
  fieldsUnknown.value
    ? "fields"
    : (wantsValue(id) &&
          id !== openedUnfiltered.value &&
          (!valueSource.value || !slots.values?.length)) ||
        (id === "unusualVolume" && !!slots.field && !slots.values?.length)
      ? "value"
      : id === "percentile" && !isMetrics.value && !slots.measure && slots.agg !== "total_events"
        ? "measure"
        : null;
const missingFor = (id: IntentId) => missingSlotFor(id) !== null;
/** Says what the form is reading while a pressed chip waits for its suggestions. */
const loadingText = computed<I18nText | null>(() => {
  const id = choosing.value;
  const missing = id ? missingSlotFor(id) : null;
  if (!id || !missing) return null;
  const stream = raw(props.streamName);
  if (missing === "fields") return t("alerts.intent.loading.metric", { stream });
  if (missing === "value" && valueSource.value)
    return t("alerts.intent.loading.value", { field: raw(valueSource.value) });
  return isMetrics.value
    ? t("alerts.intent.loading.label", { stream })
    : t("alerts.intent.loading.field", { stream });
});
// Each event leaves its value to the user, so nothing is on its way for it.
const valueSuggesting = computed(
  () => !!choosing.value && choosing.value !== "anyEvent" && !slots.values?.length,
);
const missingSlot = computed(() => (props.active ? missingSlotFor(props.active) : null));
const needsChoice = computed(() => missingSlot.value !== null);
/** Nothing is empty for the user to fill: the fields did not load, and another press tries again. */
const fieldsFailedText = computed<I18nText | null>(() =>
  props.active && missingSlot.value === "fields" && !props.columnsLoading
    ? t("alerts.intent.rows.fieldsFailed", {
        stream: raw(props.streamName),
        chip: intentLabel(props.active),
      })
    : null,
);
// The empty slot shows as a field error only after a Save, like the form's other fields.
// A default starter nobody picked saves as it stands, on every event, so its empty filter is no error.
const submitAttempted = form?.useStore(
  (s: { submissionAttempts: number }) => s.submissionAttempts > 0,
);
const missingShown = computed(() =>
  submitAttempted?.value && (!props.defaultPick || choosing.value) ? missingSlot.value : null,
);

// ── The threshold: step 2's own form fields, typed at the end of the sentence ──
const formContext = inject(ALERT_FORM_CONTEXT_KEY, null);
const guide = formContext?.thresholdGuide;
const formValues = form?.useStore((s: { values: unknown }) => s.values);
const read = (path: string) => get(formValues?.value, path);
const DURATION_PATH = "_ui.durationValue";
const VALUE_PATHS = [
  "trigger_condition.threshold",
  "query_condition.aggregation.having.value",
  "query_condition.promql_condition.value",
];
const errors = Object.fromEntries(VALUE_PATHS.map((path) => [path, shownFieldError(form, path)]));
/** Where the active starter keeps its threshold; shown even while the sentence still waits for a choice. */
const thresholdKind = computed(() => (props.active ? thresholdPaths(fillFor(props.active)) : null));
// Bound only while the form holds what the starter wrote; a query rebuilt in step 2 is edited there.
const threshold = computed(() => {
  const paths = thresholdKind.value;
  if (!paths || !guide?.value) return null;
  const type = fillFor(props.active!).values["query_condition.type"];
  if (read("query_condition.type") !== type) return null;
  if (type === "promql") return paths;
  const aggregated = paths.value.startsWith("query_condition.aggregation");
  return aggregated === !!read("query_condition.aggregation") ? paths : null;
});
// Names the row and what it still needs; the preview's Test it waits with the same words.
const waitsText = computed<I18nText>(() => {
  if (loadingText.value) return loadingText.value;
  if (fieldsFailedText.value) return fieldsFailedText.value;
  if (missingSlot.value === "measure")
    return t("alerts.intent.rows.waitsMeasure", { row: t("alerts.intent.rows.watch") });
  const row = t("alerts.intent.rows.where");
  if (valueSource.value) return t("alerts.intent.rows.waitsValue", { row });
  return isMetrics.value
    ? t("alerts.intent.rows.waitsLabelValue", { row })
    : t("alerts.intent.rows.waitsFieldValue", { row });
});
const thresholdWaits = computed(
  () =>
    props.sentence &&
    !!props.active &&
    !!thresholdKind.value &&
    !threshold.value &&
    needsChoice.value,
);
watch(
  () => (thresholdWaits.value ? waitsText.value : null),
  (text) => {
    if (formContext?.conditionWaits) formContext.conditionWaits.value = text;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  if (formContext?.conditionWaits) formContext.conditionWaits.value = null;
});
const thresholdValue = computed(() => (threshold.value ? read(threshold.value.value) : undefined));
const thresholdMissing = computed(
  () => !!threshold.value && (thresholdValue.value === "" || thresholdValue.value == null),
);
const thresholdError = computed(() =>
  threshold.value ? errors[threshold.value.value]?.value : undefined,
);
// A count names what it counts; any other value takes the unit step 2 shows beside its field.
const unitWord = computed(() =>
  props.active === "countWhere"
    ? dataNoun(props.streamType, "custom", Number(thresholdValue.value) === 1 ? 1 : 2, t)
    : (guide?.value?.unit.value ?? ""),
);
const shownAgg = computed(
  () => slots.agg ?? (props.active ? defaultAgg(props.active, streamKind.value) : "avg"),
);
const describeCtx = computed(() => ({
  stream: props.streamName,
  metrics: isMetrics.value,
  kind: streamKind.value,
  histogram: histogram.value,
}));
// Why the default function is the one to start from; a bucket's raw "above a value" has no such reason.
const suggestedWhy = computed<I18nText | null>(() => {
  if (props.active === "percentile")
    return t(
      isBucket.value ? "alerts.intent.suggestedWhy.histogram" : "alerts.intent.suggestedWhy.spread",
    );
  if (props.active !== "metricAbove" || isBucket.value) return null;
  return t(
    isCounter.value ? "alerts.intent.suggestedWhy.counter" : "alerts.intent.suggestedWhy.average",
  );
});
const aggOptions = computed<SelectOption[]>(() => {
  const active = props.active;
  if (!active) return [];
  const suggested = defaultAgg(active, streamKind.value);
  return [...new Set<string>([...aggsFor(active, streamKind.value), shownAgg.value])].map((fn) => ({
    label: functionWord(fn, props.streamType, t),
    value: fn,
    ...(fn === suggested && suggestedWhy.value ? suggestedTag(suggestedWhy.value, t) : {}),
  }));
});
const typeThreshold = (path: string, value: unknown) => {
  guide?.value?.change(path, value);
  emit("threshold");
};
const offersDefaults = computed(
  () => !!props.active && props.active !== "unusualVolume" && props.active !== "unusualChange",
);

const apply = (id: IntentId) => {
  const label = intentLabel(id);
  if (!missingFor(id)) choosing.value = null;
  if (missingFor(id)) emit("pending", { intent: id, label });
  else emit("apply", { fill: fillFor(id), label });
};

/** Fills empty slots with the first candidate that passes the slot's rule; grouping stays the user's pick. */
const seedSlots = (id: IntentId) => {
  if (!wantsGroup(id)) slots.groups = undefined;
  if (slots.agg && !aggsFor(id, streamKind.value).includes(slots.agg)) slots.agg = undefined;
  if (id === "percentile" && !isMetrics.value) slots.measure ??= measureCandidates.value.fit[0];
  if (id === "compareLastWeek") slots.factor ??= DEFAULT_FACTOR;
  if (!wantsValue(id)) return;
  if (isMetrics.value) slots.label ??= categoriesFor(id).fit[0];
  else slots.field ??= categoriesFor(id).fit[0];
};

/** Suggests the largest minority of the quick look-back, so a press never waits for the 24-hour counts. */
const seedValues = async (id: IntentId) => {
  // Which one entity a volume watches is the user's pick, so only its values load.
  if (id === "unusualVolume" && slots.field && !isMetrics.value) {
    void loadFieldValues(valueContext.value, slots.field);
    return;
  }
  if (!wantsValue(id) || slots.values?.length) return;
  if (isMetrics.value && id === "ratio") {
    const picked = errorRateValues(spellingValues.value);
    slots.values = picked.values;
    slots.patterns = picked.patterns;
    seeded.value = [...picked.values];
    alternative.value = undefined;
    return;
  }
  if (isMetrics.value) {
    const value = starterValue(labelValues.value);
    slots.values = value ? [value] : [];
    seeded.value = [...(slots.values ?? [])];
    alternative.value = starterAlternative(labelValues.value);
    return;
  }
  const { field } = slots;
  const { stream } = state;
  if (!field) return;
  // Which one kind of event alerts is the user's pick; any value of ours would be a guess.
  if (id === "anyEvent") {
    void loadFieldValues(valueContext.value, field);
    return;
  }
  void loadFieldValues(valueContext.value, field);
  const { values: recent } = await loadValueCounts(
    { ...valueContext.value, windowUs: QUICK_WINDOW_US },
    field,
  );
  if (state.stream !== stream || slots.field !== field || slots.values?.length) return;
  const value = starterValue(recent);
  slots.values = value ? withCaseVariants([value], recent) : [];
  seeded.value = [...(slots.values ?? [])];
  alternative.value = starterAlternative(recent);
};

/** `restored`: a new stream fills the chip again, which is no press of the user's. */
const choose = async (id: IntentId, restored = false) => {
  // Pressing the chip already applied keeps what the user set; only another chip starts over.
  if (id === props.active && props.applied) {
    if (fieldsUnknown.value && !props.columnsLoading) emit("reload-columns");
    return;
  }
  state.scratch = false;
  if (!restored) {
    analytics.track("alert_intent_applied", { intent: id, stream_type: props.streamType });
    if (!props.active || props.defaultPick) typeAtPick.value = props.howItChecks;
  }
  choosing.value = id;
  const stream = state.stream;
  const outdated = () => choosing.value !== id || state.stream !== stream;
  if (missingFor(id) && !props.columns.length && !props.columnsLoading) {
    emit("reload-columns");
    await nextTick();
  }
  // The chip and its sentence show at once; what the searches suggest fills in after.
  // A metric's fields say whether it is a histogram, which decides the query.
  if (missingFor(id) || props.columnsLoading) {
    emit("pending", { intent: id, label: intentLabel(id) });
    await whenRanked();
  }
  if (outdated()) return;
  seedSlots(id);
  await Promise.all([seedValues(id), ...(id === "ratio" ? siblings.value.map(loadSeries) : [])]);
  if (outdated()) return;
  choosing.value = null;
  apply(id);
};

// A new Alert Type outdates a press still waiting for its slots, unless the press itself set it.
watch(
  () => props.howItChecks,
  (type) => {
    if (choosing.value && intentCheck(choosing.value) !== type) choosing.value = null;
  },
);
// So does leaving the chip, such as a switch to SQL.
watch(
  () => props.active,
  (_, before) => {
    if (choosing.value && before === choosing.value) choosing.value = null;
  },
);
// `needsChoice`: the sentence shows an empty slot, whatever the form still holds from before.
defineExpose({ choose, loadingText, fieldsFailedText, needsChoice });

const reapply = () => props.active && apply(props.active);

// A form that arrives with a filter opens in the builder without a press here.
const scratchPressed = computed(() => (state.scratch || props.builtByHand) && !props.active);
const pickScratch = (tab?: "promql") => {
  choosing.value = null;
  state.scratch = true;
  if (tab !== "promql") return emit("scratch");
  emit(
    "scratch",
    metricPromql(props.streamName, {
      counter: isCounter.value,
      windowMinutes: props.periodMinutes,
    }),
  );
};

// ── Which chip reads as picked, and the one line under the chips ──────────────
type ChipId = IntentId | "scratch" | "promql";
// The Alert Type toggle's selected look; colours only, so picking never resizes a chip.
const SELECTED =
  "bg-toggle-item-active-bg! text-toggle-item-active-text! border-toggle-item-active-border! shadow-xs";
const hovered = ref<ChipId | null>(null);
// Before any pick, the form's default condition (a plain count) reads as Count events.
const picked = computed<ChipId | null>(() => {
  // A metric has no starter that checks each event, so only the builder is left.
  if (!intents.value.length) return "scratch";
  const id: ChipId | null =
    choosing.value ??
    props.active ??
    (scratchPressed.value
      ? read("query_condition.type") === "promql"
        ? "promql"
        : "scratch"
      : null) ??
    (props.plainCount ? "countWhere" : null);
  return id === "scratch" || id === "promql" || (id && intents.value.includes(id)) ? id : null;
});
const helpText = computed(() => {
  const id = hovered.value ?? picked.value;
  if (!id) return "";
  return t(`alerts.intent.${id}.help` as I18nKey);
});

// The form is the source of truth: what step 2 changed in a starter's query reads back here.
const formSlots = computed(() =>
  props.applied && props.active ? slotsFromForm(props.active, read, slots) : {},
);
watch(
  () => JSON.stringify(formSlots.value, (_, v) => (v === undefined ? null : v)),
  () => {
    for (const [key, value] of Object.entries(formSlots.value) as [keyof IntentSlots, never][])
      if (JSON.stringify(slots[key]) !== JSON.stringify(value)) slots[key] = value;
  },
  { immediate: true },
);

const asText = (value: SelectModelValue): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

const setSlot = async (slot: "field" | "measure" | "label" | "agg", value: SelectModelValue) => {
  const next = asText(value);
  slots[slot] = next && next !== NO_GROUP ? next : undefined;
  if (slot === "field" || slot === "label") {
    openedUnfiltered.value = null;
    slots.values = [];
    slots.patterns = [];
    if (props.active) await seedValues(props.active);
  }
  if (isMetrics.value) await Promise.all(siblings.value.map(loadSeries));
  reapply();
};

const setGroups = async (groups: string[]) => {
  slots.groups = groups;
  if (isMetrics.value) await Promise.all(siblings.value.map(loadSeries));
  reapply();
};

// Only a regex the picker made from a typed "5xx" stays a pattern; a value the series carry is matched literally.
const keepPatterns = (added: string[]) => {
  slots.patterns = [...new Set([...(slots.patterns ?? []), ...added])].filter((p) =>
    slots.values?.includes(p),
  );
};

/** A newly picked value brings its case variants, so ERROR also counts error; the form follows on close. */
const setValues = (value: SelectModelValue) => {
  const picked = (Array.isArray(value) ? value : [value]).map(asText).filter(Boolean);
  const previous = slots.values ?? [];
  const added = picked.filter((v) => !previous.includes(v));
  const variants = isMetrics.value ? [] : withCaseVariants(added, fieldValues.value);
  const next = pickedValues(picked, previous, seeded.value);
  slots.values = [...new Set([...next.values, ...variants])];
  const offered = patternOptions.value.map((o) => String(o.value));
  keepPatterns(added.filter((v) => offered.includes(v)));
  seeded.value = next.seeded;
};

const addValue = (value: string) => {
  const typed = value.trim();
  const text = isMetrics.value
    ? labelPattern(
        typed,
        labelValues.value.map((v) => v.value),
      )
    : typed;
  if (!text) return;
  const previous = slots.values ?? [];
  const next = pickedValues([...new Set([...previous, text])], previous, seeded.value);
  slots.values = next.values;
  keepPatterns(text === typed ? [] : [text]);
  seeded.value = next.seeded;
};

const seenValues = computed(() => (isMetrics.value ? labelValues.value : fieldValues.value));
// One label under every spelling the metric's series use, so a value on either reads as seen.
const spellingValues = computed(() => {
  const label = slots.label;
  if (!label) return [];
  const spellings = familyMember(label, series.value[props.streamName] ?? [])?.labels ?? [label];
  return profile.value.filter((p) => spellings.includes(p.label)).flatMap((p) => p.values);
});
const searchedFor = (value: string) =>
  slots.field ? cachedValueCounts(valueContext.value, slots.field, value) : undefined;
const typedValues = computed(() =>
  (slots.values ?? []).filter((v) => v !== "" && !slots.patterns?.includes(v)),
);
const unlistedLabelValues = computed(() =>
  isMetrics.value && slots.label && series.value[props.streamName]
    ? typedValues.value.filter((v) => !spellingValues.value.some((s) => s.value === v))
    : [],
);
// A value the last hour lacks is looked up over the day once, before anything is said about it.
watch(
  () => (unlistedLabelValues.value.length ? props.streamName : ""),
  async (metric) => {
    if (!metric || dayComplete.value[metric] !== undefined) return;
    try {
      const rows = await loadDaySeries(metric);
      series.value = { ...series.value, [metric]: rows };
    } catch {
      dayComplete.value = { ...dayComplete.value, [metric]: false };
    }
  },
);
// Typed values nothing carried in the last 24 hours; a pattern is meant to match broadly, so never one.
const unseenValues = computed(() => {
  const typed = typedValues.value;
  if (!valueSource.value || !typed.length) return [];
  if (isMetrics.value) return dayComplete.value[props.streamName] ? unlistedLabelValues.value : [];
  const day = slots.field ? cachedValueCounts(valueContext.value, slots.field) : undefined;
  if (day?.state !== "ready") return [];
  return typed.filter((v) => {
    if (day.values.some((s) => s.value === v)) return false;
    if (!day.truncated) return true;
    const found = searchedFor(v);
    return found?.state === "ready" && !found.values.some((s) => s.value === v);
  });
});
// The day's top values are capped, so a typed value past them is looked up before it is flagged.
watch(
  () =>
    [
      slots.field,
      slots.field && cachedValueCounts(valueContext.value, slots.field)?.state,
      ...(slots.values ?? []),
    ].join("\n"),
  () => {
    const field = slots.field;
    const day =
      field && !isMetrics.value ? cachedValueCounts(valueContext.value, field) : undefined;
    if (!field || !day?.truncated) return;
    for (const v of slots.values ?? [])
      if (!day.values.some((s) => s.value === v) && !searchedFor(v))
        void loadValueCounts(valueContext.value, field, v);
  },
);
// Shown only while the suggested value still stands, so a user's own pick is never second-guessed.
const swapOffer = computed(() =>
  alternative.value &&
  seeded.value.length > 0 &&
  (slots.values ?? []).every((v) => seeded.value.includes(v))
    ? alternative.value
    : undefined,
);
const swapValue = () => {
  const value = swapOffer.value;
  if (!value) return;
  const was = seeded.value.find((v) => seenValues.value.some((s) => s.value === v));
  slots.values = isMetrics.value ? [value] : withCaseVariants([value], seenValues.value);
  seeded.value = [...(slots.values ?? [])];
  alternative.value = was;
  reapply();
};
const otherSpellings = computed(() =>
  wantsValueSlot.value ? spellingVariants(slots.values ?? [], seenValues.value) : [],
);
const addSpellings = () => {
  slots.values = [...(slots.values ?? []), ...otherSpellings.value];
  seeded.value = [];
  reapply();
};

// A rate window is written into the query, so the query follows a new window.
const setWindow = async (minutes: number | "") => {
  emit("update:period", minutes);
  const readsWindow =
    !!props.active && fillFor(props.active).values["query_condition.type"] === "promql";
  if (!readsWindow || !(Number(minutes) > 0)) return;
  await nextTick();
  reapply();
};

// What is being typed: an empty or zero entry is a number on its way, so it fills nothing.
const factorText = ref<string | null>(null);
const setFactor = (value: unknown) => {
  factorText.value = String(value ?? "");
  const n = Number(value);
  if (!(Number.isFinite(n) && n > 0)) return;
  slots.factor = n;
  reapply();
};
</script>
