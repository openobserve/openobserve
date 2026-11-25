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

<!-- eslint-disable vue/v-on-event-hyphenation -->
<!-- eslint-disable vue/attribute-hyphenation -->
<template>
  <div class="flex h-full max-h-full flex-col overflow-hidden">
    <div class="flex h-full max-h-full w-full flex-col overflow-hidden" ref="searchListContainer">
      <!-- Section header: static at top -->
      <div
        class="border-card-glass-border bg-card-glass-bg flex min-h-10 shrink-0 items-center border-b max-md:flex-wrap max-md:gap-y-1 max-md:py-0.5"
      >
        <!-- Field panel toggle — same style as add-panel config sidebar -->
        <OButton
          variant="ghost"
          size="icon-toolbar"
          class="toolbar-btn-rest ms-1.5 shrink-0"
          data-test="logs-search-field-list-collapse-btn"
          @click="isMobile ? $emit('open-mobile-fields') : toggleFieldList()"
        >
          <OIcon
            :name="
              isMobile
                ? 'menu'
                : searchObj.meta.showFields
                  ? 'keyboard-double-arrow-left'
                  : 'keyboard-double-arrow-right'
            "
            size="sm"
          />
          <OTooltip
            :content="
              isMobile
                ? t('search.showFields')
                : searchObj.meta.showFields
                  ? t('logs.searchResult.collapseFields')
                  : t('logs.searchResult.openFields')
            "
            side="bottom"
            shortcut-id="logsToggleSidebar"
          />
        </OButton>
        <div
          class="bg-warning text-text-inverse rounded-default min-w-0 flex-1 ps-2 text-left"
          v-if="searchObj.data.countErrorMsg != ''"
        >
          <SanitizedHtmlRenderer
            data-test="logs-search-total-count-error-message"
            :htmlContent="searchObj.data.countErrorMsg"
          />
        </div>
        <div
          v-else
          class="text-text-secondary flex min-w-0 flex-1 flex-wrap items-center gap-1.5 ps-2 text-left transition-opacity max-md:min-w-32"
          :class="{ [STALE_DIM]: summaryDimmed }"
          data-test="logs-search-result-title"
          :data-search-state="
            searchObj.loading || searchObj.loadingCounter ? 'loading' : 'complete'
          "
          :data-hits-count="searchObj.data?.queryResults?.hits?.length ?? 0"
        >
          <!-- Logs mode: structured chips -->
          <template v-if="searchObj.meta.logsVisualizeToggle !== 'patterns'">
            <span v-if="recordsChips" class="logs-strip-box">
              <OTag
                type="logsResultChip"
                value="neutral"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--lead tabular-nums"
                data-test="logs-result-records-chip"
                ><i18n-t keypath="search.stripTotal" tag="span" scope="global">
                  <template #total
                    ><span class="text-text-body text-sm font-semibold">{{
                      recordsChips.parts.total
                    }}</span></template
                  >
                </i18n-t></OTag
              >
              <OTag
                type="logsResultChip"
                value="neutral"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--neutral max-md:hidden"
                data-test="logs-result-showing-chip"
                ><span>{{ recordsChips.parts.start }}–{{ recordsChips.parts.end }}</span></OTag
              >
              <OTag
                type="logsResultChip"
                value="info"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--ok tabular-nums max-md:hidden"
                data-test="logs-result-time-chip"
                ><i18n-t keypath="search.tookChipCompact" tag="span" scope="global">
                  <template #took
                    ><span>{{ recordsChips.parts.took }}</span></template
                  >
                </i18n-t></OTag
              >
              <OTag
                v-if="recordsChips.scan"
                type="logsResultChip"
                value="warn"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--info max-md:hidden"
                data-test="logs-result-scan-chip"
                ><OTooltip :content="recordsChips.scan" /><i18n-t
                  keypath="search.scannedChip"
                  tag="span"
                  scope="global"
                >
                  <template #size
                    ><span>{{ splitUnit(recordsChips.parts.scanSize).value }}</span
                    >{{ splitUnit(recordsChips.parts.scanSize).unit }}</template
                  >
                </i18n-t></OTag
              >
            </span>
            <span v-else-if="!summaryView.updating" class="min-w-0 truncate">{{
              noOfRecordsTitle
            }}</span>
          </template>
          <!-- Patterns mode: structured chips -->
          <template v-else>
            <span v-if="patternChips" class="logs-strip-box">
              <OTag
                v-if="patternChips.events !== null"
                type="logsResultChip"
                value="neutral"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--lead"
                data-test="logs-result-events-chip"
                ><span class="text-text-body text-sm font-semibold tabular-nums">{{
                  patternChips.events
                }}</span>
                {{ t("logs.searchResult.events") }}</OTag
              >
              <OTag
                type="logsResultChip"
                value="neutral"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--neutral"
                data-test="logs-result-patterns-chip"
                ><span class="tabular-nums">{{ patternChips.patterns }}</span>
                {{ t("logs.searchResult.patterns") }}</OTag
              >
              <OTag
                type="logsResultChip"
                value="info"
                class="text-text-secondary! logs-strip-chip logs-strip-chip--ok tabular-nums max-md:hidden"
                data-test="logs-result-pattern-time-chip"
                ><i18n-t keypath="search.tookChipCompact" tag="span" scope="global">
                  <template #took
                    ><span>{{ patternChips.time }}</span></template
                  >
                </i18n-t></OTag
              >
            </span>
            <span v-else class="min-w-0 truncate">{{ patternSummaryText }}</span>
          </template>
          <span v-if="searchObj.loadingCounter" class="shrink-0">
            <OSpinner size="xs" class="mx-auto block" />
          </span>
          <div
            v-else-if="
              searchObj.data.histogram.errorCode == -1 &&
              !searchObj.loadingCounter &&
              searchObj.meta.showHistogram
            "
            class="text-warning shrink-0 cursor-pointer"
          >
            <OIcon name="info-outline" size="sm"> </OIcon>
            <OTooltip :content="raw(searchObj.data.histogram.errorMsg)" side="top" align="center" />
          </div>
        </div>

        <div
          class="results-bar-quiet flex flex-none items-center justify-end gap-1.5 pe-2 max-md:ms-auto"
        >
          <!-- OVERFLOW MENU (narrow): refresh + all action buttons collapse here -->
          <ODropdown v-if="shouldMoveActionsToMenu" side="bottom" align="end">
            <template #trigger>
              <OButton variant="ghost" size="icon-toolbar" data-test="logs-result-actions-menu-btn">
                <OIcon name="more-horiz" size="sm" />
                <OTooltip :content="t('search.moreActions')" />
              </OButton>
            </template>
            <ODropdownItem data-test="logs-result-refresh-menu-item" @select="$emit('run-query')">
              <template #icon-left><OIcon name="refresh" size="sm" /></template>
              {{ t("common.refresh") }}
            </ODropdownItem>
            <ODropdownItem
              v-if="showWrapBtn"
              data-test="logs-result-wrap-menu-item"
              @select="searchObj.meta.toggleSourceWrap = !searchObj.meta.toggleSourceWrap"
            >
              <template #icon-left><OIcon name="wrap-text" size="sm" /></template>
              {{ t("search.messageWrapContent") }}
              <template #icon-right>
                <OSwitch
                  class="ms-auto"
                  v-model="searchObj.meta.toggleSourceWrap"
                  :aria-label="t('search.messageWrapContent')"
                  size="sm"
                  data-test="logs-result-wrap-menu-switch"
                  @click.stop
                />
              </template>
            </ODropdownItem>
            <ODropdownItem
              v-if="showInspectBtn"
              data-test="logs-inspect-button"
              @select="openSearchJobInspector"
            >
              <template #icon-left><OIcon name="troubleshoot" size="sm" /></template>
              {{ t("volumeInsights.searchInspectionsLabel") }}
            </ODropdownItem>
          </ODropdown>

          <!-- INLINE BUTTONS (wider container) -->
          <template v-else>
            <ORefreshButton
              layout="inline"
              variant="ghost"
              class="toolbar-btn-rest gap-1.5! ps-2! pe-2! text-xs!"
              :last-run-at="searchObj.meta.lastRunAt"
              :loading="searchObj.loading || histogramSettling"
              :disabled="searchObj.loading || histogramSettling"
              @click="$emit('run-query')"
            />
            <!-- Action buttons -->
            <div v-if="inspectAvailable || showWrapBtn" class="inline-flex items-center gap-1.5">
              <OButton
                v-if="inspectAvailable"
                variant="ghost"
                :size="showActionLabels ? 'sm-toolbar' : 'icon-toolbar'"
                :disabled="!showInspectBtn"
                class="toolbar-btn-rest"
                :aria-label="t('volumeInsights.searchInspectionsLabel')"
                @click="openSearchJobInspector"
                data-test="logs-inspect-button"
              >
                <OIcon name="troubleshoot" size="sm" />
                <span v-if="showActionLabels" class="whitespace-nowrap">{{
                  t("volumeInsights.inspectBtnLabel")
                }}</span>
                <OTooltip :content="t('volumeInsights.searchInspectionsLabel')" />
              </OButton>
              <OButton
                v-if="showWrapBtn"
                as="div"
                variant="ghost"
                size="sm-toolbar"
                class="toolbar-btn-rest"
                data-test="logs-search-result-wrap-table-content-btn"
                @click="searchObj.meta.toggleSourceWrap = !searchObj.meta.toggleSourceWrap"
              >
                <OSwitch
                  class="dark:[&_[role=switch][data-state=checked]]:bg-button-primary! [&_[role=switch]>span]:shadow-none!"
                  v-model="searchObj.meta.toggleSourceWrap"
                  :aria-label="t('search.messageWrapContent')"
                  size="sm"
                  @click.stop
                />
                <OIcon name="wrap-text" size="sm" class="shrink-0" />
                <OTooltip :content="t('search.messageWrapContent')" side="bottom" />
              </OButton>
            </div>
          </template>

          <span
            v-if="
              searchObj.meta.resultGrid.showPagination &&
              searchObj.meta.logsVisualizeToggle === 'logs'
            "
            :tabindex="gridLockReason ? 0 : undefined"
            :aria-disabled="gridLockReason ? true : undefined"
            :aria-describedby="gridLockReason ? 'logs-page-size-reason' : undefined"
          >
            <OSelect
              v-if="
                searchObj.meta.resultGrid.showPagination &&
                searchObj.meta.logsVisualizeToggle === 'logs'
              "
              :aria-label="t('search.resultsPerPage')"
              data-test="logs-search-result-records-per-page"
              v-model="searchObj.meta.resultGrid.rowsPerPage"
              :options="rowsPerPageOptions"
              class="select-pagination results-page-select"
              appearance="inline"
              size="sm"
              :searchable="false"
              :disabled="searchObj.loading || !!gridLockReason"
              @update:model-value="getPageData('recordsPerPage')"
            >
              <template #trigger>
                {{ searchObj.meta.resultGrid.rowsPerPage }}
              </template>
            </OSelect>
            <span v-if="gridLockReason" id="logs-page-size-reason" class="sr-only">{{
              gridLockReason
            }}</span>
          </span>
          <OTooltip
            v-if="gridLockReason && searchObj.meta.resultGrid.showPagination"
            :content="gridLockReason"
          />
          <span
            v-if="
              searchObj.meta.resultGrid.showPagination &&
              searchObj.meta.logsVisualizeToggle === 'logs'
            "
            :tabindex="gridLockReason ? 0 : undefined"
            :aria-disabled="gridLockReason ? true : undefined"
            :aria-describedby="gridLockReason ? 'logs-pagination-reason' : undefined"
            class="inline-flex justify-start"
            :class="paginationMaxPages === 5 ? 'min-w-[11.25rem]' : 'min-w-[8rem]'"
          >
            <OPagination
              v-if="
                searchObj.meta.resultGrid.showPagination &&
                searchObj.meta.logsVisualizeToggle === 'logs'
              "
              :disable="searchObj.loading || histogramSettling || !!gridLockReason"
              :data-locked="gridLockReason ? 'true' : undefined"
              v-model="pageNumberInput"
              class="border-0! bg-transparent! p-0!"
              :max="summaryView.pageCount"
              :max-pages="paginationMaxPages"
              @update:model-value="getPageData('pageChange')"
              data-test="logs-search-result-pagination"
            />
            <span v-if="gridLockReason" id="logs-pagination-reason" class="sr-only">{{
              gridLockReason
            }}</span>
          </span>
          <OTooltip
            v-if="gridLockReason && searchObj.meta.resultGrid.showPagination"
            :content="gridLockReason"
          />
        </div>
      </div>

      <!-- Outside scrollContainerRef so the results progress bar can't scroll away. -->
      <div class="relative">
        <div
          data-test="logs-results-progress"
          class="pointer-events-none absolute inset-x-0 top-0 z-999 h-0.5"
          :class="showResultsLoader ? 'opacity-100' : 'opacity-0'"
        >
          <div
            v-if="showResultsLoader"
            role="progressbar"
            :aria-label="t('search.resultsProgressLabel')"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="resultsProgressWidth"
            class="bg-accent h-full transition-[width] duration-300 ease-out"
            :style="{ width: `${resultsProgressWidth}%` }"
          />
          <span
            v-if="scannedSize"
            class="text-text-secondary bg-card-glass-bg rounded-default absolute end-2 top-1 px-1.5 text-xs tabular-nums"
            data-test="logs-result-scan-progress"
            >{{ t("search.scannedSoFar", { size: scannedSize }) }}</span
          >
        </div>
      </div>

      <!-- Combined scroll: histogram + logs/patterns scroll together vertically.
        The histogram is pinned along the X axis only (see histogramPinStyle), so
        scrolling the wide results table sideways can't drag the chart with it. -->
      <div class="min-h-0 flex-1 overflow-auto" ref="scrollContainerRef" tabindex="-1">
        <div
          ref="histogramRef"
          :style="histogramPinStyle"
          :class="[
            'histogram-container histogram-container--pinned-x',
            searchObj.meta.showHistogram
              ? 'histogram-container--visible'
              : 'histogram-container--hidden',
          ]"
          v-if="
            searchObj.meta.logsVisualizeToggle !== 'patterns' &&
            searchObj.data?.histogram?.errorMsg == '' &&
            searchObj.data.histogram.errorCode != -1
          "
        >
          <div
            v-if="histogramView.phase === 'chart'"
            ref="histogramChartWrap"
            class="histogram-chart transition-opacity"
            :class="{
              invisible: !histogramPainted,
              [STALE_DIM]: histogramDimmed,
            }"
            @click="onHistogramAreaClick"
          >
            <ChartRenderer
              ref="histogramChart"
              data-test="logs-search-result-bar-chart"
              :data="plotChart"
              class="h-full w-full"
              @updated:dataZoom="onChartUpdate"
              @finished="onHistogramFinished"
              @painted="onHistogramPainted"
            />
          </div>

          <div
            v-if="
              histogramView.phase === 'placeholder' ||
              (histogramView.phase === 'chart' && !histogramPainted)
            "
            class="histogram-skeleton"
            :class="{ 'histogram-skeleton--over-chart': histogramView.phase === 'chart' }"
            data-test="logs-search-histogram-skeleton"
          >
            <!-- main row: y-axis labels + plot area -->
            <div class="histogram-skeleton__main">
              <div class="histogram-skeleton__y-axis">
                <div class="histogram-skeleton__y-label" style="width: 1.75rem" />
                <div class="histogram-skeleton__y-label" style="width: 2.25rem" />
                <div class="histogram-skeleton__y-label" style="width: 1rem" />
              </div>
              <div class="histogram-skeleton__plot border-card-glass-border border-s border-b">
                <div class="histogram-skeleton__bars">
                  <div
                    v-for="h in skeletonBarHeights"
                    :key="h.id"
                    class="histogram-skeleton__bar"
                    :style="{ height: h.pct + '%' }"
                  />
                </div>
              </div>
            </div>
            <!-- x-axis labels row -->
            <div class="histogram-skeleton__x-axis">
              <div v-for="i in 6" :key="i" class="histogram-skeleton__x-label bg-skeleton-base" />
            </div>
          </div>

          <!-- Same no-data treatment as dashboard panels (PanelSchemaRenderer);
               inline min-height/padding overridden to fit the 7.75rem strip. -->
          <OEmptyState
            v-else-if="histogramView.phase === 'empty'"
            size="inline"
            icon="bar-chart"
            :title="t('logs.searchResult.noData')"
            :backdrop="false"
            data-test="logs-search-no-data-histogram"
            class="histogram-empty !min-h-0 !p-2"
          />
        </div>
        <div
          :style="histogramPinStyle"
          :class="[
            'histogram-container histogram-container--pinned-x',
            searchObj.meta.showHistogram
              ? 'histogram-container--visible'
              : 'histogram-container--hidden',
          ]"
          v-else-if="
            searchObj.meta.logsVisualizeToggle !== 'patterns' &&
            searchObj.data.histogram?.errorMsg != '' &&
            searchObj.meta.showHistogram &&
            searchObj.data.histogram.errorCode != -1
          "
        >
          <h6
            class="histogram-error text-center"
            v-if="
              searchObj.data.histogram.errorCode != 0 && searchObj.data.histogram.errorCode != -1
            "
          >
            <OIcon name="warning" size="xs"></OIcon>
            {{ t("logs.searchResult.histogramFetchError") }}
            <OButton
              variant="secondary"
              size="sm"
              @click="toggleErrorDetails"
              data-test="logs-page-histogram-error-details-btn"
              >{{ t("search.histogramErrorBtnLabel") }}</OButton
            ><br />
            <span v-if="disableMoreErrorDetails">
              <SanitizedHtmlRenderer
                data-test="logs-search-histogram-error-message"
                :htmlContent="searchObj.data?.histogram?.errorMsg"
              />
            </span>
          </h6>
          <h6 class="text-center" v-else-if="searchObj.data.histogram.errorCode != -1">
            <SanitizedHtmlRenderer
              data-test="logs-search-histogram-error-message"
              :htmlContent="searchObj.data?.histogram?.errorMsg"
            />
          </h6>
        </div>

        <!-- Pinned breakdown tooltip — teleported to body to avoid stacking context issues -->
        <Teleport to="body">
          <div v-if="pinnedTooltip.visible" class="oo-pin-backdrop" @click="closePinnedTooltip" />
          <div
            v-if="pinnedTooltip.visible"
            class="oo-pin-tooltip bg-surface-base border-border-default text-text-heading border"
            :style="{
              top: pinnedTooltip.y + 'px',
              left: pinnedTooltip.x + 'px',
            }"
            @keydown.esc="closePinnedTooltip"
            tabindex="-1"
          >
            <div class="oo-pin-tooltip__time text-text-secondary">
              {{ pinnedTooltip.timestamp }}
            </div>
            <div v-for="row in pinnedTooltip.rows" :key="row.rawValue" class="oo-pin-tooltip__row">
              <span class="oo-pin-tooltip__dot" :style="{ background: row.color }" />
              <span class="oo-pin-tooltip__name">{{ row.displayLabel }}</span>
              <span class="oo-pin-tooltip__count">{{ formatCount(row.count) }}</span>
              <span class="oo-pin-tooltip__row-actions">
                <span
                  class="oo-pin-tooltip__action oo-pin-tooltip__action--include text-status-info-text"
                  :title="t('logs.searchResult.include')"
                  @click.stop="applyPinnedFilter(row.rawValue, 'include')"
                  >=</span
                >
                <span
                  class="oo-pin-tooltip__action oo-pin-tooltip__action--exclude text-status-error-text"
                  :title="t('logs.searchResult.exclude')"
                  @click.stop="applyPinnedFilter(row.rawValue, 'exclude')"
                  >≠</span
                >
              </span>
            </div>
          </div>
        </Teleport>

        <!-- Logs View -->
        <template v-if="searchObj.meta.logsVisualizeToggle === 'logs'">
          <!-- Missing-stream warning banner -->
          <LogsMissingStreamBanner
            v-if="!searchObj.loading && searchObj.data.missingStreamMessage"
            :message="searchObj.data.missingStreamMessage"
            :no-fts-streams="searchObj.data.freeTextExcluded ?? []"
            :term="noFtsRecoveryTerm"
            :recovery-streams="noFtsRecoverySchemas"
            :selected-streams="searchObj.data.stream.selectedStream"
            @clear-run="$emit('no-fts-clear-run')"
            @field-search="(values) => $emit('no-fts-field-search', values)"
          />
          <!-- VRL function-error banner (collapsible) -->
          <div
            v-if="!searchObj.loading && searchObj?.data?.functionError"
            data-test="log-search-result-function-error"
            class="px-page-edge bg-status-warning-bg py-2 text-xs"
          >
            <button
              type="button"
              class="text-status-warning-text flex cursor-pointer items-center gap-1 border-0 bg-transparent"
              data-test="table-row-expand-menu"
              @click="isFunctionErrorOpen = !isFunctionErrorOpen"
            >
              <OIcon :name="isFunctionErrorOpen ? 'expand-more' : 'chevron-right'" size="sm" />
              {{ t("search.functionErrorLabel") }}
            </button>
            <pre
              v-if="isFunctionErrorOpen"
              class="text-status-warning-text mt-1 break-words whitespace-pre-wrap"
              >{{ functionErrorText(searchObj?.data?.functionError) }}</pre>
          </div>

          <LogsTableSkeleton v-if="showTableSkeleton" />

          <!-- Row/cell actions live in a right-click context menu as well as the
               hover overlay: the overlay can only be offered on columns wide
               enough to host it, while the menu is anchored to the pointer so
               every cell can offer actions. -->
          <OContextMenu @update:open="onContextMenuOpenChange">
            <template #trigger>
              <div class="contents" @contextmenu.capture="handleTableContextMenu">
                <OTable
                  v-show="!showTableSkeleton"
                  ref="searchTableRef"
                  focus-toolbar
                  :columns="tableColumns"
                  :data="tableRows"
                  :wrap="searchObj.meta.toggleSourceWrap"
                  :cell-overflow-tooltip="false"
                  :loading="isResultsSkeleton && !showStaleRows"
                  :streaming="isResultsStreaming || showStaleRows"
                  :data-stale-rows="showStaleRows ? 'true' : undefined"
                  :row-key="logsRowKey"
                  :row-height="logsRowHeight"
                  virtual-scroll
                  skeleton-on-refetch
                  :fill-height="false"
                  :scroll-el="scrollContainerRef"
                  :horizontal-scroll="true"
                  :scroll-margin="0"
                  :default-columns="false"
                  :show-global-filter="false"
                  :frame="false"
                  pagination="none"
                  sorting="none"
                  :enable-column-reorder="true"
                  :pinned-first-column="logsTimestampCol"
                  :enable-column-resize="true"
                  :get-row-status-color="getLogRowStatusColor"
                  :row-class="getLogRowClass"
                  :active-row-index="activeRowIndex"
                  expansion="multiple"
                  :expanded-ids="expandedLogIds"
                  data-test="logs-search-result-logs-table"
                  class="logs-results-otable log-level-rail w-full"
                  :class="[
                    !searchObj.meta.showHistogram ||
                    (searchObj.meta.showHistogram && searchObj.data.histogram.errorCode == -1)
                      ? 'min-h-full!'
                      : 'min-h-[calc(100%-7.75rem)]!',
                    showStaleRows ? 'pointer-events-none' : '',
                    rowsDimmed ? STALE_DIM : '',
                    searchObj.meta.toggleSourceWrap ? 'logs-results-otable--wrap' : '',
                  ]"
                  @update:columnSizes="handleColumnSizesUpdate"
                  @column-order-change="handleColumnOrderUpdate"
                  @close-column="closeColumn"
                  @cell-contextmenu="handleCellContextMenu"
                  @row-click="openLogDetailsByRow"
                  @update:expandedIds="onExpandedLogIdsChange"
                >
                  <!-- Empty slot opts out of OTable's default banner, which would shift the grid on every partition. -->
                  <template #loading-banner />

                  <!-- FTS-highlighted cell content; falls back to the plain value. -->
                  <template
                    v-for="col in tableColumns"
                    :key="col.id"
                    #[`cell-${col.id}`]="{ row, value }"
                  >
                    <span
                      v-if="value === undefined || value === null || value === ''"
                      class="text-text-secondary select-none"
                      data-test="log-row-empty-cell"
                      >—</span
                    >
                    <span
                      v-else-if="logsCellHtml(col.id, row)"
                      class="log-cell-html"
                      :class="severityFieldTextClass(col.id, value)"
                      :data-test="
                        col.id === logsTimestampCol ? 'log-row-timestamp-value' : undefined
                      "
                      v-html="logsCellHtml(col.id, row)"
                    />
                    <span
                      v-else
                      :class="severityFieldTextClass(col.id, value)"
                      :data-test="
                        col.id === logsTimestampCol ? 'log-row-timestamp-value' : undefined
                      "
                      >{{ value }}</span
                    >
                    <span
                      v-if="col.id === logsTimestampCol"
                      class="sr-only select-none"
                      data-test="log-row-severity-sr"
                      >{{ logRowSeveritySrText(row) }}</span
                    >
                  </template>

                  <!-- Per-cell hover actions: AI button on the timestamp cell; copy /
                 add-search-term on closable field cells. -->
                  <template #cell-hover-actions="{ row, column, value, active, menu }">
                    <ODropdown v-if="menu">
                      <template #trigger>
                        <OButton
                          variant="ghost"
                          size="icon-sm"
                          class="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                          :aria-label="t('assistant.entry.rowActions')"
                          data-test="logs-search-result-row-menu"
                        >
                          <OIcon name="more-vert" size="sm" />
                        </OButton>
                      </template>
                      <ODropdownItem
                        icon-left="content-copy"
                        class="max-md:min-h-11 pointer-coarse:min-h-11"
                        data-test="logs-search-result-row-menu-copy"
                        @select="copyLogToClipboard(row)"
                      >
                        {{ t("logs.cellActions.copy") }}
                      </ODropdownItem>
                    </ODropdown>
                    <template v-else-if="active && !contextMenuOpen">
                      <template v-if="column.id === logsTimestampCol">
                        <ToolbarAddToChat
                          v-if="assistantDoorsShown"
                          data-test="logs-search-result-ai-btn"
                          :door="() => logRowDoor(row)"
                          :user-org-key="userOrgKey"
                        />
                      </template>
                      <CellActions
                        v-else-if="showLogCellActions(column, row)"
                        :bound-org="doorBoundOrg"
                        :column="column"
                        :row="row"
                        :value="value"
                        :selected-stream-fields="searchObj.data.stream.selectedStreamFields"
                        :hide-search-term-actions="false"
                        :hide-ai="column.id === 'source'"
                        copy-in-place
                        @add-search-term="addSearchTerm"
                      />
                    </template>
                  </template>

                  <!-- Expanded row → JSON preview -->
                  <template #expansion="{ row }">
                    <div
                      v-if="quickModeHiddenFields(row)"
                      class="text-text-secondary flex items-center gap-2 px-5 pt-1.5 text-xs"
                      data-test="logs-expanded-quick-mode-hint"
                    >
                      <span>
                        {{
                          t("search.quickModeHiddenFields", {
                            shown: quickModeHiddenFields(row)!.shown,
                            total: quickModeHiddenFields(row)!.total,
                          })
                        }}
                      </span>
                      <OButton
                        variant="outline"
                        size="xs"
                        data-test="logs-expanded-quick-mode-off"
                        @click="turnOffQuickMode"
                      >
                        {{ t("search.turnOffQuickMode") }}
                      </OButton>
                    </div>
                    <JsonPreview
                      :value="row"
                      :bound-org="doorBoundOrg"
                      :index="logsRowIndex(row)"
                      class="px-2 py-1.5"
                      mode="expanded"
                      :highlight-query="searchObj.data.highlightQuery"
                      :hide-search-term-actions="false"
                      copy-in-place
                      @add-field-to-table="addFieldToTable"
                      @add-search-term="addSearchTerm"
                      @view-trace="redirectToTraces(row)"
                      @show-correlation="openLogDetailsWithCorrelation"
                    />
                  </template>
                </OTable>
              </div>
            </template>

            <!-- Actions apply to the cell that was right-clicked. `contextCell`
                 is recorded by the table's @cell-contextmenu, which fires before
                 reka-ui opens the menu, so the content is always in sync with
                 the pointer. -->
            <template v-if="contextCell">
              <OContextMenuLabel data-test="log-context-menu-field">
                {{ contextCell.columnId }}
              </OContextMenuLabel>
              <OContextMenuSeparator />

              <OContextMenuItem
                icon-left="content-copy"
                data-test="log-context-menu-copy-value"
                @select="copyLogToClipboard(contextCell.value)"
              >
                {{ t("logs.cellActions.copy") }}
              </OContextMenuItem>

              <OContextMenuItem
                v-if="contextLineLink.kind !== 'hidden'"
                icon-left="link"
                :disabled="contextLineLink.kind === 'disabled'"
                focusable-unavailable
                :description="
                  contextLineLink.kind === 'disabled' ? contextLineLink.reason : undefined
                "
                data-test="log-context-menu-copy-line-link"
                @select="copyLineLink(contextCell.row, 'menu')"
              >
                <span class="min-w-0 flex-1">
                  <OTooltip
                    v-if="contextLineLink.kind === 'disabled'"
                    :content="contextLineLink.reason"
                    side="right"
                  />
                  {{ t("search.linePermalink.copyLinkMenu") }}
                </span>
              </OContextMenuItem>

              <template v-if="contextCellIsStreamField">
                <OContextMenuItem
                  data-test="log-context-menu-include-term"
                  @select="
                    addSearchTerm(
                      contextCell.columnId,
                      toSearchTermValue(contextCell.value),
                      'include',
                    )
                  "
                >
                  <!-- size="sm" matches the registry icons on the other items so
                    the labels line up; the glyph itself is inset because it
                    fills its viewBox edge-to-edge, unlike Material Symbols. -->
                  <template #icon-left>
                    <OIcon name="" size="sm">
                      <EqualIcon class="size-3" />
                    </OIcon>
                  </template>
                  {{ t("logs.cellActions.includeTerm") }}
                </OContextMenuItem>

                <OContextMenuItem
                  data-test="log-context-menu-exclude-term"
                  @select="
                    addSearchTerm(
                      contextCell.columnId,
                      toSearchTermValue(contextCell.value),
                      'exclude',
                    )
                  "
                >
                  <template #icon-left>
                    <OIcon name="" size="sm">
                      <NotEqualIcon class="size-3" />
                    </OIcon>
                  </template>
                  {{ t("logs.cellActions.excludeTerm") }}
                </OContextMenuItem>
              </template>

              <template v-if="assistantDoorsShown">
                <OContextMenuSeparator />
                <AiEntryButton v-bind="logFieldDoor(contextCell)" appearance="menu-item" />
                <AiEntryButton v-bind="logRowDoor(contextCell.row)" appearance="menu-item" />
              </template>
            </template>
          </OContextMenu>
        </template>

        <!-- Patterns View -->
        <div
          v-if="searchObj.meta.logsVisualizeToggle === 'patterns'"
          class="flex h-full flex-col"
          :class="[
            !searchObj.meta.showHistogram ||
            (searchObj.meta.showHistogram && searchObj.data.histogram.errorCode == -1)
              ? 'min-h-full!'
              : 'min-h-[calc(100%-7.75rem)]!',
          ]"
        >
          <div
            v-if="!patternsState?.loading && !patternsStale && patternsWarnings.length"
            role="status"
            data-test="logs-patterns-partial-warning"
            class="px-page-edge bg-status-warning-bg text-status-warning-text py-2 text-xs"
          >
            <div v-for="w in patternsWarnings" :key="w">{{ w }}</div>
          </div>
          <div
            v-if="patternsStale"
            role="status"
            data-test="logs-patterns-stale"
            class="text-text-secondary flex flex-1 items-center justify-center py-10 text-sm"
          >
            {{ t("search.autoRunStaleTooltip") }}
          </div>
          <!-- Patterns List -->
          <PatternList
            v-else
            :patterns="patternsState?.patterns?.patterns || []"
            :loading="patternsState?.loading"
            :error="patternsState?.error"
            :error-status="patternsState?.errorStatus"
            :totalLogsAnalyzed="patternsState?.patterns?.statistics?.total_logs_analyzed"
            :wrap="searchObj.meta.toggleSourceWrap"
            :scroll-target="scrollContainerRef"
            :stream-doc-time-range="streamDocTimeRange"
            :query-window-us="queryWindowUs"
            :window-total="patternWindowTotal"
            @open-details="openPatternDetails"
            @filter-value="addWildcardValueToSearch"
            @jump-to-stream-data="(from, to) => $emit('jump-to-stream-data', from, to)"
          />
        </div>
      </div>
      <!-- end combined scroll area -->

      <ODrawer
        inset-beside
        bleed
        lazy
        data-test="logs-search-result-detail-dialog"
        v-model:open="searchObj.meta.showDetailTab"
        :width="85"
        :title="t('search.rowDetail')"
        :sub-title="drawerSubTitle"
        :return-focus-to="detailReturnFocus"
        @update:open="(v) => !v && (reDrawChart(), endSharedDetail())"
        @after-close="onDetailDrawerAfterClose"
      >
        <DetailTable
          v-if="detailRow"
          :key="'dialog_' + detailOpenSeq"
          :bound-org="doorBoundOrg"
          :model-value="detailRow"
          :stream-type="searchObj.data.stream.streamType"
          :correlation-props="correlationDashboardProps"
          :correlation-loading="correlationLoading"
          :correlation-error="correlationError ?? undefined"
          :initial-tab="detailTableInitialTab"
          class="rounded-default"
          :currentIndex="searchObj.meta.resultGrid.navigation.currentRowIndex ?? -1"
          :totalLength="searchObj.data.queryResults?.hits?.length || 0"
          :has-prev-page="hasPrevPage"
          :has-next-page="hasNextPage"
          :page-loading="!!searchObj.meta.resultGrid.navigation.pendingPageSelection"
          :page-loading-direction="pageLoadingDirection"
          :page-loading-page="searchObj.meta.resultGrid.navigation.pendingPageSelection?.page ?? 0"
          :nav-disabled-reason="navDisabledReason"
          :page-edge-reason="pageEdgeReason"
          :highlight-query="searchObj.data.highlightQuery"
          @showNextDetail="stepLogRow(1, false)"
          @showPrevDetail="stepLogRow(-1, false)"
          @update:tab="onDetailTabChange"
          @add:searchterm="addSearchTerm"
          @remove:searchterm="removeSearchTerm"
          @search:timeboxed="onTimeBoxed"
          @add:table="addFieldToTable"
          @close="onDetailUserClose"
          @view-trace="redirectToTraces(detailRow)"
          @closeTable="closeTable"
          @load-correlation="openCorrelationFromLog"
        />
        <div class="sr-only" aria-live="polite" aria-atomic="true" data-test="logs-detail-nav-live">
          {{ detailNavAnnouncement }}
        </div>
      </ODrawer>

      <!-- eslint-disable local/no-hardcoded-px -- Context-menu coordinates come from MouseEvent client pixels. -->
      <div
        v-if="menuLinkAnchor"
        class="pointer-events-none fixed size-0"
        :style="{ insetInlineStart: `${menuLinkAnchor.x}px`, top: `${menuLinkAnchor.y}px` }"
      >
        <LogLineLinkPopover source="menu" />
      </div>

      <!-- Pattern Details Drawer -->
      <PatternDetailsDialog
        v-model="showPatternDetails"
        :selectedPattern="selectedPattern"
        :totalPatterns="patternNavTotal"
        :filterBlockedReason="
          showPatternDetails ? filterBlockedReason(selectedPattern?.pattern) : null
        "
        @navigate="navigatePatternDetail"
        @filter-value="addWildcardValueToSearch"
        @add-to-search="addPatternToSearch"
        @create-alert="createAlertFromPattern"
      />
      <!-- eslint-enable local/no-hardcoded-px -->
    </div>

    <!-- Correlation Dashboard (for inline expanded logs, opens as separate dialog) -->
    <TelemetryCorrelationDashboard
      v-if="shouldShowInlineDialog"
      mode="dialog"
      :service-name="correlationDashboardProps.serviceName"
      :display-service-name="correlationDashboardProps.displayServiceName"
      :service-display="correlationDashboardProps.serviceDisplay"
      :matched-dimensions="correlationDashboardProps.matchedDimensions"
      :additional-dimensions="correlationDashboardProps.additionalDimensions"
      :matched-set-id="correlationDashboardProps.matchedSetId"
      :chip-dimensions="correlationDashboardProps.chipDimensions"
      :source-event="correlationDashboardProps.sourceEvent"
      :metric-streams="correlationDashboardProps.metricStreams"
      :log-streams="correlationDashboardProps.logStreams"
      :trace-streams="correlationDashboardProps.traceStreams"
      :source-stream="correlationDashboardProps.sourceStream"
      :source-type="correlationDashboardProps.sourceType"
      :available-dimensions="correlationDashboardProps.availableDimensions"
      :fts-fields="correlationDashboardProps.ftsFields"
      :time-range="correlationDashboardProps.timeRange"
      @close="showCorrelation = false"
    />
  </div>
