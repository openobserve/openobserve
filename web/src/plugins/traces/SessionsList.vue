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
  <div class="sessions-list bg-card-glass-bg flex h-full! flex-col">
    <!-- No LLM streams exist in the org at all — nothing to select, so show
         the rich first-run empty state on its own (no table chrome). -->
    <div
      v-if="streamsLoaded && availableStreams.length === 0"
      class="flex min-h-0 flex-1 items-center justify-center"
      data-test="sessions-empty-no-streams"
    >
      <OEmptyState size="hero" preset="no-llm-sessions" @action="onEmptyAction" />
    </div>

    <AiScopeBar
      v-if="!(streamsLoaded && availableStreams.length === 0)"
      :filter-mode="filterMode"
      v-model:active-stream="activeStream"
      v-model:selected-env="selectedEnv"
      :selected-agent-name="selectedAgentName"
      v-model:selected-version="selectedVersion"
      data-test="sessions-list"
      count-data-test="sessions-stream-count"
      show-stream-skeleton
      :show-agent-toggle="genAiAgentMappingAccess.allowed"
      :agent-toggle-locked-message="
        genAiAgentMappingAccess.visible && !genAiAgentMappingAccess.allowed
          ? genAiAgentMappingAccess.message
          : undefined
      "
      :stream-select-options="streamSelectOptions"
      :selected-agent-stream="effectiveStream"
      :streams-loaded="streamsLoaded"
      :agents-loaded="agentsLoaded"
      @filter-mode-change="onFilterModeChange"
      @update:selected-agent-stream="selectedAgentStream = $event"
      @agent-pick="
        modeExplicit = true;
        pendingScope = null;
      "
      @stream-change="onStreamChange"
    >
      <template #trailing>
        <!-- The filter and the picker wrap as one, so the picker never strands on a line of its own. -->
        <div class="flex min-w-76 flex-1 items-center gap-2">
          <SqlFilterBuilder
            v-model:query="searchFilter"
            :fields="filterFields"
            :fields-loading="filterFieldsLoading"
            :load-values="loadFilterValues"
            :free-text="false"
            appearance="field"
            class="min-w-0 flex-1"
            data-test="sessions-list-filter"
            @submit="refresh()"
          />
          <OTableColumnToggle
            :columns="tableColumns"
            :column-visibility="columnVisibility"
            :has-resized-columns="tableRef?.hasResizedColumns ?? false"
            @update:column-visibility="setColumnVisibility"
            @reset:column-sizes="tableRef?.resetColumnSizes()"
          />
        </div>
      </template>
    </AiScopeBar>

    <!-- Stream mode because these LLM spans carry no agent identity. -->
    <AiNoAgentIdentityBanner v-if="noAgentIdentity" data-test="sessions-list" class="pb-2" />

    <!-- Streams exist: OTable owns the data surface (server-side
         pagination footer, column resize, empty/error body). The scope control
         lives in the page-level bar above; the header owns refresh + date.
         NOTE: explicit v-if (not v-else) — the scope bar above carries its own
         v-if, so a v-else here would chain to the bar and hide the table
         whenever streams exist. -->
    <AiCancelGate
      v-if="!(streamsLoaded && availableStreams.length === 0)"
      data-test="sessions-list-cancelled"
    >
      <OTable
        ref="tableRef"
        :data="sessions"
        :columns="tableColumns"
        :loading="loading"
        row-key="sessionId"
        :show-index="!isAiMode"
        :virtual-scroll="isAiMode"
        :overscan="15"
        pagination="server"
        sorting="server"
        :sort-by="sortBy"
        :sort-order="sortOrder"
        :sort-field-map="sessionSortFieldMap"
        :current-page="currentPage"
        :total-count="total"
        :total-count-exact="!hasMore"
        :page-size="rowsPerPage"
        :page-size-options="rowsPerPageOptions"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="ai-sessions-list"
        :column-visibility="columnVisibility"
        :default-columns="false"
        :show-global-filter="false"
        :frame="false"
        width="100%"
        class="h-full w-full"
        data-test="sessions-list-table"
        @row-click="(row: any) => handleRowClick(row)"
        @pagination-change="onPaginationChange"
        @sort-change="onSortChange"
      >
        <!-- Empty / error body — rendered inside the frame so the toolbar (and
           thus the stream selector) stays visible. -->
        <template #empty>
          <OEmptyState
            v-if="error"
            size="hero"
            illustration="broken-panel"
            variant="error"
            data-test="sessions-empty-error"
            :title="t('traces.sessionsList.failedToLoad')"
            :description="raw(error || '')"
            :actions="[{ id: 'retry', icon: 'refresh', titleKey: 'traces.sessionsList.retry' }]"
            @action="loadSessions()"
          />
          <!-- Agent mode whose agents list failed to load: not "no agents". -->
          <AiAgentsLoadError
            v-else-if="agentsLoadFailed"
            :error="agentsError ?? 'failed'"
            data-test="sessions-empty"
            @retry="refresh()"
          />
          <OEmptyState
            v-else-if="agentEmpty"
            size="hero"
            illustration="constellation"
            data-test="sessions-empty-no-agents"
            :title="t('traces.sessionsList.noAgentsTitle')"
            :description="t('traces.sessionsList.noAgentsDescription')"
            :action-label="t('traces.sessionsList.viewByStream')"
            action-id="view-by-stream"
            @action="onFilterModeChange('stream')"
          />
          <OEmptyState
            v-else-if="searchFilter"
            size="hero"
            illustration="no-results"
            data-test="sessions-empty-search"
            :title="t('traces.sessionsList.search.noResultsTitle')"
            :description="t('traces.sessionsList.search.noResultsDescription')"
            :action-label="t('traces.sessionsList.search.clear')"
            action-id="clear-search"
            @action="clearSearch"
          />
          <div v-else class="flex items-center justify-center py-12" data-test="sessions-empty">
            <OEmptyState size="hero" preset="no-llm-sessions" @action="onEmptyAction" />
          </div>
        </template>
        <!-- Last activity -->
        <template #cell-lastSeenNanos="{ row }">
          <OTimeCell
            :value="Number(row.lastSeenNanos)"
            mode="absolute"
            :format="LLM_EVENT_TIME_FORMAT"
            :timezone="store.state.timezone || 'UTC'"
          />
        </template>

        <!-- Session ID -->
        <template #cell-sessionId="{ row }">
          <span class="text-xs">{{ row.sessionId }}</span>
        </template>

        <!-- User -->
        <template #cell-userId="{ row }">
          <span :class="{ 'block text-xs': isAiMode }">
            <OUserCell
              :value="row.userId"
              :name="isAiMode ? shortUserId(row.userId) : undefined"
              :empty-label="t('traces.sessionsList.unknownUser')"
            />
          </span>
        </template>

        <!-- First user message -->
        <template #cell-firstUserMessage="{ row }">
          <span
            v-if="isAiMode"
            class="block truncate text-xs"
            :class="firstMessage(row).fallback ? 'text-text-muted' : 'text-text-body font-medium'"
            :data-test="`sessions-list-first-message-${row.sessionId}`"
            ><OTooltip overflow-only />{{ firstMessage(row).text }}</span
          >
          <span v-else-if="row.firstUserMessage" class="text-text-secondary text-xs">
            {{ row.firstUserMessage }}
          </span>
          <!-- A message that was only harness text says so and names the tag. -->
          <span v-else-if="row.harnessOnly" class="text-text-muted text-xs">
            {{ t("readableSessions.onlyHarness", { tag: `<${row.harnessOnly}>` }) }}
          </span>
          <span v-else class="text-text-muted text-xs">—</span>
          <span
            v-if="!isAiMode && row.harnessHidden && row.firstUserMessage"
            class="text-2xs text-text-muted block"
            :data-test="`sessions-list-harness-hidden-${row.sessionId}`"
          >
            {{ t("readableSessions.hidden", { n: row.harnessHidden }, row.harnessHidden) }}
          </span>
        </template>

        <template #cell-title="{ row }">
          <span class="text-text-body text-xs font-medium">{{ row.title }}</span>
        </template>

        <!-- Turns -->
        <template #cell-turns="{ row }">
          <span class="text-xs">{{ row.turns }}</span>
        </template>

        <!-- Duration -->
        <template #cell-durationNanos="{ row }">
          <span class="text-xs">
            {{ formatDuration(row.durationNanos) }}
            <OTooltip
              :content="
                raw(`${row.durationNanos.toLocaleString()} ${t('traces.sessionsList.durationNs')}`)
              "
            />
          </span>
        </template>

        <!-- Tokens -->
        <template #cell-tokens="{ row }">
          <span v-if="isAiMode && !row.tokens" class="text-text-muted text-xs">—</span>
          <span v-else-if="isAiMode" class="text-xs tabular-nums">
            {{ formatTokens(row.tokens) }}
            <OTooltip
              :content="
                t('traces.sessionsList.tokenTooltip', {
                  input: row.inputTokens.toLocaleString(),
                  output: row.outputTokens.toLocaleString(),
                  total: row.tokens.toLocaleString(),
                })
              "
            />
          </span>
          <span v-else class="text-xs tabular-nums">
            {{ formatTokens(row.inputTokens) }} {{ t("traces.sessionDetail.tokensArrow") }}
            {{ formatTokens(row.outputTokens) }} = {{ formatTokens(row.tokens) }}
            <OTooltip
              :content="
                t('traces.sessionsList.tokenTooltip', {
                  input: row.inputTokens.toLocaleString(),
                  output: row.outputTokens.toLocaleString(),
                  total: row.tokens.toLocaleString(),
                })
              "
            />
          </span>
        </template>

        <!-- Cost -->
        <template #cell-cost="{ row }">
          <LLMCostCell
            v-if="isAiMode"
            class="text-xs"
            scope="session"
            :cost="row.cost"
            :tokens="row.tokens"
            :unpriced-tokens="row.unpricedTokens"
            :unpriced-models="row.unpricedModels"
            :status-tracked="costStatusTracked"
            :stream="effectiveStream"
            :time-window="rowsWindow"
            :format="formatUsd"
          />
          <LLMCostCell
            v-else
            class="text-xs"
            scope="session"
            :cost="row.cost"
            :tokens="row.tokens"
            :unpriced-tokens="row.unpricedTokens"
            :unpriced-models="row.unpricedModels"
            :stream="effectiveStream"
            :time-window="rowsWindow"
            :format="formatUsd"
          />
        </template>

        <!-- Failed only when a turn failed; other failed spans are a neutral count. -->
        <template #cell-status="{ row }">
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <OTag
              type="sessionStatus"
              :value="row.status"
              :data-test="`sessions-list-status-${row.sessionId}`"
            />
            <OBadge
              v-if="isAiMode && row.failedCalls > 0"
              variant="default-soft"
              size="sm"
              :data-test="`sessions-list-failed-calls-${row.sessionId}`"
            >
              {{ t("traces.sessionsList.failedCalls", { n: row.failedCalls }, row.failedCalls) }}
            </OBadge>
          </span>
        </template>

        <template #cell-actions="{ row }">
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="content-copy"
            :aria-label="t('traces.sessionsList.copySessionId')"
            :data-test="`sessions-list-copy-id-${row.sessionId}`"
            @click.stop="copySessionId(row.sessionId)"
          >
            <OTooltip :content="t('traces.sessionsList.copySessionId')" />
          </OButton>
        </template>
      </OTable>
    </AiCancelGate>
  </div>
