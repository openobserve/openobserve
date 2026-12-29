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
  <section
    class="flex min-h-0 flex-1 flex-col [&_button]:scroll-mt-20 [&_input]:scroll-mt-20"
    data-test="ai-toolset-form"
  >
    <div
      v-if="editId && record.isPending.value"
      class="px-page-edge flex max-w-5xl flex-col gap-3 pt-3"
      data-test="ai-toolset-form-loading"
    >
      <OSkeleton v-for="n in 5" :key="n" type="rect" class="h-9 w-full" />
    </div>
    <div
      v-else-if="loadForbidden"
      class="px-page-edge flex flex-col items-center gap-3 pt-3"
      data-test="ai-toolset-form-forbidden"
    >
      <OEmptyState preset="no-access" />
      <OButton variant="ghost" size="sm-action" data-test="ai-toolset-form-back" @click="close">
        {{ t("assistant.toolsets.form.back") }}
      </OButton>
    </div>
    <div
      v-else-if="isEdit && (!editId || record.isError.value)"
      class="px-page-edge flex flex-col items-start gap-3 pt-3"
      data-test="ai-toolset-form-load-error"
    >
      <p class="text-text-body text-sm">{{ t("assistant.toolsets.form.loadFailed") }}</p>
      <div class="flex flex-wrap gap-2">
        <OButton
          v-if="editId"
          variant="outline"
          size="sm-action"
          data-test="ai-toolset-form-retry"
          @click="record.refetch()"
        >
          {{ t("common.retry") }}
        </OButton>
        <OButton variant="ghost" size="sm-action" data-test="ai-toolset-form-back" @click="close">
          {{ t("assistant.toolsets.form.back") }}
        </OButton>
      </div>
    </div>
    <OForm v-else :form="form" class="flex min-h-0 flex-1 flex-col" v-slot="{ isSubmitting }">
      <div class="px-page-edge min-h-0 flex-1 overflow-auto">
        <div class="w-full max-w-5xl pt-3">
          <!-- Edit skips the type step, so its header would be noise. -->
          <OStepper
            :model-value="step"
            animated
            :hide-header="isEdit"
            @update:model-value="goToStep"
          >
            <OStep
              :name="1"
              :title="t('aiToolset.chooseTypeTitle')"
              icon="edit"
              :done="step > 1"
              :navigable="step > 1"
            >
              <OFormSection variant="plain" required :title="t('aiToolset.selectType')">
                <div data-test="ai-toolset-type-step">
                  <AiToolsetTypeTiles
                    v-model="pickedTile"
                    :tiles="typeTiles"
                    :label="t('aiToolset.selectType')"
                  />
                </div>
              </OFormSection>
            </OStep>
            <OStep :name="2" :title="t('aiToolset.configureStepTitle')" icon="compare-arrows">
              <fieldset
                :disabled="readOnly"
                class="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
                data-test="ai-toolset-form-fields"
              >
                <p
                  v-if="needsRetype"
                  class="text-text-body text-sm"
                  data-test="ai-toolset-retype-notice"
                >
                  {{ t("assistant.toolsets.form.retypeNotice") }}
                </p>
                <p
                  v-if="reenter"
                  role="status"
                  class="text-status-warning-text text-sm"
                  data-test="ai-toolset-reenter-notice"
                >
                  {{ t(REENTER_COPY[reenter]) }}
                </p>
                <div v-if="formError" ref="formErrorAnchor" class="scroll-mt-16">
                  <OBanner variant="error" data-test="ai-toolset-form-error">{{
                    formError
                  }}</OBanner>
                </div>
                <div class="flex flex-col gap-1">
                  <OFormInput
                    name="name"
                    :label="t('aiToolset.name')"
                    required
                    :readonly="nameLocked"
                    :disabled="nameLocked"
                    data-test="ai-toolset-name-input"
                  >
                    <template v-if="renameNeeded" #label-end>
                      <OTooltip :content="t('assistant.toolsets.clashTip')">
                        <OTag
                          variant="warning-soft"
                          :label="t('assistant.toolsets.clash')"
                          tabindex="0"
                          data-test="ai-toolset-name-clash"
                        />
                      </OTooltip>
                    </template>
                  </OFormInput>
                  <p
                    v-if="agentName && (isEdit || aiToolsetNameRegex.test(typedName))"
                    class="text-text-secondary text-xs"
                    data-test="ai-toolset-agent-name"
                  >
                    {{ t("assistant.toolsets.form.agentName", { agent: agentName }) }}
                  </p>
                  <OBanner v-if="renamed" variant="warning" data-test="ai-toolset-rename-warning">{{
                    t("assistant.toolsets.form.renameWarning")
                  }}</OBanner>
                </div>
                <OFormSelect
                  v-if="isEdit"
                  name="kind"
                  :label="t('aiToolset.kind')"
                  required
                  :options="kindOptions"
                  label-key="label"
                  value-key="value"
                  :aria-label="t('aiToolset.kind')"
                  :disabled="isEdit"
                  :help-text="isEdit ? t('assistant.toolsets.form.kindLocked') : undefined"
                  data-test="ai-toolset-kind-select"
                />
                <OFormTextarea
                  name="description"
                  :label="t('assistant.toolsets.form.descriptionLabel')"
                  :help-text="t('assistant.toolsets.form.descriptionHelp')"
                  data-test="ai-toolset-description-input"
                />
                <div v-if="superCluster" class="flex flex-col gap-1">
                  <OFormSwitch
                    name="region_only"
                    :label="t('aiToolset.regionOnly')"
                    data-test="ai-toolset-region-only"
                  />
                  <p class="text-text-secondary text-xs">{{ t("aiToolset.regionOnlyHint") }}</p>
                </div>

                <template v-if="kind === 'mcp'">
                  <h3 class="text-text-heading text-sm font-semibold">
                    {{ t("assistant.toolsets.form.mcpSection") }}
                  </h3>
                  <p
                    v-if="authCode && appMode === 'shared'"
                    id="ai-toolset-oauth-hint"
                    class="text-text-secondary text-xs"
                  >
                    {{
                      t("aiToolset.sharedApps.use.sharedHelp", { vendor: raw(preset?.label ?? "") })
                    }}
                  </p>
                  <p v-else-if="preset?.help" class="text-text-secondary text-xs">
                    {{ raw(preset.help) }}
                  </p>
                  <a
                    v-if="preset?.docs_url"
                    :href="preset.docs_url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-text-link text-xs hover:underline"
                    data-test="ai-toolset-setup-guide-link"
                  >
                    {{ t("aiToolset.setupGuide") }}
                  </a>
                  <template v-for="param in preset?.params ?? []" :key="param.name">
                    <OFormSelect
                      v-if="param.options?.length"
                      :name="`mcp.preset_params.${param.name}`"
                      :label="raw(param.label)"
                      required
                      :options="param.options"
                      :data-test="`ai-toolset-preset-param-${param.name}`"
                      @update:model-value="(v: string) => setPresetParam(param.name, v)"
                    />
                    <OFormInput
                      v-else
                      :name="`mcp.preset_params.${param.name}`"
                      :label="raw(param.label)"
                      required
                      :placeholder="param.placeholder ? raw(param.placeholder) : undefined"
                      data-o2-privacy="mask"
                      :data-test="`ai-toolset-preset-param-${param.name}`"
                      @update:model-value="(v: string) => setPresetParam(param.name, v)"
                    />
                  </template>
                  <OFormInput
                    name="mcp.url"
                    :label="t('aiToolset.mcpUrl')"
                    required
                    data-test="ai-toolset-mcp-url"
                  />
                  <OFormInput
                    name="mcp.timeout_seconds"
                    type="number"
                    min="1"
                    :label="t('aiToolset.timeoutSeconds')"
                    data-test="ai-toolset-mcp-timeout"
                  />
                  <OFormRadioGroup
                    v-if="methodChoices.length > 1"
                    name="mcp.method"
                    :label="t('aiToolset.authMethod.label')"
                    orientation="horizontal"
                    data-test="ai-toolset-auth-method"
                    @update:model-value="(v: AuthMethod) => switchMethod(v)"
                  >
                    <ORadio
                      v-for="choice in methodChoices"
                      :key="choice.type"
                      :value="choice.type"
                      :label="choice.label"
                      :data-test="`ai-toolset-auth-method-${choice.type}`"
                    />
                  </OFormRadioGroup>
                  <p
                    v-if="authCode"
                    class="text-text-secondary text-xs"
                    data-test="ai-toolset-auth-method-help"
                  >
                    {{ t("aiToolset.authMethod.reconnectHint") }}
                  </p>
                  <AssistantToolsetSecretRows
                    v-if="showHeaders"
                    :form="form"
                    :rows="headers"
                    :keepable="!keepRefused.headers"
                    :destination-url="mcpValues.url"
                  />
                  <fieldset
                    v-if="showOauth"
                    ref="connectionAnchor"
                    class="flex flex-col gap-3"
                    aria-describedby="ai-toolset-oauth-hint"
                    data-test="ai-toolset-oauth"
                  >
                    <legend class="text-text-heading mb-1 text-sm font-medium">
                      {{
                        authCode
                          ? t("aiToolset.oauth.title")
                          : chosenClientCredentials
                            ? t("aiToolset.authMethod.oauthClientCredentials")
                            : t("aiToolset.oauthClientCredentials")
                      }}
                    </legend>
                    <p
                      v-if="!(authCode && appMode === 'shared')"
                      id="ai-toolset-oauth-hint"
                      class="text-text-secondary text-xs"
                    >
                      {{
                        authCode
                          ? t("aiToolset.oauth.hint")
                          : chosenClientCredentials
                            ? t("aiToolset.authMethod.clientCredentialsHint")
                            : t("aiToolset.oauthHint")
                      }}
                    </p>
                    <AssistantToolsetOAuthApp
                      v-if="authCode"
                      :available="sharedAvailable.data.value"
                      :loading="sharedAvailable.isPending.value"
                      :preset="preset"
                      :url="mcpValues.url"
                      :editing="isEdit && loaded?.mcp.method === AUTHORIZATION_CODE"
                      :auth="mcpValues.auth"
                      @update:auth="(auth) => form.setFieldValue('mcp.auth', auth)"
                      @update:mode="appMode = $event"
                    />
                    <AssistantToolsetOAuthConnection
                      v-if="authCode"
                      :redirect-uri="redirectUri.data.value?.redirect_uri"
                      :redirect-uri-failed="redirectUri.isError.value"
                      :hide-redirect-uri="appMode === 'shared'"
                      :connection="connection"
                      :reconnect-required="reconnectRequired"
                      :app-changed="appChanged"
                      :refresh="refresh"
                      :connecting="oauthConnect.connecting.value"
                      :can-manage="!readOnly"
                      :can-connect="canConnect"
                      :can-disconnect="canDisconnect"
                      :blocked-reason="connectBlockedReason"
                      @connect="oauthConnect.open"
                      @disconnect="disconnect"
                    />
                    <OFormInput
                      v-if="authCode && ownApp"
                      name="mcp.auth.authorize_url"
                      :label="t('aiToolset.oauth.authorizeUrl')"
                      data-o2-privacy="mask"
                      data-test="ai-toolset-authorize-url"
                    />
                    <OFormInput
                      v-if="ownApp"
                      name="mcp.auth.token_url"
                      :label="t('aiToolset.tokenUrl')"
                      data-o2-privacy="mask"
                      data-test="ai-toolset-token-url"
                    />
                    <OFormInput
                      v-if="ownApp"
                      name="mcp.auth.client_id"
                      :label="t('aiToolset.clientId')"
                      autocomplete="off"
                      data-test="ai-toolset-client-id"
                    />
                    <div v-if="ownApp" class="flex items-start gap-2">
                      <div class="min-w-0 flex-1">
                        <OFormSecretInput
                          name="mcp.auth.secret.value"
                          :state="clientSecret.state"
                          :label="t('aiToolset.clientSecret')"
                          :unchanged-label="t('assistant.toolsets.secret.unchanged')"
                          :replace-label="t('assistant.toolsets.secret.replace')"
                          :keep-label="t('assistant.toolsets.secret.keep')"
                          :will-replace-label="t('assistant.toolsets.secret.willReplace')"
                          :show-label="t('assistant.toolsets.secret.show')"
                          :hide-label="t('assistant.toolsets.secret.hide')"
                          :keepable="!keepRefused.auth"
                          data-test="ai-toolset-client-secret"
                          @update:state="
                            (state) => form.setFieldValue('mcp.auth.secret.state', state)
                          "
                        />
                      </div>
                      <div v-if="config.isEnterprise === 'true'" class="mt-5">
                        <SecretPicker
                          :destination-url="mcpValues.auth.token_url"
                          :suggested-name="suggestSecretName(agentName || 'mcp', 'client_secret')"
                          data-test="ai-toolset-client-secret-picker"
                          @pick="pickClientSecret"
                        />
                      </div>
                    </div>
                    <OFormInput
                      v-if="ownApp"
                      name="mcp.auth.scope"
                      :label="t('aiToolset.scope')"
                      data-test="ai-toolset-scope"
                    />
                    <AssistantToolsetSecretRows
                      v-if="ownApp"
                      :form="form"
                      :rows="extraParams"
                      field="auth.params"
                      :legend="t('aiToolset.extraParams')"
                      :add-label="t('aiToolset.addExtraParam')"
                      :help="t('aiToolset.extraParamsHelp')"
                      :keepable="!keepRefused.auth"
                      :destination-url="mcpValues.auth.token_url"
                      test-id="ai-toolset-extra-param"
                    />
                  </fieldset>
                  <section
                    ref="toolPickerAnchor"
                    class="flex flex-col gap-2"
                    data-test="ai-toolset-section-tools"
                  >
                    <h3 class="text-text-heading text-sm font-semibold">
                      {{ t("aiToolset.tools") }}
                    </h3>
                    <AiToolsetToolPicker
                      :lists="tools.lists.value"
                      :tools="tools.tools.value"
                      :status="tools.status.value"
                      :error="tools.error.value"
                      :can-refresh="!!mcpValues.url.trim()"
                      :preset-tools="preset ? (tools.lists.value.allowed ?? []).length : undefined"
                      :preset-name="preset?.label"
                      :shared-app="authCode && appMode === 'shared'"
                      :toolset-name="agentName"
                      @update:lists="setToolLists"
                      @remove="tools.remove"
                      @refresh="connect"
                      @go-connection="focusConnection"
                    />
                  </section>
                  <div
                    v-if="writeHeadersOn"
                    class="flex flex-col gap-2"
                    data-test="ai-toolset-autoresolve-section"
                  >
                    <div class="flex items-center gap-2">
                      <h3 class="text-text-heading text-sm font-semibold">
                        {{ t("autoresolve.title") }}
                      </h3>
                      <BetaBadge stage="alpha" />
                    </div>
                    <p class="text-text-secondary text-xs">
                      {{ t("autoresolve.connection.writeCredentialHelp") }}
                    </p>
                    <AssistantToolsetSecretRows
                      :form="form"
                      :rows="writeHeaders"
                      field="writeHeaders"
                      :legend="t('autoresolve.connection.writeCredential')"
                      :add-label="t('autoresolve.connection.addWriteHeader')"
                      :keepable="!keepRefused.writeHeaders"
                      :destination-url="mcpValues.url"
                      test-id="ai-toolset-write-header"
                    />
                  </div>
                </template>

                <template v-if="kind === 'skill'">
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="text-text-heading text-sm font-semibold">
                      {{ t("aiToolset.skillContent") }}
                    </h3>
                    <OButton
                      v-if="!readOnly && !skillContent.trim()"
                      variant="ghost-primary"
                      size="xs"
                      data-test="ai-toolset-skill-template"
                      @click="setSkill(t('assistant.toolsets.form.skillTemplate'))"
                      >{{ t("assistant.toolsets.form.insertTemplate") }}</OButton
                    >
                  </div>
                  <QueryEditor
                    data-test="ai-toolset-skill-content"
                    editor-id="assistant-skill-content-editor"
                    class="rounded-default border-border-default min-h-80 w-full resize-y overflow-auto border"
                    language="markdown"
                    :read-only="readOnly"
                    :query="skillContent"
                    @update:query="setSkill"
                  />
                  <p v-if="skillError" class="text-status-error-text text-xs">
                    {{ t("aiToolset.skillContentRequired") }}
                  </p>
                  <p
                    v-else-if="skillLong"
                    class="text-status-warning-text text-xs"
                    data-test="ai-toolset-skill-long"
                  >
                    {{ t("aiToolset.skillContentLong", { chars: skillContent.length }) }}
                  </p>
                </template>
              </fieldset>
            </OStep>
          </OStepper>
        </div>
      </div>
      <OSaveBar
        v-if="step === 1"
        mode="create"
        :submit="false"
        class="px-page-edge shrink-0"
        :save-label="t('alerts.continue')"
        :save-disabled="!pickedTile"
        save-data-test="ai-toolset-continue-btn"
        cancel-data-test="ai-toolset-step1-cancel-btn"
        @save="continueToForm"
        @cancel="close"
      />
      <div
        v-else-if="readOnly"
        class="px-page-edge border-border-default flex shrink-0 justify-end border-t py-2"
      >
        <OButton
          variant="outline"
          size="sm-action"
          data-test="ai-toolset-view-close-btn"
          @click="close"
          >{{ t("common.close") }}</OButton
        >
      </div>
      <OSaveBar
        v-else
        mode="create"
        class="px-page-edge shrink-0"
        :save-disabled="unchanged || appBlocked"
        save-data-test="ai-toolset-save-btn"
        cancel-data-test="ai-toolset-cancel-btn"
        @cancel="close"
      >
        <template v-if="!isEdit" #actions>
          <OButton
            variant="outline"
            size="sm-action"
            :disabled="isSubmitting"
            data-test="ai-toolset-step-back-btn"
            @click="backToTypes"
            >{{ t("common.back") }}</OButton
          >
        </template>
      </OSaveBar>
    </OForm>
    <EditorDraftDialogs :draft="toolsetDraft" />
  </section>
