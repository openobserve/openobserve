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

<!--
  The Metrics Explorer browse grid.

  Landing here runs no user-authored query: every metric renders immediately as
  a card charted with the best default PromQL function for its type, and the
  user searches, filters and drills down from there.
-->
<template>
  <div class="flex h-full min-h-0 w-full flex-col" data-test="metrics-explorer">
    <h1 class="sr-only">{{ t("menu.metrics") }}</h1>
    <AnomalyOriginBanner class="mx-1.5 mt-1.5 shrink-0" data-test="metrics-anomaly-origin-banner" />
    <!-- No page title: Metrics is an EXPLORE surface like Logs and Traces, so the
         first row is the toolbar — scope on the left, time on the right, like the
         Logs toolbar. -->
    <!-- items-center: LabelFilterBar wraps its own chips internally (flex-wrap),
         so the row keeps every control on one centred line rather than items-start. -->
    <!-- `p-1.5`, the SAME padding the Logs and Traces toolbars use
         (SearchBar.vue:23 / traces SearchBar.vue:19), so the toolbars share geometry. -->
    <div
      class="border-border-default min-h-toolbar-row flex shrink-0 flex-wrap items-center gap-2 gap-y-1 border-b p-1.5 max-md:gap-x-1"
      data-test="metrics-explorer-filter-bar"
    >
      <!-- Page mode toggle at the start of the toolbar — Explore (browse grid)
           vs Visualize (query workspace). Same OToggleGroup + icon-left pattern
           the Logs (Search/Visualize) and Traces toolbars use, so the mode
           switch reads identically across the observability pages. -->
      <ODropdown v-if="isMobile" side="bottom" align="start">
        <template #trigger>
          <OButton
            data-test="metrics-explorer-mode-dropdown-btn"
            size="sm-toolbar"
            variant="outline"
            icon-right="arrow-drop-down"
          >
            <OIcon :name="currentModeOption.icon" size="sm" class="shrink-0" />
            {{ currentModeOption.label }}
          </OButton>
        </template>
        <ODropdownItem
          v-for="opt in modeOptions"
          :key="opt.value"
          :data-test="`metrics-explorer-mode-${opt.value}-item`"
          @select="setMode(opt.value)"
        >
          <template #icon-left><OIcon :name="opt.icon" size="sm" /></template>
          {{ opt.label }}
        </ODropdownItem>
      </ODropdown>
      <OToggleGroup
        v-else
        :model-value="mode"
        type="single"
        class="shrink-0"
        data-test="metrics-explorer-mode"
        @update:model-value="setMode"
      >
        <OToggleGroupItem value="explore" size="sm" data-test="metrics-explorer-mode-explore">
          <template #icon-left>
            <OIcon name="search" size="sm" class="shrink-0" />
          </template>
          {{ t("metrics.explorer.modeExplore") }}
        </OToggleGroupItem>
        <OToggleGroupItem value="visualize" size="sm" data-test="metrics-explorer-mode-visualize">
          <!-- The wrench (`build`), matching the Logs toolbar's Visualize —
               Visualize is where you BUILD a chart, and the two pages must not
               name the same job with different glyphs. -->
          <template #icon-left>
            <OIcon name="build" size="sm" class="shrink-0" />
          </template>
          {{ t("metrics.explorer.modeVisualize") }}
        </OToggleGroupItem>
        <OToggleGroupItem value="workspace" size="sm" data-test="metrics-explorer-mode-workspace">
          <!-- `star-outline` (outline), not the filled `star`: a filled star is
               the card's ON state and on a tab would read as "already
               favourited" rather than "your favourites live here". -->
          <template #icon-left>
            <OIcon name="star-outline" size="sm" class="shrink-0" />
          </template>
          {{ t("metrics.explorer.modeWorkspace") }}
        </OToggleGroupItem>
      </OToggleGroup>

      <div class="@container flex min-w-0 flex-1 items-center justify-end ps-3 max-md:hidden">
        <template v-if="isGridMode && !detailOpen && failedSummary">
          <ODataAge
            :at="failedSummary.dataFrom"
            :failed-at="failedSummary.failedAt"
            :failed-count="failedSummary.count"
            :failed-total="failedSummary.total"
            class="@max-2xl:hidden"
            data-test="metrics-explorer-refresh-failed"
            @retry="() => onRefresh()"
          />
          <ODataAge
            :at="failedSummary.dataFrom"
            :failed-at="failedSummary.failedAt"
            :failed-count="failedSummary.count"
            :failed-total="failedSummary.total"
            compact
            class="@2xl:hidden"
            data-test="metrics-explorer-refresh-failed-short"
            @retry="() => onRefresh()"
          />
        </template>
        <ORegionStatus
          v-else-if="isGridMode && rangeStatusShown"
          noun="charts"
          :elapsed-seconds="region.elapsedSeconds.value"
          :message="rangeStatusText"
          data-test="metrics-explorer-range-status"
        />
        <ORegionStatus
          v-else-if="isGridMode"
          noun="charts"
          :elapsed-seconds="region.elapsedSeconds.value"
          data-test="metrics-explorer-long-wait"
        />
      </div>

      <!-- ms-auto keeps the actions on the end edge when a narrowed page wraps them to a second line. -->
      <div class="ms-auto flex shrink-0 items-center gap-2 max-md:gap-1">
        <OPageHeaderStatus />
        <!-- Explore keeps Apply: a date change there re-queries the whole card grid. -->
        <DateTimePickerDashboard
          ref="dateTimePickerRef"
          v-model="selectedDate"
          data-test="metrics-date-picker"
          class="h-8.5!"
          :auto-apply-dashboard="mode === 'visualize'"
          calendar-presets
          @on:date-change="onDateChange"
        />
        <AutoRefreshInterval
          v-model="refreshInterval"
          trigger
          data-test="metrics-auto-refresh"
          :is-compact="isMobile"
          @trigger="onRefreshTick"
        />
        <!-- Only an explicit Run writes query history; Refresh does not. -->
        <template v-if="mode === 'visualize'">
          <QueryHistoryDrawer ref="historyDrawerRef" @load="onHistoryLoad" />
          <RecentSearchesFocusDropdown
            ref="recentDropdownRef"
            v-model:open="recentEditor.open.value"
            source="metrics"
            :anchor="recentEditor.anchor.value"
            @run="(entry, when) => historyDrawerRef?.restore(entry, when, true)"
            @load="(entry, when) => historyDrawerRef?.restore(entry, when, false)"
            @view-all="(status) => historyDrawerRef?.show(status)"
          />
          <RecentSearchesButton
            data-test="metrics-history-btn"
            @view-all="(status) => historyDrawerRef?.show(status)"
          />
          <OButtonGroup>
            <OButton
              :variant="isVisualizePending ? 'pending' : 'primary'"
              size="sm-toolbar"
              class="min-w-[5.875rem]"
              data-test="metrics-explorer-run"
              :data-run-pending="isVisualizePending ? 'true' : undefined"
              :aria-label="isVisualizePending ? t('search.runQueryPendingLabel') : undefined"
              @click="onVisualizeRun"
            >
              {{ t("metrics.runQuery") }}
              <OTooltip :content="visualizeRunTooltip" shortcut-id="metricsRunQuery" />
            </OButton>
            <ODropdown align="end" side="bottom">
              <template #trigger>
                <OButton
                  :variant="isVisualizePending ? 'pending' : 'primary'"
                  size="icon-toolbar"
                  icon-left="arrow-drop-down"
                  :aria-label="t('metrics.runQueryOptions')"
                  data-test="metrics-explorer-run-options"
                />
              </template>
              <ODropdownItem
                icon-left="refresh"
                data-test="metrics-explorer-refresh-cache-run"
                @select="onVisualizeRunWithoutCache"
              >
                {{ t("search.refreshCacheAndRunQuery") }}
              </ODropdownItem>
              <template v-if="isAutoRunAvailable">
                <ODropdownSeparator />
                <ODropdownItem data-test="metrics-explorer-auto-run-toggle" @select="toggleAutoRun">
                  <template #icon-left>
                    <OIcon
                      :name="isAutoRunOn ? 'autorenew' : 'sync-disabled'"
                      size="sm"
                      :class="isAutoRunOn ? 'text-accent' : ''"
                    />
                  </template>
                  <span>
                    <div class="font-medium">
                      {{ isAutoRunOn ? t("search.turnOffLiveMode") : t("search.turnOnLiveMode") }}
                    </div>
                    <div class="text-text-secondary text-xs">
                      {{ t("search.liveModeTooltip") }}
                    </div>
                  </span>
                </ODropdownItem>
              </template>
            </ODropdown>
          </OButtonGroup>
        </template>
        <!-- Visualize's Run query already re-runs the chart; the r shortcut and auto-refresh still refresh there. -->
        <OButton
          v-if="mode !== 'visualize'"
          variant="primary"
          size="sm-toolbar"
          icon-left="refresh"
          :disabled="isGridMode && (refreshing || grid.loading.value)"
          :loading="isGridMode && refreshing"
          data-test="metrics-explorer-refresh"
          @click="() => onRefresh()"
        >
          <span class="max-md:hidden">{{ t("metrics.explorer.refresh") }}</span>
          <OTooltip :content="t('metrics.explorer.refresh')" shortcut-id="metricsRefresh" />
        </OButton>
        <ShareButton
          v-if="shareUrl"
          :url="shareUrl"
          variant="outline"
          size="icon-md"
          data-test="metrics-explorer-share-btn"
          shortcut-id="metricsCopyUrl"
        />
      </div>
    </div>

    <!--
      The filter row. Its own line, not a slot in the toolbar: a matcher's width
      is unbounded (a regex value, any number of them), so it needs the full width.

      ALWAYS present in grid mode, never `v-if="labelFilters.length"` — a row that
      appeared with the first filter would push the grid down as the user reads it.

      Explore + Workspace only: in Visualize the PromQL query carries its own
      matchers, so a filter bar would conflict with it.
    -->
    <div
      v-if="isGridMode"
      class="border-border-default flex shrink-0 items-center gap-2 border-b px-1.5 py-0.75"
      data-test="metrics-explorer-filter-row"
    >
      <!-- No "Filters" caption: the chips already read `action = accept_challenge`
           and the button already says "+ Filter", so a label in front of them
           only spends the row's leading space to name what is self-evident. -->
      <LabelFilterBar
        :filters="grid.labelFilters.value"
        :label-names="grid.labelNames.value"
        :label-names-loading="grid.labelNamesLoading.value"
        :schema-loading="grid.schemaLoading.value"
        :load-values="grid.loadLabelValues"
        :value-scope="grid.labelValueScope.value"
        @focus-picker="grid.loadLabelNames"
        @add="onAddLabelFilter"
        @remove="onRemoveLabelFilter"
        @replace="onReplaceLabelFilter"
        @negate-group="onNegateLabelGroup"
        @clear-all="onClearLabelFilters"
      />
    </div>

    <!-- EXPLORE + FAVOURITES — the same browse grid. Favourites is that grid
         narrowed to the metrics you ♥'d, so the body is identical bar the facet
         panel (Explore only): the right column is the search row + grid. -->
    <div v-if="isGridMode && !detailOpen" class="flex min-h-0 flex-1 max-md:flex-col">
      <!-- Facet panel — EXPLORE only. It is an editing control (filter by
           prefix/suffix/type); Workspace is a read-only lens viewer, so it shows
           just the grid (with the Views rail), no facets. -->
      <aside
        v-if="isExplore"
        class="border-border-default flex min-h-0 w-60 flex-none flex-col border-e max-md:h-52 max-md:w-full max-md:border-e-0 max-md:border-b"
        :aria-label="t('metrics.explorer.railsAriaLabel')"
      >
        <!-- Panel header: the facet selector, stretched to fill the column.
             Clear does NOT live here (it collided with the tabs in a 240px
             column); it sits in each facet's search row below instead. -->
        <div class="flex shrink-0 items-center px-2 py-2">
          <!-- Natural, content-sized segmented control (not forced full-width —
               that fought the component and clumped the labels). The count sits
               in a FIXED-WIDTH slot that is always present (empty when there is
               no selection), so a count appearing or changing 2→12 never nudges
               the label. Right-aligned + tabular-nums so every count width is the
               same. -->
          <OToggleGroup
            :model-value="grid.activeRail.value"
            type="single"
            data-test="metrics-explorer-rail-toggle"
            @update:model-value="selectRail"
          >
            <OToggleGroupItem
              v-for="rail in rails"
              :key="rail.id"
              :value="rail.id"
              size="sm"
              :data-test="`metrics-explorer-rail-${rail.id}`"
            >
              <span class="flex items-center gap-1">
                <span>{{ rail.label }}</span>
                <span
                  class="text-2xs text-primary w-4 shrink-0 text-right font-semibold tabular-nums"
                  :data-test="`metrics-explorer-rail-count-${rail.id}`"
                  >{{ rail.count || "" }}</span
                >
              </span>
            </OToggleGroupItem>
          </OToggleGroup>
        </div>

        <!-- Clear rides in each facet's search row (right edge), where there is
             horizontal room — so it never collides with the tabs or shifts the
             list. `has-selection` shows it only when there is something to clear. -->
        <PrefixFilterPanel
          v-if="grid.activeRail.value === 'prefix'"
          mode="prefix"
          class="min-h-0 flex-1 py-2"
          :facets="grid.prefixFacets.value"
          :selected="grid.selectedPrefixes.value"
          :has-selection="railHasSelection"
          :loading="firstLoadPending"
          :counts-failed="grid.countsFailed.value"
          :counts-pending="grid.countsPending.value"
          @update:selected="onPrefixChange"
          @clear="clearActiveRail"
        />
        <PrefixFilterPanel
          v-else-if="grid.activeRail.value === 'suffix'"
          mode="suffix"
          class="min-h-0 flex-1 py-2"
          :facets="grid.suffixFacets.value"
          :selected="grid.selectedSuffixes.value"
          :has-selection="railHasSelection"
          :loading="firstLoadPending"
          :counts-failed="grid.countsFailed.value"
          :counts-pending="grid.countsPending.value"
          @update:selected="onSuffixChange"
          @clear="clearActiveRail"
        />

        <div v-else-if="grid.activeRail.value === 'type'" class="flex min-h-0 flex-1 flex-col py-2">
          <!-- Type search — narrows the type LIST (mirrors the prefix/suffix
               rails). The flex-1/py-2 above match the PrefixFilterPanel wrapper
               (class="flex-1 min-h-0 py-2") so the search box sits at the exact
               same Y when switching Prefix / Suffix / Type. px-2 matches the
               facet toggle's horizontal padding above. -->
          <div class="px-2 pb-2">
            <OInput
              v-model="typeSearch"
              size="sm"
              clearable
              :placeholder="t('metrics.explorer.facets.searchTypes')"
              :aria-label="t('metrics.explorer.facets.searchTypesAria')"
              data-test="metrics-explorer-type-search"
            />
          </div>
          <!-- Always-present "Clear filters" row so the affordance is consistent
               across all three facets. Count + button always shown; button
               disabled when nothing is selected — no disappearing controls. -->
          <div class="flex items-center justify-between gap-2 px-3 pb-2">
            <span class="text-text-secondary text-xs tabular-nums">
              {{
                t("metrics.explorer.facets.selectedCount", { count: grid.selectedTypes.value.size })
              }}
            </span>
            <OButton
              variant="ghost-primary"
              size="xs"
              :disabled="!railHasSelection"
              data-test="metrics-explorer-type-clear"
              @click="clearActiveRail"
            >
              {{ t("metrics.explorer.facets.clearFilters") }}
            </OButton>
          </div>
          <!-- OCheckboxGroup owns the checked-state and toggling; each OCheckbox
               is a member via its `value`. `selectedTypes` stays a Set across the
               composable / URL state — the array<->Set conversion is confined to
               this one binding (`selectedTypesArray`). -->
          <OCheckboxGroup
            v-if="visibleTypeFacets.length"
            :model-value="selectedTypesArray"
            class="overflow-y-auto px-3 pb-2"
            @update:model-value="onSelectedTypesChange"
          >
            <OCheckbox
              v-for="facet in visibleTypeFacets"
              :key="facet.id"
              size="xs"
              :value="facet.id"
              :label="
                t('metrics.badge.facetWithCount', {
                  label: badgeLabel(facet.id),
                  count: facet.count,
                })
              "
              :data-test="`metrics-explorer-type-${facet.id}`"
            />
          </OCheckboxGroup>
          <OEmptyState
            v-else-if="!firstLoadPending"
            size="inline"
            icon="search-off"
            :title="t('metrics.explorer.facets.noTypeMatch')"
            data-test="metrics-explorer-type-empty"
          />
        </div>
      </aside>

      <!-- Right column: the search row on top, the grid beneath. Its left edge
           is where the grid cards start, so the search bar is width-matched to
           the cards (not the full page), and the facet panel to its left runs
           the full height alongside it. -->
      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        <!-- Wraps at any width: a docked side panel narrows this column, not the viewport. The search
             floors at its own content, because the toggle's labels vary by locale. -->
        <div
          class="border-border-default @container/metrics-toolbar flex flex-wrap items-center gap-2 gap-y-1 border-b px-3 py-2"
          data-test="metrics-explorer-search-row"
        >
          <!-- The scope toggle lives INSIDE the field, the way the dashboard
               list's folder scope does: it is a property of the search — which
               metrics you are looking through — not another control beside it. -->
          <OSearchInput
            v-model="grid.searchTerm.value"
            size="sm"
            clearable
            :debounce="200"
            :placeholder="t('metrics.explorer.searchPlaceholder')"
            data-test="metrics-explorer-search"
            class="min-w-auto flex-1 max-md:basis-full"
            :input-attrs="SEARCH_INPUT_ATTRS"
          >
            <template #icon-right>
              <OToggleGroup
                :model-value="grid.hideEmptyPanels.value ? 'with-data' : 'all'"
                type="single"
                class="self-center"
                data-test="metrics-explorer-data-scope"
                @update:model-value="onDataScope"
              >
                <!-- Below these row widths the widest locale's labels (fr) leave no five-character text box beside a
                     query; mobile keeps 18rem, where its narrower items still fit at 320. The tooltips still describe the icons. -->
                <OToggleGroupItem
                  value="with-data"
                  size="xs"
                  icon-left="show-chart"
                  :tooltip="t('metrics.explorer.withDataTitle')"
                  data-test="metrics-explorer-hide-empty"
                >
                  <span
                    class="lg:@max-[19.25rem]/metrics-toolbar:sr-only @max-[18rem]/metrics-toolbar:sr-only"
                    >{{ t("metrics.explorer.withData") }}</span
                  >
                </OToggleGroupItem>
                <OToggleGroupItem
                  value="all"
                  size="xs"
                  icon-left="all-inclusive"
                  :tooltip="t('metrics.explorer.allTitle')"
                  data-test="metrics-explorer-show-all"
                >
                  <span
                    class="lg:@max-[19.25rem]/metrics-toolbar:sr-only @max-[18rem]/metrics-toolbar:sr-only"
                    >{{ t("metrics.explorer.all") }}</span
                  >
                </OToggleGroupItem>
              </OToggleGroup>
            </template>
          </OSearchInput>

          <!-- Announced, so a screen reader hears the count change as the user
               types. `shrink-0` + `nowrap` so the growing search field does not
               wrap "60 of 3,315" across two lines. -->
          <span
            aria-live="polite"
            data-test="metrics-explorer-count"
            class="text-text-secondary min-w-[12ch] shrink-0 text-end text-xs whitespace-nowrap tabular-nums"
            :class="{ [STALE_DIM]: settledCount.dimmed.value }"
            :aria-busy="settledCount.state.value.loading ? 'true' : undefined"
          >
            <template v-if="settledCount.state.value.loading">
              <OSkeleton type="text" animation="none" class="inline-block h-3 w-10 align-middle" />
            </template>
            <template v-else>{{ settledCount.state.value.value }}</template>
          </span>

          <!-- Wrapping cannot shrink one strip, so below the widest locale's strip it scrolls in its own
               track; gated, because the scroll box clips the active chip's shadow. -->
          <OToggleGroup
            :model-value="[...grid.usageFilters.value]"
            type="multiple"
            class="@max-[24rem]/metrics-toolbar:max-w-full @max-[24rem]/metrics-toolbar:overflow-x-auto"
            data-test="metrics-explorer-usage-filter"
            @update:model-value="onUsageFilterChange"
          >
            <OToggleGroupItem
              v-for="opt in usageFilterOptions"
              :key="opt.value"
              :value="opt.value"
              size="sm"
              :data-test="`metrics-explorer-usage-${opt.value}`"
              >{{ opt.label }}</OToggleGroupItem
            >
          </OToggleGroup>
          <OSpinner
            v-if="grid.usageLoading.value"
            size="xs"
            :title="t('metrics.explorer.usageLoading')"
            data-test="metrics-explorer-usage-loading"
          />
          <OButton
            v-else-if="grid.usageError.value"
            variant="ghost-destructive"
            size="xs"
            icon-left="refresh"
            data-test="metrics-explorer-usage-retry"
            @click="grid.retryUsage"
          >
            {{ t("metrics.explorer.usageFailed") }}
          </OButton>

          <OToggleGroup
            v-model="sortModel"
            type="single"
            class="@max-[24rem]/metrics-toolbar:max-w-full @max-[24rem]/metrics-toolbar:overflow-x-auto"
            data-test="metrics-explorer-sort"
          >
            <OToggleGroupItem
              v-for="opt in sortOptions"
              :key="opt.value"
              :value="opt.value"
              size="sm"
              :tooltip="opt.tooltip"
              :data-test="`metrics-explorer-sort-${opt.value}`"
              >{{ opt.label }}</OToggleGroupItem
            >
          </OToggleGroup>

          <OToggleGroup v-model="viewModel" type="single" data-test="metrics-explorer-view">
            <OToggleGroupItem
              v-for="opt in viewOptions"
              :key="opt.value"
              :value="opt.value"
              size="sm"
              :icon-left="opt.icon"
              :tooltip="opt.label"
              :data-test="`metrics-explorer-view-${opt.value}`"
            />
          </OToggleGroup>

          <ExplorerSavedViews
            v-model:active-view-id="activeViewId"
            v-model:active-view-state="activeViewState"
            :state="viewState"
            @apply="onApplyView"
            @clear="onClearView"
            @saved="onViewSaved"
          />

          <!-- Convert to dashboard: each favourite becomes a panel. FAVOURITES
               only, where they are what's on screen. -->
          <OTooltip
            v-if="isWorkspace && grid.favorites.value.length && dashboardsLocked"
            :content="dashboardsLockedReason"
          >
            <span class="inline-flex">
              <OButton
                variant="outline"
                size="sm-action"
                disabled
                data-test="metrics-explorer-convert-dashboard"
              >
                <template #icon-left>
                  <OIcon
                    name="lock"
                    class="lock-chip"
                    size="sm"
                    data-test="metrics-explorer-convert-dashboard-lock"
                  />
                </template>
                {{ t("metrics.explorer.convertToDashboard") }}
              </OButton>
            </span>
          </OTooltip>
          <OButton
            v-else-if="isWorkspace && grid.favorites.value.length"
            variant="outline"
            size="sm-action"
            icon-left="dashboard-customize"
            data-test="metrics-explorer-convert-dashboard"
            @click="openConvertToDashboard"
          >
            {{ t("metrics.explorer.convertToDashboard") }}
            <OTooltip
              :content="
                t('metrics.explorer.convertToDashboardTooltip', {
                  count: grid.favorites.value.length,
                })
              "
              shortcut-id="metricsAddToDashboard"
            />
          </OButton>
        </div>

        <section
          ref="scrollRef"
          class="min-w-0 flex-1 overflow-y-auto p-3"
          :class="gridVisible ? '' : 'flex flex-col items-center justify-center'"
          data-test="metrics-explorer-scroll"
        >
          <div
            v-if="showLoading"
            class="flex h-3/5 flex-col items-center justify-center gap-2.5 opacity-80"
          >
            <OSpinner size="lg" />
            <span>{{ t("metrics.explorer.loading") }}</span>
          </div>

          <OEmptyState
            v-else-if="grid.loadError.value"
            size="block"
            preset="load-error"
            :description="raw(grid.loadError.value)"
            data-test="metrics-explorer-load-error"
            @action="retryStreams"
          />

          <OAccessLock
            v-else-if="grid.loadDenied.value"
            :denials="streamListDenials"
            size="block"
            data-test="metrics-explorer-load-denied"
          />

          <!-- Zero metrics in the org — a "set up ingestion" state, not a filter
             miss. `:actions` replaces the preset's generic "Set up ingestion"
             card with the metrics-specific one (a bare action-label would lose
             to the preset's cards), and the click goes to the in-app Data
             Sources metrics page, where ingestion is actually set up — not out
             to external docs. -->
          <FirstDataPanel
            v-else-if="!grid.cards.value.length"
            signal="metrics"
            variant="full"
            @detected="grid.loadStreams(true)"
          >
            <OEmptyState
              size="block"
              preset="no-streams"
              :title="t('metrics.explorer.noMetrics')"
              :actions="noMetricsActions"
              data-test="metrics-explorer-no-metrics"
              @action="openMetricsIngestion"
            />
          </FirstDataPanel>

          <!-- FAVOURITES with none added yet — the reason is not "filters hid
             everything", so show the right guidance (add one in Explore) and NO
             filter-clearing action. -->
          <OEmptyState
            v-else-if="isWorkspace && !grid.favorites.value.length"
            size="block"
            variant="create"
            illustration="board"
            :title="t('metrics.explorer.workspace.emptyScratchpadTitle')"
            :description="t('metrics.explorer.workspace.emptyScratchpadDesc')"
            data-test="metrics-workspace-empty-grid"
          />

          <!-- Every card checked so far is empty but candidates remain: not a verdict, so no remedies, just Show more below. -->
          <OEmptyState
            v-else-if="!gridItems.length && grid.hasMore.value"
            size="block"
            variant="no-results"
            illustration="no-results"
            :title="t('metrics.explorer.noMatchYet')"
            :description="t('metrics.explorer.noMatchYetHint')"
            data-test="metrics-explorer-no-match-yet"
          />

          <!-- Every remedy the hint names, as an action card — but only the ones
             that would actually change anything right now: each card is gated
             on its own cause being active. "Clear all filters" is always last. -->
          <OEmptyState
            v-else-if="!gridItems.length"
            size="block"
            preset="no-search-results"
            :title="t('metrics.explorer.noMatch')"
            :description="raw(noMatchDescription)"
            :actions="noMatchActions"
            data-test="metrics-explorer-no-match"
            @action="onEmptyStateAction"
          />

          <!-- Virtualized by ROW: only visible rows exist in the DOM, so ECharts
             instances are created and disposed along with them. -->
          <div
            v-else
            class="relative w-full"
            :style="{ height: `${virtualizer.getTotalSize()}px` }"
          >
            <!-- The row box owns the vertical rhythm: its height is exactly the
               virtualizer's estimate, and `pb-3` carves the gap out of it (the
               box is border-box). Cards stretch to fill what's left, so a row is
               always the height the virtualizer positioned it at — otherwise
               rows sit closer together than the cards are tall and visibly
               collide. -->
            <div
              v-for="row in virtualizer.getVirtualItems()"
              :key="row.key as PropertyKey"
              class="absolute top-0 left-0 w-full pb-3"
              :class="isGrid ? 'grid gap-3' : 'flex flex-col gap-3'"
              :style="{
                transform: `translateY(${row.start}px)`,
                height: `${row.size}px`,
                gridTemplateColumns: isGrid ? `repeat(${columns}, minmax(0, 1fr))` : undefined,
              }"
            >
              <template
                v-for="(card, offset) in rowsOfCards[row.index]"
                :key="card?.name ?? `placeholder-${row.index * columns + offset}`"
              >
                <div
                  v-if="!card"
                  class="border-border-default rounded-default flex h-full flex-col overflow-hidden border"
                  data-test="metrics-explorer-card-placeholder"
                >
                  <PanelBar class="gap-2">
                    <OSkeleton type="text" animation="none" class="h-3 w-40" aria-hidden="true" />
                  </PanelBar>
                  <!-- A slot is only drawn while the grid's emptiness sweep is still running. -->
                  <div class="relative min-h-0 flex-1">
                    <LoadingProgress :loading="true" :loading-progress-percentage="0" />
                    <PanelChartPlaceholder />
                  </div>
                </div>
                <MetricCard
                  v-else
                  :card="card"
                  :preview="grid.previews.value[card.name]"
                  :queries="queriesFor(card)"
                  :index="row.index * columns + offset"
                  :time-range="grid.timeRange.value"
                  :exemplars-eligible="grid.exemplarEligible(card)"
                  :exemplars-on="grid.exemplarsEnabled(card.name)"
                  :exemplars-swaps-variant="grid.exemplarSwapsVariant(card)"
                  :exemplars="grid.exemplarStateOf(card.name)"
                  @toggle-exemplars="grid.toggleExemplars"
                  @retry-exemplars="grid.retryExemplars"
                  @visible="onCardVisible"
                  @hidden="onCardHidden"
                  @refresh="grid.refreshCard"
                  @open-detail="openDetail"
                  @zoom="onCardZoom"
                />
              </template>
            </div>
          </div>

          <div
            v-if="grid.hasMore.value && !showLoading && !grid.loadError.value"
            class="flex justify-center py-4"
          >
            <OButton
              variant="outline"
              size="sm"
              :loading="grid.showingMore.value"
              :disabled="grid.showingMore.value"
              data-test="metrics-explorer-show-more"
              @click="grid.showMore"
            >
              <!-- From the constant, not a literal: a hardcoded 9 here would go on
                 promising 9 after the increment changed, and reveal a different
                 number. -->
              {{ showMoreLabel }}
            </OButton>
          </div>
        </section>
      </div>
    </div>

    <!-- The grid stays paused while this replaces it; the page's filters apply here too. -->
    <MetricDetailView
      v-else-if="detailOpen"
      :key="detailMetric ?? ''"
      :card="detailCard"
      :metric-name="detailMetric ?? ''"
      :loading="detailLoading"
      :labels-pending="detailSchemasPending"
      :range-changing="!!rangeChange"
      :seed="detailSeed"
      :tab="detailTab"
      :breakdown-label="breakdownLabel"
      :compare="compareOffset"
      :forecast="forecastMethod"
      :forecast-horizon="forecastHorizon"
      :step-seconds="detailCard ? grid.detailStepFor(detailCard) : 0"
      :overview="detailOverview"
      :panel-queries="detailPanelQueries"
      :chart-of="chartOf"
      :is-favorite="!!detailMetric && grid.favorites.value.includes(detailMetric)"
      :all-cards="grid.cards.value"
      :labels-by-stream="grid.labelsByStream.value"
      :ensure-schemas="grid.ensureSchemas"
      :prefix-of="grid.prefixOf"
      :family-of="grid.familyOf"
      :filters="grid.labelFilters.value"
      :inapplicable-filters="detailCard ? grid.inapplicableLabelFilters(detailCard) : []"
      :is-label-eligible="grid.isLabelEligible"
      :time-range="grid.timeRange.value"
      :rate-window="detailCard ? grid.rateWindowFor(detailCard) : ''"
      :panel-rate-window="panelRateWindowFor(detailMetric ?? '')"
      :nan-guard="!!(detailMetric && grid.previews.value[detailMetric]?.nanGuardApplied)"
      :color="detailColor"
      :color-of="colorOf"
      :run-query="runDetailPreview"
      :exemplars-eligible="!!detailCard && grid.exemplarEligible(detailCard)"
      :exemplars-on="!!detailMetric && grid.exemplarsEnabled(detailMetric)"
      :exemplars-swaps-variant="!!detailCard && grid.exemplarSwapsVariant(detailCard)"
      :exemplars="detailMetric ? grid.exemplarStateOf(detailMetric) : undefined"
      @close="closeDetail"
      @overview-status="onDetailOverviewStatus"
      @open-visualize="onDetailOpenVisualize"
      @toggle-favorite="detailMetric && grid.toggleFavorite(detailMetric)"
      @configure="detailCard && onConfigure(detailCard)"
      @toggle-exemplars="detailCard && grid.toggleExemplars(detailCard)"
      @retry-exemplars="detailCard && grid.retryExemplars(detailCard)"
      @update:tab="onDetailTab"
      @update:breakdown-label="onBreakdownLabel"
      @update:compare="compareOffset = $event"
      @update:forecast="onForecastMethod"
      @update:forecast-horizon="forecastHorizon = $event"
      @open-related="onOpenRelated"
      @add-filter="onBreakdownAddFilter"
    />

    <OEmptyState
      v-else-if="mode === 'visualize' && visualizeLoadFailed"
      class="min-h-0 flex-1"
      size="block"
      preset="load-error"
      data-test="metrics-visualize-load-error"
      @action="retryVisualize"
    />

    <!-- VISUALIZE mode — the query-driven workspace. Mounts the constrained
         pageType="metrics" PanelEditor (same engine as the metrics editor route),
         where the user writes PromQL and builds a chart. Keyed on mode so it
         re-initialises its panel state cleanly each time Visualize is entered. -->
    <MetricsVisualize
      v-else-if="mode === 'visualize'"
      ref="visualizeRef"
      :key="`metrics-visualize-${visualizeMount}`"
      class="min-h-0 flex-1"
      :selected-date-time="visualizeDateTime"
      :seed="visualizeSeed"
      :link-seed="visualizeSeedFromLink"
      @seed-consumed="onVisualizeSeedConsumed"
      @update:time-range="onVisualizeTimeRange"
      @run="onVisualizeRun"
    />

    <FunctionConfigDialog
      v-if="dialogCard && dialogDefaults"
      v-model="dialogOpen"
      :card="dialogCard"
      :defaults="dialogDefaults"
      :override="grid.overrides.value[dialogCard.name] ?? null"
      :color="dialogColor"
      :run-preview="runDialogPreview"
      @apply="onApplyOverride"
      @restore="onRestoreOverride"
    />

    <!-- Convert to dashboard: adds every pinned metric as its own panel. Reuses
         the metrics AddToDashboard dialog in its multi-panel mode. -->
    <AddToDashboard
      v-if="convertDialogMounted"
      v-model:open="convertDialogOpen"
      :dashboard-panel-data="{ data: {} }"
      :panels="convertPanels"
    />
  </div>
