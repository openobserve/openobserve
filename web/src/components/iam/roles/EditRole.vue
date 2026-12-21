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
    data-test="edit-role-page"
    :title="raw(editingRole)"
    :back="{ label: t('iam.roles'), onClick: cancelPermissionsUpdate }"
    bleed
  >
    <OContent v-if="roleNotFound" y>
      <OEmptyState
        size="hero"
        illustration="no-results"
        :title="t('iam.editRole.notFoundTitle')"
        :description="t('iam.editRole.notFoundDescription', { role: raw(editingRole) })"
        :action-label="t('iam.editRole.backToRoles')"
        data-test="edit-role-not-found"
        @action="cancelPermissionsUpdate"
      />
    </OContent>

    <!-- TODO OK : Add button to delete role in toolbar -->
    <div v-if="!roleNotFound" data-test="edit-role-title" class="shrink-0">
      <div class="bg-card-glass-bg flex flex-col py-2">
        <AppTabs
          data-test="edit-role-tabs"
          :tabs="tabs"
          :active-tab="activeTab"
          :dirty-title="t('iam.editRole.unsavedDot.title')"
          @update:active-tab="updateActiveTab"
        />
      </div>
    </div>

    <div v-if="!roleNotFound" class="flex min-h-0 flex-1">
      <ModuleRail
        v-show="activeTab === 'permissions' && permissionsUiType === 'table'"
        v-model="activeModule"
        :modules="railModules"
      />
      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        <div class="min-h-0 flex-1 overflow-hidden">
          <GroupUsers
            :key="`users-${membersKey}`"
            data-test="edit-role-users-section"
            v-show="activeTab === 'users'"
            :groupUsers="roleUsers"
            :activeTab="activeTab"
            :added-users="addedUsers"
            :removed-users="removedUsers"
            context="role"
          />
          <GroupServiceAccounts
            v-if="store.state.zoConfig.service_account_enabled"
            :key="`service-accounts-${membersKey}`"
            data-test="edit-role-users-section"
            v-show="activeTab === 'serviceAccounts'"
            :groupUsers="roleUsers"
            :activeTab="activeTab"
            :added-users="addedServiceAccounts"
            :removed-users="removedServiceAccounts"
          />

          <div
            v-show="activeTab === 'permissions'"
            data-test="edit-role-permissions-section"
            class="bg-card-glass-bg flex h-full min-h-0"
          >
            <div class="flex min-h-0 min-w-0 flex-1 flex-col">
              <div
                v-if="permissionsUiType === 'json'"
                class="bg-surface-base flex flex-shrink-0 items-center justify-end gap-2 px-3 pt-3 pb-2"
              >
                <OButton
                  variant="ghost"
                  size="sm"
                  icon-left="help"
                  data-test="edit-role-json-help-btn"
                  @click="toggleHelpSection"
                >
                  {{ t("iam.editRole.help") }}
                </OButton>
                <PermissionsViewSwitch
                  :count="selectedPermissionsHash.size"
                  :loading="isFetchingInitialRoles"
                  :model-value="permissionsUiType"
                  :disabled="stagingBusy"
                  @update:model-value="switchPermissionsUi"
                />
              </div>

              <div
                data-test="edit-role-permissions-table-section"
                class="rounded-default min-h-0 flex-1 overflow-y-auto"
              >
                <!-- Keyed by level, so each module or folder opens with its own empty search and filter. -->
                <ModulePane
                  v-if="permissionsUiType === 'table' && paneView"
                  :key="paneView.trail.join('/')"
                  v-model:page-size="modulePageSize"
                  :lists-resources="isAllModules || !!moduleOf(activeModule)?.hasEntities"
                  :lists-modules="isAllModules"
                  :inner-grants="isAllModules ? moduleInnerGrants : innerGrants"
                  class="h-full"
                  :trail="paneView.trail"
                  :scopes="paneView.scopes"
                  :entities="paneView.entities"
                  :loading="moduleLoading || isFetchingInitialRoles"
                  :is-granted="isGranted"
                  :is-pending-removal="isPendingRemoval"
                  :icon="isAllModules ? ALL_MODULES_ICON : activeRailModule?.icon"
                  :added="activeRailModule?.added"
                  :removed="activeRailModule?.removed"
                  @change="changeFromPane"
                  @open="openPaneRow"
                  @navigate="navigateTrail"
                >
                  <template #actions>
                    <PermissionsViewSwitch
                      :count="selectedPermissionsHash.size"
                      :loading="isFetchingInitialRoles"
                      :model-value="permissionsUiType"
                      :disabled="stagingBusy"
                      @update:model-value="switchPermissionsUi"
                    />
                  </template>
                </ModulePane>
                <RoleSummary
                  v-else-if="permissionsUiType === 'table'"
                  v-model:presets-open="presetsOpen"
                  class="h-full"
                  :modules="summaryModules"
                  :loading="isFetchingInitialRoles"
                  :presets="presets"
                  :preview-preset="previewPreset"
                  :applying="stagingBusy"
                  :module-label="moduleLabel"
                  :entity-label="entityLabel"
                  :summary-actions="summaryActions"
                  :license-denied="licenseDenied"
                  @open="(moduleKey) => (activeModule = moduleKey)"
                  @preset="(presetId) => applyPreset(presetId, { announce: true })"
                  @load-streams="loadPresetStreams()"
                >
                  <template #actions>
                    <PermissionsViewSwitch
                      :count="selectedPermissionsHash.size"
                      :loading="isFetchingInitialRoles"
                      :model-value="permissionsUiType"
                      :disabled="stagingBusy"
                      @update:model-value="switchPermissionsUi"
                    />
                  </template>
                </RoleSummary>
                <div v-show="permissionsUiType === 'json'">
                  <div class="flex flex-nowrap">
                    <div
                      :style="isHelpOpen ? { width: 'calc(100% - 21.875rem)' } : { width: '100%' }"
                    >
                      <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
                      <QueryEditor
                        data-test="logs-vrl-function-editor"
                        editor-id="add-function-editor"
                        class="mt-2"
                        language="json"
                        ref="permissionJsonEditorRef"
                        v-model:query="permissionsJsonValue"
                        :read-only="pageLocked"
                        style="height: calc(100vh - var(--navbar-height) - 295px)"
                      />
                      <!-- eslint-enable local/no-hardcoded-px -->
                    </div>
                    <div v-if="isHelpOpen" style="width: 21.875rem" class="p-2">
                      <div class="flex items-center justify-between px-2">
                        <div style="font-size: var(--text-base)">
                          {{ t("iam.editRole.quickReference") }}
                        </div>
                        <OIcon
                          class="cursor-pointer"
                          name="close"
                          size="xs"
                          :title="t('common.close')"
                          @click="toggleHelpSection"
                        />
                      </div>
                      <OSeparator class="mt-2 mb-4" />
                      <div class="mt-2 px-2">
                        <div>
                          {{ t("iam.editRole.jsonConfigHelp") }}
                        </div>
                        <pre style="font-size: var(--text-xs)">{{ raw(jsonPermissionSample) }}</pre>
                        <div>
                          <span class="font-bold">{{ t("iam.editRole.childResource") }}</span>
                          <br />
                          {{ t("iam.editRole.specificInstanceOr") }}
                          <span class="font-bold">{{ raw("organizationID") }}</span>
                          {{ t("iam.editRole.forAllInstances") }}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="z-2 mt-2.5 flex w-full flex-shrink-0 justify-end">
          <div
            class="bg-card-glass-bg border-border-default flex w-full items-center justify-end gap-2 border-t px-3 py-2"
          >
            <!-- Table view only: JSON edits stage when the view switches back, which would overwrite an undo made here. -->
            <OTooltip
              v-if="permissionsUiType === 'table'"
              :content="
                t(
                  'iam.editRole.reviewMissingTooltip',
                  { count: companionGaps.length },
                  companionGaps.length,
                )
              "
              :disabled="!companionGaps.length"
            >
              <OButton
                variant="outline"
                size="sm-action"
                :disabled="!pendingChanges.length && !companionGaps.length"
                data-test="edit-role-review-changes-btn"
                @click="unsavedDrawerOpen = true"
              >
                <template #icon-left>
                  <OIcon
                    v-if="companionGaps.length"
                    name="warning"
                    size="sm"
                    class="text-badge-warning-soft-text"
                    data-test="edit-role-review-missing-icon"
                  />
                </template>
                {{ t("iam.editRole.reviewChanges") }}
                <OBadge
                  v-if="pendingChanges.length"
                  variant="default-soft"
                  size="sm"
                  class="ms-1.5"
                  data-test="edit-role-unsaved-count"
                >
                  {{ raw(String(pendingChanges.length)) }}
                </OBadge>
              </OButton>
            </OTooltip>
            <OButton
              data-test="edit-role-cancel-btn"
              variant="outline"
              size="sm-action"
              @click="cancelPermissionsUpdate"
            >
              {{ t("alerts.cancel") }}
            </OButton>
            <OButton
              data-test="edit-role-save-btn"
              variant="primary"
              size="sm-action"
              :loading="isSaving"
              @click="saveRoleAndMark"
            >
              {{ t("alerts.save") }}
            </OButton>
          </div>
        </div>
      </div>
    </div>
  </OPageLayout>
  <UnsavedChangesDrawer
    v-model:open="unsavedDrawerOpen"
    :groups="pendingGroups"
    :gaps="companionGaps"
    :org-id="store.state.selectedOrganization.identifier"
    :module-label="moduleLabel"
    :summary-actions="summaryActions"
    :saving="isSaving"
    @undo="undoKeys"
    @add="grantKeys"
    @open-module="openModuleFromDrawer"
    @save="saveFromDrawer"
  />
  <EditorDraftDialogs :draft="roleDraft" />
  <EditorDraftLeaveDialog
    :open="unstartedLeave.open"
    :entity-label="roleDraft.state.entityLabel"
    :saving="unstartedLeave.saving"
    :can-keep-draft="false"
    :signing-out="roleDraft.state.signingOut"
    :can-save="roleDraft.state.canSave"
    :forced="roleDraft.state.signOutForced"
    @choose="chooseUnstartedLeave"
  />