</template>

<script lang="ts">
import { logsPageCount } from "@/utils/logs/pageCount";
import { announceInto } from "@/utils/announceInto";
import {
  computed,
  defineComponent,
  ref,
  onMounted,
  onUpdated,
  onBeforeUnmount,
  defineAsyncComponent,
  watch,
  nextTick,
  type PropType,
  provide,
} from "vue";
import { copyToClipboard } from "@/utils/clipboard";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import { raw, useI18nTyped } from "@/types/i18n";

import { byString } from "../../utils/json";
import { getImageURL, useLocalWrapContent } from "../../utils/zincutils";
import { formatLargeNumber } from "@/utils/formatters";
import { CUSTOM_THEME_NAME, THEME_STORAGE_KEYS } from "@/constants/themes";
import useLogs from "../../composables/useLogs";
import { BREAKDOWN_EMPTY_LABEL, BREAKDOWN_EMPTY_VALUE } from "@/utils/logs/constants";
import { emptyValueFieldType, getEmptyBreakdownFilter } from "@/utils/logs/breakdownFilter";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { useSearchStream } from "@/composables/useLogs/useSearchStream";
import usePatterns from "@/composables/useLogs/usePatterns";
import { usePatternActions } from "@/plugins/logs/patterns/usePatternActions";
import { useAlertCreation } from "@/composables/alerts/useAlertCreation";
import {
  extractConstantsFromPattern,
  FILTER_BLOCKED_MESSAGE,
} from "@/plugins/logs/patterns/patternUtils";
import {
  convertLogData,
  convertStackedLogData,
  formatDate,
  formatCount,
} from "@/utils/logs/convertLogData";
import SanitizedHtmlRenderer from "@/components/SanitizedHtmlRenderer.vue";
import { useRouter } from "vue-router";
import { useSearchAround } from "@/composables/useLogs/searchAround";
import { usePagination } from "@/composables/useLogs/usePagination";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import useStreamFields from "@/composables/useLogs/useStreamFields";
import { searchState } from "@/composables/useLogs/searchState";
import { resolveHistogramView, useSettledSummary } from "@/composables/useLogs/settledResults";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import {
  failPendingPageNavigation,
  logsRowNavAnnouncement,
  onHitsComplete,
  resetRowSelection,
  setPageNavFailureHandler,
} from "@/composables/useLogs/logsRowNav";
import { nextRowTarget } from "@/utils/rowNavigation";
import {
  activePermalink,
  clearColumnsFromUrl,
  clearPermalink,
  columnsFromUrl,
  permalinkHighlightTs,
  permalinkRowIndex,
  searchResultMounts,
  sharedLineRecord,
} from "@/composables/useLogs/useLogPermalink";
import { useLogLineLink, type LineLinkState } from "@/composables/useLogs/useLogLineLink";
import LogLineLinkPopover from "@/plugins/logs/LogLineLinkPopover.vue";
import { traceDetailsLocation } from "@/composables/useLogs/useViewTraceAction";
import { matchDetailRow, trustworthyFields } from "@/utils/logs/detailRowMatch";
import { acceptsPageLoad, type PageLoad, type PendingPageSelection } from "@/utils/pageCrossing";
import { correlationDisplayProps } from "@/types/serviceRef";
import type { TelemetryContext } from "@/utils/telemetryCorrelation";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { buildChipDimensionsFromFilters } from "@/services/service_streams";
import { buildWorkloadChipDimensions } from "@/composables/useMetricSubjectButtons";
import { extractSeverity } from "@/utils/sourceEventSeverity";
import config from "@/aws-exports";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import ToolbarAddToChat from "@/plugins/logs/data-table/ToolbarAddToChat.vue";
import {
  currentUserOrgKey,
  logFieldBuild,
  logRowBuild,
  logsDoorBase,
  rowKeyOf,
  useAssistantDoorShown,
} from "@/plugins/logs/logsDoors";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { functionErrorText } from "@/utils/logs/functionErrorText";
import { quickModeHiddenFieldCount } from "@/utils/query/quickModeFieldList";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OPagination from "@/lib/navigation/Pagination/OPagination.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OContextMenu from "@/lib/overlay/ContextMenu/OContextMenu.vue";
import OContextMenuItem from "@/lib/overlay/ContextMenu/OContextMenuItem.vue";
import OContextMenuLabel from "@/lib/overlay/ContextMenu/OContextMenuLabel.vue";
import OContextMenuSeparator from "@/lib/overlay/ContextMenu/OContextMenuSeparator.vue";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LogsTableSkeleton from "@/plugins/logs/LogsTableSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import CellActions from "@/plugins/logs/data-table/CellActions.vue";
import {
  noFtsRecoveryStreams,
  noFtsRecoveryTerm as recoveryTerm,
} from "@/composables/useLogs/freeTextSearch";
import LogsMissingStreamBanner from "@/plugins/logs/LogsMissingStreamBanner.vue";
import { useLogsHighlighter } from "@/composables/useLogsHighlighter";
import {
  severityFieldTextClass,
  severityStripColor,
  severityRowClass,
} from "@/utils/logs/statusParser";
import useLogSeverity from "@/composables/useLogs/useLogSeverity";
import {
  useDelayedFlag,
  useResultsLoadingIndicator,
} from "@/composables/useLogs/useResultsLoadingIndicator";
import { useSettledValue } from "@/composables/useSettledValue";
import { STALE_DIM, STALE_DIM_DELAY_MS } from "@/lib/styles/motion";
import { isFilterableLogField } from "@/utils/logs/streamNameColumn";
import useBreakpoint from "@/composables/useBreakpoint";
import {
  buildPatternVolumeContext,
  fetchWindowTotal,
  usePatternVolumeCache,
  PATTERN_VOLUME_CACHE,
  type PatternVolumeContext,
} from "./patterns/usePatternVolume";