</template>

<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, defineAsyncComponent, nextTick, ref, toRaw, watch } from "vue";
import { useRouter, type LocationQuery } from "vue-router";
import { useStore } from "vuex";

import config from "@/aws-exports";
import BetaBadge from "@/components/common/BetaBadge.vue";

import AiToolsetToolPicker from "@/components/ai_toolsets/AiToolsetToolPicker.vue";
import AiToolsetTypeTiles, {
  type ToolsetTypeTile,
} from "@/components/ai_toolsets/AiToolsetTypeTiles.vue";
import {
  defaultParams,
  paramsFromUrl,
  presetData,
  renderUrl,
  stripPresetName,
  type AuthMethod,
  type Preset,
} from "@/components/ai_toolsets/presets";
import { aiToolsetNameRegex } from "@/components/ai_toolsets/AddAiToolset.schema";
import { presetLogoOf } from "@/components/ai_toolsets/presetLogos";
import {
  AUTHORIZATION_CODE,
  CLIENT_CREDENTIALS,
  connectionOf,
  sameUrl,
  usesSharedApp,
} from "@/components/ai_toolsets/toolsetAuth";
import type { ToolsetUpdateRequest } from "@/services/ai_toolsets";
import { toolKey, type ToolLists } from "@/components/ai_toolsets/toolPicker";

