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
  <div class="flex flex-col gap-4" data-test="autobot-settings-page">
    <OInlineNotice
      v-if="!page.aiEnabled.value"
      variant="warning"
      :text="t('assistant.settings.offInDeployment')"
      data-test="autobot-settings-off-in-deployment"
    />
    <OEmptyState
      v-if="state === 'forbidden'"
      preset="no-access"
      size="block"
      hide-action
      :title="t('assistant.settings.forbidden')"
      data-test="autobot-settings-forbidden"
    />
    <OEmptyState
      v-else-if="state === 'error'"
      preset="load-error"
      size="block"
      data-test="autobot-settings-error"
      @action="refresh"
    />
    <OBanner
      v-else-if="unsupported"
      variant="info"
      :content="t('assistant.settings.unsupported')"
      data-test="autobot-settings-unsupported"
    />
    <OForm v-else id="autobot-settings-form" :form="form">
      <div class="flex flex-col gap-4">
        <OFormSection
          variant="plain"
          :title="t('assistant.settings.policy.title')"
          :description="t('assistant.settings.policy.description')"
          data-test="autobot-settings-policy-section"
        >
          <OSettingRow
            control-at="end"
            name="permission_tier"
            :loading="loading"
            :label="t('assistant.settings.policy.tier')"
            :description="locks.policy ? t('assistant.settings.policy.tierNeedsAgent') : tierLine"
            :disabled="!loading && locks.policy"
            data-test="autobot-settings-tier-row"
          >
            <OFormSelect
              name="permission_tier"
              :options="tierOptions"
              :searchable="false"
              :disabled="locks.policy"
              :aria-label="t('assistant.settings.policy.tier')"
              data-test="autobot-settings-tier"
            />
          </OSettingRow>
          <OSettingRow
            control-at="end"
            name="org_sharing"
            :loading="loading"
            :label="t('assistant.settings.policy.orgSharing')"
            :description="t('assistant.settings.policy.orgSharingLine')"
            data-test="autobot-settings-org-sharing-row"
          >
            <OFormSwitch
              name="org_sharing"
              off-tone="neutral"
              state-text
              :aria-label="t('assistant.settings.policy.orgSharing')"
              data-test="autobot-settings-org-sharing"
            />
          </OSettingRow>
          <OSettingRow
            control-at="end"
            name="public_sharing"
            :loading="loading"
            :label="t('assistant.settings.policy.publicSharing')"
            :description="
              locks.publicLinks
                ? t('assistant.settings.policy.publicSharingDeploymentOff')
                : t('assistant.settings.policy.publicSharingLine')
            "
            :disabled="!loading && locks.publicLinks"
            data-test="autobot-settings-public-sharing-row"
          >
            <OSwitch
              v-if="locks.publicLinks"
              :model-value="false"
              disabled
              off-tone="neutral"
              state-text
              :aria-label="t('assistant.settings.policy.publicSharing')"
              data-test="autobot-settings-public-sharing"
            />
            <OFormSwitch
              v-else
              name="public_sharing"
              off-tone="neutral"
              state-text
              :aria-label="t('assistant.settings.policy.publicSharing')"
              data-test="autobot-settings-public-sharing"
            />
          </OSettingRow>
        </OFormSection>

        <OFormSection
          variant="plain"
          :title="t('assistant.settings.data.title')"
          :description="t('assistant.settings.data.description')"
          :info="about"
          data-test="autobot-settings-data-section"
        >
          <OSettingRow
            control-at="end"
            name="data_sharing_level"
            :loading="loading"
            :label="t('assistant.settings.data.level')"
            :description="
              locks.policy ? t('assistant.settings.data.notice') : selectedLevel.description
            "
            :disabled="!loading && locks.policy"
            data-test="autobot-settings-data-level-row"
          >
            <OFormSelect
              name="data_sharing_level"
              :options="levelOptions"
              :searchable="false"
              :disabled="locks.policy"
              :aria-label="t('assistant.settings.data.level')"
              data-test="autobot-settings-data-level"
            >
              <template #trigger>{{ selectedLevel.label }}</template>
              <OSelectItem
                v-for="option in levelOptions"
                :key="option.value"
                :label="option.label"
                :value="option.value"
              >
                <span class="block font-medium">{{ option.label }}</span>
                <span class="text-text-secondary block text-xs">{{ option.description }}</span>
              </OSelectItem>
            </OFormSelect>
          </OSettingRow>
        </OFormSection>
      </div>

      <Teleport defer :to="SAVE_BAR_SLOT">
        <OSaveBar
          class="px-page-edge"
          form-id="autobot-settings-form"
          :loaded="!loading"
          data-test="autobot-settings-save-bar"
        />
      </Teleport>
    </OForm>
  </div>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";

import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import {
  discardFormChanges,
  rebaseSavedValues,
  useFormCounts,
} from "@/lib/forms/SaveBar/formCounts";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSelectItem from "@/lib/forms/Select/OSelectItem.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import { capabilitiesQuery } from "@/services/assistant.queries";
import {
  parseCapabilityStatus,
  type DataSharingLevel,
  type PermissionTier,
} from "@/services/assistant_settings";
import {
  assistantSettingsQuery,
  updateAssistantSettingsMutation,
} from "@/services/assistant_settings.queries";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";

import {
  autobotSettingsSchema,
  autobotSettingsUpdate,
  autobotSettingsValues,
  type AutobotSettingsLocks,
  type AutobotSettingsValues,
} from "./AutobotSettings.schema";
import { readStateOf, useAssistantSettingsPage } from "./assistant/useAssistantSettingsPage";
import { SAVE_BAR_SLOT } from "./saveBarSlot";

