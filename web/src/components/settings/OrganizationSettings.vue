<template>
  <div>
    <OForm id="organization-settings-form" :form="form">
      <OFormSection
        variant="plain"
        :title="t('settings.organizationSettings.sectionTitle')"
        :description="t('settings.organizationSettings.sectionDescription')"
        data-test="organization-settings-section"
      >
        <OSettingRow
          control-at="end"
          name="traceIdFieldName"
          error-data-test="settings-org-trace-id-input-error"
          :label="t('settings.traceIdFieldName')"
          :description="t('settings.organizationSettings.traceIdHelp')"
          :loading="!settingsLoaded"
          data-test="add-role-rolename-input-btn"
        >
          <OFormInput
            data-test="settings-org-trace-id-input"
            name="traceIdFieldName"
            required
            :aria-label="t('settings.traceIdFieldName')"
          />
        </OSettingRow>

        <OSettingRow
          control-at="end"
          name="spanIdFieldName"
          error-data-test="settings-org-span-id-input-error"
          :label="t('settings.spanIdFieldName')"
          :description="t('settings.organizationSettings.spanIdHelp')"
          :loading="!settingsLoaded"
          data-test="add-role-rolename-input-btn"
        >
          <OFormInput
            data-test="settings-org-span-id-input"
            name="spanIdFieldName"
            required
            :aria-label="t('settings.spanIdFieldName')"
          />
        </OSettingRow>

        <OSettingRow
          v-if="config.isCloud !== 'true'"
          control-at="end"
          name="toggleIngestionLogs"
          :label="t('settings.toggleIngestionLogsLabel')"
          :description="t('settings.organizationSettings.ingestionLogsHelp')"
          :loading="!settingsLoaded"
          data-test="add-toggle-ingestion"
        >
          <OFormSwitch
            data-test="add-toggle-ingestion-btn"
            name="toggleIngestionLogs"
            off-tone="neutral"
            state-text
            :aria-label="t('settings.toggleIngestionLogsLabel')"
          />
        </OSettingRow>

        <OSettingRow
          control-at="end"
          name="usageStreamEnabled"
          :label="t('settings.usageStreamEnabledLabel')"
          :description="t('settings.organizationSettings.usageStreamHelp', { org: orgName })"
          :loading="!settingsLoaded"
          data-test="add-toggle-usage-stream"
        >
          <OFormSwitch
            data-test="add-toggle-usage-stream-btn"
            name="usageStreamEnabled"
            off-tone="neutral"
            state-text
            :aria-label="t('settings.usageStreamEnabledLabel')"
          />
        </OSettingRow>

        <OSettingRow
          v-if="showRedInsights"
          control-at="end"
          name="redInsightsEnabled"
          :label="t('settings.redInsightsEnabledLabel')"
          :description="t('settings.redInsightsEnabledHelp')"
          :loading="!settingsLoaded"
          data-test="settings-red-insights"
        >
          <OFormSwitch
            data-test="settings-red-insights-btn"
            name="redInsightsEnabled"
            off-tone="neutral"
            state-text
            :aria-label="t('settings.redInsightsEnabledLabel')"
          />
        </OSettingRow>

        <OSettingRow
          v-if="showRedInsights"
          control-at="end"
          name="aiRcaThreadToolOutput"
          :label="t('settings.aiRcaThreadToolOutputLabel')"
          :description="t('settings.aiRcaThreadToolOutputHelp')"
          :loading="!settingsLoaded"
          data-test="settings-ai-rca-thread-tool-output"
        >
          <OFormSwitch
            data-test="settings-ai-rca-thread-tool-output-btn"
            name="aiRcaThreadToolOutput"
            off-tone="neutral"
            state-text
            :aria-label="t('settings.aiRcaThreadToolOutputLabel')"
          />
        </OSettingRow>
      </OFormSection>

      <DataRetentionDefaults
        v-if="showDataRetentionDefaults"
        class="mt-4"
        :form="form"
        :loading="!settingsLoaded"
      />

      <AutoObserveModeSection v-if="showAutoObserveMode" class="mt-4" :save-error="aoSaveError" />

      <template v-if="store.state.zoConfig?.enable_cross_linking">
        <OSeparator class="mt-6 mb-4" />
        <CrossLinkManager
          v-model="crossLinks"
          :title="t('crossLinks.orgConfigTitle')"
          :subtitle="t('crossLinks.orgConfigSubtitle')"
        />
      </template>

      <Teleport defer :to="SAVE_BAR_SLOT">
        <OSaveBar
          class="px-page-edge"
          form-id="organization-settings-form"
          :change-count="changes"
          :loaded="settingsLoaded"
          data-test="organization-settings-save-bar"
          save-data-test="add-alert-submit-btn"
          @discard="discardUnheldEdits"
        />
      </Teleport>
    </OForm>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { orgSettingsQuery, updateOrgSettingsMutation } from "@/services/organizations.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { useStore } from "vuex";