export default defineComponent({
  name: "SearchResult",
  components: {
    LogLineLinkPopover,
    ORefreshButton,
    OSwitch,
    OButton,
    ODrawer,
    OSpinner,
    OTooltip,
    OSelect,
    OPagination,
    OEmptyState,
    DetailTable: defineAsyncComponent(() => import("./DetailTable.vue")),
    ChartRenderer: defineAsyncComponent(
      () => import("@/components/dashboards/panels/ChartRenderer.vue"),
    ),
    SanitizedHtmlRenderer,
    OTable: defineAsyncComponent(() => import("@/lib/core/Table/OTable.vue")),
    CellActions,
    LogsMissingStreamBanner,
    LogsTableSkeleton,
    ToolbarAddToChat,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    JsonPreview: defineAsyncComponent(() => import("./JsonPreview.vue")),
    TelemetryCorrelationDashboard: defineAsyncComponent(
      () => import("@/plugins/correlation/TelemetryCorrelationDashboard.vue"),
    ),
    PatternList: defineAsyncComponent(() => import("./patterns/PatternList.vue")),
    PatternDetailsDialog: defineAsyncComponent(() => import("./patterns/PatternDetailsDialog.vue")),
    OIcon,
    ODropdown,
    ODropdownItem,
    OContextMenu,
    OContextMenuItem,
    OContextMenuLabel,
    OContextMenuSeparator,
    EqualIcon,
    NotEqualIcon,
    OTag,
  },
  emits: [
    "update:scroll",
    "update:datetime",
    "remove:searchTerm",
    "search:timeboxed",
    "expandlog",
    "update:recordsPerPage",
    "update:columnSizes",
    "run-query",
    "jump-to-stream-data",
    "open-mobile-fields",
    "no-fts-clear-run",
    "no-fts-field-search",
  ],
  props: {
    expandedLogs: {
      type: Array,
      default: () => [],
    },
    streamDocTimeRange: {
      type: Object as PropType<{ min: number; max: number }>,
      default: undefined,
    },
    queryWindowUs: {
      type: Object as PropType<{ start: number; end: number }>,
      default: undefined,
    },
  },
  methods: {
    handleColumnSizesUpdate(newColSizes: any) {
      // Sizes arrive keyed by column id, but persistence stores them as
      // `--col-{id}-size` / `--header-{id}-size` so saved views load back correctly.
      const cssVarSizes: Record<string, number> = {};
      for (const [id, size] of Object.entries(newColSizes || {})) {
        cssVarSizes[`--col-${id}-size`] = size as number;
        cssVarSizes[`--header-${id}-size`] = size as number;
      }
      // colSizes entries are arrays of size-maps keyed by joined stream name.
      const colSizes = this.searchObj.data.resultGrid?.colSizes as Record<
        string,
        Record<string, unknown>[]
      >;
      const prevColSizes =
        colSizes?.[this.searchObj.data.stream.selectedStream.join(",")]?.[0] || {};
      this.searchObj.data.resultGrid.colSizes[this.searchObj.data.stream.selectedStream.join(",")] =
        [
          {
            ...prevColSizes,
            ...cssVarSizes,
          },
        ];
    },
    handleColumnOrderUpdate(newColOrder: string[]) {
      // Here we are checking if the columns are default columns ( _timestamp and source)
      // If selected fields are empty, then we are setting colOrder to empty array as we
      // don't change the order of default columns
      // If you store the colOrder it will create issue when you save the view and load it again
      if (!this.searchObj.data.stream.selectedFields.length) {
        this.searchObj.data.resultGrid.colOrder[
          this.searchObj.data.stream.selectedStream.join(",")
        ] = [];
      } else {
        this.searchObj.data.resultGrid.colOrder[
          this.searchObj.data.stream.selectedStream.join(",")
        ] = [...newColOrder];

        if (newColOrder.length > 0) {
          clearColumnsFromUrl();
          this.searchObj.organizationIdentifier = this.store.state.selectedOrganization.identifier;
          let selectedFields = this.reorderSelectedFields();

          this.searchObj.data.stream.selectedFields = selectedFields.filter(
            (_field) => _field !== (this.store?.state?.zoConfig?.timestamp_column || "_timestamp"),
          );
          this.updatedLocalLogFilterField();
        }
      }
    },

    getPageData(actionType: string) {
      if (this.gridLockReason) return false;
      if (actionType == "prev") {
        if (this.searchObj.data.resultGrid.currentPage > 1) {
          this.searchObj.data.resultGrid.currentPage =
            this.searchObj.data.resultGrid.currentPage - 1;
          this.pageNumberInput = this.searchObj.data.resultGrid.currentPage;
          this.$emit("update:scroll");
          this.scrollTableToTop(0);
        }
      } else if (actionType == "next") {
        if (
          this.searchObj.data.resultGrid.currentPage <=
          Math.round(
            this.searchObj.data.queryResults.total / this.searchObj.meta.resultGrid.rowsPerPage,
          )
        ) {
          this.searchObj.data.resultGrid.currentPage =
            this.searchObj.data.resultGrid.currentPage + 1;
          this.pageNumberInput = this.searchObj.data.resultGrid.currentPage;
          this.$emit("update:scroll");
          this.scrollTableToTop(0);
        }
      } else if (actionType == "recordsPerPage") {
        resetRowSelection(this.searchObj);
        this.searchObj.data.resultGrid.currentPage = 1;
        this.pageNumberInput = this.searchObj.data.resultGrid.currentPage;
        if (this.searchObj.communicationMethod === "streaming") {
          if (this.searchObj.meta.jobId == "") {
            this.refreshPagination();
          } else {
            this.refreshJobPagination();
          }
        } else {
          if (this.searchObj.meta.jobId !== "") {
            this.refreshJobPagination();
          } else {
            this.refreshPartitionPagination(true);
          }
        }
        this.$emit("update:recordsPerPage");
        this.scrollTableToTop(0);
      } else if (actionType == "pageChange") {
        if (!this.changePage(Number(this.pageNumberInput), { fromCrossing: false })) return false;
      }
      return undefined;
    },
    closeColumn(col: any) {
      // Explicit user action — clear the system-pick marker so the result persists.
      this.searchObj.meta.isFtsDefaultColumn = false;
      clearColumnsFromUrl();
      let selectedFields = this.reorderSelectedFields();

      // `col` is the OTable columnDef, which carries `id` but not the original
      // `name`. resultGrid.columns holds column objects, so match on id there and
      // fall back to id for the selectedFields (string) lookup.
      const field = col.name ?? col.id;
      const RGIndex = this.searchObj.data.resultGrid.columns.findIndex((c: any) => c.id === col.id);
      if (RGIndex !== -1) this.searchObj.data.resultGrid.columns.splice(RGIndex, 1);

      const SFIndex = selectedFields.indexOf(field);

      if (SFIndex !== -1) selectedFields.splice(SFIndex, 1);

      this.searchObj.data.stream.selectedFields = selectedFields.filter(
        (_field) => _field !== (this.store?.state?.zoConfig?.timestamp_column || "_timestamp"),
      );

      this.searchObj.organizationIdentifier = this.store.state.selectedOrganization.identifier;
      this.updatedLocalLogFilterField();
    },
    onChartUpdate({ start, end }: { start: any; end: any }) {
      this.searchObj.meta.showDetailTab = false;

      // Store the original time range BEFORE updating datetime (for volume analysis baseline)
      if (start && end && !this.originalTimeRangeBeforeSelection) {
        this.originalTimeRangeBeforeSelection = {
          startTime: this.searchObj.data.datetime.startTime,
          endTime: this.searchObj.data.datetime.endTime,
        };
      }

      this.$emit("update:datetime", { start, end });

      // Track histogram selection for volume analysis
      // Chart emits timestamps in milliseconds, convert to microseconds for OpenObserve
      if (start && end) {
        this.hasHistogramSelection = true;
        this.histogramSelectionRange = {
          start: -1, // Placeholder to indicate time-based selection (not Y-axis)
          end: -1, // Placeholder to indicate time-based selection (not Y-axis)
          timeStart: start * 1000, // Convert ms to microseconds
          timeEnd: end * 1000, // Convert ms to microseconds
        };
      } else {
        this.hasHistogramSelection = false;
        this.histogramSelectionRange = {
          start: 0,
          end: 0,
          timeStart: undefined,
          timeEnd: undefined,
        };
        // Reset original time range when selection is cleared
        this.originalTimeRangeBeforeSelection = null;
      }
    },
    onTimeBoxed(obj: any) {
      clearPermalink();
      this.searchObj.meta.showDetailTab = false;
      resetRowSelection(this.searchObj);
      this.searchObj.data.searchAround.indexTimestamp = obj.key;
      // this.$emit("search:timeboxed", obj);
      this.searchAroundData(obj);
    },
    toggleErrorDetails() {
      this.disableMoreErrorDetails = !this.disableMoreErrorDetails;
    },
  },
  setup(props, { emit }) {
    // Accessing nested JavaScript objects and arrays by string path
    // https://stackoverflow.com/questions/6491463/accessing-nested-javascript-objects-and-arrays-by-string-path
    const { t } = useI18nTyped();
    const store = useStore();
    const { isDark } = useTheme();
    const { isMobile } = useBreakpoint();
    const searchListContainer = ref<HTMLElement | null>(null);

    // Responsive: observe the outer container (reacts to splitter + window resize)
    const containerWidth = ref(9999);
    let containerResizeObserver: ResizeObserver | null = null;
    // match shouldMoveActionsToMenu threshold: 3 pages when narrow, 5 when wide
    const paginationMaxPages = computed(() => (containerWidth.value < 700 ? 3 : 5));

    // The histogram is sticky-left inside the shared scroll container. Sticky
    // alone would stretch it to the full scroll width and mis-size the ECharts
    // canvas, so lock it to the container's visible (client) width instead.
    const histogramPinWidth = ref(0);
    let histogramResizeObserver: ResizeObserver | null = null;
    const histogramPinStyle = computed(() =>
      histogramPinWidth.value ? { width: `${histogramPinWidth.value}px` } : {},
    );
    const syncHistogramPinWidth = () => {
      histogramPinWidth.value = scrollContainerRef.value?.clientWidth ?? 0;
    };

    const noOfRecordsTitle = computed<string>(
      () => (searchObj.data.histogram.chartParams.title as string) || "",
    );

    const patternSummaryText = computed<string>(() => {
      const stats = patternsState.value?.patterns?.statistics;
      if (!stats) return "";
      const patternsFound = stats.total_patterns_found || 0;
      const logsAnalyzed = formatLargeNumber(stats.total_logs_analyzed || 0);
      const totalEvents = searchObj.data.queryResults?.total || stats.total_logs_analyzed || 0;
      const totalEventsStr = totalEvents ? formatLargeNumber(totalEvents) : logsAnalyzed;
      const totalTimeMs =
        (searchObj.data.queryResults?.took || 0) + (stats.extraction_time_ms || 0);
      return t("search.pattern_summary", {
        totalEvents: totalEventsStr,
        patternsFound,
        logsAnalyzed,
        totalTime: totalTimeMs,
      });
    });

    // Builds the logs-mode chips from the histogram's structured values. Read
    // `titleParts`, never the rendered title — parsing that back apart only worked
    // while it was hardcoded English and breaks in every other locale.
    const recordsChips = computed(() => {
      const parts = summaryView.value.parts;
      if (!parts) return null;

      return {
        records: t(isMobile.value ? "search.recordsChipShort" : "search.recordsChip", {
          start: parts.start,
          end: parts.end,
          total: parts.total,
        }),
        time: t("search.tookChip", { took: parts.took }),
        // Label is already translated, the size is data — joined so the pair reads like the title.
        scan: parts.scanLabel != null ? raw(`${parts.scanLabel}: ${parts.scanSize}`) : null,
        parts,
      };
    });

    // "3.00 MB" -> number and unit, so only the number takes the stat weight.
    const splitUnit = (text: string | undefined) => {
      const m = /^(\S+)(\s.*)$/.exec(text ?? "");
      return m ? { value: m[1], unit: m[2] } : { value: text ?? "", unit: "" };
    };

    // Derives structured chip data for patterns mode from raw stats.
    const patternChips = computed(() => {
      const stats = patternsState.value?.patterns?.statistics;
      if (!stats) return null;

      const patternsFound = stats.total_patterns_found || 0;
      // The window's real event count — NOT `total_logs_analyzed`, which is the
      // extraction sample (capped at ~10K). Showing that read as "this window
      // holds 10K events" when it holds millions, and disagreed with the same
      // chip when arriving from the search page.
      const totalEvents = patternWindowTotal.value ?? searchObj.data.queryResults?.total ?? null;
      const totalEventsStr = totalEvents === null ? null : formatLargeNumber(totalEvents);
      const totalTimeMs =
        (searchObj.data.queryResults?.took || 0) + (stats.extraction_time_ms || 0);

      return {
        events: totalEventsStr,
        patterns: patternsFound,
        time: totalTimeMs,
      };
    });
    const scrollPosition = ref(0);
    const rowsPerPageOptions = [10, 25, 50, 100];
    const disableMoreErrorDetails = ref(false);
    const router = useRouter();
    const { searchAroundData } = useSearchAround();
    const { refreshPagination } = useSearchStream(t);
    const { refreshPartitionPagination, refreshJobPagination } = usePagination();
    const { updatedLocalLogFilterField } = logsUtils();
    const { extractFTSFields, filterHitsColumns, updateGridColumns } = useStreamFields();

    const { reorderSelectedFields, getFilterExpressionByFieldType, resolveDefaultColumns } =
      useLogs(t);

    const { searchObj } = searchState();
    const autoRun = useLogsAutoRun();
    const noFtsRecoverySchemas = computed(() =>
      noFtsRecoveryStreams(searchObj, searchObj.data.freeTextExcluded ?? [], store.state.zoConfig),
    );
    const noFtsRecoveryTerm = computed(() => recoveryTerm(searchObj, store.state.zoConfig));

    const gridLockReason = computed(() => {
      if (autoRun.engine.isResultsStale()) return t("search.autoRunStaleTooltip");
      if (autoRun.searchAroundActive()) return t("search.autoRunSearchAroundActive");
      return null;
    });

    // Use separate patterns state (completely isolated from logs)
    const { patternsState } = usePatterns(t);

    const {
      selectedPattern,
      showPatternDetails,
      openPatternDetails,
      navigatePatternDetail,
      navTotal: patternNavTotal,
      addPatternToSearch,
      filterBlockedReason,
      addWildcardValueToSearch,
      buildSinglePatternAlertPrefill,
    } = usePatternActions();

    const { openAlertCreation } = useAlertCreation();

    /**
     * Single-pattern alert creation from the detail drawer. Previously this
     * wrote a sessionStorage payload nothing ever read, so the alert form opened
     * blank; it now goes through the same prefill contract as every other
     * surface.
     */
    const createAlertFromPattern = (pattern: any) => {
      const blocked = filterBlockedReason(pattern);
      const launched = !blocked && openAlertCreation(buildSinglePatternAlertPrefill(pattern));
      if (!launched) {
        toast({
          variant: "warning",
          message: t(
            blocked ? FILTER_BLOCKED_MESSAGE[blocked] : "logs.patternList.alertBroadMatch",
          ),
        });
      }
    };

    // Context the pattern details drawer needs to look up a pattern's
    // window-wide volume, so its Occurrences figure matches the list's `~N`
    // instead of falling back to the much smaller extraction-sample count.
    const patternVolumeContext = computed<PatternVolumeContext | null>(() => {
      // Pattern volume feeds only the patterns view's "N events" figures. Don't
      // build a context (and so don't fire the window-total count query) while the
      // user is on the logs/visualize view — otherwise every logs visit runs a
      // `SELECT count(*)` for a feature that isn't on screen.
      if (searchObj.meta.logsVisualizeToggle !== "patterns") return null;
      return buildPatternVolumeContext({
        orgId: store.state.selectedOrganization?.identifier ?? "",
        streamName: searchObj.data.stream.selectedStream[0],
        window: props.queryWindowUs as { start: number; end: number } | undefined,
        lastQuery: patternsState.value?.lastQuery,
      });
    });

    // Exact event count for the query window, from one aggregate query. Feeds
    // both the "N events" chip and the severity-chip scaling in PatternList, so
    // they can't disagree. Generation-guarded: a slow reply for an earlier
    // window must not overwrite the current one.
    // One volume cache for the whole patterns view. Provided here rather than in
    // PatternList so the details drawer — a sibling of the list, not a child —
    // reads the same entries the rows already fetched. Opening a row is then a
    // cache hit and shows its real count immediately, instead of rendering the
    // extraction-sample figure and swapping it out a moment later.
    const patternVolumeCache = usePatternVolumeCache(patternVolumeContext);
    provide(PATTERN_VOLUME_CACHE, {
      request: patternVolumeCache.request,
      retry: patternVolumeCache.retry,
      get: patternVolumeCache.get,
    });

    const patternWindowTotal = ref<number | null>(null);
    let patternWindowTotalGeneration = 0;
    watch(
      patternVolumeContext,
      async (ctx) => {
        const token = ++patternWindowTotalGeneration;
        patternWindowTotal.value = null;
        if (!ctx) return;
        const total = await fetchWindowTotal(ctx);
        if (token === patternWindowTotalGeneration) {
          patternWindowTotal.value = total;
        }
      },
      { immediate: true },
    );

    const pageNumberInput = ref(1);
    // A reset to page 1 from outside the pager would otherwise leave it on the old page.
    watch(
      () => searchObj.data.resultGrid.currentPage,
      (page) => (pageNumberInput.value = page),
    );
    const totalHeight = ref(0);

    // Histogram brush selection, read by the Drill down page (Index.vue)
    const hasHistogramSelection = ref(false);
    const histogramSelectionRange = ref<{
      start: number;
      end: number;
      timeStart: number | undefined;
      timeEnd: number | undefined;
    }>({
      start: 0,
      end: 0,
      timeStart: undefined,
      timeEnd: undefined,
    });
    const originalTimeRangeBeforeSelection = ref<{
      startTime: number;
      endTime: number;
    } | null>(null);

    const searchTableRef: any = ref(null);
    const scrollContainerRef = ref<HTMLElement | null>(null);
    const histogramRef = ref(null);

    // Correlation dashboard state
    const showCorrelation = ref(false);
    const correlationContext = ref<TelemetryContext | null>(null);
    const correlationDashboardProps = ref<any>(null);
    const correlationLoading = ref(false);
    const correlationError = ref<string | null>(null);
    const detailTableInitialTab = ref<string>("json");
    const {
      findRelatedTelemetry,
      semanticGroups,
      noMatch: correlationNoMatch,
      error: serviceCorrelationError,
    } = useServiceCorrelation();

    // Flag to prevent duplicate correlation API calls
    const correlationFetchInProgress = ref(false);
    const { locked: correlationLicenseLocked } = useLicenseLock("correlation");

    const shouldShowInlineDialog = computed(() => {
      return (
        showCorrelation.value && correlationDashboardProps.value && !searchObj.meta.showDetailTab
      );
    });

    const patternsColumns = [
      {
        accessorKey: "pattern_id",
        header: raw("#"),
        id: "index",
        size: 60,
        cell: (info: any) => info.row.index + 1,
        meta: {
          closable: false,
          showWrap: false,
        },
      },
      {
        accessorKey: "template",
        header: t("search.patternTemplate"),
        id: "template",
        cell: (info: any) => info.getValue(),
        size: 500,
        meta: {
          closable: false,
          showWrap: true,
        },
      },
      {
        accessorKey: "frequency",
        header: t("search.patternCount"),
        id: "frequency",
        size: 100,
        cell: (info: any) => `${info.getValue()} (${info.row.original.percentage.toFixed(1)}%)`,
        meta: {
          closable: false,
          showWrap: false,
        },
      },
      {
        accessorKey: "examples",
        header: t("search.patternExampleLog"),
        id: "example",
        size: 400,
        cell: (info: any) => {
          const examples = info.getValue();
          if (examples && examples.length > 0) {
            const msg = examples[0].log_message;
            return msg.length > 200 ? msg.substring(0, 200) + "..." : msg;
          }
          return "";
        },
        meta: {
          closable: false,
          showWrap: false,
        },
      },
    ];

    const plotChart: any = ref({});

    // Debounce timer for custom color picker changes
    let debounceTimer: any = null;

    // Watch for theme color changes in localStorage
    const handleThemeColorChange = () => {
      closeStalePinnedTooltip();
      const currentMode = isDark.value ? "dark" : "light";
      const appliedThemeName = localStorage.getItem(THEME_STORAGE_KEYS[currentMode].appliedName);

      // Custom color: user may be dragging the picker — debounce to avoid jank
      if (appliedThemeName === CUSTOM_THEME_NAME) {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          closeStalePinnedTooltip();
          reDrawChart();
        }, 300);
      } else {
        // Predefined / default theme applied - re-render immediately
        if (debounceTimer) clearTimeout(debounceTimer);
        reDrawChart();
      }
    };

    // Re-render stacked chart with correct palette when dark/light mode switches
    watch(
      () => isDark.value,
      () => {
        closeStalePinnedTooltip();
        reDrawChart();
      },
    );

    // Pinned tooltip — frozen on bar click so user can explore and select
    const pinnedTooltip = ref<{
      visible: boolean;
      x: number;
      y: number;
      field: string;
      timestamp: string;
      rows: {
        displayLabel: string;
        rawValue: string;
        count: number;
        color: string;
      }[];
    }>({
      visible: false,
      x: 0,
      y: 0,
      field: "",
      timestamp: "",
      rows: [],
    });

    const histogramChart: any = ref(null);

    // ECharts sizes its canvas from the element it was mounted into, and only
    // re-measures when told to. The histogram wrapper is locked to an explicit
    // pixel width (histogramPinStyle), so a viewport change — docking or
    // undocking devtools, for instance — moves the box underneath a canvas that
    // never hears about it, and the chart is left at the old size. ECharts' own
    // window-resize handler is no help: it fires before the new width has been
    // applied, so it re-measures the stale box.
    //
    // Watching the chart's own element removes the ordering problem entirely —
    // the observer fires once the new box is real, whatever caused it.
    const histogramChartWrap = ref<HTMLElement | null>(null);
    let chartResizeObserver: ResizeObserver | null = null;

    watch(histogramChartWrap, (el) => {
      chartResizeObserver?.disconnect();
      chartResizeObserver = null;
      if (!el) return;
      chartResizeObserver = new ResizeObserver(() => histogramChart.value?.chart?.resize());
      chartResizeObserver.observe(el);
    });

    const closePinnedTooltip = () => {
      pinnedTooltip.value.visible = false;
      // Restore tooltip mouse tracking
      histogramChart.value?.chart?.setOption({ tooltip: { triggerOn: "mousemove|click" } }, false);
    };

    // Pinned row dots copy series colors at click time, so a theme change would leave them stale.
    const closeStalePinnedTooltip = () => {
      if (pinnedTooltip.value.visible) closePinnedTooltip();
    };

    const onHistogramAreaClick = (event: MouseEvent) => {
      const { breakdownField, breakdownSeries, xData } = searchObj.data.histogram;
      if (!breakdownSeries?.size || !xData?.length) return;

      const eChart = histogramChart.value?.chart;
      if (!eChart) return;

      // Convert click pixel to nearest data index
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const pixelX = event.clientX - rect.left;
      const pixelY = event.clientY - rect.top;

      // Ignore clicks outside the plot area (e.g. legend items)
      if (!eChart.containPixel("grid", [pixelX, pixelY])) return;

      const dataPoint = eChart.convertFromPixel({ seriesIndex: 0 }, [pixelX, pixelY]);
      if (!dataPoint) return;

      const clickedTs: number = dataPoint[0];
      let dataIndex = 0;
      let minDiff = Infinity;
      (xData as number[]).forEach((ts: number, i: number) => {
        const diff = Math.abs(ts - clickedTs);
        if (diff < minDiff) {
          minDiff = diff;
          dataIndex = i;
        }
      });

      const timestamp = formatDate(new Date(xData[dataIndex]));

      const plotSeries = plotChart.value?.options?.series ?? [];
      const rows = [...breakdownSeries.entries()].map(([category, counts], index) => {
        // Explicit check so a numeric 0 stays a real category; the label must match the source exactly.
        const label =
          category === null || category === undefined || category === BREAKDOWN_EMPTY_VALUE
            ? BREAKDOWN_EMPTY_LABEL
            : String(category);
        const rawValue = label === BREAKDOWN_EMPTY_LABEL ? BREAKDOWN_EMPTY_VALUE : label;
        // Series follow breakdownSeries order; the index separates the empty group from a literal "(empty)" value.
        const matchedSeries =
          plotSeries[index]?.name === label
            ? plotSeries[index]
            : plotSeries.find((s: any) => s.name === label);
        return {
          // label stays the sentinel because it is matched against the ECharts series name
          displayLabel: label === BREAKDOWN_EMPTY_LABEL ? t("logs.searchResult.emptyValue") : label,
          rawValue,
          count: (counts as number[])[dataIndex] ?? 0,
          color: matchedSeries?.itemStyle?.color ?? "#888",
        };
      });

      const margin = 10;
      const panelW = 250;
      // Cap panel height at the viewport so placement math stays valid even
      // for high-cardinality breakdowns. Actual scroll is handled in CSS.
      const panelH = Math.min(rows.length * 28 + 60, window.innerHeight - 2 * margin);
      const x = Math.min(event.clientX + margin, window.innerWidth - panelW - margin);
      const y = Math.max(
        margin,
        Math.min(event.clientY + margin, window.innerHeight - panelH - margin),
      );

      pinnedTooltip.value = {
        visible: true,
        x,
        y,
        field: breakdownField ?? "",
        timestamp,
        rows,
      };

      eChart.dispatchAction({ type: "hideTip" });
      eChart.setOption({ tooltip: { triggerOn: "none" } }, false);
    };

    const applyPinnedFilter = (rawValue: string, action: "include" | "exclude") => {
      const field = pinnedTooltip.value.field;
      if (!field) return;
      if (rawValue === BREAKDOWN_EMPTY_VALUE) {
        const quote = (f: string) =>
          searchObj.meta.sqlMode === true ? quoteSqlIdentifierIfNeeded(f) : f;
        const fieldType = emptyValueFieldType(
          field,
          searchObj.data.stream.selectedStreamFields.find(
            (f: { name: string; dataType?: string }) => f.name === field,
          )?.dataType,
          searchObj.data.streamResults?.list ?? [],
          searchObj.data.stream.selectedStream,
        );
        searchObj.data.stream.addToFilterMode = "append";
        searchObj.data.stream.addToFilter = getEmptyBreakdownFilter(
          field,
          action,
          quote,
          fieldType,
        );
        return;
      }
      addSearchTerm(field, rawValue, action);
    };

    onMounted(() => {
      reDrawChart();
      window.addEventListener("themeColorChanged", handleThemeColorChange);

      // Observe the outer container so breakpoints respond to splitter + window resize
      if (searchListContainer.value) {
        containerWidth.value = searchListContainer.value.getBoundingClientRect().width;
        containerResizeObserver = new ResizeObserver((entries) => {
          containerWidth.value = entries[0]?.contentRect.width ?? 0;
        });
        containerResizeObserver.observe(searchListContainer.value);
      }

      if (scrollContainerRef.value) {
        syncHistogramPinWidth();
        histogramResizeObserver = new ResizeObserver(syncHistogramPinWidth);
        histogramResizeObserver.observe(scrollContainerRef.value);
      }
    });

    onBeforeUnmount(() => {
      window.removeEventListener("themeColorChanged", handleThemeColorChange);
      containerResizeObserver?.disconnect();
      histogramResizeObserver?.disconnect();
      chartResizeObserver?.disconnect();
      // Clear any pending debounce timer
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
    });

    onUpdated(() => {
      pageNumberInput.value = searchObj.data.resultGrid.currentPage;
    });

    // Patterns are kept in memory when switching views and only cleared on explicit search
    // This allows users to toggle between logs/patterns/visualize without losing pattern data

    const columnSizes = ref({});

    const reDrawChart = () => {
      if (
        Object.prototype.hasOwnProperty.call(searchObj.data.histogram, "xData") &&
        searchObj.data.histogram.xData.length > 0
      ) {
        const { xData, yData, breakdownSeries, chartParams, breakdownField } =
          searchObj.data.histogram;

        if (breakdownSeries && breakdownSeries.size > 0) {
          plotChart.value = convertStackedLogData(
            xData,
            breakdownSeries,
            { ...chartParams, breakdownField: breakdownField ?? null, modern: true },
            isDark.value,
          );
        } else {
          plotChart.value = convertLogData(xData, yData, {
            ...chartParams,
            modern: true,
          });
        }
        // An animated first paint grows the bars out of empty axes, which reads as another flicker.
        if (plotChart.value?.options) plotChart.value.options.animation = false;
      }
    };

    const toggleFieldList = () => {
      searchObj.meta.showFields = !searchObj.meta.showFields;
      nextTick(() => {
        if (searchObj.meta.showHistogram) reDrawChart();
      });
    };

    const changeMaxRecordToReturn = () => {
      // searchObj.meta.resultGrid.pagination.rowsPerPage = val;
    };

    const openLogDetails = (_row: any, index: number) => {
      if (!openDetail({ index }, { tab: "json" })) return;
      searchObj.meta.resultGrid.navigation.selectionActive = true;
      scrollRowIntoView(index);

      // Prepare correlation context (but don't open panel automatically)
      const logData = detailRow.value;
      if (logData) {
        correlationContext.value = {
          timestamp: logData._timestamp || Date.now() * 1000,
          fields: logData,
        };
      }
    };

    const openLogDetailsWithCorrelation = (row: any) => {
      // If sidebar is already open, we already know the index
      if (searchObj.meta.showDetailTab) {
        // Just set the tab and load correlation data
        detailTableInitialTab.value = "correlated-logs";
        openCorrelationFromLog(row);
        return;
      }

      const index = logsRowIndex(row);
      if (index < 0) {
        console.error("[SearchResult] Could not find flex index for correlation", {
          hitsCount: searchObj.data.queryResults?.hits?.length,
        });
        return;
      }

      openDetail({ index }, { tab: "correlated-logs" });
      searchObj.meta.resultGrid.navigation.selectionActive = true;

      // Load correlation data
      openCorrelationFromLog(row);
    };

    const openCorrelationPanel = () => {
      showCorrelation.value = true;
    };

    const openCorrelationFromLog = async (logData: any) => {
      // Prevent duplicate calls - if a fetch is already in progress, skip
      if (correlationFetchInProgress.value || correlationLicenseLocked.value) {
        return;
      }

      try {
        correlationFetchInProgress.value = true;
        correlationLoading.value = true;
        correlationError.value = null; // Clear any previous error

        // Set the correlation context from the log data
        const context: TelemetryContext = {
          timestamp: logData._timestamp || Date.now() * 1000,
          fields: logData,
        };
        correlationContext.value = context;

        // Calculate time range: ±5 minutes from log timestamp
        // context.timestamp is in microseconds - pass microseconds directly (like TracesAnalysisDashboard)
        const timeWindowMicros = 5 * 60 * 1000000; // 5 minutes in microseconds
        const startTimeMicros = context.timestamp - timeWindowMicros;
        let endTimeMicros = context.timestamp + timeWindowMicros;

        // Cap end time to current UTC time (never allow future timestamps)
        const currentTimeMicros = Date.now() * 1000; // Current time in microseconds
        if (endTimeMicros > currentTimeMicros) {
          endTimeMicros = currentTimeMicros;
        }

        // Fetch correlation data
        const result = await findRelatedTelemetry(
          context,
          "logs",
          5, // 5 minute time window
          searchObj.data.stream.selectedStream[0],
          { start: startTimeMicros, end: endTimeMicros },
        );

        if (!result) {
          console.warn("[SearchResult] No correlation result returned");
          // F28: only claim "no matching service" when the API actually
          // returned no-match; a genuine failure (403, network, …) keeps its
          // own message instead of being aliased to no-match.
          correlationError.value = correlationNoMatch.value
            ? t("logs.searchResult.noMatchingService")
            : serviceCorrelationError.value || t("logs.searchResult.unableToRetrieveCorrelation");
          return;
        }

        if (!result.correlationData) {
          console.warn("[SearchResult] No correlation data in result");
          correlationError.value = t("logs.searchResult.unableToRetrieveCorrelation");
          return;
        }

        // Prepare props for the dashboard
        // Extract FTS fields from stream settings
        const ftsFields =
          searchObj.data.stream.selectedStreamFields
            ?.filter((field: any) => field.ftsKey === true)
            .map((field: any) => field.name) || [];

        // Always set correlation props, even if metrics array is empty
        // This prevents re-fetching when switching between tabs
        //
        // v2: backend returns per-stream actual field names in StreamInfo.filters
        // Use log stream filters as matchedDimensions (actual field names for source stream)
        const logFilters = result.correlationData.related_streams.logs?.[0]?.filters || {};
        const actualMatchedDimensions =
          Object.keys(logFilters).length > 0
            ? logFilters
            : result.correlationData.matched_dimensions;

        const sourceEvent = {
          timestamp: logData._timestamp,
          severity: extractSeverity(logData) ?? undefined,
          message: logData.body || logData.message || logData.log || logData.msg,
        };

        correlationDashboardProps.value = {
          serviceName: result.correlationData.service_name,
          ...correlationDisplayProps(result.correlationData),
          matchedDimensions: actualMatchedDimensions,
          additionalDimensions: {},
          matchedSetId: result.correlationData.matched_set_id,
          // Chip dimensions derived from actual per-stream filters returned by
          // _correlate. Only fields that appear in StreamInfo.filters are shown,
          // ensuring every chip corresponds to a real SQL WHERE condition.
          chipDimensions: {
            ...buildChipDimensionsFromFilters(result.correlationData, semanticGroups.value),
            // Subject dims (semantic IDs) for metrics tab subject chips (Pod, Node, Host…).
            // Keyed by semantic ID so unifiedChips recognises them as kind="subject".
            ...buildWorkloadChipDimensions(
              result.correlationData.matched_set_id,
              semanticGroups.value,
              logData,
            ),
          },
          sourceEvent,
          metricStreams: result.correlationData.related_streams.metrics || [],
          logStreams: result.correlationData.related_streams.logs || [],
          traceStreams: result.correlationData.related_streams.traces || [],
          sourceStream: searchObj.data.stream.selectedStream[0],
          sourceType: "logs",
          // Use log stream filters and log record as availableDimensions for field name resolution and traceId extraction
          availableDimensions: { ...logFilters, ...context.fields },
          // Lets filter edits resolve across streams that alias the same
          // semantic group under different field names (F35).
          semanticGroups: semanticGroups.value,
          ftsFields: ftsFields, // Full text search fields for trace_id extraction from log body
          timeRange: {
            startTime: startTimeMicros,
            endTime: endTimeMicros,
          },
        };

        // For inline expanded logs, open the correlation dashboard as a dialog
        // For DetailTable drawer, the data is passed via props (tabs are already visible)
        if (!searchObj.meta.showDetailTab) {
          showCorrelation.value = true;
        }
      } catch (err: any) {
        console.error("[SearchResult] Error in openCorrelationFromLog:", err);
        correlationError.value = t("logs.searchResult.correlationError", {
          error: err.message || err,
        });
        correlationDashboardProps.value = null;
      } finally {
        correlationLoading.value = false;
        correlationFetchInProgress.value = false;
      }
    };

    const clearCorrelationState = () => {
      correlationDashboardProps.value = null;
      correlationLoading.value = false;
      correlationError.value = null;
    };

    const navigation = () => searchObj.meta.resultGrid.navigation;
    const hitsList = (): any[] => searchObj.data.queryResults?.hits ?? [];
    const detailRow = ref<Record<string, any> | null>(null);
    const detailOpenSeq = ref(0);
    const detailActiveTab = ref("json");
    const rowNavAnnouncement = logsRowNavAnnouncement;
    const detailNavAnnouncement = ref("");
    let afterCloseAnnouncement: string | null = null;
    let crossingFromClosedDrawer = false;

    const currentPage = computed(() => Number(searchObj.data.resultGrid.currentPage) || 1);
    const pageCount = computed(() =>
      Math.max(
        1,
        logsPageCount(
          searchObj.communicationMethod,
          searchObj.meta.jobId,
          searchObj.data.queryResults,
        ) || 0,
      ),
    );
    const searchAroundShown = () => searchObj.data.searchAround?.indexTimestamp > 0;
    const autoRefreshOn = () => Number(searchObj.meta.refreshInterval ?? 0) > 0;
    // The histogram response lands frames before ECharts paints it, so the run settles on the paint.
    const CHART_PAINT_WAIT_MS = 1500;
    const chartPaintPending = ref(false);
    const streamPainted = ref(false);
    const hasPlotChart = () => Object.keys(plotChart.value ?? {}).length > 0;
    let chartPaintTimer: ReturnType<typeof setTimeout> | undefined;
    const settleChartPaint = () => {
      clearTimeout(chartPaintTimer);
      chartPaintPending.value = false;
    };
    // Sync, so the summary never settles in the gap between the response and the redraw.
    watch(
      () => !!searchObj.loadingHistogram,
      (loadingNow, loadingBefore) => {
        settleChartPaint();
        if (loadingNow && !loadingBefore) streamPainted.value = !hasPlotChart();
        if (!loadingBefore || loadingNow || !searchObj.meta.showHistogram || autoRefreshOn())
          return;
        chartPaintPending.value = true;
        chartPaintTimer = setTimeout(settleChartPaint, CHART_PAINT_WAIT_MS);
      },
      { flush: "sync" },
    );
    // A replacing run can keep loadingHistogram true, so a run's cleared points also start a new stream.
    watch(
      () => (searchObj.data.histogram?.xData?.length ?? 0) === 0,
      (cleared) => {
        if (cleared) streamPainted.value = !hasPlotChart();
      },
      { flush: "sync" },
    );
    const histogramSettling = computed(
      () => !!searchObj.loadingHistogram || chartPaintPending.value,
    );
    const summaryView = useSettledSummary(() => ({
      loading: !!searchObj.loading,
      loadingHistogram: histogramSettling.value,
      parts: searchObj.data.histogram.chartParams.titleParts,
      // Search-around clears the chips on purpose, so its rows must not wait for parts that never come.
      hasHits: (searchObj.data.queryResults?.hits?.length ?? 0) > 0 && !searchAroundShown(),
      failed: !!searchObj.data.errorMsg,
      pageCount: pageCount.value,
    }));
    const summaryDimmed = useDelayedFlag(
      () => summaryView.value.updating && !autoRefreshOn(),
      STALE_DIM_DELAY_MS,
    );
    // One bar spans the rows and the histogram: once the rows finish it holds full until the histogram lands, so it never refills.
    const rowsDoneFirst = ref(false);
    watch(
      () => searchObj.loading,
      (loading, wasLoading) => {
        rowsDoneFirst.value = !!wasLoading && !loading && !!searchObj.loadingHistogram;
      },
    );
    const runProgressPercentage = computed(() => {
      if (searchObj.loading) return searchObj.loadingProgressPercentage || 0;
      if (rowsDoneFirst.value) return 100;
      return searchObj.loadingHistogram
        ? searchObj.loadingHistogramProgressPercentage || 0
        : searchObj.loadingProgressPercentage || 0;
    });
    const histogramView = computed(() =>
      resolveHistogramView({
        showHistogram: !!searchObj.meta.showHistogram,
        hasChart: hasPlotChart(),
        loading: !!searchObj.loading,
        loadingHistogram: !!searchObj.loadingHistogram,
        histogramPoints: searchObj.data.histogram?.xData?.length ?? 0,
        liveMode: autoRefreshOn(),
        streamPainted: streamPainted.value,
      }),
    );
    const histogramDimmed = useDelayedFlag(
      () => histogramView.value.stale || (chartPaintPending.value && !streamPainted.value),
      STALE_DIM_DELAY_MS,
    );
    const histogramPainted = ref(false);
    const onHistogramFinished = () => {
      histogramPainted.value = true;
    };
    // A paint with no points of the new run is the previous chart redrawn, so it must not undim it.
    const onHistogramPainted = () => {
      if (!searchObj.data.histogram?.xData?.length) return;
      streamPainted.value = true;
      if (chartPaintPending.value) settleChartPaint();
    };
    let histogramPaintFrame = 0;
    // Reveal on "finished" so the bars never grow from empty axes; the frame cap only guards a lost event.
    const revealHistogramIfNeverFinished = (frame = 0) => {
      histogramPaintFrame = requestAnimationFrame(() => {
        if (histogramPainted.value) return;
        if (frame >= 90) histogramPainted.value = true;
        else revealHistogramIfNeverFinished(frame + 1);
      });
    };
    watch(
      () => histogramView.value.phase === "chart",
      (shown) => {
        cancelAnimationFrame(histogramPaintFrame);
        histogramPainted.value = false;
        if (shown) revealHistogramIfNeverFinished();
      },
      { immediate: true },
    );
    watch(
      () => !!searchObj.loadingHistogram,
      (loadingNow, loadingBefore) => {
        if (loadingBefore && !loadingNow && searchObj.meta.showHistogram) reDrawChart();
        const chartComing =
          histogramView.value.phase === "chart" &&
          searchObj.meta.logsVisualizeToggle !== "patterns" &&
          !searchObj.data.histogram?.errorMsg &&
          searchObj.data.histogram?.errorCode != -1;
        if (!chartComing) settleChartPaint();
      },
    );
    onBeforeUnmount(() => {
      cancelAnimationFrame(histogramPaintFrame);
      clearTimeout(chartPaintTimer);
    });
    const canChangePage = computed(
      () =>
        !!searchObj.meta.resultGrid.showPagination &&
        !autoRefreshOn() &&
        !searchAroundShown() &&
        !gridLockReason.value,
    );
    const hasNextPage = computed(() => canChangePage.value && currentPage.value < pageCount.value);
    const hasPrevPage = computed(() => canChangePage.value && currentPage.value > 1);
    const hitsSettled = () => searchObj.data.resultGrid.hitsSettled !== false && !searchObj.loading;

    const activeRowIndex = computed(() =>
      navigation().selectionActive ? (navigation().currentRowIndex ?? null) : null,
    );

    const pageEdgeReason = computed(() => {
      if (searchAroundShown()) return t("search.autoRunSearchAroundActive");
      if (!searchObj.meta.resultGrid.showPagination) return null;
      if (autoRefreshOn()) return t("logs.rowNav.autoRefreshEdge");
      if (autoRun.engine.isResultsStale()) return t("search.autoRunStaleTooltip");
      return null;
    });

    const detailIsShared = ref(false);

    const navDisabledReason = computed<"resultsChanged" | "notInPage" | "loading" | null>(() => {
      if (navigation().pendingPageSelection) return null;
      if (!hitsSettled()) return "loading";
      if (navigation().currentRowIndex === null || navigation().currentRowIndex === undefined) {
        return detailIsShared.value ? "notInPage" : "resultsChanged";
      }
      return null;
    });

    const pageLoadingDirection = computed<"next" | "prev" | null>(() => {
      const pending = navigation().pendingPageSelection;
      if (!pending) return null;
      return pending.position === "first" ? "next" : "prev";
    });

    const drawerSubTitle = computed(() => {
      const pending = navigation().pendingPageSelection;
      if (pending) return t("logs.rowNav.loadingPage", { page: pending.page });
      const index = navigation().currentRowIndex;
      if (index === null || index === undefined || !hitsList().length) return undefined;
      return t("logs.rowNav.positionLabel", {
        row: index + 1,
        count: hitsList().length,
        page: currentPage.value,
      });
    });

    const resultsRowElement = (index: number): HTMLElement | null =>
      searchListContainer.value?.querySelector<HTMLElement>(
        `[data-test="logs-search-result-logs-table"] [data-test="o2-table-row-${index}"]`,
      ) ?? null;

    const detailReturnFocus = (): HTMLElement | null => {
      const index = navigation().currentRowIndex;
      return index === null || index === undefined ? null : resultsRowElement(index);
    };

    const announce = (message: string) =>
      announceInto(
        searchObj.meta.showDetailTab ? detailNavAnnouncement : rowNavAnnouncement,
        message,
      );

    const announcePosition = (index: number) =>
      announce(
        t("logs.rowNav.position", {
          row: index + 1,
          count: hitsList().length,
          page: currentPage.value,
        }),
      );

    const scrollRowIntoView = (index: number) => {
      nextTick(() => {
        const row = resultsRowElement(index);
        const scroller = scrollContainerRef.value;
        if (!row || !scroller) return;
        const header = searchListContainer.value?.querySelector<HTMLElement>(
          '[data-test="logs-search-result-logs-table"] [data-test="o2-table-header"]',
        );
        const viewTop = scroller.getBoundingClientRect().top + scroller.clientTop;
        const top = Math.max(viewTop, header?.getBoundingClientRect().bottom ?? viewTop);
        const bottom = viewTop + scroller.clientHeight;
        const rect = row.getBoundingClientRect();
        if (rect.top < top) scroller.scrollTop -= top - rect.top;
        else if (rect.bottom > bottom) scroller.scrollTop += rect.bottom - bottom;
      });
    };

    const clearRowSelection = () => {
      navigation().selectionActive = false;
      navigation().currentRowIndex = null;
    };

    const openDetail = (
      target: { index: number } | { record: Record<string, any> },
      options: { origin?: "user" | "permalink" | "crossing"; tab?: string } = {},
    ): boolean => {
      let record: Record<string, any> | undefined;
      let index: number | null = null;
      if ("index" in target) {
        record = hitsList()[target.index];
        index = target.index;
      } else {
        record = target.record;
      }
      if (!record) return false;
      const origin = options.origin ?? "user";
      if (origin !== "permalink" && activePermalink.value) clearPermalink();
      detailIsShared.value = origin === "permalink";
      if (origin !== "crossing") navigation().pendingPageSelection = null;
      const tab =
        options.tab ?? (searchObj.meta.showDetailTab ? detailTableInitialTab.value : "json");
      detailRow.value = { ...record };
      navigation().currentRowIndex = index;
      detailOpenSeq.value += 1;
      detailTableInitialTab.value = tab;
      detailActiveTab.value = tab;
      searchObj.meta.showDetailTab = true;
      return true;
    };

    const onDetailTabChange = (tab: string) => {
      detailActiveTab.value = tab;
      if (tab === "json" || tab === "table") detailTableInitialTab.value = tab;
    };

    const isOtherDialogOpen = () =>
      Array.from(document.querySelectorAll('[role="dialog"][data-state="open"]')).some(
        (el) => !el.matches('[data-test="logs-search-result-detail-dialog"]'),
      );

    const focusedResultsRow = (): number | null => {
      const active = document.activeElement as HTMLElement | null;
      const table = searchListContainer.value?.querySelector(
        '[data-test="logs-search-result-logs-table"]',
      );
      const row = active?.closest?.<HTMLElement>('[data-test^="o2-table-row-"]');
      if (!table || !row || !table.contains(row)) return null;
      const match = /^o2-table-row-(\d+)$/.exec(row.dataset.test ?? "");
      return match ? Number(match[1]) : null;
    };

    const resolveAnchor = (): number | null => {
      if (searchObj.meta.showDetailTab) return navigation().currentRowIndex ?? null;
      const focused = focusedResultsRow();
      if (focused !== null) return focused;
      if (navigation().selectionActive) return navigation().currentRowIndex ?? null;
      if (searchAroundShown()) {
        const ts = searchObj.data.searchAround.indexTimestamp;
        const index = hitsList().findIndex((hit) => hit[logsTimestampCol.value] === ts);
        return index >= 0 ? index : null;
      }
      return null;
    };

    const edgeMessage = (edge: "first" | "last", direction: 1 | -1): string => {
      const morePages =
        searchObj.meta.resultGrid.showPagination &&
        !searchAroundShown() &&
        (direction === 1 ? currentPage.value < pageCount.value : currentPage.value > 1);
      if (morePages && pageEdgeReason.value) return pageEdgeReason.value;
      return edge === "last" ? t("traces.rowNav.lastResult") : t("traces.rowNav.firstResult");
    };

    const changePage = (page: number, options: { fromCrossing?: boolean } = {}): boolean => {
      if (gridLockReason.value) return false;
      const results = searchObj.data.queryResults;
      if (
        searchObj.meta.jobId !== "" &&
        (results.paginations === null || results.paginations === undefined)
      )
        results.pagination = [];
      const maxPages = logsPageCount(searchObj.communicationMethod, searchObj.meta.jobId, results);
      if (page > Math.ceil(maxPages ?? Number.NaN) && searchObj.meta.jobId === "") {
        toast({ variant: "error", message: t("logs.searchResult.pageOutOfRange"), timeout: 1000 });
        pageNumberInput.value = searchObj.data.resultGrid.currentPage;
        return false;
      }
      if (!options.fromCrossing) resetRowSelection(searchObj);
      searchObj.data.resultGrid.currentPage = page;
      pageNumberInput.value = page;
      emit("update:scroll");
      scrollTableToTop(0);
      return true;
    };

    const startCrossing = (page: number, position: "first" | "last") => {
      crossingFromClosedDrawer = !searchObj.meta.showDetailTab;
      navigation().pendingPageSelection = { page, position, requestId: null };
      announce(t("logs.rowNav.loadingPageAnnouncement", { page }));
      const sent = changePage(page, { fromCrossing: true });
      if (navigation().pendingPageSelection?.requestId === null) {
        failPendingPageNavigation(searchObj, { quiet: !sent });
      }
    };

    const stepLogRow = (direction: 1 | -1, isRepeat = false) => {
      if (searchObj.meta.logsVisualizeToggle !== "logs") return;
      if (!hitsSettled() || navigation().pendingPageSelection) return;
      if (isOtherDialogOpen()) return;
      const hits = hitsList();
      if (!hits.length) return;
      if (searchObj.meta.showDetailTab && detailActiveTab.value.startsWith("correlated-")) return;
      const target = nextRowTarget({
        anchor: resolveAnchor(),
        count: hits.length,
        direction,
        page: currentPage.value,
        pageCount: pageCount.value,
        canChangePage: canChangePage.value,
        isRepeat,
      });
      if (target.kind === "select") {
        if (!openDetail({ index: target.index })) return;
        navigation().selectionActive = true;
        clearCorrelationState();
        scrollRowIntoView(target.index);
        announcePosition(target.index);
      } else if (target.kind === "page") {
        startCrossing(target.page, target.position);
      } else if (target.kind === "edge") {
        announce(edgeMessage(target.edge, direction));
      }
    };

    const closeDrawerAnnouncing = (message: string) => {
      if (searchObj.meta.showDetailTab) {
        afterCloseAnnouncement = message;
        searchObj.meta.showDetailTab = false;
      } else {
        announceInto(rowNavAnnouncement, message);
      }
    };

    const failCrossing = (page: number, options: { quiet: boolean; cancelled?: boolean }) => {
      navigation().pendingPageSelection = null;
      clearRowSelection();
      if (options.cancelled) {
        closeDrawerAnnouncing("");
        return;
      }
      const message = t("traces.rowNav.pageFailed", { page });
      if (!options.quiet) toast({ variant: "error", message });
      closeDrawerAnnouncing(message);
    };

    const crossingTargetStillWanted = () => {
      if (searchObj.meta.logsVisualizeToggle !== "logs" || isOtherDialogOpen()) return false;
      if (!crossingFromClosedDrawer) return true;
      const active = document.activeElement;
      if (!active || active === document.body) return true;
      const table = searchListContainer.value?.querySelector(
        '[data-test="logs-search-result-logs-table"]',
      );
      return !!table?.contains(active) || active === scrollContainerRef.value;
    };

    const resolveCrossing = (pending: PendingPageSelection, load: PageLoad) => {
      if (!load.ok) {
        failCrossing(pending.page, { quiet: false, cancelled: load.reason === "cancelled" });
        return;
      }
      const hits = hitsList();
      if (!hits.length) {
        navigation().pendingPageSelection = null;
        clearRowSelection();
        closeDrawerAnnouncing(t("traces.rowNav.pageEmpty", { page: pending.page }));
        return;
      }
      const index = pending.position === "first" ? 0 : hits.length - 1;
      navigation().pendingPageSelection = null;
      if (crossingTargetStillWanted()) {
        openDetail({ index }, { origin: "crossing" });
        clearCorrelationState();
      } else {
        navigation().currentRowIndex = index;
      }
      navigation().selectionActive = true;
      scrollRowIntoView(index);
      nextTick(() => announcePosition(index));
    };

    watch(
      () => searchObj.data.resultGrid.pageLoad,
      (load) => {
        const pending = navigation().pendingPageSelection ?? null;
        if (pending && acceptsPageLoad(pending, load ?? null)) resolveCrossing(pending, load!);
      },
      { flush: "sync" },
    );

    watch(
      () => searchObj.meta.logsVisualizeToggle,
      (mode) => {
        if (mode !== "logs" && navigation().pendingPageSelection) resetRowSelection(searchObj);
      },
    );

    const onDetailDrawerAfterClose = () => {
      const message = afterCloseAnnouncement;
      afterCloseAnnouncement = null;
      if (navigation().currentRowIndex === null || navigation().currentRowIndex === undefined)
        scrollContainerRef.value?.focus({ preventScroll: true });
      if (message) nextTick(() => announceInto(rowNavAnnouncement, message));
    };

    const executedTrustworthy = () => {
      const executed = searchObj.meta.executed as
        { signature?: { sqlMode?: boolean }; req?: any } | null | undefined;
      const options = { timestampColumn: logsTimestampCol.value };
      return executed?.req
        ? trustworthyFields(
            {
              sqlMode: !!executed.signature?.sqlMode,
              encoding: executed.req.encoding,
              query: executed.req.query ?? {},
            },
            options,
          )
        : "all";
    };

    const rematchDetailRow = () => {
      const snapshot = detailRow.value;
      if (!snapshot) return;
      const options = { timestampColumn: logsTimestampCol.value };
      navigation().currentRowIndex = matchDetailRow(
        hitsList(),
        snapshot,
        executedTrustworthy(),
        options,
      );
    };

    const mapSharedLine = () => {
      const record = detailRow.value;
      if (!record) return;
      const hits = hitsList();
      const snapshot: Record<string, any> = { ...record };
      if (!hits.some((hit) => hit?._o2_id !== undefined)) delete snapshot._o2_id;
      const options = { timestampColumn: logsTimestampCol.value };
      const index = matchDetailRow(hits, snapshot, executedTrustworthy(), options);
      navigation().currentRowIndex = index;
      permalinkRowIndex.value = index;
      if (index === null) return;
      navigation().selectionActive = true;
      scrollRowIntoView(index);
    };

    const stopHitsComplete = onHitsComplete((payload) => {
      if (payload.type !== "search" || navigation().pendingPageSelection) return;
      if (!searchObj.meta.showDetailTab || !detailRow.value) return;
      if (!sharedLineRecord.value) detailIsShared.value = false;
      if (detailIsShared.value) mapSharedLine();
      else rematchDetailRow();
    });

    watch(
      sharedLineRecord,
      (record) => {
        if (!record) return;
        openDetail({ record }, { origin: "permalink", tab: "json" });
        const executed = searchObj.meta.executed as { complete?: boolean } | null | undefined;
        if (executed?.complete && hitsSettled() && hitsList().length) mapSharedLine();
      },
      { immediate: true },
    );

    // The open record is component state, so a drawer left open across an unmount has nothing to show.
    if (searchObj.meta.showDetailTab && !detailRow.value) searchObj.meta.showDetailTab = false;

    const endSharedDetail = () => {
      if (detailIsShared.value) clearPermalink();
    };

    const onDetailUserClose = () => {
      searchObj.meta.showDetailTab = false;
      endSharedDetail();
    };

    searchResultMounts.value += 1;

    const stopPageNavFailure = setPageNavFailureHandler(({ quiet }) => {
      const pending = navigation().pendingPageSelection;
      if (pending) failCrossing(pending.page, { quiet });
    });

    onBeforeUnmount(() => {
      searchResultMounts.value = Math.max(0, searchResultMounts.value - 1);
      stopHitsComplete();
      stopPageNavFailure();
      if (afterCloseAnnouncement) announceInto(rowNavAnnouncement, afterCloseAnnouncement);
      afterCloseAnnouncement = null;
    });

    const addSearchTerm = (
      field: string | number,
      field_value: string | number | boolean | null,
      action: string,
    ) => {
      const searchExpression = getFilterExpressionByFieldType(field, field_value, action);
      // Clicks on log-row include/exclude should always append (AND) to the
      // existing query, never replace an existing condition for the same field
      // — unlike the field-sidebar checkboxes which represent the full set of
      // selected values for that field.
      searchObj.data.stream.addToFilterMode = "append";
      searchObj.data.stream.addToFilter = searchExpression;
    };

    const removeSearchTerm = (term: string) => {
      emit("remove:searchTerm", term);
    };

    const expandLog = async (index: number) => {
      emit("expandlog", index);
    };

    const getWidth = computed(() => {
      return "";
    });

    function addFieldToTable(fieldName: string) {
      // Explicit user action — this selection is now user-owned, so allow it to
      // persist (clears any prior system-pick FTS-default marker).
      searchObj.meta.isFtsDefaultColumn = false;
      clearColumnsFromUrl();
      if (searchObj.data.stream.selectedFields.includes(fieldName)) {
        searchObj.data.stream.selectedFields = searchObj.data.stream.selectedFields.filter(
          (v: any) => v !== fieldName,
        );
      } else if (fieldName !== (store?.state?.zoConfig?.timestamp_column || "_timestamp")) {
        searchObj.data.stream.selectedFields.push(fieldName);
      }
      searchObj.organizationIdentifier = store.state.selectedOrganization.identifier;
      updatedLocalLogFilterField();
      filterHitsColumns();
    }

    const copyLogToClipboard = (log: any, copyAsJson: boolean = true) => {
      const copyData = copyAsJson ? JSON.stringify(log) : log;
      copyToClipboard(copyData, t, {
        successMessage: t("logs.searchResult.contentCopied"),
        timeout: 1000,
      });
    };

    const redirectToTraces = (log: any) => {
      // Guard: a caller that loses the record used to crash here on
      // `log[timestamp_column]` (issue #13708). Tell the user instead of
      // leaving a button that silently does nothing.
      if (!log) {
        toast({
          variant: "warning",
          message: t("search.viewTraceUnavailable"),
        });
        return;
      }

      router.push(traceDetailsLocation(log, store.state, searchObj.meta.selectedTraceStream));
    };

    const getTableWidth = computed(() => {
      const leftSidebarMenu = 56;
      const fieldList =
        (window.innerWidth - leftSidebarMenu) * (searchObj.config.splitterModel / 100);
      return window.innerWidth - (leftSidebarMenu + fieldList) - 5;
    });

    const scrollTableToTop = (value: number) => {
      scrollContainerRef.value?.scrollTo({ top: value });
    };

    const getColumns = computed<OTableColumnDef<any>[]>(() => {
      return ((searchObj.data?.resultGrid?.columns as any[]) ?? []).filter((col: any) => !!col.id);
    });

    const hasResultRows = computed(() => (searchObj.data.queryResults?.hits?.length ?? 0) > 0);
    // First paint has nothing to show, so the skeleton is right; once rows exist we switch to `streaming` so partial results stay on screen.
    const isResultsSkeleton = computed(() => searchObj.loading && !hasResultRows.value);
    const isResultsStreaming = computed(() => searchObj.loading && hasResultRows.value);
    const { showLoader: showResultsLoader, scannedSize } = useResultsLoadingIndicator(
      searchObj,
      () => !!searchObj.loading || histogramSettling.value,
    );
    // A floor keeps the line visible before the first progress event arrives.
    const resultsProgressWidth = computed(() =>
      Math.round(Math.min(100, Math.max(5, runProgressPercentage.value))),
    );

    const streamsKey = () =>
      `${searchObj.data.stream.streamType}:${searchObj.data.stream.selectedStream.join(",")}`;
    // A re-run empties the results before its first rows land, so the last rows of the same streams stay up, dimmed, meanwhile; the columns stay the ones they were drawn with.
    const keptRows = useSettledValue(() => ({
      value: hasResultRows.value
        ? {
            hits: searchObj.data.queryResults.hits as Record<string, unknown>[],
            columns: getColumns.value,
          }
        : null,
      busy: !!searchObj.loading && !hasResultRows.value,
      key: streamsKey(),
      live: autoRefreshOn(),
    }));
    const showStaleRows = computed(() => keptRows.state.value.stale);
    // With no columns yet the table draws no skeleton rows; this is also what SearchResultSkeleton shows before it.
    const showTableSkeleton = computed(
      () => isResultsSkeleton.value && !showStaleRows.value && getColumns.value.length === 0,
    );
    const tableColumns = computed(() =>
      showStaleRows.value && keptRows.state.value.value
        ? keptRows.state.value.value.columns
        : getColumns.value,
    );
    // A fresh array, because the table caches cell values per data array and the stale rows may first have been drawn with restored columns that lost their formatters.
    const tableRows = computed(() =>
      showStaleRows.value && keptRows.state.value.value
        ? [...keptRows.state.value.value.hits]
        : searchObj.data.queryResults?.hits || [],
    );

    const getPartitionPaginations = computed(() => {
      return searchObj.data.queryResults?.partitionDetail?.paginations || [];
    });

    const getSocketPaginations = computed(() => {
      return searchObj.data.queryResults.pagination || [];
    });

    const getPaginations = computed(() => {
      try {
        if (searchObj.communicationMethod === "http") {
          return getPartitionPaginations.value || [];
        } else {
          return getSocketPaginations.value || [];
        }
      } catch (e) {
        return [];
      }
    });
    //this is used to show the histogram loader when the histogram is loading
    // 250 bars × 9px (7px bar + 2px gap) = 2250px — covers any viewport width.
    // Heights cycle through a realistic uneven pattern so it looks like real log data.
    const SKELETON_HEIGHTS = [
      45, 72, 58, 88, 62, 42, 78, 52, 73, 38, 68, 83, 48, 68, 44, 92, 62, 38, 72, 56, 32, 82, 48,
      64, 38, 88, 68, 44, 78, 52, 40, 95, 55, 70, 30, 85, 65, 50, 75, 42,
    ];
    const skeletonBarHeights = Array.from({ length: 250 }, (_, i) => ({
      id: i,
      pct: SKELETON_HEIGHTS[i % SKELETON_HEIGHTS.length],
    }));

    const closeTable = () => {
      searchObj.meta.showDetailTab = false;
      endSharedDetail();
      // Clear correlation data when closing sidebar so it doesn't persist to next "row"
      correlationDashboardProps.value = null;
      correlationLoading.value = false;
      correlationError.value = null;
    };

    // Search Job Inspector functions
    const openSearchJobInspector = () => {
      // Get the last search trace_id
      const traceId = searchObj.data.lastSearchTraceId;

      if (!traceId) {
        toast({
          variant: "warning",
          message: t("logs.searchResult.noTraceIdForInspection"),
        });
        return;
      }

      // Navigate to the search job inspector page
      router.push({
        name: "searchJobInspector",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          trace_id: traceId,
        },
      });
    };

    const resetPlotChart = computed(() => {
      return searchObj.meta.resetPlotChart;
    });

    const resolveFtsDefaultColumns = () => {
      const streamFields = searchObj.data.stream.selectedStreamFields;
      // Mid-rebuild the list is empty, and picking from it would claim _source as the resolved default.
      if (!streamFields?.length) return;
      const hits = searchObj.data.queryResults?.hits || [];
      const globalFtsKeys = store?.state?.zoConfig?.default_fts_keys || [];
      const ftsDefaults = resolveDefaultColumns(streamFields, globalFtsKeys, hits);
      // ftsDefaults is [] when no candidate has filled values → falls through to _source
      searchObj.data.stream.selectedFields = ftsDefaults;
      // Marked a system pick so it is never persisted, where it would leak back into later searches and SQL mode as a user choice.
      searchObj.meta.isFtsDefaultColumn = ftsDefaults.length > 0;
    };

    watch(
      () => searchObj.loading,
      (loading, wasLoading) => {
        if (wasLoading && !loading && searchObj.meta.searchApplied) {
          // FTS default columns are a convenience for the default logs view only.
          // In SQL mode the user authored the exact SELECT list (custom queries,
          // CTEs, aggregates), so their result columns are authoritative — never
          // inject an FTS default over a hand-written query.
          if (searchObj.meta.sqlMode) {
            return;
          }
          if (columnsFromUrl.value) return;
          // Only the system may overwrite a column the system itself picked.
          // isFtsDefaultColumn is the authoritative "current columns are a system
          // pick" signal: it is true only when this watcher set the columns, and
          // is cleared the moment the user takes any explicit column action (pin,
          // toggle, remove, reset). So we re-evaluate the FTS default ONLY when
          // there is no selection at all, or the existing selection is a prior
          // system pick. A user-chosen selection (flag false, non-empty) — even
          // if it happens to be FTS fields like "message" — is left untouched.
          const currentFields = searchObj.data.stream.selectedFields;
          const canResolveDefault = !currentFields.length || searchObj.meta.isFtsDefaultColumn;
          if (canResolveDefault) {
            resolveFtsDefaultColumns();
          }
        }
      },
    );

    // Rows paint before the post-search column pass, so without this a first search draws them as raw source for a moment.
    watch(
      hasResultRows,
      (hasRows, hadRows) => {
        if (!hasRows || hadRows || !searchObj.loading) return;
        if (searchObj.meta.sqlMode || columnsFromUrl.value) return;
        if (searchObj.data.stream.selectedFields.length) return;
        resolveFtsDefaultColumns();
        if (searchObj.data.stream.selectedFields.length) updateGridColumns();
      },
      { flush: "sync" },
    );

    // extractFields() can still be rebuilding the emptied field list when the search finishes, and the resolution above then has no candidate to pick.
    watch(
      () => searchObj.data.stream.selectedStreamFields?.length ?? 0,
      (count, before) => {
        if (!count || before || searchObj.loading || !searchObj.meta.searchApplied) return;
        if (searchObj.meta.sqlMode || columnsFromUrl.value) return;
        if (searchObj.data.stream.selectedFields.length && !searchObj.meta.isFtsDefaultColumn)
          return;
        resolveFtsDefaultColumns();
      },
    );

    // Stamped when the histogram has landed too, so the refresh label changes with the chips, not before them.
    watch(
      () => searchObj.loading || histogramSettling.value,
      (busy, wasBusy) => {
        if (wasBusy && !busy && searchObj.meta.searchApplied) searchObj.meta.lastRunAt = Date.now();
      },
    );

    watch(
      () => patternsState.value.loading,
      (loading, wasLoading) => {
        // The patterns list shares its scroller with the rest of the view, so a re-run must land on row 1 rather than inherit the previous offset
        if (loading && !wasLoading) {
          scrollTableToTop(0);
        }
        if (wasLoading && !loading) {
          searchObj.meta.lastRunAt = Date.now();
        }
      },
    );

    watch(resetPlotChart, (newVal) => {
      if (newVal) {
        plotChart.value = {};
        searchObj.meta.resetPlotChart = false;

        // Clear histogram selection when chart is reset
        hasHistogramSelection.value = false;
        histogramSelectionRange.value = {
          start: 0,
          end: 0,
          timeStart: undefined,
          timeEnd: undefined,
        };
        originalTimeRangeBeforeSelection.value = null;
      }
    });

    // Watch for sidebar close to clear correlation data
    // This ensures fresh correlation data when reopening with a different "row"
    watch(
      () => searchObj.meta.showDetailTab,
      (isOpen, wasOpen) => {
        // When sidebar closes, clear correlation data
        if (wasOpen && !isOpen) {
          correlationDashboardProps.value = null;
          correlationLoading.value = false;
          correlationError.value = null;
          if (navigation().pendingPageSelection) resetRowSelection(searchObj);
        }
      },
    );

    // Watch for datetime changes from outside (datetime picker, search button, etc.)
    // Clear histogram selection when datetime changes not from brush selection
    watch(
      () => ({
        start: searchObj.data.datetime.startTime,
        end: searchObj.data.datetime.endTime,
      }),
      (newTime, oldTime) => {
        // Only clear if this is NOT from a brush selection (onChartUpdate sets both together)
        // We can detect this by checking if the time change is significant (> 1 second difference from histogram range)
        const histogramStartTime = histogramSelectionRange.value.timeStart
          ? histogramSelectionRange.value.timeStart / 1000 // Convert to ms
          : null;
        const histogramEndTime = histogramSelectionRange.value.timeEnd
          ? histogramSelectionRange.value.timeEnd / 1000 // Convert to ms
          : null;

        const isFromBrushSelection =
          histogramStartTime &&
          histogramEndTime &&
          Math.abs(newTime.start / 1000 - histogramStartTime) < 1000 && // Within 1 second
          Math.abs(newTime.end / 1000 - histogramEndTime) < 1000;

        if (
          !isFromBrushSelection &&
          oldTime &&
          (newTime.start !== oldTime.start || newTime.end !== oldTime.end)
        ) {
          hasHistogramSelection.value = false;
          histogramSelectionRange.value = {
            start: 0,
            end: 0,
            timeStart: undefined,
            timeEnd: undefined,
          };
          originalTimeRangeBeforeSelection.value = null;
        }
      },
      { deep: true },
    );

    const selectedStreamFullTextSearchKeys = computed(() => {
      const defaultFTSKeys = store?.state?.zoConfig?.default_fts_keys || [];
      const selectedStreamFTSKeys = searchObj.data.stream.selectedStreamFields
        .filter((field: any) => field.ftsKey)
        .map((field: any) => field.name);
      //merge default FTS keys with selected stream FTS keys
      return [...new Set([...defaultFTSKeys, ...selectedStreamFTSKeys])];
    });

    // ── Logs-grid rendering ───────────────────────────────────────────────────
    // `processHitsInChunks` builds a per-(column, rowIndex) map of colorized HTML
    // that the cell slots render via v-html.
    const { processedResults, processHitsInChunks } = useLogsHighlighter(t);

    const isFunctionErrorOpen = ref(false);
    const patternsStale = computed(() => autoRun.engine.isPatternsStale());
    const patternsWarnings = computed<string[]>(() => {
      const fe = patternsState.value?.patterns?.function_error;
      return Array.isArray(fe) ? fe.filter((m): m is string => typeof m === "string") : [];
    });

    const logsTimestampCol = computed(() => store.state.zoConfig.timestamp_column || "_timestamp");

    // `source` (whole-row JSON) is not closable but still gets copy; AI stays on the timestamp cell.
    const showLogCellActions = (column: any, row: any) =>
      column.meta?.closable ? row[column.id] != null : column.id === "source";

    // ── Right-click cell actions ──────────────────────────────────────────────
    // The cell the user last right-clicked, held as plain values (not the
    // TanStack cell) so the menu keeps rendering correctly even if the
    // virtualizer recycles the row underneath it.
    interface ContextCell {
      columnId: string;
      value: unknown;
      row: Record<string, unknown>;
    }

    const contextCell = ref<ContextCell | null>(null);
    const menuLinkAnchor = ref<{ x: number; y: number } | null>(null);
    const { lineLinkState, copyLineLink } = useLogLineLink();
    const contextLineLink = computed<LineLinkState>(() =>
      contextCell.value ? lineLinkState(contextCell.value.row) : { kind: "hidden" },
    );

    const contextCellIsStreamField = computed(() => {
      const columnId = contextCell.value?.columnId;
      if (!columnId) return false;
      return isFilterableLogField(columnId, searchObj.data.stream.selectedStreamFields);
    });

    const loadedOrg = useLoadedOrg(
      () => searchObj.data.queryResults?.hits,
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const doorBoundOrg = computed(() => loadedOrg.value);
    const coarsePointer =
      typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)")?.matches;
    const logsRowHeight = computed(() => (coarsePointer || isMobile.value ? 44 : 26));
    const doorBase = (row?: Record<string, unknown>) => () =>
      logsDoorBase(searchObj, store.state, row);

    const logRowDoor = (row: Record<string, unknown>) => ({
      verb: "add_to_chat" as const,
      entryKind: "object_verb" as const,
      boundOrg: loadedOrg.value,
      objectKind: "log_row" as const,
      label: t("assistant.entry.addLogRow"),
      tooltip: t("assistant.entry.tooltip.add"),
      dataTest: "ai-entry-log-row-add" as const,
      build: logRowBuild(doorBase(row), row),
      objectKey: rowKeyOf(row, logsTimestampCol.value),
    });

    // The separator goes with the doors: shown ready or locked, hidden otherwise (AiEntryButton's states).
    const assistantDoorsShown = useAssistantDoorShown();
    const userOrgKey = currentUserOrgKey();

    const logFieldDoor = (cell: ContextCell) => ({
      verb: "add_to_chat" as const,
      entryKind: "object_verb" as const,
      boundOrg: loadedOrg.value,
      objectKind: "log_field" as const,
      label: t("assistant.entry.addField"),
      tooltip: t("assistant.entry.tooltip.add"),
      dataTest: "ai-entry-log-field-add" as const,
      build: logFieldBuild(doorBase(cell.row), cell.columnId, cell.value, cell.row),
      objectKey: `${rowKeyOf(cell.row, logsTimestampCol.value)}:${cell.columnId}`,
    });

    const toSearchTermValue = (value: unknown): string | number | boolean | null => {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return value;
      }
      if (value === null || value === undefined) return null;
      return JSON.stringify(value);
    };

    // Capture-phase gate on the whole table, so it runs before the cell's own
    // handler. Only data cells offer actions — right-clicking a header or the
    // expanded JSON row (which has its own menu) would otherwise open an empty
    // one. reka-ui checks `defaultPrevented` before opening, so preventing here
    // suppresses it.
    const DATA_CELL_SELECTOR = "td[data-test^='o2-table-cell-']";

    const handleTableContextMenu = (event: MouseEvent) => {
      contextCell.value = null;
      menuLinkAnchor.value = { x: event.clientX, y: event.clientY };
      const target = event.target;
      if (!(target instanceof Element) || !target.closest?.(DATA_CELL_SELECTOR)) {
        event.preventDefault();
      }
    };

    // Records which cell the right-click landed on. OTableBodyCell emits this
    // from the td, so it fires before OContextMenu's own handler on the trigger.
    const handleCellContextMenu = (params: { columnId: string; row: any; value: any }) => {
      contextCell.value = {
        columnId: params.columnId,
        value: params.value,
        row: (params.row ?? {}) as Record<string, unknown>,
      };
    };

    // Drop the reference once the menu closes so a recycled virtual row can't be
    // held alive by a stale row object.
    // While the context menu is open the hover overlay offers the same actions, so
    // the two would sit on screen at once. Track open state and hide the overlay.
    const contextMenuOpen = ref(false);

    const onContextMenuOpenChange = (open: boolean) => {
      contextMenuOpen.value = open;
      if (!open) contextCell.value = null;
    };

    // Row object → its original index in hits; the highlight cache, detail
    // sidebar and expansion are all keyed by that index.
    const logsHitIndexMap = computed(() => {
      const m = new Map<any, number>();
      (searchObj.data.queryResults?.hits || []).forEach((h: any, i: number) => m.set(h, i));
      return m;
    });
    const logsRowIndex = (row: any): number => logsHitIndexMap.value.get(row) ?? -1;
    const logsCellHtml = (columnId: string, row: any): string | null => {
      // The highlight cache is keyed by row position in the current hits, which stale rows no longer match.
      if (showStaleRows.value) return null;
      const idx = logsRowIndex(row);
      if (idx < 0) return null;
      return (processedResults.value as any)[`${columnId}_${idx}`] ?? null;
    };

    const reprocessLogsHighlight = (clearCache: boolean) => {
      processHitsInChunks(
        searchObj.data.queryResults?.hits || [],
        (getColumns.value as any[]) || [],
        clearCache,
        searchObj.data.highlightQuery || "",
        100,
        selectedStreamFullTextSearchKeys.value,
      );
    };
    // `immediate` so a mount with results already present still highlights them.
    // `clearCache: true` is load-bearing: updateGridColumns() reassigns the columns on every streaming chunk, and this is the only path that drops the previous partition's highlighted HTML for a reused row index.
    watch(
      () => getColumns.value,
      () => reprocessLogsHighlight(true),
      {
        immediate: true,
      },
    );
    watch(
      () => searchObj.data.queryResults?.hits,
      () => reprocessLogsHighlight(false),
    );

    const { rowSeverity } = useLogSeverity();
    const getLogRowStatusColor = (row: any): string => {
      return severityStripColor(rowSeverity(row));
    };
    const logRowSeveritySrText = (row: any) => {
      const severity = rowSeverity(row);
      const level = t(`logs.severity.levels.${severity.level}`);
      return severity.source === "message"
        ? t("logs.severity.srTextInferred", { level })
        : t("logs.severity.srText", { level });
    };

    // "Search around" highlight, applied as a class (not an inline style) so the
    // row-hover utility still wins on hover.
    const getLogRowClass = (row: any): string => {
      const classes: string[] = [];
      const ts = searchObj.data?.searchAround?.indexTimestamp;
      if (ts != null && ts !== -1 && row[logsTimestampCol.value] === ts) {
        classes.push("bg-table-row-selected-bg");
      }
      const sharedTs = permalinkHighlightTs.value;
      const sharedStream = activePermalink.value?.link.stream;
      if (
        sharedTs !== null &&
        Number(row[logsTimestampCol.value]) === sharedTs &&
        (row._stream_name === undefined || row._stream_name === sharedStream)
      ) {
        classes.push("bg-table-row-selected-bg o2-log-permalink-match");
      }
      if (
        activePermalink.value &&
        permalinkRowIndex.value !== null &&
        logsRowIndex(row) === permalinkRowIndex.value
      ) {
        classes.push("o2-log-permalink-row");
      }
      // Carries the detected severity for the status spine, which is otherwise
      // only readable as a colour.
      classes.push(severityRowClass(rowSeverity(row)));
      return classes.join(" ");
    };

    // Row identity is the hit's position, NOT its `_timestamp`: a timestamp
    // repeats across hits ingested in the same batch (an enrichment table gives
    // every row the upload time), and keying on it expanded every row sharing
    // the value off a single click. The parent already tracks `expandedLogs` as
    // hit indices, so use those directly.
    const logsRowKey = (row: any): string => String(logsRowIndex(row));

    // Quick mode fetches only the interesting fields; say so in the expanded row.
    const quickModeHiddenFields = (row: any) =>
      quickModeHiddenFieldCount(row, {
        quickMode: !!searchObj.meta.quickMode,
        sqlMode: !!searchObj.meta.sqlMode,
        streamCount: searchObj.data.stream.selectedStream.length,
        interestingFields: searchObj.data.stream.interestingFieldList,
        streamFields: searchObj.data.stream.selectedStreamFields,
        allFieldsName: store.state.zoConfig?.all_fields_name,
      });
    const turnOffQuickMode = () => {
      searchObj.meta.quickMode = false;
      emit("run-query");
    };
    const expandedLogIds = computed<string[]>(() =>
      ((props.expandedLogs as number[]) || []).map(String),
    );
    const onExpandedLogIdsChange = (newIds: string[]) => {
      const prev = new Set(expandedLogIds.value);
      const next = new Set(newIds);
      let toggled: string | null = null;
      for (const k of next)
        if (!prev.has(k)) {
          toggled = k;
          break;
        }
      if (toggled == null)
        for (const k of prev)
          if (!next.has(k)) {
            toggled = k;
            break;
          }
      if (toggled == null) return;
      const idx = Number(toggled);
      if (Number.isInteger(idx) && idx >= 0) {
        expandLog(idx);
        if (!prev.has(toggled)) nextTick(revealExpandedRowUnderHeader);
      }
    };

    // An expanded row can sit under the sticky header; scroll it just below the header.
    const revealExpandedRowUnderHeader = () => {
      const table = document.querySelector('[data-test="logs-search-result-logs-table"]');
      const header = table?.querySelector("thead");
      if (!table || !header) return;
      const headerBottom = header.getBoundingClientRect().bottom;
      for (const panel of table.querySelectorAll("tr[data-row-expansion]")) {
        const row = panel.previousElementSibling;
        const gap = row ? headerBottom - row.getBoundingClientRect().top : 0;
        if (gap <= 0) continue;
        let scroller = panel.parentElement;
        while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
          scroller = scroller.parentElement;
        if (scroller) scroller.scrollTop -= gap;
        return;
      }
    };

    const openLogDetailsByRow = (row: any) => openLogDetails(row, logsRowIndex(row));

    return {
      doorBoundOrg,
      logsRowHeight,
      logRowDoor,
      logFieldDoor,
      assistantDoorsShown,
      userOrgKey,
      noFtsRecoverySchemas,
      noFtsRecoveryTerm,
      gridLockReason,
      activeRowIndex,
      pageCount,
      summaryView,
      summaryDimmed,
      histogramDimmed,
      rowsDimmed: keptRows.dimmed,
      STALE_DIM,
      runProgressPercentage,
      histogramView,
      histogramSettling,
      chartPaintPending,
      onHistogramFinished,
      onHistogramPainted,
      histogramPainted,
      canChangePage,
      hasPrevPage,
      hasNextPage,
      pageLoadingDirection,
      navDisabledReason,
      pageEdgeReason,
      drawerSubTitle,
      detailReturnFocus,
      onDetailDrawerAfterClose,
      detailRow,
      detailIsShared,
      endSharedDetail,
      onDetailUserClose,
      contextLineLink,
      copyLineLink,
      menuLinkAnchor,
      detailOpenSeq,
      detailActiveTab,
      onDetailTabChange,
      openDetail,
      stepLogRow,
      changePage,
      rowNavAnnouncement,
      detailNavAnnouncement,
      raw,
      isDark,
      isMobile,
      t,
      store,
      config,
      plotChart,
      searchObj,
      containerWidth,
      paginationMaxPages,
      patternsState,
      updatedLocalLogFilterField,
      byString,
      searchTableRef,
      scrollContainerRef,
      histogramRef,
      histogramPinStyle,
      searchAroundData,
      addSearchTerm,
      removeSearchTerm,
      logsTimestampCol,
      showLogCellActions,
      logsCellHtml,
      logsRowIndex,
      logsRowKey,
      getLogRowStatusColor,
      splitUnit,
      getLogRowClass,
      logRowSeveritySrText,
      severityFieldTextClass,
      expandedLogIds,
      onExpandedLogIdsChange,
      quickModeHiddenFields,
      turnOffQuickMode,
      openLogDetailsByRow,
      isFunctionErrorOpen,
      patternsWarnings,
      patternsStale,
      functionErrorText,
      contextCell,
      contextCellIsStreamField,
      toSearchTermValue,
      handleTableContextMenu,
      handleCellContextMenu,
      onContextMenuOpenChange,
      contextMenuOpen,
      histogramChart,
      histogramChartWrap,
      pinnedTooltip,
      closePinnedTooltip,
      onHistogramAreaClick,
      applyPinnedFilter,
      formatCount,
      openLogDetails,
      changeMaxRecordToReturn,
      totalHeight,
      reDrawChart,
      toggleFieldList,
      expandLog,
      getImageURL,
      addFieldToTable,
      searchListContainer,
      getWidth,
      copyLogToClipboard,
      extractFTSFields,
      useLocalWrapContent,
      noOfRecordsTitle,
      patternSummaryText,
      recordsChips,
      patternChips,
      scrollPosition,
      rowsPerPageOptions,
      pageNumberInput,
      refreshPartitionPagination,
      disableMoreErrorDetails,
      redirectToTraces,
      getTableWidth,
      scrollTableToTop,
      getColumns,
      hasResultRows,
      isResultsSkeleton,
      isResultsStreaming,
      showResultsLoader,
      scannedSize,
      resultsProgressWidth,
      showStaleRows,
      showTableSkeleton,
      tableColumns,
      tableRows,
      reorderSelectedFields,
      getPaginations,
      refreshPagination,
      refreshJobPagination,
      skeletonBarHeights,
      closeTable,
      getPartitionPaginations,
      getSocketPaginations,
      resetPlotChart,
      columnSizes,
      selectedStreamFullTextSearchKeys,
      patternsColumns,
      selectedPattern,
      showPatternDetails,
      hasHistogramSelection,
      histogramSelectionRange,
      originalTimeRangeBeforeSelection,
      openPatternDetails,
      navigatePatternDetail,
      patternNavTotal,
      patternVolumeContext,
      patternWindowTotal,
      addPatternToSearch,
      filterBlockedReason,
      addWildcardValueToSearch,
      createAlertFromPattern,
      extractConstantsFromPattern,
      openSearchJobInspector,
      showCorrelation,
      correlationContext,
      correlationDashboardProps,
      correlationLoading,
      correlationError,
      detailTableInitialTab,
      shouldShowInlineDialog,
      openCorrelationPanel,
      openCorrelationFromLog,
      openLogDetailsWithCorrelation,
      resolveDefaultColumns,
    };
  },
  computed: {
    toggleWrapFlag() {
      return this.searchObj.meta.toggleSourceWrap;
    },
    findFTSFields() {
      return this.searchObj.data.stream.selectedStreamFields;
    },
    reDrawChartData() {
      return this.searchObj.data.histogram;
    },
    volumeAnalysisTimeRange() {
      // Use histogram selection if available, otherwise use current time range
      const hasSelection = this.histogramSelectionRange.start && this.histogramSelectionRange.end;
      return {
        startTime: hasSelection
          ? this.histogramSelectionRange.start
          : this.searchObj.data.datetime.startTime,
        endTime: hasSelection
          ? this.histogramSelectionRange.end
          : this.searchObj.data.datetime.endTime,
      };
    },
    // Responsive: collapse action buttons to overflow menu when container is narrow
    shouldMoveActionsToMenu() {
      return this.containerWidth < 700;
    },
    // Show icon + label on action buttons when container is wide enough
    showActionLabels() {
      return this.containerWidth >= 900;
    },
    inspectAvailable() {
      return (
        this.config.isEnterprise == "true" &&
        this.config.isCloud == "false" &&
        !!this.store.state.zoConfig.search_inspector_enabled
      );
    },
    showInspectBtn() {
      return (
        this.inspectAvailable &&
        this.searchObj.data?.queryResults?.hits?.length > 0 &&
        this.searchObj.data.lastSearchTraceId
      );
    },
    showWrapBtn() {
      return (
        this.searchObj.meta.logsVisualizeToggle === "logs" ||
        this.searchObj.meta.logsVisualizeToggle === "patterns"
      );
    },
  },
  watch: {
    toggleWrapFlag() {
      this.useLocalWrapContent(this.searchObj.meta.toggleSourceWrap);
    },
    findFTSFields() {
      this.extractFTSFields();
    },
    reDrawChartData: {
      deep: true,
      handler: function () {
        this.reDrawChart();
      },
    },
  },
});
</script>