const TIERS: { value: PermissionTier; labelKey: I18nKey; lineKey: I18nKey }[] = [
  {
    value: "read",
    labelKey: "assistant.settings.policy.tierRead",
    lineKey: "assistant.settings.policy.tierReadLine",
  },
  {
    value: "propose",
    labelKey: "assistant.settings.policy.tierPropose",
    lineKey: "assistant.settings.policy.tierProposeLine",
  },
  {
    value: "act_with_approval",
    labelKey: "assistant.settings.policy.tierAct",
    lineKey: "assistant.settings.policy.tierActLine",
  },
];

const LEVELS: { value: DataSharingLevel; labelKey: I18nKey; lineKey: I18nKey }[] = [
  {
    value: "schema",
    labelKey: "assistant.settings.data.levelStructureOnly",
    lineKey: "assistant.settings.data.levelSchemaLine",
  },
  {
    value: "aggregates",
    labelKey: "assistant.settings.data.levelStructureAndSummaries",
    lineKey: "assistant.settings.data.levelAggregatesLine",
  },
  {
    value: "raw",
    labelKey: "assistant.settings.data.levelRawDefault",
    lineKey: "assistant.settings.data.levelRawLine",
  },
];

const { t } = useI18nTyped();
const page = useAssistantSettingsPage();
const { confirm } = useConfirmDialog();

const settings = useQuery(computed(() => assistantSettingsQuery(page.org.value)));
const capabilities = useQuery(
  computed(() => capabilitiesQuery(page.org.value, page.aiEnabled.value)),
);
const update = useMutation(() => updateAssistantSettingsMutation(page.org.value));

const state = computed(() => readStateOf(settings));
const loading = computed(() => state.value === "loading");
const unsupported = computed(() => state.value === "ready" && !settings.data.value);
const caps = computed(() => parseCapabilityStatus(capabilities.data.value));
// Only an agent that enforces the org policy honours a tier or data level other than the defaults.
const locks = computed<AutobotSettingsLocks>(() => ({
  policy: caps.value?.policyEnforced !== true,
  publicLinks: !page.publicLinksAllowed.value,
}));

const tierOptions = computed(() => TIERS.map((x) => ({ label: t(x.labelKey), value: x.value })));
const levelOptions = computed(() =>
  LEVELS.map(({ labelKey, lineKey, value }) => ({
    label: t(labelKey),
    description: t(lineKey),
    value,
  })),
);

const about = computed(() => {
  const provider = caps.value?.provider;
  const redaction = caps.value?.redactionApplied === true;
  if (provider && redaction)
    return t("assistant.settings.data.aboutProviderRedaction", { provider: raw(provider) });
  if (provider) return t("assistant.settings.data.aboutProvider", { provider: raw(provider) });
  return redaction ? t("assistant.settings.data.aboutRedaction") : undefined;
});

const defaults = computed(() => autobotSettingsValues(settings.data.value, locks.value));
// What the form last loaded or saved; a save sends only what differs from it.
const baseline = ref<AutobotSettingsValues>(defaults.value);

const form = useOForm<AutobotSettingsValues>({
  defaultValues: defaults.value,
  schema: autobotSettingsSchema,
  onSubmit: save,
});
const values = form.useStore((s: { values: AutobotSettingsValues }) => s.values);
const { changes } = useFormCounts(form);

const tierLine = computed(() =>
  t(TIERS.find((x) => x.value === values.value.permission_tier)?.lineKey ?? TIERS[2].lineKey),
);
const selectedLevel = computed(
  () =>
    levelOptions.value.find(({ value }) => value === values.value.data_sharing_level) ??
    levelOptions.value[2],
);

// A refetch replaces only values the admin has not started editing; an org switch always does.
watch(defaults, (next) => {
  if (changes.value === 0) resetTo(next);
});
watch(page.org, () => resetTo(defaults.value));

useLeaveGuard(() => changes.value > 0, {
  count: () => changes.value,
  onDiscard: () => discardFormChanges(form, baseline.value),
});

function resetTo(next: AutobotSettingsValues) {
  baseline.value = next;
  form.reset(next);
}

function refresh() {
  return Promise.all([settings.refetch(), capabilities.refetch()]);
}

async function save(submitted: AutobotSettingsValues) {
  const current = settings.data.value;
  if (!current) return;
  const org = page.org.value;
  const changed = autobotSettingsUpdate(submitted, baseline.value, locks.value);
  if (Object.keys(changed).length === 0) return;
  const links = current.public_link_count ?? 0;
  if (changed.public_sharing === false && links > 0 && !(await confirmPublicOff(links))) return;
  // The org that opened the form is the one written, even if the header switched meanwhile.
  if (org !== page.org.value) return;
  try {
    await update.mutateAsync(changed);
  } catch {
    return;
  }
  baseline.value = submitted;
  rebaseSavedValues(form, submitted, submitted);
  toast({ variant: "success", message: t("assistant.settings.saved") });
}

function confirmPublicOff(count: number): Promise<boolean> {
  return confirm({
    title: t("assistant.settings.policy.publicOff.title"),
    message: t("assistant.settings.policy.publicOff.message", { count }, count),
    confirmLabel: t("assistant.settings.policy.publicOff.confirm"),
    confirmVariant: "destructive",
    focusCancel: true,
  });
}
</script>
