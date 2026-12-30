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
  <!-- Page wrapper is intentionally chrome-less: KPI tiles and trend
       panels each carry their own `bg-card-glass-bg`. Wrapping them in
       another bg-card-glass-bg would render same-bg-on-same-bg and the
       inner cards would visually disappear (no border contrast). -->
  <div class="flex h-full flex-col bg-transparent">
    <!-- Toolbar: Stream/Agent mode tab (left) + the matching picker (right) —
         hidden when no streams are available. Padding lives on the toolbar +
         scroll area (not the root) so the scrollbar hugs the content-area edge
         instead of floating inside a padded box. -->
    <!-- Shared scope control — left-aligned Stream/Agent bar directly under the
         header, matching Agent Graph / Agent Behavior / Sessions so every AI page
         places its scope selector the same way. The outer guard (no bar until we
         know there ARE streams) stays here, wrapping the component. agentSkeleton
         holds a picker-shaped skeleton until the agents list first lands;
         solidAgentTrigger keeps the "All Agents" empty state in solid text. -->
    <AiScopeBar
      v-if="availableStreams.length > 0 && scopeReady"
      ref="scopeBarRef"
      :filter-mode="filterMode"
      v-model:active-stream="activeStream"
      v-model:selected-env="selectedEnv"
      :selected-agent-name="selectedAgentName"
      v-model:selected-version="selectedVersion"
      data-test="llm-insights"
      agent-skeleton
      :show-agent-toggle="genAiAgentMappingAccess.allowed"
      :agent-toggle-locked-message="
        genAiAgentMappingAccess.visible && !genAiAgentMappingAccess.allowed
          ? genAiAgentMappingAccess.message
          : undefined
      "
      :show-version="!compareMode"
      :stream-select-options="streamSelectOptions"
      :selected-agent-stream="effectiveStream"
      :streams-loaded="true"
      :agents-loaded="agentsLoaded"
      @filter-mode-change="onFilterModeChange"
      @update:selected-agent-stream="selectedAgentStream = $event"
      @agent-pick="
        modeExplicit = true;
        onAgentPicked();
      "
      @stream-change="onStreamChange"
    >
      <template #version-action>
        <OButton
          v-if="
            genAiAgentMappingAccess.allowed && canCompare && !compareMode && !aiObsLock.locked.value
          "
          variant="outline"
          size="sm"
          icon-left="compare-arrows"
          class="shrink-0"
          data-test="llm-insights-compare-entry"
          @click="enterCompareMode()"
        >
          {{ t("common.compare") }}
          <OTooltip :content="t('traces.lLMInsightsDashboard.compareEntry')" />
        </OButton>
        <div
          v-else-if="compareMode"
          id="llm-insights-compare-pickers"
          class="flex items-center gap-1"
        />
      </template>
      <template #trailing>
        <OTooltip
          v-if="aiObsLock.locked.value && genAiAgentMappingAccess.visible && !compareMode"
          :content="aiObsLock.lockedReason.value"
        >
          <span class="inline-flex">
            <OButton
              variant="outline"
              size="sm"
              disabled
              icon-left="lock"
              data-test="llm-insights-compare-license-locked"
            >
              {{ t("traces.lLMInsightsDashboard.compareEntry") }}
            </OButton>
          </span>
        </OTooltip>
        <!-- A build that offers Agent mode but isn't entitled shows the entry locked instead of hiding it. -->
        <OButton
          v-else-if="
            genAiAgentMappingAccess.visible && !genAiAgentMappingAccess.allowed && !compareMode
          "
          variant="outline"
          size="sm"
          icon-left="compare-arrows"
          data-test="llm-insights-compare-locked"
          @click="openUpgradeDialog"
        >
          <template #icon-right><OIcon name="lock" size="sm" class="lock-chip" /></template>
          {{ t("traces.lLMInsightsDashboard.compareEntry") }}
        </OButton>
        <!-- Page filter: a WHERE clause over the spans, kept in the URL. -->
        <LLMInsightsSearchBar
          v-if="!compareMode && !emptyOrg"
          ref="searchBarRef"
          :stream="effectiveStream"
          :applied="searchQuery"
          :start-time="startTime"
          :end-time="endTime"
          :error="searchError || (hasActiveFilters && kpiError ? kpiError : undefined)"
          :rejected="rejectedSearch"
          @apply="applySearch"
        />
        <!-- A setup action, not a scope control, so it sits at the bar's far end. -->
        <OButton
          v-if="!compareMode"
          variant="outline"
          size="icon-md"
          class="ms-auto shrink-0"
          :aria-label="t('aiAlertPack.open')"
          data-test="llm-insights-install-ai-alerts"
          @click="alertPackOpen = true"
        >
          <OIcon name="notifications-active" size="sm" />
          <OTooltip :content="t('aiAlertPack.open')" />
        </OButton>
      </template>
    </AiScopeBar>

    <div v-if="largeStreamBytes !== null && scopeReady && !compareMode" class="px-page-edge pt-2">
      <OBanner
        variant="warning"
        icon="warning"
        dense
        inline-actions
        data-test="llm-insights-large-stream-notice"
      >
        <i18n-t keypath="aiObservability.largeStream.notice" tag="span">
          <template #stream
            ><span class="font-medium">{{ effectiveStream }}</span></template
          >
          <template #size>{{ largeStreamSize }}</template>
        </i18n-t>
        <template #actions>
          <OButton
            v-if="genAiAgentMappingAccess.allowed"
            variant="outline"
            size="sm"
            data-test="llm-insights-large-stream-pick-agent"
            @click="pickAgentForLargeStream"
          >
            {{ t("aiObservability.largeStream.pickAgent") }}
          </OButton>
          <OButton
            v-else
            variant="outline"
            size="sm"
            data-test="llm-insights-large-stream-add-filter"
            @click="searchBarRef?.focus()"
          >
            {{ t("aiObservability.largeStream.addFilter") }}
          </OButton>
          <OButton
            variant="ghost"
            size="sm"
            data-test="llm-insights-large-stream-run"
            @click="runLargeStreamAnyway"
          >
            {{ t("aiObservability.largeStream.runAnyway") }}
          </OButton>
        </template>
      </OBanner>
    </div>

    <!-- Stream mode because these LLM spans carry no agent identity: say so and
         link to GenAI Agent Mapping. Not over the first-run empty state, which
         already says what is missing. -->
    <AiNoAgentIdentityBanner
      v-if="noAgentIdentity && scopeReady && !isEmpty"
      data-test="llm-insights"
    />

    <VersionCompareView
      v-if="genAiAgentMappingAccess.allowed && compareMode"
      pickers-target="#llm-insights-compare-pickers"
      :version-list="compareVersionList"
      :initial-pair="compareInitialPair"
      :stream="effectiveStream"
      :windows="versionCompare.windows.value"
      :result="versionCompare.result.value"
      :error-diff="versionCompare.errorDiff.value"
      :sparklines-a="versionCompare.sparklinesA.value"
      :sparklines-b="versionCompare.sparklinesB.value"
      :sampled-note="versionCompare.sampledNote.value"
      :loading="versionCompare.loadingA.value || versionCompare.loadingB.value"
      class="flex-1 overflow-y-auto pb-3"
      data-test="llm-insights-compare-view"
      @exit="leaveCompareMode"
      @run="onCompareRun"
    />

    <!-- Single-select dashboard body — hidden entirely while compareMode is
         ON (VersionCompareView renders in its place above). Grouped under one
         `<template>` so the v-if/v-else-if chain across skeleton / error /
         empty states / dashboard content stays intact without adding a DOM
         wrapper node. -->
    <AiCancelGate v-if="!compareMode" data-test="llm-insights-cancelled">
      <!-- Full-page skeleton until the stream list is known and the first load
         has settled the mode and the selection (agents list included). The
         panels then mount once, with the final scope, and fire their queries
         in parallel with the KPI fetch (the KPI strip keeps its own skeleton).
         Mounting them earlier meant a mode or agent flip remounted them and
         cancelled their in-flight queries. -->
      <LLMInsightsSkeleton
        v-if="covered"
        :hide-toolbar="streamsLoaded && scopeReady"
        class="px-page-edge flex-1"
      />
      <!-- The panels stay mounted under a switch's skeleton, so a refresh meanwhile still reaches them. -->
      <template v-if="covered && !keepsPanels" />

      <!-- Show Retry on any non-schema failure (including initial/partial failures), not an infinite skeleton. -->
      <OEmptyState
        v-else-if="showsError"
        size="hero"
        illustration="broken-panel"
        variant="error"
        data-test="llm-insights-empty-error"
        :title="t('traces.lLMInsightsDashboard.failedToLoad')"
        :description="raw(kpiError || '')"
        :actions="[{ id: 'retry', icon: 'refresh', titleKey: 'traces.lLMInsightsDashboard.retry' }]"
        @action="loadInsights()"
      />

      <!-- Agent tab whose agents list failed to load: not "no agents". -->
      <div
        v-else-if="agentsLoadFailed"
        class="px-page-edge flex min-h-0 flex-1 items-center justify-center"
      >
        <AiAgentsLoadError
          :error="agentsError ?? 'failed'"
          data-test="llm-insights"
          @retry="loadInsights(undefined, undefined, { force: true })"
        />
      </div>

      <!-- Consolidated empty state — single OEmptyState covers all three
         "no data" shapes (no LLM streams in the org, the active stream has
         no gen_ai_* fields, or the time window returned nothing). The page
         doesn't expose a search/filter widget, so we never set `:filtered`.
         Its actions open a specific integration guide: the one whose docs
         page the user came from (first), the coding-agent setup, then all
         integrations, with the most-read guides as chips underneath. -->
      <div
        v-else-if="isEmpty"
        class="px-page-edge flex min-h-0 flex-1 items-center justify-center"
        data-test="llm-insights-empty"
      >
        <OEmptyState
          size="hero"
          preset="no-llm-insights"
          :actions="emptyStateActions"
          @action="onEmptyAction"
        >
          <template #extra>
            <div
              class="flex flex-wrap items-center justify-center gap-2"
              data-test="llm-insights-empty-integrations"
            >
              <span class="text-text-secondary text-compact">
                {{ t("emptyState.noLLMInsights.startFrom") }}
              </span>
              <EmptyStateIngestionChip
                v-for="integration in popularIntegrations"
                :key="integration.routeName"
                :data-test="`o2-empty-state-action-integration-${integration.slug}`"
                :data-empty-state-action="`integration-${integration.slug}`"
                @click="onEmptyAction(`integration-${integration.slug}`)"
              >
                <img
                  v-if="integration.logo"
                  :src="integration.logo"
                  alt=""
                  class="size-3.5 shrink-0 object-contain"
                />
                {{ integration.name }}
              </EmptyStateIngestionChip>
            </div>
          </template>
        </OEmptyState>
      </div>

      <!-- Agent tab with no agents in the window — its own empty state (reuses
         the same constellation illustration) rather than bare text, with a way
         back to the Stream tab. -->
      <div
        v-else-if="agentEmpty"
        class="px-page-edge flex min-h-0 flex-1 items-center justify-center"
        data-test="llm-insights-agent-empty"
      >
        <OEmptyState
          size="hero"
          illustration="constellation"
          :title="t('traces.lLMInsightsDashboard.noAgentsInRange')"
          :description="t('traces.lLMInsightsDashboard.noAgentsDescription')"
          :action-label="t('traces.lLMInsightsDashboard.viewByStream')"
          action-id="view-by-stream"
          @action="onFilterModeChange('stream')"
        />
      </div>

      <div v-else-if="largeStreamBytes !== null" class="px-page-edge flex-1 overflow-y-auto pb-3">
        <KpiCardRow
          :columns="6"
          class="mt-2.5 mb-2.5 lg:max-xl:grid-cols-3! xl:@max-4xl/page:grid-cols-3!"
        >
          <div
            v-for="card in kpiCards"
            :key="card.id"
            :data-test="`llm-insights-kpi-${card.id}`"
            class="bg-card-glass-bg rounded-default border-border-default flex min-w-0 flex-col gap-1 border px-3.5 py-2.5 max-lg:shrink-0 max-lg:basis-auto max-lg:gap-0.5 max-lg:px-2 max-lg:py-1.5"
          >
            <OTruncatedText
              as="div"
              class="text-2xs text-text-secondary mb-1 leading-normal font-semibold max-lg:mb-0"
            >
              {{ card.label }}
            </OTruncatedText>
            <span
              class="text-text-muted text-2xl leading-none font-bold max-lg:text-lg"
              data-test="llm-insights-not-run"
              ><span aria-hidden="true">{{ raw("—") }}</span
              ><span class="sr-only">{{ t("aiObservability.largeStream.notRun") }}</span></span
            >
          </div>
        </KpiCardRow>
        <div
          v-if="hasEligibleStream"
          class="grid grid-cols-1 gap-2.5 xl:grid-cols-2 xl:@max-4xl/page:grid-cols-1"
        >
          <div
            v-for="panel in LLM_INSIGHTS_PANELS"
            :key="panel.id"
            :class="panel.layout.colSpan === 2 ? 'xl:col-span-2 xl:@max-4xl/page:col-span-1' : ''"
            class="bg-card-glass-bg rounded-default border-border-default flex h-60 flex-col border px-3.5 py-2.5"
          >
            <OTruncatedText class="text-text-heading text-sm font-medium">{{
              t(panel.titleKey)
            }}</OTruncatedText>
            <span
              class="text-text-muted flex flex-1 items-center justify-center text-sm"
              data-test="llm-insights-not-run"
              >{{ t("aiObservability.largeStream.notRun") }}</span
            >
          </div>
        </div>
      </div>

      <div v-else v-show="!covered" class="px-page-edge flex-1 overflow-y-auto pb-3">
        <!-- AI data health: hidden when every check passes. -->
        <LLMDataHealthStrip
          :health="dataHealth"
          :loading="dataHealthLoading"
          :error="dataHealthError"
          :stream="effectiveStream"
          :checked-window="dataHealthWindow"
          :samples="dataHealthSamples"
          :samples-loading="dataHealthSamplesLoading"
          @rerun="rerunDataHealth"
          @load-samples="fetchSamples"
          @view-trace="onHealthTrace"
        />
        <!-- A new agent version against the previous one. Enterprise only. -->
        <ReleaseWatchCard
          v-if="
            hasEligibleStream &&
            genAiAgentMappingAccess.allowed &&
            filterMode === 'agent' &&
            releaseVariants.length > 1
          "
          :variants="releaseVariants"
          :stream="effectiveStream"
          :refresh-key="effectiveRefreshKey"
          class="mt-2.5"
          @open-compare="(p) => enterCompareMode({ a: p.prev.version!, b: p.next.version! })"
        />
        <!-- KPI strip: keep a skeleton until a KPI result of what the page names lands,
           so the cards never flash zeros or another view. The panels below render regardless, so
           their queries fire in parallel with the KPI fetch. -->
        <LLMInsightsSkeleton v-if="kpiState === 'loading'" kpi-only class="mb-2.5" />
        <!-- KPI Cards Row -->
        <template v-else>
          <div v-if="kpiPartialReasons" class="mt-2.5 flex justify-end">
            <LLMPartialChip :reasons="kpiPartialReasons" />
          </div>
          <KpiCardRow
            :columns="6"
            class="mt-2.5 mb-2.5 lg:max-xl:grid-cols-3! xl:@max-4xl/page:grid-cols-3!"
          >
            <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the stretched button inside is the keyboard control and its click bubbles here -->
            <div
              v-for="card in kpiCards"
              :key="card.id"
              :data-test="`llm-insights-kpi-${card.id}`"
              class="bg-card-glass-bg rounded-default border-border-default hover:border-border-strong hover:bg-surface-subtle relative flex min-w-0 cursor-pointer flex-col gap-1 border px-3.5 py-2.5 transition-colors max-lg:shrink-0 max-lg:basis-auto max-lg:gap-0.5 max-lg:px-2 max-lg:py-1.5"
              @click="openKpiTraces(card)"
            >
              <!-- Stretched behind the content so the note stays a sibling control; its click bubbles to the tile. -->
              <button
                type="button"
                class="rounded-default focus-visible:outline-focus-ring-accent absolute inset-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid"
                :aria-labelledby="`llm-kpi-${card.id}-label llm-kpi-${card.id}-value`"
                :aria-describedby="card.tooltip ? `llm-kpi-${card.id}-about` : undefined"
                :data-test="`llm-insights-kpi-${card.id}-open`"
                @focus="onTileFocus(card.id, $event)"
                @blur="focusedTile = null"
              />
              <span v-if="card.tooltip" :id="`llm-kpi-${card.id}-about`" hidden>{{
                card.tooltip
              }}</span>
              <template v-if="card.loading">
                <span :id="`llm-kpi-${card.id}-label`" class="sr-only">{{ card.label }}</span>
                <div
                  class="relative mb-1 flex min-h-7 items-center justify-between gap-2 max-lg:min-h-0"
                >
                  <OSkeleton type="text" class="h-3 w-[60%]" />
                  <OSkeleton type="text" class="h-6 w-6 shrink-0" />
                </div>
                <OSkeleton type="text" class="relative h-6 w-[55%]" />
              </template>
              <template v-else>
                <!-- The label stays visible at every width; a compact tile
                 without it is a bare number. -->
                <div class="relative flex flex-col gap-1 max-lg:gap-0.5">
                  <div
                    :id="`llm-kpi-${card.id}-label`"
                    class="mb-1 flex min-h-7 items-center justify-between gap-2 max-lg:mb-0 max-lg:min-h-0"
                  >
                    <OTooltip
                      :content="card.tooltip ?? undefined"
                      :disabled="!card.tooltip"
                      :open="focusedTile === card.id || undefined"
                      @update:open="!$event && (focusedTile = null)"
                    >
                      <OTruncatedText
                        as="div"
                        :lines="2"
                        class="text-2xs text-text-secondary leading-tight font-semibold"
                      >
                        {{ card.label }}
                      </OTruncatedText>
                    </OTooltip>
                    <span
                      class="rounded-default bg-surface-subtle text-text-secondary inline-flex h-6 w-6 shrink-0 items-center justify-center"
                    >
                      <OIcon :name="card.icon" size="sm" />
                    </span>
                  </div>
                  <div
                    :id="`llm-kpi-${card.id}-value`"
                    class="flex items-baseline gap-[0.2rem]"
                    data-test="llm-insights-kpi-value"
                  >
                    <span
                      v-if="card.prefix"
                      class="text-text-secondary text-lg leading-none font-bold max-lg:text-base"
                      >{{ card.prefix }}</span
                    >
                    <OTooltip
                      v-if="card.valueTooltip"
                      :content="card.valueTooltip"
                      side="bottom"
                      :open="focusedTile === card.id || undefined"
                      @update:open="!$event && (focusedTile = null)"
                    >
                      <span
                        class="text-text-muted inline-flex items-center gap-1.5 text-2xl leading-none font-bold max-lg:text-lg"
                        :data-test="`llm-insights-kpi-${card.id}-no-value`"
                      >
                        {{ card.value }}
                        <OIcon name="info" size="xs" />
                        <span class="sr-only">{{ card.valueTooltip }}</span>
                      </span>
                    </OTooltip>
                    <span
                      v-else
                      class="text-text-secondary text-2xl leading-none font-bold max-lg:text-lg"
                    >
                      {{ card.value }}
                    </span>
                    <span v-if="card.unit" class="text-compact text-text-secondary font-semibold">
                      {{ card.unit }}
                    </span>
                  </div>
                  <OButton
                    v-if="card.note && card.onNote"
                    variant="link"
                    class="text-2xs self-start text-start"
                    :data-test="card.noteTestId"
                    @click.stop="card.onNote"
                  >
                    <span
                      :class="
                        card.noteTone === 'warning'
                          ? 'text-status-warning-text'
                          : 'text-text-secondary'
                      "
                      >{{ card.note }}</span
                    >
                    <OTooltip v-if="card.noteTooltip" :content="card.noteTooltip" />
                  </OButton>
                  <span
                    v-else-if="card.note"
                    class="text-2xs text-text-secondary"
                    :data-test="card.noteTestId"
                    >{{ card.note }}</span
                  >
                </div>
                <div class="relative mt-auto h-8 max-lg:hidden">
                  <KpiSparkline
                    v-if="card.sparkData && card.sparkData.length > 1"
                    :data="card.sparkData"
                    :color="card.sparkColor"
                    :height="32"
                  />
                </div>
              </template>
            </div>
          </KpiCardRow>
        </template>

        <!-- Keyed on panel.id so filter/scope changes update ECharts in place; dashboardId drives cache restore. -->
        <!-- One column below xl: at 1024 px a half-width panel leaves its table too narrow. -->
        <div
          v-if="hasEligibleStream"
          class="grid grid-cols-1 gap-2.5 xl:grid-cols-2 xl:@max-4xl/page:grid-cols-1"
        >
          <div
            v-for="panel in LLM_INSIGHTS_PANELS"
            :key="panel.id"
            class="flex min-w-0 flex-col *:flex-1"
            :class="
              panel.layout.colSpan === 2 || tableSpansRow(panel.id)
                ? 'xl:col-span-2 xl:@max-4xl/page:col-span-1'
                : ''
            "
          >
            <!-- Table panels use OTable (interactive, app-navigation) — matches
               the other AI Observability tables; every chart panel renders
               through the shared dashboards engine (PanelSchemaRenderer). -->
            <!-- Errors by message: a row click lists the traces with that error. -->
            <LLMTopErrorsTable
              v-if="panel.type === 'error-table'"
              :panel="panel"
              :view="committed"
              @drill="onDrill"
              @empty="(e: boolean) => (emptyTables[panel.id] = e)"
            />
            <!-- The failing-tools ranking: a table, a row click lists the failed traces. -->
            <LLMFailingToolsTable
              v-else-if="panel.type === 'tool-table'"
              :panel="panel"
              :view="committed"
              @drill="onDrill"
              @empty="(e: boolean) => (emptyTables[panel.id] = e)"
            />
            <LLMSchemaPanel
              v-else
              :panel="panel"
              :view="viewFor(panel)"
              :dashboard-id="viewFor(panel).dashboardId"
              :folder-id="PANEL_CACHE_FOLDER"
              :alert-agent="effectiveAgent?.name ?? null"
              :pending="!!panel.query.agentOnlySql && usagePending"
              @drill="onDrill"
            />
          </div>
        </div>

        <!-- Below the trends: it breaks the cost trend down. -->
        <LLMCostAttribution
          v-if="hasEligibleStream"
          :view="usage.view"
          :pending="usagePending"
          class="mt-2.5"
          @filter="openAttributionTraces"
        />

        <!-- Agent behavior signals (loops / failure taxonomy) moved to their own
           dedicated "Agent Behavior" page under Monitor. LLM Insights keeps the
           cost/latency/error story; behavior lives beside Agent Graph. -->
      </div>
    </AiCancelGate>

    <AiAlertPackDialog v-model:open="alertPackOpen" :default-stream="effectiveStream" />

    <!-- The traces behind a clicked chart point or tile. -->
    <LLMTraceListDrawer
      v-model:open="traceListOpen"
      :stream="traceListView?.stream ?? effectiveStream"
      :scope="traceListScope"
      :selection="traceListSelection"
      :title="traceListTitle"
      :subtitle="traceListSubtitle"
      @view-trace="(id: string) => traceListView && openTrace(id, traceListView)"
      @filter="onFilterToModel"
      @open-in-traces="openTraceListInTraces"
    />

    <!-- Last, so the trace drawer stacks over the trace list. -->
    <AiTraceDrawer v-model:open="traceDrawerOpen" :trace="drawerTrace" />
  </div>
