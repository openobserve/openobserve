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
  <div class="trace-details relative flex h-[calc(100vh-2.625rem)] w-full flex-col overflow-hidden">
    <!-- Original View -->
    <div
      class="box-border flex min-h-0 flex-1 flex-col overflow-hidden"
      v-if="
        traceTree.length &&
        effectiveSpanList.length &&
        !(
          searchObj.data.traceDetails.isLoadingTraceDetails ||
          searchObj.data.traceDetails.isLoadingTraceMeta
        )
      "
    >
      <div
        v-if="showHeader"
        class="trace-combined-header-wrapper bg-card-glass-bg shrink-0 py-[0.2rem]"
      >
        <!-- Standalone (routed) header: shared OPageHeader -->
        <OPageHeader
          v-if="mode === 'standalone'"
          title-overflow="visible"
          :wrap-below-xl="hasLLMSpans"
          :back="
            showBackButton
              ? {
                  onClick: handleBackOrClose,
                  dataTest: 'trace-details-back-btn',
                }
              : undefined
          "
          class=""
        >
          <!-- Operation names run long (SQL, URLs); the default header title never shrinks, so it never ellipsises. -->
          <template #title>
            <OTruncatedText data-test="trace-details-operation-name" class="block">
              {{ traceTree[0]?.operationName || t("traces.loadingTrace") }}
            </OTruncatedText>
          </template>

          <template #subtitle>
            <!-- Score chips and labelled actions (LLM traces) or the browser data state take room, so then the ids are shortened. -->
            <!-- The header drops its subtitle on a phone, and with it the only way to the error spans. -->
            <Teleport :to="metaRow || 'body'" :disabled="!metaRow">
              <div
                class="text-2xs text-text-secondary flex items-center space-x-2 whitespace-nowrap"
                :class="[
                  metaRow ? 'flex-wrap gap-y-1' : 'min-w-0 *:shrink-0',
                  { 'overflow-hidden': browserDataInActions && !metaRow && !lgUp },
                ]"
              >
                <span>{{ formatTimestamp(traceStartTime, store.state.timezone) }}</span>
                <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                <span v-if="!shortHeaderIds" class="min-w-0 shrink! truncate">
                  {{ t("traces.traceId") }}:
                  <span data-test="trace-details-trace-id" class="text-text-body font-mono">
                    {{ metaRow ? effectiveTraceId.slice(0, 8) : effectiveTraceId }}
                    <OTooltip :content="raw(effectiveTraceId)" />
                  </span>
                </span>
                <span v-else class="flex min-w-0 shrink! items-center gap-1 overflow-hidden">
                  <span class="shrink-0">{{ t("traces.traceId") }}:</span>
                  <span
                    data-test="trace-details-trace-id"
                    class="text-text-body truncate font-mono"
                  >
                    {{ effectiveTraceId.slice(0, 8) }}
                    <OTooltip :content="raw(effectiveTraceId)" />
                  </span>
                </span>

                <!-- Copy Trace ID Button -->
                <!-- Chip-sized, so the copy icons keep the meta row at its text height. -->
                <OButton
                  data-test="trace-details-copy-trace-id-btn"
                  variant="ghost"
                  size="icon-chip"
                  :aria-label="t('traces.copyTraceId')"
                  @click="copyTraceId"
                >
                  <OIcon name="content-copy" size="xs" />
                  <OTooltip :content="t('traces.copyTraceId')" />
                </OButton>

                <!-- Session ID (LLM traces) -->
                <template v-if="sessionId">
                  <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <span v-if="!shortHeaderIds" class="min-w-0 shrink! truncate">
                    {{ t("traces.traceDetails.sessionId") }}:
                    <span data-test="trace-details-session-id" class="text-text-body font-mono">
                      {{ sessionId }}
                      <OTooltip :content="raw(sessionId)" />
                    </span>
                  </span>
                  <span v-else class="flex min-w-0 shrink! items-center gap-1 overflow-hidden">
                    <span class="shrink-0">{{ t("traces.traceDetails.sessionId") }}:</span>
                    <router-link
                      :to="sessionRoute"
                      class="text-text-body hover:text-theme-accent truncate font-mono transition-colors"
                      data-test="trace-details-view-session"
                    >
                      {{ sessionId.slice(0, 8) }}
                      <OTooltip :content="raw(sessionId)" />
                    </router-link>
                  </span>
                  <OButton
                    data-test="trace-details-copy-session-id-btn"
                    variant="ghost"
                    size="icon-chip"
                    :aria-label="t('traces.traceDetails.copySessionId')"
                    @click="copySessionId"
                  >
                    <OIcon name="content-copy" size="xs" />
                    <OTooltip :content="t('traces.traceDetails.copySessionId')" />
                  </OButton>
                </template>

                <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                <!-- Span Count Badge -->
                <span class="inline-flex">
                  <!-- sm + py-1! keeps both count chips at 1.1875rem: anything over the header's fixed 1.25rem subtitle band grows into the title's descenders. -->
                  <OTag
                    type="logsResultChip"
                    value="neutral"
                    size="sm"
                    data-test="trace-details-spans-count"
                    class="py-1!"
                  >
                    <span data-test="span-count-text">
                      {{ formatLargeNumber(effectiveSpanList.length) }}
                      {{ t("traces.spansLabel") }}
                    </span>
                  </OTag>
                  <OTooltip
                    :content="raw(effectiveSpanList.length + ' ' + t('traces.spansLabel'))"
                  />
                </span>

                <template v-if="errorSpans.length">
                  <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <TraceErrorSpansMenu :errors="errorSpans" compact @select="selectErrorSpan" />
                </template>
                <template v-if="traceIssueList.length">
                  <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <OTag
                    type="logsResultChip"
                    value="warn"
                    size="sm"
                    clickable
                    class="py-1!"
                    data-test="trace-details-issues-count"
                    @click="openIssue(traceIssueList[0].lastSpanId)"
                  >
                    <span>{{
                      t("traceIssues.count", { n: traceIssueList.length }, traceIssueList.length)
                    }}</span>
                  </OTag>
                </template>
                <span
                  v-if="showRunScores"
                  class="inline-flex items-center"
                  data-test="trace-details-run-scores"
                >
                  <TraceScoreChips
                    run
                    dense
                    :max-visible="1"
                    scope="trace"
                    :target-id="effectiveTraceId"
                    :start-time-us="traceEvaluationRange.startTime"
                  />
                </span>
                <template v-if="browserDataShown && !browserDataInActions">
                  <div class="bg-text-label h-4 w-px py-0" />
                  <TraceBrowserData
                    dense
                    :waiting="waitingRumSpans.length > 0"
                    @show="onShowBrowserData"
                  />
                </template>
              </div>
            </Teleport>
          </template>

          <template #actions>
            <!-- The row with the ids and counts is too full for it below 2xl. -->
            <TraceBrowserData
              v-if="browserDataInActions"
              :waiting="waitingRumSpans.length > 0"
              @show="onShowBrowserData"
            />
            <!-- Apply filters button -->
            <OButton
              v-if="areFiltersAdded"
              data-test="trace-details-apply-filters-btn-right"
              variant="outline"
              size="xs"
              @click="openFilterPopover"
            >
              <template #icon-left><OIcon name="filter-alt" size="xs" /></template>
              <span class="text-xs">{{ t("traces.viewFilters") }}</span>
              <OTooltip :content="t('traces.reviewAndApplyFilters')" />
            </OButton>

            <OButton
              v-if="canManualEvaluate"
              data-test="trace-details-evaluate-trace-btn"
              variant="outline"
              :size="standaloneActionSize"
              icon-left="rule"
              :aria-label="t('traces.traceDetails.evaluate')"
              @click="openTraceEvaluation"
            >
              <template v-if="!standaloneCompact">{{ t("traces.traceDetails.evaluate") }}</template>
              <OTooltip v-else :content="t('traces.traceDetails.evaluate')" />
            </OButton>

            <template v-if="canAnnotateContext && queuesAccess.visible">
              <TraceAnnotateMenu
                v-if="queuesAccess.allowed"
                ref-type="trace"
                :ref-id="effectiveTraceId"
                :ref-trace-start-time="traceEvaluationRange.startTime"
                :source-stream="effectiveStreamName"
                :button-label="t('traces.traceDetails.annotate')"
                :compact="standaloneCompact"
                :compact-size="hasLLMSpans ? 'icon-toolbar' : 'icon-xs'"
                data-test="trace-details-annotate-trace-btn"
              />
              <!-- TraceAnnotateMenu has no disabled affordance of its own, so a locked edition gets a stand-in that opens the upgrade dialog. -->
              <OButton
                v-else
                variant="outline"
                :size="standaloneActionSize"
                icon-left="fact-check"
                :aria-label="t('traces.traceDetails.annotate')"
                data-test="trace-details-annotate-trace-btn"
                @click="openUpgradeDialog"
              >
                <template v-if="!standaloneCompact">{{
                  t("traces.traceDetails.annotate")
                }}</template>
                <template #icon-right><OIcon name="lock" size="xs" class="lock-chip" /></template>
              </OButton>
            </template>

            <OButton
              v-if="canAnnotateContext && queuesAccess.visible"
              data-test="trace-details-dataset-trace-btn"
              variant="outline"
              :size="standaloneActionSize"
              icon-left="table-chart"
              :aria-label="t('traces.traceDetails.addToDataset')"
              @click="openTraceDataset"
            >
              <template v-if="!standaloneCompact">{{
                t("traces.traceDetails.addToDataset")
              }}</template>
              <OTooltip v-else :content="t('traces.traceDetails.addToDataset')" />
              <template v-if="!queuesAccess.allowed" #icon-right>
                <OIcon name="lock" size="xs" class="lock-chip" />
              </template>
            </OButton>

            <!-- Share button -->
            <ShareButton
              v-if="showShareButton"
              data-test="trace-details-share-link-btn"
              :url="traceDetailsShareURL"
              variant="outline"
              :size="hasLLMSpans ? 'icon-toolbar' : 'icon-xs'"
            />

            <!-- Close button -->
            <OButton
              v-if="showCloseButton"
              data-test="trace-details-close-btn"
              variant="outline"
              :size="hasLLMSpans ? 'icon-toolbar' : 'icon-xs'"
              @click="handleBackOrClose"
            >
              <OIcon name="close" size="sm" />
              <OTooltip :content="t('common.close')" />
            </OButton>
          </template>
        </OPageHeader>

        <!-- Embedded (logs) header -->
        <header
          v-if="mode !== 'standalone'"
          class="bg-surface-base flex! h-auto items-center justify-between gap-x-3 gap-y-1 py-0.5 max-md:flex-wrap"
          :class="aiActions ? 'ps-3' : 'ps-1'"
        >
          <!-- Shrinks with the host (a drawer, not the viewport): the counts wrap to a second row instead of running past the edge. -->
          <div class="flex min-w-0 flex-1 items-center space-x-4 max-md:basis-full">
            <!-- Back button -->
            <OButton
              v-if="isStandaloneMode && showBackButton"
              data-test="trace-details-back-btn"
              variant="ghost-muted"
              size="icon-xs"
              class="me-1.5"
              @click="handleBackOrClose"
            >
              <OIcon name="arrow-back" size="sm" />
              <OTooltip
                :content="
                  areFiltersAdded ? t('traces.applyPendingFilters') : t('traces.backToTraces')
                "
              />
            </OButton>

            <div class="flex w-full min-w-0 flex-wrap items-center gap-x-2.5! gap-y-1">
              <!-- Operation Name -->
              <OTruncatedText
                as="div"
                data-test="trace-details-operation-name"
                class="text-text-heading max-w-96! text-base leading-tight font-semibold"
              >
                {{ traceTree[0]?.operationName || t("traces.loadingTrace") }}
              </OTruncatedText>

              <!-- Service, Timestamp, and Trace ID -->
              <div
                class="text-2xs text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap"
              >
                <span>{{ formatTimestamp(traceStartTime, store.state.timezone) }}</span>
                <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                <span class="me-1">
                  {{ t("traces.traceId") }}:
                  <a
                    v-if="mode === 'embedded'"
                    :href="fullViewHref()"
                    target="_blank"
                    rel="noopener"
                    class="text-text-link font-mono hover:underline"
                    data-test="trace-details-trace-id"
                  >
                    {{ aiActions || isMobile ? effectiveTraceId.slice(0, 8) : effectiveTraceId }}
                    <OTooltip :content="t('traces.openInTraces')" />
                  </a>
                  <span v-else data-test="trace-details-trace-id" class="text-text-body font-mono">
                    {{ effectiveTraceId }}
                    <OTooltip :content="raw(effectiveTraceId)" />
                  </span>
                </span>

                <!-- Copy Trace ID Button -->
                <OButton
                  data-test="trace-details-copy-trace-id-btn"
                  variant="ghost"
                  size="icon-xs"
                  icon-left="content-copy"
                  :aria-label="t('traces.copyTraceId')"
                  @click="copyTraceId"
                >
                  <OTooltip :content="t('traces.copyTraceId')" />
                </OButton>

                <!-- Session ID (LLM traces) -->
                <template v-if="sessionId">
                  <div class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <span class="me-1">
                    {{ t("traces.traceDetails.sessionId") }}:
                    <router-link
                      v-if="aiActions"
                      :to="sessionRoute"
                      class="text-text-link font-mono hover:underline"
                      data-test="trace-details-view-session"
                    >
                      {{ sessionId.slice(0, 8) }}
                      <OTooltip :content="t('traces.traceDetails.viewSession')" />
                    </router-link>
                    <span
                      v-else
                      data-test="trace-details-session-id"
                      class="text-text-body font-mono"
                    >
                      {{ sessionId }}
                      <OTooltip :content="raw(sessionId)" />
                    </span>
                  </span>
                  <OButton
                    data-test="trace-details-copy-session-id-btn"
                    variant="ghost"
                    size="icon-xs"
                    icon-left="content-copy"
                    :aria-label="t('traces.traceDetails.copySessionId')"
                    @click="copySessionId"
                  >
                    <OTooltip :content="t('traces.traceDetails.copySessionId')" />
                  </OButton>
                </template>

                <!-- Open in new icon (embedded mode only) -->
                <OButton
                  v-if="mode === 'embedded' && showExpandButton"
                  data-test="trace-details-trace-id-open-btn"
                  variant="ghost"
                  size="icon-xs"
                  icon-left="open-in-new"
                  :aria-label="t('traces.openInTraces')"
                  @click="handleExpandToFullView"
                >
                  <OTooltip :content="t('traces.openInTraces')" />
                </OButton>
              </div>

              <div class="flex items-center gap-x-2.5">
                <div v-if="!aiActions" class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                <!-- Span Count Badge -->
                <span class="inline-flex">
                  <OTag type="logsResultChip" value="neutral" data-test="trace-details-spans-count">
                    <span data-test="span-count-text">
                      {{ formatLargeNumber(effectiveSpanList.length) }}
                      {{ t("traces.spansLabel") }}
                    </span>
                  </OTag>
                  <OTooltip
                    :content="raw(effectiveSpanList.length + ' ' + t('traces.spansLabel'))"
                  />
                </span>

                <template v-if="errorSpans.length">
                  <div v-if="!aiActions" class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <span class="me-[0.85rem] inline-flex">
                    <TraceErrorSpansMenu :errors="errorSpans" @select="selectErrorSpan" />
                  </span>
                </template>
                <template v-if="traceIssueList.length">
                  <div v-if="!aiActions" class="bg-text-label h-4 w-px py-0 max-md:hidden" />
                  <OTag
                    type="logsResultChip"
                    value="warn"
                    clickable
                    class="me-[0.85rem]"
                    data-test="trace-details-issues-count"
                    @click="openIssue(traceIssueList[0].lastSpanId)"
                  >
                    <span>{{
                      t("traceIssues.count", { n: traceIssueList.length }, traceIssueList.length)
                    }}</span>
                  </OTag>
                </template>
                <!-- Last in the row, so chips landing late move nothing; a narrow drawer wraps them instead of cutting them. -->
                <span
                  v-if="showRunScores"
                  class="inline-flex max-w-full flex-wrap gap-y-1"
                  data-test="trace-details-run-scores"
                >
                  <TraceScoreChips
                    run
                    scope="trace"
                    :target-id="effectiveTraceId"
                    :start-time-us="traceEvaluationRange.startTime"
                  />
                </span>
                <TraceBrowserData
                  v-if="browserDataShown"
                  :waiting="waitingRumSpans.length > 0"
                  @show="onShowBrowserData"
                />
              </div>
            </div>
          </div>

          <div class="flex w-fit! shrink-0 items-center justify-end space-x-3">
            <!-- Apply filters button (standalone mode, right side) -->
            <OButton
              v-if="isStandaloneMode && areFiltersAdded"
              data-test="trace-details-apply-filters-btn-right"
              variant="outline"
              size="xs"
              class="me-2.5"
              @click="openFilterPopover"
            >
              <template #icon-left><OIcon name="filter-alt" size="xs" /></template>
              <span class="text-xs">{{ t("traces.viewFilters") }}</span>
              <OTooltip :content="t('traces.reviewAndApplyFilters')" />
            </OButton>

            <!-- A drawer host shows the actions in its own header, beside its other trace controls. -->
            <Teleport
              v-if="aiActions"
              :to="actionsTarget || 'body'"
              :disabled="!actionsTarget"
              defer
            >
              <div class="flex items-center gap-2" :class="{ 'pe-3': !actionsTarget }">
                <OButton
                  v-if="canManualEvaluate"
                  data-test="trace-details-evaluate-trace-btn"
                  variant="outline"
                  :size="compactActions ? 'icon-sm' : 'sm-toolbar'"
                  icon-left="rule"
                  :aria-label="t('traces.traceDetails.evaluate')"
                  @click="openTraceEvaluation"
                >
                  <template v-if="!compactActions">{{
                    t("traces.traceDetails.evaluate")
                  }}</template>
                  <OTooltip v-else :content="t('traces.traceDetails.evaluate')" />
                </OButton>
                <TraceAnnotateMenu
                  v-if="canAnnotateContext && queuesAccess.allowed"
                  ref-type="trace"
                  :ref-id="effectiveTraceId"
                  :ref-trace-start-time="traceEvaluationRange.startTime"
                  :source-stream="effectiveStreamName"
                  :button-label="t('traces.traceDetails.annotate')"
                  :compact="compactActions"
                  data-test="trace-details-annotate-trace-btn"
                />
                <OButton
                  v-if="canAnnotateContext && queuesAccess.allowed"
                  data-test="trace-details-dataset-trace-btn"
                  variant="outline"
                  :size="compactActions ? 'icon-sm' : 'sm-toolbar'"
                  icon-left="table-chart"
                  :aria-label="t('traces.traceDetails.addToDataset')"
                  @click="openTraceDataset"
                >
                  <template v-if="!compactActions">{{
                    t("traces.traceDetails.addToDataset")
                  }}</template>
                  <OTooltip v-else :content="t('traces.traceDetails.addToDataset')" />
                </OButton>
              </div>
            </Teleport>

            <!-- Expand button (embedded mode) -->
            <OButton
              v-if="mode === 'embedded' && showExpandButton"
              data-test="trace-details-expand-btn"
              variant="outline"
              size="icon-xs"
              class="max-md:hidden"
              @click="handleExpandToFullView"
            >
              <OIcon name="open-in-new" size="sm" />
              <OTooltip :content="t('traces.openInTraces')" />
            </OButton>

            <!-- Share button (standalone mode) -->
            <ShareButton
              v-if="isStandaloneMode && showShareButton"
              data-test="trace-details-share-link-btn"
              :url="traceDetailsShareURL"
              variant="outline"
              buttonClass="me-1!"
              size="icon-xs"
            />

            <!-- Close button -->
            <OButton
              v-if="isStandaloneMode && showCloseButton"
              data-test="trace-details-close-btn"
              variant="outline"
              size="icon-xs"
              class="me-1!"
              @click="handleBackOrClose"
            >
              <OIcon name="close" size="sm" />
              <OTooltip :content="t('common.close')" />
            </OButton>
          </div>
        </header>
        <div
          v-else-if="isMobile"
          ref="metaRow"
          class="px-page-edge pt-1.5"
          data-test="trace-details-meta-row"
        />
      </div>
      <div class="bg-card-glass-bg flex h-full min-h-0 flex-col overflow-hidden">
        <!-- Tabs & Search Bar -->
        <!-- Wraps only on a phone-narrow pane, where even the icon-only tabs and the controls cannot share a row. -->
        <div
          ref="viewTabsBar"
          class="border-border-default bg-card-glass-bg! @container/tabs flex flex-wrap items-center justify-between border-b bg-white py-0 max-md:gap-x-2 max-md:gap-y-1 max-md:px-2 max-md:pb-1.5"
        >
          <div
            class="trace-details-view-tabs ms-[0.325rem] flex items-center space-x-4 py-[0.325rem] max-md:ms-0"
          >
            <!-- Visibility rules, including the Thread tab's VITE_SHOW_LLM_UI + LLM-span gate, live in `isTraceTabVisible`. -->
            <OToggleGroup
              :model-value="activeTab"
              reorderable
              reorder-grip="hover"
              @update:model-value="updateActiveTab"
              @reorder="onTabReorder"
            >
              <OToggleGroupItem
                v-for="tab in traceTabs"
                :key="tab.value"
                :value="tab.value"
                size="sm"
                :data-test="`trace-details-${tab.value}-tab`"
                :aria-label="'label' in tab ? raw(tab.label) : t(tab.labelKey)"
              >
                <template #icon-left>
                  <OIcon :name="tab.icon" :size="tab.iconSize" class="shrink-0" />
                </template>
                <!-- Below these widths the labelled tabs and the waterfall controls no longer share one row. -->
                <span
                  :class="[
                    browserDataBesideTabs
                      ? searchNavShown
                        ? '@max-[73.5rem]/tabs:hidden'
                        : '@max-[67rem]/tabs:hidden'
                      : searchNavShown
                        ? '@max-[62rem]/tabs:hidden'
                        : '@max-[55.5rem]/tabs:hidden',
                  ]"
                  >{{ "label" in tab ? raw(tab.label) : t(tab.labelKey) }}</span
                >
                <OTooltip
                  :disabled="!viewTabsIconOnly"
                  :content="'label' in tab ? raw(tab.label) : t(tab.labelKey)"
                />
              </OToggleGroupItem>
            </OToggleGroup>
            <TraceBrowserData
              v-if="!showHeader && browserDataSlot"
              :class="{ 'invisible @min-[55.5rem]/tabs:hidden': !browserDataShown }"
              :waiting="waitingRumSpans.length > 0"
              @show="onShowBrowserData"
            />
          </div>

          <div
            class="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1.5 py-[0.325rem] pe-[0.325rem] whitespace-nowrap max-md:contents"
          >
            <OSwitch
              v-if="activeTab === 'waterfall'"
              :model-value="showCriticalPath"
              :label="t('traces.criticalPath')"
              size="sm"
              data-test="trace-details-critical-path-toggle"
              @update:model-value="setShowCriticalPath"
            />
            <OSwitch
              v-if="activeTab === 'waterfall' && correlationAccess.visible"
              :model-value="showLanes"
              :label="t('requestTimeline.logsAndMetrics')"
              size="sm"
              data-test="trace-details-lanes-toggle"
              @update:model-value="lanesOverride = $event === true"
            />
            <OButton
              v-if="activeTab === 'waterfall' && askAiVisible"
              variant="outline"
              size="sm"
              class="h-8! text-xs font-normal!"
              :aria-label="t('traces.askAi.explainTrace')"
              data-test="trace-explain-trace-btn"
              @click="explainTrace"
            >
              <template #icon-left>
                <AssistantSpark :size="16" />
              </template>
              <span class="max-md:hidden">{{ t("traces.askAi.explainTrace") }}</span>
              <OTooltip side="bottom" :content="t('traces.askAi.explainTraceHint')" />
            </OButton>
            <!-- Unified Search Input Group -->
            <div
              v-if="activeTab !== 'flame-graph' && activeTab !== 'map' && activeTab !== 'thread'"
              class="unified-search-group rounded-default dark:bg-surface-base dark:hover:border-theme-accent dark:focus-within:border-theme-accent me-1! flex w-fit items-stretch gap-1 transition-colors duration-200 max-md:me-0! max-md:min-w-32 max-md:flex-1"
            >
              <div
                class="log-stream-search-input max-md:min-w-0 max-md:flex-1"
                :class="aiActions ? 'w-36' : 'w-44'"
              >
                <OSearchInput
                  v-model="searchQuery"
                  data-test="trace-details-search-input"
                  :placeholder="t('traces.searchInSpans')"
                  clearable
                  size="sm"
                  class="text-xs!"
                  @update:model-value="handleSearchQueryChange"
                  @keydown.enter="handleSearchEnter"
                />
              </div>
              <!-- Search Results Navigation -->
              <div
                v-if="searchNavShown"
                class="rounded-default border-border-default dark:hover:border-theme-accent h-8.2! inline-flex items-center border bg-transparent px-0.5 py-0! [transition:all_0.2s_ease]"
              >
                <div
                  class="flex items-center gap-[0.0625rem] px-1 text-xs font-medium select-none"
                  data-test="trace-details-search-results"
                >
                  <span class="text-text-secondary">{{
                    searchResults ? currentIndex + 1 : 0
                  }}</span>
                  <span class="text-text-secondary mx-0.5">/</span>
                  <span class="text-text-secondary">{{ searchResults }}</span>
                </div>
                <div class="ms-1 flex h-full items-center">
                  <OButton
                    data-test="trace-details-search-prev-btn"
                    :disabled="!searchResults || currentIndex === 0"
                    variant="ghost-muted"
                    size="icon"
                    @click="prevMatch"
                  >
                    <OIcon name="keyboard-arrow-up" size="sm" />
                    <OTooltip :content="t('traces.previousMatch')" />
                  </OButton>
                  <div class="bg-card-glass-border mx-0.5 h-[1.125rem] w-px"></div>
                  <OButton
                    data-test="trace-details-search-next-btn"
                    :disabled="!searchResults || currentIndex + 1 === searchResults"
                    variant="ghost-muted"
                    size="icon"
                    @click="nextMatch"
                  >
                    <OIcon name="keyboard-arrow-down" size="sm" />
                    <OTooltip :content="t('traces.nextMatch')" />
                  </OButton>
                </div>
              </div>
            </div>
            <!-- Log Stream Selector (if enabled) -->
            <div
              v-if="showLogStreamSelector && config.isEnterprise !== 'true'"
              class="log-stream-search-input trace-logs-selector mx-1! flex items-center"
            >
              <OSelect
                data-test="trace-details-log-streams-select"
                v-model="searchObj.data.traceDetails.selectedLogStreams"
                :placeholder="t('search.selectLogStream')"
                :options="filteredStreamOptions"
                multiple
                class="w-44!"
              />
              <OTooltip v-if="selectedStreamsString" :content="raw(selectedStreamsString)" />
              <span class="traces-view-logs-btn ps-1">
                <OTooltip v-if="logsLocked" :content="logsLockedReason">
                  <span class="inline-flex">
                    <OButton
                      data-test="trace-details-view-logs-btn"
                      variant="outline"
                      size="sm"
                      class="h-8! text-xs font-normal!"
                      disabled
                      icon-left="lock"
                    >
                      {{
                        searchObj.meta.redirectedFromLogs
                          ? t("traces.backToLogs")
                          : t("traces.viewLogs")
                      }}
                    </OButton>
                  </span>
                </OTooltip>
                <span v-else class="inline-block" tabindex="0">
                  <OButton
                    data-test="trace-details-view-logs-btn"
                    variant="outline"
                    size="sm"
                    class="h-8! text-xs font-normal!"
                    icon-left="search"
                    :disabled="isViewLogsDisabled"
                    @click="redirectToLogs"
                  >
                    {{
                      searchObj.meta.redirectedFromLogs
                        ? t("traces.backToLogs")
                        : t("traces.viewLogs")
                    }}
                  </OButton>
                  <OTooltip
                    :content="
                      isViewLogsDisabled ? t('search.selectLogsStreamFirst') : t('traces.viewLogs')
                    "
                  />
                </span>
              </span>
            </div>
            <OTooltip
              v-if="hasReplaySession && !hideSessionReplayButton && rumLocked"
              :content="rumLockedReason"
            >
              <span class="ms-1 inline-flex">
                <OButton
                  data-test="trace-details-view-session-replay-btn"
                  variant="outline"
                  size="sm"
                  disabled
                >
                  <template #icon-left>
                    <OIcon name="lock" class="lock-chip" size="sm" />
                  </template>
                  {{ t("rum.playSessionReplay") }}
                </OButton>
              </span>
            </OTooltip>
            <OButton
              v-else-if="hasReplaySession && !hideSessionReplayButton"
              data-test="trace-details-view-session-replay-btn"
              variant="outline"
              size="sm"
              class="ms-1"
              @click="redirectToSessionReplay"
            >
              <template #icon-left>
                <OIcon name="play-circle" size="sm" />
              </template>
              {{ t("rum.playSessionReplay") }}
            </OButton>
          </div>
        </div>
        <div
          class="relative flex min-h-0 flex-1 flex-col pb-2"
          :class="[
            isSidebarOpen ? 'histogram-container' : 'histogram-container-full',
            isTimelineExpanded ? '' : 'full',
          ]"
          ref="parentContainer"
        >
          <OBanner
            v-if="isPartialTrace || partialProp"
            variant="warning"
            dense
            class="mx-2 mb-1 shrink-0"
            data-test="trace-details-partial-banner"
          >
            {{ t("traces.traceDetails.partial") }}
          </OBanner>
          <OBanner
            v-if="hasMoreSpans"
            variant="warning"
            dense
            inline-actions
            class="mx-2 mb-1 shrink-0"
            data-test="trace-details-truncated-banner"
          >
            {{ t("traces.traceDetails.truncated", { count: loadedSpanCount }, loadedSpanCount) }}
            <template #actions>
              <OButton
                data-test="trace-details-load-more-btn"
                variant="outline"
                size="sm"
                :loading="isLoadingMoreSpans"
                @click="loadMoreSpans"
              >
                {{ t("traces.traceDetails.loadMore", { size: spanPageSize }, spanPageSize) }}
              </OButton>
            </template>
          </OBanner>
          <div class="box-border flex min-h-0 flex-1 flex-col overflow-hidden">
            <!-- Waterfall View - show for waterfall tab, or when no LLM spans -->
            <div v-if="activeTab === 'waterfall'" class="bg-card-glass-bg! flex h-full">
              <div
                class="isolate flex min-h-0 flex-col"
                :inert="isTraceCovered || undefined"
                :style="{
                  width: isSidebarOpen ? leftWidth + 'px' : '100%',
                }"
              >
                <OBanner
                  v-for="headline in timeHeadlines"
                  :key="headline.key"
                  variant="info"
                  dense
                  class="mx-2 mb-1 shrink-0"
                  data-test="trace-details-time-headline"
                >
                  {{ headline.text }}
                </OBanner>
                <TraceHeader
                  data-test="trace-details-header"
                  :baseTracePosition="baseTracePosition"
                  :splitterWidth="leftWidth"
                  :isSidebarOpen="Boolean(isSidebarOpen && (selectedSpanId || showTraceDetails))"
                  @resize-start="startResize"
                />
                <div
                  ref="traceScrollContainer"
                  class="relative-position trace-content-scroll min-h-0! max-w-full! flex-1! [scrollbar-gutter:stable]! overflow-x-hidden! overflow-y-auto!"
                  :style="{
                    width: isSidebarOpen ? leftWidth + 'px' : '100%',
                  }"
                >
                  <div
                    class="bg-card-glass-bg! mb-0 min-h-full pt-0 pb-0"
                    data-test="trace-details-tree-container"
                  >
                    <div class="position-relative">
                      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- a focusable separator is a widget; its keydown handler resizes with the arrow keys -->
                      <div
                        data-test="trace-details-resizer"
                        :style="{
                          left: `${leftWidth}px`,
                          zIndex: 999,
                        }"
                        role="separator"
                        tabindex="0"
                        aria-orientation="vertical"
                        :aria-label="
                          t('common.splitterLabel', { orientation: t('common.vertical') })
                        "
                        :aria-valuemin="TREE_MIN_PX"
                        :aria-valuemax="Math.round(treeMaxPx)"
                        :aria-valuenow="Math.round(leftWidth)"
                        @keydown="resizeTreeByKey"
                        class="bg-border-default hover:bg-accent focus-visible:ring-accent focus-visible:bg-accent rounded-default absolute top-0 h-full w-px cursor-col-resize resize transition-colors duration-200 after:absolute after:top-0 after:-right-2.5 after:bottom-0 after:-left-2.5 after:z-999 after:h-full after:content-[''] focus-visible:ring-2 focus-visible:outline-none"
                        @mousedown="startResize"
                      />
                      <TraceTree
                        data-test="trace-details-tree"
                        :collapseMapping="collapseMapping"
                        :spans="spanPositionList"
                        :baseTracePosition="baseTracePosition"
                        :spanDimensions="spanDimensions"
                        :spanMap="spanMap"
                        :leftWidth="leftWidth"
                        :scrollContainer="scrollContainerForTree"
                        ref="traceTreeRef"
                        class="bg-card-glass-bg!"
                        :search-query="searchQuery"
                        :spanList="spanList"
                        :selectedSpanId="selectedSpanId"
                        :cacheUses="cacheUses"
                        :hoveredSpanId="hoveredSpanId"
                        :isSidebarOpen="!!(isSidebarOpen && (selectedSpanId || showTraceDetails))"
                        :showCriticalPath="showCriticalPath"
                        :issue-spans="issueSpanLabels"
                        @open-issue="openIssue"
                        @toggle-collapse="toggleSpanCollapse"
                        @select-span="updateSelectedSpan"
                        @select-span-event="onSelectSpanEvent"
                        @hover-span="onHoverSpan"
                        @unhover-span="onUnhoverSpan"
                        @update-current-index="handleIndexUpdate"
                        @search-result="handleSearchResult"
                        @view-correlated-logs="handleTreeViewCorrelatedLogs"
                      />
                    </div>
                  </div>
                </div>
                <!-- Same axis as the bars, so hidden with them while a span is open. -->
                <TraceLanes
                  v-if="showLanes && !(isSidebarOpen && (selectedSpanId || showTraceDetails))"
                  class="[scrollbar-gutter:stable] overflow-y-hidden"
                  :spans="effectiveSpanList"
                  :stream-name="currentTraceStreamName"
                  :axis-start-us="baseTracePosition.startTimeUs"
                  :axis-duration-us="baseTracePosition.durationUs"
                  :label-width="leftWidth"
                  @open-logs="openLogsAt($event.spanId, $event.timestampUs)"
                />
              </div>
              <div
                v-if="isSidebarOpen && (selectedSpanId || showTraceDetails)"
                class="border-s-solid border-s-card-glass-border min-h-0 shrink-0 overflow-x-hidden overflow-y-auto border-s transition-all duration-300"
                :class="[
                  isTimelineExpanded ? '' : 'full',
                  spanPanelCovers ? 'bg-surface-base absolute inset-0 z-1' : '',
                ]"
                :style="{
                  width: spanPanelCovers ? '100%' : `calc(100% - ${leftWidth}px)`,
                }"
              >
                <TraceDetailsSidebar
                  ref="treeSidebarRef"
                  data-test="trace-details-sidebar"
                  :span="spanMap[effectiveSpanId as string]"
                  :logs-at-us="logsAtUs"
                  :parent-operation="parentOperationOf(effectiveSpanId)"
                  :baseTracePosition="baseTracePosition"
                  :search-query="searchQuery"
                  :stream-name="currentTraceStreamName"
                  :service-streams-enabled="serviceStreamsEnabled"
                  :parent-mode="mode"
                  :issues="traceIssueList"
                  @open-issue="openIssue"
                  :activeTab="sidebarActiveTab"
                  :focusEventIndex="focusedEventIndex"
                  :selected-log-streams="searchObj.data.traceDetails.selectedLogStreams"
                  :show-log-stream-selector="showLogStreamSelector"
                  :show-evaluate-button="canManualEvaluate"
                  :show-annotate-buttons="canAnnotate"
                  :show-ask-ai="askAiVisible"
                  @send-to-ai-chat="relayToAiChat"
                  @view-logs="redirectToLogs"
                  @evaluate="openSpanEvaluation"
                  @add-to-dataset="openSpanDataset"
                  @close="closeSidebar"
                  @add-filter="addFilterFromSidebar"
                  @apply-filter-immediately="applyFilterImmediately"
                  @update:activeTab="onSidebarTabChange($event as string)"
                />
              </div>
            </div>

            <!-- DAG View - only for LLM traces -->
            <div v-if="hasLLMSpans && activeTab === 'dag'" class="flex min-h-0 flex-1">
              <div
                class="isolate h-full min-h-0 min-w-[12.5rem] overflow-hidden p-4"
                :inert="isTraceCovered || undefined"
                :style="{
                  width:
                    !spanPanelCovers && isSidebarOpen && (selectedSpanId || showTraceDetails)
                      ? `${dagLeftWidth}%`
                      : '100%',
                }"
              >
                <TraceDAG
                  data-test="trace-details-dag"
                  :traceId="effectiveSpanList[0]?.trace_id || ''"
                  :streamName="currentTraceStreamName || 'default'"
                  :startTime="effectiveTimeRange.from || 0"
                  :endTime="effectiveTimeRange.to || 0"
                  :sidebarOpen="Boolean(isSidebarOpen && (!!selectedSpanId || showTraceDetails))"
                  @node-click="handleDAGNodeClick"
                />
              </div>
              <!-- Resizable divider -->
              <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- a focusable separator is a widget; its keydown handler resizes with the arrow keys -->
              <div
                v-if="!spanPanelCovers && isSidebarOpen && (selectedSpanId || showTraceDetails)"
                role="separator"
                tabindex="0"
                aria-orientation="vertical"
                :aria-label="t('common.splitterLabel', { orientation: t('common.vertical') })"
                :aria-valuemin="DAG_MIN_PERCENT"
                :aria-valuemax="Math.round(DAG_MAX_PERCENT)"
                :aria-valuenow="Math.round(dagLeftWidth)"
                @keydown="resizeDagByKey"
                class="dag-resizer focus-visible:ring-accent group relative z-10 flex w-2 shrink-0 cursor-col-resize items-center justify-center focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                @mousedown="startDagResize"
              >
                <div
                  class="dag-resizer-line bg-border-default group-hover:bg-accent rounded-default h-full w-0.75 transition-colors duration-200"
                ></div>
              </div>
              <div
                v-if="isSidebarOpen && (selectedSpanId || showTraceDetails)"
                class="h-full min-h-0 min-w-[18.75rem] overflow-x-hidden overflow-y-auto"
                :class="{ 'bg-surface-base absolute inset-0 z-1': spanPanelCovers }"
                :style="{
                  width: spanPanelCovers ? '100%' : `${100 - dagLeftWidth}%`,
                }"
              >
                <TraceDetailsSidebar
                  data-test="trace-details-dag-sidebar"
                  :span="spanMap[effectiveSpanId as string]"
                  :parent-operation="parentOperationOf(effectiveSpanId)"
                  :baseTracePosition="baseTracePosition"
                  :search-query="searchQuery"
                  :stream-name="currentTraceStreamName"
                  :service-streams-enabled="serviceStreamsEnabled"
                  :parent-mode="mode"
                  :issues="traceIssueList"
                  @open-issue="openIssue"
                  :activeTab="sidebarActiveTab"
                  :focusEventIndex="focusedEventIndex"
                  :selected-log-streams="searchObj.data.traceDetails.selectedLogStreams"
                  :show-log-stream-selector="showLogStreamSelector"
                  :show-evaluate-button="canManualEvaluate"
                  :show-annotate-buttons="canAnnotate"
                  :show-ask-ai="askAiVisible"
                  @send-to-ai-chat="relayToAiChat"
                  @view-logs="redirectToLogs"
                  @evaluate="openSpanEvaluation"
                  @add-to-dataset="openSpanDataset"
                  @close="closeSidebar"
                  @add-filter="addFilterFromSidebar"
                  @apply-filter-immediately="applyFilterImmediately"
                  @update:activeTab="onSidebarTabChange($event as string)"
                />
              </div>
            </div>

            <!-- Flame Graph View -->
            <div
              v-if="activeTab === 'flame-graph'"
              class="bg-card-glass-bg! flex min-h-0 w-full flex-1"
            >
              <FlameGraphView
                :spans="flatSpans"
                :selected-span-id="selectedSpanId"
                :trace-duration="traceMetadata?.duration_ms || 0"
                :span-map="spanMap"
                :stream-name="currentTraceStreamName"
                :search-query="searchQuery"
                :parent-mode="mode"
                :service-streams-enabled="serviceStreamsEnabled"
                :show-evaluate-button="canManualEvaluate"
                :base-trace-position="baseTracePosition"
                @view-logs="redirectToLogs"
                @evaluate="openSpanEvaluation"
                @close="closeSidebar"
                @select-span="updateSelectedSpan"
                @add-filter="addFilterFromSidebar"
                @apply-filter-immediately="applyFilterImmediately"
              />
            </div>

            <!--
              Thread View — chat-style projection of LLM turns.
              Same `config.showLLMUI !== 'false'` gate as the tab
              toggle above so a stale `activeTab="thread"` (e.g. from
              a saved URL) can't render the body when the env flag
              has explicitly disabled the feature.
            -->
            <div
              v-if="config.showLLMUI !== 'false' && activeTab === 'thread'"
              class="bg-card-glass-bg! flex min-h-0 w-full flex-1"
            >
              <div
                class="thread-left-panel isolate h-full min-w-[20rem] overflow-hidden"
                :inert="isTraceCovered || undefined"
                :style="{
                  width:
                    !spanPanelCovers && isSidebarOpen && (selectedSpanId || showTraceDetails)
                      ? '60%'
                      : '100%',
                }"
              >
                <ThreadView
                  :spans="effectiveSpanList"
                  :selected-span-id="selectedSpanId"
                  :warm-cache-models="warmCacheModels"
                  @span-selected="(spanId) => updateSelectedSpan(spanId)"
                />
              </div>
              <div
                v-if="isSidebarOpen && selectedSpanId && spanMap[selectedSpanId as string]"
                class="border-s-solid border-s-card-glass-border h-full min-w-75 overflow-hidden border-s"
                :class="spanPanelCovers ? 'bg-surface-base absolute inset-0 z-1' : 'w-2/5'"
              >
                <TraceDetailsSidebar
                  data-test="trace-details-thread-sidebar"
                  :span="spanMap[selectedSpanId as string]"
                  :logs-at-us="logsAtUs"
                  :baseTracePosition="baseTracePosition"
                  :search-query="searchQuery"
                  :stream-name="currentTraceStreamName"
                  :service-streams-enabled="serviceStreamsEnabled"
                  :parent-mode="mode"
                  :issues="traceIssueList"
                  @open-issue="openIssue"
                  :activeTab="sidebarActiveTab"
                  :focusEventIndex="focusedEventIndex"
                  :selected-log-streams="searchObj.data.traceDetails.selectedLogStreams"
                  :show-log-stream-selector="showLogStreamSelector"
                  :show-evaluate-button="canManualEvaluate"
                  :show-annotate-buttons="canAnnotate"
                  :show-ask-ai="askAiVisible"
                  @send-to-ai-chat="relayToAiChat"
                  @view-logs="redirectToLogs"
                  @evaluate="openSpanEvaluation"
                  @add-to-dataset="openSpanDataset"
                  @close="closeSidebar"
                  @add-filter="addFilterFromSidebar"
                  @apply-filter-immediately="applyFilterImmediately"
                  @update:activeTab="onSidebarTabChange($event as string)"
                />
              </div>
            </div>

            <!-- Spans Table View Placeholder -->
            <div
              v-if="activeTab === 'spans'"
              class="flex min-h-0 flex-1 items-center justify-center"
            >
              <div class="p-10 text-center" style="color: var(--color-text-secondary)">
                <OIcon name="table-chart" class="mb-4" style="width: 3rem; height: 3rem" />
                <div class="mb-2 font-semibold" style="font-size: var(--text-base)">
                  {{ t("traces.spansTableView") }}
                </div>
                <div style="font-size: var(--text-sm)">{{ t("traces.comingSoon") }}</div>
              </div>
            </div>

            <!-- Map View with Pattern/Span Toggle -->
            <div v-if="activeTab === 'map'" class="flex h-full min-h-0 w-full flex-1 flex-col">
              <div class="flex items-center gap-2 px-2.5 pt-2.5">
                <OToggleGroup :model-value="traceGraphView" @update:model-value="setTraceGraphView">
                  <OToggleGroupItem data-test="trace-graph-tree-view-btn" value="tree" size="sm">
                    <template #icon-left>
                      <OIcon name="git-branch" size="sm" />
                    </template>
                    <span class="max-lg:hidden">{{ t("traces.treeView") }}</span>
                  </OToggleGroupItem>
                  <OToggleGroupItem data-test="trace-graph-graph-view-btn" value="graph" size="sm">
                    <template #icon-left
                      ><OIcon name="share" size="sm" class="shrink-0"
                    /></template>
                    <span class="max-lg:hidden">{{ t("traces.graphView") }}</span>
                  </OToggleGroupItem>
                </OToggleGroup>
                <OSearchInput
                  v-model="traceGraphSearch"
                  data-test="trace-graph-search-input"
                  class="w-56! max-lg:w-40!"
                  :placeholder="t('traces.serviceGraph.searchPlaceholder')"
                  :debounce="300"
                  clearable
                />
              </div>
              <!-- Chart Container -->
              <div class="relative min-h-0 flex-1 overflow-hidden p-2.5">
                <ChartRenderer
                  ref="chartRendererRef"
                  data-test="trace-details-service-map-chart"
                  :data="traceServiceMapChartOptions"
                  :key="traceGraphChartKey"
                  class="h-full"
                />
                <ChartZoomControls
                  v-if="traceGraphHasChart"
                  data-test-prefix="trace-graph"
                  @zoom-in="zoomTraceGraphIn"
                  @zoom-out="zoomTraceGraphOut"
                  @fit="fitTraceGraph"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div
      v-else-if="
        mode === 'embedded' &&
        shouldFetchData &&
        (searchObj.data.traceDetails.isLoadingTraceDetails ||
          searchObj.data.traceDetails.isLoadingTraceMeta)
      "
      class="flex h-full flex-col gap-3 p-4"
      data-test="trace-details-embedded-skeleton"
    >
      <OSkeleton type="rect" animation="wave" class="rounded-default h-8 w-56" />
      <div class="flex flex-col gap-2">
        <OSkeleton
          v-for="n in 8"
          :key="n"
          type="rect"
          animation="wave"
          class="rounded-default h-7 w-full"
        />
      </div>
    </div>
    <div
      v-else-if="mode === 'embedded' && loadFailure"
      class="flex h-full items-center justify-center p-6"
      data-test="trace-details-embedded-error"
    >
      <OEmptyState
        size="block"
        illustration="broken-panel"
        variant="error"
        :title="
          loadFailure === 'not-found'
            ? t('traces.traceDetails.traceNotFound', { traceId: effectiveTraceId })
            : t('traces.traceLoadErrorState.title')
        "
        :action-label="t('traces.sessionDetail.retry')"
        action-icon="refresh"
        action-id="retry"
        @action="retryEmbeddedLoad"
      />
    </div>
    <div
      v-else-if="
        shouldFetchData &&
        (searchObj.data.traceDetails.isLoadingTraceDetails ||
          searchObj.data.traceDetails.isLoadingTraceMeta)
      "
      class="flex h-full flex-col items-center justify-center"
    >
      <OSpinner data-test="trace-details-loading-spinner" size="lg" />
      <div data-test="trace-details-loading-text" class="pt-2">
        {{ t("traces.fetchingTrace") }}
      </div>
    </div>
    <OEmptyState
      v-else-if="loadFailure === 'not-found'"
      class="min-h-0 flex-1"
      size="hero"
      heading-tag="h1"
      illustration="trace"
      :title="t('traces.traceNotFoundState.title')"
      :description="t('traces.traceNotFoundState.description', { traceId: effectiveTraceId })"
      :action-label="t('traces.backToTraces')"
      action-id="back-to-traces"
      data-test="trace-details-not-found"
      @action="backToSearch"
    />
    <OEmptyState
      v-else-if="loadFailure === 'error'"
      class="min-h-0 flex-1"
      size="hero"
      heading-tag="h1"
      illustration="broken-panel"
      variant="error"
      :title="t('traces.traceLoadErrorState.title')"
      :description="t('traces.traceLoadErrorState.description', { traceId: effectiveTraceId })"
      :action-label="t('common.retry')"
      action-id="retry"
      :secondary-action-label="t('traces.backToTraces')"
      secondary-action-id="back-to-traces"
      data-test="trace-details-load-error"
      @action="loadRouteTrace"
      @secondary-action="backToSearch"
    />
    <div
      v-else-if="licenseLockedView"
      class="flex min-h-0 flex-1 flex-col"
      data-test="trace-details-license-locked"
    >
      <FeatureLockExempt v-if="showBackButton" class="shrink-0">
        <OPageHeader
          :title="t('menu.traces')"
          :back="{ onClick: handleBackOrClose, dataTest: 'trace-details-back-btn' }"
        />
      </FeatureLockExempt>
      <LicenseDeniedState :features="['traces']" />
    </div>

    <!-- Filters Sidebar -->
    <ODrawer
      data-test="trace-details-filter-popover-drawer"
      v-model:open="showFilterPopover"
      :width="30"
      :title="t('traces.traceFilters')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="t('traces.showTraces')"
      @click:secondary="showFilterPopover = false"
      @click:primary="applyAndViewTraces"
    >
      <div class="border-border-default rounded-default flex-1 border">
        <CodeQueryEditor v-model:query="localEditorValue" language="sql" class="h-full w-full" />
      </div>
    </ODrawer>

    <AddToDatasetDrawer
      v-if="datasetTarget"
      :open="datasetOpen"
      :org-id="effectiveOrgIdentifier"
      :ref-type="datasetTarget.refType"
      :ref-id="datasetTarget.refId"
      :source-stream="effectiveStreamName"
      :ref-trace-start-time="datasetTarget.refTraceStartTime"
      :input-preview="datasetTarget.inputPreview"
      @update:open="updateDatasetOpen"
    />

    <ManualEvaluationDialog
      v-if="manualEvaluationTarget"
      :open="manualEvaluationOpen"
      :org-id="effectiveOrgIdentifier"
      :stream="effectiveStreamName"
      :target-scope="manualEvaluationTarget.targetScope"
      :target-id="manualEvaluationTarget.targetId"
      :start-time="manualEvaluationTarget.startTime"
      :end-time="manualEvaluationTarget.endTime"
      :trace-id="manualEvaluationTarget.traceId"
      :session-id="manualEvaluationTarget.sessionId"
      @update:open="updateManualEvaluationOpen"
    />

    <div
      class="sr-only"
      aria-live="polite"
      aria-atomic="true"
      data-test="trace-details-span-nav-live"
    >
      {{ spanNavAnnouncement }}
    </div>
  </div>
