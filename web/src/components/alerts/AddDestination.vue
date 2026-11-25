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
    class="overflow-hidden"
    :title="destination ? t('alert_destinations.updateTitle') : t('alert_destinations.addTitle')"
    title-data-test="add-destination-title"
    :back="{
      label: t('alert_destinations.header'),
      onClick: closeEditor,
    }"
    bleed
  >
    <div class="bg-card-glass-bg flex-1 overflow-x-hidden overflow-y-auto py-2">
      <div v-if="isSlackApp" class="mt-2 flex flex-col gap-4 px-3 pb-4">
        <div v-if="!destination" class="w-full">
          <div class="mb-2 text-sm font-medium">
            {{ t("alert_destinations.destination_type") }}
          </div>
          <PrebuiltDestinationSelector
            :model-value="dtVal"
            :slack-app="slackAppAvailable"
            :unavailable-reason="slackAppUnavailableReason"
            :can-manage-slack="canManageSlack"
            data-test="prebuilt-destination-selector"
            @update:model-value="setDestinationType"
            @select="selectDestinationType"
          />
        </div>
        <SlackAppDestinationForm
          :key="slackAppFormKey"
          :destination="slackAppDestination"
          :templates="templates"
          :confirmation="switchConfirmation"
          @saved="onSlackAppSaved"
          @cancel="closeEditor"
        />
      </div>
      <template v-else>
        <div>
          <OForm :form="form" id="add-destination-form" class="mt-2 mb-1 flex flex-col gap-2 px-3">
            <!-- Destination Type Selection for Alerts (only show in create mode, not edit) -->
            <div v-if="isAlerts && !destination" class="w-full pb-3">
              <div class="mb-2 text-sm font-medium">
                {{ t("alert_destinations.destination_type") }}
              </div>
              <PrebuiltDestinationSelector
                :model-value="dtVal"
                :slack-app="slackAppAvailable"
                :unavailable-reason="slackAppUnavailableReason"
                :can-manage-slack="canManageSlack"
                @update:model-value="setDestinationType"
                :search-query="destinationSearchQuery"
                data-test="prebuilt-destination-selector"
                @select="selectDestinationType"
                @update:search-query="destinationSearchQuery = $event"
              />
            </div>

            <!-- Destination Type and Name Display for Edit Mode -->
            <div v-if="isAlerts && destination && dtVal" class="w-full pb-3">
              <div class="flex gap-3">
                <!-- Destination Type (Read-only) -->
                <div class="w-1/2">
                  <div class="mb-1 text-sm leading-tight font-medium">
                    {{ t("alert_destinations.destination_type") }}
                  </div>
                  <div
                    class="border-card-glass-border rounded-default flex items-center border p-2"
                    data-test="destination-type-readonly"
                  >
                    <OIcon :name="getDestinationTypeIcon(dtVal)" size="md" class="me-2" />
                    <span class="text-sm">{{ getDestinationTypeName(dtVal) }}</span>
                    <OTag type="readonlyFlag" value="readonly" class="ms-2">{{
                      t("alert_destinations.readonly")
                    }}</OTag>
                  </div>
                </div>
                <!-- Destination Name (Read-only) -->
                <div class="w-1/2">
                  <OFormInput
                    data-test="add-destination-name-input"
                    name="name"
                    :label="t('alerts.name')"
                    required
                    readonly
                    disabled
                    tabindex="0"
                  />
                </div>
              </div>
            </div>

            <!-- Prebuilt Destination Form (for alerts only) -->
            <!-- Show for: create mode with destination_type selected OR edit mode for prebuilt destinations -->
            <div
              v-if="
                isAlerts && (isPrebuiltDestination || (isUpdatingDestination && dtVal !== 'custom'))
              "
              class="w-full"
            >
              <SlackDestinationSetup
                v-if="isNewSlackDestination"
                :org-identifier="store.state.selectedOrganization.identifier"
                :is-cloud="isCloudDeployment"
                :is-enterprise="isEnterpriseDeployment"
                @flow-change="handleSlackFlowChange"
                @readiness-change="handleSlackReadinessChange"
              />

              <SlackAppSwitchBanner
                v-if="destination && dtVal === 'slack'"
                :destination="destination"
                class="mb-3"
                @switched="onSlackAppSaved"
              />

              <!-- Name Field for Create Mode -->
              <div v-if="!destination && !isNewSlackDestination" class="w-1/2 pb-3">
                <OFormInput
                  data-test="add-destination-name-input"
                  name="name"
                  :label="t('alerts.name')"
                  :maxlength="256"
                  required
                  tabindex="0"
                />
              </div>

              <PrebuiltDestinationForm
                v-if="dtVal && dtVal !== 'custom' && !isNewSlackDestination"
                :destination-type="dtVal"
                :hide-actions="true"
                :servicenow-store-sign-in="servicenowStoreSignIn"
                :consumer-id="destination?.name ?? ''"
                data-test="prebuilt-form"
                @pick-secret="pickServiceNowSecret"
              />
              <div v-else-if="isUpdatingDestination" class="p-3 text-center">
                <OSpinner size="md" data-test="add-destination-loading-indicator" />
                <div class="text-text-muted mt-2">{{ t("alert_destinations.loadingData") }}</div>
              </div>

              <!-- Template selector for prebuilt destinations -->
              <div
                v-if="
                  dtVal && dtVal !== 'custom' && dtVal !== 'jira' && showPrebuiltAdvancedSettings
                "
                class="w-1/2 py-1"
              >
                <OFormSelect
                  data-test="add-destination-prebuilt-template-select"
                  name="template"
                  :label="t('alert_destinations.template')"
                  :options="prebuiltTemplateOptions"
                  labelKey="label"
                  valueKey="value"
                  tabindex="0"
                />
                <div class="text-text-secondary mt-1 text-xs">
                  {{
                    t("alert_destinations.templateHelp", {
                      type: getDestinationTypeName(dtVal),
                      name: defaultPrebuiltTemplateName,
                    })
                  }}
                </div>
              </div>

              <!-- None of these settings apply to email destinations -->
              <div
                v-if="showPrebuiltAdvancedSettings && dtVal !== 'email' && dtVal !== 'jira'"
                class="mt-3 w-full"
                data-test="prebuilt-additional-settings"
              >
                <div class="py-1 font-semibold">
                  {{ t("alert_destinations.additional_settings") }}
                </div>

                <!-- Custom Headers -->
                <div class="py-2">
                  <div class="pb-1 text-sm font-medium">
                    {{ t("alert_destinations.custom_headers") }}
                  </div>
                  <div v-for="(header, index) in apiHeaders" :key="index" class="flex gap-2 pb-2">
                    <div class="ms-0 w-5/12">
                      <OFormInput
                        :data-test="`add-destination-header-${header['key']}-key-input`"
                        :name="`apiHeaders[${index}].key`"
                        :placeholder="t('alert_destinations.api_header')"
                        :aria-label="t('alert_destinations.api_header')"
                        tabindex="0"
                      />
                    </div>
                    <div class="ms-0 w-5/12">
                      <OFormInput
                        :data-test="`add-destination-header-${header['key']}-value-input`"
                        :name="`apiHeaders[${index}].value`"
                        :placeholder="t('alert_destinations.api_header_value')"
                        :aria-label="t('alert_destinations.api_header_value')"
                        tabindex="0"
                        spellcheck="false"
                      >
                        <template v-if="secretPickerShown" #append>
                          <SecretPicker
                            :consumer-type="secretConsumerType"
                            :consumer-id="destination?.id ?? ''"
                            :data-test="`add-destination-prebuilt-header-${index}-secret-picker`"
                            @pick="(item: SecretPickerItem) => pickSecretIntoHeader(index, item)"
                          />
                        </template>
                      </OFormInput>
                    </div>
                    <div class="ms-0 w-1/6">
                      <OButton
                        :data-test="`add-destination-header-${header['key']}-delete-btn`"
                        class="ms-1"
                        variant="ghost"
                        size="icon-circle-sm"
                        icon-left="delete"
                        :aria-label="t('alert_templates.edit')"
                        @click="deleteApiHeader(index)"
                      >
                        <OTooltip :content="t('alert_templates.edit')" />
                      </OButton>
                      <OButton
                        data-test="add-destination-add-header-btn"
                        v-if="index === apiHeaders.length - 1"
                        class="ms-1"
                        variant="ghost"
                        size="icon-circle-sm"
                        icon-left="add"
                        :aria-label="t('alert_templates.edit')"
                        @click="addApiHeader()"
                      >
                        <OTooltip :content="t('alert_templates.edit')" />
                      </OButton>
                    </div>
                  </div>
                </div>

                <!-- Skip TLS Verify Toggle -->
                <div class="py-2">
                  <OFormSwitch
                    data-test="add-destination-skip-tls-verify-toggle"
                    name="skip_tls_verify"
                    :label="t('alert_destinations.skip_tls_verify')"
                  />
                </div>
              </div>

              <!-- Test Result Display -->
              <DestinationTestResult
                v-if="lastTestResult"
                :result="lastTestResult"
                :is-loading="isTestInProgress"
                data-test="prebuilt-test-result"
                @retry="handleTestDestination"
              />
            </div>

            <!-- Tabs for non-alert destinations OR custom alert destinations -->
            <div v-if="!isAlerts || (isAlerts && dtVal === 'custom')" class="w-full pb-3">
              <div class="app-tabs-container me-2 h-9 w-fit">
                <AppTabs
                  data-test="add-destination-tabs"
                  :tabs="tabs"
                  class="tabs-selection-container"
                  :active-tab="typeVal"
                  @update:active-tab="setType"
                />
              </div>
            </div>
            <div
              v-if="typeVal === 'email' && !getFormattedTemplates.length"
              class="mb-3 flex w-full items-center"
            >
              <div class="me-2 text-sm font-medium">
                {{ t("alert_destinations.noEmailTemplates") }}
              </div>
              <OButton
                variant="outline"
                size="sm"
                data-test="add-destination-create-email-template-btn"
                @click="createEmailTemplate"
                >{{ t("alert_destinations.createEmailTemplate") }}</OButton
              >
            </div>
            <!-- Name + Template row for custom alert destinations -->
            <div v-if="isAlerts && dtVal === 'custom'" class="flex w-full gap-3">
              <div class="w-1/2 py-1">
                <OFormInput
                  data-test="add-destination-name-input"
                  name="name"
                  :label="t('alerts.name')"
                  :maxlength="256"
                  required
                  tabindex="0"
                />
              </div>
              <div class="w-1/2 py-1">
                <OFormSelect
                  data-test="add-destination-template-select"
                  name="template"
                  :label="t('alert_destinations.template')"
                  required
                  :options="getFormattedTemplates"
                  tabindex="0"
                />
              </div>
            </div>
            <!-- Name field for non-alert destinations (pipelines) -->
            <div v-if="!isAlerts" class="w-full py-1">
              <OFormInput
                data-test="add-destination-name-input"
                name="name"
                :label="t('alerts.name')"
                :maxlength="256"
                required
                tabindex="0"
              />
            </div>

            <template
              v-if="
                (isAlerts && dtVal === 'custom' && typeVal === 'http') ||
                (!isAlerts && typeVal === 'http')
              "
            >
              <div class="flex w-full gap-3">
                <div class="w-1/2 py-1">
                  <OFormInput
                    data-test="add-destination-url-input"
                    name="url"
                    :label="t('alert_destinations.url')"
                    required
                    tabindex="0"
                  />
                </div>
                <div class="py-1" :class="{ 'w-1/4': !isAlerts, 'w-1/2': isAlerts }">
                  <OFormSelect
                    data-test="add-destination-method-select"
                    name="method"
                    :label="t('alert_destinations.method')"
                    required
                    :options="apiMethods"
                    tabindex="0"
                  />
                </div>
                <div v-if="!isAlerts" class="w-1/4 py-1">
                  <OFormSelect
                    data-test="add-destination-output-format-select"
                    name="output_format"
                    :label="t('alert_destinations.output_format')"
                    required
                    :options="outputFormats"
                    tabindex="0"
                  />
                </div>
              </div>
              <div class="w-full py-2">
                <div class="py-1 font-semibold">{{ t("alert_destinations.headers") }}</div>
                <div v-for="(header, index) in apiHeaders" :key="index" class="flex gap-2 pb-2">
                  <div class="ms-0 w-5/12" :data-test="`add-destination-header-${index}-key`">
                    <OFormInput
                      :data-test="`add-destination-header-${header['key']}-key-input`"
                      :name="`apiHeaders[${index}].key`"
                      :placeholder="t('alert_destinations.api_header')"
                      :aria-label="t('alert_destinations.api_header')"
                      tabindex="0"
                    />
                  </div>
                  <div
                    class="ms-0 flex w-5/12 flex-nowrap items-start gap-1"
                    :data-test="`add-destination-header-${index}-value`"
                  >
                    <OFormInput
                      class="min-w-0 flex-1"
                      :data-test="`add-destination-header-${header['key']}-value-input`"
                      :name="`apiHeaders[${index}].value`"
                      :placeholder="t('alert_destinations.api_header_value')"
                      :aria-label="t('alert_destinations.api_header_value')"
                      tabindex="0"
                      spellcheck="false"
                    />
                    <SecretPicker
                      v-if="secretPickerShown"
                      :consumer-type="secretConsumerType"
                      :consumer-id="destination?.id ?? ''"
                      :data-test="`add-destination-header-${index}-secret-picker`"
                      @pick="(item: SecretPickerItem) => pickSecretIntoHeader(index, item)"
                    />
                  </div>
                  <div class="ms-0 w-1/6" :data-test="`add-destination-header-${index}-actions`">
                    <OButton
                      :data-test="`add-destination-header-${header['key']}-delete-btn`"
                      class="ms-1"
                      variant="ghost"
                      size="icon-circle-sm"
                      icon-left="delete"
                      :aria-label="t('alert_templates.edit')"
                      @click="deleteApiHeader(index)"
                    >
                      <OTooltip :content="t('alert_templates.edit')" />
                    </OButton>
                    <OButton
                      data-test="add-destination-add-header-btn"
                      v-if="index === apiHeaders.length - 1"
                      class="ms-1"
                      variant="ghost"
                      size="icon-circle-sm"
                      icon-left="add"
                      :aria-label="t('alert_templates.edit')"
                      @click="addApiHeader()"
                    >
                      <OTooltip :content="t('alert_templates.edit')" />
                    </OButton>
                  </div>
                </div>
              </div>
              <div class="w-full py-2">
                <OFormSwitch
                  data-test="add-destination-skip-tls-verify-toggle"
                  name="skip_tls_verify"
                  :label="t('alert_destinations.skip_tls_verify')"
                />
              </div>
              <div
                v-if="isCustomWebhook"
                class="w-1/2 py-2"
                data-test="add-destination-payload-format"
              >
                <OFormSelect
                  data-test="add-destination-payload-format-select"
                  name="payload_format"
                  :label="t('alert_destinations.payloadFormat')"
                  :options="payloadFormatOptions"
                  labelKey="label"
                  valueKey="value"
                  :help-text="t('alert_destinations.payloadFormatHelp')"
                  tabindex="0"
                />
              </div>

              <!-- Test Result Display -->
              <DestinationTestResult
                v-if="isCustomWebhook && lastTestResult"
                :result="lastTestResult"
                :is-loading="isTestInProgress"
                data-test="custom-test-result"
                @retry="handleTestDestination"
              />
            </template>
            <template v-if="typeVal === 'email' && (!isAlerts || dtVal === 'custom')">
              <!-- Recipients are organization users, picked from the list rather
                 than typed: a mistyped address in a free-text field failed
                 silently at delivery time, with nothing in the UI to show for
                 it. Someone who is not a user yet is created in place via the
                 action below the options. -->
              <OFormSelect
                data-test="add-destination-emails-select"
                name="emails"
                :label="t('reports.recipients')"
                required
                multiple
                searchable
                :options="orgUserOptions"
                labelKey="label"
                valueKey="value"
                :loading="isLoadingOrgUsers"
                tabindex="0"
              >
                <template #after-options>
                  <OButton
                    variant="ghost-primary"
                    size="sm"
                    class="w-full justify-start"
                    icon-left="person-add"
                    data-test="add-destination-create-user-btn"
                    @click="openCreateUser"
                  >
                    {{ t("user.add") }}
                  </OButton>
                </template>
              </OFormSelect>
            </template>
          </OForm>
          <div
            v-if="secretConsumer.toBind.value.length || secretConsumer.refusal.value"
            class="flex flex-col gap-3 px-3 pb-3"
          >
            <SecretBindBox
              v-if="secretConsumer.toBind.value.length"
              v-model:pins="secretConsumer.pins.value"
              v-model:allow="secretConsumer.allow.value"
              :items="secretConsumer.toBind.value"
            />
            <SecretSaveRefusal
              v-if="secretConsumer.refusal.value"
              :refusal="secretConsumer.refusal.value"
            />
          </div>
        </div>
        <div
          class="border-border-default flex w-full flex-col gap-3 border-t px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <!-- Left side: Test and Preview buttons (prebuilt and custom Web Hook alert destinations) -->
          <div
            v-if="showPrebuiltFinalActions || isCustomWebhook"
            class="flex flex-wrap items-center gap-2"
          >
            <OButton
              data-test="destination-preview-button"
              variant="outline"
              size="sm"
              icon-left="preview"
              @click="showPreview"
            >
              {{ t("alert_destinations.preview") }}
            </OButton>
            <OButton
              data-test="destination-test-button"
              :loading="isTestInProgress || savedTestRunning"
              :disabled="testNeedsSave"
              variant="outline"
              size="sm"
              icon-left="send"
              @click="handleTestDestination"
            >
              {{ t("alert_destinations.test") }}
            </OButton>
            <span
              v-if="testNeedsSave"
              class="text-text-secondary text-xs"
              data-test="destination-test-save-first"
              >{{ t("secrets.consumer.saveThenTest") }}</span
            >
            <span
              v-else-if="savedTestOutcome"
              class="text-sm"
              :class="savedTestOutcome.ok ? 'text-status-success-text' : 'text-status-error-text'"
              data-test="destination-test-status-only"
              >{{ formatTestOutcome(t, savedTestOutcome) }}</span
            >
          </div>
          <div v-else></div>

          <!-- Right side: Cancel and Save buttons -->
          <div class="flex flex-wrap items-center justify-end gap-2">
            <OButton
              data-test="add-destination-cancel-btn"
              v-close-popup="true"
              variant="outline"
              size="sm-action"
              @click="closeEditor"
              >{{ t("alerts.cancel") }}</OButton
            >
            <OButton
              v-if="(!isNewSlackDestination && dtVal !== 'jira') || showPrebuiltAdvancedSettings"
              data-test="add-destination-submit-btn"
              variant="primary"
              size="sm-action"
              type="submit"
              form="add-destination-form"
              @click="onSaveClick"
              >{{ t("alerts.save") }}</OButton
            >
          </div>
        </div>
      </template>
    </div>

    <!-- Creating a recipient without leaving the destination form. Reuses the
         IAM AddUser component in its drawer form (see its `container` prop) so
         there is one user-creation form in the app, not two. -->
    <AddUser
      v-model:open="showCreateUser"
      container="drawer"
      :roles="createUserRoles"
      :userRole="currentUserRole"
      :isCloud="isCloudDeployment"
      @updated="onUserCreated"
    />

    <!-- Destination Preview Modal -->
    <DestinationPreview
      v-model="showPreviewModal"
      :type="dtVal"
      :template-content="previewContent"
      :show-body="previewShowsBody"
      :generic-sample="isPrebuiltDestination && !previewShowsBody"
      :recipients="previewRecipients"
      data-test="destination-preview-modal"
    />
    <EditorDraftDialogs :draft="destinationDraft" />
  </OPageLayout>
