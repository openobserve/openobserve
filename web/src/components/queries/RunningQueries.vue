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
  <OPageLayout
    v-if="isMetaOrg"
    :title="t('settings.queryManagement')"
    icon="query-stats"
    :subtitle="t('settings.queryManagementDesc')"
    bleed
  >
    <div class="h-full min-h-0">
      <div v-show="view === 'all'" class="h-full" data-test="running-queries-all-queries-list">
        <RunningQueriesList
          :rows="visibleRows"
          :now="now"
          :loading="loading"
          :forbidden="forbidden"
          :error="loadError"
          :filtered="filtered"
          :selected-ids="selectedQueryKeys"
          @update:selected-ids="selectedQueryKeys = $event"
          @open="openDetails"
          @cancel="(row) => requestCancel([toTarget(row)])"
          @cancel:selected="cancelSelectedQueries"
          @clear:filters="clearFilters"
          @retry="refresh"
        >
          <template v-if="view === 'all'" #toolbar>
            <RunningQueriesFilters v-bind="filterBindings" />
          </template>
          <template v-if="view === 'all'" #toolbar-trailing>
            <RunningQueriesRefresh v-bind="refreshBindings" />
          </template>
        </RunningQueriesList>
      </div>
      <div v-show="view === 'summary'" class="h-full" data-test="running-queries-summary-list">
        <SummaryList
          :rows="userGroups"
          :now="now"
          :loading="loading"
          :forbidden="forbidden"
          :error="loadError"
          :filtered="filtered"
          :selected-ids="selectedUserIds"
          @update:selected-ids="selectedUserIds = $event"
          @open="openDetails"
          @cancel="(group) => requestCancel(group.queries.map(toTarget))"
          @cancel:query="(row) => requestCancel([toTarget(row)])"
          @cancel:selected="cancelSelectedUsers"
          @clear:filters="clearFilters"
          @retry="refresh"
        >
          <template v-if="view === 'summary'" #toolbar>
            <RunningQueriesFilters v-bind="filterBindings" />
          </template>
          <template v-if="view === 'summary'" #toolbar-trailing>
            <RunningQueriesRefresh v-bind="refreshBindings" />
          </template>
        </SummaryList>
      </div>
    </div>

    <ODrawer
      v-model:open="detailsOpen"
      size="lg"
      :title="t('queries.detailsTitle')"
      data-test="running-queries-details-drawer"
    >
      <template v-if="details" #header-left>
        <OTag type="queryStatus" :value="detailsFinished ? 'ended' : details.status" />
      </template>
      <template v-if="details && !detailsFinished" #header-right>
        <OButton
          variant="outline-destructive"
          size="sm"
          data-test="running-queries-details-cancel-btn"
          @click="requestCancel([toTarget(details)], 'details')"
        >
          {{ t("queries.cancelQueryAction") }}
        </OButton>
      </template>
      <RunningQueryDetails v-if="details" :query="details" :now="detailsNow" />
      <!-- Inside the drawer so its scrim stacks above the drawer, not under it. -->
      <ConfirmDialog
        :model-value="cancelDialogOpen && cancelOrigin === 'details'"
        v-bind="cancelDialogProps"
        @update:model-value="cancelDialogOpen = $event"
        @update:ok="confirmCancel"
        @update:cancel="cancelDialogOpen = false"
      />
    </ODrawer>
    <ConfirmDialog
      :model-value="cancelDialogOpen && cancelOrigin !== 'details'"
      v-bind="cancelDialogProps"
      @update:model-value="cancelDialogOpen = $event"
      @update:ok="confirmCancel"
      @update:cancel="cancelDialogOpen = false"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import analytics from "@/services/product_analytics";
import { useI18nTyped, raw } from "@/types/i18n";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState } from "@/utils/featureGate";
import {
  cancelQueriesMutation,
  runningQueriesQuery,
  type CancelQueryResult,
  type CancelTarget,
} from "@/services/query_manager.queries";
import RunningQueriesList from "./RunningQueriesList.vue";
import SummaryList from "./SummaryList.vue";
import RunningQueriesFilters, {
  type QueryView,
  type SearchField,
} from "./RunningQueriesFilters.vue";
import RunningQueriesRefresh from "./RunningQueriesRefresh.vue";
import RunningQueryDetails from "./RunningQueryDetails.vue";
import {
  filterRows,
  groupByUser,
  matchesState,
  scopeRows,
  toRow,
  type QuerySource,
  type QueryStateKey,
  type RunningQueryRow,
} from "./queryRows";

const { t } = useI18nTyped();
const store = useStore();
const { isMetaOrg } = useIsMetaOrg();
const metaOrg = computed<string>(() => store.state.zoConfig?.meta_org || "_meta");

const refreshInterval = ref(0);

