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
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- hover and focus only reveal the panel bar buttons, which carry the actions -->
  <div
    class="flex h-full flex-col overflow-hidden"
    :class="kioskFailed ? 'outline-status-error-text outline-2 -outline-offset-2' : undefined"
    :data-kiosk-failed="kiosk ? (kioskFailed ? 'true' : 'false') : undefined"
    @mouseover="() => (isCurrentlyHoveredPanel = true)"
    @mouseleave="() => (isCurrentlyHoveredPanel = false)"
    @focusin="onPanelFocusIn"
    @focusout="onPanelFocusOut"
    :data-test="`dashboard-panel-container`"
    :data-test-panel-id="props.data.id"
    :data-test-panel-title="props.data.title"
    :data-panel-type="props.data.type"
    data-assistant-source-scope=""
  >
    <div
      :class="{
        'shrink-0': !viewOnly && !simplifiedPanelView,
        'drag-allow': !viewOnly && !simplifiedPanelView,
      }"
    >
      <PanelBar
        class="@container/panelbar w-full flex-nowrap"
        :class="{
          'border-b-transparent': isPanelLoading,
          'bg-status-error-bg!': kioskFailed,
        }"
        data-test="dashboard-panel-bar"
      >
        <OIcon
          v-if="!viewOnly && !simplifiedPanelView && layoutMode !== 'view'"
          name="drag-indicator"
          size="sm"
          class="shrink-0"
          data-test="dashboard-panel-drag"
        />
        <!-- me-5 is a truncation MARGIN, not decoration. The spacer after this
             collapses to nothing once the title fills the bar, so an ellipsised
             title otherwise ends flush against the first control and reads as
             running into it. The margin is outside the overflow box, so the
             ellipsis always lands a gap short of the icons. A title that fits is
             unaffected — the spacer just absorbs 1.25rem less. -->
        <!-- Curated tiles sit six to a row: they wrap at every width and keep two lines so a row's values stay level. -->
        <!-- One line; next to notice chips it holds ~40% of the bar so the chip squeezes nothing but the spacer. -->
        <!-- shrink-[1000]: at factor 1 a long title still hands a fraction of a pixel of its cut to the freshness label, which ellipsises it to "no…". -->
        <OTruncatedText
          as="div"
          class="text-compact text-text-heading me-5 shrink-[1000] font-medium tracking-[0.02em] @max-[22rem]/panelbar:me-1"
          :class="[
            curatedTile ? 'me-1! line-clamp-2 min-h-[2lh] whitespace-normal!' : undefined,
            titleMeta ? 'me-2!' : undefined,
            showInlineDescription ? 'me-0.5!' : undefined,
            hasNoticeChips
              ? 'min-w-[min(10rem,40%)]! @max-[12rem]/panelbar:min-w-[35%]!'
              : undefined,
          ]"
          data-test="dashboard-panel-header"
        >
          {{ panelTitle }}
        </OTruncatedText>
        <OButton
          v-if="showInlineDescription"
          variant="ghost"
          size="icon-xs"
          icon-left="info-outline"
          class="shrink-0"
          :class="titleMeta ? 'me-2' : 'me-5'"
          :aria-label="t('dashboard.description')"
          data-test="dashboard-panel-title-description-info"
        >
          <OTooltip side="bottom" align="start" max-width="13.75rem">
            <template #content
              ><div class="whitespace-pre-wrap">{{ props.data.description }}</div></template
            >
          </OTooltip>
        </OButton>
        <span
          v-if="titleMeta"
          class="text-2xs text-text-secondary me-5 shrink-0 font-normal whitespace-nowrap"
          data-test="dashboard-panel-header-meta"
          >{{ titleMeta }}</span
        >
        <!-- Icon-only on a narrow bar and gone on a tiny one: the dimmed body and page banner still say it is stale. -->
        <OTag
          v-if="curatedBadge"
          variant="amber-soft"
          size="sm"
          class="shrink-0 @max-[8rem]/panelbar:hidden"
          data-test="dashboard-panel-curated-badge"
          :aria-label="curatedBadgeText"
        >
          <!-- One wrapper, because a child-mode tooltip binds to its previous sibling element. -->
          <span class="inline-flex items-center" data-test="dashboard-panel-curated-badge-label">
            <span class="hidden @min-[32rem]/panelbar:inline">{{ curatedBadgeText }}</span>
            <OIcon name="schedule" size="xs" class="@min-[32rem]/panelbar:hidden" />
          </span>
          <OTooltip :content="curatedBadgeTooltip" side="bottom" />
        </OTag>
        <!-- A note the injected result carries about itself, such as the public view's retained or truncated data. -->
        <OTag
          v-if="injectedNotice"
          variant="default-soft"
          size="sm"
          class="shrink-0 @max-[8rem]/panelbar:hidden"
          data-test="dashboard-panel-injected-notice"
        >
          {{ injectedNotice }}
        </OTag>
        <OTag
          v-if="
            !kiosk &&
            exemplarsEligible &&
            exemplarsOn &&
            PanleSchemaRendererRef?.exemplarsStatus === 'empty'
          "
          variant="default-soft"
          size="sm"
          class="shrink-0"
          data-test="dashboard-panel-exemplars-empty"
          :aria-label="t('dashboard.exemplars.empty')"
        >
          <span class="hidden @min-[32rem]/panelbar:inline">{{
            t("dashboard.exemplars.empty")
          }}</span>
          <span class="@min-[32rem]/panelbar:hidden">{{
            t("dashboard.exemplars.emptyShort")
          }}</span>
          <OTooltip :content="t('dashboard.exemplars.empty')" side="bottom" />
        </OTag>
        <div class="flex-1" />

        <!-- HOVER-REVEALED CONTROLS (this button through the fullscreen one).
             They are hidden, never unmounted: dropping them from the layout on
             mouseleave handed their width back to the title, which then
             re-truncated at a different point every time the pointer entered or
             left the panel. Reserving the space keeps ONE truncation point —
             `invisible` also drops them from the tab order and the a11y tree, so
             hidden controls stay unreachable. -->
        <!-- Show Legends button (hidden when the chart has no data) -->
        <OButton
          :class="hoverRevealClass"
          v-if="
            props.showLegendsButton &&
            !isDataView &&
            !PanleSchemaRendererRef?.noData &&
            ![
              'table',
              'html',
              'markdown',
              'custom_chart',
              'geomap',
              'maps',
              'heatmap',
              'metric',
              'gauge',
              'bar-gauge',
              'treemap',
              'sunburst',
              'funnel',
              'node-graph',
              'alert-list',
              'flame-graph',
              'boxplot',
              'logs',
            ].includes(props.data.type)
          "
          variant="ghost"
          size="icon"
          @click="showLegendsDialog = true"
          icon-left="format-list-bulleted"
          data-test="dashboard-show-legends-btn"
        >
          <OTooltip
            :content="t('dashboard.panelContainer.showLegends')"
            side="bottom"
            align="end"
          />
        </OButton>

        <!-- Add Annotations button -->
        <OButton
          :class="hoverRevealClass"
          v-if="
            !isDataView &&
            !viewOnly &&
            !simplifiedPanelView &&
            [
              'area',
              'area-stacked',
              'bar',
              'line',
              'scatter',
              'stacked',
              'state-timeline',
            ].includes(props.data.type) &&
            PanleSchemaRendererRef?.checkIfPanelIsTimeSeries === true
          "
          variant="ghost"
          size="icon"
          @click="PanleSchemaRendererRef?.toggleAddAnnotationMode()"
          data-test="panel-schema-renderer-annotation-button"
        >
          <OIcon
            :name="PanleSchemaRendererRef?.isAddAnnotationMode ? 'cancel' : 'bookmark-add'"
            size="sm"
          />
          <OTooltip
            :content="
              PanleSchemaRendererRef?.isAddAnnotationMode
                ? t('dashboard.panelContainer.exitAnnotationsMode')
                : t('dashboard.panelContainer.addAnnotations')
            "
            side="bottom"
            align="end"
          />
        </OButton>

        <ExemplarToggle
          v-if="exemplarsEligible && !viewOnly && !isDataView"
          :class="exemplarToggleAtRest && !isLayoutEditing ? '' : hoverRevealClass"
          :on="exemplarsOn"
          :loading="PanleSchemaRendererRef?.exemplarsStatus === 'loading'"
          :count="PanleSchemaRendererRef?.exemplarsCount ?? 0"
          data-test="dashboard-panel-exemplars-toggle"
          @toggle="setExemplarOverride(!exemplarsOn)"
        />
        <OButton
          v-if="!viewOnly && !simplifiedPanelView && props.data.description != ''"
          :class="hoverRevealClass"
          variant="ghost"
          size="icon"
          icon-left="info-outline"
          :aria-label="t('dashboard.description')"
          data-test="dashboard-panel-description-info"
        >
          <OTooltip side="bottom" align="end" max-width="13.75rem">
            <template #content
              ><div class="whitespace-pre-wrap">{{ props.data.description }}</div></template
            >
          </OTooltip>
        </OButton>
        <OButton
          :class="hoverRevealClass"
          v-if="!viewOnly && !simplifiedPanelView"
          variant="ghost"
          size="icon"
          @click="onPanelModifyClick('ViewPanel')"
          data-test="dashboard-panel-fullscreen-btn"
          icon-left="fullscreen"
        >
          <OTooltip side="bottom" :content="t('panel.fullScreen')" shortcut-id="panelView" />
        </OButton>
        <OBadge
          v-if="kioskStale"
          variant="error-soft"
          size="sm"
          icon="cloud-off"
          class="shrink-0"
          data-test="dashboard-panel-kiosk-stale"
          >{{ t("dashboard.kiosk.panelStale") }}</OBadge
        >
        <OButton
          v-if="dependentAdHocVariable && !kiosk"
          variant="ghost-warning"
          size="icon"
          @click="showViewPanel = true"
          data-test="dashboard-panel-dependent-adhoc-variable-btn"
          icon-left="warning"
        >
          <OTooltip
            side="bottom"
            align="end"
            max-width="13.75rem"
            :content="t('dashboard.panelContainer.dependentAdhocVariableWarning')"
          />
        </OButton>
        <OButton
          v-if="PanleSchemaRendererRef?.failedAnnotationSources?.length"
          variant="ghost"
          size="icon"
          icon-left="error-outline"
          class="shrink-0"
          data-test="dashboard-panel-annotation-source-error"
          :aria-label="failedAnnotationSourcesLabel"
        >
          <OTooltip
            side="bottom"
            align="end"
            max-width="15rem"
            :content="failedAnnotationSourcesLabel"
          />
        </OButton>
        <OButton
          v-if="PanleSchemaRendererRef?.truncatedAnnotationSources?.length"
          variant="ghost"
          size="icon"
          icon-left="info-outline"
          class="shrink-0"
          data-test="dashboard-panel-annotation-source-truncated"
          :aria-label="truncatedAnnotationSourcesLabel"
        >
          <OTooltip
            side="bottom"
            align="end"
            max-width="15rem"
            :content="truncatedAnnotationSourcesLabel"
          />
        </OButton>
        <!-- show error here -->
        <!-- The title gives way first; this clips only past the title's floor, so refresh and the menu always stay in the panel. -->
        <!-- On a wall screen only a failure may draw the eye; the failed panel says so in its body. -->
        <PanelErrorButtons
          v-if="!kiosk"
          class="min-w-0 shrink-[0.001] overflow-x-clip"
          :error="errorData"
          :maxQueryRangeWarning="maxQueryRangeWarning"
          :limitNumberOfSeriesWarningMessage="limitNumberOfSeriesWarningMessage"
          v-bind="panelNoticeProps"
          :sparklineWarning="sparklineWarning"
          :isCachedDataDifferWithCurrentTimeRange="isCachedDataDifferWithCurrentTimeRange"
          :isPartialData="isPartialData"
          :isPanelLoading="isPanelLoading"
          :lastTriggeredAt="lastTriggeredAt"
          :viewOnly="viewOnly"
          :exemplarError="exemplarErrorMessage"
          :canEdit="canEditFromNotice"
          :canInspect="canInspectFromNotice"
          :canRefresh="canRefreshFromNotice"
          @retry-exemplars="PanleSchemaRendererRef?.retryExemplars()"
          @open-inspector="showViewPanel = true"
          @edit-panel="onNoticeEditPanel"
          @refresh-panel="onRefreshPanel(false)"
        />
        <OButton
          v-if="!viewOnly && !simplifiedPanelView && !isLayoutEditing"
          :variant="variablesDataUpdated || isTimeRangeWaiting ? 'ghost-warning' : 'ghost'"
          size="icon"
          @click="() => onRefreshPanel(false)"
          :aria-label="t('panel.refreshPanel')"
          data-test="dashboard-panel-refresh-panel-btn"
          :disabled="isPanelLoading"
          icon-left="refresh"
        >
          <OTooltip :content="refreshTooltip" />
        </OButton>
        <ODropdown
          v-if="assistantMenuItemsShown || exploreMenuItemsShown || queryHandoff"
          side="bottom"
          align="end"
        >
          <template #trigger>
            <OButton
              variant="ghost"
              size="icon"
              :aria-label="
                exploreMenuItemsShown || queryHandoff
                  ? t('dashboard.moreActions')
                  : t('assistant.entry.panelActions')
              "
              :data-test="
                exploreMenuItemsShown
                  ? 'panel-explore-actions-btn'
                  : queryHandoff
                    ? 'panel-query-actions-btn'
                    : `dashboard-panel-${props.data.title}-ai-menu`
              "
            >
              <OIcon name="more-vert" size="sm" />
            </OButton>
          </template>
          <template v-if="assistantMenuItemsShown">
            <AiEntryButton v-bind="panelDoor('explain')" appearance="menu-item" />
            <AiEntryButton v-bind="panelDoor('add_to_chat')" appearance="menu-item" />
          </template>
          <ODropdownSeparator
            v-if="assistantMenuItemsShown && (exploreMenuItemsShown || queryHandoff)"
          />
          <template v-if="queryHandoff">
            <ODropdownItem
              v-if="queryHandoff.metricsUrl"
              data-test="panel-query-open-metrics"
              icon-left="open-in-new"
              @select="openQueryInMetrics"
            >
              {{ t("alerts.incidents.rcaSummary.openInMetrics") }}
            </ODropdownItem>
            <ODropdownItem
              data-test="panel-query-copy"
              icon-left="content-copy"
              @select="copyPanelQuery"
            >
              {{ t("alerts.incidents.rcaSummary.copyQuery") }}
            </ODropdownItem>
          </template>
          <template v-if="exploreMenuItemsShown">
            <ODropdownItem
              data-test="panel-explore-create-alert"
              icon-left="shield-alert-outline"
              @select="$emit('exploreCreateAlert', props.data)"
            >
              {{ t("dashboard.panelContainer.exploreCreateAlert") }}
            </ODropdownItem>
            <ODropdownItem
              data-test="panel-explore-add-to-dashboard"
              icon-left="dashboard"
              @select="$emit('exploreAddToDashboard', props.data)"
            >
              {{ t("dashboard.panelContainer.exploreAddToDashboard") }}
            </ODropdownItem>
          </template>
        </ODropdown>
        <!-- simplifiedPanelView panels are ephemeral (Insights / Drill down): delete without a confirm -->
        <OButton
          v-if="!viewOnly && simplifiedPanelView"
          variant="ghost"
          size="icon"
          @click="deletePanelDialog"
          :aria-label="t('panel.deletePanel')"
          :data-test="`dashboard-delete-panel-${props.data.title}-btn`"
          icon-left="close"
        >
          <OTooltip side="bottom" :content="t('panel.deletePanel')" />
        </OButton>

        <!-- Dropdown menu (shown when simplifiedPanelView is false) -->
        <ODropdown side="bottom" align="end" fit-viewport v-if="!viewOnly && !simplifiedPanelView">
          <template #trigger>
            <OButton
              :aria-label="
                showDraftDot
                  ? t('dashboard.panelDraft.panelActionsDot', { title: menuTitle })
                  : t('dashboard.panelContainer.actionsFor', { title: menuTitle })
              "
              variant="ghost"
              size="icon"
              :data-test="`dashboard-edit-panel-${props.data.title}-dropdown`"
            >
              <OIcon name="more-vert" size="sm" />
              <span
                v-if="showDraftDot"
                class="bg-button-pending-bg ring-button-pending-bg/30 pointer-events-none absolute -end-0.5 top-0 size-2.5 rounded-full ring-3 in-[.fullscreen]:hidden"
                aria-hidden="true"
                data-test="dashboard-panel-draft-dot"
              />
            </OButton>
          </template>
          <template v-if="aiMenuShown">
            <ODropdownSub
              align-first-item
              :text-value="t('brand.askAutobot')"
              data-test="dashboard-panel-ask-autobot-submenu"
            >
              <template #icon-left><AssistantSpark :size="16" /></template>
              <template #trigger>{{ t("brand.askAutobot") }}</template>
              <template #icon-right
                ><OIcon name="chevron-right" size="sm" class="ms-auto"
              /></template>
              <AiEntryButton v-bind="panelDoor('explain')" appearance="menu-item" />
              <AiEntryButton v-bind="panelDoor('add_to_chat')" appearance="menu-item" />
            </ODropdownSub>
            <ODropdownSeparator compact />
          </template>
          <ODropdownItem
            v-if="!simplifiedPanelView && !isLayoutEditing"
            data-test="dashboard-edit-panel"
            @select="onPanelModifyClick('EditPanel')"
            shortcut-id="panelEdit"
          >
            <template #icon-left><OIcon name="edit" size="sm" /></template>
            {{ t("dashboard.panelContainer.editPanel") }}
            <template v-if="showDraftDot" #icon-right>
              <OTooltip :content="t('dashboard.panelDraft.panelDot')" side="right">
                <span
                  role="img"
                  :aria-label="t('dashboard.panelDraft.panelDot')"
                  class="bg-button-pending-bg ring-button-pending-bg/30 size-2 shrink-0 rounded-full ring-2"
                  data-test="dashboard-panel-edit-draft-dot"
                />
              </OTooltip>
            </template>
          </ODropdownItem>
          <ODropdownItem
            v-if="!simplifiedPanelView && layoutMode !== 'view'"
            data-test="dashboard-edit-layout"
            @select="onPanelModifyClick('EditLayout')"
          >
            <template #icon-left><OIcon name="dashboard-customize" size="sm" /></template>
            {{ t("panel.editLayout") }}
          </ODropdownItem>
          <!-- Only the layout dialog belongs to layout edit mode; every other action saves on its own. -->
          <template v-if="!isLayoutEditing">
            <ODropdownItem
              v-if="!simplifiedPanelView"
              data-test="dashboard-duplicate-panel"
              @select="onPanelModifyClick('DuplicatePanel')"
              shortcut-id="panelDuplicate"
            >
              <template #icon-left><OIcon name="content-copy" size="sm" /></template>
              {{ t("panel.duplicate") }}
            </ODropdownItem>
            <ODropdownItem
              v-if="!simplifiedPanelView"
              data-test="dashboard-move-to-another-panel"
              @select="onPanelModifyClick('MovePanel')"
            >
              <template #icon-left><OIcon name="drive-file-move" size="sm" /></template>
              {{ t("panel.moveToAnotherTab") }}
            </ODropdownItem>
            <ODropdownSeparator compact />
            <ODropdownItem
              v-if="!simplifiedPanelView"
              data-test="dashboard-refresh-without-cache"
              @select="onPanelModifyClick('Refresh')"
              icon-left="cached"
            >
              {{ t("dashboard.panelContainer.refreshCacheReload") }}
            </ODropdownItem>
            <template v-if="showDataViewToggle || (metaData && metaData.queries?.length > 0)">
              <ODropdownSeparator compact />
              <ODropdownItem
                v-if="showDataViewToggle"
                data-test="dashboard-panel-data-view-toggle"
                @select="previewView = isDataView ? 'chart' : 'data'"
              >
                <template #icon-left
                  ><OIcon :name="isDataView ? 'show-chart' : 'table-chart'" size="sm"
                /></template>
                {{ isDataView ? t("panel.showChart") : t("panel.showRawData") }}
              </ODropdownItem>
              <ODropdownItem
                v-if="!simplifiedPanelView && metaData && metaData.queries?.length > 0"
                data-test="dashboard-query-inspector-panel"
                @select="showViewPanel = true"
                shortcut-id="panelQueryInspector"
              >
                <template #icon-left><OIcon name="manage-search" size="sm" /></template>
                {{ t("panel.queryInspector") }}
              </ODropdownItem>
              <ODropdownItem
                v-if="
                  !simplifiedPanelView && metaData && metaData.queries?.length > 0 && goToLogsLocked
                "
                disabled
                focusable-unavailable
                icon-left="lock"
                :description="goToLogsLockedReason"
                data-test="dashboard-move-to-logs-module"
              >
                {{ t("panel.goToLogs") }}
              </ODropdownItem>
              <ODropdownItem
                v-else-if="!simplifiedPanelView && metaData && metaData.queries?.length > 0"
                :disabled="props.data.queryType != 'sql'"
                data-test="dashboard-move-to-logs-module"
                @select="onLogPanel"
                icon-left="search"
              >
                {{ t("panel.goToLogs") }}
              </ODropdownItem>
              <!-- Alert creation is shared platform machinery: this contributes the
                 panel's state through a pure adapter and the action owns the rest
                 (label, confirm dialog, transport). See CreateAlertAction.vue. -->
              <CreateAlertAction
                v-if="!simplifiedPanelView && canCreateAlert"
                variant="menu-item"
                source="panel"
                :build="buildPanelAlertPrefill"
                :disabled-reason="alertDisabledReason"
                data-test="dashboard-create-alert-from-panel"
              />
            </template>
            <template v-if="!simplifiedPanelView && metaData && metaData.queries?.length > 0">
              <ODropdownSeparator compact />
              <ODropdownSub
                align-first-item
                :text-value="t('common.download')"
                data-test="dashboard-panel-download-submenu"
              >
                <template #icon-left><OIcon name="file-download" size="sm" /></template>
                <template #trigger>{{ t("common.download") }}</template>
                <template #icon-right
                  ><OIcon name="chevron-right" size="sm" class="ms-auto"
                /></template>
                <ODropdownItem
                  data-test="dashboard-panel-download-as-csv-btn"
                  @select="PanleSchemaRendererRef?.downloadDataAsCSV(panelFileName)"
                >
                  <template #icon-left><OIcon name="file-download" size="sm" /></template>
                  {{ raw("CSV") }}
                </ODropdownItem>
                <ODropdownItem
                  data-test="dashboard-panel-download-as-json-btn"
                  @select="PanleSchemaRendererRef?.downloadDataAsJSON(panelFileName)"
                >
                  <template #icon-left><OIcon name="data-object" size="sm" /></template>
                  {{ raw("JSON") }}
                </ODropdownItem>
              </ODropdownSub>
            </template>
            <ODropdownSeparator compact />
            <ODropdownItem
              data-test="dashboard-delete-panel"
              @select="onPanelModifyClick('DeletePanel')"
              shortcut-id="panelDelete"
            >
              <template #icon-left
                ><OIcon name="delete-outline" size="sm" class="text-current!"
              /></template>
              {{ t("panel.deletePanel") }}
            </ODropdownItem>
          </template>
        </ODropdown>
      </PanelBar>
    </div>

    <!-- Panel-Level Variables (shown below drag-allow section) -->
    <div class="drag-cancel shrink-0">
      <slot name="panel-variables"></slot>
    </div>

    <div
      class="drag-cancel relative min-h-0 flex-1"
      :class="
        curatedBadge || kioskStale || props.injectedPanelData?.dimmed ? 'opacity-60' : undefined
      "
      data-test="dashboard-panel-body"
      :data-curated-stale="curatedBadge ? 'true' : 'false'"
    >
      <PanelSchemaRenderer
        :panelSchema="props.data"
        :selectedTimeObj="props.selectedTimeDate"
        :width="props.width"
        :height="props.height"
        :variablesData="props.variablesData"
        :currentVariablesData="props.currentVariablesData"
        :forceLoad="props.forceLoad"
        :searchType="searchType"
        :dashboard-id="props.dashboardId"
        :folder-id="props.folderId"
        :report-id="props.reportId"
        :runId="runId"
        :tabId="props.tabId"
        :tabName="props.tabName"
        :dashboardName="props.dashboardName"
        :folderName="props.folderName"
        :viewOnly="viewOnly"
        :shouldRefreshWithoutCache="props.shouldRefreshWithoutCache"
        :exemplars-override="exemplarOverride"
        :injectedPromqlData="props.injectedPanelData"
        @loading-state-change="handleLoadingStateChange"
        @metadata-update="metaDataValue"
        @limit-number-of-series-warning-message-update="
          handleLimitNumberOfSeriesWarningMessageUpdate
        "
        @sparkline-warning-update="handleSparklineWarningUpdate"
        @series-limit-update="handleSeriesLimitUpdate"
        @region-join-update="handleRegionJoinUpdate"
        @sankey-notice-update="handleSankeyNoticeUpdate"
        @treemap-notice-update="handleTreemapNoticeUpdate"
        @funnel-notice-update="handleFunnelNoticeUpdate"
        @flame-graph-notice-update="handleFlameGraphNoticeUpdate"
        @boxplot-notice-update="handleBoxplotNoticeUpdate"
        @hostmap-notice-update="handleHostmapNoticeUpdate"
        @heatmap-notice-update="handleHeatmapNoticeUpdate"
        @panel-diagnostics-update="handlePanelDiagnosticsUpdate"
        @result-metadata-update="handleResultMetadataUpdate"
        @last-triggered-at-update="handleLastTriggeredAtUpdate"
        @is-cached-data-differ-with-current-time-range-update="
          handleIsCachedDataDifferWithCurrentTimeRangeUpdate
        "
        @updated:data-zoom="$emit('updated:data-zoom', $event)"
        @update:initial-variable-values="
          (...args) => $emit('update:initial-variable-values', ...args)
        "
        @error="onError"
        @is-partial-data-update="handleIsPartialDataUpdate"
        @contextmenu="$emit('contextmenu', $event)"
        ref="PanleSchemaRendererRef"
        :allowAnnotationsAdd="!props.injectedPanelData"
        :allowDrilldown="!props.injectedPanelData"
        :allowPointExplore="!!props.allowPointExplore"
        :autoTooltipTimeFormat="!!props.autoTooltipTimeFormat"
        :allowAlertCreation="allowAlertCreation"
        @show-legends="showLegendsDialog = true"
        :showLegendsButton="props.showLegendsButton"
        @series-data-update="onCuratedSeriesData"
      ></PanelSchemaRenderer>
      <PanelDataView
        v-if="showDataOverlay"
        class="absolute inset-0 z-10"
        :data="previewRawData"
        :query-type="props.data.queryType"
        :loading="isPanelLoading"
        data-test-prefix="dashboard-panel"
      />

      <!-- Until the first result or error lands, an empty body would read as "No Data" on a TV. -->
      <div
        v-if="kiosk && !kioskSettled && !kioskFailed"
        class="bg-surface-base absolute inset-0 z-10 flex flex-col gap-2 p-3"
        data-test="dashboard-panel-kiosk-loading"
      >
        <OSkeleton type="text" class="w-1/3" />
        <OSkeleton class="min-h-0 flex-1" />
      </div>

      <!-- On a wall screen a tooltip-only error is invisible, and fallback data would look healthy. -->
      <div
        v-if="kioskFailed"
        class="bg-status-error-bg text-status-error-text absolute inset-0 z-10 flex flex-col justify-center gap-1.5 overflow-hidden p-3 text-xs"
        role="alert"
        data-test="dashboard-panel-kiosk-error"
      >
        <span class="flex items-center gap-1 text-sm font-semibold">
          <OIcon name="error" size="sm" />
          {{ t("dashboard.kiosk.panelFailed") }}
        </span>
        <!-- At most three lines on a wall screen; the full server text stays one hover away. -->
        <span class="min-w-0 break-words" data-test="dashboard-panel-kiosk-error-summary">
          <OTruncatedText :lines="3" :tooltip="false">{{
            t("dashboard.kiosk.queryError", { detail: kioskErrorSummary })
          }}</OTruncatedText>
          <OTooltip :content="kioskErrorFull" max-width="30rem" />
        </span>
      </div>

      <!-- A wrong label VALUE leaves the panel present, fresh and blank, and a
           blank tile is read as a zero — so it refuses to imply a number. -->
      <div
        v-if="curatedNoData && !curatedTableOwnsEmpty"
        class="absolute inset-0 flex items-center justify-center text-sm"
        :class="curatedAllClear ? 'text-status-success-text gap-1' : 'text-text-muted italic'"
        data-test="dashboard-panel-curated-no-data"
      >
        <OIcon
          v-if="curatedAllClear"
          name="check"
          size="sm"
          data-test="dashboard-panel-curated-all-clear-icon"
        />
        <span>{{
          curatedAllClear ? t("infra.curated.tileAllClear") : t("infra.curated.tileNoData")
        }}</span>
      </div>
    </div>

    <QueryInspector
      v-model:open="showViewPanel"
      :metaData="metaData"
      :data="props.data"
      :diagnostics="panelDiagnostics"
      :seriesLimit="seriesLimit"
      data-test="query-inspector-dialog"
    />

    <ShowLegendsPopup
      v-model:open="showLegendsDialog"
      :panelData="currentPanelData"
      data-test="panel-container-legends-dialog"
    />

    <ConfirmDialog
      :title="t('panel.deletePanelTitle')"
      message-keypath="panel.deletePanelMessage"
      :message-name="data.title"
      ok-variant="destructive"
      @update:ok="deletePanelDialog"
      @update:cancel="confirmDeletePanelDialog = false"
      v-model="confirmDeletePanelDialog"
    />

    <SinglePanelMove
      :title="t('panel.movePanelTitle')"
      :message="t('panel.movePanelMessage')"
      @update:ok="movePanelDialog"
      :key="confirmMovePanelDialog"
      @update:cancel="confirmMovePanelDialog = false"
      v-model="confirmMovePanelDialog"
      @refresh="$emit('refresh')"
    />
  </div>
