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
    :title="isEditingReport ? t('reports.update') : t('reports.add')"
    title-data-test="add-report-title"
    :back="{
      label: t('reports.header'),
      onClick: () => router.back(),
      dataTest: 'add-report-back-btn',
    }"
    bleed
  >
    <div
      data-test="add-report-section"
      class="create-report-page flex min-h-0 w-full flex-1 flex-col"
      :inert="isFetchingReport || undefined"
      :aria-busy="isFetchingReport ? 'true' : undefined"
    >
      <div class="bg-card-glass-bg flex min-h-0 flex-1 overflow-auto">
        <!-- The [style*=width] variant caps the fields' inline widths: max-width beats an inline width. -->
        <div
          ref="addAlertFormRef"
          class="my-3 w-256 px-4 max-md:max-w-full @max-4xl/page:max-w-full max-md:[&_[style*=width]]:max-w-full @max-4xl/page:[&_[style*=width]]:max-w-full"
        >
          <OForm :id="formId" :form="form" class="create-report-form">
            <div class="flex items-start gap-4 px-2 pt-3 max-md:flex-wrap @max-4xl/page:flex-wrap">
              <div data-test="add-report-name-input" class="o2-input max-md:w-full">
                <OFormInput
                  data-test="add-report-name-input"
                  name="name"
                  :label="t('alerts.name')"
                  required
                  color="input-border"
                  class="showLabelOnTop"
                  :readonly="isEditingReport"
                  :disabled="isEditingReport"
                  :help-text="t('reports.validation.resourceNameInvalid')"
                  tabindex="0"
                  style="width: 20.625rem"
                />
              </div>

              <div data-test="add-report-folder-select" class="o2-input" style="width: 15.625rem">
                <SelectFolderDropdown
                  :key="folderPickerKey"
                  :activeFolderId="selectedReportFolderId"
                  type="reports"
                  :disableDropdown="isEditingReport"
                  @folder-selected="(f: any) => (selectedReportFolderId = f.value)"
                />
              </div>
            </div>

            <div
              data-test="add-report-description-input"
              class="report-name-input o2-input px-2 pt-3"
            >
              <OFormInput
                data-test="add-report-description-input"
                name="description"
                :label="t('reports.description')"
                color="input-border"
                class="showLabelOnTop"
                tabindex="0"
                style="width: 37.5rem"
              />
            </div>

            <div class="flex items-center pt-4">
              <OFormSwitch
                data-test="report-cached-toggle-btn"
                name="isCachedReport"
                size="lg"
                :label="t('reports.cachedReport')"
              />
              <OIcon name="info-outline" class="ms-2 cursor-pointer" size="sm">
                <OTooltip side="right" align="center">
                  <template #content>{{ t("reports.cachedReportHint") }}</template>
                </OTooltip>
              </OIcon>
            </div>

            <OStepper v-model="step" orientation="vertical" animated navigable class="mt-3">
              <OStep
                data-test="add-report-select-dashboard-step"
                :name="1"
                :title="t('reports.selectDashboardStep')"
                icon="edit"
                :done="step > 1"
              >
                <!-- Dashboard field-array: one fixed row, iterated so the array
                     structure is preserved and controls bind by their
                     `dashboards[i].*` form name.
                     KEY must be the index (stable): a value-derived key
                     (folder + dashboard) would remount the row on folder/dashboard
                     change, wiping each field's TanStack error meta. -->
                <template v-for="(dashboard, index) in dashboardRows" :key="index">
                  <div :data-test="`add-report-dashboard-${index}`" class="my-2 flex flex-col px-2">
                    <div
                      v-if="dashboardsLocked"
                      class="text-text-secondary mb-2 flex items-center gap-1 text-xs"
                      data-test="add-report-dashboards-locked"
                    >
                      <OIcon name="lock" size="xs" class="lock-chip shrink-0" />
                      {{ dashboardsLockedReason }}
                    </div>
                    <!-- items-start (not items-center): keeps all selects
                         top-aligned when a validation error appears under one and
                         grows its cell taller. -->
                    <div
                      class="flex flex-wrap items-start justify-start gap-y-2 max-md:flex-col max-md:gap-2"
                    >
                      <div
                        data-test="add-report-folder-select"
                        class="o2-input me-2 min-w-62.5 pt-0 max-md:w-full! max-md:min-w-0"
                        style="width: 30%"
                      >
                        <OFormSelect
                          data-test="add-report-dashboard-folder-select"
                          :disabled="dashboardsLocked"
                          :name="`dashboards[${index}].folder`"
                          :options="folderOptions"
                          :label="t('reports.dashboardFolder')"
                          required
                          :loading="isFetchingFolders"
                          @update:model-value="(v: any) => onFolderSelection(v, index)"
                          class="min-w-62.5! max-md:min-w-0!"
                          style="width: 100% !important"
                        />
                      </div>
                      <div
                        data-test="add-report-dashboard-select"
                        class="o2-input me-2 min-w-62.5 pt-0 max-md:w-full! max-md:min-w-0"
                        style="width: 30%"
                      >
                        <OFormSelect
                          data-test="add-report-dashboard-name-select"
                          :disabled="dashboardsLocked"
                          :name="`dashboards[${index}].dashboard`"
                          :options="dashboardOptions"
                          :label="t('reports.dashboard')"
                          required
                          :loading="isFetchingDashboard || isFetchingFolders"
                          @update:model-value="(v: any) => onDashboardSelection(v, index)"
                          class="min-w-62.5! max-md:min-w-0!"
                          style="width: 100% !important"
                        />
                      </div>
                      <div
                        data-test="add-report-tab-select"
                        class="o2-input min-w-62.5 pt-0 max-md:w-full! max-md:min-w-0"
                        style="width: 30%"
                      >
                        <OFormSelect
                          data-test="add-report-dashboard-tab-select"
                          :disabled="dashboardsLocked"
                          :name="`dashboards[${index}].tabs`"
                          :options="dashboardTabOptions"
                          :label="t('reports.dashboardTab')"
                          required
                          :loading="isFetchingDashboard || isFetchingFolders"
                          class="min-w-62.5! max-md:min-w-0!"
                          style="width: 100% !important"
                        />
                      </div>
                    </div>

                    <div data-test="add-report-timerange-select" class="mt-2 w-full">
                      <OFormDateTimeRange
                        :name="`dashboards[${index}].timerange`"
                        :label="t('reports.timeRange')"
                        required
                        :description="t('reports.timeRangeDescription')"
                        auto-apply
                        data-test="add-report-timerange-dropdown"
                        menu-align="start"
                      />
                    </div>

                    <div data-test="add-report-variable-select" class="o2-input mt-3 w-full">
                      <VariablesInput name-prefix="variables" />
                    </div>

                    <!-- Report Format -->
                    <div class="mt-3 w-full" data-test="add-report-format-section">
                      <div
                        style="font-size: var(--text-sm)"
                        class="text-text-secondary mb-2 font-bold"
                      >
                        {{ t("reports.reportFormat") }}
                      </div>
                      <div class="flex gap-3 max-md:flex-col">
                        <!-- Report Type -->
                        <div class="o2-input col-auto" data-test="add-report-type-select">
                          <OFormSelect
                            :name="`dashboards[${index}].report_type`"
                            :options="[
                              {
                                label: t('reports.reportTypePdf', { format: raw('PDF') }),
                                value: 'pdf',
                              },
                              {
                                label: t('reports.reportTypePng', { format: raw('PNG') }),
                                value: 'png',
                              },
                              {
                                label: t('reports.reportTypeCsv', { format: raw('CSV') }),
                                value: 'csv',
                              },
                            ]"
                            :label="t('reports.reportType')"
                            color="input-border"
                            class="showLabelOnTop"
                            style="min-width: 11.25rem"
                          />
                        </div>

                        <!-- Email Attachment Type -->
                        <div
                          v-if="dashboard.report_type !== 'csv'"
                          class="o2-input col-auto"
                          data-test="add-report-attachment-type-select"
                        >
                          <OFormSelect
                            :name="`dashboards[${index}].email_attachment_type`"
                            :options="attachmentTypeOptions(dashboard.report_type)"
                            :label="t('reports.attachmentType')"
                            class="showLabelOnTop"
                            style="min-width: 12.5rem"
                          />
                        </div>
                      </div>

                      <!-- PNG note -->
                      <div
                        v-if="dashboard.report_type === 'png'"
                        class="mt-2"
                        data-test="add-report-png-note"
                      >
                        <OBanner
                          variant="warning"
                          icon="info"
                          :content="t('reports.pngPageLimitNote')"
                        />
                      </div>

                      <!-- Custom Dimensions (Advanced) -->
                      <div
                        v-if="dashboard.report_type !== 'csv'"
                        class="mt-3"
                        data-test="add-report-custom-dimensions-section"
                      >
                        <div
                          class="focus-visible:ring-focus-ring-accent flex cursor-pointer items-center focus-visible:ring-2 focus-visible:ring-inset"
                          style="font-size: var(--text-sm); color: inherit"
                          @click="showCustomDimensions = !showCustomDimensions"
                          role="button"
                          tabindex="0"
                          :aria-expanded="showCustomDimensions"
                          @keydown.enter.prevent="showCustomDimensions = !showCustomDimensions"
                          @keydown.space.prevent="showCustomDimensions = !showCustomDimensions"
                        >
                          <OIcon
                            :name="showCustomDimensions ? 'expand-less' : 'expand-more'"
                            size="sm"
                            class="me-1"
                          />
                          <span class="text-text-secondary font-bold">{{
                            t("reports.customDimensions")
                          }}</span>
                        </div>
                        <div v-if="showCustomDimensions" class="flex gap-3 pt-2">
                          <div class="o2-input col-auto">
                            <OFormInput
                              :name="`dashboards[${index}].attachmentWidth`"
                              type="number"
                              min="1"
                              :label="t('reports.dimensionWidth')"
                              color="input-border"
                              class="showLabelOnTop"
                              style="min-width: 7.5rem"
                              :placeholder="t('reports.widthPlaceholder')"
                              data-test="add-report-dimension-width"
                            />
                          </div>
                          <div class="o2-input col-auto">
                            <OFormInput
                              :name="`dashboards[${index}].attachmentHeight`"
                              type="number"
                              min="1"
                              :label="t('reports.dimensionHeight')"
                              color="input-border"
                              class="showLabelOnTop"
                              style="min-width: 7.5rem"
                              :placeholder="t('reports.heightPlaceholder')"
                              data-test="add-report-dimension-height"
                            />
                          </div>
                          <div class="col-auto flex items-end">
                            <div class="text-text-muted pb-1 text-xs">
                              {{ t("reports.dimensionsDefaultHint") }}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </template>
                <div class="mt-4 flex gap-2">
                  <OButton
                    data-test="add-report-step1-continue-btn"
                    variant="primary"
                    size="sm-action"
                    @click="
                      goToStep(
                        [
                          'dashboards[0].folder',
                          'dashboards[0].dashboard',
                          'dashboards[0].tabs',
                          'dashboards[0].timerange',
                        ],
                        2,
                      )
                    "
                  >
                    {{ t("reports.continue") }}
                  </OButton>
                </div>
              </OStep>

              <OStep
                data-test="add-report-select-schedule-step"
                :name="2"
                :title="t('reports.scheduleStep')"
                icon="schedule"
                :done="step > 2"
                class="mt-3"
              >
                <div class="my-2 px-2">
                  <div style="font-size: var(--text-sm)" class="text-text-secondary mb-2 font-bold">
                    {{ t("reports.frequency") }}
                  </div>
                  <OFormToggleGroup
                    name="frequencyType"
                    data-test="add-report-schedule-frequency-tabs"
                  >
                    <OToggleGroupItem
                      v-for="visual in frequencyTabs"
                      :key="visual.value"
                      :data-test="`add-report-schedule-frequency-${visual.value}-btn`"
                      :value="visual.value"
                      size="sm"
                    >
                      {{ visual.label }}
                    </OToggleGroupItem>
                  </OFormToggleGroup>

                  <template v-if="frequencyType === 'cron'">
                    <!-- items-start: keep the Timezone select aligned with the
                         Cron input when the cron error text wraps below it. -->
                    <div class="mt-3 flex items-start justify-start">
                      <div
                        data-test="add-report-schedule-custom-interval-input"
                        class="o2-input me-2 pt-0"
                        style="width: 20rem"
                      >
                        <div class="text-text-secondary mb-1 font-bold">
                          {{ t("reports.cronExpression") + " *" }}
                          <OIcon name="info" size="sm" class="text-text-muted ms-1 cursor-pointer">
                            <OTooltip side="right" align="center">
                              <template #content>
                                <span style="font-size: var(--text-sm); white-space: pre-line">
                                  {{ t("reports.cronFormatTooltip") }}
                                </span>
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <OFormInput
                          name="cron"
                          color="input-border"
                          type="text"
                          outlined
                          class="w-full"
                          :debounce="400"
                        />
                      </div>
                      <div class="o2-input">
                        <OFormSelect
                          data-test="add-report-schedule-start-timezone-select"
                          name="timezone"
                          :options="timezoneSelectOptions"
                          :label="t('logStream.timezone')"
                          required
                          class="timezone-select showLabelOnTop"
                          style="width: 18.75rem"
                        />
                      </div>
                    </div>
                  </template>
                  <template v-else>
                    <div class="mt-3 flex items-center justify-start">
                      <OFormToggleGroup name="selectedTimeTab">
                        <OToggleGroupItem
                          v-for="visual in timeTabs"
                          :key="visual.value"
                          :data-test="`add-report-schedule-${visual.value}-btn`"
                          :value="visual.value"
                          size="sm"
                        >
                          {{ visual.label }}
                        </OToggleGroupItem>
                      </OFormToggleGroup>
                      <OIcon name="info-outline" class="ms-2 cursor-pointer" size="sm">
                        <OTooltip side="right" align="center">
                          <template #content
                            >{{ t("reports.scheduleNowHint") }}<br />
                            {{ t("reports.scheduleLaterHint") }}</template
                          >
                        </OTooltip>
                      </OIcon>
                    </div>

                    <div
                      v-if="frequencyType === 'custom'"
                      class="mt-3 flex items-start justify-start"
                    >
                      <div
                        data-test="add-report-schedule-custom-interval-input"
                        class="o2-input me-2 pt-0"
                        style="width: 10rem"
                      >
                        <OFormInput
                          name="customInterval"
                          :label="t('reports.repeatEvery')"
                          required
                          color="input-border"
                          class="showLabelOnTop w-full"
                          type="number"
                        />
                      </div>

                      <div
                        data-test="add-report-schedule-custom-frequency-select"
                        class="o2-input pt-0"
                        style="width: 10rem"
                      >
                        <OFormSelect
                          name="customPeriod"
                          :options="customFrequencyOptions"
                          :label="t('reports.frequency')"
                          required
                          class="showLabelOnTop no-case"
                          style="width: 100% !important"
                        />
                      </div>
                    </div>

                    <!-- items-start (not items-center): keeps the Date, Time and
                         Timezone cells top-aligned when a validation error grows
                         one of them taller. -->
                    <div
                      data-test="add-report-schedule-send-later-section"
                      v-if="selectedTimeTab === 'scheduleLater'"
                      class="mt-3 flex items-start justify-start"
                    >
                      <div data-test="add-report-schedule-start-date-input" class="o2-input me-2">
                        <OFormDate
                          name="date"
                          :label="t('reports.startDate')"
                          required
                          data-test="add-report-schedule-start-date-field"
                        />
                      </div>
                      <div data-test="add-report-schedule-start-time-input" class="o2-input me-2">
                        <OFormTime
                          name="time"
                          :label="t('common.startTime')"
                          required
                          data-test="add-report-schedule-start-time-field"
                        />
                      </div>
                      <div class="o2-input">
                        <OFormSelect
                          data-test="add-report-schedule-start-timezone-select"
                          name="timezone"
                          :options="timezoneSelectOptions"
                          :label="t('logStream.timezone')"
                          required
                          class="timezone-select showLabelOnTop"
                          style="width: 18.75rem"
                        />
                      </div>
                    </div>
                  </template>
                </div>
                <div class="mt-4 flex gap-2">
                  <OButton
                    data-test="add-report-step2-back-btn"
                    variant="outline"
                    size="sm-action"
                    @click="step--"
                  >
                    {{ t("common.back") }}
                  </OButton>
                  <OButton
                    data-test="add-report-step2-continue-btn"
                    variant="primary"
                    size="sm-action"
                    @click="
                      goToStep(
                        ['cron', 'customInterval', 'customPeriod', 'timezone', 'date', 'time'],
                        3,
                      )
                    "
                  >
                    {{ t("reports.continue") }}
                  </OButton>
                </div>
              </OStep>

              <OStep
                v-if="!isCachedReportValue"
                data-test="add-report-share-step"
                :name="3"
                :title="t('reports.shareStep')"
                icon="mail"
                :done="step > 3"
                class="mt-3"
              >
                <div class="my-2 px-2">
                  <div data-test="add-report-share-title-input" class="report-name-input o2-input">
                    <OFormInput
                      data-test="add-report-share-title-input"
                      name="title"
                      :label="t('reports.title')"
                      required
                      tabindex="0"
                      style="width: 25rem"
                    />
                  </div>

                  <div
                    data-test="add-report-share-recipients-input"
                    class="report-name-input o2-input pt-3"
                  >
                    <OFormInput
                      data-test="add-report-share-recipients-input"
                      name="emails"
                      :label="t('reports.recipients')"
                      required
                      tabindex="0"
                      class="w-full"
                      :placeholder="t('user.inviteByEmail')"
                    />
                  </div>
                  <div data-test="add-report-share-message-section" class="pt-3">
                    <div style="font-size: var(--text-sm)" class="text-text-secondary font-bold">
                      {{ t("reports.messageLabel") }}
                    </div>

                    <div data-test="add-report-share-message-input">
                      <OFormTextarea name="message" />
                    </div>
                  </div>

                  <!-- Image Preview toggle — only shown when all dashboards are PDF type -->
                  <div
                    v-if="allDashboardsArePdf"
                    class="flex items-center pt-4"
                    data-test="add-report-image-preview-section"
                  >
                    <OFormSwitch
                      name="imagePreview"
                      size="lg"
                      :label="t('reports.imagePreview')"
                      data-test="add-report-image-preview-toggle"
                    />
                    <OIcon name="info-outline" class="ms-2 cursor-pointer" size="sm">
                      <OTooltip max-width="20rem">
                        <template #content>{{ t("reports.imagePreviewHint") }}</template>
                      </OTooltip>
                    </OIcon>
                  </div>
                </div>
                <div class="mt-4 flex gap-2">
                  <OButton
                    data-test="add-report-step3-back-btn"
                    variant="outline"
                    size="sm-action"
                    @click="step--"
                  >
                    {{ t("common.back") }}
                  </OButton>
                </div>
              </OStep>
            </OStepper>
          </OForm>
        </div>
      </div>
    </div>
    <div
      class="bg-card-glass-bg border-card-glass-border sticky! bottom-0 z-2 flex w-full justify-end border-t px-3 py-3"
    >
      <OButton
        data-test="add-report-cancel-btn"
        variant="outline"
        size="sm-action"
        class="me-2"
        :disabled="isSaving"
        @click="openCancelDialog"
      >
        {{ t("alerts.cancel") }}
      </OButton>
      <OButton
        data-test="add-report-save-btn"
        variant="primary"
        size="sm-action"
        type="submit"
        :form="formId"
        :loading="isSaving || isFetchingReport"
      >
        {{ t("alerts.save") }}
      </OButton>
    </div>
  </OPageLayout>
  <EditorDraftDialogs :draft="reportDraft" />
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeMount } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useRouter } from "vue-router";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import { useLocalTimezone } from "@/utils/zincutils";
import { useTimezoneOptions } from "@/composables/useTimezoneOptions";
import VariablesInput from "@/components/alerts/VariablesInput.vue";
import { useStore } from "vuex";
import dashboardService from "@/services/dashboards";
import type { Ref } from "vue";
import { DateTime as _DateTime } from "luxon";
import reports from "@/services/reports";
import { saveReportMutation } from "@/services/reports.queries";
import { useMutation } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { useListBackNavigation } from "@/composables/useListBackNavigation";