<style scoped>
/* keep(lib-override:logs-cell-font): the monospace log-cell font. Body cells are
   rendered by OTableBodyCell, so the rule must reach them through :deep(), and it
   is scoped to the DATA cells so the expanded row keeps its own typography. */
.logs-results-otable :deep(td[data-test^="o2-table-cell-"]) {
  /* Mono only for the log body, timestamp and ID columns; the rest is tabular sans. */
  font-family: var(--font-sans);
  font-size: var(--text-compact);
  font-variant-numeric: tabular-nums;
  /* Cap the line box so a single log line can't grow the row height. */
  line-height: 1.25rem;
}

.logs-results-otable--wrap :deep(td[data-test^="o2-table-cell-"]),
.logs-results-otable--wrap :deep(td[data-test="o2-table-expand-cell"]) {
  vertical-align: top;
}
.logs-results-otable--wrap :deep(td[data-test^="o2-table-cell-"] > div) {
  align-items: flex-start;
}
/* Break at spaces and commas first; split a token only when it cannot fit. */
.logs-results-otable--wrap :deep(td[data-test^="o2-table-cell-"] *) {
  word-break: normal;
  overflow-wrap: anywhere;
}
/* JSON has no spaces, so give each comma a break point; it is not copied with the text. */
.logs-results-otable--wrap :deep(.log-comma)::after {
  content: "\200B";
}

