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
  <div data-test="traces-search-result" class="h-full overflow-hidden">
    <div class="bg-card-glass-bg @container/results flex h-full flex-col overflow-hidden">
      <!-- Scope and Group by need about 64rem on one row, so the bar splits into two rows sooner while they show. -->
      <div
        v-if="showHeader"
        data-test="traces-section-header"
        class="border-border-default relative flex min-h-9 shrink-0 flex-wrap items-center gap-y-1 border-b px-[0.4rem]! py-0.5"
      >
        <!-- Field panel toggle — same style as logs page -->
        <OButton
          variant="outline"
          size="icon-xs-sq"
          class="me-1.5 shrink-0"
          data-test="traces-search-field-list-collapse-btn"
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
                ? t('traces.openFields')
                : searchObj.meta.showFields
                  ? t('traces.collapseFields')
                  : t('traces.openFields')
            "
            side="bottom"
          />
        </OButton>

        <!-- Left: count chips -->
        <OTag
          v-if="sqlRowsOnly"
          data-test="traces-sql-rows-count"
          type="logsResultChip"
          value="neutral"
          class="me-2.5 tabular-nums"
          :aria-busy="sqlRowsLoading ? 'true' : undefined"
        >
          <template v-if="sqlRowsLoading">
            <OSkeleton
              type="text"
              animation="none"
              class="w-11"
              data-test="traces-sql-rows-count-skeleton"
              aria-hidden="true"
            />
            <span class="sr-only">{{ t("common.loading") }}</span>
          </template>
          <span v-else class="transition-opacity" :class="{ 'opacity-60': headerDimmed }">
            {{ sqlRowsLabel }}
          </span>
        </OTag>
        <OInlineNotice
          v-else-if="countUnavailable"
          variant="warning"
          class="me-2.5"
          :text="t('traces.results.countUnavailable')"
          data-test="traces-count-unavailable-note"
        />
        <OTag
          v-else
          data-test="traces-count-badge"
          type="logsResultChip"
          value="neutral"
          class="me-2.5 tabular-nums"
          :aria-busy="countState.loading ? 'true' : undefined"
        >
          <template v-if="countState.loading">
            <OSkeleton
              type="text"
              animation="none"
              class="w-11"
              data-test="traces-count-skeleton"
              aria-hidden="true"
            />
            <span class="sr-only">{{ t("common.loading") }}</span>
            <span aria-hidden="true">{{ countNoun }}</span>
          </template>
          <span v-else class="transition-opacity" :class="{ 'opacity-60': headerDimmed }">
            {{ countLabel }}
          </span>
        </OTag>
        <OTag
          v-if="shownErrorCount > 0"
          data-test="traces-error-count-badge"
          type="logsResultChip"
          value="error"
          :clickable="!searchObj.meta.sqlMode"
          class="tabular-nums transition-opacity"
          :class="[
            showErrorOnly
              ? 'bg-badge-error-solid-bg! text-badge-error-solid-text!'
              : 'bg-error-tag-bg! text-error-tag-text!',
            { 'opacity-60': headerDimmed },
          ]"
          :aria-disabled="regionBusy ? 'true' : undefined"
          @click="!searchObj.meta.sqlMode && toggleErrorOnly()"
        >
          {{
            `${formatLargeNumber(shownErrorCount)} ${searchObj.meta.searchMode === "traces" ? t("traces.errorTraces") : t("traces.errorSpans")}`
          }}
          <OTooltip
            :content="
              searchObj.meta.sqlMode
                ? t('traces.sqlMode.putConditionInWhere')
                : showErrorOnly
                  ? t('traces.clearErrorFilter')
                  : t('traces.filterByErrors')
            "
            side="bottom"
          />
          <template v-if="!searchObj.meta.sqlMode" #trailing>
            <OIcon name="filter-alt" size="xs" class="shrink-0" />
          </template>
        </OTag>
        <span
          v-if="sqlInfo && searchObj.data.queryResults?.rowLimitCut === true"
          class="text-warning ms-1 inline-flex shrink-0 cursor-help"
          tabindex="0"
          data-test="traces-sql-partial-icon"
        >
          <OIcon name="warning" size="sm" />
          <OTooltip :content="t('traces.sqlMode.partialResults')" side="top" align="center" />
        </span>
        <div
          v-if="spanControlsShown"
          class="flex shrink-0 items-center gap-2"
          data-test="traces-search-result-span-controls"
        >
          <span class="ms-2.5 flex h-4 items-center" aria-hidden="true">
            <OSeparator vertical />
          </span>
          <TracesScopeSelect
            :model-value="searchObj.meta.scope"
            :has-parent-column="!!searchObj.data.stream.hasParentColumn"
            @update:model-value="(scope) => $emit('update:scope', scope)"
          />
          <TracesGroupBySelect
            :model-value="searchObj.meta.groupBy"
            :fields="groupByFields"
            :count="groupsShown ? groupsCount : null"
            @update:model-value="(field) => $emit('update:groupBy', field)"
          />
        </div>

        <div
          class="hidden basis-full max-md:hidden!"
          :class="spanControlsShown ? '@max-[64rem]/results:block' : '@max-[58rem]/results:block'"
          aria-hidden="true"
          data-test="traces-search-result-header-break"
        />
        <div
          class="flex min-w-0 flex-1 items-center px-2"
          :class="
            spanControlsShown ? '@max-[64rem]/results:flex-none' : '@max-[58rem]/results:flex-none'
          "
        >
          <ORegionStatus
            :noun="regionNoun"
            :elapsed-seconds="region.elapsedSeconds.value"
            data-test="traces-search-result-long-wait"
          />
        </div>

        <div
          class="me-1 flex min-w-0 items-center justify-end max-md:min-w-20"
          :class="
            spanControlsShown
              ? '@max-[64rem]/results:flex-1 @min-[64rem]/results:min-w-33'
              : '@max-[58rem]/results:flex-1 @min-[58rem]/results:min-w-33'
          "
          data-test="traces-search-result-data-age"
        >
          <div
            class="border-card-glass-border rounded-default inline-flex h-6 min-w-0 items-center border px-1"
          >
            <ORefreshButton
              size="inset"
              :last-run-at="searchObj.meta.lastRunAt"
              :failed-at="searchObj.meta.refreshFailedAt"
              :loading="regionBusy"
              :spinner="false"
              data-test="traces-search-result-refresh"
              @click="$emit('run-query')"
            />
          </div>
        </div>
        <!-- Same affordance as the logs table: a long operation name is often
             the widest thing on a row, and clipping it hides the part that
             distinguishes one trace or span from the next. -->
        <OButton
          variant="outline"
          size="icon-chip"
          :active="searchObj.meta.resultGrid.wrapCells"
          @click.stop="toggleWrapCells"
          data-test="traces-search-result-wrap-btn"
        >
          <OIcon name="wrap-text" size="sm" />
          <OTooltip :content="t('search.messageWrapContent')" />
        </OButton>
        <div
          v-if="pagerShown && !groupsShown"
          class="ms-auto flex shrink-0 items-center transition-opacity"
          :class="{ 'opacity-60': pagerInert }"
          :aria-disabled="regionBusy ? 'true' : undefined"
          data-test="traces-search-result-pager-group"
        >
          <OSelect
            :model-value="searchObj.meta.resultGrid.rowsPerPage"
            :options="rowsPerPageOptions"
            class="select-pagination ms-1 me-1 mt-0!"
            size="sm"
            :searchable="false"
            data-test="traces-search-result-records-per-page"
            :aria-label="t('search.recordsPerPage')"
            @update:model-value="changeRowsPerPage"
          />
          <OPagination
            :model-value="searchObj.data.resultGrid.currentPage + 1"
            :max="totalPages"
            class="paginator-section float-right mt-0! min-w-54 justify-end"
            data-test="traces-search-result-pagination"
            @update:model-value="(page: number) => changePage(page)"
          />
        </div>
      </div>

      <!-- Combined scroll area: RED metrics + trace list scroll together.
           This is the single vertical scroller — the trace table delegates its
           virtualizer here (via :scroll-el) so it doesn't add a nested one. -->
      <div
        ref="scrollContainerRef"
        class="bg-card-glass-solid flex-1 overflow-auto"
        :data-test="pending ? 'traces-search-loading' : undefined"
        v-bind="region.regionAttrs.value"
        @scroll.passive="rememberScrollTop"
      >
        <!-- ════════════════════ RED Metrics Section ════════════════════ -->
        <TracesMetricsDashboard
          v-show="searchObj.meta.showHistogram && !resultListEmpty"
          v-if="searchObj.data.stream.selectedStream.value && searchObj.searchApplied"
          ref="metricsDashboardRef"
          class="sticky start-0 z-1"
          :streamName="searchObj.data.stream.selectedStream.value"
          :timeRange="{
            startTime: searchObj.data.datetime.startTime,
            endTime: searchObj.data.datetime.endTime,
          }"
          :filter="searchObj.data.editorValue"
          :show="searchObj.searchApplied && !searchObj.data.errorMsg?.trim()?.length"
          :ai-enabled="aiEnabled"
          @time-range-selected="onMetricsTimeRangeSelected"
          @editor-filter-set="onMetricsEditorFilterSet"
          @editor-filter-run="onMetricsEditorFilterRun"
          @send-to-ai-chat="$emit('send-to-ai-chat', $event)"
          @drill-down-analyzing="$emit('drill-down-analyzing', $event)"
          @drill-down-active="$emit('drill-down-active', $event)"
          :drill-down-pending="drillDownPending"
          @show-spans="$emit('metrics:show-spans', $event)"
          @group-by="$emit('metrics:group-by', $event)"
          @request:stream-change="$emit('request:stream-change', $event)"
        />
        <TracesMetricsPlaceholder v-else-if="pending && searchObj.meta.showHistogram" />

        <OBanner
          v-if="histogramLoss"
          variant="warning"
          dense
          class="mx-1 my-1"
          data-test="traces-sql-histogram-loss-warning"
        >
          {{ t("traces.sqlMode.histogramLossWarning") }}
        </OBanner>
        <div
          v-if="!searchObj.loading && searchObj.data.functionError"
          role="alert"
          class="bg-status-warning-bg text-status-warning-text sticky start-0 text-xs"
          data-test="traces-search-result-function-error"
        >
          <OCollapsible
            variant="sidebar"
            :label="t('search.functionErrorLabel')"
            data-test="traces-function-error-toggle"
          >
            <pre class="px-page-edge m-0 pb-2 break-words whitespace-pre-wrap">{{
              searchObj.data.functionError
            }}</pre>
          </OCollapsible>
        </div>
        <OEmptyState
          v-if="matchAllFix"
          illustration="trace"
          size="hero"
          :hide-action="true"
          data-test="traces-sql-match-all-empty"
        >
          <template #title>{{ t("traces.sqlMode.matchAllEmpty.title") }}</template>
          <template #description>{{
            hasFullTextFields === false
              ? t("traces.sqlMode.matchAllEmpty.description")
              : t("traces.sqlMode.matchAllEmpty.descriptionNoMatch")
          }}</template>
          <template #actions>
            <EmptyStateActionCard
              icon="search"
              :label="t('traces.sqlMode.matchAllEmpty.searchOneField')"
              :sublabel="
                t('traces.sqlMode.matchAllEmpty.searchOneFieldDesc', { call: matchAllFix.call })
              "
              data-test="traces-sql-match-all-fix-card"
              @click="$emit('run-sql', matchAllFix.sql)"
            />
          </template>
          <template v-if="$slots['ai-door']" #extra>
            <div class="flex justify-center">
              <slot name="ai-door" />
            </div>
          </template>
        </OEmptyState>
        <TracesSqlResultTable
          v-else-if="sqlShape !== 'spans'"
          :hits="hits"
          :columns="sqlColumns"
          :shape="sqlShape"
          :loading="searchObj.loading"
          :wrap="searchObj.meta.resultGrid.wrapCells"
          :scroll-el="scrollContainerRef"
          :offer-add-trace-id="offerAddTraceId"
          :trace-href="traceByIdHref"
          :cap-note="sqlCapNote"
          :opening-trace-id="openingTraceId"
          @open-trace="openTraceById"
          @locate-trace="locateTrace"
          @add-trace-id="$emit('add-trace-id')"
        />
        <TracesGroupsTable
          v-else-if="groupsShown"
          :request="searchObj.data.groupsRequest!"
          :sort="searchObj.meta.groupsSort"
          :columns="groupsColumns"
          :wrap="searchObj.meta.resultGrid.wrapCells"
          @update:sort="(sort) => (searchObj.meta.groupsSort = sort)"
          @open-group="(term: string) => $emit('open-group', term)"
          @update:count="(count: number | null) => (groupsCount = count)"
          @update:loading="(busy: boolean) => (groupsLoading = busy)"
          @update:fetching="$emit('groups-fetching', $event)"
        />
        <TracesSearchResultList
          v-else
          ref="searchResultListRef"
          :hits="hits"
          :wrap="searchObj.meta.resultGrid.wrapCells"
          :scroll-el="scrollContainerRef"
          :loading="searchObj.loading || pending"
          :search-performed="searchPerformed"
          :total="searchObj.data.queryResults.total"
          :error-count="searchObj.data.queryResults.errorCount"
          :show-header="showHeader"
          :current-page="searchObj.data.resultGrid.currentPage + 1"
          :rows-per-page="searchObj.meta.resultGrid.rowsPerPage"
          :show-pagination="
            (searchObj.meta.resultGrid.showPagination || (countUnavailable && totalPages > 1)) &&
            !countPending
          "
          :page-count="countUnavailable ? totalPages : undefined"
          :sort-by="searchObj.meta.resultGrid.sortBy"
          :sort-order="searchObj.meta.resultGrid.sortOrder"
          :search-mode="searchObj.meta.searchMode"
          :stream-doc-time-range="streamDocTimeRange"
          :query-window-us="queryWindowUs"
          :row-href="traceDetailsHref"
          @row-click="expandRowDetail"
          @open-in-new-tab="openTraceInNewTab"
          @page-change="(page: number) => changePage(page)"
          @cross-page="(page: number) => changePage(page, { fromCrossing: true })"
          @rows-per-page-change="changeRowsPerPage"
          @sort-change="changeSortBy"
          @remove-filter="$emit('remove-filter')"
          @jump-to-stream-data="(from, to) => $emit('jump-to-stream-data', from, to)"
        />
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type PropType,
} from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";