import { useEditorDraft } from "@/composables/useEditorDraft";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { reportDraftId } from "@/components/reports/reportDraft";
import { convertDateToTimestamp } from "@/utils/date";
import { useReo } from "@/services/reodotdev_analytics";
import SelectFolderDropdown from "@/components/common/sidebar/SelectFolderDropDown.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OFormDate from "@/lib/forms/Date/OFormDate.vue";
import OFormTime from "@/lib/forms/Time/OFormTime.vue";
import OFormDateTimeRange from "@/lib/forms/DateTime/OFormDateTimeRange.vue";
import { getFoldersListByType } from "@/utils/commons";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  makeCreateReportSchema,
  createReportDefaults,
  type CreateReportForm,
} from "./CreateReport.schema";

defineProps({
  report: {
    type: Object,
    default: null,
  },
});

// Payload skeleton — the non-form server fields (destinations, frequency shape,
// timezone, timestamps, owner/lastEditedBy, ...) that aren't OForm-owned. It is
// the save base in saveReport(): the validated @submit value overwrites the
// form-owned parts on top of it. The dashboard `variables` are form-owned too
// (VariablesInput renders in form mode, name-prefix="variables").
const defaultReport = {
  dashboards: [
    {
      folder: "",
      dashboard: "",
      tabs: "" as string | string[],
      variables: [] as { key: string; value: string; id: string }[],
      timerange: {
        type: "relative",
        period: "30m",
        from: 0,
        to: 0,
      },
      report_type: "pdf" as "pdf" | "png" | "csv",
      email_attachment_type: "standard" as "standard" | "inline",
      attachment_dimensions: null as { width: number; height: number } | null,
    },
  ],
  description: "",
  destinations: [
    {
      email: "",
    },
  ],
  enabled: true,
  imagePreview: false,
  name: "",
  title: "",
  message: "",
  orgId: "",
  start: 0,
  frequency: {
    interval: 1,
    type: "once",
    cron: "",
  },
  user: "",
  password: "",
  timezone: "UTC",
  timezoneOffset: 0,
  lastTriggeredAt: null,
  createdAt: "",
  updatedAt: "",
  owner: "",
  lastEditedBy: "",
  report_type: "PDF",
};

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();

