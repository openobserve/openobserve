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
  Discovery — the stateless triage inbox for the Annotate section: "find unhealthy
  spans/traces/sessions worth reviewing" → select → Add To Queue. Enqueuing does
  NOT remove a row; state lives in the queue, which is why the In Queue? column
  exists. The list is unhealthy-only by definition, so the only filter dimension
  is queue status. Rows and paging come from /discovery (server-paginated).
-->
<template>
  <AiPageShell
    ref="shellRef"
    data-test="ai-discovery"
    :title="t('aiObservability.nav.discovery')"
    icon="saved-search"
    :date-state="dateState"
    :last-run-at="lastRunAt"
    :is-loading="loading"
    :view-key="[scope, queueStatus, currentPage, pageSize]"
    @date-change="onDateChange"
    @refresh="refresh"
    @cancel="cancel"
  >
    <div class="bg-card-glass-bg flex h-full min-h-0 flex-col" data-test="ai-discovery-body">
      <OTable
        :key="scope"
        data-test="ai-discovery-table"
        :data="viewCancelled ? [] : visibleItems"
        :columns="columns"
        row-key="targetId"
        :loading="loading"
        selection="multiple"
        :selected-ids="selectedIds"
        pagination="server"
        sorting="none"
        :current-page="currentPage"
        :total-count="viewCancelled ? 0 : total"
        :page-size="pageSize"
        :page-size-options="pageSizeOptions"
        :default-columns="false"
        :enable-column-resize="true"
        :persist-columns="true"
        :table-id="`ai-discovery-${scope}`"
        width="100%"
        class="h-full w-full"
        @update:selected-ids="selectedIds = $event"
        @update:current-page="onPageChange"
        @update:page-size="onPageSizeChange"
        v-on="rowClickListeners"
      >
        <!-- The queue filter leads and search stretches up to the column toggle OTable injects after this slot. -->
        <template #toolbar>
          <div class="flex flex-1 items-center gap-2 max-md:contents">
            <OSelect
              :model-value="queueStatus"
              :options="queueStatusOptions"
              label-key="label"
              value-key="value"
              :searchable="false"
              width="sm"
              class="shrink-0 max-md:w-36"
              :aria-label="t('common.status')"
              data-test="ai-discovery-in-queue-filter"
              @update:model-value="onQueueStatusChange"
            />
            <OSearchInput
              v-model="search"
              class="min-w-0 flex-1 max-md:min-w-24"
              :placeholder="t('aiObservability.discovery.searchPlaceholder')"
              data-test="ai-discovery-search-input"
              clearable
            />
            <AddToQueueMenu
              v-if="evalsEnabled && selectedRows.length"
              class="shrink-0"
              :scope="scope"
              :queues="queues"
              :loading="queuesLoading"
              :busy="addingId === BULK"
              variant="primary"
              :label="
                t('aiObservability.discovery.addSelectedToQueue', { count: selectedRows.length })
              "
              data-test="ai-discovery-bulk-add"
              @open="loadQueues"
              @select="(queue) => addToQueue(queue, selectedRows)"
            />
          </div>
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <AiCancelGate data-test="ai-discovery-cancelled">
              <OEmptyState
                size="hero"
                preset="no-discovery-items"
                :filtered="Boolean(search) || queueStatus !== DEFAULT_QUEUE_STATUS"
                data-test="ai-discovery-empty-state"
              />
            </AiCancelGate>
          </div>
        </template>

        <template #cell-refTimestamp="{ row }">
          <OTimeCell
            :value="row.refTimestamp / 1000"
            unit="ms"
            mode="absolute"
            :format="LLM_EVENT_TIME_FORMAT"
            :timezone="store.state.timezone"
            :empty-label="DASH"
          />
        </template>

        <template #cell-span="{ row }">
          <div class="flex min-w-0 items-center">
            <OTooltip v-if="tracesLock.locked.value" :content="tracesLock.lockedReason.value">
              <span class="me-1.5 inline-flex shrink-0">
                <OIcon
                  name="lock"
                  class="text-icon-locked"
                  size="sm"
                  data-test="ai-discovery-row-lock"
                />
              </span>
            </OTooltip>
            <div class="flex min-w-0 flex-col">
              <OTruncatedText class="text-xs">{{ textOrDash(row.operationName) }}</OTruncatedText>
              <OTruncatedText v-if="row.traceId" class="text-text-secondary text-2xs">
                {{ t("aiObservability.discovery.spanParent", { trace: row.traceId }) }}
              </OTruncatedText>
            </div>
          </div>
        </template>

        <template #cell-trace="{ row }">
          <div class="flex min-w-0 items-center">
            <OTooltip v-if="tracesLock.locked.value" :content="tracesLock.lockedReason.value">
              <span class="me-1.5 inline-flex shrink-0">
                <OIcon
                  name="lock"
                  class="text-icon-locked"
                  size="sm"
                  data-test="ai-discovery-row-lock"
                />
              </span>
            </OTooltip>
            <!-- Annotation-only traces have no trace_id on their scores; a trace row's targetId is the trace id. -->
            <span
              class="min-w-0 truncate text-xs"
              :tabindex="row.traceId || row.targetId ? 0 : undefined"
              :role="row.traceId || row.targetId ? 'group' : undefined"
              :aria-label="
                row.traceId || row.targetId
                  ? `${textOrDash(row.operationName)}, ${row.traceId || row.targetId}`
                  : undefined
              "
              :data-test="`ai-discovery-row-operation-${row.targetId}`"
              >{{ textOrDash(row.operationName)
              }}<OTooltip
                v-if="row.traceId || row.targetId"
                :content="raw(row.traceId || row.targetId)"
            /></span>
          </div>
        </template>

        <template #cell-session="{ row }">
          <div class="flex min-w-0 items-center">
            <OTooltip v-if="tracesLock.locked.value" :content="tracesLock.lockedReason.value">
              <span class="me-1.5 inline-flex shrink-0">
                <OIcon
                  name="lock"
                  class="text-icon-locked"
                  size="sm"
                  data-test="ai-discovery-row-lock"
                />
              </span>
            </OTooltip>
            <div class="flex min-w-0 flex-col">
              <OTruncatedText class="font-mono text-xs">{{
                textOrDash(row.sessionId)
              }}</OTruncatedText>
              <OTruncatedText v-if="row.userEmail" class="text-text-secondary text-2xs">
                {{ raw(row.userEmail) }}
              </OTruncatedText>
            </div>
          </div>
        </template>

        <template #cell-serviceName="{ row }">
          <span class="text-xs">{{ textOrDash(row.serviceName) }}</span>
        </template>

        <!-- gen_ai.operation.name is a small closed vocabulary, so it reads as a
             badge coloured by family. The full operation name is not: it carries
             the model ("gen_ai.chat.completions deepseek-v4-pro") and would blow
             the chip out, so it stays plain text when there is no gen-ai op. -->
        <template #cell-genAiOperationName="{ row }">
          <OTag
            v-if="row.genAiOperationName"
            :variant="operationVariant(row.genAiOperationName)"
            shape="rounded"
            data-test="ai-discovery-operation-badge"
          >
            {{ raw(row.genAiOperationName) }}
          </OTag>
          <span v-else class="truncate text-xs">
            {{ textOrDash(row.operationName) }}
          </span>
        </template>

        <template #cell-input="{ row }">
          <OTruncatedText class="text-text-body block min-w-0">{{
            textOrDash(discoveryInputText(row.input))
          }}</OTruncatedText>
        </template>

        <template #cell-traceCount="{ row }">
          <span class="tabular-nums">{{ textOrDash(row.traceCount) }}</span>
        </template>

        <template #cell-durationUs="{ row }">
          <span class="text-text-secondary font-mono text-xs">{{ durationLabel(row) }}</span>
        </template>

        <template #cell-quality="{ row }">
          <DiscoveryQualityCell
            :quality="row.quality"
            :issue-count="row.issueCount"
            :issues="row.issues"
          />
        </template>

        <template #cell-inQueue="{ row }">
          <EnqueueStatusChip v-if="row.queues.length" :queues="row.queues" />
        </template>

        <template #cell-actions="{ row }">
          <AddToQueueMenu
            v-if="evalsEnabled"
            compact
            variant="ghost"
            :scope="scope"
            :queues="queues"
            :loading="queuesLoading"
            :busy="addingId === row.targetId"
            :label="t('aiObservability.discovery.addToQueueShort')"
            :data-test="`ai-discovery-add-${row.targetId}`"
            @open="loadQueues"
            @select="(queue) => addToQueue(queue, [row])"
          />
        </template>

        <!-- Search runs over the loaded page only, which the pager's whole-result total cannot say. -->
        <template v-if="search" #footer-note>
          <span>
            {{
              t("aiObservability.discovery.searchFooter", {
                matched: visibleItems.length,
                loaded: items.length,
              })
            }}
          </span>
        </template>
      </OTable>
    </div>
    <!-- ODrawer caches whether a footer slot is present for the mounted drawer. -->
    <AiTraceDrawer
      :key="drawerIssues.length ? 'scored' : 'unscored'"
      v-model:open="traceDrawerOpen"
      v-model:view="traceDrawerView"
      :trace="drawerTrace"
      :evaluator="drawerEvaluator"
    >
      <template v-if="drawerIssues.length" #footer>
        <section
          class="max-h-[30vh] overflow-auto"
          tabindex="0"
          :aria-labelledby="drawerIssuesTitleId"
          data-test="ai-discovery-drawer-issues"
        >
          <div class="bg-dialog-footer-bg sticky top-0 z-1 flex items-center gap-2 pb-1">
            <h3 :id="drawerIssuesTitleId" class="m-0">
              <OButton
                variant="ghost"
                size="xs"
                :icon-left="issuesOpen ? 'expand-more' : 'chevron-right'"
                :aria-expanded="issuesOpen"
                :aria-controls="drawerIssuesListId"
                class="text-text-heading -ms-3 text-sm font-semibold max-[85.5rem]:-ms-2.5"
                data-test="ai-discovery-drawer-issues-toggle"
                @click="issuesOpen = !issuesOpen"
              >
                {{ t("aiObservability.discovery.quality.failingScores") }}
              </OButton>
            </h3>
            <OTag type="countChip" value="neutral">{{ drawerIssues.length }}</OTag>
            <!-- Every score belongs to the same trace, so one queue action covers them all. -->
            <span class="flex-1" />
            <AddToQueueMenu
              v-if="evalsEnabled && drawerRow"
              :scope="scope"
              :queues="queues"
              :loading="queuesLoading"
              :busy="addingId === drawerRow.targetId"
              variant="outline"
              size="xs"
              :label="t('aiObservability.discovery.addToQueueShort')"
              data-test="ai-discovery-drawer-add"
              @open="loadQueues"
              @select="(queue) => drawerRow && addToQueue(queue, [drawerRow])"
            />
          </div>
          <ul
            v-show="issuesOpen"
            :id="drawerIssuesListId"
            class="text-text-body divide-border-default mt-1 divide-y text-sm"
            data-test="ai-discovery-drawer-issues-list"
          >
            <li
              v-for="issue in drawerIssues"
              :key="issue.scoreConfigId"
              class="flex min-w-0 flex-col gap-0.5 py-1.5"
            >
              <div class="flex min-w-0 items-center gap-x-3">
                <span class="text-status-error-text min-w-0 truncate font-medium">{{
                  formatDiscoveryIssue(issue, t)
                }}</span>
                <span class="flex-1" />
                <OButton
                  v-if="issue.evaluatorTraceId"
                  variant="ghost-primary"
                  size="xs"
                  icon-right="arrow-forward"
                  class="ms-auto shrink-0"
                  :aria-label="
                    t('aiObservability.discovery.quality.openNamedEvaluator', {
                      name: raw(issue.scoreConfigName),
                    })
                  "
                  :data-test="`ai-discovery-drawer-evaluator-${issue.scoreConfigId}`"
                  @click="openEvaluator(issue)"
                >
                  {{ t("aiObservability.discovery.quality.openEvaluator") }}
                </OButton>
              </div>
              <ClampedReason
                v-if="issueReasons[reasonKey(issue)]"
                :text="issueReasons[reasonKey(issue)]"
                :data-test="`ai-discovery-drawer-reason-${issue.scoreConfigId}`"
              />
            </li>
          </ul>
        </section>
      </template>
    </AiTraceDrawer>
  </AiPageShell>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref, shallowRef, useId } from "vue";
