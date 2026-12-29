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
  <!-- The Settings shell owns the header, scroll and gutter; the content just flows. -->
  <div class="password-policy">
    <!-- A non-admin of _meta is a designed state: the console has no per-org role to gate the nav entry on. -->
    <OEmptyState
      v-if="forbidden"
      data-test="password-policy-not-admin-empty-state"
      size="block"
      icon="lock"
      :title="t('passwordPolicy.notAdminTitle')"
      :description="t('passwordPolicy.notAdmin')"
      hide-action
    />

    <OEmptyState
      v-else-if="loadError"
      data-test="password-policy-load-error-empty-state"
      size="block"
      icon="error"
      :title="t('passwordPolicy.loadFailedTitle')"
      :description="t('passwordPolicy.loadFailed')"
      :action-label="t('common.retry')"
      @action="loadPolicy"
    />

    <template v-else>
      <!-- Headless: the owner reads the form for the dependent rows, previews and change count. -->
      <OForm id="password-policy-form" :form="form">
        <div
          class="flex flex-col gap-4"
          :data-test="pending ? 'password-policy-loading' : undefined"
        >
          <OFormSection
            variant="plain"
            :title="t('passwordPolicy.complexity')"
            data-field="complexity"
            :description="t('passwordPolicy.complexityDesc')"
          >
            <OSettingRow
              control-at="end"
              name="min_length"
              :loading="pending"
              :label="t('passwordPolicy.minLength')"
              :description="t('passwordPolicy.minLengthDesc')"
              data-test="settings-password-policy-min-length"
            >
              <OFormInput
                name="min_length"
                type="number"
                :min="1"
                :suffix="t('passwordPolicy.unitCharacters')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="max_length"
              :loading="pending"
              :label="t('passwordPolicy.maxLength')"
              :description="t('passwordPolicy.maxLengthDesc')"
              data-test="settings-password-policy-max-length"
            >
              <OFormInput
                name="max_length"
                type="number"
                :min="1"
                :max="128"
                :suffix="t('passwordPolicy.unitCharacters')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="require_uppercase"
              :loading="pending"
              :label="t('passwordPolicy.requireUppercase')"
              :description="t('passwordPolicy.requireUppercaseDesc')"
              data-test="settings-password-policy-require-uppercase"
            >
              <OFormSwitch
                name="require_uppercase"
                off-tone="neutral"
                state-text
                :aria-label="t('passwordPolicy.requireUppercase')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="require_lowercase"
              :loading="pending"
              :label="t('passwordPolicy.requireLowercase')"
              :description="t('passwordPolicy.requireLowercaseDesc')"
              data-test="settings-password-policy-require-lowercase"
            >
              <OFormSwitch
                name="require_lowercase"
                off-tone="neutral"
                state-text
                :aria-label="t('passwordPolicy.requireLowercase')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="require_digit"
              :loading="pending"
              :label="t('passwordPolicy.requireDigit')"
              :description="t('passwordPolicy.requireDigitDesc')"
              data-test="settings-password-policy-require-digit"
            >
              <OFormSwitch
                name="require_digit"
                off-tone="neutral"
                state-text
                :aria-label="t('passwordPolicy.requireDigit')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="require_special"
              :loading="pending"
              :label="t('passwordPolicy.requireSpecial')"
              :description="t('passwordPolicy.requireSpecialDesc')"
              data-test="settings-password-policy-require-special"
            >
              <OFormSwitch
                name="require_special"
                off-tone="neutral"
                state-text
                :aria-label="t('passwordPolicy.requireSpecial')"
              />
            </OSettingRow>
            <OSettingRow
              v-if="values.require_special"
              control-at="end"
              name="special_char_set"
              :loading="pending"
              :label="t('passwordPolicy.specialCharSet')"
              :description="t('passwordPolicy.specialCharSetDesc')"
              data-test="settings-password-policy-special-char-set"
            >
              <OFormInput name="special_char_set" :placeholder="raw('!@#$%^&*()')" />
            </OSettingRow>
          </OFormSection>

          <OFormSection
            variant="plain"
            :title="t('passwordPolicy.rotation')"
            data-field="rotation"
            :description="t('passwordPolicy.rotationDesc')"
          >
            <OSettingRow
              control-at="end"
              name="rotation_days"
              :loading="pending"
              :label="t('passwordPolicy.rotationDays')"
              :description="t('passwordPolicy.rotationDaysDesc')"
              data-test="settings-password-policy-rotation-days"
            >
              <OFormInput
                name="rotation_days"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitDays')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="rotation_warning_days"
              :loading="pending"
              :label="t('passwordPolicy.rotationWarningDays')"
              :description="
                rotationOn
                  ? t('passwordPolicy.rotationWarningDaysDesc')
                  : t('passwordPolicy.rotationWarningDaysOffDesc')
              "
              :disabled="!pending && !rotationOn"
              data-test="settings-password-policy-rotation-warning-days"
            >
              <OFormInput
                name="rotation_warning_days"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitDays')"
                :disabled="!rotationOn"
              />
            </OSettingRow>

            <p
              v-if="rotationOn"
              class="text-text-secondary px-4 py-3 text-xs"
              data-test="settings-password-policy-rotation-preview"
            >
              {{ rotationPreview }}
            </p>
          </OFormSection>

          <OFormSection
            variant="plain"
            :title="t('passwordPolicy.reuse')"
            data-field="reuse"
            :description="t('passwordPolicy.reuseDesc')"
          >
            <OSettingRow
              control-at="end"
              name="history_count"
              :loading="pending"
              :label="t('passwordPolicy.historyCount')"
              :description="t('passwordPolicy.historyCountDesc')"
              data-test="settings-password-policy-history-count"
            >
              <OFormInput
                name="history_count"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitPasswords')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="history_max_retained"
              :loading="pending"
              :label="t('passwordPolicy.historyMaxRetained')"
              :description="t('passwordPolicy.historyMaxRetainedDesc')"
              data-test="settings-password-policy-history-max-retained"
            >
              <OFormInput
                name="history_max_retained"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitPasswords')"
              />
            </OSettingRow>

            <p class="text-text-secondary px-4 py-3 text-xs">
              {{ t("passwordPolicy.reuseExplainer") }}
            </p>
          </OFormSection>

          <OFormSection
            variant="plain"
            :title="t('passwordPolicy.lockout')"
            data-field="lockout"
            :description="t('passwordPolicy.lockoutDesc')"
          >
            <OSettingRow
              control-at="end"
              name="lockout.threshold"
              :loading="pending"
              :label="t('passwordPolicy.lockoutThreshold')"
              :description="t('passwordPolicy.lockoutThresholdDesc')"
              data-test="settings-password-policy-lockout-threshold"
            >
              <OFormInput
                name="lockout.threshold"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitAttempts')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="lockout.start_secs"
              :loading="pending"
              :label="t('passwordPolicy.lockoutStartSecs')"
              :description="t('passwordPolicy.lockoutStartSecsDesc')"
              :disabled="!pending && !lockoutOn"
              data-test="settings-password-policy-lockout-start-secs"
            >
              <OFormInput
                name="lockout.start_secs"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitSeconds')"
                :disabled="!lockoutOn"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="lockout.max_secs"
              :loading="pending"
              :label="t('passwordPolicy.lockoutMaxSecs')"
              :description="t('passwordPolicy.lockoutMaxSecsDesc')"
              :disabled="!pending && !lockoutOn"
              data-test="settings-password-policy-lockout-max-secs"
            >
              <OFormInput
                name="lockout.max_secs"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitSeconds')"
                :disabled="!lockoutOn"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="lockout.bucket_size"
              :loading="pending"
              :label="t('passwordPolicy.lockoutBucketSize')"
              :description="t('passwordPolicy.lockoutBucketSizeDesc')"
              :disabled="!pending && !lockoutOn"
              data-test="settings-password-policy-lockout-bucket-size"
            >
              <OFormInput
                name="lockout.bucket_size"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitAttempts')"
                :disabled="!lockoutOn"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="lockout.backoff"
              :loading="pending"
              :label="t('passwordPolicy.lockoutBackoff')"
              :description="t('passwordPolicy.lockoutBackoffDesc')"
              :disabled="!pending && !lockoutOn"
              data-test="settings-password-policy-lockout-backoff"
            >
              <OFormSelect
                name="lockout.backoff"
                :options="backoffOptions"
                :searchable="false"
                :disabled="!lockoutOn"
              />
            </OSettingRow>

            <p
              v-if="lockoutOn"
              class="text-text-secondary px-4 py-3 text-xs"
              data-test="settings-password-policy-lockout-preview"
            >
              {{ lockoutPreview }}
            </p>
          </OFormSection>

          <OFormSection
            variant="plain"
            :title="t('passwordPolicy.sessionEnforcement')"
            data-field="session_enforcement"
            :description="t('passwordPolicy.sessionEnforcementDesc')"
          >
            <OSettingRow
              control-at="end"
              name="cookie_max_age_secs"
              :loading="pending"
              :label="t('passwordPolicy.cookieMaxAge')"
              :description="
                t('passwordPolicy.cookieMaxAgeDesc', { envVar: raw('ZO_COOKIE_MAX_AGE') })
              "
              data-test="settings-password-policy-cookie-max-age"
            >
              <OFormInput
                name="cookie_max_age_secs"
                type="number"
                :min="0"
                :suffix="t('passwordPolicy.unitSeconds')"
              />
            </OSettingRow>
            <OSettingRow
              control-at="end"
              name="apply_to_root"
              :loading="pending"
              :label="t('passwordPolicy.applyToRoot')"
              :description="t('passwordPolicy.applyToRootDesc')"
              data-test="settings-password-policy-apply-to-root"
            >
              <OFormSwitch
                name="apply_to_root"
                off-tone="neutral"
                state-text
                :aria-label="t('passwordPolicy.applyToRoot')"
                @update:model-value="onApplyToRootChange"
              />
            </OSettingRow>

            <!-- Standing, not one-off: a warning shown once is one the next administrator never sees. -->
            <OBanner
              v-if="values.apply_to_root"
              variant="error-soft"
              icon="warning"
              dense
              class="my-3"
              :content="t('passwordPolicy.rootWarning')"
              data-test="settings-password-policy-root-warning"
            />
          </OFormSection>
        </div>

        <Teleport defer :to="SAVE_BAR_SLOT">
          <OSaveBar
            class="px-page-edge"
            form-id="password-policy-form"
            :loaded="!pending"
            :change-count="changeCount"
            data-test="settings-password-policy-save-bar"
            save-data-test="settings-password-policy-save-btn"
            discard-data-test="settings-password-policy-cancel-btn"
          />
        </Teleport>
      </OForm>

      <!-- Switching apply_to_root back OFF is the safe direction and confirms nothing. -->
      <ODialog
        :open="rootDialogOpen"
        data-test="settings-password-policy-root-dialog"
        size="sm"
        :title="t('passwordPolicy.rootDialogTitle')"
        :secondary-button-label="t('common.cancel')"
        :primary-button-label="t('passwordPolicy.rootDialogConfirm')"
        primary-button-variant="destructive"
        :primary-button-disabled="!rootAcknowledged"
        @update:open="(open: boolean) => !open && cancelApplyToRoot()"
        @click:secondary="cancelApplyToRoot"
        @click:primary="rootDialogOpen = false"
      >
        <div class="flex flex-col gap-4">
          <OBanner
            variant="error"
            icon="warning"
            dense
            :content="t('passwordPolicy.rootWarning')"
          />
          <p class="text-text-body text-sm">{{ t("passwordPolicy.rootDialogMessage") }}</p>
          <OCheckbox
            v-model="rootAcknowledged"
            :label="t('passwordPolicy.rootDialogAck')"
            data-test="settings-password-policy-root-ack"
          />
        </div>
      </ODialog>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";