// This page OWNS the <OForm> and reads form state to drive the OStepper /
// v-if / v-for conditional rendering. State is read reactively with
// `form.useStore(selector)` and written with `form.setFieldValue(...)`. `formId`
// ties the page footer's Save (which lives OUTSIDE the <form>) to the OForm via
// the native `form="<id>"` association so footer-Save + Enter submit.
const formId = "create-report-form";
const createReportSchema = makeCreateReportSchema(t, store.state?.zoConfig);
const form = useOForm<CreateReportForm>({
  defaultValues: createReportDefaults(),
  schema: createReportSchema,
  // saveReport is declared later in setup; the arrow defers the lookup to submit
  // time (after setup completes), so this is safe.
  onSubmit: (value) => saveReport(value),
});

// The form's field-name (DeepKeys) union — used to type helpers that call
// form.validateField/getFieldMeta/setFieldMeta so no per-call cast is needed.
type ReportFieldName = Parameters<typeof form.validateField>[0];

const originalReportData: Ref<string> = ref("");

const step = ref(1);

const formData = ref(defaultReport);

const { track } = useReo();

const timeTabs = [
  {
    label: t("reports.scheduleNow"),
    value: "scheduleNow",
  },
  {
    label: t("reports.scheduleLater"),
    value: "scheduleLater",
  },
];

