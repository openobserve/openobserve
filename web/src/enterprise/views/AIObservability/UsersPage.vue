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
  <AiPageShell
    data-test="ai-users"
    :title="t('llmAttribution.users.title')"
    icon="group"
    :date-state="dateState"
    :last-run-at="lastRunAt"
    :is-loading="loading"
    :view-key="[stream, agentName, env, tenant, search]"
    @date-change="onDateChange"
    @refresh="refresh"
    @cancel="cancel"
  >
    <AiScopeBar
      data-test="ai-users"
      :mode-toggle="false"
      :filter-mode="agentName ? 'agent' : 'stream'"
      :active-stream="stream"
      :stream-select-options="availableStreams.map((s) => ({ value: s, label: raw(s) }))"
      :streams-loaded="ready"
      :agents-loaded="ready"
      :selected-env="env"
      :selected-agent-name="agentName ?? ''"
      selected-version=""
      :selected-agent-stream="stream"
      :show-version="false"
      :bordered="false"
      @update:active-stream="(v: string) => (stream = v)"
      @update:selected-agent-stream="(v: string) => (stream = v)"
      @update:filter-mode="(m: string) => m === 'stream' && (agentName = null)"
    >
      <template #trailing>
        <OSelect
          v-if="hasTenant"
          v-model="tenant"
          :options="tenantOptions"
          :label="t('llmAttribution.dims.tenant')"
          :placeholder="t('llmInsightsDrill.all')"
          label-position="inside"
          clearable
          size="sm"
          width="sm"
          data-test="ai-users-tenant"
        />
        <!-- Search and the picker wrap as one, so the picker never strands on a line of its own. -->
        <div class="flex min-w-60 flex-1 items-center gap-2">
          <OSearchInput
            v-model="search"
            class="min-w-0 flex-1"
            :placeholder="t('llmAttribution.users.search')"
            data-test="ai-users-search"
          />
          <OTableColumnToggle
            :columns="columns"
            :column-visibility="columnVisibility"
            @update:column-visibility="setColumnVisibility"
          />
        </div>
      </template>
    </AiScopeBar>
    <div class="flex min-h-0 flex-1 flex-col gap-2 pb-2">
      <div
        v-if="noStream"
        class="flex min-h-0 flex-1 items-center justify-center"
        data-test="ai-users-no-stream"
      >
        <OEmptyState
          size="hero"
          illustration="constellation"
          :title="t('llmAttribution.users.noStream')"
          :description="t('llmAttribution.users.noStreamHint')"
        />
      </div>
      <div
        v-else-if="emptyStream"
        class="flex min-h-0 flex-1 items-center justify-center"
        data-test="ai-users-no-llm-spans"
      >
        <OEmptyState
          size="hero"
          illustration="constellation"
          :title="t('llmAttribution.users.noLlmSpans', { stream: emptyStream })"
          :description="t('llmAttribution.users.noLlmSpansHint')"
        />
      </div>
      <AiCancelGate v-else class="min-h-0 flex-1" data-test="ai-users-cancelled">
        <OTable
          :data="rows"
          :columns="columns"
          row-key="user_id"
          :loading="loading"
          :show-global-filter="false"
          :default-columns="false"
          :column-visibility="columnVisibility"
          table-id="ai-users"
          pagination="client"
          sort-by="cost"
          sort-order="desc"
          :total-count-exact="rows.length < USERS_LIMIT"
          class="min-h-0 flex-1"
          :empty-message="
            failed ? t('llmAttribution.users.loadFailed') : t('llmAttribution.users.empty')
          "
          data-test="ai-users-table"
        >
          <template #cell-user_id="{ row }">
            <span class="block text-xs">
              <OUserCell :value="row.user_id" :name="shortUserId(String(row.user_id ?? ''))" />
            </span>
          </template>
          <template #cell-tenant="{ row }">
            <OTruncatedText v-if="row.tenant">{{ row.tenant }}</OTruncatedText>
            <span v-else class="text-text-muted">—</span>
          </template>
          <template #cell-cost="{ row }">
            <LLMCostCell
              :cost="Number(row.cost) || 0"
              :tokens="Number(row.tokens) || 0"
              :unpriced-tokens="Number(row.unpriced) || 0"
              scope="row"
              :stream="stream"
              :time-window="{ start: timeRange.startTime, end: timeRange.endTime }"
              :status-tracked="hasCostStatus"
              :format="(c: number) => `$${formatCost(c)}`"
            />
          </template>
          <template #cell-tokens="{ row }">
            <span v-if="Number(row.tokens) > 0">{{ formatTokens(Number(row.tokens)) }}</span>
            <span v-else class="text-text-muted">—</span>
          </template>
          <template #cell-failure_rate="{ row }">
            {{ Number(row.failure_rate).toFixed(1) }}%
          </template>
          <template #cell-last_seen="{ row }">
            <OTimeCell
              :value="Number(row.last_seen)"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #cell-sessions="{ row }">
            <OButton
              variant="ghost-primary"
              size="xs"
              :data-test="`ai-users-sessions-${row.user_id}`"
              @click="openSessions(row.user_id)"
            >
              <OTooltip v-if="tenant" :content="t('llmAttribution.users.sessionsNoTenant')" />
              {{ row.sessions }}
            </OButton>
          </template>
        </OTable>
      </AiCancelGate>
    </div>
  </AiPageShell>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import AiPageShell from "@/enterprise/components/AIObservability/AiPageShell.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import {
  AGENT_SCOPE_CONTEXT,
  rememberScope,
  storedScope,
} from "@/enterprise/composables/useAgentScope";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useAiDateController } from "@/enterprise/composables/useAiDateController";
import { useLlmPageScope } from "@/enterprise/composables/useLlmPageScope";
import useStreams from "@/composables/useStreams";
import { useLLMStreamQuery } from "@/plugins/traces/composables/useLLMStreamQuery";
import {
  ATTRIBUTION_COLUMNS,
  llmSpanProbeSql,
  USERS_LIMIT,
  usersSql,
} from "@/plugins/traces/llmAttribution";
import LLMCostCell from "@/plugins/traces/LLMCostCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { formatCost, formatTokens, LLM_EVENT_TIME_FORMAT, shortUserId } from "@/utils/llmUtils";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { sqlEquals } from "@/utils/query/sqlFilterBuilder";