const runningQueries = useQuery(() =>
  Object.assign(runningQueriesQuery(metaOrg.value), {
    enabled: isMetaOrg.value,
    refetchInterval: refreshInterval.value > 0 ? refreshInterval.value * 1000 : (false as const),
  }),
);

const cancelQueries = useMutation(() => cancelQueriesMutation(metaOrg.value));

const loading = runningQueries.isPending;
const forbidden = computed(() => forbiddenState(runningQueries.error.value));
const hasData = computed(() => runningQueries.data.value !== undefined);
const loadError = computed(() =>
  runningQueries.error.value && !forbidden.value && !hasData.value
    ? t("queries.fetchRunningQueriesFailed")
    : null,
);

const refresh = () => {
  runningQueries.refetch();
};

// Durations are measured at the last fetch, so they change only on refresh.
const now = computed(() => runningQueries.dataUpdatedAt.value || Date.now());

const rows = computed<RunningQueryRow[]>(() =>
  (runningQueries.data.value ?? []).map(toRow).sort((a, b) => a.created_at - b.created_at),
);

const view = ref<QueryView>("all");
const search = ref("");
const sources = ref<QuerySource[]>([]);
const states = ref<QueryStateKey[]>([]);
const minExec = ref<number | null>(null);
const minRange = ref<number | null>(null);
const searchField = ref<SearchField>("all");

const filtered = computed(
  () =>
    !!search.value.trim() ||
    sources.value.length > 0 ||
    states.value.length > 0 ||
    !!minExec.value ||
    !!minRange.value,
);

const durationScope = computed(() => ({
  minExec: minExec.value,
  minRange: minRange.value,
  nowMs: now.value,
}));

const scopedRows = computed(() =>
  scopeRows(rows.value, { search: search.value, sources: sources.value, ...durationScope.value }),
);

const sourceCounts = computed(() => {
  const counts: Partial<Record<QuerySource, number>> = {};
  const scope = { search: search.value, sources: [], ...durationScope.value };
  for (const row of scopeRows(rows.value, scope)) {
    counts[row.source] = (counts[row.source] ?? 0) + 1;
  }
  return counts;
});

const counts = computed(() => {
  const count = (key: QueryStateKey) =>
    scopedRows.value.filter((row) => matchesState(row, key)).length;
  return {
    total: scopedRows.value.length,
    processing: count("processing"),
    waiting: count("waiting"),
  };
});

const visibleRows = computed(() =>
  filterRows(rows.value, {
    search: search.value,
    sources: sources.value,
    states: states.value,
    ...durationScope.value,
  }),
);

const userGroups = computed(() =>
  groupByUser(visibleRows.value).sort((a, b) => a.oldest_created_at - b.oldest_created_at),
);

const clearFilters = () => {
  search.value = "";
  sources.value = [];
  states.value = [];
  minExec.value = null;
  minRange.value = null;
  searchField.value = "all";
};

const filterBindings = computed(() => ({
  counts: counts.value,
  sourceCounts: sourceCounts.value,
  view: view.value,
  search: search.value,
  sources: sources.value,
  states: states.value,
  minExec: minExec.value,
  minRange: minRange.value,
  field: searchField.value,
  "onUpdate:view": (value: QueryView) => {
    view.value = value;
    analytics.track("query_management_tab_switched", { tab: value });
  },
  "onUpdate:search": (value: string) => (search.value = value),
  "onUpdate:sources": (value: QuerySource[]) => (sources.value = value),
  "onUpdate:states": (value: QueryStateKey[]) => (states.value = value),
  "onUpdate:minExec": (value: number | null) => (minExec.value = value),
  "onUpdate:minRange": (value: number | null) => (minRange.value = value),
  "onUpdate:field": (value: SearchField) => (searchField.value = value),
}));

const refreshBindings = computed(() => ({
  interval: refreshInterval.value,
  lastRunAt: runningQueries.dataUpdatedAt.value || null,
  failedAt:
    runningQueries.error.value && hasData.value ? runningQueries.errorUpdatedAt.value : null,
  loading: runningQueries.isFetching.value,
  "onUpdate:interval": (value: number) => (refreshInterval.value = value),
  onRefresh: refresh,
}));

// Details keep the last copy of a query that has finished, so the drawer does not empty under the reader.
const details = ref<RunningQueryRow | null>(null);
const detailsOpen = ref(false);
// When the open query leaves the list, its durations stay at the last fetch that still listed it.
const detailsLastSeen = ref(0);
const detailsFinished = computed(
  () => !!details.value && !rows.value.some((row) => row.row_key === details.value?.row_key),
);
const detailsNow = computed(() => (detailsFinished.value ? detailsLastSeen.value : now.value));

