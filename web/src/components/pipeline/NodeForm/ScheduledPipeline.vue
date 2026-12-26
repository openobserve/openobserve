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
  <div class="scheduled-pipeline-container h-full w-full">
    <!-- <OSeparator /> -->

    <div :ref="docked ? docked.dockSlot : undefined" class="stepper-header mb-2 flex h-full w-full">
      <div class="flex w-full max-md:overflow-y-auto" style="height: 100% !important">
        <!-- Collapsed field list bar (shown when hidden) -->
        <div
          v-if="collapseFields"
          role="button"
          tabindex="0"
          aria-expanded="false"
          class="bg-surface-panel! focus-visible:ring-focus-ring-accent flex h-full shrink-0 cursor-pointer flex-col items-center justify-start gap-1.5 pt-2 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          style="width: 3.125rem"
          data-test="scheduled-pipeline-field-list-collapsed-bar"
          @click="collapseFieldList"
          @keydown.enter.prevent="collapseFieldList"
          @keydown.space.prevent="collapseFieldList"
        >
          <OIcon name="expand-all" size="sm" class="mt-2.5 rotate-90 text-xl" />
          <div class="text-xs font-bold [text-orientation:mixed] [writing-mode:vertical-rl]">
            {{ t("pipeline.buildQuery") }}
          </div>
        </div>

        <OSplitter
          v-model="splitterModel"
          :style="{ width: collapseFields ? 'calc(100% - 3.125rem)' : '100%' }"
          class="o2-custom-splitter max-md:flex-col! max-md:self-start"
          before-class="max-md:w-full! max-md:h-auto!"
          after-class="max-md:w-full! max-md:h-auto! max-md:flex-none"
          separator-class="max-md:hidden"
        >
          <template #before>
            <div class="flex h-full flex-col">
              <!-- Left panel header with collapse button -->
              <div
                class="border-border-default bg-surface-panel flex shrink-0 items-center justify-between border-b px-2 py-1.5"
              >
                <span class="text-sm font-semibold">{{ t("pipeline.buildQuery") }}</span>
                <OButton
                  variant="outline"
                  size="icon-xs-sq"
                  class="rotate-90 max-md:hidden"
                  icon-left="unfold-less"
                  :title="t('search.collapseFields')"
                  data-test="scheduled-pipeline-collapse-btn"
                  @click="collapseFieldList"
                />
              </div>
              <div class="flex min-h-0 flex-1 flex-col ps-2">
                <div class="flex min-h-0 w-full flex-1 flex-col">
                  <div
                    class="flex min-h-0 flex-col"
                    :class="expandState.buildQuery ? 'flex-1' : 'shrink-0'"
                  >
                    <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the section's own title button -->
                    <span @click.stop="expandState.buildQuery = !expandState.buildQuery">
                      <FullViewContainer
                        name="query"
                        v-model:is-expanded="expandState.buildQuery"
                        :label="t('pipeline.buildQuery')"
                      />
                    </span>
                    <div v-show="expandState.buildQuery" class="flex min-h-0 flex-1 flex-col pt-2">
                      <StreamFieldPanel
                        :capabilities="fieldPanelCapabilities"
                        :source="fieldSource"
                        test-id-prefix="scheduled-pipeline"
                        stream-test-id="scheduled-pipeline-stream-name-select"
                        stream-type-test-id="scheduled-pipeline-stream-type-select"
                        class="min-h-0 flex-1 max-md:h-[70vh] max-md:flex-none"
                      />
                    </div>
                  </div>
                  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the section's own title button -->
                  <span @click.stop="expandState.setVariables = !expandState.setVariables">
                    <!-- set variables part -->
                    <FullViewContainer
                      name="query"
                      v-model:is-expanded="expandState.setVariables"
                      :label="t('pipeline.setVariables')"
                      class="mt-1"
                    />
                  </span>
                  <div
                    v-show="expandState.setVariables"
                    class="flex max-h-1/2 shrink-0 flex-col overflow-y-auto pt-2"
                  >
                    <div class="flex w-full flex-col gap-4">
                      <div
                        v-if="
                          selectedStreamType === 'metrics' && tab === 'promql' && promqlCondition
                        "
                        class="flex items-center gap-2"
                      >
                        <div class="flex w-40 shrink-0 items-center gap-1 font-bold">
                          <span>{{ t("pipeline.trigger") }}</span>
                          <OIcon name="info" size="sm" class="text-icon-color cursor-pointer">
                            <OTooltip side="right" max-width="18.75rem">
                              <template #content>
                                <span class="text-sm">
                                  {{ t("pipeline.triggerConditionInfoLine1") }} <br />
                                  {{ t("pipeline.triggerConditionInfoLine2") }}
                                </span>
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <OFormSelect
                          name="query_condition.promql_condition.operator"
                          :options="triggerOperators"
                          :searchable="false"
                          width="xs"
                          class="no-case"
                          data-test="scheduled-pipeline-promlq-condition-operator-select"
                        />
                        <OFormInput
                          name="query_condition.promql_condition.value"
                          type="number"
                          :min="0"
                          :placeholder="t('pipeline.value')"
                          width="xs"
                          data-test="scheduled-pipeline-promlq-condition-value"
                        />
                      </div>
                      <div v-if="tab === 'custom'" class="mb-4 flex items-center gap-2 font-bold">
                        <div data-test="scheduled-pipeline-aggregation-title" class="w-43 shrink-0">
                          {{ t("pipeline.aggregation") }}
                        </div>
                        <OSwitch
                          data-test="scheduled-pipeline-aggregation-toggle"
                          v-model="_isAggregationEnabled"
                          :disabled="tab === 'sql' || tab === 'promql'"
                          @update:model-value="updateAggregation"
                        />
                      </div>
                      <div
                        v-if="_isAggregationEnabled && aggregationData"
                        class="me-2 mb-2 flex flex-nowrap items-center"
                      >
                        <div
                          data-test="scheduled-pipeline-group-by-title"
                          class="font-bold"
                          style="width: 11.875rem"
                        >
                          {{ t("alerts.groupBy") }}
                        </div>
                        <div
                          class="flex flex-wrap items-center justify-start"
                          style="width: calc(100% - 11.875rem)"
                        >
                          <template v-for="(group, index) in aggregationData.group_by" :key="index">
                            <div
                              :data-test="`scheduled-pipeline-group-by-${Number(index) + 1}`"
                              class="o2-input flex flex-nowrap items-center justify-start"
                            >
                              <div data-test="scheduled-pipeline-group-by-column-select">
                                <OFormSelect
                                  :name="`query_condition.aggregation.group_by[${index}]`"
                                  :options="filteredFields"
                                  labelKey="label"
                                  valueKey="value"
                                  :placeholder="t('pipeline.selectColumn')"
                                  style="width: 12.5rem"
                                />
                              </div>
                              <OButton
                                data-test="scheduled-pipeline-group-by-delete-btn"
                                variant="ghost-destructive"
                                size="icon-xs-sq"
                                class="ms-1 me-2 mb-2"
                                :title="t('alert_templates.delete')"
                                @click="deleteGroupByColumn(Number(index))"
                                icon-left="delete"
                              />
                            </div>
                          </template>
                          <OButton
                            data-test="scheduled-pipeline-group-by-add-btn"
                            variant="ghost"
                            size="icon-xs-sq"
                            class="ms-1 me-2 mb-2"
                            :title="t('common.add')"
                            @click="addGroupByColumn()"
                            icon-left="add"
                          />
                        </div>
                      </div>
                      <div
                        v-if="!disableThreshold"
                        class="mb-1 flex flex-nowrap items-center justify-start pb-3"
                      >
                        <div
                          data-test="scheduled-pipeline-threshold-title"
                          class="flex items-center font-bold"
                          style="width: 11.875rem"
                        >
                          {{ t("alerts.threshold") + " *" }}

                          <OIcon
                            name="info"
                            size="sm"
                            class="ms-1 cursor-pointer"
                            :class="'text-text-secondary'"
                          >
                            <OTooltip side="right" max-width="18.75rem">
                              <template #content>
                                <span style="font-size: var(--text-sm)"
                                  >{{ t("pipeline.thresholdInfoLine1") }} <br />
                                  {{ t("pipeline.thresholdInfoLine2") }}</span
                                >
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <div style="width: calc(100% - 11.875rem)" class="position-relative">
                          <template v-if="_isAggregationEnabled && aggregationData">
                            <div class="flex items-center justify-start">
                              <div
                                data-test="scheduled-pipeline-threshold-function-select"
                                class="threshould-input o2-input me-1"
                              >
                                <OFormSelect
                                  name="query_condition.aggregation.function"
                                  :options="aggFunctions"
                                  style="width: 7.5rem"
                                />
                              </div>
                              <div
                                class="threshould-input o2-input me-1"
                                data-test="scheduled-pipeline-threshold-column-select"
                              >
                                <OFormSelect
                                  name="query_condition.aggregation.having.column"
                                  :options="filteredNumericColumns"
                                  labelKey="label"
                                  valueKey="value"
                                  style="width: 15.625rem"
                                />
                              </div>
                              <div
                                data-test="scheduled-pipeline-threshold-operator-select"
                                class="threshould-input o2-input me-1 mt-2"
                              >
                                <OFormSelect
                                  name="query_condition.aggregation.having.operator"
                                  :options="triggerOperators"
                                  style="width: 7.5rem"
                                />
                              </div>
                              <div class="mt-2 flex items-center">
                                <div
                                  data-test="scheduled-pipeline-threshold-value-input"
                                  style="width: 15.625rem; margin-left: 0 !important"
                                  class="silence-notification-input o2-input"
                                >
                                  <OFormInput
                                    name="query_condition.aggregation.having.value"
                                    type="number"
                                    :min="0"
                                    :placeholder="t('pipeline.value')"
                                  />
                                </div>
                              </div>
                            </div>
                            <div
                              data-test="scheduled-pipeline-threshold-error-text"
                              v-if="
                                !aggregationData.function ||
                                !aggregationData.having.column ||
                                !aggregationData.having.operator ||
                                !aggregationData.having.value.toString().trim().length
                              "
                              class="text-status-error-text absolute pt-1"
                              style="font-size: var(--text-2xs); line-height: 0.75rem"
                            >
                              {{ t("pipeline.fieldRequired") }}
                            </div>
                          </template>
                          <template v-else>
                            <div class="flex items-center justify-start">
                              <div
                                class="threshould-input"
                                data-test="scheduled-pipeline-threshold-operator-select"
                              >
                                <OFormSelect
                                  name="trigger_condition.operator"
                                  :options="triggerOperators"
                                  class="border-border-subtle w-22! border"
                                />
                              </div>
                              <div class="border-border-subtle flex items-center border border-s-0">
                                <div
                                  style="width: 5.5625rem; margin-left: 0 !important"
                                  class="silence-notification-input"
                                  data-test="scheduled-pipeline-threshold-value-input"
                                >
                                  <OFormInput
                                    name="trigger_condition.threshold"
                                    type="number"
                                    :min="1"
                                  />
                                </div>
                                <div
                                  data-test="scheduled-pipeline-threshold-unit"
                                  style="
                                    min-width: 5.625rem;
                                    margin-left: 0 !important;
                                    height: 2.5rem;
                                  "
                                  class="bg-surface-subtle flex items-center justify-center font-normal"
                                >
                                  {{ t("alerts.times") }}
                                </div>
                              </div>
                            </div>
                            <div
                              data-test="scheduled-pipeline-threshold-error-text"
                              v-if="!triggerData.operator || !Number(triggerData.threshold)"
                              class="text-status-error-text absolute pt-1"
                              style="font-size: var(--text-2xs); line-height: 0.75rem"
                            >
                              {{ t("pipeline.fieldRequired") }}
                            </div>
                          </template>
                        </div>
                      </div>
                      <div class="flex items-center gap-2">
                        <div
                          data-test="scheduled-pipeline-cron-toggle-title"
                          class="flex w-40 shrink-0 items-center gap-1 font-bold"
                        >
                          <span>{{ t("alerts.crontitle") + " *" }}</span>
                          <OIcon name="info" size="sm" class="text-icon-color cursor-pointer">
                            <OTooltip side="right" max-width="18.75rem">
                              <template #content>
                                <span class="text-sm">
                                  {{ t("pipeline.cronToggleInfo") }}
                                </span>
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <OSwitch
                          data-test="scheduled-pipeline-cron-toggle-btn"
                          v-model="isCronMode"
                        />
                      </div>
                      <div class="flex items-start gap-2">
                        <div
                          data-test="scheduled-pipeline-frequency-title"
                          class="flex w-40 shrink-0 items-center gap-1 pt-2 font-bold"
                        >
                          <span>{{ t("alerts.frequency") + " *" }}</span>
                          <OIcon name="info" size="sm" class="text-icon-color cursor-pointer">
                            <OTooltip side="right">
                              <template #content>
                                <span class="text-sm" v-if="triggerData.frequency_type == 'minutes'"
                                  >{{ t("pipeline.frequencyMinutesInfoLine1") }}<br />
                                  {{ t("pipeline.frequencyMinutesInfoLine2") }}</span
                                >
                                <span class="text-sm" v-else>
                                  {{ t("pipeline.cronPatternInfo") }}
                                  <br />
                                  {{ t("pipeline.cronFormatInfo") }}
                                  <br />
                                  {{ t("pipeline.cronWildcardInfo") }}
                                  <br />
                                  {{ t("pipeline.cronExampleInfo") }}</span
                                >
                              </template>
                            </OTooltip>
                          </OIcon>
                          <template
                            v-if="triggerData.frequency_type == 'cron' && showTimezoneWarning"
                          >
                            <OIcon
                              name="warning"
                              size="sm"
                              class="text-status-warning-text cursor-pointer"
                            >
                              <OTooltip
                                side="right"
                                :content="t('alerts.alertSettings.timezoneWarning')"
                              />
                            </OIcon>
                          </template>
                        </div>
                        <div class="flex flex-col gap-1">
                          <template v-if="triggerData.frequency_type == 'minutes'">
                            <!-- Composite "number + unit" field: the control sits
                               inside a shared w-fit/overflow-hidden border, so
                               OFormInput's built-in message would render inside
                               the 7.5rem field and wrap/clip. The empty #error
                               slot keeps the field form-owned (name=) but
                               suppresses its inline message; the schema error is
                               surfaced in the full-width sibling below. -->
                            <div
                              class="border-card-glass-border rounded-default flex w-fit items-stretch overflow-hidden border"
                            >
                              <OFormInput
                                data-test="scheduled-pipeline-frequency-input-field"
                                name="trigger_condition.frequency"
                                type="number"
                                :min="
                                  Math.ceil(
                                    store.state?.zoConfig?.min_auto_refresh_interval / 60,
                                  ) || 1
                                "
                                width="xs"
                              >
                                <template #error />
                              </OFormInput>
                              <div
                                data-test="scheduled-pipeline-frequency-unit"
                                class="bg-surface-subtle flex min-w-15 items-center justify-center px-2 font-normal"
                              >
                                {{ t("alerts.minutes") }}
                              </div>
                            </div>
                            <div
                              v-if="frequencyError"
                              data-test="scheduled-pipeline-frequency-error-text"
                              class="text-status-error-text text-2xs leading-3"
                            >
                              {{ frequencyError }}
                            </div>
                          </template>
                          <template v-else>
                            <div class="flex items-start gap-2">
                              <OFormInput
                                data-test="scheduled-pipeline-cron-input-field"
                                name="trigger_condition.cron"
                                :placeholder="t('reports.cronExpression')"
                                width="xs"
                                required
                              />
                              <OFormSelect
                                data-test="add-report-schedule-start-timezone-select"
                                name="trigger_condition.timezone"
                                :options="timezoneSelectOptions"
                                :placeholder="raw(t('logStream.timezone') + ' *')"
                                width="xs"
                              />
                            </div>
                          </template>
                        </div>
                      </div>
                      <div class="flex items-start gap-2">
                        <div
                          data-test="scheduled-pipeline-period-title"
                          class="flex w-40 shrink-0 items-center gap-1 pt-2 font-bold"
                        >
                          <span>{{ t("alerts.period") + " *" }}</span>
                          <OIcon name="info" size="sm" class="text-icon-color cursor-pointer">
                            <OTooltip side="right" max-width="18.75rem">
                              <template #content>
                                <span class="text-sm">
                                  {{ t("pipeline.periodInfoLine1") }}<br />
                                  {{ t("pipeline.periodInfoLine2") }}
                                </span>
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <div class="flex flex-col gap-1">
                          <!-- Composite "number + unit" field — same pattern as
                             frequency: an empty #error slot on the form-owned
                             field suppresses its inline message, and the schema
                             error (period ≥ 1) is rendered as a full-width sibling
                             below the bordered control instead of inside the
                             7.5rem field, where it would wrap. -->
                          <div
                            class="border-card-glass-border rounded-default flex w-fit items-stretch overflow-hidden border"
                          >
                            <OFormInput
                              data-test="scheduled-pipeline-period-input"
                              name="trigger_condition.period"
                              type="number"
                              :min="1"
                              :readonly="triggerData.frequency_type == 'minutes'"
                              :disabled="triggerData.frequency_type == 'minutes'"
                              class="silence-notification-input"
                              width="xs"
                            >
                              <template #error />
                            </OFormInput>
                            <div
                              data-test="scheduled-pipeline-period-unit"
                              class="bg-surface-subtle flex min-w-15 items-center justify-center px-2 font-normal"
                            >
                              {{ t("alerts.minutes") }}
                            </div>
                          </div>
                          <!-- The required rule lives in the schema (period ≥ 1);
                             surfaced here after submit. Otherwise, once a
                             period is set, show the informational note. -->
                          <div
                            v-if="periodError"
                            data-test="scheduled-pipeline-period-error-text"
                            class="text-status-error-text text-2xs leading-3"
                          >
                            {{ periodError }}
                          </div>
                          <div
                            v-else-if="Number(triggerData.period)"
                            data-test="scheduled-pipeline-period-warning-text"
                            class="text-accent py-0.5 text-xs leading-3"
                          >
                            {{ t("pipeline.periodShouldMatchFrequency") }}
                          </div>
                        </div>
                      </div>
                      <div class="flex items-center gap-2">
                        <div
                          data-test="scheduled-pipeline-delay-title"
                          class="flex w-40 shrink-0 items-center gap-1 font-bold"
                        >
                          <span>{{ t("pipeline.delay") }}</span>
                          <OIcon name="info" size="sm" class="text-icon-color cursor-pointer">
                            <OTooltip side="right" max-width="18.75rem">
                              <template #content>
                                <span class="text-sm"
                                  >{{ t("pipeline.delayInfoLine1") }}<br />
                                  {{ t("pipeline.delayInfoLine2") }}</span
                                >
                              </template>
                            </OTooltip>
                          </OIcon>
                        </div>
                        <div
                          class="border-card-glass-border rounded-default flex w-fit items-stretch overflow-hidden border"
                        >
                          <OFormInput
                            data-test="scheduled-pipeline-delay-input"
                            name="delay"
                            type="number"
                            :min="0"
                            width="xs"
                          />
                          <div
                            data-test="scheduled-pipeline-delay-unit"
                            class="bg-surface-subtle flex min-w-15 items-center justify-center px-2 font-normal"
                          >
                            {{ t("alerts.minutes") }}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div></div>

                    <div
                      class="bg-surface-base mt-4 flex w-full items-end justify-start pb-4"
                    ></div>
                  </div>
                </div>
              </div>
            </div>
          </template>
          <template #separator>
            <div
              class="hover:bg-splitter-hover h-full w-1 bg-transparent transition-colors duration-300"
            ></div>
          </template>
          <template #after>
            <div class="border-border-default flex h-full w-full flex-col border-s">
              <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
              <div
                class="w-full flex-1 overflow-auto"
                style="height: calc(100vh - 200px) !important"
              >
                <!-- eslint-enable local/no-hardcoded-px -->
                <div class="query-editor-container scheduled-pipelines">
                  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the section's own title button -->
                  <span @click.stop="expandState.query = !expandState.query">
                    <FullViewContainer
                      name="query"
                      v-model:is-expanded="expandState.query"
                      :label="tab === 'sql' ? t('pipeline.sqlQuery') : t('pipeline.promqlQuery')"
                    />
                  </span>
                  <AiLabel
                    v-if="docked?.proposal.label.value"
                    :state="docked.proposal.label.value"
                    class="px-2 py-1"
                    @revert="docked.proposal.revert"
                    @ask-again="docked.dock.askAgain"
                  />
                  <div ref="editorArea" class="relative">
                    <AssistantDiffBlock
                      v-if="docked?.proposal.pending.value"
                      :key="docked.proposal.pending.value.id"
                      :proposal="docked.proposal.pending.value"
                      class="absolute inset-0 z-1000"
                    />
                    <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                    <UnifiedQueryEditor
                      v-show="expandState.query"
                      data-test="scheduled-pipeline-sql-editor"
                      ref="pipelineEditorRef"
                      :languages="tab === 'promql' ? ['promql'] : ['sql']"
                      :default-language="tab === 'promql' ? 'promql' : 'sql'"
                      :query="query"
                      :keywords="effectiveKeywords"
                      :suggestions="effectiveSuggestions"
                      :field-value-resolver="resolveFieldValues"
                      :disable-ai="!selectedStreamName"
                      :disable-ai-reason="t('search.selectStreamForAI')"
                      @update:query="updateQueryValue"
                      @run-query="runQuery"
                      @focus="
                        () => {
                          queryEditorPlaceholderFlag = false;
                          _sqlOnFocus();
                        }
                      "
                      @blur="onBlurQueryEditor"
                      editor-height="calc(100vh - 190px)"
                      :assistant="scheduledAssistant"
                      :placeholder="scheduledAssistant ? editorPlaceholder : undefined"
                    />
                    <!-- eslint-enable local/no-hardcoded-px -->
                    <div
                      v-if="
                        !scheduledAssistant &&
                        !query &&
                        queryEditorPlaceholderFlag &&
                        expandState.query
                      "
                      class="query-editor-placeholder-overlay pointer-events-none absolute inset-0 z-1 flex items-start ps-[2.15rem] pe-2 pt-0.75 select-none"
                    >
                      <span
                        class="query-editor-placeholder-typewriter text-text-placeholder overflow-hidden font-mono [line-height:1.3125rem] text-ellipsis whitespace-nowrap text-[var(--text-sm)]"
                        >{{ editorPlaceholder }}</span
                      >
                    </div>
                  </div>
                  <div
                    v-if="tab !== 'promql'"
                    data-test="scheduled-pipeline-row-limit-note"
                    class="text-accent px-2 py-0.5 text-xs leading-3"
                  >
                    {{ rowLimitNote }}
                  </div>

                  <div>
                    <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the section's own title button -->
                    <span @click.stop="expandState.output = !expandState.output">
                      <FullViewContainer
                        name="output"
                        v-model:is-expanded="expandState.output"
                        :label="t('pipeline.output')"
                        class="mt-1"
                      />
                    </span>
                    <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                    <div
                      v-if="loading && expandState.output && tab == 'sql'"
                      style="height: calc(100vh - 190px) !important"
                      class="flex items-center justify-center"
                    >
                      <!-- eslint-enable local/no-hardcoded-px -->
                      <OSpinner size="md" />
                    </div>

                    <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                    <OTable
                      v-else-if="expandState.output && rows.length > 0 && tab == 'sql'"
                      style="height: calc(100vh - 190px) !important"
                      ref="searchTableRef"
                      :columns="getColumns"
                      :data="rows"
                      row-key="_timestamp"
                      :default-columns="false"
                      :row-height="28"
                      :show-global-filter="false"
                      pagination="none"
                      :enable-cell-copy="true"
                      expansion="multiple"
                      :expand-on-row-click="true"
                      :cell-overflow-tooltip="false"
                      data-test="scheduled-pipeline-sql-preview-table"
                      focus-toolbar
                    >
                      <!-- eslint-enable local/no-hardcoded-px -->
                      <template #cell-source="{ row }">
                        <span class="font-mono text-xs">{{ JSON.stringify(row) }}</span>
                      </template>
                      <template #cell-hover-actions="{ row, column, active, menu }">
                        <ODropdown v-if="menu">
                          <template #trigger>
                            <OButton
                              variant="ghost"
                              size="icon-sm"
                              class="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                              :aria-label="t('assistant.entry.rowActions')"
                              data-test="scheduled-pipeline-preview-row-menu"
                            >
                              <OIcon name="more-vert" size="sm" />
                            </OButton>
                          </template>
                          <AiEntryButton v-bind="previewRowDoor(row)" appearance="menu-item" />
                        </ODropdown>
                        <AiEntryButton
                          v-else-if="active && column.id === previewTimestampColumn"
                          v-bind="previewRowDoor(row)"
                          appearance="toolbar-icon"
                        />
                      </template>
                      <template #expansion="{ row }">
                        <JsonPreview
                          :value="row"
                          show-copy-button
                          class="py-1.5"
                          mode="expanded"
                          :stream-name="selectedStreamName"
                          :hide-view-related="true"
                          :hide-search-term-actions="true"
                          @copy="copyLogToClipboard"
                        />
                      </template>
                    </OTable>

                    <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                    <div
                      v-else-if="rows.length == 0 && expandState.output && tab == 'sql'"
                      style="height: calc(100vh - 236px) !important"
                    >
                      <!-- eslint-enable local/no-hardcoded-px -->
                      <h6
                        v-if="selectedStreamName == ''"
                        data-test="logs-search-no-stream-selected-text"
                        class="mx-0 w-5/6 text-center"
                      >
                        <OIcon name="info" size="md" class="me-1 align-middle" />
                        {{ t("search.noStreamSelectedMessage") }}
                      </h6>
                      <h6
                        v-else-if="notificationMsgValue != ''"
                        data-test="logs-search-no-stream-selected-text"
                        class="mx-0 w-5/6 text-center"
                      >
                        {{ notificationMsgValue }}
                      </h6>
                      <h6
                        v-else
                        data-test="logs-search-no-stream-selected-text"
                        class="mx-0 w-5/6 text-center"
                      >
                        <OIcon name="info" size="md" />
                        {{ t("search.applySearch") }}
                      </h6>
                    </div>

                    <div v-else-if="tab == 'promql' && expandState.output">
                      <PreviewPromqlQuery
                        ref="previewPromqlQueryRef"
                        :query="query"
                        :stream_name="selectedStreamName"
                        :stream_type="selectedStreamType"
                        :dateTime="dateTime"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div
                class="border-card-glass-border bg-surface-base sticky bottom-0 z-10 border-t px-4 py-3"
              >
                <div class="flex justify-end gap-2">
                  <OButton
                    v-if="pipelineObj.isEditNode"
                    data-test="stream-routing-query-delete-btn"
                    variant="outline-destructive"
                    size="sm-action"
                    @mousedown.prevent
                    @click="$emit('delete:node')"
                    icon-left="delete"
                  >
                    {{ t("pipeline.deleteNode") }}
                  </OButton>

                  <OButton
                    data-test="stream-routing-query-cancel-btn"
                    variant="outline"
                    size="sm-action"
                    @mousedown.prevent
                    @click="$emit('cancel:form')"
                  >
                    {{ t("alerts.cancel") }}
                  </OButton>
                  <OButton
                    data-test="stream-routing-query-save-btn"
                    variant="primary"
                    size="sm-action"
                    type="submit"
                    :disabled="formIsSubmitting"
                    @mousedown.prevent
                    @click.prevent="$emit('submit:form')"
                  >
                    {{
                      validatingSqlQuery ? t("pipeline.validating") : t("pipeline.validateAndClose")
                    }}
                  </OButton>
                </div>
              </div>
            </div>
          </template>
        </OSplitter>

        <!-- query-eidtor-part -->
      </div>

      <AssistantDock v-if="docked" :host="docked.adapter" />
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  ref,
  watch,
  computed,
  type Ref,
  defineAsyncComponent,
  nextTick,
  onMounted,
  onBeforeMount,
  inject,
  onBeforeUnmount,
} from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { timestampToTimezoneDate, queryIndexSplit } from "@/utils/zincutils";
import searchService from "@/services/search";
import { toggleFullscreen } from "@/utils/dom";
import { copyToClipboard } from "@/utils/clipboard";
import CronExpressionParser from "cron-parser";
import { browserCron } from "@/utils/alerts/scheduleOverlap";
import useDragAndDrop from "@/plugins/pipelines/useDnD";
import FullViewContainer from "@/components/functions/FullViewContainer.vue";
import {
  useDockedEditor,
  type DockedEditor,
  type QueryEditorAssistant,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { firstFieldError } from "@/lib/forms/Form/fieldError";

import useLogs from "@/composables/useLogs";

import StreamFieldPanel from "@/components/common/fieldPanel/StreamFieldPanel.vue";
import DurationPercentilesBody from "@/components/common/fieldPanel/DurationPercentilesBody.vue";
import useLocalFieldSource from "@/components/common/fieldPanel/useLocalFieldSource";
import type { FieldPanelCapabilities } from "@/components/common/fieldPanel/fieldPanel.types";
import useStreams from "@/composables/useStreams";

import OTable from "@/lib/core/Table/OTable.vue";
import JsonPreview from "@/plugins/logs/JsonPreview.vue";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import { rowKeyOf } from "@/plugins/logs/logsDoors";
import PreviewPromqlQuery from "./PreviewPromqlQuery.vue";

import useAiChat from "@/composables/useAiChat";
import { useQueryPlaceholder } from "@/components/logs/useQueryPlaceholder";
import { debounce } from "lodash-es";
import useSqlSuggestions from "@/composables/useSuggestions";
import { useSqlEditorDiagnostics } from "@/composables/useSqlEditorDiagnostics";
import { type SqlErrorRange } from "@/utils/query/sqlDiagnostics";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { createPipelinesContextProvider } from "@/composables/contextProviders/pipelinesContextProvider";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import {
  getFieldFromExpression,
  hasFieldCondition,
  removeFieldCondition,
  replaceExistingFieldCondition,
} from "@/plugins/logs/filterUtils";

const UnifiedQueryEditor = defineAsyncComponent(() => import("@/components/QueryEditor.vue"));

const props = defineProps([
  "columns",
  "conditions",
  "trigger",
  "sql",
  "query_type",
  "aggregation",
  "isAggregationEnabled",
  "alertData",
  "promql",
  "promql_condition",
  "vrl_function",
  "showVrlFunction",
  "isValidSqlQuery",
  "disableThreshold",
  "disableVrlFunction",
  "disableQueryTypeSelection",
  "showTimezoneWarning",
  "streamType",
  "validatingSqlQuery",
  "delay",
]);

const emits = defineEmits([
  "field:add",
  "field:remove",
  "update:trigger",
  "update:query_type",
  "update:sql",
  "update:aggregation",
  "update:isAggregationEnabled",
  "input:update",
  "update:promql",
  "update:promql_condition",
  "update:vrl_function",
  "update:showVrlFunction",
  "validate-sql",
  "update:frequency",
  "update:stream_type",
  "submit:form",
  "cancel:form",
  "delete:node",
  "update:fullscreen",
  "update:delay",
]);
const { t } = useI18nTyped();
const { pipelineObj } = useDragAndDrop(t);
// `searchObj` is provided by the logs search state, not the job-focused
// useLogs return; type it as optional so the guarded write stays type-safe.
const {
  searchObj,
}: ReturnType<typeof useLogs> & {
  searchObj?: { data?: { stream?: { pipelineQueryStream?: string[] } } };
} = useLogs(t);
const { getStream, getStreams } = useStreams(t);
const { registerAiChatHandler, removeAiChatHandler } = useAiChat();
let parser: any;

const notificationMsgValue = ref("");

const getColumns = computed(() => {
  return [
    {
      name: "_timestamp",
      id: "_timestamp",
      accessorFn: (row: any) =>
        timestampToTimezoneDate(
          row["_timestamp"] / 1000,
          store.state.timezone,
          "yyyy-MM-dd HH:mm:ss.SSS",
        ),
      prop: (row: any) =>
        timestampToTimezoneDate(
          row["_timestamp"] / 1000,
          store.state.timezone,
          "yyyy-MM-dd HH:mm:ss.SSS",
        ),
      label: raw("timestamp") + ` (${store.state.timezone})`,
      header: raw(`timestamp (${store.state.timezone})`),
      align: "left",
      sortable: true,
      enableResizing: false,
      meta: {
        closable: false,
        showWrap: false,
        wrapContent: true,
      },
      size: 260,
    },
    {
      name: "source",
      id: "source",
      accessorFn: (row: any) => JSON.stringify(row),
      cell: (info: any) => info.getValue(),
      header: raw("source"),
      sortable: true,
      enableResizing: false,
      meta: {
        closable: false,
        showWrap: false,
        wrapContent: false,
      },
    },
  ];
});

// ── Form descendant ───────────────────────────────────────────────────────────
// ScheduledPipeline is rendered INSIDE Query's <OForm>; it injects that form and
// treats it as the SINGLE source of truth. The validated scalar controls below
// are OForm* `name=` fields (trigger_condition.* / delay / query_condition.type /
// stream_type / promql_condition.*); the rest of the internal logic reads the
// form-owned slices via these reactive views and writes them with
// form.setFieldValue — NO `props.trigger`/`props.aggregation` ref proxy, NO mirror.
const form: any = inject(FORM_CONTEXT_KEY);

// Reactive VIEWS of the form-owned slices (the single source of truth). These are
// reads only; every write goes through setTrigger/setAggregation/form.setFieldValue.
const triggerData = form.useStore((s: any) => s.values.trigger_condition ?? {});
const aggregationData = form.useStore((s: any) => s.values.query_condition?.aggregation ?? null);

// The frequency (minutes) and period controls are composite "number + unit"
// fields wrapped in a shared w-fit/overflow-hidden border, so their OFormInput
// carries an empty #error slot (suppresses the built-in inline message) and we
// render the schema error in a full-width sibling below the group. These read
// the same field errors OFormInput would have surfaced — single source of truth,
// just displayed at column width.
const frequencyError = form.useStore((s: any) =>
  firstFieldError(s.fieldMeta?.["trigger_condition.frequency"]?.errors ?? []),
);
const periodError = form.useStore((s: any) =>
  firstFieldError(s.fieldMeta?.["trigger_condition.period"]?.errors ?? []),
);

// Helper writers — set a nested key on the form-owned trigger object (single
// source of truth). `dontUpdateMeta` keeps these programmatic writes from
// flipping touched/blurred meta (the OForm* field controls own that).
const setTrigger = (key: string, value: any) => {
  form.setFieldValue(`trigger_condition.${key}`, value, {
    dontUpdateMeta: true,
  });
};
const setAggregation = (value: any) => {
  form.setFieldValue("query_condition.aggregation", value, {
    dontUpdateMeta: true,
  });
};

// Stream type / name are form-owned; the field panel's picker writes them through form.setFieldValue.
const selectedStreamType = form.useStore(
  (s: any) => s.values.stream_type ?? props.streamType ?? "logs",
);
const selectedStreamName = form.useStore((s: any) => s.values.stream_name ?? "");

// Initial query/tab/stream-type come from the form-owned values (single source
// of truth) seeded by Query's defaultValues / edit-node reset — with prop
// fallbacks so a standalone mount (tests that still pass props) keeps working.
const initialQc = (form.state.values?.query_condition ?? {}) as any;
const initialQueryType = initialQc.type ?? props.query_type ?? "custom";

const tab = ref(initialQueryType);

const query = ref(
  initialQueryType === "promql" ? (initialQc.promql ?? props.promql) : (initialQc.sql ?? props.sql),
);

const collapseFields = ref(false);

const store = useStore();

const queryEditorPlaceholderFlag = ref(true);
const pipelineEditorRef: any = ref(null);

// Server-error highlight ranges, provided by the parent Query.vue where the
// SQL validation runs. The composable forwards these to the editor.
const sqlErrorRanges = inject<Ref<SqlErrorRange[]>>(
  "pipelineSqlErrorRanges",
  ref<SqlErrorRange[]>([]),
);

const {
  onFocus: _sqlOnFocus,
  onBlur: _sqlOnBlur,
  onQueryChange: _sqlOnQueryChange,
} = useSqlEditorDiagnostics({
  queryEditorRef: pipelineEditorRef,
  sqlMode: computed(() => tab.value === "sql"),
  query: computed(() => query.value ?? ""),
  externalErrors: sqlErrorRanges,
});
const expandedLogs = ref<any[]>([]);
const splitterModel = ref(30);
const step = ref(1);
const dateTime = ref<{
  startTime: number | null;
  endTime: number | null;
  relativeTimePeriod: string | null;
  valueType: string;
}>({
  startTime: null,
  endTime: null,
  relativeTimePeriod: null,
  valueType: "absolute",
});
const streamFields: any = ref([]);
const previewPromqlQueryRef: any = ref(null);
const loading = ref(false);
const streamsLoading = ref(false);
// Flag to prevent the "stream changed → generate default query" watch from
// firing when the stream name is updated programmatically from the SQL text.
const isSyncingStreamFromQuery = ref(false);

const userDefinedFields = ref<any[]>([]);

// ─── Field panel ─────────────────────────────────────────────────────

const filteredStreams = ref<any[]>([]);
const streams = ref([]);
const loadedStreamTypes = ref(new Set());

// Falls back to the last 15 min until the parent's DateTime has reported a range.
const getEffectiveTimeRange = () => {
  const now = Date.now() * 1000;
  return {
    start_time: dateTime.value.startTime ?? now - 900_000_000,
    end_time: dateTime.value.endTime ?? now,
  };
};

// PromQL has no WHERE to carry a value filter, so its values expansion is read-only.
const fieldPanelCapabilities = computed<FieldPanelCapabilities>(() => ({
  streamPicker: "single",
  streamType: "select",
  values: true,
  valueFilters: tab.value === "sql",
  drag: false,
  actions: ["add-filter"],
  footerToggles: [],
  highlightColumns: false,
}));

const fieldsLoading = ref(false);

const { fnParsedSQL } = logsUtils();

const namesOtherTable = (node: unknown, table: string): boolean => {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => namesOtherTable(child, table));
  const record = node as Record<string, unknown>;
  if (record.type === "column_ref" && record.table && record.table !== table) return true;
  return Object.values(record).some((child) => namesOtherTable(child, table));
};