defineOptions({ name: "AIUsersPage" });

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const route = useRoute();
const { getStream } = useStreams(t);
const { executeQuery, executeQueryOnce, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
const {
  dateState,
  timeRange,
  applyRelative,
  DEFAULT_RELATIVE,
  onDateChange: onDateStateChange,
} = useAiDateController();
const {
  stream,
  agentName,
  env,
  availableStreams,
  agentNames,
  agents,
  scope,
  load: loadScope,
} = useLlmPageScope(t);
// URL first, then the scope picked on another AI page; the loader drops a stream the org no longer has.
const remembered = storedScope();
stream.value =
  typeof route.query.stream === "string" ? route.query.stream : (remembered?.stream ?? "");
// The env was picked on that stream; the loader drops one the stream's agents never report.
const startEnv =
  typeof route.query.env === "string"
    ? route.query.env
    : remembered?.stream === stream.value
      ? remembered.env
      : "";
if (startEnv) env.value = startEnv;

// The shared scope row reads agents through the context useAgentScope gives the other pages.
provide(AGENT_SCOPE_CONTEXT, {
  agents,
  selectedAgent: computed(
    () =>
      agents.value.find((a) => a.name === agentName.value && a.source_stream === stream.value) ??
      null,
  ),
  selectAgentByScope: (_env: string, name: string) => {
    agentName.value = name;
    return true;
  },
  scopeEnv: env,
  envIndependent: true,
});

const queryString = (v: unknown) => (typeof v === "string" ? v : "");
const timezone = computed(() => store.state.timezone || "UTC");
const rows = ref<any[]>([]);
const loading = ref(false);
const failed = ref(false);
const lastRunAt = ref<number | null>(null);
const hasTenant = ref(false);
// Filters start from the URL, so a reload or a tab switch keeps them.
const tenant = ref<string | null>(queryString(route.query.tenant) || null);
const search = ref(queryString(route.query.q));
// Set when the scope has loaded; the filter watchers reload only after that.
const ready = ref(false);
let seq = 0;
const hasCostStatus = ref(false);
// A range or scope change leaves the previous full-range search nothing to answer, so it is aborted.
let inflight: AbortController | null = null;
let loadGen = 0;
// Keeps the rows on screen; a cancelled probe stream never settles, so it is dropped too.
function cancel() {
  seq++;
  loadGen++;
  inflight?.abort();
  inflight = null;
  probe = null;
  cancelAll();
  loading.value = false;
  ready.value = true;
}
onBeforeUnmount(cancel);

// The org has no LLM trace stream at all: nothing to instrument with user.id yet.
const noStream = computed(() => ready.value && !availableStreams.value.length);
// The picked LLM stream, once its window turns out to hold no LLM span.
const emptyStream = ref("");

// Only unnarrowed loads refresh this, so picking one tenant keeps the others on offer.
const knownTenants = ref<string[]>([]);
const tenantOptions = computed(() =>
  [...new Set([...knownTenants.value, ...(tenant.value ? [tenant.value] : [])])].map((v) => ({
    value: v,
    label: raw(v),
  })),
);

const { columnVisibility, setColumnVisibility } = useExternalColumnToggle("ai-users");

const columns: OTableColumnDef[] = [
  {
    id: "user_id",
    header: t("llmAttribution.dims.user"),
    accessorKey: "user_id",
    // Starts at its floor and takes the spare width, so a narrow page keeps Last seen whole.
    size: 112,
    minSize: 112,
    meta: { align: "left", flex: true },
    sortable: true,
  },
  {
    id: "tenant",
    hideable: true,
    header: t("llmAttribution.dims.tenant"),
    accessorKey: "tenant",
    size: 88,
    meta: { align: "left" },
    sortable: true,
  },
  {
    // The count opens the user's sessions, so the row needs no separate action column.
    id: "sessions",
    hideable: true,
    header: t("llmAttribution.users.sessionsCol"),
    accessorKey: "sessions",
    size: 88,
    meta: { align: "right" },
    sortable: true,
  },
  {
    id: "tokens",
    hideable: true,
    header: t("llmAttribution.tokens"),
    accessorKey: "tokens",
    size: 80,
    meta: { align: "right" },
    sortable: true,
  },
  {
    id: "cost",
    hideable: true,
    header: t("llmAttribution.cost"),
    accessorKey: "cost",
    size: 80,
    meta: { align: "right" },
    sortable: true,
  },
  {
    id: "failure_rate",
    hideable: true,
    header: t("traces.lLMInsightsDashboard.errorRate"),
    accessorKey: "failure_rate",
    // Fits the "Error Rate" header next to its sort icon.
    size: 92,
    meta: { align: "right" },
    sortable: true,
  },
  {
    id: "last_seen",
    hideable: true,
    header: t("llmAttribution.users.lastSeen"),
    accessorKey: "last_seen",
    size: COL.eventTime,
    meta: { align: "left" },
    sortable: true,
  },
];

// One probe per stream and window: a filter change reuses it, a refresh or a new range asks again.
let probe: { key: string; found: Promise<boolean> } | null = null;
function hasLlmSpans(name: string, startTime: number, endTime: number): Promise<boolean> {
  const key = `${name}|${startTime}|${endTime}`;
  if (probe?.key !== key) {
    const found = executeQuery(llmSpanProbeSql(name), startTime, endTime).then(
      (hits) => hits.length > 0,
    );
    probe = { key, found };
    // A failed probe is no answer: the next load asks again.
    found.catch(() => {
      if (probe?.found === found) probe = null;
    });
  }
  return probe.found;
}

async function reload() {
  const { startTime, endTime } = timeRange.value;
  const name = stream.value;
  inflight?.abort();
  if (!name) {
    rows.value = [];
    return;
  }
  const mine = ++seq;
  const controller = new AbortController();
  inflight = controller;
  loading.value = true;
  failed.value = false;
  emptyStream.value = "";
  try {
    // A failed schema read fails the load: an empty column set would read as "no LLM spans".
    const schema = await getStream(name, "traces", true);
    const names = new Set((schema?.schema ?? []).map((f: any) => f.name));
    // Without LLM spans there are no LLM users to list: skip the trace scan.
    const hasSpans =
      names.has("gen_ai_operation_name") && (await hasLlmSpans(name, startTime, endTime));
    if (mine !== seq) return;
    if (!hasSpans) {
      rows.value = [];
      emptyStream.value = name;
      return;
    }
    if (!names.has(ATTRIBUTION_COLUMNS.user)) {
      rows.value = [];
      return;
    }
    hasTenant.value = names.has(ATTRIBUTION_COLUMNS.tenant);
    hasCostStatus.value = names.has("gen_ai_usage_cost_status");
    const narrowed = !!tenant.value || !!search.value.trim();
    // One full-range search: streamed time slices each return their own per-user rows, listing every user once per slice.
    const hits = (await executeQueryOnce(
      usersSql(stream.value, {
        scope: scope.value,
        tenantColumn: hasTenant.value ? ATTRIBUTION_COLUMNS.tenant : null,
        tenant: tenant.value ?? undefined,
        search: search.value.trim() || undefined,
        hasCostStatus: hasCostStatus.value,
      }),
      startTime,
      endTime,
      "traces",
      controller.signal,
    )) as any[];
    if (mine !== seq) return;
    rows.value = hits;
    if (!narrowed) {
      knownTenants.value = [...new Set(hits.map((r) => r.tenant).filter(Boolean))] as string[];
    }
  } catch (e) {
    if (mine !== seq) return;
    rows.value = [];
    failed.value = true;
    console.error("[AI users] fetch error", e);
  } finally {
    if (mine === seq) {
      loading.value = false;
      lastRunAt.value = Date.now();
    }
  }
}

/** Filter watchers stay quiet while the scope settles, so one load runs one users query. */
async function loadAll() {
  const gen = ++loadGen;
  ready.value = false;
  probe = null;
  const { startTime, endTime } = timeRange.value;
  await loadScope(startTime, endTime);
  if (gen !== loadGen) return;
  const urlAgent =
    queryString(route.query.agent) || (route.query.stream ? "" : (remembered?.agent ?? ""));
  if (urlAgent && agentNames.value.includes(urlAgent)) agentName.value = urlAgent;
  await nextTick();
  ready.value = true;
  syncUrl();
  await reload();
}

/** Refresh re-anchors a relative window to now, as the other AI pages do. */
function refresh() {
  if (dateState.value.valueType === "relative") {
    applyRelative(dateState.value.relativeTimePeriod ?? DEFAULT_RELATIVE);
  }
  loadAll();
}

// The page's filters in the URL, beside the date controller's period.
function syncUrl() {
  const query = { ...route.query };
  const set = (key: string, value: string | null | undefined) => {
    if (value) query[key] = value;
    else delete query[key];
  };
  set("stream", stream.value);
  set("agent", agentName.value);
  set("env", pickedEnv());
  set("tenant", tenant.value);
  set("q", search.value.trim());
  if (JSON.stringify(query) !== JSON.stringify(route.query)) router.replace({ query });
}

const pickedEnv = () => (env.value === ALL_AGENTS_VALUE ? "" : env.value);

// Sessions reads a Stream-mode env from the shared scope and an agent's env from the URL.
function openSessions(user: string) {
  const picked = pickedEnv();
  if (!agentName.value)
    rememberScope({ stream: stream.value, agent: "", env: picked, version: "" });
  router.push({
    name: "aiSessions",
    query: {
      org_identifier: store.state.selectedOrganization?.identifier,
      ...(agentName.value
        ? { type: "agent", agent: agentName.value, ...(picked ? { env: picked } : {}) }
        : { type: "stream", stream: stream.value }),
      filter: sqlEquals(ATTRIBUTION_COLUMNS.user, user),
    },
  });
}

// The picker replays the range in force when it mounts; only a new range reloads.
async function onDateChange(value: any) {
  if (!onDateStateChange(value)) return;
  await nextTick();
  loadAll();
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  if (!ready.value) return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    syncUrl();
    reload();
  }, 300);
});
// A tenant was picked from the previous stream's rows; it does not carry over.
watch(stream, () => {
  if (!ready.value) return;
  tenant.value = null;
  knownTenants.value = [];
});
watch([stream, agentName, env, tenant], () => {
  if (!ready.value) return;
  syncUrl();
  reload();
});

onMounted(loadAll);
</script>
