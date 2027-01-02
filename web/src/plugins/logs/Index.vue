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

<!-- eslint-disable vue/attribute-hyphenation -->
<!-- eslint-disable vue/v-on-event-hyphenation -->
<template>
  <div
    class="rounded-default logPage flex h-full max-h-full! min-h-full! flex-col overflow-hidden!"
    id="logPage"
    data-test="logs-page-container"
  >
    <h1 class="sr-only">{{ t("menu.search") }}</h1>
    <FirstDataPanel
      v-if="firstDataArrival"
      signal="logs"
      variant="full"
      :arrived="firstDataArrival"
      class="mx-2.5 mt-2.5 shrink-0"
      @dismiss="firstDataArrival = null"
    />
    <OEmptyState
      v-if="openedFromAnomaly && anomalyBannerFailed"
      class="mx-2.5 mt-2.5 shrink-0"
      size="block"
      preset="load-error"
      data-test="logs-anomaly-origin-load-error"
      @action="retryPart('anomalyBanner')"
    />
    <AnomalyOriginBanner
      v-else-if="openedFromAnomaly"
      class="mx-2.5 mt-2.5 shrink-0"
      data-test="logs-anomaly-origin-banner"
    />
    <div id="secondLevel" class="h-full max-h-full min-h-0 flex-1 overflow-hidden">
      <OSplitter
        class="h-full max-h-full overflow-hidden"
        v-model="splitterModel"
        :horizontal="true"
        unit="px"
        :limits="[85, 400]"
        :separatorStyle="{
          height: '0.625rem',
          marginTop: '-0.3125rem',
          marginBottom: '-0.3125rem',
          zIndex: '10',
        }"
        @update:model-value="onSplitterUpdate"
      >
        <template v-slot:before>
          <!-- px-1 (4px), not 10px: the search bar's own content already carries
               a 6px internal inset (toolbar p-1.5 + editor ms-1.5), so 4+6=10px
               lines the toolbar/editor up with the 10px field-list & results
               panels below. -->
          <div class="h-full w-full">
            <SearchBar
              data-test="logs-search-bar"
              ref="searchBarRef"
              :fieldValues="fieldValues"
              @searchdata="searchData('explicit')"
              @onChangeInterval="onChangeInterval"
              @onChangeTimezone="refreshTimezone"
              @handleQuickModeChange="handleQuickModeChange"
              :buildRunBlocked="buildRunBlocked"
              :drill-down-analyzing="drillDownAnalyzing"
              :no-streams-in-org="noStreamsInOrg"
              @cancel-drill-down="cancelDrillDownAnalysis"
              @handleRunQueryFn="handleRunQueryFn"
              @on-auto-interval-trigger="onAutoIntervalTrigger"
              @showSearchHistory="showSearchHistoryfn"
              @extractPatterns="extractPatternsForCurrentQuery"
              @buildModeToggle="onBuildModeToggle"
              @filter-builder-growth="filterBuilderGrowth = $event"
            />
          </div>
        </template>
        <template v-slot:after>
          <div
            id="thirdLevel"
            class="scroll relative-position thirdlevel logsPageMainSection border-border-default m-0 box-border flex h-full max-h-full w-full overflow-hidden border-t p-0"
            v-show="
              searchObj.meta.logsVisualizeToggle == 'logs' ||
              searchObj.meta.logsVisualizeToggle == 'patterns'
            "
          >
            <!-- Note: Splitter max-height to be dynamically calculated with JS -->
            <OSplitter
              v-model="searchObj.config.splitterModel"
              :limits="isMobile ? [0, 0] : searchObj.config.splitterLimit"
              class="logs-splitter-smooth h-full max-h-full w-full overflow-hidden"
              separatorClass="field-list-separator"
              :separatorStyle="RAIL_SEPARATOR_STYLE"
              @update:model-value="onSplitterUpdate"
            >
              <template #before>
                <div
                  class="relative-position border-border-default bg-surface-panel h-full border-e pt-2.5"
                >
                  <StreamFieldPanel
                    v-if="searchObj.meta.showFields && !isMobile"
                    :capabilities="logsFieldPanelCapabilities"
                    :source="fieldSource"
                    test-id-prefix="logs-page"
                    skeleton-test-id="logs-indexlist-fieldlist-loading-skeleton"
                    empty-test-id="logs-search-no-field-found-text"
                    :empty-text="t('search.noFieldFoundInStream')"
                    data-test="logs-search-index-list"
                    class="h-full"
                  >
                    <template v-if="fieldSource.showBackToLogs.value" #picker-before>
                      <FeatureLockExempt class="shrink-0">
                        <OButton
                          data-test="log-search-index-list-back-to-logs-btn"
                          variant="outline"
                          size="icon-sm"
                          class="border-border-default rounded-default h-8 w-8 shrink-0 border p-0"
                          @click="fieldSource.backToLogs()"
                        >
                          <OIcon name="swap-horiz" size="sm" />
                          <OTooltip
                            :content="t('search.switchToLogs')"
                            side="bottom"
                            align="center"
                          />
                        </OButton>
                      </FeatureLockExempt>
                    </template>
                    <template #no-stream>
                      <!-- No "pick a stream" card before the stream list has answered. -->
                      <div
                        v-if="streamListPending"
                        data-test="logs-stream-list-skeleton"
                        class="flex w-full flex-col gap-2 p-3"
                      >
                        <span role="status" class="sr-only">{{
                          t("components.skeleton.loading")
                        }}</span>
                        <OSkeleton
                          v-for="n in 6"
                          :key="n"
                          type="text"
                          class="w-full"
                          aria-hidden="true"
                        />
                      </div>
                      <LogsStreamQuickPicks v-else :source="fieldSource" />
                    </template>
                  </StreamFieldPanel>
                </div>
              </template>
              <template #after>
                <div class="h-full">
                  <div class="bg-card-glass-bg relative-position h-full w-full">
                    <div
                      v-if="
                        !streamListPending &&
                        !searchObj.loadingStream &&
                        noUserStreamsInOrg &&
                        searchObj.loading === false
                      "
                      class="h-full max-lg:overflow-y-auto"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <OEmptyState
                        v-if="firstDataPanelFailed"
                        size="block"
                        preset="load-error"
                        data-test="logs-first-data-load-error"
                        @action="retryPart('firstData')"
                      />
                      <FirstDataPanel
                        v-else
                        v-slot="{ layout, statusLine }"
                        signal="logs"
                        variant="full"
                        status-in-slot
                        @detected="onFirstDataDetected"
                      >
                        <LogsNoDataState
                          :alternatives-only="layout === 'panel'"
                          data-test="logs-search-no-streams-in-org-text"
                        >
                          <template v-if="layout === 'status'" #status>
                            <component :is="statusLine" />
                          </template>
                          <template #ai-door>
                            <AiEntryButton v-bind="noStreamDoor" appearance="chip" />
                          </template>
                        </LogsNoDataState>
                      </FirstDataPanel>
                    </div>
                    <!--
                      No stream selected — the org has streams but none is
                      chosen. This is more fundamental than any error / loading /
                      no-events state (all meaningless without a stream), so it is
                      checked first and is NOT gated on errorMsg/loading/
                      loadingStream flags. Those could be stale (e.g. a stuck
                      loadingStream after an early-return in extractFields, or a
                      leftover errorMsg after resetSearchObj), which would
                      otherwise fall through to the results branch and leave the
                      center blank.

                      filterErrMsg IS checked here though: a non-empty query
                      naming a stream that doesn't exist also leaves
                      selectedStream empty, and that has a specific cause to show
                      (see updateQueryValue's streamFound handling) rather than
                      the generic "pick a stream" prompt.
                    -->
                    <div
                      v-else-if="
                        !noUserStreamsInOrg &&
                        searchObj.data.stream.selectedStream.length === 0 &&
                        searchObj.data.filterErrMsg === ''
                      "
                      class="h-full max-lg:overflow-y-auto"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsNoStreamState
                        :org-id="store.state.selectedOrganization.identifier"
                        :stream-type="searchObj.data.stream.streamType"
                        :auto-run="isAutoRunOn"
                        data-test="logs-search-no-stream-selected-text"
                        @select-stream="onSelectStream"
                        @pick-stream="onPickStream"
                        @search-field="onSearchField"
                      />
                    </div>
                    <div
                      v-else-if="searchObj.data.filterErrMsg !== '' && searchObj.loading === false"
                      data-test="logs-search-filter-error-message"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsErrorState
                        :error-code="0"
                        :error-msg="searchObj.data.filterErrMsg"
                        @fix-query="onFixQuery"
                        @configure-stream="onConfigureStream"
                        @widen-range="onWidenRange"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="queryErrorDoor" appearance="chip" />
                        </template>
                      </LogsErrorState>
                    </div>
                    <div
                      v-else-if="searchObj.data.freeTextBlocked && searchObj.loading === false"
                      class="flex h-full min-h-0 flex-col"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsNoFtsPanel
                        :streams="noFtsPanelStreams"
                        :term="noFtsRecoveryTerm"
                        :recovery-streams="noFtsRecoverySchemas"
                        :selected-streams="searchObj.data.stream.selectedStream"
                        @clear-run="onNoFtsClearRun"
                        @field-search="onNoFtsFieldSearch"
                        @configure="onConfigureFreeTextStream"
                      />
                    </div>
                    <!-- A run clears errorMsg as it starts, so the re-run keeps the last shown error until rows or a new error land. -->
                    <div
                      v-else-if="
                        (!streamListPending &&
                          searchObj.data.errorMsg !== '' &&
                          searchObj.loading === false) ||
                        (searchObj.loading &&
                          !searchObj.data.queryResults?.hits?.length &&
                          shownError.msg !== '')
                      "
                      data-test="logs-search-error-state"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsErrorState
                        :error-code="shownError.code"
                        :error-msg="shownError.msg"
                        :error-detail="shownError.detail"
                        :stream-name="searchObj.data.stream.selectedStream[0]"
                        :free-text-candidate="recoveryCards.freeTextCandidate"
                        :run-suggestion="recoveryCards.runSuggestion"
                        :filter-mode="!searchObj.meta.sqlMode"
                        :query="shownError.query"
                        @fix-query="onFixQuery"
                        @configure-stream="onConfigureStream"
                        @widen-range="onWidenRange"
                        @search-text="onSearchText"
                        @run-suggestion="onRunSuggestion"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="queryErrorDoor" appearance="chip" />
                        </template>
                      </LogsErrorState>
                    </div>
                    <div v-else-if="showGuardEmptyState" class="h-full max-lg:overflow-y-auto">
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsAutoRunGuard
                        :blocked="searchObj.meta.autoRunBlocked"
                        :auto-run-on="isAutoRunOn"
                        :show-search-job="showGuardSearchJob"
                        @run="onGuardRunAnyway"
                        @narrow="onGuardNarrow"
                        @search-job="onGuardSearchJob"
                        @select-stream="onSelectStream"
                      />
                    </div>

                    <div
                      v-else-if="showSearchCancelledState"
                      class="flex h-full flex-col"
                      data-test="logs-search-cancelled-state"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <OEmptyState
                        preset="search-cancelled"
                        size="hero"
                        class="min-h-0 flex-1"
                        @action="() => searchBarRef?.handleRunQueryFn?.()"
                      />
                    </div>
                    <div
                      v-else-if="
                        searchObj.meta.logsVisualizeToggle === 'logs' &&
                        searchObj.loading === false &&
                        searchObj.meta.searchApplied == true &&
                        searchOutcome(searchObj) === 'noMatch'
                      "
                      class="flex h-full flex-col"
                      data-test="logs-search-no-events-found-text"
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <LogsMissingStreamBanner
                        v-if="searchObj.data.missingStreamMessage"
                        :message="searchObj.data.missingStreamMessage"
                        :no-fts-streams="searchObj.data.freeTextExcluded ?? []"
                        :term="noFtsRecoveryTerm"
                        :recovery-streams="noFtsRecoverySchemas"
                        :selected-streams="searchObj.data.stream.selectedStream"
                        @clear-run="onNoFtsClearRun"
                        @field-search="onNoFtsFieldSearch"
                      />
                      <LogsNoEventsState
                        class="min-h-0 flex-1"
                        :sql-mode="shownResultsQuery.sqlMode"
                        :query="shownResultsQuery.query"
                        :relative-time-period="searchObj.data.datetime.relativeTimePeriod || ''"
                        :date-type="searchObj.data.datetime.type || 'relative'"
                        :stream-doc-time-range="streamDocTimeRange"
                        :query-window-us="queryWindowUs"
                        :timezone="store.state.timezone"
                        :function-error="searchObj.data.functionError"
                        @jump-to-stream-data="onJumpToStreamData"
                        @open-history="openSearchHistory"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="emptyResultDoor" appearance="chip" />
                        </template>
                      </LogsNoEventsState>
                    </div>
                    <SearchResultSkeleton
                      v-else-if="
                        streamSwitchPending &&
                        searchObj.meta.logsVisualizeToggle === 'logs' &&
                        !searchObj.data.queryResults.hits?.length &&
                        searchObj.loading === false &&
                        searchObj.meta.searchApplied == false
                      "
                    />
                    <div
                      v-else-if="
                        searchObj.meta.logsVisualizeToggle === 'logs' &&
                        searchObj.data.queryResults.hasOwnProperty('hits') &&
                        searchObj.data.queryResults.hits.length == 0 &&
                        searchObj.loading === false &&
                        (searchObj.meta.searchApplied == false ||
                          searchOutcome(searchObj) === 'none')
                      "
                    >
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <OEmptyState
                        preset="no-query-applied"
                        size="hero"
                        data-test="logs-search-apply-search-text"
                        @action="() => searchBarRef?.handleRunQueryFn?.()"
                      />
                    </div>
                    <div
                      v-else-if="
                        searchObj.meta.logsVisualizeToggle === 'patterns' &&
                        patternsState?.patterns?.patterns?.length == 0 &&
                        searchObj.meta.searchApplied == false &&
                        searchObj.loading === false
                      "
                    >
                      <OEmptyState
                        preset="no-query-applied"
                        size="hero"
                        data-test="logs-search-patterns-apply-search-text"
                        @action="() => searchBarRef?.handleRunQueryFn?.()"
                      />
                    </div>
                    <div
                      v-else
                      data-test="logs-search-search-result"
                      class="flex h-full max-h-full flex-col overflow-hidden"
                    >
                      <LogsAutoRunGuard
                        v-if="showGuardBanner"
                        variant="banner"
                        :blocked="searchObj.meta.autoRunBlocked"
                        :auto-run-on="isAutoRunOn"
                        :show-search-job="showGuardSearchJob"
                        @run="onGuardRunAnyway"
                        @narrow="onGuardNarrow"
                        @search-job="onGuardSearchJob"
                        @select-stream="onSelectStream"
                      />
                      <div v-if="showSearchCancelledNotice" class="flex items-center px-2.5 pt-2">
                        <OBadge
                          variant="default-soft"
                          size="sm"
                          icon="cancel"
                          data-test="logs-search-cancelled-notice"
                        >
                          {{ t("search.searchCancelledNotice") }}
                        </OBadge>
                      </div>
                      <LogsPermalinkBanner
                        @retry="onPermalinkRetry"
                        @show-lines="onPermalinkShowLines"
                        @show-in-context="onPermalinkShowInContext"
                        @go-to-page="onSharedPageGo"
                      />
                      <div class="min-h-0 flex-1">
                        <SearchResult
                          @no-fts-clear-run="onNoFtsClearRun"
                          @no-fts-field-search="onNoFtsFieldSearch"
                          ref="searchResultRef"
                          :expandedLogs="expandedLogs"
                          :stream-doc-time-range="streamDocTimeRange"
                          :query-window-us="queryWindowUs"
                          @update:datetime="setHistogramDate"
                          @update:scroll="getMoreData"
                          @update:recordsPerPage="getMoreDataRecordsPerPage"
                          @expandlog="toggleExpandLog"
                          @run-query="searchData()"
                          @jump-to-stream-data="onJumpToStreamData"
                          @open-mobile-fields="mobileFieldsOpen = true"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </template>
            </OSplitter>
          </div>
          <div
            v-show="searchObj.meta.logsVisualizeToggle == 'visualize'"
            class="border-border-default flex h-full flex-col border-t"
            :style="{ '--splitter-width': `${100 - splitterModel}vw` }"
          >
            <LogsAutoRunGuard
              v-if="searchObj.meta.autoRunBlocked?.op === 'visualize'"
              variant="banner"
              :blocked="searchObj.meta.autoRunBlocked"
              :auto-run-on="isAutoRunOn"
              :show-search-job="showGuardSearchJob"
              @run="onGuardRunAnyway"
              @narrow="onGuardNarrow"
              @search-job="onGuardSearchJob"
              @select-stream="onSelectStream"
            />
            <LogsNoFtsPanel
              v-if="
                searchObj.data.freeTextBlocked && searchObj.meta.logsVisualizeToggle === 'visualize'
              "
              :streams="noFtsPanelStreams"
              :term="noFtsRecoveryTerm"
              :recovery-streams="noFtsRecoverySchemas"
              :selected-streams="searchObj.data.stream.selectedStream"
              @clear-run="onNoFtsClearRun"
              @field-search="onNoFtsFieldSearch"
              @configure="onConfigureFreeTextStream"
            />
            <OEmptyState
              v-if="visualizeFailed"
              v-show="!searchObj.data.freeTextBlocked"
              class="min-h-0 flex-1"
              size="block"
              preset="load-error"
              data-test="logs-visualize-load-error"
              @action="retryPart('visualize')"
            />
            <VisualizeLogsQuery
              v-else-if="visualizeMounted"
              v-show="!searchObj.data.freeTextBlocked"
              class="min-h-0 flex-1"
              :visualizeChartData="visualizeChartData"
              :errorData="visualizeErrorData"
              :searchResponse="searchResponseForVisualization"
              :is_ui_histogram="shouldUseHistogramQuery"
              :shouldRefreshWithoutCache="shouldRefreshWithoutCache"
              :histogramQuery="storedHistogramQuery"
              @loadEndedWithoutFetch="onVisualizeLoadEndedWithoutFetch"
            >
            </VisualizeLogsQuery>
          </div>
          <div
            v-if="searchObj.meta.logsVisualizeToggle == 'drilldown'"
            class="border-border-default flex h-full flex-col overflow-hidden border-t"
            data-test="logs-drill-down-page"
          >
            <DrilldownStreamRow v-if="!drillDownShowsDashboard && !drillDownIdleRail">
              <LogsDrillDownStreamSelect
                ref="drillDownStreamSelectRef"
                :streams="drillDownPickerStreams"
                :model-value="drillDownStream || null"
                @update:model-value="onDrillDownStreamChange"
              />
            </DrilldownStreamRow>
            <OSplitter
              :model-value="drillDownIdleRail ? drillDownSidebarWidth : 0"
              :limits="drillDownIdleRail ? RAIL_LIMITS : [0, 0]"
              :disable="!drillDownIdleRail"
              class="min-h-0 flex-1"
              separator-class="field-list-separator"
              :separator-style="RAIL_SEPARATOR_STYLE"
              @update:model-value="searchObj.config.splitterModel = $event"
            >
              <template #before>
                <DrilldownDimensionList
                  v-if="drillDownIdleRail"
                  :items="drillDownIdleItems"
                  :selected-count="(searchObj.meta.drillDownDimensions ?? []).length"
                  :comparing="false"
                  @toggle="onDrillDownIdleToggle"
                  @clear="onDrillDownDimensionsChange([])"
                >
                  <template #top>
                    <div class="pt-2.5">
                      <LogsDrillDownStreamSelect
                        ref="drillDownStreamSelectRef"
                        :streams="drillDownPickerStreams"
                        :model-value="drillDownStream || null"
                        @update:model-value="onDrillDownStreamChange"
                      />
                    </div>
                  </template>
                </DrilldownDimensionList>
              </template>
              <template #after>
                <div class="h-full min-h-0">
                  <!-- Same no-stream / error / no-events states as the results pane. -->
                  <OEmptyState
                    v-if="searchObj.meta.sqlMode"
                    size="hero"
                    :title="t('search.drillDownUnavailableInSqlMode')"
                    :description="t('search.drillDownSqlModeDescription')"
                    :action-label="t('search.drillDownTurnOffSqlMode')"
                    action-id="turn-off-sql-mode"
                    data-test="logs-drill-down-sql-mode-text"
                    @action="searchBarRef?.setSqlMode?.(false)"
                  />
                  <LogsNoDataState
                    v-else-if="
                      !streamListPending &&
                      !searchObj.loadingStream &&
                      noUserStreamsInOrg &&
                      searchObj.loading === false
                    "
                    data-test="logs-drill-down-no-streams-in-org-text"
                  >
                    <template #ai-door>
                      <AiEntryButton v-bind="noStreamDoor" appearance="chip" />
                    </template>
                  </LogsNoDataState>
                  <LogsNoStreamState
                    v-else-if="
                      !noUserStreamsInOrg &&
                      searchObj.data.stream.selectedStream.length === 0 &&
                      searchObj.data.filterErrMsg === ''
                    "
                    :org-id="store.state.selectedOrganization.identifier"
                    :stream-type="searchObj.data.stream.streamType"
                    :auto-run="isAutoRunOn"
                    data-test="logs-drill-down-no-stream-selected-text"
                    @select-stream="onSelectStream"
                    @pick-stream="onPickStream"
                    @search-field="onSearchField"
                  />
                  <LogsNoFtsPanel
                    v-else-if="searchObj.data.freeTextBlocked && searchObj.loading === false"
                    :streams="noFtsPanelStreams"
                    :term="noFtsRecoveryTerm"
                    :recovery-streams="noFtsRecoverySchemas"
                    :selected-streams="searchObj.data.stream.selectedStream"
                    @clear-run="onNoFtsClearRun"
                    @field-search="onNoFtsFieldSearch"
                    @configure="onConfigureFreeTextStream"
                  />
                  <LogsErrorState
                    v-else-if="searchObj.data.filterErrMsg !== '' && searchObj.loading === false"
                    data-test="logs-drill-down-filter-error-message"
                    :error-code="0"
                    :error-msg="searchObj.data.filterErrMsg"
                    @fix-query="onFixQuery"
                    @configure-stream="onConfigureStream"
                    @widen-range="onWidenRange"
                  >
                    <template #ai-door>
                      <AiEntryButton v-bind="queryErrorDoor" appearance="chip" />
                    </template>
                  </LogsErrorState>
                  <LogsErrorState
                    v-else-if="searchObj.data.errorMsg !== '' && searchObj.loading === false"
                    data-test="logs-drill-down-error-state"
                    :error-code="parseInt(searchObj.data.errorCode) || 0"
                    :error-msg="searchObj.data.errorMsg"
                    :error-detail="searchObj.data.errorDetail"
                    :stream-name="searchObj.data.stream.selectedStream[0]"
                    @fix-query="onFixQuery"
                    @configure-stream="onConfigureStream"
                    @widen-range="onWidenRange"
                  >
                    <template #ai-door>
                      <AiEntryButton v-bind="queryErrorDoor" appearance="chip" />
                    </template>
                  </LogsErrorState>
                  <!-- Stays mounted across re-runs (incl. auto-refresh) and re-analyses on each runKey bump. -->
                  <LogsDrillDown
                    v-else-if="drillDownShowsDashboard"
                    ref="drillDownRef"
                    :stream-name="drillDownStream"
                    :stream-type="searchObj.data.stream.streamType || 'logs'"
                    :range="drillDownRange"
                    :base-filter="drillDownBaseFilter ?? ''"
                    :fields="drillDownFields"
                    :samples="drillDownStreamSamples"
                    :pinned="searchObj.meta.drillDownDimensions ?? []"
                    :selection="searchObj.meta.drillDownSelection"
                    :preset="searchObj.meta.drillDownPreset"
                    :custom-selection="drillDownCustomSelection"
                    :baseline-mode="searchObj.meta.drillDownBaselineMode"
                    :hide-group-by="drillDownMultiStream"
                    :sidebar-width="
                      searchObj.config.splitterModel ||
                      searchObj.config.lastSplitterPosition ||
                      undefined
                    "
                    :histogram-breakdown="drillDownHistogramBreakdown"
                    :page-histogram="drillDownPageHistogram"
                    :page-histogram-pending="drillDownPageHistogramPending"
                    :run-key="drillDownRunKey"
                    @update:selection="onDrillDownSelectionChange"
                    @update:preset="onDrillDownPresetChange"
                    @update:custom-selection="onDrillDownCustomSelectionChange"
                    @update:baseline-mode="onDrillDownBaselineModeChange"
                    @update:sidebar-width="searchObj.config.splitterModel = $event"
                    @update:pinned="onDrillDownDimensionsChange"
                    @action="onDrillDownAction"
                    @summary="onDrillDownSummary"
                    @sides="onDrillDownSides"
                    @update:analyzing="drillDownAnalyzing = $event"
                  >
                    <template #sidebar-top>
                      <div class="pt-2.5">
                        <LogsDrillDownStreamSelect
                          ref="drillDownStreamSelectRef"
                          :streams="drillDownPickerStreams"
                          :model-value="drillDownStream || null"
                          @update:model-value="onDrillDownStreamChange"
                        />
                      </div>
                    </template>
                    <template v-if="drillDownSummary" #header-end>
                      <AiEntryButton v-bind="drillDownExplainDoor" />
                    </template>
                  </LogsDrillDown>
                  <div
                    v-else-if="searchObj.loading"
                    class="flex h-full items-center justify-center"
                  >
                    <OSpinner size="lg" />
                  </div>
                  <LogsAutoRunGuard
                    v-else-if="
                      searchObj.meta.autoRunBlocked && !searchObj.data.queryResults.hits?.length
                    "
                    :blocked="searchObj.meta.autoRunBlocked"
                    :auto-run-on="isAutoRunOn"
                    :show-search-job="showGuardSearchJob"
                    @run="onGuardRunAnyway"
                    @narrow="onGuardNarrow"
                    @search-job="onGuardSearchJob"
                    @select-stream="onSelectStream"
                  />
                  <OEmptyState
                    v-else-if="drillDownRunCancelled"
                    preset="search-cancelled"
                    size="hero"
                    data-test="logs-drill-down-search-cancelled"
                    @action="() => searchBarRef?.handleRunQueryFn?.()"
                  />
                  <LogsNoEventsState
                    v-else-if="
                      searchObj.meta.searchApplied === true &&
                      !drillDownCleared &&
                      searchOutcome(searchObj) !== 'none'
                    "
                    data-test="logs-drill-down-no-events-found-text"
                    :sql-mode="shownResultsQuery.sqlMode"
                    :query="shownResultsQuery.query"
                    :relative-time-period="searchObj.data.datetime.relativeTimePeriod || ''"
                    :date-type="searchObj.data.datetime.type || 'relative'"
                    :stream-doc-time-range="streamDocTimeRange"
                    :query-window-us="queryWindowUs"
                    :timezone="store.state.timezone"
                    :function-error="searchObj.data.functionError"
                    @jump-to-stream-data="onJumpToStreamData"
                    @open-history="openSearchHistory"
                  >
                    <template #ai-door>
                      <AiEntryButton v-bind="emptyResultDoor" appearance="chip" />
                    </template>
                  </LogsNoEventsState>
                  <OEmptyState
                    v-else
                    preset="no-query-applied"
                    size="hero"
                    :title="t('search.drillDownRunTitle')"
                    :description="t('search.drillDownRunDescription')"
                    data-test="logs-drill-down-apply-search-text"
                    @action="() => searchBarRef?.handleRunQueryFn?.()"
                  />
                </div>
              </template>
            </OSplitter>
          </div>
          <div
            v-if="searchObj.meta.logsVisualizeToggle == 'build'"
            class="h-full overflow-hidden"
            :style="{ '--splitter-width': `${100 - splitterModel}vw` }"
          >
            <BuildQueryPage
              ref="buildQueryPageRef"
              :searchQuery="searchObj.meta.sqlMode ? searchObj.data.query : ''"
              :selectedStream="searchObj.data.stream.selectedStream[0] || ''"
              :selectedStreamType="searchObj.data.stream.streamType || 'logs'"
              :selectedDateTime="selectedDateTime"
              :isFirstToggle="isFirstBuildToggle"
              :isSqlMode="searchObj.meta.sqlMode"
              :whereClause="buildWhereForBuild.where"
              :freeTextFilter="buildWhereForBuild.freeText"
              :heldFilter="buildWhereForBuild.held"
              @apply="onBuildApply"
              @cancel="onBuildCancel"
              @queryGenerated="onBuildQueryGenerated"
              @customQueryModeChanged="onCustomQueryModeChanged"
              @initialized="onBuildInitialized"
            />
          </div>
        </template>
      </OSplitter>
    </div>

    <ODrawer
      v-if="isMobile"
      v-model:open="mobileFieldsOpen"
      side="left"
      size="sm"
      bleed
      seamless
      anchor="#thirdLevel"
      data-test="logs-mobile-fields-drawer"
    >
      <div class="flex h-full flex-col overflow-hidden pt-2.5">
        <StreamFieldPanel
          :capabilities="logsFieldPanelCapabilities"
          :source="fieldSource"
          test-id-prefix="logs-page"
          skeleton-test-id="logs-indexlist-fieldlist-loading-skeleton"
          empty-test-id="logs-search-no-field-found-text"
          :empty-text="t('search.noFieldFoundInStream')"
          data-test="logs-search-index-list-mobile"
          class="h-full"
        >
          <template v-if="fieldSource.showBackToLogs.value" #picker-before>
            <FeatureLockExempt class="shrink-0">
              <OButton
                data-test="log-search-index-list-back-to-logs-btn"
                variant="outline"
                size="icon-sm"
                class="border-border-default rounded-default h-8 w-8 shrink-0 border p-0"
                @click="fieldSource.backToLogs()"
              >
                <OIcon name="swap-horiz" size="sm" />
                <OTooltip :content="t('search.switchToLogs')" side="bottom" align="center" />
              </OButton>
            </FeatureLockExempt>
          </template>
          <template #no-stream>
            <LogsStreamQuickPicks :source="fieldSource" />
          </template>
        </StreamFieldPanel>
      </div>
    </ODrawer>
    <div class="sr-only" aria-live="polite" aria-atomic="true" data-test="logs-row-nav-live">
      {{ rowNavAnnouncement }}
    </div>
    <LogsPermalinkDrawer
      @search-around="runSearchAround"
      @add-search-term="onPermalinkAddSearchTerm"
    />
  </div>
</template>

<script lang="ts">
// TODO: Remove ts-ignore from the code
// @ts-nocheck
import {
  defineComponent,
  ref,
  onActivated,
  onDeactivated,
  computed,
  nextTick,
  onBeforeMount,
  watch,
  defineAsyncComponent,
  provide,
  onMounted,
  onBeforeUnmount,
  onUnmounted,
  onErrorCaptured,
} from "vue";
import { searchFoundRows, searchOutcome } from "@/utils/logs/searchOutcome";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";

import analytics from "@/services/product_analytics";
import config from "@/aws-exports";
import {
  cachedSearchMatchesRoute,
  lastRunSearch,
  lastRunSurface,
} from "@/composables/useLogs/logsRouteCache";
import { resolveUrlViewToggle } from "@/composables/useLogs/logsViewToggle";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { featureState, streamTypeFeature } from "@/utils/featureGate";
import { inheritedRetentionDays } from "@/utils/dataRetention";
import { isUserDataStream } from "@/utils/internalStreams";
import { useLicenseLocks } from "@/composables/useFeatureLock";
import { verifyOrganizationStatus, deepCopy, b64EncodeUnicode } from "@/utils/zincutils";
import MainLayoutCloudMixin from "@/enterprise/mixins/mainLayout.mixin";
import useLogs from "@/composables/useLogs";
import useStreamFields from "@/composables/useLogs/useStreamFields";
import useDashboardPanelData from "@/composables/dashboard/useDashboardPanel";
import { reactive } from "vue";
import { getConsumableRelativeTime } from "@/utils/date";
import { cloneDeep, debounce } from "lodash-es";
import {
  isSimpleSelectAllQuery,
  getStreamFromQuery,
  extractWhereClause,
} from "@/utils/query/sqlUtils";
import {
  buildColumnIdentifierAst,
  quoteSqlIdentifierIfNeeded,
  requoteFilterFieldNames,
} from "@/utils/query/sqlIdentifiers";
import {
  armSelectList,
  fieldNamesOfStream,
  replaceSelectFieldList,
} from "@/utils/query/quickModeFieldList";
import { hasLineComment } from "@/utils/query/sqlComments";
import { quoteIdent } from "@/utils/security/sql";
import useNotifications from "@/composables/useNotifications";
import { checkIfConfigChangeRequiredApiCallOrNot } from "@/utils/dashboard/checkConfigChangeApiCall";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { type ActivationState, PageType } from "@/ts/interfaces/logs.ts";
import { isWebSocketEnabled, isStreamingEnabled } from "@/utils/zincutils";
import { allSelectionFieldsHaveAlias } from "@/utils/query/visualizationUtils";
import { shouldReloadStreamFieldsForVisualize } from "@/utils/logs/visualizeStreamFields";
import {
  addFieldToGroupBy,
  isFieldSelected,
  pruneInterestingFields,
  removeFieldFromGroupBy,
} from "@/utils/logs/interestingFields";
import useAiChat from "@/composables/useAiChat";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { addLogsCellFilter } from "@/components/common/fieldPanel/logs/logsValueFilters";
import { onBeforeAppReload } from "@/utils/beforeAppReload";
import { searchState } from "@/composables/useLogs/searchState";
import { snapshotQueryResults } from "@/utils/logs/queryResultsSnapshot";
import { useSearchStream } from "@/composables/useLogs/useSearchStream";
import usePatterns from "@/composables/useLogs/usePatterns";
import {
  getVisualizationConfig,
  decodeVisualizationConfig,
} from "@/composables/useLogs/logsVisualization";
import useSearchBar, {
  bumpSelectionToken,
  streamSwitchPending,
} from "@/composables/useLogs/useSearchBar";
import { useHistogram } from "@/composables/useLogs/useHistogram";
import useStreams from "@/composables/useStreams";
import { contextRegistry } from "@/composables/contextProviders";
import { createLogsContextProvider } from "@/composables/contextProviders/logsContextProvider";
import StreamFieldPanel from "@/components/common/fieldPanel/StreamFieldPanel.vue";
import useLogsFieldSource, {
  followGridRuns,
  followPatternsRun,
} from "@/components/common/fieldPanel/useLogsFieldSource";
import LogsStreamQuickPicks from "@/plugins/logs/LogsStreamQuickPicks.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import LogsNoEventsState from "@/plugins/logs/LogsNoEventsState.vue";
import { logsReapplyRequest, requestLogsReapply } from "@/utils/queryHistory/logs";
import { useLogsHistoryRestore } from "@/composables/useLogs/useLogsHistoryRestore";
import { takeRecentLanding } from "@/utils/queryHistory/routes";
import LogsNoDataState from "@/plugins/logs/LogsNoDataState.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import { parseAnomalyLink } from "@/utils/alerts/anomalyLinkParams";
import { lazyPartRetry } from "@/utils/lazyPartRetry";
import type { FirstEventResult } from "@/composables/firstEvent/useFirstEventWatch";
import LogsNoStreamState from "@/plugins/logs/LogsNoStreamState.vue";
import { buildConditionsFilter, type FieldFirstSearch } from "@/utils/logs/fieldFirstSearch";
import LogsErrorState from "@/plugins/logs/LogsErrorState.vue";
import LogsNoFtsPanel from "@/plugins/logs/LogsNoFtsPanel.vue";
import LogsMissingStreamBanner from "@/plugins/logs/LogsMissingStreamBanner.vue";
import LogsAutoRunGuard from "@/plugins/logs/LogsAutoRunGuard.vue";
import LogsDrillDownStreamSelect from "@/plugins/logs/LogsDrillDownStreamSelect.vue";
import DrilldownStreamRow from "@/plugins/logs/drilldown/DrilldownStreamRow.vue";
import DrilldownDimensionList, {
  type DrilldownDimensionItem,
} from "@/plugins/logs/drilldown/DrilldownDimensionList.vue";
import {
  RAIL_DEFAULT_WIDTH,
  RAIL_LIMITS,
  RAIL_SEPARATOR_STYLE,
  railFieldNames,
} from "@/plugins/logs/drilldown/drilldownRail";
import type { PickerStream } from "@/composables/useStreamPickerOptions";
import LogsPermalinkBanner from "@/plugins/logs/LogsPermalinkBanner.vue";
import LogsPermalinkDrawer from "@/plugins/logs/LogsPermalinkDrawer.vue";
import SearchResultSkeleton from "@/plugins/logs/SearchResultSkeleton.vue";
import {
  activePermalink,
  clearColumnsFromUrl,
  clearPermalink,
  currentInitOrigin,
  initOriginForRun,
  resetPermalinkState,
  sharedLineRecord,
} from "@/composables/useLogs/useLogPermalink";
import {
  beginPermalinkFromUrl,
  resolveActivePermalink,
  retryPermalinkResolve,
  type ResolveContext,
} from "@/composables/useLogs/permalinkResolve";
import {
  endLogsArrival,
  parseSharedPage,
  replaceNextLogsWrite,
  resetShownSearch,
  shownEntryFor,
  sharedPage,
  sharedPageNotice,
} from "@/composables/useLogs/useLogsUrl";
import { useLogsUrlSync } from "@/composables/useLogs/useLogsUrlSync";
import { useSearchAround } from "@/composables/useLogs/searchAround";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import { saveLogsSelectedStreams, restoreLogsStreamType } from "@/utils/streamPersist";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { fieldSearchPredicate, type NoFtsFieldSubmission } from "./LogsNoFtsFieldSearch.schema";
import {
  isAuthoredStatement,
  isHeldPlan,
  renderPlan,
  preserveFilterComments,
} from "@/utils/query/freeTextFilter";
import {
  buildFilterContext,
  rewrittenFilter,
  markFreeTextBlocked,
  noFtsStreams,
  noFtsRecoveryStreams,
  noFtsRecoveryTerm as recoveryTerm,
  planStreamsFilter,
  loadPendingFreeTextSchemas,
  recoveryCardsFor,
  searchTextReplacement,
} from "@/composables/useLogs/freeTextSearch";
import { isAutoRunActive, type RunContext, type RunReason } from "@/composables/useLogs/useAutoRun";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import {
  logsRowNavAnnouncement,
  nextJobRequestId,
  notePageLoad,
  notePageRequest,
  REFRESH_QUERY_ORIGIN,
  resetRowSelection,
} from "@/composables/useLogs/logsRowNav";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { useAssistantPanelWidth } from "@/composables/assistant/pure";
import {
  drillDownExplainBuild,
  emptyResultBuild,
  logsDoorBase,
  noStreamBuild,
  queryErrorBuild,
  type DrillDownSummary,
} from "@/plugins/logs/logsDoors";
import type {
  DrillDownAction,
  DrillDownBaselineMode,
  DrillDownCustomSelection,
  DrillDownHistogramBucket,
  DrillDownPageHistogram,
  DrillDownPreset,
  DrillDownRange,
  DrillDownSides,
  DrillDownStreamField,
} from "@/plugins/logs/drilldown/types";
import type { HistogramData } from "@/composables/useLogs/searchState";
import { detectErrorPredicate, selectionInRange } from "@/plugins/logs/drilldown/drilldownSql";
import {
  buildValueSelection,
  type DrillDownValueCustomSelection,
  type DrillDownValueSelection,
} from "@/plugins/logs/drilldown/drilldownValueSelection";

// Shows only for an org with no logs yet or when first data arrives; it carries code highlighting and setup cards.
const FirstDataPanel = defineAsyncComponent(
  () => import("@/components/ingestion/FirstDataPanel.vue"),
);
// The chart editor loads when Visualize is first opened; the blank chart box holds its place meanwhile.
let visualizeLoaded = false;
const VisualizeLogsQuery = defineAsyncComponent({
  loader: () =>
    import("@/plugins/logs/VisualizeLogsQuery.vue").then((module) => {
      visualizeLoaded = true;
      return module;
    }),
  loadingComponent: PanelChartPlaceholder,
  delay: 0,
});
// Shows only on a page opened from an anomaly link.
const AnomalyOriginBanner = defineAsyncComponent(
  () => import("@/components/alerts/AnomalyOriginBanner.vue"),
);

// Runs the user asked for by hand; with them every open field's counts from before go stale.
const MANUAL_RUN_REASONS = new Set<RunReason>(["run", "run-anyway", "narrow"]);
const isManualRun = (reason: RunReason) => MANUAL_RUN_REASONS.has(reason);

export default defineComponent({
  name: "PageSearch",
  components: {
    SearchBar,
    OSkeleton,
    StreamFieldPanel,
    LogsStreamQuickPicks,
    FeatureLockExempt,
    OButton,
    OIcon,
    OTooltip,
    SearchResult: defineAsyncComponent({
      loader: () => import("@/plugins/logs/SearchResult.vue"),
      loadingComponent: SearchResultSkeleton,
      delay: 0,
    }),
    VisualizeLogsQuery,
    BuildQueryPage: defineAsyncComponent(() => import("@/plugins/logs/BuildQueryPage.vue")),
    LogsNoFtsPanel,
    LogsMissingStreamBanner,
    LogsPermalinkBanner,
    SearchResultSkeleton,
    LogsPermalinkDrawer,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    LogsDrillDown: defineAsyncComponent(() => import("@/plugins/logs/drilldown/LogsDrillDown.vue")),
    OSplitter,
    ODrawer,
    OEmptyState,
    OSpinner,
    LogsNoEventsState,
    LogsNoDataState,
    FirstDataPanel,
    AnomalyOriginBanner,
    LogsNoStreamState,
    LogsDrillDownStreamSelect,
    DrilldownStreamRow,
    DrilldownDimensionList,
    LogsErrorState,
    LogsAutoRunGuard,
    OBadge,
  },
  mixins: [MainLayoutCloudMixin],
  methods: {
    setHistogramDate(date: any) {
      this.searchBarRef?.markZoom?.(date);
      this.searchBarRef.dateTimeRef.setCustomDate("absolute", date);
    },
    searchData(reason: "run" | "explicit" = "run") {
      this.autoRun.engine.requestRun(reason);

      analytics.track("logs_search_run", {
        stream_name: this.searchObj.data.stream.selectedStream.join(","),
        show_query: this.searchObj.meta.showQuery,
        show_histogram: this.searchObj.meta.showHistogram,
        sql_mode: this.searchObj.meta.sqlMode,
        show_fields: this.searchObj.meta.showFields,
      });
    },
    async getMoreDataRecordsPerPage() {
      if (this.searchObj.meta.refreshInterval == 0) {
        // this.searchObj.data.resultGrid.currentPage =
        //   ((this.searchObj.data.queryResults?.hits?.length || 0) +
        //     ((this.searchObj.data.queryResults?.hits?.length || 0) + 150)) /
        //     150 -
        //   1;
        // this.searchObj.data.resultGrid.currentPage =
        //   this.searchObj.data.resultGrid.currentPage + 1;
        if (this.searchObj.meta.jobId == "") {
          this.autoRun.engine.requestRun("page-size");
        } else {
          this.searchObj.loading = true;
          // A page-size change must request the histogram rather than the page count.
          this.searchObj.meta.refreshHistogram = true;
          this.searchObj.data.queryResults.aggs = null;
          await this.getJobData(false);
        }
      }
    },
    async getMoreData() {
      if (this.searchObj.meta.refreshInterval == 0) {
        // this.searchObj.data.resultGrid.currentPage =
        //   ((this.searchObj.data.queryResults?.hits?.length || 0) +
        //     ((this.searchObj.data.queryResults?.hits?.length || 0) + 150)) /
        //     150 -
        //   1;
        // this.searchObj.data.resultGrid.currentPage =
        //   this.searchObj.data.resultGrid.currentPage + 1;
        if (this.searchObj.meta.jobId == "") {
          this.autoRun.engine.requestRun("pagination");
        } else {
          this.searchObj.loading = true;
          const requestId = nextJobRequestId();
          notePageRequest(this.searchObj, requestId);
          try {
            await this.getJobData(false);
            notePageLoad(this.searchObj, requestId, "done");
          } catch {
            notePageLoad(this.searchObj, requestId, "error");
          }
        }

        analytics.track("logs_more_rows_loaded", {
          stream_name: this.searchObj.data.stream.selectedStream.join(","),
        });
      }
    },
    async getLessData() {
      if (
        this.searchObj.meta.sqlMode == false &&
        this.searchObj.meta.refreshInterval == 0 &&
        this.searchObj.data.queryResults.total > this.searchObj.data.queryResults.from &&
        this.searchObj.data.queryResults.total > this.searchObj.data.queryResults.size &&
        this.searchObj.data.queryResults.total >
          this.searchObj.data.queryResults.size + this.searchObj.data.queryResults.from
      ) {
        // this.searchObj.data.resultGrid.currentPage =
        //   ((this.searchObj.data.queryResults?.hits?.length || 0) +
        //     ((this.searchObj.data.queryResults?.hits?.length || 0) + 150)) /
        //     150 -
        //   1;
        this.searchObj.data.resultGrid.currentPage = this.searchObj.data.resultGrid.currentPage - 1;

        this.autoRun.engine.requestRun("pagination");

        analytics.track("Button Click", {
          button: "Get Less Data",
          user_org: this.store.state.selectedOrganization.identifier,
          stream_name: this.searchObj.data.stream.selectedStream.join(","),
          page: "Search Logs",
        });
      }
    },
  },
  setup() {
    const { t } = useI18nTyped();
    const store = useStore();
    const router = useRouter();
    const signalLocks = useLicenseLocks();
    const {
      searchObj,
      resetSearchObj,
      initialLogsState,
      resetStreamData,
      fieldValues,
      resetSearchError,
    } = searchState();
    const { getStreamList, updateGridColumns, extractFields } = useStreamFields();
    const { getFunctions, getQueryData, getRegionInfo, setCommunicationMethod, onStreamChange } =
      useSearchBar(t);
    let {
      getJobData,
      refreshData,
      loadLogsData,
      updateStreams,
      restoreUrlQueryParams,
      handleRunQuery,
      enableRefreshInterval,
      clearSearchObj,
      processHttpHistogramResults,
      loadVisualizeData,
      loadPatternsData,
      runGridSearch,
      resetRunStateForReapply,
      getFilterExpressionByFieldType,
    } = useLogs(t);
    const autoRun = useLogsAutoRun();

    const {
      getHistogramQueryData,
      resetHistogramWithError,
      generateHistogramData,
      generateHistogramSkeleton,
    } = useHistogram();

    const { getStream } = useStreams(t);

    const {
      fnParsedSQL,
      fnUnparsedSQL,
      isDistinctQuery,
      isWithQuery,
      isLimitQuery,
      updateUrlQueryParams,
      generateURLQuery,
      patchUrlViewState,
      addTraceId,
    } = logsUtils();
    const {
      getHistogramData,
      buildWebSocketPayload,
      buildSearch,
      initializeSearchConnection,
      resolveFilterForStreams,
      resolveWhereForStream,
    } = useSearchStream(t);

    // Initialize patterns composable (completely separate from logs)
    const { extractPatterns, patternsState, cancelPatterns, clearPatterns } = usePatterns(t);

    const searchResultRef = ref(null);
    const searchBarRef = ref(null);

    const currentDrillDownRange = (): DrillDownRange => ({
      start: Number(searchObj.data.datetime.startTime) || 0,
      end: Number(searchObj.data.datetime.endTime) || 0,
    });
    // A multi-stream search skips streams that cannot run its filter, so Drill down analyses one that can.
    const runnableDrillDownStream = (raw: string): string => {
      const selected: string[] = searchObj.data.stream.selectedStream;
      if (searchObj.meta.sqlMode || selected.length < 2) return selected[0] ?? "";
      const filter = String(raw ?? "");
      return (
        selected.find((stream) => resolveWhereForStream(filter, stream) !== null) ?? selected[0]
      );
    };
    // The stream the last finished search was analysed for.
    const drillDownSearchStream = ref<string>(runnableDrillDownStream(searchObj.data.editorValue));
    // The search's own WHERE for the analysed stream (free text rendered, comments stripped); null when it cannot run there.
    const resolveDrillDownFilter = (raw: string): string | null => {
      const stream = drillDownSearchStream.value;
      if (!stream || searchObj.meta.sqlMode) return "";
      return resolveWhereForStream(String(raw ?? ""), stream);
    };
    // Drill down reads the last finished search, not unrun edits to the editor or the picker.
    const drillDownBaseFilter = ref<string | null>(
      resolveDrillDownFilter(searchObj.data.editorValue),
    );
    const drillDownRange = ref<DrillDownRange>(currentDrillDownRange());
    // Re-runs clear the hits, so Drill down keeps the last ones to stay mounted while a search runs.
    const drillDownSamples = ref<Record<string, unknown>[]>(
      searchObj.data.queryResults?.hits ?? [],
    );
    // The VRL can leave no samples of a search that found rows.
    const drillDownFoundRows = ref(searchFoundRows(searchObj));
    const drillDownRunKey = ref(0);
    // Set when the query is cleared, so Drill down waits for the next run instead of showing the old search.
    const drillDownCleared = ref(false);
    // Identifies a page histogram request, so Drill down only reuses one built from the search it analyses.
    const histogramQueryKey = (): string | null => {
      const query = searchObj.data.histogramQuery?.query;
      if (!query) return null;
      return JSON.stringify([query.sql, query.start_time, query.end_time]);
    };
    const drillDownHistogramKey = ref<string | null>(null);
    // The page's WHERE for the analysed stream, resolved from the query the page actually sent.
    const drillDownPageFilter = ref<string | null>(null);
    // Checked against the range a search actually ran over: the picker emits interim ranges while a URL restores.
    const clearSelectionOutside = (range: DrillDownRange) => {
      const selection = searchObj.meta.drillDownSelection;
      if (!selection || !(range.end > range.start)) return;
      const inside = selectionInRange(selection, range);
      if (inside?.start === selection.start && inside.end === selection.end) return;
      searchObj.meta.drillDownSelection = inside;
      // The window had replaced any preset, so losing it lands on All events as clearing it does.
      if (!inside) searchObj.meta.drillDownPreset = null;
      if (searchObj.meta.logsVisualizeToggle === "drilldown") patchUrlViewState();
    };
    let runningSearchFilter = searchObj.data.editorValue;
    let runningSearchQuery = searchObj.data.query;
    // Searches finished while Drill down was closed are read once it opens, not on every search.
    let drillDownOutOfDate = false;
    const syncDrillDownToSearch = () => {
      drillDownOutOfDate = false;
      drillDownSearchStream.value = runnableDrillDownStream(runningSearchFilter);
      // A value pick belongs to the stream it was made on; once another is analysed it must not come back later.
      const custom = searchObj.meta.drillDownCustomSelection;
      if (custom && custom.stream !== drillDownSearchStream.value) {
        searchObj.meta.drillDownCustomSelection = null;
      }
      drillDownBaseFilter.value = resolveDrillDownFilter(runningSearchFilter);
      drillDownPageFilter.value = resolveDrillDownFilter(runningSearchQuery);
      drillDownHistogramKey.value = histogramQueryKey();
      drillDownRange.value = currentDrillDownRange();
      drillDownSamples.value = searchObj.data.queryResults?.hits ?? [];
      drillDownFoundRows.value = searchFoundRows(searchObj);
      clearSelectionOutside(drillDownRange.value);
      drillDownRunKey.value++;
    };
    // A clear supersedes a search that finished off-tab but was never shown.
    const clearDrillDownForClearedQuery = () => {
      drillDownCleared.value = true;
      drillDownOutOfDate = false;
    };
    watch(
      () => searchObj.loading,
      (loading) => {
        if (loading) {
          runningSearchFilter = searchObj.data.editorValue;
          runningSearchQuery = searchObj.data.query;
          return;
        }
        drillDownCleared.value = false;
        if (searchObj.meta.logsVisualizeToggle !== "drilldown") {
          drillDownOutOfDate = true;
          return;
        }
        syncDrillDownToSearch();
      },
    );
    watch(
      () => searchObj.meta.logsVisualizeToggle,
      (toggle) => {
        if (toggle === "drilldown" && drillDownOutOfDate && !searchObj.loading) {
          syncDrillDownToSearch();
        }
      },
    );
    watch(
      () => searchObj.data.stream.selectedStream.join(","),
      () => {
        drillDownSamples.value = [];
        drillDownFoundRows.value = false;
        const custom = searchObj.meta.drillDownCustomSelection;
        const selected: string[] = searchObj.data.stream.selectedStream;
        // An empty pick is a transient while a link restores; dropping its stream invalidates the predicate.
        if (custom && selected.length > 0 && !selected.includes(custom.stream)) {
          searchObj.meta.drillDownCustomSelection = null;
          if (searchObj.meta.logsVisualizeToggle === "drilldown") patchUrlViewState();
        }
      },
    );
    const buildQueryPageRef = ref(null);
    const showJobScheduler = ref(false);

    const isLogsMounted = ref(false);
    // True until the first stream list answers, so no empty state shows for an org that has streams.
    const streamListSettled = ref(false);
    const streamListPending = computed(
      () => !streamListSettled.value && !Array.isArray(searchObj.data.streamResults?.list),
    );
    // searchObj outlives the page, so only a list that arrives after mount can prove the org empty.
    const streamListLoaded = ref(false);
    watch(
      () => searchObj.data.streamResults,
      (results) => {
        if (Array.isArray(results?.list)) streamListLoaded.value = true;
      },
    );

    const expandedLogs = ref([]);
    const splitterModel = ref(90);

    const { isMobile, isTablet } = useBreakpoint();
    const mobileFieldsOpen = ref(false);
    watch(
      isMobile,
      (mobile, wasMobile) => {
        if (mobile) {
          searchObj.config.splitterModel = 0;
        } else if (wasMobile && searchObj.config.splitterModel === 0 && searchObj.meta.showFields) {
          searchObj.config.splitterModel = searchObj.config.lastSplitterPosition || 20;
        }
      },
      { immediate: true },
    );
    // md–lg: the desktop 20% pane is ~140px, too narrow for the stream picker.
    let preTabletSplitter: number | null = null;
    watch(
      isTablet,
      (tablet, wasTablet) => {
        if (tablet && searchObj.config.splitterModel > 0 && searchObj.config.splitterModel < 30) {
          preTabletSplitter = searchObj.config.splitterModel;
          searchObj.config.splitterModel = 30;
        } else if (wasTablet && !tablet && !isMobile.value && preTabletSplitter !== null) {
          // Back on a laptop: undo the floor unless the reader dragged the pane since.
          if (searchObj.config.splitterModel === 30) {
            searchObj.config.splitterModel = preTabletSplitter;
          }
          preTabletSplitter = null;
        }
      },
      { immediate: true },
    );

    const chartRedrawTimeout = ref(null);
    const updateColumnsTimeout = ref(null);

    const { showErrorNotification, showAliasErrorForVisualization, showInfoNotification } =
      useNotifications();

    provide("dashboardPanelDataPageKey", "logs");
    // A part chunk that failed to load (offline, or removed by a deploy) shows the load error with Retry, not a blank gap.
    const firstDataPanelFailed = ref(false);
    const anomalyBannerFailed = ref(false);
    const visualizeFailed = ref(false);
    const partRetry = lazyPartRetry();
    onErrorCaptured((_err, instance) => {
      const type = instance?.$.type;
      if (type === FirstDataPanel) firstDataPanelFailed.value = true;
      if (type === AnomalyOriginBanner) anomalyBannerFailed.value = true;
      if (type === VisualizeLogsQuery) {
        visualizeFailed.value = true;
        // No chart will start a query, so the toolbar must go back from Cancel to Run.
        cancelFieldExtraction();
      }
      partRetry.failed(type);
    });
    const retryPart = (part: "firstData" | "anomalyBanner" | "visualize") => {
      if (part === "firstData") {
        partRetry.retry(FirstDataPanel);
        firstDataPanelFailed.value = false;
      } else if (part === "anomalyBanner") {
        partRetry.retry(AnomalyOriginBanner);
        anomalyBannerFailed.value = false;
      } else {
        partRetry.retry(VisualizeLogsQuery);
        visualizeFailed.value = false;
        // The failure stopped the field extraction, so the view has no query until a new run.
        void handleRunQueryFn();
      }
    };
    const openedFromAnomaly = computed(() => !!parseAnomalyLink(router.currentRoute.value.query));
    const visualizeChartData = ref({});
    // The Visualize view mounts on first entry (a deep link enters at once), then stays mounted so its chart is kept.
    const visualizeMounted = ref(false);
    watch(
      () => searchObj.meta.logsVisualizeToggle,
      (toggle) => {
        if (toggle === "visualize") visualizeMounted.value = true;
      },
      { immediate: true },
    );
    const {
      dashboardPanelData,
      validatePanel,
      resetDashboardPanelData,
      setCustomQueryFields,
      getResultSchema,
    } = useDashboardPanelData("logs", t);

    // Get build page's dashboardPanelData for watching chart type/config changes
    const {
      dashboardPanelData: buildDashboardPanelData,
      removeXYFilters: buildRemoveXYFilters,
      updateXYFieldsForCustomQueryMode: buildUpdateXYFieldsForCustomQueryMode,
    } = useDashboardPanelData("build", t);

    const visualizeErrorData: any = reactive({
      errors: [],
    });

    // Schema caching for result_schema API calls
    // This cache stores the response of result_schema API to avoid redundant calls
    // when the same query is executed multiple times.
    const schemaCache = ref<{
      key: string;
      response: any;
    } | null>(null);

    const clearSchemaCache = () => {
      schemaCache.value = null;
    };

    const { registerAiChatHandler, removeAiChatHandler } = useAiChat();

    onUnmounted(() => {
      // reset logsVisualizeToggle when user navigate to other page with keepAlive is false and navigate back to logs page
      searchObj.meta.logsVisualizeToggle = "logs";
      // Clear schema cache to free up memory
      clearSchemaCache();
    });

    onBeforeMount(() => {
      handleBeforeMount();
    });

    onMounted(() => {
      registerAiContextHandler();
      setupContextProvider();
    });

    onBeforeUnmount(async () => {
      // Cancel all the search queries
      if (store.state.refreshIntervalID) clearInterval(store.state.refreshIntervalID);
      endSharedLinkSession();

      autoRun.engine.cancelGeneration(null, { cause: "unmount" });
      cancelPatterns();

      removeAiContextHandler();
      cleanupContextProvider();

      // Clear any pending timeouts
      clearAllTimeouts();
      try {
        if (searchObj) {
          // Save visualization config so it can be restored when navigating back
          if (searchObj.meta.logsVisualizeToggle === "visualize") {
            searchObj.meta.savedVisualizationConfig = getVisualizationConfig(dashboardPanelData);
          }

          // Serialize breakdownSeries Map as entries array before JSON cloning
          const breakdownSeries = searchObj.data?.histogram?.breakdownSeries;
          const serializableSearchObj = {
            ...searchObj,
            data: {
              ...searchObj.data,
              queryResults: {},
              histogram: {
                ...searchObj.data?.histogram,
                breakdownSeries:
                  breakdownSeries instanceof Map ? [...breakdownSeries.entries()] : null,
              },
            },
          };
          let savedSearchObj = JSON.parse(JSON.stringify(serializableSearchObj));
          savedSearchObj.data.queryResults = snapshotQueryResults(searchObj.data.queryResults);
          savedSearchObj.loading = false;
          savedSearchObj.loadingHistogram = false;
          savedSearchObj.loadingCounter = false;
          savedSearchObj.loadingStream = false;
          savedSearchObj.loadingFieldGroups = false;
          savedSearchObj.loadingSavedView = false;
          await store.dispatch("logs/setLogs", savedSearchObj);
        }
      } catch (error) {
        console.error("Failed to set logs:", error.message);
      }

      clearSearchObj();
      searchBarRef.value = null;
      searchResultRef.value = null;
    });

    // Logs has no beforeunload guard; the URL is what restoreUrlQueryParams reads back after the language reload.
    const persistQueryForReload = async (): Promise<void> => {
      const query = generateURLQuery(false);
      if (
        query.type === "search_history_re_apply" ||
        query.type === "search_scheduler" ||
        query.type === "rca_evidence_query"
      ) {
        delete query.type;
      }
      // The URL describes the last run; text typed since then would be lost with the page.
      if (searchObj.data.query?.trim()) {
        query.sql_mode = searchObj.meta.sqlMode;
        query.query = b64EncodeUnicode(searchObj.data.query);
      }
      await router.replace({ query });
    };

    let stopBeforeAppReload: (() => void) | null = null;
    const unregisterBeforeAppReload = () => {
      stopBeforeAppReload?.();
      stopBeforeAppReload = null;
    };
    const registerBeforeAppReload = () => {
      unregisterBeforeAppReload();
      stopBeforeAppReload = onBeforeAppReload(persistQueryForReload);
    };

    // Logs is not in MainLayout's keep-alive include list, so onActivated alone would never run.
    let stopHistoryRestore: (() => void) | undefined;
    onMounted(() => {
      registerBeforeAppReload();
      stopHistoryRestore = useLogsHistoryRestore(
        router,
        () => {
          replaceNextLogsWrite();
          requestLogsReapply(true, "url");
        },
        () => searchObj.data.stream.selectedStream.join(","),
      );
    });

    onActivated(() => {
      registerBeforeAppReload();
      if (isLogsMounted.value) handleActivation();
    });

    onDeactivated(unregisterBeforeAppReload);
    onBeforeUnmount(() => {
      unregisterBeforeAppReload();
      stopHistoryRestore?.();
    });

    /**
     * As we are redirecting stream explorer to logs page, we need to check if the user has changed the stream type from stream explorer to logs.
     * This watcher is used to check if the user has changed the stream type from stream explorer to logs.
     * This gets triggered when stream explorer is active and user clicks on logs icon from left menu sidebar. Then we need to redirect the user to logs page again.
     */

    watch(
      () => router.currentRoute.value.query.type,

      (type, prev) => {
        if (
          searchObj.shouldIgnoreWatcher == false &&
          router.currentRoute.value.name === "logs" &&
          prev === "stream_explorer" &&
          !type
        ) {
          searchObj.meta.pageType = "logs";
          if (prev === "stream_explorer" && (type == undefined || type !== "stream_explorer")) {
            searchObj.meta.refreshHistogram = true;
          }
          loadLogsData("landing");
        }
      },
    );
    // The assistant's nonce `t` re-applies a second link whose `type` did not change.
    // Primitive sources, so other route changes never re-apply; a recent-searches restore bumps seq to restore one row twice.
    watch(
      [
        () => router.currentRoute.value.query.type,
        () => logsReapplyRequest.value.seq,
        () => router.currentRoute.value.query.t,
      ],
      async ([type, seq, nonce], [prevType, prevSeq, prevNonce]) => {
        const requested = seq !== prevSeq;
        const runRequested = requested && logsReapplyRequest.value.run;
        // The run's own URL rewrite keeps the page type but drops `t`; only a new link re-applies.
        const newLink = type !== prevType || (nonce !== undefined && nonce !== prevNonce);
        if (
          requested ||
          (newLink && (type === "search_history_re_apply" || type === "ai_chat_query"))
        ) {
          searchObj.meta.jobId = "";
          resetRunStateForReapply();

          searchObj.organizationIdetifier = router.currentRoute.value.query.org_identifier;
          searchObj.data.stream.selectedStream.value = router.currentRoute.value.query.stream;
          searchObj.data.stream.streamType = router.currentRoute.value.query.stream_type;
          resetSearchObj();

          // Set time range based on source type
          if (router.currentRoute.value.query.from && router.currentRoute.value.query.to) {
            searchBarRef.value.dateTimeRef.setAbsoluteTime(
              router.currentRoute.value.query.from,
              router.currentRoute.value.query.to,
            );
            searchObj.data.datetime.type = "absolute";
          } else if (router.currentRoute.value.query.period) {
            // As when redirecting from search history to logs page, date type was getting set as absolute, so forcefully keeping it relative.
            searchBarRef.value.dateTimeRef.setRelativeTime(router.currentRoute.value.query.period);
            searchObj.data.datetime.type = "relative";
          }

          searchObj.data.queryResults.hits = [];
          searchObj.meta.searchApplied = false;
          resetStreamData();
          restoreUrlQueryParams(dashboardPanelData);
          // loadLogsData();
          //instead of loadLogsData so I have used all the functions that are used in that and removed getQuerydata from the list
          //of functions of loadLogsData to stop run query whenever this gets redirecited
          await getStreamList(true, { fromUrl: true });
          await getFunctions();
          await extractFields();
          refreshData();
          // A newer restore started meanwhile; it carries its own run decision.
          if (runRequested && logsReapplyRequest.value.seq === seq) {
            const result = await runQueryFn(logsReapplyRequest.value.reason);
            if (result !== "scheduled" && result !== "dispatched") endLogsArrival();
          }
        }
      },
    );
    watch(
      () => router.currentRoute.value.query.type,
      async (type) => {
        if (type == "search_scheduler") {
          searchObj.organizationIdetifier = router.currentRoute.value.query.org_identifier;
          searchObj.data.stream.selectedStream.value = router.currentRoute.value.query.stream;
          searchObj.data.stream.streamType = router.currentRoute.value.query.stream_type;
          resetSearchObj();

          // As when redirecting from search history to logs page, date type was getting set as absolute, so forcefully keeping it relative.
          searchBarRef.value.dateTimeRef.setAbsoluteTime(
            router.currentRoute.value.query.from,
            router.currentRoute.value.query.to,
          );
          searchObj.data.datetime.type = "absolute";
          searchObj.meta.searchApplied = false;
          resetStreamData();
          await restoreUrlQueryParams(dashboardPanelData);
          await loadLogsData("url");
        }
      },
    );

    const runQueryFn = async (reason: "explicit" | "url" = "explicit") => {
      searchObj.runQuery = false;
      if (!searchObj.data.stream.selectedStream.length) {
        searchObj.loading = false;
        return "skipped";
      }
      return autoRun.engine.requestRun(reason);
    };

    const showRanFilter = (generationId: number, ranQuery: string) => {
      if (searchObj.meta.sqlMode || searchObj.meta.editorDirty) return;
      if (!autoRun.engine.isCurrent(generationId)) return;
      if (String(searchObj.data.query ?? "").trim() !== ranQuery) return;
      const ctx = buildFilterContext(searchObj, store.state.zoConfig);
      const rendered = rewrittenFilter(searchObj, ctx);
      if (rendered === null || rendered === ranQuery) return;
      searchObj.data.query = rendered;
      searchObj.data.editorValue = rendered;
      searchBarRef.value?.showRanQuery?.(rendered);
      autoRun.engine.recordQueryRewrite(generationId, rendered);
    };

    const executeGridRun = async (ctx: RunContext) => {
      const generationId = ctx.generation.id;
      const ranQuery = ctx.signature.query;
      autoRun.adoptHandOver(ctx);
      if (!searchObj.data.stream.selectedStream.length) {
        searchObj.loading = false;
        autoRun.finishDispatch(generationId, { hitsDone: true });
        return;
      }
      let mode: "full" | "page" | "page-size" = "full";
      if (ctx.op === "page") mode = ctx.reason === "page-size" ? "page-size" : "page";
      const origin = ctx.reason === "refresh" ? REFRESH_QUERY_ORIGIN : initOriginForRun(ctx.origin);
      if (mode === "full")
        gridRuns.note({ tick: ctx.reason === "refresh", manual: isManualRun(ctx.reason) });
      try {
        await runGridSearch(generationId, mode, origin);
        if (mode === "full") showRanFilter(generationId, ranQuery);
        refreshHistogramChart();
        if (mode === "full") showJobScheduler.value = true;
      } finally {
        autoRun.finishDispatch(generationId);
      }
    };

    const executeHistogramRun = async (ctx: RunContext) => {
      const generationId = ctx.generation.id;
      try {
        searchObj.meta.histogramDirtyFlag = false;
        await generateHistogramSkeleton();
        getHistogramData(searchObj.data.histogramQuery, { generationId });
      } finally {
        autoRun.finishDispatch(generationId, { hitsDone: true });
      }
    };

    /**
     * Common method to extract patterns
     * Handles validation, loading states, and error handling
     */
    const extractPatternsForCurrentQuery = async (generationId?: number, ranQuery?: string) => {
      const engine = autoRun.engine;
      const settle = () => {
        if (generationId !== null && generationId !== undefined)
          engine.settleGeneration(generationId);
      };
      // Clear any stale error from previous logs search
      resetSearchError();

      // Patterns extraction only supports a single stream (dedicated
      // single-stream API). Reject client-side instead of letting the
      // request fail server-side and leaving the previous single-stream
      // result on screen.
      if (!searchObj.meta.sqlMode && searchObj.data.stream.selectedStream.length > 1) {
        cancelPatterns();
        clearPatterns();
        showErrorNotification(t("logs.index.patternsUnavailableForMultiStream"));
        if (generationId !== null && generationId !== undefined)
          engine.recordPatternsFailure(generationId);
        settle();
        return;
      }

      searchObj.loading = true;

      try {
        const queryReq = buildSearch(false, true);
        if (!queryReq) {
          searchObj.loading = false;
          if (generationId !== null && generationId !== undefined)
            engine.recordPatternsFailure(generationId);
          settle();
          return;
        }
        if (
          generationId !== null &&
          generationId !== undefined &&
          ranQuery !== null &&
          ranQuery !== undefined
        )
          showRanFilter(generationId, ranQuery);

        // Set size to -1 to let backend determine sampling size based on config
        queryReq.query.size = -1;

        // set quick_mode false for patterns
        queryReq.query.quick_mode = false;

        // Extract stream name:
        // - SQL mode: parse FROM clause from user-written SQL
        // - Non-SQL mode: use selectedStream directly (patterns always run on a single stream)
        let streamName = null;

        if (searchObj.meta.sqlMode && queryReq.query.sql) {
          const fromMatch = queryReq.query.sql.match(/FROM\s+["']?([^"'\s,]+)["']?/i);
          if (fromMatch?.[1]) streamName = fromMatch[1];
        }

        if (!streamName) {
          const selectedStreams = searchObj.data.stream.selectedStream;
          if (!selectedStreams?.length) {
            searchObj.loading = false;
            showErrorNotification(t("logs.index.selectStreamToExtractPatterns"));
            if (generationId !== null && generationId !== undefined)
              engine.recordPatternsFailure(generationId);
            settle();
            return;
          }
          streamName = selectedStreams[0];
        }

        await extractPatterns(searchObj.organizationIdentifier, streamName, queryReq);
        if (generationId !== null && generationId !== undefined && !engine.isCurrent(generationId))
          return;
        searchObj.loading = false;
        searchObj.meta.searchApplied = true;
        if (generationId !== null && generationId !== undefined)
          engine.recordPatternsComplete(generationId);

        settle();
        return !patternsState.value?.error;
      } catch (error) {
        console.error("[Index] Error extracting patterns:", error);
        searchObj.loading = false;
        // The Patterns list shows the stored error itself; a toast would repeat it generically.
        if (!patternsState.value?.error) {
          showErrorNotification(t("logs.index.errorExtractingPatterns"));
        }
        if (generationId !== null && generationId !== undefined)
          engine.recordPatternsFailure(generationId);
        settle();
      }
    };

    const executePatternsRun = async (ctx: RunContext) => {
      autoRun.engine.registerAbort(ctx.generation.id, () => cancelPatterns());
      // Extraction has no cache to bypass; a leftover one-shot flag would skip the next Search run's cache.
      searchObj.meta.clearCache = false;
      // The field panel stays up in Patterns mode, so its counts follow this run as they follow a grid run.
      await followPatternsRun(
        fieldSource,
        () => extractPatternsForCurrentQuery(ctx.generation.id, ctx.signature.query),
        { manual: isManualRun(ctx.reason) },
      );
    };

    // Main method for handling before mount logic
    async function handleBeforeMount() {
      if (Object.hasOwn(router.currentRoute.value?.query, "logs_visualize_toggle")) {
        const urlToggle = resolveUrlViewToggle(
          router.currentRoute.value.query.logs_visualize_toggle,
          checkFeatureAccess("logPatterns", buildFeatureGateContext(store.state.zoConfig)).allowed,
          router.currentRoute.value.query.stream_type,
        );
        // Restoring directly onto the Timechart tab: setupLogsTab() will run the
        // visualization once fields are ready, so tell the toggle watcher to skip
        // the page-load fire it is about to receive from the assignment below.
        if (urlToggle === "visualize") {
          isInitialVisualizeRestore.value = true;
        }
        searchObj.meta.logsVisualizeToggle = urlToggle;
      }

      // Always setup logs tab on mount
      await setupLogsTab();
    }

    // Helper function to check if the current tab is "logs"
    function isLogsTab() {
      return searchObj.meta.logsVisualizeToggle === "logs";
    }

    // Search History and the AI chat only re-apply the query; the scheduler and RCA
    // evidence links also run it.
    const RE_APPLY_QUERY_TYPES = ["search_history_re_apply", "ai_chat_query"];
    const URL_DRIVEN_QUERY_TYPES = [
      ...RE_APPLY_QUERY_TYPES,
      "search_scheduler",
      "rca_evidence_query",
    ];

    const isRouteChanged = () => {
      // Not kept alive: this fresh mount never fires the type watchers, so the cached searchObj would bury the URL query (#14283).
      if (URL_DRIVEN_QUERY_TYPES.includes(router.currentRoute.value.query.type)) {
        store.dispatch("logs/setIsInitialized", false);
        return;
      }

      if (
        !Object.hasOwn(router.currentRoute.value.query, "stream") ||
        !Object.hasOwn(router.currentRoute.value.query, "org_identifier")
      ) {
        return;
      }

      if (
        Object.hasOwn(router.currentRoute.value.query, "stream") &&
        Object.hasOwn(router.currentRoute.value.query, "org_identifier") &&
        store.state.logs.logs.data != undefined &&
        Object.hasOwn(store.state.logs.logs.data, "stream") &&
        Object.hasOwn(store.state.logs.logs, "organizationIdentifier") &&
        !cachedSearchMatchesRoute(
          router.currentRoute.value.query,
          lastRunSearch(
            {
              streams: store.state.logs.logs.data.stream.selectedStream,
              org: store.state.logs.logs.organizationIdentifier,
              streamType: store.state.logs.logs.data.stream.streamType,
              query: store.state.logs.logs.data.query,
              sqlMode: store.state.logs.logs.meta?.sqlMode,
              timeType: store.state.logs.logs.data.datetime?.type,
              period: store.state.logs.logs.data.datetime?.relativeTimePeriod,
              startTime: store.state.logs.logs.data.datetime?.startTime,
              endTime: store.state.logs.logs.data.datetime?.endTime,
              toggle: store.state.logs.logs.meta?.logsVisualizeToggle,
            },
            shownEntryFor(lastRunSurface(store.state.logs.logs.meta?.logsVisualizeToggle)),
          ),
        )
      ) {
        store.dispatch("logs/setIsInitialized", false);
      }
      return;
    };

    // Setup logic for the logs tab
    async function setupLogsTab() {
      try {
        // restoreUrlQueryParams() deletes a search_history_re_apply `type` off the route, so read it first.
        const arrivalType = router.currentRoute.value.query.type;
        // Claimed on arrival, so a restore that lands on another tab is not left for a later landing.
        const landing = takeRecentLanding("logs");
        isRouteChanged();
        if (!store.state.logs.isInitialized) {
          searchObj.organizationIdentifier = store.state.selectedOrganization.identifier;

          searchObj.meta.pageType = "logs";
          searchObj.meta.refreshHistogram = true;
          // Bhargav Todo: remove this comment
          // searchObj.loading = true;

          resetSearchObj();

          resetStreamData();

          // extractFields() clears this; until then the field list must not read "no fields found".
          if (router.currentRoute.value.query.stream) searchObj.loadingStream = true;

          searchObj.meta.quickMode = isQuickModeEnabled();

          searchObj.meta.showHistogram = isHistogramEnabled();

          // If the org in the URL doesn't match the currently selected org, the
          // URL params are stale (race condition: router.push from updateOrganization
          // hasn't finished when the new component mounts due to :key change).
          // In that case skip URL param restoration so the old stream is not carried
          // over to the new org.
          const urlOrgId = router.currentRoute.value.query.org_identifier as string;
          const isOrgMismatch =
            !!urlOrgId && urlOrgId !== store.state.selectedOrganization.identifier;

          if (!isOrgMismatch) {
            startSharedLinkSession(router.currentRoute.value.query);
            await restoreUrlQueryParams(dashboardPanelData);
            if (activePermalink.value) void resolveActivePermalink(permalinkResolveContext());
          } else {
            endSharedLinkSession();
            resetLiveMode();
          }

          if (
            store.state.zoConfig?.auto_query_enabled &&
            !router.currentRoute.value.query.stream &&
            !router.currentRoute.value.query.stream_type
          ) {
            const persistedType = restoreLogsStreamType(
              store.state.selectedOrganization.identifier,
            );
            // The page lock reads the URL type, so a remembered locked type would run unlocked.
            if (persistedType && !signalLocks.isLocked(streamTypeFeature(persistedType))) {
              searchObj.data.stream.streamType = persistedType;
            }
          }

          if (isEnterpriseClusterEnabled()) {
            await getRegionInfo();
          }

          let landingLoadPending = false;
          // Drill down is built from the logs results, so it loads them too.
          if (isLogsTab() || searchObj.meta.logsVisualizeToggle === "drilldown") {
            if (RE_APPLY_QUERY_TYPES.includes(arrivalType)) {
              await applyReAppliedQuery();
              if (landing?.run) runQueryFn();
              else endLogsArrival();
            } else {
              searchObj.loading = true;
              landingLoadPending = true;
              // Not awaited; settle when the first load ends, even if the stream fetch fails.
              Promise.resolve(
                loadLogsData("landing", { origin: currentInitOrigin() ?? undefined }),
              ).finally(() => (streamListSettled.value = true));
            }
          } else if (searchObj.meta.logsVisualizeToggle === "patterns") {
            await loadPatternsData();
            autoRun.request("patterns");
          } else {
            await loadVisualizeData();
            searchObj.loading = false;
            // The visualize toggle watcher bails out during page load because it
            // fires before URL restoration completes. Now that the
            // stream and its fields are restored, mirror the watcher's setup,
            // restore the saved chart type/config from the URL, and run the
            // visualization. Scoped to the visualize tab — the build tab loads
            // through BuildQueryPage and must not auto-run here.
            if (
              searchObj.meta.logsVisualizeToggle === "visualize" &&
              searchObj.data.stream.selectedStream?.length
            ) {
              prepareVisualizeMode();
              // Suppress the chart-type watcher while restoring (it would
              // trigger a duplicate updateVisualization for the type change).
              isRestoringFromUrl.value = true;
              restoreVisualizationFromUrlOnLoad();
              await nextTick();
              isRestoringFromUrl.value = false;
              handleVisualizeTab();
            }
          }

          store.dispatch("logs/setIsInitialized", true);
          if (!landingLoadPending) streamListSettled.value = true;
        } else {
          await initialLogsState();
          const savedAutoRun = localStorage.getItem("oo_toggle_auto_run");
          if (savedAutoRun !== null) {
            searchObj.meta.liveMode = savedAutoRun === "true";
          }
          await nextTick();
          await getStreamList(false).finally(() => (streamListSettled.value = true));
          await nextTick();
          await updateGridColumns();
          await nextTick();
        }

        isLogsMounted.value = true;
      } catch (error) {
        console.error("Failed to setup logs tab:", error);
        streamListSettled.value = true;
        searchObj.loading = false;
        searchObj.loadingStream = false;
      }
    }

    // Helper function to check if the environment is enterprise and super cluster is enabled
    function isEnterpriseClusterEnabled() {
      return (
        config.isEnterprise === "true" &&
        store.state.zoConfig.super_cluster_enabled &&
        featureState(store.state.zoConfig.features, "super_cluster") !== "locked"
      );
    }

    // Helper function to check if quick mode is enabled
    function isQuickModeEnabled() {
      return store.state.zoConfig.quick_mode_enabled;
    }

    // Helper function to check if histogram is enabled
    function isHistogramEnabled() {
      return store.state.zoConfig.histogram_enabled;
    }

    const handleActivation = async () => {
      const savedAutoRun = localStorage.getItem("oo_toggle_auto_run");
      if (savedAutoRun !== null) {
        searchObj.meta.liveMode = savedAutoRun === "true";
      }

      try {
        const queryParams: any = router.currentRoute.value.query;

        const activationState: ActivationState = {
          // Drill down is built from the logs results, so it reactivates like Search.
          isSearchTab:
            searchObj.meta.logsVisualizeToggle === PageType.LOGS ||
            searchObj.meta.logsVisualizeToggle === "drilldown",
          isStreamExplorer: queryParams.type === PageType.STREAM_EXPLORER,
          isTraceExplorer: queryParams.type === PageType.TRACE_EXPLORER,
          isStreamChanged:
            queryParams.stream_type !== searchObj.data.stream.streamType ||
            queryParams.stream !== searchObj.data.stream.selectedStream.join(","),
        };

        if (activationState.isSearchTab) {
          await handleSearchTab(queryParams, activationState);
        } else {
          handleVisualizeTab();
        }
      } catch (err) {
        searchObj.loading = false;
        console.error("Activation handling failed:", {
          error: err,
          route: router.currentRoute.value.path,
          queryParams: router.currentRoute.value.query,
        });
      }
    };

    // Helper function for handling search tab logic
    const handleSearchTab = (queryParams, activationState: ActivationState) => {
      try {
        searchObj.meta.refreshHistogram = true;

        if (activationState.isTraceExplorer) {
          handleTraceExplorer(queryParams);
          return;
        }

        if (
          activationState.isStreamChanged &&
          activationState.isStreamExplorer &&
          !searchObj.loading
        ) {
          handleStreamExplorer();
          return;
        }

        if (isOrganizationChanged() && !searchObj.loading) {
          handleOrganizationChange();
        } else if (!searchObj.loading) {
          updateStreams();
        }

        refreshHistogramChart();
      } catch (err) {
        searchObj.loading = false;
        console.error("Failed to handle search tab:", err);
      }
    };

    // Helper function for handling the trace explorer
    async function handleTraceExplorer(queryParams) {
      searchObj.organizationIdentifier = queryParams.org_identifier;
      searchObj.data.stream.selectedStream.value = queryParams.stream;
      searchObj.data.stream.streamType = queryParams.stream_type;
      resetSearchObj();
      resetStreamData();
      await restoreUrlQueryParams(dashboardPanelData);
      loadLogsData("url");
    }

    // loadLogsData() minus getQueryData(): a re-applied query is loaded for the user to run, not run for them.
    async function applyReAppliedQuery() {
      resetRunStateForReapply();
      const gridAtStart = autoRun.engine.currentGeneration("grid")?.id;
      searchObj.meta.searchApplied = false;
      // The run-query prompt needs a `hits` array; set before the awaits so an Auto Run search that lands meanwhile keeps its hits.
      searchObj.data.queryResults.hits = [];
      await getStreamList(true, { fromUrl: true });
      await getFunctions();
      await extractFields();
      refreshData();
      const latest = autoRun.engine.currentGeneration("grid");
      // A search started during the load owns the loading state; its completion or cancel clears it.
      if (!latest || latest.id === gridAtStart || latest.settled || latest.cancelled) {
        searchObj.loading = false;
      }
    }

    // Helper function for handling the stream explorer
    async function handleStreamExplorer() {
      resetSearchObj();
      resetStreamData();
      await restoreUrlQueryParams(dashboardPanelData);
      loadLogsData("url");
    }

    // Live mode skips the histogram, so a carried-over interval leaves the new org without one.
    function resetLiveMode() {
      if (store.state.refreshIntervalID) clearInterval(store.state.refreshIntervalID);
      searchObj.meta.refreshInterval = 0;
      autoRun.engine.onRefreshIntervalChanged(0);
    }

    function handleOrganizationChange() {
      bumpSelectionToken();
      autoRun.engine.resetScope("org");
      resetLiveMode();
      endSharedLinkSession();
      searchObj.meta.freeTextScan = {};
      searchObj.loading = true;
      streamListLoaded.value = false;
      resetStreamData();
      loadLogsData("landing", { ignoreUrl: true });
    }

    // Check if the selected organization has changed
    function isOrganizationChanged() {
      return searchObj.organizationIdentifier !== store.state.selectedOrganization.identifier;
    }

    function handleVisualizeTab() {
      autoRun.request(
        searchObj.meta.logsVisualizeToggle === "patterns" ? "patterns" : "visualize-restore",
      );
    }

    const refreshTimezone = () => {
      updateGridColumns();
      generateHistogramData();
      refreshHistogramChart();
    };

    const refreshHistogramChart = () => {
      nextTick(() => {
        if (searchObj.meta.showHistogram && searchResultRef.value?.reDrawChart) {
          searchResultRef.value.reDrawChart();
        }
      });
    };

    const loadSchemasBeforeSqlToggle = async () => {
      const query = searchObj.data.query ?? "";
      if (!query.trim() || isAuthoredStatement(query)) return;
      await loadPendingFreeTextSchemas(searchObj, (name) =>
        getStream(name, searchObj.data.stream.streamType || "logs", true),
      );
    };

    const setQuery = (sqlMode: boolean) => {
      if (!searchBarRef.value) {
        console.error("searchBarRef is null");
        return;
      }

      try {
        if (sqlMode) {
          searchObj.data.freeTextBlocked = null;
          let selectFields = "";
          let whereClause = "";
          let currentQuery = searchObj.data.query;

          const hasSelect =
            currentQuery != "" &&
            (currentQuery.toLowerCase() === "select" ||
              currentQuery.toLowerCase().indexOf("select ") == 0);
          if (isAuthoredStatement(currentQuery)) {
            return;
          }

          const toggleStreams: string[] = searchObj.data.stream.selectedStream;
          const toggleCtx = buildFilterContext(searchObj, store.state.zoConfig);
          const togglePlan = planStreamsFilter(currentQuery.trim(), toggleStreams, toggleCtx);
          if (isHeldPlan(togglePlan)) {
            searchObj.meta.sqlModeEditTransition = true;
            searchObj.meta.sqlMode = false;
            showErrorNotification(t("search.searchQueryEmptyOrInvalid"));
            return;
          }
          const textWhere =
            togglePlan.kind === "freeText" ||
            (togglePlan.kind === "sql" && togglePlan.filter !== currentQuery.trim())
              ? toggleStreams.map((stream) => {
                  const rendered = renderPlan(
                    togglePlan,
                    toggleCtx.targets[stream],
                    toggleCtx.knownFields,
                  );
                  return rendered === null ? null : preserveFilterComments(currentQuery, rendered);
                })
              : null;
          if (textWhere?.some((where) => where === null)) {
            const blocked = toggleStreams.filter((_, index) => textWhere[index] === null);
            searchObj.meta.sqlModeEditTransition = true;
            searchObj.meta.sqlMode = false;
            markFreeTextBlocked(searchObj, blocked, togglePlan);
            showErrorNotification(t("search.freeTextChooseFirst"));
            return;
          }

          // Parse the query and check if it is valid
          // It should have one column and one table

          // const hasSelect =
          //   currentQuery.toLowerCase() === "select" ||
          //   currentQuery.toLowerCase().indexOf("select ") == 0;
          if (!hasSelect) {
            if (currentQuery != "") {
              if (currentQuery.trim() != "") {
                const streamFieldNames = new Set<string>(
                  searchObj.data.stream.selectedStreamFields.map((item: any) => item.name),
                );
                whereClause = "WHERE " + requoteFilterFieldNames(currentQuery, streamFieldNames);
              }
            }

            searchObj.data.query = "";
            const streams = searchObj.data.stream.selectedStream;
            // Normal mode skips a stream that lacks a filter field and maps a semantic-group field per
            // stream, so the SQL leaves that arm out and writes the mapped field.
            const resolved = streams.length > 1 ? resolveFilterForStreams(currentQuery) : null;
            const usable = resolved?.errors.length === 0 ? resolved : null;
            const missing = usable?.excluded.map((entry) => entry.stream) ?? [];
            const skipped = missing.length < streams.length ? missing : [];
            if (skipped.length) showInfoNotification(searchObj.data.missingStreamMessage);
            let arms = 0;

            const fieldRows = searchObj.data.stream?.selectedStreamFields ?? [];
            if (fieldRows.length > 0) {
              pruneInterestingFields(searchObj.data.stream.interestingFieldList, fieldRows);
            }
            const quickFields = searchObj.meta.quickMode
              ? searchObj.data.stream.interestingFieldList
              : [];
            // An arm that names a field its stream lacks fails the whole UNION; one stream owns every row.
            const armFields = (stream: string): Set<string> =>
              streams.length > 1
                ? fieldNamesOfStream(fieldRows, stream)
                : new Set(fieldRows.map((row: { name: string }) => row.name));

            streams.forEach((stream: string, index: number) => {
              if (skipped.includes(stream)) return;
              // BY NAME merges differing columns; ALL keeps events duplicated across streams.
              if (arms++ > 0) {
                // A -- comment runs to the end of the line, so the next arm must start a new one.
                searchObj.data.query += hasLineComment(searchObj.data.query)
                  ? "\nUNION ALL BY NAME "
                  : " UNION ALL BY NAME ";
              }
              const rewrite = usable?.armRewrites.get(stream);
              const armWhere = textWhere
                ? `WHERE ${textWhere[index]}`
                : rewrite === undefined
                  ? whereClause
                  : rewrite && `WHERE ${rewrite}`;
              const fieldList = armSelectList(quickFields, armFields(stream));
              searchObj.data.query += `SELECT ${fieldList}${selectFields} FROM "${stream}" ${armWhere}`;
            });
          }

          searchObj.data.editorValue = searchObj.data.query;

          searchBarRef.value.updateQuery();
        } else {
          searchObj.data.query = "";
          searchBarRef.value.updateQuery();
        }
      } catch (e) {
        console.log("Logs : Error in setQuery ", e);
      }
    };

    const collapseFieldList = () => {
      if (searchObj.meta.showFields) searchObj.meta.showFields = false;
      else searchObj.meta.showFields = true;

      // Redraw chart after field list collapse/expand
      nextTick(() => {
        if (searchObj.meta.showHistogram && searchResultRef.value?.reDrawChart) {
          searchResultRef.value.reDrawChart();
        }
      });
    };

    const areStreamsPresent = computed(() => {
      return !!searchObj.data.stream.streamLists.length;
    });

    // A picked internal stream still shows its results; "logs" keeps enrichment-table lists counted as user data.
    const noUserStreamsInOrg = computed(() => {
      const stream = searchObj.data.stream;
      return !stream.streamLists.some(
        (row: { value: string; internal?: boolean }) =>
          stream.selectedStream.includes(row.value) ||
          isUserDataStream({ name: row.value, is_internal: row.internal === true }, "logs"),
      );
    });

    const noStreamsInOrg = computed(
      () => streamListLoaded.value && !searchObj.loadingStream && noUserStreamsInOrg.value,
    );

    const toggleExpandLog = (index: number) => {
      if (expandedLogs.value.includes(index))
        expandedLogs.value = expandedLogs.value.filter((item) => item != index);
      else expandedLogs.value.push(index);
    };

    const onSplitterUpdate = () => {
      window.dispatchEvent(new Event("resize"));
    };

    let liveRowsShown = false;
    watch(
      () => Number(searchObj.meta.refreshInterval) > 0,
      (live) => {
        if (live) liveRowsShown = true;
      },
      { immediate: true },
    );

    const onChangeInterval = () => {
      if (
        searchObj.meta.refreshInterval > 0 &&
        !enableRefreshInterval(searchObj.meta.refreshInterval)
      ) {
        searchObj.meta.refreshInterval = 0;
      }
      autoRun.engine.onRefreshIntervalChanged(Number(searchObj.meta.refreshInterval) || 0);

      patchUrlViewState();
      refreshData();
      // Live ticks fetch no count, so leaving live mode runs once to show the real total.
      if (liveRowsShown && !(Number(searchObj.meta.refreshInterval) > 0)) {
        liveRowsShown = false;
        // "explicit" would execute unsaved editor edits.
        if (!searchObj.meta.editorDirty) autoRun.engine.requestRun("explicit");
      }
    };

    const onAutoIntervalTrigger = () => {
      // handle event for visualization page only
      if (searchObj.meta.logsVisualizeToggle == "visualize") {
        handleRunQueryFn();
      }
    };
    // The usage page stays the fallback when recent searches are turned off.
    const openSearchHistory = () => {
      if (!searchBarRef.value?.openRecentSearches?.()) showSearchHistoryfn();
    };

    const showSearchHistoryfn = () => {
      // Search History is now its own route (was an `action=history` overlay).
      // Forward the active stream type/name so the history shown there matches
      // whichever telemetry type the user was viewing (logs/traces/metrics).
      // With more than one stream selected there's no single name to forward
      // without silently dropping the others, so leave history unscoped by
      // stream in that case.
      const selectedStreams = searchObj.data.stream.selectedStream;
      router.push({
        name: "searchHistory",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          stream_type: searchObj.data.stream.streamType,
          stream: selectedStreams.length === 1 ? selectedStreams[0] : "",
        },
      });
    };

    const drillDownStreamSelectRef = ref<InstanceType<typeof LogsDrillDownStreamSelect> | null>(
      null,
    );

    const drillDownPickerStreams = computed<PickerStream[]>(() =>
      (searchObj.data.stream.streamLists || []).map(
        (option: { value: string; internal?: boolean }) => ({
          name: option.value,
          is_internal: option.internal === true,
        }),
      ),
    );

    // Mirrors the drill-down template's state chain, so the stream select sits in the Drill down header only while it is mounted.
    const drillDownShowsDashboard = computed(() => {
      const stream = searchObj.data.stream;
      const noStreamsInOrg = !searchObj.loadingStream && noUserStreamsInOrg.value;
      const noStreamSelected = !noUserStreamsInOrg.value && stream.selectedStream.length === 0;
      const hasRows = searchObj.loading ? drillDownFoundRows.value : searchFoundRows(searchObj);
      return (
        !searchObj.meta.sqlMode &&
        !drillDownCleared.value &&
        drillDownBaseFilter.value !== null &&
        !noStreamsInOrg &&
        !noStreamSelected &&
        searchObj.data.filterErrMsg === "" &&
        searchObj.data.errorMsg === "" &&
        hasRows
      );
    });

    // Drill down compares within one stream; until a search runs on a new pick it reads the first selected.
    const drillDownStream = computed<string>(() => {
      const selected: string[] = searchObj.data.stream.selectedStream;
      return selected.includes(drillDownSearchStream.value)
        ? drillDownSearchStream.value
        : (selected[0] ?? "");
    });
    const drillDownMultiStream = computed(() => searchObj.data.stream.selectedStream.length > 1);

    // The fields sidebar keeps the schema type as `dataType`; stream schemas use `type`.
    const withFieldType = (
      fields: (DrillDownStreamField & { dataType?: string })[],
    ): DrillDownStreamField[] =>
      fields
        .filter((field) => typeof field?.name === "string")
        .map((field) => ({ ...field, type: field.type || field.dataType || "" }));

    const drillDownFields = computed<DrillDownStreamField[]>(() => {
      if (drillDownMultiStream.value) {
        const own = (searchObj.data.streamResults?.list ?? []).find(
          (stream: { name: string }) => stream.name === drillDownStream.value,
        )?.schema;
        if (own?.length > 0) return withFieldType(own);
      }
      const fields = searchObj.data.stream.selectedStreamFields ?? [];
      // A defined schema is a list of names; only those fields are columns, the rest sit in _all.
      const defined = new Set(
        (searchObj.data.stream.userDefinedSchema ?? []).filter(
          (name: unknown): name is string => typeof name === "string",
        ),
      );
      const definedFields = fields.filter((field: { name: string }) => defined.has(field.name));
      return withFieldType(definedFields.length > 0 ? definedFields : fields);
    });

    const drillDownStreamSamples = computed<Record<string, unknown>[]>(() =>
      drillDownMultiStream.value
        ? drillDownSamples.value.filter((row) => row._stream_name === drillDownStream.value)
        : drillDownSamples.value,
    );

    const onDrillDownStreamChange = (stream: string) => {
      searchObj.data.stream.selectedStream = [stream];
      searchObj.data.filterErrMsg = "";
      onStreamChange("", { origin: "selector" });
    };

    const onDrillDownDimensionsChange = (dimensions: string[]) => {
      searchObj.meta.drillDownDimensions = dimensions;
      patchUrlViewState();
    };

    // Before the analysis mounts, the field rail stays put so the page keeps the Search tab's layout.
    const drillDownIdleRail = computed(
      () =>
        !drillDownShowsDashboard.value &&
        !isMobile.value &&
        searchObj.meta.showFields &&
        !searchObj.meta.sqlMode &&
        searchObj.data.stream.selectedStream.length > 0,
    );

    const drillDownSidebarWidth = computed<number>(
      () =>
        searchObj.config.splitterModel ||
        searchObj.config.lastSplitterPosition ||
        RAIL_DEFAULT_WIDTH,
    );

    const drillDownIdleItems = computed<DrilldownDimensionItem[]>(() => {
      const ts = store.state.zoConfig?.timestamp_column || "_timestamp";
      const pinned = new Set<string>(searchObj.meta.drillDownDimensions ?? []);
      return railFieldNames(drillDownFields.value, ts)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ field: name, label: raw(name), checked: pinned.has(name), metric: "—" }));
    });

    const onDrillDownIdleToggle = (field: string) => {
      const pinned: string[] = searchObj.meta.drillDownDimensions ?? [];
      onDrillDownDimensionsChange(
        pinned.includes(field) ? pinned.filter((name) => name !== field) : [...pinned, field],
      );
    };

    const onDrillDownSelectionChange = (selection: DrillDownRange | null) => {
      searchObj.meta.drillDownSelection = selection;
      patchUrlViewState();
    };

    const onDrillDownPresetChange = (preset: DrillDownPreset | null) => {
      searchObj.meta.drillDownPreset = preset;
      patchUrlViewState();
    };

    const drillDownFieldType = (field: string) =>
      drillDownFields.value.find((f) => f.name === field)?.type;
    const drillDownCustomSelection = computed<DrillDownValueCustomSelection | null>(() => {
      const custom = searchObj.meta.drillDownCustomSelection;
      if (!custom || custom.stream !== drillDownStream.value) return null;
      return buildValueSelection(custom, drillDownFieldType(custom.field), (field, value) =>
        t("drillDown.fieldEquals", { field, value }),
      );
    });
    // Only the picked field and value are kept, so the predicate is always rebuilt with proper quoting.
    const onDrillDownCustomSelectionChange = (
      selection: (DrillDownCustomSelection & Partial<DrillDownValueSelection>) | null,
    ) => {
      searchObj.meta.drillDownCustomSelection =
        selection && typeof selection.field === "string" && typeof selection.value === "string"
          ? { field: selection.field, value: selection.value, stream: drillDownStream.value }
          : null;
      patchUrlViewState();
    };

    const onDrillDownBaselineModeChange = (mode: DrillDownBaselineMode) => {
      searchObj.meta.drillDownBaselineMode = mode;
      patchUrlViewState();
    };

    // The request the histogram on screen came from; a reset or restored histogram has none.
    let histogramRequestKey: string | null = null;
    const histogramDataKey = ref<string | null>(null);
    const histogramFromRequest = ref(false);
    watch(
      () => searchObj.loadingHistogram,
      (loading) => {
        if (loading) histogramRequestKey = histogramQueryKey();
      },
      { flush: "sync" },
    );
    watch(
      () => searchObj.data.histogram,
      () => {
        histogramFromRequest.value = searchObj.loadingHistogram;
        histogramDataKey.value = searchObj.loadingHistogram ? histogramRequestKey : null;
      },
      { flush: "sync" },
    );

    // Histogram keys are UTC without a zone suffix.
    const histogramKeyToMicros = (key: unknown): number | null => {
      if (typeof key !== "string" || key === "") return null;
      const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(key) ? key : `${key}Z`);
      return Number.isFinite(ms) ? ms * 1000 : null;
    };

    const toPageHistogram = (
      histogram: HistogramData,
      base: Omit<DrillDownPageHistogram, "buckets" | "breakdownField" | "series">,
    ): DrillDownPageHistogram => {
      const breakdownField = histogram.breakdownField || null;
      const series = breakdownField === null ? null : histogram.breakdownSeries;
      const names = series ? [...series.keys()] : [];
      const buckets: DrillDownHistogramBucket[] = [];
      histogram.chartParams.unparsed_x_data.forEach((key, i) => {
        const ts = histogramKeyToMicros(key);
        if (ts === null) return;
        const bucket: DrillDownHistogramBucket = { ts, count: Number(histogram.yData[i]) || 0 };
        if (series) {
          bucket.series = Object.fromEntries(
            names.map((name) => [name, Number(series.get(name)?.[i]) || 0]),
          );
        }
        buckets.push(bucket);
      });
      buckets.sort((a, b) => a.ts - b.ts);
      return series
        ? { ...base, buckets, breakdownField, series: names }
        : { ...base, buckets, breakdownField: null };
    };

    // Handed over only when it is exactly the histogram Drill down would query; null while loading, failed or different.
    const drillDownPageHistogram = computed<DrillDownPageHistogram | null>(() => {
      if (searchObj.loading || searchObj.loadingHistogram) return null;
      const key = histogramDataKey.value;
      if (key === null || key !== drillDownHistogramKey.value) return null;
      const filter = drillDownBaseFilter.value;
      if (filter === null || filter !== drillDownPageFilter.value) return null;
      if (searchObj.data.stream.selectedStream.length !== 1 || searchObj.meta.sqlMode) return null;
      const histogram: HistogramData | undefined = searchObj.data.histogram;
      if (!histogram || histogram.errorMsg) return null;
      const range = drillDownRange.value;
      const query = searchObj.data.histogramQuery?.query;
      if (Number(query?.start_time) !== range.start || Number(query?.end_time) !== range.end) {
        return null;
      }
      const seconds = Number(searchObj.data.queryResults?.histogram_interval);
      return toPageHistogram(histogram, {
        streamName: drillDownStream.value,
        range: { start: range.start, end: range.end },
        filter,
        interval: seconds > 0 ? seconds * 1_000_000 : null,
      });
    });

    // The page draws its own histogram for this search, so Drill down waits for it rather than querying the same one.
    const drillDownPageHistogramPending = computed(
      () =>
        (searchObj.loading || searchObj.loadingHistogram) &&
        searchObj.meta.showHistogram === true &&
        !searchObj.meta.sqlMode &&
        searchObj.data.stream.selectedStream.length === 1,
    );

    // Follows the histogram a page request produced, so the reset at a run's start never refetches Drill down's strip.
    const drillDownHistogramBreakdown = ref<{ field: string } | null>(
      !searchObj.loading && !searchObj.loadingHistogram && searchObj.data.histogram?.breakdownField
        ? { field: searchObj.data.histogram.breakdownField }
        : null,
    );
    watch(
      () =>
        searchObj.loading || searchObj.loadingHistogram || !histogramFromRequest.value
          ? undefined
          : (searchObj.data.histogram?.breakdownField ?? null),
      (field) => {
        if (field === undefined || field === (drillDownHistogramBreakdown.value?.field ?? null)) {
          return;
        }
        drillDownHistogramBreakdown.value = field ? { field } : null;
      },
    );

    const drillDownRef = ref<{ cancel: () => void } | null>(null);
    const drillDownAnalyzing = ref(false);
    // An unmounted Drill down never reports its analysis ending, so the run button would stay on Cancel.
    watch(drillDownRef, (instance) => {
      if (!instance) drillDownAnalyzing.value = false;
    });
    // A refresh tick mid-analysis would restart it, so a slow analysis could never finish under auto-refresh.
    const drillDownAnalysisHoldsRefresh = () =>
      searchObj.meta.logsVisualizeToggle === "drilldown" && drillDownAnalyzing.value;
    // Replaying a held tick would start a new search the moment the analysis of the last one ends.
    const releaseDrillDownRefreshPause = autoRun.engine.registerRefreshPause(
      drillDownAnalysisHoldsRefresh,
      { replay: false },
    );
    onBeforeUnmount(releaseDrillDownRefreshPause);
    watch(drillDownAnalysisHoldsRefresh, (holds) => {
      if (!holds) autoRun.engine.checkRefreshResume();
    });
    const cancelDrillDownAnalysis = () => {
      drillDownRef.value?.cancel();
      drillDownAnalyzing.value = false;
    };

    const drillDownSummary = ref<DrillDownSummary | null>(null);
    const onDrillDownSummary = (summary: DrillDownSummary) => {
      drillDownSummary.value = summary;
    };
    // Kept apart from the summary so Show logs names the compared slice before the run ends and while a re-run scores.
    const drillDownLastSides = ref<DrillDownSides | null>(null);
    const onDrillDownSides = (sides: DrillDownSides) => {
      drillDownLastSides.value = sides;
    };
    // Explain must never pair findings with a context they were not scored for.
    watch(
      () => [
        drillDownRunKey.value,
        searchObj.meta.drillDownSelection,
        searchObj.meta.drillDownPreset,
        searchObj.meta.drillDownCustomSelection,
        searchObj.meta.drillDownBaselineMode,
        searchObj.data.stream.selectedStream.join(","),
      ],
      () => {
        drillDownSummary.value = null;
      },
    );
    watch(
      () => [
        searchObj.meta.drillDownSelection,
        searchObj.meta.drillDownPreset,
        searchObj.meta.drillDownCustomSelection,
        searchObj.data.stream.selectedStream.join(","),
      ],
      () => {
        drillDownLastSides.value = null;
      },
    );

    const drillDownExplainDoor = computed(() => ({
      verb: "explain" as const,
      entryKind: "object_verb" as const,
      objectKind: "log_field" as const,
      appearance: "button" as const,
      size: "sm" as const,
      label: t("assistant.entry.explain"),
      tooltip: t("drillDownPage.explainTooltip"),
      dataTest: "ai-entry-log-drilldown-explain" as const,
      build: drillDownExplainBuild(
        doorBase,
        () => drillDownSummary.value,
        () => drillDownRange.value,
        () => searchObj.meta.drillDownSelection,
        () => drillDownBaseFilter.value ?? "",
      ),
    }));

    const drillDownFilterTerm = (
      field: string,
      raw: string | null,
      action: "include" | "exclude",
    ) => {
      const term = getFilterExpressionByFieldType(field, raw, action);
      // `!=` drops the rows without the field; `is not` keeps or tests them itself.
      if (action === "include" || !/^\S+ != /.test(term)) return term;
      return `(${term} OR ${term.slice(0, term.indexOf(" != "))} is null)`;
    };

    const isIntegerField = (field: string) =>
      /^u?int/i.test(drillDownFields.value.find((f) => f.name === field)?.type ?? "");

    // Bin edges come from float maths; print them as the user would type them.
    const drillDownNumber = (field: string, value: number): string =>
      isIntegerField(field) ? String(Math.round(value)) : String(Number(value.toPrecision(12)));

    const drillDownCompareTerm = (field: string, op: "<" | ">" | ">=", value: number) =>
      `${searchObj.meta.sqlMode ? quoteSqlIdentifierIfNeeded(field) : field} ${op} ${drillDownNumber(field, value)}`;

    // Preset modes compare a slice of the search, so its logs need that slice's predicate too.
    const presetSliceTerm = (): string | null => {
      if (drillDownCustomSelection.value) return `(${drillDownCustomSelection.value.sql})`;
      const preset = searchObj.meta.drillDownPreset;
      if (searchObj.meta.drillDownSelection || !preset || preset === "filter") return null;
      const sides = drillDownLastSides.value;
      if (sides && sides.mode === preset && sides.selection) return sides.selection;
      if (preset !== "errors") return null;
      const predicate = detectErrorPredicate(drillDownFields.value);
      return predicate ? `(${predicate})` : null;
    };

    // Each term goes through the editor's add-filter watcher, which reads one term per flush.
    const addDrillDownTerms = async (terms: string[]) => {
      for (const term of terms) {
        searchObj.data.stream.addToFilterMode = "append";
        searchObj.data.stream.addToFilter = term;
        await nextTick();
      }
    };

    const runDrillDownTerms = async (terms: string[]) => {
      await addDrillDownTerms(terms);
      // A compared window must stay inside the re-run, so a relative range is pinned to the one analysed.
      if (searchObj.meta.drillDownSelection && searchObj.data.datetime.type === "relative") {
        onJumpToStreamData(drillDownRange.value.start, drillDownRange.value.end);
        return;
      }
      autoRun.engine.requestRun("run");
    };

    const drillDownGroupBySql = (field: string): string => {
      const stream = quoteIdent(drillDownStream.value);
      const filter = drillDownBaseFilter.value?.trim();
      const where = filter ? ` WHERE ${filter}` : "";
      return `SELECT ${quoteIdent(field)} AS x_axis_1, count(*) AS y_axis_1 FROM ${stream}${where} GROUP BY x_axis_1 ORDER BY y_axis_1 DESC LIMIT 20`;
    };

    // The Visualize toggle watcher reads this once to keep the group-by chart a bar chart.
    let pendingVisualizeChartType: string | null = null;

    // The toggle validates the run query, so the group-by SQL replaces it only once Visualize is on.
    const groupByInVisualize = (field: string) => {
      const sql = drillDownGroupBySql(field);
      pendingVisualizeChartType = "bar";
      void searchBarRef.value?.onLogsVisualizeToggleUpdate?.("visualize");
      if (searchObj.meta.logsVisualizeToggle !== "visualize") {
        pendingVisualizeChartType = null;
        return;
      }
      searchObj.meta.sqlModeManualTrigger = true;
      searchObj.meta.sqlMode = true;
      searchObj.data.query = sql;
      searchObj.data.editorValue = sql;
      searchBarRef.value?.showRanQuery?.(sql);
    };

    const showLogsFromDrillDown = async (valueTerms: string[]) => {
      const slice = presetSliceTerm();
      const terms = slice ? [slice, ...valueTerms] : valueTerms;
      await searchBarRef.value?.onLogsVisualizeToggleUpdate?.("logs");
      const selection = searchObj.meta.drillDownSelection;
      if (!selection && terms.length === 0) return;
      await addDrillDownTerms(terms);
      if (!selection) {
        autoRun.engine.requestRun("run");
        return;
      }
      onJumpToStreamData(Math.round(selection.start), Math.round(selection.end));
      // The page range is now the selection, which leaves no baseline to compare against.
      searchObj.meta.drillDownSelection = null;
    };

    const onDrillDownAction = (action: DrillDownAction) => {
      switch (action.type) {
        case "include":
        case "exclude":
          void runDrillDownTerms([drillDownFilterTerm(action.field, action.raw, action.type)]);
          return;
        case "includeAll":
          void runDrillDownTerms(
            action.pairs.map((pair) => drillDownFilterTerm(pair.field, pair.raw, "include")),
          );
          return;
        case "lessThan":
          void runDrillDownTerms([drillDownCompareTerm(action.field, "<", action.value)]);
          return;
        case "greaterThan":
          void runDrillDownTerms([drillDownCompareTerm(action.field, ">", action.value)]);
          return;
        case "groupBy":
          groupByInVisualize(action.field);
          return;
        case "showLogs":
          void showLogsFromDrillDown(
            action.field ? [drillDownFilterTerm(action.field, action.raw ?? null, "include")] : [],
          );
          return;
        case "showLogsRange":
          void showLogsFromDrillDown([
            ...(action.openStart ? [] : [drillDownCompareTerm(action.field, ">=", action.from)]),
            ...(action.openEnd ? [] : [drillDownCompareTerm(action.field, "<", action.to)]),
          ]);
          return;
      }
    };

    const onSelectStream = () => {
      // The fields panel holding the stream selector is hidden in drill down.
      if (searchObj.meta.logsVisualizeToggle === "drilldown") {
        drillDownStreamSelectRef.value?.open();
        return;
      }
      // < md the stream selector lives in the fields drawer, so it must open before the trigger can focus.
      if (isMobile.value) {
        mobileFieldsOpen.value = true;
        setTimeout(() => {
          document
            .querySelector<HTMLElement>('[data-test="log-search-index-list-select-stream"] button')
            ?.click();
        }, 300);
        return;
      }
      // Focus the stream selector trigger so the user can immediately pick a stream.
      const trigger = document.querySelector<HTMLElement>(
        '[data-test="log-search-index-list-select-stream"] button',
      );
      trigger?.click();
    };

    const onPickStream = (stream: string) => {
      searchObj.data.stream.selectedStream = [stream];
      onStreamChange("", { origin: "selector" });
    };

    // Fires when the run ends without an error, with whether it found rows, so the funnel can tell useful searches from empty ones.
    const trackFieldSearch = (request: FieldFirstSearch, mode: "sql" | "builder") => {
      let started = searchObj.loading === true;
      const stop = watch(
        () => searchObj.loading,
        (loading) => {
          if (loading) {
            started = true;
            return;
          }
          if (!started) return;
          stop();
          if (searchObj.data.errorMsg) return;
          analytics.track("logs_field_search_run", {
            mode,
            has_results: (searchObj.data.queryResults?.hits?.length ?? 0) > 0,
            conditions: request.conditions.length,
            streams: request.streams.length,
          });
        },
      );
    };

    const onSearchField = async (request: FieldFirstSearch) => {
      const sameStreams = (names: string[]) => [...names].sort().join();
      // Drill down cannot run SQL and Patterns takes one stream, while this search can span several.
      if (searchObj.meta.logsVisualizeToggle !== "logs")
        await searchBarRef.value?.onLogsVisualizeToggleUpdate?.("logs");
      searchObj.data.stream.selectedStream = request.streams;
      if (request.sql) {
        // Marked manual, so the SQL-mode watcher does not rewrite the query this search is about to set.
        searchObj.meta.sqlModeManualTrigger = true;
        searchBarRef.value?.setSqlMode?.(true);
      }
      if (request.sql && searchObj.meta.sqlMode === true) {
        await nextTick();
        await onStreamChange(request.sql, { origin: "selector" });
        if (sameStreams(searchObj.data.stream.selectedStream) !== sameStreams(request.streams))
          return;
        trackFieldSearch(request, "sql");
        // Without query_on_stream_selection the switch above has already run it.
        if (store.state.zoConfig.query_on_stream_selection)
          searchBarRef.value?.handleRunQueryFn?.();
        return;
      }
      // The filter goes in after the stream switch, which rebuilds the query from scratch.
      await onStreamChange("", { origin: "selector" });
      // A pick made while the schemas loaded wins over this one.
      if (sameStreams(searchObj.data.stream.selectedStream) !== sameStreams(request.streams))
        return;
      searchObj.data.stream.addToFilter = buildConditionsFilter(
        request.conditions,
        searchObj.meta.sqlMode === true,
      );
      await nextTick();
      trackFieldSearch(request, "builder");
      searchBarRef.value?.handleRunQueryFn?.();
    };

    const firstDataArrival = ref<FirstEventResult | null>(null);
    // query_on_stream_selection leaves the selection empty, so the arrival names the stream and its range itself
    const onFirstDataDetected = async (result: FirstEventResult) => {
      firstDataArrival.value = result;
      await loadLogsData();
      searchObj.data.stream.selectedStream = [result.streamName];
      await extractFields();
      onJumpToStreamData(result.rangeStart, result.rangeEnd);
    };

    // Empty and error states get their own honest door.
    const doorBase = () => logsDoorBase(searchObj, store.state);
    const doorStreams = () => [...(searchObj.data.stream.selectedStream ?? [])];
    const noStreamDoor = computed(() => ({
      verb: "troubleshoot" as const,
      entryKind: "empty_state" as const,
      objectKind: "empty_result" as const,
      label: t("assistant.entry.setUpIngestion"),
      tooltip: t("assistant.entry.tooltip.noStream"),
      dataTest: "ai-entry-no-stream-troubleshoot" as const,
      build: noStreamBuild(
        () => store.state.selectedOrganization?.identifier ?? "",
        () => searchObj.data.stream.streamType || "logs",
      ),
    }));
    const emptyResultDoor = computed(() => ({
      verb: "troubleshoot" as const,
      entryKind: "empty_state" as const,
      objectKind: "empty_result" as const,
      label: t("assistant.entry.troubleshootNoResults"),
      tooltip: t("assistant.entry.tooltip.emptyResult"),
      dataTest: "ai-entry-empty-result-troubleshoot" as const,
      build: emptyResultBuild(doorBase, doorStreams),
    }));
    const queryErrorDoor = computed(() => ({
      verb: "troubleshoot" as const,
      entryKind: "empty_state" as const,
      objectKind: "query_error" as const,
      label: t("assistant.entry.troubleshootQuery"),
      tooltip: t("assistant.entry.tooltip.troubleshootQuery"),
      dataTest: "ai-entry-query-error-troubleshoot" as const,
      build: queryErrorBuild(doorBase, doorStreams, () =>
        String(searchObj.data.errorMsg || searchObj.data.filterErrMsg || ""),
      ),
    }));

    const onWidenRange = (period: string) => {
      searchBarRef.value?.dateTimeRef?.setRelativeTime(period);
      searchObj.data.datetime.relativeTimePeriod = period;
      searchObj.data.datetime.type = "relative";
      autoRun.engine.requestRun("run");
    };

    // The empty state describes the results on screen, so an unrun edit must not change its copy.
    // A result set no recorded run produced (a search job) has only the live query to go by.
    const shownResultsQuery = computed(() => {
      const ran = searchObj.meta.executed?.signature;
      if (ran) return { sqlMode: ran.sqlMode, query: ran.query };
      return { sqlMode: !!searchObj.meta.sqlMode, query: String(searchObj.data.query ?? "") };
    });

    // Microsecond bounds of the selected streams' data (union across all selected streams).
    // undefined when no stream is selected or stats are unavailable.
    const streamDocTimeRange = computed<{ min: number; max: number } | undefined>(() => {
      const selected: string[] = searchObj.data.stream.selectedStream ?? [];
      if (!selected.length) return undefined;
      const list: any[] = searchObj.data.streamResults?.list ?? [];
      let min = Infinity;
      let max = -Infinity;
      for (const s of list) {
        if (!selected.includes(s.name)) continue;
        const st = s.stats;
        if (!st) continue;
        if (st.doc_time_min > 0 && st.doc_time_min < min) min = st.doc_time_min;
        if (st.doc_time_max > 0 && st.doc_time_max > max) max = st.doc_time_max;
      }
      if (!isFinite(min) || !isFinite(max)) return undefined;
      return { min, max };
    });

    // Resolved microsecond bounds of the current query window.
    const queryWindowUs = computed<{ start: number; end: number } | undefined>(() => {
      const dt = searchObj.data.datetime;
      if (dt.type === "absolute" && dt.startTime && dt.endTime) {
        return { start: Number(dt.startTime), end: Number(dt.endTime) };
      }
      if (dt.type === "relative" && dt.relativeTimePeriod) {
        const r = getConsumableRelativeTime(dt.relativeTimePeriod);
        if (r) return { start: r.startTime, end: r.endTime };
      }
      return undefined;
    });

    const onJumpToStreamData = (fromUs: number, toUs: number) => {
      // We fire the search directly via runQuery below. setAbsoluteTime is only
      // needed to sync the picker UI, but it also mutates the picker's selectedDate/
      // selectedTime, which fires DateTime.vue's deep auto-apply watcher → on:date-change
      // → updateDateTime. In live mode that path schedules a SECOND search via a 2.5s
      // debounce. The programmatic-change flag that would normally mark that emit as
      // userChangedValue=false is defeated here because runQuery kicks off an async
      // search that flushes the flag's nextTick reset before the emit lands.
      //
      // Set shouldIgnoreWatcher so updateDateTime's auto-trigger path is skipped, fire
      // the single search, then release the flag after the picker's emit has flushed.
      searchObj.shouldIgnoreWatcher = true;
      searchBarRef.value?.dateTimeRef?.setAbsoluteTime(fromUs, toUs);
      searchObj.data.datetime.startTime = fromUs;
      searchObj.data.datetime.endTime = toUs;
      searchObj.data.datetime.type = "absolute";
      // setAbsoluteTime only moves the picker's fields; without this it still holds the old relative range as applied.
      searchBarRef.value?.dateTimeRef?.setDateType("absolute");
      // The `runQuery` flag only drives the logs table search. Patterns are
      // extracted through handleRunQueryFn (the same path as the Run query
      // button), so a jump from the patterns empty state must route there —
      // otherwise the new window is set but patterns never re-extract.
      autoRun.engine.requestRun("run");
      nextTick(() => {
        searchObj.shouldIgnoreWatcher = false;
      });
    };

    const onRemoveFilter = () => {
      searchObj.data.query = "";
      searchBarRef.value?.updateQuery?.();
      autoRun.engine.requestRun("run");
    };

    const onFixQuery = () => {
      searchBarRef.value?.focusEditor?.();
    };

    const onConfigureStream = () => {
      const stream = searchObj.data.stream.selectedStream?.[0];
      if (stream) {
        router.push(`/streams?dialog=${stream}`);
      }
    };

    const buildRunBlocked = computed(
      () =>
        searchObj.meta.logsVisualizeToggle === "build" &&
        !!(buildQueryPageRef.value as { runBlocked?: boolean } | null)?.runBlocked,
    );

    const buildWhereForBuild = computed(() => {
      if (searchObj.meta.sqlMode) return { where: "", freeText: false };
      const raw = searchObj.data.query ?? "";
      const stream = searchObj.data.stream.selectedStream?.[0];
      const ctx = buildFilterContext(searchObj, store.state.zoConfig);
      const plan = stream ? planStreamsFilter(raw.trim(), [stream], ctx) : null;
      if (!stream || !plan) return { where: raw, freeText: false };
      if (isHeldPlan(plan)) return { where: "", freeText: true, held: true };
      if (plan.kind !== "freeText") {
        return { where: plan.filter, freeText: plan.filter !== raw.trim() };
      }
      const target = ctx.targets[stream];
      return {
        where: target ? (renderPlan(plan, target, ctx.knownFields) ?? "") : "",
        freeText: true,
      };
    });

    const onConfigureFreeTextStream = (stream: string) => {
      router.push(`/streams?dialog=${stream}`);
    };

    const noFtsPanelStreams = computed(() =>
      searchObj.data.freeTextBlocked ? noFtsStreams(searchObj, store.state.zoConfig) : [],
    );

    const noFtsRecoverySchemas = computed(() =>
      noFtsRecoveryStreams(
        searchObj,
        searchObj.data.freeTextBlocked?.streams ?? searchObj.data.freeTextExcluded ?? [],
        store.state.zoConfig,
      ),
    );
    const noFtsRecoveryTerm = computed(() => recoveryTerm(searchObj, store.state.zoConfig));
    const onNoFtsClearRun = () => runRecoveryFilter("");
    const onNoFtsFieldSearch = async (values: NoFtsFieldSubmission) => {
      const predicate = fieldSearchPredicate(values, noFtsRecoverySchemas.value);
      if (!predicate || predicate !== values.predicate) return;
      searchObj.data.stream.selectedStream = [values.stream];
      searchObj.data.query = predicate;
      searchObj.data.editorValue = predicate;
      await extractFields();
      runRecoveryFilter(predicate);
    };

    const recoveryCards = computed(() =>
      searchObj.data.errorMsg !== ""
        ? recoveryCardsFor(searchObj, store.state.zoConfig)
        : { runSuggestion: null, freeTextCandidate: null },
    );

    const runRecoveryFilter = (text: string) => {
      searchObj.data.query = text;
      searchObj.data.editorValue = text;
      searchBarRef.value?.updateQuery?.();
      searchBarRef.value?.handleRunQueryFn?.();
    };

    const onSearchText = (text: string) => {
      runRecoveryFilter(searchTextReplacement(text, searchObj, store.state.zoConfig));
    };

    const onRunSuggestion = (suggestion: string) => {
      runRecoveryFilter(suggestion);
    };

    function removeFieldByName(data, fieldName) {
      return data.filter((item: any) => {
        if (item.expr) {
          if (
            (item.expr.type === "column_ref" &&
              (item.expr?.column?.expr?.value === fieldName ||
                (typeof item.expr.column === "string" &&
                  item.expr.column.replace(/['"`]/g, "") === fieldName))) ||
            (item.expr.type === "aggr_func" && item.expr?.args?.expr?.column?.value === fieldName)
          ) {
            return false;
          }
        }
        return true;
      });
    }

    const setInterestingFieldInSQLQuery = (field: any, isFieldExistInSQL: boolean) => {
      //implement setQuery function using node-sql-parser
      //isFieldExistInSQL is used to check if the field is already present in the query or not.
      let parsedSQL = fnParsedSQL();
      parsedSQL = processInterestingFiledInSQLQuery(parsedSQL, field, isFieldExistInSQL);

      // Modify the query based on stream name
      const newQuery = fnUnparsedSQL(parsedSQL).replace(/`/g, '"');

      if (newQuery) {
        searchObj.data.query = newQuery;
        searchObj.data.editorValue = newQuery;
        searchBarRef.value.updateQuery();
      }
    };

    const fieldSource = useLogsFieldSource({
      onInterestingFieldChange: (field, isFieldExistInSQL) =>
        setInterestingFieldInSQLQuery(field, isFieldExistInSQL),
    });

    // Open fields are never refetched by a run; each one whose counts predate a successful run offers its own refresh.
    const gridRuns = followGridRuns(fieldSource, autoRun.onRunSettled);
    onBeforeUnmount(gridRuns.stop);
    // A cancelled run never settles, yet the rows it brought are the results on screen.
    watch(
      () => searchObj.meta.runCancelled?.logs === true,
      (cancelled) => {
        if (!cancelled) return;
        const partial = searchObj.meta.runOutcome?.logs === "partial";
        gridRuns.cancelled(partial && !!searchObj.data.queryResults?.hits?.length);
      },
    );

    // A hidden panel shows no values, so its open lists close and their fetches stop.
    watch(
      () => (isMobile.value ? mobileFieldsOpen.value : searchObj.meta.showFields),
      (visible) => {
        if (!visible) fieldSource.closeAllValues();
      },
    );

    const processInterestingFiledInSQLQuery = (parsedSQL, field, isFieldExistInSQL) => {
      let fieldTable = null;
      if (parsedSQL) {
        if (isFieldExistInSQL) {
          // Remove the field from the query
          if (parsedSQL.columns && parsedSQL.columns.length > 0) {
            let filteredData = removeFieldByName(parsedSQL.columns, field.name);

            const index = searchObj.data.stream.interestingFieldList.indexOf(field.name);
            if (index > -1) {
              searchObj.data.stream.interestingFieldList.splice(index, 1);
            }
            parsedSQL.columns = filteredData;
            removeFieldFromGroupBy(parsedSQL, field.name);
          }
        } else {
          if (searchObj.data.stream.selectedStream.length > 1) {
            if (parsedSQL && parsedSQL?.from?.length > 1) {
              fieldTable = parsedSQL.from[0].as || parsedSQL.from[0].table;
            }
          }
          // Add the field in the query
          if (parsedSQL.columns && parsedSQL?.columns?.length > 0) {
            // Iterate and remove the * from the query
            parsedSQL.columns = removeFieldByName(parsedSQL?.columns, "*");
          }

          // check is required for union query where both streams interesting fields goes into single array
          // but it should be added if field exist in the strem schema
          searchObj.data.streamResults.list.forEach((stream) => {
            if (stream.name === parsedSQL?.from?.[0]?.table) {
              stream.schema.forEach((stream_field) => {
                if (field.name === stream_field.name) {
                  const expr = {
                    type: "column_ref",
                    table: fieldTable,
                    column: buildColumnIdentifierAst(field.name),
                  };
                  if (!isFieldSelected(parsedSQL.columns, field.name)) {
                    parsedSQL.columns.push({ expr, type: "expr" });
                  }
                  addFieldToGroupBy(parsedSQL, expr, field.name);
                }
              });
            }
          });
        }

        // Add '*' if no columns are left
        if (parsedSQL.columns && parsedSQL.columns.length === 0) {
          parsedSQL.columns.push({
            expr: {
              type: "column_ref",
              table: fieldTable,
              column: "*",
            },
            type: "expr",
          });
        }
      }

      // Recursively process _next if it exists
      if (parsedSQL._next) {
        parsedSQL._next = processInterestingFiledInSQLQuery(
          parsedSQL._next,
          field,
          isFieldExistInSQL,
        );
      }

      return parsedSQL;
    };

    const handleQuickModeChange = () => {
      if (searchObj.meta.quickMode == true) {
        // Guarded: pruning before the fields load would wipe the user's interesting fields.
        if (searchObj.data.stream.selectedStreamFields?.length > 0) {
          pruneInterestingFields(
            searchObj.data.stream.interestingFieldList,
            searchObj.data.stream.selectedStreamFields,
          );
        }
        if (searchObj.meta.sqlMode == true) {
          const rows = searchObj.data.stream.selectedStreamFields;
          const interesting = searchObj.data.stream.interestingFieldList;
          // An arm that names a field its stream lacks fails the whole UNION, so each arm gets its own list.
          const fieldList =
            searchObj.data.stream.selectedStream.length > 1
              ? (stream: string) => armSelectList(interesting, fieldNamesOfStream(rows, stream))
              : interesting.map((field: string) => quoteSqlIdentifierIfNeeded(field)).join(",") ||
                "*";
          searchObj.data.query = replaceSelectFieldList(searchObj.data.query, fieldList);
          setQuery(searchObj.meta.quickMode);
        }
      }
    };

    //validate the data
    const isValid = (onlyChart = false, isFieldsValidationRequired = true) => {
      const errors = visualizeErrorData.errors;
      errors.splice(0);
      const dashboardData = dashboardPanelData;

      // check if name of panel is there
      if (!onlyChart) {
        if (dashboardData.data.title == null || dashboardData.data.title.trim() == "") {
          errors.push(t("logs.index.nameOfPanelRequired"));
        }
      }

      // will push errors in errors array
      validatePanel(errors, isFieldsValidationRequired);

      if (errors.length) {
        showErrorNotification(t("logs.index.errorsFixAndTryAgain"));
        return false;
      }
      return true;
    };

    const searchResponseForVisualization = ref({});

    const shouldUseHistogramQuery = ref(false);
    const shouldRefreshWithoutCache = ref(false);
    // Store the histogram query so it persists even after searchResponse is cleared
    const storedHistogramQuery = ref("");

    watch(
      () => searchObj.data.stream.selectedStream,
      (streams: string[]) => {
        if (store.state.zoConfig?.auto_query_enabled && Array.isArray(streams) && streams.length) {
          saveLogsSelectedStreams(
            store.state.selectedOrganization.identifier,
            searchObj.data.stream.streamType,
            streams,
          );
        }
      },
      { deep: true },
    );

    // Watch for histogram query in search results and store it immediately
    // This ensures the histogram query is saved before queryResults might be reset
    watch(
      () => searchObj.data.queryResults?.converted_histogram_query,
      (newHistogramQuery) => {
        if (newHistogramQuery) {
          storedHistogramQuery.value = newHistogramQuery;
        }
      },
      { immediate: true },
    );

    // Flag to prevent unnecessary chart type changes during URL restoration
    const isRestoringFromUrl = ref(false);

    // Flag to track if this is the first time switching to visualization mode
    const isFirstVisualizationToggle = ref(true);

    // Flag to track if this is the first time switching to build mode
    // Used to restore chart type from URL only on first toggle (for shared links)
    const isFirstBuildToggle = ref(true);

    // On page load with the Timechart tab in the URL, handleBeforeMount() sets
    // the visualize toggle, which fires the toggle watcher before setupLogsTab()
    // has restored the stream and extracted fields. That early fire would build
    // a stale `select *` and show a spurious error. setupLogsTab() owns the
    // page-load restoration (it calls handleVisualizeTab() once fields are
    // ready), so the watcher skips its work exactly once on that initial fire.
    const isInitialVisualizeRestore = ref(false);

    // Chart types the logs Timechart supports restoring from a shared URL
    const validLogsChartTypes = ["area", "bar", "h-bar", "line", "scatter", "table"];

    // Shared setup for entering visualize (Timechart) mode. Used by the
    // logsVisualizeToggle watcher (manual toggle) and by setupLogsTab on
    // page load, so both entry paths behave identically.
    function prepareVisualizeMode() {
      // Enable quick mode automatically when switching to visualization if:
      // 1. SQL mode is disabled OR
      // 2. Query is "SELECT * FROM some_stream" (simple select all query)
      // 3. Default quick mode config is true
      const shouldEnableQuickMode =
        !searchObj.meta.sqlMode || isSimpleSelectAllQuery(searchObj.data.query);

      const isQuickModeDisabled = !searchObj.meta.quickMode;
      const isQuickModeConfigEnabled = store.state.zoConfig.quick_mode_enabled === true;

      if (shouldEnableQuickMode && isQuickModeDisabled && isQuickModeConfigEnabled) {
        searchObj.meta.quickMode = true;
        handleQuickModeChange();
      }

      // close field list and splitter
      dashboardPanelData.layout.splitter = 0;
      dashboardPanelData.layout.showFieldList = false;

      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].customQuery =
        true;

      // Copy VRL function query if present
      if (searchObj.data.tempFunctionContent && searchObj.data.transformType === "function") {
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].vrlFunctionQuery = searchObj.data.tempFunctionContent;
      } else {
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].vrlFunctionQuery = "";
      }
    }

    // Restore the chart type and panel config saved in the URL
    // (visualization_data) when the page loads directly on the Timechart tab.
    // The visualize toggle watcher normally does this, but on page load it
    // bails out before restoring because it fires ahead of URL/stream
    // restoration.
    function restoreVisualizationFromUrlOnLoad() {
      const visualizationDataParam = router.currentRoute.value.query.visualization_data;
      if (!visualizationDataParam || typeof visualizationDataParam !== "string") {
        return;
      }

      let restoredData = null;
      try {
        restoredData = decodeVisualizationConfig(visualizationDataParam);
      } catch (error) {
        console.warn("Failed to restore visualization config from URL:", error);
        return;
      }
      if (!restoredData || typeof restoredData !== "object") return;

      if (
        isFirstVisualizationToggle.value &&
        restoredData.type &&
        typeof restoredData.type === "string" &&
        validLogsChartTypes.includes(restoredData.type)
      ) {
        dashboardPanelData.data.type = restoredData.type;
      }

      if (restoredData.config && typeof restoredData.config === "object") {
        dashboardPanelData.data.config = {
          ...dashboardPanelData.data.config,
          connect_nulls: true,
          ...restoredData.config,
        };
      }

      // The URL restore counts as the first-toggle restoration.
      isFirstVisualizationToggle.value = false;
    }

    // The effective SQL that visualization runs for the current logs query.
    // In SQL mode this is the raw user query; otherwise buildSearch() resolves
    // the field list (quick mode fields, or `*` when quick mode is off).
    const getEffectiveVisualizeQuery = (): string => {
      if (searchObj.meta.sqlMode) {
        return searchObj.data.query ?? "";
      }
      return buildSearch()?.query?.sql ?? "";
    };

    // Table charts render the raw query columns, so a bare `SELECT *` is not a
    // meaningful table visualization. Histogram-based charts (line/bar/area/
    // scatter) ignore the SELECT columns and render it as a histogram, so this
    // only blocks the table chart. Quick mode yields `SELECT <fields>` (not
    // select-all), so tables render normally there.
    const isSelectStarForTable = (): boolean =>
      store.state.zoConfig.quick_mode_enabled === true &&
      isSimpleSelectAllQuery(getEffectiveVisualizeQuery());

    // The query as typed before the chart builder rewrote it, and the SQL the builder first made from it.
    let typedBeforeBuild: {
      query: string;
      sqlMode: boolean;
      state: "opening" | "initialized" | "generated";
      generated?: string;
    } | null = null;

    // Runs before the builder mounts and reads the query. An edited chart keeps the query it wrote.
    watch(
      () => searchObj.meta.logsVisualizeToggle,
      (mode, previous) => {
        if (mode === "build") {
          const { data, meta } = searchObj;
          typedBeforeBuild = data.query?.trim()
            ? { query: data.query, sqlMode: meta.sqlMode, state: "opening" }
            : null;
          return;
        }
        const typed = typedBeforeBuild;
        typedBeforeBuild = null;
        if (previous !== "build" || !typed || typed.sqlMode !== searchObj.meta.sqlMode) return;
        if (typed.state === "generated" && searchObj.data.query === typed.generated) {
          searchObj.data.query = typed.query;
          searchObj.data.editorValue = typed.query;
          // The chart's run left its SQL in the URL, which a reload would bring back.
          void updateUrlQueryParams(null, null, "replace");
        }
      },
    );

    watch(
      () => [searchObj?.meta?.logsVisualizeToggle],
      async () => {
        let togglePanelRun: number | null = null;
        try {
          if (searchObj.meta.logsVisualizeToggle !== "visualize") autoRun.cancelUnstartedPanelRun();
          // Reset buildModeQueryEditorDisabled when not in build mode
          if (searchObj.meta.logsVisualizeToggle !== "build") {
            searchObj.meta.buildModeQueryEditorDisabled = false;
          }

          // Set loading flag for build mode with SQL mode ON to prevent flicker between initialization and chart API call
          // This will be cleared when trace IDs arrive (via watcher) or when unmounting
          // When SQL mode is OFF, build page handles its own loading state
          if (searchObj.meta.logsVisualizeToggle === "build" && searchObj.meta.sqlMode) {
            // If query is empty, don't set loading flag - BuildQueryPage handles
            // empty query by using builder mode with the selected stream
            if (searchObj.data.query?.trim()) {
              variablesAndPanelsDataLoadingState.fieldsExtractionLoading = true;
            }
          }

          if (searchObj.meta.logsVisualizeToggle == "visualize") {
            // Skip the initial page-load fire (see isInitialVisualizeRestore).
            // setupLogsTab() restores the stream, extracts fields, and then runs
            // the visualization via handleVisualizeTab(). Running here too would
            // race that flow with stale/empty fields and build a spurious
            // `select *` (which shows the "not supported" error). Genuine user
            // toggles after mount have the flag unset and fall through normally.
            if (isInitialVisualizeRestore.value) {
              isInitialVisualizeRestore.value = false;
              return;
            }

            // Defensive: no stream selected yet — nothing to visualize.
            if (!searchObj.data.stream.selectedStream?.length) {
              return;
            }

            prepareVisualizeMode();

            // Store current config and chart type to preserve them during rebuild
            const queryParams = router.currentRoute.value.query;
            let preservedConfig = null;
            let shouldAutoSelectChartType = true;
            // Try to restore config from URL first, then fall back to saved state
            const visualizationDataParam = queryParams.visualization_data;
            let restoredData = null;

            if (visualizationDataParam && typeof visualizationDataParam === "string") {
              try {
                restoredData = decodeVisualizationConfig(visualizationDataParam);
              } catch (error) {
                console.warn("Failed to restore visualization config from URL:", error);
              }
            }

            // Fallback: use saved visualization config from store (preserved across navigation)
            if (!restoredData && searchObj.meta.savedVisualizationConfig) {
              restoredData = searchObj.meta.savedVisualizationConfig;
              searchObj.meta.savedVisualizationConfig = null;
            }

            if (restoredData && typeof restoredData === "object") {
              // Always restore config on every toggle
              if (restoredData.config && typeof restoredData.config === "object") {
                preservedConfig = { ...restoredData.config };
              }

              // Only check for chart type on first visualization toggle
              if (
                isFirstVisualizationToggle.value &&
                restoredData.type &&
                typeof restoredData.type === "string"
              ) {
                if (validLogsChartTypes.includes(restoredData.type)) {
                  // Valid chart type found - set it and disable auto-selection
                  dashboardPanelData.data.type = restoredData.type;
                  shouldAutoSelectChartType = false;
                }
              }
            }

            // Mark that we've processed the first toggle
            if (isFirstVisualizationToggle.value) {
              isFirstVisualizationToggle.value = false;
            }

            if (pendingVisualizeChartType) {
              dashboardPanelData.data.type = pendingVisualizeChartType;
              shouldAutoSelectChartType = false;
              pendingVisualizeChartType = null;
            }

            // Ensure stream fields are loaded before building the query.
            // On page reload, loadVisualizeData() runs async and may not have
            // finished populating interestingFieldList yet. Without fields,
            // buildSearch() produces SELECT * which is invalid for visualization.
            if (
              shouldReloadStreamFieldsForVisualize({
                selectedStream: searchObj.data.stream.selectedStream,
                selectedStreamFields: searchObj.data.stream.selectedStreamFields,
                interestingFieldList: searchObj.data.stream.interestingFieldList,
                quickMode: searchObj.meta.quickMode,
              })
            ) {
              await getStreamList();
              await extractFields();
            }

            let logsPageQuery = "";

            // Everytime, build the query inrespective of sqlMode
            const queryBuild = buildSearch();
            logsPageQuery = queryBuild?.query?.sql ?? "";

            // NOTE: `SELECT *` is intentionally allowed for histogram-based charts
            // (line/bar/area/scatter). They render histogram(_timestamp), count(*),
            // which ignores the query's SELECT columns, so `SELECT *` (produced when
            // quick mode is off or in SQL mode) is a valid input. The table chart is
            // the exception — it renders the raw query columns — and is guarded below
            // once the chart type is finalized.

            // Use conditional auto-selection based on first toggle and URL chart type
            isRestoringFromUrl.value = true;
            shouldUseHistogramQuery.value =
              await extractVisualizationFields(shouldAutoSelectChartType);

            // if not able to parse query, do not do anything
            if (shouldUseHistogramQuery.value === null) {
              return;
            }

            // Force table chart if VRL functions are present
            if (
              searchObj.data.tempFunctionContent &&
              searchObj.data.transformType === "function" &&
              shouldAutoSelectChartType
            ) {
              dashboardPanelData.data.type = "table";
              // Enable dynamic columns for VRL table charts
              dashboardPanelData.data.config.table_dynamic_columns = true;
            }

            // Clear VRL if chart type is not table (VRL only supported for table in visualization)
            if (
              dashboardPanelData.data.type !== "table" &&
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                .vrlFunctionQuery
            ) {
              dashboardPanelData.data.queries[
                dashboardPanelData.layout.currentQueryIndex
              ].vrlFunctionQuery = "";
            }

            // Recalculate shouldUseHistogramQuery after chart type is finalized
            // Table charts should not use histogram query
            if (dashboardPanelData.data.type === "table") {
              shouldUseHistogramQuery.value = false;
            }

            // On entry/reload, if the finalized chart type is a table with a
            // bare `SELECT *`, surface the error (the table renders raw columns).
            if (dashboardPanelData.data.type === "table" && isSelectStarForTable()) {
              showErrorNotification(t("logs.index.selectStarNotSupportedForVisualization"));
              return;
            }

            // Only reuse cached search results if the current query matches
            // the query that produced those results. When the user modifies
            // the query in Build/Patterns mode and switches to Visualize,
            // stale results would cause a blank or incorrect chart.
            const lastRunSql = searchObj.data.customDownloadQueryObj?.query?.sql;
            const currentSql = logsPageQuery;
            const normalizeSQL = (sql: any) => {
              if (!sql) return "";
              const s = Array.isArray(sql) ? sql.join(";") : String(sql);
              return s.replace(/\s+/g, " ").trim().toLowerCase();
            };
            const queryMatchesResults =
              !!lastRunSql &&
              normalizeSQL(currentSql) === normalizeSQL(lastRunSql) &&
              autoRun.executedTimeMatches();

            // Only reuse cached search results when the current query
            // matches the query that produced them. When they differ (e.g.
            // query was edited in Build mode), leave searchResponseForVisualization
            // empty so the chart component makes a fresh API call.
            if (queryMatchesResults) {
              // set logs page data to searchResponseForVisualization
              if (shouldUseHistogramQuery.value === true) {
                // only do it if is_histogram_eligible is true on logs page
                // and showHistogram is true on logs page
                if (
                  searchObj?.data?.queryResults?.is_histogram_eligible === true &&
                  searchObj?.meta?.showHistogram === true
                ) {
                  // replace hits with histogram query data
                  // Override time_offset with the full query time range so that
                  // fillMissingValues uses the correct start time. The main search
                  // time_offset only covers the current page (last N rows), which
                  // would cause the chart to display partial data.
                  searchResponseForVisualization.value = {
                    ...searchObj.data.queryResults,
                    hits: searchObj.data.queryResults.aggs,
                    histogram_interval:
                      searchObj?.data?.queryResults?.visualization_histogram_interval,
                    time_offset: {
                      start_time: searchObj?.data?.customDownloadQueryObj?.query?.start_time,
                      end_time: searchObj?.data?.customDownloadQueryObj?.query?.end_time,
                    },
                  };

                  // assign converted_histogram_query to dashboardPanelData
                  if (searchObj.data.queryResults.converted_histogram_query) {
                    // Store the histogram query so it persists for "Add to Dashboard"
                    storedHistogramQuery.value =
                      searchObj.data.queryResults.converted_histogram_query;

                    dashboardPanelData.data.queries[
                      dashboardPanelData.layout.currentQueryIndex
                    ].query = searchObj.data.queryResults.converted_histogram_query;

                    // assign to visualizeChartData as well
                    visualizeChartData.value.queries[0].query =
                      dashboardPanelData.data.queries[0].query;
                    visualizeChartData.value.queries[0].vrlFunctionQuery =
                      dashboardPanelData.data.queries[0].vrlFunctionQuery;
                  }
                }
              } else if (
                searchObj.data.queryResults?.hits?.length > 0 ||
                searchObj.data.queryResults?.filteredHit?.length > 0
              ) {
                searchResponseForVisualization.value = {
                  ...searchObj.data.queryResults,
                  histogram_interval:
                    searchObj?.data?.queryResults?.visualization_histogram_interval,
                };

                // if hits is empty and filteredHit is present, then set hits to filteredHit
                if (
                  searchResponseForVisualization?.value?.hits?.length === 0 &&
                  searchResponseForVisualization?.value?.filteredHit
                ) {
                  searchResponseForVisualization.value.hits =
                    searchResponseForVisualization?.value?.filteredHit ?? [];
                }
              }
            }

            // reset old rendered chart
            visualizeChartData.value = {};

            // Use customDownloadQueryObj time only when reusing cached results
            // (the time must match the data). Otherwise use the user's current
            // datetime selection — e.g. when navigating back to the page the
            // user may have selected a different time range on the visualize tab
            // than the last logs query used.
            const hasReusableData = searchResponseForVisualization.value?.hits?.length > 0;

            if (
              hasReusableData &&
              searchObj?.data?.customDownloadQueryObj?.query?.start_time &&
              searchObj?.data?.customDownloadQueryObj?.query?.end_time
            ) {
              dashboardPanelData.meta.dateTime = {
                start_time: new Date(searchObj.data.customDownloadQueryObj.query.start_time),
                end_time: new Date(searchObj.data.customDownloadQueryObj.query.end_time),
              };
            } else {
              // set date time
              const dateTime =
                searchObj.data.datetime.type === "relative"
                  ? getConsumableRelativeTime(searchObj.data.datetime.relativeTimePeriod)
                  : cloneDeep(searchObj.data.datetime);

              dashboardPanelData.meta.dateTime = {
                start_time: new Date(dateTime.startTime),
                end_time: new Date(dateTime.endTime),
              };
            }

            // by default enable connect nulls to true for visualization
            // will overwrite if preservedConfig has connect_nulls config
            dashboardPanelData.data.config.connect_nulls = true;

            // Always restore preserved config after field extraction
            if (preservedConfig) {
              dashboardPanelData.data.config = {
                ...dashboardPanelData.data.config,
                ...preservedConfig,
              };
            }

            // Enable dynamic columns for VRL table charts (after preservedConfig to ensure it's set)
            if (
              searchObj.data.tempFunctionContent &&
              searchObj.data.transformType === "function" &&
              dashboardPanelData.data.type === "table"
            ) {
              dashboardPanelData.data.config.table_dynamic_columns = true;
            }

            // A chart load outside a panel run never reports an executed run, so the URL keeps the last shown query.
            togglePanelRun = autoRun.openToggleChartRun(hasReusableData, () =>
              searchBarRef.value?.cancelVisualizeQueries?.(),
            );
            autoRun.notePanelScopeApplied();
            // run query
            await copyDashboardDataToVisualize(togglePanelRun);
            if (togglePanelRun === null && hasReusableData) autoRun.noteReusedPanelResult();

            // Clear the restoration flag after all operations are complete
            await nextTick();
            isRestoringFromUrl.value = false;

            // Only clear fieldsExtractionLoading if we have data to reuse (no API call needed)
            // If searchResponseForVisualization has hits, data will be reused and no API call
            // If empty, API call will happen and trace IDs watcher will clear the flag
            const hasDataToReuse = searchResponseForVisualization.value?.hits?.length > 0;
            if (hasDataToReuse) {
              variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
            }

            // emit resize event
            // this will rerender/call resize method of already rendered chart to resize
            window.dispatchEvent(new Event("resize"));

            // Sync visualization data to URL parameters when chart type changes
            if (searchObj.meta.logsVisualizeToggle === "visualize") {
              patchUrlViewState(dashboardPanelData);
            }
          } else {
            // reset dashboard panel data as we will rebuild when user came back to visualize
            // this fixes blank chart issue when user came back to visualize
            resetDashboardPanelData();
          }
        } catch (err: any) {
          if (togglePanelRun !== null && autoRun.hasPanelRun(togglePanelRun))
            autoRun.endPanelRun(false);
          // this will clear dummy trace id
          cancelFieldExtraction();

          if (err.name === "AbortError") {
            return;
          }

          // show error notification
          showErrorNotification(err.message ?? t("logs.index.errorUpdatingVisualization"));
          return;
        }
      },
    );

    // Create debounced function for visualization updates
    const updateVisualization = async (autoSelectChartType: boolean = true) => {
      if (searchObj?.meta?.logsVisualizeToggle == "visualize") {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].customQuery =
          true;

        // Update VRL function query if present
        // VRL is only supported for table chart type in visualization
        if (
          searchObj.data.tempFunctionContent &&
          searchObj.data.transformType === "function" &&
          dashboardPanelData.data.type === "table"
        ) {
          dashboardPanelData.data.queries[
            dashboardPanelData.layout.currentQueryIndex
          ].vrlFunctionQuery = searchObj.data.tempFunctionContent;
        } else {
          dashboardPanelData.data.queries[
            dashboardPanelData.layout.currentQueryIndex
          ].vrlFunctionQuery = "";
        }

        // reset old rendered chart
        visualizeChartData.value = {};

        shouldUseHistogramQuery.value = await extractVisualizationFields(autoSelectChartType);

        // if not able to parse query, do not do anything
        if (shouldUseHistogramQuery.value === null) {
          return false;
        }

        // Enable dynamic columns for VRL table charts
        if (
          searchObj.data.tempFunctionContent &&
          searchObj.data.transformType === "function" &&
          dashboardPanelData.data.type === "table"
        ) {
          dashboardPanelData.data.config.table_dynamic_columns = true;
        }

        // emit resize event
        // this will rerender/call resize method of already rendered chart to resize
        window.dispatchEvent(new Event("resize"));

        return true;
      }
    };

    watch(
      () => dashboardPanelData.data.type,
      async (newType, oldType) => {
        // Skip processing if we're currently restoring from URL
        if (isRestoringFromUrl.value) {
          return;
        }

        // A table chart renders the raw query columns, so a bare `SELECT *`
        // (quick mode off / SQL mode) is not a meaningful table visualization.
        // Histogram-based charts ignore the SELECT columns, so this only blocks
        // the table chart. Surface the error and revert to the previous chart
        // type so the raw-`SELECT *` data is never shown.
        if (newType === "table" && isSelectStarForTable()) {
          showErrorNotification(t("logs.index.selectStarNotSupportedForVisualization"));
          if (oldType && oldType !== "table") {
            dashboardPanelData.data.type = oldType;
          }
          return;
        }

        const currentQuery =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query;

        // reset searchResponseForVisualization
        searchResponseForVisualization.value = {};

        // update visualization
        await updateVisualization(false);

        // check if query is assigned and not empty
        // this prevents hard refresh early validation before query is assigned
        if (currentQuery && currentQuery.trim() !== "") {
          isValid(true, true);
        }

        // Sync visualization data to URL parameters when chart type changes
        if (searchObj.meta.logsVisualizeToggle === "visualize") {
          patchUrlViewState(dashboardPanelData);
        }
      },
    );

    // Watch for build page chart type changes to sync URL params
    watch(
      () => buildDashboardPanelData.data.type,
      () => {
        // Sync build data to URL parameters when chart type changes
        if (searchObj.meta.logsVisualizeToggle === "build") {
          patchUrlViewState(null, buildDashboardPanelData);
        }
      },
    );

    // Watch for build page config changes to sync URL params
    watch(
      () => buildDashboardPanelData.data.config,
      () => {
        if (searchObj.meta.logsVisualizeToggle === "build") {
          patchUrlViewState(null, buildDashboardPanelData);
        }
      },
      { deep: true },
    );

    // Watch for SQL mode changes while in build mode.
    // When SQL mode is toggled, re-sync the search bar query:
    //   ON  → show the builder's full generated SQL
    //   OFF → show only the WHERE clause (filter text)
    watch(
      () => searchObj.meta.sqlMode,
      async () => {
        if (searchObj.meta.logsVisualizeToggle !== "build") return;

        const generatedQuery = buildDashboardPanelData.data.queries?.[0]?.query || "";
        await onBuildQueryGenerated(generatedQuery);
      },
    );

    watch(
      () => splitterModel.value,
      () => {
        // rerender chart
        window.dispatchEvent(new Event("resize"));
      },
    );

    // Pixels the filter builder has grown past one line; null while the text editor is shown.
    const filterBuilderGrowth = ref<number | null>(null);
    let autoSplitterHeight = 0;

    // Auto-expand the splitter when either editor has >2 lines or the filter builder wraps; never overrides a larger user-set value.
    watch(
      [
        () => searchObj.data.editorValue,
        () => searchObj.data.tempFunctionContent,
        isMobile,
        filterBuilderGrowth,
      ],
      ([queryValue, fnValue, mobile, growth]) => {
        const queryLines = (queryValue || "").split("\n").length;
        const fnLines = (fnValue || "").split("\n").length;
        const hasMoreThanTwoLines = queryLines > 2 || fnLines > 2;
        const baseHeight = mobile ? 165 : 83;
        const expandedHeight = mobile ? 205 : 130;
        const target =
          growth === null
            ? hasMoreThanTwoLines
              ? expandedHeight
              : baseHeight
            : Math.max(baseHeight + growth, fnLines > 2 ? expandedHeight : baseHeight);

        if (
          splitterModel.value < target ||
          splitterModel.value <= Math.max(expandedHeight, autoSplitterHeight)
        ) {
          splitterModel.value = target;
        }
        autoSplitterHeight = target;
      },
      { immediate: true },
    );

    // Auto-apply config changes that don't require API calls (similar to dashboard)
    const debouncedUpdateChartConfig = debounce(async (newVal) => {
      if (searchObj.meta.logsVisualizeToggle === "visualize") {
        let configNeedsApiCall = checkIfConfigChangeRequiredApiCallOrNot(
          visualizeChartData.value,
          newVal,
        );

        if (!configNeedsApiCall) {
          await copyDashboardDataToVisualize();
          window.dispatchEvent(new Event("resize"));
        }
      }
    }, 1000);

    watch(() => dashboardPanelData.data, debouncedUpdateChartConfig, {
      deep: true,
    });
    // The panel data is shared with the next logs page, so a queued copy must not land on it.
    onBeforeUnmount(() => debouncedUpdateChartConfig.cancel());

    // Sync searchObj.data.query to build page's dashboardPanelData when in custom query mode
    // This ensures edited queries are reflected in the panel schema immediately
    watch(
      () => searchObj.data.query,
      (newQuery) => {
        if (
          searchObj.meta.logsVisualizeToggle === "build" &&
          buildDashboardPanelData.data.queries[0]?.customQuery === true
        ) {
          buildDashboardPanelData.data.queries[
            buildDashboardPanelData.layout.currentQueryIndex
          ].query = newQuery;
        }
      },
    );

    watch(
      () => [
        searchObj.data.datetime.type,
        searchObj.data.datetime,
        searchObj.data.datetime.relativeTimePeriod,
      ],
      async () => {},
      { deep: true },
    );

    // Live mode: when auto_query_enabled is true in zoConfig, always sync from
    // localStorage so the module-level singleton reflects the user's preference
    // even after navigating between pages. Defaults to true when no preference
    // has been saved yet. zoConfig may not be populated yet at mount time;
    // watch for it to arrive.
    watch(
      () => store.state.zoConfig?.auto_query_enabled,
      (enabled) => {
        if (enabled) {
          const saved = localStorage.getItem("oo_toggle_auto_run");
          searchObj.meta.liveMode = saved === null ? true : saved === "true";
        }
      },
      { immediate: true },
    );

    // Watch AI chat state and adjust splitter to give more space when chat is open
    const originalSplitterValue = ref(searchObj.config.splitterModel);
    const { panelWidthRem: assistantPanelRem } = useAssistantPanelWidth();
    watch(
      () => assistantPanelRem.value > 0,
      (isEnabled) => {
        // Only adjust splitter if field list is shown
        if (searchObj.meta.showFields) {
          if (isEnabled) {
            // AI chat opened - save current value and set splitter to 25
            originalSplitterValue.value = searchObj.config.splitterModel;
            searchObj.config.splitterModel = 25;
          } else {
            // AI chat closed - restore original splitter value
            searchObj.config.splitterModel = originalSplitterValue.value;
          }
        }
      },
    );

    const handleRunQueryFn = async (clear_cache = false) => {
      const mode = searchObj.meta.logsVisualizeToggle;
      if (mode !== "visualize" && mode !== "patterns" && mode !== "build") return;
      searchObj.meta.clearCache = clear_cache;
      autoRun.engine.requestRun("run");
    };

    const executePanelRun = async (ctx: RunContext) => {
      autoRun.beginPanelRun(ctx.generation.id, () =>
        searchBarRef.value?.cancelVisualizeQueries?.(),
      );
      const launched = await runPanelQuery(!!searchObj.meta.clearCache, ctx.generation.id);
      if (!launched && autoRun.hasPanelRun(ctx.generation.id)) autoRun.endPanelRun(false);
    };

    const runPanelQuery = async (clear_cache = false, generationId?: number): Promise<boolean> => {
      if (searchObj.meta.logsVisualizeToggle == "visualize") {
        // Set the shouldRefreshWithoutCache flag
        shouldRefreshWithoutCache.value = clear_cache;
        // wait to extract fields if its ongoing; if promise rejects due to abort just return silently
        try {
          // Ensure stream fields are loaded before building the query.
          // On page reload, loadVisualizeData() runs async and may not have
          // finished populating interestingFieldList yet. Without fields,
          // buildSearch() produces SELECT * which is invalid for visualization.
          if (
            shouldReloadStreamFieldsForVisualize({
              selectedStream: searchObj.data.stream.selectedStream,
              selectedStreamFields: searchObj.data.stream.selectedStreamFields,
              interestingFieldList: searchObj.data.stream.interestingFieldList,
              quickMode: searchObj.meta.quickMode,
            })
          ) {
            await getStreamList();
            await extractFields();
          }

          // Build the query for its side effect (prunes interestingFieldList to
          // fields present in the stream). Histogram-based charts ignore the
          // SELECT columns (updateVisualization builds their histogram query),
          // so `SELECT *` is fine for them. The table chart renders the raw query
          // columns, so a bare `SELECT *` there is not a meaningful visualization.
          buildSearch();
          if (dashboardPanelData.data.type === "table" && isSelectStarForTable()) {
            showErrorNotification(t("logs.index.selectStarNotSupportedForVisualization"));
            return false;
          }

          const success = await updateVisualization(false);
          if (!success) {
            return false;
          }
        } catch (err: any) {
          // this will clear dummy trace id
          cancelFieldExtraction();

          // Extraction was cancelled, so do not proceed further
          // if its abort, then do not show any error notification
          if (err.name === "AbortError") {
            return false;
          }

          // show error notification
          showErrorNotification(err.message ?? t("logs.index.errorUpdatingVisualization"));
          return false;
        }

        const currentQuery =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query;

        // check if query is assigned and not empty
        // this prevents hard refresh early validation before query is assigned
        if (currentQuery && currentQuery.trim() !== "") {
          isValid(true, true);
        }

        // reset searchResponseForVisualization
        searchResponseForVisualization.value = {};

        // refresh the date time
        searchBarRef.value &&
          searchBarRef.value.dateTimeRef &&
          searchBarRef.value.dateTimeRef.refresh();

        // set logsVisualizeDirtyFlag to true
        searchObj.meta.logsVisualizeDirtyFlag = true;

        const dateTime =
          searchObj.data.datetime.type === "relative"
            ? getConsumableRelativeTime(searchObj.data.datetime.relativeTimePeriod)
            : cloneDeep(searchObj.data.datetime);

        dashboardPanelData.meta.dateTime = {
          start_time: new Date(dateTime.startTime),
          end_time: new Date(dateTime.endTime),
        };

        await copyDashboardDataToVisualize(generationId ?? null);

        // Sync visualization config to URL parameters
        patchUrlViewState(dashboardPanelData);
        return true;
      }

      if (searchObj.meta.logsVisualizeToggle == "build") {
        if (buildRunBlocked.value) return false;
        // Validate query before running - only block if in custom query mode with empty query.
        // In builder mode (non-custom), BuildQueryPage generates the query automatically.
        const isCustomQueryMode = buildDashboardPanelData.data.queries[0]?.customQuery === true;
        if (
          isCustomQueryMode &&
          !searchObj.data.query?.trim() &&
          !buildDashboardPanelData.data.queries[0]?.query?.trim()
        ) {
          showErrorNotification(t("logs.index.queryEmptySelectFieldsToBuild"));
          return false;
        }

        // Run query in build mode - same approach as visualization
        const dateTime =
          searchObj.data.datetime.type === "relative"
            ? getConsumableRelativeTime(searchObj.data.datetime.relativeTimePeriod)
            : cloneDeep(searchObj.data.datetime);

        // Set datetime in build page's dashboardPanelData (same as visualization)
        if (buildQueryPageRef.value?.dashboardPanelData) {
          buildQueryPageRef.value.dashboardPanelData.meta.dateTime = {
            start_time: new Date(dateTime.startTime),
            end_time: new Date(dateTime.endTime),
          };
        }

        // Trigger PanelEditor's runQuery
        const launched = await buildQueryPageRef.value?.runQuery(clear_cache, generationId);
        if (!launched) return false;

        // Sync build config to URL parameters
        patchUrlViewState(null, buildQueryPageRef.value?.dashboardPanelData);
        return true;
      }
      return false;
    };

    const handleChartApiError = (errorMessage: any) => {
      autoRun.markPanelFailed();
      const errorList = visualizeErrorData.errors;
      errorList.splice(0);
      errorList.push(errorMessage);
    };

    // Build Query Page handlers
    const onBuildApply = (query: string) => {
      typedBeforeBuild = null;
      // Apply the generated query from build page
      searchObj.data.query = query;
      searchObj.meta.logsVisualizeToggle = "logs";
      handleRunQueryFn();
    };

    const onBuildCancel = () => {
      // Cancel and return to logs view
      searchObj.meta.logsVisualizeToggle = "logs";
    };

    const isBuildFilterHeld = () =>
      !!(buildQueryPageRef.value as { freeTextNotice?: boolean } | null)?.freeTextNotice;

    const onBuildQueryGenerated = async (query: string) => {
      // Generated after the user left the tab, so it would overwrite the restored query.
      if (searchObj.meta.logsVisualizeToggle !== "build") return;
      // While the notice shows the builder has no SQL for the filter; "" would erase Search.
      if (isBuildFilterHeld()) return;
      if (searchObj.meta.sqlMode) {
        // SQL mode ON: sync the full generated SQL to the search bar
        searchObj.data.query = query;
        searchObj.data.editorValue = query;
      } else {
        // SQL mode OFF: extract only the WHERE clause and sync that
        // so the search bar stays in filter mode
        const whereClause = await extractWhereClause(query);
        if (searchObj.meta.logsVisualizeToggle !== "build") return;
        searchObj.data.query = whereClause;
        searchObj.data.editorValue = whereClause;
      }
      if (typedBeforeBuild?.state === "initialized") {
        typedBeforeBuild.generated = searchObj.data.query;
        typedBeforeBuild.state = "generated";
      }
    };

    const onCustomQueryModeChanged = (isCustomMode: boolean) => {
      // Disable query editor in build mode when customQuery is false (builder mode)
      // In builder mode, query is auto-generated from fields - user shouldn't edit directly
      searchObj.meta.buildModeQueryEditorDisabled = !isCustomMode;
      if (isCustomMode) seedCustomQueryFromHeldFilter();
    };

    // Builder -> Custom with a filter the builder could not chart: hand the user that filter as SQL.
    const seedCustomQueryFromHeldFilter = () => {
      const page = buildQueryPageRef.value as { incompleteFilterNotice?: boolean } | null;
      const panelQuery = buildDashboardPanelData.data.queries[0];
      const streams = searchObj.data.stream.selectedStream;
      if (!page?.incompleteFilterNotice || !panelQuery) return;
      if (searchObj.meta.sqlMode) {
        panelQuery.query = searchObj.data.query;
      } else if (streams.length === 1) {
        // The WHERE sits on its own line so a trailing `-- comment` cannot swallow GROUP BY.
        panelQuery.query =
          `SELECT histogram(_timestamp) as x_axis_1, count(_timestamp) as y_axis_1 ` +
          `FROM ${quoteIdent(streams[0])} WHERE ${searchObj.data.query}\n` +
          `GROUP BY x_axis_1 ORDER BY x_axis_1`;
      }
    };

    // Handle build mode toggle from SearchBar (updates panel schema's customQuery)
    const onBuildModeToggle = async (isCustomMode: boolean) => {
      // Update the panel schema's customQuery flag
      if (buildDashboardPanelData.data.queries[0]) {
        buildDashboardPanelData.data.queries[0].customQuery = isCustomMode;

        // Builder → Custom: show the generated SQL in the editor for editing
        if (isCustomMode) {
          if (isBuildFilterHeld()) return;
          const generatedQuery = buildDashboardPanelData.data.queries[0]?.query || "";
          if (searchObj.meta.sqlMode) {
            searchObj.data.query = generatedQuery;
            searchObj.data.editorValue = generatedQuery;
          } else {
            // SQL mode OFF: sync only the WHERE clause
            const whereClause = await extractWhereClause(generatedQuery);
            searchObj.data.query = whereClause;
            searchObj.data.editorValue = whereClause;
          }
          return;
        }

        // Custom → Builder: clear fields and query
        typedBeforeBuild = null;
        await nextTick();
        buildRemoveXYFilters();
        buildUpdateXYFieldsForCustomQueryMode();

        buildDashboardPanelData.data.queries[
          buildDashboardPanelData.layout.currentQueryIndex
        ].query = "";
        if (searchObj.meta.sqlMode) {
          searchObj.data.query = "";
          searchObj.data.editorValue = "";
        }
      }
    };

    const onBuildInitialized = () => {
      if (typedBeforeBuild?.state === "opening") typedBeforeBuild.state = "initialized";
      // Mark that we've processed the first build toggle
      // After this, chart type will always be auto-selected on tab switch
      if (isFirstBuildToggle.value) {
        isFirstBuildToggle.value = false;
      }

      // Clear fields extraction loading flag since build page has finished initialization
      // This prevents the cancel button from staying visible when no query is actually running
      variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
    };

    // Selected date time for BuildQueryPage
    const selectedDateTime = computed(() => {
      const dateTime =
        searchObj.data.datetime.type === "relative"
          ? getConsumableRelativeTime(searchObj.data.datetime.relativeTimePeriod)
          : cloneDeep(searchObj.data.datetime);

      return {
        start_time: new Date(dateTime.startTime),
        end_time: new Date(dateTime.endTime),
        valueType: searchObj.data.datetime.type,
        relativeTimePeriod: searchObj.data.datetime.relativeTimePeriod,
      };
    });

    // [START] cancel running queries

    //reactive object for loading state of variablesData and panels
    const variablesAndPanelsDataLoadingState = reactive({
      variablesData: {},
      panels: {},
      searchRequestTraceIds: {},
      fieldsExtractionLoading: false, // track custom field extraction progress
    });

    // -------------------------------------------------------------
    // Debounce helpers for field-extraction (50 ms)
    // -------------------------------------------------------------
    const FIELD_EXTRACTION_DEBOUNCE_TIME = 50;
    let fieldsExtractionAbortController: AbortController | null = null;

    /**
     * Waits for `FIELD_EXTRACTION_DEBOUNCE_TIME` ms unless the provided
     * `signal` is aborted – mirrors the debounce utility in
     * `usePanelDataLoader.ts`.
     */
    const waitForFieldExtractionTimeout = (signal: AbortSignal) => {
      return new Promise<void>((resolve, reject) => {
        const timeoutId = setTimeout(resolve, FIELD_EXTRACTION_DEBOUNCE_TIME);

        signal.addEventListener("abort", () => {
          clearTimeout(timeoutId);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const detectHistogramBreakdownField = (): string | null => {
      const selectedStreamFields = (searchObj.data.stream?.selectedStreamFields ?? []) as Array<{
        name?: string | null;
      }>;
      const fieldNameMap = new Map<string, string>();

      selectedStreamFields.forEach((field) => {
        const fieldName = field.name?.toLowerCase();
        if (fieldName && !fieldNameMap.has(fieldName)) {
          fieldNameMap.set(fieldName, field.name ?? fieldName);
        }
      });

      // Keep this order aligned with backend histogram breakdown detection in
      // `src/service/search/sql/histogram.rs`.
      const prioritizedFields = ["severity", "log_level", "level", "status"];
      for (const fieldName of prioritizedFields) {
        if (fieldNameMap.has(fieldName)) {
          return fieldNameMap.get(fieldName) ?? null;
        }
      }

      return null;
    };

    // Helper function to copy dashboardPanelData while preserving stream info
    const copyDashboardDataToVisualize = async (panelRunId: number | null = null) => {
      // Extract and assign stream info BEFORE copying
      const currentQueryIndex = dashboardPanelData.layout.currentQueryIndex;
      const currentQuery = dashboardPanelData.data.queries[currentQueryIndex];

      if (currentQuery) {
        // Try to extract stream from the query if it exists
        let streamName = currentQuery.fields.stream;
        if (currentQuery.query) {
          const extractedStream = await getStreamFromQuery(currentQuery.query);
          if (extractedStream) {
            streamName = extractedStream;
          }
        }

        // Assign stream info to dashboardPanelData before copying
        dashboardPanelData.data.queries[currentQueryIndex].fields.stream = streamName;
        // stream_type should already be set, but ensure it's preserved
        if (!dashboardPanelData.data.queries[currentQueryIndex].fields.stream_type) {
          dashboardPanelData.data.queries[currentQueryIndex].fields.stream_type =
            searchObj.data.stream.streamType || "logs";
        }
      }

      // Now copy dashboardPanelData with updated stream info
      visualizeChartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
      // The chart reacts on the next flush, before an awaiting caller resumes, so the run must hold this config now.
      if (panelRunId !== null) autoRun.markPanelDispatched(panelRunId);
    };

    const extractVisualizationFields = async (autoSelectChartType: boolean = true) => {
      // mark extraction as in-progress so that cancel button is shown
      variablesAndPanelsDataLoadingState.fieldsExtractionLoading = true;

      // Abort any previous extraction if still running
      if (fieldsExtractionAbortController) {
        fieldsExtractionAbortController.abort();
      }

      // Create a fresh AbortController for this cycle
      fieldsExtractionAbortController = new AbortController();
      const signal = fieldsExtractionAbortController.signal;

      // Debounce – wait briefly before starting expensive operations.
      // If the call is aborted during the wait window, simply exit.
      try {
        await waitForFieldExtractionTimeout(signal);
      } catch (e: any) {
        if (e?.name === "AbortError") {
          return null; // previous invocation cancelled
        }
        throw e;
      }

      // Exit early if a newer invocation already aborted this one
      if (signal.aborted) {
        return null;
      }

      const checkAbort = () => {
        if (signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
      };

      try {
        let logsPageQuery = "";

        // handle sql mode
        if (!searchObj.meta.sqlMode) {
          const queryBuild = buildSearch();
          logsPageQuery = queryBuild?.query?.sql ?? "";
        } else {
          logsPageQuery = searchObj.data.query;
        }
        // return if query is empty and stream is not selected
        if (logsPageQuery === "" && searchObj?.data?.stream?.selectedStream?.length === 0) {
          showErrorNotification(t("search.queryEmptyToVisualize"));
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        if (logsPageQuery === "" && searchObj.data.freeTextBlocked) {
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        // check if query is empty
        if (logsPageQuery === "") {
          showErrorNotification(t("search.queryEmptyToVisualize"));
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        // if multiple sql, then do not allow to visualize
        if (logsPageQuery && Array.isArray(logsPageQuery) && logsPageQuery.length > 1) {
          showErrorNotification(t("search.multipleSqlNotAllowed"));
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        /* ------------------------------------------------------------- */
        /* 1) Fetch schema for the user query                            */
        /* ------------------------------------------------------------- */
        const timestamps = dashboardPanelData.meta.dateTime;
        let startISOTimestamp: number | undefined;
        let endISOTimestamp: number | undefined;

        if (
          timestamps?.start_time &&
          timestamps?.end_time &&
          timestamps.start_time != "Invalid Date" &&
          timestamps.end_time != "Invalid Date"
        ) {
          startISOTimestamp = new Date(timestamps.start_time.toISOString()).getTime();
          endISOTimestamp = new Date(timestamps.end_time.toISOString()).getTime();
        }

        checkAbort();

        // Handle schema caching in Index.vue
        let extractedFields;

        // Check if we have a cached response for this query
        if (schemaCache?.value && schemaCache?.value?.key === logsPageQuery) {
          extractedFields = schemaCache?.value?.response?.data;
        } else {
          extractedFields = await getResultSchema(
            logsPageQuery,
            signal,
            startISOTimestamp,
            endISOTimestamp,
          );

          // Cache the response
          schemaCache.value = {
            key: logsPageQuery,
            response: { data: extractedFields },
          };
        }

        checkAbort();

        /* Decide whether to use histogram query - don't use for table charts or when there are group_by fields */
        /* Note: VRL functions are only supported for table charts, and VRL will force table chart type */
        /* So if VRL is present and autoSelectChartType is true, we know chart will be table */
        const willBeTableChart =
          dashboardPanelData.data.type === "table" ||
          (autoSelectChartType &&
            searchObj.data.tempFunctionContent &&
            searchObj.data.transformType === "function");

        shouldUseHistogramQuery.value =
          !willBeTableChart && !(extractedFields?.group_by && extractedFields.group_by.length);

        const finalQuery = logsPageQuery;

        if (!finalQuery) {
          showErrorNotification(t("search.queryEmptyToVisualize"));
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query =
          finalQuery;

        const allFieldsHaveAlias = allSelectionFieldsHaveAlias(finalQuery);
        if (!allFieldsHaveAlias) {
          showAliasErrorForVisualization(t("search.aggregationFieldsNeedAlias"));
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
          return null;
        }

        /* Populate fields & axes */
        // For histogram queries, we need to modify the extractedFields to match the actual query structure
        let fieldsForVisualization = extractedFields;
        const histogramBreakdownField = shouldUseHistogramQuery.value
          ? detectHistogramBreakdownField()
          : null;
        let shouldAutoSelectChartTypeForFields = autoSelectChartType;
        if (shouldUseHistogramQuery.value) {
          // For histogram query, override the extracted fields to match the histogram structure
          fieldsForVisualization = {
            group_by: histogramBreakdownField ? ["zo_sql_key", "zo_sql_breakdown"] : ["zo_sql_key"], // histogram field is grouped by zo_sql_key
            projections: histogramBreakdownField
              ? ["zo_sql_key", "zo_sql_breakdown", "zo_sql_num"]
              : ["zo_sql_key", "zo_sql_num"], // histogram returns zo_sql_key and zo_sql_num
            timeseries_field: "zo_sql_key", // zo_sql_key is the time field in histogram
          };
        }

        await setCustomQueryFields(
          fieldsForVisualization,
          shouldAutoSelectChartTypeForFields,
          signal,
        );

        await copyDashboardDataToVisualize();

        if (visualizeFailed.value) cancelFieldExtraction();
        // Don't clear fieldsExtractionLoading here - let the watcher handle it.
        // The watcher will clear it when:
        // 1. Trace IDs appear (API call started) - existing watcher at line ~2630
        // 2. Chart data is set AND no trace IDs (data reused) - new watcher below

        return shouldUseHistogramQuery.value;
      } catch (err) {
        visualizeErrorData.errors.splice(0);
        visualizeErrorData.errors.push(err.response?.data?.message);
        variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
        throw err;
      }
    };

    // Helper to abort any ongoing field-extraction operation
    const cancelFieldExtraction = () => {
      if (fieldsExtractionAbortController) {
        fieldsExtractionAbortController.abort();
      }
      variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
    };

    // Listen to global cancelQuery event (fired by useCancelQuery composable)
    const cancelPanelLoad = () => {
      autoRun.cancelPanelLoad();
      // No chart listens for Cancel while its code downloads, so take its query away or it runs on arrival.
      if (!visualizeLoaded) visualizeChartData.value = {};
    };
    onMounted(() => {
      window.addEventListener("cancelQuery", cancelFieldExtraction);
      window.addEventListener("cancelQuery", cancelPanelLoad);
    });

    onBeforeUnmount(() => {
      window.removeEventListener("cancelQuery", cancelFieldExtraction);
      window.removeEventListener("cancelQuery", cancelPanelLoad);
    });

    // provide variablesAndPanelsDataLoadingState to share data between components
    provide("variablesAndPanelsDataLoadingState", variablesAndPanelsDataLoadingState);

    // The Visualize chart stays mounted while hidden, so its loads must not end another surface's run.
    const onVisualizeLoadEndedWithoutFetch = (shown: boolean) => {
      if (searchObj.meta.logsVisualizeToggle === "visualize")
        autoRun.panelLoadEndedWithoutFetch(shown);
    };

    const panelsLoading = computed(() =>
      Object.values(variablesAndPanelsDataLoadingState.panels ?? {}).some(Boolean),
    );
    watch(panelsLoading, (loading) => {
      const surfaceErrors =
        searchObj.meta.logsVisualizeToggle === "build"
          ? (buildQueryPageRef.value?.panelEditorRef?.errorData?.errors ?? [])
          : (visualizeErrorData.errors ?? []);
      autoRun.panelLoadingChanged(loading, surfaceErrors.length > 0);
    });

    autoRun.setPanelConfigReader((surface, drawn = false) => {
      const data = drawn
        ? surface === "build"
          ? buildQueryPageRef.value?.panelEditorRef?.chartData
          : visualizeChartData.value
        : surface === "build"
          ? buildDashboardPanelData.data
          : dashboardPanelData.data;
      return {
        type: data?.type,
        config: data?.config,
        queries: (data?.queries ?? []).map((query: any) => ({
          query: query?.query,
          customQuery: query?.customQuery,
          fields: query?.fields,
          vrlFunctionQuery: query?.vrlFunctionQuery,
        })),
      };
    });

    // ---------------------------------------------------------------------
    // WATCHERS
    // ---------------------------------------------------------------------

    // Reset the `fieldsExtractionLoading` flag the moment the first search
    // request (for data retrieval) is issued. This is detected via the
    // presence of at least one trace-id recorded in
    // `variablesAndPanelsDataLoadingState.searchRequestTraceIds`.
    watch(
      () =>
        Object.values(variablesAndPanelsDataLoadingState?.searchRequestTraceIds ?? {})?.flat()
          ?.length,
      (totalActiveTraceIds) => {
        if (totalActiveTraceIds > 0) {
          variablesAndPanelsDataLoadingState.fieldsExtractionLoading = false;
        }
      },
    );

    // [END] cancel running queries

    // [START] AI Context Handler

    const registerAiContextHandler = () => {
      registerAiChatHandler(getContext);
    };

    const getContext = async () => {
      try {
        const isLogsPage = router.currentRoute.value.name === "logs";

        // Drill down reads the logs search, so it gives the logs context.
        const isLogsResultsMode =
          searchObj.meta.logsVisualizeToggle === "logs" ||
          searchObj.meta.logsVisualizeToggle === "drilldown";

        const isStreamSelectedInLogsPage =
          isLogsResultsMode && searchObj.data.stream.selectedStream.length;

        const isStreamSelectedInDashboardPage =
          searchObj.meta.logsVisualizeToggle === "visualize" &&
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream;

        if (!isLogsPage || !(isStreamSelectedInLogsPage || isStreamSelectedInDashboardPage)) {
          return "";
        }

        const payload = {};

        const streams = isLogsResultsMode
          ? searchObj.data.stream.selectedStream
          : [
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
                .stream,
            ];

        const streamType = isLogsResultsMode
          ? searchObj.data.stream.streamType
          : dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .stream_type;

        if (!streamType || !streams?.length) {
          return "";
        }

        for (let i = 0; i < streams.length; i++) {
          const schema = await getStream(streams[i], streamType, true);
          //here we are deep copying the schema before assiging it to schemaData so that we dont mutatat the orginial data
          //if we do this we dont get duplicate fields in the schema
          let schemaData = deepCopy(schema.uds_schema || schema.schema || []);
          let isUdsEnabled = schema.uds_schema?.length > 0;
          //we only push the timestamp and all fields name in the schema if uds is enabled for that stream
          if (isUdsEnabled) {
            let timestampColumn = store.state.zoConfig.timestamp_column;
            let allFieldsName = store.state.zoConfig.all_fields_name;
            schemaData.push({
              name: timestampColumn,
              type: "Int64",
            });
            schemaData.push({
              name: allFieldsName,
              type: "Utf8",
            });
          }
          payload["stream_name_" + (i + 1)] = streams[i];
          payload["schema_" + (i + 1)] = schemaData;
        }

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

    // [START] Context Provider Setup

    /**
     * Setup the logs context provider for AI chat integration
     *
     * Example: When user opens logs page, this registers the context provider
     * that will extract current search state and comprehensive schema information for AI context
     * Follows the same schema extraction pattern as legacy AI context system
     */
    const setupContextProvider = () => {
      const provider = createLogsContextProvider(searchObj, store, dashboardPanelData);

      contextRegistry.register("logs", provider);
      contextRegistry.setActive("logs");
    };

    /**
     * Cleanup logs context provider when leaving logs page
     *
     * Example: When user navigates away from logs, this deactivates the logs provider
     * but keeps the default provider available for fallback
     */
    const cleanupContextProvider = () => {
      // Only unregister the logs provider, keep default provider
      contextRegistry.unregister("logs");
      // Reset to no active provider, so it falls back to default
      contextRegistry.setActive("");
    };

    // [END] Context Provider Setup

    const clearAllTimeouts = () => {
      if (chartRedrawTimeout.value) {
        clearTimeout(chartRedrawTimeout.value);
        chartRedrawTimeout.value = null;
      }
      if (updateColumnsTimeout.value) {
        clearTimeout(updateColumnsTimeout.value);
        updateColumnsTimeout.value = null;
      }
    };

    autoRun.setExecutors({
      logs: executeGridRun,
      patterns: executePatternsRun,
      histogram: executeHistogramRun,
      visualize: executePanelRun,
    });

    const isAutoRunOn = computed(() => isAutoRunActive(store.state.zoConfig ?? {}, searchObj.meta));
    const isResultsStale = computed(() => autoRun.engine.isResultsStale());
    const gridRunCancelled = computed(
      () =>
        searchObj.meta.logsVisualizeToggle === "logs" &&
        searchObj.meta.runCancelled?.logs === true &&
        !searchObj.loading,
    );
    // A cancelled run clears the hits, which would otherwise read as an empty window.
    const drillDownRunCancelled = computed(
      () =>
        searchObj.meta.logsVisualizeToggle === "drilldown" &&
        searchObj.meta.runCancelled?.logs === true &&
        !searchObj.loading &&
        !searchObj.data.queryResults?.hits?.length,
    );
    const showSearchCancelledState = computed(
      () => gridRunCancelled.value && !searchFoundRows(searchObj),
    );
    const showSearchCancelledNotice = computed(
      () => gridRunCancelled.value && !!searchObj.data.queryResults?.hits?.length,
    );
    const guardBlocksGrid = computed(
      () => !!searchObj.meta.autoRunBlocked && searchObj.meta.autoRunBlocked.op !== "visualize",
    );
    const showGuardEmptyState = computed(() => {
      if (!guardBlocksGrid.value || searchObj.loading) return false;
      if (searchObj.meta.logsVisualizeToggle === "patterns") {
        return !patternsState.value?.patterns?.patterns?.length;
      }
      return searchObj.meta.logsVisualizeToggle === "logs" && !searchFoundRows(searchObj);
    });
    const showGuardBanner = computed(() => guardBlocksGrid.value && !showGuardEmptyState.value);
    // A re-run rewrites the error before it fails again, so the kept panel holds the error it last showed.
    const shownError = ref({ code: 0, msg: "", detail: "", query: "" });
    watch(
      () =>
        [
          searchObj.data.errorCode,
          searchObj.data.errorMsg,
          searchObj.data.errorDetail,
          searchObj.loading,
        ] as const,
      ([code, msg, detail, loading]) => {
        if (!loading)
          shownError.value = {
            code: parseInt(code) || 0,
            msg,
            detail,
            query: searchObj.data.query,
          };
      },
      { immediate: true },
    );
    const showGuardSearchJob = computed(() => config.isEnterprise === "true");

    watch(
      () => [isResultsStale.value, !!searchObj.meta.autoRunBlocked],
      () => autoRun.engine.checkRefreshResume(),
    );
    // Live mode skips its ticks in a hidden tab; the first look at the tab replays one.
    const resumeRefreshOnReturn = () => autoRun.engine.checkRefreshResume();
    document.addEventListener("visibilitychange", resumeRefreshOnReturn);
    onBeforeUnmount(() => document.removeEventListener("visibilitychange", resumeRefreshOnReturn));

    watch(
      () => autoRun.readSignature(),
      () => {
        autoRun.engine.syncBlockedScope();
        autoRun.engine.reconcileEditorDirty();
      },
      { deep: true },
    );

    const onGuardRunAnyway = () => {
      autoRun.engine.runAnyway({ origin: initOriginForRun(currentInitOrigin()) });
    };

    const startSharedLinkSession = (query: Record<string, any>) => {
      clearColumnsFromUrl();
      resetShownSearch();
      const refreshOff = !(Number(query.refresh) > 0);
      const page = refreshOff ? parseSharedPage(query.page) : null;
      sharedPage.value = page !== null && page > 1 ? page : null;
      sharedPageNotice.value = null;
      beginPermalinkFromUrl(query, store.state.selectedOrganization.identifier);
    };

    const endSharedLinkSession = () => {
      resetPermalinkState();
      clearColumnsFromUrl();
      resetShownSearch();
      sharedPage.value = null;
      sharedPageNotice.value = null;
    };

    const permalinkResolveContext = (): ResolveContext => {
      const superCluster =
        !!store.state.zoConfig?.super_cluster_enabled &&
        featureState(store.state.zoConfig?.features, "super_cluster") !== "locked";
      return {
        regions: superCluster ? [...(searchObj.meta.regions ?? [])] : [],
        clusters: superCluster ? [...(searchObj.meta.clusters ?? [])] : [],
        multiStream: searchObj.data.stream.selectedStream.length > 1,
        allFieldsName: store.state.zoConfig?.all_fields_name,
        retentionDays: (stream: string) => {
          const entry = (searchObj.data.streamResults?.list ?? []).find(
            (item: any) => item?.name === stream,
          );
          const days =
            Number(entry?.settings?.data_retention ?? 0) ||
            inheritedRetentionDays(store.state, searchObj.data.stream.streamType);
          return days > 0 ? days : null;
        },
      };
    };

    const onPermalinkRetry = () => {
      void retryPermalinkResolve(permalinkResolveContext());
    };

    const onPermalinkShowLines = (ts: number) => {
      onJumpToStreamData(ts, ts + 1);
    };

    const { searchAroundData } = useSearchAround();

    const runSearchAround = (params: {
      key: unknown;
      size: number;
      body: Record<string, unknown>;
    }) => {
      clearPermalink();
      searchObj.meta.showDetailTab = false;
      resetRowSelection(searchObj);
      searchObj.data.searchAround.indexTimestamp = params.key;
      searchAroundData(params as any);
    };

    const onPermalinkShowInContext = () => {
      const record = sharedLineRecord.value;
      const ts = activePermalink.value?.link.ts;
      if (!record || ts === undefined) return;
      runSearchAround({ key: ts, size: 10, body: { ...record } });
    };

    const onPermalinkAddSearchTerm = (
      field: string | number,
      value: string | number | boolean,
      action: string,
    ) => {
      addLogsCellFilter(
        searchObj,
        fnParsedSQL,
        getFilterExpressionByFieldType,
        field,
        value,
        action === "exclude" ? "exclude" : "include",
      );
    };

    const onSharedPageGo = (page: number) => {
      sharedPageNotice.value = null;
      searchResultRef.value?.changePage?.(page);
    };

    useLogsUrlSync({
      goToPage: (page) => searchResultRef.value?.changePage?.(page) ?? false,
      panelData: (surface) =>
        surface === "visualize"
          ? dashboardPanelData
          : (buildQueryPageRef.value?.dashboardPanelData ?? buildDashboardPanelData),
    });

    const onGuardNarrow = (period: string) => {
      searchObj.shouldIgnoreWatcher = true;
      searchBarRef.value?.dateTimeRef?.setRelativeTime(period);
      searchObj.data.datetime.relativeTimePeriod = period;
      searchObj.data.datetime.type = "relative";
      autoRun.engine.requestRun("narrow");
      nextTick(() => {
        searchObj.shouldIgnoreWatcher = false;
      });
    };

    const onGuardSearchJob = () => {
      const snapshot = buildSearch(true);
      if (!snapshot) return;
      searchBarRef.value?.openGuardSearchJob?.(cloneDeep(snapshot));
    };

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "logsRunQuery",
        handler: () => {
          searchBarRef.value?.handleRunQueryFn?.();
        },
      },
      {
        id: "logsSearchHistory",
        handler: () => showSearchHistoryfn(),
      },
      {
        id: "logsFocusQuery",
        handler: () => {
          // The logs query editor is Monaco — focus its inner textarea.
          const el = document.querySelector<HTMLElement>(
            '[data-test="logs-search-bar-query-editor"] textarea, [data-test="logs-search-bar"] .monaco-editor textarea',
          );
          el?.focus();
        },
      },
      {
        id: "logsRefresh",
        handler: () => {
          if (isInputFocused()) return;
          searchBarRef.value?.handleRunQueryFn?.();
        },
      },
      {
        id: "logsToggleHistogram",
        handler: () => {
          if (isInputFocused()) return;
          searchObj.meta.showHistogram = !searchObj.meta.showHistogram;
        },
      },
      {
        id: "logsToggleSidebar",
        handler: () => {
          searchObj.meta.showFields = !searchObj.meta.showFields;
        },
      },
      {
        id: "logsSaveView",
        handler: () => {
          if (isInputFocused()) return;
          (searchBarRef.value as any)?.fnSavedView?.();
        },
      },
      {
        id: "logsNextRow",
        handler: (e?: KeyboardEvent) =>
          (searchResultRef.value as any)?.stepLogRow?.(1, !!e?.repeat),
      },
      {
        id: "logsPrevRow",
        handler: (e?: KeyboardEvent) =>
          (searchResultRef.value as any)?.stepLogRow?.(-1, !!e?.repeat),
      },
      {
        id: "logsExport",
        handler: () => {
          if (autoRun.engine.isResultsStale()) return;
          (searchBarRef.value as any)?.downloadLogs?.(
            searchObj.data?.queryResults?.hits ?? [],
            "csv",
          );
        },
      },
    ]);

    return {
      streamListPending,
      autoRun,
      rowNavAnnouncement: logsRowNavAnnouncement,
      isAutoRunOn,
      isResultsStale,
      showSearchCancelledState,
      drillDownRunCancelled,
      showSearchCancelledNotice,
      showGuardEmptyState,
      streamSwitchPending,
      shownError,
      showGuardBanner,
      showGuardSearchJob,
      onGuardRunAnyway,
      onGuardNarrow,
      onGuardSearchJob,
      onConfigureFreeTextStream,
      noFtsPanelStreams,
      noFtsRecoverySchemas,
      noFtsRecoveryTerm,
      onNoFtsClearRun,
      onNoFtsFieldSearch,
      recoveryCards,
      onSearchText,
      onRunSuggestion,
      buildWhereForBuild,
      buildRunBlocked,
      t,
      store,
      router,
      searchObj,
      searchBarRef,
      splitterModel,
      filterBuilderGrowth,
      isMobile,
      mobileFieldsOpen,
      // loadPageData,
      getQueryData,
      getJobData,
      searchResultRef,
      drillDownBaseFilter,
      drillDownRange,
      drillDownStream,
      drillDownStreamSamples,
      drillDownRunKey,
      drillDownCleared,
      clearDrillDownForClearedQuery,
      drillDownFields,
      drillDownSummary,
      drillDownExplainDoor,
      onDrillDownSelectionChange,
      onDrillDownPresetChange,
      onDrillDownCustomSelectionChange,
      onDrillDownBaselineModeChange,
      drillDownCustomSelection,
      drillDownHistogramBreakdown,
      drillDownPageHistogram,
      drillDownPageHistogramPending,
      drillDownMultiStream,
      onDrillDownSummary,
      onDrillDownSides,
      onDrillDownAction,
      handleActivation,
      runQueryFn,
      firstDataArrival,
      firstDataPanelFailed,
      anomalyBannerFailed,
      visualizeFailed,
      retryPart,
      onFirstDataDetected,
      refreshData,
      setQuery,
      loadSchemasBeforeSqlToggle,
      verifyOrganizationStatus,
      collapseFieldList,
      areStreamsPresent,
      noUserStreamsInOrg,
      noStreamsInOrg,
      toggleExpandLog,
      expandedLogs,
      fieldValues,
      onSplitterUpdate,
      updateGridColumns,
      updateUrlQueryParams,
      patchUrlViewState,
      onPermalinkRetry,
      onPermalinkShowLines,
      onPermalinkShowInContext,
      onPermalinkAddSearchTerm,
      runSearchAround,
      onSharedPageGo,
      searchOutcome,
      refreshHistogramChart,
      onChangeInterval,
      onAutoIntervalTrigger,
      showSearchHistoryfn,
      openSearchHistory,
      noStreamDoor,
      emptyResultDoor,
      queryErrorDoor,
      onSelectStream,
      onPickStream,
      onSearchField,
      drillDownStreamSelectRef,
      drillDownIdleRail,
      drillDownSidebarWidth,
      RAIL_LIMITS,
      RAIL_SEPARATOR_STYLE,
      drillDownIdleItems,
      onDrillDownIdleToggle,
      drillDownRef,
      drillDownAnalyzing,
      cancelDrillDownAnalysis,
      drillDownPickerStreams,
      drillDownShowsDashboard,
      onDrillDownStreamChange,
      onDrillDownDimensionsChange,
      onWidenRange,
      onRemoveFilter,
      streamDocTimeRange,
      queryWindowUs,
      shownResultsQuery,
      onJumpToStreamData,
      onFixQuery,
      onConfigureStream,
      handleRunQuery,
      refreshTimezone,
      getHistogramQueryData,
      generateHistogramSkeleton,
      setInterestingFieldInSQLQuery,
      fieldSource,
      logsFieldPanelCapabilities: fieldSource.capabilities,
      handleQuickModeChange,
      handleRunQueryFn,
      visualizeChartData,
      visualizeMounted,
      openedFromAnomaly,
      handleChartApiError,
      onVisualizeLoadEndedWithoutFetch,
      visualizeErrorData,
      resetHistogramWithError,
      fnParsedSQL,
      isLimitQuery,
      buildWebSocketPayload,
      initializeSearchConnection,
      addTraceId,
      isWebSocketEnabled,
      showJobScheduler,
      isDistinctQuery,
      isWithQuery,
      isStreamingEnabled,
      setCommunicationMethod,
      processInterestingFiledInSQLQuery,
      removeFieldByName,
      dashboardPanelData,
      processHttpHistogramResults,
      searchResponseForVisualization,
      shouldUseHistogramQuery,
      shouldRefreshWithoutCache,
      storedHistogramQuery,
      clearSchemaCache,
      getHistogramData,
      extractPatternsForCurrentQuery,
      patternsState,
      buildQueryPageRef,
      buildDashboardPanelData,
      onBuildApply,
      onBuildCancel,
      onBuildQueryGenerated,
      onCustomQueryModeChanged,
      onBuildModeToggle,
      onBuildInitialized,
      selectedDateTime,
      isFirstBuildToggle,
    };
  },
  computed: {
    showFields() {
      return this.searchObj.meta.showFields;
    },
    showHistogram() {
      return this.searchObj.meta.showHistogram;
    },
    showQuery() {
      return this.searchObj.meta.showQuery;
    },
    moveSplitter() {
      return this.searchObj.config.splitterModel;
    },
    changeRelativeDate() {
      return (
        this.searchObj.data.datetime.relative.value +
        this.searchObj.data.datetime.relative.period.value
      );
    },
    updateSelectedColumns() {
      return this.searchObj.data.stream.selectedFields.length;
    },
    runQuery() {
      return this.searchObj.runQuery;
    },
    changeRefreshInterval() {
      return this.searchObj.meta.refreshInterval;
    },
    fullSQLMode() {
      return this.searchObj.meta.sqlMode;
    },
    refreshHistogram() {
      return this.searchObj.meta.histogramDirtyFlag;
    },
    redrawHistogram() {
      return (
        Object.prototype.hasOwnProperty.call(this.searchObj.data.histogram, "xData") &&
        this.searchObj.data.histogram.xData.length
      );
    },
  },
  watch: {
    showFields() {
      if (this.searchObj.meta.showHistogram == true && this.searchObj.meta.sqlMode == false) {
        // Clear any existing timeout
        if (this.chartRedrawTimeout) {
          clearTimeout(this.chartRedrawTimeout);
        }
        this.chartRedrawTimeout = setTimeout(() => {
          if (this.searchResultRef) this.searchResultRef.reDrawChart();
        }, 100);
      }
      if (this.searchObj.config.splitterModel > 0) {
        this.searchObj.config.lastSplitterPosition = this.searchObj.config.splitterModel;
      }

      this.searchObj.config.splitterModel = this.searchObj.meta.showFields
        ? this.searchObj.config.lastSplitterPosition
        : 0;
    },
    async showHistogram(newVal, oldVal) {
      if (
        newVal == true &&
        oldVal == false &&
        this.searchObj.meta?.histogramDirtyFlag == true &&
        searchFoundRows(this.searchObj)
      ) {
        this.searchObj.meta.resetPlotChart = true;
        this.searchObj.data.queryResults.aggs = [];
      }

      let parsedSQL = null;

      if (this.searchObj.meta.sqlMode) parsedSQL = this.fnParsedSQL();

      if (this.searchObj.meta?.showHistogram && !this.searchObj?.shouldIgnoreWatcher) {
        // The page total is summed from aggs, so drop them only when a refetch replaces them.
        if (this.searchObj.meta.histogramDirtyFlag) this.searchObj.data.queryResults.aggs = [];

        if (this.searchObj.meta.sqlMode && this.isLimitQuery(parsedSQL)) {
          this.resetHistogramWithError(this.t("search.histogramUnavailableForQueries"), -1);
          this.searchObj.meta.histogramDirtyFlag = false;
        } else if (
          this.searchObj.meta.sqlMode &&
          (this.isDistinctQuery(parsedSQL) || this.isWithQuery(parsedSQL))
        ) {
          this.resetHistogramWithError(this.t("search.histogramUnavailableForQueries"), -1);
          this.searchObj.meta.histogramDirtyFlag = false;
        } else if (this.searchObj.data.stream.selectedStream.length > 1) {
          this.resetHistogramWithError(this.t("search.histogramUnavailableForQueries"), -1);
        } else if (this.searchObj.data.queryResults.is_histogram_eligible == false) {
          this.resetHistogramWithError(
            this.t("logs.index.histogramUnavailableCtesDistinctLimit"),
            -1,
          );
          this.searchObj.meta.histogramDirtyFlag = false;
        } else if (
          this.searchObj.meta.histogramDirtyFlag == true &&
          this.searchObj.meta.jobId == ""
        ) {
          this.searchObj.meta.histogramDirtyFlag = false;

          this.autoRun.request("histogram");
        }
      }

      this.patchUrlViewState();
    },
    moveSplitter() {
      if (this.searchObj.meta.showFields == false) {
        this.searchObj.meta.showFields = this.searchObj.config.splitterModel > 0;
      }
    },
    updateSelectedColumns() {
      this.searchObj.meta.resultGrid.manualRemoveFields = true;
      // Clear any existing timeout
      if (this.updateColumnsTimeout) {
        clearTimeout(this.updateColumnsTimeout);
      }
      this.updateColumnsTimeout = setTimeout(() => {
        this.updateGridColumns();
      }, 50);
    },
    runQuery() {
      if (this.store.state.savedViewFlag == true) return;
      if (this.searchObj.runQuery == true) {
        this.runQueryFn();
      }
    },
    async fullSQLMode(newVal) {
      // Build mode handles SQL mode changes via its own watcher in setup()
      if (this.searchObj.meta.logsVisualizeToggle === "build") {
        return;
      }

      if (newVal) {
        await nextTick();
        // Symmetry with the `else` branch below, which already honours
        // shouldIgnoreWatcher. During a URL / shared-link restore,
        // restoreUrlQueryParams() raises shouldIgnoreWatcher and sets the SQL
        // query itself. This "switch ON" path previously ignored that guard and
        // called setQuery(), overwriting the just-restored query with a default —
        // and once the editor momentarily empties, SQL mode auto-detects back off
        // and clears it entirely. That race is the intermittent "shared SQL link
        // opens an empty editor" bug. Stand down while a restore is in progress
        // and let it have the last word.
        if (this.searchObj.shouldIgnoreWatcher) {
          return;
        }
        if (this.searchObj.meta.sqlModeManualTrigger) {
          this.searchObj.meta.sqlModeManualTrigger = false;
        } else {
          await this.loadSchemasBeforeSqlToggle();
          if (this.searchObj.meta.sqlMode) this.setQuery(newVal);
        }
      } else {
        this.searchObj.meta.sqlMode = false;

        if (this.searchObj.meta.sqlModeEditTransition) {
          // Mode turned off because user edited away the SELECT prefix — keep
          // whatever they typed so it becomes a filter expression in non-SQL mode.
          this.searchObj.meta.sqlModeEditTransition = false;
        } else {
          this.searchObj.data.query = "";
          this.searchObj.data.editorValue = "";
          this.clearDrillDownForClearedQuery();
        }

        if (
          this.searchObj.loading === false &&
          this.searchObj.shouldIgnoreWatcher == false &&
          this.store.state.zoConfig.query_on_stream_selection == false
        ) {
          this.autoRun.engine.requestRun("explicit");
        }
      }
      // this.searchResultRef.reDrawChart();
    },
    refreshHistogram() {
      if (
        this.searchObj.meta.histogramDirtyFlag == true &&
        this.searchObj.meta.showHistogram == true
      ) {
        this.searchObj.meta.histogramDirtyFlag = false;
        this.handleRunQuery(false, "explicit");
        this.refreshHistogramChart();
      }
    },
    redrawHistogram() {
      this.refreshHistogramChart();
    },
  },
}) as any;
</script>