const frequencyTabs = [
  { label: t("reports.cron"), value: "cron" },
  { label: t("reports.frequencyOnce"), value: "once" },
  { label: t("reports.frequencyHourly"), value: "hours" },
  { label: t("reports.frequencyDaily"), value: "days" },
  { label: t("reports.frequencyWeekly"), value: "weeks" },
  { label: t("reports.frequencyMonthly"), value: "months" },
  { label: t("reports.frequencyCustom"), value: "custom" },
];

// frequencyType, selectedTimeTab and the dashboards rows are form-owned; read
// reactively via form.useStore so the template conditionals (v-if / v-for /
// OStepper) update on every change, including async edit prefill.
const frequencyType = form.useStore((s: any) => s.values?.frequencyType ?? "once");
const selectedTimeTab = form.useStore((s: any) => s.values?.selectedTimeTab ?? "scheduleNow");
const dashboardRows = form.useStore((s: any): any[] => s.values?.dashboards ?? []);

// `variables` are now form-owned (VariablesInput renders in form mode,
// name-prefix="variables"); read from the form value at save.

const { locked: dashboardsLocked, lockedReason: dashboardsLockedReason } =
  useLicenseLock("dashboards");
const folderOptions: Ref<{ label: I18nText; value: string }[]> = ref([]);

const dashboardOptions: Ref<{ label: I18nText; value: string; tabs: any[]; version: number }[]> =
  ref([]);

const dashboardTabOptions: Ref<{ label: I18nText; value: string }[]> = ref([]);

const options: Ref<{ [key: string]: any[] }> = ref({});

const isEditingReport = ref(false);

const selectedReportFolderId = ref<string>(
  (router.currentRoute.value.query.folder as string) || "default",
);
useActiveFolderContext("reports", () => selectedReportFolderId.value);

// Set from the route, so the form is locked from the first render until the saved report is in it.
const isFetchingReport = ref(
  !!(router.currentRoute.value.query.report_id || router.currentRoute.value.query.name),
);
const isFetchingFolders = ref(false);
const isFetchingDashboard = ref(false);

// The footer Save shows its spinner from the form's awaited isSubmitting. Read
// reactively via form.useStore (NOT a form.state snapshot, which a computed
// won't track).
const isSaving = form.useStore((s: any) => !!s.isSubmitting);

const isCachedReportValue = form.useStore((s: any) => !!s.values?.isCachedReport);

// Build a full form value from the typed defaults, with overrides for the seeded
// values (used to reset the form for query/edit prefill).
const buildFormValues = (overrides: Partial<CreateReportForm> = {}): CreateReportForm => ({
  ...createReportDefaults(),
  ...overrides,
});

// Replaces every value at once, for the edit prefill and a restored draft.
const seedForm = async (values: CreateReportForm) => {
  await nextTick();
  form.reset(values);
};

// A snapshot used to detect unsaved changes on Cancel — the form-owned values
// (covers every field incl. the dashboards row) + the component-owned variables.
const snapshot = () =>
  JSON.stringify({
    // `variables` are now form-owned, so form.state.values already covers them.
    values: form.state.values ?? {},
    // The report's folder lives outside the form, so moving it is an edit of its own.
    folderId: selectedReportFolderId.value,
  });

const openReport = async () => {
  const initialReportFolderId = selectedReportFolderId.value;
  const initialQuery = router.currentRoute.value.query;
  // Needs nothing fetched, so it is seeded before the user can flip the switch.
  if (!(initialQuery.report_id || initialQuery.name) && initialQuery.type === "cached")
    form.setFieldValue("isCachedReport", true, { dontUpdateMeta: true });
  await getFoldersListByType(store, "reports");
  await getDashboaordFolders();

  const query = router.currentRoute.value.query;
  isEditingReport.value = !!(query?.report_id || query?.name);

  if (!isEditingReport.value) {
    const seeded = await setInitialReportData();
    // Built from what the page seeds, not read back, so edits made while loading still count as changes.
    originalReportData.value = JSON.stringify({ values: seeded, folderId: initialReportFolderId });
    await reportDraft.start();
  } else {
    const reportId = query?.report_id as string | undefined;
    const reportName = (query?.name || "") as string;
    const org = store.state.selectedOrganization.identifier;

    const fetchPromise = reportId
      ? reports.getReportById(org, reportId)
      : reports.getReport(org, reportName);

    await fetchPromise
      .then(async (res: any) => {
        await setupEditingReport(res.data);
        originalReportData.value = snapshot();
        if (query?.step === "destinations") step.value = 3;
        serverReportId = reportDraftId(
          selectedReportFolderId.value,
          String(res.data?.name ?? reportName),
        );
        serverReportBase = reportDraftBase();
        await reportDraft.start();
      })
      .catch((err) => {
        if (err?.response?.status === 404 && reportName) {
          deleteEditorDraftsFor({
            kind: "report",
            org,
            entityId: reportDraftId(selectedReportFolderId.value, reportName),
          });
        }
        // Optional chaining throughout: this catch also receives non-HTTP
        // rejections (a TypeError from malformed data, or the literal `true`
        // setDashboardOptions rejects with), so `err.response` may be undefined.
        if (err?.response?.status != 403) {
          toast({
            variant: "error",
            message: err?.response?.data?.message || t("reports.fetchReportError"),
          });
        }
      });
  }
};

