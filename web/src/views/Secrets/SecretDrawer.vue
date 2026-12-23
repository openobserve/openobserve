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
  <ODrawer
    :open="open"
    size="lg"
    :form-id="FORM_ID"
    :title="
      !secret
        ? t('secrets.drawer.addTitle')
        : readOnly
          ? t('secrets.drawer.viewTitle')
          : t('secrets.drawer.editTitle')
    "
    :sub-title="secret ? raw(secret.name) : undefined"
    :primary-button-label="readOnly ? undefined : t('common.save')"
    primary-button-data-test="secret-drawer-save"
    :secondary-button-label="readOnly ? t('common.close') : t('common.cancel')"
    secondary-button-variant="outline"
    data-test="secret-drawer"
    title-data-test="secret-drawer-title"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:secondary="emit('update:open', false)"
    @after-close="emit('closed')"
  >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OBanner v-if="refusal" variant="error-soft" icon="error" data-test="secret-drawer-error">
        <strong>{{ refusal.lead }}</strong>
        <template v-if="refusal.detail">{{ " " }}{{ refusal.detail }}</template>
      </OBanner>
      <OBanner
        v-else-if="readOnly"
        variant="info"
        icon="info"
        :content="t('secrets.errors.forbiddenLead')"
        data-test="secret-drawer-readonly"
      />
      <OBanner
        v-else-if="pointerLocked"
        variant="info"
        icon="info"
        :content="t('secrets.drawer.pointerReadonly')"
        data-test="secret-drawer-pointer-readonly"
      />

      <OFormInput
        v-if="!secret"
        name="name"
        required
        autocomplete="off"
        :label="t('secrets.drawer.name')"
        :placeholder="
          t('secrets.drawer.namePlaceholder', { example: raw('PAGERDUTY_ROUTING_KEY') })
        "
        :help-text="t('secrets.drawer.nameHelp')"
        data-test="secret-drawer-name-input"
      />
      <OInput
        v-else
        :model-value="secret.name"
        disabled
        :label="t('secrets.drawer.name')"
        :help-text="t('secrets.drawer.readOnlyHelp')"
        data-test="secret-drawer-name-input"
      />

      <OFormInput
        name="description"
        :disabled="readOnly"
        autocomplete="off"
        :label="t('secrets.drawer.description')"
        :placeholder="t('secrets.drawer.descriptionPlaceholder')"
        data-test="secret-drawer-description-input"
      />

      <div v-if="!secret" class="flex flex-col gap-1">
        <OFormToggleGroup
          name="source"
          :label="t('secrets.drawer.source')"
          label-position="top"
          data-test="secret-drawer-source"
        >
          <OToggleGroupItem value="local" data-test="secret-drawer-source-local">{{
            STORED_IN_OPENOBSERVE
          }}</OToggleGroupItem>
          <OToggleGroupItem
            value="pointer"
            :disabled="!backendManage"
            data-test="secret-drawer-source-pointer"
            >{{ t("secrets.drawer.sourceExternal") }}</OToggleGroupItem
          >
        </OFormToggleGroup>
        <span class="text-input-hint text-xs leading-snug">{{ sourceHelp }}</span>
      </div>
      <OInput
        v-else
        :model-value="
          secret.source === 'local' ? STORED_IN_OPENOBSERVE : t('secrets.drawer.sourceExternal')
        "
        disabled
        :label="t('secrets.drawer.source')"
        :help-text="t('secrets.drawer.readOnlyHelp')"
        data-test="secret-drawer-source"
      />

      <OFormSecretInput
        v-if="source === 'local'"
        name="value"
        :state="valueState"
        :disabled="readOnly"
        :label="t('secrets.drawer.value')"
        :unchanged-label="t('secrets.drawer.stored')"
        :replace-label="t('common.replace')"
        :keep-label="t('secrets.drawer.keep')"
        :will-replace-label="t('secrets.drawer.willReplace')"
        :placeholder="t('secrets.drawer.valuePlaceholder')"
        :help-text="valueState === 'new' ? t('secrets.drawer.valueHelp') : undefined"
        :show-label="t('secrets.drawer.showValue')"
        :hide-label="t('secrets.drawer.hideValue')"
        :required="valueState !== 'unchanged'"
        data-test="secret-drawer-value-input"
        @update:state="(s: SecretInputState) => (valueState = s)"
      />

      <template v-else>
        <OFormSelect
          v-if="!secret"
          name="backend_id"
          required
          :label="t('secrets.drawer.backend')"
          :options="backendOptions"
          :placeholder="t('secrets.drawer.backendPlaceholder')"
          :help-text="t('secrets.drawer.backendHelp')"
          data-test="secret-drawer-backend-select"
        />
        <OInput
          v-else-if="currentBackend"
          :model-value="backendOptionLabel(currentBackend)"
          disabled
          :label="t('secrets.drawer.backend')"
          :help-text="t('secrets.drawer.readOnlyHelp')"
          data-test="secret-drawer-backend-select"
        />
        <OFormInput
          name="locator"
          :required="!fieldsLocked"
          :disabled="fieldsLocked"
          autocomplete="off"
          :label="locatorLabel"
          data-test="secret-drawer-locator-input"
        />
        <div class="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <OFormInput
            name="version"
            :disabled="fieldsLocked"
            autocomplete="off"
            :label="t('secrets.drawer.version')"
            :placeholder="t('secrets.drawer.versionPlaceholder')"
            :help-text="fieldsLocked ? undefined : versionHelp"
            data-test="secret-drawer-version-input"
          />
          <OFormInput
            name="json_key"
            :disabled="fieldsLocked"
            autocomplete="off"
            :label="t('secrets.drawer.jsonKey')"
            :help-text="fieldsLocked ? undefined : t('secrets.drawer.jsonKeyHelp')"
            data-test="secret-drawer-json-key-input"
          />
        </div>
      </template>
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";

