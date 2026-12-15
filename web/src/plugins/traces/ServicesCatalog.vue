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
  <div
    ref="catalogContainerRef"
    class="services-catalog bg-card-glass-bg relative flex h-full! flex-col overflow-hidden px-2.5"
  >
    <!-- Toolbar: stream selector (width-matched to the rail below) + search
         (width-matched to the table below) + status pills. The stream selector
         sits exactly above the 230px left rail; the search + pills group starts
         exactly at the table's left edge (no gap between the two columns), so
         the toolbar columns line up with the body columns. -->
    <div class="flex items-center py-2.5 max-xl:items-start">
      <!-- Stream selector — same 230px width as the left rail below it. -->
      <div data-test="services-catalog-stream-selector" class="w-rail flex-shrink-0">
        <OSelect
          :model-value="streamFilter"
          :options="availableStreams.map((s) => ({ label: raw(s), value: s }))"
          labelKey="label"
          valueKey="value"
          class="rounded-default w-full"
          :disabled="availableStreams.length === 0"
          @update:model-value="onStreamFilterChange"
        />
        <OTooltip
          v-if="availableStreams.length === 0"
          :content="t('traces.servicesCatalog.noStreamsDetected')"
        />
      </div>

      <!-- Search + pills group — occupies the table's column (everything right
           of the rail). A left pad adds breathing room after the stream
           selector while the column's outer edge still aligns to the table. -->
      <div class="flex min-w-0 flex-1 items-center gap-2 ps-2 max-xl:flex-wrap">
        <CatalogVersionControls
          v-if="versionsEnabled"
          :data="registry.data.value"
          :scopes="shownScopes"
          :state="registryState"
          :env="versionEnv"
          :verdict="versionVerdict"
          :no-env-stamps="noEnvStamps"
          :no-spans="noSpans"
          :env-counts="envCounts"
          :env-total="envCounts && loadedFor?.rows.length"
          @env="versionEnv = $event"
          @verdict="versionVerdict = $event"
        />
        <CatalogVersionNotice
          v-if="versionsEnabled"
          :data="registry.data.value"
          :scopes="shownScopes"
          :state="registryState"
          :env="versionEnv"
          :verdict="versionVerdict"
          @verdict="versionVerdict = $event"
          @refresh="registry.refetch()"
        />
        <!-- Search input — grows to fill, aligning to the table below. -->
        <div
          class="min-w-48 flex-[1_1_14rem] max-xl:order-last max-xl:min-w-40 max-xl:basis-full"
          data-test="services-catalog-filter-slot"
        >
          <OSearchInput
            v-model="filterText"
            :placeholder="t('traces.servicesCatalog.filterPlaceholder')"
            @update:model-value="onFilterEdited"
            clearable
            :debounce="300"
            class="w-full!"
            data-test="services-catalog-filter-input"
          />
        </div>
        <div
          ref="chipGroup"
          :class="
            versionsEnabled
              ? 'relative flex w-lg min-w-16 shrink items-center justify-end gap-2 max-xl:min-w-0 max-xl:flex-1'
              : 'contents'
          "
          data-test="services-catalog-chip-group"
        >
          <CatalogVersionControlsCounts
            v-if="versionsEnabled"
            :data="registry.data.value"
            :scopes="shownScopes"
            :reserve="reservedCounts"
            :state="registryState"
            :env="versionEnv"
            :folded="foldedKeys"
            @verdict="versionVerdict = $event"
          />
          <div
            v-if="!isLoading && services.length > 0"
            :class="[
              versionsEnabled ? 'contents' : 'flex flex-shrink-0 items-center gap-2',
              { invisible: otherStreamRows },
            ]"
            data-test="services-catalog-status-pills"
          >
            <div
              v-for="pill in healthPills"
              :key="pill.status"
              class="rounded-default inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1 text-xs font-medium whitespace-nowrap"
              :class="[
                HEALTH_PILL_CLASSES[pill.status],
                pill.count ? '' : 'invisible',
                foldedKeys.includes(pill.key) ? 'invisible absolute end-0' : '',
              ]"
              :data-fold-key="pill.key"
              :data-test="`services-catalog-pill-${pill.status}`"
            >
              <span>{{ pill.count }}</span>
              <span>{{ t(`traces.servicesCatalog.status.${pill.status}`) }}</span>
              <OTooltip>
                <template #content>
                  {{ t(`traces.servicesCatalog.status.${pill.status}`) }}:
                  {{ t(`traces.servicesCatalog.status.${pill.status}Threshold`) }}
                  {{ t("traces.servicesCatalog.legend.title").toLowerCase() }}
                </template>
              </OTooltip>
            </div>
          </div>
          <span
            v-if="versionsEnabled"
            ref="moreChip"
            :class="[
              'inline-flex shrink-0',
              foldedList.length ? '' : 'invisible absolute end-0',
              { invisible: otherStreamRows },
            ]"
            data-test="services-catalog-chips-more"
          >
            <OTag type="countChip" value="neutral" class="whitespace-nowrap">
              {{ t("serviceVersions.catalog.moreChips", { count: moreCount }, moreCount) }}
              <OTooltip :delay="300" max-width="28rem">
                <template #content>
                  <div class="space-y-1" data-test="services-catalog-chips-more-list">
                    <div v-for="chip in foldedList" :key="chip.key">{{ chip.label }}</div>
                  </div>
                </template>
              </OTooltip>
            </OTag>
          </span>
        </div>
      </div>
      <!-- Status legend -->
      <!-- <div
        class="ms-auto flex items-center gap-3 px-2.5 py-[0.325rem] rounded-default border border-card-glass-border"
        data-test="services-catalog-status-legend"
      >
        <span
          class="text-2xs font-bold text-text-heading whitespace-nowrap"
        >
          {{ t("traces.servicesCatalog.legend.title") }}
        </span>
        <div class="flex items-center gap-3.5">
          <div
            class="flex items-center gap-1.5"
            data-test="services-catalog-legend-healthy"
          >
            <span class="sc-legend-dot sc-legend-dot--healthy" />
            <span
              class="text-2xs font-semibold text-text-secondary"
              >{{ t("traces.servicesCatalog.status.healthy") }}</span
            >
            <span
              class="text-3xs text-text-label"
              >&lt;&nbsp;1%</span
            >
          </div>
          <div
            class="flex items-center gap-1.5"
            data-test="services-catalog-legend-degraded"
          >
            <span class="sc-legend-dot sc-legend-dot--degraded" />
            <span
              class="text-2xs font-semibold text-text-secondary"
              >{{ t("traces.servicesCatalog.status.degraded") }}</span
            >
            <span
              class="text-3xs text-text-label"
              >1&nbsp;–&nbsp;5%</span
            >
          </div>
          <div
            class="flex items-center gap-1.5"
            data-test="services-catalog-legend-warning"
          >
            <span class="sc-legend-dot sc-legend-dot--warning" />
            <span
              class="text-2xs font-semibold text-text-secondary"
              >{{ t("traces.servicesCatalog.status.warning") }}</span
            >
            <span
              class="text-3xs text-text-label"
              >5&nbsp;–&nbsp;10%</span
            >
          </div>
          <div
            class="flex items-center gap-1.5"
            data-test="services-catalog-legend-critical"
          >
            <span class="sc-legend-dot sc-legend-dot--critical" />
            <span
              class="text-2xs font-semibold text-text-secondary"
              >{{ t("traces.servicesCatalog.status.critical") }}</span
            >
            <span
              class="text-3xs text-text-label"
              >&gt;&nbsp;10%</span
            >
          </div>
        </div>
      </div> -->

      <div
        v-if="redInsightsEnabled"
        class="ms-2 flex h-8 w-28 shrink-0 items-center max-xl:w-12"
        data-test="services-catalog-insights-slot"
      >
        <span v-if="insights.length > 0" class="bg-status-warning-bg rounded-default inline-flex">
          <OPopover
            v-model:open="insightsOpen"
            align="end"
            :aria-label="t('traces.servicesCatalog.insights.title')"
          >
            <template #trigger>
              <OButton
                variant="ghost-warning"
                size="xs"
                icon-left="warning"
                :aria-label="insightsHint"
                data-test="services-catalog-insights"
              >
                <span class="max-xl:hidden" data-test="services-catalog-insights-label">{{
                  t(
                    "traces.servicesCatalog.insights.count",
                    { count: insights.length },
                    insights.length,
                  )
                }}</span
                ><span class="tabular-nums xl:hidden">{{ insights.length }}</span>
                <OTooltip :content="insightsHint" />
              </OButton>
            </template>
            <div class="flex max-h-80 flex-col overflow-y-auto py-1.5 text-xs">
              <div
                v-for="(entry, i) in insights"
                :key="entry.key"
                class="flex items-center gap-1.5 px-3 py-0.5 whitespace-nowrap"
                :data-test="`services-catalog-insight-entry-${i}`"
              >
                <span class="text-text-heading font-medium">{{ entry.service }}</span>
                <span class="text-text-secondary tabular-nums">{{
                  formatInsightTime(entry.timestampUs)
                }}</span>
                <span class="text-text-secondary">{{
                  t("traces.servicesCatalog.insights.scoreAboveThreshold", {
                    signal: t(`traces.servicesCatalog.insights.signals.${entry.signal}`),
                    percent: entry.deviationPercent.toFixed(1),
                  })
                }}</span>
                <OButton
                  variant="ghost-primary"
                  size="xs"
                  class="ms-auto"
                  :data-test="`services-catalog-insight-traces-${i}`"
                  @click="openInsightTraces(entry)"
                >
                  {{ t("traces.servicesCatalog.insights.viewTraces") }}
                </OButton>
                <OTooltip v-if="entry.folder && alertsLocked" :content="alertsLockedReason">
                  <span class="inline-flex">
                    <OButton
                      variant="ghost-primary"
                      size="xs"
                      disabled
                      icon-left="lock"
                      :data-test="`services-catalog-insight-charts-${i}`"
                    >
                      {{ t("traces.servicesCatalog.insights.viewCharts") }}
                    </OButton>
                  </span>
                </OTooltip>
                <OButton
                  v-else-if="entry.folder"
                  variant="ghost-primary"
                  size="xs"
                  :data-test="`services-catalog-insight-charts-${i}`"
                  @click="openInsightCharts(entry)"
                >
                  {{ t("traces.servicesCatalog.insights.viewCharts") }}
                </OButton>
              </div>
            </div>
          </OPopover>
        </span>
      </div>
      <!-- A real wrapper carries ms-2: OTableColumnToggle's root is a reka-ui
           DropdownMenuRoot that renders no DOM node, so a class on it is dropped. -->
      <div class="ms-2 flex shrink-0 items-center gap-2">
        <OTableColumnToggle
          :columns="tableColumns"
          :column-visibility="columnVisibility"
          @update:column-visibility="setColumnVisibility"
        />
      </div>
    </div>

    <!-- Body: left rail (entity-type filter) + table — mirrors the Dashboards
         folder-rail + table layout (panel bg + vertical separator, 230px). -->
    <div class="flex min-h-0 flex-1 max-md:flex-col">
      <!-- Left rail: the entity-type filter. Panel background + right border
           match FolderList.vue so the rail reads like the app's other left
           rails. The stream selector lives in the top toolbar alongside the
           search. -->
      <div
        class="w-rail bg-surface-panel border-border-default flex h-full shrink-0 flex-col gap-2 border-e py-2 max-md:h-auto max-md:w-full max-md:flex-row max-md:flex-wrap max-md:border-e-0 max-md:border-b"
      >
        <!-- Entity-type filter: All / Services / Datastores / Queues /
             External / RPC. A vertical nav rail — same OTabs pattern as the
             Dashboards folder list, so the active row shows the tint + primary
             text the app's other left rails use. Row = label left, total +
             unhealthy badge right. -->
        <div
          v-if="!isLoading && services.length > 0"
          class="catalog-type-filter overflow-y-auto px-1"
          :class="{ invisible: otherStreamRows }"
          data-test="services-catalog-type-rail"
        >
          <OTabs
            :orientation="isMobile ? 'horizontal' : 'vertical'"
            dense
            :model-value="typeFilter"
            data-test="services-catalog-type-filter"
            @update:model-value="(v) => onTypeFilterChange(v as string)"
          >
            <OTab
              v-for="cat in visibleTypeFilters"
              :key="cat"
              :name="cat"
              class="min-h-7"
              :data-test="`services-catalog-type-${cat}`"
            >
              <div class="flex w-full flex-nowrap items-center justify-between gap-2">
                <OTruncatedText class="flex-1 text-left">{{
                  t(`traces.servicesCatalog.types.${cat}`)
                }}</OTruncatedText>
                <span class="flex shrink-0 items-center gap-1">
                  <span class="text-text-tertiary tabular-nums">{{ categoryCounts[cat] }}</span>
                  <!-- Unhealthy count in a filled circle, colored by the tab's
                       worst status. Reads as "N problems", distinct from the
                       plain total to its left. Hover explains it. -->
                  <span
                    v-if="categoryUnhealthyCounts[cat] > 0"
                    class="text-3xs inline-flex h-[1.05rem] min-w-[1.05rem] items-center justify-center rounded-full px-1 leading-none font-semibold text-white"
                    :style="{ backgroundColor: tabStatusColorVar(cat) }"
                    :data-test="`services-catalog-type-unhealthy-${cat}`"
                  >
                    {{ categoryUnhealthyCounts[cat] }}
                    <OTooltip
                      :content="
                        t('traces.servicesCatalog.unhealthyTooltip', {
                          count: categoryUnhealthyCounts[cat],
                          status: t(`traces.servicesCatalog.status.${categoryWorstStatus[cat]}`),
                        })
                      "
                    />
                  </span>
                </span>
              </div>
            </OTab>
          </OTabs>
        </div>
      </div>

      <div
        v-if="!isLoading && loadError !== null"
        class="flex flex-1 items-center justify-center"
        data-test="services-catalog-error"
      >
        <OEmptyState
          size="hero"
          preset="load-error"
          :description="loadError"
          @action="loadServicesCatalog"
        />
      </div>

      <div
        v-else-if="filterEmpty"
        class="flex flex-1 flex-col items-center justify-center"
        data-test="services-catalog-filter-empty"
      >
        <OEmptyState
          preset="no-services-catalog"
          size="hero"
          filtered
          :title="t('serviceVersions.catalog.filterEmpty.title')"
          :description="filterEmptyText"
          @action="clearVersionFilters"
        />
      </div>

      <!-- Empty state (shown when not loading and no data) -->
      <div
        v-else-if="!isLoading && services.length === 0"
        class="flex flex-1 flex-col items-center justify-center"
        data-test="services-catalog-empty"
      >
        <ServicesCatalogNoDataState
          :no-trace-stream="streamsLoaded && availableStreams.length === 0"
          @jump-to-stream-data="(from, to) => emit('jump-to-stream-data', from, to)"
        />
      </div>

      <!-- Table — shared OTable (same component as the Dashboards list), so the
           header, rows, in-frame toolbar and footer (count + "Showing X–Y of N"
           + records-per-page + pager) all match. OTable owns pagination, so we
           feed it the full sorted list and it paginates internally. -->
      <div v-else class="h-full min-w-0 flex-1 max-md:h-auto max-md:min-h-0">
        <div
          ref="catalogTableBox"
          class="bg-card-glass-bg relative flex h-full flex-col"
          :style="scrollFadeBox"
        >
          <OTable
            class="min-h-0 flex-1"
            ref="oTableRef"
            :data="sortedServices"
            :columns="tableColumns"
            :column-visibility="shownColumnVisibility"
            row-key="id"
            :loading="isLoading || isSearching"
            :loading-reset-key="streamFilter"
            :row-height="versionsEnabled ? CATALOG_ROW_HEIGHT : undefined"
            :frame="false"
            :default-columns="false"
            :show-global-filter="false"
            :sort-by="sortBy"
            :sort-order="sortOrder"
            sorting="server"
            pagination="client"
            :page-size="rowsPerPage"
            :page-size-options="rowsPerPageOptions"
            :current-page="currentPage"
            :active-row-index="activeRowIndex"
            @update:current-page="currentPage = $event"
            @update:page-size="rowsPerPage = $event"
            table-id="services-catalog"
            data-test="services-catalog-table"
            @row-click="(row) => handleRowClick(row)"
            @sort-change="(p) => handleSortChange(p.column)"
          >
            <template #cell-version_env="{ row }"
              ><ServiceEnvChip
                v-if="row.versionScope"
                :identity="row.versionScope"
                :service="row.versionScope.service"
                :shown-env="chipEnv(row.versionScope, versionEnv)"
                :hide-key="catalogEnvColumn(versionEnv).hideKey"
              /><CatalogVersionsCell
                v-else-if="registryState === 'locked' && !row.infer_service_name"
                state="locked"
              /><span
                v-else-if="registryState === 'error' && !row.infer_service_name"
                class="text-text-muted text-xs"
                data-test="svcver-env-unavailable"
                >{{ raw("—")
                }}<OTooltip :content="t('serviceVersions.catalog.cellUnavailable')" /></span
              ><OSkeleton
                v-else-if="registryState === 'loading' && !row.infer_service_name"
                class="h-5 w-16"
                data-test="svcver-env-loading"
              /><span v-else class="text-text-muted text-xs" data-test="svcver-env-none"
                ><NotComparedMark v-if="cellReason(row)" :reason="cellReason(row)" /><template
                  v-else
                  >{{ raw("—") }}</template
                ></span
              ></template
            >
            <template #cell-version_where="{ row }"
              ><span v-if="row.place?.none" class="text-xs" data-test="svcver-where-none"
                ><NotComparedMark :reason="whereOutsideReason(t)" /></span
              ><span
                v-else-if="row.place"
                class="block truncate font-mono text-xs"
                :data-test="`svcver-where-${row.service_name}`"
                ><OTooltip overflow-only :content="raw(placeLabel(row.where_key || ''))" />{{
                  row.place.cluster
                }}<span v-if="row.place.cluster" class="text-text-muted">{{ raw(" · ") }}</span
                >{{ row.place.namespace
                }}<span
                  v-if="!row.place.cluster && !row.place.flat"
                  class="text-text-secondary font-sans"
                  >{{ raw(" ") }}{{ t("serviceVersions.catalog.noCluster") }}</span
                ></span
              ><span v-else class="text-text-muted text-xs" data-test="svcver-where-unreported"
                ><NotComparedMark v-if="cellReason(row)" :reason="cellReason(row)" /><template
                  v-else
                  >{{ raw("—") }}</template
                ></span
              ></template
            >
            <template #cell-version_verdict="{ row }">
              <CatalogVersionsCell
                :scope="row.versionScope"
                :state="row.infer_service_name ? 'ready' : registryState"
                :unavailable="versionUnavailable"
                :tracking="registry.data.value?.tracking"
                :explained="versionSummary.launchDay"
                :empty-reason="cellReason(row)"
                content="verdict"
              />
            </template>
            <template #cell-version_deployed="{ row }">
              <CatalogVersionsCell
                :scope="row.versionScope"
                :state="row.infer_service_name ? 'ready' : registryState"
                :unavailable="versionUnavailable"
                :empty-reason="cellReason(row)"
                content="deployed"
              />
            </template>
            <template v-if="footerNote" #footer-note
              ><span
                :class="rowsCapped ? 'text-status-warning-text' : ''"
                data-test="services-catalog-footer-note"
                >{{ footerNote }}</span
              ></template
            >
            <template #cell-service_versions="{ row }"
              ><CatalogVersionsCell
                :scope="row.versionScope"
                :state="row.infer_service_name ? 'ready' : registryState"
                :unavailable="versionUnavailable"
                :empty-reason="cellReason(row)"
            /></template>
            <!-- A row with no requests has no health to report -->
            <template #cell-status="{ row }">
              <span
                v-if="healthWithheld(row)"
                class="text-text-muted"
                :data-test="`services-catalog-status-none-${row.service_name}`"
                >{{ raw("—")
                }}<OTooltip
                  :content="
                    t(
                      row.total_requests === 0
                        ? 'serviceVersions.catalog.healthNoRequests'
                        : 'serviceVersions.catalog.healthNoTraffic',
                    )
                  "
              /></span>
              <OTag
                v-else
                type="serviceStatus"
                :value="row.status"
                :data-test="`services-catalog-status-${row.service_name}`"
              >
                {{ t(`traces.servicesCatalog.status.${row.status}`) }}
              </OTag>
            </template>

            <!-- Service name via TraceServiceCell -->
            <template #cell-service_name="{ row }">
              <div class="flex min-w-0 flex-col">
                <div class="flex min-w-0 items-center gap-1.5">
                  <TraceServiceCell
                    :item="row"
                    class="min-w-0 cursor-pointer"
                    :data-test="`services-catalog-service-link-${row.service_name}`"
                    @click.stop="handleRowClick(row)"
                  />
                  <span
                    v-if="row.infer_service_name && row.infer_service_system"
                    class="text-text-secondary max-w-24 shrink-0 truncate text-xs"
                    :title="row.infer_service_system"
                    data-test="services-catalog-service-system"
                    >{{ row.infer_service_system }}</span
                  >
                </div>
                <span
                  v-if="!row.infer_service_name && placeholderLine(row.service_name)"
                  class="text-text-secondary truncate ps-7 text-xs"
                  :data-test="`services-catalog-placeholder-${row.service_name}`"
                  >{{ placeholderLine(row.service_name)
                  }}<OTooltip
                    ><template #content
                      ><span class="block">{{ placeholderLine(row.service_name) }}</span
                      ><span class="block">{{
                        t("serviceVersions.names.placeholderHint", {
                          attribute: raw("service.name"),
                        })
                      }}</span></template
                    ></OTooltip
                  ></span
                >
              </div>
            </template>

            <!-- Error rate with progress bar -->
            <template #cell-error_rate="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.error_rate"
                :max="columnMaxes.error_rate"
                :label="raw(errorRateLabel(row.error_rate, row.error_count))"
                :variant="
                  row.error_rate > 10 ? 'danger' : row.error_rate > 5 ? 'warning' : 'default'
                "
                :data-test="`services-catalog-error-rate-${row.service_name}`"
              />
            </template>

            <!-- Request / error count columns -->
            <template #cell-total_requests="{ row }">
              <span :data-test="`services-catalog-requests-${row.service_name}`">
                {{ formatLargeNumber(row.total_requests) }}
                <OTooltip :content="raw(row.total_requests.toLocaleString())" />
              </span>
            </template>

            <template #cell-error_count="{ row }">
              <span :data-test="`services-catalog-errors-${row.service_name}`">
                {{ formatLargeNumber(row.error_count) }}
                <OTooltip :content="raw(row.error_count.toLocaleString())" />
              </span>
            </template>

            <!-- Latency / duration columns -->
            <template #cell-p50_latency_ns="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.p50_latency_ns"
                :max="columnMaxes.p50_latency_ns"
                :label="raw(formatLat(row.p50_latency_ns))"
                :tooltip="raw(row.p50_latency_ns.toLocaleString() + ' µs')"
              />
            </template>

            <template #cell-p95_latency_ns="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.p95_latency_ns"
                :max="columnMaxes.p95_latency_ns"
                :label="raw(formatLat(row.p95_latency_ns))"
                :tooltip="raw(row.p95_latency_ns.toLocaleString() + ' µs')"
              />
            </template>

            <template #cell-p99_latency_ns="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.p99_latency_ns"
                :max="columnMaxes.p99_latency_ns"
                :label="raw(formatLat(row.p99_latency_ns))"
                :tooltip="raw(row.p99_latency_ns.toLocaleString() + ' µs')"
                :variant="row.p99_latency_ns > P99_WARN_US ? 'warning' : 'default'"
              />
            </template>

            <template #cell-avg_duration_ns="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.avg_duration_ns"
                :max="columnMaxes.avg_duration_ns"
                :label="raw(formatLat(row.avg_duration_ns))"
                :tooltip="raw(row.avg_duration_ns.toLocaleString() + ' µs')"
              />
            </template>

            <template #cell-max_duration_ns="{ row }">
              <span v-if="row.total_requests === 0" class="text-text-muted">—</span>
              <ServiceCatalogBarCell
                v-else
                :value="row.max_duration_ns"
                :max="columnMaxes.max_duration_ns"
                :label="raw(formatLat(row.max_duration_ns))"
                :tooltip="raw(row.max_duration_ns.toLocaleString() + ' µs')"
              />
            </template>
          </OTable>
          <!-- eslint-disable local/no-hardcoded-px -- calc() turns the measured pixel offsets into lengths -->
          <div
            aria-hidden="true"
            data-test="services-catalog-scroll-fade"
            class="from-surface-base pointer-events-none absolute end-[calc(var(--fade-end,0)*1px)] top-[calc(var(--fade-top,0)*1px)] bottom-[calc(var(--fade-bottom,0)*1px)] z-20 w-10 bg-linear-to-l to-transparent transition-opacity"
            :class="scrollFade.visible.value ? 'opacity-100' : 'opacity-0'"
          />
          <!-- eslint-enable local/no-hardcoded-px -->
        </div>
      </div>
    </div>

    <!-- Service node side panel -->
    <ServiceGraphNodeSidePanel
      v-if="selectedServiceRow"
      :selected-node="selectedServiceNode"
      :graph-data="emptyGraphData"
      :time-range="timeRange"
      :visible="showSidePanel"
      :stream-filter="streamFilter"
      :container-el="catalogContainerRef"
      :catalog-env="panelCatalogEnv"
      data-test="services-catalog-node-side-panel"
      @close="handleCloseSidePanel"
      @view-traces="viewTraces"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from "vue";