import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import { useAssistantLeaveGuard, type LeaveGuard } from "@/composables/assistant";
import { useEditorDraft } from "@/composables/useEditorDraft";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSecretInput from "@/lib/forms/SecretInput/OFormSecretInput.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import aiToolsetsService from "@/services/ai_toolsets";
import {
  aiToolsetPresetsQuery,
  oauthRedirectUriQuery,
  sharedAppsAvailableQuery,
} from "@/services/ai_toolsets.queries";
import { aiToolsetKeys } from "@/services/ai_toolsets.querykeys";
import {
  createToolsetMutation,
  toolsetQuery,
  updateToolsetMutation,
} from "@/services/assistant_settings.queries";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";

import {
  activeMcp,
  emptyFormAuth,
  keptSecretPaths,
  makeToolsetFormSchema,
  keepRefusedForUrl,
  reenterReason,
  refusedSecretPaths,
  toolsetDataOf,
  toolsetFormDefaults,
  toolsetFormOf,
  type ReenterReason,
  type SecretRow,
  type ToolsetFormValues,
} from "./AssistantToolsetForm.schema";
import AssistantToolsetOAuthApp, { type OAuthAppMode } from "./AssistantToolsetOAuthApp.vue";
import AssistantToolsetOAuthConnection from "./AssistantToolsetOAuthConnection.vue";
import AssistantToolsetSecretRows from "./AssistantToolsetSecretRows.vue";
import SecretPicker from "@/components/secrets/SecretPicker.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import { secretRef } from "@/components/secrets/secretRefs";
import {
  draftFieldName,
  draftRedactedLabels,
  redactToolsetDraft,
  toolsetDraftOf,
  toolsetFormOfDraft,
  type ToolsetDraft,
} from "./assistantToolsetDraft";
import {
  agentNameOf,
  presetAuthOptions,
  presetOAuthClientCredentials,
  presetOAuthCode,
  refreshOf,
  type ToolsetRow,
} from "./assistantToolsets";
import { pushToolsetForm, replaceToolsetForm } from "./toolsetFormHistory";
import { useAssistantSettingsPage } from "./useAssistantSettingsPage";
import { useToolsetOAuthConnect } from "./useToolsetOAuthConnect";
import { discoveryKey, readyToDiscover, useToolsetTools } from "./useToolsetTools";

const SHARED_APP_ERRORS: Record<string, I18nKey> = {
  not_set_up: "aiToolset.sharedApps.errors.not_set_up",
  override_disabled: "aiToolset.sharedApps.errors.override_disabled",
};

