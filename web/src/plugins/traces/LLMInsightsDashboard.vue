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
    <!-- Page filter: a WHERE clause over the spans, kept in the URL. -->
    <LLMInsightsSearchBar
      v-if="availableStreams.length > 0 && scopeReady && !compareMode && !emptyOrg"
      ref="searchBarRef"
      :stream="effectiveStream"
      :applied="searchQuery"
      :start-time="startTime"
      :end-time="endTime"
      :error="hasActiveFilters && error ? error : undefined"
      @apply="applySearch"
    />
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
      v-model:selected-agent-name="selectedAgentName"
      v-model:selected-version="selectedVersion"
      data-test="llm-insights"
      all-agents
      agent-skeleton
      :show-agent-toggle="genAiAgentMappingAccess.allowed"
      :agent-toggle-locked-message="
        !genAiAgentMappingAccess.allowed && genAiAgentMappingAccess.visible
          ? genAiAgentMappingAccess.message
          : undefined
      "
      :show-version="!compareMode"
      :labels="{
        agent: t('traces.lLMInsightsDashboard.agent'),
        stream: t('traces.lLMInsightsDashboard.stream'),
        streamLabel: t('traces.sessionsList.streamLabel'),
        allAgents: t('traces.allAgents'),
      }"
      :stream-select-options="streamSelectOptions"
      :envs="envs"
      :agent-names="agentNames"
      :versions="versions"
      :agent-streams="agentStreams"
      :selected-agent-stream="effectiveStream"
      :selected-stream-count="selectedStreamCount"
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
      <template #trailing>
        <!-- Enter compare: only offered when the selected agent actually has ≥2
             versions to compare. A disabled button reads as "broken"; hiding the
             affordance when it can't apply is cleaner (ui-architect empty-affordance
             rule). The tooltip explains the concept when the entry IS available. -->
        <OTooltip
          v-if="aiObsLock.locked.value && !hidingEnterprise && !compareMode"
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
        <OTooltip
          v-else-if="genAiAgentMappingAccess.allowed && canCompare && !compareMode"
          :content="t('traces.lLMInsightsDashboard.compareEntryHint')"
        >
          <OButton
            variant="outline"
            size="sm"
            icon-left="compare-arrows"
            data-test="llm-insights-compare-entry"
            @click="enterCompareMode()"
          >
            {{ t("traces.lLMInsightsDashboard.compareEntry") }}
          </OButton>
        </OTooltip>
        <!-- OSS can't reach Agent mode at all, so `canCompare` (which needs
             real agent-version data) is never meaningful here — show the
             entry locked instead of hiding it, same treatment as the Agent
             toggle above. -->
        <template
          v-else-if="
            !genAiAgentMappingAccess.allowed && genAiAgentMappingAccess.visible && !compareMode
          "
        >
          <OButton
            variant="outline"
            size="sm"
            icon-left="compare-arrows"
            data-test="llm-insights-compare-locked"
            @click="openUpgradeDialog"
          >
            <template #icon-right><OIcon name="lock" size="sm" class="lock-chip" /></template>
            {{ t("traces.lLMInsightsDashboard.compareEntry") }}
          </OButton>
        </template>
        <!-- Exit compare lives in the SAME spot as the enter affordance, so the
             two toggle in place — the user leaves compare where they entered it. -->
        <OButton
          v-else-if="compareMode"
          variant="outline"
          size="sm"
          icon-left="close"
          data-test="llm-insights-compare-exit"
          @click="exitCompareMode"
        >
          {{ t("aiObservability.versionCompare.bar.exit") }}
        </OButton>
        <!-- A setup action, not a scope control, so it sits at the bar's far end. -->
        <OButton
          v-if="!compareMode"
          variant="outline"
          size="icon-md"
          class="ms-auto"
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
      @exit="exitCompareMode"
      @run="onCompareRun"
    />

    <!-- Single-select dashboard body — hidden entirely while compareMode is
         ON (VersionCompareView renders in its place above). Grouped under one
         `<template>` so the v-if/v-else-if chain across skeleton / error /
         empty states / dashboard content stays intact without adding a DOM
         wrapper node. -->
    <template v-if="!compareMode">
      <!-- After the header's Cancel, in place of a skeleton or the previous
         window's numbers. Unmounting the panels also stops their queries. -->
      <OEmptyState
        v-if="cancelled"
        size="hero"
        illustration="query"
        data-test="llm-insights-cancelled"
        :title="t('emptyState.searchCancelled.title')"
        :description="t('traces.lLMInsightsDashboard.cancelledDescription')"
        :action-label="t('common.refresh')"
        action-id="refresh"
        action-icon="refresh"
        @action="emit('refresh')"
      />

      <!-- Full-page skeleton until the stream list is known and the first load
         has settled the mode and the selection (agents list included). The
         panels then mount once, with the final scope, and fire their queries
         in parallel with the KPI fetch (the KPI strip keeps its own skeleton).
         Mounting them earlier meant a mode or agent flip remounted them and
         cancelled their in-flight queries. -->
      <LLMInsightsSkeleton
        v-else-if="!streamsLoaded || !scopeReady || switching"
        :hide-toolbar="streamsLoaded && scopeReady"
        class="px-page-edge flex-1"
      />

      <!-- A failed request, even a filter on first load, is a different signal from "no data yet". -->
      <OEmptyState
        v-else-if="error && (hasLoadedOnce || hasActiveFilters)"
        size="hero"
        illustration="broken-panel"
        variant="error"
        data-test="llm-insights-empty-error"
        :title="t('traces.lLMInsightsDashboard.failedToLoad')"
        :description="raw(error || '')"
        :action-label="t('traces.lLMInsightsDashboard.retry')"
        action-id="retry"
        action-icon="refresh"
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
        <KpiCardRow :columns="5" class="mt-2.5 mb-2.5">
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
        <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
          <div
            v-for="panel in LLM_INSIGHTS_PANELS"
            :key="panel.id"
            :class="panel.layout.colSpan === 2 ? 'xl:col-span-2' : ''"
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

      <div v-else class="px-page-edge flex-1 overflow-y-auto pb-3">
        <!-- AI data health: hidden when every check passes. -->
        <LLMDataHealthStrip
          :health="dataHealth"
          :loading="dataHealthLoading"
          :error="dataHealthError"
          :stream="effectiveStream"
          :checked-window="dataHealthWindow"
          :samples="dataHealthSamples"
          :samples-loading="dataHealthSamplesLoading"
          @rerun="loadDataHealth(true)"
          @load-samples="fetchSamples"
          @view-trace="onViewTrace"
        />
        <!-- A new agent version against the previous one. Enterprise only. -->
        <ReleaseWatchCard
          v-if="
            genAiAgentMappingAccess.allowed && filterMode === 'agent' && releaseVariants.length > 1
          "
          :variants="releaseVariants"
          :stream="effectiveStream"
          class="mt-2.5"
          @open-compare="(p) => enterCompareMode({ a: p.prev.version!, b: p.next.version! })"
        />
        <!-- KPI strip: keep a skeleton until the first KPI result lands so the
           cards never flash zeros. The panels below render regardless, so
           their queries fire in parallel with the KPI fetch. -->
        <LLMInsightsSkeleton v-if="kpiLoading || !hasLoadedOnce" kpi-only class="mb-2.5" />
        <!-- KPI Cards Row -->
        <KpiCardRow v-else :columns="5" class="mt-2.5 mb-2.5">
          <div
            v-for="card in kpiCards"
            :key="card.id"
            :data-test="`llm-insights-kpi-${card.id}`"
            class="bg-card-glass-bg rounded-default border-border-default flex min-w-0 flex-col gap-1 border px-3.5 py-2.5 max-lg:shrink-0 max-lg:basis-auto max-lg:gap-0.5 max-lg:px-2 max-lg:py-1.5"
          >
            <!-- P95 rides its own (slower) query — skeleton the WHOLE card while
               it loads, matching the initial strip skeleton tile (see
               LLMInsightsSkeleton). Its sparkline comes from the histogram, but
               showing a chart before the number reads as ready, so we hold both. -->
            <template v-if="card.loading">
              <div class="mb-1 flex items-center justify-between gap-2">
                <OSkeleton type="text" class="h-3 w-[60%]" />
                <OSkeleton type="text" class="h-6 w-6 shrink-0" />
              </div>
              <OSkeleton type="text" class="h-6 w-[55%]" />
            </template>
            <template v-else>
              <!-- The label stays visible at every width; a compact tile
                 without it is a bare number. -->
              <div class="flex flex-col gap-1 max-lg:gap-0.5">
                <div class="mb-1 flex items-center justify-between gap-2 max-lg:mb-0">
                  <OTooltip :content="card.tooltip" :disabled="!card.tooltip">
                    <OTruncatedText
                      as="div"
                      class="text-2xs text-text-secondary leading-normal font-semibold"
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
                <div class="flex items-baseline gap-[0.2rem]" data-test="llm-insights-kpi-value">
                  <span
                    v-if="card.prefix"
                    class="text-text-secondary text-lg leading-none font-bold max-lg:text-base"
                    >{{ card.prefix }}</span
                  >
                  <span class="text-text-secondary text-2xl leading-none font-bold max-lg:text-lg">
                    {{ card.value }}
                  </span>
                  <span v-if="card.unit" class="text-compact text-text-secondary font-semibold">
                    {{ card.unit }}
                  </span>
                </div>
                <button
                  v-if="card.note && card.onNote"
                  type="button"
                  class="text-2xs self-start text-left underline-offset-2 hover:underline"
                  :class="
                    card.noteTone === 'warning' ? 'text-status-warning-text' : 'text-text-secondary'
                  "
                  :title="card.noteTooltip"
                  :data-test="card.noteTestId"
                  @click="card.onNote"
                >
                  {{ card.note }}
                </button>
                <span
                  v-else-if="card.note"
                  class="text-2xs text-text-secondary"
                  :data-test="card.noteTestId"
                  >{{ card.note }}</span
                >
              </div>
              <KpiSparkline
                v-if="card.sparkData && card.sparkData.length > 1"
                :data="card.sparkData"
                :color="card.sparkColor"
                :height="32"
                class="mt-auto max-lg:hidden"
              />
            </template>
          </div>
        </KpiCardRow>

        <!-- Trend panels (config-driven). The key carries the panel-cache id
           (stream + agent + window), so changing tab / agent / time range
           REMOUNTS each panel. That remount is deliberate: PanelSchemaRenderer
           only consults its IndexedDB cache on mount (runCount === 0), so a
           remount is what lets it restore an already-fetched result instead of
           re-querying. Same selection + window → instant cache hit; a new one →
           a clean miss that fetches. -->
        <!-- One column below xl: at 1024 px a half-width panel leaves its table too narrow. -->
        <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
          <div
            v-for="panel in LLM_INSIGHTS_PANELS"
            :key="`${panel.id}::${panelCacheDashboardId}`"
            :class="panel.layout.colSpan === 2 ? 'xl:col-span-2' : ''"
          >
            <!-- Table panels use OTable (interactive, app-navigation) — matches
               the other AI Observability tables; every chart panel renders
               through the shared dashboards engine (PanelSchemaRenderer). -->
            <!-- Errors by message: a row click lists the traces with that error. -->
            <LLMTopErrorsTable
              v-if="panel.type === 'error-table'"
              :panel="panel"
              :stream-name="effectiveStream"
              :start-time="startTime"
              :end-time="endTime"
              :agent-filter="scopeClause"
              @drill="onDrill"
            />
            <!-- The failing-tools ranking: a table, a row click lists the failed traces. -->
            <LLMFailingToolsTable
              v-else-if="panel.type === 'tool-table'"
              :panel="panel"
              :stream-name="effectiveStream"
              :start-time="startTime"
              :end-time="endTime"
              :agent-filter="scopeClause"
              @drill="onDrill"
            />
            <LLMSchemaPanel
              v-else
              :panel="panel"
              :streamName="effectiveStream"
              :startTime="startTime"
              :endTime="endTime"
              :agent-filter="scopeClause"
              :dashboard-id="panelCacheDashboardId"
              :folder-id="PANEL_CACHE_FOLDER"
              :alert-agent="effectiveAgent?.name ?? null"
              @drill="onDrill"
            />
          </div>
        </div>

        <!-- Below the trends: it breaks the cost trend down. -->
        <LLMCostAttribution
          :stream="effectiveStream"
          :scope="scopeClause"
          :start-time="startTime"
          :end-time="endTime"
          class="mt-2.5"
          @filter="(dim, value) => setFilter(dim, value)"
        />

        <!-- Agent behavior signals (loops / failure taxonomy) moved to their own
           dedicated "Agent Behavior" page under Monitor. LLM Insights keeps the
           cost/latency/error story; behavior lives beside Agent Graph. -->
      </div>
    </template>

    <AiAlertPackDialog v-model:open="alertPackOpen" :default-stream="effectiveStream" />

    <!-- The traces behind a clicked chart point or tile. -->
    <LLMTraceListDrawer
      v-model:open="traceListOpen"
      :stream="effectiveStream"
      :scope="scopeClause"
      :selection="traceListSelection"
      :title="traceListTitle"
      :subtitle="traceListSubtitle"
      @view-trace="onViewTrace"
      @filter="onFilterToModel"
      @open-in-traces="openTraceListInTraces"
    />

    <!-- Last, so the trace drawer stacks over the trace list. -->
    <AiTraceDrawer v-model:open="traceDrawerOpen" :trace="drawerTrace" />
  </div>
