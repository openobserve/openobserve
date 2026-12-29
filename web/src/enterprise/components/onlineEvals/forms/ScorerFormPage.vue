<template>
  <OForm
    class="scorer-form flex min-h-0 flex-1 flex-col gap-2.5"
    :form="form"
    v-slot="{ isSubmitting }"
  >
    <!-- Shared page header (same as JobFormPage) so the two eval forms read
         identically: Back pill in the module-icon slot, title, and the close
         button in #actions. The scorer type is NOT badged here — the title
         already says it ("New LLM Judge Scorer"); the badge only earns its
         place in ScorerList, where rows have no title to carry it. -->
    <OPageLayout
      :back="{
        label: t('onlineEvals.scorer.backTo'),
        onClick: cancel,
        dataTest: 'scorer-form-back-btn',
      }"
      bleed
    >
      <template #title>
        <span data-test="scorer-form-title">{{ titleText }}</span>
      </template>
      <div
        class="grid min-h-0 flex-1 grid-cols-[minmax(0,1.6fr)_minmax(20rem,0.9fr)] gap-0 overflow-hidden max-[68.75rem]:auto-rows-max max-[68.75rem]:grid-cols-1 max-[68.75rem]:overflow-y-auto @max-4xl/page:auto-rows-max @max-4xl/page:grid-cols-1 @max-4xl/page:overflow-y-auto max-[68.75rem]:[&>*]:overflow-visible @max-4xl/page:[&>*]:overflow-visible"
      >
        <!-- Plain scroll column, no card chrome: the sections inside are the
           cards now, so a bordered wrapper would frame them twice. Matches
           JobFormPage's left column. -->
        <div
          class="scorer-form__main [&_label:not(.o-input-label)]:text-text-heading p-page-edge flex min-h-0 min-w-0 flex-col gap-3 overflow-auto"
        >
          <!-- Identity -->
          <OFormSection
            class="shrink-0"
            :title="t('onlineEvals.scorer.identitySection')"
            data-test="scorer-form-identity-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <OFormInput
                  name="name"
                  :label="t('onlineEvals.scorer.nameLabel')"
                  :placeholder="
                    raw(formValues.scorerType === 'code' ? 'json_is_valid' : 'faithfulness_judge')
                  "
                  size="sm"
                  required
                  :disabled="mode === 'edit'"
                  data-test="scorer-form-name-input"
                />
              </div>

              <div>
                <OFormTextarea
                  name="description"
                  :label="t('onlineEvals.scorer.descriptionLabel')"
                  :placeholder="t('onlineEvals.scorer.descriptionPlaceholder')"
                  size="sm"
                  :rows="3"
                  data-test="scorer-form-description-input"
                />
              </div>

              <div>
                <OFormSelect
                  name="producesScoreConfigId"
                  :label="t('onlineEvals.scorer.producesScoreConfigLabel')"
                  :options="scoreConfigOptions"
                  :placeholder="t('onlineEvals.scorer.producesScoreConfigNone')"
                  size="md"
                  :disabled="mode === 'edit'"
                  data-test="scorer-form-score-config-select"
                  @update:modelValue="handleScoreConfigSelection"
                />

                <p
                  v-if="selectedScoreConfig"
                  class="text-text-secondary m-0 mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs"
                  data-test="scorer-form-score-config-summary"
                >
                  <span>
                    {{ t("onlineEvals.scorer.typeLabel") }}
                    <span class="font-mono">{{ dataTypeOf(selectedScoreConfig) }}</span>
                  </span>
                  <template v-if="selectedRange">
                    <span class="text-text-secondary">·</span>
                    <span class="text-text-secondary">
                      {{ t("onlineEvals.scorer.rangeLabel") }}
                      <span class="font-mono">{{ selectedRange }}</span>
                    </span>
                  </template>
                  <span class="text-text-secondary">·</span>
                  <span class="text-text-secondary">
                    {{ t("onlineEvals.scorer.healthyLabel") }}
                    <span class="font-mono">{{ selectedHealthy }}</span>
                  </span>
                </p>

                <div
                  v-if="newerScoreConfigVersion"
                  class="text-text-secondary mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                  data-test="scorer-form-score-config-outdated"
                >
                  <span>
                    {{
                      t("onlineEvals.scorer.scoreConfigVersionOutdated", {
                        current: formValues.producesScoreConfigVersion,
                        latest: newerScoreConfigVersion,
                      })
                    }}
                  </span>
                  <OButton
                    variant="outline"
                    size="sm"
                    data-test="scorer-form-use-latest-score-config-btn"
                    @click="useLatestScoreConfigVersion"
                  >
                    {{ t("onlineEvals.scorer.useLatestScoreConfigVersion") }}
                  </OButton>
                </div>
              </div>
            </div>
          </OFormSection>

          <!-- LLM Judge configuration -->
          <OFormSection
            v-if="formValues.scorerType === 'llm_judge'"
            class="shrink-0"
            :title="t('onlineEvals.scorer.judgeSection')"
            data-test="scorer-form-judge-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <div class="flex items-end gap-2">
                  <OFormSelect
                    name="providerId"
                    :label="t('onlineEvals.scorer.providerLabel')"
                    :options="providerOptions"
                    :placeholder="t('onlineEvals.scorer.providerPlaceholder')"
                    size="md"
                    required
                    class="min-w-0 flex-1"
                    data-test="scorer-form-provider-select"
                  >
                    <template #tooltip>
                      <OTooltip max-width="20rem" hoverable>
                        <template #content>
                          <i18n-t keypath="onlineEvals.scorer.providerHelp" tag="span">
                            <template #settingsLink>
                              <router-link
                                :to="{ name: 'llmProviders' }"
                                class="text-accent font-semibold no-underline hover:underline"
                                target="_blank"
                              >
                                {{ t("onlineEvals.scorer.providerHelpLink") }}
                              </router-link>
                            </template>
                          </i18n-t>
                        </template>
                      </OTooltip>
                    </template>
                  </OFormSelect>
                  <OButton
                    variant="ghost"
                    size="icon-md"
                    icon-left="refresh"
                    :loading="isRefreshingProviders"
                    :aria-label="t('onlineEvals.scorer.refreshProviders')"
                    data-test="scorer-form-provider-refresh-btn"
                    @click="$emit('refresh-providers')"
                  >
                    <OTooltip :content="t('onlineEvals.scorer.refreshProviders')" />
                  </OButton>
                </div>

                <p
                  v-if="selectedProvider"
                  class="text-text-secondary m-0 mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs"
                  data-test="scorer-form-provider-summary"
                >
                  <span class="text-text-secondary">
                    {{ t("onlineEvals.scorer.endpointLabel") }}
                    <span class="font-mono">{{ resolvedEndpointOf(selectedProvider) || "—" }}</span>
                  </span>
                  <span class="text-text-secondary">·</span>
                  <span class="text-text-secondary">
                    {{ t("onlineEvals.scorer.defaultModelPreviewLabel") }}
                    <span class="font-mono">{{ defaultModelOf(selectedProvider) || "—" }}</span>
                  </span>
                  <span class="text-text-secondary">·</span>
                  <span class="text-text-secondary">
                    {{ t("onlineEvals.scorer.authLabel") }}
                    <span class="font-mono">{{ t("onlineEvals.scorer.authConfigured") }}</span>
                  </span>
                </p>
              </div>

              <div class="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
                <OFormInput
                  name="model"
                  :label="t('onlineEvals.scorer.modelLabel')"
                  :placeholder="t('onlineEvals.scorer.modelPlaceholder')"
                  size="sm"
                  data-test="scorer-form-model-input"
                />
                <OFormInput
                  name="temperature"
                  :label="t('onlineEvals.scorer.temperatureLabel')"
                  :placeholder="t('onlineEvals.scorer.temperaturePlaceholder')"
                  type="number"
                  size="sm"
                  :min="0"
                  :max="2"
                  step="0.1"
                  data-test="scorer-form-temperature-input"
                >
                  <template #tooltip>
                    <OTooltip
                      :content="t('onlineEvals.scorer.temperatureHelp')"
                      max-width="20rem"
                    />
                  </template>
                </OFormInput>
              </div>

              <div>
                <OFormTextarea
                  name="template"
                  :label="t('onlineEvals.scorer.promptLabel')"
                  size="sm"
                  required
                  :rows="8"
                  data-test="scorer-form-prompt-input"
                />
              </div>

              <div class="flex flex-col gap-3.5">
                <OFormCheckbox
                  name="includeReasoning"
                  class="scorer-extras__toggle"
                  data-test="scorer-form-include-reasoning"
                >
                  <template #label>
                    <span class="text-text-heading inline-flex items-center text-xs font-semibold">
                      {{ t("onlineEvals.scorer.includeReasoningLabel") }}
                      <span
                        tabindex="0"
                        role="img"
                        class="text-text-secondary ms-1 inline-flex items-center"
                        :aria-label="t('onlineEvals.scorer.includeReasoningHint')"
                      >
                        <OIcon name="info-outline" size="sm" />
                        <OTooltip
                          :content="t('onlineEvals.scorer.includeReasoningHint')"
                          max-width="20rem"
                        />
                      </span>
                    </span>
                  </template>
                </OFormCheckbox>

                <div class="flex flex-col gap-0.5">
                  <strong
                    v-if="!decisionProvider"
                    class="inline-flex items-center text-xs font-semibold"
                  >
                    {{ t("onlineEvals.scorer.extraFieldsLabel") }}
                    <span
                      tabindex="0"
                      role="img"
                      class="text-text-secondary ms-1 inline-flex items-center"
                      :aria-label="t('onlineEvals.scorer.extraFieldsHint')"
                    >
                      <OIcon name="info-outline" size="sm" />
                      <OTooltip
                        :content="t('onlineEvals.scorer.extraFieldsHint')"
                        max-width="20rem"
                      />
                    </span>
                  </strong>
                  <small
                    v-if="decisionProvider"
                    class="text-2xs text-text-secondary block"
                    data-test="scorer-form-decision-provider-note"
                    >{{ t("onlineEvals.scorer.decisionProviderNote") }}</small
                  >
                </div>

                <div
                  v-if="!decisionProvider && formValues.extraMetadataFields.length"
                  class="flex flex-col gap-1.5"
                  data-test="scorer-form-extra-fields"
                >
                  <div
                    class="text-2xs text-text-secondary grid grid-cols-[minmax(7.5rem,1fr)_6.875rem_minmax(8.75rem,2fr)_1.75rem] items-center gap-2 font-semibold"
                  >
                    <span>{{ t("onlineEvals.scorer.extraFields.colName") }}</span>
                    <span>{{ t("onlineEvals.scorer.extraFields.colType") }}</span>
                    <span>{{ t("onlineEvals.scorer.extraFields.colDescription") }}</span>
                    <span aria-hidden="true" />
                  </div>
                  <div
                    v-for="(field, idx) in formValues.extraMetadataFields"
                    :key="idx"
                    class="grid grid-cols-[minmax(7.5rem,1fr)_6.875rem_minmax(8.75rem,2fr)_1.75rem] items-center gap-2"
                  >
                    <OFormInput
                      :name="`extraMetadataFields[${idx}].name`"
                      size="sm"
                      :placeholder="t('onlineEvals.scorer.extraFields.namePlaceholder')"
                      :class="{
                        'has-error': field.name && extraFieldNameDuplicates.has(field.name),
                      }"
                      :data-test="`scorer-form-extra-field-name-${idx}`"
                    />
                    <OFormSelect
                      :name="`extraMetadataFields[${idx}].type`"
                      size="md"
                      :options="extraFieldTypeOptions"
                      :data-test="`scorer-form-extra-field-type-${idx}`"
                    />
                    <OFormInput
                      :name="`extraMetadataFields[${idx}].description`"
                      size="sm"
                      :placeholder="t('onlineEvals.scorer.extraFields.descriptionPlaceholder')"
                      :data-test="`scorer-form-extra-field-description-${idx}`"
                    />
                    <OButton
                      variant="ghost"
                      size="icon-xs"
                      icon-left="close"
                      :aria-label="t('onlineEvals.buttons.remove')"
                      :data-test="`scorer-form-extra-field-remove-${idx}`"
                      @click="removeExtraField(idx)"
                    />
                  </div>
                </div>

                <div class="flex justify-between gap-3">
                  <OButton
                    v-if="!decisionProvider"
                    variant="ghost-primary"
                    size="xs"
                    :disabled="formValues.extraMetadataFields.length >= MAX_EXTRA_FIELDS"
                    data-test="scorer-form-extra-field-add"
                    @click="addExtraField"
                  >
                    {{ t("onlineEvals.scorer.extraFields.addButton") }}
                    <span class="text-text-secondary ms-1 font-normal">
                      ({{ formValues.extraMetadataFields.length }} / {{ MAX_EXTRA_FIELDS }})
                    </span>
                  </OButton>

                  <OButton
                    class="scorer-extras__preview"
                    variant="ghost-primary"
                    size="xs"
                    data-test="scorer-form-preview-schema"
                    @click="previewOutputSchema"
                  >
                    {{ t("onlineEvals.scorer.extraFields.previewSchema") }}
                  </OButton>
                </div>
              </div>
            </div>
          </OFormSection>

          <OFormSection
            v-else-if="formValues.scorerType === 'code'"
            class="shrink-0"
            :title="t('codeScorer.codeSection')"
            data-test="scorer-form-code-section"
          >
            <div class="flex flex-col gap-3">
              <div class="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] items-end gap-3">
                <OSelect
                  :model-value="starterKey"
                  :label="t('codeScorer.startFromLabel')"
                  :options="starterOptions"
                  :placeholder="t('codeScorer.startFromPlaceholder')"
                  size="md"
                  data-test="scorer-form-code-starter"
                  @update:model-value="applyStarter"
                />
                <ODescriptionList>
                  <ODescriptionItem :label="t('codeScorer.languageLabel')" stacked>
                    {{ t("codeScorer.languageJavascript") }}
                  </ODescriptionItem>
                </ODescriptionList>
              </div>

              <div>
                <span class="text-text-heading mb-1 flex items-center text-xs font-semibold">
                  {{ t("codeScorer.functionLabel") }}
                  <span class="text-status-error-text ms-0.5">*</span>
                  <span
                    tabindex="0"
                    role="img"
                    class="text-text-secondary ms-1 inline-flex items-center"
                    :aria-label="`${t('codeScorer.sandboxTitle')}. ${t('codeScorer.sandboxNote')}`"
                    data-test="scorer-form-code-sandbox-note"
                  >
                    <OIcon name="info-outline" size="sm" />
                    <OTooltip max-width="20rem">
                      <template #content>
                        <div class="flex flex-col gap-1">
                          <strong class="font-semibold">{{ t("codeScorer.sandboxTitle") }}</strong>
                          <span>{{ t("codeScorer.sandboxNote") }}</span>
                          <span>{{ t("codeScorer.returnHint") }}</span>
                        </div>
                      </template>
                    </OTooltip>
                  </span>
                </span>
                <div class="h-64">
                  <CodeEditor
                    editor-id="scorer-form-code-editor"
                    class="rounded-default border-border-default h-full border"
                    language="javascript"
                    :query="formValues.template"
                    :show-auto-complete="false"
                    data-test="scorer-form-code-editor"
                    @update:query="(v: string) => form.setFieldValue('template', v ?? '')"
                  />
                </div>
                <p
                  v-if="codeVariables === null"
                  class="text-2xs text-status-error-text m-0 mt-1"
                  data-test="scorer-form-code-signature-error"
                >
                  {{ t("codeScorer.signatureRequired") }}
                </p>
                <div
                  v-else
                  class="text-2xs mt-1.5 flex flex-wrap items-center gap-1.5"
                  data-test="scorer-form-code-variables"
                >
                  <span class="text-text-secondary">{{ t("codeScorer.variablesLabel") }}</span>
                  <OTag
                    v-for="v in codeVariables"
                    :key="v"
                    variant="default-soft"
                    size="sm"
                    class="font-mono"
                    :label="raw(v)"
                  />
                </div>
              </div>
            </div>
          </OFormSection>

          <!-- Endpoint -->
          <OFormSection
            v-else
            class="shrink-0"
            :title="t('onlineEvals.scorer.endpointSection')"
            data-test="scorer-form-endpoint-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <label
                  :for="remoteEndpointId"
                  class="text-text-heading mb-1 flex items-center text-xs font-semibold"
                >
                  {{ t("onlineEvals.scorer.remoteUrlLabel") }}
                  <span class="text-status-error-text ms-0.5">*</span>
                </label>
                <div class="scorer-url-bar grid grid-cols-[6.5rem_minmax(0,1fr)] gap-0">
                  <OFormSelect
                    name="httpMethod"
                    size="md"
                    :options="httpMethodOptions"
                    :searchable="false"
                    data-test="scorer-form-remote-method-select"
                  />
                  <OFormInput
                    :id="remoteEndpointId"
                    name="remoteEndpoint"
                    :placeholder="t('onlineEvals.scorer.remoteEndpointPlaceholder')"
                    size="sm"
                    data-test="scorer-form-remote-endpoint-input"
                  />
                </div>
              </div>

              <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3">
                <div>
                  <OFormInput
                    name="timeoutMs"
                    :label="t('onlineEvals.scorer.remoteTimeoutLabel')"
                    type="number"
                    size="sm"
                    :min="0"
                    data-test="scorer-form-remote-timeout"
                  />
                </div>
                <div>
                  <OFormInput
                    name="maxRetries"
                    :label="t('onlineEvals.scorer.remoteRetriesLabel')"
                    type="number"
                    size="sm"
                    :min="0"
                    data-test="scorer-form-remote-retries"
                  />
                </div>
                <div>
                  <OFormSelect
                    name="backoffStrategy"
                    :label="t('onlineEvals.scorer.remoteBackoffLabel')"
                    size="md"
                    :options="backoffOptions"
                    :searchable="false"
                    data-test="scorer-form-remote-backoff"
                  />
                </div>
              </div>
            </div>
          </OFormSection>

          <!-- Authentication -->
          <OFormSection
            v-if="formValues.scorerType === 'remote'"
            class="shrink-0"
            :title="t('onlineEvals.scorer.authSection')"
            data-test="scorer-form-auth-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <!-- Clearable so a user can return to "no auth": the auth-type
                 options list only bearer/basic/api_key (a "" option can't be
                 selected — OSelect treats "" as unselected), and each of those
                 makes its token fields required. Without the ✕, picking a type
                 by accident (or wanting to remove auth on edit) would be a trap
                 with no way back to the empty/no-auth state. -->
                <OFormSelect
                  name="authType"
                  :label="t('onlineEvals.scorer.remoteAuthLabel')"
                  size="md"
                  :options="authTypeOptions"
                  :searchable="false"
                  :clearable="true"
                  :placeholder="t('onlineEvals.scorer.remoteAuth.placeholder')"
                  data-test="scorer-form-remote-auth-type"
                />
              </div>

              <div v-if="formValues.authType === 'bearer'">
                <SecretValueFormInput
                  name="authBearerToken"
                  :label="t('onlineEvals.scorer.remoteAuth.tokenLabel')"
                  :placeholder="t('onlineEvals.scorer.remoteAuth.bearerTokenPlaceholder')"
                  size="sm"
                  required
                  :destination-url="formValues.remoteEndpoint"
                  :suggested-name="suggestSecretName(formValues.name || 'scorer', 'token')"
                  data-test="scorer-form-remote-auth-bearer-token"
                >
                  <template #tooltip>
                    <OTooltip
                      :content="t('onlineEvals.scorer.remoteAuth.encryptedHint')"
                      max-width="20rem"
                    />
                  </template>
                </SecretValueFormInput>
              </div>

              <div
                v-if="formValues.authType === 'basic'"
                class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3"
              >
                <div>
                  <OFormInput
                    name="authBasicUsername"
                    :label="t('onlineEvals.scorer.remoteAuth.usernameLabel')"
                    :placeholder="t('onlineEvals.scorer.remoteAuth.basicUsernamePlaceholder')"
                    size="sm"
                    required
                    data-test="scorer-form-remote-auth-basic-username"
                  />
                </div>
                <div>
                  <SecretValueFormInput
                    name="authBasicPassword"
                    :label="t('onlineEvals.scorer.remoteAuth.passwordLabel')"
                    :placeholder="t('onlineEvals.scorer.remoteAuth.basicPasswordPlaceholder')"
                    size="sm"
                    required
                    :destination-url="formValues.remoteEndpoint"
                    :suggested-name="suggestSecretName(formValues.name || 'scorer', 'password')"
                    data-test="scorer-form-remote-auth-basic-password"
                  >
                    <template #tooltip>
                      <OTooltip
                        :content="t('onlineEvals.scorer.remoteAuth.encryptedHint')"
                        max-width="20rem"
                      />
                    </template>
                  </SecretValueFormInput>
                </div>
              </div>

              <div
                v-if="formValues.authType === 'api_key'"
                class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3"
              >
                <div>
                  <OFormInput
                    name="authApiKeyHeaderName"
                    :label="t('onlineEvals.scorer.remoteAuth.headerNameLabel')"
                    :placeholder="t('onlineEvals.scorer.remoteAuth.apiKeyHeaderPlaceholder')"
                    size="sm"
                    required
                    data-test="scorer-form-remote-auth-apikey-header"
                  />
                </div>
                <div>
                  <SecretValueFormInput
                    name="authApiKeyToken"
                    :label="t('onlineEvals.scorer.remoteAuth.tokenLabel')"
                    :placeholder="t('onlineEvals.scorer.remoteAuth.apiKeyTokenPlaceholder')"
                    size="sm"
                    required
                    :destination-url="formValues.remoteEndpoint"
                    :suggested-name="suggestSecretName(formValues.name || 'scorer', 'api_key')"
                    data-test="scorer-form-remote-auth-apikey-token"
                  >
                    <template #tooltip>
                      <OTooltip
                        :content="t('onlineEvals.scorer.remoteAuth.encryptedHint')"
                        max-width="20rem"
                      />
                    </template>
                  </SecretValueFormInput>
                </div>
              </div>
            </div>
          </OFormSection>

          <!-- Custom headers -->
          <OFormSection
            v-if="formValues.scorerType === 'remote'"
            class="shrink-0"
            :title="t('onlineEvals.scorer.headersSection')"
            :info="t('onlineEvals.scorer.remoteHeaders.subtitle')"
            data-test="scorer-form-headers-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <div
                  v-if="formValues.customHeaders.length"
                  class="flex flex-col gap-1.5"
                  data-test="scorer-form-remote-headers"
                >
                  <div
                    class="text-2xs text-text-secondary grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem] items-center gap-1.5 font-semibold"
                  >
                    <span>{{ t("onlineEvals.scorer.remoteHeaders.colName") }}</span>
                    <span>{{ t("onlineEvals.scorer.remoteHeaders.colValue") }}</span>
                    <span aria-hidden="true" />
                  </div>
                  <div
                    v-for="(header, idx) in formValues.customHeaders"
                    :key="idx"
                    class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem] items-center gap-1.5"
                  >
                    <OFormInput
                      :name="`customHeaders[${idx}].key`"
                      size="sm"
                      :placeholder="t('onlineEvals.scorer.remoteHeaders.keyPlaceholder')"
                      :data-test="`scorer-form-remote-header-key-${idx}`"
                    />
                    <SecretRefFormInput
                      :name="`customHeaders[${idx}].value`"
                      kind="text"
                      :destination-url="formValues.remoteEndpoint"
                      :header-names="formValues.customHeaders.map((h) => h.key)"
                      :placeholder="t('onlineEvals.scorer.remoteHeaders.valuePlaceholder')"
                      :aria-label="t('onlineEvals.scorer.remoteHeaders.colValue')"
                      :suggested-name="
                        suggestSecretName(formValues.name || 'scorer', header.key || 'header')
                      "
                      :data-test="`scorer-form-remote-header-value-${idx}`"
                    />
                    <OButton
                      variant="ghost"
                      size="icon-xs"
                      icon-left="close"
                      :aria-label="t('onlineEvals.buttons.remove')"
                      :data-test="`scorer-form-remote-header-remove-${idx}`"
                      @click="removeCustomHeader(idx)"
                    />
                  </div>
                </div>

                <div class="flex justify-between gap-3">
                  <OButton
                    variant="ghost-primary"
                    size="xs"
                    data-test="scorer-form-remote-header-add"
                    @click="addCustomHeader"
                  >
                    {{ t("onlineEvals.scorer.remoteHeaders.addButton") }}
                  </OButton>
                </div>
              </div>
            </div>
          </OFormSection>

          <!-- Request body template -->
          <OFormSection
            v-if="formValues.scorerType === 'remote'"
            class="shrink-0"
            :title="t('onlineEvals.scorer.requestBodySection')"
            data-test="scorer-form-body-section"
          >
            <div class="flex flex-col gap-3">
              <div>
                <OFormTextarea
                  name="template"
                  :label="t('onlineEvals.scorer.requestBodyLabel')"
                  size="sm"
                  required
                  :rows="10"
                  data-test="scorer-form-request-body-input"
                />
                <div class="text-2xs mt-1.5 flex flex-wrap items-center gap-1.5">
                  <span class="text-text-secondary">
                    {{ t("onlineEvals.scorer.promptVariablesLabel") }}
                  </span>
                  <OTag
                    v-for="v in promptVariables"
                    :key="v"
                    variant="default-soft"
                    size="sm"
                    class="font-mono"
                    :label="raw(formatTemplateVariable(v))"
                  />
                </div>
              </div>
            </div>
          </OFormSection>
        </div>

        <ScorerTestPanel
          :variables="scorerTestVariables"
          :inputs="scorerTestInputs"
          :state="scorerTestState"
          :result="scorerTestResult"
          :error-message="scorerTestError"
          :can-run="canRunScorerTest"
          :free="formValues.scorerType === 'code'"
          @run="onRunScorerTest"
          @update:inputs="scorerTestInputs = $event"
        />
      </div>

      <footer
        class="bg-surface-base border-border-default px-page-edge sticky bottom-0 z-1 flex shrink-0 items-center justify-end gap-2 border-t py-3"
      >
        <OButton
          data-test="scorer-form-cancel-btn"
          type="button"
          variant="outline"
          size="sm-action"
          :disabled="isSubmitting"
          @click="cancel"
        >
          {{ t("onlineEvals.buttons.cancel") }}
        </OButton>
        <OButton
          data-test="scorer-form-save-btn"
          type="submit"
          variant="primary"
          size="sm-action"
          :loading="isSubmitting"
        >
          {{ t("onlineEvals.buttons.save") }}
        </OButton>
      </footer>

      <ODialog
        v-model:open="schemaPreviewOpen"
        data-test="scorer-form-schema-preview-dialog"
        size="md"
        :title="t('onlineEvals.scorer.extraFields.schemaTitle')"
      >
        <p v-if="isLoadingSchemaPreview" class="text-text-secondary m-0 p-3 text-xs">
          {{ t("onlineEvals.scorer.extraFields.schemaLoading") }}
        </p>
        <p v-else-if="schemaPreviewError" class="text-status-error-text m-0 p-3 text-xs">
          {{ schemaPreviewError }}
        </p>
        <OCodeBlock
          v-else
          :code="schemaPreview"
          lang="json"
          :toolbar="false"
          :copyable="false"
          :max-lines="24"
        />

        <template #footer>
          <div class="flex w-full items-center justify-between gap-2">
            <OButton
              data-test="scorer-form-schema-copy-btn"
              variant="outline"
              size="sm-action"
              :icon-left="schemaJustCopied ? 'check' : 'content-copy'"
              :disabled="!schemaPreview || isLoadingSchemaPreview"
              @click="copySchemaToClipboard"
            >
              {{ copyButtonLabel }}
            </OButton>
            <OButton
              data-test="scorer-form-schema-close-btn"
              variant="primary"
              size="sm-action"
              @click="schemaPreviewOpen = false"
            >
              {{ t("onlineEvals.buttons.close") }}
            </OButton>
          </div>
        </template>
      </ODialog>
    </OPageLayout>
    <EditorDraftDialogs :draft="scorerDraft" />
  </OForm>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, toRef, useId, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import SecretValueFormInput from "@/components/secrets/SecretValueFormInput.vue";