import { useQuery } from "@tanstack/vue-query";
import CatalogVersionControls from "@/enterprise/components/ServiceVersions/CatalogVersionControls.vue";
import ServiceEnvChip from "@/components/shared/ServiceEnvChip.vue";
import { isAxiosError } from "axios";
import { servicesQuery } from "@/services/service_versions.queries";
import type { Scope } from "@/services/service_versions";
import type {
  CatalogEnvNumbers,
  CatalogNumbers,
  CatalogPlace,
  CatalogVerdictFilter,
} from "./servicesCatalogVersions";
import CatalogVersionsCell from "@/enterprise/components/ServiceVersions/CatalogVersionsCell.vue";
import NotComparedMark from "@/enterprise/components/ServiceVersions/NotComparedMark.vue";
import CatalogVersionControlsCounts from "@/enterprise/components/ServiceVersions/CatalogVersionControlsCounts.vue";
import CatalogVersionNotice from "@/enterprise/components/ServiceVersions/CatalogVersionNotice.vue";
import {
  catalogEnvCounts,
  mergeCatalogVersions,
  catalogMatches,
  catalogFilterEmptyText,
  envCatalogRows,
  catalogEnvKeySql,
  catalogEnvNumbers,
  showsEnvColumn,
  catalogSummary,
  catalogCountChips,
  countChipLabel,
  verdictCountLabel,
  catalogFooterNote,
  rowScopes,
  chipEnv,
  healthWithheld,
  placeLabel,
  servingHealthSql,
  servingStatus,
  servingIdle,
  versionTrafficFrom,
  catalogEnvColumn,
  catalogPanelRow,
  catalogSpellings,
  catalogCellReason,
  sharedCellGap,
  catalogVersionSort,
  catalogFiltersFromQuery,
  catalogFilterQuery,
  catalogVerdictOptions,
  catalogExtraVerdictOptions,
  errorRateLabel,
  catalogRangeQuery,
  CATALOG_COLUMN_SIZES,
  CATALOG_ROW_HEIGHT,
  type VersionTraffic,
} from "./servicesCatalogVersions";
import { whereOutsideReason } from "@/utils/serviceVersionsCopy";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import { entrypointPredicate } from "@/utils/traces/tracesScope";
import TraceServiceCell from "./components/TraceServiceCell.vue";
import { useScrollEndFade } from "./useScrollEndFade";
import { placeholderLineKey } from "@/types/serviceRef";
import ServiceCatalogBarCell from "./components/ServiceCatalogBarCell.vue";
import ServiceGraphNodeSidePanel from "./ServiceGraphNodeSidePanel.vue";
import { streamTraceRows } from "@/plugins/correlation/correlationStream";
import { useChipFold } from "@/composables/useChipFold";
import useBreakpoint from "@/composables/useBreakpoint";
import useTraces from "@/composables/useTraces";
import useStreams from "@/composables/useStreams";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { streamSchemaQuery } from "@/services/stream.queries";
import { queryClient } from "@/composables/query/queryClient";
import { classifyEntity } from "@/utils/traces/serviceClassification";
import {
  SAMPLING_WEIGHT_COLUMN,
  samplingWeight,
  weightedAvgDuration,
  weightedCount,
  weightedPercentile,
} from "@/utils/traces/samplingWeight";
import {
  b64EncodeUnicode,
  generateTraceContext,
  formatLargeNumber,
  formatTimeWithSuffix,
} from "@/utils/zincutils";
import { getEffectiveTimeRange } from "@/utils/date";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import ServicesCatalogNoDataState from "./ServicesCatalogNoDataState.vue";
import { resolveTraceStream } from "@/utils/traces/streamSelection";
import { useStore } from "vuex";
import { useRouter, type LocationQuery } from "vue-router";
import { useServicePanelRoute } from "./composables/useServicePanelRoute";
import config from "@/aws-exports";
import { anomalyConfigsQuery } from "@/services/anomaly_detection.queries";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { useListViewState } from "@/composables/useListViewState";
import { serviceHealthFromErrorRate, type ServiceHealthStatus } from "@/utils/traces/serviceHealth";
import { serviceKey, serviceKeySql } from "@/utils/serviceCount";

