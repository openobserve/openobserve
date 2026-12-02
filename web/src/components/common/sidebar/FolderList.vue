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
  <!-- Fragment root (dialogs are siblings), so consumer attrs must be bound explicitly. -->
  <div
    v-bind="$attrs"
    class="bg-surface-panel flex flex-col"
    :class="mobileRail ? '' : 'border-border-default h-full border-e pb-1'"
  >
    <div
      v-if="mobileRail"
      class="flex items-center justify-between gap-1 py-1 ps-1.5 pe-1.5"
      data-drawer-anchor="folder-list"
    >
      <OButton
        variant="ghost"
        size="sm"
        data-test="folder-list-mobile-toggle"
        @click="mobileDrawerOpen = true"
      >
        <template #icon-left
          ><OIcon :name="publicLinksActive ? 'language' : 'folder-outline'" size="sm"
        /></template>
        <OTruncatedText class="max-w-52">{{
          activeFolderName || t(folderKey(type, "dashboard.folders"))
        }}</OTruncatedText>
      </OButton>
      <OButton
        variant="ghost"
        size="icon"
        icon-left="add"
        :aria-label="t(folderKey(type, 'common.addFolder'))"
        @click.stop="addFolder"
        data-test="dashboard-new-folder-btn"
      >
        <OTooltip :content="t(folderKey(type, 'common.addFolder'))" />
      </OButton>
    </div>
    <component
      :is="mobileRail ? 'ODrawer' : 'div'"
      v-bind="railWrapperProps"
      :class="mobileRail ? undefined : 'contents'"
    >
      <div class="flex min-h-0 flex-col" :class="mobileRail ? 'h-full' : 'flex-1'">
        <div class="folder-header bg-transparent">
          <div
            v-if="!mobileRail"
            class="text-text-heading ps-page-edge flex items-center justify-between gap-2 py-1.5 pe-1.5 text-sm font-semibold"
          >
            {{ t(folderKey(type, "dashboard.folders")) }}
            <div>
              <OButton
                variant="ghost"
                size="icon"
                icon-left="add"
                :aria-label="t(folderKey(type, 'common.addFolder'))"
                @click.stop="addFolder"
                data-test="dashboard-new-folder-btn"
              >
                <OTooltip :content="t(folderKey(type, 'common.addFolder'))" />
              </OButton>
            </div>
          </div>
          <!-- Search Input -->
          <div class="px-1 pb-1.5" :class="mobileRail ? 'pt-1' : ''">
            <OSearchInput
              v-model="searchQuery"
              data-test="folder-search"
              :placeholder="t(folderKey(type, 'dashboard.searchFolder'))"
              clearable
              class="w-full"
            />
          </div>
        </div>
        <div
          class="folders-tabs flex-1 overflow-y-auto px-1"
          :aria-busy="folderListBusy ? 'true' : undefined"
        >
          <div
            v-if="showSkeleton"
            class="flex flex-col gap-1 py-0.5"
            aria-hidden="true"
            data-test="folder-list-skeleton"
          >
            <div
              v-for="(width, i) in SKELETON_WIDTHS"
              :key="i"
              class="flex min-h-6 items-center gap-1.5 px-2"
            >
              <OSkeleton type="rect" class="rounded-default size-4 shrink-0" />
              <OSkeleton type="text" class="h-3" :class="width" />
            </div>
          </div>
          <OTabs
            v-else-if="!folderListBusy"
            :class="ENTER_FADE"
            orientation="vertical"
            dense
            :model-value="hideActive ? '' : activeFolderId"
            data-test="dashboards-folder-tabs"
            @update:model-value="(v) => (activeFolderId = String(v))"
          >
            <OTab
              v-for="tab in filteredTabs"
              :key="tab.folderId"
              :name="tab.folderId"
              class="test-class min-h-6"
              :data-test="`dashboard-folder-tab-${tab.folderId}`"
              @click="onTabClick(tab.folderId)"
            >
              <div
                class="folder-item group/row flex min-h-6 w-full flex-nowrap items-center gap-1.5"
                :data-test="`dashboard-folder-tab-name-${tab.name}`"
              >
                <!-- Fixed-width icon slot. Always rendered, so every folder name
                 starts on the same x-position whether or not it has an icon. -->
                <FolderIcon
                  :token="iconFor(tab)"
                  :favorite="tab.folderId === FAVORITES_FOLDER_ID"
                  :icon="isPublicTab(tab) ? 'language' : undefined"
                  :data-test="`dashboard-folder-icon-${tab.name}`"
                />
                <OTruncatedText
                  class="folder-name flex-1 text-left"
                  :data-test="`dashboard-folder-name-${tab.name}`"
                  >{{ tab.name }}</OTruncatedText
                >
                <OBetaBadge v-if="isPublicTab(tab)" class="shrink-0" />
                <!-- Kept in flow rather than overlaid: an overlay needs a backdrop
                 matching the row, and OTab only paints a hover background on
                 INACTIVE tabs, so it would read wrong on the open folder. -->
                <div
                  v-if="tab.folderId.toLowerCase() != 'default' && !isPseudoFolder(tab.folderId)"
                  class="hidden shrink-0 items-center group-hover/row:flex has-[[data-state=open]]:flex max-md:flex"
                  @click="isMobile && $event.stopPropagation()"
                >
                  <ODropdown side="bottom" align="start">
                    <template #trigger>
                      <OButton
                        :aria-label="t('common.moreActions')"
                        size="icon"
                        variant="ghost"
                        icon-left="more-vert"
                        class="h-5 w-5"
                        data-test="dashboard-more-icon"
                      >
                        <OTooltip :content="t('common.moreActions')" />
                      </OButton>
                    </template>
                    <ODropdownItem
                      data-test="dashboard-edit-folder-icon"
                      @select="editFolder(tab.folderId)"
                    >
                      <template #icon-left>
                        <OIcon name="edit" size="xs" />
                      </template>
                      {{ t("common.edit") }}
                    </ODropdownItem>
                    <ODropdownItem
                      variant="destructive"
                      data-test="dashboard-delete-folder-icon"
                      @select="showDeleteFolderDialogFn(tab.folderId, tab.name)"
                    >
                      <template #icon-left>
                        <OIcon name="delete" size="xs" />
                      </template>
                      {{ t("common.delete") }}
                    </ODropdownItem>
                  </ODropdown>
                </div>
              </div>
            </OTab>
          </OTabs>
        </div>
      </div>
    </component>
  </div>
  <AddFolder
    v-model:open="showAddFolderDialog"
    @update:modelValue="updateFolderList"
    :edit-mode="isFolderEditMode"
    :folder-id="selectedFolderToEdit ?? 'default'"
    :type="type"
  />
  <ConfirmDialog
    :title="t(folderKey(type, 'dashboard.deleteFolder'))"
    data-test="dashboard-confirm-delete-folder-dialog"
    :message="type === 'fleets' ? t(folderKey(type, 'dashboard.deleteFolderMessage')) : undefined"
    :message-keypath="type === 'fleets' ? undefined : 'dashboard.deleteFolderMessage'"
    :message-name="selectedFolderDeleteName"
    :confirm-text="deleteConfirmText"
    :ok-label="type === 'fleets' ? t('common.delete') : undefined"
    ok-variant="destructive"
    :focus-cancel="type === 'fleets'"
    @update:ok="deleteFolder"
    @update:cancel="confirmDeleteFolderDialog = false"
    v-model="confirmDeleteFolderDialog"
  />