import SecretRefFormInput from "@/components/secrets/SecretRefFormInput.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormCheckbox from "@/lib/forms/Checkbox/OFormCheckbox.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import onlineEvalsService, {
  type ExtraMetadataField,
  type Provider,
  type ScoreConfig,
  type Scorer,
  type ScorerTestPayload,
  type ScorerType,
} from "@/services/online-evals.service";
import {
  dataTypeOf,
  defaultModelOf,
  entityId,
  resolvedEndpointOf,
  valueOf,
} from "../utils/evalEntity";
import { isDecisionOnlyProvider } from "@/services/llm-playground.service";
import { extractTemplateVariables, formatTemplateVariable, showError } from "../utils/evalFormat";
import { useScorerTest } from "../composables/useScorerTest";
import { CODE_SCORER_STARTERS, scoreFunctionParams } from "../utils/codeScorerStarters";
import ScorerTestPanel from "./scorer/ScorerTestPanel.vue";
import { makeScorerFormSchema, type ScorerForm } from "./ScorerFormPage.schema";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import { useEditorDraft } from "@/composables/useEditorDraft";
import { leavesEvalForm } from "../utils/routeSync";
import { saveScorerMutation } from "@/services/online-evals.service.queries";
import { useMutation } from "@tanstack/vue-query";

