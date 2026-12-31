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
  <OPageLayout
    :back="{
      label: t('storage_settings.tabLabel'),
      onClick: () => emit('cancel'),
      dataTest: 'storage-settings-editor-back-btn',
    }"
    :title="headerTitle"
    bleed
  >
    <template #title>
      <span data-test="storage-settings-editor-title">{{ headerTitle }}</span>
    </template>

    <OForm
      ref="storageForm"
      class="flex min-h-0 flex-1 flex-col"
      validate-on="leave"
      :schema="orgStorageEditorSchema"
      :default-values="orgStorageEditorDefaults"
      @submit="submitStorage"
    >
      <div class="min-h-0 flex-1 overflow-auto px-4 pt-3">
        <div class="w-full max-w-3xl">
          <OStepper v-model="step" ref="stepper" animated :navigable="step > 1 && !isEditMode">
            <!-- Step 1: Choose Provider -->
            <OStep
              :name="1"
              :title="t('settings.orgStorageEditor.chooseTypeTitle')"
              icon="cloud"
              :done="step > 1"
              :navigable="step > 1 && !isEditMode"
            >
              <OFormSection
                variant="plain"
                required
                :title="t('settings.orgStorageEditor.selectStorageProviderLabel')"
              >
                <template #description>
                  {{ t("storage_settings.selectProviderDesc") }}
                  {{ t("settings.orgStorageEditor.selectProviderDescCont") }}
                </template>
                <OBanner v-if="!isEditMode" variant="warning" icon="warning" class="mb-3">
                  {{ t("settings.orgStorageEditor.irreversibleWarnPre")
                  }}<strong>{{ t("settings.orgStorageEditor.irreversibleWarnEmphasis") }}</strong
                  >{{ t("settings.orgStorageEditor.irreversibleWarnPost") }}
                  {{ t("settings.orgStorageEditor.credentialsOnlyInfo") }}
                </OBanner>
                <ORadioGroup
                  v-model="selectedProvider"
                  required
                  :label="t('settings.orgStorageEditor.selectStorageProviderLabel')"
                  orientation="horizontal"
                >
                  <div
                    class="destination-type-grid grid w-full grid-cols-[repeat(auto-fill,minmax(8.75rem,1fr))] gap-3"
                  >
                    <ORadio
                      v-for="provider in availableProviders"
                      :key="provider.value"
                      :value="provider.value"
                      variant="card"
                      :data-test="`storage-settings-provider-card-${provider.value}`"
                    >
                      <template #label>
                        <span class="flex flex-col items-center gap-2 text-center">
                          <img
                            v-if="provider.image"
                            :src="provider.image"
                            alt=""
                            class="h-12 w-12 object-contain"
                          />
                          <OIcon
                            v-else
                            :name="provider.icon"
                            size="lg"
                            class="text-text-secondary"
                          />
                          <span>{{ provider.label }}</span>
                        </span>
                      </template>
                    </ORadio>
                  </div>
                </ORadioGroup>
              </OFormSection>
            </OStep>

            <!-- Step 2: Connection Details -->
            <OStep
              :name="2"
              :title="t('settings.orgStorageEditor.connectionTitle')"
              icon="lan"
              :done="step > 2"
              :navigable="step > 2"
            >
              <OFormSection variant="plain" :title="t('settings.orgStorageEditor.connectionTitle')">
                <!-- AwsCredentials Fields -->
                <template v-if="selectedProvider === 'AwsCredentials'">
                  <div class="flex flex-col gap-y-3">
                    <OFormInput
                      v-if="!isCloud"
                      data-test="storage-settings-server-url-input"
                      name="server_url"
                      :label="t('settings.orgStorageEditor.serverUrlLabel')"
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <OFormInput
                      data-test="storage-settings-region-input"
                      name="region"
                      :label="t('settings.orgStorageEditor.regionLabel')"
                      width="lg"
                      :disabled="isEditMode || !!cloudRegion"
                    />
                    <OFormInput
                      data-test="storage-settings-bucket-name-input"
                      name="bucket_name"
                      :label="t('settings.orgStorageEditor.bucketNameLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <SecretValueFormInput
                      data-test="storage-settings-access-key-input"
                      name="access_key"
                      :label="t('settings.orgStorageEditor.accessKeyLabel')"
                      required
                      width="lg"
                      :masked="false"
                      :destination-url="storageUrl"
                      :suggested-name="suggestSecretName('storage', 'access_key')"
                      picker-data-test="storage-settings-access-key-picker"
                    />
                    <SecretValueFormInput
                      data-test="storage-settings-secret-key-input"
                      name="secret_key"
                      :label="t('settings.orgStorageEditor.secretKeyLabel')"
                      required
                      width="lg"
                      :destination-url="storageUrl"
                      :suggested-name="suggestSecretName('storage', 'secret_key')"
                      picker-data-test="storage-settings-secret-key-picker"
                    />
                  </div>
                </template>

                <!-- AzureCredentials Fields -->
                <template v-if="selectedProvider === 'AzureCredentials'">
                  <div class="flex flex-col gap-y-3">
                    <OFormInput
                      data-test="storage-settings-access-key-input"
                      name="storage_account"
                      :label="t('settings.orgStorageEditor.storageAccountNameLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <OFormInput
                      data-test="storage-settings-bucket-name-input"
                      name="bucket_name"
                      :label="t('settings.orgStorageEditor.bucketNameLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <SecretValueFormInput
                      data-test="storage-settings-secret-key-input"
                      name="secret_key"
                      :label="t('settings.orgStorageEditor.secretKeyLabel')"
                      required
                      width="lg"
                      :destination-url="storageUrl"
                      :suggested-name="suggestSecretName('storage', 'secret_key')"
                      picker-data-test="storage-settings-secret-key-picker"
                    />
                    <OFormInput
                      v-if="!isCloud"
                      data-test="storage-settings-server-url-input"
                      name="server_url"
                      :label="t('settings.orgStorageEditor.serverUrlLabel')"
                      width="lg"
                      :disabled="isEditMode"
                    />
                  </div>
                </template>

                <!-- GcpServiceAccount Fields -->
                <template v-if="selectedProvider === 'GcpServiceAccount'">
                  <OBanner variant="info" icon="info" class="mb-3">
                    <template v-if="isCloud">
                      {{ t("storage_settings.gcpSaCloudInfo", { product: raw("OpenObserve") }) }}
                    </template>
                    <template v-else>
                      {{ t("storage_settings.gcpSaSelfHostedInfo") }}
                    </template>
                  </OBanner>
                  <div class="flex flex-col gap-y-3">
                    <OFormInput
                      data-test="storage-settings-bucket-name-input"
                      name="bucket_name"
                      :label="t('settings.orgStorageEditor.bucketNameLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <OFormInput
                      data-test="storage-settings-project-name-input"
                      name="project_name"
                      :label="t('settings.orgStorageEditor.projectIdLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <OFormInput
                      data-test="storage-settings-service-account-name-input"
                      name="service_account_name"
                      :label="t('settings.orgStorageEditor.serviceAccountEmailLabel')"
                      required
                      width="lg"
                    />
                  </div>
                </template>

                <!-- AwsRoleArn Fields -->
                <template v-if="selectedProvider === 'AwsRoleArn'">
                  <OBanner variant="info" icon="info" class="mb-3">
                    <template v-if="isCloud">
                      {{ t("storage_settings.awsStsCloudInfo", { product: raw("OpenObserve") }) }}
                    </template>
                    <template v-else>
                      {{ t("storage_settings.awsStsSelfHostedInfo") }}
                    </template>
                  </OBanner>
                  <div class="flex flex-col gap-y-3">
                    <OFormInput
                      data-test="storage-settings-bucket-name-input"
                      name="bucket_name"
                      :label="t('settings.orgStorageEditor.bucketNameLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode"
                    />
                    <OFormInput
                      data-test="storage-settings-region-input"
                      name="region"
                      :label="t('settings.orgStorageEditor.regionLabel')"
                      required
                      width="lg"
                      :disabled="isEditMode || !!cloudRegion"
                    />
                    <OFormInput
                      data-test="storage-settings-role-arn-input"
                      name="role_arn"
                      :label="t('settings.orgStorageEditor.roleArnLabel')"
                      required
                      width="lg"
                    />
                    <OFormInput
                      data-test="storage-settings-role-external-id-input"
                      name="external_id"
                      :label="t('settings.orgStorageEditor.externalIdLabel')"
                      required
                      width="lg"
                    />
                  </div>
                </template>
              </OFormSection>
            </OStep>
          </OStepper>
        </div>
      </div>
      <OSaveBar
        v-if="step === 1"
        mode="create"
        :submit="false"
        content-size="md"
        class="shrink-0 px-4"
        :save-label="t('storage_settings.continue')"
        :save-disabled="!canProceedStep1"
        save-data-test="step1-continue-btn"
        cancel-data-test="step1-cancel-btn"
        @save="nextStep"
        @cancel="emit('cancel')"
      />
      <OSaveBar
        v-else
        mode="create"
        content-size="md"
        class="shrink-0 px-4"
        :save-label="isEditMode ? t('storage_settings.update') : t('storage_settings.save')"
        save-data-test="storage-settings-submit-btn"
        cancel-data-test="step2-cancel-btn"
        @cancel="emit('cancel')"
      >
        <template v-if="!isEditMode" #actions>
          <OButton data-test="step2-back-btn" variant="outline" size="sm-action" @click="prevStep">
            {{ t("storage_settings.back") }}
          </OButton>
        </template>
      </OSaveBar>
    </OForm>
  </OPageLayout>