</template>

<script lang="ts" setup>
import { ref, computed, nextTick, onMounted, onUnmounted, shallowRef, watch } from "vue";
import type { AcceptableValue } from "reka-ui";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { isLeavingRoute, trackPendingNavigation } from "@/utils/pendingNavigation";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import {
  type LatencyKPI,
  type TaskDurationGap,
  ROOT_AGENT_COLUMN,
  TTFT_COLUMN,
  useLLMInsights,
} from "./composables/useLLMInsights";
import { splitDuration, splitCost } from "./llmInsightsDashboard.utils";
import KpiSparkline from "./KpiSparkline.vue";
import KpiCardRow from "@/components/common/KpiCardRow.vue";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import LLMTopErrorsTable from "./LLMTopErrorsTable.vue";
import LLMDataHealthStrip from "./LLMDataHealthStrip.vue";
import AiTraceDrawer from "./AiTraceDrawer.vue";
import LLMTraceListDrawer from "./LLMTraceListDrawer.vue";
import LLMCostAttribution from "./LLMCostAttribution.vue";
import LLMFailingToolsTable from "./LLMFailingToolsTable.vue";
import AiAlertPackDialog from "@/components/alerts/AiAlertPackDialog.vue";
import ReleaseWatchCard from "@/enterprise/components/AIObservability/ReleaseWatchCard.vue";
import LLMInsightsSearchBar from "./LLMInsightsSearchBar.vue";
import {
  addSearchClause,
  equalsClause,
  FILTER_COLUMNS,
  resolvedSearchFilterSql,
  resolveSearchTraceIds,
  searchFilterSql,
  type FilterDim,
  type LLMPanelDrill,
  type TraceListSelection,
} from "./llmInsightsDrill";
import { b64EncodeUnicode } from "@/utils/zincutils";
import { timestampToTimezoneDate } from "@/utils/timezone";
import type { AiDrawerTrace } from "./AiTraceDrawer.types";
import { useLLMDataHealth } from "./composables/useLLMDataHealth";
import { costKind, costReading, unpricedSummary, pricingGapsRoute } from "./llmDataTrust.utils";
import { formatTokens } from "@/utils/llmUtils";
import { formatCompactCount } from "@/utils/formatters";
import LLMInsightsSkeleton from "./LLMInsightsSkeleton.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import EmptyStateIngestionChip from "@/lib/core/EmptyState/EmptyStateIngestionChip.vue";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import AiNoAgentIdentityBanner from "@/enterprise/components/AIObservability/AiNoAgentIdentityBanner.vue";
import AiAgentsLoadError from "@/enterprise/components/AIObservability/AiAgentsLoadError.vue";
import { readPrefill } from "@/components/login/firstSourceOptions";
import {
  POPULAR_AI_INTEGRATION_ROUTES,
  aiIntegrationByRoute,
  referredAiIntegration,
} from "./llmInsightsEmptyState";
import {
  LLM_INSIGHTS_PANELS,
  LLM_SPAN_FILTER,
  autoHistogramBucketMicros,
  type LLMPanelDef,
} from "./config/llmInsightsPanels";
import {
  clearInsightsCaches,
  kpiCache,
  releaseVersionsCache,
  selectionKey,
} from "./llmInsightsCache";
import { dropFolderPanelCache } from "@/composables/dashboard/usePanelCache";
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { quantizeRange, queryClient } from "@/composables/query/queryClient";
import { genAiAgentKeys } from "@/services/gen-ai-agent-mapping.querykeys";
import { RETENTION_MS } from "./versionCompare/constants";
import {
  largeStreamThreshold,
  useLargeStreamGate,
  type StreamSizeStats,
} from "./composables/useLargeStreamGate";
import { formatSizeFromMB } from "@/utils/formatters";
import useStreams from "@/composables/useStreams";
import genAiAgentMappingService, {
  type GenAiAgentListItem,
} from "@/services/gen-ai-agent-mapping.service";
import {
  useAgentScope,
  readUrlScope,
  explicitScopeMode,
  resolveScopeMode,
  scopeUrlQuery,
  agentIdentityKey,
  type ScopeMode,
} from "@/enterprise/composables/useAgentScope";
import {
  busiestAgentStream,
  lastTrafficByStream,
} from "@/enterprise/composables/useLlmTraceStreams";
import { replaceRouteQuery } from "@/utils/url/replaceRouteQuery";
import { ALL_AGENTS_VALUE, agentHealthScope, buildAgentTraceFilter } from "./llmAgentFilter";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import {
  dottedFieldHint,
  filterCheckSql,
  filterRejectionMessage,
  isFilterRejection,
} from "./llmFilterCheck";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import { useAiCancelViewState } from "@/enterprise/composables/useAiCancelView";
import { provideInsightsLoad, sameView, type InsightsView } from "./composables/useInsightsLoad";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import LLMPartialChip from "./LLMPartialChip.vue";
import VersionCompareView from "@/enterprise/components/AIObservability/VersionCompareView.vue";
import { useVersionCompare } from "./composables/useVersionCompare";
import analytics from "@/services/product_analytics";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";

