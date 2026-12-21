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
  <div class="logs-search-bar-component" id="searchBarComponent">
    <div
      class="solid border-border-default lg:h-toolbar-row m-0! flex w-full items-center! overflow-hidden border-b p-1.5! max-md:flex-wrap max-md:gap-y-1 max-md:overflow-visible"
    >
      <div
        ref="toolbarLeftRef"
        class="flex min-w-0 flex-1 flex-nowrap items-center gap-2 max-md:w-full max-md:flex-none"
      >
        <!-- Collapsible region — clips its overflow so the More button (a
             shrink-0 sibling below) always stays visible. Pinned items hide via
             the pinBudget computation before they would clip. `flex-initial`
             (not `flex-1`) keeps this sized to its content so the More button
             sits right after the pinned items instead of being pushed to the
             far right; it still shrinks + clips when content overflows. -->
        <div
          class="-my-1 flex min-w-0 flex-initial flex-nowrap items-center gap-2 overflow-hidden py-1"
        >
          <!-- View Mode: Dropdown when very narrow, Toggle Group otherwise -->
          <ODropdown v-if="toolbarToggleAsDropdown" side="bottom" align="start">
            <template #trigger>
              <OButton
                data-test="logs-view-mode-dropdown-btn"
                size="sm-toolbar"
                variant="outline"
                icon-right="arrow-drop-down"
                :aria-label="currentToggleOption.label"
              >
                <OIcon :name="currentToggleOption.icon" size="sm" class="shrink-0" />
                <OTooltip
                  v-if="toolbarToggleDropdownIconOnly"
                  :content="currentToggleOption.label"
                />
                <template v-else>{{ currentToggleOption.label }}</template>
              </OButton>
            </template>
            <ODropdownItem
              v-for="opt in toggleViewOptions"
              :key="opt.value"
              :data-test="`logs-view-mode-${opt.value}-item`"
              :disabled="opt.disabled"
              @select="onLogsVisualizeToggleUpdate(opt.value)"
            >
              <template #icon-left><OIcon :name="opt.icon" size="sm" /></template>
              {{ opt.label }}
            </ODropdownItem>
          </ODropdown>

          <OToggleGroup
            v-else
            :model-value="searchObj.meta.logsVisualizeToggle"
            @update:model-value="onLogsVisualizeToggleUpdate($event)"
          >
            <OToggleGroupItem
              data-test="logs-logs-toggle"
              :aria-label="t('common.search')"
              value="logs"
              size="toolbar"
              :tooltip="toolbarToggleIconOnly ? t('common.search') : undefined"
            >
              <template #icon-left>
                <OIcon name="search" size="sm" class="shrink-0" />
              </template>
              <span v-if="!toolbarToggleIconOnly">{{ t("common.search") }}</span>
            </OToggleGroupItem>

            <OToggleGroupItem
              v-if="store.state.zoConfig.timechart_enabled"
              data-test="logs-visualize-toggle"
              :aria-label="t('search.visualize')"
              focusable-unavailable
              :disabled="!!visualizeReason"
              :tooltip="
                visualizeReason ?? (toolbarToggleIconOnly ? t('search.visualize') : undefined)
              "
              value="visualize"
              size="toolbar"
            >
              <template #icon-left>
                <OIcon name="timeline" size="sm" class="shrink-0" />
              </template>
              <span v-if="!toolbarToggleIconOnly">{{ t("search.visualize") }}</span>
            </OToggleGroupItem>

            <OToggleGroupItem
              data-test="logs-build-toggle"
              :aria-label="t('search.buildQuery')"
              value="build"
              size="toolbar"
              :tooltip="toolbarToggleIconOnly ? t('search.buildQuery') : undefined"
            >
              <template #icon-left>
                <OIcon name="show-chart" size="sm" class="shrink-0" />
              </template>
              <span v-if="!toolbarToggleIconOnly">{{ t("search.buildQuery") }}</span>
            </OToggleGroupItem>

            <OToggleGroupItem
              data-test="logs-drilldown-toggle"
              :aria-label="t('search.drillDown')"
              :disabled="searchObj.meta.sqlMode"
              :tooltip="
                searchObj.meta.sqlMode
                  ? t('search.drillDownUnavailableInSqlMode')
                  : toolbarToggleIconOnly
                    ? t('search.drillDown')
                    : undefined
              "
              value="drilldown"
              size="toolbar"
            >
              <template #icon-left>
                <OIcon name="query-stats" size="sm" class="shrink-0" />
              </template>
              <span v-if="!toolbarToggleIconOnly">{{ t("search.drillDown") }}</span>
            </OToggleGroupItem>

            <OToggleGroupItem
              v-if="patternsAccess.visible"
              data-test="logs-patterns-toggle"
              :aria-label="t('search.showPatternsLabel')"
              value="patterns"
              size="toolbar"
              focusable-unavailable
              :disabled="isNonLogsStream || noStreamsInOrg"
              :tooltip="
                noDataReason ??
                (isNonLogsStream
                  ? t('search.patternsLogsOnly')
                  : toolbarToggleIconOnly
                    ? t('search.showPatternsLabel')
                    : undefined)
              "
            >
              <template #icon-left>
                <OIcon name="layers" size="sm" class="shrink-0" />
              </template>
              <span v-if="!toolbarToggleIconOnly">{{ t("search.showPatternsLabel") }}</span>
              <template v-if="!patternsAccess.allowed" #icon-right>
                <OIcon name="lock" size="xs" class="lock-chip shrink-0" />
              </template>
            </OToggleGroupItem>
          </OToggleGroup>
          <!-- reset filters button — moves into More menu at very narrow widths -->
          <OButton
            v-if="!toolbarMoveResetToMenu"
            data-test="logs-search-bar-reset-filters-btn"
            :size="shouldHideToolbarButtonText ? 'icon-toolbar' : 'sm-toolbar'"
            variant="outline"
            @click="resetFilters"
          >
            <OIcon name="restart-alt" size="sm" />
            <span v-if="!shouldHideToolbarButtonText">{{ t("common.reset") }}</span>
            <OTooltip :content="t('search.resetFilters')" />
          </OButton>

          <!-- ── Pinned toolbar controls ──────────────────────────────────
             Items pinned out of the More menu render here in fixed order.
             They collapse back into the menu on narrow widths (see
             showPinned*/pin* computeds). -->

          <!-- Histogram (pinned by default — see useToolbarPins) -->
          <OButton
            v-if="showPinnedHistogram"
            as="div"
            data-test="logs-search-bar-histogram-btn"
            size="sm-toolbar"
            variant="outline"
            @click="searchObj.meta.showHistogram = !searchObj.meta.showHistogram"
          >
            <OSwitch
              v-model="searchObj.meta.showHistogram"
              :aria-label="t('search.showHistogramLabel')"
              :size="toolbarToggleIconOnly ? 'sm' : 'md'"
              @click.stop
            />
            <OIcon name="bar-chart" :size="toolbarToggleIconOnly ? 'xs' : 'sm'" class="shrink-0" />
            <OTooltip
              :content="
                searchObj.meta.showHistogram
                  ? t('search.hideHistogram')
                  : t('search.showHistogramLabel')
              "
              shortcut-id="logsToggleHistogram"
            />
          </OButton>

          <!-- SQL Mode (pinned) -->
          <OButton
            v-if="showPinnedSqlMode"
            as="div"
            data-test="logs-search-bar-sql-mode-pinned-btn"
            size="sm-toolbar"
            variant="outline"
            @click="setSqlMode(!searchObj.meta.sqlMode)"
          >
            <OSwitch
              :model-value="searchObj.meta.sqlMode"
              :aria-label="t('search.sqlModeLabel')"
              :disabled="isSqlModeDisabled"
              :size="toolbarToggleIconOnly ? 'sm' : 'md'"
              @click.stop="setSqlMode(!searchObj.meta.sqlMode)"
            />
            <SqlIcon class="size-4 shrink-0" />
            <OTooltip :content="t('search.sqlModeLabel')" />
          </OButton>

          <!-- Quick Mode (pinned) -->
          <OButton
            v-if="showPinnedQuickMode"
            as="div"
            data-test="logs-search-bar-quick-mode-pinned-btn"
            size="sm-toolbar"
            variant="outline"
            @click="handleQuickMode"
          >
            <OSwitch
              :model-value="searchObj.meta.quickMode"
              :aria-label="t('search.quickModeLabel')"
              :size="toolbarToggleIconOnly ? 'sm' : 'md'"
              @click.stop="handleQuickMode"
            />
            <!-- The switch gets its own tooltip; the button-level one stays closed while the switch is hovered. -->
            <OTooltip :content="t('search.quickModeLabel')" :side-offset="2" />
            <OIcon name="bolt" :size="toolbarToggleIconOnly ? 'xs' : 'sm'" class="shrink-0" />
            <OTooltip :content="t('search.quickModeLabel')" />
          </OButton>

          <!-- Saved Views (pinned) — button group styled to match the function
             selector for visual consistency: open-list dropdown trigger + create. -->
          <OButtonGroup
            v-if="showPinnedSavedViews"
            data-test="logs-search-bar-saved-views-pinned"
            class="border-button-outline-border border p-0"
          >
            <!-- A real dropdown, not a modal: one click to open, one click to
               apply. The heavyweight list dialog stays reachable via Manage. -->
            <ODropdown
              :open="savedViewsDropdownOpen"
              side="bottom"
              align="start"
              @update:open="onSavedViewsDropdownOpenChange"
            >
              <template #trigger>
                <OButton
                  data-test="logs-search-bar-saved-views-pinned-list-btn"
                  variant="ghost"
                  size="sm-toolbar"
                  class="h-8!"
                >
                  <OIcon name="saved-search" size="sm" />
                  <OIcon name="arrow-drop-down" size="sm" />
                  <OTooltip :content="t('search.listSavedViews')" :side-offset="2" />
                </OButton>
              </template>
              <SavedViewsMenu
                :views="searchObj.data.savedViews"
                :favorite-ids="favoriteViews"
                :applied-view-id="appliedSavedViewId"
                :loading="!!searchObj.loadingSavedView"
                :save-reason="saveViewReason"
                :save-note="saveViewNote"
                create-shortcut-id="logsSaveView"
                data-test-prefix="logs-search-bar-saved-views-menu"
                @apply="applySavedView"
                @update="requestUpdateSavedView"
                @toggle-favorite="handleFavoriteSavedView"
                @create="fnSavedView"
                @delete="handleDeleteSavedView"
              />
            </ODropdown>
            <OSeparator vertical />
            <OButton
              data-test="logs-search-bar-saved-views-pinned-create-btn"
              :aria-label="t('search.createSavedView')"
              variant="ghost"
              size="icon-panel"
              class="size-8!"
              :disabled="!!saveViewReason"
              focusable-unavailable
              @click="fnSavedView"
            >
              <OIcon name="save" size="sm" />
              <OTooltip :content="saveViewReason || t('search.createSavedView')" :side-offset="6" />
              <template #unavailable-reason>{{ saveViewReason }}</template>
            </OButton>
          </OButtonGroup>

          <!-- Syntax Guide (pinned) — icon+label, becomes icon-only at narrow widths -->
          <SyntaxGuide
            v-if="showPinnedSyntaxGuide"
            :sqlmode="searchObj.meta.sqlMode"
            :toolbar="true"
            :label="pinSyntaxGuideIconOnly ? '' : t('search.syntaxGuideLabel')"
            data-test="logs-search-bar-syntax-guide-pinned-btn"
          />
        </div>
        <!-- this is the button group responsible for showing all the utilities -->
        <ODropdown
          class="flex-shrink-0"
          side="bottom"
          align="start"
          :open="utilitiesMenuOpen"
          @update:open="onUtilitiesMenuOpenChange"
        >
          <template #trigger>
            <OButton
              data-test="logs-search-bar-utilities-menu-btn"
              class="max-md:ms-auto"
              icon-left="more-horiz"
              variant="outline"
              size="sm-toolbar"
            >
              {{ t("search.menuMore") }}
            </OButton>
          </template>

          <!-- SET ONCE — view controls that persist across sessions -->
          <ODropdownGroup :label="t('search.menuGroupSetOnce')">
            <!-- SQL Mode — toggles the same flag used for SQL auto-detection -->
            <ODropdownItem
              data-test="logs-search-bar-menu-sql-mode-toggle-btn"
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
                    :model-value="searchObj.meta.sqlMode"
                    :disabled="isSqlModeDisabled"
                    size="md"
                    data-test="logs-search-bar-sql-mode-toggle"
                    @click.stop="setSqlMode(!searchObj.meta.sqlMode)"
                  />
                  <OButton
                    data-test="logs-search-bar-menu-pin-sql-mode-btn"
                    variant="ghost-neutral"
                    size="icon-sm"
                    :title="
                      isPinned('sqlMode') ? t('search.unpinFromToolbar') : t('search.pinToToolbar')
                    "
                    @click.stop="togglePin('sqlMode')"
                  >
                    <OIcon :name="isPinned('sqlMode') ? 'keep' : 'keep-outline'" size="sm" />
                  </OButton>
                </span>
              </template>
            </ODropdownItem>

            <!-- Reset filters (shown here only when toolbar is too narrow for inline button) -->
            <ODropdownItem
              v-if="toolbarMoveResetToMenu"
              data-test="logs-search-bar-menu-reset-btn"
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

            <!-- Histogram — pinned copy renders on the toolbar -->
            <ODropdownItem
              data-test="logs-search-bar-menu-histogram-btn"
              @select.prevent="searchObj.meta.showHistogram = !searchObj.meta.showHistogram"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon name="bar-chart" size="sm" />
                </span>
              </template>
              {{ t("search.showHistogramLabel") }}
              <template #icon-right>
                <span class="ms-auto flex items-center gap-1">
                  <OSwitch
                    v-model="searchObj.meta.showHistogram"
                    size="md"
                    data-test="logs-search-bar-show-histogram-toggle-btn"
                    @click.stop
                  />
                  <OButton
                    data-test="logs-search-bar-menu-pin-histogram-btn"
                    variant="ghost-neutral"
                    size="icon-sm"
                    :title="
                      isPinned('histogram')
                        ? t('search.unpinFromToolbar')
                        : t('search.pinToToolbar')
                    "
                    @click.stop="togglePin('histogram')"
                  >
                    <OIcon :name="isPinned('histogram') ? 'keep' : 'keep-outline'" size="sm" />
                  </OButton>
                </span>
              </template>
            </ODropdownItem>

            <!-- Quick Mode — always in the More menu -->
            <ODropdownItem
              data-test="logs-search-bar-menu-quick-mode-toggle-btn"
              @select.prevent="handleQuickMode"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon name="bolt" size="sm" />
                </span>
              </template>
              {{ t("search.quickModeLabel") }}
              <template #icon-right>
                <span class="ms-auto flex items-center gap-1">
                  <OSwitch
                    :model-value="searchObj.meta.quickMode"
                    size="md"
                    data-test="logs-search-bar-quick-mode-switch"
                    @click.stop="handleQuickMode"
                  />
                  <OButton
                    data-test="logs-search-bar-menu-pin-quick-mode-btn"
                    variant="ghost-neutral"
                    size="icon-sm"
                    :title="
                      isPinned('quickMode')
                        ? t('search.unpinFromToolbar')
                        : t('search.pinToToolbar')
                    "
                    @click.stop="togglePin('quickMode')"
                  >
                    <OIcon :name="isPinned('quickMode') ? 'keep' : 'keep-outline'" size="sm" />
                  </OButton>
                </span>
              </template>
            </ODropdownItem>

            <!-- Function Editor -->
            <ODropdownItem
              data-test="logs-search-bar-menu-transform-editor-toggle-btn"
              @select.prevent="
                searchObj.meta.showTransformEditor = !searchObj.meta.showTransformEditor
              "
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary text-compact text-accent inline-flex h-7 w-7 shrink-0 items-center justify-center font-mono font-bold italic"
                  >fx</span
                >
              </template>
              {{ t("search.functionEditorLabel") }}
              <template #icon-right>
                <span class="ms-auto flex items-center gap-1">
                  <OSwitch
                    data-test="logs-search-bar-show-query-toggle-btn"
                    v-model="searchObj.meta.showTransformEditor"
                    size="md"
                    @click.stop
                  />
                  <OButton
                    data-test="logs-search-bar-menu-pin-function-editor-btn"
                    variant="ghost-neutral"
                    size="icon-sm"
                    :title="
                      isPinned('functionEditor')
                        ? t('search.unpinFromToolbar')
                        : t('search.pinToToolbar')
                    "
                    @click.stop="togglePin('functionEditor')"
                  >
                    <OIcon :name="isPinned('functionEditor') ? 'keep' : 'keep-outline'" size="sm" />
                  </OButton>
                </span>
              </template>
            </ODropdownItem>
          </ODropdownGroup>

          <ODropdownSeparator />

          <!-- SAVED VIEWS -->
          <SavedViewsSubmenu
            :views="searchObj.data.savedViews"
            :favorite-ids="favoriteViews"
            :applied-view-id="appliedSavedViewId"
            :loading="!!searchObj.loadingSavedView"
            :save-reason="saveViewReason"
            :save-note="saveViewNote"
            create-shortcut-id="logsSaveView"
            data-test-prefix="logs-search-bar-menu-saved-views"
            trigger-test-id="logs-search-bar-menu-list-saved-views-btn"
            create-test-id="logs-search-bar-menu-create-saved-view-btn"
            @apply="applySavedView"
            @update="requestUpdateSavedView"
            @toggle-favorite="handleFavoriteSavedView"
            @create="fnSavedView"
            @delete="handleDeleteSavedView"
          >
            <template #actions>
              <OButton
                data-test="logs-search-bar-menu-pin-saved-views-btn"
                variant="ghost-neutral"
                size="icon-sm"
                :title="
                  isPinned('savedViews') ? t('search.unpinFromToolbar') : t('search.pinToToolbar')
                "
                @click.stop="togglePin('savedViews')"
              >
                <OIcon :name="isPinned('savedViews') ? 'keep' : 'keep-outline'" size="sm" />
              </OButton>
            </template>
          </SavedViewsSubmenu>

          <!-- SYNTAX GUIDE -->
          <div
            class="rounded-default hover:bg-dropdown-item-hover-bg has-[[data-state=open]]:bg-dropdown-item-hover-bg has-[[data-cy=syntax-guide-button]:focus-visible]:bg-dropdown-item-hover-bg has-[[data-cy=syntax-guide-button]:focus-visible]:ring-focus-ring-accent flex w-full items-center pe-3 transition-colors duration-(--duration-control) ease-(--ease-control) ring-inset has-[[data-cy=syntax-guide-button]:focus-visible]:ring-2"
            data-test="logs-search-bar-menu-syntax-guide-row"
          >
            <SyntaxGuide
              :sqlmode="searchObj.meta.sqlMode"
              :menuItem="true"
              ref="syntaxGuideRef"
              data-test="logs-search-bar-syntax-guide-btn"
            />
            <OButton
              data-test="logs-search-bar-menu-pin-syntax-guide-btn"
              variant="ghost-neutral"
              size="icon-sm"
              class="ms-auto"
              :title="
                isPinned('syntaxGuide') ? t('search.unpinFromToolbar') : t('search.pinToToolbar')
              "
              @click.stop="togglePin('syntaxGuide')"
            >
              <OIcon :name="isPinned('syntaxGuide') ? 'keep' : 'keep-outline'" size="sm" />
            </OButton>
          </div>
        </ODropdown>
      </div>

      <div
        ref="toolbarRightRef"
        class="flex flex-shrink-0 items-center gap-2 max-md:w-full max-md:justify-end"
      >
        <OPageHeaderStatus />
        <template v-if="searchObj.meta.showTransformEditor && !shouldMoveShareToMenu">
          <FunctionSelector
            :function-options="functionOptions"
            :hide-toggle="true"
            @select:function="populateFunctionImplementation"
            @save:function="fnSavedFunctionDialog"
          />
        </template>
        <ODropdown
          side="bottom"
          align="start"
          @update:open="
            (open) => {
              if (!open) showDownloadSubmenu = false;
            }
          "
          @close-auto-focus="keepFocusInExplainDialog"
        >
          <template #trigger>
            <OButton
              data-test="logs-search-bar-more-options-btn"
              class="download-logs-btn hover:bg-interactive-hover-bg! order-4"
              variant="outline"
              size="icon-md"
            >
              <OIcon name="menu" size="sm" />
              <OTooltip max-width="7rem" :content="t('search.moreActions')" />
            </OButton>
          </template>

          <!-- Share Link -->
          <div
            v-if="shouldMoveShareToMenu"
            class="p-2"
            data-test="logs-search-bar-menu-share-link-btn"
          >
            <ShareButton
              :url="shareURL"
              variant="outline"
              size="sm-action"
              :show-label="true"
              :disabled="!!shareReason"
              :tooltip="shareReason || undefined"
              class="w-full"
            />
          </div>

          <ODropdownSeparator v-if="shouldMoveShareToMenu" />

          <!-- HISTORY -->
          <ODropdownGroup :label="t('search.menuGroupHistory')">
            <ODropdownItem
              data-test="search-history-item-btn"
              shortcut-id="logsSearchHistory"
              @select="showSearchHistoryfn"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon name="history" size="sm" />
                </span>
              </template>
              {{ t("search.searchHistory") }}
            </ODropdownItem>
          </ODropdownGroup>

          <ODropdownSeparator />

          <!-- DOWNLOADS -->
          <ODropdownGroup :label="t('search.menuGroupDownloads')">
            <!-- Download results — nested sub-dropdown (hover to open) -->
            <ODropdownSub
              v-if="!isDownloadDisabled"
              v-model:open="showDownloadSubmenu"
              data-test="search-download-submenu-trigger"
              :text-value="t('search.downloadTable')"
              :description="downloadNote"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon size="sm" name="download" />
                </span>
              </template>
              <template #trigger>{{ t("search.downloadTable") }}</template>
              <template #icon-right><OIcon size="sm" name="chevron-right" /></template>
              <ODropdownItem
                data-test="search-download-csv-btn"
                icon-left="grid-on"
                :disabled="isDownloadDisabled"
                @select="downloadLogs(searchObj.data.queryResults.hits, 'csv')"
                >{{ t("search.downloadCSV") }}</ODropdownItem
              >
              <ODropdownItem
                data-test="search-download-json-btn"
                icon-left="data-object"
                :disabled="isDownloadDisabled"
                @select="downloadLogs(searchObj.data.queryResults.hits, 'json')"
                >{{ t("search.downloadJSON") }}</ODropdownItem
              >
            </ODropdownSub>

            <ODropdownItem
              v-else
              data-test="search-download-submenu-trigger"
              disabled
              focusable-unavailable
              :description="downloadReason"
              :text-value="t('search.downloadTable')"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon size="sm" name="download" />
                </span>
              </template>
              {{ t("search.downloadTable") }}
              <template #icon-right
                ><OIcon size="sm" name="chevron-right" class="text-text-secondary"
              /></template>
            </ODropdownItem>

            <ODropdownItem
              data-test="logs-search-bar-download-custom-range-btn"
              :disabled="isDownloadDisabled || !!customRangeReason"
              focusable-unavailable
              :description="customRangeReason || downloadReason || customRangeNote"
              @select="toggleCustomDownloadDialog"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <img
                    :src="customRangeIcon"
                    :alt="t('logs.searchBar.customRangeAlt')"
                    class="h-4 w-4"
                  />
                </span>
              </template>
              {{ t("search.customRange") }}
            </ODropdownItem>
          </ODropdownGroup>

          <ODropdownSeparator />

          <ODropdownGroup
            v-if="scheduledSearchAccess.visible"
            :label="t('search.menuGroupSchedule')"
          >
            <template v-if="!scheduledSearchAccess.allowed" #label-action>
              <OIcon
                name="lock"
                size="xs"
                class="lock-chip"
                data-test="search-scheduler-locked-icon"
              />
            </template>

            <ODropdownItem
              data-test="search-scheduler-create-new-btn"
              :disabled="scheduledSearchAccess.allowed && !!scheduleJobReason"
              focusable-unavailable
              :description="
                scheduledSearchAccess.allowed ? scheduleJobReason || scheduleJobNote : undefined
              "
              @select="scheduledSearchAccess.allowed ? createScheduleJob() : openUpgradeDialog()"
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <img
                    :src="createScheduledSearchIcon"
                    :alt="t('logs.searchBar.createScheduledSearchAlt')"
                    class="h-4 w-4"
                  />
                </span>
              </template>
              <span data-test="search-scheduler-create-new-label">
                {{ t("search.createScheduledSearch") }}
              </span>
            </ODropdownItem>

            <ODropdownItem
              data-test="search-scheduler-list-btn"
              @select="
                scheduledSearchAccess.allowed ? routeToSearchSchedule() : openUpgradeDialog()
              "
            >
              <template #icon-left>
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <img
                    :src="listScheduledSearchIcon"
                    :alt="t('logs.searchBar.listScheduledSearchAlt')"
                    class="h-4 w-4"
                  />
                </span>
              </template>
              <span data-test="search-scheduler-list-label">
                {{ t("search.listScheduledSearch") }}
              </span>
            </ODropdownItem>
          </ODropdownGroup>

          <ODropdownSeparator v-if="scheduledSearchAccess.visible" />

          <!-- Alert creation is shared platform machinery: this page contributes
               its search state through a pure adapter and CreateAlertAction owns
               the label, confirm dialog, and hand-off. Not enterprise-gated —
               alerts exist in OSS, unlike scheduled search above. -->
          <ODropdownGroup :label="t('search.menuGroupAlerts')">
            <CreateAlertAction
              variant="menu-item"
              :source="createAlertSource"
              :build="buildAlertPrefill"
              :disabled-reason="createAlertDisabledReason"
              :note="createAlertNote"
              data-test="logs-create-alert-btn"
            >
              <!-- Same icon badge every other item in this menu uses, so the
                   label column lines up. -->
              <template #icon-left="{ icon }">
                <span
                  class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                >
                  <OIcon :name="icon" size="sm" />
                </span>
              </template>
            </CreateAlertAction>
          </ODropdownGroup>

          <template
            v-if="
              config.isEnterprise == 'true' &&
              config.isCloud == 'false' &&
              store.state.zoConfig.search_inspector_enabled
            "
          >
            <ODropdownSeparator />
            <ODropdownGroup :label="t('search.menuGroupInspect')">
              <ODropdownItem data-test="search-inspect-btn" @select="openSearchInspectDialog">
                <template #icon-left>
                  <span
                    class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                  >
                    <OIcon name="troubleshoot" size="sm" />
                  </span>
                </template>
                <span data-test="search-inspect-label">{{ t("search.searchInspect") }}</span>
              </ODropdownItem>
            </ODropdownGroup>
          </template>

          <template v-if="searchObj.meta.sqlMode">
            <ODropdownSeparator />
            <ODropdownGroup :label="t('search.menuGroupExplain')">
              <ODropdownItem
                data-test="logs-search-bar-explain-query-menu-btn"
                :disabled="
                  !searchObj.data.query ||
                  searchObj.data.query.trim() === '' ||
                  isExplainQuery(searchObj.data.query)
                "
                @select="openExplainDialog"
              >
                <template #icon-left>
                  <span
                    class="rounded-default bg-section-header-bg text-text-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center"
                  >
                    <OIcon name="lightbulb" size="sm" />
                  </span>
                </template>
                {{ t("search.explainQuery") }}
              </ODropdownItem>
            </ODropdownGroup>
          </template>
        </ODropdown>
        <ShareButton
          v-if="!shouldMoveShareToMenu"
          data-test="logs-search-bar-share-link-btn"
          :url="shareURL"
          variant="outline"
          size="icon-md"
          :disabled="!!shareReason"
          :tooltip="shareReason || undefined"
          class="order-3"
        />
        <!-- Function Editor (pinned) — sits to the left of the date picker -->
        <OButton
          v-if="showPinnedFunctionEditor"
          as="div"
          data-test="logs-search-bar-function-editor-pinned-btn"
          size="sm-toolbar"
          variant="outline"
          class="order-1"
          @click="searchObj.meta.showTransformEditor = !searchObj.meta.showTransformEditor"
        >
          <OSwitch
            v-model="searchObj.meta.showTransformEditor"
            :aria-label="t('search.functionEditorLabel')"
            size="md"
            @click.stop
          />
          <span class="text-accent shrink-0 font-mono text-sm font-bold italic">fx</span>
          <OTooltip :content="t('search.functionEditorLabel')" />
        </OButton>

        <div class="order-1 max-md:me-auto">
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
            :queryRangeRestrictionMsg="searchObj.data.datetime.queryRangeRestrictionMsg"
            :queryRangeRestrictionInHour="searchObj.data.datetime.queryRangeRestrictionInHour"
            @on:date-change="updateDateTime"
            @on:timezone-change="updateTimezone"
            :disable="disable || noStreamsInOrg"
            class="h-8.5!"
          />
          <OTooltip v-if="noDataReason" :content="noDataReason" />
        </div>

        <div class="search-time order-2">
          <div class="flex gap-2">
            <OTooltip
              v-if="
                config.isEnterprise == 'true' &&
                store.state.zoConfig.super_cluster_enabled &&
                superClusterLocked
              "
              :content="superClusterLockedReason"
            >
              <span class="inline-flex">
                <OButton
                  variant="outline"
                  size="sm"
                  class="region-dropdown-btn px-1"
                  disabled
                  data-test="logs-search-bar-region-btn"
                >
                  <template #icon-left>
                    <OIcon
                      name="lock"
                      class="lock-chip"
                      size="sm"
                      data-test="logs-search-bar-region-lock"
                    />
                  </template>
                  {{ t("search.region") }}
                </OButton>
              </span>
            </OTooltip>
            <OButtonGroup
              class="border-card-glass-border border p-0"
              v-else-if="
                config.isEnterprise == 'true' &&
                Object.keys(store.state.regionInfo).length > 0 &&
                store.state.zoConfig.super_cluster_enabled
              "
            >
              <ODropdown side="bottom" align="start" data-test="logs-search-bar-region-btn">
                <template #trigger>
                  <OButton
                    variant="outline"
                    size="sm"
                    class="region-dropdown-btn px-1"
                    :title="t('search.regionTitle')"
                  >
                    {{ t("search.region") }}
                    <OIcon name="arrow-drop-down" size="sm" class="ms-1" />
                  </OButton>
                </template>
                <div class="min-w-60 p-2" data-test="logs-search-bar-region-menu">
                  <OInput
                    clearable
                    class="indexlist-search-input mx-2 mt-2 mb-1.5!"
                    v-model="regionFilter"
                    :label="t('search.regionFilterMsg')"
                  />
                  <OTree
                    class="col-sm-6 mx-2 mb-2 w-full"
                    :nodes="store.state.regionInfo"
                    node-key="label"
                    :filter="regionFilter"
                    :filter-method="regionFilterMethod"
                    tick-strategy="leaf"
                    v-model:ticked="searchObj.meta.clusters"
                  />
                </div>
              </ODropdown>
            </OButtonGroup>
            <RecentSearchesButton
              class="me-1 size-[2.125rem]!"
              data-test="logs-search-bar-recent-searches-btn"
              @view-all="openRecentSearches"
            />
            <div
              v-if="
                searchObj.meta.logsVisualizeToggle === 'visualize' ||
                searchObj.meta.logsVisualizeToggle === 'build'
              "
            >
              <div
                v-if="config.isEnterprise == 'true'"
                class="flex items-center [&_button:focus-visible]:z-1"
              >
                <OButton
                  v-if="visualizeSearchRequestTraceIds.length > 0"
                  data-test="logs-search-bar-visualize-cancel-btn"
                  :title="t('search.cancel')"
                  variant="ghost"
                  size="sm-toolbar"
                  class="bg-cancel-query-bg! text-cancel-query-foreground! rounded-s-default! min-w-[5.875rem] rounded-e-none! [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                  @click="cancelVisualizeQueries"
                  >{{ t("search.cancel") }}</OButton
                >
                <OButton
                  v-else
                  data-test="logs-search-bar-visualize-refresh-btn"
                  :data-run-pending="panelRunPending ? 'true' : undefined"
                  :aria-label="panelRunPending ? t('search.runQueryPendingLabel') : undefined"
                  :variant="panelRunPending ? 'pending' : 'ghost'"
                  :title="t('search.runQuery')"
                  :disabled="buildRunBlocked"
                  size="sm-toolbar"
                  class="rounded-s-default! h-[2.125rem]! w-[5.875rem]! rounded-e-none! p-0 px-1! text-center leading-4! font-medium! break-words whitespace-normal [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                  :class="
                    panelRunPending
                      ? 'border-e-button-pending-hover-bg!'
                      : [
                          runButtonTone,
                          'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                        ]
                  "
                  @click="handleRunQueryFn()"
                >
                  {{ t("search.runQuery") }}
                </OButton>
                <OSeparator v-if="!visualizeRunPending" class="h-8.5! w-px" vertical />
                <ODropdown align="end" side="bottom">
                  <template #trigger>
                    <OButton
                      :variant="visualizeRunPending ? 'pending' : 'ghost'"
                      size="icon-toolbar"
                      :aria-label="t('search.refreshCacheAndRunQuery')"
                      data-test="logs-search-bar-refresh-cache-dropdown-trigger"
                      :class="[
                        config.isEnterprise == 'true' && visualizeSearchRequestTraceIds.length
                          ? 'bg-cancel-query-bg! text-cancel-query-foreground!'
                          : visualizeRunPending
                            ? 'border-s-0'
                            : [
                                runButtonTone,
                                'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                              ],
                        'rounded-e-default! rounded-s-none!',
                      ]"
                    >
                      <OIcon name="arrow-drop-down" size="sm" />
                    </OButton>
                  </template>
                  <ODropdownItem
                    data-test="logs-search-bar-refresh-btn"
                    data-cy="search-bar-visuzlie-hard-refresh-button"
                    :disabled="
                      buildRunBlocked ||
                      (config.isEnterprise === 'true' && !!visualizeSearchRequestTraceIds.length)
                    "
                    @select="handleRunQueryFn(true)"
                  >
                    <template #icon-left><OIcon name="refresh" size="sm" /></template>
                    {{ t("search.refreshCacheAndRunQuery") }}
                  </ODropdownItem>
                </ODropdown>
              </div>
              <div v-else class="flex items-center [&_button:focus-visible]:z-1">
                <!-- Cancel button when query is running -->
                <OButton
                  v-if="visualizeSearchRequestTraceIds.length > 0 && config.isEnterprise == 'true'"
                  data-test="logs-search-bar-visualize-cancel-btn"
                  variant="ghost"
                  :title="t('search.cancel')"
                  size="sm-toolbar"
                  class="bg-cancel-query-bg! text-cancel-query-foreground! rounded-s-default! min-w-[5.875rem] rounded-e-none! [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                  @click="cancelVisualizeQueries"
                  >{{ t("search.cancel") }}</OButton
                >
                <!-- Main action button -->
                <OButton
                  v-else
                  data-test="logs-search-bar-visualize-refresh-btn"
                  :data-run-pending="panelRunPending ? 'true' : undefined"
                  :aria-label="panelRunPending ? t('search.runQueryPendingLabel') : undefined"
                  :variant="panelRunPending ? 'pending' : 'ghost'"
                  :title="t('search.runQuery')"
                  :disabled="buildRunBlocked || disable"
                  size="sm-toolbar"
                  class="rounded-s-default! h-[2.125rem]! w-[5.875rem]! rounded-e-none! p-0 px-1! text-center leading-4! font-medium! break-words whitespace-normal [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                  :class="
                    panelRunPending
                      ? 'border-e-button-pending-hover-bg!'
                      : [
                          runButtonTone,
                          'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                        ]
                  "
                  @click="handleRunQueryFn()"
                >
                  {{ t("search.runQuery") }}
                </OButton>
                <OSeparator v-if="!visualizeRunPending" class="h-8.5! w-px" vertical />
                <ODropdown align="end" side="bottom">
                  <template #trigger>
                    <OButton
                      :variant="visualizeRunPending ? 'pending' : 'ghost'"
                      size="icon-toolbar"
                      :aria-label="t('search.refreshCacheAndRunQuery')"
                      data-test="logs-search-bar-refresh-cache-dropdown-trigger"
                      :class="[
                        config.isEnterprise == 'true' && visualizeSearchRequestTraceIds.length
                          ? 'bg-cancel-query-bg! text-cancel-query-foreground!'
                          : visualizeRunPending
                            ? 'border-s-0'
                            : [
                                runButtonTone,
                                'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                              ],
                        'rounded-e-default! rounded-s-none!',
                      ]"
                    >
                      <OIcon name="arrow-drop-down" size="sm" />
                    </OButton>
                  </template>
                  <ODropdownItem
                    data-test="logs-search-bar-refresh-btn"
                    data-cy="search-bar-visuzlie-hard-refresh-button"
                    :disabled="
                      buildRunBlocked ||
                      (config.isEnterprise === 'true' && !!visualizeSearchRequestTraceIds.length)
                    "
                    @select="handleRunQueryFn(true)"
                  >
                    <template #icon-left><OIcon name="refresh" size="sm" /></template>
                    {{ t("search.refreshCacheAndRunQuery") }}
                  </ODropdownItem>
                </ODropdown>
              </div>
            </div>
            <div v-else class="flex items-center [&_button:focus-visible]:z-1">
              <!-- Lift the focused half so its offset outline paints over the joined twin. -->
              <!-- Cancel button for patterns tab -->
              <OButton
                v-if="searchObj.meta.logsVisualizeToggle === 'patterns' && patternsState.loading"
                data-test="logs-search-bar-patterns-cancel-btn"
                variant="ghost"
                :title="t('search.cancel')"
                size="sm-toolbar"
                class="bg-cancel-query-bg! text-cancel-query-foreground! rounded-default min-w-[5.875rem] [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                @click="autoRun.engine.cancelGeneration(null, { cause: 'user' })"
                >{{ t("search.cancel") }}</OButton
              >
              <OButton
                v-else-if="isGridInFlight"
                data-test="logs-search-bar-refresh-btn"
                data-cy="search-bar-refresh-button"
                variant="primary"
                :title="t('search.cancel')"
                size="sm-toolbar"
                class="bg-cancel-query-bg! text-cancel-query-foreground! rounded-s-default! min-w-[5.875rem] rounded-e-none! [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                @click="cancelRun"
                >{{ t("search.cancel") }}</OButton
              >
              <OButton
                v-else
                data-test="logs-search-bar-refresh-btn"
                data-cy="search-bar-refresh-button"
                :data-run-pending="showRunQueryPending ? 'true' : undefined"
                :aria-label="showRunQueryPending ? t('search.runQueryPendingLabel') : undefined"
                :variant="showRunQueryPending ? 'pending' : 'primary'"
                :title="t('search.runQuery')"
                size="sm-toolbar"
                class="rounded-s-default! relative min-w-[5.875rem] rounded-e-none! [transition:box-shadow_0.3s_ease,opacity_0.2s_ease]"
                :class="[
                  showRunQueryPending || noStreamsInOrg
                    ? ''
                    : [
                        runButtonTone,
                        'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                      ],
                  showRunQueryPending ? 'border-e-button-pending-hover-bg!' : '',
                ]"
                @click="handleRunQueryFn()"
                :loading="searchObj.loading || searchObj.loadingHistogram"
                :disabled="
                  searchObj.loading == true ||
                  searchObj.loadingHistogram == true ||
                  patternsState.loading ||
                  noStreamsInOrg
                "
                :focusable-unavailable="noStreamsInOrg"
              >
                <template #unavailable-reason>{{ noDataReason }}</template>
                <OTooltip
                  v-if="runQueryTooltip"
                  :content="runQueryTooltip"
                  :side="noDataReasonDetail ? 'bottom' : 'top'"
                >
                  <template v-if="noDataReasonDetail" #content>
                    <span class="block">{{ runQueryTooltip }}</span>
                    <span class="block">{{ noDataReasonDetail }}</span>
                  </template>
                </OTooltip>
                <OIcon
                  v-if="searchObj.meta.liveMode && store.state.zoConfig.auto_query_enabled"
                  name="autorenew"
                  size="xs"
                  class="me-1"
                />
                {{ t("search.runQuery") }}
              </OButton>
              <OSeparator
                v-if="!showRunQueryPending || isRunQueryCancelShown"
                class="h-8.5! w-px"
                vertical
              />
              <ODropdown align="end" side="bottom">
                <template #trigger>
                  <OButton
                    :variant="
                      showRunQueryPending && !isRunQueryCancelShown
                        ? 'pending'
                        : noStreamsInOrg
                          ? 'primary'
                          : 'ghost'
                    "
                    size="icon-toolbar"
                    :aria-label="t('search.refreshCacheAndRunQuery')"
                    :disabled="noStreamsInOrg"
                    data-test="logs-search-bar-refresh-cache-dropdown-trigger"
                    :class="[
                      isRunQueryCancelShown
                        ? 'bg-cancel-query-bg! text-cancel-query-foreground!'
                        : !showRunQueryPending && !noStreamsInOrg
                          ? [
                              runButtonTone,
                              'hover:shadow-button-primary/70 hover:opacity-90 hover:shadow-md',
                            ]
                          : showRunQueryPending
                            ? 'border-s-0'
                            : '',
                      'rounded-e-default! rounded-s-none!',
                    ]"
                  >
                    <OIcon name="arrow-drop-down" size="sm" />
                  </OButton>
                </template>
                <ODropdownItem
                  data-test="logs-search-bar-refresh-btn"
                  data-cy="search-bar-refresh-button"
                  :disabled="searchObj.loading == true || searchObj.loadingHistogram == true"
                  @select="handleRunQueryFn(true)"
                >
                  <template #icon-left><OIcon name="refresh" size="sm" /></template>
                  {{ t("search.refreshCacheAndRunQuery") }}
                </ODropdownItem>
                <ODropdownSeparator v-if="store.state.zoConfig.auto_query_enabled" />
                <ODropdownItem
                  v-if="store.state.zoConfig.auto_query_enabled"
                  data-test="logs-search-bar-live-mode-toggle-btn"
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
              <!-- Compact Auto Refresh Button -->
              <AutoRefreshInterval
                class="ms-2"
                v-model="searchObj.meta.refreshInterval"
                :trigger="true"
                :is-compact="true"
                :min-refresh-interval="store.state?.zoConfig?.min_auto_refresh_interval ?? 0"
                @update:model-value="onRefreshIntervalUpdate"
                @trigger="$emit('onAutoIntervalTrigger')"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
    <!-- pe-1.5 mirrors the editor's ms-1.5 so the editor area sits at 10px on
         the right (4px wrapper + 6px), aligning with the results panel below.
         data-fullscreen is a stable test hook exposing the fullscreen state
         (the styling itself is driven by the inline `isFocused` class binding).
         Expanded state carries no border/radius/shadow of its own: the editor
         fills the area it is given, and the panel chrome around it already
         supplies the frame — a second curved, shadowed edge on top of it just
         reads as a stray card. -->
    <div
      ref="editorContainerRef"
      class="query-editor-container relative flex w-full overflow-visible"
      :class="{ 'bg-surface-base! overflow-hidden!': isFocused }"
      :data-fullscreen="isFocused ? 'true' : 'false'"
      :style="editorFullscreenStyle"
    >
      <!-- Expand / collapse button — always top-right of the full editor area -->
      <OButton
        :icon-left="isFocused ? 'fullscreen-exit' : 'fullscreen'"
        data-test="logs-query-editor-full_screen-btn"
        variant="ghost"
        size="icon-toolbar"
        @click="toggleEditorFullscreen"
        class="rounded-default border-card-glass-border! absolute! top-0.75 right-1 z-51 h-7.5! min-h-7.5! w-7.5! min-w-7.5! border!"
      >
        <OTooltip :content="isFocused ? t('search.collapse') : t('search.expand')" />
      </OButton>
      <div class="flex h-full w-full min-w-0 flex-col">
        <OSplitter
          class="h-full!"
          v-model="searchObj.config.fnSplitterModel"
          :limits="searchObj.config.fnSplitterLimit"
          :horizontal="false"
          :separator="!!searchObj.data.transformType"
          separator-class="w-px! bg-card-glass-border"
        >
          <template #before>
            <div
              ref="queryEditorBoxRef"
              class="relative flex h-full flex-col overflow-hidden"
              @keydown.capture="onRecentEditorKeydown"
              @pointerdown.capture="noteEditorPointer"
              :class="{
                'rounded-r-none border-e-0': searchObj.data.transformType,
                'fn-editor-open': showFunctionEditor,
              }"
            >
              <OButton
                v-if="
                  !searchObj.meta.sqlMode &&
                  !searchObj.meta.nlpMode &&
                  searchObj.meta.logsVisualizeToggle === 'logs'
                "
                :icon-left="filterBuilderOn ? 'code' : 'filter-list'"
                data-test="logs-search-bar-filter-builder-toggle"
                :aria-pressed="filterBuilderOn"
                variant="ghost"
                size="icon-toolbar"
                @click="toggleFilterBuilder"
                class="rounded-default border-card-glass-border! absolute! top-0.75 z-51 h-7.5! min-h-7.5! w-7.5! min-w-7.5! border!"
                :style="{ right: filterBuilderToggleRight }"
              >
                <OTooltip
                  :content="
                    filterBuilderOn ? t('filterBar.queryTooltip') : t('filterBar.builderTooltip')
                  "
                />
              </OButton>
              <CorrelationPlaceNote
                v-if="relatedNote"
                class="absolute! top-1.5 z-51 max-w-3/5!"
                :style="{ right: relatedNoteRight }"
                :scope="relatedNote.scope"
                :semantic-groups="relatedNote.groups"
              />
              <div
                v-if="showFilterBuilder"
                class="h-full overflow-y-auto py-0.75 ps-1.5"
                :class="aiButtonShown ? 'pe-26.5' : 'pe-18'"
                @pointerdown.self.prevent="activateFilterBuilder"
              >
                <SqlFilterBuilder
                  ref="filterBuilderRef"
                  :query="searchObj.data.query"
                  :fields="filterBuilderFields"
                  :load-values="loadFilterBuilderValues"
                  :fields-loading="searchObj.loadingStream"
                  :free-text="streamsSearchFullText"
                  :extra-suggestions="recentFilterSection"
                  :max-rows="isFocused ? 0 : 3"
                  data-test="logs-search-bar-filter-builder"
                  @update:query="onFilterBuilderQuery"
                  @submit="handleRunQueryFn()"
                  @enter-commit="onFilterBuilderEnterCommit"
                  @exit="toggleFilterBuilder"
                  @focus="onFilterBuilderFocus"
                  @extra-select="pickRecentFilterRow"
                />
              </div>
              <OButton
                v-if="showFilterBuilder && aiButtonShown"
                data-test="logs-search-bar-filter-builder-ai-btn"
                variant="ai-subtle"
                size="icon-toolbar"
                :disabled="!searchObj.data.stream.selectedStream.length"
                @click="openAiFromBuilder"
                :aria-label="t('search.aiModeIconAlt')"
                class="rounded-default absolute! top-0.75 z-51 h-7.5! min-h-7.5! w-7.5! min-w-7.5!"
                :style="{ right: aiButtonRight }"
              >
                <AssistantSpark :size="16" :muted="!searchObj.data.stream.selectedStream.length" />
                <span
                  v-if="!aiAccess.allowed"
                  aria-hidden="true"
                  class="bg-surface-overlay border-surface-base absolute -top-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-full border shadow-sm"
                >
                  <OIcon name="lock" size="xs" class="text-icon-locked size-2.5!" />
                </span>
                <OTooltip
                  v-if="aiAccess.allowed"
                  :content="
                    searchObj.data.stream.selectedStream.length
                      ? t('nlMode.toggle')
                      : t('search.selectStreamForAI')
                  "
                />
              </OButton>
              <!-- Unified Query Editor (with built-in AI bar) -->
              <UnifiedQueryEditor
                v-if="router.currentRoute.value.name === 'logs'"
                v-show="!showFilterBuilder"
                ref="queryEditorRef"
                :query="searchObj.data.query"
                :keywords="effectiveKeywords"
                :suggestions="effectiveSuggestions"
                :field-value-resolver="resolveFieldValues"
                :recent-queries="recentQueries"
                :full-text-search="streamsSearchFullText"
                :values-time-range="valuesWindow"
                :debounce-time="100"
                :nlp-mode="searchObj.meta.nlpMode"
                :has-expand-button="!showFunctionEditor"
                :show-ai-icon="config.isEnterprise == 'true' && store.state.zoConfig.ai_enabled"
                :disable-ai="!searchObj.data.stream.selectedStream.length || isSqlModeDisabled"
                :disable-ai-reason="
                  !searchObj.data.stream.selectedStream.length
                    ? t('search.selectStreamForAI')
                    : t('search.nlpModeDisabledForVisualization')
                "
                :ai-placeholder="aiQueryPlaceholder || t('search.askAIPlaceholder')"
                data-test="logs-search-bar-query-editor"
                data-test-prefix="logs-search-bar"
                text-preview
                :free-text-decorations="
                  searchObj.meta.sqlMode ? null : searchObj.data.freeTextDecorations
                "
                :filter-mode="!searchObj.meta.sqlMode"
                editor-height="100%"
                :style="editorWidthToggleFunction"
                language="sql"
                :readOnly="
                  searchObj.meta.logsVisualizeToggle === 'build' &&
                  searchObj.meta.buildModeQueryEditorDisabled
                "
                @update:query="updateQueryValue"
                @user-edit="onEditorUserEdit"
                @update:nlp-mode="(val) => (searchObj.meta.nlpMode = val)"
                @run-query="handleRunQueryFn"
                @keydown="handleKeyDown"
                @focus="onQueryEditorFocus"
                @blur="handleQueryEditorBlur"
              />
              <RecentSearchesFocusDropdown
                ref="recentFocusRef"
                v-model:open="recentFocusOpen"
                source="logs"
                :anchor="queryEditorBoxRef"
                :examples="recentExamples"
                @run="(entry, when) => restoreRecent(entry, when, true)"
                @load="(entry, when) => restoreRecent(entry, when, false)"
                @view-all="openRecentSearches"
                @example="applyRecentExample"
                @dismiss="dismissRecentFocus"
              />
              <!-- Query editor placeholder overlay — shown when editor is empty and unfocused -->
              <div
                v-if="showEditorPlaceholder"
                data-test="logs-search-bar-query-placeholder"
                class="query-editor-placeholder-overlay pointer-events-none absolute top-0 right-0 bottom-0 left-0 z-1 flex items-start [padding:0.1875rem_0.5rem_0_2.15rem] select-none"
              >
                <span class="query-editor-placeholder-typewriter">{{ editorPlaceholder }}</span>
              </div>
            </div>
          </template>
          <template #after>
            <div
              data-test="logs-vrl-function-editor"
              v-if="searchObj.data.transformType"
              class="h-full w-full"
            >
              <template v-if="showFunctionEditor">
                <div class="relative h-full w-full">
                  <div class="relative h-full">
                    <!-- Unified Query Editor (with built-in AI bar) -->
                    <UnifiedQueryEditor
                      v-if="router.currentRoute.value.name === 'logs'"
                      data-test="logs-vrl-function-editor"
                      ref="fnEditorRef"
                      :languages="['vrl']"
                      :default-language="'vrl'"
                      :query="searchObj.data.tempFunctionContent"
                      :nlp-mode="vrlEditorNlpMode"
                      :hide-nl-toggle="false"
                      :has-expand-button="true"
                      :disable-ai="isVrlEditorDisabled"
                      :disable-ai-reason="
                        isVrlEditorDisabled ? t('search.vrlOnlyForTableWarning') : ''
                      "
                      :ai-placeholder="t('search.askAIFunctionPlaceholder')"
                      :ai-tooltip="t('search.enterFunctionPrompt')"
                      :read-only="isVrlEditorDisabled"
                      editor-height="100%"
                      @update:query="searchObj.data.tempFunctionContent = $event"
                      @update:nlp-mode="(val) => (vrlEditorNlpMode = val)"
                      @keydown="handleKeyDown"
                      @focus="searchObj.meta.functionEditorPlaceholderFlag = false"
                      @blur="searchObj.meta.functionEditorPlaceholderFlag = true"
                    />
                    <div
                      v-if="
                        !searchObj.data.tempFunctionContent &&
                        searchObj.meta.functionEditorPlaceholderFlag &&
                        !isVrlEditorDisabled
                      "
                      class="query-editor-placeholder-overlay pointer-events-none absolute top-0 right-0 bottom-0 left-0 z-1 flex items-start [padding:0.1875rem_0.5rem_0_2.15rem] select-none"
                    >
                      <span class="query-editor-placeholder-typewriter">{{ vrlPlaceholder }}</span>
                    </div>
                    <!-- VRL disabled warning for non-table charts -->
                    <div
                      v-if="isVrlEditorDisabled"
                      class="absolute bottom-0 mt-3 flex w-full items-center bg-black/10 dark:bg-[rgba(255,255,255,0.1)]"
                      data-test="vrl-editor-disabled-warning"
                    >
                      <OIcon name="warning" size="md" class="mx-2" />
                      <span class="text-status-error-text p-2 font-semibold">{{
                        t("search.vrlOnlyForTableWarning")
                      }}</span>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </template>
        </OSplitter>
      </div>
    </div>

    <RecentSearchesDrawer ref="recentDrawerRef" source="logs" @restore="restoreRecent" />
    <ODialog
      data-test="search-bar-confirm-dialog"
      ref="confirmDialog"
      v-model:open="confirmDialogVisible"
      size="xs"
      :title="t('common.confirm')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('confirmDialog.ok')"
      @click:secondary="cancelConfirmDialog"
      @click:primary="confirmDialogOK"
    >
      <p>{{ confirmMessage }}</p>
    </ODialog>

    <ODialog
      data-test="search-bar-confirm-saved-view-dialog"
      ref="confirmSavedViewDialog"
      v-model:open="confirmSavedViewDialogVisible"
      size="xs"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('confirmDialog.ok')"
      @click:secondary="cancelConfirmDialog"
      @click:primary="confirmDialogOK"
    >
      <p>{{ confirmMessageSavedView }}</p>
    </ODialog>
    <ODialog
      data-test="search-bar-custom-download-dialog"
      v-model:open="customDownloadDialog"
      size="md"
      :title="t('search.customDownloadTitle')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('search.btnDownload')"
      @click:secondary="customDownloadDialog = false"
      @click:primary="downloadRangeData"
    >
      <div class="flex flex-col gap-y-2">
        <p>{{ t("search.customDownloadMessage") }}</p>
        <OInput
          type="number"
          data-test="custom-download-initial-number-input"
          v-model="downloadCustomInitialNumber"
          :label="t('search.initialNumber')"
          min="1"
        />
        <OSelect
          data-test="custom-download-range-select"
          v-model="downloadCustomRange"
          :options="downloadCustomRangeOptions"
          :label="t('search.range')"
          class="py-2"
        />
        <div>
          <div class="text-compact text-input-label-text pe-2 leading-tight font-medium">
            {{ t("search.fileType") }}
          </div>
          <OButtonGroup
            data-test="custom-download-file-type-button-group"
            class="file-type-button-group mt-1"
          >
            <OButton
              v-for="option in downloadCustomFileTypeOptions"
              :key="option.value"
              :data-test="`custom-download-file-type-${option.value}-btn`"
              :active="downloadCustomFileType === option.value"
              variant="outline"
              size="sm"
              @click="downloadCustomFileType = option.value"
              >{{ option.label }}</OButton
            >
          </OButtonGroup>
        </div>
      </div>
    </ODialog>
    <ODialog
      data-test="search-bar-store-state-saved-view-dialog"
      v-model:open="store.state.savedViewDialog"
      size="md"
      form-id="saved-view-form"
      :title="t('search.savedViewsLabel')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('common.save')"
      @click:secondary="store.state.savedViewDialog = false"
    >
      <OForm
        id="saved-view-form"
        ref="savedViewFormRef"
        :schema="savedViewSchema"
        :default-values="savedViewDefaults"
        @submit="handleSavedView"
      >
        <div v-if="isSavedViewAction == 'create'">
          <OFormInput
            name="savedViewName"
            data-test="add-alert-name-input"
            :label="t('search.savedViewName')"
            required
          />
        </div>
        <div v-else>
          <OFormSelect
            name="savedViewSelectedName"
            data-test="saved-view-name-select"
            :options="searchObj.data.savedViews"
            label-key="view_name"
            value-key="view_id"
            :label="t('search.savedViewName')"
            class="py-2"
            required
          />
        </div>
      </OForm>
    </ODialog>
    <ODialog
      data-test="search-bar-store-state-saved-function-dialog"
      v-model:open="store.state.savedFunctionDialog"
      size="md"
      form-id="saved-function-form"
      :title="t('search.functionPlaceholder')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('confirmDialog.ok')"
      @click:secondary="
        store.state.savedFunctionDialog = false;
        functionUpdateConfirm = false;
      "
      @update:open="
        (open) => {
          if (!open) functionUpdateConfirm = false;
        }
      "
    >
      <OForm id="saved-function-form" :form="savedFunctionForm">
        <!-- Form-owned create/update mode (OFormToggleGroup binds it to the
             `isSavedFunctionAction` field so the schema's superRefine branches
             on it). The v-if reads `savedFunctionMode`, a mirror of that field. -->
        <OFormToggleGroup
          name="isSavedFunctionAction"
          data-test="saved-function-action-toggle"
          :disabled="functionOptions.length == 0"
          class="mb-3"
        >
          <OToggleGroupItem value="update" size="sm">{{ t("common.update") }}</OToggleGroupItem>
          <OToggleGroupItem value="create" size="sm">{{ t("common.create") }}</OToggleGroupItem>
        </OFormToggleGroup>
        <div v-if="savedFunctionMode == 'create'">
          <OFormInput
            name="savedFunctionName"
            data-test="saved-function-name-input"
            :label="t('search.saveFunctionName')"
            required
          />
        </div>
        <div v-else>
          <OFormSelect
            name="savedFunctionSelectedName"
            data-test="saved-function-name-select"
            :options="functionOptions"
            label-key="name"
            value-key="name"
            :label="t('search.saveFunctionName')"
            :placeholder="t('search.selectFunctionNamePlaceholder')"
            class="py-2"
            required
          />
        </div>
      </OForm>
    </ODialog>

    <!-- Function update confirmation dialog -->
    <ConfirmDialog
      data-test="search-bar-function-update-confirm-dialog"
      :title="t('search.confirmFunctionUpdateTitle')"
      :message="t('search.confirmFunctionUpdateMsg', { name: functionToUpdateName })"
      v-model="functionUpdateConfirm"
      @update:ok="executeFunctionUpdate"
      @update:cancel="functionUpdateConfirm = false"
    />
    <ODialog
      data-test="search-bar-search-scheduler-job-dialog"
      v-model:open="searchSchedulerJob"
      size="md"
      :title="t('search.scheduleSearchJob')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('confirmDialog.ok')"
      @click:secondary="
        searchSchedulerJob = false;
        searchObj.meta.showSearchScheduler = false;
      "
      @click:primary="addJobScheduler"
    >
      <div>
        <div class="mb-1 text-left">
          {{ t("search.noOfRecords") }}:
          <OButton
            variant="ghost"
            size="icon-chip"
            icon-left="info-outline"
            class="ms-1 align-middle"
            :aria-label="t('search.noOfRecordsTooltip')"
            data-test="search-scheduler-records-info"
          >
            <OTooltip side="right" align="center" max-width="18.75rem">
              <template #content>
                <span class="text-sm">{{ t("search.noOfRecordsTooltip") }}</span>
              </template>
            </OTooltip>
          </OButton>
        </div>
        <OInput
          type="number"
          data-test="search-scheuduler-max-number-of-records-input"
          v-model="searchObj.meta.jobRecords"
          min="100"
        />
      </div>
      <div class="text-left">
        {{ t("search.maxEventsScheduleJob") }}
      </div>
      <div class="mapping-warning-msg mt-3 text-left opacity-80">
        <OIcon name="warning" size="sm" class="text-status-error-text me-2" />
        <span>{{ t("search.histogramDisabledScheduleJob") }}</span>
      </div>
    </ODialog>

    <!-- Search Inspect Dialog -->
    <ODialog
      data-test="search-bar-search-inspect-dialog"
      v-model:open="searchInspectDialog"
      size="sm"
      :title="t('search.searchInspect')"
      :secondary-button-label="t('confirmDialog.cancel')"
      :primary-button-label="t('confirmDialog.ok')"
      :primary-button-disabled="!searchInspectTraceId.trim()"
      @click:secondary="searchInspectDialog = false"
      @click:primary="navigateToSearchInspect"
    >
      <div class="mb-1 text-left">{{ t("search.traceIdLabel") }}</div>
      <OInput
        v-model="searchInspectTraceId"
        :placeholder="t('search.enterTraceIdPlaceholder')"
        autofocus
        data-test="search-inspect-trace-id-input"
      />
    </ODialog>

    <ConfirmDialog
      :title="t('search.changeQueryModeTitle')"
      :message="t('search.changeQueryModeConfirm')"
      @update:ok="confirmBuildModeChangeOk"
      @update:cancel="confirmBuildModeChange = false"
      v-model="confirmBuildModeChange"
    />
    <ConfirmDialog
      :title="t('search.deleteSavedView')"
      message-keypath="search.deleteSavedViewConfirm"
      :message-name="deleteViewName"
      ok-variant="destructive"
      @update:ok="confirmDeleteSavedViews"
      @update:cancel="confirmDelete = false"
      v-model="confirmDelete"
    />
    <ConfirmDialog
      :title="t('search.overwriteSavedView')"
      message-keypath="search.overwriteSavedViewConfirm"
      :message-name="overwriteViewName"
      :ok-label="t('search.overwriteSavedViewOk')"
      focus-cancel
      @update:ok="confirmOverwriteSavedView"
      @update:cancel="cancelOverwriteSavedView"
      v-model="confirmOverwrite"
    />
    <!-- Query Plan Dialog -->
    <!-- Mounts closed on first Explain, then opens: its open watcher sends the plan request. -->
    <QueryPlanDialog
      v-if="queryPlanMounted"
      ref="queryPlanDialogRef"
      :model-value="showExplainDialog && !!queryPlanDialogRef"
      :searchObj="searchObj"
      @update:model-value="showExplainDialog = $event"
    />
  </div>
