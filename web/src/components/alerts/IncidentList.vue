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
    ref="root"
    data-test="incident-list"
    class="incident-list flex h-full min-h-0 [&>:first-child]:min-w-0 [&>:first-child]:flex-1"
  >
    <OPageLayout
      bleed
      :title="t('alerts.incidents.title')"
      icon="notifications-active"
      :subtitle="t('alerts.incidents.subtitle')"
      tabs-below
    >
      <template #header-tabs>
        <IncidentSectionTabs />
      </template>
      <IncidentListTable
        :data="rows"
        :columns="columns"
        :frame="false"
        :loading="loading"
        :loading-reset-key="resetKey"
        :forbidden="forbidden"
        :error="failed ? t('alerts.incidents.errorLoading') : null"
        row-key="id"
        pagination="server"
        :total-count="total"
        :page-size="filters.pageSize.value"
        :page-size-options="[20, 50, 100, 250, 500]"
        :current-page="filters.page.value"
        sorting="server"
        :sort-by="shown.sort.field"
        :sort-order="shown.sort.order"
        :sort-field-map="SORT_FIELD_MAP"
        :sort-disabled="unsupported"
        :sort-disabled-reason="t('alerts.incidents.v8.list.unsupportedShort')"
        filter-mode="server"
        :default-columns="false"
        wrap
        :row-height="ROW_HEIGHT"
        :overscan="20"
        :show-global-filter="false"
        :toolbar-bordered="false"
        :enable-column-resize="true"
        :table-id="TABLE_ID"
        data-test="incident-list-table"
        :get-row-style="severityRail"
        :active-row-index="panel.rowIndex.value"
        @retry="refetch"
        @update:current-page="filters.setPage"
        @update:page-size="filters.setPageSize"
        @sort-change="
          ({ column }: OTableSortParams) => filters.setSort(headerSort(shown.sort, column))
        "
        @row-click="openIncident($event)"
      >
        <template #toolbar>
          <IncidentListToolbar
            :state="shown"
            :counts="severityCounts"
            :loading="loading && !severityCounts && !unsupported"
            :unsupported="unsupported"
            @view="filters.setView"
            @search="filters.update({ q: $event })"
            @severity="filters.update({ severity: $event })"
          />
        </template>
        <template #toolbar-trailing>
          <ORefreshButton
            layout="inline"
            variant="outline"
            :last-run-at="lastUpdatedAt"
            :loading="fetching"
            shortcut-id="alertIncidentsRefresh"
            data-test="incident-list-refresh-btn"
            @click="refreshIncidents"
          />
        </template>
        <template #subheader>
          <IncidentListFilterBar
            :org="org"
            :state="shown"
            :me="people.me"
            :people="owners"
            :unsupported="unsupported"
            :sortable="sortable"
            @change="filters.update"
            @sort="filters.setSort"
            @clear="filters.clearFilters"
            @recurring="filters.toggleRecurring"
          />
          <OBanner
            v-if="unsupported"
            variant="warning"
            dense
            class="mx-page-edge mb-2"
            :content="t('alerts.incidents.v8.list.unsupported')"
            data-test="incident-list-unsupported"
          />
          <OBanner
            v-if="labelsCut"
            variant="info"
            dense
            class="mx-page-edge mb-2"
            :content="t('alerts.incidents.v8.list.labelsCut')"
            data-test="incident-list-labels-cut"
          />
        </template>
        <template v-if="isRecurring && rows.length" #body-start>
          <tr data-test="incident-recurring-group">
            <td
              :colspan="isMobile ? 1 : columns.length"
              class="border-table-row-divider bg-surface-panel px-table-edge text-text-secondary border-b py-1.5 text-xs max-md:w-full"
            >
              <span class="text-text-heading me-2 font-semibold">{{
                t("alerts.incidents.v8.list.recurringGroup", { count: formatCount(total) })
              }}</span>
              {{ recurringNote }}
            </td>
          </tr>
        </template>

        <template #cell-title="{ row }">
          <IncidentTitleCell
            :incident="row"
            :to="incidentRoute(row)"
            :now="now"
            :noisy="noisyAlertOf(row, noisy.byAlertId.value)"
            :muted="mutedTag(row.muted_by_downtime_id)"
            :hide-repeat="isRecurring"
          />
        </template>
        <template #cell-severity="{ row }">
          <OTag
            type="severity"
            :value="row.severity"
            size="sm"
            data-test="incident-severity-badge"
          />
        </template>
        <template #cell-status="{ row }">
          <OTag
            type="incidentStatus"
            :value="row.status"
            :label="statusLabel(row.status)"
            size="sm"
            data-test="incident-status-badge"
          />
        </template>
        <template #cell-ai_analysis="{ row }">
          <IncidentAiAnalysisCell
            :incident="row"
            :rca-enabled="rcaEnabled"
            :now="now"
            :panel-open="panel.incident.value?.id === row.id"
            @open="openIncident(row, 'incidentAnalysis')"
            @panel="panel.toggle(row)"
            @started="refetch"
            @failed="refetch"
          />
        </template>
        <template #cell-reason="{ row }">
          <IncidentTwoLineCell
            v-if="row.status === 'resolved'"
            :cell="reasonText(t, row)"
            data-test="incident-reason"
          />
        </template>
        <template #cell-incidents="{ row }">
          <span
            class="text-text-heading font-semibold tabular-nums"
            data-test="incident-recurring"
            >{{ raw(formatCount(row.recurring?.count ?? 0)) }}</span
          >
        </template>
        <template #cell-last_cause="{ row }">
          <IncidentTwoLineCell
            :cell="lastCauseText(t, row.recurring?.last_cause, timezone, people)"
            data-test="incident-last-cause"
          />
        </template>
        <template #cell-calibration="{ row }">
          <IncidentCalibrationCell
            :org="org"
            :noisy="noisyAlertOf(row, noisy.byAlertId.value, row.recurring?.opening_alert_id)"
            :state="calibrationState"
          />
        </template>
        <template #cell-owner="{ row }">
          <IncidentTwoLineCell :cell="ownerText(t, row, people)" data-test="incident-owner" />
        </template>
        <template #cell-firings="{ row }">
          <IncidentFiringsCell
            :incident="row"
            :now="now"
            :mode="shown.view === 'resolved' ? 'count' : 'full'"
          />
        </template>
        <template #cell-last_firing="{ row }">
          <IncidentFiringsCell :incident="row" :now="now" mode="last" />
        </template>
        <template #cell-resolved="{ row }">
          <IncidentTwoLineCell
            :cell="resolvedText(t, row, timezone, people)"
            data-test="incident-resolved"
          />
        </template>
        <template #cell-dimensions="{ row }">
          <IncidentDimensionsCell :incident="row" />
        </template>
        <template #cell-actions="{ row }">
          <IncidentRowActions
            :status="row.status"
            :auto-resolve="autoResolveShown"
            @acknowledge="actions.acknowledge(row)"
            @resolve="actions.askResolve(row)"
            @reopen="actions.reopen(row)"
            @triage="openIncident(row, 'incidentAnalysis', 'new')"
          />
        </template>

        <template #empty>
          <div v-if="!loading" class="flex h-full w-full items-center justify-center">
            <OEmptyState
              size="hero"
              preset="no-incidents"
              :filtered="empty.filtered"
              :hide-action="!empty.filtered"
              :title="empty.title"
              :description="empty.description"
              @action="(id) => id === 'clear-filters' && filters.clearAll()"
            />
          </div>
        </template>
      </IncidentListTable>
    </OPageLayout>

    <IncidentListPanel
      v-if="panel.incident.value"
      :org="org"
      :incident="panel.incident.value"
      :return-focus-to="panel.invoker"
      @close="panel.close"
      @open-full="openIncident(panel.incident.value, $event ?? 'incidentAnalysis')"
    />
    <IncidentResolveDialog
      :open="!!actions.resolving.value"
      :suggested-cause="suggestedResolveCause(actions.resolving.value?.rca)"
      :submitting="actions.submitting.value"
      @update:open="(open) => !open && actions.cancelResolve()"
      @resolve="actions.submitResolve"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import IncidentAiAnalysisCell from "@/components/alerts/IncidentAiAnalysisCell.vue";