</template>

<script lang="ts">
import { announceInto } from "@/utils/announceInto";
import {
  defineComponent,
  markRaw,
  shallowRef,
  ref,
  type PropType,
  onMounted,
  onUnmounted,
  onBeforeUnmount,
  watch,
  defineAsyncComponent,
  onBeforeMount,
  nextTick,
  computed,
  provide,
  toRef,
} from "vue";
import { cloneDeep } from "lodash-es";
import type { ButtonSize } from "@/lib/core/Button/OButton.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ShareButton from "@/components/common/ShareButton.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { NARROW_PAGE_PX } from "@/composables/useNarrowPage";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import useTraces from "@/composables/useTraces";
import TraceDetailsSidebar from "./TraceDetailsSidebar.vue";
import TraceTree from "./TraceTree.vue";
import TraceDAG from "./TraceDAG.vue";
import TraceHeader from "./TraceHeader.vue";
import TraceBrowserData from "./components/TraceBrowserData.vue";
import TraceErrorSpansMenu from "./components/TraceErrorSpansMenu.vue";
import { errorSpansDeepestFirst } from "./utils/traceErrorSummary";
import { buildTraceAiPayload, type AiChatHandoff } from "./utils/traceAiPayload";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import { useStore } from "vuex";
import useTheme from "@/composables/useTheme";
import { createTracesContextProvider } from "@/composables/contextProviders/tracesContextProvider";
import { contextRegistry } from "@/composables/contextProviders";
import { b64EncodeUnicode, formatLargeNumber } from "@/utils/zincutils";
import { formatTraceDuration } from "@/utils/formatters";
import {
  MAX_NETWORK_NODE_SYMBOL_SIZE,
  convertServiceGraphToNetwork,
  convertTimelineData,
  convertTraceServiceMapData,
} from "@/utils/traces/convertTraceData";
import {
  buildTraceServiceGraph,
  filterTraceServiceGraph,
  filterTraceTree,
} from "@/utils/traces/traceServiceGraph";
import { resolveReplaySpan, resolveSessionId, resolveUrlTimeRange } from "./traceDetails.utils";
import {
  buildFilterTerm,
  applyFilterTerm,
  mergeFilterTerm,
  mergePendingFilters,
} from "@/utils/traces/filterUtils";
import { buildPathPatterns, buildPatternConsolidatedTree } from "@/utils/traces/patternDetection";
import { useTracePatternTree } from "@/composables/useTracePatternTree";
import type { TreeNode as PatternTreeNode } from "@/composables/useTreeVisualization";
import type { Span } from "@/ts/interfaces/traces/span.types";
import { isCancelledRequest } from "@/utils/isCancelledRequest";
import type { AcceptableValue } from "reka-ui";
import {
  createTreeVisualizationEngine,
  type TreeVisualizationData,
  type TreeNode as EngineTreeNode,
} from "@/utils/traces/treeVisualizationEngine";
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import { spanWindowUs, waterfallAxisSpans } from "@/utils/rum/traceWindow";
import useResizer from "@/composables/useResizer";
import { resizeByKey } from "./utils/resizeByKey";
import useSmartBack from "@/composables/useSmartBack";
import { useListBackNavigation } from "@/composables/useListBackNavigation";
import { copyToClipboard } from "@/utils/clipboard";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import useStreams from "@/composables/useStreams";
import useRumSpanBuilder, {
  BROWSER_DATA_LIMIT_MS,
  BROWSER_DATA_WAIT_MS,
  hasDanglingParent,
} from "@/composables/rum/useRumSpanBuilder";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useRouter, type LocationQueryRaw } from "vue-router";
import { isLeavingRoute, trackPendingNavigation } from "@/utils/pendingNavigation";
import searchService from "@/services/search";
import analytics from "@/services/product_analytics";
import config from "@/aws-exports";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { escapeSingleQuotes } from "@/utils/queryUtils";
import useNotifications from "@/composables/useNotifications";
import { parseUsageDetails, parseCostDetails, hasTracePreview, isLLMTrace } from "@/utils/llmUtils";
import { formatTimestamp, useTraceProcessing } from "@/composables/traces/useTraceProcessing";
import {
  classify,
  classifyCacheUse,
  hasLLMPayload,
  spanKey,
  spanTimeBounds,
} from "./threadView.utils";
import { useWarmCacheModels } from "./composables/useWarmCacheModels";
import {
  attributeSteps,
  headlineSteps,
  mergedHeadlines,
  REQUEST_TIMELINE_KEY,
} from "./timeAttribution";
import { traceIssues } from "./traceIssues";
import {
  computeCriticalPathForRoots,
  toCriticalPathNode,
  type CriticalPathSection,
} from "@/utils/traces/criticalPath";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import {
  provideTraceLinksInNewTab,
  traceNavigator,
} from "@/plugins/traces/composables/useTraceNavigation";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { ancestorChain, nextVisibleSpan } from "@/utils/rowNavigation";
import {
  TRACE_SERVICE_DETECTION_KEY,
  useSpanServiceDetection,
} from "@/utils/traces/useSpanServiceDetection";
import type { ServiceDetectionConfig } from "@/ts/interfaces/traces/serviceDetection.types";
import { useServiceCorrelation, type KeyFieldsConfig } from "@/composables/useServiceCorrelation";
import { getOrSetServiceColor } from "@/utils/traces/serviceColorRegistry";
import ChartZoomControls from "@/components/traces/ChartZoomControls.vue";
import useChartZoom from "@/composables/traces/useChartZoom";

