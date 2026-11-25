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
  <div
    class="searchdetaildialog flex h-full flex-col flex-nowrap"
    :class="[severityBorderClass, 'max-w-full']"
    data-test="dialog-box"
    data-no-autofocus
  >
    <!-- Single Tab Row -->
    <div class="flex shrink-0 flex-wrap items-center justify-between">
      <div class="-mb-0.75 flex items-center gap-2">
        <OTabs
          :model-value="tab"
          align="left"
          reorderable
          @update:model-value="onTabChange"
          @reorder="onTabReorder"
        >
          <!-- Host-injected leading tabs (e.g. Insights) shown before the built-in tabs. -->
          <OTab
            v-for="lt in leadingTabs"
            :key="lt.name"
            :data-test="lt.dataTest"
            :name="lt.name"
            :label="lt.label"
            :icon="lt.icon"
          />
          <!-- Correlation tabs are present whenever service streams are
               enabled; shown locked (not hidden) without an enterprise
               license — see availableTabs. -->
          <template v-for="tabItem in tabOrder" :key="tabItem.name">
            <OTab
              :data-test="tabItem.dataTest"
              :name="tabItem.name"
              :label="tabItem.label"
              :suffix-icon="tabItem.locked ? 'lock' : undefined"
              :tooltip="tabItem.locked ? correlationLockedReason : undefined"
            />
          </template>
        </OTabs>
      </div>
      <div class="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 pe-3">
        <OPopover v-if="!embedded" align="end" :aria-label="t('logs.severity.popoverAriaLabel')">
          <template #trigger>
            <!-- Unknown takes the outline fill: its soft grey read lighter than the controls beside it in dark. -->
            <OTag
              type="logLevel"
              :value="severity.level"
              :label="severityTagLabel"
              clickable
              :class="[
                'border-button-outline-border! h-7! border!',
                { 'bg-button-outline-bg!': severity.level === 'unknown' },
              ]"
              data-test="log-detail-severity-badge"
              :data-severity-source="severity.source"
            />
          </template>
          <div
            class="flex w-72 flex-col gap-1.5 px-3 py-2.5 text-xs"
            data-test="log-detail-severity-popover"
          >
            <span class="text-text-heading font-semibold">{{
              t("logs.severity.popoverTitle", { level: severityTagLabel })
            }}</span>
            <span class="text-text-secondary text-2xs">{{ t("logs.severity.evidence") }}</span>
            <i18n-t
              v-if="severity.source === 'field' || severity.source === 'http'"
              keypath="logs.severity.fromField"
              tag="span"
              scope="global"
              class="text-text-heading"
            >
              <template #field>
                <code class="font-mono">{{ raw(severity.field) }}</code>
                {{ raw(severityFieldValue) }}
              </template>
            </i18n-t>
            <template v-else-if="severity.source === 'message'">
              <i18n-t
                keypath="logs.severity.inferredFrom"
                tag="span"
                scope="global"
                class="text-text-heading"
              >
                <template #field>
                  <code class="font-mono">{{ raw(severity.field) }}</code>
                </template>
              </i18n-t>
              <span class="text-text-heading">{{ t("logs.severity.notSearchable") }}</span>
            </template>
            <span v-else-if="severity.notFetched" class="text-text-heading">{{
              t("logs.severity.notInSelectedColumns")
            }}</span>
            <i18n-t
              v-else-if="severity.field"
              keypath="logs.severity.noLevelWordInField"
              tag="span"
              scope="global"
              class="text-text-heading"
              data-test="log-detail-severity-no-level-word"
            >
              <template #field>
                <code class="font-mono">{{ raw(severity.field) }}</code>
              </template>
            </i18n-t>
            <span v-else class="text-text-heading" data-test="log-detail-severity-no-text-field">{{
              t("logs.severity.noLevelField")
            }}</span>
          </div>
        </OPopover>
        <div
          v-if="!embedded && lineLink.kind !== 'hidden'"
          class="flex shrink-0 items-center"
          data-test="log-detail-copy-line-link"
        >
          <OTooltip :content="lineLinkTooltip" />
          <OButton
            data-test="log-detail-copy-line-link-btn"
            variant="outline"
            size="xs"
            icon-left="link"
            :disabled="lineLink.kind === 'disabled' || pageLoading"
            focusable-unavailable
            :loading="lineLinkBusy"
            @click="copyLineLink(modelValue, 'drawer')"
          >
            {{ t("search.linePermalink.copyLink") }}
            <template #unavailable-reason>{{ lineLinkTooltip }}</template>
          </OButton>
          <LogLineLinkPopover source="drawer" />
        </div>
        <O2AIContextAddBtn
          v-if="assistantDoorsShown"
          data-test="logs-detail-ai-context-btn"
          @sendToAiChat="addRecordToChat"
        />
        <!-- Lives in the header rather than inside the JSON tab so the action
             stays reachable from every tab. JsonPreview is told to hide its own
             copy via `hide-view-trace`. -->
        <div
          v-if="
            showViewTraceBtn && (tracesLocked || tracesStreams.length || isTracesStreamsLoading)
          "
          class="flex shrink-0 items-center gap-2"
        >
          <OTooltip v-if="tracesLocked" :content="tracesLockedReason">
            <span class="inline-flex">
              <OButton
                data-test="log-detail-view-trace-btn"
                size="xs"
                variant="outline"
                icon-left="lock"
                disabled
                >{{ t("search.viewTrace") }}</OButton
              >
            </span>
          </OTooltip>
          <template v-else>
            <OSelect
              data-test="log-detail-view-trace-stream-select"
              v-model="searchObj.meta.selectedTraceStream"
              :options="tracesStreams"
              class="w-40! shrink-0"
              :loading="isTracesStreamsLoading"
              :disabled="isTracesStreamsLoading"
              size="sm"
            />
            <OButton
              data-test="log-detail-view-trace-btn"
              size="xs"
              variant="outline"
              icon-left="account-tree"
              :disabled="pageLoading"
              @click="viewTrace"
              >{{ t("search.viewTrace") }}</OButton
            >
          </template>
        </div>
        <OSwitch
          v-show="tab === 'table'"
          data-test="log-detail-wrap-values-toggle-btn"
          v-model="shouldWrapValues"
          :label="t('common.wrap')"
          size="sm"
          @update:model-value="toggleWrapLogDetails"
        />
      </div>
    </div>

    <OSeparator />

    <div
      :class="[
        'relative flex min-h-0 flex-1 flex-col',
        tab.startsWith('correlated-') ? 'full-height-panels overflow-hidden' : 'overflow-y-auto',
      ]"
      :aria-busy="pageLoading ? 'true' : undefined"
    >
      <div
        v-if="pageLoading"
        class="bg-dialog-bg/80 text-text-secondary absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 text-sm"
        data-test="log-detail-page-loading"
      >
        <OSpinner size="lg" />
        <span>{{ t("logs.rowNav.loadingPage", { page: pageLoadingPage }) }}</span>
      </div>
      <CorrelationServiceHeader
        v-if="showCorrelationHeader"
        class="px-page-edge border-card-glass-border shrink-0 border-b border-solid py-2"
        :service-name="correlationProps.serviceName"
        :display-service-name="correlationProps.displayServiceName"
        :service-display="correlationProps.serviceDisplay"
        :scope="correlationScope"
        :instance-version="correlationVersion"
        :time-range="correlationProps.timeRange"
        :trace-stream="correlationTraceInfo?.stream_name"
        @close="closeTable"
      />
      <OTabPanels
        data-test="log-detail-tab-container"
        v-model="tab"
        keep-alive
        grow
        :class="tab.startsWith('correlated-') ? 'overflow-hidden!' : 'overflow-y-auto!'"
      >
        <OTabPanel v-for="lt in leadingTabs" :key="lt.name" :name="lt.name">
          <slot :name="`panel-${lt.name}`" />
        </OTabPanel>
        <OTabPanel name="json">
          <OCardSection data-test="log-detail-json-content" class="px-page-edge mb-6 pt-2">
            <JsonPreview
              :value="rowData"
              show-copy-button
              copy-in-place
              mode="sidebar"
              hide-view-related
              hide-view-trace
              :hide-search-term-actions="embedded"
              :hide-add-field-to-table="embedded"
              :highlight-query="highlightQuery"
              :should-wrap-values="shouldWrapValues"
              @add-field-to-table="addFieldToTable"
              @add-search-term="toggleIncludeSearchTerm"
              @view-trace="viewTrace"
              :door-context="recordDoorBase"
              :bound-org="doorBoundOrg"
              @closeTable="closeTable"
              @show-correlation="showCorrelation"
            />
          </OCardSection>
        </OTabPanel>
        <OTabPanel name="table">
          <OCardSection
            class="px-page-edge mb-6 py-[0.675rem]"
            data-test="log-detail-table-content"
          >
            <div v-if="rowData.length == 0" class="max-w-87.5 pt-3">
              {{ t("logs.detailTable.noDataAvailable") }}
            </div>
            <OTable
              v-else
              data-test="log-detail-table"
              :data="tableRows"
              :columns="tableColumns"
              row-key="_rowKey"
              row-class="group/detail-row"
              pagination="none"
              :row-height="24"
              :default-columns="false"
              :show-global-filter="false"
              :global-filter="detailSearchQuery"
              class="o2-table o2-schema-table log-detail-source-table border-card-glass-border w-full border border-solid"
            >
              <template #toolbar>
                <OSearchInput
                  v-model="detailSearchQuery"
                  data-test="log-detail-table-search-input"
                  class="flex-1"
                  :placeholder="t('common.search')"
                />
              </template>
              <template #cell-field="{ value }">
                <!-- `log-key` (assets/styles/log-highlighting.css) is the same class the
                     JSON tab puts on its keys, so both tabs stay one color in both themes. -->
                <span
                  :data-test="`log-detail-${value}-key`"
                  class="log-key text-text-secondary! text-left"
                >
                  {{ value }}
                </span>
              </template>

              <template #cell-value="{ row }">
                <div class="text-left" :class="!shouldWrapValues ? 'ellipsis' : ''">
                  <div class="flex items-start gap-2">
                    <ODropdown
                      v-model:open="tableDropdownOpenMap[row.field]"
                      side="bottom"
                      align="start"
                    >
                      <template #trigger>
                        <OButton
                          :data-test="`log-details-include-exclude-field-btn-${row.field}`"
                          size="icon-xs"
                          variant="ghost"
                          class="h-5! min-h-5! w-5! min-w-5! p-0! align-middle"
                          :aria-label="t('logs.detailTable.addIcon')"
                          :icon-left="
                            tableDropdownOpenMap[row.field] ? 'arrow-drop-up' : 'arrow-drop-down'
                          "
                        >
                          <OTooltip :content="t('logs.detailTable.addIcon')" />
                        </OButton>
                      </template>
                      <ODropdownItem
                        v-if="
                          isFilterableLogField(
                            row.field,
                            searchObj.data.stream.selectedStreamFields,
                          )
                        "
                        data-test="log-details-include-field-btn"
                        @select="toggleIncludeSearchTerm(row.field, row.value, 'include')"
                      >
                        <template #icon-left><EqualIcon class="size-2.5" /></template>
                        {{ t("common.include") }}
                      </ODropdownItem>
                      <ODropdownItem
                        v-if="
                          isFilterableLogField(
                            row.field,
                            searchObj.data.stream.selectedStreamFields,
                          )
                        "
                        data-test="log-details-exclude-field-btn"
                        @select="toggleExcludeSearchTerm(row.field, row.value, 'exclude')"
                      >
                        <template #icon-left><NotEqualIcon class="size-2.5" /></template>
                        {{ t("common.exclude") }}
                      </ODropdownItem>
                      <template
                        v-if="row.field !== store.state.zoConfig.timestamp_column && !embedded"
                      >
                        <ODropdownItem
                          v-if="
                            !searchObj.data.stream.selectedFields.includes(row.field.toString())
                          "
                          data-test="log-details-include-field-btn"
                          @select="addFieldToTable(row.field.toString())"
                          icon-left="visibility"
                        >
                          {{ t("common.addFieldToTable") }}
                        </ODropdownItem>
                        <ODropdownItem
                          v-else
                          data-test="log-details-include-field-btn"
                          @select="addFieldToTable(row.field.toString())"
                          icon-left="visibility-off"
                        >
                          {{ t("common.removeFieldFromTable") }}
                        </ODropdownItem>
                      </template>
                      <!-- Cross-link options -->
                      <template v-if="getCrossLinksForField(row.field).length > 0">
                        <ODropdownSeparator />
                        <ODropdownItem
                          v-for="crossLink in getCrossLinksForField(row.field)"
                          :key="crossLink.name"
                          :data-test="`log-details-cross-link-${crossLink.name}`"
                          @select.stop="openCrossLink(crossLink.resolvedUrl)"
                          icon-left="open-in-new"
                        >
                          {{ crossLink.name }}
                        </ODropdownItem>
                      </template>
                      <AiEntryButton
                        v-bind="fieldDoor(row.field, row.value)"
                        appearance="menu-item"
                        reveal
                        @opened="closeOnAdd"
                      />
                      <AiEntryButton
                        v-bind="regexDoor(row.field, row.value)"
                        appearance="menu-item"
                      />
                    </ODropdown>
                    <pre
                      :data-test="`log-detail-${row.field}-value`"
                      class="m-0 inline min-w-0 flex-1 p-0 font-mono font-normal wrap-break-word"
                      :class="
                        !shouldWrapValues
                          ? 'overflow-hidden text-ellipsis whitespace-nowrap'
                          : 'whitespace-pre-wrap'
                      "
                    ><ChunkedContent
                      v-if="getContentSize(row.value) > 50000"
                      :data="row.value"
                      :field-key="`detail_${row.field}`"
                      :query-string="scopeHighlightQuery(highlightQuery, row.field)"
                      :simple-mode="false"
                    /><LogsHighLighting
                      v-else
                      :data="getDisplayValue(row.field, row.value)"
                      :show-braces="false"
                      :query-string="scopeHighlightQuery(highlightQuery, row.field)"
                    /></pre>
                    <!-- Collapsed, not display:none, so Tab still reaches these buttons and the focus reveals them. -->
                    <div
                      class="-ms-2 flex max-w-0 shrink-0 items-center gap-0.5 overflow-hidden opacity-0 group-hover/detail-row:ms-0 group-hover/detail-row:max-w-none group-hover/detail-row:opacity-100 group-has-[:focus-visible]/detail-row:ms-0 group-has-[:focus-visible]/detail-row:max-w-none group-has-[:focus-visible]/detail-row:opacity-100 max-md:hidden"
                      :data-test="`log-details-row-actions-${row.field}`"
                    >
                      <template
                        v-if="
                          isFilterableLogField(
                            row.field,
                            searchObj.data.stream.selectedStreamFields,
                          )
                        "
                      >
                        <OButton
                          variant="ghost-primary"
                          size="icon"
                          class="size-5!"
                          :aria-label="t('common.include')"
                          :data-test="`log-details-row-include-${row.field}`"
                          @click="toggleIncludeSearchTerm(row.field, row.value, 'include')"
                        >
                          <OIcon name="" class="h-2.5! w-2.5!"><EqualIcon /></OIcon>
                          <OTooltip :content="t('common.include')" />
                        </OButton>
                        <OButton
                          variant="ghost-primary"
                          size="icon"
                          class="size-5!"
                          :aria-label="t('common.exclude')"
                          :data-test="`log-details-row-exclude-${row.field}`"
                          @click="toggleExcludeSearchTerm(row.field, row.value, 'exclude')"
                        >
                          <OIcon name="" class="h-2.5! w-2.5!"><NotEqualIcon /></OIcon>
                          <OTooltip :content="t('common.exclude')" />
                        </OButton>
                      </template>
                      <OButton
                        v-if="row.field !== store.state.zoConfig.timestamp_column && !embedded"
                        variant="ghost-primary"
                        size="icon"
                        class="size-5!"
                        :aria-label="columnLabel(row.field)"
                        :data-test="`log-details-row-column-${row.field}`"
                        @click="addFieldToTable(row.field.toString())"
                      >
                        <OIcon
                          :name="isTableColumn(row.field) ? 'visibility-off' : 'visibility'"
                          size="sm"
                        />
                        <OTooltip :content="columnLabel(row.field)" />
                      </OButton>
                    </div>
                  </div>
                </div>
              </template>
            </OTable>
          </OCardSection>
        </OTabPanel>

        <!-- Correlated Logs Tab Panel (Custom Component) -->
        <OTabPanel name="correlated-logs" stretch>
          <LicenseDeniedState v-if="correlationLicenseLocked" :features="['correlation']" />
          <CorrelatedLogsTable
            v-else-if="correlationProps"
            :service-name="correlationProps.serviceName"
            :matched-dimensions="correlationProps.matchedDimensions"
            :additional-dimensions="correlationProps.additionalDimensions"
            :matched-set-id="correlationProps.matchedSetId"
            :chip-dimensions="correlationProps.chipDimensions"
            :source-event="correlationProps.sourceEvent"
            :log-streams="correlationProps.logStreams"
            :source-stream="correlationProps.sourceStream"
            :source-type="correlationProps.sourceType"
            :available-dimensions="correlationProps.availableDimensions"
            :semantic-groups="correlationProps.semanticGroups"
            :fts-fields="correlationProps.ftsFields"
            :time-range="correlationProps.timeRange"
            :hide-view-related-button="true"
            :hide-search-term-actions="false"
            :hide-dimension-filters="true"
            :hide-reset-filters-button="true"
            @addSearchTerm="addSearchTerm"
          />
          <!-- Loading/Empty state when no data -->
          <div v-else class="flex h-full items-center justify-center py-20">
            <div class="text-center">
              <OSpinner
                v-if="correlationLoading"
                size="lg"
                class="mb-4"
                data-test="logs-correlation-loading-indicator"
              />
              <div v-else-if="correlationError" class="text-status-error-text text-compact">
                {{ correlationError }}
              </div>
              <div v-else class="text-text-secondary text-compact">
                {{ t("correlation.clickToLoadLogs") }}
              </div>
            </div>
          </div>
        </OTabPanel>

        <!-- Correlated Metrics Tab Panel -->
        <OTabPanel name="correlated-metrics" stretch>
          <LicenseDeniedState v-if="correlationLicenseLocked" :features="['correlation']" />
          <TelemetryCorrelationDashboard
            v-else-if="correlationProps"
            mode="embedded-tabs"
            external-active-tab="metrics"
            :service-name="correlationProps.serviceName"
            :display-service-name="correlationProps.displayServiceName"
            :service-display="correlationProps.serviceDisplay"
            :matched-dimensions="correlationProps.matchedDimensions"
            :additional-dimensions="correlationProps.additionalDimensions"
            :matched-set-id="correlationProps.matchedSetId"
            :chip-dimensions="correlationProps.chipDimensions"
            :source-event="correlationProps.sourceEvent"
            :metric-streams="correlationProps.metricStreams"
            :log-streams="correlationProps.logStreams"
            :trace-streams="correlationProps.traceStreams"
            :source-stream="correlationProps.sourceStream"
            :source-type="correlationProps.sourceType"
            :available-dimensions="correlationProps.availableDimensions"
            :fts-fields="correlationProps.ftsFields"
            :time-range="correlationProps.timeRange"
            :hide-dimension-filters="true"
            @close="tab = 'table'"
          />
          <!-- Loading/Empty state when no data -->
          <div v-else class="flex h-full items-center justify-center py-20">
            <div class="text-center">
              <OSpinner
                v-if="correlationLoading"
                size="lg"
                class="mb-4"
                data-test="logs-correlation-loading-indicator"
              />
              <div v-else-if="correlationError" class="text-status-error-text text-compact">
                {{ correlationError }}
              </div>
              <div v-else class="text-text-secondary text-compact">
                {{ t("correlation.clickToLoadMetrics") }}
              </div>
            </div>
          </div>
        </OTabPanel>

        <!-- Correlated Traces Tab Panel -->
        <OTabPanel name="correlated-traces" stretch>
          <LicenseDeniedState v-if="correlationLicenseLocked" :features="['correlation']" />
          <TelemetryCorrelationDashboard
            v-else-if="correlationProps"
            mode="embedded-tabs"
            external-active-tab="traces"
            :shortcuts-active="tab === 'correlated-traces'"
            :service-name="correlationProps.serviceName"
            :display-service-name="correlationProps.displayServiceName"
            :service-display="correlationProps.serviceDisplay"
            :matched-dimensions="correlationProps.matchedDimensions"
            :additional-dimensions="correlationProps.additionalDimensions"
            :matched-set-id="correlationProps.matchedSetId"
            :chip-dimensions="correlationProps.chipDimensions"
            :source-event="correlationProps.sourceEvent"
            :metric-streams="correlationProps.metricStreams"
            :log-streams="correlationProps.logStreams"
            :trace-streams="correlationProps.traceStreams"
            :source-stream="correlationProps.sourceStream"
            :source-type="correlationProps.sourceType"
            :available-dimensions="correlationProps.availableDimensions"
            :fts-fields="correlationProps.ftsFields"
            :time-range="correlationProps.timeRange"
            :hide-dimension-filters="true"
            @close="tab = 'table'"
          />
          <!-- Loading/Empty state when no data -->
          <div v-else class="flex h-full items-center justify-center py-20">
            <div class="text-center">
              <OSpinner
                v-if="correlationLoading"
                size="lg"
                class="mb-4"
                data-test="logs-correlation-loading-indicator"
              />
              <div v-else-if="correlationError" class="text-status-error-text text-compact">
                {{ correlationError }}
              </div>
              <div v-else class="text-text-secondary text-compact">
                {{ t("correlation.clickToLoadTraces") }}
              </div>
            </div>
          </div>
        </OTabPanel>
      </OTabPanels>
    </div>

    <!-- Navigation buttons for log details (show only on JSON/Table tabs; hidden when embedded) -->
    <OSeparator v-if="!embedded && (tab === 'json' || tab === 'table')" />
    <OCardSection
      v-if="!embedded && (tab === 'json' || tab === 'table')"
      class="px-page-edge bg-dialog-bg sticky bottom-0 z-10 py-4"
    >
      <div class="flex flex-nowrap items-center justify-between max-md:flex-wrap max-md:gap-2">
        <div class="w-1/12 max-md:w-auto">
          <OButton
            data-test="log-detail-previous-detail-btn"
            variant="outline"
            size="sm-action"
            :disabled="prevDisabled"
            focusable-unavailable
            :loading="pageLoading && pageLoadingDirection === 'prev'"
            @click="$emit('showPrevDetail', false, true)"
          >
            <OTooltip :content="prevTooltip" shortcut-id="logsPrevRow" />
            <OIcon name="navigate-before" size="sm" class="me-1" />{{ t("common.previous") }}
            <OShortcut
              id="logsPrevRow"
              class="ms-1.5 max-md:hidden"
              data-test="log-detail-previous-detail-btn-kbd"
            />
            <template #unavailable-reason>{{ prevTooltip }}</template>
          </OButton>
        </div>
        <div
          v-show="
            streamType !== 'enrichment_tables' &&
            canSearchAroundStream &&
            hasAggregationQuery == false
          "
          class="flex items-center gap-2 max-md:order-last max-md:basis-full max-md:justify-center"
        >
          <label class="font-semibold whitespace-nowrap">{{ t("common.noOfRecords") }}</label>
          <OSelect
            v-model="selectedRelativeValue"
            :options="recordSizeOptions"
            size="md"
            class="select-noof-records"
            :disabled="pageLoading"
          />
          <OButton
            data-test="logs-detail-table-search-around-btn"
            variant="outline"
            size="sm-action"
            :disabled="pageLoading"
            @click="searchTimeBoxed(rowData, selectedRelativeValue)"
            >{{ t("common.searchAround") }}</OButton
          >
        </div>
        <div class="w-1/12 items-end" style="display: contents">
          <OButton
            data-test="log-detail-next-detail-btn"
            variant="outline"
            size="sm-action"
            :disabled="nextDisabled"
            focusable-unavailable
            :loading="pageLoading && pageLoadingDirection === 'next'"
            @click="$emit('showNextDetail', true, false)"
          >
            <OTooltip :content="nextTooltip" shortcut-id="logsNextRow" />
            {{ t("common.next") }}
            <OShortcut
              id="logsNextRow"
              class="ms-1.5 max-md:hidden"
              data-test="log-detail-next-detail-btn-kbd"
            />
            <OIcon name="navigate-next" size="sm" class="ms-1" />
            <template #unavailable-reason>{{ nextTooltip }}</template>
          </OButton>
        </div>
      </div>
    </OCardSection>
  </div>