const props = defineProps<{
  orgId: string;
  mode: "create" | "edit";
  row: Scorer | null;
  scorerType: ScorerType;
  providers: Provider[];
  scoreConfigs: ScoreConfig[];
  scoreConfigVersions: Record<string, ScoreConfig[]>;
  isRefreshingProviders?: boolean;
}>();

const emit = defineEmits<{
  (e: "saved"): void;
  (e: "cancel"): void;
  /** Saved from the leave dialog: the list reloads while the pending navigation closes the form. */
  (e: "persisted"): void;
  (e: "request-versions", scoreConfigId: string): void;
  (e: "refresh-providers"): void;
}>();

const { t } = useI18nTyped();
const remoteEndpointId = useId();
const { confirm } = useConfirmDialog();
const saveScorer = useMutation(() => saveScorerMutation(props.orgId));
const CodeEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));

// Co-located Zod schema (factory keeps messages i18n-driven). The form is
// mounted fresh for each create/edit action, so building it once is safe.
const scorerFormSchema = makeScorerFormSchema(t);

// This component owns <OForm>, so it creates the form with useOForm and reads it
// reactively via form.useStore. `formValues` drives the template reads that need
// live form state: the
// `scorerType`/`authType` `v-if` sections, the previews
// (selectedScoreConfig/selectedProvider), the duplicate-field highlight, the
// repeatable-row arrays (extraMetadataFields/customHeaders), and the live Scorer
// Test panel + schema-preview. Writes go through form.setFieldValue; the @submit
// handler builds the payload from the validated `value`.
const form = useOForm<ScorerForm>({
  defaultValues: initForm(props.row, props.scorerType),
  schema: scorerFormSchema,
  onSubmit: save,
});
const formValues = form.useStore((s: any) => s.values as ScorerForm);

