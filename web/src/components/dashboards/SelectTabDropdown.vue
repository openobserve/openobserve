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
  <div class="flex items-end gap-2">
    <!-- select new tab -->
    <OSelect
      v-model="selectedTab"
      :label="t('dashboard.selectTabLabel')"
      :options="tabList"
      data-test="dashboard-dropdown-tab-selection"
      labelKey="label"
      class="flex-1"
    />

    <OButton
      :aria-label="t('dashboard.newTab')"
      data-test="dashboard-tab-new-add"
      variant="outline"
      size="icon-xs-sq"
      class="h-8! w-8!"
      @click="
        () => {
          showAddTabDialog = true;
        }
      "
      icon-left="add"
    >
    </OButton>
  </div>
  <!-- add/edit tab -->
  <AddTab
    v-model:open="showAddTabDialog"
    :edit-mode="false"
    :dashboard-id="dashboardId"
    :folder-id="folderId"
    data-test="dashboard-tab-add-dialog"
    @refresh="updateTabList"
  />
</template>

<script lang="ts">
import { defineComponent, onActivated, ref, watch, onMounted } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import AddTab from "../../components/dashboards/tabs/AddTab.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { getDashboard } from "@/utils/commons";
import { useLoading } from "@/composables/useLoading";
import { onDashboardConflictResolved } from "@/composables/dashboard/useDashboardSaveConflict";

export default defineComponent({
  name: "SelectTabDropdown",
  components: { AddTab, OButton, OSelect },
  emits: ["tab-selected", "tab-list-updated"],
  props: {
    folderId: {
      required: true,
      validator: (value) => {
        return typeof value === "string" || value === null;
      },
    },
    dashboardId: {
      required: true,
      validator: (value) => {
        return typeof value === "string" || value === null;
      },
    },
    /** Selected when the dashboard has it; otherwise the first tab is. */
    preferredTabId: {
      type: String,
      default: null,
    },
  },
  setup(props, { emit }) {
    const store: any = useStore();
    const showAddTabDialog: any = ref(false);
    const tabList: any = ref([]);

    //dropdown selected tab id (primitive string for OSelect)
    const selectedTab = ref<string | null>(null);
    const { t } = useI18nTyped();

    // on add tab, select added tab
    const updateTabList = async (newTab: any) => {
      showAddTabDialog.value = false;
      await getTabList.execute();
      selectedTab.value = newTab.tabId ?? null;
    };

    // get all tabs based on selected dashboardId
    const getTabList = useLoading(async () => {
      if (!props.dashboardId || !props.folderId) return;

      const dashboardData = await getDashboard(store, props.dashboardId, props.folderId);

      tabList.value = dashboardData?.tabs?.map((tab: any) => ({
        label: tab.name,
        value: tab.tabId,
      }));

      const preferred = tabList.value?.find((tab: any) => tab.value === props.preferredTabId);
      selectedTab.value = preferred?.value ?? tabList.value?.[0]?.value ?? null;

      emit("tab-list-updated");
    });

    onMounted(() => {
      getTabList.execute();
    });

    onActivated(() => {
      getTabList.execute();
    });

    const tabListIdle = () =>
      new Promise<void>((resolve) => {
        const stop = watch(getTabList.isLoading, (loading) => {
          if (loading) return;
          stop();
          resolve();
        });
      });

    // Reload drops tabs that only existed in the discarded working copy; keep the pick if it survived.
    onDashboardConflictResolved(async (dashboardId) => {
      if (dashboardId !== props.dashboardId) return;
      const current = selectedTab.value;
      // A fetch already running may have read the dashboard before the reload, and execute() skips while it runs.
      while (getTabList.isLoading.value) await tabListIdle();
      await getTabList.execute();
      if (tabList.value?.some((tab: { value: string }) => tab.value === current))
        selectedTab.value = current;
    });

    // get all tabs based on selected dashboardId
    watch(
      () => [props?.dashboardId],
      () => {
        getTabList.execute();
      },
    );

    watch(
      () => selectedTab.value,
      (tabId) => {
        const tab = tabList.value?.find((t: any) => t.value === tabId);
        // emit {label, value} for backward compatibility with parents
        emit("tab-selected", tab ?? (tabId ? { label: tabId, value: tabId } : null));
      },
    );

    return {
      t,
      store,
      selectedTab,
      updateTabList,
      showAddTabDialog,
      tabList,
      getTabList,
    };
  },
});
</script>
