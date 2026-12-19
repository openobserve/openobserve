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
  <div class="session-details-page h-[calc(100vh-2.6rem)]">
    <!-- Only the session read decides; its spans load after the turns are already shown. -->
    <AiCancelView :is-loading="refreshing" :view-key="sessionId" @refresh="load">
      <OPageLayout
        class="session-details bg-card-glass-bg"
        data-test="session-detail-header"
        :title="t('traces.sessionDetail.pageTitle')"
        title-min-width="content"
        trail-min-width
        :back="{
          label: t('aiObservability.nav.sessions'),
          onClick: goBack,
          dataTest: 'session-detail-back-btn',
        }"
        bleed
      >
        <!-- Session id pill (primary-tinted, copyable) — shows the full id -->
        <template v-if="detail && !isMobile" #title-trail>
          <SessionIdentityChips
            :session-id="detail.sessionId"
            :user-id="detail.userId"
            @copy="copySessionId"
          />
        </template>

        <template #actions>
          <template v-if="canAnnotateContext && queuesAccess.visible">
            <OTooltip v-if="aiObsLock.locked.value" :content="aiObsLock.lockedReason.value">
              <span class="inline-flex">
                <OButton
                  variant="outline"
                  size="sm"
                  disabled
                  icon-left="lock"
                  data-test="session-detail-annotate-btn"
                >
                  {{ t("aiObservability.traceActions.annotate.button") }}
                </OButton>
              </span>
            </OTooltip>
            <TraceAnnotateMenu
              v-else-if="queuesAccess.allowed"
              ref-type="session"
              :ref-id="sessionId"
              :ref-trace-start-time="sessionEvaluationRange.startTime"
              :source-stream="streamName"
              compact
              compact-size="icon-toolbar"
              data-test="session-detail-annotate-btn"
            />
            <!-- TraceAnnotateMenu has no disabled affordance of its own, so a
               locked edition gets a stand-in button that opens the upgrade
               dialog instead. -->
            <OButton
              v-else
              variant="outline"
              size="sm"
              data-test="session-detail-annotate-btn"
              @click="openUpgradeDialog"
            >
              {{ t("aiObservability.traceActions.annotate.button") }}
              <template #icon-right><OIcon name="lock" size="sm" class="lock-chip" /></template>
            </OButton>
          </template>
          <OTooltip
            v-if="aiObsLock.locked.value && evaluationsAccess.visible && evaluateContextReady"
            :content="aiObsLock.lockedReason.value"
          >
            <span class="inline-flex">
              <OButton
                variant="outline"
                size="sm"
                disabled
                icon-left="lock"
                data-test="session-detail-evaluate-btn"
              >
                {{ t("onlineEvals.manualEvaluation.titles.session") }}
              </OButton>
            </span>
          </OTooltip>
          <OButton
            v-else-if="canManualEvaluate"
            variant="outline"
            size="sm"
            data-test="session-detail-evaluate-btn"
            @click="manualEvaluationOpen = true"
          >
            {{ t("onlineEvals.manualEvaluation.titles.session") }}
          </OButton>
          <AiRefreshControls
            data-test="session-detail"
            :is-loading="
              refreshing || sessionSpansLoading || toolHotspotsLoading || loadingTurns.size > 0
            "
            :last-run-at="lastRunAt"
            @refresh="load"
            @cancel="cancel"
          />
        </template>

        <!-- Scrollable body — owns its own scroll so the header above stays fixed.
         Pads itself horizontally (the card has no px) so focus rings on edge
         controls aren't clipped by the scroll container's overflow. -->
        <div
          ref="pageScrollRef"
          class="px-page-edge flex min-h-0 flex-1 flex-col overflow-y-auto pt-2.5"
        >
          <!-- A phone's title row has no room for the ids, so they lead the body in full. -->
          <div v-if="detail && isMobile" class="flex min-w-0 flex-wrap gap-2 pb-2.5">
            <SessionIdentityChips
              :session-id="detail.sessionId"
              :user-id="detail.userId"
              @copy="copySessionId"
            />
          </div>
          <AiCancelGate data-test="session-detail-cancelled">
            <!-- Loading — full-page skeleton mirroring the real layout (standard O2 wave
         shimmer) so nothing jumps when data lands. -->
            <div
              v-if="loading"
              class="flex min-h-0 flex-1 flex-col overflow-hidden"
              data-test="session-detail-skeleton"
            >
              <!-- Shape row: KPI tiles + ribbon -->
              <div class="mb-2.5 grid flex-shrink-0 grid-cols-1 gap-2.5 @4xl/page:grid-cols-2">
                <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  <div v-for="n in 6" :key="n" :class="kpiCardClass()">
                    <OSkeleton
                      type="rect"
                      animation="wave"
                      class="rounded-default h-[0.7rem] w-12"
                    />
                    <OSkeleton
                      type="rect"
                      animation="wave"
                      class="rounded-default mt-[0.3rem] h-[1.3rem] w-[4.5rem]"
                    />
                    <OSkeleton
                      type="rect"
                      animation="wave"
                      class="rounded-default mt-[0.4rem] h-[0.6rem] w-[6.5rem]"
                    />
                  </div>
                </div>
                <div
                  class="bg-card-glass-bg rounded-default border-border-default flex flex-col border px-4 pt-4 pb-2.5"
                >
                  <OSkeleton
                    type="rect"
                    animation="wave"
                    class="rounded-default h-[0.85rem] w-32 flex-shrink-0"
                  />
                  <!-- Fill the panel height (it stretches to the 6-tile block on the left)
               so the skeleton matches the real ribbon and leaves no gap below. -->
                  <OSkeleton
                    type="rect"
                    animation="wave"
                    class="rounded-default mt-3 min-h-0 w-full flex-1"
                  />
                </div>
              </div>

              <!-- Lower: conversation (left) + rail (right) -->
              <div class="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_21.25rem] gap-2.5">
                <!-- Conversation column: toolbar + panel -->
                <div class="flex min-h-0 min-w-0 flex-col">
                  <div class="mb-2.5 flex flex-shrink-0 items-center gap-2">
                    <OSkeleton type="rect" animation="wave" class="rounded-default h-9 flex-1" />
                    <OSkeleton
                      v-for="n in 3"
                      :key="n"
                      type="rect"
                      animation="wave"
                      class="rounded-default h-9 w-32"
                    />
                  </div>
                  <div
                    class="bg-card-glass-bg rounded-default border-border-default flex flex-col overflow-hidden border"
                  >
                    <div
                      class="border-border-default flex flex-shrink-0 items-center gap-2.5 border-b px-4 py-3"
                    >
                      <OSkeleton type="rect" animation="wave" class="rounded-default h-4 w-28" />
                    </div>
                    <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-2">
                      <OSkeleton
                        v-for="n in 14"
                        :key="n"
                        type="rect"
                        animation="wave"
                        class="rounded-default h-12 w-full flex-shrink-0"
                      />
                    </div>
                  </div>
                </div>

                <!-- Rail: 3 hotspot card skeletons (share the rail height) -->
                <div class="flex min-h-0 flex-col gap-2.5">
                  <div
                    v-for="c in 3"
                    :key="c"
                    class="bg-card-glass-bg rounded-default border-border-default flex flex-col overflow-hidden border"
                  >
                    <div class="border-border-default flex-shrink-0 border-b px-3 py-2">
                      <OSkeleton
                        type="rect"
                        animation="wave"
                        class="rounded-default h-[0.8rem] w-24"
                      />
                    </div>
                    <div class="flex min-h-0 flex-1 flex-col gap-[0.4rem] overflow-hidden p-2">
                      <OSkeleton
                        v-for="r in 8"
                        :key="r"
                        type="rect"
                        animation="wave"
                        class="rounded-default h-5 w-full flex-shrink-0"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <OEmptyState
              v-else-if="error"
              size="hero"
              illustration="broken-panel"
              variant="error"
              class="min-h-0 flex-1"
              data-test="session-detail-error"
              :title="t('traces.sessionDetail.failedToLoad')"
              :description="raw(error)"
              :actions="[{ id: 'retry', icon: 'refresh', titleKey: 'traces.sessionDetail.retry' }]"
              @action="load"
            />

            <OEmptyState
              v-else-if="!detail"
              size="hero"
              illustration="no-results"
              class="min-h-0 flex-1"
              data-test="session-detail-not-found"
              :title="t('traces.sessionDetail.sessionNotFound')"
              :description="t('traces.sessionDetail.noSpansFound', { id: sessionId })"
            />

            <!-- Content -->
            <template v-else>
              <!-- Shape row: KPI tiles (left) + session ribbon (right) as two equal
           columns (the mockup's 1fr 1fr); below lg they stack so each KPI tile
           keeps room for its label. -->
              <div class="mb-2.5 grid flex-shrink-0 grid-cols-1 gap-2.5 @4xl/page:grid-cols-2">
                <!-- KPI strip — six session-level metric tiles. Card chrome + danger
           variant are Tailwind utilities (see kpiCardClass / kpiAccentClass),
           matching the LLM Insights dashboard so the AI module stays consistent. -->
                <div
                  class="grid h-full grid-cols-2 gap-2.5 sm:grid-cols-3 sm:grid-rows-2"
                  data-test="session-detail-kpis"
                >
                  <div
                    v-for="card in kpiCards"
                    :key="card.key"
                    :class="kpiCardClass(card.variant)"
                    :data-test="`session-detail-kpi-${card.key}`"
                  >
                    <!-- Title row: label on the left, a metric icon in a soft rounded-default
               tile on the right (KPI-card convention). The tile gives the icon
               room to render crisply and anchors each metric without crowding
               the label/value text. -->
                    <div class="flex items-center justify-between gap-2">
                      <OTruncatedText
                        as="div"
                        class="text-2xs text-text-secondary leading-normal font-semibold"
                      >
                        {{ card.label }}
                      </OTruncatedText>
                      <span
                        class="rounded-default bg-surface-subtle text-text-secondary inline-flex h-6 w-6 shrink-0 items-center justify-center"
                      >
                        <OIcon :name="card.icon" size="sm" />
                      </span>
                    </div>
                    <div class="flex items-baseline gap-[0.2rem]">
                      <span
                        :class="[
                          'text-2xl leading-none font-bold tabular-nums',
                          kpiAccentClass(card.variant) || 'text-text-secondary',
                        ]"
                      >
                        {{ card.value }}
                      </span>
                      <span v-if="card.unit" class="text-compact text-text-secondary font-semibold">
                        {{ card.unit }}
                      </span>
                      <template v-if="card.estimate">
                        <OIcon
                          name="info"
                          size="xs"
                          class="text-text-muted ms-[0.15rem] cursor-default"
                        />
                        <OTooltip max-width="17.5rem">
                          <template #content>
                            <div class="flex min-w-57.5 flex-col gap-2">
                              <div class="text-text-heading text-xs font-semibold">
                                {{ t("traces.sessionDetail.kpiSub.cacheImpactTooltipTitle") }}
                              </div>
                              <div class="flex flex-col gap-1">
                                <div
                                  v-for="row in card.tooltipRows || []"
                                  :key="row.label"
                                  class="text-2xs flex items-center justify-between gap-3"
                                >
                                  <span class="text-text-secondary">{{ row.label }}</span>
                                  <span class="text-text-body font-semibold tabular-nums">{{
                                    row.value
                                  }}</span>
                                </div>
                              </div>
                              <div class="text-2xs text-text-secondary leading-snug">
                                {{ t("traces.sessionDetail.kpiSub.cacheEstimate") }}
                              </div>
                            </div>
                          </template>
                        </OTooltip>
                      </template>
                    </div>
                    <div
                      class="text-3xs text-text-secondary flex flex-wrap items-center gap-1 leading-normal font-medium"
                    >
                      <span v-if="card.subLead">{{ card.subLead }}</span>
                      <template v-for="chip in card.subTurns" :key="chip.n">
                        <TurnPreviewCard
                          v-if="turnAt(chip.n)"
                          :turn="turnAt(chip.n)!"
                          :index="chip.n - 1"
                          :cache-pct="cacheRatio"
                          :user-text="turnPreviewText(turnAt(chip.n))"
                        >
                          <OBadge
                            clickable
                            variant="default-outline"
                            size="xs"
                            shape="rounded"
                            @click="jumpToTurn(chip.n)"
                            >{{ chip.label }}</OBadge
                          >
                        </TurnPreviewCard>
                      </template>
                      <OButton
                        v-if="card.filterErrors && !errorsFiltered"
                        variant="outline-destructive"
                        size="xs"
                        data-test="session-detail-filter-errors"
                        @click="filterToErrors"
                      >
                        {{ t("traces.sessionDetail.kpiSub.filterErrors") }}
                      </OButton>
                      <OButton
                        v-else-if="card.filterErrors && errorsFiltered"
                        variant="outline"
                        size="xs"
                        data-test="session-detail-reset-errors"
                        @click="resetErrorFilter"
                      >
                        {{ t("traces.sessionDetail.kpiSub.resetFilters") }}
                      </OButton>
                      <span v-if="card.subTail">{{ card.subTail }}</span>
                    </div>
                  </div>
                </div>

                <!-- Session ribbon — one bar per turn, Cost/Latency/Tokens toggle -->
                <SessionRibbon
                  :traces="traces"
                  :cache-pct="cacheRatio"
                  :turn-offset="turnOffset"
                  :user-text="turnPreviewText"
                  @jump="jumpToTurn"
                />
              </div>

              <!-- Lower area: conversation column (left) + hotspot rail (right; below the
           conversation on a narrow page). Full-page scroll — the column grows with
           content; the rail sticks (items-start so it doesn't stretch to the tall
           conversation's height). -->
              <div
                class="grid grid-cols-1 items-start gap-2.5 @4xl/page:grid-cols-[minmax(0,1fr)_21.25rem]"
              >
                <!-- Conversation column: toolbar + panel -->
                <div class="flex min-h-0 min-w-0 flex-col">
                  <!-- Conversation toolbar: search (fills width) + status + model filters.
           Sorting lives on the Collapsed view's metric column headers. -->
                  <div class="mb-2.5 flex flex-shrink-0 flex-wrap items-center gap-2">
                    <OSearchInput
                      v-model="searchText"
                      :placeholder="t('traces.sessionDetail.searchPlaceholder')"
                      clearable
                      :debounce="200"
                      size="xs"
                      class="no-border h-9 min-w-48 flex-1!"
                    />
                    <div class="w-36 flex-shrink-0">
                      <OSelect
                        v-model="statusFilter"
                        :label="t('traces.sessionDetail.filters.status')"
                        label-position="inside"
                        :options="statusOptions"
                      />
                    </div>
                    <div class="w-48 flex-shrink-0">
                      <OSelect
                        v-model="modelFilter"
                        :label="t('traces.sessionDetail.filters.model')"
                        label-position="inside"
                        :options="modelOptions"
                      />
                    </div>
                  </div>

                  <!-- Conversation panel -->
                  <div
                    class="bg-card-glass-bg rounded-default border-border-default mb-2.5 flex flex-col overflow-hidden border"
                    data-test="session-conversation-panel"
                  >
                    <!-- panel header: title + count chip + jump buttons -->
                    <div
                      class="border-border-default flex flex-shrink-0 items-center gap-2.5 border-b px-4 py-3"
                    >
                      <span class="text-text-heading text-base font-semibold">
                        {{ t("traces.sessionDetail.conversation") }}
                      </span>
                      <OTag type="countChip" value="neutral">
                        {{
                          t("traces.sessionDetail.turnCount", {
                            count: filteredTraces.length,
                            unit:
                              filteredTraces.length === 1
                                ? t("traces.sessionDetail.turn")
                                : t("traces.sessionDetail.turns"),
                          })
                        }}
                      </OTag>
                      <OToggleGroup :model-value="viewMode" @update:model-value="setViewMode">
                        <OToggleGroupItem value="collapsed" size="sm">
                          {{ t("traces.sessionDetail.viewCollapsed") }}
                        </OToggleGroupItem>
                        <OToggleGroupItem value="pretty" size="sm">
                          {{ t("traces.sessionDetail.viewPretty") }}
                        </OToggleGroupItem>
                      </OToggleGroup>
                    </div>

                    <!-- Conversation body — natural height; the page scrolls, not this. -->
                    <div>
                      <!-- Long session: the newest page of turns is loaded; older ones page in. -->
                      <OBanner
                        v-if="detail && traces.length < detail.turns"
                        variant="info"
                        dense
                        inline-actions
                        class="mx-2 mt-2"
                        data-test="session-older-turns-banner"
                      >
                        {{
                          t("traces.sessionDetail.olderTurnsNotice", {
                            loaded: traces.length,
                            total: detail.turns,
                          })
                        }}
                        <template v-if="hasOlderTurns" #actions>
                          <OButton
                            data-test="session-load-older-turns-btn"
                            variant="outline"
                            size="sm"
                            :loading="loadingOlderTurns"
                            @click="loadOlderTurns"
                          >
                            {{ t("traces.sessionDetail.loadOlderTurns") }}
                          </OButton>
                        </template>
                      </OBanner>
                      <!-- turn list (Collapsed view) -->
                      <div v-if="viewMode === 'collapsed'" class="flex flex-col gap-2 p-2">
                        <!-- column headers — clickable sort controls for the three metric bars
               (OTable-style arrows). Aligned to the same grid template as each
               turn row, sticky so they persist on scroll. -->
                        <div
                          v-if="filteredTraces.length"
                          class="bg-surface-base border-border-default text-text-label sticky top-0 z-5 grid grid-cols-[auto_auto_minmax(0,1fr)_5rem_5rem_5rem] items-center gap-3 border-b px-3 py-[0.4rem] text-xs font-medium"
                          data-test="session-turn-columns"
                        >
                          <span></span>
                          <span></span>
                          <span></span>
                          <button
                            v-for="col in sortableColumns"
                            :key="col.key"
                            type="button"
                            class="hover:text-text-body flex cursor-pointer items-center justify-end gap-[0.15rem] select-none"
                            :data-test="`session-turn-sort-${col.key}`"
                            @click="toggleSort(col.key)"
                          >
                            {{ t(col.label) }}
                            <OIcon
                              :name="sortIconName(col.key)"
                              size="xs"
                              :class="
                                sortIcon(col.key) === 'none'
                                  ? 'opacity-40'
                                  : 'text-table-sort-icon-active'
                              "
                            />
                          </button>
                        </div>
                        <div
                          ref="turnListParentRef"
                          data-test="session-turn-list"
                          :class="virtualizeTurns ? 'relative w-full' : 'flex flex-col gap-2'"
                          :style="
                            virtualizeTurns
                              ? {
                                  height: pxToRem(Math.max(0, virtualTurnsTotalSize)),
                                }
                              : undefined
                          "
                        >
                          <div
                            v-for="row in visibleTurnRows"
                            :key="row.trace.traceId"
                            :ref="virtualizeTurns ? measureTurnRow : undefined"
                            :data-virtual-index="virtualizeTurns ? row.index : undefined"
                            :class="
                              virtualizeTurns ? 'absolute top-0 left-0 w-full pb-2' : undefined
                            "
                            :style="
                              virtualizeTurns && row.start !== null
                                ? { transform: `translateY(${pxToRem(row.start)})` }
                                : undefined
                            "
                          >
                            <div
                              :id="`turn-${turnNumberOf(row.trace.traceId)}`"
                              :class="turnRowClass(row.trace)"
                              :data-test="`session-turn-row-${row.trace.traceId}`"
                            >
                              <!-- collapsed header (click to expand) -->
                              <div
                                class="hover:bg-surface-tint-neutral-faint grid cursor-pointer grid-cols-[auto_auto_minmax(0,1fr)_5rem_5rem_5rem] items-center gap-3 px-3 py-[0.6rem]"
                                :data-test="`session-turn-header-${row.trace.traceId}`"
                                @click="toggleTurn(row.trace.traceId)"
                              >
                                <OIcon
                                  :name="
                                    isExpanded(row.trace.traceId) ? 'expand-more' : 'chevron-right'
                                  "
                                  size="sm"
                                  class="text-text-muted flex-shrink-0"
                                />
                                <span
                                  class="text-2xs inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full font-bold tabular-nums"
                                  :class="
                                    row.trace.status === 'error'
                                      ? 'text-error-500 bg-error-500/15'
                                      : 'text-status-success-text bg-success-500/15'
                                  "
                                >
                                  {{ turnNumberOf(row.trace.traceId) }}
                                </span>
                                <div class="flex min-w-0 flex-col gap-[0.15rem]">
                                  <!-- In a narrow cell the cache chip wraps under the title instead of overrunning the metrics. -->
                                  <div
                                    class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5"
                                  >
                                    <OTruncatedText
                                      as="div"
                                      :tooltip="false"
                                      class="text-compact text-text-heading max-w-full font-semibold"
                                    >
                                      {{ turnTitle(row.trace) }}
                                    </OTruncatedText>
                                    <LLMCacheChip
                                      v-if="cacheByTrace[row.trace.traceId]"
                                      :cache="cacheByTrace[row.trace.traceId]"
                                      :data-test="`session-turn-cache-${row.trace.traceId}`"
                                    />
                                  </div>
                                  <OTruncatedText
                                    as="div"
                                    :tooltip="false"
                                    class="text-xs"
                                    :class="
                                      row.trace.status === 'error'
                                        ? 'text-error-500'
                                        : 'text-text-secondary'
                                    "
                                  >
                                    {{ secondaryLine(row.trace) }}
                                  </OTruncatedText>
                                </div>
                                <div class="flex min-w-0 flex-col gap-[0.2rem]">
                                  <span
                                    class="text-text-secondary text-right text-xs font-semibold tabular-nums"
                                  >
                                    {{ formatDuration(row.trace.durationNanos) }}
                                  </span>
                                  <OProgressBar
                                    :value="ratio(row.trace.durationNanos, maxTurnLat)"
                                    :variant="
                                      row.trace.durationNanos >= 5e9 ? 'warning' : 'default'
                                    "
                                    size="xs"
                                  />
                                </div>
                                <div class="flex min-w-0 flex-col gap-[0.2rem]">
                                  <span
                                    class="text-text-secondary text-right text-xs font-semibold tabular-nums"
                                  >
                                    <span v-if="!hasUsage(row.trace)" class="text-text-muted">{{
                                      NO_VALUE
                                    }}</span>
                                    <LLMCostCell
                                      v-else
                                      scope="trace"
                                      :cost="row.trace.cost"
                                      :tokens="row.trace.tokens"
                                      :unpriced-tokens="row.trace.unpricedTokens"
                                      :unpriced-models="row.trace.unpricedModels"
                                      :stream="streamName"
                                      :time-window="{
                                        start: sessionEvaluationRange.startTime,
                                        end: sessionEvaluationRange.endTime,
                                      }"
                                      :format="usd"
                                    />
                                  </span>
                                  <OProgressBar
                                    :value="ratio(row.trace.cost, maxTurnCost)"
                                    size="xs"
                                  />
                                </div>
                                <div class="flex min-w-0 flex-col gap-[0.2rem]">
                                  <span
                                    class="text-text-secondary text-right text-xs font-semibold tabular-nums"
                                  >
                                    {{
                                      hasUsage(row.trace)
                                        ? formatTokens(row.trace.tokens)
                                        : NO_VALUE
                                    }}
                                  </span>
                                  <OProgressBar
                                    :value="ratio(row.trace.tokens, maxTurnTokens)"
                                    size="xs"
                                  />
                                </div>
                              </div>

                              <!-- expanded body (basic messages + stats; full Ledger is S6) -->
                              <div
                                v-if="isExpanded(row.trace.traceId)"
                                class="border-border-default bg-surface-base border-t p-3"
                                :data-test="`session-turn-body-${row.trace.traceId}`"
                              >
                                <!-- loading skeleton -->
                                <div
                                  v-if="isTurnLoading(row.trace.traceId)"
                                  class="flex flex-col gap-[0.4rem]"
                                >
                                  <OSkeleton
                                    type="rect"
                                    animation="wave"
                                    class="rounded-default h-[0.7rem] w-[40%]"
                                  />
                                  <OSkeleton
                                    type="rect"
                                    animation="wave"
                                    class="rounded-default h-[0.65rem] w-[90%]"
                                  />
                                  <OSkeleton
                                    type="rect"
                                    animation="wave"
                                    class="rounded-default h-[0.65rem] w-[80%]"
                                  />
                                  <OSkeleton
                                    type="rect"
                                    animation="wave"
                                    class="rounded-default h-[0.65rem] w-[60%]"
                                  />
                                </div>

                                <!-- The span fetch failed: show Retry, not an empty turn. -->
                                <OEmptyState
                                  v-else-if="spansFailed.has(row.trace.traceId)"
                                  size="inline"
                                  variant="error"
                                  :backdrop="false"
                                  :data-test="`session-turn-spans-error-${row.trace.traceId}`"
                                  :title="t('traces.sessionDetail.spansFailed')"
                                  :action-label="t('traces.sessionDetail.retry')"
                                  :action-id="`turn-spans-retry-${row.trace.traceId}`"
                                  @action="loadTurnSpans(row.trace, { bypassCache: true })"
                                />

                                <div v-else class="flex flex-col gap-2.5">
                                  <!-- user block -->
                                  <div
                                    class="rounded-default border-border-default bg-surface-base overflow-hidden border"
                                  >
                                    <div
                                      class="border-border-default flex items-center justify-between border-b px-2.5 py-1.5"
                                    >
                                      <span class="text-text-heading text-xs font-bold">
                                        {{ t("traces.sessionDetail.roles.user") }}
                                      </span>
                                      <!-- Harness text hidden by the agent's patterns; Show puts it back. -->
                                      <OButton
                                        v-if="turnDetail(row.trace.traceId)?.harnessHidden"
                                        variant="link"
                                        class="text-2xs ms-auto me-2"
                                        :data-test="`session-turn-harness-${row.trace.traceId}`"
                                        @click.stop="revealHarness(row.trace.traceId)"
                                      >
                                        {{
                                          t(
                                            "readableSessions.hidden",
                                            { n: turnDetail(row.trace.traceId)!.harnessHidden },
                                            turnDetail(row.trace.traceId)!.harnessHidden!,
                                          )
                                        }}
                                        · {{ t("readableSessions.show") }}
                                      </OButton>
                                      <OButton
                                        v-if="turnDetail(row.trace.traceId)?.userMessage"
                                        variant="ghost-muted"
                                        size="icon-chip"
                                        icon-left="content-copy"
                                        :aria-label="t('common.copy')"
                                        @click="
                                          copyText(
                                            turnDetail(row.trace.traceId)?.userMessage?.content,
                                          )
                                        "
                                      >
                                        <OTooltip :content="t('common.copy')" />
                                      </OButton>
                                    </div>
                                    <div
                                      class="text-compact text-text-body max-h-48 overflow-y-auto px-3 py-2.5 leading-relaxed break-words whitespace-pre-wrap"
                                    >
                                      {{
                                        turnDetail(row.trace.traceId)?.userMessage?.content ||
                                        t("traces.sessionDetail.noUserMessage")
                                      }}
                                    </div>
                                  </div>

                                  <!-- tool calls — between user input and assistant output, same
                     "Show calls" thread used by the Pretty view (ThreadView) -->
                                  <ThreadToolCalls
                                    :tool-calls="toolCallsForTurn(row.trace.traceId)"
                                    collapsed
                                    @span-selected="onSpanSelected"
                                  />

                                  <!-- assistant block -->
                                  <div
                                    class="rounded-default border-border-default bg-surface-base overflow-hidden border"
                                  >
                                    <div
                                      class="border-border-default flex items-center justify-between border-b px-2.5 py-1.5"
                                    >
                                      <span
                                        class="text-text-heading flex items-center gap-1.5 text-xs font-bold"
                                      >
                                        {{ t("traces.sessionDetail.roles.assistant") }}
                                        <OTag
                                          v-if="turnDetail(row.trace.traceId)?.model"
                                          variant="purple-soft"
                                          size="sm"
                                        >
                                          {{ turnDetail(row.trace.traceId)?.model }}
                                        </OTag>
                                      </span>
                                      <OButton
                                        v-if="turnDetail(row.trace.traceId)?.assistantMessage"
                                        variant="ghost-muted"
                                        size="icon-chip"
                                        icon-left="content-copy"
                                        :aria-label="t('common.copy')"
                                        @click="
                                          copyText(
                                            turnDetail(row.trace.traceId)?.assistantMessage
                                              ?.content,
                                          )
                                        "
                                      >
                                        <OTooltip :content="t('common.copy')" />
                                      </OButton>
                                    </div>
                                    <!-- assistant content rendered as markdown (headings, tables,
                       code, bold). v-html is sanitized in renderMarkdown(). -->
                                    <div
                                      v-if="
                                        turnDetail(row.trace.traceId)?.assistantMessage?.content
                                      "
                                      class="markdown-body text-compact text-text-body max-h-64 overflow-auto px-3 py-2.5 break-words"
                                      v-html="
                                        renderMarkdown(
                                          turnDetail(row.trace.traceId)?.assistantMessage?.content,
                                        )
                                      "
                                    />
                                    <div v-else class="text-compact text-text-muted px-3 py-2.5">
                                      {{ t("traces.sessionDetail.noAssistantMessage") }}
                                    </div>
                                  </div>

                                  <!-- compact stats footer -->
                                  <div
                                    class="text-2xs text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums"
                                  >
                                    <span>{{ formatTime(row.trace.startTimeMicros) }}</span>
                                    <span>· {{ formatDuration(row.trace.durationNanos) }}</span>
                                    <span v-if="hasUsage(row.trace)"
                                      >· {{ t("traces.sessionDetail.currencySymbol")
                                      }}{{ formatCost(row.trace.cost) }}</span
                                    >
                                    <span v-if="hasUsage(row.trace)"
                                      >· {{ formatTokens(row.trace.inputTokens) }}
                                      {{ t("traces.sessionDetail.tokensArrow") }}
                                      {{ formatTokens(row.trace.outputTokens) }}</span
                                    >
                                    <span v-if="turnDetail(row.trace.traceId)">
                                      · {{ turnDetail(row.trace.traceId)!.llmCalls }}
                                      {{ t("traces.sessionDetail.stats.llmCalls") }} ·
                                      {{ toolCallsForTurn(row.trace.traceId).length }}
                                      {{ t("traces.sessionDetail.stats.toolCalls") }}
                                    </span>
                                    <div class="flex-1"></div>
                                    <OButton
                                      variant="outline"
                                      size="sm"
                                      @click="openTrace(row.trace.traceId)"
                                    >
                                      <OIcon name="open-in-new" size="xs" class="me-1" />
                                      {{ t("traces.sessionDetail.openInTraceExplorer") }}
                                    </OButton>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>

                        <!-- empty state -->
                        <OEmptyState
                          v-if="filteredTraces.length === 0"
                          size="block"
                          illustration="no-results"
                          data-test="session-turns-no-match"
                          :title="t('traces.sessionDetail.noTurnsMatch')"
                        />
                      </div>

                      <!-- Pretty (transcript) view — reuses ThreadView, rendered from the
             session's raw spans (fetched once on first switch). Natural height so
             it flows into the page scroll. -->
                      <div v-if="viewMode === 'pretty'">
                        <div
                          v-if="sessionSpansLoading"
                          class="flex flex-col gap-2 p-3"
                          data-test="session-pretty-skeleton"
                        >
                          <OSkeleton
                            type="rect"
                            animation="wave"
                            class="rounded-default h-6 w-[30%]"
                          />
                          <OSkeleton
                            type="rect"
                            animation="wave"
                            class="rounded-default mt-2 h-12 w-[70%]"
                          />
                          <OSkeleton
                            type="rect"
                            animation="wave"
                            class="rounded-default h-16 w-[85%]"
                          />
                        </div>
                        <ThreadView
                          v-else
                          ref="threadViewRef"
                          :spans="sessionSpans"
                          :show-summary="false"
                          :scroll-target="pageScrollRef"
                          :turn-numbers="turnNumbers"
                          condense-turns
                          clamp-messages
                          @span-selected="onSpanSelected"
                        >
                          <template #empty>
                            <ol
                              class="divide-border-default flex flex-col divide-y"
                              data-test="session-pretty-turns"
                            >
                              <li
                                v-for="trace in filteredTraces"
                                :id="`turn-${turnNumberOf(trace.traceId)}`"
                                :key="trace.traceId"
                                class="flex flex-col gap-1 px-3 py-2"
                                :data-test="`session-pretty-turn-${trace.traceId}`"
                              >
                                <div
                                  class="text-2xs text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums"
                                >
                                  <span class="text-text-heading text-xs font-semibold">
                                    {{ t("traces.sessionDetail.turnLabel") }}
                                    {{ turnNumberOf(trace.traceId) }}
                                  </span>
                                  <span>{{ trace.model || "—" }}</span>
                                  <span>· {{ formatDuration(trace.durationNanos) }}</span>
                                  <span
                                    >·
                                    {{
                                      hasUsage(trace)
                                        ? t("traces.sessionDetail.currencySymbol") +
                                          formatCost(trace.cost)
                                        : "—"
                                    }}</span
                                  >
                                </div>
                                <OEmptyState
                                  v-if="spansFailed.has(trace.traceId)"
                                  size="slim"
                                  variant="error"
                                  :title="t('traces.sessionDetail.turnLoadFailed')"
                                  :action-label="t('traces.sessionDetail.retry')"
                                  :action-id="`pretty-turn-retry-${trace.traceId}`"
                                  @action="loadSessionSpans"
                                />
                                <span v-else class="text-text-muted text-xs">
                                  {{ t("traces.sessionDetail.noMessagesCaptured") }}
                                </span>
                              </li>
                            </ol>
                          </template>
                        </ThreadView>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Right rail: hotspot cards. Sticks to the top of the page-scroll so the
           hotspots stay visible while the conversation scrolls. The three cards
           Cards size to their CONTENT (not forced-equal thirds), so a session
           with few tools/turns shows compact cards with no dead space and no
           internal scroll. Each card caps its list at a max-height and only
           scrolls internally when it genuinely overflows. The rail sticks to the
           top and never exceeds the viewport. -->
                <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                <aside
                  class="sticky top-0 flex max-h-[calc(100vh-2.6rem-68px-1.25rem)] flex-col gap-2.5 self-start overflow-y-auto pb-2.5"
                  data-test="session-rail"
                >
                  <!-- eslint-enable local/no-hardcoded-px -->
                  <!-- Tool Hotspots (by time + calls; cost pending backend attribution) -->
                  <div
                    class="bg-card-glass-bg rounded-default border-border-default flex flex-col overflow-hidden border"
                  >
                    <div
                      class="border-border-default flex flex-shrink-0 items-center gap-[0.4rem] border-b px-3 py-2"
                    >
                      <OIcon name="build" size="xs" class="text-text-muted" />
                      <span class="text-text-heading text-xs font-semibold">
                        {{ t("traces.sessionDetail.rail.toolHotspots") }}
                      </span>
                    </div>
                    <div
                      v-if="
                        (!toolHotspotsLoading && toolHotspotFailedIds.size) ||
                        (!sessionSpansLoading && spansFailed.size)
                      "
                      class="border-border-default text-2xs text-error-500 flex items-center gap-2 border-b px-3 py-1.5"
                      data-test="session-tool-hotspots-failed"
                    >
                      <span class="min-w-0 flex-1">
                        {{
                          t(
                            "traces.sessionDetail.rail.toolsFailed",
                            { n: toolHotspotsFailedCount },
                            toolHotspotsFailedCount,
                          )
                        }}
                      </span>
                      <OButton variant="outline" size="xs" @click="retryToolHotspots">
                        {{ t("traces.sessionDetail.retry") }}
                      </OButton>
                    </div>
                    <div
                      v-if="toolHotspotsLoading || (viewMode === 'pretty' && sessionSpansLoading)"
                      class="flex flex-col gap-[0.4rem] p-2.5"
                    >
                      <OSkeleton
                        v-for="n in 3"
                        :key="n"
                        type="rect"
                        animation="wave"
                        class="rounded-default h-[1.1rem] w-full"
                      />
                    </div>
                    <div
                      v-else-if="toolHotspots.length"
                      class="flex max-h-60 flex-col gap-[0.1rem] overflow-y-auto p-1.5"
                    >
                      <span v-for="(row, i) in toolHotspots" :key="row.name" class="contents">
                        <OButton
                          variant="row"
                          block
                          @click="jumpToTurn(turnNumberOf(row.topTraceId))"
                        >
                          <span class="flex w-full min-w-0 items-center gap-2 px-1.5">
                            <span
                              class="rounded-default text-3xs text-text-secondary bg-text-heading/8 grid h-5 w-5 flex-shrink-0 place-items-center font-bold tabular-nums"
                            >
                              {{ i + 1 }}
                            </span>
                            <span
                              class="text-text-heading min-w-0 flex-1 truncate text-xs font-semibold"
                            >
                              {{ row.name }}
                            </span>
                            <span
                              class="text-2xs flex flex-shrink-0 items-center gap-[0.3rem] tabular-nums"
                            >
                              <span class="text-text-secondary font-semibold">
                                {{ formatDuration(row.durationNanos) }}
                              </span>
                              <span class="text-text-muted">
                                ·
                                {{ t("traces.sessionDetail.rail.call", { n: row.calls }) }}
                              </span>
                            </span>
                            <OIcon
                              name="chevron-right"
                              size="xs"
                              class="text-text-muted flex-shrink-0"
                            />
                          </span>
                        </OButton>
                        <!-- Hover: which turns this (deduped) tool actually ran in. side="left"
                   (like the Cost/Slowest hovers) so it opens to the side instead of
                   covering the rows above it. -->
                        <OTooltip
                          side="left"
                          :delay="120"
                          max-width="13.75rem"
                          content-class="p-0!"
                        >
                          <template #content>
                            <div class="text-text-body w-50 px-3 py-2.25 text-xs">
                              <div class="mb-0.5 font-bold break-words">{{ row.name }}</div>
                              <div class="text-3xs text-text-muted mb-1.75">
                                {{ t("traces.sessionDetail.rail.call", { n: row.calls }) }}
                              </div>
                              <div
                                class="text-3xs text-text-secondary mb-1 font-bold tracking-[0.05em]"
                              >
                                {{ t("traces.sessionDetail.rail.usedIn") }}
                              </div>
                              <div class="flex flex-wrap gap-1">
                                <span
                                  v-for="tn in row.turns"
                                  :key="tn"
                                  class="rounded-default border-border-default bg-surface-base text-3xs inline-flex h-[1.05rem] items-center border px-[0.35rem] font-semibold tabular-nums"
                                  >{{ t("traces.sessionDetail.turnLabel") }} {{ tn }}</span
                                >
                              </div>
                            </div>
                          </template>
                        </OTooltip>
                      </span>
                    </div>
                    <OEmptyState
                      v-else-if="!spansFailed.size && !toolHotspotFailedIds.size"
                      size="slim"
                      data-test="session-tool-hotspots-empty"
                      :title="t('traces.sessionDetail.rail.noTools')"
                    />
                  </div>

                  <!-- Cost Hotspots -->
                  <div
                    class="bg-card-glass-bg rounded-default border-border-default flex flex-col overflow-hidden border"
                  >
                    <div
                      class="border-border-default flex flex-shrink-0 items-center gap-[0.4rem] border-b px-3 py-2"
                    >
                      <OIcon name="trending-up" size="xs" class="text-text-muted" />
                      <span class="text-text-heading text-xs font-semibold">
                        {{ t("traces.sessionDetail.rail.costHotspots") }}
                      </span>
                    </div>
                    <div
                      class="flex max-h-60 flex-col gap-[0.1rem] overflow-y-auto p-1.5"
                      data-test="session-cost-hotspots"
                      @scroll.passive="revealHotspots($event, 'cost')"
                    >
                      <OEmptyState
                        v-if="!costHotspots.length"
                        size="slim"
                        data-test="session-cost-hotspots-empty"
                        :title="t('traces.sessionDetail.rail.noCost')"
                      />
                      <TurnPreviewCard
                        v-for="(row, i) in costHotspots"
                        :key="row.n"
                        :turn="turnAt(row.n)!"
                        :index="row.n - 1"
                        :cache-pct="cacheRatio"
                        :user-text="turnPreviewText(turnAt(row.n))"
                        side="right"
                      >
                        <OButton variant="row" block @click="jumpToTurn(row.n)">
                          <span class="flex w-full min-w-0 items-center gap-2 px-1.5">
                            <span
                              class="rounded-default text-3xs text-text-secondary bg-text-heading/8 grid h-5 w-5 flex-shrink-0 place-items-center font-bold tabular-nums"
                            >
                              {{ i + 1 }}
                            </span>
                            <span
                              class="text-text-heading w-11 flex-shrink-0 text-xs font-semibold"
                            >
                              {{ t("traces.sessionDetail.turnLabel") }} {{ row.n }}
                            </span>
                            <span class="min-w-0 flex-1">
                              <OProgressBar :value="ratio(row.cost, maxTurnCost)" size="sm" />
                            </span>
                            <span class="flex min-w-[3.25rem] flex-col items-end">
                              <span class="text-2xs text-text-secondary font-semibold tabular-nums">
                                {{ usd(row.cost) }}
                              </span>
                              <span
                                v-if="detail && detail.cost > 0"
                                class="text-3xs text-text-muted tabular-nums"
                              >
                                {{ ((row.cost / detail.cost) * 100).toFixed(1) }}%
                              </span>
                            </span>
                            <OIcon
                              name="chevron-right"
                              size="xs"
                              class="text-text-muted flex-shrink-0"
                            />
                          </span>
                        </OButton>
                      </TurnPreviewCard>
                    </div>
                  </div>

                  <!-- Slowest Turns -->
                  <div
                    class="bg-card-glass-bg rounded-default border-border-default flex flex-col overflow-hidden border"
                  >
                    <div
                      class="border-border-default flex flex-shrink-0 items-center gap-[0.4rem] border-b px-3 py-2"
                    >
                      <OIcon name="schedule" size="xs" class="text-text-muted" />
                      <span class="text-text-heading text-xs font-semibold">
                        {{ t("traces.sessionDetail.rail.slowestTurns") }}
                      </span>
                    </div>
                    <div
                      class="flex max-h-60 flex-col gap-[0.1rem] overflow-y-auto p-1.5"
                      @scroll.passive="revealHotspots($event, 'latency')"
                    >
                      <TurnPreviewCard
                        v-for="(row, i) in slowestTurns"
                        :key="row.n"
                        :turn="turnAt(row.n)!"
                        :index="row.n - 1"
                        :cache-pct="cacheRatio"
                        side="right"
                      >
                        <OButton variant="row" block @click="jumpToTurn(row.n)">
                          <span class="flex w-full min-w-0 items-center gap-2 px-1.5">
                            <span
                              class="rounded-default text-3xs text-text-secondary bg-text-heading/8 grid h-5 w-5 flex-shrink-0 place-items-center font-bold tabular-nums"
                            >
                              {{ i + 1 }}
                            </span>
                            <span
                              class="text-text-heading w-11 flex-shrink-0 text-xs font-semibold"
                            >
                              {{ t("traces.sessionDetail.turnLabel") }} {{ row.n }}
                            </span>
                            <span class="min-w-0 flex-1">
                              <OProgressBar
                                :value="ratio(row.lat, maxTurnLat)"
                                :variant="row.status === 'error' ? 'danger' : 'warning'"
                                size="sm"
                              />
                            </span>
                            <span
                              class="text-2xs text-text-secondary min-w-11 text-right font-semibold tabular-nums"
                            >
                              {{ formatDuration(row.lat) }}
                            </span>
                            <OIcon
                              name="chevron-right"
                              size="xs"
                              class="text-text-muted flex-shrink-0"
                            />
                          </span>
                        </OButton>
                      </TurnPreviewCard>
                    </div>
                  </div>
                </aside>
              </div>
            </template>
          </AiCancelGate>
        </div>
      </OPageLayout>
    </AiCancelView>
    <ManualEvaluationDialog
      v-if="canManualEvaluate"
      v-model:open="manualEvaluationOpen"
      :org-id="orgIdentifier"
      :stream="streamName"
      target-scope="session"
      :target-id="sessionId"
      :start-time="sessionEvaluationRange.startTime"
      :end-time="sessionEvaluationRange.endTime"
    />
  </div>