</template>

<script lang="ts">
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  onBeforeUnmount,
  onErrorCaptured,
  onMounted,
  ref,
  watch,
} from "vue";
import type { AcceptableValue } from "reka-ui";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import useNotifications from "@/composables/useNotifications";
import { MAX_FILTER_BRANCHES } from "@/components/promql/labelBoolean";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import useTheme from "@/composables/useTheme";
import { useVirtualizer } from "@tanstack/vue-virtual";
import { isEqual, debounce } from "lodash-es";

import DateTimePickerDashboard from "@/components/DateTimePickerDashboard.vue";
import AutoRefreshInterval from "@/components/AutoRefreshInterval.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageHeaderStatus from "@/lib/core/PageHeader/OPageHeaderStatus.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OCheckboxGroup from "@/lib/forms/Checkbox/OCheckboxGroup.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OAccessLock from "@/components/access/OAccessLock.vue";
import { streamListDenial } from "@/composables/useAccessStore";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODataAge from "@/lib/core/RefreshButton/ODataAge.vue";
import ORegionStatus from "@/lib/feedback/RegionStatus/ORegionStatus.vue";
import { useRegionLoading } from "@/lib/feedback/RegionStatus/useRegionLoading";
import PanelBar from "@/components/common/PanelBar.vue";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import { useSettledValue } from "@/composables/useSettledValue";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { STALE_DIM, STALE_DIM_DELAY_MS } from "@/lib/styles/motion";
import { formatRangeLength, formatRefreshFailed } from "@/utils/formatters";
import { clearForbiddenReads } from "@/utils/forbiddenReads";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import FirstDataPanel from "@/components/ingestion/FirstDataPanel.vue";
import AnomalyOriginBanner from "@/components/alerts/AnomalyOriginBanner.vue";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import { useAutoRunToggle } from "@/composables/dashboard/useAutoRunToggle";
import useBreakpoint from "@/composables/useBreakpoint";