// The values query reads the bare stream, so a WHERE over an alias, another table, a sub-select or a CTE would fail there and is left out.
const fieldPanelSql = computed(() => {
  if (tab.value !== "sql") return "";
  const sql = query.value ?? "";
  const parsed = fnParsedSQL(sql);
  const from = (parsed?.from ?? []) as { table?: string | null; as?: string | null }[];
  const table = from[0]?.table;
  if (from.length !== 1 || !table || from[0].as || parsed?.with?.length) return "";
  return namesOtherTable(parsed?.where, table) ? "" : sql;
});

const definedSchemaFields = ref<string[] | null>(null);

const fieldSource = useLocalFieldSource({
  fields: streamFields,
  definedSchemaFields,
  streamName: selectedStreamName,
  streamType: selectedStreamType,
  streams: filteredStreams,
  streamsLoading,
  loading: fieldsLoading,
  timeRange: () => {
    const { start_time, end_time } = getEffectiveTimeRange();
    return { startTime: start_time, endTime: end_time };
  },
  sql: fieldPanelSql,
  expansionOverride: (field) =>
    field.name === "duration" && selectedStreamType.value === "traces"
      ? DurationPercentilesBody
      : null,
  onSelectStream: (name) => form.setFieldValue("stream_name", name, { dontUpdateMeta: true }),
  onChangeStreamType: (type) => form.setFieldValue("stream_type", type, { dontUpdateMeta: true }),
  onOpenStreams: () => getStreamList(),
  onAddFilter: (expression) => handleSidebarEvent("add-field", expression),
  onRemoveFieldFilter: (name) => handleSidebarEvent("remove-field", name),
});