import analytics from "@/services/product_analytics";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import AiPageShell from "@/enterprise/components/AIObservability/AiPageShell.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import AddToQueueMenu from "@/enterprise/components/AIObservability/AddToQueueMenu.vue";
import DiscoveryQualityCell, {
  formatDiscoveryIssue,
} from "@/enterprise/components/AIObservability/DiscoveryQualityCell.vue";
import { evaluatorDrawerTrace } from "@/enterprise/components/onlineEvals/utils/qualityFormat";
import ClampedReason from "@/enterprise/components/onlineEvals/ClampedReason.vue";
import EnqueueStatusChip from "@/enterprise/components/AIObservability/EnqueueStatusChip.vue";
import { AI_SECTION_TABS } from "@/enterprise/components/AIObservability/aiSectionTabs";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { discoveryInputText } from "./discoveryInput";
import { sqlIn } from "@/utils/query/sqlFilterBuilder";
import { useLLMStreamQuery } from "@/plugins/traces/composables/useLLMStreamQuery";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { COL } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useAiDateController } from "@/enterprise/composables/useAiDateController";
import llmDiscoveryService, {
  DISCOVERY_MAX_PAGE_SIZE,
  PartialBatchEnqueueError,
  type BatchEnqueueItemError,
  type DiscoveryQueueStatus,
  type DiscoveryScope,
  type DiscoveryScopeTotals,
  type LlmDiscoveryItem,
  type LlmDiscoveryIssue,
} from "@/services/llm-discovery.service";
import { useQueryClient } from "@tanstack/vue-query";
import type { LlmQueue } from "@/services/llm-queues.service";
import { llmQueueKeys } from "@/services/llm-queues.service.querykeys";
import { useLazyQueues } from "@/enterprise/components/AIObservability/useEnqueueTarget";
import { splitDuration } from "@/plugins/traces/llmInsightsDashboard.utils";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { hidesOnlineEvalEntries } from "@/composables/shared/useOnlineEvalsGate";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import AiTraceDrawer from "@/plugins/traces/AiTraceDrawer.vue";
import type { AiDrawerTrace } from "@/plugins/traces/AiTraceDrawer.types";