const { t, locale } = useI18nTyped();
const placeholderLine = (name: string) => {
  const key = placeholderLineKey(name);
  return key ? t(key) : "";
};
const { isMobile } = useBreakpoint();
const { columnVisibility, setColumnVisibility } = useExternalColumnToggle("services-catalog");
const catalogContainerRef = ref<HTMLElement | null>(null);
const { searchObj } = useTraces();
const { getStreams } = useStreams(t);
const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
const store = useStore();
const router = useRouter();
const panelRoute = useServicePanelRoute();
// Env, verdict and category live in the URL, so a reload, a shared link and Back keep them.
const urlFilters = catalogFiltersFromQuery(router.currentRoute.value?.query ?? {});
const versionEnv = ref(urlFilters.env);
const versionVerdict = ref(validVerdict(urlFilters.verdict));
function validVerdict(value: string) {
  return ([...catalogVerdictOptions, ...catalogExtraVerdictOptions] as string[]).includes(value)
    ? value
    : "";
}
const registry = useQuery(
  computed(() => ({
    ...servicesQuery(searchObj.organizationIdentifier, store.state.userInfo?.email || "", {}),
    enabled: config.isEnterprise === "true" || config.isCloud === "true",
  })),
);
const versionUnavailable = computed(
  () => registry.isError.value || registry.data.value?.verdict_status === "unavailable",
);
const versionScopes = computed(() => registry.data.value?.services || []);
const versionsEnabled = config.isEnterprise === "true" || config.isCloud === "true";
const registryState = computed(() => {
  const error = registry.error.value;
  if (isAxiosError(error) && error.response?.status === 403) return "locked";
  if (registry.isError.value || registry.data.value?.registry_status === "unavailable")
    return "error";
  return registry.isPending.value ? "loading" : "ready";
});
const versionSummary = computed(() =>
  catalogSummary(registry.data.value, versionEnv.value, shownScopes.value),
);
// The cap is the one thing the pager cannot say, so it wins the footer over the sort note.
const footerNote = computed(() => {
  if (rowsCapped.value)
    return t("traces.servicesCatalog.rowsCapped", {
      count: CATALOG_ROWS.toLocaleString(String(locale.value)),
    });
  if (!versionsEnabled || registryState.value !== "ready" || versionUnavailable.value) return "";
  return catalogFooterNote(
    versionSummary.value,
    {
      verdict: versionVerdict.value,
      env: versionEnv.value,
      byVerdict: sortBy.value === "version_verdict",
      locale: String(locale.value),
    },
    t,
  );
});
function refreshCatalog() {
  if (versionsEnabled) void registry.refetch();
  void loadServicesCatalog();
}
watch([versionEnv, versionVerdict], () => {
  currentPage.value = 1;
});
const versionFiltersActive = computed(
  () => versionsEnabled && Boolean(versionEnv.value || versionVerdict.value),
);
function clearVersionFilters() {
  versionEnv.value = "";
  versionVerdict.value = "";
  filterText.value = "";
}

const props = defineProps<{
  /** A link's service: filtered to and opened on the first load, without replacing the user's saved filter. */
  initialService?: string;
  /** Changes on each new link to a service, so a reused catalog applies it again. */
  serviceHandoff?: number;
}>();

const emit = defineEmits<{
  "view-traces": [data: string | Record<string, any>];
  "request:stream-change": [stream: string];
  "jump-to-stream-data": [fromUs: number, toUs: number];
}>();

// Latencies are in µs, so this is a p99 above 1 second.
const P99_WARN_US = 1_000_000;

const RED_MANAGED_TAG = "auto:red-insights";
const RED_NAME_PATTERN = /^RED (rate|errors|p95) · /;
const RED_NAME_SEPARATOR = " · ";
// Alert names forbid "/", so the backend writes U+2215 in its place.
const RED_NAME_SLASH = "\u2215";
const RED_BUCKET_US = 300_000_000;
const MAX_INSIGHTS = 5;

// Stream filter — synced from traces page selected stream
const tracesStream = searchObj.data.stream?.selectedStream?.value || "";
const storedStreamFilter = localStorage.getItem("servicesCatalog_streamFilter");
const streamFilter = ref(tracesStream || storedStreamFilter || "");
const availableStreams = ref<string[]>([]);
const streamsLoaded = ref(false);

interface ServiceRow {
  where_key?: string;
  versionScope?: Scope;
  place?: CatalogPlace;
  id: string;
  service_name: string;
  /** The raw span spellings an instrumented row folded into one. */
  service_names?: string[];
  status: ServiceHealthStatus;
  total_requests: number;
  error_count: number;
  error_rate: number;
  avg_duration_ns: number;
  max_duration_ns: number;
  p50_latency_ns: number;
  p95_latency_ns: number;
  p99_latency_ns: number;
  infer_service_name?: string;
  infer_service_system?: string;
  infer_service_type?: string;
  /** 1 when this entity emits its own spans (a real instrumented service). */
  is_real_service?: number;
  /** The row's numbers per env, when the stream stamps one; the Env filter reads them. */
  env_numbers?: CatalogEnvNumbers[];
}