</template>

<script lang="ts">
// @ts-nocheck
import { saveFunctionMutation } from "@/services/jstransform.queries";
import {
  createSavedViewMutation,
  updateSavedViewMutation,
  deleteSavedViewMutation,
} from "@/services/saved_views.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import {
  defineComponent,
  ref,
  onMounted,
  nextTick,
  watch,
  toRaw,
  onActivated,
  onUnmounted,
  onDeactivated,
  defineAsyncComponent,
  onBeforeUnmount,
  inject,
  toRef,
  computed,
} from "vue";
import { useI18nTyped, raw, type I18nText } from "@/types/i18n";
import { accessDeniedMessage, accessReason, viewDenial } from "@/composables/useAccessStore";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import useBreakpoint from "@/composables/useBreakpoint";
import DateTime from "@/components/DateTime.vue";
import ShareButton from "@/components/common/ShareButton.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageHeaderStatus from "@/lib/core/PageHeader/OPageHeaderStatus.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import RecentSearchesButton from "@/components/queryHistory/RecentSearchesButton.vue";
import RecentSearchesDrawer from "@/components/queryHistory/RecentSearchesDrawer.vue";
import RecentSearchesFocusDropdown from "@/components/queryHistory/RecentSearchesFocusDropdown.vue";
import {
  useRecentSearches,
  useRecentSearchesList,
} from "@/composables/queryHistory/useRecentSearches";
import { useRecentFilterSuggestions } from "@/composables/queryHistory/useRecentFilterSuggestions";
import { useLogsHistoryRecorder } from "@/composables/queryHistory/useLogsHistoryRecorder";
import {
  recentQueryList,
  recentsOpenAfterEdit,
  routeEditorKeyToRecents,
  type RestoreTime,
} from "@/utils/queryHistory/recentSearches";
import { openRecentOnItsPage } from "@/utils/queryHistory/routes";
import {
  isUntouchedLogsQuery,
  logsExampleQueries,
  logsRouteQuery,
  requestLogsReapply,
} from "@/utils/queryHistory/logs";
import type { HistoryStatus, QueryHistoryEntry } from "@/services/query_history";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import useLogs from "@/composables/useLogs";
import { useToolbarResponsive } from "@/composables/useToolbarResponsive";
import { useToolbarPins } from "@/composables/useToolbarPins";
import useStreams from "@/composables/useStreams";
import SyntaxGuide from "./SyntaxGuide.vue";
import searchService from "@/services/search";

