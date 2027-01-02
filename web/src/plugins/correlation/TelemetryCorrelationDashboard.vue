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
  <!-- Dialog Mode -->
  <ODrawer
    data-test="telemetry-correlation-dashboard-drawer"
    bleed
    v-if="props.mode === 'dialog'"
    v-model:open="isOpen"
    side="right"
    :width="90"
    :title="correlatedStreamsTitle(t, titleName)"
    :sub-title="formatTimeRange(timeRange)"
    @update:open="(v) => !v && onClose()"
  >
    <template #header>
      <CorrelationServiceHeader
        :service-name="serviceName"
        :display-service-name="displayServiceName"
        :service-display="serviceDisplay"
        :scope="versionScope"
        :instance-version="versionInstance"
        :time-range="timeRange"
        :trace-stream="sortedTraceStreams[0]?.stream_name"
        @close="onClose"
      />
    </template>

    <!-- Dimensions Display - Stable (matched) and Unstable (additional) -->
    <div class="border-card-glass-border border-b border-solid px-4 py-2">
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-xs font-semibold opacity-70"> {{ t("correlation.filters") }}: </span>
        <div v-for="(value, key) in pendingDimensions" :key="key" class="flex flex-col gap-0.5">
          <div class="flex items-center gap-2">
            <span
              class="text-xs font-semibold"
              :class="unstableDimensionKeys.has(key) ? 'opacity-60' : 'opacity-100'"
            >
              {{ key }}:
            </span>
            <OSelect
              v-model="pendingDimensions[key]"
              :options="getDimensionOptions(key, value)"
              labelKey="label"
              valueKey="value"
              @update:model-value="onPendingDimensionChange"
              class="dimension-dropdown"
              style="min-width: 7.5rem"
            />
            <OTooltip
              v-if="unstableDimensionKeys.has(key)"
              :content="t('correlation.unstableDimensionNote')"
              side="top"
            />
          </div>
          <span
            v-if="key === serviceDimensionKey && serviceFilterNote"
            class="text-text-secondary text-2xs"
            data-test="svcver-correlation-service-note"
            >{{ serviceFilterNote }}</span
          >
        </div>
        <!-- Apply Button -->
        <OButton
          variant="outline"
          size="sm-action"
          :disabled="!hasPendingChanges"
          @click="applyDimensionChanges"
          class="ms-2"
          data-test="apply-dimension-filters"
        >
          {{ t("common.apply") }}
        </OButton>
      </div>
    </div>

    <!-- Source event + chips (dialog mode) -->
    <CorrelationEventHeader
      :source-event="sourceEvent"
      :context-chips="contextChips"
      :subject-chips="isNestedGroupMode ? [] : subjectChips"
      :active-subject="activeSubject"
      @update:active-subject="pickSubject"
      :semantic-groups="chipSemanticGroups"
      :place-scope="headerPlaceScope"
      overflow-mode="responsive"
      :get-subject-button-label="getSubjectButtonLabel"
      :dropped-dimensions="droppedTabDimensions"
    />

    <!-- Tabs (only in dialog mode, hidden in embedded-tabs mode) -->
    <div class="px-page-edge">
      <OTabs v-if="!isEmbeddedTabs" v-model="activeTab" dense bordered align="left">
        <OTab name="logs" :label="t('common.logs')" />
        <OTab name="metrics" :label="t('search.metrics')" />
        <OTab name="traces" :label="t('menu.traces')" />
      </OTabs>
    </div>
    <div class="correlation-content">
      <OTabPanels v-model="activeTab" animated grow scroll="auto">
        <!-- Logs Tab Panel -->
        <OTabPanel name="logs">
          <!-- Refresh Button (dialog mode) -->
          <div
            v-if="logsDashboardData"
            class="border-card-glass-border flex justify-end border-b border-solid p-2"
          >
            <OButton variant="ghost" size="sm-action" @click="loadDashboard" :loading="loading">
              <OIcon name="refresh" size="xs" class="me-1" />
              {{ t("common.refresh") }}
            </OButton>
          </div>

          <!-- Loading State -->
          <div v-if="loading" class="flex h-full flex-col items-center justify-center gap-3 py-20">
            <OSpinner size="sm" />
            <div class="text-sm opacity-70">
              {{ t("correlation.loadingLogs") }}
            </div>
          </div>

          <!-- Logs Dashboard -->
          <RenderDashboardCharts
            v-else-if="logsDashboardData"
            :key="logsDashboardRenderKey"
            :dashboardData="logsDashboardData"
            :currentTimeObj="currentTimeObj"
            :viewOnly="true"
            :allowAlertCreation="false"
            searchType="dashboards"
          />

          <!-- No Logs State -->
          <div v-else class="flex h-full flex-col items-center justify-center py-20">
            <div class="mb-2 text-base font-medium opacity-90">
              {{ t("correlation.noLogsFound") }}
            </div>
            <div class="text-sm opacity-70">
              {{ t("correlation.noLogsDescription") }}
            </div>
          </div>
        </OTabPanel>

        <!-- Metrics Tab Panel -->
        <OTabPanel name="metrics" layout="flex-col" stretch class="min-h-0">
          <!-- Two-column body: sidebar + charts -->
          <OSplitter
            ref="metricsSplitter"
            :model-value="metricListFolded ? 0 : splitterModel"
            :separator="!metricListFolded"
            @update:model-value="splitterModel = $event"
            class="h-full max-h-full min-h-0 w-full flex-1 overflow-hidden"
          >
            <!-- -- Left sidebar -- -->
            <template #before>
              <div
                v-if="!metricListFolded"
                class="bg-surface-overlay @container/metric-sidebar flex h-full min-h-0 flex-col"
              >
                <!-- Search -->
                <div
                  class="dimension-sidebar-search-container border-card-glass-border border-b border-solid px-1.5 py-2"
                >
                  <OSearchInput
                    v-model="metricSearchText"
                    :placeholder="t('search.searchField')"
                    clearable
                  />
                </div>

                <!-- Grouped metric list -->
                <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                <div
                  class="dimension-list-container min-h-0 flex-1 overflow-y-auto px-1.5"
                  style="max-height: calc(100vh - 210px)"
                >
                  <!-- eslint-enable local/no-hardcoded-px -->
                  <template
                    v-if="groupedFilteredMetricStreams.groups.some((g) => g.streams.length > 0)"
                  >
                    <template v-for="group in groupedFilteredMetricStreams.groups" :key="group.id">
                      <template v-if="group.streams.length > 0">
                        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- mouse shortcut for the stretched toggle button inside, which is a Tab stop -->
                        <div
                          class="bg-section-header-bg border-border-default sticky top-0 z-10 flex cursor-pointer items-center justify-between border-b border-solid px-2 py-1.5"
                          @click="toggleGroupCollapse(group.id)"
                        >
                          <!-- Stretched over the row for the keyboard only; its click bubbles to the row's own handler. -->
                          <button
                            type="button"
                            class="rounded-default focus-visible:ring-accent pointer-events-none absolute inset-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                            :aria-label="t(group.labelKey)"
                            :aria-expanded="!collapsedGroups.has(group.id)"
                            data-test="telemetry-correlation-metric-group-toggle"
                          />
                          <div
                            class="text-2xs flex items-center gap-1.5 font-bold tracking-[0.05em] uppercase opacity-75"
                          >
                            <OIcon
                              :name="
                                collapsedGroups.has(group.id) ? 'chevron-right' : 'expand-more'
                              "
                              size="sm"
                              class="me-0.5"
                            />
                            <OIcon
                              v-if="typeof group.icon === 'string'"
                              :name="group.icon"
                              size="xs"
                              class="me-0.5"
                            />
                            <component v-else :is="group.icon" />
                            <span>{{ t(group.labelKey) }}</span>
                            <OTag type="fieldTag" class="ms-1">{{ group.streams.length }}</OTag>
                          </div>
                          <div class="flex gap-1">
                            <OButton
                              variant="ghost"
                              size="chip"
                              @click.stop="selectAllInGroup(group.id)"
                              :disabled="getGroupSelectionState(group.id) === 'all'"
                            >
                              {{ t("correlation.all") }}
                            </OButton>
                            <OButton
                              variant="ghost"
                              size="chip"
                              @click.stop="deselectAllInGroup(group.id)"
                              :disabled="getGroupSelectionState(group.id) === 'none'"
                            >
                              {{ t("common.none") }}
                            </OButton>
                          </div>
                        </div>
                        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the row click is a mouse shortcut; the checkbox inside is the keyboard control -->
                        <div
                          v-for="stream in group.streams"
                          v-show="!collapsedGroups.has(group.id)"
                          :key="stream.stream_name"
                          data-test="telemetry-correlation-metric-stream-item"
                          class="flex cursor-pointer items-center gap-2 border-none! px-2 py-1 hover:bg-[rgba(0,0,0,0.04)] dark:hover:bg-[rgba(255,255,255,0.05)]"
                          @click="toggleMetricStream(stream)"
                        >
                          <div class="flex shrink-0 items-center">
                            <OCheckbox
                              :aria-label="raw(stream.stream_name)"
                              :model-value="
                                selectedMetricStreams.some(
                                  (s) => s.stream_name === stream.stream_name,
                                )
                              "
                              size="xs"
                              @update:model-value="toggleMetricStream(stream)"
                            />
                          </div>
                          <div class="flex min-w-0 flex-1 items-center gap-1.5">
                            <OTruncatedText class="text-text-secondary! cursor-pointer text-sm">{{
                              stream.stream_name
                            }}</OTruncatedText>
                            <OTag
                              v-if="stream.alerts?.length"
                              type="fieldTag"
                              class="shrink-0"
                              :title="alertWatchedBy(stream)"
                              data-test="telemetry-correlation-alert-marker"
                              ><OIcon name="notifications-active" size="xs" class="me-0.5" />{{
                                alertMarkerText(stream)
                              }}</OTag
                            >
                          </div>
                        </div>
                      </template>
                    </template>
                  </template>
                  <div
                    v-else-if="noDataListedStreams.length === 0 && !emptyScope"
                    class="px-2 pt-3 text-center"
                  >
                    <OIcon name="info" size="sm" class="me-1 align-middle" />
                    {{ t("search.noResult") }}
                  </div>
                  <CorrelationNoDataGroup
                    v-model:open="noDataGroupOpen"
                    :streams="noDataListedStreams"
                    :selected-names="selectedMetricNames"
                    @toggle="toggleMetricStream"
                  />
                </div>

                <!-- Footer: selected count -->
                <div
                  v-if="listedMetricCount > 0 && !emptyScope"
                  class="border-card-glass-border flex items-center gap-x-2 gap-y-1 border-t border-solid p-3 text-xs font-normal @max-[16rem]/metric-sidebar:flex-col @max-[16rem]/metric-sidebar:items-start"
                >
                  <span class="shrink-0">{{
                    t("correlation.streamsSelectedCount", {
                      selected: scopedSelectedCount,
                      total: scopedListedNames.size,
                    })
                  }}</span>
                  <span
                    class="ms-auto flex min-h-[1lh] max-w-full min-w-0 @max-[16rem]/metric-sidebar:ms-0"
                  >
                    <span
                      v-if="checkingMetricData"
                      class="text-text-secondary flex min-w-0 items-center gap-1"
                      data-test="telemetry-correlation-checking-data"
                    >
                      <OSpinner size="xs" />
                      <OTruncatedText class="min-w-0">{{
                        t("correlation.checkingMetricData")
                      }}</OTruncatedText>
                    </span>
                  </span>
                </div>
              </div>
            </template>

            <!-- -- Separator -- -->
            <template #separator>
              <div
                class="bg-border-default h-full w-px cursor-col-resize dark:bg-[rgba(255,255,255,0.12)]"
              />
            </template>

            <!-- -- Right area: group tabs + dashboard -- -->
            <template #after>
              <div class="flex h-full flex-col overflow-hidden">
                <div
                  v-if="metricListFolded && listedMetricCount > 0"
                  class="px-page-edge border-card-glass-border shrink-0 border-b border-solid py-1.5"
                >
                  <OButton
                    variant="outline"
                    size="sm"
                    icon-left="tune"
                    data-test="telemetry-correlation-open-metric-selector"
                    @click="showMetricSelector = true"
                    >{{
                      t("correlation.streamsSelectedCount", {
                        selected: scopedSelectedCount,
                        total: scopedListedNames.size,
                      })
                    }}</OButton
                  >
                </div>
                <!-- Outer Pod/Node tabs — only shown in nested K8s mode -->
                <OTabs
                  v-if="isNestedGroupMode"
                  :model-value="activeOuterTab"
                  @update:model-value="pickOuterTab"
                  dense
                  align="left"
                  class="px-page-edge border-card-glass-border shrink-0 border-b border-solid"
                >
                  <OTab v-for="outerGroup in groupDefs" :key="outerGroup.id" :name="outerGroup.id">
                    <div
                      class="flex min-w-0"
                      :class="ownFiltersOnly ? 'items-center gap-2' : 'flex-col items-start'"
                    >
                      <div class="flex items-center gap-1">
                        <OIcon
                          v-if="typeof outerGroup.icon === 'string'"
                          :name="outerGroup.icon"
                          size="xs"
                        />
                        <component v-else :is="outerGroup.icon" />
                        <span class="whitespace-nowrap">{{ t(outerGroup.labelKey) }}</span>
                      </div>
                      <OTruncatedText
                        v-if="outerTabResourceName[outerGroup.id]"
                        class="max-w-40 text-xs leading-tight opacity-75"
                        >{{ outerTabResourceName[outerGroup.id] }}</OTruncatedText
                      >
                    </div>
                  </OTab>
                </OTabs>

                <!-- Group tabs -->
                <OTabs
                  v-if="nonEmptyGroupTabs.length > 0"
                  v-model="activeMetricGroupTab"
                  dense
                  align="left"
                  class="px-page-edge bg-surface-panel border-card-glass-border shrink-0 border-b border-solid"
                >
                  <OTab
                    v-for="group in groupedUniqueMetricStreams.groups.filter((g) =>
                      nonEmptyGroupTabs.includes(g.id),
                    )"
                    :key="group.id"
                    :name="group.id"
                  >
                    <div class="flex items-center gap-1">
                      <OIcon v-if="typeof group.icon === 'string'" :name="group.icon" size="xs" />
                      <component v-else :is="group.icon" />
                      <span>{{ t(group.labelKey) }}</span>
                      <OTag
                        type="tabChip"
                        :value="activeMetricGroupTab === group.id ? 'active' : 'inactive'"
                        class="ms-1"
                        :class="{
                          'opacity-40':
                            (groupedSelectedMetricStreams.byGroup[group.id]?.length ?? 0) === 0,
                        }"
                        >{{ groupedSelectedMetricStreams.byGroup[group.id]?.length ?? 0 }}</OTag
                      >
                    </div>
                  </OTab>
                </OTabs>

                <!-- Dashboard content -->
                <div class="min-h-0 flex-1 overflow-auto">
                  <div v-if="unseenAlertCharts.length" class="hidden" aria-hidden="true">
                    <CorrelationAlertChart
                      v-for="item in unseenAlertCharts"
                      :key="item.chart.key"
                      :stream="item.stream"
                      :chart="item.chart"
                      :firings="item.firings"
                      :time-obj="currentTimeObj.__global"
                      :started-at="alertsStartedAt"
                      :fallback-panel="alertFallbackPanels[item.stream.stream_name]"
                      :semantic-groups="semanticGroups"
                      @empty="
                        (empty: boolean, error: string) =>
                          onAlertChartResult(item.chart.key, empty, error)
                      "
                    />
                  </div>
                  <div
                    v-if="loading"
                    class="flex h-full flex-col items-center justify-center gap-3 py-20"
                  >
                    <OSpinner size="sm" />
                    <div class="text-sm opacity-70">
                      {{
                        t("correlation.loadingMetrics", {
                          count: selectedMetricStreams.length,
                        })
                      }}
                    </div>
                  </div>
                  <div
                    v-else-if="error"
                    class="flex h-full flex-col items-center justify-center py-20"
                  >
                    <div class="mb-2 text-base font-medium opacity-90">
                      {{ t("correlation.metricsError") }}
                    </div>
                    <div class="mb-4 text-sm opacity-70">
                      {{ error || t("correlation.metricsErrorDetails") }}
                    </div>
                    <OButton variant="ghost" size="sm-action" @click="loadDashboard">
                      <OIcon name="refresh" size="xs" class="me-1" />
                      {{ t("correlation.retryButton") }}
                    </OButton>
                  </div>
                  <OEmptyState
                    v-else-if="alertFailureNote"
                    variant="error"
                    size="inline"
                    tone-icon
                    class="h-full"
                    :description="alertFailureNote.description"
                    data-test="telemetry-correlation-alert-failed"
                  >
                    <template #title>
                      <span class="text-status-error-text">{{ alertFailureNote.title }}</span>
                    </template>
                    <template #actions>
                      <OButton
                        variant="outline"
                        size="sm"
                        data-test="telemetry-correlation-alert-failed-retry"
                        @click="retryFailedAlertCharts"
                        ><OIcon name="refresh" size="sm" class="me-1" />{{
                          t("common.retry")
                        }}</OButton
                      >
                    </template>
                  </OEmptyState>
                  <OEmptyState
                    v-else-if="allMetricsNoData"
                    size="inline"
                    icon="info-outline"
                    class="h-full"
                    :title="t('correlation.allNoDataTitle')"
                    :description="allNoDataDescription"
                    data-test="telemetry-correlation-all-no-data"
                  >
                    <template #actions>
                      <OButton
                        variant="outline"
                        size="sm"
                        data-test="telemetry-correlation-all-no-data-show"
                        @click="openNoDataGroup"
                        >{{ t("correlation.allNoDataAction") }}</OButton
                      >
                    </template>
                  </OEmptyState>
                  <div
                    v-else-if="
                      activeAlertCharts.length > 0 || activeDashboardForGroup || showGroupNote
                    "
                    class="flex min-h-full flex-col"
                  >
                    <CorrelationAlertChart
                      v-for="item in activeAlertCharts"
                      :key="item.chart.key"
                      :stream="item.stream"
                      :chart="item.chart"
                      :firings="item.firings"
                      :time-obj="currentTimeObj.__global"
                      :started-at="alertsStartedAt"
                      :fallback-panel="alertFallbackPanels[item.stream.stream_name]"
                      :semantic-groups="semanticGroups"
                      @empty="
                        (empty: boolean, error: string) =>
                          onAlertChartResult(item.chart.key, empty, error)
                      "
                    />
                    <RenderDashboardCharts
                      v-if="activeDashboardForGroup"
                      ref="dashboardChartsRef"
                      :key="activeMetricGroupTab + '_' + groupedDashboardRenderKey"
                      :dashboardData="activeDashboardForGroup"
                      :currentTimeObj="currentTimeObj"
                      :viewOnly="true"
                      :queryActions="metricQueryActions"
                      :allowAlertCreation="false"
                      searchType="dashboards"
                    />
                    <OEmptyState
                      v-else-if="groupNoDataNote"
                      size="inline"
                      icon="info-outline"
                      :class="activeAlertCharts.length > 0 ? 'py-8' : 'flex-1'"
                      :title="groupNoDataNote.title"
                      :description="groupNoDataNote.description"
                      data-test="telemetry-correlation-group-no-data"
                    >
                      <template #actions>
                        <OButton
                          variant="outline"
                          size="sm"
                          data-test="telemetry-correlation-group-no-data-show"
                          @click="openNoDataGroup"
                          >{{ groupNoDataNote.show }}</OButton
                        >
                        <OButton
                          v-if="groupNoDataNote.widen"
                          variant="ghost"
                          size="sm"
                          data-test="telemetry-correlation-group-no-data-widen"
                          @click="widenScope"
                          >{{ groupNoDataNote.widen }}</OButton
                        >
                      </template>
                    </OEmptyState>
                  </div>
                  <div
                    v-else-if="checkingMetricData && selectedMetricStreams.length === 0"
                    class="flex h-full flex-col items-center justify-center gap-3 py-20"
                    data-test="telemetry-correlation-checking-metrics"
                  >
                    <OSpinner size="sm" />
                    <div class="text-sm opacity-70">{{ t("correlation.checkingMetricData") }}</div>
                  </div>
                  <div
                    v-else-if="hasNoMetricStreams"
                    data-test="correlation-no-metric-streams"
                    class="flex h-[calc(100vh-7.5rem)] flex-col items-center justify-center py-20"
                  >
                    <div class="mb-2 text-base font-medium opacity-90">
                      {{
                        titleName
                          ? t("correlation.noMetricStreamsForService", { service: titleName })
                          : t("correlation.noMetricStreams")
                      }}
                    </div>
                    <div class="text-sm opacity-70">
                      {{ t("correlation.noMetricStreamsForServiceDescription") }}
                    </div>
                  </div>
                  <OEmptyState
                    v-else-if="emptyScope"
                    size="inline"
                    icon="search-off"
                    class="h-full"
                    :title="t(emptyScope.titleKey, { service: titleName })"
                    :description="
                      t('correlation.scopeMetricsElsewhere', { tab: t(emptyScope.otherLabelKey) })
                    "
                    data-test="telemetry-correlation-empty-scope"
                  />
                  <div
                    v-else
                    class="flex h-[calc(100vh-7.5rem)] flex-col items-center justify-center py-20"
                  >
                    <div class="mb-2 text-base font-medium opacity-90">
                      {{ t("correlation.noMetrics") }}
                    </div>
                    <div class="text-sm opacity-70">
                      {{ t("correlation.noMetricsDescription") }}
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </OSplitter>
        </OTabPanel>

        <!-- Traces Tab Panel -->
        <OTabPanel name="traces">
          <div class="flex h-full flex-col">
            <CorrelationTracesListHeader
              v-if="showTracesHeader"
              v-model:version="versionFilter"
              :service="titleName"
              :count="tracesLoading || tracesError ? null : tracesForDimensions.length"
              :version-options="versionOptions"
              :locked="tracesLocked"
              :locked-reason="tracesLockedReason"
              @open="openTracesPage"
            />
            <div class="min-h-0 flex-1">
              <!-- Loading State -->
              <div
                v-if="tracesLoading"
                class="flex h-full flex-col items-center justify-center gap-3 py-20"
              >
                <OSpinner size="sm" />
                <div class="text-sm opacity-70">
                  {{ t("correlation.loadingTraces") }}
                </div>
              </div>

              <!-- Error State -->
              <div
                v-else-if="tracesError"
                class="flex h-full flex-col items-center justify-center py-20"
              >
                <div class="mb-2 text-base font-medium opacity-90">
                  {{ t("correlation.tracesError") }}
                </div>
                <div class="mb-4 text-sm opacity-70">
                  {{ tracesError || t("correlation.tracesErrorDetails") }}
                </div>
                <OButton variant="ghost" size="sm-action" @click="loadCorrelatedTraces">
                  <OIcon name="refresh" size="xs" class="me-1" />
                  {{ t("correlation.retryButton") }}
                </OButton>
              </div>

              <!-- Direct Trace Correlation - Full Span List -->
              <div
                v-else-if="traceCorrelationMode === 'direct' && traceSpanList.length > 0"
                class="telemetry-correlation-traces h-full overflow-hidden"
              >
                <TraceDetails
                  mode="embedded"
                  :shortcuts-active="shortcutsActive"
                  :trace-id-prop="extractedTraceId || ''"
                  :stream-name-prop="foundTraceStream || ''"
                  :partial-prop="traceSpansPartial"
                  :span-list-prop="traceSpanList"
                  :start-time-prop="computedTraceStartTime"
                  :end-time-prop="computedTraceEndTime"
                  :correlated-log-stream="
                    sortedLogStreams[0] ? sortedLogStreams[0].stream_name : ''
                  "
                  :show-back-button="false"
                  :show-timeline="false"
                  :show-log-stream-selector="false"
                  :show-share-button="false"
                  :show-close-button="false"
                  :show-expand-button="true"
                  :enable-correlation-links="true"
                  :initial-timeline-expanded="false"
                />
              </div>

              <!-- Dimension-based Correlation - Traces List -->
              <div v-else-if="showTracesList" class="h-full">
                <TracesSearchResultList
                  v-if="tracesForDimensions.length > 0"
                  :hits="tracesForDimensions"
                  :loading="false"
                  :show-header="false"
                  :show-cell-actions="false"
                  :version-column="true"
                  @row-click="openTraceInNewWindow"
                />
                <OEmptyState
                  v-else
                  illustration="trace"
                  :title="t('correlation.noTracesFound')"
                  data-test="correlation-no-traces-for-version"
                />
              </div>

              <!-- No Traces Found State -->
              <div v-else-if="traceCorrelationMode !== null" class="min-h-80">
                <OEmptyState
                  size="hero"
                  illustration="trace"
                  :title="t('correlation.noTracesFound')"
                  :description="t('correlation.noTracesDescription')"
                  data-test="correlation-no-traces-state-drawer"
                />
              </div>

              <!-- Initial State (waiting for tab to be shown) -->
              <div v-else class="flex h-full flex-col items-center justify-center py-20">
                <div class="mb-2 text-base font-medium opacity-90">
                  {{ t("correlation.correlatedTraces") }}
                </div>
                <div v-if="titleName" class="text-sm opacity-70">
                  {{ t("correlation.correlatedTracesFor", { service: titleName }) }}
                </div>
              </div>
            </div>
          </div>
        </OTabPanel>
      </OTabPanels>
    </div>
  </ODrawer>

  <!-- Embedded Tabs Mode -->
  <div v-else class="bg-surface-panel flex h-full w-full flex-col">
    <!-- Dimensions Display - Stable (matched) and Unstable (additional) -->
    <DimensionFiltersBar
      v-if="!props.hideDimensionFilters"
      :dimensions="pendingDimensions"
      :unstable-dimension-keys="unstableDimensionKeys"
      :get-dimension-options="getDimensionOptions"
      :has-pending-changes="hasPendingChanges"
      :show-apply-button="true"
      :unstable-dimension-tooltip="t('correlation.unstableDimensionTooltip')"
      @update:dimension="handleDimensionUpdate"
      @apply="applyDimensionChanges"
    />

    <!-- Source event + chips (embedded mode) -->
    <CorrelationEventHeader
      :source-event="sourceEvent"
      :context-chips="contextChips"
      :subject-chips="isNestedGroupMode ? [] : subjectChips"
      :active-subject="activeSubject"
      @update:active-subject="pickSubject"
      :semantic-groups="chipSemanticGroups"
      :place-scope="headerPlaceScope"
      overflow-mode="responsive"
      :get-subject-button-label="getSubjectButtonLabel"
      :dropped-dimensions="droppedTabDimensions"
    />

    <!-- Tab Panels (no tabs in embedded mode, controlled by parent) -->
    <OCard
      :class="[
        'flex min-h-0 flex-1 flex-col',
        activeTab === 'metrics' ? 'overflow-hidden' : 'overflow-auto',
      ]"
    >
      <div v-if="activeTab == 'logs'" class="flex min-h-0 flex-1 flex-col">
        <!-- Refresh Button (embedded mode) -->
        <div
          v-if="logsDashboardData"
          class="border-card-glass-border flex justify-end border-b border-solid p-2"
        >
          <OButton variant="ghost" size="sm-action" @click="loadDashboard" :loading="loading">
            <OIcon name="refresh" size="xs" class="me-1" />
            {{ t("common.refresh") }}
          </OButton>
        </div>

        <!-- Loading State -->
        <div
          v-if="loading"
          class="flex flex-1 flex-col items-center justify-center gap-3"
          style="min-height: 18.75rem"
        >
          <OSpinner size="sm" />
          <div class="text-sm opacity-70">
            {{ t("correlation.loadingLogs") }}
          </div>
        </div>

        <!-- Logs Dashboard -->
        <RenderDashboardCharts
          v-else-if="logsDashboardData"
          :key="logsDashboardRenderKey"
          :dashboardData="logsDashboardData"
          :currentTimeObj="currentTimeObj"
          :viewOnly="true"
          :allowAlertCreation="false"
          searchType="dashboards"
        />

        <!-- No Logs State -->
        <div v-else class="flex h-full flex-col items-center justify-center py-20">
          <div class="mb-2 text-base font-medium opacity-90">
            {{ t("correlation.noLogsFound") }}
          </div>
          <div class="text-sm opacity-70">
            {{ t("correlation.noLogsDescription") }}
          </div>
        </div>
      </div>

      <div
        v-if="activeTab == 'metrics'"
        class="metrics-correlation-dashboard flex h-full min-h-0 flex-col overflow-hidden"
      >
        <!-- Two-column body: sidebar + charts -->
        <OSplitter
          ref="metricsSplitter"
          :model-value="metricListFolded ? 0 : splitterModel"
          :separator="!metricListFolded"
          @update:model-value="splitterModel = $event"
          class="h-full max-h-full min-h-0 w-full flex-1 overflow-hidden"
        >
          <!-- -- Left sidebar -- -->
          <template #before>
            <div
              v-if="!metricListFolded"
              class="bg-surface-overlay @container/metric-sidebar flex h-full min-h-0 flex-col"
            >
              <div
                class="dimension-sidebar-search-container border-card-glass-border border-b border-solid p-2.5"
              >
                <OSearchInput
                  v-model="metricSearchText"
                  :placeholder="t('search.searchField')"
                  clearable
                />
              </div>

              <!-- Grouped metric list -->
              <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
              <div
                class="dimension-list-container min-h-0 flex-1 overflow-y-auto"
                style="max-height: calc(100vh - 210px)"
              >
                <!-- eslint-enable local/no-hardcoded-px -->
                <template
                  v-if="groupedFilteredMetricStreams.groups.some((g) => g.streams.length > 0)"
                >
                  <template v-for="group in groupedFilteredMetricStreams.groups" :key="group.id">
                    <template v-if="group.streams.length > 0">
                      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- mouse shortcut for the stretched toggle button inside, which is a Tab stop -->
                      <div
                        class="bg-section-header-bg border-border-default sticky top-0 z-10 flex cursor-pointer items-center justify-between gap-y-1 border-b border-solid px-2 py-1.5 @max-[16rem]/metric-sidebar:flex-wrap"
                        @click="toggleGroupCollapse(group.id)"
                      >
                        <!-- Stretched over the row for the keyboard only; its click bubbles to the row's own handler. -->
                        <button
                          type="button"
                          class="rounded-default focus-visible:ring-accent pointer-events-none absolute inset-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                          :aria-label="t(group.labelKey)"
                          :aria-expanded="!collapsedGroups.has(group.id)"
                          data-test="telemetry-correlation-metric-group-toggle"
                        />
                        <div
                          class="text-2xs flex items-center gap-1.5 font-bold tracking-[0.05em] uppercase opacity-75"
                        >
                          <OIcon
                            :name="collapsedGroups.has(group.id) ? 'chevron-right' : 'expand-more'"
                            size="sm"
                            class="me-0.5"
                          />
                          <OIcon
                            v-if="typeof group.icon === 'string'"
                            :name="group.icon"
                            size="xs"
                            class="me-0.5"
                          />
                          <component v-else :is="group.icon" />
                          <span>{{ t(group.labelKey) }}</span>
                          <OTag type="fieldTag" class="ms-1">{{ group.streams.length }}</OTag>
                        </div>
                        <div class="flex gap-1">
                          <OButton
                            variant="ghost"
                            size="chip"
                            @click.stop="selectAllInGroup(group.id)"
                            :disabled="getGroupSelectionState(group.id) === 'all'"
                          >
                            {{ t("correlation.all") }}
                          </OButton>
                          <OButton
                            variant="ghost"
                            size="chip"
                            @click.stop="deselectAllInGroup(group.id)"
                            :disabled="getGroupSelectionState(group.id) === 'none'"
                          >
                            {{ t("common.none") }}
                          </OButton>
                        </div>
                      </div>
                      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the row click is a mouse shortcut; the checkbox inside is the keyboard control -->
                      <div
                        v-for="stream in group.streams"
                        v-show="!collapsedGroups.has(group.id)"
                        :key="stream.stream_name"
                        data-test="telemetry-correlation-metric-stream-item"
                        class="flex cursor-pointer items-center gap-2 border-none! px-2 py-1 hover:bg-[rgba(0,0,0,0.04)] dark:hover:bg-[rgba(255,255,255,0.05)]"
                        @click="toggleMetricStream(stream)"
                      >
                        <div class="flex shrink-0 items-center">
                          <OCheckbox
                            :aria-label="raw(stream.stream_name)"
                            :model-value="
                              selectedMetricStreams.some(
                                (s) => s.stream_name === stream.stream_name,
                              )
                            "
                            size="xs"
                            @update:model-value="toggleMetricStream(stream)"
                          />
                        </div>
                        <div class="flex min-w-0 flex-1 items-center gap-1.5">
                          <OTruncatedText class="text-text-secondary! cursor-pointer text-sm">{{
                            stream.stream_name
                          }}</OTruncatedText>
                          <OTag
                            v-if="stream.alerts?.length"
                            type="fieldTag"
                            class="shrink-0"
                            :title="alertWatchedBy(stream)"
                            data-test="telemetry-correlation-alert-marker"
                            ><OIcon name="notifications-active" size="xs" class="me-0.5" />{{
                              alertMarkerText(stream)
                            }}</OTag
                          >
                          <OTag
                            v-if="aiMetricNames.has(stream.stream_name)"
                            type="fieldTag"
                            class="shrink-0"
                            :title="t('alerts.incidents.v8.telemetry.aiUsedMetric')"
                            data-test="telemetry-correlation-ai-marker"
                            >{{ t("alerts.incidents.v8.telemetry.aiTag") }}</OTag
                          >
                        </div>
                      </div>
                    </template>
                  </template>
                </template>
                <div
                  v-else-if="noDataListedStreams.length === 0 && !emptyScope"
                  class="px-2 pt-3 text-center"
                >
                  <OIcon name="info" size="sm" class="me-1 align-middle" />
                  {{ t("search.noResult") }}
                </div>
                <CorrelationNoDataGroup
                  v-model:open="noDataGroupOpen"
                  :streams="noDataListedStreams"
                  :selected-names="selectedMetricNames"
                  @toggle="toggleMetricStream"
                />
              </div>

              <!-- Footer: selected count -->
              <div
                v-if="listedMetricCount > 0 && !emptyScope"
                class="border-card-glass-border flex items-center gap-x-2 gap-y-1 border-t border-solid p-3 text-xs font-normal @max-[16rem]/metric-sidebar:flex-col @max-[16rem]/metric-sidebar:items-start"
              >
                <span class="shrink-0">{{
                  t("correlation.streamsSelectedCount", {
                    selected: scopedSelectedCount,
                    total: scopedListedNames.size,
                  })
                }}</span>
                <span
                  v-if="signalsPicked"
                  class="text-text-secondary min-w-0"
                  data-test="telemetry-correlation-ticked-first"
                  >{{ t("alerts.incidents.v8.telemetry.tickedFirst") }}</span
                >
                <span
                  class="ms-auto flex min-h-[1lh] max-w-full min-w-0 @max-[16rem]/metric-sidebar:ms-0"
                >
                  <span
                    v-if="checkingMetricData"
                    class="text-text-secondary flex min-w-0 items-center gap-1"
                    data-test="telemetry-correlation-checking-data"
                  >
                    <OSpinner size="xs" />
                    <OTruncatedText class="min-w-0">{{
                      t("correlation.checkingMetricData")
                    }}</OTruncatedText>
                  </span>
                </span>
              </div>
            </div>
          </template>

          <!-- -- Separator -- -->
          <template #separator>
            <div
              class="bg-border-default h-full w-px cursor-col-resize dark:bg-[rgba(255,255,255,0.12)]"
            />
          </template>

          <!-- -- Right area: group tabs + dashboard -- -->
          <template #after>
            <div class="flex h-full flex-col overflow-hidden">
              <div
                v-if="metricListFolded && listedMetricCount > 0"
                class="px-page-edge border-card-glass-border shrink-0 border-b border-solid py-1.5"
              >
                <OButton
                  variant="outline"
                  size="sm"
                  icon-left="tune"
                  data-test="telemetry-correlation-open-metric-selector"
                  @click="showMetricSelector = true"
                  >{{
                    t("correlation.streamsSelectedCount", {
                      selected: scopedSelectedCount,
                      total: scopedListedNames.size,
                    })
                  }}</OButton
                >
              </div>
              <!-- Outer Pod/Node tabs — only shown in nested K8s mode -->
              <OTabs
                v-if="isNestedGroupMode"
                :model-value="activeOuterTab"
                @update:model-value="pickOuterTab"
                dense
                align="left"
                class="border-card-glass-border shrink-0 border-b border-solid"
              >
                <OTab v-for="outerGroup in groupDefs" :key="outerGroup.id" :name="outerGroup.id">
                  <div
                    class="flex min-w-0"
                    :class="ownFiltersOnly ? 'items-center gap-2' : 'flex-col items-start'"
                  >
                    <div class="flex items-center gap-1">
                      <OIcon
                        v-if="typeof outerGroup.icon === 'string'"
                        :name="outerGroup.icon"
                        size="xs"
                      />
                      <component v-else :is="outerGroup.icon" />
                      <span class="text-xs whitespace-nowrap">{{ t(outerGroup.labelKey) }}</span>
                    </div>
                    <OTruncatedText
                      v-if="outerTabResourceName[outerGroup.id]"
                      class="max-w-40 text-xs leading-tight opacity-75"
                      >{{ outerTabResourceName[outerGroup.id] }}</OTruncatedText
                    >
                  </div>
                </OTab>
              </OTabs>

              <!-- Group tabs -->
              <OTabs
                v-if="nonEmptyGroupTabs.length > 0"
                v-model="activeMetricGroupTab"
                dense
                align="left"
                class="bg-surface-panel border-card-glass-border shrink-0 border-b border-solid"
              >
                <OTab
                  v-for="group in groupedUniqueMetricStreams.groups.filter((g) =>
                    nonEmptyGroupTabs.includes(g.id),
                  )"
                  :key="group.id"
                  :name="group.id"
                >
                  <div class="flex items-center gap-1">
                    <component v-if="typeof group.icon !== 'string'" :is="group.icon" />
                    <OIcon v-if="typeof group.icon === 'string'" :name="group.icon" size="xs" />
                    <span>{{ t(group.labelKey) }}</span>
                    <OTag
                      type="tabChip"
                      :value="activeMetricGroupTab === group.id ? 'active' : 'inactive'"
                      class="ms-1"
                      :class="{
                        'opacity-40':
                          (groupedSelectedMetricStreams.byGroup[group.id]?.length ?? 0) === 0,
                      }"
                      >{{ groupedSelectedMetricStreams.byGroup[group.id]?.length ?? 0 }}</OTag
                    >
                  </div>
                </OTab>
              </OTabs>

              <!-- Dashboard content -->
              <div class="min-h-0 flex-1 overflow-auto">
                <div v-if="unseenAlertCharts.length" class="hidden" aria-hidden="true">
                  <CorrelationAlertChart
                    v-for="item in unseenAlertCharts"
                    :key="item.chart.key"
                    :stream="item.stream"
                    :chart="item.chart"
                    :firings="item.firings"
                    :time-obj="currentTimeObj.__global"
                    :started-at="alertsStartedAt"
                    :fallback-panel="alertFallbackPanels[item.stream.stream_name]"
                    :semantic-groups="semanticGroups"
                    @empty="
                      (empty: boolean, error: string) =>
                        onAlertChartResult(item.chart.key, empty, error)
                    "
                  />
                </div>
                <div
                  v-if="loading"
                  class="flex h-full flex-col items-center justify-center gap-3 py-20"
                >
                  <OSpinner size="sm" />
                  <div class="text-sm opacity-70">
                    {{
                      t("correlation.loadingMetrics", {
                        count: selectedMetricStreams.length,
                      })
                    }}
                  </div>
                </div>
                <div
                  v-else-if="error"
                  class="flex h-full flex-col items-center justify-center py-20"
                >
                  <div class="mb-2 text-base font-medium opacity-90">
                    {{ t("correlation.metricsError") }}
                  </div>
                  <div class="mb-4 text-sm opacity-70">
                    {{ error || t("correlation.metricsErrorDetails") }}
                  </div>
                  <OButton variant="ghost" size="sm-action" @click="loadDashboard">
                    <OIcon name="refresh" size="xs" class="me-1" />
                    {{ t("correlation.retryButton") }}
                  </OButton>
                </div>
                <OEmptyState
                  v-else-if="alertFailureNote"
                  variant="error"
                  size="inline"
                  tone-icon
                  class="h-full"
                  :description="alertFailureNote.description"
                  data-test="telemetry-correlation-alert-failed"
                >
                  <template #title>
                    <span class="text-status-error-text">{{ alertFailureNote.title }}</span>
                  </template>
                  <template #actions>
                    <OButton
                      variant="outline"
                      size="sm"
                      data-test="telemetry-correlation-alert-failed-retry"
                      @click="retryFailedAlertCharts"
                      ><OIcon name="refresh" size="sm" class="me-1" />{{
                        t("common.retry")
                      }}</OButton
                    >
                  </template>
                </OEmptyState>
                <OEmptyState
                  v-else-if="allMetricsNoData"
                  size="inline"
                  icon="info-outline"
                  class="h-full"
                  :title="t('correlation.allNoDataTitle')"
                  :description="allNoDataDescription"
                  data-test="telemetry-correlation-all-no-data"
                >
                  <template #actions>
                    <OButton
                      variant="outline"
                      size="sm"
                      data-test="telemetry-correlation-all-no-data-show"
                      @click="openNoDataGroup"
                      >{{ t("correlation.allNoDataAction") }}</OButton
                    >
                  </template>
                </OEmptyState>
                <div
                  v-else-if="
                    activeAlertCharts.length > 0 || activeDashboardForGroup || showGroupNote
                  "
                  class="flex min-h-full flex-col"
                >
                  <CorrelationAlertChart
                    v-for="item in activeAlertCharts"
                    :key="item.chart.key"
                    :stream="item.stream"
                    :chart="item.chart"
                    :firings="item.firings"
                    :time-obj="currentTimeObj.__global"
                    :started-at="alertsStartedAt"
                    :fallback-panel="alertFallbackPanels[item.stream.stream_name]"
                    :semantic-groups="semanticGroups"
                    @empty="
                      (empty: boolean, error: string) =>
                        onAlertChartResult(item.chart.key, empty, error)
                    "
                  />
                  <RenderDashboardCharts
                    v-if="activeDashboardForGroup"
                    :key="activeMetricGroupTab + '_' + groupedDashboardRenderKey"
                    :dashboardData="activeDashboardForGroup"
                    :currentTimeObj="currentTimeObj"
                    :viewOnly="true"
                    :queryActions="metricQueryActions"
                    :allowAlertCreation="false"
                    searchType="dashboards"
                    class="border-none"
                  />
                  <OEmptyState
                    v-else-if="groupNoDataNote"
                    size="inline"
                    icon="info-outline"
                    :class="activeAlertCharts.length > 0 ? 'py-8' : 'flex-1'"
                    :title="groupNoDataNote.title"
                    :description="groupNoDataNote.description"
                    data-test="telemetry-correlation-group-no-data"
                  >
                    <template #actions>
                      <OButton
                        variant="outline"
                        size="sm"
                        data-test="telemetry-correlation-group-no-data-show"
                        @click="openNoDataGroup"
                        >{{ groupNoDataNote.show }}</OButton
                      >
                      <OButton
                        v-if="groupNoDataNote.widen"
                        variant="ghost"
                        size="sm"
                        data-test="telemetry-correlation-group-no-data-widen"
                        @click="widenScope"
                        >{{ groupNoDataNote.widen }}</OButton
                      >
                    </template>
                  </OEmptyState>
                </div>
                <div
                  v-else-if="checkingMetricData && selectedMetricStreams.length === 0"
                  class="flex h-full flex-col items-center justify-center gap-3 py-20"
                  data-test="telemetry-correlation-checking-metrics"
                >
                  <OSpinner size="sm" />
                  <div class="text-sm opacity-70">{{ t("correlation.checkingMetricData") }}</div>
                </div>
                <div
                  v-else-if="hasNoMetricStreams"
                  data-test="correlation-no-metric-streams"
                  class="flex h-full flex-col items-center justify-center py-20"
                >
                  <div class="mb-2 text-base font-medium opacity-90">
                    {{
                      titleName
                        ? t("correlation.noMetricStreamsForService", { service: titleName })
                        : t("correlation.noMetricStreams")
                    }}
                  </div>
                  <div class="text-sm opacity-70">
                    {{ t("correlation.noMetricStreamsForServiceDescription") }}
                  </div>
                </div>
                <OEmptyState
                  v-else-if="emptyScope"
                  size="inline"
                  icon="search-off"
                  class="h-full"
                  :title="t(emptyScope.titleKey, { service: titleName })"
                  :description="
                    t('correlation.scopeMetricsElsewhere', { tab: t(emptyScope.otherLabelKey) })
                  "
                  data-test="telemetry-correlation-empty-scope"
                />
                <div v-else class="flex h-full flex-col items-center justify-center py-20">
                  <div class="mb-2 text-base font-medium opacity-90">
                    {{ t("correlation.noMetrics") }}
                  </div>
                  <div class="text-sm opacity-70">
                    {{ t("correlation.noMetricsDescription") }}
                  </div>
                </div>
              </div>
            </div>
          </template>
        </OSplitter>
      </div>

      <div v-if="activeTab == 'traces'" class="flex h-full flex-col">
        <CorrelationTracesListHeader
          v-if="showTracesHeader"
          v-model:version="versionFilter"
          :service="titleName"
          :count="tracesLoading || tracesError ? null : tracesForDimensions.length"
          :version-options="versionOptions"
          :locked="tracesLocked"
          :locked-reason="tracesLockedReason"
          @open="openTracesPage"
        />
        <div class="min-h-0 flex-1">
          <!-- Loading State -->
          <div v-if="tracesLoading" class="flex h-full flex-col items-center justify-center py-20">
            <OSpinner size="xl" class="mb-4" />
            <div class="text-base">{{ t("correlation.loadingTraces") }}</div>
          </div>

          <!-- Error State -->
          <div
            v-else-if="tracesError"
            class="flex h-full flex-col items-center justify-center py-20"
          >
            <OIcon name="error-outline" class="mb-4" style="width: 3.75rem; height: 3.75rem" />
            <div class="mb-2 text-base">
              {{ t("correlation.tracesError") }}
            </div>
            <div class="text-text-secondary text-sm">{{ tracesError }}</div>
            <OButton variant="outline" size="sm-action" class="mt-4" @click="loadCorrelatedTraces">
              <OIcon name="refresh" size="xs" class="me-1" />
              {{ t("correlation.retryButton") }}
            </OButton>
          </div>

          <!-- Direct Trace Correlation - Full Span List -->
          <div
            v-else-if="traceCorrelationMode === 'direct' && traceSpanList.length > 0"
            class="telemetry-correlation-traces h-full overflow-auto"
          >
            <TraceDetails
              mode="embedded"
              :shortcuts-active="shortcutsActive"
              :trace-id-prop="extractedTraceId || ''"
              :stream-name-prop="foundTraceStream || ''"
              :partial-prop="traceSpansPartial"
              :span-list-prop="traceSpanList"
              :start-time-prop="computedTraceStartTime"
              :end-time-prop="computedTraceEndTime"
              :correlated-log-stream="sortedLogStreams[0] ? sortedLogStreams[0].stream_name : ''"
              :show-back-button="false"
              :show-timeline="false"
              :show-log-stream-selector="false"
              :show-share-button="false"
              :show-close-button="false"
              :show-expand-button="true"
              :enable-correlation-links="true"
              :initial-timeline-expanded="false"
            />
          </div>

          <!-- Dimension-based Correlation - Traces List -->
          <div v-else-if="showTracesList" class="flex h-full flex-col">
            <div class="flex-1">
              <TracesSearchResultList
                v-if="tracesForDimensions.length > 0"
                :hits="tracesForDimensions"
                :loading="false"
                :show-header="false"
                :show-cell-actions="false"
                :version-column="true"
                @row-click="openTraceInNewWindow"
              />
              <OEmptyState
                v-else
                illustration="trace"
                :title="t('correlation.noTracesFound')"
                data-test="correlation-no-traces-for-version"
              />
            </div>
          </div>

          <!-- No Traces Found State -->
          <div v-else-if="traceCorrelationMode !== null" class="h-full">
            <OEmptyState
              size="hero"
              illustration="trace"
              :title="t('correlation.noTracesFound')"
              :description="t('correlation.noTracesDescription')"
              data-test="correlation-no-traces-state"
            />
          </div>

          <!-- Initial State (waiting for tab to be shown) -->
          <div v-else class="flex h-full flex-col items-center justify-center py-20">
            <OIcon name="account-tree" class="mb-4" style="width: 3.75rem; height: 3.75rem" />
            <div class="text-base">
              {{ t("correlation.correlatedTraces") }}
            </div>
            <div v-if="titleName" class="text-text-secondary mt-2 text-sm">
              {{ t("correlation.correlatedTracesFor", { service: titleName }) }}
            </div>
          </div>
        </div>
      </div>
    </OCard>
  </div>

  <!-- Metric Stream Selector Dialog -->
  <ODialog
    data-test="telemetry-correlation-dashboard-metric-selector-dialog"
    v-model:open="showMetricSelector"
    size="md"
    :title="t('correlation.selectMetrics')"
  >
    <!-- Search Input -->
    <OSearchInput
      v-model="metricSearchText"
      :placeholder="t('search.searchField')"
      clearable
      class="mb-3 w-full"
    />

    <div class="metric-list-container max-h-100 overflow-y-auto">
      <template v-if="groupedFilteredMetricStreams.groups.some((g) => g.streams.length > 0)">
        <template v-for="group in groupedFilteredMetricStreams.groups" :key="group.id">
          <!-- Group section — hidden when no streams match -->
          <template v-if="group.streams.length > 0">
            <!-- Group header -->
            <div
              class="bg-section-header-bg border-border-default sticky top-0 z-10 flex items-center justify-between border-b border-solid px-2 py-1.5"
            >
              <div
                class="text-2xs flex items-center gap-1.5 font-bold tracking-[0.05em] uppercase opacity-75"
              >
                <OIcon
                  v-if="typeof group.icon === 'string'"
                  :name="group.icon"
                  size="xs"
                  class="me-0.5"
                />
                <component v-else :is="group.icon" />
                <span>{{ t(group.labelKey) }}</span>
                <OTag type="fieldTag" class="ms-1">{{ group.streams.length }}</OTag>
              </div>
              <div class="flex gap-1">
                <OButton
                  variant="ghost"
                  size="chip"
                  @click="selectAllInGroup(group.id)"
                  :disabled="getGroupSelectionState(group.id) === 'all'"
                >
                  {{ t("correlation.all") }}
                </OButton>
                <OButton
                  variant="ghost"
                  size="chip"
                  @click="deselectAllInGroup(group.id)"
                  :disabled="getGroupSelectionState(group.id) === 'none'"
                >
                  {{ t("common.none") }}
                </OButton>
              </div>
            </div>

            <!-- Metric items -->
            <div
              v-for="stream in group.streams"
              :key="stream.stream_name"
              class="border-border-default flex items-center gap-2 border-b border-solid px-4 py-2 hover:bg-[rgba(0,0,0,0.04)] dark:border-[rgba(255,255,255,0.1)] dark:hover:bg-[rgba(255,255,255,0.05)]"
            >
              <div class="flex shrink-0 items-center">
                <OCheckbox
                  :aria-label="raw(stream.stream_name)"
                  :model-value="
                    selectedMetricStreams.some((s) => s.stream_name === stream.stream_name)
                  "
                  @update:model-value="toggleMetricStream(stream)"
                  size="xs"
                />
              </div>
              <div class="flex min-w-0 flex-1 flex-col">
                <span class="font-mono text-sm">{{ stream.stream_name }}</span>
              </div>
            </div>
          </template>
        </template>
      </template>

      <!-- No results message -->
      <div v-else class="px-2 pt-3 text-center">
        <OIcon name="info" size="sm" class="me-1 align-middle" />
        {{ t("search.noResult") }}
      </div>
      <CorrelationNoDataGroup
        v-if="metricListFolded"
        v-model:open="noDataGroupOpen"
        :streams="noDataListedStreams"
        :selected-names="selectedMetricNames"
        @toggle="toggleMetricStream"
      />
    </div>
  </ODialog>
