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
  <OPageLayout :title="t('iam.roles')" icon="shield" bleed>
    <template #subtitle>
      <OTruncatedText data-test="iam-roles-subtitle" class="leading-normal">{{
        t("iam.rolesPage.subtitle")
      }}</OTruncatedText>
    </template>
    <template #actions>
      <OButton
        v-if="!showLoadError"
        data-test="iam-roles-add-role-btn"
        variant="primary"
        size="sm"
        @click="addRole"
      >
        {{ t("iam.addRole") }}
      </OButton>
    </template>
    <!-- ?member=<email> (from the token popup's "Assign a role" link) drives the Assign column below. -->
    <OBanner
      v-if="assignTarget"
      variant="info"
      icon="shield"
      inline-actions
      dense
      data-test="iam-roles-assign-banner"
      class="mb-3"
    >
      {{ t("iam.rolesPage.assignBannerText", { member: assignTarget }) }}
      <template #actions>
        <OButton
          data-test="iam-roles-assign-banner-dismiss"
          variant="ghost"
          size="sm"
          @click="clearAssignTarget"
        >
          {{ t("iam.rolesPage.assignBannerDone") }}
        </OButton>
      </template>
    </OBanner>
    <div class="min-h-0 w-full flex-1 overflow-hidden">
      <div class="bg-card-glass-bg h-full">
        <RoleTable
          ref="roleTableRef"
          data-test="iam-roles-table-section"
          :data="rows"
          :loading="loading"
          :forbidden="forbidden"
          :load-failed="showLoadError"
          :counts-unavailable="!countsAvailable"
          forbidden-resource="roles"
          :action-loading="bulkDeleteLoading"
          :counts-loading="countsLoading"
          v-model:global-filter="filterQuery"
          v-model:page-size="pageSize"
          v-model:current-page="currentPage"
          v-model:sort-by="sortBy"
          v-model:sort-order="sortOrder"
          :selected-ids="selectedRoleNames"
          :assign-target="assignTarget"
          :assigning-role-name="assigningRoleName"
          :assigned-role-names="assignedRoleNames"
          @update:selected-ids="onSelectionChange"
          @edit="editRole"
          @delete="showConfirmDialog"
          @bulk-delete="openBulkDeleteDialog"
          @create="addRole"
          @retry="retryRoles"
          @assign="assignMemberToRole"
        >
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              shortcut-id="iamRolesRefresh"
              data-test="iam-roles-refresh-btn"
              @click="refreshRoles"
            />
          </template>
        </RoleTable>
      </div>
    </div>
  </OPageLayout>
  <AddRole v-model:open="showAddGroup" :start-from="deepLinkStartFrom" @added:role="onRoleAdded" />
  <ConfirmDialog
    :title="t('iam.appRoles.deleteRole')"
    message-keypath="iam.appRoles.deleteConfirm"
    :message-name="deleteConformDialog.data?.role_name"
    :warning-message="deleteImpactMessage"
    ok-variant="destructive"
    @update:ok="_deleteRole"
    @update:cancel="deleteConformDialog.show = false"
    v-model="deleteConformDialog.show"
  />
  <ConfirmDialog
    :title="t('iam.appRoles.bulkDeleteRoles')"
    :message="t('iam.appRoles.bulkDeleteConfirm', { count: selectedRoleNames.length })"
    ok-variant="destructive"
    :warning-message="bulkDeleteImpactMessage"
    @update:ok="bulkDeleteUserRoles"
    @update:cancel="confirmBulkDelete = false"
    v-model="confirmBulkDelete"
  />
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { useMutation } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query/useOrgId";
import { deleteRoleMutation, bulkDeleteRolesMutation } from "@/services/iam.queries";
import { rolesQuery } from "@/services/iam.queries";
import { allUserRolesQuery } from "@/services/users.queries";
import { serviceAccountsQuery } from "@/services/service_accounts.queries";
import { queryClient } from "@/composables/query/queryClient";
import { computed, onBeforeMount, ref, watch } from "vue";
import AddRole from "./AddRole.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import RoleTable from "./RoleTable.vue";
import { useRoute, useRouter } from "vue-router";
import { getRoleUsers, updateRole } from "@/services/iam";
import users from "@/services/users";
import config from "@/aws-exports";
import { useStore } from "vuex";
import usePermissions from "@/composables/iam/usePermissions";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import { useReo } from "@/services/reodotdev_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState } from "@/utils/featureGate";
import { useListViewState } from "@/composables/useListViewState";

const { t } = useI18nTyped();

const { track } = useReo();

const viewState = useListViewState("iam-roles", {
  filterQuery: "",
  pageSize: 20,
  currentPage: 1,
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
});
const filterQuery = ref(viewState.filterQuery);
const pageSize = ref(viewState.pageSize);
const currentPage = ref(viewState.currentPage);
const sortBy = ref(viewState.sortBy);
const sortOrder = ref(viewState.sortOrder);
const roleTableRef = ref<any>(null);

watch([filterQuery, pageSize, currentPage, sortBy, sortOrder], () => {
  Object.assign(viewState, {
    filterQuery: filterQuery.value,
    pageSize: pageSize.value,
    currentPage: currentPage.value,
    sortBy: sortBy.value,
    sortOrder: sortOrder.value,
  });
});

const showAddGroup = ref(false);

const rows: any = ref([]);

const router = useRouter();
const route = useRoute();

const store = useStore();

// ?member=<email> from the token popup's "Assign a role" link; drives the Assign column in RoleTable.
const assignTarget = computed(() => (route.query.member as string) || "");
const assigningRoleName = ref<string | null>(null);
const assignedRoleNames = ref<string[]>([]);

const loadAssignedRoleNames = async () => {
  if (!assignTarget.value) {
    assignedRoleNames.value = [];
    return;
  }
  try {
    const res = await users.getUserRoles(
      store.state.selectedOrganization.identifier,
      assignTarget.value,
    );
    assignedRoleNames.value = Array.isArray(res.data) ? res.data : [];
  } catch {
    // Silent: worst case a role the member already holds still shows an
    // actionable "Assign" button — a redundant add_users is a harmless no-op.
    assignedRoleNames.value = [];
  }
};

watch(assignTarget, loadAssignedRoleNames, { immediate: true });

// ?startFrom=<preset> from an access lock's "Start a role from …" link opens Add role with it chosen.
const deepLinkStartFrom = ref("");
watch(
  () => route.query.startFrom,
  (startFrom) => {
    if (typeof startFrom !== "string" || !startFrom) return;
    deepLinkStartFrom.value = startFrom;
    showAddGroup.value = true;
    const { startFrom: _startFrom, ...rest } = route.query;
    router.replace({ name: "roles", query: rest });
  },
  { immediate: true },
);
watch(showAddGroup, (open) => {
  if (!open) deepLinkStartFrom.value = "";
});

const clearAssignTarget = () => {
  const { member: _member, ...rest } = route.query;
  router.replace({ name: "roles", query: rest });
};

const assignMemberToRole = async (role: any) => {
  if (!assignTarget.value || assigningRoleName.value) return;
  assigningRoleName.value = role.role_name;
  try {
    await updateRole({
      role_id: role.role_name,
      org_identifier: store.state.selectedOrganization.identifier,
      payload: { add: [], remove: [], add_users: [assignTarget.value], remove_users: [] },
    });
    assignedRoleNames.value = [...assignedRoleNames.value, role.role_name];
    toast({
      message: t("iam.rolesPage.assignSuccess", {
        member: assignTarget.value,
        role: role.role_name,
      }),
      variant: "success",
    });
    loadRoleUserCounts(true).then(applyRoleUserCounts);
  } catch (err: any) {
    if (err?.response?.status != 403) {
      toast({
        message: err?.response?.data?.message || t("iam.rolesPage.assignError"),
        variant: "error",
      });
    }
  } finally {
    assigningRoleName.value = null;
  }
};

const deleteConformDialog = ref({
  show: false,
  data: null as any,
});

const selectedRoleNames = ref<string[]>([]);
const onSelectionChange = (ids: string[]) => {
  selectedRoleNames.value = ids;
};
const confirmBulkDelete = ref(false);
const bulkDeleteLoading = ref(false);

const { rolesState } = usePermissions();

onBeforeMount(() => {
  setupRoles();
});

const updateTable = () => {
  rows.value = rolesState.roles;
};

const addRole = () => {
  track("Button Click", {
    button: "Add Role",
    page: "Roles",
  });
  showAddGroup.value = true;
};

// After a role is created, route straight into EditRole on the Permissions tab
// so the user can start assigning permissions instead of being dropped back on
// the list with an empty, useless role. Any non-"custom" preset is passed
// through so EditRole can seed the starting permissions.
const onRoleAdded = (payload: { role_name: string; startFrom?: string }) => {
  if (!payload?.role_name) {
    setupRoles(true);
    return;
  }

  router.push({
    name: "editRole",
    params: {
      role_name: payload.role_name,
    },
    query: {
      org_identifier: store.state.selectedOrganization.identifier,
      tab: "permissions",
      ...(payload.startFrom && payload.startFrom !== "custom"
        ? { preset: payload.startFrom, created: "1" }
        : {}),
    },
  });
};

const editRole = (role: any, tab?: "users" | "serviceAccounts") => {
  router.push({
    name: "editRole",
    params: {
      role_name: role.role_name,
    },
    query: {
      org_identifier: store.state.selectedOrganization.identifier,
      ...(tab ? { tab } : {}),
    },
  });
};

const orgIdForList = useOrgId();
const rolesList = useQuery(() =>
  Object.assign(rolesQuery(orgIdForList.value), { enabled: !!orgIdForList.value }),
);

// Bound to the query rather than hand-managed: `isPending` is the cold read,
// `isFetching` is any request in flight.
const loading = rolesList.isPending;
// setTimeout(0) runs after TanStack's deferred auto-reset-on-data-change, so the restored page wins.
watch(
  loading,
  (isLoading) => {
    if (isLoading) return;
    setTimeout(() => roleTableRef.value?.restorePage?.(currentPage.value), 0);
  },
  { once: true, immediate: true },
);
// A request in flight while rows stay on screen — the refresh button's spinner.
// `loading` is the skeleton, which only a cold read wants.
const fetching = rolesList.isFetching;
const lastUpdatedAt = rolesList.dataUpdatedAt;
// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = rolesList.error.value;
  return forbiddenState(e) || e?.status === 403;
});
// Without this, a failed read is indistinguishable from "no roles yet" and invites re-creating them.
const showLoadError = computed(
  () => !!rolesList.error.value && !forbidden.value && !rows.value.length,
);

