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
<template>
  <div
    class="rounded-default tracePage flex h-full max-h-full! min-h-full! flex-col overflow-hidden!"
    id="tracePage"
    style="min-height: auto"
  >
    <h1 class="sr-only">{{ t("menu.traces") }}</h1>
    <FirstDataPanel
      v-if="firstDataArrival"
      signal="traces"
      variant="full"
      :arrived="firstDataArrival"
      class="mx-2.5 mt-2.5 shrink-0"
      @dismiss="firstDataArrival = null"
    />
    <AnomalyOriginBanner class="mx-2.5 mt-2.5 shrink-0" data-test="traces-anomaly-origin-banner" />
    <div id="tracesSecondLevel" class="h-full min-h-0 flex-1">
      <OSplitter
        :class="[
          'traces-horizontal-splitter h-full',
          activeTab === 'service-graph' || activeTab === 'services-catalog'
            ? 'hide-splitter-separator'
            : '',
        ]"
        v-model="splitterModel"
        :disable="activeTab === 'service-graph' || activeTab === 'services-catalog'"
        :horizontal="true"
        unit="px"
        :limits="[85, 400]"
        :separatorStyle="{
          height: '0.5625rem',
          marginTop: '-0.3125rem',
          marginBottom: '-0.3125rem',
          zIndex: '10',
        }"
        :before-class="
          activeTab === 'service-graph' || activeTab === 'services-catalog'
            ? 'z-auto overflow-visible h-auto! min-h-[3.125rem]'
            : 'z-auto overflow-visible'
        "
        @update:model-value="onSplitterUpdate"
      >
        <template v-slot:before>
          <!-- px-1 (4px): the search bar's own 6px internal inset (toolbar p-1.5)
               + 4px = 10px, aligning the bar with the 10px field-list & results
               panels below (matches the Logs page). -->
          <div class="h-full w-full">
            <!-- Search Bar with Tab Toggle - Always visible to show tabs -->
            <SearchBar
              data-test="logs-search-bar"
              ref="searchBarRef"
              :fieldValues="fieldValues"
              :isLoading="searchObj.loading || groupsFetching"
              :activeTab="activeTab"
              class="bg-card-glass-bg"
              @searchdata="searchData($event ?? 'auto')"
              @onChangeTimezone="refreshTimezone"
              @update:activeTab="activeTab = $event"
              @error-only-toggled="onErrorOnlyToggled"
              @filters-reset="onFiltersReset"
              @cancel-query="cancelSearch"
              @update:searchMode="onSearchModeChange"
              @apply-saved-view="onApplySavedView"
              @recent-restore="onRecentRestore"
              :refresh-loading="activeHealthView?.loading ?? false"
              :refresh-last-run-at="activeHealthView?.lastRunAt ?? null"
              @service-graph-refresh="serviceGraphRef?.refresh()"
              @services-catalog-refresh="servicesCatalogRef?.refresh()"
              @filter-builder-growth="filterBuilderGrowth = $event"
              @drill-down="onDrillDownTab"
              :drill-down-analyzing="drillDownAnalyzing"
              :no-streams-in-org="noStreamsInOrg"
              :drill-down-active="drillDownActive || drillDownHeldBySql"
              @cancel-drill-down="searchResultRef?.cancelDrillDown()"
              :assistant-set="assistantSet"
              @assistant-set-cleared="onAssistantSetCleared"
              @sql-stream-change="onSqlStreamChange"
              @open-spans-sql="onOpenSpansSql"
            />
          </div>
        </template>
        <template v-slot:after>
          <div class="h-full overflow-hidden">
            <!-- Service Graph Tab Content -->
            <div
              v-if="activeTab === 'service-graph' && config.isEnterprise == 'true'"
              class="h-full overflow-hidden"
            >
              <div v-if="noStreamsInOrg" class="h-full overflow-auto">
                <TracesFirstDataPanel @detected="onFirstDataDetected" />
              </div>
              <ServiceGraph
                v-else-if="!searchObj.loadingStream || searchObj.data.stream.streamLists.length"
                ref="serviceGraphRef"
                class="h-full"
                @view-traces="handleServiceGraphViewTraces"
                @request:stream-change="onChildStreamChangeRequest"
                @jump-to-stream-data="onJumpToPanelStreamData"
              />
              <ServiceGraphLoading v-else />
            </div>

            <!-- Services Catalog Tab Content -->
            <div v-if="activeTab === 'services-catalog'" class="h-full overflow-hidden">
              <ServicesCatalog
                ref="servicesCatalogRef"
                class="h-full"
                :initial-service="initialService ?? undefined"
                :service-handoff="serviceHandoff"
                @view-traces="handleServicesCatalogViewTraces"
                @request:stream-change="onChildStreamChangeRequest"
                @jump-to-stream-data="onJumpToPanelStreamData"
              />
            </div>

            <!-- Search Tab Content -->
            <div
              v-if="activeTab === 'search'"
              id="tracesThirdLevel"
              class="traces-search-result-container relative-position relative h-full"
            >
              <!-- The Drill down tab teleports into this; it covers the results so their scroll and brush state survive. -->
              <div
                id="traces-drill-down-page"
                class="bg-surface-base absolute inset-0 z-20 hidden flex-col has-[>*]:flex"
              >
                <!-- Same unavailable state as the Logs Drill down tab, so SQL mode reads alike on both pages. -->
                <template v-if="drillDownHeldBySql">
                  <DrilldownStreamRow>
                    <LogsDrillDownStreamSelect
                      :streams="drillDownPickerStreams"
                      :model-value="searchObj.data.stream.selectedStream.value ?? null"
                      @update:model-value="onDrillDownStreamChange"
                    />
                  </DrilldownStreamRow>
                  <OEmptyState
                    class="min-h-0 flex-1"
                    size="hero"
                    :title="t('search.drillDownUnavailableInSqlMode')"
                    :description="t('search.drillDownSqlModeDescriptionKept')"
                    :action-label="t('search.drillDownTurnOffSqlMode')"
                    action-id="turn-off-sql-mode"
                    data-test="traces-drill-down-sql-mode-text"
                    @action="turnOffSqlMode"
                  />
                </template>
              </div>
              <!-- Note: Splitter max-height to be dynamically calculated with JS -->
              <!-- Hidden as well as inert, so the covered field list is no second visible copy of the Drill down one. -->
              <OSplitter
                :inert="drillDownActive || undefined"
                :class="{ invisible: drillDownActive || drillDownHeldBySql }"
                v-model="searchObj.config.splitterModel"
                :limits="isMobile ? [0, 0] : searchObj.config.splitterLimit"
                separatorClass="w-px"
                @update:model-value="onSplitterUpdate"
                class="h-full w-full"
              >
                <template #before>
                  <div class="border-border-default bg-surface-panel h-full border-e">
                    <StreamFieldPanel
                      v-if="!isMobile"
                      v-show="searchObj.meta.showFields"
                      :capabilities="FIELD_PANEL_CAPABILITIES"
                      :source="fieldSource"
                      test-id-prefix="traces-page"
                      data-test="traces-search-index-list"
                      class="h-full"
                    >
                      <template #no-stream>
                        <div class="mt-1 w-full">
                          <OEmptyState
                            data-test="traces-search-no-stream-selected"
                            preset="no-stream-selected"
                            size="inline"
                            icon="database"
                          />
                        </div>
                      </template>
                      <template v-if="assistantSet.has('stream')" #picker-after>
                        <OTag
                          variant="primary-soft"
                          size="sm"
                          :icon="assistantGlyph.assistant"
                          :label="t('traces.assistantSet.label')"
                          role="note"
                          :aria-label="
                            t('traces.assistantSet.name', {
                              field: t('traces.assistantSet.field.stream'),
                            })
                          "
                          class="shrink-0"
                          data-test="traces-assistant-set-stream"
                        />
                      </template>
                      <template v-if="showAllFieldsNote" #before-list>
                        <p
                          class="px-page-edge text-text-secondary m-0 py-1 text-xs"
                          data-test="traces-sql-all-fields-note"
                        >
                          {{ allFieldsNote }}
                        </p>
                      </template>
                    </StreamFieldPanel>
                  </div>
                </template>
                <template #after>
                  <div class="h-full pb-2.5">
                    <!-- No trace streams in org yet -->
                    <TracesFirstDataPanel
                      v-if="
                        !searchObj.loadingStream &&
                        searchObj.data.stream.streamLists.length === 0 &&
                        !searchObj.loading
                      "
                      @detected="onFirstDataDetected"
                    />
                    <div
                      v-else-if="
                        searchObj.data.errorMsg !== '' && !searchObj.loading && !sqlAwaitingRun
                      "
                      data-test="traces-search-error-message"
                      class="bg-card-glass-bg flex h-full flex-col"
                    >
                      <p role="alert" class="sr-only" data-test="traces-search-error-alert">
                        {{ errorAlertText }}
                      </p>
                      <TracesSqlErrorState
                        v-if="searchObj.meta.sqlMode || tracesErrorIsOutOfMemory()"
                        class="min-h-0 flex-1"
                        :error-code="searchObj.data.errorCode"
                        :error-msg="searchObj.data.errorMsg"
                        :error-detail="searchObj.data.errorDetail"
                        :stream-name="searchObj.data.stream.selectedStream.value"
                        :query="String(searchObj.data.editorValue ?? '')"
                        :suggestions="sqlErrorSuggestions"
                        :fields="searchObj.data.stream.selectedStreamFields.map((f: any) => f.name)"
                        :range-us="
                          searchObj.data.datetime.endTime - searchObj.data.datetime.startTime
                        "
                        @run-sql="onSqlRewriteRun"
                        @use-last-hour="onSqlUseLastHour"
                        @configure-resource="onConfigureTracesStream"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="tracesErrorDoor" appearance="chip" />
                        </template>
                      </TracesSqlErrorState>
                      <QueryErrorState
                        v-else
                        :error-code="tracesErrorCode"
                        :error-msg="searchObj.data.errorMsg"
                        :error-detail="searchObj.data.errorDetail"
                        :resource-name="searchObj.data.stream.selectedStream.value"
                        :filter="searchObj.data.appliedEditorValue ?? undefined"
                        size="hero"
                        @configure-resource="onConfigureTracesStream"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="tracesErrorDoor" appearance="chip" />
                        </template>
                      </QueryErrorState>
                    </div>
                    <div
                      v-else-if="!searchObj.loadingStream && !isStreamSelected"
                      class="max-lg:h-full"
                    >
                      <TracesNoStreamState
                        :org-id="store.state.selectedOrganization?.identifier"
                        data-test="traces-no-stream-selected-text"
                        @select-stream="onSelectTracesStream"
                        @pick-stream="onPickTracesStream"
                      />
                    </div>
                    <div
                      v-else-if="
                        !searchObj.loadingStream &&
                        statementInTraces &&
                        searchObj.meta.searchMode === 'traces'
                      "
                      class="bg-card-glass-bg h-full"
                      data-test="traces-statement-in-traces"
                    >
                      <OEmptyState
                        illustration="query"
                        variant="neutral"
                        size="hero"
                        :title="
                          subqueryInTraces
                            ? t('traces.sqlMode.statementInTraces.subqueryTitle')
                            : t('traces.sqlMode.statementInTraces.title')
                        "
                        :description="t('traces.sqlMode.statementInTraces.description')"
                        :action-label="t('traces.sqlMode.openInSpans')"
                        @action="onOpenStatementInSpans"
                      />
                    </div>
                    <TracesSqlAwaitingRun
                      v-else-if="!searchObj.loadingStream && sqlAwaitingRun"
                      @run="() => searchData()"
                    />
                    <div
                      v-else-if="
                        !searchObj.loadingStream &&
                        isStreamSelected &&
                        !searchObj.searchApplied &&
                        !searchObj.data.queryResults?.hits?.length
                      "
                    >
                      <OEmptyState
                        preset="no-query-applied"
                        size="hero"
                        data-test="traces-search-not-started-text"
                        @action="() => searchData()"
                      />
                    </div>
                    <div v-else-if="searchCancelled && !searchObj.loading">
                      <OEmptyState
                        preset="search-cancelled"
                        size="hero"
                        data-test="traces-search-cancelled-state"
                        @action="() => searchData()"
                      />
                    </div>
                    <!-- A later page keeps the pager, so its warning shows as the results strip. -->
                    <div
                      v-else-if="
                        !searchObj.loading &&
                        searchObj.data.functionError &&
                        !searchObj.data.queryResults?.hits?.length &&
                        searchObj.data.resultGrid.currentPage === 0
                      "
                      class="bg-card-glass-solid h-full"
                    >
                      <TracesNoEventsState
                        :function-error="searchObj.data.functionError"
                        :stream-doc-time-range="streamDocTimeRange"
                        :query-window-us="queryWindowUs"
                        data-test="traces-no-events-state"
                        @jump-to-stream-data="onJumpToTracesStreamData"
                      />
                    </div>
                    <div v-else data-test="logs-search-search-result" class="h-full!">
                      <SearchResult
                        ref="searchResultRef"
                        :pending="searchObj.loadingStream"
                        :show-error-only="showErrorOnly"
                        :ai-enabled="isAiEnabled"
                        :stream-doc-time-range="streamDocTimeRange"
                        :query-window-us="queryWindowUs"
                        :has-full-text-fields="streamHasFullTextFields"
                        @update:datetime="setHistogramDate"
                        @update:scroll="getMoreData"
                        @update:sort="runQueryOnSort"
                        @shareLink="(range: any) => copyTracesUrl(t, range)"
                        @metrics:editor-filter-set="onMetricsEditorFilterSet"
                        @metrics:editor-filter-run="onMetricsEditorFilterRun"
                        @run-query="searchData()"
                        @remove-filter="onRemoveTracesFilter"
                        @jump-to-stream-data="onJumpToTracesStreamData"
                        @error-only-toggled="onErrorOnlyToggled"
                        @send-to-ai-chat="sendToAiChat"
                        @open-mobile-fields="mobileFieldsOpen = true"
                        @add-trace-id="onSqlAddTraceId"
                        @run-sql="onSqlRewriteRun"
                        @open-group="onOpenGroup"
                        @update:scope="onScopeChange"
                        @update:groupBy="onGroupByChange"
                        @groups-fetching="groupsFetching = $event"
                        @drill-down-analyzing="drillDownAnalyzing = $event"
                        @drill-down-active="drillDownActive = $event"
                        :drill-down-pending="drillDownPending"
                        @metrics:show-spans="onDrillDownShowSpans"
                        @metrics:group-by="onDrillDownGroupBy"
                        @request:stream-change="onDrillDownStreamChange"
                      >
                        <template #ai-door>
                          <AiEntryButton v-bind="tracesErrorDoor" appearance="chip" />
                        </template>
                      </SearchResult>
                    </div>
                  </div>
                </template>
              </OSplitter>
            </div>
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
      anchor="#tracesThirdLevel"
      data-test="traces-mobile-fields-drawer"
    >
      <div class="flex h-full flex-col overflow-hidden pt-2.5">
        <StreamFieldPanel
          :capabilities="FIELD_PANEL_CAPABILITIES"
          :source="fieldSource"
          test-id-prefix="traces-page"
          data-test="traces-search-index-list-mobile"
          class="h-full"
        >
          <template v-if="assistantSet.has('stream')" #picker-after>
            <OTag
              variant="primary-soft"
              size="sm"
              :icon="assistantGlyph.assistant"
              :label="t('traces.assistantSet.label')"
              role="note"
              :aria-label="
                t('traces.assistantSet.name', {
                  field: t('traces.assistantSet.field.stream'),
                })
              "
              class="shrink-0"
              data-test="traces-assistant-set-stream"
            />
          </template>
          <template v-if="showAllFieldsNote" #before-list>
            <p
              class="px-page-edge text-text-secondary m-0 py-1 text-xs"
              data-test="traces-sql-all-fields-note"
            >
              {{ allFieldsNote }}
            </p>
          </template>
        </StreamFieldPanel>
      </div>
    </ODrawer>

    <ODialog
      v-model:open="streamChangeDialog.show"
      :title="t('traces.index.changeStreamTitle')"
      size="sm"
      :primary-button-label="t('traces.index.switchStream')"
      :secondary-button-label="t('traces.index.cancel')"
      @click:primary="applyStreamChange(streamChangeDialog.pendingStream, streamChangeDialog.run)"
      @click:secondary="streamChangeDialog.show = false"
    >
      <p>{{ t("traces.index.changeStreamMessage") }}</p>
    </ODialog>
    <div class="sr-only" aria-live="polite" aria-atomic="true" data-test="traces-row-nav-live">
      {{ tracesRowNavAnnouncement }}
    </div>
  </div>
</template>