/* Plain text, no box or colour: the strip is background info, not a focus point. */
.logs-strip-box {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 0.5rem;
  white-space: nowrap;
  height: 1.5rem;
  min-width: 0;
  flex-shrink: 1;
  overflow: hidden;
  font-size: var(--text-xs);
  line-height: 1;
  cursor: default;
}
.logs-strip-chip {
  display: inline-flex;
  align-items: center;
  height: auto;
  padding: 0 !important;
  border: 0 !important;
  border-radius: 0;
  font-size: var(--text-xs);
  font-weight: 400 !important;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  box-shadow: none !important;
  background: transparent !important;
  white-space: nowrap;
  flex-shrink: 0;
}
.logs-strip-chip + .logs-strip-chip::before {
  content: "·";
  margin-inline-end: 0.5rem;
  color: var(--color-text-secondary);
}
.logs-strip-chip .font-semibold {
  font-weight: 600;
}
/* The strip stays one line: the lead item truncates, then scan and showing hide. */
[data-test="logs-search-result-title"]:has(.logs-strip-chip) {
  flex-wrap: nowrap;
  overflow: hidden;
  container-type: inline-size;
}
.logs-strip-chip:first-child {
  display: block;
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
@container (max-width: 20rem) {
  [data-test="logs-result-scan-chip"] {
    display: none !important;
  }
}
@container (max-width: 16rem) {
  [data-test="logs-result-showing-chip"] {
    display: none !important;
  }
}

.logs-results-otable :deep(td[data-test="o2-table-cell-source"]),
.logs-results-otable :deep(td[data-test="o2-table-cell-source"] .log-highlight),
.logs-results-otable :deep(td[data-test="o2-table-cell-trace_id"]),
.logs-results-otable :deep(td[data-test="o2-table-cell-span_id"]),
.logs-results-otable :deep(td[data-test="o2-table-cell-request_id"]) {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

/* Mono 12px timestamps line up digit for digit down the column. */
.logs-results-otable :deep([data-test="log-row-timestamp-value"]) {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}

/* The default expand button sets a floor under every log row height
   regardless of :row-height, which costs a line per screen. Sized to fill its
   cell rather than shrunk to the glyph, so the whole cell is clickable — a
   glyph-sized target is easy to miss near its edges. */
.logs-results-otable :deep([data-test^="o2-table-expand-"]) {
  height: 1.25rem !important;
  /* Definite width matching the w-4 expand cell — NOT 100%: a percent-width
     child inside the auto-layout table is circular, and Chromium resolves it
     by inflating the table to its 500000-pixel cap, pushing all data off-screen. */
  width: 1rem !important;
  min-height: 0 !important;
}
.logs-results-otable :deep([data-test^="o2-table-expand-"] svg) {
  width: 0.875rem !important;
  height: 0.875rem !important;
}

/* The shared expanded-row fill reads as a grey slab against the dense log rows,
   which is not how the logs grid looked before. Keep the normal cell surface. */
.logs-results-otable :deep([data-test^="o2-table-expanded-row-"]) {
  background-color: var(--color-table-cell-bg);
}

/* keep(generated-content): pin-breakdown tooltip. The rows are built from data
   via v-for with per-row inline colours, and the whole tooltip is
   <Teleport to="body">; Vue still stamps the scope id onto teleported nodes, so
   `scoped` reaches it. Surfaces/borders/text use the theme-flipping tokens;
   include/exclude actions use --color-status-info-* / --color-status-error-*
   with color-mix tints. */
.oo-pin-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9998;
}

.oo-pin-tooltip {
  position: fixed;
  z-index: 9999;
  min-width: 12.5rem;
  max-height: 20vh;
  overflow-y: auto;
  overflow-x: hidden;
  border-radius: var(--radius-surface);
  box-shadow: var(--shadow-lg);
  padding: 0.5rem 0;
  font-size: var(--text-xs);
  outline: none;
}

.oo-pin-tooltip__time {
  font-size: var(--text-2xs);
  font-weight: 500;
  padding: 0 0.625rem 0.25rem;
  margin-bottom: 0;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom */
  border-bottom: 1px solid color-mix(in srgb, var(--color-grey-500) 15%, transparent);
}

.oo-pin-tooltip__row {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.0625rem 0.625rem;
  transition: background 0.1s;

  &:hover {
    background: color-mix(in srgb, var(--color-grey-500) 12%, transparent);
  }
}

.oo-pin-tooltip__dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  flex-shrink: 0;
}