import analytics from "@/services/product_analytics";
import config from "@/aws-exports";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
// Unified QueryEditor for main query editor (with built-in AI bar)
const UnifiedQueryEditor = defineAsyncComponent(() => import("@/components/QueryEditor.vue"));
const RECENT_SEARCHES_LAYERS =
  '[data-test="recent-searches-popover"], [data-test="recent-searches-drawer"]';
const EDITOR_POINTER_FOCUS_MS = 1000;

import AutoRefreshInterval from "@/components/AutoRefreshInterval.vue";
import SqlFilterBuilder from "@/components/filterBar/SqlFilterBuilder.vue";
import CorrelationPlaceNote from "@/plugins/correlation/CorrelationPlaceNote.vue";
import { relatedLogsNote, relatedNoteFor } from "@/plugins/correlation/correlationHeader";
import { useFilterBuilderPreference } from "@/components/filterBar/useFilterBuilderPreference";
import { useFilterBarGrowth } from "@/components/filterBar/useFilterBarGrowth";
import { toFilterFields } from "@/utils/query/filterBar";
import { getConsumableRelativeTime } from "@/utils/date";
import useSqlSuggestions from "@/composables/useSuggestions";
import { pageValuesSetting, pageValuesWindow } from "@/composables/fieldValueStore";
import {
  mergeDeep,
  b64DecodeUnicode,
  getImageURL,
  useLocalInterestingFields,
  timestampToTimezoneDate,
  b64EncodeUnicode,
  b64DecodeUnicodeSafe,
  buildDateTimeObject,
} from "@/utils/zincutils";

import savedviewsService from "@/services/saved_views";

import ConfirmDialog from "@/components/ConfirmDialog.vue";
import useDashboardPanelData, {
  getPanelDataForPageKey,
} from "@/composables/dashboard/useDashboardPanel";
import useCancelQuery from "@/composables/dashboard/useCancelQuery";
import { useTypewriterPlaceholder } from "@/components/ai-assistant/welcome/useTypewriterPlaceholder";
import { useQueryPlaceholder } from "@/components/logs/useQueryPlaceholder";
import FunctionSelector from "./FunctionSelector.vue";
import useSearchWebSocket from "@/composables/useSearchWebSocket";
import useNotifications from "@/composables/useNotifications";
import histogram_svg from "../../assets/images/common/histogram_image.svg";
import { allSelectionFieldsHaveAlias } from "@/utils/query/visualizationUtils";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { isExplainQuery } from "@/utils/query/sqlUtils";
import {
  applyDownloadRange,
  downloadRangeWindow,
  partialDownloadReason,
  sqlLimitOf,
} from "@/utils/logs/downloadRange";
import { isSchemaBackedField } from "@/utils/logs/interestingFields";
import {
  appendConjunct,
  looksLikeSqlStatement,
  staysSqlStatement,
} from "@/utils/query/freeTextFilter";
import { buildFilterContext, isFilterHeld } from "@/composables/useLogs/freeTextSearch";
import { useFreeTextPreview } from "@/composables/useLogs/useFreeTextPreview";
import { useSqlEditorDiagnostics } from "@/composables/useSqlEditorDiagnostics";
import { setFieldTypeOf } from "@/utils/query/sqlDiagnostics";
import { useVrlPlaceholder } from "@/composables/useVrlPlaceholder";
import { logsUtils, removeFieldFromWhereAST } from "@/composables/useLogs/logsUtils";
import { searchState } from "@/composables/useLogs/searchState";
import {
  getVisualizationConfig,
  encodeVisualizationConfig,
  getBuildConfig,
  encodeBuildConfig,
} from "@/composables/useLogs/logsVisualization";

import useSearchBar from "@/composables/useLogs/useSearchBar";
import usePatterns, { patternsState } from "@/composables/useLogs/usePatterns";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { writeLogsUrl } from "@/composables/useLogs/useLogsUrl";
import { LOGS_ONLY_VIEWS } from "@/composables/useLogs/logsViewToggle";
import {
  clearColumnsFromUrl,
  clearPermalink,
  noteUserScopeChange,
} from "@/composables/useLogs/useLogPermalink";
import {
  isAutoRunActive,
  sameSignature,
  type LogsSignature,
  type PersistAction,
  type PersistSurface,
  type PersistReasonCode,
} from "@/composables/useLogs/useAutoRun";
import { applySearchSnapshot } from "@/utils/logs/transientSearchKeys";
import { buildSavedViewPayload } from "@/utils/logs/savedViewPayload";
import { useSearchStream } from "@/composables/useLogs/useSearchStream";
import useStreamFields from "@/composables/useLogs/useStreamFields";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import SqlIcon from "@/components/icons/SqlIcon.vue";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import {
  appendSqlFilter,
  splitUnion,
  getFieldFromExpression,
  hasFieldCondition,
  qualifyFieldConditions,
  removeFieldCondition,
  replaceExistingFieldCondition,
  replaceInOuterWhere,
} from "@/plugins/logs/filterUtils";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useFeatureLock, useLicenseLock } from "@/composables/useFeatureLock";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import CreateAlertAction from "@/components/alerts/CreateAlertAction.vue";
import { buildPrefillFromLogs, logsAlertSnapshot } from "@/utils/alerts/prefill/fromLogs";
import { usePatternActions } from "@/plugins/logs/patterns/usePatternActions";
import type { AlertBuildOptions } from "@/ts/interfaces/alertPrefill";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTree from "@/lib/data/Tree/OTree.vue";
import { makeSavedViewSchema, type SavedViewForm } from "./SearchBar.SavedView.schema";
import SavedViewsMenu from "@/components/savedViews/SavedViewsMenu.vue";
import SavedViewsSubmenu from "@/components/savedViews/SavedViewsSubmenu.vue";
import { useFavoriteSavedViews } from "@/composables/useFavoriteSavedViews";
import { makeSavedFunctionSchema, type SavedFunctionForm } from "./SearchBar.SavedFunction.schema";
import { applySessionTimezone } from "@/utils/storage";

const defaultValue: any = () => {
  return {
    name: "",
    function: "",
    params: "row",
    transType: "0",
  };
};

// One request for the dialog chunk, shared by the async component and the Explain handler that watches it fail.
let queryPlanChunk: Promise<typeof import("@/components/QueryPlanDialog.vue")> | null = null;
const loadQueryPlanDialog = () =>
  (queryPlanChunk ??= import("@/components/QueryPlanDialog.vue").catch((error) => {
    queryPlanChunk = null;
    throw error;
  }));