<script lang="ts" setup>
// @ts-nocheck
import { unescapeSqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { buildFunctionArgs } from "@/utils/query/sqlCompletion";
import {
  h,
  ref,
  onDeactivated,
  onActivated,
  onUnmounted,
  onBeforeMount,
  nextTick,
  defineAsyncComponent,
  watch,
} from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import { tracesDoorBase, tracingQueryBuild } from "@/plugins/traces/tracesDoors";
import { isStreamPick } from "@/components/commandPalette/streamPick";
import {
  isNavigationFailure,
  NavigationFailureType,
  useRouter,
  type LocationQuery,
  type LocationQueryRaw,
} from "vue-router";
import {
  ASSISTANT_SET_QUERY_KEY,
  decodeAssistantSet,
  encodeAssistantSet,
  type AssistantSetField,
} from "@/composables/assistant/pure";
import OTag from "@/lib/core/Badge/OTag.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { HOME_RETURN_QUERY_KEY } from "@/composables/goto/homeReturn";
import { TRACES_DRILLDOWN_URL_KEYS } from "@/plugins/traces/metrics/tracesDrillDownState";

import useTraces from "@/composables/useTraces";
import { ranSearchEntry, useTracesHistoryRestore } from "@/composables/useTracesHistoryRestore";
import { contextRegistry, createTracesContextProvider } from "@/composables/contextProviders";

import TransformService from "@/services/jstransform";
import {
  b64EncodeUnicode,
  b64DecodeUnicode,
  getUUID,
  generateTraceContext,
} from "@/utils/zincutils";
import { b64DecodeUnicodeSafe } from "@/utils/formatters";
import { buildViewTracesFilter, normalizeViewTracesPayload } from "./viewTracesHandoff";
import {
  tracesEditorIsStaged,
  tracesQueryNotRun,
  tracesRunIsStaged,
  tracesSearchRunSignature,
} from "./tracesSearchBar.utils";
import { chartColor } from "@/utils/chartTheme";
import useHttpStreaming from "@/composables/useStreamingSearch";
import analytics from "@/services/product_analytics";
import searchService from "@/services/search";
import config from "@/aws-exports";
import { logsErrorMessage } from "@/utils/common";
import { rangesFromServerError } from "@/utils/query/sqlDiagnostics";
import useNotifications from "@/composables/useNotifications";
import { getConsumableRelativeTime } from "@/utils/date";
import { cloneDeep } from "lodash-es";
import { computed } from "vue";
import useStreams from "@/composables/useStreams";
import { resolveTracesFilter } from "@/utils/traces/resolveTracesFilter";
import { applyFilterTerm } from "@/utils/traces/filterUtils";
import {
  isRequiredCondition,
  mergeFilterTerm,
  removeRequiredCondition,
} from "@/utils/traces/filterUtils";
import {
  analyzeTracesSql,
  buildTracesSql,
  exactTraceId,
  filterHasSubquery,
  hasMultipleStatements,
  insertTraceIdColumn,
  isRowQuery,
  mergesAcrossPartitions,
  sqlPaging,
} from "@/utils/traces/tracesSql";
import { createStreamingHits } from "@/utils/traces/streamingHits";
import { withSqlTieBreaks } from "./tracesIndex.utils";
import { fieldsStoredInAll } from "@/utils/traces/tracesAllFields";
import { isUsablePickerValue } from "@/utils/dashboard/panelTimeUtils";
import TracesSqlAwaitingRun from "./components/TracesSqlAwaitingRun.vue";
import TracesSqlErrorState from "./components/TracesSqlErrorState.vue";
import TracesNoEventsState from "@/plugins/traces/TracesNoEventsState.vue";
import { isOutOfMemoryError, ONE_HOUR_US } from "@/utils/traces/tracesSqlErrors";
import {
  clampRelativePeriod,
  clampToMaxRange,
  collectRunMessages,
  emptyRunMessages,
  indexedTraceWindow,
  settleRunNotice,
  type TracesRunMessages,
} from "@/utils/traces/tracesRunNotice";
import {
  activeScopePredicate,
  isTracesScope,
  withScope,
  type TracesScope,
} from "@/utils/traces/tracesScope";
import { isTextType } from "@/utils/traces/tracesGroups";
import { isAuthoredStatement, streamTextTarget } from "@/utils/query/freeTextFilter";
import { showsColumn } from "./tracesUrlState";
import useTracesFieldSource, {
  buildTracesFieldList,
} from "@/components/common/fieldPanel/useTracesFieldSource";
import type { FieldPanelCapabilities } from "@/components/common/fieldPanel/fieldPanel.types";
import { useTracesTableColumns } from "./composables/useTracesTableColumns";
import { tracesRowNavAnnouncement } from "./composables/tracesRowNav";
import { resolveTraceSearchMode, type TraceSearchMode } from "@/ts/interfaces/traces/trace.types";
import { isRangeSelectionCurrent } from "@/plugins/traces/metrics/latencyHeatmap";
import { isLLMTrace } from "@/utils/llmUtils";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LogsDrillDownStreamSelect from "@/plugins/logs/LogsDrillDownStreamSelect.vue";
import DrilldownStreamRow from "@/plugins/logs/drilldown/DrilldownStreamRow.vue";
import type { PickerStream } from "@/composables/useStreamPickerOptions";
import { tracesPickerStreams } from "@/plugins/traces/tracesPickerStreams";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import TracesFirstDataPanel from "@/plugins/traces/TracesFirstDataPanel.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import FirstDataPanel from "@/components/ingestion/FirstDataPanel.vue";
import AnomalyOriginBanner from "@/components/alerts/AnomalyOriginBanner.vue";
import type { FirstEventResult } from "@/composables/firstEvent/useFirstEventWatch";
import TracesNoStreamState from "@/plugins/traces/TracesNoStreamState.vue";
import { saveTracesStream, restoreTracesStream } from "@/utils/streamPersist";
import { resolveTraceStream } from "@/utils/traces/streamSelection";
import { useCorrelationFilters } from "@/composables/useCorrelationDefaultSlug";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { recordPageLoad, recordPageRequest, type PageLoadReason } from "@/utils/pageCrossing";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { useRecentSearches } from "@/composables/queryHistory/useRecentSearches";
import {
  runResultFromError,
  toRunError,
  type RestoreTime,
} from "@/utils/queryHistory/recentSearches";
import { buildTracesRecord, tracesRestore } from "@/utils/queryHistory/traces";
import { isBareTracesQuery, tracesQueryKey } from "@/plugins/traces/tracesPageReturn";
import { openRecentOnItsPage, takeRecentLanding } from "@/utils/queryHistory/routes";
import { isLeavingRoute, trackPendingNavigation } from "@/utils/pendingNavigation";
import type { HistoryTime, QueryHistoryEntry } from "@/services/query_history";

interface TracesSavedView {
  version?: number;
  sqlMode?: boolean;
  scope?: TracesScope;
  groupBy?: string;
  stream: { label: string; value: string };
  editorValue: string;
  datetime: { type: string; relativeTimePeriod: string; startTime: number; endTime: number };
  searchMode: "spans" | "traces";
  sortBy: string;
  sortOrder: string;
  selectedFields?: string[];
}

defineOptions({ name: "AppTraces" });

const SearchBar = defineAsyncComponent(() => import("./SearchBar.vue"));
const StreamFieldPanel = defineAsyncComponent(
  () => import("@/components/common/fieldPanel/StreamFieldPanel.vue"),
);
const SearchResult = defineAsyncComponent(() => import("./SearchResult.vue"));
const importServiceGraph = () => import("./ServiceGraph.vue");
const ServiceGraphLoading = () =>
  h(
    "div",
    {
      class: "flex h-full items-center justify-center",
      "data-test": "traces-service-graph-loading",
    },
    h(OSpinner, { size: "lg" }),
  );
// One spinner covers the stream list and then the chunk, so no blank pane shows between them.
const ServiceGraph = defineAsyncComponent({
  loader: importServiceGraph,
  loadingComponent: ServiceGraphLoading,
  delay: 0,
});
const ServicesCatalog = defineAsyncComponent(() => import("./ServicesCatalog.vue"));

const FIELD_PANEL_CAPABILITIES: FieldPanelCapabilities = {
  streamPicker: "single",
  values: true,
  drag: false,
  actions: ["add-filter", "toggle-column"],
  footerToggles: [],
  highlightColumns: true,
};

const supportedTraceSearchMode = (value: unknown): TraceSearchMode =>
  resolveTraceSearchMode(value, config.isEnterprise === "true");

const store = useStore();
const { record: recordRecent } = useRecentSearches();
const activeTab = computed(() => {
  if (searchObj.meta.searchMode === "service-graph") return "service-graph";
  if (searchObj.meta.searchMode === "services-catalog") return "services-catalog";
  return "search";
});
const router = useRouter();
trackPendingNavigation(router);
const { t } = useI18nTyped();
// The filters an assistant link set; each leaves once the user changes that control.
const assistantSet = ref<Set<AssistantSetField>>(new Set());
const initialService = ref<string | null>(null);
// Bumped per URL read that names a service, so a kept-alive catalog re-applies a second link, even to the same name.
const serviceHandoff = ref(0);
// Bubbles Ask AI requests up to MainLayout, which opens the assistant.
const emit = defineEmits(["sendToAiChat"]);
const {
  searchObj,
  resetSearchObj,
  getUrlQueryParams,
  applyUrlListState,
  syncUrlViewState,
  copyTracesUrl,
  formatTracesMetaData,
  loadLocalLogFilterField,
  updatedLocalLogFilterField,
  loadTracesParser,
  tracesParser,
  sqlTexts,
  noteFilterText,
  clearSqlText,
  normalizeTracesView,
} = useTraces();

// Read with the link, since the page can write an empty query into the URL before the streams have loaded.
let unfilteredLinkStream: unknown = null;

const correlationFilters = useCorrelationFilters({
  orgId: () => store.state.selectedOrganization.identifier,
  streamType: () => "traces",
  streamName: () => searchObj.data.stream.selectedStream.value,
  streamSchemaFields: () => searchObj.data.stream.selectedStreamFields,
  getQuery: () => searchObj.data.editorValue,
  setQuery: (whereClause: string) => {
    searchObj.data.editorValue = whereClause;
  },
  querySource: () => searchObj.data.editorValue,
  // The viewer's own filter must not run under a link whose query is empty or unreadable.
  skipRestore: (stream: string) => stream === unfilteredLinkStream,
  keyScope: "traces_page",
});
correlationFilters.watchQuery();

const searchResultRef = ref<any>(null);
// Drill down's own queries are in flight; the run button offers Cancel for them.
const drillDownAnalyzing = ref(false);
// The Drill down tab is shown over the Spans or Traces search it analyses.
const drillDownActive = ref(false);
// Picked from a view without a search; the Spans dashboard opens it on mount.
const drillDownPending = ref(false);
watch(drillDownActive, (active) => {
  if (active) drillDownPending.value = false;
});
// SQL mode keeps the tab with an unavailable state, as Logs does; turning it off reopens Drill down.
const drillDownHeldBySql = ref(false);
const onSqlModeChange = (sql: boolean) => {
  if (sql && drillDownActive.value) {
    searchResultRef.value?.closeDrillDown?.();
    drillDownActive.value = false;
    drillDownHeldBySql.value = true;
    return;
  }
  if (!sql && drillDownHeldBySql.value) {
    drillDownHeldBySql.value = false;
    drillDownPending.value = true;
  }
};
watch(() => !!searchObj.meta.sqlMode, onSqlModeChange);
const drillDownPickerStreams = computed<PickerStream[]>(() =>
  tracesPickerStreams(searchObj.data.stream.streamLists),
);

// A loaded link's Drill down keys, kept until the dashboard mounts after the first search and restores them.
let drillDownFromUrl: Record<string, string> | null = null;
const holdDrillDownFromUrl = () => {
  const query = router.currentRoute.value.query;
  drillDownFromUrl = null;
  if (query.drilldown !== "true" || query.sql_mode === "true") return;
  drillDownFromUrl = {};
  for (const key of TRACES_DRILLDOWN_URL_KEYS) {
    const value = query[key];
    if (typeof value === "string") drillDownFromUrl[key] = value;
  }
};
watch(drillDownActive, (active) => {
  if (active) drillDownFromUrl = null;
});
// Leaving for a view without Drill down drops the link's request.
watch(
  () => searchObj.meta.searchMode,
  (mode) => {
    if (mode !== "spans" && mode !== "traces") drillDownFromUrl = null;
  },
);
// The dashboard owns the drilldown* keys; a URL written while it is closed must not carry stale ones.
const withoutClosedDrillDown = (query: LocationQuery): LocationQuery => {
  if (drillDownActive.value) return query;
  for (const key of TRACES_DRILLDOWN_URL_KEYS) delete query[key];
  if (drillDownFromUrl) Object.assign(query, drillDownFromUrl);
  return query;
};
// An unmounted Drill down never reports its analysis ending.
watch(searchResultRef, (instance) => {
  if (instance) return;
  drillDownAnalyzing.value = false;
  drillDownActive.value = false;
});
const searchBarRef = ref(null);
// Leaves SQL mode the way the toolbar switch does: the SQL is kept and the filter runs.
const turnOffSqlMode = () => searchBarRef.value?.setSqlMode?.(false);
const serviceGraphRef = ref<any>(null);
const servicesCatalogRef = ref<any>(null);
// The toolbar's one refresh button shows whichever of these two tabs is open.
const activeHealthView = computed(() =>
  activeTab.value === "service-graph"
    ? serviceGraphRef.value
    : activeTab.value === "services-catalog"
      ? servicesCatalogRef.value
      : null,
);
const splitterModel = ref(90);
const fieldValues = ref({});

const { isMobile, isTablet } = useBreakpoint();
// Below lg the toolbar wraps to a second row, so the pane needs that much more to leave the editor its line.
const queryPaneBase = computed(() => (isMobile.value ? 150 : isTablet.value ? 128 : 90));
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
// Pixels the filter builder has grown past one line; null while the text editor is shown.
const filterBuilderGrowth = ref<number | null>(null);
let autoSplitterHeight = 0;
// A dragged height that a wrapped toolbar outgrew, for the way back to a wider screen.
let outgrownHeight: number | null = null;
// The query pane grows with the builder and shrinks back, but never overrides a larger user-set height.
watch(
  [filterBuilderGrowth, queryPaneBase],
  ([growth, base], [, lastBase = base]) => {
    const target = base + (growth ?? 0);
    const height = splitterModel.value;
    if (base > lastBase && height > autoSplitterHeight && height < target) outgrownHeight = height;
    const widened = base < lastBase;
    // Dragged since, so that height is no longer the one to go back to.
    if (widened && height !== autoSplitterHeight) outgrownHeight = null;
    if (height < target || height <= Math.max(base, autoSplitterHeight)) {
      splitterModel.value = Math.max(target, (widened && outgrownHeight) || 0);
    }
    if (widened && !isTablet.value) outgrownHeight = null;
    autoSplitterHeight = target;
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
const { showErrorNotification } = useNotifications();
const fieldSource = useTracesFieldSource({
  onStreamChangeRequest: (name: string) => onSidebarStreamChange(name),
  onColumnsChange: async () => {
    await nextTick();
    rebuildColumns();
    const { resultGrid } = searchObj.meta;
    if (
      resultGrid.sortBy &&
      !showsColumn(resultGrid.sortBy, searchObj.data.stream.selectedFields)
    ) {
      Object.assign(resultGrid, { sortBy: "start_time", sortOrder: "desc" });
      // A trace lookup still in flight starts its own search, which reads this sort.
      if (searchResultRef.value && !traceLookup) runQueryOnSort();
    }
  },
  onGroupByChange: (field: string) => onGroupByChange(field),
});
// Only once the new stream's fields and query are final, or open fields fetch from a half-applied state.
const refreshOpenFieldValues = () => {
  openFieldsOwner = fieldsOwner;
  fieldSource.refreshOpenFieldValues();
};
// Open fields are never refetched by a run; each one whose counts predate it offers its own refresh.
watch(
  () => searchObj.loading,
  (loading, wasLoading) => {
    if (wasLoading && !loading) fieldSource.markStaleFields();
  },
  // The grouped run sets loading back within one tick, which a deferred watcher never sees.
  { flush: "sync" },
);
const { getStreams, getStream } = useStreams(t);
const chartRedrawTimeout = ref(null);
const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
// AI copilot context provider for traces page
const setupContextProvider = () => {
  const provider = createTracesContextProvider(searchObj, store);
  contextRegistry.register("traces", provider);
  contextRegistry.setActive("traces");
};

const cleanupContextProvider = () => {
  contextRegistry.unregister("traces");
  contextRegistry.setActive("");
};
const { buildColumns } = useTracesTableColumns();

let traceLookup: AbortController | null = null;
let currentSearchTraceId: string | null = null;
// Track the count query stream so it can be cancelled independently
let currentCountTraceId: string | null = null;
// Bumped when the page leaves, so a load still awaiting the parser or stream list drops its results.
let pageGeneration = 0;
let pageLoaded = false;
// A landing claimed by a load the page left mid-way, replayed by the next load.
let pendingLanding: { run: boolean } | null = null;
// Only a list this page loaded can prove the org empty; a pending or failed fetch keeps Run.
const streamListLoaded = ref(false);
const noStreamsInOrg = computed(
  () =>
    streamListLoaded.value &&
    !searchObj.loadingStream &&
    searchObj.data.stream.streamLists.length === 0,
);
// The view (stream, mode, query) whose results last landed; a failed re-run of the same view keeps them on screen.
let lastSettledViewKey = "";
// The page the rows on screen were read with; a failed refresh puts the pager back on it with them.
let shownPage = 0;
// The org and stream the rail's fields were read for; only a reload of the same stream may keep them.
let fieldsOwner = "";
// The owner the open fields' values were last read for; a load that lands another one refreshes them.
let openFieldsOwner = "";
let fieldsLoadSeq = 0;
// The parser only shapes the search's filter, so it loads alongside the stream list and the search waits for it.
let parserReady: Promise<unknown> = Promise.resolve();
// The processed WHERE clause from the last buildSearch() call — used for the count query
let builtWhereClause = "";
// Typed SQL may alias its stream, and the count's WHERE refers to that alias.
let builtFromClause = "";
// Paging must keep page 1's filter, so later editor edits never mix into it.
let submittedFilter = "";
// The typed SQL page 1 ran, sent as written; empty outside SQL mode.
let submittedSql = "";
// The Spans view scope condition page 1 ran with, so paging and the count keep it.
let submittedScope = "";
// Bumped per grouped run, so a Run with unchanged inputs still reloads the Groups table.
let groupsRunId = 0;
// A Run in the Traces view with a statement in the filter sends nothing and shows this instead.
const statementInTraces = ref(false);
// The filter held IN (SELECT ...) rather than a statement, which the card names.
const subqueryInTraces = ref(false);
// A link's page applies to the first search after it is read; any later Run starts at page 1.
let pendingUrlPage: number | null = null;
let stopUrlSync = syncUrlViewState();
// A page's stream can open with an empty batch, so only an actual write may end the replace phase.
const tracesRequestState: Record<
  string,
  { hasWritten: boolean; isPartial?: boolean; held?: any[]; messages: TracesRunMessages }
> = {};
const searchCancelled = ref(false);
// A groups run ends the page's own search at once; the Groups table still loads its rows.
const groupsFetching = ref(false);

const selectedStreamName = computed(() => searchObj.data.stream.selectedStream.value);

const isLLMSpanPresent = ref(false);

function getQueryTransform() {
  try {
    searchObj.data.stream.functions = [];
    TransformService.list(1, 100000, "name", false, "", store.state.selectedOrganization.identifier)
      .then((res) => {
        res.data.list.map((data: any) => {
          let itemObj = {
            name: data.name,
            args: buildFunctionArgs(data.num_args),
          };
          if (!data.stream_name) {
            searchObj.data.stream.functions.push(itemObj);
          }
        });
      })
      .catch((err) => console.log(err));

    return;
  } catch (e) {
    searchObj.loading = false;
    showErrorNotification(t("traces.index.errorGettingFunctions"));
  }
}

/** Loads the stream list and picks the stream; hands back the field load, which the search need not wait for. */
async function getStreamList(): Promise<{ fieldsReady: Promise<void> } | null> {
  const generation = pageGeneration;
  try {
    const res = await getStreams("traces", false);
    if (generation !== pageGeneration) return null;
    streamListLoaded.value = true;
    searchObj.data.streamResults = res;

    if (res.list.length > 0) {
      if (config.isCloud == "true") {
        getQueryTransform();
      }

      //extract stream data from response
      loadStreamLists();
    } else {
      searchObj.loading = false;
      searchObj.data.errorMsg = "";
      searchObj.data.stream.streamLists = [];
      searchObj.data.stream.selectedStream = { label: "", value: "" };
      searchObj.data.stream.selectedStreamFields = [];
      searchObj.data.queryResults = {};
      searchObj.data.sortedQueryResults = [];
      searchObj.data.histogram = {
        layout: {},
        data: [],
      };
    }
    // It needs only the stream name and may fill an empty editor, so it runs before the search, not after the fields.
    correlationFilters.restore();

    // Wrapped, because an async function returning a promise would wait for it.
    const fieldsReady = extractFields().then(() => {
      if (generation !== pageGeneration) return;
      if (fieldsOwner && fieldsOwner !== openFieldsOwner) refreshOpenFieldValues();
      // Restore filter chips from the editor value; the search itself is owned by loadPageData().
      if (searchObj.data.editorValue && searchObj.data.stream.selectedStreamFields.length)
        nextTick(() => {
          restoreFilters(searchObj.data.editorValue);
        });
    });
    return { fieldsReady };
  } catch (e: any) {
    if (generation !== pageGeneration) return null;
    searchObj.loadingStream = false;
    toast({
      variant: "error",
      message: t("traces.index.errorPullingIndex", { message: e?.message }),
    });
    return null;
  }
}

function loadStreamLists() {
  try {
    const queryParams = router.currentRoute.value.query;
    const previouslySelectedStream = searchObj.data.stream.selectedStream.value;
    const persistedStream = restoreTracesStream(store.state.selectedOrganization.identifier);
    const streams = searchObj.data.streamResults.list;
    searchObj.data.stream.streamLists = streams.map((item: any) => ({
      label: item.name,
      value: item.name,
    }));

    const selectedStream = resolveTraceStream(streams, [
      typeof queryParams.stream === "string" ? queryParams.stream : "",
      previouslySelectedStream,
      persistedStream,
    ]);

    if (selectedStream) {
      searchObj.data.stream.selectedStream = {
        label: selectedStream,
        value: selectedStream,
      };
    } else {
      searchObj.data.stream.selectedStream = { label: "", value: "" };
      searchObj.loading = false;
      searchObj.data.queryResults = {};
      searchObj.data.sortedQueryResults = [];
      searchObj.data.stream.selectedStreamFields = [];
      searchObj.data.histogram = {
        layout: {},
        data: [],
      };
    }
  } catch (e) {
    searchObj.loading = false;
    showErrorNotification(t("traces.index.errorLoadingStreams"));
  }
}

const getDefaultRequest = () => {
  return {
    query: {
      sql: `select min(${store.state.zoConfig.timestamp_column}) as zo_sql_timestamp, min(start_time/1000) as trace_start_time, max(end_time/1000) as trace_end_time, min(service_name) as service_name, min(operation_name) as operation_name, count(trace_id) as spans, SUM(CASE WHEN span_status='ERROR' THEN 1 ELSE 0 END) as errors, max(duration) as duration, trace_id [QUERY_FUNCTIONS] from "[INDEX_NAME]" [WHERE_CLAUSE] group by trace_id order by zo_sql_timestamp DESC`,
      start_time: (new Date().getTime() - 900000) * 1000,
      end_time: new Date().getTime() * 1000,
      from: 0,
      size: 0,
    },
    encoding: "base64",
  };
};

function resolveSearchWindow(reuseLastWindow: boolean) {
  const lastQuery = searchObj.data.queryPayload?.query;
  const datetime = searchObj.data.datetime;
  // An unsearched box or brush moves the picker with the editor, so a sort takes that window, never the old one.
  const pickerMoved =
    datetime.startTime !== lastQuery?.start_time || datetime.endTime !== lastQuery?.end_time;
  if (reuseLastWindow && !pickerMoved && lastQuery?.start_time && lastQuery?.end_time) {
    return { startTime: lastQuery.start_time, endTime: lastQuery.end_time };
  }
  if (datetime.type !== "relative") {
    clampAbsoluteWindow(datetime);
    return cloneDeep(datetime);
  }
  clampRelativeWindow(datetime);

  const timestamps: any = getConsumableRelativeTime(datetime.relativeTimePeriod);
  // The charts and side panels read datetime start/end, so they must match the window this request uses.
  if (
    timestamps?.startTime &&
    timestamps?.endTime &&
    timestamps.startTime != "Invalid Date" &&
    timestamps.endTime != "Invalid Date"
  ) {
    datetime.startTime = timestamps.startTime;
    datetime.endTime = timestamps.endTime;
  }
  return timestamps;
}

// The largest relative period that fits stays relative, so the next run and auto refresh move forward.
function clampRelativeWindow(datetime: any) {
  const period = clampRelativePeriod(
    datetime.relativeTimePeriod,
    datetime.queryRangeRestrictionInHour,
  );
  if (!period) return;
  datetime.relativeTimePeriod = period;
  noteRangeClamped({ ...datetime, type: "relative", relativeTimePeriod: period });
}

function clampAbsoluteWindow(datetime: any) {
  const window = clampToMaxRange(
    { startTime: Number(datetime.startTime), endTime: Number(datetime.endTime) },
    datetime.queryRangeRestrictionInHour,
  );
  if (!window.clamped) return;
  datetime.startTime = window.startTime;
  noteRangeClamped({ ...datetime, type: "absolute", startTime: window.startTime });
}

function noteRangeClamped(datetime: TracesSavedView["datetime"]) {
  void syncSavedViewDateTime(datetime);
  toast({
    variant: "warning",
    message: t("logs.searchBar.rangeExceedsLimit", {
      hours: searchObj.data.datetime.queryRangeRestrictionInHour,
    }),
  });
}

// A server limit tighter than the page knew narrows the run, so the picker, pager and charts follow it.
function followServerClamp(range: { start: number; end: number } | null, sent: any): boolean {
  if (!range || (range.start === sent.start_time && range.end === sent.end_time)) return false;
  const datetime = searchObj.data.datetime;
  datetime.type = "absolute";
  datetime.startTime = range.start;
  datetime.endTime = range.end;
  sent.start_time = range.start;
  sent.end_time = range.end;
  void syncSavedViewDateTime({ ...datetime });
  searchResultRef.value?.getDashboardData?.();
  return true;
}

// A query-only write lands on whichever route is current and supersedes a pending navigation.
const canWriteTracesUrl = () =>
  router.currentRoute.value.name === "traces" && !isLeavingRoute("traces");

// The last search that ran and the history entry it wrote; typing and tab switches write over that entry.
let ranQuery: LocationQueryRaw | null = null;
let ranPosition: unknown = null;
let runWrite: Promise<void> = Promise.resolve();

// Back must return to the search before this one, so its entry gets that search back before the new step.
async function writeRunToUrl(query: LocationQueryRaw) {
  const history = router.options.history;
  const ran = ranPosition === history.state.position ? ranQuery : null;
  const ranEntry = ran && ranSearchEntry(router.currentRoute.value.query, ran);
  let failure: Awaited<ReturnType<typeof router.push>>;
  if (replaceNextUrlWrite) {
    failure = await router.replace({ query });
  } else if (ran && ranEntry) {
    // Written to the history alone: a route change would move the page to the old search's tab.
    history.replace(router.resolve({ query: ranEntry }).fullPath);
    // The route already holds the typed text, so without force this step counts as a duplicate.
    failure = await router.push({ query, force: true, replace: !ranSearchEntry(query, ran) });
  } else {
    failure = await router.push({ query });
  }
  // A newer navigation took this step over, so the entry still holds the search before it.
  if (isNavigationFailure(failure, NavigationFailureType.cancelled)) return;
  ranQuery = query;
  ranPosition = history.state.position;
}

function buildSearch(
  reuseLastWindow = false,
  resolvedWindow?: { startTime: number; endTime: number },
) {
  try {
    let query = searchObj.data.editorValue.trim();
    var req = getDefaultRequest();
    req.query.from = searchObj.data.resultGrid.currentPage * searchObj.meta.resultGrid.rowsPerPage;
    req.query.size = parseInt(searchObj.meta.resultGrid.rowsPerPage, 10);

    const timestamps: any = resolvedWindow ?? resolveSearchWindow(reuseLastWindow);

    req.query.start_time = timestamps.startTime;
    req.query.end_time = timestamps.endTime;

    // The whole query IS the where clause. Do not split on "|": the legacy
    // "function | where" syntax is gone, and the split is quote-unaware, so a pipe
    // inside a term such as match_all('text | error') would push half the term into
    // the [QUERY_FUNCTIONS] slot before FROM and leave a broken where clause.
    const queryFunctions = "";
    let whereClause = query.trim();

    if (searchObj.meta.sqlMode) {
      // Typed SQL is sent as written, so the count reads its WHERE as typed.
      const typed = analyzeTracesSql(query, tracesParser.value);
      builtWhereClause = typed.where;
      builtFromClause = typed.fromClause;
      req.query.sql = req.query.sql.replace(
        "[WHERE_CLAUSE]",
        builtWhereClause ? " WHERE " + builtWhereClause : "",
      );
    } else if (whereClause.trim() != "") {
      whereClause = resolveTracesFilter(
        whereClause,
        tracesParser.value,
        searchObj.data.stream.selectedStream.value,
      );

      whereClause = whereClause
        .replace(/=(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " =")
        .replace(/>(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " >")
        .replace(/<(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " <");

      whereClause = whereClause
        .replace(/!=(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " !=")
        .replace(/! =(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " !=")
        .replace(/< =(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " <=")
        .replace(/> =(?=(?:[^"']*"[^"']*"')*[^"']*$)/g, " >=");

      builtWhereClause = whereClause;
      builtFromClause = "";
      req.query.sql = req.query.sql.replace(
        "[WHERE_CLAUSE]",
        whereClause ? " WHERE " + whereClause : "",
      );
    } else {
      builtWhereClause = "";
      builtFromClause = "";
      req.query.sql = req.query.sql.replace("[WHERE_CLAUSE]", "");
    }

    req.query.sql = req.query.sql.replace("[QUERY_FUNCTIONS]", queryFunctions);

    req.query.sql = req.query.sql.replace(
      "[INDEX_NAME]",
      searchObj.data.stream.selectedStream.value,
    );

    req.query.sql = b64EncodeUnicode(req.query.sql);

    const queryParams = { ...getUrlQueryParams(), ...carriedQuery() };

    if (canWriteTracesUrl()) runWrite = writeRunToUrl(queryParams).catch(() => {});
    return req;
  } catch (e) {
    console.error("Error while constructing the search query", e);
    searchObj.loading = false;
    showErrorNotification(t("traces.index.errorConstructingQuery"));
  }
}

// The stream and view a count was taken over; a run over another dataset must not keep it.
let countedDataset = "";

// A re-run keeps the last error count and pager on screen until its own count lands.
function dropKeptCount(results: any) {
  results.countPending = false;
  if (searchObj.data.queryResults !== results) return;
  results.errorCount = undefined;
  searchObj.meta.resultGrid.showPagination = false;
}

// A relative pick is one range however far the clock moved, so a plain refresh stays the same view.
function rangeKeyOf(): string {
  const dt = searchObj.data.datetime;
  return dt.type === "relative" ? dt.relativeTimePeriod : `${dt.startTime}-${dt.endTime}`;
}

// Everything the count query reads, so a failed count only ever keeps the total of the same query.
function countKeyOf(): string {
  return [
    selectedStreamName.value,
    searchObj.meta.searchMode,
    builtFromClause,
    builtWhereClause,
    submittedScope,
    rangeKeyOf(),
  ].join("\u0000");
}

// Only a count that arrived, or one kept from it, carries over; a placeholder total is not a count.
function keptTotalOf(results: any): number | undefined {
  if (!results) return undefined;
  return results.countLanded ? results.total : (results.lastTotal ?? undefined);
}

// A failed count keeps the last count of this query, never the page size; only a kept count is a failed refresh.
function keepLastCount(results: any): boolean {
  if (results.lastTotal == null) {
    results.countFailed = true;
    return false;
  }
  searchObj.meta.refreshFailedAt = Date.now();
  results.total = results.lastTotal;
  searchObj.meta.resultGrid.showPagination = results.lastTotal > 0;
  return true;
}

// Empty SQL waits for typing; a statement in the Traces view filter gets its card instead.
function runBlocked(): boolean {
  const text = String(searchObj.data.editorValue ?? "");
  const inTraces = searchObj.meta.searchMode === "traces";
  const statement = inTraces && isAuthoredStatement(text);
  subqueryInTraces.value = inTraces && !statement && filterHasSubquery(text, tracesParser.value);
  statementInTraces.value = statement || subqueryInTraces.value;
  if (statementInTraces.value) {
    searchObj.data.errorMsg = "";
    return true;
  }
  if (sqlHasSecondStatement()) {
    searchObj.data.errorMsg = t("traces.sqlMode.oneStatement");
    searchObj.data.errorDetail = "";
    searchObj.data.errorCode = 0;
    return true;
  }
  return !!searchObj.meta.sqlMode && !String(searchObj.data.editorValue ?? "").trim();
}

// The server runs only the last statement while the page reads the first, so neither result is right.
function sqlHasSecondStatement(): boolean {
  return (
    !!searchObj.meta.sqlMode && hasMultipleStatements(String(searchObj.data.editorValue ?? ""))
  );
}

// A query that groups or limits rows has no WHERE count; its rows are the count.
function settleSqlRowCount() {
  const results = searchObj.data.queryResults;
  results.total = results.hits?.length ?? 0;
  results.errorCount = undefined;
  results.countPending = false;
  searchObj.meta.resultGrid.showPagination = false;
}

function refreshResultCount() {
  if (
    submittedSql &&
    searchObj.meta.searchMode === "spans" &&
    !isRowQuery(analyzeTracesSql(submittedSql, tracesParser.value))
  ) {
    settleSqlRowCount();
  } else {
    fetchTracesCount();
  }
}

function fetchTracesCount() {
  const queryReq = searchObj.data.queryPayload;
  const results = searchObj.data.queryResults;
  if (!queryReq || !selectedStreamName.value) {
    dropKeptCount(results);
    return;
  }

  const streamName = selectedStreamName.value;
  const scopedWhere = withScope(builtWhereClause, submittedScope);
  const whereClause = scopedWhere ? ` WHERE ${scopedWhere}` : "";
  const fromClause = builtFromClause || `"${streamName}"`;
  const isSpansMode = searchObj.meta.searchMode === "spans";

  const countSql = isSpansMode
    ? `select count(*) as span_count, count(*) FILTER (WHERE span_status = 'ERROR') as error_count FROM ${fromClause}${whereClause}`
    : `select approx_distinct(trace_id) as trace_count, (approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR')) as error_count FROM ${fromClause}${whereClause}`;

  if (currentCountTraceId) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: currentCountTraceId,
      org_id: searchObj.organizationIdentifier,
    });
  }
  const countTraceId = generateTraceContext().traceId;
  currentCountTraceId = countTraceId;
  // A newer search replaces queryResults, so a late count must not land on it.
  let landed = false;
  const settle = () => {
    if (currentCountTraceId === countTraceId) currentCountTraceId = null;
    if (landed) results.countPending = false;
    else dropKeptCount(results);
  };
  // A count that already landed stands; a failure after it must not replace it.
  const fail = () => {
    const current =
      !landed && searchObj.data.queryResults === results && currentCountTraceId === countTraceId;
    if (current && keepLastCount(results)) landed = true;
    settle();
  };

  fetchQueryDataWithHttpStream(
    {
      queryReq: {
        query: {
          sql: b64EncodeUnicode(countSql),
          start_time: queryReq.query.start_time,
          end_time: queryReq.query.end_time,
          from: 0,
          size: 1,
        },
        encoding: "base64",
      },
      type: "search",
      pageType: "traces",
      searchType: "ui",
      traceId: countTraceId,
      org_id: searchObj.organizationIdentifier,
    },
    {
      data: (_payload: any, response: any) => {
        if (searchObj.data.queryResults !== results) return;
        const hits: any[] = response.content?.results?.hits || [];
        if (hits.length > 0) {
          const count = isSpansMode ? (hits[0]?.span_count ?? 0) : (hits[0]?.trace_count ?? 0);
          results.total = count;
          results.errorCount = hits[0]?.error_count ?? 0;
          searchObj.meta.resultGrid.showPagination = count > 0;
          results.countLanded = true;
          landed = true;
        }
      },
      error: (_payload: any, err: any) => {
        console.warn("Failed to fetch traces count", err);
        fail();
      },
      // A count query always answers one row, so a completed count without one failed inside the query.
      complete: (_payload: any) => {
        if (landed) settle();
        else fail();
      },
      reset: (_payload: any) => {},
    },
  );
}

const updateFieldValues = (data) => {
  const excludedFields = [store.state.zoConfig.timestamp_column, "_start_time_ns", "_end_time_ns"];
  data.forEach((item) => {
    // Create set for each field values and add values to corresponding set
    Object.keys(item).forEach((key) => {
      if (excludedFields.includes(key)) {
        return;
      }

      if (fieldValues.value[key] == undefined) {
        fieldValues.value[key] = new Set();
      }

      if (!fieldValues.value[key].has(item[key])) {
        fieldValues.value[key].add(item[key]);
      }
    });
  });
};

/** What a result set shows: a re-run with the same key is a refresh of the same view. */
function resultsViewKey() {
  return [
    searchObj.data.stream.selectedStream.value,
    searchObj.meta.searchMode,
    String(searchObj.data.editorValue ?? "").trim(),
    searchObj.meta.scope,
    searchObj.meta.groupBy,
    // Rows read in another order are another view, so a failed re-sort never shows them under the new order.
    searchObj.meta.resultGrid.sortBy,
    searchObj.meta.resultGrid.sortOrder,
    // Rows of another range are not a refresh, so a failure there shows its error, never them.
    rangeKeyOf(),
  ].join("\u0000");
}

// The whole editor value is the where clause; a "|" split is quote-unaware and would cut match_all('a | b').
function buildEditorFilter() {
  return resolveTracesFilter(
    searchObj.data.editorValue,
    tracesParser.value,
    searchObj.data.stream.selectedStream.value,
  );
}

// Every new search and sort (stream, mode, editor) rebuilds its filter in getQueryData, so the selection is checked there.
const dropStaleSelection = () => {
  const filters = searchObj.meta.metricsRangeFilters;
  let dropped = false;
  for (const [id, entry] of filters) {
    const current = isRangeSelectionCurrent(entry, {
      startTime: searchObj.data.datetime.startTime,
      endTime: searchObj.data.datetime.endTime,
      stream: searchObj.data.stream.selectedStream.value,
      searchMode: searchObj.meta.searchMode,
      editorText: searchObj.data.editorValue,
    });
    if (current) continue;
    filters.delete(id);
    dropped = true;
  }
  if (dropped) searchResultRef.value?.metricsDashboardRef?.clearOriginalTimeRange?.();
};

async function lookupTraceWindow(
  id: string,
  stream: string,
  hint: number,
  controller: AbortController,
) {
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await Promise.race([
      searchService.get_trace_time_ranges({
        org_identifier: searchObj.organizationIdentifier,
        trace_ids: [id],
        streams: [stream],
        hint_ts: hint,
        signal,
      }),
      new Promise<undefined>((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      ),
    ]);
    return indexedTraceWindow(response?.data, stream, id);
  } catch (error) {
    if (!signal.aborted) console.warn("Trace time lookup failed", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function applyTraceWindow(range: { startTime: number; endTime: number }) {
  const datetime = searchObj.data.datetime;
  const next = clampToMaxRange(range, datetime.queryRangeRestrictionInHour);
  if (
    datetime.type === "absolute" &&
    datetime.startTime === next.startTime &&
    datetime.endTime === next.endTime
  )
    return;
  datetime.type = "absolute";
  datetime.startTime = next.startTime;
  datetime.endTime = next.endTime;
  if (next.clamped) {
    noteRangeClamped({ ...datetime });
  } else {
    void syncSavedViewDateTime({ ...datetime });
    toast({ variant: "info", message: t("traces.timeRangeUpdated") });
  }
}

async function getQueryData(
  isPagination: boolean = false,
  isSort: boolean = false,
  recordRun: boolean = false,
  lookupId?: string | null,
  manual: boolean = false,
) {
  let boundTraceId: string | null = null;
  try {
    if (traceLookup || lookupId) cancelMainSearch();
    if (searchObj.data.stream.selectedStream.value == "") {
      return false;
    }
    // This run answers for the time range as it is now, so a search still waiting on it would only repeat this one.
    if (!isPagination) searchBarRef.value?.cancelPendingDateRun?.();
    if (!isPagination && runBlocked()) {
      // A blocked run answers with its reason, so the Run button no longer waits on it.
      cancelMainSearch();
      // No results mount for a blocked run, so a pending Drill down would open on a later, unrelated one.
      drillDownPending.value = false;
      searchObj.data.appliedEditorValue = String(searchObj.data.editorValue ?? "");
      searchObj.meta.lastRunSignature = tracesSearchRunSignature(searchObj);
      sqlRanView.value = sqlHasSecondStatement() ? searchObj.meta.searchMode : null;
      return false;
    }
    let resolvedWindow;
    if (lookupId) {
      const controller = new AbortController();
      traceLookup = controller;
      searchObj.loading = true;
      searchCancelled.value = false;
      const stream = searchObj.data.stream.selectedStream.value;
      const org = searchObj.organizationIdentifier;
      const original = resolveSearchWindow(false);
      const signature = resultsViewKey();
      const hint = Math.floor(original.startTime + (original.endTime - original.startTime) / 2);
      const range = await lookupTraceWindow(lookupId, stream, hint, controller);
      if (traceLookup !== controller) return;
      traceLookup = null;
      if (
        !canWriteTracesUrl() ||
        org !== store.state.selectedOrganization.identifier ||
        org !== searchObj.organizationIdentifier ||
        signature !== resultsViewKey() ||
        searchObj.meta.sqlMode
      ) {
        searchObj.loading = false;
        return;
      }
      if (range) applyTraceWindow(range);
      resolvedWindow = range ? searchObj.data.datetime : original;
    }
    if (!isPagination) resetTraceRowSelection();
    searchObj.data.errorMsg = "";
    searchObj.data.errorDetail = "";
    searchObj.data.functionError = "";
    searchObj.data.sqlSyntaxErrorRanges = [];

    let dispatchViewKey = resultsViewKey();
    let keptResults: any = null;
    let keptPayload: any = null;
    searchObj.searchApplied = true;
    searchObj.loading = true;

    if (!isPagination) {
      searchCancelled.value = false;
      searchObj.data.sortedQueryResults = [];
      searchObj.data.histogram = {
        layout: {},
        data: [],
      };
    }

    let queryReq;

    if (!isPagination) {
      submittedSql = searchObj.meta.sqlMode ? String(searchObj.data.editorValue ?? "").trim() : "";
      submittedScope = activeScopePredicate(searchObj);
      queryReq = buildSearch(isSort, resolvedWindow);
      if (queryReq == null) return false;
      // A range clamp moves the window, so the run settles as the view it actually read.
      dispatchViewKey = resultsViewKey();
      // A re-run of the same view that fails keeps these rows under the failed-refresh notice, never a blank page.
      if (dispatchViewKey === lastSettledViewKey && searchObj.data.queryResults?.hits?.length) {
        keptResults = searchObj.data.queryResults;
        keptPayload = searchObj.data.queryPayload;
      }
      searchObj.data.queryPayload = queryReq;
      const dataset = `${selectedStreamName.value}|${searchObj.meta.searchMode}`;
      const sameDataset = dataset === countedDataset;
      countedDataset = dataset;
      if (!sameDataset) searchObj.meta.resultGrid.showPagination = false;
      const previous = searchObj.data.queryResults;
      const countKey = countKeyOf();
      // Reset hits for a fresh search
      searchObj.data.queryResults = {
        hits: [],
        total: null,
        countPending: true,
        errorCount: sameDataset ? previous?.errorCount : undefined,
        countKey,
        lastTotal: previous?.countKey === countKey ? keptTotalOf(previous) : undefined,
        from: 0,
        size: queryReq.query.size,
        took: 0,
        sql: submittedSql || null,
      };
    } else {
      queryReq = searchObj.data.queryPayload;
    }

    if (queryReq == null) {
      return false;
    }

    searchObj.data.errorCode = 0;
    queryReq.query.from =
      searchObj.data.resultGrid.currentPage * searchObj.meta.resultGrid.rowsPerPage;

    queryReq.query.size = searchObj.meta.resultGrid.rowsPerPage;
    const requestPage = searchObj.data.resultGrid.currentPage;
    const keptPage = shownPage;

    // A search or sort reads the editor and the resolved window; a page fetch keeps page 1's, so its selection still holds.
    if (!isPagination) {
      submittedFilter = buildEditorFilter();
      searchObj.data.appliedEditorValue = String(searchObj.data.editorValue ?? "");
      // A run is the point after which a pre-fill counts as the user's SQL.
      if (submittedSql) sqlTexts.prefill = null;
      else noteFilterText(searchObj.data.appliedEditorValue, true);
      sqlRanView.value = searchObj.meta.sqlMode ? searchObj.meta.searchMode : null;
      dropStaleSelection();
      searchObj.meta.lastRunSignature = tracesSearchRunSignature(searchObj);
      fieldSource.noteRun({ manual });
    }
    let sqlPaged = false;
    if (submittedSql && searchObj.meta.searchMode === "spans") {
      const paging = sqlPaging(
        analyzeTracesSql(submittedSql, tracesParser.value),
        searchObj.meta.resultGrid.rowsPerPage,
        searchObj.data.resultGrid.currentPage,
      );
      queryReq.query.from = paging.from;
      queryReq.query.size = paging.size;
      sqlPaged = paging.paged;
    }
    const combinedFilter = submittedFilter;
    const historyRun = recordRun && !isPagination ? tracesHistoryRun(queryReq) : null;

    // The results can mount before their async chunk resolves, so the method may not exist yet.
    if (!isPagination && !isSort) searchResultRef.value?.getDashboardData?.();

    // Cancel any in-flight stream before starting a new one
    if (currentSearchTraceId) {
      if (tracesRequestState[currentSearchTraceId]) delete tracesRequestState[currentSearchTraceId];

      cancelStreamQueryBasedOnRequestId({
        trace_id: currentSearchTraceId,
        org_id: searchObj.organizationIdentifier,
      });
      currentSearchTraceId = null;
    }

    if (!isPagination) searchObj.data.groupsRequest = null;
    if (!isPagination && isGroupsRun()) {
      searchObj.data.groupsRequest = {
        stream: selectedStreamName.value,
        key: searchObj.meta.groupBy,
        textKey: isTextType(
          searchObj.data.stream.selectedStreamFields.find(
            (f: any) => f.name === searchObj.meta.groupBy,
          )?.dataType,
        ),
        filter: combinedFilter,
        scope: submittedScope,
        startTime: queryReq.query.start_time,
        endTime: queryReq.query.end_time,
        runId: ++groupsRunId,
      };
      // Loading flips back in this tick, so the results' watcher never dates this run or clears its notice.
      searchObj.meta.lastRunAt = Date.now();
      if (!searchObj.meta.chartRefreshFailed) searchObj.meta.refreshFailedAt = null;
      fieldSource.landRun();
      searchObj.loading = false;
      // The Groups table loads its own rows; the count chips above it still come from the count.
      refreshResultCount();
      return;
    }

    // Generate a unique ID for this search request
    const searchTraceId = getUUID().replace(/-/g, "");
    currentSearchTraceId = searchTraceId;
    tracesRequestState[searchTraceId] = { hasWritten: false, messages: emptyRunMessages() };
    if (isPagination) {
      recordPageRequest(
        searchObj.meta.resultGrid.navigation,
        searchObj.data.resultGrid,
        searchTraceId,
      );
      boundTraceId = searchTraceId;
    }

    const isSpansMode = searchObj.meta.searchMode === "spans";
    const sortCol = searchObj.meta.resultGrid.sortBy || "start_time";
    const sortOrd = (searchObj.meta.resultGrid.sortOrder || "desc").toUpperCase();
    const schemaFieldNames = searchObj.data.stream.selectedStreamFields.map((f: any) => f.name);
    const validSortCol = (() => {
      if (schemaFieldNames.length === 0) return sortCol;
      return sortCol === "start_time" || schemaFieldNames.includes(sortCol)
        ? sortCol
        : "start_time";
    })();

    // Spans are physically stored sorted by the timestamp column, and the
    // backend has a dedicated optimizer for timestamp-sorted segments. A span's
    // `start_time` is monotonically equivalent to the timestamp column, so
    // ordering by the timestamp column yields the same visible order while
    // avoiding the costly full re-sort that `ORDER BY start_time` forces.
    const orderByCol =
      validSortCol === "start_time" ? store.state.zoConfig.timestamp_column : validSortCol;
    // Pages are separate queries, so equal sort values need a stable order;
    // the time sort stays single-key to keep the backend's time-ordered scan.
    const tieBreaks =
      orderByCol === store.state.zoConfig.timestamp_column
        ? ""
        : ["trace_id", "span_id"]
            .filter(
              (col) =>
                col !== orderByCol &&
                (schemaFieldNames.length === 0 || schemaFieldNames.includes(col)),
            )
            .map((col) => `, ${col} ASC`)
            .join("");

    const spansQueryReq = (() => {
      if (!isSpansMode) return null;
      const spansFilter = withScope(combinedFilter, submittedScope);
      const whereClause = spansFilter ? ` WHERE ${spansFilter}` : "";
      const typedSql = sqlPaged
        ? withSqlTieBreaks(
            submittedSql,
            tracesParser.value,
            schemaFieldNames,
            store.state.zoConfig.timestamp_column,
          )
        : submittedSql;
      const spansSql =
        typedSql ||
        `SELECT * FROM "${selectedStreamName.value}"${whereClause} ORDER BY ${orderByCol} ${sortOrd}${tieBreaks}`;
      return {
        query: {
          sql: b64EncodeUnicode(spansSql),
          from: queryReq.query.from,
          size: queryReq.query.size,
          start_time: queryReq.query.start_time,
          end_time: queryReq.query.end_time,
        },
        encoding: "base64",
      };
    })();

    if (validSortCol !== sortCol) {
      searchObj.meta.resultGrid.sortBy = "start_time";
    }

    // Groups can cross time partitions, so an aggregate's early batches are not its answer yet.
    const holdRows =
      isSpansMode &&
      !!submittedSql &&
      mergesAcrossPartitions(analyzeTracesSql(submittedSql, tracesParser.value));
    if (holdRows) tracesRequestState[searchTraceId].held = [];
    const hitsStep = createStreamingHits();

    const showHits = (
      rawHits: any[],
      requestState: { hasWritten: boolean; isPartial?: boolean },
    ) => {
      const isFirstWrite = !requestState.hasWritten;

      const formattedHits =
        searchObj.meta.searchMode === "traces" ? formatTracesMetaData(rawHits) : rawHits;

      isLLMSpanPresent.value =
        (isFirstWrite ? false : isLLMSpanPresent.value) ||
        formattedHits.some((hit: any) => isLLMTrace(hit));

      if (isFirstWrite) {
        searchObj.data.queryResults.hits = formattedHits;
      } else {
        searchObj.data.queryResults.hits = [...searchObj.data.queryResults.hits, ...formattedHits];
      }
      requestState.hasWritten = true;
      shownPage = requestPage;
      searchObj.data.queryResults.from = queryReq.query.from;

      updateFieldValues(rawHits);

      // load the field stored in localstorage and rebuild the columns
      if (searchObj.meta.searchMode === "spans" || searchObj.meta.searchMode === "traces") {
        loadLocalLogFilterField(searchObj.meta.searchMode);
        rebuildColumns();
      }
    };

    fetchQueryDataWithHttpStream(
      {
        queryReq: isSpansMode
          ? spansQueryReq
          : {
              stream_name: selectedStreamName.value,
              filter: combinedFilter || "",
              start_time: queryReq.query.start_time,
              end_time: queryReq.query.end_time,
              from: queryReq.query.from,
              size: queryReq.query.size,
              sort_by: searchObj.meta.resultGrid.sortBy || "start_time",
              sort_order: searchObj.meta.resultGrid.sortOrder || "desc",
            },
        type: isSpansMode ? "search" : "traces",
        ...(isSpansMode ? { pageType: "traces", searchType: "ui" } : {}),
        traceId: searchTraceId,
        org_id: searchObj.organizationIdentifier,
      },
      {
        data: (_payload: any, response: any) => {
          if (
            response.type === "search_response_metadata" ||
            response.type === "search_response_hits"
          ) {
            // A missing entry means a newer request owns the grid now.
            const requestState = tracesRequestState[searchTraceId];
            if (!requestState) return;

            if (response.content?.results?.is_partial === true) requestState.isPartial = true;
            // A failed query answers with no hits, so its messages are read before the empty return.
            collectRunMessages(requestState.messages, response.content?.results ?? {});

            const rawHits: any[] = response.content?.results?.hits || [];
            const step = hitsStep(response);
            if (rawHits.length === 0) return;

            if (requestState.held) {
              if (step === "replace") requestState.held = [...rawHits];
              else requestState.held.push(...rawHits);
              return;
            }
            // A streaming aggregate's new partition is the whole answer so far.
            if (step === "replace") requestState.hasWritten = false;
            showHits(rawHits, requestState);
          }
        },
        error: (_payload: any, err: any) => {
          // Mirrors the `data` handler's guard: a missing entry means a newer
          // search already superseded this one, so a late error for the
          // cancelled request must not clobber the errorMsg a subsequent,
          // successful search just cleared (o2-enterprise#2643).
          if (!tracesRequestState[searchTraceId]) return;

          if (keptResults) {
            searchObj.data.queryResults = keptResults;
            // Next pages the window these rows came from, not the one that failed.
            searchObj.data.queryPayload = keptPayload;
            searchObj.data.resultGrid.currentPage = keptPage;
            shownPage = keptPage;
            searchObj.meta.refreshFailedAt = Date.now();
          }
          searchObj.loading = false;
          // Restored rows keep the error count and pager they were read with.
          if (keptResults) keptResults.countPending = false;
          else if (!isPagination) dropKeptCount(searchObj.data.queryResults);
          if (isPagination) noteTracesPageLoad(searchTraceId, "error");

          const errData = err?.content || err;
          const { message, trace_id, code, error_detail, suggestions } = errData ?? {};
          if (historyRun) {
            const result = runResultFromError(
              toRunError({ code, status: errData?.status, message }),
            );
            if (result) recordRecent(buildTracesRecord({ ...historyRun, result }));
          }
          if (keptResults) {
            currentSearchTraceId = null;
            delete tracesRequestState[searchTraceId];
            return;
          }

          let errorMsg = message || err?.message || t("traces.index.errorProcessingRequest");
          if (code) {
            searchObj.data.errorCode = code;
            const customMessage = logsErrorMessage(code);
            // SQL-mode fix cards and the memory card read the server's own message.
            const outOfMemory = isOutOfMemoryError(code, `${message ?? ""} ${error_detail ?? ""}`);
            if (customMessage && !searchObj.meta.sqlMode && !outOfMemory)
              errorMsg = t(customMessage);
          }
          sqlErrorSuggestions.value = Array.isArray(suggestions) ? suggestions : [];
          if (trace_id) {
            // Markup + an English "TraceID:" label on purpose: useQueryError reads
            // the id back out of this string with /TraceID:\s*([a-f0-9A-F-]+)/i, so a
            // translated label would stop QueryErrorState from finding the trace id.
            errorMsg += raw(` <br><span class='text-base font-medium'>TraceID: ${trace_id}</span>`);
          }
          searchObj.data.errorMsg = errorMsg;
          searchObj.data.errorDetail = error_detail || "";

          // Locate the offending token in the query and squiggle it in the
          // editor (shares the central engine + externalErrors ref with Logs).
          rangesFromServerError({
            code,
            message,
            errorDetail: error_detail,
            sqlMode: searchObj.meta.sqlMode,
            query: searchObj.data.editorValue,
            streamName: searchObj.data.stream.selectedStream?.value,
          }).then((ranges) => {
            searchObj.data.sqlSyntaxErrorRanges = ranges;
          });

          currentSearchTraceId = null;
          // Logs keeps the last rows under an error banner, so a failed page must not blank here.
          delete tracesRequestState[searchTraceId];
        },
        complete: (_payload: any) => {
          const settled = tracesRequestState[searchTraceId];
          if (settled?.held?.length) showHits(settled.held, settled);
          if (settled) settleTracesRun(settled.messages, settled.hasWritten);
          if (
            settled &&
            !isPagination &&
            followServerClamp(settled.messages.clampRange, queryReq.query)
          )
            dispatchViewKey = resultsViewKey();
          if (historyRun && tracesRequestState[searchTraceId]) {
            const state = tracesRequestState[searchTraceId];
            // A partial answer is not proof that nothing matched.
            const noResults = state.hasWritten === false && state.isPartial !== true;
            recordRecent(
              buildTracesRecord({
                ...historyRun,
                result: { status: "ok", noResults },
              }),
            );
          }
          // Only a run that did not fail clears the notice and becomes the view a later failure may keep.
          if (!isPagination && tracesRequestState[searchTraceId]) {
            if (!searchObj.meta.chartRefreshFailed) searchObj.meta.refreshFailedAt = null;
            lastSettledViewKey = dispatchViewKey;
            // A run that ran out of memory with no rows completes with only an error.
            if (!searchObj.data.errorMsg) fieldSource.landRun();
          }
          searchObj.loading = false;
          currentSearchTraceId = null;
          // An exhausted page must not leave the previous page under the new page number.
          if (tracesRequestState[searchTraceId]?.hasWritten === false) {
            searchObj.data.queryResults.hits = [];
            isLLMSpanPresent.value = false;
          }
          delete tracesRequestState[searchTraceId];
          if (isPagination) noteTracesPageLoad(searchTraceId, "done");
          if (!isPagination) {
            analytics.track("traces_search_completed", {
              hits: searchObj.data.queryResults?.hits?.length ?? 0,
            });
            refreshResultCount();
          }
          correlationFilters.save().catch((e) => console.error("[correlation:save] error:", e));
        },
        reset: (_payload: any) => {
          searchObj.data.queryResults = {};
          searchObj.data.sortedQueryResults = [];
        },
      },
    );
  } catch (e: any) {
    console.error("Error while fetching traces", e?.message);
    searchObj.loading = false;
    if (!isPagination) dropKeptCount(searchObj.data.queryResults);
    searchObj.data.errorMsg = e?.message || t("traces.index.searchRequestFailed");
    searchObj.data.errorDetail = "";
    if (boundTraceId) noteTracesPageLoad(boundTraceId, "error");
  }
}

// A run with no rows that ran out of memory is an error page, so the memory card shows.
function settleTracesRun(messages: TracesRunMessages, hasRows: boolean) {
  const notice = settleRunNotice(messages, { timezone: store.state.timezone || "UTC" });
  searchObj.data.queryResults.rowLimitCut = notice.rowLimitCut;
  if (notice.outOfMemory && !hasRows) {
    searchObj.data.errorMsg = notice.functionError;
    searchObj.data.errorDetail = "";
    return;
  }
  searchObj.data.functionError = notice.functionError;
}

function tracesErrorIsOutOfMemory() {
  const { errorCode, errorMsg, errorDetail } = searchObj.data;
  return isOutOfMemoryError(errorCode, `${errorMsg ?? ""} ${errorDetail ?? ""}`);
}

function isGroupsRun() {
  return (
    searchObj.meta.searchMode === "spans" && !searchObj.meta.sqlMode && !!searchObj.meta.groupBy
  );
}

function resetTraceRowSelection() {
  const navigation = searchObj.meta.resultGrid.navigation;
  navigation.selectionActive = false;
  navigation.currentRowIndex = null;
  navigation.pendingPageSelection = null;
}

function noteTracesPageLoad(requestId: string, reason: PageLoadReason) {
  recordPageLoad(searchObj.data.resultGrid, { requestId, ok: reason === "done", reason });
}

const rebuildColumns = () => {
  searchObj.data.resultGrid.columns = buildColumns(
    isLLMSpanPresent.value,
    searchObj.meta.searchMode ?? "traces",
    searchObj.data.stream.selectedFields,
  );
};

// Rows a cancelled search streamed are a partial answer, so none of them stay on screen.
const showSearchCancelled = () => {
  searchObj.data.queryResults = {
    hits: [],
    total: 0,
    countPending: false,
    from: 0,
    size: searchObj.meta.resultGrid.rowsPerPage,
    took: 0,
  };
  searchObj.data.sortedQueryResults = [];
  searchObj.meta.resultGrid.showPagination = false;
  searchObj.data.resultGrid.currentPage = 0;
  isLLMSpanPresent.value = false;
  searchCancelled.value = true;
};

const cancelSearch = () => {
  searchBarRef.value?.cancelPendingDateRun?.();
  drillDownPending.value = false;
  // Cancel dashboard panel queries (RenderDashboardCharts via usePanelDataLoader)
  window.dispatchEvent(new Event("cancelQuery"));
  // The cancelled state replaces the results, and the Groups table cancels its streams as it unmounts.
  if (!currentSearchTraceId && !traceLookup && groupsFetching.value) {
    groupsFetching.value = false;
    cancelCount();
    showSearchCancelled();
    return;
  }
  if (!currentSearchTraceId && !traceLookup) return;
  dropKeptCount(searchObj.data.queryResults);
  const isPageLoad =
    !!currentSearchTraceId &&
    searchObj.data.resultGrid.pageRequest?.requestId === currentSearchTraceId;
  cancelMainSearch();
  // Only the user's cancel shows the cancelled state; a page left mid-search re-runs it on return.
  if (!isPageLoad) showSearchCancelled();
};

function cancelCount() {
  if (!currentCountTraceId) return;
  cancelStreamQueryBasedOnRequestId({
    trace_id: currentCountTraceId,
    org_id: searchObj.organizationIdentifier,
  });
  currentCountTraceId = null;
}

function cancelMainSearch() {
  if (traceLookup) {
    traceLookup.abort();
    traceLookup = null;
    searchObj.loading = false;
  }
  if (!currentSearchTraceId) return;
  cancelStreamQueryBasedOnRequestId({
    trace_id: currentSearchTraceId,
    org_id: searchObj.organizationIdentifier,
  });
  // Cancelling tears down the listeners, so no terminal event will release this entry.
  delete tracesRequestState[currentSearchTraceId];
  if (searchObj.data.resultGrid.pageRequest?.requestId === currentSearchTraceId) {
    noteTracesPageLoad(currentSearchTraceId, "cancelled");
  }
  currentSearchTraceId = null;
  searchObj.loading = false;
}

async function extractFields() {
  const generation = pageGeneration;
  const seq = ++fieldsLoadSeq;
  // A newer load owns the rail, so an older one that settles later must not write over it.
  const superseded = () => generation !== pageGeneration || seq !== fieldsLoadSeq;
  const owner = `${store.state.selectedOrganization?.identifier ?? ""}|${searchObj.data.stream?.selectedStream?.value ?? ""}`;
  searchObj.meta.loadingFields = true;
  try {
    // Another stream's fields would feed this stream's filters and sort, so they go before its schema loads.
    if (owner !== fieldsOwner) {
      fieldsOwner = "";
      searchObj.data.stream.selectedStreamFields = [];
      searchObj.data.stream.hasParentColumn = false;
      searchObj.data.stream.fieldsInAll = {};
      searchObj.data.stream.userDefinedSchema = [];
      selectedStreamStats.value = null;
      storesExtraFieldsInAll.value = false;
      streamHasFullTextFields.value = null;
    }

    if (!searchObj.data.stream?.selectedStream?.value) {
      searchObj.data.stream.selectedStreamFields = [];
      return;
    }

    if (searchObj.data.streamResults.list.length > 0) {
      // The first run may start before the schema lands, so the listed limit applies until then.
      const listed = searchObj.data.streamResults.list.find(
        (s: any) => s.name === searchObj.data.stream.selectedStream.value,
      );
      if (listed?.settings) applyQueryRangeLimit(listed.settings);
      const stream = await getStream(searchObj.data.stream.selectedStream.value, "traces", true);
      if (superseded()) return;
      // Mirror the real stats (doc_time_min/max) into streamResults so that
      // TracesNoEventsState can compute streamDocTimeRange correctly.
      const streamResultEntry = searchObj.data.streamResults.list?.find(
        (s: any) => s.name === searchObj.data.stream.selectedStream.value,
      );
      if (streamResultEntry && stream?.stats) {
        streamResultEntry.stats = stream.stats;
      }
      // Capture the authoritative stats for the selected stream so the empty
      // state's "jump to latest data" works even if streamResults.list (from
      // the streams name-list) is missing stats. This is the same value the
      // query uses, fetched via getStream(force) above.
      selectedStreamStats.value = stream?.stats ?? streamResultEntry?.stats ?? null;
      applyQueryRangeLimit(stream.settings);
      // Ingestion packs fields outside a user-defined schema into the _all column.
      storesExtraFieldsInAll.value = (stream.settings?.defined_schema_fields?.length ?? 0) > 0;
      streamHasFullTextFields.value =
        streamTextTarget(
          stream,
          store.state.zoConfig?.default_fts_keys ?? [],
          store.state.zoConfig?.quick_mode_num_fields,
        ).mode === "fts";
      // The server also keeps required columns that the saved list omits; uds_schema names them.
      searchObj.data.stream.fieldsInAll = Object.fromEntries(
        fieldsStoredInAll(stream.schema ?? [], [
          ...(stream.settings?.defined_schema_fields ?? []),
          ...(stream.uds_schema ?? []).map((field: { name: string }) => field.name),
        ]),
      );
      // The field list always lists reference_parent_span_id, so the schema says whether it exists.
      searchObj.data.stream.hasParentColumn = (stream.schema ?? []).some(
        (row: { name: string }) => row.name === "reference_parent_span_id",
      );
      searchObj.data.stream.selectedStreamFields = buildTracesFieldList(
        stream.schema,
        new Set(stream.settings.full_text_search_keys),
        store.state.zoConfig.timestamp_column,
      );
      searchObj.data.stream.userDefinedSchema = [...(stream.settings?.defined_schema_fields ?? [])];
      fieldsOwner = owner;
    }
  } catch (e) {
    // The search runs alongside this load and owns the loading flag, so a field failure leaves it alone.
    console.error("Error while extracting fields", e);
  } finally {
    if (!superseded()) searchObj.meta.loadingFields = false;
  }
}

function applyQueryRangeLimit(settings: { max_query_range?: number }) {
  const datetime = searchObj.data.datetime;
  const streamHours = Number(settings?.max_query_range ?? 0);
  const hours = streamHours > 0 ? streamHours : Number(store.state.zoConfig.max_query_range ?? 0);
  datetime.queryRangeRestrictionInHour = -1;
  if (!(hours > 0)) return;
  datetime.queryRangeRestrictionInHour = hours;
  datetime.queryRangeRestrictionMsg = t("search.queryRangeRestrictionMsg", {
    range: hours > 1 ? hours + " hours" : hours + " hour",
  });
  // The clamped period reaches the picker before its limit prop does, so the picker cannot note the cut.
  if (datetime.type === "relative") clampRelativeWindow(datetime);
}

function generateHistogramData() {
  const unparsed_x_data: any[] = [];
  const xData: string[] = [];
  const yData: number[] = [];

  var trace1 = {
    x: xData,
    y: yData,
    name: t("traces.trace"),
    type: "scatter",
    mode: "markers",
    hovertemplate: "%{x} <br> %{y}", // hovertemplate for custom tooltip
  };

  var data = [trace1];

  var layout = {
    title: {
      text: "",
      font: {
        size: 12,
        color: chartColor("--color-text-heading"),
      },
    },
    margin: {
      l: 50,
      r: 50,
      t: 22,
      b: 50,
    },
    font: {
      size: 12,
      color: chartColor("--color-text-heading"),
    },
    xaxis: { type: "date" },
    yaxis: { ticksuffix: "ms" },
    scattergap: 0.7,
    height: 150,
    paper_bgcolor: chartColor("--color-surface-base"),
    plot_bgcolor: chartColor("--color-surface-base"),
    autosize: true,
  };

  if (searchObj.data?.queryResults?.hits?.length) {
    searchObj.data.queryResults.hits.forEach(
      (bucket: { zo_sql_timestamp: string | number | Date; duration: number | Date }) => {
        unparsed_x_data.push(bucket.zo_sql_timestamp);
        let histDate = new Date(Math.floor(bucket.zo_sql_timestamp / 1000));
        xData.push(Math.floor(histDate.getTime()));
        yData.push(Number((bucket.duration / 1000).toFixed(2)));
      },
    );
  }

  searchObj.data.histogram = {
    data: data,
    layout: layout,
  };

  // if (searchResultRef.value?.reDrawChart) {
  //   searchResultRef.value.reDrawChart();
  // }
}

const isAutoRunOff = () => !!store.state.zoConfig?.auto_query_enabled && !searchObj.meta.liveMode;

// Until this page has the list, an empty one means "not loaded yet"; a loaded list refreshes behind the results.
const beginStreamLoad = () => {
  if (!streamListLoaded.value || !searchObj.data.stream.streamLists.length) {
    searchObj.loadingStream = true;
  }
};

// Only a non-time sort column is checked against the schema, so only then must the search wait for it.
const sortNeedsSchema = () => {
  const sortBy = searchObj.meta.resultGrid.sortBy;
  return !!sortBy && sortBy !== "start_time" && sortBy !== "duration";
};

// Root and Entry read hasParentColumn from the schema; before it loads, Root adds no condition.
const scopeNeedsSchema = () =>
  searchObj.meta.searchMode === "spans" &&
  !searchObj.meta.sqlMode &&
  isTracesScope(searchObj.meta.scope) &&
  searchObj.meta.scope !== "all";

// An assistant link applies its stream, window and filter but never runs them.
const fromAssistant = () => router.currentRoute.value.query.type === "ai_chat_query";

// A service link lands on the catalog, which loads its own rows once the stream and handoff change.
const serviceLinked = () => typeof router.currentRoute.value.query.service === "string";

// A link to the open page (a second assistant link, Service Versions evidence) changes only its query,
// so the reused page re-applies on the nonce.
watch(
  () => router.currentRoute.value.query.t,
  async (nonce, previous) => {
    // A link to another page lands here before onDeactivated; a hidden page loads on activation.
    if (router.currentRoute.value.name !== "traces") return;
    if (!pageActive.value || !nonce || nonce === previous) return;
    if (fromAssistant()) {
      restoreUrlQueryParams();
      await loadPageData();
    } else if (serviceLinked()) {
      restoreUrlQueryParams();
    } else if (fromEvidence()) {
      await applyEvidenceLink();
    }
  },
);

// Service Versions evidence names itself, so the page can treat the link as a click to see its spans.
const fromEvidence = () => router.currentRoute.value.query.type === "service_versions";

// The link runs even over a staged edit or an open Drill down, and its run replaces the link's history
// entry, so Back leaves the page and Forward survives.
async function applyEvidenceLink() {
  // A search still streaming could finish with a server clamp and move the link's range to its own.
  cancelMainSearch();
  drillDownHeldBySql.value = false;
  drillDownPending.value = false;
  if (drillDownActive.value) {
    searchResultRef.value?.closeDrillDown?.();
    drillDownActive.value = false;
  }
  restoreUrlQueryParams();
  // A mounted picker reads its dates only on mount, so it takes the link's range here.
  await syncSavedViewDateTime(searchObj.data.datetime);
  replaceNextUrlWrite = true;
  try {
    await loadPageData({ forceRun: true });
  } finally {
    replaceNextUrlWrite = false;
  }
}

// Opening the page and its first search are one step, so that search writes over the entry the visit opened.
function searchOnArrival(search: () => void) {
  const held = replaceNextUrlWrite;
  replaceNextUrlWrite = true;
  try {
    search();
  } finally {
    replaceNextUrlWrite = held;
  }
}

/**
 * `leftOrg`: the org an org switch left; a URL still on that org is the page's own sync, not a shared link.
 * `arriving`: the load opens the page, so its search adds no history entry.
 */
async function loadPageData({ leftOrg = "", forceRun = false, arriving = false } = {}) {
  const generation = pageGeneration;
  pageLoaded = false;
  const query = router.currentRoute.value.query;
  // The header switch re-keys the page before the router may have left the old org's URL.
  const urlFromLeftOrg = !!leftOrg && (query.org_identifier ?? leftOrg) === leftOrg;
  const streamFromUrl = !urlFromLeftOrg && typeof query.stream === "string";
  // Claimed before any early return, so a restore that finds no stream is not left for a later landing.
  // A newer restore wins over one a left load never acted on.
  const landing = takeRecentLanding("traces") ?? pendingLanding;
  pendingLanding = landing;
  beginStreamLoad();
  if (!searchObj.data?.queryResults?.hits?.length) searchObj.data.resultGrid.currentPage = 0;

  // resetSearchObj();
  searchObj.organizationIdentifier = store.state.selectedOrganization.identifier;

  searchObj.data.errorMsg = "";

  const fields = await getStreamList();
  if (generation !== pageGeneration) return;
  const forcedRun = await consumeRunQueryFlag();
  if (generation !== pageGeneration) return;
  await parserReady;
  if (generation !== pageGeneration) return;
  if (fields && (sortNeedsSchema() || scopeNeedsSchema())) await fields.fieldsReady;
  if (generation !== pageGeneration) return;
  pageLoaded = true;
  pendingLanding = null;
  const linkRun = pendingLinkRun && !searchObj.meta.sqlMode && !urlFromLeftOrg;
  pendingLinkRun = false;
  // Until the org switch's navigation lands, the entry still holds the left org's search, so it is kept.
  const onLeftOrgEntry = !!leftOrg && router.currentRoute.value.query.org_identifier === leftOrg;
  const runSearch = (source: "auto" | "landing") =>
    arriving && !onLeftOrgEntry ? searchOnArrival(() => searchData(source)) : searchData(source);
  if (searchObj.data.stream.selectedStream.value && !fromAssistant()) {
    // Only a restore from recent searches is a user run; any other landing runs without recording.
    if (landing) {
      if (landing.run) runSearch("auto");
    } else if (
      (streamFromUrl || linkRun || !isAutoRunOff()) &&
      (forcedRun || forceRun || linkRun || !reopensStagedEdit())
    ) {
      runSearch("landing");
    }
  }
  // A count cut off by leaving has nothing left to land it once this load runs no search.
  if (searchObj.data.queryResults?.countPending && !searchObj.loading && !currentCountTraceId) {
    dropKeptCount(searchObj.data.queryResults);
  }
  pendingUrlPage = null;
  // Lowered only after the search is dispatched, so no empty state paints between the list and the first run.
  searchObj.loadingStream = false;
}

// run-query is one-shot; left in the entry, Back to it would run whatever edit was staged there later.
const consumeRunQueryFlag = async () => {
  const query = { ...router.currentRoute.value.query };
  if (!("run-query" in query)) return false;
  const forced = query["run-query"] === "true";
  delete query["run-query"];
  if (canWriteTracesUrl()) await router.replace({ query });
  return forced;
};

// Back from a trace remounts this page over the results it left; a staged edit comes back staged, not run.
const reopensStagedEdit = () =>
  !!searchObj.data.queryResults?.hits?.length &&
  tracesRunIsStaged(searchObj, store.state.zoConfig?.auto_query_enabled);

const pageActive = ref(true);
let activatedBefore = false;
let shownQueryKey = "";
// A new link that names a stream or filter is not a staged edit, so its search runs; kept until a load acts on it.
let pendingLinkRun = false;
let searchInterrupted = false;
let countInterrupted = false;
let fieldsInterrupted = false;

let shownQuery: Record<string, any> | null = null;
// A history step re-runs the search its entry holds; pushing that run would wipe Forward.
let replaceNextUrlWrite = false;

const routeQueryKey = () => tracesQueryKey(router.currentRoute.value.query);

// The cached page compares this with the URL it returns to, to decide whether its results still apply.
watch(
  () => router.currentRoute.value,
  (route) => {
    if (!pageActive.value || route?.name !== "traces") return;
    shownQueryKey = routeQueryKey();
    shownQuery = { ...route.query };
  },
  { immediate: true },
);

// A page left in the cache must not keep streaming into shared state, or into another org's view.
function stopInFlightRequests() {
  pageGeneration++;
  // The search no longer waits for the fields, so a page left mid-load must fetch them again on return.
  if (searchObj.meta.loadingFields) fieldsInterrupted = true;
  if (currentSearchTraceId || traceLookup) {
    searchInterrupted = true;
    cancelMainSearch();
  }
  if (currentCountTraceId) {
    countInterrupted = true;
    cancelCount();
  }
}

async function initializePage() {
  const generation = pageGeneration;
  pageLoaded = false;
  const lastOrg = searchObj.organizationIdentifier;
  const leftOrg = lastOrg && lastOrg !== store.state.selectedOrganization.identifier ? lastOrg : "";
  if (leftOrg) {
    resetSearchObj();
    streamListLoaded.value = false;
  }
  holdDrillDownFromUrl();
  restoreUrlQueryParams();
  // The graph mounts only after the stream list, so its chunk downloads alongside it.
  if (activeTab.value === "service-graph") importServiceGraph().catch(() => {});
  // A handoff URL from Service Graph / Services Catalog (or a bookmark of one)
  // carries a prebuilt filter; apply it before the first query runs.
  applyHandoffFilter();
  beginStreamLoad();
  parserReady = loadTracesParser().catch((e) =>
    console.error("Failed to load the traces parser", e),
  );
  if (generation !== pageGeneration) return;
  if (!searchObj.loading && fromEvidence()) {
    // A first landing on an evidence link runs it and replaces its entry, as on an open page.
    replaceNextUrlWrite = true;
    try {
      await loadPageData({ leftOrg, forceRun: true });
    } finally {
      replaceNextUrlWrite = false;
    }
  } else if (!searchObj.loading) {
    await loadPageData({ leftOrg, arriving: true });
  } else {
    searchObj.loadingStream = false;
    pendingUrlPage = null;
    pageLoaded = true;
  }
}

onBeforeMount(async () => {
  setupContextProvider();
  await initializePage();
});

onDeactivated(() => {
  pageActive.value = false;
  // A cached page's state can still change; a write queued then would land on the URL it returns to.
  stopUrlSync();
  stopInFlightRequests();
  cleanupContextProvider();
});

// Each run adds a history entry, so Back and Forward must show the search the entry holds.
const restoreFromHistory = async () => {
  if (!pageActive.value) return;
  if (traceLookup) cancelMainSearch();
  restoreUrlQueryParams({ keepDraft: false });
  // A handoff entry holds its filter in `filter`, not `query`, as on landing.
  applyHandoffFilter();
  replaceNextUrlWrite = true;
  try {
    await loadPageData({ forceRun: true });
  } finally {
    replaceNextUrlWrite = false;
  }
};
const stopHistoryRestore = useTracesHistoryRestore(router, () => void restoreFromHistory());

onUnmounted(() => {
  stopUrlSync();
  stopInFlightRequests();
  cleanupContextProvider();
  stopHistoryRestore();
});

onActivated(async () => {
  pageActive.value = true;
  setupContextProvider();

  const savedAutoRun = localStorage.getItem("oo_toggle_auto_run");
  if (savedAutoRun !== null) {
    searchObj.meta.liveMode = savedAutoRun === "true";
  }

  // Vue also fires this right after the first mount, whose load onBeforeMount owns.
  if (!activatedBefore) {
    activatedBefore = true;
    return;
  }
  stopUrlSync = syncUrlViewState();

  // Leaving during an await below bumps the generation; the rest of this activation must not run.
  const generation = pageGeneration;
  const left = () => generation !== pageGeneration || !pageActive.value;
  // The menu link carries no query; it means "show what I had", so the URL gets the shown view back.
  const menuReturn = !!shownQuery && isBareTracesQuery(router.currentRoute.value.query, shownQuery);
  if (menuReturn) {
    // The menu link opened a new entry, which now holds the search that ran in the one it left.
    void router.replace({ query: shownQuery! }).then(() => {
      if (canWriteTracesUrl()) ranPosition = router.options.history.state.position;
    });
  }
  const queryChanged = !menuReturn && routeQueryKey() !== shownQueryKey;
  if (!menuReturn) shownQueryKey = routeQueryKey();
  if (queryChanged) {
    const { stream, filter } = router.currentRoute.value.query;
    pendingLinkRun = typeof stream === "string" || typeof filter === "string";
  }
  const rerunSearch = searchInterrupted;
  const rerunCount = countInterrupted;
  const reloadFields = fieldsInterrupted;
  searchInterrupted = false;
  countInterrupted = false;
  fieldsInterrupted = false;
  let reloaded = false;

  if (!pageLoaded) {
    await initializePage();
    return;
  }

  const params = router.currentRoute.value.query;
  if (queryChanged && params.reload === "true") {
    restoreUrlQueryParams();
    await loadPageData({ arriving: true });
    if (left()) return;
    reloaded = true;
  }

  if (searchObj.organizationIdentifier != store.state.selectedOrganization.identifier) {
    const leftOrg = searchObj.organizationIdentifier;
    resetSearchObj();
    streamListLoaded.value = false;
    restoreUrlQueryParams();
    await loadPageData({ leftOrg, arriving: true });
    if (left()) return;
    reloaded = true;
  }

  // Arriving from Service Graph / Services Catalog / RCA evidence: this view is
  // keep-alive, so a handoff navigation re-activates it without remounting. Apply
  // the incoming stream/time/filter and run the query. An empty `filter` is an
  // unfiltered handoff (stream + range only) and still clears and runs.
  if (queryChanged && typeof params.filter === "string") {
    restoreUrlQueryParams();
    if (applyHandoffFilter()) {
      // A reload or org switch above may have used it up on the load without the filter.
      pendingLinkRun = true;
      await loadPageData({ arriving: true });
      reloaded = true;
    }
  }

  if (reloaded) return;
  if (queryChanged && fromEvidence()) {
    await applyEvidenceLink();
  } else if (queryChanged) {
    restoreUrlQueryParams();
    await loadPageData({ arriving: true });
  } else if (rerunSearch) {
    // Back must show the page the user left, as a remount would from the URL.
    pendingUrlPage = searchObj.data.resultGrid.currentPage;
    searchOnArrival(() => runQueryFn(false));
  } else if (rerunCount) {
    refreshResultCount();
  }
  // A return keeps what it shows, but the stream's schema may have changed, so the rail refreshes behind it.
  if ((reloadFields || menuReturn) && !queryChanged) extractFields();
});

/** Runs the search; `record` is false for runs no user asked for, such as a page landing. */
const runQueryFn = (record = true, lookupId?: string | null, manual = false) => {
  searchObj.data.resultGrid.currentPage = pendingUrlPage ?? 0;
  pendingUrlPage = null;
  searchObj.runQuery = false;
  getQueryData(false, false, record, lookupId, manual);
};

/** What a run records once it settles, captured when it is dispatched. */
function tracesHistoryRun(queryReq: { query: { start_time: number; end_time: number } }) {
  const datetime = searchObj.data.datetime;
  return {
    stream: String(selectedStreamName.value ?? ""),
    searchMode: String(searchObj.meta.searchMode),
    query: String(searchObj.data.editorValue ?? ""),
    time: {
      type: datetime.type === "absolute" ? "absolute" : "relative",
      ...(datetime.type === "absolute" ? {} : { period: String(datetime.relativeTimePeriod) }),
      start_time: Number(queryReq.query.start_time),
      end_time: Number(queryReq.query.end_time),
    } as HistoryTime,
  };
}

const runQueryOnSort = () => {
  pendingUrlPage = null;
  searchObj.data.resultGrid.currentPage = 0;
  searchObj.runQuery = false;
  getQueryData(false, true);
};

/** `keepDraft`: false for a history step, whose entry is new intent even when it holds the SQL that ran. */
function restoreUrlQueryParams({ keepDraft = true } = {}) {
  ranQuery = null;
  const queryParams = router.currentRoute.value.query;
  const org = store.state.selectedOrganization.identifier;
  const isThisOrg = (queryParams.org_identifier ?? org) === org;
  const linkHoldsNoFilter =
    queryParams.query !== undefined && !b64DecodeUnicodeSafe(String(queryParams.query ?? ""), "");
  unfilteredLinkStream = isThisOrg && linkHoldsNoFilter ? queryParams.stream : null;

  const date = {
    startTime: typeof queryParams.from === "string" ? Number(queryParams.from) : queryParams.from,
    endTime: typeof queryParams.to === "string" ? Number(queryParams.to) : queryParams.to,
    relativeTimePeriod: queryParams.period || null,
    type: queryParams.period ? "relative" : "absolute",
  };

  if (((date.startTime && date.endTime) || date.relativeTimePeriod) && isUsablePickerValue(date)) {
    searchObj.data.datetime = date;
  } else if (
    [queryParams.period, queryParams.from, queryParams.to].some((value) => value !== undefined)
  ) {
    // A link whose range cannot be queried opens on the page's default range.
    searchObj.data.datetime = {
      startTime: 0,
      endTime: 0,
      relativeTimePeriod: "15m",
      type: "relative",
    };
  }

  const view = supportedTraceSearchMode(queryParams.tab);
  if (queryParams.query) {
    const text = b64DecodeUnicodeSafe(String(queryParams.query), "");
    if (!text) toast({ variant: "warning", message: t("traces.index.linkQueryUnreadable") });
    const sql = queryParams.sql_mode === "true" && !!text.trim();
    // Rows of an earlier run, or one still streaming, do not belong to the link's SQL.
    if (sql && fromAssistant()) {
      sqlRanView.value = null;
      cancelMainSearch();
    }
    // The URL holds the SQL that ran, so SQL typed over it since is still the page's own, waiting for Run.
    const draftOverRun =
      keepDraft && !fromAssistant() && sql && text === searchObj.data.appliedEditorValue;
    const shown = draftOverRun ? String(searchObj.data.editorValue ?? "") : text;
    // The page's own URL keeps the SQL text it set aside; any other text is new intent.
    // Evidence is always new intent, so stored SQL must not come back over its filter.
    const own =
      !fromEvidence() &&
      (text === searchObj.data.editorValue || draftOverRun) &&
      sql === !!searchObj.meta.sqlMode;
    normalizeTracesView(
      view,
      own ? { kind: "move", sql: sql ? shown : undefined } : { kind: "open", text, sqlMode: sql },
    );
  } else if (fromAssistant() || queryParams.stream) {
    // A link with no filter means none, so the last visit's text must not run under its name.
    normalizeTracesView(view, { kind: "open", text: "" });
  } else {
    normalizeTracesView(view, { kind: "move" });
  }

  if (queryParams.stream && searchObj.data.stream.selectedStream.value !== queryParams.stream) {
    searchObj.data.stream.selectedStream = {
      label: queryParams.stream,
      value: queryParams.stream,
    };
  }

  pendingUrlPage = applyUrlListState(queryParams).currentPage;
  assistantSet.value = decodeAssistantSet(queryParams[ASSISTANT_SET_QUERY_KEY]);
  initialService.value =
    typeof queryParams.service === "string" && queryParams.service ? queryParams.service : null;
  if (initialService.value) serviceHandoff.value++;
}

// A search rebuilds the query from search state, which knows nothing of the way back or the assistant's labels.
function carriedQuery(): Record<string, string> {
  const carried: Record<string, string> = {};
  const homeReturn = router.currentRoute.value.query[HOME_RETURN_QUERY_KEY];
  if (typeof homeReturn === "string") carried[HOME_RETURN_QUERY_KEY] = homeReturn;
  if (assistantSet.value.size > 0)
    carried[ASSISTANT_SET_QUERY_KEY] = encodeAssistantSet([...assistantSet.value]);
  if (drillDownFromUrl && !drillDownActive.value) Object.assign(carried, drillDownFromUrl);
  return carried;
}

// The preselect is for the visit the link opened; coming back to the tab shows the user's own catalog.
watch(activeTab, (tab, previous) => {
  if (previous === "services-catalog" && tab !== previous) initialService.value = null;
});

function onAssistantSetCleared(field: AssistantSetField) {
  if (!assistantSet.value.has(field)) return;
  // A user stream change also empties the editor, so the query is no longer the assistant's either.
  const dropped: AssistantSetField[] = field === "stream" ? ["stream", "query"] : [field];
  const next = new Set([...assistantSet.value].filter((f) => !dropped.includes(f)));
  assistantSet.value = next;
  const query = { ...router.currentRoute.value.query };
  if (next.size > 0) query[ASSISTANT_SET_QUERY_KEY] = encodeAssistantSet([...next]);
  else delete query[ASSISTANT_SET_QUERY_KEY];
  if (canWriteTracesUrl()) void router.replace({ query });
}

const onSplitterUpdate = () => {
  window.dispatchEvent(new Event("resize"));
};

const refreshTimezone = () => {
  // updateGridColumns();
  generateHistogramData();

  // searchResultRef.value?.reDrawChart();
};

const restoreFiltersFromQuery = (node: any) => {
  if (!node) return;
  if (node.type === "binary_expr") {
    if (node.left.column) {
      let values = [];
      if (node.operator === "IN") {
        values = node.right.value.map((_value: { value: string }) =>
          unescapeSqlLiteral(_value.value),
        );
      }
      if (searchObj.data.stream.fieldValues?.[node?.left?.column]?.selectedValues)
        searchObj.data.stream.fieldValues[node.left.column].selectedValues = values;
    }
  }

  // Recurse through AND/OR expressions
  if (node.type === "binary_expr" && (node.operator === "AND" || node.operator === "OR")) {
    restoreFiltersFromQuery(node.left);
    restoreFiltersFromQuery(node.right);
  }
};

const restoreFilters = (query: string) => {
  // const filters = searchObj.data.stream.filters;

  const defaultQuery = `SELECT * FROM "${selectedStreamName.value}" WHERE `;

  let parsedQuery;
  try {
    parsedQuery = tracesParser.value.astify(defaultQuery + query);
  } catch {
    // A filter the parser rejects just leaves the field-value selections as they are.
    return;
  }

  restoreFiltersFromQuery(parsedQuery.where);
};

const setHistogramDate = async (date: any) => {
  searchBarRef.value.dateTimeRef.setCustomDate("absolute", date);
};

// A selection replaces the whole editor text; the programmatic date change never searches, so this is the one search.
const onMetricsEditorFilterSet = (text: string) => {
  searchObj.data.editorValue = text;
  searchBarRef.value?.setEditorValue?.(text);
  onAssistantSetCleared("query");
  if (store.state.zoConfig?.auto_query_enabled && searchObj.meta.liveMode) searchData("auto");
};

// With auto-run off a Drill down filter stays staged like any other edit; Run applies it.
const onMetricsEditorFilterRun = (text: string) => {
  searchObj.data.editorValue = text;
  searchBarRef.value?.setEditorValue?.(text);
  onAssistantSetCleared("query");
  if (store.state.zoConfig?.auto_query_enabled && searchObj.meta.liveMode) searchData("auto");
};

const onErrorOnlyToggled = (value: boolean) => {
  if (searchObj.meta.sqlMode) return;
  const filter = searchObj.data.editorValue ?? "";
  // On ANDs onto the whole filter, so it holds under a top-level OR; off cuts only that condition, not the user's own.
  const text = value
    ? mergeFilterTerm("span_status = 'ERROR'", filter)
    : removeRequiredCondition(filter, "span_status", "'ERROR'");
  searchObj.data.editorValue = text;
  searchBarRef.value?.setEditorValue?.(text);
  if (store.state.zoConfig?.auto_query_enabled && searchObj.meta.liveMode) searchData("auto");
};

// Handler for Search Mode toggle (Service Graph / Traces / Spans / Services Catalog); `entrySql` is a history entry's own SQL.
const onSearchModeChange = (
  mode: TraceSearchMode,
  entrySql?: string,
  options: { openDrillDown?: boolean } = {},
) => {
  const leavingDrillDown = drillDownActive.value || drillDownHeldBySql.value;
  drillDownHeldBySql.value = false;
  // Only the Drill down tab's own move to Spans keeps a request to open it.
  if (!options.openDrillDown) drillDownPending.value = false;
  if (drillDownActive.value) {
    searchResultRef.value?.closeDrillDown?.();
    drillDownActive.value = false;
  }
  // Leaving the Drill down tab for the view it sits on shows that view as it was, without a new search.
  if (leavingDrillDown && mode === searchObj.meta.searchMode) return;
  statementInTraces.value = false;
  const stored = storedSqlOffscreen();
  const { view, waitForRun } = normalizeTracesView(mode, { kind: "move", sql: entrySql });
  if (entrySql === undefined) searchBarRef.value?.offerSqlBack?.(stored);
  if (view === "service-graph" || view === "services-catalog") return;
  // SQL that stayed on through a graph or catalog view runs again only if it ran here unedited.
  const edited = searchObj.meta.sqlMode && tracesEditorIsStaged(searchObj);
  if (waitForRun || edited) sqlRanView.value = null;
  showViewResults(!waitForRun && !sqlAwaitingRun.value);
};

// Rows from another view never fit this one; SQL back on screen waits for Run, anything else runs.
const showViewResults = (run: boolean) => {
  searchBarRef.value?.setEditorValue?.(searchObj.data.editorValue);
  searchObj.data.resultGrid.currentPage = 0;
  searchObj.data.queryResults = {
    hits: [],
    total: 0,
    from: 0,
    size: searchObj.meta.resultGrid.rowsPerPage,
    took: 0,
    errorCount: 0,
  };
  // The table skeleton must show the new mode's columns, not the old mode's until rows land.
  loadLocalLogFilterField(searchObj.meta.searchMode);
  rebuildColumns();
  if (run) getQueryData();
  // A search still streaming from the old view would write its rows and count into this one.
  else cancelMainSearch();
};

// SQL runs over spans only, so the switch in the Traces view moves to Spans without running and offers a way back.
const onOpenSpansSql = () => {
  normalizeTracesView("spans", { kind: "sql", stored: true });
  showViewResults(false);
  toast({
    variant: "info",
    message: t("traces.sqlMode.runsInSpans"),
    action: {
      label: t("traces.sqlMode.backToTraces"),
      handler: () => onSearchModeChange("traces"),
    },
  });
};

// Open in Spans view from the statement card: the typed text, or a SELECT around a subquery filter, becomes the SQL text, not run.
const onOpenStatementInSpans = () => {
  const typed = String(searchObj.data.editorValue ?? "");
  const stream = selectedStreamName.value;
  const text = subqueryInTraces.value
    ? buildTracesSql(stream, resolveTracesFilter(typed, tracesParser.value, stream))
    : typed;
  statementInTraces.value = false;
  subqueryInTraces.value = false;
  const stored = storedSqlOffscreen();
  normalizeTracesView("spans", { kind: "sql", text });
  searchBarRef.value?.offerSqlBack?.(stored);
  showViewResults(false);
};

// Taken before the move clears them, so the Undo can give the sidebar its own conditions back.
const storedSqlOffscreen = () =>
  searchObj.meta.sqlMode
    ? null
    : {
        sql: sqlTexts.sql,
        conditions: { ...searchObj.data.stream.sqlFieldConditions },
        prefill: sqlTexts.prefill,
        scopeBeforePrefill: sqlTexts.scopeBeforePrefill,
      };

// Like the view switch, a new scope runs at once and starts from page 1.
const onScopeChange = (scope: TracesScope) => {
  searchObj.meta.scope = scope;
  pendingUrlPage = null;
  searchObj.data.resultGrid.currentPage = 0;
  getQueryData();
};

// From Service Graph or the catalog the Spans search runs first; its dashboard opens Drill down once it mounts.
const onDrillDownTab = () => {
  const mode = searchObj.meta.searchMode;
  if (mode === "spans" || mode === "traces") {
    searchResultRef.value?.openDrillDown();
    return;
  }
  drillDownPending.value = true;
  onSearchModeChange("spans", undefined, { openDrillDown: true });
};

// Show spans lists the compared slice in the Spans view, so it runs even with auto-run off.
const onDrillDownShowSpans = (text: string) => {
  searchObj.data.editorValue = text;
  searchBarRef.value?.setEditorValue?.(text);
  onAssistantSetCleared("query");
  if (searchObj.meta.searchMode === "spans") searchData();
  else onSearchModeChange("spans");
};

// Group by lives in the Spans view; moving there runs the grouped search.
const onDrillDownGroupBy = (field: string) => {
  if (searchObj.meta.searchMode === "spans") {
    onGroupByChange(field);
    return;
  }
  searchObj.meta.groupBy = field;
  onSearchModeChange("spans");
};

// Like the scope, a new Group by runs at once; None returns to the span list.
const onGroupByChange = (field: string) => {
  searchObj.meta.groupBy = field;
  pendingUrlPage = null;
  searchObj.data.resultGrid.currentPage = 0;
  getQueryData();
};

// Opening a group is navigation, so it runs at once even with auto-run off; Include and Exclude stay staged.
const onOpenGroup = (term: string) => {
  const text = applyFilterTerm(term, String(searchObj.data.editorValue ?? ""), "append");
  searchObj.data.editorValue = text;
  searchBarRef.value?.setEditorValue?.(text);
  onGroupByChange("");
};

watch(
  () =>
    [
      router.currentRoute.value.name,
      router.currentRoute.value.query.tab,
      router.currentRoute.value.query.stream,
    ] as const,
  ([routeName, tab, stream], [, , previousStream]) => {
    // A cached page applies the URL it returns to on activation, not while it sits in the cache.
    if (routeName !== "traces" || !pageActive.value) return;
    const mode = supportedTraceSearchMode(tab);
    if (mode !== searchObj.meta.searchMode) {
      // The stream watcher loads a stream the URL moved to; only then does it own the reload.
      if (
        typeof stream === "string" &&
        (stream !== previousStream || isStreamPick("traces", stream)) &&
        stream !== searchObj.data.stream.selectedStream.value
      ) {
        searchObj.meta.searchMode = mode;
        return;
      }
      const query = router.currentRoute.value.query;
      const entrySql =
        query.sql_mode === "true" && typeof query.query === "string"
          ? b64DecodeUnicode(query.query)
          : undefined;
      onSearchModeChange(mode, entrySql);
      return;
    }
    if (tab !== mode) {
      const query = withoutClosedDrillDown({ ...router.currentRoute.value.query });
      delete query.search_mode;
      query.tab = mode;
      router.replace({
        query,
      });
    }
  },
);

// Handler for Reset Filters button
// Clears all filters including brush selections
const onFiltersReset = () => {
  // SearchBar already cleared the map; a later baseline-only Drill down must use the current range.
  searchResultRef.value?.metricsDashboardRef?.clearOriginalTimeRange?.();
};

const sqlEditorEmpty = computed(
  () => !!searchObj.meta.sqlMode && !String(searchObj.data.editorValue ?? "").trim(),
);

// The view whose results came from a run of SQL; anything else on screen in SQL mode did not run yet.
const sqlRanView = ref<string | null>(null);
const sqlAwaitingRun = computed(
  () => !!searchObj.meta.sqlMode && sqlRanView.value !== searchObj.meta.searchMode,
);
// Sync, so a run started in the same tick as the switch keeps its view.
watch(
  () => searchObj.meta.sqlMode,
  () => {
    sqlRanView.value = null;
  },
  { flush: "sync" },
);
watch(sqlEditorEmpty, (empty) => {
  if (empty) sqlRanView.value = null;
});

const isStreamSelected = computed(() => {
  return searchObj.data.stream?.selectedStream?.value?.trim()?.length > 0;
});

// Results shaped by typed SQL do not describe the filter that replaces it.
watch(
  () => searchObj.meta.sqlMode,
  (on) => {
    if (on) return;
    if (!searchObj.data.queryResults?.sql) return;
    searchObj.data.queryResults = {};
    searchObj.data.sortedQueryResults = [];
  },
);

const onRemoveTracesFilter = () => {
  searchObj.data.editorValue = "";
  searchBarRef.value?.updateQuery?.();
  searchObj.runQuery = true;
};

const onJumpToTracesStreamData = (fromUs: number, toUs: number) => {
  searchObj.data.datetime.startTime = fromUs;
  searchObj.data.datetime.endTime = toUs;
  searchObj.data.datetime.type = "absolute";
  // Muted, because the picker would echo the window back in whole seconds, marked as the user's own change.
  void syncSavedViewDateTime({ ...searchObj.data.datetime });
  runQueryFn();
};

// Jump handler for the service-graph / services-catalog empty states. Mirrors
// the datetime + picker sync above, but does not run the traces query — each
// panel reloads itself from its own watch on the shared datetime.
const onJumpToPanelStreamData = (fromUs: number, toUs: number) => {
  searchObj.data.datetime.startTime = fromUs;
  searchObj.data.datetime.endTime = toUs;
  searchObj.data.datetime.type = "absolute";
  searchObj.data.datetime.relativeTimePeriod = null;
  void syncSavedViewDateTime({ ...searchObj.data.datetime });
};

const onSelectTracesStream = () => {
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
  const trigger = document.querySelector<HTMLElement>(
    '[data-test="log-search-index-list-select-stream"] button',
  );
  trigger?.click();
};

const onPickTracesStream = (streamName: string) => {
  const match = searchObj.data.stream.streamLists.find(
    (s: any) => s.value === streamName || s.label === streamName,
  );
  if (match) {
    searchObj.data.stream.selectedStream = match;
    searchObj.runQuery = true;
  }
};

const isAiEnabled = computed(
  () => config.isEnterprise === "true" && !!store.state.zoConfig.ai_enabled,
);

// HTTP statuses (< 10000) carry no app meaning, so they fall back to the generic state that offers Ask AI.
const tracesErrorCode = computed(() => {
  const code = Number(searchObj.data.errorCode) || 0;
  return code < 10000 ? 0 : code;
});

// errorMsg ends with the TraceID markup the error page reads; a screen reader gets only the message.
const errorAlertText = computed(() =>
  String(searchObj.data.errorMsg ?? "").replace(/\s*<br>\s*<span[^>]*>TraceID:[\s\S]*$/, ""),
);

// Authoritative doc time range for the selected stream, captured from
// getStream(force) in extractFields. Drives the empty-state "jump to latest
// data" card. Held in the parent (like the logs page) so it never depends on
// the streams name-list response carrying stats.
const selectedStreamStats = ref<{
  doc_time_min: number;
  doc_time_max: number;
} | null>(null);

const streamDocTimeRange = computed<{ min: number; max: number } | undefined>(() => {
  const selected = searchObj.data?.stream?.selectedStream?.value;
  if (!selected) return undefined;

  let min = Infinity;
  let max = -Infinity;

  const consider = (st: any) => {
    if (!st) return;
    // Ignore non-positive values: the schema endpoint can return a stats
    // object with doc_time_min/max = 0, which must not mask the real stats
    // coming from the streams name-list.
    if (st.doc_time_min > 0 && st.doc_time_min < min) min = st.doc_time_min;
    if (st.doc_time_max > 0 && st.doc_time_max > max) max = st.doc_time_max;
  };

  // Primary: streams name-list stats — the same source the logs page uses.
  for (const s of searchObj.data?.streamResults?.list ?? []) {
    if (s.name === selected) consider(s.stats);
  }
  // Fallback/merge: stats captured from getStream(force) in extractFields.
  consider(selectedStreamStats.value);

  if (!isFinite(min) || !isFinite(max)) return undefined;
  return { min, max };
});

const queryWindowUs = computed<{ start: number; end: number } | undefined>(() => {
  const dt = searchObj.data.datetime;
  if (dt?.type === "absolute" && dt.startTime && dt.endTime) {
    return { start: Number(dt.startTime), end: Number(dt.endTime) };
  }
  if (dt?.type === "relative" && dt.relativeTimePeriod) {
    const r = getConsumableRelativeTime(dt.relativeTimePeriod);
    if (r) return { start: r.startTime, end: r.endTime };
  }
  return undefined;
});

// Relay the metrics dashboard's Ask AI up to MainLayout, which opens the assistant.
const sendToAiChat = (value: any, append: boolean = true) => {
  emit("sendToAiChat", value, append);
};

// The traces error state's door: the error goes in a chip, the range is absolute.
const AiEntryButton = defineAsyncComponent(
  () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
);
const tracesErrorDoor = computed(() => ({
  verb: "troubleshoot" as const,
  entryKind: "empty_state" as const,
  objectKind: "query_error" as const,
  label: t("assistant.entry.troubleshootQuery"),
  tooltip: t("assistant.entry.tooltip.troubleshootQuery"),
  dataTest: "ai-entry-query-error-troubleshoot" as const,
  build: tracingQueryBuild(
    () => tracesDoorBase(searchObj, store.state),
    () =>
      [searchObj.data.errorMsg, searchObj.data.errorDetail]
        .map((part) => String(part ?? "").trim())
        .filter(Boolean)
        .join("\n"),
  ),
}));

const onConfigureTracesStream = () => {
  const stream = searchObj.data.stream.selectedStream?.value;
  if (stream) router.push(`/streams?dialog=${stream}`);
};

const firstDataArrival = ref<FirstEventResult | null>(null);
// the first traces stream arrived on an empty org: list it and search, no reload
const onFirstDataDetected = async (result: FirstEventResult) => {
  firstDataArrival.value = result;
  await loadPageData();
};

// Errors-only means every result is an error, so a span_status = 'ERROR' under an OR does not count.
const showErrorOnly = computed(() =>
  searchObj.meta.sqlMode
    ? (fieldSource.activeIncludeValues.value["span_status"]?.includes("ERROR") ?? false)
    : isRequiredCondition(searchObj.data.editorValue ?? "", "span_status", "'ERROR'"),
);

const searchData = (source: "run" | "auto" | "landing" = "run") => {
  if (!(searchObj.data.stream.streamLists.length && searchObj.data.stream.selectedStream?.label)) {
    return;
  }

  if (activeTab.value === "service-graph" || activeTab.value === "services-catalog") return;

  const lookupId =
    source === "run" && searchObj.meta.searchMode === "traces" && !searchObj.meta.sqlMode
      ? exactTraceId(searchObj.data.editorValue?.trim(), tracesParser.value)
      : null;
  runQueryFn(source !== "landing", lookupId, source === "run");

  analytics.track("traces_search_run", {
    stream_name: searchObj.data.stream.selectedStream.value,
    show_query: searchObj.meta.showQuery,
    show_histogram: searchObj.meta.showHistogram,
    sql_mode: searchObj.meta.sqlMode,
    show_fields: searchObj.meta.showFields,
  });
};

const getMoreData = () => {
  getQueryData(true);

  analytics.track("traces_more_rows_loaded", {
    stream_name: searchObj.data.stream.selectedStream.value,
  });
};

const loadSelectedStreamFields = async () => {
  await extractFields();
  // Swap in the new stream's columns now, or the URL sync writes the old stream's columns into its URL.
  if (searchObj.meta.searchMode === "spans" || searchObj.meta.searchMode === "traces") {
    loadLocalLogFilterField(searchObj.meta.searchMode);
    rebuildColumns();
  }
  refreshOpenFieldValues();
};

// `run` searches even with auto-run off, for a picker whose view shows nothing until a search lands.
const onChangeStream = async (run = false) => {
  if (traceLookup) cancelMainSearch();
  // SQL kept for Spans read the old stream; SQL on screen stays the user's to edit.
  if (!searchObj.meta.sqlMode) clearSqlText();
  await loadSelectedStreamFields();
  const groupBy = searchObj.meta.groupBy;
  if (groupBy && !searchObj.data.stream.selectedStreamFields.some((f: any) => f.name === groupBy)) {
    searchObj.meta.groupBy = "";
    searchObj.data.groupsRequest = null;
  }
  if (searchObj.meta.sqlMode) return;
  if (run || !isAutoRunOff()) runQueryFn();
};

// Typed SQL names its stream in FROM; the sidebar follows it, and the SQL waits for Run.
const onSqlStreamChange = async (stream: string) => {
  searchObj.data.stream.selectedStream = { label: stream, value: stream };
  await loadSelectedStreamFields();
};

const onSqlAddTraceId = () => {
  const sql = insertTraceIdColumn(String(searchObj.data.editorValue ?? ""));
  if (!sql) return;
  searchObj.data.editorValue = sql;
  searchBarRef.value?.setEditorValue?.(sql);
  searchData();
};

const sqlErrorSuggestions = ref<string[]>([]);
const storesExtraFieldsInAll = ref(false);
// Null until the stream's settings load; only false blames missing full-text fields.
const streamHasFullTextFields = ref<boolean | null>(null);
const allFieldsColumn = computed(() => store.state.zoConfig?.all_fields_name || "_all");
const showAllFieldsNote = computed(() => !!searchObj.meta.sqlMode && storesExtraFieldsInAll.value);
const allFieldsNote = computed(() =>
  t("traces.sqlMode.allFieldsNote", { column: allFieldsColumn.value }),
);

const onSqlRewriteRun = (sql: string) => {
  searchObj.data.editorValue = sql;
  searchBarRef.value?.setEditorValue?.(sql);
  searchData();
};

const onSqlUseLastHour = async () => {
  const endTime = Date.now() * 1000;
  const datetime = {
    type: "relative",
    relativeTimePeriod: "1h",
    startTime: endTime - ONE_HOUR_US,
    endTime,
  };
  searchObj.data.datetime = { ...searchObj.data.datetime, ...datetime };
  await syncSavedViewDateTime(datetime);
  searchData();
};

const syncSavedViewDateTime = async (datetime: TracesSavedView["datetime"]) => {
  const picker = searchBarRef.value?.dateTimeRef;
  if (!picker) return;
  // The picker's date watcher emits after its programmatic marker resets, so the flag mutes it instead.
  store.dispatch("setSavedViewFlag", true);
  try {
    if (datetime.type === "relative") picker.setRelativeTime(datetime.relativeTimePeriod);
    else picker.setAbsoluteTime(datetime.startTime, datetime.endTime);
    picker.setDateType(datetime.type);
    await nextTick();
  } finally {
    store.dispatch("setSavedViewFlag", false);
  }
};

let savedViewApplySeq = 0;
const onApplySavedView = async (view: TracesSavedView) => {
  if (view.version !== undefined && view.version !== 1 && view.version !== 2) {
    toast({ variant: "error", message: t("search.errorWhileApplyingSavedView") });
    return;
  }
  const v2 = view.version === 2;
  await applyTracesView(
    {
      ...view,
      sqlMode: v2 && view.sqlMode === true,
      scope: v2 && isTracesScope(view.scope) ? view.scope : "all",
      groupBy: v2 && typeof view.groupBy === "string" ? view.groupBy : "",
      selectedFields: view.selectedFields ?? [],
    },
    true,
  );
};

/** Applies a stream, filter, window and mode in place, then runs unless only loading. */
const applyTracesView = async (view: TracesSavedView, run: boolean) => {
  const seq = ++savedViewApplySeq;
  const streamName = view.stream?.value;
  const streamChanged = streamName !== searchObj.data.stream.selectedStream.value;
  if (
    streamChanged &&
    !searchObj.data.stream.streamLists.some((s: any) => s.value === streamName)
  ) {
    toast({
      variant: "warning",
      message: t("traces.savedViewStreamMissing", { stream: streamName }),
    });
    return;
  }
  if (streamChanged) {
    searchObj.data.stream.selectedStream = { label: streamName, value: streamName };
    // Not onChangeStream: it runs a search of its own before the view is restored.
    await extractFields();
    if (seq !== savedViewApplySeq) return;
  }

  searchObj.data.datetime = { ...searchObj.data.datetime, ...view.datetime };
  await syncSavedViewDateTime(view.datetime);
  if (seq !== savedViewApplySeq) return;
  // SQL opens in the Spans view whatever view it was saved from; a recent search's text says whether it is SQL.
  const { view: searchMode } = normalizeTracesView(view.searchMode, {
    kind: "open",
    text: view.editorValue ?? "",
    sqlMode: view.sqlMode,
  });
  statementInTraces.value = false;
  // A recent search records no scope, so it keeps the current one.
  if (view.scope) searchObj.meta.scope = view.scope;
  if (view.groupBy !== undefined) {
    searchObj.meta.groupBy = view.groupBy;
    // A load without a run must not leave a table for another grouping on screen.
    if (searchObj.data.groupsRequest?.key !== view.groupBy) searchObj.data.groupsRequest = null;
  }
  searchBarRef.value?.setEditorValue?.(searchObj.data.editorValue);
  // The Traces list sorts by start time or duration only, which the normaliser already enforced.
  if (searchMode !== "traces" || ["start_time", "duration"].includes(view.sortBy)) {
    searchObj.meta.resultGrid.sortBy = view.sortBy;
  }
  searchObj.meta.resultGrid.sortOrder = view.sortOrder;

  // A zero-hit search never rebuilds the columns, so the view's columns are applied here.
  // A recent search records no columns, so its stream and view load their own.
  if (view.selectedFields) searchObj.data.stream.selectedFields = [...view.selectedFields];
  else loadLocalLogFilterField(searchMode);
  rebuildColumns();
  updatedLocalLogFilterField(searchMode);

  // getUrlQueryParams copies trace_id/span_id from the route, which would reopen a trace.
  const query = { ...router.currentRoute.value.query, tab: searchMode };
  delete query.trace_id;
  delete query.span_id;
  // The view replaces the stream, query and window, so none of them is the assistant's any more.
  if (assistantSet.value.size > 0) assistantSet.value = new Set();
  delete query[ASSISTANT_SET_QUERY_KEY];
  if (canWriteTracesUrl()) await router.replace({ query });
  if (seq !== savedViewApplySeq) return;

  if (
    !searchObj.meta.sqlMode &&
    view.editorValue &&
    searchObj.data.stream.selectedStreamFields.length
  ) {
    restoreFilters(view.editorValue);
  }
  if (streamChanged) refreshOpenFieldValues();
  if (run) runQueryFn();
};

const onRecentRestore = (entry: QueryHistoryEntry, when: RestoreTime, run: boolean) => {
  if (entry.source !== "traces") {
    void openRecentOnItsPage(router, entry, when, store.state.selectedOrganization.identifier, run);
    return;
  }
  const restore = tracesRestore(entry, when);
  const current = searchObj.data.datetime;
  const window = restore.window;
  void applyTracesView(
    {
      stream: { label: restore.stream, value: restore.stream },
      editorValue: restore.query,
      datetime: {
        type: window?.type ?? current.type,
        relativeTimePeriod:
          window?.type === "relative" ? window.period : current.relativeTimePeriod,
        startTime: window?.type === "absolute" ? window.startUs : current.startTime,
        endTime: window?.type === "absolute" ? window.endUs : current.endTime,
      },
      searchMode: restore.searchMode === "spans" ? "spans" : "traces",
      // A recent search is recorded only from a span or trace list run, so it restores the list.
      groupBy: "",
      sortBy: searchObj.meta.resultGrid.sortBy,
      sortOrder: searchObj.meta.resultGrid.sortOrder,
    },
    run,
  );
};

const streamChangeDialog = ref({ show: false, pendingStream: "", run: false });

const applyStreamChange = async (newStream: string, run = false) => {
  onAssistantSetCleared("stream");
  searchObj.data.stream.selectedStream = {
    label: newStream,
    value: newStream,
  };
  searchObj.data.query = "";
  searchObj.data.editorValue = "";
  clearSqlText();
  sqlTexts.filter = "";
  searchObj.data.resultGrid.currentPage = 0;
  streamChangeDialog.value.show = false;
  // With auto-run off no search writes the URL, and the catalog's Back and Forward follow the URL's stream.
  if (isAutoRunOff() && activeTab.value === "services-catalog" && canWriteTracesUrl()) {
    const query = {
      ...router.currentRoute.value.query,
      stream: newStream,
      query: b64EncodeUnicode(""),
    };
    delete query.columns;
    delete query.sort_by;
    delete query.sort_order;
    router.push({ query });
  }
  await onChangeStream(run);
};

watch(
  () => [router.currentRoute.value.name, router.currentRoute.value.query.stream] as const,
  async ([routeName, stream], [, previousStream]) => {
    if (routeName !== "traces" || !pageActive.value || !pageLoaded) return;
    // With auto-run off the picked stream is not in the URL yet, so an unchanged URL must not undo it.
    if (typeof stream !== "string") return;
    if (stream === previousStream && !isStreamPick("traces", stream)) return;
    if (stream === searchObj.data.stream.selectedStream.value) return;
    if (!searchObj.data.stream.streamLists.some((s: any) => s.value === stream)) return;
    const org = store.state.selectedOrganization.identifier;
    searchObj.data.stream.selectedStream = { label: stream, value: stream };
    const { query, sql_mode } = router.currentRoute.value.query;
    const text = typeof query === "string" ? b64DecodeUnicode(query) || "" : "";
    // A link names its own mode; SQL left on over an empty editor would run nothing.
    normalizeTracesView(searchObj.meta.searchMode, {
      kind: "open",
      text,
      sqlMode: sql_mode === "true",
    });
    await extractFields();
    if (
      !pageActive.value ||
      store.state.selectedOrganization.identifier !== org ||
      router.currentRoute.value.query.stream !== stream ||
      searchObj.data.stream.selectedStream.value !== stream
    )
      return;
    if (searchObj.data.editorValue && searchObj.data.stream.selectedStreamFields.length)
      restoreFilters(searchObj.data.editorValue);
    loadLocalLogFilterField(searchObj.meta.searchMode);
    rebuildColumns();
    if (
      activeTab.value !== "services-catalog" &&
      activeTab.value !== "service-graph" &&
      !isAutoRunOff()
    )
      runQueryFn(false);
  },
);

// The sidebar's own picker switches at once, as the old index list did; only links from other tabs ask first.
const onSidebarStreamChange = (newStream: string) => applyStreamChange(newStream);

const onChildStreamChangeRequest = (newStream: string, run = false) => {
  if (searchObj.data.editorValue?.trim()) {
    streamChangeDialog.value = { show: true, pendingStream: newStream, run };
  } else {
    applyStreamChange(newStream, run);
  }
};

// Drill down analyses the last search, so its stream pick always runs one.
const onDrillDownStreamChange = (newStream: string) => onChildStreamChangeRequest(newStream, true);

const showFields = computed(() => {
  return searchObj.meta.showFields;
});
const moveSplitter = computed(() => {
  return searchObj.config.splitterModel;
});

watch(
  () => searchObj.data.stream.selectedStream.value,
  (streamValue: string) => {
    if (streamValue) {
      saveTracesStream(store.state.selectedOrganization.identifier, streamValue);
    }
  },
);

watch(showFields, () => {
  if (searchObj.meta.showHistogram == true && searchObj.meta.sqlMode == false) {
    // Clear any existing timeout
    if (chartRedrawTimeout.value) {
      clearTimeout(chartRedrawTimeout);
    }
    chartRedrawTimeout.value = setTimeout(() => {
      // if (searchResultRef.value) searchResultRef.value?.reDrawChart();
    }, 100);
  }
  if (searchObj.config.splitterModel > 0) {
    searchObj.config.lastSplitterPosition = searchObj.config.splitterModel;
  }

  searchObj.config.splitterModel = searchObj.meta.showFields
    ? searchObj.config.lastSplitterPosition
    : 0;
});

watch(moveSplitter, () => {
  if (searchObj.meta.showFields == false) {
    searchObj.meta.showFields = searchObj.config.splitterModel > 0;
  }
});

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

// Auto-run in live mode is driven by explicit triggers at each user-intent
// handler (filter add/remove, manual date change, redirect, metrics brush), not
// by watching `searchObj.data.query`.

// Handler for service graph view traces event
const handleServiceGraphViewTraces = (data: any) => {
  // buildViewTracesFilter returns "" when the payload names no service, so the current filter stays.
  const filterQuery = buildViewTracesFilter(data);
  // The handoff writes filter text, never SQL, and its intent replaces any SQL text kept for Spans.
  normalizeTracesView(data.mode, { kind: "handoff", filter: filterQuery || null });
  statementInTraces.value = false;
  // As a link handoff does, the event lists every matching span, so a kept Scope or Group by would hide them.
  searchObj.meta.scope = "all";
  searchObj.meta.groupBy = "";
  searchBarRef.value?.setEditorValue?.(searchObj.data.editorValue);

  // Set the selected stream in dropdown
  if (data.stream) {
    searchObj.data.stream.selectedStream = {
      label: data.stream,
      value: data.stream,
    };
  }

  // Set the time range
  if (data.timeRange) {
    searchObj.data.datetime = {
      startTime: data.timeRange.startTime,
      endTime: data.timeRange.endTime,
      relativeTimePeriod: null,
      type: "absolute",
    };
  }

  // Run the query
  nextTick(() => {
    runQueryFn();
  });
};

/**
 * Handler for the services catalog `view-traces` event.
 *
 * Normalizes the payload (which may be a plain service name string for backward
 * compatibility, or a full object with `serviceName`, `serviceType`,
 * `resourceFilter`, etc.) and delegates to {@link handleServiceGraphViewTraces}
 * to populate the search bar and run the filtered traces query.
 *
 * @param data - Service name string (legacy) or structured filter object.
 *               Structured objects may include `serviceName`, `serviceType`,
 *               `operationName`, `nodeName`, `podName`, `callerService`,
 *               `resourceFilter`, `errorsOnly`, `minDurationMicros`,
 *               `maxDurationMicros`, `mode`, and `stream`.
 */
const handleServicesCatalogViewTraces = (data: string | Record<string, any>) => {
  // Normalize plain string to object then delegate to the full handler
  handleServiceGraphViewTraces(normalizeViewTracesPayload(data));
};

/**
 * Hydrate a bookmarkable filter handoff. `restoreUrlQueryParams` applies the
 * stream, time range and tab; this restores the prebuilt filter. A present but
 * empty `filter` clears the editor, so the handoff shows every span in range.
 */
const applyHandoffFilter = (): boolean => {
  const filter = router.currentRoute.value.query.filter;
  if (typeof filter !== "string") return false;

  // The handoff writes filter text, never SQL, and its intent replaces any SQL text kept for Spans.
  normalizeTracesView(searchObj.meta.searchMode, { kind: "handoff", filter });
  return true;
};

// Watch for active tab changes and update URL
watch(
  () => searchObj.meta.searchMode,
  async (mode) => {
    // A run in the new tab writes the tab itself; a write during it would cancel its history step.
    await runWrite;
    if (!canWriteTracesUrl() || mode !== searchObj.meta.searchMode) return;
    if (
      router.currentRoute.value.query.tab === mode &&
      router.currentRoute.value.query.search_mode === undefined
    ) {
      return;
    }
    const query = withoutClosedDrillDown({ ...router.currentRoute.value.query });
    delete query.search_mode;
    query.tab = mode;
    router.replace({ query });
  },
);

// ── Keyboard shortcuts ────────────────────────────────────────────────────
const tracesShortcuts = [
  {
    id: "tracesSearch",
    handler: () => searchData(),
  },
  {
    id: "tracesRefresh",
    handler: () => {
      if (isInputFocused()) return;
      searchData();
    },
  },
  {
    id: "tracesFocusQuery",
    handler: () => {
      // The traces query editor is Monaco — focus its inner textarea.
      const el = document.querySelector<HTMLElement>(
        '[data-test="logs-search-bar"] .monaco-editor textarea, [data-test="logs-search-bar"] textarea',
      );
      el?.focus();
    },
  },
  {
    id: "tracesCopyUrl",
    // The shortcut copies without the Share button, so it applies the button's gate itself.
    handler: () => {
      if (tracesQueryNotRun(searchObj)) {
        toast({ variant: "warning", message: t("search.autoRunPersistNeedsRun") });
        return;
      }
      copyTracesUrl(t);
    },
  },
  {
    id: "tracesNextRow",
    handler: (e?: KeyboardEvent) => {
      if (activeTab.value === "search") searchResultRef.value?.stepTraceRow?.(1, !!e?.repeat);
    },
  },
  {
    id: "tracesPrevRow",
    handler: (e?: KeyboardEvent) => {
      if (activeTab.value === "search") searchResultRef.value?.stepTraceRow?.(-1, !!e?.repeat);
    },
  },
];
useShortcuts(tracesShortcuts, undefined, { active: pageActive });
</script>

<style scoped>
/* keep(scrollbar): a child component's native scrollbar cannot be styled with utilities. */
.tracePage :deep(#tracesSearchGridComponent:hover::-webkit-scrollbar) {
  height: 0.8125rem;
  width: 0.8125rem;
}

.tracePage :deep(#tracesSearchGridComponent::-webkit-scrollbar-track) {
  -webkit-box-shadow: inset 0 0 0.375rem color-mix(in srgb, var(--color-black) 30%, transparent);
  border-radius: 0.625rem;
}

.tracePage :deep(#tracesSearchGridComponent::-webkit-scrollbar-thumb) {
  border-radius: 0.625rem;
  -webkit-box-shadow: inset 0 0 0.375rem color-mix(in srgb, var(--color-black) 50%, transparent);
}
</style>