</template>

<script lang="ts" setup>
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import {
  ref,
  computed,
  watch,
  defineAsyncComponent,
  provide,
  nextTick,
  onUnmounted,
  type ComponentPublicInstance,
} from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useElementSize } from "@vueuse/core";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useI18nTyped, raw, type I18nKey, type I18nText } from "@/types/i18n";
import useNotifications from "@/composables/useNotifications";
import useTraces from "@/composables/useTraces";
import {
  useMetricsCorrelationDashboard,
  type MetricsCorrelationConfig,
} from "@/composables/useMetricsCorrelationDashboard";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import {
  groupMetricsByCategory,
  getDefaultMetricSelections,
  type MetricGroupDefinition,
  DEFAULT_METRIC_GROUP_DEFINITIONS,
  DEFAULT_SELECTION_LIMIT,
  K8S_METRIC_GROUP_DEFINITIONS,
  NODE_PATTERNS,
  POD_PATTERNS,
} from "@/utils/metrics/metricGrouping";
import { groupsForChips, type StreamInfo } from "@/services/service_streams";
import { enrichStreamsWithOverlap } from "@/utils/streamTimeOverlap";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import {
  applyDimensionEditsToFilters,
  buildFieldToGroupIdMap,
  buildStreamFilterCondition,
  quoteSqlLiteral,
} from "@/utils/telemetryCorrelation";
import streamService from "@/services/stream";
import { b64EncodeUnicode, getUUID } from "@/utils/zincutils";
import { isEqual } from "lodash-es";
import {
  buildSubjectButtons,
  streamMatchesPatterns,
  SUBJECT_BUTTONS_BY_SET,
  resolveSetId,
  type SubjectButton,
} from "@/composables/useMetricSubjectButtons";
import { filterByIntent, pickDefaultIntent, type IntentId } from "@/utils/metrics/metricIntent";
import useHttpStreaming, { type StreamEnd } from "@/composables/useStreamingSearch";
import useStreams from "@/composables/useStreams";
import useCorrelatedTracesStream, {
  type TraceLocationsOutcome,
} from "@/composables/rum/useCorrelatedTracesStream";
import DimensionFiltersBar from "./DimensionFiltersBar.vue";
import CorrelationEventHeader from "./CorrelationEventHeader.vue";
import CorrelationNoDataGroup from "./CorrelationNoDataGroup.vue";
import CorrelationAlertChart from "./CorrelationAlertChart.vue";
import {
  alertCharts,
  alertStreamsFirst,
  isAlertStream,
  type AlertChart,
  type AlertFiring,
} from "./alertSignal";
import { shortList } from "@/utils/shortList";
import {
  findNoDataMetricStreams,
  metricExistenceSql,
  metricProbeTargets,
  withServerDataCheck,
} from "./metricDataCheck";
import { streamTraceRows } from "./correlationStream";
import { searchFailed } from "@/utils/searchComplete";
import TraceDetails from "@/plugins/traces/TraceDetails.vue";
import TracesSearchResultList from "@/plugins/traces/components/TracesSearchResultList.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";