</template>

<script lang="ts" setup>
import { ref, computed, onMounted, watch } from "vue";

defineOptions({ name: "OrgStorageEditor" });
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import config from "@/aws-exports";
import orgStorageService from "@/services/org_storage";
import { getImageURL } from "@/utils/zincutils";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import SecretValueFormInput from "@/components/secrets/SecretValueFormInput.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import { refErrorText } from "@/components/secrets/secretRefs";
import { makeOrgStorageEditorSchema, type OrgStorageEditorForm } from "./OrgStorageEditor.schema";

const props = defineProps<{
  action: "add" | "edit";
}>();

const emit = defineEmits<{
  (e: "cancel"): void;
  (e: "saved"): void;
}>();

const store = useStore();
const { t } = useI18nTyped();

const step = ref(1);
const selectedProvider = ref("");

// OForm instance ref — used for the selectedProvider bridge (setFieldValue),
// provider-change reset, and async edit-prefill (form.reset).
const storageForm = ref<any>(null);

// Provider-discriminated validation via superRefine on the bridged
// `selectedProvider` field.
const orgStorageEditorSchema = makeOrgStorageEditorSchema(t);

const existingConfig = ref<any>(null);

// The fields live in OForm's own form, so they are read through its store.
const values = ref<Partial<OrgStorageEditorForm>>({});
watch(storageForm, (instance, _old, onCleanup) => {
  const form = instance?.form;
  if (!form) return;
  const read = () => {
    values.value = { ...form.state.values };
  };
  read();
  const subscription = form.store.subscribe(read);
  onCleanup(() =>
    typeof subscription === "function" ? subscription() : subscription.unsubscribe(),
  );
});

