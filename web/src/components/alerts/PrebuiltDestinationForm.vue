<!-- Copyright 2026 OpenObserve Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

<template>
  <div data-test="prebuilt-destination-form" class="prebuilt-destination-form">
    <!-- Presentational DESCENDANT (Rule ③): this component renders NO <OForm> of
         its own. The per-type credential inputs are OForm* controls named
         `credentials.<key>`, so they inject the PARENT AddDestination form
         (FORM_CONTEXT_KEY) and become part of the ONE form — Enter/Save submit
         that single form and its schema (AddDestination.schema.ts) validates
         these credentials via `makePrebuiltDestinationSchema`. No nested <form>. -->
    <!-- Slack Fields -->
    <template v-if="destinationType === 'slack'">
      <SlackWebhookFields />
    </template>

    <!-- Discord Fields -->
    <template v-if="destinationType === 'discord'">
      <div class="w-1/2 py-1">
        <SecretRefFormInput
          name="credentials.webhookUrl"
          kind="url"
          data-test="discord-webhook-url-input"
          :label="t('alerts.prebuiltDestinations.discordWebhookUrl')"
          required
          :help-text="t('alerts.prebuiltDestinations.discordWebhookUrlHelp')"
          :suggested-name="suggestedName('webhook')"
        />
      </div>
      <div class="w-1/2 py-1">
        <OFormInput
          name="credentials.username"
          data-test="discord-username-input"
          :label="t('alerts.prebuiltDestinations.discordUsername')"
          :helpText="t('alerts.prebuiltDestinations.discordUsernameHelp')"
          tabindex="0"
        />
      </div>
    </template>

    <!-- MS Teams Fields -->
    <template v-if="destinationType === 'msteams'">
      <div class="w-1/2 py-1">
        <SecretRefFormInput
          name="credentials.webhookUrl"
          kind="url"
          data-test="msteams-webhook-url-input"
          :label="t('alerts.prebuiltDestinations.msteamsWebhookUrl')"
          required
          :help-text="t('alerts.prebuiltDestinations.msteamsWebhookUrlHelp')"
          :suggested-name="suggestedName('webhook')"
        />
      </div>
    </template>

    <!-- PagerDuty Fields -->
    <template v-if="destinationType === 'pagerduty'">
      <div class="w-1/2 py-1">
        <SecretValueFormInput
          name="credentials.integrationKey"
          data-test="pagerduty-integration-key-input"
          :label="t('alerts.prebuiltDestinations.pagerdutyIntegrationKey')"
          required
          :help-text="t('alerts.prebuiltDestinations.pagerdutyIntegrationKeyHelp')"
          tabindex="0"
          :destination-url="pagerdutyUrl"
          :suggested-name="suggestedName('routing_key')"
        />
      </div>
      <div class="w-1/2 py-1">
        <OFormSelect
          name="credentials.severity"
          data-test="pagerduty-severity-select"
          :options="severityOptions"
          :label="t('alerts.prebuiltDestinations.pagerdutySeverity')"
          required
          labelKey="label"
          valueKey="value"
          :helpText="t('alerts.prebuiltDestinations.pagerdutySeverityHelp')"
          tabindex="0"
        />
      </div>
      <div class="w-full py-1">
        <OFormSwitch
          name="credentials.euRegion"
          data-test="pagerduty-eu-region-toggle"
          :label="t('alerts.prebuiltDestinations.pagerdutyEuRegion')"
        />
        <span class="text-text-secondary text-xs">
          {{ t("alerts.prebuiltDestinations.pagerdutyEuRegionHelp") }}
        </span>
      </div>
    </template>

    <!-- ServiceNow Fields -->
    <template v-if="destinationType === 'servicenow'">
      <div class="w-1/2 py-1">
        <OFormInput
          name="credentials.instanceUrl"
          data-test="servicenow-instance-url-input"
          :label="t('alerts.prebuiltDestinations.servicenowInstanceUrl')"
          required
          :helpText="t('alerts.prebuiltDestinations.servicenowInstanceUrlHelp')"
          tabindex="0"
        />
      </div>
      <div v-if="servicenowStoreSignIn" class="flex w-full flex-col gap-1 py-1">
        <OText variant="label">{{ t("alerts.prebuiltDestinations.servicenowSignIn") }}</OText>
        <OFormRadioGroup
          name="credentials.authMethod"
          :label="t('alerts.prebuiltDestinations.servicenowSignIn')"
          orientation="horizontal"
          data-test="servicenow-auth-method"
        >
          <ORadio
            value="basic"
            :label="t('alerts.prebuiltDestinations.servicenowSignInBasic')"
            data-test="servicenow-auth-method-basic"
          />
          <ORadio
            value="api_key"
            :label="t('alerts.prebuiltDestinations.servicenowSignInApiKey')"
            data-test="servicenow-auth-method-api-key"
          />
        </OFormRadioGroup>
      </div>
      <div v-if="servicenowUsesApiKey" key="servicenow-api-key" class="w-1/2 py-1">
        <SecretValueFormInput
          name="credentials.apiKeySecret"
          data-test="servicenow-api-key-input"
          :label="t('alerts.prebuiltDestinations.servicenowSignInApiKey')"
          required
          :placeholder="t('alerts.prebuiltDestinations.servicenowPickSecret')"
          tabindex="0"
          :destination-url="servicenowUrl"
          :suggested-name="suggestedName('api_key')"
        />
      </div>
      <div v-if="!servicenowUsesApiKey" key="servicenow-username" class="w-1/2 py-1">
        <OFormInput
          name="credentials.username"
          data-test="servicenow-username-input"
          :label="t('common.username')"
          required
          :helpText="t('alerts.prebuiltDestinations.servicenowUsernameHelp')"
          tabindex="0"
        />
      </div>
      <div v-if="!servicenowUsesApiKey" key="servicenow-password" class="w-1/2 py-1">
        <SecretValueFormInput
          name="credentials.password"
          data-test="servicenow-password-input"
          :label="t('common.password')"
          required
          :refuses-refs="!servicenowStoreSignIn"
          :help-text="t('alerts.prebuiltDestinations.servicenowPasswordHelp')"
          tabindex="0"
          :destination-url="servicenowUrl"
          :suggested-name="suggestedName('password')"
        />
      </div>
      <div class="w-1/2 py-1">
        <OFormInput
          name="credentials.assignmentGroup"
          data-test="servicenow-assignment-group-input"
          :label="t('alerts.prebuiltDestinations.servicenowAssignmentGroup')"
          :helpText="t('alerts.prebuiltDestinations.servicenowAssignmentGroupHelp')"
          tabindex="0"
        />
      </div>
      <div class="w-1/2 py-1">
        <OFormInput
          name="credentials.resolutionCode"
          data-test="servicenow-resolution-code-input"
          :label="t('alerts.prebuiltDestinations.servicenowResolutionCode')"
          :placeholder="raw('Solved (Permanently)')"
          :helpText="t('alerts.prebuiltDestinations.servicenowResolutionCodeHelp')"
          tabindex="0"
        />
      </div>
    </template>

    <!-- Email Fields -->
    <template v-if="destinationType === 'email'">
      <div class="w-1/2 py-1">
        <!-- Recipients must be real accounts, so they are picked rather than
             typed: the options come from the org's users and service accounts,
             rendered as two header groups in one flat option list. -->
        <OFormSelect
          name="credentials.recipients"
          data-test="email-recipients-select"
          :label="t('alerts.prebuiltDestinations.emailRecipients')"
          required
          multiple
          searchable
          :options="emailRecipientOptions"
          labelKey="label"
          valueKey="value"
          :loading="isLoadingRecipients"
          :helpText="t('alerts.prebuiltDestinations.emailRecipientsHelp')"
          tabindex="0"
        />
      </div>
      <!-- CC and Subject fields hidden - not supported by backend Email struct -->
    </template>

    <!-- Opsgenie Fields -->
    <template v-if="destinationType === 'opsgenie'">
      <div class="w-1/2 py-1">
        <OFormInput
          name="credentials.apiKey"
          data-test="opsgenie-api-key-input"
          :label="t('alerts.prebuiltDestinations.opsgenieApiKey')"
          required
          type="password"
          :helpText="t('alerts.prebuiltDestinations.opsgenieApiKeyHelp')"
          tabindex="0"
        />
      </div>
      <div class="w-1/2 py-1">
        <OFormSelect
          name="credentials.priority"
          data-test="opsgenie-priority-select"
          :options="priorityOptions"
          :label="t('alerts.prebuiltDestinations.opsgeniePriority')"
          labelKey="label"
          valueKey="value"
          :helpText="t('alerts.prebuiltDestinations.opsgeniePriorityHelp')"
          tabindex="0"
        />
      </div>
      <div class="w-full py-1">
        <OFormSwitch
          name="credentials.euRegion"
          data-test="opsgenie-eu-region-toggle"
          :label="t('alerts.prebuiltDestinations.opsgenieEuRegion')"
        />
        <span class="text-text-secondary text-xs">
          {{ t("alerts.prebuiltDestinations.opsgenieEuRegionHelp") }}
        </span>
      </div>
    </template>

    <template v-if="destinationType === 'jira'">
      <JiraDestinationFields />
    </template>

    <!-- Test and Preview Actions (plain event-emitting buttons, not form fields). -->
    <div v-if="!hideActions" class="w-full py-3">
      <div class="flex items-center gap-2">
        <OButton
          data-test="destination-preview-button"
          variant="outline"
          size="sm"
          @click="$emit('preview')"
          icon-left="preview"
        >
          {{ t("alerts.preview") }}
        </OButton>
        <OButton
          data-test="destination-test-button"
          :loading="isTesting"
          variant="outline"
          size="sm"
          @click="$emit('test')"
          icon-left="send"
        >
          {{ t("common.test") }}
        </OButton>
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, inject, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import config from "@/aws-exports";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import SlackWebhookFields from "./SlackWebhookFields.vue";
import JiraDestinationFields from "./JiraDestinationFields.vue";
import { useStore } from "vuex";
import usersService from "@/services/users";
import serviceAccountsService from "@/services/service_accounts";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import SecretValueFormInput from "@/components/secrets/SecretValueFormInput.vue";
import SecretRefFormInput from "@/components/secrets/SecretRefFormInput.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import {
  PAGERDUTY_EU_EVENTS_URL,
  PAGERDUTY_US_EVENTS_URL,
} from "@/utils/prebuilt-templates/pagerduty";