</template>

<script setup lang="ts">
import { updateRoleMutation } from "@/services/iam.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import { resourcesQuery, rolesQuery } from "@/services/iam.queries";
import { queryClient } from "@/composables/query/queryClient";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  reactive,
  ref,
  watch,
  type Ref,
} from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { Resource, Entity, Permission } from "@/ts/interfaces";
import { useStore } from "vuex";
import usePermissions from "@/composables/iam/usePermissions";
import useRoleGrants, { buildGrantKey } from "@/composables/iam/useRoleGrants";
import ModuleRail, { type RailModule } from "@/components/iam/roles/ModuleRail.vue";
import ModulePane, { type PermissionChange } from "@/components/iam/roles/ModulePane.vue";
import PermissionsViewSwitch from "@/components/iam/roles/PermissionsViewSwitch.vue";
import UnsavedChangesDrawer from "@/components/iam/roles/UnsavedChangesDrawer.vue";
import RoleSummary from "@/components/iam/roles/RoleSummary.vue";
import {
  ALL_MODULES_ICON,
  ALL_MODULES_KEY,
  buildRoleModules,
  GROUP_DESC_KEYS,
  GROUP_LABEL_KEYS,
  MODULE_COPY,
} from "@/components/iam/roles/roleModules";
import { focusTargetOf, useRoleFocusLink } from "@/components/iam/roles/useRoleFocusLink";
import { useAssistantName } from "@/composables/assistant";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter } from "vue-router";
import { onBeforeMount } from "vue";
import { useEditorDraft, type EditorDraftLeaveChoice } from "@/composables/useEditorDraft";
import EditorDraftDialogs from "@/components/common/drafts/EditorDraftDialogs.vue";
import EditorDraftLeaveDialog from "@/components/common/drafts/EditorDraftLeaveDialog.vue";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import { getAllRolePermissions, getRoleUsers } from "@/services/iam";
import { useRoleEntityLoaders } from "@/composables/iam/useRoleEntityLoaders";
import { useRolePermissionRows } from "@/composables/iam/useRolePermissionRows";
import { useSavedGrantExpansion } from "@/composables/iam/useSavedGrantExpansion";
import { useRoleScopes } from "@/composables/iam/useRoleScopes";
import { useModuleNavigation } from "@/composables/iam/useModuleNavigation";
import { useRoleSummary } from "@/composables/iam/useRoleSummary";
import { useRolePresets } from "@/composables/iam/useRolePresets";
import { useRoleJsonView } from "@/composables/iam/useRoleJsonView";
import { useRoleSave } from "@/composables/iam/useRoleSave";
import { useRolePermissionTree } from "@/composables/iam/useRolePermissionTree";
import useStreams from "@/composables/useStreams";
import GroupUsers from "../groups/GroupUsers.vue";
import AppTabs from "@/components/common/AppTabs.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import GroupServiceAccounts from "../groups/GroupServiceAccounts.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import { useFeatureLock } from "@/composables/useFeatureLock";

