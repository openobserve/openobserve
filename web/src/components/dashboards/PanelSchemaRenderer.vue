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
  <!-- eslint-disable-next-line vuejs-accessibility/mouse-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- hover tracking for the pointer-placed popups; the panel's Data view shows the values from the keyboard -->
  <div
    ref="panelRootRef"
    class="h-full w-full"
    :class="
      legendTable.visible.value && ['flex', legendTable.beside.value ? 'flex-row' : 'flex-col']
    "
    @mouseleave="hidePopupsAndOverlays"
    @mouseenter="showPopupsAndOverlays"
  >
    <div
      class="relative"
      ref="chartPanelRef"
      :class="[chartPanelClass, legendTable.visible.value ? 'min-h-0 min-w-0 flex-1' : 'h-full']"
    >
      <div
        v-if="(!errorDetail?.message || showsCustomChartError) && !isAwaitingFirstLoad"
        v-show="!errorDetail?.message"
        :style="{ height: chartPanelHeight, width: '100%' }"
      >
        <MapsRenderer
          v-if="panelSchema.type == 'maps'"
          :data="panelData.chartType == 'maps' ? panelData : { options: {} }"
        ></MapsRenderer>
        <GeoMapRenderer v-else-if="panelSchema.type == 'geomap'" :data="geoMapRendererData" />
        <PromQLTableChart
          v-else-if="panelSchema.type == 'table' && panelSchema.queryType === 'promql'"
          ref="tableRendererRef"
          :data="tableRendererData"
          :config="panelSchema.config"
          :enable-filtering="!!panelSchema.config?.table_filtering && !store.state.printMode"
          :empty-text="customNoDataText ? noDataTitle : null"
          @row-click="onPanelClick"
        />
        <TableRenderer
          v-else-if="panelSchema.type == 'table'"
          :data="tableRendererData"
          :value-mapping="panelSchema?.config?.mappings ?? []"
          @row-click="onPanelClick"
          @explore-cell="(params) => exploreCellInLogs(params.columnId, params.value, params.row)"
          @format-column="onFormatColumn"
          ref="tableRendererRef"
          :wrap-cells="panelSchema.config?.wrap_table_cells"
          :density="panelSchema.config?.table_density"
          :show-pagination="panelSchema.config?.table_pagination && !store.state.printMode"
          :rows-per-page="panelSchema.config?.table_pagination_rows_per_page"
          :enable-filtering="!!panelSchema.config?.table_filtering && !store.state.printMode"
          :expandable-rows="!!panelSchema.config?.table_expandable_rows"
          :row-key-fields="tableRowKeyFields"
          :enable-column-format="enableColumnFormat"
          :drilldown-columns="
            store.state.printMode || store.state.kioskMode || !allowDrilldown
              ? []
              : drilldownColumnAliases
          "
          :drilldown-all-columns="
            !store.state.printMode &&
            !store.state.kioskMode &&
            allowDrilldown &&
            drilldownAllColumns
          "
        >
          <template v-if="customNoDataText" #empty>
            <OEmptyState
              size="inline"
              icon="bar-chart"
              :title="noDataTitle"
              :backdrop="false"
              data-test="no-data"
            />
          </template>
        </TableRenderer>
        <div
          v-else-if="panelSchema.type == 'html'"
          class="column flex h-full w-full flex-1 flex-col"
        >
          <HTMLRenderer
            :htmlContent="panelSchema.htmlContent"
            class="flex h-full w-full flex-col"
            :variablesData="textPanelVariablesData"
            :tabId="tabId"
            :panelId="panelSchema.id"
          />
        </div>
        <div
          v-else-if="panelSchema.type == 'markdown'"
          class="column flex h-full w-full flex-1 flex-col"
        >
          <MarkdownRenderer
            :markdownContent="panelSchema.markdownContent"
            class="flex h-full w-full flex-col"
            :variablesData="textPanelVariablesData"
            :tabId="tabId"
            :panelId="panelSchema.id"
          />
        </div>

        <AlertListPanelRenderer
          v-else-if="panelSchema.type == 'alert-list'"
          :config="panelSchema.config"
          :refresh-signal="selectedTimeObj"
          :empty-text="customNoDataText ? noDataTitle : null"
        />
        <FlameGraphPanelRenderer
          v-else-if="panelSchema.type == 'flame-graph'"
          :data="panelData.chartType == 'flame-graph' ? panelData : null"
          :config="panelSchema.config"
        />
        <LogsPanelRenderer
          v-else-if="panelSchema.type == 'logs'"
          :data="panelData.chartType == 'logs' ? panelData : null"
          :config="panelSchema.config"
        />
        <CustomChartSandboxRenderer
          v-else-if="panelSchema.type == 'custom_chart'"
          :run="customChartRun"
          class="flex h-full w-full flex-col"
          @error="onCustomChartError"
          @rendered="onCustomChartRendered"
        />
        <!-- eslint-disable-next-line vuejs-accessibility/mouse-events-have-key-events -- chart engine events, not DOM ones; the panel's Data view shows the values from the keyboard -->
        <ChartRenderer
          v-else
          ref="chartRendererRef"
          :data="chartRendererData"
          :height="chartPanelHeight"
          :label="raw(panelTitle)"
          :render-type="panelSchema?.type === 'metric' ? 'svg' : 'canvas'"
          @updated:data-zoom="(event) => !store.state.kioskMode && onDataZoom(event)"
          @error="errorDetail = $event"
          @click="
            (event: any) =>
              event.componentType === 'markLine' &&
              event.data?.deployKey &&
              panelSchema.config?.chart_mark_line_click
                ? panelSchema.config.chart_mark_line_click(event.data)
                : onPanelClick(event)
          "
          @contextmenu="(event) => !store.state.kioskMode && onChartContextMenu(event)"
          @domcontextmenu="(event) => !store.state.kioskMode && onChartDomContextMenu(event)"
          :find-line-on-context-menu="findsLineOnContextMenu"
          :context-menu-alert="!store.state.kioskMode && !!allowAlertCreation"
          :context-menu-points="pointMenuAllowed"
          @mouseover="onChartMouseOver"
          @mouseout="onChartMouseOut"
          @finished="onChartFinished"
          @painted="onChartPainted"
        />
        <ExemplarMarkerList
          v-if="exemplarPoints.length"
          :points="exemplarPoints"
          :timezone="store.state.timezone"
          :format-value="formatExemplarValue"
          @focus-marker="(point) => exemplarInteraction.openCard(point.marker, true)"
          @activate-marker="(point) => exemplarInteraction.follow(point.marker)"
        />
        <ExemplarCard
          v-if="exemplarActiveMarker"
          :marker="exemplarActiveMarker"
          :query-labels="exemplarQueryLabels"
          :unit="exemplarActiveUnit.unit"
          :unit-custom="exemplarActiveUnit.unitCustom ?? undefined"
          :decimals="panelSchema.config?.decimals"
          :timezone="store.state.timezone"
          :verdict="exemplarVerdict"
          :anchor="exemplarCardAnchor"
          :clamped="exemplarActiveClamp"
          :locked-reason="tracesLocked ? tracesLockedReason : undefined"
          @enter="exemplarInteraction.onCardEnter"
          @leave="exemplarInteraction.onCardLeave"
          @open-trace="exemplarInteraction.openTrace"
        />
        <QueryAnnotationTooltip
          v-if="hoveredQueryAnnotation"
          :marker="hoveredQueryAnnotation.marker"
          :timezone="store.state.timezone"
          :x="hoveredQueryAnnotation.x"
          :y="hoveredQueryAnnotation.y"
        />
      </div>
      <div
        v-if="metricItems.length && !noData && !loading"
        class="pointer-events-none absolute inset-0 z-8"
        data-test="dashboard-metric-copy-overlay"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- focusable where the value drills down; a button role cannot hold the copy button inside -->
        <div
          role="group"
          :aria-label="m.text"
          :tabindex="metricDrilldownEnabled ? 0 : undefined"
          class="focus-visible:ring-focus-ring-accent pointer-events-auto absolute focus-visible:ring-2 focus-visible:ring-inset"
          v-for="m in metricItems"
          :key="m.idx"
          :style="metricZoneStyle(m)"
          data-test="dashboard-metric-zone"
          @mouseenter="hoveredMetricIdx = m.idx"
          @mouseleave="hoveredMetricIdx = null"
          @focusin="hoveredMetricIdx = m.idx"
          @focusout="hoveredMetricIdx = null"
          @click="onMetricZoneClick(m, $event)"
          @keydown.enter.self.prevent="onMetricZoneEnter(m, $event)"
          @contextmenu="onMetricZoneContextMenu(m, $event)"
        >
          <OTooltip v-if="m.fullLabel" :content="m.fullLabel" />
          <OButton
            v-if="m.iconStyle"
            :aria-label="t('common.copyToClipboard')"
            class="absolute focus-visible:opacity-100"
            :class="{
              'pointer-events-none opacity-0':
                hoveredMetricIdx !== m.idx && metricCopiedIdx !== m.idx,
            }"
            variant="ghost"
            size="icon-xs-sq"
            :style="m.iconStyle"
            @click="copyMetricItem(m)"
            data-test="dashboard-metric-copy-btn"
            :data-copied="metricCopiedIdx === m.idx ? 'true' : undefined"
          >
            <OIcon :name="metricCopiedIdx === m.idx ? 'check' : 'content-copy'" size="sm" />
          </OButton>
        </div>
      </div>
      <PanelChartPlaceholder
        v-if="showsChartPlaceholder"
        class="absolute inset-0"
        data-test="panel-chart-placeholder"
      />
      <OEmptyState
        v-if="
          noData &&
          !isAwaitingFirstLoad &&
          !errorDetail?.message &&
          panelSchema.type != 'maps' &&
          panelSchema.type != 'table' &&
          !loading &&
          !panelSchema.config?.curated_no_data_eligible
        "
        size="inline"
        icon="bar-chart"
        :title="noDataTitle"
        :backdrop="false"
        data-test="no-data"
        class="noData [container-type:size] absolute! inset-0 h-full !min-h-0 w-full !p-2"
      />
      <div
        v-if="errorDetail?.message && !panelSchema?.error_config?.custom_error_handeling"
        class="absolute top-[20%] h-[80%] w-full overflow-hidden text-center text-ellipsis"
        data-test="panel-schema-renderer-error-message"
      >
        <OIcon size="md" name="warning" />
        <div class="h-4/5 w-full">
          {{
            errorDetail?.code?.toString().startsWith("4")
              ? errorDetail.message
              : t("common.errorLoadingData")
          }}
        </div>
      </div>
      <div
        v-if="
          errorDetail?.message &&
          panelSchema?.error_config?.custom_error_handeling &&
          !panelSchema?.error_config?.default_data_on_error &&
          panelSchema?.error_config?.custom_error_message
        "
        class="absolute top-[20%] h-[80%] w-full overflow-hidden text-center text-ellipsis"
        data-test="panel-schema-renderer-custom-error-message"
      >
        {{ panelSchema?.error_config?.custom_error_message }}
      </div>
      <div class="absolute top-0 z-999 flex w-full">
        <LoadingProgress
          :loading="loading"
          :loadingProgressPercentage="loadingProgressPercentage"
        />
      </div>

      <!-- Page-level Escape handlers stand down while any role="menu" is in the page, so a closed one has none. -->
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- the role is bound: it is a menu while open -->
      <div
        class="rounded-default bg-dropdown-bg shadow-overlay absolute top-0 left-0 z-9999999 hidden min-w-50 border border-transparent px-0 py-1 whitespace-nowrap"
        data-test="drilldown-menu"
        ref="drilldownPopUpRef"
        :role="drilldownMenuOpen ? 'menu' : undefined"
        tabindex="-1"
        @focusout="onDrilldownMenuFocusOut"
        @keydown.escape.stop="closeDrilldownMenuByKey"
        @mouseleave="hidePopupsAndOverlays"
      >
        <template v-for="(drilldown, index) in drilldownArray" :key="JSON.stringify(drilldown)">
          <OSeparator
            v-if="
              drilldown._isCrossLink &&
              Number(index) > 0 &&
              !drilldownArray[Number(index) - 1]._isCrossLink
            "
          />
          <div
            v-if="drilldownLockedReason(drilldown)"
            class="text-dropdown-item-disabled flex cursor-not-allowed items-center px-4 py-2 text-sm"
            aria-disabled="true"
            role="menuitem"
            tabindex="0"
            :data-test="`drilldown-menu-item-${drilldown.name}`"
          >
            <OIcon
              size="xs"
              class="text-icon-locked me-2"
              name="lock"
              :data-test="`drilldown-menu-item-${drilldown.name}-lock`"
            />
            <span class="flex min-w-0 flex-col">
              <span class="select-none">{{ drilldown.name }}</span>
              <span
                class="text-text-secondary text-xs select-none"
                :data-test="`drilldown-menu-item-${drilldown.name}-reason`"
                >{{ drilldownLockedReason(drilldown) }}</span
              >
            </span>
          </div>
          <div
            role="menuitem"
            tabindex="0"
            @keydown.enter.prevent="openDrilldownByKey(index)"
            @keydown.space.prevent="openDrilldownByKey(index)"
            v-else
            class="focus-visible:ring-focus-ring-accent text-dropdown-item-text hover:bg-dropdown-item-hover-bg active:bg-dropdown-item-active-bg flex cursor-pointer items-center px-4 py-2 text-sm transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset"
            :data-test="`drilldown-menu-item-${drilldown.name}`"
            @click="openDrilldown(index)"
          >
            <OIcon size="xs" class="me-2" :name="drilldown._isCrossLink ? 'open-in-new' : 'link'" />
            <span class="select-none">{{ drilldown.name }}</span>
          </div>
        </template>
      </div>
      <div
        class="border-border-default rounded-default bg-surface-base absolute top-0 left-0 z-9999999 hidden max-w-50 border p-0.75 [overflow-wrap:break-word] whitespace-normal [word-wrap:break-word]"
        ref="annotationPopupRef"
      >
        <div class="relative flex flex-row items-center px-2 py-1 break-words">
          <span class="break-words">{{ selectedAnnotationData.text }}</span>
        </div>
      </div>
      <!-- Annotation Dialog -->
      <AddAnnotation
        v-if="isAddAnnotationDialogVisible"
        :dashboardId="dashboardId"
        :annotation="annotationToAddEdit"
        @close="closeAddAnnotation"
        @saved="reloadAnnotations"
        :panelsList="panelsList"
      />
      <!-- Alert Context Menu -->
      <AlertContextMenu
        :visible="contextMenuVisible"
        :x="contextMenuPosition.x"
        :y="contextMenuPosition.y"
        :value="contextMenuValue"
        :panel-query-index="contextMenuData?.panelQueryIndex"
        :series-role="contextMenuData?.seriesRole"
        :unit="panelSchema?.config?.unit"
        :unit-custom="panelSchema?.config?.unit_custom"
        :locked="alertsLocked"
        :locked-reason="alertsLockedReason"
        :show-alert="contextMenuShowsAlert"
        :content-key="pointMenuKey"
        @select="handleCreateAlert"
        @close="hideContextMenu"
      >
        <template v-if="pointExploreItems.length" #points>
          <template v-for="item in pointExploreItems" :key="item.id">
            <div
              v-if="item.state !== 'enabled'"
              class="text-dropdown-item-disabled rounded-default flex cursor-not-allowed items-center gap-2 px-3 py-1.5 text-sm"
              role="menuitem"
              aria-disabled="true"
              tabindex="0"
              :aria-busy="item.state === 'pending' ? 'true' : undefined"
              :data-test="`point-menu-item-${item.id}`"
            >
              <OIcon
                v-if="item.state === 'locked'"
                size="sm"
                class="text-icon-locked shrink-0"
                name="lock"
                :data-test="`point-menu-item-${item.id}-lock`"
              />
              <OIcon
                v-else-if="item.state === 'pending'"
                size="sm"
                class="shrink-0"
                name="hourglass-empty"
                :data-test="`point-menu-item-${item.id}-pending`"
              />
              <OIcon
                v-else
                size="sm"
                class="shrink-0"
                :name="item.icon"
                :data-test="`point-menu-item-${item.id}-unavailable`"
              />
              <span class="flex min-w-0 flex-col gap-0.5">
                <span class="select-none">{{ item.label }}</span>
                <OTruncatedText
                  :lines="2"
                  class="text-text-secondary max-w-80 text-xs leading-snug break-words whitespace-normal select-none"
                  :data-test="`point-menu-item-${item.id}-reason`"
                  >{{ item.detail }}</OTruncatedText
                >
              </span>
            </div>
            <div
              v-else
              class="focus-visible:ring-focus-ring-accent text-dropdown-item-text hover:bg-dropdown-item-hover-bg active:bg-dropdown-item-active-bg rounded-default flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset"
              role="menuitem"
              tabindex="0"
              @keydown.enter.prevent="item.open"
              @keydown.space.prevent="item.open"
              :data-test="`point-menu-item-${item.id}`"
              @click="item.open"
            >
              <OIcon size="sm" class="shrink-0" :name="item.icon" />
              <span class="flex min-w-0 flex-col gap-0.5">
                <span class="select-none">{{ item.label }}</span>
                <OTruncatedText
                  :lines="2"
                  class="text-text-secondary max-w-80 text-xs leading-snug break-words whitespace-normal select-none"
                  :data-test="`point-menu-item-${item.id}-detail`"
                  >{{ item.detail }}</OTruncatedText
                >
              </span>
            </div>
          </template>
        </template>
      </AlertContextMenu>
    </div>

    <div
      v-if="legendTable.visible.value"
      class="shrink-0 overflow-hidden"
      :class="
        legendTable.beside.value
          ? 'border-border-default h-full border-s'
          : 'border-border-default h-2/5 border-t'
      "
      :style="legendTable.boxStyle.value"
    >
      <PanelLegendTable
        :rows="legendTable.rows.value"
        :value-keys="legendTable.valueKeys.value"
        :value-width="legendTable.valueWidth.value"
        :name-min-width="legendTable.nameMinWidth.value"
        :pin-names="legendTable.pinNames.value"
        :hidden-names="legendTable.hiddenNames.value"
        :active-name="legendTable.activeName.value"
        @toggle="legendTable.toggle"
        @hover="legendTable.hover"
      />
    </div>

    <!-- Cell explorer drawer -->
    <ODrawer
      v-model:open="cellDrawer.open"
      inset-beside
      side="right"
      :width="85"
      bleed
      :title="cellDrawerTitle"
      data-test="dashboard-cell-explorer-drawer"
      :close-guard="cellDrawerCloseGuard"
      @update:open="onCellDrawerOpenChange"
    >
      <DashboardLogDrawer
        v-if="cellDrawer.open"
        :stream="cellDrawer.stream"
        :stream-type="cellDrawer.streamType"
        :field="cellDrawer.field"
        :value="cellDrawer.value"
        :start-time="cellDrawer.startTime"
        :end-time="cellDrawer.endTime"
        :base-where="cellDrawer.baseWhere"
        :filters="cellDrawer.filters"
        :mode="cellDrawer.mode"
        :panel-title="panelSchema?.title"
      />
    </ODrawer>
  </div>