</template>

<script lang="ts" setup>
import {
  ref,
  shallowRef,
  reactive,
  onMounted,
  onBeforeUnmount,
  nextTick,
  computed,
  defineAsyncComponent,
  watch,
  type ComponentPublicInstance,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import useSmartBack from "@/composables/useSmartBack";
import { useStore } from "vuex";
import { copyToClipboard } from "@/utils/clipboard";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  PartialSpansError,
  PartialToolHotspotsError,
  useSessions,
  type SessionDetail,
  type SessionTraceRow,
  type ToolHotspotAggregateRow,
  type TurnDetail,
} from "./composables/useSessions";
import {
  addCacheUse,
  buildTurnDetail,
  classify,
  classifyCacheUse,
  getOutputRaw,
  maxOf,
  toolCallParts,
  type TurnCacheUse,
} from "./threadView.utils";
import { pxToRem, useVirtualScroll } from "@/lib/core/VirtualScroll/useVirtualScroll";
import { patternsForAgent, type HarnessPatternRule, type HarnessStripped } from "./harnessText";
import genAiAgentMappingService from "@/services/gen-ai-agent-mapping.service";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import { isCancelledRequest } from "./composables/useLLMStreamQuery";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import TurnPreviewCard from "./TurnPreviewCard.vue";
import SessionRibbon from "./SessionRibbon.vue";
import ThreadView from "./ThreadView.vue";
import ThreadToolCalls from "./ThreadToolCalls.vue";
import LLMCacheChip from "./LLMCacheChip.vue";
import config from "@/aws-exports";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { useLicenseLock } from "@/composables/useFeatureLock";