import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import CorrelationServiceHeader from "./CorrelationServiceHeader.vue";
import CorrelationTracesListHeader from "./CorrelationTracesListHeader.vue";
import { useCorrelationVersions } from "./useCorrelationVersions";
import {
  appliedFilterSql,
  correlationInstance,
  rankCorrelatedStreams,
  semanticRecordDimensions,
  placeFromDimensions,
  timeRangeParams,
  versionCondition,
  withTraceVersions,
} from "./correlationVersions";
import {
  correlatedByKeys,
  correlatedByLabel,
  correlatedStreamsTitle,
  droppedDimensions,
  repeatsChip,
  useLocationDimensions,
  type PlaceScope,
  type ServicePlace,
} from "./correlationHeader";
import { qualifiedName, showsDetectedAs, type ServiceDisplayFields } from "@/types/serviceRef";

const RenderDashboardCharts = defineAsyncComponent(
  () => import("@/views/Dashboards/RenderDashboardCharts.vue"),
);

export interface TimeRange {
  startTime: number;
  endTime: number;
}

export interface TelemetryCorrelationDashboardProps {
  serviceName: string;
  displayServiceName?: string;
  serviceDisplay?: Omit<ServiceDisplayFields, "display_name">;
  matchedDimensions: Record<string, string>;
  additionalDimensions?: Record<string, string>; // Unstable dimensions (pod-id, etc.) - shown with _o2_all option
  matchedSetId?: string; // Identity set selected by best-coverage resolution ("k8s", "aws", "gcp", "azure", ...)
  chipDimensions?: Record<string, string>; // Semantic-id keyed dimensions for the chip row
  /** The semantic group each chipDimensions field belongs to in this answer (`chipDimensionGroups`). */
  chipGroups?: Record<string, string>;
  sourceEvent?: {
    timestamp?: number | string;
    severity?: string;
    message?: I18nText;
  };
  metricStreams: StreamInfo[];
  logStreams?: StreamInfo[];
  traceStreams?: StreamInfo[];
  timeRange: TimeRange;
  sourceStream?: string; // The original stream user was viewing (e.g., logs stream)
  sourceType?: string; // The type of source stream (logs/metrics/traces)
  availableDimensions?: Record<string, string>; // Actual field names from source (for fallback queries)
  ftsFields?: string[]; // Full text search fields from the source stream (used for trace_id extraction from log body)
  mode?: "dialog" | "embedded-tabs"; // Render mode: 'dialog' = full dialog, 'embedded-tabs' = just tabs content for DetailTable
  externalActiveTab?: string; // For embedded-tabs mode, allows parent to control active tab
  hideDimensionFilters?: boolean; // Hide dimension filters in embedded-tabs mode
  metricGroupDefinitions?: MetricGroupDefinition[]; // Override the default Infra/Network/Others groups
  panelWidth?: number; // Override default panel width (grid units) for metric panels
  panelHeight?: number; // Override default panel height (grid units) for metric panels
  logsPanelWidth?: number; // Override default panel width (grid units) for logs panel
  logsPanelHeight?: number; // Override default panel height (grid units) for logs panel
  shortcutsActive?: boolean;
  /** Asks the server which of `streams` have data over the window; called once the metrics tab shows. */
  checkMetricData?: (
    range: TimeRange,
    streams: string[],
    signal?: AbortSignal,
  ) => Promise<StreamInfo[]>;
  /** False while a kept-alive host hides this tab; no data check runs until it shows. */
  shown?: boolean;
  placeScope?: PlaceScope | null;
  /** Charts keep to each stream's own filters and the user's edits, not every matched dimension. */
  ownFiltersOnly?: boolean;
  /** The firings of the incident's alerts: the alert charts' marks and the series kept first. */
  alertFirings?: AlertFiring[];
  /** The incident's first firing in microseconds; an alert edited after it is flagged. */
  alertsStartedAt?: number;
  /** Each stream's served `has_data` decides it while the scope is the served one; no probe asks again. */
  trustServerDataCheck?: boolean;
  /** The metrics an AI analysis read: tagged, listed after the alerts' own and ticked instead of the usual picks. */
  aiMetrics?: string[];
  /** Each metric chart's menu offers "Open in Metrics" and "Copy query". */
  metricQueryActions?: boolean;
  /** The range the host's request asked the served `has_data` over; trusted only while it is `timeRange`. */
  servedTimeRange?: TimeRange;
}

const props = withDefaults(defineProps<TelemetryCorrelationDashboardProps>(), {
  mode: "dialog",
  externalActiveTab: "logs",
  shortcutsActive: true,
  shown: true,
});

const emit = defineEmits<{
  (e: "close"): void;
}>();

const { showErrorNotification } = useNotifications();
const store = useStore();
const router = useRouter();
const { locked: tracesLocked, lockedReason: tracesLockedReason } = useLicenseLock("traces");
const { t, locale } = useI18nTyped();
const { generateDashboard, generateLogsDashboard } = useMetricsCorrelationDashboard(t);
const { semanticGroups, loadSemanticGroups } = useServiceCorrelation();
const chipSemanticGroups = computed(() => groupsForChips(semanticGroups.value, props.chipGroups));
const { formatTracesMetaData } = useTraces();
const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
const { getStreams } = useStreams(t);
const { resolveTraceLocationsBulk, cancel: cancelTraceLocator } = useCorrelatedTracesStream(t);

