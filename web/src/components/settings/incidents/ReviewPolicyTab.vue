<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OEmptyState
    v-if="loadFailed"
    :title="t(denied ? 'settings.incidents.settingsDenied' : 'settings.incidents.policy.loadError')"
    size="compact"
  >
    <template v-if="!denied" #actions>
      <OButton variant="outline" size="sm" @click="reload">{{
        t("alerts.incidents.v2.retry")
      }}</OButton>
    </template>
  </OEmptyState>
  <p v-else-if="loading" role="status" class="text-text-secondary text-sm">
    {{ t("settings.incidents.loading") }}
  </p>
  <OForm v-else :id="formId" :form="form" class="@container flex max-w-245 flex-col">
    <OSettingRow
      :label="t('settings.incidents.policy.requiredReviews')"
      :description="t('settings.incidents.policy.requiredReviewsHelp')"
    >
      <OFormCheckboxGroup
        name="requiredSeverities"
        :disabled="locked"
        :aria-label="t('settings.incidents.policy.requiredReviews')"
        orientation="horizontal"
      >
        <OCheckbox
          v-for="value in severities"
          :key="value"
          :value="value"
          :aria-label="t('settings.incidents.policy.requiresReview', { severity: value })"
        >
          <template #label><OTag type="incidentPriority" :value="value" size="sm" /></template>
        </OCheckbox>
      </OFormCheckboxGroup>
      <p class="text-text-secondary mt-2 text-sm">
        {{ t("settings.incidents.policy.optionalDraft") }}
      </p>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.due')"
      :description="t('settings.incidents.policy.dueHelp')"
    >
      <div class="flex flex-wrap items-start gap-2">
        <OFormInput
          name="dueDays"
          class="w-28"
          inputmode="numeric"
          :aria-label="t('settings.incidents.policy.dueAfter')"
          :disabled="locked"
        />
        <span class="text-text-secondary py-2 text-sm">{{
          t("settings.incidents.policy.businessDays", { zone })
        }}</span>
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.approvers')"
      :description="t('settings.incidents.policy.approversHelp')"
    >
      <div class="flex flex-col gap-3">
        <OFormInput
          name="approvers"
          :aria-label="t('settings.incidents.policy.approvers')"
          :placeholder="t('settings.incidents.policy.addPeople')"
          :disabled="locked"
        />
        <OSwitch
          :model-value="true"
          :label="t('settings.incidents.policy.approvalPublishes')"
          disabled
        />
        <OFormInput
          name="recipients"
          :label="t('settings.incidents.policy.recipients')"
          :help-text="t('settings.incidents.policy.recipientsHelp')"
          :disabled="locked"
        />
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.reviewContent')"
      :description="t('settings.incidents.policy.reviewContentHelp')"
    >
      <div class="flex flex-col gap-3">
        <OFormSwitch
          name="customerStatement"
          :label="t('settings.incidents.policy.customerStatement')"
          :disabled="locked"
        />
        <OSwitch :model-value="true" :label="t('settings.incidents.policy.warnCause')" disabled />
        <OSwitch :model-value="true" :label="t('settings.incidents.policy.doneProof')" disabled />
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.closeWhenRecoveryHolds')"
      :description="t('settings.incidents.policy.closeWhenRecoveryHoldsHelp')"
    >
      <div class="flex max-w-[min(32rem,65cqw)] flex-col gap-3 max-md:max-w-lg">
        <div class="flex flex-col gap-1">
          <OFormSwitch
            name="autoResolve"
            :label="t('settings.incidents.policy.closeAfterRecordedFix')"
            :aria-describedby="`${formId}-recorded-fix-help`"
            off-tone="neutral"
            :disabled="locked"
          />
          <p :id="`${formId}-recorded-fix-help`" class="text-text-secondary text-xs">
            {{ t("settings.incidents.policy.closeAfterRecordedFixHelp") }}
          </p>
        </div>
        <div class="flex flex-col gap-1">
          <OFormSwitch
            name="autoResolveAgentFixes"
            :label="t('settings.incidents.policy.closeAfterAutoResolveFix')"
            :aria-describedby="`${formId}-autoresolve-fix-help`"
            off-tone="neutral"
            :disabled="locked"
          />
          <div :id="`${formId}-autoresolve-fix-help`" class="text-text-secondary space-y-1 text-xs">
            <p>{{ t("settings.incidents.policy.closeAfterAutoResolveFixHelp") }}</p>
            <p class="flex items-start gap-1.5">
              <OIcon name="edit-note" size="xs" class="mt-0.5" />
              <span>{{ t("settings.incidents.policy.autoResolveCauseReview") }}</span>
            </p>
          </div>
        </div>
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.autoResolveOnIncidents')"
      :description="t('settings.incidents.policy.autoResolveOnIncidentsHelp')"
    >
      <div class="flex max-w-[min(32rem,65cqw)] flex-col gap-3 max-md:max-w-lg">
        <div class="flex flex-col gap-1">
          <OFormSwitch
            name="replanOnRelapse"
            :label="t('settings.incidents.policy.replanOnRelapse')"
            :aria-describedby="`${formId}-replan-help`"
            off-tone="neutral"
            :disabled="locked"
          />
          <p :id="`${formId}-replan-help`" class="text-text-secondary text-xs">
            {{ t("settings.incidents.policy.replanOnRelapseHelp") }}
          </p>
        </div>
        <div class="flex flex-col gap-1">
          <OFormSwitch
            name="approveInIncidentChannel"
            :label="t('settings.incidents.policy.approveInIncidentChannel')"
            :aria-describedby="`${formId}-channel-approval-help`"
            off-tone="neutral"
            :disabled="locked"
          />
          <p :id="`${formId}-channel-approval-help`" class="text-text-secondary text-xs">
            {{ t("settings.incidents.policy.approveInIncidentChannelHelp") }}
          </p>
        </div>
        <p class="text-text-secondary flex items-start gap-1.5 text-xs">
          <OIcon name="info-outline" size="xs" class="mt-0.5" />
          <i18n-t
            keypath="settings.incidents.policy.autoResolveManagement"
            scope="global"
            tag="span"
          >
            <template #destination>
              <router-link
                v-if="canOpenAutoResolve"
                :to="{ name: 'autoresolve', query: { org_identifier: org } }"
                class="text-text-link-hover underline hover:no-underline"
              >
                {{ t("settings.incidents.policy.autoResolveDestination") }}
              </router-link>
              <template v-else>{{
                t("settings.incidents.policy.autoResolveDestination")
              }}</template>
            </template>
          </i18n-t>
        </p>
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.recoveryCheckDefaults')"
      :description="t('settings.incidents.policy.recoveryCheckDefaultsHelp')"
    >
      <div class="flex max-w-[min(32rem,65cqw)] flex-col gap-3 max-md:max-w-lg">
        <OFormInput
          name="passWindowMultiplier"
          :label="t('settings.incidents.policy.passWindow')"
          :help-text="t('settings.incidents.policy.passWindowHelp')"
          inputmode="numeric"
          :disabled="locked"
        />
        <OFormInput
          name="monitoringMinutes"
          :label="t('settings.incidents.policy.monitoring')"
          :help-text="t('settings.incidents.policy.monitoringHelp')"
          inputmode="decimal"
          :disabled="locked"
        />
        <OFormSwitch
          name="perScope"
          :label="t('settings.incidents.policy.perScope')"
          :disabled="locked"
        />
        <p class="text-text-secondary text-xs">
          {{ t("settings.incidents.policy.autoResolveAlertConditions") }}
        </p>
      </div>
    </OSettingRow>
    <OSettingRow
      :label="t('settings.incidents.policy.stakeholderUpdates')"
      :description="t('settings.incidents.policy.stakeholderUpdatesHelp')"
    >
      <OFormInput
        name="updateInterval"
        :label="t('settings.incidents.policy.reminderAfter')"
        :help-text="t('settings.incidents.policy.reminderHelp')"
        inputmode="numeric"
        :disabled="locked"
      />
    </OSettingRow>
    <p v-if="error" role="alert" class="text-badge-error-soft-text pt-3 text-sm">{{ error }}</p>
    <p v-if="saved" role="status" class="text-text-secondary pt-3 text-sm">
      {{ t("settings.incidents.policy.saved") }}
    </p>
    <Teleport v-if="!readOnly" defer :to="`#${actionId}`">
      <OButton variant="outline" size="sm-action" :disabled="locked" @click="reset">
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        type="submit"
        :form="formId"
        :loading="submitting"
      >
        {{ t("common.save") }}
      </OButton>
    </Teleport>
  </OForm>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OFormCheckboxGroup from "@/lib/forms/Checkbox/OFormCheckboxGroup.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import {
  incidentAutoResolveAtHeldQuery,
  saveIncidentAutoResolveAtHeldMutation,
} from "@/services/incidentsSettings.queries";
import { incidentSettingsQuery, updateIncidentSettingsMutation } from "@/services/incidentSettings";
import analytics from "@/services/product_analytics";
import type { IncidentSettings } from "@/ts/interfaces/incidentFields";
import { useI18nTyped } from "@/types/i18n";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import { policyEmails, reviewPolicySchema, type ReviewPolicyForm } from "./ReviewPolicyTab.schema";