import { suggestedResolveCause } from "@/components/alerts/incidentDetail/header/incidentHeader";
import IncidentResolveDialog from "@/components/alerts/incidentDetail/header/IncidentResolveDialog.vue";
import { orgPeople } from "@/components/alerts/incidentDetail/header/ownerPeople";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { useAutoResolveAccess } from "@/composables/useAutoResolveAccess";
import useBreakpoint from "@/composables/useBreakpoint";
import { useNoisyAlerts } from "@/composables/useNoisyAlerts";
import { useNow } from "@/composables/useNow";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import type { OTableSortParams } from "@/lib/core/Table/OTable.types";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import type { Incident } from "@/services/incidents";
import { orgUsersQuery } from "@/services/users.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import IncidentCalibrationCell from "./incidentList/IncidentCalibrationCell.vue";
import IncidentDimensionsCell from "./incidentList/IncidentDimensionsCell.vue";
import IncidentFiringsCell from "./incidentList/IncidentFiringsCell.vue";
import IncidentListFilterBar from "./incidentList/IncidentListFilterBar.vue";
import IncidentListPanel from "./incidentList/IncidentListPanel.vue";
import IncidentListTable from "./incidentList/IncidentListTable.vue";
import IncidentListToolbar from "./incidentList/IncidentListToolbar.vue";
import IncidentRowActions from "./incidentList/IncidentRowActions.vue";
import IncidentSectionTabs from "./incidentList/IncidentSectionTabs.vue";
import IncidentTitleCell from "./incidentList/IncidentTitleCell.vue";
import IncidentTwoLineCell from "./incidentList/IncidentTwoLineCell.vue";
import { emptyListText } from "./incidentList/emptyListText";
import {
  SORT_FIELD_MAP,
  TABLE_ID,
  headerSort,
  incidentColumns,
  severityRail,
  showLockedColumns,
} from "./incidentList/incidentListColumns";
import { RECURRING_DAYS, withListQuery } from "./incidentList/incidentListState";
import {
  lastCauseText,
  noisyAlertOf,
  ownerText,
  reasonText,
  resolvedText,
  type People,
} from "./incidentList/incidentRowText";
import { useIncidentListActions } from "./incidentList/useIncidentListActions";
import { useIncidentListData } from "./incidentList/useIncidentListData";
import { useIncidentListFilters } from "./incidentList/useIncidentListFilters";
import { useIncidentListPanel } from "./incidentList/useIncidentListPanel";
import { useIncidentRowTags } from "./incidentList/useIncidentRowTags";