interface RoleDraftData {
  added: string[];
  removed: string[];
  addedUsers: string[];
  removedUsers: string[];
  addedServiceAccounts: string[];
  removedServiceAccounts: string[];
  tab: string;
}

const QueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));

// Monaco is not an O2 primitive, so the page lock cannot disable it on its own.
const { locked: pageLocked } = useFeatureLock();

let tabRequested = false;

onBeforeMount(() => {
  permissionsState.permissions = [];
  editingRole.value = router.currentRoute.value.params.role_name as string;
  const requestedTab = router.currentRoute.value.query.tab;
  const serviceAccountsOn = store.state.zoConfig?.service_account_enabled;
  if (requestedTab === "users" || (requestedTab === "serviceAccounts" && serviceAccountsOn)) {
    activeTab.value = requestedTab;
    tabRequested = true;
  }
  getRoleDetails();
});

const { t } = useI18nTyped();

const { permissionsState } = usePermissions();

const router = useRouter();

const store = useStore();

const isHelpOpen = ref(false);

const jsonPermissionSample = `{
  "object": "MainResource:ChildResource",
  "permission": "AccessType"
}`;

const permissionJsonEditorRef: any = ref(null);

const activeTab = ref("permissions");

const editingRole = ref("");

const permissions: Ref<Permission[]> = ref([]);

