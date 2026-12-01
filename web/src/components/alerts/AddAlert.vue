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
  <!-- AddAlert OWNS the ONE form (Rule ③ owner pattern): `form` is created in
       setup() via useAlertForm's useOForm and handed to <OForm :form> so the
       topbar OForm* fields and the already-migrated descendant steps
       (QueryConfig / AlertSettings) bind by nested `name=` into it. -->
  <OForm :form="form" v-slot="{ isSubmitting }" class="h-full w-full">
    <!-- ═══════════════════════════════════════════════════════════════════ -->
    <!-- V3 "Single Pane of Glass" Layout (All alert types)                -->
    <!-- ═══════════════════════════════════════════════════════════════════ -->
    <OPageLayout bleed>
      <template #header>
        <OPageHeader
          class="alert-v3-topbar border-border-default [container-type:inline-size] shrink-0 border-b [container-name:topbar]"
          :back="{
            label: activeFolderName || t('alerts.header'),
            onClick: goBackToAlertsList,
            dataTest: 'add-alert-back-btn',
          }"
          title-overflow="visible"
        >
          <!-- The name IS the title in both modes, so creating no longer means
             filling a boxed field wedged into the toolbar: it renders as heading
             text and swaps to an input on click. Create mode also gets a
             generated name that tracks the stream + condition until the user
             types (see alertAutoName / useAutoName). EDIT mode is readonly —
             OInlineEdit then renders the saved name as plain heading text with
             no affordance, which is exactly what this header showed before.
             Anomaly and alert names bind the SAME `name` field — see the note on
             the folder select below for why the anomaly path never binds
             anomalyConfig.name directly. -->
          <template #title>
            <OFormInlineEdit
              ref="step1Ref"
              name="name"
              :readonly="beingUpdated || anomalyEditMode"
              :data-test="isAnomalyMode ? 'add-anomaly-name-input' : 'add-alert-name-input'"
              :placeholder="
                isAnomalyMode
                  ? t('alerts.anomalyNamePlaceholder')
                  : t('alerts.alertNamePlaceholder')
              "
              :aria-label="
                isAnomalyMode ? t('alerts.anomalyName') : t('alerts.incidents.alertName')
              "
              :edit-hint="
                alertAutoName.isAuto.value
                  ? t('common.inlineEdit.autoHint')
                  : t('alerts.renameHint')
              "
              @update:model-value="onNameInput"
              @commit="onNameCommit"
              @cancel="alertAutoName.onCommit"
            />
          </template>

          <!-- EDIT MODE (anomaly): status + last-run + retry trail the name -->
          <template #title-trail>
            <div
              v-if="(beingUpdated || anomalyEditMode) && isAnomalyMode"
              class="flex items-center gap-1.5"
            >
              <OTooltip
                :content="raw(anomalyConfig.last_error)"
                :disabled="
                  (anomalyConfig.status !== 'failed' &&
                    !isAnomalyDataReadinessStatus(anomalyConfig.status)) ||
                  !anomalyConfig.last_error
                "
              >
                <OTag
                  v-if="anomalyConfig.status"
                  type="anomalyStatus"
                  :value="anomalyConfig.status"
                />
              </OTooltip>
              <!-- §4.8 health badge: its own element keyed off notice_class, never folded into the status tag. -->
              <OTooltip v-if="anomalyNoticeBadge" :content="anomalyNoticeTooltip">
                <OTag
                  variant="warning-quiet"
                  :label="anomalyNoticeBadge.label"
                  data-test="anomaly-notice-badge"
                />
              </OTooltip>
              <span
                v-if="anomalyConfig.last_detection_run && anomalyConfig.last_detection_run > 0"
                class="text-2xs text-text-secondary whitespace-nowrap"
              >
                {{
                  t("alerts.lastRun", { time: anomalyFormatTs(anomalyConfig.last_detection_run) })
                }}
              </span>
              <OTooltip
                v-if="anomalyConfig.status === 'failed'"
                :content="t('alerts.retryTraining')"
              >
                <OButton
                  variant="ghost-destructive"
                  size="xs"
                  :loading="anomalyRetraining"
                  @click="anomalyTriggerRetrain"
                  icon-left="replay"
                >
                  {{ t("alerts.retry") }}
                </OButton>
              </OTooltip>
              <OTooltip
                v-else-if="anomalyCanCheckDataNow(anomalyConfig)"
                :content="t('alerts.anomaly.checkDataNowTooltip')"
              >
                <OButton
                  variant="ghost"
                  size="xs"
                  :loading="anomalyRetraining"
                  data-test="anomaly-check-data-now"
                  @click="anomalyTriggerRetrain"
                  icon-left="replay"
                >
                  {{ t("alerts.anomaly.checkDataNow") }}
                </OButton>
              </OTooltip>
            </div>
          </template>

          <!-- The description line states what this page is AND where the alert
             will land: "Add Alert in <folder>", the folder being a text-styled
             dropdown. Parked on the right of the header it was invisible; read
             as part of the sentence directly under the name it is exactly where
             someone looks to answer "where is this being saved?". Edit mode
             prints the folder as plain text — an alert does not move folders
             from here.
             (The anomaly name binds the SAME `name` field as the alert name,
             not `anomalyConfig.name`: a bare input has no field for the schema
             to paint, so a blank name could only ever toast. The
             formData.name → anomalyConfig.name watcher in useAlertForm still
             feeds the value saveAnomalyDetection reads, and anomaly edit-load
             seeds it via setF("name", data.name).) -->
          <template #subtitle>
            <span class="flex min-w-0 items-center gap-1 leading-normal">
              <span class="whitespace-nowrap">
                {{ t("alerts.modeInFolder", { mode: headerModeLabel }) }}
              </span>
              <InlineSelectFolderDropdown
                v-if="!(beingUpdated || anomalyEditMode)"
                variant="inline"
                :model-value="activeFolderId as string"
                type="alerts"
                @update:model-value="updateActiveFolderId({ value: $event })"
              />
              <OTruncatedText v-else class="text-text-body font-medium">
                {{ activeFolderName }}
              </OTruncatedText>
              <OTruncatedText
                v-if="nameHint"
                class="text-text-secondary ms-2 text-xs"
                data-test="add-alert-name-hint"
              >
                {{ nameHint }}
              </OTruncatedText>
            </span>
          </template>
        </OPageHeader>
      </template>

      <div v-if="siemDetectionId" class="flex shrink-0 flex-col gap-2 px-3 pt-2">
        <OBanner
          dense
          variant="info"
          icon="shield-alert-outline"
          data-test="add-alert-siem-detection"
        >
          {{ t("alerts.siemDetection.notice") }}
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              icon-right="open-in-new"
              data-test="add-alert-siem-detection-open"
              @click="openInSecurity"
              >{{ t("alerts.siemDetection.open") }}</OButton
            >
          </template>
        </OBanner>
      </div>
      <!-- What the source adapter had to change to turn the user's query into an
           alert — a stripped LIMIT, an absolute range become a rolling window.
           Shown here rather than only in the confirm dialog because most
           surfaces now skip that dialog and come straight to this form; without
           this the transforms would be silent. -->
      <div
        v-if="prefillWarnings.length || calibrationHandoff.reserved.value"
        class="flex shrink-0 flex-col gap-2 px-3 pt-2"
      >
        <!-- Invisible until the handoff is read, so the slot keeps its height from first paint. -->
        <div
          v-if="calibrationHandoff.reserved.value"
          :class="calibrationBanner ? '' : 'invisible'"
          :data-severity="calibrationBanner?.variant ?? ''"
          data-test="add-alert-calibration-banner"
        >
          <OBanner dense inline-actions :variant="calibrationBanner?.variant ?? 'info'">
            <OTruncatedText>{{ calibrationBanner?.text ?? "" }}</OTruncatedText>
          </OBanner>
        </div>
        <OBanner
          v-for="(warning, index) in prefillWarnings"
          :key="`${warning.key}-${index}`"
          dense
          :variant="warning.level === 'info' ? 'info' : 'warning'"
          :content="t(`alerts.prefill.warnings.${warning.key}`, warning.params ?? {})"
          :data-test="`add-alert-prefill-warning-${warning.key}`"
        />
      </div>

      <div :key="draftFormKey" class="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
        <!-- LEFT column wrapper (flex: 6.5) -->
        <div
          :class="[
            'flex min-h-0 min-w-0 flex-col gap-2 py-2 max-lg:flex-none',
            isCompositeMode ? 'flex-1' : 'flex-[6.5]',
          ]"
        >
          <!-- Stream Name & Stream Type -->
          <div
            class="bg-card-glass-bg stream-config-card [container-type:inline-size] shrink-0 [container-name:stream-config]"
          >
            <div class="border-border-default flex items-center gap-0 border-b px-3 py-2.5">
              <div class="rounded-default bg-theme-accent me-2 h-4 w-0.75 shrink-0" />
              <span class="text-compact me-3 font-semibold tracking-[0.01em]">{{
                t("alerts.alertType")
              }}</span>
              <!-- Alert Type -->
              <OToggleGroup
                :model-value="formData.is_real_time"
                :disabled="beingUpdated || anomalyEditMode"
                class="min-w-0"
                mobile-dropdown
                data-test="add-alert-type-tabs"
                @update:model-value="onAlertTypeChange"
              >
                <OToggleGroupItem
                  v-for="option in alertTypeOptions"
                  :key="option.value"
                  :value="option.value"
                  size="sm"
                  :disabled="option.locked"
                  :focusable-unavailable="option.locked"
                  :tooltip="option.locked ? anomalyLockedReason : undefined"
                  :data-test="`add-alert-type-tab-${option.value}`"
                >
                  <template #icon-left>
                    <OIcon
                      :class="option.locked ? 'lock-chip' : undefined"
                      :name="option.locked ? 'lock' : option.icon"
                      size="sm"
                    />
                  </template>
                  {{ option.label }}
                </OToggleGroupItem>
              </OToggleGroup>
            </div>
            <div
              v-if="!isCompositeMode"
              class="flex items-center gap-4 px-3 py-2 max-md:flex-wrap max-md:gap-2"
            >
              <!-- Stream Type -->
              <div v-if="!isCompositeMode" class="flex items-center gap-1.5">
                <div class="text-text-heading text-xs font-semibold whitespace-nowrap">
                  {{ t("alerts.streamType") }} <span class="text-text-body">*</span>
                </div>
                <!-- eslint-disable local/no-hardcoded-px -- query condition: a threshold for WHEN layout changes, not a rendered length -->
                <OFormSelect
                  ref="streamTypeRef"
                  name="stream_type"
                  :aria-label="t('alerts.streamType')"
                  data-test="add-alert-stream-type-select-dropdown"
                  :options="streamTypes"
                  :searchable="false"
                  class="stream-type-select w-37.5! @max-[900px]/stream-config:w-27.5! @max-[600px]/stream-config:w-17.5!"
                  :disabled="beingUpdated || anomalyEditMode"
                  @update:model-value="onStreamTypeChange"
                />
                <!-- eslint-enable local/no-hardcoded-px -->
              </div>

              <!-- Stream Name -->
              <div
                v-if="!isCompositeMode"
                class="flex min-w-0 flex-1 items-center gap-1.5 max-md:basis-full"
              >
                <div class="text-text-heading text-xs font-semibold whitespace-nowrap">
                  {{ t("alerts.stream_name") }} <span class="text-text-body">*</span>
                </div>
                <!-- OSelect under form.Field, not OFormSelect: the rows need the #option slot. -->
                <component :is="form.Field" name="stream_name">
                  <template #default="{ field }">
                    <OSelect
                      ref="streamNameRef"
                      :model-value="field.state.value as string"
                      :error="shownFieldError(field).invalid"
                      :error-message="fieldErrorText(shownFieldError(field).message)"
                      :aria-label="t('alerts.stream_name')"
                      data-test="add-alert-stream-name-select-dropdown"
                      :options="streamPickerOptions"
                      :search-placeholder="
                        formData.stream_type === 'metrics'
                          ? t('alerts.discovery.metricSearch')
                          : undefined
                      "
                      :loading="isFetchingStreams"
                      :option-size="streamRowSize"
                      group-header-class="items-center border-b border-border-subtle bg-surface-subtle! text-text-secondary! font-semibold! tracking-wide"
                      class="stream-name-select w-full! max-w-120 min-w-0"
                      :disabled="beingUpdated || anomalyEditMode || !formData.stream_type"
                      @update:model-value="
                        field.handleChange($event);
                        onStreamPicked($event as string);
                      "
                      @blur="field.handleBlur"
                    >
                      <template #option="{ option }">
                        <span class="flex min-w-0 flex-col gap-0.5">
                          <OTruncatedText class="text-compact leading-5 font-medium">{{
                            option.label
                          }}</OTruncatedText>
                          <OTruncatedText
                            v-if="option.detail"
                            class="text-text-secondary text-xs leading-4 font-normal"
                            >{{ option.detail }}</OTruncatedText
                          >
                        </span>
                      </template>
                    </OSelect>
                  </template>
                </component>
                <OTooltip
                  v-if="!formData.stream_type"
                  :content="t('alerts.selectStreamTypeFirst')"
                />
              </div>
            </div>
          </div>

          <!-- TIER 3: Configuration Tabs -->
          <div
            class="alert-v3-tabs bg-card-glass-bg mx-2 flex min-h-0 flex-1 flex-col max-lg:flex-none"
          >
            <!-- Tab Headers -->
            <OToggleGroup
              :model-value="activeTab"
              @update:model-value="activeTab = $event as string"
              class="shrink-0"
            >
              <OToggleGroupItem
                v-for="tab in alertTabs"
                :key="tab.key"
                :value="tab.key"
                size="sm"
                :data-test="`add-alert-tab-${tab.key}`"
              >
                <template #icon-left>
                  <OIcon v-if="tab.key === 'condition'" name="shield" size="sm" />
                  <OIcon v-else-if="tab.key === 'advanced'" name="tune" size="sm" />
                  <OIcon v-else-if="tab.key === 'anomaly-config'" name="trending-up" size="sm" />
                  <OIcon
                    v-else-if="tab.key === 'anomaly-alerting'"
                    name="notifications"
                    size="sm"
                  />
                </template>
                {{ tab.label }}{{ tab.required ? " *" : "" }}
              </OToggleGroupItem>
            </OToggleGroup>

            <!-- Tab Content -->
            <div class="flex-1 overflow-auto max-lg:flex-none max-lg:overflow-visible">
              <!-- Alert Rules Tab (Conditions + Alert Settings merged) -->
              <!-- data-tab-pane: lets focusOnFirstError find the tab owning an
               invalid field and bring it forward before focusing it. -->
              <div
                v-show="activeTab === 'condition'"
                data-tab-pane="condition"
                class="flex flex-col gap-4"
              >
                <div>
                  <CompositeAlertForm
                    v-if="isCompositeMode"
                    :model-value="formData"
                    :org-identifier="store.state.selectedOrganization.identifier"
                    :folder-id="activeFolderId as string"
                    :available-children="availableCompositeChildren"
                    @update:model-value="updateCompositeDraft"
                    @validation="onCompositeValidation"
                  />
                  <QueryConfig
                    v-else
                    ref="step2Ref"
                    :tab="formData.query_condition.type || 'custom'"
                    :multiTimeRange="formData.query_condition.multi_time_range"
                    :columns="filteredColumns"
                    :streamFieldsMap="streamFieldsMap"
                    :generatedSqlQuery="generatedSqlQuery"
                    :inputData="formData.query_condition"
                    :streamType="formData.stream_type"
                    :isRealTime="formData.is_real_time"
                    :sqlQuery="formData.query_condition.sql"
                    :promqlQuery="formData.query_condition.promql"
                    :vrlFunction="decodedVrlFunction"
                    :streamName="formData.stream_name"
                    :sqlQueryErrorMsg="sqlQueryErrorMsg"
                    :sqlAggColumnOptions="sqlAggColumnOptions"
                    :sqlQueryHasHaving="sqlQueryHasHaving"
                    :isAggregationEnabled="isAggregationEnabled"
                    :beingUpdated="beingUpdated"
                    :isSeeding="isLoadingPrefill"
                    :promqlCondition="formData.query_condition.promql_condition"
                    :triggerCondition="formData.trigger_condition"
                    @update:tab="updateTab"
                    @input:update="onInputUpdate"
                    @update:sqlQuery="updateSqlQuery"
                    @update:promqlQuery="updatePromqlQuery"
                    @update:vrlFunction="updateVrlFunction"
                    @validate-sql="validateSqlQuery"
                    @clear-multi-windows="clearMultiWindows"
                    @editor-closed="handleEditorClosed"
                    @editor-state-changed="handleEditorStateChanged"
                    @update:isAggregationEnabled="(value) => (isAggregationEnabled = value)"
                    @update:aggregation="updateAggregation"
                    @update:promqlCondition="updatePromqlCondition"
                    @update:triggerCondition="updateTriggerCondition"
                  />
                </div>

                <div>
                  <AlertSettings
                    ref="step4Ref"
                    :formData="formData"
                    :isRealTime="formData.is_real_time"
                    :columns="filteredColumns"
                    :isAggregationEnabled="isAggregationEnabled"
                    :destinations="formData.destinations"
                    :recoveryDestinations="formData.recovery_destinations"
                    :formattedDestinations="getFormattedDestinations"
                    :destinationObjects="destinations"
                    :destinationHints="destinationPickerHints"
                    :workflows="formData.workflows"
                    :destinationRequired="destinationRequired"
                    @update:trigger="updateTriggerCondition"
                    @update:aggregation="updateAggregation"
                    @update:isAggregationEnabled="(val) => (isAggregationEnabled = val)"
                    @update:promqlCondition="updatePromqlCondition"
                    @update:destinations="onDestinationsUpdate"
                    @update:recoveryDestinations="updateRecoveryDestinations"
                    @refresh:destinations="refreshDestinations"
                    @update:workflows="updateWorkflows"
                  />
                </div>
              </div>

              <div
                v-show="activeTab === 'advanced'"
                data-tab-pane="advanced"
                class="flex flex-col gap-4"
              >
                <!-- Additional Settings (first) -->
                <div>
                  <Advanced
                    :template="formData.template"
                    :templates="templates"
                    :contextAttributes="formData.context_attributes"
                    :description="formData.description"
                    :rowTemplate="formData.row_template"
                    :rowTemplateType="formData.row_template_type"
                    :destinations="destinations"
                    :selectedDestinations="formData.destinations"
                    :alertName="formData.name"
                    :streamName="formData.stream_name"
                    :streamType="formData.stream_type"
                    :triggerCondition="formData.trigger_condition"
                    :streamFields="filteredColumns"
                    @update:template="updateTemplate"
                    @refresh:templates="refreshTemplates"
                    @update:contextAttributes="updateContextAttributes"
                    @update:description="updateDescription"
                    @update:rowTemplate="updateRowTemplate"
                    @update:rowTemplateType="updateRowTemplateType"
                  />
                </div>

                <!-- Compare with Past (scheduled only) -->
                <div v-if="formData.is_real_time === 'false'">
                  <CompareWithPast
                    ref="step3Ref"
                    :multiTimeRange="formData.query_condition.multi_time_range"
                    :period="formData.trigger_condition.period"
                    :frequency="formData.trigger_condition.frequency"
                    :frequencyType="formData.trigger_condition.frequency_type"
                    :cron="formData.trigger_condition.cron"
                    :selectedTab="formData.query_condition.type || 'custom'"
                    @update:multiTimeRange="updateMultiTimeRange"
                  />
                </div>
              </div>

              <div v-show="activeTab === 'anomaly-config'" data-tab-pane="anomaly-config">
                <AnomalyDetectionConfig
                  ref="anomalyStep2Ref"
                  :config="anomalyConfig"
                  :preview-sql="anomalyPreviewSql"
                  :stored-intervals="anomalyStoredIntervals"
                  :stored-sql-function="anomalyStoredSqlFunction"
                />
              </div>

              <div v-show="activeTab === 'anomaly-alerting'" data-tab-pane="anomaly-alerting">
                <AnomalyAlerting
                  :config="anomalyConfig"
                  :destinations="destinations as (SelectOption & { name: string })[]"
                  @refresh:destinations="$emit('refresh:destinations')"
                />
              </div>
            </div>
          </div>
          <!-- end TIER 3 card -->

          <!-- Footer: Cancel / Save (left column, separate card) -->
          <div
            class="bg-card-glass-bg border-border-default flex shrink-0 items-center justify-end gap-2 border-t px-3 py-2.5"
          >
            <p
              v-if="silentAutoObserveDraft"
              class="text-status-error-text me-auto flex min-w-0 items-start gap-1.5 text-xs"
              data-test="add-alert-no-destination"
            >
              <OIcon name="error" size="xs" class="mt-0.5 shrink-0" />
              <span
                >{{ unreachableLine(t, reachGap, 1) }}
                <OButton
                  v-if="reachGap === 'noTeam'"
                  variant="ghost-primary"
                  size="xs"
                  icon-right="arrow-forward"
                  data-test="add-alert-setup-oncall"
                  @click="openOncallSetup()"
                  >{{ t("alerts.reach.setUpOncall") }}</OButton
                >
                <OButton
                  v-if="reachGap === 'noTeam'"
                  variant="ghost-primary"
                  size="xs"
                  :loading="checkingReach"
                  data-test="add-alert-check-oncall"
                  @click="checkOncallAgain()"
                  >{{ t("alerts.reach.checkAgain") }}</OButton
                ></span
              >
            </p>
            <p
              v-else-if="viaIncidentDraft"
              class="text-text-secondary me-auto min-w-0 text-xs"
              data-test="add-alert-via-incident"
            >
              {{ viaIncidentLine(t, 1) }}
            </p>
            <ODropdown v-if="saveIssues.length" side="top" align="end">
              <template #trigger>
                <OButton
                  variant="ghost-destructive"
                  size="sm"
                  icon-left="error"
                  data-test="add-alert-save-issues"
                  >{{ t("alerts.saveIssues", saveIssues.length) }}</OButton
                >
              </template>
              <ODropdownItem
                v-for="issue in saveIssues"
                :key="issue"
                data-test="add-alert-save-issue"
                @select="focusOnFirstError(issue)"
              >
                {{ issue }}
              </ODropdownItem>
            </ODropdown>
            <OButton
              data-test="add-alert-cancel-btn"
              variant="outline"
              size="sm-action"
              :disabled="isSubmitting"
              @click="cancelEditor"
              >{{ t("alerts.cancel") }}</OButton
            >
            <OButton
              data-test="add-alert-submit-btn"
              variant="primary"
              size="sm-action"
              :loading="isSubmitting || (isAnomalyMode && anomalySaving)"
              :disabled="compositeSaveDisabled"
              @click="saveAlert"
              >{{
                isAnomalyMode && !anomalyEditMode ? t("alerts.saveAndTrain") : t("alerts.save")
              }}</OButton
            >
          </div>
        </div>
        <!-- end LEFT column wrapper -->

        <!-- TIER 2: Preview + Summary (RIGHT 30%) -->
        <!-- border-s: full-height vertical divider flush against the Preview/Summary pane -->
        <div
          v-if="!isCompositeMode"
          class="border-border-default flex min-h-0 min-w-0 flex-[3.5] flex-col gap-2 overflow-hidden border-s pt-2 pb-2 max-lg:h-160 max-lg:flex-none max-lg:border-s-0 max-lg:border-t"
        >
          <!-- Preview Card -->
          <div class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              class="border-border-default flex shrink-0 items-center gap-2 border-b px-3 py-2.5 select-none"
            >
              <span class="text-sm font-medium">{{ t("alerts.preview") }}</span>
              <template v-if="!isAnomalyMode && activeEvaluationStatus">
                <div class="bg-border-default h-4 w-px" />
                <OIcon :name="previewStatusLook.icon" :class="previewStatusLook.tone" size="sm" />
                <span
                  data-test="add-alert-preview-status"
                  class="text-xs font-semibold"
                  :class="previewStatusLook.tone"
                >
                  {{
                    activeEvaluationStatus.wouldTrigger
                      ? t("alerts.previewVerdict.alertNow")
                      : t("alerts.previewVerdict.quietNow")
                  }}
                </span>
              </template>
            </div>
            <div class="min-h-0 flex-1 overflow-hidden">
              <template v-if="isAnomalyMode">
                <AnomalyDataPreview ref="anomalyPreviewRef" :config="anomalyConfig" />
              </template>
              <template v-else>
                <div
                  v-if="!formData.stream_name"
                  class="flex h-full flex-col items-center justify-center gap-2"
                >
                  <OIcon name="query-stats" size="lg" class="opacity-20" />
                  <span class="text-text-secondary text-sm font-medium">
                    {{ t("alerts.previewEmptyState") }}
                  </span>
                </div>
                <PreviewAlert
                  class="h-full w-full"
                  v-else
                  ref="previewAlertRef"
                  :formData="formData"
                  :query="previewQuery"
                  :selectedTab="formData.query_condition.type || 'custom'"
                  :isAggregationEnabled="isAggregationEnabled"
                  :isUsingBackendSql="isUsingBackendSql"
                  :isEditorOpen="isEditorOpen"
                  :previewDateTime="previewDateTimeValue"
                  @schema-updated="handleSqlSchemaUpdated"
                />
              </template>
            </div>
          </div>

          <!-- Summary Card -->
          <div class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden">
            <div
              class="border-border-default flex shrink-0 items-center border-b px-3 py-2.5 select-none"
            >
              <span class="text-sm font-medium">{{ t("alerts.summary.title") }}</span>
            </div>
            <div class="min-h-0 flex-1 overflow-auto">
              <AnomalySummary
                class="h-full overflow-auto"
                v-if="isAnomalyMode"
                :config="anomalyConfig"
                :destinations="destinations"
                :wizard-step="3"
              />
              <AlertSummary
                class="h-full"
                v-else
                :formData="formData"
                :destinations="destinations"
                :previewQuery="previewQuery"
                :generatedSqlQuery="generatedSqlQuery"
              />
            </div>
          </div>
        </div>
      </div>
    </OPageLayout>
  </OForm>

  <ODrawer
    data-test="add-alert-json-editor-drawer"
    bleed
    v-model:open="showJsonEditorDialog"
    size="lg"
    :title="t('alerts.editJson')"
    persistent
  >
    <template #header-right>
      <AiEntryButton
        appearance="toggle"
        verb="ask"
        entry-kind="editor_toggle"
        object-kind="alert"
        thread="current"
        dock-host="json_editor"
        :label="t('assistant.entry.assistant')"
        :tooltip="t('assistant.entry.tooltip.dockedAsk')"
        :pressed="jsonDock.pressed.value"
        :build="jsonDock.build"
        data-test="ai-entry-json-editor-ask"
        @closed="jsonDock.close"
      />
    </template>
    <JsonEditor
      :data="jsonEditorData"
      :title="t('alerts.editJson')"
      :type="'alerts'"
      :validation-errors="validationErrors"
      @close="showJsonEditorDialog = false"
      @saveJson="saveAlertJson"
      :isEditing="beingUpdated"
    />
  </ODrawer>

  <ODialog
    data-test="alert-save-mode-dialog"
    v-model:open="saveModeDialogOpen"
    size="sm"
    :title="t('alerts.saveModeDialog.title')"
    persistent
    :show-close="false"
    :secondary-button-label="t('alerts.cancel')"
    :primary-button-label="
      t('alerts.saveModeDialog.saveWithMode', { mode: queryModeName(saveModePick) })
    "
    @click:secondary="saveModeDialogOpen = false"
    @click:primary="saveWithPickedMode"
  >
    <div class="flex flex-col gap-3 text-sm">
      <p data-test="alert-save-mode-lead">{{ saveModeLead }}</p>
      <OToggleGroup v-model="saveModePick" class="self-start" data-test="alert-save-mode-options">
        <OToggleGroupItem
          v-for="mode in saveModeChoices ?? []"
          :key="mode"
          :value="mode"
          size="sm"
          :data-test="`alert-save-mode-option-${mode}`"
        >
          <template #icon-left>
            <OIcon v-if="mode === 'custom'" name="build" size="sm" />
            <OIcon v-else-if="mode === 'sql'" name="database" size="sm" />
            <OIcon v-else name="show-chart" size="sm" />
          </template>
          {{ queryModeName(mode) }}
        </OToggleGroupItem>
      </OToggleGroup>
      <p v-if="saveModeInfo" class="text-status-warning-text" data-test="alert-save-mode-warning">
        {{ saveModeInfo }}
      </p>
      <p class="text-text-secondary text-xs" data-test="alert-save-mode-note">
        {{ saveModeNote }}
      </p>
    </div>
  </ODialog>

  <EditorDraftDialogs :draft="alertDraft" />
