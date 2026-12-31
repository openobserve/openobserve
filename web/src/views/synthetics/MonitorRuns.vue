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
  MonitorRuns — Chrome-less tabbed content for the Monitor Runs page.

  Two tabs (OTabs):
    - Overview: KPI cards, charts, breakdown cards, filter bar, runs table
    - Steps: Step analysis table with expandable rows
    - Errors: Error pattern grouping

  Runs table features:
    - Column resize (drag header edges) and column reorder (drag headers)
    - OTimeCell for date columns (Scheduled At, Last Run At)
    - Icons in cells (browser logos, location cloud icons, device icons)
    - Icons in filter dropdowns (browser, device, location selects)

  This component is chrome-less — it does NOT render OPageHeader.
  The parent (MonitorResults.vue) owns the header. This component is the
  content below it, following the LLMInsightsDashboard pattern.
-->

<template>
  <div class="monitor-runs flex h-full flex-col" data-test="synthetics-monitor-runs">
    <!-- Full-page empty state — replaces the entire content area when no
         runs exist in the current time window. The parent (MonitorResults)
         passes lastTriggeredAt to distinguish "never triggered" from "no
         runs in this window." -->
    <template v-if="emptyPage">
      <div class="flex flex-1 items-center justify-center">
        <OEmptyState
          size="hero"
          :illustration="emptyPage.illustration"
          :title="emptyPage.title"
          :description="emptyPage.description"
          data-test="monitor-runs-page-empty"
        >
          <template #actions>
            <EmptyStateActionCard
              v-if="emptyPage.canJump"
              icon="schedule"
              :label="t('synthetics.results.jumpToLatestData')"
              :sublabel="raw(lastTriggeredAtSublabel)"
              data-test="monitor-runs-empty-jump-latest"
              @click="handleJumpToLatestData"
            />
            <EmptyStateActionCard
              v-else
              icon="play-arrow"
              :label="t('synthetics.results.triggerRunNow')"
              :sublabel="t('synthetics.results.triggerRunNowDesc')"
              data-test="monitor-runs-empty-trigger-run"
              @click="handleEmptyStateAction('trigger-run')"
            />
            <EmptyStateActionCard
              v-if="hasActiveFilters"
              icon="filter-list"
              :label="t('synthetics.results.clearFilters')"
              :sublabel="t('synthetics.results.clearFiltersDesc')"
              data-test="monitor-runs-empty-clear-filters"
              @click="handleEmptyStateAction('clear-filters')"
            />
          </template>
        </OEmptyState>
      </div>
    </template>

    <QueryErrorState
      v-else-if="kpiError && histogramError && runsError"
      :title="t('synthetics.failedToLoadResults')"
      :error-msg="kpiError"
    >
      <template #actions>
        <EmptyStateActionCard
          icon="refresh"
          :label="t('common.retry')"
          data-test="monitor-runs-page-error-retry"
          @click="emit('refresh')"
        />
      </template>
    </QueryErrorState>

    <!-- ── Tabs ──────────────────────────────────────────────────────── -->
    <template v-else>
      <FeatureLockExempt class="contents">
        <OTabs v-model="activeTab" class="px-page-edge border-border-default shrink-0 border-b">
          <OTab name="overview" data-test="monitor-runs-tab-overview">
            {{ t("synthetics.runs.tabOverview") }}
          </OTab>
          <OTab v-if="isBrowser" name="steps" data-test="monitor-runs-tab-steps">
            {{ t("synthetics.runs.tabSteps") }}
          </OTab>
        </OTabs>
      </FeatureLockExempt>

      <div class="min-h-0 flex-1">
        <OTabPanels v-model="activeTab" grow scroll="y" class="h-full min-h-0">
          <!-- ════════════ OVERVIEW ════════════ -->
          <OTabPanel name="overview">
            <div class="mx-auto flex flex-col gap-2 py-2">
              <!-- Status Timeline — gated on runs query -->
              <template v-if="runsLoading || !runsHasLoadedOnce">
                <div class="px-page-edge">
                  <div
                    class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                  >
                    <div class="flex items-center gap-2 px-3.5 pt-2.5 pb-2">
                      <SkeletonBox width="6.25rem" height="0.875rem" rounded-default />
                      <span class="flex-1" />
                      <SkeletonBox width="2.8125rem" height="0.75rem" rounded-default />
                      <SkeletonBox width="3.125rem" height="0.75rem" rounded-default />
                      <SkeletonBox width="2.8125rem" height="0.75rem" rounded-default />
                    </div>
                    <div class="border-border-default border-t" />
                    <div class="flex flex-col gap-1 px-3.5 py-2">
                      <div class="flex items-center gap-1">
                        <div class="h-5 w-5 shrink-0" />
                        <div class="rounded-default flex h-6.5 flex-1 items-stretch gap-0.5">
                          <div
                            v-for="n in 26"
                            :key="n"
                            class="rounded-default bg-border-default h-full flex-1 opacity-40"
                          />
                        </div>
                        <div class="h-5 w-5 shrink-0" />
                      </div>
                      <div class="flex justify-between">
                        <SkeletonBox width="3.75rem" height="0.625rem" rounded-default />
                        <SkeletonBox width="5rem" height="0.625rem" rounded-default />
                        <SkeletonBox width="3.75rem" height="0.625rem" rounded-default />
                      </div>
                    </div>
                  </div>
                </div>
              </template>
              <!-- Status Timeline — runs query error state -->
              <template v-else-if="runsError">
                <div class="px-page-edge">
                  <div
                    class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                  >
                    <div class="flex items-center gap-2 px-3.5 pt-2.5 pb-2">
                      <span class="text-text-heading text-sm font-bold">{{
                        t("synthetics.runs.statusTimeline")
                      }}</span>
                    </div>
                    <div class="border-border-default border-t" />
                    <div
                      class="text-status-error-text flex items-center justify-center py-6 text-xs"
                    >
                      <span class="flex items-center gap-1">
                        <OIcon name="error" size="xs" />
                        {{ runsError }}
                      </span>
                    </div>
                  </div>
                </div>
              </template>
              <template v-else>
                <div class="px-page-edge">
                  <MonitorStatusTimeline
                    :segments="timelineSegments"
                    :lanes="timelineLanes"
                    :is-browser="isBrowser"
                    :truncated="timelineTruncated"
                    :fail-count="timelineFailCount"
                    :pass-count="timelinePassCount"
                    :mixed-count="timelineMixedCount"
                    :not-measured-count="timelineNotMeasuredCount"
                    :start-label="timelineStartLabel"
                    :end-label="timelineEndLabel"
                  />
                </div>
              </template>

              <!-- KPI Cards — gated on KPI + last-run queries -->
              <template v-if="kpiLoading || !kpiHasLoadedOnce">
                <div class="px-page-edge">
                  <div class="grid grid-cols-2 gap-2.5 @md/page:grid-cols-4 @4xl/page:grid-cols-7">
                    <div
                      v-for="n in 7"
                      :key="n"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col gap-2 border px-3.5 pt-2.5 pb-2.5"
                    >
                      <SkeletonBox width="60%" height="0.6875rem" rounded-default />
                      <SkeletonBox width="55%" height="1.375rem" rounded-default />
                    </div>
                  </div>
                </div>
              </template>
              <template v-else>
                <div v-if="kpiError" class="px-page-edge">
                  <div class="flex items-center gap-2 px-2" data-test="monitor-runs-kpi-error">
                    <OIcon name="error-outline" size="xs" class="text-status-error-text shrink-0" />
                    <OTruncatedText :lines="2" class="text-status-error-text flex-1 text-xs">{{
                      kpiError
                    }}</OTruncatedText>
                    <OButton
                      variant="ghost"
                      size="xs"
                      class="text-xs! underline!"
                      data-test="monitor-runs-kpi-retry-btn"
                      @click="emit('refresh')"
                    >
                      {{ t("common.retry") }}
                    </OButton>
                  </div>
                </div>
                <div v-if="!kpiError || hasKpiData" class="px-page-edge">
                  <div class="grid grid-cols-2 gap-2.5 @md/page:grid-cols-4 @4xl/page:grid-cols-7">
                    <div
                      v-for="card in kpiCards"
                      :key="card.key"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col gap-1 border px-2 pt-2.5 pb-2.5 transition-shadow duration-200 hover:shadow-sm"
                      :data-test="`monitor-runs-kpi-${card.key}`"
                    >
                      <div class="flex flex-col gap-1">
                        <div class="kpi-label text-2xs text-text-muted font-semibold">
                          {{ card.label }}
                          <span v-if="card.unit"> ({{ card.unit }}) </span>
                        </div>
                        <div class="flex items-baseline gap-[0.2rem]">
                          <span
                            class="text-text-heading text-xl leading-none font-bold"
                            :class="card.valueClass"
                          >
                            {{ card.value }}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>

              <!-- Charts — gated on histogram query -->
              <template v-if="histogramLoading || !histogramHasLoadedOnce">
                <div class="px-page-edge">
                  <div class="grid grid-cols-1 gap-2 @2xl/page:grid-cols-2">
                    <div
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <SkeletonBox width="6.875rem" height="0.875rem" rounded-default />
                        <span class="flex-1" />
                        <SkeletonBox width="5rem" height="1.25rem" rounded-default />
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="p-4">
                        <SkeletonBox width="100%" height="10rem" rounded-default />
                      </div>
                    </div>
                    <div
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <SkeletonBox width="7.5rem" height="0.875rem" rounded-default />
                        <span class="flex-1" />
                        <SkeletonBox width="5.625rem" height="1.25rem" rounded-default />
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="p-4">
                        <SkeletonBox width="100%" height="10rem" rounded-default />
                      </div>
                    </div>
                  </div>
                </div>
              </template>
              <template v-else>
                <div class="px-page-edge">
                  <div class="grid grid-cols-1 gap-2 @2xl/page:grid-cols-2">
                    <div
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.results.responseTime") }}
                        </span>
                        <span class="flex-1" />
                        <OBadge v-if="!histogramError" variant="default" size="sm">
                          {{ t("synthetics.results.p95Label") }} {{ p95Label }}
                        </OBadge>
                        <span
                          v-else
                          class="text-status-error-text inline-flex items-center gap-1 text-xs"
                        >
                          <OIcon name="error_outline" size="xs" />
                          {{ t("synthetics.results.error") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="min-h-45 p-0">
                        <ChartRenderer
                          v-if="!histogramError"
                          :data="{ options: responseChartOption }"
                          height="11.25rem"
                        />
                        <div
                          v-else
                          class="text-text-secondary flex h-45 flex-col items-center justify-center gap-1 text-sm"
                        >
                          <OIcon name="error_outline" size="sm" class="text-status-error-text" />
                          <span>{{ histogramError }}</span>
                        </div>
                      </div>
                    </div>
                    <div
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.errorsOverTime") }}
                        </span>
                        <span class="flex-1" />
                        <OBadge v-if="!histogramError" variant="error" size="sm">
                          {{ t("synthetics.runs.failedCount", { count: failCount }) }}
                        </OBadge>
                        <span
                          v-else
                          class="text-status-error-text inline-flex items-center gap-1 text-xs"
                        >
                          <OIcon name="error_outline" size="xs" />
                          {{ t("synthetics.results.error") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="min-h-45 p-0">
                        <ChartRenderer
                          v-if="!histogramError"
                          :data="{ options: errorChartOption }"
                          height="11.25rem"
                        />
                        <div
                          v-else
                          class="text-text-secondary flex h-45 flex-col items-center justify-center gap-1 text-sm"
                        >
                          <OIcon name="error_outline" size="sm" class="text-status-error-text" />
                          <span>{{ histogramError }}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>

              <!-- Breakdown Cards — gated on runs query -->
              <template v-if="runsLoading || !runsHasLoadedOnce">
                <div class="px-page-edge">
                  <div :class="['grid gap-2', breakdownGridClass]">
                    <div
                      v-for="n in breakdownCardCount"
                      :key="n"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <SkeletonBox width="1rem" height="1rem" :custom-radius="'0.25rem'" />
                        <SkeletonBox width="6.875rem" height="0.875rem" rounded-default />
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="flex flex-col px-2 py-2">
                        <div
                          v-for="row in 3"
                          :key="row"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <SkeletonBox width="1rem" height="1rem" :custom-radius="'0.25rem'" />
                          <SkeletonBox width="4.375rem" height="0.75rem" rounded-default />
                          <div class="bg-border-default h-1.5 flex-1 rounded-full opacity-30" />
                          <SkeletonBox width="2.25rem" height="0.75rem" rounded-default />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>
              <!-- Breakdown Cards — runs query error state -->
              <template v-else-if="runsError">
                <div class="px-page-edge">
                  <div :class="['grid gap-2', breakdownGridClass]">
                    <div
                      v-for="dim in breakdownDimensions"
                      :key="dim"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <span class="text-text-heading text-sm font-bold">
                          {{
                            dim === "Environment"
                              ? t("synthetics.runs.passRateByEnvironment")
                              : dim === "Browser"
                                ? t("synthetics.runs.passRateByBrowser")
                                : dim === "DurationByLocation"
                                  ? t("synthetics.runs.durationByLocation")
                                  : dim === "Location"
                                    ? t("synthetics.runs.passRateByLocation")
                                    : t("synthetics.runs.passRateByDevice")
                          }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div
                        class="text-status-error-text flex items-center justify-center py-8 text-xs"
                      >
                        <span class="flex items-center gap-1">
                          <OIcon name="error" size="xs" />
                          {{ runsError }}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </template>
              <template v-else>
                <div class="px-page-edge">
                  <div :class="['grid gap-2', breakdownGridClass]">
                    <div
                      v-if="envAware"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                      data-test="monitor-runs-env-breakdown"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <OIcon name="layers" size="sm" class="text-accent" />
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.passRateByEnvironment") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="px-2 py-2">
                        <div
                          v-for="e in envBreakdown"
                          :key="e.name"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <OIcon :name="e.icon" size="sm" class="text-text-secondary flex-none" />
                          <OTruncatedText
                            class="text-text-body w-20 flex-none font-mono text-xs font-semibold"
                          >
                            {{ e.name }}
                          </OTruncatedText>
                          <div
                            class="bg-text-disabled/25! h-1.5 min-w-10 flex-1 overflow-hidden rounded-full"
                          >
                            <div
                              class="h-full rounded-full"
                              :style="{ width: e.pct, background: e.barColor }"
                            />
                          </div>
                          <span
                            class="w-12 text-right font-mono text-xs font-bold tabular-nums"
                            :style="{ color: e.textColor }"
                          >
                            {{ e.pct }}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div
                      v-if="isBrowser"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <OIcon name="language" size="sm" class="text-accent" />
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.passRateByBrowser") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="px-2 py-2">
                        <div
                          v-for="b in browserBreakdown"
                          :key="b.name"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <OIcon :name="b.icon" size="sm" class="text-text-secondary flex-none" />
                          <OTruncatedText
                            class="text-text-body w-20 flex-none text-xs font-semibold"
                          >
                            {{ b.name }}
                          </OTruncatedText>
                          <div
                            class="bg-text-disabled/25! h-1.5 min-w-10 flex-1 overflow-hidden rounded-full"
                          >
                            <!-- :style for dynamic bar width + computed color — inline required for per-breakdown values -->
                            <div
                              class="h-full rounded-full"
                              :style="{ width: b.barPct || b.pct, background: b.barColor }"
                            />
                          </div>
                          <span
                            class="w-12 text-right font-mono text-xs font-bold tabular-nums"
                            :style="{ color: b.textColor }"
                          >
                            {{ b.pct }}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <OIcon name="location-on" size="sm" class="text-accent" />
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.passRateByLocation") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="px-2 py-2">
                        <div
                          v-for="l in locationBreakdown"
                          :key="l.id ?? l.name"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <OIcon :name="l.icon" size="sm" class="text-text-secondary flex-none" />
                          <OTruncatedText class="text-text-body w-40 text-xs font-semibold">
                            {{ l.name }}
                          </OTruncatedText>
                          <div
                            class="bg-text-disabled/25! h-1.5 min-w-10 flex-1 overflow-hidden rounded-full"
                          >
                            <div
                              class="h-full rounded-full"
                              :style="{ width: l.barPct || l.pct, background: l.barColor }"
                            />
                          </div>
                          <span
                            class="w-12 text-right font-mono text-xs font-bold tabular-nums"
                            :style="{ color: l.textColor }"
                          >
                            {{ l.pct }}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div
                      v-if="isBrowser"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <OIcon name="devices" size="sm" class="text-accent" />
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.passRateByDevice") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="px-2 py-2">
                        <div
                          v-for="d in deviceBreakdown"
                          :key="d.name"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <OIcon :name="d.icon" size="sm" class="text-text-secondary flex-none" />
                          <OTruncatedText
                            class="text-text-body text-capitalize w-18 flex-none text-xs font-semibold"
                          >
                            {{ d.name }}
                          </OTruncatedText>
                          <div
                            class="bg-text-disabled/25! h-1.5 min-w-10 flex-1 overflow-hidden rounded-full"
                          >
                            <div
                              class="h-full rounded-full"
                              :style="{ width: d.pct, background: d.barColor }"
                            />
                          </div>
                          <span
                            class="w-12 text-right font-mono text-xs font-bold tabular-nums"
                            :style="{ color: d.textColor }"
                          >
                            {{ d.pct }}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div
                      v-if="!isBrowser"
                      class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                    >
                      <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                        <OIcon name="schedule" size="sm" class="text-accent" />
                        <span class="text-text-heading text-sm font-bold">
                          {{ t("synthetics.runs.durationByLocation") }}
                        </span>
                      </div>
                      <div class="border-border-default border-t" />
                      <div class="px-2 py-2">
                        <div
                          v-for="d in locationDurationBreakdown"
                          :key="d.id ?? d.name"
                          class="border-border-default flex items-center gap-3 border-b py-2.25 last:border-b-0"
                        >
                          <OIcon :name="d.icon" size="sm" class="text-text-secondary flex-none" />
                          <OTruncatedText class="text-text-body w-34 text-xs font-semibold">
                            {{ d.name }}
                          </OTruncatedText>
                          <div
                            class="bg-text-disabled/25! h-1.5 min-w-10 flex-1 overflow-hidden rounded-full"
                          >
                            <div
                              class="h-full rounded-full"
                              :style="{ width: d.barPct || d.pct, background: d.barColor }"
                            />
                          </div>
                          <span
                            class="w-12 text-right font-mono text-xs font-bold tabular-nums"
                            :style="{ color: d.textColor }"
                          >
                            {{ d.pct }}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>

              <!-- Filter bar -->
              <div class="flex flex-wrap items-center gap-2 px-2">
                <OToggleGroup v-model="statusFilter" variant="default">
                  <OToggleGroupItem
                    v-for="so in statusOptions"
                    :key="so.key"
                    :value="so.key"
                    size="sm"
                    :data-test="`monitor-runs-status-filter-${so.key}`"
                  >
                    <template #icon-left>
                      <span
                        class="h-[0.4375rem] w-[0.4375rem] rounded-full"
                        :style="{ background: so.dot }"
                      />
                    </template>
                    {{ so.label }}
                  </OToggleGroupItem>
                </OToggleGroup>

                <OSelect
                  v-if="isBrowser"
                  v-model="browserFilter"
                  :options="browserOptions"
                  icon-key="icon"
                  size="md"
                  class="w-35!"
                  data-test="monitor-runs-filter-browser"
                />
                <OSelect
                  v-if="isBrowser"
                  v-model="deviceFilter"
                  :options="deviceOptions"
                  icon-key="icon"
                  size="md"
                  class="w-35!"
                  data-test="monitor-runs-filter-device"
                />
                <OSelect
                  v-model="locationFilter"
                  :options="locationOptions"
                  icon-key="icon"
                  size="md"
                  class="w-35!"
                  data-test="monitor-runs-filter-location"
                />

                <!-- Failure-specific filters -->
                <template v-if="statusFilter === 'fail' && false">
                  <OSeparator orientation="vertical" class="h-5" />
                  <OSelect
                    v-model="failedStepFilter"
                    :options="failedStepOptions"
                    size="sm"
                    class="w-40"
                    data-test="monitor-runs-filter-step"
                  />
                  <OInput
                    v-model="locatorFilter"
                    size="sm"
                    :placeholder="t('synthetics.runs.locatorPlaceholder')"
                    class="w-42.5"
                    data-test="monitor-runs-filter-locator"
                  />
                  <OSelect
                    v-model="actionFilter"
                    :options="actionOptions"
                    size="sm"
                    class="w-32.5"
                    data-test="monitor-runs-filter-action"
                  />
                </template>

                <span class="flex-1" />
                <span class="text-text-secondary text-xs">
                  {{
                    t("synthetics.runs.filterCount", {
                      current: filteredRuns.length,
                      total: allRuns.length,
                    })
                  }}
                </span>
              </div>

              <!-- Error filter indicator -->
              <div
                v-if="errorFilter"
                class="flex items-center gap-2 px-2"
                data-test="monitor-runs-error-filter-badge"
              >
                <span class="text-text-secondary text-xs">{{
                  t("synthetics.runs.filteringByErrorLabel")
                }}</span>
                <OBadge variant="error" size="sm" class="gap-1">
                  {{ errorFilter }}
                  <OButton
                    :aria-label="t('common.clearFilter')"
                    variant="ghost"
                    size="icon-xs"
                    class="text-inherit"
                    data-test="synthetics-monitor-runs-clear-error-filter-btn"
                    @click.stop="clearErrorFilter"
                  >
                    <OIcon name="close" size="xs" />
                  </OButton>
                </OBadge>
              </div>

              <!-- Runs table -->
              <OCard class="p-0">
                <OTable
                  ref="runsTableRef"
                  :columns="runColumns"
                  :data="visibleRuns"
                  :loading="runsLoading"
                  :loading-reset-key="monitorId"
                  pagination="client"
                  :page-size="pageSize"
                  :page-size-options="[10, 20, 25, 50]"
                  :current-page="currentPage"
                  sorting="client"
                  :sort-by="sortBy"
                  :sort-order="sortOrder"
                  @update:current-page="currentPage = $event"
                  @update:page-size="pageSize = $event"
                  @update:sort-by="sortBy = $event"
                  @update:sort-order="sortOrder = $event"
                  row-key="id"
                  :show-global-filter="false"
                  :enable-column-resize="true"
                  :enable-column-reorder="true"
                  data-test="monitor-runs-runs-table"
                  @row-click="openRun"
                >
                  <template #cell-status="{ row }">
                    <OBadge :variant="(row as VisibleRun).statusBadgeVariant" size="sm" dot>
                      {{ (row as VisibleRun).statusLabel }}
                    </OBadge>
                  </template>
                  <template #cell-environment="{ row }">
                    <span
                      v-if="(row as VisibleRun).environment"
                      class="text-text-body inline-flex max-w-full items-center gap-1 font-mono text-sm"
                    >
                      <OIcon name="layers" size="sm" class="text-text-secondary" />
                      <OTruncatedText>{{ (row as VisibleRun).environment }}</OTruncatedText>
                    </span>
                    <span v-else class="text-text-muted text-sm">—</span>
                  </template>
                  <template #cell-scheduled_at="{ row }">
                    <OTimeCell
                      :value="(row as VisibleRun).scheduledTs"
                      unit="ms"
                      mode="absolute"
                      :empty-label="raw('—')"
                    />
                  </template>
                  <template #cell-last_run_at="{ row }">
                    <OTimeCell
                      :value="(row as VisibleRun).lastRunTs"
                      unit="ms"
                      mode="absolute"
                      :empty-label="raw('—')"
                    />
                  </template>
                  <template #cell-duration="{ row }">
                    <span class="text-sm tabular-nums">
                      {{ (row as VisibleRun).duration }}
                    </span>
                  </template>
                  <template #cell-location="{ row }">
                    <span class="text-text-body inline-flex max-w-full items-center gap-1 text-sm">
                      <OIcon :name="locationIcon((row as VisibleRun).location)" size="sm" />
                      <OTruncatedText>{{
                        locationLabel((row as VisibleRun).location)
                      }}</OTruncatedText>
                    </span>
                  </template>
                  <template #cell-browser="{ row }">
                    <span class="text-text-body inline-flex max-w-full items-center gap-1 text-sm">
                      <OIcon :name="browserIcon((row as VisibleRun).browser)" size="sm" />
                      <OTruncatedText>{{ (row as VisibleRun).browser }}</OTruncatedText>
                    </span>
                  </template>
                  <template #cell-device="{ row }">
                    <span class="text-text-body inline-flex max-w-full items-center gap-1 text-sm">
                      <OIcon :name="deviceIconName((row as VisibleRun).device)" size="sm" />
                      <OTruncatedText>{{
                        deviceDisplay((row as VisibleRun).device)
                      }}</OTruncatedText>
                    </span>
                  </template>
                  <template #cell-trigger_type="{ row }">
                    <span class="text-text-body text-sm">
                      {{ (row as VisibleRun).triggerType }}
                    </span>
                  </template>

                  <!-- Empty state: smart — differentiates "never run" vs "no runs in window" -->
                  <template #empty>
                    <div v-if="runsError || (kpiHasLoadedOnce && !kpiLoading)" class="px-page-edge">
                      <QueryErrorState v-if="runsError" size="block" :error-msg="runsError">
                        <template #actions>
                          <OButton
                            variant="outline"
                            size="sm"
                            icon-left="refresh"
                            data-test="monitor-runs-table-retry-btn"
                            @click="emit('refresh')"
                          >
                            {{ t("common.retry") }}
                          </OButton>
                        </template>
                      </QueryErrorState>

                      <OEmptyState
                        v-else-if="kpiError && hasActiveFilters && synthetics.runs.value.length > 0"
                        size="block"
                        illustration="no-results"
                        :title="
                          t('emptyState.filtered.title', {
                            noun: t('emptyState.filtered.fallbackNoun'),
                          })
                        "
                        :description="
                          t('emptyState.filtered.description', {
                            noun: t('emptyState.filtered.fallbackNoun'),
                          })
                        "
                        data-test="monitor-runs-empty"
                      >
                        <template #actions>
                          <EmptyStateActionCard
                            icon="filter-list"
                            :label="t('synthetics.results.clearFilters')"
                            :sublabel="t('synthetics.results.clearFiltersDesc')"
                            data-test="monitor-runs-empty-clear-filters"
                            @click="handleEmptyStateAction('clear-filters')"
                          />
                        </template>
                      </OEmptyState>

                      <!-- Monitor has runs elsewhere — guide to last run + optionally clear filters -->
                      <OEmptyState
                        v-else-if="synthetics.kpi.value.totalRuns > 0 || kpiError"
                        size="block"
                        illustration="no-results"
                        :title="t('synthetics.results.noRunsInWindow')"
                        :description="
                          kpiError ? undefined : t('synthetics.results.noRunsInWindowDesc')
                        "
                        data-test="monitor-runs-empty"
                      >
                        <template #actions>
                          <EmptyStateActionCard
                            v-if="lastRunLabel"
                            icon="schedule"
                            :label="t('synthetics.results.jumpToLastRun')"
                            :sublabel="raw(lastRunLabel)"
                            data-test="monitor-runs-empty-jump-last-run"
                            @click="handleEmptyStateAction('jump-to-last-run')"
                          />
                          <EmptyStateActionCard
                            v-if="hasActiveFilters"
                            icon="filter-list"
                            :label="t('synthetics.results.clearFilters')"
                            :sublabel="t('synthetics.results.clearFiltersDesc')"
                            data-test="monitor-runs-empty-clear-filters"
                            @click="handleEmptyStateAction('clear-filters')"
                          />
                        </template>
                      </OEmptyState>

                      <!-- Monitor has never been run — prompt to trigger -->
                      <OEmptyState
                        v-else
                        size="block"
                        illustration="browser-check"
                        :title="t('synthetics.results.noRunsYet')"
                        :description="t('synthetics.results.noRunsYetDesc')"
                        data-test="monitor-runs-empty"
                      >
                        <template #actions>
                          <EmptyStateActionCard
                            icon="play-arrow"
                            :label="t('synthetics.results.triggerRunNow')"
                            :sublabel="t('synthetics.results.triggerRunNowDesc')"
                            data-test="monitor-runs-empty-trigger-run"
                            @click="handleEmptyStateAction('trigger-run')"
                          />
                        </template>
                      </OEmptyState>
                    </div>
                  </template>
                </OTable>
              </OCard>
            </div>
          </OTabPanel>

          <!-- ════════════ STEPS ════════════ -->
          <!-- ════════════ STEPS ════════════ -->
          <OTabPanel name="steps">
            <div class="mx-auto flex flex-col gap-2">
              <!--
                P2a — the tally takes the newest N executions, so on a busy check
                it describes a window far shorter than the one the picker shows.
                A 1-minute check across 2 locations x 4 browser/device combos
                produces 11 520 executions a day: a 5000-row cap is about ten
                hours of a "last 7 days" selection. The numbers were right; the
                label was wrong, and silently so.
              -->
              <p
                v-if="!stepsLoading && stepsCoverage.truncated"
                class="text-text-secondary px-2 text-xs"
                data-test="monitor-runs-steps-coverage"
              >
                {{
                  t("synthetics.runs.stepsWindowTruncated", {
                    count: stepsCoverage.executions,
                    from: fmtTimestamp(stepsCoverage.fromMs),
                    to: fmtTimestamp(stepsCoverage.toMs),
                  })
                }}
              </p>
              <!-- Errors have no steps, so they're absent below; point to where they are counted. -->
              <p
                v-if="!stepsLoading && kpiErrorRuns > 0"
                class="text-text-secondary px-2 text-xs"
                data-test="monitor-runs-steps-error-note"
              >
                {{ t("synthetics.runs.stepsErrorExcluded", { count: kpiErrorRuns }) }}
              </p>
              <!-- Loading skeleton -->
              <template v-if="stepsLoading || !stepsHasLoadedOnce">
                <div class="grid grid-cols-1 gap-2 @2xl/page:grid-cols-2">
                  <div
                    class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                  >
                    <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                      <SkeletonBox width="6.25rem" height="0.875rem" rounded-default />
                    </div>
                    <div class="border-border-default border-t" />
                    <div class="p-4">
                      <SkeletonBox width="100%" height="10rem" rounded-default />
                    </div>
                  </div>
                  <div
                    class="card-container rounded-default bg-surface-base border-border-default flex flex-col overflow-hidden border"
                  >
                    <div class="flex items-center gap-2 px-2 pt-2.5 pb-2">
                      <SkeletonBox width="6.25rem" height="0.875rem" rounded-default />
                    </div>
                    <div class="border-border-default border-t" />
                    <div class="p-4">
                      <SkeletonBox width="100%" height="10rem" rounded-default />
                    </div>
                  </div>
                </div>
                <div v-for="n in 5" :key="n" class="card-container rounded-default overflow-hidden">
                  <div class="bg-border-default h-10 opacity-20" />
                </div>
              </template>

              <!-- Steps query error — compact inline indicator -->
              <template v-else-if="stepsError">
                <div class="flex items-center gap-2 px-2" data-test="monitor-runs-steps-error">
                  <OIcon name="error_outline" size="xs" class="text-status-error-text shrink-0" />
                  <OTruncatedText :lines="2" class="text-status-error-text flex-1 text-xs">{{
                    stepsError
                  }}</OTruncatedText>
                  <OButton
                    variant="ghost"
                    size="xs"
                    class="text-xs! underline!"
                    data-test="monitor-runs-steps-retry-btn"
                    @click="emit('refresh')"
                  >
                    {{ t("synthetics.journey.retry") }}
                  </OButton>
                </div>
              </template>

              <!-- Real content -->
              <template v-else>
                <!-- Steps Analysis Table -->
                <OCard class="p-0">
                  <OTable
                    :data="stepTableRows"
                    :columns="stepTableColumns"
                    row-key="id"
                    :pagination="'none'"
                    :sorting="'client'"
                    :show-global-filter="false"
                    :show-header="true"
                    :dense="true"
                    :bordered="true"
                    :enable-column-resize="true"
                    :enable-column-reorder="true"
                    :fill-height="false"
                  >
                    <!-- cell-name: Step name -->
                    <template #cell-name="{ row }">
                      <div class="min-w-0">
                        <OTruncatedText as="div" class="text-text-heading text-xs font-semibold">
                          {{ row.name }}
                        </OTruncatedText>
                      </div>
                    </template>

                    <!-- cell-failRate: Colored percentage + bar -->
                    <template #cell-failRate="{ row }">
                      <div class="flex flex-col gap-1">
                        <span
                          class="font-mono text-xs font-bold tabular-nums"
                          :style="{ color: row.failColor }"
                        >
                          {{ row.failRatePct }}%&ensp;<span class="text-text-muted font-normal">{{
                            row.failCount
                          }}</span>
                        </span>
                        <div class="bg-text-disabled/25! h-1.25 overflow-hidden rounded-full">
                          <div
                            class="h-full rounded-full"
                            :style="{ width: row.failRateBarPct, background: row.failBarColor }"
                          />
                        </div>
                      </div>
                    </template>

                    <!-- cell-flakyRate: Colored percentage -->
                    <template #cell-flakyRate="{ row }">
                      <span
                        class="font-mono text-xs tabular-nums"
                        :style="{ color: row.flakyColor }"
                      >
                        {{ row.flakyRatePct }}%&ensp;<span class="text-text-muted font-normal">{{
                          row.flakyCount
                        }}</span>
                      </span>
                    </template>

                    <!-- cell-avgDuration: Duration + bar -->
                    <template #cell-avgDuration="{ row }">
                      <div class="flex flex-col gap-1">
                        <span class="text-text-body font-mono text-xs tabular-nums">{{
                          row.avgDuration
                        }}</span>
                        <div class="bg-text-disabled/25! h-1.25 overflow-hidden rounded-full">
                          <div
                            class="bg-progress-track-fill h-full rounded-full"
                            :style="{ width: row.durationBarPct }"
                          />
                        </div>
                      </div>
                    </template>

                    <!-- cell-p95Duration: Duration + bar -->
                    <template #cell-p95Duration="{ row }">
                      <div class="flex flex-col gap-1">
                        <span class="text-text-body font-mono text-xs tabular-nums">{{
                          row.p95Duration
                        }}</span>
                        <div class="bg-text-disabled/25! h-1.25 overflow-hidden rounded-full">
                          <div
                            class="bg-progress-track-fill h-full rounded-full"
                            :style="{ width: row.p95DurationBarPct }"
                          />
                        </div>
                      </div>
                    </template>

                    <!-- cell-maxDuration: Duration + bar -->
                    <template #cell-maxDuration="{ row }">
                      <div class="flex flex-col gap-1">
                        <span class="text-text-body font-mono text-xs tabular-nums">{{
                          row.maxDuration
                        }}</span>
                        <div class="bg-text-disabled/25! h-1.25 overflow-hidden rounded-full">
                          <div
                            class="bg-progress-track-fill h-full rounded-full"
                            :style="{ width: row.maxDurationBarPct }"
                          />
                        </div>
                      </div>
                    </template>

                    <!-- Empty -->
                    <template #empty>
                      <div
                        class="text-text-secondary flex items-center justify-center py-12 text-sm"
                      >
                        {{ t("synthetics.runs.noStepData") }}
                      </div>
                    </template>
                  </OTable>
                </OCard>
              </template>
            </div>
          </OTabPanel>

          <!-- ════════════ ERRORS ════════════ -->
          <OTabPanel name="errors">
            <div class="mx-auto flex flex-col gap-2 px-2 py-2 pb-7">
              <div class="flex items-center gap-2.5">
                <span class="text-text-heading text-sm font-bold">
                  {{ t("synthetics.runs.errorPatterns") }}
                </span>
                <span class="text-text-secondary text-xs">
                  {{ t("synthetics.runs.errorPatternsWindowDesc", { window: windowLabel }) }}
                </span>
              </div>

              <OCard class="p-0">
                <div
                  class="bg-surface-subtle border-border-default text-2xs text-text-secondary grid grid-cols-[1fr_6.25rem_10rem_2rem] gap-2.5 border-b px-4 py-2 font-semibold tracking-wide uppercase"
                >
                  <span>{{ t("synthetics.runs.errorPattern") }}</span>
                  <span>{{ t("synthetics.runs.count") }}</span>
                  <span>{{ t("synthetics.runs.lastSeen") }}</span>
                  <span />
                </div>
                <div
                  v-for="e in errorGroups"
                  :key="e.pattern"
                  role="button"
                  tabindex="0"
                  class="border-border-default hover:bg-surface-subtle focus-visible:ring-accent grid cursor-pointer grid-cols-[1fr_6.25rem_10rem_2rem] items-center gap-2.5 border-b px-4 py-2.75 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                  data-test="monitor-runs-error-row"
                  @click="filterByErrorPattern(e.pattern)"
                  @keydown.enter.self.prevent="filterByErrorPattern(e.pattern)"
                  @keydown.space.self.prevent="filterByErrorPattern(e.pattern)"
                >
                  <span class="text-text-body truncate font-mono text-xs tabular-nums">
                    {{ e.pattern }}
                  </span>
                  <span class="text-status-error-text text-sm font-bold">
                    {{ e.count }}
                  </span>
                  <span class="text-text-secondary text-xs">
                    {{ e.lastSeen }}
                  </span>
                  <OIcon name="filter_alt" size="sm" class="text-text-secondary" />
                </div>
              </OCard>
            </div>
          </OTabPanel>
        </OTabPanels>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { useListViewState } from "@/composables/useListViewState";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OInput from "@/lib/forms/Input/OInput.vue";
import MonitorStatusTimeline from "@/views/synthetics/MonitorStatusTimeline.vue";
import ChartRenderer from "@/components/dashboards/panels/ChartRenderer.vue";
import useSyntheticResults from "@/composables/useSyntheticResults";
import type { SyntheticRun } from "@/composables/synthetics/syntheticResultsSchema";
import { deviceIconName, deviceLabelKey } from "@/composables/synthetics/syntheticResultsSchema";
import awsSvgUrl from "@/assets/images/ingestion/aws.svg";
import gcpSvgUrl from "@/assets/images/ingestion/gcp.svg";
import chromiumSvgUrl from "@/assets/images/synthetics/chromium.svg";
import firefoxSvgUrl from "@/assets/images/synthetics/firefox.svg";
import webkitSvgUrl from "@/assets/images/synthetics/webkit.svg";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import SkeletonBox from "@/components/shared/SkeletonBox.vue";
import syntheticsService from "@/services/synthetics";
import analytics from "@/services/product_analytics";
import { locationDisplayLabel } from "@/utils/synthetics/format";
import {
  rollUpStatus,
  type ExecutionStatus,
  tallyStatuses,
  type AggregateStatus,
  type StatusTally,
} from "@/utils/synthetics/rollUpStatus";
import { confirmedStatuses, splitConfirms } from "@/utils/synthetics/confirmJobs";
import { formatTimeWithSuffix } from "@/utils/formatters";
import { toast } from "@/lib/feedback/Toast/useToast";

defineOptions({ name: "SyntheticMonitorRuns" });

const { t } = useI18nTyped();

const deviceDisplay = (id: string): I18nText => {
  const key = deviceLabelKey(id);
  return key ? t(key) : raw(id);
};

const emit = defineEmits<{
  (e: "edit"): void;
  (e: "open-run", runId: string, executionId: string): void;
  (
    e: "open-run-error",
    info: {
      errorSource: string;
      message: string;
      timestamp: number;
      location: string;
      browser: string;
      device: string;
    },
  ): void;
  (e: "refresh"): void;
  (e: "jump-to-window", startTime: number, endTime: number): void;
}>();

const store = useStore();
const route = useRoute();
const orgIdentifier = computed(() => (store.state as any).selectedOrganization?.identifier ?? "");
// The check's folder ID, carried on the results-page route as ?folder=.
// Passed to per-check API calls so RBAC can resolve folder-scoped grants.
const folderId = computed(() => String(route.query.folder ?? ""));

// id -> "Name (region)" — run records carry the raw location id (KSUID for
// private, "aws-us-east-1" for public); resolve to a human label wherever
// it's displayed. Grouping/filtering still key off the raw id.
const locationNames = ref<Record<string, string>>({});
function locationLabel(id: string): string {
  return locationNames.value[id] ?? id;
}
onMounted(async () => {
  try {
    const res = await syntheticsService.getLocations(orgIdentifier.value);
    const locations: { id: string; label: string; region: string }[] =
      (res.data as any).locations ?? [];
    locationNames.value = Object.fromEntries(
      locations.map((loc) => [loc.id, locationDisplayLabel(loc.label, loc.region)]),
    );
  } catch (err) {
    console.error("[synthetics] failed to load locations", err);
  }
});

// ── Props ────────────────────────────────────────────────────────────────
interface Props {
  monitorId: string;
  monitorName: string;
  monitorStatus?: "healthy" | "degraded" | "critical";
  /** Microsecond timestamp of the check's most recent trigger (0 = never triggered).
   * Used by the page-level empty state to distinguish "never run" vs "no runs in
   * this time window" and compute the jump-to-latest-data target. */
  lastTriggeredAt?: number;
  /** Check type ("browser" | "http" | etc.) — provided by the parent after it
   * fetches the check. Controls the tabs grid layout and step analysis visibility. */
  checkType?: string;
  /** The check's configured retry count.
   *
   * At 0 the probe never retries, so no run can ever be observed as flaky and
   * `retry_step_ids` is never written. The tiles must read "—", not "0.0%":
   * a zero is a measurement, and this is the absence of one. */
  retries?: number;
  /** The check's environment NAMES; env UI renders only from two upward. */
  environments?: string[];
  /** Environment name every query is scoped to; '' = all. */
  environmentScope?: string;
}
const props = withDefaults(defineProps<Props>(), {
  monitorStatus: "healthy",
  lastTriggeredAt: 0,
  checkType: "browser",
  retries: 0,
  environments: () => [],
  environmentScope: "",
});

const envAware = computed(() => (props.environments?.length ?? 0) >= 2);

/** Whether flakiness is observable at all for this check. */
const retriesEnabled = computed(() => props.retries > 0);

// ── Synthetic results composable ──────────────────────────────────────────
const synthetics = useSyntheticResults(t);
onBeforeUnmount(() => synthetics.cancelAll());
const kpiLoading = computed(() => synthetics.kpiLoading.value);
const histogramLoading = computed(() => synthetics.histogramLoading.value);
const runsLoading = computed(() => synthetics.runsLoading.value);
const kpiHasLoadedOnce = computed(() => synthetics.kpiHasLoadedOnce.value);
const histogramHasLoadedOnce = computed(() => synthetics.histogramHasLoadedOnce.value);
const runsHasLoadedOnce = computed(() => synthetics.runsHasLoadedOnce.value);
const stepsLoading = computed(() => synthetics.stepsLoading.value);
const stepsHasLoadedOnce = computed(() => synthetics.stepsHasLoadedOnce.value);
const kpiError = computed(() => synthetics.kpiError.value);
const histogramError = computed(() => synthetics.histogramError.value);
const runsError = computed(() => synthetics.runsError.value);
const stepsError = computed(() => synthetics.stepsError.value);
const effectiveP95Ms = computed(() => synthetics.effectiveP95Ms.value);

// ── Helpers ──────────────────────────────────────────────────────────────
function fmtDur(ms: number): string {
  return formatTimeWithSuffix(ms * 1000);
}

function browserIcon(name: string): string {
  switch (name) {
    case "Chromium":
      return "img:" + chromiumSvgUrl;
    case "Firefox":
      return "img:" + firefoxSvgUrl;
    case "WebKit":
      return "img:" + webkitSvgUrl;
    default:
      return "open-in-browser";
  }
}
function locationIcon(region: string): string {
  const prefix = region.split("-")[0].toLowerCase();
  if (prefix === "aws") return "img:" + awsSvgUrl;
  if (prefix === "gcp") return "img:" + gcpSvgUrl;
  if (/^[a-z]{2}-[a-z]+-\d+$/.test(region)) return "img:" + awsSvgUrl;
  if (/^[a-z]+-[a-z]+\d*$/.test(region)) return "img:" + gcpSvgUrl;
  return "location-on";
}

// ── State ────────────────────────────────────────────────────────────────
// Keyed by monitor so the filters outlive this component when the user leaves the results page and comes back.
const savedView = useListViewState(`synthetic-runs:${props.monitorId}`, {
  activeTab: "overview",
  statusFilter: "all",
  browserFilter: "all",
  deviceFilter: "all",
  locationFilter: "all",
  durationFilter: "all",
  failedStepFilter: "all",
  locatorFilter: "",
  actionFilter: "all",
  errorFilter: null as string | null,
  currentPage: 1,
  pageSize: 10,
  sortBy: "last_run_at",
  sortOrder: "desc" as "asc" | "desc",
});
const activeTab = ref(savedView.activeTab);

// ── Monitor type — derived from the prop set by parent's fetchCheck() call ──
const isBrowser = computed(() => props.checkType === "browser");

// ── Seeded random (for fallback mock data in charts/timeline) ────────────
function seedRand(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
/** Time range from the parent (microseconds). Updated on each refresh call. */
const timeRangeMicros = ref<{ startTime: number; endTime: number } | null>(null);

/** Human-readable window label derived from the time range duration. */
function formatWindowLabel(startMicros: number, endMicros: number): string {
  const diffMs = (endMicros - startMicros) / 1000;
  const hours = Math.round(diffMs / 3600000);
  if (hours >= 48) return t("synthetics.runs.windowDays", { days: Math.round(hours / 24) });
  if (hours >= 24) return t("synthetics.runs.window24h");
  if (hours >= 2) return t("synthetics.runs.windowHours", { hours });
  const minutes = Math.round(diffMs / 60000);
  if (minutes >= 60) return t("synthetics.runs.window1h");
  return t("synthetics.runs.windowMinutes", { minutes });
}
const windowLabel = computed(() =>
  timeRangeMicros.value
    ? formatWindowLabel(timeRangeMicros.value.startTime, timeRangeMicros.value.endTime)
    : t("synthetics.runs.window24h"),
);
const statusFilter = ref(savedView.statusFilter);
const browserFilter = ref(savedView.browserFilter);
const deviceFilter = ref(savedView.deviceFilter);
const locationFilter = ref(savedView.locationFilter);
const durationFilter = ref(savedView.durationFilter);
const failedStepFilter = ref(savedView.failedStepFilter);
const locatorFilter = ref(savedView.locatorFilter);
const actionFilter = ref(savedView.actionFilter);
const errorFilter = ref<string | null>(savedView.errorFilter);
const currentPage = ref(savedView.currentPage);
const pageSize = ref(savedView.pageSize);
const sortBy = ref(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const runsTableRef = ref<any>(null);

watch([statusFilter, browserFilter, deviceFilter, locationFilter, errorFilter], () => {
  currentPage.value = 1;
});
watch(
  [
    activeTab,
    statusFilter,
    browserFilter,
    deviceFilter,
    locationFilter,
    durationFilter,
    failedStepFilter,
    locatorFilter,
    actionFilter,
    errorFilter,
    currentPage,
    pageSize,
    sortBy,
    sortOrder,
  ],
  () => {
    Object.assign(savedView, {
      activeTab: activeTab.value,
      statusFilter: statusFilter.value,
      browserFilter: browserFilter.value,
      deviceFilter: deviceFilter.value,
      locationFilter: locationFilter.value,
      durationFilter: durationFilter.value,
      failedStepFilter: failedStepFilter.value,
      locatorFilter: locatorFilter.value,
      actionFilter: actionFilter.value,
      errorFilter: errorFilter.value,
      currentPage: currentPage.value,
      pageSize: pageSize.value,
      sortBy: sortBy.value,
      sortOrder: sortOrder.value,
    });
  },
);
// The first runs load lands after mount and TanStack resets to page 0 on its own deferred queue; setTimeout(0) runs after it so the restored page wins.
let pageRestored = false;
watch(
  () => synthetics.runsLoading.value,
  (isLoading) => {
    if (isLoading || pageRestored) return;
    pageRestored = true;
    setTimeout(() => runsTableRef.value?.restorePage?.(currentPage.value), 0);
  },
);

// ── Smart empty state helpers ──────────────────────────────────────────
const hasActiveFilters = computed(
  () =>
    statusFilter.value !== "all" ||
    (isBrowser.value && browserFilter.value !== "all") ||
    (isBrowser.value && deviceFilter.value !== "all") ||
    locationFilter.value !== "all" ||
    errorFilter.value !== null,
);

// Sublabel for the "Jump to latest data" action card in the page-level
// empty state — formats the last_triggered_at timestamp for display.
// lastTriggeredAt is in microseconds; convert to ms for Date().
const lastTriggeredAtSublabel = computed(() => {
  const ts = props.lastTriggeredAt;
  if (!ts || ts <= 0) return "";
  return new Date(ts / 1000).toLocaleString();
});

const lastRunLabel = computed(() => {
  const ts = synthetics.kpi.value.lastRunAt;
  if (!ts) return "";
  return new Date(ts).toLocaleString();
});

// Zero runs is an answer only from a finished, successful query; a failed one also leaves zeros.
const emptyPage = computed(() => {
  if (!kpiHasLoadedOnce.value || kpiLoading.value || kpiError.value) return null;
  if (synthetics.kpi.value.totalRuns !== 0) return null;
  if (synthetics.streamMissing.value) {
    return {
      illustration: "browser-check" as const,
      title: t("synthetics.results.noResultsYet"),
      description: t("synthetics.results.noResultsYetDesc"),
      canJump: false,
    };
  }
  if (props.lastTriggeredAt > 0) {
    return {
      illustration: "no-results" as const,
      title: t("synthetics.results.noRunsInWindow"),
      description: t("synthetics.results.noRunsInWindowDesc"),
      canJump: true,
    };
  }
  return {
    illustration: "browser-check" as const,
    title: t("synthetics.results.noRunsYet"),
    description: t("synthetics.results.noRunsYetDesc"),
    canJump: false,
  };
});

const runTriggerLoading = ref(false);

// Page-level "Jump to latest data" — builds a 1-hour window (±30 min)
// centered on lastTriggeredAt (microseconds) and emits it to the parent.
function handleJumpToLatestData() {
  const ts = props.lastTriggeredAt;
  if (!ts || ts <= 0) return;
  const HALF_HOUR_US = 30 * 60 * 1000 * 1000;
  const startTime = ts - HALF_HOUR_US;
  const endTime = ts + HALF_HOUR_US;
  emit("jump-to-window", startTime, endTime);
}

async function handleEmptyStateAction(id: string) {
  if (id === "jump-to-last-run") {
    const lastRunAt = synthetics.kpi.value.lastRunAt;
    if (!lastRunAt) return;
    const HALF_HOUR_US = 30 * 60 * 1000 * 1000;
    const startTime = lastRunAt * 1000 - HALF_HOUR_US;
    const endTime = lastRunAt * 1000 + HALF_HOUR_US;
    emit("jump-to-window", startTime, endTime);
    return;
  }

  if (id === "clear-filters") {
    resetFilters();
    return;
  }

  if (id === "trigger-run") {
    await triggerRun();
  }
}

/**
 * Run this monitor once, now.
 *
 * Lives here — not in the page shell — because this is where the org, folder
 * and monitor id already are, and where `refresh` is emitted. The page header
 * calls it through `defineExpose`; duplicating the service call up there is
 * what would let the two drift.
 */
async function triggerRun() {
  if (runTriggerLoading.value) return;
  runTriggerLoading.value = true;
  const dismiss = toast({
    variant: "loading",
    message: t("synthetics.toast.triggeringSingle", { name: props.monitorName }),
    timeout: 0,
  });
  try {
    await syntheticsService.run(orgIdentifier.value, props.monitorId, {}, folderId.value);
    analytics.track("synthetic_test_run_triggered", { count: 1 });
    dismiss();
    // "Queued", not "Done": the API enqueues a job, and a browser run takes tens
    // of seconds to land in the results stream. The refresh below fires
    // immediately and will NOT contain this run, so a success message claiming
    // otherwise sends the user hunting for a row that cannot be there yet.
    toast({
      variant: "success",
      message: t("synthetics.toast.triggerSuccessSingle", { name: props.monitorName }),
    });
    emit("refresh");
  } catch (err: any) {
    dismiss();
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        t("synthetics.toast.triggerFailedSingle", { name: props.monitorName }),
    });
  } finally {
    runTriggerLoading.value = false;
  }
}

// ── Select options (dynamic from run data) ──────────────────────────────
function uniqueValues(key: "browser" | "device" | "location"): string[] {
  const vals = new Set(allRuns.value.map((r) => r[key]).filter(Boolean));
  return Array.from(vals).sort();
}
const browserOptions = computed<SelectOption[]>(() => [
  { label: t("synthetics.filters.allBrowsers"), value: "all", icon: "language" },
  ...uniqueValues("browser").map((v) => ({
    label: raw(v),
    value: v,
    icon: browserIcon(v),
  })),
]);
const deviceOptions = computed<SelectOption[]>(() => [
  { label: t("synthetics.filters.allDevices"), value: "all", icon: "devices" },
  ...uniqueValues("device").map((v) => ({
    label: deviceDisplay(v),
    value: v,
    icon: deviceIconName(v),
  })),
]);
const locationOptions = computed<SelectOption[]>(() => [
  { label: t("synthetics.filters.allLocations"), value: "all", icon: "location-on" },
  ...uniqueValues("location").map((v) => ({
    label: raw(locationLabel(v)),
    value: v,
    icon: locationIcon(v),
  })),
]);
const actionOptions: SelectOption[] = [
  { label: t("synthetics.filters.anyAction"), value: "all" },
  { label: t("synthetics.filters.actionClick"), value: "click" },
  { label: t("synthetics.filters.actionType"), value: "type" },
];

// ── Helper: map SyntheticRun to MockRun shape used by computed properties ─
function toMockRun(r: SyntheticRun, idx: number): MockRun {
  const eng = r.browserEngine;
  const browser = eng ? eng.charAt(0).toUpperCase() + eng.slice(1) : eng;
  const mappedStatus = (
    r.status === "passed"
      ? "pass"
      : r.status === "warning"
        ? "warning"
        : r.status === "error"
          ? "error"
          : "fail"
  ) as MockRun["status"];
  return {
    id: idx + 1,
    runId: r.runId || "unknown-" + idx,
    ageMin: Math.round((Date.now() - r.timestamp) / 60000),
    scheduledTs: r.scheduledTs,
    timestamp: r.timestamp,
    triggerType: r.triggerType,
    duration: r.durationMs,
    status: mappedStatus,
    location: r.location,
    browser,
    device: r.device,
    environment: r.environment,
    errorSource: r.errorSource,
    statusReason: r.statusReason,
    failedStep: null,
    locator: null,
    action: null,
    errorPattern: r.error || null,
    artifacts: { screenshot: true, replay: false, trace: true, rum: false },
  };
}

// ── Runs: use live data when available, fall back to mock data ──────────
const allRuns = computed<MockRun[]>(() => {
  if (runsHasLoadedOnce.value) {
    return synthetics.runs.value.map(toMockRun);
  }
  const tr = timeRangeMicros.value;
  if (tr) {
    return generateRuns({
      startTimeMs: tr.startTime / 1000,
      endTimeMs: tr.endTime / 1000,
    });
  }
  return generateRuns();
});

const filteredRuns = computed(() => {
  return allRuns.value.filter((run) => {
    const s = statusFilter.value;
    if (s !== "all" && run.status !== s) return false;
    if (browserFilter.value !== "all" && run.browser !== browserFilter.value) return false;
    if (deviceFilter.value !== "all" && run.device !== deviceFilter.value) return false;
    if (locationFilter.value !== "all" && run.location !== locationFilter.value) return false;
    if (durationFilter.value === "fast" && run.duration >= 5000) return false;
    if (durationFilter.value === "mid" && (run.duration < 5000 || run.duration > 15000))
      return false;
    if (durationFilter.value === "slow" && run.duration <= 15000) return false;
    if (s === "fail") {
      if (failedStepFilter.value !== "all" && run.failedStep !== failedStepFilter.value)
        return false;
      if (
        locatorFilter.value &&
        !(run.locator || "").toLowerCase().includes(locatorFilter.value.toLowerCase())
      )
        return false;
      if (actionFilter.value !== "all" && run.action !== actionFilter.value) return false;
    }
    if (errorFilter.value && run.errorPattern !== errorFilter.value) return false;
    return true;
  });
});

const totalFails = computed(() => allRuns.value.filter((r) => r.status === "fail").length);

const hasKpiData = computed(() => synthetics.kpi.value.totalRuns > 0);

const p95Label = computed(() =>
  effectiveP95Ms.value > 0
    ? fmtDur(effectiveP95Ms.value)
    : hasKpiData.value && !kpiError.value
      ? fmtDur(0)
      : "—",
);
const p95Ms = computed(() => effectiveP95Ms.value);
// Failures of the site only, matching the chart it labels: an `error` run did not test the site
// (Not measured), and the error-runs KPI card counts those on their own.
const failCount = computed(() => String(synthetics.kpi.value.failedRuns));

interface KpiCard {
  key: string;
  label: I18nText;
  value: string;
  unit?: string;
  valueClass?: string;
}
const kpiCards = computed<KpiCard[]>(() => {
  const k = synthetics.kpi.value;
  if (hasKpiData.value) {
    return [
      {
        key: "last-run",
        label: t("synthetics.results.lastRun"),
        value: k.lastRunStatus
          ? k.lastRunStatus === "passed"
            ? t("synthetics.results.passed")
            : k.lastRunStatus === "warning"
              ? t("synthetics.protocolRun.warning")
              : k.lastRunStatus === "error"
                ? t("synthetics.results.error")
                : t("synthetics.results.failed")
          : "—",
        valueClass:
          k.lastRunStatus === "passed"
            ? "text-status-success-text!"
            : k.lastRunStatus === "warning"
              ? "text-status-warning-text!"
              : k.lastRunStatus
                ? "text-status-error-text!"
                : undefined,
      },
      {
        key: "pass-rate",
        label: t("synthetics.runs.passRate"),
        value: k.totalRuns > 0 ? k.uptimePct.toFixed(1) + "%" : "—",
      },
      {
        key: "p95-duration",
        label: t("synthetics.results.p95Duration"),
        value: effectiveP95Ms.value > 0 ? fmtDur(effectiveP95Ms.value) : "—",
      },
      {
        key: "retry-rate",
        label: t("synthetics.runs.retryRate"),
        value: !retriesEnabled.value
          ? "—"
          : k.totalRuns > 0
            ? ((k.retriedRuns / k.totalRuns) * 100).toFixed(1) + "%"
            : "0.0%",
        valueClass: k.retriedRuns > 0 ? "text-text-body!" : undefined,
      },
      // Flaky rate is only measurable when retries are on — a check that cannot
      // retry cannot be seen to recover. Rather than burn the slot on a
      // permanent "—", hand it to Warning runs, which is always meaningful and
      // was otherwise absent from the live card set entirely: with retries off,
      // a monitor could badge every row "Warning" in the table below while no
      // KPI card mentioned warnings at all.
      retriesEnabled.value
        ? {
            // D4 — the denominator is EXECUTIONS, the grain `totalRuns` and the
            // runs list both use. Dividing by scheduled runs instead would be
            // smaller by the location × browser × device fan-out and inflate
            // this several-fold.
            key: "flaky-rate",
            label: t("synthetics.runs.flakyRate"),
            value:
              k.totalRuns > 0 ? ((k.flakyExecutions / k.totalRuns) * 100).toFixed(1) + "%" : "0.0%",
            valueClass: k.flakyExecutions > 0 ? "text-status-warning-text!" : undefined,
          }
        : {
            key: "warning-runs",
            label: t("synthetics.runs.warningRuns"),
            value: String(k.warningRuns),
            valueClass: k.warningRuns > 0 ? "text-status-warning-text!" : undefined,
          },
      {
        key: "failed-runs",
        label: t("synthetics.results.failedRuns"),
        value: String(k.failedRuns),
        valueClass: k.failedRuns > 0 ? "text-status-error-text!" : undefined,
      },
      // Its own card because rollUpStatus folds error into failed elsewhere; this is the one surface that keeps the two distinct.
      {
        key: "error-runs",
        label: t("synthetics.results.errorRuns"),
        value: String(k.errorRuns),
        valueClass: k.errorRuns > 0 ? "text-status-error-text!" : undefined,
      },
    ];
  }
  // Fallback: derive from mock data
  const fallbackPassPct =
    allRuns.value.length > 0
      ? (
          (allRuns.value.filter((r) => r.status === "pass" || r.status === "warning").length /
            allRuns.value.length) *
          100
        ).toFixed(1) + "%"
      : "100%";
  const lastRun = allRuns.value[0];
  return [
    {
      key: "last-run",
      label: t("synthetics.results.lastRun"),
      value: lastRun
        ? lastRun.status === "pass"
          ? t("synthetics.results.passed")
          : lastRun.status === "warning"
            ? t("synthetics.protocolRun.warning")
            : t("synthetics.results.failed")
        : "—",
      valueClass:
        lastRun?.status === "pass"
          ? "text-status-success-text!"
          : lastRun?.status === "warning"
            ? "text-status-warning-text!"
            : lastRun
              ? "text-status-error-text!"
              : undefined,
    },
    { key: "pass-rate", label: t("synthetics.runs.passRate"), value: fallbackPassPct },
    { key: "p95-duration", label: t("synthetics.results.p95Duration"), value: "—" },
    { key: "retry-rate", label: t("synthetics.runs.retryRate"), value: "0.0%" },
    {
      key: "warning-runs",
      label: t("synthetics.runs.warningRuns"),
      value: String(allRuns.value.filter((r) => r.status === "warning").length),
    },
    {
      key: "failed-runs",
      label: t("synthetics.results.failedRuns"),
      value: String(totalFails.value),
    },
    {
      key: "error-runs",
      label: t("synthetics.results.errorRuns"),
      value: String(allRuns.value.filter((r) => r.status === "error").length),
    },
  ];
});

// ── Timeline view model types ────────────────────────────────────────────
interface TimelineExecution {
  location: string;
  browserEngine: string;
  device: string;
  status: ExecutionStatus;
  statusIcon: string;
  errorSnippet: string | null;
  /** The confirm job that re-tested this failure from a second location. */
  confirm: { location: string; status: ExecutionStatus } | null;
}

interface TimelineSegment {
  runId: string;
  status: AggregateStatus;
  color: string;
  title: I18nText;
  /** Epoch ms of the first execution in this logical run. */
  timestampMs: number;
  executions: TimelineExecution[];
  /** Bucket counts for the tooltip header. Computed once, here, so the segment
   * title and the tooltip cannot disagree about the same run. */
  tally: StatusTally;
}

// ── Status timeline ──────────────────────────────────────────────────────
/**
 * The timeline's status for one execution. An `error` row that a config error
 * caused is the owner's to fix, so it reads as a failure; every other `error`
 * row did not test the site and stays `error` (Not measured).
 */
function executionStatus(e: MockRun): ExecutionStatus {
  if (e.status !== "error") return e.status;
  const misconfigured = e.errorSource === "config" && e.statusReason !== "config_reference_pending";
  return misconfigured ? "fail" : "error";
}

function segmentsFor(runs: MockRun[]): TimelineSegment[] {
  if (runs.length === 0) return [];

  // Group by runId — preserves insertion order (most recent run first)
  const groupMap = new Map<string, MockRun[]>();
  const groupOrder: string[] = [];
  for (const run of runs) {
    if (!run.runId) continue;
    const existing = groupMap.get(run.runId);
    if (existing) {
      existing.push(run);
    } else {
      groupMap.set(run.runId, [run]);
      groupOrder.push(run.runId);
    }
  }

  return groupOrder.map((runId) => {
    const executions = groupMap.get(runId)!;
    // A confirm job is one vote with the failure it re-tested, so it leaves the roll-up and shows
    // under that failure instead.
    const slots = executions.map((e) => ({ ...e, status: executionStatus(e), run: e }));
    const { primary, confirms } = splitConfirms(slots);
    const confirmOf = new Map(
      confirms.filter((c) => c.of).map((c) => [c.of!.run, c.confirm] as const),
    );
    const statuses = confirmedStatuses(primary, confirms);
    const status = rollUpStatus(statuses);
    const tally = tallyStatuses(statuses);

    const color =
      status === "all-pass"
        ? "bg-badge-success-solid-bg/80"
        : status === "all-warning"
          ? "bg-badge-warning-solid-bg/80"
          : status === "all-fail"
            ? "bg-badge-error-solid-bg/80"
            : status === "not-measured"
              ? "bg-badge-default-solid-bg/50"
              : "bg-badge-orange-solid-bg/80";

    const title =
      status === "all-pass"
        ? t("synthetics.runs.timelineAllPassed", { count: tally.total })
        : status === "all-warning"
          ? t("synthetics.runs.timelineAllWarning", { count: tally.total })
          : status === "all-fail"
            ? t("synthetics.runs.timelineAllFailed", { count: tally.total })
            : status === "not-measured"
              ? t("synthetics.runs.timelineNotMeasured")
              : t("synthetics.runs.timelineMixed", {
                  // `passed` here is "not failed", matching the mixed-run wording
                  // ("N of M passed"). Warnings are healthy runs with a caveat, and
                  // the tooltip breaks them out separately.
                  passed: tally.passed + tally.warning,
                  failed: tally.failed,
                  total: tally.total,
                });

    const execDetails: TimelineExecution[] = primary.map((slot, i) => {
      const e = slot.run;
      // A confirm row with no failure to pair with shows under its own device.
      const confirm =
        confirmOf.get(e) ??
        confirms.find(
          (c) => !c.of && c.confirm.location === e.location && c.confirm.device === e.device,
        )?.confirm;
      return {
        location: locationLabel(e.location),
        browserEngine: e.browser,
        device: e.device,
        status: statuses[i],
        statusIcon: e.status === "pass" || e.status === "warning" ? "check_circle" : "cancel",
        errorSnippet: e.errorPattern ? e.errorPattern.split(":")[0].substring(0, 50) : null,
        confirm: confirm
          ? { location: locationLabel(confirm.location), status: confirm.status }
          : null,
      };
    });

    return {
      runId,
      status,
      color,
      title,
      timestampMs: executions[0]?.scheduledTs || 0,
      executions: execDetails,
      tally,
    };
  });
}

const timelineSegments = computed<TimelineSegment[]>(() => segmentsFor(allRuns.value));

const timelineLanes = computed<{ label: string; segments: (TimelineSegment | null)[] }[] | null>(
  () => {
    if (!envAware.value || props.environmentScope) return null;
    const runs = allRuns.value;
    if (!runs.length || runs.some((run) => !run.environment)) return null;
    const overall = timelineSegments.value;
    const lanes = props.environments
      .map((env) => {
        const perRun = new Map(
          segmentsFor(runs.filter((run) => run.environment === env)).map((seg) => [seg.runId, seg]),
        );
        return { label: env, segments: overall.map((seg) => perRun.get(seg.runId) ?? null) };
      })
      .filter((lane) => lane.segments.some(Boolean));
    return lanes.length >= 2 ? lanes : null;
  },
);

/**
 * The runs list hit its query cap, so the timeline shows only the most recent
 * slice of the window while the KPI cards above it aggregate the whole thing.
 * Surfaced in the timeline footer — silent truncation reads as complete
 * coverage, and then the two disagree with no explanation.
 */
const timelineTruncated = computed(() => !!synthetics.runsTruncated?.value);

const timelineFailCount = computed(() =>
  String(timelineSegments.value.filter((s) => s.status === "all-fail").length),
);
const timelinePassCount = computed(() =>
  String(timelineSegments.value.filter((s) => s.status === "all-pass").length),
);
const timelineNotMeasuredCount = computed(() =>
  String(timelineSegments.value.filter((s) => s.status === "not-measured").length),
);
const timelineMixedCount = computed(() =>
  String(
    timelineSegments.value.filter((s) => s.status === "mixed" || s.status === "all-warning").length,
  ),
);

function formatTimelineDate(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const opts: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  if (d.getFullYear() !== now.getFullYear()) {
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      ...opts,
    });
  }
  if (d.getMonth() !== now.getMonth() || d.getDate() !== now.getDate()) {
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      ...opts,
    });
  }
  return d.toLocaleTimeString("en-US", opts);
}

const timelineStartLabel = computed(() => {
  if (!timeRangeMicros.value) return "";
  return formatTimelineDate(timeRangeMicros.value.startTime / 1000);
});
const timelineEndLabel = computed(() => {
  if (!timeRangeMicros.value) return t("synthetics.runs.timelineNow");
  return formatTimelineDate(timeRangeMicros.value.endTime / 1000);
});

// ── Breakdowns ───────────────────────────────────────────────────────────
const breakdownDimensions = computed(() => {
  const dims = isBrowser.value
    ? ["Browser", "Location", "Device"]
    : ["Location", "DurationByLocation"];
  return envAware.value ? ["Environment", ...dims] : dims;
});
const breakdownCardCount = computed(() => breakdownDimensions.value.length);
const breakdownGridClass = computed(() =>
  breakdownCardCount.value === 4
    ? "grid-cols-1 @2xl/page:grid-cols-2 @5xl/page:grid-cols-4"
    : breakdownCardCount.value === 3
      ? "grid-cols-1 @3xl/page:grid-cols-3"
      : "grid-cols-1 @2xl/page:grid-cols-2",
);

interface BreakdownItem {
  name: string;
  /** Stable key for v-for — the raw id when name is a resolved display label
   *  (location breakdown), so two locations can't collide on a shared name. */
  id?: string;
  icon?: string;
  pct: string;
  barPct?: string;
  barColor: string;
  textColor: string;
}
const envBreakdown = computed<BreakdownItem[]>(() => {
  const groups = new Map<string, { pass: number; total: number }>();
  for (const run of allRuns.value) {
    // Unattributed rows (pre-stamp history) belong to no environment's rate.
    if (!run.environment) continue;
    const g = groups.get(run.environment) ?? { pass: 0, total: 0 };
    g.total++;
    if (run.status === "pass" || run.status === "warning") g.pass++;
    groups.set(run.environment, g);
  }
  return Array.from(groups.entries()).map(([name, g]) => {
    const pct = g.total > 0 ? Math.round((g.pass / g.total) * 100) : 100;
    return {
      name,
      icon: "layers",
      pct: pct + "%",
      barColor: "var(--color-status-success-text)",
      textColor: "var(--color-success-700)",
    };
  });
});
const browserBreakdown = computed<BreakdownItem[]>(() => {
  const groups = new Map<string, { pass: number; total: number }>();
  for (const run of allRuns.value) {
    const key = run.browser || "Unknown";
    const g = groups.get(key) ?? { pass: 0, total: 0 };
    g.total++;
    if (run.status === "pass" || run.status === "warning") g.pass++;
    groups.set(key, g);
  }
  const browserIconMap: Record<string, string> = {
    Chromium: "img:" + chromiumSvgUrl,
    Firefox: "img:" + firefoxSvgUrl,
    WebKit: "img:" + webkitSvgUrl,
  };
  return Array.from(groups.entries()).map(([name, g]) => {
    const pct = g.total > 0 ? Math.round((g.pass / g.total) * 100) : 100;
    const entry: BreakdownItem = {
      name,
      icon: browserIconMap[name] || "open-in-browser",
      pct: pct + "%",
      barColor: "var(--color-status-success-text)",
      textColor: "var(--color-success-700)",
    };
    return entry;
  });
});
const locationBreakdown = computed<BreakdownItem[]>(() => {
  const groups = new Map<string, { pass: number; total: number }>();
  for (const run of allRuns.value) {
    const key = run.location || "Unknown";
    const g = groups.get(key) ?? { pass: 0, total: 0 };
    g.total++;
    if (run.status === "pass" || run.status === "warning") g.pass++;
    groups.set(key, g);
  }

  function getIconForRegion(region: string): string {
    // Handle prefixed names like "aws-us-east-1", "gcp-us-central1", "azure-eastus"
    const prefix = region.split("-")[0].toLowerCase();
    if (prefix === "aws") return "img:" + awsSvgUrl;
    if (prefix === "gcp") return "img:" + gcpSvgUrl;

    // AWS format: xx-xxxx-N (us-east-1, eu-west-1, ap-south-1)
    if (/^[a-z]{2}-[a-z]+-\d+$/.test(region)) return "img:" + awsSvgUrl;
    // GCP format: xxx-xxxxN (us-central1, europe-west1)
    if (/^[a-z]+-[a-z]+\d*$/.test(region)) return "img:" + gcpSvgUrl;
    // Azure or just a single word like "eastus", "westeurope"
    return "location-on";
  }

  return Array.from(groups.entries()).map(([id, g]) => {
    const pct = g.total > 0 ? Math.round((g.pass / g.total) * 100) : 100;
    const entry: BreakdownItem = {
      name: locationLabel(id),
      id,
      icon: getIconForRegion(id),
      pct: pct + "%",
      barColor: "var(--color-status-success-text)",
      textColor: "var(--color-success-700)",
    };
    return entry;
  });
});
const deviceBreakdown = computed<BreakdownItem[]>(() => {
  const groups = new Map<string, { pass: number; total: number }>();
  for (const run of allRuns.value) {
    const key = run.device || "Unknown";
    const g = groups.get(key) ?? { pass: 0, total: 0 };
    g.total++;
    if (run.status === "pass" || run.status === "warning") g.pass++;
    groups.set(key, g);
  }
  return Array.from(groups.entries()).map(([id, g]) => {
    const pct = g.total > 0 ? Math.round((g.pass / g.total) * 100) : 100;
    return {
      name: deviceDisplay(id),
      icon: deviceIconName(id),
      pct: pct + "%",
      barColor: "var(--color-status-success-text)",
      textColor: "var(--color-success-700)",
    };
  });
});

const locationDurationBreakdown = computed<BreakdownItem[]>(() => {
  const groups = new Map<string, { totalMs: number; count: number }>();
  for (const run of allRuns.value) {
    const key = run.location || "Unknown";
    const g = groups.get(key) ?? { totalMs: 0, count: 0 };
    g.totalMs += run.duration;
    g.count++;
    groups.set(key, g);
  }

  function getIconForRegion(region: string): string {
    const prefix = region.split("-")[0].toLowerCase();
    if (prefix === "aws") return "img:" + awsSvgUrl;
    if (prefix === "gcp") return "img:" + gcpSvgUrl;
    if (/^[a-z]{2}-[a-z]+-\d+$/.test(region)) return "img:" + awsSvgUrl;
    if (/^[a-z]+-[a-z]+\d*$/.test(region)) return "img:" + gcpSvgUrl;
    return "location-on";
  }

  const entries = Array.from(groups.entries()).map(([name, g]) => ({
    name,
    avgMs: g.count > 0 ? g.totalMs / g.count : 0,
  }));
  const maxAvg = Math.max(...entries.map((e) => e.avgMs), 1);

  return entries.map(({ name: rawId, avgMs }) => ({
    name: locationLabel(rawId),
    id: rawId,
    icon: getIconForRegion(rawId),
    pct: fmtDur(avgMs),
    barPct: Math.round((avgMs / maxAvg) * 100) + "%",
    barColor: "var(--color-primary-500)",
    textColor: "var(--color-text-body)",
  }));
});

// ── Status filter options ────────────────────────────────────────────────
const statusOptions = [
  { key: "all", label: t("synthetics.filters.all"), dot: "var(--color-text-secondary)" },
  { key: "pass", label: t("synthetics.results.passed"), dot: "var(--color-status-success-text)" },
  { key: "warning", label: t("synthetics.runs.warning"), dot: "var(--color-status-warning-text)" },
  { key: "fail", label: t("synthetics.results.failed"), dot: "var(--color-status-error-text)" },
  { key: "error", label: t("synthetics.results.error"), dot: "var(--color-status-error-text)" },
];

// ── Mock fallback data (used by Overview/Errors tabs when no real data) ────
function stepNames(): string[] {
  return [
    "Open homepage",
    "Open search",
    "Search query",
    "Submit search",
    "Search results",
    "Results shown",
    "Open first product",
    "Product page",
    "Add to cart",
    "Go to checkout",
    "Fill card number",
    "Place order",
  ];
}
function stepMeta(): Record<string, { locator: string | null; browsers: string[] }> {
  return {
    "Open homepage": { locator: null, browsers: ["Chromium", "Firefox", "WebKit"] },
    "Open search": {
      locator: 'css=[data-testid="search-icon"]',
      browsers: ["Chromium", "Firefox", "WebKit"],
    },
    "Search query": { locator: "css=#search", browsers: ["Chromium", "Firefox", "WebKit"] },
    "Submit search": { locator: null, browsers: ["Chromium", "Firefox", "WebKit"] },
    "Search results": { locator: null, browsers: ["Chromium", "Firefox", "WebKit"] },
    "Results shown": { locator: 'text="results for"', browsers: ["Chromium", "Firefox", "WebKit"] },
    "Open first product": {
      locator: "testid=result-0",
      browsers: ["Chromium", "Firefox", "WebKit"],
    },
    "Product page": { locator: null, browsers: ["Chromium", "Firefox", "WebKit"] },
    "Add to cart": { locator: "css=.btn-add-to-cart", browsers: ["Chromium", "Firefox", "WebKit"] },
    "Go to checkout": { locator: "css=.btn-checkout", browsers: ["Chromium", "Firefox", "WebKit"] },
    "Fill card number": {
      locator: "css=#card-number",
      browsers: ["Chromium", "Firefox", "WebKit"],
    },
    "Place order": {
      locator: "testid=place-order-btn",
      browsers: ["Chromium", "Firefox", "WebKit"],
    },
  };
}
function errorPatterns(): string[] {
  return [
    'TimeoutError: waiting for selector `[data-testid="place-order-btn"]`',
    "Selector not found: .btn-checkout",
    "Navigation timeout exceeded: /api/checkout/session",
    'AssertionError: expected text "results for"',
  ];
}
function fmtAge(min: number): string {
  if (min < 60) return t("synthetics.minutesAgo", { count: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("synthetics.hoursAgo", { count: h });
  return t("synthetics.daysAgo", { count: Math.floor(h / 24) });
}
interface MockRun {
  id: number;
  runId: string;
  ageMin: number;
  scheduledTs: number;
  timestamp: number;
  duration: number;
  status: "pass" | "warning" | "fail" | "error";
  location: string;
  browser: string;
  device: string;
  /** '' = unattributed — an unscoped check or a pre-stamp historical row. */
  environment: string;
  triggerType: string;
  /** Who caused an `error` row: our side (Not measured) or the check's config. */
  errorSource?: string;
  statusReason?: string;
  failedStep: string | null;
  locator: string | null;
  action: string | null;
  errorPattern: string | null;
  artifacts: { screenshot: boolean; replay: boolean; trace: boolean; rum: boolean };
}
function generateRuns(timeRange?: { startTimeMs: number; endTimeMs: number }): MockRun[] {
  const r = seedRand(77);
  const locations = ["us-east-1", "eu-west-1", "ap-south-1"];
  const browsers = ["Chromium", "Firefox", "WebKit"];
  const devices = ["Desktop", "Tablet", "Mobile"];
  const steps = stepNames();
  const meta = stepMeta();
  const errs = errorPatterns();
  const runs: MockRun[] = [];
  const timeSpan = timeRange ? timeRange.endTimeMs - timeRange.startTimeMs : 26 * 17 * 60 * 1000;
  const baseTime = timeRange ? timeRange.endTimeMs : Date.now();
  const NUM_LOGICAL_RUNS = 26;
  let idCounter = 1;
  for (let logicalRunIdx = 0; logicalRunIdx < NUM_LOGICAL_RUNS; logicalRunIdx++) {
    const runId = "run-" + String(5000 - logicalRunIdx);
    const numExecutions = 3 + Math.floor(r() * 16);
    const intervalFraction = logicalRunIdx / NUM_LOGICAL_RUNS;
    const scheduledBase = baseTime - Math.round(intervalFraction * timeSpan);
    for (let execIdx = 0; execIdx < numExecutions; execIdx++) {
      const rand = r();
      const status: MockRun["status"] =
        rand < 0.05 ? "warning" : rand < 0.22 ? "fail" : rand < 0.24 ? "error" : "pass";
      const isFail = status === "fail" || status === "error";
      const dur = isFail ? Math.round(20000 + r() * 15000) : Math.round(1800 + r() * 3200);
      const errIdx = Math.floor(r() * errs.length);
      const failedStep = isFail ? steps[8 + Math.floor(r() * 4)] : null;
      const locator = failedStep ? meta[failedStep].locator : null;
      runs.push({
        id: idCounter++,
        runId,
        ageMin: Math.round((baseTime - scheduledBase) / 60000),
        scheduledTs: scheduledBase,
        timestamp: scheduledBase + Math.round(r() * 30000),
        triggerType: "schedule",
        duration: dur,
        status,
        location: locations[Math.floor(r() * locations.length)],
        browser: browsers[Math.floor(r() * browsers.length)],
        device: devices[r() < 0.7 ? 0 : r() < 0.85 ? 1 : 2],
        environment: "",
        failedStep,
        locator,
        action: failedStep
          ? ["Place order", "Go to checkout", "Add to cart"].includes(failedStep)
            ? "click"
            : "type"
          : null,
        errorPattern: isFail ? errs[errIdx] : null,
        artifacts: { screenshot: true, replay: r() < 0.7, trace: true, rum: r() < 0.9 },
      });
    }
  }
  return runs;
}

// ── Error groups (Errors tab) ────────────────────────────────────────────
interface ErrorGroup {
  pattern: string;
  count: number;
  lastSeen: string;
}
const errorGroups = computed<ErrorGroup[]>(() => {
  const errs = errorPatterns();
  const runs = allRuns.value;
  return errs
    .map((pattern) => {
      const matches = runs.filter((r) => r.errorPattern === pattern);
      const lastSeen = matches.length ? fmtAge(Math.min(...matches.map((m) => m.ageMin))) : "—";
      return { pattern, count: matches.length, lastSeen };
    })
    .filter((e) => e.count > 0)
    .sort((a, b) => b.count - a.count);
});

const failedStepOptions = computed<SelectOption[]>(() => {
  const meta = stepMeta();
  const withLocator = stepNames().filter((n) => meta[n].locator);
  return [
    { label: t("synthetics.filters.anyFailedStep"), value: "all" },
    ...withLocator.map((n) => ({ label: raw(n), value: n })),
  ];
});

// ── OTable columns ───────────────────────────────────────────────────────
interface VisibleRun {
  id: number;
  statusBadgeVariant: BadgeVariant;
  statusLabel: string;
  /** Severity order for sorting the status column — ascending surfaces the
   * runs that need attention first. Sorting the translated `statusLabel`
   * instead would make the order depend on the active locale. */
  statusRank: number;
  scheduledTs: number;
  lastRunTs: number;
  triggerType: string;
  duration: string;
  /** Raw milliseconds behind the formatted `duration` — the column sorts on
   * this so "900ms" doesn't order after "1.2s". */
  durationMs: number;
  location: string;
  /** Resolved location label, i.e. what the cell actually renders. */
  locationName: string;
  browser: string;
  device: string;
  /** Resolved device label, i.e. what the cell actually renders. */
  deviceName: string;
  environment: string;
}

const STATUS_RANK: Record<string, number> = { fail: 0, error: 1, warning: 2, pass: 3 };

const visibleRuns = computed<VisibleRun[]>(() => {
  return filteredRuns.value.map((run) => {
    const isPass = run.status === "pass";
    const isWarning = run.status === "warning";
    const isError = run.status === "error";
    return {
      id: run.id,
      statusBadgeVariant: isPass ? "success-soft" : isWarning ? "warning-soft" : "error-soft",
      statusLabel: isPass
        ? t("synthetics.results.passed")
        : isWarning
          ? t("synthetics.protocolRun.warning")
          : isError
            ? t("synthetics.results.error")
            : t("synthetics.results.failed"),
      statusRank: STATUS_RANK[run.status] ?? 0,
      scheduledTs: run.scheduledTs,
      lastRunTs: run.timestamp,
      triggerType:
        run.triggerType === "manual"
          ? t("synthetics.runs.triggerManual")
          : t("synthetics.runs.triggerSchedule"),
      duration: fmtDur(run.duration),
      durationMs: run.duration,
      location: run.location,
      locationName: locationLabel(run.location),
      browser: run.browser,
      device: run.device,
      deviceName: deviceDisplay(run.device),
      environment: run.environment,
    };
  });
});

// Every column sorts on the raw value behind what its cell slot renders, so
// the order the user sees matches the order they asked for.
const runColumns = computed<OTableColumnDef[]>(() => {
  const cols: OTableColumnDef[] = [
    {
      id: "status",
      header: t("synthetics.table.status"),
      accessorKey: "statusRank",
      size: 92,
      sortable: true,
    },
  ];
  if (envAware.value) {
    cols.push({
      id: "environment",
      header: t("synthetics.results.environment"),
      accessorKey: "environment",
      size: 90,
      sortable: true,
    });
  }
  cols.push(
    {
      id: "last_run_at",
      header: t("synthetics.table.lastRunAt"),
      accessorKey: "lastRunTs",
      size: 100,
      sortable: true,
    },
    {
      id: "duration",
      header: t("synthetics.results.duration"),
      accessorKey: "durationMs",
      size: 70,
      sortable: true,
    },
    {
      id: "location",
      header: t("synthetics.results.location"),
      accessorKey: "locationName",
      size: 110,
      sortable: true,
    },
  );
  if (isBrowser.value) {
    cols.push(
      {
        id: "browser",
        header: t("synthetics.results.steps.browser"),
        accessorKey: "browser",
        size: 100,
        sortable: true,
      },
      {
        id: "device",
        header: t("synthetics.results.device"),
        accessorKey: "deviceName",
        size: 90,
        sortable: true,
      },
    );
  }
  cols.push(
    {
      id: "trigger_type",
      header: t("synthetics.table.trigger"),
      accessorKey: "triggerType",
      size: 90,
      sortable: true,
    },
    {
      id: "scheduled_at",
      header: t("synthetics.table.scheduledAt"),
      accessorKey: "scheduledTs",
      size: 100,
      sortable: true,
    },
  );
  return cols;
});

// ── Steps: real data from composable ────────────────────────────────────
const stepGroupsData = computed(() => synthetics.stepStats.value.stepGroups);
/** Window-wide error count, from the KPI aggregate — used only to note on the
 *  Steps tab that error executions are counted on Overview, not here. */
const kpiErrorRuns = computed(() => synthetics.kpi.value.errorRuns);
/** What the tally actually covered, so the panel can say so when the row cap
 *  bound rather than the selected time range (P2a). */
const stepsCoverage = computed(
  () =>
    synthetics.stepStats.value.coverage ?? {
      executions: 0,
      fromMs: 0,
      toMs: 0,
      // Absent coverage means "this result predates the field", which is not
      // evidence the window was truncated. The banner stays hidden.
      truncated: false,
    },
);

/** Epoch ms as a local timestamp, matching the other stamps on this page. */
function fmtTimestamp(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString() : "—";
}

// ── Display helpers for step analysis ────────────────────────────────────

function colorForRate(pct: number): string {
  return pct >= 15
    ? "var(--color-status-error-text)"
    : pct >= 5
      ? "var(--color-warning-600)"
      : "var(--color-text-secondary)";
}
function barColorForRate(pct: number): string {
  return pct >= 15
    ? "var(--color-status-error-text)"
    : pct >= 5
      ? "var(--color-warning-500)"
      : "var(--color-status-success-text)";
}
// ── Steps Analysis Table ──────────────────────────────────────────────────

interface StepTableRow {
  id: string;
  name: string;
  sub: string | null;
  failRatePct: number;
  failCount: number;
  failColor: string;
  failRateBarPct: string;
  failBarColor: string;
  flakyRatePct: number;
  flakyCount: number;
  flakyColor: string;
  avgDuration: string;
  avgDurationMs: number;
  durationBarPct: string;
  maxDuration: string;
  maxDurationMs: number;
  maxDurationBarPct: string;
  p95Duration: string;
  p95DurationMs: number;
  p95DurationBarPct: string;
}

const stepTableRows = computed<StepTableRow[]>(() => {
  const groups = stepGroupsData.value;
  if (groups.length === 0) return [];

  const maxFailRate = Math.max(...groups.map((g) => g.failRate), 0.01);
  const maxAvgDuration = Math.max(...groups.map((g) => g.avgDurationMs), 1);
  const maxMaxDuration = Math.max(...groups.map((g) => g.maxDurationMs), 1);
  const maxP95Duration = Math.max(...groups.map((g) => g.p95DurationMs), 1);

  return groups.map((g) => {
    const failPct = Math.round(g.failRate * 100);
    const failBarWidth = Math.round((g.failRate / maxFailRate) * 100);
    const flakyPct = Math.round(g.flakyRate * 10) / 10;

    return {
      id: g.key,
      name: g.name,
      sub: g.sub,
      failRatePct: failPct,
      failCount: g.failCount,
      failColor: colorForRate(failPct),
      failRateBarPct: failBarWidth + "%",
      failBarColor: barColorForRate(failPct),
      flakyRatePct: flakyPct,
      flakyCount: g.flakyCount,
      flakyColor:
        g.flakyRate >= 5 ? "var(--color-status-warning-text)" : "var(--color-text-secondary)",
      avgDuration: fmtDur(g.avgDurationMs),
      avgDurationMs: g.avgDurationMs,
      durationBarPct: Math.round((g.avgDurationMs / maxAvgDuration) * 100) + "%",
      maxDuration: fmtDur(g.maxDurationMs),
      maxDurationMs: g.maxDurationMs,
      maxDurationBarPct: Math.round((g.maxDurationMs / maxMaxDuration) * 100) + "%",
      p95Duration: fmtDur(g.p95DurationMs),
      p95DurationMs: g.p95DurationMs,
      p95DurationBarPct: Math.round((g.p95DurationMs / maxP95Duration) * 100) + "%",
    };
  });
});

const stepTableColumns: OTableColumnDef<StepTableRow>[] = [
  {
    id: "name",
    header: t("synthetics.results.steps.stepName"),
    accessorKey: "name",
    meta: { isName: true },
  },
  {
    id: "failRate",
    header: t("synthetics.results.steps.failRate"),
    accessorKey: "failRatePct",
    size: 110,
    meta: { align: "right" },
  },
  {
    id: "flakyRate",
    header: t("synthetics.results.steps.flakyRate"),
    accessorKey: "flakyRatePct",
    size: 100,
    meta: { align: "right" },
  },
  {
    id: "avgDuration",
    header: t("synthetics.results.steps.avgDuration"),
    accessorKey: "avgDurationMs",
    size: 100,
    meta: { align: "right" },
  },
  {
    id: "p95Duration",
    header: t("synthetics.results.steps.p95Duration"),
    accessorKey: "p95DurationMs",
    size: 96,
    meta: { align: "right" },
  },
  {
    id: "maxDuration",
    header: t("synthetics.results.steps.maxDuration"),
    accessorKey: "maxDurationMs",
    size: 100,
    meta: { align: "right" },
  },
];

// ── Chart options ────────────────────────────────────────────────────────
function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  return getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;
}

const ENV_SERIES_TOKENS = [
  "--color-primary-600",
  "--color-purple-500",
  "--color-indigo-500",
  "--color-cyan-500",
  "--color-orange-500",
];

const responseChartOption = computed(() => {
  const lineColor = cssVar("--color-primary-600", "#3b82f6");
  const axisColor = cssVar("--color-text-secondary", "#6c707e");
  const splitColor = cssVar("--color-border-default", "#e2e8f0");
  const p95Color = cssVar("--color-status-warning-text", "#f59e0b");

  const p95MarkLine = p95Ms.value
    ? {
        silent: true,
        symbol: "none" as const,
        lineStyle: { color: p95Color, type: "dashed" as const },
        data: [{ yAxis: p95Ms.value }],
        label: {
          formatter: t("synthetics.runs.chartP95", { value: p95Label.value }),
          color: p95Color,
          fontSize: 10,
        },
      }
    : undefined;

  const byEnv = synthetics.bucketsByEnv.value;
  if (byEnv.size >= 2) {
    // Configured order first; envs only history knows (since deleted) after.
    const envs = props.environments.filter((env) => byEnv.has(env));
    for (const env of byEnv.keys()) if (!envs.includes(env)) envs.push(env);
    return {
      backgroundColor: "transparent",
      grid: { left: 52, right: 52, top: 28, bottom: 28 },
      legend: { top: 0, textStyle: { color: axisColor, fontSize: 10 } },
      tooltip: {
        trigger: "axis" as const,
        valueFormatter: (val: number) => fmtDur(val),
      },
      xAxis: {
        type: "time" as const,
        axisLine: { lineStyle: { color: splitColor } },
        axisLabel: { color: axisColor, fontSize: 10 },
      },
      yAxis: {
        type: "value" as const,
        axisLabel: {
          color: axisColor,
          fontSize: 10,
          formatter: (val: number) => fmtDur(val),
        },
        splitLine: { lineStyle: { color: splitColor, type: "dashed" as const } },
      },
      series: envs.map((env, i) => ({
        name: env,
        type: "line" as const,
        smooth: true,
        showSymbol: false,
        data: byEnv.get(env)!.map((b) => [b.tsMs, b.p95Ms] as [number, number | null]),
        lineStyle: {
          color: cssVar(ENV_SERIES_TOKENS[i % ENV_SERIES_TOKENS.length], "#3b82f6"),
          width: 1.5,
        },
        // The blended p95 line stays: it is the number the KPI tile shows.
        markLine: i === 0 ? p95MarkLine : undefined,
      })),
    };
  }

  // A null p95 is a bucket no run tested: ECharts leaves a gap there.
  let seriesData: [number, number | null][];
  if (synthetics.buckets.value.length > 0) {
    seriesData = synthetics.buckets.value.map((b) => [b.tsMs, b.p95Ms] as [number, number | null]);
  } else {
    const rB = seedRand(31);
    const bucketCount = 24;
    const now = Date.now();
    seriesData = [];
    for (let i = 0; i < bucketCount; i++) {
      seriesData.push([
        now - (bucketCount - i) * 3600000,
        1900 + Math.sin(i / 4) * 300 + (rB() - 0.5) * 500,
      ]);
    }
  }

  return {
    backgroundColor: "transparent",
    grid: { left: 52, right: 52, top: 16, bottom: 28 },
    tooltip: {
      trigger: "axis" as const,
      valueFormatter: (val: number) => fmtDur(val),
    },
    xAxis: {
      type: "time" as const,
      axisLine: { lineStyle: { color: splitColor } },
      axisLabel: { color: axisColor, fontSize: 10 },
    },
    yAxis: {
      type: "value" as const,
      axisLabel: {
        color: axisColor,
        fontSize: 10,
        formatter: (val: number) => fmtDur(val),
      },
      splitLine: { lineStyle: { color: splitColor, type: "dashed" as const } },
    },
    series: [
      {
        type: "line" as const,
        smooth: true,
        showSymbol: false,
        data: seriesData,
        lineStyle: { color: lineColor, width: 1.5 },
        areaStyle: { color: lineColor, opacity: 0.08 },
        markLine: p95MarkLine,
      },
    ],
  };
});

const errorChartOption = computed(() => {
  const axisColor = cssVar("--color-text-secondary", "#6c707e");
  const splitColor = cssVar("--color-border-default", "#e2e8f0");
  const errorColor = cssVar("--color-status-error-text", "#dc2626");

  let categories: string[];
  let data: number[];
  if (synthetics.buckets.value.length > 0) {
    categories = synthetics.buckets.value.map((b) => {
      const d = new Date(b.tsMs);
      return d.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
      });
    });
    // Not measured runs are not failures of the site: they stay out of this chart.
    data = synthetics.buckets.value.map((b) => b.failedRuns);
  } else {
    const rB = seedRand(31);
    const bucketCount = 24;
    const now = Date.now();
    categories = [];
    data = [];
    for (let i = 0; i < bucketCount; i++) {
      const date = new Date(now - (bucketCount - i) * 3600000);
      categories.push(
        date.toLocaleTimeString("en-US", {
          hour: "2-digit",
          minute: "2-digit",
        }),
      );
      data.push(Math.max(0, Math.round(rB() < 0.25 ? 1 + rB() * 2 : 0)));
    }
  }

  return {
    backgroundColor: "transparent",
    grid: { left: 44, right: 16, top: 16, bottom: 28 },
    tooltip: {
      trigger: "axis" as const,
      valueFormatter: (val: number) => t("synthetics.runs.chartFailures", { count: val }),
    },
    xAxis: {
      type: "category" as const,
      data: categories,
      axisLine: { lineStyle: { color: splitColor } },
      axisLabel: { color: axisColor, fontSize: 10 },
    },
    yAxis: {
      type: "value" as const,
      axisLabel: { color: axisColor, fontSize: 10 },
      splitLine: { lineStyle: { color: splitColor, type: "dashed" as const } },
    },
    series: [
      {
        type: "bar" as const,
        data,
        itemStyle: { color: errorColor, borderRadius: [1, 1, 0, 0] },
        barMaxWidth: 12,
      },
    ],
  };
});