import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormSecretInput from "@/lib/forms/SecretInput/OFormSecretInput.vue";
import type { SecretInputState } from "@/lib/forms/SecretInput/OSecretInput.types";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import type { CreateSecretRequest, SecretBackend, SecretItem } from "@/services/secrets";
import { createSecretMutation, updateSecretMutation } from "@/services/secrets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  makeSecretSchema,
  secretDefaults,
  secretUpdateBody,
  type SecretForm,
} from "./SecretDrawer.schema";
import {
  foldSecretName,
  providerProduct,
  STORED_IN_OPENOBSERVE,
  storeFailure,
} from "./secretStore";

const FORM_ID = "secret-drawer-form";
const MIN_MASKED_BYTES = 4;

const props = defineProps<{
  open: boolean;
  /** The secret to edit; null adds one. The drawer is mounted fresh per open. */
  secret: SecretItem | null;
  /** Readable backends; null when the backends list was refused (no backend-manage). */
  backends: SecretBackend[] | null;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
  /** After the close animation, so the parent can unmount the form and the value it held. */
  (_e: "closed"): void;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const create = useMutation(() => createSecretMutation(orgId.value));
const update = useMutation(() => updateSecretMutation(orgId.value));

const backendManage = computed(() => props.backends !== null);
const valueState = ref<SecretInputState>(props.secret ? "unchanged" : "new");
const refusal = ref<{ lead: I18nText; detail?: I18nText } | null>(null);

const form = useOForm<SecretForm>({
  defaultValues: secretDefaults(props.secret ?? undefined),
  schema: makeSecretSchema(t, {
    secret: props.secret ?? undefined,
    valueState: () => valueState.value,
    backendManage: backendManage.value,
  }),
  onSubmit: submit,
  // A source switch or the name's upper-casing must not put errors on fields the user has not left.
  validateOn: "leave",
});

const source = form.useStore((s) => s.values.source);
const backendId = form.useStore((s) => s.values.backend_id);
const nameVal = form.useStore((s) => s.values.name);

const pointerLocked = computed(() => source.value === "pointer" && !backendManage.value);
// The name link opens the drawer for every row; a save without update rights would only 403.
const readOnly = computed(() => !!props.secret && props.secret.can_update !== true);
const fieldsLocked = computed(() => pointerLocked.value || readOnly.value);
// The server stores names upper-cased, so the field shows the name that will be saved.
watch(nameVal, (name) => {
  const folded = foldSecretName(name ?? "");
  if (folded !== name) form.setFieldValue("name", folded);
});

const sourceHelp = computed<I18nText>(() => {
  if (!backendManage.value) return t("secrets.drawer.sourceNoManageHelp");
  return source.value === "pointer"
    ? t("secrets.drawer.sourceExternalHelp")
    : t("secrets.drawer.sourceHelp");
});

const backendOptionLabel = (b: SecretBackend): I18nText =>
  t("secrets.drawer.backendOption", { name: raw(b.name), provider: providerProduct(b.provider) });
const backendOptions = computed(() =>
  (props.backends ?? []).map((b) => ({ label: backendOptionLabel(b), value: b.id })),
);
const currentBackend = computed(() =>
  (props.backends ?? []).find((b) => b.id === (props.secret?.backend_id ?? backendId.value)),
);
const locatorLabel = computed<I18nText>(() => {
  switch (currentBackend.value?.provider) {
    case "aws":
      return t("secrets.drawer.locatorAws");
    case "gcp":
      return t("secrets.drawer.locatorGcp");
    case "azure":
      return t("secrets.drawer.locatorAzure");
    default:
      return t("secrets.drawer.locator");
  }
});
const versionHelp = computed<I18nText | undefined>(() => {
  switch (currentBackend.value?.provider) {
    case "aws":
      return t("secrets.drawer.versionHelpAws");
    case "gcp":
      return t("secrets.drawer.versionHelpGcp");
    case "azure":
      return t("secrets.drawer.versionHelpAzure");
    default:
      return undefined;
  }
});

function createBody(v: SecretForm): CreateSecretRequest {
  const body: CreateSecretRequest = {
    name: foldSecretName(v.name.trim()),
    description: v.description.trim(),
  };
  if (v.source === "local") body.local = { value: v.value ?? "" };
  else
    body.pointer = {
      backend_id: v.backend_id,
      locator: v.locator.trim(),
      version: v.version.trim(),
      json_key: v.json_key,
    };
  return body;
}

// The server masks a value in replies and logs only from 4 bytes up.
const sentShortValue = (v: SecretForm): boolean => {
  if (v.source !== "local" || valueState.value === "unchanged" || !v.value) return false;
  return new TextEncoder().encode(v.value).length < MIN_MASKED_BYTES;
};

function showFailure(err: unknown) {
  const f = storeFailure(err);
  const field = (name: keyof SecretForm, text: I18nText) =>
    setServerFieldErrors(form, { [name]: text } as Partial<Record<keyof SecretForm, I18nText>>);
  switch (f.code) {
    case "secret_name_taken":
      return field("name", t("secrets.errors.nameTaken"));
    case "secret_name_referenced":
      return field("name", t("secrets.errors.nameReferenced"));
    case "secret_not_found":
      refusal.value = { lead: t("secrets.errors.notFound") };
      return;
    case "store_disabled":
      refusal.value = { lead: t("secrets.storeDisabledTitle") };
      return;
  }
  if (f.status === 403) {
    refusal.value = {
      lead: t("secrets.errors.forbiddenLead"),
      detail: t("secrets.errors.forbiddenDetail"),
    };
    return;
  }
  // A 400 without a code carries the server's own sentence, never a provider body.
  refusal.value = {
    lead: f.status === 400 && f.message ? raw(f.message) : t("secrets.errors.saveFailed"),
  };
}

async function submit(v: SecretForm) {
  refusal.value = null;
  setServerFieldErrors(form, {});
  try {
    if (props.secret) {
      const body = secretUpdateBody(props.secret, v, backendManage.value);
      if (Object.keys(body).length) await update.mutateAsync({ id: props.secret.id, body });
    } else {
      await create.mutateAsync(createBody(v));
    }
    const name = raw(props.secret?.name ?? foldSecretName(v.name.trim()));
    toast({ variant: "success", message: t("secrets.saved", { name }) });
    if (sentShortValue(v)) {
      toast({ variant: "warning", message: t("secrets.drawer.shortValueWarning", { name }) });
    }
    emit("update:open", false);
  } catch (err) {
    showFailure(err);
  } finally {
    create.reset();
    update.reset();
  }
}

defineExpose({ form, valueState });
</script>