// Watch the fetch time too: an unchanged refetch keeps the same rows through structural sharing.
watch([rows, now], ([next]) => {
  const fresh = details.value && next.find((row) => row.row_key === details.value?.row_key);
  if (!fresh) return;

  details.value = fresh;
  detailsLastSeen.value = now.value;
});

const openDetails = (row: RunningQueryRow) => {
  details.value = row;
  detailsLastSeen.value = now.value;
  detailsOpen.value = true;
  analytics.track("query_management_query_details_opened");
};

const selectedQueryKeys = ref<string[]>([]);
const selectedUserIds = ref<string[]>([]);

// OTable counts every selected id, so drop the ones that finished or were filtered out.
watch(visibleRows, (next) => {
  const keys = new Set(next.map((row) => row.row_key));
  const users = new Set(next.map((row) => row.user_id));
  const kept = selectedQueryKeys.value.filter((key) => keys.has(key));
  if (kept.length !== selectedQueryKeys.value.length) selectedQueryKeys.value = kept;

  const keptUsers = selectedUserIds.value.filter((id) => users.has(id));
  if (keptUsers.length !== selectedUserIds.value.length) selectedUserIds.value = keptUsers;
});

const toTarget = (row: RunningQueryRow): CancelTarget => ({
  trace_id: row.trace_id,
  org_id: row.org_id,
});

type CancelOrigin = "row" | "details" | "selection";

const pendingCancel = ref<CancelTarget[]>([]);
const cancelDialogOpen = ref(false);
const cancelOrigin = ref<CancelOrigin>("row");

const cancelDialogProps = computed(() => {
  const count = pendingCancel.value.length;
  return {
    title: t("queries.cancelDialogTitle", { count }, count),
    message: t("queries.cancelDialogMessage", { count }, count),
    okLabel: t("queries.cancelQueryAction"),
    cancelLabel: t("queries.keepRunning"),
    okVariant: "destructive" as const,
  };
});

const requestCancel = (targets: CancelTarget[], origin: CancelOrigin = "row") => {
  if (!targets.length) return;
  pendingCancel.value = targets;
  cancelOrigin.value = origin;
  cancelDialogOpen.value = true;
};

// Bulk cancel stops only what the filters show, the same set the row actions act on.
const cancelSelectedQueries = () => {
  const keys = new Set(selectedQueryKeys.value);
  requestCancel(
    visibleRows.value.filter((row) => keys.has(row.row_key)).map(toTarget),
    "selection",
  );
};

const cancelSelectedUsers = () => {
  const users = new Set(selectedUserIds.value);
  requestCancel(
    visibleRows.value.filter((row) => users.has(row.user_id)).map(toTarget),
    "selection",
  );
};

const confirmCancel = async () => {
  const targets = pendingCancel.value;
  const origin = cancelOrigin.value;
  const cancelView = view.value;
  cancelDialogOpen.value = false;

  let results: CancelQueryResult[];
  try {
    results = await cancelQueries.mutateAsync(targets);
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("queries.cancelQueryFailed"),
    });
    return;
  }

  // The server answers 200 even when a query could not be stopped, so trust each is_success.
  const failed = new Set(results.filter((r) => !r.is_success).map((r) => r.trace_id));
  const cancelled = targets.filter((target) => !failed.has(target.trace_id));

  if (cancelled.length) {
    analytics.track("query_management_queries_cancelled", {
      count: cancelled.length,
      view: cancelView,
    });
  }
  if (failed.size && targets.length === 1) {
    toast({ variant: "error", message: t("queries.cancelQueryFailed") });
  } else if (failed.size) {
    toast({
      variant: cancelled.length ? "warning" : "error",
      message: t("queries.cancelPartialFailed", { failed: failed.size, count: targets.length }),
    });
  } else {
    toast({
      variant: "info",
      message: t("queries.queriesCancelled", { count: targets.length }, targets.length),
    });
  }

  if (origin === "selection") {
    if (cancelView === "all") selectedQueryKeys.value = [];
    else selectedUserIds.value = [];
  }

  const cancelledOpen = cancelled.some(
    (target) =>
      target.trace_id === details.value?.trace_id && target.org_id === details.value?.org_id,
  );
  if (cancelledOpen) detailsOpen.value = false;
};

useShortcuts([
  {
    id: "runningQueriesRefresh",
    handler: () => {
      if (!isInputFocused()) refresh();
    },
  },
  {
    id: "runningQueriesFocusSearch",
    handler: async () => {
      // The search box only exists under All fields, and a threshold it hides must not keep filtering.
      if (searchField.value !== "all") {
        searchField.value = "all";
        minExec.value = null;
        minRange.value = null;
        await nextTick();
      }

      focusSearchInput("running-queries-search-input");
    },
  },
]);
</script>
