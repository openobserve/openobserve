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

<!-- eslint-disable vue/v-on-event-hyphenation -->
<!-- eslint-disable vue/attribute-hyphenation -->
<template>
  <OPageLayout
    :title="t('iam.basicUsers')"
    :subtitle="
      t('user.subtitle', {
        org:
          store.state.selectedOrganization?.label ||
          store.state.selectedOrganization?.name ||
          store.state.selectedOrganization?.identifier ||
          '',
      })
    "
    icon="person"
    bleed
  >
    <template #actions>
      <OButton
        v-if="config.isCloud === 'true' && canInvite"
        variant="primary"
        size="sm"
        icon-left="person-add"
        data-test="invite-members-btn"
        @click="openInviteDialog()"
      >
        {{ t("user.inviteMembers") }}
      </OButton>
      <OButton
        v-else-if="config.isCloud !== 'true'"
        variant="primary"
        size="sm"
        @click="addRoutePush({})"
        data-test="add-basic-user"
      >
        {{ t("user.add") }}
      </OButton>
    </template>
    <div class="min-h-0 w-full flex-1 overflow-hidden">
      <div class="bg-card-glass-bg h-full">
        <OTable
          :frame="false"
          :data="displayedRows"
          :columns="columns"
          row-key="email"
          :row-actions="rowActions"
          row-actions-more-data-test="user-list-row-more-actions"
          :loading="loading"
          :forbidden="forbidden"
          forbidden-resource="users"
          :selected-ids="selectedUserIds"
          v-model:global-filter="filterQuery"
          :show-global-filter="false"
          pagination="client"
          :page-size="20"
          :page-size-options="[20, 50, 100, 250, 500]"
          sorting="client"
          selection="multiple"
          :is-row-selectable="(row: any) => row.enableDelete"
          filter-mode="client"
          :default-columns="false"
          show-index
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-users-list"
          @update:selected-ids="handleSelectedIdsUpdate"
        >
          <template #toolbar>
            <div class="contents">
              <OSearchInput
                v-model="filterQuery"
                :placeholder="t('user.search')"
                data-test="user-list-search-input"
                class="min-w-0 flex-1 max-md:min-w-40 md:min-w-48"
              />
              <!-- Counts role membership: a role is a category, not a severity, so no status tones. -->
              <OStatStrip
                :items="summaryStats"
                :loading="loading"
                selectable
                :row="false"
                multiple
                :selected-keys="roleFilters"
                default-key="total"
                class="max-md:order-last"
                data-test="user-list-summary"
                @update:selected-keys="roleFilters = $event"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              shortcut-id="iamUsersRefresh"
              data-test="user-list-refresh-btn"
              @click="refreshUsers"
            />
          </template>
          <template #empty>
            <OEmptyState
              v-if="loadFailed && !rows.length"
              size="hero"
              preset="load-error"
              data-test="iam-users-load-error"
              @action="refreshUsers"
            />
            <OEmptyState
              v-else
              size="hero"
              preset="no-users"
              :filtered="!!(filterQuery || roleFilters.length)"
              :hide-action="
                config.isCloud === 'true' && !canInvite && !(filterQuery || roleFilters.length)
              "
              @action="(id) => (id === 'clear-filters' ? clearFilters() : openAddFlow())"
            >
              <template v-if="searchInviteEmail" #actions>
                <EmptyStateActionCard
                  icon="person-add"
                  :label="t('user.inviteSearchedEmail', { email: searchInviteEmail })"
                  :sublabel="t('user.inviteSearchedEmailDesc')"
                  data-test="user-list-invite-searched-email"
                  @click="openInviteDialog(searchInviteEmail)"
                />
                <EmptyStateActionCard
                  icon="filter-list"
                  :label="t('emptyState.filtered.action')"
                  :sublabel="t('emptyState.filtered.actionDesc')"
                  data-test="user-list-clear-filters"
                  @click="clearFilters()"
                />
              </template>
            </OEmptyState>
          </template>

          <!-- Auth type badge (Native / SSO / LDAP) — enterprise/cloud only -->
          <template #cell-auth="{ row }">
            <OTag v-if="row.auth_type" type="authType" :value="row.auth_type" />
            <span v-else class="text-text-body">—</span>
          </template>

          <!-- Roles badges — built-in roles carry the privilege colour from the
               userRole group; a custom role is a category, not a privilege level, so
               it gets one stable neutral chip rather than an untyped tag whose
               colour would be derived from the role's spelling. The invited chip
               rides along here too: pending users are otherwise indistinguishable
               on this path. -->
          <template #cell-roles="{ row }">
            <div class="flex flex-wrap items-center gap-1">
              <OTag
                v-for="(roleName, idx) in row.roles || []"
                :key="`${roleName}-${idx}`"
                :type="isBuiltinRole(roleName) ? 'userRole' : undefined"
                :variant="isBuiltinRole(roleName) ? undefined : 'default-soft'"
                :value="roleName"
              />
              <OTag v-if="row.status === 'pending'" type="userStatus" value="invited" />
            </div>
          </template>

          <!-- Single-role column (open-source). Built-in role gets a typed
               userRole tag; the "(Invited)" suffix becomes a pending tag. -->
          <template #cell-role="{ row }">
            <span class="inline-flex items-center gap-1">
              <OTag
                type="userRole"
                :value="String(row.role || '').replace(/\s*\(Invited\)\s*$/i, '')"
              />
              <OTag v-if="row.status === 'pending'" type="userStatus" value="invited" />
            </span>
          </template>

          <template #selection-actions>
            <OButton
              data-test="users-list-delete-users-btn"
              variant="outline-destructive"
              size="sm"
              icon-left="delete"
              :loading="bulkDeleteLoading"
              @click="openBulkDeleteDialog"
            >
              {{ t("iam.user.delete") }}
            </OButton>
          </template>
        </OTable>
      </div>
    </div>

    <UpdateUserRole
      v-if="config.isCloud == 'false'"
      v-model:open="showUpdateUserDialog"
      v-model="selectedUser"
      @updated="updateMember"
    />

    <AddUser
      :open="showAddUserDialog"
      @update:open="onAddUserOpenChange"
      v-model="selectedUser"
      :isUpdated="isUpdated"
      :userRole="currentUserRole"
      :roles="options"
      :customRoles="customRoles"
      :isCloud="config.isCloud == 'true'"
      @updated="addMember"
    />

    <InviteMembersDialog
      v-if="config.isCloud === 'true'"
      v-model:open="showInviteDialog"
      :initial-email="inviteInitialEmail"
      @invite-sent="handleInviteSent"
    />

    <ODialog
      data-test="user-delete-dialog"
      v-model:open="confirmDelete"
      size="sm"
      :title="t('user.confirmDeleteHead')"
      :secondary-button-label="t('user.cancel')"
      :primary-button-label="t('user.ok')"
      primary-button-variant="destructive"
      @click:secondary="confirmDelete = false"
      @click:primary="deleteUser"
    >
      <i18n-t keypath="user.confirmDeleteMsg" tag="p" data-test="user-delete-dialog-message">
        <template #name
          ><span class="text-text-heading font-semibold break-all">{{
            deleteUserEmail
          }}</span></template
        >
      </i18n-t>
      <OnCallLeaveImpactNote :impact="leaveImpact" />
    </ODialog>

    <ODialog
      data-test="user-block-dialog"
      v-model:open="confirmBlock"
      size="sm"
      :title="t('user.confirmBlockHead')"
      :secondary-button-label="t('user.cancel')"
      :primary-button-label="t('user.block')"
      @click:secondary="confirmBlock = false"
      @click:primary="blockUser"
    >
      <p>{{ t("user.confirmBlockMsg", { email: blockUserEmail }) }}</p>
      <OnCallLeaveImpactNote :impact="leaveImpact" />
    </ODialog>

    <ODialog
      data-test="user-revoke-dialog"
      v-model:open="confirmRevoke"
      size="xs"
      :title="t('user.revokeInvitationTitle')"
      :secondary-button-label="t('user.cancel')"
      :primary-button-label="t('user.ok')"
      primary-button-variant="destructive"
      @click:secondary="confirmRevoke = false"
      @click:primary="revokeInvite"
    >
      <i18n-t keypath="user.revokeInvitationMsg" tag="p" data-test="user-revoke-dialog-message">
        <template #email
          ><span class="text-text-heading font-semibold break-all">{{
            revokeInviteEmail
          }}</span></template
        >
      </i18n-t>
    </ODialog>

    <ODialog
      data-test="user-bulk-delete-dialog"
      v-model:open="confirmBulkDelete"
      size="sm"
      :title="t('user.deleteUsersTitle')"
      :secondary-button-label="t('user.cancel')"
      :primary-button-label="t('user.ok')"
      primary-button-variant="destructive"
      @click:secondary="confirmBulkDelete = false"
      @click:primary="bulkDeleteUsers"
    >
      <p>{{ t("user.deleteUsersMsg", { count: bulkDeleteCount }) }}</p>
      <p v-if="bulkBlockCount > 0" class="mt-2">
        {{ t("user.deleteUsersBlockNote", { count: bulkBlockCount }) }}
      </p>
      <OnCallLeaveImpactNote :impact="leaveImpact" />
    </ODialog>
  </OPageLayout>