// ─── Query editor typewriter placeholder ─────────────────────────────
const isSqlMode = computed(() => tab.value === "sql");
const noStream = computed(() => !selectedStreamName.value);
const { placeholder: editorPlaceholder } = useQueryPlaceholder(
  streamFields,
  fieldSource.fieldValues,
  isSqlMode,
  noStream,
  t,
  { noStreamText: t("pipeline.queryEditorPlaceholder") },
);

// ─── Auto-suggestions (same composable as logs page) ─────────────────
const {
  autoCompleteData,
  effectiveKeywords,
  effectiveSuggestions,
  getSuggestions,
  updateFieldKeywords,
  updateStreamKeywords,
  resolveFieldValues,
} = useSqlSuggestions();

const rowLimitNote = computed(() => {
  const limit = store.state.zoConfig?.query_default_limit;
  return limit
    ? t("pipeline.queryRowLimitNote", { limit })
    : t("pipeline.queryRowLimitNoteNoLimit");
});

const tabOptions = computed(() => [
  {
    label: t("alerts.sql"),
    value: "sql",
    icon: "code",
  },
  {
    label: raw("PromQL"),
    value: "promql",
    icon: "bar-chart",
    disabled: selectedStreamType.value !== "metrics",
    tooltipLabel: selectedStreamType.value !== "metrics" ? t("pipeline.promqlOnlyForMetrics") : "",
  },
]);