onBeforeMount(() =>
  openReport().finally(() => {
    isFetchingReport.value = false;
  }),
);

// ── OStepper error jump ──────────────────────────────────────────────────────
// On each Save, reveal step errors + jump to the first erroring step
// (re-expresses the old validateReportData step jumps; errors surface on first
// submit per R3). The folder → dashboard → tabs cascade is wired to USER changes
// via the OFormSelect @update handlers (onFolderSelection/onDashboardSelection),
// which do NOT fire on programmatic reset/prefill.

// Map the schema's failing paths back to their OStepper step and jump to the
// first one (errors are revealed on first submit per R3).
const jumpToFirstErrorStep = () => {
  const res = createReportSchema.safeParse(form.state.values);
  if (res.success) return;
  const top = new Set(res.error.issues.map((i) => String(i.path[0])));
  // dashboards[0].* errors all surface under the top-level "dashboards" path.
  const step1 = ["name", "dashboards"];
  const step2 = ["cron", "timezone", "customInterval", "customPeriod", "date", "time"];
  const step3 = ["title", "emails"];
  if (step1.some((k) => top.has(k))) {
    step.value = 1;
  } else if (step2.some((k) => top.has(k))) {
    step.value = 2;
  } else if (step3.some((k) => top.has(k))) {
    step.value = 3;
  }
};

// Each Save bumps TanStack's submissionAttempts; read it reactively (no
// store.subscribe mirror) and jump to the first erroring step on each attempt.
const submissionAttempts = form.useStore((s: any) => s.submissionAttempts ?? 0);
watch(submissionAttempts, (n, o) => {
  if (n > o) jumpToFirstErrorStep();
});

// ── Per-step "Continue" validation ───────────────────────────────────────────
// Continue used to blindly advance the OStepper; a user could walk past a blank
// required field and only discover it at Save. This runs the SAME schema-driven
// validation the footer Save uses (mirrors OForm.validate(): validate each field,
// then read its meta.errors), and gates the advance ONLY on the fields listed at
// the call site (the step's own fields — see the template's Continue buttons).
// `name`/`description` (top of form) stay handled by Save.
//
// The field lists are static supersets per step; no mode branching is needed
// because the schema is already mode-aware — validating step 2's cron/custom/
// scheduleLater fields only produces errors for whichever mode is active, so the
// irrelevant ones simply pass (e.g. "Once + Schedule Now" requires none of them
// and advances freely). Same static-list approach as EditScript's stepper.
//
// We deliberately do NOT clear other fields' error meta here. The schema is
// form-level, so form.validateField() runs the whole Zod schema and records every
// field's error — but that write is additive, so Save's cross-step errors stay
// put (clearing them made a later Continue wipe the errors Save had just surfaced
// on other steps). We simply don't READ the out-of-step fields when deciding
// whether to advance.
const validateStepFields = async (fields: ReportFieldName[]): Promise<boolean> => {
  let valid = true;
  for (const name of fields) {
    await form.validateField(name, "submit");
    const errors = form.getFieldMeta(name)?.errors ?? [];
    if (errors.length > 0) valid = false;
  }
  return valid;
};

// Validate the given fields; only advance to `next` when they all pass.
const goToStep = async (fields: ReportFieldName[], next: number) => {
  if (await validateStepFields(fields)) step.value = next;
};

// Map a Zod issue path to its OForm field name so we can match issues to the
// field that owns them: ["dashboards", 0, "folder"] → "dashboards[0].folder",
// ["cron"] → "cron".
const issuePathToName = (path: readonly PropertyKey[]): string =>
  path.reduce<string>(
    (acc, seg) =>
      typeof seg === "number" ? `${acc}[${seg}]` : acc ? `${acc}.${String(seg)}` : String(seg),
    "",
  );

// Clear a field's error the instant its value becomes valid — scoped to that one
// field, never touching the others. Needed because Continue validates with
// validateField("submit"), which does NOT flip the form into revalidate-on-change
// mode, so OForm* editing would otherwise leave a stale error until the next Save
// (e.g. a corrected cron kept showing its error). This ONLY clears — it never
// adds errors — so editing one field can't surface validation on another (no
// bleed to `name` or later-step fields).
const formValuesRef = form.useStore((s: any) => s.values);
watch(
  formValuesRef,
  () => {
    const res = createReportSchema.safeParse(form.state.values);
    const invalidNames = new Set(
      res.success ? [] : res.error.issues.map((i) => issuePathToName(i.path)),
    );
    for (const name of Object.keys(form.state.fieldMeta ?? {}) as ReportFieldName[]) {
      const meta = form.getFieldMeta(name);
      if (!meta) continue;
      const hasError = (meta.errors?.length ?? 0) > 0;
      if (hasError && !invalidNames.has(name)) {
        form.setFieldMeta(name, { ...meta, errorMap: {} });
      }
    }

    // Also reconcile the FORM-LEVEL error map, not just per-field metas. A
    // Continue click validates via validateField("submit"); because the schema is
    // form-level, that runs the WHOLE Zod schema and records EVERY failing path —
    // including out-of-step fields like title/emails — into the form's own
    // errorMap.onDynamic. When the form later becomes fully valid (e.g. enabling
    // "Cached Report" drops the title/emails requirement), clearing the field
    // metas above is not enough: handleSubmit() re-validates fields but never
    // re-runs or clears this form-level result, so isFormValid (and thus
    // canSubmit) stays false and Save is silently blocked. Clear it here once the
    // whole schema passes — like the loop above, this ONLY clears, so it can never
    // reveal an error early.
    if (res.success) {
      const em: any = form.state.errorMap ?? {};
      if (em.onDynamic != null || em.onDynamicAsync != null) {
        form.setErrorMap({
          ...em,
          onDynamic: undefined,
          onDynamicAsync: undefined,
        });
      }
    }
  },
  { deep: true },
);