</template>

<script lang="ts" setup>
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from "vue";
import type { AcceptableValue } from "reka-ui";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { isLeavingRoute, trackPendingNavigation } from "@/utils/pendingNavigation";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useLLMInsights } from "./composables/useLLMInsights";
import { splitNumberWithUnit, splitDuration, splitCost } from "./llmInsightsDashboard.utils";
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
  searchFilterSql,
  type FilterDim,
  type LLMPanelDrill,
  type TraceListSelection,
} from "./llmInsightsDrill";
import { b64EncodeUnicode } from "@/utils/zincutils";
import { timestampToTimezoneDate } from "@/utils/timezone";
import type { AiDrawerTrace } from "./AiTraceDrawer.types";
import { useLLMDataHealth } from "./composables/useLLMDataHealth";
import { costKind, unpricedSummary, pricingGapsRoute } from "./llmDataTrust.utils";
import { formatTokens } from "@/utils/llmUtils";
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
import { LLM_INSIGHTS_PANELS, autoHistogramBucketMicros } from "./config/llmInsightsPanels";
import { kpiCache, selectionKey } from "./llmInsightsCache";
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
  rememberModeChoice,
  scopeUrlQuery,
  agentIdentityKey,
  type ScopeMode,
} from "@/enterprise/composables/useAgentScope";
import { replaceRouteQuery } from "@/utils/url/replaceRouteQuery";
import { buildAgentTraceFilter } from "./llmAgentFilter";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import VersionCompareView from "@/enterprise/components/AIObservability/VersionCompareView.vue";
import { useVersionCompare } from "./composables/useVersionCompare";
import analytics from "@/services/product_analytics";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { useHidingEnterpriseFeatures } from "@/utils/enterpriseFeatures";