// Entity categories mirror the trace-inference taxonomy (infer_service_type).
// Instrumented services have no infer_service_type; inferred dependencies carry
// one of database/queue/external/rpc. A row always resolves to exactly one of
// these concrete categories.
type EntityCategory = "service" | "datastore" | "queue" | "external" | "rpc";
// The type-filter selector additionally offers "all" (every category mixed).
// "all" is a filter value only — a row is never classified as "all".
type TypeFilter = "all" | EntityCategory;
const CATEGORY_ORDER: EntityCategory[] = ["service", "datastore", "queue", "external", "rpc"];
// Tab order in the type filter: All first, then each concrete category.
const TYPE_FILTER_ORDER: TypeFilter[] = ["all", ...CATEGORY_ORDER];

/**
 * Map a row to a catalog category using the shared classifier — the single
 * source of truth (mirrored in the Rust backend + the Service Graph). A real
 * service (emits its own spans) stays a Service even if it was ALSO inferred as
 * external/rpc (a collision); genuine dependencies keep their inferred type; rpc
 * is kept as its own category. `classifyEntity`'s `EntityKind` values line up
 * with `EntityCategory` exactly.
 */
function categoryOf(row: ServiceRow): EntityCategory {
  return classifyEntity(Boolean(row.is_real_service), row.infer_service_type) as EntityCategory;
}

function serviceRowId(row: {
  service_name: string;
  infer_service_name?: string;
  infer_service_system?: string;
  infer_service_type?: string;
}): string {
  return JSON.stringify([
    row.service_name,
    row.infer_service_name ?? null,
    row.infer_service_type ?? null,
    row.infer_service_system ?? null,
  ]);
}

// Starts true: until the first load settles, no services means "not fetched yet", not "none found".
const isLoading = ref(true);
// A search in flight with results still on screen — the spinner, not the
// empty state.
const isSearching = ref(false);
// Epoch-ms of the last completed load, shown on the catalog's refresh control.
const lastRunAt = ref<number | null>(null);
const services = ref<ServiceRow[]>([]);
// The failed search's server message; shown instead of the empty state so a broken query never reads as "no services".
const loadError = ref<I18nText | null>(null);
const periodKey = computed(() => {
  const datetime = searchObj.data.datetime;
  return datetime.type === "relative"
    ? `relative:${datetime.relativeTimePeriod}`
    : `absolute:${datetime.startTime}:${datetime.endTime}`;
});
// The last complete load; Env and verdict filter its rows client-side, so its env counts match what a pick shows.
const loadedFor = ref<{ stream: string; period: string; rows: ServiceRow[] } | null>(null);
const rowsSettled = computed(
  () =>
    loadedFor.value?.stream === streamFilter.value?.replaceAll('"', "") &&
    loadedFor.value?.period === periodKey.value,
);
// The previous stream's counts stay hidden, space kept, until the newly picked stream's rows land.
const otherStreamRows = computed(
  () => !!loadedFor.value && loadedFor.value.stream !== streamFilter.value?.replaceAll('"', ""),
);
const noEnvStamps = computed(() => {
  if (!versionsEnabled) return false;
  const flags = schemaFlags.value;
  const stream = streamFilter.value?.replaceAll('"', "");
  const ownFlags = flags?.stream === stream && flags.org === searchObj.organizationIdentifier;
  if (ownFlags && !flags.hasWhereColumn) return true;
  const rows = rowsSettled.value ? (loadedFor.value?.rows ?? []) : [];
  return rows.length > 0 && !rows.some((row) => row.where_key);
});
const noSpans = computed(
  () => versionsEnabled && rowsSettled.value && loadedFor.value?.rows.length === 0,
);
const viewState = useListViewState("servicesCatalog", {
  filterText: "",
  typeFilter: "service" as TypeFilter,
  currentPage: 1,
  rowsPerPage: 25,
  sortBy: "status",
  sortOrder: "desc" as "asc" | "desc",
});
// While the search shows the link's service, the user's own filter is what persists, until they edit the search.
let persistedFilterText = viewState.filterText;
// A link from another page (AutoObserve's service drawer) can also name the service in the URL.
const linkedService = router.currentRoute.value?.query?.service;
const transientFilter = ref<string | null>(
  props.initialService ||
    (typeof linkedService === "string" && linkedService ? linkedService : null),
);
const filterText = ref(transientFilter.value ?? viewState.filterText);
const typeFilter = ref<TypeFilter>(
  validType(urlFilters.type) ||
    (urlFilters.env || urlFilters.verdict ? "service" : viewState.typeFilter),
);
function validType(value: string): TypeFilter | "" {
  return (TYPE_FILTER_ORDER as string[]).includes(value) ? (value as TypeFilter) : "";
}
const currentPage = ref(viewState.currentPage);
const rowsPerPage = ref(viewState.rowsPerPage);
const rowsPerPageOptions = [10, 25, 50, 100];
const sortBy = ref<string>(viewState.sortBy);
const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
const oTableRef = ref<any>(null);
const catalogTableBox = ref<HTMLElement | null>(null);
const scrollFade = useScrollEndFade(catalogTableBox, '[data-test="o2-table-scroll-container"]');
const scrollFadeBox = computed(() => ({
  "--fade-top": scrollFade.box.value.top,
  "--fade-bottom": scrollFade.box.value.bottom,
  "--fade-end": scrollFade.box.value.end,
}));
watch(filterText, () => (currentPage.value = 1));
watch(
  [filterText, transientFilter, typeFilter, currentPage, rowsPerPage, sortBy, sortOrder],
  () => {
    Object.assign(viewState, {
      filterText:
        filterText.value === transientFilter.value ? persistedFilterText : filterText.value,
      typeFilter: typeFilter.value,
      currentPage: currentPage.value,
      rowsPerPage: rowsPerPage.value,
      sortBy: sortBy.value,
      sortOrder: sortOrder.value,
    });
  },
);
function onFilterEdited(): void {
  preselectPending = false;
  transientFilter.value = null;
}

// Back and Forward restore the stream and filters of that history entry; a kept-alive page ignores other routes.
watch(
  () => {
    const route = router.currentRoute.value;
    if (route?.name !== "traces") return "";
    const stream = typeof route.query.stream === "string" ? route.query.stream : "";
    return JSON.stringify({ ...catalogFiltersFromQuery(route.query), stream });
  },
  (key, oldKey) => {
    if (!key) return;
    const filters = JSON.parse(key) as ReturnType<typeof catalogFiltersFromQuery> & {
      stream: string;
    };
    // Only a move of the URL's own stream counts: a filter-only write keeps whatever URL stream it found.
    const lastStream = oldKey ? (JSON.parse(oldKey) as { stream: string }).stream : "";
    if (
      filters.stream !== lastStream &&
      filters.stream !== streamFilter.value?.replaceAll('"', "") &&
      availableStreams.value.includes(filters.stream)
    ) {
      streamFilter.value = filters.stream;
      localStorage.setItem("servicesCatalog_streamFilter", filters.stream);
    }
    // A stream push carries the old entry's filters unchanged; the picks made since then win over them.
    const last = oldKey ? (JSON.parse(oldKey) as typeof filters) : undefined;
    if (!last || filters.env !== last.env) versionEnv.value = filters.env;
    if (!last || filters.verdict !== last.verdict)
      versionVerdict.value = validVerdict(filters.verdict);
    if (!last || filters.type !== last.type)
      typeFilter.value = validType(filters.type) || "service";
  },
);
// Filter and range writes each carry the other's keys: two replaces in one tick both start from the old route.
function withCatalogRange(query: LocationQuery) {
  return catalogRangeQuery(query, searchObj.data.datetime);
}
function withCatalogFilters(query: LocationQuery) {
  const filters = { env: versionEnv.value, verdict: versionVerdict.value, type: typeFilter.value };
  return catalogFilterQuery(query, filters, "service");
}
watch(
  [
    versionEnv,
    versionVerdict,
    typeFilter,
    streamFilter,
    () => router.currentRoute.value?.query?.stream,
  ],
  ([env, verdict, type]) => {
    const route = router.currentRoute.value;
    if (route?.name !== "traces") return;
    // While a stream switch is still navigating, the route holds the old stream; writing it would cancel the switch.
    const urlStream = route.query.stream;
    if (
      typeof urlStream === "string" &&
      urlStream !== streamFilter.value?.replaceAll('"', "") &&
      availableStreams.value.includes(urlStream)
    )
      return;
    const next = catalogFilterQuery(route.query, { env, verdict, type }, "service");
    if (JSON.stringify(next) !== JSON.stringify(route.query))
      void router.replace({ query: withCatalogRange(next) });
  },
  { immediate: true },
);
let pageRestored = false;
watch(isLoading, (loadingNow) => {
  if (loadingNow || pageRestored) return;
  pageRestored = true;
  // Macrotask so the restored page wins over the table's own reset on data change.
  setTimeout(() => oTableRef.value?.restorePage?.(currentPage.value), 0);
});
interface StreamSchemaFlags {
  org: string;
  stream: string;
  hasInferColumns: boolean;
  hasInferSystemColumn: boolean;
  hasInferTypeColumn: boolean;
  hasParentColumn: boolean;
  hasWhereColumn: boolean;
  hasEnvColumn: boolean;
  hasVersionColumn: boolean;
  hasImageColumn: boolean;
  hasSamplingWeight: boolean;
}
const schemaFlags = ref<StreamSchemaFlags | null>(null);

interface RedInsight {
  key: string;
  anomalyId: string;
  signal: string;
  stream: string;
  service: string;
  timestampUs: number;
  deviationPercent: number;
  folder?: string;
}
const insights = ref<RedInsight[]>([]);
const insightsOpen = ref(false);
const insightsHint = computed(() =>
  t(
    "traces.servicesCatalog.insights.countHint",
    { count: insights.value.length },
    insights.value.length,
  ),
);
let insightsRequest = 0;
let catalogLoad = 0;
// The RED insights job is enterprise-only, so OSS never fetches the _anomalies schema for it.
const { locked: anomalyLocked } = useLicenseLock("anomaly_detection");
const { locked: alertsLocked, lockedReason: alertsLockedReason } = useLicenseLock("alerts");
const redInsightsEnabled = computed(
  () =>
    config.isEnterprise == "true" &&
    !anomalyLocked.value &&
    store.state.organizationData?.organizationSettings?.red_insights_enabled === true,
);

// OTable owns pagination internally; `currentPage` is retained only as the
// "reset to page 1 on sort/filter change" signal the tests assert against.
//
// OTable server-mode sort is a 3-state cycle (asc → desc → cleared). The catalog
// always shows sorted data, so we collapse it to a simple 2-state toggle:
//   - click a NEW column      → sort it descending (worst-first, matching the
//     default status sort)
//   - click the SAME column   → flip its direction
// We derive the column from OTable's payload but ignore its emitted order (which
// includes the "cleared" step), computing the direction ourselves. When OTable
// emits its clear step (empty column), that means the currently-sorted column
// was clicked again → flip it.
function handleSortChange(field: string) {
  const clickedField = field || sortBy.value;
  if (clickedField === sortBy.value && sortBy.value) {
    // Same column re-clicked → flip direction (2-state toggle).
    sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  } else {
    // New column → start descending (worst / highest first).
    sortBy.value = clickedField;
    sortOrder.value = "desc";
  }
  currentPage.value = 1;
}

const selectedServiceRow = ref<ServiceRow | null>(null);
const showSidePanel = ref(false);