</template>

<script lang="ts">
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
// @ts-nocheck
import { computed, defineComponent, onMounted, ref, watch } from "vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { ENTER_FADE } from "@/lib/styles/motion";
import useBreakpoint from "@/composables/useBreakpoint";
import { useStore } from "vuex";
import { useI18nTyped, raw } from "@/types/i18n";
import { folderKey } from "./folderTerms";

import { useRouter } from "vue-router";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import { deleteFolderByIdByType, getFoldersListByType } from "@/utils/commons";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import FolderIcon from "./FolderIcon.vue";
import AddFolder from "./AddFolder.vue";
import useNotifications from "@/composables/useNotifications";
import { FAVORITES_FOLDER_ID } from "@/composables/useFavoriteDashboards";
import { PUBLIC_LINKS_FOLDER_ID, isPseudoFolder } from "@/utils/dashboard/pseudoFolders";
import OBetaBadge from "@/lib/core/Badge/OBetaBadge.vue";
import { useFolderIcons } from "@/composables/useFolderIcons";
import { selectSyntheticsFolder } from "@/utils/synthetics/selectFolder";
import { useReo } from "@/services/reodotdev_analytics";

export default defineComponent({
  name: "FolderList",
  inheritAttrs: false,
  components: {
    OTooltip,
    OIcon,
    FolderIcon,
    OBetaBadge,
    ConfirmDialog,
    AddFolder,
    OTabs,
    OTab,
    OSkeleton,
    OButton,
    OSearchInput,
    ODrawer,
    ODropdown,
    ODropdownItem,
    OTruncatedText,
  },
  props: {
    type: {
      type: String,
      default: "alerts",
    },
    // Dashboards-only: prepends a fixed "Favorites" pseudo-folder entry at
    // the top of the rail. Alerts/Reports keep the plain folder list.
    showFavorites: {
      type: Boolean,
      default: false,
    },
    // Dashboards-only: a fixed "Public dashboards" entry under Favorites.
    showPublicDashboards: {
      type: Boolean,
      default: false,
    },
    // Off when the rail already lives inside another drawer (OPageLayout #sidebar), or the triggers double-wrap.
    drawerOnMobile: {
      type: Boolean,
      default: true,
    },
    // The owner is listing every folder, so none reads as the open one; the active id is kept for its return.
    hideActive: {
      type: Boolean,
      default: false,
    },
  },
  emits: ["update:folders", "update:activeFolderId", "folders-loaded"],
  setup(props, { emit }) {
    const store = useStore();
    const { t } = useI18nTyped();
    const { showPositiveNotification, showErrorNotification } = useNotifications();
    const activeFolderId = ref("");
    const { isMobile } = useBreakpoint();
    const mobileDrawerOpen = ref(false);
    const mobileRail = computed(() => isMobile.value && props.drawerOnMobile);
    const railWrapperProps = computed(() =>
      mobileRail.value
        ? {
            open: mobileDrawerOpen.value,
            side: "left",
            size: "sm",
            bleed: true,
            title: t(folderKey(props.type, "dashboard.folders")),
            anchor: '[data-drawer-anchor="folder-list"]',
            "onUpdate:open": (v: boolean) => (mobileDrawerOpen.value = v),
          }
        : {},
    );
    const activeFolderName = computed(() =>
      props.hideActive
        ? ""
        : (filteredTabs.value.find((f: any) => f.folderId === activeFolderId.value)?.name ?? ""),
    );
    const publicLinksActive = computed(
      () => !props.hideActive && activeFolderId.value === PUBLIC_LINKS_FOLDER_ID,
    );
    const isPublicTab = (tab: { folderId: string }) => tab.folderId === PUBLIC_LINKS_FOLDER_ID;
    const showAddFolderDialog = ref(false);
    const isFolderEditMode = ref(false);
    const selectedFolderToEdit = ref(null);
    const selectedFolderDelete = ref(null);
    const selectedFolderDeleteName = ref("");
    const confirmDeleteFolderDialog = ref(false);
    // A fleet holds collectors and their desired version, so deleting one asks for its name.
    const deleteConfirmText = computed(() => {
      if (props.type !== "fleets") return undefined;
      const folders = store.state.organizationData.foldersByType[props.type] ?? [];
      const name = folders.find((f: any) => f.folderId === selectedFolderDelete.value)?.name;
      return name || selectedFolderDelete.value || undefined;
    });
    const searchQuery = ref("");
    const { track } = useReo();
    const { iconFor } = useFolderIcons();

    const router = useRouter();

    const fallbackFolder = (urlFolder?: string) =>
      props.type === "synthetics"
        ? (selectSyntheticsFolder(
            store.state.organizationData.foldersByType.synthetics ?? [],
            urlFolder,
          ) ?? "")
        : urlFolder || "default";

    const SKELETON_WIDTHS = ["w-20", "w-28", "w-24", "w-32", "w-16", "w-24"];
    const foldersLoading = ref(true);
    const hasFolders = computed(
      () => (store.state.organizationData.foldersByType[props.type] ?? []).length > 0,
    );
    // Cached folders show at once while they refresh; the skeleton is only for a cold, slow fetch.
    const folderListBusy = computed(() => foldersLoading.value && !hasFolders.value);
    const showSkeleton = useDelayedFlag(() => folderListBusy.value, 150);

    onMounted(async () => {
      // A folder-list 403 must not strand the folder selection below.
      await getFoldersListByType(store, props.type)
        .then(() => emit("folders-loaded"))
        .catch(() => null)
        .finally(() => {
          foldersLoading.value = false;
        });
      const urlFolder = router.currentRoute.value.query.folder as string | undefined;
      if (urlFolder) {
        activeFolderId.value = fallbackFolder(urlFolder);
      } else if (!props.showFavorites) {
        activeFolderId.value = fallbackFolder();
      }
      // With showFavorites, the owning view decides the landing folder
      // (favorites-first) and pushes it to the route; self-assigning
      // "default" here would race that decision and clobber it. The route
      // watcher below selects the tab once the owner has pushed.
    });

    watch(
      () => router.currentRoute.value.query.folder as string | undefined,
      (newVal) => {
        activeFolderId.value = fallbackFolder(newVal);
      },
    );
    const addFolder = () => {
      isFolderEditMode.value = false;
      showAddFolderDialog.value = true;
      track("Button Click", {
        button: "Add Folder",
        page: "Folders",
      });
    };

    const updateFolderList = async (folders: any) => {
      showAddFolderDialog.value = false;
      isFolderEditMode.value = false;
      emit("update:folders", folders);
    };
    const showDeleteFolderDialogFn = (folderId: any, folderName = "") => {
      selectedFolderDelete.value = folderId;
      selectedFolderDeleteName.value = folderName;
      confirmDeleteFolderDialog.value = true;
    };

    const deleteFolder = async () => {
      if (selectedFolderDelete.value) {
        try {
          //delete folder
          await deleteFolderByIdByType(store, selectedFolderDelete.value, props.type);

          //check activeFolderId to be deleted
          if (activeFolderId.value === selectedFolderDelete.value)
            activeFolderId.value = fallbackFolder();

          showPositiveNotification(
            t(folderKey(props.type, "toastMessages.sidebar.folderDeletedSuccessfully")),
            {
              timeout: 2000,
            },
          );
        } catch (err) {
          const e = err as { response?: { data?: { message?: string } }; message?: string };
          showErrorNotification(
            raw(
              e?.response?.data?.message ||
                e?.message ||
                t(folderKey(props.type, "toastMessages.sidebar.folderDeletionFailed")),
            ),
            {
              timeout: 2000,
            },
          );
        } finally {
          confirmDeleteFolderDialog.value = false;
        }
      }
    };

    const editFolder = (folderId: any) => {
      selectedFolderToEdit.value = folderId;
      isFolderEditMode.value = true;
      showAddFolderDialog.value = true;
    };

    watch(
      () => activeFolderId.value,
      (newVal) => {
        emit("update:activeFolderId", newVal);
      },
    );

    // The v-model watcher above only fires on CHANGE. Clicking the folder that
    // is already active must still notify the parent (e.g. the dashboards list
    // leaves its favorites view on any folder pick), so re-emit for that case.
    // Consumers treat the event as idempotent.
    const onTabClick = (folderId: string) => {
      if (folderId === activeFolderId.value) {
        emit("update:activeFolderId", folderId);
      }
      mobileDrawerOpen.value = false;
    };

    const filteredTabs = computed(() => {
      const folders = store.state.organizationData.foldersByType[props.type] ?? [];
      // The Favorites pseudo-folder sits above everything, including Default,
      // and participates in the folder search like any other entry.
      const tabs = props.showFavorites
        ? [{ folderId: FAVORITES_FOLDER_ID, name: t("dashboard.favorites") }, ...folders]
        : folders;
      const matching =
        !searchQuery.value || searchQuery.value == ""
          ? tabs
          : tabs.filter((tab: { name: string }) =>
              tab.name.toLowerCase().includes(searchQuery.value.toLowerCase()),
            );
      // Public dashboards is a page, not a folder, so the folder search never hides it.
      if (!props.showPublicDashboards) return matching;
      const publicTab = {
        folderId: PUBLIC_LINKS_FOLDER_ID,
        name: t("dashboard.publicLinks.pageTitle"),
      };
      const favIndex = matching.findIndex((tab: any) => tab.folderId === FAVORITES_FOLDER_ID);
      return [...matching.slice(0, favIndex + 1), publicTab, ...matching.slice(favIndex + 1)];
    });

    return {
      SKELETON_WIDTHS,
      ENTER_FADE,
      folderListBusy,
      showSkeleton,
      isMobile,
      mobileDrawerOpen,
      mobileRail,
      railWrapperProps,
      activeFolderName,
      t,
      activeFolderId,
      showAddFolderDialog,
      isFolderEditMode,
      selectedFolderToEdit,
      addFolder,
      updateFolderList,
      store,
      deleteFolder,
      selectedFolderDelete,
      selectedFolderDeleteName,
      confirmDeleteFolderDialog,
      deleteConfirmText,
      showDeleteFolderDialogFn,
      editFolder,
      filteredTabs,
      searchQuery,
      onTabClick,
      iconFor,
      folderKey,
      FAVORITES_FOLDER_ID,
      publicLinksActive,
      isPublicTab,
      isPseudoFolder,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:OTabs): targets OTabs' internal rendered DOM (.o-tabs,
   .o-tab) which is a child component and never receives this component's scope
   id — reached via :deep(). Not expressible as template utilities. */
.folders-tabs :deep(.o-tabs) {
  height: auto !important;
  max-height: none !important;
}

.folders-tabs :deep(.o-tabs--vertical) {
  margin: 0;
}

/* Horizontal padding is deliberately NOT set here — OTab's vertical variant
   derives it from --spacing-page-edge so the rail lines up with the page
   header. Overriding it here is what used to push these rows out of line. */
.folders-tabs :deep(.o-tabs--vertical .o-tab) {
  justify-content: flex-start;
  border-radius: 0.5rem;
  /* No forced capitalize — folder names render as authored. Weight 500
     (record-name weight), not 600, so the list reads calm. Active state is
     inherited from OTab vertical (tint bg + primary text) so the folder rail
     matches the IAM/Settings rails exactly. */
  font-weight: 500;
}
</style>