</template>

<script lang="ts">
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import {
  defineAsyncComponent,
  defineComponent,
  ref,
  reactive,
  onBeforeMount,
  onMounted,
  computed,
  watch,
  type PropType,
} from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { getImageURL } from "../../utils/zincutils";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import { timestampToTimezoneDate } from "@/utils/timezone";
import JsonPreview from "./JsonPreview.vue";
import O2AIContextAddBtn from "@/components/common/O2AIContextAddBtn.vue";
import LogsHighLighting from "@/components/logs/LogsHighLighting.vue";
import ChunkedContent from "@/components/logs/ChunkedContent.vue";
import { resolveLogSeverity, type KnownLogSeverityLevel } from "@/utils/logs/statusParser";
import useLogSeverity from "@/composables/useLogs/useLogSeverity";
import OTag from "@/lib/core/Badge/OTag.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { resolveBadgeLabel } from "@/lib/core/Badge/badgeGroups";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { searchState } from "@/composables/useLogs/searchState";
import { crossLinkQueryText } from "@/composables/useLogs/freeTextSearch";
import useViewTraceAction from "@/composables/useLogs/useViewTraceAction";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import TelemetryCorrelationDashboard from "@/plugins/correlation/TelemetryCorrelationDashboard.vue";
import CorrelatedLogsTable from "@/plugins/correlation/CorrelatedLogsTable.vue";
import CorrelationServiceHeader from "@/plugins/correlation/CorrelationServiceHeader.vue";
import { useCorrelationScope } from "@/plugins/correlation/useCorrelationVersions";
import { useLocationDimensions } from "@/plugins/correlation/correlationHeader";
import { enrichStreamsWithOverlap } from "@/utils/streamTimeOverlap";
import {
  appliedFilterSql,
  correlationInstance,
  placeFromDimensions,
  rankCorrelatedStreams,
  semanticRecordDimensions,
} from "@/plugins/correlation/correlationVersions";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import OShortcut from "@/lib/core/Shortcut/OShortcut.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import LogLineLinkPopover from "@/plugins/logs/LogLineLinkPopover.vue";
import { lineLinkBusy, useLogLineLink } from "@/composables/useLogs/useLogLineLink";