const { t } = useI18nTyped();
const { getStreams } = useStreams(t);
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
}

const props = defineProps<Props>();
// The cancelled state's Refresh: the page re-anchors a relative window before it reloads.
const emit = defineEmits<{ (e: "refresh"): void }>();

// --- Stream selection (mirrors ServiceGraph's pattern) ---
const STREAM_LS_KEY = "llmInsights_streamFilter";

const {
  kpi,
  sparklines,
  loading: kpiLoading,
  p95Loading,
  p95Unavailable,
  error,
  fetchAll,
  restore,
  cancelAll,
  hasLoadedOnce,
  availableStreams,
  streamsLoaded,
} = useLLMInsights();

// AI data health also feeds the Total Cost tile's unpriced note.
const {
  health: dataHealth,
  checkedWindow: dataHealthWindow,
  loading: dataHealthLoading,
  error: dataHealthError,
  samples: dataHealthSamples,
  samplesLoading: dataHealthSamplesLoading,
  fetchHealth,
  fetchSamples,
  reset: resetDataHealth,
} = useLLMDataHealth();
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
function loadDataHealth(refresh = false, start = props.startTime, end = props.endTime) {
  const agent = effectiveAgent.value;
  fetchHealth(store.state.selectedOrganization?.identifier ?? "", {
    stream_name: effectiveStream.value,
    start_time: start,
    end_time: end,
    agent: agent?.name,
    agent_id: agent?.id,
    env: agent?.env,
    version: agent?.version,
    refresh,
  });
}
// The tile's unpriced note comes from the health check, so open the window it counted.
function openUnpricedTab() {
  router.push(
    pricingGapsRoute(
      effectiveStream.value,
      store.state.selectedOrganization?.identifier ?? "",
      dataHealthWindow.value,
    ),
  );
}