.oo-pin-tooltip__name {
  flex: 1;
  white-space: nowrap;
}

.oo-pin-tooltip__count {
  font-weight: 600;
  min-width: 2rem;
  text-align: right;
  transition: opacity 0.1s;
}

.oo-pin-tooltip__row-actions {
  display: flex;
  gap: 0.1875rem;
  flex-shrink: 0;
  margin-left: 0.25rem;
}

.oo-pin-tooltip__action {
  width: 1.375rem;
  height: 1.375rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-default);
  cursor: pointer;
  font-size: var(--text-compact);
  font-weight: 700;
  line-height: 1;
}

.oo-pin-tooltip__action--include {
  background: color-mix(in srgb, var(--color-status-info-text) 12%, transparent);

  &:hover {
    background: color-mix(in srgb, var(--color-status-info-text) 25%, transparent);
  }
}

.oo-pin-tooltip__action--exclude {
  background: color-mix(in srgb, var(--color-status-error-text) 8%, transparent);

  &:hover {
    background: color-mix(in srgb, var(--color-status-error-text) 20%, transparent);
  }
}

/* keep(keyframes): the histogram skeleton's shimmer @keyframes and the
   animation: that references it must stay in the same scoped block so Vue
   renames both consistently. */
.histogram-container {
  border-radius: 0.5rem;
  position: relative;
}