const grants = useRoleGrants();

// These aliases are the state surface the specs reach through `wrapper.vm`, so the names stay.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const permissionsHash = grants.saved; // Saved permissions of role

const selectedPermissionsHash = grants.current; // Saved + new added permission hash

const addedPermissions = grants.added;

const resourceMapper: Ref<{ [key: string]: Resource }> = ref({});

const removedPermissions = grants.removed;

const isFetchingInitialRoles = ref(false);

const roleNotFound = ref(false);

const heavyResourceEntities: Ref<{ [key: string]: Entity[] }> = ref({});
const permissionsJsonValue = ref("");

const addedUsers = ref(new Set());
const removedUsers = ref(new Set());

// Service-account membership is staged in its own pair of sets so the Users and
// Service Accounts tabs track dirty state independently (they're sent together
// as users in the save payload, since the backend treats both as principals).
const addedServiceAccounts = ref(new Set());
const removedServiceAccounts = ref(new Set());

const roleUsers: Ref<string[]> = ref([]);

const licenseDenied = ref<string[] | null>(null);

const permissionsUiType = ref("table");

// Held here, not in RoleSummary, so a closed Presets panel stays closed when a module is opened and left.
const presetsOpen = ref(true);

const { getStreams } = useStreams(t);

// Per-tab unsaved-changes flags. Each tab tracks only its own pending changes.
const isPermissionsDirty = grants.isDirty;

const isUsersDirty = computed(() => addedUsers.value.size > 0 || removedUsers.value.size > 0);

const isServiceAccountsDirty = computed(
  () => addedServiceAccounts.value.size > 0 || removedServiceAccounts.value.size > 0,
);

const isAnyDirty = computed(
  () => isPermissionsDirty.value || isUsersDirty.value || isServiceAccountsDirty.value,
);

// Bumped when a draft is restored: the member lists read staged picks only when they mount.
const membersKey = ref(0);

const tabs = computed(() => {
  const baseTabs = [
    {
      value: "permissions",
      label: t("iam.editRole.permissions"),
      icon: "shield",
      dirty: isPermissionsDirty.value,
    },
    {
      value: "users",
      label: t("iam.editRole.users"),
      icon: "group",
      dirty: isUsersDirty.value,
    },
  ];

  if (store.state.zoConfig.service_account_enabled) {
    baseTabs.push({
      value: "serviceAccounts",
      label: t("iam.editRole.serviceAccounts"),
      icon: "smart-toy",
      dirty: isServiceAccountsDirty.value,
    });
  }

  return baseTabs;
});

// "" is the summary: the landing pane that lists what the role grants.
const activeModule = ref("");

// The module or folder whose entities are in flight, so a slower one cannot clear the newer spinner.
const loadingFor = ref("");

const unsavedDrawerOpen = ref(false);

// The folder opened inside a folder module, or null at the module's top level.
const openFolder = ref<any>(null);

// Held here because the pane remounts per level, and a chosen page size should outlive that.
const modulePageSize = ref(25);

// Mirrors setPermission's guard: `org` is grantable from the meta org only.
const grantableResources = computed(() =>
  permissionsState.resources.filter(
    (resource: any) =>
      resource.key !== "org" ||
      store.state.selectedOrganization.identifier === store.state.zoConfig.meta_org,
  ),
);

// Product and client names are never translated, so the catalogue receives them as values.
const moduleCopyParams = { ...useAssistantName(), clients: raw("Claude, Cursor, VS Code") };

const roleModules = computed(() => buildRoleModules(grantableResources.value));

useRoleFocusLink({
  target: focusTargetOf(router.currentRoute.value),
  ready: computed(() => !isFetchingInitialRoles.value && permissionsState.resources.length > 0),
  moduleKeys: computed(() => roleModules.value.map((module) => module.key)),
  open: (key) => {
    permissionsUiType.value = "table";
    activeModule.value = key;
  },
});

const resourceLabel = (key: string) =>
  permissionsState.resources.find((resource: any) => resource.key === key)?.display_name ?? key;

const moduleLabel = (key: string) =>
  MODULE_COPY[key] ? t(MODULE_COPY[key].labelKey, moduleCopyParams) : raw(resourceLabel(key));

