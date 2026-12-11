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

<template>
  <div
    class="step-alert-conditions rounded-default bg-surface-overlay border-border-default mx-auto w-full border"
  >
    <!-- Section header -->
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-theme-accent me-2 h-4 w-0.75 shrink-0" />
      <span class="text-compact text-text-heading font-semibold tracking-[0.01em]">{{
        t("alerts.alertSettings.sectionTitle")
      }}</span>
    </div>

    <!-- The AddAlert orchestrator owns the ONE <OForm> and provides
         FORM_CONTEXT_KEY. The OForm* fields below inject that form and bind by
         nested `name=` (trigger_condition.*, destinations, creates_incident); the
         composed schema in AddAlert.schema.ts validates them on save. -->
    <div class="px-3 py-2">
      <div>
        <!-- For Real-Time Alerts -->
        <template v-if="isRealTime === 'true' || isRealTime === 'composite'">
          <!-- Silence Notification (Cooldown) -->
          <div class="mb-4 flex items-start justify-start pb-3 max-md:flex-col max-md:gap-1">
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.silenceNotification") + " *" }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.alertSettings.cooldownTooltip')" side="right" />
            </div>
            <div class="me-2 flex w-fit flex-col gap-1">
              <div class="flex items-center">
                <div class="w-21.75">
                  <OFormInput
                    :aria-label="t('alerts.silenceNotification')"
                    name="trigger_condition.silence"
                    type="number"
                    min="0"
                    data-test="alert-settings-silence-duration-input"
                  >
                    <!-- Message rendered below at pair width — see silenceError. -->
                    <template #error />
                  </OFormInput>
                </div>
                <div
                  class="bg-input-addon-bg text-input-addon-text text-compact flex h-8.5 min-w-22.5 items-center justify-center"
                >
                  {{ t("alerts.minutes") }}
                </div>
              </div>
              <div
                v-if="silenceError"
                class="text-input-error-text text-xs whitespace-nowrap"
                data-test="alert-settings-silence-error"
                role="alert"
              >
                {{ silenceError }}
              </div>
            </div>
          </div>

          <!-- Pending period. Composite only — no per-alert frequency to warn
               against (§2b), so no not-a-multiple hint here, unlike the
               scheduled block below. Same field, label, and tooltip as the
               scheduled version, intentionally no visual distinction — the
               backend stores and evaluates it for composite alerts too
               (handle_composite_alert_trigger). -->
          <div
            v-if="isRealTime === 'composite'"
            class="mb-4 flex items-start justify-start pb-3 max-md:flex-col max-md:gap-1"
          >
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.queryConfig.pendingPeriod") }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.queryConfig.pendingPeriodTooltip')" side="right" />
            </div>
            <div class="me-2 flex w-fit flex-col gap-1">
              <div class="flex items-center gap-2">
                <div class="w-21.75">
                  <OFormInput
                    :aria-label="t('alerts.summary.pendingPeriod')"
                    name="_ui.pendingPeriod"
                    type="number"
                    min="0"
                    data-test="alert-settings-pending-period-input"
                    @update:model-value="onPendingPeriodChange"
                  >
                    <template #error />
                  </OFormInput>
                </div>
                <OSelect
                  :aria-label="
                    t('common.unitFor', { label: t('alerts.queryConfig.pendingPeriod') })
                  "
                  class="max-w-25 min-w-20"
                  :model-value="pendingPeriodUnit"
                  :options="pendingPeriodUnitOptions"
                  labelKey="label"
                  valueKey="value"
                  :searchable="false"
                  data-test="alert-settings-pending-period-unit"
                  @update:model-value="onPendingPeriodUnitChange"
                />
              </div>
              <div
                v-if="pendingPeriodError"
                class="text-input-error-text text-xs whitespace-nowrap"
                data-test="alert-settings-pending-period-error"
                role="alert"
              >
                {{ pendingPeriodError }}
              </div>
            </div>
          </div>

          <!-- Destinations. Deliberately NOT name=-bound: one control writes two
               form fields, so both go up through the parent's setFieldValue via
               the events below. -->
          <AlertDestinationsField
            class="mb-4 pb-4"
            :destinations="destinations"
            :workflows="workflows"
            :destination-options="formattedDestinations"
            :error="destinationsError"
            :notifies-nobody="notifiesNobody"
            :oncall-team="formData?.oncall_team"
            :locked-target-names="formData?._ui?.lockedTargetNames"
            :target-required="destinationRequired"
            show-status
            :placeholder="t('alerts.summary.noDestination')"
            @update:destinations="$emit('update:destinations', $event)"
            @update:workflows="$emit('update:workflows', $event)"
            @refresh="$emit('refresh:destinations')"
          />
        </template>

        <!-- For Scheduled Alerts -->
        <template v-else>
          <!-- Period -->
          <div
            v-if="!isForecastMode"
            ref="periodFieldRef"
            class="me-2 mb-4! flex items-start max-md:flex-col max-md:gap-1"
          >
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.period") + " *" }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.alertSettings.periodTooltip')" side="right" />
            </div>
            <div class="me-2 flex w-fit flex-col gap-1">
              <div class="flex items-center">
                <div class="w-21.75">
                  <OFormInput
                    :aria-label="t('alerts.period')"
                    name="trigger_condition.period"
                    type="number"
                    min="1"
                    :debounce="300"
                    data-test="alert-settings-period-input"
                    @update:model-value="handlePeriodChange"
                  >
                    <!-- Message rendered below at pair width — see periodError. -->
                    <template #error />
                  </OFormInput>
                </div>
                <div
                  class="bg-input-addon-bg text-input-addon-text text-compact flex h-8.5 min-w-22.5 items-center justify-center"
                >
                  {{ t("alerts.minutes") }}
                </div>
              </div>
              <div
                v-if="periodError"
                class="text-input-error-text text-xs whitespace-nowrap"
                data-test="alert-settings-period-error"
                role="alert"
              >
                {{ periodError }}
              </div>
            </div>
          </div>

          <!-- Silence Notification (Cooldown) for Scheduled Alerts -->
          <div
            ref="silenceFieldRef"
            class="me-2 mb-4! flex items-start max-md:flex-col max-md:gap-1"
          >
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.silenceNotification") + " *" }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.alertSettings.cooldownTooltip')" side="right" />
            </div>
            <div class="me-2 flex w-fit flex-col gap-1">
              <div class="flex items-center">
                <div class="w-21.75">
                  <OFormInput
                    :aria-label="t('alerts.silenceNotification')"
                    name="trigger_condition.silence"
                    type="number"
                    min="0"
                    :debounce="300"
                    data-test="alert-settings-silence-duration-input"
                  >
                    <!-- Message rendered below at pair width — see silenceError. -->
                    <template #error />
                  </OFormInput>
                </div>
                <div
                  class="bg-input-addon-bg text-input-addon-text text-compact flex h-8.5 min-w-22.5 items-center justify-center"
                >
                  {{ t("alerts.minutes") }}
                </div>
                <template v-if="silenceLookBackNote">
                  <OIcon
                    name="info"
                    size="sm"
                    class="text-text-secondary ms-2 cursor-pointer"
                    :label="silenceLookBackNote"
                    data-test="alert-settings-silence-lookback-note"
                  />
                  <OTooltip :content="silenceLookBackNote" side="right" />
                </template>
              </div>
              <div
                v-if="silenceError"
                class="text-input-error-text text-xs whitespace-nowrap"
                data-test="alert-settings-silence-error"
                role="alert"
              >
                {{ silenceError }}
              </div>
            </div>
          </div>

          <!-- Pending period for Scheduled Alerts. Moved here from
               QueryConfig.vue's condition section — same field, label, and
               tooltip as the composite version above, plus the
               not-a-multiple-of-Check-every warning (composite has no
               frequency to compare against, so it skips that row). -->
          <div
            ref="pendingPeriodFieldRef"
            class="me-2 mb-4! flex items-start max-md:flex-col max-md:gap-1"
          >
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.queryConfig.pendingPeriod") }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.queryConfig.pendingPeriodTooltip')" side="right" />
            </div>
            <div class="me-2 flex w-fit flex-col gap-1">
              <div class="flex items-center gap-2">
                <div class="w-21.75">
                  <OFormInput
                    :aria-label="t('alerts.summary.pendingPeriod')"
                    name="_ui.pendingPeriod"
                    type="number"
                    min="0"
                    data-test="alert-settings-pending-period-input"
                    @update:model-value="onPendingPeriodChange"
                  >
                    <template #error />
                  </OFormInput>
                </div>
                <OSelect
                  :aria-label="
                    t('common.unitFor', { label: t('alerts.queryConfig.pendingPeriod') })
                  "
                  class="max-w-25 min-w-20"
                  :model-value="pendingPeriodUnit"
                  :options="pendingPeriodUnitOptions"
                  labelKey="label"
                  valueKey="value"
                  :searchable="false"
                  data-test="alert-settings-pending-period-unit"
                  @update:model-value="onPendingPeriodUnitChange"
                />
              </div>
              <div
                v-if="pendingPeriodError"
                class="text-input-error-text text-xs whitespace-nowrap"
                data-test="alert-settings-pending-period-error"
                role="alert"
              >
                {{ pendingPeriodError }}
              </div>
              <div
                v-if="!pendingPeriodError && pendingPeriodWarning"
                class="text-status-warning-text text-xs whitespace-nowrap"
                data-test="alert-settings-pending-period-warning"
                role="alert"
              >
                {{ pendingPeriodWarning }}
              </div>
            </div>
          </div>

          <!-- Destinations. Deliberately NOT name=-bound: one control writes two
               form fields, so both go up through the parent's setFieldValue via
               the events below. The focus manager resolves a component ref via
               $el, so the ref moves onto the field unchanged. -->
          <AlertDestinationsField
            ref="destinationsFieldRef"
            class="me-2 mb-4!"
            :destinations="destinations"
            :workflows="workflows"
            :destination-options="formattedDestinations"
            :error="destinationsError"
            :notifies-nobody="notifiesNobody"
            :oncall-team="formData?.oncall_team"
            :locked-target-names="formData?._ui?.lockedTargetNames"
            :target-required="destinationRequired"
            show-status
            :placeholder="t('alerts.summary.noDestination')"
            @update:destinations="$emit('update:destinations', $event)"
            @update:workflows="$emit('update:workflows', $event)"
            @refresh="$emit('refresh:destinations')"
          />

          <AlertDestinationsField
            class="me-2 mb-4!"
            :destinations="warningDestinations"
            :workflows="[]"
            :destination-options="formattedDestinations"
            :label="t('alerts.alertSettings.warningDestinations')"
            :tooltip="t('alerts.alertSettings.warningDestinationsTooltip')"
            :supports-workflows="false"
            data-test-prefix="warning-"
            @update:destinations="$emit('update:warningDestinations', $event)"
            @refresh="$emit('refresh:destinations')"
          />
        </template>

        <!-- Creates Incident toggle — all alert types, enterprise/cloud with Incidents on -->
        <div v-if="incidentsEnabled" class="mb-4! flex items-start max-md:gap-3">
          <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
            {{ t("alerts.alertSettings.createsIncident") }}
            <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
            <OTooltip :content="t('alerts.alertSettings.createsIncidentTooltip')" side="right" />
          </div>
          <OFormSwitch
            name="creates_incident"
            :aria-label="t('alerts.alertSettings.createsIncident')"
            data-test="alert-creates-incident-toggle"
          />
        </div>

        <div
          v-if="incidentsEnabled && formData?.creates_incident"
          ref="incidentTitleFieldRef"
          class="mb-4! flex items-start max-md:gap-3"
        >
          <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
            {{ t("alerts.alertSettings.incidentTitleTemplate") }}
            <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
            <OTooltip
              :content="t('alerts.alertSettings.incidentTitleTemplateTooltip')"
              side="right"
            />
          </div>
          <div class="flex w-100 flex-col gap-1 max-md:w-full">
            <OFormInput
              name="incident_title_template"
              :placeholder="t('alerts.alertSettings.incidentTitleTemplatePlaceholder')"
              :debounce="300"
              data-test="alert-incident-title-template-input"
            />
            <div
              v-if="incidentTitlePreview.length"
              class="text-xs break-words"
              data-test="alert-incident-title-preview"
            >
              <span class="text-text-secondary me-1"
                >{{ t("alerts.alertSettings.incidentTitlePreview") }}:</span
              ><template v-for="(s, i) in incidentTitlePreview" :key="i"
                ><span :class="segmentClass(s.kind)">{{ s.text }}</span></template
              >
            </div>
            <div v-if="incidentTitlePreview.length" class="text-text-secondary text-xs">
              {{ t("alerts.alertSettings.incidentTitlePreviewHint") }}
            </div>
          </div>
        </div>

        <!-- Scheduled only: realtime, composite and anomaly alerts keep no episode, so neither field can act. -->
        <template v-if="isRealTime === 'false'">
          <div class="mb-4! flex items-start max-md:gap-3">
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.alertSettings.notifyOnRecovery") }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip
                :content="
                  notifiesNobody
                    ? t('alerts.alertSettings.notifyOnRecoveryNeedsDestination')
                    : t('alerts.alertSettings.notifyOnRecoveryTooltip')
                "
                side="right"
              />
            </div>
            <div class="flex flex-col gap-1">
              <!-- A recovery closes what a firing delivered; with no target nothing is
                   delivered, so it cannot be turned on. It can still be turned off. -->
              <OFormSwitch
                name="notify_on_recovery"
                :aria-label="t('alerts.alertSettings.notifyOnRecovery')"
                :disabled="notifiesNobody && !formData?.notify_on_recovery"
                data-test="alert-notify-on-recovery-toggle"
              />
              <template v-if="formData?.notify_on_recovery && !notifiesNobody">
                <div
                  v-for="row in recoveryPlan"
                  :key="row.name"
                  class="text-text-secondary text-xs"
                  :data-test="`alert-notify-on-recovery-plan-${row.name}`"
                >
                  {{ row.name }} — {{ row.action }}
                </div>
                <div
                  v-if="hasChatRecovery"
                  class="text-text-secondary text-xs"
                  data-test="alert-notify-on-recovery-hint"
                >
                  {{ t("alerts.alertSettings.notifyOnRecoveryTemplateHint") }}
                </div>
              </template>
            </div>
          </div>

          <AlertDestinationsField
            v-if="formData?.notify_on_recovery && !notifiesNobody"
            class="me-2 mb-4!"
            :destinations="recoveryDestinations"
            :workflows="[]"
            :destination-options="formattedDestinations"
            :label="t('alerts.alertSettings.recoveryDestinations')"
            :tooltip="t('alerts.alertSettings.recoveryDestinationsTooltip')"
            :supports-workflows="false"
            @update:destinations="$emit('update:recoveryDestinations', $event)"
            @refresh="$emit('refresh:destinations')"
          />

          <!-- The hold delays on-call and incident closure too, not only the message. -->
          <div
            ref="keepFiringForFieldRef"
            class="mb-4! flex items-start max-md:flex-col max-md:gap-1"
          >
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.alertSettings.keepFiringFor") }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.alertSettings.keepFiringForTooltip')" side="right" />
            </div>
            <div class="flex items-center">
              <div class="w-21.75">
                <OFormInput
                  :aria-label="t('alerts.alertSettings.keepFiringFor')"
                  name="keep_firing_for"
                  type="number"
                  min="0"
                  :debounce="300"
                  data-test="alert-settings-keep-firing-for-input"
                />
              </div>
              <div
                class="bg-input-addon-bg text-input-addon-text text-compact flex h-8.5 min-w-22.5 items-center justify-center"
              >
                {{ t("alerts.seconds") }}
              </div>
            </div>
          </div>

          <div v-if="repeatSuppressionAvailable" class="mb-4! flex items-start max-md:gap-3">
            <div class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto">
              {{ t("alerts.alertSettings.suppressRepeats") }}
              <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
              <OTooltip :content="t('alerts.alertSettings.suppressRepeatsTooltip')" side="right" />
            </div>
            <OFormSwitch
              name="suppress_repeats"
              :aria-label="t('alerts.alertSettings.suppressRepeats')"
              data-test="alert-suppress-repeats-toggle"
            />
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, inject, ref, type PropType } from "vue";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { useStore } from "vuex";
import config from "@/aws-exports";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import AlertDestinationsField from "@/components/alerts/AlertDestinationsField.vue";
import { hasDeliveryTarget } from "@/utils/alerts/deliveryTarget";
import { usePrebuiltDestinations } from "@/composables/usePrebuiltDestinations";
import { renderTemplate, segmentClass } from "@/composables/alerts/useTemplatePreview";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { firstFieldError } from "@/lib/forms/Form/fieldError";
import { convertMinutesToCron, getCronIntervalDifferenceInSeconds } from "@/utils/zincutils";