watch(
  () => collapseFields.value,
  (val) => {
    if (val == true) {
      splitterModel.value = 0;
    }
  },
  {
    immediate: true,
    deep: true,
  },
);
watch(
  () => splitterModel.value,
  (val) => {
    if (val == 10) {
      splitterModel.value = 0;
    }
  },
);

watch(
  () => selectedStreamName.value,
  (val) => {
    if (searchObj?.data?.stream) {
      searchObj.data.stream.pipelineQueryStream = [val];
    }
  },
);

// The SQL-sync path awaits getStreamFields itself, so it is skipped here to avoid a double fetch.
watch(
  () => selectedStreamName.value,
  (val) => {
    if (isSyncingStreamFromQuery.value) return;
    if (val) getStreamFields();
  },
);

// Watch for stream name changes and auto-generate query.
// Skipped when the name change originated from parsing the SQL the user typed
// (isSyncingStreamFromQuery = true) to avoid overwriting their edits.
watch(
  () => selectedStreamName.value,
  (newStreamName, oldStreamName) => {
    if (isSyncingStreamFromQuery.value) return;
    if (newStreamName && oldStreamName && oldStreamName !== newStreamName) {
      // Stream changed via dropdown: generate a default query for the new stream
      if (tab.value === "sql") {
        query.value = `SELECT max(_timestamp) as _timestamp, count(_timestamp) as total_events\nFROM "${newStreamName}"\nGROUP BY histogram(_timestamp)`;
        updateQueryValue(query.value);
      } else if (tab.value === "promql") {
        query.value = `${newStreamName}{}`;
        updateQueryValue(query.value);
      }
    } else if (!oldStreamName && newStreamName) {
      // Initial stream selection: generate default query only when editor is empty
      if (tab.value === "sql" && !query.value.trim()) {
        query.value = `SELECT max(_timestamp) as _timestamp, count(_timestamp) as total_events\nFROM "${newStreamName}"\nGROUP BY histogram(_timestamp)`;
        updateQueryValue(query.value);
      } else if (tab.value === "promql" && !query.value.trim()) {
        query.value = `${newStreamName}{}`;
        updateQueryValue(query.value);
      }
    }
  },
);