</template>

<script lang="ts">
import {
  captureRecentVisitScope,
  recordResourceVisit,
} from "@/components/commandPalette/useRecentlyViewed";
import { orgUsersQuery, assignableRolesQuery, allUserRolesQuery } from "@/services/users.queries";
import { rolesQuery } from "@/services/iam.queries";
import { userKeys } from "@/services/users.querykeys";
import {
  orgDomainsQuery,
  orgSettingsQuery,
  updateOrgSettingsMutation,
} from "@/services/organizations.queries";
import { blockEmailsInConfig } from "@/components/settings/orgDomainRestrictions";
import { queryClient } from "@/composables/query/queryClient";
import { useMutation } from "@tanstack/vue-query";
import { defineComponent, ref, toRef, onActivated, onBeforeMount, watch, computed } from "vue";
import { useListViewState } from "@/composables/useListViewState";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import config from "@/aws-exports";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import usersService from "@/services/users";
import UpdateUserRole from "@/components/iam/users/UpdateRole.vue";
import AddUser from "@/components/iam/users/AddUser.vue";
import organizationsService from "@/services/organizations";
import analytics from "@/services/product_analytics";
import InviteMembersDialog from "@/components/iam/users/InviteMembersDialog.vue";
import OnCallLeaveImpactNote from "@/components/oncall/OnCallLeaveImpactNote.vue";
import oncallService from "@/services/oncall";
import type { OnCallLeaveImpact } from "@/ts/interfaces/oncall";
import { splitInviteEmails } from "@/components/iam/users/MemberInvitation.schema";
import { getImageURL, verifyOrganizationStatus, maskText, validateEmail } from "@/utils/zincutils";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";