// `GET /roles` returns role NAMES only, so a role row has nothing to show beyond
// its name. The one fact worth surfacing — is anyone actually in this role — comes
// from the batched user→roles map (a single request for the whole org), not from N
// per-role lookups. Enterprise-only endpoint: on the community edition it 403s and
// we simply render no member counts.
const roleUserCounts = ref<Record<string, number> | null>(null);
const roleServiceAccountCounts = ref<Record<string, number> | null>(null);
const countsLoading = ref(false);
// Member counts come from RBAC data that only enterprise and cloud builds serve.
const countsAvailable = config.isEnterprise === "true" || config.isCloud === "true";

// Members of a service-account list we cannot read stay counted as users, so the Users column survives a 403.
const loadServiceAccounts = async (): Promise<any[] | null> => {
  if (!store.state.zoConfig?.service_account_enabled) return null;
  try {
    return (
      (await queryClient.fetchQuery(
        serviceAccountsQuery(store.state.selectedOrganization.identifier, {
          silentForbidden: true,
        }),
      )) ?? []
    );
  } catch {
    return null;
  }
};

const loadRoleUserCounts = async (force = false) => {
  if (!countsAvailable) return;
  countsLoading.value = true;
  try {
    const options = allUserRolesQuery(store.state.selectedOrganization.identifier);
    if (force) {
      await Promise.all(
        [
          options.queryKey,
          serviceAccountsQuery(store.state.selectedOrganization.identifier).queryKey,
        ].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" }),
        ),
      );
    }
    const [res, serviceAccounts] = await Promise.all([
      queryClient.fetchQuery(options),
      loadServiceAccounts(),
    ]);
    const accountByEmail = new Map(
      (serviceAccounts ?? []).map((a: any) => [String(a?.email ?? ""), a]),
    );
    const counts: Record<string, number> = {};
    const saCounts: Record<string, number> = {};
    // Response is a map of member email -> role list; service accounts share it with users.
    Object.entries(res ?? {}).forEach(([email, roles]: [string, any]) => {
      const account = accountByEmail.get(email);
      // System accounts are hidden from the Service Accounts tab, so they stay out of both counts.
      if (account?.is_system === true) return;
      const target = account ? saCounts : counts;
      (Array.isArray(roles) ? roles : []).forEach((role: any) => {
        const key = String(role ?? "").trim();
        if (!key) return;
        target[key] = (target[key] ?? 0) + 1;
      });
    });
    roleUserCounts.value = counts;
    roleServiceAccountCounts.value = serviceAccounts ? saCounts : null;
  } catch {
    // Silent: member counts are context. The list stays fully usable without them.
    roleUserCounts.value = null;
    roleServiceAccountCounts.value = null;
  }
};