const { t } = useI18nTyped();
const { getStreams, getStream } = useStreams(t);
const router = useRouter();
trackPendingNavigation(router);
const route = useRoute();
const store = useStore();

// Initial filter selection precedence: URL query (deep link / shareable) >
// localStorage (last used) > default. Read once at setup; we write the URL
// back on every change via syncFilterUrl().
const urlScope = readUrlScope(route.query);

interface Props {
  streamName: string;
  startTime: number; // microseconds
  endTime: number; // microseconds
  refreshKey?: number;
  /** The picked relative or calendar period, whose window moves with every load; null for picked dates. */
  period?: string | null;
}

const props = defineProps<Props>();
const localRefreshGen = ref(0);
let lastPageRefreshKey = props.refreshKey ?? 0;
const effectiveRefreshKey = computed(() => (props.refreshKey ?? 0) + localRefreshGen.value);
let disposed = false;
// True while the latest loadInsights runs, from the stream list and agents through P95.
const loadInFlight = ref(false);
const pageLoad = provideInsightsLoad(
  () => [
    store.state.selectedOrganization?.identifier ?? "",
    effectiveStream.value,
    rawScopeClause.value,
  ],
  () => loadInFlight.value,
);

const {
  kpi,
  sparklines,
  loading: kpiLoading,
  taskDurationLoading,
  taskDurationGap,
  partialReasons: kpiPartialReasons,
  view: kpiView,
  lastRunAt,
  error,
  fetchAll,
  restore,
  cancelAll,
  clear: clearNumbers,
  availableStreams,
  streamsLoaded,
} = useLLMInsights();
const cancelView = useAiCancelViewState();
const kpiFits = computed(() => pageLoad.fits(kpiView.value));
// The body and its stamp stand on the KPIs; each panel under them checks what it holds itself.
cancelView?.keepWhile(() => kpiFits.value);
/** What the strip draws. Only this decides it: from the last result, what the page names and what still loads. */
const kpiState = computed(() => {
  if (kpiLoading.value || kpiPending.value || !kpiFits.value) return "loading";
  return error.value ? "failed" : "ok";
});
const kpiError = computed(() => (kpiState.value === "failed" ? error.value : null));

// AI data health also feeds the Total Cost tile's unpriced note.
const {
  health: dataHealth,
  checkedWindow: dataHealthWindow,
  checkedStream: dataHealthStream,
  loading: dataHealthLoading,
  error: dataHealthError,
  samples: dataHealthSamples,
  samplesLoading: dataHealthSamplesLoading,
  fetchHealth,
  fetchSamples,
  reset: resetDataHealth,
  cancel: cancelDataHealth,
  keepOfNumbers: keepDataHealthOfNumbers,
} = useLLMDataHealth(pageLoad.fits, () => kpiView.value);
const unpriced = computed(() => unpricedSummary(dataHealth.value));
// The server lists the top 20 unpriced models; the tile and chart notes say so when there are more.
const unpricedModelNames = computed(() => {
  const u = unpriced.value;
  if (!u) return "";
  const names = u.models.map((m) => m.model ?? t("llmDataTrust.noModelName")).join(", ");
  return u.truncated
    ? t("llmDataTrust.topModels", {
        models: names,
        shown: u.models.length,
        total: u.modelCount.toLocaleString(),
      })
    : names;
});
function loadDataHealth(refresh: boolean, start: number, end: number) {
  const agent = effectiveAgent.value;
  fetchHealth(
    store.state.selectedOrganization?.identifier ?? "",
    {
      stream_name: effectiveStream.value,
      start_time: start,
      end_time: end,
      ...agentHealthScope(agent),
      env: agent?.env === ALL_AGENTS_VALUE ? undefined : agent?.env,
      version: agent?.version,
      refresh,
    },
    { viewKey: pageLoad.viewKey(), period: props.period },
  );
}
function rerunDataHealth() {
  // After a Cancel the committed view may be the one it stopped; the numbers that stayed name theirs.
  const of = (pageLoad.isStopped() && kpiView.value) || committed.value;
  loadDataHealth(true, of.startTime, of.endTime);
}
// The tile's unpriced note comes from the health check, so open the window it counted.
function openUnpricedTab() {
  router.push(
    pricingGapsRoute(
      dataHealthStream.value || effectiveStream.value,
      store.state.selectedOrganization?.identifier ?? "",
      dataHealthWindow.value,
    ),
  );
}

// Seeded from the URL (or the scope carried over from another AI page) else the parent prop; clamped once streams load.
const activeStream = ref<string>(urlScope.stream || props.streamName || "");
// Persists the RESOLVED agent name/env/version of the cascade selection. On
// reload we re-seed the cascade from them (see `pendingScope` +
// `selectAgentByScope`), so the last-picked variant is remembered exactly.
const AGENT_LS_KEY = "llmInsights_agentFilter";
const ENV_LS_KEY = "llmInsights_envFilter";
const VERSION_LS_KEY = "llmInsights_versionFilter";
const agents = ref<GenAiAgentListItem[]>([]);
// True once the agents API has resolved at least once — lets us tell "agents
// not loaded yet" apart from "this window genuinely has no agents".
const agentsLoaded = ref(false);

// True while a user-driven switch (clicking the Agent tab or changing the agent)
// is resolving — the agents list fetch happens BEFORE the KPI fetch flips
// `loading`, so without this the page would show stale stream data during that
// gap. We show the full skeleton instead so the switch feels immediate.
const switching = ref(false);
const kpiPending = ref(false);

// Filter mode: "stream" = view a whole stream; "agent" = view a single agent,
// whose source stream + trace filter both come from the agents API.
// Cloud registers the SAME enterprise route tree and backend as an enterprise
// build (see router/index.ts's userCloudRoutes() picked for isCloud too) — only
// a true OSS build lacks the agent-mapping API this gates. Goes through the
// shared `genAiAgentMapping` registry entry (also used by SessionsList.vue
// and the Settings Gen AI Agent Mapping tab) so a future backend flag only
// has to change in one place (see enterpriseFeatures.ts).
const genAiAgentMappingAccess = checkFeatureAccess(
  "genAiAgentMapping",
  buildFeatureGateContext(store.state.zoConfig),
);
const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
const aiObsLock = useLicenseLock("ai_observability");
// The mode the user asked for (URL `type`/`agent`, else the remembered toggle),
// or null when the agents list decides: Agent when the window has agents,
// Stream when it has none (see loadInsights). OSS has no agent-mapping API and a
// locked AI license cannot use it, so both are pinned to Stream. Until the mode
// is resolved the panels stay unmounted, so they mount once, with the final
// mode, and no query is started and then cancelled by a mode flip.
const explicitMode =
  genAiAgentMappingAccess.allowed && !aiObsLock.locked.value
    ? explicitScopeMode(urlScope)
    : "stream";
