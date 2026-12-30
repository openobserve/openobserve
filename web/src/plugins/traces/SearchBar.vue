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
  <div class="search-bar-component flex h-full flex-col pb-px" id="searchBarComponent">
    <div
      class="border-border-default lg:h-toolbar-row m-0! flex w-full items-center justify-between border-b p-1.5 max-lg:flex-wrap max-lg:gap-y-1 max-md:gap-x-2"
      :class="tightToolbar ? 'h-auto! flex-wrap gap-y-1' : ''"
    >
      <div
        ref="toolbarLeftRef"
        class="flex min-w-0 flex-1 flex-row items-center gap-2 max-lg:flex-wrap max-lg:gap-y-1 max-md:-order-1 md:max-lg:w-full md:max-lg:flex-none"
        :class="[
          tightToolbar ? 'w-full flex-none' : '',
          searchObj.meta.searchMode === 'service-graph'
            ? 'max-md:min-w-[calc(100%-5.25rem)]'
            : 'max-md:min-w-[calc(100%-2.75rem)]',
        ]"
      >
        <!-- Clips its overflow so More, a shrink-0 sibling, is never clipped. -->
        <div
          class="flex min-w-0 flex-initial flex-row items-center gap-2 overflow-hidden max-lg:flex-wrap max-lg:gap-y-1 max-lg:overflow-visible"
        >
          <!-- Unified View Toggle: Service Graph / Traces / Spans -->
          <OToggleGroup :model-value="activeView" @update:model-value="onSearchModeChange">
            <OToggleGroupItem
              data-test="traces-search-mode-spans-btn"
              :aria-label="t('traces.spansTab')"
              value="spans"
              size="sm"
              :tooltip="toolbarToggleIconOnly ? t('traces.spansTab') : undefined"
            >
              <template #icon-left><OIcon name="layers" size="sm" class="shrink-0" /></template>
              <span v-if="!toolbarToggleIconOnly">{{ t("traces.spansTab") }}</span>
            </OToggleGroupItem>
            <OToggleGroupItem
              data-test="traces-search-mode-traces-btn"
              :aria-label="t('traces.tracesTab')"
              value="traces"
              size="sm"
              :tooltip="toolbarToggleIconOnly ? t('traces.tracesTab') : undefined"
            >
              <template #icon-left
                ><OIcon name="account-tree" size="sm" class="shrink-0"
              /></template>
              <span v-if="!toolbarToggleIconOnly">{{ t("traces.tracesTab") }}</span>
            </OToggleGroupItem>
            <OToggleGroupItem
              v-if="serviceGraphAccess.visible"
              data-test="traces-service-graph-toggle"
              :aria-label="t('traces.serviceGraphTab')"
              value="service-graph"
              size="sm"
              :icon-right="!serviceGraphAccess.allowed ? 'lock' : undefined"
              :tooltip="toolbarToggleIconOnly ? t('traces.serviceGraphTab') : undefined"
            >
              <template #icon-left><OIcon name="share" size="sm" class="shrink-0" /></template>
              <span v-if="!toolbarToggleIconOnly">{{ t("traces.serviceGraphTab") }}</span>
            </OToggleGroupItem>
            <OToggleGroupItem
              data-test="traces-search-mode-services-catalog-btn"
              :aria-label="t('traces.servicesCatalog.tabLabel')"
              value="services-catalog"
              size="sm"
              :tooltip="toolbarToggleIconOnly ? t('traces.servicesCatalog.tabLabel') : undefined"
            >
              <template #icon-left><OIcon name="menu-book" size="sm" class="shrink-0" /></template>
              <span v-if="!toolbarToggleIconOnly">{{ t("traces.servicesCatalog.tabLabel") }}</span>
            </OToggleGroupItem>
            <OToggleGroupItem
              v-if="drillDownSlot"
              data-test="traces-search-mode-drilldown-btn"
              :aria-label="t('search.drillDown')"
              value="drilldown"
              size="sm"
              focusable-unavailable
              :disabled="!!drillDownBlockedReason"
              :tooltip="
                drillDownBlockedReason ||
                (toolbarToggleIconOnly ? t('search.drillDown') : undefined)
              "
            >
              <template #icon-left
                ><OIcon name="query-stats" size="sm" class="shrink-0"
              /></template>
              <span v-if="!toolbarToggleIconOnly">{{ t("search.drillDown") }}</span>
            </OToggleGroupItem>
          </OToggleGroup>

          <!-- Show search controls only when not on Service Graph or Services Catalog -->
          <template
            v-if="
              searchObj.meta.searchMode !== 'service-graph' &&
              searchObj.meta.searchMode !== 'services-catalog'
            "
          >
            <OButton
              v-if="!toolbarMoveResetToMenu"
              data-test="traces-search-bar-reset-filters-btn"
              variant="outline"
              size="sm-toolbar"
              :aria-label="t('common.reset')"
              @click="resetFilters"
            >
              <template #icon-left>
                <OIcon name="restart-alt" size="sm" class="shrink-0" />
              </template>
              <span v-if="!shouldHideToolbarButtonText">{{ t("common.reset") }}</span>
              <OTooltip v-else :content="t('common.reset')" />
            </OButton>
          </template>

          <OButton
            v-if="showPinnedMetrics"
            data-test="traces-search-bar-metrics-pinned-btn"
            size="sm-toolbar"
            variant="outline"
            @click="searchObj.meta.showHistogram = !searchObj.meta.showHistogram"
          >
            <OSwitch v-model="searchObj.meta.showHistogram" size="md" @click.stop />
            <OIcon name="bar-chart" size="sm" class="shrink-0" />
            <OTooltip :content="t('traces.redMetrics')" />
          </OButton>

          <OButton
            v-if="showPinnedSqlMode"
            as="div"
            data-test="traces-search-bar-sql-mode-pinned-btn"
            size="sm-toolbar"
            variant="outline"
            @click="setSqlMode(!searchObj.meta.sqlMode)"
          >
            <OSwitch
              :key="sqlSwitchKey"
              :model-value="searchObj.meta.sqlMode"
              :aria-label="t('search.sqlModeLabel')"
              size="md"
              @click.stop="setSqlMode(!searchObj.meta.sqlMode)"
            />
            <SqlIcon class="size-4 shrink-0" />
            <OTooltip :content="t('search.sqlModeLabel')" />
          </OButton>

          <OButtonGroup
            v-if="showPinnedSavedViews"
            data-test="traces-search-bar-saved-views"
            class="border-button-outline-border h-8.5 shrink-0 border p-0"
          >
            <ODropdown
              :open="savedViewsDropdownOpen"
              side="bottom"
              align="start"
              @update:open="onSavedViewsDropdownOpenChange"
            >
              <template #trigger>
                <OButton
                  data-test="traces-search-bar-saved-views-btn"
                  variant="ghost"
                  size="xs-grouped"
                  class="h-full!"
                >
                  <OIcon name="saved-search" size="sm" />
                  <OIcon name="arrow-drop-down" size="sm" />
                  <OTooltip :content="t('search.listSavedViews')" :side-offset="2" />
                </OButton>
              </template>
              <SavedViewsMenu
                :views="tracesSavedViews"
                :favorite-ids="favoriteIds"
                :applied-view-id="appliedSavedViewId"
                :loading="savedViewsLoading"
                data-test-prefix="traces-saved-view"
                @apply="applySavedView"
                @update="requestUpdateSavedView"
                @toggle-favorite="toggleFavorite"
                @create="openSaveViewDialog"
                @delete="deleteTracesSavedView"
              />
            </ODropdown>
            <OSeparator vertical />
            <OButton
              data-test="traces-search-bar-saved-views-create-btn"
              variant="ghost"
              size="icon-panel"
              class="h-full!"
              @click="openSaveViewDialog"
            >
              <OIcon name="save" size="sm" />
              <OTooltip :content="t('search.createSavedView')" :side-offset="6" />
            </OButton>
          </OButtonGroup>
        </div>

        <ODropdown
          :open="moreMenuOpen"
          side="bottom"
          align="start"
          @update:open="moreMenuOpen = $event"
        >
          <template #trigger>
            <OButton
              data-test="traces-search-bar-more-menu-btn"
              variant="outline"
              size="sm-toolbar"
              icon-left="more-horiz"
              class="shrink-0 max-lg:ms-auto"
            >
              {{ t("search.menuMore") }}
            </OButton>
          </template>

          <ODropdownItem
            v-if="isSearchMode && toolbarMoveResetToMenu"
            data-test="traces-search-bar-menu-reset-filters-btn"
            @select="resetFilters"
          >
            <template #icon-left>
              <span
                class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
              >
                <OIcon name="restart-alt" size="sm" />
              </span>
            </template>
            {{ t("search.resetFilters") }}
          </ODropdownItem>

          <ODropdownItem
            v-if="isSearchMode"
            data-test="traces-search-bar-menu-metrics-btn"
            @select.prevent="searchObj.meta.showHistogram = !searchObj.meta.showHistogram"
          >
            <template #icon-left>
              <span
                class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
              >
                <OIcon name="bar-chart" size="sm" />
              </span>
            </template>
            {{ t("traces.redMetrics") }}
            <template #icon-right>
              <span class="ms-auto flex items-center gap-1">
                <OSwitch
                  v-model="searchObj.meta.showHistogram"
                  size="md"
                  data-test="traces-search-bar-show-metrics-toggle-btn"
                  @click.stop
                />
                <OButton
                  data-test="traces-search-bar-menu-pin-metrics-btn"
                  variant="ghost-neutral"
                  size="icon-sm"
                  @click.stop="togglePin('histogram')"
                >
                  <OTooltip
                    :content="
                      isPinned('histogram')
                        ? t('search.unpinFromToolbar')
                        : t('search.pinToToolbar')
                    "
                  />
                  <OIcon :name="isPinned('histogram') ? 'keep' : 'keep-outline'" size="sm" />
                </OButton>
              </span>
            </template>
          </ODropdownItem>

          <ODropdownItem
            v-if="isSearchMode"
            data-test="traces-search-bar-menu-sql-mode-toggle-btn"
            @select.prevent="setSqlMode(!searchObj.meta.sqlMode)"
          >
            <template #icon-left>
              <span
                class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
              >
                <SqlIcon class="size-4" />
              </span>
            </template>
            {{ t("search.sqlModeLabel") }}
            <template #icon-right>
              <span class="ms-auto flex items-center gap-1">
                <OSwitch
                  :key="sqlSwitchKey"
                  :model-value="searchObj.meta.sqlMode"
                  size="md"
                  data-test="traces-search-bar-sql-mode-toggle"
                  @click.stop="setSqlMode(!searchObj.meta.sqlMode)"
                />
                <OButton
                  data-test="traces-search-bar-menu-pin-sql-mode-btn"
                  variant="ghost-neutral"
                  size="icon-sm"
                  @click.stop="togglePin('sqlMode')"
                >
                  <OTooltip
                    :content="
                      isPinned('sqlMode') ? t('search.unpinFromToolbar') : t('search.pinToToolbar')
                    "
                  />
                  <OIcon :name="isPinned('sqlMode') ? 'keep' : 'keep-outline'" size="sm" />
                </OButton>
              </span>
            </template>
          </ODropdownItem>

          <template v-if="isSearchMode">
            <ODropdownSeparator />
            <SavedViewsSubmenu
              :views="tracesSavedViews"
              :favorite-ids="favoriteIds"
              :applied-view-id="appliedSavedViewId"
              :loading="savedViewsLoading"
              data-test-prefix="traces-search-bar-menu-saved-views"
              trigger-test-id="traces-search-bar-menu-list-saved-views-btn"
              create-test-id="traces-search-bar-menu-create-saved-view-btn"
              @open="refreshSavedViews"
              @apply="applySavedView"
              @update="requestUpdateSavedView"
              @toggle-favorite="toggleFavorite"
              @create="openSaveViewDialog"
              @delete="deleteTracesSavedView"
            >
              <template #actions>
                <OButton
                  data-test="traces-search-bar-menu-pin-saved-views-btn"
                  variant="ghost-neutral"
                  size="icon-sm"
                  @click.stop="togglePin('savedViews')"
                >
                  <OTooltip
                    :content="
                      isPinned('savedViews')
                        ? t('search.unpinFromToolbar')
                        : t('search.pinToToolbar')
                    "
                  />
                  <OIcon :name="isPinned('savedViews') ? 'keep' : 'keep-outline'" size="sm" />
                </OButton>
              </template>
            </SavedViewsSubmenu>
            <ODropdownSeparator />
          </template>

          <SyntaxGuide
            :sqlmode="searchObj.meta.sqlMode"
            :menuItem="true"
            :stream="searchObj.data.stream.selectedStream.value"
            data-test="traces-search-bar-syntax-guide-btn"
          />
        </ODropdown>
      </div>
      <!-- Right toolbar — persistent wrapper so toolbarRightRef is always observable -->
      <div
        ref="toolbarRightRef"
        class="ms-auto flex flex-shrink-0 items-center max-lg:w-full max-lg:justify-end"
        :class="searchObj.meta.searchMode !== 'services-catalog' ? 'max-md:contents' : ''"
      >
        <div
          v-if="
            searchObj.meta.searchMode !== 'service-graph' &&
            searchObj.meta.searchMode !== 'services-catalog'
          "
          class="flex items-center gap-2 max-lg:w-full max-lg:flex-wrap max-lg:justify-end max-lg:gap-y-1 max-md:contents"
        >
          <OPageHeaderStatus />
          <OTag
            v-if="assistantSet.has('time')"
            variant="primary-soft"
            size="sm"
            :icon="assistantGlyph.assistant"
            :label="t('traces.assistantSet.label')"
            role="note"
            :aria-label="
              t('traces.assistantSet.name', { field: t('traces.assistantSet.field.time') })
            "
            class="shrink-0"
            data-test="traces-assistant-set-time"
          />
          <DateTime
            ref="dateTimeRef"
            auto-apply
            menu-align="end"
            :default-type="searchObj.data.datetime.type"
            :default-absolute-time="{
              startTime: searchObj.data.datetime.startTime,
              endTime: searchObj.data.datetime.endTime,
            }"
            :default-relative-time="searchObj.data.datetime.relativeTimePeriod"
            data-test="logs-search-bar-date-time-dropdown"
            calendar-presets
            :queryRangeRestrictionInHour="searchObj.data.datetime.queryRangeRestrictionInHour"
            :queryRangeRestrictionMsg="searchObj.data.datetime.queryRangeRestrictionMsg"
            class="h-8.5! max-lg:me-auto max-md:[&_.date-time-label]:hidden"
            :disable="noStreamsInOrg"
            @on:date-change="updateDateTime"
            @on:timezone-change="updateTimezone"
          />
          <OTooltip v-if="noStreamsInOrg" :content="t('search.sendDataFirst')" />
          <RecentSearchesButton
            data-test="traces-search-bar-recent-searches-btn"
            @view-all="openRecentSearches"
          />
          <div>
            <div ref="runControlRef" class="flex items-center">
              <OButton
                v-if="(config.isEnterprise === 'true' && isLoading) || drillDownAnalyzing"
                variant="ghost"
                aria-busy="true"
                data-test="traces-search-bar-cancel-btn"
                size="sm-toolbar"
                class="bg-cancel-query-bg! text-cancel-query-foreground! rounded-s-default! min-w-[5.875rem] shrink-0 rounded-e-none! [transition:box-shadow_0.3s_ease,_opacity_0.2s_ease]"
                @click="cancelQueryData"
                >{{ t("search.cancel") }}</OButton
              >
              <OButton
                v-else
                :variant="showRunQueryPending ? 'pending' : 'primary'"
                data-test="logs-search-bar-refresh-btn"
                data-cy="search-bar-refresh-button"
                :data-run-pending="showRunQueryPending ? 'true' : undefined"
                :aria-label="showRunQueryPending ? t('search.runQueryPendingLabel') : undefined"
                size="sm-toolbar"
                class="min-w-[5.875rem] shrink-0 [transition:box-shadow_0.3s_ease,_opacity_0.2s_ease]"
                :class="[
                  store.state.zoConfig.auto_query_enabled
                    ? 'rounded-s-default! rounded-e-none!'
                    : 'rounded-default',
                  showRunQueryPending || noStreamsInOrg
                    ? ''
                    : 'bg-button-primary! text-button-primary-foreground! hover:ring-button-primary/70 hover:opacity-90 hover:ring-2',
                ]"
                @click="searchData()"
                :loading="isLoading"
                :disabled="isLoading || noStreamsInOrg"
                :focusable-unavailable="noStreamsInOrg"
              >
                <template #unavailable-reason>{{ t("search.sendDataFirst") }}</template>
                <OTooltip
                  v-if="
                    noStreamsInOrg ||
                    (searchObj.meta.liveMode && store.state.zoConfig.auto_query_enabled) ||
                    showRunQueryPending
                  "
                  :content="
                    noStreamsInOrg
                      ? t('search.sendDataFirst')
                      : showRunQueryPending
                        ? t('search.autoRunPendingDot')
                        : t('search.autoRunEnabled')
                  "
                />
                <OIcon
                  v-if="searchObj.meta.liveMode && store.state.zoConfig.auto_query_enabled"
                  name="autorenew"
                  size="xs"
                />
                {{ t("search.runQuery") }}
              </OButton>
              <OSeparator
                v-if="!showRunQueryPending && store.state.zoConfig.auto_query_enabled"
                class="h-8.5! w-px"
                vertical
              />
              <ODropdown v-if="store.state.zoConfig.auto_query_enabled" side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :aria-label="t('common.moreOptions')"
                    :variant="
                      showRunQueryPending && !isLoading
                        ? 'pending'
                        : noStreamsInOrg
                          ? 'primary'
                          : 'ghost'
                    "
                    size="icon-toolbar"
                    :disabled="isLoading || noStreamsInOrg"
                    :class="[
                      config.isEnterprise == 'true' && isLoading
                        ? 'bg-cancel-query-bg! text-cancel-query-foreground!'
                        : showRunQueryPending
                          ? 'border-s-0'
                          : noStreamsInOrg
                            ? ''
                            : 'bg-button-primary! text-button-primary-foreground! hover:ring-button-primary/70 hover:opacity-90 hover:ring-2',
                      'rounded-e-default! rounded-s-none!',
                    ]"
                  >
                    <OIcon name="arrow-drop-down" size="sm" />
                  </OButton>
                </template>
                <ODropdownItem
                  data-test="traces-search-bar-live-mode-toggle-btn"
                  :description="liveModeDescription"
                  @select="toggleLiveMode"
                >
                  <template #icon-left>
                    <OIcon
                      :name="searchObj.meta.liveMode ? 'autorenew' : 'sync-disabled'"
                      size="sm"
                      :class="searchObj.meta.liveMode ? 'text-accent' : ''"
                    />
                  </template>
                  {{
                    searchObj.meta.liveMode
                      ? t("search.turnOffLiveMode")
                      : t("search.turnOnLiveMode")
                  }}
                </ODropdownItem>
              </ODropdown>
            </div>
          </div>
          <ShareButton
            data-test="logs-search-bar-share-link-btn"
            :url="tracesShareURL"
            variant="outline"
            size="icon-md"
            shortcut-id="tracesCopyUrl"
            :disabled="!!shareReason"
            :tooltip="shareReason || undefined"
          />
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                data-test="traces-search-bar-more-actions-btn"
                class="hover:bg-interactive-hover-bg! size-[2.125rem]! max-md:-order-1"
                variant="outline"
                size="icon-toolbar"
              >
                <OIcon name="menu" size="sm" />
                <OTooltip max-width="7rem" :content="t('search.moreActions')" />
              </OButton>
            </template>

            <ODropdownGroup :label="t('search.menuGroupDownloads')">
              <ODropdownItem
                data-test="traces-search-bar-export-btn"
                :disabled="!searchObj.data.queryResults?.hits?.length"
                @select="downloadLogs"
              >
                <template #icon-left>
                  <span
                    class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                  >
                    <OIcon name="download" size="sm" />
                  </span>
                </template>
                {{ t("traces.exportTraces") }}
              </ODropdownItem>
            </ODropdownGroup>

            <ODropdownSeparator />

            <ODropdownGroup :label="t('search.menuGroupAlerts')">
              <ODropdownItem
                data-test="traces-create-alert-btn"
                :disabled="!!createAlertDisabledReason"
                focusable-unavailable
                :description="createAlertDisabledReason || createAlertNote"
                @select="onCreateAlert"
              >
                <template #icon-left>
                  <span
                    class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                  >
                    <OIcon :name="createAlertIcon" size="sm" />
                  </span>
                </template>
                {{ t("alerts.prefill.sources.traces.label") }}
              </ODropdownItem>
            </ODropdownGroup>

            <ODropdownSeparator />

            <ODropdownGroup :label="t('traces.redActions.menuGroupDashboards')">
              <ODropdownItem
                data-test="traces-add-red-to-dashboard-btn"
                :disabled="!!redDashboardDisabledReason"
                focusable-unavailable
                :description="redDashboardDisabledReason"
                @select="openRedDashboardDialog"
              >
                <template #icon-left>
                  <span
                    class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                  >
                    <OIcon name="dashboard" size="sm" />
                  </span>
                </template>
                {{ t("traces.redActions.addRedToDashboard") }}
              </ODropdownItem>
            </ODropdownGroup>
          </ODropdown>
          <AddToDashboard
            v-if="redDashboardOpen"
            v-model:open="redDashboardOpen"
            :dashboard-panel-data="{ data: {} }"
            :panels="redDashboardPanels"
            :notice="redDashboardNotice"
          />
        </div>

        <!-- Service Graph right toolbar: DateTime, Refresh, Tree/Graph tabs, Layout -->
        <div
          v-if="searchObj.meta.searchMode === 'service-graph'"
          class="ms-auto max-lg:ms-0 max-md:contents"
        >
          <div
            class="flex items-center gap-2 max-lg:w-full max-lg:justify-end max-lg:gap-1.5 max-md:contents"
          >
            <OPageHeaderStatus />
            <DateTime
              ref="dateTimeRef"
              auto-apply
              :default-type="searchObj.data.datetime.type"
              :default-absolute-time="{
                startTime: searchObj.data.datetime.startTime,
                endTime: searchObj.data.datetime.endTime,
              }"
              :default-relative-time="searchObj.data.datetime.relativeTimePeriod"
              data-test="service-graph-date-time-picker"
              calendar-presets
              class="h-8.5!"
              @on:date-change="updateDateTime"
            />
            <ORefreshButton
              data-test="service-graph-refresh-btn"
              layout="inline"
              variant="outline"
              size="header"
              :loading="refreshLoading"
              :last-run-at="refreshLastRunAt"
              :disabled="noStreamsInOrg"
              :tooltip="noStreamsInOrg ? t('search.sendDataFirst') : undefined"
              @click="$emit('service-graph-refresh')"
            />
            <OToggleGroup
              class="max-md:-order-1"
              :model-value="searchObj.meta.serviceGraphVisualizationType"
              @update:model-value="onServiceGraphVisualizationChange($event)"
            >
              <OToggleGroupItem
                data-test="service-graph-graph-view-btn"
                value="graph"
                size="sm"
                :aria-label="t('traces.graphView')"
                :tooltip="narrowPage ? t('traces.graphView') : undefined"
              >
                <template #icon-left><OIcon name="share" size="sm" class="shrink-0" /></template>
                <span v-if="!narrowPage">{{ t("traces.graphView") }}</span>
              </OToggleGroupItem>
              <OToggleGroupItem
                data-test="service-graph-tree-view-btn"
                value="tree"
                size="sm"
                :aria-label="t('traces.treeView')"
                :tooltip="narrowPage ? t('traces.treeView') : undefined"
              >
                <template #icon-left>
                  <OIcon name="git-branch" size="sm" />
                </template>
                <span v-if="!narrowPage">{{ t("traces.treeView") }}</span>
              </OToggleGroupItem>
            </OToggleGroup>
            <OSelect
              v-model="searchObj.meta.serviceGraphLayoutType"
              :options="serviceGraphLayoutOptions"
              :aria-label="t('traces.serviceGraph.layout')"
              :searchable="false"
              class="h-[2.125rem]! min-h-[2.125rem]! w-[7.5rem] max-lg:w-24! max-md:min-w-0 max-md:flex-1"
              :disabled="searchObj.meta.serviceGraphVisualizationType === 'graph'"
              @update:model-value="onServiceGraphLayoutChange"
            />
          </div>
        </div>

        <!-- Services Catalog right toolbar: DateTime, Refresh -->
        <div v-if="searchObj.meta.searchMode === 'services-catalog'" class="ms-auto">
          <div class="flex items-center gap-2">
            <OPageHeaderStatus />
            <DateTime
              ref="dateTimeRef"
              auto-apply
              menu-align="end"
              :default-type="searchObj.data.datetime.type"
              :default-absolute-time="{
                startTime: searchObj.data.datetime.startTime,
                endTime: searchObj.data.datetime.endTime,
              }"
              :default-relative-time="searchObj.data.datetime.relativeTimePeriod"
              data-test="services-catalog-date-time-picker"
              calendar-presets
              class="h-8.5!"
              @on:date-change="updateDateTime"
            />
            <ORefreshButton
              data-test="services-catalog-refresh-btn"
              layout="inline"
              variant="outline"
              size="header"
              :loading="refreshLoading"
              :last-run-at="refreshLastRunAt"
              @click="$emit('services-catalog-refresh')"
            />
          </div>
        </div>
      </div>
      <!-- /toolbarRightRef wrapper -->
    </div>
    <div
      v-if="
        searchObj.meta.searchMode !== 'service-graph' &&
        searchObj.meta.searchMode !== 'services-catalog' &&
        searchObj.meta.showQuery
      "
      class="border-border-default flex min-h-0 flex-1 border-b"
    >
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
      <div
        ref="queryEditorBoxRef"
        class="relative flex h-full w-full flex-col overflow-hidden"
        @keydown.capture="onRecentEditorKeydown"
      >
        <OButton
          v-if="!searchObj.meta.sqlMode && !nlpMode"
          :icon-left="filterBuilderOn ? 'code' : 'filter-list'"
          data-test="traces-search-bar-filter-builder-toggle"
          :aria-pressed="filterBuilderOn"
          variant="ghost"
          size="icon-xs-sq"
          class="absolute! top-0.75 z-51"
          :style="{ right: filterBuilderToggleRight }"
          @click="toggleFilterBuilder"
        >
          <OTooltip
            :content="filterBuilderOn ? t('filterBar.queryTooltip') : t('filterBar.builderTooltip')"
          />
        </OButton>
        <div
          v-if="showFilterBuilder"
          class="h-full overflow-y-auto py-0.75 ps-1.5"
          :class="isAiEnabled ? 'pe-18' : 'pe-10'"
          @pointerdown.self.prevent="activateFilterBuilder"
        >
          <SqlFilterBuilder
            ref="filterBuilderRef"
            :query="searchObj.data.editorValue"
            :fields="filterBuilderFields"
            :load-values="loadFilterBuilderValues"
            :fields-loading="searchObj.loadingStream"
            :free-text="false"
            :extra-suggestions="recentFilterSection"
            data-test="traces-search-bar-filter-builder"
            @update:query="(sql: string) => onFilterBuilderQuery(sql) && searchData('auto')"
            @submit="searchData()"
            @exit="toggleFilterBuilder"
            @focus="onFilterBuilderFocus"
            @extra-select="pickRecentFilterRow"
          />
        </div>
        <OButton
          v-if="showFilterBuilder && isAiEnabled"
          data-test="traces-search-bar-filter-builder-ai-btn"
          variant="ai-subtle"
          size="icon-toolbar"
          :aria-label="t('search.aiModeIconAlt')"
          class="rounded-default absolute! top-0.75 right-1 z-51 h-7.5! min-h-7.5! w-7.5! min-w-7.5!"
          @click="openAiFromBuilder"
        >
          <AssistantSpark :size="16" />
          <OTooltip :content="t('nlMode.toggle')" />
        </OButton>
        <UnifiedQueryEditor
          v-show="!showFilterBuilder"
          ref="queryEditorRef"
          editor-id="traces-query-editor"
          data-test-prefix="traces-search-bar"
          v-model:query="searchObj.data.editorValue"
          v-model:nlp-mode="nlpMode"
          :keywords="effectiveKeywords"
          :suggestions="effectiveSuggestions"
          :field-value-resolver="resolveFieldValues"
          :recent-queries="recentQueries"
          :full-text-search="false"
          :values-time-range="valuesWindow"
          :debounce-time="100"
          :filter-mode="!searchObj.meta.sqlMode"
          :hide-nl-toggle="!isAiEnabled"
          :transform-generated-query="toTracesFilter"
          editor-height="100%"
          @update:query="updateQueryValue"
          @user-edit="onRecentEditorEdit"
          @run-query="searchData()"
          @focus="onQueryEditorFocus"
          @blur="onQueryEditorBlur"
        />
        <RecentSearchesFocusDropdown
          ref="recentFocusRef"
          v-model:open="recentFocusOpen"
          source="traces"
          :anchor="queryEditorBoxRef"
          :examples="recentExamples"
          @run="(entry, when) => emit('recent-restore', entry, when, true)"
          @load="(entry, when) => emit('recent-restore', entry, when, false)"
          @view-all="openRecentSearches"
          @example="applyRecentExample"
          @dismiss="dismissRecentFocus"
        />
        <!-- Until the stream loads, a query from the link or a saved view may still arrive, so nothing types first. -->
        <div
          v-if="
            searchObj.data.editorValue === '' &&
            searchObj.meta.queryEditorPlaceholderFlag &&
            !showFilterBuilder &&
            !searchObj.loadingStream &&
            !recentFocusOpen &&
            !nlpMode
          "
          class="query-editor-placeholder-overlay pointer-events-none absolute top-0 right-0 bottom-0 left-0 z-1 flex items-start [padding:0.1875rem_0.5rem_0_2.15rem] select-none"
        >
          <span class="query-editor-placeholder-typewriter">{{ traceEditorPlaceholder }}</span>
        </div>
      </div>
      <div v-if="assistantSet.has('query')" class="flex shrink-0 items-start p-1">
        <OTag
          v-if="assistantSet.has('query')"
          variant="primary-soft"
          size="sm"
          :icon="assistantGlyph.assistant"
          :label="t('traces.assistantSet.label')"
          role="note"
          :aria-label="
            t('traces.assistantSet.name', { field: t('traces.assistantSet.field.query') })
          "
          class="shrink-0"
          data-test="traces-assistant-set-query"
        />
      </div>
    </div>
    <RecentSearchesDrawer
      ref="recentDrawerRef"
      source="traces"
      @restore="(entry, when, run) => emit('recent-restore', entry, when, run)"
    />
    <ODialog
      v-model:open="saveViewDialogOpen"
      size="xs"
      :title="t('search.createSavedView')"
      :primary-button-label="t('common.save')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-loading="isSavingView"
      @click:primary="saveAsNewView"
      @click:secondary="saveViewDialogOpen = false"
    >
      <OInput
        v-model="newViewName"
        :label="t('search.savedViewName')"
        autofocus
        data-test="traces-saved-view-name-input"
      />
    </ODialog>
  </div>