import CrossLinkManager from "@/components/cross-linking/CrossLinkManager.vue";
import DataRetentionDefaults from "@/components/settings/DataRetentionDefaults.vue";
import AutoObserveModeSection from "@/components/settings/AutoObserveModeSection.vue";
import { isAutoObserveEnabled } from "@/components/autoobserve/autoObserveGate";
import type { AutoObserveMode } from "@/services/autoobserve";
import { autoobserveModeQuery, setAutoobserveModeMutation } from "@/services/autoobserve.queries";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import {
  discardFormChanges,
  rebaseSavedValues,
  useFormCounts,
} from "@/lib/forms/SaveBar/formCounts";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import config from "@/aws-exports";
import { toast } from "@/lib/feedback/Toast/useToast";
import analytics from "@/services/product_analytics";
import {
  makeOrganizationSettingsSchema,
  type OrganizationSettingsForm,
} from "./OrganizationSettings.schema";
import {
  retentionRowChanges,
  toRetentionFormValues,
  toRetentionPayload,
} from "./DataRetentionDefaults.schema";
import { SAVE_BAR_SLOT } from "./saveBarSlot";

const { t } = useI18nTyped();

const store = useStore();
const orgId = useOrgId();
const queryClient = useQueryClient();
const updateOrgSettings = useMutation(() => updateOrgSettingsMutation(orgId.value));

const organizationSettingsSchema = makeOrganizationSettingsSchema(t);

const showRedInsights = config.isEnterprise == "true";
const showDataRetentionDefaults = config.isEnterprise == "true";

const showAutoObserve = computed(() =>
  isAutoObserveEnabled(config.isEnterprise, store.state?.zoConfig),
);
const aoQuery = useQuery(() => ({
  ...autoobserveModeQuery(orgId.value),
  enabled: showAutoObserve.value,
}));
// A server without the mode route answers null, which hides the section.
const showAutoObserveMode = computed(() => showAutoObserve.value && aoQuery.data.value !== null);
const setAoMode = useMutation(() => setAutoobserveModeMutation(orgId.value));
// The read a mode edit was made on: its revision makes a save over a newer change answer stale.
const aoBase = ref<{ mode: AutoObserveMode; revision: number } | null>(null);
const aoSaveError = ref<I18nText | null>(null);

const savedSettings = computed(() => store.state?.organizationData?.organizationSettings);
const settingsLoaded = computed(() => !!savedSettings.value);
const orgName = computed(() => store.state?.selectedOrganization?.label ?? "");

// The fallbacks only fill the form's shape; rows stay `loading` until the saved values exist.
const organizationSettingsDefaults = computed((): OrganizationSettingsForm => {
  const s = savedSettings.value;
  return {
    traceIdFieldName: s?.trace_id_field_name ?? "",
    spanIdFieldName: s?.span_id_field_name ?? "",
    toggleIngestionLogs: s?.toggle_ingestion_logs ?? false,
    usageStreamEnabled: s?.usage_stream_enabled ?? false,
    redInsightsEnabled: s?.red_insights_enabled ?? false,
    aiRcaThreadToolOutput: s?.ai_rca_thread_tool_output ?? false,
    ...toRetentionFormValues(s?.data_retention),
    aoMode: aoBase.value?.mode ?? "auto",
  };
});

const form = useOForm<OrganizationSettingsForm>({
  defaultValues: organizationSettingsDefaults.value,
  schema: organizationSettingsSchema,
  validateOn: "leave",
  onSubmit: (value) => saveOrgSettings(value),
});

// CrossLinkManager is a composite with no OForm* wrapper, so it is held here and merged at submit.
const savedCrossLinks = computed(() => savedSettings.value?.cross_links || []);
const crossLinks = ref(savedCrossLinks.value);
const formDirty = computed(
  () => JSON.stringify(crossLinks.value) !== JSON.stringify(savedCrossLinks.value),
);