// ── Methods ──────────────────────────────────────────────────────────────
function filterByErrorPattern(pattern: string) {
  errorFilter.value = pattern;
  statusFilter.value = "fail";
  activeTab.value = "overview";
}

function clearErrorFilter() {
  errorFilter.value = null;
}

function resetFilters() {
  statusFilter.value = "all";
  browserFilter.value = "all";
  deviceFilter.value = "all";
  locationFilter.value = "all";
  durationFilter.value = "all";
  failedStepFilter.value = "all";
  locatorFilter.value = "";
  actionFilter.value = "all";
  errorFilter.value = null;
}

function openRun(row: { id: number }) {
  // When data comes from the composable, use the real run_id
  const idx = allRuns.value.findIndex((r) => r.id === row.id);
  if (idx >= 0 && runsHasLoadedOnce.value) {
    const realRun = synthetics.runs.value[idx];
    // Dispatcher/reaper-written error rows carry no execution_id — fall back
    // to job_id (== execution_id for protocol checks and reaped jobs).
    const executionId = realRun?.executionId || realRun?.jobId;
    if (realRun?.runId && executionId) {
      emit("open-run", realRun.runId, executionId);
      return;
    }
    // No fetchable run/execution id (quota skips, older reaper rows): render the error from the row instead of a dead click.
    if (realRun?.status === "error") {
      emit("open-run-error", {
        errorSource: realRun.errorSource,
        message: realRun.error,
        timestamp: realRun.timestamp,
        location: realRun.location,
        browser: realRun.browserEngine,
        device: realRun.device,
      });
      return;
    }
  }
  emit("open-run", String(row.id), "");
}