export default defineComponent({
  name: "ComponentSearchSearchBar",
  components: {
    SqlIcon,
    AssistantSpark,
    OPageHeaderStatus,
    CreateAlertAction,
    SqlFilterBuilder,
    CorrelationPlaceNote,
    OSeparator,
    OSplitter,
    OButtonGroup,
    ODialog,
    ODropdown,
    ODropdownSub,
    ODropdownItem,
    ODropdownSeparator,
    ODropdownGroup,
    DateTime,
    ShareButton,
    OButton,
    SyntaxGuide,
    AutoRefreshInterval,
    ConfirmDialog,
    FunctionSelector,
    UnifiedQueryEditor,
    QueryPlanDialog: defineAsyncComponent(loadQueryPlanDialog),
    OIcon,
    OToggleGroup,
    OToggleGroupItem,
    OFormToggleGroup,
    OTooltip,
    OInput,
    OSelect,
    OForm,
    OFormInput,
    OFormSelect,
    OSwitch,
    OTree,
    RecentSearchesButton,
    RecentSearchesDrawer,
    RecentSearchesFocusDropdown,
    SavedViewsMenu,
    SavedViewsSubmenu,
  },
  emits: [
    "searchdata",
    "filterBuilderGrowth",
    "onChangeInterval",
    "onChangeTimezone",
    "handleQuickModeChange",
    "handleRunQueryFn",
    "onAutoIntervalTrigger",
    "showSearchHistory",
    "extractPatterns",
    "buildModeToggle",
    "cancelDrillDown",
  ],
  methods: {
    searchData() {
      if (this.searchObj.loading == false) {
        // this.searchObj.runQuery = true;
        this.$emit("searchdata");
      }
    },
    createNewValue(inputValue, doneFn) {
      // Call the doneFn with the new value
      doneFn(inputValue);
    },
    updateSelectedValue() {
      // Update the selected value with the newly created value
      if (this.functionModel && !this.functionOptions.includes(this.functionModel)) {
        this.functionOptions.push(this.functionModel);
      }
    },
    handleDeleteSavedView(item: any) {
      this.savedViewDropdownModel = false;
      this.savedViewsDropdownOpen = false;
      this.utilitiesMenuOpen = false;
      this.deleteViewID = item.view_id;
      this.deleteViewName = item.view_name;
      this.confirmDelete = true;
    },
    confirmDeleteSavedViews() {
      this.deleteSavedViews();
    },
    toggleCustomDownloadDialog() {
      if (this.blockWithReason(this.customRangeReason || this.downloadReason)) return;
      this.customDownloadDialog = true;
    },
    downloadRangeData() {
      let initNumber = parseInt(this.downloadCustomInitialNumber);
      if (initNumber < 0) {
        toast({
          message: this.t("logs.searchBar.initialNumberPositive"),
          variant: "warning",
        });
        return;
      }
      if (!this.searchObj?.data?.customDownloadQueryObj?.query) {
        toast({
          message: this.t("logs.searchBar.runQueryBeforeDownload"),
          variant: "warning",
        });
        return;
      }
      const downloadQuery = this.searchObj.data.customDownloadQueryObj.query;
      const plainSql =
        this.searchObj.data.customDownloadQueryObj.encoding === "base64"
          ? b64DecodeUnicode(downloadQuery.sql)
          : downloadQuery.sql;
      const sqlLimit = sqlLimitOf(this.fnParsedSQL(plainSql));
      const rangeWindow = downloadRangeWindow(initNumber, this.downloadCustomRange, sqlLimit);
      downloadQuery.from = rangeWindow.from;
      downloadQuery.size = rangeWindow.size;
      searchService
        .search(
          {
            org_identifier: this.searchObj.organizationIdentifier,
            query: this.searchObj.data.customDownloadQueryObj,
            page_type: this.searchObj.data.stream.streamType,
          },
          "ui",
        )
        .then((res) => {
          this.customDownloadDialog = false;
          const hits = applyDownloadRange(
            res.data.hits,
            initNumber,
            this.downloadCustomRange,
            sqlLimit,
          );
          const partialReason = partialDownloadReason(res.data);
          const partialMessage =
            partialReason === null
              ? null
              : hits.length === 0
                ? partialReason
                  ? this.t("logs.searchBar.noDataToDownloadPartial", { reason: partialReason })
                  : this.t("logs.searchBar.noDataToDownload")
                : partialReason
                  ? this.t("logs.searchBar.downloadMayBeIncompleteReason", {
                      reason: partialReason,
                    })
                  : this.t("logs.searchBar.downloadMayBeIncomplete");
          if (hits.length > 0) this.downloadLogs(hits, this.downloadCustomFileType);
          if (partialMessage !== null || hits.length === 0) {
            toast({
              message: partialMessage ?? this.t("logs.searchBar.noDataToDownload"),
              variant: "warning",
            });
          }
        })
        .catch((err) => {
          toast({
            message: err.message,
            variant: "error",
          });
        });
    },
    handleKeyDown(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        this.handleRunQueryFn();
      }
    },
  },
  props: {
    fieldValues: {
      type: Object,
      default: () => ({}),
    },
    buildRunBlocked: {
      type: Boolean,
      default: false,
    },
    drillDownAnalyzing: {
      type: Boolean,
      default: false,
    },
    noStreamsInOrg: {
      type: Boolean,
      default: false,
    },
  },
  setup(props, { emit }) {
    const router = useRouter();
    const { t } = useI18nTyped();
    const store = useStore();
    // The patterns API and result_schema read the stream as logs, so on a traces or metrics stream
    // Patterns and Timechart would fail or read a logs stream of the same name.
    const isNonLogsStream = computed(
      () => !!searchObj.data.stream.streamType && searchObj.data.stream.streamType !== "logs",
    );

    // Log-pattern mining ("Patterns" toggle).
    const patternsAccess = computed(() =>
      checkFeatureAccess("logPatterns", buildFeatureGateContext(store.state.zoConfig)),
    );
    // Scheduled Search menu group.
    const scheduledSearchAccess = computed(() =>
      checkFeatureAccess("scheduledSearch", buildFeatureGateContext(store.state.zoConfig)),
    );
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
    const orgIdForWrites = useOrgId();
    const createSavedView = useMutation(() => createSavedViewMutation(orgIdForWrites.value));
    const updateSavedView = useMutation(() => updateSavedViewMutation(orgIdForWrites.value));
    const deleteSavedView = useMutation(() => deleteSavedViewMutation(orgIdForWrites.value));
    const createFunctionWrite = useMutation(() =>
      saveFunctionMutation(orgIdForWrites.value, () => false),
    );
    const updateFunctionWrite = useMutation(() =>
      saveFunctionMutation(orgIdForWrites.value, () => true),
    );
    const { isDark } = useTheme();
    const { showErrorNotification } = useNotifications();
    const regionFilter = ref();
    const { locked: superClusterLocked, lockedReason: superClusterLockedReason } =
      useLicenseLock("super_cluster");
    const { locked: pageLocked } = useFeatureLock();
    // The forced primary fill hides the disabled look, so it yields only on a license-locked page.
    const runButtonTone = computed(() =>
      pageLocked.value
        ? "enabled:bg-button-primary! enabled:text-button-primary-foreground!"
        : "bg-button-primary! text-button-primary-foreground!",
    );
    const regionFilterRef = ref(null);
    const { resetStreamData, searchObj } = searchState();
    const { buildPatternsAlertPrefill } = usePatternActions();
    const { buildSearch } = useSearchStream(t);

    const {
      fnParsedSQL,
      fnUnparsedSQL,
      updatedLocalLogFilterField,
      patchUrlViewState,
      generateURLQuery,
      checkTimestampAlias,
    } = logsUtils();
    const { getSavedViews, setSelectedStreams, onStreamChange, cancelQuery } = useSearchBar(t);
    const { loadStreamLists, extractFields } = useStreamFields();
    const { cancelPatterns } = usePatterns(t);
    const autoRun = useLogsAutoRun();

    const activeSurface = computed<PersistSurface>(() => {
      const mode = searchObj.meta.logsVisualizeToggle;
      if (mode === "patterns" || mode === "visualize" || mode === "build") return mode;
      return "logs";
    });
    const EDITOR_QUERY_ACTIONS = new Set<PersistAction>([
      "save-view",
      "create-alert",
      "search-job",
    ]);
    type PersistControlReason = PersistReasonCode | "edited-query" | "unrun-query";
    const persistReason = (
      surface: PersistSurface,
      action?: PersistAction,
    ): PersistControlReason | null => {
      if (surface === "logs" && autoRun.searchAroundActive()) return "search-around";
      const decision = autoRun.engine.canPersistOrShare(surface, action, {
        allowNotRun: !!action && EDITOR_QUERY_ACTIONS.has(action),
      });
      if (decision.ok) return null;
      if (decision.code !== "needs-run" || action === "share-link") return decision.code;
      return isQueryEdited.value ? "edited-query" : "unrun-query";
    };
    const persistReasonText = (surface: PersistSurface, action?: PersistAction) => {
      const code = persistReason(surface, action);
      if (code === null) return null;
      const keys = {
        "search-around": "search.autoRunSearchAroundActive",
        "free-text-blocked": "search.freeTextChooseFirst",
        "needs-run": "search.autoRunPersistNeedsRun",
        "free-text-scan": "search.freeTextScanLogsOnly",
        "edited-query": "search.queryActions.runEditedFirst",
        "unrun-query": "search.queryActions.runFirst",
      } as const;
      return t(keys[code]);
    };
    const unrunQueryNote = (surface: PersistSurface, action: PersistAction) => {
      if (persistReason(surface, action)) return null;
      const decision = autoRun.engine.canPersistOrShare(surface, action);
      if (decision.ok || decision.code !== "needs-run") return null;
      return isQueryEdited.value
        ? t("search.queryActions.usesEditedQuery")
        : t("search.queryActions.usesUnrunQuery");
    };
    const isQueryEdited = computed(
      () =>
        !!(
          searchObj.meta.executed ||
          searchObj.meta.executedPatterns ||
          searchObj.meta.executedPanel
        ) &&
        (autoRun.engine.isResultsStale() || !!searchObj.meta.editorDirty),
    );
    const queryRunReason = computed(() =>
      isQueryEdited.value
        ? t("search.queryActions.runEditedFirst")
        : t("search.queryActions.runFirst"),
    );
    const saveViewReason = computed(() => persistReasonText(activeSurface.value, "save-view"));
    const saveViewNote = computed(() => unrunQueryNote(activeSurface.value, "save-view"));
    const shareReason = computed(() => persistReasonText(activeSurface.value, "share-link"));
    const scheduleJobReason = computed(() => persistReasonText("logs", "search-job"));
    const scheduleJobNote = computed(() => unrunQueryNote("logs", "search-job"));
    const streamListDeniedMessage = computed(() =>
      searchObj.data.streamListDenied
        ? accessDeniedMessage([viewDenial("streams", "list")], t)
        : null,
    );
    const noDataReason = computed(() => {
      if (!props.noStreamsInOrg) return null;
      return streamListDeniedMessage.value?.title ?? t("search.sendDataFirst");
    });
    const noDataReasonDetail = computed(() => {
      const group = props.noStreamsInOrg ? streamListDeniedMessage.value?.groups[0] : undefined;
      return group ? accessReason(group, t) : null;
    });
    // Neither SQL mode nor a run makes Timechart work on a non-logs stream, so that reason goes first.
    const visualizeReason = computed(() => {
      if (noDataReason.value) return noDataReason.value;
      if (isNonLogsStream.value) return t("search.timechartLogsOnly");
      if (!searchObj.meta.sqlMode && searchObj.data.stream.selectedStream.length > 1) {
        return t("search.enableSqlModeOrSelectSingleStream");
      }
      return searchObj.meta.logsVisualizeToggle === "visualize"
        ? null
        : persistReasonText("logs", "visualize");
    });
    const isPageSearchInFlight = () =>
      searchObj.loading === true || searchObj.loadingHistogram === true;
    const isDrillDownAnalyzing = computed(
      () => searchObj.meta.logsVisualizeToggle === "drilldown" && props.drillDownAnalyzing,
    );
    const isGridInFlight = computed(
      () =>
        (searchObj.meta.logsVisualizeToggle !== "patterns" && isPageSearchInFlight()) ||
        isDrillDownAnalyzing.value,
    );
    // Drill down is fed by the logs search, so its charts go stale the same way the grid does.
    const isLogsRunToggle = computed(() =>
      ["logs", "drilldown"].includes(searchObj.meta.logsVisualizeToggle),
    );
    const showRunQueryPending = computed(
      () =>
        !!searchObj.meta.runPending ||
        !!searchObj.meta.editorDirty ||
        (isLogsRunToggle.value && autoRun.engine.isRunDirty()),
    );
    // Logs-mode pending flags (a guard block, a dirty-time run) say nothing about a freshly loaded chart.
    const panelRunPending = computed(
      () => !!searchObj.meta.editorDirty || autoRun.isPanelScopeStale(),
    );
    const visualizeRunPending = computed(
      () =>
        panelRunPending.value &&
        !(config.isEnterprise === "true" && visualizeSearchRequestTraceIds.value.length),
    );
    const isRunQueryCancelShown = computed(
      () =>
        (searchObj.meta.logsVisualizeToggle === "patterns" && patternsState.value.loading) ||
        isGridInFlight.value,
    );
    const blockWithReason = (reason: I18nText | null) => {
      if (!reason) return false;
      toast({ variant: "warning", message: reason });
      return true;
    };

    const {
      refreshData,
      handleRunQuery,
      getJobData,
      routeToSearchSchedule,
      getHistogramTitle,
      getHistogramTitleParts,
    } = useLogs(t);

    const { isStreamExists, isStreamFetched, getStreams, getStream } = useStreams(t);
    const queryEditorRef = ref(null);
    const queryEditorBoxRef = ref<HTMLElement | null>(null);
    const recentFocusRef = ref<InstanceType<typeof RecentSearchesFocusDropdown> | null>(null);
    const recentDrawerRef = ref<InstanceType<typeof RecentSearchesDrawer> | null>(null);
    const recentFocusOpen = ref(false);

    const { builderOn: filterBuilderOn, toggle: toggleFilterBuilder } =
      useFilterBuilderPreference("o2.logs.queryInput");
    const filterBuilderRef = ref<InstanceType<typeof SqlFilterBuilder> | null>(null);
    // The query pane grows with the builder's lines (it caps itself at three), so nothing in it is cut.
    const filterBuilderGrowth = useFilterBarGrowth(filterBuilderRef);
    // The pane is taller than the bar, so a press on its blank part must still start a filter.
    const activateFilterBuilder = () => filterBuilderRef.value?.activate();
    watch(filterBuilderGrowth, (growth) => emit("filterBuilderGrowth", growth), {
      immediate: true,
    });
    // SQL mode and the visualize/build views keep the editor: the builder writes filter-mode WHERE text only.
    const showFilterBuilder = computed(
      () =>
        filterBuilderOn.value &&
        !searchObj.meta.sqlMode &&
        !searchObj.meta.nlpMode &&
        searchObj.meta.logsVisualizeToggle === "logs",
    );
    const aiAccess = computed(() =>
      checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig)),
    );
    // Mirrors QueryEditor's floating AI button; the builder shows its own copy in the same corner slot.
    const aiButtonShown = computed(
      () =>
        aiAccess.value.visible &&
        (!aiAccess.value.allowed || Boolean(store.state.zoConfig.ai_enabled)),
    );
    const aiButtonRight = computed(() =>
      searchObj.meta.showTransformEditor ? "0.25rem" : "2.375rem",
    );
    const filterBuilderToggleRight = computed(() => {
      const corner = searchObj.meta.showTransformEditor ? 0.25 : 2.375;
      return `${aiButtonShown.value ? corner + 2.125 : corner}rem`;
    });
    // It describes the search it came with; any other query, stream or time range is the user's own.
    const relatedNote = computed(() => {
      if (searchObj.meta.sqlMode || searchObj.meta.logsVisualizeToggle !== "logs") return null;
      const { datetime } = searchObj.data;
      const absolute = datetime.type === "absolute";
      return relatedNoteFor(relatedLogsNote.value, {
        org: store.state.selectedOrganization.identifier,
        query: String(searchObj.data.query ?? "").trim(),
        stream: searchObj.data.stream.selectedStream.join(","),
        from: absolute ? Number(datetime.startTime) : NaN,
        to: absolute ? Number(datetime.endTime) : NaN,
      });
    });
    const relatedNoteRight = computed(() => `calc(${filterBuilderToggleRight.value} + 2.375rem)`);
    // The query editor loads async, so a click that beats it opens AI mode through the flag the editor reads.
    const openAiFromBuilder = () => {
      const editor = queryEditorRef.value as { openAiMode?: () => void } | null;
      if (editor?.openAiMode) editor.openAiMode();
      else if (!aiAccess.value.allowed) openUpgradeDialog();
      else searchObj.meta.nlpMode = true;
    };
    const filterBuilderFields = computed(() =>
      toFilterFields(
        searchObj.data.stream.selectedStreamFields ?? [],
        (searchObj.data.streamResults?.list ?? [])
          .filter((stream: { name: string }) =>
            searchObj.data.stream.selectedStream.includes(stream.name),
          )
          .map((stream: { schema?: { name: string; type: string }[] }) => stream.schema ?? []),
      ),
    );
    // match_all fails on any selected stream that has no full-text search field.
    const streamsSearchFullText = computed(() => {
      const selected: string[] = searchObj.data.stream.selectedStream ?? [];
      const { targets } = buildFilterContext(searchObj, store.state.zoConfig, {
        ignoreFailures: true,
      });
      return selected.length > 0 && selected.every((name) => targets[name]?.mode === "fts");
    });
    const loadFilterBuilderValues = (field: string, search: string) =>
      resolveFieldValuesDetailed(field, { prefix: search });
    const onFilterBuilderQuery = (sql: string) => {
      searchObj.data.query = sql;
      searchObj.data.editorValue = sql;
      (queryEditorRef.value as { setValue?: (v: string) => void } | null)?.setValue?.(sql);
      autoRun.request("filter");
    };
    // With auto-run off nothing else follows the new chip, so the Enter that made it also runs.
    const onFilterBuilderEnterCommit = () => {
      if (!isAutoRunActive(store.state.zoConfig ?? {}, searchObj.meta)) handleRunQueryFn();
    };
    const syntaxGuideRef = ref(null);

    const {
      onFocus: _sqlOnFocus,
      onBlur: _sqlOnBlur,
      onQueryChange: _sqlOnQueryChange,
    } = useSqlEditorDiagnostics({
      queryEditorRef,
      sqlMode: computed(() => searchObj.meta.sqlMode),
      query: computed(() => searchObj.data.query ?? ""),
      streamName: computed(() => searchObj.data.stream.selectedStream?.[0]),
      externalErrors: toRef(searchObj.data, "sqlSyntaxErrorRanges"),
    });

    // A server type error names only types, so the squiggle needs the stream's column types to pick its operand.
    const releaseFieldTypes = setFieldTypeOf((name) => {
      // The field loader stores dataType; a raw stream schema written straight in carries type.
      const field = (searchObj.data.stream.selectedStreamFields ?? []).find(
        (f: any) => f.name === name,
      );
      return field?.dataType || field?.type;
    });
    onBeforeUnmount(releaseFieldTypes);

    const onQueryEditorFocus = () => {
      searchObj.meta.queryEditorPlaceholderFlag = false;
      _sqlOnFocus();
      openRecentOnFocus();
    };

    const focusEditor = () => queryEditorRef.value?.focus?.();

    // Escape in the list hands focus back to the editor, and that focus must not reopen the list.
    let recentFocusDismissed = false;
    // Set by any Escape close; clearing the editor must not reopen what the user just dismissed.
    let recentEscaped = false;
    const dismissRecentFocus = () => {
      recentFocusDismissed = true;
      recentEscaped = true;
      focusEditor();
    };

    const handleQueryEditorBlur = async () => {
      searchObj.meta.queryEditorPlaceholderFlag = true;
      await _sqlOnBlur();
    };

    const formData: any = ref(defaultValue());
    const functionOptions = ref(searchObj.data.transforms);

    const { closeSocketWithError } = useSearchWebSocket();

    const transformsExpandState = ref({
      functions: false,
    });

    const functionModel: string = ref(null);
    const fnEditorRef: any = ref(null);

    // savedFunctionName / savedFunctionSelectedName are now OForm-owned fields
    // (see savedFunctionSchema). The name the confirm dialog + update flow show
    // is captured into this ref when the update is requested.
    const functionToUpdateName = ref("");
    const functionUpdateConfirm = ref(false);
    const savedFunctionSchema = makeSavedFunctionSchema(t);
    // The dialog body unmounts on close + remounts on open; the form is created
    // here (owner pattern), so re-seed it to "create" mode on open. The
    // OFormToggleGroup changes the mode within the open session.
    const savedFunctionDefaults = computed((): SavedFunctionForm => ({
      isSavedFunctionAction: "create",
      savedFunctionName: "",
      savedFunctionSelectedName: "",
    }));

    // Owner-pattern form (Rule ③): SearchBar OWNS this <OForm> and its dialog
    // body needs the create/update mode to drive a v-if. We create the form here
    // with useOForm and read `isSavedFunctionAction` reactively via
    // form.useStore — ONE source of truth (no mirror ref / store.subscribe).
    // Handed to <OForm :form="savedFunctionForm">.
    const savedFunctionForm = useOForm<SavedFunctionForm>({
      defaultValues: savedFunctionDefaults.value,
      schema: savedFunctionSchema,
      onSubmit: saveFunction,
    });
    const savedFunctionMode = savedFunctionForm.useStore(
      (s) => (s.values.isSavedFunctionAction as string) ?? "create",
    );
    // Re-seed on open (the form persists in setup across the dialog remount).
    watch(
      () => store.state.savedFunctionDialog,
      (open) => {
        if (open) savedFunctionForm.reset(savedFunctionDefaults.value);
      },
    );
    // Clear ONLY the create-mode name field when the mode changes so toggling
    // update→create shows a blank input, not a stale name (the update select is
    // untouched). `dontUpdateMeta`/`dontValidate` avoid touched/dirty marking
    // and a premature "required" flash.
    watch(savedFunctionMode, () => {
      savedFunctionForm.setFieldValue("savedFunctionName", "", {
        dontUpdateMeta: true,
        dontValidate: true,
      });
    });

    const isFocused = ref(false);
    const editorContainerRef = ref<HTMLElement | null>(null);
    const fullscreenRect = ref<{ left: number; width: number; top: number } | null>(null);

    const editorFullscreenStyle = computed(() => {
      if (!isFocused.value || !fullscreenRect.value) return {};
      const { left, width, top } = fullscreenRect.value;
      return {
        position: "fixed" as const,
        left: `${left}px`,
        width: `${width}px`,
        top: `${top}px`,
        height: `${Math.round(window.innerHeight * 0.75)}px !important`,
        zIndex: 50,
      };
    });

    const toggleEditorFullscreen = () => {
      if (!isFocused.value) {
        const el = editorContainerRef.value;
        if (el) {
          const rect = el.getBoundingClientRect();
          fullscreenRect.value = { left: rect.left, width: rect.width, top: rect.top };
        }
        isFocused.value = true;
      } else {
        isFocused.value = false;
        fullscreenRect.value = null;
      }
    };

    const confirmDialogVisible: boolean = ref(false);
    const confirmSavedViewDialogVisible: boolean = ref(false);
    const searchSchedulerJob = ref(false);
    const autoSearchSchedulerJob = ref(false);
    const searchInspectDialog = ref(false);
    const searchInspectTraceId = ref("");
    let confirmCallback;
    let streamName = "";

    const dateTimeRef = ref(null);
    const {
      favoriteIds: favoriteViews,
      toggleFavorite: handleFavoriteSavedView,
      removeFavorite,
      pruneFavorites,
    } = useFavoriteSavedViews("logs");

    const {
      autoCompleteData,
      autoCompleteKeywords,
      autoCompleteSuggestions,
      effectiveKeywords,
      effectiveSuggestions,
      getSuggestions,
      updateFieldKeywords,
      updateFunctionKeywords,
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

    const refreshTimeChange = (item) => {
      searchObj.meta.refreshInterval = Number(item.value);
    };

    // Mode flag (always "create" in the current flow — the update branch is
    // dead UI). Kept as a local ref AND seeded into the saved-view OForm so the
    // schema's superRefine can branch on it.
    const isSavedViewAction = ref("create");
    // savedViewName / savedViewSelectedName are now OForm-owned fields (see
    // savedViewSchema).
    const savedViewFormRef = ref<any>(null);
    const savedViewSchema = makeSavedViewSchema(t);
    const savedViewDefaults = computed((): SavedViewForm => ({
      isSavedViewAction: isSavedViewAction.value,
      savedViewName: "",
      savedViewSelectedName: "",
    }));
    const showExplainDialog = ref(false);
    const queryPlanMounted = ref(false);
    const queryPlanDialogRef = ref(null);
    onBeforeUnmount(() => (queryPlanMounted.value = false));
    const confirmDelete = ref(false);
    const confirmOverwrite = ref(false);
    const overwriteViewId = ref("");
    const overwriteViewName = ref("");
    const deleteViewID = ref("");
    const deleteViewName = ref("");
    const savedViewDropdownModel = ref(false);
    const moreOptionsDropdownModel = ref(false);
    const searchTerm = ref("");

    const filteredFunctionOptions = computed(() => {
      if (searchObj.data.transformType !== "function") return [];
      if (!searchTerm.value) return functionOptions.value;
      return functionOptions.value.filter((item) =>
        item.name.toLowerCase().includes(searchTerm.value.toLowerCase()),
      );
    });

    const filteredTransformOptions = computed(() => {
      if (searchObj.data.transformType === "function") return filteredFunctionOptions.value;

      return [];
    });

    // const toggleHistogram = ref(false);

    const toggleHistogram = computed({
      get: () => {
        return searchObj.meta.showHistogram;
      },
      set: (value) => {
        searchObj.meta.showHistogram = value;
      },
    });

    // Track window width for responsive toolbar layout
    const windowWidth = ref(window.innerWidth);
    const onWindowResize = () => {
      windowWidth.value = window.innerWidth;
    };

    // Responsive breakpoint: share button moves into overflow menu at narrow widths
    const shouldMoveShareToMenu = computed(() => windowWidth.value <= 1100);

    // Responsive toolbar — width tracking via shared composable
    const { toolbarLeftRef, toolbarRightRef, availableLeftWidth } = useToolbarResponsive();

    // ── Pinned toolbar items ──────────────────────────────────────────────
    // Items pinned out of the "More" menu render as fixed-position toolbar
    // controls. They share the left section with the toggle group / reset, so we
    // allocate the leftover width to pinned items with a running budget: the More
    // button is always reserved, then pinned items are kept in priority order
    // (histogram kept longest, syntax guide dropped first).
    const { isPinned, togglePin } = useToolbarPins();

    // Approximate rendered widths (px) of each pinned control and of the fixed
    // left-section content, used only to decide how many pinned items fit before
    // they would clip. Hidden pinned items stay reachable inside the More menu.
    // Toolbar buttons narrow their padding below 85.5rem (OButton sm-toolbar).
    const isNarrowToolbar = computed(() => windowWidth.value < 1368);
    const PIN_BUTTON_WIDTH = computed(() => (isNarrowToolbar.value ? 72 : 76));
    const SAVED_VIEWS_PIN_WIDTH = computed(() => (isNarrowToolbar.value ? 93 : 97));
    const SYNTAX_GUIDE_LABEL_WIDTH = computed(() => (isNarrowToolbar.value ? 119 : 123));
    const SYNTAX_GUIDE_ICON_WIDTH = 40;
    const PIN_ITEM_GAP = 8;

    // Rendered widths (px) of the left-section controls at the 34px toolbar size; collapse
    // thresholds derive from them so they cannot drift apart when a control is resized.
    const TOGGLE_LABELS_WIDTH = computed(() => (isNarrowToolbar.value ? 367 : 383));
    const TOGGLE_ICONS_WIDTH = 168;
    const TOGGLE_DROPDOWN_WIDTH = 120;
    const RESET_LABEL_WIDTH = computed(() => (isNarrowToolbar.value ? 77 : 81));
    const RESET_ICON_WIDTH = 34;
    const MORE_BUTTON_WIDTH = computed(() => (isNarrowToolbar.value ? 73 : 77));
    const TOOLBAR_GAP = 8;
    const COLLAPSE_BUFFER = 16;

    // The default-pinned histogram keeps its slot ahead of button labels.
    const leftContentWidth = (toggleWidth: number, resetWidth: number) =>
      toggleWidth +
      resetWidth +
      MORE_BUTTON_WIDTH.value +
      2 * TOOLBAR_GAP +
      (isPinned("histogram") ? TOOLBAR_GAP + PIN_BUTTON_WIDTH.value : 0) +
      COLLAPSE_BUFFER;
    const shouldHideToolbarButtonText = computed(
      () =>
        availableLeftWidth.value <
        leftContentWidth(TOGGLE_LABELS_WIDTH.value, RESET_LABEL_WIDTH.value),
    );
    const toolbarToggleIconOnly = computed(
      () =>
        availableLeftWidth.value < leftContentWidth(TOGGLE_LABELS_WIDTH.value, RESET_ICON_WIDTH),
    );
    const toolbarMoveResetToMenu = computed(() => availableLeftWidth.value < 288);
    const toolbarToggleAsDropdown = computed(() => availableLeftWidth.value < 216);
    const toolbarToggleDropdownIconOnly = computed(
      () =>
        availableLeftWidth.value < TOGGLE_DROPDOWN_WIDTH + TOOLBAR_GAP + MORE_BUTTON_WIDTH.value,
    );

    // Width consumed by the always-present left content (toggle group in its
    // current collapse state, reset) plus the reserved More button.
    const baseReservedWidth = computed(() => {
      let w = 0;
      if (toolbarToggleAsDropdown.value) w += TOGGLE_DROPDOWN_WIDTH;
      else if (toolbarToggleIconOnly.value) w += TOGGLE_ICONS_WIDTH;
      else w += TOGGLE_LABELS_WIDTH.value;
      if (!toolbarMoveResetToMenu.value) {
        w +=
          (shouldHideToolbarButtonText.value ? RESET_ICON_WIDTH : RESET_LABEL_WIDTH.value) +
          TOOLBAR_GAP;
      }
      w += MORE_BUTTON_WIDTH.value + 2 * TOOLBAR_GAP;
      return w;
    });

    const pinBudget = computed(() =>
      Math.max(0, availableLeftWidth.value - baseReservedWidth.value),
    );

    // Greedily fit pinned items within the budget. Order = kept-longest-first, so
    // the last item (syntax guide) is the first to drop when space runs out.
    const pinnedVisibility = computed(() => {
      const budget = pinBudget.value;
      let used = 0;
      const res = {
        histogram: false,
        sqlMode: false,
        quickMode: false,
        savedViews: false,
        syntaxGuide: false,
        syntaxGuideIconOnly: false,
      };
      const tryFit = (width: number) => {
        const need = (used > 0 ? PIN_ITEM_GAP : 0) + width;
        if (used + need <= budget) {
          used += need;
          return true;
        }
        return false;
      };
      if (isPinned("histogram")) res.histogram = tryFit(PIN_BUTTON_WIDTH.value);
      if (isPinned("sqlMode")) res.sqlMode = tryFit(PIN_BUTTON_WIDTH.value);
      if (isPinned("quickMode")) res.quickMode = tryFit(PIN_BUTTON_WIDTH.value);
      if (isPinned("savedViews")) res.savedViews = tryFit(SAVED_VIEWS_PIN_WIDTH.value);
      if (isPinned("syntaxGuide")) {
        if (tryFit(SYNTAX_GUIDE_LABEL_WIDTH.value)) {
          res.syntaxGuide = true;
        } else if (tryFit(SYNTAX_GUIDE_ICON_WIDTH)) {
          res.syntaxGuide = true;
          res.syntaxGuideIconOnly = true;
        }
      }
      return res;
    });

    // Function editor lives on the right toolbar (next to the date picker), so it
    // is not part of the left-section budget.
    const showPinnedHistogram = computed(() => pinnedVisibility.value.histogram);
    const showPinnedSqlMode = computed(() => pinnedVisibility.value.sqlMode);
    const isSqlModeDisabled = computed(
      () =>
        searchObj.meta.logsVisualizeToggle === "visualize" &&
        searchObj.data.stream.selectedStream.length > 1,
    );
    // Every SQL mode switch (toolbar, menu, Drill down's turn-off button) goes through here.
    const setSqlMode = (on: boolean) => {
      if (isSqlModeDisabled.value) return;
      searchObj.meta.sqlMode = on;
    };
    const showPinnedQuickMode = computed(() => pinnedVisibility.value.quickMode);
    const showPinnedFunctionEditor = computed(() => isPinned("functionEditor"));
    const showPinnedSavedViews = computed(() => pinnedVisibility.value.savedViews);
    const showPinnedSyntaxGuide = computed(() => pinnedVisibility.value.syntaxGuide);
    const pinSyntaxGuideIconOnly = computed(() => pinnedVisibility.value.syntaxGuideIconOnly);

    // Computed label/icon for the toggle-group-as-dropdown trigger
    const toggleViewOptions = computed(() => [
      { value: "logs", icon: "search", label: t("common.search"), disabled: false },
      ...(store.state.zoConfig.timechart_enabled
        ? [
            {
              value: "visualize",
              icon: "timeline",
              label: t("search.visualize"),
              disabled: !!visualizeReason.value,
            },
          ]
        : []),
      { value: "build", icon: "show-chart", label: t("search.buildQuery"), disabled: false },
      {
        value: "drilldown",
        icon: "query-stats",
        label: t("search.drillDown"),
        disabled: searchObj.meta.sqlMode,
      },
      ...(config.isEnterprise === "true"
        ? [
            {
              value: "patterns",
              icon: "layers",
              label: t("search.showPatternsLabel"),
              disabled: isNonLogsStream.value || props.noStreamsInOrg,
            },
          ]
        : []),
    ]);
    const currentToggleOption = computed(
      () =>
        toggleViewOptions.value.find((o) => o.value === searchObj.meta.logsVisualizeToggle) ??
        toggleViewOptions.value[0],
    );

    const vrlEditorNlpMode = ref(false); // Track VRL editor's AI mode

    const transformTypes = computed(() => {
      return [{ label: t("logs.searchBar.transformTypeFunction"), value: "function" }];
    });

    const showFunctionEditor = computed(() => searchObj.meta.showTransformEditor);

    // Check if VRL editor should be disabled (in visualize mode with non-table chart)
    const isVrlEditorDisabled = computed(() => {
      return (
        searchObj.meta.logsVisualizeToggle === "visualize" &&
        dashboardPanelData.data.type !== "table"
      );
    });

    watch(
      () => searchObj.data.transforms,
      (newVal) => {
        functionOptions.value = newVal;
      },
    );

    watch(
      () => searchObj.data.stream.selectedStreamFields,
      (fields) => {
        if (fields != undefined && fields.length) updateFieldKeywords(fields);
      },
      { immediate: true, deep: true },
    );

    watch(
      () => searchObj.data.streamResults?.list,
      (list) => {
        updateStreamKeywords((list ?? []).map((s: any) => ({ name: s.name })));
      },
      { immediate: true, deep: false },
    );
    watch(
      () => searchObj.meta.showSearchScheduler,
      (showSearchScheduler) => {
        if (showSearchScheduler) {
          searchSchedulerJob.value = true;
        }
      },
      { immediate: true, deep: true },
    );
    watch(
      () => searchObj.meta.functionEditorPlaceholderFlag,
      (val) => {
        if (
          searchObj.meta.jobId != "" &&
          val == true &&
          (router.currentRoute.value.query.functionContent ||
            searchObj.data.tempFunctionContent != "")
        ) {
          if (!checkFnQuery(searchObj.data.tempFunctionContent)) {
            toast({
              message: t("logs.searchBar.jobContextRemoved"),
              variant: "info",
            });
            searchObj.meta.jobId = "";
            searchObj.data.queryResults.hits = [];
            // getQueryData(false);
          }
        }
      },
      { immediate: true, deep: true },
    );
    watch(
      () => searchObj.meta.showHistogram,
      (val) => {
        if (val == true && searchObj.meta.jobId != "") {
          toast({
            message: t("logs.searchBar.histogramNotAvailableScheduled"),
            variant: "info",
          });
          searchObj.meta.showHistogram = false;
          searchObj.loadingHistogram = false;
        }
      },
      { immediate: true, deep: true },
    );
    watch(
      () => searchObj.data.stream.functions,
      (funs) => {
        if (funs.length) updateFunctionKeywords(funs);
      },
      { immediate: true, deep: true },
    );

    onBeforeUnmount(() => {
      queryEditorRef.value = null;
      fnEditorRef.value = null;
    });

    const transformsLabel = computed(() => {
      if (
        searchObj.data.selectedTransform?.type === searchObj.data.transformType &&
        searchObj.data.transformType
      ) {
        return searchObj.data.selectedTransform.name;
      }

      return searchObj.data.transformType === "function" ? "Function" : "Transform";
    });

    // Set as soon as the stream is chosen, so a value lookup on the first keystroke is not left without one.
    const syncSuggestStreamContext = () => {
      autoCompleteData.value.org = store.state.selectedOrganization?.identifier ?? "";
      autoCompleteData.value.streamType = searchObj.data.stream.streamType ?? "logs";
      autoCompleteData.value.streamName = searchObj.data.stream.selectedStream?.[0] ?? "";
      autoCompleteData.value.fieldValues = props.fieldValues;
    };
    watch(
      () => [
        store.state.selectedOrganization?.identifier,
        searchObj.data.stream.streamType,
        searchObj.data.stream.selectedStream?.[0],
        props.fieldValues,
      ],
      syncSuggestStreamContext,
      { immediate: true },
    );

    const updateAutoComplete = (value) => {
      autoCompleteData.value.query = value;
      autoCompleteData.value.cursorIndex = queryEditorRef?.value?.getCursorIndex();
      autoCompleteData.value.fieldValues = props.fieldValues;
      autoCompleteData.value.popup.open = queryEditorRef?.value?.triggerAutoComplete;
      syncSuggestStreamContext();
      getSuggestions();
    };

    const transformIcon = computed(() => {
      if (searchObj.data.transformType === "function")
        return "img:" + getImageURL("images/common/function.svg");

      if (!searchObj.data.transformType) return "img:" + getImageURL("images/common/transform.svg");

      return undefined;
    });

    const getColumnNames = (parsedSQL: any) => {
      const columnData = parsedSQL?.columns;
      let columnNames = [];
      for (const item of columnData) {
        if (item.expr.type === "column_ref") {
          columnNames.push(item.expr.column?.expr?.value);
        } else if (item.expr.type === "aggr_func") {
          if (
            item.expr.args?.expr &&
            Object.prototype.hasOwnProperty.call(item.expr.args.expr, "column")
          ) {
            columnNames.push(item.expr.args?.expr?.column?.value);
          } else if (item.expr.args?.expr?.value) {
            columnNames.push(item.expr.args?.expr?.value);
          }
        } else if (item.expr.type === "function") {
          item.expr.args.value.map((val) => {
            if (val.type === "column_ref") {
              columnNames.push(val.column?.expr?.value);
            }
          });
        }
      }

      if (parsedSQL?._next) {
        columnNames = [...new Set([...columnNames, ...getColumnNames(parsedSQL._next)])];
      }

      return columnNames;
    };

    const sqlStatementLookup = {
      hasStream: () => true,
      fieldsOf: (name: string) => {
        const list: any[] = searchObj.data.streamResults?.list ?? [];
        const entry = list.find((stream: any) => stream?.name === name);
        if (!entry) return list.length ? new Set<string>() : undefined;
        return Array.isArray(entry.schema)
          ? new Set<string>(entry.schema.map((field: any) => field.name))
          : undefined;
      },
    };

    const updateQueryValue = (value: string, origin?: { fromUser?: boolean }) => {
      // During stream changes, the editor's debounced onDidChangeModelContent
      // callback can re-emit a stale value after onStreamChange has cleared the
      // query. Reject these stale re-emissions to prevent the old filter from
      // reappearing in the search bar.
      if (searchObj.loadingStream) {
        return;
      }

      // A URL / short-link restore has just set the SQL query, but the lazy-loaded
      // Monaco editor fires this callback with an empty "" as it mounts, BEFORE the
      // restored value is applied. Treating that transient empty as a real edit
      // wipes searchObj.data.query and (below) flips SQL mode off — the intermittent
      // "shared SQL link opens an empty editor" bug. While a restore is pending,
      // ignore the empty emission; clear the flag as soon as the real (non-empty)
      // value lands so genuine later clears by the user still work.
      if (searchObj.meta.pendingUrlQueryRestore) {
        if (value.trim() === "") {
          return;
        }
        searchObj.meta.pendingUrlQueryRestore = false;
      }

      // if (searchObj.meta.jobId != "") {
      //   searchObj.meta.jobId = "";
      //   getQueryData(false);
      // }
      searchObj.data.editorValue = value;
      searchObj.data.query = value;

      _sqlOnQueryChange();

      if (value.trim() === "" && searchObj.meta.sqlMode === true) {
        // An emptied query names no stream, so its stream-not-found error goes however it was emptied.
        searchObj.data.filterErrMsg = "";
        // A write the user did not make must not change their mode: the Build tab's panel reset arrives as an empty value, and off SQL mode it syncs the generated SQL back as a WHERE clause an aggregate query does not have.
        if (origin?.fromUser !== false) {
          searchObj.meta.sqlMode = false;
        }
      }

      // Turn off SQL mode when the query is no longer a SQL statement (user
      // removed the SELECT/WITH prefix). Set sqlModeEditTransition so the
      // Index.vue watcher preserves the remaining filter expression instead of
      // clearing the editor.
      if (value.trim() !== "" && searchObj.meta.sqlMode === true && !staysSqlStatement(value)) {
        searchObj.meta.sqlModeEditTransition = true;
        searchObj.meta.sqlMode = false;
        searchObj.data.filterErrMsg = "";
      }

      if (searchObj.meta.quickMode === true) {
        const parsedSQL = fnParsedSQL();
        if (
          searchObj.meta.sqlMode === true &&
          Object.hasOwn(parsedSQL, "from") &&
          isStreamFetched(searchObj.data.stream.streamType) &&
          isStreamExists(value, searchObj.data.stream.streamType)
        ) {
          setSelectedStreams(value);
          // onStreamChange(value);
        }
        if (parsedSQL != undefined && parsedSQL?.columns?.length > 0) {
          const columnNames = getColumnNames(parsedSQL);

          searchObj.data.stream.interestingFieldList = [];

          const defaultInterestingFields = new Set(
            store.state?.zoConfig?.default_quick_mode_fields || [],
          );

          for (const col of columnNames) {
            if (!searchObj.data.stream.interestingFieldList.includes(col) && col != "*") {
              // searchObj.data.stream.interestingFieldList.push(col);
              const localInterestingFields: any = useLocalInterestingFields();
              let localFields: any = {};
              if (localInterestingFields.value != null) {
                localFields = localInterestingFields.value;
              }
              for (const stream of searchObj.data.stream?.selectedStreamFields || []) {
                if (
                  stream.name == col &&
                  // A VRL-derived column must not be stored, nor persisted, as interesting.
                  isSchemaBackedField(stream) &&
                  !searchObj.data.stream.interestingFieldList.includes(col) &&
                  col !== store.state.zoConfig?.timestamp_column
                ) {
                  const interestingFieldsCopy = [...searchObj.data.stream.interestingFieldList];

                  searchObj.data.stream.interestingFieldList.push(col);

                  if (!defaultInterestingFields.has(col)) {
                    interestingFieldsCopy.push(col);
                  }

                  localFields[
                    searchObj.organizationIdentifier + "_" + searchObj.data.stream.selectedStream[0]
                  ] = interestingFieldsCopy;
                }
              }
              useLocalInterestingFields(localFields);
            }
          }

          // Add timestamp column to the interesting field list, as it is default interesting field
          searchObj.data.stream.interestingFieldList.unshift(
            store.state.zoConfig?.timestamp_column,
          );

          for (const item of searchObj.data.stream?.selectedStreamFields || []) {
            if (searchObj.data.stream.interestingFieldList.includes(item.name)) {
              item.isInterestingField = true;
            } else {
              item.isInterestingField = false;
            }
          }
        }
      }
      if (
        searchObj.meta.sqlMode === false &&
        searchObj.meta.logsVisualizeToggle !== "build" &&
        looksLikeSqlStatement(value, sqlStatementLookup)
      ) {
        searchObj.meta.sqlMode = true;
        searchObj.meta.sqlModeManualTrigger = true;
      }

      if (value != "" && searchObj.meta.sqlMode === true) {
        const parsedSQL = fnParsedSQL();
        if (
          (Object.hasOwn(parsedSQL, "from") || Object.hasOwn(parsedSQL, "select")) &&
          isStreamFetched(searchObj.data.stream.streamType) &&
          isStreamExists(value, searchObj.data.stream.streamType)
        ) {
          setSelectedStreams(value);
          // onStreamChange(value);
        }
      }

      updateAutoComplete(value);
      try {
        if (searchObj.meta.sqlMode === true) {
          let parsedQuery = null;
          try {
            parsedQuery = fnParsedSQL(value);
          } catch (e) {
            console.log(e, "Logs: Error while parsing query");
          }

          if (parsedQuery?.from?.length > 0) {
            //this condition is to handle the with queries so for WITH queries the table name is not present in the from array it will be there in the with array
            //the table which is there in from array is the temporary array
            const tableName: string = !parsedQuery.with
              ? parsedQuery.from[0].table || parsedQuery.from[0].expr?.ast?.from?.[0]?.table
              : "";
            if (
              !searchObj.data.stream.selectedStream.includes(tableName) &&
              tableName !== streamName
            ) {
              let streamFound = false;
              searchObj.data.stream.selectedStream = [];
              searchObj.data.filterErrMsg = "";

              streamName = tableName;
              searchObj.data.streamResults.list.forEach((stream) => {
                if (stream.name == streamName) {
                  streamFound = true;
                  let itemObj = {
                    label: stream.name,
                    value: stream.name,
                  };

                  // searchObj.data.stream.selectedStream = itemObj;
                  searchObj.data.stream.selectedStream.push(itemObj.value);
                  onStreamChange(searchObj.data.query, { origin: "editor" });
                }
              });

              // Distinct from "no stream picked yet" (LogsNoStreamState): the
              // query names a specific stream, and the frontend already has the
              // full stream list, so it can tell the user which name is wrong
              // instead of falling back to the generic "select a stream" empty
              // state (which reads as if nothing was ever typed).
              if (streamFound == false) {
                searchObj.data.stream.selectedStream = [];
                searchObj.data.stream.selectedStreamFields = [];
                if (tableName) {
                  searchObj.data.filterErrMsg = t("logs.searchBar.streamNotFoundInQuery", {
                    stream: tableName,
                  });
                }
              }
            }
          }
        }
        //here we reset the job id if user change the query and move outside of the editor
        if (searchObj.meta.jobId != "" && searchObj.meta.queryEditorPlaceholderFlag == true) {
          if (!checkQuery(value)) {
            toast({
              message: t("logs.searchBar.jobContextRemoved"),
              variant: "info",
            });
            searchObj.meta.jobId = "";
            searchObj.data.queryResults.hits = [];
            // getQueryData(false);
          }
        }
      } catch (e) {
        console.log(e, "Logs: Error while updating query value");
      }
      autoRun.engine.reconcileEditorDirty();
    };
    // Esc first closes an open recent-searches list or drawer; only the next one leaves full-screen.
    const handleEscKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(RECENT_SEARCHES_LAYERS)) return;
      isFocused.value = false;
    };

    // DateTime.setCustomDate keeps second-precision local date/time strings; a zoom is matched on those.
    const zoomLabels = (range: { start: number; end: number }) => {
      const label = (ms: number) => {
        const d = new Date(Math.floor(ms));
        const two = (n: number) => String(n).padStart(2, "0");
        return {
          date: `${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())}`,
          time: `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`,
        };
      };
      const from = label(range.start);
      const to = label(range.end);
      return { from: from.date, to: to.date, startTime: from.time, endTime: to.time };
    };

    let pendingZoom: ReturnType<typeof zoomLabels> | null = null;
    const markZoom = (range: { start: number; end: number }) => {
      const zoom = zoomLabels(range);
      pendingZoom = zoom;
      // An unchanged range never emits, so the zoom must not outlive the setCustomDate that follows.
      setTimeout(() => {
        if (pendingZoom === zoom) pendingZoom = null;
      }, 0);
    };

    const takeZoom = (value: any): boolean => {
      const zoom = pendingZoom;
      const matches =
        !!zoom &&
        value.valueType === "absolute" &&
        value.selectedDate?.from === zoom.from &&
        value.selectedDate?.to === zoom.to &&
        value.selectedTime?.startTime === zoom.startTime &&
        value.selectedTime?.endTime === zoom.endTime;
      if (!matches) pendingZoom = null;
      return matches;
    };

    const requestTimeRun = (valueType: string, isZoom: boolean) => {
      let reason: "zoom" | "time-typed" | "time" = "time";
      if (isZoom) reason = "zoom";
      else if (valueType === "absolute") reason = "time-typed";
      autoRun.request(reason);
    };

    let ignoreAutoTrigger = false;
    // Guard against the cascade that happens when we auto-clamp an absolute
    // range that exceeds queryRangeRestrictionInHour. The clamp path calls
    // dateTimeRef.setAbsoluteTime + setDateType, each of which re-triggers
    // DateTime.vue's selectedDate watcher → saveDate → on:date-change, so
    // without this flag updateDateTime would re-enter twice.
    let suppressUpdateDateTime = false;
    // Drill down is built from the logs results, so a date change re-runs that search too.
    const isLogsResultsMode = () =>
      searchObj.meta.logsVisualizeToggle === "logs" ||
      searchObj.meta.logsVisualizeToggle === "drilldown";

    const keepsSubSecondWindow = (value: any): boolean => {
      const current = searchObj.data.datetime;
      const programmatic = value.userChangedValue === false || !!searchObj.shouldIgnoreWatcher;
      if (!programmatic || value.relativeTimePeriod) return false;
      if (current?.type !== "absolute") return false;
      const toSecond = (us: unknown) => Math.floor(Number(us) / 1_000_000) * 1_000_000;
      return (
        toSecond(current.startTime) === Number(value.startTime) &&
        toSecond(current.endTime) === Number(value.endTime)
      );
    };

    const updateDateTime = async (value: object) => {
      if (suppressUpdateDateTime) return;
      const isZoom = takeZoom(value);
      if (value.userChangedValue === true) noteUserScopeChange();
      ignoreAutoTrigger = searchObj.shouldIgnoreWatcher;
      if (
        value.valueType == "absolute" &&
        searchObj.data.stream.selectedStream.length > 0 &&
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
          // User-visible warning so the silent rewrite isn't invisible.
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
            "yyyy/MM/DD",
          );
          value.selectedTime.startTime = timestampToTimezoneDate(
            value.startTime / 1000,
            store.state.timezone,
            "HH:mm",
          );

          // Suppress the re-entrant cascade: setAbsoluteTime + setDateType
          // each fire DateTime.vue's auto-apply watchers, which would call
          // updateDateTime again twice with the already-clamped values.
          suppressUpdateDateTime = true;
          try {
            dateTimeRef.value.setAbsoluteTime(value.startTime, value.endTime);
            dateTimeRef.value.setDateType("absolute");
          } finally {
            // Release on the next microtask so all queued watchers see the
            // suppress flag.
            await nextTick();
            suppressUpdateDateTime = false;
          }
        }
      }
      const precise = keepsSubSecondWindow(value);
      searchObj.data.datetime = {
        startTime: precise ? searchObj.data.datetime.startTime : value.startTime,
        endTime: precise ? searchObj.data.datetime.endTime : value.endTime,
        relativeTimePeriod: value.relativeTimePeriod
          ? value.relativeTimePeriod
          : searchObj.data.datetime.relativeTimePeriod,
        type: value.relativeTimePeriod ? "relative" : "absolute",
        selectedDate: value?.selectedDate,
        selectedTime: value?.selectedTime,
        queryRangeRestrictionMsg: searchObj.data.datetime?.queryRangeRestrictionMsg || "",
        queryRangeRestrictionInHour: searchObj.data.datetime?.queryRangeRestrictionInHour || 0,
      };

      await nextTick();
      await nextTick();
      await nextTick();
      await nextTick();

      if (
        value.userChangedValue !== false &&
        searchObj.loading == false &&
        store.state.zoConfig.query_on_stream_selection == false &&
        isLogsResultsMode() &&
        searchObj.data.stream.selectedStream.length > 0
      ) {
        searchObj.loading = true;
        searchObj.runQuery = true;
      }

      if (value.userChangedValue) {
        analytics.track("logs_time_range_changed", {
          stream_name: searchObj.data.stream.selectedStream.join(","),
          value_type: value.valueType,
          relative_period: value.relativeTimePeriod,
        });
      }

      if (
        value.valueType === "relative" &&
        store.state.zoConfig.query_on_stream_selection == false &&
        isLogsResultsMode()
      ) {
        emit("searchdata");
        return;
      }

      if (
        ignoreAutoTrigger === false &&
        (isLogsResultsMode() || searchObj.meta.logsVisualizeToggle === "patterns")
      ) {
        requestTimeRun(value.valueType, isZoom);
      }
    };

    const updateTimezone = () => {
      if (store.state.zoConfig.query_on_stream_selection == false) {
        emit("onChangeTimezone");
      }
    };

    const updateQuery = () => {
      if (queryEditorRef.value?.setValue) queryEditorRef.value.setValue(searchObj.data.query);
    };

    const showRanQuery = (text: string) => {
      if (queryEditorRef.value?.replaceValue) queryEditorRef.value.replaceValue(text);
      else updateQuery();
    };

    const downloadLogs = async (data, format) => {
      if (isDownloadDisabled.value) return;
      //here we are using a package json2csv which converts json to csv data
      //why package because we faced one issue where user has , in some of the fields so
      //it is treating it as seperate fields
      //eg: {body:"hey this is the email body , with some info in it "}
      //after converting it will treat hey this is the email body this as the body and remaining will be the next column
      //to solve this issue we are using json2csv package

      if (!data || data.length === 0) {
        toast({
          message: t("logs.searchBar.noDataToDownload"),
          variant: "warning",
        });
        return;
      }

      try {
        let filename = "logs-data";
        let dataobj;
        const options = {
          emptyFieldValue: "",
        };

        if (format === "csv") {
          filename += ".csv";
          // The CSV library loads on the first CSV download; a failed load lands in the catch below.
          const { json2csv } = await import("json-2-csv");
          dataobj = "\uFEFF" + (await json2csv(data, options));
        } else {
          filename += ".json";
          dataobj = JSON.stringify(data, null, 2);
        }
        if (format === "csv") {
          dataobj = new Blob([dataobj], { type: "text/csv" });
        } else {
          dataobj = new Blob([dataobj], { type: "application/json" });
        }
        const file = new File([dataobj], filename, {
          type: format === "csv" ? "text/csv" : "application/json",
        });
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        showDownloadMenu.value = false;
        analytics.track("logs_downloaded", { format });
      } catch (error) {
        showDownloadMenu.value = false;
        toast({
          variant: "error",
          message: t("logs.searchBar.errorDownloadingLogs"),
        });
      }
    };

    onMounted(async () => {
      searchObj.data.transformType = router.currentRoute.value.query.transformType || "function";

      if (
        router.currentRoute.value.query.transformType === "function" &&
        (router.currentRoute.value.query.functionContent || searchObj.data.tempFunctionContent)
      ) {
        const fnContent = router.currentRoute.value.query.functionContent
          ? b64DecodeUnicode(router.currentRoute.value.query.functionContent)
          : searchObj.data.tempFunctionContent;
        fnEditorRef?.value?.setValue(fnContent);
      }

      updateEditorWidth();

      window.addEventListener("keydown", handleEscKey);
      window.addEventListener("resize", onWindowResize);
    });

    onUnmounted(() => {
      window.removeEventListener("click", () => {
        fnEditorRef?.value?.resetEditorLayout();
      });
      window.removeEventListener("keydown", handleEscKey);
      window.removeEventListener("resize", onWindowResize);
    });

    onActivated(() => {
      updateQuery();

      updateEditorWidth();

      if (
        (router.currentRoute.value.query.functionContent || searchObj.data.tempFunctionContent) &&
        searchObj.data.transformType === "function"
      ) {
        const fnContent = router.currentRoute.value.query.functionContent
          ? b64DecodeUnicode(router.currentRoute.value.query.functionContent)
          : searchObj.data.tempFunctionContent;
        fnEditorRef?.value?.setValue(fnContent);
        fnEditorRef?.value?.resetEditorLayout();
        window.removeEventListener("click", () => {
          fnEditorRef?.value?.resetEditorLayout();
        });
      }

      fnEditorRef?.value?.resetEditorLayout();
    });

    onDeactivated(() => {
      window.removeEventListener("click", () => {
        fnEditorRef?.value?.resetEditorLayout();
      });
    });

    // @submit handler — the schema already gated the name/select per mode
    // (required + alphanumeric regexes), so there is no imperative
    // field validation here. The content check is a NON-form guard (about the
    // function-editor content). Loading is form-driven (OForm awaits this).
    // Declared as a hoisted function so useOForm (above) can reference it.
    async function saveFunction(value: SavedFunctionForm) {
      const content = searchObj.data.tempFunctionContent;
      const fnName =
        value.isSavedFunctionAction == "create"
          ? value.savedFunctionName
          : value.savedFunctionSelectedName;

      if (content.trim() == "") {
        toast({
          variant: "warning",
          message: t("logs.searchBar.functionFieldRequired"),
        });
        return;
      }

      formData.value.params = "row";
      formData.value.function = content;
      formData.value.transType = 0;
      formData.value.name = fnName;
      searchObj.data.tempFunctionContent = content;

      if (value.isSavedFunctionAction == "create") {
        try {
          const res: { data: any } = await createFunctionWrite.mutateAsync(formData.value);
          toast({
            variant: "success",
            message: res.data.message,
          });

          functionModel.value = {
            name: formData.value.name,
            function: formData.value.function,
          };
          functionOptions.value.push({
            name: formData.value.name,
            function: formData.value.function,
            transType: 0,
            params: "row",
          });
          store.dispatch("setSavedFunctionDialog", false);
        } catch (err: any) {
          toast({
            variant: "error",
            message:
              JSON.stringify(err.response.data["message"]) ||
              t("logs.searchBar.functionCreationFailed"),
            timeout: 5000,
          });
        }
      } else {
        // Update mode → capture the function name + open the confirmation
        // overlay (the update itself runs in executeFunctionUpdate).
        functionToUpdateName.value = fnName;
        functionUpdateConfirm.value = true;
      }
    }

    const executeFunctionUpdate = () => {
      const callTransform = updateFunctionWrite.mutateAsync(formData.value);

      callTransform
        .then(() => {
          toast({
            variant: "success",
            message: t("logs.searchBar.functionUpdatedSuccess"),
          });

          const transformIndex = searchObj.data.transforms.findIndex(
            (obj) => obj.name === formData.value.name,
          );
          if (transformIndex !== -1) {
            searchObj.data.transforms[transformIndex].name = formData.value.name;
            searchObj.data.transforms[transformIndex].function = formData.value.function;
          }

          functionOptions.value = searchObj.data.transforms;
          store.dispatch("setSavedFunctionDialog", false);
          functionUpdateConfirm.value = false;
        })
        .catch((err) => {
          functionUpdateConfirm.value = false;
          toast({
            variant: "error",
            message:
              JSON.stringify(err.response.data["message"]) ||
              t("logs.searchBar.functionUpdationFailed"),
            timeout: 5000,
          });
        });
    };

    const resetFunctionContent = () => {
      fnEditorRef?.value?.setValue("");
      store.dispatch("setSavedFunctionDialog", false);
      functionUpdateConfirm.value = false;
    };

    const resetEditorLayout = () => {
      setTimeout(() => {
        queryEditorRef?.value?.resetEditorLayout();
        fnEditorRef?.value?.resetEditorLayout();
      }, 100);
    };

    const populateFunctionImplementation = (fnValue, flag = false, openEditor = true) => {
      if (flag) {
        toast({
          variant: "success",
          message: t("logs.searchBar.functionAppliedSuccess", { name: fnValue.name }),
        });
      }

      if (openEditor) {
        searchObj.meta.showTransformEditor = true;
        searchObj.config.fnSplitterModel = 60;
      }
      fnEditorRef?.value?.setValue(fnValue.function);
      searchObj.data.tempFunctionName = fnValue.name;
      searchObj.data.tempFunctionContent = fnValue.function;

      if (!store.state.savedViewFlag) autoRun.request("function");
    };

    const fnSavedFunctionDialog = () => {
      const content = searchObj.data.tempFunctionContent;
      if (content == "") {
        toast({
          variant: "error",
          message: t("logs.searchBar.noFunctionDefinition"),
        });
        return;
      }
      store.dispatch("setSavedFunctionDialog", true);
    };

    const showConfirmDialog = (callback) => {
      confirmDialogVisible.value = true;
      confirmCallback = callback;
    };

    const showSavedViewConfirmDialog = (callback) => {
      confirmSavedViewDialogVisible.value = true;
      confirmCallback = callback;
    };

    const cancelConfirmDialog = () => {
      confirmSavedViewDialogVisible.value = false;
      confirmDialogVisible.value = false;
      confirmCallback = null;
    };

    const confirmDialogOK = () => {
      if (confirmCallback) {
        confirmCallback();
      }
      confirmDialogVisible.value = false;
      confirmCallback = null;
    };

    const filterFn = (val, update) => {
      update(() => {
        if (val === "") {
          functionOptions.value = searchObj.data.transforms;
        } else {
          const needle = val.toLowerCase();
          functionOptions.value = searchObj.data.transforms.filter(
            (v) => v.name?.toLowerCase().indexOf(needle) > -1,
          );
        }
      });
    };

    const onRefreshIntervalUpdate = () => {
      emit("onChangeInterval");
    };

    const fnSavedView = () => {
      if (searchObj.data.stream.selectedStream.length == 0) {
        toast({
          variant: "error",
          message: t("logs.searchBar.noStreamSaveView"),
        });
        return;
      }
      if (blockWithReason(saveViewReason.value)) return;
      store.dispatch("setSavedViewDialog", true);
      isSavedViewAction.value = "create";
      savedViewDropdownModel.value = false;
    };

    // ── Saved views quick dropdown (pinned toolbar) ──────────────────────
    // Controlled open state so a quick update can close the menu itself.
    const savedViewsDropdownOpen = ref(false);
    const onSavedViewsDropdownOpenChange = (open: boolean) => {
      savedViewsDropdownOpen.value = open;
      // Lazy-fetch the list the first time the menu opens.
      if (open) loadSavedView();
    };

    const appliedSavedViewId = ref<string | null>(null);
    const savedViewSignature = () =>
      JSON.stringify([searchObj.data.query, searchObj.data.stream.selectedStream]);
    let appliedSignature = "";
    const markSavedViewApplied = (viewId: string) => {
      appliedSignature = savedViewSignature();
      appliedSavedViewId.value = viewId;
    };
    // While a view is being applied the search state is rewritten on purpose, so it re-baselines instead of clearing.
    watch(savedViewSignature, (signature) => {
      if (!appliedSavedViewId.value) return;
      if (searchObj.shouldIgnoreWatcher) appliedSignature = signature;
      else if (signature !== appliedSignature) appliedSavedViewId.value = null;
    });

    const utilitiesMenuOpen = ref(false);
    const onUtilitiesMenuOpenChange = (open: boolean) => {
      utilitiesMenuOpen.value = open;
      if (open) loadSavedView();
    };

    // Overwriting destroys the stored query, so it is confirmed first.
    const requestUpdateSavedView = (item: any) => {
      if (searchObj.data.stream.selectedStream.length == 0) {
        toast({
          variant: "error",
          message: t("logs.searchBar.noStreamUpdateView"),
        });
        return;
      }
      if (blockWithReason(saveViewReason.value)) return;
      savedViewsDropdownOpen.value = false;
      utilitiesMenuOpen.value = false;
      overwriteViewId.value = item.view_id;
      overwriteViewName.value = item.view_name;
      confirmOverwrite.value = true;
    };

    const cancelOverwriteSavedView = () => {
      confirmOverwrite.value = false;
    };

    const confirmOverwriteSavedView = () => {
      confirmOverwrite.value = false;
      updateSavedViews(overwriteViewId.value, overwriteViewName.value);
    };

    // Common function to restore visualization data and sync to URL
    const restoreVisualizationData = async (visualizationData) => {
      if (!visualizationData) return;

      // Restore visualization config to dashboardPanelData
      if (visualizationData.config) {
        dashboardPanelData.data.config = visualizationData.config;
      }
      if (visualizationData.type) {
        dashboardPanelData.data.type = visualizationData.type;
      }

      // Sync visualization data to URL
      const currentVisualizationData = getVisualizationConfig(dashboardPanelData);
      if (currentVisualizationData) {
        const encoded = encodeVisualizationConfig(currentVisualizationData);
        if (encoded) {
          const currentQuery = { ...router.currentRoute.value.query };
          currentQuery.visualization_data = encoded;

          await writeLogsUrl("replace", currentQuery);
        }
      }
    };

    // Point build_data at the view being applied. Without this the URL keeps the
    // build_data of whatever was open before, which a later toggle back to the
    // build tab would restore instead of the view the user opened.
    const restoreBuildData = async (buildData) => {
      const currentQuery = { ...router.currentRoute.value.query };
      const encoded = buildData ? encodeBuildConfig(buildData) : null;
      if (encoded) {
        currentQuery.build_data = encoded;
      } else {
        delete currentQuery.build_data;
      }

      await writeLogsUrl("replace", currentQuery);
    };

    const applySavedView = async (item) => {
      savedViewDropdownModel.value = false;
      autoRun.engine.resetScope("saved-view");
      clearPermalink();
      clearColumnsFromUrl();
      searchObj.shouldIgnoreWatcher = true;
      let shortenedToHours = 0;
      const viewOrg = store.state.selectedOrganization.identifier;
      const leftViewOrg = () => store.state.selectedOrganization.identifier !== viewOrg;
      savedviewsService
        .getViewDetail(viewOrg, item.view_id)
        .then(async (res) => {
          if (leftViewOrg()) return;
          if (res.status == 200) {
            store.dispatch("setSavedViewFlag", true);
            const extractedObj = res.data.data;

            // A saved view's columns are an explicit user choice, not a system
            // FTS default, so they must persist and never be auto-overridden.
            searchObj.meta.isFtsDefaultColumn = false;

            // Resetting columns as its not required in searchObj
            // As we reassign columns from selectedFields and search results
            extractedObj.data.resultGrid.columns = [];

            // As in saved view, we observed field getting duplicated in selectedFields
            // So, we are removing duplicates before applying saved view
            if (extractedObj.data.stream.selectedFields?.length) {
              extractedObj.data.stream.selectedFields = [
                ...new Set(extractedObj.data.stream.selectedFields),
              ];
            }

            applySessionTimezone(store, extractedObj.data?.timezone);

            if (!Object.prototype.hasOwnProperty.call(extractedObj.data.stream, "streamType")) {
              extractedObj.data.stream.streamType = "logs";
            }

            delete searchObj.data.queryResults.aggs;

            if (searchObj.data.stream.streamType == extractedObj.data.stream.streamType) {
              // if (
              //   extractedObj.data.stream.selectedStream.value !=
              //   searchObj.data.stream.selectedStream.value
              // ) {
              //   extractedObj.data.stream.streamLists =
              //     searchObj.data.stream.streamLists;
              // }
              // ----- Here we are explicitly handling stream change for multistream -----
              let selectedStreams = [];
              const streamValues = searchObj.data.stream.streamLists.map((item) => item.value);
              if (typeof extractedObj.data.stream.selectedStream == "object") {
                if (
                  Object.prototype.hasOwnProperty.call(
                    extractedObj.data.stream.selectedStream,
                    "value",
                  )
                ) {
                  selectedStreams.push(extractedObj.data.stream.selectedStream.value);
                } else {
                  selectedStreams.push(...extractedObj.data.stream.selectedStream);
                }
              } else {
                selectedStreams.push(extractedObj.data.stream.selectedStream);
              }
              const streamNotExist = selectedStreams.filter(
                (stream_str) => !streamValues.includes(stream_str),
              );
              if (streamNotExist.length > 0) {
                let errMsg = t("search.streamNotExist").replace("[STREAM_NAME]", streamNotExist);
                throw Object.assign(new Error(errMsg), { userFacing: true });
              }
              // Reset only once the view is known to apply, so a failed view keeps the SQL query.
              searchObj.meta.sqlMode = false;
              // Let the SQL-mode watcher clear the old query before the view's query is merged.
              await nextTick();
              if (leftViewOrg()) return;
              // extractedObj.data.stream.selectedStream = [];
              // extractedObj.data.stream.selectedStream = selectedStreams;
              delete extractedObj.data.stream.streamLists;
              delete extractedObj.data.stream.selectedStream;
              delete searchObj.data.stream.selectedStream;
              delete searchObj.meta.regions;
              if (Object.prototype.hasOwnProperty.call(extractedObj.meta, "regions")) {
                searchObj.meta["regions"] = extractedObj.meta.regions;
              } else {
                searchObj.meta["regions"] = [];
              }
              delete searchObj.data.queryResults.aggs;
              delete searchObj.data.stream.interestingFieldList;
              searchObj.data.stream.selectedStream = [];
              extractedObj.data.transforms = searchObj.data.transforms;
              extractedObj.data.stream.functions = searchObj.data.stream.functions;
              extractedObj.data.histogram = {
                xData: [],
                yData: [],
                chartParams: {},
              };
              extractedObj.data.savedViews = searchObj.data.savedViews;
              extractedObj.data.queryResults = [];
              extractedObj.meta.scrollInfo = {};
              //here we are merging deep to the searchObj with the extractedObj
              applySearchSnapshot(searchObj, extractedObj, mergeDeep);
              searchObj.shouldIgnoreWatcher = true;

              // Hand the saved builder chart to BuildQueryPage. Must be set
              // synchronously after the merge: the merge flips
              // logsVisualizeToggle to "build", and the first await below lets
              // Vue mount BuildQueryPage, which reads this on mount.
              searchObj.meta.savedBuildConfig = extractedObj.data.buildData ?? null;

              // Restore visualization data if available
              if (extractedObj.data.visualizationData) {
                await restoreVisualizationData(extractedObj.data.visualizationData);
              }
              await restoreBuildData(extractedObj.data.buildData ?? null);
              // await nextTick();
              if (extractedObj.data.tempFunctionContent != "") {
                populateFunctionImplementation(
                  {
                    name: "",
                    function: extractedObj.data.tempFunctionContent,
                  },
                  false,
                  extractedObj.meta.showTransformEditor, // Use saved view's editor state
                );
                searchObj.data.tempFunctionContent = extractedObj.data.tempFunctionContent;
                searchObj.meta.functionEditorPlaceholderFlag = false;
                searchObj.data.transformType = "function";
                if (showFunctionEditor.value) searchObj.meta.showTransformEditor = true;
              } else {
                populateFunctionImplementation(
                  {
                    name: "",
                    function: "",
                  },
                  false,
                  extractedObj.meta.showTransformEditor, // No function content, so don't open editor
                );
                searchObj.data.tempFunctionContent = "";
                searchObj.meta.functionEditorPlaceholderFlag = true;
              }

              //here we are getting data so we need to check here
              //before we set the time to the dateTimeRef.value we need to check if the startTime and endTime difference is greater than maxQueryRange in hours
              //solution will be we will do endTime - startTime and convert that difference into hours and check with both global and stream level maxQueryRange and if it is less than or equal to that we will keep that as it is
              //if that exceeds the maxQueryRange we keep the end (the saved end for absolute views, now for relative ones) and move the start to end - maxQueryRange

              // Validate and adjust time range based on maxQueryRange
              //before we check all this we need to get the current selected stream max query range and also global max query range
              //we need to compare so if max query range of stream is there we will use that otherwise we will use the global max query if both are not present
              //we will skip this below process

              // Get max query range for all selected streams and take the minimum
              // Preference: stream max query range > global max query range
              const globalMaxQueryRange = store.state.zoConfig.max_query_range || 0;
              let effectiveMaxQueryRange = -1;

              if (selectedStreams && selectedStreams.length > 0) {
                // Fetch all stream data in parallel
                const streamDataPromises = selectedStreams.map((streamName) =>
                  getStream(streamName, searchObj.data.stream.streamType, false),
                );

                try {
                  const streamDataList = await Promise.all(streamDataPromises);
                  if (leftViewOrg()) return;

                  // Extract max_query_range from each stream's settings
                  const streamMaxQueryRanges = streamDataList
                    .map((streamData) => streamData?.settings?.max_query_range || 0)
                    .filter((range) => range > 0); // Only consider positive values

                  // If we have stream-specific max query ranges, find the minimum (stream takes preference)
                  if (streamMaxQueryRanges.length > 0) {
                    effectiveMaxQueryRange = Math.min(...streamMaxQueryRanges);
                  } else if (globalMaxQueryRange > 0) {
                    // No stream-specific ranges, fall back to global max query range
                    effectiveMaxQueryRange = globalMaxQueryRange;
                  }
                } catch (error) {
                  // On error, fall back to global max query range
                  effectiveMaxQueryRange = globalMaxQueryRange > 0 ? globalMaxQueryRange : -1;
                }
              } else if (globalMaxQueryRange > 0) {
                // No selected streams, use global max query range
                effectiveMaxQueryRange = globalMaxQueryRange;
              }

              // Validate and adjust time range if effective max query range exists
              if (
                effectiveMaxQueryRange > 0 &&
                searchObj.data.datetime?.startTime &&
                searchObj.data.datetime?.endTime
              ) {
                // Calculate time difference in hours
                const startTimeMicros = parseInt(searchObj.data.datetime.startTime);
                const endTimeMicros = parseInt(searchObj.data.datetime.endTime);
                const timeDiffInHours = (endTimeMicros - startTimeMicros) / (60 * 60 * 1000000);

                // Check if time difference exceeds effective max query range
                if (timeDiffInHours > effectiveMaxQueryRange) {
                  const maxQueryRangeMicros = effectiveMaxQueryRange * 60 * 60 * 1000000;
                  const currentType = searchObj.data.datetime.type || "relative";

                  // Keep the saved end and move only the start, as the backend clamp does.
                  const adjustedEndTime =
                    currentType === "absolute" ? endTimeMicros : Date.now() * 1000;
                  const adjustedStartTime = adjustedEndTime - maxQueryRangeMicros;
                  shortenedToHours = effectiveMaxQueryRange;

                  // Build the complete datetime object with all required fields
                  const updatedDateTime = buildDateTimeObject(
                    adjustedStartTime,
                    adjustedEndTime,
                    currentType,
                  );

                  // Update searchObj.data.datetime with all fields
                  searchObj.data.datetime.startTime = adjustedStartTime;
                  searchObj.data.datetime.endTime = adjustedEndTime;

                  if (currentType === "relative") {
                    // For relative type, update relativeTimePeriod
                    searchObj.data.datetime.relativeTimePeriod = updatedDateTime.relativeTimePeriod;
                  } else if (currentType === "absolute") {
                    // For absolute type, update selectedDate and selectedTime
                    searchObj.data.datetime.selectedDate = updatedDateTime.selectedDate;
                    searchObj.data.datetime.selectedTime = updatedDateTime.selectedTime;
                    searchObj.data.datetime.relativeTimePeriod = null;
                  }
                }
              }

              dateTimeRef.value.setSavedDate(searchObj.data.datetime);
              if (searchObj.meta.refreshInterval != "0") {
                onRefreshIntervalUpdate();
              } else {
                clearInterval(store.state.refreshIntervalID);
              }
              searchObj.data.stream.selectedStream.push(...selectedStreams);
              // we dont need to update local log filter field because
              // if visualize is there for any saved views we will get right any previous local filter fields
              // they will get applied to the current visualize selected stream
              // so we need to make sure we dont update that local filter fields when it is visualize
              if (
                extractedObj.meta.logsVisualizeToggle == "logs" ||
                extractedObj.meta.logsVisualizeToggle == "drilldown"
              ) {
                await updatedLocalLogFilterField();
              }
              await getStreams("logs", true);
              if (leftViewOrg()) return;
            } else {
              // ----- Here we are explicitly handling stream change -----
              let selectedStreams = [];
              if (typeof extractedObj.data.stream.selectedStream == "object") {
                if (
                  Object.prototype.hasOwnProperty.call(
                    extractedObj.data.stream.selectedStream,
                    "value",
                  )
                ) {
                  selectedStreams.push(extractedObj.data.stream.selectedStream.value);
                } else {
                  selectedStreams.push(...extractedObj.data.stream.selectedStream);
                }
              } else {
                selectedStreams.push(extractedObj.data.stream.selectedStream);
              }
              // Validate against the target type's streams before any state is touched.
              const targetType = extractedObj.data.stream.streamType;
              const targetStreamData = await getStreams(targetType, true);
              if (leftViewOrg()) return;
              const targetStreams = new Set((targetStreamData?.list ?? []).map((s) => s.name));
              const streamNotExist = selectedStreams.filter((n) => !targetStreams.has(n));
              if (streamNotExist.length > 0) {
                let errMsg = t("search.streamNotExist").replace("[STREAM_NAME]", streamNotExist);
                throw Object.assign(new Error(errMsg), { userFacing: true });
              }
              searchObj.meta.sqlMode = false;
              await nextTick();
              if (leftViewOrg()) return;
              resetStreamData();
              searchObj.data.stream.streamType = extractedObj.data.stream.streamType;

              delete searchObj.meta.regions;
              if (Object.prototype.hasOwnProperty.call(extractedObj.meta, "regions")) {
                searchObj.meta["regions"] = extractedObj.meta.regions;
              } else {
                searchObj.meta["regions"] = [];
              }
              // Here copying selected stream object, as in loadStreamLists() we are setting selected stream object to empty object
              // After loading stream list, we are setting selected stream object to copied object
              // const selectedStream = cloneDeep(
              //   extractedObj.data.stream.selectedStream
              // );
              extractedObj.data.transforms = searchObj.data.transforms;
              extractedObj.data.histogram = {
                xData: [],
                yData: [],
                chartParams: {},
              };
              extractedObj.data.savedViews = searchObj.data.savedViews;
              extractedObj.data.queryResults = [];
              extractedObj.meta.scrollInfo = {};
              delete searchObj.data.queryResults.aggs;

              applySearchSnapshot(searchObj, extractedObj, mergeDeep);
              searchObj.data.streamResults = {};

              // Hand the saved builder chart to BuildQueryPage. Must be set
              // synchronously after the merge: the merge flips
              // logsVisualizeToggle to "build", and the first await below lets
              // Vue mount BuildQueryPage, which reads this on mount.
              searchObj.meta.savedBuildConfig = extractedObj.data.buildData ?? null;

              // Restore visualization data if available
              if (extractedObj.data.visualizationData) {
                await restoreVisualizationData(extractedObj.data.visualizationData);
              }
              await restoreBuildData(extractedObj.data.buildData ?? null);

              // resetStreamData() cleared the store, so reload the list into it.
              const streamData = await getStreams(searchObj.data.stream.streamType, true);
              if (leftViewOrg()) return;
              searchObj.data.streamResults = streamData;
              await loadStreamLists();
              searchObj.data.stream.selectedStream = selectedStreams;
              // await nextTick();
              if (extractedObj.data.tempFunctionContent != "") {
                populateFunctionImplementation(
                  {
                    name: "",
                    function: extractedObj.data.tempFunctionContent,
                  },
                  false,
                  extractedObj.meta.showTransformEditor, // Use saved view's editor state
                );
                searchObj.data.tempFunctionContent = extractedObj.data.tempFunctionContent;
                searchObj.meta.functionEditorPlaceholderFlag = false;
              } else {
                populateFunctionImplementation(
                  {
                    name: "",
                    function: "",
                  },
                  false,
                  false, // No function content, so don't open editor
                );
                searchObj.data.tempFunctionContent = "";
                searchObj.meta.functionEditorPlaceholderFlag = true;
              }
              dateTimeRef.value.setSavedDate(searchObj.data.datetime);
              if (searchObj.meta.refreshInterval != "0") {
                onRefreshIntervalUpdate();
              } else {
                clearInterval(store.state.refreshIntervalID);
              }
              // we dont need to update local log filter field because
              // if visualize is there for any saved views we will get right any previous local filter fields
              // they will get applied to the current visualize selected stream
              // so we need to make sure we dont update that local filter fields when it is visualize
              if (
                extractedObj.meta.logsVisualizeToggle == "logs" ||
                extractedObj.meta.logsVisualizeToggle == "drilldown"
              ) {
                await updatedLocalLogFilterField();
              }
            }

            // Only reset function content if there's no function in the saved view
            if (searchObj.meta.toggleFunction == false && !extractedObj.data.tempFunctionContent) {
              searchObj.config.fnSplitterModel = 100;
              resetFunctionContent();
            }

            updateEditorWidth();

            toast(
              shortenedToHours > 0
                ? {
                    message: t(
                      "logs.searchBar.viewAppliedRangeShortened",
                      {
                        name: item.view_name,
                        hours: shortenedToHours,
                      },
                      shortenedToHours,
                    ),
                    variant: "warning",
                  }
                : {
                    message: t("logs.searchBar.viewAppliedSuccess", { name: item.view_name }),
                    variant: "success",
                  },
            );
            markSavedViewApplied(item.view_id);
            setTimeout(async () => {
              if (leftViewOrg()) return;
              try {
                searchObj.loadingHistogram = false;
                searchObj.meta.refreshHistogram = true;
                // TODO OK: Remove all the instances of communicationMethod and below assignment aswell
                searchObj.communicationMethod = "streaming";
                await extractFields();
                autoRun.engine.requestRun("saved-view", { op: "full" });
                store.dispatch("setSavedViewFlag", false);
                searchObj.shouldIgnoreWatcher = false;
              } catch (e) {
                searchObj.shouldIgnoreWatcher = false;
                console.log("Error while applying saved view", e);
              }
            }, 1000);

            if (
              extractedObj.data.resultGrid.colOrder &&
              Object.prototype.hasOwnProperty.call(
                extractedObj.data.resultGrid.colOrder,
                searchObj.data.stream.selectedStream,
              )
            ) {
              searchObj.data.stream.selectedFields = extractedObj.data.resultGrid.colOrder[
                searchObj.data.stream.selectedStream
              ].filter(
                (_field) => _field !== (store?.state?.zoConfig?.timestamp_column || "_timestamp"),
              );
            } else {
              searchObj.data.stream.selectedFields = extractedObj.data.stream.selectedFields;
            }

            if (
              extractedObj.data.resultGrid.colSizes &&
              Object.prototype.hasOwnProperty.call(
                extractedObj.data.resultGrid.colSizes,
                searchObj.data.stream.selectedStream,
              )
            ) {
              searchObj.data.resultGrid.colSizes[searchObj.data.stream.selectedStream] =
                extractedObj.data.resultGrid.colSizes[searchObj.data.stream.selectedStream];
            }
          } else {
            searchObj.shouldIgnoreWatcher = false;
            store.dispatch("setSavedViewFlag", false);
            toast({
              message: res.data?.message || t("search.errorWhileApplyingSavedView"),
              variant: "error",
            });
          }
        })
        .catch((err) => {
          if (leftViewOrg()) return;
          searchObj.shouldIgnoreWatcher = false;
          store.dispatch("setSavedViewFlag", false);
          toast({
            message:
              (err?.userFacing && err.message) ||
              err?.response?.data?.message ||
              t("logs.searchBar.errorApplyingSavedView"),
            variant: "error",
          });
          console.log("Error while applying saved view", err);
        });
    };

    // @submit handler — the schema already gated the name (required + the
    // `/^[A-Za-z0-9 _-]+$/` alphanumeric rule) in create mode and the
    // selected view in update mode, so there is no imperative validation here.
    // Loading is form-driven (OForm awaits createSavedViews).
    const handleSavedView = async (value: SavedViewForm) => {
      if (value.isSavedViewAction == "create") {
        await createSavedViews(value.savedViewName);
      }
      // The update branch is intentionally a no-op: updating from this dialog
      // is disabled; the schema still requires a selected view so this path
      // can't run with an empty select.
    };

    const deleteSavedViews = async () => {
      try {
        deleteSavedView
          .mutateAsync(deleteViewID.value)
          .then((res: any) => {
            removeFavorite(deleteViewID.value);
            if (res.status == 200) {
              if (appliedSavedViewId.value === deleteViewID.value) appliedSavedViewId.value = null;
              toast({
                message: t("search.viewDeletedSuccessfully"),
                variant: "success",
              });
              refreshSavedViews();
            } else {
              toast({
                message: t("search.errorDeletingSavedViewDetail", {
                  detail: res.data.error_detail,
                }),
                variant: "error",
              });
            }
          })
          .catch((err) => {
            toast({
              message: t("search.errorDeletingSavedView"),
              variant: "error",
            });
            console.log("Error while deleting saved view", err);
          });
      } catch (e: any) {
        console.log("Error while getting saved views", e);
      }
    };

    const getSearchObj = () => {
      try {
        delete searchObj.meta.scrollInfo;
        delete searchObj?.value;
        const toggle = searchObj.meta.logsVisualizeToggle;
        return buildSavedViewPayload(toRaw(searchObj), {
          timezone: store.state.timezone,
          visualizationData:
            toggle === "visualize" && dashboardPanelData
              ? getVisualizationConfig(dashboardPanelData)
              : undefined,
          buildData:
            toggle === "build" ? getBuildConfig(getPanelDataForPageKey("build")) : undefined,
        });
        // return b64EncodeUnicode(JSON.stringify(savedSearchObj));
      } catch (e) {
        console.log("Error while encoding search obj", e);
      }
    };

    // Returns the post promise so the @submit handler can await it (the Save
    // spinner is form-driven and spans the request).
    const createSavedViews = (viewName: string) => {
      try {
        if (blockWithReason(saveViewReason.value)) return;
        if (viewName.trim() == "") {
          toast({
            message: t("logs.searchBar.provideValidViewName"),
            variant: "warning",
          });
          return;
        }

        const viewObj: any = {
          data: getSearchObj(),
          view_name: viewName,
          view_type: "logs",
        };

        return createSavedView
          .mutateAsync(viewObj)
          .then((res: any) => {
            if (res.status == 200) {
              store.dispatch("setSavedViewDialog", false);
              if (Object.prototype.hasOwnProperty.call(searchObj.data, "savedViews") === false) {
                searchObj.data.savedViews = [];
              }
              searchObj.data.savedViews.push({
                org_id: res.data.org_id,
                payload: viewObj.data,
                view_id: res.data.view_id,
                view_name: viewName,
              });
              toast({
                message: t("search.viewCreatedSuccessfully"),
                variant: "success",
              });
              if (res.data.view_id) markSavedViewApplied(res.data.view_id);
              refreshSavedViews();
              isSavedViewAction.value = "create";
            } else {
              toast({
                message: t("search.errorCreatingSavedViewDetail", {
                  detail: res.data.error_detail,
                }),
                variant: "error",
              });
            }
          })
          .catch((err) => {
            const detail = err?.response?.data?.message;
            toast({
              message: detail
                ? t("search.errorCreatingSavedViewDetail", { detail })
                : t("search.errorCreatingSavedView"),
              variant: "error",
            });
            console.log("Error while creating saved view", err);
          });
      } catch (e: any) {
        isSavedViewAction.value = "create";
        toast({
          message: t("logs.searchBar.errorSavingView", { e }),
          variant: "error",
        });
        console.log("Error while saving view", e);
      }
    };

    const updateSavedViews = (viewID: string, viewName: string) => {
      try {
        if (blockWithReason(saveViewReason.value)) return;
        const viewObj: any = {
          data: getSearchObj(),
          view_name: viewName,
        };

        const dismiss = toast({
          message: t("logs.searchBar.updatingSavedView"),
          variant: "loading",
          timeout: 0,
        });

        updateSavedView
          .mutateAsync({ viewId: viewID, view: viewObj })
          .then((res: any) => {
            dismiss();
            if (res.status == 200) {
              store.dispatch("setSavedViewDialog", false);
              //update the payload and view_name in savedViews object based on id
              searchObj.data.savedViews.forEach(
                (item: { view_id: string }, index: string | number) => {
                  if (item.view_id == viewID) {
                    searchObj.data.savedViews[index].payload = viewObj.data;
                    searchObj.data.savedViews[index].view_name = viewName;
                  }
                },
              );

              markSavedViewApplied(viewID);
              toast({
                message: t("search.viewUpdatedSuccessfully"),
                variant: "success",
              });
              isSavedViewAction.value = "create";
              confirmSavedViewDialogVisible.value = false;
            } else {
              toast({
                message: t("search.errorUpdatingSavedViewDetail", {
                  detail: res.data.error_detail,
                }),
                variant: "error",
              });
            }
          })
          .catch((err) => {
            dismiss();
            const detail = err?.response?.data?.message;
            toast({
              message: detail
                ? t("search.errorUpdatingSavedViewDetail", { detail })
                : t("search.errorUpdatingSavedView"),
              variant: "error",
            });
            console.log("Error while updating saved view", err);
          });
      } catch (e: any) {
        isSavedViewAction.value = "create";
        toast({
          message: t("logs.searchBar.errorSavingView", { e }),
          variant: "error",
        });
        console.log("Error while saving view", e);
      }
    };

    /**
     * Computed property for share URL
     * Generates the full shareable URL with all query parameters
     */
    const shareURL = computed(() => {
      const queryObj = generateURLQuery(true, dashboardPanelData);
      // Removed the 'type' property from the object to avoid issues when navigating from the stream to the logs page,
      // especially when the user performs multi-select on streams and shares the URL.
      delete queryObj?.type;
      const queryString = Object.entries(queryObj)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join("&");

      let url = window.location.origin + window.location.pathname;

      if (queryString != "") {
        url += "?" + queryString;
      }

      return url;
    });
    const showSearchHistoryfn = () => {
      emit("showSearchHistory");
    };

    const QUERY_TEMPLATE = 'SELECT [FIELD_LIST] FROM "[STREAM_NAME]"';

    function getFieldList(stream, streamFields, interestingFields) {
      searchObj.data.streamResults.list.forEach((item) => {
        if (item.name == stream && Object.hasOwn(item, "schema") && item.schema.length > 0) {
          streamFields = item.schema;
        }
      });
      return streamFields
        .filter((item) => interestingFields.includes(item.name))
        .map((item) => item.name);
    }

    function buildStreamQuery(stream, fieldList, isQuickMode) {
      const selectFields =
        fieldList.length > 0 && isQuickMode
          ? fieldList.map((field) => quoteSqlIdentifierIfNeeded(field)).join(",")
          : "*";

      return QUERY_TEMPLATE.replace("[STREAM_NAME]", stream).replace("[FIELD_LIST]", selectFields);
    }

    const resetFilters = () => {
      appliedSavedViewId.value = null;
      flushEditorValue();
      if (searchObj.meta.sqlMode == true) {
        const parsedSQL = fnParsedSQL();
        if (Object.hasOwn(parsedSQL, "from") && parsedSQL.from.length > 0) {
          // Re-printing the parsed SQL rewrites it, so a query with nothing to clear is left as typed.
          const hasLimit = (limit: any): boolean =>
            Array.isArray(limit?.value) ? limit.value.length > 0 : !!limit;
          const hasClearable = (node: any): boolean =>
            !!node?.where || hasLimit(node?.limit) || (!!node?._next && hasClearable(node._next));
          if (hasClearable(parsedSQL)) {
            if (Object.hasOwn(parsedSQL, "where") && parsedSQL.where != "") {
              parsedSQL.where = null;
            }

            if (Object.hasOwn(parsedSQL, "limit") && parsedSQL.limit != "") {
              parsedSQL.limit = null;
            }

            if (Object.hasOwn(parsedSQL, "_next") && parsedSQL._next != "") {
              parsedSQL._next.where = null;
              parsedSQL._next.limit = null;
            }

            searchObj.data.query = fnUnparsedSQL(parsedSQL);
            searchObj.data.query = searchObj.data.query.replaceAll("`", '"');
            searchObj.data.editorValue = searchObj.data.query;
          }
        } else {
          // Handle both single and multiple stream scenarios
          const queries = searchObj.data.stream.selectedStream
            .map((stream) => {
              // Destructure for better readability
              const { selectedStreamFields, interestingFieldList } = searchObj.data.stream;
              const { quickMode } = searchObj.meta;

              // Generate the field list for the current stream
              const fieldList = getFieldList(stream, selectedStreamFields, interestingFieldList);

              // Ensure fieldList is valid before building the query
              if (!fieldList || fieldList.length === 0) {
                console.warn(`No fields available for stream: ${stream}`);
                return null;
              }

              // Build and return the query for the current stream
              return buildStreamQuery(stream, fieldList, quickMode);
            })
            .filter(Boolean);

          searchObj.data.query = queries.join(" UNION ALL BY NAME ");
          searchObj.data.editorValue = searchObj.data.query;
        }
      } else {
        searchObj.data.query = "";
        searchObj.data.editorValue = "";
      }

      queryEditorRef.value?.setValue(searchObj.data.query);
      if (store.state.zoConfig.query_on_stream_selection === false) {
        handleRunQueryFn();
      } else {
        autoRun.request("filter");
      }
    };

    const customDownloadDialog = ref(false);
    const showDownloadMenu = ref(false);
    const downloadCustomInitialNumber = ref(1);
    const downloadCustomRange = ref(100);
    const downloadCustomRangeOptions = ref([100, 500, 1000, 5000, 10000]);
    const downloadCustomFileName = ref("");
    const downloadCustomFileType = ref("csv");
    // Hover-triggered submenu state for "Download results → CSV/JSON" in the more-options dropdown.
    // Resets automatically when the parent ODropdown closes (via @update:open handler).
    const showDownloadSubmenu = ref(false);
    const { isMobile } = useBreakpoint();
    const isDownloadDisabled = computed(
      () =>
        !searchObj.data.stream.selectedStream?.length ||
        !searchObj.data.queryResults?.hits?.length ||
        (!autoRun.searchAroundActive() && !searchObj.meta.executed?.complete),
    );

    watch(isDownloadDisabled, (disabled) => {
      if (disabled) showDownloadSubmenu.value = false;
    });

    const downloadReason = computed<I18nText | null>(() => {
      if (!autoRun.searchAroundActive() && !searchObj.meta.executed?.complete)
        return queryRunReason.value;
      if (!searchObj.data.stream.selectedStream?.length)
        return t("logs.searchBar.selectStreamBeforeSchedule");
      if (!searchObj.data.queryResults?.hits?.length) return t("logs.searchBar.noDataToDownload");
      return null;
    });
    const customRangeReason = computed<I18nText | null>(() => {
      if (autoRun.searchAroundActive()) return t("search.autoRunSearchAroundActive");
      if (!searchObj.meta.executed?.complete) return queryRunReason.value;
      return null;
    });
    const downloadNote = computed<I18nText | null>(() =>
      !isDownloadDisabled.value && !autoRun.searchAroundActive() && autoRun.engine.isResultsStale()
        ? t("search.queryActions.downloadsShownResults")
        : null,
    );
    const customRangeNote = computed<I18nText | null>(() =>
      !isDownloadDisabled.value && !customRangeReason.value && autoRun.engine.isResultsStale()
        ? t("search.queryActions.downloadsLastRun")
        : null,
    );
    const downloadCustomFileTypeOptions = ref([
      { label: "CSV", value: "csv" },
      { label: "JSON", value: "json" },
    ]);

    // Only a successful fetch is the complete list; pruning on error would drop every favourite.
    const refreshSavedViews = async () => {
      const views = await getSavedViews();
      if (views) pruneFavorites(views.map((view) => view.view_id));
    };

    const loadSavedView = () => {
      if (searchObj.data.savedViews.length == 0) {
        refreshSavedViews();
      }
    };

    const regionFilterMethod = (node, filter) => {
      const filt = filter.toLowerCase();
      return node.label && node.label.toLowerCase().indexOf(filt) > -1;
    };
    const resetRegionFilter = () => {
      regionFilter.value = "";
    };

    const handleRegionsSelection = (item, isSelected) => {
      if (isSelected) {
        const index = searchObj.meta.regions.indexOf(item);
        if (index > -1) {
          searchObj.meta.regions.splice(index, 1);
        }
      } else {
        searchObj.meta.regions.push(item);
      }
    };

    const handleQuickMode = () => {
      searchObj.meta.quickMode = !searchObj.meta.quickMode;
      emit("handleQuickModeChange");
      // The shown rows were fetched with the other field list, so they stay stale until a run.
      autoRun.request("filter");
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

    const runQueryTooltip = computed(() => {
      if (noDataReason.value) return noDataReason.value;
      if (showRunQueryPending.value) return t("search.autoRunPendingDot");
      if (searchObj.meta.liveMode && store.state.zoConfig.auto_query_enabled) {
        return t("search.autoRunEnabled");
      }
      return searchObj.data.stream.selectedStream.length ? null : t("search.selectStreamFirst");
    });

    const handleHistogramMode = () => {};

    const flushEditorValue = () => {
      const currentEditorVal = queryEditorRef.value?.getValue?.();
      if (typeof currentEditorVal === "string") {
        searchObj.data.editorValue = currentEditorVal;
        searchObj.data.query = currentEditorVal;
      }
    };

    const updateFreeTextPreview = useFreeTextPreview(
      searchObj,
      () => store.state.zoConfig,
      () => queryEditorRef.value?.getValue?.() ?? searchObj.data.query,
      t,
    );

    const onEditorUserEdit = (isBlank = false, _wasBlank = false) => {
      recentFocusDismissed = false;
      autoRun.engine.markEditorDirty();
      updateFreeTextPreview();
      recentFocusOpen.value = recentsOpenAfterEdit(
        recentFocusOpen.value,
        recentSearchesEnabled.value && isBlank,
        recentEscaped,
      );
      recentEscaped = false;
    };

    useLogsHistoryRecorder();
    const { enabled: recentSearchesEnabled } = useRecentSearches();
    const recentListActive = ref(false);
    const recentList = useRecentSearchesList("logs", recentListActive);
    const recentQueries = computed(() =>
      recentSearchesEnabled.value ? recentQueryList(recentList.data.value ?? []) : [],
    );
    const recentExamples = computed(() =>
      logsExampleQueries(
        String(searchObj.data.stream.selectedStream?.[0] ?? ""),
        !!searchObj.meta.sqlMode,
      ),
    );

    let lastEditorPointer = 0;
    const noteEditorPointer = () => {
      lastEditorPointer = Date.now();
    };

    function openRecentOnFocus() {
      if (recentFocusDismissed) {
        recentFocusDismissed = false;
        return;
      }
      if (!recentSearchesEnabled.value) return;
      // Full-screen opens it for a click into the editor only, so a scripted focus keeps Esc collapsing.
      if (isFocused.value && Date.now() - lastEditorPointer > EDITOR_POINTER_FOCUS_MS) return;
      recentListActive.value = true;
      const text = String(searchObj.data.editorValue ?? searchObj.data.query ?? "");
      if (isUntouchedLogsQuery(text, !!searchObj.meta.sqlMode)) recentFocusOpen.value = true;
    }

    // Capture phase: the editor's Escape binding stops the event, and that binding must still run.
    const onRecentEditorKeydown = (e: KeyboardEvent) => {
      if (!recentFocusOpen.value) return;
      // In full-screen the first Esc only closes the list; the editor's own Esc would also collapse it.
      if (isFocused.value && e.key === "Escape") {
        recentEscaped = true;
        recentFocusOpen.value = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const text = String(searchObj.data.editorValue ?? searchObj.data.query ?? "");
      routeEditorKeyToRecents(
        e,
        recentFocusRef.value,
        () => {
          recentEscaped = true;
          recentFocusOpen.value = false;
        },
        !text.trim(),
      );
    };

    const openRecentSearches = (status: HistoryStatus | null = null) => {
      if (!recentSearchesEnabled.value) return false;
      recentDrawerRef.value?.show(status);
      return true;
    };

    const restoreRecent = (entry: QueryHistoryEntry, when: RestoreTime, run: boolean) => {
      const orgId = store.state.selectedOrganization.identifier;
      if (entry.source !== "logs") {
        void openRecentOnItsPage(router, entry, when, orgId, run);
        return;
      }
      router
        .push({ path: "/logs", query: logsRouteQuery(entry, when, orgId, false) })
        .finally(() => requestLogsReapply(run));
    };

    const applyRecentExample = (query: string) => {
      searchObj.data.query = query;
      searchObj.data.editorValue = query;
      updateQuery();
      focusEditor();
    };

    const { section: recentFilterSection, pick: pickRecentFilterRow } = useRecentFilterSuggestions(
      "logs",
      {
        active: recentListActive,
        examples: recentExamples,
        run: (entry, when) => restoreRecent(entry, when, true),
        load: (entry, when) => restoreRecent(entry, when, false),
        viewAll: openRecentSearches,
        example: applyRecentExample,
      },
    );

    const onFilterBuilderFocus = () => {
      if (recentSearchesEnabled.value) recentListActive.value = true;
    };

    const cancelRun = () => {
      // Drill down's own queries run outside the search engine, so they are cancelled by the page.
      if (isDrillDownAnalyzing.value) {
        // A user cancel stops auto-refresh from replaying a tick it missed, as the engine's own cancel does.
        autoRun.engine.dropMissedTick();
        emit("cancelDrillDown");
        if (isPageSearchInFlight()) autoRun.engine.cancelGeneration(null, { cause: "user" });
      } else {
        autoRun.engine.cancelGeneration(null, { cause: "user" });
      }
      toast({
        variant: "info",
        message: t("toastMessages.useLogs.runningQueryCancelledSuccessfully"),
      });
    };

    const handleRunQueryFn = (clear_cache = false) => {
      // Shortcuts and the editor's Run reach here without the disabled button.
      if (props.noStreamsInOrg) return;
      flushEditorValue();

      if (
        searchObj.meta.logsVisualizeToggle == "visualize" ||
        searchObj.meta.logsVisualizeToggle == "patterns" ||
        searchObj.meta.logsVisualizeToggle == "build"
      ) {
        emit("handleRunQueryFn", typeof clear_cache === "boolean" ? clear_cache : false);
      } else {
        handleRunQuery(typeof clear_cache === "boolean" ? clear_cache : false);
      }
    };

    // Toggle between Builder and Custom mode in Build tab
    const confirmBuildModeChange = ref(false);

    const onBuildModeToggle = (isBuilderMode: boolean) => {
      const currentlyCustom = !searchObj.meta.buildModeQueryEditorDisabled;

      // Show confirmation when switching from Custom to Builder
      if (currentlyCustom && isBuilderMode) {
        confirmBuildModeChange.value = true;
        return;
      }

      searchObj.meta.buildModeQueryEditorDisabled = isBuilderMode;
      emit("buildModeToggle", !isBuilderMode);
    };

    const confirmBuildModeChangeOk = () => {
      confirmBuildModeChange.value = false;
      searchObj.meta.buildModeQueryEditorDisabled = true;
      emit("buildModeToggle", false); // isCustomMode = false
    };

    const GRID_TABS = ["logs", "drilldown"];
    const AWAY_TABS = ["visualize", "build", "patterns"];
    let scopeWhenGridLeft: LogsSignature | null = null;

    // Build writes its own SQL and SQL/quick mode into the search, which is not a scope move.
    const absorbBuildRewrite = (baseline: LogsSignature): LogsSignature => {
      const { query, sqlMode, quickMode, quickModeFields } = autoRun.readSignature();
      return { ...baseline, query, sqlMode, quickMode, quickModeFields };
    };

    const trackScopeAwayFromGrid = (from: string, to: string): boolean => {
      if (GRID_TABS.includes(from) && AWAY_TABS.includes(to)) {
        scopeWhenGridLeft = autoRun.readSignature();
        return false;
      }
      if (!scopeWhenGridLeft || !AWAY_TABS.includes(from)) return false;
      if (from === "build") scopeWhenGridLeft = absorbBuildRewrite(scopeWhenGridLeft);
      if (!GRID_TABS.includes(to)) return false;
      const baseline = scopeWhenGridLeft;
      scopeWhenGridLeft = null;
      return !sameSignature(autoRun.readSignature(), baseline);
    };

    const onLogsVisualizeToggleUpdate = async (value: any) => {
      // OToggleGroup is controlled (`:model-value`), so refusing to advance
      // here is what keeps the locked Patterns view from becoming active —
      // clicking it opens the upgrade dialog instead of switching.
      if (value === "patterns" && isNonLogsStream.value) return;
      if (value === "patterns" && !patternsAccess.value.allowed) {
        openUpgradeDialog();
        return;
      }

      let tabRunPending: "tab" | "patterns" | null = null;
      if (value === "visualize" && blockWithReason(visualizeReason.value)) return;

      // confirm with user on toggle from visualize to logs (or drill down, which reads the logs results)
      if (
        (value == "logs" || value == "drilldown") &&
        searchObj.meta.logsVisualizeToggle == "visualize"
      ) {
        // cancel all the visualize queries
        cancelVisualizeQueries();

        if (
          searchObj.meta.logsVisualizeDirtyFlag === true ||
          !Object.hasOwn(searchObj.data?.queryResults, "hits") ||
          searchObj.data?.queryResults?.hits?.length == 0
        ) {
          if (searchObj.meta.sqlMode) {
            searchObj.data.queryResults.aggs = undefined;
          }
          tabRunPending = "tab";
          searchObj.meta.logsVisualizeDirtyFlag = false;
        }
      } else if (
        (value == "logs" || value == "drilldown") &&
        searchObj.meta.logsVisualizeToggle == "patterns"
      ) {
        // Switching from patterns to logs - check if we need to fetch logs
        const hasLogs =
          searchObj.data?.queryResults?.hits && searchObj.data.queryResults.hits.length > 0;

        // console.log("[SearchBar] Switching patterns ? logs, hasLogs:", hasLogs);

        // Reset pagination visibility when switching back to logs
        searchObj.meta.resultGrid.showPagination = true;

        if (!hasLogs) {
          tabRunPending = "tab";
        }
      } else if (
        value == "patterns" &&
        (searchObj.meta.logsVisualizeToggle == "logs" ||
          searchObj.meta.logsVisualizeToggle == "visualize" ||
          searchObj.meta.logsVisualizeToggle == "drilldown")
      ) {
        tabRunPending = "patterns";
      } else if (value == "visualize") {
        // validate query
        // return if query is empty and stream is not selected
        if (searchObj.data.query === "" && searchObj?.data?.stream?.selectedStream?.length === 0) {
          showErrorNotification(t("search.queryEmptyToVisualize"));
          return;
        }

        let logsPageQuery = searchObj.data.query;

        // handle sql mode
        if (!searchObj.data.sqlMode) {
          const queryBuild = buildSearch();
          logsPageQuery = queryBuild?.query?.sql ?? "";
        }

        // if multiple sql, then do not allow to visualize
        if (logsPageQuery && Array.isArray(logsPageQuery) && logsPageQuery.length > 1) {
          showErrorNotification(t("search.multipleSqlNotAllowed"));
          return;
        }

        // validate that timestamp column is not used as an alias
        if (!checkTimestampAlias(logsPageQuery)) {
          showErrorNotification(
            t("search.aliasNotAllowed", {
              alias: store.state.zoConfig.timestamp_column || "_timestamp",
            }),
          );
          return;
        }

        // validate sql query that all fields have alias
        if (!allSelectionFieldsHaveAlias(logsPageQuery)) {
          showErrorNotification(t("search.aggregationFieldsNeedAlias"));
          return;
        }

        // cancel all the logs queries
        autoRun.engine.cancelGeneration(null, { cause: "reset" });
      } else if (value == "build") {
        // Only generate SQL query if user is already in SQL mode (Case 3).
        // When SQL mode is OFF (Case 1), BuildQueryPage will set up builder
        // mode with default histogram/count fields and carry over WHERE clause.
        if (searchObj.meta.sqlMode) {
          // Generate query using buildSearch if query is empty or doesn't have SELECT
          if (!searchObj.data.query || searchObj.data.query.toLowerCase().indexOf("select") < 0) {
            const queryBuild = buildSearch();
            const builtQuery = queryBuild?.query?.sql ?? "";
            if (builtQuery) {
              searchObj.data.query = builtQuery;
              searchObj.data.editorValue = builtQuery;
            }
          }
        }

        // Wait for Vue reactivity to process query changes before switching tabs
        await nextTick();

        // Quick mode logic only relevant for SQL mode
        if (searchObj.meta.sqlMode) {
          const isSelectAllQuery = /^\s*select\s+\*\s+from\s+/i.test(searchObj.data.query || "");
          const shouldEnableQuickMode = !searchObj.meta.sqlMode || isSelectAllQuery;
          const isQuickModeDisabled = !searchObj.meta.quickMode;
          const isQuickModeConfigEnabled = store.state.zoConfig.quick_mode_enabled === true;

          if (shouldEnableQuickMode && isQuickModeDisabled && isQuickModeConfigEnabled) {
            searchObj.meta.quickMode = true;
          }
        }
      }
      if (
        trackScopeAwayFromGrid(searchObj.meta.logsVisualizeToggle, value) &&
        isAutoRunActive(store.state.zoConfig ?? {}, searchObj.meta)
      )
        tabRunPending = "tab";
      searchObj.meta.logsVisualizeToggle = value;
      patchUrlViewState();
      if (tabRunPending) autoRun.request(tabRunPending);

      if (searchObj.meta.logsVisualizeToggle === "logs") {
        const hasLogs =
          searchObj.data?.queryResults?.hits && searchObj.data.queryResults.hits.length > 0;

        if (hasLogs) {
          searchObj.data.histogram.chartParams.title = getHistogramTitle();
          searchObj.data.histogram.chartParams.titleParts = getHistogramTitleParts();
        }
      }

      // dispatch resize event
      window.dispatchEvent(new Event("resize"));
    };

    const dashboardPanelDataPageKey = inject("dashboardPanelDataPageKey", "logs");
    const { dashboardPanelData } = useDashboardPanelData(dashboardPanelDataPageKey, t);

    // [START] cancel running queries

    const variablesAndPanelsDataLoadingState =
      inject("variablesAndPanelsDataLoadingState", {}) || {};

    const visualizeSearchRequestTraceIds = computed(() => {
      const searchIds = Object.values(
        variablesAndPanelsDataLoadingState?.searchRequestTraceIds ?? {},
      )
        .filter((item: any) => item.length > 0)
        .flat() as string[];

      // If custom field extraction is in progress, push a dummy trace id so that cancel button is visible.
      if (variablesAndPanelsDataLoadingState?.fieldsExtractionLoading) {
        searchIds.push("fieldExtraction");
      }

      return searchIds;
    });
    const editorWidthToggleFunction = computed(() => {
      if (!searchObj.data.transformType === "function" && isFocused.value) {
        return {
          width: `calc(100 - ${searchObj.config.fnSplitterModel})%`,
          borderBottom: "0.125rem solid var(--color-card-glass-border)",
        };
      } else {
        return {
          width: "100%",
          borderBottom: "none",
        };
      }
    });
    const { traceIdRef, cancelQuery: cancelVisualizeQuery } = useCancelQuery(t);

    const cancelVisualizeQueries = () => {
      // Filter out the dummy id before sending to backend cancel API
      traceIdRef.value = visualizeSearchRequestTraceIds.value.filter(
        (id: any) => id !== "fieldExtraction",
      );

      cancelVisualizeQuery();
    };

    // Watches the pair, on mount too: a saved view can set Timechart while the open stream is
    // already metrics or traces. Sits below every binding the handler reads, since it runs in setup.
    watch(
      () => isNonLogsStream.value && LOGS_ONLY_VIEWS.includes(searchObj.meta.logsVisualizeToggle),
      (stranded) => {
        if (stranded) onLogsVisualizeToggleUpdate("logs");
      },
      { immediate: true },
    );

    const disable = ref(false);

    watch(variablesAndPanelsDataLoadingState, () => {
      const panelsValues = Object.values(variablesAndPanelsDataLoadingState?.panels);
      disable.value = panelsValues.some((item: any) => item === true);
    });

    const iconRight = computed(() => {
      return (
        "img:" +
        getImageURL(isDark.value ? "images/common/function_dark.svg" : "images/common/function.svg")
      );
    });
    const functionToggleIcon = computed(() => {
      return (
        "img:" +
        getImageURL(
          searchObj.data.transformType === "function"
            ? "images/common/function_dark.svg"
            : "images/common/function.svg",
        )
      );
    });
    const addJobScheduler = async () => {
      try {
        // if(searchObj.meta.jobId != ""){
        //   searchObj.meta.jobId = "";
        // }
        if (
          !searchObj.data.stream.selectedStream ||
          searchObj.data.stream.selectedStream.length === 0
        ) {
          toast({
            variant: "error",
            message: t("logs.searchBar.selectStreamBeforeSchedule"),
          });
          return;
        }
        if (searchObj.meta.jobId != "") {
          toast({
            variant: "error",
            message: t("search.jobAlreadyScheduled"),
          });
          return;
        }
        if (
          searchObj.meta.jobRecords > 100000 ||
          searchObj.meta.jobRecords == 0 ||
          searchObj.meta.jobRecords < 0
        ) {
          toast({
            variant: "error",
            message: t("search.jobSchedulerRange"),
          });
          return;
        }

        searchSchedulerJob.value = false;
        searchObj.meta.showSearchScheduler = false;
        const snapshot = guardJobSnapshot.value;
        guardJobSnapshot.value = null;
        await getJobData(false, snapshot);
      } catch (e) {
        if (e?.response?.status === 403) return;
        toast({
          variant: "error",
          message: e?.response?.data?.message
            ? raw(e.response.data.message)
            : t("search.errorAddingJob"),
        });
      }
    };

    const guardJobSnapshot = ref<any>(null);

    const createScheduleJob = () => {
      if (blockWithReason(scheduleJobReason.value)) return;
      guardJobSnapshot.value = null;
      searchSchedulerJob.value = true;
      searchObj.meta.jobRecords = 100;
    };

    const openGuardSearchJob = (snapshot: any) => {
      guardJobSnapshot.value = snapshot;
      searchSchedulerJob.value = true;
      searchObj.meta.jobRecords = 100;
    };

    // ── Create alert from this search ────────────────────────────────────
    // Stated up front rather than as a toast after the click: a control that
    // explains why it is unavailable beats a dead-end action.
    const createAlertDisabledReason = computed(() => {
      if (!searchObj.data.stream.selectedStream?.length) {
        return t("logs.searchBar.selectStreamBeforeSchedule");
      }
      return persistReasonText(isPatternsTab.value ? "patterns" : "logs", "create-alert");
    });
    const createAlertNote = computed(() =>
      createAlertDisabledReason.value
        ? null
        : unrunQueryNote(isPatternsTab.value ? "patterns" : "logs", "create-alert"),
    );

    /**
     * This page's contribution to alert creation: a plain snapshot of searchObj
     * in, an AlertPrefill out. The resolved SQL comes from buildSearch's
     * read-only mode — the same query the backend runs, so the alert cannot
     * drift from what the user is looking at. ignoreQuickMode is on because
     * quick mode narrows the SELECT list for display, which is meaningless when
     * only the row count matters.
     */
    const buildLogsAlertPrefill = () => {
      const held = isFilterHeld(searchObj, store.state.zoConfig);
      const payload = buildSearch(true, true, held ? "" : undefined);
      // An org that encodes SQL gets it base64 here; the adapter reads SQL text.
      const sql = payload?.query?.sql ?? "";
      const resolvedSql = payload?.encoding === "base64" ? b64DecodeUnicodeSafe(sql) : sql;

      return buildPrefillFromLogs(
        logsAlertSnapshot(searchObj, resolvedSql, store.state.timezone, held),
      );
    };

    // On the patterns tab the alert is about patterns, so the patterns adapter
    // takes over — which is what surfaces the include/exclude-all control in the
    // confirm dialog. Same menu item either way; the source just changes.
    const isPatternsTab = computed(() => searchObj.meta.logsVisualizeToggle === "patterns");

    const createAlertSource = computed(() => (isPatternsTab.value ? "patterns" : "logs"));

    const buildAlertPrefill = (options: AlertBuildOptions = {}) =>
      isPatternsTab.value ? buildPatternsAlertPrefill(options) : buildLogsAlertPrefill();

    const openSearchInspectDialog = () => {
      searchInspectTraceId.value = "";
      searchInspectDialog.value = true;
    };

    const navigateToSearchInspect = () => {
      const traceId = searchInspectTraceId.value.trim();
      if (!traceId) return;
      router.push({
        name: "searchJobInspector",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          trace_id: traceId,
        },
      });
    };

    const checkQuery = (query) => {
      const jobQuery = router.currentRoute.value.query.query;
      if (jobQuery == b64EncodeUnicode(query)) {
        return true;
      }
      return false;
    };
    const checkFnQuery = (fnQuery) => {
      const jobFnQuery = router.currentRoute.value.query.functionContent;
      if (jobFnQuery == b64EncodeUnicode(fnQuery)) {
        return true;
      }
      return false;
    };

    const updateTransforms = () => {
      updateEditorWidth();
    };

    const selectTransform = (item: any, isSelected: boolean) => {
      if (searchObj.data.transformType === "function") {
        populateFunctionImplementation(item, isSelected);
      }

      if (typeof item === "object")
        searchObj.data.selectedTransform = {
          ...item,
          type: searchObj.data.transformType,
        };
    };

    const updateEditorWidth = () => {
      if (searchObj.data.transformType) {
        if (searchObj.meta.showTransformEditor) {
          searchObj.config.fnSplitterModel = 60;
        } else {
          searchObj.config.fnSplitterModel = 100;
        }
      } else {
        searchObj.config.fnSplitterModel = 100;
      }
    };
    //so if it is active we need light this is fixed
    //if it is inactive we will be having 2 conditions
    //1. if dark mode show light color
    //2.if light mode show dark color
    const visualizeIcon = computed(() => {
      return searchObj.meta.logsVisualizeToggle === "visualize"
        ? getImageURL("images/common/visualize_icon_light.svg")
        : isDark.value
          ? getImageURL("images/common/visualize_icon_light.svg")
          : getImageURL("images/common/visualize_icon_dark.svg");
    });
    const histogramIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/bar_chart_histogram_light.svg")
        : getImageURL("images/common/bar_chart_histogram.svg");
    });
    const sqlIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/hugeicons_sql_light.svg")
        : getImageURL("images/common/hugeicons_sql.svg");
    });
    const quickModeIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/quick_mode_light.svg")
        : getImageURL("images/common/quick_mode.svg");
    });
    const searchHistoryIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/search_history_light.svg")
        : getImageURL("images/common/search_history.svg");
    });
    const downloadTableIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/download_table_light.svg")
        : getImageURL("images/common/download_table.svg");
    });
    const customRangeIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/custom_range_light.svg")
        : getImageURL("images/common/custom_range.svg");
    });
    const createScheduledSearchIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/create_scheduled_search_light.svg")
        : getImageURL("images/common/create_scheduled_search.svg");
    });
    const listScheduledSearchIcon = computed(() => {
      return isDark.value
        ? getImageURL("images/common/list_scheduled_search_light.svg")
        : getImageURL("images/common/list_scheduled_search.svg");
    });

    // [END] cancel running queries

    // [START] explain query functionality
    const openExplainDialog = () => {
      if (searchObj.data.query && searchObj.data.query.trim() !== "") {
        queryPlanMounted.value = true;
        showExplainDialog.value = true;
        // A failed chunk closes the dialog state and refocuses the menu once Vue has reported it; the next Explain retries.
        loadQueryPlanDialog().catch(() =>
          setTimeout(() => {
            // A second click, or leaving the page, already dealt with this failure.
            if (!queryPlanMounted.value) return;
            showExplainDialog.value = false;
            queryPlanMounted.value = false;
            showErrorNotification(t("emptyState.loadError.reloadPage"));
            document
              .querySelector<HTMLElement>('[data-test="logs-search-bar-more-options-btn"]')
              ?.focus();
          }),
        );
      }
    };
    // Refocusing the menu trigger opens its tooltip over the dialog, eating the first click.
    const keepFocusInExplainDialog = (event: Event) => {
      if (showExplainDialog.value) event.preventDefault();
    };
    // [END] explain query functionality

    // [START] query editor placeholder overlay
    const _streamFields = computed(() => searchObj.data.stream.selectedStreamFields ?? []);
    const _fieldValues = computed(() => props.fieldValues ?? {});
    const _sqlMode = computed(() => searchObj.meta.sqlMode);
    const _noStream = computed(() => !searchObj.data.stream.selectedStream.length);
    const showEditorPlaceholder = computed(
      () =>
        searchObj.data.editorValue == "" &&
        searchObj.meta.queryEditorPlaceholderFlag &&
        !searchObj.meta.nlpMode &&
        !showFilterBuilder.value &&
        !recentFocusOpen.value,
    );
    const { placeholder: editorPlaceholder, examples: editorExamples } = useQueryPlaceholder(
      _streamFields,
      _fieldValues,
      _sqlMode,
      _noStream,
      t,
      {
        freeText: true,
        enabled: showEditorPlaceholder,
        // A getter, so the text follows the refusal state instead of freezing at setup.
        get noStreamText() {
          return streamListDeniedMessage.value?.title;
        },
      },
    );
    // [END] query editor placeholder overlay

    const { placeholder: vrlPlaceholder } = useVrlPlaceholder();

    // [START] typewriter placeholder for AI query input
    const aiQueryPlaceholderPrompts = computed(() => [
      t("search.askAIPlaceholderRotation.one"),
      t("search.askAIPlaceholderRotation.two"),
      t("search.askAIPlaceholderRotation.three"),
      t("search.askAIPlaceholderRotation.four"),
    ]);
    const { placeholder: aiQueryPlaceholder } = useTypewriterPlaceholder(aiQueryPlaceholderPrompts);
    // [END] typewriter placeholder for AI query input

    return {
      autoRun,
      saveViewReason,
      saveViewNote,
      shareReason,
      scheduleJobReason,
      scheduleJobNote,
      visualizeReason,
      isGridInFlight,
      showRunQueryPending,
      visualizeRunPending,
      panelRunPending,
      isRunQueryCancelShown,
      blockWithReason,
      flushEditorValue,
      onEditorUserEdit,
      cancelRun,
      markZoom,
      openGuardSearchJob,
      t,
      store,
      router,
      fnEditorRef,
      searchObj,
      queryEditorRef,
      focusEditor,
      dismissRecentFocus,
      syntaxGuideRef,
      confirmDialogVisible,
      confirmCallback,
      showDownloadSubmenu,
      downloadReason,
      isMobile,
      isDownloadDisabled,
      customRangeReason,
      downloadNote,
      customRangeNote,
      refreshTimes: searchObj.config.refreshTimes,
      refreshTimeChange,
      updateQueryValue,
      updateDateTime,
      showConfirmDialog,
      showSavedViewConfirmDialog,
      cancelConfirmDialog,
      confirmDialogOK,
      updateQuery,
      showRanQuery,
      downloadLogs,
      saveFunction,
      resetFunctionContent,
      resetEditorLayout,
      populateFunctionImplementation,
      functionModel,
      functionOptions,
      filterFn,
      refreshData,
      handleRunQuery,
      handleRunQueryFn,
      onQueryEditorFocus,
      handleQueryEditorBlur,
      queryEditorBoxRef,
      recentFocusRef,
      recentDrawerRef,
      recentFocusOpen,
      recentFilterSection,
      pickRecentFilterRow,
      onFilterBuilderFocus,
      recentQueries,
      streamsSearchFullText,
      valuesWindow,
      recentExamples,
      onRecentEditorKeydown,
      noteEditorPointer,
      openRecentSearches,
      restoreRecent,
      applyRecentExample,
      autoCompleteKeywords,
      autoCompleteSuggestions,
      effectiveKeywords,
      resolveFieldValues,
      effectiveSuggestions,
      filterBuilderOn,
      toggleFilterBuilder,
      showFilterBuilder,
      aiAccess,
      aiButtonShown,
      aiButtonRight,
      relatedNote,
      relatedNoteRight,
      openAiFromBuilder,
      filterBuilderToggleRight,
      filterBuilderFields,
      filterBuilderRef,
      activateFilterBuilder,
      loadFilterBuilderValues,
      onFilterBuilderQuery,
      onFilterBuilderEnterCommit,
      onRefreshIntervalUpdate,
      updateTimezone,
      dateTimeRef,
      fnSavedView,
      applySavedView,
      savedViewsDropdownOpen,
      onSavedViewsDropdownOpenChange,
      isSavedViewAction,
      // Saved-view OForm (schema returned from setup() so the Options-API
      // template resolves :schema; a bare import would be out of scope).
      savedViewSchema,
      savedViewDefaults,
      savedViewFormRef,
      handleSavedView,
      deleteSavedViews,
      deleteViewID,
      deleteViewName,
      confirmDelete,
      confirmOverwrite,
      overwriteViewName,
      requestUpdateSavedView,
      confirmOverwriteSavedView,
      cancelOverwriteSavedView,
      savedViewDropdownModel,
      moreOptionsDropdownModel,
      fnSavedFunctionDialog,
      // Saved-function OForm (owner pattern, Rule ③): the form is created with
      // useOForm and handed to <OForm :form>; `savedFunctionMode` is a reactive
      // form.useStore read of `isSavedFunctionAction` that drives the dialog v-if.
      savedFunctionForm,
      savedFunctionMode,
      savedFunctionSchema,
      savedFunctionDefaults,
      functionToUpdateName,
      functionUpdateConfirm,
      executeFunctionUpdate,
      shareURL,
      showSearchHistoryfn,
      getImageURL,
      resetFilters,
      customDownloadDialog,
      downloadCustomInitialNumber,
      downloadCustomRange,
      downloadCustomRangeOptions,
      buildSearch,
      confirmSavedViewDialogVisible,
      handleFavoriteSavedView,
      favoriteViews,
      appliedSavedViewId,
      onUtilitiesMenuOpenChange,
      utilitiesMenuOpen,
      loadSavedView,
      config,
      patternsAccess,
      isNonLogsStream,
      scheduledSearchAccess,
      openUpgradeDialog,
      handleRegionsSelection,
      handleQuickMode,
      handleHistogramMode,
      regionFilterMethod,
      regionFilterRef,
      regionFilter,
      superClusterLocked,
      runButtonTone,
      superClusterLockedReason,
      resetRegionFilter,
      cancelQuery,
      onLogsVisualizeToggleUpdate,
      onBuildModeToggle,
      confirmBuildModeChange,
      confirmBuildModeChangeOk,
      visualizeSearchRequestTraceIds,
      disable,
      cancelVisualizeQueries,
      isFocused,
      editorContainerRef,
      editorFullscreenStyle,
      toggleEditorFullscreen,

      editorWidthToggleFunction,
      fnParsedSQL,
      fnUnparsedSQL,
      iconRight,
      functionToggleIcon,
      searchSchedulerJob,
      autoSearchSchedulerJob,
      addJobScheduler,
      routeToSearchSchedule,
      createScheduleJob,
      buildAlertPrefill,
      createAlertSource,
      createAlertDisabledReason,
      createAlertNote,
      searchInspectDialog,
      searchInspectTraceId,
      openSearchInspectDialog,
      navigateToSearchInspect,
      searchTerm,
      filteredFunctionOptions,
      updateSavedViews,
      checkQuery,
      checkFnQuery,
      transformsExpandState,
      transformsLabel,
      transformIcon,
      transformTypes,
      filteredTransformOptions,
      updateTransforms,
      selectTransform,
      showFunctionEditor,
      isVrlEditorDisabled,
      closeSocketWithError,
      histogram_svg,
      visualizeIcon,
      histogramIcon,
      sqlIcon,
      quickModeIcon,
      searchHistoryIcon,
      downloadTableIcon,
      customRangeIcon,
      createScheduledSearchIcon,
      listScheduledSearchIcon,
      getColumnNames,
      getSearchObj,
      toggleHistogram,
      createSavedViews,
      downloadCustomFileName,
      downloadCustomFileType,
      downloadCustomFileTypeOptions,
      showDownloadMenu,
      // Expose additional functions for testing
      updateAutoComplete,
      handleEscKey,
      getFieldList,
      buildStreamQuery,
      updateEditorWidth,
      showExplainDialog,
      queryPlanMounted,
      queryPlanDialogRef,
      isExplainQuery,
      openExplainDialog,
      keepFocusInExplainDialog,
      vrlEditorNlpMode,
      shouldMoveShareToMenu,
      toolbarLeftRef,
      toolbarRightRef,
      shouldHideToolbarButtonText,
      toolbarToggleIconOnly,
      toolbarMoveResetToMenu,
      toolbarToggleAsDropdown,
      toolbarToggleDropdownIconOnly,
      isPinned,
      togglePin,
      pinSyntaxGuideIconOnly,
      showPinnedHistogram,
      showPinnedSqlMode,
      isSqlModeDisabled,
      setSqlMode,
      showPinnedQuickMode,
      showPinnedFunctionEditor,
      showPinnedSavedViews,
      showPinnedSyntaxGuide,
      toggleViewOptions,
      currentToggleOption,
      toggleLiveMode,
      liveModeDescription,
      noDataReason,
      noDataReasonDetail,
      runQueryTooltip,
      aiQueryPlaceholder,
      editorPlaceholder,
      editorExamples,
      showEditorPlaceholder,
      vrlPlaceholder,
      patternsState,
      cancelPatterns,
    };
  },
  computed: {
    addSearchTerm() {
      return this.searchObj.data.stream.addToFilter;
    },
    removeFieldTerm() {
      return this.searchObj.data.stream.removeFilterField;
    },
    toggleTransformEditor() {
      return this.searchObj.meta.showTransformEditor;
    },
    confirmMessage() {
      return this.t("logs.searchBar.confirmUpdateFunction");
    },
    confirmMessageSavedView() {
      return this.t("logs.searchBar.confirmUpdateSavedViewMsg");
    },
    resetFunction() {
      return this.searchObj.data.tempFunctionName;
    },
    resetFunctionDefinition() {
      return this.searchObj.data.tempFunctionContent;
    },
  },
  watch: {
    addSearchTerm() {
      if (this.searchObj.data.stream.addToFilter != "") {
        this.flushEditorValue();
        // Never split the query on "|": the legacy "function | where" syntax is gone,
        // and the split is quote-unaware, so a pipe inside a term such as
        // match_all('text | error') would corrupt the query when a filter is added.
        const currentQuery = [this.searchObj.data.query];
        const { parts: queries, ops: unionOps } = splitUnion(currentQuery[0]);

        // Iterate over each part
        queries.forEach((query, index) => {
          let filter = this.searchObj.data.stream.addToFilter;

          if (this.searchObj.meta.sqlMode == true) {
            if (unionOps.length === 0 && this.searchObj.data.stream.selectedStream.length > 1) {
              const parsedSQL = this.fnParsedSQL();
              const streamPrefix: string =
                parsedSQL.from[0].as != null ? parsedSQL.from[0].as : parsedSQL.from[0].table;
              filter = qualifyFieldConditions(filter, streamPrefix);
            }

            // Replace an existing condition for this field, or append if none.
            // Append mode (a row's Include / Exclude the field's picks cannot take) skips the replace.
            const appendOnlySQL = this.searchObj.data.stream.addToFilterMode === "append";
            const fieldNameSQL = appendOnlySQL ? null : getFieldFromExpression(filter);
            const replaced = fieldNameSQL
              ? replaceInOuterWhere(query, (piece) =>
                  hasFieldCondition(piece, fieldNameSQL)
                    ? replaceExistingFieldCondition(piece, fieldNameSQL, filter)
                    : null,
                )
              : null;
            query = replaced ?? appendSqlFilter(query, filter);
            currentQuery[0] = query;
          } else {
            const appendOnly = this.searchObj.data.stream.addToFilterMode === "append";
            const fieldName = appendOnly ? null : getFieldFromExpression(filter);
            if (fieldName && hasFieldCondition(currentQuery[0], fieldName)) {
              currentQuery[0] = replaceExistingFieldCondition(currentQuery[0], fieldName, filter);
            } else {
              const streams = this.searchObj.data.stream.selectedStream;
              currentQuery[0] = appendConjunct(
                currentQuery[0],
                filter,
                streams,
                buildFilterContext(this.searchObj, this.store.state.zoConfig),
              );
            }
          }

          // this.searchObj.data.query = currentQuery[0];
          queries[index] = currentQuery[0];
        });

        this.searchObj.data.query = queries.reduce(
          (sql, branch, index) =>
            index === 0 ? branch : `${sql} ${unionOps[index - 1]} ${branch}`,
          "",
        );
        this.searchObj.data.editorValue = this.searchObj.data.query;
        this.searchObj.data.stream.addToFilter = "";
        this.searchObj.data.stream.addToFilterMode = "replace";
        if (this.queryEditorRef?.setValue) this.queryEditorRef.setValue(this.searchObj.data.query);
        this.autoRun.request("filter");
      }
    },
    removeFieldTerm(fieldName: string) {
      if (!fieldName) return;
      this.flushEditorValue();
      let newValue: string;
      if (this.searchObj.meta.sqlMode) {
        try {
          const parsed = this.fnParsedSQL();
          if (parsed?.where) {
            const newWhere = removeFieldFromWhereAST(parsed.where, fieldName);
            newValue = this.fnUnparsedSQL({
              ...parsed,
              where: newWhere,
            }).replaceAll("`", '"');
          } else {
            newValue = this.searchObj.data.editorValue;
          }
        } catch (e) {
          console.log("Error removing field condition from SQL:", e);
          newValue = removeFieldCondition(this.searchObj.data.editorValue, fieldName);
        }
      } else {
        newValue = removeFieldCondition(this.searchObj.data.editorValue, fieldName);
      }
      this.searchObj.data.editorValue = newValue;
      this.searchObj.data.query = newValue;
      this.searchObj.data.stream.removeFilterField = "";
      if (this.queryEditorRef?.setValue) this.queryEditorRef.setValue(newValue);
      this.autoRun.request("filter");
    },
    toggleTransformEditor(newVal) {
      if (newVal == false) {
        this.searchObj.config.fnSplitterModel = 100;
      } else {
        this.searchObj.config.fnSplitterModel = 60;
      }

      this.resetEditorLayout();
    },
    resetFunction(newVal) {
      if (newVal == "" && store && !store?.state?.savedViewFlag) {
        this.resetFunctionContent();
        this.autoRun.request("function");
      }
    },
    resetFunctionDefinition(newVal) {
      if (newVal == "") this.resetFunctionContent();
    },
  },
});
</script>