const REENTER_COPY: Record<ReenterReason | "refused", I18nKey> = {
  destination: "assistant.toolsets.form.reenterDestination",
  secret: "assistant.toolsets.form.reenterSecret",
  refused: "assistant.toolsets.form.reenterRefused",
};

const QueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));
// About 10k tokens, as much again as a normal chat turn.
const SKILL_LONG_CHARS = 40_000;
const CUSTOM_MCP = "custom-mcp";
// What the server records as the last error once a vendor rejects the refresh token.
const RECONNECT_REQUIRED = "reconnect required";
const SKILL = "skill";
const DRAFT_FIELD_LABELS = {
  url: "aiToolset.mcpUrl",
  authorize_url: "aiToolset.oauth.authorizeUrl",
  token_url: "aiToolset.tokenUrl",
  client_secret: "aiToolset.clientSecret",
} as const satisfies Record<string, I18nKey>;

const props = withDefaults(
  defineProps<{
    mode?: "add" | "edit" | "view";
    editId?: string;
    existing: ToolsetRow[];
    mergeSecrets: boolean;
  }>(),
  { mode: "add", editId: undefined },
);
const emit = defineEmits<{ (e: "done"): void; (e: "forbidden"): void }>();

const { t } = useI18nTyped();
const page = useAssistantSettingsPage();
const router = useRouter();
// Replication exists only on a super cluster, so the switch means nothing elsewhere.
const superCluster = !!useStore()?.state?.zoConfig?.super_cluster_enabled;
// The org the form opened in is the one every request goes to.
const org = page.org.value;
const orgName = page.orgName.value;
// `?action=edit` without an id stays an edit that failed to load, never a create form.
const isEdit = props.mode !== "add" || !!props.editId;
const readOnly = props.mode === "view";

const record = useQuery(
  computed(() => ({ ...toolsetQuery(org, props.editId ?? ""), enabled: !!props.editId })),
);
const loadForbidden = computed(
  () => (record.error.value as { response?: { status?: number } } | null)?.response?.status === 403,
);
const queryClient = useQueryClient();
const create = useMutation(() => createToolsetMutation(org));
const update = useMutation(() => updateToolsetMutation(org));

const kindOptions = [
  { label: t("assistant.toolsets.kinds.mcp"), value: "mcp" },
  { label: t("assistant.toolsets.kinds.skill"), value: "skill" },
];

const taken = computed(
  () =>
    new Set(
      props.existing.filter((row) => row.id !== props.editId).map((row) => agentNameOf(row.name)),
    ),
);
const loaded = ref<ToolsetFormValues | null>(null);
// The edited toolset as loaded, so a draft left over an older copy is flagged as changed on the server.
let serverDraft: ToolsetDraft | null = null;
// Set while the leave dialog's Save runs, so a successful save does not close the form itself.
let leaveSave: { saved: boolean } | null = null;
let draftStarted = false;
let draftReady = false;
// Set while a Connect or Disconnect reload runs; its response must not reset unsaved edits.
let reloading = false;
// The version the form's values came from; a kept dirty form must not claim a newer one on save.
let baseUpdatedAt: unknown;
// A row replicated without this region's secrets; it saves without them while its URLs stay.
const needsCredentials = ref(false);
const formError = ref<I18nText | string>("");
// Kept once the kept secrets were turned into fields, so the reason stays next to them.
const forced = ref<ReenterReason | "refused" | null>(null);

const schema = makeToolsetFormSchema(t as never, {
  isTaken: (agent) => taken.value.has(agent),
  editing: isEdit,
  storedName: () => loaded.value?.name,
  mergeSecrets: props.mergeSecrets,
  missingSecretOk: (): boolean => {
    const stored = loaded.value?.mcp;
    const mcp = (form.state.values as ToolsetFormValues).mcp;
    return (
      needsCredentials.value &&
      !!stored &&
      sameUrl(mcp.url, stored.url) &&
      sameUrl(mcp.auth.token_url, stored.auth.token_url)
    );
  },
});
const form = useOForm<ToolsetFormValues>({
  defaultValues: toolsetFormDefaults(),
  schema,
  onSubmit: save,
});

const kind = form.useStore((s) => s.values.kind);
const headers = form.useStore((s): SecretRow[] => s.values.mcp.headers);
const writeHeaders = form.useStore((s): SecretRow[] => s.values.mcp.writeHeaders);
const extraParams = form.useStore((s): SecretRow[] => s.values.mcp.auth.params);
const values = form.useStore((s) => s.values);
const skillContent = form.useStore((s) => s.values.skill.content ?? "");
const typedName = form.useStore((s) => s.values.name);
const submitted = form.useStore((s) => s.submissionAttempts > 0);

