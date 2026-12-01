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
  <div data-test="incident-list" class="incident-list h-full">
    <OPageLayout
      bleed
      :title="t('alerts.incidents.title')"
      icon="notifications-active"
      :subtitle="t('alerts.incidents.subtitle')"
    >
      <OTable
        ref="qTableRef"
        :data="sortedIncidents"
        :columns="columns"
        :frame="false"
        :loading="loading"
        :forbidden="forbidden"
        row-key="id"
        pagination="client"
        :page-size="pageSize"
        :page-size-options="[20, 50, 100, 250, 500]"
        :current-page="currentPage"
        keep-page-on-data-change
        @update:current-page="onPageChange"
        @update:page-size="pageSize = $event"
        sorting="client"
        :sort-by="sortBy"
        :sort-order="sortOrder"
        @update:sort-by="sortBy = $event"
        @update:sort-order="sortOrder = $event"
        filter-mode="client"
        :default-columns="false"
        show-index
        virtual-scroll
        :overscan="20"
        :show-global-filter="false"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="alerts-incident-list"
        data-test="incident-list-table"
        :get-row-style="incidentRowStyle"
        @row-click="viewIncident($event)"
      >
        <!-- Toolbar: status toggle (All / Active / Resolved) + search — same
             shape as the Alerts page tabs. -->
        <template #toolbar>
          <div class="contents">
            <OToggleGroup
              mobile-dropdown
              :model-value="statusFilter"
              @update:model-value="(v) => filterByStatus(v as string)"
              data-test="incident-status-filter-group"
            >
              <OToggleGroupItem value="active" size="sm" data-test="incident-status-filter-active">
                <template #icon-left><OIcon name="radio-button-unchecked" size="sm" /></template>
                {{ t("alerts.incidents.filterActive") }}
              </OToggleGroupItem>
              <OToggleGroupItem value="open" size="sm" data-test="incident-status-filter-open">
                <template #icon-left><OIcon name="error-outline" size="sm" /></template>
                {{ t("alerts.incidents.statusOpen") }}
              </OToggleGroupItem>
              <OToggleGroupItem
                value="resolved"
                size="sm"
                data-test="incident-status-filter-resolved"
              >
                <template #icon-left><OIcon name="task-alt" size="sm" /></template>
                {{ t("alerts.incidents.statusResolved") }}
              </OToggleGroupItem>
              <OToggleGroupItem value="all" size="sm" data-test="incident-status-filter-all">
                <template #icon-left><OIcon name="format-list-bulleted" size="sm" /></template>
                {{ t("alerts.incidents.filterAll") }}
              </OToggleGroupItem>
            </OToggleGroup>
            <OSearchInput
              v-model="searchQuery"
              class="min-w-0 flex-1 max-md:min-w-40 md:min-w-48"
              :placeholder="t('alerts.incidents.search')"
              data-test="incident-search-input"
              clearable
            />
            <OStatStrip
              :items="severityStats"
              :loading="loading"
              selectable
              :row="false"
              multiple
              :selected-keys="severityFilters"
              default-key="total"
              class="max-md:order-last"
              data-test="incident-list-summary"
              @update:selected-keys="severityFilters = $event as SeverityKey[]"
            />
          </div>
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
        <template #cell-status="{ row }">
          <OTag
            type="incidentStatus"
            :value="row.status"
            :label="raw(getStatusLabel(row.status))"
            size="sm"
            data-test="incident-status-badge"
          />
        </template>
        <template #cell-ai_analysis="{ row }">
          <IncidentAiAnalysisCell
            :incident="row"
            :rca-enabled="rcaEnabled"
            :now="now"
            @open="viewIncident(row, 'incidentAnalysis')"
            @started="loadIncidents(true)"
            @failed="loadIncidents(true)"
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
        <template #cell-title="{ row }">
          <div class="flex min-w-0 items-center gap-1">
            <OTruncatedText class="min-w-0">
              {{ row.title || formatDimensions(row.group_values) }}
            </OTruncatedText>
            <IncidentMutedTag
              v-if="row.muted_by_downtime_id"
              :label="mutedLabel(row.muted_by_downtime_id)"
              :tooltip="mutedTooltip(row.muted_by_downtime_id)"
              :to="mutedRoute(row.muted_by_downtime_id)"
            />
            <LinkedRecordTag v-if="row.linked_ids?.length" kind="case" :ids="row.linked_ids" />
          </div>
        </template>
        <template #cell-dimensions="{ row }">
          <div
            v-if="getSortedDimensions(row.group_values).length"
            class="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden"
          >
            <template v-for="dim in displayDimensions(row.group_values).slice(0, 2)" :key="dim.key">
              <span
                v-if="dim.key === 'service'"
                class="min-w-0"
                data-test="incident-list-service-chip"
                ><ServiceNameLabel
                  layout="chip"
                  :service-key="row.group_values?.[dim.key] ?? ''"
                  :display-name="row.group_values_display?.service"
              /></span>
              <ODimensionChip
                v-else
                :dim-key="dim.key"
                :key-label="dim.label"
                :value="dim.value"
                :tooltip="!dim.label"
                class="min-w-0"
              />
            </template>
            <OTag
              v-if="getSortedDimensions(row.group_values).length > 2"
              type="countChip"
              value="neutral"
              class="shrink-0"
              data-test="incident-dimensions-more"
            >
              {{
                t("alerts.incidents.moreDimensions", {
                  count: getSortedDimensions(row.group_values).length - 2,
                })
              }}
              <OTooltip :max-width="'28rem'">
                <template #content>
                  <div class="space-y-1">
                    <div v-for="dim in displayDimensions(row.group_values).slice(2)" :key="dim.key">
                      <span>{{ dim.label ?? dim.key }}</span
                      >=<span>{{ dim.value }}</span>
                    </div>
                  </div>
                </template>
              </OTooltip>
            </OTag>
          </div>
          <span v-else class="text-text-muted text-xs italic">
            {{ t("alerts.incidents.noDimensionsAvailable") }}
          </span>
        </template>
        <template #cell-alert_count="{ row }">
          <div
            v-if="row.alert_groups?.length"
            class="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden"
          >
            <OTag
              v-for="group in row.alert_groups.slice(0, 2)"
              :key="group.alert_id"
              type="countChip"
              value="neutral"
              class="min-w-0"
              data-test="incident-alert-group-chip"
            >
              <!-- One element, so the tooltip anchors on the whole label, truncated name included. -->
              <span class="flex min-w-0">
                <span class="truncate">{{ group.alert_name }}</span>
                <span class="shrink-0">&nbsp;×{{ group.count }}</span>
              </span>
              <OTooltip
                :content="
                  t(
                    'alerts.incidents.alertGroupTooltip',
                    { name: group.alert_name, count: group.count },
                    group.count,
                  )
                "
              />
            </OTag>
            <OTag
              v-if="row.alert_groups.length > 2"
              type="countChip"
              value="neutral"
              class="shrink-0"
              data-test="incident-alert-group-more"
            >
              {{ t("alerts.incidents.moreAlertGroups", { count: row.alert_groups.length - 2 }) }}
              <OTooltip :max-width="'28rem'">
                <template #content>
                  <div
                    class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1"
                    data-test="incident-alert-group-list"
                  >
                    <template v-for="group in row.alert_groups.slice(2)" :key="group.alert_id">
                      <span class="truncate">{{ group.alert_name }}</span>
                      <span class="text-right tabular-nums">×{{ group.count }}</span>
                    </template>
                  </div>
                </template>
              </OTooltip>
            </OTag>
          </div>
          <OTag v-else type="countChip" value="neutral">{{ row.alert_count }}</OTag>
        </template>
        <template #cell-last_alert_at="{ row }">
          <OTimeCell
            :value="row.last_alert_at"
            unit="us"
            mode="relative"
            :timezone="store.state.timezone"
            :empty-label="raw('—')"
          />
        </template>
        <template #cell-actions="{ row }">
          <div class="flex items-center justify-end">
            <OButton
              v-if="row.status === 'open'"
              variant="ghost-warning"
              size="icon-xs-sq"
              :aria-label="t('alerts.incidents.acknowledgeAriaLabel')"
              class="max-md:hidden"
              @click.stop="acknowledgeIncident(row)"
              data-test="incident-ack-btn"
              ><OIcon name="how-to-reg" size="sm" aria-hidden="true" /><OTooltip
                :content="t('alerts.incidents.acknowledge')"
            /></OButton>
            <span
              v-else
              class="invisible inline-flex size-7 shrink-0 items-center justify-center max-md:hidden"
              aria-hidden="true"
              data-test="incident-ack-slot"
              ><OIcon name="how-to-reg" size="sm"
            /></span>
            <OButton
              v-if="row.status !== 'resolved'"
              variant="ghost-primary"
              size="icon-xs-sq"
              class="max-md:hidden"
              :aria-label="t('alerts.incidents.resolve')"
              @click.stop="resolveIncident(row)"
              data-test="incident-resolve-btn"
              ><OIcon name="task-alt" size="sm" aria-hidden="true" /><OTooltip
                :content="t('alerts.incidents.resolve')"
            /></OButton>
            <OButton
              v-if="row.status === 'resolved'"
              variant="ghost-warning"
              size="icon-xs-sq"
              class="max-md:hidden"
              :aria-label="t('alerts.incidents.reopen')"
              @click.stop="reopenIncident(row)"
              data-test="incident-reopen-btn"
              ><OIcon name="restart-alt" size="sm" aria-hidden="true" /><OTooltip
                :content="t('alerts.incidents.reopen')"
            /></OButton>
            <OButton
              v-if="autoResolveShown"
              variant="ghost"
              size="icon-xs-sq"
              :aria-label="t('autoresolve.incident.triage')"
              class="max-md:hidden"
              @click.stop="viewIncident(row, 'incidentAnalysis', 'new')"
              data-test="incident-autoresolve-triage-btn"
              ><OIcon name="build" size="sm" aria-hidden="true" /><OTooltip
                :content="t('autoresolve.incident.triage')"
            /></OButton>
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  icon-left="more-vert"
                  :title="t('dashboard.moreActions')"
                  :aria-label="t('dashboard.moreActions')"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="md:hidden"
                  data-test="incident-row-more-actions"
                  @click.stop
                />
              </template>
              <ODropdownItem
                v-if="row.status === 'open'"
                icon-left="how-to-reg"
                class="md:hidden"
                data-test="incident-ack-btn-menu"
                @select="acknowledgeIncident(row)"
              >
                <span>{{ t("alerts.incidents.acknowledge") }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-if="row.status !== 'resolved'"
                icon-left="task-alt"
                class="md:hidden"
                data-test="incident-resolve-btn-menu"
                @select="resolveIncident(row)"
              >
                <span>{{ t("alerts.incidents.resolve") }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-if="row.status === 'resolved'"
                icon-left="restart-alt"
                class="md:hidden"
                data-test="incident-reopen-btn-menu"
                @select="reopenIncident(row)"
              >
                <span>{{ t("alerts.incidents.reopen") }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-if="autoResolveShown"
                icon-left="build"
                class="md:hidden"
                data-test="incident-autoresolve-triage-btn-menu"
                @select="viewIncident(row, 'incidentAnalysis', 'new')"
              >
                <span>{{ t("autoresolve.incident.triage") }}</span>
              </ODropdownItem>
            </ODropdown>
          </div>
        </template>

        <!-- Empty state -->
        <template #empty>
          <div v-if="!loading" class="flex h-full w-full items-center justify-center">
            <OEmptyState
              size="hero"
              preset="no-incidents"
              :filtered="userFiltered"
              :description="noActiveText"
              :action-label="activeOnlyEmpty ? t('alerts.incidents.viewAllIncidents') : undefined"
              :hide-action="!userFiltered && !activeOnlyEmpty"
              @action="onEmptyAction"
            />
          </div>
        </template>
        <template v-if="truncatedTotal !== null" #footer-note>
          <span class="text-text-secondary text-xs" data-test="incident-list-latest-shown">{{
            t("alerts.incidents.latestShown", {
              count: allIncidents.length.toLocaleString(),
              total: truncatedTotal.toLocaleString(),
            })
          }}</span>
        </template>
      </OTable>
    </OPageLayout>
  </div>
</template>

<script lang="ts">
import { useDowntimeLookup } from "@/composables/downtimes/useDowntimeLookup";
import { useOrgId } from "@/composables/query/useOrgId";
import { useAutoResolveAccess } from "@/composables/useAutoResolveAccess";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { incidentsQuery, updateIncidentStatusMutation } from "@/services/incidents.queries";
import { incidentRefusalToast, incidentStatusToast } from "@/utils/alerts/ackState";
import type { AckAlertResponse, UnackAlertResponse } from "@/ts/interfaces/alert";
import {
  defineComponent,
  ref,
  shallowRef,
  computed,
  onMounted,
  onUnmounted,
  watch,
  nextTick,
} from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter, useRoute } from "vue-router";
import { formatToReadable } from "@/utils/date";
import { type Incident } from "@/services/incidents";
import IncidentAiAnalysisCell from "@/components/alerts/IncidentAiAnalysisCell.vue";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import { useListViewState } from "@/composables/useListViewState";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { formatCount } from "@/utils/formatters";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState } from "@/utils/featureGate";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import IncidentMutedTag from "@/components/alerts/downtimes/IncidentMutedTag.vue";
import LinkedRecordTag from "@/components/shared/LinkedRecordTag.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import { chipDimensionKeys, dimensionDisplay } from "@/utils/incidents/findingDimensions";
import ServiceNameLabel from "@/components/shared/ServiceNameLabel.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import { matchesAnyKey, readFilterKeys } from "@/utils/filterKeys";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { COL } from "@/lib/core/Table/OTable.types";
import { useConfirmDialog } from "@/composables/useConfirmDialog";

/** Re-fetch period while a live RCA run is on the current page. */
const RCA_LIVE_POLL_MS = 30_000;
/** Background re-fetch otherwise, so a new incident appears without a click. */
const LIST_POLL_MS = 60_000;
const SEVERITY_KEYS = ["P1", "P2", "P3", "P4"] as const;
const STATUS_RANK: Record<string, number> = { open: 0, acknowledged: 1, resolved: 2 };
const STATUS_RANK_UNKNOWN = 3;
const statusRank = (row: Incident) => STATUS_RANK[row.status] ?? STATUS_RANK_UNKNOWN;
const SORT_KEYS: Record<string, (row: Incident) => number | string> = {
  last_alert_at: (row) => row.last_alert_at,
  severity: (row) => row.severity,
  status: statusRank,
};
type SeverityKey = (typeof SEVERITY_KEYS)[number];
const isSeverityKey = (key: string): key is SeverityKey =>
  (SEVERITY_KEYS as readonly string[]).includes(key);

export default defineComponent({
  name: "IncidentList",
  components: {
    IncidentMutedTag,
    LinkedRecordTag,
    OPageLayout,
    OEmptyState,
    OButton,
    ORefreshButton,
    OSearchInput,
    OTooltip,
    OTruncatedText,
    OIcon,
    OTable,
    OTag,
    ODimensionChip,
    ServiceNameLabel,
    OTimeCell,
    OStatStrip,
    OToggleGroup,
    OToggleGroupItem,
    ODropdown,
    ODropdownItem,
    IncidentAiAnalysisCell,
  },
  setup() {
    const { t } = useI18nTyped();
    const store = useStore();
    const router = useRouter();
    const route = useRoute();
    const { confirm } = useConfirmDialog();

    const qTableRef: any = ref(null);
    const orgIdForList = useOrgId();
    // Set from `liveRowOnPage` below; the query getter reads it, so a change
    // re-applies the options and TanStack restarts or stops its interval timer.
    const pollLiveRows = ref(false);
    const incidentsList = useQuery(() =>
      Object.assign(incidentsQuery(orgIdForList.value, undefined as unknown as string, 1000, 0), {
        enabled: !!orgIdForList.value,
        refetchInterval: pollLiveRows.value ? RCA_LIVE_POLL_MS : LIST_POLL_MS,
      }),
    );

    // `isPending` also starts true on a cold read, so the page-restore watch below still sees a real true→false transition.
    const loading = incidentsList.isPending;
    // Request in flight with rows still on screen — the refresh button's
    // spinner. `loading` is the skeleton, for a cold read only.
    const fetching = incidentsList.isFetching;
    // Epoch ms of the last successful read — drives the button's "1m ago" label.
    const lastUpdatedAt = incidentsList.dataUpdatedAt;
    // A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
    const forbidden = computed(() => {
      const e: any = incidentsList.error.value;
      return forbiddenState(e) || e?.status === 403;
    });
    // The first real load lands after mount: land on the saved page, or page 1 when it no longer exists. setTimeout(0) runs after the table has taken the new rows.
    watch(
      loading,
      (isLoading) => {
        if (isLoading) return;
        setTimeout(() => {
          qTableRef.value?.restorePage?.(currentPage.value);
        }, 0);
      },
      { once: true },
    );
    // The incident dataset is read-only display data replaced wholesale on every
    // reload, so hold it in a shallowRef (and freeze each row on load — see
    // loadIncidents). Vue then never deep-proxies the hundreds of objects, which
    // keeps the filter computeds and the table's row-model rebuild off the
    // reactivity hot path — the difference is very visible at a few hundred rows.
    const allIncidents = shallowRef<Incident[]>([]);
    // The downtimes list is read only to name a muted row's downtime.
    const {
      nameOf,
      notLoaded,
      detailRoute: mutedRoute,
    } = useDowntimeLookup(() =>
      allIncidents.value.some((incident) => !!incident.muted_by_downtime_id),
    );
    // A downtime past the lookup's one page says so, with its id kept for the tooltip.
    const mutedLabel = (id: string) =>
      t("alerts.downtimes.incident.mutedBy", {
        name: notLoaded(id) ? t("alerts.downtimes.incident.notLoaded") : nameOf(id),
      });
    const mutedTooltip = (id: string) =>
      notLoaded(id)
        ? t("alerts.downtimes.incident.notLoadedTooltip", { id })
        : t("alerts.downtimes.incident.mutedBy", { name: nameOf(id) });
    const searchQuery = ref("");
    // Active covers open and acknowledged; Open is open only, matching the Overview count.
    const validStatuses = ["all", "active", "open", "resolved"];
    // Default to "active"; a valid ?status= query wins over the saved state.
    const urlStatus = validStatuses.includes(route.query.status as string)
      ? (route.query.status as string)
      : null;
    if (route.query.status !== undefined) {
      const { status: _status, ...rest } = route.query;
      router.replace({ query: rest });
    }
    const statusFilter = ref(urlStatus ?? "active");
    const isRestoringState = ref(false);
    const viewState = useListViewState("incidents", {
      severityFilter: [] as SeverityKey[],
      pageSize: 20,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
    });
    const pageSize = ref(viewState.pageSize);
    const sortBy = ref(viewState.sortBy);
    const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
    // Restored from the Vuex incidents store (same mechanism as searchQuery/statusFilter) so returning from a detail view lands back on the same page.
    const currentPage = ref(1);
    const onPageChange = (page: number) => {
      currentPage.value = page;
      savePageState();
    };
    // Severity facet, independent of status; an empty list is every severity.
    // A status link lands on every severity of that status, so the saved facet is dropped.
    const severityFilters = ref<SeverityKey[]>(
      urlStatus ? [] : readFilterKeys(viewState.severityFilter, isSeverityKey),
    );
    watch([severityFilters, pageSize, sortBy, sortOrder], () => {
      Object.assign(viewState, {
        severityFilter: severityFilters.value,
        pageSize: pageSize.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
      });
    });
    // The table keeps its page when the rows change (a poll refetch), so
    // a new filter, sort or page size starts over on page 1 here.
    const resetPage = () => {
      currentPage.value = 1;
      qTableRef.value?.restorePage?.(1);
      savePageState();
    };
    watch([searchQuery, statusFilter, severityFilters, pageSize, sortBy, sortOrder], () => {
      if (!isRestoringState.value) resetPage();
    });

    const baseColumns: OTableColumnDef[] = [
      {
        id: "title",
        header: t("alerts.incidents.title_field"),
        accessorKey: "title",
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 160,
        meta: { align: "left", flex: true },
      },
      {
        id: "severity",
        header: t("alerts.incidents.severity"),
        accessorKey: "severity",
        sortable: true,
        resizable: true,
        hideable: true,
        size: 100,
        meta: { align: "left" },
      },
      {
        id: "status",
        header: t("alerts.incidents.status"),
        accessorKey: "status",
        // Workflow order, not alphabetical: open, then acknowledged, then resolved.
        accessorFn: statusRank,
        sortable: true,
        resizable: true,
        hideable: true,
        size: 120,
        meta: { align: "left" },
      },
      {
        id: "ai_analysis",
        header: t("alerts.incidents.aiAnalysis.column"),
        resizable: true,
        hideable: true,
        // The cell holds state, detail and the follow door on one line.
        size: 320,
        meta: { align: "left" },
      },
      {
        id: "dimensions",
        header: t("alerts.incidents.stableDimensions"),
        accessorKey: "group_values",
        resizable: true,
        hideable: true,
        size: 340,
        meta: { align: "left" },
      },
      {
        id: "alert_count",
        header: t("alerts.incidents.alertCount"),
        accessorKey: "alert_count",
        resizable: true,
        hideable: true,
        size: 260,
        meta: { align: "left" },
      },
      {
        id: "last_alert_at",
        header: t("alerts.incidents.lastAlertAt"),
        accessorKey: "last_alert_at",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.dateAbsolute,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("alerts.incidents.actions"),
        isAction: true,
        pinned: "right",
        size: 100,
        meta: { align: "center", actionCount: 2 },
      },
    ];
    const { shown: autoResolveShown } = useAutoResolveAccess();
    // The actions column is sized by its button count, and the triage button adds one.
    const columns = computed<OTableColumnDef[]>(() =>
      autoResolveShown.value
        ? baseColumns.map((col) =>
            col.id === "actions" ? { ...col, meta: { ...col.meta, actionCount: 3 } } : col,
          )
        : baseColumns,
    );

    // Frontend search filter function
    const applyFrontendSearch = (incidentsList: Incident[], query: string) => {
      if (!query || query.trim() === "") {
        return incidentsList;
      }
      const searchLower = query.toLowerCase().trim();
      return incidentsList.filter((incident) => {
        const title = incident.title || formatDimensions(incident.group_values);
        if (title.toLowerCase().includes(searchLower)) return true;
        const statusLabel = getStatusLabel(incident.status).toLowerCase();
        if (
          statusLabel.includes(searchLower) ||
          incident.status.toLowerCase().includes(searchLower)
        )
          return true;
        if (incident.severity.toLowerCase().includes(searchLower)) return true;
        if (incident.alert_groups?.some((g) => g.alert_name.toLowerCase().includes(searchLower)))
          return true;
        if (incident.group_values) {
          const dimensionsStr = Object.entries(incident.group_values)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")
            .toLowerCase();
          if (dimensionsStr.includes(searchLower)) return true;
        }
        return false;
      });
    };

    // Search first (so the summary counts track the current search); the status
    // filter is layered on top for the table rows.
    const searchedIncidents = computed(() =>
      applyFrontendSearch(allIncidents.value, searchQuery.value),
    );
    // Search + status toggle (but NOT severity) — the scope the severity cards
    // count over, so selecting a status updates the severity breakdown to match.
    const statusScopedIncidents = computed(() => {
      const rows = searchedIncidents.value;
      if (statusFilter.value === "active") {
        return rows.filter((i) => i.status === "open" || i.status === "acknowledged");
      }
      if (statusFilter.value === "open") {
        return rows.filter((i) => i.status === "open");
      }
      if (statusFilter.value === "resolved") {
        return rows.filter((i) => i.status === "resolved");
      }
      return rows;
    });
    const visibleIncidents = computed(() => {
      const rows = statusScopedIncidents.value;
      return rows.filter((incident) =>
        matchesAnyKey(
          severityFilters.value,
          incident,
          (row, key) => String(row.severity).toUpperCase() === key,
        ),
      );
    });

    // Rows arrive in OTable's own sort order, so the "#" column counts display order and the
    // live-row check below sees the rows the current page shows.
    const sortedIncidents = computed(() => {
      const key = SORT_KEYS[sortBy.value];
      if (!key) return visibleIncidents.value;
      const dir = sortOrder.value === "desc" ? -1 : 1;
      return [...visibleIncidents.value].sort((a, b) => {
        const x = key(a);
        const y = key(b);
        return x === y ? 0 : dir * (x < y ? -1 : 1);
      });
    });
    const liveRowOnPage = computed(() => {
      const start = (currentPage.value - 1) * pageSize.value;
      return sortedIncidents.value
        .slice(start, start + pageSize.value)
        .some((incident) => isLiveRca(incident.rca));
    });
    watch(
      liveRowOnPage,
      (live) => {
        pollLiveRows.value = live;
      },
      { immediate: true },
    );

    // Deployment-wide switch; undefined (older server) reads as disabled.
    const rcaEnabled = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);
    // Elapsed and "ago" labels in the AI analysis cell are relative to this clock.
    const now = ref(Date.now());
    const nowTimer = setInterval(() => {
      now.value = Date.now();
    }, RCA_LIVE_POLL_MS);
    onUnmounted(() => clearInterval(nowTimer));

    // Severity breakdown for the summary strip (over the status-scoped set, so it
    // tracks the toggle). The four hues (red/orange/amber/blue) match the rail.
    const severityCounts = computed(() => {
      const rows = statusScopedIncidents.value;
      let p1 = 0;
      let p2 = 0;
      let p3 = 0;
      let p4 = 0;
      for (const i of rows) {
        const s = String(i.severity).toUpperCase();
        if (s === "P1") p1 += 1;
        else if (s === "P2") p2 += 1;
        else if (s === "P3") p3 += 1;
        else if (s === "P4") p4 += 1;
      }
      return { p1, p2, p3, p4, total: rows.length };
    });
    // Severity summary strip — mirrors the Alerts state strip: Total + the four
    // severities as filter tiles, keyed by severity ("P1" .. "P4").
    const severityStats = computed<StatItem[]>(() => {
      const c = severityCounts.value;
      const hasData = c.total > 0;
      const v = (n: number): string | number => (hasData ? n : "—");
      const share = hasData ? c.total : undefined;
      return [
        {
          key: "P1",
          label: t("alerts.incidents.severityCritical"),
          value: v(c.p1),
          icon: "error",
          tone: "error",
          max: share,
          dataTest: "incident-severity-p1",
        },
        {
          key: "P2",
          label: t("alerts.incidents.severityHigh"),
          value: v(c.p2),
          icon: "warning",
          tone: "orange",
          max: share,
          dataTest: "incident-severity-p2",
        },
        {
          key: "P3",
          label: t("alerts.incidents.severityMedium"),
          value: v(c.p3),
          icon: "flag",
          tone: "warning",
          max: share,
          dataTest: "incident-severity-p3",
        },
        {
          key: "P4",
          label: t("alerts.incidents.severityLow"),
          value: v(c.p4),
          icon: "info",
          tone: "info",
          max: share,
          dataTest: "incident-severity-p4",
        },
        {
          key: "total",
          label: t("common.all"),
          value: v(c.total),
          icon: "format-list-bulleted",
          tone: "primary",
          dataTest: "incident-severity-total",
        },
      ];
    });

    // Extreme-left rail coloured by severity (P1 red … P4 blue); resolved rows
    // stand out. The rail answers "does this need action, and how urgently?":
    //   resolved → green (done, no action needed) ·
    //   else the severity heat scale (P1 red → P2 orange → P3 amber → P4 blue).
    // Severity is still fully filterable from the top strip.
    const incidentRowStyle = (row: any): Record<string, string> => {
      const s = String(row?.severity || "").toUpperCase();
      const color =
        row?.status === "resolved"
          ? "var(--color-success-500)"
          : s === "P1"
            ? "var(--color-error-500)"
            : s === "P2"
              ? "var(--color-orange-500)"
              : s === "P3"
                ? "var(--color-amber-500)"
                : s === "P4"
                  ? "var(--color-blue-500)"
                  : "var(--color-grey-400)";
      return { boxShadow: `var(--shadow-rail-geom) ${color}` };
    };

    // Freezing and the Vuex dispatch are both idempotent, so this is safe to
    // run twice — the cached rows paint, then the server's.
    const applyIncidents = (data: any) => {
      const items: Incident[] = data?.incidents || [];
      // Frozen objects are never made reactive, so Vue leaves the hundreds of
      // rows raw both here and in the Vuex cache below.
      for (const it of items) Object.freeze(it);
      allIncidents.value = items;
      now.value = Date.now();
      store.dispatch("incidents/setCachedData", items);
    };

    // The list is the query now: anything that invalidates the incidents scope
    // repaints these rows without this component asking.
    watch(
      incidentsList.data,
      (data: any) => {
        if (data) applyIncidents(data);
      },
      { immediate: true },
    );
    watch(incidentsList.error, (error: any) => {
      if (!error || forbidden.value) return;
      toast({ variant: "error", message: t("alerts.incidents.errorLoading") });
      console.error("Failed to load incidents:", error);
    });

    // Only an explicit call reads: refresh, post-write reload, search. Mount and
    // invalidation-driven repaints come from the query itself.
    const loadIncidents = async (force = false) => {
      if (force) await incidentsList.refetch();
    };

    // `tab` selects the incident page's tab (e.g. "incidentAnalysis" from the AI analysis cell);
    // `autoresolve` asks that page for the AutoResolve new-run box.
    const viewIncident = (incident: Incident, tab?: string, autoresolve?: "new") => {
      store.dispatch("incidents/setIncidents", {
        searchQuery: searchQuery.value,
        statusFilter: statusFilter.value,
        pagination: { page: currentPage.value, rowsPerPage: pageSize.value },
        organizationIdentifier: store.state.selectedOrganization.identifier,
      });

      // Spread the existing query so anything already on this route (e.g. page) survives the round trip to the detail view and back.
      router.push({
        name: "incidentDetail",
        params: { id: incident.id },
        query: {
          ...route.query,
          org_identifier: store.state.selectedOrganization.identifier,
          ...(tab ? { tab } : {}),
          ...(autoresolve ? { autoresolve } : {}),
        },
      });
    };

    const savePageState = () => {
      if (isRestoringState.value) return;
      store.dispatch("incidents/setIncidents", {
        searchQuery: searchQuery.value,
        statusFilter: statusFilter.value,
        pagination: { page: currentPage.value, rowsPerPage: pageSize.value },
        organizationIdentifier: store.state.selectedOrganization.identifier,
      });
    };

    const filterByStatus = (value: string) => {
      statusFilter.value = value;
      // Switching the primary status resets the severity facet back to "all".
      severityFilters.value = [];
      store.dispatch("incidents/setStatusFilter", value);
      savePageState();
    };

    // The default "active" view is no filter of the user's, so an org with none reads as none yet.
    const userFiltered = computed(
      () =>
        !!searchQuery.value ||
        severityFilters.value.length > 0 ||
        !["active", "all"].includes(statusFilter.value),
    );

    // An empty default view over an org with incidents means the loaded ones are resolved, not none yet.
    const noActiveText = computed(() => {
      const count = allIncidents.value.length;
      if (userFiltered.value || statusFilter.value !== "active" || !count) return undefined;
      return (incidentsList.data.value?.total ?? 0) > count
        ? t("alerts.incidents.noActiveLoadedDescription", { count: formatCount(count) })
        : t("alerts.incidents.noActiveDescription");
    });
    const activeOnlyEmpty = computed(
      () => !userFiltered.value && statusFilter.value === "active" && allIncidents.value.length > 0,
    );
    // The server caps the read; past it, older incidents are missing from rows and counts.
    const truncatedTotal = computed(() => {
      const data = incidentsList.data.value as { total?: number } | undefined;
      const total = data?.total ?? 0;
      return total > allIncidents.value.length ? total : null;
    });

    const clearFilters = () => {
      searchQuery.value = "";
      severityFilters.value = [];
      filterByStatus("active");
    };
    const onEmptyAction = (id?: string) => {
      if (id === "clear-filters") clearFilters();
      else if (activeOnlyEmpty.value) filterByStatus("all");
    };

    // The mutation drops the alert, incident and on-call reads the one ack wrote.
    const statusWrite = useMutation(() =>
      updateIncidentStatusMutation(store.state.selectedOrganization.identifier),
    );
    const updateStatus = async (
      incident: Incident,
      newStatus: "open" | "acknowledged" | "resolved",
    ) => {
      try {
        const res = await statusWrite.mutateAsync({
          id: incident.id,
          status: newStatus,
          from: incident.status,
        });
        // Only the one ack's routes answer with what they did.
        const { ack } = res as { ack?: AckAlertResponse | UnackAlertResponse };
        toast(
          incidentStatusToast(
            newStatus,
            ack,
            incident.title || incident.id,
            store.state.userInfo?.email,
            t,
          ) ?? { variant: "success", message: t("alerts.incidents.statusUpdated") },
        );
        // Post-write reload: must reach the server.
        loadIncidents(true);
        store.dispatch("incidents/setShouldRefresh", true);
      } catch (error: any) {
        toast(
          incidentRefusalToast(error, newStatus, t) ?? {
            variant: "error",
            message: t("alerts.incidents.statusUpdateFailed"),
          },
        );
        console.error("Failed to update incident status:", error);
      }
    };

    const acknowledgeIncident = async (incident: Incident) => {
      const ok = await confirm({
        title: t("alerts.incidents.acknowledgeConfirmTitle"),
        message: t("alerts.incidents.acknowledgeConfirmMessage"),
        confirmLabel: t("alerts.incidents.acknowledgeConfirmLabel"),
        cancelLabel: t("alerts.incidents.acknowledgeConfirmCancelLabel"),
        persistent: false,
      });
      if (!ok) return;
      updateStatus(incident, "acknowledged");
    };

    const resolveIncident = async (incident: Incident) => {
      const ok = await confirm({
        title: t("alerts.incidents.resolveConfirmTitle"),
        message: t("alerts.incidents.resolveConfirmMessage"),
        confirmLabel: t("alerts.incidents.resolve"),
        cancelLabel: t("common.cancel"),
        persistent: false,
      });
      if (!ok) return;
      updateStatus(incident, "resolved");
    };

    const reopenIncident = async (incident: Incident) => {
      const ok = await confirm({
        title: t("alerts.incidents.reopenConfirmTitle"),
        message: t("alerts.incidents.reopenConfirmMessage"),
        confirmLabel: t("alerts.incidents.reopen"),
        cancelLabel: t("common.cancel"),
        persistent: false,
      });
      if (!ok) return;
      updateStatus(incident, "open");
    };

    const getStatusColorClass = (status: string) => {
      switch (status) {
        case "open":
          return "status-open";
        case "acknowledged":
          return "status-acknowledged";
        case "resolved":
          return "status-resolved";
        default:
          return "status-default";
      }
    };

    const getStatusLabel = (status: string) => {
      switch (status) {
        case "open":
          return t("alerts.incidents.statusOpen");
        case "acknowledged":
          return t("alerts.incidents.statusAcknowledged");
        case "resolved":
          return t("alerts.incidents.statusResolved");
        default:
          return status;
      }
    };

    const formatTimestamp = (timestamp: number) => {
      return formatToReadable(timestamp);
    };

    const formatDimensions = (dimensions: Record<string, string> | undefined) => {
      if (!dimensions || Object.keys(dimensions).length === 0) {
        return t("common.unknown");
      }
      return Object.entries(dimensions)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
    };

    // The dimensions cell reads a row's sorted dimensions several times per render
    // (the shown chips, the "+N more" count, and its tooltip). Sorting is pure and
    // group_values is a stable object per incident, so memoise by object identity
    // to sort each row's dimensions once instead of on every re-render.
    const sortedDimCache = new WeakMap<object, [string, string][]>();
    const getSortedDimensions = (dimensions: Record<string, string> | undefined) => {
      if (!dimensions || typeof dimensions !== "object") return [];
      const cached = sortedDimCache.get(dimensions);
      if (cached) return cached;
      const sorted = chipDimensionKeys(dimensions).map(
        (key) => [key, dimensions[key]] as [string, string],
      );
      sortedDimCache.set(dimensions, sorted);
      return sorted;
    };

    const displayDimensions = (dimensions: Record<string, string> | undefined) =>
      getSortedDimensions(dimensions).map(([key, value]) => {
        const shown = dimensionDisplay(t, dimensions, key, value);
        return { key, label: shown.label ?? undefined, value: shown.value };
      });

    const getDimensionColorClass = (key: string) => {
      const colorMap: Record<string, string> = {
        "k8s-deployment": "badge-blue",
        "k8s-namespace": "badge-orange",
        deployment: "badge-blue",
        namespace: "badge-orange",
        env: "badge-green",
        environment: "badge-green",
        host: "badge-purple",
        hostname: "badge-purple",
        service: "badge-cyan",
        service_name: "badge-cyan",
        region: "badge-pink",
        zone: "badge-pink",
        cluster: "badge-indigo",
        pod: "badge-teal",
        container: "badge-red",
        app: "badge-yellow",
        application: "badge-yellow",
      };
      if (colorMap[key]) return colorMap[key];
      const lowerKey = key.toLowerCase();
      for (const [pattern, className] of Object.entries(colorMap)) {
        if (lowerKey.includes(pattern)) return className;
      }
      const classes = ["badge-gray", "badge-amber", "badge-violet", "badge-rose"];
      let hash = 0;
      for (let i = 0; i < key.length; i++) {
        hash = (hash << 5) - hash + key.charCodeAt(i);
        hash = hash & hash;
      }
      return classes[Math.abs(hash) % classes.length];
    };

    const restoreStateFromStore = (): boolean => {
      const savedState = store.state.incidents.incidents;
      const cachedData = store.state.incidents.cachedData;
      const isInitialized = store.state.incidents.isInitialized;
      const currentOrg = store.state.selectedOrganization.identifier;

      if (
        isInitialized &&
        savedState &&
        savedState.organizationIdentifier &&
        savedState.organizationIdentifier !== currentOrg
      ) {
        store.dispatch("incidents/resetIncidents");
        searchQuery.value = "";
        allIncidents.value = [];
        return false;
      } else if (isInitialized && savedState && savedState.organizationIdentifier === currentOrg) {
        isRestoringState.value = true;
        if (cachedData && cachedData.length > 0) {
          allIncidents.value = cachedData;
        }
        if (savedState.searchQuery !== undefined && !urlStatus) {
          searchQuery.value = savedState.searchQuery;
        }
        if (savedState.statusFilter !== undefined && !urlStatus) {
          statusFilter.value = savedState.statusFilter;
        }
        if (savedState.pagination?.page && !urlStatus) {
          currentPage.value = savedState.pagination.page;
        }
        return true;
      }
      return false;
    };

    onMounted(async () => {
      const hasRestoredState = restoreStateFromStore();
      const shouldRefresh = store.state.incidents?.shouldRefresh || false;

      if (allIncidents.value.length === 0 || shouldRefresh) {
        // Not forced: the drawer's writes drop the cached list, so the observer refetches on its own and forcing here would repeat it.
        await loadIncidents();
        if (shouldRefresh) {
          store.dispatch("incidents/setShouldRefresh", false);
        }
      }

      if (!store.state.incidents.isInitialized) {
        store.dispatch("incidents/setIsInitialized", true);
      }

      if (hasRestoredState) {
        store.dispatch("incidents/setIncidents", {
          searchQuery: searchQuery.value,
          statusFilter: statusFilter.value,
          pagination: { page: currentPage.value, rowsPerPage: pageSize.value },
          organizationIdentifier: store.state.selectedOrganization.identifier,
        });
      }

      await nextTick();
      isRestoringState.value = false;
    });

    // Rows can leave under the current page (a resolve, a refetch); a page past
    // the end falls back to page 1, and the table reports it to `onPageChange`.
    watch(
      () => visibleIncidents.value.length,
      () => qTableRef.value?.restorePage?.(currentPage.value),
      { flush: "post" },
    );

    const refreshIncidents = async () => {
      if ((await incidentsList.refetch()).isError) return;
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
          if (!isInputFocused()) refreshIncidents();
        },
      },
    ]);

    return {
      mutedLabel,
      mutedRoute,
      mutedTooltip,
      raw,
      t,
      loading,
      fetching,
      lastUpdatedAt,
      forbidden,
      allIncidents,
      visibleIncidents,
      sortedIncidents,
      rcaEnabled,
      now,
      severityStats,
      severityFilters,
      incidentRowStyle,
      searchQuery,
      statusFilter,
      filterByStatus,
      clearFilters,
      userFiltered,
      noActiveText,
      activeOnlyEmpty,
      truncatedTotal,
      onEmptyAction,
      columns,
      pageSize,
      sortBy,
      sortOrder,
      currentPage,
      onPageChange,
      loadIncidents,
      refreshIncidents,
      viewIncident,
      autoResolveShown,
      acknowledgeIncident,
      resolveIncident,
      reopenIncident,
      getStatusColorClass,
      getStatusLabel,
      formatTimestamp,
      formatDimensions,
      getSortedDimensions,
      displayDimensions,
      getDimensionColorClass,
      qTableRef,
      store,
    };
  },
});
</script>