// Patch the counts onto rows already on screen. null (not 0) while the map is
// unavailable, so "unknown" and "nobody holds this role" stay distinguishable.
const applyRoleUserCounts = () => {
  countsLoading.value = false;
  const counts = roleUserCounts.value;
  const saCounts = roleServiceAccountCounts.value;
  rolesState.roles = rolesState.roles.map((role: any) => ({
    ...role,
    user_count: counts ? (counts[role.role_name] ?? 0) : null,
    service_account_count: saCounts ? (saCounts[role.role_name] ?? 0) : null,
  }));
  updateTable();
};

// `force` for every reload that follows a write or an explicit refresh —
// an "added" event means the server has something new to show.
// Named handler: binding setupRoles straight to @click puts the MouseEvent
// in `force`.
const refreshRoles = () => setupRoles(true);

// The data watcher loads the member counts once the list recovers.
const retryRoles = () => {
  void rolesList.refetch();
};

const applyRoles = (res: any) => {
  rolesState.roles = res.map((role: string) => ({
    role_name: role,
    user_count: null,
    service_account_count: null,
  }));
  updateTable();
  // Fire-and-forget: the roles list renders immediately and the member counts
  // (a second request) fill in when they land. Awaiting here would hold the
  // whole table hostage to a secondary, enterprise-only endpoint.
  void loadRoleUserCounts().then(applyRoleUserCounts);
};