// Exact name only, so a link for "api" never opens "checkout-api"; an instrumented service wins over an inferred twin.
let preselectPending = !!props.initialService;
// The first catalog load that started after the link; older loads may still answer for the previous stream or range.
let preselectLoad = 1;
function tryPreselect(): boolean {
  const named = services.value.filter((row) => row.service_name === props.initialService);
  const row = named.find((r) => r.is_real_service) ?? named[0];
  if (!row) return false;
  selectedServiceRow.value = row;
  showSidePanel.value = true;
  return true;
}
function settlePreselect(load: number): void {
  if (!preselectPending) return;
  tryPreselect();
  if (load >= preselectLoad) preselectPending = false;
}
// A kept-alive catalog sees a later link only as new props; loaded rows preselect at once, the link's own load settles it.
watch(
  () => [props.initialService, props.serviceHandoff] as const,
  ([service]) => {
    if (!service) return;
    if (transientFilter.value === null) persistedFilterText = filterText.value;
    transientFilter.value = service;
    filterText.value = service;
    selectedServiceRow.value = null;
    showSidePanel.value = false;
    preselectPending = true;
    preselectLoad = catalogLoad + 1;
    if (!isLoading.value) tryPreselect();
  },
);

// Only a row with a registry scope has an env to scope its spans by; No env on any other row would hide real-env spans.
const panelCatalogEnv = computed(() => {
  const selected = selectedServiceRow.value;
  if (!versionsEnabled || registryState.value !== "ready" || !selected) return "";
  const current = envServices.value.find((row) => row.id === selected.id) ?? selected;
  return current.versionScope ? versionEnv.value : "";
});

const selectedServiceNode = computed(() => {
  const selected = selectedServiceRow.value;
  if (!selected) return null;
  // The serving-version read can land after the click, so the panel reads the row as it is now.
  const current = envServices.value.find((row) => row.id === selected.id);
  const node = {
    id: selected.id,
    name: current?.service_name ?? selected.service_name,
    service_type: selected.infer_service_type,
  };
  // A picked place with no row here is scoped by the route, so the kept row's Health would describe another place.
  const otherPlace =
    !selected.infer_service_name &&
    panelRoute.owns(node) &&
    (selected.where_key || "") !== panelRoute.state.value.where;
  return {
    ...node,
    ...(selected.infer_service_name
      ? {}
      : { service_names: catalogSpellings(services.value, selected.service_name) }),
    service_system: selected.infer_service_system,
    error_rate: current?.error_rate ?? selected.error_rate,
    health_status: current?.status ?? selected.status,
    health_withheld: otherPlace || healthWithheld(current ?? selected),
    where_key: selected.where_key || "",
  };
});

const emptyGraphData = { nodes: [], edges: [] };

// The panel shows the window the rows were loaded with, so both always cover the same span.
const timeRange = ref(getEffectiveTimeRange(searchObj.data.datetime));

let currentTraceId: string | null = null;
const versionTraffic = ref(new Map<string, VersionTraffic>());
// Only a complete read can say a version had no requests; a failed or capped one says nothing.
const versionTrafficComplete = ref(false);
// A search without an explicit size stops at 1,000 hits; this read has one row per version.
const VERSION_TRAFFIC_ROWS = 10_000;
// The same silent 1,000-row stop applies to the catalog, so it asks for more and says when it hit the ask.
const CATALOG_ROWS = 10_000;
const rowsCapped = ref(false);
const HEALTH_PILL_CLASSES = {
  critical: "text-service-health-critical bg-service-health-critical/12",
  warning: "text-service-health-warning bg-service-health-warning/12",
  degraded: "text-service-health-degraded bg-service-health-degraded/12",
} as const;

// The name is the row's key, so a hidden Service column persisted by an older build never applies.
const shownColumnVisibility = computed(() => ({ ...columnVisibility.value, service_name: true }));
// A dash every scopeless row shares is explained once, in each version column's header.
const sharedGap = computed(() =>
  registryState.value === "ready" ? sharedCellGap(filteredServices.value) : null,
);
const gapHeader = computed(() =>
  sharedGap.value
    ? { headerTooltip: t("serviceVersions.catalog.dashMeans", { reason: t(sharedGap.value) }) }
    : undefined,
);
function cellReason(row: ServiceRow) {
  return catalogCellReason(row, sharedGap.value, t);
}

// OTable column defs. Sorting is `server` mode on the table (it emits
// sort-change; the catalog reorders `sortedServices` itself), so each sortable
// column just sets `sortable: true`. The service-name column is the `flex`
// filler so the table fills its container like the Dashboards name column.
const tableColumns = computed<OTableColumnDef<ServiceRow>[]>(() => [
  {
    id: "service_name",
    header: t("traces.servicesCatalog.columns.serviceName"),
    accessorKey: "service_name",
    sortable: true,
    resizable: true,
    size: 260,
    minSize: 180,
    pinned: "left",
    meta: { align: "left", flex: true },
  },
  {
    id: "status",
    hideable: true,
    header: t("traces.servicesCatalog.columns.status"),
    accessorKey: "status",
    sortable: true,
    resizable: true,
    size: 110,
    meta: { align: "left" },
  },
  {
    id: "total_requests",
    hideable: true,
    header: t("traces.servicesCatalog.columns.requests"),
    accessorKey: "total_requests",
    sortable: true,
    resizable: true,
    size: 110,
    meta: { align: "right", headerTooltip: t("traces.servicesCatalog.columns.requestsTooltip") },
  },
  {
    id: "error_count",
    hideable: true,
    header: t("traces.servicesCatalog.columns.errors"),
    accessorKey: "error_count",
    sortable: true,
    resizable: true,
    size: 90,
    meta: { align: "right" },
  },
  {
    id: "error_rate",
    hideable: true,
    header: t("traces.servicesCatalog.columns.errorRate"),
    accessorKey: "error_rate",
    sortable: true,
    resizable: true,
    size: 130,
    meta: { align: "right" },
  },
  {
    id: "p50_latency_ns",
    hideable: true,
    header: raw("P50"),
    accessorKey: "p50_latency_ns",
    sortable: true,
    resizable: true,
    size: 120,
    meta: { align: "right" },
  },
  {
    id: "p95_latency_ns",
    hideable: true,
    header: raw("P95"),
    accessorKey: "p95_latency_ns",
    sortable: true,
    resizable: true,
    size: 120,
    meta: { align: "right" },
  },
  {
    id: "p99_latency_ns",
    hideable: true,
    header: raw("P99"),
    accessorKey: "p99_latency_ns",
    sortable: true,
    resizable: true,
    size: 120,
    meta: { align: "right" },
  },
  {
    id: "avg_duration_ns",
    hideable: true,
    header: t("traces.servicesCatalog.columns.avgDuration"),
    accessorKey: "avg_duration_ns",
    sortable: true,
    resizable: true,
    size: 130,
    meta: { align: "right" },
  },
  {
    id: "max_duration_ns",
    hideable: true,
    header: t("traces.servicesCatalog.columns.maxDuration"),
    accessorKey: "max_duration_ns",
    sortable: true,
    resizable: true,
    size: 130,
    meta: { align: "right" },
  },
  ...(versionsEnabled && showsEnvColumn(versionScopes.value, versionEnv.value)
    ? [
        {
          id: "version_env",
          hideable: true,
          header: t("serviceVersions.catalog.env"),
          size: catalogEnvColumn(versionEnv.value).size,
          meta: gapHeader.value,
        },
      ]
    : []),
  ...(versionsEnabled
    ? [
        {
          id: "version_where",
          hideable: true,
          header: t("serviceVersions.catalog.where"),
          size: CATALOG_COLUMN_SIZES.version_where,
          meta: gapHeader.value,
        },
        {
          id: "service_versions",
          hideable: true,
          header: t("serviceVersions.catalog.version"),
          size: CATALOG_COLUMN_SIZES.service_versions,
          sortable: true,
          meta: gapHeader.value,
        },
        {
          id: "version_verdict",
          hideable: true,
          header: t("serviceVersions.catalog.deployVerdict"),
          size: CATALOG_COLUMN_SIZES.version_verdict,
          sortable: true,
          meta: gapHeader.value,
        },
        {
          id: "version_deployed",
          hideable: true,
          header: t("serviceVersions.catalog.deployedLabel"),
          size: CATALOG_COLUMN_SIZES.version_deployed,
          sortable: true,
          meta: gapHeader.value,
        },
      ]
    : []),
]);

// Health pill counts are scoped to the active type tab so they reflect the
// currently filtered set (e.g. "1 Degraded" among Datastores), not all entities.
const statusCounts = computed(() => {
  // A row whose Health cell shows no value adds to no Health count either.
  const rated = typeFilteredServices.value.filter((s) => !healthWithheld(s));
  return {
    critical: rated.filter((s) => s.status === "critical").length,
    warning: rated.filter((s) => s.status === "warning").length,
    degraded: rated.filter((s) => s.status === "degraded").length,
  };
});

function colMax(key: keyof ServiceRow): number {
  const vals = filteredServices.value.map((s) => (s[key] as number) ?? 0);
  return vals.length ? Math.max(...vals) : 1;
}

const columnMaxes = computed(() => ({
  error_rate: colMax("error_rate"),
  p50_latency_ns: colMax("p50_latency_ns"),
  p95_latency_ns: colMax("p95_latency_ns"),
  p99_latency_ns: colMax("p99_latency_ns"),
  avg_duration_ns: colMax("avg_duration_ns"),
  max_duration_ns: colMax("max_duration_ns"),
}));

// Every count on the page (tabs, health pills, verdict chips) follows the Env filter, never the text or verdict filter.
const envServices = computed(() =>
  envCatalogRows(
    services.value,
    versionScopes.value,
    versionEnv.value,
    registryState.value,
    versionUnavailable.value,
  ).map((row) => {
    // The panel scopes its spans by env only once the registry is read, so the row's numbers do too.
    const picked = catalogEnvNumbers(row, registryState.value === "ready" ? versionEnv.value : "");
    const shown = { ...row, ...picked };
    // Version traffic counts every env, so it rates a pick only when that env is all of the place's spans.
    const wholePlace =
      !picked.status ||
      (row.env_numbers?.length === 1 && picked.total_requests === row.total_requests);
    return {
      ...shown,
      status: wholePlace ? servingStatus(shown, versionTraffic.value) : shown.status,
      servingIdle: servingIdle(shown, versionTraffic.value, versionTrafficComplete.value),
    };
  }),
);

const shownScopes = computed(() => rowScopes(envServices.value));
// Kept through a period reload of the same stream; undefined until the stream's first load completes.
const envCounts = computed(() =>
  loadedFor.value?.stream === streamFilter.value?.replaceAll('"', "")
    ? catalogEnvCounts(mergeCatalogVersions(loadedFor.value.rows, versionScopes.value))
    : undefined,
);
// A pick the newly loaded stream or period does not offer would filter on a value its menu no longer lists.
const checkedFor = ref("");
watch(
  () =>
    noEnvStamps.value
      ? "no-stamps"
      : rowsSettled.value && !isSearching.value && registryState.value === "ready"
        ? `${loadedFor.value?.stream}|${loadedFor.value?.period}`
        : "",
  (key) => {
    if (!key || key === checkedFor.value) return;
    checkedFor.value = key;
    if (key === "no-stamps" || !envCounts.value?.get(versionEnv.value)) versionEnv.value = "";
    if (
      key === "no-stamps" ||
      !versionSummary.value.counts[versionVerdict.value as CatalogVerdictFilter]
    )
      versionVerdict.value = "";
  },
);
const reservedCounts = ref<ReturnType<typeof catalogSummary>["counts"]>({});
watch(
  () => [versionEnv.value, versionSummary.value] as const,
  ([env, summary]) => {
    if (!env) reservedCounts.value = summary.counts;
  },
  { immediate: true },
);