</template>
<script lang="ts" setup>
import { saveDestinationMutation } from "@/services/alert_destination.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation, useQuery } from "@tanstack/vue-query";
import SecretPicker from "@/views/Secrets/SecretPicker.vue";
import SecretBindBox from "@/views/Secrets/SecretBindBox.vue";
import SecretSaveRefusal from "@/views/Secrets/SecretSaveRefusal.vue";
import { refusalFrom, useSecretConsumer } from "@/views/Secrets/useSecretConsumer";
import { formatTestOutcome, savedTestOutcomeOf } from "@/views/Secrets/secretRefs";
import { serverMessage } from "@/views/Secrets/secretErrors";
import secretsService, {
  type SecretBind,
  type SecretPickerItem,
  type StatusOnlyOutcome,
} from "@/services/secrets";
import { secretStoreStatusQuery } from "@/services/secrets.queries";
import { ref, computed, nextTick, onBeforeMount, onActivated, onMounted, watch } from "vue";
import type { PropType } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import type { Template, Headers, DestinationPayload } from "@/ts/interfaces";
import { useRouter } from "vue-router";
import AppTabs from "@/components/common/AppTabs.vue";
import config from "@/aws-exports";
import usersService from "@/services/users";
import AddUser from "@/components/iam/users/AddUser.vue";
import { useReo } from "@/services/reodotdev_analytics";
import {
  requestErrorMessage,
  usePrebuiltDestinations,
  type SlackSetupMetadata,
} from "@/composables/usePrebuiltDestinations";
import { detectPrebuiltType, getPrebuiltConfig } from "@/utils/prebuilt-templates";
import { isValidSlackWebhookUrl } from "@/utils/prebuilt-templates/slack";
import { jiraCredentialsFromMetadata } from "@/utils/prebuilt-templates/jira";
import { PAGERDUTY_EU_EVENTS_URL } from "@/utils/prebuilt-templates/pagerduty";
import {
  SERVICENOW_API_KEY_HEADER,
  servicenowCredentials,
  servicenowSavedCredentials,
  servicenowSignIn,
  servicenowSignInPayload,
} from "@/utils/prebuilt-templates/servicenow";
import { DEFAULT_SLACK_APP_NAME } from "@/utils/slackManifest";
import PrebuiltDestinationForm from "./PrebuiltDestinationForm.vue";
import { prebuiltDestinationDefaults } from "./PrebuiltDestinationForm.schema";
import PrebuiltDestinationSelector from "./PrebuiltDestinationSelector.vue";
import DestinationTestResult from "./DestinationTestResult.vue";
import DestinationPreview from "./DestinationPreview.vue";
import SlackDestinationSetup from "./SlackDestinationSetup.vue";
import SlackAppDestinationForm from "./SlackAppDestinationForm.vue";
import SlackAppSwitchBanner from "./SlackAppSwitchBanner.vue";
import { readSlackOrgConfig } from "@/utils/slackSettings";
import { orgAdminFlag } from "@/components/ai-assistant/share/chatShare";
import type { SlackDisabledReason } from "@/types/slack";
import {
  isSlackAppDestination,
  switchToSlackApp,
  type SlackAppDestination,
} from "@/utils/slackAppDestination";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOForm, type FormFieldPath } from "@/lib/forms/Form/useOForm";
import {
  makeAddDestinationSchema,
  addDestinationDefaults,
  type AddDestinationForm,
} from "./AddDestination.schema";
import { useEditorDraft } from "@/composables/useEditorDraft";
import { urlCarriesCredential } from "@/utils/drafts/urlCredentials";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";