<style scoped>
/* ── .logs-search-bar-component: the root modifier this file puts on its own
   wrapper. The rest of the former global block (18 nested rules — .reset-filters,
   .toggle-container, .ddlWrapper/.listWrapper, .savedview-dropdown, #logsQueryEditor,
   #fnEditor, the legacy `> .row` rules, …) targeted DOM that no longer exists
   and was deleted rather than moved. */
.logs-search-bar-component {
  height: 100%;
  overflow: visible;
}

.logs-search-bar-component .download-logs-btn {
  border-radius: var(--radius-default);
  transition: all 0.2s ease;
}

.logs-search-bar-component .query-editor-container {
  height: calc(100% - 2.9rem) !important;
}

@media (max-width: 47.99rem) {
  .logs-search-bar-component .query-editor-container {
    height: calc(100% - 5rem) !important;
  }
}

/* padding-left intentionally outranks the `px-1` utility on this button — that
   is the pre-existing computed result. */
.logs-search-bar-component .region-dropdown-btn {
  text-transform: capitalize;
  font-weight: 600;
  font-size: var(--text-xs);
  padding-left: 0.5rem;
  height: 2rem;
  padding-top: 0.1875rem;
  border-radius: var(--radius-default);
}

/* keep(lib-override:o2): .saved-view-item is rendered by the FunctionSelector
   child component, so it needs :deep(). The !important outranks the
   px-3/py-2 utilities FunctionSelector puts on the same node. */
.logs-search-bar-component :deep(.saved-view-item) {
  padding: 0.125rem 0.25rem !important;
}

/* Query editor placeholder text styling is global (styles/tailwind.css) —
   shared with traces, RUM sessions, RUM error tracking, and alerts. */
</style>