</template>

<script lang="ts">
// @ts-nocheck
import {
  defineComponent,
  ref,
  watch,
  nextTick,
  defineAsyncComponent,
  onActivated,
  onBeforeUnmount,
  computed,
  toRef,
  shallowRef,
  type PropType,
} from "vue";
import { useQueryPlaceholder } from "@/components/logs/useQueryPlaceholder";
import { useTracesAlertAction } from "@/plugins/traces/composables/useTracesAlertAction";
import { getAlertSource } from "@/utils/alerts/alertSourceRegistry";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { resolveTracesFilter } from "@/utils/traces/resolveTracesFilter";
import { activeScopePredicate, isTracesScope, withScope } from "@/utils/traces/tracesScope";
import {
  analyzeTracesSql,
  fieldHasOtherCondition,
  fieldValuesCondition,
  insertWhereCondition,
  replaceOwnCondition,
  strayKeywordBeforeWhere,
  withAllFieldRefs,
  withFieldUnits,
} from "@/utils/traces/tracesSql";
import { allFieldRef, withAllFieldInserts } from "@/utils/traces/tracesAllFields";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { offsetRange } from "@/utils/traces/tracesSqlErrors";
import { looksLikeSqlStatement, staysSqlStatement } from "@/utils/query/freeTextFilter";
import { nlSqlToTracesFilter } from "@/plugins/traces/utils/nlSqlToTracesFilter";
import { chartInterval } from "./metrics/latencyHeatmap";
import { buildTracesRedPanels, tracesBucketNotice } from "./metrics/tracesRedPanels";
import { useI18nTyped } from "@/types/i18n";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import DateTime from "@/components/DateTime.vue";
import ShareButton from "@/components/common/ShareButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OPageHeaderStatus from "@/lib/core/PageHeader/OPageHeaderStatus.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import SqlIcon from "@/components/icons/SqlIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import useTraces from "@/composables/useTraces";
import { useSqlEditorDiagnostics } from "@/composables/useSqlEditorDiagnostics";
import SyntaxGuide from "./SyntaxGuide.vue";
import SavedViewsMenu from "@/components/savedViews/SavedViewsMenu.vue";
import SavedViewsSubmenu from "@/components/savedViews/SavedViewsSubmenu.vue";
import { useFavoriteSavedViews } from "@/composables/useFavoriteSavedViews";