const editedRow = computed(() => props.existing.find((row) => row.id === props.editId));
// Only a colliding toolset may be renamed; the server refuses any other rename.
const renameNeeded = computed(
  () =>
    (record.data.value as { rename_needed?: unknown } | undefined)?.rename_needed === true ||
    !!editedRow.value?.renameNeeded,
);
const nameLocked = computed(() => isEdit && !renameNeeded.value);
const renamed = computed(
  () => renameNeeded.value && !!loaded.value && typedName.value !== loaded.value.name,
);
const agentName = computed(() => {
  if (!typedName.value) return "";
  return !renamed.value && editedRow.value
    ? editedRow.value.agentName
    : agentNameOf(typedName.value);
});
const store = useStore();
// AutoResolve runs an approved change through the MCP with this credential (enterprise, feature on).
const writeHeadersOn = computed(
  () =>
    kind.value === "mcp" &&
    config.isEnterprise == "true" &&
    store.state.zoConfig?.autoresolve_enabled === true,
);
const skillError = computed(
  () => submitted.value && kind.value === "skill" && !skillContent.value.trim(),
);
// A warning only: the whole skill goes into every turn, so a long one costs every turn.
const skillLong = computed(() => skillContent.value.length > SKILL_LONG_CHARS);
const mcpValues = computed(() => values.value.mcp);
const comparable = (v: ToolsetFormValues) => JSON.stringify(toolsetFormOfDraft(toolsetDraftOf(v)));
const loadedText = computed(() => (loaded.value ? comparable(loaded.value) : null));
// An unchanged save would still list the tools again and restamp the toolset as verified.
const unchanged = computed(() => isEdit && loadedText.value === comparable(values.value));
const clientSecret = computed(() => values.value.mcp.auth.secret);
// A preset's toolset shows only the chosen method's fields, and under OAuth the headers it already has; Custom MCP shows both.
const showHeaders = computed(
  () =>
    !values.value.mcp.method ||
    values.value.mcp.method === "headers" ||
    values.value.mcp.headers.length > 0,
);
const showOauth = computed(() => values.value.mcp.method !== "headers");
const chosenClientCredentials = computed(() => values.value.mcp.method === CLIENT_CREDENTIALS);
// Only a preset or a stored toolset can be of this type; Custom MCP never offers it.
const authCode = computed(
  () => showOauth.value && activeMcp(values.value.mcp).auth.type === AUTHORIZATION_CODE,
);
// Only the org's own app has client fields. Starting at loading keeps them from being mounted and
// unmounted in one flush, which the form library's field cleanup cannot survive.
const appMode = ref<OAuthAppMode>("loading");
watch(authCode, (on) => {
  if (!on) appMode.value = "loading";
});
const ownApp = computed(() => !authCode.value || appMode.value === "own");
// A saved toolset whose shared app is gone can still save its other fields.
const appBlocked = computed(() => !isEdit && authCode.value && appMode.value === "blocked");
const redirectUri = useQuery(
  computed(() => ({
    ...oauthRedirectUriQuery(org),
    enabled: kind.value === "mcp" && authCode.value,
  })),
);
const sharedAvailable = useQuery(
  computed(() => ({
    ...sharedAppsAvailableQuery(org),
    enabled: kind.value === "mcp" && authCode.value,
  })),
);
const storedData = computed(
  () => (record.data.value as { data?: { auth?: Record<string, any> } } | undefined)?.data,
);
const connection = computed(() => connectionOf(storedData.value?.auth));
// A rejected refresh is reported through the toolset's status, the same field the list shows.
const reconnectRequired = computed(() => {
  const status = (
    record.data.value as {
      status?: { state?: unknown; last_error?: unknown; connection?: unknown };
    }
  )?.status;
  // The sign-in's own state when the server reports it; the health text on an older server.
  if (typeof status?.connection === "string") return status.connection === "reconnect_required";
  return status?.state === "failing" && status.last_error === RECONNECT_REQUIRED;
});
// An admin changed or removed the shared app that issued this sign-in; the vendor refused nothing.
const appChanged = computed(
  () =>
    (record.data.value as { status?: { connection?: unknown } })?.status?.connection ===
    "app_changed",
);
// The token refresh as the row stores it, which the list shows too.
const refresh = computed(() => refreshOf((record.data.value as { status?: unknown })?.status));
const connectBlockedReason = computed<I18nKey | undefined>(() => {
  if (!props.editId) return "aiToolset.oauth.saveFirst";
  return unchanged.value ? undefined : "aiToolset.oauth.saveChangesFirst";
});
const oauthConnect = useToolsetOAuthConnect({
  org,
  toolsetId: () => props.editId,
  storedAuthorizeUrl: () => loaded.value?.mcp.auth.authorize_url,
  sharedApp: () => !!loaded.value && usesSharedApp(loaded.value.mcp.auth),
  onConnected: reloadToolset,
  onForbidden: () => void refuseWrite(),
});
const disconnecting = ref(false);
// Needs no app, so a sign-in whose shared app was removed can still be cleared.
const canDisconnect = computed(
  () => !connectBlockedReason.value && !oauthConnect.connecting.value && !disconnecting.value,
);
const canConnect = computed(
  () => canDisconnect.value && (appMode.value === "own" || appMode.value === "shared"),
);

function pickClientSecret(name: string) {
  if (clientSecret.value.state === "unchanged")
    form.setFieldValue("mcp.auth.secret.state", "replacing");
  form.setFieldValue("mcp.auth.secret.value", secretRef(name));
}

const presetList = useQuery(computed(() => aiToolsetPresetsQuery(org)));
const mcpPresets = computed<Preset[]>(() =>
  (presetList.data.value ?? []).filter((p: Preset) => p.kind === "mcp"),
);
const presetById = (id: unknown) => mcpPresets.value.find((p) => p.id === id) ?? null;
const preset = ref<Preset | null>(null);

const authOptions = computed(() => presetAuthOptions(preset.value));
const tokenNames = computed(() =>
  authOptions.value.flatMap((o) => (o.type === "headers" ? o.headers.map((h) => h.name) : [])),
);
const methodChoices = computed(() => {
  if (authOptions.value.length < 2) return [];
  return authOptions.value.map((option) => ({
    type: option.type,
    label:
      option.type === "oauth_authorization_code"
        ? t("aiToolset.authMethod.oauthCode", { vendor: raw(preset.value?.label ?? "") })
        : option.type === "oauth_client_credentials"
          ? t("aiToolset.authMethod.oauthClientCredentials")
          : option.headers.some((h) => h.name.toLowerCase() === "authorization")
            ? t("aiToolset.authMethod.token")
            : t("aiToolset.authMethod.apiKey"),
  }));
});

const typeTiles = computed<ToolsetTypeTile[]>(() => [
  ...mcpPresets.value.map((p) => {
    const full = p.description ? stripPresetName(p.description, p.label) : "";
    const fallback = t("aiToolset.addMcpDesc", { name: p.label });
    const logo = presetLogoOf(p.id);
    return {
      id: p.id,
      name: raw(p.label),
      tip: full ? raw(full) : fallback,
      // Without a logo the theme-coloured MCP icon stands in, so it reads in dark mode too.
      ...(logo ?? { icon: "mcp" as const }),
    };
  }),
  {
    id: CUSTOM_MCP,
    name: t("aiToolset.addCustomMcp"),
    tip: t("aiToolset.addCustomMcpDesc"),
    icon: "mcp",
  },
  {
    id: SKILL,
    name: t("aiToolset.addCustomSkill"),
    tip: t("aiToolset.addSkillDesc"),
    icon: "menu-book",
  },
]);

// `?preset=` or `?kind=` names the type, so a link skips the type step and Back returns to it.
function tileFromQuery(query: LocationQuery): string | null {
  if (query.preset) return String(query.preset);
  if (query.kind === "skill") return SKILL;
  return query.kind === "mcp" ? CUSTOM_MCP : null;
}
function queryWithTile(tile: string | null): LocationQuery {
  const { preset: _preset, kind: _kind, ...rest } = router.currentRoute.value.query;
  if (!tile) return rest;
  if (tile === SKILL || tile === CUSTOM_MCP)
    return { ...rest, kind: tile === SKILL ? "skill" : "mcp" };
  return { ...rest, preset: tile };
}
// The tile the URL names, so the first render already opens the right step.
const appliedTile = ref<string | null>(
  isEdit ? null : tileFromQuery(router.currentRoute.value.query),
);
const step = computed(() => (isEdit || appliedTile.value ? 2 : 1));
const pickedTile = ref<string | null>(appliedTile.value);
const filledTile = ref<string | null>(null);
const knownTile = (tile: string | null) =>
  tile === SKILL || tile === CUSTOM_MCP || !!presetById(tile);

const tools = useToolsetTools({
  org,
  editId: () => props.editId,
  mcp: mcpValues,
  connected: () => (connection.value ? loaded.value?.mcp : null),
  setLists: setToolLists,
});
const needsRetype = computed(() => isEdit && !props.mergeSecrets && headers.value.length > 0);
const reenter = computed<ReenterReason | "refused" | null>(
  () =>
    reenterReason(values.value, loaded.value, props.mergeSecrets, writeHeadersOn.value) ??
    forced.value,
);
// Keep current would restore a value the server refuses while a URL it is sent to has changed.
const keepRefused = computed(() =>
  keepRefusedForUrl(values.value, loaded.value, props.mergeSecrets, writeHeadersOn.value),
);