const {
  scorerTestInputs,
  scorerTestState,
  scorerTestVariables,
  scorerTestResult,
  scorerTestError,
  runScorerTest,
} = useScorerTest(
  toRef(() => formValues.value.template),
  t,
  (template) =>
    formValues.value.scorerType === "code"
      ? (scoreFunctionParams(template) ?? [])
      : extractTemplateVariables(template),
);

// `null` when the parameters cannot be read, which the schema also refuses.
const codeVariables = computed(() => scoreFunctionParams(formValues.value.template || ""));

// A new Code scorer opens on the first starter, as the design shows.
const starterKey = ref(
  props.mode === "create" && props.scorerType === "code" ? CODE_SCORER_STARTERS[0].key : "",
);
const starterOptions = computed(() =>
  CODE_SCORER_STARTERS.map((starter) => ({
    label: t(`codeScorer.starters.${starter.key}.title`),
    value: starter.key,
  })),
);

// A starter-filled description is replaced too, so the scorer never describes another check.
async function applyStarter(key: unknown) {
  const starter = CODE_SCORER_STARTERS.find((s) => s.key === key);
  if (!starter) return;
  const current = formValues.value.template?.trim() ?? "";
  const edited = !!current && !CODE_SCORER_STARTERS.some((s) => s.source.trim() === current);
  if (
    edited &&
    !(await confirm({
      title: t("codeScorer.replaceTitle"),
      message: t("codeScorer.replaceMessage", {
        starter: t(`codeScorer.starters.${starter.key}.title`),
      }),
      confirmLabel: t("codeScorer.replaceConfirm"),
      cancelLabel: t("common.cancel"),
    }))
  ) {
    return;
  }
  starterKey.value = starter.key;
  form.setFieldValue("template", starter.source);
  if (props.mode === "create" && !formValues.value.name?.trim()) {
    form.setFieldValue("name", starter.key);
  }
  const description = formValues.value.description?.trim() ?? "";
  const starterDescription = CODE_SCORER_STARTERS.some(
    (s) => t(`codeScorer.starters.${s.key}.description`) === description,
  );
  if (!description || starterDescription) {
    form.setFieldValue("description", t(`codeScorer.starters.${starter.key}.description`));
  }
}