</template>

<script lang="ts" setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { isLeavingRoute, trackPendingNavigation } from "@/utils/pendingNavigation";
import { raw, useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableExposed } from "@/lib/core/Table/OTable.types";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import OTag from "@/lib/core/Badge/OTag.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import { useLlmTraceStreams } from "@/enterprise/composables/useLlmTraceStreams";
import {
  useAgentScope,
  readUrlScope,
  explicitScopeMode,
  resolveScopeMode,
  scopeUrlQuery,
  agentIdentityKey,
  type ScopeMode,
} from "@/enterprise/composables/useAgentScope";
import { replaceRouteQuery } from "@/utils/url/replaceRouteQuery";
import AiNoAgentIdentityBanner from "@/enterprise/components/AIObservability/AiNoAgentIdentityBanner.vue";
import AiAgentsLoadError from "@/enterprise/components/AIObservability/AiAgentsLoadError.vue";
import { useSessions, type SessionRow } from "./composables/useSessions";
import { registerSessionList } from "./composables/useSessionNavContext";
import SqlFilterBuilder from "@/components/filterBar/SqlFilterBuilder.vue";
import { toFilterFields, type FilterField } from "@/utils/query/filterBar";
import { parseSqlFilter } from "@/utils/query/filterBarParser";
import { requestFieldValues, requestFieldValuesMatching } from "@/composables/fieldValueStore";
import useStreams from "@/composables/useStreams";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { copyToClipboard } from "@/utils/clipboard";
import { formatCost, formatTokens, LLM_EVENT_TIME_FORMAT, shortUserId } from "@/utils/llmUtils";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import type { AcceptableValue } from "reka-ui";
import type { SessionSortField, SessionSortOrder } from "@/services/sessions";
import { buildAgentSessionFilter } from "./llmAgentFilter";
import { splitDuration } from "./llmInsightsDashboard.utils";
import LLMCostCell from "./LLMCostCell.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import { useAiViewKey } from "@/enterprise/composables/useAiCancelView";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";