const filterMode = ref<ScopeMode>(explicitMode ?? "stream");
const modeExplicit = ref(explicitMode !== null);
// False until the first loadInsights has settled the mode and the selection;
// the panels and the scope bar wait for it.
const scopeReady = ref(false);
// Cancel took a change's panels away: they come back with the view the next load commits, not the last one.
const uncommitted = ref(false);
// Whether an agents list has decided the mode. A failed agents load decides
// nothing, so the next load after it decides again; so does a window the user
// picks, whose agents may differ (unless the user chose the mode).
let modeSettled = false;
// URL deep-link scope first, else persisted; env/version share its source so a name-only link never pairs with another agent's variant.
const urlHasAgentScope = !!(urlScope.agent || urlScope.env || urlScope.version);
const pendingScope = ref<{ env: string; name: string; version: string; stream?: string } | null>(
  urlHasAgentScope
    ? {
        env: urlScope.env,
        name: urlScope.agent,
        version: urlScope.version,
        stream: urlScope.agentStream,
      }
    : localStorage.getItem(AGENT_LS_KEY)
      ? {
          env: localStorage.getItem(ENV_LS_KEY) || "",
          name: localStorage.getItem(AGENT_LS_KEY) || "",
          version: localStorage.getItem(VERSION_LS_KEY) || "",
        }
      : null,
);

// Shared derived scope computeds come from useAgentScope. LLM Insights injects
// its OWN refs so the composable only produces the derived outputs:
// `agents`/`agentsLoaded` are the useLLMInsights refs (survive remount);
// `availableStreams` is LLM's trace-stream list. Agent selection now flows
// through the Env→Agent→Version cascade (selectedEnv/AgentName/Version →
// selectedAgent), so the old single `activeAgent` ref is gone. The `?agent=`
// deep-link and last-selection restore seed the cascade via `selectAgentByScope`
// (see loadInsights). `agentFilterClause` stays page-local (LLM's trace-filter
// builder). Injected refs are the SAME instances the page owns.
const {
  loadAgents: loadAgentList,
  dropAgentsLoad,
  agentsError,
  agentsLoadFailed,
  agentEmpty,
  noAgentIdentity,
  streamSelectOptions,
  selectedAgent,
  effectiveStream,
  effectiveAgent,
  selectedEnv,
  selectedAgentName,
  selectedVersion,
  selectedAgentStream,
  selectAgentByName,
  selectAgentByScope,
  envFilterClause,
} = useAgentScope({
  filterMode,
  activeStream,
  agents,
  agentsLoaded,
  availableStreams,
  orgId: () => store.state.selectedOrganization?.identifier,
  getWindow: () => ({ start: props.startTime, end: props.endTime }),
  allAgents: true,
  cascade: true,
  envFilter: true,
  streamEnv: urlScope.streamEnv,
  t,
});

// One env the agent is pinned to; "" for "All" envs.
const pinnedEnv = computed(() => (selectedEnv.value === ALL_AGENTS_VALUE ? "" : selectedEnv.value));

// Read over the wide window: the previous version usually has no spans in a short window right after a rollout.
const releaseVersionList = ref<GenAiAgentListItem[]>([]);
let releaseVersionSeq = 0;
let releaseVersionKey = "";
let lastReleaseRefreshKey = effectiveRefreshKey.value;
let versionsGeneration = releaseVersionsCache.getGeneration();
const inFlightReleaseVersions = new Map<string, Promise<GenAiAgentListItem[]>>();

function releaseVersionsScopeKey(
  orgId: string,
  agentName: string,
  env: string | null,
  pageStart: number,
  nowMicros: number,
): string {
  const effectiveStart = Math.min(nowMicros - RETENTION_MS * 1000, pageStart || Infinity);
  const { start, end } = quantizeRange(effectiveStart, nowMicros, MEDIUM_STALE_TIME);
  return JSON.stringify([orgId, agentName, env ?? "", start, end]);
}

async function fetchReleaseVersions(
  orgId: string,
  agentName: string,
  env: string | null,
  pageStart: number,
  bypassCache = false,
): Promise<{ key: string; list: GenAiAgentListItem[] }> {
  const nowMicros = Date.now() * 1000;
  const key = releaseVersionsScopeKey(orgId, agentName, env, pageStart, nowMicros);
  if (!bypassCache) {
    if (key === releaseVersionKey && releaseVersionList.value.length > 0) {
      return { key, list: releaseVersionList.value };
    }
    const cached = releaseVersionsCache.get(key);
    if (cached !== undefined) return { key, list: cached };
    const inflight = inFlightReleaseVersions.get(key);
    if (inflight) return { key, list: await inflight };
  }
  const cacheGen = releaseVersionsCache.getGeneration();
  // Until an answer asked for since the last clear lands, the shared query may still hold or fetch an older one.
  const afresh = bypassCache || cacheGen !== versionsGeneration;
  const request = genAiAgentMappingService
    .listVersionsForCompare(orgId, agentName, env, nowMicros, pageStart, afresh, pageLoad.signal())
    .then((list) => {
      versionsGeneration = Math.max(versionsGeneration, cacheGen);
      releaseVersionsCache.set(key, list, cacheGen);
      return list;
    })
    .finally(() => {
      if (inFlightReleaseVersions.get(key) === request) inFlightReleaseVersions.delete(key);
    });
  inFlightReleaseVersions.set(key, request);
  return { key, list: await request };
}

async function loadReleaseVersions() {
  const mine = ++releaseVersionSeq;
  const load = pageLoad.signal();
  const isLate = () => load.aborted || mine !== releaseVersionSeq;
  const forced = effectiveRefreshKey.value !== lastReleaseRefreshKey;
  lastReleaseRefreshKey = effectiveRefreshKey.value;
  const orgId = store.state.selectedOrganization?.identifier;
  if (
    !genAiAgentMappingAccess.allowed ||
    filterMode.value !== "agent" ||
    !orgId ||
    !selectedAgentName.value
  ) {
    releaseVersionList.value = [];
    releaseVersionKey = "";
    return;
  }
  const env =
    selectedEnv.value === "__unset__" || selectedEnv.value === ALL_AGENTS_VALUE
      ? null
      : selectedEnv.value || null;
  if (forced) {
    releaseVersionKey = "";
    inFlightReleaseVersions.clear();
    await queryClient.invalidateQueries({
      queryKey: genAiAgentKeys.all(orgId),
      refetchType: "none",
    });
    if (isLate()) return;
  }
  const res = await fetchReleaseVersions(
    orgId,
    selectedAgentName.value,
    env,
    props.startTime,
    forced,
  ).catch(() => null);
  if (isLate()) return;
  if (res !== null) {
    releaseVersionKey = res.key;
    releaseVersionList.value = res.list;
  } else {
    releaseVersionList.value = [];
    releaseVersionKey = "";
  }
}

watch(
  [
    filterMode,
    selectedAgentName,
    selectedEnv,
    effectiveStream,
    () => store.state.selectedOrganization?.identifier,
    () => props.startTime,
    () => props.endTime,
    effectiveRefreshKey,
  ],
  loadReleaseVersions,
  { immediate: true },
);

// The agents list has one row per version per time bucket; the earliest first_seen is the rollout.
const releaseVariants = computed(() => {
  const byVersion = new Map<string, GenAiAgentListItem>();
  for (const a of releaseVersionList.value) {
    if (!a.version || a.name !== selectedAgentName.value) continue;
    if (a.source_stream !== effectiveStream.value) continue;
    if (selectedEnv.value === "__unset__" ? a.env : pinnedEnv.value && a.env !== pinnedEnv.value) {
      continue;
    }
    const seen = byVersion.get(a.version);
    if (!seen || (a.first_seen ?? Infinity) < (seen.first_seen ?? Infinity)) {
      byVersion.set(a.version, a);
    }
  }
  return [...byVersion.values()];
});

const agentFilterClause = computed(() =>
  buildAgentTraceFilter(effectiveAgent.value, effectiveStream.value),
);

// The search bar's WHERE clause over the spans, kept in the URL as `q`.
const searchQuery = ref(typeof route.query.q === "string" ? route.query.q.trim() : "");
const hasActiveFilters = computed(() => !!searchQuery.value);
const searchResolverQuery = useLLMStreamQuery({ cancelOnServer: true });
let searchResolveController: AbortController | null = null;

function abortSearchResolve() {
  // Transport cancellation runs only when the shared entry's own AbortController aborts.
  searchResolveController?.abort();
  searchResolveController = null;
}

/** The page filter as SQL over its matching traces in this window; null when a newer load took over. */
async function resolveActiveSearch(
  stream: string,
  start: number,
  end: number,
  force: boolean,
): Promise<string | null> {
  const search = searchQuery.value;
  abortSearchResolve();
  if (!search) return "";
  const controller = new AbortController();
  searchResolveController = controller;
  const { signal } = controller;
  try {
    const resolved = await resolveSearchTraceIds({
      org: store.state.selectedOrganization?.identifier ?? "",
      stream,
      startTime: start,
      endTime: end,
      search,
      force,
      signal,
      run: (sql) =>
        searchResolverQuery.executeQuery(sql, start, end, "traces", {
          rejectIncomplete: true,
          signal,
        }),
    });
    return signal.aborted ? null : resolvedSearchFilterSql(stream, search, resolved);
  } catch {
    return signal.aborted ? null : searchFilterSql(stream, search);
  } finally {
    if (searchResolveController === controller) searchResolveController = null;
  }
}

const joinClauses = (...clauses: string[]) => clauses.filter(Boolean).join(" AND ");
// What the page names: the agent, then the page filter. A view adds the trace ids the filter matched.
const rawScopeClause = computed(() =>
  joinClauses(
    agentFilterClause.value,
    envFilterClause.value,
    searchFilterSql(effectiveStream.value, searchQuery.value),
  ),
);

const scopeBarRef = ref<{ openAgentPicker: () => void } | null>(null);
const searchBarRef = ref<{ focus: () => void } | null>(null);
const streamStats = ref<Record<string, StreamSizeStats>>({});
// Streams flagged as LLM-only never need the notice: every span there is one the page reads.
const llmOnlyStreams = ref<string[]>([]);
// Streams the user marked as not LLM. An agent's stream missing from the list is newer than it, not excluded.
const excludedStreams = ref<string[]>([]);
const hasEligibleStream = computed(
  () => !!effectiveStream.value && !excludedStreams.value.includes(effectiveStream.value),
);
// "Pick an agent" holds the page in Agent mode until the user chooses one in the picker.
const awaitingAgentPick = ref(false);
// The window the last load ran over, so the notice and the hold judge the same range.
const insightsWindow = ref({ start: props.startTime, end: props.endTime });
const largeStreamGate = useLargeStreamGate(
  () => store.state.selectedOrganization?.identifier ?? "",
  () => largeStreamThreshold(store.state.zoConfig),
);

function largeStreamHold(
  start: number,
  end: number,
  query = searchQuery.value,
  stream = effectiveStream.value,
): number | null {
  return largeStreamGate.heldBytes({
    mode: filterMode.value,
    agentSelected: !!selectedAgent.value && !awaitingAgentPick.value,
    searchQuery: query,
    stream,
    agentStreams: llmOnlyStreams.value,
    stats: streamStats.value[stream],
    start,
    end,
  });
}

// Judged on the committed view, so the notice stays until the page filter that lifts it is resolved.
const largeStreamBytes = computed(() =>
  largeStreamHold(
    insightsWindow.value.start,
    insightsWindow.value.end,
    committed.value.searchQuery,
    committed.value.stream || effectiveStream.value,
  ),
);
const largeStreamSize = computed(() =>
  raw(largeStreamBytes.value === null ? "" : formatSizeFromMB(largeStreamBytes.value / 1024 ** 2)),
);

function runLargeStreamAnyway() {
  largeStreamGate.runAnyway(effectiveStream.value);
  awaitingAgentPick.value = false;
  loadInsights(insightsWindow.value.start, insightsWindow.value.end);
}

async function pickAgentForLargeStream() {
  awaitingAgentPick.value = true;
  await (filterMode.value === "agent" ? loadInsights() : onFilterModeChange("agent"));
  await nextTick();
  scopeBarRef.value?.openAgentPicker();
}

async function onAgentPicked() {
  // The user's pick outranks a scope carried over from the last visit.
  pendingScope.value = null;
  if (!awaitingAgentPick.value) return;
  awaitingAgentPick.value = false;
  await nextTick();
  // A changed agent reloads through the identity watcher; re-picking the same one needs a load here.
  if (agentIdentityKey(selectedAgent.value) !== loadedAgentKey) return;
  switching.value = true;
  loadInsights();
}