</template>

<script lang="ts">
import useBreakpoint from "@/composables/useBreakpoint";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import { panelBuild } from "@/components/dashboards/panelDoors";
import { useAssistantGate } from "@/composables/assistant/pure";
import {
  defineComponent,
  ref,
  computed,
  defineAsyncComponent,
  watch,
  onBeforeUnmount,
  onMounted,
  inject,
} from "vue";
import { KIOSK_PANEL_HEALTH_KEY } from "@/composables/dashboard/useKioskRefresh";
import { summarizePanelError } from "@/utils/dashboard/kiosk";
import { panelDownloadRegistry, panelCsvRegistry } from "@/utils/panelDownloadRegistry";
import PanelSchemaRenderer from "./PanelSchemaRenderer.vue";
import PanelDataView from "./addPanel/PanelDataView.vue";
import { usePanelDataView } from "@/composables/dashboard/usePanelDataView";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { addPanel } from "@/utils/commons";
import ConfirmDialog from "../ConfirmDialog.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import SinglePanelMove from "@/components/dashboards/settings/SinglePanelMove.vue";
import { getUUID, b64EncodeUnicode } from "@/utils/zincutils";
import useNotifications from "@/composables/useNotifications";
import { useDashboardSaveConflict } from "@/composables/dashboard/useDashboardSaveConflict";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { isEqual } from "lodash-es";
import shortURL from "@/services/short_url";
import { supportsResultSchema } from "@/utils/crossLinking";
import { copyToClipboard } from "@/utils/clipboard";
import { panelQueryHandoff } from "@/utils/dashboard/panelQueryHandoff";
import { buildPanelLogsQuery } from "@/utils/dashboard/panelLogsQuery";
import { isEnrichmentTablePanel } from "@/utils/dashboard/streamLifetime";
import { raw, useI18nTyped } from "@/types/i18n";
import { usePanelTitle } from "@/composables/dashboard/usePanelTitle";
import { toPanelFileName } from "@/utils/dashboard/panelTitle";
import { toast } from "@/lib/feedback/Toast/useToast";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import CreateAlertAction from "@/components/alerts/CreateAlertAction.vue";
import {
  buildPrefillFromPanel,
  executedPanelQuery,
  panelQueryChoices,
  alertableQueryIndexes,
  type PanelQueryShape,
} from "@/utils/alerts/prefill/fromPanel";
import type { AlertBuildOptions } from "@/ts/interfaces/alertPrefill";
import { isFormulaQuery } from "@/utils/dashboard/promql/formula";
import { durationParts } from "@/views/Infrastructure/curated/resolve";
import { getVariablesReferencedInQueries } from "@/utils/dashboard/variables/variablesUtils";
import ExemplarToggle from "@/components/dashboards/exemplars/ExemplarToggle.vue";
import {
  exemplarOverrideKey,
  useExemplarOverride,
} from "@/composables/dashboard/useExemplarOverride";
import { isExemplarEligible } from "@/utils/dashboard/exemplars/exemplarEligibility";
import {
  PANEL_EDITOR_FOCUS_PARAM,
  type PanelEditorFocusTarget,
} from "@/composables/dashboard/usePanelEditorFocus";
import type { PanelNoticeActionId } from "@/utils/dashboard/panelNotices";
import { usePanelNotices } from "@/composables/dashboard/usePanelNotices";
import { ANNOTATION_SOURCE_ROW_LIMIT } from "@/utils/dashboard/annotationSources";
import { hasPanelDraft } from "@/composables/dashboard/usePanelDraft";
import { useLicenseLocks } from "@/composables/useFeatureLock";
import { streamTypeFeature } from "@/utils/featureGate";