defineOptions({ name: "AIDiscoveryPage" });

const { t } = useI18nTyped();
const queryClient = useQueryClient();
const store = useStore();
// Enqueue follows the eval engine like every other eval entry: hidden where it is off, locked on OSS.
const evalsEnabled = computed(() => !hidesOnlineEvalEntries(store.state.zoConfig));
const router = useRouter();
const tracesLock = useLicenseLock("traces");
// Without a row-click listener OTable drops the pointer cursor, so locked rows stop looking clickable.
const rowClickListeners = computed(() => (tracesLock.locked.value ? {} : { rowClick: openTarget }));

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const orgQuery = computed(() => ({ org_identifier: orgId.value }));

const {
  dateState,
  timeRange,
  applyRelative,
  DEFAULT_RELATIVE,
  onDateChange: onDateStateChange,
} = useAiDateController();

// The scope tab survives a revisit — same shape the trace detail view uses for
// its own tab strip (localStorage + a known-value guard, so a scope removed in a
// later release can't poison the restore). Read at ref INITIALISATION, before
// the mount fetch, or the page would load one scope and render another.
const LS_DISCOVERY_SCOPE_KEY = "o2_ai_discovery_scope";
const DEFAULT_DISCOVERY_SCOPE: DiscoveryScope = "trace";
const DISCOVERY_SCOPES = ["span", "trace", "session"] as const;