// The list is the query now: anything that invalidates the scope repaints these
// rows without this component asking.
watch(
  rolesList.data,
  (rows: any) => {
    if (rows) applyRoles(rows);
  },
  { immediate: true },
);
watch(rolesList.error, (err: any) => {
  if (err) console.log(err);
});

// Only an explicit call reads: refresh, post-write reload, search. Mount and
// invalidation-driven repaints come from the query itself.
const setupRoles = async (force = false) => {
  if (!force) return;
  const res = await rolesList.refetch();
  // Stale shared rows may belong to another org; repainting them would hide the load error.
  if (res.isError) return;
  // Members are assigned from the Users page, and an unchanged roles list never re-fires the watcher.
  await loadRoleUserCounts(true);
  applyRoleUserCounts();
};

const orgId = useOrgId();
const deleteRoleOne = useMutation(() => deleteRoleMutation(orgId.value));
const bulkDeleteRolesAll = useMutation(() => bulkDeleteRolesMutation(orgId.value));

const dropRoleDrafts = (roleNames: string[]) =>
  roleNames.forEach((entityId) =>
    deleteEditorDraftsFor({ kind: "iam_role", org: orgId.value, entityId }),
  );

const deleteUserRole = (role: any) => {
  // Was: invalidate, then delete — the refetch raced the write.
  deleteRoleOne
    .mutateAsync(role.role_name)
    .then(() => {
      dropRoleDrafts([role.role_name]);
      toast({
        message: t("iam.appRoles.roleDeletedSuccess"),
        variant: "success",
      });
      setupRoles(true);
    })
    .catch((error: any) => {
      if (error.response.status != 403) {
        toast({
          message: t("iam.appRoles.roleDeleteError"),
          variant: "error",
        });
      }
    });
};