const QueryInspector = defineAsyncComponent(() => {
  return import("@/components/dashboards/QueryInspector.vue");
});
const PanelErrorButtons = defineAsyncComponent(() => {
  return import("@/components/dashboards/PanelErrorButtons.vue");
});

export default defineComponent({
  name: "PanelContainer",
  emits: [
    "onDeletePanel",
    "onViewPanel",
    "updated:data-zoom",
    "onMovePanel",
    "refreshPanelRequest",
    "refresh",
    "update:initial-variable-values",
    "onEditLayout",
    "update:runId",
    "contextmenu",
    "exploreCreateAlert",
    "exploreAddToDashboard",
  ],
  props: [
    "data",
    "selectedTimeDate",
    "viewOnly",
    "width",
    "height",
    "variablesData",
    "dashboardId",
    "forceLoad",
    "searchType",
    "folderId",
    "reportId",
    "currentVariablesData",
    "runId",
    "tabId",
    "tabName",
    "dashboardName",
    "folderName",
    "allowAlertCreation",
    "allowPointExplore",
    "autoTooltipTimeFormat",
    "panelVariablesConfig",
    "simplifiedPanelView",
    "shouldRefreshWithoutCache",
    "showLegendsButton",
    "isTimeRangeWaiting",
    "injectedPanelData",
    "layoutMode",
    "kiosk",
    "exploreActions",
    "queryActions",
  ],
  components: {
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    AssistantSpark: defineAsyncComponent(
      () => import("@/components/ai-assistant/common/AssistantSpark.vue"),
    ),
    OTag,
    OBadge,
    OSkeleton,
    PanelSchemaRenderer,
    PanelDataView,
    PanelBar,
    QueryInspector,
    ConfirmDialog,
    SinglePanelMove,
    PanelErrorButtons,
    OButton,
    OIcon,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    ODropdownSub,
    OTooltip,
    OTruncatedText,
    CreateAlertAction,
    ExemplarToggle,
    ShowLegendsPopup: defineAsyncComponent(() => {
      return import("@/components/dashboards/addPanel/ShowLegendsPopup.vue");
    }),
  },
  setup(props, { emit }) {
    const store = useStore();
    const router = useRouter();
    const route = useRoute();
    const { t } = useI18nTyped();
    const panelTitle = usePanelTitle({
      title: () => props.data?.title,
      variablesData: () => props.variablesData,
      context: () => ({ tabId: props.tabId, panelId: props.data?.id }),
    });
    const panelFileName = computed(() => toPanelFileName(panelTitle.value));
    // Every panel has a ⋮, so its name carries the title a screen reader tells them apart by.
    const menuTitle = computed(() => panelTitle.value.trim() || t("panel.namePlaceholder"));
    // A runtime stamp from embedding pages (the traces Rate unit); stored dashboards never carry it.
    const titleMeta = computed(() => props.data?.config?.title_meta as string | undefined);
    // The header-end info button is hidden in the simplified view, so its description sits by the title.
    const showInlineDescription = computed(
      () => !!props.simplifiedPanelView && !props.viewOnly && !!props.data?.description,
    );

    // Panel doors work in every host, view-only included: a viewer can still ask.
    const loadedOrg = useLoadedOrg(
      () => props.data,
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const panelDoor = (verb: "explain" | "add_to_chat") => ({
      verb,
      entryKind: "object_verb" as const,
      boundOrg: loadedOrg.value,
      objectKind: "panel" as const,
      label: t(verb === "explain" ? "assistant.entry.explainPanel" : "assistant.entry.addPanel"),
      tooltip: t(
        verb === "explain" ? "assistant.entry.tooltip.explainPanel" : "assistant.entry.tooltip.add",
      ),
      dataTest:
        verb === "explain" ? ("ai-entry-panel-explain" as const) : ("ai-entry-panel-add" as const),
      objectKey: `${props.dashboardId ?? ""}:${String(props.data?.id ?? "")}`,
      build: panelBuild(() => ({
        org: store.state.selectedOrganization?.identifier ?? "",
        dashboardId: props.dashboardId,
        dashboardTitle: props.dashboardName,
        panel: props.data,
        time: props.selectedTimeDate,
        variables: props.variablesData,
        timeZone: store.state.timezone || "UTC",
      })),
    });
    // Curated pages stamp this; stored dashboards never carry it, so the badge
    // and the body dimming are both invisible outside them (§6.3).
    const curatedBadge = computed(
      () =>
        props.data?.config?.curated_badge as
          | {
              key: string;
              date: string;
              lastSeenUs?: number;
              duration: { key: string; count: number };
            }
          | undefined,
    );
    // The duration is recomputed HERE, from lastSeenUs, against the same clock
    // the page banner uses. Rendering the build-time count instead froze the
    // badge while the banner beside it kept counting, so the two disagreed.
    const curatedBadgeParams = computed(() => {
      const badge = curatedBadge.value;
      if (!badge) return {};
      const parts =
        badge.lastSeenUs != null
          ? durationParts(badge.lastSeenUs, Date.now() * 1000)
          : badge.duration;
      const duration = parts
        ? t(`infra.curated.${parts.key}` as never, { count: parts.count })
        : "";
      return { duration, date: badge.date };
    });
    const curatedBadgeText = computed(() =>
      curatedBadge.value ? t(curatedBadge.value.key as never, curatedBadgeParams.value) : raw(""),
    );
    // Both halves are already translated; joining them widens to string without untranslating either.
    const injectedNotice = computed(() => props.injectedPanelData?.notice);
    const curatedBadgeTooltip = computed(() =>
      raw(`${curatedBadgeText.value} · ${t("infra.curated.staleBadgeTooltip")}`),
    );
    // need PanleSchemaRendererRef for table download as a csv
    const PanleSchemaRendererRef: any = ref(null);
    const {
      previewView,
      showDataViewToggle,
      isDataView,
      showDataOverlay,
      rawData: previewRawData,
    } = usePanelDataView({
      panelType: () => props.data?.type,
      renderer: PanleSchemaRendererRef,
      enabled: () => !props.kiosk && !props.viewOnly && !props.simplifiedPanelView,
    });

    const exemplarsEligible = computed(() => isExemplarEligible(props.data));
    const exemplarKey = computed(() =>
      exemplarOverrideKey(
        store.state.selectedOrganization?.identifier ?? "",
        props.dashboardId ?? "",
        String(props.data?.id ?? ""),
      ),
    );
    const {
      override: exemplarOverride,
      effective: exemplarsOn,
      set: setExemplarOverride,
    } = useExemplarOverride(
      exemplarKey,
      computed(() => props.data?.config?.show_exemplars),
    );
    // On, loading and errored toggles stay visible at rest so a viewer can see why markers are drawn.
    const exemplarToggleAtRest = computed(
      () =>
        exemplarsOn.value ||
        ["loading", "error"].includes(PanleSchemaRendererRef.value?.exemplarsStatus),
    );
    const exemplarErrorMessage = computed(() =>
      exemplarsOn.value && PanleSchemaRendererRef.value?.exemplarsStatus === "error"
        ? PanleSchemaRendererRef.value?.exemplarsError || ""
        : "",
    );
    const failedAnnotationSourcesLabel = computed(() => {
      const failed = PanleSchemaRendererRef.value?.failedAnnotationSources ?? [];
      return t(
        "dashboard.annotationSources.failedOnPanel",
        { names: failed.join(", ") },
        failed.length,
      );
    });
    const truncatedAnnotationSourcesLabel = computed(() => {
      const truncated = PanleSchemaRendererRef.value?.truncatedAnnotationSources ?? [];
      return t(
        "dashboard.annotationSources.truncatedOnPanel",
        { names: truncated.join(", "), limit: ANNOTATION_SOURCE_ROW_LIMIT },
        truncated.length,
      );
    });

    // Counting `options.series` cannot answer this: for a `metric` panel — the very type the
    // curated tiles use — convertPromQLData emits exactly ONE synthetic rendering series whether
    // the result is empty or not (`_metricText: "0.00"` vs `"5.00"`), so a length test reads every
    // empty metric tile as populated. The renderer already owns the type-aware, loading-aware
    // verdict (PanelSchemaRenderer.vue:1448-1480) and exposes it; this reuses it, exactly as the
    // legends button above already does.
    const curatedSeriesEmpty = ref<boolean | null>(null);
    const onCuratedSeriesData = () => {
      if (!props.data?.config?.curated_no_data_eligible) return;
      // Read AFTER the renderer's own conversion settled — the emit is that signal.
      const verdict = PanleSchemaRendererRef.value?.noData;
      if (verdict === undefined) return;
      curatedSeriesEmpty.value = verdict === "No Data";
    };
    /** Only ever claimed after a load actually settled — never while pending. */
    /**
     * A triage section reports an empty result as GOOD news. Ownership is per panel
     * type, because the layer underneath differs: PanelSchemaRenderer's OEmptyState
     * covers charts and tiles (suppressed there for these panels, so this overlay is
     * the sole owner), while a promql TABLE is excluded from it and gets its wording
     * from PromQLTableChart's own #empty slot. Claiming tables here too printed the
     * words twice, once from each layer.
     */
    const curatedTile = computed(
      () =>
        props.data?.type === "metric" && props.data?.config?.curated_no_data_eligible !== undefined,
    );
    const curatedAllClear = computed(
      () =>
        props.data?.config?.curated_empty_means_healthy === true && props.data?.type !== "table",
    );
    /** Every table renders its own empty state through TableRenderer's #empty default, so the overlay would stack a second one on top. */
    const curatedTableOwnsEmpty = computed(() => props.data?.type === "table");
    const curatedNoData = computed(
      () =>
        props.data?.config?.curated_no_data_eligible === true && curatedSeriesEmpty.value === true,
    );
    const metaData = ref();
    const showViewPanel = ref(false);
    const showLegendsDialog = ref(false);
    const confirmDeletePanelDialog = ref(false);
    const confirmMovePanelDialog: any = ref(false);
    const { showPositiveNotification, showErrorNotification } = useNotifications();
    const saveConflict = useDashboardSaveConflict();
    const metaDataValue = (metadata: any) => {
      metaData.value = metadata;
    };

    const limitNumberOfSeriesWarningMessage = ref("");

    // Function errors and partial reasons have their own header chips; the range warning keeps the rest.
    const {
      panelDiagnostics,
      seriesLimit,
      sankeyNotice,
      treemapNotice,
      funnelNotice,
      flameGraphNotice,
      boxplotNotice,
      hostmapNotice,
      heatmapNotice,
      maxQueryRangeWarning,
      noticeProps,
      handleResultMetadataUpdate,
      handlePanelDiagnosticsUpdate,
      handleSeriesLimitUpdate,
      handleRegionJoinUpdate,
      handleSankeyNoticeUpdate,
      handleTreemapNoticeUpdate,
      handleFunnelNoticeUpdate,
      handleFlameGraphNoticeUpdate,
      handleBoxplotNoticeUpdate,
      handleHostmapNoticeUpdate,
      handleHeatmapNoticeUpdate,
    } = usePanelNotices(() => store.state.timezone);

    // to store and show when the panel was last loaded
    const lastTriggeredAt = ref(null);
    const handleLastTriggeredAtUpdate = (data: any) => {
      lastTriggeredAt.value = data;
    };

    // to store and show warning if the cached data is different with current time range
    const isCachedDataDifferWithCurrentTimeRange: any = ref(false);
    const handleIsCachedDataDifferWithCurrentTimeRangeUpdate = (isDiffer: boolean) => {
      isCachedDataDifferWithCurrentTimeRange.value = isDiffer;
    };

    const handleLimitNumberOfSeriesWarningMessageUpdate = (message: string) => {
      limitNumberOfSeriesWarningMessage.value = message;
    };

    // Sparkline unavailable for the query (e.g. JOIN) — non-blocking header warning.
    const sparklineWarning = ref("");
    const handleSparklineWarningUpdate = (message: string) => {
      sparklineWarning.value = message;
    };

    //check if dependent adhoc variable exists
    const dependentAdHocVariable = computed(() => {
      if (!metaData.value) {
        return false;
      }

      const adhocVariables = props.variablesData.values
        ?.filter((it: any) => it.type === "dynamic_filters")
        ?.map((it: any) => it?.value)
        .flat()
        ?.filter((it: any) => it?.operator && it?.name && it?.value);

      const metaDataDynamic = metaData.value?.queries?.every((it: any) => {
        const vars = it?.variables?.filter((it: any) => it.type === "dynamicVariable");
        return vars?.length == adhocVariables?.length;
      });

      if (adhocVariables?.length == 0 || adhocVariables == undefined) {
        return false;
      }
      return !metaDataDynamic;
    });

    // for full screen button
    const isCurrentlyHoveredPanel: any = ref(false);
    // Separate from hover: the single-letter panel shortcuts must keep acting on the hovered panel only.
    const isPanelKeyboardFocused = ref(false);
    const onPanelFocusIn = (event: FocusEvent) => {
      if ((event.target as HTMLElement).matches(":focus-visible"))
        isPanelKeyboardFocused.value = true;
    };
    // Focus in an overlay opened from the bar returns to its button, which must still be visible to take it.
    const onPanelFocusOut = (event: FocusEvent) => {
      const to = event.relatedTarget as HTMLElement | null;
      const panel = event.currentTarget as HTMLElement;
      if (panel.contains(to) || to?.closest('[role="dialog"], [role="menu"]')) return;
      isPanelKeyboardFocused.value = false;
    };
    const isLayoutEditing = computed(() => props.layoutMode === "edit");
    // Layout editing hides the panel bar controls, which would leave the Data view with no way back.
    watch(isLayoutEditing, (editing) => {
      if (editing) previewView.value = "chart";
    });

    // Editor actions follow the "Edit panel" menu item; Refresh is a viewer action, so layout edit and viewOnly keep it.
    const canEditFromNotice = computed(
      () => !props.viewOnly && !props.simplifiedPanelView && !isLayoutEditing.value,
    );
    // An injected result (the public viewer) has no query to re-run, so its notices offer no Refresh.
    const canRefreshFromNotice = computed(
      () => !props.simplifiedPanelView && !props.injectedPanelData,
    );
    // The public viewer's server marks a panel partial itself; it reads as the server's Partial notice.
    const injectedPartial = computed(() => !!props.injectedPanelData?.serverPartial);
    const panelNoticeProps = computed(() => ({
      ...noticeProps.value,
      serverPartial: noticeProps.value.serverPartial || injectedPartial.value,
    }));
    const canInspectFromNotice = computed(
      () => !props.simplifiedPanelView && (metaData.value?.queries?.length ?? 0) > 0,
    );

    // Applied to every hover-revealed control in the panel bar. They stay in the
    // layout while hidden so the title's truncation point never moves when the
    // pointer enters or leaves; `invisible` (visibility:hidden) also takes them
    // out of the tab order and the a11y tree, so nothing hidden is reachable.
    // Touch has no hover, so < md the controls are simply always shown.
    const { isMobile } = useBreakpoint();
    // Layout editing drops them so the grip does not squeeze a narrow panel's title.
    // Mirrors buildPanelNotices' inputs: whether PanelErrorButtons draws any notice chip.
    const hasNoticeChips = computed(
      () =>
        !!limitNumberOfSeriesWarningMessage.value ||
        !!seriesLimit.value ||
        !!noticeProps.value.regionJoin ||
        !!sankeyNotice.value?.returnLinks ||
        !!sankeyNotice.value?.skippedRows ||
        !!treemapNotice.value?.skippedRows ||
        !!treemapNotice.value?.ignoredQueries ||
        !!funnelNotice.value?.skippedRows ||
        !!funnelNotice.value?.ignoredQueries ||
        !!flameGraphNotice.value?.skippedRows ||
        !!flameGraphNotice.value?.ignoredQueries ||
        (!!flameGraphNotice.value?.capped && flameGraphNotice.value.drawnRows > 0) ||
        (!!boxplotNotice.value?.capped && boxplotNotice.value.rawRows > 0) ||
        !!hostmapNotice.value?.unmappedText ||
        !!heatmapNotice.value?.limits.length ||
        !!heatmapNotice.value?.duplicateRows ||
        !!panelDiagnostics.value?.serverPartial ||
        injectedPartial.value ||
        !!panelDiagnostics.value?.functionErrors?.length ||
        !!panelDiagnostics.value?.queryFailures?.length ||
        (isPartialData.value && !isPanelLoading.value),
    );
    // A notice chip outranks the hover-only controls: on a narrow bar they stay out of the layout, hovered or not.
    const hoverRevealClass = computed(() => {
      if (isLayoutEditing.value) return "hidden";
      const narrowHide = hasNoticeChips.value ? "@max-[28rem]/panelbar:hidden" : "";
      if (isCurrentlyHoveredPanel.value || isPanelKeyboardFocused.value || isMobile.value)
        return narrowHide;
      return `invisible pointer-events-none ${narrowHide}`.trim();
    });
    // Assistant items leave the view-only menu when the doors would hide.
    const assistantGate = useAssistantGate();
    const aiMenuShown = computed(
      () => !["loading", "not_entitled", "not_configured"].includes(assistantGate.value),
    );
    const assistantMenuItemsShown = computed(
      () => (props.viewOnly || props.simplifiedPanelView) && aiMenuShown.value,
    );
    // Only in viewOnly, so it can never sit beside the panel's own Create alert.
    const exploreMenuItemsShown = computed(() => props.viewOnly && props.exploreActions);
    const queryHandoff = computed(() =>
      props.viewOnly && props.queryActions
        ? panelQueryHandoff(
            props.data,
            metaData.value?.queries,
            store.state.selectedOrganization?.identifier ?? "",
          )
        : null,
    );
    const openQueryInMetrics = () =>
      window.open(queryHandoff.value?.metricsUrl ?? "", "_blank", "noopener");
    const copyPanelQuery = () =>
      copyToClipboard(queryHandoff.value?.text ?? "", t, {
        successMessage: t("alerts.incidents.rcaSummary.queryCopied"),
        errorMessage: t("alerts.incidents.rcaSummary.queryCopyFailed"),
      });

    //for edit panel
    const onEditPanel = (data: any, focus?: PanelEditorFocusTarget) => {
      return router.push({
        path: "/dashboards/add_panel",
        query: {
          ...route.query,
          dashboard: String(route.query.dashboard),
          panelId: data.id,
          folder: route.query.folder ?? "default",
          tab: route.query.tab ?? data.panels[0]?.tabId,
          ...(focus ? { [PANEL_EDITOR_FOCUS_PARAM]: focus } : {}),
        },
      });
    };

    // Only where the panel can be edited; print mode, layout editing and full screen are for viewing.
    const showDraftDot = computed(
      () =>
        !props.viewOnly &&
        !props.simplifiedPanelView &&
        !isLayoutEditing.value &&
        store.state.printMode !== true &&
        !!props.data?.id &&
        hasPanelDraft({
          userEmail: String(store.state.userInfo?.email ?? ""),
          org: String(store.state.selectedOrganization?.identifier ?? ""),
          dashboardId: String(route.query.dashboard ?? props.dashboardId ?? ""),
          panelId: String(props.data.id),
        }),
    );

    // A notice's fix action deep-links into the editor on the setting that resolves it.
    const NOTICE_EDITOR_FOCUS: Partial<Record<PanelNoticeActionId, PanelEditorFocusTarget>> = {
      "use-top-n": "top-n",
      "edit-function": "vrl",
    };
    const onNoticeEditPanel = (action: PanelNoticeActionId) =>
      onEditPanel(props.data, NOTICE_EDITOR_FOCUS[action]);
    const getOriginalQueryAndStream = (queryDetails: any, metadata: any) => {
      const originalQuery = metadata?.value?.queries[0]?.query;
      const streamName = queryDetails?.queries[0]?.fields?.stream;

      if (!originalQuery || !streamName) {
        return null;
      }

      return { originalQuery, streamName };
    };
    const constructLogsUrl = (
      streamName: string,
      encodedQuery: string,
      queryDetails: any,
      currentUrl: string,
      vrlFunctionQueryEncoded: string,
      showHistogram: boolean,
    ) => {
      const logsUrl = new URL(currentUrl + "/logs");
      logsUrl.searchParams.set("stream_type", queryDetails.queries[0]?.fields?.stream_type);
      logsUrl.searchParams.set("stream", streamName);
      logsUrl.searchParams.set("from", metaData.value.queries[0]?.startTime.toString());
      logsUrl.searchParams.set("to", metaData.value.queries[0]?.endTime.toString());
      logsUrl.searchParams.set("functionContent", vrlFunctionQueryEncoded);
      //this url paramater have been added to show the function editor in the logs page when the query has vrl function
      //otherwise it will be false and the function editor will not be shown
      if (vrlFunctionQueryEncoded.length > 0) {
        logsUrl.searchParams.set("fn_editor", "true");
      } else {
        logsUrl.searchParams.set("fn_editor", "false");
      }
      logsUrl.searchParams.set("sql_mode", "true");
      logsUrl.searchParams.set("query", encodedQuery);
      logsUrl.searchParams.set("org_identifier", store.state.selectedOrganization.identifier);
      if (store.state.zoConfig.quick_mode_enabled) {
        logsUrl.searchParams.set("quick_mode", "true");
      } else {
        logsUrl.searchParams.set("quick_mode", "false");
      }
      logsUrl.searchParams.set("show_histogram", showHistogram ? "true" : "false");
      return logsUrl;
    };

    // null = keep the executed query, since the WHERE could not be read or rebuilt safely.
    const buildLogsRowsQuery = async (
      queryDetails: any,
      query: string,
      streamName: string,
    ): Promise<string | null> => {
      const renderer = PanleSchemaRendererRef.value;
      // The panel's VRL was written for its result columns, which raw log rows don't have.
      if (queryDetails.queries[0]?.vrlFunctionQuery?.trim()) return null;
      if (!supportsResultSchema(queryDetails.queries[0]?.fields?.stream_type) || !renderer) {
        return null;
      }
      await renderer.ensureDrilldownSchema(0, true);
      return buildPanelLogsQuery(query, streamName, renderer.panelBaseWhere ?? "");
    };

    const licenseLocks = useLicenseLocks();
    const goToLogsFeature = computed(() =>
      streamTypeFeature(props.data?.queries?.[0]?.fields?.stream_type),
    );
    const goToLogsLocked = computed(() => licenseLocks.isLocked(goToLogsFeature.value));
    const goToLogsLockedReason = computed(() =>
      goToLogsFeature.value ? licenseLocks.lockedReason(goToLogsFeature.value) : raw(""),
    );

    const onLogPanel = async () => {
      const showNotification = showPositiveNotification(
        t("dashboard.panelContainer.redirectingToLogs"),
        {},
      );
      const queryDetails = props.data;
      if (!queryDetails) {
        return;
      }

      const { originalQuery, streamName } = getOriginalQueryAndStream(queryDetails, metaData) || {};
      if (!originalQuery || !streamName) return;

      const executedQuery = originalQuery.replace(/`/g, '"');
      const rowsQuery = await buildLogsRowsQuery(queryDetails, executedQuery, streamName);

      const encodedQuery: any = b64EncodeUnicode((rowsQuery ?? executedQuery).replace(/`/g, '"'));

      const vrlFunctionQuery = queryDetails.queries[0]?.vrlFunctionQuery;
      const vrlFunctionQueryEncoded: any = b64EncodeUnicode(vrlFunctionQuery);

      const pos = window.location.pathname.indexOf("/web/");
      const currentUrl =
        pos > -1
          ? window.location.origin + window.location.pathname.slice(0, pos) + "/web"
          : window.location.origin;

      const logsUrl = constructLogsUrl(
        streamName,
        encodedQuery,
        queryDetails,
        currentUrl,
        vrlFunctionQueryEncoded,
        rowsQuery !== null,
      );

      // Use short_url service to shorten the URL and redirect
      try {
        const org_identifier = store.state.selectedOrganization.identifier;
        const response = await shortURL.create(org_identifier, logsUrl.toString());
        const shortUrl = response?.data?.short_url;
        if (shortUrl) {
          window.open(shortUrl, "_blank");
        } else {
          window.open(logsUrl.toString(), "_blank");
        }
        showNotification();
      } catch (error) {
        window.open(logsUrl.toString(), "_blank");
      }
    };

    //create a duplicate panel
    const onDuplicatePanel = async (data: any): Promise<void> => {
      // Show a loading spinner notification.
      const dismiss = toast({
        variant: "loading",
        message: t("dashboard.panelContainer.pleaseWait"),
        timeout: 0,
      });

      // Generate a unique panel ID.
      const panelId = "Panel_ID" + Math.floor(Math.random() * (99999 - 10 + 1)) + 10;

      // Duplicate the panel data with the new ID.
      const panelData = JSON.parse(JSON.stringify(data));
      panelData.id = panelId;

      try {
        // Add the duplicated panel to the dashboard.
        await addPanel(
          store,
          route.query.dashboard,
          panelData,
          route.query.folder ?? "default",
          route.query.tab ?? data.panels[0]?.tabId,
          { variableNames: [], newPanelId: panelId, sourcePanelId: data.id },
        );

        // Show a success notification.
        showPositiveNotification(t("panel.panelDuplicatedSuccessfully"));

        // Navigate to the new panel.
        router.push({
          path: "/dashboards/add_panel",
          query: {
            ...route.query,
            dashboard: String(route.query.dashboard),
            panelId: panelId,
            folder: route.query.folder ?? "default",
            tab: route.query.tab ?? data.panels[0]?.tabId,
          },
        });
        return;
      } catch (error: any) {
        // Show an error notification.

        if (saveConflict.isConflict(error)) {
          void saveConflict.openConflict({
            dashboardId: String(route.query.dashboard),
            folderId: (route.query.folder as string) ?? "default",
            change: t("dashboard.saveConflict.change.duplicatedPanel", { name: data.title }),
          });
        } else {
          showErrorNotification(error?.message ?? t("panel.panelDuplicationFailed"));
        }
      }
      // Hide the loading spinner notification.
      dismiss();
    };

    const deletePanelDialog = async () => {
      emit("onDeletePanel", props.data.id);
    };

    const movePanelDialog = async (selectedTabId: any) => {
      emit("onMovePanel", props.data.id, selectedTabId);
    };

    const isPanelLoading = ref(false);

    const handleLoadingStateChange = (isLoading: any) => {
      isPanelLoading.value = isLoading;
    };

    // Initialize dashboard run ID management
    const runId = ref(props.runId || getUUID().replace(/-/g, ""));

    // Watch for changes in the runId prop and update local runId
    watch(
      () => props.runId,
      (newRunId) => {
        if (newRunId) {
          runId.value = newRunId;
        }
      },
    );

    const generateNewDashboardRunId = () => {
      const newRunId = getUUID().replace(/-/g, "");
      runId.value = newRunId;
      // Emit the new run ID to parent component
      emit("update:runId", newRunId);
      return newRunId;
    };

    const onRefreshPanel = async (shouldRefreshWithoutCache = false) => {
      // Need to generate a new run id when refreshing the panel
      generateNewDashboardRunId();

      if (isPanelLoading.value) return;

      isPanelLoading.value = true;
      try {
        await emit("refreshPanelRequest", props.data.id, shouldRefreshWithoutCache);
      } finally {
        isPanelLoading.value = false;
      }
    };
    const getDependentVariablesData = () =>
      getVariablesReferencedInQueries(props.variablesData?.values, props.data.queries);

    // Check if any dependent variable's value has changed
    const variablesDataUpdated = computed(() => {
      // Get dependent variables
      const dependentVariables = getDependentVariablesData();

      // Validate dependentVariables and currentVariablesData
      if (!Array.isArray(dependentVariables)) {
        return false;
      }
      if (!Array.isArray(props.currentVariablesData.values)) {
        return false;
      }

      // Check if any dependent variable's value has changed
      return dependentVariables.some((dependentVariable) => {
        if (!dependentVariable || !dependentVariable.name) {
          return false;
        }

        // Find the corresponding variable in currentVariablesData
        const refreshedVariable = props.currentVariablesData.values.find(
          (varData: any) => varData.name === dependentVariable.name,
        );

        if (!refreshedVariable) {
          return false; // Assume no change if no matching variable
        }

        // Compare values
        const currentValue = dependentVariable.value;
        const refreshedValue = refreshedVariable.value;

        // Handle both array and primitive types for value comparison
        return Array.isArray(currentValue)
          ? !isEqual(currentValue, refreshedValue)
          : currentValue !== refreshedValue;
      });
    });

    const refreshTooltip = computed(() => {
      if (props.isTimeRangeWaiting) {
        return variablesDataUpdated.value
          ? t("dashboard.refreshToApplyTimeRangeAndVariables")
          : t("dashboard.refreshToApplyTimeRange");
      }
      return variablesDataUpdated.value ? t("panel.refreshToApplyVariables") : t("panel.refresh");
    });

    const errorData = ref("");
    const kioskHealth = inject(KIOSK_PANEL_HEALTH_KEY, null);
    const onError = (error: any) => {
      if (typeof error === "string") {
        errorData.value = error;
      } else {
        errorData.value = error?.message ?? "";
      }
      if (props.data?.id) {
        kioskHealth?.report(props.data.id, {
          message: errorData.value,
          code: typeof error === "string" ? null : error?.code,
        });
      }
    };
    const queryFailureText = computed(() =>
      [...new Set(panelDiagnostics.value?.queryFailures ?? [])].join("\n"),
    );
    // The query-failed chip is hidden in kiosk, so a failed query beside drawn ones flags the panel.
    const kioskError = computed(() => errorData.value || queryFailureText.value);
    watch(queryFailureText, (message) => {
      if (!props.data?.id || errorData.value) return;
      kioskHealth?.report(props.data.id, message ? { message, partial: true } : null);
    });
    const kioskFailed = computed(() => !!props.kiosk && !!kioskError.value);
    const kioskErrorSummary = computed(() => raw(summarizePanelError(kioskError.value)));
    const kioskErrorFull = computed(() => raw(kioskError.value));
    const kioskStale = computed(() => !!props.kiosk && !!kioskHealth?.outage.value);
    const kioskSawLoading = ref(false);
    const kioskSettledTimeout = ref(false);
    // Latched: once the first result or error is in, later refreshes never bring the skeleton back.
    const kioskSettledOnce = ref(false);
    const kioskSettled = computed(() => {
      if (kioskSettledOnce.value || kioskSettledTimeout.value || errorData.value) return true;
      // Before any load starts only real data counts; tables report noData "" before they have rows.
      if (kioskSawLoading.value) return !isPanelLoading.value;
      return !PanleSchemaRendererRef.value?.noData && props.data?.type !== "table";
    });
    watch(isPanelLoading, (loading) => {
      if (loading) kioskSawLoading.value = true;
    });
    watch(kioskSettled, (settled) => {
      if (settled) kioskSettledOnce.value = true;
    });
    // A panel that is genuinely empty and never loads (cache hit) must not keep its skeleton forever.
    let kioskSettleTimer: ReturnType<typeof setTimeout> | null = null;
    onMounted(() => {
      if (props.kiosk)
        kioskSettleTimer = setTimeout(() => (kioskSettledTimeout.value = true), 15000);
    });
    onBeforeUnmount(() => {
      if (kioskSettleTimer) clearTimeout(kioskSettleTimer);
    });
    onMounted(() => {
      if (props.data?.id) kioskHealth?.register(props.data.id);
    });
    onBeforeUnmount(() => {
      if (props.data?.id) kioskHealth?.unregister(props.data.id);
    });

    const isPartialData = ref(false);

    const handleIsPartialDataUpdate = (isPartial: boolean) => {
      isPartialData.value = isPartial;
    };

    // Register in the module-level download registry so that
    // window.oo_logAllPanelsJSON() can print panel data from the console,
    // and in panelCsvRegistry so window.oo_getAllPanelsCsv() can collect CSV data.
    onMounted(() => {
      const panelId = props.data?.id;
      if (panelId) {
        panelDownloadRegistry.set(panelId, () =>
          PanleSchemaRendererRef.value?.logDataAsJSON(panelTitle.value),
        );
        panelCsvRegistry.set(
          panelId,
          () => PanleSchemaRendererRef.value?.getPanelCsvData(panelTitle.value) ?? null,
        );
      }
    });

    // Add cleanup on component unmount
    onBeforeUnmount(() => {
      // Unregister from download registry
      const panelId = props.data?.id;
      if (panelId) {
        panelDownloadRegistry.delete(panelId);
        panelCsvRegistry.delete(panelId);
      }

      // Clear any pending timeouts or intervals
      // Reset refs to help with garbage collection
      metaData.value = null;
      errorData.value = "";

      // Clear the PanelSchemaRenderer reference
      if (PanleSchemaRendererRef.value) {
        PanleSchemaRendererRef.value = null;
      }
    });

    const currentPanelData = computed(() => {
      // panelData is a ref exposed by PanelSchemaRenderer
      const rendererData = PanleSchemaRendererRef.value?.panelData || {};
      return {
        ...rendererData,
        config: props.data?.config || {},
      };
    });

    // ── Panel hover keyboard shortcuts ────────────────────────────────────
    // Direct keydown listener — avoids ShortcutManager conflicts when many
    // panels are mounted at the same time. Only fires when this panel is hovered.
    const handlePanelKeydown = (e: KeyboardEvent) => {
      if (props.viewOnly || props.kiosk) return;
      if (!isCurrentlyHoveredPanel.value) return;
      if (isInputFocused()) return;
      if (isLayoutEditing.value && !["v", "V", "i", "I"].includes(e.key)) return;
      // These are single-letter shortcuts — never fire while a modifier is held.
      // Otherwise combos like Alt+Left (panel-editor "Discard & go back") leaking
      // a still-held Alt into the next keystroke would wrongly trigger edit/view.
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "v" || e.key === "V") {
        e.preventDefault();
        emit("onViewPanel", props.data.id);
      } else if (e.key === "i" || e.key === "I") {
        e.preventDefault();
        showViewPanel.value = true;
      } else if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        onEditPanel(props.data);
      } else if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        onDuplicatePanel(props.data);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        // Mac: physical Delete key fires Backspace; Fn+Delete fires Delete
        e.preventDefault();
        confirmDeletePanelDialog.value = true;
      }
    };

    onMounted(() => window.addEventListener("keydown", handlePanelKeydown));
    onBeforeUnmount(() => window.removeEventListener("keydown", handlePanelKeydown));

    // An alert list reads the alerts API, so it has no query to build an alert from.
    const canCreateAlert = computed(
      () => props.data?.type !== "alert-list" && (metaData.value?.queries?.length ?? 0) > 0,
    );

    // Guards that used to fire as toasts AFTER the user clicked "Create alert".
    // Stated up front as a disabled reason instead — a dead-end click is worse
    // than a control that explains itself.
    const alertDisabledReason = computed(() => {
      const visible = (props.data?.queries ?? []).filter((query: any) => !query?.config?.hide);
      if (!visible.length) return t("panel.noQueriesToCreateAlert");
      // The alert form offers no enrichment-table stream type, so the prefill would be rejected.
      if (isEnrichmentTablePanel(props.data)) return t("panel.enrichmentTableAlertUnsupported");
      // A formula's stream comes from its inputs' text; any other query needs its own.
      if (!visible.some((query: any) => isFormulaQuery(query) || query?.fields?.stream)) {
        return t("panel.panelQueryMustHaveStream");
      }
      return null;
    });

    return {
      panelDoor,
      aiMenuShown,
      assistantMenuItemsShown,
      exploreMenuItemsShown,
      queryHandoff,
      openQueryInMetrics,
      copyPanelQuery,
      props,
      goToLogsLocked,
      goToLogsLockedReason,
      exemplarsEligible,
      exemplarOverride,
      exemplarsOn,
      setExemplarOverride,
      exemplarToggleAtRest,
      exemplarErrorMessage,
      failedAnnotationSourcesLabel,
      truncatedAnnotationSourcesLabel,
      curatedBadge,
      curatedBadgeText,
      curatedBadgeTooltip,
      injectedNotice,
      curatedNoData,
      curatedAllClear,
      curatedTile,
      curatedTableOwnsEmpty,
      onCuratedSeriesData,
      panelTitle,
      titleMeta,
      showInlineDescription,
      panelFileName,
      menuTitle,
      alertDisabledReason,
      canCreateAlert,
      onEditPanel,
      onNoticeEditPanel,
      showDraftDot,
      onLogPanel,
      onDuplicatePanel,
      deletePanelDialog,
      isCurrentlyHoveredPanel,
      onPanelFocusIn,
      onPanelFocusOut,
      isLayoutEditing,
      hoverRevealClass,
      previewView,
      showDataViewToggle,
      isDataView,
      showDataOverlay,
      previewRawData,
      hasNoticeChips,
      showViewPanel,
      dependentAdHocVariable,
      confirmDeletePanelDialog,
      PanleSchemaRendererRef,
      confirmMovePanelDialog,
      movePanelDialog,
      onRefreshPanel,
      variablesDataUpdated,
      refreshTooltip,
      onError,
      errorData,
      kioskFailed,
      kioskErrorSummary,
      kioskErrorFull,
      kioskStale,
      kioskSettled,
      isPanelLoading,
      handleLoadingStateChange,
      limitNumberOfSeriesWarningMessage,
      handleLimitNumberOfSeriesWarningMessageUpdate,
      sparklineWarning,
      handleSparklineWarningUpdate,
      isPartialData,
      handleIsPartialDataUpdate,
      t,
      raw,
      showLegendsDialog,
      currentPanelData,
      store,
      metaDataValue,
      handleResultMetadataUpdate,
      handleLastTriggeredAtUpdate,
      isCachedDataDifferWithCurrentTimeRange,
      handleIsCachedDataDifferWithCurrentTimeRangeUpdate,
      lastTriggeredAt,
      maxQueryRangeWarning,
      metaData,
      panelDiagnostics,
      handlePanelDiagnosticsUpdate,
      seriesLimit,
      handleSeriesLimitUpdate,
      handleRegionJoinUpdate,
      handleSankeyNoticeUpdate,
      handleTreemapNoticeUpdate,
      handleFunnelNoticeUpdate,
      handleFlameGraphNoticeUpdate,
      handleBoxplotNoticeUpdate,
      handleHostmapNoticeUpdate,
      handleHeatmapNoticeUpdate,
      canEditFromNotice,
      canRefreshFromNotice,
      panelNoticeProps,
      canInspectFromNotice,
    };
  },
  methods: {
    onPanelModifyClick(evt: any) {
      if (evt == "ViewPanel") {
        this.$emit("onViewPanel", this.props.data.id);
      } else if (evt == "EditPanel") {
        this.onEditPanel(this.props.data);
      } else if (evt == "DeletePanel") {
        this.confirmDeletePanelDialog = true;
      } else if (evt == "DuplicatePanel") {
        this.onDuplicatePanel(this.props.data);
      } else if (evt == "MovePanel") {
        this.confirmMovePanelDialog = true;
      } else if (evt == "EditLayout") {
        this.$emit("onEditLayout", this.props.data.id);
      } else if (evt == "Refresh") {
        this.onRefreshPanel(true);
      }
    },
    /**
     * The panel's contribution to alert creation: a pure snapshot in, an
     * AlertPrefill out. Everything downstream — the confirm dialog, the
     * transport, the form — is shared with every other surface.
     */
    buildPanelAlertPrefill(options: AlertBuildOptions = {}) {
      const queries = this.props.data.queries || [];
      // A saved-hidden query is not drawn, so it is not what the user means to alert on.
      const visible = alertableQueryIndexes(
        queries,
        queries.flatMap((query: PanelQueryShape, i: number) => (query?.config?.hide ? [] : [i])),
      );
      const queryIndex = options.queryIndex ?? visible[0] ?? 0;
      return buildPrefillFromPanel({
        panelTitle: this.props.data.title,
        panelId: this.props.data.id,
        panelType: this.props.data.type,
        queries,
        queryType: this.props.data.queryType,
        queryIndex,
        queryChoices:
          visible.length > 1
            ? panelQueryChoices(queries, this.metaData?.queries, visible)
            : undefined,
        executedQuery: executedPanelQuery(this.metaData?.queries, queryIndex),
        metadataQueries: this.metaData?.queries,
        timeRange: this.props.selectedTimeDate,
      });
    },
  },
});
</script>