// Import FlameGraphView
const FlameGraphView = defineAsyncComponent(() => import("@/components/traces/FlameGraphView.vue"));

// Import ThreadView (LLM Thread tab)
const ThreadView = defineAsyncComponent(() => import("./ThreadView.vue"));
const TraceLanes = defineAsyncComponent(() => import("./TraceLanes.vue"));
const ManualEvaluationDialog = defineAsyncComponent(
  () => import("@/enterprise/components/onlineEvals/ManualEvaluationDialog.vue"),
);
const TraceAnnotateMenu = defineAsyncComponent(
  () => import("@/enterprise/components/AIObservability/TraceAnnotateMenu.vue"),
);
const AddToDatasetDrawer = defineAsyncComponent(
  () => import("@/enterprise/components/AIObservability/AddToDatasetDrawer.vue"),
);

/** A trace or span being distilled into a dataset golden. */
interface DatasetTarget {
  refType: "trace" | "span";
  refId: string;
  refTraceId?: string;
  /** MICROSECONDS — the lower bound the review and dataset APIs search from. */
  refTraceStartTime: number;
  /** Read-only view of the input the golden will carry. */
  inputPreview?: string;
}

interface ManualEvaluationTarget {
  targetScope: "span" | "trace";
  targetId: string;
  startTime: number;
  endTime: number;
  traceId?: string;
  sessionId?: string;
}

/**
 * Tab definitions for the trace detail views. The order here is the *default*
 * order — Waterfall leads because it is the default landing view. Users can
 * drag tabs to reorder them (same interaction as the Home page tab bar) and
 * that order is persisted per-browser under LS_TRACE_TAB_ORDER_KEY.
 *
 * `iconSize` is per-tab because the chat glyph reads visually larger than the
 * others at the same nominal size.
 */
const TRACE_TAB_DEFS = [
  { value: "waterfall", labelKey: "traces.waterfall", icon: "align-left", iconSize: "sm" },
  { value: "flame-graph", labelKey: "traces.flameGraph", icon: "flame", iconSize: "sm" },
  { value: "map", labelKey: "traces.traceGraph", icon: "account-tree", iconSize: "sm" },
  // `label` overrides `labelKey`: DAG is an acronym, and translating it produced
  // "DÍA"/"JOUR"/"GIORNO" (day) in shipped locales.
  { value: "dag", label: "DAG", icon: "git-branch", iconSize: "sm" },
  { value: "thread", labelKey: "traces.thread", icon: "chat", iconSize: "xs" },
] as const;

type TraceTabValue = (typeof TRACE_TAB_DEFS)[number]["value"];

/** The view a trace opens on when the user has no persisted preference. */
const DEFAULT_TRACE_TAB: TraceTabValue = "waterfall";

const LS_TRACE_TAB_ORDER_KEY = "o2_trace_tab_order";
const LS_TRACE_ACTIVE_TAB_KEY = "o2_trace_active_tab";
// Separate key so a Waterfall saved from plain traces does not hide the LLM Thread view.
const LS_LLM_TRACE_ACTIVE_TAB_KEY = "o2_llm_trace_active_tab";
const DEFAULT_LLM_TRACE_TAB: TraceTabValue = "thread";
const LS_TRACE_CRITICAL_PATH_KEY = "o2_trace_critical_path";
const LS_TRACE_GRAPH_VIEW_KEY = "o2_trace_graph_view";

type TraceGraphView = "tree" | "graph";

const isKnownTraceTab = (value: string): value is TraceTabValue =>
  TRACE_TAB_DEFS.some((tab) => tab.value === value);

/**
 * Reads the saved tab order, dropping any values that are no longer known and
 * appending tabs added since the order was saved, so a shipped new tab still
 * shows up for users with a stored order.
 */
function loadTraceTabOrder(): TraceTabValue[] {
  const defaults = TRACE_TAB_DEFS.map((tab) => tab.value);
  try {
    const saved = localStorage.getItem(LS_TRACE_TAB_ORDER_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        const ordered = parsed.filter(
          (value: unknown): value is TraceTabValue =>
            typeof value === "string" && isKnownTraceTab(value),
        );
        // De-dupe defensively — a corrupted entry shouldn't render a tab twice.
        const unique = [...new Set(ordered)];
        defaults.forEach((value) => {
          if (!unique.includes(value)) unique.push(value);
        });
        return unique;
      }
    }
  } catch {
    // Corrupt/unavailable storage → fall through to the default order.
  }
  return [...defaults];
}

function loadTraceActiveTab(llm = false): TraceTabValue {
  try {
    const saved = localStorage.getItem(llm ? LS_LLM_TRACE_ACTIVE_TAB_KEY : LS_TRACE_ACTIVE_TAB_KEY);
    if (saved && isKnownTraceTab(saved)) return saved;
  } catch {
    // Ignore — fall through to the default tab.
  }
  return llm ? DEFAULT_LLM_TRACE_TAB : DEFAULT_TRACE_TAB;
}

function loadTraceCriticalPath(): boolean {
  try {
    return localStorage.getItem(LS_TRACE_CRITICAL_PATH_KEY) === "true";
  } catch {
    return false;
  }
}

function loadTraceGraphView(): TraceGraphView {
  try {
    return localStorage.getItem(LS_TRACE_GRAPH_VIEW_KEY) === "graph" ? "graph" : "tree";
  } catch {
    return "tree";
  }
}

type TraceLoadFailure = "not-found" | "error";