import useTraces from "../../composables/useTraces";
import useBreakpoint from "@/composables/useBreakpoint";
import { useRouter } from "vue-router";
import TracesSearchResultList from "./components/TracesSearchResultList.vue";
import TracesSqlResultTable from "./components/TracesSqlResultTable.vue";
import TracesGroupsTable from "./components/TracesGroupsTable.vue";
import TracesScopeSelect from "./components/TracesScopeSelect.vue";
import TracesGroupBySelect from "./components/TracesGroupBySelect.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import { buildGroupsColumns } from "./composables/tracesGroupsColumns";
import { buildResultColumns, fillLastColumn } from "./composables/useTracesTableColumns";
import {
  analyzeTracesSql,
  canAddTraceId,
  groupsByTraceIdOnly,
  histogramLosesSpans,
  isRowQuery,
  matchAllToStrMatch,
  MATCH_ALL_FALLBACK_FIELD,
  openEndedPageCount,
  resultKeys,
  resultShape,
  sqlSpanStream,
  type TracesSqlShape,
} from "@/utils/traces/tracesSql";
import { formatLargeNumber } from "../../utils/zincutils";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useLocalWrapTracesContent } from "@/utils/storage";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OPagination from "@/lib/navigation/Pagination/OPagination.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import TracesMetricsPlaceholder from "./metrics/TracesMetricsPlaceholder.vue";
import ORegionStatus from "@/lib/feedback/RegionStatus/ORegionStatus.vue";
import { useRegionLoading } from "@/lib/feedback/RegionStatus/useRegionLoading";
import { resultText, type RegionNoun } from "@/lib/feedback/RegionStatus/regionText";
import { useSettledValue } from "@/composables/useSettledValue";
import { formatRefreshFailed } from "@/utils/formatters";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import { allNullColumns } from "@/utils/traces/tracesSqlErrors";
import { isGroupableField } from "@/utils/traces/tracesGroups";
import { useExemplarTraceLookup } from "@/composables/dashboard/useExemplarTraceLookup";
import type { TraceVerdict } from "@/ts/interfaces/exemplars";
import { traceQueryWindow } from "@/utils/rum/traceWindow";