watch(
  () => record.data.value,
  async (data) => {
    if (!data || (reloading && !unchanged.value)) return;
    // The cached record is reactive, and structuredClone throws on a proxied array (tool_classes).
    const next = toolsetFormOf(structuredClone(toRaw(data)), props.mergeSecrets);
    needsCredentials.value = (data as { needs_credentials?: unknown }).needs_credentials === true;
    preset.value = presetById((next.mcp.extra.preset as { id?: unknown } | undefined)?.id);
    loaded.value = structuredClone(next);
    form.reset(next);
    baseUpdatedAt = (data as { updated_at?: unknown }).updated_at;
    settleMethod();
    syncPresetParams();
    serverDraft = toolsetDraftOf(values.value);
    // After setup, which declares the draft below; the restore offer waits for no one.
    if (!draftStarted && !readOnly) void nextTick().then(() => toolsetDraft.start());
    draftStarted = true;
    // A saved toolset already has its credentials, so its tools load on open; listing needs edit rights.
    if (!readOnly && next.kind === "mcp" && next.mcp.url) {
      await nextTick();
      void tools.discover();
    }
    if (router.currentRoute.value.query.section === "tools") {
      await nextTick();
      toolPickerAnchor.value?.scrollIntoView?.({ block: "start" });
    }
  },
  { immediate: true },
);

// The presets arrive after a `?preset=` link opened the form, so it is filled once they do.
watch(
  mcpPresets,
  () => {
    const tile = appliedTile.value;
    if (!isEdit && tile && knownTile(tile) && filledTile.value !== tile)
      void applyTileAsSetup(tile);
    if (isEdit && !preset.value)
      preset.value = presetById((values.value.mcp.extra.preset as { id?: unknown })?.id);
    if (isEdit) settleMethod();
  },
  { immediate: true },
);
watch(() => values.value.mcp.url, syncPresetParams);
// Back and Forward between the type step and a type's form fill the form for the type the URL names.
watch(
  () => router.currentRoute.value.query,
  (query) => {
    if (isEdit || query.action !== "add") return;
    const tile = tileFromQuery(query);
    if (tile === appliedTile.value) return;
    appliedTile.value = tile;
    if (!tile) pickedTile.value = filledTile.value;
    else if (knownTile(tile)) void applyTileAsSetup(tile);
  },
);

const toolsetDraft = useEditorDraft<ToolsetDraft>({
  kind: "ai_toolset",
  entityLabel: () => t("common.editorDraft.entities.ai_toolset"),
  entityId: () => props.editId ?? null,
  snapshot: () => toolsetDraftOf(values.value),
  apply: applyDraft,
  base: () => (props.editId ? serverDraft : undefined),
  redactBase: (base) => redactToolsetDraft(base as ToolsetDraft).data,
  save: async () => {
    const run = { saved: false };
    leaveSave = run;
    try {
      await form.handleSubmit();
    } finally {
      leaveSave = null;
    }
    return run.saved;
  },
  redact: redactToolsetDraft,
  describeRedacted: (paths, data) =>
    draftRedactedLabels(paths, data).map((label) =>
      label.kind === "param"
        ? t("common.editorDraft.extraParamField", { name: label.name })
        : label.kind === "header"
          ? label.name
            ? t("common.editorDraft.headerField", { name: label.name })
            : t("common.editorDraft.headersField")
          : t(DRAFT_FIELD_LABELS[label.kind]),
    ),
  // The form lives on the settings route, so Back, Cancel, a tab or `?action` change leave it.
  leaveOnRouteUpdate: (to, from) =>
    to.params.tab !== from.params.tab ||
    to.query.action !== from.query.action ||
    to.query.id !== from.query.id,
});

draftReady = true;

// A new toolset's draft starts once the presets are in, so a preset's draft reopens on its own type.
if (!isEdit) {
  const stopStart = watch(
    () => presetList.isPending.value,
    (pending) => {
      if (pending) return;
      queueMicrotask(() => stopStart());
      void toolsetDraft.start();
    },
    { immediate: true },
  );
}

const leaveGuard: LeaveGuard = {
  host: "settings",
  isDirty: () => !readOnly && toolsetDraft.hasUnsavedChanges(),
  name: () =>
    t("assistant.toolsets.form.leaveName", {
      name: typedName.value || t("assistant.toolsets.form.newTitle"),
      org: orgName,
    }),
};
useAssistantLeaveGuard(leaveGuard);

function close() {
  emit("done");
}

function setToolLists(lists: ToolLists) {
  form.setFieldValue("mcp.allowed_tools", lists.allowed);
  form.setFieldValue("mcp.blocked_tools", lists.blocked);
  form.setFieldValue("mcp.write_tools", lists.write);
}

/** A form nobody has edited takes the preset's defaults as its baseline, so leaving it offers no draft. */
async function applyTileAsSetup(tile: string) {
  // The presets watch runs before the draft exists, when nothing is tracked yet.
  const pristine = !draftReady || !toolsetDraft.hasUnsavedChanges();
  applyTile(tile);
  if (!pristine || !draftReady) return;
  await nextTick();
  toolsetDraft.rebaseline();
}

/** A new type's own fields start fresh; a name or description the last preset filled goes too. */
function applyTile(tile: string) {
  if (tile === filledTile.value) return;
  const previous = preset.value;
  const current = values.value;
  if (previous && current.name === previous.id) form.setFieldValue("name", "");
  if (
    previous &&
    current.description === stripPresetName(previous.description ?? "", previous.label)
  )
    form.setFieldValue("description", "");
  filledTile.value = tile;
  preset.value = null;
  form.setFieldValue("mcp", toolsetFormDefaults().mcp);
  const chosen = presetById(tile);
  if (chosen) applyPreset(chosen);
  else form.setFieldValue("kind", tile === SKILL ? "skill" : "mcp");
}

function applyPreset(chosen: Preset) {
  preset.value = chosen;
  const params = defaultParams(chosen);
  const data = presetData(chosen, params);
  form.setFieldValue("kind", "mcp");
  if (!values.value.name) form.setFieldValue("name", chosen.id);
  form.setFieldValue("description", stripPresetName(chosen.description ?? "", chosen.label));
  form.setFieldValue("mcp.preset_params", params);
  form.setFieldValue("mcp.url", data.url);
  const first = authOptions.value[0]?.type ?? null;
  form.setFieldValue("mcp.method", first);
  form.setFieldValue("mcp.headers", first === "headers" ? withTokenRows([]) : []);
  form.setFieldValue(
    "mcp.auth",
    first === CLIENT_CREDENTIALS || first === AUTHORIZATION_CODE
      ? oauthDefaults(first)
      : emptyFormAuth(),
  );
  setToolLists({ allowed: data.allowed_tools, blocked: null, write: data.write_tools ?? null });
  form.setFieldValue("mcp.extra", { tool_classes: data.tool_classes, preset: data.preset });
}

/** The auth form of an OAuth method, filled from the preset's defaults for it. */
function oauthDefaults(type: typeof CLIENT_CREDENTIALS | typeof AUTHORIZATION_CODE) {
  const code = type === AUTHORIZATION_CODE ? presetOAuthCode(preset.value) : undefined;
  const defaults = code ?? presetOAuthClientCredentials(preset.value);
  return {
    ...emptyFormAuth(),
    type,
    authorize_url: code?.authorize_url ?? "",
    token_url: defaults?.token_url ?? "",
    scope: defaults?.scope ?? "",
  };
}

/** `rows` plus the saved token when that is the loaded method, and a blank row per token header still missing. */
function withTokenRows(rows: SecretRow[]): SecretRow[] {
  const stored = loaded.value?.mcp;
  const saved = stored?.method === "headers" ? structuredClone(toRaw(stored.headers)) : [];
  const out = [...rows];
  const has = (key: string) =>
    out.some((row) => row.key.trim().toLowerCase() === key.trim().toLowerCase());
  for (const row of saved) if (!has(row.key)) out.push(row);
  for (const key of tokenNames.value) if (!has(key)) out.push({ key, value: "", state: "new" });
  return out;
}