const setInitialReportData = async () => {
  const queryParams = router.currentRoute.value.query;

  const cached = queryParams.type === "cached";

  // ?folderId= is the DASHBOARD folder (passed from a dashboard context, e.g.
  // ScheduledDashboards). ?folder= is the REPORTS folder (from ReportList) and is
  // handled separately via selectedReportFolderId — it must NOT be used to
  // pre-select the dashboard folder, otherwise the dashboard folder dropdown shows
  // the raw reports-folder id instead of a dashboard folder name.
  const dashboardFolderId = queryParams.folderId as string | undefined;
  const dashboardId = queryParams.dashboardId as string | undefined;
  const tabId = queryParams.tabId as string | undefined;

  // Load the options the query-seeded selections need (no cascade @update fires
  // for programmatic seeding, so load them here).
  if (dashboardFolderId) await setDashboardOptions(dashboardFolderId);

  const seededRow = {
    ...createReportDefaults().dashboards[0],
    folder: dashboardFolderId ?? "",
    dashboard: dashboardFolderId && dashboardId ? dashboardId : "",
    tabs: dashboardId && tabId ? tabId : "",
  };

  // Per-field writes into still-untouched fields only: the user may have typed or picked while the fetches ran.
  const seed = { dontUpdateMeta: true };
  const row = form.state.values.dashboards?.[0];
  const folderUntouched = !row?.folder;
  if (folderUntouched && seededRow.folder)
    form.setFieldValue("dashboards[0].folder", seededRow.folder, seed);
  if (folderUntouched && seededRow.dashboard && !row?.dashboard) {
    setDashboardTabOptions(seededRow.dashboard);
    form.setFieldValue("dashboards[0].dashboard", seededRow.dashboard, seed);
  }
  if (folderUntouched && seededRow.tabs && !row?.tabs)
    form.setFieldValue("dashboards[0].tabs", seededRow.tabs, seed);

  return buildFormValues({ isCachedReport: cached, dashboards: [seededRow] });
};

// Cascade: USER picks a folder → clear that row's dependent dashboard/tabs + load
// the dashboard options. Wired via the folder OFormSelect's @update (fires on
// selection only, not on programmatic reset/prefill). `index` defaults to 0 (the
// single row) so direct/test calls work with just the folder id.
const onFolderSelection = async (id: string, index = 0) => {
  form.setFieldValue(`dashboards[${index}].dashboard`, "");
  form.setFieldValue(`dashboards[${index}].tabs`, "");

  try {
    if (id) await setDashboardOptions(id);
    return true;
  } catch (err) {
    return false;
  }
};

let dashboardOptionsRequest = 0;

const setDashboardOptions = (id: string) => {
  if (dashboardsLocked.value) return Promise.resolve(true);
  const request = ++dashboardOptionsRequest;
  dashboardOptions.value = [];
  isFetchingDashboard.value = true;
  return new Promise((resolve, reject) => {
    dashboardService
      .list(0, 10000, "name", false, "", store.state.selectedOrganization.identifier, id, "")
      .then((response: any) => {
        // A later folder pick owns the list; an older response landing after it must not fill it.
        if (request !== dashboardOptionsRequest) return resolve(true);
        dashboardOptions.value = response.data.dashboards
          .map((dash: any) => Object.values(dash).filter((dash) => dash)[0])
          .map(
            (dashboard: { title: string; dashboardId: string; tabs: any[]; version: number }) => ({
              label: raw(dashboard.title),
              value: dashboard.dashboardId,
              tabs: dashboard?.tabs?.map((tab) => ({
                label: raw(tab.name),
                value: tab.tabId,
              })) || [{ label: t("reports.destinationDefault"), value: "default" }],
              version: dashboard.version,
            }),
          );
        options.value["dashboards"] = [...dashboardOptions.value];
        resolve(true);
      })
      .catch((_err) => reject(true))
      .finally(() => {
        if (request === dashboardOptionsRequest) isFetchingDashboard.value = false;
      });
  });
};

// Cascade: USER picks a dashboard → clear that row's tabs + set the tab options.
// Wired via the dashboard OFormSelect's @update (selection only).
const onDashboardSelection = (dashboardId: any, index = 0) => {
  form.setFieldValue(`dashboards[${index}].tabs`, "");
  if (dashboardId) setDashboardTabOptions(dashboardId);
};

const setDashboardTabOptions = (dashboardId: any) => {
  const defaultTabs = [{ label: t("reports.destinationDefault"), value: "default" }];

  const match = dashboardOptions.value.find((dashboard) => dashboard.value === dashboardId);
  dashboardTabOptions.value = match?.tabs || defaultTabs;

  options.value["tabs"] = [...dashboardTabOptions.value];
};

const showCustomDimensions = ref(false);

interface ReportDraftData {
  values: CreateReportForm;
  step: number;
  folderId: string;
  showCustomDimensions: boolean;
}

// Taken at load, so moving the report to another folder in the form keeps the same draft.
let serverReportId: string | null = null;
let serverReportBase: { values: CreateReportForm; folderId: string } | null = null;
// Set while the leave dialog's Save runs, so a successful save does not navigate on its own.
let leaveSave: { saved: boolean } | null = null;

const reportDraftBase = () => {
  const values = JSON.parse(JSON.stringify(form.state.values ?? {})) as CreateReportForm;
  // The picker fills a relative range's from/to from the current time, so they are not server state.
  values.dashboards = (values.dashboards ?? []).map((row) =>
    row.timerange?.type === "relative"
      ? { ...row, timerange: { ...row.timerange, from: 0, to: 0 } }
      : row,
  );
  return { values, folderId: selectedReportFolderId.value };
};

// The picker reads its active folder only on mount, so a restored folder needs a fresh picker.
const folderPickerKey = ref(0);

const applyReportDraft = async (data: ReportDraftData) => {
  selectedReportFolderId.value = data.folderId || selectedReportFolderId.value;
  folderPickerKey.value++;
  showCustomDimensions.value = data.showCustomDimensions;
  const row = data.values.dashboards?.[0];
  // The selects only list options for a folder/dashboard the user picked, so load them for the restored row.
  if (row?.folder) {
    await setDashboardOptions(row.folder).catch(() => undefined);
    if (row.dashboard) setDashboardTabOptions(row.dashboard);
  }
  await seedForm(buildFormValues(data.values));
  step.value = data.step;
};

const reportDraft = useEditorDraft<ReportDraftData>({
  kind: "report",
  entityLabel: () => t("common.editorDraft.entities.report"),
  entityId: () => serverReportId,
  snapshot: () => ({
    // form.state is a plain snapshot; the draft's change watcher needs the reactive store value.
    values: formValuesRef.value,
    step: step.value,
    folderId: selectedReportFolderId.value,
    showCustomDimensions: showCustomDimensions.value,
  }),
  apply: applyReportDraft,
  base: () => (serverReportId ? serverReportBase : undefined),
  hasChanges: () => originalReportData.value !== snapshot(),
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
});

// True when EVERY dashboard row's report type is PDF — show/hide the imagePreview
// toggle (preview only applies to PDF). Reads the form-owned rows via the mirror.
const allDashboardsArePdf = computed(
  () =>
    dashboardRows.value.length > 0 &&
    dashboardRows.value.every((d: any) => d.report_type === "pdf"),
);