/** Two lines in the Incident cell; taller rows are measured. */
const ROW_HEIGHT = 64;

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const { isMobile, lgUp } = useBreakpoint();
const now = useNow();
const timezone = useViewerTimezone();

showLockedColumns();
const filters = useIncidentListFilters();
const { org } = filters;
const {
  shown,
  isRecurring,
  unsupported,
  rows,
  total,
  loading,
  fetching,
  lastUpdatedAt,
  forbidden,
  failed,
  error,
  severityCounts,
  sortable,
  labelsCut,
  hasOtherIncidents,
  resetKey,
  refetch,
} = useIncidentListData(filters);
const actions = useIncidentListActions(org);

const root = ref<HTMLElement | null>(null);
const panel = useIncidentListPanel(rows, root);

const noisy = useNoisyAlerts(org);
const calibrationState = computed(() => {
  if (noisy.loading.value) return "loading";
  if (noisy.failed.value) return "failed";
  return noisy.hasRun.value ? "ready" : "no-run";
});

const { shown: autoResolveShown } = useAutoResolveAccess();
const columns = computed(() =>
  incidentColumns(t, {
    view: shown.value.view,
    // The drawer of a narrow screen lies over the table, so nothing has to make room.
    panelOpen: !!panel.incident.value && lgUp.value,
    calibration: noisy.enabled.value && !noisy.refused.value,
    autoResolve: autoResolveShown.value,
  }),
);
const recurringNote = computed(() =>
  noisy.enabled.value && !noisy.refused.value
    ? t("alerts.incidents.v8.list.recurringNoteNoise", { days: RECURRING_DAYS })
    : t("alerts.incidents.v8.list.recurringNote", { days: RECURRING_DAYS }),
);

const { nameOf } = useOrgUserNames();
const people = computed<People>(() => ({ me: store.state.userInfo?.email ?? "", nameOf }));
const users = useQuery(() => ({ ...orgUsersQuery(org.value), enabled: !!org.value }));
const owners = computed(() => orgPeople(users.data.value ?? [], people.value.me));

// Deployment-wide switch; undefined (older server) reads as disabled.
const rcaEnabled = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);

const { statusLabel, mutedTag } = useIncidentRowTags(rows);

/** The list's filters go along, so the way back from the incident has them. */
const incidentRoute = (
  incident: Incident,
  tab?: "incidentAnalysis" | "report",
  autoresolve?: "new",
): RouteLocationRaw => {
  const { tab: _tab, autoresolve: _autoresolve, ...query } = route.query;
  return {
    name: "incidentDetail",
    params: { id: incident.id },
    query: {
      ...withListQuery(query, filters.state.value),
      org_identifier: org.value,
      ...(tab && { tab }),
      ...(autoresolve && { autoresolve }),
    },
  };
};
const openIncident = (
  incident: Incident,
  tab?: "incidentAnalysis" | "report",
  autoresolve?: "new",
) => void router.push(incidentRoute(incident, tab, autoresolve));

const empty = computed(() => emptyListText(t, shown.value, hasOtherIncidents.value));

watch(error, (failure) => {
  if (!failure || forbidden.value) return;
  toast({ variant: "error", message: t("alerts.incidents.errorLoading") });
  console.error("Failed to load incidents:", failure);
});

const refreshIncidents = async () => {
  if ((await refetch()).isError) return;
  toast({
    variant: "success",
    message: t("toastMessages.alerts.incidentsRefreshed"),
    timeout: 1500,
  });
};
useShortcuts([
  {
    id: "alertIncidentsRefresh",
    handler: () => {
      if (!isInputFocused()) void refreshIncidents();
    },
  },
]);
</script>