import { useConfirmDialog } from "@/composables/useConfirmDialog";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import { OEmptyState } from "@/lib/core/EmptyState";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import { discardFormChanges, rebaseSavedValues } from "@/lib/forms/SaveBar/formCounts";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import { SAVE_BAR_SLOT } from "./saveBarSlot";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import passwordPolicy, { type PasswordPolicy } from "@/services/passwordPolicy";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatDate } from "@/utils/date";
import { durationFormatter } from "@/utils/formatters";

import {
  buildPolicyPayload,
  countPolicyChanges,
  INITIAL_POLICY,
  lockoutLadder,
  makePolicySchema,
  POLICY_COUPLED_FIELDS,
  policyDefaults,
  type PolicyForm,
} from "./PasswordPolicy.schema";

const DAY_MS = 86_400_000;

type RejectedResponse = { response?: { status?: number; data?: { message?: string } } };

const responseOf = (error: unknown) => (error as RejectedResponse | undefined)?.response;

const { t, locale } = useI18nTyped();
const store = useStore();
const { confirm } = useConfirmDialog();

// The WHOLE policy as the server returned it: the PUT is a full replacement (see buildPolicyPayload).
const loadedPolicy = ref<PasswordPolicy | null>(null);
const forbidden = ref(false);
const loadError = ref(false);
const rootDialogOpen = ref(false);
const rootAcknowledged = ref(false);