const canRunScorerTest = computed(() => {
  if (!props.orgId) return false;
  if (!formValues.value.name?.trim()) return false;
  if (!formValues.value.template?.trim()) return false;
  if (formValues.value.scorerType === "llm_judge") {
    if (!formValues.value.providerId) return false;
  } else if (formValues.value.scorerType === "remote") {
    if (!formValues.value.remoteEndpoint?.trim()) return false;
  } else if (codeVariables.value === null) {
    return false;
  }
  if (scorerTestVariables.value.length === 0) return false;
  return scorerTestVariables.value.every(
    (variable) => String(scorerTestInputs.value[variable] ?? "").trim().length > 0,
  );
});

function buildScorerTestPayload(): ScorerTestPayload {
  const isLlmJudge = formValues.value.scorerType === "llm_judge";
  const scoreConfigRef: Record<string, any> = {};
  if (formValues.value.producesScoreConfigId) {
    scoreConfigRef.producesScoreConfigId = formValues.value.producesScoreConfigId;
    if (formValues.value.pinScoreConfigVersion && formValues.value.producesScoreConfigVersion) {
      scoreConfigRef.producesScoreConfigVersion = Number(
        formValues.value.producesScoreConfigVersion,
      );
    }
  }

  const scorer: ScorerTestPayload["scorer"] = isLlmJudge
    ? {
        type: "llm_judge" as const,
        ...scoreConfigRef,
        template: formValues.value.template,
        params: {
          provider_id: formValues.value.providerId,
          ...(formValues.value.model.trim() ? { model: formValues.value.model.trim() } : {}),
          ...temperatureParam(formValues.value.temperature),
          include_reasoning: formValues.value.includeReasoning,
          ...(cleanedExtraFields.value.length
            ? { extra_metadata_fields: cleanedExtraFields.value }
            : {}),
        },
      }
    : formValues.value.scorerType === "code"
      ? { type: "code" as const, ...scoreConfigRef, template: formValues.value.template }
      : {
          type: "remote" as const,
          ...scoreConfigRef,
          template: formValues.value.template,
          params: buildRemoteParams(formValues.value),
        };

  return {
    name: formValues.value.name.trim(),
    ...(formValues.value.description?.trim()
      ? { description: formValues.value.description.trim() }
      : {}),
    scorer,
    inputVariables: { ...scorerTestInputs.value },
    ...(props.mode === "edit" && props.row ? { entityId: entityId(props.row) } : {}),
  };
}

function onRunScorerTest() {
  if (!canRunScorerTest.value) return;
  void runScorerTest(props.orgId, buildScorerTestPayload());
}

const MAX_EXTRA_FIELDS = 10;

const extraFieldTypeOptions = computed(() => [
  { label: t("onlineEvals.scorer.extraFields.typeString"), value: "string" },
  { label: t("onlineEvals.scorer.extraFields.typeNumber"), value: "number" },
  { label: t("onlineEvals.scorer.extraFields.typeBoolean"), value: "boolean" },
]);

const httpMethodOptions = computed(() =>
  ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ label: raw(m), value: m })),
);

const authTypeOptions = computed(() => [
  { label: t("onlineEvals.scorer.remoteAuth.bearer"), value: "bearer" },
  { label: t("onlineEvals.scorer.remoteAuth.basic"), value: "basic" },
  { label: t("onlineEvals.scorer.remoteAuth.apiKey"), value: "api_key" },
]);

const backoffOptions = computed(() => [
  { label: t("onlineEvals.scorer.remoteBackoff.exponential"), value: "exponential" },
  { label: t("onlineEvals.scorer.remoteBackoff.linear"), value: "linear" },
  { label: t("onlineEvals.scorer.remoteBackoff.fixed"), value: "fixed" },
]);