// @ts-ignore
import usePermissions from "@/composables/iam/usePermissions";
import { toast } from "@/lib/feedback/Toast/useToast";
import { featureState, forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { COL } from "@/lib/core/Table/OTable.types";
import { matchesAnyKey, toggleFilterKey } from "@/utils/filterKeys";

export default defineComponent({
  name: "UserPageOpenSource",
  components: {
    OPageLayout,
    OTable,
    UpdateUserRole,
    AddUser,
    InviteMembersDialog,
    OButton,
    ORefreshButton,
    OTag,
    OStatStrip,
    ODialog,
    OEmptyState,
    EmptyStateActionCard,
    OSearchInput,
    OnCallLeaveImpactNote,
  },
  emits: ["updated:fields", "deleted:fields", "updated:dates"],
  setup() {
    const store = useStore();
    const router = useRouter();
    const { selectMetaOrg } = useIsMetaOrg();
    const { t } = useI18nTyped();
    const showUpdateUserDialog: any = ref(false);
    const showAddUserDialog: any = ref(false);
    const confirmDelete = ref<boolean>(false);
    const confirmRevoke = ref<boolean>(false);
    const confirmBlock = ref<boolean>(false);
    const blockUserEmail = ref("");
    // What the removal does to on-call teams; null keeps the confirm as it was.
    const leaveImpact = ref<OnCallLeaveImpact | null>(null);
    const verifiedDomains = ref<Set<string>>(new Set());
    const updateSettings = useMutation(() =>
      updateOrgSettingsMutation(store.state.selectedOrganization.identifier),
    );
    const selectedUser: any = ref({});
    const orgData: any = ref(store.state.selectedOrganization);
    const isUpdated: any = ref(false);
    const { usersState } = usePermissions();
    const isEnterprise = ref(false);
    const isCurrentUserInternal = ref(false);
    const filterQuery = toRef(useListViewState("iam-users", { filterQuery: "" }), "filterQuery");

    const toCamelCase = (str: string) => {
      return str.charAt(0).toUpperCase() + str.slice(1);
    };
    const selectedUsers: any = ref([]);
    const confirmBulkDelete = ref(false);
    // Set on open and never cleared, so the closing fade does not show "0 users".
    const bulkDeleteCount = ref(0);
    const bulkDeleteLoading = ref(false);
    const rows = ref<any[]>([]);

    onActivated(() => {
      if (router.currentRoute.value.query.action == "add") {
        if (config.isCloud === "true") openAddFlow();
        else addUser({}, false);
      } else {
        usersState.users.map((member: any) => {
          if (member.email == router.currentRoute.value.query.email) {
            addUser({ row: member }, true);
          }
        });
      }
    });

    onBeforeMount(async () => {
      isEnterprise.value = config.isEnterprise == "true";
      // A failed member load must not skip role loading, or Retry recovers rows with empty role pickers.
      await Promise.all([getOrgMembers().catch(() => {}), getVerifiedDomains()]);
      updateUserActions();
      await getRoles();
      await getCustomRoles();

      // if (config.isCloud == "true") {
      // columns.value.push({
      //   name: "status",
      //   field: "status",
      //   label: t("user.status"),
      //   align: "left",
      // });
      // }

      // if (
      //   (isEnterprise.value && isCurrentUserInternal.value) ||
      //   !isEnterprise.value
      // ) {
      //   columns.value.push({
      //     name: "actions",
      //     field: "actions",
      //     label: t("user.actions"),
      //     align: "left",
      //   });
      // }

      updateUserActions();

      // Handle deep-linked / refreshed URL.
      // Only `action=update&email=…` auto-opens the dialog so a shared edit
      // link still lands directly on the user's edit form. `action=add` is
      // intentionally NOT handled here — the dialog only opens via the
      // "New user" button click; refreshing on an `action=add` URL should
      // leave the user on the list view, not pop a dialog on load.
      const query = router.currentRoute.value.query;
      if (query.action === "update" && query.email) {
        const match = usersState.users.find((m: any) => m.email === query.email);
        if (match) addUser({ row: match }, true);
      }
    });

    const isEnterpriseOrCloud = config.isEnterprise === "true" || config.isCloud === "true";

    const columns = computed<OTableColumnDef[]>(() => {
      const cols: OTableColumnDef[] = [
        {
          id: "email",
          header: t("user.email"),
          accessorKey: "email",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.email,
          minSize: 200,
          meta: {
            align: "left",
            flex: true,
            link: (row: any) => (canEditRow(row) ? () => addRoutePush(row) : undefined),
          },
        },
        {
          id: "first_name",
          header: t("user.firstName"),
          accessorKey: "first_name",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.firstName,
          meta: { align: "left", isName: true },
        },
        {
          id: "last_name",
          header: t("user.lastName"),
          accessorKey: "last_name",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.lastName,
          meta: { align: "left", isName: true },
        },
      ];

      // Auth column — only meaningful in enterprise/cloud where SSO/LDAP is in play
      if (isEnterpriseOrCloud) {
        cols.push({
          id: "auth",
          header: t("user.authType"),
          accessorKey: "auth_type",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.authType,
          meta: { align: "left" },
        });
      }

      // Roles column — array of role chips in enterprise/cloud, single role string otherwise
      cols.push({
        id: isEnterpriseOrCloud ? "roles" : "role",
        header: isEnterpriseOrCloud ? t("user.roles") : t("user.role"),
        accessorKey: isEnterpriseOrCloud ? "roles" : "role",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.role,
        meta: { align: "left" },
      });

      cols.push({
        id: "actions",
        header: t("user.actions"),
        isAction: true,
        pinned: "right",
      });

      return cols;
    });

    const canEditRow = (row: any): boolean => !!row.enableEdit && row.status != "pending";
    const canRemoveRow = (row: any): boolean => !!row.enableDelete && row.status != "pending";
    const rowActions: OTableRowAction[] = [
      {
        id: "edit",
        label: t("user.update"),
        icon: "edit",
        onSelect: (row) => addRoutePush(row),
        visible: canEditRow,
        dataTest: (_row, index) => `edit-basic-user-${index}`,
      },
      {
        id: "signInMethods",
        label: t("settings.signInMethods.tab"),
        icon: "key",
        onSelect: (row) => openSignInMethods(row),
        visible: (row) => row.status != "pending" && canManageSignIn(row),
        dataTest: (row) => `sign-in-methods-${row.email}`,
      },
      {
        id: "block",
        label: t("user.block"),
        icon: "block",
        tone: "destructive",
        shortcut: "delete",
        onSelect: (row) => confirmBlockAction(row),
        visible: (row) => canRemoveRow(row) && !!row.isDomainMapped,
        dataTest: (row) => `block-basic-user-${row.email}`,
      },
      {
        id: "revoke",
        label: t("user.revoke_invite"),
        icon: "cancel",
        tone: "destructive",
        shortcut: "delete",
        onSelect: (row) => confirmRevokeAction(row),
        visible: (row) => row.status == "pending" && !!row.token,
        dataTest: (row) => `revoke-invite-${row.email}`,
      },
      {
        id: "delete",
        label: t("user.delete"),
        icon: "delete",
        onSelect: (row) => confirmDeleteAction(row),
        visible: (row) => canRemoveRow(row) && !row.isDomainMapped,
        dataTest: (row) => `delete-basic-user-${row.email}`,
      },
    ];

    // Built-in role names get the muted (yellow) outline badge; anything else
    // is treated as a custom role and gets the destructive (red) outline badge.
    const BUILTIN_ROLES = new Set([
      "admin",
      "viewer",
      "user",
      "root",
      "member",
      "editor",
      "serviceaccount",
    ]);
    const isBuiltinRole = (r: string) => BUILTIN_ROLES.has(String(r ?? "").toLowerCase());

    // ── Role tiles — the page's primary signal ──────────────────────────────
    // A user can hold SEVERAL roles (built-in + custom), so the strip counts role
    // MEMBERSHIP, not buckets: one Admin+custom user is counted under both tiles.
    // Tiles therefore do not sum to the user total — each is "how many users hold
    // this role", and its bar is that share of all users, which stays meaningful
    // under overlap. Roles come from the data, so custom roles appear as first-class
    // tiles without being enumerated anywhere.
    const PRIVILEGE_RANK: Record<string, number> = {
      root: 5,
      admin: 4,
      editor: 3,
      member: 3,
      user: 2,
      viewer: 2,
      serviceaccount: 1,
    };
    // Roles are unbounded (an org can define dozens), and a strip is a fixed row of
    // tiles — past this many the strip stops being scannable, so the tail collapses
    // into one "Other roles" tile that still filters. Five leaves room for that
    // tile plus Invited and Total without the strip wrapping on a laptop.
    const MAX_ROLE_TILES = 5;

    const userRoles = (row: any): string[] => {
      const roles = Array.isArray(row?.roles) && row.roles.length ? row.roles : [row?.role];
      const seen = new Set<string>();
      // Dedupe per user: a role listed twice must not count twice.
      return roles
        .filter(Boolean)
        .map((r: any) =>
          String(r)
            .replace(/\s*\(Invited\)\s*$/i, "")
            .trim(),
        )
        .filter((r: string) => {
          const key = r.toLowerCase();
          if (!r || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    };
    const hasRole = (row: any, roleKey: string): boolean =>
      userRoles(row).some((r) => r.toLowerCase() === roleKey);
    const isInvited = (row: any): boolean => row?.status === "pending";

    // role key -> { label (original casing), count of users holding it }
    const roleTally = computed(() => {
      const tally = new Map<string, { label: string; count: number }>();
      for (const row of rows.value || []) {
        for (const role of userRoles(row)) {
          const key = role.toLowerCase();
          const entry = tally.get(key);
          if (entry) entry.count += 1;
          else tally.set(key, { label: role, count: 1 });
        }
      }
      return tally;
    });

    // BIGGEST roles first, so the tiles are the org's actual top roles rather than
    // whichever ones happen to outrank the others: a two-user built-in must not
    // take a slot from a role half the org holds. Privilege breaks ties (Admin
    // before Viewer at equal size), then the name for stability.
    const rankedRoles = computed(() => {
      return Array.from(roleTally.value.entries())
        .map(([key, entry]) => ({ key, ...entry, rank: PRIVILEGE_RANK[key] ?? 0 }))
        .sort((a, b) => b.count - a.count || b.rank - a.rank || a.key.localeCompare(b.key));
    });
    const visibleRoles = computed(() => rankedRoles.value.slice(0, MAX_ROLE_TILES));
    const overflowRoles = computed(() => rankedRoles.value.slice(MAX_ROLE_TILES));
    // Unique users holding ANY overflow role — summing the tail would double-count
    // anyone holding two of them.
    const overflowUserCount = computed(() => {
      const keys = new Set(overflowRoles.value.map((r) => r.key));
      if (!keys.size) return 0;
      return searchedRows.value.filter((row: any) =>
        userRoles(row).some((r) => keys.has(r.toLowerCase())),
      ).length;
    });

    // Built-in roles keep the privilege ramp; every custom role reads teal so it is
    // visibly "not a built-in" without each one inventing its own colour.
    const roleTone = (key: string): StatItem["tone"] => {
      if (key === "root" || key === "admin") return "orange";
      if (key === "editor" || key === "member") return "blue";
      if (key === "user" || key === "viewer") return "neutral";
      if (key === "serviceaccount") return "purple";
      return "teal";
    };
    const roleIcon = (key: string): IconName => {
      if (key === "root" || key === "admin") return "admin-panel-settings";
      if (key === "editor" || key === "member") return "edit";
      if (key === "user" || key === "viewer") return "visibility";
      if (key === "serviceaccount") return "key";
      return "manage-accounts";
    };

    // Tile counts follow the search box but not the facet, so a tile keeps its number while selected.
    const searchedRows = computed(() => {
      const all = rows.value || [];
      const query = String(filterQuery.value ?? "").toLowerCase();
      if (!query) return all;
      const keys = columns.value.map((col) => col.accessorKey).filter(Boolean) as string[];
      return all.filter((row: any) =>
        keys.some((key) => {
          const value = row[key];
          return (
            (typeof value === "string" || typeof value === "number") &&
            String(value).toLowerCase().includes(query)
          );
        }),
      );
    });
    const countRole = (roleKey: string): number =>
      searchedRows.value.filter((row: any) => hasRole(row, roleKey)).length;

    const OVERFLOW_KEY = "__other_roles__";
    const INVITED_KEY = "__invited__";
    const roleFilters = ref<string[]>([]);

    const matchesRoleKey = (row: any, key: string, overflow: Set<string>) => {
      if (key === INVITED_KEY) return isInvited(row);
      if (key === OVERFLOW_KEY) return userRoles(row).some((r) => overflow.has(r.toLowerCase()));
      return hasRole(row, key);
    };

    const displayedRows = computed(() => {
      const all = rows.value || [];
      const overflow = new Set(overflowRoles.value.map((r) => r.key));
      return all.filter((row: any) =>
        matchesAnyKey(roleFilters.value, row, (r, key) => matchesRoleKey(r, key, overflow)),
      );
    });

    const onStatSelect = (key: string) => {
      roleFilters.value = toggleFilterKey(roleFilters.value, key, "total");
    };

    const hasInvited = computed(() => (rows.value || []).some((row: any) => isInvited(row)));
    const invitedCount = computed(
      () => searchedRows.value.filter((row: any) => isInvited(row)).length,
    );

    const summaryStats = computed<StatItem[]>(() => {
      const total = searchedRows.value.length;
      const hasData = (rows.value || []).length > 0;
      const v = (n: number): string | number => (hasData ? n : "—");
      const share = total > 0 ? total : undefined;

      const tiles: StatItem[] = visibleRoles.value.map((role) => ({
        key: role.key,
        // The label is the role name itself — data, not a translatable string.
        label: raw(role.label),
        value: v(countRole(role.key)),
        icon: roleIcon(role.key),
        tone: roleTone(role.key),
        max: share,
        dataTest: `user-summary-role-${role.key}`,
      }));

      if (overflowRoles.value.length) {
        tiles.push({
          key: OVERFLOW_KEY,
          label: t("iam.summaryOtherRoles", { count: overflowRoles.value.length }),
          value: v(overflowUserCount.value),
          icon: "more-horiz",
          tone: "teal",
          max: share,
          dataTest: "user-summary-other-roles",
        });
      }

      // Invited is a lifecycle state, not a privilege, so it sits after the roles.
      if (hasInvited.value) {
        tiles.push({
          key: INVITED_KEY,
          label: t("iam.summaryInvited"),
          value: v(invitedCount.value),
          icon: "person-add",
          tone: "purple",
          max: share,
          dataTest: "user-summary-invited",
        });
      }

      tiles.push({
        key: "total",
        label: t("common.all"),
        value: v(total),
        icon: "group-work",
        tone: "primary",
        // Clickable (it clears the facet) but never shows the ring.
        dataTest: "user-summary-total",
      });
      return tiles;
    });

    const userEmail: any = ref("");
    const options = ref<{ label: I18nText; value: string }[]>([]);
    const customRoles = ref<string[]>([]);
    const selectedRole = ref();
    const currentUserRole = ref("");
    const deleteUserEmail = ref("");
    let revokeInviteToken = "";
    const revokeInviteEmail = ref("");

    // Resolves `true` either way, as it always has: callers only await it to
    // sequence the mount, and a missing role list must not block the page.
    const getRoles = () => {
      return queryClient
        .fetchQuery(assignableRolesQuery(store.state.selectedOrganization.identifier))
        .then((data: any) => {
          options.value = data;
          return true;
        })
        .catch(() => true);
    };
    const getCustomRoles = async (options: { silent?: boolean } = {}) => {
      if (
        (config.isEnterprise !== "true" && config.isCloud !== "true") ||
        !store.state.zoConfig.rbac_enabled ||
        featureState(store.state.zoConfig.features, "rbac") !== "enabled"
      )
        return;
      try {
        // Same endpoint as the IAM roles list — one cache entry, not one per page.
        const data = await queryClient.fetchQuery(
          rolesQuery(store.state.selectedOrganization.identifier),
        );
        customRoles.value = Array.isArray(data) ? data : [];
      } catch (err: any) {
        if (!options.silent && err?.response?.status !== 403) {
          toast({
            variant: "error",
            message: err?.response?.data?.message || t("iam.user.failedToLoadCustomRoles"),
          });
        }
      }
    };

    const getInvitedMembers = () => {
      const dismiss = toast({
        variant: "loading",
        message: t("iam.user.pleaseWaitLoadingUsers"),
        timeout: 0,
      });

      return new Promise((resolve, reject) => {
        usersService
          .invitedUsers(store.state.selectedOrganization.identifier)
          .then((res) => {
            if (res.status == 200) {
              dismiss();
              resolve(res.data);
            } else {
              dismiss();
              resolve([]);
            }
          })
          .catch(() => {
            dismiss();
            reject([]);
          });
      });
    };

    const loading = ref(false);
    // A request in flight while rows stay on screen — the refresh button's
    // spinner. `loading` is the skeleton, which only a cold read wants.
    const fetching = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    const forbidden = ref<ForbiddenState>(false);
    const loadFailed = ref(false);
    // The ?email= deep link opens the edit dialog, so it is latched — the
    // cached paint and the fresh one must not open it twice.
    let deepLinkOpened = false;

    const applyUsers = (users: any[]) => {
      currentUserRole.value = "";
      usersState.users = users.map((data: any) => {
        if (store.state.userInfo.email?.toLowerCase() == data.email?.toLowerCase()) {
          currentUserRole.value = data.role?.toLowerCase();
          isCurrentUserInternal.value = !data.is_external;
        }

        if (
          data.email?.toLowerCase() ==
          router.currentRoute.value.query.email?.toString().toLowerCase()
        ) {
          if (!deepLinkOpened) {
            deepLinkOpened = true;
            addUser({ row: data }, true);
          }
        }

        // Normalise roles to an array. Enterprise APIs surface roles in
        // various shapes — pull from every plausible field and dedupe.
        const rolesSet = new Set<string>();
        if (data?.role) rolesSet.add(String(data.role));
        if (Array.isArray(data?.roles)) {
          data.roles.forEach((r: any) => r && rolesSet.add(String(r)));
        }
        if (Array.isArray(data?.custom_roles)) {
          data.custom_roles.forEach((r: any) => r && rolesSet.add(String(r)));
        }
        if (Array.isArray(data?.assigned_roles)) {
          data.assigned_roles.forEach((r: any) => r && rolesSet.add(String(r)));
        }
        const rolesArr: string[] = Array.from(rolesSet).filter(Boolean);

        return {
          email: maskText(data.email),
          rawEmail: data.email,
          first_name: data.first_name,
          last_name: data.last_name,
          // Store the display-cased role (e.g. "Admin", "Admin (Invited)").
          // The role options from getRoles use the lowercase value ("admin"),
          // so this seeded "Admin" doesn't match an option — but OSelect renders
          // the raw value as a fallback, so the field still displays "Admin"
          // correctly. The only cosmetic quirk is that the open dropdown won't
          // highlight the lowercase option as active.
          role:
            data?.status == "pending"
              ? toCamelCase(data.role) + " (Invited)"
              : toCamelCase(data.role),
          roles: rolesArr,
          auth_type: data?.auth_type ? data.auth_type : data?.is_external ? "SSO" : "Native",
          is_external: !!data?.is_external,
          enableEdit:
            store.state.userInfo.email?.toLowerCase() == data.email?.toLowerCase() ? true : false,
          enableChangeRole: false,
          enableDelete: config.isCloud == "true" ? true : false,
          status: data?.status,
          token: data?.token || null,
        };
      });
      // Same table instance on every data pass, so rows swap in place instead of remounting the table.
      rows.value = usersState.users;
    };

    const getOrgMembers = (force = false) => {
      const org = store.state.selectedOrganization.identifier;
      // Stale-while-revalidate: paint the cached members at once. On cloud the
      // invited-members merge only happens on the fresh pass, so the cached
      // paint is org members alone — rows on screen beat an empty table.
      // Not gated on `force`: a manual refresh keeps the rows on screen.
      const cached = queryClient.getQueryData<any[]>(userKeys.users(org));
      const warm = cached !== undefined;
      if (cached) applyUsers([...cached]);

      const dismiss = warm
        ? () => {}
        : toast({
            variant: "loading",
            message: t("iam.user.pleaseWaitLoadingUsers"),
            timeout: 0,
          });

      loading.value = !warm;
      fetching.value = true;
      forbidden.value = false;
      loadFailed.value = false;
      return new Promise((resolve, reject) => {
        (force
          ? queryClient
              // Not `exact`: the roles list hangs off this key as a child, and a role change is exactly what a forced reload is for.
              .invalidateQueries({
                queryKey: orgUsersQuery(org).queryKey,
                refetchType: "none",
              })
              .then(() => queryClient.fetchQuery(orgUsersQuery(org)))
          : queryClient.fetchQuery(orgUsersQuery(org))
        )
          .then(async (orgUsers: any[]) => {
            let users = [...orgUsers];

            if (config.isCloud == "true") {
              const invitedMembers: any = await getInvitedMembers();
              users = [...orgUsers, ...invitedMembers];
            }

            applyUsers(users);
            lastUpdatedAt.value =
              queryClient.getQueryState(orgUsersQuery(org).queryKey)?.dataUpdatedAt ?? Date.now();
            dismiss();

            // Resolve immediately so the caller (onBeforeMount) can run
            // updateUserActions() and surface the row action buttons without
            // waiting on the per-user role fetch below.
            resolve(true);

            // Enterprise/cloud: the org-members API only returns a single
            // `role` per user, so users with multiple role assignments
            // (e.g. Viewer + custom "nmcdev") look incomplete. Fetch the
            // full role list for *all* users in a single batched request —
            // fire-and-forget — and re-render the rows when it resolves,
            // keeping the table responsive instead of blocking the whole UI
            // on the role API.
            if (isEnterpriseOrCloud && store.state.zoConfig.rbac_enabled) {
              const orgId = store.state.selectedOrganization.identifier;
              // Don't await — let the batched role fetch run in the background.
              queryClient
                .fetchQuery(allUserRolesQuery(orgId))
                .then((resp: any) => {
                  // Response is a map of user email -> role list.
                  const roleMap: Record<string, any> = resp || {};
                  // New row objects, so the table re-renders the merged roles without a remount.
                  usersState.users = usersState.users.map((u: any) => {
                    if (u.status === "pending") return u;
                    const fetched: string[] = Array.isArray(roleMap[u.rawEmail])
                      ? roleMap[u.rawEmail].filter(Boolean).map(String)
                      : [];
                    if (!fetched.length) return u;
                    return {
                      ...u,
                      roles: Array.from(new Set<string>([...(u.roles || []), ...fetched])),
                    };
                  });
                  rows.value = usersState.users;
                })
                .catch(() => {
                  // Batched role fetch failures are non-fatal — fall back to
                  // whatever role string came with the org-members rows.
                });
            }
          })
          .catch((err: any) => {
            console.error("Failed to fetch org members:", err);
            dismiss();
            forbidden.value = forbiddenState(err);
            if (!forbidden.value) {
              loadFailed.value = true;
              toast({
                variant: "error",
                message: t("iam.user.failedToLoadUsers", {
                  error: err?.response?.data?.message || err?.message || t("iam.user.unknownError"),
                }),
                timeout: 5000,
              });
            }
            reject(false);
          })
          .finally(() => {
            loading.value = false;
            fetching.value = false;
          });
      });
    };

    // const showAddUserBtn = computed(() => {
    //   if (isEnterprise.value) {
    //     return (
    //       isCurrentUserInternal.value &&
    //       (currentUserRole.value == "admin" || currentUserRole.value == "root")
    //     );
    //   } else {
    //     return (
    //       currentUserRole.value == "admin" || currentUserRole.value == "root"
    //     );
    //   }
    // });

    const updateUserActions = () => {
      usersState.users.forEach((member: any) => {
        member.enableEdit = shouldAllowEdit(member);
        member.enableChangeRole = shouldAllowChangeRole(member);
        member.enableDelete = shouldAllowDelete(member);
        member.isDomainMapped = isDomainMapped(member);
      });
    };

    // Refresh handler for the toolbar refresh button. getOrgMembers() only seeds
    // default action flags on each row — the real per-row permissions are
    // computed by updateUserActions(), so it must run after every reload (this
    // mirrors the onBeforeMount sequence).
    const refreshUsers = async () => {
      try {
        await getOrgMembers(true);
      } finally {
        updateUserActions();
      }
    };

    // const shouldAllowEdit = (user: any) => {
    //   if (isEnterprise.value) {
    //     return (
    //       isCurrentUserInternal.value &&
    //       !user.isExternal &&
    //       (currentUserRole.value == "root" ||
    //         (currentUserRole.value == "admin" && user.role !== "root"))
    //     );
    //   } else {
    //     return (
    //       user.isLoggedinUser ||
    //       currentUserRole.value == "root" ||
    //       (currentUserRole.value == "admin" && user.role !== "root")
    //     );
    //   }
    // };
    const shouldAllowEdit = (user: any) => {
      // Allow editing for root users only if the current user is root
      if (user.role?.toLowerCase() === "root") {
        return store.state.userInfo.email === user.email;
      }
      // Cloud: cannot edit self (same as delete behavior)
      if (config.isCloud == "true") {
        return store.state.userInfo.email.toLowerCase() !== user.email.toLowerCase();
      }
      // Allow editing for all other users
      return true;
    };

    const shouldAllowChangeRole = (user: any) => {
      if (isEnterprise.value) {
        return (
          isCurrentUserInternal.value &&
          !user.isExternal &&
          user.role?.toLowerCase() !== "root" &&
          (currentUserRole.value == "root" || currentUserRole.value == "admin")
        );
      } else {
        return (
          ((currentUserRole.value == "admin" && user.role?.toLowerCase() !== "root") ||
            currentUserRole.value == "root") &&
          !user.isLoggedinUser
        );
      }
    };

    const shouldAllowDelete = (user: any) => {
      if (isEnterprise.value) {
        //for cloud
        //should allow delete for all users when it is root and also when the row user is not root
        //should allow delete for all users when it is admin and also when the row user is not logged in user / not root
        if (config.isCloud == "true") {
          return (
            user.role?.toLowerCase() !== "root" &&
            (currentUserRole.value == "root" || currentUserRole.value == "admin") &&
            store.state.userInfo.email.toLowerCase() !== user.email.toLowerCase()
          );
        }
        return (
          isCurrentUserInternal.value &&
          !user.isExternal &&
          user.role?.toLowerCase() !== "root" &&
          (currentUserRole.value == "root" || currentUserRole.value == "admin") &&
          !user.isLoggedinUser
        );
      } else {
        return (
          (currentUserRole.value == "admin" || currentUserRole.value == "root") &&
          !user.isLoggedinUser &&
          user.role?.toLowerCase() !== "root"
        );
      }
    };

    const updateUser = (props: any) => {
      // The row already stores the canonical role VALUE, so it seeds the role
      // select directly (matches an option, shows its label).
      selectedUser.value = { ...props.row };
      recordResourceVisit(captureRecentVisitScope(), {
        type: "user",
        id: props.row.rawEmail ?? props.row.email,
        name: props.row.first_name || props.row.rawEmail || props.row.email,
        route_ref: { email: props.row.rawEmail ?? props.row.email },
      });
      showUpdateUserDialog.value = true;
    };

    let openAddUserTimer: ReturnType<typeof setTimeout> | undefined;

    const addUser = (props: any, is_updated: boolean) => {
      if (showAddUserDialog.value || showUpdateUserDialog.value) return;
      isUpdated.value = is_updated;
      // A manually opened dialog consumes the ?email= latch so the post-save repaint cannot reopen it.
      deepLinkOpened = true;
      selectedUser.value.organization = store.state.selectedOrganization.identifier;

      if (props.row != undefined) {
        // The row already stores the canonical role VALUE, so AddUser's role
        // select matches an option directly (see updateUser).
        selectedUser.value = { ...props.row };
        recordResourceVisit(captureRecentVisitScope(), {
          type: "user",
          id: props.row.rawEmail ?? props.row.email,
          name: props.row.first_name || props.row.rawEmail || props.row.email,
          route_ref: { email: props.row.rawEmail ?? props.row.email },
        });
        analytics.track("Button Click", {
          button: "Actions",
          user_org: store.state.selectedOrganization.identifier,
          page: "Users",
        });
      } else {
        selectedUser.value = {};
      }
      clearTimeout(openAddUserTimer);
      openAddUserTimer = setTimeout(() => {
        showAddUserDialog.value = true;
      }, 100);
    };

    // `addRoutePush` opens the editor itself, so the URL it writes must not open it a second time.
    let openedEditLink = "";
    const addRoutePush = (row: any) => {
      if (row?.email) {
        openedEditLink = row.email;
        router.push({
          name: "users",
          query: {
            action: "update",
            org_identifier: store.state.selectedOrganization.identifier,
            email: row.email,
          },
        });
        addUser({ row }, true);
      } else {
        addUser({}, false);
        router.push({
          name: "users",
          query: {
            action: "add",
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      }
    };
    watch(
      [() => router.currentRoute.value.query.action, () => router.currentRoute.value.query.email],
      ([action, email]) => {
        if (action !== "update" || typeof email !== "string") {
          openedEditLink = "";
          return;
        }
        if (email === openedEditLink) return;
        const row = usersState.users.find(
          (user: { rawEmail?: string; email: string }) => (user.rawEmail ?? user.email) === email,
        );
        if (!row) return;
        openedEditLink = email;
        addUser({ row }, true);
      },
    );

    const toggleExpand = (row: any) => {
      if (!row.showGroups) {
        row.showGroups = true;
        fetchUserGroups(row.email);
        fetchUserRoles(row.email);
      } else {
        row.showGroups = false;
      }
    };
    const forceCloseRow = (row: any) => {
      if (row.showGroups) {
        row.showGroups = false;
      }
    };
    const fetchUserGroups = (userEmail: any) => {
      const orgId = store.state.selectedOrganization.identifier;
      usersService.getUserGroups(orgId, userEmail).then((response) => {
        // Update the user_groups property in the row object
        const updatedUsers = usersState.users.map((user) => {
          if (user.email === userEmail) {
            return {
              ...user,
              user_groups: response.data.join(", "),
              // user_groups: response.data
            };
          }
          return user;
        });
        usersState.users = updatedUsers;
        rows.value = usersState.users;
      });
    };
    const fetchUserRoles = (userEmail: any) => {
      const orgId = store.state.selectedOrganization.identifier;
      usersService.getUserRoles(orgId, userEmail).then((response) => {
        // Update the user_roles property in the row object
        const updatedUsers = usersState.users.map((user) => {
          if (user.email === userEmail) {
            return {
              ...user,
              user_roles: response.data.join(", "),
              // user_roles: response.data
            };
          }
          return user;
        });
        usersState.users = updatedUsers;
        rows.value = usersState.users;
      });
    };

    const updateMember = async (data: any) => {
      if (data.data != undefined) {
        try {
          await getOrgMembers(true);
        } catch (error) {
          toast({
            message: t("iam.user.failedToRefreshUserList"),
            variant: "error",
          });
        }
        updateUserActions();
        showUpdateUserDialog.value = false;
      }
    };

    const hideForm = () => {
      clearTimeout(openAddUserTimer);
      showAddUserDialog.value = false;
      router.replace({
        name: "users",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    const onAddUserOpenChange = (open: boolean) => {
      if (open) showAddUserDialog.value = true;
      else hideForm();
    };

    const addMember = async (res: any, data: any, operationType: string) => {
      showAddUserDialog.value = false;
      if (res.code == 200) {
        router.push({
          name: "users",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        await getOrgMembers(true);
        updateUserActions();
        if (operationType == "created" && res.existing_sso_account) {
          toast({
            message: t("iam.user.userAddedExistingSso"),
            variant: "warning",
          });
        } else if (operationType == "created" && data?.signs_in_with_sso) {
          toast({
            message: t("iam.user.userAddedSso", {
              name: raw(data.first_name || data.email),
            }),
            variant: "success",
          });
        } else if (operationType == "created") {
          toast({
            message: t("iam.user.userAddedSuccess"),
            variant: "success",
          });
          // if (
          //   store.state.selectedOrganization.identifier == data.organization
          // ) {
          //   const user = {
          //     "#":
          //       usersState.users.length + 1 <= 9
          //         ? `0${usersState.users.length + 1}`
          //         : usersState.users.length + 1,
          //     email: data.email,
          //     first_name: data.first_name,
          //     last_name: data.last_name,
          //     role: data.role,
          //     isExternal: false,
          //     enableEdit: false,
          //     enableChangeRole: false,
          //     enableDelete: false,
          //   };

          //   user["enableEdit"] = shouldAllowEdit(user);
          //   user["enableChangeRole"] = shouldAllowChangeRole(user);
          //   user["enableDelete"] = shouldAllowDelete(user);

          //   usersState.users.push(user);
          // }
        } else {
          toast({
            message: t("iam.user.userUpdatedSuccess"),
            variant: "success",
          });
          // usersState.users.forEach((member: any, key: number) => {
          //   if (member.email == data.email) {
          //     usersState.users[key] = {
          //       ...usersState.users[key],
          //       ...data,
          //     };
          //   }
          // });
        }
      }
      router.replace({
        name: "users",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    /// One read for everyone being removed, since a team they all belong to goes too; a failed read shows the plain confirm.
    const loadLeaveImpact = async (emails: string[]) => {
      leaveImpact.value = null;
      if (!store.state.zoConfig?.oncall_enabled) return;
      try {
        const res = await oncallService.leaveImpact({
          org_identifier: store.state.selectedOrganization.identifier,
          user_emails: emails,
        });
        leaveImpact.value = res.data;
      } catch {
        leaveImpact.value = null;
      }
    };

    const confirmDeleteAction = async (row: any) => {
      await loadLeaveImpact([row.email]);
      confirmDelete.value = true;
      deleteUserEmail.value = row.email;
    };

    const deleteUser = async () => {
      confirmDelete.value = false;
      usersService
        .delete(store.state.selectedOrganization.identifier, deleteUserEmail.value)
        .then(async (res: any) => {
          if (res.data.code == 200) {
            toast({
              message: t("iam.user.userDeletedSuccess"),
              variant: "success",
            });
            await getOrgMembers(true);
            updateUserActions();
          }
        })
        .catch((err: any) => {
          if (err.response.status != 403) {
            toast({
              message: t("iam.user.errorDeletingUser"),
              variant: "error",
            });
          }
        });
    };

    // Only verified domains auto-add users on SSO login, so only those users would come back after a plain delete.
    const getVerifiedDomains = async () => {
      if (config.isCloud !== "true") return;
      try {
        const domains = await queryClient.fetchQuery(
          orgDomainsQuery(store.state.selectedOrganization.identifier),
        );
        verifiedDomains.value = new Set(
          domains.filter((d) => d.verification_state === 1).map((d) => d.domain.toLowerCase()),
        );
      } catch {
        verifiedDomains.value = new Set();
      }
    };

    const isDomainMapped = (user: any) => {
      if (config.isCloud !== "true") return false;
      const domain = String(user.email ?? "")
        .toLowerCase()
        .split("@")[1];
      return !!domain && verifiedDomains.value.has(domain);
    };

    const confirmBlockAction = async (row: any) => {
      await loadLeaveImpact([row.email]);
      confirmBlock.value = true;
      blockUserEmail.value = row.email;
    };

    const writeBlocks = async (org: string, emails: string[]) => {
      try {
        // Fetch fresh so the write is not based on a stale cached config.
        const settings = await queryClient.fetchQuery({ ...orgSettingsQuery(org), staleTime: 0 });
        await updateSettings.mutateAsync({
          domain_management_config: blockEmailsInConfig(
            settings?.data?.domain_management_config,
            emails,
          ),
        });
        return true;
      } catch (err: any) {
        toast({
          variant: "error",
          message:
            raw(err?.response?.data?.message || err?.message) || t("iam.user.errorBlockingUser"),
        });
        return false;
      }
    };

    // The user is removed from this org only; the next SSO login evaluates the block and removes them from mapped child orgs.
    const blockUser = async () => {
      confirmBlock.value = false;
      const org = store.state.selectedOrganization.identifier;
      if (!(await writeBlocks(org, [blockUserEmail.value]))) return;
      try {
        await usersService.delete(org, blockUserEmail.value);
        toast({ variant: "success", message: t("iam.user.userBlockedSuccess") });
      } catch {
        toast({ variant: "error", message: t("iam.user.blockedButNotRemoved") });
      }
      await getOrgMembers(true);
      updateUserActions();
    };

    const confirmRevokeAction = (row: any) => {
      confirmRevoke.value = true;
      revokeInviteToken = row.token;
      revokeInviteEmail.value = row.email;
    };

    const revokeInvite = async () => {
      confirmRevoke.value = false;
      const dismiss = toast({
        variant: "loading",
        message: t("iam.user.pleaseWait"),
        timeout: 0,
      });

      organizationsService
        .revoke_invite(store.state.selectedOrganization.identifier, revokeInviteToken)
        .then(async () => {
          dismiss();
          toast({
            message: t("iam.user.invitationRevokedSuccess"),
            variant: "success",
          });
          await getOrgMembers(true);
          updateUserActions();

          analytics.track("invite_revoked");
        })
        .catch((err: any) => {
          dismiss();
          toast({
            message: err?.response?.data?.message || t("iam.user.errorRevokingInvitation"),
            variant: "error",
          });
        });
    };

    const handleInviteSent = async () => {
      await getOrgMembers(true);
      updateUserActions();
    };

    const showInviteDialog = ref(false);
    const inviteInitialEmail = ref("");
    const canInvite = computed(
      () => currentUserRole.value === "admin" || currentUserRole.value === "root",
    );

    // Self-hosted sign-in is managed in _meta, where only root speaks for every domain; root never gets SSO.
    const canManageSignIn = (row: any): boolean => {
      if (String(row.role).toLowerCase() === "root") return false;
      if (config.isCloud === "true") return canInvite.value;
      return !!store.state.zoConfig?.sso_enabled && currentUserRole.value === "root";
    };

    const openSignInMethods = (row: any) => {
      if (config.isCloud !== "true") selectMetaOrg();
      router.push(signInMethodsRoute(row));
    };

    // Opens the failed sign-ins searched for the row's email.
    const signInMethodsRoute = (row: any) => {
      const query = { view: "refused", q: row.rawEmail ?? row.email };
      if (config.isCloud === "true") {
        return {
          name: "orgDomainMapping",
          query: {
            ...query,
            tab: "signin",
            org_identifier: store.state.selectedOrganization.identifier,
          },
        };
      }
      return {
        name: "domainManagement",
        query: { ...query, org_identifier: store.state.zoConfig.meta_org },
      };
    };

    const openInviteDialog = (email = "") => {
      inviteInitialEmail.value = email;
      showInviteDialog.value = true;
    };

    // Cloud adds people by invitation, so its add entry points open the invite dialog.
    const openAddFlow = () => {
      if (config.isCloud !== "true") addRoutePush({});
      else if (canInvite.value) openInviteDialog();
    };

    const clearFilters = () => {
      filterQuery.value = "";
      roleFilters.value = [];
    };

    // A search for one well-formed address that is not a member becomes an invite offer.
    const searchInviteEmail = computed(() => {
      if (config.isCloud !== "true" || !canInvite.value) return "";
      const emails = splitInviteEmails(filterQuery.value);
      if (emails.length !== 1 || validateEmail(emails[0]) !== true) return "";
      const email = emails[0].toLowerCase();
      const isMember = (rows.value || []).some(
        (row: any) => String(row.rawEmail ?? row.email ?? "").toLowerCase() === email,
      );
      return isMember ? "" : email;
    });

    const openBulkDeleteDialog = async () => {
      await loadLeaveImpact(selectedUsers.value.map((u: any) => u.email));
      bulkDeleteCount.value = selectedUsers.value.length;
      confirmBulkDelete.value = true;
    };

    const bulkRemove = async (org: string, emails: string[], blocked: boolean) => {
      try {
        const res = await usersService.bulkDelete(org, { ids: emails });
        const { successful, unsuccessful } = res.data;

        if (successful.length > 0 && unsuccessful.length === 0) {
          toast({
            message: blocked
              ? t("iam.user.blockedUsersSuccess", { count: successful.length })
              : t("iam.user.deletedUsersSuccess", { count: successful.length }),
            variant: "success",
          });
        } else if (successful.length > 0 && unsuccessful.length > 0) {
          const counts = { count: successful.length, failed: unsuccessful.length };
          toast({
            message: blocked
              ? t("iam.user.blockedUsersPartial", counts)
              : t("iam.user.deletedUsersPartial", counts),
            variant: "warning",
          });
        } else if (unsuccessful.length > 0) {
          toast({
            message: blocked
              ? t("iam.user.blockedUsersNotRemoved", { count: unsuccessful.length })
              : t("iam.user.failedToDeleteUsers", { count: unsuccessful.length }),
            variant: "error",
          });
        }
      } catch (err: any) {
        if (err.response?.status !== 403 && err?.status !== 403) {
          toast({
            message: blocked
              ? t("iam.user.blockedUsersNotRemoved", { count: emails.length })
              : err.response?.data?.message || err?.message || t("iam.user.errorDeletingUsers"),
            variant: "error",
          });
        }
      }
    };

    const bulkBlock = async (org: string, emails: string[]) => {
      if (await writeBlocks(org, emails)) await bulkRemove(org, emails, true);
    };

    const bulkDeleteUsers = async () => {
      bulkDeleteLoading.value = true;
      const org = store.state.selectedOrganization.identifier;
      const blockable = selectedUsers.value.filter((u: any) => u.isDomainMapped);
      const deletable = selectedUsers.value.filter((u: any) => !u.isDomainMapped);

      try {
        await Promise.all([
          deletable.length > 0 &&
            bulkRemove(
              org,
              deletable.map((u: any) => u.email),
              false,
            ),
          blockable.length > 0 &&
            bulkBlock(
              org,
              blockable.map((u: any) => u.email),
            ),
        ]);
        selectedUsers.value = [];
        confirmBulkDelete.value = false;
        await getOrgMembers(true);
        updateUserActions();
      } finally {
        bulkDeleteLoading.value = false;
      }
    };

    const bulkBlockCount = computed(
      () => selectedUsers.value.filter((u: any) => u.isDomainMapped).length,
    );

    const updateUserRole = (row: any) => {
      const dismiss = toast({
        variant: "loading",
        message: t("iam.user.pleaseWait"),
        timeout: 0,
      });

      organizationsService
        .update_member_role(
          {
            id: parseInt(row.orgMemberId ? row.orgMemberId : row.org_member_id),
            role: row.role,
            email: row.email,
            organization_id: parseInt(store.state.selectedOrganization.id),
          },
          store.state.selectedOrganization.identifier,
        )
        .then((res: { data: any }) => {
          if (res.data.error_members != null) {
            const message = t("iam.user.errorUpdatingOrgMember");
            toast({
              variant: "error",
              message: message,
              timeout: 15000,
            });
          } else {
            toast({
              variant: "success",
              message: t("iam.user.orgMemberUpdatedSuccess"),
            });
            // The role lives in the cached members list; a forced reload is what repaints it.
            getOrgMembers(true);
          }
          dismiss();
        })
        .catch((error) => {
          dismiss();
          console.log(error);
        });

      analytics.track("Button Click", {
        button: "Update Role",
        user_org: store.state.selectedOrganization.identifier,
        page: "Users",
      });
    };

    const selectedUserIds = computed(() => selectedUsers.value.map((u: any) => u.email));

    const handleSelectedIdsUpdate = (ids: string[]) => {
      const usersMap = new Map(
        usersState.users.filter((u: any) => u.enableDelete).map((u: any) => [u.email, u]),
      );
      selectedUsers.value = ids.map((id) => usersMap.get(id)).filter(Boolean);
    };

    // Watch selectedUsers to filter out disabled rows
    watch(selectedUsers, (newSelectedUsers) => {
      const onlyEnabledSelected = newSelectedUsers.filter((user: any) => user.enableDelete);
      if (onlyEnabledSelected.length !== newSelectedUsers.length) {
        selectedUsers.value = onlyEnabledSelected;
      }
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "iamUsersAdd",
        handler: () => {
          if (!isInputFocused()) openAddFlow();
        },
      },
      {
        id: "iamUsersRefresh",
        handler: () => {
          if (!isInputFocused()) refreshUsers();
        },
      },
      {
        id: "iamUsersFocusSearch",
        handler: () => {
          focusSearchInput("user-list-search-input");
        },
      },
    ]);
    return {
      t,
      router,
      store,
      config,
      isBuiltinRole,
      toCamelCase,
      usersState,
      columns,
      loading,
      fetching,
      lastUpdatedAt,
      forbidden,
      loadFailed,
      orgData,
      confirmDelete,
      deleteUserEmail,
      deleteUser,
      confirmDeleteAction,
      confirmBlock,
      blockUser,
      blockUserEmail,
      leaveImpact,
      confirmBlockAction,
      confirmRevoke,
      revokeInvite,
      revokeInviteEmail,
      confirmRevokeAction,
      handleInviteSent,
      showInviteDialog,
      inviteInitialEmail,
      canInvite,
      openInviteDialog,
      openAddFlow,
      clearFilters,
      searchInviteEmail,
      getOrgMembers,
      refreshUsers,
      updateUser,
      updateMember,
      addUser,
      addRoutePush,
      addMember,
      hideForm,
      onAddUserOpenChange,
      isUpdated,
      showAddUserDialog,
      selectedUser,
      showUpdateUserDialog,
      filterQuery,
      fetchUserGroups,
      toggleExpand,
      forceCloseRow,
      userEmail,
      selectedRole,
      options,
      customRoles,
      currentUserRole,
      updateUserRole,
      getImageURL,
      verifyOrganizationStatus,
      isEnterprise,
      isCurrentUserInternal,
      getRoles,
      getCustomRoles,
      getInvitedMembers,
      updateUserActions,
      shouldAllowEdit,
      shouldAllowChangeRole,
      shouldAllowDelete,
      fetchUserRoles,
      selectedUsers,
      selectedUserIds,
      handleSelectedIdsUpdate,
      confirmBulkDelete,
      bulkDeleteCount,
      bulkDeleteLoading,
      openBulkDeleteDialog,
      bulkDeleteUsers,
      bulkBlockCount,
      rows,
      displayedRows,
      rowActions,
      roleFilters,
      onStatSelect,
      summaryStats,
      // showAddUserBtn,
    };
  },
});
</script>