// Track in-flight dimension-based trace stream so it can be cancelled on re-fetch
let currentTracesStreamTraceId: string | null = null;
// The newest traces load owns this; an older load whose controller was replaced writes nothing.
let tracesLoadController: AbortController | null = null;

// The in-flight traces stream outlives this component otherwise; cancel it on unmount.
onUnmounted(() => {
  stopDataCheck();
  tracesLoadController?.abort();
  tracesLoadController = null;
  cancelTraceLocator();
  if (currentTracesStreamTraceId) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: currentTracesStreamTraceId,
      org_id: currentOrgIdentifier.value,
    });
    currentTracesStreamTraceId = null;
  }
});

// Resolved group definitions and their ids (reactive to prop changes)
const groupDefs = computed(() => {
  if (props.metricGroupDefinitions) return props.metricGroupDefinitions;
  // Auto-select K8s nested definitions when the correlation matched a kubernetes identity set
  const setId = props.matchedSetId?.toLowerCase() ?? "";
  if (setId === "kubernetes" || setId.startsWith("k8s")) return K8S_METRIC_GROUP_DEFINITIONS;
  return DEFAULT_METRIC_GROUP_DEFINITIONS;
});

// Nested mode: when top-level groups have children (e.g. K8s Pod/Node outer tabs)
const isNestedGroupMode = computed(() =>
  groupDefs.value.some((g) => g.children && g.children.length > 0),
);

// The outer group of the first alert stream, else the first nested group (Pods).
const firstOuterTab = () => {
  const alert = (props.metricStreams ?? []).find(isAlertStream);
  if (alert && groupDefs.value.some((g) => g.id === "nodes")) {
    return streamMatchesPatterns(alert.stream_name, NODE_PATTERNS) ? "nodes" : "pods";
  }
  return groupDefs.value.find((g) => g.children)?.id ?? groupDefs.value[0]?.id ?? "";
};

const activeOuterTab = ref<string>(firstOuterTab());

// When matchedSetId arrives (async) groupDefs switches from flat → nested.
watch(isNestedGroupMode, (nested) => {
  if (nested) activeOuterTab.value = firstOuterTab();
});

// Resolve a value for a semantic ID by checking chipDimensions directly (semantic-id key)
// and also by looking up raw field names from semanticGroups (raw-field key).
const resolveChipValue = (semanticId: string): string | undefined => {
  // Try semantic-id key directly (from buildWorkloadChipDimensions)
  const direct = props.chipDimensions?.[semanticId];
  // A raw chip field spelled like this id but owned by another group is not this group's value.
  const ownedElsewhere = (props.chipGroups?.[semanticId] ?? semanticId) !== semanticId;
  if (direct && direct !== SELECT_ALL_VALUE && !ownedElsewhere) return direct;
  // Try raw field names (from buildChipDimensionsFromFilters)
  const group = chipSemanticGroups.value.find((g) => g.id === semanticId);
  if (!group) return undefined;
  for (const field of group.fields) {
    const v = props.chipDimensions?.[field];
    if (v && v !== SELECT_ALL_VALUE) return v;
  }
  return undefined;
};

// Map outer tab id → subject semantic id (drives the same filtering as the "View by" chip)
const outerTabToSubjectSemanticId: Record<string, string> = {
  pods: "k8s-pod-name",
  nodes: "k8s-node-name",
};

// A resource name already shown as a Correlated by chip would only repeat it under the tab.
const outerTabResourceName = computed<Record<string, string | undefined>>(() =>
  Object.fromEntries(
    Object.entries(outerTabToSubjectSemanticId).map(([tab, semanticId]) => {
      // It is named only while it narrows the charts.
      if (props.ownFiltersOnly) return [tab, userEdits.value[semanticId]];
      const value = resolveChipValue(semanticId);
      const repeated = repeatsChip(contextChips.value, semanticId, value, chipSemanticGroups.value);
      return [tab, repeated ? undefined : value];
    }),
  ),
);

// Effective sub-groups: children of the active outer tab, or flat groupDefs
const effectiveGroupDefs = computed(() => {
  if (!isNestedGroupMode.value) return groupDefs.value;
  const outer = groupDefs.value.find((g) => g.id === activeOuterTab.value);
  return outer?.children ?? groupDefs.value;
});

const groupIds = computed(() => effectiveGroupDefs.value.map((g) => g.id));

const sortedMetricStreams = computed<StreamInfo[]>(() =>
  alertStreamsFirst(
    rankCorrelatedStreams(
      enrichStreamsWithOverlap(
        props.metricStreams ?? [],
        "metrics",
        props.timeRange,
        store.state.streams,
      ),
    ),
  ),
);
const sortedLogStreams = computed<StreamInfo[]>(() =>
  rankCorrelatedStreams(
    enrichStreamsWithOverlap(props.logStreams ?? [], "logs", props.timeRange, store.state.streams),
  ),
);
const sortedTraceStreams = computed<StreamInfo[]>(() =>
  rankCorrelatedStreams(
    enrichStreamsWithOverlap(
      props.traceStreams ?? [],
      "traces",
      props.timeRange,
      store.state.streams,
    ),
  ),
);

// Check if embedded tabs mode
const isEmbeddedTabs = computed(() => props.mode === "embedded-tabs");

// Provide selectedTabId for RenderDashboardCharts to use
const selectedTabId = computed(() => {
  // Map our activeTab to dashboard tab IDs
  return activeTab.value === "logs" ? "logs" : "metrics";
});
provide("selectedTabId", selectedTabId);

const isOpen = ref(true);
const loading = ref(false);
const error = ref<string | null>(null);
const dashboardData = ref<any>(null);
const logsDashboardData = ref<any>(null);
const dashboardRenderKey = ref(0);
const initialLoadCompleted = ref(false); // Track if initial load has completed to avoid duplicate loadDashboard calls
const logsDashboardRenderKey = ref(0);
const dashboardChartsRef = ref<any>(null);
const showMetricSelector = ref(false);
const metricSearchText = ref("");

// Splitter model for metrics sidebar width (percentage)
const splitterModel = ref(25);

// Below this a quarter of the pane is too small for metric names, so the list opens as a dialog.
const METRIC_LIST_MIN_PANE_PX = 700;
const metricsSplitter = ref<ComponentPublicInstance | null>(null);
const { width: metricsPaneWidth } = useElementSize(metricsSplitter);
const metricListFolded = computed(
  () => metricsPaneWidth.value > 0 && metricsPaneWidth.value < METRIC_LIST_MIN_PANE_PX,
);

// Group-level collapse state within the sidebar
const collapsedGroups = ref(new Set<string>());
const toggleGroupCollapse = (groupId: string) => {
  const next = new Set(collapsedGroups.value);
  if (next.has(groupId)) {
    next.delete(groupId);
  } else {
    next.add(groupId);
  }
  collapsedGroups.value = next;
};

// Panel data caching for hide/unhide optimization
const panelDataCache = ref<Map<string, { panel: any; timestamp: number }>>(new Map());
const PANEL_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes cache duration
let streamChangeDebounceTimeout: any = null; // Debounce timeout for batching multiple hide/unhide operations
const STREAM_CHANGE_DEBOUNCE_MS = 300; // 300ms debounce delay
let wasEmptyBeforeChange = false; // Track if we're transitioning from empty state
// The selection a scope switch set while scheduling its own reload; the watcher skips only that one.
let reloadedSelection: StreamInfo[] | null = null;

// Trace correlation state
const tracesLoading = ref(false);
const tracesError = ref<string | null>(null);
const extractedTraceId = ref<string | null>(null);
// The stream the direct-mode trace was read from; the correlated stream need not hold it.
const foundTraceStream = ref<string | null>(null);
const traceCorrelationMode = ref<"direct" | "dimension-based" | null>(null);
const traceSpanList = ref<any[]>([]);
const traceSpansPartial = ref(false);
const tracesForDimensions = ref<any[]>([]); // Traces found via dimension-based correlation

// Computed properties for trace time range
const computedTraceStartTime = computed(() => {
  if (traceSpanList.value.length === 0) return 0;
  return Math.min(...traceSpanList.value.map((s) => Math.floor(s.start_time / 1000)));
});

const computedTraceEndTime = computed(() => {
  if (traceSpanList.value.length === 0) return 0;
  return Math.max(...traceSpanList.value.map((s) => Math.ceil(s.end_time / 1000)));
});

// Table columns for span list (direct trace correlation)
// Use external tab control in embedded mode, otherwise manage internally
const activeTab = computed({
  get: () => (isEmbeddedTabs.value ? props.externalActiveTab : internalActiveTab.value),
  set: (val) => {
    if (!isEmbeddedTabs.value) {
      internalActiveTab.value = val;
    }
  },
});
const internalActiveTab = ref("logs");

// Active dimensions that can be modified
// - matchedDimensions (stable): use actual values from current "row"
// - additionalDimensions (unstable): use actual values from current row (user can change to "All" if desired)
// Applied dimensions - these are used to generate queries
const activeDimensions = ref<Record<string, string>>({
  ...props.matchedDimensions,
  // Use actual values from additionalDimensions (showing current row values)
  ...(props.additionalDimensions || {}),
});

// Pending dimensions - these are edited by the user but not yet applied
const pendingDimensions = ref<Record<string, string>>({
  ...props.matchedDimensions,
  // Use actual values from additionalDimensions (showing current row values)
  ...(props.additionalDimensions || {}),
});

const servedDimensions = computed<Record<string, string>>(() => ({
  ...props.matchedDimensions,
  ...(props.additionalDimensions || {}),
}));
const userEdits = computed<Record<string, string>>(() =>
  props.ownFiltersOnly
    ? Object.fromEntries(
        Object.entries(activeDimensions.value).filter(
          ([key, value]) => servedDimensions.value[key] !== value,
        ),
      )
    : activeDimensions.value,
);

// Track if there are pending changes that haven't been applied
const hasPendingChanges = computed(() => {
  const activeKeys = Object.keys(activeDimensions.value);
  const pendingKeys = Object.keys(pendingDimensions.value);

  if (activeKeys.length !== pendingKeys.length) return true;

  for (const key of activeKeys) {
    if (activeDimensions.value[key] !== pendingDimensions.value[key]) {
      return true;
    }
  }
  return false;
});

// Track which dimensions are unstable (for UI styling)
const unstableDimensionKeys = computed(
  () => new Set(Object.keys(props.additionalDimensions || {})),
);

// Get unique metric streams by stream_name
const getUniqueStreams = (streams: StreamInfo[]) => {
  const seen = new Set<string>();
  const unique: StreamInfo[] = [];

  for (const stream of streams) {
    if (!seen.has(stream.stream_name)) {
      seen.add(stream.stream_name);
      unique.push(stream);
    }
  }

  return unique;
};

const aiMetricNames = computed(() => new Set(props.aiMetrics ?? []));
const aiStreamsFirst = (streams: StreamInfo[]) => {
  if (aiMetricNames.value.size === 0) return streams;
  const rank = (s: StreamInfo) =>
    isAlertStream(s) ? 0 : aiMetricNames.value.has(s.stream_name) ? 1 : 2;
  return [...streams].sort((a, b) => rank(a) - rank(b));
};

const uniqueMetricStreams = computed(() => aiStreamsFirst(listedMetricStreams.value));
const listedMetricStreams = computed(() => {
  const base = getUniqueStreams(sortedMetricStreams.value);
  if (!isNestedGroupMode.value || props.ownFiltersOnly) return base;

  // In nested mode (K8s), supplement correlation-returned streams with all
  // node/pod streams from the org catalog. The _correlate API only returns
  // streams associated with the matched service record (pod-level), so
  // node-level metrics (k8s_node_*, system_*) are missing from the response.
  const catalogMetrics = store.state.streams?.metrics as Record<string, any> | undefined;
  if (!catalogMetrics) return base;

  const existingNames = new Set(base.map((s) => s.stream_name));
  const extra: StreamInfo[] = Object.keys(catalogMetrics)
    .filter(
      (name) =>
        !existingNames.has(name) &&
        (streamMatchesPatterns(name, NODE_PATTERNS) || streamMatchesPatterns(name, POD_PATTERNS)),
    )
    .map((name) => ({ stream_name: name, stream_type: "metrics" }));

  return [...base, ...extra];
});

// A trusting host's served `has_data` holds only for the range its request asked over.
const servedInRange = () =>
  !props.trustServerDataCheck ||
  (!!props.servedTimeRange && isEqual(props.servedTimeRange, props.timeRange));
// The served `has_data: false` streams, when the host trusts the server's check.
const servedNoData = () =>
  new Set(
    props.trustServerDataCheck && servedInRange()
      ? (props.metricStreams ?? [])
          .filter((s) => s.has_data === false && !isAlertStream(s))
          .map((s) => s.stream_name)
      : [],
  );
// Streams with no rows in the tab's scope; they leave the default selection.
const noDataStreamNames = ref<Set<string>>(servedNoData());
// Set once the user ticks or unticks a metric; the automatic picks' empty note then stays away.
const userChangedSelection = ref(false);
const noDataGroupOpen = ref(false);
const openNoDataGroup = () => {
  noDataGroupOpen.value = true;
  if (metricListFolded.value) showMetricSelector.value = true;
};
let noDataCheckController: AbortController | null = null;
let noDataCheckKey = "";
let noDataCheckRun = 0;
let noDataProbes: Promise<unknown> = Promise.resolve();
// True until the latest check has applied every answer; the list may still change meanwhile.
const checkingMetricData = ref(false);
// Streams the check took out of the selection, kept so they come back once they have data.
const autoHiddenStreams = new Map<string, StreamInfo>();

const withoutNoDataStreams = (streams: StreamInfo[]) =>
  streams.filter((s) => {
    if (isAlertStream(s) || !noDataStreamNames.value.has(s.stream_name)) return true;
    autoHiddenStreams.set(s.stream_name, s);
    return false;
  });

// Selected metric streams — declared before chip/intent block because applyActivePill references it.
const selectedMetricStreams = ref<StreamInfo[]>(
  (() => {
    const unique = getUniqueStreams(sortedMetricStreams.value);
    const defaults = getDefaultMetricSelections(groupDefs.value, unique);
    const picked = withoutNoDataStreams(
      defaults.length > 0 ? defaults : unique.slice(0, DEFAULT_SELECTION_LIMIT),
    );
    return getUniqueStreams([...unique.filter(isAlertStream), ...picked]);
  })(),
);

// ── Chip row & subject/intent logic ───────────────────────────────────────

const LABEL_ACRONYMS = new Set([
  "aws",
  "ecs",
  "gcp",
  "iam",
  "vpc",
  "rds",
  "s3",
  "ec2",
  "id",
  "url",
  "uri",
  "ip",
  "dns",
  "ssl",
  "tls",
  "tcp",
  "udp",
  "api",
  "cpu",
  "gpu",
  "ram",
  "ssd",
  "hdd",
  "io",
  "k8s",
  "faas",
  "otel",
  "sql",
  "http",
  "https",
]);
const titleCaseWord = (w: string): string => {
  if (!w) return w;
  if (LABEL_ACRONYMS.has(w.toLowerCase())) return w.toUpperCase();
  if (/^k8s$/i.test(w)) return "K8s";
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
};
const titleCase = (s: string) => s.split(/\s+/).map(titleCaseWord).join(" ");

const dimensionDisplayLabelCache = new Map<string, string>();
const dimensionDisplayLabel = (key: string): string => {
  const cached = dimensionDisplayLabelCache.get(key);
  if (cached !== undefined) return cached;
  const label = titleCase(key.replace(/[-_.]/g, " "));
  dimensionDisplayLabelCache.set(key, label);
  return label;
};

const toChipString = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
};
const sanitizeChipDimensions = (
  src: Record<string, unknown> | undefined | null,
): Record<string, string> => {
  if (!src) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    const s = toChipString(v);
    if (s !== null && s !== "") out[k] = s;
  }
  return out;
};
const chipDimensionSource = computed<Record<string, string>>(() => {
  if (props.chipDimensions && Object.keys(props.chipDimensions).length > 0) {
    return sanitizeChipDimensions(props.chipDimensions as Record<string, unknown>);
  }
  return sanitizeChipDimensions({
    ...(props.matchedDimensions ?? {}),
    ...(props.additionalDimensions ?? {}),
  });
});
const chipDimensionKeys = computed<string[]>(() => Object.keys(chipDimensionSource.value));

const fieldKeysForSemanticId = (semanticId: string): string[] => {
  const group = semanticGroups.value.find((g) => g.id === semanticId);
  if (!group) return semanticId in pendingDimensions.value ? [semanticId] : [];
  const pending = group.fields.filter((f) => f in pendingDimensions.value);
  if (pending.length > 0) return pending;
  const avail = props.availableDimensions ?? {};
  const sourceHit = group.fields.find(
    (f) => avail[f] !== undefined && avail[f] !== null && avail[f] !== "",
  );
  return sourceHit ? [sourceHit] : [];
};

const activeChipKeysLocal = ref<Set<string>>(new Set());
watch(
  chipDimensionKeys,
  (keys) => {
    const next = new Set<string>();
    for (const k of keys) {
      const fields = fieldKeysForSemanticId(k);
      if (fields.length === 0) next.add(k);
    }
    activeChipKeysLocal.value = next;
  },
  { immediate: true },
);

const originalValueForKey = (key: string): string => {
  const v = chipDimensionSource.value[key];
  return v !== undefined && v !== SELECT_ALL_VALUE ? v : "";
};

type ChipKind = "context" | "subject";
type DimensionChip = {
  key: string;
  label: I18nText;
  value: string;
  kind: ChipKind;
  active: boolean;
  disabled?: boolean;
};

const subjectSemanticIds = computed<Set<string>>(() => {
  if (!props.matchedSetId) return new Set();
  const canonical = resolveSetId(props.matchedSetId);
  const specs = canonical ? SUBJECT_BUTTONS_BY_SET[canonical] : undefined;
  if (!specs?.length) return new Set();
  return new Set(specs.flatMap((s) => s.semanticIds));
});

const activeSubject = ref<string | null>(null);

const subjectButtons = computed<SubjectButton[]>(() =>
  buildSubjectButtons(props.matchedSetId, semanticGroups.value),
);

const subjectMatchCounts = computed<Record<string, number>>(() => {
  const out: Record<string, number> = {};
  const pool = props.metricStreams ?? [];
  if (pool.length === 0) return out;
  const cachedSchemas = (store.state.streams?.metrics as Record<string, any> | undefined) ?? {};
  for (const button of subjectButtons.value) {
    if (!button.semanticIds || button.poolPatterns.length === 0) continue;
    const subjectFieldAliases = new Set<string>();
    for (const sid of button.semanticIds) {
      const group = semanticGroups.value.find((g) => g.id === sid);
      if (group) for (const f of group.fields) subjectFieldAliases.add(f);
    }
    const seen = new Set<string>();
    let matchCount = 0;
    for (const stream of pool) {
      if (seen.has(stream.stream_name)) continue;
      seen.add(stream.stream_name);
      const schema = cachedSchemas[stream.stream_name]?.schema as
        Array<{ name: string }> | undefined;
      if (schema && schema.length > 0 && subjectFieldAliases.size > 0) {
        if (schema.some((c) => subjectFieldAliases.has(c.name))) matchCount++;
      } else if (streamMatchesPatterns(stream.stream_name, button.poolPatterns)) {
        matchCount++;
      }
    }
    for (const sid of button.semanticIds) out[sid] = matchCount;
  }
  return out;
});

const unifiedChips = computed<DimensionChip[]>(() =>
  chipDimensionKeys.value
    .map((key): DimensionChip => {
      const isSubject = subjectSemanticIds.value.has(key);
      const matchCount = isSubject ? (subjectMatchCounts.value[key] ?? 0) : 0;
      // Context chips: active when the field key has a real value in pendingDimensions (not SELECT_ALL_VALUE)
      const contextActive =
        !isSubject &&
        (() => {
          const fields = fieldKeysForSemanticId(key);
          if (fields.length > 0)
            return fields.some((f) => pendingDimensions.value[f] !== SELECT_ALL_VALUE);
          return (
            activeChipKeysLocal.value.has(key) && pendingDimensions.value[key] !== SELECT_ALL_VALUE
          );
        })();
      return {
        key,
        label: raw(correlatedByLabel(key, chipSemanticGroups.value) ?? dimensionDisplayLabel(key)),
        value: originalValueForKey(key),
        kind: isSubject ? "subject" : "context",
        active: isSubject ? activeSubject.value === key : contextActive,
        disabled: isSubject && matchCount === 0,
      };
    })
    .filter((c) => {
      if (!c.value || c.value === SELECT_ALL_VALUE) return false;
      // Subject chips (Pod, Node, Host) are only meaningful on the metrics tab
      if (c.kind === "subject" && activeTab.value !== "metrics") return false;
      return true;
    }),
);

