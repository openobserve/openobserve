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
  <div class="flex h-full flex-col">
    <div
      data-test="iam-service-accounts-selection-filters"
      class="bg-card-glass-bg flex shrink-0 justify-start px-3 py-2 max-md:flex-wrap max-md:gap-y-2"
    >
      <div data-test="iam-service-accounts-selection-show-toggle" class="me-3">
        <div class="flex items-center">
          <span
            data-test="iam-service-accounts-selection-show-text"
            style="font-size: var(--text-sm)"
          >
            {{ t("iam.groupServiceAccounts.show") }}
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
              :data-test="`iam-service-accounts-selection-show-${visual.value}-btn`"
            >
              {{ visual.label }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
      </div>
      <div
        data-test="iam-service-accounts-selection-search-input"
        class="me-3 max-md:me-0 max-md:min-w-32 max-md:flex-1"
      >
        <OSearchInput
          data-test="service-accounts-list-search-input"
          v-model="userSearchKey"
          class="h-9 w-50 max-md:w-full"
          :placeholder="t('iam.groupServiceAccounts.searchServiceAccounts')"
        />
      </div>
    </div>
    <div data-test="iam-service-accounts-selection-table" class="bg-card-glass-bg min-h-0 flex-1">
      <OTable
        :data="rows"
        :columns="columns"
        row-key="email"
        :loading="props.loading || orgListStatus === 'pending'"
        :forbidden="forbidden"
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
            :data-test="`iam-service-accounts-selection-table-body-row-${row.email}-checkbox`"
            :model-value="row.isInGroup"
            class="filter-check-box cursor-pointer"
            @update:model-value="toggleUserSelection(row)"
          />
        </template>
        <template #empty>
          <OEmptyState
            v-if="orgListStatus === 'error'"
            size="block"
            class="shrink-0"
            preset="load-error"
            data-test="iam-service-accounts-selection-load-error"
            @action="(id) => (id === 'retry' ? retryOrgServiceAccounts() : null)"
          />
          <OEmptyState
            v-else-if="showNoneSelected"
            size="block"
            class="shrink-0"
            preset="no-service-accounts"
            data-test="iam-service-accounts-selection-none-selected"
            :title="t('iam.groupServiceAccounts.noneSelectedTitle')"
            :description="t('iam.groupServiceAccounts.noneSelectedDescription')"
            :actions="[
              {
                id: 'show-all',
                icon: 'list',
                titleKey: 'iam.groupServiceAccounts.showAll',
                descriptionKey: 'iam.groupServiceAccounts.showAllDesc',
              },
            ]"
            @action="(id) => (id === 'show-all' ? updateUserTable('all') : null)"
          />
          <OEmptyState
            v-else
            size="block"
            class="shrink-0"
            preset="no-service-accounts"
            :filtered="!!userSearchKey"
            :hide-action="!userSearchKey"
            @action="(id) => (id === 'clear-filters' ? (userSearchKey = '') : null)"
          />
        </template>
      </OTable>
    </div>
  </div>
</template>

<script setup lang="ts">
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import usePermissions from "@/composables/iam/usePermissions";
import { cloneDeep } from "lodash-es";
import { computed, watch, ref, onBeforeMount } from "vue";
import type { Ref } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { TABLE_CHECKBOX_COL_SIZE, COL } from "@/lib/core/Table/OTable.types";

// show selected users in the table
// Add is_selected to the user object

const props = defineProps({
  groupUsers: {
    type: Array,
    default: () => [],
  },
  activeTab: {
    type: String,
    default: "users",
  },
  addedUsers: {
    type: Set,
    default: () => new Set(),
  },
  removedUsers: {
    type: Set,
    default: () => new Set(),
  },
  loading: {
    type: Boolean,
    default: false,
  },
});

const users: Ref<any[]> = ref([]);

const rows: Ref<any[]> = ref([]);

const usersDisplay = ref("selected");

const store = useStore();

const { t } = useI18nTyped();

const usersDisplayOptions = [
  {
    label: t("iam.groupServiceAccounts.all"),
    value: "all",
  },
  {
    label: t("iam.groupServiceAccounts.selected"),
    value: "selected",
  },
];