// A filter the stream refuses stays at the search bar with its reason; the page keeps its data.
const searchError = ref("");
// A refused filter that was applied (a link, another stream), handed back to the bar to fix.
const rejectedSearch = ref("");
const checkingFilter = ref(false);
const filterCheck = useLLMStreamQuery();
let searchSeq = 0;
// Only the link's filter check shows the overlay, so it counts its own runs.
let overlaySeq = 0;

/** Why the stream refuses `query`, or "" when it runs. */
async function filterProblem(stream: string, query: string): Promise<string> {
  try {
    await filterCheck.executeQuery(
      filterCheckSql(stream, query),
      props.startTime,
      props.startTime + 1,
    );
    return "";
  } catch (e) {
    if (!isFilterRejection(e)) return "";
    const schema = await getStream(stream, "traces", true).catch(() => null);
    const fields = (schema?.schema ?? []).map((f: { name: string }) => f.name);
    const hint = dottedFieldHint(query, fields);
    return hint
      ? t("llmInsightsDrill.searchDottedField", hint)
      : filterRejectionMessage(e) || t("traces.failedToFetchQueryData");
  }
}

async function applySearch(query: string) {
  const mine = ++searchSeq;
  const load = pageLoad.signal();
  searchError.value = "";
  rejectedSearch.value = "";
  if (query === searchQuery.value) return;
  const problem = query ? await filterProblem(effectiveStream.value, query) : "";
  if (load.aborted || mine !== searchSeq) return;
  if (problem) {
    searchError.value = problem;
    return;
  }
  searchQuery.value = query;
  loadInsights();
}

/** A failed load may owe its error to the applied filter; then the filter goes back to the bar with the reason. */
async function checkFailedFilter() {
  const query = searchQuery.value;
  if (!query || compareMode.value) return;
  const load = pageLoad.signal();
  const mine = ++searchSeq;
  const overlay = ++overlaySeq;
  checkingFilter.value = true;
  try {
    const problem = await filterProblem(effectiveStream.value, query);
    if (load.aborted || overlay !== overlaySeq || !problem) return;
    if (mine !== searchSeq || query !== searchQuery.value) return;
    searchQuery.value = "";
    searchError.value = problem;
    rejectedSearch.value = query;
    loadInsights();
  } finally {
    // A newer check owns the flag until it settles.
    if (overlay === overlaySeq) checkingFilter.value = false;
  }
}

// Opens the matching traces in place so the dashboard's own filter stays as the user set it.
function openAttributionTraces(dim: FilterDim, value: string, of: InsightsView) {
  openTraceList({ seriesSql: FILTER_COLUMNS[dim], seriesValue: value }, raw(value), of);
}

function setFilter(dim: FilterDim, value: string) {
  applySearch(addSearchClause(searchQuery.value, equalsClause(dim, value)));
}

// --- Version compare mode ----------------------------------------------------
// "Compare versions…" swaps the single-select dashboard body for
// VersionCompareView. Disabled (entry hidden behind a disabled OButton) when
// the currently-selected agent has fewer than 2 versions across the wide
// (retention-scoped) enumeration — checked via `versions` (page-window-scoped,
// cheap) first; the wide-window `listVersionsForCompare` call is what actually
// feeds the compare bar once entered (enumeration covers the retention window
// and the page date-picker window, whichever reaches further back).
const compareMode = ref(false);
const compareVersionList = ref<GenAiAgentListItem[]>([]);
// The pair to open on (Release watch's card); null lets the view pick latest vs previous.
const compareInitialPair = ref<{ a: string; b: string } | null>(null);
// The versions on screen, for the page header's "Compare A vs B" title.
const comparePair = ref<{ a: string; b: string } | null>(null);
const versionCompare = useVersionCompare();

// Counts only the effective stream's versions: one seen only in another stream would leave Version B empty.
const canCompare = computed(() => {
  if (filterMode.value !== "agent" || !selectedAgentName.value) return false;
  const unsetEnv = selectedEnv.value === "__unset__";
  const inStream = new Set(
    agents.value
      .filter(
        (a) =>
          a.version &&
          a.name === selectedAgentName.value &&
          a.source_stream === effectiveStream.value &&
          (unsetEnv ? !a.env : !pinnedEnv.value || a.env === pinnedEnv.value),
      )
      .map((a) => a.version),
  );
  return inStream.size >= 2;
});

// Exposed to the parent (LLMInsightsPage) so the page-level date-picker can be
// disabled in sinceRollout/manual align modes (their windows are per-version,
// not the page window) and re-enabled in sameWallClock (which the shared
// picker drives). Mirrors the align mode owned by VersionCompareView.
const compareAlign = ref<"sinceRollout" | "sameWallClock" | "manual">("sinceRollout");
// The last A/B pair we called setPair() for. Used to skip the panel-blanking
// setPair() on align-only re-runs (see onCompareRun) so the panels don't flicker.
const lastComparePairKey = ref<string | null>(null);
const compareDateDisabled = computed(
  () => compareMode.value && compareAlign.value !== "sameWallClock",
);

async function enterCompareMode(pair?: { a: string; b: string }) {
  if (!pair && !canCompare.value) return;
  compareInitialPair.value = pair ?? null;
  compareMode.value = true;
  const orgId = store.state.selectedOrganization?.identifier;
  if (!orgId || !selectedAgentName.value) return;
  const nowMicros = Date.now() * 1000;
  const stream = effectiveStream.value;
  // "(No env)" is its own variant: the service reads a null env as any env.
  const unsetEnv = selectedEnv.value === "__unset__";
  compareVersionList.value = (
    await genAiAgentMappingService.listVersionsForCompare(
      orgId,
      selectedAgentName.value,
      unsetEnv ? null : pinnedEnv.value || null,
      nowMicros,
      props.startTime,
    )
  ).filter((v) => v.source_stream === stream && (!unsetEnv || !v.env));
}

function exitCompareMode() {
  // Stop the compare queries; a run still in flight would otherwise write into the next compare.
  versionCompare.cancel();
  compareMode.value = false;
  compareVersionList.value = [];
  compareInitialPair.value = null;
  comparePair.value = null;
  versionCompare.windows.value = null;
  versionCompare.result.value = null;
  // Force a fresh setPair() (and its intentional blank) on the next compare entry.
  lastComparePairKey.value = null;
}

/** Back to the page, which loads what it names now unless it already shows that. */
function leaveCompareMode() {
  exitCompareMode();
  if (cancelView?.cancelled.value || loadInFlight.value) return;
  // Panels kept for another view than the page names now, or mounting after a Cancel, need its load too.
  if (!kpiFits.value || !pageLoad.fits(committed.value) || pageLoad.isStopped())
    void loadInsights();
}

async function onCompareRun(payload: {
  a: GenAiAgentListItem;
  b: GenAiAgentListItem;
  align: "sinceRollout" | "sameWallClock" | "manual";
  manual?: { a?: { start: number; end: number }; b?: { start: number; end: number } };
}) {
  compareAlign.value = payload.align;
  versionCompare.align.value = payload.align;
  comparePair.value = { a: payload.a.version ?? "", b: payload.b.version ?? "" };
  // Only reset the pair when the A/B versions actually change. setPair() BLANKS
  // result/errorDiff/windows (→ KPI skeletons, "0 traces", the failure panel
  // unmounts) which is right when you switch agents/versions, but on an ALIGN-only
  // re-run the pair is identical — blanking there is what made the panels flicker
  // (disappear → reappear) on every align click. Keep the current results visible;
  // run() overwrites them in place when the new data lands.
  const key = (x: GenAiAgentListItem) => `${x.env ?? ""}@${x.version ?? ""}`;
  const pairKey = `${key(payload.a)}|${key(payload.b)}`;
  if (pairKey !== lastComparePairKey.value) {
    lastComparePairKey.value = pairKey;
    versionCompare.setPair(payload.a, payload.b);
  }
  const sharedWindow =
    payload.align === "sameWallClock" ? { start: props.startTime, end: props.endTime } : undefined;
  await versionCompare.run(effectiveStream.value, payload.manual, sharedWindow);
  if (versionCompare.result.value && !versionCompare.errorA.value && !versionCompare.errorB.value) {
    analytics.track("agent_version_compare_completed", { align: payload.align });
  }
}

// sameWallClock re-runs the compare whenever the page date-picker changes —
// in this align mode the shared page window IS the query window for both
// arms, so a picker change must re-fetch rather than silently going stale.
watch([() => props.startTime, () => props.endTime], async () => {
  if (!compareMode.value || compareAlign.value !== "sameWallClock") return;
  if (!versionCompare.windows.value) return;
  await versionCompare.run(effectiveStream.value, undefined, {
    start: props.startTime,
    end: props.endTime,
  });
});

// Changing the agent identity (name or env) while comparing invalidates the
// current A/B pair — those versions belong to the OLD agent. Exit compare mode
// so a stale comparison never lingers under a different agent's picker (the
// user re-enters compare for the new agent). Version alone is NOT an identity
// change (it's the very dimension being compared) and must not trigger this.
//
// The ORGANIZATION is also an identity dimension: every agent/version selection
// is org-scoped, so switching orgs while comparing leaves the picker pointed at
// an agent that may not exist in the new org. The compare endpoint then returns
// `insufficient` for that phantom agent, the view drops to the slow raw-sample
// bootstrap fallback, and the KPI cards render STALE cross-org numbers. Reset on
// org change too, so the compare view never queries an agent from another org.
//
// The STREAM is likewise an identity dimension: every compare query runs
// `FROM "<effectiveStream>"` and each stream carries its own agents/versions.
// Switching stream mid-compare left the comparison pinned to the OLD stream's
// agent pair (which may not exist in the new stream) — so reset on stream change
// too. The user re-enters compare for an agent that actually lives in the new
// stream.
watch(
  [
    selectedAgentName,
    selectedEnv,
    effectiveStream,
    () => store.state.selectedOrganization?.identifier,
  ],
  () => {
    if (compareMode.value) exitCompareMode();
  },
);

const PANEL_CACHE_FOLDER = "ai-llm-insights";
// Env/version are part of the key: each variant filters to different data, so sharing a name must not share a cache slot.
function selectionAgentKey(): string {
  // The page filter narrows the data, so it is part of the identity too.
  const f = hasActiveFilters.value ? `::${searchQuery.value}` : "";
  if (filterMode.value !== "agent")
    return `_stream${envFilterClause.value ? `::${envFilterClause.value}` : ""}${f}`;
  const a = effectiveAgent.value;
  return a ? `${a.name}::${a.env ?? ""}::${a.version ?? ""}${f}` : `_none${f}`;
}
/** A view of the page's own, which the charts and the size notice read more of. */
interface PageView extends InsightsView {
  searchQuery: string;
  dashboardId: string;
}
function viewOf(stream: string, startTime: number, endTime: number, filterSql: string): PageView {
  const org = store.state.selectedOrganization?.identifier ?? "";
  const scope = joinClauses(agentFilterClause.value, envFilterClause.value, filterSql);
  // A filter's trace ids are those of its exact window, so its answers serve no other one.
  const period = hasActiveFilters.value ? null : props.period;
  const keyFor = (selection: string) =>
    selectionKey(org, stream, selection, startTime, endTime, period);
  return {
    key: pageLoad.viewKey(),
    cacheKey: keyFor(scope),
    stream,
    scope,
    rawScope: rawScopeClause.value,
    startTime,
    endTime,
    refreshKey: effectiveRefreshKey.value,
    searchQuery: searchQuery.value,
    dashboardId: keyFor(selectionAgentKey()),
  };
}
// What the panels are asked for: each load commits it once the selection and the filter are final.
// What they show carries the view it was asked for itself.
const committed = shallowRef<PageView>({ ...viewOf("", 0, 0, ""), key: "", dashboardId: "" });
let committedIn: AbortSignal | null = null;
// The cost and token panels pick their SQL by whether only agent spans carry some usage. They take a
// committed view once its load knows that, and until then read as loading over the one they have.
const usage = shallowRef<{ of: PageView | null; view: PageView }>({
  of: null,
  view: committed.value,
});
// From the moment the page names another view, not only from its commit: the filter lookup comes before that.
const usagePending = computed(
  () =>
    loadInFlight.value && (!pageLoad.fits(committed.value) || usage.value.of !== committed.value),
);
const viewFor = (panel: LLMPanelDef) =>
  panel.query.agentOnlySql ? usage.value.view : committed.value;