const railModules = computed<RailModule[]>(() =>
  roleModules.value.map((module) => {
    const totals = module.countedKeys.reduce(
      (sum, key) => {
        const stat = grants.statFor(key);
        return {
          granted: sum.granted + stat.granted,
          added: sum.added + stat.added,
          removed: sum.removed + stat.removed,
        };
      },
      { granted: 0, added: 0, removed: 0 },
    );
    return {
      key: module.key,
      label: moduleLabel(module.key),
      icon: module.icon,
      groupId: module.group,
      groupLabel: t(GROUP_LABEL_KEYS[module.group]),
      ...(MODULE_COPY[module.key]
        ? { description: t(MODULE_COPY[module.key].descKey, moduleCopyParams) }
        : {}),
      ...(GROUP_DESC_KEYS[module.group]
        ? { groupDescription: t(GROUP_DESC_KEYS[module.group]!, moduleCopyParams) }
        : {}),
      ...totals,
    };
  }),
);

const ACTION_ORDER = ["AllowAll", "AllowList", "AllowGet", "AllowPost", "AllowPut", "AllowDelete"];

const ACTION_LABEL_KEYS = {
  AllowAll: "iam.all",
  AllowList: "iam.list",
  AllowGet: "iam.get",
  AllowPost: "iam.create",
  AllowPut: "iam.update",
  AllowDelete: "iam.delete",
} as const;

const activeRailModule = computed(() =>
  railModules.value.find((module) => module.key === activeModule.value),
);

const moduleOf = (moduleKey: string) =>
  roleModules.value.find((candidate) => candidate.key === moduleKey);

const isGranted = (node: any, action: string) =>
  selectedPermissionsHash.value.has(permissionHashFor(node, action));

const isPendingRemoval = (node: any, action: string) =>
  !!grants.removed.value[permissionHashFor(node, action)];

const { moduleScopes, folderScopes, streamTypeScopes } = useRoleScopes({
  resourceMapper,
  isGranted,
  resourceLabel,
  moduleLabel,
  t,
  ACTION_ORDER,
});

const orgId = useOrgId();
const updateRoleOne = useMutation(() => updateRoleMutation(orgId.value));

const updateActiveTab = (tab: string) => {
  if (!tab) return;
  activeTab.value = tab;
};

// Only a list that omits the role proves it missing; a failed lookup answers "exists".
// The PUT's 404 is the backstop.
const roleExists = (org: string): Promise<boolean> =>
  queryClient
    .fetchQuery({ ...rolesQuery(org), staleTime: 0 })
    .then((roles) => !Array.isArray(roles) || roles.includes(editingRole.value))
    .catch(() => true);

