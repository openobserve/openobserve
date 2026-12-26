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
  <ODrawer
    data-test="scheduled-dashboards-drawer"
    bleed
    :open="open"
    :width="60"
    :title="t('dashboard.scheduledDashboards')"
    @update:open="emit('update:open', $event)"
  >
    <template #header-right>
      <div class="flex items-center justify-end gap-2">
        <div class="app-tabs-container h-9">
          <AppTabs
            class="tabs-selection-container"
            :tabs="scheduledReportTypeTabs"
            v-model:active-tab="scheduledActiveTab"
          />
        </div>

        <OSearchInput
          data-test="alert-list-search-input"
          v-model="scheduledFilterQuery"
          :placeholder="t('reports.search')"
        />

        <OButton
          variant="primary"
          size="sm"
          data-test="alert-list-add-alert-btn"
          @click="createScheduledReport"
          >{{ t("dashboard.newReport") }}</OButton
        >
      </div>
    </template>

    <div data-test="scheduled-dashboards-container" class="scheduled-dashboards h-full min-h-0">
      <OTable
        ref="oTableRef"
        class="w-full"
        data-test="scheduled-dashboard-table"
        :data="displayReports"
        :columns="columns"
        row-key="id"
        pagination="client"
        :page-size="selectedPerPage"
        :page-size-options="perPageOptionsList"
        :current-page="currentPage"
        :sort-by="sortBy"
        :sort-order="sortOrder"
        @update:page-size="selectedPerPage = $event"
        @update:current-page="currentPage = $event"
        @update:sort-by="sortBy = $event"
        @update:sort-order="sortOrder = $event"
        :show-global-filter="false"
        :default-columns="false"
        show-index
        :loading="loading"
      >
        <template #cell-name="{ row }">
          <span
            role="link"
            tabindex="0"
            class="focus-visible:ring-focus-ring-accent cursor-pointer focus-visible:ring-2 focus-visible:ring-inset"
            @click="openReport(row)"
            @keydown.enter.stop.prevent="openReport(row)"
            >{{ row.name }}</span
          >
        </template>

        <template #cell-tab="{ row }">
          <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut; the report name in this row is a focusable link to the same place -->
          <span class="cursor-pointer" @click="openReport(row)">{{ row.tab }}</span>
        </template>

        <template #cell-time_range="{ row }">
          <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut; the report name in this row is a focusable link to the same place -->
          <span class="cursor-pointer" @click="openReport(row)">{{ row.time_range }}</span>
        </template>

        <template #cell-frequency="{ row }">
          <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut; the report name in this row is a focusable link to the same place -->
          <span class="cursor-pointer" @click="openReport(row)">{{ row.frequency }}</span>
        </template>

        <template #cell-last_run="{ row }">
          <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut; the report name in this row is a focusable link to the same place -->
          <span class="inline-flex cursor-pointer items-center gap-2" @click="openReport(row)">
            <OTag type="reportRunStatus" :value="row.last_run_chip" />
            <OTooltip
              v-if="row.last_run_chip === 'unrecorded'"
              :content="t('reports.history.unrecordedTooltip')"
            />
            <OTimeCell
              v-if="row.last_run_at_raw"
              :value="row.last_run_at_raw"
              unit="us"
              mode="relative"
              :timezone="store.state.timezone"
            />
          </span>
        </template>

        <template #cell-created_at="{ row }">
          <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut; the report name in this row is a focusable link to the same place -->
          <span class="cursor-pointer" @click="openReport(row)">
            <OTimeCell :value="row.created_at_raw" unit="us" :timezone="store.state.timezone" />
          </span>
        </template>

        <template #empty>
          <OEmptyState
            size="hero"
            preset="no-reports"
            :filtered="!!scheduledFilterQuery"
            @action="
              (id) =>
                id === 'clear-filters' ? (scheduledFilterQuery = '') : createScheduledReport()
            "
          />
        </template>
      </OTable>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useRouter } from "vue-router";