// The rail and Health counts follow both version filters, so each count equals the rows its tab shows.
const verdictServices = computed(() =>
  envServices.value.filter((row) =>
    catalogMatches(row, "", versionVerdict.value, registryState.value, versionUnavailable.value),
  ),
);
const typeFilteredServices = computed(() =>
  typeFilter.value === "all"
    ? verdictServices.value
    : verdictServices.value.filter((s) => categoryOf(s) === typeFilter.value),
);
const reservedHealth = ref({ critical: 0, warning: 0, degraded: 0 });
watch(
  () => [versionEnv.value || versionVerdict.value, statusCounts.value] as const,
  ([filtered, counts]) => {
    if (!filtered) reservedHealth.value = counts;
  },
  { immediate: true },
);
const healthPills = computed(() =>
  (["critical", "warning", "degraded"] as const)
    .filter((status) => statusCounts.value[status] > 0 || reservedHealth.value[status])
    .map((status) => ({ status, key: `health-${status}`, count: statusCounts.value[status] })),
);
const chipGroup = ref<HTMLElement | null>(null);
const moreChip = ref<HTMLElement | null>(null);
// Health chips come last in the group, so the fold takes them before any verdict chip.
const catalogChips = computed(() => {
  if (!versionsEnabled) return [];
  const verdicts = catalogCountChips(
    versionSummary.value,
    reservedCounts.value,
    registryState.value === "ready" && registry.data.value?.verdict_status !== "unavailable",
  ).map(({ value, count }) => ({
    key: `verdict-${value}`,
    count,
    label: verdictCountLabel(value, count, t),
  }));
  const health =
    isLoading.value || !services.value.length
      ? []
      : healthPills.value.map(({ status, key, count }) => ({
          key,
          count,
          label: countChipLabel(t(`traces.servicesCatalog.status.${status}`), count, t),
        }));
  return [...verdicts, ...health];
});
const { shown: shownChips } = useChipFold(chipGroup, moreChip, catalogChips);
const foldedChips = computed(() => catalogChips.value.slice(shownChips.value));
const foldedKeys = computed(() => foldedChips.value.map((chip) => chip.key));
const foldedList = computed(() => foldedChips.value.filter((chip) => chip.count > 0));
const moreCount = computed(() => Math.max(foldedList.value.length, 1));

const filteredServices = computed(() => {
  const byType = typeFilteredServices.value.filter((row) =>
    catalogMatches(
      row,
      versionEnv.value,
      versionVerdict.value,
      registryState.value,
      versionUnavailable.value,
    ),
  );
  if (!filterText?.value?.trim()) return byType;
  const q = filterText.value?.trim().toLowerCase();
  // A folded row shows one spelling, so a search or deep link by any other spelling must still find it.
  return byType.filter((s) =>
    [s.service_name, ...(s.service_names ?? [])].some((name) => name.toLowerCase().includes(q)),
  );
});

// Count of entities per category, plus the "all" total, for the tab badges.
const categoryCounts = computed<Record<TypeFilter, number>>(() => {
  const counts: Record<TypeFilter, number> = {
    all: verdictServices.value.length,
    service: 0,
    datastore: 0,
    queue: 0,
    external: 0,
    rpc: 0,
  };
  for (const s of verdictServices.value) counts[categoryOf(s)]++;
  return counts;
});

// Show "all" + Services always (so the default tab never disappears), plus any
// concrete category that has at least one entity.
// Under an Env filter the rail keeps the unfiltered load's categories at 0, so a filter never removes its rows.
const visibleTypeFilters = computed(() => {
  const kept = versionEnv.value || versionVerdict.value ? services.value.map(categoryOf) : [];
  return TYPE_FILTER_ORDER.filter(
    (c) => c === "all" || c === "service" || categoryCounts.value[c] > 0 || kept.includes(c),
  );
});
// Settled only: while a search runs the table shows its loader instead.
const filterEmpty = computed(
  () =>
    (versionFiltersActive.value || Boolean(filterText.value?.trim())) &&
    services.value.length > 0 &&
    !isLoading.value &&
    !isSearching.value &&
    filteredServices.value.length === 0,
);
const filterEmptyText = computed(() =>
  catalogFilterEmptyText(
    {
      env: versionsEnabled ? versionEnv.value : "",
      verdict: versionsEnabled ? versionVerdict.value : "",
      search: filterText.value,
      locale: String(locale.value),
    },
    t,
  ),
);

/** Rows belonging to a type-filter tab ("all" spans everything). */
function rowsForFilter(filter: TypeFilter): ServiceRow[] {
  return filter === "all"
    ? verdictServices.value
    : verdictServices.value.filter((s) => categoryOf(s) === filter);
}

// Worst health status present in each tab's entities. Drives the tab's color
// accent so an unhealthy bucket is visible without opening it. "critical" wins
// over "warning" over "degraded"; "healthy" means no accent.
const UNHEALTHY_RANK: Record<string, number> = {
  degraded: 1,
  warning: 2,
  critical: 3,
};
const categoryWorstStatus = computed<Record<TypeFilter, string>>(() => {
  const worst: Record<TypeFilter, string> = {
    all: "healthy",
    service: "healthy",
    datastore: "healthy",
    queue: "healthy",
    external: "healthy",
    rpc: "healthy",
  };
  for (const filter of TYPE_FILTER_ORDER) {
    for (const s of rowsForFilter(filter)) {
      if ((UNHEALTHY_RANK[s.status] ?? 0) > (UNHEALTHY_RANK[worst[filter]] ?? 0)) {
        worst[filter] = s.status;
      }
    }
  }
  return worst;
});

// Count of non-healthy (degraded/warning/critical) entities per tab, shown in
// brackets next to the tab's total (e.g. "Datastores 2 (1)").
const categoryUnhealthyCounts = computed<Record<TypeFilter, number>>(() => {
  const counts: Record<TypeFilter, number> = {
    all: 0,
    service: 0,
    datastore: 0,
    queue: 0,
    external: 0,
    rpc: 0,
  };
  for (const filter of TYPE_FILTER_ORDER) {
    counts[filter] = rowsForFilter(filter).filter(
      (s) => (UNHEALTHY_RANK[s.status] ?? 0) > 0,
    ).length;
  }
  return counts;
});

// CSS color (var reference) for a tab's worst-status badge fill; empty when
// healthy. Used as the filled-circle background for the unhealthy count.
function tabStatusColorVar(filter: TypeFilter): string {
  switch (categoryWorstStatus.value[filter]) {
    case "critical":
      return "var(--color-service-health-critical)";
    case "warning":
      return "var(--color-service-health-warning)";
    case "degraded":
      return "var(--color-service-health-degraded)";
    default:
      return "";
  }
}

function onTypeFilterChange(value: string) {
  typeFilter.value = value as TypeFilter;
  currentPage.value = 1;
}

// A tab the settled rows lack falls back to Services; judged mid-load it would drop a linked category.
watch(
  () => (rowsSettled.value && !isLoading.value ? visibleTypeFilters.value : null),
  (tabs) => {
    if (tabs && !tabs.includes(typeFilter.value)) {
      typeFilter.value = "service";
      currentPage.value = 1;
    }
  },
);

const statusOrder: Record<string, number> = {
  healthy: 0,
  degraded: 1,
  warning: 2,
  critical: 3,
};

const sortedServices = computed(() => {
  const arr = [...filteredServices.value];
  if (!sortBy.value) return arr;

  return arr.sort((a, b) => {
    let result: number;

    const versionA = catalogVersionSort(sortBy.value, a.versionScope);
    if (versionA !== null) {
      const versionB = catalogVersionSort(sortBy.value, b.versionScope) ?? "";
      result =
        typeof versionA === "number" && typeof versionB === "number"
          ? versionA - versionB
          : String(versionA).localeCompare(String(versionB), undefined, { numeric: true });
    } else if (sortBy.value === "status") {
      result = (statusOrder[a.status] ?? 0) - (statusOrder[b.status] ?? 0);
    } else {
      const va = a[sortBy.value as keyof ServiceRow];
      const vb = b[sortBy.value as keyof ServiceRow];
      if (typeof va === "number" && typeof vb === "number") {
        result = va - vb;
      } else {
        result = String(va ?? "").localeCompare(String(vb ?? ""));
      }
    }

    return sortOrder.value === "desc" ? -result : result;
  });
});

function formatLat(us: number): string {
  return formatTimeWithSuffix(us);
}

watch(
  () => [panelRoute.state.value, services.value] as const,
  ([state, rows]) => {
    if (!versionsEnabled) return;
    if (!state.open) {
      if (selectedServiceRow.value && routedRow(selectedServiceRow.value)) {
        showSidePanel.value = false;
        selectedServiceRow.value = null;
      }
      return;
    }
    const row = catalogPanelRow(rows, state.service, state.where, state.kind, state.system);
    if (row) {
      const opened = selectedServiceRow.value?.id !== row.id;
      selectedServiceRow.value = row;
      showSidePanel.value = true;
      if (opened) showRowPage(row.id);
    }
  },
  { immediate: true },
);
const activeRowIndex = computed(() => {
  const id = showSidePanel.value ? selectedServiceRow.value?.id : undefined;
  const index = id ? sortedServices.value.findIndex((row) => row.id === id) : -1;
  return index < 0 ? null : index;
});
// A reload sends the table back to page 1, which would hide the open panel's row; a sort or filter keeps page 1.
watch(services, () => {
  const id = showSidePanel.value ? selectedServiceRow.value?.id : undefined;
  if (id) showRowPage(id);
});
// A linked row can sit past the first page; the table's own reset lands in a microtask, so the move waits a macrotask.
function showRowPage(id: string) {
  const index = sortedServices.value.findIndex((row) => row.id === id);
  if (index < 0) return;
  const page = Math.floor(index / rowsPerPage.value) + 1;
  currentPage.value = page;
  setTimeout(() => oTableRef.value?.restorePage?.(page), 0);
}
// A dependency row without a recorded kind cannot be told apart from a same-named service in the URL.
function routedRow(row: ServiceRow) {
  return !row.infer_service_name || Boolean(row.infer_service_type);
}
function handleRowClick(row: ServiceRow) {
  preselectPending = false;
  if (versionsEnabled && routedRow(row)) {
    void (row.infer_service_name
      ? panelRoute.open(
          row.service_name,
          "",
          "operations",
          row.infer_service_type,
          row.infer_service_system || "",
        )
      : panelRoute.open(row.service_name, row.where_key || ""));
    return;
  }
  if (selectedServiceRow.value?.id === row.id) {
    showSidePanel.value = false;
    selectedServiceRow.value = null;
  } else {
    selectedServiceRow.value = row;
    showSidePanel.value = true;
  }
}

function handleCloseSidePanel() {
  preselectPending = false;
  if (panelRoute.state.value.open) void panelRoute.close();
  showSidePanel.value = false;
  selectedServiceRow.value = null;
}

function viewTraces(data: string | Record<string, any>) {
  emit("view-traces", data);
}

function getTimeRange(): { start_time: number; end_time: number } {
  const { startTime, endTime } = getEffectiveTimeRange(searchObj.data.datetime);
  return { start_time: startTime, end_time: endTime };
}

// Load trace streams using the same method as the Traces search page
const loadAvailableStreams = async () => {
  try {
    const res: any = await getStreams("traces", false, false);
    const streams = res?.list ?? [];
    availableStreams.value = streams.map((stream: any) => stream.name);
    const linked = router.currentRoute.value?.query?.stream;
    streamFilter.value = resolveTraceStream(streams, [
      typeof linked === "string" ? linked : "",
      searchObj.data.stream.selectedStream.value,
      storedStreamFilter,
      streamFilter.value,
    ]);
  } catch (e) {
    availableStreams.value = [];
    streamFilter.value = "";
    console.error("Error loading trace streams:", e);
  }
};

const onStreamFilterChange = (stream: SelectModelValue) => {
  // Single-select stream picker → the emitted value is the stream name string.
  emit("request:stream-change", String(stream ?? ""));
};