// Keep auto-suggest field keywords in sync with the loaded stream fields
watch(
  () => streamFields.value,
  (fields) => {
    if (fields?.length) updateFieldKeywords(fields);
  },
  { immediate: true, deep: false },
);

// Cross-field reset: when frequency_type flips, recompute the form-owned period.
// flush:"sync" so the period write lands before any same-tick read.
watch(
  () => triggerData.value.frequency_type,
  (val) => {
    if (val == "minutes") {
      setTrigger("period", Number(triggerData.value.frequency) || 15);
    } else {
      const periodValue = convertCronToMinutes(triggerData.value.cron);
      setTrigger(
        "period",
        periodValue > 0 ? periodValue : Number(triggerData.value.frequency) || 15,
      );
    }
  },
  { flush: "sync" },
);

// The frequency / cron OForm* fields write the form directly; their side effects
// (validate + recompute period) run by watching the form-owned values.
watch(
  () => triggerData.value.frequency,
  () => {
    if (triggerData.value.frequency_type === "minutes") updateFrequency();
  },
);
watch(
  () => triggerData.value.cron,
  () => {
    if (triggerData.value.frequency_type === "cron") updateCron();
  },
);

onBeforeMount(async () => {
  await importSqlParser();
});

onMounted(async () => {
  await getStreamList();

  setTimeout(() => {
    if (tab.value === "sql" && query.value != "") {
      const parsedQuery = parser?.parse(query.value);
      // Writing the form-owned stream_name triggers the watch → getStreamFields.
      form.setFieldValue("stream_name", parsedQuery?.ast.from[0].table, {
        dontUpdateMeta: true,
      });
    } else if (tab.value === "promql" && query.value != "") {
      // Extract stream name from PromQL query
      // PromQL query format: stream_name{} or stream_name{label="value"}
      const match = query.value.match(/^([a-zA-Z0-9_-]+)/);
      if (match) {
        form.setFieldValue("stream_name", match[1], { dontUpdateMeta: true });
      }
    }
  }, 200);

  registerAiContextHandler();
});

onBeforeUnmount(() => {
  removeAiContextHandler();
});

const importSqlParser = async () => {
  const useSqlParser: any = await import("@/composables/useParser");
  const { sqlParser }: any = useSqlParser.default();
  parser = await sqlParser();
};

const filteredTimezone: any = ref([]);
const expandState = ref({
  output: false,
  query: true,
  buildQuery: true,
  setVariables: true,
});

const sideBarSplitterModel = ref(60);