const props = defineProps({
  templates: {
    type: Array as PropType<Template[]>,
    default: () => [],
  },
  destination: {
    type: Object as PropType<DestinationPayload | null>,
    default: null,
  },
  isAlerts: {
    type: Boolean,
    default: true,
  },
});
const emit = defineEmits(["get:destinations", "cancel:hideform"]);
const apiMethods = ["get", "post", "put"].map((m) => ({ label: raw(m.toUpperCase()), value: m }));
const outputFormats = ["json", "ndjson"].map((f) => ({
  label: raw(f.toUpperCase()),
  value: f,
}));
const store = useStore();
const { t } = useI18nTyped();

// ── Email recipients ──────────────────────────────────────────────────────
// Recipients are organization users, so the picker needs the org's user list.

const orgUsers = ref<{ label: I18nText; value: string }[]>([]);
const isLoadingOrgUsers = ref(false);
const showCreateUser = ref(false);
// Role choices for the create-user drawer, from the same endpoint the IAM
// users page uses — the org decides what roles exist, not this form.
const createUserRoles = ref<{ label: I18nText; value: string }[]>([]);
const currentUserRole = ref("admin");

const orgUserOptions = computed(() => orgUsers.value);
const isCloudDeployment = computed(() => config.isCloud === "true");
const isEnterpriseDeployment = computed(() => config.isEnterprise === "true");

// OSS has neither the OAuth backend nor the enterprise manifest flow, so webhook is the only option.
const defaultSlackSetupMethod = (): "oauth" | "manifest" | "webhook" => {
  if (isCloudDeployment.value) return "oauth";
  return isEnterpriseDeployment.value ? "manifest" : "webhook";
};

const fetchOrgUsers = async () => {
  isLoadingOrgUsers.value = true;
  try {
    const res = await usersService.orgUsers(store.state.selectedOrganization.identifier);
    const list = res.data?.data ?? res.data ?? [];

    orgUsers.value = list
      .filter((user: any) => user?.email)
      .map((user: any) => ({ label: raw(user.email), value: user.email }));

    // AddUser gates which roles the operator may grant on the CURRENT user's
    // role; it comes off this same response, as it does on the IAM page.
    const me = list.find(
      (user: any) => user?.email?.toLowerCase() === store.state.userInfo?.email?.toLowerCase(),
    );
    if (me?.role) currentUserRole.value = String(me.role).toLowerCase();
  } catch {
    // A failed fetch leaves the picker empty rather than breaking the form. The
    // required-field rule still stops an empty destination being saved.
    orgUsers.value = [];
  } finally {
    isLoadingOrgUsers.value = false;
  }
};

const fetchCreateUserRoles = async () => {
  try {
    const res = await usersService.getRoles(store.state.selectedOrganization.identifier);
    createUserRoles.value = Array.isArray(res.data)
      ? res.data.map((role: any) => ({ label: raw(role.label ?? role), value: role.value ?? role }))
      : [];
  } catch {
    createUserRoles.value = [];
  }
};

const openCreateUser = () => {
  showCreateUser.value = true;
};

/**
 * Refresh the list after a user is created and select the new address, so the
 * round-trip ends where the user was going: a recipient chosen.
 */
const onUserCreated = async (created?: any) => {
  showCreateUser.value = false;
  const known = new Set(orgUsers.value.map((option) => option.value));

  await fetchOrgUsers();

  const added = created?.email ?? orgUsers.value.find((option) => !known.has(option.value))?.value;
  if (!added) return;

  const current = (form.state.values.emails ?? []) as string[];
  if (!current.includes(added)) {
    form.setFieldValue("emails", [...current, added]);
  }
};

const { track } = useReo();

