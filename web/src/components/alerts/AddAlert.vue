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
          class="border-border-default [container-type:inline-size] shrink-0 border-b [container-name:topbar]"
          :back="{
            label: activeFolderName || t('alerts.header'),
            onClick: goBackToAlertsList,
            dataTest: 'add-alert-back-btn',
          }"
          title-overflow="visible"
        >
          <!-- The one place the name is set; a saved alert keeps its name. -->
          <template #title>
            <OInlineEdit
              ref="step1Ref"
              :model-value="formData.name ?? ''"
              :readonly="isEditing"
              :submit-on-enter="false"
              :error="!!nameFieldError"
              :error-message="nameFieldError ? raw(nameFieldError) : undefined"
              :placeholder="t('alerts.sections.details.unnamed')"
              :aria-label="t('alerts.sections.details.name')"
              data-test="add-alert-header-title"
              @update:model-value="onHeaderNameInput"
              @commit="onHeaderNameCommit"
              @cancel="alertAutoName.onCommit"
            />
          </template>

          <!-- EDIT MODE: the alert's state trails the name (anomaly: status, last run, retry) -->
          <template #title-trail>
            <AlertEditStatus
              v-if="isEditingAlert"
              part="state"
              :header="editHeader"
              :alert-id="editAlertId"
              :folder-id="editFolderId"
              :org-id="store.state.selectedOrganization.identifier"
            />
            <div
              v-else-if="(beingUpdated || anomalyEditMode) && isAnomalyMode"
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

          <template #subtitle>
            <span class="flex min-w-0 items-center gap-1 leading-normal">
              <span class="whitespace-nowrap">
                {{ t("alerts.modeInFolder", { mode: headerModeLabel }) }}
              </span>
              <!-- A saved alert does not move folders from here, so edit mode prints it as text. -->
              <InlineSelectFolderDropdown
                v-if="!isEditing"
                variant="inline"
                :model-value="activeFolderId as string"
                type="alerts"
                data-test="add-alert-header-folder-select"
                @update:model-value="updateActiveFolderId({ value: $event })"
              />
              <OTruncatedText
                v-else
                class="text-text-body font-medium"
                data-test="add-alert-header-folder"
              >
                {{ activeFolderName }}
              </OTruncatedText>
            </span>
          </template>

          <template v-if="isEditingAlert" #actions>
            <template v-if="lgUp">
              <AlertEditStatus
                part="actions"
                :header="editHeader"
                :alert-id="editAlertId"
                :folder-id="editFolderId"
                :org-id="store.state.selectedOrganization.identifier"
              />
              <AlertEditActions
                part="fire"
                :header="editHeader"
                :name="formData.name"
                :folder-id="editFolderId"
              />
            </template>
            <AlertEditActions
              part="more"
              :hide-json="isCompositeMode"
              :compact="!lgUp"
              :header="editHeader"
              :name="formData.name"
              :folder-id="editFolderId"
              @edit-json="openJsonEditor"
            >
              <template #menu-start>
                <AlertEditStatus
                  part="menu"
                  :header="editHeader"
                  :alert-id="editAlertId"
                  :folder-id="editFolderId"
                  :org-id="store.state.selectedOrganization.identifier"
                />
              </template>
            </AlertEditActions>
          </template>
          <template v-else-if="!isEditing" #actions>
            <AlertStarter
              trigger="another-way"
              :alert-type="isAnomalyMode ? 'anomaly_detection' : 'scheduled'"
              @created="onStarterCreated"
            />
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
          :content="prefillWarningText(warning, t)"
          :data-test="`add-alert-prefill-warning-${warning.key}`"
        />
      </div>

      <div :key="draftFormKey" class="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
        <div
          class="flex min-h-0 min-w-0 shrink grow basis-5xl flex-col max-lg:flex-none lg:max-w-5xl"
        >
          <div
            class="border-border-default flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-1"
            data-test="add-alert-show-all-bar"
          >
            <OToggleGroup
              :model-value="formTab"
              class="me-auto shrink-0"
              @update:model-value="formTab = $event as 'condition' | 'advanced'"
            >
              <OToggleGroupItem
                v-for="tab in formTabs"
                :key="tab.key"
                :value="tab.key"
                size="sm"
                :data-test="`add-alert-tab-${tab.key}`"
              >
                {{ tab.label }}
                <!-- Always rendered for the Alert Rules tab, so the dot appearing never widens it. -->
                <span
                  v-if="tab.flagsErrors"
                  aria-hidden="true"
                  class="bg-status-error-text inline-block size-1.5 shrink-0 rounded-full"
                  :class="tab.hasErrors ? '' : 'invisible'"
                  :data-test="`add-alert-tab-${tab.key}-error-dot`"
                />
              </OToggleGroupItem>
            </OToggleGroup>
          </div>
          <AlertSectionScroll
            v-show="formTab === 'condition'"
            ref="sectionScrollRef"
            v-model:active="activeSection"
            class="min-h-0 min-w-0 flex-1 max-lg:flex-none lg:[container-type:size] lg:scroll-pb-12 lg:overflow-y-auto lg:overscroll-contain"
            data-tab-pane="condition"
            data-test="add-alert-sections"
          >
            <AlertFormSection
              id="watch"
              :title="t('alerts.sections.watch.title')"
              :help="t('alerts.sections.watch.help')"
              :error-text="sectionErrorText('watch')"
            >
              <template v-if="showsLibraryLink" #tools>
                <OButton
                  variant="outline"
                  size="xs"
                  data-test="add-alert-library-link"
                  @click="libraryOpen = true"
                  >{{
                    libraryMatchCount
                      ? t("alerts.form.watch.browseLibraryCount", {
                          count: formatNumber(libraryMatchCount),
                        })
                      : t("alerts.form.watch.browseLibrary")
                  }}</OButton
                >
              </template>
              <p
                v-if="isEditing"
                class="text-text-secondary m-0 flex items-center gap-1 pt-2.5 pb-2 text-sm"
                data-test="add-alert-watch-locked"
              >
                <OIcon name="lock" size="xs" />
                {{ t("alerts.form.watch.locked") }}
              </p>
              <div class="[container-type:inline-size] [container-name:stream-config]">
                <!-- One label column (6.5rem) for every row, so the toggle and the selects start at the same x. -->
                <div
                  class="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 pt-2 @max-[36rem]/stream-config:grid-cols-1 @max-[36rem]/stream-config:gap-y-1"
                  data-test="add-alert-how-it-checks-row"
                >
                  <span
                    class="text-input-label-text text-compact flex h-8 items-center font-medium whitespace-nowrap"
                    >{{ t("alerts.alertType") }}</span
                  >
                  <div class="flex min-w-0 flex-col items-start gap-1">
                    <OToggleGroup
                      :model-value="formData.is_real_time"
                      :disabled="beingUpdated || anomalyEditMode"
                      class="min-w-0"
                      mobile-dropdown
                      data-test="add-alert-type-tabs"
                      @update:model-value="onAlertTypePick($event as string)"
                    >
                      <OToggleGroupItem
                        v-for="option in alertTypeOptions"
                        :key="option.value"
                        :value="option.value"
                        size="sm"
                        :disabled="option.disabled"
                        :focusable-unavailable="option.disabled"
                        :tooltip="option.description"
                        :data-test="option.dataTest"
                      >
                        <template #icon-left>
                          <OIcon
                            :name="option.disabled ? 'lock' : option.icon"
                            size="sm"
                            :class="!option.disabled && '@max-lg/stream-config:hidden'"
                          />
                        </template>
                        {{ option.label }}
                      </OToggleGroupItem>
                    </OToggleGroup>
                    <!-- Fixed one-line height, so switching type never moves the rows below. -->
                    <p
                      class="text-text-secondary m-0 h-4 max-w-full truncate text-xs leading-4"
                      data-test="add-alert-type-help"
                    >
                      {{ alertTypeHelp }}
                    </p>
                  </div>
                </div>
                <div v-if="!isCompositeMode" data-test="add-alert-source-card" data-snap-stop>
                  <div
                    class="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 py-3 @max-[36rem]/stream-config:grid-cols-1 @max-[36rem]/stream-config:gap-y-1"
                  >
                    <span
                      class="text-input-label-text text-compact flex h-8.5 items-center font-medium whitespace-nowrap"
                      >{{ t("alerts.streamType") }}<span aria-hidden="true">*</span></span
                    >
                    <div class="flex min-w-0 flex-col gap-1">
                      <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                        <!-- eslint-disable local/no-hardcoded-px -- query condition: a threshold for WHEN layout changes, not a rendered length -->
                        <OFormSelect
                          ref="streamTypeRef"
                          name="stream_type"
                          :aria-label="t('alerts.streamType')"
                          data-test="add-alert-stream-type-select-dropdown"
                          :options="streamTypeOptions"
                          :searchable="false"
                          class="stream-type-select w-37.5! @max-[900px]/stream-config:w-27.5! @max-[600px]/stream-config:w-25!"
                          :disabled="beingUpdated || anomalyEditMode"
                          @update:model-value="onStreamTypeChange"
                        />
                        <!-- eslint-enable local/no-hardcoded-px -->
                        <div
                          class="flex min-w-60 flex-1 items-center gap-3 max-md:min-w-0 max-md:basis-full @max-[36rem]/stream-config:basis-full @max-[36rem]/stream-config:flex-col @max-[36rem]/stream-config:items-stretch @max-[36rem]/stream-config:gap-1"
                        >
                          <span
                            class="text-input-label-text text-compact font-medium whitespace-nowrap"
                            >{{ t("alerts.stream_name") }}<span aria-hidden="true">*</span></span
                          >
                          <OFormSelect
                            ref="streamNameRef"
                            name="stream_name"
                            :aria-label="t('alerts.stream_name')"
                            data-test="add-alert-stream-name-select-dropdown"
                            :options="streamPickerOptions"
                            :placeholder="t('alerts.form.watch.searchStreams')"
                            :search-placeholder="
                              formData.stream_type === 'metrics'
                                ? t('alerts.discovery.metricSearch')
                                : undefined
                            "
                            :loading="isFetchingStreams"
                            :option-size="streamRowSize"
                            :group-header-class="GROUP_HEADER_CLASS"
                            :dropdown-style="STREAM_MENU"
                            class="w-80! max-w-full min-w-0"
                            :disabled="beingUpdated || anomalyEditMode || !formData.stream_type"
                            @update:model-value="onStreamPick"
                          >
                            <template #option="{ option }">
                              <AlertStreamOption :option="option" />
                            </template>
                          </OFormSelect>
                          <OTooltip
                            v-if="!formData.stream_type"
                            :content="t('alerts.selectStreamTypeFirst')"
                          />
                        </div>
                      </div>
                      <!-- When data last arrived and how much, under the stream it describes. -->
                      <AlertStreamContents
                        v-if="formData.stream_name"
                        :stream-name="formData.stream_name"
                        :stream-type="formData.stream_type"
                        :stats="pickedStreamStats"
                        @insert="onMetricLabelInsert"
                      />
                    </div>
                  </div>
                </div>
                <!-- Inside the stream-config container, so its label column narrows with the rows above. -->
                <AlertIntentStart
                  v-if="showsIntentStart"
                  ref="intentStartRef"
                  :stream-type="formData.stream_type"
                  :stream-name="formData.stream_name"
                  :columns="originalStreamFields"
                  :columns-loading="streamFieldsLoading || isFetchingStreams"
                  :metric-streams="schemaList"
                  :period-minutes="Number(formData.trigger_condition.period) || 10"
                  :anomaly-available="isAnomalyDetectionEnabled && !anomalyLicenseLocked"
                  :active="intentActive"
                  :applied="!!currentIntent"
                  :default-pick="!!defaultIntent"
                  :how-it-checks="String(formData.is_real_time)"
                  :plain-count="plainCount"
                  :built-by-hand="builtByHand || (isEditing && !intentActive)"
                  :type-locked="isEditing"
                  data-snap-stop
                  :helpers-to="intentHelpersTarget"
                  :sentence="showsSentence"
                  @apply="applyIntent"
                  @pending="onIntentPending"
                  @reload-columns="reloadStreamFields"
                  @scratch="startFromScratch"
                  @update:period="setLookBack"
                  @threshold="onSentenceThreshold"
                >
                  <template #defaults>
                    <AlertDefaultsLine :defaults="saveDefaults">
                      <template v-if="sqlToggleInline" #end="{ separator }"
                        >{{ separator
                        }}<OButton
                          variant="link"
                          size="xs"
                          :aria-expanded="showSql"
                          data-test="add-alert-show-sql-toggle"
                          @click="showSql = !showSql"
                          >{{
                            t(showSql ? "alerts.queryConfig.hideSql" : "alerts.queryConfig.showSql")
                          }}</OButton
                        ></template
                      >
                    </AlertDefaultsLine>
                  </template>
                </AlertIntentStart>
                <!-- The steps below stay mounted in section 2 and teleport what they watch into these rows; a row with nothing in it hides.
                     While the chip's sentence shows the same picks, the rows stay mounted but hidden, so their controls never land in section 2. -->
                <div
                  v-for="row in watchRows"
                  :key="row.key"
                  :class="showsSentence && 'hidden'"
                  class="border-border-default grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 border-t py-3 has-[[data-row-slot]:empty]:hidden @max-[36rem]/stream-config:grid-cols-1 @max-[36rem]/stream-config:gap-y-1"
                  :data-test="`add-alert-watch-row-${row.key}`"
                  data-snap-stop
                >
                  <span
                    class="text-input-label-text text-compact flex h-8.5 items-center font-medium whitespace-nowrap"
                    >{{ row.label }}</span
                  >
                  <div class="flex min-w-0 flex-col gap-1">
                    <div
                      :key="row.slot"
                      :ref="(el) => setSectionTarget(row.slot, el)"
                      class="flex min-w-0 flex-col gap-2"
                      data-row-slot
                    />
                    <div
                      v-if="row.note"
                      :ref="(el) => setSectionTarget(row.note!, el)"
                      class="empty:hidden"
                    />
                  </div>
                </div>
                <!-- Builder only: SQL and PromQL modes already show their own query. -->
                <div
                  v-if="showsSqlPeek && (!sqlToggleInline || showSql)"
                  class="pb-1.5"
                  :class="sqlToggleInline && 'mt-3'"
                  data-test="add-alert-show-sql"
                >
                  <OButton
                    v-if="!sqlToggleInline"
                    variant="ghost"
                    size="xs"
                    class="text-text-secondary"
                    :aria-expanded="showSql"
                    data-test="add-alert-show-sql-toggle"
                    @click="showSql = !showSql"
                  >
                    <OIcon
                      name="chevron-right"
                      size="sm"
                      class="transition-transform motion-reduce:transition-none"
                      :class="showSql && 'rotate-90'"
                    />
                    {{ t(showSql ? "alerts.queryConfig.hideSql" : "alerts.queryConfig.showSql") }}
                  </OButton>
                  <div v-if="showSql" class="flex flex-col gap-2 pt-1 pb-2">
                    <p
                      v-if="!sqlPeekReady"
                      class="text-text-secondary m-0 text-sm"
                      data-test="add-alert-sql-preview-empty"
                    >
                      {{ t("alerts.queryConfig.sqlPreviewEmpty") }}
                    </p>
                    <template v-else>
                      <div data-test="add-alert-sql-preview">
                        <AlertQueryPreview :query="previewQuery" :max-lines="4" />
                      </div>
                      <div class="flex items-start gap-3">
                        <p
                          v-if="groupedCondition"
                          class="text-text-body m-0 min-w-0 flex-1 text-sm"
                          data-test="add-alert-sql-preview-groups"
                        >
                          <i18n-t
                            :keypath="groupedCondition.keypath"
                            tag="span"
                            scope="global"
                            :plural="groupedCondition.plural"
                          >
                            <template v-for="(part, name) in groupedCondition.parts" #[name]>
                              <strong v-if="part.strong" :key="name">{{ part.text }}</strong>
                              <template v-else>{{ part.text }}</template>
                            </template>
                          </i18n-t>
                        </p>
                        <OButton
                          variant="outline"
                          size="xs"
                          class="ms-auto shrink-0"
                          data-test="add-alert-sql-preview-edit"
                          @click="editAsSql"
                        >
                          {{ t("alerts.queryConfig.editAsSql") }}
                        </OButton>
                      </div>
                    </template>
                  </div>
                </div>
              </div>
            </AlertFormSection>

            <AlertFormSection
              id="condition"
              :skipped="formData.is_real_time === 'true'"
              :title="t('alerts.sections.condition.title')"
              :help="conditionHelp"
              :locked-text="sectionLockedText('condition')"
              :error-text="sectionErrorText('condition')"
            >
              <div
                :ref="(el) => setSectionTarget('narrowPreview', el)"
                class="empty:hidden"
                data-test="add-alert-narrow-preview"
              />
              <div data-test="add-alert-query-card" data-snap-stop>
                <CompositeAlertForm
                  v-if="isCompositeMode"
                  :model-value="formData"
                  :org-identifier="store.state.selectedOrganization.identifier"
                  :folder-id="activeFolderId as string"
                  :available-children="availableCompositeChildren"
                  :section-targets="sectionTargets"
                  @update:model-value="updateCompositeDraft"
                  @validation="onCompositeValidation"
                />
                <QueryConfig
                  v-else
                  v-show="!isAnomalyMode"
                  ref="step2Ref"
                  :section-targets="sectionTargets"
                  :tab="formData.query_condition.type || 'custom'"
                  :multiTimeRange="formData.query_condition.multi_time_range"
                  :columns="filteredColumns"
                  :streamFieldsMap="streamFieldsMap"
                  :inputData="formData.query_condition"
                  :streamType="formData.stream_type"
                  :isRealTime="formData.is_real_time"
                  :sqlQuery="formData.query_condition.sql"
                  :promqlQuery="formData.query_condition.promql"
                  :preview-value-range="previewValueRange"
                  :vrlFunction="decodedVrlFunction"
                  :streamName="formData.stream_name"
                  :sqlQueryErrorMsg="sqlQueryErrorMsg"
                  :sqlAggColumnOptions="sqlAggColumnOptions"
                  :sqlQueryHasHaving="sqlQueryHasHaving"
                  :promqlStreamNote="promqlStreamNote"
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
                  @update:period="setLookBack"
                />
                <AnomalyDetectionConfig
                  v-show="isAnomalyMode"
                  ref="anomalyStep2Ref"
                  :config="anomalyConfig"
                  :stored-intervals="anomalyStoredIntervals"
                  :stored-sql-function="anomalyStoredSqlFunction"
                  :section-targets="sectionTargets"
                />
              </div>
              <AlertSuggestionLine section="condition" anchor="query" />
              <div class="flex flex-col" data-snap-stop>
                <div
                  v-show="!isAnomalyMode && !isCompositeMode"
                  :ref="(el) => setSectionTarget('queryCondition', el)"
                  class="empty:hidden"
                  data-test="add-alert-query-condition-slot"
                  data-snap-stop
                />
                <div
                  v-show="isCompositeMode"
                  :ref="(el) => setSectionTarget('compositeCondition', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <OSettingRow
                  v-if="isCompositeMode"
                  :label="t('alerts.groups.schedule')"
                  wide
                  data-test="add-alert-schedule-note"
                >
                  <span class="text-text-body text-sm">{{
                    t("alerts.form.schedule.composite")
                  }}</span>
                </OSettingRow>
                <div
                  v-show="isAnomalyMode"
                  :ref="(el) => setSectionTarget('anomalyTraining', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <AlertTierPlace id="compareWithPast">
                  <div
                    v-if="formData.is_real_time === 'false' && tiers.inAdvanced('compareWithPast')"
                    data-snap-stop
                  >
                    <CompareWithPast
                      :multiTimeRange="formData.query_condition.multi_time_range"
                      :frequencyType="formData.trigger_condition.frequency_type"
                      :cron="formData.trigger_condition.cron"
                      :has-function="!!formData.query_condition.vrl_function?.trim()"
                      @update:multiTimeRange="updateMultiTimeRange"
                    />
                  </div>
                </AlertTierPlace>
                <OSettingRow
                  v-if="formData.is_real_time === 'false'"
                  :label="t('alerts.queryConfig.checkEvery')"
                  fill
                  data-test="add-alert-schedule-row"
                  data-snap-stop
                >
                  <div
                    :ref="(el) => setSectionTarget('querySchedule', el)"
                    class="flex flex-wrap items-center gap-2"
                  />
                </OSettingRow>
                <div
                  v-else
                  v-show="!isAnomalyMode && !isCompositeMode"
                  :ref="(el) => setSectionTarget('querySchedule', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <div
                  v-show="isAnomalyMode"
                  :ref="(el) => setSectionTarget('anomalySchedule', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <AlertBacktest
                  v-if="showsBacktest && formData.is_real_time !== 'true'"
                  :query="backtestQuery"
                  :stream-type="formData.stream_type"
                  :period="Number(formData.trigger_condition.period)"
                  :operator="formData.trigger_condition.operator"
                  :threshold="Number(formData.trigger_condition.threshold)"
                  :trigger-condition="formData.trigger_condition"
                  :must-last="Number(formData.pending_period_sec) || 0"
                  :keep-firing-for="Number(formData.keep_firing_for) || 0"
                  :compares="!!formData.query_condition?.multi_time_range?.length"
                />
                <div
                  :ref="(el) => setSectionTarget('conditionGroup', el)"
                  class="empty:hidden"
                  data-test="add-alert-group-by-item"
                  data-snap-stop
                />
                <AlertSuggestionLine section="condition" anchor="end" />
                <AlertOptionalGroup
                  v-show="optionalItems.condition.length"
                  name="condition"
                  :title="t('alerts.sections.optional.title')"
                  :summary="optionalSummary('condition')"
                  :open="tiers.isExpanded('condition')"
                  data-test="add-alert-section-condition-optional"
                  @toggle="tiers.toggle('condition')"
                >
                  <div
                    v-show="isCompositeMode"
                    :ref="(el) => setSectionTarget('compositeOptional', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                  <div
                    v-show="!isAnomalyMode"
                    :ref="(el) => setSectionTarget('settingsHold', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                  <OSettingRow
                    v-show="!isAnomalyMode && !isCompositeMode"
                    :label="t('alerts.form.warning.label')"
                    fill
                    class="has-[[data-row-slot]:empty]:hidden"
                    data-test="add-alert-warning-row"
                    data-snap-stop
                  >
                    <div :ref="(el) => setSectionTarget('conditionWarning', el)" data-row-slot />
                  </OSettingRow>
                  <div
                    :ref="(el) => setSectionTarget('conditionForecast', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                  <div
                    v-show="!isAnomalyMode"
                    :ref="(el) => setSectionTarget('conditionCooldown', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                  <div
                    :ref="(el) => setSectionTarget('conditionFiring', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                </AlertOptionalGroup>
              </div>
            </AlertFormSection>

            <AlertFormSection
              id="notify"
              :title="t('alerts.sections.notify.title')"
              :help="t('alerts.sections.notify.help')"
              :locked-text="sectionLockedText('notify')"
              :error-text="sectionErrorText('notify')"
            >
              <div class="flex flex-col" data-snap-stop>
                <div
                  v-show="!isAnomalyMode"
                  :ref="(el) => setSectionTarget('settingsNotify', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <div v-show="isAnomalyMode" data-snap-stop>
                  <AnomalyAlerting
                    :config="anomalyConfig"
                    :destinations="destinations as (SelectOption & { name: string })[]"
                    @refresh:destinations="$emit('refresh:destinations')"
                  />
                </div>
                <div
                  v-show="!isAnomalyMode"
                  :ref="(el) => setSectionTarget('advancedOncall', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <!-- AlertSettings renders nothing inline in the sectioned editor: every slice lives in a section slot. -->
                <AlertSettings
                  v-show="!isAnomalyMode"
                  ref="step4Ref"
                  :section-targets="sectionTargets"
                  :formData="formData"
                  :isRealTime="formData.is_real_time"
                  :columns="filteredColumns"
                  :isAggregationEnabled="isAggregationEnabled"
                  :destinations="formData.destinations"
                  :recoveryDestinations="formData.recovery_destinations"
                  :warningDestinations="formData.warning_destinations"
                  :formattedDestinations="getFormattedDestinations"
                  :destinationObjects="destinations"
                  :workflows="formData.workflows"
                  :destinationRequired="destinationRequired"
                  @update:trigger="updateTriggerCondition"
                  @update:aggregation="updateAggregation"
                  @update:isAggregationEnabled="(val) => (isAggregationEnabled = val)"
                  @update:promqlCondition="updatePromqlCondition"
                  @update:destinations="updateDestinations"
                  @update:recoveryDestinations="updateRecoveryDestinations"
                  @update:warningDestinations="updateWarningDestinations"
                  @refresh:destinations="refreshDestinations"
                  @update:workflows="updateWorkflows"
                />
                <div
                  v-show="!isAnomalyMode"
                  :ref="(el) => setSectionTarget('advancedDetails', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <div v-show="!isAnomalyMode" data-snap-stop>
                  <Advanced
                    :section-targets="sectionTargets"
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
                <AlertSuggestionLine section="notify" anchor="end" />
                <!-- Realtime skips section 2, so Notify At Most Every stays here for it. -->
                <div
                  v-show="!isAnomalyMode && formData.is_real_time === 'true'"
                  :ref="(el) => setSectionTarget('settingsNotifyOptional', el)"
                  class="empty:hidden"
                  data-snap-stop
                />
                <!-- The condition section is hidden for realtime, so its estimate shows here instead. -->
                <AlertBacktest
                  v-if="showsBacktest && formData.is_real_time === 'true'"
                  :query="backtestQuery"
                  :stream-type="formData.stream_type"
                  :period="Number(formData.trigger_condition.period)"
                  :operator="formData.trigger_condition.operator"
                  :threshold="Number(formData.trigger_condition.threshold)"
                  :trigger-condition="formData.trigger_condition"
                  :real-time="true"
                  :compares="!!formData.query_condition?.multi_time_range?.length"
                />
                <AlertOptionalGroup
                  v-show="optionalItems.notify.length"
                  name="notify"
                  :title="t('alerts.sections.optional.title')"
                  :summary="optionalSummary('notify')"
                  :open="tiers.isExpanded('notify')"
                  data-test="add-alert-section-notify-optional"
                  @toggle="tiers.toggle('notify')"
                >
                  <div
                    :ref="(el) => setSectionTarget('settingsNotifyMore', el)"
                    class="empty:hidden"
                    data-snap-stop
                  />
                </AlertOptionalGroup>
              </div>
            </AlertFormSection>

            <AlertAutoResolveSection
              v-if="autoResolveEnabled"
              ref="autoResolveSection"
              :alert-id="isEditingAlert ? editAlertId : ''"
              :name="String(formData.name ?? '')"
              :creates-incident="autoResolveCreatesIncident"
              :unsupported="formData.is_real_time !== 'false' || isAnomalyMode"
              :locked-text="sectionLockedText('autoresolve')"
              :pending="formData._ui?.autoresolve ?? NO_AUTORESOLVE"
              @update:pending="(held) => setF('_ui.autoresolve', held)"
            />
          </AlertSectionScroll>
          <!-- Optional settings the sections do not show teleport into these slots; one control, one home. -->
          <div
            v-show="formTab === 'advanced'"
            class="flex min-h-0 min-w-0 flex-1 flex-col max-lg:flex-none lg:[container-type:size] lg:overflow-y-auto lg:overscroll-contain"
            data-tab-pane="advanced"
            data-test="add-alert-advanced"
          >
            <p
              v-if="!advancedGroups.some(advancedShows)"
              class="text-text-secondary m-0 px-4 py-3 text-sm max-lg:px-3"
              data-test="add-alert-advanced-empty"
            >
              {{ t("alerts.sections.advanced.empty") }}
            </p>
            <!-- Every card stays mounted: its slots are where the controls teleport to. -->
            <section
              v-for="group in advancedGroups"
              v-show="advancedShows(group)"
              :key="group"
              class="px-4 py-2 max-lg:px-3"
              :data-test="`add-alert-advanced-${group}`"
            >
              <div
                class="bg-surface-overlay border-border-default rounded-surface flex flex-col border"
              >
                <header
                  class="bg-surface-subtle border-border-default rounded-t-surface flex min-h-9 items-center border-b px-4 py-0.5"
                >
                  <h2 class="text-text-heading m-0 text-sm font-semibold">
                    {{ t(advancedGroupNames[group]) }}
                  </h2>
                </header>
                <div
                  class="[&_[data-o-setting-row]]:border-border-default [&_[data-landed]]:bg-accent/8 -mt-px flex flex-col px-4 pb-2 [&_[data-o-setting-row]]:border-t [&_[data-o-setting-row]]:py-2 motion-safe:[&_[data-o-setting-row]]:transition-colors"
                >
                  <div
                    v-for="id in tiers.advancedRows(group)"
                    :key="id"
                    :ref="(el) => tiers.setAdvancedSlot(id, el as Element | null)"
                    class="empty:hidden"
                    :data-test="`add-alert-advanced-slot-${id}`"
                  />
                </div>
              </div>
            </section>
          </div>
        </div>

        <aside
          class="border-border-default w-83 shrink-0 flex-col overflow-y-auto border-s p-3 max-lg:w-auto max-lg:border-s-0 max-lg:border-t lg:grow"
          :class="railInCondition ? 'hidden' : 'flex'"
          data-test="add-alert-rail"
        >
          <!-- Below lg the steps stack, so the preview moves next to the condition it previews. -->
          <Teleport :to="sectionTargets.narrowPreview" :disabled="!railInCondition">
            <div class="flex flex-col gap-3 max-lg:pt-3" data-test="add-alert-rail-content">
              <div
                v-if="!isCompositeMode"
                class="bg-surface-base border-border-default rounded-surface flex shrink-0 flex-col overflow-hidden border"
              >
                <div
                  class="border-border-default flex h-10 shrink-0 items-center gap-2 border-b px-3 select-none"
                >
                  <span class="text-sm font-medium">{{ t("alerts.preview") }}</span>
                  <div
                    :ref="(el) => setSectionTarget('previewRange', el)"
                    class="ms-auto flex items-center"
                    data-test="add-alert-preview-range-slot"
                  />
                </div>
                <div :class="previewTestOpen ? 'flex min-h-60 flex-col' : 'h-60 min-h-0'">
                  <AnomalyDataPreview
                    v-if="isAnomalyMode"
                    ref="anomalyPreviewRef"
                    :config="anomalyConfig"
                  />
                  <template v-else>
                    <div
                      v-if="!formData.stream_name"
                      class="flex h-full flex-col items-center justify-center gap-2 px-3"
                    >
                      <OIcon name="query-stats" size="lg" class="opacity-20" />
                      <span class="text-text-secondary text-center text-sm font-medium">
                        {{ t("alerts.previewEmptyState") }}
                      </span>
                    </div>
                    <template v-else>
                      <!-- The preview stays mounted: a PromQL preview only runs from its watchers. -->
                      <div
                        v-if="pendingIntent"
                        class="flex h-full flex-col items-center justify-center gap-2 px-3"
                        data-test="add-alert-preview-intent-pending"
                      >
                        <OIcon name="edit" size="lg" class="opacity-20" />
                        <span class="text-text-secondary text-center text-sm font-medium">
                          {{
                            intentStartRef?.loadingText ??
                            intentStartRef?.fieldsFailedText ??
                            t("alerts.intent.previewWaits")
                          }}
                        </span>
                      </div>
                      <PreviewAlert
                        v-show="!pendingIntent"
                        ref="previewAlertRef"
                        class="h-full w-full flex-1"
                        :formData="formData"
                        :query="previewQuery"
                        :selectedTab="formData.query_condition.type || 'custom'"
                        :isAggregationEnabled="isAggregationEnabled"
                        :isUsingBackendSql="isUsingBackendSql"
                        :isEditorOpen="isEditorOpen"
                        :previewDateTime="previewDateTimeValue"
                        :range-target="sectionTargets.previewRange ?? null"
                        labelled-limit
                        :folder="editFolderId ?? ''"
                        @schema-updated="handleSqlSchemaUpdated"
                        @value-range="previewValueRange = $event"
                        @test-open="previewTestOpen = $event"
                      />
                    </template>
                  </template>
                </div>
              </div>
              <div
                v-show="isCompositeMode"
                :ref="(el) => setSectionTarget('compositePreview', el)"
                class="empty:hidden"
              />
              <p
                v-if="railVerdict"
                class="m-0 flex items-start gap-2 text-sm"
                :class="railVerdict.tone === 'fires' ? 'text-text-heading' : 'text-text-body'"
                data-test="add-alert-rail-verdict"
              >
                <OIcon
                  :name="RAIL_VERDICT_ICONS[railVerdict.tone].name"
                  :class="RAIL_VERDICT_ICONS[railVerdict.tone].class"
                  size="sm"
                  class="mt-0.5 shrink-0"
                />
                <span>{{ railVerdict.text }}</span>
              </p>
              <AlertRecentRuns
                v-if="isEditingAlert && editAlertId"
                :alert-id="editAlertId"
                :folder-id="editFolderId"
                :expected-every-minutes="recentChecksExpectedEvery"
                :saved-at="recentChecksSince"
                :is-real-time="formData.is_real_time === 'true'"
              />
            </div>
          </Teleport>
        </aside>
      </div>

      <div
        class="border-border-default flex shrink-0 items-center justify-end gap-2 border-t px-3 py-2.5"
        data-test="add-alert-footer"
      >
        <div class="me-auto flex min-w-0 flex-1 items-center gap-4">
          <AlertUnsavedChanges
            v-if="isEditingAlert"
            :changes="unsavedChanges"
            :disabled="isSubmitting"
            @discard="discardChanges"
          />
          <AlertLookAlike
            v-else-if="!isAnomalyMode && !silentAutoObserveDraft && !viaIncidentDraft"
            :stream-type="formData.stream_type"
            :stream-name="formData.stream_name"
            :query-condition="formData.query_condition"
            @open="openExistingAlert"
          />
          <p
            v-if="silentAutoObserveDraft"
            class="text-status-error-text flex min-w-0 items-start gap-1.5 text-xs"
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
            class="text-text-secondary min-w-0 text-xs"
            data-test="add-alert-via-incident"
          >
            {{ viaIncidentLine(t, 1) }}
          </p>
        </div>
        <p
          v-if="issueSections && !silentAutoObserveDraft"
          class="text-status-error-text m-0 flex min-w-0 items-start gap-1.5 text-xs"
          data-test="add-alert-save-reason"
        >
          <OIcon name="error" size="xs" class="mt-0.5 shrink-0" />
          <i18n-t
            keypath="alerts.form.save.issuesIn"
            tag="span"
            scope="global"
            :plural="issueCount"
          >
            <template #count>{{ issueCount }}</template>
            <template #sections>
              <OButton
                variant="link"
                size="xs"
                data-test="add-alert-save-reason-link"
                @click="goToSaveReason"
                >{{ issueSections }}</OButton
              >
            </template>
          </i18n-t>
        </p>
        <p
          v-else-if="compositeReportedInvalid && !silentAutoObserveDraft"
          class="text-text-secondary m-0 min-w-0 text-xs"
          data-test="add-alert-save-reason"
        >
          <OButton
            variant="link"
            size="xs"
            data-test="add-alert-save-reason-link"
            @click="goToSaveReason"
            >{{ t("alerts.form.save.compositeNeeds") }}</OButton
          >
        </p>
        <p
          v-else-if="firesOnSave && !silentAutoObserveDraft"
          :class="[
            'm-0 flex min-w-0 items-start gap-1.5 text-xs',
            firesOnSave === 'untouched' ? 'text-status-error-text' : 'text-status-warning-text',
          ]"
          data-test="add-alert-fires-on-save"
        >
          <OIcon
            :name="firesOnSave === 'untouched' ? 'error' : 'warning'"
            size="xs"
            class="mt-0.5 shrink-0"
          />
          <span>{{ t("alerts.guard.firesOnSave") }}</span>
        </p>
        <OInlineNotice
          v-else-if="nobodyTold && !silentAutoObserveDraft"
          variant="warning"
          :text="t('alertStarter.whoToTell.nobodyTold')"
          data-test="add-alert-nobody-told"
        />
        <p
          v-if="autoResolveSection?.saveLine"
          class="text-text-secondary m-0 min-w-0 text-xs"
          data-test="add-alert-autoresolve-save-line"
        >
          {{ autoResolveSection.saveLine }}
        </p>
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
          :loading="isSubmitting || saveAwaitsCheck || (isAnomalyMode && anomalySaving)"
          :disabled="silentAutoObserveDraft"
          class="min-w-28"
          @click="saveAlert"
          >{{ saveLabel }}</OButton
        >
      </div>
    </OPageLayout>
  </OForm>

  <!-- A row click hands the prefill to this route, which asks before replacing the form. -->
  <ODrawer
    v-model:open="libraryOpen"
    size="lg"
    :title="libraryDetail ? undefined : t('alert_library.header')"
    data-test="add-alert-library-drawer"
  >
    <template v-if="libraryDetail" #header-left>
      <OButton
        size="icon-xs"
        variant="ghost"
        icon-left="arrow-back"
        :aria-label="t('common.back')"
        data-test="alert-starter-library-detail-back"
        @click="libraryDetail = null"
      />
      <OTruncatedText
        class="text-dialog-header-text block text-base font-semibold"
        data-test="add-alert-library-detail-title"
      >
        {{ libraryDetail.title }}
      </OTruncatedText>
    </template>
    <AlertLibraryPane
      ref="libraryPane"
      v-model:detail="libraryDetail"
      alert-type="scheduled"
      :selected="[]"
      pick-only
      fill-here
      :folder="activeFolderId as string"
      :note-to="libraryDetail ? null : libraryNote"
      v-model:scope="libraryScope"
      @pick="pickFromLibrary"
    />
    <!-- Always passed: ODrawer reads whether a footer exists once, not on every render. -->
    <template #footer>
      <div v-if="!libraryDetail" ref="libraryNote" class="flex w-full justify-between gap-2" />
      <div v-else class="flex w-full justify-end gap-2">
        <OButton
          variant="outline"
          size="sm-action"
          data-test="alert-starter-library-detail-cancel"
          @click="libraryDetail = null"
        >
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          data-test="alert-starter-library-detail-apply"
          @click="libraryPane?.apply()"
        >
          {{ t("alertStarter.library.detailApply") }}
        </OButton>
      </div>
    </template>
  </ODrawer>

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
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, type I18nText } from "@/types/i18n";
import { getIntlLocale } from "@/locales";
import {
  defineAsyncComponent,
  defineComponent,
  computed,
  watch,
  provide,
  ref,
  reactive,
  onMounted,
  nextTick,
  shallowRef,
} from "vue";
import { useStore } from "vuex";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import AlertStarter from "./starter/AlertStarter.vue";
import AlertLibraryPane from "./starter/AlertLibraryPane.vue";
import { useAlertCreation } from "@/composables/alerts/useAlertCreation";
import type { AlertPrefill } from "@/ts/interfaces/alertPrefill";
import type { StarterScope } from "@/components/create-starter/createStarter.types";
import type { AlertLibraryEntry } from "@/types/alertLibrary";
import { justAddedAlerts, takeJustAdded } from "@/utils/alerts/justAddedAlerts";