// Custom headers are a FORM-OWNED field-array — add/remove operate directly on
// the one form (the single source of truth); the template v-for + build helpers
// read it back via `formValues`.
function addCustomHeader() {
  const cur = formValues.value.customHeaders;
  form.setFieldValue("customHeaders", [...cur, { key: "", value: "" }], {
    dontUpdateMeta: true,
  });
}

function removeCustomHeader(index: number) {
  const cur = formValues.value.customHeaders;
  form.setFieldValue(
    "customHeaders",
    cur.filter((_, i) => i !== index),
    { dontUpdateMeta: true },
  );
}

// Pure cleaners — used reactively against the read-mirror (the computeds below,
// for the live duplicate-name highlight + the Test panel) AND at @submit against
// the validated `value`. They take their source so the @submit handler never
// reads the mirror.
function cleanHeaders(headers: CustomHeader[]) {
  return headers
    .map((h) => ({ key: h.key.trim(), value: h.value }))
    .filter((h) => h.key.length > 0);
}

// A row's `description` is free text the user typed, never a translated literal.
type ExtraMetadataFieldRow = {
  name: string;
  type: ExtraMetadataField["type"];
  description?: string;
};

function cleanExtraFields(fields: ExtraMetadataFieldRow[]): ExtraMetadataField[] {
  return fields
    .map((field) => ({
      name: field.name.trim(),
      type: field.type,
      description: field.description?.trim() || undefined,
    }))
    .filter((field) => field.name.length > 0)
    .map((field) => ({
      name: field.name,
      type: field.type,
      ...(field.description ? { description: raw(field.description) } : {}),
    }));
}

// A decision provider fills no extra fields, whatever was set before switching to it.
const cleanedExtraFields = computed<ExtraMetadataField[]>(() =>
  decisionProvider.value ? [] : cleanExtraFields(formValues.value.extraMetadataFields),
);

// Builds the remote `auth` / `params` from a SOURCE object — the live `form`
// mirror for the Test panel, or the validated `value` at @submit.
function buildAuthPayload(src: ScorerForm): Record<string, any> | null {
  const kind = src.authType;
  if (kind === "bearer") {
    const token = src.authBearerToken.trim();
    if (!token) return null;
    return { type: "bearer", token };
  }
  if (kind === "basic") {
    const username = src.authBasicUsername.trim();
    const password = src.authBasicPassword.trim();
    if (!username || !password) return null;
    return { type: "basic", username, password };
  }
  if (kind === "api_key") {
    const token = src.authApiKeyToken.trim();
    const headerName = src.authApiKeyHeaderName.trim();
    if (!token || !headerName) return null;
    return { type: "api_key", token, header_name: headerName };
  }
  return null;
}

function buildRemoteParams(src: ScorerForm): Record<string, any> {
  const params: Record<string, any> = {
    // Trim stray whitespace around a pasted URL so it never reaches the payload.
    endpoint: src.remoteEndpoint.trim(),
    http_method: src.httpMethod || DEFAULT_HTTP_METHOD,
    timeout_ms: Number(src.timeoutMs) || DEFAULT_TIMEOUT_MS,
  };
  const retries = Number(src.maxRetries);
  if (Number.isFinite(retries) && retries > 0) params.max_retries = retries;
  const auth = buildAuthPayload(src);
  if (auth) params.auth = auth;
  const headers = cleanHeaders(src.customHeaders);
  if (headers.length) params.custom_headers = headers;
  return params;
}

const extraFieldNameDuplicates = computed(() => {
  const seen = new Map<string, number>();
  for (const field of cleanedExtraFields.value) {
    seen.set(field.name, (seen.get(field.name) ?? 0) + 1);
  }
  return new Set(
    Array.from(seen.entries())
      .filter(([, count]) => count > 1)
      .map(([name]) => name),
  );
});

// Extra-metadata fields are a FORM-OWNED field-array — see addCustomHeader.
function addExtraField() {
  const cur = formValues.value.extraMetadataFields;
  if (cur.length >= MAX_EXTRA_FIELDS) return;
  form.setFieldValue(
    "extraMetadataFields",
    [...cur, { name: "", type: "string", description: "" }],
    { dontUpdateMeta: true },
  );
}

function removeExtraField(index: number) {
  const cur = formValues.value.extraMetadataFields;
  form.setFieldValue(
    "extraMetadataFields",
    cur.filter((_, i) => i !== index),
    { dontUpdateMeta: true },
  );
}

const schemaPreview = ref<string>("");
const schemaPreviewError = ref<string | null>(null);
const isLoadingSchemaPreview = ref(false);
const schemaPreviewOpen = ref(false);
const schemaJustCopied = ref(false);

const copyButtonLabel = computed(() =>
  schemaJustCopied.value
    ? t("onlineEvals.scorer.extraFields.schemaCopied")
    : t("onlineEvals.scorer.extraFields.schemaCopy"),
);

async function copySchemaToClipboard() {
  if (!schemaPreview.value) return;
  try {
    await navigator.clipboard.writeText(schemaPreview.value);
    schemaJustCopied.value = true;
    window.setTimeout(() => {
      schemaJustCopied.value = false;
    }, 1500);
  } catch {
    toast({
      variant: "error",
      message: t("onlineEvals.scorer.extraFields.schemaCopyFailed"),
    });
  }
}

async function previewOutputSchema() {
  if (!props.orgId) return;
  schemaPreviewOpen.value = true;
  isLoadingSchemaPreview.value = true;
  schemaPreviewError.value = null;
  schemaPreview.value = "";
  try {
    const data = await onlineEvalsService.scorers.previewLlmJudgeOutputSchema(props.orgId, {
      ...(formValues.value.producesScoreConfigId
        ? { producesScoreConfigId: formValues.value.producesScoreConfigId }
        : {}),
      ...(formValues.value.pinScoreConfigVersion && formValues.value.producesScoreConfigVersion
        ? { producesScoreConfigVersion: Number(formValues.value.producesScoreConfigVersion) }
        : {}),
      includeReasoning: formValues.value.includeReasoning,
      extraMetadataFields: cleanedExtraFields.value,
    });
    const schema = (data as any)?.outputSchema ?? (data as any)?.output_schema ?? data;
    schemaPreview.value = JSON.stringify(schema, null, 2);
  } catch (err: any) {
    const body = err?.response?.data ?? {};
    schemaPreviewError.value =
      body.message || body.error || err?.message || t("onlineEvals.failedToDeriveSchema");
  } finally {
    isLoadingSchemaPreview.value = false;
  }
}

const titleText = computed(() => {
  const isRemote = formValues.value.scorerType === "remote";
  if (formValues.value.scorerType === "code") {
    return props.mode === "create" ? t("codeScorer.createTitle") : t("codeScorer.editTitle");
  }
  if (props.mode === "create") {
    return isRemote
      ? t("onlineEvals.scorer.createTitleRemote")
      : t("onlineEvals.scorer.createTitleLlm");
  }
  return isRemote ? t("onlineEvals.scorer.editTitleRemote") : t("onlineEvals.scorer.editTitleLlm");
});

const scoreConfigOptions = computed(() =>
  props.scoreConfigs.map((config) => ({
    label: raw(config.name),
    value: entityId(config),
  })),
);

const providerOptions = computed(() =>
  props.providers.map((provider) => ({
    label: raw(provider.name),
    value: provider.id,
  })),
);

const selectedScoreConfig = computed(
  () =>
    props.scoreConfigs.find((c) => entityId(c) === formValues.value.producesScoreConfigId) || null,
);