import { splitDuration } from "./llmInsightsDashboard.utils";
import { formatCost, formatTokens } from "@/utils/llmUtils";
import LLMCostCell from "./LLMCostCell.vue";
import SessionIdentityChips from "./SessionIdentityChips.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { costKind } from "./llmDataTrust.utils";
import { renderMarkdown } from "./markdown";

const ManualEvaluationDialog = defineAsyncComponent(
  () => import("@/enterprise/components/onlineEvals/ManualEvaluationDialog.vue"),
);
const TraceAnnotateMenu = defineAsyncComponent(
  () => import("@/enterprise/components/AIObservability/TraceAnnotateMenu.vue"),
);

const { t } = useI18nTyped();
const { isMobile } = useBreakpoint();
const route = useRoute();
const router = useRouter();
const store = useStore();

const {
  fetchSession,
  fetchTurnDetail,
  fetchSessionSpans,
  fetchToolHotspots,
  fetchSessionCacheMetadata,
  fetchMatchingTurnIds,
  clearTurnDetailCache,
  cancelAll,
} = useSessions();
const pageScrollRef = ref<HTMLElement | null>(null);
const turnListParentRef = ref<HTMLElement | null>(null);
const threadViewRef = ref<InstanceType<typeof ThreadView> | null>(null);
const VIRTUALIZE_TURNS_THRESHOLD = 30;
const detail = ref<SessionDetail | null>(null);
const traces = shallowRef<SessionTraceRow[]>([]);
const viewMode = ref<"collapsed" | "pretty">("collapsed");
const sessionSpans = shallowRef<Record<string, unknown>[]>([]);
let unmounted = false;
const loading = ref(false);
// A refresh keeps the session on screen; only the first load shows the skeleton.
const refreshing = ref(false);
const lastRunAt = ref<number | null>(null);
const error = ref<string | null>(null);