function commitView(next: PageView) {
  ensurePanelCacheStub(next.dashboardId);
  // After a Cancel the same view is a new one, so a panel whose query it stopped asks again.
  const load = pageLoad.signal();
  committed.value = load === committedIn ? sameView(next, committed.value) : next;
  committedIn = load;
  uncommitted.value = false;
  return committed.value;
}
function settleUsage(includeAgentOnly: boolean) {
  const of = committed.value;
  // A new view, even one like the last, so a panel whose query was stopped meanwhile asks again.
  if (of !== usage.value.of || includeAgentOnly !== usage.value.view.includeAgentOnly) {
    usage.value = { of, view: { ...of, includeAgentOnly } };
  }
}

// PanelSchemaRenderer (via its annotation composable) calls getDashboard() on
// mount, which hits the network for any dashboardId not already in the Vuex
// store. Our id is synthetic and never loaded, so without help every panel
// mount would fire a GET /dashboards/<id>. Seeding a tiny empty-dashboard stub
// makes getDashboard a store lookup instead — no request, no SQL in the URL.
// Direct assignment (not the setDashboardData action) on purpose: that action
// REPLACES the whole map and would evict real dashboards. Empty `tabs` means
// getDashboard's duplicate-panel-id repair can't fire, so it never saves.
// Each commit seeds the stub before the panels get the id.
const MAX_DASHBOARD_STUBS = 60;
const seededDashboardStubs = new Set<string>();

function clearDashboardStubs() {
  const all = store.state.organizationData?.allDashboardData;
  if (all) {
    for (const id of seededDashboardStubs) delete all[id];
  }
  seededDashboardStubs.clear();
}

function ensurePanelCacheStub(id: string) {
  if (disposed) return;
  const all = store.state.organizationData?.allDashboardData;
  if (!all || !id) return;
  if (all[id]) {
    if (seededDashboardStubs.has(id)) {
      seededDashboardStubs.delete(id);
      seededDashboardStubs.add(id);
    }
    return;
  }
  if (seededDashboardStubs.size >= MAX_DASHBOARD_STUBS) {
    for (const candidate of seededDashboardStubs) {
      if (candidate === committed.value.dashboardId) continue;
      seededDashboardStubs.delete(candidate);
      delete all[candidate];
      break;
    }
  }
  all[id] = {
    title: "",
    dashboardId: id,
    tabs: [],
    variables: { list: [] },
    version: 5,
  };
  seededDashboardStubs.add(id);
}
watch(
  () => store.state.selectedOrganization?.identifier,
  () => {
    pageLoad.end();
    releaseVersionKey = "";
    clearDashboardStubs();
  },
  { flush: "sync" },
);

// Reflect the current filter in the URL so the view is shareable / survives a
// reload: `?stream=<name>` or `?agent=<name>&env=<env>&version=<version>`, plus
// `type` when the mode was chosen rather than picked from the agents list. We
// keep readable values (not the internal agent key) and preserve other params
// (e.g. the time range owned by the parent).
function syncFilterUrl() {
  // A late write after the user navigated away would cancel or pollute the new route.
  if (route.name !== "aiLLMInsights" || isLeavingRoute("aiLLMInsights")) return;
  const agent = selectedAgent.value
    ? {
        name: selectedAgent.value.name,
        env: selectedEnv.value,
        version: selectedVersion.value,
        stream: selectedAgentStream.value,
      }
    : null;
  // replace (not push) — filter tweaks shouldn't pile up in browser history.
  void replaceRouteQuery(router, route, (current) => {
    const query = scopeUrlQuery(current, {
      mode: filterMode.value,
      explicit: modeExplicit.value,
      stream: activeStream.value,
      agent,
    });
    if (searchQuery.value) query.q = searchQuery.value;
    else delete query.q;
    return query;
  });
}

const traceDrawerOpen = ref(false);
const drawerTrace = ref<AiDrawerTrace | null>(null);
const alertPackOpen = ref(false);

// --- Click-through -----------------------------------------------------------
const traceListOpen = ref(false);
const traceListSelection = ref<TraceListSelection | null>(null);
// The view of the result the list was opened from.
const traceListView = shallowRef<InsightsView | null>(null);
const traceListTitle = ref<I18nText>(raw(""));
const traceListSubtitle = ref<I18nText | undefined>(undefined);
// Inside one bucket the page filter is judged again, so traces matching only elsewhere in the window stay out.
const traceListScope = computed(() => {
  const [sel, of] = [traceListSelection.value, traceListView.value];
  if (!sel || !of) return "";
  return sel.startTime === of.startTime && sel.endTime === of.endTime ? of.scope : of.rawScope;
});

function openTraceList(sel: Partial<TraceListSelection>, title: I18nText, of: InsightsView) {
  const selection: TraceListSelection = {
    startTime: of.startTime,
    endTime: of.endTime,
    ...sel,
  };
  traceListView.value = of;
  traceListSelection.value = selection;
  traceListTitle.value = title;
  const tz = store.state.timezone || "UTC";
  traceListSubtitle.value = t("llmInsightsDrill.window", {
    from: timestampToTimezoneDate(selection.startedFrom ?? selection.startTime, tz, "MMM d HH:mm"),
    to: timestampToTimezoneDate(selection.startedTo ?? selection.endTime, tz, "MMM d HH:mm"),
  });
  traceListOpen.value = true;
}

// A clicked bar or point: its series, inside its time bucket on a time axis.
function onDrill(d: LLMPanelDrill) {
  const drill = d.panel.drill;
  if (!drill) return;
  const { startTime, endTime } = d.view;
  const start = d.atMicros ?? startTime;
  const end =
    d.atMicros !== null ? d.atMicros + autoHistogramBucketMicros(startTime, endTime) : endTime;
  // The series past the top N fold into "others": no one value selects them.
  if (d.panel.query.topSeries?.others && d.series === "others") return;
  // Usage with no model (agent span only) lists those traces, not a model.
  const agentOnly = d.panel.id === "cost-trend" && d.series === t("llmAttribution.unattributed");
  // A measure says what its series lists: the OK or the errored part of a bar.
  const measure = d.panel.query.measures?.find((m) => t(m.labelKey) === d.series);
  const series = d.seriesLabel ?? d.series ?? "";
  const seriesSql = d.seriesSql || drill.seriesSql;
  const bySeries = !!seriesSql && !agentOnly;
  const bucket = { from: Math.max(start, startTime), to: Math.min(end, endTime) };
  // Traces binned by their first span are judged over the whole window, as the chart counted them.
  const byStart = !!drill.byTraceStart && d.atMicros !== null;
  openTraceList(
    {
      startTime: byStart ? startTime : bucket.from,
      endTime: byStart ? endTime : bucket.to,
      ...(byStart ? { startedFrom: bucket.from, startedTo: bucket.to } : {}),
      seriesSql: bySeries ? seriesSql : undefined,
      seriesValue: bySeries ? (d.series ?? undefined) : undefined,
      errored: measure?.errored ?? drill.errored,
      ...(agentOnly ? { agentOnly: true } : {}),
      llmSpans: drill.llmSpans,
    },
    t("llmInsightsDrill.title", { panel: t(d.panel.titleKey), series }),
    d.view,
  );
}

function onFilterToModel(model: string) {
  traceListOpen.value = false;
  setFilter("model", model);
}

function openTraceListInTraces() {
  const sel = traceListSelection.value;
  const of = traceListView.value;
  if (!sel || !of) return;
  const series =
    sel.seriesSql && sel.seriesValue !== undefined
      ? `${sel.seriesSql} = ${sqlLiteral(sel.seriesValue)}`
      : "";
  const where = [
    of.rawScope,
    series,
    // A span filter cannot say "no errored span in the trace", so an OK bar opens its errored traces too.
    sel.errored ? "span_status = 'ERROR'" : "",
    // The panel counted LLM spans only, so the series or errored span must be one.
    sel.llmSpans ? LLM_SPAN_FILTER : "",
    // Nor "usage only on the agent span": the agent spans are where that usage is.
    sel.agentOnly ? "gen_ai_operation_name = 'invoke_agent'" : "",
  ]
    .filter(Boolean)
    .join(" AND ");
  const href = router.resolve({
    name: "traces",
    query: {
      stream: of.stream,
      from: String(sel.startedFrom ?? sel.startTime),
      to: String(sel.startedTo ?? sel.endTime),
      query: b64EncodeUnicode(where),
      org_identifier: store.state.selectedOrganization?.identifier,
      tab: "traces",
    },
  }).href;
  window.open(href, "_blank");
}

function openTrace(
  traceId: string,
  { stream, startTime, endTime }: Pick<InsightsView, "stream" | "startTime" | "endTime">,
) {
  if (!traceId) return;
  drawerTrace.value = { traceId, stream, startTime, endTime };
  traceDrawerOpen.value = true;
}

function onHealthTrace(traceId: string) {
  const window = dataHealthWindow.value;
  if (!window) return;
  openTrace(traceId, {
    stream: dataHealthStream.value,
    startTime: window.start,
    endTime: window.end,
  });
}

// Load the trace-stream list at most once per mount. Both the initial mount
// and the (parent-driven) insights load await the SAME promise, so a load can
// neither race ahead of the stream list nor trigger a second stream fetch.
let streamsPromise: Promise<void> | null = null;
function ensureStreamsLoaded(): Promise<void> {
  if (!streamsPromise) streamsPromise = loadTraceStreams();
  return streamsPromise;
}

async function loadTraceStreams() {
  streamsLoaded.value = false;
  try {
    const res: any = await getStreams("traces", false, false);
    if (disposed) return;
    const list = res?.list || [];
    const llmStreams = list.filter((stream: any) => stream?.settings?.is_llm_stream !== false);
    excludedStreams.value = list
      .filter((stream: any) => stream?.settings?.is_llm_stream === false)
      .map((stream: any) => stream.name);
    streamStats.value = Object.fromEntries(
      llmStreams.map((stream: any) => [stream.name, stream.stats ?? {}]),
    );
    llmOnlyStreams.value = llmStreams
      .filter((stream: any) => stream?.settings?.is_llm_stream === true)
      .map((stream: any) => stream.name);
    availableStreams.value = llmStreams.map((stream: any) => stream.name);
    if (!availableStreams.value.includes(activeStream.value)) {
      activeStream.value = await busiestAgentStream(
        store.state.selectedOrganization?.identifier ?? "",
        availableStreams.value,
        lastTrafficByStream(llmStreams),
      );
    }
  } catch (e) {
    if (disposed) return;
    console.error("Error loading trace streams:", e);
    availableStreams.value = [];
    activeStream.value = "";
  } finally {
    if (!disposed) streamsLoaded.value = true;
  }
}

async function loadAgents(start: number, end: number, force: boolean) {
  await loadAgentList(start, end, force);
}

const hasData = computed(() => kpi.value.requestCount > 0);

// DataFusion returns "Schema error: No field named gen_ai_..." when the
// chosen stream lacks LLM instrumentation. Detect that specific case so we
// can show a friendly empty state instead of the generic error fallback.
const streamHasNoLLMFields = computed(() => {
  const msg = kpiError.value ?? "";
  return /No field named\s+gen_ai_/i.test(msg);
});

// A failure says so, on a first load too; only a stream without LLM fields reads as "no data".
const showsError = computed(() => !!kpiError.value && !streamHasNoLLMFields.value);

