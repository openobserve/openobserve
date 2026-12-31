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
      backend ? t('secrets.backends.drawer.editTitle') : t('secrets.backends.drawer.addTitle')
    "
    :sub-title="backend ? raw(backend.name) : undefined"
    :primary-button-label="t('common.save')"
    primary-button-data-test="backend-drawer-save"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    :neutral-button-label="backend && roleAttached(backend) ? t('common.test') : undefined"
    neutral-button-variant="outline"
    neutral-button-data-test="backend-drawer-test"
    :neutral-button-loading="testing"
    data-test="backend-drawer"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:secondary="emit('update:open', false)"
    @click:neutral="runTest"
    @after-close="emit('closed')"
  >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OBanner
        v-if="testResult"
        :variant="testResult.ok ? 'success' : 'error-soft'"
        :icon="testResult.ok ? 'check-circle' : 'error'"
        data-test="backend-drawer-test-result"
      >
        <strong>{{ testResult.lead }}</strong>
        <template v-if="testResult.detail">{{ " " }}{{ testResult.detail }}</template>
      </OBanner>
      <OBanner v-if="refusal" variant="error-soft" icon="error" data-test="backend-drawer-error">
        <strong>{{ refusal.lead }}</strong>
        <template v-if="refusal.detail">{{ " " }}{{ refusal.detail }}</template>
      </OBanner>

      <OFormInput
        v-if="!backend"
        name="name"
        required
        autocomplete="off"
        :label="t('secrets.backends.drawer.name')"
        :help-text="t('secrets.backends.drawer.nameHelp')"
        data-test="backend-drawer-name-input"
      />
      <OInput
        v-else
        :model-value="backend.name"
        disabled
        :label="t('secrets.backends.drawer.name')"
        :help-text="t('secrets.backends.drawer.readOnlyHelp')"
        data-test="backend-drawer-name-input"
      />

      <div v-if="!backend" class="flex flex-col gap-1">
        <OFormToggleGroup
          name="provider"
          :label="t('secrets.backends.drawer.provider')"
          label-position="top"
          data-test="backend-drawer-provider"
        >
          <OToggleGroupItem
            v-for="p in PROVIDERS"
            :key="p"
            :value="p"
            :data-test="`backend-drawer-provider-${p}`"
            >{{ providerShort(p) }}</OToggleGroupItem
          >
        </OFormToggleGroup>
        <span class="text-input-hint text-xs leading-snug">{{
          t("secrets.backends.drawer.providerHelp", { provider: providerProduct(provider) })
        }}</span>
      </div>
      <OInput
        v-else
        :model-value="providerProduct(backend.provider)"
        disabled
        :label="t('secrets.backends.drawer.provider')"
        :help-text="t('secrets.backends.drawer.readOnlyHelp')"
        data-test="backend-drawer-provider"
      />

      <div v-if="!backend && provider === 'aws'" class="flex flex-col gap-1">
        <OFormToggleGroup
          name="auth_mode"
          :label="t('secrets.backends.drawer.signIn')"
          label-position="top"
          data-test="backend-drawer-auth-mode"
        >
          <OToggleGroupItem value="static" data-test="backend-drawer-auth-mode-static">{{
            t("secrets.backends.drawer.signInKey")
          }}</OToggleGroupItem>
          <OToggleGroupItem value="mapped" data-test="backend-drawer-auth-mode-mapped">{{
            t("secrets.backends.drawer.signInRole")
          }}</OToggleGroupItem>
        </OFormToggleGroup>
        <span
          v-if="mapped"
          class="text-input-hint text-xs leading-snug"
          data-test="backend-drawer-mapped-help"
          >{{ t("secrets.backends.drawer.mappedCreateHelp") }}</span
        >
      </div>
      <OInput
        v-else-if="backend?.auth_mode === 'mapped'"
        :model-value="t('secrets.backends.drawer.signInRole')"
        disabled
        :label="t('secrets.backends.drawer.signIn')"
        :help-text="t('secrets.backends.drawer.readOnlyHelp')"
        data-test="backend-drawer-auth-mode"
      />

      <template v-if="backend && mapped">
        <div class="flex flex-col gap-1" data-test="backend-drawer-external-id">
          <span class="text-compact text-input-label-text leading-tight font-medium">{{
            t("secrets.backends.drawer.externalId")
          }}</span>
          <div>
            <OCode copyable data-test="backend-drawer-external-id-value">{{
              backend.external_id
            }}</OCode>
          </div>
          <span class="text-input-hint text-xs leading-snug">{{
            t("secrets.backends.drawer.externalIdHelp")
          }}</span>
        </div>
        <div class="flex flex-col gap-1" data-test="backend-drawer-trust-policy">
          <span class="text-compact text-input-label-text leading-tight font-medium">{{
            t("secrets.backends.drawer.trustPolicy")
          }}</span>
          <OCodeBlock
            :code="policy"
            lang="json"
            inset
            data-test="backend-drawer-trust-policy-code"
          />
          <span class="text-input-hint text-xs leading-snug">{{
            backend.principal_arn
              ? t("secrets.backends.drawer.trustPolicyHelp")
              : t("secrets.backends.drawer.principalUnknown")
          }}</span>
        </div>
        <OFormInput
          name="region"
          autocomplete="off"
          :label="t('secrets.backends.drawer.region')"
          :placeholder="raw('us-east-1')"
          data-test="backend-drawer-region-input"
        />
        <OFormInput
          name="role_arn"
          autocomplete="off"
          :label="t('secrets.backends.drawer.roleArn')"
          :placeholder="raw(ROLE_ARN_EXAMPLE)"
          :help-text="t('secrets.backends.drawer.roleArnHelp')"
          data-test="backend-drawer-role-arn-input"
        />
      </template>

      <OFormInput
        v-if="provider === 'aws' && !mapped"
        name="region"
        required
        autocomplete="off"
        :label="t('secrets.backends.drawer.region')"
        :placeholder="raw('us-east-1')"
        data-test="backend-drawer-region-input"
      />
      <template v-if="provider === 'azure'">
        <OFormSelect
          name="cloud"
          required
          :label="t('secrets.backends.drawer.cloud')"
          :options="cloudOptions"
          data-test="backend-drawer-cloud-select"
        />
        <OFormInput
          name="tenant_id"
          required
          autocomplete="off"
          :label="t('secrets.backends.drawer.tenantId')"
          data-test="backend-drawer-tenant-id-input"
        />
        <OFormInput
          name="client_id"
          required
          autocomplete="off"
          :label="t('secrets.backends.drawer.clientId')"
          data-test="backend-drawer-client-id-input"
        />
      </template>

      <section
        v-if="!mapped"
        class="border-border-default flex flex-col gap-5 border-t pt-5"
        data-test="backend-drawer-credential"
      >
        <span class="text-text-heading text-sm font-semibold">{{
          t("secrets.backends.drawer.credential")
        }}</span>
        <OFormSecretInput
          v-for="field in credentialFields"
          :key="`${provider}-${field.name}`"
          :name="field.name"
          :state="credentialState"
          :label="field.label"
          :unchanged-label="t('secrets.drawer.stored')"
          :replace-label="t('common.replace')"
          :keep-label="t('secrets.drawer.keep')"
          :will-replace-label="t('secrets.drawer.willReplace')"
          :help-text="credentialState === 'new' ? field.help : undefined"
          :show-label="t('secrets.drawer.showValue')"
          :hide-label="t('secrets.drawer.hideValue')"
          :required="credentialState !== 'unchanged'"
          :data-test="field.dataTest"
          @update:state="setCredentialState"
        />
      </section>
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";