/* Pinned along X only: still scrolls away with the log lines, but stays put
   when the wide results table scrolls sideways. */
.histogram-container--pinned-x {
  position: sticky;
  left: 0;
  z-index: 1;
}

.histogram-container--visible {
  height: 7.75rem;
  opacity: 1;
  transition: all 0.3s ease-in-out;
}

.histogram-container--hidden {
  height: 0;
  opacity: 0;
  overflow: hidden;
  transition: all 0.3s ease-in-out;
}

.histogram-chart {
  /* Explicit height (not just max-height): the ChartRenderer inside sizes
     with h-full, and a percentage height collapses to 0 against an
     auto-height parent — which renders an empty histogram strip. */
  height: 7.75rem;
  border-radius: 0.5rem;
}

.histogram-empty {
  height: 7.75rem;
  border-radius: 0.5rem;
}

.histogram-skeleton--over-chart {
  position: absolute;
  top: 0;
  inset-inline: 0;
}

.histogram-skeleton {
  --hsk-bar: var(--color-grey-100);
  --hsk-shimmer: color-mix(in srgb, var(--color-white) 65%, transparent);

  .dark & {
    --hsk-bar: var(--color-grey-700);
    --hsk-shimmer: color-mix(in srgb, var(--color-white) 6%, transparent);
  }

  height: 7.75rem;
  display: flex;
  flex-direction: column;
  padding-top: 0.25rem;
  overflow: hidden;
}