const isKnownScope = (value: string): value is DiscoveryScope =>
  DISCOVERY_SCOPES.some((s) => s === value);

function loadDiscoveryScope(): DiscoveryScope {
  try {
    const saved = localStorage.getItem(LS_DISCOVERY_SCOPE_KEY);
    if (saved && isKnownScope(saved)) return saved;
  } catch {
    // Storage unavailable — fall through to the default scope.
  }
  return DEFAULT_DISCOVERY_SCOPE;
}

/** The list opens unfiltered: enqueuing doesn't remove a row, so "All" is the
 *  honest view of what the window holds. */
const DEFAULT_QUEUE_STATUS: DiscoveryQueueStatus = "all";

const scope = ref<DiscoveryScope>(loadDiscoveryScope());
const items = ref<LlmDiscoveryItem[]>([]);
const loading = ref(false);
const lastRunAt = ref<number | null>(null);
const shellRef = ref<InstanceType<typeof AiPageShell> | null>(null);
// The rows on screen belong to a view the user moved away from before Cancel.
const viewCancelled = computed(() => shellRef.value?.cancelled === true);
const selectedIds = ref<string[]>([]);
const queueStatus = ref<DiscoveryQueueStatus>(DEFAULT_QUEUE_STATUS);
const search = ref("");

// Server pagination: /discovery pages with from/size and reports the true total.
const currentPage = ref(1);
const pageSize = ref(20);
const total = ref(0);
const scopeTotals = ref<DiscoveryScopeTotals | null>(null);
const pageSizeOptions = [20, 50, DISCOVERY_MAX_PAGE_SIZE];

const SCOPE_ICONS: Record<DiscoveryScope, IconName> = {
  span: "align-left",
  trace: "account-tree",
  session: "forum",
};

// Scopes render through the shared section tabs so they sit in the header like every other module's tabs.
provide(AI_SECTION_TABS, {
  tabs: computed(() =>
    DISCOVERY_SCOPES.map((id) => ({
      key: id,
      label: t(`aiObservability.discovery.scope.${id}`),
      icon: SCOPE_ICONS[id],
      count: scopeTotals.value?.[id] ?? null,
      dataTest: `ai-discovery-scope-${id}`,
    })),
  ),
  header: computed(() => ({
    title: t("aiObservability.nav.discovery"),
    icon: "saved-search" as const,
  })),
  active: computed(() => scope.value),
  open: (key: string | number) => {
    if (key !== scope.value) onScopeChange(key);
  },
});

const queueStatusOptions = computed(() => [
  { label: t("aiObservability.discovery.inQueueFilter.notEnqueued"), value: "not_enqueued" },
  { label: t("aiObservability.discovery.inQueueFilter.enqueued"), value: "enqueued" },
  { label: t("aiObservability.discovery.inQueueFilter.pending"), value: "pending" },
  { label: t("aiObservability.discovery.inQueueFilter.reviewed"), value: "reviewed" },
  { label: t("aiObservability.discovery.inQueueFilter.all"), value: "all" },
]);

const selectedRows = computed(() =>
  items.value.filter((item) => selectedIds.value.includes(item.targetId)),
);