// Edit keeps the saved pin, so a threshold added to a later config version never reaches this scorer's scores.
const newerScoreConfigVersion = computed(() => {
  const selectedId = formValues.value.producesScoreConfigId;
  const current = Number(formValues.value.producesScoreConfigVersion);
  if (props.mode !== "edit" || !selectedId || !current) return null;
  const latest = props.scoreConfigVersions[selectedId]?.[0]?.version;
  return latest && latest > current ? latest : null;
});

const selectedRange = computed(() => {
  const config = selectedScoreConfig.value;
  if (!config) return "";
  const type = dataTypeOf(config);
  if (type === "numeric") {
    const range = valueOf(config, "numericRange", "numeric_range");
    if (!range || range.min === undefined || range.max === undefined) return "";
    return `${range.min}–${range.max}`;
  }
  if (type === "categorical") {
    const cats = config.categories;
    if (!Array.isArray(cats) || cats.length === 0) return "";
    return cats.join(" · ");
  }
  return "true / false";
});

const selectedHealthy = computed(() => {
  const config = selectedScoreConfig.value;
  if (!config) return "—";
  const ht = valueOf(config, "healthyThreshold", "healthy_threshold");
  if (!ht) return "—";
  const type = dataTypeOf(config);
  if (type === "numeric") {
    if (ht.value === undefined || !ht.direction) return "—";
    const symbol = ht.direction === "gte" ? "≥" : "≤";
    return `${symbol} ${ht.value}`;
  }
  if (type === "categorical") {
    const list = ht.healthy_categories || ht.healthyCategories;
    if (!Array.isArray(list) || list.length === 0) return "—";
    return list.join(", ");
  }
  const val = ht.healthy_value ?? ht.healthyValue;
  if (val === undefined || val === null) return "—";
  return String(val);
});

const selectedProvider = computed(
  () => props.providers.find((p) => p.id === formValues.value.providerId) || null,
);
const decisionProvider = computed(() => isDecisionOnlyProvider(selectedProvider.value));
// Hidden rows would still be validated, so drop them when a decision provider is chosen.
watch(decisionProvider, (isDecision) => {
  if (isDecision && formValues.value.extraMetadataFields.length) {
    form.setFieldValue("extraMetadataFields", [], { dontUpdateMeta: true });
  }
});

const promptVariables = computed(() => extractTemplateVariables(formValues.value.template || ""));

onMounted(async () => {
  if (props.mode === "edit" && formValues.value.producesScoreConfigId) {
    void prepareSelectedScoreConfigVersion(true);
  }
  await scorerDraft.start();
});

type AuthType = "" | "bearer" | "basic" | "api_key";

interface CustomHeader {
  key: string;
  value: string;
}

const DEFAULT_HTTP_METHOD = "POST";
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RETRIES = 0;

function readAuth(rawAuth: any): {
  authType: AuthType;
  authBearerToken: string;
  authBasicUsername: string;
  authBasicPassword: string;
  authApiKeyToken: string;
  authApiKeyHeaderName: string;
} {
  const empty = {
    authType: "" as AuthType,
    authBearerToken: "",
    authBasicUsername: "",
    authBasicPassword: "",
    authApiKeyToken: "",
    authApiKeyHeaderName: "",
  };
  if (!rawAuth || typeof rawAuth !== "object") return empty;
  const t = String(rawAuth.type || "").toLowerCase();
  if (t === "bearer") {
    return { ...empty, authType: "bearer", authBearerToken: String(rawAuth.token || "") };
  }
  if (t === "basic") {
    return {
      ...empty,
      authType: "basic",
      authBasicUsername: String(rawAuth.username || ""),
      authBasicPassword: String(rawAuth.password || ""),
    };
  }
  if (t === "api_key" || t === "apikey") {
    return {
      ...empty,
      authType: "api_key",
      authApiKeyToken: String(rawAuth.token || ""),
      authApiKeyHeaderName: String(rawAuth.header_name || rawAuth.headerName || ""),
    };
  }
  return empty;
}

function readCustomHeaders(rawHeaders: any): CustomHeader[] {
  if (!Array.isArray(rawHeaders)) return [];
  return rawHeaders
    .filter((h) => h && typeof h === "object")
    .map((h) => ({ key: String(h.key || ""), value: String(h.value || "") }));
}

/** `{ temperature }` when the field holds a number, else nothing (judge default). */
function temperatureParam(raw: string | number | undefined): { temperature?: number } {
  const text = String(raw ?? "").trim();
  return text ? { temperature: Number(text) } : {};
}

function initForm(row: Scorer | null, scorerType: ScorerType): ScorerForm {
  if (!row) {
    return {
      name: "",
      scorerType,
      description: "",
      producesScoreConfigId: "",
      producesScoreConfigVersion: "",
      pinScoreConfigVersion: false,
      providerId: "",
      model: "",
      temperature: "",
      remoteEndpoint: "",
      template:
        scorerType === "code"
          ? CODE_SCORER_STARTERS[0].source
          : "Evaluate {{ input }} and {{ output }}.",
      includeReasoning: true,
      extraMetadataFields: [] as ExtraMetadataField[],
      httpMethod: DEFAULT_HTTP_METHOD,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxRetries: DEFAULT_MAX_RETRIES,
      backoffStrategy: "exponential" as "exponential" | "linear" | "fixed",
      authType: "" as AuthType,
      authBearerToken: "",
      authBasicUsername: "",
      authBasicPassword: "",
      authApiKeyToken: "",
      authApiKeyHeaderName: "",
      customHeaders: [] as CustomHeader[],
    };
  }
  const rowScorerType = (valueOf(row, "scorerType", "scorer_type") || "llm_judge") as ScorerType;
  const rawExtras = (row.params?.extra_metadata_fields ??
    row.params?.extraMetadataFields ??
    []) as any[];
  const auth = readAuth(row.params?.auth);
  return {
    name: row.name,
    scorerType: rowScorerType,
    description: row.description || "",
    producesScoreConfigId: String(
      valueOf(row, "producesScoreConfigId", "produces_score_config_id") || "",
    ),
    producesScoreConfigVersion: String(
      valueOf(row, "producesScoreConfigVersion", "produces_score_config_version") || "",
    ),
    pinScoreConfigVersion: Boolean(
      valueOf(row, "producesScoreConfigVersion", "produces_score_config_version"),
    ),
    providerId: String(row.params?.provider_id || ""),
    model: String(row.params?.model || ""),
    temperature: typeof row.params?.temperature === "number" ? String(row.params.temperature) : "",
    remoteEndpoint: String(row.params?.endpoint || ""),
    template: row.template || "",
    includeReasoning: row.params?.include_reasoning !== false,
    extraMetadataFields: Array.isArray(rawExtras)
      ? rawExtras
          .filter((f) => f && typeof f === "object")
          .map((f) => ({
            name: String(f.name || ""),
            type: (f.type === "number" || f.type === "boolean" ? f.type : "string") as
              "string" | "number" | "boolean",
            description: String(f.description || ""),
          }))
      : [],
    httpMethod: String(row.params?.http_method || DEFAULT_HTTP_METHOD).toUpperCase(),
    timeoutMs: Number(row.params?.timeout_ms ?? DEFAULT_TIMEOUT_MS),
    maxRetries: Number(row.params?.max_retries ?? DEFAULT_MAX_RETRIES),
    backoffStrategy: "exponential" as "exponential" | "linear" | "fixed",
    ...auth,
    customHeaders: readCustomHeaders(row.params?.custom_headers),
  };
}

function useLatestScoreConfigVersion() {
  form.setFieldValue("producesScoreConfigVersion", String(newerScoreConfigVersion.value));
}