// Blast-radius warning for the single-role delete dialog. We resolve the live
// user count with one getRoleUsers call on delete-click (the list payload has
// no counts), and always warn about bound service accounts via static copy
// since there is no role→service-accounts count endpoint.
const deleteImpactMessage = ref(raw(""));

const showConfirmDialog = async (row: any) => {
  deleteConformDialog.value.show = true;
  deleteConformDialog.value.data = row;
  deleteImpactMessage.value = t("iam.rolesPage.delete.impact", { count: 0 });

  try {
    const res = await getRoleUsers(row.role_name, store.state.selectedOrganization.identifier);
    const userCount = Array.isArray(res.data) ? res.data.length : 0;
    deleteImpactMessage.value = t("iam.rolesPage.delete.impact", {
      count: userCount,
    });
  } catch (err) {
    // If the count lookup fails, keep the generic static warning rather than
    // blocking the delete.
    console.log(err);
  }
};

const _deleteRole = () => {
  deleteUserRole(deleteConformDialog.value.data);
  deleteConformDialog.value.data = null;
};

// Blast-radius warning for the bulk-delete dialog. With exactly one role
// selected we resolve its live user count (one getRoleUsers call), matching the
// per-row delete. For 2+ roles we keep static copy to avoid N requests.
const bulkDeleteImpactMessage = ref(raw(""));

const openBulkDeleteDialog = async () => {
  confirmBulkDelete.value = true;

  if (selectedRoleNames.value.length === 1) {
    bulkDeleteImpactMessage.value = t("iam.rolesPage.delete.impact", {
      count: 0,
    });
    try {
      const res = await getRoleUsers(
        selectedRoleNames.value[0],
        store.state.selectedOrganization.identifier,
      );
      const userCount = Array.isArray(res.data) ? res.data.length : 0;
      bulkDeleteImpactMessage.value = t("iam.rolesPage.delete.impact", {
        count: userCount,
      });
    } catch (err) {
      console.log(err);
    }
  } else {
    bulkDeleteImpactMessage.value = t("iam.rolesPage.bulkDelete.impact");
  }
};

const bulkDeleteUserRoles = async () => {
  const roleNames = selectedRoleNames.value;
  bulkDeleteLoading.value = true;

  try {
    const response = await bulkDeleteRolesAll.mutateAsync(roleNames);

    const { successful = [], unsuccessful = [], err } = response.data || {};

    if (err) {
      throw new Error(err);
    }

    dropRoleDrafts(successful);

    if (successful.length > 0 && unsuccessful.length === 0) {
      toast({
        message: t("iam.appRoles.bulkDeleteSuccess", { count: successful.length }),
        variant: "success",
      });
    } else if (successful.length > 0 && unsuccessful.length > 0) {
      toast({
        message: t("iam.appRoles.bulkDeletePartial", {
          count: successful.length,
          unsuccessful: unsuccessful.length,
        }),
        variant: "warning",
      });
    } else if (unsuccessful.length > 0) {
      toast({
        message: t("iam.appRoles.bulkDeleteFailed", { count: unsuccessful.length }),
        variant: "error",
      });
    }

    await setupRoles(true);
    selectedRoleNames.value = [];
    confirmBulkDelete.value = false;
  } catch (error: any) {
    if (error.response?.status !== 403 && error?.status !== 403) {
      toast({
        message:
          error.response?.data?.message || error?.message || t("iam.appRoles.bulkDeleteRolesError"),
        variant: "error",
      });
    }
    confirmBulkDelete.value = false;
  } finally {
    bulkDeleteLoading.value = false;
  }
};

// ── Keyboard shortcuts ────────────────────────────────────────────────────
useShortcuts([
  {
    id: "iamRolesAdd",
    handler: () => {
      if (!isInputFocused() && !showLoadError.value) addRole();
    },
  },
  {
    id: "iamRolesRefresh",
    handler: () => {
      if (!isInputFocused()) setupRoles(true);
    },
  },
  {
    id: "iamRolesFocusSearch",
    handler: () => {
      focusSearchInput("iam-roles-search-input");
    },
  },
]);
</script>