/** Once the presets are in, a toolset's method is one its preset offers; none offered is Custom MCP's side by side. */
function settleMethod() {
  if (presetList.isPending.value || kind.value !== "mcp") return;
  const current = values.value.mcp.method;
  if (current === null && !preset.value) return;
  const options = authOptions.value;
  const settled = !options.length
    ? null
    : options.some((option) => option.type === current)
      ? current
      : options[0].type;
  if (settled === current) return;
  form.setFieldValue("mcp.method", settled);
  if (settled === null) {
    if (loaded.value) loaded.value.mcp.method = null;
  } else if (settled === "headers") {
    form.setFieldValue("mcp.headers", withTokenRows(values.value.mcp.headers));
  } else {
    form.setFieldValue("mcp.auth", oauthDefaults(settled));
  }
}

/** The old method's secrets leave the form; a stored OAuth app comes back when its method does. */
function switchMethod(next: AuthMethod) {
  form.setFieldValue("mcp.method", next);
  if (next === "headers") {
    form.setFieldValue("mcp.headers", withTokenRows(values.value.mcp.headers));
    const saved = loaded.value?.mcp;
    form.setFieldValue(
      "mcp.auth",
      saved?.method === "headers" ? structuredClone(toRaw(saved.auth)) : emptyFormAuth(),
    );
    return;
  }
  // Every token row goes with the method; only headers saved next to OAuth stay.
  const stored = loaded.value?.mcp;
  form.setFieldValue(
    "mcp.headers",
    stored && stored.method !== "headers" ? structuredClone(toRaw(stored.headers)) : [],
  );
  form.setFieldValue(
    "mcp.auth",
    stored?.method === next ? structuredClone(toRaw(stored.auth)) : oauthDefaults(next),
  );
}

/** A template field rewrites the URL only; the values are never stored apart from it. */
function setPresetParam(name: string, value: string) {
  if (!preset.value) return;
  const params = { ...values.value.mcp.preset_params, [name]: value };
  form.setFieldValue("mcp.url", renderUrl(preset.value.url_template ?? "", params));
}

/** A URL typed by hand or loaded sets the fields; one that doesn't fit the template needs none. */
function syncPresetParams() {
  const chosen = preset.value;
  if (!chosen) return;
  const { url, preset_params } = values.value.mcp;
  const template = chosen.url_template ?? "";
  if (Object.keys(preset_params).length && url === renderUrl(template, preset_params)) return;
  const defaults = defaultParams(chosen);
  form.setFieldValue(
    "mcp.preset_params",
    url === renderUrl(template, defaults) ? defaults : (paramsFromUrl(template, url) ?? {}),
  );
}

function continueToForm() {
  const tile = pickedTile.value;
  if (!tile) return;
  void applyTileAsSetup(tile);
  appliedTile.value = tile;
  void pushToolsetForm(router, queryWithTile(tile));
}

/** The stepper header only goes back, to the type step. */
function goToStep(target: number) {
  if (target === 1 && step.value > 1) backToTypes();
}

function backToTypes() {
  pickedTile.value = filledTile.value;
  appliedTile.value = null;
  void pushToolsetForm(router, queryWithTile(null));
}

/** A saved toolset's type is locked, and so is its name unless it collides, so its draft never changes them. */
async function applyDraft(
  draft: ToolsetDraft,
  { notKeptPaths }: { notKeptPaths: string[] },
): Promise<void> {
  const current = values.value;
  const next = toolsetFormOfDraft(draft);
  if (isEdit)
    Object.assign(next, { name: nameLocked.value ? current.name : next.name, kind: current.kind });
  form.reset(next);
  preset.value = presetById((next.mcp.extra.preset as { id?: unknown } | undefined)?.id);
  if (!isEdit) {
    const tile = next.kind === "skill" ? SKILL : (preset.value?.id ?? CUSTOM_MCP);
    filledTile.value = tile;
    pickedTile.value = tile;
    appliedTile.value = tile;
    if (tileFromQuery(router.currentRoute.value.query) !== tile)
      void replaceToolsetForm(router, queryWithTile(tile));
  }
  settleMethod();
  syncPresetParams();
  // After the form's own error sweep, which runs on the reset values.
  await nextTick();
  for (const path of notKeptPaths) {
    const name = draftFieldName(path);
    const meta = name ? form.getFieldMeta(name as never) : undefined;
    if (!name || !meta) continue;
    const errorMap = { ...meta.errorMap, onSubmit: t("common.editorDraft.reenterField") };
    form.setFieldMeta(name as never, { ...meta, errorMap } as never);
  }
}

const connectionAnchor = ref<HTMLElement | null>(null);
const toolPickerAnchor = ref<HTMLElement | null>(null);
const formErrorAnchor = ref<HTMLElement | null>(null);

// The connection fields in the order they show, each with the wrapper it is rendered in.
const CONNECTION_FIELDS = [
  ["mcp.auth.authorize_url", "ai-toolset-authorize-url"],
  ["mcp.auth.token_url", "ai-toolset-token-url"],
  ["mcp.auth.client_id", "ai-toolset-client-id"],
  ["mcp.auth.secret.value", "ai-toolset-client-secret"],
] as const;

/**
 * `nearest` scrolls only the form's own pane; `start` also scrolls the app's root and shifts the whole page up.
 * The jump is instant: the form re-renders its errors straight after, which stops a smooth scroll partway.
 */
function reveal(el: HTMLElement | null | undefined) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: "nearest" });
}

async function focusConnection() {
  const anchor = connectionAnchor.value;
  if (!anchor) {
    // A token method has no connection block; its first empty header input is what is missing.
    const inputs = [
      ...document.querySelectorAll<HTMLInputElement>('[data-test^="ai-toolset-header-"] input'),
    ];
    reveal(inputs.find((input) => !input.value) ?? inputs[0]);
    return;
  }
  // Connect goes to the first field that has to change, which then shows why.
  const issues = schema.safeParse(values.value).error?.issues ?? [];
  const wrong = CONNECTION_FIELDS.find(([name]) =>
    issues.some((issue) => issue.path.join(".") === name),
  );
  if (wrong) void form.validateField(wrong[0] as never, "submit");
  // The errors this shows move the fields, so the scroll waits for them.
  await nextTick();
  const target = wrong
    ? anchor.querySelector<HTMLElement>(`[data-test="${wrong[1]}"] input`)
    : // The redirect URI input is read-only, so an unconnected authorization-code toolset focuses Connect.
      anchor.querySelector<HTMLElement>(
        authCode.value && !connection.value
          ? '[data-test="ai-toolset-oauth-connect"]'
          : "input, button, textarea",
      );
  reveal(target);
}

/** Half-typed credentials can't be listed with, so Connect leads back to them. */
function connect() {
  if (readyToDiscover(values.value.mcp, connection.value ? loaded.value?.mcp : null))
    void tools.discover();
  else void focusConnection();
}

/** Refetches the one record, so the connection state updates; unsaved edits stay in the form. */
async function reloadToolset() {
  if (!props.editId) return;
  reloading = true;
  try {
    await queryClient.refetchQueries(
      { queryKey: toolsetQuery(org, props.editId).queryKey, exact: true },
      { throwOnError: true },
    );
    await nextTick();
  } finally {
    reloading = false;
  }
}