interface Props {
  streamName: string;
  startTime: number; // microseconds
  endTime: number; // microseconds
  rangeKey?: string;
  // Route to open on row click. Defaults to the Traces session-details route;
  // the AI/LLM Sessions page passes its own route so it stays in the AI menu.
  detailRouteName?: string;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  (e: "sessionSelected", session: SessionRow): void;
}>();

const STREAM_LS_KEY = "sessionsList_streamFilter";

const { t } = useI18nTyped();
const router = useRouter();
trackPendingNavigation(router);
const route = useRoute();
const store = useStore();
const {
  sessions,
  total,
  hasMore,
  loading,
  error,
  hasLoadedOnce,
  lastRunAt,
  loadedOrg,
  loadedStartTime,
  loadedEndTime,
  loadedRangeKey,
  loadedStream,
  loadedAgentFilter,
  currentPage,
  rowsPerPage,
  searchFilter,
  sortBy,
  sortOrder,
  agents,
  agentsLoaded,
  agentsError,
  agentsOrg,
  agentsWindow,
  fetchPage,
  keepScroll,
  takeScroll,
  cancelAll,
} = useSessions();

const isAiMode = computed(() => props.detailRouteName === "aiSessionDetails");

const urlScope = readUrlScope(route.query);
const rawUrlFilter = typeof route.query.filter === "string" ? route.query.filter.trim() : "";
const urlFilter = parseSqlFilter(rawUrlFilter) ? rawUrlFilter : "";

// A followed filter link must not reuse a cached list from another scope.
let searchChangedByUrl =
  urlFilter !== searchFilter.value || Boolean(urlFilter && !window.history.state?.forward);
if (searchChangedByUrl) {
  searchFilter.value = urlFilter;
  currentPage.value = 1;
}