const schema = makePolicySchema(t);
const formDefaults = ref<PolicyForm>(policyDefaults(INITIAL_POLICY));

const form = useOForm<PolicyForm>({
  defaultValues: formDefaults.value,
  schema,
  validateOn: "leave",
  coupled: POLICY_COUPLED_FIELDS,
  onSubmit: (values) => save(values),
});

const values = form.useStore((s: { values: PolicyForm }) => s.values);

const backoffOptions = [
  { label: t("passwordPolicy.backoffExponential"), value: "exponential" },
  { label: t("passwordPolicy.backoffLinear"), value: "linear" },
];

// Until the policy arrives the form holds placeholders, which must not read as saved values.
const pending = computed(() => !loadedPolicy.value);
const rotationOn = computed(() => Number(values.value.rotation_days) > 0);
const lockoutOn = computed(() => Number(values.value.lockout.threshold) > 0);

// Two integers do not communicate a date; the two dates an operator reasons about do.
const rotationPreview = computed(() => {
  const days = Number(values.value.rotation_days);
  const warn = Number(values.value.rotation_warning_days);
  const expires = raw(formatDate(Date.now() + days * DAY_MS, "MMM D, YYYY"));
  if (warn <= 0) return t("passwordPolicy.rotationPreviewNoWarning", { expires });
  const warns = raw(formatDate(Date.now() + (days - warn) * DAY_MS, "MMM D, YYYY"));
  return t("passwordPolicy.rotationPreview", { expires, warns });
});