async function disconnect() {
  if (!props.editId || disconnecting.value) return;
  disconnecting.value = true;
  try {
    await aiToolsetsService.oauthDisconnect(org, props.editId);
    // The list shows the sign-in state too; without this it keeps the cached one.
    void queryClient.invalidateQueries({ queryKey: aiToolsetKeys.list(org), exact: true });
    toast({ variant: "success", message: t("aiToolset.oauth.disconnectedToast") });
  } catch (err) {
    disconnecting.value = false;
    if ((err as { response?: { status?: number } })?.response?.status === 403) await refuseWrite();
    else toast({ variant: "error", message: t("aiToolset.oauth.disconnectFailed") });
    return;
  }
  try {
    await reloadToolset();
  } catch {
    toast({ variant: "error", message: t("aiToolset.oauth.reloadFailed") });
  } finally {
    disconnecting.value = false;
  }
}

function setSkill(value: string) {
  form.setFieldValue("skill.content", value);
}

/** Turns every kept secret into a required field, flagged with `error`, and focuses the first. */
async function requireKeptSecrets(paths: string[], error?: string) {
  for (const path of paths) {
    form.setFieldValue(`${path}.state` as never, "replacing" as never);
    form.setFieldValue(`${path}.value` as never, "" as never);
  }
  await nextTick();
  for (const path of error ? paths : []) {
    const meta = form.getFieldMeta(`${path}.value` as never);
    if (!meta) continue;
    // The why replaces the field's generic "required" until the user types.
    const errorMap = { onSubmit: error };
    form.setFieldMeta(`${path}.value` as never, { ...meta, errorMap } as never);
  }
  const first = document.querySelector<HTMLElement>(
    '[data-test="ai-toolset-form"] [data-state="replacing"] input',
  );
  first?.focus();
}

async function save(values: ToolsetFormValues): Promise<void> {
  formError.value = "";
  if (org !== page.org.value || unchanged.value) return;
  const reason = reenterReason(values, loaded.value, props.mergeSecrets, writeHeadersOn.value);
  if (reason) {
    forced.value = reason;
    await requireKeptSecrets(
      refusedSecretPaths(values, loaded.value, props.mergeSecrets, writeHeadersOn.value),
      reason === "destination" ? t("aiToolset.reenterSecretForUrl") : undefined,
    );
    return;
  }
  const data = savedData(values);
  const region_only = values.region_only;
  try {
    if (props.editId) {
      // The server refuses the edit with 409 when someone else saved since this copy loaded.
      const body: ToolsetUpdateRequest & { base_updated_at?: unknown } = {
        description: values.description ?? "",
        data,
        region_only,
        ...(renamed.value && { name: values.name }),
        ...(baseUpdatedAt !== undefined && { base_updated_at: baseUpdatedAt }),
      };
      await update.mutateAsync({ id: props.editId, body });
      toast({ variant: "success", message: t("assistant.toolsets.form.updated") });
    } else {
      const description = values.description || undefined;
      const body = { name: values.name, kind: values.kind, description, data, region_only };
      await create.mutateAsync(body);
      toast({ variant: "success", message: t("assistant.toolsets.form.added") });
    }
    form.reset(values);
    if (leaveSave) {
      leaveSave.saved = true;
      return;
    }
    toolsetDraft.markSaved();
    emit("done");
  } catch (err) {
    await showSaveError(err, values);
  }
}

/** The lists a current discovery shows are the ones saved, with when they were listed. */
function savedData(values: ToolsetFormValues) {
  if (values.kind !== "mcp") return toolsetDataOf(values, props.mergeSecrets);
  const lists = tools.lists.value;
  const mcp = {
    ...values.mcp,
    allowed_tools: lists.allowed,
    blocked_tools: lists.blocked,
    write_tools: lists.write,
    destructive_tools: destructiveTools(lists.write, values.mcp.destructive_tools),
  };
  const data: Record<string, unknown> = toolsetDataOf(
    { ...values, mcp },
    props.mergeSecrets,
    writeHeadersOn.value,
  );
  const at = tools.verifiedAt(values.mcp) ?? keptVerifiedAt(values.mcp);
  if (at) data.tools_verified_at = at;
  return data;
}

/** Every saved write entry, less the exact tools a current discovery marks `destructiveHint: false`;
 *  no write list leaves none, so every write stays destructive. */
function destructiveTools(write: string[] | null, stored: string[] | null): string[] | null {
  if (write === null) return null;
  if (!tools.current.value) {
    if (stored === null) return null;
    // Without a discovery nothing vouches for a write entry added since load, so it is destructive.
    const loadedWrite = new Set(loaded.value?.mcp.write_tools ?? []);
    return [...new Set([...stored, ...write.filter((entry) => !loadedWrite.has(entry))])];
  }
  const harmless = new Set(
    (tools.tools.value ?? [])
      .filter((tool) => tool.destructive_hint === false)
      .map((tool) => toolKey(tool.name)),
  );
  // A glob is kept whole, so every tool it matches stays destructive.
  return write.filter((entry) => !harmless.has(entry));
}

/** The stored mark still holds while the endpoint and its credentials are the ones loaded. */
function keptVerifiedAt(mcp: ToolsetFormValues["mcp"]): number | undefined {
  const stored = loaded.value?.mcp;
  const at = (record.data.value as { data?: { tools_verified_at?: unknown } } | undefined)?.data
    ?.tools_verified_at;
  if (!stored || typeof at !== "number") return undefined;
  // The mark was earned by a connection that is gone.
  if (authCode.value && !connection.value) return undefined;
  return discoveryKey(mcp) === discoveryKey(stored) ? at : undefined;
}

/** A 403 is already toasted by the transport; a refused kept secret and a named field get their own message. */
async function showSaveError(err: unknown, values: ToolsetFormValues) {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } })?.response;
  // A secret the store refused is a 403 too, but the caller still manages toolsets.
  if (res?.status === 403 && typeof res.data?.secret_error !== "string") {
    await refuseWrite();
    return;
  }
  if (res?.data?.error_code === "destination_changed") {
    forced.value = "refused";
    await requireKeptSecrets(
      keptSecretPaths(values, writeHeadersOn.value),
      t("aiToolset.reenterSecretForUrl"),
    );
    return;
  }
  const message = typeof res?.data?.message === "string" ? res.data.message.slice(0, 500) : "";
  const field = res?.data?.field;
  if (message && (field === "name" || field === "mcp.url")) {
    setServerFieldErrors(form, { [field]: raw(message) });
    return;
  }
  const code = typeof res?.data?.code === "string" ? res.data.code : "";
  const known = SHARED_APP_ERRORS[code];
  await showFormError(
    known ? t(known) : message ? raw(message) : t("assistant.toolsets.form.saveFailed"),
  );
}

/** A 403 is already toasted by the transport; the grant is gone, so the form turns read-only. */
async function refuseWrite() {
  await showFormError(t("assistant.toolsets.viewOnly"));
  emit("forbidden");
}

/** Save sits at the bottom of a long form, so the banner at its top is brought into view. */
async function showFormError(text: I18nText | string) {
  formError.value = text;
  await nextTick();
  formErrorAnchor.value?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
}
</script>