const props = defineProps<{ org: string; readOnly: boolean; actionId: string }>();
const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const canOpenAutoResolve = computed(
  () => router.hasRoute("autoresolve") && store.state.zoConfig?.autoresolve_enabled !== false,
);
const formId = useId();
const timezone = computed(() => incidentZone(store.state.timezone));
const zone = computed(
  () => incidentZoneLabel(DateTime.now().setZone(timezone.value), t) ?? timezone.value,
);
const severities = ["P1", "P2", "P3", "P4"] as const;
const query = useQuery(() => incidentSettingsQuery(props.org));
const autoResolve = useQuery(() => incidentAutoResolveAtHeldQuery(props.org));
const save = useMutation(() => updateIncidentSettingsMutation(props.org));
const saveAutoResolve = useMutation(() => saveIncidentAutoResolveAtHeldMutation(props.org));
const loading = computed(() => query.isPending.value || autoResolve.isPending.value);
const loadFailed = computed(() => query.isError.value || autoResolve.isError.value);
const denied = computed(() => {
  const failure = query.error.value;
  return props.readOnly && isAxiosError(failure) && failure.response?.status === 403;
});
const error = ref<string>();
const saved = ref(false);
type PolicySettings = Pick<
  IncidentSettings,
  | "recovery_defaults"
  | "review_policy"
  | "approvers"
  | "recipients"
  | "update_interval_min"
  | "auto_resolve_autoresolve_fixes"
  | "autoresolve_replan_on_relapse"
  | "autoresolve_approve_in_incident_channel"