// Helper function to get shorter label from SUBJECT_BUTTONS_BY_SET
const getSubjectButtonLabel = (semanticId: string): string => {
  const canonical = resolveSetId(props.matchedSetId);
  if (!canonical) return semanticId;

  const specs = SUBJECT_BUTTONS_BY_SET[canonical];
  if (!specs) return semanticId;

  const spec = specs.find((s) => s.semanticIds.includes(semanticId));
  if (!spec) return semanticId;
  // `label` only holds names that stay English (Pod, Cloud Run).
  return spec.labelKey ? t(spec.labelKey) : (spec.label ?? semanticId);
};

const pinSubject = (newSubject: string | null, previousSubject: string | null) => {
  if (props.ownFiltersOnly) return false;
  let next = { ...pendingDimensions.value };
  let mutated = false;
  if (previousSubject && next[previousSubject] !== SELECT_ALL_VALUE) {
    next[previousSubject] = SELECT_ALL_VALUE;
    mutated = true;
  }
  if (newSubject) {
    const resolved = originalValueForKey(newSubject);
    if (resolved && next[newSubject] !== resolved) {
      next[newSubject] = resolved;
      mutated = true;
    }
  }
  if (mutated) pendingDimensions.value = next;
  return mutated;
};

// The view the charts opened on covers the whole service; only another one narrows them.
let defaultSubject: string | null = null;
const pickSubject = (subject: string | null) => {
  const previous = activeSubject.value;
  defaultSubject ??= previous;
  if (props.ownFiltersOnly && subject && subject !== previous) {
    const next = { ...pendingDimensions.value };
    if (previous) {
      delete next[previous];
      if (previous in servedDimensions.value) next[previous] = servedDimensions.value[previous];
    }
    const resolved = subject === defaultSubject ? "" : originalValueForKey(subject);
    if (resolved) next[subject] = resolved;
    pendingDimensions.value = next;
  }
  activeSubject.value = subject;
};

const pickOuterTab = (tab: string | number) => {
  const subject = outerTabToSubjectSemanticId[tab];
  if (subject) pickSubject(subject);
  activeOuterTab.value = String(tab);
};

watch(
  [subjectSemanticIds, () => props.matchedSetId, () => props.chipDimensions, subjectMatchCounts],
  ([sids, matchedSetId]) => {
    let mutated = false;
    if (activeSubject.value && sids.has(activeSubject.value)) {
      mutated = pinSubject(activeSubject.value, null);
    } else if (!matchedSetId) {
      activeSubject.value = null;
    } else {
      const canonical = resolveSetId(matchedSetId);
      const specs = canonical ? SUBJECT_BUTTONS_BY_SET[canonical] : undefined;
      if (!specs?.length) {
        activeSubject.value = null;
      } else {
        const counts = subjectMatchCounts.value;
        const ordered = [
          ...specs.filter((s) => s.defaultActive),
          ...specs.filter((s) => !s.defaultActive),
        ];
        let picked: string | null = null;
        for (const spec of ordered) {
          const sid = spec.semanticIds[0];
          if (sid && sids.has(sid) && (counts[sid] ?? 0) > 0) {
            picked = sid;
            break;
          }
        }
        if (picked) {
          activeSubject.value = picked;
          mutated = pinSubject(picked, null);
        }
      }
    }
    if (!mutated) return;
    activeDimensions.value = { ...pendingDimensions.value };
    if (initialLoadCompleted.value) {
      dashboardData.value = null;
      nextTick(() => {
        loadDashboard();
      });
    }
  },
  { immediate: true },
);

const hasNoMetricStreams = computed(() => (props.metricStreams ?? []).length === 0);

// Split chips by type for new UI structure
const tabStreams = computed<StreamInfo[]>(() => {
  if (activeTab.value === "metrics") return props.metricStreams ?? [];
  if (activeTab.value === "traces") return props.traceStreams ?? [];
  return props.logStreams ?? [];
});
const locationIds = useLocationDimensions(
  computed(() => store.state.selectedOrganization.identifier),
);
const contextChips = computed(() => {
  const chips = new Map(
    unifiedChips.value.filter((chip) => chip.kind === "context").map((chip) => [chip.key, chip]),
  );
  return correlatedByKeys(
    [...chips.keys()],
    tabStreams.value,
    chipSemanticGroups.value,
    locationIds.value,
  ).flatMap((key) => chips.get(key) ?? []);
});
const subjectChips = computed(() => unifiedChips.value.filter((chip) => chip.kind === "subject"));

// ── Intent pill row ────────────────────────────────────────────────────────
const activeIntent = ref<IntentId>("all");

const activeSubjectButtonId = computed<string | null>(() => {
  const sid = activeSubject.value;
  if (!sid) return null;
  const button = subjectButtons.value.find(
    (b) => Array.isArray(b.semanticIds) && b.semanticIds.includes(sid),
  );
  return button?.id ?? null;
});

const applyScopeFilter = (streams: StreamInfo[]): StreamInfo[] => {
  if (!isNestedGroupMode.value) {
    // Non-nested: use the subject button's dimension-derived pool patterns (original behaviour)
    const sid = activeSubject.value;
    if (!sid || subjectButtons.value.length === 0) return streams;
    const button = subjectButtons.value.find(
      (b) => Array.isArray(b.semanticIds) && b.semanticIds.includes(sid),
    );
    if (!button || button.poolPatterns.length === 0) return streams;
    return streams.filter((s) => streamMatchesPatterns(s.stream_name, button.poolPatterns));
  }
  // Nested mode: filter by stream-name patterns so node/pod tabs show the right streams
  if (activeOuterTab.value === "nodes") {
    return streams.filter((s) => streamMatchesPatterns(s.stream_name, NODE_PATTERNS));
  }
  if (activeOuterTab.value === "pods") {
    return streams.filter((s) => !streamMatchesPatterns(s.stream_name, NODE_PATTERNS));
  }
  return streams;
};

// Pods lists every stream that is not a node stream, but only pod streams start ticked.
const applyDefaultScopeFilter = (streams: StreamInfo[]): StreamInfo[] =>
  isNestedGroupMode.value && activeOuterTab.value === "pods"
    ? streams.filter((s) => streamMatchesPatterns(s.stream_name, POD_PATTERNS))
    : applyScopeFilter(streams);

const scopedMetricStreams = computed(() => applyScopeFilter(uniqueMetricStreams.value));
const scopedListedStreams = computed(() =>
  scopedMetricStreams.value.filter((s) => !noDataStreamNames.value.has(s.stream_name)),
);

const streamsForActivePill = computed<StreamInfo[]>(() => {
  const scoped = applyDefaultScopeFilter(uniqueMetricStreams.value);
  return filterByIntent(
    scoped,
    activeIntent.value,
    props.matchedSetId,
    activeSubjectButtonId.value,
  );
});

// Only the logs surfaces (Log detail, also in the dashboard drawer, and the results dialog) get
// the listed-metrics fallback and the empty-tab note.
const logsPodNodeTabs = computed(() => props.sourceType === "logs" && isNestedGroupMode.value);
const defaultMetricSelection = (): StreamInfo[] => {
  autoHiddenStreams.clear();
  const alerts = scopedMetricStreams.value.filter(isAlertStream);
  const readByAi = withoutNoDataStreams(
    scopedMetricStreams.value.filter((s) => aiMetricNames.value.has(s.stream_name)),
  );
  if (readByAi.length > 0) return getUniqueStreams([...alerts, ...readByAi]);
  const picked = withoutNoDataStreams(streamsForActivePill.value);
  if (picked.some((s) => !isAlertStream(s)) || !logsPodNodeTabs.value) {
    return getUniqueStreams([...alerts, ...picked]);
  }
  // In the sidebar's order, so the ticks sit at the top of the list. Skipped streams stay
  // auto-hidden, so the next check probes them again instead of forgetting their verdict.
  const listed = groupMetricsByCategory(
    withoutNoDataStreams(scopedMetricStreams.value.filter((s) => !isAlertStream(s))),
    effectiveGroupDefs.value,
  )
    .groups.flatMap((g) => g.streams)
    .slice(0, DEFAULT_SELECTION_LIMIT);
  return getUniqueStreams([...alerts, ...listed]);
};

const applyActivePill = () => {
  userChangedSelection.value = false;
  selectedMetricStreams.value = defaultMetricSelection();
};

let lastIntentInitKey: string | null = null;
watch(
  [() => props.matchedSetId, uniqueMetricStreams, subjectButtons],
  ([matchedSetId, streams]) => {
    if (streams.length === 0) return;
    const key = `${matchedSetId ?? ""}|${streams
      .map((s) => s.stream_name)
      .sort()
      .join(",")}`;
    if (lastIntentInitKey === key) return;
    lastIntentInitKey = key;
    activeIntent.value = pickDefaultIntent(streams, matchedSetId, activeSubjectButtonId.value);
    applyActivePill();
  },
  { immediate: true },
);

// Filter metric streams based on search text
const filteredMetricStreams = computed(() => {
  const streams = uniqueMetricStreams.value;

  if (!metricSearchText.value?.trim()) {
    return streams;
  }

  const searchLower = metricSearchText.value.toLowerCase();
  return streams.filter((stream) => stream.stream_name.toLowerCase().includes(searchLower));
});

// Group the filtered metric streams into configured categories
// In nested mode, also apply scope filter so the sidebar shows only pod/node streams
const groupedFilteredMetricStreams = computed(() =>
  groupMetricsByCategory(
    applyScopeFilter(filteredMetricStreams.value).filter(
      (s) => !noDataStreamNames.value.has(s.stream_name),
    ),
    effectiveGroupDefs.value,
  ),
);

const noDataListedStreams = computed(() =>
  applyScopeFilter(filteredMetricStreams.value).filter((s) =>
    noDataStreamNames.value.has(s.stream_name),
  ),
);

const selectedMetricNames = computed(
  () => new Set(selectedMetricStreams.value.map((s) => s.stream_name)),
);

const listedMetricCount = computed(
  () => uniqueMetricStreams.value.filter((s) => !noDataStreamNames.value.has(s.stream_name)).length,
);
const scopedListedNames = computed(
  () => new Set(scopedListedStreams.value.map((s) => s.stream_name)),
);
const scopedSelectedCount = computed(
  () =>
    selectedMetricStreams.value.filter((s) => scopedListedNames.value.has(s.stream_name)).length,
);

// Each alert chart's own answer, since a raw-row probe can't tell what the alert's query returns.
const emptyAlertCharts = ref<Record<string, boolean>>({});
const failedAlertCharts = ref<Record<string, string>>({});
watch(
  [() => props.timeRange, activeDimensions],
  () => {
    emptyAlertCharts.value = {};
    failedAlertCharts.value = {};
  },
  { deep: true },
);

const onAlertChartResult = (key: string, empty: boolean, error: string) => {
  emptyAlertCharts.value[key] = empty;
  if (error) failedAlertCharts.value[key] = error;
  else delete failedAlertCharts.value[key];
};

// Dropping the answers puts each failed chart back in line to run again.
const retryFailedAlertCharts = () => {
  for (const key of Object.keys(failedAlertCharts.value)) delete emptyAlertCharts.value[key];
  failedAlertCharts.value = {};
};

const selectedAlertStreams = computed(() => {
  const selected = new Set(selectedMetricStreams.value.map((s) => s.stream_name));
  return scopedMetricStreams.value.filter((s) => isAlertStream(s) && selected.has(s.stream_name));
});

// Every pick had no data, so only the alert charts can still keep the whole tab from being empty.
// Once the user changed the selection, it is theirs to read, so no whole-tab note replaces it.
const picksAllNoData = computed(
  () =>
    !userChangedSelection.value &&
    selectedMetricStreams.value.every(isAlertStream) &&
    scopedMetricStreams.value.length > 0 &&
    scopedMetricStreams.value
      .filter((s) => !isAlertStream(s))
      .every((s) => noDataStreamNames.value.has(s.stream_name)),
);

// The alert's own metric counts too: the whole tab is empty only when it had no data either.
const allMetricsNoData = computed(
  () =>
    picksAllNoData.value &&
    selectedAlertStreams.value.every((s) =>
      alertCharts(s).every((c) => emptyAlertCharts.value[c.key] === true),
    ),
);

const allNoDataDescription = computed(() => {
  const range = formatTimeRange(props.timeRange);
  const scope = contextChips.value.map((chip) => `${chip.label} ${chip.value}`).join(", ");
  return scope ? t("correlation.allNoDataScope", { scope, window: range }) : range;
});

const EMPTY_SCOPE_TITLE: Record<string, I18nKey> = {
  pods: "correlation.noPodMetrics",
  nodes: "correlation.noNodeMetrics",
};
// Pods and Nodes split the streams between them, so a tab with none points to the other one.
const emptyScope = computed(() => {
  const titleKey = EMPTY_SCOPE_TITLE[activeOuterTab.value];
  if (!logsPodNodeTabs.value || !titleKey) return null;
  if (scopedMetricStreams.value.length > 0) return null;
  const other = groupDefs.value.find((g) => g.children && g.id !== activeOuterTab.value);
  return other ? { titleKey, otherLabelKey: other.labelKey } : null;
});

const activeChips = computed(() => contextChips.value.filter((chip) => chip.active));
const scopeChipText = computed(() =>
  new Intl.ListFormat(String(locale.value || "en"), { type: "conjunction" }).format(
    activeChips.value.map((chip) => `${chip.label} ${chip.value}`),
  ),
);

// When every automatic pick of the open group had no data, say what was checked and where.
const groupNoDataNote = computed(() => {
  if (userChangedSelection.value) return null;
  const group = activeMetricGroupTab.value;
  const shown = groupedSelectedMetricStreams.value.byGroup[group] ?? [];
  if (shown.some((s) => !isAlertStream(s))) return null;
  const picks = groupMetricsByCategory(
    streamsForActivePill.value.filter((s) => !isAlertStream(s)),
    effectiveGroupDefs.value,
  ).byGroup[group];
  if (!picks?.length || !picks.every((s) => noDataStreamNames.value.has(s.stream_name))) {
    return null;
  }
  const names = picks.map((s) => s.stream_name);
  const count = names.length;
  const chips = activeChips.value;
  const scope = chips.map((chip) => chip.value).join(" / ");
  const list = shortList(names, 3, String(locale.value || "en"), (more) =>
    t("correlation.groupNoDataMore", { count: more }),
  );
  const checked = t("correlation.groupNoDataChecked", {
    list,
    window: formatTimeRange(props.timeRange),
  });
  const verdictKey =
    count === 1
      ? "correlation.groupNoDataNoneOne"
      : count === 2
        ? "correlation.groupNoDataNoneTwo"
        : "correlation.groupNoDataNoneMany";
  const verdict = chips.length
    ? t(verdictKey, { scope: scopeChipText.value })
    : t(`${verdictKey}Unscoped` as typeof verdictKey);
  const title = scope
    ? count === 1
      ? t("correlation.groupNoDataTitleOne", { metric: names[0], scope })
      : t("correlation.groupNoDataTitleMany", { count, scope })
    : count === 1
      ? t("correlation.groupNoDataTitleOneUnscoped", { metric: names[0] })
      : t("correlation.groupNoDataTitleManyUnscoped", { count });
  const remaining = chips.slice(0, -1);
  return {
    picks,
    title,
    description: raw(`${checked} ${verdict}`),
    show:
      count === 1
        ? t("correlation.groupNoDataShowOne")
        : t("correlation.groupNoDataShowMany", { count }),
    widen:
      chips.length >= 2
        ? t("correlation.groupNoDataWiden", {
            scope: remaining.map((chip) => `${chip.label} ${chip.value}`).join(", "),
          })
        : null,
  };
});

// With nothing ticked, a running check shows its spinner: the note waits for the answers.
const showGroupNote = computed(
  () =>
    !!groupNoDataNote.value &&
    !(checkingMetricData.value && selectedMetricStreams.value.length === 0),
);

// Widening drops the last chip's filter, as unticking it in the chip row would.
const widenScope = () => {
  const last = activeChips.value[activeChips.value.length - 1];
  if (!last) return;
  // Only streams on screen or auto-hidden are probed again; a pick opened under another tab is neither.
  for (const s of groupNoDataNote.value?.picks ?? []) autoHiddenStreams.set(s.stream_name, s);
  // The chip's value can sit under its field and its semantic id, and either one left set keeps the filter.
  const group = semanticGroups.value.find((g) => g.id === last.key || g.fields.includes(last.key));
  const keys = [...fieldKeysForSemanticId(last.key), ...(group ? [group.id, ...group.fields] : [])];
  const next = { ...pendingDimensions.value, [last.key]: SELECT_ALL_VALUE };
  for (const key of keys) if (key in next) next[key] = SELECT_ALL_VALUE;
  pendingDimensions.value = next;
  applyDimensionChanges();
};

const droppedTabDimensions = computed(() =>
  droppedDimensions(tabStreams.value, semanticGroups.value),
);

// Group ALL available unique metric streams — drives which tabs are visible
// In nested mode, scope-filter so counts reflect the active outer tab
const groupedUniqueMetricStreams = computed(() =>
  groupMetricsByCategory(applyScopeFilter(uniqueMetricStreams.value), effectiveGroupDefs.value),
);

// Group the currently *selected* metric streams (used by the selector dialog)
const groupedSelectedMetricStreams = computed(() =>
  groupMetricsByCategory(selectedMetricStreams.value, effectiveGroupDefs.value),
);

// Active group tab within the metrics section
const activeMetricGroupTab = ref<string>(effectiveGroupDefs.value[0]?.id ?? "compute");

// When outer tab changes: reset inner tab + sync activeSubject for filtering
watch(
  activeOuterTab,
  (tabId) => {
    const first = effectiveGroupDefs.value[0]?.id;
    if (first) activeMetricGroupTab.value = first;
    // Apply the same scope filter that the "View by Pod/Node" chip would apply
    const semanticId = outerTabToSubjectSemanticId[tabId];
    if (semanticId) activeSubject.value = semanticId;
  },
  { immediate: true },
);

// Per-group dashboard data and render key
const groupedDashboardData = ref<Partial<Record<string, any>>>({});
const groupedDashboardRenderKey = ref(0);

// Dashboard shown for the currently active group tab
const activeDashboardForGroup = computed(
  () => groupedDashboardData.value[activeMetricGroupTab.value] ?? null,
);

// The regular average panel of each alert stream, charted when the alert's query cannot run.
const alertFallbackPanels = ref<Record<string, any>>({});

// The selected alert streams of the open group, one chart per distinct alert query.
type AlertChartItem = { stream: StreamInfo; chart: AlertChart; firings: AlertFiring[] };

// A chip the user edited or dropped (Widen included) moves the alert chart's scope too; the query text stays.
const alertChartItem = (stream: StreamInfo, chart: AlertChart): AlertChartItem => {
  const ids = new Set(chart.alerts.map((a) => a.id));
  const firings = (props.alertFirings ?? []).filter((f) => ids.has(f.alert_id));
  const filters = stream.filters ?? {};
  const edited = applyDimensionEditsToFilters(
    filters,
    userEdits.value,
    buildFieldToGroupIdMap(semanticGroups.value),
  );
  const scope = Object.fromEntries(
    Object.entries(edited).filter(([, value]) => value !== SELECT_ALL_VALUE),
  );
  return { stream: { ...stream, filters: scope }, chart, firings };
};

const activeAlertCharts = computed<AlertChartItem[]>(() => {
  const alerts = selectedMetricStreams.value.filter(isAlertStream);
  const inGroup =
    groupMetricsByCategory(alerts, effectiveGroupDefs.value).byGroup[activeMetricGroupTab.value] ??
    [];
  return inGroup.flatMap((stream) =>
    alertCharts(stream).map((chart) => alertChartItem(stream, chart)),
  );
});