// Drives the consolidated OEmptyState branch in the template. True for any
// shape of "no LLM data right now": no LLM streams in the org, the active
// stream has no gen_ai_* fields, or the load completed and the KPI rollup
// came back empty. The dashboard's KPI tiles + trend panels render only
// when this is false — so we never show "0" tiles next to empty charts.
//
// The "empty KPI" clause reads `kpiState`, so a load that still runs, failed or
// was cancelled never reads as "no data".
const isEmpty = computed<boolean>(
  () =>
    streamsLoaded.value &&
    (availableStreams.value.length === 0 ||
      streamHasNoLLMFields.value ||
      (scopeReady.value &&
        !agentEmpty.value &&
        !awaitingAgentPick.value &&
        largeStreamBytes.value === null &&
        !hasEligibleStream.value) ||
      (largeStreamBytes.value === null &&
        kpiState.value === "ok" &&
        !hasData.value &&
        // A partial zero does not prove the window is empty.
        !kpiPartialReasons.value &&
        !hasActiveFilters.value)),
);
const covered = computed(
  () =>
    !streamsLoaded.value ||
    !scopeReady.value ||
    uncommitted.value ||
    switching.value ||
    checkingFilter.value,
);
const keepsPanels = computed(
  () =>
    streamsLoaded.value &&
    scopeReady.value &&
    !uncommitted.value &&
    !checkingFilter.value &&
    !showsError.value &&
    !agentsLoadFailed.value &&
    !isEmpty.value &&
    !agentEmpty.value &&
    largeStreamBytes.value === null,
);
// No LLM data at all here: the filter bar has nothing to narrow.
const emptyOrg = computed(
  () => streamsLoaded.value && (availableStreams.value.length === 0 || streamHasNoLLMFields.value),
);

// The integration guide the user most likely needs: the one whose docs page
// they came from — the signup docs referrer (kept for onboarding until the
// first login ends), else this page load's own referrer.
const suggestedIntegration = referredAiIntegration([readPrefill()?.referrer, document.referrer]);
// The guides AI-docs visitors read most, as one-click chips (minus the suggested one).
const popularIntegrations = POPULAR_AI_INTEGRATION_ROUTES.map(aiIntegrationByRoute).filter(
  (i): i is NonNullable<typeof i> => !!i && i.routeName !== suggestedIntegration?.routeName,
);
const emptyStateActions: EmptyStateAction[] = [
  ...(suggestedIntegration
    ? [
        {
          id: `suggested-${suggestedIntegration.slug}`,
          icon: "auto-awesome",
          titleKey: "emptyState.noLLMInsights.suggested",
          titleParams: { name: suggestedIntegration.name },
          descriptionKey: "emptyState.noLLMInsights.suggestedDesc",
          descriptionParams: { name: suggestedIntegration.name },
        } satisfies EmptyStateAction,
      ]
    : []),
  {
    id: "instrument-with-coding-agent",
    icon: "smart-toy",
    titleKey: "emptyState.noLLMInsights.codingAgent",
    descriptionKey: "emptyState.noLLMInsights.codingAgentDesc",
  },
  {
    id: "all-integrations",
    icon: "widgets",
    titleKey: "emptyState.noLLMInsights.action",
    descriptionKey: "emptyState.noLLMInsights.actionDesc",
  },
];

// Every empty-state action opens an in-app integration page. A guide's own
// route (not `ai-integrations`, whose default child redirect lands on the
// first integration and drops the query) is what makes the click land on it.
function onEmptyAction(id?: string) {
  const org_identifier = store.state.selectedOrganization?.identifier;
  if (id === "all-integrations") {
    router.push({ name: "ai-integrations", query: { org_identifier } });
    return;
  }
  if (id === "instrument-with-coding-agent") {
    router.push({ name: "ai-openai-python", query: { org_identifier, tab: "agent" } });
    return;
  }
  const slug = id?.replace(/^(suggested|integration)-/, "");
  const integration =
    suggestedIntegration?.slug === slug
      ? suggestedIntegration
      : popularIntegrations.find((i) => i.slug === slug);
  if (integration) router.push({ name: integration.routeName, query: { org_identifier } });
}

interface KpiCard {
  id: "traces" | "errors" | "ttft" | "task-duration" | "cost" | "tokens";
  label: I18nText;
  /** Material-symbol icon name (OIcon) shown in the card's corner tile. */
  icon: string;
  value: string;
  unit?: string;
  /** Why there is no value. */
  valueTooltip?: I18nText;
  /** Shown before the value, e.g. "≥" when the cost is a lower bound. */
  prefix?: string;
  /** Line under the value; a button when `onNote` is set (unpriced tokens → Model Pricing). */
  note?: string;
  noteTooltip?: I18nText;
  noteTone?: "warning";
  noteTestId?: string;
  onNote?: () => void;
  /** Shown on hover of the label: what the number measures. */
  tooltip?: I18nText | null;
  sparkData?: Array<number | null>;
  sparkColor?: string;
  // True while this card's own value still loads; the other cards are ready when the strip is.
  loading?: boolean;
}

const TASK_DURATION_GAPS: Record<TaskDurationGap, I18nKey> = {
  notLoaded: "traces.lLMInsightsDashboard.taskDurationNotLoaded",
  partial: "traces.lLMInsightsDashboard.latencyPartial",
  noData: "traces.lLMInsightsDashboard.taskDurationNoData",
};

// The tile reached by keyboard: it shows what the pointer gets on hover.
const focusedTile = ref<string | null>(null);
function onTileFocus(id: string, event: FocusEvent) {
  if ((event.target as Element).matches(":focus-visible")) focusedTile.value = id;
}

/** The median as the value and the P95 under it. */
function latencyCard(id: "ttft" | "task-duration", of?: LatencyKPI | null) {
  if (!of) return { id, value: "—" };
  const p95 = splitDuration(of.p95);
  return {
    id,
    ...splitDuration(of.p50),
    note: t("traces.lLMInsightsDashboard.p95SubValue", { value: `${p95.value} ${p95.unit}` }),
    noteTestId: `llm-insights-kpi-${id}-p95`,
  };
}

// Which ranking tables have no rows; one empty beside a filled one would leave a short card by a tall one.
const emptyTables = ref<Record<string, boolean>>({});
const TABLE_PAIR = ["top-errors", "failing-tools"];

/** With exactly one table of the pair empty, both take the full row: the list, then the empty card. */
function tableSpansRow(id: string): boolean {
  if (!TABLE_PAIR.includes(id)) return false;
  const empties = TABLE_PAIR.filter((p) => emptyTables.value[p] === true).length;
  return empties === 1;
}

// A tile lists the traces behind its number; the error tile lists only the failed ones.
function openKpiTraces(card: KpiCard) {
  if (!kpiView.value) return;
  openTraceList(card.id === "errors" ? { errored: true } : {}, card.label, kpiView.value);
}

const kpiCards = computed<KpiCard[]>(() => {
  const { ttft, taskDuration } = kpi.value;
  const noTraces = !(kpi.value.traceCount > 0);
  // Traces with at least one span whose status is ERROR, over all traces.
  const errorRate =
    kpi.value.traceCount > 0 ? (kpi.value.errorCount / kpi.value.traceCount) * 100 : 0;

  // Unpriced spans carry no cost, so the tile is a lower bound ("≥ $X") when the whole-window health check finds unpriced tokens.
  const u = unpriced.value;
  const windowOnly = hasActiveFilters.value || !!envFilterClause.value;
  const filteredPriced = kpi.value.totalCost > 0 || kpi.value.totalTokens === 0;
  const unpricedTokens = windowOnly && filteredPriced ? 0 : (u?.tokens ?? 0);
  // Until the health check answers (or when it fails) unpriced tokens are unknown: $0 is not free and a cost is only a floor.
  const healthPending = !dataHealth.value && !(windowOnly && filteredPriced);
  const kind = costKind(kpi.value.totalCost, kpi.value.totalTokens, unpricedTokens);
  const reading = costReading({
    cost: kpi.value.totalCost,
    tokens: kpi.value.totalTokens,
    unpricedTokens,
    approximateSpans: kpi.value.approximateSpans,
    statusTracked: !!kpi.value.costStatusTracked && !healthPending,
  });
  const costCard: KpiCard = {
    id: "cost",
    label: t("traces.lLMInsightsDashboard.totalCost"),
    icon: "payments",
    ...(reading === "none" || reading === "unpriced"
      ? { value: "—" }
      : splitCost(kpi.value.totalCost)),
    ...(reading === "partial" || (healthPending && reading === "exact")
      ? { prefix: "≥" }
      : reading === "approximate"
        ? { prefix: "≈" }
        : {}),
    // No usage in scope: a price would not change the number.
    ...(reading === "none"
      ? {}
      : u
        ? {
            // Nothing priced: the next step is the price, the token count moves to the tooltip.
            note:
              kind === "unknown"
                ? t("llmDataTrust.tile.addPricing")
                : t(
                    windowOnly
                      ? "llmDataTrust.tile.unpricedWindow"
                      : "llmDataTrust.tile.unpricedTokens",
                    { tokens: formatTokens(u.tokens) },
                  ),
            noteTooltip: t(
              windowOnly
                ? "llmDataTrust.tile.unpricedWindowTooltip"
                : u.pricedSince
                  ? "llmDataTrust.tile.pricedSinceTooltip"
                  : "llmDataTrust.tile.unpricedTooltip",
              { tokens: formatTokens(u.tokens), models: unpricedModelNames.value },
            ),
            noteTone: "warning" as const,
            noteTestId: "llm-insights-cost-unpriced",
            onNote: openUnpricedTab,
          }
        : reading !== "unpriced" || healthPending
          ? {}
          : {
              note: t("llmDataTrust.tile.addPricing"),
              noteTestId: "llm-insights-cost-add-pricing",
              onNote: openUnpricedTab,
            }),
    sparkData: sparklines.value.cost,
    sparkColor: "#0ea5e9",
  };

  // Traffic, then health, then spend: the order of the panel rows below.
  return [
    {
      id: "traces",
      label: t("traces.lLMInsightsDashboard.totalTraces"),
      icon: "account-tree",
      value: formatCompactCount(kpi.value.traceCount),
      sparkData: sparklines.value.traces,
      sparkColor: "#3b82f6",
    },
    {
      id: "errors",
      label: t("traces.lLMInsightsDashboard.errorRate"),
      icon: "error",
      // No traces has no rate, so it reads "—" like the empty cost and token tiles.
      value: noTraces ? "—" : errorRate.toFixed(1),
      unit: noTraces ? "" : "%",
      sparkData: sparklines.value.errorRate,
      sparkColor: "#ef4444",
    },
    {
      ...latencyCard("ttft", ttft),
      label: t("traces.lLMInsightsDashboard.timeToFirstToken"),
      tooltip: t("traces.lLMInsightsDashboard.timeToFirstTokenTooltip"),
      icon: "bolt",
      // Part of an answer does not prove that no span has one.
      valueTooltip: ttft
        ? undefined
        : kpiPartialReasons.value
          ? t("traces.lLMInsightsDashboard.latencyPartial")
          : t("traces.lLMInsightsDashboard.timeToFirstTokenNoData"),
      sparkData: sparklines.value.ttftMicros,
      sparkColor: "#f97316",
    },
    {
      ...latencyCard("task-duration", taskDuration),
      label: t("traces.lLMInsightsDashboard.taskDuration"),
      // Which of the two it measures is known only with a value.
      tooltip:
        taskDuration &&
        (taskDuration.of === "traces"
          ? t("traces.lLMInsightsDashboard.taskDurationTracesTooltip")
          : t("traces.lLMInsightsDashboard.taskDurationRunsTooltip")),
      icon: "schedule",
      valueTooltip: taskDurationGap.value
        ? t(TASK_DURATION_GAPS[taskDurationGap.value])
        : undefined,
      loading: taskDurationLoading.value,
    },
    costCard,
    {
      id: "tokens",
      label: t("traces.lLMInsightsDashboard.totalTokens"),
      icon: "tag",
      value: kpi.value.totalTokens > 0 ? formatTokens(kpi.value.totalTokens) : "—",
      sparkData: sparklines.value.tokens,
      sparkColor: "#a855f7",
    },
  ];
});