// Single form for custom, pipeline and prebuilt destinations (credentials are
// `credentials.*` fields); saveDestination dispatches by type.
const addDestinationSchema = makeAddDestinationSchema(
  t,
  props.isAlerts,
  () => servicenowStoreSignIn.value,
);
const form = useOForm({
  defaultValues: addDestinationDefaults(),
  schema: addDestinationSchema,
  onSubmit: (value: AddDestinationForm) => saveDestination(value),
});

// Single submit entry-point: prebuilt types save via handlePrebuiltSave, custom/
// pipeline via saveCustomDestination. Returned so OForm awaits the real save (the
// footer Save spinner spans it).
function saveDestination(value: AddDestinationForm): Promise<void> | undefined {
  if (blockOnPendingReentries()) return undefined;
  return isPrebuiltDestination.value ? handlePrebuiltSave(value) : saveCustomDestination(value);
}

// Reactive reads of the discriminators + the api-headers array.
const dtVal = form.useStore((s: any) => s.values.destination_type as string);
const typeVal = form.useStore((s: any) => s.values.type as string);
const apiHeaders = form.useStore(
  (s: any) => (s.values.apiHeaders ?? []) as { key: string; value: string }[],
);
const urlVal = form.useStore((state: { values: AddDestinationForm }) => state.values.url);
const methodVal = form.useStore((state: { values: AddDestinationForm }) => state.values.method);
const templateVal = form.useStore((state: { values: AddDestinationForm }) => state.values.template);
const skipTlsVerifyVal = form.useStore(
  (state: { values: AddDestinationForm }) => state.values.skip_tls_verify,
);
const slackSetupMethod = form.useStore(
  (state: { values: AddDestinationForm }) => state.values.slack_setup_method,
);
const slackTeamId = form.useStore(
  (state: { values: AddDestinationForm }) => state.values.slack_team_id,
);
const slackTeamName = form.useStore(
  (state: { values: AddDestinationForm }) => state.values.slack_team_name,
);
const slackChannelId = form.useStore(
  (state: { values: AddDestinationForm }) => state.values.slack_channel_id,
);
const slackManifestReady = ref(false);
const originalSlackWebhookUrl = ref("");

const isUpdatingDestination = ref(false);

const orgId = useOrgId();
// One mutation for both branches: the caller picks create vs update, the
// declaration owns the cache consequence.
const saveDestinationWrite = useMutation(() =>
  saveDestinationMutation(orgId.value, () => isUpdatingDestination.value),
);
const router = useRouter();

// The picker only appears once every node can bind refs, so a bind it offers can succeed.
const secretStatus = useQuery(() =>
  Object.assign(secretStoreStatusQuery(orgId.value), {
    enabled: !!orgId.value && config.isEnterprise == "true",
  }),
);
const secretPickerShown = computed(() => secretStatus.data.value?.store_ready === true);
// The store refuses binds in a super cluster, so ServiceNow keeps its typed form there (D1).
const servicenowStoreSignIn = computed(
  () => secretPickerShown.value && secretStatus.data.value?.mode !== "super_cluster",
);
// Prebuilt credentials sub-object (`credentials.*`), read reactively for the
// Preview/Test buttons.
const prebuiltCredentials = form.useStore(
  (s: any) => (s.values.credentials ?? {}) as Record<string, any>,
);
// A ServiceNow store method has no draft test: the draft Test request carries no metadata (D13).
// Test, Preview and Save all see the method choice only while the store gate is open (D1).
const gatedCredentials = computed(() =>
  dtVal.value === "servicenow"
    ? servicenowCredentials(prebuiltCredentials.value, servicenowStoreSignIn.value)
    : prebuiltCredentials.value,
);
const servicenowFromStore = computed(
  () => dtVal.value === "servicenow" && servicenowSignIn(gatedCredentials.value) !== "typed",
);
// Only the active method's secret is saved, so only it is bound.
const servicenowRefTexts = computed(() => {
  if (!servicenowFromStore.value) return [];
  const signIn = servicenowSignInPayload(gatedCredentials.value);
  return [...Object.values(signIn.headers), ...Object.values(signIn.metadata)];
});

const secretConsumerType = computed(() =>
  props.isAlerts ? ("alert_destination" as const) : ("pipeline_destination" as const),
);
const secretRefTexts = computed(() => [
  urlVal.value,
  ...apiHeaders.value.map((h) => h.value),
  ...servicenowRefTexts.value,
]);
// A ServiceNow secret is pinned to the instance, which lives in its credentials, not in `url`.
const secretRefUrl = computed(() =>
  dtVal.value === "servicenow" ? String(prebuiltCredentials.value.instanceUrl ?? "") : urlVal.value,
);
const secretConsumer = useSecretConsumer(
  orgId,
  secretConsumerType,
  secretRefTexts,
  secretRefUrl,
  computed(() => props.destination?.id),
);
const formIsDirty = form.useStore((s: any) => !!s.isDirty);
// A draft that carries a store ref is refused before any decryption, so test only saved, unchanged ones.
const testNeedsSave = computed(
  () =>
    ((isCustomWebhook.value && secretConsumer.hasRef.value) || servicenowFromStore.value) &&
    (!props.destination || formIsDirty.value),
);
const savedTestOutcome = ref<(StatusOnlyOutcome & { message?: string }) | null>(null);
const savedTestRunning = ref(false);

const pickSecretIntoHeader = (index: number, item: SecretPickerItem) => {
  const current = apiHeaders.value[index]?.value;
  form.setFieldValue(
    `apiHeaders[${index}].value` as FormFieldPath<AddDestinationForm>,
    secretConsumer.insert(current, item) as never,
  );
  secretConsumer.refusal.value = null;
};

// Prebuilt destinations composable
const {
  availableTypes,
  testDestination,
  createDestination,
  updateDestination,
  generatePreview,
  renderTemplateBody,
  testCustomDestination,
  isTestInProgress,
  lastTestResult,
  clearTestResult,
} = usePrebuiltDestinations();

// A sign-in field holds exactly one reference, so a pick replaces it rather than appending.
const pickServiceNowSecret = (field: string, item: SecretPickerItem) => {
  form.setFieldValue(
    `credentials.${field}` as FormFieldPath<AddDestinationForm>,
    secretConsumer.insert("", item) as never,
  );
  secretConsumer.refusal.value = null;
};
const destinationSearchQuery = ref("");
const showPreviewModal = ref(false);
const previewContent = ref("");
const previewShowsBody = ref(false);
const previewRecipients = computed(() =>
  Array.isArray(prebuiltCredentials.value.recipients) ? prebuiltCredentials.value.recipients : [],
);

// A test result is stale once anything it was sent with changes; an in-flight
// test is discarded too.
watch(
  [prebuiltCredentials, typeVal, urlVal, methodVal, templateVal, skipTlsVerifyVal, apiHeaders],
  () => {
    if (lastTestResult.value || isTestInProgress.value) clearTestResult();
  },
  { deep: true },
);

// The Slack app type has its own form: no URL, method or headers to fill.
const isSlackApp = computed(
  () =>
    props.isAlerts &&
    (!!switchDraft.value ||
      (props.destination ? isSlackAppDestination(props.destination) : dtVal.value === "slack_app")),
);
const slackAppAvailable = computed(
  () =>
    props.isAlerts &&
    (isEnterpriseDeployment.value || isCloudDeployment.value) &&
    readSlackOrgConfig(store.state.zoConfig).enabled,
);
// An OSS build serves no reason of its own, so its edition is the reason.
const slackAppUnavailableReason = computed<SlackDisabledReason>(() => {
  if (!isEnterpriseDeployment.value && !isCloudDeployment.value) return "edition";
  return readSlackOrgConfig(store.state.zoConfig).reason ?? "edition";
});
const canManageSlack = computed(() => orgAdminFlag(store.state) === true);
const switchQuery = computed(() => router.currentRoute?.value.query ?? {});
const switchDraft = computed(() => {
  const q = switchQuery.value;
  if (
    !props.destination ||
    q.name !== props.destination.name ||
    typeof q.slack_app_installation !== "string"
  )
    return null;
  const metadata = props.destination.metadata;
  return switchToSlackApp(
    {
      ...props.destination,
      metadata: typeof metadata === "string" ? metadata : JSON.stringify(metadata ?? {}),
    },
    q.slack_app_installation,
  );
});
const switchConfirmation = computed(() => {
  const q = switchQuery.value;
  if (!switchDraft.value || typeof q.slack_app_refusal !== "string") return undefined;
  return {
    code: q.slack_app_refusal,
    team: String(q.slack_app_team ?? ""),
    destination: String(q.slack_app_room ?? ""),
  };
});
const slackAppDestination = computed(
  () =>
    switchDraft.value ??
    (props.destination && isSlackAppDestination(props.destination)
      ? (props.destination as unknown as SlackAppDestination)
      : null),
);
// The form seeds its values and confirm flags once, so a Review of another destination must remount it.
const slackAppFormKey = computed(
  () => `${slackAppDestination.value?.name ?? ""}:${switchConfirmation.value?.code ?? ""}`,
);
const onSlackAppSaved = (): void => {
  emit("get:destinations");
  emit("cancel:hideform");
};