const lockoutPreview = computed(() => {
  const lockout = values.value.lockout;
  const [first, ...rest] = lockoutLadder(lockout).map((secs) => durationFormatter(secs));
  return t("passwordPolicy.lockoutPreview", {
    threshold: Number(lockout.threshold),
    // 0 reuses the first threshold for every later lockout.
    bucket: Number(lockout.bucket_size) || Number(lockout.threshold),
    first: raw(first),
    rest: raw(new Intl.ListFormat(locale.value, { type: "unit" }).format(rest)),
    max: raw(durationFormatter(Number(lockout.max_secs))),
  });
});

// Counted from the payload, not field state: a special set left behind a switched-off rule is not sent.
const changeCount = computed(() =>
  loadedPolicy.value ? countPolicyChanges(loadedPolicy.value, values.value) : 0,
);

const metaOrg = computed(() => store.state.zoConfig?.meta_org);
const { isMetaOrg } = useIsMetaOrg();

const loadPolicy = async () => {
  forbidden.value = false;
  loadError.value = false;

  try {
    const response = await passwordPolicy.getPolicy(metaOrg.value);
    loadedPolicy.value = response.data;
    formDefaults.value = policyDefaults(response.data);
    form.reset(formDefaults.value);
  } catch (error: unknown) {
    if (responseOf(error)?.status === 403) forbidden.value = true;
    else loadError.value = true;
  }
};

const onApplyToRootChange = (on: unknown) => {
  if (!on) return;
  rootAcknowledged.value = false;
  rootDialogOpen.value = true;
};

// The switch must not stay on behind a dialog the operator dismissed.
const cancelApplyToRoot = () => {
  rootDialogOpen.value = false;
  form.setFieldValue("apply_to_root", false);
};

const save = async (formValues: PolicyForm) => {
  if (!loadedPolicy.value) return;

  // Every save confirms, not only a tightening: the sweep a save triggers cannot be undone.
  const confirmed = await confirm({
    title: t("passwordPolicy.confirmTitle"),
    message: t("passwordPolicy.confirmMessage"),
    confirmLabel: t("settings.saveChanges"),
  });
  if (!confirmed) return;

  try {
    const response = await passwordPolicy.updatePolicy(
      metaOrg.value,
      buildPolicyPayload(loadedPolicy.value, formValues),
    );
    loadedPolicy.value = response.data.policy;
    formDefaults.value = policyDefaults(response.data.policy);
    rebaseSavedValues(form, formDefaults.value, formValues);

    const flagged = response.data.users_flagged ?? 0;
    toast({
      variant: "success",
      message: t("passwordPolicy.saved", { count: flagged }, flagged),
    });
  } catch (error: unknown) {
    toast({
      variant: "error",
      message: raw(responseOf(error)?.data?.message) || t("passwordPolicy.saveFailed"),
    });
  }
};

useLeaveGuard(() => changeCount.value > 0, {
  count: () => changeCount.value,
  onDiscard: () => discardFormChanges(form, formDefaults.value),
});

// A cold load has no org config yet, so the read waits for the meta org instead of hitting another org.
watch(isMetaOrg, (isMeta) => isMeta && loadPolicy(), { immediate: true });
</script>