// Alert charts of other groups run out of sight only while the whole-tab note waits on them.
const unseenAlertCharts = computed<AlertChartItem[]>(() => {
  if (!picksAllNoData.value) return [];
  const shown = new Set(activeAlertCharts.value.map((item) => item.chart.key));
  return selectedAlertStreams.value.flatMap((stream) =>
    alertCharts(stream)
      .filter((c) => !shown.has(c.key) && emptyAlertCharts.value[c.key] === undefined)
      .map((chart) => alertChartItem(stream, chart)),
  );
});

// An out-of-sight chart's failure would leave the tab blank, so it takes the empty note's place.
const alertFailureNote = computed(() => {
  if (!picksAllNoData.value) return null;
  const alerts = selectedAlertStreams.value;
  const items = alerts.flatMap((stream) => alertCharts(stream).map((chart) => ({ stream, chart })));
  const failed = items.filter(({ chart }) => failedAlertCharts.value[chart.key]);
  const shown = new Set(activeAlertCharts.value.map((item) => item.chart.key));
  const first = failed.find(({ chart }) => !shown.has(chart.key));
  const settled = items.every(
    ({ chart }) => emptyAlertCharts.value[chart.key] === true || failedAlertCharts.value[chart.key],
  );
  if (!first || !settled) return null;
  const byGroup = groupMetricsByCategory(alerts, effectiveGroupDefs.value).byGroup;
  const groupId = Object.keys(byGroup).find((id) =>
    byGroup[id]?.some((s) => s.stream_name === first.stream.stream_name),
  );
  const labelKey = effectiveGroupDefs.value.find((g) => g.id === groupId)?.labelKey;
  const names = new Intl.ListFormat(String(locale.value || "en"), { type: "conjunction" }).format(
    first.chart.alerts.map((a) => a.name),
  );
  const stream = first.stream.stream_name;
  const error = failedAlertCharts.value[first.chart.key];
  return {
    title:
      failed.length > 1
        ? t("correlation.alertQueryFailedMore", { stream, count: failed.length - 1 })
        : t("correlation.alertQueryFailed", { stream }),
    description: labelKey
      ? t("correlation.alertQueryFailedIn", { alerts: names, group: t(labelKey), error })
      : t("correlation.alertQueryFailedDetail", { alerts: names, error }),
  };
});

const alertMarkerText = (stream: StreamInfo) => {
  const count = stream.alerts?.length ?? 0;
  return count > 1 ? t("correlation.alertMarkerCount", { count }) : t("correlation.alertMarker");
};

const alertWatchedBy = (stream: StreamInfo) =>
  t("correlation.alertWatchedBy", {
    names: new Intl.ListFormat(String(locale.value || "en"), { type: "conjunction" }).format(
      (stream.alerts ?? []).map((a) => a.name),
    ),
  });

// Tabs are visible for every group that has at least one AVAILABLE metric stream
// (not just selected ones, so all groups always appear if they have any metrics)
const nonEmptyGroupTabs = computed(() =>
  groupIds.value.filter((g) => (groupedUniqueMetricStreams.value.byGroup[g]?.length ?? 0) > 0),
);

/**
 * (Re)generate per-group dashboards from the currently selected streams.
 * Sidebar checkboxes control which metrics are selected and thus shown per group.
 * Pure computation � no API calls. Schemas are already cached in the store.
 */
const regenerateGroupDashboards = (config: MetricsCorrelationConfig) => {
  const grouped = groupMetricsByCategory(selectedMetricStreams.value, effectiveGroupDefs.value);
  const next: Partial<Record<string, any>> = {};
  const fallbacks: Record<string, any> = {};
  for (const stream of selectedMetricStreams.value.filter(isAlertStream)) {
    fallbacks[stream.stream_name] = generateDashboard([stream], config).tabs[0].panels[0];
  }
  alertFallbackPanels.value = fallbacks;
  const withAlerts = new Set(
    groupIds.value.filter((g) => (grouped.byGroup[g] ?? []).some(isAlertStream)),
  );

  for (const gId of groupIds.value) {
    // Alert streams draw their own charts above the group's dashboard.
    const streams = (grouped.byGroup[gId] ?? []).filter((s) => !isAlertStream(s));
    if (streams.length > 0) {
      next[gId] = generateDashboard(
        streams,
        config,
        store.state.theme,
        props.panelWidth,
        props.panelHeight,
      );
    }
  }

  groupedDashboardData.value = next;
  groupedDashboardRenderKey.value++;

  // The first charts open on the alert's group; later, an emptied tab moves to the first full one.
  const shows = (g: string) => !!next[g] || withAlerts.has(g);
  const alertGroup = groupIds.value.find((g) => withAlerts.has(g));
  if (alertGroup && !alertGroupOpened) {
    alertGroupOpened = true;
    activeMetricGroupTab.value = alertGroup;
  } else if (!shows(activeMetricGroupTab.value)) {
    const first = groupIds.value.find(shows);
    if (first) activeMetricGroupTab.value = first;
  }
};
let alertGroupOpened = false;

/**
 * Drop every rendered metric chart (both the flat and per-group dashboards).
 * Used when the selection empties out, so the "no metrics" empty state shows
 * instead of the previous selection's charts.
 */
const clearMetricDashboards = () => {
  dashboardData.value = null;
  dashboardRenderKey.value++;
  groupedDashboardData.value = {};
  groupedDashboardRenderKey.value++;
};

// Select all metrics in a group (adds any that aren't already selected)
const selectAllInGroup = (groupId: string) => {
  const groupStreams = groupedFilteredMetricStreams.value.byGroup[groupId];
  const alreadySelected = new Set(selectedMetricStreams.value.map((s) => s.stream_name));
  const toAdd = groupStreams.filter((s) => !alreadySelected.has(s.stream_name));
  if (toAdd.length === 0) return;
  userChangedSelection.value = true;
  selectedMetricStreams.value = [...selectedMetricStreams.value, ...toAdd];
};

// Deselect all metrics in a group
const deselectAllInGroup = (groupId: string) => {
  const groupStreamNames = new Set(
    groupedFilteredMetricStreams.value.byGroup[groupId].map((s) => s.stream_name),
  );
  userChangedSelection.value = true;
  selectedMetricStreams.value = selectedMetricStreams.value.filter(
    (s) => !groupStreamNames.has(s.stream_name),
  );
};

// Return selection state for a group: 'all' | 'partial' | 'none'
const getGroupSelectionState = (groupId: string): "all" | "partial" | "none" => {
  const groupStreams = groupedFilteredMetricStreams.value.byGroup[groupId];
  if (groupStreams.length === 0) return "none";
  const selectedCount = groupStreams.filter((s) =>
    selectedMetricStreams.value.some((sel) => sel.stream_name === s.stream_name),
  ).length;
  if (selectedCount === 0) return "none";
  if (selectedCount === groupStreams.length) return "all";
  return "partial";
};

const currentOrgIdentifier = computed(() => {
  return store.state.selectedOrganization.identifier;
});

const titleName = computed(() =>
  qualifiedName(
    props.displayServiceName || props.serviceName,
    props.serviceDisplay?.display_qualifier,
  ),
);
const serviceDimensionKey = computed(() => {
  const serviceFields = semanticGroups.value.find((group) => group.id === "service")?.fields ?? [];
  const keys = Object.keys(props.matchedDimensions ?? {}).filter(
    (key) => props.matchedDimensions[key]?.toLowerCase() === props.serviceName.toLowerCase(),
  );
  return keys.find((key) => serviceFields.includes(key)) ?? keys[0] ?? null;
});
const serviceFilterNote = computed(() => {
  if (!showsDetectedAs(props.serviceName, props.displayServiceName)) return "";
  return props.serviceDisplay?.display_source === "trace"
    ? t("serviceVersions.names.traceNameDetectedAs", { name: props.serviceName })
    : t("serviceVersions.names.detectedAs", { name: props.serviceName });
});
const versionPlace = computed(() =>
  placeFromDimensions(
    [
      props.chipDimensions,
      props.matchedDimensions,
      props.additionalDimensions,
      props.availableDimensions,
    ],
    semanticGroups.value,
    locationIds.value,
  ),
);
const versionTraceFilter = computed(() => appliedFilterSql(sortedTraceStreams.value[0]));
const {
  scope: versionScope,
  instanceVersion: versionInstance,
  summary: versionsSummary,
} = useCorrelationVersions({
  org: currentOrgIdentifier,
  user: computed(() => store.state.userInfo?.email || ""),
  displayName: computed(() => props.displayServiceName),
  displaySource: computed(() => props.serviceDisplay?.display_source),
  place: versionPlace,
  traceStream: computed(() => sortedTraceStreams.value[0]?.stream_name),
  traceFilter: versionTraceFilter,
  instance: computed(() =>
    correlationInstance(
      sortedTraceStreams.value[0],
      [
        props.chipDimensions,
        props.matchedDimensions,
        props.additionalDimensions,
        semanticRecordDimensions(props.availableDimensions, semanticGroups.value),
      ],
      semanticGroups.value,
      locationIds.value,
    ),
  ),
  startTime: computed(() => props.timeRange.startTime),
  endTime: computed(() => props.timeRange.endTime),
  enabled: isOpen,
  scopeEnabled: computed(() => props.mode === "dialog"),
  logTime: computed(() => {
    const at = Number(props.sourceEvent?.timestamp);
    return Number.isFinite(at) && at > 0 ? at : undefined;
  }),
});
const versionFilter = ref<string>(SELECT_ALL_VALUE);
// The version the shown dimension-based traces were fetched with, so a filter change refetches once.
let tracesVersion: string = SELECT_ALL_VALUE;
const versionOptions = computed(() =>
  versionsSummary.value.versions.length
    ? [
        { label: t("serviceVersions.correlation.allVersions"), value: SELECT_ALL_VALUE },
        ...versionsSummary.value.versions.map((entry) => ({
          label: raw(entry.version),
          value: entry.version,
        })),
      ]
    : [],
);
// A version pick that matches no trace keeps the list header, so the pick can be undone.
const showTracesList = computed(
  () =>
    traceCorrelationMode.value === "dimension-based" &&
    (tracesForDimensions.value.length > 0 || versionFilter.value !== SELECT_ALL_VALUE),
);
// Drawn outside the request states, so a failed or pending pick can still be changed or cleared.
const showTracesHeader = computed(
  () =>
    traceCorrelationMode.value === "dimension-based" &&
    (showTracesList.value || tracesLoading.value || !!tracesError.value),
);
const withVersionFilter = (parts: string[]) =>
  (versionFilter.value === SELECT_ALL_VALUE
    ? parts
    : [...parts, versionCondition(versionFilter.value)]
  ).join(" AND ");
watch([versionFilter, () => tracesLoading.value], () => {
  if (
    !tracesLoading.value &&
    traceCorrelationMode.value === "dimension-based" &&
    tracesVersion !== versionFilter.value
  )
    loadCorrelatedTraces();
});

const currentTimeObj = computed(() => {
  // props.timeRange is in microseconds; the Dates carry them unconverted (invalid as dates), which the dashboard charts accept.
  const timeObj = {
    __global: {
      start_time: new Date(props.timeRange.startTime),
      end_time: new Date(props.timeRange.endTime),
    },
  };

  return timeObj;
});

// Toggle metric stream selection
const toggleMetricStream = (stream: StreamInfo) => {
  userChangedSelection.value = true;
  autoHiddenStreams.delete(stream.stream_name);
  const index = selectedMetricStreams.value.findIndex((s) => s.stream_name === stream.stream_name);

  if (index > -1) {
    // Remove stream
    selectedMetricStreams.value = selectedMetricStreams.value.filter(
      (s) => s.stream_name !== stream.stream_name,
    );
  } else {
    selectedMetricStreams.value = [...selectedMetricStreams.value, stream];
  }
};

// Get dropdown options for a dimension
const getDimensionOptions = (key: string, currentValue: string) => {
  // Get the original value - could be from matched (stable) or additional (unstable) dimensions
  const originalValue = props.matchedDimensions[key] || props.additionalDimensions?.[key];
  const isUnstable = unstableDimensionKeys.value.has(key);

  // Create options array
  const options = [
    {
      label: t("correlation.all"),
      value: SELECT_ALL_VALUE,
    },
  ];

  // Add the original value option if it exists and is not already SELECT_ALL_VALUE
  if (originalValue && originalValue !== SELECT_ALL_VALUE) {
    options.push({
      label: isUnstable
        ? t("correlation.currentValueOption", { value: originalValue })
        : raw(originalValue),
      value: originalValue,
    });
  }

  // Add the current value if it's different from both original and SELECT_ALL_VALUE
  // This preserves previously selected values in the dropdown
  if (currentValue && currentValue !== SELECT_ALL_VALUE && currentValue !== originalValue) {
    options.push({
      label: raw(currentValue),
      value: currentValue,
    });
  }

  if (key !== serviceDimensionKey.value) return options;
  return options.map((option) =>
    option.value.toLowerCase() === props.serviceName.toLowerCase()
      ? { ...option, label: raw(titleName.value) }
      : option,
  );
};

// Fetch metric schemas for all streams in one call
const fetchMetricSchemas = async (streamNames: string[]) => {
  try {
    // Check if we already have schemas in store
    const cachedMetrics = store.state.streams.metrics || {};
    const missingStreams = streamNames.filter((name) => !cachedMetrics[name]?.metrics_meta);

    if (missingStreams.length === 0) {
      return cachedMetrics;
    }

    // Fetch all metric streams with schema in one API call
    const response = await streamService.nameList(
      currentOrgIdentifier.value,
      "metrics",
      true, // fetchSchema = true
      -1,
      -1,
      "",
      "",
      false,
    );

    if (response.data?.list) {
      // Build a map of stream name to schema data
      const schemasMap: Record<string, any> = {};
      for (const stream of response.data.list) {
        if (stream.name && stream.metrics_meta) {
          schemasMap[stream.name] = stream;
        }
      }

      // Update store with new schemas
      const updatedMetrics = { ...cachedMetrics, ...schemasMap };
      store.dispatch("streams/setMetricsStreams", updatedMetrics);

      return updatedMetrics;
    }

    return cachedMetrics;
  } catch (err) {
    console.error("[TelemetryCorrelationDashboard] Error fetching schemas:", err);
    return store.state.streams.metrics || {};
  }
};

// Handle pending dimension value change from DimensionFiltersBar component
const handleDimensionUpdate = ({ key, value }: { key: string; value: string }) => {
  pendingDimensions.value[key] = value;
  // console.log("[TelemetryCorrelationDashboard] Pending dimension changed:", pendingDimensions.value);
  // No action needed - hasPendingChanges computed will update automatically
};

// Handle pending dimension value change - just updates pending state, doesn't regenerate queries
const onPendingDimensionChange = () => {
  // console.log("[TelemetryCorrelationDashboard] Pending dimension changed:", pendingDimensions.value);
  // No action needed - hasPendingChanges computed will update automatically
};

// Apply pending dimension changes and regenerate dashboard
const applyDimensionChanges = () => {
  // Copy pending to active
  activeDimensions.value = { ...pendingDimensions.value };

  // Reload the dashboard with updated filters
  loadDashboard();
  if (initialLoadCompleted.value) void runNoDataCheck();
};

watch(uniqueMetricStreams, () => {
  if (initialLoadCompleted.value) void runNoDataCheck();
});

watch([activeTab, () => props.shown], () => void runNoDataCheck());

watch(
  () => props.timeRange,
  () => {
    if (initialLoadCompleted.value) void runNoDataCheck();
  },
  { deep: true },
);

const applyNoDataResult = (found: Set<string>) => {
  const alerts = new Set(uniqueMetricStreams.value.filter(isAlertStream).map((s) => s.stream_name));
  const names = new Set([...found].filter((name) => !alerts.has(name)));
  noDataStreamNames.value = names;
  const followsDefault = logsPodNodeTabs.value || aiMetricNames.value.size > 0;
  if (followsDefault && !userChangedSelection.value) return refreshDefaultSelection();
  const restored = [...autoHiddenStreams.values()].filter((s) => !names.has(s.stream_name));
  for (const s of restored) autoHiddenStreams.delete(s.stream_name);
  const kept = withoutNoDataStreams(selectedMetricStreams.value);
  const keptNames = new Set(kept.map((s) => s.stream_name));
  const next = [...kept, ...restored.filter((s) => !keptNames.has(s.stream_name))];
  if (next.length !== selectedMetricStreams.value.length || restored.length > 0) {
    selectedMetricStreams.value = next;
    // The empty state must not wait out the reload debounce behind charts already drawn.
    if (next.every(isAlertStream)) clearMetricDashboards();
  }
};

// A default selection follows each answer, so an emptied one falls back and a hidden one returns.
const refreshDefaultSelection = () => {
  const next = defaultMetricSelection();
  const current = new Set(selectedMetricStreams.value.map((s) => s.stream_name));
  if (next.length === current.size && next.every((s) => current.has(s.stream_name))) return;
  selectedMetricStreams.value = next;
  if (next.every(isAlertStream)) clearMetricDashboards();
};

// The analysis can answer after the list is drawn; it never undoes the user's own ticks.
watch(
  () => (props.aiMetrics ?? []).join(","),
  () => {
    if (!userChangedSelection.value) refreshDefaultSelection();
  },
);

/** The ticks are the alerts' and the AI's metrics, not the usual picks. */
const signalsPicked = computed(
  () =>
    !userChangedSelection.value &&
    selectedMetricStreams.value.some((s) => aiMetricNames.value.has(s.stream_name)),
);

interface ServerDataCheck {
  of: StreamInfo[];
  range: TimeRange;
  shown: Promise<StreamInfo[]>;
  all: Promise<StreamInfo[]>;
  done: boolean;
  /** Set once nobody waits for it, so the rest of the list is never asked. */
  dropped: boolean;
  /** Cancels the requests already sent; an aborted check leaves its streams unknown. */
  controller: AbortController;
}
let serverDataCheck: ServerDataCheck | null = null;
// One question per answer set and window, however often an edit re-runs the check; the streams
// on screen go first so their answer does not wait behind the whole list.
const serverCheckedStreams = () => {
  const { checkMetricData: ask, metricStreams: of, timeRange } = props;
  if (!ask) return null;
  if (serverDataCheck?.of !== of || !isEqual(serverDataCheck.range, timeRange)) {
    // The old check ends first, or an equal replacement would be cancelled along with it.
    dropServerCheck();
    const range = { ...timeRange };
    const names = [...new Set(of.map((s) => s.stream_name))];
    const onScreen = new Set(selectedMetricStreams.value.map((s) => s.stream_name));
    const controller = new AbortController();
    const check = (streams: string[]): Promise<StreamInfo[]> =>
      streams.length === 0
        ? Promise.resolve([])
        : ask(range, streams, controller.signal)
            .then((answer) => answer.filter((s) => typeof s.has_data === "boolean"))
            .catch(() => []);
    const shown = check(names.filter((n) => onScreen.has(n)));
    const entry: ServerDataCheck = {
      of,
      range,
      shown,
      all: shown,
      done: false,
      dropped: false,
      controller,
    };
    entry.all = shown.then(async (first) =>
      entry.dropped ? first : [...first, ...(await check(names.filter((n) => !onScreen.has(n))))],
    );
    void entry.all.then(() => (entry.done = true));
    serverDataCheck = entry;
  }
  return serverDataCheck;
};

const dropServerCheck = () => {
  if (!serverDataCheck) return;
  serverDataCheck.dropped = true;
  serverDataCheck.controller.abort();
  serverDataCheck = null;
};

// Leaving the row, the dialog, the tab or the place ends the check, including requests already sent.
const stopDataCheck = () => {
  noDataCheckRun += 1;
  noDataCheckController?.abort();
  noDataCheckKey = "";
  dropServerCheck();
  checkingMetricData.value = false;
};

const headerPlaceScope = computed<PlaceScope | null>(() => {
  const scope = props.placeScope;
  if (!scope) return null;
  const choose = async (place: ServicePlace | null) => {
    stopDataCheck();
    const run = noDataCheckRun;
    try {
      await scope.choose(place);
    } finally {
      // A new answer or leaving the view starts its own run; a pick that kept this answer asks again.
      if (run === noDataCheckRun) void runNoDataCheck();
    }
  };
  return { ...scope, choose };
});