import ShareButton from "@/components/common/ShareButton.vue";
import MetricCard from "./MetricCard.vue";
import PrefixFilterPanel from "./PrefixFilterPanel.vue";
import LabelFilterBar from "./LabelFilterBar.vue";
import FunctionConfigDialog from "./FunctionConfigDialog.vue";
import MetricDetailView, { type DetailStatus } from "./MetricDetailView.vue";
import ExplorerSavedViews from "./ExplorerSavedViews.vue";
import QueryHistoryDrawer from "../QueryHistoryDrawer.vue";
import RecentSearchesButton from "@/components/queryHistory/RecentSearchesButton.vue";
import RecentSearchesFocusDropdown from "@/components/queryHistory/RecentSearchesFocusDropdown.vue";
import { useRecentSearchesEditorHost } from "@/composables/queryHistory/useRecentSearchesEditorHost";
import { metricsEditorIsEmpty, metricsEditorIsEmptyWith } from "@/utils/queryHistory/metrics";

import useMetricsExplorerGrid, {
  PAGE_SIZE_INCREMENT,
  hasSamples,
  type LabelFilter,
  type QueryWindow,
} from "@/composables/metrics/useMetricsExplorerGrid";
import { PreviewCancelledError } from "@/composables/metrics/useMetricsPreviewQueue";
import { buildPanelDataForCard } from "@/utils/metrics/metricsHandoff";
import {
  getMetricsConfig,
  encodeMetricsConfig,
  decodeMetricsConfig,
  legacyLinkToVisualizeQuery,
} from "@/composables/metrics/metricsUrlState";
import { AI_CHAT_QUERY } from "@/utils/assistant/explorerRoutes";
import { hasMetricsOverrideParams } from "@/utils/metrics/metricsEditorParams";
import { PANEL_PERCENTILE_WINDOW, PANEL_RATE_WINDOW } from "@/utils/metrics/metricDefaults";
import { BADGE_LABEL_KEYS, cardColorForIndex } from "@/utils/metrics/metricPalette";
import {
  EXPLORER_FILTER_PARAM_KEYS,
  explorerFiltersToQuery,
  queryToExplorerFilters,
  type CompareOffset,
  type DetailTab,
} from "@/utils/metrics/explorerUrlState";
import type { ForecastHorizon, ForecastMethod } from "@/utils/metrics/forecast";
import {
  queryParamsToSelectedDate,
  selectedDateToQueryParams,
  refreshLabelToInterval,
  refreshIntervalToLabel,
  type SelectedDate,
} from "@/utils/dashboard/urlTimeParams";
import { pickerSavedDate } from "@/utils/metrics/queryHistory";
import type { ExplorerViewState } from "@/utils/metrics/explorerSavedView";
import { operandStreamsOf, type MetricCard as MetricCardModel } from "@/utils/metrics/metricFamily";
import analytics from "@/services/product_analytics";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { lazyPartRetry } from "@/utils/lazyPartRetry";

// Visualize mode only: keeps the panel editor off the Explore first load.
const MetricsVisualize = defineAsyncComponent({
  loader: () => import("./MetricsVisualize.vue"),
  loadingComponent: PanelChartPlaceholder,
  delay: 0,
});
// Mounted on first open: the folder picker and its icon set stay off the first load.
const AddToDashboard = defineAsyncComponent(() => import("../AddToDashboard.vue"));

/**
 * Card min width; drives the responsive column count.
 *
 * 400 rather than 300 so a row holds one fewer, wider card: at 1200/1600/2000px
 * of grid this yields 3/4/5 columns instead of 4/5/6. Wider cards give the
 * sparkline more horizontal room and let more of the metric name show before it
 * ellipsizes.
 */
const CARD_MIN_WIDTH = 400;

/** Vertical gap between rows, carved out of the row box by `pb-3`. */
const ROW_GAP = 12;
/** How tall one card is, in both views. */
const CARD_HEIGHT = 224;
/**
 * Card height + the gap. The row box is sized to exactly this.
 * The same in both views (one constant rather than two, so they cannot drift).
 */
const ROW_HEIGHT = CARD_HEIGHT + ROW_GAP;

// The native default `size` of twenty characters would set most of the search's floor; five keeps a short text box.
const SEARCH_INPUT_ATTRS = { size: 5 };