const activeStream = ref<string>(
  urlScope.stream || localStorage.getItem(STREAM_LS_KEY) || props.streamName || "",
);
// Trace-stream loading is shared with the other AI pages via
// useLlmTraceStreams. availableStreams/streamsLoaded/ensureStreamsLoaded are
// byte-identical to the previous inline versions.
const { availableStreams, streamsLoaded, ensureStreamsLoaded } = useLlmTraceStreams(
  activeStream,
  t,
);
// Persists the RESOLVED agent NAME/env/version of the cascade selection. On
// reload we re-seed the cascade from them (see `pendingScope` +
// `selectAgentByScope`), so the last-picked agent is remembered exactly.
const AGENT_LS_KEY = "sessionsList_agentFilter";
const ENV_LS_KEY = "sessionsList_envFilter";
const VERSION_LS_KEY = "sessionsList_versionFilter";
// Cloud registers the SAME enterprise route tree and backend as an enterprise
// build (see router/index.ts's userCloudRoutes() picked for isCloud too) — only
// a true OSS build lacks the agent-mapping API this gates. Goes through the
// shared `genAiAgentMapping` registry entry (also used by
// LLMInsightsDashboard.vue and the Settings Gen AI Agent Mapping tab) so a
// future backend flag only has to change in one place (see enterpriseFeatures.ts).
const genAiAgentMappingAccess = checkFeatureAccess(
  "genAiAgentMapping",
  buildFeatureGateContext(store.state.zoConfig),
);
// The mode the user asked for (URL `type`/`agent`, else the remembered toggle),
// or null when the agents list decides: Agent when the window has agents,
// Stream when it has none (see loadSessions). OSS has no agent-mapping API, so
// it is pinned to Stream. `agents` / `agentsLoaded` are module-scoped (see
// useSessions), so a back-navigation remount decides from the list it already
// has — but only if that list belongs to this org.
function currentOrg(): string {
  return store.state.selectedOrganization?.identifier || "default";
}
// Drops a module-scoped agents list that belongs to another org: it must not
// decide this org's mode or fill its picker.
function claimAgentsForOrg(org: string) {
  if (agentsOrg.value === org) return;
  agents.value = [];
  agentsLoaded.value = false;
  agentsError.value = null;
  agentsOrg.value = org;
}
claimAgentsForOrg(currentOrg());
const explicitMode = genAiAgentMappingAccess.allowed ? explicitScopeMode(urlScope) : "stream";
const agentsDecided = agentsLoaded.value && !agentsError.value;
const filterMode = ref<ScopeMode>(
  explicitMode ?? (agentsDecided ? resolveScopeMode(null, agents.value.length) : "stream"),
);
const modeExplicit = ref(explicitMode !== null);
// The org whose agents list decided the mode. A load for another org, after a
// failed agents load, or for a window the user picked decides again (unless the
// user chose a mode). The module-scoped list above may belong to another window,
// so it only seeds the mode a back-navigation's cached rows show; the next load
// that runs decides from its own window's list.
let modeSettledOrg: string | null = null;
// Seeded from the URL deep-link or else the persisted selection, never a mix of the two.
const pendingScope = ref<{ env: string; name: string; version: string; stream?: string } | null>(
  urlScope.agent || urlScope.env || urlScope.version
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

// Server-side pagination (1-indexed). OTable owns the footer controls in
// `pagination="server"` mode and emits `pagination-change`; `currentPage` /
// `rowsPerPage` come from useSessions (module-scoped) so the page/size survives
// the unmount/remount cycle and stays in sync with the restored rows.
// Page-size options match the dashboards' table pagination
// (TablePaginationControls) so the AI module stays consistent.
const rowsPerPageOptions = [20, 50, 100, 250, 500];
const sessionSortFieldMap: Record<string, SessionSortField> = {
  userId: "user_id",
  turns: "trace_count",
  durationNanos: "duration",
  tokens: "gen_ai_usage_total_tokens",
  cost: "gen_ai_usage_cost",
  status: "status",
  lastSeenNanos: "end_time",
};

// Shared derived scope computeds come from useAgentScope. Sessions injects its
// OWN refs so the composable only produces the derived outputs: `agents`/
// `agentsLoaded` are module-scoped (from useSessions, survive remount);
// `availableStreams` is Sessions' trace-stream list. Agent selection now flows
// through the Env→Agent→Version cascade (selectedEnv/AgentName/Version →
// selectedAgent), so the old single `activeAgent` ref is gone. The `?agent=`
// deep-link and last-selection restore seed the cascade via `selectAgentByName`
// (see loadSessions). `agentFilterClause` stays page-local (Sessions' session-
// filter builder). Injected refs are the SAME instances the page owns, so
// module scoping is unchanged.
const {
  loadAgents,
  agentsLoadedFor,
  cancelAgents,
  agentsLoadFailed,
  noAgentIdentity,
  streamSelectOptions,
  selectedAgent,
  effectiveStream,
  effectiveAgent,
  agentEmpty,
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
  agentsWindow,
  agentsError,
  availableStreams,
  orgId: () => store.state.selectedOrganization?.identifier,
  getWindow: () => ({ start: props.startTime, end: props.endTime }),
  allAgents: true,
  cascade: true,
  envFilter: true,
  streamEnv: urlScope.streamEnv,
  t,
});

// Pins the cascade from the carried-over env/name/version (URL deep-link,
// else the persisted last selection) when a match is possible. One-shot —
// cleared once `agents` was ready to resolve it.
function seedPendingCascade() {
  if (!pendingScope.value || agents.value.length === 0) return;
  const { env, name, version, stream } = pendingScope.value;
  selectAgentByScope(env, name, version, stream);
  pendingScope.value = null;
}

// `agents` can already be populated here on a back-navigation remount (it's
// module-scoped and survives the unmount) — seed the cascade NOW,
// synchronously at setup, before the `selectedAgent`-identity watch below
// exists to react to it, and before `loadSessions()`'s cache-hit guard would
// otherwise skip this same seed call entirely. A fresh mount has no agents
// yet, so this is a no-op here; `loadSessions()` calls it again once
// `loadAgents()` populates the list for the first time.
seedPendingCascade();

// Identity of the agent loadSessions last resolved, and whether a loadSessions
// is between loading the agents and settling the selection. The selected-agent
// watcher skips both, so the selection loadSessions itself seeds (the cascade's
// first-agent default, then the URL / remembered agent) is not fetched twice.
let loadedAgentKey = agentIdentityKey(selectedAgent.value);
let resolvingScope = 0;