// Until the rest is answered, a stream off screen keeps its last verdict.
const applyShownDataCheck = (
  streams: StreamInfo[],
  shown: StreamInfo[],
  metricSchemas: Record<string, any>,
) => {
  const answered = new Set(shown.map((s) => s.stream_name));
  const next = new Set(noDataStreamNames.value);
  const targets = metricProbeTargets(withServerDataCheck(streams, shown), {
    userEdits: userEdits.value,
    semanticGroups: semanticGroups.value,
    metricSchemas,
  });
  for (const { stream } of targets) {
    if (!answered.has(stream.stream_name) || stream.has_data === undefined) continue;
    if (stream.has_data) next.delete(stream.stream_name);
    else next.add(stream.stream_name);
  }
  // A probe of the previous answer would overwrite this one, so the full check starts over.
  noDataCheckController?.abort();
  noDataCheckKey = "";
  applyNoDataResult(next);
};

const runNoDataCheck = async () => {
  if (activeTab.value !== "metrics" || !props.shown) {
    // A finished check is kept, so showing the tab again asks nothing.
    if (checkingMetricData.value) stopDataCheck();
    return;
  }
  const run = ++noDataCheckRun;
  // An alert's stream stays ticked whatever a check says, so none is asked about it.
  const streams = uniqueMetricStreams.value.filter((s) => !isAlertStream(s));
  if (streams.length === 0) {
    noDataCheckController?.abort();
    noDataCheckKey = "";
    checkingMetricData.value = false;
    applyNoDataResult(new Set());
    return;
  }
  checkingMetricData.value = true;
  try {
    await checkMetricStreams(run, streams);
  } finally {
    if (run === noDataCheckRun) checkingMetricData.value = false;
  }
};

const checkMetricStreams = async (run: number, listed: StreamInfo[]) => {
  // A served `has_data` from another range says nothing about this one, so only a check of it decides.
  const inRange = servedInRange();
  const streams = inRange ? listed : listed.map((s) => ({ ...s, has_data: undefined }));
  const server = serverCheckedStreams();
  // Subject overrides resolve against the schema, so probing before it loads would test another WHERE.
  const schemas = fetchMetricSchemas(streams.map((s) => s.stream_name));
  if (server && !server.done) {
    const [metricSchemas, shown] = await Promise.all([schemas, server.shown]);
    if (run !== noDataCheckRun) return;
    applyShownDataCheck(streams, shown, metricSchemas);
  }
  // The served answer lands before any probe while the scope is still the served one.
  const trusted =
    !!props.trustServerDataCheck &&
    isEqual(activeDimensions.value, servedDimensions.value) &&
    inRange;
  if (trusted) {
    const served = new Set(streams.filter((s) => s.has_data === false).map((s) => s.stream_name));
    const known = new Set(streams.filter((s) => s.has_data === true).map((s) => s.stream_name));
    const next = [...noDataStreamNames.value].filter((name) => !known.has(name));
    applyNoDataResult(new Set([...next, ...served]));
  }
  const [metricSchemas, checked] = await Promise.all([schemas, server?.all ?? []]);
  if (run !== noDataCheckRun) return;
  // Streams the check took off screen count as on screen, so a repeat run asks the same probes.
  const onScreen = new Set([
    ...selectedMetricStreams.value.map((s) => s.stream_name),
    ...autoHiddenStreams.keys(),
  ]);
  const targets = metricProbeTargets(withServerDataCheck(streams, checked), {
    userEdits: userEdits.value,
    semanticGroups: semanticGroups.value,
    metricSchemas,
    trustServed: trusted,
  }).filter((t) => t.stream.has_data !== undefined || onScreen.has(t.stream.stream_name));
  const key = JSON.stringify([
    targets.map((t) => [t.stream.stream_name, t.where, t.stream.has_data]),
    props.timeRange,
  ]);
  // The same probes are already running; their answer lands as this run's.
  if (key === noDataCheckKey) return void (await noDataProbes);
  noDataCheckKey = key;
  noDataCheckController?.abort();
  const controller = new AbortController();
  noDataCheckController = controller;
  const whereByName = new Map(targets.map((t) => [t.stream.stream_name, t.where]));
  const probes = findNoDataMetricStreams({
    streams: targets.map((t) => t.stream),
    signal: controller.signal,
    // A partial answer rejects, so a timed-out probe counts as unknown and the stream stays listed.
    probe: async (stream, signal) => {
      const rows = await streamTraceRows({
        org: currentOrgIdentifier.value,
        sql: metricExistenceSql(stream.stream_name, whereByName.get(stream.stream_name) ?? ""),
        startTime: props.timeRange.startTime,
        endTime: props.timeRange.endTime,
        size: 1,
        signal,
        streamType: "metrics",
      });
      return rows.length > 0;
    },
  });
  noDataProbes = probes.catch(() => null);
  const found = await probes;
  if (noDataCheckController !== controller || controller.signal.aborted) return;
  applyNoDataResult(found ?? new Set());
};

const loadDashboard = async () => {
  try {
    loading.value = true;
    error.value = null;

    // Fetch metric schemas for all selected streams
    let metricSchemas: Record<string, any> = {};
    if (selectedMetricStreams.value.length > 0) {
      const streamNames = selectedMetricStreams.value.map((s) => s.stream_name);
      metricSchemas = await fetchMetricSchemas(streamNames);
    }

    const config: MetricsCorrelationConfig = {
      serviceName: props.serviceName,
      displayServiceName: titleName.value,
      userEdits: userEdits.value,
      metricStreams: selectedMetricStreams.value,
      logStreams: sortedLogStreams.value,
      traceStreams: sortedTraceStreams.value,
      orgIdentifier: currentOrgIdentifier.value,
      timeRange: props.timeRange,
      sourceStream: props.sourceStream,
      sourceType: props.sourceType,
      availableDimensions: props.availableDimensions,
      metricSchemas: metricSchemas,
      semanticGroups: semanticGroups.value,
    };

    // Generate metrics dashboard JSON (if we have metrics)
    if (selectedMetricStreams.value.length > 0) {
      const dashboard = generateDashboard(
        selectedMetricStreams.value,
        config,
        store.state.theme,
        props.panelWidth,
        props.panelHeight,
      );
      dashboardData.value = dashboard;
      dashboardRenderKey.value++;
      regenerateGroupDashboards(config);
    } else {
      // Nothing selected: clear rather than leave the previous charts standing.
      clearMetricDashboards();
    }

    // Generate logs dashboard JSON
    // If we have correlated log streams from API, use those
    // Otherwise, if coming from logs page, use the source stream with matched dimensions
    const shouldGenerateLogsDashboard =
      (props.logStreams && props.logStreams.length > 0) ||
      (props.sourceType === "logs" && props.sourceStream);

    if (shouldGenerateLogsDashboard) {
      const logsDashboard = generateLogsDashboard(
        props.logStreams || [],
        config,
        props.logsPanelWidth,
        props.logsPanelHeight,
      );
      logsDashboardData.value = logsDashboard;
      logsDashboardRenderKey.value++;
    } else {
      // console.log("[TelemetryCorrelationDashboard] No log streams and not from logs page");
    }
  } catch (err: any) {
    // console.error("[TelemetryCorrelationDashboard] Error loading correlation dashboard:", err);
    const message: string = err.message || t("correlation.failedToLoad");
    error.value = message;
    showErrorNotification(raw(message));
  } finally {
    loading.value = false;
  }
};

/**
 * Add new metric panels without re-rendering existing ones
 * This is called when user adds new metrics to avoid reloading all panels
 * Uses cached panel data if available to avoid refetching
 */
const addMetricPanels = async (addedStreams: StreamInfo[]) => {
  if (!dashboardData.value || !dashboardData.value.tabs?.[0]?.panels) {
    // No existing dashboard, do full load
    loadDashboard();
    return;
  }

  try {
    // Get current panels
    const currentPanels = dashboardData.value.tabs[0].panels;
    const timestamp = Date.now();

    // Separate streams into cached and new ones
    const cachedPanels: any[] = [];
    const streamsNeedingGeneration: StreamInfo[] = [];

    addedStreams.forEach((stream) => {
      const cached = panelDataCache.value.get(stream.stream_name);
      if (cached && timestamp - cached.timestamp < PANEL_CACHE_DURATION) {
        // Use cached panel data (no API call needed)
        cachedPanels.push({ stream, cachedPanel: cached.panel });
      } else {
        // Need to generate new panel (will fetch data)
        streamsNeedingGeneration.push(stream);
        // Clean up stale cache entry
        panelDataCache.value.delete(stream.stream_name);
      }
    });

    let newPanels: any[] = [];

    // Generate panels for streams that need fresh data
    if (streamsNeedingGeneration.length > 0) {
      const newStreamNames = streamsNeedingGeneration.map((s) => s.stream_name);
      const newSchemas = await fetchMetricSchemas(newStreamNames);

      const config: MetricsCorrelationConfig = {
        serviceName: props.serviceName,
        displayServiceName: titleName.value,
        userEdits: userEdits.value,
        metricStreams: streamsNeedingGeneration,
        logStreams: sortedLogStreams.value,
        traceStreams: sortedTraceStreams.value,
        orgIdentifier: currentOrgIdentifier.value,
        timeRange: props.timeRange,
        sourceStream: props.sourceStream,
        sourceType: props.sourceType,
        availableDimensions: props.availableDimensions,
        metricSchemas: newSchemas,
        semanticGroups: semanticGroups.value,
      };

      const newDashboard = generateDashboard(
        streamsNeedingGeneration,
        config,
        store.state.theme,
        props.panelWidth,
        props.panelHeight,
      );
      newPanels = newDashboard.tabs[0].panels;
    }

    // Combine cached panels with newly generated ones
    // Deep clone cached panels to avoid modifying the cache
    const allPanelsToAdd = [
      ...cachedPanels.map((cp) => JSON.parse(JSON.stringify(cp.cachedPanel))),
      ...newPanels,
    ];

    // Find the maximum Y position from existing panels to place new panels below
    let maxY = 0;
    currentPanels.forEach((p: any) => {
      if (p.layout) {
        const panelBottom = (p.layout.y || 0) + (p.layout.h || 16);
        if (panelBottom > maxY) maxY = panelBottom;
      }
    });

    const grid = 192;
    // Update layout positions for all panels being added
    allPanelsToAdd.forEach((panel: any, index: number) => {
      const uniqueId = `${panel.layout.i}_${timestamp}_${index}`;
      // Preserve original layout properties (w, h) from generateDashboard or cache
      panel.layout = {
        ...panel.layout,
        x: (index % Math.floor(grid / (props.panelWidth ?? 64))) * (props.panelWidth ?? 64),
        y:
          maxY +
          Math.floor(index / Math.floor(grid / (props.panelWidth ?? 64))) *
            (props.panelHeight ?? 16),
        i: uniqueId,
      };
      panel.id = `${panel.id}_${timestamp}`;
    });

    // Create new dashboard object by appending panels
    const updatedDashboard = {
      ...dashboardData.value,
      tabs: [
        {
          ...dashboardData.value.tabs[0],
          panels: [...currentPanels, ...allPanelsToAdd],
        },
        ...dashboardData.value.tabs.slice(1),
      ],
    };

    dashboardData.value = updatedDashboard;

    // Regenerate per-group dashboards so the group tabs stay up to date
    const groupConfig: MetricsCorrelationConfig = {
      serviceName: props.serviceName,
      displayServiceName: titleName.value,
      userEdits: userEdits.value,
      metricStreams: selectedMetricStreams.value,
      logStreams: sortedLogStreams.value,
      traceStreams: sortedTraceStreams.value,
      orgIdentifier: currentOrgIdentifier.value,
      timeRange: props.timeRange,
      sourceStream: props.sourceStream,
      sourceType: props.sourceType,
      availableDimensions: props.availableDimensions,
      metricSchemas: store.state.streams.metrics || {},
      semanticGroups: semanticGroups.value,
    };
    regenerateGroupDashboards(groupConfig);

    // Wait for DOM to fully update before refreshing GridStack
    await nextTick();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    await nextTick();

    if (dashboardChartsRef.value?.refreshGridStack) {
      await dashboardChartsRef.value.refreshGridStack();

      // Additional refresh after a short delay to ensure proper layout
      setTimeout(async () => {
        if (dashboardChartsRef.value?.refreshGridStack) {
          await dashboardChartsRef.value.refreshGridStack();
        }
      }, 100);
    }
  } catch (err: any) {
    console.error(
      "[TelemetryCorrelationDashboard] Error adding metric panels, falling back to full reload:",
      err,
    );
    loadDashboard();
  }
};

const onClose = () => {
  stopDataCheck();
  if (props.mode === "dialog") {
    isOpen.value = false;
  }
  // Reset initial load flag for next open
  initialLoadCompleted.value = false;
  emit("close");
};

// Helper function to format time range
const formatTimeRange = (range: TimeRange) =>
  t("correlation.timeRangeWithDuration", timeRangeParams(range, store.state.timezone || "UTC"));

// ============= TRACE CORRELATION FUNCTIONS =============

/**
 * Derive all possible field name variations from a base field name
 * For example, "trace_id" -> ["trace_id", "traceId", "traceid", "trace-id", "TraceId", "TRACE_ID", etc.]
 */
const deriveFieldNameVariations = (baseFieldName: string): string[] => {
  const variations = new Set<string>();

  // Add the original
  variations.add(baseFieldName);

  // Normalize to get base words (split by _, -, or camelCase)
  const words = baseFieldName
    .replace(/([a-z])([A-Z])/g, "$1_$2") // camelCase to snake_case
    .replace(/-/g, "_") // kebab to snake
    .toLowerCase()
    .split("_")
    .filter((w) => w.length > 0);

  if (words.length > 0) {
    // snake_case: trace_id
    variations.add(words.join("_"));

    // UPPER_SNAKE_CASE: TRACE_ID
    variations.add(words.join("_").toUpperCase());

    // kebab-case: trace-id
    variations.add(words.join("-"));

    // camelCase: traceId
    const camelCase =
      words[0] +
      words
        .slice(1)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join("");
    variations.add(camelCase);

    // PascalCase: TraceId
    const pascalCase = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
    variations.add(pascalCase);

    // lowercase: traceid
    variations.add(words.join(""));

    // UPPERCASE: TRACEID
    variations.add(words.join("").toUpperCase());
  }

  return Array.from(variations);
};

/**
 * Build regex patterns for extracting trace_id from text content
 * Dynamically generates patterns based on the configured field name
 * Supports: hex, alphanumeric, and UUID format trace IDs
 */
const buildTraceIdTextPatterns = (fieldName: string): RegExp[] => {
  const variations = deriveFieldNameVariations(fieldName);
  const patterns: RegExp[] = [];

  // UUID pattern: 8-4-4-4-12 hex with hyphens
  const uuidPattern = "[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}";
  // Alphanumeric pattern: 16-64 chars
  const alphanumPattern = "[a-zA-Z0-9]{16,64}";

  for (const variant of variations) {
    // Escape special regex characters in the variant
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // UUID format patterns (must come first as they're more specific)
    // Pattern: [field_name uuid] - e.g., [trace_id 019411a7-30e7-7e8a-a456-426614174000]
    patterns.push(new RegExp(`\\[${escaped}\\s+(${uuidPattern})\\]`, "i"));

    // Pattern: field_name=uuid or field_name: uuid
    patterns.push(new RegExp(`${escaped}[=:]\\s*["']?(${uuidPattern})["']?`, "i"));

    // Pattern: "field_name": "uuid" (JSON)
    patterns.push(new RegExp(`"${escaped}"\\s*:\\s*"(${uuidPattern})"`, "i"));

    // Alphanumeric format patterns
    // Pattern: [field_name abc123] - handles formats like [trace_id 36eFC0BZ5e7PHLMEd1ojvr06I3K]
    patterns.push(new RegExp(`\\[${escaped}\\s+(${alphanumPattern})\\]`, "i"));

    // Pattern: [field_name abc123-suffix] - handles formats with dash suffix
    patterns.push(new RegExp(`\\[${escaped}\\s+(${alphanumPattern})(?:-[^\\]]*)?\\]`, "i"));

    // Pattern: field_name=abc123 or field_name: abc123 (possibly with dash suffix)
    patterns.push(
      new RegExp(`${escaped}[=:]\\s*["']?(${alphanumPattern})(?:-[^"'\\s]*)?["']?`, "i"),
    );

    // Pattern: "field_name": "abc123" (JSON, possibly with dash suffix)
    patterns.push(new RegExp(`"${escaped}"\\s*:\\s*"(${alphanumPattern})(?:-[^"]*)?\\s*"`, "i"));
  }

  return patterns;
};

/**
 * Extract trace_id from text content (like log body/message)
 * Uses dynamically generated patterns based on the configured trace_id_field_name
 */
const extractTraceIdFromText = (text: string): string | null => {
  if (!text || typeof text !== "string") return null;

  // Get the configured field name, default to 'trace_id'
  const configuredFieldName =
    store.state.organizationData?.organizationSettings?.trace_id_field_name || "trace_id";

  // Build patterns dynamically from the configured field name
  const patterns = buildTraceIdTextPatterns(configuredFieldName);

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1] && isValidTraceId(match[1])) {
      return match[1];
    }
  }
  return null;
};

/**
 * Extract trace_id from the log record
 * Priority:
 * 1. Use configured trace_id_field_name from org settings (exact match)
 * 2. Scan derived field name variations from the configured name (structured fields)
 * 3. Scan FTS (Full Text Search) fields for embedded trace_id patterns in text content
 * 4. Fallback: Scan ALL string fields for embedded trace_id patterns
 */
const extractTraceIdFromLog = (): string | null => {
  const logRecord = props.availableDimensions;
  if (!logRecord) {
    return null;
  }

  // Get the configured field name, default to 'trace_id'
  const configuredTraceIdField =
    store.state.organizationData?.organizationSettings?.trace_id_field_name || "trace_id";

  // 1. First check the exact configured field name
  if (logRecord[configuredTraceIdField]) {
    const value = String(logRecord[configuredTraceIdField]);
    if (isValidTraceId(value)) {
      return value;
    }
  }

  // 2. Derive all field name variations from the configured name and scan them
  const fieldVariations = deriveFieldNameVariations(configuredTraceIdField);

  for (const variant of fieldVariations) {
    // Check exact match
    if (logRecord[variant]) {
      const value = String(logRecord[variant]);
      if (isValidTraceId(value)) {
        return value;
      }
    }

    // Check case-insensitive match against all log record keys
    const lowerVariant = variant.toLowerCase();
    for (const [key, val] of Object.entries(logRecord)) {
      if (key.toLowerCase() === lowerVariant && val) {
        const value = String(val);
        if (isValidTraceId(value)) {
          return value;
        }
      }
    }
  }

  // 3. Scan FTS (Full Text Search) fields for embedded trace_id patterns in text content
  // Use FTS fields from props if available, otherwise fall back to default FTS fields from config
  const ftsFieldsToScan = props.ftsFields?.length
    ? props.ftsFields
    : store.state.zoConfig?.default_fts_keys || ["body", "message", "log", "msg"];

  for (const field of ftsFieldsToScan) {
    // Check exact field name
    if (logRecord[field]) {
      const traceId = extractTraceIdFromText(String(logRecord[field]));
      if (traceId) {
        return traceId;
      }
    }

    // Check case-insensitive
    for (const [key, val] of Object.entries(logRecord)) {
      if (key.toLowerCase() === field.toLowerCase() && val) {
        const traceId = extractTraceIdFromText(String(val));
        if (traceId) {
          return traceId;
        }
      }
    }
  }

  // 4. Fallback: Scan ALL string fields for embedded trace_id patterns
  // This catches cases where trace_id is embedded in non-FTS fields
  const scannedFields = new Set(ftsFieldsToScan.map((f: string) => f.toLowerCase()));

  for (const [key, val] of Object.entries(logRecord)) {
    // Skip fields we already scanned and non-string values
    if (scannedFields.has(key.toLowerCase()) || typeof val !== "string") continue;

    // Only scan fields that look like they might contain text content
    const value = String(val);
    if (value.length > 50) {
      // Only scan longer strings that might be log messages
      const traceId = extractTraceIdFromText(value);
      if (traceId) {
        return traceId;
      }
    }
  }

  return null;
};