interface LookBackSchedule {
  frequency?: number | string;
  frequency_type?: string;
  cron?: string;
  silence?: number | string;
}

export default defineComponent({
  name: "Step3AlertConditions",
  components: {
    OFormInput,
    OFormSwitch,
    OSelect,
    OTooltip,
    OIcon,
    AlertDestinationsField,
  },
  props: {
    formData: {
      type: Object as PropType<any>,
      required: true,
    },
    isRealTime: {
      type: String,
      default: "false",
    },
    // Passed by the parent but not consumed here (kept to avoid attr fallthrough).
    columns: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    isAggregationEnabled: {
      type: Boolean,
      default: false,
    },
    destinations: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // Enterprise-only: workflow ids linked to this alert. Read-view off the ONE
    // form (AddAlert passes `formData.workflows`); writes go back up through
    // `update:workflows` → the parent's setFieldValue, never mutated here.
    workflows: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // The parent refuses to save without a target (an AutoObserve draft), so the hint must not call it optional.
    destinationRequired: {
      type: Boolean,
      default: false,
    },
    // A saved alert's schedule is the user's, so the look back window never rewrites it.
    beingUpdated: {
      type: Boolean,
      default: false,
    },
    formattedDestinations: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // The org's destination OBJECTS (`destinations` above holds only the
    // selected names). Read-only here — the recovery list needs each selected
    // destination's platform, which lives on the object.
    destinationObjects: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // Empty = the recovery follows the firing's destinations.
    recoveryDestinations: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // Empty = warning-level sends use the firing's destinations.
    warningDestinations: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
  },
  emits: [
    "update:trigger",
    "update:aggregation",
    "update:isAggregationEnabled",
    "update:destinations",
    "update:recoveryDestinations",
    "update:warningDestinations",
    "refresh:destinations",
    "update:workflows",
    "update:promqlCondition",
  ],
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const store = useStore();

    // Same gate as the Incidents menu: enterprise/cloud build AND the backend
    // /config flag. `=== true` keeps it hidden while /config is still loading.
    const incidentsEnabled = computed(
      () =>
        (config.isEnterprise === "true" || config.isCloud === "true") &&
        store.state.zoConfig?.incidents_enabled === true,
    );
    // The backend honours the switch only in enterprise builds.
    const repeatSuppressionAvailable = config.isEnterprise === "true" || config.isCloud === "true";

    // Field refs consumed by the parent's AlertFocusManager (registered off the
    // step ref). Scheduled-only.
    const periodFieldRef = ref<any>(null);
    const silenceFieldRef = ref<any>(null);
    const destinationsFieldRef = ref<any>(null);
    const pendingPeriodFieldRef = ref<any>(null);
    const keepFiringForFieldRef = ref<HTMLElement | null>(null);
    const incidentTitleFieldRef = ref<HTMLElement | null>(null);

    // Period / silence are composite "number + Minutes addon" fields: a 5.4rem
    // OFormInput glued to a unit block. OFormInput renders its message INSIDE
    // that narrow width, wrapping it into a ragged column and growing the field,
    // which pushes the addon out of line. Empty #error slot suppresses the inline
    // text (the field keeps its red border) and we render the message in a
    // full-width sibling below the pair. Reads the same R3-timed field errors
    // OFormInput would have surfaced — single source of truth, wider display.
    const form: any = inject(FORM_CONTEXT_KEY, null);
    const fieldError = (path: string) =>
      form
        ? form.useStore((s: any) => firstFieldError(s.fieldMeta?.[path]?.errors ?? []))
        : computed(() => undefined);
    const periodError = fieldError("trigger_condition.period");
    const silenceError = fieldError("trigger_condition.silence");
    // AlertDestinationsField is not an OForm* wrapper, so it cannot render its own schema error.
    const destinationsError = fieldError("destinations");
    const notifiesNobody = computed(
      () =>
        !hasDeliveryTarget({
          destinations: props.destinations,
          workflows: props.workflows,
          oncall_team: props.formData?.oncall_team,
        }),
    );
    const pendingPeriodError = fieldError("_ui.pendingPeriod");
    // Forecast mode fixes the period and reads its own history window, so a period field would only compete with it.
    const isForecastMode = form
      ? form.useStore((s: any) => !!s.values?._ui?.forecast)
      : computed(() => false);

    // General field get/set — same shape as QueryConfig's `fv`/`setFV`: a
    // reactive snapshot registers the dependency, the synchronous
    // `getFieldValue` read stays fresh (same-tick read-after-write).
    const formValuesSnapshot: any = form?.useStore?.((s: any) => s.values);
    const fv = (name: string): any => {
      void formValuesSnapshot?.value;
      return form?.getFieldValue?.(name);
    };
    const setFV = (name: string, value: any): void => {
      form?.setFieldValue?.(name, value);
    };

    // Pending period — TWO values, same split as QueryConfig's Check every:
    //   • pendingPeriodUnit + `_ui.pendingPeriod` → the DISPLAY unit/value.
    //   • `pending_period_sec` (misnomer kept for wire compatibility) → the
    //     STORED value, ALWAYS MINUTES, same convention frequency uses. Only
    //     alertPayload.ts's existing ×60 conversion ever turns it into real
    //     seconds, so keeping it minutes here means that conversion — and the
    //     composite hand-built payload's own ×60 — need no changes.
    // Initial unit mirrors useAlertForm's `pendingPeriodDisplay`: independently
    // derived from props here (not shared code), matching how QueryConfig's
    // `frequencyMode` and useAlertForm's `frequencyDisplay` stay independent.
    const initialPendingPeriodRaw = Number(props.formData?.pending_period_sec ?? 0);
    const initialPendingPeriodUnit: "minutes" | "hours" =
      initialPendingPeriodRaw >= 60 && initialPendingPeriodRaw % 60 === 0 ? "hours" : "minutes";
    const pendingPeriodUnit = ref<"minutes" | "hours">(initialPendingPeriodUnit);

    const pendingPeriodUnitOptions = computed(() => [
      { label: t("common.minutes"), value: "minutes" },
      { label: t("common.hours"), value: "hours" },
    ]);

    /** Bridge DISPLAY → STORED MINUTES. The single writer of
     *  `pending_period_sec` in this component. */
    const setStoredPendingPeriod = (display: number | null): void => {
      const mins =
        display == null || Number.isNaN(display)
          ? 0
          : pendingPeriodUnit.value === "hours"
            ? display * 60
            : display;
      setFV("pending_period_sec", mins);
    };

    const onPendingPeriodChange = (value: any) => {
      const parsed = value === "" || value === null || value === undefined ? null : Number(value);
      setStoredPendingPeriod(parsed);
    };

    const onPendingPeriodUnitChange = (modelValue: SelectModelValue) => {
      const unit = typeof modelValue === "string" ? modelValue : "";
      const prevUnit = pendingPeriodUnit.value;
      pendingPeriodUnit.value = unit as "minutes" | "hours";
      if (unit === prevUnit) return;

      const currentDisplay = Number(fv("_ui.pendingPeriod")) || 0;
      if (unit === "hours" && prevUnit === "minutes") {
        const hrs = currentDisplay / 60;
        setFV("_ui.pendingPeriod", hrs);
        setStoredPendingPeriod(hrs);
      } else if (unit === "minutes" && prevUnit === "hours") {
        const mins = currentDisplay * 60;
        setFV("_ui.pendingPeriod", mins);
        setStoredPendingPeriod(mins);
      }
    };

    // Not-a-multiple-of-Check-every hint, moved here from QueryConfig.vue.
    // Purely presentational — never blocks save, the backend doesn't enforce
    // this relationship either (a non-multiple value just rounds up to the
    // next evaluation). Scheduled-only: composite has no per-alert frequency
    // to compare against (§2b), so it returns "" unconditionally.
    const pendingPeriodWarning = computed<string>(() => {
      if (props.isRealTime !== "false") return "";
      const pendingMinutes = Number(fv("pending_period_sec"));
      if (!Number.isFinite(pendingMinutes) || pendingMinutes <= 0) return "";

      const frequencyType = fv("trigger_condition.frequency_type");
      let freqMinutes: number;
      if (frequencyType === "cron") {
        const cronExpression = fv("trigger_condition.cron");
        if (!cronExpression) return "";
        try {
          freqMinutes = getCronIntervalDifferenceInSeconds(cronExpression) / 60;
        } catch {
          return "";
        }
      } else {
        freqMinutes = Number(fv("trigger_condition.frequency"));
      }
      if (!Number.isFinite(freqMinutes) || freqMinutes <= 0) return "";

      // Float-safe "is a multiple of" — see QueryConfig's original comment:
      // a cron interval can be fractional minutes, where exact `%` comparisons
      // can miss by floating-point dust at either edge of the wrap.
      const remainder = pendingMinutes % freqMinutes;
      const EPSILON = 1e-6;
      if (remainder < EPSILON || freqMinutes - remainder < EPSILON) return "";
      return t("alerts.validation.pendingPeriodNotMultiple", {
        minutes: Math.round(freqMinutes * 100) / 100,
      });
    });

    // ── Workflows (enterprise/cloud only) ────────────────────────────────────
    const getBrowserTimezone = (): string => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      } catch {
        return "UTC";
      }
    };

    // Kept across a cleared field, so retyping the period does not cut Check every and Cooldown loose.
    let previousPeriod: number | null = null;
    // Check every that kept its value only because the period fell below the org minimum; it still follows.
    let heldFrequency: number | null = null;

    // AddAlert writes the emitted trigger into the one form. The field's own binding writes the
    // period only after this listener, so the emit carries the new period and the form still holds the old.
    const handlePeriodChange = (val: unknown) => {
      const periodValue = Number(val);
      // Spread the FRESH form value, not `props.formData.trigger_condition`.
      // The prop is a `form.useStore` read-view that only refreshes on the next
      // render, and the parent's @update:trigger handler is a WHOLE-OBJECT
      // `setFieldValue("trigger_condition", …)` — so spreading the stale prop
      // round-trips a pre-write snapshot and silently clobbers any field written
      // earlier in the same tick.
      const currentTrigger =
        form?.getFieldValue?.("trigger_condition") ?? props.formData.trigger_condition;
      const nextTrigger: Record<string, any> = {
        ...currentTrigger,
        period: val,
      };
      if (Number(currentTrigger?.period) > 0) previousPeriod = Number(currentTrigger.period);
      if (periodValue && periodValue > 0) {
        if (!nextTrigger.timezone) nextTrigger.timezone = getBrowserTimezone();
        if (!props.beingUpdated) followPeriod(currentTrigger, nextTrigger, periodValue);
      }
      emit("update:trigger", nextTrigger);
    };

    // A field that still equals the old period is taken to follow it, even if the user typed that value.
    const followPeriod = (
      current: LookBackSchedule | undefined,
      next: LookBackSchedule,
      period: number,
    ) => {
      const follows = (value: unknown) =>
        previousPeriod !== null && Number(value) === previousPeriod;
      const minFrequency = Math.ceil(store.state?.zoConfig?.min_auto_refresh_interval / 60) || 10;
      const matched: { frequency?: number; silence?: number } = {};
      const frequencyFollows =
        follows(current?.frequency) ||
        (heldFrequency !== null && Number(current?.frequency) === heldFrequency);
      heldFrequency = null;
      if (current?.frequency_type !== "cron" && frequencyFollows) {
        if (period >= minFrequency) {
          next.frequency = period;
          matched.frequency = period;
        } else heldFrequency = Number(current?.frequency);
        next.cron = convertMinutesToCron(period);
      }
      if (follows(current?.silence)) {
        next.silence = period;
        matched.silence = period;
      }
      setFV("_ui.matchedLookBack", matched);
    };

    // The note stays while the field still holds the value the look back window gave it.
    const silenceLookBackNote = computed(() => {
      const matched = fv("_ui.matchedLookBack")?.silence;
      return matched !== undefined && Number(fv("trigger_condition.silence")) === matched
        ? t("alerts.alertSettings.matchesLookBack", { value: matched })
        : "";
    });

    // ── Recovery ────────────────────────────────────────────────────────────
    // Platform destinations are resolved by the server itself (it closes the
    // incident/alert it opened); everything else gets an ordinary rendered
    // message, so only those still depend on the user's template.
    const { detectPrebuiltType } = usePrebuiltDestinations();
    const platformRecoveryKeys: Record<string, I18nKey> = {
      pagerduty: "alerts.alertSettings.recoveryResolvesIncident",
      opsgenie: "alerts.alertSettings.recoveryClosesAlert",
      servicenow: "alerts.alertSettings.recoveryResolvesIncident",
    };

    const platformOf = (destination: any): string => detectPrebuiltType(destination) ?? "";

    const platformKeyFor = (name: any): string | undefined => {
      const destination = props.destinationObjects.find((d: any) => d?.name === name);
      return destination ? platformRecoveryKeys[platformOf(destination)] : undefined;
    };

    const isJira = (name: any): boolean => {
      const destination = props.destinationObjects.find((d: any) => d?.name === name);
      return !!destination && platformOf(destination) === "jira";
    };

    // Jira keeps one ticket per alert, so its recovery is a comment there, not a new message.
    const messageKeyFor = (name: any): I18nKey =>
      isJira(name)
        ? "alerts.alertSettings.recoveryJiraComment"
        : "alerts.alertSettings.recoveryChatMessage";

    // Ticket closes always go to the firing's own destinations; only the message can be
    // redirected, so an override lists both halves rather than replacing the first.
    const recoveryPlan = computed(() => {
      const redirected = props.recoveryDestinations.length > 0;
      const rows = props.destinations
        .filter((name: any) => !redirected || platformKeyFor(name))
        .map((name: any) => {
          const platformKey = platformKeyFor(name);
          return {
            name: String(name),
            isPlatform: !!platformKey || isJira(name),
            action: t(platformKey ?? messageKeyFor(name)),
          };
        });
      if (!redirected) return rows;
      return rows.concat(
        props.recoveryDestinations.map((name: any) => ({
          name: String(name),
          isPlatform: isJira(name),
          action: t(messageKeyFor(name)),
        })),
      );
    });
    const hasChatRecovery = computed(() => recoveryPlan.value.some((row) => !row.isPlatform));

    // Row and group-by values exist only at fire time, so their placeholders stay as chips.
    const incidentTitlePreview = computed(() => {
      const template = props.formData?.incident_title_template?.trim();
      if (!template) return [];
      const live: Record<string, string> = {};
      for (const attr of props.formData?.context_attributes ?? []) {
        if (attr?.key) live[attr.key] = String(attr.value ?? "");
      }
      const alertFields: Record<string, unknown> = {
        alert_name: props.formData?.name,
        stream_name: props.formData?.stream_name,
        stream_type: props.formData?.stream_type,
        org_name: store.state.selectedOrganization?.label,
      };
      for (const [key, value] of Object.entries(alertFields)) {
        if (value) live[key] = String(value);
      }
      const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const sample = {
        alert_time: now,
        alert_trigger_time_str: now,
        alert_start_time: now,
        alert_end_time: now,
      };
      return renderTemplate(template, { live, sample });
    });

    return {
      incidentTitlePreview,
      segmentClass,
      recoveryPlan,
      hasChatRecovery,
      t,
      store,
      incidentsEnabled,
      repeatSuppressionAvailable,
      handlePeriodChange,
      silenceLookBackNote,
      // Field refs for the parent focus manager
      periodFieldRef,
      silenceFieldRef,
      destinationsFieldRef,
      pendingPeriodFieldRef,
      keepFiringForFieldRef,
      incidentTitleFieldRef,
      periodError,
      isForecastMode,
      silenceError,
      destinationsError,
      notifiesNobody,
      pendingPeriodError,
      pendingPeriodWarning,
      pendingPeriodUnit,
      pendingPeriodUnitOptions,
      onPendingPeriodChange,
      onPendingPeriodUnitChange,
    };
  },
});
</script>