const agentFilterClause = computed(() =>
  buildAgentSessionFilter(effectiveAgent.value, effectiveStream.value),
);
// One span must satisfy both; the parentheses keep a filter's OR from splitting the agent clause.
const sessionFilter = computed(() => {
  const agent = [agentFilterClause.value, envFilterClause.value].filter(Boolean).join(" AND ");
  const filter = searchFilter.value;
  return agent && filter ? `${agent} AND (${filter})` : agent || filter;
});
useAiViewKey(() => [
  effectiveStream.value,
  sessionFilter.value,
  currentPage.value,
  rowsPerPage.value,
  sortBy.value,
  sortOrder.value,
]);

const { getStream } = useStreams(t);
const filterFields = ref<FilterField[]>([]);
const costStatusTracked = ref(false);
const filterFieldsLoading = ref(false);
watch(
  [effectiveStream, currentOrg],
  async ([stream], _, onCleanup) => {
    filterFields.value = [];
    costStatusTracked.value = false;
    filterFieldsLoading.value = Boolean(stream);
    if (!stream) return;
    let stale = false;
    onCleanup(() => {
      stale = true;
    });
    const schema = await getStream(stream, "traces", true).catch(() => null);
    if (stale) return;
    filterFields.value = toFilterFields(schema?.schema ?? []);
    costStatusTracked.value = (schema?.schema ?? []).some(
      (f: { name: string }) => f.name === "gen_ai_usage_cost_status",
    );
    filterFieldsLoading.value = false;
  },
  { immediate: true },
);

// Values come from the page's window: the store's own lookback is fifteen minutes.
function loadFilterValues(field: string, search: string): Promise<string[]> {
  const ctx = { org: currentOrg(), streamType: "traces", streamName: effectiveStream.value };
  const timeRange =
    props.startTime && props.endTime
      ? { startTime: props.startTime, endTime: props.endTime }
      : undefined;
  return search.trim()
    ? requestFieldValuesMatching(ctx, field, search, { timeRange })
    : requestFieldValues(ctx, field, { timeRange });
}

// `instrument` is the only action id the preset emits. Send the user to
// the in-app AI integrations page (the closest "set this up" surface) so
// they don't have to leave the product to find the OpenTelemetry guide.
function onEmptyAction(id?: string) {
  if (id !== "instrument") return;
  router.push({
    name: "ai-integrations",
    query: {
      org_identifier: store.state.selectedOrganization?.identifier,
    },
  });
}

// Clamp the page when the total shrinks (e.g. a re-fetch returns fewer
// matches than the current page offset).
watch(total, () => {
  const pages = Math.max(1, Math.ceil((total.value || 0) / rowsPerPage.value));
  if (currentPage.value > pages) currentPage.value = pages;
});

// `hideable` exposes a column in the scope bar's column picker;
// `sessionId` stays mandatory (it's the row identity). `firstUserMessage` is
// the flex column — it fills leftover width on load and freezes on first
// resize. All widths are user-resizable + persisted via `table-id`.
const tableColumns = computed(() => (isAiMode.value ? aiTableColumns.value : classicColumns.value));

const tableRef = ref<OTableExposed | null>(null);
const { columnVisibility, setColumnVisibility } = useExternalColumnToggle("ai-sessions-list");

// AI mode leads with who started the session and what they asked; the id moves to a copy action.
const aiTableColumns = computed(() => [
  {
    id: "userId",
    header: t("traces.sessionsList.columns.user"),
    accessorKey: "userId",
    size: 136,
    sortable: true,
    hideable: true,
    meta: { align: "left" as const },
  },
  {
    id: "firstUserMessage",
    header: t("traces.sessionsList.columns.firstMessage"),
    accessorKey: "firstUserMessage",
    size: 420,
    // Low floor so User through Cost still fit a 1024px window; the rest scrolls.
    minSize: 100,
    maxSize: 800,
    sortable: false,
    hideable: false,
    meta: { align: "left" as const, flex: true },
  },
  {
    id: "turns",
    header: t("traces.sessionsList.columns.turns"),
    accessorKey: "turns",
    size: 72,
    sortable: true,
    hideable: true,
    meta: { align: "right" as const },
  },
  {
    id: "status",
    header: t("traces.sessionsList.columns.status"),
    accessorKey: "status",
    // Fits the "Failed" badge beside a "<n> failed calls" pill.
    size: 190,
    sortable: true,
    hideable: true,
    meta: { align: "left" as const, disableCellAction: true },
  },
  {
    id: "tokens",
    header: t("traces.sessionsList.columns.tokens"),
    accessorKey: "tokens",
    size: 84,
    sortable: true,
    hideable: true,
    meta: { align: "right" as const },
  },
  {
    id: "cost",
    header: t("traces.sessionsList.columns.cost"),
    accessorKey: "cost",
    size: 84,
    sortable: true,
    hideable: true,
    meta: { align: "right" as const },
  },
  {
    id: "durationNanos",
    header: t("traces.sessionsList.columns.duration"),
    accessorKey: "durationNanos",
    size: 96,
    sortable: true,
    hideable: true,
    meta: { align: "left" as const },
  },
  {
    id: "lastSeenNanos",
    header: t("traces.sessionsList.columns.lastActivity"),
    accessorKey: "lastSeenNanos",
    size: COL.eventTime,
    sortable: true,
    hideable: true,
    meta: { align: "left" as const },
  },
  {
    id: "actions",
    header: "",
    sortable: false,
    isAction: true,
    size: 52,
    meta: { align: "center" as const, actionCount: 1 },
  },
]);

const hasTitle = computed(() => sessions.value.some((s) => Boolean(s.title)));