.histogram-skeleton__main {
  flex: 1;
  display: flex;
  min-height: 0;
}

.histogram-skeleton__y-axis {
  width: 2.25rem;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  padding-right: 0.3125rem;
  padding-bottom: 0.125rem;
}

.histogram-skeleton__y-label {
  height: 0.4375rem;
  border-radius: 0.125rem;
  background-color: var(--hsk-bar);
}

.histogram-skeleton__plot {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.histogram-skeleton__bars {
  flex: 1;
  display: flex;
  align-items: flex-end;
  gap: 0.125rem;
  padding: 0.25rem 0.25rem 0;
  overflow: hidden;
  position: relative;

  /* Moved with transform: animating `left` is a layout shift on every frame. */
  &::after {
    content: "";
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    transform: translateX(-100%);
    background: linear-gradient(
      90deg,
      transparent 0%,
      transparent 20%,
      var(--hsk-shimmer) 50%,
      transparent 80%,
      transparent 100%
    );
    animation: histogram-bar-shimmer 1.6s ease-in-out infinite;
    pointer-events: none;
  }
}

.histogram-skeleton__bar {
  flex: 0 0 0.4375rem;
  flex-shrink: 0;
  border-radius: 0.0625rem 0.0625rem 0 0;
  background-color: var(--hsk-bar);
}

.histogram-skeleton__x-axis {
  display: flex;
  justify-content: space-between;
  padding-left: 2.25rem;
  padding-top: 0.1875rem;
}

.histogram-skeleton__x-label {
  width: 2.25rem;
  height: 0.4375rem;
  border-radius: 0.125rem;
}

@keyframes histogram-bar-shimmer {
  from {
    transform: translateX(-100%);
  }
  to {
    transform: translateX(100%);
  }
}

.histogram-error {
  margin: 0.5rem 0;
  border-radius: 0.5rem;
}

.histogram-error__message {
  min-height: 2rem;
}
</style>