// activeStream is component-local (drives the select v-model), but its
// initial value falls back to localStorage / parent prop. Once the streams
// list is reconciled, it's clamped to a valid option.
const activeStream = ref<string>(
  urlScope.stream || localStorage.getItem(STREAM_LS_KEY) || props.streamName || "",
);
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
// True from the header's Cancel until the next load starts; the body shows a cancelled state meanwhile.
const cancelled = ref(false);
// True while the latest loadInsights runs, from the stream list and agents through P95.
const loadInFlight = ref(false);

// Filter mode: "stream" = view a whole stream; "agent" = view a single agent,
// whose source stream + trace filter both come from the agents API.
// Cloud registers the SAME enterprise route tree and backend as an enterprise
// build (see router/index.ts's userCloudRoutes() picked for isCloud too) — only
// a true OSS build lacks the agent-mapping API this gates. Goes through the
// shared `genAiAgentMapping` registry entry (also used by SessionsList.vue
// and the Settings Gen AI Agent Mapping tab) so a future backend flag only
// has to change in one place (see enterpriseFeatures.ts).
const genAiAgentMappingAccess = useLockedAffordance("genAiAgentMapping");
const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
const aiObsLock = useLicenseLock("ai_observability");
const hidingEnterprise = useHidingEnterpriseFeatures();
// The mode the user asked for (URL `type`/`agent`, else the remembered toggle),
// or null when the agents list decides: Agent when the window has agents,
// Stream when it has none (see loadInsights). OSS has no agent-mapping API and a
// locked AI license cannot use it, so both are pinned to Stream. Until the mode
// is resolved the panels stay unmounted, so they mount once, with the final
// mode, and no query is started and then cancelled by a mode flip.
const explicitMode =
  genAiAgentMappingAccess.value.allowed && !aiObsLock.locked.value
    ? explicitScopeMode(urlScope)
    : "stream";
const filterMode = ref<ScopeMode>(explicitMode ?? "stream");
const modeExplicit = ref(explicitMode !== null);
// False until the first loadInsights has settled the mode and the selection;
// the panels and the scope bar wait for it.
const scopeReady = ref(false);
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
  agentsError,
  agentsLoadFailed,
  agentEmpty,
  noAgentIdentity,
  streamSelectOptions,
  selectedStreamCount,
  selectedAgent,
  effectiveStream,
  effectiveAgent,
  envs,
  agentNames,
  versions,
  selectedEnv,
  selectedAgentName,
  selectedVersion,
  agentStreams,
  selectedAgentStream,
  selectAgentByName,
  selectAgentByScope,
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
  t,
});

// Read over the wide window: the previous version usually has no spans in a short window right after a rollout.
const releaseVersionList = ref<GenAiAgentListItem[]>([]);
let releaseVersionSeq = 0;

async function loadReleaseVersions() {
  const mine = ++releaseVersionSeq;
  const orgId = store.state.selectedOrganization?.identifier;
  if (
    !genAiAgentMappingAccess.value.allowed ||
    filterMode.value !== "agent" ||
    !orgId ||
    !selectedAgentName.value
  ) {
    releaseVersionList.value = [];
    return;
  }
  const list = await genAiAgentMappingService
    .listVersionsForCompare(
      orgId,
      selectedAgentName.value,
      selectedEnv.value === "__unset__" ? null : selectedEnv.value || null,
      Date.now() * 1000,
      props.startTime,
    )
    .catch(() => []);
  if (mine === releaseVersionSeq) releaseVersionList.value = list;
}