// Presentational only: renders the active type's credential OForm* fields into
// the parent AddDestination form (they carry `name="credentials.<key>"` and
// inject the parent's FORM_CONTEXT_KEY). Requiredness + validators live in the
// parent schema (AddDestination.schema → makePrebuiltDestinationSchema), so this
// component owns no form, no schema, and no v-model — the single source of truth
// is the parent form's `credentials` sub-object.
const props = defineProps({
  destinationType: {
    type: String,
    required: true,
  },
  isTesting: {
    type: Boolean,
    default: false,
  },
  hideActions: {
    type: Boolean,
    default: false,
  },
});

defineEmits(["preview", "test"]);

const { t } = useI18nTyped();
const store = useStore();

type FormState = { values: { name?: string; credentials?: Record<string, unknown> } };
const form = inject(FORM_CONTEXT_KEY, null);
const credentials = form?.useStore((s: FormState) => s.values.credentials ?? {});
const nameStore = form?.useStore((s: FormState) => s.values.name);
const suggestedName = (field: string) =>
  suggestSecretName(String(nameStore?.value ?? "") || props.destinationType, field);

// The routing key is a whole-value slot: the server sends it in the body to the region's events URL.
const pagerdutyUrl = computed(() =>
  credentials?.value?.euRegion ? PAGERDUTY_EU_EVENTS_URL : PAGERDUTY_US_EVENTS_URL,
);