export default defineComponent({
  name: "SearchResult",
  components: {
    ORefreshButton,
    OButton,
    OTooltip,
    OSelect,
    OPagination,
    OTag,
    OBanner,
    OCollapsible,
    OSkeleton,
    OInlineNotice,
    ORegionStatus,
    TracesSearchResultList,
    TracesSqlResultTable,
    TracesGroupsTable,
    TracesScopeSelect,
    TracesGroupBySelect,
    OSeparator,
    OEmptyState,
    EmptyStateActionCard,
    TracesMetricsPlaceholder,
    TracesMetricsDashboard: defineAsyncComponent({
      // Its charts load as chunks of their own, so they load with it and the placeholder stays until they can draw.
      loader: () =>
        Promise.all([
          import("./metrics/TracesMetricsDashboard.vue"),
          import("@/views/Dashboards/RenderDashboardCharts.vue"),
          import("@/components/dashboards/panels/ChartRenderer.vue"),
        ]).then(([dashboard]) => dashboard),
      loadingComponent: TracesMetricsPlaceholder,
      delay: 0,
    }),
    OIcon,
  },
  props: {
    /** The stream list is still loading: draw the final layout with its loaders, no data yet. */
    pending: {
      type: Boolean,
      default: false,
    },
    showErrorOnly: {
      type: Boolean,
      default: false,
    },
    aiEnabled: {
      type: Boolean,
      default: false,
    },
    streamDocTimeRange: {
      type: Object as PropType<{ min: number; max: number }>,
      default: undefined,
    },
    queryWindowUs: {
      type: Object as PropType<{ start: number; end: number }>,
      default: undefined,
    },
    /** Drill down was picked before this view had a search; the dashboard opens it once mounted. */
    drillDownPending: {
      type: Boolean,
      default: false,
    },
    /** Null while the stream's settings are unknown. */
    hasFullTextFields: {
      type: Boolean as PropType<boolean | null>,
      default: null,
    },
  },
  emits: [
    "update:scroll",
    "update:datetime",
    "update:sort",
    "remove:searchTerm",
    "search:timeboxed",
    "get:traceDetails",
    "metrics:editor-filter-set",
    "metrics:editor-filter-run",
    "run-query",
    "remove-filter",
    "jump-to-stream-data",
    "error-only-toggled",
    "send-to-ai-chat",
    "open-mobile-fields",
    "add-trace-id",
    "run-sql",
    "open-group",
    "update:scope",
    "update:groupBy",
    "drill-down-analyzing",
    "drill-down-active",
    "metrics:show-spans",
    "metrics:group-by",
    "request:stream-change",
    "groups-fetching",
  ],
  methods: {
    toggleErrorOnly() {
      if (this.regionBusy) return;
      this.$emit("error-only-toggled", !this.showErrorOnly);
    },
    closeColumn(col: any) {
      const RGIndex = this.searchObj.data.resultGrid.columns.indexOf(col.name);
      this.searchObj.data.resultGrid.columns.splice(RGIndex, 1);

      const SFIndex = this.searchObj.data.stream.selectedFields.indexOf(col.name);

      this.searchObj.data.stream.selectedFields.splice(SFIndex, 1);
      this.searchObj.organizationIdentifier = this.store.state.selectedOrganization.identifier;
      this.updatedLocalLogFilterField();
    },
    onTimeBoxed(obj: any) {
      this.searchObj.meta.showDetailTab = false;
      this.searchObj.data.searchAround.indexTimestamp = obj.key;
      this.$emit("search:timeboxed", obj);
    },
  },
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const store = useStore();
    const router = useRouter();
    const { isMobile } = useBreakpoint();

    const { searchObj, updatedLocalLogFilterField, patchUrlViewState, tracesParser } = useTraces();

    const metricsDashboardRef: any = ref(null);

    // Single vertical scroll container for the results area. Delegated to the
    // trace table's virtualizer (:scroll-el) so the table doesn't render its own
    // nested scrollbar — fixes the double-scrollbar on the traces page.
    const scrollContainerRef = ref<HTMLElement | null>(null);

    // Keep-alive detaches the DOM before onDeactivated runs, and a detached element reads scrollTop 0.
    let savedScrollTop = 0;
    let restoringScroll = false;
    const rememberScrollTop = () => {
      if (!restoringScroll && scrollContainerRef.value?.isConnected) {
        savedScrollTop = scrollContainerRef.value.scrollTop;
      }
    };
    onDeactivated(() => {
      restoringScroll = true;
    });
    onActivated(async () => {
      await nextTick();
      // The virtualized rows lay out in the next frame; before that the offset would clamp short.
      requestAnimationFrame(() => {
        if (scrollContainerRef.value) scrollContainerRef.value.scrollTop = savedScrollTop;
        restoringScroll = false;
      });
    });

    onMounted(() => {
      // Restore the wrap choice: a preference that resets on every reload is
      // not much of a preference.
      searchObj.meta.resultGrid.wrapCells = useLocalWrapTracesContent() === "true";
    });

    // A failed run leaves the age where it was, so kept rows never read as fresh.
    watch(
      () => searchObj.loading,
      (loading, wasLoading) => {
        if (
          wasLoading &&
          !loading &&
          searchObj.searchApplied &&
          !searchObj.meta.refreshFailedAt &&
          !searchObj.data.errorMsg?.trim()?.length
        ) {
          searchObj.meta.lastRunAt = Date.now();
        }
      },
    );

    const pageTimeRange = () => ({
      from: searchObj.data.datetime.startTime,
      to: searchObj.data.datetime.endTime,
    });

    const traceTimeRange = (props: any) => {
      // Typed SQL may leave the span times out, so the trace is looked up in the page's range.
      if (searchObj.meta.searchMode === "spans" && !props.start_time) return pageTimeRange();
      if (searchObj.meta.searchMode === "spans") {
        // start_time / end_time are nanoseconds in raw span rows — convert to µs
        const spanStart = Math.floor((props.start_time || 0) / 1000);
        const spanEnd = Math.ceil((props.end_time || props.start_time || 0) / 1000);
        return { from: spanStart - 60_000_000, to: spanEnd + 3_600_000_000 };
      }
      return { from: props.trace_start_time, to: props.trace_end_time };
    };

    // SQL can read another stream than the stream box, so its trace lives there.
    const sqlStream = computed(() => {
      const sql = searchObj.data.queryResults?.sql;
      if (searchObj.meta.searchMode !== "spans" || typeof sql !== "string") return null;
      return sqlSpanStream(sql, tracesParser.value);
    });
    const traceStream = () => sqlStream.value ?? router.currentRoute.value.query.stream;

    const traceDetailsLocation = (props: any, from: number, to: number) => ({
      name: "traceDetails",
      query: {
        stream: traceStream(),
        trace_id: props.trace_id,
        ...(searchObj.meta.searchMode === "spans" ? { span_id: props.span_id } : {}),
        from,
        to,
        org_identifier: store.state.selectedOrganization.identifier,
      },
    });

    const traceDetailsHref = (row: any) => {
      const { from, to } = traceTimeRange(row);
      return router.resolve(traceDetailsLocation(row, from, to)).href;
    };

    const traceByIdLocation = (row: any, from: number, to: number) => {
      return {
        name: "traceDetails",
        query: {
          stream: traceStream(),
          trace_id: row.trace_id,
          from,
          to,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      };
    };

    const traceLookup = useExemplarTraceLookup();
    onBeforeUnmount(traceLookup.dispose);

    // A trace can run past the page range, so a located trace opens where it ran; anything else opens the page range.
    const windowFromVerdict = (verdict: TraceVerdict | undefined) => {
      const page = pageTimeRange();
      if (verdict?.state !== "found" || verdict.stream !== traceStream()) return page;
      const window = traceQueryWindow(
        { start_time: verdict.startUs, end_time: verdict.endUs },
        page.from,
        page.to,
      );
      return { from: window.startTime, to: window.endTime };
    };

    const traceRowWindow = async (row: any): Promise<{ from: number; to: number }> => {
      const firstSeenUs = Number(row?.first_seen);
      if (!row?.trace_id || !Number.isFinite(firstSeenUs) || firstSeenUs <= 0)
        return pageTimeRange();
      return windowFromVerdict(await traceLookup.lookup(String(row.trace_id), firstSeenUs / 1000));
    };

    // The href is read on render, so a lookup started on hover moves a new-tab open to the located window.
    const traceByIdHref = (row: any) => {
      const { from, to } = windowFromVerdict(traceLookup.peek(String(row?.trace_id ?? "")));
      return router.resolve(traceByIdLocation(row, from, to)).href;
    };

    const locateTrace = (row: any) => {
      void traceRowWindow(row);
    };

    const openingTraceId = ref("");
    const openTraceById = async (row: any) => {
      if (openingTraceId.value) return;
      openingTraceId.value = String(row?.trace_id ?? "");
      try {
        const { from, to } = await traceRowWindow(row);
        // The URL write is debounced; Back restores what this entry holds, so it must land before leaving.
        await patchUrlViewState();
        router.push(traceByIdLocation(row, from, to));
      } finally {
        openingTraceId.value = "";
      }
    };

    const openTraceInNewTab = (row: any) => {
      window.open(traceDetailsHref(row), "_blank", "noopener");
    };

    const expandRowDetail = async (props: any) => {
      searchObj.meta.resultGrid.navigation.lastOpenedId =
        searchObj.meta.searchMode === "spans" ? props.span_id : props.trace_id;
      const { from, to } = traceTimeRange(props);

      // The URL write is debounced; Back restores what this entry holds, so it must land before leaving.
      await patchUrlViewState();
      router.push(traceDetailsLocation(props, from, to));

      emit("get:traceDetails", props);
    };

    const onMetricsTimeRangeSelected = (range: { start: number; end: number }) => {
      emit("update:datetime", {
        start: range.start,
        end: range.end,
      });
    };

    const onMetricsEditorFilterSet = (text: string) => {
      emit("metrics:editor-filter-set", text);
    };

    const onMetricsEditorFilterRun = (text: string) => {
      emit("metrics:editor-filter-run", text);
    };

    const getDashboardData = () => {
      metricsDashboardRef?.value?.loadDashboard?.();
    };

    // -----------------------------------------------------------------------
    // Pagination
    // -----------------------------------------------------------------------
    const hits = computed<any[]>(() => searchObj.data.queryResults?.hits ?? []);

    const resultTotal = computed<number>(() =>
      Number(searchObj.data.queryResults?.total ?? hits.value.length),
    );

    // Results carry the SQL they ran, so a staged edit never reshapes the table; only the Spans view runs SQL.
    const sqlInfo = computed(() => {
      const sql = searchObj.data.queryResults?.sql;
      if (searchObj.meta.searchMode !== "spans") return null;
      return typeof sql === "string" && sql ? analyzeTracesSql(sql, tracesParser.value) : null;
    });
    const histogramLoss = computed(
      () => !!sqlInfo.value && histogramLosesSpans(searchObj.data.queryResults?.sql ?? ""),
    );
    const sqlRowsOnly = computed(() => !!sqlInfo.value && !isRowQuery(sqlInfo.value));
    const sqlKeys = computed(() =>
      sqlInfo.value
        ? resultKeys(hits.value, sqlInfo.value.selectNames, sqlInfo.value.selectExplicit)
        : [],
    );
    const sqlRowsLoading = computed(() => searchObj.loading && !hits.value.length);
    // Before any hit arrives, the select list decides the table, so span columns do not flash in first.
    const sqlShape = computed<TracesSqlShape>(() => {
      const info = sqlInfo.value;
      if (!info) return "spans";
      if (hits.value.length) return resultShape(sqlKeys.value, info.selectAll);
      if (searchObj.loading && !info.selectAll) return resultShape(info.selectNames, false);
      return "spans";
    });
    const sqlColumns = computed(() => {
      const hint = t("traces.sqlMode.maybeInAll", {
        column: store.state.zoConfig?.all_fields_name || "_all",
      });
      const hints = Object.fromEntries(
        allNullColumns(hits.value, sqlKeys.value).map((key) => [key, hint]),
      );
      return buildResultColumns(
        sqlKeys.value,
        hints,
        sqlInfo.value?.notDurationNames,
        hits.value,
        sqlInfo.value?.timeBucketNames,
      );
    });
    const offerAddTraceId = computed(
      () => sqlShape.value === "rows" && !!sqlInfo.value && canAddTraceId(sqlInfo.value),
    );
    // A result that fills its LIMIT is cut there; the note counts traces only when each row is one trace.
    const sqlCapNote = computed(() => {
      const limit = sqlInfo.value?.limit ?? null;
      if (limit === null || limit <= 0 || searchObj.loading || hits.value.length < limit) return "";
      // EXPLAIN returns plan rows, which its statement's LIMIT does not count.
      if (sqlInfo.value?.explain) return "";
      const perTrace =
        sqlShape.value === "traces" && groupsByTraceIdOnly(searchObj.data.queryResults?.sql ?? "");
      return t(
        perTrace ? "traces.sqlMode.firstTraces" : "traces.sqlMode.firstRows",
        { count: formatLargeNumber(limit) },
        limit,
      );
    });
    const sqlRowsLabel = computed(() =>
      t(
        "traces.sqlMode.rowsCount",
        { count: formatLargeNumber(hits.value.length) },
        hits.value.length,
      ),
    );

    const searchPerformed = computed(() =>
      Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "total"),
    );
    // match_all searches only full-text fields, so an empty result offers one field instead.
    // The rewrite reads the editor, so text typed after the run is kept.
    const matchAllFix = computed(() => {
      const sql = searchObj.data.queryResults?.sql;
      if (!sqlInfo.value || searchObj.loading || hits.value.length || !searchPerformed.value) {
        return null;
      }
      if (!matchAllToStrMatch(String(sql), MATCH_ALL_FALLBACK_FIELD)) return null;
      return matchAllToStrMatch(String(searchObj.data.editorValue ?? ""), MATCH_ALL_FALLBACK_FIELD);
    });

    const rowsPerPageOptions = [10, 25, 50, 100];

    const showHeader = computed(
      () =>
        props.pending ||
        !!(
          searchObj.data.stream.selectedStream.value &&
          !searchObj.data.errorMsg?.trim()?.length &&
          searchObj.searchApplied
        ),
    );

    // The Groups table stands for the list until the next run, which is what clears the request.
    const groupsShown = computed(
      () =>
        !!searchObj.data.groupsRequest &&
        searchObj.meta.searchMode === "spans" &&
        !searchObj.meta.sqlMode,
    );

    // An empty first page of a finished search leaves only the empty state, as Logs does; a chart selection keeps the panels so it can be undone.
    const resultListEmpty = computed(
      () =>
        searchPerformed.value &&
        !(searchObj.loading || props.pending) &&
        hits.value.length === 0 &&
        searchObj.data.resultGrid.currentPage === 0 &&
        !groupsShown.value &&
        (searchObj.meta.metricsRangeFilters?.size ?? 0) === 0,
    );

    // Scope and Group by narrow the filter's span list, so SQL mode and the Traces view have neither.
    const spanControlsShown = computed(
      () => searchObj.meta.searchMode === "spans" && !searchObj.meta.sqlMode,
    );

    // Field grouping adds header rows (label: true) between the fields; they name no column.
    const groupByFields = computed(() => [
      ...new Set(
        (searchObj.data.stream.selectedStreamFields ?? [])
          .filter((field: any) => !field.label && field.name)
          .map((field: any) => String(field.name))
          .filter((name: string) =>
            isGroupableField(name, store.state.zoConfig, searchObj.data.stream.fieldsInAll),
          ),
      ),
    ]);

    const groupsCount = ref<number | null>(null);
    const groupsLoading = ref(false);

    const groupsColumns = computed(() => {
      if (!groupsShown.value) return [];
      const cols = buildGroupsColumns(searchObj.data.groupsRequest?.key ?? "", t);
      fillLastColumn(cols, "");
      return cols;
    });

    // The count runs after the rows, so until it answers there is no total to show.
    const countPending = computed(() => searchObj.data.queryResults?.countPending === true);
    const regionBusy = computed(() => props.pending || searchObj.loading || countPending.value);
    // With no total the pager still pages, up to one page past a full one.
    const countUnavailable = computed(
      () => !countPending.value && searchObj.data.queryResults?.countFailed === true,
    );
    const regionNoun = computed<RegionNoun>(() => {
      if (groupsShown.value) return "groups";
      if (sqlRowsOnly.value) return "rows";
      return searchObj.meta.searchMode === "spans" ? "spans" : "traces";
    });
    const regionCount = computed(() => {
      if (groupsShown.value) return groupsCount.value ?? 0;
      return sqlRowsOnly.value ? hits.value.length : resultTotal.value;
    });

    // Another stream, mode or count kind (SQL rows vs matches) is another count, so its value is never kept.
    // A failed count with nothing kept has no total; the page size is not one.
    const countSettled = useSettledValue<{ total: number | null; errorCount: number }>(() => {
      const results = searchObj.data.queryResults;
      const busy = regionBusy.value;
      return {
        value: busy
          ? null
          : {
              total: results?.countFailed ? null : resultTotal.value,
              errorCount: Number(results?.errorCount ?? 0),
            },
        busy,
        key: `${searchObj.data.stream.selectedStream.value}|${searchObj.meta.searchMode}|${sqlRowsOnly.value}`,
      };
    });
    const countState = computed(() => countSettled.state.value);
    const headerDimmed = computed(() => countSettled.dimmed.value);
    const pagerShown = computed(
      () =>
        (searchObj.meta.resultGrid.showPagination ||
          countState.value.loading ||
          (countUnavailable.value && totalPages.value > 1)) &&
        !sqlRowsOnly.value,
    );
    const pagerInert = computed(() => headerDimmed.value || countState.value.loading);
    const shownTotal = computed(() => {
      const settled = countState.value.value;
      return settled ? settled.total : resultTotal.value;
    });
    const shownErrorCount = computed(() => countState.value.value?.errorCount ?? 0);

    const countText = (count: string, plural: number) =>
      searchObj.meta.searchMode === "spans"
        ? `${count} ${t("traces.spansFound")}`
        : t("traces.results.tracesWithMatchingSpan", { count }, plural);
    const countLabel = computed(() =>
      shownTotal.value === null
        ? countText(raw("—"), 2)
        : countText(formatLargeNumber(shownTotal.value), shownTotal.value),
    );
    // A blank count would be replaced by the plural number, so a space stands in and is trimmed.
    const countNoun = computed(() => countText(" ", 2).trim());

    // The pager keeps the last settled page count through a run, so it never shrinks to one page.
    const settledTotal = ref<number | null>(null);
    watch(
      () => [countPending.value, searchObj.data.queryResults?.total] as const,
      ([pending, total]) => {
        if (!pending && total != null) settledTotal.value = Number(total);
      },
      { immediate: true },
    );
    const totalPages = computed(() => {
      if (countUnavailable.value) {
        return openEndedPageCount(
          searchObj.data.resultGrid.currentPage + 1,
          searchObj.data.queryResults?.hits?.length ?? 0,
          searchObj.meta.resultGrid.rowsPerPage,
        );
      }
      const total = searchObj.data.queryResults?.total ?? settledTotal.value;
      return total && searchObj.meta.resultGrid.rowsPerPage
        ? Math.max(1, Math.ceil(total / searchObj.meta.resultGrid.rowsPerPage))
        : 1;
    });

    // Leaving the page cancels its search; that end must not be announced over the page now shown.
    let pageShown = true;
    onDeactivated(() => (pageShown = false));
    onActivated(() => (pageShown = true));
    // The Groups table loads its own rows after the main run, so the result waits for its count.
    const region = useRegionLoading({
      busy: () => regionBusy.value || (groupsShown.value && groupsLoading.value),
      noun: () => regionNoun.value,
      error: () =>
        pageShown && searchObj.meta.refreshFailedAt && searchObj.meta.lastRunAt
          ? formatRefreshFailed(t, {
              failedAt: searchObj.meta.refreshFailedAt,
              dataFrom: searchObj.meta.lastRunAt,
            })
          : null,
      result: () =>
        !pageShown || searchObj.data.errorMsg?.trim()?.length || props.pending
          ? null
          : groupsShown.value && groupsCount.value === null
            ? null
            : resultText(t, { count: regionCount.value, noun: regionNoun.value }),
    });

    const resetRowSelection = () => {
      const navigation = searchObj.meta.resultGrid.navigation;
      navigation.selectionActive = false;
      navigation.currentRowIndex = null;
      navigation.pendingPageSelection = null;
    };

    // Until the count settles the pager shows the previous run's page count, so a page picked from it may not exist.
    function changePage(page: number, options: { fromCrossing?: boolean } = {}) {
      if (options.fromCrossing ? searchObj.loading : regionBusy.value) return;
      if (!options.fromCrossing) resetRowSelection();
      searchObj.data.resultGrid.currentPage = page - 1;
      emit("update:scroll");
    }

    function changeRowsPerPage(val: SelectModelValue) {
      if (regionBusy.value) return;
      resetRowSelection();
      // rowsPerPageOptions are all numbers, so val is always a number here
      searchObj.meta.resultGrid.rowsPerPage = val as number;
      searchObj.data.resultGrid.currentPage = 0;
      emit("update:scroll");
    }

    function changeSortBy(sortBy: string, sortOrder: "asc" | "desc") {
      if (searchObj.loading) return;
      resetRowSelection();
      searchObj.meta.resultGrid.sortBy = sortBy;
      searchObj.meta.resultGrid.sortOrder = sortOrder;
      searchObj.data.resultGrid.currentPage = 0;
      emit("update:sort");
    }

    /** Persisted under its own key: the traces table and the logs table are
     *  different views, and wrapping one is not a request to wrap the other. */
    function toggleWrapCells() {
      searchObj.meta.resultGrid.wrapCells = !searchObj.meta.resultGrid.wrapCells;
      useLocalWrapTracesContent(searchObj.meta.resultGrid.wrapCells ? "true" : "false");
    }

    function openDrillDown() {
      metricsDashboardRef.value?.openDrillDown?.();
    }

    function cancelDrillDown() {
      metricsDashboardRef.value?.cancelDrillDown?.();
    }

    function closeDrillDown() {
      metricsDashboardRef.value?.closeDrillDown?.();
    }

    const toggleFieldList = () => {
      searchObj.meta.showFields = !searchObj.meta.showFields;
    };

    const searchResultListRef = ref<InstanceType<typeof TracesSearchResultList> | null>(null);
    const stepTraceRow = (direction: 1 | -1, isRepeat = false) =>
      searchResultListRef.value?.stepTraceRow(direction, isRepeat);

    return {
      t,
      store,
      isMobile,
      searchObj,
      updatedLocalLogFilterField,
      metricsDashboardRef,
      scrollContainerRef,
      expandRowDetail,
      traceDetailsHref,
      traceByIdHref,
      openTraceById,
      locateTrace,
      openingTraceId,
      histogramLoss,
      sqlInfo,
      sqlRowsOnly,
      sqlRowsLoading,
      sqlShape,
      sqlColumns,
      matchAllFix,
      offerAddTraceId,
      sqlCapNote,
      sqlRowsLabel,
      openTraceInNewTab,
      onMetricsTimeRangeSelected,
      onMetricsEditorFilterSet,
      onMetricsEditorFilterRun,
      getDashboardData,
      hits,
      searchPerformed,
      showHeader,
      countPending,
      countUnavailable,
      countState,
      countLabel,
      countNoun,
      headerDimmed,
      pagerShown,
      pagerInert,
      shownErrorCount,
      regionBusy,
      regionNoun,
      regionCount,
      region,
      rememberScrollTop,
      changePage,
      changeRowsPerPage,
      changeSortBy,
      rowsPerPageOptions,
      groupsShown,
      resultListEmpty,
      spanControlsShown,
      groupByFields,
      groupsCount,
      groupsLoading,
      groupsColumns,
      totalPages,
      openDrillDown,
      cancelDrillDown,
      closeDrillDown,
      toggleWrapCells,
      toggleFieldList,
      formatLargeNumber,
      searchResultListRef,
      stepTraceRow,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:opagination): reaches into the OPagination/OSelect-rendered
   button DOM to compress the pagination controls into the results toolbar. */
.paginator-section {
  line-height: 1.5rem;
  max-height: 2rem;
  border-radius: 0.5rem;
  padding: 0.125rem 0.25rem;
  background: color-mix(in srgb, var(--color-white) 10%, transparent);
  backdrop-filter: blur(0.625rem);
  margin-top: 0;
  overflow: visible;
}

.paginator-section :deep(.o-pagination__btn) {
  padding: 0.125rem 0.25rem !important;
  height: 1.5rem !important;
  min-height: 1.5rem !important;
  min-width: 1.5rem !important;
  font-size: var(--text-xs) !important;
  border-radius: 0.25rem !important;
  line-height: 1rem !important;
}

.paginator-section :deep(.o-pagination__btn svg) {
  width: 1rem !important;
  height: 1rem !important;
}

.select-pagination {
  position: relative;
  width: 4rem !important;
  height: 1.5rem !important;
  margin-top: 0;
}

.select-pagination :deep(button) {
  height: 1.5rem !important;
  min-height: 1.5rem !important;
  font-size: var(--text-xs) !important;
  padding-inline: 0.5rem !important;
}
</style>