const sessionId = computed(() =>
  typeof route.query.session_id === "string" ? route.query.session_id : "",
);
const streamName = computed(() =>
  typeof route.query.stream === "string" ? route.query.stream : "",
);
const startTime = computed(() =>
  typeof route.query.from === "string" ? Number(route.query.from) : 0,
);
const endTime = computed(() => (typeof route.query.to === "string" ? Number(route.query.to) : 0));
const orgIdentifier = computed(
  () =>
    (typeof route.query.org_identifier === "string" ? route.query.org_identifier : "") ||
    store.state.selectedOrganization?.identifier ||
    "",
);
const sessionEvaluationRange = computed(() => {
  const firstSeenNanos = Number(detail.value?.firstSeenMicros);
  const durationNanos = Number(detail.value?.durationNanos);
  if (
    Number.isFinite(firstSeenNanos) &&
    Number.isFinite(durationNanos) &&
    firstSeenNanos >= 0 &&
    durationNanos > 0
  ) {
    // Preserve the session boundary despite nanosecond values exceeding
    // JavaScript's exact integer range.
    return {
      startTime: Math.max(0, Math.floor(firstSeenNanos / 1_000) - 1),
      endTime: Math.ceil((firstSeenNanos + durationNanos) / 1_000) + 1,
    };
  }
  return {
    startTime: startTime.value,
    endTime: endTime.value,
  };
});
// The session detail endpoint is keyed by gen_ai_conversation_id, so a
// populated response is authoritative evidence that this is an LLM session.
const hasLlmSessionData = computed(() => detail.value !== null && traces.value.length > 0);
const evaluateContextReady = computed(() => {
  const range = sessionEvaluationRange.value;
  return (
    hasLlmSessionData.value &&
    Boolean(orgIdentifier.value) &&
    Boolean(streamName.value) &&
    Boolean(sessionId.value) &&
    Number.isFinite(range.startTime) &&
    Number.isFinite(range.endTime) &&
    range.endTime > range.startTime
  );
});
const canManualEvaluate = computed(
  () =>
    evaluateContextReady.value &&
    (config.isEnterprise === "true" || config.isCloud === "true") &&
    Boolean(store.state.zoConfig?.online_evals_enabled),
);
const manualEvaluationOpen = ref(false);

// Same non-edition conditions as manual evaluation minus the online-eval
// flag — queuing a session for human review does not require the eval
// engine. Drives the Annotate button's VISIBILITY so a locked edition still
// shows it, just disabled.
const canAnnotateContext = computed(() => {
  const range = sessionEvaluationRange.value;
  return (
    hasLlmSessionData.value &&
    Boolean(orgIdentifier.value) &&
    Boolean(streamName.value) &&
    Boolean(sessionId.value) &&
    Number.isFinite(range.startTime) &&
    range.startTime > 0
  );
});
// Annotating a session is the same capability as queuing it into AI
// Observability's review Queues, so it shares that gate.
const queuesAccess = useLockedAffordance("queues");
const aiObsLock = useLicenseLock("ai_observability");
const evaluationsAccess = useLockedAffordance("evaluations");
const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();

// Pages load newest first; offset keeps turn numbers stable when older turns load.
const turnOffset = computed(() => Math.max(0, (detail.value?.turns ?? 0) - traces.value.length));
/** The session turn number (1-based) of the loaded turn at `index`. */
function turnNumber(index: number): number {
  return turnOffset.value + index + 1;
}
/** The loaded turn with session turn number `n`. */
function turnAt(n: number): SessionTraceRow | undefined {
  return traces.value[n - turnOffset.value - 1];
}
const turnNumbers = computed(() => {
  const numbers = new Map<string, number>();
  traces.value.forEach(({ traceId }, index) => {
    if (!numbers.has(traceId)) numbers.set(traceId, turnNumber(index));
  });
  return numbers;
});
/** The session turn number of a loaded trace; 0 when it is not loaded. */
function turnNumberOf(traceId: string): number {
  return turnNumbers.value.get(traceId) ?? 0;
}

// Per-turn rollups used by the KPI sub-lines. All values are measured from the
// real trace rows returned by the session-detail API.
const sessionStats = computed(() => {
  const d = detail.value;
  const rows = traces.value;
  if (!d) return null;

  const errorTurnNums = rows
    .map((tr, i) => ({ tr, n: turnNumber(i) }))
    .filter((x) => x.tr.status === "error")
    .map((x) => x.n);
  const errors = errorTurnNums.length;
  const errRate = rows.length ? Math.round((errors / rows.length) * 100) : 0;

  const lats = rows.map((tr) => tr.durationNanos);
  const avgLat = lats.length ? lats.reduce((a, b) => a + b, 0) / lats.length : 0;
  // Per-session p95 over a handful of turns is statistically meaningless (it
  // collapses to the max), so we surface the slowest turn honestly instead.
  const slowestLat = lats.length ? maxOf(lats, 0) : 0;
  const slowestTurn = turnNumber(Math.max(0, lats.indexOf(slowestLat)));

  const costs = rows.map((tr) => tr.cost);
  const maxCost = costs.length ? maxOf(costs, 0) : 0;
  const peakIndex = Math.max(0, costs.indexOf(maxCost));
  const peakTurn = turnNumber(peakIndex);
  // Whether the peak turn's cost is a price at all: a turn whose tokens are all
  // unpriced has $0 recorded, which is not "the turn that cost the most".
  const peakRow = rows[peakIndex];
  const peakTurnPriced =
    !!peakRow && costKind(peakRow.cost, peakRow.tokens, peakRow.unpricedTokens ?? 0) !== "unknown";

  const cachedTokens = d.cacheReadInputTokens;
  const cacheDenominator = cacheInputDenominator(d);
  const cacheRatio = cacheDenominator ? Math.round((cachedTokens / cacheDenominator) * 100) : 0;
  const hasNetCacheImpact = d.estimatedCostWithoutCache > 0 || d.netCacheImpact !== 0;
  const cacheImpact = hasNetCacheImpact ? d.netCacheImpact : d.cacheReadSavings;

  return {
    errors,
    errRate,
    errorTurnNums,
    avgLat,
    slowestLat,
    slowestTurn,
    maxCost,
    peakTurn,
    peakTurnPriced,
    cachedTokens,
    cacheRatio,
    cacheImpact,
  };
});

// Session-level cache reuse %, surfaced to turn-preview chips and ribbon hovers.
const cacheRatio = computed(() => sessionStats.value?.cacheRatio ?? 0);

function cacheInputDenominator(d: SessionDetail): number {
  const promptTokensFromTotal = Math.max(0, d.tokens - d.outputTokens);
  let denominator = Math.max(promptTokensFromTotal, d.inputTokens);
  const separateCacheTokens = d.cacheReadInputTokens + d.cacheCreationInputTokens;

  if (separateCacheTokens > denominator) {
    denominator = d.inputTokens + separateCacheTokens;
  }

  return denominator;
}