const servicenowStoreSignIn = computed(() => config.isEnterprise === "true");
const servicenowUsesApiKey = computed(
  () => servicenowStoreSignIn.value && credentials?.value?.authMethod === "api_key",
);
const servicenowUrl = computed(() => String(credentials?.value?.instanceUrl ?? ""));

// ── Email recipients picker ───────────────────────────────────────────────
// Only real accounts can receive alert emails, so the field offers the org's
// users and service accounts as grouped options instead of free text. Fetched
// lazily on first email render and refetched when the organization changes.

const emailUserEmails = ref<string[]>([]);
const emailServiceAccountEmails = ref<string[]>([]);
const isLoadingRecipients = ref(false);
const recipientsFetchedFor = ref<string | null>(null);

const fetchEmailRecipients = async () => {
  const org = store.state.selectedOrganization.identifier as string;
  isLoadingRecipients.value = true;
  try {
    const [usersRes, saRes] = await Promise.all([
      usersService.orgUsers(org),
      serviceAccountsService.list(org),
    ]);
    const toEmails = (payload: unknown): string[] => {
      const list = Array.isArray(payload) ? payload : [];
      return list
        .map((item: any) => item?.email)
        .filter((email: unknown): email is string => Boolean(email));
    };
    emailUserEmails.value = toEmails(usersRes.data?.data ?? usersRes.data);
    emailServiceAccountEmails.value = toEmails(saRes.data?.data ?? saRes.data);
    recipientsFetchedFor.value = org;
  } catch {
    // A failed fetch leaves the picker empty rather than breaking the form; the
    // required-field rule still stops an empty destination being saved.
    emailUserEmails.value = [];
    emailServiceAccountEmails.value = [];
  } finally {
    isLoadingRecipients.value = false;
  }
};