async function fetchSchemaFlags(org: string, stream: string): Promise<StreamSchemaFlags> {
  try {
    const schemaPayload = await queryClient.fetchQuery(streamSchemaQuery(org, stream, "traces"));
    const schemaFields: any[] = schemaPayload?.schema || schemaPayload?.fields || [];
    const has = (name: string) => schemaFields.some((f: any) => f.name === name);
    return {
      org,
      stream,
      hasInferColumns: has("infer_service_name"),
      hasInferSystemColumn: has("infer_service_system"),
      hasInferTypeColumn: has("infer_service_type"),
      hasParentColumn: has("reference_parent_span_id"),
      hasWhereColumn: has("o2_service_where"),
      hasEnvColumn: has("o2_service_env"),
      hasVersionColumn: has("o2_service_version"),
      hasImageColumn: has("o2_service_image"),
      hasSamplingWeight: has(SAMPLING_WEIGHT_COLUMN),
    };
  } catch {
    return {
      org,
      stream,
      hasInferColumns: false,
      hasInferSystemColumn: false,
      hasInferTypeColumn: false,
      hasParentColumn: false,
      hasWhereColumn: false,
      hasEnvColumn: false,
      hasVersionColumn: false,
      hasImageColumn: false,
      hasSamplingWeight: false,
    };
  }
}

function catalogWeight(flags: StreamSchemaFlags): string | undefined {
  return flags.hasSamplingWeight ? samplingWeight() : undefined;
}

// Conditional aggregation, not WHERE, so services with no request spans still get a row.
function redAggregates(pred: string, weight?: string): string {
  const requests = weightedCount(pred, weight);
  const errors = weightedCount(`${pred} AND span_status = 'ERROR'`, weight);
  const duration = `CASE WHEN ${pred} THEN duration END`;
  return [
    `${requests} AS total_requests`,
    `${errors} AS error_count`,
    `CASE WHEN ${requests} = 0 THEN 0 ELSE CAST(${errors} AS DOUBLE) / CAST(${requests} AS DOUBLE) * 100 END AS error_rate`,
    `${weightedAvgDuration(pred, weight)} AS avg_duration_ns`,
    `MAX(${duration}) AS max_duration_ns`,
    `${weightedPercentile(duration, 0.5, weight)} AS p50_latency_ns`,
    `${weightedPercentile(duration, 0.95, weight)} AS p95_latency_ns`,
    `${weightedPercentile(duration, 0.99, weight)} AS p99_latency_ns`,
  ]
    .map((item) => `  ${item}`)
    .join(",\n");
}

function catalogSql(streamName: string, flags: StreamSchemaFlags): string {
  const requestPred = entrypointPredicate(flags.hasParentColumn);
  // Spellings of one service share a registry key, so they are one row named by one of its spellings.
  const key = serviceKeySql("service_name");
  if (!flags.hasInferColumns) {
    return `SELECT
  MIN(service_name) AS service_name,
  array_agg(DISTINCT service_name) AS service_names,
${redAggregates(requestPred, catalogWeight(flags))}
FROM "${streamName}"
GROUP BY
  ${key}
ORDER BY total_requests DESC`;
  }
  // infer_service_name is only set on CLIENT and PRODUCER spans (traces/inferred.rs).
  const inferPred = `((NULLIF(infer_service_name, '') IS NOT NULL AND CAST(span_kind AS VARCHAR) IN ('3','4')) OR ${requestPred})`;
  const inferredColumn = (column: string) =>
    `CASE WHEN NULLIF(infer_service_name, '') IS NULL THEN NULL ELSE NULLIF(${column}, '') END`;
  // A column the stream has never seen makes the whole query fail, so absent ones select NULL and stay out of GROUP BY.
  const systemExpr = flags.hasInferSystemColumn ? inferredColumn("infer_service_system") : null;
  const typeExpr = flags.hasInferTypeColumn ? inferredColumn("infer_service_type") : null;
  const groupBy = [
    `COALESCE(NULLIF(infer_service_name, ''), ${key})`,
    "NULLIF(infer_service_name, '')",
    systemExpr,
    typeExpr,
  ].filter((expr): expr is string => expr !== null);
  return `SELECT
  MIN(service_name) AS service_name,
  array_agg(DISTINCT service_name) FILTER (WHERE NULLIF(infer_service_name, '') IS NULL) AS service_names,
  NULLIF(infer_service_name, '') AS _infer_service_name,
  ${systemExpr ?? "NULL"} AS _infer_service_system,
  ${typeExpr ?? "NULL"} AS _infer_service_type,
  MAX(CASE WHEN service_name IS NOT NULL AND (infer_service_name IS NULL OR infer_service_name = '') THEN 1 ELSE 0 END) AS _is_real_service,
${redAggregates(inferPred, catalogWeight(flags))}
FROM "${streamName}"
GROUP BY
${groupBy.map((expr) => `  ${expr}`).join(",\n")}
ORDER BY total_requests DESC`;
}

function parseRedInsight(row: any): RedInsight | null {
  const name = String(row.anomaly_name ?? "");
  const stream = String(row.stream_name ?? "");
  const match = RED_NAME_PATTERN.exec(name);
  if (!match || !stream) return null;
  const prefix = match[0] + stream.replaceAll("/", RED_NAME_SLASH) + RED_NAME_SEPARATOR;
  if (!name.startsWith(prefix)) return null;
  const timestampUs = Number(row._timestamp);
  return {
    key: `${row.anomaly_id}:${timestampUs}`,
    anomalyId: String(row.anomaly_id),
    signal: match[1],
    stream,
    service: name.slice(prefix.length).replaceAll(RED_NAME_SLASH, "/"),
    timestampUs,
    deviationPercent: Number(row.deviation_percent ?? 0),
  };
}

// Overlapping detection windows re-score a bucket, so the same anomaly can arrive twice.
function toInsights(hits: any[]): RedInsight[] {
  const seen = new Set<string>();
  const out: RedInsight[] = [];
  for (const hit of hits) {
    const entry = parseRedInsight(hit);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
    if (out.length === MAX_INSIGHTS) break;
  }
  return out;
}

// A filter on a column the stream never wrote fails the whole query, so it is added per schema.
function insightsSql(columns: Set<string>, stream: string): string {
  const clauses = [
    "stream_type = 'traces'",
    `stream_name = '${stream.replaceAll("'", "''")}'`,
    "anomaly_name LIKE 'RED %'",
    "is_anomaly = true",
  ];
  if (columns.has("is_absence")) clauses.push("(is_absence IS NULL OR is_absence = false)");
  // Rate is watched in both directions; errors and latency only matter going up.
  clauses.push(
    columns.has("direction")
      ? "(anomaly_name LIKE 'RED rate %' OR direction = 'above')"
      : "anomaly_name LIKE 'RED rate %'",
  );
  return `SELECT _timestamp, anomaly_id, anomaly_name, stream_name, deviation_percent FROM "_anomalies" WHERE ${clauses.join(" AND ")} ORDER BY _timestamp DESC LIMIT 100`;
}

async function anomaliesColumns(org: string): Promise<Set<string> | null> {
  try {
    const payload = await queryClient.fetchQuery(streamSchemaQuery(org, "_anomalies", "logs"));
    const fields: any[] = payload?.schema || payload?.fields || [];
    const names = new Set(fields.map((f: any) => String(f.name)));
    return names.has("anomaly_name") ? names : null;
  } catch {
    return null;
  }
}

// The config list needs alert-folder permission, which the job-created folder grants only to admins.
async function managedFolders(org: string): Promise<Map<string, string>> {
  try {
    const configs = await queryClient.fetchQuery(anomalyConfigsQuery(org));
    return new Map(
      configs
        .filter((c: any) => (c.tags ?? []).includes(RED_MANAGED_TAG) && c.folder_id)
        .map((c: any) => [String(c.anomaly_id), String(c.folder_id)]),
    );
  } catch {
    return new Map();
  }
}

/** Every hit of a logs-stream SQL over `_search_stream`; rejects when the search fails. */
function streamLogRows(org: string, sql: string, start_time: number, end_time: number) {
  return new Promise<any[]>((resolve, reject) => {
    let hits: any[] = [];
    void fetchQueryDataWithHttpStream(
      {
        queryReq: { query: { sql, start_time, end_time, from: 0, size: 100 } },
        type: "search",
        pageType: "logs",
        searchType: "ui",
        traceId: generateTraceContext().traceId,
        org_id: org,
      },
      {
        data: (_payload: any, response: any) => {
          if (response?.type !== "search_response_hits") return;
          hits = hits.concat(response.content?.results?.hits ?? []);
        },
        error: (_payload: any, err: any) => reject(err),
        complete: () => resolve(hits),
        reset: () => (hits = []),
      },
    );
  });
}

async function loadInsights() {
  const request = ++insightsRequest;
  const org = searchObj.organizationIdentifier;
  const stream = streamFilter.value?.replaceAll('"', "") || "";
  const columns = redInsightsEnabled.value && stream ? await anomaliesColumns(org) : null;
  if (request !== insightsRequest) return;
  if (!columns) {
    insights.value = [];
    return;
  }
  const { start_time, end_time } = getTimeRange();
  try {
    const hits = await streamLogRows(org, insightsSql(columns, stream), start_time, end_time);
    if (request !== insightsRequest) return;
    // Partitions can land out of order, so the newest anomalies are picked after every batch is in.
    const entries = toInsights(hits.sort((a, b) => Number(b._timestamp) - Number(a._timestamp)));
    const folders = entries.length ? await managedFolders(org) : new Map<string, string>();
    if (request !== insightsRequest) return;
    insights.value = entries.map((entry) => ({ ...entry, folder: folders.get(entry.anomalyId) }));
  } catch {
    if (request === insightsRequest) insights.value = [];
  }
}

function formatInsightTime(timestampUs: number): string {
  return timestampToTimezoneDate(timestampUs / 1000, store.state.timezone, "yyyy-MM-dd HH:mm");
}

function openInsightTraces(entry: RedInsight) {
  insightsOpen.value = false;
  emit("view-traces", {
    serviceName: entry.service,
    stream: entry.stream,
    mode: "traces",
    timeRange: { startTime: entry.timestampUs, endTime: entry.timestampUs + RED_BUCKET_US },
  });
}

function openInsightCharts(entry: RedInsight) {
  insightsOpen.value = false;
  router.push({
    name: "alertDetail",
    params: { alert_id: entry.anomalyId },
    query: { org_identifier: searchObj.organizationIdentifier, folder: entry.folder },
  });
}

async function loadVersionTraffic(
  load: number,
  org: string,
  stream: string,
  flags: StreamSchemaFlags,
  start_time: number,
  end_time: number,
) {
  const sql = servingHealthSql(
    stream,
    entrypointPredicate(flags.hasParentColumn),
    flags.hasInferColumns,
    flags.hasImageColumn,
    catalogWeight(flags),
  );
  try {
    // A partial read can drop the error-bearing rows, so the stream rejects it like a failed one.
    const hits = await streamTraceRows<Record<string, unknown>>({
      org,
      sql,
      startTime: start_time,
      endTime: end_time,
      size: VERSION_TRAFFIC_ROWS,
    });
    if (load !== catalogLoad) return;
    versionTraffic.value = versionTrafficFrom(hits);
    versionTrafficComplete.value = hits.length < VERSION_TRAFFIC_ROWS;
  } catch {
    if (load !== catalogLoad) return;
    versionTraffic.value = new Map();
    versionTrafficComplete.value = false;
  }
}