async function handleScoreConfigSelection() {
  form.setFieldValue("pinScoreConfigVersion", false);
  form.setFieldValue("producesScoreConfigVersion", "");
  await prepareSelectedScoreConfigVersion(false);
}

async function prepareSelectedScoreConfigVersion(keepSelectedVersion: boolean) {
  const selectedId = formValues.value.producesScoreConfigId;
  if (!selectedId) return;

  emit("request-versions", selectedId);
  await Promise.resolve();

  const versions = props.scoreConfigVersions[selectedId];
  const latestVersion = versions?.[0]?.version;
  if (!latestVersion) return;

  const currentVersion = formValues.value.producesScoreConfigVersion;
  const selectedVersionExists =
    Array.isArray(versions) && versions.some((c) => String(c.version) === currentVersion);

  if (!keepSelectedVersion || !currentVersion || !selectedVersionExists) {
    form.setFieldValue("producesScoreConfigVersion", String(latestVersion));
  }
}

// @submit handler — OForm only calls this once the whole schema passes (incl.
// the conditional auth/provider/endpoint requireds + extra-field uniqueness), so
// the schema (not a manual guard) gates the save. OForm awaits this promise → the
// Save spinner spans the save.
async function save(value: ScorerForm) {
  if (!props.orgId) return;
  if (scorerDraft.pendingReentries().some((path) => secretInUse(path, value))) {
    toast({ variant: "error", message: t("common.editorDraft.reenterBeforeSave") });
    return;
  }
  try {
    const isLlmJudge = value.scorerType === "llm_judge";
    // producesScoreConfigVersion / pinScoreConfigVersion are set programmatically
    // (handleScoreConfigSelection / version-prep) but they ARE schema fields, so
    // the validated `value` carries them — read the single source of truth.
    const scoreConfigRef = {
      producesScoreConfigId: value.producesScoreConfigId || null,
      producesScoreConfigVersion:
        value.pinScoreConfigVersion && value.producesScoreConfigVersion
          ? Number(value.producesScoreConfigVersion)
          : null,
    };
    const valueProvider = props.providers.find((p) => p.id === value.providerId);
    const extraFields = isDecisionOnlyProvider(valueProvider)
      ? []
      : cleanExtraFields(value.extraMetadataFields);
    const scorerPayload: Record<string, any> = isLlmJudge
      ? {
          type: "llm_judge",
          ...scoreConfigRef,
          template: value.template,
          params: {
            provider_id: value.providerId,
            ...(value.model.trim() ? { model: value.model.trim() } : {}),
            ...temperatureParam(value.temperature),
            include_reasoning: value.includeReasoning,
            ...(extraFields.length ? { extra_metadata_fields: extraFields } : {}),
          },
        }
      : value.scorerType === "code"
        ? { type: "code", ...scoreConfigRef, template: value.template }
        : {
            type: "remote",
            ...scoreConfigRef,
            template: value.template,
            params: buildRemoteParams(value),
          };

    await saveScorer.mutateAsync({
      id: props.mode === "edit" && props.row ? entityId(props.row) : undefined,
      payload: {
        name: value.name.trim(),
        description: value.description?.trim() || null,
        scorer: scorerPayload,
      },
    });
    toast({
      variant: "success",
      message: t("onlineEvals.saved", { label: t("onlineEvals.singular.scorers") }),
    });
    if (leaveSave) {
      leaveSave.saved = true;
      emit("persisted");
      return;
    }
    scorerDraft.markSaved();
    emit("saved");
  } catch (err: any) {
    showError(err, t("onlineEvals.scorer.saveError"));
  }
}
interface ScorerDraft {
  values: ScorerForm;
}

// Set while the leave dialog's Save runs, so a successful save neither closes the form nor reloads the page.
let leaveSave: { saved: boolean } | null = null;

const REMOTE_ENDPOINT_PATH = "/values/remoteEndpoint";

const AUTH_TYPE_BY_SECRET: Record<string, AuthType> = {
  "/values/authBearerToken": "bearer",
  "/values/authBasicPassword": "basic",
  "/values/authApiKeyToken": "api_key",
};

/** Whether a blanked secret is still sent: only a remote scorer sends auth and headers, and only its chosen auth. */
function secretInUse(path: string, value: ScorerForm): boolean {
  const auth = AUTH_TYPE_BY_SECRET[path];
  if (auth) return value.scorerType === "remote" && value.authType === auth;
  if (path.startsWith("/values/customHeaders/") || path === REMOTE_ENDPOINT_PATH)
    return value.scorerType === "remote";
  return true;
}

function secretFieldLabel(path: string, data: ScorerDraft): I18nText | null {
  const header = /^\/values\/customHeaders\/(\d+)\/value$/.exec(path);
  if (header) {
    return t("common.editorDraft.headerField", {
      name: data.values.customHeaders[Number(header[1])]?.key ?? "",
    });
  }
  if (path === "/values/authBasicPassword") return t("common.editorDraft.passwordField");
  if (path === "/values/authBearerToken" || path === "/values/authApiKeyToken") {
    return t("common.editorDraft.tokenField");
  }
  if (path === REMOTE_ENDPOINT_PATH) return t("common.editorDraft.urlField");
  return null;
}

const scorerDraft = useEditorDraft<ScorerDraft>({
  kind: "eval_scorer",
  entityLabel: () => t("common.editorDraft.entities.eval_scorer"),
  entityId: () => (props.mode === "edit" && props.row ? entityId(props.row) : null),
  newVariant: () => props.scorerType,
  snapshot: () => ({
    values: {
      ...formValues.value,
      extraMetadataFields: formValues.value.extraMetadataFields.map((field) => ({ ...field })),
      customHeaders: formValues.value.customHeaders.map((header) => ({ ...header })),
    },
  }),
  // A header name, not a secret, though its key matches the secret pattern.
  secretExemptKeys: ["authApiKeyHeaderName"],
  // Any custom header can carry a credential, whatever its name, so no header value is drafted.
  secretLists: ["/values/customHeaders"],
  secretUrls: [REMOTE_ENDPOINT_PATH],
  apply: (data) => {
    form.reset({ ...initForm(null, props.scorerType), ...data.values });
    if (data.values.producesScoreConfigId) void prepareSelectedScoreConfigVersion(true);
  },
  // Shaped like the snapshot, so the secret pointers blank the endpoint and header values before hashing.
  base: () =>
    props.mode === "edit" && props.row
      ? { values: initForm(props.row, props.scorerType) }
      : undefined,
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
  describeRedacted: (paths, data) => paths.flatMap((path) => secretFieldLabel(path, data) ?? []),
  leaveOnRouteUpdate: leavesEvalForm,
});

async function cancel() {
  if (await scorerDraft.confirmLeave()) emit("cancel");
}
</script>

<style scoped>
/* keep(complex-state): the global `label:not(.o-input-label)` element rule sets
   the weight/size these field labels must override, and the labels are rendered
   by the O* form components — this file cannot put a class on each one. The
   COLOUR is `[&_label:not(.o-input-label)]:text-text-heading` on the container
   in the template; only the two non-colour declarations remain here. */
.scorer-form__main label:not(.o-input-label) {
  font-weight: 600;
  font-size: var(--text-xs);
}

/* keep(lib-override:o2-forms): native <textarea>/<select>/<input> rendered inside
   OFormTextarea / OFormSelect / OFormInput are child-component DOM reachable only
   through :deep(); the url-bar rules butt-join the method select and endpoint
   input into one control. */
.scorer-form__main :deep(textarea) {
  max-height: 17.5rem;
  overflow-y: auto;
}

.scorer-url-bar :deep(select) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.scorer-url-bar :deep(input) {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
</style>