const isNewSlackDestination = computed(
  () => props.isAlerts && !props.destination && dtVal.value === "slack",
);
const isSlackOAuthFlow = computed(
  () => isNewSlackDestination.value && slackSetupMethod.value === "oauth",
);
const isSlackManifestFlow = computed(
  () => isNewSlackDestination.value && slackSetupMethod.value === "manifest",
);
const isSlackOAuthConnected = computed(() => {
  const webhookUrl = prebuiltCredentials.value.webhookUrl;
  const channel = prebuiltCredentials.value.channel;
  return (
    typeof webhookUrl === "string" &&
    isValidSlackWebhookUrl(webhookUrl) &&
    typeof channel === "string" &&
    channel.trim().length > 0 &&
    slackTeamId.value.trim().length > 0 &&
    slackTeamName.value.trim().length > 0 &&
    slackChannelId.value.trim().length > 0
  );
});
// Jira lists its projects and issue types only after Connect, so nothing past them shows before.
const isJiraReady = computed(
  () =>
    !!prebuiltCredentials.value.connectedAs &&
    !!prebuiltCredentials.value.projectKey &&
    !!prebuiltCredentials.value.issueTypeId &&
    !!prebuiltCredentials.value.createMeta,
);
const showPrebuiltAdvancedSettings = computed(() => {
  if (props.isAlerts && dtVal.value === "jira") return isJiraReady.value;
  if (isSlackOAuthFlow.value) return isSlackOAuthConnected.value;
  if (isSlackManifestFlow.value) return slackManifestReady.value;
  return true;
});
const showPrebuiltFinalActions = computed(
  () =>
    props.isAlerts &&
    (isPrebuiltDestination.value || (isUpdatingDestination.value && dtVal.value !== "custom")) &&
    showPrebuiltAdvancedSettings.value,
);
const isCustomWebhook = computed(
  () => props.isAlerts && dtVal.value === "custom" && typeVal.value === "http",
);
const payloadFormatOptions = computed(() => [
  { label: t("alert_destinations.payloadFormatAuto"), value: "auto" },
  { label: t("alert_destinations.payloadFormatLegacy"), value: "legacy" },
  { label: t("alert_destinations.payloadFormatRendered"), value: "rendered" },
]);
const handleSlackFlowChange = (): void => {
  clearTestResult();
};
const handleSlackReadinessChange = (ready: boolean): void => {
  slackManifestReady.value = ready;
};

const issuePathToName = (path: readonly PropertyKey[]): string =>
  path.reduce<string>(
    (name, segment) =>
      typeof segment === "number"
        ? `${name}[${segment}]`
        : name
          ? `${name}.${String(segment)}`
          : String(segment),
    "",
  );

const formValues = form.useStore((state: { values: AddDestinationForm }) => state.values);
watch(
  formValues,
  () => {
    const result = addDestinationSchema.safeParse(form.state.values);
    const invalidFields = new Set(
      result.success ? [] : result.error.issues.map((issue) => issuePathToName(issue.path)),
    );

    for (const field of Object.keys(
      form.state.fieldMeta ?? {},
    ) as FormFieldPath<AddDestinationForm>[]) {
      const meta = form.getFieldMeta(field);
      if (meta && (meta.errors?.length ?? 0) > 0 && !invalidFields.has(field)) {
        form.setFieldMeta(field, { ...meta, errorMap: {} });
      }
    }

    if (result.success) {
      const errorMap = (form.state.errorMap ?? {}) as Record<string, unknown>;
      if (errorMap.onDynamic != null) {
        form.setErrorMap({ onDynamic: undefined });
      }
    }
  },
  { deep: true },
);

// When no destination-type card is chosen yet, `destination_type` is empty so the
// schema rejects on name/url — but those fields aren't mounted until a card is
// picked, so the errors have nowhere to render and the click looks dead. Toast a
// fill-required message to cover that no-type-selected state.
const onSaveClick = () => {
  if (props.isAlerts && !props.destination && !dtVal.value) {
    toast({
      variant: "error",
      message: t("common.fillRequiredFields"),
      timeout: 1500,
    });
  }
};

// Bridge helpers for the non-<input> discriminators.
const setDestinationType = (v: string) => form.setFieldValue("destination_type", v ?? "");
const setType = (v: string) => form.setFieldValue("type", v);

const tabs = computed(() => {
  // In edit mode for custom destinations, only show the tab for the current type
  if (isUpdatingDestination.value && dtVal.value === "custom") {
    const currentType = typeVal.value;

    // Only return the tab matching the current destination type
    if (currentType === "http") {
      return [{ label: t("alerts.webhook"), value: "http", icon: "webhook" }];
    } else if (currentType === "email") {
      return [{ label: t("alerts.email"), value: "email", icon: "mail" }];
    }
  }

  // In create mode, show all tabs
  const tabs = [
    { label: t("alerts.webhook"), value: "http", icon: "webhook" },
    { label: t("alerts.email"), value: "email", icon: "mail" },
  ];

  return tabs;
});

// Check if current destination type is prebuilt
const isPrebuiltDestination = computed(() => {
  return !!(dtVal.value && dtVal.value !== "custom");
});

// Helper methods for displaying destination type in edit mode
const getDestinationTypeName = (typeId: string) => {
  const type = availableTypes.value.find((t) => t.id === typeId);
  return type ? type.name : typeId;
};

const getDestinationTypeIcon = (typeId: string) => {
  const iconMap: Record<string, string> = {
    slack: "chat",
    discord: "forum",
    msteams: "groups",
    email: "email",
    pagerduty: "warning",
    opsgenie: "notifications_active",
    servicenow: "support_agent",
    jira: "assignment",
    custom: "settings",
  };
  return iconMap[typeId] || "webhook";
};

onActivated(() => setupDestinationData());
onBeforeMount(async () => {
  setupDestinationData();
  await Promise.all([fetchOrgUsers(), fetchCreateUserRoles()]);
});

// Watch for destination prop changes (important for edit mode dialog)
watch(
  () => props.destination,
  (newDest) => {
    if (newDest && newDest.name) {
      // Only run setup when destination has actual data (name is a good indicator)
      setupDestinationData();
    }
  },
  { deep: true },
);

const setupDestinationData = () => {
  originalSlackWebhookUrl.value = "";
  if (props.destination && isSlackAppDestination(props.destination)) {
    isUpdatingDestination.value = true;
    return;
  }
  if (props.destination) {
    isUpdatingDestination.value = true;
    // Resolve the destination_type discriminator FIRST; setDestType only records
    // the choice, which rides into the single form.reset(record) below.
    let destType = "";
    const setDestType = (v: string) => {
      destType = v;
    };

    const destHeaders: Record<string, any> = props.destination.headers || {};

    setDestType(detectPrebuiltType(props.destination) ?? "custom");

    // Parse metadata if it's a string
    let parsedMetadata: any = null;
    if (props.destination.metadata) {
      try {
        parsedMetadata =
          typeof props.destination.metadata === "string"
            ? JSON.parse(props.destination.metadata)
            : props.destination.metadata;
      } catch (e) {
        console.error("Failed to parse destination metadata:", e);
      }
    }

    // Edit-prefill: seed via a single form.reset(record), not a per-field
    // setFieldValue loop — reset() also clears field meta, whereas a setFieldValue
    // loop leaves every prefilled field marked dirty/touched with stale errors, and
    // this runs again on every onActivated. Start from the defaults so every key is
    // present, then overlay the record.
    const hasSavedSlackOAuthMetadata =
      destType === "slack" &&
      parsedMetadata?.setup_method === "oauth" &&
      typeof parsedMetadata.slack_team_id === "string" &&
      parsedMetadata.slack_team_id.trim().length > 0 &&
      typeof parsedMetadata.slack_team_name === "string" &&
      parsedMetadata.slack_team_name.trim().length > 0 &&
      typeof parsedMetadata.slack_channel_id === "string" &&
      parsedMetadata.slack_channel_id.trim().length > 0;
    const hasSavedSlackManifestMetadata =
      destType === "slack" &&
      parsedMetadata?.setup_method === "manifest" &&
      typeof parsedMetadata.slack_app_name === "string" &&
      parsedMetadata.slack_app_name.trim().length > 0;

    const record: AddDestinationForm = {
      ...addDestinationDefaults(),
      destination_type: destType,
      name: props.destination.name,
      url: props.destination.url ?? "",
      method: props.destination.method ?? "post",
      skip_tls_verify: props.destination.skip_tls_verify ?? false,
      payload_format: storedPayloadFormat(parsedMetadata),
      template: props.destination.template ?? "",
      emails: props.destination?.emails ?? [],
      type: props.destination.type || "http",
      slack_setup_method: hasSavedSlackOAuthMetadata
        ? "oauth"
        : hasSavedSlackManifestMetadata
          ? "manifest"
          : "webhook",
      slack_app_name: hasSavedSlackManifestMetadata
        ? parsedMetadata.slack_app_name.trim()
        : DEFAULT_SLACK_APP_NAME,
      slack_team_id: hasSavedSlackOAuthMetadata ? parsedMetadata.slack_team_id : "",
      slack_team_name: hasSavedSlackOAuthMetadata ? parsedMetadata.slack_team_name : "",
      slack_channel_id: hasSavedSlackOAuthMetadata ? parsedMetadata.slack_channel_id : "",
      // Prebuilt credentials, typed to the active type's fields. Custom → {}.
      credentials:
        destType && destType !== "custom"
          ? prebuiltDestinationDefaults(destType, extractPrebuiltCredentials(destType))
          : {},
    };
    // Names the saved destination whose token the server reuses while the token stays empty.
    if (destType === "jira") record.credentials.savedDestination = props.destination.name;

    // Only CUSTOM headers reach the UI array; system/prebuilt ones stay implicit.
    // When there are none, the default apiHeaders row is kept. Custom and
    // pipeline destinations show every header: save rebuilds headers from the
    // rows alone, so a hidden row would be deleted.
    if (Object.keys(destHeaders).length) {
      const systemHeaders =
        props.isAlerts && destType && destType !== "custom"
          ? ["Content-Type", "Authorization", "X-Routing-Key"]
          : [];
      // The API key method owns this header; a hand-added one on an older destination stays a row.
      if (destType === "servicenow" && parsedMetadata?.servicenow_auth === "api_key") {
        systemHeaders.push(SERVICENOW_API_KEY_HEADER);
      }
      const customHeadersOnly = Object.entries(destHeaders).filter(
        ([key]) => !systemHeaders.includes(key),
      );
      if (customHeadersOnly.length > 0) {
        record.apiHeaders = customHeadersOnly.map(([key, value]) => ({
          key,
          value: value as string,
        }));
      }
    }

    // Only override the default when the saved destination carries one.
    if (props.destination.output_format) {
      record.output_format = props.destination.output_format;
    }

    if (destType === "slack") {
      originalSlackWebhookUrl.value = (props.destination.url ?? "").trim();
    }

    // Template name is stored/displayed as-is (e.g. "prebuilt_slack") — the
    // dropdown's first option carries that value, so edit mode matches automatically.
    form.reset(record);
  }
};