onMounted(() => {
  if (props.destinationType === "email") void fetchEmailRecipients();
});

watch(
  () => store.state.selectedOrganization.identifier,
  (org) => {
    if (props.destinationType === "email" && recipientsFetchedFor.value !== org) {
      void fetchEmailRecipients();
    }
  },
);

// One flat list: a non-selectable header per account kind, then its emails.
// OSelect renders `header: true` entries as group labels.
const emailRecipientOptions = computed<SelectOption[]>(() => {
  const users = emailUserEmails.value.map((email) => ({
    label: raw(email),
    value: email,
  }));
  const serviceAccounts = emailServiceAccountEmails.value.map((email) => ({
    label: raw(email),
    value: email,
  }));
  const options: SelectOption[] = [];
  if (users.length) {
    options.push({
      label: t("alerts.prebuiltDestinations.emailRecipientsGroupUsers"),
      header: true,
    });
    options.push(...users);
  }
  if (serviceAccounts.length) {
    options.push({
      label: t("alerts.prebuiltDestinations.emailRecipientsGroupServiceAccounts"),
      header: true,
    });
    options.push(...serviceAccounts);
  }
  return options;
});

// PagerDuty severity options — computed so the labels re-resolve on locale change.
const severityOptions = computed(() => [
  { label: t("alerts.prebuiltDestinations.severityCritical"), value: "critical" },
  { label: t("alerts.prebuiltDestinations.severityError"), value: "error" },
  { label: t("alerts.prebuiltDestinations.severityWarning"), value: "warning" },
  { label: t("alerts.prebuiltDestinations.severityInfo"), value: "info" },
]);

// Opsgenie priority options — computed so the labels re-resolve on locale change.
const priorityOptions = computed(() => [
  { label: t("alerts.prebuiltDestinations.priorityP1"), value: "P1" },
  { label: t("alerts.prebuiltDestinations.priorityP2"), value: "P2" },
  { label: t("alerts.prebuiltDestinations.priorityP3"), value: "P3" },
  { label: t("alerts.prebuiltDestinations.priorityP4"), value: "P4" },
  { label: t("alerts.prebuiltDestinations.priorityP5"), value: "P5" },
]);
</script>