// Search narrows the LOADED PAGE only — /discovery takes no query parameter, so
// there is nothing to push server-side (TODO(BE): a `q` param would make this
// search the whole result set). The footer states the scope so the count can't
// be misread.
const visibleItems = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term) return items.value;
  return items.value.filter(
    (item) =>
      item.issues.some((issue) => issue.scoreConfigName.toLowerCase().includes(term)) ||
      [
        item.input,
        item.serviceName,
        item.operationName,
        item.genAiOperationName,
        item.traceId,
        item.targetId,
        item.sessionId,
        item.userEmail,
        item.quality,
        t(`aiObservability.discovery.quality.${item.quality}`),
      ].some((field) =>
        String(field ?? "")
          .toLowerCase()
          .includes(term),
      ),
  );
});

// Shared tail columns — identical across the three scopes.
const qualityColumns = computed(() => [
  {
    id: "quality",
    header: t("aiObservability.discovery.columns.quality"),
    accessorKey: "quality",
    sortable: false,
    size: 190,
    meta: { align: "left" },
  },
  {
    id: "inQueue",
    header: t("aiObservability.discovery.columns.inQueue"),
    accessorKey: "inQueue",
    hideable: true,
    sortable: false,
    size: 96,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: t("aiObservability.discovery.columns.actions"),
    accessorKey: "actions",
    sortable: false,
    size: 88,
    pinned: "right" as const,
    meta: { align: "center", cellClass: "actions-column", actionCount: 1 },
  },
]);

const inputColumn = computed(() => ({
  id: "input",
  header: t("aiObservability.discovery.columns.input"),
  accessorKey: "input",
  sortable: false,
  size: COL.name,
  minSize: 180,
  meta: { align: "left", flex: true },
}));

// Each scope carries different context, so each gets its own column set — the
// API hydrates kind/duration for spans, service for traces, user/traces for
// sessions. `sortable` is off everywhere: /discovery takes no sort parameter and
// orders unhealthy-first, so a client sort would only reorder one page.
const columns = computed(() => {
  const timestamp = {
    id: "refTimestamp",
    header:
      scope.value === "session"
        ? t("aiObservability.discovery.columns.started")
        : t("aiObservability.discovery.columns.timestamp"),
    accessorKey: "refTimestamp",
    sortable: false,
    size: COL.eventTime,
    meta: { align: "left" },
  };

  if (scope.value === "span") {
    return [
      timestamp,
      {
        // Kind is the gen-ai operation, NOT OTel's numeric span_kind — "3" told a
        // reader nothing, "chat" / "execute_tool" is the thing being annotated.
        id: "genAiOperationName",
        header: t("aiObservability.discovery.columns.kind"),
        accessorKey: "genAiOperationName",
        hideable: true,
        sortable: false,
        size: 140,
        meta: { align: "left" },
      },
      {
        id: "span",
        header: t("aiObservability.discovery.columns.span"),
        accessorKey: "operationName",
        sortable: false,
        size: 240,
        meta: { align: "left" },
      },
      inputColumn.value,
      {
        id: "durationUs",
        header: t("aiObservability.discovery.columns.duration"),
        accessorKey: "durationUs",
        hideable: true,
        sortable: false,
        size: 110,
        meta: { align: "left" },
      },
      ...qualityColumns.value,
    ];
  }

  if (scope.value === "session") {
    return [
      timestamp,
      {
        id: "session",
        header: t("aiObservability.discovery.columns.session"),
        accessorKey: "sessionId",
        sortable: false,
        size: 240,
        meta: { align: "left" },
      },
      { ...inputColumn.value, header: t("aiObservability.discovery.columns.topic") },
      {
        id: "traceCount",
        header: t("aiObservability.discovery.columns.traces"),
        accessorKey: "traceCount",
        hideable: true,
        sortable: false,
        size: 90,
        meta: { align: "left" },
      },
      {
        id: "durationUs",
        header: t("aiObservability.discovery.columns.duration"),
        accessorKey: "durationUs",
        hideable: true,
        sortable: false,
        size: 110,
        meta: { align: "left" },
      },
      ...qualityColumns.value,
    ];
  }

  return [
    timestamp,
    {
      // Trace-level identity, not the first span's gen-ai operation: that value reads as a span kind.
      id: "trace",
      header: t("aiObservability.discovery.columns.trace"),
      accessorKey: "operationName",
      sortable: false,
      size: 196,
      meta: { align: "left" },
    },
    {
      id: "serviceName",
      header: t("aiObservability.discovery.columns.service"),
      accessorKey: "serviceName",
      sortable: false,
      size: 90,
      meta: { align: "left" },
    },
    inputColumn.value,
    ...qualityColumns.value,
  ];
});

// Cell values are server data, so they go through raw(); an absent value reads
// as the same em dash everywhere.
const DASH = raw("—");

function textOrDash(value: string | number | null | undefined) {
  return value == null || value === "" ? DASH : raw(String(value));
}