// ── Steps tab — loaded lazily ────────────────────────────────────────────
//
// The step aggregation walks the REST /runs payload and is the heaviest query
// the page issues, so it runs only when the Steps tab is actually in view. Two
// triggers, and nothing else: opening the tab, and a new time window while the
// tab is open. A window change with the tab closed just marks the aggregation
// stale so the next visit refetches.

/** Whether `stepStats` was computed over the window in `timeRangeMicros`. */
const stepsMatchWindow = ref(false);

async function loadSteps() {
  const tr = timeRangeMicros.value;
  if (!tr) return;
  stepsMatchWindow.value = true;
  await synthetics.fetchSteps(
    props.monitorId,
    tr.startTime,
    tr.endTime,
    props.environmentScope || undefined,
  );
}

watch(activeTab, (tab) => {
  if (tab === "steps" && !stepsMatchWindow.value) void loadSteps();
});

// ── Public API — parent drives all (re)loads ─────────────────────────────
async function refresh(startTime?: number, endTime?: number) {
  if (!startTime || !endTime) return;
  timeRangeMicros.value = { startTime, endTime };
  // The new window invalidates whatever the Steps tab is holding. Refetch right
  // away if it is the open tab — this is also the path the steps error-state
  // retry button takes — otherwise defer to the next time it is opened.
  stepsMatchWindow.value = false;
  await Promise.all([
    synthetics.fetchAll(
      props.monitorId,
      startTime,
      endTime,
      props.environmentScope || undefined,
      // Per-env chart series: multi-env check, All mode only.
      envAware.value && !props.environmentScope,
    ),
    activeTab.value === "steps" ? loadSteps() : Promise.resolve(),
  ]);
}

defineExpose({ refresh, triggerRun, runTriggerLoading });
</script>