const userSearchKey = ref("");

const hasFetchedOrgServiceAccounts = ref(false);

// The org-empty copy is a claim about the org, so it waits for a successful read.
const orgListStatus = ref<"pending" | "success" | "error">("pending");

// An org with no service accounts keeps the org-empty state even under Selected.
const showNoneSelected = computed(
  () => usersDisplay.value === "selected" && !userSearchKey.value && users.value.length > 0,
);

// A viewer cannot list service accounts; show the no-access state instead of failing.
const forbidden = ref(false);

const groupUsersMap = ref(new Set());

const { serviceAccountsState } = usePermissions();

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
    id: "email",
    header: t("iam.serviceAccountsName"),
    accessorKey: "email",
    sortable: true,
    size: COL.email,
    meta: { align: "left", autoWidth: true },
  },
];

onBeforeMount(async () => {
  groupUsersMap.value = new Set(props.groupUsers);
  await fetchOrgServiceAccounts();
  updateUserTable(usersDisplay.value);
});

watch(
  () => props.groupUsers,
  async () => {
    hasFetchedOrgServiceAccounts.value = false;
    groupUsersMap.value = new Set(props.groupUsers);

    await fetchOrgServiceAccounts();
    updateUserTable(usersDisplay.value);
  },
  {
    deep: true,
  },
);

const updateUserTable = async (value: string) => {
  usersDisplay.value = value;

  if (!hasFetchedOrgServiceAccounts.value && value === "all") {
    await fetchOrgServiceAccounts();
  }

  if (usersDisplay.value === "all") {
    rows.value = users.value;
  } else {
    rows.value = users.value.filter(isListedAsSelected);
  }
};

// Staged picks count too, so a member list mounted over restored changes shows them ticked.
const isSelected = (email: string) =>
  props.addedUsers.has(email) || (groupUsersMap.value.has(email) && !props.removedUsers.has(email));

// A member staged for removal stays listed under Selected, so a restored removal can be undone.
const isListedAsSelected = (user: { email: string; isInGroup: boolean }) =>
  user.isInGroup || props.removedUsers.has(user.email);

const fetchOrgServiceAccounts = async () => {
  // fetch group users
  hasFetchedOrgServiceAccounts.value = true;
  forbidden.value = false;
  orgListStatus.value = "pending";
  let data: Array<{ email: string; is_system?: boolean }>;
  try {
    data = (await serviceAccountsState.getServiceAccounts(
      store.state.selectedOrganization.identifier,
    )) as typeof data;
  } catch (e: unknown) {
    const status = (e as { response?: { status?: number } } | undefined)?.response?.status;
    if (status !== 403) {
      console.error("Failed to load the organization's service accounts:", e);
      orgListStatus.value = "error";
      return false;
    }
    forbidden.value = true;
    data = [];
  }
  serviceAccountsState.service_accounts_users = cloneDeep(
    data
      .filter((user: any) => user.is_system !== true) // Filter out system accounts
      .map((user: any) => {
        return {
          email: user.email,
          isInGroup: isSelected(user.email),
        };
      }),
  );

  users.value = cloneDeep(serviceAccountsState.service_accounts_users).map(
    (user: any, index: number) => {
      return {
        "#": index + 1,
        email: user.email,
        isInGroup: isSelected(user.email),
      };
    },
  );
  orgListStatus.value = "success";
  return true;
};

const retryOrgServiceAccounts = async () => {
  await fetchOrgServiceAccounts();
  updateUserTable(usersDisplay.value);
};

const toggleUserSelection = (user: any) => {
  user.isInGroup = !user.isInGroup;

  if (user.isInGroup) {
    // Newly selected
    if (!groupUsersMap.value.has(user.email)) {
      // Not originally in group — stage for addition
      props.addedUsers.add(user.email);
    } else {
      // Was originally in group — undo pending removal
      props.removedUsers.delete(user.email);
    }
  } else {
    // Newly deselected
    if (groupUsersMap.value.has(user.email)) {
      // Was originally in group — stage for removal
      props.removedUsers.add(user.email);
    } else {
      // Was not originally in group — undo pending addition
      props.addedUsers.delete(user.email);
    }
  }
};
</script>