/** Colour by gen-ai operation FAMILY, using the same grouping the trace thread
 *  view classifies spans with (`threadView.utils.ts` → `classify`): model calls,
 *  tool calls and agent calls are the three things a reviewer scans for. An
 *  unrecognised operation stays neutral rather than borrowing a family's colour. */
const OPERATION_VARIANTS: Record<string, BadgeVariant> = {
  chat: "blue-soft",
  text_completion: "blue-soft",
  generate_content: "blue-soft",
  embeddings: "teal-soft",
  execute_tool: "amber-soft",
  invoke_agent: "purple-soft",
  create_agent: "purple-soft",
};

function operationVariant(operation: string): BadgeVariant {
  return OPERATION_VARIANTS[operation.toLowerCase()] ?? "default-soft";
}

/** Durations arrive in microseconds — same formatter the Traces views use. */
function durationLabel(row: LlmDiscoveryItem) {
  if (row.durationUs === null) return DASH;
  const d = splitDuration(row.durationUs);
  return raw(`${d.value}${d.unit}`);
}

// Only the latest request may fill the table, or a slower earlier range overwrites it.
let seq = 0;
let inflight: AbortController | null = null;

async function fetchItems(options?: { preserveSelectedIds?: string[] }) {
  if (!orgId.value) return;
  const mine = ++seq;
  inflight?.abort();
  const controller = new AbortController();
  inflight = controller;
  loading.value = true;
  try {
    const res = await llmDiscoveryService.search(orgId.value, {
      scope: scope.value,
      startTime: timeRange.value.startTime,
      endTime: timeRange.value.endTime,
      from: (currentPage.value - 1) * pageSize.value,
      size: pageSize.value,
      queueStatus: queueStatus.value,
      signal: controller.signal,
    });
    if (mine !== seq) return;
    items.value = res.items;
    total.value = res.total;
    scopeTotals.value = res.scopeTotals;
    if (options?.preserveSelectedIds) {
      const keep = new Set(options.preserveSelectedIds);
      selectedIds.value = res.items
        .filter((item) => keep.has(item.targetId))
        .map((item) => item.targetId);
    } else {
      selectedIds.value = [];
    }
    lastRunAt.value = Date.now();
  } catch {
    if (mine !== seq) return;
    // Counts from the previous window would contradict the failed one.
    scopeTotals.value = null;
    toast({ variant: "error", message: t("aiObservability.discovery.loadError") });
  } finally {
    if (mine === seq) loading.value = false;
  }
}

// Keeps the listed rows on screen.
function cancel() {
  seq++;
  inflight?.abort();
  inflight = null;
  loading.value = false;
}

/** Refresh re-anchors a relative window to now, as the other AI pages do. */
function refresh() {
  if (dateState.value.valueType === "relative") {
    applyRelative(dateState.value.relativeTimePeriod ?? DEFAULT_RELATIVE);
  }
  fetchItems();
}

/** Any change of what's being listed resets paging — page 4 of the old result
 *  set is meaningless in the new one. */
function reload() {
  currentPage.value = 1;
  fetchItems();
}

function onScopeChange(value: unknown) {
  scope.value = value as DiscoveryScope;
  try {
    localStorage.setItem(LS_DISCOVERY_SCOPE_KEY, scope.value);
  } catch {
    // Storage unavailable — the selection still applies for this session.
  }
  // Each scope shows different fields, so a term typed against the old columns
  // shouldn't silently hide rows in the new ones.
  search.value = "";
  analytics.track("llm_discovery_filter_applied", { filter: "scope", value: scope.value });
  reload();
}

function onQueueStatusChange(value: unknown) {
  queueStatus.value = value as DiscoveryQueueStatus;
  analytics.track("llm_discovery_filter_applied", {
    filter: "queue_status",
    value: queueStatus.value,
  });
  reload();
}

function onPageChange(page: number) {
  currentPage.value = page;
  fetchItems();
}

function onPageSizeChange(size: number) {
  pageSize.value = size;
  reload();
}

function onDateChange(value: any) {
  // Skip the picker's mount replay of the seeded range; onMounted already loads it.
  if (onDateStateChange(value) || value?.userChangedValue === true) reload();
}

/** Row click drills into the object itself, reusing the Traces views. */
/** One hour either side of the target, in microseconds. The detail views search
 *  a window, and a trace's other spans can sit outside the row's own timestamp;
 *  this mirrors the padding the Traces list uses when it opens a span. */
const TRACE_WINDOW_US = 3_600_000_000;