// KPI tile classes. Mirrors the `statusBadgeClass()` pattern this module already
// uses — a function returns the Tailwind class string for a given variant, so the
// (shared) card chrome + danger surface tint live in one place and the skeleton
// and real tiles stay in sync. Styling is Tailwind-only (no scoped CSS). Only
// Errors uses a variant (red when > 50% error rate); every other tile is neutral.
function kpiCardClass(variant?: "danger"): string {
  const base =
    "flex flex-col justify-center gap-1 px-3.5 py-2.5 rounded-default border transition-shadow hover:shadow-sm";
  if (variant === "danger") return `${base} bg-surface-tint-error border-border-tint-error`;
  return `${base} bg-surface-base border-border-default`;
}

// Accent text colour for a variant's value; "" → use the neutral default.
function kpiAccentClass(variant?: "danger"): string {
  if (variant === "danger") return "text-error-500";
  return "";
}

/** A turn reference inside a KPI sub-line — rendered as a hover-preview chip. */
interface TurnChip {
  n: number; // 1-based turn number
  label: I18nText;
}

// Session-level KPI tiles. Each sub-line is split into `subLead` text, optional
// `subTurns` chips (hoverable turn references), and `subTail` text so individual
// turn numbers can carry the TurnPreviewCard tooltip.
const kpiCards = computed<
  {
    key: string;
    label: I18nText;
    /** Material-symbol icon name (OIcon) shown next to the tile label. */
    icon: string;
    value: string;
    unit: string;
    subLead: string;
    subTurns: TurnChip[];
    subTail: string;
    variant?: "danger";
    estimate?: boolean;
    tooltipRows?: { label: I18nText; value: string }[];
    /** Errors tile: show a "Filter Errors" button instead of per-turn chips
     *  when there are too many error turns to list as chips. */
    filterErrors?: boolean;
  }[]
>(() => {
  const d = detail.value;
  const s = sessionStats.value;
  if (!d || !s) return [];

  const dur = splitDuration(d.durationNanos / 1000);
  const noUsage = !hasUsage(d);
  // Unpriced tokens make the cost a lower bound ("≥ $X") or unknown, never a silent $0.
  const unpricedTokens = d.unpricedTokens ?? 0;
  const kind = costKind(d.cost, d.tokens, unpricedTokens);
  const unpricedParams = {
    models: (d.unpricedModels ?? []).join(", ") || t("llmDataTrust.cost.unknownModel"),
    tokens: unpricedTokens.toLocaleString(),
    scope: t("llmDataTrust.cost.scopeSession"),
  };
  const cost = {
    value:
      kind === "partial"
        ? t("llmDataTrust.cost.atLeast", { cost: usd(d.cost) })
        : kind === "unknown"
          ? t("llmDataTrust.cost.unknown")
          : usd(d.cost),
    unit: "",
  };
  const tokens = { value: formatTokens(d.tokens), unit: "" };
  const turnWord = t("traces.sessionDetail.turnLabel");
  const loaded = traces.value.length;
  const partial = loaded < d.turns;

  return [
    {
      key: "turns",
      icon: "forum",
      label: t("traces.sessionDetail.kpi.turns"),
      value: String(d.turns),
      unit: "",
      // With older turns unloaded, every tile covers only the loaded turns.
      subLead: partial
        ? t("traces.sessionDetail.kpiSub.turnsLoaded", {
            loaded,
            duration: `${dur.value}${dur.unit}`,
          })
        : t("traces.sessionDetail.kpiSub.turns", {
            duration: `${dur.value}${dur.unit}`,
          }),
      subTurns: [],
      subTail: "",
    },
    {
      key: "errors",
      icon: "error",
      label: t("traces.sessionDetail.kpi.errors"),
      value: String(s.errRate),
      unit: "%",
      // Red only when the majority of turns failed (> 50% error rate); below
      // that the tile stays neutral so the colour means "this session broke".
      variant: s.errRate > 50 ? "danger" : undefined,
      // Errors are counted over the loaded turns only.
      subLead: !s.errors
        ? partial
          ? t("traces.sessionDetail.kpiSub.errorsNoneLoaded", { total: loaded }, loaded)
          : t("traces.sessionDetail.kpiSub.errorsNone", { total: loaded }, loaded)
        : s.errors > 3
          ? partial
            ? t("traces.sessionDetail.kpiSub.errorsLeadManyLoaded", {
                errors: s.errors,
                total: loaded,
              })
            : t("traces.sessionDetail.kpiSub.errorsLeadMany", {
                errors: s.errors,
                total: loaded,
              })
          : partial
            ? t("traces.sessionDetail.kpiSub.errorsLeadLoaded", {
                errors: s.errors,
                total: loaded,
              })
            : t("traces.sessionDetail.kpiSub.errorsLead", {
                errors: s.errors,
                total: loaded,
              }),
      subTurns: s.errors > 3 ? [] : s.errorTurnNums.map((n) => ({ n, label: raw(String(n)) })),
      filterErrors: s.errors > 3,
      subTail: "",
    },
    {
      key: "latency",
      icon: "schedule",
      label: t("traces.sessionDetail.kpi.duration"),
      // The session's own wall-clock span; per-turn latency goes in the sub-line.
      value: dur.value,
      unit: dur.unit,
      // Latency is never colour-flagged — "good" latency is too workload-
      // specific to threshold reliably, so the tile stays neutral.
      subLead: t("traces.sessionDetail.kpiSub.latencyLead", {
        avg: formatDuration(s.avgLat),
        slowest: formatDuration(s.slowestLat),
      }),
      subTurns: [{ n: s.slowestTurn, label: raw(`${turnWord} ${s.slowestTurn}`) }],
      subTail: "",
    },
    {
      key: "cost",
      icon: "payments",
      label: t("traces.sessionDetail.kpi.cost"),
      value: noUsage ? NO_VALUE : cost.value,
      unit: cost.unit,
      subLead: noUsage
        ? ""
        : kind === "exact"
          ? t("traces.sessionDetail.kpiSub.costLead", { peak: usd(s.maxCost) })
          : kind === "partial"
            ? t("llmDataTrust.cost.partialTooltip", unpricedParams)
            : t("llmDataTrust.cost.unknownTooltip", unpricedParams),
      // An unknown cost has no peak turn; a partial one names it only when that
      // turn carries a priced cost.
      subTurns:
        noUsage || kind === "unknown" || (kind === "partial" && !s.peakTurnPriced)
          ? []
          : [{ n: s.peakTurn, label: raw(`${turnWord} ${s.peakTurn}`) }],
      subTail: "",
    },
    {
      key: "tokens",
      icon: "tag",
      label: t("traces.sessionDetail.kpi.tokens"),
      value: noUsage ? NO_VALUE : tokens.value,
      unit: noUsage ? "" : tokens.unit,
      subLead: noUsage ? "" : t("traces.sessionDetail.kpiSub.tokens", { ratio: s.cacheRatio }),
      subTurns: [],
      subTail: "",
    },
    {
      key: "cacheImpact",
      icon: "bolt",
      label: t("traces.sessionDetail.kpi.cacheImpact"),
      value: noUsage ? NO_VALUE : String(s.cacheRatio),
      unit: noUsage ? "" : "%",
      estimate: !noUsage,
      tooltipRows: [
        {
          label: t("traces.sessionDetail.kpiSub.actualCost"),
          value: usd(d.cost),
        },
        {
          label: t("traces.sessionDetail.kpiSub.estimatedWithoutCache"),
          value: usd(d.estimatedCostWithoutCache),
        },
        {
          label: t("traces.sessionDetail.kpiSub.grossCacheReadSavings"),
          value: usd(d.cacheReadSavings),
        },
        {
          label: t("traces.sessionDetail.kpiSub.cacheCreationCost"),
          value: usd(d.cacheCreationInputCost),
        },
        {
          label: t("traces.sessionDetail.kpiSub.netCacheImpact"),
          value: signedUsd(s.cacheImpact),
        },
      ],
      subLead: noUsage
        ? ""
        : t("traces.sessionDetail.kpiSub.cacheImpact", {
            impact: signedUsd(s.cacheImpact),
            tokens: formatTokens(s.cachedTokens),
          }),
      subTurns: [],
      subTail:
        !noUsage && cacheCalls.value.calls
          ? t("traces.sessionDetail.kpiSub.cacheHits", cacheCalls.value)
          : "",
    },
  ];
});

// Session-wide lightweight cache metadata keeps KPIs stable regardless of which turns are expanded.
const sessionCacheByTrace = shallowRef<Map<string, Record<string, unknown>[]>>(new Map());
const sessionCacheMetaLoaded = ref(false);
const sessionCacheMetaFailed = ref(false);
let loadedCacheColsKey = "";
let cacheMetaGen = 0;

async function loadSessionCacheMetadata(targetTraces: SessionTraceRow[], merge: boolean) {
  const cols = sessionCacheColumns();
  const colsKey = cols.join(",");
  if (!cols.length || !targetTraces.length) {
    if (!merge) {
      sessionCacheByTrace.value = new Map();
      sessionCacheMetaLoaded.value = !cols.length;
      sessionCacheMetaFailed.value = false;
      loadedCacheColsKey = colsKey;
    }
    return;
  }
  // If older turns introduced a previously absent cache column, re-query all loaded turns with the full column set.
  const isFullRequery = !merge || colsKey !== loadedCacheColsKey;
  const effectiveTargets = isFullRequery ? traces.value : targetTraces;
  if (isFullRequery) {
    cacheMetaGen++;
    sessionCacheMetaFailed.value = false;
  }
  loadedCacheColsKey = colsKey;
  const gen = cacheMetaGen;
  try {
    const rows = await fetchSessionCacheMetadata(
      streamName.value,
      effectiveTargets,
      sessionEvaluationRange.value.startTime,
      sessionEvaluationRange.value.endTime,
      cols,
    );
    if (gen !== cacheMetaGen || unmounted) return;
    const grouped = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const tid = String(row.trace_id || "");
      if (!tid) continue;
      const list = grouped.get(tid);
      if (list) list.push(row);
      else grouped.set(tid, [row]);
    }
    const next = new Map(sessionCacheByTrace.value);
    for (const tr of effectiveTargets) {
      const list = grouped.get(tr.traceId);
      if (list?.length) next.set(tr.traceId, list);
      else next.delete(tr.traceId);
    }
    sessionCacheByTrace.value = next;
    sessionCacheMetaLoaded.value = !sessionCacheMetaFailed.value;
  } catch (e: unknown) {
    if (gen !== cacheMetaGen || unmounted || isCancelledRequest(e)) return;
    sessionCacheMetaFailed.value = true;
    sessionCacheMetaLoaded.value = false;
    console.error("Session cache metadata fetch error:", e);
  }
}

const sessionCacheSpans = computed(() =>
  [...sessionCacheByTrace.value.values()]
    .flat()
    .sort((a, b) => (Number(a.start_time) || 0) - (Number(b.start_time) || 0)),
);

const cacheSourceSpans = computed(() => {
  if (sessionCacheMetaLoaded.value) return sessionCacheSpans.value;
  if (viewMode.value === "pretty") {
    return sessionSpans.value.filter((s) => classify(s) === "llm_turn");
  }
  return [];
});

// Classified across session-wide spans so an earlier turn's cache use classifies later misses accurately.
const cacheUses = computed(() => classifyCacheUse(cacheSourceSpans.value));
// Counts the calls across the loaded session; empty until metadata arrives or when the session never caches.
const cacheCalls = computed(() => {
  const uses = [...cacheUses.value.values()];
  return { calls: uses.length, hits: uses.filter((u) => u.state === "hit").length };
});
// A collapsed row sums its turn's calls, as the Pretty view's condensed turn does.
const cacheByTrace = computed<Record<string, TurnCacheUse>>(() => {
  const out: Record<string, TurnCacheUse> = {};
  for (const s of cacheSourceSpans.value) {
    const use = cacheUses.value.get(String(s.span_id));
    if (use) out[String(s.trace_id)] = addCacheUse(out[String(s.trace_id)], use);
  }
  return out;
});

// ── Conversation: filters, sort, expand. All client-side over `traces`. ──
const searchText = ref("");
const statusFilter = ref<"all" | "ok" | "error">("all");
const modelFilter = ref<string>("all");

// Sort state is shared between the toolbar Sort dropdown and the clickable
// column headers (OTable-style). `sortKey` = which metric; `sortDir` = order.
type SortKey = "turn" | "latency" | "cost" | "tokens";
const sortKey = ref<SortKey>("turn");
const sortDir = ref<"asc" | "desc">("asc");

// The metric columns that have a sortable header (latency / cost / tokens).
const sortableColumns: { key: Extract<SortKey, "latency" | "cost" | "tokens">; label: string }[] = [
  { key: "latency", label: "traces.sessionDetail.kpi.duration" },
  { key: "cost", label: "traces.sessionDetail.kpi.cost" },
  { key: "tokens", label: "traces.sessionDetail.kpi.tokens" },
];

// Header click: cycle this column none → desc → asc → none (back to turn order).
function toggleSort(key: SortKey) {
  if (sortKey.value !== key) {
    sortKey.value = key;
    sortDir.value = "desc";
  } else if (sortDir.value === "desc") {
    sortDir.value = "asc";
  } else {
    sortKey.value = "turn";
    sortDir.value = "asc";
  }
}
// Which arrow a given column shows.
function sortIcon(key: SortKey): "asc" | "desc" | "none" {
  return sortKey.value === key ? sortDir.value : "none";
}
function sortIconName(key: SortKey): string {
  const s = sortIcon(key);
  return s === "asc" ? "arrow-upward" : s === "desc" ? "arrow-downward" : "unfold-more";
}