>;

let baseline = settingValues(formValues());
let baselineAutoResolve = false;
const form = useOForm<ReviewPolicyForm>({
  defaultValues: formValues(),
  schema: reviewPolicySchema(t),
  onSubmit: submit,
});
const submitting = form.useStore((state) => state.isSubmitting);
const locked = computed(() => props.readOnly || submitting.value);

watch(
  () => query.isSuccess.value && autoResolve.isSuccess.value,
  (ready) => {
    if (ready) reset();
  },
  { immediate: true },
);

function formValues(): ReviewPolicyForm {
  const data = query.data.value;
  const policy = data?.review_policy;
  const recovery = data?.recovery_defaults;
  return {
    requiredSeverities: policy?.required_severities ?? ["P1", "P2"],
    dueDays: String(policy?.due_business_days ?? 5),
    approvers: data?.approvers?.join(", ") ?? "",
    recipients: data?.recipients?.join(", ") ?? "",
    customerStatement: policy?.customer_statement ?? true,
    autoResolve: autoResolve.data.value ?? false,
    autoResolveAgentFixes: data?.auto_resolve_autoresolve_fixes ?? false,
    replanOnRelapse: data?.autoresolve_replan_on_relapse ?? true,
    approveInIncidentChannel: data?.autoresolve_approve_in_incident_channel ?? true,
    passWindowMultiplier: String(recovery?.pass_window_multiplier ?? 2),
    monitoringMinutes: String(recovery ? recovery.soak_min_secs / 60 : 15),
    perScope: recovery?.per_scope ?? true,
    updateInterval: String(data?.update_interval_min ?? 30),
  };
}

function settingValues(value: ReviewPolicyForm): PolicySettings {
  return {
    recovery_defaults: {
      pass_window_multiplier: Number(value.passWindowMultiplier),
      soak_min_secs: Math.round(Number(value.monitoringMinutes) * 60),
      per_scope: value.perScope,
    },
    review_policy: {
      required_severities: severities.filter((priority) =>
        value.requiredSeverities.includes(priority),
      ),
      due_business_days: Number(value.dueDays),
      customer_statement: value.customerStatement,
    },
    approvers: policyEmails(value.approvers),
    recipients: policyEmails(value.recipients),
    update_interval_min: Number(value.updateInterval),
    auto_resolve_autoresolve_fixes: value.autoResolveAgentFixes,
    autoresolve_replan_on_relapse: value.replanOnRelapse,
    autoresolve_approve_in_incident_channel: value.approveInIncidentChannel,
  };
}

function reload() {
  if (query.isError.value) void query.refetch();
  if (autoResolve.isError.value) void autoResolve.refetch();
}

function reset() {
  const values = formValues();
  baseline = settingValues(values);
  baselineAutoResolve = values.autoResolve;
  form.reset(values);
  error.value = undefined;
  saved.value = false;
}

async function submit(value: ReviewPolicyForm) {
  if (props.readOnly) return;
  error.value = undefined;
  saved.value = false;
  const next = settingValues(value);
  const legacy = query.data.value?.review_policy.leadership_recipients;
  const keys: (keyof PolicySettings)[] = [
    "recovery_defaults",
    "review_policy",
    "approvers",
    "recipients",
    "update_interval_min",
    "auto_resolve_autoresolve_fixes",
    "autoresolve_replan_on_relapse",
    "autoresolve_approve_in_incident_channel",
  ];
  const patch: Partial<PolicySettings> = {};
  for (const key of keys) {
    if (JSON.stringify(baseline[key]) !== JSON.stringify(next[key])) {
      Object.assign(patch, { [key]: next[key] });
    }
  }
  if (patch.review_policy && legacy) patch.review_policy.leadership_recipients = legacy;
  let applied = false;
  try {
    if (Object.keys(patch).length) {
      await save.mutateAsync(patch);
      baseline = settingValues(value);
      applied = true;
    }
    if (baselineAutoResolve !== value.autoResolve) {
      await saveAutoResolve.mutateAsync(value.autoResolve);
      baselineAutoResolve = value.autoResolve;
      applied = true;
    }
    if (applied) analytics.track("incident_settings_saved");
    saved.value = true;
  } catch (failure) {
    const badRecovery =
      isAxiosError(failure) &&
      failure.response?.data?.message === "Recovery defaults exceed deployment bounds";
    error.value = badRecovery
      ? t("settings.incidents.policy.recoveryBounds")
      : applied
        ? t("settings.incidents.policy.partialSave")
        : t("settings.incidents.policy.saveError");
  }
}
</script>