import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import { isSafeNavigableUrl } from "@/utils/safeUrl";
import { isFilterableLogField, STREAM_NAME_FIELD } from "@/utils/logs/streamNameColumn";
import { scopeHighlightQuery } from "@/composables/useTextHighlighter";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import {
  logFieldBuild,
  addDoorToChat,
  currentUserOrgKey,
  logRowBuild,
  logsDoorBase,
  regexFieldHandoff,
  regexPatternsOpener,
  rowKeyOf,
  useAssistantDoorShown,
  type LogsDoorBase,
} from "@/plugins/logs/logsDoors";
const SEVERITY_BORDER_CLASSES: Record<KnownLogSeverityLevel, string> = {
  emergency: "border-log-severity-emergency-indicator",
  alert: "border-log-severity-alert-indicator",
  critical: "border-log-severity-critical-indicator",
  error: "border-log-severity-error-indicator",
  warning: "border-log-severity-warning-indicator",
  notice: "border-log-severity-notice-indicator",
  info: "border-log-severity-info-indicator",
  debug: "border-log-severity-debug-indicator",
  trace: "border-log-severity-trace-indicator",
  ok: "border-log-severity-ok-indicator",
};

const defaultValue: any = () => {
  return {
    data: {},
  };
};

export default defineComponent({
  name: "SearchDetail",
  components: {
    OSeparator,
    OCardSection,
    OTabs,
    OTab,
    OTabPanels,
    OTabPanel,
    EqualIcon,
    NotEqualIcon,
    JsonPreview,
    O2AIContextAddBtn,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    LogsHighLighting,
    ChunkedContent,
    TelemetryCorrelationDashboard,
    CorrelatedLogsTable,
    LicenseDeniedState,
    CorrelationServiceHeader,
    OButton,
    OSelect,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    OSwitch,
    OSpinner,
    OShortcut,
    OTooltip,
    LogLineLinkPopover,
    OIcon,
    OTable,
    OSearchInput,
    OTag,
    OPopover,
  },
  emits: [
    "showPrevDetail",
    "showNextDetail",
    "add:searchterm",
    "remove:searchterm",
    "search:timeboxed",
    "add:table",
    "view-trace",
    "closeTable",
    "show-correlation",
    "load-correlation", // New event for lazy loading correlation data
    "update:tab",
  ],
  props: {
    /** The org the host loaded this row under; its doors carry it so a stale row is refused. */
    boundOrg: {
      type: String,
      default: undefined,
    },
    modelValue: {
      type: Object,
      default: () => defaultValue(),
    },
    currentIndex: {
      type: Number,
      required: true,
    },
    totalLength: {
      type: Number,
      required: true,
    },
    streamType: {
      type: String,
      default: "logs",
    },
    /** The page the record doors describe; defaults to the Logs search (the dashboard cell drawer passes its own). */
    doorContext: {
      type: Function as PropType<() => LogsDoorBase>,
      default: undefined,
    },
    highlightQuery: {
      type: String,
      default: "",
    },
    correlationProps: {
      type: Object,
      default: null,
    },
    correlationLoading: {
      type: Boolean,
      default: false,
    },
    correlationError: {
      type: String,
      default: null,
    },
    initialTab: {
      type: String,
      default: "json",
    },
    // Host-injected leading tabs (e.g. an Insights tab) rendered before JSON via a
    // `#panel-<name>` slot; lets a consumer present one unified tab bar when embedded.
    leadingTabs: {
      type: Array as PropType<
        Array<{ name: string; label: any; dataTest?: string; icon?: string }>
      >,
      default: () => [],
    },
    // Built-in tabs a host leaves out (e.g. the Metrics Explorer drops "correlated-metrics").
    hiddenTabs: {
      type: Array as PropType<string[]>,
      default: () => [],
    },
    // Embedded mode: the host owns navigation, so hide the built-in prev/next footer.
    embedded: {
      type: Boolean,
      default: false,
    },
    hasPrevPage: {
      type: Boolean,
      default: false,
    },
    hasNextPage: {
      type: Boolean,
      default: false,
    },
    pageLoading: {
      type: Boolean,
      default: false,
    },
    pageLoadingDirection: {
      type: String as PropType<"next" | "prev" | null>,
      default: null,
    },
    pageLoadingPage: {
      type: Number,
      default: 0,
    },
    navDisabledReason: {
      type: String as PropType<"resultsChanged" | "notInPage" | "loading" | null>,
      default: null,
    },
    pageEdgeReason: {
      type: String as unknown as PropType<I18nText | null>,
      default: null,
    },
  },
  methods: {
    toggleIncludeSearchTerm(
      field: string | number,
      field_value: string | number | boolean,
      action: string,
    ) {
      this.$emit("add:searchterm", field, field_value, action);
    },
    toggleExcludeSearchTerm(
      field: string | number,
      field_value: string | number | boolean,
      action: string,
    ) {
      this.$emit("add:searchterm", field, field_value, action);
    },
    searchTimeBoxed(rowData: any, size: number) {
      this.$emit("search:timeboxed", {
        key: rowData[this.store.state.zoConfig.timestamp_column],
        size: size,
        body: rowData,
      });
    },
  },
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const rowData: any = ref({});
    const router = useRouter();
    const store = useStore();
    const tableDropdownOpenMap = reactive<Record<string, boolean>>({});
    const tab = ref(props.initialTab || "json");
    // Must precede the immediate initialTab watcher, which reads it during setup.
    const correlationAccess = computed(() =>
      checkFeatureAccess("correlation", buildFeatureGateContext(store.state.zoConfig)),
    );
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
    const { locked: correlationLicenseLocked, lockedReason: correlationLockedReason } =
      useLicenseLock("correlation");
    const showCorrelationHeader = computed(
      () => !!props.correlationProps && tab.value.startsWith("correlated-"),
    );
    // The instance reads use the trace stream the correlated Traces tab opens first.
    const correlationTraceInfo = computed(() => {
      const streams = props.correlationProps?.traceStreams ?? [];
      const range = props.correlationProps?.timeRange;
      const sorted = range
        ? rankCorrelatedStreams(
            enrichStreamsWithOverlap(streams, "traces", range, store.state.streams),
          )
        : streams;
      return sorted[0];
    });
    const correlationLocationIds = useLocationDimensions(
      computed(() => store.state.selectedOrganization?.identifier || ""),
      showCorrelationHeader,
    );
    const { scope: correlationScope, instanceVersion: correlationVersion } = useCorrelationScope({
      org: computed(() => store.state.selectedOrganization?.identifier || ""),
      user: computed(() => store.state.userInfo?.email || ""),
      displayName: computed(() => props.correlationProps?.displayServiceName),
      displaySource: computed(() => props.correlationProps?.serviceDisplay?.display_source),
      place: computed(() =>
        placeFromDimensions(
          [
            props.correlationProps?.chipDimensions,
            props.correlationProps?.matchedDimensions,
            props.correlationProps?.additionalDimensions,
            props.correlationProps?.availableDimensions,
          ],
          props.correlationProps?.semanticGroups ?? [],
          correlationLocationIds.value,
        ),
      ),
      enabled: showCorrelationHeader,
      traceStream: computed(() => correlationTraceInfo.value?.stream_name as string | undefined),
      traceFilter: computed(() => appliedFilterSql(correlationTraceInfo.value)),
      instance: computed(() =>
        correlationInstance(
          correlationTraceInfo.value,
          [
            props.correlationProps?.chipDimensions,
            props.correlationProps?.matchedDimensions,
            props.correlationProps?.additionalDimensions,
            semanticRecordDimensions(
              props.correlationProps?.availableDimensions,
              props.correlationProps?.semanticGroups ?? [],
            ),
          ],
          props.correlationProps?.semanticGroups ?? [],
          correlationLocationIds.value,
        ),
      ),
      logTime: computed(() => {
        const at = Number(props.correlationProps?.sourceEvent?.timestamp);
        return Number.isFinite(at) && at > 0 ? at : undefined;
      }),
    });

    const selectedRelativeValue = ref<number>(10);
    const recordSizeOptions = ref<Array<{ label: I18nText; value: number }>>([
      { label: raw("10"), value: 10 },
      { label: raw("20"), value: 20 },
      { label: raw("50"), value: 50 },
      { label: raw("100"), value: 100 },
      { label: raw("200"), value: 200 },
      { label: raw("500"), value: 500 },
      { label: raw("1000"), value: 1000 },
    ]);
    const shouldWrapValues: any = ref(true);
    const { searchObj } = searchState();
    const { lineLinkState, copyLineLink } = useLogLineLink();
    const lineLink = computed(() => lineLinkState(props.modelValue));
    const lineLinkTooltip = computed(() =>
      props.pageLoading
        ? t("logs.rowNav.loadingPage", { page: props.pageLoadingPage })
        : lineLink.value.kind === "disabled"
          ? lineLink.value.reason
          : t("search.linePermalink.copyLinkTooltip"),
    );

    // The View Trace action is rendered in this component's header row (not
    // inside JsonPreview) so it stays reachable from every tab. Gate on
    // `modelValue`, which is a prop and therefore available during setup —
    // `rowData` is only filled by the async created() hook below.
    const {
      tracesStreams,
      isTracesStreamsLoading,
      showViewTraceBtn,
      tracesLocked,
      tracesLockedReason,
      setViewTraceBtn: setViewTraceBtnFor,
    } = useViewTraceAction(t, searchObj);

    watch(
      () => props.modelValue,
      (record) => {
        setViewTraceBtnFor(record);
      },
      { immediate: true },
    );
    const { fnParsedSQL, hasAggregation } = logsUtils();

    // Watch for initialTab prop changes to update tab
    watch(
      () => props.initialTab,
      (newInitialTab) => {
        // Defense in depth: a locked correlation tab is disabled in the UI,
        // but a caller could still pass one directly as `initialTab`.
        if (
          newInitialTab &&
          newInitialTab.startsWith("correlated-") &&
          !correlationAccess.value.allowed
        ) {
          return;
        }
        if (newInitialTab) {
          tab.value = newInitialTab;
        }
      },
      { immediate: true }, // Run on mount to handle initial tab
    );

    // Watch for rowData to become available and trigger correlation load if needed
    watch(
      rowData,
      (newRowData) => {
        // If tab is correlation and data not loaded, trigger load once rowData is available
        if (
          newRowData &&
          Object.keys(newRowData).length > 0 &&
          tab.value.startsWith("correlated-") &&
          correlationAccess.value.allowed &&
          !correlationLicenseLocked.value &&
          !props.correlationProps
        ) {
          // Emit the original modelValue (not flattened rowData) as it has _timestamp
          emit("load-correlation", props.modelValue);
        }
      },
      { deep: true },
    );

    // Watch for tab changes - load correlation data when user clicks a correlation tab
    watch(tab, (newTab, oldTab) => {
      const isCorrelationTab = newTab.startsWith("correlated-");

      // Defense in depth: `onTabChange` is what actually keeps a locked
      // correlation tab from becoming active on click, but `tab` could still
      // be reassigned programmatically/via devtools — bounce back rather
      // than load data.
      if (isCorrelationTab && !correlationAccess.value.allowed) {
        tab.value = oldTab && !oldTab.startsWith("correlated-") ? oldTab : "json";
        return;
      }
      emit("update:tab", newTab);

      // Only emit if switching TO a correlation tab AND we don't have data yet
      // Skip if this is the initial load (oldTab is undefined) as rowData watcher handles it
      if (
        isCorrelationTab &&
        !correlationLicenseLocked.value &&
        !props.correlationProps &&
        oldTab !== undefined &&
        rowData.value &&
        Object.keys(rowData.value).length > 0
      ) {
        // Emit the original modelValue (not flattened rowData) as it has _timestamp
        emit("load-correlation", props.modelValue);
      }

      // If switching FROM correlation tab back to JSON/Table, we keep the data loaded
      // (tabs persist, data persists until navigation)
    });

    // Table columns
    const tableColumns = [
      {
        id: "field",
        header: t("search.sourceName"),
        accessorKey: "field",
        sortable: false,
        size: 220,
        meta: { align: "left" as const },
      },
      {
        id: "value",
        header: t("search.sourceValue"),
        accessorKey: "value",
        sortable: false,
        size: 1200,
        meta: { align: "left" as const },
      },
    ];

    // Transform rowData object into array of rows
    const detailSearchQuery = ref("");

    const tableRows = computed<
      { _rowKey: string; field: string; value: string | number | boolean }[]
    >(() => {
      return Object.entries(rowData.value).map(([field, value]) => ({
        _rowKey: "field_" + field,
        field,
        value: value as string | number | boolean,
      }));
    });

    let multiStreamFields: any = ref([]);
    let hasAggregationQuery: any = computed(() => {
      let parsedSQL = fnParsedSQL();
      return hasAggregation(parsedSQL?.columns);
    });

    // Search around runs on one stream; with several selected, the hit's _stream_name picks it.
    const canSearchAroundStream = computed(
      () =>
        searchObj.data.stream.selectedStream.length <= 1 || !!rowData.value?.[STREAM_NAME_FIELD],
    );

    const { rowSeverity } = useLogSeverity();
    const severity = computed(() =>
      props.embedded ? resolveLogSeverity(props.modelValue) : rowSeverity(props.modelValue),
    );
    const severityTagLabel = computed(() => {
      const label = resolveBadgeLabel("logLevel", severity.value.level);
      return severity.value.source === "message"
        ? t("logs.severity.inferredLabel", { level: label })
        : label;
    });
    const severityFieldValue = computed(() => {
      const value = severity.value.field ? props.modelValue?.[severity.value.field] : undefined;
      return value === undefined ? "" : `(${String(value)})`;
    });
    const severityBorderClass = computed(() => {
      if (props.embedded) return "";
      const { level } = severity.value;
      if (level === "unknown") return "border-t-3 border-border-default";
      return `border-t-3 border-solid ${SEVERITY_BORDER_CLASSES[level]}`;
    });

    // Check if service streams feature is enabled
    const serviceStreamsEnabled = computed(() => {
      return store.state.zoConfig.service_streams_enabled !== false;
    });

    // OTabs is controlled (`:model-value`), so refusing to advance `tab` here
    // is what keeps a locked correlation tab from becoming active — clicking
    // it opens the upgrade dialog instead of switching.
    function onTabChange(name: string | number) {
      if (String(name).startsWith("correlated-") && !correlationAccess.value.allowed) {
        openUpgradeDialog();
        return;
      }
      tab.value = String(name);
    }

    // Tab bar is drag-to-reorder (same pattern as the home page): the list of
    // tabs that *may* be shown is derived from config, while the user's chosen
    // order lives in localStorage.
    const LS_TAB_ORDER_KEY = "o2_log_detail_tab_order";

    const availableTabs = computed(() => {
      const tabs: DetailTab[] = [
        {
          name: "json",
          label: t("common.json"),
          dataTest: "log-detail-json-tab",
        },
        {
          name: "table",
          label: t("common.table"),
          dataTest: "log-detail-table-tab",
        },
      ];
      if (serviceStreamsEnabled.value) {
        const locked = !correlationAccess.value.allowed || correlationLicenseLocked.value;
        tabs.push(
          {
            name: "correlated-logs",
            label: t("correlation.correlatedLogs"),
            dataTest: "correlated-logs-tab",
            locked,
          },
          {
            name: "correlated-metrics",
            label: t("correlation.correlatedMetrics"),
            dataTest: "correlated-metrics-tab",
            locked,
          },
          {
            name: "correlated-traces",
            label: t("correlation.correlatedTraces"),
            dataTest: "correlated-traces-tab",
            locked,
          },
        );
      }
      return tabs.filter((tab) => !props.hiddenTabs.includes(tab.name));
    });

    type DetailTab = { name: string; label: I18nText; dataTest: string; locked?: boolean };

    const loadTabOrder = (): DetailTab[] => {
      try {
        const saved = window.localStorage.getItem(LS_TAB_ORDER_KEY);
        if (saved) {
          const names: string[] = JSON.parse(saved);
          const ordered = names
            .map((name) => availableTabs.value.find((t) => t.name === name))
            .filter(Boolean) as DetailTab[];
          // Append any tab that is available but missing from the saved order.
          availableTabs.value.forEach((t) => {
            if (!ordered.find((o) => o.name === t.name)) ordered.push(t);
          });
          return ordered;
        }
      } catch {
        /* ignore: fall back to the default tab order */
      }
      return [...availableTabs.value];
    };

    const tabOrder = ref<DetailTab[]>(loadTabOrder());

    // Enterprise/service-stream config arrives asynchronously, so re-sync the
    // order whenever the set of available tabs changes — keeping the user's
    // order and appending anything new.
    watch(
      () => availableTabs.value.map((t) => `${t.name}:${!!t.locked}`).join(","),
      () => {
        const merged: DetailTab[] = [];
        tabOrder.value.forEach((t) => {
          const match = availableTabs.value.find((a) => a.name === t.name);
          if (match) merged.push(match);
        });
        availableTabs.value.forEach((a) => {
          if (!merged.find((m) => m.name === a.name)) merged.push(a);
        });
        tabOrder.value = merged;
      },
    );

    // OTabs reports the intended move (dragged name → target name + which side
    // of the target); we apply it to our own list and persist it.
    const onTabReorder = ({
      from,
      to,
      before = true,
    }: {
      from: string | number;
      to: string | number;
      before?: boolean;
    }) => {
      if (from === to) return;
      const order = [...tabOrder.value];
      const fromIdx = order.findIndex((t) => t.name === from);
      if (fromIdx === -1) return;

      const [moved] = order.splice(fromIdx, 1);
      // Recompute the target index after removal, then insert on the chosen side.
      let toIdx = order.findIndex((t) => t.name === to);
      if (toIdx === -1) return;
      if (!before) toIdx += 1;
      order.splice(toIdx, 0, moved);

      tabOrder.value = order;
      window.localStorage.setItem(LS_TAB_ORDER_KEY, JSON.stringify(order.map((t) => t.name)));
    };

    onMounted(() => emit("update:tab", tab.value));

    const NAV_DISABLED_KEYS = {
      resultsChanged: "logs.rowNav.resultsChanged",
      notInPage: "logs.rowNav.notInPage",
      loading: "logs.rowNav.loadingResults",
    } as const;

    const atFirst = computed(() => props.currentIndex <= 0 && !props.hasPrevPage);
    const atLast = computed(
      () => props.currentIndex >= props.totalLength - 1 && !props.hasNextPage,
    );
    const prevDisabled = computed(
      () => props.pageLoading || !!props.navDisabledReason || atFirst.value,
    );
    const nextDisabled = computed(
      () => props.pageLoading || !!props.navDisabledReason || atLast.value,
    );

    const navTooltip = (atEdge: boolean, fallback: I18nText, edge: I18nText): I18nText => {
      if (props.pageLoading) return t("logs.rowNav.loadingPage", { page: props.pageLoadingPage });
      if (props.navDisabledReason) return t(NAV_DISABLED_KEYS[props.navDisabledReason]);
      if (atEdge) return props.pageEdgeReason ?? edge;
      return fallback;
    };
    const prevTooltip = computed(() =>
      navTooltip(atFirst.value, t("logs.rowNav.previousLog"), t("traces.rowNav.firstResult")),
    );
    const nextTooltip = computed(() =>
      navTooltip(atLast.value, t("logs.rowNav.nextLog"), t("traces.rowNav.lastResult")),
    );

    onBeforeMount(() => {
      if (window.localStorage.getItem("wrap-log-details") === null) {
        window.localStorage.setItem("wrap-log-details", "true");
      }
      shouldWrapValues.value = window.localStorage.getItem("wrap-log-details") === "true";

      searchObj.data.stream.selectedStreamFields.forEach((item: any) => {
        if (item.streams.length == searchObj.data.stream.selectedStream.length) {
          multiStreamFields.value.push(item.name);
        }
      });
    });

    const toggleWrapLogDetails = () => {
      window.localStorage.setItem("wrap-log-details", shouldWrapValues.value ? "true" : "false");
    };

    const flattenJSONObject = (obj: any, param: string) => {
      let newObj: any = {};
      for (let key in obj) {
        if (typeof obj[key] === "object") {
          // let childJSON = JSON.stringify(obj[key]);
          // let unflatten = flattenJSONObject(obj[key], key + ".");
          newObj = {
            ...newObj,
            ...flattenJSONObject(obj[key], param + key + "."),
          };
        } else {
          newObj[param + key] = obj[key];
        }
      }
      return newObj;
    };

    const isTableColumn = (field: string | number) =>
      searchObj.data.stream.selectedFields.includes(String(field));

    const columnLabel = (field: string | number) =>
      isTableColumn(field) ? t("common.removeFieldFromTable") : t("common.addFieldToTable");

    const addFieldToTable = (value: string) => {
      emit("add:table", value);
    };

    // Cross-linking: get all matching cross-links for a field
    const getCrossLinksForField = (
      fieldName: string,
    ): Array<{ name: string; resolvedUrl: string }> => {
      if (!store.state.zoConfig?.enable_cross_linking) return [];

      const crossLinks = searchObj.data.crossLinks;
      if (!crossLinks) return [];

      const { stream_links = [], org_links = [] } = crossLinks;

      const aliasToOriginal: Record<string, string> = {};
      for (const link of [...stream_links, ...org_links]) {
        for (const f of link.fields || []) {
          if (f.alias) aliasToOriginal[f.alias] = f.name;
        }
      }

      const originalFieldName = aliasToOriginal[fieldName] || fieldName;
      const fieldValue = rowData.value?.[fieldName];

      const streamCoveredFields = new Set<string>();
      for (const link of stream_links) {
        for (const f of link.fields || []) {
          if (f.alias) streamCoveredFields.add(f.name);
        }
      }

      const results: Array<{ name: string; resolvedUrl: string }> = [];

      for (const link of stream_links) {
        if (link.fields?.some((f: any) => f.name === originalFieldName && f.alias)) {
          const resolved = resolveCrossLinkUrl(link.url, originalFieldName, fieldValue);
          results.push({ name: link.name, resolvedUrl: resolved });
        }
      }

      if (!streamCoveredFields.has(originalFieldName)) {
        for (const link of org_links) {
          if (link.fields?.some((f: any) => f.name === originalFieldName && f.alias)) {
            const resolved = resolveCrossLinkUrl(link.url, originalFieldName, fieldValue);
            results.push({ name: link.name, resolvedUrl: resolved });
          }
        }
      }

      return results;
    };

    const resolveCrossLinkUrl = (
      urlTemplate: string,
      fieldName: string,
      fieldValue: any,
    ): string => {
      const startTime = searchObj.data.datetime?.startTime || 0;
      const endTime = searchObj.data.datetime?.endTime || 0;
      const query = crossLinkQueryText(searchObj, store.state.zoConfig);

      return urlTemplate
        .replace(/\$\{field\.__name\}/g, encodeURIComponent(String(fieldName)))
        .replace(/\$\{field\.__value\}/g, encodeURIComponent(String(fieldValue ?? "")))
        .replace(/\$\{start_time\}/g, String(startTime))
        .replace(/\$\{end_time\}/g, String(endTime))
        .replace(/\$\{query\}/g, encodeURIComponent(query))
        .replace(/\$\{query_encoded\}/g, btoa(query));
    };

    const openCrossLink = (url: string) => {
      // Guard the RESOLVED url — see JsonPreview.vue's twin for the reasoning.
      if (!isSafeNavigableUrl(url)) return;
      window.open(url, "_blank", "noopener,noreferrer");
    };

    const viewTrace = () => {
      emit("view-trace");
    };

    const loadedOrg = useLoadedOrg(
      () => props.modelValue,
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const doorBoundOrg = computed(() => props.boundOrg ?? loadedOrg.value);
    const recordDoorBase = (): LogsDoorBase =>
      props.doorContext?.() ?? logsDoorBase(searchObj, store.state, rowData.value);
    // As on main, Add opens the chat and closes the drawer.
    const closeOnAdd = (result: { ok: boolean }) => {
      if (result.ok) emit("closeTable");
    };
    const assistantDoorsShown = useAssistantDoorShown();
    const userOrgKey = currentUserOrgKey();
    const addRecordToChat = async () =>
      closeOnAdd(
        await addDoorToChat(
          {
            entryKind: "object_verb",
            boundOrg: doorBoundOrg.value,
            objectKind: "log_row",
            build: logRowBuild(recordDoorBase, { ...rowData.value }),
          },
          userOrgKey,
        ),
      );
    const fieldDoor = (field: string, value: unknown) => ({
      verb: "add_to_chat" as const,
      entryKind: "object_verb" as const,
      boundOrg: doorBoundOrg.value,
      objectKind: "log_field" as const,
      label: t("assistant.entry.addField"),
      tooltip: t("assistant.entry.tooltip.add"),
      dataTest: "ai-entry-log-field-add" as const,
      build: logFieldBuild(recordDoorBase, String(field), value, { ...rowData.value }),
      objectKey: `${rowKeyOf(rowData.value)}:${String(field)}`,
    });
    // The regex drawer receives the prompt in its own dock; the sidebar never also gets it.
    const regexDoor = (field: string, value: unknown) => ({
      verb: "ask" as const,
      entryKind: "object_verb" as const,
      boundOrg: props.boundOrg ?? loadedOrg.value,
      objectKind: "log_field" as const,
      label: t("assistant.entry.createRegex"),
      tooltip: t("assistant.entry.tooltip.createRegex"),
      dataTest: "ai-entry-regex-field-ask" as const,
      build: () => undefined,
      handoff: () => regexFieldHandoff(recordDoorBase(), String(field), value, openRegexPatterns),
    });
    const openRegexPatterns = regexPatternsOpener(store, router, () => emit("closeTable"));

    const addSearchTerm = (
      field: string | number,
      fieldValue: string | number | boolean,
      action: string,
    ) => {
      emit("add:searchterm", field, fieldValue, action);
    };

    const closeTable = () => {
      emit("closeTable");
    };

    const showCorrelation = () => {
      // Emit the original modelValue (not flattened rowData) as it has _timestamp
      emit("show-correlation", props.modelValue);
    };

    const getContentSize = (data: any): number => {
      if (data === null || data === undefined) return 0;
      if (typeof data === "string") return data.length;
      if (typeof data === "object") {
        try {
          return JSON.stringify(data).length;
        } catch {
          return 0;
        }
      }
      return String(data).length;
    };

    // Display-only: render the timestamp column in a human-readable format in
    // the user-selected timezone (same representation as the traces detail
    // sidebar). The raw value is kept intact for include/exclude search terms
    // and all other field actions.
    const getDisplayValue = (field: string | number, value: any): any => {
      if (
        field === store.state.zoConfig.timestamp_column &&
        value !== null &&
        value !== undefined &&
        value !== "" &&
        !isNaN(Number(value))
      ) {
        return timestampToTimezoneDate(
          Number(value) / 1000,
          store.state.timezone,
          "MMM dd, yyyy HH:mm:ss.SSS ZZZ",
        );
      }
      return value;
    };

    return {
      t,
      raw,
      store,
      router,
      lineLink,
      lineLinkTooltip,
      lineLinkBusy,
      copyLineLink,
      rowData,
      tab,
      prevDisabled,
      nextDisabled,
      prevTooltip,
      nextTooltip,
      flattenJSONObject,
      selectedRelativeValue,
      recordSizeOptions,
      getImageURL,
      tableDropdownOpenMap,
      isFilterableLogField,
      shouldWrapValues,
      toggleWrapLogDetails,
      addFieldToTable,
      isTableColumn,
      columnLabel,
      getCrossLinksForField,
      openCrossLink,
      searchObj,
      multiStreamFields,
      viewTrace,
      tracesStreams,
      isTracesStreamsLoading,
      showViewTraceBtn,
      tracesLocked,
      tracesLockedReason,
      hasAggregationQuery,
      canSearchAroundStream,
      scopeHighlightQuery,
      doorBoundOrg,
      recordDoorBase,
      assistantDoorsShown,
      addRecordToChat,
      fieldDoor,
      addSearchTerm,
      closeTable,
      closeOnAdd,
      showCorrelation,
      showCorrelationHeader,
      correlationScope,
      correlationVersion,
      correlationTraceInfo,
      severity,
      severityTagLabel,
      severityFieldValue,
      severityBorderClass,
      tableColumns,
      tableRows,
      detailSearchQuery,
      serviceStreamsEnabled,
      correlationAccess,
      correlationLicenseLocked,
      correlationLockedReason,
      onTabChange,
      tabOrder,
      onTabReorder,
      getContentSize,
      getDisplayValue,
      regexDoor,
    };
  },
  async created() {
    const newObj = await this.flattenJSONObject(this.modelValue, "");
    this.rowData = newObj;
  },
});
</script>