const classicColumns = computed(() =>
  [
    {
      id: "userId",
      header: t("traces.sessionsList.columns.user"),
      accessorKey: "userId",
      // OUserCell truncates + tooltips beyond this width.
      size: 180,
      sortable: true,
      hideable: true,
      meta: { align: "left" },
    },
    ...(hasTitle.value
      ? [
          {
            id: "title",
            header: t("readableSessions.title"),
            accessorKey: "title",
            size: COL.name,
            sortable: false,
            hideable: true,
            meta: { align: "left" as const },
          },
        ]
      : []),
    {
      id: "firstUserMessage",
      header: t("traces.sessionsList.columns.firstMessage"),
      accessorKey: "firstUserMessage",
      size: 360,
      // Flex columns collapse to `minSize` when the table overflows horizontally;
      // pin a floor so the message stays readable instead of clipping to "Han…".
      // The user drives how much they want to see via resize, capped by maxSize.
      minSize: 160,
      maxSize: 600,
      sortable: false,
      hideable: true,
      meta: { align: "left", flex: true },
    },
    {
      id: "turns",
      header: t("traces.sessionsList.columns.turns"),
      accessorKey: "turns",
      size: 70,
      sortable: true,
      hideable: true,
      meta: { align: "right" },
    },
    {
      id: "cost",
      header: t("traces.sessionsList.columns.cost"),
      accessorKey: "cost",
      // Fits "≥ $0.0000 partial" and "cost unknown" (unpriced tokens).
      size: 150,
      sortable: true,
      hideable: true,
      meta: { align: "right" },
    },
    {
      id: "status",
      header: t("traces.sessionsList.columns.status"),
      accessorKey: "status",
      size: 100,
      sortable: true,
      hideable: true,
      meta: { align: "left", disableCellAction: true },
    },
    {
      id: "durationNanos",
      header: t("traces.sessionsList.columns.duration"),
      accessorKey: "durationNanos",
      size: 90,
      sortable: true,
      hideable: true,
      meta: { align: "left" },
    },
    {
      id: "tokens",
      header: t("traces.sessionsList.columns.tokens"),
      accessorKey: "tokens",
      size: 150,
      minSize: 150,
      sortable: true,
      hideable: true,
      meta: { align: "right" },
    },
    {
      id: "lastSeenNanos",
      header: t("traces.sessionsList.columns.lastActivity"),
      accessorKey: "lastSeenNanos",
      size: COL.eventTime,
      sortable: true,
      hideable: true,
      meta: { align: "left" },
    },
    {
      id: "sessionId",
      header: t("traces.sessionsList.columns.sessionId"),
      accessorKey: "sessionId",
      size: 250,
      sortable: false,
      meta: { align: "left" },
    },
  ].map((c: any) => ({
    ...c,
    // Offer every column except the session id (row identity) in OTable's
    // "Manage columns" chooser.
    hideable: c.id !== "sessionId",
  })),
);

function firstMessage(row: SessionRow): { text: string; fallback: boolean } {
  const text = readableMessage(row.firstUserMessage || row.title);
  return text ? { text, fallback: false } : { text: "—", fallback: true };
}

// Some agents send a JSON payload as the first message; its human field reads better than the braces.
function readableMessage(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (!text.startsWith("{")) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      for (const key of ["title", "content", "text", "message", "prompt", "query"]) {
        const field = (parsed as Record<string, unknown>)[key];
        if (typeof field === "string" && field.trim()) return field.trim();
      }
    }
  } catch {
    // Server-side truncation can cut the JSON; pull the first human field out of the fragment.
    const match = text.match(
      /"(?:title|content|text|message|prompt|query)"\s*:\s*"((?:[^"\\]|\\.)+)/,
    );
    if (match) return match[1].replace(/\\(.)/g, "$1");
  }
  return text;
}

function formatUsd(c: number): string {
  return `${t("traces.sessionDetail.currencySymbol")}${formatCost(c)}`;
}

function copySessionId(id: string) {
  copyToClipboard(id, t, {
    successMessage: t("traces.sessionsList.sessionIdCopied"),
    timeout: 1000,
  });
}

function formatDuration(nanos: number): string {
  if (!nanos) return "—";
  // splitDuration expects microseconds.
  const d = splitDuration(nanos / 1000);
  return `${d.value}${d.unit}`;
}

function syncFilterUrl() {
  // A late write after the user navigated away would cancel or pollute the new route.
  if (route.name !== "aiSessions" || isLeavingRoute("aiSessions")) return;
  void replaceRouteQuery(router, route, (current) => {
    const query = scopeUrlQuery(current, {
      mode: filterMode.value,
      explicit: modeExplicit.value,
      stream: activeStream.value,
      agent: selectedAgent.value
        ? {
            name: selectedAgent.value.name,
            env: selectedEnv.value,
            version: selectedVersion.value,
            stream: selectedAgentStream.value,
          }
        : null,
    });
    if (searchFilter.value) query.filter = searchFilter.value;
    else delete query.filter;
    return query;
  });
}

function clearSessionRows() {
  loadedStartTime.value = null;
  loadedEndTime.value = null;
  loadedRangeKey.value = null;
  loadedStream.value = null;
  loadedAgentFilter.value = null;
  sessions.value = [];
  total.value = 0;
  hasMore.value = false;
}

function loadedPageFits(org: string, range: string): boolean {
  return (
    loadedOrg.value === org &&
    loadedRangeKey.value === range &&
    loadedStream.value === effectiveStream.value &&
    loadedAgentFilter.value === sessionFilter.value
  );
}

// Bumped by every load and by Cancel, so a cancelled or superseded load stops between its phases.
let loadGen = 0;