watch(
  () => sideBarSplitterModel.value,
  (val) => {
    if (val == 10) {
      sideBarSplitterModel.value = 5;
    }
    if (val == 90) {
      sideBarSplitterModel.value = 95;
    }
  },
);
watch(
  () => expandState.value.output,
  (val) => {
    if (val == true) {
      expandState.value.query = false;
    }
  },
);
watch(
  () => expandState.value.query,
  (val) => {
    if (val == true) {
      expandState.value.output = false;
    }
  },
);
// The horizontal splitter splits the sidebar into "Build Query" (top) and
// "Set Variables" (bottom). Each pane carries the FullViewContainer header
// inside it, so the splitter must NEVER go all the way to 0 / 100 — otherwise
// the collapsed pane's header disappears and the user can't re-expand it.
// HEADER_PCT reserves just enough percentage for a single FullViewContainer
// row to remain visible.
const HEADER_PCT = 6;
watch(
  () => expandState.value.buildQuery,
  (val) => {
    if (val == false && expandState.value.setVariables == true) {
      sideBarSplitterModel.value = HEADER_PCT;
    } else if (val == false && expandState.value.setVariables == false) {
      sideBarSplitterModel.value = HEADER_PCT;
    } else if (val == true && expandState.value.setVariables == false) {
      sideBarSplitterModel.value = 100 - HEADER_PCT;
    } else {
      sideBarSplitterModel.value = 60;
    }
  },
);
watch(
  () => expandState.value.setVariables,
  (val) => {
    if (val == false && expandState.value.buildQuery == true) {
      sideBarSplitterModel.value = 100 - HEADER_PCT;
    } else if (val == false && expandState.value.buildQuery == false) {
      sideBarSplitterModel.value = HEADER_PCT;
    } else if (val == true && expandState.value.buildQuery == false) {
      sideBarSplitterModel.value = HEADER_PCT;
    } else {
      sideBarSplitterModel.value = 60;
    }
  },
);

watch(
  () => selectedStreamType.value,
  (val) => {
    if (val != "metrics") {
      tab.value = "sql";
    }
    form.setFieldValue("stream_name", "", { dontUpdateMeta: true });
    streamFields.value = [];
    query.value = "";
    expandState.value.query = true;
    expandState.value.output = false;
    emits("update:stream_type", val);
  },
);

const metricFunctions = ["p50", "p75", "p90", "p95", "p99"];
const regularFunctions = ["avg", "max", "min", "sum", "count"];

const aggFunctions = computed(() =>
  props.alertData.stream_type === "metrics"
    ? [...regularFunctions, ...metricFunctions]
    : [...regularFunctions],
);

// Aggregation toggle. Initialised from the form-owned aggregation presence so an
// edit-node with an existing aggregation comes back enabled. Writing the toggle
// goes through updateAggregation (which sets/clears the form's aggregation).
const _isAggregationEnabled = ref(tab.value === "custom" && !!aggregationData.value);

// promql_condition is form-owned (query_condition.promql_condition); read it as a
// reactive view and write nested keys via form.setFieldValue (single SoT).
const promqlCondition = form.useStore(
  (s: any) => s.values.query_condition?.promql_condition ?? null,
);

const filteredFields = ref(props.columns);
// group_by per-row error display reads the form's field meta (the schema's
// superRefine populates it) — a reactive view, NOT an imperative error store.
const groupByErrors = form.useStore((s: any) => {
  const out: Record<number, string> = {};
  const meta = s.fieldMeta ?? {};
  const gb = aggregationData.value?.group_by ?? [];
  gb.forEach((_col: any, index: number) => {
    const key = `query_condition.aggregation.group_by[${index}]`;
    const errs = meta[key]?.errors ?? [];
    if (errs.length) {
      const e = errs[0];
      out[index] = typeof e === "string" ? e : (e?.message ?? String(e));
    }
  });
  return out;
});

const getNumericColumns = computed(() => {
  if (
    _isAggregationEnabled.value &&
    aggregationData.value &&
    aggregationData.value.function === "count"
  )
    return props.columns;
  else
    return props.columns.filter((column: any) => {
      return column.type !== "Utf8";
    });
});

// Save button loading is form-driven — TanStack's isSubmitting spans the awaited
// @submit (which includes the async SQL validation), so no manual flag is needed.
const formIsSubmitting = form.useStore((s: any) => s.isSubmitting);

const filteredNumericColumns = ref(getNumericColumns.value);

const rows = ref([]);

// @ts-ignore
let timezoneOptions = Intl.supportedValuesOf("timeZone").map((tz: any) => {
  return tz;
});

// Not translated on purpose: utils/timezone.ts resolveBrowserTimezone() parses
// this exact "Browser Time (<zone>)" shape back to an IANA zone before saving, and
// existing records hold it verbatim. The LABEL is translated in timezoneSelectOptions.
const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const browserTime = raw("Browser Time (" + browserTz + ")");

// Add the UTC option
timezoneOptions.unshift("UTC");
timezoneOptions.unshift(browserTime);

filteredTimezone.value = [...timezoneOptions];

// The browser-time entry keeps its English VALUE (resolveBrowserTimezone parses that
// exact shape and stored pipelines hold it) but renders translated copy. Mapped at
// display time so `filteredTimezone` stays a plain string list for filtering.
const timezoneSelectOptions = computed(() =>
  (filteredTimezone.value as string[]).map((tz: string) =>
    tz === browserTime
      ? { label: t("common.browserTimeWithZone", { zone: browserTz }), value: tz }
      : { label: raw(tz), value: tz },
  ),
);

var triggerOperators: any = ref(["=", "!=", ">=", "<=", ">", "<"]);

const isCronMode = computed({
  get: () => triggerData.value.frequency_type === "cron",
  set: (val: boolean) => {
    setTrigger("frequency_type", val ? "cron" : "minutes");
  },
});

const selectedFunction = ref("");

const updateQueryValue = (value: string) => {
  _sqlOnQueryChange();
  query.value = value;

  // Monaco SQL/PromQL editors are bare — bridge their text into the form-owned
  // query_condition.sql / .promql at change (single source of truth, NOT a
  // mirror). The SQL value is not schema-validated (validity is a pre-submit
  // guard in Query), but it must be on the form so the payload build reads it.
  if (tab.value === "sql")
    form.setFieldValue("query_condition.sql", value, { dontUpdateMeta: true });
  if (tab.value === "promql")
    form.setFieldValue("query_condition.promql", value, {
      dontUpdateMeta: true,
    });

  if (tab.value === "sql") emits("update:sql", value);
  if (tab.value === "promql") emits("update:promql", value);

  emits("input:update", "query", value);

  // Feed auto-suggest with the current query and context
  autoCompleteData.value.query = value;
  autoCompleteData.value.cursorIndex = pipelineEditorRef.value?.getCursorIndex() ?? -1;
  autoCompleteData.value.popup.open = pipelineEditorRef.value?.triggerAutoComplete;
  autoCompleteData.value.org = store.state.selectedOrganization.identifier;
  autoCompleteData.value.streamType = selectedStreamType.value;
  autoCompleteData.value.streamName = selectedStreamName.value;
  getSuggestions();

  // Sync stream name from SQL as user types
  if (tab.value === "sql") debouncedSyncStreamFromQuery(value);
};

// Debounced helper: read the FROM stream name from the SQL query the user is
// typing and sync it to the stream-name dropdown WITHOUT triggering the
// "stream changed → regenerate default query" watch.
const debouncedSyncStreamFromQuery = debounce(async (sql: string) => {
  if (!sql || !parser) return;
  // parse() is exponential in paren nesting depth — skip a pathologically
  // nested query rather than freeze the tab. Losing this convenience sync
  // is fine; the user can still pick the stream from the dropdown.
  if (maxParenDepth(sql) > SQL_PARSE_MAX_DEPTH) return;
  try {
    const parsed = parser.parse(sql);
    const fromStream = parsed?.ast?.from?.[0]?.table as string | undefined;
    if (fromStream && fromStream !== selectedStreamName.value) {
      isSyncingStreamFromQuery.value = true;
      form.setFieldValue("stream_name", fromStream, { dontUpdateMeta: true });
      await getStreamFields();
      isSyncingStreamFromQuery.value = false;
    }
  } catch {
    // ignore parse errors while user is mid-typing
  }
}, 600);

const updateFrequency = async () => {
  // Mirror frequency into period for the minutes mode (form-owned, single SoT).
  setTrigger("period", Number(triggerData.value.frequency));
};

function convertCronToMinutes(cronExpression: string) {
  // Parse the cron expression using cron-parser v5
  try {
    // cron-parser v5 dropped the `utc` option (it was already ignored at runtime).
    const interval = CronExpressionParser.parse(browserCron(cronExpression), {
      currentDate: new Date(),
    });
    // Get the first and second execution times
    const firstExecution = interval.next();
    const secondExecution = interval.next();

    // Calculate the difference in milliseconds
    const diffInMs = secondExecution.getTime() - firstExecution.getTime();

    // Convert milliseconds to minutes
    const diffInMinutes = diffInMs / (1000 * 60);

    return diffInMinutes;
  } catch (err) {
    return -1;
  }
}

const updateCron = () => {
  let minutes = 0;
  try {
    minutes = convertCronToMinutes(triggerData.value.cron);

    if (minutes < 0) return;

    // Check if the number is a float by checking if the value has a decimal part
    if (minutes % 1 !== 0) {
      // If it's a float, fix it to 2 decimal places
      minutes = Number(minutes.toFixed(2));
    } else {
      // If it's an integer, return it as is
      minutes = Number(minutes.toString());
    }
  } catch (err) {
    console.log(err);
    return;
  }

  setTrigger("period", minutes);
};

const updateTab = () => {
  updateQuery();
  updateAggregationToggle();
  // query_condition.type is form-owned — keep the form in sync with the tab.
  form.setFieldValue("query_condition.type", tab.value, {
    dontUpdateMeta: true,
  });
  emits("update:query_type", tab.value);
  emits("input:update", "query_type", tab.value);
};

const onFunctionSelect = (_function: any) => {
  selectedFunction.value = _function.name;
  vrlFunctionContent.value = _function.function;
};