// Rebuild the credential sub-object for an existing prebuilt destination from its
// persisted shape (metadata `credential_*` vars, url/emails, and the auth headers
// where sensitive values live). Pure over props.destination — used to seed the
// single form.reset(record) in edit mode.
const extractPrebuiltCredentials = (typeId: string): Record<string, any> => {
  const credentials: Record<string, any> = {};
  if (!props.destination) return credentials;

  // Step 1: Parse metadata and remove the credential_ prefix. `metadata` is not
  // on the DestinationPayload type but is present on saved records at runtime.
  const rawMetadata = props.destination.metadata;
  let savedMetadata: Record<string, unknown> = {};
  if (rawMetadata) {
    try {
      const metadata = typeof rawMetadata === "string" ? JSON.parse(rawMetadata) : rawMetadata;
      savedMetadata = metadata;
      Object.entries(metadata).forEach(([key, value]) => {
        if (key.startsWith("credential_")) {
          credentials[key.replace("credential_", "")] = value;
        } else if (key === "routing_key") {
          // PagerDuty stores the integration key as the bare `routing_key`
          // metadata variable (substituted into the request body).
          credentials.integrationKey = value;
        } else if (typeId === "pagerduty" && key === "severity") {
          credentials.severity = value;
        }
      });
      if (typeId === "jira") Object.assign(credentials, jiraCredentialsFromMetadata(metadata));
    } catch (e) {
      console.error("Failed to parse destination metadata:", e);
    }
  }

  // Step 2: Restore sensitive fields from destination properties.
  // webhookUrl is stored in the url field for webhook-based destinations.
  if (props.destination.url) {
    credentials.webhookUrl = props.destination.url;
  }
  if (typeId === "jira") {
    credentials.url = props.destination.url ?? "";
  }
  // For ServiceNow, instanceUrl is the base URL.
  if (typeId === "servicenow" && props.destination.url) {
    credentials.instanceUrl = props.destination.url;
  }
  // For email destinations, recipients are in the emails field. The picker holds
  // a string[], so pass the array through untouched (a legacy string is split by
  // the credential defaults).
  if (typeId === "email" && props.destination.emails) {
    credentials.recipients = props.destination.emails;
  }
  // PagerDuty: integrationKey from routing_key metadata above; fall back to the
  // X-Routing-Key header for older destinations.
  if (
    typeId === "pagerduty" &&
    !credentials.integrationKey &&
    props.destination.headers?.["X-Routing-Key"]
  ) {
    credentials.integrationKey = props.destination.headers["X-Routing-Key"];
  }
  if (typeId === "pagerduty") {
    credentials.euRegion = props.destination.url === PAGERDUTY_EU_EVENTS_URL;
  }
  // Opsgenie: apiKey is in the Authorization header.
  if (typeId === "opsgenie" && props.destination.headers?.["Authorization"]) {
    const authHeader = props.destination.headers["Authorization"];
    if (authHeader.startsWith("GenieKey ")) {
      credentials.apiKey = authHeader.replace("GenieKey ", "");
    }
  }
  // ServiceNow: username:password are in the Basic auth Authorization header.
  if (typeId === "servicenow" && props.destination.headers?.["Authorization"]) {
    const authHeader = props.destination.headers["Authorization"];
    if (authHeader.startsWith("Basic ")) {
      try {
        const decoded = atob(authHeader.replace("Basic ", ""));
        const colonIndex = decoded.indexOf(":");
        if (colonIndex > 0) {
          credentials.username = decoded.substring(0, colonIndex);
          credentials.password = decoded.substring(colonIndex + 1);
        }
      } catch {
        // Can't decode — leave credential fields blank.
      }
    }
  }
  if (typeId === "servicenow") {
    Object.assign(
      credentials,
      servicenowSavedCredentials(savedMetadata, props.destination.headers ?? {}),
    );
  }
  // Non-sensitive fields (severity, priority, assignmentGroup, username, …) are
  // restored from metadata via Step 1. Sensitive fields containing "password",
  // "key", or "token" are NOT persisted to metadata for security.
  return credentials;
};

const getFormattedTemplates = computed(() =>
  props.templates
    .filter((template) => {
      if (typeVal.value === "email" && (template.type === "email" || template.kind === "content"))
        return true;
      else if (typeVal.value !== "email") return true;
      return false;
    })
    .map((template) => template.name),
);

// The prebuilt template for this destination type, sourced from the API
// (isPrebuilt: true). Falls back to the constructed name if the API hasn't
// returned it yet (e.g. templates list still loading).
const templateNameFor = (type: string): string => {
  if (!type || type === "custom") return "";
  const expectedName = `prebuilt_${type}`;
  const fromApi = props.templates.find((tpl) => tpl.isPrebuilt && tpl.name === expectedName);
  return fromApi?.name ?? expectedName;
};

const defaultPrebuiltTemplateName = computed(() => templateNameFor(dtVal.value));

const pickedPrebuiltTemplate = computed(() =>
  isPrebuiltDestination.value &&
  templateVal.value &&
  templateVal.value !== defaultPrebuiltTemplateName.value
    ? templateVal.value
    : undefined,
);

// A Content template fits every transport, so every prebuilt type offers it.
const UNIFIED_DEFAULT_TEMPLATE_NAME = "prebuilt_default";

// Other prebuilt types are excluded to prevent cross-type mismatches.
const prebuiltTemplateOptions = computed(() => {
  const isEmailType = dtVal.value === "email";
  const matching = props.templates.filter((template) => {
    if (template.isPrebuilt) return false;
    if (isEmailType) return template.type === "email" || template.kind === "content";
    return template.type !== "email";
  });

  const options: { label: I18nText; value: string }[] = [];

  if (defaultPrebuiltTemplateName.value) {
    const defaultLabel = t("alert_destinations.templateDefaultOption", {
      name: defaultPrebuiltTemplateName.value,
    });
    options.push({ label: raw(defaultLabel), value: defaultPrebuiltTemplateName.value });
  }

  options.push({
    label: raw(
      t("alert_destinations.templateUnifiedDefaultOption", {
        name: UNIFIED_DEFAULT_TEMPLATE_NAME,
      }),
    ),
    value: UNIFIED_DEFAULT_TEMPLATE_NAME,
  });

  matching.forEach((template) => {
    options.push({ label: raw(template.name), value: template.name });
  });

  return options;
});