// Where object_store sends the keys; the server resolves the exact endpoint at save.
const storageUrl = computed(() => {
  const v = values.value;
  if (v.server_url?.trim()) return v.server_url.trim();
  if (selectedProvider.value === "AzureCredentials" && v.storage_account?.trim())
    return `https://${v.storage_account.trim()}.blob.core.windows.net`;
  if (selectedProvider.value === "AwsCredentials" && v.region?.trim())
    return `https://s3.${v.region.trim()}.amazonaws.com`;
  return "";
});

const isEditMode = computed(() => props.action === "edit");
const headerTitle = computed(() =>
  isEditMode.value
    ? t("storage_settings.updateStorage")
    : t("storage_settings.newStorageConfiguration"),
);
const isCloud = computed(() => config.isCloud === "true");

// Blank form values for a given provider (region seeded from cloud/store).
function blankFormValues(provider: string): OrgStorageEditorForm {
  return {
    selectedProvider: provider,
    bucket_name: "",
    server_url: "",
    region: cloudRegion.value || (store.state as any).zoConfig?.org_storage_region || "",
    access_key: "",
    storage_account: "",
    secret_key: "",
    role_arn: "",
    external_id: "",
    project_name: "",
    service_account_name: "",
  };
}

// Dynamic defaults (region from cloud/store, provider projected from the card
// grid) → a typed computed.
const orgStorageEditorDefaults = computed((): OrgStorageEditorForm =>
  blankFormValues(selectedProvider.value),
);

const cloudProviders = computed(() => {
  const raw = (store.state as any).zoConfig?.org_storage_providers;
  if (!raw || !isCloud.value) return null;
  return raw.split(",").map((s: string) => s.trim());
});

const cloudRegion = computed(() =>
  isCloud.value ? (store.state as any).zoConfig?.org_storage_region || "" : "",
);

const availableProviders = computed(() => {
  let providers = [...providerDefinitions];
  if (isCloud.value && cloudProviders.value) {
    providers = providers.filter((p) => cloudProviders.value!.includes(p.value));
  }
  return providers;
});

const providerDefinitions: Array<{
  label: I18nText;
  value: string;
  image?: string;
  icon?: string;
}> = [
  {
    label: t("settings.orgStorageSettings.awsCredentials"),
    value: "AwsCredentials",
    image: getImageURL("images/org_storage/aws_plain_without_bg.png"),
  },
  {
    label: t("settings.orgStorageSettings.azureCredentials"),
    value: "AzureCredentials",
    image: getImageURL("images/org_storage/azure.png"),
  },
  {
    label: t("settings.orgStorageSettings.googleCloudStorage"),
    value: "GcpServiceAccount",
    image: getImageURL("images/org_storage/gcp.png"),
  },
  {
    label: t("settings.orgStorageSettings.awsRoleArn"),
    value: "AwsRoleArn",
    image: getImageURL("images/org_storage/aws_iam.png"),
  },
];