import { ScheduledDashboardReport } from "@/ts/interfaces/report";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { convertUnixToDateFormat } from "@/utils/date";
import { useStore } from "vuex";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import AppTabs from "@/components/common/AppTabs.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { isCachedReport, lastRunChip } from "@/utils/reports/reportRun";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import { useListViewState } from "@/composables/useListViewState";

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  reports: {
    type: Array,
    required: true,
  },
  loading: {
    type: Boolean,
    required: true,
  },
  folderId: {
    type: String,
    required: true,
  },
  dashboardId: {
    type: String,
    required: true,
  },
  tabId: {
    type: String,
    required: true,
  },
  tabs: {
    type: Array,
    required: true,
  },
});

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18nTyped();

const router = useRouter();

const savedView = useListViewState("scheduled-dashboards", {
  activeTab: "cached",
  filterQuery: "",
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
  pageSize: 20,
  currentPage: 1,
});
const scheduledFilterQuery = ref(savedView.filterQuery);
const scheduledActiveTab = ref(savedView.activeTab);
const sortBy = ref<string>(savedView.sortBy);
const sortOrder = ref<"asc" | "desc">(savedView.sortOrder);
const currentPage = ref<number>(savedView.currentPage);
const oTableRef = ref<any>(null);
const scheduledReportTypeTabs = reactive([
  { label: t("reports.cached"), value: "cached", icon: "database" },
  { label: t("reports.scheduled"), value: "shared", icon: "schedule" },
]);

const createScheduledReport = () => {
  router.push({
    name: "createReport",
    query: {
      folderId: props.folderId,
      dashboardId: props.dashboardId,
      tabId: props.tabId,
      type: "cached",
    },
  });
};

// Row shape for the list: adds the raw sort keys not on the shared interface.
// "#" is provided by OTable's show-index, so rows built here omit it.
type ScheduledReportRow = Omit<ScheduledDashboardReport, "#" | "last_triggered_at"> & {
  last_run_at_raw: number | null;
  last_run_chip: string;
  created_at_raw: number | null;
};

const scheduledReports = ref<ScheduledReportRow[]>(props.reports as ScheduledReportRow[]);

const formattedReports = ref<ScheduledReportRow[]>([]);

const store = useStore();

watch(
  () => props.reports,
  () => {
    formatReports();
  },
  {
    deep: true,
  },
);

watch(scheduledActiveTab, () => {
  currentPage.value = 1;
  filterReports();
});

//this makes sure that reports are formatted when the component is mounted
//because sometimes watcher might not be triggered if the props are already set
onMounted(() => {
  formatReports();
});

const formatReports = () => {
  scheduledReports.value = props.reports.map((report: any) => ({
    name: report.name,
    tab: getTabName(report.dashboards?.[0]?.tabs?.[0]),
    time_range: getTimeRangeValue(report.dashboards?.[0]?.timerange),
    frequency: getFrequencyValue(report.frequency),
    last_run_at_raw: report.last_run_at || null,
    last_run_chip: lastRunChip(report, isCachedReport(report)),
    created_at_raw: report.created_at || null,
    created_at: convertUnixToDateFormat(report.created_at),
    orgId: report.org_id,
    isCached: isCachedReport(report),
  }));

  filterReports();
};

const getTabName = (tabId: string) => {
  const tab = props.tabs.find((tab: any) => tab.tabId === tabId) as any;
  return tab?.name;
};

const filterReports = () => {
  // filter reports based on the selected tab
  // If reports are cached, show only cached reports
  if (scheduledActiveTab.value === "cached") {
    formattedReports.value = scheduledReports.value.filter((report) => report.isCached);
  } else {
    formattedReports.value = scheduledReports.value.filter((report) => !report.isCached);
  }
};