// Select destination type (prebuilt or custom) — bridges the card grid choice
// into the form and swaps the discriminated branch WITHOUT carrying stale
// inactive-branch values into the save.
const selectDestinationType = (type: string) => {
  form.setFieldValue("destination_type", type);
  clearTestResult();
  if (type === "slack_app") return;
  slackManifestReady.value = false;

  if (type === "custom") {
    // Switch to custom mode — clear any prebuilt credentials.
    form.setFieldValue("credentials", {});
    form.setFieldValue("type", "http");
    form.setFieldValue("url", "");
    form.setFieldValue("template", "");
  } else {
    // Seed a fresh, per-type credential sub-object (defaults for that type) so
    // switching types never carries stale credential keys into the save.
    form.setFieldValue(
      "credentials",
      prebuiltDestinationDefaults(type, type === "servicenow" ? { authMethod: "basic" } : {}),
    );
    form.setFieldValue("type", type === "email" ? "email" : "http");
    form.setFieldValue("template", templateNameFor(type));
    if (type === "slack") {
      form.setFieldValue("slack_setup_method", defaultSlackSetupMethod());
      form.setFieldValue("slack_app_name", DEFAULT_SLACK_APP_NAME);
      form.setFieldValue("slack_team_id", "");
      form.setFieldValue("slack_team_name", "");
      form.setFieldValue("slack_channel_id", "");
    }
  }
};

// Handle prebuilt and custom Web Hook destination tests
const handleTestDestination = async () => {
  if ((isCustomWebhook.value && secretConsumer.hasRef.value) || servicenowFromStore.value) {
    if (testNeedsSave.value || !props.destination) return;
    savedTestRunning.value = true;
    savedTestOutcome.value = null;
    secretConsumer.refusal.value = null;
    try {
      const res = await secretsService.testSavedDestination(
        orgId.value,
        props.destination.name,
        templateVal.value || undefined,
      );
      savedTestOutcome.value = savedTestOutcomeOf(res.data);
    } catch (err) {
      const refusal = refusalFrom(err);
      if (refusal) secretConsumer.refusal.value = refusal;
      else savedTestOutcome.value = { ok: false, message: serverMessage(err) };
    } finally {
      savedTestRunning.value = false;
    }
    return;
  }
  if (isCustomWebhook.value) {
    // testCustomDestination reports every failure through lastTestResult.
    await testCustomDestination({
      url: urlVal.value,
      method: methodVal.value,
      headers: headersFromRows(apiHeaders.value),
      skipTlsVerify: skipTlsVerifyVal.value,
      template: templateVal.value,
    });
    return;
  }
  if (!isPrebuiltDestination.value) return;

  try {
    await testDestination(dtVal.value, gatedCredentials.value, pickedPrebuiltTemplate.value);
  } catch {
    // testDestination owns user-facing sanitized error state.
  }
};

// Show template preview
const showPreview = async () => {
  const pickedTemplate = pickedPrebuiltTemplate.value;
  const customTemplate = isCustomWebhook.value ? templateVal.value : undefined;
  if (isCustomWebhook.value && !customTemplate) {
    toast({ variant: "error", message: t("alerts.validation.templateRequired") });
    return;
  }
  if (!isPrebuiltDestination.value && !customTemplate) return;

  try {
    // Clear previous content
    previewContent.value = "";

    // Fetch and generate preview
    let preview: string;
    if (pickedTemplate) {
      preview = await renderTemplateBody(pickedTemplate, {
        type: dtVal.value,
        credentials: gatedCredentials.value,
      });
    } else if (customTemplate) {
      preview = await renderTemplateBody(customTemplate);
    } else {
      preview = await generatePreview(dtVal.value, gatedCredentials.value);
    }
    previewContent.value = preview;
    previewShowsBody.value = !!pickedTemplate;

    // Only show modal after content is ready
    showPreviewModal.value = true;
  } catch {
    toast({
      variant: "error",
      message: t("alert_destinations.previewError"),
    });
  }
};

// Save a prebuilt destination — invoked by saveDestination once the form's schema
// passes. name/template/apiHeaders/skip_tls_verify and `credentials` all come from
// the validated `value`.
const slackSetupMetadataFor = (value: AddDestinationForm): SlackSetupMetadata | undefined => {
  if (value.destination_type !== "slack") return undefined;
  const webhookUrl = value.credentials.webhookUrl;
  if (
    isUpdatingDestination.value &&
    typeof webhookUrl === "string" &&
    webhookUrl.trim() !== originalSlackWebhookUrl.value
  ) {
    return { setup_method: "webhook" };
  }
  if (value.slack_setup_method === "oauth") {
    return {
      setup_method: "oauth",
      slack_team_id: value.slack_team_id.trim(),
      slack_team_name: value.slack_team_name.trim(),
      slack_channel_id: value.slack_channel_id.trim(),
    };
  }
  if (value.slack_setup_method === "manifest") {
    return {
      setup_method: "manifest",
      slack_app_name: value.slack_app_name.trim(),
    };
  }
  return { setup_method: "webhook" };
};

async function handlePrebuiltSave(value: AddDestinationForm) {
  secretConsumer.refusal.value = null;
  let secretBinds: SecretBind[];
  try {
    secretBinds = await secretConsumer.binds();
  } catch (err) {
    const refusal = refusalFrom(err);
    if (refusal) {
      secretConsumer.refusal.value = refusal;
      return;
    }
    toast({
      variant: "error",
      message: requestErrorMessage(err, t("secrets.consumer.bindCheckFailed")),
    });
    return;
  }
  try {
    // Scope credentials to the ACTIVE type's fields (dropping any keys left over
    // from a previous type selection) and coerce them exactly as the schema does.
    const credentials = prebuiltDestinationDefaults(
      value.destination_type,
      servicenowCredentials(
        (value.credentials ?? {}) as Record<string, unknown>,
        servicenowStoreSignIn.value,
      ),
    );
    // Build custom headers object from the api-headers array-field
    const customHeaders = headersFromRows(value.apiHeaders || []);

    const selectedTemplate = (value.template || "").trim();
    const templateOverride = isUpdatingDestination.value
      ? selectedTemplate || undefined
      : selectedTemplate && selectedTemplate !== templateNameFor(value.destination_type)
        ? selectedTemplate
        : undefined;

    if (isUpdatingDestination.value) {
      // Update existing prebuilt destination
      await updateDestination(
        value.destination_type,
        props.destination?.name ?? "", // original name
        value.name, // potentially new name
        credentials,
        customHeaders, // custom headers
        value.skip_tls_verify || false, // skipTlsVerify
        templateOverride,
        slackSetupMetadataFor(value),
        secretBinds,
      );
    } else {
      // Create new prebuilt destination
      await createDestination(
        value.destination_type,
        value.name,
        credentials,
        customHeaders, // custom headers
        value.skip_tls_verify || false, // skipTlsVerify
        templateOverride,
        slackSetupMetadataFor(value),
        secretBinds,
      );
    }

    // `createDestination`/`updateDestination` above come from usePrebuiltDestinations,
    // which invalidates the scope itself.
    finishSave();
  } catch (err) {
    // The composable toasts every other failure, sanitized, and rethrows so submission settles.
    const refusal = refusalFrom(err);
    if (refusal) secretConsumer.refusal.value = refusal;
  }
}

// Header rows → request headers. A row without both a key and a value is skipped.
function headersFromRows(rows: { key: string; value: string }[]): Headers {
  const headers: Headers = {};
  rows.forEach((header) => {
    if (header.key && header.value) headers[header.key] = header.value;
  });
  return headers;
}

/** The stored metadata.payload_format as the select's value; anything else is automatic. */
function storedPayloadFormat(
  metadata: Record<string, unknown> | null,
): "auto" | "legacy" | "rendered" {
  const stored = metadata?.payload_format;
  return stored === "legacy" || stored === "rendered" ? stored : "auto";
}

/** The destination's metadata with payload_format set, or removed for automatic. */
function withPayloadFormat(
  stored: DestinationPayload["metadata"],
  format: string | undefined,
): Record<string, string> {
  let metadata: Record<string, string> = {};
  try {
    metadata = typeof stored === "string" ? JSON.parse(stored || "{}") : { ...(stored ?? {}) };
  } catch {
    metadata = {};
  }
  delete metadata.payload_format;
  if (format === "legacy" || format === "rendered") metadata.payload_format = format;
  return metadata;
}