const functionsList = computed(() => store.state.organizationData.functions);

const functionOptions = ref<any[]>([]);

watch(
  () => functionsList.value,
  (functions: any[]) => {
    functionOptions.value = [...functions];
  },
);

const vrlFunctionContent = computed({
  get() {
    return props.vrl_function;
  },
  set(value) {
    emits("update:vrl_function", value);
  },
});

const updateQuery = () => {
  if (tab.value === "promql") {
    query.value = `${selectedStreamName.value}{}`;
  }

  // sql is form-owned (query_condition.sql) — restore the editor text from it.
  if (tab.value === "sql") query.value = form.state.values?.query_condition?.sql ?? props.sql ?? "";
};

// group_by[] is a form-owned array: each row renders as an indexed
// OFormSelect (`query_condition.aggregation.group_by[${i}]`) so the row value is
// owned by the form and its per-row error comes from the schema's superRefine —
// no bare <OSelect>, no manual :error binding, no bridge. Add/remove rows go
// through the form's own array ops (pushFieldValue / removeFieldValue).
const addGroupByColumn = () => {
  form.pushFieldValue("query_condition.aggregation.group_by", "", {
    dontUpdateMeta: true,
  });
};

const deleteGroupByColumn = (index: number) => {
  form.removeFieldValue("query_condition.aggregation.group_by", index, {
    dontUpdateMeta: true,
  });
};

const updateAggregation = () => {
  // Toggle ON with no existing aggregation → seed the default aggregation object
  // on the form. Toggle OFF → clear it (so the schema's group_by rule disengages
  // and the payload carries `aggregation: null`).
  if (_isAggregationEnabled.value) {
    if (!aggregationData.value) {
      setAggregation({
        group_by: [""],
        function: "avg",
        having: {
          column: "",
          operator: "=",
          value: "",
        },
      });
    }
  } else {
    setAggregation(null);
  }
};

const updateAggregationToggle = () => {
  _isAggregationEnabled.value = tab.value === "custom" && !!aggregationData.value;
};

const onBlurQueryEditor = debounce(async () => {
  queryEditorPlaceholderFlag.value = true;
  await _sqlOnBlur();
  emits("validate-sql");
}, 10);

const collapseFieldList = () => {
  splitterModel.value = collapseFields.value ? 30 : 0;
  collapseFields.value = !collapseFields.value;
  // The control that had focus is gone or hidden after the toggle, so its counterpart takes over.
  const next = collapseFields.value
    ? "scheduled-pipeline-field-list-collapsed-bar"
    : "scheduled-pipeline-collapse-btn";
  nextTick(() => document.querySelector<HTMLElement>(`[data-test="${next}"]`)?.focus());
};

const getStreamFields = () => {
  fieldsLoading.value = true;
  return new Promise((resolve) => {
    getStream(selectedStreamName.value, selectedStreamType.value, true)
      .then(async (stream: any) => {
        streamFields.value = [];
        userDefinedFields.value = [];
        definedSchemaFields.value = stream.settings?.defined_schema_fields ?? null;
        const ftsKeys: string[] = stream.settings?.full_text_search_keys || [];
        const timestampColumn: string = store.state.zoConfig.timestamp_column;
        stream.schema?.forEach((field: any) => {
          streamFields.value.push({
            ...field,
            dataType: field.type,
            isSchemaField: true,
            showValues: field.name !== timestampColumn,
            ftsKey: ftsKeys.includes(field.name),
          });
        });
        stream.uds_schema?.forEach((field: any) => {
          userDefinedFields.value.push({
            ...field,
          });
        });
      })
      .finally(() => {
        fieldsLoading.value = false;
        // Query is cleared when stream changes (see watch on selectedStreamName);
        // initial query generation happens in onMounted.
        expandState.value.query = true;
        expandState.value.output = false;
        resolve(true);
      });
  });
};

// getStreamList stores the full stream list
async function getStreamList() {
  if (streamsLoading.value) return;
  streamsLoading.value = true;

  try {
    const res: any = await getStreams(selectedStreamType.value, false);
    streams.value = res.list || [];
    // Set filtered streams to show all streams initially
    filteredStreams.value = streams.value.map((stream: any) => ({
      label: raw(stream.name),
      value: stream.name,
    }));
    // Update stream keywords for auto-suggest FROM clause
    updateStreamKeywords(streams.value.map((s: any) => ({ name: s.name })));
    // Mark this stream type as loaded
    loadedStreamTypes.value.add(selectedStreamType.value);
  } catch (err) {
    console.log(err);
    streams.value = [];
    filteredStreams.value = [];
  } finally {
    streamsLoading.value = false;
  }
}

// Reload streams whenever the stream type changes
watch(
  () => selectedStreamType.value,
  () => {
    streams.value = [];
    filteredStreams.value = [];
    loadedStreamTypes.value.delete(selectedStreamType.value);
    getStreamList();
  },
);

const SQL_FILTER_TERMINATING_CLAUSES = ["group by", "having", "order by", "limit"];

const getFirstSqlTerminatingClause = (sql: string): string | null => {
  const lowerSql = sql.toLowerCase();
  let firstClause: string | null = null;
  let firstIndex = Infinity;

  SQL_FILTER_TERMINATING_CLAUSES.forEach((clause) => {
    const index = lowerSql.indexOf(clause);
    if (index !== -1 && index < firstIndex) {
      firstIndex = index;
      firstClause = sql.slice(index, index + clause.length);
    }
  });

  return firstClause;
};

const insertSqlFilter = (sql: string, filter: string) => {
  const query = sql.trimEnd().replace(/;$/, "").trimEnd();

  if (!query) return filter;

  if (/\bwhere\b/i.test(query)) {
    const fieldName = getFieldFromExpression(filter);

    if (fieldName && hasFieldCondition(query, fieldName)) {
      return replaceExistingFieldCondition(query, fieldName, filter);
    }

    const firstClause = getFirstSqlTerminatingClause(query);
    if (firstClause) {
      const [beforeClause, afterClause] = queryIndexSplit(query, firstClause);
      return `${beforeClause.trim()} AND ${filter} ${firstClause}${afterClause}`;
    }

    return `${query} AND ${filter}`;
  }

  const firstClause = getFirstSqlTerminatingClause(query);
  if (firstClause) {
    const [beforeClause, afterClause] = queryIndexSplit(query, firstClause);
    return `${beforeClause.trim()} where ${filter} ${firstClause}${afterClause}`;
  }

  return `${query} where ${filter}`;
};

const removeSqlFieldFilter = (sql: string, fieldName: string) => {
  const whereMatch = sql.match(/\bwhere\b/i);

  if (whereMatch?.index == null) return sql;

  const whereIndex = whereMatch.index;
  const beforeWhere = sql.slice(0, whereIndex).trimEnd();
  const afterWhereStart = whereIndex + whereMatch[0].length;
  const afterWhere = sql.slice(afterWhereStart);
  const firstClause = getFirstSqlTerminatingClause(afterWhere);

  let whereClause = afterWhere;
  let trailingClause = "";

  if (firstClause) {
    const [beforeClause, afterClause] = queryIndexSplit(afterWhere, firstClause);
    whereClause = beforeClause;
    trailingClause = `${firstClause}${afterClause}`;
  }

  const nextWhereClause = removeFieldCondition(whereClause, fieldName).trim();
  const nextSql = nextWhereClause ? `${beforeWhere} WHERE ${nextWhereClause}` : beforeWhere;

  return trailingClause.trim() ? `${nextSql} ${trailingClause.trim()}` : nextSql;
};

// The editor inserts at its own selection; before Monaco is ready there is no caret, so the text is appended.
const insertAtEditorCaret = (currentQuery: string, text: string): string => {
  if (pipelineEditorRef.value.insertAtCursor?.(text))
    return pipelineEditorRef.value.getValue() ?? "";
  pipelineEditorRef.value.setValue(currentQuery + text);
  return currentQuery + text;
};

const handleSidebarEvent = (event: string, value: string) => {
  if (!pipelineEditorRef.value) return;
  // PromQL carries no value filters, so there is nothing to remove there.
  if (event === "remove-field" && tab.value !== "sql") return;
  const currentQuery: string = pipelineEditorRef.value.getValue() ?? "";
  // The + action sends `field=''`; on every tab it drops only the bare name at the caret, so the user writes the condition.
  const isPlaceholder = value.endsWith("=''");
  if (event === "remove-field" || (tab.value === "sql" && !isPlaceholder)) {
    const newQuery =
      event === "remove-field"
        ? removeSqlFieldFilter(currentQuery, value)
        : insertSqlFilter(currentQuery, value);
    pipelineEditorRef.value.setValue(newQuery);
    updateQueryValue(newQuery);
    return;
  }
  const text = isPlaceholder ? value.split("=")[0].trim() : value;
  updateQueryValue(insertAtEditorCaret(currentQuery, ` ${text} `));
};
const updateDateChange = (date: any) => {
  if (JSON.stringify(date) === JSON.stringify(dateTime.value)) return;
  dateTime.value = {
    startTime: date.startTime,
    endTime: date.endTime,
    relativeTimePeriod: date.relativeTimePeriod,
    valueType: date.relativeTimePeriod ? "relative" : "absolute",
  };
};

