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
  <div data-test="iam-roles-selection-section" class="flex h-full flex-col p-0">
    <div
      class="bg-card-glass-bg flex shrink-0 justify-start px-3 py-2 max-md:flex-wrap max-md:gap-y-2"
    >
      <div class="me-3">
        <div data-test="iam-roles-selection-show-toggle" class="flex items-center">
          <span data-test="iam-roles-selection-show-text" style="font-size: var(--text-sm)">
            {{ t("iam.groupRoles.show") }}
          </span>
          <OToggleGroup
            class="ms-1"
            :model-value="usersDisplay"
            @update:model-value="(v) => updateUserTable(v as string)"
          >
            <OToggleGroupItem
              v-for="visual in usersDisplayOptions"
              :key="visual.value"
              :value="visual.value"
              size="sm"
              :data-test="`iam-roles-selection-show-${visual.value}-btn`"
            >
              {{ visual.label }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
      </div>
      <div
        data-test="iam-roles-selection-search-input"
        class="me-3 max-md:me-0 max-md:min-w-32 max-md:flex-1"
      >
        <OSearchInput
          data-test="alert-list-search-input"
          v-model="userSearchKey"
          class="h-9 w-50 max-md:w-full"
          :placeholder="t('iam.groupRoles.searchRoles')"
        />
      </div>
    </div>
    <div data-test="iam-roles-selection-table" class="bg-card-glass-bg min-h-0 flex-1">
      <OTable
        :data="rows"
        :columns="columns"
        row-key="role_name"
        :loading="props.loading || orgListLoading"
        :global-filter="userSearchKey"
        pagination="client"
        :page-size="100"
        sorting="client"
        filter-mode="client"
        :default-columns="false"
        :show-global-filter="false"
        dense
      >
        <template #cell-select="{ row }">
          <OCheckbox
            :data-test="`iam-roles-selection-table-body-row-${row.role_name}-checkbox`"
            :model-value="row.isInGroup"
            class="filter-check-box cursor-pointer"
            @update:model-value="toggleUserSelection(row)"
          />
        </template>
        <template #empty>
          <OEmptyState
            v-if="orgListFailed"
            size="block"
            class="shrink-0"
            preset="load-error"
            data-test="iam-roles-selection-load-error"
            @action="(id) => id === 'retry' && retryOrgRoles()"
          />
          <OEmptyState
            v-else-if="showNoneSelected"
            size="block"
            class="shrink-0"
            preset="no-roles"
            data-test="iam-roles-selection-none-selected"
            :title="t('iam.groupRoles.noneSelectedTitle')"
            :description="t('iam.groupRoles.noneSelectedDescription')"
            :actions="[
              {
                id: 'show-all',
                icon: 'list',
                titleKey: 'iam.groupRoles.showAll',
                descriptionKey: 'iam.groupRoles.showAllDesc',
              },
            ]"
            @action="(id) => id === 'show-all' && updateUserTable('all')"
          />
          <OEmptyState
            v-else
            size="block"
            class="shrink-0"
            preset="no-roles"
            :filtered="!!userSearchKey"
            :hide-action="!userSearchKey"
            @action="(id) => id === 'clear-filters' && (userSearchKey = '')"
          />
        </template>
      </OTable>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useOrgId } from "@/composables/query/useOrgId";
import { useQuery } from "@tanstack/vue-query";
import { rolesQuery } from "@/services/iam.queries";
import { watch, onBeforeMount, computed, nextTick } from "vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import usePermissions from "@/composables/iam/usePermissions";
import { cloneDeep } from "lodash-es";
import type { Ref } from "vue";
import { ref } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { TABLE_CHECKBOX_COL_SIZE, COL } from "@/lib/core/Table/OTable.types";

// show selected users in the table
// Add is_selected to the user object

const props = defineProps({
  groupRoles: {
    type: Array,
    default: () => [],
  },
  activeTab: {
    type: String,
    default: "users",
  },
  addedRoles: {
    type: Set,
    default: () => new Set(),
  },
  removedRoles: {
    type: Set,
    default: () => new Set(),
  },
  loading: {
    type: Boolean,
    default: false,
  },
});