/**
 * Validate if a string looks like a valid trace ID
 * Supports multiple trace ID formats:
 * - Hex trace IDs: 16-64 hex characters (OpenTelemetry, Jaeger, Zipkin)
 * - Alphanumeric trace IDs: 16-64 alphanumeric characters (some custom systems)
 * - UUID format: 8-4-4-4-12 hex with hyphens (UUID v1, v4, v7, etc.)
 * - AWS X-Ray format: 1-{8 hex}-{24 hex} (e.g., 1-5759e988-bd862e3fe1be46a994272793)
 */
const isValidTraceId = (value: string): boolean => {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();

  // Pattern 1: Standard hex trace ID (OpenTelemetry, Jaeger, Zipkin)
  // 16-64 hex characters
  if (/^[a-fA-F0-9]{16,64}$/.test(trimmed)) {
    return true;
  }

  // Pattern 2: Alphanumeric trace ID (some systems use base64-like IDs)
  // 16-64 alphanumeric characters (letters and numbers)
  if (/^[a-zA-Z0-9]{16,64}$/.test(trimmed)) {
    return true;
  }

  // Pattern 3: UUID format (v1, v4, v7, etc.): 8-4-4-4-12 hex with hyphens
  // e.g., 019411a7-30e7-7e8a-a456-426614174000 (UUID v7)
  // e.g., 550e8400-e29b-41d4-a716-446655440000 (UUID v4)
  if (
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(trimmed)
  ) {
    return true;
  }

  // Pattern 4: AWS X-Ray format: 1-{8 hex}-{24 hex}
  if (/^1-[a-fA-F0-9]{8}-[a-fA-F0-9]{24}$/.test(trimmed)) {
    return true;
  }

  return false;
};

/**
 * Fetch full trace details (all spans) for a specific trace_id: the correlated stream first,
 * then whichever other readable traces stream the locator finds it in.
 */
const fetchTraceByTraceId = async (traceId: string, signal: AbortSignal) => {
  // Use a wider time range when searching by specific trace_id
  // Since we have an exact trace_id, we can search across a larger window (24 hours before to now)
  // The log timestamp might not match the trace timestamp exactly
  const nowMicros = Date.now() * 1000;
  const oneDayAgoMicros = nowMicros - 24 * 60 * 60 * 1000000; // 24 hours in microseconds

  // Use the wider range: either 24h before now, or props.timeRange.startTime, whichever is earlier
  const searchStartTime = Math.min(oneDayAgoMicros, props.timeRange.startTime);
  const searchEndTime = nowMicros; // Always search up to now

  const correlatedStream = sortedTraceStreams.value[0]?.stream_name;
  if (correlatedStream) {
    const trace = await fetchTraceInStream(
      correlatedStream,
      traceId,
      searchStartTime,
      searchEndTime,
      signal,
    );
    if (trace) return trace;
  }

  const located = await locateTraceStream(traceId, searchStartTime, searchEndTime, signal);
  if (!located || located === correlatedStream) return null;
  return fetchTraceInStream(located, traceId, searchStartTime, searchEndTime, signal);
};

/** The readable traces stream holding `traceId`, or null when none does; a failed lookup rejects. */
const locateTraceStream = async (
  traceId: string,
  startTime: number,
  endTime: number,
  signal: AbortSignal,
): Promise<string | null> => {
  const readable = (await getStreams("traces", false, false)) as { list?: unknown[] };
  if (!readable?.list?.length) return null;
  const outcome: TraceLocationsOutcome = { failed: false, streams: [] };
  // Exact: a cached or guessed stream may not hold the trace in this window, and the id keeps its spelling.
  const found = await resolveTraceLocationsBulk([traceId], startTime, endTime, outcome, signal, {
    exact: true,
  });
  const location = found[traceId];
  if (location) return location.stream;
  // An absent id after a failed list, probe or index read is unknown, not missing.
  if (outcome.failed) throw new Error(t("correlation.tracesErrorDetails"));
  return null;
};

/** The trace's spans in `streamName`, read within the trace's own bounds; null when the stream lacks it. */
const fetchTraceInStream = async (
  streamName: string,
  traceId: string,
  startTime: number,
  endTime: number,
  signal: AbortSignal,
) => {
  const traceMeta = await fetchTraceMeta(streamName, traceId, startTime, endTime, signal);
  if (!traceMeta) return null;
  let partial = traceMeta.partial;
  const spans = await streamTraceRows<any>({
    org: currentOrgIdentifier.value,
    sql: `SELECT * FROM "${streamName}" WHERE trace_id = ${quoteSqlLiteral(traceId)} ORDER BY start_time`,
    startTime: Math.floor(traceMeta.start_time / 1000) - 10000,
    endTime: Math.ceil(traceMeta.end_time / 1000) + 10000,
    size: 2500,
    signal,
    keepPartial: true,
    onPartial: () => (partial = true),
  });
  if (spans.length) return { traceMeta, spans, stream: streamName, partial };
  // An incomplete read that found nothing is unknown, not missing.
  if (partial) throw new Error(t("correlation.tracesErrorDetails"));
  return null;
};

/** The bounds of `traceId` in the window from `traces/latest_stream`, or null; an error, abort or incomplete miss rejects. */
const fetchTraceMeta = (
  streamName: string,
  traceId: string,
  startTime: number,
  endTime: number,
  signal: AbortSignal,
): Promise<{ start_time: number; end_time: number; partial: boolean } | null> =>
  new Promise((resolve, reject) => {
    const requestId = getUUID().replace(/-/g, "");
    let bounds: { start_time: number; end_time: number } | null = null;
    let incomplete = false;
    const cancel = () => {
      cancelStreamQueryBasedOnRequestId({
        trace_id: requestId,
        org_id: currentOrgIdentifier.value,
      });
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    const done = () => signal.removeEventListener("abort", cancel);
    Promise.resolve(
      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            stream_name: streamName,
            filter: `trace_id=${quoteSqlLiteral(traceId)}`,
            start_time: startTime,
            end_time: endTime,
            from: 0,
            size: 1,
            // A time sort stops at the newest partition holding the trace and bounds it there;
            // a duration sort reads every partition and summarises the trace over the whole window.
            sort_by: "duration",
          },
          type: "traces",
          traceId: requestId,
          org_id: currentOrgIdentifier.value,
        },
        {
          data: (_: any, response: any) => {
            if (searchFailed(response?.content?.results)) incomplete = true;
            const hit = response?.content?.results?.hits?.[0];
            if (hit) bounds ??= { start_time: hit.start_time, end_time: hit.end_time };
          },
          error: (_: any, err: any) => {
            done();
            reject(err);
          },
          complete: (_: any, end?: StreamEnd) => {
            done();
            if (end?.partial) incomplete = true;
            if (bounds) resolve({ ...bounds, partial: incomplete });
            else if (incomplete) reject(new Error(t("correlation.tracesErrorDetails")));
            else resolve(null);
          },
          reset: () => {},
        },
      ),
    ).catch((err) => {
      done();
      reject(err);
    });
  });

/**
 * Fetch traces via dimension-based correlation using HTTP streaming (/latest_stream)
 */
const fetchTracesByDimensions = (signal: AbortSignal): Promise<any[]> => {
  if (!sortedTraceStreams.value.length) {
    return Promise.resolve([]);
  }

  const traceStreamInfo = sortedTraceStreams.value[0];
  const streamName = traceStreamInfo.stream_name;

  const filterParts: string[] = [];
  if (traceStreamInfo.filters) {
    for (const [fieldName, value] of Object.entries(traceStreamInfo.filters)) {
      filterParts.push(buildStreamFilterCondition(traceStreamInfo, fieldName, value));
    }
  }
  const filter = withVersionFilter(filterParts);
  tracesVersion = versionFilter.value;

  // Cancel any previous in-flight stream
  if (currentTracesStreamTraceId) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: currentTracesStreamTraceId,
      org_id: currentOrgIdentifier.value,
    });
    currentTracesStreamTraceId = null;
  }

  const traceId = getUUID().replace(/-/g, "");
  currentTracesStreamTraceId = traceId;

  const accumulated: any[] = [];

  return new Promise((resolve, reject) => {
    const cancel = () => {
      cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: currentOrgIdentifier.value });
      if (currentTracesStreamTraceId === traceId) currentTracesStreamTraceId = null;
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    // A newer search may own the shared id by the time this one ends.
    const done = () => {
      signal.removeEventListener("abort", cancel);
      if (currentTracesStreamTraceId === traceId) currentTracesStreamTraceId = null;
    };
    (async () => {
      try {
        await fetchQueryDataWithHttpStream(
          {
            queryReq: {
              stream_name: streamName,
              filter: filter,
              start_time: props.timeRange.startTime,
              end_time: props.timeRange.endTime,
              from: 0,
              size: 10,
            },
            type: "traces",
            traceId,
            org_id: currentOrgIdentifier.value,
          },
          {
            data: (_: any, response: any) => {
              const hits: any[] = response.content?.results?.hits || [];
              if (hits.length > 0) {
                accumulated.push(...withTraceVersions(formatTracesMetaData(hits), hits));
              }
            },
            error: (_: any, err: any) => {
              done();
              reject(err);
            },
            complete: () => {
              done();
              resolve(accumulated);
            },
            reset: () => {},
          },
        );
      } catch (e) {
        done();
        reject(e);
      }
    })();
  });
};

/**
 * Open traces screen in new window with trace_id filter
 * @param traceIdOrEvent - trace_id string to use, or event object (when called from @click without args)
 */
const openTraceInNewWindow = (
  trace:
    | string
    | {
        trace_id?: string;
        trace_start_time?: number;
        trace_end_time?: number;
      },
) => {
  if (tracesLocked.value) return;
  // Handle case where event object is passed instead of trace_id (e.g., from @click without args)
  const traceObj = typeof trace === "string" ? undefined : trace;
  const traceId = typeof trace === "string" ? trace : trace.trace_id;
  const targetTraceId = traceId || extractedTraceId.value;
  if (!targetTraceId) return;

  const org = store.state.selectedOrganization.identifier;
  const traceStream =
    foundTraceStream.value || sortedTraceStreams.value[0]?.stream_name || "default";
  const logStream = sortedLogStreams.value[0]?.stream_name;

  const queryParams: any = {
    stream: traceStream,
    trace_id: targetTraceId,
    from: traceObj?.trace_start_time
      ? traceObj.trace_start_time - 10000000
      : props.timeRange.startTime.toString(),
    to: traceObj?.trace_end_time
      ? traceObj.trace_end_time + 10000000
      : props.timeRange.endTime.toString(),
    org_identifier: org,
  };

  // Add log_stream parameter if available for auto-selection in trace details
  if (logStream) {
    queryParams.log_stream = logStream;
  }

  const route = router.resolve({
    name: "traceDetails",
    query: queryParams,
  });

  // Open in new window/tab
  window.open(route.href, "_blank");
};

/**
 * Open traces page with filters for all dimension-based correlated traces
 */
const openTracesPage = () => {
  const org = store.state.selectedOrganization.identifier;
  const traceStream = sortedTraceStreams.value[0]?.stream_name || "default";

  // Build filter query using all filters from trace stream
  const filterParts: string[] = [];
  const traceStreamInfo = sortedTraceStreams.value[0];

  if (traceStreamInfo?.filters) {
    for (const [fieldName, value] of Object.entries(traceStreamInfo.filters)) {
      filterParts.push(buildStreamFilterCondition(traceStreamInfo, fieldName, value));
    }
  }

  const filterQuery = withVersionFilter(filterParts);

  // Build the URL to open traces page with filters
  const route = router.resolve({
    name: "traces",
    query: {
      stream: traceStream,
      from: props.timeRange.startTime,
      to: props.timeRange.endTime,
      query: b64EncodeUnicode(filterQuery), // Base64 encode the filter query
      org_identifier: org,
      tab: "traces",
    },
  });

  // Open in new window/tab
  window.open(route.href, "_blank");
};

/**
 * Load correlated traces
 */
const loadCorrelatedTraces = async () => {
  tracesLoadController?.abort();
  const controller = new AbortController();
  tracesLoadController = controller;
  const isCurrent = () => tracesLoadController === controller;

  tracesLoading.value = true;
  tracesError.value = null;
  extractedTraceId.value = null;
  foundTraceStream.value = null;
  traceCorrelationMode.value = null;
  traceSpanList.value = [];
  traceSpansPartial.value = false;
  tracesForDimensions.value = [];

  try {
    // Step 1: Try to extract trace_id from the log record
    // isValidTraceId accepts padded values; every search must read the same trimmed id.
    const traceId = extractTraceIdFromLog()?.trim() || null;

    if (traceId) {
      // Direct trace correlation - fetch full trace
      extractedTraceId.value = traceId;
      traceCorrelationMode.value = "direct";

      const traceData = await fetchTraceByTraceId(traceId, controller.signal);
      if (!isCurrent()) return;
      if (traceData) {
        traceSpanList.value = traceData.spans;
        traceSpansPartial.value = traceData.partial;
        foundTraceStream.value = traceData.stream;
      } else {
        // Trace ID found but no spans - fall back to dimension-based
        traceCorrelationMode.value = "dimension-based";
        const traces = await fetchTracesByDimensions(controller.signal);
        if (isCurrent()) tracesForDimensions.value = traces;
      }
    } else {
      // No trace_id found - use dimension-based correlation
      traceCorrelationMode.value = "dimension-based";
      const traces = await fetchTracesByDimensions(controller.signal);
      if (isCurrent()) tracesForDimensions.value = traces;
    }
  } catch (err: any) {
    if (!isCurrent()) return;
    const message: string = err?.message || t("correlation.tracesError");
    tracesError.value = message;
    showErrorNotification(raw(message));
  } finally {
    if (isCurrent()) tracesLoading.value = false;
  }
};

// Load traces when traces tab is shown
watch(
  () => activeTab.value,
  (newTab) => {
    if (newTab === "traces" && traceCorrelationMode.value === null && !tracesLoading.value) {
      loadCorrelatedTraces();
    }
  },
  { immediate: true },
);

// A record or range change mid-load restarts it, so the older answer never lands.
watch(
  () => JSON.stringify([props.availableDimensions, props.traceStreams, props.timeRange]),
  () => {
    if (tracesLoading.value) void loadCorrelatedTraces();
  },
);

// Load dashboard when modal opens
// First load semantic groups (they map an edit to each stream's field), then load dashboard
watch(
  () => isOpen.value,
  async (newVal) => {
    if (newVal) {
      // Load semantic groups first: an edit reaches a stream's own field through them
      // Note: pendingDimensions and activeDimensions are now managed by the props watcher below
      await loadSemanticGroups();

      void runNoDataCheck();
      await loadDashboard();
      initialLoadCompleted.value = true;
    }
  },
  { immediate: true },
);

// Reload when selected metric streams change (only after initial load)
watch(
  selectedMetricStreams,
  (newStreams, oldStreams) => {
    if (newStreams === reloadedSelection) {
      reloadedSelection = null;
      clearTimeout(streamChangeDebounceTimeout);
      streamChangeDebounceTimeout = null;
      return;
    }
    // Skip if this is the initial load (already handled by isOpen watcher)
    if (!oldStreams || !initialLoadCompleted.value) {
      return;
    }

    // Check if streams actually changed (by name, not by filters)
    const changed =
      newStreams.length !== oldStreams.length ||
      newStreams.some((s, i) => s.stream_name !== oldStreams[i]?.stream_name);

    if (!changed) {
      return;
    }

    // Track if we're starting from empty state
    if (oldStreams.length === 0 && newStreams.length > 0) {
      wasEmptyBeforeChange = true;
    }

    // Clear any pending debounced operation
    if (streamChangeDebounceTimeout) {
      clearTimeout(streamChangeDebounceTimeout);
    }

    // Debounce the stream change to batch multiple hide/unhide operations
    streamChangeDebounceTimeout = setTimeout(() => {
      streamChangeDebounceTimeout = null;

      // Check actual current state when timeout fires (not captured values)
      const currentStreams = selectedMetricStreams.value;
      const currentPanels = dashboardData.value?.tabs?.[0]?.panels || [];

      // Every metric deselected: drop the charts so the empty state shows.
      // The reload paths below are all gated on a non-empty selection, so
      // without this the last-deselected metric's chart would linger.
      if (currentStreams.length === 0) {
        clearMetricDashboards();
        return;
      }

      // Get current panel stream names
      const currentPanelStreamNames = new Set(
        currentPanels
          .map((p: any) => {
            // Extract stream name from panel id or layout
            const match = p.id?.match(/^(.+?)_\d+$/) || p.layout?.i?.match(/^(.+?)_/);
            return match ? match[1] : null;
          })
          .filter(Boolean),
      );

      // If no dashboard or transitioning from empty, do full reload
      if (!dashboardData.value || wasEmptyBeforeChange || currentPanels.length === 0) {
        wasEmptyBeforeChange = false;
        if (isOpen.value && currentStreams.length > 0) {
          dashboardData.value = null;
          loadDashboard();
        }
        return;
      }

      // Determine which streams need to be added based on current state
      const streamsToAdd = currentStreams.filter(
        (s) => !currentPanelStreamNames.has(s.stream_name),
      );

      // Determine which panels need to be removed based on current state
      const currentStreamNames = new Set(currentStreams.map((s) => s.stream_name));
      const panelsToRemove = currentPanels.filter((p: any) => {
        const match = p.id?.match(/^(.+?)_\d+$/) || p.layout?.i?.match(/^(.+?)_/);
        const streamName = match ? match[1] : null;
        return streamName && !currentStreamNames.has(streamName);
      });

      // Cache panels before removal
      if (panelsToRemove.length > 0) {
        panelsToRemove.forEach((panel: any) => {
          const match = panel.id?.match(/^(.+?)_\d+$/) || panel.layout?.i?.match(/^(.+?)_/);
          const streamName = match ? match[1] : null;
          if (streamName) {
            panelDataCache.value.set(streamName, {
              panel: JSON.parse(JSON.stringify(panel)),
              timestamp: Date.now(),
            });
          }
        });
      }

      if (isOpen.value && currentStreams.length > 0) {
        if (panelsToRemove.length > 0) {
          // If panels need to be removed, do full reload
          dashboardData.value = null;
          nextTick(() => {
            loadDashboard();
          });
        } else if (streamsToAdd.length > 0) {
          // If only adding, use optimized append
          addMetricPanels(streamsToAdd);
        }
      }
    }, STREAM_CHANGE_DEBOUNCE_MS);
  },
  { deep: true },
);

// Watch activeSubject changes from OTabs to trigger the same logic as onChipClick
watch(
  () => activeSubject.value,
  (newSubject, oldSubject) => {
    // Skip if no change or not on metrics tab
    if (newSubject === oldSubject || activeTab.value !== "metrics") return;

    // Apply the same logic as onChipClick for subject selection
    if (newSubject) {
      pinSubject(newSubject, oldSubject);
      applyActivePill();
      reloadedSelection = selectedMetricStreams.value;
      dashboardData.value = null;
      applyDimensionChanges();
    }
  },
);

// Watch all dimension props together to detect any changes
// This ensures filter dropdowns are always in sync with current row data
// Triggers when: component mounts, user switches rows, or props update
watch(
  () => ({
    matched: props.matchedDimensions,
    additional: props.additionalDimensions,
    service: props.serviceName,
  }),
  (newProps, oldProps) => {
    // Always update dimensions when props change (including initial mount)
    // This handles: first open, reopen with different row, and navigation between rows
    const newDimensions = {
      ...(newProps.matched || {}),
      ...(newProps.additional || {}),
    };

    // Only update if dimensions actually changed
    const dimensionsChanged =
      !oldProps ||
      JSON.stringify(newDimensions) !==
        JSON.stringify({
          ...(oldProps.matched || {}),
          ...(oldProps.additional || {}),
        });

    if (dimensionsChanged) {
      pendingDimensions.value = { ...newDimensions };
      activeDimensions.value = { ...newDimensions };
    }
  },
  { immediate: true, deep: true },
);
</script>

<style scoped>
/* keep(lib-override:o2-traces-tabs): reach child TraceDetails and O2 tab internals via :deep */
.telemetry-correlation-traces :deep(.trace-combined-header-wrapper) {
  margin-bottom: 0 !important;
}
</style>