// Returns the available attachment type options for a given report type.
// Inline is disabled for PDF since the report server does not support it.
const attachmentTypeOptions = (rType: string | undefined) => [
  { label: t("reports.attachmentStandard"), value: "standard" },
  {
    label: t("reports.attachmentInline"),
    value: "inline",
    disable: rType === "pdf",
  },
];

const customFrequencyOptions = computed(() => [
  { label: t("reports.frequencyUnits.days"), value: "days" },
  { label: t("reports.frequencyUnits.hours"), value: "hours" },
  { label: t("reports.frequencyUnits.weeks"), value: "weeks" },
  { label: t("reports.frequencyUnits.months"), value: "months" },
]);

const currentTimezone = useLocalTimezone() || Intl.DateTimeFormat().resolvedOptions().timeZone;
const timezone = ref(currentTimezone);

// The report's stored zone is an option under its own name, so a legacy `Asia/Calcutta` saves back unchanged.
const { timezoneOptions: timezoneSelectOptions } = useTimezoneOptions({
  browserEntry: true,
  current: form.useStore((s: any) => s.values?.timezone),
});

const getDashboaordFolders = () => {
  if (dashboardsLocked.value) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    isFetchingFolders.value = true;
    dashboardService
      .list_Folders(store.state.selectedOrganization.identifier)
      .then((res) => {
        res.data.list.forEach((folder: { name: string; folderId: string }) => {
          folderOptions.value.push({
            label: raw(folder.name),
            value: folder.folderId,
          });
          options.value["folders"] = [...folderOptions.value];
        });
        resolve(true);
      })
      .catch((_err) => reject(true))
      .finally(() => {
        isFetchingFolders.value = false;
      });
  });
};

const reportOrgId = useOrgId();
const reportSave = useMutation(() => saveReportMutation(reportOrgId.value));

// @submit handler — OForm calls this only once the whole schema passes (incl. the
// conditional superRefine rules), so the schema (not a manual validate) gates the
// save. `value` is the validated, form-owned payload (name/title/frequency/
// schedule/timerange/...); the bare/bridged dashboard folder/dashboard/tabs come
// from component state. Returns the service promise so OForm's awaited
// isSubmitting drives the footer Save spinner.
const saveReport = async (value: CreateReportForm) => {
  if (isFetchingReport.value) return;
  const reportPayload = JSON.parse(JSON.stringify(formData.value));

  // Form-owned scalars are the source of truth at submit time.
  reportPayload.name = value.name;
  reportPayload.description = value.description;
  reportPayload.title = value.title;
  reportPayload.message = value.message;
  reportPayload.imagePreview = value.imagePreview;

  // Build the (single) dashboard row fresh from the form-owned values + the
  // component-owned variables; derive attachment_dimensions from width/height.
  const row = value.dashboards[0];
  const width = Number(row.attachmentWidth) || 0;
  const height = Number(row.attachmentHeight) || 0;
  const dashboardPayload: any = {
    folder: row.folder,
    dashboard: row.dashboard,
    tabs: [row.tabs],
    variables: value.variables ?? [],
    timerange: row.timerange,
    report_type: row.report_type,
    email_attachment_type: row.email_attachment_type,
  };
  // Persist attachment_dimensions only when set (else the server uses defaults).
  if (width || height) {
    dashboardPayload.attachment_dimensions = { width, height };
  }
  reportPayload.dashboards = [dashboardPayload];

  // Resolve scheduling date/time/timezone from the payload, overriding for the
  // "schedule now" / cron modes (set to "now" + the browser timezone).
  let scheduleDate = value.date;
  let scheduleTime = value.time;
  let scheduleTimezone = value.timezone;

  if (value.selectedTimeTab === "scheduleNow" || value.frequencyType === "cron") {
    const now = new Date();

    const day = String(now.getDate()).padStart(2, "0");
    const month = String(now.getMonth() + 1).padStart(2, "0"); // January is 0!
    const year = now.getFullYear();
    // YYYY-MM-DD (ISO 8601, for ODate compatibility)
    scheduleDate = `${year}-${month}-${day}`;

    const hours = String(now.getHours()).padStart(2, "0");
    const minutes = String(now.getMinutes()).padStart(2, "0");
    // HH:MM
    scheduleTime = `${hours}:${minutes}`;
  }

  // Auto-fill the browser timezone only for a non-cron "Schedule Now": that mode
  // hides the timezone field. Cron mode shows a required timezone select, so we
  // honor the user's pick (value.timezone) — needed for the cron schedule to run
  // in the chosen timezone rather than silently reverting to the browser's.
  if (value.selectedTimeTab === "scheduleNow" && value.frequencyType !== "cron") {
    scheduleTimezone = timezone.value;
  }

  // scheduleDate is always YYYY-MM-DD (ISO 8601),
  // but convertDateToTimestamp expects DD-MM-YYYY
  const [y, m, d] = scheduleDate.split("-");
  const dateForConversion = `${d}-${m}-${y}`;

  const convertedDateTime = convertDateToTimestamp(
    dateForConversion,
    scheduleTime,
    scheduleTimezone,
  );

  reportPayload.start = convertedDateTime.timestamp;
  reportPayload.timezoneOffset = convertedDateTime.offset;
  reportPayload.orgId = store.state.selectedOrganization.identifier;
  reportPayload.destinations = value.emails.split(/[,;]/).map((email) => ({
    email: email.trim(),
  }));

  if (value.frequencyType === "custom") {
    reportPayload.frequency.type = value.customPeriod;
    reportPayload.frequency.interval = Number(value.customInterval);
  } else if (value.frequencyType === "cron") {
    reportPayload.frequency.type = "cron";
    reportPayload.frequency.cron = String(value.cron).trim() + " *";
  } else {
    reportPayload.frequency.type = value.frequencyType;
    reportPayload.frequency.interval = 1;
  }

  reportPayload.timezone = scheduleTimezone;

  if (isEditingReport.value) {
    reportPayload.updatedAt = new Date().toISOString();
    reportPayload.lastEditedBy = store.state.userInfo.email;
  } else {
    reportPayload.createdAt = new Date().toISOString();
    reportPayload.owner = store.state.userInfo.email;
    reportPayload.lastTriggeredAt = null;
    reportPayload.lastEditedBy = store.state.userInfo.email;
    reportPayload.updatedAt = new Date().toISOString();
  }

  if (value.isCachedReport) reportPayload.destinations = [];

  const routeQuery = router.currentRoute.value.query;
  const reportId = routeQuery?.report_id as string | undefined;
  const folderId = selectedReportFolderId.value || "default";

  // Which of the three shapes runs is this form's decision; the scope it drops is not.
  const savePromise: Promise<any> = reportSave.mutateAsync({
    payload: reportPayload,
    reportId,
    folderId,
    isEdit: isEditingReport.value,
  });

  const dismiss = toast({
    variant: "loading",
    message: t("toastMessages.reports.pleaseWait"),
    timeout: 0,
  });

  track("Button Click", {
    button: "Save Report",
    page: "Add Report",
  });

  return savePromise
    .then(async () => {
      // Invalidate the folder cache so ReportList fetches fresh data on mount
      const fId = selectedReportFolderId.value || "default";
      const updated = {
        ...store.state.organizationData.allReportsListByFolderId,
      };
      delete updated[fId];
      store.dispatch("setAllReportsListByFolderId", updated);

      toast({
        variant: "success",
        message: isEditingReport.value
          ? t("toastMessages.reports.reportUpdatedSuccessfully")
          : t("toastMessages.reports.reportSavedSuccessfully"),
      });
      if (leaveSave) {
        leaveSave.saved = true;
        return;
      }
      reportDraft.markSaved();
      goToReports();
    })
    .catch((error) => {
      if (error.response?.status != 403) {
        toast({
          variant: "error",
          message:
            error?.response?.data?.message ||
            t(
              isEditingReport.value
                ? "toastMessages.reports.errorWhileUpdating"
                : "toastMessages.reports.errorWhileSaving",
            ),
        });
      }
    })
    .finally(() => {
      dismiss();
    });
};