const columns: OTableColumnDef[] = [
  {
    id: "name",
    header: t("reports.name"),
    accessorKey: "name",
    sortable: true,
    size: COL.name,
    meta: { align: "left", autoWidth: true },
  },
  {
    id: "tab",
    header: t("reports.tab"),
    accessorKey: "tab",
    sortable: true,
    size: COL.streamName,
    meta: { align: "left" },
  },
  {
    id: "time_range",
    header: t("reports.timeRange"),
    accessorKey: "time_range",
    sortable: true,
    size: COL.date,
    meta: { align: "left" },
  },
  {
    id: "frequency",
    header: t("reports.frequency"),
    accessorKey: "frequency",
    sortable: true,
    size: COL.frequency,
    meta: { align: "left" },
  },
  {
    id: "last_run",
    header: t("reports.history.lastRun"),
    accessorKey: "last_run_chip",
    cell: " ",
    sortable: false,
    size: COL.dateAbsolute,
    meta: { align: "left" },
  },
  {
    id: "created_at",
    header: t("reports.createdAt"),
    accessorKey: "created_at",
    sortable: false,
    size: COL.createdAt,
    meta: { align: "left" },
  },
];

const selectedPerPage = ref<number>(savedView.pageSize);

watch(
  [scheduledActiveTab, scheduledFilterQuery, sortBy, sortOrder, selectedPerPage, currentPage],
  () => {
    Object.assign(savedView, {
      activeTab: scheduledActiveTab.value,
      filterQuery: scheduledFilterQuery.value,
      sortBy: sortBy.value,
      sortOrder: sortOrder.value,
      pageSize: selectedPerPage.value,
      currentPage: currentPage.value,
    });
  },
);

// setTimeout(0) runs after TanStack's deferred auto-reset on the first data load, so the restored page wins.
let pageRestored = false;
watch(formattedReports, (rows) => {
  if (pageRestored || !rows.length) return;
  pageRestored = true;
  setTimeout(() => {
    (oTableRef.value as any)?.restorePage?.(currentPage.value);
  }, 0);
});

const perPageOptionsList = [5, 10, 20, 50, 100];

const displayReports = computed(() => {
  let reports = formattedReports.value;
  if (scheduledFilterQuery.value) {
    const query = scheduledFilterQuery.value.toLowerCase();
    reports = reports.filter((row: any) =>
      Object.values(row).some((v) => String(v).toLowerCase().includes(query)),
    );
  }
  return reports;
});

const openReport = (row: any) => {
  router.push({
    name: "createReport",
    query: {
      name: row.name,
      org_identifier: row.orgId,
    },
  });
};

const getFrequencyValue = (frequency: any) => {
  if (frequency.type === "cron") {
    return t("dashboard.scheduledDashboardsPage.cronFrequency", {
      cron: frequency.cron,
    });
  } else {
    switch (frequency.type) {
      case "once":
        return t("dashboard.scheduledDashboardsPage.once");
      case "hours":
        return frequency.interval > 1
          ? t("dashboard.scheduledDashboardsPage.everyHours", {
              interval: frequency.interval,
            })
          : t("dashboard.scheduledDashboardsPage.everyHour");
      case "weeks":
        return frequency.interval > 1
          ? t("dashboard.scheduledDashboardsPage.everyWeeks", {
              interval: frequency.interval,
            })
          : t("dashboard.scheduledDashboardsPage.everyWeek");
      case "months":
        return frequency.interval > 1
          ? t("dashboard.scheduledDashboardsPage.everyMonths", {
              interval: frequency.interval,
            })
          : t("dashboard.scheduledDashboardsPage.everyMonth");
      case "days":
        return frequency.interval > 1
          ? t("dashboard.scheduledDashboardsPage.everyDays", {
              interval: frequency.interval,
            })
          : t("dashboard.scheduledDashboardsPage.everyDay");
      default:
        return "";
    }
  }
};

const getTimeRangeValue = (dateTime: any) => {
  if (dateTime.type === "relative") {
    return t("dashboard.scheduledDashboardsPage.past", { period: dateTime.period });
  } else {
    const startDateTime = convertUnixToDateFormat(dateTime.from);
    const endDateTime = convertUnixToDateFormat(dateTime.to);
    return `${startDateTime} - ${endDateTime}`;
  }
};
</script>

<style scoped>
/* keep(lib-override:o2-table): table header-row background — targets OTable child DOM
   reached via :deep(). */
.scheduled-dashboards :deep(thead tr) {
  background-color: var(--color-table-header-bg);
}
</style>