function openTarget(row: LlmDiscoveryItem) {
  if (tracesLock.locked.value) return;
  // The detail views read stream + from/to straight off the URL — without them
  // the search has no stream and a NaN window, which renders as "trace not
  // found". `sourceStream` is the stream the row was discovered in.
  const query: Record<string, string | number> = {
    ...orgQuery.value,
    from: row.refTimestamp - TRACE_WINDOW_US,
    to: row.refTimestamp + TRACE_WINDOW_US,
  };
  if (row.sourceStream) query.stream = row.sourceStream;

  if (row.scope === "session") {
    if (row.sessionId) {
      analytics.track("llm_discovery_target_opened", { scope: row.scope });
      router.push({ name: "sessionDetails", query: { ...query, session_id: row.sessionId } });
    }
    return;
  }
  const traceId = row.scope === "trace" ? row.targetId : row.traceId;
  if (traceId) analytics.track("llm_discovery_target_opened", { scope: row.scope });
  if (traceId && row.sourceStream) {
    drawerTrace.value = {
      traceId,
      stream: row.sourceStream,
      startTime: row.refTimestamp - TRACE_WINDOW_US,
      endTime: row.refTimestamp + TRACE_WINDOW_US,
      // A span row opens its parent trace with that span selected.
      spanId: row.scope === "span" ? row.targetId : undefined,
    };
    drawerIssues.value = row.issues;
    drawerRow.value = row;
    void loadIssueReasons(row.issues);
    const firstJudge = row.issues.find((issue) => issue.evaluatorTraceId);
    drawerJudge.value = firstJudge ? { issue: firstJudge, selectSpan: false } : null;
    traceDrawerView.value = "trace";
    traceDrawerOpen.value = true;
  } else if (traceId) {
    router.push({
      name: "traceDetails",
      query: {
        ...query,
        trace_id: traceId,
        // A span row lands on its parent trace with that span selected.
        ...(row.scope === "span" ? { span_id: row.targetId } : {}),
      },
    });
  }
}

const traceDrawerOpen = ref(false);
const drawerTrace = ref<AiDrawerTrace | null>(null);
const drawerIssues = shallowRef<LlmDiscoveryIssue[]>([]);
// The evaluator trace holds every judge call of the run; a score's own link selects its call.
const drawerJudge = shallowRef<{ issue: LlmDiscoveryIssue; selectSpan: boolean } | null>(null);
const drawerIssuesTitleId = useId();
const drawerIssuesListId = useId();
// Open by default; the reviewer can fold it away to give the trace more room.
const issuesOpen = ref(true);
const drawerRow = shallowRef<LlmDiscoveryItem | null>(null);
// Judge explanations keyed by evaluator trace + score config, read from the evaluator span's response.
const issueReasons = ref<Record<string, string>>({});
const judgeSpans = ref<Record<string, string>>({});
const drawerEvaluator = computed<AiDrawerTrace | null>(() => {
  const judge = drawerJudge.value;
  if (!judge) return null;
  return evaluatorDrawerTrace(
    judge.issue,
    judge.selectSpan ? judgeSpans.value[reasonKey(judge.issue)] : null,
  );
});
const { executeQuery: runEvaluatorQuery, cancelAll: cancelEvaluatorQueries } = useLLMStreamQuery({
  cancelOnServer: true,
});

function reasonKey(issue: LlmDiscoveryIssue): string {
  return `${issue.evaluatorTraceId}:${issue.scoreConfigId}`;
}

function judgeReasoning(response: unknown): string {
  if (typeof response !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(response);
    if (parsed && typeof parsed === "object" && "reasoning" in parsed) {
      const reasoning = (parsed as { reasoning: unknown }).reasoning;
      return typeof reasoning === "string" ? reasoning : "";
    }
  } catch {
    return "";
  }
  return "";
}

async function loadIssueReasons(issues: LlmDiscoveryIssue[]) {
  const judged = issues.filter(
    (issue) => issue.evaluatorTraceId && !(reasonKey(issue) in judgeSpans.value),
  );
  if (!judged.length) return;
  const traceIds = [...new Set(judged.flatMap((issue) => issue.evaluatorTraceId ?? []))];
  const times = judged.map((issue) => issue.timestamp);
  const sql = `SELECT trace_id, span_id, attributes_score_config_id, attributes_response FROM "_evaluator" WHERE ${sqlIn("trace_id", traceIds)} AND operation_name = 'llm_judge.evaluate' LIMIT 100`;
  try {
    const rows = await runEvaluatorQuery(
      sql,
      Math.min(...times) - TRACE_WINDOW_US,
      Math.max(...times) + TRACE_WINDOW_US,
    );
    const next = { ...issueReasons.value };
    const spans = { ...judgeSpans.value };
    for (const row of rows) {
      const key = `${row.trace_id}:${row.attributes_score_config_id}`;
      const reason = judgeReasoning(row.attributes_response);
      if (reason) next[key] = reason;
      if (typeof row.span_id === "string" && row.span_id) spans[key] = row.span_id;
    }
    issueReasons.value = next;
    judgeSpans.value = spans;
  } catch {
    // The reason is optional context; the score itself already shows.
  }
}
const traceDrawerView = ref<"trace" | "evaluator">("trace");

