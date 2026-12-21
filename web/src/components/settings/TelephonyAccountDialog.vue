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
    :open="open"
    :title="
      mode === 'connect'
        ? t('telephony.connectTitle', { provider: PROVIDER })
        : t('telephony.updateTitle', { provider: PROVIDER })
    "
    :form-id="FORM_ID"
    :primary-button-label="primaryLabel"
    :secondary-button-label="t('common.cancel')"
    data-test="telephony-account-dialog"
    @update:open="$emit('update:open', $event)"
    @click:secondary="$emit('update:open', false)"
  >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OBanner v-if="refusal" variant="error" data-test="telephony-account-dialog-refusal">
        {{ refusal }}
      </OBanner>
      <OFormInput
        name="account_sid"
        :label="t('telephony.accountSid')"
        :placeholder="SID_PLACEHOLDER"
        autocomplete="off"
        required
        data-test="telephony-account-dialog-sid"
      />
      <SecretValueFormInput
        name="auth_token"
        :label="t('telephony.authToken')"
        :help-text="tokenHelp"
        autocomplete="new-password"
        :required="tokenRequired"
        :destination-url="TWILIO_API"
        :suggested-name="suggestSecretName('twilio', 'auth_token')"
        data-test="telephony-account-dialog-token"
      />
      <OFormInput
        name="from_number"
        type="tel"
        :label="t('telephony.fromNumber')"
        :placeholder="FROM_EXAMPLE"
        :help-text="t('telephony.fromHelp', { provider: PROVIDER })"
        autocomplete="off"
        required
        data-test="telephony-account-dialog-from"
      />
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useMutation } from "@tanstack/vue-query";

import SecretValueFormInput from "@/components/secrets/SecretValueFormInput.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import { refErrorText } from "@/components/secrets/secretRefs";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { saveTelephonyMutation } from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import type { OrgTelephonyView, PutTelephonyBody } from "@/ts/interfaces/oncall";
import type { I18nText } from "@/types/i18n";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  makeTelephonySchema,
  sidChanged,
  type TelephonyDialogMode,
  type TelephonyForm,
} from "./TelephonyAccountDialog.schema";
import {
  FROM_EXAMPLE,
  PROVIDER,
  isForbidden,
  telephonyRefusalOf,
  telephonyRefusalText,
} from "./telephony";

const FORM_ID = "telephony-account-form";
const SID_PLACEHOLDER = raw("ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
// The default telephony API origin; a configured override is checked by the server at save.
const TWILIO_API = "https://api.twilio.com";

const props = defineProps<{
  open: boolean;
  mode: TelephonyDialogMode;
  /** The org's saved account on update; mounted fresh per open, so it seeds the form once. */
  account: OrgTelephonyView | null;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
  (_e: "denied"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const orgId = computed<string>(() => store.state.selectedOrganization.identifier);
const save = useMutation(() => saveTelephonyMutation(orgId.value));
const refusal = ref<I18nText | null>(null);

const form = useOForm<TelephonyForm>({
  defaultValues: {
    account_sid: props.account?.account_sid ?? "",
    auth_token: "",
    from_number: props.account?.from_number ?? "",
  },
  schema: makeTelephonySchema(t, props.mode, props.account?.account_sid),
  validateOn: "leave",
  onSubmit: submit,
});

const sid = form.useStore((s) => s.values.account_sid);
const newAccount = computed(() => sidChanged(props.mode, sid.value, props.account?.account_sid));
const tokenRequired = computed(() => props.mode === "connect" || newAccount.value);
const tokenHelp = computed<I18nText | undefined>(() => {
  if (props.mode === "connect") return undefined;
  return newAccount.value ? t("telephony.tokenNewAccount") : t("telephony.tokenKeep");
});

const submitting = form.useStore((s) => s.isSubmitting);
const primaryLabel = computed<I18nText>(() => {
  if (submitting.value) return t("telephony.checking", { provider: PROVIDER });
  return t("common.save");
});

const errorData = (err: unknown) =>
  (err as { response?: { data?: { message?: string; secret_error?: string } } })?.response?.data;

function failureText(err: unknown): I18nText {
  const body = telephonyRefusalOf(err);
  if (body) return telephonyRefusalText(t, body.reason);
  const data = errorData(err);
  return refErrorText(t, data?.secret_error) ?? (raw(data?.message) || t("telephony.saveFailed"));
}

function showFailure(err: unknown) {
  if (telephonyRefusalOf(err)?.reason === "from_not_on_account") {
    setServerFieldErrors(form, {
      from_number: telephonyRefusalText(t, "from_not_on_account"),
    });
    return;
  }
  refusal.value = failureText(err);
}

async function submit(value: TelephonyForm) {
  refusal.value = null;
  const token = value.auth_token.trim();
  const body: PutTelephonyBody = {
    provider: "twilio",
    account_sid: value.account_sid.trim(),
    ...(token ? { auth_token: token } : {}),
    from_number: value.from_number.trim(),
  };
  try {
    await save.mutateAsync(body);
    analytics.track(props.mode === "connect" ? "telephony_connected" : "telephony_updated");
    emit("update:open", false);
  } catch (err) {
    // A ref the caller may not use is also a 403, but it belongs on this form.
    if (isForbidden(err) && !errorData(err)?.secret_error) {
      emit("denied");
      emit("update:open", false);
      return;
    }
    showFailure(err);
  }
}
</script>