</template>

<script lang="ts">
import {
  defineComponent,
  watch,
  ref,
  shallowRef,
  toRefs,
  computed,
  inject,
  nextTick,
  defineAsyncComponent,
  h,
  provide,
  onMounted,
  onUnmounted,
  toRaw,
  type PropType,
} from "vue";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { chartColor } from "@/utils/chartTheme";
import { gt, raw, useI18nTyped } from "@/types/i18n";
import { usePanelTitle } from "@/composables/dashboard/usePanelTitle";
import { usePanelDataLoader } from "@/composables/dashboard/usePanelDataLoader";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";
import { isTrellisActive } from "@/utils/dashboard/chartTypeGroups";
import { withoutChartLegend } from "@/utils/dashboard/legendTable";
import { usePanelLegendTable } from "@/composables/dashboard/usePanelLegendTable";
import {
  CustomChartSkippedError,
  panelRefreshEpoch,
  type CustomChartContext,
} from "@/utils/dashboard/customChartRun";
import type { CustomChartRun } from "@/utils/dashboard/customChartSandbox";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { getDataValue } from "@/utils/dashboard/aliasUtils";
import { showsMissingValue } from "@/utils/dashboard/tableConfigUtils";
import useDashboardPanelData from "@/composables/dashboard/useDashboardPanel";
import { useRoute, useRouter } from "vue-router";
import useNotifications from "@/composables/useNotifications";
import { panelAxisLabels, validateSQLPanelFields } from "@/utils/dashboard/panelValidation";
import { useAnnotationsData } from "@/composables/dashboard/useAnnotationsData";
import { usePanelAnnotationSources } from "@/composables/dashboard/usePanelAnnotationSources";
import { fadeCrowdedMarkers } from "@/utils/dashboard/annotationCrowding";
import QueryAnnotationTooltip from "./QueryAnnotationTooltip.vue";
import type { QueryAnnotationMarker } from "@/ts/interfaces/dashboard";
import {
  getVariablesReferencedInQueries,
  withTimeRangeVariables,
} from "@/utils/dashboard/variables/variablesUtils";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import {
  forecastPointOf,
  usePanelAlertCreation,
  usePanelDownload,
  TABLE_EXPORT_ROW_LIMIT,
  shownQueriesCapped,
  type TableExport,
} from "@/composables/dashboard/usePanelActions";
import { usePanelDrilldown } from "@/composables/dashboard/usePanelDrilldown";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import {
  logsDrawerAccepts,
  type FieldFilter,
  type ExplorerMode,
} from "@/utils/dashboard/chartPointExplore";
import { alertableQueryIndexes } from "@/utils/alerts/prefill/fromPanel";
import { overlayNewDataOnOldOptions, isOverlayEligible } from "@/utils/dashboard/streaming";
import { usePanelExemplars } from "@/composables/dashboard/usePanelExemplars";
import { usePanelExemplarInteraction } from "@/composables/dashboard/usePanelExemplarInteraction";
import { useExemplarTraceLookup } from "@/composables/dashboard/useExemplarTraceLookup";
import {
  EXPLORER_BACK_KEY,
  createExplorerBack,
} from "@/composables/dashboard/useExplorerDetailKeys";
import {
  applyExemplarSeries,
  seriesValueExtent,
  toChartTimeMs,
} from "@/utils/dashboard/exemplars/applyExemplarSeries";
import { isExemplarEligible } from "@/utils/dashboard/exemplars/exemplarEligibility";
import {
  applyHeatmapExemplarSeries,
  cachedHeatmapExemplarPlacement,
} from "@/utils/dashboard/exemplars/heatmapExemplars";
import { buildExemplarTraceRoute } from "@/utils/dashboard/exemplars/exemplarTraceRoute";
import {
  exemplarBaseUnit,
  exemplarPlacement,
  interpolateParsed,
  parseSeries,
} from "@/utils/dashboard/exemplars/exemplarPlacement";
import { formatUnitValue, getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";
import ExemplarCard from "@/components/dashboards/exemplars/ExemplarCard.vue";
import ExemplarMarkerList from "@/components/dashboards/exemplars/ExemplarMarkerList.vue";
import type { ExemplarMarker, InjectedExemplars, TraceVerdict } from "@/ts/interfaces/exemplars";
import { detectChunkingDirection } from "@/utils/dashboard/chunkingDirection";
import type { SeriesLimitInfo } from "@/utils/dashboard/panelDiagnostics";
import type { RegionJoinInfo } from "@/utils/dashboard/convertMapsData";
import type { SankeyNotice } from "@/utils/dashboard/convertSankeyData";
import type { TreemapNotice } from "@/utils/dashboard/convertTreemapData";
import type { FunnelNotice } from "@/utils/dashboard/convertFunnelData";
import type { FlameGraphNotice } from "@/utils/dashboard/convertFlameGraphPanelData";
import type { BoxplotNotice } from "@/utils/dashboard/convertBoxplotData";
import type { HostmapNotice } from "@/utils/dashboard/convertHostmapData";
import type { HeatmapNotice } from "@/utils/dashboard/heatmapDefaults";

interface CustomChartVariable {
  name: string;
  value?: unknown;
  type?: string;
}

const ChartRenderer = defineAsyncComponent(() => {
  return import("@/components/dashboards/panels/ChartRenderer.vue");
});

const TableRenderer = defineAsyncComponent(() => {
  return import("@/components/dashboards/panels/TableRenderer.vue");
});

const PromQLTableChart = defineAsyncComponent(() => {
  return import("@/components/dashboards/panels/PromQLTableChart.vue");
});

const PanelLegendTable = defineAsyncComponent(() => import("./panels/PanelLegendTable.vue"));

const GeoMapRenderer = defineAsyncComponent(() => {
  return import("@/components/dashboards/panels/GeoMapRenderer.vue");
});

const MapsRenderer = defineAsyncComponent(() => {
  return import("@/components/dashboards/panels/MapsRenderer.vue");
});

const HTMLRenderer = defineAsyncComponent(() => {
  return import("./panels/HTMLRenderer.vue");
});

const MarkdownRenderer = defineAsyncComponent(() => {
  return import("./panels/MarkdownRenderer.vue");
});

const AlertListPanelRenderer = defineAsyncComponent(
  () => import("./panels/AlertListPanelRenderer.vue"),
);
const FlameGraphPanelRenderer = defineAsyncComponent(
  () => import("./panels/FlameGraphPanelRenderer.vue"),
);
const LogsPanelRenderer = defineAsyncComponent(() => import("./panels/LogsPanelRenderer.vue"));

const AddAnnotation = defineAsyncComponent(() => {
  return import("./addPanel/AddAnnotation.vue");
});
// A failed chunk shows the load error; no Retry, since a browser repeats the failure until the page reloads.
const loadCustomChartSandbox = () => import("./panels/CustomChartSandboxRenderer.vue");
const CustomChartSandboxRenderer = defineAsyncComponent({
  loader: loadCustomChartSandbox,
  loadingComponent: PanelChartPlaceholder,
  delay: 0,
  errorComponent: () =>
    h(OEmptyState, {
      size: "block",
      preset: "load-error",
      description: gt("emptyState.loadError.reloadPage"),
      hideAction: true,
    }),
});

const AlertContextMenu = defineAsyncComponent(() => {
  return import("./AlertContextMenu.vue");
});

const DashboardLogDrawer = defineAsyncComponent(() => {
  return import("./DashboardLogDrawer.vue");
});

import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { copyToClipboard } from "@/utils/clipboard";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import { resolveNoDataText } from "@/utils/dashboard/noDataText";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

export default defineComponent({
  name: "PanelSchemaRenderer",
  components: {
    OSeparator,
    OTruncatedText,
    QueryAnnotationTooltip,
    ChartRenderer,
    AlertContextMenu,
    TableRenderer,
    PromQLTableChart,
    PanelLegendTable,
    GeoMapRenderer,
    MapsRenderer,
    HTMLRenderer,
    MarkdownRenderer,
    AlertListPanelRenderer,
    FlameGraphPanelRenderer,
    LogsPanelRenderer,
    AddAnnotation,
    CustomChartSandboxRenderer,
    LoadingProgress,
    PanelChartPlaceholder,
    OButton,
    OIcon,
    OTooltip,
    OEmptyState,
    ODrawer,
    DashboardLogDrawer,
    ExemplarCard,
    ExemplarMarkerList,
  },
  props: {
    selectedTimeObj: {
      required: true,
      type: Object,
    },
    panelSchema: {
      required: true,
      type: Object,
    },
    variablesData: {
      required: true,
      type: Object,
    },
    currentVariablesData: {
      required: false,
      type: Object,
      default: null,
    },
    forceLoad: {
      type: Boolean,
      default: false,
      required: false,
    },
    searchType: {
      default: null,
      type: String || null,
    },
    dashboardId: {
      default: "",
      required: false,
      type: String,
    },
    folderId: {
      default: "",
      required: false,
      type: String,
    },
    reportId: {
      default: "",
      required: false,
      type: String,
    },
    allowAnnotationsAdd: {
      default: false,
      required: false,
      type: Boolean,
    },
    // Off where the viewer can't follow a drilldown, such as the anonymous public page.
    allowDrilldown: {
      default: true,
      required: false,
      type: Boolean,
    },
    // Off by default: only a dashboard panel offers View logs / View traces on a point click.
    allowPointExplore: {
      default: false,
      required: false,
      type: Boolean,
    },
    // Off by default: only a dashboard panel names an unset tooltip time by its bucket.
    autoTooltipTimeFormat: {
      default: false,
      required: false,
      type: Boolean,
    },
    allowAnnotationsAPI: {
      default: true,
      required: false,
      type: Boolean,
    },
    allowAlertCreation: {
      default: false,
      required: false,
      type: Boolean,
    },
    /** The registered alert source a right-click alert names, so its toast says where it came from. */
    alertSource: {
      default: "panel",
      required: false,
      type: String,
    },
    runId: {
      type: String,
      default: null,
    },
    tabId: {
      type: String,
      default: null,
    },
    tabName: {
      type: String,
      default: null,
    },
    dashboardName: {
      type: String,
      default: null,
    },
    folderName: {
      type: String,
      default: null,
    },
    searchResponse: {
      required: false,
      type: Object,
    },
    is_ui_histogram: {
      type: Boolean,
      required: false,
      default: false,
    },
    viewOnly: {
      type: Boolean,
      default: false,
    },
    // Table preview's per-column format icon; explicit opt-in, not derived from `viewOnly` (which tracks print mode) — only PanelEditor sets this.
    enableColumnFormat: {
      type: Boolean,
      default: false,
    },
    shouldRefreshWithoutCache: {
      type: Boolean,
      required: false,
      default: false,
    },
    showLegendsButton: {
      type: Boolean,
      required: false,
      default: false,
    },
    regionClusterParams: {
      type: Object,
      required: false,
      default: undefined,
    },
    /**
     * Pre-fetched PromQL results to render instead of the panel running its own
     * query. `{ data, metadata?, resultMetaData? }`, where `data` is one entry
     * per query (the shape the PromQL executor writes to `state.data`). Used by
     * the metrics explorer, which owns the fetch lifecycle via its preview
     * queue but still wants to render through this component. Undefined for
     * normal dashboard panels, which fetch their own data.
     */
    injectedPromqlData: {
      type: Object,
      required: false,
      default: undefined,
    },
    // A viewer's session choice; null defers to the panel's saved `show_exemplars`.
    exemplarsOverride: {
      type: Boolean as PropType<boolean | null>,
      required: false,
      default: null,
    },
    // Exemplar state owned by a caller that fetches them itself (the metrics explorer).
    injectedExemplars: {
      type: Object,
      required: false,
      default: undefined,
    },
  },
  emits: [
    "updated:data-zoom",
    "error",
    "metadata-update",
    "result-metadata-update",
    "last-triggered-at-update",
    "is-cached-data-differ-with-current-time-range-update",
    "update:initialVariableValues",
    "updated:vrlFunctionFieldList",
    "loading-state-change",
    "load-ended-without-fetch",
    "limit-number-of-series-warning-message-update",
    "series-limit-update",
    "region-join-update",
    "sankey-notice-update",
    "treemap-notice-update",
    "funnel-notice-update",
    "flame-graph-notice-update",
    "boxplot-notice-update",
    "hostmap-notice-update",
    "heatmap-notice-update",
    "panel-diagnostics-update",
    "sparkline-warning-update",
    "is-partial-data-update",
    "series-data-update",
    "contextmenu",
    "show-legends",
    "format-column",
    "painted",
    "chart-click",
  ],
  setup(props, { emit }) {
    const store = useStore();
    const { isDark } = useTheme();
    const { t } = useI18nTyped();
    const route = useRoute();
    const router = useRouter();
    const panelTitle = usePanelTitle({
      title: () => props.panelSchema?.title,
      variablesData: () => props.variablesData,
      context: () => ({ tabId: props.tabId, panelId: props.panelSchema?.id }),
    });

    // ============================================================================
    // Hidden Queries Feature Setup
    // ============================================================================
    // This feature allows temporarily hiding PromQL query results from charts
    // on the Add Panel and Metrics pages. It's stored in layout (not config)
    // so it's not persisted to the dashboard.
    //
    // IMPORTANT: PanelSchemaRenderer is used in multiple contexts:
    // - AddPanel.vue (provides page key "addpanel") - needs hiding feature ✓
    // - MetricsVisualize.vue (provides page key "metrics") - needs hiding feature ✓
    // - ViewPanel.vue (provides page key "dashboard") - doesn't need it
    // - VisualizeLogsQuery.vue (provides page key "logs") - doesn't need it
    // - PreviewAlert.vue (no page key) - doesn't need it
    // - PanelContainer.vue (no page key) - doesn't need it
    // - PreviewPromqlQuery.vue (no page key) - doesn't need it
    // ============================================================================

    const dashboardPanelDataPageKey: any = inject(
      "dashboardPanelDataPageKey",
      null, // null default allows us to detect if key was provided
    );

    // Only access the composable if we're in a context that provides a page key
    // This prevents creating unnecessary composable instances and accessing
    // wrong panel data in contexts that don't need the hiding feature
    let dashboardPanelDataForHiding: any = null;
    if (dashboardPanelDataPageKey) {
      const result = useDashboardPanelData(dashboardPanelDataPageKey, t);
      dashboardPanelDataForHiding = result.dashboardPanelData;
    }

    // The editor's live toggles win in the editor; elsewhere the saved hide flags apply.
    const hiddenQueries = computed((): number[] => {
      if (dashboardPanelDataForHiding)
        return dashboardPanelDataForHiding.layout?.hiddenQueries || [];
      return (panelSchema.value?.queries ?? []).flatMap((query: any, i: number) =>
        query?.config?.hide ? [i] : [],
      );
    });

    const panelData: any = shallowRef({}); // holds the data to render the panel after getting data from the api based on panel config
    const chartPanelRef: any = ref(null); // holds the ref to the whole div
    const chartRendererRef: any = ref(null); // holds the ref to the ChartRenderer component
    const selectedAnnotationData: any = ref([]);
    const drilldownPopUpRef: any = ref(null);

    const annotationPopupRef: any = ref(null);

    const limitNumberOfSeriesWarningMessage: any = ref("");
    const seriesLimit = ref<SeriesLimitInfo | null>(null);
    const regionJoin = shallowRef<RegionJoinInfo | null>(null);
    const sankeyNotice = ref<SankeyNotice | null>(null);
    const treemapNotice = ref<TreemapNotice | null>(null);
    const funnelNotice = ref<FunnelNotice | null>(null);
    const flameGraphNotice = ref<FlameGraphNotice | null>(null);
    const boxplotNotice = ref<BoxplotNotice | null>(null);
    const hostmapNotice = ref<HostmapNotice | null>(null);
    const heatmapNotice = ref<HeatmapNotice | null>(null);

    const chartPanelStyle = ref({
      height: "100%",
      width: "100%",
    });

    const isCursorOverPanel = ref(false);
    const showPopupsAndOverlays = () => {
      isCursorOverPanel.value = true;
    };

    // Metric chart: one copy icon per rendered value (multi-SQL renders many).
    // Values are already unit/decimal/timestamp formatted at the metric level;
    // _metricLayout gives the canvas pixel position so the icon sits beside it.
    // Values whose cell has no overlap-free spot for the icon are dropped —
    // no copy affordance beats covering the digits.
    const metricItems = computed(() => {
      if (props.panelSchema?.type !== "metric") return [];
      const series = panelData.value?.options?.series ?? [];
      return series
        .map((s: any, idx: number) => ({
          idx,
          text: s?._metricText,
          layout: s?._metricLayout,
          fullLabel: s?._metricLayout?.labelCut ? raw(s?._metricLabel) : undefined,
        }))
        .filter((m: any) => m.layout && m.text != null && String(m.text).trim() !== "")
        .map((m: any) => {
          const num = parseFloat(
            String(m.text)
              .replace(/,/g, "")
              .replace(/[^0-9.eE+-]/g, ""),
          );
          // The zone is also the drilldown hit area, so only the copy button is withheld for a zero.
          const copyable = Number.isNaN(num) || num !== 0;
          return { ...m, iconStyle: copyable ? metricIconStyle(m) : null };
        });
    });
    // Hover zone = each value's grid cell.
    const metricZoneStyle = (m: any) => ({
      left: `${m?.layout?.left ?? 0}px`,
      top: `${m?.layout?.top ?? 0}px`,
      width: `${m?.layout?.width ?? 0}px`,
      height: `${m?.layout?.height ?? 0}px`,
    });
    // Fixed copy-button size (icon-xs-sq), matching the table chart.
    const COPY_BTN_PX = 28;
    // Icon placement: beside the value (the font fit reserves the slot),
    // else wrapped below/above it, else docked at the right edge (tiny cells).
    const metricIconStyle = (m: any) => {
      const layout = m?.layout;
      if (!layout) return null;
      const fs = layout?.fontSize || 24;
      const width = layout?.width ?? 0;
      const height = layout?.height ?? 0;
      const cxLocal = (layout?.cx ?? 0) - (layout?.left ?? 0);
      const cyLocal = (layout?.cy ?? 0) - (layout?.top ?? 0);
      const textWidth = calculateWidthText(String(m?.text ?? ""), `${fs}px`);

      const besideLeft = cxLocal + textWidth / 2 + 2;
      if (besideLeft + COPY_BTN_PX + 2 <= width && height >= COPY_BTN_PX) {
        return {
          left: `${besideLeft}px`,
          top: `${Math.min(Math.max(cyLocal, COPY_BTN_PX / 2), height - COPY_BTN_PX / 2)}px`,
          transform: "translateY(-50%)",
        };
      }

      const centeredLeft = Math.max(0, Math.min(cxLocal - COPY_BTN_PX / 2, width - COPY_BTN_PX));
      // rendered line is ~1.2em tall around the vertical center
      const halfTextHeight = (fs * 1.2) / 2;
      const belowTop = cyLocal + halfTextHeight + (layout?.labelClearance ?? 0) + 2;
      if (belowTop + COPY_BTN_PX <= height) {
        return { left: `${centeredLeft}px`, top: `${belowTop}px` };
      }
      const aboveTop = cyLocal - halfTextHeight - 2 - COPY_BTN_PX;
      if (aboveTop >= 0) {
        return { left: `${centeredLeft}px`, top: `${aboveTop}px` };
      }

      // cell too small for any clean spot — dock at the right edge with a
      // solid background so the icon stays legible over the value's edge
      return {
        left: `${Math.max(0, width - COPY_BTN_PX - 2)}px`,
        top: `${Math.max(cyLocal, COPY_BTN_PX / 2)}px`,
        transform: "translateY(-50%)",
        backgroundColor: (void isDark.value, chartColor("--color-surface-base")),
        // eslint-disable-next-line local/no-hardcoded-px -- optical effect, not layout — scaling it with text makes elevation bloom
        boxShadow: "0 0 3px rgba(0, 0, 0, 0.35)",
      };
    };
    const hoveredMetricIdx = ref<number | null>(null);
    const metricCopiedIdx = ref<number | null>(null);
    const copyMetricItem = (m: any) => {
      if (m?.text == null) return;
      copyToClipboard(String(m.text), t, { silent: true }).then(() => {
        metricCopiedIdx.value = m?.idx;
        setTimeout(() => {
          if (metricCopiedIdx.value === m.idx) metricCopiedIdx.value = null;
        }, 3000);
      });
    };

    // get refs from props
    const {
      panelSchema,
      selectedTimeObj,
      variablesData,
      forceLoad,
      searchType,
      dashboardId,
      folderId,
      reportId,
      allowAnnotationsAdd,
      allowAnnotationsAPI,
      allowAlertCreation,
      allowDrilldown,
      allowPointExplore,
      alertSource,
      runId,
      tabId,
      tabName,
      dashboardName,
      folderName,
      searchResponse,
      is_ui_histogram,
      shouldRefreshWithoutCache,
      regionClusterParams,
      injectedPromqlData,
      exemplarsOverride,
      injectedExemplars,
    } = toRefs(props);
    // Download the sandbox with the query, not after it, so a report is less likely to show the placeholder.
    if (panelSchema.value?.type === "custom_chart") loadCustomChartSandbox().catch(() => {});

    const textPanelVariablesData = computed(() =>
      withTimeRangeVariables(
        props.currentVariablesData || props.variablesData,
        props.selectedTimeObj,
      ),
    );
    // calls the apis to get the data based on the panel config
    let {
      data,
      loading,
      errorDetail,
      metadata,
      resultMetaData,
      sparklineData,
      sparklineWarning,
      annotations,
      lastTriggeredAt,
      isCachedDataDifferWithCurrentTimeRange,
      searchRequestTraceIds,
      loadingProgressPercentage,
      isPartialData,
      panelDiagnostics,
      isFirstLoadSettled,
      reloadAnnotations,
      fetchExportRows,
    } = usePanelDataLoader(
      panelSchema,
      selectedTimeObj,
      variablesData,
      chartPanelRef,
      forceLoad,
      searchType,
      dashboardId,
      folderId,
      reportId,
      runId,
      tabId,
      tabName,
      searchResponse,
      is_ui_histogram,
      dashboardName,
      folderName,
      shouldRefreshWithoutCache,
      regionClusterParams,
      allowAnnotationsAPI,
      injectedPromqlData,
      (shown: boolean) => emit("load-ended-without-fetch", shown),
    );

    // Html, markdown and the alert list render without a query, so they never wait on one.
    const isAwaitingFirstLoad = computed(
      () =>
        isFirstLoadSettled?.value === false &&
        !["html", "markdown", "alert-list"].includes(panelSchema.value?.type),
    );

    // An ECharts canvas stays blank until a frame of the converted data is drawn, so the placeholder waits for that frame.
    const chartPainted = ref(false);
    let chartDataConverted = false;
    const onChartPainted = () => {
      if (chartDataConverted) chartPainted.value = true;
    };
    // Only a mounted ChartRenderer reports painted frames; until the renderer branch has rendered, assume it will.
    const rendererRendered = ref(false);
    watch(
      () => !errorDetail.value?.message && !isAwaitingFirstLoad.value,
      (shown) => (rendererRendered.value = shown),
      { flush: "post", immediate: true },
    );
    const drawsWithECharts = computed(() => !rendererRendered.value || !!chartRendererRef.value);

    // Dashboard-level annotation sources are queried once by the dashboard and merged after the panel's own.
    const {
      markers: sourceAnnotationMarkers,
      failedSources: failedAnnotationSources,
      truncatedSources: truncatedAnnotationSources,
    } = usePanelAnnotationSources(
      () => panelSchema.value?.id,
      () => panelSchema.value?.type,
    );
    const markersPlotWidth = ref(0);
    // Kept apart from the merge below: with nothing crowded it stays the same array, so nothing redraws.
    const readableAnnotationMarkers = computed(() =>
      fadeCrowdedMarkers(
        sourceAnnotationMarkers.value,
        {
          start: toMicros(props.selectedTimeObj?.start_time),
          end: toMicros(props.selectedTimeObj?.end_time),
        },
        markersPlotWidth.value,
      ),
    );
    const panelAnnotations = computed(() => [
      ...(annotations.value ?? []),
      ...readableAnnotationMarkers.value,
    ]);

    const {
      isAddAnnotationMode,
      isAddAnnotationDialogVisible,
      annotationToAddEdit,
      editAnnotation,
      toggleAddAnnotationMode,
      handleAddAnnotation,
      closeAddAnnotation,
      disableAddAnnotationMode,
      fetchAllPanels,
      panelsList,
    } = useAnnotationsData(
      store.state.selectedOrganization?.identifier,
      dashboardId.value,
      panelSchema.value.id,
      folderId.value,
      t,
    );

    // A query's time-shifted results sit beside it, so an array index is not a query index.
    const isHiddenAt = (index: number) =>
      hiddenQueries.value.includes(metadata.value?.queries?.[index]?.panelQueryIndex ?? index);

    // SQL buffers hold one row array per query; PromQL buffers hold { result } objects.
    const bufferHasRows = (buffer: any) =>
      !!buffer?.length &&
      buffer.some((q: any) => q?.result?.length > 0 || (Array.isArray(q) && q.length > 0));

    // One rule for filteredData and the series mapping; null means data passes through untouched.
    const keptDataIndexes = computed((): number[] | null => {
      if (!data.value || !hiddenQueries.value?.length || !Array.isArray(data.value)) return null;
      return data.value
        .map((_: unknown, index: number) => index)
        .filter((index: number) => !isHiddenAt(index));
    });

    // Filter data based on hiddenQueries for PromQL panels
    const filteredData = computed(() => {
      const kept = keptDataIndexes.value;
      return kept === null ? data.value : kept.map((index: number) => data.value[index]);
    });

    // PromQL: metadata.queries and resultMetaData stay index-aligned with filteredData.
    const filtersPromQLMeta = () =>
      panelSchema.value?.queryType === "promql" && hiddenQueries.value?.length > 0;
    // The panel queries SQL still shows; filteredPanelSchema holds exactly these, in this order.
    const shownQueryIndexes = computed((): number[] =>
      (panelSchema.value?.queries ?? [])
        .map((_: any, i: number) => i)
        .filter((i: number) => !hiddenQueries.value.includes(i)),
    );
    // SQL converts each shown result with its own metadata, whose query index points into the shown queries.
    const sqlShownMetadata = (queries: any[], kept: number[]) =>
      kept.map((index: number) => ({
        ...queries[index],
        panelQueryIndex: shownQueryIndexes.value.indexOf(queries[index]?.panelQueryIndex ?? index),
      }));
    const filteredMetadata = computed(() => {
      const queries = metadata.value?.queries;
      if (!Array.isArray(queries)) return metadata.value;
      if (filtersPromQLMeta()) {
        const isShown = (_: any, index: number) => !isHiddenAt(index);
        const { seriesLimiting } = metadata.value;
        return {
          ...metadata.value,
          queries: queries.filter(isShown),
          ...(seriesLimiting?.histogramsSeen && {
            seriesLimiting: {
              ...seriesLimiting,
              histogramsSeen: seriesLimiting.histogramsSeen.filter(isShown),
            },
          }),
        };
      }
      const kept = keptDataIndexes.value;
      if (panelSchema.value?.queryType === "promql" || kept === null) return metadata.value;
      return { ...metadata.value, queries: sqlShownMetadata(queries, kept) };
    });
    const filteredResultMetaData = computed(() => {
      const rmd = resultMetaData.value;
      if (!Array.isArray(rmd)) return rmd;
      if (filtersPromQLMeta()) return rmd.filter((_: any, index: number) => !isHiddenAt(index));
      const kept = keptDataIndexes.value;
      if (panelSchema.value?.queryType === "promql" || kept === null) return rmd;
      return kept.map((index: number) => rmd[index]);
    });

    // Keep metric sparkline hits index-aligned with filteredData (same filter).
    const filteredSparklineData = computed(() => {
      const sd = sparklineData?.value;
      if (!Array.isArray(sd)) return sd;
      if (!hiddenQueries.value || hiddenQueries.value.length === 0) return sd;
      return sd.filter((_: any, index: number) => !hiddenQueries.value.includes(index));
    });

    // Also filter panelSchema.queries in sync with filteredData
    // to keep data[i] aligned with queries[i] in convertMultiSQLData
    const filteredPanelSchema = computed(() => {
      if (
        panelSchema.value.queryType === "promql" ||
        !hiddenQueries.value?.length ||
        !Array.isArray(panelSchema.value.queries)
      ) {
        return panelSchema.value;
      }

      const shown = shownQueryIndexes.value;
      return {
        ...panelSchema.value,
        queries: shown.map((i: number) => panelSchema.value.queries[i]),
        // A series is numbered by its query's place in the panel, not among the shown queries.
        panelQueryIndexes: shown,
      };
    });

    // The latest metadata chunk's time_offset.start_time (┬╡s) marks the left boundary
    // of data received so far. Also pull the full query start so the overlay function
    // can compute the fraction against the complete query range, not just received data.
    // Direction-aware boundary for the streaming overlay.
    //
    //  - RTL (chunks arrive newest-first): fresh data is to the RIGHT of
    //    `boundaryTime`. Overlay covers the stale LEFT portion. boundaryTime
    //    is the LAST entry's time_offset.start_time (earliest received).
    //  - LTR (chunks arrive earliest-first): fresh data is to the LEFT of
    //    `boundaryTime`. Overlay covers the stale RIGHT portion. boundaryTime
    //    is the LAST entry's time_offset.end_time (latest received).
    //
    // Times are in microseconds to match resultMetaData; convert to ms downstream.
    const overlayBoundaryInfo = computed(() => {
      const resultMeta = resultMetaData.value?.[0];
      const queryStart = Number(metadata.value?.queries?.[0]?.startTime ?? 0);
      const queryEnd = Number(metadata.value?.queries?.[0]?.endTime ?? 0);
      // PromQL always streams LTR (oldest timestamps first), no time_offset.
      const isPromQL = panelSchema.value?.queryType === "promql";

      if (isPromQL || !resultMeta?.length) {
        return { boundaryTime: 0, queryStart, queryEnd, isLTR: isPromQL };
      }

      const firstEntry = resultMeta[0];
      const lastEntry = resultMeta[resultMeta.length - 1];

      const isLTR =
        detectChunkingDirection(
          firstEntry?.time_offset?.start_time ?? 0,
          firstEntry?.time_offset?.end_time ?? 0,
          queryStart,
          queryEnd,
        ) ?? false;

      const boundaryTime = isLTR
        ? (lastEntry?.time_offset?.end_time ?? 0)
        : (lastEntry?.time_offset?.start_time ?? 0);

      return { boundaryTime, queryStart, queryEnd, isLTR };
    });

    const exemplarsEligible = computed(() => isExemplarEligible(panelSchema.value as any));
    const exemplarsEnabled = computed(
      () => exemplarsOverride.value ?? !!panelSchema.value?.config?.show_exemplars,
    );
    const exemplarRequestMeta = computed(() => ({
      dashboard_id: dashboardId.value || undefined,
      dashboard_name: dashboardName.value || undefined,
      folder_id: folderId.value || undefined,
      folder_name: folderName.value || undefined,
      panel_id: panelSchema.value?.id,
      panel_name: panelSchema.value?.title,
      run_id: runId.value || undefined,
      tab_id: tabId.value || undefined,
      tab_name: tabName.value || undefined,
    }));
    const {
      status: exemplarsStatus,
      markers: exemplarMarkers,
      errorMessage: exemplarsError,
      retry: retryExemplars,
    } = usePanelExemplars({
      panelSchema: panelSchema as any,
      metadata: metadata as any,
      enabled: exemplarsEnabled,
      hiddenQueries,
      injected: injectedExemplars as any,
      meta: exemplarRequestMeta,
    });
    const exemplarsCount = computed(() => exemplarMarkers.value.length);

    const toExemplarChartX = (tsMs: number) => toChartTimeMs(tsMs, store.state.timezone);
    const exemplarSeriesExtent = computed<[number, number]>(() =>
      seriesValueExtent(
        Array.isArray(filteredData.value) ? filteredData.value : [],
        panelSchema.value?.config?.y_axis_min,
        panelSchema.value?.config?.y_axis_max,
      ),
    );
    const exemplarWindowMs = computed<[number, number]>(() => {
      const first = metadata.value?.queries?.[0];
      const start = Number(first?.startTime) / 1000;
      const end = Number(first?.endTime) / 1000;
      if (!Number.isFinite(start) || !Number.isFinite(end)) return [NaN, NaN];
      return [toExemplarChartX(start), toExemplarChartX(end)];
    });
    const { locked: tracesLocked, lockedReason: tracesLockedReason } = useLicenseLock("traces");
    const navigateToExemplarTrace = (marker: ExemplarMarker, verdict: TraceVerdict) => {
      if (tracesLocked.value) return;
      const target = buildExemplarTraceRoute(
        marker,
        verdict,
        store.state.selectedOrganization?.identifier,
      );
      if (target) router.push(target).catch(() => {});
    };
    const exemplarQueryText = (index: number): string =>
      String(
        metadata.value?.queries?.[index]?.query ?? panelSchema.value?.queries?.[index]?.query ?? "",
      );
    const exemplarValueUnits = computed(() =>
      (panelSchema.value?.queries ?? []).map((_: unknown, index: number) => {
        const injected = injectedExemplars.value as InjectedExemplars | undefined;
        if (injected?.valueUnit) {
          return { unit: injected.valueUnit, unitCustom: injected.valueUnitCustom ?? null };
        }
        return exemplarBaseUnit(exemplarQueryText(index));
      }),
    );
    const exemplarPlacements = computed(() =>
      exemplarValueUnits.value.map((unit: { unit: string }, index: number) =>
        exemplarPlacement(exemplarQueryText(index), panelSchema.value?.config?.unit, unit as any),
      ),
    );
    const exemplarLineSeries = computed(() =>
      (Array.isArray(filteredData.value) ? filteredData.value : []).map((query: any) =>
        parseSeries(query?.result?.[0]?.values),
      ),
    );
    // Every chart paint re-asks for each marker's y, so it is computed once per data or placement change.
    const exemplarLineYs = computed(() => {
      void exemplarLineSeries.value;
      void exemplarPlacements.value;
      return new Map<string, number | null>();
    });
    const placeExemplarY = (marker: ExemplarMarker): number | null => {
      const queryIndex = marker.queryIndexes[0];
      if (exemplarPlacements.value[queryIndex] !== "line") return null;
      const cache = exemplarLineYs.value;
      if (cache.has(marker.id)) return cache.get(marker.id) ?? null;
      const series = exemplarLineSeries.value[visibleQueryIndexes.value.indexOf(queryIndex)];
      const y = series ? interpolateParsed(series, marker.tsMs / 1000) : null;
      cache.set(marker.id, y);
      return y;
    };
    const exemplarUnitOf = (marker: ExemplarMarker | null | undefined) =>
      exemplarValueUnits.value[marker?.queryIndexes[0] ?? 0] ?? { unit: "", unitCustom: null };
    const formatExemplarValue = (point: { marker: ExemplarMarker }): string => {
      const unit = exemplarUnitOf(point.marker);
      return String(
        formatUnitValue(
          getUnitValue(
            point.marker.value,
            unit.unit,
            unit.unitCustom ?? "",
            panelSchema.value?.config?.decimals,
          ),
        ),
      );
    };

    // A heatmap's markers sit on its cells, so they follow the converter's columns and rows.
    const placeHeatmapCells = cachedHeatmapExemplarPlacement(toExemplarChartX);
    const heatmapExemplarPlace = computed(() => {
      const extras = panelData.value?.extras;
      if (panelSchema.value?.type !== "heatmap" || !extras?.heatmapExemplarLayout) return null;
      if (!extras.heatmapTimeAxis) return null;
      return placeHeatmapCells(
        extras.heatmapExemplarLayout,
        extras.heatmapTimeAxis,
        exemplarMarkers.value,
      );
    });
    const exemplarInteraction = usePanelExemplarInteraction({
      chartRendererRef,
      markers: exemplarMarkers,
      seriesExtent: exemplarSeriesExtent,
      windowMs: exemplarWindowMs,
      lookup: useExemplarTraceLookup(),
      toChartX: toExemplarChartX,
      navigate: navigateToExemplarTrace,
      placeY: placeExemplarY,
      gridPlacer: heatmapExemplarPlace,
    });
    const hoveredQueryAnnotation = ref<{
      marker: QueryAnnotationMarker;
      x: number;
      y: number;
    } | null>(null);

    type ChartPointerEvent = Parameters<typeof exemplarInteraction.onMouseOver>[0] & {
      componentType?: string;
      data?: { annotationDetails?: Partial<QueryAnnotationMarker> };
      event?: { event?: { clientX?: number; clientY?: number } };
    };

    // One tooltip at a time: the axis tooltip pauses while a query marker shows its own.
    const setAxisTooltipPaused = (paused: boolean) => {
      const chart = chartRendererRef.value?.chart;
      if (paused) chart?.dispatchAction?.({ type: "hideTip" });
      chart?.setOption?.({ tooltip: { triggerOn: paused ? "none" : "mousemove|click" } });
    };

    const onChartMouseOver = (params: ChartPointerEvent) => {
      exemplarInteraction.onMouseOver(params);
      const isMarker = params?.componentType === "markLine" || params?.componentType === "markArea";
      const marker = params?.data?.annotationDetails;
      if (!isMarker || !marker?.source) return;
      if (!hoveredQueryAnnotation.value) setAxisTooltipPaused(true);
      hoveredQueryAnnotation.value = {
        marker: marker as QueryAnnotationMarker,
        x: params?.event?.event?.clientX ?? 0,
        y: params?.event?.event?.clientY ?? 0,
      };
    };

    const onChartMouseOut = (params: ChartPointerEvent) => {
      exemplarInteraction.onMouseOut(params);
      if (!hoveredQueryAnnotation.value) return;
      hoveredQueryAnnotation.value = null;
      // An open exemplar card keeps the axis tooltip paused for itself.
      if (!exemplarActiveMarker.value) setAxisTooltipPaused(false);
    };

    const {
      points: exemplarPoints,
      activeMarker: exemplarActiveMarker,
      cardAnchor: exemplarCardAnchor,
      verdict: exemplarVerdict,
    } = exemplarInteraction;
    const exemplarActiveUnit = computed(() => exemplarUnitOf(exemplarActiveMarker.value));
    const exemplarActiveClamp = computed(
      () =>
        exemplarPoints.value.find((p) => p.marker.id === exemplarActiveMarker.value?.id)?.clamped ??
        false,
    );

    const visibleQueryIndexes = computed(() =>
      (panelSchema.value?.queries ?? [])
        .map((_: unknown, i: number) => i)
        .filter((i: number) => !hiddenQueries.value.includes(i)),
    );
    // First series per visible query, by panel query index.
    const firstSeriesByQuery = (): Map<number, { series: any; seriesIndex: number }> => {
      const out = new Map<number, { series: any; seriesIndex: number }>();
      (panelData.value?.options?.series ?? []).forEach((series: any, seriesIndex: number) => {
        if (typeof series?._queryIndex !== "number") return;
        const queryIndex = visibleQueryIndexes.value[series._queryIndex];
        if (queryIndex !== undefined && !out.has(queryIndex)) {
          out.set(queryIndex, { series, seriesIndex });
        }
      });
      return out;
    };
    // Configured colours are known before paint, so the first frame is already right in the common case.
    const configuredQueryColors = computed(() => {
      const colors: Record<number, string> = {};
      firstSeriesByQuery().forEach(({ series }, queryIndex) => {
        const color = series?.itemStyle?.color;
        if (typeof color === "string") colors[queryIndex] = color;
      });
      return colors;
    });
    const paintedQueryColors = ref<Record<number, string>>({});
    const exemplarQueryColors = computed(() => {
      const fallback = (void isDark.value, chartColor("--color-accent"));
      return visibleQueryIndexes.value.reduce((acc: string[], i: number) => {
        acc[i] = paintedQueryColors.value[i] ?? configuredQueryColors.value[i] ?? fallback;
        return acc;
      }, []);
    });
    const readExemplarQueryColors = () => {
      const chart = chartRendererRef.value?.chart;
      const painted: Record<number, string> = {};
      firstSeriesByQuery().forEach(({ seriesIndex }, queryIndex) => {
        let color: unknown;
        try {
          color = chart?.getVisual?.({ seriesIndex }, "color");
        } catch {
          // The chart may not have painted this option yet; the configured colour stands in.
        }
        if (typeof color === "string" && color !== configuredQueryColors.value[queryIndex]) {
          painted[queryIndex] = color;
        }
      });
      if (JSON.stringify(painted) !== JSON.stringify(paintedQueryColors.value)) {
        paintedQueryColors.value = painted;
      }
    };
    const onChartFinished = () => {
      legendTable.syncWithChart();
      if (!exemplarMarkers.value.length) return;
      readExemplarQueryColors();
      exemplarInteraction.onFinished();
    };
    const exemplarQueryLabels = computed(() => {
      const injectedLabels: string[] | undefined = (injectedExemplars.value as any)?.queryLabels;
      return (panelSchema.value?.queries ?? []).map((q: any, index: number) => ({
        index,
        name: injectedLabels?.[index]
          ? raw(injectedLabels[index])
          : t("dashboard.exemplars.query", { name: String.fromCharCode(65 + index) }),
        query: String(metadata.value?.queries?.[index]?.query ?? q?.query ?? ""),
      }));
    });

    // need tableRendererRef to access downloadTableAsCSV method
    const tableRendererRef: any = ref(null);

    // Context menu state for alert creation (shared with usePanelAlertCreation)
    const contextMenuData = ref<any>(null);
    const { locked: alertsLocked, lockedReason: alertsLockedReason } = useLicenseLock("alerts");

    const {
      contextMenuVisible,
      contextMenuPosition,
      contextMenuValue,
      onChartContextMenu,
      onChartDomContextMenu: openAlertContextMenu,
      hideContextMenu,
      handleCreateAlert,
    } = usePanelAlertCreation({
      panelSchema,
      allowAlertCreation,
      metadata,
      selectedTimeObj,
      contextMenuData,
      store,
      router,
      emit,
      visibleQueryIndexes,
      hideChartTooltip: () => chartRendererRef.value?.chart?.dispatchAction({ type: "hideTip" }),
      alertSource,
    });
    const alertableQueries = computed(() =>
      alertableQueryIndexes(panelSchema.value?.queries ?? [], visibleQueryIndexes.value),
    );
    // Several alertable queries mean the alert has to learn which one a right-click meant.
    const hasSeveralVisibleQueries = computed(() => alertableQueries.value.length > 1);
    // A threshold needs the clicked line when there are several queries, or several y fields of one.
    const findsLineOnContextMenu = computed(
      () =>
        hasSeveralVisibleQueries.value ||
        (panelSchema.value?.queryType !== "promql" &&
          (panelSchema.value?.queries?.[alertableQueries.value[0]]?.fields?.y?.length ?? 0) > 1),
    );
    // SQL drops hidden queries' data but not their metadata, so a series' position counts the kept entries only.
    const sqlResultIndex = (position: number): number | undefined => {
      const kept = keptDataIndexes.value;
      return kept === null ? position : kept[position];
    };
    const sqlPanelQueryIndex = (position: number): number | undefined => {
      const index = sqlResultIndex(position);
      return index === undefined
        ? undefined
        : (metadata.value?.queries?.[index]?.panelQueryIndex ?? index);
    };
    // ECharts' seriesIndex is the position in the series we rendered, which carry their query.
    const alertMenuPayload = (event: any) => {
      const series =
        typeof event?.seriesIndex === "number"
          ? panelData.value?.options?.series?.[event.seriesIndex]
          : undefined;
      const panelQueryIndex =
        panelSchema.value?.queryType !== "promql" && typeof series?._queryIndex === "number"
          ? sqlPanelQueryIndex(series._queryIndex)
          : series?._panelQueryIndex;
      return {
        ...event,
        // A query plotting several y fields needs to know which one the clicked series drew.
        ...(typeof series?.yAxisGroup === "number" ? { yField: series.yAxisGroup } : {}),
        panelQueryIndex,
        seriesRole: series?._seriesRole,
        ...(series?._seriesRole === "forecast"
          ? { forecastPoint: forecastPointOf(series, event.dataIndex) }
          : {}),
      };
    };

    // hovered series state
    // used to show tooltip axis for all charts
    const hoveredSeriesState: any = inject("hoveredSeriesState", null);

    const panelRootRef = ref<HTMLElement | null>(null);
    const legendTable = usePanelLegendTable({
      panelSchema: filteredPanelSchema,
      panelData,
      hasData: () => noData.value !== "No Data" && !errorDetail.value?.message,
      chart: () => chartRendererRef.value?.chart,
      hoveredSeriesState,
    });

    const validatePanelData = computed(() => {
      const errors: any = [];

      // fields validation is not required for promql
      if (panelSchema.value?.queryType == "promql") {
        return errors;
      }

      const labels = panelAxisLabels(t, panelSchema?.value?.type);

      validateSQLPanelFields(t, panelSchema.value, 0, labels.x, labels.y, errors, true);

      return errors;
    });

    // ======= [START] dashboard PrintMode =======

    //inject variablesAndPanelsDataLoadingState from parent
    // default values will be empty object of panels and variablesData
    const variablesAndPanelsDataLoadingState: any = inject("variablesAndPanelsDataLoadingState", {
      panels: {},
      variablesData: {},
      searchRequestTraceIds: {},
    });

    // Watch loading state changes and emit them to parent
    watch(loading, (newLoadingState) => {
      emit("loading-state-change", newLoadingState);
      if (newLoadingState) {
        disableAddAnnotationMode();
      }
    });

    // on loading state change, update the loading state of the panels in variablesAndPanelsDataLoadingState
    watch(loading, (updatedLoadingValue) => {
      if (variablesAndPanelsDataLoadingState) {
        // update the loading state of the current panel
        variablesAndPanelsDataLoadingState.panels = {
          ...variablesAndPanelsDataLoadingState?.panels,
          [panelSchema?.value?.id]: updatedLoadingValue,
        };
      }
    });
    //watch trace id and add in the searchRequestTraceIds
    watch(searchRequestTraceIds, (updatedSearchRequestTraceIds) => {
      if (variablesAndPanelsDataLoadingState) {
        variablesAndPanelsDataLoadingState.searchRequestTraceIds = {
          ...variablesAndPanelsDataLoadingState?.searchRequestTraceIds,
          [panelSchema?.value?.id]: updatedSearchRequestTraceIds,
        };
      }
    });
    // ======= [END] dashboard PrintMode =======

    onMounted(async () => {
      // The panel list only feeds annotation editing; injected-data panels have no live dashboard to fetch.
      if (injectedPromqlData?.value) return;
      await fetchAllPanels();
    });

    // When switching of tab was done, reset the loading state of the panels in variablesAndPanelsDataLoadingState
    // As some panels were getting true cancel button and datetime picker were not getting updated
    onUnmounted(() => {
      if (variablesAndPanelsDataLoadingState) {
        variablesAndPanelsDataLoadingState.searchRequestTraceIds = {
          ...variablesAndPanelsDataLoadingState?.searchRequestTraceIds,
          [panelSchema?.value?.id]: [],
        };
        variablesAndPanelsDataLoadingState.panels = {
          ...variablesAndPanelsDataLoadingState?.panels,
          [panelSchema?.value?.id]: false,
        };
      }

      // Clear all refs to prevent memory leaks
      chartPanelRef.value = null;
      drilldownPopUpRef.value = null;
      annotationPopupRef.value = null;
      tableRendererRef.value = null;
    });
    // Conversions can resolve out of order; only the most recently started may land.
    let conversionGeneration = 0;
    let customChartRunSkipped = false;
    const customChartRun = computed<CustomChartRun | null>(() =>
      panelData.value?.chartType === "custom_chart" ? (panelData.value.run ?? null) : null,
    );
    // The renderer stays mounted under its own error, so only the next run's result replaces or clears it.
    const customChartError = shallowRef<{ message: string; code: string } | null>(null);
    const showsCustomChartError = computed(
      () => !!errorDetail.value?.message && toRaw(errorDetail.value) === customChartError.value,
    );
    const errorBlocksConversion = () =>
      !!errorDetail.value?.message && !showsCustomChartError.value;
    const isCurrentCustomChartRun = (run: CustomChartRun | null) =>
      !!run && toRaw(run) === toRaw(customChartRun.value);
    const onCustomChartError = (
      detail: { message: string; code: string },
      run: CustomChartRun | null,
    ) => {
      if (!isCurrentCustomChartRun(run)) return;
      customChartError.value = detail;
      errorDetail.value = detail;
    };
    const onCustomChartRendered = (run: CustomChartRun | null) => {
      if (isCurrentCustomChartRun(run) && showsCustomChartError.value) {
        errorDetail.value = { message: "", code: "" };
      }
    };
    // Types whose converters read only step and histogram_interval from the run metadata.
    const inputSignedTypes = new Set([
      "area",
      "area-stacked",
      "bar",
      "h-bar",
      "stacked",
      "h-stacked",
      "line",
      "scatter",
      "heatmap",
    ]);
    // Formatters capture these, so the renderer redraws the same points unless they match. Loading is left
    // out: it changes only the filled points and the axis bounds, which the renderer compares itself.
    const conversionInputs = (): string | undefined => {
      const schema = filteredPanelSchema.value;
      if (!inputSignedTypes.has(schema?.type)) return undefined;
      try {
        return JSON.stringify([
          schema,
          filteredMetadata.value,
          filteredResultMetaData.value?.map?.((query: any) => [
            query?.[0]?.step,
            query?.[0]?.histogram_interval,
          ]),
          chartPanelStyle.value,
          panelAnnotations.value,
          filteredSparklineData.value,
          store.state.theme,
          store.state.timezone,
          store.state.zoConfig?.timestamp_column,
          props.autoTooltipTimeFormat,
          chartPanelRef.value?.clientWidth,
          chartPanelRef.value?.clientHeight,
        ]);
      } catch {
        return undefined;
      }
    };
    const convertPanelDataCommon = async (applyOverlay = false) => {
      // Converting the empty pre-load buffer would publish an empty result to the header and curated tiles.
      if (isAwaitingFirstLoad.value) return;
      // Preserve the previously rendered chart during a reload. While loading,
      // if the new data buffer has no rows yet but a chart is already rendered,
      // skip conversion so non-streaming callers (the panelSchema deep watcher,
      // resize observer, etc.) can't replace it with an empty 0-series result
      // before the first streaming chunk arrives. The streaming overlay path
      // (applyOverlay=true) and loading=false final renders are unaffected.
      const hasRows = bufferHasRows(filteredData.value);
      const hasOldChart = panelData.value?.options?.series?.length > 0;
      if (!applyOverlay && loading.value && !hasRows && hasOldChart) {
        return;
      }

      if (!errorBlocksConversion() && validatePanelData?.value?.length === 0) {
        const generation = ++conversionGeneration;
        // A stream error set while awaiting is newer than this conversion's data.
        const superseded = () => generation !== conversionGeneration || errorBlocksConversion();
        const inputs = conversionInputs();
        try {
          const result = await convertPanelData(
            withoutChartLegend(filteredPanelSchema.value),
            filteredData.value,
            store,
            chartPanelRef,
            hoveredSeriesState,
            filteredResultMetaData,
            filteredMetadata.value,
            chartPanelStyle.value,
            panelAnnotations,
            loading.value,
            filteredSparklineData.value,
            panelSchema.value?.type === "custom_chart" ? buildCustomChartContext() : undefined,
            props.autoTooltipTimeFormat,
          );
          // Superseded while awaiting: its data is older than what is coming.
          if (superseded()) return;
          // Inputs changed while the conversion awaited may be half applied, so the result goes unsigned.
          result.inputs = inputs === conversionInputs() ? inputs : undefined;

          // Apply overlay BEFORE assigning to panelData.value.
          // This ensures a single watcher trigger with the overlaid options,
          // avoiding the double-setOption issue (one without graphic, one with).
          // Even without old data, overlay adds phantom anchor points so the
          // first streaming chunk doesn't fill the entire chart width.
          if (applyOverlay) {
            const hasFullOverlay =
              previousOptionsSnapshot &&
              isOverlayEligible(panelSchema.value, previousOptionsSnapshot);

            // Pass container dimensions so the overlay can calculate
            // graphic width/height and barMaxWidth for bar charts.
            const containerEl = chartPanelRef.value;
            const containerSize = containerEl
              ? {
                  width: containerEl.clientWidth,
                  height: containerEl.clientHeight,
                }
              : undefined;
            const boundaryInfo = overlayBoundaryInfo.value;
            // Resolve the primary theme color using the same priority as App.vue:
            // 1. Vuex tempThemeColors (live preview)
            // 2. localStorage saved color
            // 3. Org settings color
            // 4. Default theme color from store
            const _themeMode = isDark.value ? "dark" : "light";
            const primaryColor: string =
              (_themeMode === "dark"
                ? store.state.tempThemeColors?.dark
                : store.state.tempThemeColors?.light) ||
              window.localStorage.getItem(
                _themeMode === "dark" ? "customDarkColor" : "customLightColor",
              ) ||
              (_themeMode === "dark"
                ? store.state?.organizationData?.organizationSettings?.dark_mode_theme_color
                : store.state?.organizationData?.organizationSettings?.light_mode_theme_color) ||
              (_themeMode === "dark"
                ? store.state.defaultThemeColors?.dark
                : store.state.defaultThemeColors?.light) ||
              "#3F7994";
            const meta = resultMetaData.value?.[0]?.[0];
            // SQL: histogram_interval in seconds. PromQL: step in µs.
            const histogramIntervalMs = meta?.histogram_interval
              ? meta.histogram_interval * 1000
              : meta?.step
                ? meta.step / 1000
                : 0;

            // For PromQL (no time_offset), derive boundaryTime from the
            // last timestamp in the new series data (LTR: fresh edge).
            // Convert ms → µs to match the boundaryTime convention.
            let { boundaryTime } = boundaryInfo;
            if (!boundaryTime && boundaryInfo.isLTR && result.options?.series) {
              for (const s of result.options.series) {
                if (!s.name || !Array.isArray(s.data) || !s.data.length) continue;
                const lastPt = s.data[s.data.length - 1];
                if (!Array.isArray(lastPt)) continue;
                const t = typeof lastPt[0] === "number" ? lastPt[0] : new Date(lastPt[0]).getTime();
                if (!isNaN(t) && t * 1000 > boundaryTime) {
                  boundaryTime = t * 1000; // ms → µs
                }
              }
            }

            // Refresh _gridRect from the live chart so the overlay tracks
            // the current grid dimensions. The snapshot captured at stream
            // start can be stale if y-axis labels grew wider (larger values)
            // or if bottom spacing changed during streaming.
            if (hasFullOverlay && previousOptionsSnapshot) {
              try {
                const chartInstance = chartRendererRef.value?.chart;
                if (chartInstance) {
                  const gridModel = chartInstance?.getModel()?.getComponent("grid");
                  const freshRect = gridModel?.coordinateSystem?.getRect();
                  if (freshRect) {
                    previousOptionsSnapshot._gridRect = {
                      x: freshRect.x,
                      y: freshRect.y,
                      width: freshRect.width,
                      height: freshRect.height,
                    };
                  }
                }
              } catch {
                // Keep existing _gridRect if chart isn't ready
              }
            }

            result.options = overlayNewDataOnOldOptions(
              hasFullOverlay ? previousOptionsSnapshot : null,
              result.options,
              containerSize,
              hasFullOverlay ? boundaryTime : undefined,
              boundaryInfo.queryStart,
              boundaryInfo.queryEnd,
              boundaryInfo.isLTR,
              primaryColor,
              histogramIntervalMs,
            );
          }

          panelData.value = result;
          chartDataConverted = true;
          customChartRunSkipped = false;

          limitNumberOfSeriesWarningMessage.value =
            panelData.value?.extras?.limitNumberOfSeriesWarningMessage ?? "";
          seriesLimit.value = panelData.value?.extras?.seriesLimit ?? null;
          regionJoin.value = panelData.value?.extras?.regionJoin ?? null;
          sankeyNotice.value = panelData.value?.extras?.sankeyNotice ?? null;
          treemapNotice.value = panelData.value?.extras?.treemapNotice ?? null;
          funnelNotice.value = panelData.value?.extras?.funnelNotice ?? null;
          flameGraphNotice.value = panelData.value?.extras?.flameGraphNotice ?? null;
          boxplotNotice.value = panelData.value?.extras?.boxplotNotice ?? null;
          hostmapNotice.value = panelData.value?.extras?.hostmapNotice ?? null;
          heatmapNotice.value = panelData.value?.extras?.heatmapNotice ?? null;

          // A new run reports its own outcome; with no run left there is nothing to report it.
          if (!showsCustomChartError.value || !customChartRun.value) {
            errorDetail.value = {
              message: "",
              code: "",
            };
          }
        } catch (error: any) {
          if (superseded()) return;
          if (error instanceof CustomChartSkippedError) {
            customChartRunSkipped = true;
            return;
          }
          regionJoin.value = null;
          sankeyNotice.value = null;
          treemapNotice.value = null;
          funnelNotice.value = null;
          flameGraphNotice.value = null;
          boxplotNotice.value = null;
          hostmapNotice.value = null;
          heatmapNotice.value = null;
          errorDetail.value = {
            message: error?.message,
            code: error?.code || "",
          };
        }
      } else {
        regionJoin.value = null;
        sankeyNotice.value = null;
        treemapNotice.value = null;
        funnelNotice.value = null;
        flameGraphNotice.value = null;
        boxplotNotice.value = null;
        hostmapNotice.value = null;
        heatmapNotice.value = null;
        // if no data is available, then show the default data
        // if there is an error config in the panel schema, then show the default data on error
        // if no default data on error is set, then show the custom error message
        if (
          panelSchema.value?.error_config?.custom_error_handeling &&
          panelSchema.value?.error_config?.default_data_on_error
        ) {
          data.value = JSON.parse(panelSchema.value?.error_config?.default_data_on_error);
          errorDetail.value = {
            message: "",
            code: "",
          };
        }
      }
    };

    // --- Streaming overlay state ---
    // Snapshot of old panelData.options taken when streaming starts (for refresh overlay).
    // Immutable once set — each chunk overlays against the same original.
    let previousOptionsSnapshot: any = null;

    // Guard flag to prevent double final render when the stream ends with a
    // simultaneous data change. Both watch([data,...]) and watch(loading) fire
    // in the same tick — this ensures only the first one executes the render.
    let streamEndRenderPending = false;

    // custom_chart JS errors are type-specific and would otherwise block every re-convert of the new type
    watch(
      () => panelSchema.value?.type,
      (newType, oldType) => {
        if (oldType === "custom_chart" && newType !== "custom_chart") {
          errorDetail.value = { message: "", code: "" };
        }
      },
    );

    // Watch for panel schema changes to re-convert panel data
    watch(
      panelSchema,
      async () => {
        // Re-convert panel data when schema changes (for non-whitelisted config changes)
        // Skip if queries length changed - let data watcher handle it after reload
        const currentQueriesCount = panelSchema.value?.queries?.length || 0;
        const dataArrayCount = data.value?.length || 0;

        // Skip conversion if query count doesn't match data count - data is stale
        if (currentQueriesCount !== dataArrayCount) {
          return;
        }

        if (
          !errorBlocksConversion() &&
          validatePanelData?.value?.length === 0 &&
          data.value?.length
        ) {
          await convertPanelDataCommon();
        }
      },
      { deep: true },
    );

    const rerunCustomChart = () => {
      if (panelSchema.value?.type === "custom_chart" && data.value?.length && !loading.value) {
        convertPanelDataCommon();
      }
    };

    // Query-referenced and ad hoc variables reload the panel, which re-runs the code on the new data.
    // Keyed on values only: option lists and loading flags change often and chart code cannot see them.
    watch(
      () =>
        panelSchema.value?.type === "custom_chart"
          ? JSON.stringify(customChartVariables(unreferencedVariables()))
          : "",
      rerunCustomChart,
    );

    // A run skipped during another panel's refresh would otherwise keep its stale render.
    watch(panelRefreshEpoch, () => {
      if (customChartRunSkipped) rerunCustomChart();
    });

    // Watch for hiddenQueries changes to re-render the chart
    watch(
      hiddenQueries,
      async () => {
        // Only re-convert panel data if we're in promql mode
        if (panelSchema.value.queryType === "promql" && data.value) {
          await convertPanelDataCommon();
        }
      },
      { deep: true },
    );

    watch(
      [
        data,
        () => store?.state?.theme,
        () => store?.state?.timezone,
        panelAnnotations,
        sparklineData,
      ],
      async () => {
        // emit vrl function field list per query index
        if (data.value?.length) {
          // data.value is in compacted/executor order (empty queries are
          // skipped, time-shift queries expand into multiple entries), which
          // does NOT line up with the panel query (tab) index. Re-key the
          // detected fields by panelQueryIndex so downstream per-query field
          // storage maps to the correct query tab. Build a DENSE array (one
          // slot per panel query, default []) so the consumer's
          // Array.isArray(fieldList[0]) format check and forEach both see every
          // index even when a query returned no rows.
          // Size the array to cover BOTH the panel's queries and the actual
          // data results (data.value can have more entries than panel queries,
          // e.g. time-shift expansion), so no query's fields are dropped.
          const totalQueries = Math.max(panelSchema.value?.queries?.length ?? 0, data.value.length);
          const perQueryFields: string[][] = Array.from({ length: totalQueries }, () => []);
          for (let qi = 0; qi < data.value.length; qi++) {
            const panelIdx = metadata.value?.queries?.[qi]?.panelQueryIndex ?? qi;
            const queryData = data.value[qi];
            if (
              queryData &&
              queryData.length &&
              panelIdx >= 0 &&
              panelIdx < perQueryFields.length
            ) {
              const maxAttributesIndex = queryData.reduce(
                (
                  maxIndex: string | number | any,
                  obj: {},
                  currentIndex: any,
                  array: Array<Record<string, unknown>>,
                ) => {
                  const numAttributes = Object.keys(obj).length;
                  const maxNumAttributes = Object.keys(array[maxIndex]).length;
                  return numAttributes > maxNumAttributes ? currentIndex : maxIndex;
                },
                0,
              );
              perQueryFields[panelIdx] = Object.keys(queryData[maxAttributesIndex]);
            }
          }
          emit("updated:vrlFunctionFieldList", perQueryFields);
        }
        if (panelData.value.chartType == "custom_chart" && !showsCustomChartError.value)
          errorDetail.value = {
            message: "",
            code: "",
          };

        // Check if this is the first chunk with actual data
        const hasData = bufferHasRows(filteredData.value);
        // An emptied buffer is a new run: no conversion started before it may land.
        if (!data.value?.length) conversionGeneration++;

        if (loading.value) {
          // ---- STREAMING (chunks arriving) ----
          // Every chunk overlays against previousOptionsSnapshot (captured
          // once in the loading watcher when streaming starts), or falls back
          // to phantom anchors when no snapshot is available.
          if (hasData) {
            await convertPanelDataCommon(true);
          }
          // else: no data yet → skip conversion → loading bar shown
        } else {
          // ---- LOADING COMPLETE ----
          // Skip refresh-reset firings: when the executor sets state.data = []
          // at the start of a new query, this watcher fires with hasData=false
          // while loading hasn't yet been flipped to true. If we converted here
          // we'd assign an empty result to panelData.value, destroying the
          // previous chart before the streaming first-chunk can snapshot it
          // for the overlay. True zero-result completions are handled by the
          // watch(loading, ...) handler below.
          if (!hasData && panelData.value?.options?.series?.length > 0) {
            return;
          }

          // Claim the final render before awaiting so that watch(loading),
          // which fires in the same tick, sees the flag and skips its render.
          streamEndRenderPending = true;

          // Final render with FULL data — no overlay needed (new data is complete)
          await convertPanelDataCommon();

          streamEndRenderPending = false;

          // Clear streaming state — old snapshot no longer needed
          if (previousOptionsSnapshot) {
            previousOptionsSnapshot = null;
          }
        }
      },
      { deep: true },
    );

    // Watch loading to bookend each streaming session.
    // Start (false→true): snapshot the current chart for the overlay.
    //   Every chunk overlays against this same original — the snapshot is
    //   immutable from here until the stream ends.
    // End (true→false): do the final render without overlay (unless the
    //   data watcher already claimed it via streamEndRenderPending) and
    //   clear the snapshot so the next stream captures fresh.
    watch(loading, async (newLoading, oldLoading) => {
      if (oldLoading === false && newLoading === true) {
        const hasOldChart = panelData.value?.options?.series?.length > 0;
        if (hasOldChart) {
          previousOptionsSnapshot = JSON.parse(JSON.stringify(panelData.value.options));
          previousOptionsSnapshot._chartType = panelSchema.value?.type;
          previousOptionsSnapshot._queryCount = panelSchema.value?.queries?.length;

          // Capture actual grid pixel rect from the ECharts instance.
          // With containLabel: true, the actual plot area differs from raw grid config.
          // WARNING: getModel().getComponent() is an ECharts internal API, not public.
          // Validated against echarts 5.6.0. Revisit if ECharts is upgraded.
          try {
            const chartInstance = chartRendererRef.value?.chart;
            if (chartInstance) {
              const gridModel = chartInstance?.getModel()?.getComponent("grid");
              const gridRect = gridModel?.coordinateSystem?.getRect();
              if (gridRect) {
                previousOptionsSnapshot._gridRect = {
                  x: gridRect.x,
                  y: gridRect.y,
                  width: gridRect.width,
                  height: gridRect.height,
                };
              }
            }
          } catch {
            // Ignore — will fall back to grid config values in overlay
          }
        }
      } else if (oldLoading === true && newLoading === false) {
        // If the data watcher's else-branch already claimed the final render
        // (simultaneous data + loading change in the same tick), skip here.
        if (streamEndRenderPending) return;

        // Final render with complete data — no overlay
        await convertPanelDataCommon();

        // Clear streaming state
        if (previousOptionsSnapshot) {
          previousOptionsSnapshot = null;
        }
      }
    });

    const checkIfPanelIsTimeSeries = computed(() => {
      return panelData.value?.extras?.isTimeSeries;
    });

    // when we get the new metadata from the apis, emit the metadata update
    watch(
      metadata,
      () => {
        emit("metadata-update", metadata.value);
      },
      { deep: true },
    );

    // Listen for layout changes to update chart dimensions
    const handleWindowLayoutChanges = async () => {
      // The frame resizes its own chart; a new run would re-run the code and drop the user's zoom and legend picks.
      if (panelSchema.value?.type === "custom_chart") return;
      if (chartPanelRef.value) {
        markersPlotWidth.value = chartPanelRef.value.clientWidth;
        legendTable.panelWidth.value = panelRootRef.value?.clientWidth ?? 0;
        await nextTick();
        await convertPanelDataCommon();
      }
    };

    // ResizeObserver to detect chartPanelRef dimension changes
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimeout: number | null = null;

    onMounted(() => {
      if (chartPanelRef.value) {
        markersPlotWidth.value = chartPanelRef.value.clientWidth;
        legendTable.panelWidth.value = panelRootRef.value?.clientWidth ?? 0;
        resizeObserver = new ResizeObserver(() => {
          // Debounce the resize handler to prevent "ResizeObserver loop" errors
          // This error occurs when the callback takes longer than one animation frame
          if (resizeTimeout) {
            clearTimeout(resizeTimeout);
          }

          resizeTimeout = window.setTimeout(() => {
            // Use requestAnimationFrame to ensure DOM updates happen at the right time
            requestAnimationFrame(() => {
              handleWindowLayoutChanges();
            });
          }, 100); // 100ms debounce delay
        });

        resizeObserver.observe(chartPanelRef.value);
      }
    });

    // Restore the cell drawer when navigating to a URL that already carries cell-explorer params.
    onMounted(() => {
      const query = route?.query;
      if (!query || String(query.cell_panel) !== String(props.panelSchema.id)) return;
      if (props.panelSchema.type !== "table" || props.panelSchema.queryType === "promql") return;
      const field = String(query.cell_field ?? "");
      const rawValue = String(query.cell_value ?? "");
      // A NULL cell went into the URL as "null" with type "object"; it must filter IS NULL again.
      const value: string | number | null =
        String(query.cell_vtype) === "object" && rawValue === "null"
          ? null
          : String(query.cell_vtype) === "number" &&
              rawValue !== "" &&
              Number.isFinite(Number(rawValue))
            ? Number(rawValue)
            : rawValue;
      const stream = String(query.cell_stream ?? "");
      const stype = String(query.cell_stype ?? "logs");
      const t0 = Number(query.cell_t0 ?? 0);
      const t1 = Number(query.cell_t1 ?? 0);
      if (!logsDrawerAccepts(stream, [{ field, value }]) || !t0 || !t1) return;
      cellDrawer.value = {
        open: true,
        field,
        value,
        stream,
        streamType: stype,
        startTime: t0,
        endTime: t1,
        baseWhere: "",
      };
    });

    onUnmounted(() => {
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (resizeTimeout) {
        clearTimeout(resizeTimeout);
        resizeTimeout = null;
      }
    });

    // panelData is a shallowRef replaced wholesale, so no deep watch needed —
    // deep would traverse every data point of the chart options per update.
    watch(panelData, () => {
      emit("series-data-update", panelData.value);
    });

    // Immediate, so a renderer remounted for a new chart type clears the previous type's series warning.
    watch(
      limitNumberOfSeriesWarningMessage,
      () => {
        emit(
          "limit-number-of-series-warning-message-update",
          limitNumberOfSeriesWarningMessage.value,
        );
      },
      { immediate: true },
    );

    // Immediate, so a renderer remounted for a new chart type clears the previous type's series chip.
    watch(
      seriesLimit,
      (value) => {
        emit("series-limit-update", value);
      },
      { immediate: true },
    );

    // Immediate, so a renderer remounted for a new chart type clears the previous type's chips.
    watch(
      regionJoin,
      (value) => {
        emit("region-join-update", value);
      },
      { immediate: true },
    );
    watch(
      sankeyNotice,
      (value) => {
        emit("sankey-notice-update", value);
      },
      { immediate: true },
    );
    watch(
      treemapNotice,
      (value) => {
        emit("treemap-notice-update", value);
      },
      { immediate: true },
    );
    watch(
      funnelNotice,
      (value) => {
        emit("funnel-notice-update", value);
      },
      { immediate: true },
    );
    // Only the drawn query's own row limit cuts a one-query chart's rows; another query hitting it does not.
    const drawnQueryCapped = (shownIndex: number) =>
      !!panelDiagnostics?.value?.queries?.[keptDataIndexes.value?.[shownIndex] ?? shownIndex]
        ?.rowsCapped;
    const flameGraphNoticeWithCap = computed(() => {
      const notice = flameGraphNotice.value;
      return notice ? { ...notice, capped: drawnQueryCapped(notice.queryIndex) } : null;
    });
    watch(
      flameGraphNoticeWithCap,
      (value) => {
        emit("flame-graph-notice-update", value);
      },
      { immediate: true },
    );
    const boxplotNoticeWithCap = computed(() => {
      const notice = boxplotNotice.value;
      return notice ? { ...notice, capped: drawnQueryCapped(notice.resultIndex) } : null;
    });
    watch(
      boxplotNoticeWithCap,
      (value) => {
        emit("boxplot-notice-update", value);
      },
      { immediate: true },
    );
    watch(
      hostmapNotice,
      (value) => {
        emit("hostmap-notice-update", value);
      },
      { immediate: true },
    );
    watch(
      heatmapNotice,
      (value) => {
        emit("heatmap-notice-update", value);
      },
      { immediate: true },
    );

    watch(
      () => panelDiagnostics?.value,
      (value) => {
        emit("panel-diagnostics-update", value ?? null);
      },
      { immediate: true },
    );

    watch(lastTriggeredAt, () => {
      emit("last-triggered-at-update", lastTriggeredAt.value);
    });

    watch(isCachedDataDifferWithCurrentTimeRange, () => {
      emit(
        "is-cached-data-differ-with-current-time-range-update",
        isCachedDataDifferWithCurrentTimeRange.value,
      );
    });

    const onDataZoom = (event: any) => {
      if (allowAnnotationsAdd.value && isAddAnnotationMode.value) {
        // looks like zoom not needed
        // handle add annotation
        handleAddAnnotation(event.start, event.end);
      } else {
        // default behavior
        emit("updated:data-zoom", {
          ...event,
          data: { id: panelSchema.value.id, title: panelSchema.value.title },
        });
      }
    };

    const hasGeoPoints = (): boolean =>
      (panelData.value?.options?.series ?? []).some(
        (series: { data?: unknown[] } | null) => (series?.data?.length ?? 0) > 0,
      );

    // Compute the value of the 'noData' variable.
    // Instead of re-scanning raw rows, this checks the conversion output
    // (panelData) which the pipeline already computed — O(1) property access.
    // Multi-SQL note: panelData is built from filteredData (visible queries only)
    // by convertSQLData and friends, so the type-specific checks below
    // already reflect the multi-query aggregate.
    // A metric or SQL gauge that names its missing value draws that text instead of the No Data state.
    const drawsMissingValue = computed(() => {
      const { type, queryType, config } = panelSchema.value ?? {};
      if (!panelData.value?.chartType) return false;
      if (type === "metric") return showsMissingValue(config);
      return (
        type === "gauge" &&
        queryType !== "promql" &&
        String(config?.no_value_replacement ?? "") !== ""
      );
    });

    const noData = computed(() => {
      const type = panelSchema.value.type;

      if (type === "html" || type === "markdown" || type === "alert-list") {
        return "";
      }

      if (drawsMissingValue.value) return "";

      if (panelSchema.value?.queryType === "promql") {
        const hasResults =
          filteredData.value?.length &&
          filteredData.value.some((item: any) => item?.result?.length);
        // Series without the lat/lon labels convert to no points.
        if (hasResults && type === "geomap" && panelData.value?.chartType === "geomap") {
          return hasGeoPoints() ? "" : "No Data";
        }
        if (hasResults) return "";
        // During a reload the executor clears state.data before the new results
        // stream in. Keep showing the previously rendered chart while loading
        // (matching the SQL branch below); only show "No Data" once the load
        // completes with no results.
        return loading.value && panelData.value?.options?.series?.length > 0 ? "" : "No Data";
      }

      const hasRawData = bufferHasRows(filteredData.value);

      // During data buffer reset (executor clears state.data before reload),
      // suppress "No Data" only while still loading to avoid flicker.
      // Once loading completes with empty data, show "No Data".
      if (!hasRawData) {
        return loading.value && panelData.value?.chartType ? "" : "No Data";
      }

      // Custom chart output is user-defined ECharts options, so row presence is the only reliable signal.
      if (type === "custom_chart") {
        return "";
      }

      // Raw data exists but conversion hasn't produced output yet — wait.
      if (!panelData.value?.chartType) {
        return "";
      }

      if (type === "flame-graph") {
        return panelData.value?.root ? "" : "No Data";
      }

      if (type === "logs") {
        return panelData.value?.rows?.length > 0 ? "" : "No Data";
      }

      // Table renders raw rows; the conversion returns { rows, columns }.
      if (type === "table") {
        return panelData.value?.rows?.length > 0 ? "" : "No Data";
      }

      // Rows with null lat/lon are dropped, so raw rows can still mean no points.
      if (type === "geomap") {
        return hasGeoPoints() ? "" : "No Data";
      }

      // Maps handles its own empty state.
      if (type === "maps") {
        return "";
      }

      // Sankey returns { options: null } when data is invalid.
      if (type === "sankey") {
        return panelData.value?.options != null ? "" : "No Data";
      }

      // Metric/gauge series are always created by the converter
      // (they use renderItem, not data arrays), so check the raw Y value.
      if (type === "metric" || type === "gauge") {
        const queries = filteredPanelSchema.value.queries ?? [];
        const hasValue = (filteredData.value ?? []).some((rows: any, i: number) => {
          if (!queries[i]) return false;
          const yAlias = (queries[i].fields?.y ?? []).map((it: any) => it.alias || []);
          return yAlias.every((y: any) => getDataValue(rows?.[0], y) != null);
        });
        return hasValue ? "" : "No Data";
      }

      // For all other chart types (line, area, bar, scatter, heatmap, etc.),
      // the series filter in the conversion pipeline already excluded series
      // whose data is entirely null. Just check what survived.
      return panelData.value?.options?.series?.length > 0 ? "" : "No Data";
    });

    const customNoDataText = computed(() =>
      resolveNoDataText(
        panelSchema.value?.config,
        props.currentVariablesData || variablesData.value,
        { tabId: tabId.value, panelId: panelSchema.value?.id },
      ),
    );
    const showsChartPlaceholder = computed(
      () =>
        !errorDetail.value?.message &&
        (isAwaitingFirstLoad.value ||
          (drawsWithECharts.value && !chartPainted.value && !noData.value)),
    );
    watch(
      showsChartPlaceholder,
      (shown) => {
        if (!shown && !errorDetail.value?.message) emit("painted");
      },
      { immediate: true },
    );

    const noDataTitle = computed(() =>
      customNoDataText.value ? raw(customNoDataText.value) : t("panel.noData"),
    );

    // Determines what data to pass to ChartRenderer.
    // noData check is evaluated first so promql panels with no results
    // also get the transparent background instead of showing a skeleton.
    // Reused until the data, markers or colours change, since a new object makes the chart redraw every cell.
    const heatmapExemplarData = computed(
      (previous?: { source: unknown; place: unknown; colors: string; data: unknown }) => {
        const source = panelData.value;
        const place = heatmapExemplarPlace.value;
        const queryColors = exemplarQueryColors.value;
        const haloColor = (void isDark.value, chartColor("--color-surface-base"));
        const edgeColor = (void isDark.value, chartColor("--color-text-heading"));
        const colors = [...queryColors, haloColor, edgeColor].join("|");
        if (
          previous &&
          previous.source === source &&
          previous.place === place &&
          previous.colors === colors
        ) {
          return previous;
        }
        const data = place
          ? {
              ...source,
              options: applyHeatmapExemplarSeries(source.options, exemplarMarkers.value, place, {
                queryColors,
                haloColor,
                edgeColor,
              }),
            }
          : source;
        return { source, place, colors, data };
      },
    );
    // Deploy marker labels sit above the plot, so a marked chart needs headroom for them.
    const markerRoom = (grid: any) =>
      grid && !Array.isArray(grid) && (grid.top === undefined || typeof grid.top === "number")
        ? { ...grid, top: Math.max(grid.top ?? 0, 24) }
        : grid;
    const withExemplars = (input: any) => {
      const lines = panelSchema.value.config?.chart_mark_lines;
      const value =
        lines?.length && input?.options?.series?.length
          ? {
              ...input,
              options: {
                ...input.options,
                grid: markerRoom(input.options.grid),
                series: input.options.series.map((series: any, index: number) =>
                  index === 0
                    ? {
                        ...series,
                        markLine: {
                          ...series.markLine,
                          symbol: ["none", "none"],
                          lineStyle: { ...series.markLine?.lineStyle, type: "dashed", width: 1 },
                          silent: false,
                          data: [...(series.markLine?.data || []), ...lines],
                        },
                      }
                    : series,
                ),
              },
            }
          : input;
      if (!exemplarMarkers.value.length || !value?.options) return value;
      if (!exemplarsEligible.value && !injectedExemplars.value) return value;
      if (panelSchema.value?.type === "heatmap") return heatmapExemplarData.value.data;
      return {
        ...value,
        options: applyExemplarSeries(value.options, exemplarMarkers.value, {
          yExtent: exemplarInteraction.yExtent.value,
          xExtent: exemplarInteraction.xExtent.value,
          queryColors: exemplarQueryColors.value,
          haloColor: (void isDark.value, chartColor("--color-surface-base")),
          edgeColor: (void isDark.value, chartColor("--color-text-heading")),
          toChartX: toExemplarChartX,
          placeY: placeExemplarY,
        }),
      };
    };

    // An empty layer list would still build a bare map, so it gets the placeholder too.
    const geoMapRendererData = computed(() =>
      panelData.value?.chartType === "geomap" && noData.value !== "No Data" && hasGeoPoints()
        ? panelData.value
        : { options: { backgroundColor: "transparent" } },
    );

    const chartRendererData = computed(() => {
      if (noData.value === "No Data") {
        return { options: { backgroundColor: "transparent" } };
      }
      if (
        panelSchema.value.queryType === "promql" ||
        (panelData.value.chartType !== "geomap" &&
          panelData.value.chartType !== "table" &&
          panelData.value.chartType !== "maps" &&
          loading.value)
      ) {
        return withExemplars(panelData.value);
      }
      return withExemplars(panelData.value);
    });

    // when the error changes, emit the error
    watch(errorDetail, () => {
      //check if there is an error message or not
      // if (!errorDetail.value) return; // emmit is required to reset the error on parent component
      emit("error", errorDetail.value);
    });

    const {
      showErrorNotification,
      showPositiveNotification,
      showWarningNotification,
      showInfoNotification,
    } = useNotifications();

    const onFormatColumn = (field: string) => emit("format-column", field);

    // A SQL table row is identified by its x and breakdown fields; the y values change on refresh.
    const tableRowKeyFields = computed(() => {
      const queries: { fields?: { x?: { alias?: string }[]; breakdown?: { alias?: string }[] } }[] =
        panelSchema.value?.queries ?? [];
      const aliases = queries.flatMap((query) =>
        [...(query.fields?.x ?? []), ...(query.fields?.breakdown ?? [])].map((f) => f.alias ?? ""),
      );
      return [...new Set(aliases.filter(Boolean))];
    });

    const { findRelatedTelemetry, semanticGroups } = useServiceCorrelation();
    const {
      drilldownArray,
      drilldownMenuOpen,
      pointExplore,
      explorePoint,
      metricPointHasRows,
      clearPointExplore,
      onChartClick,
      openDrilldown,
      drilldownLockedReason,
      hidePopupsAndOverlays,
      drilldownColumnAliases,
      drilldownAllColumns,
      getCellDrilldownField,
      panelBaseWhere,
      panelWhereByStream,
      ensureDrilldownSchema,
    } = usePanelDrilldown({
      panelSchema,
      variablesData,
      selectedTimeObj,
      metadata,
      data,
      panelData,
      filteredData,
      resultMetaData,
      store,
      route,
      router,
      emit,
      allowAnnotationsAdd,
      isAddAnnotationMode,
      editAnnotation,
      handleAddAnnotation,
      chartPanelRef,
      drilldownPopUpRef,
      annotationPopupRef,
      selectedAnnotationData,
      isCursorOverPanel,
      showErrorNotification,
      t,
      onExemplarClick: exemplarInteraction.onExemplarClick,
      hideChartTooltip: () => chartRendererRef.value?.chart?.dispatchAction?.({ type: "hideTip" }),
      findRelatedTelemetry,
      semanticGroups,
      allowPointExplore,
      sqlResultIndex: (position: number) => sqlResultIndex(position),
    });

    const pointExploreItems = computed(() => {
      const explore = pointExplore.value;
      if (!explore) return [];
      return [
        {
          id: "view-logs",
          icon: "search" as const,
          label: t("panel.pointExplore.viewLogs"),
          ...explore.logs,
          open: openPointLogs,
        },
        {
          id: "view-traces",
          icon: "account-tree" as const,
          label: t("panel.pointExplore.viewTraces"),
          ...explore.traces,
          open: openPointTraces,
        },
        {
          id: "view-metrics",
          icon: "bar-chart" as const,
          label: t("panel.pointExplore.viewMetrics"),
          ...explore.metrics,
          open: openPointMetrics,
        },
      ].filter((item) => item.state !== "hidden");
    });

    // Right-click opens one menu: the point's View rows, then Create alert. The rows follow the
    // drilldown switch, so the anonymous public page (drilldowns off) never offers them.
    const pointMenuAllowed = computed(
      () => !!allowPointExplore.value && !!allowDrilldown.value && !store.state.kioskMode,
    );
    // Create alert shows where alerts can be made and the click read a value to alert on.
    const contextMenuShowsAlert = ref(false);
    // The menu is placed again whenever its rows change (a correlated row resolving, say).
    const pointMenuKey = computed(() =>
      pointExploreItems.value.map((item) => `${item.id}:${item.state}:${item.detail}`).join("|"),
    );
    let contextMenuRequest = 0;
    const openContextMenu = (event: any, payload: any, hasPoint: boolean) => {
      contextMenuShowsAlert.value = !!allowAlertCreation.value && event?.alertable !== false;
      if (contextMenuShowsAlert.value) {
        openAlertContextMenu(payload);
        return;
      }
      if (!hasPoint) return;
      // Only the point rows: open the menu here, as the alert path would.
      chartRendererRef.value?.chart?.dispatchAction?.({ type: "hideTip" });
      contextMenuPosition.value = { x: event.x, y: event.y };
      contextMenuValue.value = event.value;
      contextMenuData.value = payload;
      contextMenuVisible.value = true;
    };
    const onChartDomContextMenu = (event: any): Promise<void> | void => {
      const request = ++contextMenuRequest;
      hidePopupsAndOverlays();
      const payload = alertMenuPayload(event);
      const point = pointMenuAllowed.value ? event?.point : null;
      // No point to explore: the alert menu opens at once, exactly as before.
      if (!point) {
        clearPointExplore();
        openContextMenu(event, payload, false);
        return;
      }
      return explorePoint(point).then(
        (hasPoint) => {
          // A newer right-click owns the menu.
          if (request === contextMenuRequest) openContextMenu(event, payload, hasPoint);
        },
        () => {
          // A failed point lookup leaves the menu as if no point were clicked: the alert items stay.
          if (request !== contextMenuRequest) return;
          pointExplore.value = null;
          openContextMenu(event, payload, false);
        },
      );
    };
    // A correlation miss can empty the rows after the menu opened; with no alert items left, it closes.
    watch(pointExploreItems, (items) => {
      if (contextMenuVisible.value && !contextMenuShowsAlert.value && !items.length) {
        hideContextMenu();
      }
    });

    // A click opens the drilldown menu, so it does nothing where drilldowns are off.
    const onPanelClick = (...args: Parameters<typeof onChartClick>) => {
      emit("chart-click", args[0]);
      return allowDrilldown.value && !store.state.kioskMode ? onChartClick(...args) : undefined;
    };
    let drilldownMenuOpener: HTMLElement | null = null;
    // The copy hover zone covers its value, so a click there stands in for a click on that cell's series.
    const onMetricZoneClick = (
      m: { idx: number; layout?: { left?: number; top?: number } },
      event: MouseEvent | KeyboardEvent,
    ) => {
      if ((event.target as HTMLElement | null)?.closest("button")) return;
      drilldownMenuOpener = null;
      return onPanelClick({
        componentType: "series",
        seriesType: "custom",
        seriesIndex: m.idx,
        event: {
          offsetX: (m.layout?.left ?? 0) + (event instanceof MouseEvent ? event.offsetX : 0),
          offsetY: (m.layout?.top ?? 0) + (event instanceof MouseEvent ? event.offsetY : 0),
        },
      });
    };
    const onMetricZoneEnter = async (m: { idx: number }, event: KeyboardEvent) => {
      const zone = event.currentTarget as HTMLElement;
      await onMetricZoneClick(m, event);
      const menu: HTMLElement | null = drilldownPopUpRef.value;
      if (!menu || menu.style.display !== "block") return;
      drilldownMenuOpener = zone;
      menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    };
    const closeDrilldownMenuByKey = () => {
      hidePopupsAndOverlays();
      drilldownMenuOpener?.focus();
    };
    const openDrilldownByKey = (index: number | string) => {
      const opened = openDrilldown(index);
      drilldownMenuOpener?.focus();
      return opened;
    };
    const metricDrilldownEnabled = computed(
      () =>
        allowDrilldown.value &&
        !store.state.kioskMode &&
        !!panelSchema.value?.config?.drilldown?.length,
    );
    const onDrilldownMenuFocusOut = (event: FocusEvent) => {
      const menu = event.currentTarget as HTMLElement;
      if (!menu.contains(event.relatedTarget as Node | null)) hidePopupsAndOverlays();
    };
    // The zone covers the value too, so its right-click opens the point menu for that cell.
    const onMetricZoneContextMenu = (m: { idx: number }, event: MouseEvent) => {
      const point = { componentType: "series", seriesType: "custom", seriesIndex: m.idx };
      if (!pointMenuAllowed.value || !metricPointHasRows(point)) return;
      event.preventDefault();
      event.stopPropagation();
      return onChartDomContextMenu({
        x: event.clientX,
        y: event.clientY,
        value: NaN,
        seriesIndex: m.idx,
        alertable: false,
        point,
      });
    };

    // Builds the table again from a bounded re-fetch, through the same converter the panel renders with.
    const fetchFullTable = async (): Promise<TableExport> => {
      const kept = keptDataIndexes.value;
      const {
        data: rows,
        capped,
        partial,
        heldIndexes,
        rowLimit,
      } = await fetchExportRows(
        metadata.value?.queries ?? [],
        data.value ?? [],
        TABLE_EXPORT_ROW_LIMIT,
        kept,
      );
      const table = await convertPanelData(
        filteredPanelSchema.value,
        kept === null ? rows : kept.map((index: number) => rows[index]),
        store,
        chartPanelRef,
        hoveredSeriesState,
        filteredResultMetaData,
        filteredMetadata.value,
        chartPanelStyle.value,
        panelAnnotations,
      );
      // A capped query with no stored request kept its on-screen rows, so the file is short.
      return {
        columns: table?.columns ?? [],
        rows: table?.rows ?? [],
        capped,
        partial: partial || shownQueriesCapped(panelDiagnostics?.value, heldIndexes),
        rowLimit,
      };
    };

    const { downloadDataAsCSV, downloadDataAsJSON, getPanelCsvString } = usePanelDownload({
      panelSchema,
      data,
      filteredData,
      tableRendererRef,
      showErrorNotification,
      showPositiveNotification,
      showWarningNotification,
      showInfoNotification,
      isPanelLoading: () => !!loading.value,
      isTableCapped: () =>
        panelSchema.value?.queryType !== "promql" &&
        shownQueriesCapped(panelDiagnostics?.value, keptDataIndexes.value),
      exportKey: () =>
        JSON.stringify({
          queries: (metadata.value?.queries ?? []).map(
            (q: { query?: string; startTime?: number; endTime?: number } | undefined) => [
              q?.query,
              q?.startTime,
              q?.endTime,
            ],
          ),
          kept: keptDataIndexes.value,
        }),
      fetchFullTable,
      t,
    });

    // The converter draws from the shown queries, so the frame must judge the trellis from them too.
    const trellisDrawn = computed(() => isTrellisActive(filteredPanelSchema.value));

    const chartPanelHeight = computed(() => {
      if (trellisDrawn.value && !loading.value) {
        return chartPanelStyle.value.height;
      }

      return "100%";
    });

    const chartPanelClass = computed(() => {
      if (trellisDrawn.value && !loading.value) {
        return "overflow-auto";
      }

      return "";
    });

    // Watch isPartialData changes and emit them
    watch(isPartialData, (newValue) => {
      emit("is-partial-data-update", newValue);
    });

    // Surface the sparkline-unavailable warning (e.g. JOIN queries) on the header.
    watch(sparklineWarning, (newValue) => {
      emit("sparkline-warning-update", newValue);
    });

    const tableRendererData = computed(() => {
      if (panelSchema.value.type === "table") {
        // Once the underlying data is cleared (e.g. required columns removed
        // after a successful run), convertPanelDataCommon bails on validation
        // and never refreshes panelData — so guard on noData here to avoid
        // rendering the stale converted rows behind the "No Data" state.
        // Mirrors chartRendererData's noData guard for the chart path.
        if (noData.value === "No Data") {
          return { rows: [], columns: [] };
        }
        if (panelSchema.value.queryType === "promql") {
          // For PromQL tables, the data is in panelData.options (same as pie/donut)
          // The TableConverter returns {columns, rows, ...} which gets placed in options
          return panelData.value?.options || { rows: [], columns: [] };
        } else if (panelData.value?.chartType == "table") {
          return panelData.value;
        }
        return { options: { backgroundColor: "transparent" } };
      }
      return { options: { backgroundColor: "transparent" } };
    });

    // Only the assistant's doors need the panel usable beside this drawer; without them it stays the base modal.
    const cellDrawer = ref<{
      open: boolean;
      field: string;
      value: string | number | null;
      stream: string;
      streamType: string;
      startTime: number;
      endTime: number;
      baseWhere: string;
      filters?: FieldFilter[];
      mode?: ExplorerMode;
    }>({
      open: false,
      field: "",
      value: "",
      stream: "",
      streamType: "logs",
      startTime: 0,
      endTime: 0,
      baseWhere: "",
    });

    function resolveAliasToColumn(alias: string, query: any, executedSql = ""): string {
      // Field-config lookup (field-based panels).
      const allConfigFields: any[] = [
        ...(Array.isArray(query?.fields?.x) ? query.fields.x : []),
        ...(Array.isArray(query?.fields?.y) ? query.fields.y : []),
        ...(Array.isArray(query?.fields?.breakdown) ? query.fields.breakdown : []),
      ];
      const fromConfig = allConfigFields.find((f: any) => f.alias === alias && f.column);
      if (fromConfig) return fromConfig.column;

      // SQL fallback (custom SQL panels): aliases are double-quoted; column may carry a stream prefix.
      const sql: string = executedSql || query?.query || "";
      if (sql) {
        const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(
          `([\\w.]+)\\s+(?:as\\s+)?"?${escaped}"?(?=\\s*,|\\s+from|\\s*\\)|\\s*$)`,
          "i",
        );
        const m = re.exec(sql.replace(/\n/g, " "));
        if (m?.[1]) {
          const parts = m[1].split("."); // strip stream prefix
          const col = parts[parts.length - 1];
          if (col && col.toLowerCase() !== alias.toLowerCase()) return col;
        }
      }

      return alias; // last resort — works when the alias IS the stream field name
    }

    // Dashboard timestamps are µs; Dates are built from µs so getTime() returns µs.
    function toMicros(v: any): number {
      if (v instanceof Date) return v.getTime();
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function unreferencedVariables(): CustomChartVariable[] {
      const values: CustomChartVariable[] = props.variablesData?.values ?? [];
      const referenced = new Set(
        (getVariablesReferencedInQueries(values, panelSchema.value?.queries) ?? []).map(
          (v: CustomChartVariable) => v.name,
        ),
      );
      return values.filter((v) => v?.type !== "dynamic_filters" && !referenced.has(v?.name));
    }

    // Uses the committed variables the query ran with, so context matches the data.
    function customChartVariables(
      values: CustomChartVariable[] = props.variablesData?.values ?? [],
    ): Record<string, unknown> {
      const variables: Record<string, unknown> = {};
      for (const v of values) {
        if (!v?.name) continue;
        const isAll =
          v.value === null ||
          v.value === undefined ||
          v.value === SELECT_ALL_VALUE ||
          (Array.isArray(v.value) && (!v.value.length || v.value.includes(SELECT_ALL_VALUE)));
        // Queries run an empty value or the All sentinel as All, so chart code gets null for both.
        variables[v.name] = isAll ? null : v.value;
      }
      return variables;
    }

    function buildCustomChartContext(): CustomChartContext {
      const time: { start_time?: unknown; end_time?: unknown } | undefined = props.selectedTimeObj;
      return {
        variables: customChartVariables(),
        timeRange: {
          start: toMicros(time?.start_time),
          end: toMicros(time?.end_time),
        },
        timezone: store.state.timezone,
        theme: isDark.value ? "dark" : "light",
      };
    }

    function openCellDrawer(params: {
      field: string;
      value: string | number | null;
      stream: string;
      streamType: string;
      startTime: number;
      endTime: number;
      baseWhere: string;
    }) {
      cellDrawer.value = { open: true, ...params };
      // Sync to URL so the drawer state is shareable.
      router.replace({
        query: {
          ...route.query,
          cell_panel: props.panelSchema.id,
          cell_field: params.field,
          cell_value: String(params.value),
          cell_vtype: typeof params.value,
          cell_stream: params.stream,
          cell_stype: params.streamType,
          cell_t0: String(params.startTime),
          cell_t1: String(params.endTime),
        },
      });
    }

    // With an item open (a log event, metric sample or trace), the drawer's ×, Escape and outside
    // click go back to the list; only from the list do they close the drawer.
    const explorerBack = createExplorerBack();
    provide(EXPLORER_BACK_KEY, explorerBack);
    const cellDrawerCloseGuard = () => !explorerBack.back();

    function onCellDrawerOpenChange(open: boolean) {
      cellDrawer.value.open = open;
      if (!open) {
        // Clear cell-explorer URL params without touching other query params.
        const q = { ...route.query };
        for (const k of [
          "cell_panel",
          "cell_field",
          "cell_value",
          "cell_vtype",
          "cell_stream",
          "cell_stype",
          "cell_t0",
          "cell_t1",
          "cell_where",
          "cell_event_ts",
        ]) {
          delete (q as any)[k];
        }
        router.replace({ query: q });
      }
    }

    // Called directly by the search icon so it works even with a panel drilldown config.
    // Off with drilldowns, so the anonymous public page never opens the logs drawer.
    async function exploreCellInLogs(alias: string, value: unknown, row: any) {
      if (!allowDrilldown.value || store.state.kioskMode) return;
      const queries = props.panelSchema.queries ?? [];
      const qi = Number.isInteger(row?.__q) && queries[row.__q] ? row.__q : 0;
      const query = queries[qi];
      const executedSql = String(metadata.value?.queries?.[qi]?.query ?? query?.query ?? "");

      // Panel WHERE is fetched lazily (not on panel render) — resolve it for THIS query
      await ensureDrilldownSchema(qi, true);

      const cell = getCellDrilldownField(qi, alias);
      const stream = cell?.streamName ?? query?.fields?.stream ?? query?.stream ?? "";
      const streamType =
        cell?.streamType ?? query?.fields?.stream_type ?? query?.stream_type ?? "logs";
      const realField = cell?.column ?? resolveAliasToColumn(alias, query, executedSql);
      // Base WHERE is BE-only (result_schema); no FE fallback — if the BE gives none, use none.
      const baseWhere = cell?.isJoin
        ? (panelWhereByStream.value[cell.streamName] ?? "")
        : panelBaseWhere.value;

      const metaStartMicros = Number(metadata.value?.queries?.[qi]?.startTime ?? 0);
      const metaEndMicros = Number(metadata.value?.queries?.[qi]?.endTime ?? 0);
      const selStartMicros = toMicros((props.selectedTimeObj as any).start_time);
      const selEndMicros = toMicros((props.selectedTimeObj as any).end_time);

      openCellDrawer({
        field: realField,
        value: (value ?? null) as string | number | null,
        stream,
        streamType,
        startTime: metaStartMicros || selStartMicros,
        endTime: metaEndMicros || selEndMicros || Date.now() * 1000,
        baseWhere,
      });
    }

    // Not synced to the URL: the cell_* params can only describe a single table cell.
    async function openPointLogs() {
      const explore = pointExplore.value;
      hidePopupsAndOverlays();
      hideContextMenu();
      if (!explore || explore.logs.state !== "enabled") return;
      const { target } = explore;
      await ensureDrilldownSchema(target.queryIndex, true, target.resultIndex);
      cellDrawer.value = {
        open: true,
        field: "",
        value: "",
        stream: target.stream,
        streamType: target.streamType,
        startTime: target.startTime,
        endTime: target.endTime,
        baseWhere: panelBaseWhere.value,
        filters: target.filters,
        mode: "logs",
      };
    }

    function openPointTraces() {
      const explore = pointExplore.value;
      hidePopupsAndOverlays();
      hideContextMenu();
      if (!explore?.tracesTarget || explore.traces.state !== "enabled") return;
      const { target, tracesTarget } = explore;
      cellDrawer.value = {
        open: true,
        field: "",
        value: "",
        stream: tracesTarget.stream,
        streamType: "traces",
        startTime: target.startTime,
        endTime: target.endTime,
        baseWhere: tracesTarget.baseWhere ?? "",
        filters: tracesTarget.filters,
        mode: "traces",
      };
    }

    function openPointMetrics() {
      const explore = pointExplore.value;
      hidePopupsAndOverlays();
      hideContextMenu();
      if (!explore?.metricsTarget || explore.metrics.state !== "enabled") return;
      const { target, metricsTarget } = explore;
      cellDrawer.value = {
        open: true,
        field: "",
        value: "",
        stream: metricsTarget.stream,
        streamType: "metrics",
        startTime: target.startTime,
        endTime: target.endTime,
        baseWhere: metricsTarget.baseWhere ?? "",
        filters: metricsTarget.filters,
        mode: "metrics",
      };
    }

    const EXPLORER_TITLES = {
      logs: "panel.logExplorer.title",
      traces: "panel.traceExplorer.title",
      metrics: "panel.metricsExplorer.title",
    } as const;
    const cellDrawerTitle = computed(() => t(EXPLORER_TITLES[cellDrawer.value.mode ?? "logs"]));

    return {
      hoveredQueryAnnotation,
      onChartMouseOver,
      onChartMouseOut,
      failedAnnotationSources,
      truncatedAnnotationSources,
      panelTitle,
      t,
      raw,
      store,
      textPanelVariablesData,
      chartPanelRef,
      panelRootRef,
      legendTable,
      chartRendererRef,
      data,
      filteredData,
      loading,
      searchRequestTraceIds,
      errorDetail,
      panelData,
      customChartRun,
      onCustomChartError,
      onCustomChartRendered,
      showsCustomChartError,
      noData,
      noDataTitle,
      customNoDataText,
      geoMapRendererData,
      isAwaitingFirstLoad,
      chartRendererData,
      metadata,
      tableRendererRef,
      tableRendererData,
      onPanelClick,
      onFormatColumn,
      onDataZoom,
      drilldownColumnAliases,
      tableRowKeyFields,
      drilldownAllColumns,
      drilldownArray,
      drilldownMenuOpen,
      pointExplore,
      pointExploreItems,
      cellDrawerTitle,
      selectedAnnotationData,
      openDrilldown,
      alertsLocked,
      alertsLockedReason,
      drilldownLockedReason,
      tracesLocked,
      tracesLockedReason,
      drilldownPopUpRef,
      annotationPopupRef,
      hidePopupsAndOverlays,
      metricDrilldownEnabled,
      onDrilldownMenuFocusOut,
      chartPanelClass,
      chartPanelHeight,
      validatePanelData,
      isAddAnnotationDialogVisible,
      closeAddAnnotation,
      reloadAnnotations,
      isAddAnnotationMode,
      toggleAddAnnotationMode,
      annotationToAddEdit,
      checkIfPanelIsTimeSeries,
      panelsList,
      showPopupsAndOverlays,
      metricItems,
      metricZoneStyle,
      metricIconStyle,
      hoveredMetricIdx,
      metricCopiedIdx,
      copyMetricItem,
      onMetricZoneClick,
      onMetricZoneEnter,
      closeDrilldownMenuByKey,
      openDrilldownByKey,
      onMetricZoneContextMenu,
      downloadDataAsCSV,
      downloadDataAsJSON,
      getPanelCsvData: (title: string) => {
        const csv = getPanelCsvString();
        if (!csv) return null;
        return {
          title: title ?? panelTitle.value ?? "panel",
          csv,
        };
      },
      logDataAsJSON: (title: string) => {
        console.group(`[oo] ${title ?? panelTitle.value ?? "panel"}`);
        console.groupEnd();
      },
      loadingProgressPercentage,
      isPartialData,
      contextMenuVisible,
      contextMenuPosition,
      contextMenuValue,
      contextMenuData,
      contextMenuShowsAlert,
      pointMenuKey,
      pointMenuAllowed,
      onChartContextMenu,
      onChartDomContextMenu,
      findsLineOnContextMenu,
      hideContextMenu,
      handleCreateAlert,
      cellDrawer,
      exploreCellInLogs,
      ensureDrilldownSchema,
      panelBaseWhere,
      onCellDrawerOpenChange,
      cellDrawerCloseGuard,
      exemplarsStatus,
      exemplarsCount,
      exemplarsError,
      retryExemplars,
      exemplarInteraction,
      exemplarPoints,
      exemplarActiveMarker,
      exemplarCardAnchor,
      exemplarVerdict,
      exemplarActiveClamp,
      exemplarQueryLabels,
      exemplarActiveUnit,
      formatExemplarValue,
      onChartFinished,
      onChartPainted,
      showsChartPlaceholder,
    };
  },
});
</script>
<style scoped>
/* keep(lib-override:o2-empty-state): container query hides OEmptyState's internally-rendered icon when the panel is too short — targets a deep descendant of the lib component, not expressible as a utility on this template */
@container (max-height: 5rem) {
  .noData :deep(.o2-empty-state__inline-icon) {
    display: none;
  }
}
</style>