// A stream-type row registers several fields; the bar counts one change per stream type instead.
const isRetentionRowField = (name: string) => name === "types" || name.startsWith("types[");
const fieldsWithoutRetentionRows = {
  get options() {
    return form.options;
  },
  useStore: <R,>(selector: (_state: any) => R) =>
    form.useStore((s: any) =>
      selector({
        ...s,
        fieldMeta: Object.fromEntries(
          Object.entries(s.fieldMeta).filter(([name]) => !isRetentionRowField(name)),
        ),
      }),
    ),
};
const { changes: changedScalars } = useFormCounts(fieldsWithoutRetentionRows);
const changedRetentionRows = form.useStore((s: any) =>
  retentionRowChanges(s.values.types, form.options.defaultValues?.types),
);
const changedFields = computed(() => changedScalars.value + changedRetentionRows.value);
const changes = computed(() => changedFields.value + (formDirty.value ? 1 : 0));

const retentionEdited = (value: OrganizationSettingsForm) =>
  changedRetentionRows.value > 0 ||
  String(value.default ?? "") !== String(form.options.defaultValues?.default ?? "");

function discardCrossLinks() {
  crossLinks.value = savedCrossLinks.value;
}

function discardUnheldEdits() {
  discardCrossLinks();
  aoSaveError.value = null;
  adoptLatestAoMode();
}

useLeaveGuard(() => changes.value > 0, {
  count: () => changes.value,
  onDiscard: () => {
    discardFormChanges(form);
    discardUnheldEdits();
  },
});

// The bar's count reads the defaults untracked, so writing the value makes it compare again.
function setSavedAoMode(mode: AutoObserveMode, value: unknown = mode) {
  const saved = { ...(form.options.defaultValues as OrganizationSettingsForm), aoMode: mode };
  form.update({ ...form.options, defaultValues: saved });
  form.setFieldValue("aoMode", value as AutoObserveMode, { dontUpdateMeta: true });
}

// The mode watcher skips a view that lands under an edit, so a Discard adopts the latest one.
function adoptLatestAoMode() {
  const fresh = aoQuery.data.value;
  if (!fresh) return;
  aoBase.value = { mode: fresh.mode, revision: fresh.revision };
  setSavedAoMode(fresh.mode);
}

watch(orgId, () => {
  aoBase.value = null;
  aoSaveError.value = null;
});

watch(
  () => aoQuery.data.value,
  (fresh) => {
    if (!fresh) return;
    const base = aoBase.value;
    const edited = !!base && form.state.values.aoMode !== base.mode;
    // A mode saved elsewhere under an unsaved edit keeps the old revision, so Save answers stale.
    if (edited && fresh.mode !== base.mode) return;
    aoBase.value = { mode: fresh.mode, revision: fresh.revision };
    if (!edited) setSavedAoMode(fresh.mode);
  },
  { immediate: true },
);

// Saved values that arrive or change under the page replace only what the user has not edited.
watch(organizationSettingsDefaults, (saved) => {
  if (changedFields.value === 0) form.reset(saved);
});

watch(savedCrossLinks, (saved, previous) => {
  if (JSON.stringify(crossLinks.value) === JSON.stringify(previous)) crossLinks.value = saved;
});

// True when the mode is saved; a failure stays on the section's row and leaves the edit unsaved.
async function saveAoMode(mode: AutoObserveMode, revision: number): Promise<boolean> {
  const org = orgId.value;
  aoSaveError.value = null;
  try {
    const view = await setAoMode.mutateAsync({ mode, revision });
    if (orgId.value !== org) return true;
    aoBase.value = { mode: view.mode, revision: view.revision };
    setSavedAoMode(view.mode, form.state.values.aoMode);
    analytics.track("autoobserve_mode_saved", { mode: view.mode });
    return true;
  } catch (e: any) {
    if (orgId.value !== org) return false;
    if (isStaleModeSave(e)) return adoptModeSavedElsewhere(mode, org);
    aoSaveError.value = raw(e?.response?.data?.message) || t("settings.autoobserveMode.saveFailed");
    return false;
  }
}

// A deployment with AutoObserve off also answers 409, but with its own `error` code.
const isStaleModeSave = (e: any) =>
  e?.response?.status === 409 && e?.response?.data?.error !== "autoobserve_unavailable";

// Rebases the edit on the newer mode so the next Save sends its revision instead of failing again.
async function adoptModeSavedElsewhere(mode: AutoObserveMode, org: string): Promise<boolean> {
  const { data: fresh, error } = await aoQuery.refetch();
  if (orgId.value !== org) return false;
  if (error || !fresh) {
    aoSaveError.value = t("settings.autoobserveMode.saveFailed");
    return false;
  }
  aoBase.value = { mode: fresh.mode, revision: fresh.revision };
  setSavedAoMode(fresh.mode, mode);
  if (fresh.mode === mode) return true;
  aoSaveError.value = t("settings.autoobserveMode.changedElsewhere", {
    mode: t(`settings.autoobserveMode.modes.${fresh.mode}.label`),
  });
  return false;
}