</template>

<script lang="ts">
import { raw } from "@/types/i18n";
import {
  defineAsyncComponent,
  defineComponent,
  computed,
  watch,
  provide,
  ref,
  onMounted,
} from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { alertDependenciesQuery } from "@/services/alerts.queries";
import {
  alertCountsByStream,
  recentActivity,
  isInternalStream,
  recentStreams,
  streamOptions,
  streamRowSize,
  suggestedStreams,
  type DiscoveryStream,
} from "@/composables/alerts/useStreamDiscovery";
import {
  restoreAlertDestinationPicks,
  restoreAlertStreamPicks,
  saveAlertDestinationPicks,
  saveAlertStreamPick,
} from "@/utils/streamPersist";
import { destinationHints, destinationUsage } from "@/composables/alerts/useDestinationDiscovery";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";

import JsonEditor from "../common/JsonEditor.vue";
import QueryConfig from "./steps/QueryConfig.vue";
import AlertSettings from "./steps/AlertSettings.vue";
import CompareWithPast from "./steps/CompareWithPast.vue";
import Advanced from "./steps/Advanced.vue";
import InlineSelectFolderDropdown from "../common/sidebar/InlineSelectFolderDropdown.vue";
import PreviewAlert from "./PreviewAlert.vue";
import AlertSummary from "./AlertSummary.vue";
import AnomalyDetectionConfig from "@/components/anomaly_detection/steps/AnomalyDetectionConfig.vue";
import AnomalyDataPreview from "@/components/anomaly_detection/AnomalyDataPreview.vue";
import AnomalyAlerting from "@/components/anomaly_detection/steps/AnomalyAlerting.vue";
import AnomalySummary from "@/components/anomaly_detection/AnomalySummary.vue";
import { useAlertForm, defaultAlertValue, type AlertFormEmit } from "@/composables/useAlertForm";
import { useAlertEditorDraft } from "@/composables/alerts/useAlertEditorDraft";
import { useCalibrationHandoff } from "@/composables/alerts/useCalibrationHandoff";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import {
  anomalyNoticeBadgeKeys,
  anomalyCanCheckDataNow,
  isAnomalyDataReadinessStatus,
} from "@/components/anomaly_detection/steps/AnomalyDetectionConfig.schema";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInlineEdit from "@/lib/forms/InlineEdit/OFormInlineEdit.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { useVisibleFieldError } from "@/lib/forms/Form/fieldError";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useAutoName } from "@/composables/useAutoName";
import { cleanAlertName } from "@/components/alerts/AddAlert.schema";
import { buildAlertAutoName } from "@/utils/autoName";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import CompositeAlertForm from "./composite/CompositeAlertForm.vue";
import { childOptionsFrom } from "./composite/expression";
import alertsService from "@/services/alerts";
import { unreachableLine, viaIncidentLine } from "@/utils/alerts/deliveryTarget";
import { useOnCallSetup } from "@/composables/useOnCallSetup";
import {
  assistantObjectNameKey,
  useAssistantDockToggle,
  useAssistantLeaveGuard,
} from "@/composables/assistant/pure";
import { getFoldersListByType } from "@/utils/commons";
import { useLicenseLock } from "@/composables/useFeatureLock";