export default defineComponent({
  name: "MetricsExplorer",
  components: {
    OPageHeaderStatus,
    OSkeleton,
    ODataAge,
    ORegionStatus,
    PanelBar,
    LoadingProgress,
    PanelChartPlaceholder,
    FirstDataPanel,
    AnomalyOriginBanner,
    DateTimePickerDashboard,
    AutoRefreshInterval,
    OButton,
    OIcon,
    OCheckbox,
    OCheckboxGroup,
    OInput,
    OSearchInput,
    OSpinner,
    OEmptyState,
    OAccessLock,
    OTooltip,
    OToggleGroup,
    OToggleGroupItem,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    OButtonGroup,
    ShareButton,
    MetricCard,
    MetricsVisualize,
    AddToDashboard,
    PrefixFilterPanel,
    LabelFilterBar,
    FunctionConfigDialog,
    MetricDetailView,
    ExplorerSavedViews,
    QueryHistoryDrawer,
    RecentSearchesButton,
    RecentSearchesFocusDropdown,
  },
  setup() {
    const { t } = useI18nTyped();
    const { showErrorNotification } = useNotifications();

    /** A link whose label groups expand past the cap loses them; say so rather than filter less in silence. */
    const notifyGroupsOverCap = (f: { labelGroupsOverCap?: number }) => {
      if (!f.labelGroupsOverCap) return;
      showErrorNotification(
        t("metrics.labelGroups.tooManyBranches", {
          count: f.labelGroupsOverCap,
          max: MAX_FILTER_BRANCHES,
        }),
      );
    };
    const store = useStore();
    const { locked: dashboardsLocked, lockedReason: dashboardsLockedReason } =
      useLicenseLock("dashboards");
    const router = useRouter();
    const route = useRoute();
    const grid = useMetricsExplorerGrid(t);

    const scrollRef = ref<HTMLElement | null>(null);
    const dateTimePickerRef = ref<any>(null);
    const refreshInterval = ref(0);
    /** A factory, not a literal: the route watcher resets to this too. */
    const defaultSelectedDate = (): SelectedDate => ({
      valueType: "relative",
      startTime: null,
      endTime: null,
      relativeTimePeriod: "15m",
    });
    const selectedDate = ref<any>(defaultSelectedDate());

    const { isDark } = useTheme();
    const isGrid = computed(() => grid.viewMode.value === "grid");
    // The rendered slice. Colour index is a card's position here, which is a
    // prefix of the full sorted set, so colours stay stable as pages are added.
    const visibleCards = computed(() => grid.displayed.value.cards);
    // `null` marks a slot with no card to draw: not known yet (trailing), or known empty while the slice settles.
    const gridItems = computed<(MetricCardModel | null)[]>(() => [
      ...visibleCards.value.map((card) =>
        grid.displayed.value.emptyHeld.has(card.name) ? null : card,
      ),
      ...Array.from({ length: grid.displayed.value.placeholders }, () => null),
    ]);

    const refreshing = ref(false);
    // Refresh and Retry are a person's call, so a refusal remembered before a grant must not answer them.
    const retryStreams = () => {
      clearForbiddenReads(store.state.selectedOrganization.identifier);
      return grid.loadStreams(true);
    };
    // Swapping the grid for the spinner during a refresh's stream reload unmounts every card, emptying `onScreen` before the re-query runs.
    const showLoading = computed(() => grid.loading.value && !refreshing.value);
    const streamListDenials = computed(() => [
      streamListDenial(store.state.selectedOrganization.identifier, "metrics"),
    ]);

    // Whether the body is rendering the virtualized grid vs a state placeholder
    // (loading / error / empty). The grid must stay top-aligned for the
    // virtualizer; every placeholder is centered in the scroll area instead.
    // `visibleCards.length > 0` implies not-loading, not-errored, and — in
    // Workspace — that favorites matched, so it's exactly the grid's own branch.
    const gridVisible = computed(
      () => !showLoading.value && !grid.loadError.value && gridItems.value.length > 0,
    );

    // Just the count. It used to append "· N no-data hidden", but the checkbox
    // sitting right beside it already says the no-data cards are hidden — the
    // suffix restated the control next to it and wrapped onto two lines doing
    // it. The exact number still appears where it is actually needed: the empty
    // state, where it explains why the grid has nothing in it.
    // Matches, not the loaded page: unqueried candidates count, known-empty ones do not while "With data" is on.
    const countText = (shown: number) => {
      const total = grid.cards.value.length;
      return shown === total
        ? total.toLocaleString()
        : `${shown.toLocaleString()} of ${total.toLocaleString()}`;
    };
    const resultCountLabel = computed(() => countText(grid.filteredCards.value.length));
    // Written once per settled sweep, never decremented card by card; the total is unknown, not 0, until the list first loads.
    const listSettled = ref(grid.cards.value.length > 0);
    watch(
      () => grid.loading.value,
      (on, was) => {
        if (was && !on) listSettled.value = true;
      },
    );
    const settledCount = useSettledValue(() => ({
      value: countText(grid.filteredCards.value.length),
      busy: grid.holding.value || !listSettled.value,
      key: grid.pageSlice.value.map((card) => card.name).join("|"),
    }));

    /* ---------------------------------------------------------- toolbar */

    const sortOptions = computed(() => [
      { value: "a-z", label: t("metrics.explorer.sortAsc"), tooltip: undefined },
      { value: "z-a", label: t("metrics.explorer.sortDesc"), tooltip: undefined },
      {
        value: "dashboards",
        label: t("metrics.explorer.sortDashboards"),
        tooltip: t("metrics.explorer.sortDashboardsTitle"),
      },
      {
        value: "alerts",
        label: t("metrics.explorer.sortAlerts"),
        tooltip: t("metrics.explorer.sortAlertsTitle"),
      },
    ]);
    const usageFilterOptions = computed(() => [
      { value: "dashboards", label: t("metrics.explorer.usageInDashboards") },
      { value: "alerts", label: t("metrics.explorer.usageHasAlerts") },
      { value: "slos", label: t("metrics.explorer.usageInSlos") },
    ]);
    const onUsageFilterChange = (value: any) => {
      grid.usageFilters.value = new Set(Array.isArray(value) ? value : []);
    };
    const viewOptions = computed(() => [
      { value: "grid", label: t("metrics.explorer.viewGrid"), icon: "grid-on" },
      { value: "rows", label: t("metrics.explorer.viewRows"), icon: "list" },
    ]);

    /**
     * The no-data suffix on the empty state. Two keys rather than an
     * interpolated verb: "is"/"are" is not a value a translator can be handed.
     */
    const noDataHiddenLabel = computed(() =>
      t(
        grid.emptyHiddenCount.value === 1
          ? "metrics.explorer.noDataHiddenOne"
          : "metrics.explorer.noDataHiddenMany",
        { count: grid.emptyHiddenCount.value },
      ),
    );

    const showMoreLabel = computed(() =>
      t("metrics.explorer.showMore", {
        count: Math.min(PAGE_SIZE_INCREMENT, grid.remainingCount.value),
        remaining: grid.remainingCount.value.toLocaleString(),
      }),
    );

    /**
     * OToggleGroup emits `undefined` when the ACTIVE item is clicked again — it
     * models a deselect. There is no third state here (a metric list is either
     * filtered to what has data or it is not), so an undefined is ignored and the
     * current choice stands.
     */
    const onDataScope = (value: any) => {
      if (value) grid.hideEmptyPanels.value = value === "with-data";
    };

    // Same reason: the explorer always has exactly one sort and one view.
    const sortModel = computed({
      get: () => grid.sortBy.value,
      set: (v: any) => {
        if (v) grid.sortBy.value = v;
      },
    });
    const viewModel = computed({
      get: () => grid.viewMode.value,
      set: (v: any) => {
        if (v) grid.viewMode.value = v;
      },
    });

    // Page mode — the Explore browse grid vs the query-driven Visualize
    // workspace. Local to the component (it is not grid data), synced to the URL
    // as `?mode=` like Logs' `logs_visualize_toggle`. The setter ignores the
    // OToggleGroup deselect (undefined) so a re-click can't leave a blank mode.
    const mode = ref<"explore" | "visualize" | "workspace">("explore");
    const isExplore = computed(() => mode.value === "explore");
    const isWorkspace = computed(() => mode.value === "workspace");
    // Explore and Workspace share the grid + facet body (Workspace adds a views
    // rail); only Visualize swaps to the query workspace.
    const isGridMode = computed(() => mode.value === "explore" || mode.value === "workspace");

    // Not a mode, so the grid's mode survives and closing returns to the grid that was showing.
    const detailMetric = ref<string | null>(null);
    const detailTab = ref<DetailTab | null>(null);
    const breakdownLabel = ref<string | null>(null);
    const compareOffset = ref<CompareOffset | null>(null);
    const forecastMethod = ref<ForecastMethod | null>(null);
    const forecastHorizon = ref<ForecastHorizon | null>(null);
    const detailOpen = computed(() => isGridMode.value && !!detailMetric.value);

    // One page-level sentence for every card whose refresh failed over a kept chart (ruling 18).
    const failedSummary = computed(() => {
      const shown = visibleCards.value.map((card) => grid.previews.value[card.name]);
      const failed = shown.filter((preview) => preview?.stale && preview.failedAt);
      if (!failed.length) return null;
      return {
        failedAt: Math.max(...failed.map((preview) => preview!.failedAt ?? 0)),
        dataFrom: Math.min(...failed.map((preview) => preview!.lastTriggeredAt ?? Date.now())),
        count: failed.length,
        total: shown.filter((preview) => preview?.results?.length).length,
      };
    });

    // Only a running request counts: a kept chart off screen re-queries when it is next seen, not now.
    const isRangeLoading = (name: string) => {
      const preview = grid.previews.value[name];
      return !!preview?.windowStale && preview.status === "loading";
    };
    /** Window lengths (s) of a range change still landing: "Showing last {from} · loading last {to}". */
    const rangeChange = ref<{ from: number; to: number } | null>(null);
    /** The detail's main chart, which stands for the page while the detail covers the paused grid. */
    const detailChartStatus = ref<DetailStatus>({
      loading: false,
      drawn: false,
      failed: false,
      failure: null,
    });
    const onDetailOverviewStatus = (status: DetailStatus) => {
      detailChartStatus.value = status;
    };
    // A range change still landing belongs to the surface it started on.
    watch(detailOpen, () => {
      rangeChange.value = null;
    });
    const rangeLoading = computed(() => {
      if (!rangeChange.value) return false;
      if (detailOpen.value) return detailChartStatus.value.loading;
      return grid.holding.value || visibleCards.value.some((card) => isRangeLoading(card.name));
    });
    const rangeStatusShown = useDelayedFlag(() => rangeLoading.value, STALE_DIM_DELAY_MS);
    const rangeWords = (spoken: boolean) => {
      const change = rangeChange.value;
      if (!change) return null;
      return {
        from: formatRangeLength(t, change.from, { spoken }),
        to: formatRangeLength(t, change.to, { spoken }),
      };
    };
    const rangeStatusText = computed(() => {
      const words = rangeWords(false);
      return words ? t("regionStatus.rangeChange", words) : null;
    });

    const region = useRegionLoading({
      busy: () =>
        isGridMode.value && (rangeLoading.value || (!detailOpen.value && refreshing.value)),
      noun: "charts",
      loading: () => {
        const words = rangeWords(true);
        return words ? t("regionStatus.rangeChangeSpoken", words) : null;
      },
      result: () => {
        const words = rangeWords(true);
        if (!words || (detailOpen.value && detailChartStatus.value.failed)) return null;
        return t("regionStatus.rangeSettled", { to: words.to });
      },
      // The open detail owns the outcome; the paused grid's failures are not on screen.
      error: () => {
        if (detailOpen.value) return detailChartStatus.value.failure;
        const summary = failedSummary.value;
        return summary
          ? formatRefreshFailed(t, {
              failedAt: summary.failedAt,
              dataFrom: summary.dataFrom,
              count: summary.count,
              total: summary.total,
            })
          : null;
      },
    });
    // After the region helper has read the settle words above.
    watch(rangeLoading, (on) => {
      if (!on) rangeChange.value = null;
    });

    const setMode = (v: boolean | AcceptableValue | AcceptableValue[]) => {
      if (v !== "explore" && v !== "visualize" && v !== "workspace") return;
      // Pause BEFORE the mode flips, synchronously. The watcher below also keeps
      // `paused` in sync, but it runs after the DOM has begun tearing the grid
      // down — and the teardown's own "card visible" events would already have
      // fired a query each. Setting it here closes that window.
      // Visualize has no detail view; one left set would reopen on the way back.
      if (v === "visualize") closeDetail();
      grid.paused.value = v === "visualize" || !!detailMetric.value;
      mode.value = v;
    };

    const { isMobile } = useBreakpoint();
    const modeOptions = computed(
      () =>
        [
          { value: "explore", icon: "search", label: t("metrics.explorer.modeExplore") },
          { value: "visualize", icon: "build", label: t("metrics.explorer.modeVisualize") },
          { value: "workspace", icon: "star-outline", label: t("metrics.explorer.modeWorkspace") },
        ] as const,
    );
    const currentModeOption = computed(
      () => modeOptions.value.find((o) => o.value === mode.value) ?? modeOptions.value[0],
    );

    // The Favourites tab = only the metrics you ♥'d. So it forces the
    // favourites-only narrowing; Explore browses everything. `showFavoritesOnly`
    // is the existing narrowing mechanism — the mode drives it.
    watch(
      isWorkspace,
      (on) => {
        grid.showFavoritesOnly.value = on;
      },
      { immediate: true },
    );

    // Paused whenever off screen: a mode switch changes the slice, and its sweep re-queries every card.
    watch(
      () => isGridMode.value && !detailMetric.value,
      (on) => {
        grid.paused.value = !on;
      },
      { immediate: true },
    );

    /* ---------------------------------------------------------- layout */

    const containerWidth = ref(1200);
    // Grid view holds at most two columns (a 2-up layout): wider cards give the
    // sparkline more horizontal room and let more of the metric name show. On a
    // narrow container it still drops to one; it never grows past two.
    const MAX_GRID_COLUMNS = 2;
    const columns = computed(() =>
      isGrid.value
        ? Math.min(MAX_GRID_COLUMNS, Math.max(1, Math.floor(containerWidth.value / CARD_MIN_WIDTH)))
        : 1,
    );

    const rowsOfCards = computed(() => {
      const size = columns.value;
      const out: (MetricCardModel | null)[][] = [];
      for (let i = 0; i < gridItems.value.length; i += size) {
        out.push(gridItems.value.slice(i, i + size));
      }
      return out;
    });

    const virtualizer = useVirtualizer(
      computed(() => ({
        count: rowsOfCards.value.length,
        getScrollElement: () => scrollRef.value,
        estimateSize: () => ROW_HEIGHT,
        overscan: 2,
      })),
    );

    let resizeObserver: ResizeObserver | null = null;

    // (Re)attach the width observer to the CURRENT scroll element, disconnecting
    // any previous one. Also sets the width immediately from `clientWidth`, so the
    // column count is right on the first frame after the body (re)mounts rather
    // than waiting for the observer's first async callback.
    const observeScrollWidth = () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      const el = scrollRef.value;
      if (!el || typeof ResizeObserver === "undefined") return;
      containerWidth.value = el.clientWidth || containerWidth.value;
      resizeObserver = new ResizeObserver((entries) => {
        containerWidth.value = entries[0]?.contentRect.width ?? 1200;
      });
      resizeObserver.observe(el);
    };

    /* ----------------------------------------------------------- rails */

    // Three filter panels, metric type last.
    //
    // Prefix and suffix carry a `glyph` instead of an `icon`: `A_` and `_Z` say
    // "matches the start of the name" / "matches the end" more plainly than any
    // icon in the registry does. Where an `icon` IS given, the name must be a
    // key in OIcon's registry — an unknown name renders nothing, silently.
    const rails = computed<
      Array<{
        id: "prefix" | "suffix" | "type";
        label: I18nText;
        /** Active selections in this rail's panel — the toggle's count. */
        count: number;
      }>
    >(() => [
      {
        id: "prefix",
        label: t("metrics.explorer.tabPrefix"),
        count: grid.selectedPrefixes.value.size,
      },
      {
        id: "suffix",
        label: t("metrics.explorer.tabSuffix"),
        count: grid.selectedSuffixes.value.size,
      },
      {
        id: "type",
        label: t("metrics.explorer.tabType"),
        count: grid.selectedTypes.value.size,
      },
    ]);

    // The facet panel is always open — selecting a facet switches which one it
    // shows; it never collapses to nothing. OToggleGroup emits `undefined` on a
    // re-click (it models a deselect); we IGNORE that so the active facet stays
    // put and the panel never blanks. Default is prefix (grid composable).
    const selectRail = (id: boolean | AcceptableValue | AcceptableValue[]) => {
      if (!id) return;
      grid.activeRail.value = id as "prefix" | "suffix" | "type";
    };

    /** The ACTIVE panel's selection — what the title row's Clear acts on. */
    const activeRailSelection = computed(() =>
      grid.activeRail.value === "prefix"
        ? grid.selectedPrefixes
        : grid.activeRail.value === "suffix"
          ? grid.selectedSuffixes
          : grid.selectedTypes,
    );

    const railHasSelection = computed(() => activeRailSelection.value.value.size > 0);

    const clearActiveRail = () => {
      activeRailSelection.value.value = new Set();
    };

    /** The empty state's single way out: every filter, including no-data. */
    const onClearAllFilters = () => {
      grid.clearFilters();
      grid.hideEmptyPanels.value = false;
    };

    /**
     * The hint, with the hidden-count sentence in front when it applies. In
     * Favorites the prefix/suffix facets are ignored, so the hint there must not
     * name them (it would point at a remedy that changes nothing).
     */
    const noMatchDescription = computed(() => {
      const hint = grid.showFavoritesOnly.value
        ? t("metrics.explorer.noMatchHintFavorites")
        : t("metrics.explorer.noMatchHint");
      return grid.emptyHiddenCount.value ? `${noDataHiddenLabel.value} ${hint}` : hint;
    });

    /**
     * One card per remedy the hint names — gated on its cause, so a card is
     * never an offer to clear something that is not set. Keys, not strings:
     * OEmptyState's action cards run titleKey/descriptionKey through t().
     */
    const noMatchActions = computed(() => {
      const actions: EmptyStateAction[] = [];
      if (grid.searchTerm.value) {
        actions.push({
          id: "clear-search",
          icon: "search",
          titleKey: "metrics.explorer.emptyActions.clearSearch",
          descriptionKey: "metrics.explorer.emptyActions.clearSearchDesc",
        });
      }
      if (grid.labelFilters.value.length) {
        actions.push({
          id: "clear-labels",
          icon: "label",
          titleKey: "metrics.explorer.emptyActions.clearLabels",
          descriptionKey: "metrics.explorer.emptyActions.clearLabelsDesc",
        });
      }
      // Favorites ignores prefix/suffix/type (their panel is Explore-only), so
      // clearing them would not change the result — don't offer it there.
      if (
        !grid.showFavoritesOnly.value &&
        (grid.selectedPrefixes.value.size ||
          grid.selectedSuffixes.value.size ||
          grid.selectedTypes.value.size)
      ) {
        actions.push({
          id: "clear-facets",
          icon: "filter-list",
          titleKey: "metrics.explorer.emptyActions.clearFacets",
          descriptionKey: "metrics.explorer.emptyActions.clearFacetsDesc",
        });
      }
      if (grid.showFavoritesOnly.value) {
        actions.push({
          id: "clear-favorites",
          icon: "star",
          titleKey: "metrics.explorer.emptyActions.clearFavorites",
          descriptionKey: "metrics.explorer.emptyActions.clearFavoritesDesc",
        });
      }
      if (grid.hideEmptyPanels.value) {
        actions.push({
          id: "show-all",
          icon: "all-inclusive",
          titleKey: "metrics.explorer.emptyActions.showAll",
          descriptionKey: "metrics.explorer.emptyActions.showAllDesc",
        });
      }
      actions.push({
        id: "clear-all",
        icon: "restart-alt",
        titleKey: "metrics.explorer.clearAllFilters",
        descriptionKey: "metrics.explorer.emptyActions.clearAllDesc",
      });
      return actions;
    });

    /** The zero-metrics action card — same shape as the preset's, metrics-specific copy. */
    const noMetricsActions: EmptyStateAction[] = [
      {
        id: "setup-ingestion",
        icon: "cloud-upload",
        titleKey: "metrics.explorer.setupIngestion",
        descriptionKey: "metrics.explorer.setupIngestionDesc",
      },
    ];

    /** The zero-metrics remedy: the in-app Data Sources metrics page. */
    const openMetricsIngestion = () => {
      router.push({
        name: "ingestMetrics",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
    };

    const onEmptyStateAction = (id?: string) => {
      switch (id) {
        case "clear-search":
          grid.searchTerm.value = "";
          break;
        case "clear-labels":
          onClearLabelFilters();
          break;
        case "clear-facets":
          grid.selectedPrefixes.value = new Set();
          grid.selectedSuffixes.value = new Set();
          grid.selectedTypes.value = new Set();
          break;
        case "clear-favorites":
          grid.showFavoritesOnly.value = false;
          break;
        case "show-all":
          grid.hideEmptyPanels.value = false;
          break;
        default:
          onClearAllFilters();
      }
    };

    // The type facet uses OCheckboxGroup, which speaks arrays; selectedTypes is a
    // Set everywhere else (composable filtering, URL state). These two adapters
    // are the ONLY place the two representations meet.
    const selectedTypesArray = computed(() => [...grid.selectedTypes.value]);
    const onSelectedTypesChange = (next: (string | number | boolean)[]) => {
      grid.selectedTypes.value = new Set(next.map(String));
      trackFilter("type");
    };

    // Type-rail search — narrows the type LIST (mirrors the prefix/suffix rails).
    // Matches the TRANSLATED label, so the rail searches what the user sees.
    const typeSearch = ref("");
    const visibleTypeFacets = computed(() => {
      const term = typeSearch.value.trim().toLowerCase();
      if (!term) return grid.typeFacets.value;
      return grid.typeFacets.value.filter((facet: { id: string }) =>
        (BADGE_LABEL_KEYS[facet.id] ? t(BADGE_LABEL_KEYS[facet.id]) : facet.id)
          .toLowerCase()
          .includes(term),
      );
    });

    const onPrefixChange = (next: Set<string>) => {
      grid.selectedPrefixes.value = next;
      trackFilter("prefix");
    };
    const onSuffixChange = (next: Set<string>) => {
      grid.selectedSuffixes.value = next;
      trackFilter("suffix");
    };

    /**
     * Label filters invalidate every preview (the query text changes), and the
     * IntersectionObserver only fires when a card CROSSES the viewport edge — so
     * the cards already on screen would sit on their skeletons forever with
     * nothing to re-trigger them. `requestOnScreen` is the explicit re-trigger
     * that `onScreen` exists for; the rule is written above it and this is the
     * path that was quietly breaking it.
     */
    const onAddLabelFilter = async (filter: LabelFilter) => {
      await grid.addLabelFilter(filter);
      trackFilter("label");
      await requestOnScreen({ skipCache: true });
    };

    const onReplaceLabelFilter = async (previous: LabelFilter, next: LabelFilter) => {
      await grid.replaceLabelFilter(previous, next);
      trackFilter("label");
      await requestOnScreen({ skipCache: true });
    };

    const onRemoveLabelFilter = async (filter: LabelFilter) => {
      grid.removeLabelFilter(filter);
      await requestOnScreen({ skipCache: true });
    };

    const onNegateLabelGroup = async (group: number, negate: boolean) => {
      grid.setLabelGroupNegated(group, negate);
      await requestOnScreen({ skipCache: true });
    };

    const onClearLabelFilters = async () => {
      // Over a copy: each removal mutates the source array.
      [...grid.labelFilters.value].forEach((f) => grid.removeLabelFilter(f));
      await requestOnScreen({ skipCache: true });
    };

    /* -------------------------------------------------------- previews */

    const queriesFor = (card: MetricCardModel) =>
      grid.effectiveVariant(card).resolved?.queries ?? [];

    /* ---------------------------------------------------------- dialog */

    const dialogOpen = ref(false);
    const dialogCard = ref<MetricCardModel | null>(null);

    const dialogDefaults = computed(() =>
      dialogCard.value ? grid.effectiveVariant(dialogCard.value).defaults : null,
    );

    const dialogColor = computed(() => {
      const index = visibleCards.value.findIndex((c) => c.name === dialogCard.value?.name);
      return cardColorForIndex(Math.max(0, index), isDark.value);
    });

    const onConfigure = (card: MetricCardModel) => {
      dialogCard.value = card;
      dialogOpen.value = true;
    };

    /** Dialog tiles share the grid's scheduler, at a priority that outranks it. */
    const runDialogPreview = (expr: string) =>
      dialogCard.value ? grid.runDialogQuery(expr, dialogCard.value) : Promise.resolve(null);

    // Closing the dialog abandons whatever its tiles were still fetching.
    watch(dialogOpen, (open) => {
      if (open || !dialogDefaults.value) return;
      const exprs = (dialogDefaults.value.variants ?? []).flatMap((v: any) =>
        v.queries.map((q: any) => q.expr),
      );
      if (dialogCard.value) grid.cancelDialogQueries(exprs, dialogCard.value);
    });

    const onApplyOverride = (payload: { variantId: string; options?: Record<string, any> }) => {
      const card = dialogCard.value;
      if (!card) return;
      grid.setOverride(card.name, payload);
      grid.requestPreview(card);
      track("metrics_explorer_fn_override", {
        action: "applied",
        card_kind: card.cardKind,
        variant_id: payload.variantId,
      });
      dialogOpen.value = false;
    };

    const onRestoreOverride = () => {
      const card = dialogCard.value;
      if (!card) return;
      grid.setOverride(card.name, null);
      grid.requestPreview(card);
      track("metrics_explorer_fn_override", {
        action: "restored",
        card_kind: card.cardKind,
        variant_id: "",
      });
      dialogOpen.value = false;
    };

    /* ---------------------------------------------------- Select handoff */

    // The panel-schema data the detail view hands to Visualize on "Open in
    // Visualize" — carries the metric's TYPE-BASED operation so Visualize opens
    // on the card's own query.
    // Consumed once by MetricsVisualize, then cleared.
    const visualizeSeed = ref<Record<string, any> | null>(null);
    const visualizeSeedFromLink = ref(false);
    const visualizeMount = ref(0);
    // An assistant link runs its query once on arrival, with the link's own window.
    const isAssistantLink = (q: Record<string, any>) => q.type === AI_CHAT_QUERY;
    // `type` is also the grid's filter key, so the sync must carry the marker or a reload loses the link's window handling.
    const linkMarker = (q: Record<string, any>) =>
      isAssistantLink(q) ? { type: AI_CHAT_QUERY } : {};
    // Each link's nonce gets its own open and run, even when its chart blob is the one already showing.
    let seededLinkNonce: string | null = null;
    // The URL blob last seeded; re-encoding the panel can differ from it, which must not read as another chart.
    let seededBlob = "";
    const seedVisualizeFromUrl = (q: Record<string, any>) => {
      if (!q.metrics_data) return;
      const blob = decodeMetricsConfig(q.metrics_data);
      if (!blob?.data) return;
      visualizeSeed.value = blob.data;
      visualizeSeedFromLink.value = isAssistantLink(q);
      seededBlob = String(q.metrics_data);
      if (isAssistantLink(q)) seededLinkNonce = String(q.t ?? "");
    };
    const onVisualizeSeedConsumed = () => {
      visualizeSeed.value = null;
      visualizeSeedFromLink.value = false;
    };

    // The mounted Visualize pane — the toolbar's refresh drives its runQuery in
    // visualize mode.
    const visualizeRef = ref<InstanceType<typeof import("./MetricsVisualize.vue").default> | null>(
      null,
    );
    const isVisualizePending = computed(
      () => mode.value === "visualize" && (visualizeRef.value?.isRunQueryPending ?? false),
    );
    const { isAutoRunAvailable, isAutoRunOn, toggleAutoRun } = useAutoRunToggle();
    const visualizeRunTooltip = computed(() => {
      if (isVisualizePending.value) return t("search.autoRunPendingDot");
      return isAutoRunOn.value ? t("search.autoRunEnabled") : t("metrics.runQuery");
    });

    // The toolbar window as a CONSUMABLE absolute range (ms) for the Visualize
    // chart. The picker's v-model is a RELATIVE descriptor ({relativeTimePeriod:
    // "15m"}) which the panel cannot use — it needs concrete start/end. Depending
    // on `selectedDate` keeps this reactive as the user changes the range.
    const visualizeDateTime = computed(() => {
      void selectedDate.value; // reactive dep on the toolbar range
      const c = dateTimePickerRef.value?.getConsumableDateTime?.();
      return c ? { startTime: c.startTime, endTime: c.endTime } : {};
    });

    const visualizeBlob = computed(() => {
      // While the lazy pane loads, its seed is the chart.
      const pd =
        visualizeRef.value?.dashboardPanelData ??
        (visualizeSeed.value && { data: visualizeSeed.value });
      if (!pd?.data?.queries?.[0]?.query) return "";
      return encodeMetricsConfig(getMetricsConfig(pd));
    });

    const shareUrl = computed(() => {
      void route.fullPath; // reactive dep on the URL
      void selectedDate.value;
      if (mode.value !== "visualize") return window.location.href;
      const url = new URL(window.location.href);
      const blob = visualizeBlob.value;
      if (blob) url.searchParams.set("metrics_data", blob);
      else url.searchParams.delete("metrics_data");
      // A shared chart shows the window it was shared with, so a relative range is frozen.
      const ct = dateTimePickerRef.value?.getConsumableDateTime?.();
      if (ct?.startTime && ct?.endTime) {
        url.searchParams.delete("period");
        url.searchParams.set("from", String(ct.startTime));
        url.searchParams.set("to", String(ct.endTime));
      }
      return url.href;
    });

    /** The rate window a panel built from `name`'s card rates over: see `onSelect` for why widened cards keep theirs. */
    const panelRateWindowFor = (name: string) =>
      grid.previews.value[name]?.widenedRateWindow ?? PANEL_RATE_WINDOW;

    const onSelect = (card: MetricCardModel) => {
      // Resolved for a PANEL, not for the card: the rate window goes over as
      // `$__rate_interval` rather than the concrete window the card charted, so
      // the editor re-derives it against its own range and width. Otherwise the
      // panel arrives frozen at whatever the range happened to be on the card —
      // and a 4-minute rate window sampled every 30 minutes on a 7-day view is
      // not a chart of anything.
      //
      // EXCEPT when the card only charted because it widened its window: the
      // editor resolves `$__rate_interval` from the org's scrape interval — the
      // very value whose overstatement forced the widening — so handing it the
      // variable would resolve straight back to the window that returned
      // nothing, and the drill-in would open on an empty chart of a metric the
      // card is visibly charting. The concrete widened window goes over
      // instead. It IS frozen to the card's range, but frozen-and-charting
      // beats adaptive-and-blank, and it keeps the drill-in contract: the
      // editor opens on what the card actually shows.
      const { defaults, resolved } = grid.effectiveVariant(card, undefined, {
        rateWindow: panelRateWindowFor(card.name),
        percentileWindow: PANEL_PERCENTILE_WINDOW,
      });
      if (!resolved) return;

      track("metrics_explorer_card_selected", {
        card_kind: card.cardKind,
        had_override: !!grid.overrides.value[card.name],
      });

      // Open IN-PAGE Visualize (not the separate editor route), seeded with the
      // card's type-aware panel data — so Visualize opens on the same query the
      // card charted (sum(rate(...)) for a counter, a quantile for a histogram),
      // not a blank editor.
      visualizeSeed.value = buildPanelDataForCard(card, resolved, defaults.bucketUnit);
      // Through setMode so the grid is paused synchronously before it unmounts —
      // otherwise its teardown fires a first-time query per card on the way out.
      setMode("visualize");
    };

    const detailCard = computed(() =>
      detailMetric.value
        ? (grid.cards.value.find((c) => c.name === detailMetric.value) ?? null)
        : null,
    );

    // Stream loading omits schemas; Breakdown needs only this metric's own, so the view never waits on the org's.
    const detailSchemasPending = ref(false);
    let detailSchemaGeneration = 0;
    watch(
      () => detailCard.value?.name,
      async (name) => {
        const card = detailCard.value;
        if (!name || !card) return;
        const generation = ++detailSchemaGeneration;
        detailSchemasPending.value = true;
        try {
          await grid.ensureStreamSchemas([card.name, ...operandStreamsOf(card)]);
        } finally {
          if (generation === detailSchemaGeneration) detailSchemasPending.value = false;
        }
      },
      { immediate: true },
    );
    const firstLoadPending = computed(() => grid.loading.value && !grid.cards.value.length);
    // Only the first load: a manual refresh must not remount the open view behind a spinner.
    const detailLoading = computed(() => firstLoadPending.value);

    // The card's drawn series, so the detail chart has something real in its first frame (M-5).
    const detailSeed = computed(() => {
      const name = detailMetric.value;
      const preview = name ? grid.previews.value[name] : undefined;
      if (!preview || preview.status === "error" || !preview.results?.some(hasSamples)) return null;
      return {
        results: preview.results,
        timeRange: preview.cachedTimeRange ?? grid.timeRange.value,
        lastTriggeredAt: preview.lastTriggeredAt,
      };
    });

    /** A card's current query, its ⚙ override and any NaN-guard / widening included. */
    const chartOf = (card: MetricCardModel) => {
      const preview = grid.previews.value[card.name];
      const { defaults, resolved } = grid.effectiveVariant(card, undefined, {
        applyNanGuard: preview?.nanGuardApplied,
        rateWindow: preview?.widenedRateWindow ?? undefined,
      });
      const chartType = resolved?.chartType ?? card.chartType;
      const previewable = !card.unsupported && resolved?.variant?.previewable !== false;
      return {
        queries: previewable ? (resolved?.queries ?? []) : [],
        chartType,
        unit: resolved?.unit ?? card.unit,
        bucketUnit: chartType === "heatmap" ? (defaults?.bucketUnit ?? null) : null,
        footerLabel: resolved?.footerLabel || card.footerLabel,
      };
    };

    const detailOverview = computed(() =>
      detailCard.value
        ? chartOf(detailCard.value)
        : { queries: [], chartType: "line", unit: "", bucketUnit: null },
    );

    /** The overview's queries at the panel's rate window: see `onSelect`. */
    const detailPanelQueries = computed(() => {
      const card = detailCard.value;
      if (!card || !detailOverview.value.queries.length) return [];
      return (
        grid.effectiveVariant(card, undefined, {
          rateWindow: panelRateWindowFor(card.name),
          applyNanGuard: grid.previews.value[card.name]?.nanGuardApplied,
        }).resolved?.queries ?? []
      );
    });

    /** Indexed in the whole sorted list, of which the page is a prefix, so off-page metrics match too. */
    const colorOf = (name: string) => {
      const index = grid.sortedCards.value.findIndex((c) => c.name === name);
      return cardColorForIndex(Math.max(0, index), isDark.value);
    };

    const detailColor = computed(() => colorOf(detailMetric.value ?? ""));

    const runDetailPreview = async (
      expr: string,
      signal: AbortSignal,
      card = detailCard.value,
      opts?: { maxSeries?: number; window?: QueryWindow; instantAt?: number },
    ) => {
      if (!card) return null;
      // An unpreviewed card has no widening or NaN-guard decision yet, so a sparse counter charts "No data".
      if (!grid.previews.value[card.name]) await grid.requestPreview(card);
      // Abandoned, or made stale by the preview (the chart reloads on its new query, aborting `signal`).
      if (signal.aborted) throw new PreviewCancelledError(expr);
      try {
        return await grid.runDetailQuery(expr, card, signal, opts);
      } finally {
        // The card's unmount, or a refresh, cancels an exemplar fetch in flight and drops its
        // state. Asked once the overview has settled, after that cancellation has landed.
        // By name: a refresh rebuilds every card as a new object mid-query.
        if (!signal.aborted && card.name === detailMetric.value) grid.ensureExemplars(card);
      }
    };

    const showDetail = (name: string) => {
      // Paused synchronously, before the grid unmounts — see `setMode`.
      grid.paused.value = true;
      detailMetric.value = name;
      detailTab.value = null;
      breakdownLabel.value = null;
    };

    const openDetail = (card: MetricCardModel) => {
      showDetail(card.name);
      track("metrics_explorer_detail_opened", { card_kind: card.cardKind });
    };

    const closeDetail = () => {
      detailMetric.value = null;
      detailTab.value = null;
      breakdownLabel.value = null;
      compareOffset.value = null;
      forecastMethod.value = null;
      forecastHorizon.value = null;
    };

    // A horizon left behind by a forecast turned off would linger in the URL.
    const onForecastMethod = (method: ForecastMethod | null) => {
      forecastMethod.value = method;
      if (!method) forecastHorizon.value = null;
    };

    const onDetailTab = (tab: string | number) => {
      if (tab === "breakdown" || tab === "related" || tab === "used_in") detailTab.value = tab;
    };

    const onBreakdownLabel = (label: string | null) => {
      breakdownLabel.value = label;
      if (label)
        track("metrics_explorer_breakdown_label_selected", {
          card_kind: detailCard.value?.cardKind,
        });
    };

    const onOpenRelated = (name: string) => {
      track("metrics_explorer_related_opened", { card_kind: detailCard.value?.cardKind });
      showDetail(name);
    };

    const onBreakdownAddFilter = async (filter: LabelFilter) => {
      track("metrics_explorer_breakdown_filter_added", { operator: filter.operator ?? "=" });
      await onAddLabelFilter(filter);
    };

    /** "Open in Visualize" seeds the editor with this metric's chart. */
    const onDetailOpenVisualize = () => {
      const card = detailCard.value;
      if (!card) return;
      closeDetail();
      onSelect(card);
    };

    /* --------------------------------------------------------------- URL */

    // Restore synchronously, before children mount: the picker reads
    // selectedDate as its initial model, and the first preview queries must
    // already carry the label matchers.
    const applyUrlState = () => {
      const q = route.query as Record<string, any>;
      const f = queryToExplorerFilters(q);

      if (f.searchTerm !== undefined) grid.searchTerm.value = f.searchTerm;
      if (f.selectedPrefixes) grid.selectedPrefixes.value = f.selectedPrefixes;
      if (f.selectedSuffixes) grid.selectedSuffixes.value = f.selectedSuffixes;
      if (f.selectedTypes) grid.selectedTypes.value = f.selectedTypes;
      // showFavoritesOnly is not restored from the URL — the mode drives it.
      if (f.hideEmptyPanels !== undefined) grid.hideEmptyPanels.value = f.hideEmptyPanels;
      if (f.sortBy) grid.sortBy.value = f.sortBy;
      if (f.usageFilters) grid.usageFilters.value = f.usageFilters;
      if (f.viewMode) grid.viewMode.value = f.viewMode;
      if (f.mode) mode.value = f.mode;
      if (f.metric && f.mode !== "visualize") {
        detailMetric.value = f.metric;
        detailTab.value = f.tab ?? null;
        breakdownLabel.value = f.breakdownLabel ?? null;
        compareOffset.value = f.compare ?? null;
        forecastMethod.value = f.forecast ?? null;
        forecastHorizon.value = f.forecastHorizon ?? null;
      }

      // Rehydrate the built chart on refresh / a shared Visualize link: decode
      // the URL blob into a seed so MetricsVisualize opens on it (its own mount
      // consumes `visualizeSeed`, exactly as a card drill-in does) instead of a
      // blank canvas. Only in Visualize — the blob is meaningless to the grid.
      if (f.mode === "visualize") seedVisualizeFromUrl(q);

      if (f.labelFilters) {
        grid.labelFilters.value = f.labelFilters;
        // Without membership data the chips fail open and narrow nothing.
        grid.ensureSchemas();
      }
      notifyGroupsOverCap(f);

      if (q.period || (q.from && q.to)) {
        selectedDate.value = queryParamsToSelectedDate(q);
      }
      if (q.refresh != null) {
        refreshInterval.value = refreshLabelToInterval(
          q.refresh,
          store.state?.zoConfig?.min_auto_refresh_interval || 0,
        );
      }
    };
    applyUrlState();

    /** Every URL key this page owns. Anything else rides along untouched. */
    const MANAGED_PARAM_KEYS = [...EXPLORER_FILTER_PARAM_KEYS, "period", "from", "to", "refresh"];

    /** The managed slice of the URL that the CURRENT state serializes to. */
    const managedFromState = (): Record<string, any> => {
      const query: Record<string, any> = explorerFiltersToQuery({
        searchTerm: grid.searchTerm.value,
        selectedPrefixes: grid.selectedPrefixes.value,
        selectedSuffixes: grid.selectedSuffixes.value,
        selectedTypes: grid.selectedTypes.value,
        labelFilters: grid.labelFilters.value,
        showFavoritesOnly: grid.showFavoritesOnly.value,
        hideEmptyPanels: grid.hideEmptyPanels.value,
        sortBy: grid.sortBy.value,
        usageFilters: grid.usageFilters.value,
        viewMode: grid.viewMode.value,
        mode: mode.value,
        // Visualize has no detail view; without `metric` its tab keys drop too.
        metric: mode.value === "visualize" ? null : detailMetric.value,
        tab: detailTab.value,
        breakdownLabel: breakdownLabel.value,
        compare: compareOffset.value,
        forecast: forecastMethod.value,
        forecastHorizon: forecastHorizon.value,
      });
      const time: any = selectedDateToQueryParams(selectedDate.value);
      // The default window is recoverable from its absence, like the filters.
      if (time.period !== "15m") Object.assign(query, time);
      if (refreshInterval.value) query.refresh = refreshIntervalToLabel(refreshInterval.value);
      return query;
    };

    // The menu saves this slice, allow-listed again on its side.
    const viewState = computed(() => managedFromState());
    // Here, not in the menu: it unmounts under the detail view and Visualize.
    const activeViewId = ref<string | null>(null);
    const activeViewState = ref<ExplorerViewState | null>(null);

    // Applying is a navigation: the route watcher below applies the state.
    const onApplyView = (query: ExplorerViewState) => {
      router
        .push({
          name: "metrics",
          query: { org_identifier: store.state.selectedOrganization?.identifier, ...query },
        })
        .catch(() => {});
      track("metrics_explorer_view_applied", { key_count: Object.keys(query).length });
    };

    // A bare URL is a fresh visit: the route watcher resets every absent key to its default.
    // Auto-refresh is not part of a view, so it survives the clear.
    const onClearView = () => {
      const { refresh } = route.query;
      router
        .push({
          name: "metrics",
          query: {
            org_identifier: store.state.selectedOrganization?.identifier,
            ...(refresh ? { refresh } : {}),
          },
        })
        .catch(() => {});
    };

    const onViewSaved = (action: "created" | "updated") =>
      track("metrics_explorer_view_saved", { action });

    /* -------------------------------------------- convert to dashboard */

    // The bridge from ephemeral Favourites to a durable Dashboard: build one
    // panel-schema `data` object per FAVOURITE metric, using the same type-based
    // variant the card charts (effectiveVariant + buildPanelDataForCard, as the
    // drill-in does). These become N separate panels on the target dashboard.
    // Rate windows go over as `$__rate_interval` (PANEL_RATE_WINDOW) so each panel
    // re-derives against the dashboard's own range.
    const convertPanels = ref<any[]>([]);
    const convertDialogOpen = ref(false);
    const convertDialogMounted = ref(false);

    const openConvertToDashboard = () => {
      const byName = new Map(grid.cards.value.map((c) => [c.name, c]));
      const panels: any[] = [];
      for (const name of grid.favorites.value) {
        const card = byName.get(name);
        if (!card) continue;
        // Same rule as the drill-in: a card that only charted through a widened
        // window must hand the panel that concrete window, or the dashboard is
        // born with a permanently blank panel for a metric the card charts.
        const { defaults, resolved } = grid.effectiveVariant(card, undefined, {
          rateWindow: panelRateWindowFor(name),
          percentileWindow: PANEL_PERCENTILE_WINDOW,
        });
        if (!resolved) continue;
        const data = buildPanelDataForCard(card, resolved, defaults.bucketUnit);
        data.title = card.name;
        panels.push(data);
      }
      if (!panels.length) return;
      convertPanels.value = panels;
      convertDialogMounted.value = true;
      convertDialogOpen.value = true;
    };

    // State -> URL via replace, so filter changes never stack history entries.
    // Managed keys are wiped first — a cleared filter must leave the URL, and
    // anything else (org_identifier) rides along untouched. Defaults serialize
    // to nothing, so an unfiltered grid keeps a bare /metrics URL.
    //
    // The ONE exception is `mode`. Explore -> Visualize is in-page (no route
    // change: mode is a query param on `metrics`), so replacing here overwrote
    // the Explore entry and Back skipped past the whole page to whatever came
    // before it — in practice /logs. A mode switch is a navigation the user
    // expects Back to undo, so it pushes; everything else still replaces.
    const syncUrlState = () => {
      const query: Record<string, any> = { ...route.query };
      for (const key of MANAGED_PARAM_KEYS) delete query[key];
      Object.assign(query, linkMarker(route.query), managedFromState());

      const changed =
        Object.keys(query).some((k) => String(query[k]) !== String(route.query[k] ?? "")) ||
        Object.keys(route.query).some((k) => !(k in query));
      if (!changed) return;

      // `explore` serializes to an ABSENT key, so compare against "" — not
      // `undefined` vs "explore", which would read as a change on every sync.
      const modeChanged = String(query.mode ?? "") !== String(route.query.mode ?? "");
      // Changing the detail metric gets its own Back step; its tab and breakdown label replace.
      const metricChanged = String(query.metric ?? "") !== String(route.query.metric ?? "");
      const navigate = modeChanged || metricChanged ? router.push : router.replace;
      navigate.call(router, { query }).catch(() => {});
    };

    // A getter, not an array of refs: reading `.value` inside it tracks every
    // dependency, and the callback fires on any of them changing.
    watch(
      () => [
        grid.searchTerm.value,
        grid.selectedPrefixes.value,
        grid.selectedSuffixes.value,
        grid.selectedTypes.value,
        grid.labelFilters.value,
        grid.showFavoritesOnly.value,
        grid.hideEmptyPanels.value,
        grid.sortBy.value,
        grid.usageFilters.value,
        grid.viewMode.value,
        mode.value,
        detailMetric.value,
        detailTab.value,
        breakdownLabel.value,
        compareOffset.value,
        forecastMethod.value,
        forecastHorizon.value,
        selectedDate.value,
        refreshInterval.value,
      ],
      syncUrlState,
    );

    // The blob this page last wrote, so its own replace is never read back as a new chart.
    let writtenBlob = "";
    const syncVisualizeUrl = () => {
      if (route.name !== "metrics") return;
      const blob = mode.value === "visualize" ? visualizeBlob.value : "";
      if (String(blob) === String(route.query.metrics_data ?? "")) return;
      writtenBlob = blob;
      seededBlob = "";

      const query: Record<string, any> = { ...route.query };
      if (blob) query.metrics_data = blob;
      else delete query.metrics_data;
      router.replace({ query }).catch(() => {});
    };
    const debouncedSyncVisualizeUrl = debounce(syncVisualizeUrl, 300);
    watch(
      () => [mode.value, mode.value === "visualize" ? visualizeBlob.value : ""],
      debouncedSyncVisualizeUrl,
    );

    /** Applies the detail-view keys; absence clears them, which is how Back closes it. */
    const applyDetailKeys = (f: ReturnType<typeof queryToExplorerFilters>) => {
      // Visualize has no detail view: its keys in a Visualize URL are ignored.
      const detail: Partial<typeof f> = f.mode === "visualize" ? {} : f;
      // Before the grid unmounts, for the same reason `setMode` pauses first.
      if (detail.metric) grid.paused.value = true;
      detailMetric.value = detail.metric ?? null;
      detailTab.value = detail.tab ?? null;
      breakdownLabel.value = detail.breakdownLabel ?? null;
      compareOffset.value = detail.compare ?? null;
      forecastMethod.value = detail.forecast ?? null;
      forecastHorizon.value = detail.forecastHorizon ?? null;
    };

    // The picker takes a millisecond URL range only on mount; a range applied in place must be microseconds.
    const rangeInMicros = (date: SelectedDate): SelectedDate => {
      const micros = (v: SelectedDate["startTime"]) =>
        v != null && /^\d{1,13}$/.test(String(v)) ? String(Number(v) * 1000) : v;
      return date.valueType === "absolute"
        ? { ...date, startTime: micros(date.startTime), endTime: micros(date.endTime) }
        : date;
    };

    // URL -> state, for the navigations the mount-time apply cannot see:
    // clicking sidebar "Metrics" while filtered (a bare URL must CLEAR the
    // filters), and back/forward between two /metrics?… entries. Unlike the
    // mount path, absence here means "reset to default" — that is what makes a
    // shared bare link honest. Guarded by comparing the URL's managed slice
    // against what the current state serializes to: our own router.replace
    // round-trips through this watcher, and re-applying identical state would
    // fire the filter watchers (page reset, slice sweep) for nothing.
    const onRouteQueryChange = () => {
      // Leaving the page fires this once with the next route's query.
      if (route.name !== "metrics") return;

      // The `/metrics` guard runs only on entry, so an assistant link opened from this page is translated here.
      if (isAssistantLink(route.query) && hasMetricsOverrideParams(route.query)) {
        router.replace({ query: legacyLinkToVisualizeQuery(route.query), hash: route.hash });
        return;
      }

      // Visualize seeds only on mount, so another link's chart (or Back/Forward) remounts it.
      const blobIn = String(route.query.metrics_data ?? "");
      const ownWrite = !!blobIn && blobIn === writtenBlob;
      // The marker is spent once its own update lands, or Back to that blob later would be ignored.
      if (ownWrite) writtenBlob = "";
      const newLink =
        isAssistantLink(route.query) && String(route.query.t ?? "") !== seededLinkNonce;
      const otherChart = !ownWrite && blobIn !== seededBlob && blobIn !== visualizeBlob.value;
      if (
        mode.value === "visualize" &&
        route.query.mode === "visualize" &&
        blobIn &&
        (newLink || otherChart)
      ) {
        seedVisualizeFromUrl(route.query as Record<string, any>);
        visualizeMount.value += 1;
      }

      const incoming: Record<string, string> = {};
      for (const key of MANAGED_PARAM_KEYS) {
        const v = (route.query as Record<string, any>)[key];
        if (v != null) incoming[key] = String(v);
      }
      const current: Record<string, string> = {};
      for (const [key, v] of Object.entries({
        ...linkMarker(route.query),
        ...managedFromState(),
      })) {
        current[key] = String(v);
      }
      if (isEqual(incoming, current)) return;

      // Mode/detail-only changes skip the filters: new Set/array identities re-query every card.
      const withoutPageKeys = (o: Record<string, string>) => {
        const {
          mode: _m,
          metric: _x,
          tab: _t,
          breakdown_label: _b,
          compare: _c,
          forecast: _f,
          forecast_h: _h,
          ...rest
        } = o;
        return rest;
      };
      const q = route.query as Record<string, any>;
      const f = queryToExplorerFilters(q);
      // Back/Forward into Visualize remounts it, which would open blank without the URL's chart.
      if (f.mode === "visualize" && mode.value !== "visualize") seedVisualizeFromUrl(q);
      if (isEqual(withoutPageKeys(incoming), withoutPageKeys(current))) {
        mode.value = (incoming.mode as "explore" | "visualize" | "workspace") ?? "explore";
        applyDetailKeys(f);
        return;
      }

      grid.searchTerm.value = f.searchTerm ?? "";
      grid.selectedPrefixes.value = f.selectedPrefixes ?? new Set();
      grid.selectedSuffixes.value = f.selectedSuffixes ?? new Set();
      grid.selectedTypes.value = f.selectedTypes ?? new Set();
      grid.labelFilters.value = f.labelFilters ?? [];
      notifyGroupsOverCap(f);
      grid.hideEmptyPanels.value = f.hideEmptyPanels ?? true;
      grid.sortBy.value = f.sortBy ?? "a-z";
      grid.usageFilters.value = f.usageFilters ?? new Set();
      grid.viewMode.value = f.viewMode ?? "grid";
      // Setting mode last lets the isWorkspace watcher set showFavoritesOnly.
      mode.value = f.mode ?? "explore";
      applyDetailKeys(f);
      if (f.labelFilters?.length) grid.ensureSchemas();

      const nextDate =
        q.period || (q.from && q.to)
          ? rangeInMicros(queryParamsToSelectedDate(q))
          : defaultSelectedDate();
      if (
        !isEqual(selectedDateToQueryParams(nextDate), selectedDateToQueryParams(selectedDate.value))
      ) {
        setPickerDate(nextDate);
        onDateChange();
      }
      refreshInterval.value =
        q.refresh != null
          ? refreshLabelToInterval(q.refresh, store.state?.zoConfig?.min_auto_refresh_interval || 0)
          : 0;
    };
    watch(() => route.query, onRouteQueryChange);

    /* ------------------------------------------------------------- time */

    /**
     * Which cards are currently on screen.
     *
     * The IntersectionObserver fires only when a card *crosses* the viewport
     * edge. So after any invalidation the cards already on screen would sit
     * there empty forever — nothing re-triggers them. Anything that invalidates
     * must therefore re-request this set explicitly.
     */
    const onScreen = new Map<string, MetricCardModel>();

    const onCardVisible = (card: MetricCardModel) => {
      onScreen.set(card.name, card);
      // Not while the grid is off screen. Leaving Explore unmounts the grid, and
      // the virtualizer's teardown briefly reports rows as "visible" on the way
      // out — each one would fire a FIRST-time query for a card the user will
      // never see (~40 requests just for clicking a card's Drill down).
      if (grid.paused.value) return;
      grid.requestPreview(card);
    };

    const onCardHidden = (card: MetricCardModel) => {
      onScreen.delete(card.name);
      grid.cancelPreview(card);
    };

    /**
     * @param skipCache the persisted card cache is for PAINTING a first visit
     *   instantly. A refresh or a deliberate time-range change must reach the
     *   backend, or the user would ask for new data and get the old result back.
     */
    const requestOnScreen = (opts?: { skipCache?: boolean }) => {
      // Cards unmounted by the virtualizer now emit `hidden`, so `onScreen` is
      // accurate — but a filter change can also drop a card from the result set
      // without unmounting it in the same tick. Intersecting with what is
      // actually rendered keeps a refresh from re-querying metrics nobody can see.
      // The rendered objects, not the ones `onScreen` captured: a refresh's stream reload rebuilds every card.
      const live = visibleCards.value.filter((c) => onScreen.has(c.name));
      return Promise.all(live.map((card) => grid.requestPreview(card, opts)));
    };

    // The picker reads its v-model only on mount, so an outside range change must move it too.
    const setPickerDate = (date: SelectedDate) => {
      selectedDate.value = date;
      dateTimePickerRef.value?.setSavedDate?.(pickerSavedDate(date));
    };

    const syncTimeRange = (opts?: {
      keepPreviews?: boolean;
      keepPage?: boolean;
      windowChanged?: boolean;
    }) => {
      const consumable = dateTimePickerRef.value?.getConsumableDateTime?.();
      if (!consumable) return;
      grid.setTimeRange({ start_time: consumable.startTime, end_time: consumable.endTime }, opts);
    };

    // True only around a zoom's picker refresh, which emits synchronously: the zoomed card must stay on the page.
    let zooming = false;

    const onDateChange = async () => {
      // `dateTimePickerRef.refresh()` re-emits a date change, so a manual
      // refresh lands here too. Ignore it: onRefresh is already driving, and
      // this path wipes the previews — which is what was blanking every chart
      // to a skeleton on each refresh.
      if (refreshing.value) return;

      const from = grid.rangeSeconds.value;
      const drawn = detailOpen.value
        ? detailChartStatus.value.drawn
        : visibleCards.value.some((card) => grid.previews.value[card.name]?.results?.length);
      syncTimeRange({
        keepPreviews: true,
        windowChanged: true,
        ...(zooming && { keepPage: true }),
      });
      const to = grid.rangeSeconds.value;
      // Named only when charts are kept and the lengths differ; "last 1 h · loading last 1 h" says nothing.
      rangeChange.value = drawn && from !== to ? { from, to } : null;
      // Under Visualize the grid is off screen; it re-queries the new window once back, never as a link lands.
      if (mode.value === "visualize") return;
      // A deliberate change of window must reach the backend — repainting the
      // persisted result would hand the user back the data they just moved away
      // from.
      //
      // BOTH calls, like onRefresh: a range change resets the emptiness set
      // (emptiness is a property of the window), so without the sweep every
      // formerly-hidden no-data card re-enters the grid and blinks back out
      // one at a time as the user scrolls past it. The sweep re-resolves the
      // whole slice where it stands.
      await Promise.all([
        requestOnScreen({ skipCache: true }),
        // Not while the detail view covers the grid: it is paused.
        detailOpen.value ? undefined : grid.sweepSlice({ skipCache: true }),
      ]);
    };

    /**
     * Drag-select on a card's chart -> the grid's window.
     *
     * A zoom re-ranges EVERY card, not just the one dragged: the grid is a
     * comparison surface (same window on every card, so a spike at the same x is
     * the same moment), and zooming one card alone would quietly break that.
     * Following a spike therefore reads as "narrow the whole view to here",
     * which is also what the same gesture does on a dashboard.
     *
     * Deliberately does NOT call the grid directly — it drives the picker, and
     * the picker's `@on:date-change` runs `onDateChange`. So a zoom takes the
     * exact path a hand-picked range takes (skipCache + sweep), and the toolbar
     * shows the window the user is actually looking at instead of still
     * claiming "Past 15 Minutes". That also makes it undoable: the picker's
     * range is right there to change back.
     *
     * Mirrors ViewDashboard.onDataZoom, including the equal-endpoints guard —
     * a click-without-drag yields start === end, which is an empty window.
     */
    const onCardZoom = (event: { start: number; end: number }) => {
      if (!event?.start || !event?.end) return;

      const range = { start: new Date(event.start), end: new Date(event.end) };
      range.start.setMilliseconds(0);
      range.end.setMilliseconds(0);
      if (range.start.getTime() === range.end.getTime()) {
        range.end.setMinutes(range.end.getMinutes() + 1);
      }

      dateTimePickerRef.value?.setCustomDate?.("absolute", range);
      // `setCustomDate` alone does NOT reach the grid. It mutates the picker's
      // internal date/time refs and leaves the emit to DateTime's auto-apply
      // watcher — which is gated on `autoApply`, and `DateTimePickerDashboard`
      // defaults `autoApplyDashboard` to false. So the toolbar would show the
      // zoomed range while every card kept its old data.
      //
      // `refresh()` calls `saveDate()` directly, which is what emits
      // `on:date-change` -> `onDateChange` -> skipCache + sweep. This is exactly
      // why ViewDashboard.onDataZoom calls it too; the pair is the contract.
      zooming = true;
      try {
        dateTimePickerRef.value?.refresh?.();
      } finally {
        zooming = false;
      }
      track("metrics_explorer_card_zoomed", {
        window_seconds: Math.round((range.end.getTime() - range.start.getTime()) / 1000),
      });
    };

    /**
     * Manual refresh.
     *
     * Advances a relative window to "now", drops cached responses (an absolute
     * range would otherwise reuse the same cache key and refresh nothing), and
     * re-runs the on-screen cards in place — the old chart stays up while the
     * new one loads, so there is no skeleton flash.
     */
    const onRefresh = async (opts?: { manual?: boolean }) => {
      if (refreshing.value) return;

      // VISUALIZE: refresh means "re-run the query in the chart" — exactly ONE
      // query — and nothing else.
      //
      // Deliberately does NOT touch the DateTimePicker: its `refresh()` RE-EMITS
      // a date-change, which `onDateChange` answers by re-querying every
      // on-screen card — ~50 requests for a single chart. The Visualize pane
      // re-derives its own window from `selectedDate` inside runQuery, so there
      // is nothing to refresh here but the chart itself.
      if (mode.value === "visualize") {
        callVisualize("refresh", (pane) => pane.runQuery?.());
        return;
      }

      refreshing.value = true;
      const manual = opts?.manual !== false;
      try {
        if (manual) {
          await retryStreams();
          grid.refreshFacetCounts();
        }
        dateTimePickerRef.value?.refresh?.();
        // Keep the charts up: a refresh re-runs the same queries a few seconds
        // later, so blanking them to skeletons would just make them flicker.
        syncTimeRange({ keepPreviews: true });
        grid.clearPreviewCache();
        await Promise.all([
          requestOnScreen({ skipCache: true }),
          // A MANUAL refresh is the user asking to look again, so cards hidden as
          // no-data get another chance — a metric that has started emitting since
          // it was hidden can never come back otherwise (hidden ⇒ not rendered ⇒
          // not queried ⇒ still hidden). The sweep re-queries them WHERE THEY ARE,
          // still hidden, and they return to the grid only if they now have
          // samples.
          //
          // An auto-refresh tick sweeps too, but without `skipCache` — it picks
          // up cards the user has not reached yet and leaves the known-empty ones
          // alone, so a tick cannot reshuffle the grid under the cursor.
          detailOpen.value ? undefined : grid.sweepSlice({ skipCache: manual }),
        ]);
      } finally {
        refreshing.value = false;
      }
    };

    /** The auto-refresh timer. Keeps the no-data set; see onRefresh. */
    const onRefreshTick = () => onRefresh({ manual: false });

    // Pane calls made while its chunk loads (Run, Refresh, a history pick) are kept, the latest of each kind in order, and replayed when the pane is ready.
    type PaneCall = (pane: NonNullable<typeof visualizeRef.value>) => unknown;
    const queuedVisualize = new Map<"run" | "refresh" | "history", PaneCall>();
    const callVisualize = (kind: "run" | "refresh" | "history", call: PaneCall) => {
      if (visualizeRef.value?.onUserRun) {
        call(visualizeRef.value);
        return;
      }
      if (mode.value !== "visualize") return;
      // A refresh right after a Run, or after the run a seeded pane makes on mount, would only repeat it.
      const last = [...queuedVisualize.keys()].at(-1) ?? (visualizeSeed.value ? "run" : "");
      if (kind === "refresh" && last === "run") return;
      queuedVisualize.delete(kind);
      queuedVisualize.set(kind, call);
    };
    watch(
      () => visualizeRef.value?.onUserRun,
      async (onUserRun) => {
        if (!onUserRun || !queuedVisualize.size) return;
        const calls = [...queuedVisualize.values()];
        queuedVisualize.clear();
        // A task, not a tick: the pane's own first run must start before the queued calls.
        await new Promise((resolve) => setTimeout(resolve));
        // One at a time: a history pick hands its time range over before the next run reads it.
        for (const call of calls) {
          const pane = visualizeRef.value;
          if (pane?.onUserRun) await call(pane);
        }
      },
      { flush: "post" },
    );
    const runVisualize = (...extra: true[]) =>
      callVisualize("run", (pane) => pane.onUserRun?.(selectedDate.value, ...extra));
    // A failed pane chunk (offline, or removed by a deploy) shows the load error instead of an endless placeholder and drops the queued calls.
    const visualizeLoadFailed = ref(false);
    const visualizeRetry = lazyPartRetry();
    onErrorCaptured((_err, instance) => {
      const type = instance?.$.type;
      if (type === AddToDashboard) {
        convertDialogOpen.value = false;
        convertDialogMounted.value = false;
        showErrorNotification(t("emptyState.loadError.reloadPage"));
      }
      if (type !== MetricsVisualize) return;
      visualizeLoadFailed.value = true;
      queuedVisualize.clear();
      visualizeRetry.failed(type);
    });
    const retryVisualize = () => {
      visualizeRetry.retry(MetricsVisualize);
      visualizeLoadFailed.value = false;
    };
    watch(mode, (m) => {
      if (m !== "visualize") {
        queuedVisualize.clear();
        // The pane clears its seed on mount; left before that, the old chart would open on the next visit.
        onVisualizeSeedConsumed();
      }
      visualizeLoadFailed.value = false;
    });
    // A re-seeded remount in the same mode loads the pane again.
    watch(visualizeMount, () => {
      queuedVisualize.clear();
      visualizeLoadFailed.value = false;
    });

    /** An explicit Run in Visualize — the only Visualize run that writes history. */
    const onVisualizeRun = () => runVisualize();
    const onVisualizeRunWithoutCache = () => runVisualize(true);

    const historyDrawerRef = ref<InstanceType<typeof QueryHistoryDrawer> | null>(null);
    // One editor takes one query, so multi-query rows stay out of its clock rows.
    const recentEditor = useRecentSearchesEditorHost("metrics", {
      opensOnFocus: () => metricsEditorIsEmpty(visualizeRef.value?.dashboardPanelData),
      emptyWith: (isBlank) =>
        metricsEditorIsEmptyWith(visualizeRef.value?.dashboardPanelData, isBlank),
      acceptsQuery: (query) => !query.includes("\n"),
    });

    const onHistoryLoad = (entry: {
      metricsData: string;
      timeRange: SelectedDate;
      run?: boolean;
    }) => {
      callVisualize("history", (pane) =>
        pane.applyPanelData?.(entry.metricsData, entry.timeRange, entry.run !== false),
      );
      track("metrics_explorer_history_loaded");
    };

    // The grid is paused under Visualize, so it re-queries the new window only once back on screen.
    const onVisualizeTimeRange = (date: SelectedDate) => {
      setPickerDate(date);
      syncTimeRange();
    };

    watch(refreshInterval, (value) => grid.setRefreshInterval(value));

    /* -------------------------------------------------------- telemetry */

    const track = (event: string, properties: Record<string, any> = {}) => {
      try {
        analytics.track(event, {
          org_id: store.state.selectedOrganization?.identifier,
          ...properties,
        });
      } catch {
        // Telemetry must never break the page.
      }
    };

    const trackFilter = (kind: string) =>
      track("metrics_explorer_filter_applied", {
        kind,
        active_filter_count: grid.activeFilterCount.value,
      });

    // The search terms themselves are never sent — only how many there were.
    watch(
      () => grid.searchTerm.value,
      (term) => {
        if (!term) return;
        track("metrics_explorer_searched", {
          term_count: String(term)
            .split(/[^a-z0-9_:]+/i)
            .filter(Boolean).length,
        });
      },
    );

    /* ------------------------------------------------------- lifecycle */

    let mountedAt = 0;

    // A DEEP watch over every preview is not free — once the first render is
    // reported there is nothing left for it to say, so it unregisters itself
    // rather than re-walking the map on every preview for the life of the page.
    const stopFirstRenderWatch = watch(
      () => grid.previews.value,
      (map) => {
        if (Object.values(map).some((p: any) => p.status === "done")) {
          stopFirstRenderWatch();
          track("metrics_explorer_first_render", {
            ms: Math.round(performance.now() - mountedAt),
          });
        }
      },
      { deep: true },
    );

    onMounted(async () => {
      mountedAt = performance.now();
      syncTimeRange();
      // Cache-first: the route remounts on every visit, so a force would discard the shared list.
      await grid.loadStreams();

      track("metrics_explorer_opened", {
        metric_count: grid.cards.value.length,
        entry: "direct",
      });

      observeScrollWidth();
    });

    // The scroll container lives inside the Explore body (`v-if="isExplore"`), so
    // it UNMOUNTS on switching to Visualize and a NEW element mounts on the way
    // back. Re-attach the observer to whichever element is current — otherwise the
    // width stays stale after a round-trip and the grid collapses to one column.
    // `flush: "post"` so the new element is laid out when we read its clientWidth.
    watch(scrollRef, () => observeScrollWidth(), { flush: "post" });

    onBeforeUnmount(() => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      grid.invalidateAll();
    });

    watch(
      () => store.state.selectedOrganization?.identifier,
      () => {
        grid.onOrgChange();
        grid.loadStreams(true);
      },
    );

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    // Keys and scope come from the "metrics" group in shortcutRegistry.ts.
    useShortcuts([
      {
        // ⌘/Ctrl+Enter: an explicit Run in Visualize; elsewhere a grid refresh (there is no single query).
        id: "metricsRunQuery",
        handler: () =>
          mode.value === "visualize" ? onVisualizeRun() : onRefresh({ manual: true }),
      },
      {
        id: "metricsRefresh",
        handler: () => {
          if (isInputFocused()) return;
          onRefresh({ manual: true });
        },
      },
      {
        id: "metricsFocusQuery",
        handler: () => {
          // Grid modes: the metric search box. Visualize: the PromQL editor.
          const el = document.querySelector<HTMLElement>(
            '[data-test="metrics-explorer-search"] input, [data-test="metrics-explorer-search"] textarea, [data-test="dashboard-panel-query-editor"] textarea, [data-test="dashboard-panel-query-editor"] .monaco-editor textarea',
          );
          el?.focus();
        },
      },
      {
        id: "metricsAddToDashboard",
        handler: () => {
          if (isInputFocused()) return;
          // Visualize: add the single chart you built (validates first, then
          // opens the add-to-dashboard dialog). Explore/Workspace: convert the
          // pinned favourites into panels. In Explore with no favourites there
          // is nothing to add, so this is a no-op — same as the toolbar, which
          // shows the convert button only in Workspace with favourites.
          if (mode.value === "visualize") {
            visualizeRef.value?.onAddToDashboard?.();
          } else {
            openConvertToDashboard();
          }
        },
      },
      {
        id: "metricsCopyUrl",
        handler: () => {
          if (isInputFocused()) return;
          // Reuse ShareButton's short-URL + clipboard + toast flow.
          document.querySelector<HTMLElement>('[data-test="metrics-explorer-share-btn"]')?.click();
        },
      },
    ]);

    return {
      raw,
      t,
      store,
      grid,
      retryStreams,
      scrollRef,
      dateTimePickerRef,
      selectedDate,
      refreshInterval,
      isGrid,
      columns,
      rowsOfCards,
      virtualizer,
      onDataScope,
      visibleCards,
      gridItems,
      gridVisible,
      settledCount,
      STALE_DIM,
      SEARCH_INPUT_ATTRS,
      failedSummary,
      rangeStatusShown,
      rangeStatusText,
      rangeChange,
      region,
      detailSeed,
      detailSchemasPending,
      onDetailOverviewStatus,
      showLoading,
      streamListDenials,
      resultCountLabel,
      rails,
      selectRail,
      railHasSelection,
      clearActiveRail,
      onClearAllFilters,
      selectedTypesArray,
      onSelectedTypesChange,
      typeSearch,
      visibleTypeFacets,
      onPrefixChange,
      onSuffixChange,
      onAddLabelFilter,
      onRemoveLabelFilter,
      onReplaceLabelFilter,
      onNegateLabelGroup,
      onClearLabelFilters,
      sortOptions,
      usageFilterOptions,
      onUsageFilterChange,
      PAGE_SIZE_INCREMENT,
      viewOptions,
      sortModel,
      viewModel,
      mode,
      isExplore,
      isWorkspace,
      isGridMode,
      setMode,
      isMobile,
      modeOptions,
      currentModeOption,
      noDataHiddenLabel,
      noMatchDescription,
      noMatchActions,
      onEmptyStateAction,
      noMetricsActions,
      openMetricsIngestion,
      showMoreLabel,
      badgeLabel: (id: string) => t(BADGE_LABEL_KEYS[id] ?? "metrics.badge.other"),
      queriesFor,
      dialogOpen,
      dialogCard,
      dialogDefaults,
      dialogColor,
      onConfigure,
      runDialogPreview,
      onApplyOverride,
      onRestoreOverride,
      openConvertToDashboard,
      dashboardsLocked,
      dashboardsLockedReason,
      panelRateWindowFor,
      convertPanels,
      convertDialogOpen,
      convertDialogMounted,
      onSelect,
      detailMetric,
      detailTab,
      breakdownLabel,
      compareOffset,
      forecastMethod,
      forecastHorizon,
      onForecastMethod,
      detailOpen,
      detailCard,
      detailLoading,
      firstLoadPending,
      detailOverview,
      detailPanelQueries,
      chartOf,
      colorOf,
      detailColor,
      runDetailPreview,
      openDetail,
      closeDetail,
      onDetailTab,
      onBreakdownLabel,
      onOpenRelated,
      onBreakdownAddFilter,
      onDetailOpenVisualize,
      onRouteQueryChange,
      visualizeSeed,
      visualizeSeedFromLink,
      onVisualizeSeedConsumed,
      visualizeMount,
      visualizeRef,
      visualizeLoadFailed,
      retryVisualize,
      isVisualizePending,
      visualizeRunTooltip,
      isAutoRunAvailable,
      isAutoRunOn,
      toggleAutoRun,
      visualizeDateTime,
      shareUrl,
      onDateChange,
      onRefreshTick,
      onCardVisible,
      onCardHidden,
      onCardZoom,
      onRefresh,
      refreshing,
      viewState,
      activeViewId,
      activeViewState,
      onApplyView,
      onClearView,
      onViewSaved,
      onVisualizeRun,
      onVisualizeRunWithoutCache,
      onHistoryLoad,
      historyDrawerRef,
      recentEditor,
      recentDropdownRef: recentEditor.dropdownRef,
      onVisualizeTimeRange,
    };
  },
});
</script>