const saveOrgSettings = async (value: OrganizationSettingsForm) => {
  const org = orgId.value;
  const base = aoBase.value;
  const aoMode = value.aoMode as AutoObserveMode | undefined;
  const aoChanged = showAutoObserveMode.value && !!base && !!aoMode && aoMode !== base.mode;
  if (!aoChanged) return saveGeneralSettings(value);
  const othersChanged = changes.value > 1;
  const aoSaved = await saveAoMode(aoMode, base.revision);
  // The settings write follows the selected org, so after a switch these values have nowhere to go.
  if (orgId.value !== org) return;
  if (othersChanged) {
    // A stale save has already adopted the newer mode as the saved one.
    const savedMode = aoBase.value?.mode ?? base.mode;
    await saveGeneralSettings(value, aoSaved ? value : { ...value, aoMode: savedMode });
    // The rebase put the saved mode back; a failed mode write keeps the edit as a change.
    if (!aoSaved && form.state.values.aoMode === savedMode) {
      form.setFieldValue("aoMode", aoMode);
    }
  } else if (aoSaved) {
    toast({ message: t("settings.organizationSettings.settingsUpdated"), variant: "success" });
  }
};

const saveGeneralSettings = async (
  value: OrganizationSettingsForm,
  saved: OrganizationSettingsForm = value,
) => {
  const savedOrg = store.state?.selectedOrganization?.identifier;
  // Held as sent: links edited while the request is pending are not saved yet.
  const sentCrossLinks = crossLinks.value;
  try {
    const payload: any = {
      trace_id_field_name: value.traceIdFieldName,
      span_id_field_name: value.spanIdFieldName,
      toggle_ingestion_logs: value.toggleIngestionLogs,
      cross_links: sentCrossLinks,
      usage_stream_enabled: value.usageStreamEnabled,
    };

    // A hidden enterprise-only field must not overwrite the stored one.
    if (showRedInsights) {
      payload.red_insights_enabled = value.redInsightsEnabled;
      payload.ai_rca_thread_tool_output = value.aiRcaThreadToolOutput;
    }
    // The backend replaces retention as a whole, so it is sent only when edited: an unread value must not wipe it.
    if (showDataRetentionDefaults && retentionEdited(value)) {
      payload.data_retention = toRetentionPayload(value);
    }

    const crossLinksChanged = formDirty.value;

    await updateOrgSettings.mutateAsync(payload);
    if (crossLinksChanged) analytics.track("cross_link_saved", { scope: "org" });
    // Only the server knows the resolved days; a failed re-read must not report the save as failed.
    const fresh: any =
      showDataRetentionDefaults && savedOrg
        ? await queryClient.fetchQuery(orgSettingsQuery(savedOrg)).catch(() => null)
        : null;
    // The store holds only the selected organization: a save that outlives a switch has nowhere to land.
    if (store.state?.selectedOrganization?.identifier !== savedOrg) return;

    const updatedSettings: any = {
      ...store.state?.organizationData?.organizationSettings,
      trace_id_field_name: value.traceIdFieldName,
      span_id_field_name: value.spanIdFieldName,
      toggle_ingestion_logs: value.toggleIngestionLogs,
      cross_links: sentCrossLinks,
      usage_stream_enabled: value.usageStreamEnabled,
      ...(showRedInsights
        ? {
            red_insights_enabled: value.redInsightsEnabled,
            ai_rca_thread_tool_output: value.aiRcaThreadToolOutput,
          }
        : {}),
    };
    if (showDataRetentionDefaults) {
      updatedSettings.data_retention =
        fresh?.data?.data_retention ?? payload.data_retention ?? updatedSettings.data_retention;
      if (fresh) updatedSettings.resolved_data_retention = fresh.resolved_data_retention;
    }

    store.dispatch("setOrganizationSettings", updatedSettings);
    rebaseSavedValues(form, saved, value);

    toast({
      message: t("settings.organizationSettings.settingsUpdated"),
      variant: "success",
    });
  } catch (e: any) {
    toast({
      message:
        raw(e?.response?.data?.message) ||
        raw(e?.message) ||
        t("settings.organizationSettings.settingsSaveError"),
      variant: "error",
    });
  }
};

// Exposed for unit tests that exercise the submit handler directly.
defineExpose({
  crossLinks,
  formDirty,
  saveOrgSettings,
  organizationSettingsSchema,
  organizationSettingsDefaults,
});
</script>