export default defineComponent({
  name: "TraceDetails",
  props: {
    // Mode control
    mode: {
      type: String as PropType<"standalone" | "embedded">,
      default: "standalone",
      validator: (value: string) => ["standalone", "embedded"].includes(value),
    },

    // Data props (used in embedded mode)
    traceIdProp: {
      type: String,
      default: "",
    },
    streamNameProp: {
      type: String,
      default: "",
    },
    spanListProp: {
      type: Array as PropType<any[]>,
      default: () => [],
    },
    // Embedded: spanListProp came from a partial read.
    partialProp: {
      type: Boolean,
      default: false,
    },
    // Embedded: the span to select on open (e.g. the scored span).
    spanIdProp: {
      type: String,
      default: "",
    },
    startTimeProp: {
      type: Number,
      default: 0,
    },
    endTimeProp: {
      type: Number,
      default: 0,
    },
    correlatedLogStream: {
      type: String,
      default: "",
    },

    // UI visibility controls
    showBackButton: {
      type: Boolean,
      default: true,
    },
    showHeader: {
      type: Boolean,
      default: true,
    },
    showTimeline: {
      type: Boolean,
      default: true,
    },
    showLogStreamSelector: {
      type: Boolean,
      default: true,
    },
    showShareButton: {
      type: Boolean,
      default: true,
    },
    showCloseButton: {
      type: Boolean,
      default: true,
    },
    showExpandButton: {
      type: Boolean,
      default: false,
    },
    // The AI Observability drawer gets the standalone LLM actions and a link to the session.
    aiActions: {
      type: Boolean,
      default: false,
    },
    actionsTarget: {
      type: String,
      default: "",
    },
    compactActions: {
      type: Boolean,
      default: false,
    },
    hideSessionReplayButton: {
      type: Boolean,
      default: false,
    },
    // Correlation-specific props
    enableCorrelationLinks: {
      type: Boolean,
      default: false,
    },
    shortcutsActive: {
      type: Boolean,
      default: true,
    },
    // Only the routed Traces page has a listener for sendToAiChat; embeds leave this off.
    showAskAi: {
      type: Boolean,
      default: false,
    },
    // A host that must stay on its own page gets every link out of the trace in a new tab.
    openLinksInNewTab: {
      type: Boolean,
      default: false,
    },
    // A host off the Traces page names the trace stream itself: neither the URL nor the Traces page holds it.
    ownStreamName: {
      type: Boolean,
      default: false,
    },
    // A host off the Traces page opens on the default view and leaves the page's saved view alone.
    ignoreSavedTab: {
      type: Boolean,
      default: false,
    },
  },
  components: {
    AssistantSpark,
    OEmptyState,
    ShareButton,
    OPageHeader,
    FeatureLockExempt,
    LicenseDeniedState,
    OTag,
    TraceDetailsSidebar,
    TraceTree,
    TraceDAG,
    TraceHeader,
    TraceBrowserData,
    TraceErrorSpansMenu,
    FlameGraphView,
    ChartZoomControls,
    OToggleGroup,
    OToggleGroupItem,
    OButton,
    OBanner,
    ODrawer,
    OIcon,
    OSkeleton,
    ThreadView,
    TraceLanes,
    TraceScoreChips: defineAsyncComponent(
      () => import("@/enterprise/components/onlineEvals/TraceScoreChips.vue"),
    ),
    ChartRenderer: defineAsyncComponent(
      () => import("@/components/dashboards/panels/ChartRenderer.vue"),
    ),
    CodeQueryEditor: defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue")),
    OSpinner,
    OTooltip,
    OTruncatedText,
    OSearchInput,
    OSelect,
    OSwitch,
    ManualEvaluationDialog,
    TraceAnnotateMenu,
    AddToDatasetDrawer,
  },

  emits: ["searchQueryUpdated", "close", "spanSelected", "sendToAiChat"],
  setup(props, { emit }) {
    const serviceDetectionConfig = ref<ServiceDetectionConfig | null>(null);
    provide(TRACE_SERVICE_DETECTION_KEY, serviceDetectionConfig);
    const { resolveSpanIdentity } = useSpanServiceDetection(serviceDetectionConfig);

    const traceTree: any = ref([]);
    const spanMap: any = ref({});
    const initialTraceTab = (llm = false): TraceTabValue =>
      props.ignoreSavedTab
        ? llm
          ? DEFAULT_LLM_TRACE_TAB
          : DEFAULT_TRACE_TAB
        : loadTraceActiveTab(llm);
    const activeTab = ref<string>(initialTraceTab());
    const tabOrder = ref<TraceTabValue[]>(loadTraceTabOrder());
    const showCriticalPath = ref(loadTraceCriticalPath());
    const traceGraphView = ref<TraceGraphView>(loadTraceGraphView());
    const traceGraphSearch = ref("");
    const sidebarActiveTab = ref("attributes");

    const {
      searchObj,
      getUrlQueryParams,
      navigateToCorrelatedLogs,
      navigateToLogs,
      buildQueryDetails,
    } = useTraces();
    const { locked: correlationLocked } = useLicenseLock("correlation");
    const { locked: logsLocked, lockedReason: logsLockedReason } = useLicenseLock("logs");
    const { locked: tracesLocked } = useLicenseLock("traces");
    const licenseLockedView = computed(() => props.mode !== "embedded" && tracesLocked.value);

    const { loadKeyFields } = useServiceCorrelation();

    const baseTracePosition: any = ref({});
    const collapseMapping = shallowRef<Record<string, boolean>>({});
    const spanPositionList: any = ref([]);
    const splitterModel = ref(25);
    const timeRange: any = ref({ start: 0, end: 0 });
    let zoomWindow: { startUs: number; endUs: number } | undefined;
    const store = useStore();
    const { t } = useI18nTyped();
    const { getStreams } = useStreams(t);

    // Chart renderer ref for tooltip integration
    const chartRendererRef = ref<any>(null);
    // Recreating the chart drops the tree view's hover listeners, so fit re-attaches them.
    const {
      chartKey: traceGraphChartKey,
      zoomIn: zoomTraceGraphIn,
      zoomOut: zoomTraceGraphOut,
      fitToScreen: fitTraceGraph,
    } = useChartZoom(
      () => chartRendererRef.value?.chart,
      () => {
        setupTooltips();
      },
    );
    // The tree view's span sidebar; it owns the correlation lookup.
    const treeSidebarRef = ref<any>(null);

    // Tooltip lifecycle management
    let tooltipCleanup: (() => void) | null = null;
    let pendingTooltipSetup: ReturnType<typeof setTimeout> | null = null;

    // AI copilot context provider for trace details page
    const setupContextProvider = () => {
      const provider = createTracesContextProvider(searchObj, store);
      contextRegistry.register("traces", provider);
      contextRegistry.setActive("traces");
    };

    const cleanupContextProvider = () => {
      contextRegistry.unregister("traces");
      contextRegistry.setActive("");
    };

    const traceServiceMap: any = ref({});

    // Pattern View - new functionality
    const consolidatedPatterns = ref(new Map());
    const tracePathPatterns = ref(new Map());
    const { isDark: isDarkMode } = useTheme();

    // Set up pattern tree composable and visualization engine
    const { generateEChartsOptions } = createTreeVisualizationEngine();
    const {
      treeData: patternTreeData,
      getNodeLabel: getPatternNodeLabel,
      getNodeTooltip: getPatternNodeTooltip,
      getNodeErrorRate: getPatternNodeErrorRate,
    } = useTracePatternTree(consolidatedPatterns, isDarkMode, tracePathPatterns);
    const traceGraphTree = computed(() =>
      filterTraceTree(patternTreeData.value, traceGraphSearch.value),
    );

    // Computed chart options that switches between pattern and span views
    const traceServiceMapChartOptions = computed(() => {
      if (traceGraphView.value === "graph") {
        const graph = filterTraceServiceGraph(
          buildTraceServiceGraph(effectiveSpanList.value, t("traces.traceDetails.unknownService")),
          traceGraphSearch.value,
        );
        if (!graph.nodes.length) return { options: {}, notMerge: true };
        const chartWidth = chartRendererRef.value?.$el?.clientWidth || 1200;
        const network = convertServiceGraphToNetwork(
          graph,
          "force",
          new Map(),
          isDarkMode.value,
          undefined,
          // computeForceLayout subtracts ~330×310 of padding; smaller sizes yield NaN positions.
          Math.max(chartWidth, 800),
          Math.max(chartRendererRef.value?.$el?.clientHeight || 700, 500),
        );
        // ECharts fits node centres, not symbols, into the series box; inset by the largest radius.
        const inset = MAX_NETWORK_NODE_SYMBOL_SIZE / 2;
        const labelWidth = 120;
        // Label reserves are capped at a quarter of the width so narrow charts keep room for nodes.
        const labelReserve = (wanted: number) => Math.max(inset, Math.min(wanted, chartWidth / 4));
        const [graphSeries, ...otherSeries] = network.options.series;
        return {
          options: {
            ...network.options,
            series: [
              {
                ...graphSeries,
                top: inset,
                // A bottom label is centred on its node, so half its width plus the text stroke overhangs left.
                left: labelReserve(labelWidth / 2 + 4),
                // Edge nodes still get labels below or to their right, so reserve a text line and a label width.
                bottom: inset + 24,
                right: labelReserve(inset + labelWidth),
                label: { ...graphSeries.label, width: labelWidth, overflow: "truncate" },
                labelLayout: { hideOverlap: true },
              },
              ...otherSeries,
            ],
          },
          notMerge: true,
          lazyUpdate: true,
        };
      }
      // Pattern view - use new pattern-based visualization
      // Engine TreeNode makes errorRate/children optional while the pattern
      // callbacks (useTreeVisualization) require errorRate; adapt each call to
      // a compatible node (errorRate defaults to 0 — pattern nodes read only
      // name/value/metadata, never errorRate/children).
      const toPatternNode = (node: EngineTreeNode): PatternTreeNode => ({
        id: node.id,
        name: node.name,
        label: raw(node.label),
        value: node.value,
        errorRate: node.errorRate ?? 0,
        metadata: node.metadata,
      });
      const treeData = traceGraphTree.value;
      // ECharts' tree series throws on empty data and leaves the chart stuck until reload.
      if (!treeData.length) return { options: {}, notMerge: true };
      const chartOptions = generateEChartsOptions(
        {
          treeData,
          getNodeLabel: (node: EngineTreeNode) => getPatternNodeLabel(toPatternNode(node)),
          getNodeTooltip: (node: EngineTreeNode) => getPatternNodeTooltip(toPatternNode(node)),
          getNodeErrorRate: (node: EngineTreeNode) => getPatternNodeErrorRate(toPatternNode(node)),
          getNodeServiceColor: (node: EngineTreeNode) => getOrSetServiceColor(node.name),
        },
        {
          layoutType: "horizontal",
          isDarkMode: isDarkMode.value,
          nodeSize: "fixed",
        },
      );

      // The engine insets by a share of the width, which on a phone is less than half a node.
      const series = chartOptions.series.map((item: Record<string, unknown>) =>
        spanPanelCovers.value ? { ...item, left: 24, right: 110 } : item,
      );

      // Wrap in the format expected by ChartRenderer
      return {
        options: { ...chartOptions, series },
        notMerge: true,
        lazyUpdate: true,
      };
    });

    const traceGraphHasChart = computed(
      () => !!(traceServiceMapChartOptions.value.options as { series?: unknown }).series,
    );

    const spanDimensions = {
      height: 30,
      barHeight: 8,
      textHeight: 25,
      gap: 15,
      collapseHeight: "14",
      collapseWidth: 14,
      connectorPadding: 2,
      paddingLeft: 8,
      hConnectorWidth: 20,
      dotConnectorWidth: 6,
      dotConnectorHeight: 6,
    };
    const parentContainer = ref<HTMLElement | null>(null);
    // Below this the tree and an open span no longer fit side by side.
    const SPAN_PANEL_BESIDE_MIN_PX = 640;
    const paneWidth = ref(0);
    watch(parentContainer, (el, _prev, onCleanup) => {
      if (!el || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(([entry]) => {
        paneWidth.value = entry.contentRect.width;
      });
      observer.observe(el);
      onCleanup(() => observer.disconnect());
    });
    const isNarrowPane = computed(() => paneWidth.value > 0 && paneWidth.value < NARROW_PAGE_PX);
    const spanPanelCovers = computed(
      () => paneWidth.value > 0 && paneWidth.value < SPAN_PANEL_BESIDE_MIN_PX,
    );
    const traceScrollContainer = ref<HTMLElement | null>(null);
    // TraceTree's `scrollContainer` prop is under-declared (default: null, no
    // type → vue-tsc infers null | undefined). Forward the real element through
    // this boundary accessor; runtime value is unchanged.
    const scrollContainerForTree = computed(
      () => traceScrollContainer.value as unknown as null | undefined,
    );
    let parentHeight = ref(0);
    let currentHeight = 0;
    const updateHeight = async () => {
      await nextTick();
      if (parentContainer.value) {
        const newHeight = parentContainer.value.scrollHeight;
        if (currentHeight !== newHeight) {
          currentHeight = newHeight;
          parentHeight.value = currentHeight;
        }
      }
    };

    const { showErrorNotification } = useNotifications();

    const logStreams = ref<string[]>([]);

    const filteredStreamOptions = ref<string[]>([]);

    const router = useRouter();
    trackPendingNavigation(router);
    const openLinksInNewTab = toRef(props, "openLinksInNewTab");
    provideTraceLinksInNewTab(openLinksInNewTab);
    const navigate = traceNavigator(router, () => openLinksInNewTab.value);

    const traceDetails = ref({});

    // ── Filter-from-trace-details state ──────────────────────────────────────
    const areFiltersAdded = ref(false);
    const isStandaloneMode = computed(() => props.mode === "standalone");
    const showFilterPopover = ref(false);
    const localEditorValue = ref("");

    const addFilterFromSidebar = ({
      field,
      value,
      operator,
    }: {
      field: string;
      value: string;
      operator: "=" | "!=";
    }) => {
      const term = buildFilterTerm(quoteSqlIdentifierIfNeeded(field), value, operator);
      localEditorValue.value = applyFilterTerm(term, localEditorValue.value);
      areFiltersAdded.value = true;

      toast({
        variant: "success",
        message: t("traces.traceDetails.filterAdded", { field, operator, value }),
      });
    };

    const openFilterPopover = () => {
      showFilterPopover.value = true;
    };

    // A full view opened in a new browser tab starts with the default search mode, so the URL's tab wins.
    const originSearchTab = (): "traces" | "spans" => {
      const tab = router.currentRoute.value.query.tab;
      if (tab === "traces" || tab === "spans") return tab;
      // Only the traces and spans tabs run a search, so any other tab falls back to spans.
      return searchObj.meta.searchMode === "traces" ? "traces" : "spans";
    };

    const viewTracesWithQuery = (editorValue: string) => {
      searchObj.data.editorValue = editorValue;
      showFilterPopover.value = false;
      localEditorValue.value = "";
      areFiltersAdded.value = false;
      const query: any = cloneDeep(router.currentRoute.value.query);
      delete query.trace_id;
      delete query.span_id;
      if (searchObj.data.datetime.type === "relative") {
        query.period = searchObj.data.datetime.relativeTimePeriod;
      } else {
        query.from = searchObj.data.datetime.startTime.toString();
        query.to = searchObj.data.datetime.endTime.toString();
      }
      query.query = b64EncodeUnicode(editorValue);
      query["run-query"] = "true";
      query.tab = originSearchTab();
      navigate({ name: "traces", query });
    };

    const applyAndViewTraces = () => {
      viewTracesWithQuery(
        searchObj.data.editorValue
          ? searchObj.data.editorValue + " and " + localEditorValue.value
          : localEditorValue.value,
      );
    };
    // ─────────────────────────────────────────────────────────────────────────

    const traceChart = ref({
      data: [],
    });

    const ChartData: any = ref({});

    const OPERATION_COLUMN_PX = 460;
    let columnDragged = false;

    const { value: leftWidth, onMouseDown: startResize } = useResizer({
      direction: "horizontal",
      initialValue: OPERATION_COLUMN_PX,
      maxValue: () => (isNarrowPane.value ? paneWidth.value * 0.8 : Infinity),
      unit: "px",
      throttleMs: 50,
      onResize: () => {
        columnDragged = true;
      },
    });

    const TREE_MIN_PX = 200;
    const treeMaxPx = window.innerWidth * 0.8;
    const resizeTreeByKey = (event: KeyboardEvent) =>
      resizeByKey(event, leftWidth, {
        min: TREE_MIN_PX,
        max: treeMaxPx,
        step: 20,
        keys: ["ArrowLeft", "ArrowRight"],
      });

    // DAG panel resize state
    const DAG_MIN_PERCENT = 20;
    const DAG_MAX_PERCENT = 80;
    const { value: dagLeftWidth, onMouseDown: startDagResize } = useResizer({
      direction: "horizontal",
      initialValue: 50,
      minValue: DAG_MIN_PERCENT,
      maxValue: DAG_MAX_PERCENT,
      unit: "%",
      containerRef: parentContainer,
      throttleMs: 16,
    });
    const resizeDagByKey = (event: KeyboardEvent) =>
      resizeByKey(event, dagLeftWidth, {
        min: DAG_MIN_PERCENT,
        max: DAG_MAX_PERCENT,
        step: 5,
        keys: ["ArrowLeft", "ArrowRight"],
      });

    const spanList: any = computed(() => {
      return searchObj.data.traceDetails.spanList;
    });

    const isTimelineExpanded = ref(false);

    const selectedStreamsString = computed(() =>
      searchObj.data.traceDetails.selectedLogStreams.join(", "),
    );

    // Check if View Logs button should be disabled
    const isViewLogsDisabled = computed(() => {
      if (logsLocked.value) return true;
      // In non-enterprise mode with visible log stream selector, disable when no streams are selected
      return (
        config.isEnterprise !== "true" &&
        props.showLogStreamSelector &&
        searchObj.data.traceDetails.selectedLogStreams.length === 0
      );
    });

    // Current trace stream name for correlation
    const currentTraceStreamName = computed(() => {
      if (props.mode === "embedded" && props.ownStreamName) return props.streamNameProp;
      return (
        (router.currentRoute.value.query.stream as string) ||
        searchObj.data.stream.selectedStream.value ||
        ""
      );
    });

    const warmCacheModels = useWarmCacheModels(currentTraceStreamName, spanList);
    // The tree shows one trace, so a span id names its row.
    const cacheUses = computed(() => {
      const calls = (spanList.value || []).filter((s: any) => classify(s) === "llm_turn");
      const uses = classifyCacheUse(calls, warmCacheModels.value);
      return Object.fromEntries(
        calls.flatMap((s: any) => {
          const use = uses.get(spanKey(s));
          return use ? [[String(s.span_id), use]] : [];
        }),
      );
    });

    // Check if service streams feature is enabled
    const serviceStreamsEnabled = computed(() => {
      return store.state.zoConfig.service_streams_enabled !== false;
    });

    const rumPending = ref(false);
    const drawWaitsForRum = ref(false);
    const waitingRumSpans = shallowRef<Span[]>([]);
    const { lgUp, xl2Up, isMobile } = useBreakpoint();
    const browserDataShown = computed(
      () => waitingRumSpans.value.length > 0 || (rumPending.value && !drawWaitsForRum.value),
    );
    // Without a header the hint sits in the tab row, which can wrap for it; its space stays, so rows never jump.
    const browserDataSlot = ref(false);
    watch(browserDataShown, (shown) => {
      if (shown) browserDataSlot.value = true;
    });
    const browserDataBesideTabs = computed(() => !props.showHeader && browserDataShown.value);
    const browserDataInActions = computed(() => browserDataShown.value && !xl2Up.value);
    const shortHeaderIds = computed(
      () => hasLLMSpans.value || (browserDataInActions.value && lgUp.value),
    );

    // Gate and target share one span so the button never links to a session with nothing to play.
    const replaySpan = computed(() => resolveReplaySpan(spanList.value));
    const hasReplaySession = computed(() => replaySpan.value !== null);
    const { locked: rumLocked, lockedReason: rumLockedReason } = useLicenseLock("rum");

    // Computed properties for mode-based priority logic
    const effectiveTraceId = computed(() => {
      if (props.mode === "embedded") {
        return props.traceIdProp;
      }
      // Standalone mode - get from URL
      return (router.currentRoute.value.query.trace_id as string) || "";
    });

    const effectiveStreamName = computed(() => {
      if (props.mode === "embedded") {
        return props.streamNameProp;
      }
      // Standalone mode - get from URL
      return (
        (router.currentRoute.value.query.stream as string) ||
        searchObj.data.stream.selectedStream.value ||
        ""
      );
    });

    const effectiveTimeRange = computed(() => {
      if (props.mode === "embedded") {
        return {
          from: props.startTimeProp,
          to: props.endTimeProp,
        };
      }
      // Standalone mode - get from URL
      return resolveUrlTimeRange(
        router.currentRoute.value.query.from,
        router.currentRoute.value.query.to,
      );
    });

    const effectiveOrgIdentifier = computed(() => {
      if (props.mode === "embedded") {
        return store.state.selectedOrganization?.identifier;
      }
      // Standalone mode - get from URL (for sharing links)
      return (
        (router.currentRoute.value?.query?.org_identifier as string) ||
        store.state.selectedOrganization?.identifier
      );
    });

    // Check if we should fetch data or use provided span list
    const shouldFetchData = computed(() => {
      return (
        props.mode === "standalone" ||
        (props.mode === "embedded" && props.spanListProp.length === 0)
      );
    });

    const effectiveSpanList = computed(() => {
      if (props.mode === "embedded" && props.spanListProp.length > 0) {
        return props.spanListProp;
      }
      return searchObj.data.traceDetails.spanList;
    });

    // Use trace processing composable for FlameGraph
    // Pass traceTree (nested) instead of flat span list
    const treeForFlameGraph = computed(() => traceTree.value || []);
    const { flatSpans } = useTraceProcessing(treeForFlameGraph, spanMap, serviceDetectionConfig);

    // Calculate trace metadata for FlameGraph
    const traceMetadata = computed(() => {
      const spans = effectiveSpanList.value;
      if (!spans || spans.length === 0) return null;

      try {
        const bounds = spanTimeBounds(spans);
        if (!bounds) return null;
        const minStart = bounds.startNs;
        const maxEnd = bounds.endNs;
        const durationMs = (maxEnd - minStart) / 1000000; // Convert from nanoseconds to milliseconds

        return {
          duration_ms: durationMs,
          total_spans: spans.length,
          start_time: minStart,
          end_time: maxEnd,
        };
      } catch (e) {
        console.error("Error calculating trace metadata:", e);
        return null;
      }
    });

    // Check if the trace contains any LLM spans
    const hasLLMSpans = computed(() => {
      const spans = effectiveSpanList.value;
      if (!spans || spans.length === 0) return false;
      return spans.some((span: any) => isLLMTrace(span));
    });

    // With message capture off (the OTel default) the Thread would be empty.
    const hasLLMContent = computed(
      () => hasLLMSpans.value && effectiveSpanList.value.some((span: any) => hasLLMPayload(span)),
    );

    // Shared with the Thread view.
    const timeSteps = computed(() => attributeSteps(effectiveSpanList.value ?? []));
    const timeHeadlines = computed(() =>
      mergedHeadlines(headlineSteps(timeSteps.value), t, timeSteps.value),
    );
    // The lanes follow the trace kind until the user flips the switch.
    const lanesOverride = ref<boolean | null>(null);
    const showLanes = computed(() => lanesOverride.value ?? hasLLMSpans.value);

    const hasPreviewableSpans = computed(() => {
      const spans = effectiveSpanList.value;
      if (!spans || spans.length === 0) return false;
      return spans.some((span: Record<string, unknown>) => hasTracePreview(span));
    });

    // Computed properties for new header
    const errorSpans = computed(() => errorSpansDeepestFirst(effectiveSpanList.value ?? []));

    const traceStartTime = computed(() => {
      const spans = effectiveSpanList.value;
      if (!spans || spans.length === 0) return 0;
      return spanTimeBounds(spans)?.startNs ?? 0;
    });

    const traceEvaluationRange = computed(() => {
      const bounds = spanTimeBounds(effectiveSpanList.value ?? []);
      if (bounds) {
        // Raw nanosecond timestamps exceed JavaScript's exact integer range.
        // A one-microsecond guard on each side prevents rounding from excluding
        // the boundary spans while keeping the worker window trace-specific.
        return {
          startTime: Math.max(0, Math.floor(bounds.startNs / 1_000) - 1),
          endTime: Math.ceil(bounds.endNs / 1_000) + 1,
        };
      }
      return {
        startTime: effectiveTimeRange.value.from,
        endTime: effectiveTimeRange.value.to,
      };
    });

    // The run's judge scores belong to LLM traces, and only enterprise records them.
    const metaRow = ref<HTMLElement | null>(null);
    // Labelled actions are an LLM-trace layout; other traces keep main's icon-only row.
    const standaloneCompact = computed(() => !hasLLMSpans.value || !xl2Up.value);
    const standaloneActionSize = computed<ButtonSize>(() => {
      if (!hasLLMSpans.value) return "icon-xs";
      return standaloneCompact.value ? "icon-toolbar" : "sm-toolbar";
    });

    const showRunScores = computed(
      () =>
        hasLLMSpans.value &&
        (config.isEnterprise === "true" || config.isCloud === "true") &&
        Boolean(effectiveTraceId.value) &&
        traceEvaluationRange.value.startTime > 0,
    );

    const canManualEvaluate = computed(() => {
      const range = traceEvaluationRange.value;
      return (
        (props.mode === "standalone" || props.aiActions) &&
        hasPreviewableSpans.value &&
        (config.isEnterprise === "true" || config.isCloud === "true") &&
        Boolean(store.state.zoConfig?.online_evals_enabled) &&
        Boolean(effectiveOrgIdentifier.value) &&
        Boolean(effectiveStreamName.value) &&
        Boolean(effectiveTraceId.value) &&
        Number.isFinite(range.startTime) &&
        range.startTime > 0 &&
        Number.isFinite(range.endTime) &&
        range.endTime > range.startTime
      );
    });

    const manualEvaluationOpen = ref(false);
    const manualEvaluationTarget = ref<ManualEvaluationTarget | null>(null);

    const openTraceEvaluation = () => {
      const range = traceEvaluationRange.value;
      manualEvaluationTarget.value = {
        targetScope: "trace",
        targetId: effectiveTraceId.value,
        traceId: effectiveTraceId.value,
        sessionId: resolveSessionId(effectiveSpanList.value) || undefined,
        ...range,
      };
      manualEvaluationOpen.value = true;
    };

    const openSpanEvaluation = (span: Record<string, unknown>) => {
      const startNs = Number(span.start_time);
      const endNs = Number(span.end_time);
      const range =
        Number.isFinite(startNs) && Number.isFinite(endNs) && endNs > startNs
          ? {
              startTime: Math.max(0, Math.floor(startNs / 1_000) - 1),
              endTime: Math.ceil(endNs / 1_000) + 1,
            }
          : traceEvaluationRange.value;
      manualEvaluationTarget.value = {
        targetScope: "span",
        targetId: String(span.span_id ?? ""),
        traceId: String(span.trace_id ?? effectiveTraceId.value),
        sessionId:
          String(
            span.session_id ??
              span.gen_ai_conversation_id ??
              resolveSessionId(effectiveSpanList.value) ??
              "",
          ) || undefined,
        ...range,
      };
      manualEvaluationOpen.value = true;
    };

    const updateManualEvaluationOpen = (open: boolean) => {
      manualEvaluationOpen.value = open;
      if (!open) manualEvaluationTarget.value = null;
    };

    // ── Annotate / Dataset (Phase 2.5 Annotate) ──
    // The non-edition half of the old combined gate — same conditions minus
    // the online-eval flag, since queuing a trace for human review doesn't
    // require the eval engine. Drives the header buttons' VISIBILITY so a
    // locked edition still shows them, just disabled.
    const canAnnotateContext = computed(() => {
      const range = traceEvaluationRange.value;
      return (
        (props.mode === "standalone" || props.aiActions) &&
        // Queue and dataset routes exist only with the eval engine on; a locked edition still gets the upsell.
        (!queuesAccess.value.allowed || Boolean(store.state.zoConfig?.online_evals_enabled)) &&
        Boolean(effectiveOrgIdentifier.value) &&
        Boolean(effectiveStreamName.value) &&
        Boolean(effectiveTraceId.value) &&
        Number.isFinite(range.startTime) &&
        range.startTime > 0
      );
    });
    // Annotating a trace is the same capability as queuing it into AI
    // Observability's review Queues, so it shares that gate.
    const queuesAccess = useLockedAffordance("queues");
    // The Logs and metrics lanes ride on the correlation service.
    const correlationAccess = useLockedAffordance("correlation");
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
    // Fully resolved — used wherever the OLD hide-entirely boolean fed a
    // downstream prop (e.g. the sidebar's own annotate buttons), which must
    // stay hidden rather than render unlocked-looking controls it can't lock itself.
    const canAnnotate = computed(() => canAnnotateContext.value && queuesAccess.value.allowed);

    const datasetOpen = ref(false);
    const datasetTarget = ref<DatasetTarget | null>(null);

    /** Span start in nanoseconds; spans without one sort last. */
    const startNsOf = (span: Record<string, unknown>): number => {
      const ns = Number(span?.start_time);
      return Number.isFinite(ns) ? ns : Number.POSITIVE_INFINITY;
    };

    /** The trace's input is the EARLIEST previewable LLM call, matching how the
     *  server hydrates it (first by timestamp) — array order would preview a
     *  different call's input than the one the golden ends up carrying. */
    const earliestPreviewableSpan = (): Record<string, unknown> | undefined => {
      const candidates = (effectiveSpanList.value ?? []).filter((span: Record<string, unknown>) =>
        hasTracePreview(span),
      );
      if (!candidates.length) return undefined;
      return candidates.reduce(
        (earliest: Record<string, unknown>, span: Record<string, unknown>) =>
          startNsOf(span) < startNsOf(earliest) ? span : earliest,
      );
    };

    /** The LLM input as text, for the read-only preview in the dataset drawer. */
    const inputPreviewOf = (span: Record<string, unknown> | undefined): string | undefined => {
      const value = span?.gen_ai_input_messages;
      if (value == null) return undefined;
      return typeof value === "string" ? value : JSON.stringify(value);
    };

    const traceTarget = (): DatasetTarget => ({
      refType: "trace",
      refId: effectiveTraceId.value,
      refTraceStartTime: traceEvaluationRange.value.startTime,
      inputPreview: inputPreviewOf(earliestPreviewableSpan()),
    });

    /** A span's own start time in µs (start_time is ns), widened by 1µs so an
     *  inclusive lower-bound search can't exclude the span itself. Falls back to
     *  the trace window when the span carries no usable start. */
    const spanTarget = (span: Record<string, unknown>): DatasetTarget => {
      const startNs = Number(span.start_time);
      return {
        refType: "span",
        refId: String(span.span_id ?? ""),
        refTraceId: String(span.trace_id ?? effectiveTraceId.value),
        refTraceStartTime: Number.isFinite(startNs)
          ? Math.max(0, Math.floor(startNs / 1_000) - 1)
          : traceEvaluationRange.value.startTime,
        inputPreview: inputPreviewOf(span),
      };
    };

    const openTraceDataset = () => {
      if (!queuesAccess.value.allowed) {
        openUpgradeDialog();
        return;
      }
      datasetTarget.value = traceTarget();
      datasetOpen.value = true;
    };

    const openSpanDataset = (span: Record<string, unknown>) => {
      datasetTarget.value = spanTarget(span);
      datasetOpen.value = true;
    };

    const updateDatasetOpen = (open: boolean) => {
      datasetOpen.value = open;
      if (!open) datasetTarget.value = null;
    };

    /** Which tabs this trace can show, independent of ordering. */
    const isTraceTabVisible = (value: TraceTabValue) => {
      switch (value) {
        // DAG and Thread only make sense for traces containing LLM spans.
        case "dag":
          return hasLLMSpans.value;
        // Thread view — chat-style projection of LLM turns and tool calls —
        // is additionally gated on the VITE_SHOW_LLM_UI env flag.
        case "thread":
          return config.showLLMUI !== "false" && hasLLMSpans.value;
        default:
          return true;
      }
    };

    /**
     * The tab bar, in the user's order, filtered to what this trace supports.
     * `tabOrder` keeps hidden tabs in place so a user's arrangement survives
     * moving between traces that do and don't have LLM spans.
     */
    const traceTabs = computed(() =>
      tabOrder.value
        .filter(isTraceTabVisible)
        .map((value) => TRACE_TAB_DEFS.find((tab) => tab.value === value)!),
    );

    /**
     * Applies a drag-reorder reported by OToggleGroup and persists the result.
     * Indices are resolved against the full order (including hidden tabs) so
     * the moved tab lands adjacent to its drop target either way.
     */
    const onTabReorder = ({
      from,
      to,
      before = true,
    }: {
      from: string;
      to: string;
      before?: boolean;
    }) => {
      if (from === to) return;
      const order = [...tabOrder.value];
      const fromIdx = order.indexOf(from as TraceTabValue);
      if (fromIdx === -1) return;

      const [moved] = order.splice(fromIdx, 1);
      // Recompute the target index after removal, then insert on the chosen side.
      let toIdx = order.indexOf(to as TraceTabValue);
      if (toIdx === -1) return;
      if (!before) toIdx += 1;
      order.splice(toIdx, 0, moved);

      tabOrder.value = order;
      try {
        localStorage.setItem(LS_TRACE_TAB_ORDER_KEY, JSON.stringify(order));
      } catch {
        // Storage unavailable (private mode / quota) — order still applies for
        // this session, it just won't survive a reload.
      }
    };

    /**
     * A persisted tab can be invalid for the trace being opened — e.g. the user
     * last viewed "thread" on an LLM trace and then opens a plain HTTP trace.
     * Fall back to the default view rather than rendering an empty body.
     */
    // Once the spans say whether this trace has a conversation, open that kind's tab.
    watch(
      hasLLMContent,
      (llm) => {
        activeTab.value = initialTraceTab(llm);
      },
      { immediate: true, flush: "sync" },
    );

    watch(
      traceTabs,
      (tabs) => {
        if (!tabs.length) return;
        if (tabs.some((tab) => tab.value === activeTab.value)) return;
        activeTab.value = tabs.some((tab) => tab.value === DEFAULT_TRACE_TAB)
          ? DEFAULT_TRACE_TAB
          : tabs[0].value;
      },
      { immediate: true },
    );

    const showTraceDetails = ref(false);
    const currentIndex = ref(0);
    const searchResults = ref(0);
    const searchQuery = ref("");

    // The match counter only shows for a typed query, so an empty search leaves room for the tab labels at a narrower width.
    const searchNavShown = computed(() => Boolean(searchQuery.value));
    // Keep equal to the `@max-[..]/tabs:hidden` label breakpoints in the template.
    const VIEW_TAB_LABELS_MIN_PX = 888;
    const VIEW_TAB_LABELS_WITH_SEARCH_NAV_MIN_PX = 992;
    const VIEW_TAB_BROWSER_DATA_PX = 184;
    const viewTabsBar = ref<HTMLElement | null>(null);
    const viewTabsWidth = ref<number | null>(null);
    watch(viewTabsBar, (el, _prev, onCleanup) => {
      if (!el || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(([entry]) => {
        viewTabsWidth.value = entry.contentRect.width;
      });
      observer.observe(el);
      onCleanup(() => observer.disconnect());
    });
    const viewTabsIconOnly = computed(() => {
      if (viewTabsWidth.value === null) return false;
      const min =
        (searchNavShown.value ? VIEW_TAB_LABELS_WITH_SEARCH_NAV_MIN_PX : VIEW_TAB_LABELS_MIN_PX) +
        (browserDataBesideTabs.value ? VIEW_TAB_BROWSER_DATA_PX : 0);
      return viewTabsWidth.value < min;
    });

    const handleSearchQueryChange = (value: any) => {
      searchQuery.value = value;
    };
    const traceTreeRef = ref<InstanceType<typeof TraceTree> | null>(null);
    const nextMatch = () => {
      if (!traceTreeRef.value) {
        console.warn("TraceTree component reference not found");
        return;
      }
      if (traceTreeRef.value) {
        traceTreeRef.value.nextMatch();
      }
    };
    const prevMatch = () => {
      if (!traceTreeRef.value) {
        console.warn("TraceTree component reference not found");
        return;
      }
      if (traceTreeRef.value) {
        traceTreeRef.value.prevMatch();
      }
    };
    const handleSearchEnter = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (!traceTreeRef.value || !searchResults.value) return;
      if (event.shiftKey) prevMatch();
      else nextMatch();
    };
    const handleIndexUpdate = (newIndex: any) => {
      currentIndex.value = newIndex; // Update the parent's state with the child's emitted value
    };
    const handleSearchResult = (newIndex: any) => {
      searchResults.value = newIndex; // Update the parent's state with the child's emitted value
    };
    // Watch for changes in searchQuery

    const loadRouteTrace = () => {
      resetTraceDetails();
      setupTraceDetails();
      if (props.mode === "embedded") return;
      // Before the spans arrive, so the address keeps its span until they are checked for it.
      followRouteSpan(router.currentRoute.value.query.span_id as string | undefined);
    };

    onBeforeMount(loadRouteTrace);

    watch(
      () => router.currentRoute.value.name,
      (curr, prev) => {
        if (prev === "logs" && curr === "traceDetails") {
          searchObj.meta.redirectedFromLogs = true;
        } else {
          searchObj.meta.redirectedFromLogs = false;
        }
      },
    );

    // A span link, Back and Forward change the URL's trace or span without remounting this page.
    watch(
      () => {
        const { trace_id, span_id } = router.currentRoute.value.query;
        return [trace_id, span_id] as [string | undefined, string | undefined];
      },
      ([traceId, spanId], [previousTraceId]) => {
        const route = router.currentRoute.value;
        if (props.mode !== "standalone" || route.name !== "traceDetails" || !traceId) return;
        if (traceId !== previousTraceId) loadRouteTrace();
        else followRouteSpan(spanId);
      },
    );

    // Watch for external span list changes in embedded mode
    watch(
      () => props.spanListProp,
      (newSpanList) => {
        if (props.mode === "embedded" && newSpanList.length > 0) {
          // spanList is never[] in useTraces state; widen container to accept spans.
          (searchObj.data.traceDetails as { spanList: unknown[] }).spanList = newSpanList;
          updateSelectedServices();
          buildTracesTree();
        }
      },
      { deep: true },
    );

    watch([() => props.traceIdProp, () => props.streamNameProp], ([newTraceId]) => {
      if (props.mode === "embedded" && newTraceId && shouldFetchData.value) {
        retryEmbeddedLoad();
      }
    });

    // Moving within the same trace changes only spanIdProp, which the trace watcher misses.
    watch(
      () => props.spanIdProp,
      (newSpanId) => {
        if (props.mode !== "embedded" || !newSpanId) return;
        if (newSpanId !== selectedSpanId.value) updateSelectedSpan(newSpanId);
      },
    );

    const askAiVisible = computed(
      () => props.showAskAi && config.isEnterprise === "true" && !!store.state.zoConfig.ai_enabled,
    );

    const relayToAiChat = (payload: AiChatHandoff) => emit("sendToAiChat", payload);

    const explainTrace = () => {
      const trace = searchObj.data.traceDetails.selectedTrace;
      const criticalPath = computeCriticalPathForRoots(traceTree.value.map(toCriticalPathNode));
      relayToAiChat(
        buildTraceAiPayload(t, {
          spans: effectiveSpanList.value,
          criticalPathSpanIds: criticalPath.map((section) => section.spanId),
          rootOperation: String(traceTree.value[0]?.operationName ?? ""),
          traceId: effectiveTraceId.value,
          stream: currentTraceStreamName.value,
          traceStartTime: Number(trace?.trace_start_time) || 0,
          traceEndTime: Number(trace?.trace_end_time) || 0,
        }),
      );
    };

    const setShowCriticalPath = (value: unknown) => {
      showCriticalPath.value = value === true;
      try {
        localStorage.setItem(LS_TRACE_CRITICAL_PATH_KEY, String(showCriticalPath.value));
      } catch {
        // Storage unavailable — the toggle still applies for this session.
      }
    };

    const setTraceGraphView = (value: boolean | AcceptableValue | AcceptableValue[]) => {
      traceGraphView.value = value === "graph" ? "graph" : "tree";
      try {
        localStorage.setItem(LS_TRACE_GRAPH_VIEW_KEY, traceGraphView.value);
      } catch {
        // Storage unavailable — the view still applies for this session.
      }
      setupTooltips();
    };

    const updateActiveTab = (value: boolean | AcceptableValue | AcceptableValue[]) => {
      const tab = String(value);
      activeTab.value = tab;
      // Remember the last view so reopening a trace lands where the user left
      // off, rather than resetting to the default every time. A host that
      // ignores the saved view must not overwrite it either.
      try {
        if (!props.ignoreSavedTab) {
          localStorage.setItem(
            hasLLMContent.value ? LS_LLM_TRACE_ACTIVE_TAB_KEY : LS_TRACE_ACTIVE_TAB_KEY,
            tab,
          );
        }
      } catch {
        // Storage unavailable — selection still applies for this session.
      }
      if (tab === "map") {
        setupTooltips();
      }
    };

    const setupTooltips = async () => {
      // Cleanup existing tooltips
      if (tooltipCleanup) {
        tooltipCleanup();
        tooltipCleanup = null;
      }
      if (pendingTooltipSetup) {
        clearTimeout(pendingTooltipSetup);
        pendingTooltipSetup = null;
      }
      // Graph View draws ECharts' own tooltips; the custom tree tooltip would overlay them.
      if (traceGraphView.value !== "tree") return;

      await nextTick();
      // 300ms delay matches Service Graph tooltip setup timing
      pendingTooltipSetup = setTimeout(() => {
        pendingTooltipSetup = null;
        // The view or tab may have changed during the delay.
        if (traceGraphView.value !== "tree" || activeTab.value !== "map") return;
        const chart = chartRendererRef.value?.chart;
        if (chart) {
          const { setupTraceNodeTooltips } = createTreeVisualizationEngine();
          // Tooltip setup never calls getNodeLabel, so it is omitted here.
          tooltipCleanup = setupTraceNodeTooltips(
            chart,
            {
              // A getter, so a hover resolves its tree path in the tree the chart draws now, even after a search.
              get treeData() {
                return traceGraphTree.value;
              },
              getNodeTooltip: getPatternNodeTooltip,
              getNodeErrorRate: getPatternNodeErrorRate,
            } as TreeVisualizationData,
            isDarkMode.value,
          );
        }
      }, 300);
    };

    const loadFailure = ref<TraceLoadFailure | null>(null);

    const resetTraceDetails = () => {
      resetPaging();
      loadFailure.value = null;
      zoomWindow = undefined;
      treeBuildPending = false;
      traceTree.value = [];
      spanMap.value = {};
      spanPositionList.value = [];
      collapseMapping.value = {};
      traceServiceMap.value = {};
      consolidatedPatterns.value = new Map();
      tracePathPatterns.value = new Map();
      traceChart.value.data = [];
      ChartData.value = {};
      hoveredSpanId.value = "";
      searchQuery.value = "";
      searchResults.value = 0;
      currentIndex.value = 0;
      traceGraphSearch.value = "";
      areFiltersAdded.value = false;
      showFilterPopover.value = false;
      localEditorValue.value = "";
      showTraceDetails.value = false;
      updateDatasetOpen(false);
      updateManualEvaluationOpen(false);
      pendingSidebarTab.value = null;
      markerEventsSpanId.value = null;
      focusedEventIndex.value = null;
      logsAtUs.value = null;
      sidebarActiveTab.value = "attributes";
      searchObj.data.traceDetails.showSpanDetails = false;
      searchObj.data.traceDetails.selectedSpanId = "";
      // Selection is being cleared — cancel any live scroll targeting it.
      traceTreeRef.value?.cancelScroll?.();
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: "",
        trace_start_time: 0,
        trace_end_time: 0,
      };
      searchObj.data.traceDetails.spanList = [];
      searchObj.data.traceDetails.isLoadingTraceDetails = false;
      searchObj.data.traceDetails.isLoadingTraceMeta = false;
    };

    // Helper to extract service names from span list
    const extractServiceNames = (spans: any[]) => {
      const serviceMap = new Map<string, number>();
      spans.forEach((span) => {
        const service = span.service_name;
        serviceMap.set(service, (serviceMap.get(service) || 0) + 1);
      });

      return Array.from(serviceMap.entries()).map(([service_name, count]) => ({
        service_name,
        count,
      }));
    };

    const loadLogStreams = async () => {
      const generation = loadGeneration;
      return getStreams("logs", false)
        .then((res: any) => {
          if (generation !== loadGeneration) return;
          logStreams.value = res.list.map((option: any) => option.name);
          filteredStreamOptions.value = JSON.parse(JSON.stringify(logStreams.value));

          if (!searchObj.data.traceDetails.selectedLogStreams.length) {
            // Check if log_stream query parameter exists (from correlation navigation)
            const logStreamQueryValue = router.currentRoute.value.query.log_stream;
            const logStreamFromQuery = Array.isArray(logStreamQueryValue)
              ? logStreamQueryValue[0]
              : logStreamQueryValue;

            if (logStreamFromQuery && logStreams.value.includes(logStreamFromQuery)) {
              // Auto-select the correlated log stream from query parameter
              searchObj.data.traceDetails.selectedLogStreams.push(logStreamFromQuery);
            } else if (logStreams.value.length === 1) {
              // Default: select the first available log stream
              searchObj.data.traceDetails.selectedLogStreams.push(logStreams.value[0]);
            }
          }
        })
        .catch(() => Promise.reject())
        .finally(() => {});
    };

    const setupTraceDetails = async () => {
      showTraceDetails.value = false;
      searchObj.data.traceDetails.showSpanDetails = false;
      searchObj.data.traceDetails.selectedSpanId = "";
      // Cancel any scroll left over from a previous trace before (re)loading.
      traceTreeRef.value?.cancelScroll?.();

      // If embedded mode with span list provided, skip fetching
      if (props.mode === "embedded" && props.spanListProp.length > 0) {
        // Use provided span list directly
        // spanList is never[] in useTraces state; widen container to accept spans.
        (searchObj.data.traceDetails as { spanList: unknown[] }).spanList = props.spanListProp;

        // Set up minimal trace metadata from span list
        if (props.spanListProp.length > 0) {
          const firstSpan = props.spanListProp[0];
          const serviceNames = extractServiceNames(props.spanListProp);
          const traceWindow = spanWindowUs(props.spanListProp);
          (searchObj.data.traceDetails.selectedTrace as any) = {
            trace_id: props.traceIdProp || firstSpan.trace_id,
            trace_start_time: traceWindow?.start ?? 0,
            trace_end_time: traceWindow?.end ?? 0,
            service_name: serviceNames,
            services: {},
          };
        }

        updateSelectedServices();
        buildTracesTree();

        // Load log streams
        await loadLogStreams();
        return;
      }

      // The route-locked page shows its locked view; the details call would only 403.
      if (licenseLockedView.value) return;
      // RUM needs the log stream list, but native spans can render without it.
      searchObj.data.traceDetails.isLoadingTraceDetails = true;
      logStreamsReady = loadLogStreams().catch(() => {});
      const timeRange = effectiveTimeRange.value;
      await getTraceDetails({
        stream: effectiveStreamName.value,
        trace_id: effectiveTraceId.value,
        from: timeRange.from,
        to: timeRange.to,
      });
    };

    onMounted(async () => {
      setupContextProvider();

      if (
        props.mode === "embedded" &&
        props.spanIdProp &&
        !searchObj.data.traceDetails.selectedSpanId
      ) {
        updateSelectedSpan(props.spanIdProp);
        if (spanList.value.length > 0 && !spanMap.value[props.spanIdProp]) restoreSelection();
      }

      const keyFields: KeyFieldsConfig = await loadKeyFields();
      // The config is org-wide, so a trace switch while it loads must not drop it.
      if (unmounting) return;
      serviceDetectionConfig.value = keyFields["traces"]?.service_detection ?? null;
      nextTick(() => {
        updateHeight();
      });
    });

    onUnmounted(() => {
      cleanupContextProvider();

      // Tooltip cleanup
      if (pendingTooltipSetup) {
        clearTimeout(pendingTooltipSetup);
        pendingTooltipSetup = null;
      }
      if (tooltipCleanup) {
        tooltipCleanup();
        tooltipCleanup = null;
      }
    });

    const selectedSpanId = computed<string | undefined>(() => {
      // Child props declare String (string | undefined); the store keeps null —
      // normalize null → undefined (truthy/equality checks are unchanged).
      return searchObj.data.traceDetails.selectedSpanId ?? undefined;
    });

    const hoveredSpanId = ref("");
    const effectiveSpanId = computed(() => hoveredSpanId.value || selectedSpanId.value);
    const isSidebarOpen = computed(() => {
      if (!searchObj.data.traceDetails.showSpanDetails) return false;
      const activeId = effectiveSpanId.value;
      return Boolean(activeId && spanMap.value[activeId]);
    });

    // The open span lies over the trace, so Tab must not reach the rows under it.
    const isTraceCovered = computed(
      () =>
        spanPanelCovers.value &&
        isSidebarOpen.value &&
        Boolean(selectedSpanId.value || showTraceDetails.value),
    );

    // A narrow pane shares its width between the names and the bars, or gives an open span the larger part.
    watch(
      [
        paneWidth,
        () => Boolean(isSidebarOpen.value && (selectedSpanId.value || showTraceDetails.value)),
      ],
      ([width, spanOpen]) => {
        if (!width) return;
        const wanted = columnDragged ? leftWidth.value : OPERATION_COLUMN_PX;
        const share = columnDragged ? 0.8 : spanOpen ? 0.4 : 0.55;
        leftWidth.value = isNarrowPane.value ? Math.min(wanted, Math.round(width * share)) : wanted;
      },
    );

    const parentOperationOf = (spanId: string | null | undefined): string | undefined => {
      const parentId = spanId ? spanMap.value[spanId]?.reference_parent_span_id : undefined;
      const parent = parentId ? spanMap.value[parentId] : undefined;
      return parent?.operation_name ? String(parent.operation_name) : undefined;
    };

    /**
     * A sidebar tab requested explicitly by an interaction, as opposed to the
     * default the watcher below picks. Keyed to the span it was requested for
     * and drained on every watcher fire, so a request that is never consumed
     * (e.g. re-clicking a marker on the already-selected span, which does not
     * change `selectedSpanId` and so never reaches this watcher) cannot
     * outlive the selection it belonged to and hijack a later, unrelated one.
     *
     * The watcher runs on the flush after `selectedSpanId` changes, i.e. after
     * the handler that changed it has returned — so a handler cannot simply
     * assign `sidebarActiveTab` and expect it to survive. Recording the intent
     * here removes the ordering question entirely: whichever runs first, the
     * explicit tab wins and the default is skipped.
     */
    const pendingSidebarTab = ref<{ spanId: string; tab: string } | null>(null);

    /**
     * The span whose Events tab was opened by a marker click.
     *
     * A marker-driven Events view belongs to one span — navigating to another
     * span should fall back to that span's default tab. A manually chosen tab
     * is different: like every other tab, it persists across span navigation.
     * Comparing `sidebarActiveTab` to "events" cannot tell the two apart,
     * because the Events tab is always present and always selectable by hand.
     */
    const markerEventsSpanId = ref<string | null>(null);

    // Set the default sidebar tab on the first span selection,
    // and re-evaluate when the current tab no longer exists for the new span
    // (e.g. moving from LLM span with "preview" to a non-LLM span).
    watch(selectedSpanId, (newSpanId, oldSpanId) => {
      hoveredSpanId.value = "";
      // Drain first, always: a request that was never consumed must not
      // survive to hijack the next selection.
      const pending = pendingSidebarTab.value;
      pendingSidebarTab.value = null;
      if (pending?.tab !== "correlated-logs") logsAtUs.value = null;

      // A marker-driven Events view is scoped to its own span. Once the
      // selection moves elsewhere it no longer applies, so retire it and let
      // the default apply — but only for a view a marker opened, never for a
      // tab the user chose by hand.
      const leavingMarkerEvents =
        markerEventsSpanId.value !== null && markerEventsSpanId.value !== newSpanId;
      if (leavingMarkerEvents) markerEventsSpanId.value = null;

      if (!newSpanId || !spanMap.value[newSpanId]) return;

      if (pending && pending.spanId === newSpanId) {
        sidebarActiveTab.value = pending.tab;
        return;
      }

      const canPreview = hasTracePreview(spanMap.value[newSpanId]);
      if (
        !oldSpanId ||
        leavingMarkerEvents ||
        (sidebarActiveTab.value === "preview" && !canPreview) ||
        (sidebarActiveTab.value === "issues" &&
          !traceIssueList.value.some((i) => i.evidence.includes(newSpanId)))
      ) {
        sidebarActiveTab.value = canPreview ? "preview" : "attributes";
      }
    });

    const onHoverSpan = (spanId: string) => {
      hoveredSpanId.value = spanId;
    };
    const onUnhoverSpan = () => {
      hoveredSpanId.value = "";
    };

    // A second write cancels one still in flight, so it starts from that one's query.
    let pendingUrlQuery: LocationQueryRaw | null = null;
    const urlQuery = (): LocationQueryRaw => pendingUrlQuery ?? router.currentRoute.value.query;

    const updateUrlQueryParams = (newParams: any) => {
      // Embedded on another page (an AI Observability drawer): its URL is not ours.
      if (props.mode === "embedded") return;
      const query = { ...urlQuery(), ...newParams };
      pendingUrlQuery = query;
      void Promise.resolve(router.replace({ query })).finally(() => {
        if (pendingUrlQuery === query) pendingUrlQuery = null;
      });
    };

    // The span the address names while its data can still arrive. The newest link sets it; a selection,
    // a close or another trace clears it. Only this span opens by itself, see settleAwaitedSpan.
    const awaitedSpanId = ref<string | null>(null);

    const openSpanId = () => {
      const selected = isSidebarOpen.value ? selectedSpanId.value : undefined;
      return selected && spanMap.value[selected] ? selected : undefined;
    };

    const syncSpanToUrl = () => {
      const onPage = router.currentRoute.value.name === "traceDetails";
      // An empty span list is a load in progress, when the linked span is not known yet.
      if (!onPage || isLeavingRoute("traceDetails") || !spanList.value?.length) return;
      const open = openSpanId();
      if (awaitedSpanId.value || open === urlQuery().span_id) return;
      updateUrlQueryParams({ span_id: open });
    };

    // A later page counts before the reader asks for it, and still after it failed to load.
    const canSpansArrive = () =>
      !spanList.value?.length || rumPending.value || isLoadingMoreSpans.value || hasMoreSpans.value;

    // Runs after our own writes too, where the address already names the open span.
    const followRouteSpan = (spanId: string | undefined) => {
      const isKnown = Boolean(spanId && (spanMap.value[spanId] || isWaitingRumSpan(spanId)));
      awaitedSpanId.value =
        spanId && spanId !== openSpanId() && (isKnown || canSpansArrive()) ? spanId : null;
      settleAwaitedSpan();
      syncSpanToUrl();
    };

    const { fetchRumEventsForTrace, formatRumEventsAsSpans } = useRumSpanBuilder(
      logStreams,
      searchObj,
      t,
    );

    // Keyset paging of the details endpoint: native and RUM spans are kept apart and merged per page.
    const hasMoreSpans = ref(false);
    const isPartialTrace = ref(false);
    const isLoadingMoreSpans = ref(false);
    const loadedSpanCount = ref(0);
    const spanPageSize = ref(0);
    let nextAfter: { start_time: string; span_id: string } | null = null;
    // Bumped by every load and reset, so a late page for an earlier trace is dropped.
    let loadGeneration = 0;
    let unmounting = false;
    let loadController: AbortController | undefined;
    let logStreamsReady: Promise<void>;
    // The span list is shared state, so a page still in flight must not land after this view goes.
    onBeforeUnmount(() => {
      unmounting = true;
      loadGeneration++;
      loadController?.abort();
    });
    if (props.mode === "standalone") {
      watch([isSidebarOpen, selectedSpanId, spanList, awaitedSpanId], syncSpanToUrl);
    }
    let pagedTrace: any = null;
    let nativeSpans: any[] = [];
    let rumSpans: any[] = [];
    let firstPageSpanIds = new Set<string>();
    let rumEnrichmentRan = false;

    const resetPaging = () => {
      loadGeneration++;
      loadController?.abort();
      loadController = undefined;
      rumPending.value = false;
      waitingRumSpans.value = [];
      browserDataSlot.value = false;
      drawWaitsForRum.value = false;
      pagedTrace = null;
      nativeSpans = [];
      rumSpans = [];
      firstPageSpanIds = new Set();
      rumEnrichmentRan = false;
      awaitedSpanId.value = null;
      nextAfter = null;
      hasMoreSpans.value = false;
      isPartialTrace.value = false;
      isLoadingMoreSpans.value = false;
      loadedSpanCount.value = 0;
      spanPageSize.value = 0;
    };

    const appendSpanPage = (page: any) => {
      const seen = new Set(nativeSpans.map((span) => span.span_id));
      for (const span of page.hits ?? []) {
        if (span.span_id && seen.has(span.span_id)) continue;
        seen.add(span.span_id);
        nativeSpans.push(span);
      }
      loadedSpanCount.value = nativeSpans.length;
      hasMoreSpans.value = page.has_more === true;
      nextAfter = page.next_after ?? null;
      if (page.is_partial) isPartialTrace.value = true;
      if (!spanPageSize.value) spanPageSize.value = page.hits?.length ?? 0;
    };

    const lookUpRum = async (traceId: string, generation: number, signal: AbortSignal) => {
      await logStreamsReady;
      if (generation !== loadGeneration || signal.aborted) return;
      let spanCount: number;
      do {
        spanCount = nativeSpans.length;
        const { tracedResources, viewEvents, actionEvents, allViewEvents } =
          await fetchRumEventsForTrace(traceId, nativeSpans, signal);
        if (generation !== loadGeneration || signal.aborted) return;
        const found = formatRumEventsAsSpans(
          tracedResources,
          viewEvents,
          actionEvents,
          allViewEvents,
        );
        if (found.length) {
          rumEnrichmentRan = true;
          if (drawWaitsForRum.value) rumSpans = found;
          else {
            // Browser rows go above the others and stretch the axis, so they wait until the reader asks.
            waitingRumSpans.value = found;
            if (isWaitingRumSpan(selectedSpanId.value)) showBrowserData();
          }
          return;
        }
        // A page can extend the search window while the previous lookup is in flight.
      } while (nativeSpans.length > spanCount && hasDanglingParent(nativeSpans));
    };

    const enrichWithRum = async (traceId: string, generation: number, signal: AbortSignal) => {
      rumPending.value = true;
      const lookup = new AbortController();
      const stopped = new Promise<void>((resolve) =>
        lookup.signal.addEventListener("abort", () => resolve()),
      );
      const stop = () => lookup.abort();
      signal.addEventListener("abort", stop);
      // Requests have no timeout of their own, so a lookup that never answers would load for good.
      const limit = setTimeout(stop, BROWSER_DATA_LIMIT_MS);
      try {
        await Promise.race([lookUpRum(traceId, generation, lookup.signal), stopped]);
      } catch (error) {
        if (!signal.aborted && !isCancelledRequest(error))
          console.error("Error enriching trace:", error);
      } finally {
        clearTimeout(limit);
        signal.removeEventListener("abort", stop);
        if (generation === loadGeneration && !signal.aborted) {
          rumPending.value = false;
          if (!drawWaitsForRum.value) {
            settleAwaitedSpan();
            if (selectedSpanId.value && !spanMap.value[selectedSpanId.value]) restoreSelection();
          }
        }
      }
    };

    const isWaitingRumSpan = (spanId?: string) =>
      waitingRumSpans.value.some((span) => span.span_id === spanId);

    const showBrowserData = () => {
      rumSpans = waitingRumSpans.value;
      waitingRumSpans.value = [];
      browserDataSlot.value = false;
      publishSpans(pagedTrace.trace_id);
      // The new rows go above, and can push the open span out of view.
      if (selectedSpanId.value) scrollSpanIntoView(selectedSpanId.value);
    };

    // The pressed button goes away, so the keyboard continues from the open view tab.
    const onShowBrowserData = async () => {
      showBrowserData();
      await nextTick();
      viewTabsBar.value
        ?.querySelector<HTMLElement>('.trace-details-view-tabs [data-state="on"]')
        ?.focus({ preventScroll: true });
    };

    // RUM wins over a first-page span with its id; a later page's native span replaces the synthetic one.
    const mergeSpanList = () => {
      const nativeIds = new Set(nativeSpans.map((span) => span.span_id));
      const keptRum = rumSpans.filter(
        (span: any) => !nativeIds.has(span.span_id) || firstPageSpanIds.has(span.span_id),
      );
      const keptRumIds = new Set(keptRum.map((span: any) => span.span_id));
      // spanList is never[] in useTraces state; widen container to accept spans.
      (searchObj.data.traceDetails as { spanList: unknown[] }).spanList = markRaw([
        ...keptRum,
        ...nativeSpans.filter((span) => !keptRumIds.has(span.span_id)),
      ]);
    };

    const publishSpans = (traceId: string) => {
      mergeSpanList();
      updateSelectedTrace(traceId, spanList.value);
      updateSelectedServices();
      buildTracesTree();
    };

    /** Waits a moment for browser data the page may need; false once the load was superseded. */
    const waitForBrowserData = async (traceId: string, signal: AbortSignal) => {
      if (!rumEnrichmentRan && !rumPending.value && hasDanglingParent(nativeSpans)) {
        const generation = loadGeneration;
        drawWaitsForRum.value = true;
        let wait: ReturnType<typeof setTimeout> | undefined;
        // Quick browser data is drawn with the page, so nothing moves and nobody has to ask for it.
        await Promise.race([
          enrichWithRum(traceId, generation, signal),
          new Promise((resolve) => (wait = setTimeout(resolve, BROWSER_DATA_WAIT_MS))),
        ]);
        clearTimeout(wait);
        if (generation !== loadGeneration || signal.aborted) return false;
        drawWaitsForRum.value = false;
      }
      return true;
    };

    const fetchSpanPage = (trace: any, after: { start_time: string; span_id: string } | null) =>
      searchService.get_trace_details({
        org_identifier: effectiveOrgIdentifier.value,
        signal: loadController?.signal,
        stream_name: trace.stream,
        trace_id: trace.trace_id,
        start_time: trace.from,
        end_time: trace.to,
        hint_ts: trace.from + Math.floor((trace.to - trace.from) / 2),
        ...(after ? { after_start_time: after.start_time, after_span_id: after.span_id } : {}),
      });

    const getTraceDetails = async (data: any) => {
      loadController = new AbortController();
      const { signal } = loadController;
      const generation = loadGeneration;
      pagedTrace = data;
      try {
        searchObj.data.traceDetails.isLoadingTraceDetails = true;
        searchObj.data.traceDetails.spanList = [];
        const traceRes = await fetchSpanPage(data, null);
        if (generation !== loadGeneration || signal.aborted) return;
        if (!traceRes.data?.hits?.length) {
          // A partial answer may have missed the spans, so it cannot say the trace is not there.
          showTraceDetailsError(traceRes.data?.is_partial ? "error" : "not-found");
          return;
        }

        const effectiveStart = traceRes.data.new_start_time ?? data.from;
        const effectiveEnd = traceRes.data.new_end_time ?? data.to;
        if (effectiveStart !== data.from || effectiveEnd !== data.to) {
          updateUrlQueryParams({ from: effectiveStart, to: effectiveEnd });
        }
        firstPageSpanIds = new Set(traceRes.data.hits.map((span: any) => span.span_id));
        appendSpanPage(traceRes.data);
        if (!(await waitForBrowserData(data.trace_id, signal))) return;
        publishSpans(data.trace_id);
        settleAwaitedSpan();
        analytics.track("trace_details_loaded", { mode: props.mode });
      } catch (error) {
        if (generation !== loadGeneration || signal.aborted || isCancelledRequest(error)) return;
        // The top bar explains a license denial.
        if (licenseDeniedFeatures(error) !== null) return;
        // A 401 is the expired session the global handler is already logging the user out of.
        if ((error as { response?: { status?: number } })?.response?.status !== 401) {
          console.error("Error fetching trace details:", error);
        }
        showTraceDetailsError("error");
      } finally {
        if (generation === loadGeneration) {
          searchObj.data.traceDetails.isLoadingTraceDetails = false;
        }
      }
    };

    const showSpanNotFound = (spanId: string) =>
      showErrorNotification(t("traces.traceDetails.spanNotFound", { spanId }));

    /** Opens the awaited span once it is here, and reports it once nothing can bring it any more. */
    const settleAwaitedSpan = () => {
      const spanId = awaitedSpanId.value;
      if (!spanId) return;
      if (spanMap.value[spanId] || isWaitingRumSpan(spanId)) return updateSelectedSpan(spanId);
      if (canSpansArrive()) return;
      awaitedSpanId.value = null;
      showSpanNotFound(spanId);
    };

    const loadMoreSpans = async () => {
      const trace = pagedTrace;
      const after = nextAfter;
      if (!trace || !after || !loadController || isLoadingMoreSpans.value) return;
      const { signal } = loadController;
      const generation = loadGeneration;
      isLoadingMoreSpans.value = true;
      try {
        const traceRes = await fetchSpanPage(trace, after);
        if (
          generation !== loadGeneration ||
          signal.aborted ||
          pagedTrace?.trace_id !== trace.trace_id
        )
          return;
        appendSpanPage(traceRes.data ?? {});
        if (!(await waitForBrowserData(trace.trace_id, signal))) return;
        publishSpans(trace.trace_id);
      } catch (error) {
        if (generation !== loadGeneration || signal.aborted || isCancelledRequest(error)) return;
        console.error("Error loading more trace spans:", error);
        showErrorNotification(t("traces.traceDetails.loadMoreFailed"));
      } finally {
        if (generation === loadGeneration) {
          isLoadingMoreSpans.value = false;
          settleAwaitedSpan();
        }
      }
    };

    const updateSelectedTrace = (traceId: string, spans: any[]) => {
      const traceWindow = spanWindowUs(spans);
      searchObj.data.traceDetails.selectedTrace = {
        trace_id: traceId,
        trace_start_time: traceWindow?.start ?? 0,
        trace_end_time: traceWindow?.end ?? 0,
        service_name: extractServiceNames(spans),
        services: {},
      };
    };

    const updateSelectedServices = () => {
      // service_name / services are stamped onto selectedTrace at runtime (see
      // useTraces type); non-null asserts preserve the existing unguarded access.
      const selected = searchObj.data.traceDetails.selectedTrace!;
      selected.service_name!.forEach((service) => {
        selected.services![service.service_name] = service.count;
      });
    };

    // The trace URL does not carry the SQL or filters; only the search's own history entry does.
    const backToSearch = useListBackNavigation({
      isListPath: (path) => path.endsWith("/traces"),
      fallback: () => {
        const query = cloneDeep(router.currentRoute.value.query);
        delete query.trace_id;
        delete query.span_id;
        return { name: "traces", query };
      },
    });

    function retryEmbeddedLoad() {
      resetTraceDetails();
      setupTraceDetails();
      if (props.spanIdProp) updateSelectedSpan(props.spanIdProp);
    }

    const showTraceDetailsError = (failure: TraceLoadFailure) => {
      loadFailure.value = failure;
      if (props.mode === "standalone") {
        return;
      }
      // The host page stays put; the drawer error state and notice surface the failure.
      showErrorNotification(
        failure === "not-found"
          ? t("traces.traceDetails.traceNotFound", { traceId: effectiveTraceId.value })
          : t("traces.traceLoadErrorState.title"),
      );
    };

    const calculateTracePosition = () => {
      const tics: { value: number; label: I18nText; left: string }[] = [];
      const durationMs = timeRange.value.end - timeRange.value.start;
      baseTracePosition.value["durationMs"] = durationMs;
      baseTracePosition.value["durationUs"] = durationMs * 1000;
      // Axis start, not the root's: a RUM view root can begin minutes earlier.
      baseTracePosition.value["startTimeUs"] =
        traceTree.value[0].axisStartUs + timeRange.value.start * 1000;
      // Span start offsets in the sidebar stay relative to the trace's root.
      baseTracePosition.value["traceStartUs"] =
        traceTree.value[0].startTimeUs + timeRange.value.start * 1000;
      baseTracePosition.value["scoresStartUs"] = traceEvaluationRange.value.startTime;
      const quarterMs = durationMs / 4;
      let time = timeRange.value.start;
      for (let i = 0; i <= 4; i++) {
        tics.push({
          value: Number(time.toFixed(2)),
          label: raw(formatTraceDuration(time * 1000)),
          // eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel offset that pulls the first tick onto the axis line; scaling it with text would misalign it
          left: i === 0 ? "-1px" : `${25 * i}%`,
        });
        time += quarterMs;
      }
      baseTracePosition.value["tics"] = tics;
    };

    let treeBuildPending = false;
    watch(activeTab, (tab) => {
      if (tab !== "thread" && treeBuildPending) buildWaterfall();
    });

    function buildTracesTree() {
      if (!spanList.value?.length) return;
      const byId: Record<string, Span> = {};
      for (const span of spanList.value) byId[span.span_id] = span;
      const selected = selectedSpanId.value;
      const hadSelection = selected && Boolean(spanMap.value[selected]);
      spanMap.value = markRaw(byId);

      // The Thread header and sidebar need the first root and axis, even without waterfall rows.
      treeBuildPending = activeTab.value === "thread";
      if (treeBuildPending) {
        const root = spanList.value.find(
          (span: Span) => !span.reference_parent_span_id || !byId[span.reference_parent_span_id],
        );
        if (root) {
          traceTree.value = markRaw([getFormattedSpan(root)]);
          spanPositionList.value = [];
          setRootWindow();
        } else {
          buildWaterfall();
        }
      } else {
        buildWaterfall();
      }
      if (selected && (!hadSelection || !byId[selected])) restoreSelection();
    }

    function setRootWindow() {
      const root = traceTree.value[0];
      let lowestStartTime: number = spanList.value[0].start_time;
      let highestEndTime: number = spanList.value[0].end_time;
      for (const span of spanList.value) {
        if (span.start_time < lowestStartTime) lowestStartTime = span.start_time;
        if (span.end_time > highestEndTime) highestEndTime = span.end_time;
      }
      root.lowestStartTime = convertTimeFromNsToUs(lowestStartTime);
      root.highestEndTime = convertTimeFromNsToUs(highestEndTime);
      const axisWindow = spanWindowUs(waterfallAxisSpans(spanList.value));
      root.axisStartUs = axisWindow?.start ?? root.lowestStartTime;
      root.axisEndUs = axisWindow?.end ?? root.highestEndTime;
      // A late browser parent can shift the axis beneath an existing zoom.
      updateChart(
        zoomWindow
          ? {
              start: (zoomWindow.startUs - root.axisStartUs) / 1000,
              end: (zoomWindow.endUs - root.axisStartUs) / 1000,
            }
          : {},
      );
    }

    function buildWaterfall() {
      treeBuildPending = false;
      const roots: unknown[] = [];
      const expanded: Record<string, boolean> = {};
      const formattedSpanMap: any = {};

      const formattedSpans = spanList.value.map((spanData: Span) => {
        // Validate span data before processing
        const validation = validateSpan(spanData);
        if (!validation.valid) {
          console.warn(
            `Span has missing required fields: ${validation.missing.join(", ")}. Span data:`,
            spanData,
          );
        }

        const formattedSpan = getFormattedSpan(spanData);
        formattedSpanMap[formattedSpan.spanId] = formattedSpan;
        return formattedSpan;
      });

      for (let i = 0; i < spanList.value.length; i++) {
        const span = formattedSpans[i];

        // Getters, so a theme change recolors the spans already on screen.
        span.style = {
          get color() {
            return getOrSetServiceColor(span.resolvedIdentity);
          },
          get backgroundColor() {
            return adjustOpacity(this.color, 0.2);
          },
        };

        span.index = i;

        expanded[span.spanId] = collapseMapping.value[span.spanId] ?? true;

        if (!span.parentId) {
          roots.push(span);
        } else if (!formattedSpanMap[span.parentId]) {
          roots.push(span);
        } else if (span.parentId && formattedSpanMap[span.parentId]) {
          const parentSpan = formattedSpanMap[span.parentId];
          if (!parentSpan.spans) parentSpan.spans = [];
          parentSpan.spans.push(span);
        }
      }

      promoteLoopRoots(roots, formattedSpanMap);
      traceTree.value = markRaw(roots);
      if (!roots.length) {
        console.warn(
          "buildTracesTree: no root spans found — trace may have missing or malformed span IDs",
        );
        showTraceDetailsError("error");
        return;
      }

      collapseMapping.value = expanded;
      setRootWindow();
      assignCriticalSections(formattedSpans);
      rebuildPositions();
      buildTraceChart();
      buildServiceTree();
    }

    function restoreSelection() {
      if (selectedSpanId.value) {
        if (!spanMap.value[selectedSpanId.value]) {
          // Browser data can still bring it, and so can a later page.
          if (rumPending.value || hasMoreSpans.value) return;
          showSpanNotFound(selectedSpanId.value);
          searchObj.data.traceDetails.selectedSpanId = "";
          searchObj.data.traceDetails.showSpanDetails = false;
        } else {
          // A span selected from the URL is set before `spanMap` is populated,
          // so the selectedSpanId watcher cannot classify it on first pass.
          // Re-apply the default now that the span exists: evaluator/LLM spans
          // land directly on Preview, while ordinary spans use Attributes.
          sidebarActiveTab.value = hasTracePreview(spanMap.value[selectedSpanId.value])
            ? "preview"
            : "attributes";
          scrollSpanIntoView(selectedSpanId.value);
        }
      }
    }

    // Spans whose parents form a loop hang off no root, so each loop's earliest span becomes one.
    // It keeps its parentId, like a root whose parent is missing from the trace.
    const promoteLoopRoots = (roots: any[], spansById: Record<string, any>) => {
      const reached = new Set<string>();
      const reach = (root: any) => {
        const stack = [root];
        while (stack.length) {
          const span = stack.pop();
          if (reached.has(span.spanId)) continue;
          reached.add(span.spanId);
          for (const child of span.spans) stack.push(child);
        }
      };
      roots.forEach(reach);

      const spans = Object.values(spansById);
      if (reached.size === spans.length) return;
      for (const span of spans) {
        if (reached.has(span.spanId)) continue;
        // Every parent of an unreached span is in the trace, so the climb ends inside the loop.
        const climbed = new Set<string>();
        let member = span;
        while (!climbed.has(member.spanId)) {
          climbed.add(member.spanId);
          member = spansById[member.parentId];
        }
        let root = member;
        let next = spansById[member.parentId];
        while (next !== member) {
          if (next.startTimeUs < root.startTimeUs) root = next;
          next = spansById[next.parentId];
        }
        const parent = spansById[root.parentId];
        parent.spans = parent.spans.filter((child: any) => child !== root);
        roots.push(root);
        reach(root);
      }
    };

    let index = 0;
    const rebuildPositions = () => {
      index = 0;
      const rows: unknown[] = [];
      for (const root of traceTree.value) addSpansPositions(root, 0, rows);
      spanPositionList.value = markRaw(rows);
    };

    // Pre-order rows, post-order totals; an explicit stack, so trace depth never bounds the call stack.
    const addSpansPositions = (root: unknown, rootDepth: number, rows: unknown[]) => {
      const stack: { span: any; depth: number; next: number }[] = [];
      const enter = (span: any, depth: number) => {
        if (!span.index) index = 0;
        span.depth = depth;
        rows.push(
          Object.assign(span, {
            style: Object.assign(span.style, {
              top: index * spanDimensions.height + "px",
              left: spanDimensions.gap * depth + "px",
            }),
            hasChildSpans: !!span.spans.length,
            currentIndex: index,
          }),
        );
        stack.push({ span, depth, next: 0 });
      };
      enter(root, rootDepth);
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const { span } = frame;
        const expanded = collapseMapping.value[span.spanId];
        if (expanded && frame.next < span.spans.length) {
          index = index + 1;
          enter(span.spans[frame.next++], frame.depth + 1);
          continue;
        }
        stack.pop();
        let visible = 0;
        if (expanded) {
          if (span.spans.length) {
            span.totalSpans = span.spans.reduce(
              (acc: number, span: any) =>
                acc + ((span?.spans?.length || 0) + (span?.totalSpans || 0)),
              0,
            );
          }
          visible = (span?.spans?.length || 0) + (span?.totalSpans || 0);
        }
        // A child's total is what its own walk returned, as the recursive form assigned it.
        if (stack.length) span.totalSpans = visible;
      }
    };

    function adjustOpacity(hexColor: string, opacity: number) {
      // Ensure opacity is between 0 and 1
      opacity = Math.max(0, Math.min(1, opacity));

      // Convert opacity to a hex value
      const opacityHex = Math.round(opacity * 255)
        .toString(16)
        .padStart(2, "0");

      // Append the opacity hex value to the original hex color
      return hexColor + opacityHex;
    }

    const buildServiceTree = () => {
      const serviceTree: any[] = [];
      let maxDepth = 0;
      let maxHeight: number[] = [0];
      // Pre-order with an explicit stack, so trace depth never bounds the call stack.
      const getService = (root: any, rootColumn: any[]) => {
        const stack: [any, any[], string, number][] = [[root, rootColumn, "", 1]];
        while (stack.length) {
          const [span, currentColumn, serviceName, depth] = stack.pop()!;
          maxHeight[depth] = maxHeight[depth] === undefined ? 1 : maxHeight[depth] + 1;
          const serviceIdentity = span.resolvedIdentity || span.serviceName || "unknown";
          let column = currentColumn;
          let parentName = serviceName;
          if (serviceName !== serviceIdentity) {
            column = [];
            parentName = serviceIdentity;
            currentColumn.push({
              name: `${serviceIdentity} \n (${span.durationMs}ms)`,
              parent: serviceName,
              duration: span.durationMs,
              children: column,
              itemStyle: {
                color: getOrSetServiceColor(span.resolvedIdentity),
              },
              emphasis: {
                disabled: true,
              },
            });
          }
          if (span.spans && span.spans.length) {
            for (let i = span.spans.length - 1; i >= 0; i--) {
              stack.push([span.spans[i], column, parentName, depth + 1]);
            }
          } else if (maxDepth < depth) {
            maxDepth = depth;
          }
        }
      };

      // Handle multiple root nodes - process each root span to ensure
      // all root services appear in the service map
      traceTree.value.forEach((span: any) => {
        getService(span, serviceTree);
      });

      // Build consolidated patterns for pattern view
      tracePathPatterns.value = buildPathPatterns(traceTree.value);
      consolidatedPatterns.value = buildPatternConsolidatedTree(traceTree.value);
      // console.log('[DEBUG] consolidatedPatterns size:', consolidatedPatterns.value?.size || 0);
      // console.log('[DEBUG] consolidatedPatterns keys:', Array.from(consolidatedPatterns.value?.keys() || []));
      // Pattern consolidation completed successfully

      // serviceTree is built fresh above, so it is passed as is: a deep clone recurses once per tree level.
      traceServiceMap.value = convertTraceServiceMapData(
        serviceTree,
        maxDepth,
        true, // Enable multi-root handling for trace service maps
      );
    };

    // Validate required span fields
    const validateSpan = (span: any): { valid: boolean; missing: string[] } => {
      const requiredFields = [
        "start_time",
        "end_time",
        "duration",
        "operation_name",
        "service_name",
        "trace_id",
        "span_id",
      ];

      const missing: string[] = [];

      requiredFields.forEach((field) => {
        if (span[field] === undefined || span[field] === null) {
          missing.push(field);
        }
      });

      return {
        valid: missing.length === 0,
        missing,
      };
    };

    // Convert span object to required format
    // Converting ns to ms
    const getFormattedSpan = (span: any) => {
      const usage = parseUsageDetails(span);
      const cost = parseCostDetails(span);

      return {
        [store.state.zoConfig.timestamp_column]: span[store.state.zoConfig.timestamp_column],
        startTimeUs: Math.floor(span.start_time / 1000),
        startTimeMs: convertTimeFromNsToMs(span.start_time),
        endTimeMs: convertTimeFromNsToMs(span.end_time),
        endTimeUs: Math.floor(span.end_time / 1000),
        durationMs: span?.duration ? Number((span?.duration / 1000).toFixed(4)) : 0,
        durationUs: span?.duration ? Number(span?.duration?.toFixed(4)) : 0,
        idleMs: span.idle_ns ? convertTime(span.idle_ns) : 0,
        busyMs: span.busy_ns ? convertTime(span.busy_ns) : 0,
        spanId: span.span_id || `generated_${Date.now()}_${Math.random()}`,
        operationName: span.operation_name || t("traces.traceDetails.unknownOperation"),
        serviceName: span.service_name || t("traces.traceDetails.unknownService"),
        spanStatus: span.span_status || "UNSET",
        spanKind: getSpanKind(span.span_kind),
        parentId: span.reference_parent_span_id || "",
        spans: [],
        index: 0,
        style: {},
        links: JSON.parse(span.links || "[]"),
        genAiUsage: usage,
        genAiCost: cost,
        resolvedIdentity: resolveSpanIdentity(span),
      };
    };

    const assignCriticalSections = (spans: any[]) => {
      const sectionsBySpan = new Map<string, CriticalPathSection[]>();
      computeCriticalPathForRoots(traceTree.value.map(toCriticalPathNode)).forEach((section) => {
        const sections = sectionsBySpan.get(section.spanId) ?? [];
        sections.push(section);
        sectionsBySpan.set(section.spanId, sections);
      });
      spans.forEach((span) => {
        span.criticalSections = sectionsBySpan.get(span.spanId) ?? [];
      });
    };

    const convertTime = (time: number) => {
      return Number((time / 1000).toFixed(2));
    };

    const convertTimeFromNsToUs = (time: number) => {
      const nanoseconds = time;
      const microseconds = Math.floor(nanoseconds / 1000);
      return microseconds;
    };

    const convertTimeFromNsToMs = (time: number) => {
      const nanoseconds = time;
      const milliseconds = Math.floor(nanoseconds / 1000000);
      const date = new Date(milliseconds);
      return date.getTime();
    };

    const getSpanKind = (spanKind: string | null | undefined): string => {
      if (spanKind === null || spanKind === undefined || spanKind === "") {
        return "Unspecified";
      }
      return SPAN_KIND_MAP[String(spanKind)] || String(spanKind);
    };

    const closeSidebar = () => {
      hoveredSpanId.value = "";
      awaitedSpanId.value = null;
      searchObj.data.traceDetails.showSpanDetails = false;
      searchObj.data.traceDetails.selectedSpanId = null;
      // Stop any pending/in-flight programmatic scroll so the closed span no
      // longer snaps back into view while the user scrolls the tree.
      traceTreeRef.value?.cancelScroll?.();
    };
    const toggleSpanCollapse = (spanId: number | string) => {
      collapseMapping.value = {
        ...collapseMapping.value,
        [spanId]: !collapseMapping.value[spanId],
      };
      rebuildPositions();
    };
    const buildTraceChart = () => {
      const data: any = [];
      for (let i = spanPositionList.value.length - 1; i > -1; i--) {
        const absoluteStartTime =
          spanPositionList.value[i].startTimeUs -
          convertTimeFromNsToUs(traceTree.value[0].axisStartUs * 1000);

        const x1 = Number((absoluteStartTime + spanPositionList.value[i].durationMs).toFixed(4));

        data.push({
          x0: absoluteStartTime,
          x1,
          fillcolor: spanPositionList.value[i].style.color,
        });
      }
      traceChart.value.data = data;
      ChartData.value = convertTimelineData(traceChart);
    };

    const updateChart = (data: any) => {
      // If dataZoom is not set, set the time range to the start and end of the trace duration
      let newStart: number;
      let newEnd: number;

      if (typeof data.start !== "number" || typeof data.end !== "number") {
        zoomWindow = undefined;
        newStart = 0;
        // Safety check to ensure trace chart data exists
        if (
          traceTree.value[0].axisEndUs > 0 &&
          traceTree.value[0].axisStartUs > 0 &&
          traceTree.value[0].axisEndUs > traceTree.value[0].axisStartUs
        ) {
          newEnd = (traceTree.value[0].axisEndUs - traceTree.value[0].axisStartUs) / 1000;
        } else {
          newEnd = 0;
        }
      } else {
        newStart = data.start || 0;
        newEnd = data.end || 0;
        const origin = traceTree.value[0].axisStartUs;
        zoomWindow = { startUs: origin + newStart * 1000, endUs: origin + newEnd * 1000 };
      }

      // Update time range atomically to prevent race conditions
      timeRange.value = {
        start: newStart,
        end: newEnd,
      };

      calculateTracePosition();
      updateHeight();
    };

    // Resizers are handled by useResizer composable

    const copyTraceId = () => {
      copyToClipboard(spanList.value[0]["trace_id"], t, {
        successMessage: t("traces.traceDetails.traceIdCopied"),
      });
    };

    const sessionId = computed<string>(() => resolveSessionId(spanList.value));
    const sessionRoute = computed(() => ({
      name: "aiSessionDetails",
      query: {
        stream: effectiveStreamName.value,
        session_id: sessionId.value,
        from: String(props.startTimeProp || traceEvaluationRange.value.startTime),
        to: String(props.endTimeProp || traceEvaluationRange.value.endTime),
        org_identifier: effectiveOrgIdentifier.value,
      },
    }));

    const copySessionId = () => {
      if (!sessionId.value) return;
      copyToClipboard(sessionId.value, t, {
        successMessage: t("traces.traceDetails.sessionIdCopied"),
      });
    };

    /**
     * Computed property for trace details share URL
     * Uses custom time range from router query params
     */
    const traceDetailsShareURL = computed(() => {
      const queryParams = getUrlQueryParams(true);

      // Override with custom time range from route
      const customFrom = router.currentRoute.value.query.from as string;
      const customTo = router.currentRoute.value.query.to as string;

      if (customFrom) queryParams.from = customFrom;
      if (customTo) queryParams.to = customTo;

      if (effectiveStreamName.value) {
        queryParams.stream = effectiveStreamName.value as string;
      }

      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(queryParams)) {
        searchParams.append(key, String(value));
      }
      const queryString = searchParams.toString();

      let shareURL = window.location.origin + window.location.pathname;

      if (queryString != "") {
        shareURL += "?" + queryString;
      }

      return shareURL;
    });

    const redirectToLogs = () => {
      if (!searchObj.data.traceDetails.selectedTrace) {
        return;
      }

      store.dispatch("logs/setIsInitialized", false);

      const stream: string =
        config.isEnterprise === "true"
          ? logStreams.value.join(",")
          : searchObj.data.traceDetails.selectedLogStreams.join(",");
      const from = searchObj.data.traceDetails.selectedTrace?.trace_start_time - 60000000;
      const to = searchObj.data.traceDetails.selectedTrace?.trace_end_time + 60000000;
      const refresh = 0;

      const query = b64EncodeUnicode(
        `${quoteSqlIdentifierIfNeeded(String(store.state.organizationData?.organizationSettings?.trace_id_field_name))}='${escapeSingleQuotes(String(spanList.value[0]["trace_id"]))}'`,
      );

      navigate({
        path: "/logs",
        query: {
          stream_type: "logs",
          stream,
          from,
          to,
          refresh,
          sql_mode: "false",
          query,
          org_identifier: store.state.selectedOrganization.identifier,
          show_histogram: "true",
          type: "trace_explorer",
          quick_mode: "false",
        },
      });
    };

    const handleTreeViewCorrelatedLogs = async (span: any) => {
      const spanId = span.spanId || span.span_id;
      updateSelectedSpan(spanId);

      // Let the sidebar switch spans and run its own View Logs, which waits for the span's correlation.
      await nextTick();
      const sidebar = treeSidebarRef.value;
      if (sidebar?.viewSpanLogs) {
        // The selection moved on before the sidebar showed this span.
        if (selectedSpanId.value !== spanId || sidebar.span?.span_id !== spanId) return;
        await sidebar.viewSpanLogs();
        return;
      }

      if (correlationLocked.value) {
        navigateToLogs(buildQueryDetails(spanMap.value[spanId] ?? span), navigate);
        return;
      }
      const correlationData = searchObj.data.traceDetails.correlationProps;
      if (correlationData?.logStreams?.length) {
        navigateToCorrelatedLogs(correlationData, navigate);
      } else {
        // The sidebar owns the correlation lookup; when it produced nothing there
        // is no log stream to open, so tell the user rather than doing nothing.
        toast({
          variant: "warning",
          message: t("traces.noCorrelatedLogsFound"),
        });
      }
    };

    const redirectToSessionReplay = () => {
      const span = replaySpan.value;
      if (!span) return;

      navigate({
        name: "SessionViewer",
        params: {
          id: span.rum_session_id,
        },
        query: {
          start_time: Math.floor(span.start_time / 1000) - 1000000,
          end_time: Math.ceil(span.end_time / 1000) + 1000000,
          event_time: span.rum_date,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    const filterStreamFn = (val: any = "") => {
      filteredStreamOptions.value = logStreams.value.filter((stream: any) => {
        return stream.toLowerCase().indexOf(val.toLowerCase()) > -1;
      });
    };

    const scrollSpanIntoView = (spanId: string) => {
      nextTick(() => {
        traceTreeRef.value?.scrollToSpan(spanId);
      });
    };

    const focusedEventIndex = ref<number | null>(null);

    /**
     * A waterfall marker click. Selecting the span hides the timeline the
     * marker lived on, so route the event's index into the sidebar and open the
     * Events tab, which carries its own span-scoped mini-timeline.
     */
    const onSelectSpanEvent = (payload: { spanId: string; eventIndex: number }) => {
      // Record the tab before the selection, so the watcher this triggers sees
      // the request rather than overwriting it with the default.
      pendingSidebarTab.value = { spanId: payload.spanId, tab: "events" };
      markerEventsSpanId.value = payload.spanId;
      updateSelectedSpan(payload.spanId);
      sidebarActiveTab.value = "events";
      // Re-assign through null so clicking the same marker twice re-triggers
      // the sidebar's watcher.
      focusedEventIndex.value = null;
      nextTick(() => {
        focusedEventIndex.value = payload.eventIndex;
      });
    };

    /**
     * An explicit tab choice from the sidebar. Clears marker provenance: once
     * the user has picked a tab themselves, it persists across span
     * navigation like any other.
     */
    const onSidebarTabChange = (tab: string) => {
      sidebarActiveTab.value = tab;
      markerEventsSpanId.value = null;
      logsAtUs.value = null;
    };

    const traceIssueList = computed(() => traceIssues(effectiveSpanList.value ?? []));
    const issueSpanLabels = computed(() =>
      Object.fromEntries(
        traceIssueList.value.map((i) => [i.lastSpanId, t(`traceIssues.rules.${i.rule}`)]),
      ),
    );
    const openIssue = (spanId: string) => {
      pendingSidebarTab.value = { spanId, tab: "issues" };
      updateSelectedSpan(spanId);
      sidebarActiveTab.value = "issues";
    };

    // A lane tick opens its span's Logs tab ending at the tick, so its line leads.
    const logsAtUs = ref<number | null>(null);
    const openLogsAt = (spanId: string, timestampUs: number) => {
      pendingSidebarTab.value = { spanId, tab: "correlated-logs" };
      updateSelectedSpan(spanId);
      sidebarActiveTab.value = "correlated-logs";
      logsAtUs.value = timestampUs;
    };

    provide(REQUEST_TIMELINE_KEY, {
      steps: computed(() => new Map(timeSteps.value.map((step) => [step.spanId, step]))),
      spans: effectiveSpanList,
      streamName: currentTraceStreamName,
      openLogsAt,
      openInWaterfall: (spanId: string) => updateSelectedSpan(spanId, true),
    });

    const updateSelectedSpan = (spanId: string, swichToWaterfall: boolean = false) => {
      hoveredSpanId.value = ""; // clear any hover state on click
      awaitedSpanId.value = null;
      showTraceDetails.value = false;
      searchObj.data.traceDetails.showSpanDetails = true;
      searchObj.data.traceDetails.selectedSpanId = spanId;
      // Selected first, so the redraw does not look for the span selected before.
      if (isWaitingRumSpan(spanId)) showBrowserData();
      if (swichToWaterfall && activeTab.value !== "waterfall") {
        // Goes through updateActiveTab so the persisted last-viewed tab stays
        // in sync with what's actually on screen.
        updateActiveTab("waterfall");
      }

      scrollSpanIntoView(spanId);

      // Emit event for embedded mode
      if (props.mode === "embedded" && spanMap.value[spanId]) {
        emit("spanSelected", spanMap.value[spanId]);
      }
    };

    const selectErrorSpan = (spanId: string) => {
      updateSelectedSpan(spanId, true);
    };

    const handleDAGNodeClick = (spanId: string) => {
      updateSelectedSpan(spanId);
    };

    const handleBackOrClose = () => {
      if (props.mode === "embedded") {
        emit("close");
      } else {
        if (areFiltersAdded.value) {
          applyAndViewTraces();
        } else {
          routeToTracesList();
        }
      }
    };

    const applyFilterImmediately = ({
      field,
      value,
      operator,
    }: {
      field: string;
      value: string;
      operator: "=" | "!=";
    }) => {
      const term = buildFilterTerm(quoteSqlIdentifierIfNeeded(field), value, operator);
      // viewTracesWithQuery clears the pending sidebar filters, so they go into the query first.
      const query = mergePendingFilters(localEditorValue.value, searchObj.data.editorValue ?? "");
      viewTracesWithQuery(mergeFilterTerm(term, query));
    };

    const fullViewHref = () => {
      const query: Record<string, string> = {
        trace_id: effectiveTraceId.value,
        stream: effectiveStreamName.value,
        from: effectiveTimeRange.value.from.toString(),
        to: effectiveTimeRange.value.to.toString(),
        org_identifier: effectiveOrgIdentifier.value,
        tab: originSearchTab(),
      };
      if (selectedSpanId.value) query.span_id = selectedSpanId.value;

      // Add log_stream parameter for correlation navigation
      // Priority: correlatedLogStream prop > query parameter
      const logStreamQueryValue = router.currentRoute.value.query.log_stream;
      const logStreamFromQuery = Array.isArray(logStreamQueryValue)
        ? logStreamQueryValue[0]
        : logStreamQueryValue;
      const logStreamToUse = props.correlatedLogStream || logStreamFromQuery;
      if (logStreamToUse) {
        query.log_stream = logStreamToUse;
      }

      return router.resolve({ name: "traceDetails", query }).href;
    };

    const handleExpandToFullView = () => {
      window.open(fullViewHref(), "_blank");
    };

    // Real browser back when there's history to pop — this trace can be
    // reached from many AI Observability pages (Sessions, Discovery, Queue
    // Workbench, Experiments, Eval Jobs, LLM Insights) as well as the plain
    // Traces search, and router.back() returns to whichever one it actually
    // was, filters and all. The hand-built push below only fires as a
    // fallback (direct link / reload, no history to pop).
    const { goBack: backToTracesList } = useSmartBack(() => {
      const query = cloneDeep(router.currentRoute.value.query);
      delete query.trace_id;
      delete query.span_id;

      if (searchObj.data.datetime.type === "relative") {
        query.period = searchObj.data.datetime.relativeTimePeriod;
      } else {
        query.from = searchObj.data.datetime.startTime.toString();
        query.to = searchObj.data.datetime.endTime.toString();
      }

      return { name: "traces", query: { ...query } };
    });

    const routeToTracesList = () => {
      // Only navigate if in standalone mode
      if (props.mode !== "standalone") return;
      backToTracesList();
    };

    // ── Keyboard shortcuts — span navigation ─────────────────────────────
    const spanNavAnnouncement = ref("");
    const announceSpanNav = (message: string) => announceInto(spanNavAnnouncement, message);
    const spanAncestors = (spanId: string): string[] =>
      ancestorChain(
        spanId,
        (id) => spanMap.value[id]?.reference_parent_span_id,
        spanList.value?.length ?? 0,
      );
    const stepSpan = (direction: 1 | -1) => {
      if (isInputFocused()) return;
      if (treeBuildPending) buildWaterfall();
      const visible: string[] = spanPositionList.value.map((s: any) => s.spanId);
      const current = selectedSpanId.value || null;
      const next = nextVisibleSpan(visible, current, spanAncestors, direction);
      if (next) {
        updateSelectedSpan(next);
        const row = spanPositionList.value.find((s: any) => s.spanId === next);
        announceSpanNav(
          t("traces.spanNav.position", {
            index: visible.indexOf(next) + 1,
            count: visible.length,
            name: row?.operationName ?? "",
          }),
        );
        return;
      }
      const hasAnchor =
        current !== null &&
        (visible.includes(current) || spanAncestors(current).some((id) => visible.includes(id)));
      if (hasAnchor) {
        announceSpanNav(
          t(direction === 1 ? "traces.spanNav.lastSpan" : "traces.spanNav.firstSpan"),
        );
      }
    };

    useShortcuts(
      [
        { id: "traceNextSpan", handler: () => stepSpan(1) },
        { id: "tracePrevSpan", handler: () => stepSpan(-1) },
      ],
      undefined,
      { active: toRef(props, "shortcutsActive") },
    );
    return {
      sessionRoute,
      parentOperationOf,
      t,
      raw,
      showCriticalPath,
      setShowCriticalPath,
      askAiVisible,
      relayToAiChat,
      explainTrace,
      timeHeadlines,
      lanesOverride,
      showLanes,
      logsAtUs,
      openLogsAt,
      traceGraphView,
      setTraceGraphView,
      traceGraphSearch,
      // Exposed for the template `v-if` gating the LLM Observability
      // surfaces (Thread tab toggle + ThreadView body) behind
      // `config.showLLMUI`.
      config,
      activeTab,
      traceTabs,
      onTabReorder,
      sidebarActiveTab,
      traceTree,
      collapseMapping,
      baseTracePosition,
      searchObj,
      spanList,
      isSidebarOpen,
      selectedSpanId,
      hoveredSpanId,
      effectiveSpanId,
      onHoverSpan,
      onUnhoverSpan,
      spanMap,
      closeSidebar,
      loadFailure,
      loadRouteTrace,
      backToSearch,
      toggleSpanCollapse,
      spanPositionList,
      spanNavAnnouncement,
      spanDimensions,
      splitterModel,
      ChartData,
      updateChart,
      traceServiceMap,
      traceServiceMapChartOptions,
      chartRendererRef,
      traceGraphChartKey,
      traceGraphHasChart,
      zoomTraceGraphIn,
      zoomTraceGraphOut,
      fitTraceGraph,
      treeSidebarRef,
      store,
      leftWidth,
      startResize,
      TREE_MIN_PX,
      treeMaxPx,
      resizeTreeByKey,
      DAG_MIN_PERCENT,
      DAG_MAX_PERCENT,
      resizeDagByKey,
      isTimelineExpanded,
      copyTraceId,
      sessionId,
      warmCacheModels,
      cacheUses,
      copySessionId,
      traceDetailsShareURL,
      info: "info",
      redirectToLogs,
      handleTreeViewCorrelatedLogs,
      redirectToSessionReplay,
      hasReplaySession,
      browserDataShown,
      browserDataInActions,
      browserDataSlot,
      browserDataBesideTabs,
      shortHeaderIds,
      lgUp,
      waitingRumSpans,
      onShowBrowserData,
      rumLocked,
      rumLockedReason,
      logsLocked,
      logsLockedReason,
      licenseLockedView,
      filteredStreamOptions,
      filterStreamFn,
      selectedStreamsString,
      isViewLogsDisabled,
      showTraceDetails,
      traceDetails,
      updateSelectedSpan,
      onSelectSpanEvent,
      onSidebarTabChange,
      focusedEventIndex,
      routeToTracesList,
      handleExpandToFullView,
      fullViewHref,
      searchQuery,
      handleSearchQueryChange,
      traceTreeRef,
      nextMatch,
      prevMatch,
      handleSearchEnter,
      currentIndex,
      handleIndexUpdate,
      handleSearchResult,
      searchResults,
      parentContainer,
      traceScrollContainer,
      scrollContainerForTree,
      getSpanKind,
      buildTracesTree,
      getFormattedSpan,
      buildTraceChart,
      validateSpan,
      calculateTracePosition,
      fetchRumEventsForTrace,
      formatRumEventsAsSpans,
      buildServiceTree,
      // Correlation props
      currentTraceStreamName,
      serviceStreamsEnabled,
      // New computed properties for mode-based priority
      effectiveTraceId,
      effectiveStreamName,
      effectiveTimeRange,
      effectiveOrgIdentifier,
      shouldFetchData,
      effectiveSpanList,
      // New event handlers
      handleBackOrClose,
      handleDAGNodeClick,
      // Filter-from-trace-details
      areFiltersAdded,
      isStandaloneMode,
      showFilterPopover,
      localEditorValue,
      addFilterFromSidebar,
      applyFilterImmediately,
      openFilterPopover,
      applyAndViewTraces,
      // DAG resize
      dagLeftWidth,
      startDagResize,
      // LLM traces check
      hasLLMSpans,
      // New header computed properties
      errorSpans,
      selectErrorSpan,
      traceIssueList,
      issueSpanLabels,
      openIssue,
      traceStartTime,
      canManualEvaluate,
      showRunScores,
      standaloneCompact,
      isMobile,
      metaRow,
      spanPanelCovers,
      isTraceCovered,
      standaloneActionSize,
      viewTabsBar,
      viewTabsIconOnly,
      searchNavShown,
      manualEvaluationOpen,
      manualEvaluationTarget,
      canAnnotate,
      canAnnotateContext,
      queuesAccess,
      correlationAccess,
      openUpgradeDialog,
      traceEvaluationRange,
      datasetOpen,
      datasetTarget,
      openTraceDataset,
      openSpanDataset,
      updateDatasetOpen,
      openTraceEvaluation,
      openSpanEvaluation,
      updateManualEvaluationOpen,
      formatTimestamp,
      // Keyset paging
      hasMoreSpans,
      isPartialTrace,
      isLoadingMoreSpans,
      loadedSpanCount,
      spanPageSize,
      loadMoreSpans,
      // FlameGraph data
      flatSpans,
      traceMetadata,
      formatLargeNumber,
      updateActiveTab,
      retryEmbeddedLoad,
    };
  },
});
</script>

<style scoped>
/* keep(complex-state): body/html :has() overflow lock reaches ancestor DOM the component doesn't own,
   and the dark-only unified-search-group color states can't be tokenized as
   utilities. */
:global(body:has(.trace-details)),
:global(html:has(.trace-details)) {
  overflow: hidden !important;
}
</style>