function openEvaluator(issue: LlmDiscoveryIssue) {
  if (!issue.evaluatorTraceId) return;
  drawerJudge.value = { issue, selectSpan: true };
  traceDrawerView.value = "evaluator";
}

// ── Add to queue (row action and bulk share this path) ──
const BULK = "__bulk__";
const { queues, loading: queuesLoading, loadQueues } = useLazyQueues(() => orgId.value);
const addingId = ref<string | null>(null);
let addSeq = 0;
let addAbortController: AbortController | null = null;
let isUnmounted = false;

function isAbortError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "CanceledError" || name === "AbortError";
}

function failedTargetIds(
  rows: LlmDiscoveryItem[],
  errors: BatchEnqueueItemError[],
  unprocessedStart?: number,
): string[] {
  const ids = new Set<string>();
  for (const err of errors) {
    ids.add(rows[err.index]?.targetId ?? err.refId);
  }
  if (unprocessedStart !== undefined) {
    for (let i = unprocessedStart; i < rows.length; i++) {
      ids.add(rows[i].targetId);
    }
  }
  return [...ids];
}

function openQueueAction(queue: LlmQueue) {
  return {
    label: t("aiObservability.discovery.openQueue"),
    handler: () =>
      router.push({
        name: "aiQueueWorkbench",
        params: { id: queue.id },
        query: orgQuery.value,
      }),
  };
}

async function addToQueue(queue: LlmQueue, rows: LlmDiscoveryItem[]) {
  const currentOrg = orgId.value;
  if (!rows.length || !currentOrg || addingId.value !== null) return;
  const mine = ++addSeq;
  const controller = new AbortController();
  addAbortController = controller;
  addingId.value = rows.length === 1 ? rows[0].targetId : BULK;
  try {
    const result = await llmDiscoveryService.addToQueue(currentOrg, queue.id, rows, {
      signal: controller.signal,
    });
    if (isUnmounted || mine !== addSeq) {
      if (result.enqueued > 0) {
        void queryClient.invalidateQueries({ queryKey: llmQueueKeys.all(currentOrg) });
      }
      return;
    }
    if (result.errors.length > 0 && result.enqueued === 0 && result.skipped === 0) {
      toast({ variant: "error", message: t("aiObservability.discovery.addError") });
      return;
    }
    const invalidate =
      result.enqueued > 0
        ? queryClient.invalidateQueries({ queryKey: llmQueueKeys.all(currentOrg) })
        : Promise.resolve();
    if (result.errors.length > 0) {
      const failedIds = failedTargetIds(rows, result.errors);
      toast({
        variant: "error",
        message: t("aiObservability.discovery.addPartial", {
          enqueued: result.enqueued,
          skipped: result.skipped,
          failed: failedIds.length,
          queue: queue.name,
        }),
        action: openQueueAction(queue),
      });
      await Promise.all([invalidate, fetchItems({ preserveSelectedIds: failedIds })]);
      return;
    }
    const message =
      result.enqueued === 0 && result.skipped > 0
        ? t("aiObservability.discovery.addAlreadyQueued", {
            count: result.skipped,
            queue: queue.name,
          })
        : result.skipped > 0
          ? t("aiObservability.discovery.addSuccessWithSkipped", {
              enqueued: result.enqueued,
              skipped: result.skipped,
              queue: queue.name,
            })
          : t("aiObservability.discovery.addSuccess", { queue: queue.name });
    toast({
      variant: "success",
      message,
      action: openQueueAction(queue),
    });
    await Promise.all([invalidate, fetchItems()]);
  } catch (err) {
    if (err instanceof PartialBatchEnqueueError) {
      const { enqueued, skipped, errors } = err.committed;
      const invalidate =
        enqueued > 0
          ? queryClient.invalidateQueries({ queryKey: llmQueueKeys.all(currentOrg) })
          : Promise.resolve();
      if (isUnmounted || mine !== addSeq) {
        void invalidate;
        return;
      }
      const failedIds = failedTargetIds(rows, errors, err.processedCount);
      if (!isAbortError(err.cause)) {
        toast({
          variant: "error",
          message: t("aiObservability.discovery.addPartial", {
            enqueued,
            skipped,
            failed: failedIds.length,
            queue: queue.name,
          }),
          action: enqueued + skipped > 0 ? openQueueAction(queue) : undefined,
        });
      }
      if (enqueued > 0 || skipped > 0) {
        await Promise.all([invalidate, fetchItems({ preserveSelectedIds: failedIds })]);
      }
      return;
    }
    if (isUnmounted || mine !== addSeq || isAbortError(err)) return;
    toast({ variant: "error", message: t("aiObservability.discovery.addError") });
  } finally {
    if (mine === addSeq) {
      addAbortController = null;
      addingId.value = null;
    }
  }
}

onMounted(fetchItems);
onBeforeUnmount(() => {
  isUnmounted = true;
  cancel();
  addAbortController?.abort();
  cancelEvaluatorQueries();
});
</script>