const statusOptions = computed(() => [
  { label: t("traces.sessionDetail.filters.all"), value: "all" },
  { label: t("traces.sessionDetail.statusOk"), value: "ok" },
  { label: t("traces.sessionDetail.statusError"), value: "error" },
]);
const modelOptions = computed(() => {
  const models = new Set<string>();
  traces.value.forEach((tr) => tr.models.forEach((m) => models.add(m)));
  return [
    { label: t("traces.sessionDetail.filters.all"), value: "all" },
    ...Array.from(models).map((m) => ({ label: raw(m), value: m })),
  ];
});

const expandedTurns = reactive<Record<string, boolean>>({});
const loadedTurnDetails = shallowRef<Record<string, TurnDetail>>({});
const loadingTurns = ref<Set<string>>(new Set());

// Server-side message search matches unopened turns without coupling filtering to expanded state.
const searchMatchedTraceIds = shallowRef<Set<string> | null>(null);
let searchGen = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchController: AbortController | null = null;

function cancelMessageSearch() {
  searchGen++;
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  searchController?.abort();
  searchController = null;
}

watch(
  [searchText, traces],
  ([rawQuery, currentTraces]) => {
    cancelMessageSearch();
    searchMatchedTraceIds.value = null;
    const q = rawQuery.trim();
    if (!q || !currentTraces.length || !streamName.value) {
      return;
    }
    const qLower = q.toLowerCase();
    const pendingTurns = currentTraces.filter((tr) => {
      const hay = [tr.traceId, tr.model || "", tr.turnUserMessage || ""].join(" ").toLowerCase();
      return !hay.includes(qLower);
    });
    if (!pendingTurns.length) {
      searchMatchedTraceIds.value = new Set();
      return;
    }
    const gen = ++searchGen;
    searchTimer = setTimeout(async () => {
      searchTimer = null;
      const controller = new AbortController();
      searchController = controller;
      try {
        const ids = await fetchMatchingTurnIds(
          streamName.value,
          pendingTurns,
          q,
          sessionEvaluationRange.value.startTime,
          sessionEvaluationRange.value.endTime,
          controller.signal,
        );
        if (gen !== searchGen || unmounted) return;
        searchMatchedTraceIds.value = new Set(ids);
      } catch (e: unknown) {
        if (gen !== searchGen || isCancelledRequest(e)) return;
        searchMatchedTraceIds.value = null;
        console.error("Session message search error:", e);
      }
    }, 200);
  },
  { flush: "post" },
);

const rawTurnDetails = computed<Record<string, TurnDetail>>(() => {
  const out: Record<string, TurnDetail> = { ...loadedTurnDetails.value };
  const missingByTrace: Record<string, Record<string, unknown>[]> = {};
  for (const s of sessionSpans.value) {
    const tid = String(s.trace_id || "");
    if (!tid || tid in out) continue;
    (missingByTrace[tid] ||= []).push(s);
  }
  for (const tid of Object.keys(missingByTrace))
    out[tid] = buildTurnDetail(tid, missingByTrace[tid]);
  return out;
});
// The same, with harness text hidden in the user message.
const turnDetailsByTrace = computed<Record<string, TurnDetail & { harnessHidden?: number }>>(() => {
  const out: Record<string, TurnDetail & { harnessHidden?: number }> = {};
  for (const [tid, detail] of Object.entries(rawTurnDetails.value)) {
    const stripped = hiddenHarness(tid, detail.userMessage?.content);
    out[tid] =
      stripped && detail.userMessage
        ? {
            ...detail,
            userMessage: { ...detail.userMessage, content: harnessLabel(stripped) },
            harnessHidden: stripped.hidden,
          }
        : detail;
  }
  return out;
});

const filteredTraces = computed(() => {
  const q = searchText.value.trim().toLowerCase();
  let rows = traces.value.filter((tr) => {
    if (statusFilter.value !== "all" && tr.status !== statusFilter.value) return false;
    if (modelFilter.value !== "all" && !tr.models.includes(modelFilter.value)) return false;
    if (q) {
      const hay = [tr.traceId, tr.model || "", tr.turnUserMessage || ""].join(" ").toLowerCase();
      if (!hay.includes(q) && !searchMatchedTraceIds.value?.has(tr.traceId)) {
        return false;
      }
    }
    return true;
  });
  const dir = sortDir.value === "asc" ? 1 : -1;
  if (sortKey.value === "latency")
    rows = [...rows].sort((a, b) => (a.durationNanos - b.durationNanos) * dir);
  else if (sortKey.value === "cost") rows = [...rows].sort((a, b) => (a.cost - b.cost) * dir);
  else if (sortKey.value === "tokens") rows = [...rows].sort((a, b) => (a.tokens - b.tokens) * dir);
  else if (sortKey.value === "turn" && dir === -1)
    // "turn" asc is the natural (chronological) order; desc reverses it.
    rows = [...rows].reverse();
  return rows;
});

function isExpanded(traceId: string): boolean {
  return !!expandedTurns[traceId];
}
function isTurnLoading(traceId: string): boolean {
  return loadingTurns.value.has(traceId) || sessionSpansLoading.value;
}
function turnDetail(traceId: string): (TurnDetail & { harnessHidden?: number }) | undefined {
  return turnDetailsByTrace.value[traceId];
}

const virtualizeTurns = computed(
  () => viewMode.value === "collapsed" && filteredTraces.value.length > VIRTUALIZE_TURNS_THRESHOLD,
);
const virtualTurnItemsSource = computed(() => (virtualizeTurns.value ? filteredTraces.value : []));
const dynamicTurnRowHeight = ref(true);
const {
  virtualItems: virtualTurnItems,
  totalSize: virtualTurnsTotalSize,
  scrollMargin: virtualTurnsScrollMargin,
  updateScrollMargin: updateTurnScrollMargin,
  scrollToIndex: scrollTurnToIndex,
  measureElement: measureTurnElement,
} = useVirtualScroll({
  items: virtualTurnItemsSource,
  parentRef: turnListParentRef,
  scrollTarget: pageScrollRef,
  estimateSize: 68,
  overscan: 8,
  dynamicRowHeight: dynamicTurnRowHeight,
  preserveScrollOffsetOnRowResize: true,
  getItemKey: (index) => virtualTurnItemsSource.value[index]?.traceId ?? index,
});

// Forward null on unmount so TanStack purges disconnected elements from its ResizeObserver cache.
function measureTurnRow(node: Element | ComponentPublicInstance | null) {
  measureTurnElement(node instanceof Element ? node : null);
}

const visibleTurnRows = computed(() => {
  if (!virtualizeTurns.value) {
    return filteredTraces.value.map((trace, index) => ({
      trace,
      index,
      start: null as number | null,
    }));
  }
  const items = virtualTurnItems.value;
  // Zero-height headless containers (jsdom) yield no virtual items before layout; render a bounded slice.
  if (!items.length && filteredTraces.value.length) {
    return filteredTraces.value.slice(0, 16).map((trace, index) => ({
      trace,
      index,
      start: index * 68,
    }));
  }
  return items
    .map((item) => ({
      trace: filteredTraces.value[item.index],
      index: item.index,
      start: item.start - virtualTurnsScrollMargin.value,
    }))
    .filter((row): row is { trace: SessionTraceRow; index: number; start: number } =>
      Boolean(row.trace),
    );
});

// Includes calls an LLM output requested that no execute_tool span carries, as the Pretty view does.
const toolCallsByTrace = computed<Record<string, any[]>>(() => {
  const toolSpans: Record<string, any[]> = {};
  const llmSpans: Record<string, any[]> = {};
  for (const s of sessionSpans.value) {
    const tid = String(s.trace_id || "");
    if (!tid) continue;
    if (String(s.gen_ai_operation_name || "").toLowerCase() === "execute_tool")
      (toolSpans[tid] ||= []).push(s);
    else if (classify(s) === "llm_turn") (llmSpans[tid] ||= []).push(s);
  }
  const out: Record<string, any[]> = {};
  for (const tid of new Set([...Object.keys(toolSpans), ...Object.keys(llmSpans)])) {
    const spans = toolSpans[tid] || [];
    const calls = [...spans, ...payloadOnlyToolCalls(tid, llmSpans[tid] || [], spans)];
    if (!calls.length) continue;
    out[tid] = calls.sort((a, b) => (Number(a.start_time) || 0) - (Number(b.start_time) || 0));
  }
  return out;
});
// Same rule as the Pretty view: calls no execute_tool span carries by `gen_ai_tool_call_id`.
function payloadOnlyToolCalls(traceId: string, llmSpans: any[], toolSpans: any[]): any[] {
  const ids = new Set(toolSpans.map((t) => String(t.gen_ai_tool_call_id ?? "")).filter(Boolean));
  // Spans without call ids cannot be matched to calls: trust the spans.
  if (toolSpans.length && !ids.size) return [];
  const out: any[] = [];
  for (const span of llmSpans) {
    toolCallParts(getOutputRaw(span)).forEach((c, i) => {
      // An id-less call can't be told apart from the tool spans.
      if (!c.name || ids.has(c.id) || (!c.id && toolSpans.length)) return;
      if (c.id) ids.add(c.id);
      out.push({
        trace_id: traceId,
        span_id: `tool-call:${span.span_id}:${c.id || i}`,
        gen_ai_tool_name: c.name,
        gen_ai_tool_call_id: c.id,
        gen_ai_tool_call_arguments: c.arguments,
        start_time: span.end_time,
        synthetic: true,
      });
    });
  }
  return out;
}
function toolCallsForTurn(traceId: string): any[] {
  return toolCallsByTrace.value[traceId] || [];
}

function toggleTurn(traceId: string) {
  expandedTurns[traceId] = !expandedTurns[traceId];
  if (expandedTurns[traceId]) {
    const trace = traces.value.find((tr) => tr.traceId === traceId);
    if (trace) void loadTurnSpans(trace);
  }
}

// ── Harness patterns: strip agent-injected prompt wrappers ──
const harnessRules = ref<HarnessPatternRule[]>([]);
const revealedHarness = ref<Set<string>>(new Set());
// Must pick the agent the same way the Sessions list does, so patterns match.
const sessionAgent = computed(
  () =>
    (
      traces.value.find((tr) => tr.agentName && tr.turnUserMessage) ??
      traces.value.find((tr) => tr.agentName)
    )?.agentName ?? null,
);
function revealHarness(traceId: string) {
  revealedHarness.value = new Set(revealedHarness.value).add(traceId);
}
// Until server results arrive, or if the request fails, turns show everything.
const harnessPatterns = computed(() => patternsForAgent(harnessRules.value, sessionAgent.value));
const harnessStripped = ref<Map<string, HarnessStripped>>(new Map());
const harnessRequested = new Set<string>();
let harnessPatternsKey = "";
const harnessTexts = computed(() => {
  const texts = new Set<string>();
  for (const tr of traces.value) if (tr.turnUserMessage) texts.add(tr.turnUserMessage);
  for (const d of Object.values(rawTurnDetails.value))
    if (d.userMessage?.content) texts.add(d.userMessage.content);
  return [...texts];
});
watch([harnessPatterns, harnessTexts], async ([patterns, texts]) => {
  const key = JSON.stringify(patterns);
  if (key !== harnessPatternsKey) {
    harnessPatternsKey = key;
    harnessStripped.value = new Map();
    harnessRequested.clear();
  }
  if (!patterns.length) return;
  const missing = texts.filter((text) => !harnessRequested.has(text));
  if (!missing.length) return;
  missing.forEach((text) => harnessRequested.add(text));
  try {
    const results = await genAiAgentMappingService.stripHarness(
      store.state.selectedOrganization?.identifier ?? "",
      patterns,
      missing,
    );
    if (unmounted || key !== harnessPatternsKey) return;
    const next = new Map(harnessStripped.value);
    missing.forEach((text, i) => next.set(text, results[i]));
    harnessStripped.value = next;
  } catch {
    // Turns keep their full text.
  }
});
// What the server hid in a turn's message, unless nothing was hidden or the turn shows it all.
function hiddenHarness(traceId: string, text: string | undefined) {
  if (!text || revealedHarness.value.has(traceId)) return null;
  const stripped = harnessStripped.value.get(text);
  return stripped?.hidden ? stripped : null;
}
function harnessLabel(stripped: HarnessStripped) {
  return stripped.text
    ? raw(stripped.text)
    : t("readableSessions.onlyHarness", { tag: `<${stripped.only}>` });
}
function turnPreviewText(tr: SessionTraceRow | undefined) {
  const stripped = tr && hiddenHarness(tr.traceId, tr.turnUserMessage);
  return stripped ? harnessLabel(stripped) : undefined;
}
// The turn row's title, with harness text hidden like the turn body.
function turnTitle(tr: SessionTraceRow) {
  return turnPreviewText(tr) ?? raw(tr.turnUserMessage || "—");
}
// Enterprise only; elsewhere the request fails and previews stay as they are.
genAiAgentMappingService
  .get(store.state.selectedOrganization?.identifier ?? "")
  .then((c) => {
    if (!unmounted) harnessRules.value = c.harness_patterns;
  })
  .catch(() => {});
// A counter, not a flag: the first page and an older page can load at once.
const spanLoads = ref(0);
// Bumped by Cancel: a cancelled span stream never settles, so its load must not count down later.
let spanGen = 0;
const sessionSpansLoading = computed(() => spanLoads.value > 0);
// Turns whose spans are in `sessionSpans` or on their way.
const spansRequested = new Set<string>();
// Retained from before a refresh solely so a partial failure does not blank a visible turn.
const staleSpanTraceIds = new Set<string>();
const spansFailed = ref<Set<string>>(new Set());