export default defineComponent({
  name: "ComponentAddUpdateAlert",
  props: {
    modelValue: {
      type: Object,
      default: () => defaultAlertValue(),
    },
    isUpdated: {
      type: Boolean,
      default: false,
    },
    destinations: {
      type: Array,
      default: () => [],
    },
    templates: {
      type: Array,
      default: () => [],
    },
    folderId: {
      type: String,
      default: undefined,
    },
  },
  emits: ["update:list", "cancel:hideform", "refresh:destinations", "refresh:templates"],
  components: {
    OIcon,
    ODropdown,
    ODropdownItem,
    OPageLayout,
    OBanner,
    JsonEditor,
    QueryConfig,
    AlertSettings,
    CompareWithPast,
    Advanced,
    PreviewAlert,
    AlertSummary,
    AnomalyDetectionConfig,
    AnomalyDataPreview,
    AnomalyAlerting,
    AnomalySummary,
    InlineSelectFolderDropdown,
    OButton,
    OToggleGroup,
    OToggleGroupItem,
    ODrawer,
    ODialog,
    OTag,
    OTooltip,
    OForm,
    OFormInlineEdit,
    OFormSelect,
    OSelect,
    OPageHeader,
    OTruncatedText,
    CompositeAlertForm,
    EditorDraftDialogs,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
  },
  setup(props, { emit }) {
    const store = useStore();
    let saved = false;
    // Bound once the draft exists; a save reports to the draft first, which decides whether the host navigates.
    let onFormSaved: ((folderId?: string) => void) | null = null;
    const formEmit = ((event: string, ...args: unknown[]) => {
      if (event === "update:list") {
        // A save leaves the form on purpose, so the leave guard lets that navigation through.
        saved = true;
        if (onFormSaved) {
          onFormSaved(args[0] as string | undefined);
          return;
        }
      }
      emit(event as Parameters<typeof emit>[0], ...args);
    }) as AlertFormEmit;
    const alertForm = useAlertForm(props, formEmit);
    const alertEditorDraft = useAlertEditorDraft({
      form: alertForm,
      modelValue: () => props.modelValue,
      onSaved: (folderId, options) => emit("update:list", folderId, options),
    });
    const calibrationHandoff = useCalibrationHandoff({
      form: alertForm,
      editorDraft: alertEditorDraft,
      modelValue: () => props.modelValue,
    });
    onFormSaved = (folderId) => {
      void calibrationHandoff.recordSaved();
      alertEditorDraft.handleSaved(folderId);
    };
    // The handoff waits for the restore choice, so a draft decides before any patch lands.
    onMounted(async () => {
      await alertEditorDraft.start();
      await calibrationHandoff.run();
    });

    const cancelEditor = async () => {
      if (await alertEditorDraft.draft.confirmLeave()) emit("cancel:hideform");
    };
    const jsonDock = useAssistantDockToggle("json_editor");
    const alertName = computed(() => String(alertForm.formData.value?.name ?? ""));
    provide(assistantObjectNameKey, alertName);
    useAssistantLeaveGuard({
      host: "alert",
      // The form's own isDirty is already set by a new alert's defaults; the draft's baseline is not.
      isDirty: () => !saved && alertEditorDraft.draft.hasUnsavedChanges(),
      name: () =>
        alertName.value ? raw(alertName.value) : alertForm.t("assistant.shell.leaveGuardThisAlert"),
    });

    // Share server SQL-validation squiggle ranges with the descendant query
    // editors (QueryEditorDialog / QueryConfig) via inject.
    provide("alertSqlErrorRanges", alertForm.sqlErrorRanges);

    // SQL tab's Multi Alert value-column dropdown (sql_simple_multi_alert_fe_prd.md
    // §11): PreviewAlert already calls /result_schema every time the preview
    // query itself fires (its own reactive query watcher / editor-closed
    // refresh) — reuse that response instead of a second, differently-timed
    // fetch. QueryConfig's own watcher on this prop does the actual
    // clear-if-missing comparison; this handler only forwards the list.
    const handleSqlSchemaUpdated = (payload: { projections: string[]; hasHaving: boolean }) => {
      alertForm.sqlAggColumnOptions.value = payload.projections;
      alertForm.sqlQueryHasHaving.value = payload.hasHaving;
    };

    const isAnomalyDetectionEnabled = computed(
      () => alertForm.store.state.zoConfig.anomaly_detection_enabled === true,
    );
    const { locked: anomalyLicenseLocked, lockedReason: anomalyLockedReason } =
      useLicenseLock("anomaly_detection");

    // §4.8: keyed off the config API's notice_class field alone.
    const anomalyNoticeBadge = computed(() => {
      const keys = anomalyNoticeBadgeKeys(alertForm.anomalyConfig.value.notice_class);
      return keys ? { label: alertForm.t(keys.labelKey as any) } : null;
    });
    const anomalyNoticeTooltip = computed(() => {
      const keys = anomalyNoticeBadgeKeys(alertForm.anomalyConfig.value.notice_class);
      return raw(keys ? keys.tooltipKeys.map((k) => alertForm.t(k as any)).join(" ") : "");
    });
    const isCompositeMode = computed(() => alertForm.formData.value.is_real_time === "composite");
    const availableCompositeChildren = ref<any[]>([]);

    const loadCompositeChildren = async () => {
      if (!isCompositeMode.value) return;
      try {
        const response = await alertsService.listByFolderId(
          0,
          1000,
          "name",
          false,
          "",
          alertForm.store.state.selectedOrganization.identifier,
          undefined,
          "",
          "all",
        );
        const rows = Array.isArray(response.data?.list) ? response.data.list : [];
        availableCompositeChildren.value = childOptionsFrom(rows);
      } catch {
        availableCompositeChildren.value = [];
      }
    };

    const updateCompositeDraft = (draft: any) => {
      alertForm.setF("composite_condition", draft.composite_condition);
      alertForm.setF("children", draft.children ?? []);
    };

    // Composite drafts validate asynchronously against the server; until the
    // form reports a valid expression the Save button stays disabled (the schema
    // blocks a bad expression on submit too — this is the visible affordance).
    const compositeValidation = ref<{ valid: boolean }>({ valid: false });
    const { silentAutoObserveDraft, destinationRequired, viaIncidentDraft, reachGap } = alertForm;
    const compositeSaveDisabled = computed(
      () =>
        (isCompositeMode.value && compositeValidation.value.valid !== true) ||
        silentAutoObserveDraft.value,
    );
    const onCompositeValidation = (value: { valid: boolean }) => {
      compositeValidation.value = value;
    };

    watch(
      isCompositeMode,
      (enabled) => {
        if (!enabled) return;
        // Fresh draft → re-validate before the button can re-enable on a stale
        // `valid` from a previous visit to composite mode.
        compositeValidation.value = { valid: false };
        loadCompositeChildren();
      },
      { immediate: true },
    );

    // Auto-expand preview when stream name is selected, collapse when cleared
    watch(
      () => alertForm.formData.value.stream_name,
      (newVal) => {
        alertForm.chartCollapsed.value = !newVal;
      },
    );

    // Switch activeTab when alert type changes to/from anomaly
    watch(
      () => alertForm.formData.value.is_real_time,
      (newVal) => {
        if (newVal === "anomaly") {
          alertForm.activeTab.value = "anomaly-config";
        } else if (alertForm.activeTab.value.startsWith("anomaly-")) {
          alertForm.activeTab.value = "condition";
        }
      },
    );

    const activeEvaluationStatus = computed(
      () => alertForm.previewAlertRef.value?.evaluationStatus || null,
    );
    // A would-fire on no data or on every event is a warning, not good news (P39).
    const previewStatusLook = computed(() => {
      const status = activeEvaluationStatus.value;
      if (!status?.wouldTrigger) return { icon: "cancel" as const, tone: "text-text-secondary" };
      return status.caution
        ? { icon: "warning" as const, tone: "text-status-warning-text" }
        : { icon: "check-circle" as const, tone: "text-status-positive" };
    });
    const alertTypeOptions = computed(() => [
      { label: alertForm.t("alerts.scheduled"), value: "false", icon: "schedule" },
      { label: alertForm.t("alerts.realTime"), value: "true", icon: "bolt" },
      ...(isAnomalyDetectionEnabled.value || anomalyLicenseLocked.value
        ? [
            {
              label: alertForm.t("alerts.anomalyDetection"),
              value: "anomaly",
              icon: "query-stats",
              locked: anomalyLicenseLocked.value,
            },
          ]
        : []),
      ...(alertForm.store.state.zoConfig.composite_alerts_available === true ||
      isCompositeMode.value
        ? [
            {
              label: alertForm.t("alerts.compositeAlert"),
              value: "composite",
              icon: "account-tree",
            },
          ]
        : []),
    ]);

    const alertTabs = computed(() => {
      const tabs = alertForm.isAnomalyMode.value
        ? [
            {
              key: "anomaly-config",
              label: alertForm.t("alerts.anomalyDetectionConfig"),
              required: true,
            },
            {
              key: "anomaly-alerting",
              label: alertForm.t("alerts.alerting"),
              required: alertForm.anomalyConfig.value.alert_enabled,
            },
          ]
        : [
            { key: "condition", label: alertForm.t("alerts.alertRules"), required: true },
            { key: "advanced", label: alertForm.t("alerts.steps.advanced") },
          ];
      return tabs.filter((tab: any) => (tab as any).show !== false);
    });

    // Mode as the subtitle, exactly as AddPanel does it ("Add Panel" / "Edit
    // Panel"): the header then reads NAME first, what-you're-doing second, and
    // the two pages have the same shape. The containing folder is already the
    // back button's label, so the subtitle no longer repeats it.
    const headerModeLabel = computed(() => {
      const editing = alertForm.beingUpdated.value || alertForm.anomalyEditMode.value;
      if (alertForm.isAnomalyMode.value) {
        return editing
          ? alertForm.t("alerts.editAnomalyMode")
          : alertForm.t("alerts.addAnomalyMode");
      }
      return editing ? alertForm.t("alerts.editAlertMode") : alertForm.t("alerts.addAlertMode");
    });

    const activeFolderName = computed(() => {
      const folders = alertForm.store.state.organizationData.foldersByType?.alerts ?? [];
      const found = folders.find((f: any) => f.folderId === alertForm.activeFolderId.value);
      return found?.name ?? "default";
    });
    // Opened straight from an alert's page, the folder list may not be loaded, which read as "default".
    onMounted(() => {
      const folders = alertForm.store.state.organizationData.foldersByType?.alerts ?? [];
      const id = alertForm.activeFolderId.value;
      if (id && id !== "default" && !folders.some((f: any) => f.folderId === id)) {
        void getFoldersListByType(alertForm.store, "alerts").catch(() => undefined);
      }
    });

    const goBackToAlertsList = () => {
      return alertForm.router.push({
        path: "/alerts",
        query: {
          folder: alertForm.activeFolderId.value ?? "default",
          tab: alertForm.router.currentRoute.value.query.tab,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    const {
      openSetup: openOncallSetup,
      checkAgain: checkOncallAgain,
      checking: checkingReach,
    } = useOnCallSetup();

    // Stream-type change: write the value into the ONE form explicitly (so the
    // synchronous form store is current before updateStreams reads it — not
    // relying on the OFormSelect field-change flush order), then refresh streams
    // (which also resets stream_name via setF).
    const orgId = () => store.state.selectedOrganization?.identifier ?? "";
    // Org-wide rows carry each alert's stream, folder and destinations, for both pickers' suggestions.
    const alertRows = useQuery(() =>
      Object.assign(alertDependenciesQuery(orgId(), { silentForbidden: true }), {
        enabled: !!orgId(),
      }),
    );
    // Picks and past searches are read once per stream type, so a pick never reorders the open list.
    const pickerHistory = new Map<
      string,
      { picks: Record<string, number[]>; searched: string[] }
    >();
    const historyFor = (org: string, streamType: string, nowMs: number) => {
      const key = `${org}:${streamType}`;
      if (!pickerHistory.has(key))
        pickerHistory.set(key, {
          picks: restoreAlertStreamPicks(org, streamType, nowMs),
          searched: recentStreams(org, streamType),
        });
      return pickerHistory.get(key)!;
    };
    // Freshness is judged when the type's list lands, from the stats each row already carries.
    const streamPickerOptions = computed(() => {
      const org = orgId();
      const streamType = alertForm.formData.value.stream_type;
      const list = alertForm.schemaList.value as DiscoveryStream[];
      const folder = alertForm.activeFolderId.value as string | string[];
      const nowMs = Date.now();
      const history = historyFor(org, streamType, nowMs);
      return streamOptions(list, {
        t: alertForm.t,
        nowUs: nowMs * 1000,
        suggested: suggestedStreams(
          new Set(list.filter((s) => !isInternalStream(s)).map((s) => s.name)),
          {
            context: alertForm.prefillStream.value
              ? {
                  stream: alertForm.prefillStream.value,
                  source: alertForm.prefillSource.value ?? "",
                }
              : null,
            picks: history.picks,
            searched: { streams: history.searched, streamType },
            alertCounts: alertCountsByStream(
              alertRows.data.value ?? [],
              streamType,
              String((Array.isArray(folder) ? folder[0] : folder) || "default"),
            ),
            nowMs,
          },
          alertForm.t,
        ),
        activeNow: (name: string) => recentActivity({ org, streamType }, name),
      });
    });
    const shownFieldError = useVisibleFieldError(alertForm.form);
    const fieldErrorText = (message: string | undefined) => (message ? raw(message) : undefined);
    // Read once per form, so a pick never reorders the open list.
    const destinationPicks = restoreAlertDestinationPicks(orgId(), Date.now());
    const destinationPickerHints = computed(() => {
      const { stream_type, stream_name } = alertForm.formData.value;
      const folder = alertForm.activeFolderId.value as string | string[];
      return destinationHints(
        props.destinations as Parameters<typeof destinationHints>[0],
        {
          usage: alertRows.data.value
            ? destinationUsage(
                alertRows.data.value,
                { type: stream_type, name: stream_name },
                String((Array.isArray(folder) ? folder[0] : folder) || "default"),
              )
            : undefined,
          picks: destinationPicks,
          nowMs: Date.now(),
        },
        alertForm.t,
      );
    });
    const onDestinationsUpdate = (next: string[]) => {
      const before = new Set(alertForm.formData.value.destinations ?? []);
      saveAlertDestinationPicks(
        orgId(),
        next.filter((name) => !before.has(name)),
        Date.now(),
      );
      alertForm.updateDestinations(next);
    };
    const onStreamPicked = (name: string) => {
      saveAlertStreamPick(orgId(), alertForm.formData.value.stream_type, name, Date.now());
      return alertForm.updateStreamFields(name);
    };

    const onStreamTypeChange = (value: any) => {
      alertForm.setF("stream_type", value);
      alertForm.updateStreams();
    };

    // Alert type now lives in a toggle group, not an OFormSelect, so it writes
    // the ONE form directly. The existing watch on is_real_time still drives the
    // anomaly/composite tab switch.
    const onAlertTypeChange = (value: unknown) => {
      if (value === "anomaly" && anomalyLicenseLocked.value) return;
      alertForm.setF("is_real_time", value);
      // Realtime runs Builder only. The query text and Compare-with-Past windows
      // stay in the form for a switch back; the payload never sends windows here.
      if (value === "true" && alertForm.formData.value.query_condition?.type !== "custom") {
        alertForm.setF("query_condition.type", "custom");
      }
    };

    // ── Save-mode dialog copy ────────────────────────────────────────────────
    // Mode names match the QueryConfig mode toggle.
    const queryModeName = (mode: string) =>
      mode === "sql"
        ? raw("SQL")
        : mode === "promql"
          ? raw("PromQL")
          : alertForm.t("alerts.queryBuilder");

    // Names the modes that are set up; an empty selected mode is named first.
    const saveModeLead = computed(() => {
      const selected = alertForm.formData.value.query_condition?.type || "custom";
      const [first, second, third] = alertForm.queryModesWithContent.value.map(queryModeName);
      if (alertForm.queryModesWithContent.value.includes(selected)) {
        return third
          ? alertForm.t("alerts.saveModeDialog.leadAllSetUp", { first, second, third })
          : alertForm.t("alerts.saveModeDialog.leadBothSetUp", { first, second });
      }
      return second
        ? alertForm.t("alerts.saveModeDialog.leadSelectedEmptyTwoOthers", {
            selected: queryModeName(selected),
            first,
            second,
          })
        : alertForm.t("alerts.saveModeDialog.leadSelectedEmptyOneOther", {
            selected: queryModeName(selected),
            other: first,
          });
    });

    // Only warns, and only when the picked mode is empty by the same rule as the lead.
    const saveModeInfo = computed(() => {
      const pick = alertForm.saveModePick.value;
      if (alertForm.queryModesWithContent.value.includes(pick)) return null;
      return pick === "custom"
        ? alertForm.t("alerts.saveModeDialog.noFilters", {
            stream: alertForm.formData.value.stream_name,
          })
        : alertForm.t("alerts.saveModeDialog.noQuery");
    });

    // Says what runs: the picked mode only. Names the other modes that hold content.
    const saveModeNote = computed(() => {
      const pick = alertForm.saveModePick.value;
      const [first, second] = alertForm.queryModesWithContent.value
        .filter((mode) => mode !== pick)
        .map(queryModeName);
      const params = { pick: queryModeName(pick), first, second, other: first };
      if (second) return alertForm.t("alerts.saveModeDialog.noteTwoOthersUnused", params);
      if (first) return alertForm.t("alerts.saveModeDialog.noteOneOtherUnused", params);
      return alertForm.t("alerts.saveModeDialog.noteOnlyPick", params);
    });

    // ── Smart alert name ─────────────────────────────────────────────────────
    // A new alert names itself after what it actually watches ("k8s_logs where
    // status >= 500") and keeps re-deriving that as the stream and condition
    // change — until the first keystroke in the header, after which the name is
    // the user's. Editing an existing alert (or anomaly) is excluded outright:
    // a saved name is never regenerated behind the user's back.
    const alertNameSuggestion = computed(() =>
      buildAlertAutoName(alertForm.formData.value, alertForm.t),
    );
    const alertAutoName = useAutoName({
      suggestion: alertNameSuggestion,
      currentValue: () => (alertForm.formData.value?.name ?? "") as string,
      apply: (name: string) => alertForm.setF("name", name),
      enabled: () => !alertForm.beingUpdated.value && !alertForm.anomalyEditMode.value,
    });

    // ── Name checks ──────────────────────────────────────────────────────────
    // Anomaly names have no character rule.
    const checksName = () => !alertForm.isAnomalyMode.value;
    const nameCleaned = ref(false);
    const nameHint = computed(() => {
      if (!checksName()) return undefined;
      const typed = String(alertForm.formData.value?.name ?? "").trim();
      const saved = cleanAlertName(typed);
      if (saved && saved !== typed) return alertForm.t("alerts.nameSavesAs", { name: saved });
      return nameCleaned.value ? alertForm.t("alerts.nameCleaned") : undefined;
    });
    const onNameInput = () => {
      alertAutoName.markManual();
      nameCleaned.value = false;
    };
    const onNameCommit = (value: string) => {
      const saved = cleanAlertName(value);
      if (checksName() && saved && saved !== value) {
        alertForm.setF("name", saved);
        nameCleaned.value = true;
      }
      alertAutoName.onCommit(checksName() && saved ? saved : value);
    };
    const saveAlert = () => alertForm.handleSave();

    // Its SQL is compiled from its Sigma rule, so the server refuses query edits from here.
    const siemDetectionId = computed(() => {
      const attrs = props.modelValue?.context_attributes;
      const marker = Array.isArray(attrs)
        ? attrs.find((a: { key?: string }) => a?.key === "siem")?.value
        : attrs?.siem;
      return props.isUpdated && String(marker) === "true"
        ? String(props.modelValue?.id ?? props.modelValue?.alert_id ?? "")
        : "";
    });
    const openInSecurity = () =>
      alertForm.router.push({
        path: "/security/detections",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          detection: siemDetectionId.value,
        },
      });

    return {
      raw,
      nameHint,
      onNameInput,
      onNameCommit,
      saveAlert,
      siemDetectionId,
      openInSecurity,
      ...alertForm,
      alertDraft: alertEditorDraft.draft,
      calibrationHandoff,
      calibrationBanner: calibrationHandoff.banner,
      draftFormKey: alertEditorDraft.formKey,
      cancelEditor,
      jsonDock,
      alertAutoName,
      headerModeLabel,
      isAnomalyDetectionEnabled,
      anomalyNoticeBadge,
      anomalyNoticeTooltip,
      isAnomalyDataReadinessStatus,
      anomalyCanCheckDataNow,
      alertTypeOptions,
      anomalyLockedReason,
      alertTabs,
      activeFolderName,
      goBackToAlertsList,
      onStreamTypeChange,
      onAlertTypeChange,
      streamPickerOptions,
      streamRowSize,
      onStreamPicked,
      destinationPickerHints,
      onDestinationsUpdate,
      shownFieldError,
      fieldErrorText,
      queryModeName,
      saveModeLead,
      saveModeInfo,
      saveModeNote,
      activeEvaluationStatus,
      previewStatusLook,
      isCompositeMode,
      availableCompositeChildren,
      updateCompositeDraft,
      compositeSaveDisabled,
      silentAutoObserveDraft,
      destinationRequired,
      viaIncidentDraft,
      reachGap,
      openOncallSetup,
      checkOncallAgain,
      checkingReach,
      unreachableLine,
      viaIncidentLine,
      onCompositeValidation,
      handleSqlSchemaUpdated,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:o2-form): float each control's validation message out of
   flow. A class passed to OInput/OFormSelect lands on the ROOT wrapper — the
   flex-col holding the control AND its message — so an in-flow message would
   grow these fixed-height topbar rows, escape the card, and be painted over by
   the next card. `top:100%` resolves against the wrapper. The selects
   deliberately carry NO height clamp (it only ever shrank the wrapper box,
   never the 2.125rem trigger, which mis-anchored the floating message).
   pointer-events:none so the floating text can't swallow clicks on the tab bar
   it overlaps. `:deep` because [role="alert"] renders inside the child
   component. All widths and container-query steps are template utilities.
   The alert-name field is NOT listed here: OInlineEdit renders its message
   BESIDE the name (below is the subtitle band), so it adds no height either and
   needs no wrapper override. */
.stream-type-select,
.stream-name-select {
  position: relative;
}

.stream-type-select :deep([role="alert"]),
.stream-name-select :deep([role="alert"]) {
  position: absolute;
  top: 100%;
  left: 0;
  margin-top: 0.125rem;
  white-space: nowrap;
  pointer-events: none;
  z-index: 10;
}
</style>

<style scoped>
/* keep(complex-state): `.alert-field-highlight` is a transient state class that
   AlertFocusManager (utils/alerts/focusManager.ts) adds/removes at RUNTIME via
   classList on refs registered from useAlertForm — no template ever writes it,
   so it cannot become a template utility. AddAlert is the alert-form root and
   owns every registered field's DOM (incl. the QueryConfig subtree, which
   instantiates its own focusManager), so one `:deep()` here covers them all.
   `!important` is preserved: it must beat the field components' own border
   utilities, exactly as the previous global rule did. */
:deep(.alert-field-highlight) {
  border: 0.125rem solid var(--color-accent) !important;
  border-radius: 0.25rem;
  transition: border 0.3s ease;
}
</style>