import JsonEditor from "../common/JsonEditor.vue";
import QueryConfig from "./steps/QueryConfig.vue";
import AlertSettings from "./steps/AlertSettings.vue";
import CompareWithPast from "./steps/CompareWithPast.vue";
import Advanced from "./steps/Advanced.vue";
import InlineSelectFolderDropdown from "../common/sidebar/InlineSelectFolderDropdown.vue";
import PreviewAlert from "./PreviewAlert.vue";
import AnomalyDetectionConfig from "@/components/anomaly_detection/steps/AnomalyDetectionConfig.vue";
import AnomalyDataPreview from "@/components/anomaly_detection/AnomalyDataPreview.vue";
import AnomalyAlerting from "@/components/anomaly_detection/steps/AnomalyAlerting.vue";
import { useAlertForm, defaultAlertValue, type AlertFormEmit } from "@/composables/useAlertForm";
import { prefillWarningText } from "@/utils/alerts/alertPrefill";
import { editVersionOf } from "@/utils/alerts/alertPayload";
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
import { revealFieldErrors } from "@/lib/forms/Form/useOForm";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useAutoName } from "@/composables/useAutoName";
import { buildAlertAutoName } from "@/utils/autoName";
import { suggestedAlertName, unusedAlertName } from "@/utils/alerts/alertName";
import { useQuery as useServerQuery } from "@tanstack/vue-query";
import { alertDependenciesQuery, alertsListQuery } from "@/services/alerts.queries";
import { entriesInScope } from "@/utils/alerts/starterScope";
import { useLibraryReadiness } from "@/components/alerts/starter/libraryPaneData";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import CompositeAlertForm from "./composite/CompositeAlertForm.vue";
import { childOptionsFrom } from "./composite/expression";
import alertsService from "@/services/alerts";
import AlertSectionScroll from "./AlertSectionScroll.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import AlertStreamContents from "./AlertStreamContents.vue";
import AlertStreamOption from "./AlertStreamOption.vue";
import AlertIntentStart from "./AlertIntentStart.vue";
import AlertDefaultsLine from "./AlertDefaultsLine.vue";
import AlertLookAlike from "./AlertLookAlike.vue";
import {
  BUCKET_LABEL,
  RATE_FN,
  carriedThreshold,
  compareSqlOn,
  describeIntent,
  histogramSiblings,
  intentAlertName,
  intentCheck,
  isCounterLike,
  promqlAgg,
  slotsFromForm,
  thresholdPaths,
  type IntentFill,
  type IntentId,
  type MetricStreamInfo,
} from "@/utils/alerts/alertIntents";
import { holdsFill, savedStarter } from "@/utils/alerts/savedStarter";
import { useIntentState } from "@/composables/alerts/useIntentState";
import type { AlreadySetUp } from "@/utils/alerts/librarySuggest.types";
import type { ValueRange } from "@/utils/alerts/ratioThreshold";
import {
  GROUP_HEADER_CLASS,
  streamRowSize,
  alertCountsByStream,
  insertLabelIntoPromql,
  recentActivity,
  recentStreams,
  streamOptions,
  suggestedStreams,
} from "@/composables/alerts/useStreamDiscovery";
import AlertBacktest from "./AlertBacktest.vue";
import { replaysDay } from "@/utils/alerts/alertBacktest";
import { provideAlertTestRun } from "@/composables/alerts/useAlertTestRun";
import { generateSqlQuery } from "@/utils/alerts/alertQueryBuilder";
import { useAlertSettingFind } from "@/composables/alerts/useAlertSettingFind";
import AlertFormSection from "./AlertFormSection.vue";
import AlertAutoResolveSection from "./AlertAutoResolveSection.vue";
import { noAlertAutoResolvePending } from "@/utils/autoresolve/alertAutoResolve";
import type { AlertSavedOptions } from "@/utils/alerts/alertEditorDraft";
import AlertOptionalGroup from "./AlertOptionalGroup.vue";
import AlertQueryPreview from "./AlertQueryPreview.vue";
import AlertTierPlace from "./AlertTierPlace.vue";
import AlertSuggestionLine from "./AlertSuggestionLine.vue";
import {
  alertTierContext,
  tierApplies as tierAppliesIn,
  tierIsSet as tierIsSetIn,
  ADVANCED_GROUP_NAMES,
  OPTIONAL_CONDITION_ITEMS,
  OPTIONAL_ITEM_NAMES,
  OPTIONAL_NOTIFY_ITEMS,
  type AdvancedGroupId,
  type AlertSettingId,
} from "./alertSettingTiers";
import {
  ALERT_SETTING_TIERS_KEY,
  useAlertSettingTiers,
} from "@/composables/alerts/useAlertSettingTiers";
import {
  ALERT_BACKTEST_SIGNAL_KEY,
  ALERT_SUGGESTIONS_KEY,
  useAlertSuggestions,
} from "@/composables/alerts/useAlertSuggestions";
import {
  RESOLVING_PLATFORMS,
  type BacktestSignal,
  type SuggestionContext,
} from "./alertSuggestions";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";
import { usePrebuiltDestinations } from "@/composables/usePrebuiltDestinations";
import { previewVerdictSentence } from "@/utils/alerts/alertReadBack";
import { formatNumber } from "@/utils/alerts/alertCopy";
import { countCompleteConditions } from "@/utils/alerts/alertCondition";
import config from "@/aws-exports";
import {
  AGGREGATION_ENABLED_FIELD,
  ALERT_AUTORESOLVE_SECTION,
  ALERT_SECTIONS,
  type AlertSectionId,
  type AlertSectionSlot,
  type AlertSectionTargets,
} from "./alertFormSections";
import {
  useAlertFormSections,
  type AlertDestinationObjects,
} from "@/composables/alerts/useAlertFormSections";
import { shownFieldError } from "@/composables/alerts/shownFieldError";
import useBreakpoint from "@/composables/useBreakpoint";
import AlertEditStatus from "./AlertEditStatus.vue";
import AlertEditActions from "./AlertEditActions.vue";
import AlertUnsavedChanges from "./AlertUnsavedChanges.vue";
import AlertRecentRuns from "./AlertRecentRuns.vue";
import { useAlertEditHeader } from "@/composables/alerts/useAlertEditHeader";
import { useAlertUnsavedChanges } from "@/composables/alerts/useAlertUnsavedChanges";
import { cloneDeep, get, set } from "lodash-es";
import { reachesSomeone, unreachableLine, viaIncidentLine } from "@/utils/alerts/deliveryTarget";
import { useOnCallSetup } from "@/composables/useOnCallSetup";
import {
  assistantObjectNameKey,
  useAssistantDockToggle,
  useAssistantLeaveGuard,
} from "@/composables/assistant/pure";
import { getFoldersListByType } from "@/utils/commons";
import { useLicenseLock } from "@/composables/useFeatureLock";