import { debounce } from "lodash-es";
import analytics from "@/services/product_analytics";
import config from "@/aws-exports";
import { useToolbarResponsive } from "@/composables/useToolbarResponsive";
import { useToolbarPins } from "@/composables/useToolbarPins";
import useBreakpoint from "@/composables/useBreakpoint";
import { useMainWidth } from "@/composables/useMainWidth";
import useNarrowPage from "@/composables/useNarrowPage";
import useSqlSuggestions from "@/composables/useSuggestions";
import { pageValuesSetting, pageValuesWindow } from "@/composables/fieldValueStore";
import { applyFilterTerm, removeFieldCondition } from "@/utils/traces/filterUtils";
import { SPAN_KIND_LABEL_TO_KEY } from "@/utils/traces/constants";
import {
  isDatetimeChanged,
  tracesEditorIsStaged,
  tracesQueryNotRun,
  tracesQueryRanLast,
  tracesRunIsStaged,
  tracesSqlExportRows,
  tracesToolbarLayout,
  TRACES_TOOLBAR_WIDTHS,
} from "./tracesSearchBar.utils";
import { toast, toastRecords } from "@/lib/feedback/Toast/useToast";
import { downloadFile } from "@/utils/dom";
import { toCsv } from "@/utils/csv";
import { useMutation, useQuery } from "@tanstack/vue-query";
import SqlFilterBuilder from "@/components/filterBar/SqlFilterBuilder.vue";
import { useFilterBuilderPreference } from "@/components/filterBar/useFilterBuilderPreference";
import { useFilterBarGrowth } from "@/components/filterBar/useFilterBarGrowth";
import { toFilterFields } from "@/utils/query/filterBar";
import { getConsumableRelativeTime } from "@/utils/date";
import { useOrgId } from "@/composables/query/useOrgId";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import savedViewsService from "@/services/saved_views";
import RecentSearchesButton from "@/components/queryHistory/RecentSearchesButton.vue";
import RecentSearchesDrawer from "@/components/queryHistory/RecentSearchesDrawer.vue";
import RecentSearchesFocusDropdown from "@/components/queryHistory/RecentSearchesFocusDropdown.vue";
import {
  useRecentSearches,
  useRecentSearchesList,
} from "@/composables/queryHistory/useRecentSearches";
import { useRecentFilterSuggestions } from "@/composables/queryHistory/useRecentFilterSuggestions";
import { useRecentSearchesIntent } from "@/composables/queryHistory/recentSearchesIntent";
import {
  recentQueryList,
  recentsOpenAfterEdit,
  routeEditorKeyToRecents,
} from "@/utils/queryHistory/recentSearches";
import { TRACES_EXAMPLE_QUERIES } from "@/utils/queryHistory/traces";
import type { HistoryStatus } from "@/services/query_history";
import {
  savedViewsQuery,
  createSavedViewMutation,
  updateSavedViewMutation,
  deleteSavedViewMutation,
} from "@/services/saved_views.queries";