const getRoleDetails = () => {
  isFetchingInitialRoles.value = true;
  const lookup = roleExists(store.state.selectedOrganization.identifier);

  queryClient
    .fetchQuery(resourcesQuery(store.state.selectedOrganization.identifier))
    .then(async (res: any) => {
      if (!(await lookup)) {
        roleNotFound.value = true;
        isFetchingInitialRoles.value = false;
        deleteEditorDraftsFor({
          kind: "iam_role",
          org: store.state.selectedOrganization.identifier,
          entityId: editingRole.value,
        });
        return;
      }

      permissionsState.resources = res
        .sort((a: any, b: any) => a.order - b.order)
        .filter((resource: any) => resource.visible);

      setDefaultPermissions();

      await getResourcePermissions();
      await getUsers();
      savePermissionHash();
      await updateRolePermissions(permissions.value);
      isFetchingInitialRoles.value = false;

      const restored = await startRoleDraft();

      if (!restored && selectedPermissionsHash.value.size === 0) {
        // A preset only stages PENDING "added" permissions, so the user can still tweak them before saving.
        const preset = router.currentRoute.value.query.preset;
        if (preset === "readonly") {
          seedReadonlyPreset();
        } else if (preset === "dbm") {
          await seedDbmViewerPreset();
        } else if (preset === "k8s") {
          await seedK8sViewerPreset();
        } else if (preset === "rum_viewer" || preset === "rum_editor") {
          await seedRumPreset(preset);
        } else if (presets.value.some((item) => item.id === preset)) {
          // Offered presets only: one needing a module this org lacks would stage tuples FGA rejects.
          await applyPreset(String(preset));
        }
        if (preset && router.currentRoute.value.query.created === "1") await savePresetOfNewRole();
      }
    })
    .catch((error) => {
      isFetchingInitialRoles.value = false;
      // The page stays and renders locked; the license bar explains the denial.
      licenseDenied.value = licenseDeniedFeatures(error);
      if (licenseDenied.value) return;
      if (error?.response?.status === 404) {
        roleGone = true;
        deleteEditorDraftsFor({
          kind: "iam_role",
          org: store.state.selectedOrganization.identifier,
          entityId: editingRole.value,
        });
      }
      toast({
        message:
          error?.response?.status === 404
            ? t("iam.editRole.roleNotFound")
            : error?.message || t("iam.editRole.loadFailed"),
        variant: "error",
      });
      router.push({
        name: "roles",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    });
};

const getUsers = () => {
  return new Promise((resolve, reject) => {
    getRoleUsers(editingRole.value, store.state.selectedOrganization.identifier)
      .then((res) => {
        roleUsers.value = res.data;
        resolve(true);
      })
      .catch((err) => {
        reject(err);
      });
  });
};

const { getResourceByName, setDefaultPermissions } = useRolePermissionTree({
  permissionsState,
  resourceMapper,
  store,
});

const getResourcePermissions = () => {
  // Single request returns the role's permissions across all resource types.
  // Backend returns a flat Permission[].
  return new Promise((resolve, reject) => {
    getAllRolePermissions({
      role_name: editingRole.value,
      org_identifier: store.state.selectedOrganization.identifier,
    })
      .then((res: { data: Permission[] }) => {
        permissions.value.push(...res.data);
        resolve(true);
      })
      .catch((err) => {
        reject(err);
      });
  });
};

const getOrgId = () => {
  return store.state.selectedOrganization.identifier;
};

const {
  summaryModules,
  pendingChanges,
  pendingGroups,
  companionGaps,
  entityLabel,
  summaryActions,
  innerGrants,
  moduleInnerGrants,
} = useRoleSummary({
  selectedPermissionsHash,
  addedPermissions,
  removedPermissions,
  permissionsState,
  resourceMapper,
  heavyResourceEntities,
  roleModules,
  railModules,
  unsavedDrawerOpen,
  resourceLabel,
  moduleLabel,
  getOrgId,
  t,
  ACTION_ORDER,
  ACTION_LABEL_KEYS,
});

const savePermissionHash = () => {
  grants.seedSaved(
    permissions.value.map((permission: Permission) => {
      const { resource, entity } = decodePermission(permission.object);
      return buildGrantKey(resource, permission.permission, entity);
    }),
  );
};

const decodePermission = (permission: string) => {
  const [resource, entity] = permission.split(":");
  return { resource, entity };
};

const cancelPermissionsUpdate = () => {
  router.push({
    name: "roles",
    query: {
      org_identifier: store.state.selectedOrganization.identifier,
    },
  });
};

// The pane reads with the same key the toggle writes, so the two can never disagree.
const permissionHashFor = (row: any, permission: string) => {
  let entity = "";
  let resourceName = row.resourceName;

  // As there can be conflict in resource name and org id, as they can be same.
  // So we are adding _all_ prefix to org id to differentiate between org id and resource name

  if (row.type === "Type") entity = "_all_" + store.state.selectedOrganization.identifier;
  else entity = row.name;

  if (row.type === "Resource" && row.top_level) {
    resourceName = row.name;
    entity = "_all_" + store.state.selectedOrganization.identifier;
  }

  return `${resourceName}:${entity}:${permission}`;
};

const handlePermissionChange = (row: any, permission: string) => {
  updatePermissionMappings(permissionHashFor(row, permission));
};

const handlePermissionBatchChange = (
  changes: { row: any; permission: string; newValue: boolean }[],
) => {
  changes.forEach(({ row, permission, newValue }) => {
    row.permission[permission].value = newValue;
    handlePermissionChange(row, permission);
  });
};

const updatePermissionMappings = (permissionHash: string) => grants.toggle(permissionHash);

const openModuleFromDrawer = (moduleKey: string) => {
  unsavedDrawerOpen.value = false;
  activeTab.value = "permissions";
  activeModule.value = moduleKey;
};

const expandPermission = async (resource: any) => {
  const expand = !resource.expand;

  resource.expand = expand;
  if (expand) {
    try {
      await getResourceEntities(resource);
    } catch (err) {
      console.log(err);
    }
  }
};

const {
  seedReadonlyPreset,
  seedDbmViewerPreset,
  seedK8sViewerPreset,
  seedRumPreset,
  applyPreset,
  presets,
  previewPreset,
  loadPresetStreams,
  applyingPreset,
} = useRolePresets({
  permissionsState,
  resourceMapper,
  heavyResourceEntities,
  grants,
  permissionHashFor,
  handlePermissionBatchChange,
  expandPermission,
  // A lambda: the loaders are declared below, and the panel loads streams only after mount.
  getResourceEntities: (resource) => getResourceEntities(resource),
  getStreams,
  t,
});

const getPermissionHash = (resourceName: string, permission: string, entity?: string) => {
  if (!entity) entity = "_all_" + store.state.selectedOrganization.identifier;

  return `${resourceName}:${entity}:${permission}`;
};

/**
 *
 * @param resource
 * @param typeOf - Type to assign the new entities that we get from the server
 */
const { updateEntityEntities, updateResourceEntities, updateResourceResource } =
  useRolePermissionRows({
    permissionsState,
    heavyResourceEntities,
    selectedPermissionsHash,
    getPermissionHash,
    getResourceByName,
    store,
  });

const { getResourceEntities } = useRoleEntityLoaders({
  store,
  getStreams,
  t,
  updateResourceEntities,
  updateEntityEntities,
  updateResourceResource,
});

const {
  activeModuleView,
  isLoadingView: moduleLoading,
  openFolderRow,
  navigateTrail,
} = useModuleNavigation({
  activeModule,
  openFolder,
  loadingFor,
  resourceMapper,
  heavyResourceEntities,
  moduleOf,
  moduleLabel,
  moduleScopes,
  folderScopes,
  streamTypeScopes,
  getResourceEntities,
});

const isAllModules = computed(() => activeModule.value === ALL_MODULES_KEY);

// Each module's own top-level row is its module-wide grant, so one column tick here grants that action everywhere.
const paneView = computed(() =>
  isAllModules.value
    ? {
        trail: [t("iam.editRole.allModulesTitle")],
        scopes: [],
        entities: roleModules.value
          .map((module) => resourceMapper.value[module.key])
          .filter(Boolean),
      }
    : activeModuleView.value,
);

// A row on All Modules is a module, so opening it switches the rail rather than drilling into a folder.
const openPaneRow = (row: any) => {
  if (isAllModules.value) activeModule.value = row.name;
  else openFolderRow(row);
};

const { updateRolePermissions } = useSavedGrantExpansion({
  permissionsState,
  decodePermission,
  getResourceByName,
  getResourceEntities,
  getOrgId,
});

const updateEntityPermission = (
  resource: Resource | Entity,
  resourceName: string,
  entityName: string,
  permission: "AllowAll" | "AllowList" | "AllowGet" | "AllowDelete" | "AllowPost",
) => {
  if (resource?.entities)
    resource.entities.forEach((entity: Entity) => {
      if (entity.name === entityName) {
        entity.permission[permission].value = selectedPermissionsHash.value.has(
          getPermissionHash(resourceName, permission, entityName),
        );
      }
    });
};

const { updatePermissionsUi, updateJsonInTable } = useRoleJsonView({
  permissionsUiType,
  permissionsJsonValue,
  permissionJsonEditorRef,
  selectedPermissionsHash,
  resourceMapper,
  updatePermissionMappings,
  updateEntityPermission,
  updateRolePermissions,
  getPermissionHash,
  getOrgId,
});

// Resolves at once when no preset is staging, else when the running one finishes.
const presetSettled = () =>
  new Promise<void>((resolve) => {
    if (!applyingPreset.value) return resolve();
    const stop = watch(applyingPreset, (busy) => {
      if (busy) return;
      stop();
      resolve();
    });
  });

const { saveRole, isSaving } = useRoleSave({
  editingRole,
  permissionsUiType,
  updateJsonInTable,
  grants,
  addedUsers,
  removedUsers,
  addedServiceAccounts,
  removedServiceAccounts,
  roleUsers,
  updateRoleOne,
  pendingCounts: () => ({
    changes: pendingChanges.value.length,
    modules: pendingGroups.value.length,
  }),
  presetSettled,
  t,
});

// A change staged after the save built its payload would be committed as saved without being sent, so edits wait for the PUT.
const changeFromPane = (change: PermissionChange) => {
  if (!isSaving.value) handlePermissionBatchChange([change]);
};

const undoKeys = (keys: string[]) => {
  if (!isSaving.value) keys.forEach(updatePermissionMappings);
};

// Toggle revokes a held key, so Add from the drawer only ever adds, however often it is clicked.
const grantKeys = (keys: string[]) => {
  if (!isSaving.value) keys.filter((key) => !grants.has(key)).forEach(updatePermissionMappings);
};

const stagingBusy = computed(() => applyingPreset.value || isSaving.value);

// Entering JSON snapshots the grants and leaving it stages that snapshot, so a preset or save still staging would be overwritten.
const switchPermissionsUi = (value: string) => {
  if (!stagingBusy.value) updatePermissionsUi(value);
};

// The drawer would otherwise stay open on the companion list after the save it was opened for.
const saveFromDrawer = () => {
  unsavedDrawerOpen.value = false;
  saveRoleAndMark();
};

const sortedStrings = (values: Iterable<unknown>) => [...values].map(String).sort();

const roleDraftSnapshot = (): RoleDraftData => ({
  added: sortedStrings(Object.keys(grants.added.value)),
  removed: sortedStrings(Object.keys(grants.removed.value)),
  addedUsers: sortedStrings(addedUsers.value),
  removedUsers: sortedStrings(removedUsers.value),
  addedServiceAccounts: sortedStrings(addedServiceAccounts.value),
  removedServiceAccounts: sortedStrings(removedServiceAccounts.value),
  tab: activeTab.value,
});

let draftRestored = false;

// Staged against what the role holds now, so a grant or member the server already matches is skipped.
const applyRoleDraft = (data: RoleDraftData) => {
  draftRestored = true;
  [...Object.keys(grants.added.value), ...Object.keys(grants.removed.value)].forEach((key) =>
    grants.toggle(key),
  );
  data.added.filter((key) => !grants.saved.value.has(key)).forEach((key) => grants.toggle(key));
  data.removed.filter((key) => grants.saved.value.has(key)).forEach((key) => grants.toggle(key));
  const members = new Set(roleUsers.value);
  addedUsers.value = new Set(data.addedUsers.filter((user) => !members.has(user)));
  removedUsers.value = new Set(data.removedUsers.filter((user) => members.has(user)));
  addedServiceAccounts.value = new Set(
    data.addedServiceAccounts.filter((user) => !members.has(user)),
  );
  removedServiceAccounts.value = new Set(
    data.removedServiceAccounts.filter((user) => members.has(user)),
  );
  if (!tabRequested && tabs.value.some((tab) => tab.value === data.tab)) activeTab.value = data.tab;
  membersKey.value += 1;
};

const roleDraft = useEditorDraft<RoleDraftData>({
  kind: "iam_role",
  entityLabel: () => t("common.editorDraft.entities.iam_role"),
  entityId: () => editingRole.value,
  snapshot: roleDraftSnapshot,
  apply: applyRoleDraft,
  base: () => ({
    grants: sortedStrings(grants.saved.value),
    users: sortedStrings(roleUsers.value),
  }),
  hasChanges: () => isAnyDirty.value,
  save: () => saveRole(),
});

const startRoleDraft = async (): Promise<boolean> => {
  draftRestored = false;
  await roleDraft.start();
  roleDraftStarted = true;
  // Baselined now rather than on first input, so preset grants staged next count as unsaved.
  if (!draftRestored && !roleDraft.hasUnsavedChanges()) roleDraft.discard();
  return draftRestored;
};

// A load that fails never starts the draft, whose guard then lets staged edits go, so this one asks instead.
let roleDraftStarted = false;
// A deleted role's staged edits can go nowhere, so leaving it never asks.
let roleGone = false;
const unstartedLeave = reactive({ open: false, saving: false });
let resolveUnstartedLeave: ((allowed: boolean) => void) | null = null;

const settleUnstartedLeave = (allowed: boolean) => {
  const resolve = resolveUnstartedLeave;
  resolveUnstartedLeave = null;
  resolve?.(allowed);
};

const askUnstartedLeave = (): boolean | Promise<boolean> => {
  if (roleDraftStarted || roleGone || !isAnyDirty.value) {
    return true;
  }
  // A second leave while the dialog's Save runs must not stack another dialog.
  if (unstartedLeave.saving) return false;
  // A newer navigation has already cancelled the earlier one, so the open dialog now answers for it.
  settleUnstartedLeave(false);
  unstartedLeave.open = true;
  return new Promise<boolean>((resolve) => {
    resolveUnstartedLeave = resolve;
  });
};

const chooseUnstartedLeave = async (choice: EditorDraftLeaveChoice) => {
  const resolve = resolveUnstartedLeave;
  if (!resolve || unstartedLeave.saving) return;
  if (choice === "save" && !roleDraft.state.canSave) return;
  let allowed = choice === "discard";
  if (choice === "save") {
    unstartedLeave.saving = true;
    allowed = await saveRole().catch(() => false);
    unstartedLeave.saving = false;
  }
  unstartedLeave.open = false;
  if (resolveUnstartedLeave === resolve) resolveUnstartedLeave = null;
  resolve(allowed);
};

onBeforeRouteLeave(askUnstartedLeave);
onBeforeRouteUpdate((to, from) => (to.path !== from.path ? askUnstartedLeave() : true));
onBeforeUnmount(() => settleUnstartedLeave(false));

const saveRoleAndMark = (): Promise<boolean> =>
  saveRole().then((saved) => {
    if (saved) roleDraft.markSaved();
    return saved;
  });

// "New role from a preset" is one action, so its staged grants are saved with it; on failure they stay staged for a retry.
const savePresetOfNewRole = async () => {
  if (pendingChanges.value.length && !(await saveRoleAndMark())) {
    toast({ variant: "warning", message: t("iam.editRole.presetSaveFailed") });
  }
  const { preset: _preset, created: _created, ...query } = router.currentRoute.value.query;
  await router.replace({ query });
};

const toggleHelpSection = async () => {
  isHelpOpen.value = !isHelpOpen.value;

  await nextTick();
  await nextTick();

  permissionJsonEditorRef.value.resetEditorLayout();
};
</script>