const reportsListRoute = () => ({
  name: "reports",
  query: {
    org_identifier: store.state.selectedOrganization.identifier,
    folder: selectedReportFolderId.value || "default",
  },
});

const goBackToOrigin = useListBackNavigation({
  // The dashboard view hosts the scheduled-reports drawer that also opens this form.
  isListPath: (path) => path.endsWith("/reports") || path.endsWith("/dashboards/view"),
  fallback: reportsListRoute,
});

const goToReports = () => {
  const returnTo = router.currentRoute.value.query.returnTo;
  // Only an in-app path: a full URL here would make the form an open redirect.
  if (typeof returnTo === "string" && returnTo.startsWith("/") && !returnTo.startsWith("//")) {
    router.replace(returnTo);
    return;
  }
  const entryFolder = router.currentRoute.value.query.folder;
  // Saving into another folder must land on that folder, not the one the form was opened from.
  if (entryFolder && selectedReportFolderId.value && entryFolder !== selectedReportFolderId.value) {
    router.replace(reportsListRoute());
    return;
  }
  goBackToOrigin();
};

const setupEditingReport = async (report: any) => {
  // Keep the report skeleton (destinations / frequency / timezone / timestamps /
  // ...) as the save base; the dashboards row + form-owned scalars are seeded
  // into the form below.
  formData.value = { ...report };

  // set date, time and timezone for the form (scheduleLater).
  // Use Luxon to interpret the timestamp in the report's own timezone so that
  // the displayed date/time matches what convertDateToTimestamp will re-encode
  // on save. Using plain `new Date()` would interpret the timestamp in the
  // browser's local timezone, causing a compounding offset on every save when
  // the browser and report timezones differ.
  const reportTimezone = report.timezone.toLowerCase().startsWith("browser time")
    ? Intl.DateTimeFormat().resolvedOptions().timeZone
    : report.timezone;
  const dateInReportTz = _DateTime.fromMillis(report.start / 1000, {
    zone: reportTimezone,
  });

  // YYYY-MM-DD (ISO 8601, for ODate compatibility)
  const scheduleDate = dateInReportTz.toFormat("yyyy-MM-dd");
  // HH:MM
  const scheduleTime = dateInReportTz.toFormat("HH:mm");
  const scheduleTimezone = report.timezone;

  // edit reports always open on the "Schedule Later" tab (form-owned now).
  const timeTab = "scheduleLater";

  const emailsStr = report.destinations
    .map((destination: { email: string }) => destination.email)
    .join(";");

  const isCached = !report.destinations.length;

  // set frequency (form-owned — resolved into locals, seeded via buildFormValues)
  let cronStr = "";
  let custInterval: number = 1;
  let custPeriod = "days";
  let freqType = "once";
  if (report.frequency.type === "cron") {
    freqType = "cron";
    cronStr =
      report.frequency.cron.split(" ").length === 7
        ? report.frequency.cron.split(" ").slice(0, 6).join(" ")
        : report.frequency.cron;
  } else if (report.frequency.interval > 1) {
    freqType = "custom";
    custPeriod = report.frequency.type;
    custInterval = report.frequency.interval;
  } else {
    freqType = report.frequency.type;
  }

  const dims = report.dashboards[0].attachment_dimensions;
  if (dims) {
    showCustomDimensions.value = true;
  }

  await setDashboardOptions(report.dashboards[0].folder);

  // Resolve folder/dashboard/tab against the loaded options (drop + warn if the
  // saved selection has since been deleted).
  let folder = "";
  if (
    dashboardsLocked.value ||
    folderOptions.value.some((f) => f.value === report.dashboards[0].folder)
  ) {
    folder = report.dashboards[0].folder;
  } else {
    toast({ variant: "error", message: t("toastMessages.reports.selectedFolderHasBeenDeleted") });
  }

  let dashboard = "";
  if (
    dashboardsLocked.value ||
    dashboardOptions.value.some((d) => d.value === report.dashboards[0].dashboard)
  ) {
    dashboard = report.dashboards[0].dashboard;
  } else {
    toast({
      variant: "error",
      message: t("toastMessages.reports.selectedDashboardHasBeenDeleted"),
    });
  }

  setDashboardTabOptions(dashboard);

  let tabs = "";
  const tab = dashboardTabOptions.value.find((t) => t.value === report.dashboards[0].tabs[0]);
  if (dashboardsLocked.value) {
    tabs = report.dashboards[0].tabs[0] ?? "";
  } else if (tab) {
    tabs = tab.value;
  } else {
    toast({
      variant: "error",
      message: t("toastMessages.reports.selectedDashboardTabHasBeenDeleted"),
    });
  }

  const row = {
    folder,
    dashboard,
    tabs,
    report_type: report.dashboards[0].report_type ?? "pdf",
    email_attachment_type: report.dashboards[0].email_attachment_type ?? "standard",
    attachmentWidth: dims?.width ?? undefined,
    attachmentHeight: dims?.height ?? undefined,
    timerange: report.dashboards[0].timerange ?? createReportDefaults().dashboards[0].timerange,
  };

  // Seed every form-owned value from the resolved record (async-arrived data).
  await seedForm(
    buildFormValues({
      name: report.name ?? "",
      description: report.description ?? "",
      isCachedReport: isCached,
      imagePreview: report.imagePreview ?? false,
      title: report.title ?? "",
      message: report.message ?? "",
      emails: emailsStr,
      cron: cronStr,
      customInterval: custInterval,
      customPeriod: custPeriod,
      timezone: scheduleTimezone,
      date: scheduleDate,
      time: scheduleTime,
      frequencyType: freqType,
      selectedTimeTab: timeTab,
      dashboards: [row],
      // `variables` are form-owned now; seed them from the record (drop the
      // frontend-only `id` — the schema row is {key, value}).
      variables: (report.dashboards?.[0]?.variables ?? []).map((v: any) => ({
        key: v.key ?? "",
        value: v.value ?? "",
      })),
    }),
  );
};

const openCancelDialog = async () => {
  const hadChanges = reportDraft.hasUnsavedChanges();
  if (!(await reportDraft.confirmLeave())) return;
  if (!hadChanges) {
    track("Button Click", {
      button: "Cancel Report",
      page: "Add Report",
    });
  }
  goToReports();
};
</script>