const canProceedStep1 = computed(() => !!selectedProvider.value);

function nextStep() {
  if (step.value === 1 && canProceedStep1.value) step.value = 2;
}

function prevStep() {
  if (step.value > 1) step.value--;
}

function buildDataPayload(value: OrgStorageEditorForm) {
  const data: Record<string, string> = {};
  switch (selectedProvider.value) {
    case "AwsCredentials":
      data.bucket_name = value.bucket_name;
      data.server_url = isCloud.value ? "" : value.server_url;
      data.region = value.region;
      data.access_key = value.access_key;
      data.secret_key = value.secret_key;
      break;
    case "AzureCredentials":
      data.bucket_name = value.bucket_name;
      data.server_url = isCloud.value ? "" : value.server_url;
      data.storage_account = value.storage_account;
      data.secret_key = value.secret_key;
      break;
    case "GcpServiceAccount":
      data.bucket_name = value.bucket_name.trim();
      data.project_name = value.project_name.trim();
      data.service_account_name = value.service_account_name.trim();
      break;
    case "AwsRoleArn":
      data.bucket_name = value.bucket_name;
      data.region = value.region;
      data.role_arn = value.role_arn;
      data.external_id = value.external_id;
      break;
  }
  return data;
}

// @submit handler — fires only once the provider-discriminated schema passes.
// The Save button is inline (type=submit inside <OForm>) so Enter works
// natively; OForm awaits this so the spinner spans the POST.
async function submitStorage(value: OrgStorageEditorForm) {
  const dismiss = toast({
    variant: "loading",
    message: t("settings.orgStorageEditor.pleaseWaitMessage"),
    timeout: 0,
  });

  const orgId = store.state.selectedOrganization.identifier;
  const payload = {
    provider: selectedProvider.value,
    data: buildDataPayload(value),
  };

  try {
    if (isEditMode.value) {
      await orgStorageService.update(orgId, payload);
      dismiss();
      toast({
        variant: "success",
        message: t("settings.orgStorageEditor.credentialsUpdatedSuccess"),
      });
    } else {
      await orgStorageService.create(orgId, payload);
      dismiss();
      toast({
        variant: "success",
        message: t("settings.orgStorageEditor.storageConfigCreatedSuccess"),
      });
    }
    emit("saved");
  } catch (err: any) {
    dismiss();
    const refRefusal = refErrorText(t, err.response?.data?.secret_error);
    if (refRefusal) {
      toast({ variant: "error", message: refRefusal });
      return;
    }
    if (err.response?.status === 403) return;
    const reason = raw(err.response?.data?.error || err.response?.data?.message);
    toast({
      variant: "error",
      title: reason ? t("settings.orgStorageEditor.saveStorageConfigError") : undefined,
      message: reason || t("settings.orgStorageEditor.saveStorageConfigError"),
    });
  }
}

// In edit mode, load existing config and skip to step 2
onMounted(async () => {
  if (isEditMode.value) {
    try {
      const orgId = store.state.selectedOrganization.identifier;
      const res = await orgStorageService.get(orgId);
      existingConfig.value = res.data;

      if (res.data.provider) {
        selectedProvider.value = res.data.provider;
        step.value = 2;
        // data is already a parsed object from the API
        const parsed = res.data.data || {};
        // Prefill the form once the (async) config arrives. Non-credential
        // fields are disabled in the form; credentials must be entered fresh —
        // never prefill with masked values. role_arn, external_id and
        // service_account_name are credentials get_redacted_config leaves
        // unmasked, so they ARE prefilled.
        storageForm.value?.form?.reset({
          selectedProvider: res.data.provider,
          bucket_name: parsed.bucket_name || "",
          server_url: parsed.server_url || "",
          region: parsed.region || "",
          access_key: "",
          secret_key: "",
          role_arn: parsed.role_arn || "",
          external_id: parsed.external_id || "",
          storage_account: parsed.storage_account || "",
          project_name: parsed.project_name || "",
          service_account_name: parsed.service_account_name || "",
        });
      }
    } catch {
      toast({
        variant: "error",
        message: t("settings.orgStorageEditor.loadStorageConfigError"),
      });
    }
  }
});

// Bridge the provider card grid into the form so superRefine can branch on it.
// On a create-mode provider change, reset the credential fields fresh for the
// new provider.
watch(selectedProvider, (newProvider) => {
  storageForm.value?.form?.setFieldValue("selectedProvider", newProvider);
  if (newProvider && !isEditMode.value) {
    storageForm.value?.form?.reset(blankFormValues(newProvider));
  }
});
</script>
