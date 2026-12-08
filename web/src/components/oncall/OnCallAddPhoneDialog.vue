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
  <ODialog
    v-model:open="open"
    size="sm"
    :title="t('oncall.addPhoneTitle')"
    :primary-button-label="primaryLabel"
    :primary-button-disabled="step === 'approve' && matchNumber === null"
    :primary-button-loading="approving || creating"
    :secondary-button-label="secondaryLabel"
    primary-button-data-test="oncall-add-phone-primary"
    data-test="oncall-add-phone-dialog"
    @click:primary="onPrimary"
    @click:secondary="open = false"
  >
    <div class="flex flex-col items-center gap-3 text-center" data-test="oncall-add-phone-body">
      <OSpinner v-if="creating" size="md" />

      <OText v-else-if="createError" variant="body" role="alert" data-test="oncall-add-phone-error">
        {{ createError }}
      </OText>

      <template v-else-if="step === 'qr'">
        <img
          v-if="qrSrc"
          :src="qrSrc"
          :alt="t('oncall.addPhoneQrAlt')"
          class="rounded-default size-60"
          data-test="oncall-add-phone-qr"
        />
        <OText variant="body">{{ t("oncall.addPhoneScan") }}</OText>
        <OText variant="meta" data-test="oncall-add-phone-countdown">
          {{ t("oncall.addPhoneExpiresIn", { time: raw(formatCountdown(secsLeft)) }) }}
        </OText>
      </template>

      <template v-else-if="step === 'approve'">
        <OText variant="body-strong" data-test="oncall-add-phone-device">
          {{ t("oncall.addPhoneApproveTitle", { device: raw(deviceName), os: raw(osVersion) }) }}
        </OText>
        <OText variant="meta">{{ t("oncall.addPhoneApproveHint") }}</OText>
        <OInput
          v-model="typed"
          width="xs"
          :maxlength="2"
          autocomplete="off"
          :input-attrs="{ inputmode: 'numeric' }"
          :aria-label="t('oncall.addPhoneNumberLabel')"
          :error="!!approveError"
          :error-message="approveError ?? undefined"
          data-test="oncall-add-phone-number"
        />
      </template>

      <OText v-else variant="body" data-test="oncall-add-phone-result">{{ resultText }}</OText>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import QRCode from "qrcode";

import OText from "@/lib/core/Typography/OText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import {
  approvePairingMutation,
  createPairingMutation,
  pairingStatusQuery,
} from "@/services/oncall.queries";
import { oncallKeys } from "@/services/oncall.querykeys";
import type { PairingCreated } from "@/ts/interfaces/oncall";
import type { I18nText } from "@/types/i18n";
import { raw, useI18nTyped } from "@/types/i18n";
import { addPhoneStep, formatCountdown, matchNumberOf, pairingRefusalOf } from "@/utils/oncall";

const open = defineModel<boolean>("open", { required: true });

const { t } = useI18nTyped();
const store = useStore();
const queryClient = useQueryClient();
const orgId = computed(() => store.state.selectedOrganization.identifier);

const created = ref<PairingCreated | null>(null);
const creating = ref(false);
const createError = ref<I18nText | null>(null);
const qrSrc = ref("");
const typed = ref("");
const approving = ref(false);
const approveRefusal = ref<string | null>(null);
const approveError = ref<I18nText | null>(null);
const now = ref(Date.now());

const createWrite = useMutation(() => createPairingMutation(orgId.value));
const approveWrite = useMutation(() =>
  approvePairingMutation(orgId.value, created.value?.code_id ?? ""),
);
const statusRead = useQuery(() =>
  Object.assign(pairingStatusQuery(orgId.value, created.value?.code_id ?? ""), {
    enabled: open.value && !!created.value,
  }),
);

const expired = computed(() => !!created.value && now.value * 1000 >= created.value.expires_at);
const secsLeft = computed(() =>
  created.value ? Math.max(0, (created.value.expires_at / 1000 - now.value) / 1000) : 0,
);
const step = computed(() =>
  addPhoneStep(statusRead.data.value?.status ?? null, approveRefusal.value, expired.value),
);
const deviceName = computed(() => statusRead.data.value?.device_name ?? "");
const osVersion = computed(() => statusRead.data.value?.os_version ?? "");
const matchNumber = computed(() => matchNumberOf(typed.value));

const resultText = computed((): I18nText => {
  switch (step.value) {
    case "added":
      return t("oncall.addPhoneAdded", { device: raw(deviceName.value) });
    case "burned":
      return t("oncall.addPhoneBurned");
    case "wrongNumber":
      return t("oncall.addPhoneWrongNumber");
    default:
      return t("oncall.addPhoneExpired");
  }
});
const primaryLabel = computed((): I18nText | undefined => {
  if (creating.value) return undefined;
  if (createError.value) return t("oncall.addPhoneStartAgain");
  switch (step.value) {
    case "qr":
      return undefined;
    case "approve":
      return t("oncall.addPhoneApprove");
    case "added":
      return t("oncall.addPhoneDone");
    default:
      return t("oncall.addPhoneStartAgain");
  }
});
const secondaryLabel = computed((): I18nText | undefined =>
  step.value === "added" && !createError.value ? undefined : t("oncall.cancel"),
);

let timer: ReturnType<typeof setInterval> | undefined;

/// A fresh code each time the dialog opens or the person starts again; the old one just expires.
async function start() {
  created.value = null;
  createError.value = null;
  qrSrc.value = "";
  typed.value = "";
  approveRefusal.value = null;
  approveError.value = null;
  creating.value = true;
  try {
    const code = await createWrite.mutateAsync();
    qrSrc.value = await QRCode.toDataURL(code.qr_payload, { margin: 1, width: 240 });
    created.value = code;
  } catch (err) {
    createError.value =
      pairingRefusalOf(err) === "too_many_codes"
        ? t("oncall.addPhoneTooMany")
        : t("oncall.addPhoneCreateFailed");
  } finally {
    creating.value = false;
  }
}

async function approve() {
  const number = matchNumber.value;
  if (number === null) return;
  approveError.value = null;
  approving.value = true;
  try {
    await approveWrite.mutateAsync(number);
  } catch (err) {
    const refusal = pairingRefusalOf(err);
    if (refusal) approveRefusal.value = refusal;
    else approveError.value = t("oncall.addPhoneApproveFailed");
  } finally {
    approving.value = false;
  }
}

function onPrimary() {
  if (createError.value) return start();
  switch (step.value) {
    case "approve":
      return approve();
    case "added":
      open.value = false;
      return;
    default:
      return start();
  }
}

watch(
  open,
  (isOpen) => {
    clearInterval(timer);
    if (!isOpen) {
      // The app saves the device itself after approval, so the lists only have it to show by now.
      if (step.value === "added") {
        queryClient.invalidateQueries({ queryKey: oncallKeys.myDevices(orgId.value) });
        queryClient.invalidateQueries({ queryKey: oncallKeys.teamsAll(orgId.value) });
      }
      created.value = null;
      return;
    }
    now.value = Date.now();
    timer = setInterval(() => (now.value = Date.now()), 1000);
    start();
  },
  { immediate: true },
);

onBeforeUnmount(() => clearInterval(timer));
</script>