async function loadServicesCatalog() {
  const streamName = streamFilter.value?.replaceAll('"', "");
  if (!streamName) {
    if (!isSearching.value) isLoading.value = false;
    return;
  }
  void loadInsights();

  if (availableStreams.value.length && !availableStreams.value.includes(streamName)) {
    if (!isSearching.value) isLoading.value = false;
    return;
  }

  if (currentTraceId) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: currentTraceId,
      org_id: searchObj.organizationIdentifier,
    });
  }

  // Search-driven, so deliberately never cached — but the previous results
  // stay on screen while the next search runs rather than the panel emptying.
  isLoading.value = services.value.length === 0;
  isSearching.value = true;
  loadError.value = null;
  const load = ++catalogLoad;

  const { start_time, end_time } = getTimeRange();

  const org = searchObj.organizationIdentifier;
  let flags = schemaFlags.value;
  if (!flags || flags.org !== org || flags.stream !== streamName) {
    flags = await fetchSchemaFlags(org, streamName);
    // A newer load owns the catalog once it started or the org or stream changed during the fetch.
    if (
      load !== catalogLoad ||
      org !== searchObj.organizationIdentifier ||
      streamName !== streamFilter.value?.replaceAll('"', "")
    ) {
      // A newer load that got this far owns the flags; otherwise nothing would ever clear them.
      if (load === catalogLoad) {
        isLoading.value = false;
        isSearching.value = false;
      }
      return;
    }
    schemaFlags.value = flags;
  }
  let sql = catalogSql(streamName, flags);
  const period = periodKey.value;
  if (versionsEnabled && flags.hasWhereColumn && flags.hasVersionColumn)
    void loadVersionTraffic(load, org, streamName, flags, start_time, end_time);
  else {
    versionTraffic.value = new Map();
    versionTrafficComplete.value = false;
  }
  const byPlace = (query: string) =>
    flags.hasWhereColumn
      ? query
          .replace("SELECT\n", "SELECT\n  o2_service_where AS where_key,\n")
          .replace("GROUP BY\n", "GROUP BY\n  o2_service_where,\n")
      : query;
  // Each env comes back as its own row, so an Env pick filters them here and never searches again.
  const byEnv = versionsEnabled && flags.hasEnvColumn;
  const envKey = catalogEnvKeySql();
  const wholeSql = byPlace(sql);
  if (byEnv)
    sql = byPlace(
      sql
        .replace("SELECT\n", `SELECT\n  ${envKey} AS _env,\n`)
        .replace("GROUP BY\n", `GROUP BY\n  ${envKey},\n`),
    );
  else sql = wholeSql;

  // Owned by this request so a superseded search cannot leak rows or real names into the current one.
  const rows = new Map<string, ServiceRow>();
  const realNames = new Set<string>();
  const publish = () => {
    // Inferred HTTP/RPC rows named like an instrumented service are its callers' view of the same calls; datastores and queues are distinct backends.
    services.value = Array.from(rows.values()).filter(
      (r) =>
        !(
          r.infer_service_name &&
          realNames.has(r.service_name) &&
          ["external", "rpc", "service"].includes(classifyEntity(false, r.infer_service_type))
        ),
    );
  };
  // The side panel reads the selected row's numbers, so it follows the refreshed row or closes when the row is gone.
  const syncSelectedRow = () => {
    const selectedId = selectedServiceRow.value?.id;
    if (!selectedId) return;
    const refreshed = services.value.find((r) => r.id === selectedId);
    if (refreshed) selectedServiceRow.value = refreshed;
    else {
      // Not the user's close, so a link's preselect still waits for its own load.
      showSidePanel.value = false;
      selectedServiceRow.value = null;
    }
  };

  const numbersOf = (hit: any): CatalogNumbers => ({
    total_requests: hit.total_requests ?? 0,
    error_count: hit.error_count ?? 0,
    error_rate: hit.error_rate ?? 0,
    avg_duration_ns: hit.avg_duration_ns ?? 0,
    max_duration_ns: hit.max_duration_ns ?? 0,
    p50_latency_ns: hit.p50_latency_ns ?? 0,
    p95_latency_ns: hit.p95_latency_ns ?? 0,
    p99_latency_ns: hit.p99_latency_ns ?? 0,
  });
  const rowOf = (hit: any) => {
    const inferredName = hit._infer_service_name ?? undefined;
    const name = inferredName ?? hit.service_name ?? "";
    const inferredSystem = hit._infer_service_system ?? undefined;
    const inferredType = hit._infer_service_type ?? undefined;
    // The shown spelling is MIN over the window and can change between loads; the folded key cannot.
    const id = JSON.stringify([
      hit.where_key || "",
      serviceRowId({
        service_name: inferredName ? name : serviceKey(name),
        infer_service_name: inferredName,
        infer_service_system: inferredSystem,
        infer_service_type: inferredType,
      }),
    ]);
    return { id, name, inferredName, inferredSystem, inferredType };
  };
  const search = (query: string, onHits: (hits: any[]) => void, done: () => void) => {
    // Each search needs its own trace id, which the stream keys its handlers by and a cancel names.
    const traceId = generateTraceContext().traceId;
    currentTraceId = traceId;
    return fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(query),
            start_time,
            end_time,
            from: 0,
            size: CATALOG_ROWS,
          },
          encoding: "base64",
        },
        type: "search",
        pageType: "traces",
        searchType: "ui",
        traceId,
        org_id: searchObj.organizationIdentifier,
      },
      {
        data: (_payload: any, response: any) => {
          if (load !== catalogLoad) return;
          if (
            response.type === "search_response_hits" ||
            response.type === "search_response_metadata"
          )
            onHits(response.content?.results?.hits ?? []);
        },
        error: (_payload: any, err: any) => {
          if (load !== catalogLoad) return;
          const errData = err?.content ?? err;
          loadError.value = raw(
            errData?.message || errData?.error_detail || t("common.unknownError"),
          );
          // Rows from an earlier search (possibly another stream) would otherwise sit beside the error.
          services.value = [];
          syncSelectedRow();
          settlePreselect(load);
          isLoading.value = false;
          isSearching.value = false;
        },
        complete: () => {
          if (load !== catalogLoad) return;
          done();
        },
        reset: () => {
          if (load !== catalogLoad) return;
          services.value = [];
          settlePreselect(load);
          isLoading.value = false;
          isSearching.value = false;
        },
      },
    );
  };
  // The split query returns one row per env group, so its cap counts groups.
  const envGroups = new Map<string, Map<string | null, CatalogEnvNumbers>>();
  const capped = () =>
    (byEnv ? [...envGroups.values()].reduce((sum, groups) => sum + groups.size, 0) : rows.size) >=
    CATALOG_ROWS;
  const finish = () => {
    // Each batch holds partial results, so the rows and every count drawn from them change once, here.
    publish();
    rowsCapped.value = capped();
    loadedFor.value = { stream: streamName, period, rows: services.value };
    timeRange.value = { startTime: start_time, endTime: end_time };
    syncSelectedRow();
    settlePreselect(load);
    isLoading.value = false;
    isSearching.value = false;
    lastRunAt.value = Date.now();
  };

  await search(
    sql,
    (hits) => {
      for (const hit of hits) {
        const { id, name, inferredName, inferredSystem, inferredType } = rowOf(hit);
        const spellings: string[] | undefined =
          !inferredName && Array.isArray(hit.service_names)
            ? hit.service_names.map(String)
            : undefined;
        const numbers = numbersOf(hit);
        // A batch can repeat a group, so each env keeps its latest numbers.
        if (byEnv) {
          const env = hit._env ?? null;
          if (!envGroups.has(id)) envGroups.set(id, new Map());
          envGroups.get(id)!.set(env, { env, ...numbers });
        }
        const previous = rows.get(id);
        rows.set(id, {
          where_key: hit.where_key || "",
          id,
          service_name: name,
          service_names: spellings
            ? [...new Set([...(previous?.service_names ?? []), ...spellings])]
            : undefined,
          ...numbers,
          status: serviceHealthFromErrorRate(numbers.error_rate),
          is_real_service: Math.max(previous?.is_real_service ?? 0, hit._is_real_service ?? 0),
          infer_service_name: inferredName,
          infer_service_system: inferredSystem,
          infer_service_type: inferredType,
        });
        if (hit._is_real_service) (spellings ?? [name]).forEach((n) => realNames.add(n));
      }
    },
    () => {
      // A capped split can drop some of a place's envs, so no env pick may read its groups.
      const partial = capped();
      if (!partial)
        for (const [id, groups] of envGroups) rows.get(id)!.env_numbers = [...groups.values()];
      // A place's percentiles cannot be rebuilt from its envs' groups, so those rows read the whole-place query.
      const mixed = new Set(
        [...envGroups].filter(([, groups]) => partial || groups.size > 1).map(([id]) => id),
      );
      if (!mixed.size) return finish();
      return search(
        wholeSql,
        (hits) => {
          for (const hit of hits) {
            const { id, name } = rowOf(hit);
            const row = rows.get(id);
            if (!row || !mixed.has(id)) continue;
            const numbers = numbersOf(hit);
            Object.assign(row, numbers, {
              service_name: name,
              status: serviceHealthFromErrorRate(numbers.error_rate),
            });
          }
        },
        finish,
      );
    },
  );
}

// Public API for the parent page header (mirrors ServiceGraph's shape:
// refresh + loading + lastRunAt) plus the catalog's own members.
defineExpose({
  loadServicesCatalog,
  streamFilter,
  refresh: refreshCatalog,
  loading: computed(() => isLoading.value || isSearching.value),
  lastRunAt,
});

// Keep streamFilter in sync when Traces/Spans tab changes the global stream
watch(
  () => searchObj.data.stream.selectedStream.value,
  (newStream) => {
    if (newStream && newStream !== streamFilter.value) {
      streamFilter.value = newStream;
      localStorage.setItem("servicesCatalog_streamFilter", newStream);
    }
  },
);

watch(
  () => [
    streamFilter.value,
    searchObj.data.datetime.startTime,
    searchObj.data.datetime.endTime,
    searchObj.data.datetime.relativeTimePeriod,
  ],
  () => {
    if (!streamsLoaded.value) return;
    // This component only renders on its own route now, so no search-mode
    // guard is needed — if it is mounted, it is the visible view.
    loadServicesCatalog();
  },
);

// The traces search writes the range into the URL only when it runs, and the catalog never runs it.
watch(
  periodKey,
  () => {
    const current = router.currentRoute.value.query;
    const next = catalogRangeQuery(current, searchObj.data.datetime);
    if (["period", "from", "to"].some((key) => current[key] !== next[key]))
      void router.replace({ query: withCatalogFilters(next) });
  },
  { immediate: true },
);

onMounted(async () => {
  await loadAvailableStreams();
  streamsLoaded.value = true;
  loadServicesCatalog();
});

onUnmounted(() => {
  if (currentTraceId) {
    cancelStreamQueryBasedOnRequestId({
      trace_id: currentTraceId,
      org_id: searchObj.organizationIdentifier,
    });
  }
});
</script>

<style scoped>
/* keep(lib-override:o-tabs): the vertical entity-type rail restyles OTabs' own
   .o-tabs / .o-tabs--vertical / .o-tab DOM (rendered by the OTabs/OTab library
   components) so the active row matches the Dashboards folder-list rail —
   reachable only via :deep. */
.catalog-type-filter :deep(.o-tabs) {
  height: auto !important;
  max-height: none !important;
}

.catalog-type-filter :deep(.o-tabs--vertical) {
  margin: 0;
}

/* Horizontal padding intentionally omitted — OTab's vertical variant derives it
   from --spacing-page-edge so this rail lines up with the page header. */
.catalog-type-filter :deep(.o-tabs--vertical .o-tab) {
  justify-content: flex-start;
  border-radius: 0.5rem;
  font-weight: 500;
  width: 100%;
}
</style>