<style scoped>
/* Roomier 13px JSON in the row detail drawer. */
[data-test^="log-detail-"][data-test$="-value"],
[data-test^="log-detail-"][data-test$="-value"] :deep(.log-highlight) {
  font-size: 0.8125rem;
  line-height: 1.5;
}
/* The drawer header hairline is the only divider; the badge is a 6px chip. */
.searchdetaildialog {
  border-top-width: 0;
}
[data-test="log-detail-severity-badge"] {
  border-radius: var(--radius-default);
  font-size: var(--text-xs);
}
/* Hairline rows only; the token swap reaches OTable's !important row border too. */
.log-detail-source-table {
  --color-card-glass-border: var(--color-table-row-divider);
}
.o2-schema-table :deep(thead th),
.o2-schema-table :deep(tbody td) {
  border-right: none;
}
[data-test="logs-detail-ai-context-btn"] {
  width: 1.75rem;
  height: 1.75rem;
}

/* keep(complex-state): :deep override of the child tab component's panel to fill height */
.full-height-panels :deep(.o-tab-panel) {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.searchdetaildialog {
  width: 85vw;
}

/* keep(lib-override:oselect): reaches into the OSelect-rendered button to size
   the records-per-page control. */
.select-noof-records {
  width: 5rem;
}

.select-noof-records :deep(button[type="button"]) {
  height: 2.25rem;
}

/* keep(lib-override:otable): reaches into the OTable-rendered th/td DOM to
   compress the source table and pin its header; the !important is load-bearing
   against OTable's own row sizing. */
.o2-schema-table :deep(th),
.o2-schema-table :deep(td) {
  height: 0.875rem !important;
  min-height: 0.875rem !important;
  padding: 0.125rem 0.1875rem !important;
}

.o2-schema-table :deep(thead) {
  position: sticky;
  top: 0;
  z-index: 1000;
}

.o2-schema-table :deep(thead th),
.o2-schema-table :deep(tbody td) {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table cell divider must not scale with text or it smears at fractional zoom */
  border-right: 1px solid var(--color-card-glass-border);
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table cell divider must not scale with text or it smears at fractional zoom */
  border-bottom: 1px solid var(--color-card-glass-border);
}

.o2-schema-table :deep(thead th:last-child),
.o2-schema-table :deep(tbody td:last-child) {
  border-right: none;
}

.o2-schema-table :deep(tbody tr:last-child td) {
  border-bottom: none;
}
</style>