interface AlertTypeOption {
  value: string;
  label: I18nText;
  description: I18nText;
  icon: IconName;
  disabled?: boolean;
  dataTest: string;
}

const RAIL_VERDICT_ICONS = {
  fires: { name: "notifications-active", class: "text-status-error-text" },
  quiet: { name: "check-circle", class: "text-status-positive" },
  note: { name: "info", class: "text-text-secondary" },
  warn: { name: "warning", class: "text-status-warning-text" },
} as const;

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
    // True on the remount after the user chose Keep, so the draft they just kept is not offered again.
    draftKept: {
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
    OInlineNotice,
    AlertStarter,
    AlertLibraryPane,
    OPageLayout,
    OBanner,
    JsonEditor,
    QueryConfig,
    AlertSettings,
    CompareWithPast,
    Advanced,
    PreviewAlert,
    AnomalyDetectionConfig,
    AnomalyDataPreview,
    AnomalyAlerting,
    InlineSelectFolderDropdown,
    OButton,
    OToggleGroup,
    OToggleGroupItem,
    ODrawer,
    ODialog,
    OTag,
    OTooltip,
    OForm,
    OFormSelect,
    OPageHeader,
    OTruncatedText,
    OInlineEdit,
    CompositeAlertForm,
    EditorDraftDialogs,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    AlertSectionScroll,
    OSettingRow,
    AlertStreamContents,
    AlertStreamOption,
    AlertIntentStart,
    AlertDefaultsLine,
    AlertLookAlike,
    AlertBacktest,
    AlertFormSection,
    AlertAutoResolveSection,
    AlertOptionalGroup,
    AlertQueryPreview,
    AlertTierPlace,
    AlertSuggestionLine,
    AlertEditStatus,
    AlertEditActions,
    AlertUnsavedChanges,
    AlertRecentRuns,
  },
  setup(props, { emit }) {
    const store = useStore();
    let saved = false;
    // Bound once the draft exists; a save reports to the draft first, which decides whether the host navigates.
    let onFormSaved: ((folderId?: string, options?: AlertSavedOptions) => void) | null = null;
    const formEmit = ((event: string, ...args: unknown[]) => {
      if (event === "update:list") {
        // A save leaves the form on purpose, so the leave guard lets that navigation through.
        saved = true;
        if (onFormSaved) {
          onFormSaved(args[0] as string | undefined, args[1] as AlertSavedOptions | undefined);
          return;
        }
      }
      emit(event as Parameters<typeof emit>[0], ...args);
    }) as AlertFormEmit;
    const sectionScrollRef = ref<InstanceType<typeof AlertSectionScroll> | null>(null);
    // Alert Rules holds the three sections; Advanced holds the optional settings they do not show.
    const formTab = ref<"condition" | "advanced">("condition");
    const formTabs = computed(() => [
      // After a Save attempt, a dot says the tab still has a field to fix.
      {
        key: "condition",
        label: alertForm.t("alerts.alertRules"),
        flagsErrors: true,
        hasErrors: submitAttempted.value && issueCount.value > 0,
      },
      {
        key: "advanced",
        label: alertForm.t("alerts.steps.advanced"),
        flagsErrors: false,
        hasErrors: false,
      },
    ]);
    const goToSection = (requested: string) => {
      formTab.value = "condition";
      // A step this alert type drops says its one sentence in step 2; real-time alerts skip step 2.
      const known = formSections.value.some((s) => s.id === requested) ? requested : "condition";
      const id =
        known === "condition" && alertForm.formData.value.is_real_time === "true" ? "watch" : known;
      sectionScrollRef.value?.scrollToSection(id);
    };
    const autoResolveSection = ref<InstanceType<typeof AlertAutoResolveSection> | null>(null);
    // The gate of the incident drawer's AutoResolve section and of the alert list's wrench.
    const autoResolveEnabled = computed(
      () => config.isEnterprise === "true" && store.state.zoConfig?.autoresolve_enabled === true,
    );
    const formSections = computed(() =>
      autoResolveEnabled.value ? [...ALERT_SECTIONS, ALERT_AUTORESOLVE_SECTION] : ALERT_SECTIONS,
    );
    const alertForm = useAlertForm(props, formEmit, {
      showSection: goToSection,
      showTab: (tab) => (formTab.value = tab === "advanced" ? "advanced" : "condition"),
      revealControl: (el) => {
        openOptionalAround(el);
        sectionScrollRef.value?.revealElement(el);
      },
      heldSaveSection: () => {
        if (compositeNeedsChildren.value) {
          if (heldInWatch()) return "watch";
          saveAwaitsCheck.value = !compositeValidation.value;
          return "condition";
        }
        if (!queryHeld.value)
          return autoResolveSection.value?.holdsSave() ? "autoresolve" : undefined;
        toast({
          variant: "error",
          message:
            intentStartRef.value?.fieldsFailedText ??
            alertForm.t(
              pendingIntent.value || intentStartRef.value?.needsChoice
                ? "alerts.messages.finishChoiceBeforeSaving"
                : "alerts.messages.fixPromqlErrorBeforeSaving",
            ),
        });
        return "watch";
      },
      afterCreate: async ({ id }) => {
        const refusal = id ? await autoResolveSection.value?.saveWithAlert(id) : null;
        if (!refusal) return undefined;
        // The alert exists, so the form opens it for editing, where the section says what was not written.
        return {
          message: alertForm.t("alerts.autoresolve.form.alertSavedOnly"),
          to: {
            name: "editAlert",
            params: { alert_id: id },
            query: {
              org_identifier: store.state.selectedOrganization.identifier,
              folder: editFolderId.value,
            },
          },
        };
      },
    });
    const alertEditorDraft = useAlertEditorDraft({
      form: alertForm,
      tab: { get: () => formTab.value, set: (tab) => (formTab.value = tab) },
      modelValue: () => props.modelValue,
      onSaved: (folderId, options) => emit("update:list", folderId, options),
    });
    const calibrationHandoff = useCalibrationHandoff({
      form: alertForm,
      editorDraft: alertEditorDraft,
      modelValue: () => props.modelValue,
    });
    alertForm.onBeforeConflictReload(() => alertEditorDraft.draft.discard());
    onFormSaved = (folderId, options) => {
      void calibrationHandoff.recordSaved();
      alertEditorDraft.handleSaved(folderId, options);
    };
    // The handoff waits for the restore choice, so a draft decides before any patch lands.
    onMounted(async () => {
      await alertEditorDraft.start({ keepStored: props.draftKept });
      // Its patch is an unsaved change, so the values before it are what Discard goes back to.
      await calibrationHandoff.run(() => {
        if (!unsaved.baseline.value) unsaved.takeBaseline();
      });
    });

    // A fresh alert arrives with its type and data chosen, so its first action is picking the stream.
    onMounted(async () => {
      await alertForm.formReady;
      const opened = alertForm.router.currentRoute.value.query;
      // An edit opens at the top, where its stream, starter and limit are.
      if (alertForm.beingUpdated.value || alertForm.anomalyEditMode.value) {
        // A refused AutoResolve brings the saved alert back here, so it opens at that section.
        if (autoResolveSection.value?.needsLook) {
          activeSection.value = "autoresolve";
          sectionScrollRef.value?.scrollToSection("autoresolve");
        }
        return;
      }
      // On a phone a focused field scrolls the page past the alert type and opens the keyboard.
      if (opened.prefill || !lgUp.value) return;
      await nextTick();
      document
        .querySelector<HTMLElement>(
          '[data-test="add-alert-stream-name-select-dropdown"] [role="combobox"]',
        )
        ?.focus({ preventScroll: true });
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

    // Alerts made from Start another way land on the list like a save, once this form's edits are settled.
    const onStarterCreated = async () => {
      const folderId = justAddedAlerts.value?.folderId;
      if (await alertEditorDraft.draft.confirmLeave()) emit("update:list", folderId);
      else takeJustAdded();
    };

    // Share server SQL-validation squiggle ranges with the descendant query
    // editors (QueryEditorDialog / QueryConfig) via inject.
    provide("alertSqlErrorRanges", alertForm.sqlErrorRanges);

    // SQL tab's Multi Alert value-column dropdown (sql_simple_multi_alert_fe_prd.md
    // §11): PreviewAlert already calls /result_schema every time the preview
    // query itself fires (its own reactive query watcher / editor-closed
    // refresh) — reuse that response instead of a second, differently-timed
    // fetch. QueryConfig's own watcher on this prop does the actual
    // clear-if-missing comparison; this handler only forwards the list.
    const previewValueRange = ref<ValueRange | null>(null);
    const previewTestOpen = ref(false);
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

    // Composite drafts validate asynchronously against the server; until the form
    // reports a valid expression, Save holds and names the reason beside it.
    // Null means no report yet, so a saved expression is not called invalid while that check runs.
    const compositeValidation = ref<{ valid: boolean } | null>(null);
    const { silentAutoObserveDraft, destinationRequired, viaIncidentDraft, reachGap } = alertForm;
    // Save was pressed while the first check still ran, so it goes on when the check ends.
    const saveAwaitsCheck = ref(false);
    const onCompositeValidation = (value: { valid: boolean }) => {
      compositeValidation.value = value;
      if (!saveAwaitsCheck.value) return;
      saveAwaitsCheck.value = false;
      void saveAlert();
    };

    watch(
      isCompositeMode,
      (enabled) => {
        saveAwaitsCheck.value = false;
        if (!enabled) return;
        // Fresh draft → re-validate before the button can re-enable on a stale
        // `valid` from a previous visit to composite mode.
        compositeValidation.value = null;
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

    const activeEvaluationStatus = computed(
      () => alertForm.previewAlertRef.value?.evaluationStatus || null,
    );
    const alertTypeOptions = computed<AlertTypeOption[]>(() => [
      {
        label: alertForm.t("alerts.scheduled"),
        description: alertForm.t("alerts.sections.typeHelp.scheduled"),
        value: "false",
        icon: "schedule",
        dataTest: "add-alert-type-tab-false",
      },
      {
        label: alertForm.t("alerts.realTime"),
        description: alertForm.t("alerts.sections.typeHelp.realtime"),
        value: "true",
        icon: "bolt",
        dataTest: "add-alert-type-tab-true",
      },
      ...(isAnomalyDetectionEnabled.value || anomalyLicenseLocked.value
        ? [
            {
              label: alertForm.t("alerts.anomalyDetection"),
              description: anomalyLicenseLocked.value
                ? anomalyLockedReason.value
                : alertForm.t("alerts.sections.typeHelp.anomaly"),
              value: "anomaly",
              icon: anomalyLicenseLocked.value ? ("lock" as const) : ("query-stats" as const),
              disabled: anomalyLicenseLocked.value,
              dataTest: "add-alert-type-tab-anomaly",
            },
          ]
        : []),
      ...(alertForm.store.state.zoConfig.composite_alerts_available === true ||
      isCompositeMode.value
        ? [
            {
              label: alertForm.t("alerts.compositeAlert"),
              description: alertForm.t("alerts.sections.typeHelp.composite"),
              value: "composite",
              icon: "account-tree" as const,
              dataTest: "add-alert-type-tab-composite",
            },
          ]
        : []),
    ]);

    const alertTypeHelp = computed(
      () =>
        alertTypeOptions.value.find(
          (o) => o.value === String(alertForm.formData.value.is_real_time),
        )?.description ?? "",
    );

    const streamTypeOptions = computed<SelectOption[]>(() =>
      (["logs", "metrics", "traces"] as const).map((type) => ({
        label: alertForm.t(`alerts.sections.dataTypes.${type}.label`),
        value: type,
      })),
    );

    // Raw split (no trim), the same rule the alert list hides its Library button by.
    const showsLibraryLink = computed(
      () =>
        !alertForm.beingUpdated.value &&
        !alertForm.anomalyEditMode.value &&
        !(store.state.zoConfig?.custom_hide_menus ?? "").split(",").includes("alertLibrary"),
    );
    const libraryOpen = ref(false);
    const { openAlertCreation } = useAlertCreation();
    // Same route, so the open form asks before it is replaced.
    const pickFromLibrary = (prefill: AlertPrefill) => {
      if (openAlertCreation(prefill, { folder: alertForm.activeFolderId.value }))
        libraryOpen.value = false;
    };
    // Opens on the form's stream; a pick inside the drawer holds until it closes.
    const libraryScopePick = ref<StarterScope | null>(null);
    watch(libraryOpen, () => (libraryScopePick.value = null));
    const libraryDetail = ref<AlertLibraryEntry | null>(null);
    const libraryPane = ref<{ apply: () => Promise<void>; hasNote: boolean } | null>(null);
    const libraryNote = ref<HTMLElement | null>(null);
    watch(libraryOpen, (open) => {
      if (!open) libraryDetail.value = null;
    });
    const libraryScope = computed<StarterScope>({
      get: () => {
        if (libraryScopePick.value) return libraryScopePick.value;
        const fd = alertForm.formData.value;
        return fd.stream_name
          ? {
              kind: "stream" as const,
              streamType: fd.stream_type as "logs" | "metrics" | "traces",
              streamName: fd.stream_name,
            }
          : { kind: "all" as const };
      },
      set: (value) => (libraryScopePick.value = value),
    });
    // The drawer lists exactly this set for the picked stream, so the button counts it the same way.
    const libraryReadiness = useLibraryReadiness(() => "scheduled");
    watch(showsLibraryLink, (shown) => shown && libraryReadiness.load(), { immediate: true });
    const libraryMatchCount = computed(() => {
      const fd = alertForm.formData.value;
      if (!fd.stream_name) return 0;
      const scope: StarterScope = {
        kind: "stream",
        streamType: fd.stream_type as "logs" | "metrics" | "traces",
        streamName: fd.stream_name,
      };
      return entriesInScope(libraryReadiness.ready.value, scope).length;
    });
    // The picked stream's list row already carries when it last received data.
    const pickedStreamStats = computed(
      () =>
        (alertForm.schemaList.value as { name?: string; stats?: Record<string, number> }[]).find(
          (s) => s.name === alertForm.formData.value.stream_name,
        )?.stats,
    );

    // Set by the intent starter; a backtest of a half-built condition would contradict Alert when.
    const conditionWaits = ref<I18nText | null>(null);
    const showsBacktest = computed(
      () =>
        !conditionWaits.value &&
        replaysDay(alertForm.formData.value, alertForm.isAggregationEnabled.value),
    );

    // Test it's answer stays in its panel: a row it added here would push the form down under the user.
    provideAlertTestRun();

    const backtestQuery = computed(() =>
      generateSqlQuery(
        alertForm.formData.value,
        alertForm.streamFieldsMap.value,
        false,
        store.state.zoConfig.timestamp_column || "_timestamp",
      ),
    );

    // Mode as the subtitle, exactly as AddPanel does it ("Add Panel" / "Edit
    // Panel"): the header then reads NAME first, what-you're-doing second, and
    // the two pages have the same shape. The containing folder is already the
    // back button's label, so the subtitle no longer repeats it.
    const headerModeLabel = computed(() => {
      const editing = alertForm.beingUpdated.value || alertForm.anomalyEditMode.value;
      return editing ? alertForm.t("alerts.editAlertMode") : alertForm.t("alerts.addAlertMode");
    });

    const activeFolderName = computed(() => {
      const folders = alertForm.store.state.organizationData.foldersByType?.alerts ?? [];
      const found = folders.find((f: any) => f.folderId === alertForm.activeFolderId.value);
      // The edited alert's GET names its folder before the folder list has loaded.
      const loaded = alertForm.formData.value;
      const loadedName =
        loaded?.folder_id && loaded.folder_id === alertForm.activeFolderId.value
          ? loaded.folder_name
          : undefined;
      return found?.name ?? loadedName ?? "default";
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
    // An anomaly setup still on its stream type's default measure follows a new type: a metric's value, else the count.
    const matchAnomalyMeasure = () => {
      const fd = alertForm.form.state.values;
      const config = alertForm.anomalyConfig.value;
      if (fd.is_real_time !== "anomaly" || config.query_mode !== "filters") return;
      const measures = { events: ["count", ""], metrics: ["avg", "value"] };
      const [from, to] =
        fd.stream_type === "metrics"
          ? [measures.events, measures.metrics]
          : [measures.metrics, measures.events];
      if (
        config.detection_function !== from[0] ||
        (config.detection_function_field ?? "") !== from[1]
      )
        return;
      // A new object, so the anomaly step's own form re-seeds from it.
      alertForm.anomalyConfig.value = {
        ...config,
        detection_function: to[0],
        detection_function_field: to[1],
      };
    };
    const onStreamTypeChange = (value: any) => {
      alertForm.setF("stream_type", value);
      matchAnomalyMeasure();
      alertForm.updateStreams();
    };

    // Alert type is not an OFormSelect, so it writes the form directly.
    const onAlertTypeChange = (value: unknown) => {
      if (value === "anomaly" && anomalyLicenseLocked.value) return;
      alertForm.setF("is_real_time", value);
      // Realtime runs Builder only. The query text and Compare-with-Past windows
      // stay in the form for a switch back; the payload never sends windows here.
      if (value === "true" && alertForm.formData.value.query_condition?.type !== "custom") {
        alertForm.setF("query_condition.type", "custom");
      }
      matchAnomalyMeasure();
    };

    const { lgUp } = useBreakpoint();
    const activeSection = ref<AlertSectionId>("watch");
    const visitedSections = ref<ReadonlySet<AlertSectionId>>(new Set());
    // A threshold typed in the step-1 sentence is the user's, as one typed in step 2 is.
    const sentenceThreshold = ref(false);
    watch(activeSection, (now, left) => {
      if (now === "notify") nameDue.value = true;
      // A jump past a section (a read-back link, the find field) passes it too, so it says what it needs.
      const passed = formSections.value.slice(
        0,
        formSections.value.findIndex((x) => x.id === now),
      );
      visitedSections.value = new Set([...visitedSections.value, left, ...passed.map((x) => x.id)]);
    });

    const isEditing = computed(
      () => alertForm.beingUpdated.value || alertForm.anomalyEditMode.value,
    );

    // Filled by template refs after mount; until then every step renders its slices inline.
    const sectionTargets = reactive<AlertSectionTargets>({});
    const setSectionTarget = (slot: AlertSectionSlot, el: unknown) => {
      const next = el instanceof HTMLElement ? el : null;
      if (sectionTargets[slot] !== next) sectionTargets[slot] = next;
    };
    // The rows of section 1 below the chips; each names the slot its step teleports into.
    // They wait for a stream, as section 2 does.
    type WatchRow = {
      key: string;
      label: I18nText;
      slot: AlertSectionSlot;
      note?: AlertSectionSlot;
    };
    const watchRows = computed((): WatchRow[] => {
      if (sectionLockedText("condition")) return [];
      const t = alertForm.t;
      const watch = (slot: AlertSectionSlot): WatchRow => ({
        key: "watch",
        label: t("alerts.sections.rows.watch"),
        slot,
        note: "watchNote",
      });
      if (isCompositeMode.value) return [watch("compositeChildren")];
      const define = (slot: AlertSectionSlot): WatchRow => ({
        key: "define",
        label: t("alerts.sections.rows.whichEvents"),
        slot,
      });
      if (alertForm.isAnomalyMode.value) {
        return [
          define("anomalyMode"),
          watch("anomalyCondition"),
          {
            key: "where",
            label: t("alerts.form.filter.where"),
            slot: "anomalyFilters",
            note: "whereNote",
          },
          { key: "over", label: t("alerts.sections.rows.over"), slot: "anomalyWindow" },
        ];
      }
      return [
        define("watchMode"),
        watch("watchMeasure"),
        {
          key: "where",
          label: t("alerts.form.filter.where"),
          slot: "watchFilters",
          note: "whereNote",
        },
        { key: "per", label: t("alerts.sections.rows.per"), slot: "watchGroup" },
        { key: "over", label: t("alerts.sections.rows.over"), slot: "watchWindow" },
        { key: "alertWhen", label: t("alerts.sections.rows.alertWhen"), slot: "watchThreshold" },
      ];
    });
    // The chip helpers explain the filter values, or the PromQL label matcher when the query is PromQL.
    const intentHelpersTarget = computed(() =>
      !alertForm.isAnomalyMode.value && alertForm.formData.value.query_condition?.type === "promql"
        ? sectionTargets.watchNote
        : sectionTargets.whereNote,
    );

    // Anomaly edits keep their own header trail and save path.
    const isEditingAlert = computed(
      () => alertForm.beingUpdated.value && !alertForm.isAnomalyMode.value,
    );
    const editAlertId = computed(() =>
      String(
        alertForm.formData.value?.id ?? props.modelValue?.id ?? props.modelValue?.alert_id ?? "",
      ),
    );
    const editFolderId = computed(() => {
      const id = alertForm.activeFolderId.value;
      return (Array.isArray(id) ? id[0] : id) || undefined;
    });
    // The server decides on the saved value, so an unsaved switch does not change what attaching does.
    const autoResolveCreatesIncident = computed(() =>
      isEditingAlert.value
        ? props.modelValue?.creates_incident === true
        : incidentsEnabled.value && alertForm.formData.value.creates_incident === true,
    );
    // Switching the measure off drops the aggregation from the payload, so the switch is tracked with the values.
    const trackedValues = computed(() => ({
      ...alertForm.formData.value,
      [AGGREGATION_ENABLED_FIELD]: alertForm.isAggregationEnabled.value,
    }));
    const unsaved = useAlertUnsavedChanges({
      values: trackedValues,
      enabled: () => isEditingAlert.value,
      ready: alertForm.formReady,
    });
    const readVersion = async () => {
      const res = await alertsService.get_by_alert_id(
        store.state.selectedOrganization.identifier,
        editAlertId.value,
        editFolderId.value,
      );
      return editVersionOf(res.data);
    };
    // False when someone else saved since this form opened: taking the new version would hide that from Save.
    let openedIsLatest = false;
    const onEnabledSaving = async () => {
      openedIsLatest = await readVersion().then(
        (version) => version === alertForm.editVersion.value,
        () => false,
      );
    };
    // When the header last turned the alert on, in seconds; its checks are due only from then.
    const resumedAt = ref(0);
    // The enable write moves the alert's version but sends no ETag; without a re-read the next Save conflicts.
    const onEnabledSaved = async (enabled: boolean) => {
      alertForm.setF("enabled", enabled);
      unsaved.acceptSaved("enabled", enabled);
      if (enabled) resumedAt.value = Math.floor(Date.now() / 1000);
      if (!openedIsLatest) return;
      try {
        alertForm.editVersion.value = await readVersion();
      } catch {
        // A failed read keeps the old version; Save then offers the conflict reload.
      }
    };
    const editHeader = useAlertEditHeader({
      alertId: () => (isEditingAlert.value ? editAlertId.value : ""),
      name: () => String(unsaved.baseline.value?.name ?? alertForm.formData.value?.name ?? ""),
      folderId: () => editFolderId.value,
      onEnabledSaving,
      onEnabledSaved,
    });
    const discardChanges = async () => {
      const saved = unsaved.baseline.value;
      if (!saved) return;
      const { [AGGREGATION_ENABLED_FIELD]: aggregationEnabled, ...base } = saved;
      const current = alertForm.formData.value;
      const streamChanged =
        current.stream_type !== base.stream_type || current.stream_name !== base.stream_name;
      alertForm.resetForm(cloneDeep(base));
      // The check's answer was about the query just dropped.
      alertForm.sqlQueryErrorMsg.value = "";
      alertForm.sqlErrorRanges.value = [];
      alertForm.isAggregationEnabled.value = aggregationEnabled === true;
      // The restored form matches the saved alert, so no stored draft should offer the edits back.
      alertEditorDraft.draft.discard();
      // Steps hold local copies of what they first read, so they remount on the restored values.
      alertEditorDraft.formKey.value += 1;
      // A starter left half filled, or the limit it held, belongs to the edits just dropped.
      pendingIntent.value = null;
      held = {};
      savedStarterRead.value = false;
      if (streamChanged && base.stream_name) {
        await alertForm.updateStreamFields(String(base.stream_name));
      }
      await nextTick();
      readSavedStarter();
    };

    const submitAttempted = alertForm.form.useStore((s) => s.submissionAttempts > 0);
    // A chosen intent whose sentence still has an empty filter or measure: nothing is written or previewed.
    const pendingIntent = ref<IntentId | null>(null);
    // A chip still waiting for a choice, or PromQL the preview rejects, would save a different query.
    const queryHeld = computed(() => {
      const fd = alertForm.formData.value;
      // The form still holds what came before while the sentence has an empty slot, on any alert type.
      if (pendingIntent.value || (appliedIntent.value && intentStartRef.value?.needsChoice))
        return true;
      if (fd?.is_real_time !== "false") return false;
      return (
        fd.query_condition?.type === "promql" &&
        alertForm.previewAlertRef.value?.queryFailed === true
      );
    });
    const querySaveProblem = computed(() => {
      const fd = alertForm.formData.value;
      if (queryHeld.value) return true;
      if (fd?.is_real_time !== "false") return false;
      const qc = fd.query_condition ?? {};
      if (qc.type === "sql")
        return !String(qc.sql ?? "").trim() || !!alertForm.sqlQueryErrorMsg.value?.trim();
      if (qc.type === "promql") return !String(qc.promql ?? "").trim();
      return false;
    });
    const sqlCheckFailed = computed(() => {
      const fd = alertForm.formData.value;
      return (
        fd?.is_real_time === "false" &&
        fd.query_condition?.type === "sql" &&
        !!String(fd.query_condition.sql ?? "").trim() &&
        !!alertForm.sqlQueryErrorMsg.value?.trim()
      );
    });
    // Same gate as the incident switch in AlertSettings: a prefilled flag elsewhere opens nothing.
    const incidentsEnabled = computed(
      () =>
        (config.isEnterprise === "true" || config.isCloud === "true") &&
        store.state.zoConfig?.incidents_enabled === true,
    );
    const {
      errorCounts,
      defaults: saveDefaults,
      groupedCondition,
    } = useAlertFormSections({
      // The server's SQL check is not a schema rule, so a failed one is counted here.
      extraErrors: computed(() => ({
        watch: submitAttempted.value && sqlCheckFailed.value ? 1 : 0,
      })),
      fieldMeta: alertForm.visibleFieldMeta,
      formData: alertForm.formData,
      destinationObjects: computed(() => props.destinations as AlertDestinationObjects),
      anomalyConfig: alertForm.anomalyConfig,
      isAggregationEnabled: alertForm.isAggregationEnabled,
      queryFailed: computed(
        () => sqlCheckFailed.value || alertForm.previewAlertRef.value?.queryFailed === true,
      ),
      t: alertForm.t,
    });

    // The header's name is in no section, but Save and the tab dot still count it.
    const nameFieldError = shownFieldError(alertForm.form, "name");
    const issueCount = computed(
      () =>
        Object.values(errorCounts.value).reduce((sum, count) => sum + count, 0) +
        (nameFieldError.value ? 1 : 0),
    );
    const saveLabel = computed(() => {
      if (issueCount.value > 0) {
        return alertForm.t(
          "alerts.form.save.fixIssues",
          { count: issueCount.value },
          issueCount.value,
        );
      }
      if (alertForm.isAnomalyMode.value && !alertForm.anomalyEditMode.value) {
        return alertForm.t("alerts.saveAndTrain");
      }
      return isEditingAlert.value
        ? alertForm.t("alerts.editMode.saveChanges")
        : alertForm.t("alerts.save");
    });
    // A composite with too few alerts is fixed in section 1, where its alerts are picked.
    const heldInWatch = () =>
      isCompositeMode.value && (alertForm.formData.value.children?.length ?? 0) < 2;
    const compositeNeedsChildren = computed(
      () => isCompositeMode.value && compositeValidation.value?.valid !== true,
    );
    // Save holds while the check runs, but only a reported failure is named as one.
    const compositeReportedInvalid = computed(
      () => isCompositeMode.value && compositeValidation.value?.valid === false,
    );
    // Names beside Save the sections it will not save yet; the link goes where the first fix is.
    const issueSections = computed(() => {
      const titles = ALERT_SECTIONS.filter(({ id }) => errorCounts.value[id] > 0).map(
        ({ titleKey }) => alertForm.t(titleKey),
      );
      if (nameFieldError.value) titles.unshift(alertForm.t("alerts.sections.details.name"));
      return titles.length
        ? raw(new Intl.ListFormat(getIntlLocale(), { type: "conjunction" }).format(titles))
        : "";
    });
    const goToSaveReason = () => {
      if (issueCount.value > 0) alertForm.focusOnFirstError();
      else goToSection(querySaveProblem.value || heldInWatch() ? "watch" : "condition");
    };

    // A real-time alert has no window to count, so the preview offers no verdict to restate.
    const railVerdict = computed<{
      text: string;
      tone: "fires" | "quiet" | "note" | "warn";
    } | null>(() => {
      const status = activeEvaluationStatus.value;
      const fd = alertForm.formData.value;
      if (alertForm.isAnomalyMode.value || !fd.stream_name || pendingIntent.value) return null;
      if (fd.is_real_time === "true") {
        // Every matching event fires, so with no filter every event in the stream does.
        const hasFilter = countCompleteConditions(fd.query_condition?.conditions) > 0;
        return {
          text: previewVerdictSentence(
            status ?? { wouldTrigger: true, reason: "" },
            fd,
            alertForm.t,
            {
              hasFilter,
            },
          ),
          tone: status?.count !== undefined && !hasFilter ? "warn" : "note",
        };
      }
      // The save check is stricter than the preview run, so its error also leaves nothing to judge.
      if (!status || fd.is_real_time !== "false" || sqlCheckFailed.value) return null;
      if (status.note) return { text: status.reason, tone: status.note };
      // Before step 2 the threshold is the form's starter, so the rail states the value, not a verdict.
      const undecided =
        !isEditingAlert.value &&
        !visitedSections.value.has("condition") &&
        activeSection.value !== "condition" &&
        !sentenceThreshold.value;
      if (undecided && (status.grouped || fd.query_condition?.type === "promql")) return null;
      // An empty value threshold leaves nothing to judge; a measured value still helps pick one.
      const noThreshold = alertForm.valueThresholdMissing.value;
      if (noThreshold && status.value === undefined) return null;
      return {
        text: previewVerdictSentence(status, fd, alertForm.t, {
          countsEvents:
            fd.query_condition?.type === "custom" && !alertForm.isAggregationEnabled.value,
          undecided,
        }),
        tone: noThreshold || undecided ? "note" : status.wouldTrigger ? "fires" : "quiet",
      };
    });

    // Red when the threshold that fires is one the form filled in, not one the user chose.
    const firesOnSave = computed<"untouched" | "set" | null>(() => {
      if (isEditingAlert.value || railVerdict.value?.tone !== "fires") return null;
      if (alertForm.valueThresholdMissing.value) return null;
      return alertForm.valueThresholdUntouched.value ? "untouched" : "set";
    });
    // Anomaly detection with its alerting off never notifies, so it is not told that nobody hears.
    const nobodyTold = computed(() => {
      if (alertForm.isAnomalyMode.value) {
        const anomaly = alertForm.anomalyConfig.value ?? {};
        return !!anomaly.alert_enabled && !anomaly.alert_destination_ids?.length;
      }
      return !reachesSomeone(alertForm.formData.value ?? {}, store.state.zoConfig);
    });

    const tierContext = computed(() =>
      alertTierContext({
        isRealTime: String(alertForm.formData.value.is_real_time),
        queryType: alertForm.formData.value.query_condition?.type,
        incidentsEnabled: incidentsEnabled.value,
        oncallEnabled: store.state.zoConfig?.oncall_enabled === true,
        suppressRepeatsEnabled: config.isEnterprise === "true" || config.isCloud === "true",
      }),
    );
    const tierValues = () => ({
      form: alertForm.formData.value,
      anomaly: alertForm.isAnomalyMode.value ? alertForm.anomalyConfig.value : null,
    });
    const tierAvailable = (id: AlertSettingId) =>
      tierAppliesIn(id, tierContext.value, tierValues());
    const tierIsSet = (id: AlertSettingId) => tierIsSetIn(id, tierValues());
    const tiers = useAlertSettingTiers({ available: tierAvailable, isSet: tierIsSet });
    // Each section's Optional Settings group: the settings it holds, folded until one is used.
    const optionalItems = computed(() => {
      const condition = OPTIONAL_CONDITION_ITEMS.filter((id) => tierAvailable(id));
      return { condition, notify: OPTIONAL_NOTIFY_ITEMS.filter((id) => tierAvailable(id)) };
    });
    const optionalSummary = (section: "condition" | "notify"): I18nText => {
      const items = optionalItems.value[section];
      const names = items.map((id) => alertForm.t(OPTIONAL_ITEM_NAMES[id]));
      const set = items.filter((id) => tierIsSet(id)).length;
      if (set) names.unshift(alertForm.t("alerts.sections.optional.setCount", { count: set }));
      return raw(names.join(" · "));
    };
    const openOptional = (section: AlertSectionId) => {
      if (!tiers.isExpanded(section)) tiers.toggle(section);
    };
    // A setting in use opens its group, as does a Save with errors in the section.
    for (const section of ["condition", "notify"] as const) {
      watch(
        () =>
          optionalItems.value[section].some((id) => tiers.isRevealed(id)) ||
          (submitAttempted.value && (errorCounts.value[section] ?? 0) > 0),
        (open) => open && openOptional(section),
        { immediate: true },
      );
    }
    // A jump can land on a control in a folded group: open it before the jump measures or focuses it.
    const openOptionalAround = (el: HTMLElement) => {
      const body = el.closest<HTMLElement>("[data-optional-group-body]");
      const section = body?.dataset.optionalGroupBody;
      if (!body || (section !== "condition" && section !== "notify")) return;
      openOptional(section);
      body.style.removeProperty("display");
    };
    // Condition rows read the query, so on a new alert they wait for a stream, as section 2 does.
    const advancedShows = (group: AdvancedGroupId) =>
      tiers.advancedRows(group).length > 0 &&
      !(group === "condition" && sectionLockedText("condition"));
    provide(ALERT_SETTING_TIERS_KEY, tiers);

    const settingFind = useAlertSettingFind({
      tiers,
      goToSection,
      showTab: (tab) => (formTab.value = tab),
      reveal: (el) => {
        if (formTab.value === "advanced") return el.scrollIntoView({ block: "center" });
        openOptionalAround(el);
        sectionScrollRef.value?.revealElement(el);
      },
    });

    // Only the 24 h check writes this; null until it has a finished result.
    const backtestSignal = ref<BacktestSignal | null>(null);
    provide(ALERT_BACKTEST_SIGNAL_KEY, backtestSignal);

    const { detectPrebuiltType } = usePrebuiltDestinations();
    const resolvingDestinations = computed(() =>
      (alertForm.formData.value.destinations ?? []).filter((name: string) => {
        const destination = (props.destinations as { name?: string }[]).find(
          (d) => d?.name === name,
        );
        const platform = destination ? detectPrebuiltType(destination as any) : null;
        return (RESOLVING_PLATFORMS as readonly string[]).includes(platform ?? "");
      }),
    );
    const suggestionContext = computed<SuggestionContext>(() => {
      const fd = alertForm.formData.value;
      return {
        shape: tierContext.value.shape,
        kind: tierContext.value.kind,
        promql: String(fd.query_condition?.promql ?? ""),
        ruleMode: fd.query_condition?.promql_rule_mode === true,
        backtest: backtestSignal.value,
        resolvingDestinations: resolvingDestinations.value,
        createsIncident: fd.creates_incident === true,
        oncallSet: tierIsSet("oncall"),
        available: tierAvailable,
        isSet: tierIsSet,
      };
    });
    const suggestions = useAlertSuggestions({
      context: suggestionContext,
      scope: () => ({
        user: store.state.userInfo?.email ?? "",
        org: store.state.selectedOrganization?.identifier ?? "",
        alertId: isEditingAlert.value && editAlertId.value ? editAlertId.value : null,
      }),
      tiers,
      t: alertForm.t,
      focus: (id) => settingFind.select(id),
    });
    provide(ALERT_SUGGESTIONS_KEY, suggestions);

    provide(ALERT_FORM_CONTEXT_KEY, {
      goToSection,
      reveal: (el: HTMLElement) => sectionScrollRef.value?.revealElement(el),
      openSetting: settingFind.select,
      conditionNote: ref(null),
      thresholdGuide: shallowRef(null),
      conditionWaits,
      previewStatus: activeEvaluationStatus,
    });

    // An enabled alert checking at least daily should have recent checks; none is then a problem.
    const recentChecksExpectedEvery = computed(() => {
      // The checks listed ran on the saved schedule, not on one still being edited.
      const fd: any = unsaved.baseline.value ?? alertForm.formData.value;
      const every = Number(fd.trigger_condition?.frequency);
      return fd.enabled !== false &&
        fd.is_real_time === "false" &&
        fd.trigger_condition?.frequency_type !== "cron" &&
        every > 0 &&
        every <= 1440
        ? every
        : undefined;
    });

    const recentChecksSince = computed(
      () => Math.max(Number(props.modelValue?.updated_at) || 0, resumedAt.value) || undefined,
    );

    // Real-time alerts skip section 2, so their preview stays in the rail.
    const railInCondition = computed(
      () =>
        !lgUp.value &&
        !!sectionTargets.narrowPreview &&
        alertForm.formData.value.is_real_time !== "true",
    );
    const conditionHelp = computed(() => {
      if (isCompositeMode.value) return alertForm.t("alerts.sections.condition.helpComposite");
      if (alertForm.isAnomalyMode.value)
        return alertForm.t("alerts.sections.condition.helpAnomaly");
      return alertForm.t("alerts.sections.condition.help");
    });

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
    const folderAlerts = useServerQuery(
      computed(() => ({
        ...alertsListQuery(
          store.state.selectedOrganization.identifier,
          String(alertForm.activeFolderId.value ?? "default"),
        ),
        enabled: !alertForm.beingUpdated.value && !alertForm.anomalyEditMode.value,
      })),
    );
    const takenAlertNames = computed(
      () =>
        new Set<string>(
          (folderAlerts.data.value ?? []).map((a: { name?: string }) => a.name ?? ""),
        ),
    );
    // Offered only once the user reaches the name (or saves), so the name never renames itself mid-form.
    const nameDue = ref(false);
    // A starter's name says what it watches, read from the form so step 2's changes reach it.
    const intentState = useIntentState(alertForm.form);
    const intentName = computed(() => {
      const intent = intentState.intent;
      const data = alertForm.formData.value;
      if (!intent || !data.stream_name) return "";
      const read = (path: string) => get(data, path);
      const slots = { ...intentState.slots, ...slotsFromForm(intent, read, intentState.slots) };
      const metrics = data.stream_type === "metrics";
      const d = describeIntent(intent, slots, { stream: data.stream_name, metrics });
      return intentAlertName(d, data.stream_type);
    });
    const alertNameSuggestion = computed(() =>
      unusedAlertName(
        suggestedAlertName(buildAlertAutoName(alertForm.formData.value, alertForm.t), {
          due: nameDue.value,
          fromLibrary: intentName.value,
        }),
        takenAlertNames.value,
      ),
    );
    const alertAutoName = useAutoName({
      suggestion: alertNameSuggestion,
      currentValue: () => (alertForm.formData.value?.name ?? "") as string,
      apply: (name: string) => alertForm.setF("name", name),
      enabled: () => !alertForm.beingUpdated.value && !alertForm.anomalyEditMode.value,
    });
    const showNameError = async () => {
      if (alertForm.beingUpdated.value || alertForm.anomalyEditMode.value) return;
      if (!String(alertForm.form.state.values.name ?? "").trim()) return;
      await alertForm.form.validateField("name", "change");
      revealFieldErrors(alertForm.form, ["name"]);
    };
    watch(activeSection, (now) => {
      if (now === "notify") void showNameError();
    });

    // Saving a nameless alert names it from what it watches instead of stopping on the name.
    const saveAlert = async () => {
      nameDue.value = true;
      await nextTick();
      if (!String(alertForm.form.state.values.name ?? "").trim()) alertAutoName.resetToAuto();
      await alertForm.handleSave();
    };
    const onHeaderNameInput = (name: string) => {
      alertForm.setF("name", name);
      alertAutoName.markManual();
    };
    // The header has no field of its own to leave, so committing it shows the name's error.
    const onHeaderNameCommit = () => {
      alertAutoName.onCommit(alertForm.formData.value?.name ?? "");
      revealFieldErrors(alertForm.form, ["name"]);
      void showNameError();
    };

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

    // The org's alerts (the dependency view's cached read), for which streams other alerts watch; an edit cannot change its stream.
    const alertRows = useServerQuery(() => ({
      ...alertDependenciesQuery(store.state.selectedOrganization?.identifier ?? ""),
      enabled: !!store.state.selectedOrganization?.identifier && !isEditing.value,
    }));
    // Freshness is judged when the type's list lands, from the stats each row already carries.
    const streamPickerOptions = computed(() =>
      streamOptions(alertForm.schemaList.value as any[], {
        t: alertForm.t,
        nowUs: Date.now() * 1000,
        suggested: suggestedStreams(
          {
            searched: {
              streams: recentStreams(
                store.state.selectedOrganization?.identifier ?? "",
                alertForm.formData.value.stream_type,
              ),
              streamType: alertForm.formData.value.stream_type,
            },
            alertCounts: alertCountsByStream(
              alertRows.data.value ?? [],
              alertForm.formData.value.stream_type,
              String([alertForm.activeFolderId.value as string | string[]].flat()[0] || "default"),
            ),
          },
          alertForm.t,
        ),
        activeNow: (name: string) =>
          recentActivity(
            {
              org: store.state.selectedOrganization?.identifier ?? "",
              streamType: alertForm.formData.value.stream_type,
            },
            name,
          ),
      }),
    );
    const onMetricLabelInsert = ({ label, value }: { label: string; value?: string }) => {
      // The sentence cannot name a label added by hand, so the query is the user's from here.
      if (appliedIntent.value) {
        releaseIntent();
        builtByHand.value = true;
      }
      const condition = alertForm.formData.value.query_condition;
      const current = condition.type === "promql" ? (condition.promql ?? "") : "";
      if (condition.type !== "promql") alertForm.updateTab("promql");
      alertForm.updatePromqlQuery(
        insertLabelIntoPromql(current, alertForm.formData.value.stream_name, label, value),
      );
    };

    // ── Intent start (section 1): a chip or a ready-made card fills sections 2–4, nothing is saved ──
    const showsIntentStart = computed(
      () =>
        (!isEditing.value || savedStarterRead.value) &&
        !isCompositeMode.value &&
        !!alertForm.formData.value.stream_name &&
        !alertForm.isLoadingPrefill.value,
    );
    // An edit's saved query was matched to a starter, or found to be one only the builder or an editor shows.
    const savedStarterRead = ref(false);
    const appliedIntent = ref<{ fill: IntentFill; label: I18nText } | null>(null);
    // Build It Myself was pressed, so the default count no longer reads as the Count events chip.
    const builtByHand = ref(false);
    // A form that arrives with a filter (Logs, a library alert) opens in the builder, which shows every condition.
    const carriesFilter = (g: any): boolean =>
      !!g?.conditions?.some((c: any) => (c?.conditions ? carriesFilter(c) : true));
    let filterChecked = false;
    watch(
      showsIntentStart,
      (shown) => {
        if (!shown || filterChecked || isEditing.value) return;
        filterChecked = true;
        if (carriesFilter(alertForm.formData.value.query_condition?.conditions))
          builtByHand.value = true;
      },
      { immediate: true },
    );
    // The form's default condition, a plain count of matching events.
    const plainCount = computed(() => {
      const fd = alertForm.formData.value;
      return (
        fd.is_real_time === "false" &&
        fd.query_condition?.type === "custom" &&
        !alertForm.isAggregationEnabled.value
      );
    });
    const pickedMetric = computed(() =>
      (alertForm.schemaList.value as MetricStreamInfo[]).find(
        (s) => s.name === alertForm.formData.value.stream_name,
      ),
    );
    const readsAsRate = computed(
      () => !!pickedMetric.value?.metrics_meta?.metric_type && isCounterLike(pickedMetric.value),
    );
    const isBucketMetric = computed(() =>
      (alertForm.originalStreamFields.value as { value: string }[]).some(
        (f) => f.value === BUCKET_LABEL,
      ),
    );
    // A new metric alert opens on the metric's average, or its rate for a counter: what "above a value" writes.
    const readsMetricDefault = computed(() => {
      const fd = alertForm.formData.value;
      const qc = fd.query_condition;
      if (fd.is_real_time !== "false" || carriesFilter(qc?.conditions)) return false;
      // An average of a histogram's buckets means nothing, so those open in the builder.
      if (isBucketMetric.value) return false;
      const counter = readsAsRate.value;
      if (qc?.type === "promql") {
        const query = String(qc.promql ?? "");
        return (
          counter &&
          query.startsWith(`rate(${fd.stream_name}[`) &&
          promqlAgg(query, "metricAbove") === RATE_FN
        );
      }
      return (
        !counter &&
        qc?.type === "custom" &&
        alertForm.isAggregationEnabled.value &&
        qc.aggregation?.function === "avg" &&
        !qc.aggregation.group_by?.some(Boolean)
      );
    });
    const defaultAnomalyIntent = computed<IntentId | null>(() => {
      const config = alertForm.anomalyConfig.value;
      if (config.query_mode !== "filters") return null;
      if (alertForm.formData.value.stream_type !== "metrics")
        return config.detection_function === "count" ? "unusualVolume" : null;
      return config.detection_function === "avg" && config.detection_function_field === "value"
        ? "unusualChange"
        : null;
    });
    // Before any pick, the type's default condition reads as its chip and sentence; nothing is written.
    const defaultIntent = computed<IntentId | null>(() => {
      if (appliedIntent.value || pendingIntent.value || builtByHand.value || isEditing.value)
        return null;
      const fd = alertForm.formData.value;
      if (alertForm.isAnomalyMode.value) return defaultAnomalyIntent.value;
      if (fd.stream_type === "metrics") return readsMetricDefault.value ? "metricAbove" : null;
      if (plainCount.value) return "countWhere";
      const eachEvent =
        fd.is_real_time === "true" &&
        !alertForm.isAggregationEnabled.value &&
        !carriesFilter(fd.query_condition?.conditions);
      return eachEvent ? "anyEvent" : null;
    });
    // A starter only describes the form while the Alert Type is the one it runs as.
    const currentIntent = computed(() => {
      const applied = appliedIntent.value;
      const fd = alertForm.formData.value;
      if (applied?.fill.howItChecks !== String(fd.is_real_time)) return null;
      // A saved alert can change outside the sentence (its JSON, a restored draft), which then must not hide it.
      const query = { query: fd.query_condition, aggregated: alertForm.isAggregationEnabled.value };
      return isEditing.value && !holdsFill(applied.fill, query) ? null : applied;
    });
    const intentActive = computed<IntentId | null>(
      () => currentIntent.value?.fill.intent ?? pendingIntent.value ?? defaultIntent.value,
    );
    // A chip's picks read as its sentence while the form is still the query it wrote; anything else uses the rows.
    const showsSentence = computed(() => {
      const fd = alertForm.formData.value;
      if (!showsIntentStart.value || alertForm.isAnomalyMode.value) return false;
      if (pendingIntent.value || defaultIntent.value) return true;
      const fill = currentIntent.value?.fill;
      return !!fill && fd.query_condition?.type === fill.values["query_condition.type"];
    });

    const showSql = ref(false);
    // A realtime alert checks each event as it arrives and runs no SQL; without a stream there is none yet.
    const showsSqlPeek = computed(
      () =>
        !!alertForm.formData.value.stream_name &&
        alertForm.formData.value.is_real_time !== "true" &&
        !alertForm.isAnomalyMode.value &&
        !isCompositeMode.value &&
        (alertForm.formData.value.query_condition?.type || "custom") === "custom",
    );
    // The sentence view ends in the defaults line, so the toggle joins it there.
    const sqlToggleInline = computed(
      () =>
        showsSqlPeek.value &&
        showsSentence.value &&
        !!intentActive.value &&
        intentActive.value !== "unusualVolume" &&
        intentActive.value !== "unusualChange",
    );
    const sqlPeekReady = computed(
      () => !!alertForm.formData.value.stream_name && !!alertForm.previewQuery.value,
    );
    const editAsSql = () => {
      // The query is the user's from here, so no starter describes it; its filters stay for the Filters tab.
      releaseIntent();
      builtByHand.value = true;
      alertForm.updateTab("sql");
      showSql.value = false;
    };

    // Sections 2 and 3 open once a stream is picked; an edit, or a Save that shows every error, never locks them.
    const sectionLockedText = (id: AlertSectionId): I18nText | undefined => {
      if (id === "watch" || isEditing.value || submitAttempted.value || isCompositeMode.value) {
        return undefined;
      }
      if (String(alertForm.formData.value.stream_name ?? "").trim()) return undefined;
      return id === "condition"
        ? alertForm.t("alerts.sections.locked.condition")
        : alertForm.t("alerts.sections.locked.notify");
    };
    const sectionErrorText = (id: AlertSectionId): I18nText | undefined => {
      const count = errorCounts.value[id] ?? 0;
      return count > 0 ? alertForm.t("alerts.sections.needsFix", { count }, count) : undefined;
    };
    let intentBaseline: any = null;
    let baselineAggregated = false;
    // What each starter left behind, so picking the same one again keeps the limit already typed.
    let held: Partial<Record<IntentId, { fill: IntentFill; form: any }>> = {};
    const holdApplied = () => {
      const fill = appliedIntent.value?.fill;
      if (fill) held[fill.intent] = { fill, form: cloneDeep(alertForm.formData.value) };
    };
    // A limit typed while the sentence waits for a choice replaces the one held from before.
    const onSentenceThreshold = () => {
      sentenceThreshold.value = true;
      const left = pendingIntent.value ? held[pendingIntent.value] : undefined;
      const to = thresholdPaths(left?.fill);
      if (!left || !to) return;
      const from = plainCount.value
        ? { operator: "trigger_condition.operator", value: "trigger_condition.threshold" }
        : to;
      set(left.form, to.operator, get(alertForm.formData.value, from.operator));
      set(left.form, to.value, get(alertForm.formData.value, from.value));
    };
    // The comparison's query as its starter wrote it, which follows the stream until the user edits it.
    let starterSql: string | null = null;
    const intentPaths = new Set<string>();
    const syncMeasure = () =>
      (
        alertForm.step2Ref.value as { syncMeasureFromForm?: () => void } | null
      )?.syncMeasureFromForm?.();

    // Undoes only what the last intent wrote, so edits elsewhere in the form stay.
    const restoreIntent = () => {
      pendingIntent.value = null;
      if (!intentBaseline || !appliedIntent.value) return;
      // Writing a field inside an object already put back as null would make a half-empty object of it.
      const paths = [...intentPaths];
      paths
        .filter((path) => !paths.some((parent) => path.startsWith(`${parent}.`)))
        .forEach((path) => alertForm.setF(path, cloneDeep(get(intentBaseline, path))));
      intentPaths.clear();
      alertForm.isAggregationEnabled.value = baselineAggregated;
      appliedIntent.value = null;
      // The ready-made query's check result belongs to it, not to the restored builder.
      alertForm.sqlQueryErrorMsg.value = "";
      void nextTick(() => {
        syncMeasure();
        alertForm.previewAlertRef.value?.refreshData?.();
      });
    };
    // Lets go of the starter and keeps what it wrote.
    const releaseIntent = () => {
      pendingIntent.value = null;
      appliedIntent.value = null;
      held = {};
      intentPaths.clear();
    };
    const holdBaseline = () => {
      if (appliedIntent.value) return;
      intentBaseline = cloneDeep(alertForm.formData.value);
      baselineAggregated = alertForm.isAggregationEnabled.value;
    };

    const applyIntent = async ({ fill, label }: { fill: IntentFill; label: I18nText }) => {
      // Before any fill, the default starter's threshold is already on screen, so it carries like a fill's.
      const before = alertForm.formData.value.query_condition;
      const plainBefore =
        (fill.intent === "countWhere" && plainCount.value) || fill.intent === defaultIntent.value
          ? {
              ...fill,
              values: {
                "query_condition.type": before?.type,
                "query_condition.aggregation": alertForm.isAggregationEnabled.value
                  ? before?.aggregation
                  : null,
              },
            }
          : null;
      holdApplied();
      const previous =
        held[fill.intent] ?? (plainBefore && { fill: plainBefore, form: alertForm.formData.value });
      const carried = carriedThreshold(previous?.fill, fill, (path) => get(previous?.form, path));
      // Per-group alerts fire on any breaching group, so the server accepts only an "at least 1" gate.
      const perGroup =
        (fill.values["query_condition.aggregation"] as { multi_alert?: boolean } | null)
          ?.multi_alert || fill.values["query_condition.promql_multi_alert"];
      const isPromql = (from?: IntentFill | null) =>
        from?.values["query_condition.type"] === "promql";
      // An ungrouped PromQL fill writes no series limit, so the one the user typed has to outlive a new fill.
      const gate = perGroup
        ? { "trigger_condition.operator": ">=", "trigger_condition.threshold": 1 }
        : previous?.fill.intent === fill.intent && isPromql(previous.fill) && isPromql(fill)
          ? {
              "trigger_condition.operator": get(previous.form, "trigger_condition.operator"),
              "trigger_condition.threshold": get(previous.form, "trigger_condition.threshold"),
            }
          : {};
      holdBaseline();
      restoreIntent();
      builtByHand.value = false;
      if (String(alertForm.formData.value.is_real_time) !== fill.howItChecks) {
        intentPaths.add("is_real_time");
        intentPaths.add("query_condition.type");
        onAlertTypeChange(fill.howItChecks);
      }
      // Step 2 pins these for a measure, so they are put back even when no fill wrote them.
      intentPaths.add("trigger_condition.operator");
      intentPaths.add("trigger_condition.threshold");
      Object.entries({ ...fill.values, ...gate, ...carried }).forEach(([path, value]) => {
        intentPaths.add(path);
        alertForm.setF(path, cloneDeep(value));
      });
      // A new object, so the anomaly step's own form re-seeds from it instead of writing its old values back.
      if (fill.anomaly)
        alertForm.anomalyConfig.value = { ...alertForm.anomalyConfig.value, ...fill.anomaly };
      if (fill.vrl) alertForm.showVrlFunction.value = true;
      // SQL and PromQL leave the builder's measure in the form, so its switch stays with it for the Filters tab.
      if (fill.values["query_condition.type"] === "custom")
        alertForm.isAggregationEnabled.value = fill.aggregation;
      if (fill.values["query_condition.type"] === "sql")
        starterSql = String(fill.values["query_condition.sql"]);
      // Set before the tick: a re-render without the intent unmounts step 1's rows and drops the
      // field being typed in (its value and focus).
      appliedIntent.value = { fill, label };
      await nextTick();
      syncMeasure();
    };

    const onIntentPending = async ({ intent }: { intent: IntentId }) => {
      // A repeat keeps the sentence mounted, with any dropdown the user has open in it.
      if (pendingIntent.value === intent) return;
      holdApplied();
      restoreIntent();
      builtByHand.value = false;
      const check = intentCheck(intent);
      if (String(alertForm.formData.value.is_real_time) !== check) onAlertTypeChange(check);
      await nextTick();
      pendingIntent.value = intent;
    };
    const intentStartRef = ref<{
      choose: (id: IntentId, restored?: boolean) => Promise<void>;
      loadingText: I18nText | null;
      fieldsFailedText: I18nText | null;
      needsChoice: boolean;
    } | null>(null);
    // Each event and Count events watch the same filter, so a new Alert Type moves the pick to its own starter.
    const onAlertTypePick = async (value: unknown) => {
      const from = appliedIntent.value?.fill.intent ?? null;
      const fromRealtime = alertForm.formData.value.is_real_time === "true";
      if (pendingIntent.value && intentCheck(pendingIntent.value) !== value)
        pendingIntent.value = null;
      onAlertTypeChange(value);
      const next: IntentId | null =
        value === "true"
          ? "anyEvent"
          : value === "false" && fromRealtime && from === "anyEvent"
            ? "countWhere"
            : null;
      if (!from || !next || alertForm.formData.value.stream_type === "metrics") return;
      await nextTick();
      await intentStartRef.value?.choose(next);
    };
    // Switching to SQL or PromQL answers the pending intent with a query of the user's own.
    // Only the type counts: step 2 re-syncs the restored builder after the tick, which is no answer.
    watch(
      [
        () => alertForm.formData.value.query_condition?.type,
        () => alertForm.anomalyConfig.value.query_mode,
      ],
      () => (pendingIntent.value = null),
    );

    // A look back edit in step 2 goes through the settings' handler, which also fills a missing timezone.
    const setLookBack = (minutes: number | "") =>
      (
        alertForm.step4Ref.value as { handlePeriodChange?: (value: unknown) => void } | null
      )?.handlePeriodChange?.(minutes);

    // The builder or editor sits in section 1, under the chips, so Build It Myself stays here.
    const startFromScratch = (promql?: string) => {
      // The query stays: the builder or the editor shows what the sentence did.
      releaseIntent();
      builtByHand.value = true;
      const queryConfig = alertForm.step2Ref.value as {
        updateTab?: (tab: "promql" | "custom") => void;
      } | null;
      const onPromql = alertForm.formData.value.query_condition?.type === "promql";
      // Write PromQL opens the editor on a starter query; Build It Myself goes back to the builder.
      if (promql !== undefined) {
        queryConfig?.updateTab?.("promql");
        if (!alertForm.formData.value.query_condition?.promql)
          alertForm.setF("query_condition.promql", promql);
      } else if (onPromql) queryConfig?.updateTab?.("custom");
      void nextTick(() => {
        const row = document.querySelector<HTMLElement>('[data-test="add-alert-watch-row-watch"]');
        if (row) sectionScrollRef.value?.revealElement(row);
      });
    };

    const openExistingAlert = (alert: AlreadySetUp) =>
      alertForm.router.push({
        name: "alertList",
        query: {
          alert_id: alert.alert_id,
          action: "update",
          name: alert.name,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });

    // A new stream or type starts the intents over; what an intent wrote stays as ordinary values.
    watch(
      () => `${alertForm.formData.value.stream_type}/${alertForm.formData.value.stream_name}`,
      () => {
        appliedIntent.value = null;
        pendingIntent.value = null;
        // The filters stay, and only the builder shows more than one of them.
        builtByHand.value =
          builtByHand.value && carriesFilter(alertForm.formData.value.query_condition?.conditions);
        sentenceThreshold.value = false;
        intentBaseline = null;
        held = {};
        intentPaths.clear();
        const { query_condition: qc, stream_name: stream } = alertForm.form.state.values;
        if (!starterSql || !stream || qc?.sql !== starterSql) return;
        starterSql = compareSqlOn(starterSql, String(stream));
        alertForm.setF("query_condition.sql", starterSql);
      },
    );
    // The chip the user pressed, while the form is still the query it wrote; a query of the user's own has none.
    const pressedIntent = (): IntentId | null => {
      if (pendingIntent.value) return pendingIntent.value;
      const fill = showsSentence.value ? currentIntent.value?.fill : undefined;
      const query = alertForm.formData.value.query_condition;
      return fill && holdsFill(fill, { query, aggregated: alertForm.isAggregationEnabled.value })
        ? fill.intent
        : null;
    };
    // Another stream picked in the list keeps the chip and fills it afresh; the watcher above drops the old picks.
    const onStreamPick = async (stream: unknown) => {
      const chip = pressedIntent();
      const byHand = builtByHand.value;
      const fields = alertForm.updateStreamFields(stream);
      const keepChip = async () => {
        await nextTick();
        if (!chip) {
          builtByHand.value = byHand || builtByHand.value;
          return;
        }
        // The fields decide the query, so the chip waits for them and stays waiting if they fail.
        await intentStartRef.value?.choose(chip, true);
      };
      await Promise.all([fields, keepChip()]);
    };
    // The chip says when this fails too, so nothing is left to report here.
    const reloadStreamFields = () =>
      alertForm.updateStreamFields(alertForm.formData.value.stream_name).catch(() => undefined);
    // Whether a metric is a counter or a histogram decides what its query reads as, so an edit waits for both lists.
    const savedQueryReady = computed(() => {
      const fd = alertForm.formData.value;
      if (!alertForm.beingUpdated.value || !fd.stream_name) return false;
      if (isCompositeMode.value || alertForm.isAnomalyMode.value || alertForm.anomalyEditMode.value)
        return false;
      return (
        fd.stream_type !== "metrics" ||
        (!!pickedMetric.value &&
          !alertForm.streamFieldsLoading.value &&
          alertForm.originalStreamFields.value.length > 0)
      );
    });
    // A saved alert opens on the starter that says all of it, else in the builder; nothing is written.
    const readSavedStarter = () => {
      if (!savedQueryReady.value || savedStarterRead.value) return;
      const fd = alertForm.formData.value;
      const starter = savedStarter({
        streamType: fd.stream_type,
        stream: fd.stream_name,
        realTime: fd.is_real_time === "true",
        aggregated: alertForm.isAggregationEnabled.value,
        periodMinutes: Number(fd.trigger_condition?.period) || 10,
        query: fd.query_condition,
        trigger: fd.trigger_condition,
        forecast: fd._ui?.forecast,
        counter: readsAsRate.value,
        bucket: isBucketMetric.value,
        histogram: histogramSiblings(
          fd.stream_name,
          (alertForm.schemaList.value as MetricStreamInfo[]).map((s) => s.name),
        ),
      });
      appliedIntent.value = null;
      if (starter) {
        for (const slot of Object.keys(intentState.slots))
          delete (intentState.slots as Record<string, unknown>)[slot];
        intentState.stream = `${fd.stream_type}/${fd.stream_name}`;
        Object.assign(intentState.slots, cloneDeep(starter.slots));
        holdBaseline();
        appliedIntent.value = { fill: starter.fill, label: raw("") };
      }
      savedStarterRead.value = true;
    };
    // After the stream watcher above, which lets go of any starter as the alert loads.
    watch(savedQueryReady, readSavedStarter, { flush: "post" });

    return {
      GROUP_HEADER_CLASS,
      STREAM_MENU: { minWidth: "min(28rem, calc(100vw - 2rem))" },
      streamRowSize,
      raw,
      prefillWarningText,
      siemDetectionId,
      openInSecurity,
      streamPickerOptions,
      onMetricLabelInsert,
      showsIntentStart,
      showsSentence,
      intentActive,
      currentIntent,
      defaultIntent,
      intentStartRef,
      plainCount,
      builtByHand,
      onSentenceThreshold,
      libraryMatchCount,
      pickedStreamStats,
      formatNumber,
      appliedIntent,
      pendingIntent,
      applyIntent,
      setLookBack,
      onIntentPending,
      onAlertTypePick,
      onStreamPick,
      reloadStreamFields,
      startFromScratch,
      openExistingAlert,
      ...alertForm,
      alertDraft: alertEditorDraft.draft,
      calibrationHandoff,
      calibrationBanner: calibrationHandoff.banner,
      draftFormKey: alertEditorDraft.formKey,
      cancelEditor,
      jsonDock,
      onStarterCreated,
      confirmLeave: () => alertEditorDraft.draft.confirmLeave(),
      alertAutoName,
      headerModeLabel,
      isAnomalyDetectionEnabled,
      anomalyNoticeBadge,
      anomalyNoticeTooltip,
      isAnomalyDataReadinessStatus,
      anomalyCanCheckDataNow,
      alertTypeOptions,
      alertTypeHelp,
      streamTypeOptions,
      showsLibraryLink,
      libraryOpen,
      libraryDetail,
      libraryPane,
      libraryNote,
      libraryScope,
      pickFromLibrary,
      showsBacktest,
      backtestQuery,
      issueCount,
      saveLabel,
      compositeReportedInvalid,
      issueSections,
      goToSaveReason,
      lgUp,
      sectionScrollRef,
      activeSection,
      isEditing,
      sectionLockedText,
      watchRows,
      showSql,
      showsSqlPeek,
      sqlToggleInline,
      sqlPeekReady,
      groupedCondition,
      editAsSql,
      intentHelpersTarget,
      sectionErrorText,
      formTab,
      formTabs,
      optionalItems,
      optionalSummary,
      advancedShows,
      advancedGroups: ["message", "condition", "organize"] as const,
      advancedGroupNames: ADVANCED_GROUP_NAMES,
      sectionTargets,
      setSectionTarget,
      saveDefaults,
      formSections,
      autoResolveSection,
      autoResolveEnabled,
      autoResolveCreatesIncident,
      NO_AUTORESOLVE: noAlertAutoResolvePending(),
      isEditingAlert,
      editAlertId,
      editFolderId,
      editHeader,
      unsavedChanges: unsaved.changes,
      discardChanges,
      railVerdict,
      firesOnSave,
      nobodyTold,
      RAIL_VERDICT_ICONS,
      tiers,
      recentChecksExpectedEvery,
      recentChecksSince,
      railInCondition,
      conditionHelp,
      saveAlert,
      nameFieldError,
      onHeaderNameInput,
      onHeaderNameCommit,
      anomalyLicenseLocked,
      activeFolderName,
      goBackToAlertsList,
      onStreamTypeChange,
      onAlertTypeChange,
      queryModeName,
      saveModeLead,
      saveModeInfo,
      saveModeNote,
      isCompositeMode,
      availableCompositeChildren,
      updateCompositeDraft,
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
      saveAwaitsCheck,
      handleSqlSchemaUpdated,
      previewValueRange,
      previewTestOpen,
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
.stream-type-select {
  position: relative;
}

.stream-type-select :deep([role="alert"]) {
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