const runQuery = async () => {
  notificationMsgValue.value = "";
  //check if datetime is present or not
  //else show the error message
  if (!dateTime.value.startTime) {
    notificationMsgValue.value = t("pipeline.invalidStartTime");
    return null;
  }
  if (!dateTime.value.endTime) {
    notificationMsgValue.value = t("pipeline.invalidEndTime");
    return null;
  }
  if (tab.value == "sql") {
    loading.value = true;

    const queryReq = {
      sql: query.value,
      start_time: dateTime.value.startTime,
      end_time: dateTime.value.endTime,
      from: 0,
      size: 10,
    };
    searchService
      .search(
        {
          org_identifier: store.state.selectedOrganization.identifier,
          query: { query: queryReq },
          page_type: selectedStreamType.value,
          validate: true,
        },
        "ui",
      )
      .then((res: any) => {
        if (res.data.hits.length > 0) {
          rows.value = res.data.hits;
        } else {
          rows.value = [];
        }
      })
      .catch((err: any) => {
        if (err.response?.data) {
          notificationMsgValue.value = err.response?.data?.message || err.response?.data;
        } else {
          notificationMsgValue.value = t("pipeline.errorGettingResults");
        }
      })
      .finally(() => {
        loading.value = false;
      });
  } else if (tab.value == "promql") {
    // Wait for next tick to ensure PreviewPromqlQuery component is mounted
    await nextTick();
    if (previewPromqlQueryRef.value) {
      previewPromqlQueryRef.value.refreshData();
    }
  }
  return undefined;
};

const isFullscreen = ref(false);

const handleFullScreen = () => {
  toggleFullscreen();
  isFullscreen.value = !isFullscreen.value;
};

const updateFullscreenStatus = () => {
  const active = !!document.fullscreenElement;
  isFullscreen.value = active;
  emits("update:fullscreen", active);
};

onMounted(() => {
  document.addEventListener("fullscreenchange", updateFullscreenStatus);
});

onBeforeUnmount(() => {
  document.removeEventListener("fullscreenchange", updateFullscreenStatus);
});

const copyLogToClipboard = (log: any, copyAsJson: boolean = true) => {
  const copyData = copyAsJson ? JSON.stringify(log) : log;
  copyToClipboard(copyData, t, {
    successMessage: t("common.contentCopiedSuccessfully"),
    timeout: 1000,
  });
};

const updateDelay = (val: any) => {
  emits("update:delay", val);
};

// [START] AI Context Handler

const registerAiContextHandler = () => {
  registerAiChatHandler(getContext);
};

const getContext = async () => {
  try {
    const payload: any = {};

    if (!selectedStreamType.value || !selectedStreamName.value) {
      return "";
    }

    const schema = streamFields.value.map((field: any) => {
      return {
        name: field.name,
        type: field.type,
      };
    });

    //if uds is enabled we need to push the timestamp and all fields name in the schema
    const hasTimestampColumn = userDefinedFields.value.some(
      (field: any) => field.name === store.state.zoConfig.timestamp_column,
    );
    const hasAllFieldsName = userDefinedFields.value.some(
      (field: any) => field.name === store.state.zoConfig.all_fields_name,
    );
    if (userDefinedFields.value.length > 0) {
      if (!hasTimestampColumn) {
        userDefinedFields.value.push({
          name: store.state.zoConfig.timestamp_column,
          type: "Int64",
        });
      }
      if (!hasAllFieldsName) {
        userDefinedFields.value.push({
          name: store.state.zoConfig.all_fields_name,
          type: "Utf8",
        });
      }
    }

    payload["stream_name"] = selectedStreamName.value;
    payload["schema_"] = userDefinedFields.value.length > 0 ? userDefinedFields.value : schema;

    return payload;
  } catch (error) {
    console.error("Error in getContext for logs page", error);
    return "";
  }
};

const removeAiContextHandler = () => {
  removeAiChatHandler();
};

// [END] AI Context Handler

const loadedOrg = useLoadedOrg(
  () => rows.value,
  () => store.state.selectedOrganization?.identifier ?? "",
);
const AiLabel = defineAsyncComponent(() => import("@/components/ai-assistant/entry/AiLabel.vue"));
const AssistantDiffBlock = defineAsyncComponent(
  () => import("@/components/ai-assistant/evidence/AssistantDiffBlock.vue"),
);
const AssistantDock = defineAsyncComponent(
  () => import("@/components/ai-assistant/shell/AssistantDock.vue"),
);
const AiEntryButton = defineAsyncComponent(
  () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
);
// The org's timestamp column, not the literal `_timestamp`.
const previewTimestampColumn = computed(
  () => store.state.zoConfig?.timestamp_column || "_timestamp",
);

const previewRowDoor = (row: Record<string, unknown>) => ({
  verb: "add_to_chat" as const,
  entryKind: "object_verb" as const,
  boundOrg: loadedOrg.value,
  objectKind: "log_row" as const,
  thread: "current" as const,
  dockHost: "scheduled_query" as const,
  label: t("assistant.entry.addPreviewRow"),
  tooltip: t("assistant.entry.tooltip.add"),
  dataTest: "ai-entry-pipeline-preview-add" as const,
  objectKey: rowKeyOf(row, previewTimestampColumn.value),
  build: async () => {
    const now = Date.now();
    const from = Number(dateTime.value.startTime) / 1000;
    const to = Number(dateTime.value.endTime) / 1000;
    return (await import("@/utils/assistant/prompts")).buildLogRowPrompt({
      org: store.state.selectedOrganization?.identifier ?? "",
      stream: selectedStreamName.value || "",
      row,
      timestampField: previewTimestampColumn.value,
      range: from > 0 && to > 0 ? { from, to } : { from: now - 15 * 60_000, to: now },
      timeZone: store.state.timezone || "UTC",
      query: String(query.value ?? ""),
      mode: "sql",
      source: {
        kind: "pipeline",
        name: String(pipelineObj.currentSelectedPipeline?.name ?? ""),
      },
    });
  },
});

const editorArea = ref<HTMLElement | null>(null);
const openedWithQuery = query.value ?? "";
const docked: DockedEditor | null = scheduledQueryHost();
const scheduledAssistant: QueryEditorAssistant | null = docked
  ? {
      id: "scheduled_query",
      proposal: docked.proposal,
      get stream() {
        return String(selectedStreamName.value ?? "");
      },
      get streamType() {
        return String(selectedStreamType.value ?? "");
      },
      get timeRange() {
        const minutes = Number(triggerData.value.period);
        if (!Number.isFinite(minutes) || minutes <= 0) return undefined;
        const to = Date.now();
        return { from: to - minutes * 60_000, to, period: `${minutes}m` };
      },
      run: () => void runQuery(),
    }
  : null;

function scheduledQueryHost(): DockedEditor {
  const nodeEdited = form.useStore((s: { isDirty: boolean }) => s.isDirty);
  return useDockedEditor({
    id: "scheduled_query",
    objectKind: "pipeline_node",
    objectTitle: () => {
      const pipeline = String(pipelineObj.currentSelectedPipeline?.name ?? "");
      return pipeline
        ? t("assistant.editor.title.queryNode", { pipeline: raw(pipeline) })
        : t("assistant.editor.title.queryNodeNew");
    },
    language: () => (tab.value === "promql" ? "promql" : "sql"),
    getBuffer: () => String(query.value ?? ""),
    getContext: () => ({
      ...createPipelinesContextProvider(
        pipelineObj,
        store,
        selectedStreamName.value,
        selectedStreamType.value,
        tab.value,
      ).getContext(),
      ...(tab.value === "sql"
        ? { currentSQLQuery: String(query.value ?? "") }
        : { currentQuery: String(query.value ?? "") }),
    }),
    isDirty: () => !!nodeEdited.value || String(query.value ?? "") !== openedWithQuery,
    run: () => void runQuery(),
    focusEditor: () => editorArea.value?.querySelector<HTMLElement>("textarea")?.focus(),
    write(text) {
      updateQueryValue(text);
      pipelineEditorRef.value?.replaceValue?.(text);
    },
    area: () => editorArea.value,
  });
}

defineExpose({
  tab,
  tabOptions,
  // Reactive form-owned slices exposed for tests/behaviour.
  form,
  _isAggregationEnabled,
  groupByErrors,
  updateFrequency,
  deleteGroupByColumn,
  updateQueryValue,
  query,
  promqlCondition,
  pipelineEditorRef,
  pipelineObj,
  step,
  splitterModel,
  collapseFieldList,
  collapseFields,
  expandState,
  streamFields,
  getStreamFields,
  selectedStreamName,
  filteredStreams,
  streams,
  selectedStreamType,
  fieldSource,
  fieldPanelCapabilities,
  handleSidebarEvent,
  dateTime,
  updateDateChange,
  updateTab,
  runQuery,
  getColumns,
  rows,
  loading,
  sideBarSplitterModel,
  previewPromqlQueryRef,
  expandedLogs,
  copyLogToClipboard,
  copyToClipboard,
  updateDelay,
  isFullscreen,
  handleFullScreen,
  streamsLoading,
  functionsList,
  selectedFunction,
  onFunctionSelect,
  vrlFunctionContent,
});
</script>

<style scoped>
/* keep(lib-override): OSplitter panes and the Monaco editor are child DOM, unreachable by utilities. */
.scheduled-pipeline-container :deep(.o-splitter__before),
.scheduled-pipeline-container :deep(.o-splitter__after) {
  overflow: hidden;
}

.scheduled-pipeline-container .scheduled-pipelines :deep(.monaco-editor) {
  width: 100%;
}

.scheduled-pipeline-container .scheduled-pipelines :deep(.query-editor-container) {
  width: 100% !important;
}
</style>