import OCode from "@/lib/core/Code/OCode.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormSecretInput from "@/lib/forms/SecretInput/OFormSecretInput.vue";
import type { SecretInputState } from "@/lib/forms/SecretInput/OSecretInput.types";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import type { BackendProvider, SecretBackend } from "@/services/secrets";
import {
  createBackendMutation,
  testBackendMutation,
  updateBackendMutation,
} from "@/services/secrets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  PROVIDER_KEYS,
  ROLE_ARN_EXAMPLE,
  backendCreateBody,
  backendDefaults,
  backendUpdateBody,
  makeBackendSchema,
  type BackendForm,
} from "./SecretBackendDrawer.schema";
import {
  AZURE_CLOUDS,
  PROVIDERS,
  cloudLabel,
  fetchFailureClass,
  providerProduct,
  providerRefusal,
  providerShort,
  providerVendor,
  roleAttached,
  storeFailure,
  trustPolicy,
  TRUST_POLICY_MISSING_EXTERNAL_ID,
  type ProviderRefusal,
} from "./secretStore";

const FORM_ID = "backend-drawer-form";

const props = defineProps<{
  open: boolean;
  /** The backend to edit; null adds one. The drawer is mounted fresh per open. */
  backend: SecretBackend | null;
  /** The provider a new vault starts on, when it was picked before the drawer opened. */
  startProvider?: BackendProvider;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
  /** After the close animation, so the parent can unmount the form and the credential it held. */
  (_e: "closed"): void;
  /** A new mapped backend, so the parent reopens it to show the external ID and trust policy. */
  (_e: "created", _backend: SecretBackend): void;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const create = useMutation(() => createBackendMutation(orgId.value));
const update = useMutation(() => updateBackendMutation(orgId.value));
const test = useMutation(() => testBackendMutation(orgId.value));

const credentialState = ref<SecretInputState>(props.backend ? "unchanged" : "new");
const refusal = ref<ProviderRefusal | null>(null);
const testResult = ref<(ProviderRefusal & { ok: boolean }) | null>(null);
const testing = computed(() => test.isPending.value);

const form = useOForm<BackendForm>({
  defaultValues: {
    ...backendDefaults(props.backend ?? undefined),
    ...(!props.backend && props.startProvider ? { provider: props.startProvider } : {}),
  },
  schema: makeBackendSchema(t, {
    backend: props.backend ?? undefined,
    credentialState: () => credentialState.value,
  }),
  onSubmit: submit,
});
const provider = form.useStore((s) => s.values.provider);
watch(provider, () => (refusal.value = null));
const authMode = form.useStore((s) => s.values.auth_mode);
const mapped = computed(() => provider.value === "aws" && authMode.value === "mapped");
const policy = computed(() => (props.backend ? trustPolicy(props.backend) : ""));

const cloudOptions = computed(() =>
  AZURE_CLOUDS.map((c) => ({ label: cloudLabel(t, c), value: c })),
);

interface CredentialField {
  name: keyof BackendForm;
  label: I18nText;
  help?: I18nText;
  dataTest: string;
}

const credentialFields = computed<CredentialField[]>(() => {
  switch (provider.value) {
    case "gcp":
      return [
        {
          name: "service_account_key",
          label: t("secrets.backends.drawer.serviceAccountKey"),
          help: t("secrets.backends.drawer.serviceAccountKeyHelp"),
          dataTest: "backend-drawer-service-account-key-input",
        },
      ];
    case "azure":
      return [
        {
          name: "client_secret",
          label: t("secrets.backends.drawer.clientSecret"),
          help: t("secrets.backends.drawer.writeOnly"),
          dataTest: "backend-drawer-client-secret-input",
        },
      ];
    default:
      return [
        {
          name: "access_key_id",
          label: t("secrets.backends.drawer.accessKeyId"),
          dataTest: "backend-drawer-access-key-id-input",
        },
        {
          name: "secret_access_key",
          label: t("secrets.backends.drawer.secretAccessKey"),
          help: t("secrets.backends.drawer.awsKeyHelp"),
          dataTest: "backend-drawer-secret-access-key-input",
        },
      ];
  }
});

// The API swaps the whole credential at once, so Replace and Keep act on every key of it.
function setCredentialState(state: SecretInputState) {
  credentialState.value = state;
  if (state !== "unchanged" || !props.backend) return;
  for (const key of PROVIDER_KEYS[props.backend.provider].credential)
    form.setFieldValue(key as keyof BackendForm, null as never);
}

function showFailure(err: unknown, p: SecretBackend["provider"]) {
  const f = storeFailure(err);
  const mode = mapped.value ? "mapped" : "static";
  const failureClass =
    f.code === TRUST_POLICY_MISSING_EXTERNAL_ID ? f.code : fetchFailureClass(f.code);
  if (failureClass) {
    refusal.value = providerRefusal(t, p, failureClass, mode);
    return;
  }
  if (f.code === "secret_name_taken") {
    setServerFieldErrors(form, { name: t("secrets.errors.nameTaken") });
    return;
  }
  if (f.code === "secret_not_found") {
    refusal.value = { lead: t("secrets.errors.notFound") };
    return;
  }
  if (f.code === "store_disabled") {
    refusal.value = { lead: t("secrets.storeDisabledTitle") };
    return;
  }
  if (f.status === 403) {
    refusal.value = {
      lead: t("emptyState.noAccess.title"),
      detail: t("secrets.backends.forbiddenDesc"),
    };
    return;
  }
  // A 400 without a code carries the server's own sentence, never a provider body.
  refusal.value = {
    lead: f.status === 400 && f.message ? raw(f.message) : t("secrets.errors.saveFailed"),
  };
}

async function submit(v: BackendForm) {
  refusal.value = null;
  testResult.value = null;
  setServerFieldErrors(form, {});
  try {
    if (props.backend) {
      const body = backendUpdateBody(props.backend, v, credentialState.value);
      if (Object.keys(body).length) await update.mutateAsync({ id: props.backend.id, body });
    } else {
      const created = await create.mutateAsync(backendCreateBody(v));
      if (created?.data?.auth_mode === "mapped") {
        emit("created", created.data);
        return;
      }
    }
    emit("update:open", false);
  } catch (err) {
    showFailure(err, props.backend?.provider ?? v.provider);
  } finally {
    create.reset();
    update.reset();
  }
}

async function runTest() {
  if (!props.backend) return;
  const b = props.backend;
  refusal.value = null;
  testResult.value = null;
  try {
    const result = await test.mutateAsync(b.id);
    if (result?.ok) {
      testResult.value = {
        ok: true,
        lead: t("secrets.backends.test.okBanner"),
        detail: t("secrets.backends.test.okDetail", { provider: providerVendor(b.provider) }),
      };
      return;
    }
    const why = providerRefusal(t, b.provider, result?.error_class ?? "", b.auth_mode);
    testResult.value = {
      ok: false,
      lead: t("secrets.backends.test.failedBanner", { reason: why.lead }),
      detail: why.detail,
    };
  } catch (err) {
    const f = storeFailure(err);
    testResult.value = {
      ok: false,
      lead:
        f.status === 404 ? t("secrets.errors.notFound") : t("secrets.backends.test.failedGeneric"),
    };
  }
}

defineExpose({ form, credentialState });
</script>