// `forceAgents` is separate from `force`: search, paging and sorting force the rows but not the agent list.
async function loadSessions(
  startTime?: number,
  endTime?: number,
  force = false,
  forceAgents = false,
  windowPicked = false,
) {
  const start = startTime ?? props.startTime;
  const end = endTime ?? props.endTime;
  if (!start || !end) return;

  // Serve the already-loaded list from memory. This is the back-navigation
  // case (SessionsList remounts, the parent's DateTime replays its window
  // programmatically) — we keep the previous page instead of re-fetching. Only
  // an explicit refresh or a real date change passes `force`. A prior error or
  // an org switch invalidates the cache so those still re-fetch.
  const orgId = currentOrg();
  const range = props.rangeKey || `absolute:${start}-${end}`;
  if (
    !force &&
    !searchChangedByUrl &&
    hasLoadedOnce.value &&
    !error.value &&
    !loading.value &&
    loadedPageFits(orgId, range)
  ) {
    const scrollTop = takeScroll();
    if (scrollTop) tableRef.value?.setScrollTop(scrollTop);
    const cachedStart = loadedStartTime.value ?? start;
    const cachedEnd = loadedEndTime.value ?? end;
    if (
      filterMode.value === "stream" &&
      modeExplicit.value &&
      genAiAgentMappingAccess.allowed &&
      !agentsLoadedFor(cachedStart, cachedEnd)
    ) {
      const gen = loadGen;
      void ensureStreamsLoaded().then(() => {
        if (gen !== loadGen || currentOrg() !== orgId) return;
        if (availableStreams.value.length > 0 && !agentsLoadedFor(cachedStart, cachedEnd)) {
          void loadAgents(cachedStart, cachedEnd, false);
        }
      });
    }
    return;
  }
  if (loading.value) cancelAll();
  searchChangedByUrl = false;
  // An org switch invalidates the list (see the guard above); the search
  // belonged to the previous org's data, so it goes with it.
  if (loadedOrg.value && loadedOrg.value !== orgId) {
    clearSessionRows();
    searchFilter.value = "";
  }

  // Hold the table skeleton across the whole load. We await the stream list and
  // the agents API before `fetchPage`, which is the only thing that flips
  // `loading`. Setting it true up front means the table shows one continuous
  // skeleton instead of flashing its empty body between phases.
  loading.value = true;
  const gen = ++loadGen;

  // Stream-mode reads `effectiveStream` from `activeStream`, which is only set
  // once the stream list loads — so make sure that's done before we fetch,
  // regardless of whether this call raced ahead of the mount's stream load.
  await ensureStreamsLoaded();
  if (gen !== loadGen) return;

  // The agents list decides the mode (when the user didn't choose one), fills
  // the Agent picker and the stream's agent count, and drives the "No agent
  // identity found" banner. Served from the query cache within a window.
  claimAgentsForOrg(orgId);
  resolvingScope++;
  try {
    if (genAiAgentMappingAccess.allowed && availableStreams.value.length > 0) {
      const agentsLoad = loadAgents(start, end, forceAgents);
      // Explicit Stream queries need no agent identity. Counts and the
      // instrumentation banner can settle after the sessions start loading.
      if (!modeExplicit.value || filterMode.value === "agent") await agentsLoad;
    }
  } finally {
    resolvingScope--;
  }
  if (gen !== loadGen) return;
  if ((modeSettledOrg !== orgId || windowPicked) && !modeExplicit.value) {
    filterMode.value = resolveScopeMode(null, agents.value.length, agentsError.value);
  }
  // A failed load decided nothing about agent identity: the next load decides.
  if (!agentsError.value) modeSettledOrg = orgId;
  if (filterMode.value === "agent") {
    // Seeds the cascade now that the list exists (a no-op if the setup-time
    // call above already resolved it — see seedPendingCascade's own comment).
    seedPendingCascade();
    // Fall back to the first agent when nothing valid is selected (fresh entry,
    // or the previously-picked agent is gone for this window). Seeding by name
    // resolves the whole cascade.
    if (!selectedAgent.value && agents.value.length > 0) {
      selectAgentByName(agents.value[0].name);
    }
    // Persist the resolved agent NAME + env + version so a reload restores
    // the exact same selection, not just a same-named agent under a
    // different env/version.
    if (selectedAgent.value?.name) {
      localStorage.setItem(AGENT_LS_KEY, selectedAgent.value.name);
      localStorage.setItem(ENV_LS_KEY, selectedEnv.value);
      localStorage.setItem(VERSION_LS_KEY, selectedVersion.value);
    }
  } else {
    localStorage.setItem(STREAM_LS_KEY, activeStream.value);
  }
  loadedAgentKey = agentIdentityKey(selectedAgent.value);

  syncFilterUrl();

  const stream = effectiveStream.value;
  if (!stream) {
    clearSessionRows();
    // Stamp the org so the cache guard does not serve this empty list to the previous org.
    loadedOrg.value = orgId;
    loading.value = false; // nothing to fetch — release the held skeleton
    return;
  }
  // A page number only counts within the scope and range it was reached in.
  if (!loadedPageFits(orgId, range)) currentPage.value = 1;
  if (props.rangeKey) {
    await fetchPage(
      stream,
      start,
      end,
      currentPage.value - 1,
      rowsPerPage.value,
      sessionFilter.value,
      range,
    );
  } else {
    await fetchPage(
      stream,
      start,
      end,
      currentPage.value - 1,
      rowsPerPage.value,
      sessionFilter.value,
    );
  }
}