defineEmits(["add", "remove"]);

usePermissions();

const rows: Ref<any[]> = ref([]);

const userSearchKey = ref("");

const usersDisplay = ref("selected");

const { t } = useI18nTyped();

const usersDisplayOptions = [
  {
    label: t("iam.groupRoles.all"),
    value: "all",
  },
  {
    label: t("iam.groupRoles.selected"),
    value: "selected",
  },
];

const hasFetchedOrgUsers = ref(false);

const orgIdForList = useOrgId();
// Gated: the picker is lazy, so nothing is read until it is first opened.
// After that the query is live and an invalidation of the roles scope repaints
// it without this component asking.
const rolesList = useQuery(() =>
  Object.assign(rolesQuery(orgIdForList.value), {
    enabled: hasFetchedOrgUsers.value && !!orgIdForList.value,
  }),
);

const groupUsersMap = ref(new Set());

const columns: OTableColumnDef[] = [
  {
    id: "select",
    header: raw(""),
    accessorKey: "isInGroup",
    cell: (info: any) => info.getValue(),
    size: TABLE_CHECKBOX_COL_SIZE,
    minSize: 32,
    maxSize: 40,
    meta: { align: "center", compactPadding: true },
  },
  {
    id: "role_name",
    header: t("iam.roleName"),
    accessorKey: "role_name",
    sortable: true,
    size: COL.role,
    meta: { align: "left", autoWidth: true },
  },
];

onBeforeMount(async () => {
  groupUsersMap.value = new Set(props.groupRoles);
  await getchOrgUsers();
  updateUserTable(usersDisplay.value);
});

watch(
  () => props.groupRoles,
  async () => {
    hasFetchedOrgUsers.value = false;
    groupUsersMap.value = new Set(props.groupRoles);
    await getchOrgUsers();
    updateUserTable(usersDisplay.value);
  },
  {
    deep: true,
  },
);

const updateUserTable = async (value: string) => {
  usersDisplay.value = value;

  if (!hasFetchedOrgUsers.value && value === "all") {
    await getchOrgUsers();
  }

  if (usersDisplay.value === "all") {
    rows.value = users.value;
  } else {
    rows.value = users.value.filter((user: any) => user.isInGroup);
  }
};

const shapeRoles = (data: any) =>
  cloneDeep(data).map((role: any) => ({
    role_name: role,
    isInGroup: groupUsersMap.value.has(role),
  }));

// The picker is the query, not a copy of it.
const users = computed<any[]>(() => shapeRoles(rolesList.data.value ?? []));

// A failed refetch keeps the error status, so it counts as loading until it settles again.
const orgListLoading = computed(
  () => rolesList.isPending.value || (rolesList.isError.value && rolesList.isFetching.value),
);
const orgListFailed = computed(() => rolesList.isError.value && !rolesList.isFetching.value);

// An org with no roles keeps the org-empty state even under Selected.
const showNoneSelected = computed(
  () => usersDisplay.value === "selected" && !userSearchKey.value && users.value.length > 0,
);

const getchOrgUsers = async () => {
  // Enabling the query is what performs the first read; `suspense()` waits for
  // it to settle without issuing a second request.
  hasFetchedOrgUsers.value = true;
  await nextTick();
  await rolesList.suspense();
  return true;
};

const retryOrgRoles = async () => {
  await rolesList.refetch();
  updateUserTable(usersDisplay.value);
};

const toggleUserSelection = (user: any) => {
  user.isInGroup = !user.isInGroup;

  if (user.isInGroup) {
    // Newly selected
    if (!groupUsersMap.value.has(user.role_name)) {
      // Not originally in group — stage for addition
      props.addedRoles.add(user.role_name);
    } else {
      // Was originally in group — undo pending removal
      props.removedRoles.delete(user.role_name);
    }
  } else {
    // Newly deselected
    if (groupUsersMap.value.has(user.role_name)) {
      // Was originally in group — stage for removal
      props.removedRoles.add(user.role_name);
    } else {
      // Was not originally in group — undo pending addition
      props.addedRoles.delete(user.role_name);
    }
  }
};
</script>