// The custom/pipeline save path (dispatched from saveDestination for non-prebuilt
// types). OForm calls the submit only once the schema (incl. the type-keyed
// superRefine) passes — the schema, not a manual guard, gates the save. `value`
// is the validated payload source of truth; the payload is built with explicit
// keys so no schema-only field (e.g. `credentials`) leaks into the request.
async function saveCustomDestination(value: AddDestinationForm) {
  secretConsumer.refusal.value = null;
  let secretBinds: SecretBind[];
  try {
    secretBinds = await secretConsumer.binds();
  } catch (err: any) {
    const refusal = refusalFrom(err);
    if (refusal) secretConsumer.refusal.value = refusal;
    else toast({ variant: "error", message: err.response?.data?.error || serverMessage(err) });
    return;
  }
  const dismiss = toast({
    variant: "loading",
    message: t("common.pleaseWait"),
    timeout: 0,
  });
  const headers = headersFromRows(value.apiHeaders || []);

  const payload: Partial<DestinationPayload> = {
    url: value.url,
    method: value.method,
    skip_tls_verify: value.skip_tls_verify,
    template: props.isAlerts ? value.template : "",
    headers: headers,
    name: value.name,
  };

  if (!props.isAlerts) {
    payload["output_format"] = value.output_format;
  }

  if (value.type === "email") {
    payload["type"] = "email";
    payload["emails"] = value.emails ?? [];
  }

  if (isCustomWebhook.value) {
    payload.metadata = withPayloadFormat(props.destination?.metadata, value.payload_format);
  }
  if (secretBinds.length) {
    (payload as Partial<DestinationPayload> & { secret_binds?: unknown }).secret_binds =
      secretBinds;
  }

  if (isUpdatingDestination.value) {
    track("Button Click", {
      button: "Update Destination",
      page: "Add Destination",
    });
    return saveDestinationWrite
      .mutateAsync({ destination_name: value.name, data: payload })
      .then(() => {
        dismiss();
        finishSave();
        toast({
          variant: "success",
          message: t("alert_destinations.saved"),
        });
      })
      .catch((err: any) => {
        dismiss();
        const refusal = refusalFrom(err);
        if (refusal) {
          secretConsumer.refusal.value = refusal;
          return;
        }
        if (err.response?.status == 403) {
          return;
        }
        toast({
          variant: "error",
          message: err.response?.data?.error || err.response?.data?.message,
        });
      });
  } else {
    track("Button Click", {
      button: "Create Destination",
      page: "Add Destination",
    });
    return saveDestinationWrite
      .mutateAsync({ destination_name: value.name, data: payload })
      .then(() => {
        dismiss();
        finishSave();
        toast({
          variant: "success",
          message: t("alert_destinations.saved"),
        });
      })
      .catch((err: any) => {
        dismiss();
        const refusal = refusalFrom(err);
        if (refusal) {
          secretConsumer.refusal.value = refusal;
          return;
        }
        if (err.response?.status == 403) {
          return;
        }
        toast({
          variant: "error",
          message: err.response?.data?.error || err.response?.data?.message,
        });
      });
  }
}

// Add/remove operate on the apiHeaders array via push/removeFieldValue; the
// template v-for keys rows by index, and the delete button passes the row index.
const addApiHeader = (key = "", value = "") => {
  (form as any).pushFieldValue("apiHeaders", { key, value });
};
const deleteApiHeader = (index: number) => {
  (form as any).removeFieldValue("apiHeaders", index);
  const rows = (form.getFieldValue("apiHeaders") ?? []) as {
    key: string;
    value: string;
  }[];
  // Always keep at least one (blank) row so the add button stays reachable.
  if (!rows.length) (form as any).pushFieldValue("apiHeaders", { key: "", value: "" });
};

// Drafts belong to the alert destinations page; the pipeline host keeps the plain editor.
const draftsActive = props.isAlerts && router.currentRoute.value.name === "alertDestinations";
// Set while the leave dialog's Save runs, so a successful save does not close the editor itself.
let leaveSave: { saved: boolean } | null = null;

// These types' URL is the webhook itself, so the URL is the credential.
const SECRET_URL_TYPES = new Set(["slack", "discord", "msteams"]);
const urlCarriesSecret = (url: string, destinationType: string): boolean =>
  SECRET_URL_TYPES.has(destinationType) || urlCarriesCredential(url);

// Header values carry auth, and a URL that can hold a token is one, so neither is drafted.
const redactDestinationDraft = (data: AddDestinationForm) => {
  const copy = JSON.parse(JSON.stringify(data)) as AddDestinationForm;
  const paths: string[] = [];
  const blank = (holder: Record<string, unknown>, key: string, path: string) => {
    if (typeof holder[key] !== "string" || holder[key] === "") return;
    holder[key] = "";
    paths.push(path);
  };
  if (urlCarriesSecret(copy.url, copy.destination_type)) blank(copy, "url", "/url");
  copy.apiHeaders.forEach((row, index) => blank(row, "value", `/apiHeaders/${index}/value`));
  const credentials = copy.credentials as Record<string, unknown>;
  (getPrebuiltConfig(copy.destination_type)?.credentialFields ?? [])
    .filter((field) => field.type === "password" || field.key === "webhookUrl")
    .forEach((field) => blank(credentials, field.key, `/credentials/${field.key}`));
  return { data: copy, paths };
};

const describeRedactedDestination = (paths: string[], data: AddDestinationForm): I18nText[] => {
  const credentialFields = getPrebuiltConfig(data.destination_type)?.credentialFields ?? [];
  const fields = paths.flatMap((path): I18nText[] => {
    if (path === "/url") return [t("alert_destinations.url")];
    const header = /^\/apiHeaders\/(\d+)\/value$/.exec(path);
    if (header) {
      const name = data.apiHeaders[Number(header[1])]?.key;
      return [
        name ? t("common.editorDraft.headerField", { name }) : t("common.editorDraft.headersField"),
      ];
    }
    const field = credentialFields.find((f) => path === `/credentials/${f.key}`);
    return field ? [t(field.labelKey)] : [];
  });
  return [...new Set(fields)];
};

// A not-kept header is found again by its name, since rows may have moved since the draft was written.
let notKeptHeaderKeys = new Map<string, string>();

const fieldNameFor = (path: string): FormFieldPath<AddDestinationForm> | null => {
  const key = notKeptHeaderKeys.get(path);
  if (key !== undefined) {
    const index = form.state.values.apiHeaders.findIndex((row) => row.key === key);
    return index < 0 ? null : (`apiHeaders[${index}].value` as FormFieldPath<AddDestinationForm>);
  }
  return path.slice(1).split("/").join(".") as FormFieldPath<AddDestinationForm>;
};

const flagReentries = (paths: string[]) => {
  for (const path of paths) {
    const name = fieldNameFor(path);
    const meta = name ? form.getFieldMeta(name) : undefined;
    if (!name || !meta) continue;
    form.setFieldMeta(name, {
      ...meta,
      errorMap: { ...meta.errorMap, onSubmit: t("common.editorDraft.reenterField") },
    });
  }
};

/** A changed secret the draft could not keep must be typed again before saving. */
const blockOnPendingReentries = (): boolean => {
  const pending = draftsActive ? destinationDraft.pendingReentries() : [];
  if (!pending.length) return false;
  flagReentries(pending);
  toast({ variant: "error", message: t("common.editorDraft.reenterBeforeSave") });
  return true;
};

const serverDestination = () => {
  const saved = props.destination;
  if (!saved) return null;
  return {
    name: saved.name,
    type: saved.type,
    url: saved.url ?? "",
    method: saved.method ?? "",
    skip_tls_verify: !!saved.skip_tls_verify,
    template: saved.template ?? "",
    headers: saved.headers ?? {},
    emails: saved.emails ?? [],
    output_format: saved.output_format ?? "",
    metadata: saved.metadata ?? "",
  };
};

const destinationDraft = useEditorDraft<AddDestinationForm>({
  kind: "alert_destination",
  entityLabel: () => t("common.editorDraft.entities.alert_destination"),
  entityId: () => props.destination?.name ?? null,
  snapshot: () => ({ ...formValues.value }),
  apply: async (data, { notKeptPaths }) => {
    form.reset({ ...data, name: props.destination ? form.state.values.name : data.name });
    notKeptHeaderKeys = new Map(
      notKeptPaths.flatMap((path) => {
        const header = /^\/apiHeaders\/(\d+)\/value$/.exec(path);
        const key = header ? data.apiHeaders[Number(header[1])]?.key : undefined;
        return key === undefined ? [] : [[path, key] as const];
      }),
    );
    // After the form's own error sweep, which runs on the reset values.
    await nextTick();
    flagReentries(notKeptPaths);
  },
  base: serverDestination,
  // The Slack app type is edited by its own form, which keeps no draft.
  hasChanges: () => !isSlackApp.value,
  // The saved destination keeps headers as a map and has no form fields, so the form's redaction cannot run on it.
  redactBase: (base) => {
    const saved = base as NonNullable<ReturnType<typeof serverDestination>>;
    return {
      ...saved,
      url: urlCarriesSecret(saved.url, "") ? "" : saved.url,
      headers: Object.fromEntries(Object.keys(saved.headers).map((key) => [key, ""])),
    };
  },
  save: async () => {
    const run = { saved: false };
    leaveSave = run;
    try {
      onSaveClick();
      await form.handleSubmit();
    } finally {
      leaveSave = null;
    }
    return run.saved;
  },
  redact: redactDestinationDraft,
  describeRedacted: describeRedactedDestination,
  leaveOnRouteUpdate: (to, from) =>
    to.path !== from.path ||
    to.query.action !== from.query.action ||
    to.query.name !== from.query.name,
});

onMounted(async () => {
  if (draftsActive) await destinationDraft.start();
});

function finishSave() {
  emit("get:destinations");
  if (leaveSave) {
    leaveSave.saved = true;
    return;
  }
  destinationDraft.markSaved();
  emit("cancel:hideform");
}

const closeEditor = async () => {
  if (await destinationDraft.confirmLeave()) emit("cancel:hideform");
};

const createEmailTemplate = () => {
  router.push({
    name: "alertTemplates",
    query: {
      action: "add",
      type: "email",
      org_identifier: store.state.selectedOrganization.identifier,
    },
  });
};
</script>