watch(
  [
    filterMode,
    selectedAgentName,
    selectedEnv,
    effectiveStream,
    () => store.state.selectedOrganization?.identifier,
    // A refresh or a new window may follow a rollout.
    () => props.endTime,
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
    if (
      selectedEnv.value === "__unset__" ? a.env : selectedEnv.value && a.env !== selectedEnv.value
    ) {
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
const filterClause = computed(() => searchFilterSql(effectiveStream.value, searchQuery.value));
// What every panel and the trace list filter on: the agent, then the page filter.
const scopeClause = computed(() =>
  [agentFilterClause.value, filterClause.value].filter(Boolean).join(" AND "),
);

const scopeBarRef = ref<{ openAgentPicker: () => void } | null>(null);
const searchBarRef = ref<{ focus: () => void } | null>(null);
const streamStats = ref<Record<string, StreamSizeStats>>({});
// Streams flagged as LLM-only never need the notice: every span there is one the page reads.
const llmOnlyStreams = ref<string[]>([]);
// "Pick an agent" holds the page in Agent mode until the user chooses one in the picker.
const awaitingAgentPick = ref(false);
// The window the last load ran over, so the notice and the hold judge the same range.
const insightsWindow = ref({ start: props.startTime, end: props.endTime });
const largeStreamGate = useLargeStreamGate(
  () => store.state.selectedOrganization?.identifier ?? "",
  () => largeStreamThreshold(store.state.zoConfig),
);

function largeStreamHold(start: number, end: number): number | null {
  const stream = effectiveStream.value;
  return largeStreamGate.heldBytes({
    mode: filterMode.value,
    agentSelected: !!selectedAgent.value && !awaitingAgentPick.value,
    searchQuery: searchQuery.value,
    stream,
    agentStreams: llmOnlyStreams.value,
    stats: streamStats.value[stream],
    start,
    end,
  });
}

const largeStreamBytes = computed(() =>
  largeStreamHold(insightsWindow.value.start, insightsWindow.value.end),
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
  if (!awaitingAgentPick.value) return;
  awaitingAgentPick.value = false;
  await nextTick();
  // A changed agent reloads through the identity watcher; re-picking the same one needs a load here.
  if (agentIdentityKey(selectedAgent.value) !== loadedAgentKey) return;
  switching.value = true;
  loadInsights();
}

function applySearch(query: string) {
  if (query === searchQuery.value) return;
  searchQuery.value = query;
  loadInsights();
}

// A clicked model series or Cost by row narrows the search to that value.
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
const versionCompare = useVersionCompare();

// Counts only the effective stream's versions: one seen only in another stream would leave Version B empty.
const canCompare = computed(() => {
  if (!selectedAgentName.value) return false;
  const unsetEnv = selectedEnv.value === "__unset__";
  const inStream = new Set(
    agents.value
      .filter(
        (a) =>
          a.version &&
          a.name === selectedAgentName.value &&
          a.source_stream === effectiveStream.value &&
          (unsetEnv ? !a.env : !selectedEnv.value || a.env === selectedEnv.value),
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
      unsetEnv ? null : selectedEnv.value,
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
  versionCompare.windows.value = null;
  versionCompare.result.value = null;
  // Force a fresh setPair() (and its intentional blank) on the next compare entry.
  lastComparePairKey.value = null;
}

async function onCompareRun(payload: {
  a: GenAiAgentListItem;
  b: GenAiAgentListItem;
  align: "sinceRollout" | "sameWallClock" | "manual";
  manual?: { a?: { start: number; end: number }; b?: { start: number; end: number } };
}) {
  compareAlign.value = payload.align;
  versionCompare.align.value = payload.align;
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

// --- Panel result cache (the dashboards IndexedDB cache) --------------------
// PanelSchemaRenderer restores a panel's data from IndexedDB on mount and skips
// the query when the cache key matches — the same mechanism the Dashboards page
// uses to survive panel remounts. It's keyed `folderId:dashboardId:panelId` and
// is a no-op unless all three are non-empty (usePanelCache), so we mint a
// stable, scoped identity for our panels:
//   folder      → one constant bucket for this whole page.
//   dashboardId → org + stream + agent + time window, so a different selection
//                 or a new window is a clean miss (fresh fetch) while the same
//                 one is a hit. Built from the agent NAME, never the SQL filter,
//                 so no query text leaks into ids/URLs.
//   panelId     → the schema's `llm-<panel.id>` (set in buildLLMPanelSchema).
//
// This SAME id is the canonical "which selection are we looking at" key for the
// whole page: it's the panel dashboardId, the KPI cache key, AND the error
// table's cache key (passed down as a prop) — so all three caches agree on one
// identity instead of each deriving its own. `agentKey` is the agent variant, or
// a placeholder when there's no agent (`_stream` on the Stream tab, `_none` on
// the Agent tab before one resolves) — handled here, in one place.
const PANEL_CACHE_FOLDER = "ai-llm-insights";
// Env/version are part of the key: each variant filters to different data, so sharing a name must not share a cache slot.
function selectionAgentKey(): string {
  // The page filter narrows the data, so it is part of the identity too.
  const f = hasActiveFilters.value ? `::${searchQuery.value}` : "";
  if (filterMode.value !== "agent") return `_stream${f}`;
  const a = effectiveAgent.value;
  return a ? `${a.name}::${a.env ?? ""}::${a.version ?? ""}${f}` : `_none${f}`;
}
const panelCacheDashboardId = computed(() => {
  const agentKey = selectionAgentKey();
  return selectionKey(
    store.state.selectedOrganization?.identifier ?? "",
    effectiveStream.value,
    agentKey,
    props.startTime,
    props.endTime,
  );
});
// PanelSchemaRenderer (via its annotation composable) calls getDashboard() on
// mount, which hits the network for any dashboardId not already in the Vuex
// store. Our id is synthetic and never loaded, so without help every panel
// mount would fire a GET /dashboards/<id>. Seeding a tiny empty-dashboard stub
// makes getDashboard a store lookup instead — no request, no SQL in the URL.
// Direct assignment (not the setDashboardData action) on purpose: that action
// REPLACES the whole map and would evict real dashboards. Empty `tabs` means
// getDashboard's duplicate-panel-id repair can't fire, so it never saves.
// A *synchronous* watcher seeds the stub the instant the id changes — before
// any render — so it wins the race against the panel's onMounted even on the
// Agent tab, whose id settles through several intermediate values during the
// async agent lookup (each of which would otherwise remount a panel and fire
// its own getDashboard).
function ensurePanelCacheStub(id: string) {
  const all = store.state.organizationData?.allDashboardData;
  if (all && id && !all[id]) {
    all[id] = {
      title: "",
      dashboardId: id,
      tabs: [],
      variables: { list: [] },
      version: 5,
    };
  }
}
watch(panelCacheDashboardId, (id) => ensurePanelCacheStub(id), {
  immediate: true,
  flush: "sync",
});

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
const traceListTitle = ref<I18nText>(raw(""));
const traceListSubtitle = ref<I18nText | undefined>(undefined);

function openTraceList(sel: Partial<TraceListSelection>, title: I18nText) {
  const selection: TraceListSelection = {
    startTime: props.startTime,
    endTime: props.endTime,
    ...sel,
  };
  traceListSelection.value = selection;
  traceListTitle.value = title;
  const tz = store.state.timezone || "UTC";
  traceListSubtitle.value = t("llmInsightsDrill.window", {
    from: timestampToTimezoneDate(selection.startTime, tz, "MMM d HH:mm"),
    to: timestampToTimezoneDate(selection.endTime, tz, "MMM d HH:mm"),
  });
  traceListOpen.value = true;
}

// A clicked bar or point: its series, inside its time bucket on a time axis.
function onDrill(d: LLMPanelDrill) {
  const drill = d.panel.drill;
  if (!drill) return;
  const start = d.atMicros ?? props.startTime;
  const end =
    d.atMicros !== null
      ? d.atMicros + autoHistogramBucketMicros(props.startTime, props.endTime)
      : props.endTime;
  // The series past the top N fold into "others": no one value selects them.
  if (d.panel.query.topSeries?.others && d.series === "others") return;
  // Usage with no model (agent span only) lists those traces, not a model.
  const agentOnly = d.panel.id === "cost-trend" && d.series === t("llmAttribution.unattributed");
  // A measure says what its series lists: the OK or the errored part of a bar.
  const measure = d.panel.query.measures?.find((m) => t(m.labelKey) === d.series);
  // The title names the series; the only empty one is the Top errors row with no message.
  const series = d.series || t("aiObservability.panels.topErrors.noMessage");
  const bySeries = !!drill.seriesSql && !agentOnly;
  openTraceList(
    {
      startTime: Math.max(start, props.startTime),
      endTime: Math.min(end, props.endTime),
      seriesSql: bySeries ? drill.seriesSql : undefined,
      seriesValue: bySeries ? (d.series ?? undefined) : undefined,
      errored: measure?.errored ?? drill.errored,
      ...(agentOnly ? { agentOnly: true } : {}),
    },
    t("llmInsightsDrill.title", { panel: t(d.panel.titleKey), series }),
  );
}

function onFilterToModel(model: string) {
  traceListOpen.value = false;
  setFilter("model", model);
}

function openTraceListInTraces() {
  const sel = traceListSelection.value;
  if (!sel) return;
  const where = [
    scopeClause.value,
    sel.seriesSql && sel.seriesValue !== undefined
      ? `${sel.seriesSql} = ${sqlLiteral(sel.seriesValue)}`
      : "",
    // A span filter cannot say "no errored span in the trace", so OK traces open unfiltered.
    sel.errored ? "span_status = 'ERROR'" : "",
    // Nor "usage only on the agent span": the agent spans are where that usage is.
    sel.agentOnly ? "gen_ai_operation_name = 'invoke_agent'" : "",
  ]
    .filter(Boolean)
    .join(" AND ");
  const href = router.resolve({
    name: "traces",
    query: {
      stream: effectiveStream.value,
      from: String(sel.startTime),
      to: String(sel.endTime),
      query: b64EncodeUnicode(where),
      org_identifier: store.state.selectedOrganization?.identifier,
      tab: "traces",
    },
  }).href;
  window.open(href, "_blank");
}

function onViewTrace(traceId: string) {
  if (!traceId) return;
  drawerTrace.value = {
    traceId,
    stream: effectiveStream.value,
    startTime: props.startTime,
    endTime: props.endTime,
  };
  traceDrawerOpen.value = true;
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
    const list = res?.list || [];
    const llmStreams = list.filter((stream: any) => stream?.settings?.is_llm_stream !== false);
    streamStats.value = Object.fromEntries(
      llmStreams.map((stream: any) => [stream.name, stream.stats ?? {}]),
    );
    llmOnlyStreams.value = llmStreams
      .filter((stream: any) => stream?.settings?.is_llm_stream === true)
      .map((stream: any) => stream.name);
    availableStreams.value = llmStreams.map((stream: any) => stream.name);
    if (!availableStreams.value.includes(activeStream.value)) {
      activeStream.value = availableStreams.value[0] || "";
    }
  } catch (e) {
    console.error("Error loading trace streams:", e);
    availableStreams.value = [];
    activeStream.value = "";
  } finally {
    streamsLoaded.value = true;
  }
}

// Agents for the window, through useAgentScope's single loader (one request
// per window bucket; `force` only on a user refresh). Then seed the panel-cache
// stub for every selection at this window — the Stream tab plus each agent — so
// a cold tab/agent switch that mounts the panels before the per-id sync watcher
// fires still finds getDashboard a store lookup.
async function loadAgents(start: number, end: number, force: boolean) {
  await loadAgentList(start, end, force);
  const orgId = store.state.selectedOrganization?.identifier ?? "";
  ensurePanelCacheStub(selectionKey(orgId, activeStream.value, "_stream", start, end));
  for (const a of agents.value) {
    ensurePanelCacheStub(
      selectionKey(
        orgId,
        a.source_stream,
        `${a.name}::${a.env ?? ""}::${a.version ?? ""}`,
        start,
        end,
      ),
    );
  }
}

const hasData = computed(() => kpi.value.requestCount > 0);

// DataFusion returns "Schema error: No field named gen_ai_..." when the
// chosen stream lacks LLM instrumentation. Detect that specific case so we
// can show a friendly empty state instead of the generic error fallback.
const streamHasNoLLMFields = computed(() => {
  if (!error.value) return false;
  const msg = String(error.value);
  return /No field named\s+gen_ai_/i.test(msg);
});

// Drives the consolidated OEmptyState branch in the template. True for any
// shape of "no LLM data right now": no LLM streams in the org, the active
// stream has no gen_ai_* fields, or the load completed and the KPI rollup
// came back empty. The dashboard's KPI tiles + trend panels render only
// when this is false — so we never show "0" tiles next to empty charts.
//
// The "empty KPI" clause is gated on `!loading`: a refresh resets the KPI to
// EMPTY_KPI before the new result lands, so without this guard the empty state
// would flash mid-refresh (hasData briefly false while a fetch is in flight).
const isEmpty = computed<boolean>(
  () =>
    streamsLoaded.value &&
    (availableStreams.value.length === 0 ||
      streamHasNoLLMFields.value ||
      (largeStreamBytes.value === null &&
        hasLoadedOnce.value &&
        !hasData.value &&
        !kpiLoading.value &&
        !hasActiveFilters.value)),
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
  id: "traces" | "errors" | "p95" | "cost" | "tokens";
  label: I18nText;
  /** Material-symbol icon name (OIcon) shown in the card's corner tile. */
  icon: string;
  value: string;
  unit?: string;
  /** Shown before the value, e.g. "≥" when the cost is a lower bound. */
  prefix?: string;
  /** Line under the value; a button when `onNote` is set (unpriced tokens → Model Pricing). */
  note?: string;
  noteTooltip?: string;
  noteTone?: "warning";
  noteTestId?: string;
  onNote?: () => void;
  /** Shown on hover of the label: what the number measures. */
  tooltip?: I18nText;
  sparkData?: number[];
  sparkColor?: string;
  // True while this card's own value is still loading (P95 only — it rides a
  // separate query). The histogram-backed cards are ready when the strip is.
  loading?: boolean;
}

const kpiCards = computed<KpiCard[]>(() => {
  const tokens = splitNumberWithUnit(kpi.value.totalTokens);
  const traces = splitNumberWithUnit(kpi.value.traceCount);
  const p95 = splitDuration(kpi.value.p95DurationMicros);
  // Traces with at least one span whose status is ERROR, over all traces.
  const errorRate =
    kpi.value.traceCount > 0 ? (kpi.value.errorCount / kpi.value.traceCount) * 100 : 0;

  // Unpriced spans carry no cost, so the tile is a lower bound ("≥ $X") when the whole-window health check finds unpriced tokens.
  const u = unpriced.value;
  const windowOnly = hasActiveFilters.value;
  const filteredPriced = kpi.value.totalCost > 0 || kpi.value.totalTokens === 0;
  const kind = costKind(
    kpi.value.totalCost,
    kpi.value.totalTokens,
    windowOnly && filteredPriced ? 0 : (u?.tokens ?? 0),
  );
  const costCard: KpiCard = {
    id: "cost",
    label: t("traces.lLMInsightsDashboard.totalCost"),
    icon: "payments",
    ...(kind === "unknown"
      ? { value: t("llmDataTrust.cost.unknown") }
      : splitCost(kpi.value.totalCost)),
    ...(kind === "partial" ? { prefix: "≥" } : {}),
    ...(u
      ? {
          note: t(
            windowOnly ? "llmDataTrust.tile.unpricedWindow" : "llmDataTrust.tile.unpricedTokens",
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
      : {}),
    sparkData: sparklines.value.cost,
    sparkColor: "#0ea5e9",
  };

  // Traffic, then health, then spend: the order of the panel rows below.
  return [
    {
      id: "traces",
      label: t("traces.lLMInsightsDashboard.totalTraces"),
      icon: "account-tree",
      value: traces.value,
      unit: traces.unit,
      sparkData: sparklines.value.traces,
      sparkColor: "#3b82f6",
    },
    {
      id: "errors",
      label: t("traces.lLMInsightsDashboard.errorRate"),
      icon: "error",
      value: errorRate.toFixed(1),
      unit: "%",
      sparkData: sparklines.value.errorRate,
      sparkColor: "#ef4444",
    },
    {
      id: "p95",
      label: t("traces.lLMInsightsDashboard.p95Latency"),
      icon: "schedule",
      value: p95Unavailable.value ? "—" : p95.value,
      unit: p95Unavailable.value ? "" : p95.unit,
      sparkData: sparklines.value.p95Micros,
      sparkColor: "#f97316",
      loading: p95Loading.value,
    },
    costCard,
    {
      id: "tokens",
      label: t("traces.lLMInsightsDashboard.totalTokens"),
      icon: "tag",
      value: tokens.value,
      unit: tokens.unit,
      sparkData: sparklines.value.tokens,
      sparkColor: "#a855f7",
    },
  ];
});

// The KPI strip is dashboard-owned (fetched by useLLMInsights), so it can't ride
// the chart panels' IndexedDB cache. `kpiCache` (shared module singleton — see
// llmInsightsCache.ts) is its in-memory equivalent, keyed by the same
// stream+agent+window scope and restored on a tab toggle / same-window revisit.
function kpiCacheKey(start: number, end: number): string {
  const agentKey = selectionAgentKey();
  return selectionKey(
    store.state.selectedOrganization?.identifier ?? "",
    effectiveStream.value,
    agentKey,
    start,
    end,
  );
}

// Identity of the agent loadInsights last resolved and loaded for, and whether
// a loadInsights is between loading the agents and settling the selection. The
// selected-agent watcher below skips both, so the selection loadInsights itself
// seeds (the cascade's first-agent default, then the URL / remembered agent)
// doesn't start a second load that remounts the panels and cancels their
// queries.
let loadedAgentKey = "";
let resolvingScope = 0;
// A load whose awaits resolve after a newer load began must not fetch, or its stale numbers win the tiles.
let loadSeq = 0;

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
  loadInFlight.value = true;
  try {
    const force = opts?.force ?? false;
    const start = startTime ?? props.startTime;
    const end = endTime ?? props.endTime;
    if (!start || !end) return;
    insightsWindow.value = { start, end };
    cancelled.value = false;
    // Stream-mode reads `effectiveStream` from `activeStream`, which is only set
    // once the stream list loads — so make sure that's done before we fetch,
    // regardless of whether this call raced ahead of the mount's stream load.
    await ensureStreamsLoaded();
    if (mine !== loadSeq) return;

    // The agents list decides the mode (when the user didn't choose one), fills
    // the Agent cascade and the stream picker's agent counts, and drives the
    // "No agent identity found" banner — one request per window.
    resolvingScope++;
    try {
      if (genAiAgentMappingAccess.value.allowed && availableStreams.value.length > 0) {
        const agentsLoad = loadAgents(start, end, force);
        // Explicit Stream queries need no agent identity. Counts and the
        // instrumentation banner can settle after the panels start loading.
        if (!modeExplicit.value || filterMode.value === "agent") await agentsLoad;
      }
    } finally {
      resolvingScope--;
    }
    if (mine !== loadSeq) return;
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
    } else {
      localStorage.setItem(STREAM_LS_KEY, activeStream.value);
    }
    loadedAgentKey = agentIdentityKey(selectedAgent.value);
    // Mode and selection are final: the panels may mount now, exactly once.
    scopeReady.value = true;

    // Keep the URL in step with the resolved selection (runs even when there's
    // nothing to query, e.g. the Agent tab with no agents).
    syncFilterUrl();

    // Stream comes from the agent (Agent tab) or the picker (Stream tab).
    const stream = effectiveStream.value;
    if (!stream) {
      resetDataHealth();
      return;
    }
    // A large non-agent scan waits for "Pick an agent" or "Run anyway"; nothing queries meanwhile.
    if (largeStreamHold(start, end) !== null) {
      cancelAll();
      resetDataHealth();
      return;
    }
    // Data health runs alongside (server-cached ~1 min; a manual refresh re-runs it).
    loadDataHealth(force, start, end);

    // Per-selection KPI retention: restore the summary numbers for this exact
    // stream+agent+window instead of refetching on a tab toggle. `force`
    // (manual refresh) skips the cache.
    const ck = kpiCacheKey(start, end);
    if (!force && kpiCache.has(ck)) {
      const snap = kpiCache.get(ck)!;
      // Also supersedes an in-flight load for the previous selection, which would otherwise land on these tiles.
      restore(snap);
      lastRunAt.value = snap.lastRunAt;
      return;
    }

    const result = await fetchAll(stream, start, end, effectiveAgent.value, filterClause.value);
    // Snapshot this call's result so returning to this selection skips the network.
    // A failed P95 is not cached, so a return to this selection asks for it again.
    if (result && !p95Unavailable.value) {
      kpiCache.set(ck, { ...result, lastRunAt: lastRunAt.value });
    }
  } finally {
    // The switch is resolved (data ready, or we bailed early) — drop the switch
    // skeleton. Any in-flight KPI/panel fetch keeps its own skeleton from here.
    if (mine === loadSeq) {
      switching.value = false;
      loadInFlight.value = false;
    }
  }
}

// A toggle click is an explicit choice: it is kept in the URL and remembered for
// the other Monitor pages, so the agents list no longer picks the mode.
function onFilterModeChange(mode: boolean | AcceptableValue | AcceptableValue[]) {
  const next = mode === "agent" ? "agent" : "stream";
  if (next === "stream") awaitingAgentPick.value = false;
  if (next === filterMode.value) return;
  filterMode.value = next;
  modeExplicit.value = true;
  rememberModeChoice(next);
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
watch(
  () => agentIdentityKey(selectedAgent.value),
  (key) => {
    if (
      filterMode.value !== "agent" ||
      !scopeReady.value ||
      resolvingScope > 0 ||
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

// "Last refreshed" timestamp for the whole-page refresh indicator. Stamped when
// the KPI fetch settles (loading true→false), mirroring how the Logs page keys
// its single last-refresh off `searchObj.loading`. Exposed to the page header,
// which renders it via ORefreshButton.
const lastRunAt = ref<number | null>(null);
// Sync: a cache restore ends a load and then sets the snapshot's time, which a deferred stamp would overwrite.
watch(
  kpiLoading,
  (isLoading, wasLoading) => {
    if (wasLoading && !isLoading) lastRunAt.value = Date.now();
  },
  { flush: "sync" },
);
// The header's Cancel/Refresh: the whole load and a compare run, not just the KPI summary.
const loading = computed(
  () => loadInFlight.value || versionCompare.loadingA.value || versionCompare.loadingB.value,
);

// The header's Cancel. The data health check and the agents list have no abort:
// they run to the end, and the load they belonged to goes no further.
function cancel() {
  // In compare mode only a cancelled main load leaves the hidden tiles on the previous window.
  const mainLoadOut = loadInFlight.value;
  // A load still waiting on the stream list or the agents must not go on to fetch.
  loadSeq++;
  loadInFlight.value = false;
  switching.value = false;
  // cancelAll ends `kpiLoading`, which the watcher above stamps as a run; a cancelled load is not one.
  const stamped = lastRunAt.value;
  cancelAll();
  lastRunAt.value = stamped;
  versionCompare.cancel();
  // The panels' own queries are not observable here and stop only when the body unmounts.
  cancelled.value = !compareMode.value || mainLoadOut;
}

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
  cancelAll();
  versionCompare.cancel();
});
</script>