// Swaps in the fetched turns' spans so a refreshed turn neither keeps stale rows nor duplicates them.
function mergeTurnSpans(replaced: Set<string>, rows: Record<string, unknown>[]) {
  for (const tid of replaced) staleSpanTraceIds.delete(tid);
  sessionSpans.value = [
    ...sessionSpans.value.filter((span) => !replaced.has(String(span.trace_id))),
    ...rows,
  ].sort((a, b) => (Number(a.start_time) || 0) - (Number(b.start_time) || 0));
}

function sessionCacheColumns(): string[] {
  // A non-zero session total proves the stream has that column; selecting a missing one fails.
  return [
    detail.value?.cacheReadInputTokens && "gen_ai_usage_cache_read_input_tokens",
    detail.value?.cacheCreationInputTokens && "gen_ai_usage_cache_creation_input_tokens",
  ].filter((c): c is string => !!c);
}

async function loadTurnSpans(trace: SessionTraceRow, opts: { bypassCache?: boolean } = {}) {
  const { traceId } = trace;
  if (!opts.bypassCache && spansRequested.has(traceId)) return;
  spansRequested.add(traceId);
  if (spansFailed.value.has(traceId)) {
    const nextFailed = new Set(spansFailed.value);
    nextFailed.delete(traceId);
    spansFailed.value = nextFailed;
  }
  const gen = spanGen;
  const nextLoading = new Set(loadingTurns.value);
  nextLoading.add(traceId);
  loadingTurns.value = nextLoading;
  try {
    const result = await fetchTurnDetail(
      streamName.value,
      traceId,
      sessionEvaluationRange.value.startTime,
      sessionEvaluationRange.value.endTime,
      {
        cacheColumns: sessionCacheColumns(),
        limit: Math.max(50, trace.spanCount || 0),
        bypassCache: opts.bypassCache,
      },
    );
    if (gen !== spanGen) return;
    if (Array.isArray(result.spans)) {
      mergeTurnSpans(new Set([traceId]), result.spans);
      if (result.spans.length > 0) {
        loadedTurnDetails.value = { ...loadedTurnDetails.value, [traceId]: result };
      } else if (traceId in loadedTurnDetails.value) {
        const nextDetails = { ...loadedTurnDetails.value };
        delete nextDetails[traceId];
        loadedTurnDetails.value = nextDetails;
      }
    } else if (
      result.userMessage ||
      result.assistantMessage ||
      result.llmCalls ||
      result.toolCalls
    ) {
      loadedTurnDetails.value = { ...loadedTurnDetails.value, [traceId]: result };
    }
  } catch (e: unknown) {
    if (gen !== spanGen || isCancelledRequest(e)) return;
    console.error("Turn detail fetch error:", e);
    spansRequested.delete(traceId);
    spansFailed.value = new Set([...spansFailed.value, traceId]);
  } finally {
    if (gen === spanGen) {
      const done = new Set(loadingTurns.value);
      done.delete(traceId);
      loadingTurns.value = done;
    }
  }
}

// Per-trace tool hotspot rows so initial load and Load Older Turns merge independently without racing.
const toolHotspotsByTrace = shallowRef<Map<string, ToolHotspotAggregateRow[]>>(new Map());
const toolHotspotsActiveLoads = ref(0);
const toolHotspotsLoading = computed(() => toolHotspotsActiveLoads.value > 0);
const toolHotspotFailedIds = ref<Set<string>>(new Set());
// Scoped to refresh and cancel only so concurrent older-turn batches never discard the initial page.
let toolHotspotsGen = 0;

function mergeToolHotspotRows(
  coveredTraceIds: string[],
  rows: ToolHotspotAggregateRow[],
  failedTraceIds: string[] = [],
) {
  const failedSet = new Set(failedTraceIds);
  const grouped = new Map<string, ToolHotspotAggregateRow[]>();
  for (const row of rows) {
    if (!row.traceId || failedSet.has(row.traceId)) continue;
    const list = grouped.get(row.traceId);
    if (list) list.push(row);
    else grouped.set(row.traceId, [row]);
  }
  const next = new Map(toolHotspotsByTrace.value);
  const nextFailed = new Set(toolHotspotFailedIds.value);
  for (const tid of coveredTraceIds) {
    if (failedSet.has(tid)) {
      nextFailed.add(tid);
    } else {
      nextFailed.delete(tid);
      const list = grouped.get(tid);
      if (list?.length) next.set(tid, list);
      else next.delete(tid);
    }
  }
  toolHotspotsByTrace.value = next;
  toolHotspotFailedIds.value = nextFailed;
}

async function loadToolHotspots(targetTraces?: SessionTraceRow[], merge = false) {
  if (!fetchToolHotspots) return;
  const targets = (targetTraces ?? traces.value).filter((tr) => Boolean(tr.traceId));
  if (!targets.length) {
    if (!merge) {
      toolHotspotsByTrace.value = new Map();
      toolHotspotFailedIds.value = new Set();
    }
    return;
  }
  const gen = toolHotspotsGen;
  toolHotspotsActiveLoads.value++;
  if (!merge) toolHotspotFailedIds.value = new Set();
  const targetIds = targets.map((tr) => tr.traceId);
  try {
    const rows = await fetchToolHotspots(
      streamName.value,
      targets,
      sessionEvaluationRange.value.startTime,
      sessionEvaluationRange.value.endTime,
    );
    if (gen !== toolHotspotsGen) return;
    mergeToolHotspotRows(targetIds, rows);
  } catch (e: unknown) {
    if (gen !== toolHotspotsGen || isCancelledRequest(e)) return;
    console.error("Tool hotspots aggregate error:", e);
    if (e instanceof PartialToolHotspotsError) {
      mergeToolHotspotRows(targetIds, e.rows, e.failedTraceIds);
    } else {
      toolHotspotFailedIds.value = new Set([...toolHotspotFailedIds.value, ...targetIds]);
    }
  } finally {
    if (gen === toolHotspotsGen) {
      toolHotspotsActiveLoads.value = Math.max(0, toolHotspotsActiveLoads.value - 1);
    }
  }
}

function retryToolHotspots() {
  if (toolHotspotFailedIds.value.size) {
    const failedTargets = traces.value.filter((tr) => toolHotspotFailedIds.value.has(tr.traceId));
    if (failedTargets.length) void loadToolHotspots(failedTargets, true);
  }
  if (spansFailed.value.size) {
    if (viewMode.value === "pretty") {
      void loadSessionSpans();
    } else {
      for (const tid of [...spansFailed.value]) {
        const tr = traces.value.find((row) => row.traceId === tid);
        if (tr) void loadTurnSpans(tr, { bypassCache: true });
      }
    }
  }
}

const toolHotspotsFailedCount = computed(
  () => new Set([...toolHotspotFailedIds.value, ...spansFailed.value]).size,
);

async function loadSessionSpans() {
  const pending = traces.value.filter((tr) => !spansRequested.has(tr.traceId));
  if (!pending.length) return;
  for (const tr of pending) spansRequested.add(tr.traceId);
  if (pending.some((tr) => spansFailed.value.has(tr.traceId))) {
    const failed = new Set(spansFailed.value);
    for (const tr of pending) failed.delete(tr.traceId);
    spansFailed.value = failed;
  }
  const gen = spanGen;
  spanLoads.value++;
  try {
    const rows = await fetchSessionSpans(
      streamName.value,
      pending,
      sessionEvaluationRange.value.startTime,
      sessionEvaluationRange.value.endTime,
      sessionCacheColumns(),
    );
    if (gen !== spanGen) return;
    const replacedIds = new Set(pending.map((tr) => tr.traceId));
    mergeTurnSpans(replacedIds, rows);
    if (Object.keys(loadedTurnDetails.value).some((tid) => replacedIds.has(tid))) {
      const next = { ...loadedTurnDetails.value };
      for (const tid of replacedIds) delete next[tid];
      loadedTurnDetails.value = next;
    }
  } catch (e: any) {
    if (gen !== spanGen) return;
    console.error("Session spans fetch error:", e?.raw ?? e);
    const partial = e instanceof PartialSpansError ? e : null;
    if (partial) {
      const failedIds = new Set(partial.failedTraceIds);
      // A failed turn keeps its earlier spans rather than blanking.
      const fetched = pending.map((tr) => tr.traceId).filter((id) => !failedIds.has(id));
      mergeTurnSpans(new Set(fetched), partial.rows);
    }
    const failed = partial?.failedTraceIds ?? pending.map((tr) => tr.traceId);
    // Retry, the next expand or a view switch tries these turns again.
    for (const id of failed) spansRequested.delete(id);
    spansFailed.value = new Set([...spansFailed.value, ...failed]);
  } finally {
    if (gen === spanGen) spanLoads.value--;
  }
}

// The details API pages newest first, so the next page goes before the loaded turns.
const hasOlderTurns = ref(false);
const loadingOlderTurns = ref(false);
async function loadOlderTurns() {
  // A page built on turns a running refresh is about to replace would overwrite it.
  if (loadingOlderTurns.value || refreshing.value) return;
  const gen = loadGen;
  loadingOlderTurns.value = true;
  try {
    const result = await fetchSession(
      streamName.value,
      sessionId.value,
      startTime.value,
      endTime.value,
      traces.value,
    );
    if (gen !== loadGen) return;
    const previousIds = new Set(traces.value.map((tr) => tr.traceId));
    detail.value = result.detail;
    traces.value = result.traces;
    hasOlderTurns.value = result.hasOlder;
    const added = result.traces.filter((tr) => !previousIds.has(tr.traceId));
    if (added.length) {
      void loadToolHotspots(added, true);
      void loadSessionCacheMetadata(added, true);
    }
    if (viewMode.value === "pretty") void loadSessionSpans();
  } catch (e: any) {
    if (gen !== loadGen || isCancelledRequest(e)) return;
    console.error("Older session turns fetch error:", e?.message, e?.raw ?? e);
    toast({ variant: "error", message: t("traces.sessionDetail.loadOlderTurnsFailed") });
  } finally {
    if (gen === loadGen) loadingOlderTurns.value = false;
  }
}

function setViewMode(mode: unknown) {
  if (mode !== "collapsed" && mode !== "pretty") return;
  viewMode.value = mode;
  if (mode === "pretty") loadSessionSpans();
}

// ThreadView emits the clicked span — open its trace in the trace explorer.
function onSpanSelected(spanId: string) {
  const span = sessionSpans.value.find((s) => s.span_id === spanId);
  if (span?.trace_id) openTrace(String(span.trace_id));
}

// ── Right-rail hotspots ────────────────────────────────────────────────────
// Slowest turns + cost hotspots come from `traces`. Tool hotspots come from the
// session spans (ranked by total duration + calls — tool spans carry no cost,
// pending a backend per-tool attribution).
const MAX_HOTSPOTS = 10;
const hotspotsShown = reactive({ cost: MAX_HOTSPOTS, latency: MAX_HOTSPOTS });
function revealHotspots(event: Event, rail: keyof typeof hotspotsShown) {
  const el = event.currentTarget;
  const total = rail === "cost" ? costsRanked.value.length : slowestRanked.value.length;
  if (hotspotsShown[rail] >= total) return;
  if (el instanceof HTMLElement && el.scrollTop + el.clientHeight * 1.5 >= el.scrollHeight) {
    hotspotsShown[rail] += MAX_HOTSPOTS;
  }
}

const slowestRanked = computed(() =>
  traces.value
    .map((t, i) => ({ n: turnNumber(i), lat: t.durationNanos, status: t.status }))
    .sort((a, b) => b.lat - a.lat),
);
// Only turns that cost something rank; a session of $0 turns has no hotspot.
const costsRanked = computed(() =>
  traces.value
    .map((t, i) => ({ n: turnNumber(i), cost: t.cost }))
    .filter((row) => row.cost > 0)
    .sort((a, b) => b.cost - a.cost),
);
const slowestTurns = computed(() => slowestRanked.value.slice(0, hotspotsShown.latency));
const costHotspots = computed(() => costsRanked.value.slice(0, hotspotsShown.cost));
interface ToolHotspot {
  name: string;
  /** Summed span duration in nanoseconds, the unit `formatDuration` takes. */
  durationNanos: number;
  calls: number;
  tokens: number;
  topTraceId: string;
  topDur: number;
  /** 1-based turn numbers this tool ran in (unique, sorted) — for the hover. */
  turns: number[];
}
const toolHotspots = computed<ToolHotspot[]>(() => {
  const agg: Record<string, Omit<ToolHotspot, "turns"> & { turnsSet: Set<number> }> = {};
  const addTool = (
    name: string,
    traceId: string,
    calls: number,
    durationNanos: number,
    maxDurNanos: number,
    tokens = 0,
  ) => {
    const a =
      agg[name] ||
      (agg[name] = {
        name,
        durationNanos: 0,
        calls: 0,
        tokens: 0,
        topTraceId: traceId,
        topDur: -1,
        turnsSet: new Set<number>(),
      });
    a.durationNanos += durationNanos;
    a.calls += calls;
    a.tokens += tokens;
    const turnNum = turnNumberOf(traceId);
    if (turnNum > 0) a.turnsSet.add(turnNum);
    if (maxDurNanos > a.topDur) {
      a.topDur = maxDurNanos;
      a.topTraceId = traceId;
    }
  };

  const unnamedLabel = t("traces.threadView.unknown");
  // Prefer loaded spans per trace so expanded traces reflect synthetic calls and never double-count unnamed tools.
  const loadedTraces = new Set(Object.keys(toolCallsByTrace.value));
  for (const [traceId, calls] of Object.entries(toolCallsByTrace.value)) {
    for (const s of calls) {
      const name = String(s.tool_name || s.gen_ai_tool_name || s.operation_name || unnamedLabel);
      const dur = (Number(s.duration) || 0) * 1000;
      const tokens = Number(s.gen_ai_usage_total_tokens) || 0;
      addTool(name, traceId, 1, dur, dur, tokens);
    }
  }
  for (const [traceId, rows] of toolHotspotsByTrace.value.entries()) {
    if (loadedTraces.has(traceId)) continue;
    for (const row of rows) {
      const name = row.toolName || unnamedLabel;
      addTool(name, row.traceId, row.calls, row.totalDurationUs * 1000, row.maxDurationUs * 1000);
    }
  }
  return Object.values(agg)
    .map(({ turnsSet, ...rest }) => ({
      ...rest,
      turns: [...turnsSet].sort((p, q) => p - q),
    }))
    .sort((x, y) => y.calls - x.calls || y.durationNanos - x.durationNanos);
});