// Identity of the agent loadInsights last resolved and loaded for, and the load
// that is between loading the agents and settling the selection. The
// selected-agent watcher below skips both, so the selection loadInsights itself
// seeds (the cascade's first-agent default, then the URL / remembered agent)
// doesn't start a second load that remounts the panels and cancels their
// queries.
let loadedAgentKey = "";
let resolvingLoad = -1;
// A load whose awaits resolve after a newer load began must not fetch, or its stale numbers win the tiles.
let loadSeq = 0;

/** A load with nothing to ask for: the one it replaces must not land, nor its failure cover this one's notice. */
function endWithoutQueries() {
  clearNumbers();
  abortSearchResolve();
  resetDataHealth();
}

/** Stops the totals and the health check of the load before; what was shown stays. */
function endNumbers() {
  cancelAll();
  cancelDataHealth();
}

// Single fetch entry point. Always pulls from the current props (which the
// parent keeps in sync via `recomputeInsightsTimeRange`). Stream selector
// changes, refresh button, and onMounted all funnel through here. `force`
// (manual refresh) bypasses the KPI and agents caches and pulls fresh numbers.
// `windowPicked` (a user's date pick) lets the new window's agents decide an
// auto mode again.
async function loadInsights(
  startTime?: number,
  endTime?: number,
  opts?: { force?: boolean; windowPicked?: boolean },
) {
  const mine = ++loadSeq;
  const load = pageLoad.signal();
  const isLate = () => load.aborted || mine !== loadSeq;
  loadInFlight.value = true;
  // The load before may be the failed one that a check still runs for; this one has its own answer to the filter.
  overlaySeq++;
  checkingFilter.value = false;
  // Before the waits below: an answer for the view left behind would replace what still fits.
  endNumbers();
  try {
    const force = opts?.force ?? false;
    const start = startTime ?? props.startTime;
    const end = endTime ?? props.endTime;
    if (!start || !end) return;
    if (force) {
      const pageKey = props.refreshKey ?? 0;
      if (pageKey !== lastPageRefreshKey) {
        lastPageRefreshKey = pageKey;
      } else {
        clearInsightsCaches();
        localRefreshGen.value++;
      }
      releaseVersionKey = "";
      inFlightReleaseVersions.clear();
      const orgId = store.state.selectedOrganization?.identifier;
      if (orgId) {
        // The charts keep their answers there, and one that mounts after this refresh must not restore an older one.
        void dropFolderPanelCache(orgId, PANEL_CACHE_FOLDER);
        await queryClient.invalidateQueries({
          queryKey: genAiAgentKeys.all(orgId),
          refetchType: "none",
        });
        if (isLate()) return;
      }
    }
    insightsWindow.value = { start, end };
    // Start streams and agents in parallel; gen_ai/agents only needs org and time bounds.
    resolvingLoad = mine;
    try {
      const streamsLoad = ensureStreamsLoaded();
      const agentsLoad =
        genAiAgentMappingAccess.allowed &&
        (!streamsLoaded.value || availableStreams.value.length > 0)
          ? loadAgents(start, end, force)
          : null;
      await streamsLoad;
      if (isLate()) return;
      if (availableStreams.value.length === 0) {
        scopeReady.value = true;
        syncFilterUrl();
        endWithoutQueries();
        return;
      }
      if (agentsLoad && (!modeExplicit.value || filterMode.value === "agent")) {
        await agentsLoad;
      }
    } finally {
      if (resolvingLoad === mine) resolvingLoad = -1;
    }
    if (isLate()) return;
    if ((!modeSettled || opts?.windowPicked) && !modeExplicit.value) {
      filterMode.value = resolveScopeMode(null, agents.value.length, agentsError.value);
    }
    if (!agentsError.value) modeSettled = true;

    if (filterMode.value === "agent") {
      // Seed the cascade from the carried-over env/name/version (URL deep-link,
      // else the persisted last selection) now that the list exists; then clear it.
      if (pendingScope.value && agents.value.length > 0) {
        const { env, name, version, stream } = pendingScope.value;
        selectAgentByScope(env, name, version, stream);
        pendingScope.value = null;
      }
      // Default to the first agent when nothing valid is selected (fresh entry
      // to the tab, or the previously-picked agent is gone for this window).
      // Seeding by name resolves the whole cascade.
      if (!selectedAgent.value && agents.value.length > 0 && !awaitingAgentPick.value) {
        selectAgentByName(agents.value[0].name);
      }
      // Persist the resolved agent variant so a reload restores the same selection.
      if (selectedAgent.value?.name) {
        localStorage.setItem(AGENT_LS_KEY, selectedAgent.value.name);
        localStorage.setItem(ENV_LS_KEY, selectedEnv.value);
        localStorage.setItem(VERSION_LS_KEY, selectedVersion.value);
      }
    }
    loadedAgentKey = agentIdentityKey(selectedAgent.value);
    // Stream comes from the agent (Agent tab) or the picker (Stream tab).
    const stream = effectiveStream.value;
    const queries = hasEligibleStream.value && largeStreamHold(start, end) === null;
    const filterSql = queries ? await resolveActiveSearch(stream, start, end, force) : "";
    if (isLate() || filterSql === null) return;
    const next = viewOf(stream, start, end, filterSql);
    const snap = queries && !force ? kpiCache.get(next.cacheKey) : undefined;
    // Cached totals are up to a minute older and pick the SQL of other panels, so all ask for their window.
    const { startTime: from, endTime: to } = snap?.view ?? next;
    const asked = commitView({ ...next, startTime: from, endTime: to });
    // Mode and selection are final: the panels may mount now, exactly once.
    scopeReady.value = true;

    // Keep the URL in step with the resolved selection (runs even when there's
    // nothing to query, e.g. the Agent tab with no agents).
    syncFilterUrl();

    // A large non-agent scan waits for "Pick an agent" or "Run anyway"; nothing queries meanwhile.
    if (!queries) {
      endWithoutQueries();
      return;
    }
    loadDataHealth(force, from, to);

    if (snap) {
      // Also supersedes an in-flight load for the previous selection, which would otherwise land on these tiles.
      restore({ ...snap, view: asked });
      settleUsage(snap.hasAgentOnlyUsage);
      return;
    }

    const kpiGen = kpiCache.getGeneration();
    // Drop the full-page switch skeleton before awaiting schema/KPIs so panels fetch in parallel.
    kpiPending.value = true;
    switching.value = false;
    const schema = await getStream(stream, "traces", true).catch(() => null);
    if (isLate()) return;
    const fields: { name: string }[] = Array.isArray(schema?.schema) ? schema.schema : [];
    const columns = new Set(fields.map((f) => f.name));
    // Every stream has columns, so an answer without any is a schema that did not load.
    const schemaKnown = columns.size > 0;
    kpiPending.value = false;
    const result = await fetchAll(
      stream,
      start,
      end,
      effectiveAgent.value,
      joinClauses(envFilterClause.value, filterSql),
      columns.has("gen_ai_usage_cost_status"),
      {
        view: asked,
        onAgentOnlyUsage: (found) => !isLate() && settleUsage(found),
        latency: {
          // Without the schema the query itself tells whether the column is there.
          ttft: !schemaKnown || columns.has(TTFT_COLUMN),
          rootAgent: schemaKnown
            ? columns.has(ROOT_AGENT_COLUMN) && columns.has("gen_ai_agent_name")
            : undefined,
        },
      },
    );
    if (isLate()) return;
    if (error.value) void checkFailedFilter();
    // Snapshot this call's result so returning to this selection skips the network.
    // A missing task duration, a partial answer or one built without the schema is not cached, so a return asks again.
    if (result && schemaKnown && !result.taskDurationGap && !result.partialReasons) {
      kpiCache.set(asked.cacheKey, { ...result, view: asked }, kpiGen);
    }
  } finally {
    if (!isLate()) {
      uncommitted.value = false;
      switching.value = false;
      kpiPending.value = false;
      loadInFlight.value = false;
    }
  }
}

// A mode change is an explicit choice, kept in the URL.
function onFilterModeChange(mode: boolean | AcceptableValue | AcceptableValue[]) {
  const next = mode === "agent" ? "agent" : "stream";
  if (next === "stream") awaitingAgentPick.value = false;
  if (next === filterMode.value) return;
  filterMode.value = next;
  modeExplicit.value = true;
  // Entering the Agent tab can wait on the agents list before any KPI fetch —
  // show the skeleton for that stretch so the switch is immediate, not stale.
  if (next === "agent") switching.value = true;
  return loadInsights();
}

function onStreamChange() {
  loadInsights();
}

// Agent selection now flows through the Env→Agent→Version cascade: changing any
// dropdown re-resolves `selectedAgent` (via useAgentScope's reconciler). Reload
// insights whenever that resolved agent changes while in Agent mode, mirroring
// the former @agent-change handler. Keyed on the agent's stream-scoped identity +
// version so a same-named agent in a different stream/version still reloads.
// A stream-mode env pick narrows the page the way a search clause does.
watch(envFilterClause, () => {
  if (filterMode.value === "stream" && scopeReady.value) loadInsights();
});

watch(
  () => agentIdentityKey(selectedAgent.value),
  (key) => {
    if (
      filterMode.value !== "agent" ||
      !scopeReady.value ||
      // Only the current load settles the selection; a pick made while an older one still waits needs its own load.
      resolvingLoad === loadSeq ||
      key === loadedAgentKey
    ) {
      return;
    }
    switching.value = true;
    loadInsights();
  },
);

// Parent calls this on Run Query / Refresh / date-range change, passing
// the freshly computed start/end so we don't have to wait for Vue's
// next-tick prop propagation. `force` is false for the window DateTime replays
// on mount, so entering the page does not bypass the caches. `windowPicked` is
// true only for a user's own date pick: an auto-decided mode is decided again
// for that window (Agent with no agents → Stream), as Agent Behavior does.
async function refresh(startTime?: number, endTime?: number, force = true, windowPicked = false) {
  await loadInsights(startTime, endTime, { force, windowPicked });
}

// The header's Cancel/Refresh: the whole load and a compare run, not just the KPI summary.
const loading = computed(
  () => loadInFlight.value || versionCompare.loadingA.value || versionCompare.loadingB.value,
);

// Cancel, another organization and leaving the page all end its load; nothing still on its way may land.
pageLoad.onEnd(() => {
  resolvingLoad = -1;
  // The next load asks for itself: a request of this one may stop before it answers.
  inFlightReleaseVersions.clear();
  // The agents request is shared, so it runs on and only its result is dropped.
  dropAgentsLoad();
  abortSearchResolve();
  loadInFlight.value = false;
  switching.value = false;
  uncommitted.value = cancelView?.cancelled.value ?? false;
  kpiPending.value = false;
  endNumbers();
  // The cost tile reads the health check, so it must be of the window the totals are of.
  keepDataHealthOfNumbers();
  versionCompare.cancel();
  // A stopped filter check never settles, so its overlay ends here.
  checkingFilter.value = false;
  filterCheck.cancelAll();
});
// The header's Cancel.
const cancel = pageLoad.end;

defineExpose({
  refresh,
  cancel,
  lastRunAt,
  loading,
  compareDateDisabled,
  versionCompare,
  // Exposed for tests: compareMode + the cascade identity refs so the
  // auto-exit-on-identity-change behavior (agent, env, stream) is assertable.
  compareMode,
  comparePair,
  exitCompareMode: leaveCompareMode,
  selectedAgentName,
  selectedEnv,
  selectedVersion,
  activeStream,
  filterMode,
});

onMounted(() => {
  // Only kick off the stream-list load here. The insights fetch is driven by the
  // parent (its DateTime fires an initial `on:date-change` on mount, plus the
  // refresh button) — a single owner, so we don't double-fetch on load.
  ensureStreamsLoaded();
});

// Cancel any in-flight stream queries when the dashboard goes away
// (tab switch, org switch, full page nav). Without this, the server
// keeps streaming results to a component that's no longer there and
// the user pays for work they don't see.
onUnmounted(() => {
  disposed = true;
  clearDashboardStubs();
});
</script>