watch([searchFilter, envFilterClause], () => {
  currentPage.value = 1;
  loadSessions(undefined, undefined, true);
});

function clearSearch() {
  searchFilter.value = "";
}

// Filter / pagination changes are deliberate user actions — force a re-fetch
// so they bypass the "already loaded" cache guard.
function onStreamChange() {
  currentPage.value = 1;
  loadSessions(undefined, undefined, true);
}

// A mode change is an explicit choice, kept in the URL.
function onFilterModeChange(mode?: AcceptableValue | AcceptableValue[] | boolean) {
  const next = mode === "agent" ? "agent" : "stream";
  if (next === filterMode.value) return;
  filterMode.value = next;
  modeExplicit.value = true;
  currentPage.value = 1;
  clearSessionRows();
  loadSessions(undefined, undefined, true);
}

// Agent selection now flows through the Env→Agent→Version cascade: changing any
// dropdown re-resolves `selectedAgent` (via useAgentScope's reconciler). Re-fetch
// whenever that resolved agent changes while in Agent mode, mirroring the former
// @agent-change handler. Keyed on the agent's stream-scoped identity + version so
// a same-named agent in a different stream/version still triggers a reload.
watch(
  () => agentIdentityKey(selectedAgent.value),
  (key) => {
    if (filterMode.value !== "agent" || resolvingScope > 0 || key === loadedAgentKey) return;
    currentPage.value = 1;
    loadSessions(undefined, undefined, true);
  },
);

// Single handler for OTable's server pagination footer. A page-size change
// resets to the first page (the old offset may be out of range under the new
// size); a page click just moves to that page. Either way we re-fetch.
function onPaginationChange({ page, size }: { page: number; size: number }) {
  if (size !== rowsPerPage.value) {
    rowsPerPage.value = size;
    currentPage.value = 1;
  } else {
    currentPage.value = page;
  }
  const reuseCachedBounds =
    props.rangeKey?.startsWith("relative:") &&
    loadedRangeKey.value === props.rangeKey &&
    loadedStartTime.value !== null &&
    loadedEndTime.value !== null;
  loadSessions(
    reuseCachedBounds ? loadedStartTime.value! : undefined,
    reuseCachedBounds ? loadedEndTime.value! : undefined,
    true,
  );
}

function onSortChange({ column, order }: { column: string; order: SessionSortOrder }) {
  // OTable's third click clears the column (column === ""). This list is
  // always ordered, so that state resets to the default sort instead of
  // leaving the previous field's icon stuck showing a stale order.
  sortBy.value = (column || "end_time") as SessionSortField;
  sortOrder.value = column ? order : "desc";
  currentPage.value = 1;
  loadSessions(undefined, undefined, true);
}

// A relative range moves on while its rows stay, so a row's links and actions use the window it was read for.
const rowsWindow = computed(() => ({
  start: loadedStartTime.value ?? props.startTime,
  end: loadedEndTime.value ?? props.endTime,
}));

function handleRowClick(row: SessionRow) {
  // The rows still belong to the previous query, and so would the list the stepper follows.
  if (loading.value) return;
  registerSessionList({
    orgId: currentOrg(),
    stream: effectiveStream.value,
    startTime: rowsWindow.value.start,
    endTime: rowsWindow.value.end,
    pageSize: rowsPerPage.value,
    filter: sessionFilter.value,
    sortBy: sortBy.value,
    sortOrder: sortOrder.value,
    page: currentPage.value,
    sessions: sessions.value.map(({ sessionId, userId }) => ({ id: sessionId, userId })),
    total: hasMore.value ? null : total.value,
    hasMore: hasMore.value,
  });
  emit("sessionSelected", row);
  router.push({
    name: props.detailRouteName || "sessionDetails",
    query: {
      stream: effectiveStream.value,
      session_id: row.sessionId,
      from: rowsWindow.value.start,
      to: rowsWindow.value.end,
      org_identifier: store.state.selectedOrganization?.identifier,
      user_id: row.userId || undefined,
    },
  });
}

// Explicit refresh (header button) / real date change — always re-fetches,
// bypassing the cache guard. `lastRunAt` is stamped inside `fetchPage`, so it
// only advances on an actual load, never on a cache hit.
// `windowPicked` is true only for a user's own date pick: an auto-decided mode
// is decided again for that window (Agent with no agents → Stream).
async function refresh(startTime?: number, endTime?: number, force = true, windowPicked = false) {
  // Only snap back to page 1 when we're actually going to fetch. On the
  // non-forced mount replay we skip the fetch and keep the restored page.
  if (force) currentPage.value = 1;
  await loadSessions(startTime, endTime, force, force, windowPicked);
}

function cancel() {
  loadGen++;
  cancelAgents();
  // The dropped load's rows belong to the previous query, so the cache guard must not serve them on return.
  if (loading.value) {
    hasLoadedOnce.value = false;
    loading.value = false;
  }
  cancelAll();
}

defineExpose({ refresh, cancel, lastRunAt, loading });

onMounted(() => {
  // Only kick off the stream-list load here. The session fetch is driven by the
  // parent (its DateTime fires an initial `on:date-change` on mount, plus the
  // refresh button) — a single owner, so we don't double-fetch on load.
  ensureStreamsLoaded();
});

onBeforeUnmount(() => {
  keepScroll(tableRef.value?.getScrollTop() ?? 0);
  cancel();
});

useShortcuts([
  {
    id: "sessionsRefresh",
    handler: () => {
      if (!isInputFocused()) refresh();
    },
  },
]);
</script>