const flashTurn = ref<number | null>(null);
async function jumpToTurn(n: number) {
  searchText.value = "";
  statusFilter.value = "all";
  modelFilter.value = "all";
  sortKey.value = "turn";
  sortDir.value = "asc";
  const trace = turnAt(n);
  if (!trace) return;
  if (viewMode.value === "pretty") {
    await nextTick();
    if (!threadViewRef.value?.scrollToTrace(trace.traceId)) {
      document
        .getElementById(`turn-${n}`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    flashTurn.value = n;
    setTimeout(() => {
      if (flashTurn.value === n) flashTurn.value = null;
    }, 1400);
    return;
  }
  expandedTurns[trace.traceId] = true;
  void loadTurnSpans(trace);
  await nextTick();
  if (virtualizeTurns.value) {
    updateTurnScrollMargin();
    const idx = filteredTraces.value.findIndex((tr) => tr.traceId === trace.traceId);
    if (idx >= 0) scrollTurnToIndex(idx, { align: "center" });
  } else {
    document.getElementById(`turn-${n}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  flashTurn.value = n;
  setTimeout(() => {
    if (flashTurn.value === n) flashTurn.value = null;
  }, 1400);
}

// "Filter Errors" (Errors KPI, > 3 errors): narrow the conversation to error
// turns and scroll the list into view instead of listing every error number.
// True once the error filter is applied, so the KPI button flips to "Reset".
const errorsFiltered = computed(() => statusFilter.value === "error");
function filterToErrors() {
  searchText.value = "";
  modelFilter.value = "all";
  sortKey.value = "turn";
  sortDir.value = "asc";
  statusFilter.value = "error";
  nextTick(() => {
    document
      .querySelector('[data-test="session-conversation-panel"]')
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
}

// "Reset Filters" (shown in place of "Filter Errors" once errors are filtered):
// clear the status filter so the full conversation is visible again.
function resetErrorFilter() {
  searchText.value = "";
  statusFilter.value = "all";
  modelFilter.value = "all";
  sortKey.value = "turn";
  sortDir.value = "asc";
}

function openTrace(traceId: string) {
  router.push({
    name: "traceDetails",
    query: {
      stream: streamName.value,
      trace_id: traceId,
      from: sessionEvaluationRange.value.startTime,
      to: sessionEvaluationRange.value.endTime,
      org_identifier: store.state.selectedOrganization?.identifier,
    },
  });
}

function formatTime(nanos: number): string {
  if (!nanos) return "—";
  return timestampToTimezoneDate(
    Math.floor(nanos / 1_000_000),
    store.state.timezone || "UTC",
    "HH:mm:ss",
  );
}

function trunc(s: string | null | undefined, n: number): string {
  if (!s) return "";
  return s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, "")}…` : s;
}

// Per-turn bar denominators (max across turns) for the latency/cost mini-bars.
const maxTurnCost = computed(() => sessionStats.value?.maxCost ?? 0);
const maxTurnLat = computed(() => sessionStats.value?.slowestLat ?? 0);
const maxTurnTokens = computed(() => traces.value.reduce((m, tr) => Math.max(m, tr.tokens), 0));
function ratio(v: number, max: number): number {
  return max > 0 ? Math.min(1, v / max) : 0;
}

// Collapsed-row secondary line: the assistant reply once the turn is loaded,
// otherwise the error label / model / a hint to expand.
function secondaryLine(trace: SessionTraceRow): string {
  const td = turnDetailsByTrace.value[trace.traceId];
  if (td?.assistantMessage?.content) return trunc(td.assistantMessage.content, 90);
  if (trace.status === "error") return t("traces.sessionDetail.statusError");
  return trace.model || t("traces.sessionDetail.expandToView");
}

// Turn-row chrome: status surface tint + a transient ring on jump.
function turnRowClass(trace: SessionTraceRow): string {
  const n = turnNumberOf(trace.traceId);
  // Status is conveyed by a subtle surface tint (red for errors) instead of a
  // coloured left border — keeps the row chrome flat, matching the KPI tiles.
  const surface = trace.status === "error" ? "bg-surface-tint-error" : "bg-surface-base";
  const flash = flashTurn.value === n ? " ring-2 ring-accent" : "";
  return `rounded-default border border-border-default ${surface} overflow-hidden${flash}`;
}

// Bumped by every load and by Cancel, so only the latest load lands.
let loadGen = 0;

async function load() {
  if (
    refreshing.value ||
    loadingOlderTurns.value ||
    sessionSpansLoading.value ||
    toolHotspotsLoading.value ||
    loadingTurns.value.size > 0
  )
    cancel();
  hotspotsShown.cost = MAX_HOTSPOTS;
  hotspotsShown.latency = MAX_HOTSPOTS;
  if (!sessionId.value || !streamName.value) {
    error.value = t("traces.sessionDetails.missingSessionInfo");
    return;
  }
  const gen = ++loadGen;
  loadingOlderTurns.value = false;
  if (!detail.value) loading.value = true;
  refreshing.value = true;
  error.value = null;
  try {
    const result = await fetchSession(
      streamName.value,
      sessionId.value,
      startTime.value,
      endTime.value,
    );
    if (gen !== loadGen) return;
    detail.value = result.detail;
    traces.value = result.traces;
    hasOlderTurns.value = result.hasOlder;
    lastRunAt.value = Date.now();
    spanGen++;
    toolHotspotsGen++;
    cacheMetaGen++;
    cancelMessageSearch();
    spanLoads.value = 0;
    toolHotspotsActiveLoads.value = 0;
    loadingTurns.value = new Set();
    spansRequested.clear();
    spansFailed.value = new Set();
    const currentIds = new Set(result.traces.map((tr) => tr.traceId));
    for (const tid of Object.keys(expandedTurns)) {
      if (!currentIds.has(tid)) delete expandedTurns[tid];
    }
    // Evict removed/collapsed turns' spans; retain only currently displayed turns as stale fallback until refresh lands.
    const keepForFallback = (tid: string) =>
      currentIds.has(tid) && (viewMode.value === "pretty" || Boolean(expandedTurns[tid]));
    staleSpanTraceIds.clear();
    sessionSpans.value = sessionSpans.value.filter((span) => {
      const tid = String(span.trace_id || "");
      if (!keepForFallback(tid)) return false;
      staleSpanTraceIds.add(tid);
      return true;
    });
    loadedTurnDetails.value = {};
    sessionCacheByTrace.value = new Map();
    sessionCacheMetaLoaded.value = false;
    sessionCacheMetaFailed.value = false;
    loadedCacheColsKey = "";
    toolHotspotsByTrace.value = new Map();
    toolHotspotFailedIds.value = new Set();
    searchMatchedTraceIds.value = null;
    clearTurnDetailCache?.();
    void loadToolHotspots(result.traces, false);
    void loadSessionCacheMetadata(result.traces, false);
    if (viewMode.value === "pretty") {
      void loadSessionSpans();
    } else {
      for (const tr of result.traces) {
        if (expandedTurns[tr.traceId]) void loadTurnSpans(tr, { bypassCache: true });
      }
    }
  } catch (e: any) {
    if (gen !== loadGen || isCancelledRequest(e)) return;
    error.value = e?.message || t("traces.sessionDetails.failedToLoadSession");
    // Log both the parsed message and the raw envelope so we can see
    // DataFusion's actual complaint (e.g. unknown column, bad GROUP BY)
    // instead of the generic wrapper.
    console.error("Session details fetch error:", e?.message, e?.raw?.content ?? e?.raw ?? e);
  } finally {
    if (gen === loadGen) {
      loading.value = false;
      refreshing.value = false;
    }
  }
}

// Keeps the session on screen; turns whose spans never arrived load again on the next expand or view switch.
function cancel() {
  loadGen++;
  loadingOlderTurns.value = false;
  spanGen++;
  toolHotspotsGen++;
  cacheMetaGen++;
  cancelMessageSearch();
  cancelAll();
  loading.value = false;
  refreshing.value = false;
  spanLoads.value = 0;
  toolHotspotsActiveLoads.value = 0;
  loadingTurns.value = new Set();
  const loaded = new Set([
    ...sessionSpans.value
      .map((span) => String(span.trace_id))
      .filter((tid) => !staleSpanTraceIds.has(tid)),
    ...Object.keys(loadedTurnDetails.value),
  ]);
  for (const traceId of [...spansRequested]) {
    if (!loaded.has(traceId)) spansRequested.delete(traceId);
  }
}

// Real history back, when there is one, instead of a hand-built push: the
// list's own URL (filters, page, stream/agent mode) round-trips exactly as
// the user left it, whichever of the several pages that open a session
// (AI Sessions, Discovery, Queue Workbench) it actually was. The fallback
// below only fires with no history to pop (direct link / reload), so it only
// needs to be a SANE landing spot, not an exact one.
const { goBack } = useSmartBack(() => {
  // When opened from the AI/LLM Sessions page, return there (stays in
  // the AI menu) instead of dropping into the Traces sessions tab.
  if (route.name === "aiSessionDetails") {
    return {
      name: "aiSessions",
      query: {
        org_identifier: store.state.selectedOrganization?.identifier,
      },
    };
  }
  return {
    name: "traces",
    query: {
      tab: "sessions",
      stream: streamName.value,
      org_identifier: store.state.selectedOrganization?.identifier,
    },
  };
});

function copySessionId() {
  if (!detail.value) return;
  copyText(detail.value.sessionId);
}

function copyText(text: string | null | undefined) {
  if (!text) return;
  copyToClipboard(text, t, { successMessage: t("traces.sessionDetails.copied"), timeout: 1000 });
}

const NO_VALUE = "—";

/** Whether a session or turn recorded any usage; without it cost and tokens read "—", not $0. */
function hasUsage(row: { cost: number; tokens: number }): boolean {
  return row.tokens > 0 || row.cost > 0;
}

function usd(v: number): string {
  return `${t("traces.sessionDetail.currencySymbol")}${formatCost(v)}`;
}

function signedUsd(v: number): string {
  return v < 0 ? `-${usd(Math.abs(v))}` : usd(v);
}

function formatDuration(nanos: number): string {
  if (!nanos) return "—";
  const d = splitDuration(nanos / 1000);
  return `${d.value}${d.unit}`;
}

onMounted(load);
onBeforeUnmount(() => {
  unmounted = true;
  cancel();
});
</script>

<style scoped>
/* keep(generated-content): markdown styling for the assistant message injected
   with v-html. Those nodes carry no scope attribute and no classes of their own,
   so :deep() element selectors are the only expressible form — a Tailwind
   utility cannot reach them. All colours map to --color-* tokens, so this one
   rule set covers light and dark. */
.markdown-body {
  line-height: 1.55;

  :deep(> *:first-child) {
    margin-top: 0;
  }
  :deep(> *:last-child) {
    margin-bottom: 0;
  }
  :deep(p) {
    margin: 0 0 0.5rem;
  }
  :deep(h1),
  :deep(h2),
  :deep(h3),
  :deep(h4) {
    font-weight: 650;
    margin: 0.75rem 0 0.35rem;
    line-height: 1.3;
  }
  :deep(h1) {
    font-size: var(--text-base);
  }
  :deep(h2) {
    font-size: var(--text-base);
  }
  :deep(h3) {
    font-size: var(--text-sm);
  }
  :deep(h4) {
    font-size: var(--text-compact);
  }
  :deep(ul),
  :deep(ol) {
    margin: 0.4rem 0;
    padding-left: 1.25rem;
  }
  :deep(li) {
    margin: 0.15rem 0;
  }
  :deep(a) {
    color: var(--color-text-link);
    text-decoration: none;

    &:hover {
      text-decoration: underline;
    }
  }
  :deep(code) {
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    background: color-mix(in srgb, var(--color-text-heading) 8%, transparent);
    padding: 0.1rem 0.3rem;
    border-radius: 0.1875rem;
  }
  :deep(pre) {
    background: color-mix(in srgb, var(--color-text-heading) 5%, transparent);
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel code block border must not scale with text or it smears at fractional zoom */
    border: 1px solid var(--color-border-default);
    padding: 0.5rem 0.625rem;
    border-radius: var(--radius-default);
    overflow-x: auto;
    margin: 0.5rem 0;
  }
  :deep(pre code) {
    background: transparent;
    padding: 0;
  }
  :deep(blockquote) {
    border-left: 0.1875rem solid var(--color-border-default);
    margin: 0.5rem 0;
    padding-left: 0.75rem;
    color: var(--color-text-secondary);
  }
  :deep(table) {
    border-collapse: collapse;
    width: 100%;
    margin: 0.5rem 0;
    font-size: var(--text-xs);
  }
  :deep(th),
  :deep(td) {
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table cell border must not scale with text or it smears at fractional zoom */
    border: 1px solid var(--color-border-default);
    padding: 0.3rem 0.5rem;
    text-align: left;
  }
  :deep(th) {
    background: color-mix(in srgb, var(--color-text-heading) 6%, transparent);
    font-weight: 600;
  }
  :deep(hr) {
    border: none;
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom */
    border-top: 1px solid var(--color-border-default);
    margin: 0.625rem 0;
  }
}
</style>