/** The stored SQL and what came from it, as they were before a SELECT typed in Traces replaced them. */
interface StoredSql {
  sql: string;
  conditions: Record<string, unknown>;
  prefill: string | null;
  scopeBeforePrefill: unknown;
}

export default defineComponent({
  name: "ComponentSearchSearchBar",
  components: {
    SqlIcon,
    AssistantSpark,
    OPageHeaderStatus,
    OTag,
    OSeparator,
    DateTime,
    ShareButton,
    OToggleGroup,
    OToggleGroupItem,
    OButton,
    OButtonGroup,
    ORefreshButton,
    OIcon,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    ODropdownGroup,
    AddToDashboard: defineAsyncComponent(() => import("@/plugins/metrics/AddToDashboard.vue")),
    ODialog,
    OInput,
    OSwitch,
    OSelect,
    OTooltip,
    UnifiedQueryEditor: defineAsyncComponent(() => import("@/components/QueryEditor.vue")),
    SqlFilterBuilder,
    SyntaxGuide,
    RecentSearchesButton,
    RecentSearchesDrawer,
    RecentSearchesFocusDropdown,
    SavedViewsMenu,
    SavedViewsSubmenu,
  },
  emits: [
    "searchdata",
    "filterBuilderGrowth",
    "cancel-query",
    "update:searchMode",
    "error-only-toggled",
    "filters-reset",
    "onChangeTimezone",
    "service-graph-refresh",
    "services-catalog-refresh",
    "apply-saved-view",
    "drill-down",
    "recent-restore",
    "assistant-set-cleared",
    "sql-stream-change",
    "open-spans-sql",
    "cancel-drill-down",
  ],
  props: {
    fieldValues: {
      type: Object,
      default: () => {},
    },
    // Using loading key directly from traces composable was not working
    // so have added as prop
    // Run query btn was not getting disabled while loading
    isLoading: {
      type: Boolean,
      default: false,
    },
    /** Drill down's own queries are in flight, so Run offers Cancel for them. */
    drillDownAnalyzing: {
      type: Boolean,
      default: false,
    },
    noStreamsInOrg: {
      type: Boolean,
      default: false,
    },
    /** The Drill down tab is the active view, over the Spans or Traces search it analyses. */
    drillDownActive: {
      type: Boolean,
      default: false,
    },
    /** Filters the assistant set when it opened the page; each shows a label until the user changes it. */
    assistantSet: {
      type: Set,
      default: () => new Set(),
    },
    // The active Service Graph / Services Catalog tab's own load state, for the shared refresh button.
    refreshLoading: {
      type: Boolean,
      default: false,
    },
    refreshLastRunAt: {
      type: Number as PropType<number | null>,
      default: null,
    },
  },
  methods: {
    searchData(source: "auto" | "run" = "run") {
      // A run started during a load replaces it; the page cancels the in-flight stream.
      this.$emit("searchdata", source);
    },
    cancelQueryData() {
      // Drill down's queries run outside the page search, so the page cancels them.
      if (this.drillDownAnalyzing) this.$emit("cancel-drill-down");
      if (this.isLoading) this.$emit("cancel-query");
    },
  },
  setup(props, { emit }) {
    const router = useRouter();
    const { t } = useI18nTyped();
    const store = useStore();

    const {
      searchObj,
      tracesShareURL,
      tracesParser,
      sqlTexts,
      noteFilterText,
      deleteSqlText,
      resetSqlTexts,
      leaveSql,
      turnSqlOn,
      takeTypedSql,
    } = useTraces();
    const queryEditorRef = ref(null);

    const nlpMode = ref(false);
    const isAiEnabled = computed(
      () => config.isEnterprise === "true" && Boolean(store.state.zoConfig.ai_enabled),
    );
    const toTracesFilter = (sql: string): string => {
      if (searchObj.meta.sqlMode) return sql;
      const filter = nlSqlToTracesFilter(sql, tracesParser.value);
      if (filter !== null) return filter;
      // The assistant wrote this statement, so the checks that tell typed SQL from prose do not apply.
      if (searchObj.meta.searchMode === "spans") {
        noteFilterText(searchObj.data.editorValue);
        takeTypedSql(sql);
      }
      return sql;
    };

    const {
      onFocus: _sqlOnFocus,
      onBlur: _sqlOnBlur,
      onQueryChange: _sqlOnQueryChange,
    } = useSqlEditorDiagnostics({
      queryEditorRef,
      sqlMode: computed(() => searchObj.meta.sqlMode),
      query: computed(() => searchObj.data.editorValue ?? ""),
      streamName: computed(() => searchObj.data.stream.selectedStream?.value),
      externalErrors: toRef(searchObj.data, "sqlSyntaxErrorRanges"),
      sqlChecks: (text) => {
        const stray = strayKeywordBeforeWhere(text);
        if (!stray) return [];
        return [
          {
            ...offsetRange(text, stray.start, stray.end),
            error: t("traces.sqlMode.strayKeyword", { word: stray.word }),
          },
        ];
      },
    });

    const queryEditorBoxRef = ref<HTMLElement | null>(null);
    const recentFocusRef = ref<InstanceType<typeof RecentSearchesFocusDropdown> | null>(null);
    const recentDrawerRef = ref<InstanceType<typeof RecentSearchesDrawer> | null>(null);
    const recentFocusOpen = ref(false);
    // Pending when the state differs from the last Run and will not auto-run, or the editor differs from the last applied query.
    const showRunQueryPending = computed(() => {
      if (tracesRunIsStaged(searchObj, store.state.zoConfig?.auto_query_enabled)) return true;
      return tracesEditorIsStaged(searchObj);
    });
    // The URL already carries the staged edit, so a link before Run would share a query nobody ran.
    const shareReason = computed(() =>
      tracesQueryNotRun(searchObj) ? t("search.autoRunPersistNeedsRun") : null,
    );
    const recentListActive = ref(false);
    const { enabled: recentSearchesEnabled } = useRecentSearches();
    const recentList = useRecentSearchesList("traces", recentListActive);
    const recentQueries = computed(() =>
      recentSearchesEnabled.value ? recentQueryList(recentList.data.value ?? []) : [],
    );
    const recentExamples = computed(() =>
      searchObj.data.stream.selectedStream?.value ? TRACES_EXAMPLE_QUERIES : [],
    );

    // Escape in the list hands focus back to the editor, and that focus must not reopen the list.
    let recentFocusDismissed = false;
    const dismissRecentFocus = () => {
      recentFocusDismissed = true;
      focusEditor();
    };

    const clearAssistantSet = (field: "query" | "time") => {
      if (props.assistantSet.has(field)) emit("assistant-set-cleared", field);
    };

    const onRecentEditorEdit = (isBlank = false, _wasBlank = false) => {
      clearAssistantSet("query");
      recentFocusDismissed = false;
      recentFocusOpen.value = recentsOpenAfterEdit(
        recentFocusOpen.value,
        recentSearchesEnabled.value && isBlank,
        true, // Traces never reopens the list on an edit
      );
    };

    const onQueryEditorFocus = () => {
      searchObj.meta.queryEditorPlaceholderFlag = false;
      _sqlOnFocus();
      if (recentFocusDismissed) {
        recentFocusDismissed = false;
        return;
      }
      if (!recentSearchesEnabled.value) return;
      recentListActive.value = true;
      if (!String(searchObj.data.editorValue ?? "").trim()) recentFocusOpen.value = true;
    };

    const focusEditor = () => queryEditorRef.value?.focus?.();

    // Capture phase: the editor's Escape binding stops the event, and that binding must still run.
    const onRecentEditorKeydown = (e: KeyboardEvent) => {
      if (!recentFocusOpen.value) return;
      routeEditorKeyToRecents(e, recentFocusRef.value, () => (recentFocusOpen.value = false));
    };

    const openRecentSearches = (status: HistoryStatus | null = null) => {
      if (!recentSearchesEnabled.value) return false;
      recentDrawerRef.value?.show(status);
      return true;
    };
    useRecentSearchesIntent(router, openRecentSearches);

    const applyRecentExample = (query: string) => {
      searchObj.data.editorValue = query;
      setEditorValue(query);
      focusEditor();
    };
    const { section: recentFilterSection, pick: pickRecentFilterRow } = useRecentFilterSuggestions(
      "traces",
      {
        active: recentListActive,
        examples: recentExamples,
        run: (entry, when) => emit("recent-restore", entry, when, true),
        load: (entry, when) => emit("recent-restore", entry, when, false),
        viewAll: openRecentSearches,
        example: applyRecentExample,
      },
    );

    const onFilterBuilderFocus = () => {
      if (recentSearchesEnabled.value) recentListActive.value = true;
    };

    const onQueryEditorBlur = async () => {
      searchObj.meta.queryEditorPlaceholderFlag = true;
      await _sqlOnBlur();
    };

    const dateTimeRef = ref(null);

    const {
      autoCompleteData,
      autoCompleteKeywords,
      effectiveKeywords,
      effectiveSuggestions,
      getSuggestions,
      updateFieldKeywords,
      updateStreamKeywords,
      resolveFieldValues,
      resolveFieldValuesDetailed,
      setValuesTimeRange,
    } = useSqlSuggestions();

    const currentValuesWindow = () =>
      pageValuesWindow(searchObj.data.datetime ?? {}, getConsumableRelativeTime);
    setValuesTimeRange(currentValuesWindow);
    // A lookup keeps the function it began with, so a new one tells a lookup in flight the range changed.
    watch(
      () => pageValuesSetting(searchObj.data.datetime ?? {}),
      () => setValuesTimeRange(() => currentValuesWindow()),
    );
    // The editor reads only whether a range is set and whether it was cut, so the clock need not refresh this.
    const valuesWindow = computed(currentValuesWindow);

    const { builderOn: filterBuilderOn, toggle: toggleFilterBuilder } =
      useFilterBuilderPreference("o2.traces.queryInput");
    const filterBuilderRef = ref<InstanceType<typeof SqlFilterBuilder> | null>(null);
    // The query pane grows with the builder's lines (it caps itself at three), so nothing in it is cut.
    const filterBuilderGrowth = useFilterBarGrowth(filterBuilderRef);
    // The pane is taller than the bar, so a press on its blank part must still start a filter.
    const activateFilterBuilder = () => filterBuilderRef.value?.activate();
    watch(filterBuilderGrowth, (growth) => emit("filterBuilderGrowth", growth), {
      immediate: true,
    });
    const showFilterBuilder = computed(
      () => filterBuilderOn.value && !searchObj.meta.sqlMode && !nlpMode.value,
    );
    // The AI button holds the corner slot in both modes: QueryEditor's own, or the builder's copy.
    const filterBuilderToggleRight = computed(() => (isAiEnabled.value ? "2.375rem" : "0.25rem"));
    const aiAccess = computed(() =>
      checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig)),
    );
    // The query editor loads async, so a click that beats it opens AI mode through the v-model the editor reads.
    const openAiFromBuilder = () => {
      const editor = queryEditorRef.value as { openAiMode?: () => void } | null;
      if (editor?.openAiMode) editor.openAiMode();
      else if (!aiAccess.value.allowed) openUpgradeDialog();
      else nlpMode.value = true;
    };
    const filterBuilderFields = computed(() =>
      toFilterFields(searchObj.data.stream.selectedStreamFields ?? []),
    );
    const loadFilterBuilderValues = (field: string, search: string) =>
      resolveFieldValuesDetailed(field, { prefix: search });
    // Returns whether the change should search now, the same rule a field-list click follows.
    const onFilterBuilderQuery = (sql: string): boolean => {
      searchObj.data.editorValue = sql;
      (queryEditorRef.value as { setValue?: (v: string) => void } | null)?.setValue?.(sql);
      return Boolean(store.state.zoConfig.auto_query_enabled && searchObj.meta.liveMode);
    };

    onActivated(async () => {
      await nextTick();
      if (searchObj.data.datetime.type === "relative") {
        dateTimeRef.value.setRelativeTime(searchObj.data.datetime.relativeTimePeriod);

        dateTimeRef.value.refresh();
      } else {
        dateTimeRef.value.setAbsoluteTime(
          searchObj.data.datetime.startTime,
          searchObj.data.datetime.endTime,
        );
      }
    });

    const allFieldsColumn = (): string => store.state.zoConfig?.all_fields_name || "_all";

    const allFieldRefs = () => {
      const column = allFieldsColumn();
      return new Map(
        Object.entries(searchObj.data.stream.fieldsInAll ?? {}).map(([name, type]) => [
          name,
          allFieldRef(name, type, column),
        ]),
      );
    };

    let closeUndoToast: (() => void) | undefined;
    onBeforeUnmount(() => closeUndoToast?.());

    // The Undo stays on screen only while it can still act; one at a time, as the store merges equal messages.
    const toastUndo = (message: string, canUndo: () => boolean, undo: () => void) => {
      closeUndoToast?.();
      const dismiss = toast({
        variant: "info",
        message,
        action: {
          label: t("traces.sqlMode.undo"),
          handler: () => {
            if (canUndo()) undo();
          },
        },
        onDismiss: () => close(),
      });
      // A timed-out toast only turns its record's open off, so the watch reads that too.
      const isOpen = () => toastRecords.find((r) => r.id === dismiss?.id)?.open === true;
      const stopWatch = watch(
        () => isOpen() && canUndo(),
        (live) => {
          if (!live) close();
        },
      );
      const close = () => {
        stopWatch();
        dismiss?.();
        if (closeUndoToast === close) closeUndoToast = undefined;
      };
      closeUndoToast = close;
    };

    const editorShows = (text: string) =>
      searchObj.meta.sqlMode && String(searchObj.data.editorValue ?? "") === text;

    // Writes the edited SQL and runs it.
    const applySqlEdit = (after: string) => {
      writeEditor(after);
      emit("searchdata");
    };

    // A SELECT typed in Traces took the stored SQL's place; Undo brings it and its sidebar conditions back without running.
    const offerSqlBack = (stored: StoredSql | null) => {
      const shown = String(searchObj.data.editorValue ?? "");
      if (!stored?.sql || !searchObj.meta.sqlMode || shown === stored.sql) return;
      toastUndo(
        t("traces.sqlMode.sqlReplaced"),
        () => editorShows(shown),
        () => {
          searchObj.data.stream.sqlFieldConditions = stored.conditions;
          sqlTexts.prefill = stored.prefill;
          sqlTexts.scopeBeforePrefill = stored.scopeBeforePrefill;
          writeEditor(stored.sql);
        },
      );
    };

    const insertSqlCondition = (term: string) => {
      const before = String(searchObj.data.editorValue ?? "");
      const condition = withAllFieldRefs(term, allFieldRefs());
      const after = insertWhereCondition(before, condition);
      if (after === null) {
        toast({ message: t("traces.sqlMode.putConditionInWhere"), variant: "info" });
        return;
      }
      applySqlEdit(after);
    };

    // A sidebar tick rewrites only the one condition it wrote for the field; typed conditions are never touched.
    const setSqlFieldValues = (field: string, values: string[], exclude: boolean) => {
      const before = String(searchObj.data.editorValue ?? "");
      const ref = allFieldRefs().get(field);
      const owned = searchObj.data.stream.sqlFieldConditions;
      const previous = owned[field];
      // The SQL needs stored span_kind values; the owned values stay labels so the ticks match.
      const written =
        field === "span_kind"
          ? values.map((v) => SPAN_KIND_LABEL_TO_KEY[v.toLowerCase()] ?? v)
          : values;
      const fieldType =
        searchObj.data.stream.fieldsInAll?.[field] ??
        (searchObj.data.stream.selectedStreamFields ?? []).find(
          (f: { name: string; dataType?: string }) => f.name === field,
        )?.dataType;
      const next = fieldValuesCondition(
        ref ?? quoteSqlIdentifierIfNeeded(field),
        written,
        exclude,
        fieldType,
      );
      let after = previous ? replaceOwnCondition(before, previous.text, next) : null;
      if (after === null && next) after = insertWhereCondition(before, next);
      if (after === null) {
        const message = next
          ? t("traces.sqlMode.putConditionInWhere")
          : t("traces.sqlMode.editWhereToRemove", { field });
        toast({ message, variant: "info" });
        searchObj.data.stream.refusedSqlPicks += 1;
        return;
      }
      if (next) owned[field] = { text: next, values: [...values], exclude };
      else delete owned[field];
      applySqlEdit(after);
      if (next && fieldHasOtherCondition(after, field, next, ref)) {
        toast({ message: t("traces.sqlMode.editWhereToRemove", { field }), variant: "info" });
      }
    };

    watch(
      () => searchObj.data.stream.sqlFieldFilter,
      (change) => {
        if (!change) return;
        searchObj.data.stream.sqlFieldFilter = null;
        if (searchObj.meta.sqlMode) setSqlFieldValues(change.field, change.values, change.exclude);
      },
    );

    watch(
      () =>
        [
          searchObj.data.stream.selectedStreamFields,
          searchObj.meta.sqlMode,
          searchObj.data.stream.fieldsInAll,
        ] as const,
      ([fields, sqlMode]) => {
        if (!fields.length) return;
        if (!sqlMode) return updateFieldKeywords(fields);
        const column = allFieldsColumn();
        updateFieldKeywords(
          withAllFieldInserts(
            withFieldUnits(fields),
            searchObj.data.stream.fieldsInAll ?? {},
            column,
            t("traces.sqlMode.inAllColumn", { column }),
          ),
        );
      },
      { immediate: true, deep: true },
    );

    // Feed the selected trace stream into FROM autocomplete so typing
    // "FROM " suggests the stream name.
    watch(
      () => searchObj.data.stream.selectedStream,
      (stream) => {
        const name = stream?.value;
        updateStreamKeywords(name ? [{ name }] : []);
      },
      { immediate: true },
    );

    // Set as soon as the stream is chosen, so a value lookup on the first keystroke is not left without one.
    const syncSuggestStreamContext = () => {
      autoCompleteData.value.org = store.state.selectedOrganization?.identifier ?? "";
      autoCompleteData.value.streamType = "traces";
      autoCompleteData.value.streamName = searchObj.data.stream.selectedStream?.value ?? "";
      autoCompleteData.value.fieldValues = props.fieldValues;
    };
    watch(
      () => [
        store.state.selectedOrganization?.identifier,
        searchObj.data.stream.selectedStream?.value,
        props.fieldValues,
      ],
      syncSuggestStreamContext,
      { immediate: true },
    );

    const updateAutoComplete = (value) => {
      autoCompleteData.value.query = value;
      autoCompleteData.value.cursorIndex = queryEditorRef.value?.getCursorIndex();
      autoCompleteData.value.popup.open = queryEditorRef.value?.triggerAutoComplete;
      syncSuggestStreamContext();
      getSuggestions();
    };

    const sqlStreamLookup = {
      hasStream: (name: string) =>
        searchObj.data.stream.streamLists.some((stream: any) => stream.value === name),
      fieldsOf: (name: string) =>
        name === searchObj.data.stream.selectedStream?.value
          ? new Set<string>(searchObj.data.stream.selectedStreamFields.map((f: any) => f.name))
          : undefined,
    };

    const updateQueryValue = (value: string) => {
      _sqlOnQueryChange();
      updateAutoComplete(value);
      // Deleting the SELECT turns SQL off, and what is left becomes the filter.
      if (searchObj.meta.sqlMode && value.trim() !== "" && !staysSqlStatement(value)) {
        deleteSqlText();
        return;
      }
      // The Traces view takes no SQL, so a statement typed there waits for Run and its card.
      if (
        !searchObj.meta.sqlMode &&
        searchObj.meta.searchMode === "spans" &&
        looksLikeSqlStatement(value, sqlStreamLookup)
      ) {
        takeTypedSql(value);
      }
      if (!searchObj.meta.sqlMode) {
        noteFilterText(value);
        return;
      }
      const stream = analyzeTracesSql(value, tracesParser.value).stream;
      if (
        stream &&
        stream !== searchObj.data.stream.selectedStream?.value &&
        sqlStreamLookup.hasStream(stream)
      ) {
        emit("sql-stream-change", stream);
      }
    };

    const writeEditor = (text: string) => {
      searchObj.data.editorValue = text;
      setEditorValue(text);
    };

    // OSwitch flips its own state on click; in the Traces view SQL never shows on, so the switch remounts.
    const sqlSwitchKey = ref(0);

    // In the Traces view the switch moves to Spans; off keeps the SQL text and runs the filter at once.
    const setSqlMode = (on: boolean) => {
      if (on === searchObj.meta.sqlMode) return;
      // A time change still waiting to search was made in the other mode.
      cancelPendingDateRun();
      if (on && searchObj.meta.searchMode !== "spans") {
        sqlSwitchKey.value++;
        moreMenuOpen.value = false;
        emit("open-spans-sql");
        return;
      }
      if (on) {
        turnSqlOn();
        setEditorValue(searchObj.data.editorValue);
        return;
      }
      leaveSql();
      setEditorValue(searchObj.data.editorValue);
      emit("searchdata");
      if (sqlTexts.sql) toast({ message: t("traces.sqlMode.sqlKept"), variant: "info" });
    };

    // SQL the user typed or brought back waits for Run; the last run's SQL or an untouched pre-fill can re-run.
    const sqlCanAutoRun = () => {
      const sql = String(searchObj.data.editorValue ?? "").trim();
      return !!sql && (sql === sqlTexts.prefill?.trim() || tracesQueryRanLast(searchObj));
    };

    const autoRunOn = () =>
      !!store.state.zoConfig?.auto_query_enabled &&
      searchObj.meta.liveMode &&
      (!searchObj.meta.sqlMode || sqlCanAutoRun());

    // Debounced query trigger for absolute time when auto-run is enabled.
    // Gives the user 2.5s to finish typing start/end time before firing.
    const triggerAbsoluteQueryDebounced = debounce((value: object) => {
      if (value.userChangedValue) {
        analytics.track("traces_time_range_changed", {
          stream_name: searchObj.data.stream.selectedStream.value,
          value_type: value.valueType,
          relative_period: value.relativeTimePeriod,
        });
      }

      if (autoRunOn()) emit("searchdata");
    }, 2500);

    const cancelPendingDateRun = () => triggerAbsoluteQueryDebounced.cancel();
    onBeforeUnmount(cancelPendingDateRun);

    const updateDateTime = async (value: object) => {
      if (router.currentRoute.value.name !== "traces") return;
      // Mount replays and programmatic sets emit too; only a user's pick takes the label away.
      if (value.userChangedValue === true) clearAssistantSet("time");
      if (
        value.valueType == "absolute" &&
        !!searchObj.data.stream.selectedStream?.value &&
        searchObj.data.datetime.queryRangeRestrictionInHour > 0 &&
        Object.prototype.hasOwnProperty.call(value, "selectedDate") &&
        Object.prototype.hasOwnProperty.call(value, "selectedTime") &&
        Object.prototype.hasOwnProperty.call(value.selectedDate, "from") &&
        Object.prototype.hasOwnProperty.call(value.selectedTime, "startTime")
      ) {
        // Convert hours to microseconds
        let newStartTime =
          parseInt(value.endTime) -
          searchObj.data.datetime.queryRangeRestrictionInHour * 60 * 60 * 1000000;

        if (parseInt(newStartTime) > parseInt(value.startTime)) {
          toast({
            variant: "warning",
            message: t("logs.searchBar.rangeExceedsLimit", {
              hours: searchObj.data.datetime.queryRangeRestrictionInHour,
            }),
          });
          value.startTime = newStartTime;

          value.selectedDate.from = timestampToTimezoneDate(
            value.startTime / 1000,
            store.state.timezone,
            "yyyy/MM/dd",
          );
          value.selectedTime.startTime = timestampToTimezoneDate(
            value.startTime / 1000,
            store.state.timezone,
            "HH:mm",
          );

          dateTimeRef.value.setAbsoluteTime(value.startTime, value.endTime);
          dateTimeRef.value.setDateType("absolute");
        }
      }

      // See `tracesSearchBar.utils.ts → isDatetimeChanged` for the
      // mount-replay filter rationale (relative ranges compare by period,
      // absolute by raw start/end).
      const datetimeChanged = isDatetimeChanged(searchObj.data.datetime, value);

      searchObj.data.datetime = {
        startTime: value.startTime,
        endTime: value.endTime,
        relativeTimePeriod: value.relativeTimePeriod
          ? value.relativeTimePeriod
          : searchObj.data.datetime.relativeTimePeriod,
        type: value.relativeTimePeriod ? "relative" : "absolute",
        queryRangeRestrictionMsg: searchObj.data.datetime?.queryRangeRestrictionMsg || "",
        queryRangeRestrictionInHour: searchObj.data.datetime?.queryRangeRestrictionInHour || 0,
      };

      if (
        value.valueType === "absolute" &&
        autoRunOn() &&
        value.userChangedValue === true &&
        datetimeChanged
      ) {
        // Debounce query trigger so user can finish typing the full time value
        triggerAbsoluteQueryDebounced(value);
        return;
      }

      await nextTick();
      await nextTick();
      await nextTick();
      await nextTick();

      // Live mode: auto-trigger search ONLY on a genuine user-driven time-range
      // change. `userChangedValue` (stamped by DateTime.vue) is the authoritative
      // signal — programmatic sets (redirect, metrics brush, mount replay) emit
      // `false` and must never auto-run, since they are owned by an explicit
      // trigger elsewhere. `datetimeChanged` additionally filters a user toggling
      // the type tab without actually changing the range.
      if (autoRunOn() && value.userChangedValue === true && datetimeChanged) {
        emit("searchdata");
      }

      if (value.userChangedValue) {
        analytics.track("traces_time_range_changed", {
          stream_name: searchObj.data.stream.selectedStream.value,
          value_type: value.valueType,
          relative_period: value.relativeTimePeriod,
        });
      }
    };

    const toggleLiveMode = () => {
      searchObj.meta.liveMode = !searchObj.meta.liveMode;
      localStorage.setItem("oo_toggle_auto_run", String(searchObj.meta.liveMode));
    };

    const liveModeDescription = computed(() =>
      t("search.liveModeDescription", {
        action: t("search.liveModeTooltip"),
        scope: t("search.autoRunAppliesTo"),
      }),
    );

    // This method is used in parent component using ref
    const setEditorValue = (value: String) => {
      if (queryEditorRef.value?.setValue) queryEditorRef.value.setValue(value);
    };

    // Apply multiple filter terms independently (replace-or-append per field).
    // Used by parent (Index.vue) for metrics brush selections and error toggle.
    const applyFilters = (terms: string[], skipSearch = false) => {
      if (searchObj.meta.sqlMode) return;
      let current = searchObj.data.editorValue;
      for (const term of terms) {
        current = applyFilterTerm(term, current);
      }
      searchObj.data.editorValue = current;
      if (queryEditorRef.value?.setValue) queryEditorRef.value.setValue(current);
      clearAssistantSet("query");
      // Only trigger search if not explicitly skipped
      if (!skipSearch && store.state.zoConfig?.auto_query_enabled && searchObj.meta.liveMode) {
        emit("searchdata");
      }
    };

    const downloadLogs = () => {
      const hits = searchObj.data.queryResults.hits;
      if (!hits?.length) return;
      const sql = searchObj.data.queryResults.sql;
      let downloaded = false;
      try {
        // Typed SQL's rows export as its result table shows them; whole-span rows export as spans.
        const rows =
          searchObj.meta.searchMode === "spans" && typeof sql === "string" && sql
            ? tracesSqlExportRows(hits, sql, tracesParser.value)
            : null;
        downloaded = downloadFile("traces-data.csv", toCsv(rows ?? hits), "text/csv");
      } catch (e) {
        console.error("Error exporting traces:", e);
      }
      if (!downloaded) {
        toast({ message: t("traces.exportTracesFailed"), variant: "error" });
      }
    };

    const {
      createAlert,
      disabledReason: alertDisabledReason,
      queryNotRun,
    } = useTracesAlertAction();
    // Both prefill from filter text, which typed SQL is not.
    const sqlModeUnavailable = computed(() =>
      searchObj.meta.sqlMode ? t("traces.sqlMode.actionUnavailable") : null,
    );
    const createAlertDisabledReason = computed(
      () => sqlModeUnavailable.value ?? alertDisabledReason.value,
    );
    const createAlertIcon = getAlertSource("traces").icon;
    const createAlertNote = computed(() =>
      queryNotRun.value ? t("search.queryActions.usesUnrunQuery") : null,
    );
    const onCreateAlert = () => {
      if (!createAlertDisabledReason.value) createAlert("matches");
    };

    const redDashboardOpen = ref(false);
    const redDashboardPanels = shallowRef([]);
    const redDashboardNotice = ref(undefined);
    const redDashboardDisabledReason = computed(() =>
      searchObj.data.stream.selectedStream?.value
        ? sqlModeUnavailable.value
        : t("alerts.prefill.sources.traces.noStream"),
    );
    const openRedDashboardDialog = () => {
      const stream = searchObj.data.stream.selectedStream?.value;
      if (!stream) return;
      const view = searchObj.meta.searchMode === "spans" ? "spans" : "traces";
      // Same bucket the RED charts compute for this range.
      const interval = chartInterval(
        searchObj.data.datetime.startTime,
        searchObj.data.datetime.endTime,
      );
      const editorText = searchObj.data.editorValue ?? "";
      redDashboardPanels.value = buildTracesRedPanels({
        streamName: stream,
        filter: withScope(
          resolveTracesFilter(editorText, tracesParser.value, stream),
          activeScopePredicate(searchObj),
        ),
        filterText: editorText,
        view,
        interval,
        rateUnit: t(`traces.metrics.perSecond.${view}`),
      });
      const { unit, count } = tracesBucketNotice(interval.seconds);
      redDashboardNotice.value = t(`traces.redActions.bucketNotice.${unit}`, { count });
      redDashboardOpen.value = true;
    };

    const updateTimezone = () => {
      emit("onChangeTimezone");
    };

    const resetFilters = () => {
      appliedSavedView.value = null;
      resetSqlTexts();
      const sqlResultsShown = searchObj.meta.sqlMode && !!searchObj.data.queryResults?.sql;
      searchObj.meta.sqlMode = false;
      searchObj.meta.scope = "all";
      // A Groups or SQL run's count does not describe the cleared search, so no count shows until a run.
      if (searchObj.data.groupsRequest || sqlResultsShown) {
        searchObj.data.queryResults = {};
        searchObj.searchApplied = false;
      }
      searchObj.meta.groupBy = "";
      searchObj.data.groupsRequest = null;
      searchObj.data.editorValue = "";
      // A programmatic editor write raises no user-edit, so the label is cleared here.
      clearAssistantSet("query");
      searchObj.data.advanceFiltersQuery = "";
      Object.values(searchObj.data.stream.fieldValues).forEach((field) => {
        field.selectedValues = [];
        field.searchKeyword = "";
      });

      // Clear brush selections from metrics dashboard
      searchObj.meta.metricsRangeFilters.clear();

      // Reset sort to defaults
      searchObj.meta.resultGrid.sortBy = "start_time";
      searchObj.meta.resultGrid.sortOrder = "desc";

      // Emit event to notify parent that filters were reset
      emit("filters-reset");

      if (store.state.zoConfig?.auto_query_enabled && searchObj.meta.liveMode) {
        emit("searchdata");
      }
    };

    const onErrorOnlyToggle = (value: boolean) => {
      // Emit event to parent to update filters in Query Editor
      emit("error-only-toggled", value);
    };

    const serviceGraphLayoutOptions = computed(() => {
      if (searchObj.meta.serviceGraphVisualizationType === "graph") {
        return [{ label: t("traces.layoutForce"), value: "force" }];
      }
      return [
        { label: t("traces.layoutHorizontal"), value: "horizontal" },
        { label: t("traces.layoutVertical"), value: "vertical" },
      ];
    });

    const onServiceGraphVisualizationChange = (type: "tree" | "graph") => {
      searchObj.meta.serviceGraphVisualizationType = type;
      localStorage.setItem("serviceGraph_visualizationType", type);
      const newLayout = type === "tree" ? "horizontal" : "force";
      searchObj.meta.serviceGraphLayoutType = newLayout;
      localStorage.setItem("serviceGraph_layoutType", newLayout);
    };

    const onServiceGraphLayoutChange = (type: string) => {
      searchObj.meta.serviceGraphLayoutType = type;
      localStorage.setItem("serviceGraph_layoutType", type);
    };

    const _traceStreamFields = computed(() => searchObj.data.stream.selectedStreamFields ?? []);

    // Group by is chip mode only, so however SQL mode turns on, the Groups view ends.
    watch(
      () => searchObj.meta.sqlMode,
      (on) => {
        if (!on) return;
        searchObj.meta.groupBy = "";
        searchObj.data.groupsRequest = null;
      },
      { flush: "sync" },
    );
    const _traceFieldValues = computed(() => props.fieldValues ?? {});
    const _traceSqlMode = computed(() => !!searchObj.meta.sqlMode);
    // The typewriter keeps typing while hidden, so "Select a stream first" must not start before the stream list could pick one.
    const _traceNoStream = computed(
      () => !searchObj.loadingStream && !searchObj.data.stream.selectedStream?.value,
    );
    const { placeholder: traceEditorPlaceholder } = useQueryPlaceholder(
      _traceStreamFields,
      _traceFieldValues,
      _traceSqlMode,
      _traceNoStream,
      t,
      { excludeMatchAll: true },
    );

    const orgId = useOrgId();
    const savedViewsList = useQuery(() => ({
      ...savedViewsQuery(orgId.value),
      enabled: !!orgId.value,
    }));
    const tracesSavedViews = computed(() =>
      (savedViewsList.data.value ?? []).filter((view) => view.view_type === "traces"),
    );
    const savedViewsLoading = computed(() => savedViewsList.isLoading.value);
    const { favoriteIds, toggleFavorite, removeFavorite, pruneFavorites } =
      useFavoriteSavedViews("traces");
    // Only a successful fetch is the complete list; pruning on error would drop every favourite.
    watch(
      () => savedViewsList.data.value,
      (views) => {
        if (savedViewsList.isSuccess.value && views) {
          pruneFavorites(views.map((view) => view.view_id));
        }
      },
      { immediate: true },
    );
    const appliedSavedView = ref<{ id: string; editorValue: string; streamValue: string } | null>(
      null,
    );
    // Derived from the live state so any later edit, stream switch or reset drops the check.
    const appliedSavedViewId = computed(() => {
      const applied = appliedSavedView.value;
      if (!applied) return null;
      const matches =
        searchObj.data.editorValue === applied.editorValue &&
        searchObj.data.stream.selectedStream?.value === applied.streamValue;
      return matches ? applied.id : null;
    });
    const markSavedViewApplied = (id: string, data: any) => {
      appliedSavedView.value = {
        id,
        editorValue: data?.editorValue ?? "",
        streamValue: data?.stream?.value ?? "",
      };
    };
    const createSavedView = useMutation(() => createSavedViewMutation(orgId.value));
    const updateSavedView = useMutation(() => updateSavedViewMutation(orgId.value));
    const deleteSavedView = useMutation(() => deleteSavedViewMutation(orgId.value));
    const isSavingView = createSavedView.isPending;
    const saveViewDialogOpen = ref(false);
    const newViewName = ref("");
    const { confirm } = useConfirmDialog();

    const buildSavedViewData = () => {
      const { datetime, stream } = searchObj.data;
      const sqlMode = !!searchObj.meta.sqlMode;
      // Only the Spans view uses Scope and Group by; the other views keep them unused.
      const isSpans = searchObj.meta.searchMode === "spans";
      const scope = isSpans && isTracesScope(searchObj.meta.scope) ? searchObj.meta.scope : "all";
      const groupBy = (isSpans && searchObj.meta.groupBy) || "";
      // Released loaders open only version 1, so a view using no v2 field stays version 1.
      const v2Fields =
        sqlMode || scope !== "all" || groupBy ? { version: 2, sqlMode, scope, groupBy } : null;
      return {
        ...(v2Fields ?? { version: 1 }),
        stream: { label: stream.selectedStream.label, value: stream.selectedStream.value },
        editorValue: searchObj.data.editorValue,
        datetime: {
          type: datetime.type,
          relativeTimePeriod: datetime.relativeTimePeriod,
          startTime: datetime.startTime,
          endTime: datetime.endTime,
        },
        searchMode: searchObj.meta.searchMode,
        sortBy: searchObj.meta.resultGrid.sortBy,
        sortOrder: searchObj.meta.resultGrid.sortOrder,
        selectedFields: [...stream.selectedFields],
      };
    };

    const errorDetail = (err) => err?.response?.data?.message ?? err?.message ?? "";

    const openSaveViewDialog = () => {
      newViewName.value = "";
      saveViewDialogOpen.value = true;
    };

    const saveAsNewView = async () => {
      const viewName = newViewName.value.trim();
      if (!viewName) {
        toast({ message: t("logs.searchBar.provideValidViewName"), variant: "warning" });
        return;
      }
      try {
        const viewData = buildSavedViewData();
        const res = await createSavedView.mutateAsync({
          view_name: viewName,
          view_type: "traces",
          data: viewData,
        });
        if (res?.data?.view_id) markSavedViewApplied(res.data.view_id, viewData);
        saveViewDialogOpen.value = false;
        toast({ message: t("search.viewCreatedSuccessfully"), variant: "success" });
      } catch (err) {
        toast({
          message: t("search.errorCreatingSavedViewDetail", { detail: errorDetail(err) }),
          variant: "error",
        });
      }
    };

    const updateSavedViewFromCurrent = async (view) => {
      try {
        const viewData = buildSavedViewData();
        await updateSavedView.mutateAsync({
          viewId: view.view_id,
          view: { view_name: view.view_name, data: viewData },
        });
        markSavedViewApplied(view.view_id, viewData);
        toast({ message: t("search.viewUpdatedSuccessfully"), variant: "success" });
      } catch (err) {
        toast({
          message: t("search.errorUpdatingSavedViewDetail", { detail: errorDetail(err) }),
          variant: "error",
        });
      }
    };

    const savedViewsDropdownOpen = ref(false);
    const moreMenuOpen = ref(false);
    const refreshSavedViews = () => savedViewsList.refetch();
    const onSavedViewsDropdownOpenChange = (open: boolean) => {
      savedViewsDropdownOpen.value = open;
      if (open) refreshSavedViews();
    };
    const requestUpdateSavedView = async (view) => {
      savedViewsDropdownOpen.value = false;
      moreMenuOpen.value = false;
      const confirmed = await confirm({
        title: t("search.overwriteSavedView"),
        messageKeypath: "search.overwriteSavedViewConfirm",
        messageName: view.view_name,
        confirmLabel: t("search.overwriteSavedViewOk"),
        focusCancel: true,
      });
      if (!confirmed) return;
      await updateSavedViewFromCurrent(view);
    };

    const deleteTracesSavedView = async (view) => {
      savedViewsDropdownOpen.value = false;
      moreMenuOpen.value = false;
      const confirmed = await confirm({
        title: t("search.deleteSavedView"),
        messageKeypath: "search.deleteSavedViewConfirm",
        messageName: view.view_name,
        confirmLabel: t("common.delete"),
        focusCancel: true,
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
      try {
        await deleteSavedView.mutateAsync(view.view_id);
        removeFavorite(view.view_id);
        if (appliedSavedView.value?.id === view.view_id) appliedSavedView.value = null;
        toast({ message: t("search.viewDeletedSuccessfully"), variant: "success" });
      } catch (err) {
        toast({
          message: t("search.errorDeletingSavedViewDetail", { detail: errorDetail(err) }),
          variant: "error",
        });
      }
    };

    let applySavedViewSeq = 0;
    const applySavedView = async (view) => {
      const seq = ++applySavedViewSeq;
      try {
        // Uncached on purpose, as in logs: applying must use the server's current copy.
        const res = await savedViewsService.getViewDetail(orgId.value, view.view_id);
        if (seq !== applySavedViewSeq) return;
        markSavedViewApplied(view.view_id, res.data.data);
        emit("apply-saved-view", res.data.data);
      } catch (err) {
        if (seq !== applySavedViewSeq) return;
        toast({ message: t("search.errorWhileApplyingSavedView"), variant: "error" });
      }
    };

    // Responsive toolbar — shared composable tracks available left-section width
    const { toolbarLeftRef, toolbarRightRef, availableLeftWidth } = useToolbarResponsive({
      keepWidthWhenDetached: true,
    });

    // Run and Cancel swap elements, so focus follows the swap instead of dropping to the page.
    const runControlRef = ref<HTMLElement | null>(null);
    watch(
      () => props.isLoading || props.drillDownAnalyzing,
      async () => {
        const control = runControlRef.value;
        if (!control || !control.contains(document.activeElement)) return;
        await nextTick();
        control.querySelector<HTMLElement>("button")?.focus();
      },
      { flush: "pre" },
    );
    const { lgUp } = useBreakpoint();
    // Under this width a laptop's one-row toolbar cuts the view switch, so it wraps as it does below lg.
    const TIGHT_TOOLBAR_PX = 760;
    const mainWidthPx = useMainWidth();
    const narrowPage = useNarrowPage();
    const tightToolbar = computed(
      () => lgUp.value && mainWidthPx.value > 0 && mainWidthPx.value < TIGHT_TOOLBAR_PX,
    );
    const { isPinned, togglePin } = useToolbarPins("traces");

    const isSearchMode = computed(
      () =>
        searchObj.meta.searchMode !== "service-graph" &&
        searchObj.meta.searchMode !== "services-catalog",
    );

    const metricsPinned = computed(() => isSearchMode.value && isPinned("histogram"));
    const sqlModePinned = computed(() => isSearchMode.value && isPinned("sqlMode"));
    const savedViewsPinned = computed(() => isSearchMode.value && isPinned("savedViews"));
    const pinnedGroupWidth = computed(
      () =>
        (metricsPinned.value ? TRACES_TOOLBAR_WIDTHS.metricsPinned : 0) +
        (sqlModePinned.value ? TRACES_TOOLBAR_WIDTHS.sqlModePinned : 0) +
        (savedViewsPinned.value ? TRACES_TOOLBAR_WIDTHS.savedViewsPinned : 0),
    );

    // From Service Graph or the catalog the page first runs the Spans search the analysis reads.
    const drillDownReady = computed(
      () =>
        !searchObj.loadingStream &&
        !!searchObj.data.stream.selectedStream?.value &&
        (!isSearchMode.value ||
          (!searchObj.data.errorMsg?.trim()?.length && !!searchObj.searchApplied)),
    );
    const drillDownSlot = computed(
      () => searchObj.loadingStream || searchObj.data.stream.streamLists.length > 0,
    );
    const drillDownBlockedReason = computed(() => {
      if (searchObj.meta.sqlMode) return t("search.drillDownUnavailableInSqlMode");
      if (!drillDownReady.value) return t("search.drillDownRunTitle");
      return "";
    });
    const activeView = computed(() =>
      props.drillDownActive ? "drilldown" : searchObj.meta.searchMode,
    );
    const serviceGraphAccess = useLockedAffordance("enterprise");
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();

    // OToggleGroup is controlled, so refusing to emit here keeps a locked Service Graph from switching.
    const onSearchModeChange = (value: unknown) => {
      if (value === "service-graph" && !serviceGraphAccess.value.allowed) {
        openUpgradeDialog();
        return;
      }
      if (value === "drilldown") {
        if (!drillDownBlockedReason.value) emit("drill-down");
        return;
      }
      emit("update:searchMode", value);
    };

    const toolbarLayout = computed(() =>
      tracesToolbarLayout({
        available: availableLeftWidth.value,
        serviceGraph: serviceGraphAccess.value.visible,
        drillDown: drillDownSlot.value,
        reset: isSearchMode.value,
        pinnedWidth: pinnedGroupWidth.value,
      }),
    );
    // Below lg the bar wraps and availableLeftWidth reads ~0, so the stage and pinned items need no budget there.
    const toolbarStage = computed(() => (lgUp.value ? toolbarLayout.value.stage : "iconToggle"));
    const shouldHideToolbarButtonText = computed(() => toolbarStage.value !== "full");
    const toolbarToggleIconOnly = computed(
      () => toolbarStage.value === "iconToggle" || toolbarStage.value === "resetInMenu",
    );
    const toolbarMoveResetToMenu = computed(() => toolbarStage.value === "resetInMenu");

    const pinnedFit = computed(() => {
      if (!lgUp.value) {
        return {
          metrics: metricsPinned.value,
          sqlMode: sqlModePinned.value,
          savedViews: savedViewsPinned.value,
        };
      }
      let budget = toolbarLayout.value.pinnedBudget;
      const metrics = metricsPinned.value && budget >= TRACES_TOOLBAR_WIDTHS.metricsPinned;
      if (metrics) budget -= TRACES_TOOLBAR_WIDTHS.metricsPinned;
      const sqlMode = sqlModePinned.value && budget >= TRACES_TOOLBAR_WIDTHS.sqlModePinned;
      if (sqlMode) budget -= TRACES_TOOLBAR_WIDTHS.sqlModePinned;
      return {
        metrics,
        sqlMode,
        savedViews: savedViewsPinned.value && budget >= TRACES_TOOLBAR_WIDTHS.savedViewsPinned,
      };
    });
    const showPinnedMetrics = computed(() => pinnedFit.value.metrics);
    const showPinnedSqlMode = computed(() => pinnedFit.value.sqlMode);
    const showPinnedSavedViews = computed(() => pinnedFit.value.savedViews);

    return {
      t,
      router,
      store,
      searchObj,
      queryEditorRef,
      nlpMode,
      isAiEnabled,
      toTracesFilter,
      onQueryEditorFocus,
      onQueryEditorBlur,
      queryEditorBoxRef,
      recentFocusRef,
      recentDrawerRef,
      recentFocusOpen,
      recentFilterSection,
      pickRecentFilterRow,
      onFilterBuilderFocus,
      showRunQueryPending,
      recentQueries,
      valuesWindow,
      recentExamples,
      onRecentEditorEdit,
      assistantGlyph,
      dismissRecentFocus,
      onRecentEditorKeydown,
      openRecentSearches,
      applyRecentExample,
      focusEditor,
      emit,
      updateQueryValue,
      updateDateTime,
      cancelPendingDateRun,
      downloadLogs,
      createAlertDisabledReason,
      createAlertNote,
      createAlertIcon,
      onCreateAlert,
      redDashboardOpen,
      redDashboardPanels,
      redDashboardNotice,
      redDashboardDisabledReason,
      openRedDashboardDialog,
      setEditorValue,
      offerSqlBack,
      autoCompleteKeywords,
      effectiveKeywords,
      resolveFieldValues,
      filterBuilderOn,
      toggleFilterBuilder,
      showFilterBuilder,
      filterBuilderToggleRight,
      openAiFromBuilder,
      filterBuilderFields,
      filterBuilderRef,
      activateFilterBuilder,
      loadFilterBuilderValues,
      onFilterBuilderQuery,
      effectiveSuggestions,
      updateTimezone,
      dateTimeRef,
      resetFilters,
      onErrorOnlyToggle,
      tracesShareURL,
      shareReason,
      config,
      applyFilters,
      serviceGraphLayoutOptions,
      onServiceGraphVisualizationChange,
      onServiceGraphLayoutChange,
      toggleLiveMode,
      liveModeDescription,
      traceEditorPlaceholder,
      toolbarLeftRef,
      toolbarRightRef,
      runControlRef,
      shouldHideToolbarButtonText,
      toolbarToggleIconOnly,
      toolbarMoveResetToMenu,
      drillDownSlot,
      drillDownBlockedReason,
      activeView,
      isSearchMode,
      tightToolbar,
      narrowPage,
      isPinned,
      togglePin,
      showPinnedMetrics,
      showPinnedSqlMode,
      sqlSwitchKey,
      showPinnedSavedViews,
      setSqlMode,
      insertSqlCondition,
      setSqlFieldValues,
      tracesSavedViews,
      isSavingView,
      saveViewDialogOpen,
      newViewName,
      openSaveViewDialog,
      saveAsNewView,
      deleteTracesSavedView,
      applySavedView,
      savedViewsLoading,
      favoriteIds,
      toggleFavorite,
      appliedSavedViewId,
      savedViewsDropdownOpen,
      onSavedViewsDropdownOpenChange,
      refreshSavedViews,
      moreMenuOpen,
      requestUpdateSavedView,
      serviceGraphAccess,
      onSearchModeChange,
    };
  },
  computed: {
    addSearchTerm() {
      return this.searchObj.data.stream.addToFilter;
    },
    removeFieldTerm() {
      return this.searchObj.data.stream.removeFilterField;
    },
  },
  watch: {
    addSearchTerm() {
      if (this.searchObj.data.stream.addToFilter === "") return;
      const mode = this.searchObj.data.stream.addToFilterMode;
      this.searchObj.data.stream.addToFilterMode = "replace";
      if (this.searchObj.meta.sqlMode) {
        const term = this.searchObj.data.stream.addToFilter;
        this.searchObj.data.stream.addToFilter = "";
        this.insertSqlCondition(term);
        return;
      }
      const newValue = applyFilterTerm(
        this.searchObj.data.stream.addToFilter,
        this.searchObj.data.editorValue,
        mode,
      );
      this.searchObj.data.editorValue = newValue;
      this.searchObj.data.stream.addToFilter = "";
      if (this.queryEditorRef?.setValue) this.queryEditorRef.setValue(newValue);
      if (this.store.state.zoConfig.auto_query_enabled && this.searchObj.meta.liveMode) {
        this.searchData("auto");
      }
    },
    removeFieldTerm(fieldName: string) {
      if (!fieldName) return;
      if (this.searchObj.meta.sqlMode) {
        this.searchObj.data.stream.removeFilterField = "";
        this.setSqlFieldValues(fieldName, [], false);
        return;
      }
      const newValue = removeFieldCondition(this.searchObj.data.editorValue, fieldName);
      this.searchObj.data.editorValue = newValue;
      this.searchObj.data.stream.removeFilterField = "";
      if (this.queryEditorRef?.setValue) this.queryEditorRef.setValue(newValue);
      if (this.store.state.zoConfig.auto_query_enabled && this.searchObj.meta.liveMode) {
        this.searchData("auto");
      }
    },
    filters() {},
  },
});
</script>
