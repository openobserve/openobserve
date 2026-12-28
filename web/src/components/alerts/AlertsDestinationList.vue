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
  <div class="flex h-full flex-col p-0">
    <OPageLayout
      overflow-first
      bleed
      v-if="!showDestinationEditor && !showImportDestination"
      :title="t('alerts.header')"
      title-data-test="alert-destinations-list-title"
      icon="shield-alert-outline"
      :subtitle="t('alerts.subtitle')"
      tabs-below
    >
      <template #header-tabs>
        <AlertSectionTabs />
      </template>

      <template #actions>
        <OButton
          data-test="alert-destination-list-add-alert-btn"
          variant="primary"
          size="sm"
          :disabled="!templates.length"
          :aria-label="
            destinationDrafts.hasNew
              ? t('common.editorDraft.newDot', { label: t('alert_destinations.add') })
              : undefined
          "
          @click="editDestination(null)"
          >{{ t(`alert_destinations.add`) }}
          <EditorDraftDot
            v-if="destinationDrafts.hasNew"
            :saved-at="destinationDrafts.savedAt(null)"
            corner
            data-test="alert-destination-list-add-draft-dot"
        /></OButton>
      </template>
      <template #actions-overflow>
        <OButton
          variant="outline"
          size="sm"
          @click="importDestination"
          data-test="destination-import"
          icon-left="file-import"
          >{{ t(`dashboard.import`) }}</OButton
        >
      </template>

      <div class="bg-card-glass-bg min-h-0 flex-1">
        <OTable
          ref="oTableRef"
          data-test="alert-destinations-list-table"
          :data="visibleRows"
          :columns="columns"
          row-key="name"
          :loading="loading"
          :forbidden="forbidden"
          :selected-ids="selectedDestinationIds"
          selection="multiple"
          pagination="client"
          :page-size="pageSize"
          :page-size-options="[5, 10, 20, 50, 100]"
          :current-page="currentPage"
          @update:page-size="pageSize = $event"
          sorting="client"
          :sort-by="sortBy"
          :sort-order="sortOrder"
          @update:sort-by="sortBy = $event"
          @update:sort-order="sortOrder = $event"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="settings-alert-destinations"
          show-index
          :show-global-filter="false"
          @update:selected-ids="handleSelectedIdsUpdate"
          @update:current-page="onPageChange"
        >
          <template #toolbar>
            <div class="flex flex-1 items-center gap-2 max-md:contents">
              <OToggleGroup
                mobile-dropdown
                :model-value="activeTab"
                @update:model-value="
                  (v) => {
                    activeTab = v as 'all' | 'prebuilt' | 'custom';
                  }
                "
                data-test="destination-list-tabs"
              >
                <OToggleGroupItem value="all" size="sm" data-test="destination-tab-all">
                  <template #icon-left><OIcon name="format-list-bulleted" size="sm" /></template>
                  {{ t("alert_destinations.filterAll") }}
                </OToggleGroupItem>
                <OToggleGroupItem value="prebuilt" size="sm" data-test="destination-tab-prebuilt">
                  <template #icon-left><OIcon name="auto-awesome" size="sm" /></template>
                  {{ t("alert_destinations.filterPrebuilt") }}
                </OToggleGroupItem>
                <OToggleGroupItem value="custom" size="sm" data-test="destination-tab-custom">
                  <template #icon-left><OIcon name="settings" size="sm" /></template>
                  {{ t("alert_destinations.filterCustom") }}
                </OToggleGroupItem>
              </OToggleGroup>
              <OSearchInput
                v-model="filterQuery"
                data-test="destination-list-search-input"
                class="min-w-0 flex-1 max-md:min-w-32"
                :placeholder="t('alert_destinations.search')"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              shortcut-id="alertDestinationsRefresh"
              data-test="alert-destinations-list-refresh-btn"
              @click="refreshDestinations"
            />
          </template>

          <template #selection-actions>
            <OButton
              data-test="destination-list-delete-destinations-btn"
              variant="outline-destructive"
              size="sm"
              :loading="bulkDeleteLoading"
              @click="openBulkDeleteDialog"
            >
              <template #icon-left>
                <OIcon name="delete" size="sm" />
              </template>
              {{ t("common.delete") }}
            </OButton>
          </template>

          <template #empty>
            <OEmptyState
              v-if="loadFailed"
              size="hero"
              preset="load-error"
              data-test="alert-destinations-load-error"
              @action="refreshDestinations"
            />
            <OEmptyState
              v-else
              size="hero"
              preset="no-alert-destinations"
              :filtered="!!filterQuery"
              :actions="[
                {
                  id: 'create',
                  icon: 'add',
                  titleKey: 'emptyState.noAlertDestinations.action',
                  descriptionKey: 'emptyState.noAlertDestinations.actionDesc',
                },
                {
                  id: 'import',
                  icon: 'upload-file',
                  titleKey: 'emptyState.noAlertDestinations.import',
                  descriptionKey: 'emptyState.noAlertDestinations.importDesc',
                },
              ]"
              @action="
                (id) =>
                  id === 'clear-filters'
                    ? (filterQuery = '')
                    : id === 'import'
                      ? importDestination()
                      : templates.length && editDestination(null)
              "
            />
          </template>

          <template #cell-name="{ row }">
            <div class="flex min-w-0 items-center gap-2">
              <OTruncatedText>{{ row.name }}</OTruncatedText>
              <EditorDraftDot
                v-if="destinationDrafts.ids.has(row.name)"
                :saved-at="destinationDrafts.savedAt(row.name)"
                :data-test="`alert-destination-list-${row.name}-draft-dot`"
              />
            </div>
          </template>

          <template #cell-template="{ row }">
            <div
              v-if="row.template"
              class="flex min-w-0 items-center gap-2"
              :data-test="`destination-template-${row.name}`"
            >
              <OTruncatedText>{{ row.template }}</OTruncatedText>
              <OTag
                v-if="isDefaultPrebuiltTemplate(row)"
                :data-test="`destination-template-default-badge-${row.name}`"
                type="templateDefaultFlag"
                value="default"
                class="flex-shrink-0"
              />
            </div>
            <span v-else class="text-text-secondary">—</span>
          </template>

          <template #cell-url="{ row }">
            <OTruncatedText v-if="isSlackApp(row)" :data-test="`destination-channel-${row.name}`">{{
              slackChannelLabel(row)
            }}</OTruncatedText>
            <OTruncatedText v-else :tooltip="false">{{ destinationUrl(row) }}</OTruncatedText>
          </template>

          <template #cell-type="{ row }">
            <div v-if="isSlackApp(row)" class="flex flex-col items-start gap-1">
              <div class="flex items-center gap-2">
                <OTag
                  :data-test="`destination-type-badge-slack-app-${row.name}`"
                  type="destinationKind"
                  value="prebuilt"
                  >{{ t("slackApp.destination.appTile", { product: slackProduct }) }}</OTag
                >
                <OTag
                  :data-test="`destination-type-two-way-${row.name}`"
                  variant="success-soft"
                  size="sm"
                  :label="t('slackApp.destination.twoWay')"
                />
              </div>
              <OButton
                v-if="row.previous_webhook"
                variant="ghost-primary"
                size="xs"
                icon-left="undo"
                :loading="switchPending.has(row.name)"
                :data-test="`destination-switch-back-${row.name}`"
                @click="askSwitchBack(row)"
                >{{ t("slackApp.destination.switchBack") }}</OButton
              >
            </div>
            <div v-else-if="isSlackWebhook(row)" class="flex flex-col items-start gap-1">
              <div class="flex items-center gap-2">
                <OTag
                  :data-test="`destination-type-badge-slack-webhook-${row.name}`"
                  type="destinationKind"
                  value="prebuilt"
                  >{{ t("slackApp.destination.webhookTile", { product: slackProduct }) }}</OTag
                >
                <OIcon
                  name="auto-awesome"
                  size="sm"
                  :title="t('alerts.prebuiltDestination', { type: slackProduct })"
                />
              </div>
              <OButton
                v-if="switchInstallation(row)"
                variant="ghost-primary"
                size="xs"
                icon-left="sync"
                :loading="switchPending.has(row.name)"
                :data-test="`destination-switch-to-app-${row.name}`"
                @click="switchToApp(row)"
                >{{ t("slackApp.destination.switchToApp", { product: slackProduct }) }}</OButton
              >
            </div>
            <div v-else class="flex items-center gap-2">
              <template v-if="getPrebuiltTypeName(row)">
                <OTag
                  :data-test="`destination-type-badge-${getPrebuiltTypeName(row)?.toLowerCase()}`"
                  type="destinationKind"
                  value="prebuilt"
                  >{{ getPrebuiltTypeName(row) }}</OTag
                >
                <OIcon
                  name="auto-awesome"
                  size="sm"
                  :title="t('alerts.prebuiltDestination', { type: getPrebuiltTypeName(row) })"
                />
              </template>
              <template v-else>
                <OTag
                  data-test="destination-type-badge-custom"
                  type="destinationKind"
                  value="custom"
                  >{{ getCustomDestinationLabel(row) }}</OTag
                >
                <OIcon name="settings" size="sm" :title="getCustomDestinationLabel(row)" />
              </template>
            </div>
          </template>

          <template #cell-actions="{ row }">
            <div class="flex items-center justify-center gap-1">
              <OButton
                data-test="destination-export"
                data-row-action="export"
                variant="ghost"
                size="icon-xs-sq"
                class="max-md:hidden"
                :title="t('alert_destinations.exportDestination')"
                @click.stop="exportDestination(row)"
              >
                <OIcon name="download" size="sm" />
              </OButton>
              <OButton
                :data-test="`alert-destination-list-${row.name}-update-destination`"
                data-row-action="edit"
                variant="ghost"
                size="icon-xs-sq"
                class="max-md:hidden"
                :title="t('alert_destinations.edit')"
                @click="editDestination(row)"
              >
                <OIcon name="edit" size="sm" />
              </OButton>
              <OButton
                :data-test="`alert-destination-list-${row.name}-delete-destination`"
                data-row-action="delete"
                variant="ghost"
                size="icon-xs-sq"
                class="max-md:hidden"
                :title="t('alert_destinations.delete')"
                :loading="deletingDestinations.has(row.name)"
                @click="conformDeleteDestination(row)"
              >
                <OIcon name="delete" size="sm" />
              </OButton>
              <ODropdown side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :aria-label="t('common.moreActions')"
                    icon-left="more-vert"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="md:hidden"
                    data-test="alert-destination-list-row-more-actions"
                    @click.stop
                  />
                </template>
                <ODropdownItem
                  icon-left="download"
                  class="md:hidden"
                  data-test="destination-export-menu"
                  @select="exportDestination(row)"
                >
                  <span>{{ t("alert_destinations.exportDestination") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  icon-left="edit"
                  class="md:hidden"
                  :data-test="`alert-destination-list-${row.name}-update-destination-menu`"
                  @select="editDestination(row)"
                >
                  <span>{{ t("alert_destinations.edit") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  icon-left="delete"
                  variant="destructive"
                  class="md:hidden"
                  :data-test="`alert-destination-list-${row.name}-delete-destination-menu`"
                  @select="conformDeleteDestination(row)"
                >
                  <span>{{ t("alert_destinations.delete") }}</span>
                </ODropdownItem>
              </ODropdown>
            </div>
          </template>

          <template #cell-used_by="{ row }">
            <DependencyUsageCell
              :graph="depGraph"
              :focus="{ kind: 'destination', name: row.name }"
              @deleted="onDependencyDeleted"
            />
          </template>
        </OTable>
      </div>
    </OPageLayout>
    <div v-else-if="showDestinationEditor && !showImportDestination" class="min-h-0 flex-1">
      <AddDestination
        :is-alerts="true"
        :destination="editingDestination"
        :templates="templates"
        @cancel:hideform="toggleDestinationEditor"
        @get:destinations="refreshDestinations"
      />
    </div>
    <div v-else class="min-h-0 flex-1">
      <ImportDestination
        :destinations="destinations"
        :templates="templates"
        @update:destinations="refreshDestinations"
      />
    </div>

    <ConfirmDialog
      :title="t('alert_destinations.deleteDestinationTitle')"
      message-keypath="alert_destinations.deleteDestinationMessage"
      :message-name="confirmDelete.data?.name"
      ok-variant="destructive"
      @update:ok="deleteDestination"
      @update:cancel="cancelDeleteDestination"
      v-model="confirmDelete.visible"
    />

    <ConfirmDialog
      :title="t('slackApp.destination.switchBackTitle')"
      message-keypath="slackApp.destination.switchBackMessage"
      :message-name="switchBackTarget?.name"
      :ok-label="t('slackApp.destination.switchBack')"
      data-test="switch-back-confirm"
      @update:ok="switchBack"
      @update:cancel="switchBackTarget = null"
      v-model="switchBackConfirmVisible"
    />

    <ConfirmDialog
      :title="t('alert_destinations.deleteDestinationsTitle')"
      :message="t('alerts.confirmDeleteDestinations', { count: selectedDestinations.length })"
      ok-variant="destructive"
      @update:ok="bulkDeleteDestinations"
      @update:cancel="confirmBulkDelete = false"
      v-model="confirmBulkDelete"
    />
  </div>
</template>
<script lang="ts">
import { bulkDeleteDestinationsMutation } from "@/services/alert_destination.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { isAuthzOutageError } from "@/utils/authzOutage";
import { destinationKeys } from "@/services/alert_destination.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import {
  ref,
  onBeforeMount,
  onBeforeUnmount,
  onActivated,
  watch,
  defineComponent,
  onMounted,
  computed,
} from "vue";
import { blockPaletteCreateWhile } from "@/utils/paletteIntent";
import type { Ref } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { getImageURL } from "@/utils/zincutils";
import AddDestination from "./AddDestination.vue";
import destinationService from "@/services/alert_destination";
import { templatesQuery } from "@/services/alert_templates.queries";
import { useStore } from "vuex";
import ConfirmDialog from "../ConfirmDialog.vue";
import { useRouter, useRoute } from "vue-router";
import { useListViewState } from "@/composables/useListViewState";
import type { DestinationPayload } from "@/ts/interfaces";
import { usePrebuiltDestinations } from "@/composables/usePrebuiltDestinations";
import type { Template } from "@/ts/interfaces/index";

import ImportDestination from "./ImportDestination.vue";
import DependencyUsageCell from "./DependencyUsageCell.vue";
import useDependencyGraph, {
  invalidateDependencyGraphCache,
  applyDependencyDeletion,
  depNodeId,
} from "@/composables/alerts/useDependencyGraph";
import type { DepNodeKind } from "@/composables/alerts/useDependencyGraph";
import { useReo } from "@/services/reodotdev_analytics";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import AlertSectionTabs from "@/components/alerts/AlertSectionTabs.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { COL } from "@/lib/core/Table/OTable.types";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { slackInstallationsQuery } from "@/services/slack.queries";
import { readSlackOrgConfig } from "@/utils/slackSettings";
import { useOncallRoomNames, useSlackAppSwitch } from "@/composables/slack/useSlackAppSwitch";
import {
  isSlackAppDestination,
  isSlackWebhookDestination,
  slackWebhookTarget,
  withoutSlackAppReview,
  type SlackAppDestination,
} from "@/utils/slackAppDestination";

interface ConformDelete {
  visible: boolean;
  data: any;
}
export default defineComponent({
  name: "PageAlerts",
  components: {
    OIcon,
    ORefreshButton,
    AddDestination,
    OEmptyState,
    ConfirmDialog,
    ImportDestination,
    OButton,
    ODropdown,
    ODropdownItem,
    OSearchInput,
    OTag,
    OTruncatedText,
    OTable,
    OToggleGroup,
    OToggleGroupItem,
    OPageLayout,
    AlertSectionTabs,
    DependencyUsageCell,
    EditorDraftDot,
  },
  setup() {
    const store = useStore();
    const editingDestination: Ref<DestinationPayload | null> = ref(null);
    const { t } = useI18nTyped();
    const { graph: depGraph, loadGraph: loadDepGraph } = useDependencyGraph();
    const { track } = useReo();
    const destinationDrafts = useEditorDraftIds("alert_destination");

    const { detectPrebuiltType, availableTypes } = usePrebuiltDestinations();

    const slackProduct = raw("Slack");
    const slackEnabled = computed(() => readSlackOrgConfig(store.state.zoConfig).enabled);
    const slackOrg = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
    const slackInstallations = useQuery(() =>
      Object.assign(slackInstallationsQuery(slackOrg.value, { silentForbidden: true }), {
        enabled: slackEnabled.value && !!slackOrg.value,
      }),
    );
    const workspaces = computed(() =>
      (slackInstallations.data.value?.installations ?? []).filter(
        (i) => i.status !== "revoked" && i.status !== "pending",
      ),
    );
    const isSlackApp = (row: any): boolean => isSlackAppDestination(row);
    const isSlackWebhook = (row: any): boolean => isSlackWebhookDestination(row);
    const slackChannelLabel = (row: any) =>
      t("slackApp.destination.channelInWorkspace", {
        channel: raw(row.channel_name || row.channel_id),
        workspace: raw(workspaces.value.find((i) => i.id === row.installation_id)?.team_name ?? ""),
      });
    const switchInstallation = (row: any): string | null => {
      const target = slackWebhookTarget(row);
      if (!target.channelId || oncallRooms.value.has(row.name)) return null;
      return workspaces.value.find((i) => i.team_id === target.teamId)?.id ?? null;
    };
    const { pending: switchPending, switchOne, switchBack: switchBackOne } = useSlackAppSwitch();
    const switchToApp = async (row: any) => {
      const installationId = switchInstallation(row);
      if (installationId && (await switchOne(row, installationId))) refreshDestinations();
    };
    const switchBackTarget = ref<SlackAppDestination | null>(null);
    const switchBackConfirmVisible = ref(false);
    const askSwitchBack = (row: SlackAppDestination) => {
      switchBackTarget.value = row;
      switchBackConfirmVisible.value = true;
    };
    const switchBack = async () => {
      const row = switchBackTarget.value;
      switchBackTarget.value = null;
      if (row && (await switchBackOne(row))) refreshDestinations();
    };

    // Email destinations store recipients in emails[], not url. Method is HTTP-only.
    const destinationUrl = (row: DestinationPayload): string => {
      if (row.type === "email") return (row.emails ?? []).join(", ");
      if (isSlackAppDestination(row)) return `#${(row as any).channel_name ?? ""}`;
      return row.url ?? "";
    };
    const destinationMethod = (row: DestinationPayload): string =>
      row.type === "email" || isSlackAppDestination(row) ? "" : (row.method ?? "").toUpperCase();

    const columns: OTableColumnDef[] = [
      {
        id: "name",
        header: t("alert_destinations.name"),
        accessorKey: "name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 320,
        meta: { align: "left", flex: true },
      },
      {
        id: "type",
        header: t("common.type"),
        accessorKey: "type",
        sortable: true,
        resizable: true,
        hideable: true,
        size: 170,
        meta: { align: "left" },
      },
      {
        id: "url",
        header: slackEnabled.value
          ? t("alert_destinations.urlRecipientsChannel")
          : t("alert_destinations.urlOrRecipients"),
        accessorFn: destinationUrl,
        resizable: true,
        hideable: true,
        size: COL.url,
        // A webhook URL is its own secret: anyone holding it can post to the channel.
        meta: { align: "left", cellOverflowTooltip: false },
      },
      {
        id: "template",
        header: t("alert_destinations.template"),
        accessorKey: "template",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.template,
        meta: { align: "left" },
      },
      {
        id: "method",
        header: t("alert_destinations.method"),
        accessorFn: destinationMethod,
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.method,
        meta: { align: "left" },
      },
      {
        id: "used_by",
        header: t("alert_dependencies.usedByColumn"),
        cell: " ",
        sortable: false,
        resizable: true,
        hideable: true,
        size: 200,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("alert_destinations.actions"),
        isAction: true,
        pinned: "right",
        size: 130,
        meta: { align: "center", actionCount: 3 },
      },
    ];
    const destinations: Ref<DestinationPayload[]> = ref([]);
    const hasSlackWebhooks = computed(
      () => slackEnabled.value && destinations.value.some((d: any) => isSlackWebhookDestination(d)),
    );
    const oncallRooms = useOncallRoomNames(hasSlackWebhooks);
    const templates: Ref<Template[]> = ref([{ name: "test", body: "", type: "http" }]);
    const confirmDelete: Ref<ConformDelete> = ref({
      visible: false,
      data: null,
    });
    const confirmBulkDelete = ref<boolean>(false);
    const bulkDeleteLoading = ref(false);
    const selectedDestinations = ref<any[]>([]);
    const showDestinationEditor = ref(false);
    const showImportDestination = ref(false);
    const router = useRouter();
    const route = useRoute();
    const viewState = useListViewState("alertDestinations", {
      filterQuery: "",
      tab: "all" as "all" | "prebuilt" | "custom",
      pageSize: 20,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
    });
    const filterQuery = ref(viewState.filterQuery);
    const pageSize = ref(viewState.pageSize);
    const sortBy = ref(viewState.sortBy);
    const sortOrder = ref<"asc" | "desc">(viewState.sortOrder);
    const deletingDestinations = ref(new Set<string>());
    const oTableRef: any = ref(null);

    // URL-synced so returning from add/edit/import (Back/Update/Cancel) lands on the same page instead of resetting to page 1.
    const currentPage = ref(Number(route.query.page) || 1);
    const onPageChange = (page: number) => {
      currentPage.value = page;
      if (String(route.query.page ?? "1") === String(page)) return;
      router.replace({ query: { ...route.query, page: String(page) } });
    };

    const selectedDestinationIds = computed(() =>
      selectedDestinations.value.map((d: any) => d.name),
    );

    const handleSelectedIdsUpdate = (ids: string[]) => {
      const map = new Map(destinations.value.map((r: any) => [r.name, r]));
      selectedDestinations.value = ids.map((id: any) => map.get(id)).filter(Boolean);
    };

    onActivated(() => {
      getTemplates();
      if (!destinations.value.length) getDestinations();
    });
    onBeforeMount(() => {
      getDestinations();
      getTemplates();
    });

    watch(
      () => [router.currentRoute.value.query.action, router.currentRoute.value.query.name],
      ([action]) => {
        if (!action) {
          showDestinationEditor.value = false;
          showImportDestination.value = false;
        } else {
          updateRoute();
        }
      },
    );

    onMounted(() => {
      updateRoute();
    });

    // A delete is one row leaving a list the server has already confirmed. Splice
    // it out and prune the shared dependency graph rather than refetching: a
    // refetch blanks the table behind its spinner and a "please wait" toast, which
    // reads as a page reload, and takes the user's scroll and page with it.
    const dropDestinations = (names: string[]) => {
      if (!names.length) return;
      const gone = new Set(names);
      destinations.value = destinations.value.filter((d: any) => !gone.has(d.name));
      // Anything that failed to delete stays selected, so a bulk retry is one click.
      selectedDestinations.value = selectedDestinations.value.filter((d: any) => !gone.has(d.name));
      const org = store.state.selectedOrganization.identifier;
      for (const name of gone)
        deleteEditorDraftsFor({ kind: "alert_destination", org, entityId: name });
      // The rows above are a render of the cached list, not the cache itself —
      // splice the names out of every cached module list too, or the row returns
      // on the next visit inside staleTime.
      queryClient.setQueriesData({ queryKey: destinationKeys.all(org) }, (list: any) =>
        Array.isArray(list) ? list.filter((d: any) => !gone.has(d.name)) : list,
      );
      for (const name of gone)
        depGraph.value = applyDependencyDeletion(
          org,
          depNodeId("destination", name),
          depGraph.value,
        );
    };

    const dropDraftsOfMissing = (names: string[]) => {
      const org = store.state.selectedOrganization.identifier;
      const present = new Set(destinations.value.map((d) => d.name));
      for (const name of names)
        if (!present.has(name))
          deleteEditorDraftsFor({ kind: "alert_destination", org, entityId: name });
    };

    // Deleting an alert in the impact dialog leaves this list's rows untouched, so
    // re-read the (already pruned) shared graph for the Used by counts instead of
    // reloading the page's data.
    const onDependencyDeleted = (kind: DepNodeKind) => {
      if (kind === "destination") getDestinations();
      else loadDepGraph(store.state.selectedOrganization.identifier);
    };

    const loading = ref(false);
    const forbidden = ref<ForbiddenState>(false);
    const loadFailed = ref(false);
    // The first real load lands after mount and races TanStack's own auto-reset-on-data-change, which resolves through its own deferred microtask queue — setTimeout(0) runs strictly after that queue drains, so the restored page reliably wins.
    watch(
      loading,
      (isLoading) => {
        if (isLoading) return;
        setTimeout(() => {
          oTableRef.value?.restorePage?.(currentPage.value);
        }, 0);
      },
      { once: true },
    );
    // Request in flight with rows still on screen — the refresh button's
    // spinner. `loading` is the skeleton, for a cold read only.
    const fetching = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    // Bound to refresh / post-write reloads: always reaches the server.
    const refreshDestinations = () => getDestinations(true);

    const getDestinations = (force = false) => {
      const org = store.state.selectedOrganization.identifier;
      // Only a cold read spins and toasts — the rows stay put on a refresh.
      const warm = queryClient.getQueryData(destinationKeys.list(org, "alert", true)) !== undefined;
      const dismiss = warm
        ? () => {}
        : toast({
            variant: "loading",
            message: t("toastMessages.alerts.pleaseWaitWhileLoadingDestinations"),
            timeout: 0,
          });

      // includeUsage=true: same key loadDepGraph asks for below, so the two share one request.
      const options = destinationsQuery(org, "alert", true);
      const applyRows = (list: any[]) => {
        const rows = list.filter(
          (destination: any) =>
            destination.type == "http" ||
            destination.type == "email" ||
            isSlackAppDestination(destination),
        );
        destinations.value = rows;
        updateRoute();
      };

      // Paint the cached rows before the request goes out, so a refresh never
      // blanks the table.
      const cached = queryClient.getQueryData<any[]>(options.queryKey);
      if (cached !== undefined) applyRows(cached);
      loading.value = cached === undefined;
      fetching.value = true;
      forbidden.value = false;
      loadFailed.value = false;

      // TODO: fold into `useQuery` — kept imperative for now because the
      // surrounding toast/dependency-graph flow is sequenced by hand.
      if (force) {
        void queryClient.invalidateQueries({
          queryKey: options.queryKey,
          exact: true,
          refetchType: "none",
        });
      }
      return queryClient
        .fetchQuery(options)
        .then((list: any[]) => {
          applyRows(list);
          lastUpdatedAt.value =
            queryClient.getQueryState(options.queryKey)?.dataUpdatedAt ?? Date.now();
          // Kept out of `apply`, which runs again for the cached paint:
          // rebuilding the graph is three more list calls. Only a forced read
          // can have changed it — every add/edit/delete reloads with force — so
          // a plain mount leaves the graph's own cache to answer, and the
          // "Used by" counts still follow every write.
          if (force) invalidateDependencyGraphCache();
          loadDepGraph(org, force ? ["alerts", "templates"] : []);
          return true;
        })
        .catch((err: any) => {
          forbidden.value = forbiddenState(err);
          // Only a read that left no rows replaces the table; a failed refresh keeps the rows on screen.
          loadFailed.value = !forbidden.value && !destinations.value.length;
          // An outage already raised the shared outage toast; a second toast would only repeat it.
          if (!forbidden.value && !isAuthzOutageError(err)) {
            toast({
              variant: "error",
              message: t("toastMessages.alerts.errorWhilePullingDestinations"),
            });
          }
          dismiss();
          return false;
        })
        .finally(() => {
          dismiss();
          loading.value = false;
          fetching.value = false;
        });
    };
    const getTemplates = () => {
      queryClient
        .fetchQuery(templatesQuery(store.state.selectedOrganization.identifier))
        .then((list: any) => (templates.value = list))
        // Template read can be denied (403) to users who may still manage destinations.
        .catch(() => (templates.value = []));
    };
    onBeforeUnmount(
      blockPaletteCreateWhile(
        router,
        () => showDestinationEditor.value || showImportDestination.value,
        () => toast({ variant: "info", message: t("toastMessages.alerts.closeOpenFormFirst") }),
        { routeName: () => router.currentRoute.value.name },
      ),
    );
    // The New button is disabled without a template, so a link must not open the editor either.
    const noTemplatesKnown = () =>
      !templates.value.length ||
      queryClient.getQueryData<unknown[]>(
        templatesQuery(store.state.selectedOrganization.identifier).queryKey,
      )?.length === 0;
    // Called both on mount and every time `getDestinations()` resolves (cache-hit
    // paint and the async fetch that follows it), so it can run more than once for
    // the same `?action=add|update` — guard against re-opening (and thereby
    // re-toggling closed) an editor that's already showing the right target.
    const updateRoute = () => {
      const action = router.currentRoute.value.query.action;
      if (action === "add") {
        if (noTemplatesKnown()) return;
        if (!showDestinationEditor.value || editingDestination.value) editDestination(null);
      } else if (action === "update") {
        const name = router.currentRoute.value.query.name as string;
        const destination = getDestinationByName(name);
        if (
          destination &&
          (!showDestinationEditor.value || editingDestination.value?.name !== name)
        )
          editDestination(destination, true);
      } else if (action === "import") {
        showImportDestination.value = true;
      }
    };
    const getDestinationByName = (name: string) => {
      return destinations.value.find((destination) => destination.name === name);
    };
    // Only the route's own Review may open the switch form; every other open drops its params.
    const editDestination = (destination?: DestinationPayload | null, fromRoute = false) => {
      if (!destination) {
        track("Button Click", {
          button: "Add Destination",
          page: "Alert Destinations",
        });
      }
      if (!showDestinationEditor.value) toggleDestinationEditor();
      resetEditingDestination();
      if (!destination) {
        const { name: _name, ...restQuery } = router.currentRoute.value.query;
        router.push({
          name: "alertDestinations",
          query: {
            ...withoutSlackAppReview(restQuery),
            action: "add",
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      } else {
        editingDestination.value = { ...destination };
        const query = router.currentRoute.value.query;
        router.push({
          name: "alertDestinations",
          query: {
            ...(fromRoute ? query : withoutSlackAppReview(query)),
            action: "update",
            name: destination.name,
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      }
    };
    const resetEditingDestination = () => {
      editingDestination.value = null;
    };
    const deleteDestination = () => {
      const name = confirmDelete.value?.data?.name;
      if (!name) return;
      deletingDestinations.value.add(name);
      destinationService
        .delete({
          org_identifier: store.state.selectedOrganization.identifier,
          destination_name: name,
        })
        .then(() => {
          toast({
            variant: "success",
            message: t("toastMessages.alerts.destinationDeletedSuccessfully", { name }),
          });
          dropDestinations([name]);
        })
        .catch((err: any) => {
          // A network failure has no `err.response` at all, and a non-409 code used
          // to fall through silently; the row stays either way, so it has to say why.
          if (err?.response?.status === 403 || isAuthzOutageError(err)) return;
          const message =
            err?.response?.data?.message ||
            err?.response?.data?.error ||
            t("alerts.messages.deleteDestinationFailed");
          toast({ variant: "error", message });
        })
        .finally(() => {
          deletingDestinations.value.delete(name);
        });
    };
    const conformDeleteDestination = (destination: any) => {
      confirmDelete.value.visible = true;
      confirmDelete.value.data = destination;
    };
    const cancelDeleteDestination = () => {
      confirmDelete.value.visible = false;
      confirmDelete.value.data = null;
    };
    const toggleDestinationEditor = () => {
      showDestinationEditor.value = !showDestinationEditor.value;
      if (!showDestinationEditor.value) {
        // A type picked from Command K belongs to that open only, or the page's own Add would re-seed it.
        const {
          action: _action,
          name: _name,
          type: _type,
          palette_intent: _intent,
          ...restQuery
        } = router.currentRoute.value.query;
        router.push({
          name: "alertDestinations",
          query: {
            ...withoutSlackAppReview(restQuery),
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      }
    };
    const filterData = (rows: any, terms: any) => {
      var filtered = [];
      terms = terms.toLowerCase();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i]["name"].toLowerCase().includes(terms)) {
          filtered.push(rows[i]);
        }
      }
      return filtered;
    };

    const exportDestination = (row: any) => {
      const findDestination: any = getDestinationByName(row.name);
      const destinationByName = { ...findDestination };
      const destinationJson = JSON.stringify(destinationByName, null, 2);
      const blob = new Blob([destinationJson], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${destinationByName.name}.json`;
      link.click();
      URL.revokeObjectURL(url);
    };
    const importDestination = () => {
      showImportDestination.value = true;
      const { name: _name, ...restQuery } = router.currentRoute.value.query;
      router.push({
        name: "alertDestinations",
        query: {
          ...restQuery,
          action: "import",
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    // True when the row's template name matches the canonical `prebuilt_<type>`
    // for its detected prebuilt type — i.e. the user kept the default rather
    // than picking a custom template. Used to show a "Default" badge.
    const isDefaultPrebuiltTemplate = (destination: any): boolean => {
      const prebuiltType = detectPrebuiltType(destination);
      if (!prebuiltType) return false;
      return destination.template === `prebuilt_${prebuiltType}`;
    };

    const getPrebuiltTypeName = (destination: DestinationPayload): string | null => {
      const prebuiltType = detectPrebuiltType(destination);
      if (!prebuiltType) return null;

      const typeConfig = availableTypes.value.find((t) => t.id === prebuiltType);
      return typeConfig ? typeConfig.name : prebuiltType;
    };

    const getCustomDestinationLabel = (destination: DestinationPayload): string => {
      if (destination.type === "http") {
        return t("alert_destinations.customWebhook");
      } else if (destination.type === "email") {
        return t("alert_destinations.customEmail");
      }
      return t("alert_destinations.custom");
    };

    // "prebuilt" is what the server treats as prebuilt (`detectPrebuiltType`); "custom" is everything else.
    const activeTab = ref<"all" | "prebuilt" | "custom">(viewState.tab);
    watch([filterQuery, activeTab, pageSize, sortBy, sortOrder], () => {
      Object.assign(viewState, {
        filterQuery: filterQuery.value,
        tab: activeTab.value,
        pageSize: pageSize.value,
        sortBy: sortBy.value,
        sortOrder: sortOrder.value,
      });
    });

    const visibleRows = computed(() => {
      const base = destinations.value || [];
      const byTab =
        activeTab.value === "prebuilt"
          ? base.filter((d: any) => !!detectPrebuiltType(d))
          : activeTab.value === "custom"
            ? base.filter((d: any) => !detectPrebuiltType(d))
            : base;
      if (!filterQuery.value) return byTab;
      return filterData(byTab, filterQuery.value);
    });

    const orgIdForWrites = useOrgId();
    const bulkDeleteWrite = useMutation(() => bulkDeleteDestinationsMutation(orgIdForWrites.value));

    const openBulkDeleteDialog = () => {
      confirmBulkDelete.value = true;
    };

    const bulkDeleteDestinations = async () => {
      bulkDeleteLoading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.deletingDestinations"),
        timeout: 0,
      });

      try {
        if (selectedDestinations.value.length === 0) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.noDestinationsSelectedForDeletion"),
          });
          dismiss();
          return;
        }

        const payload = {
          ids: selectedDestinations.value.map((d: any) => d.name),
        };

        const response = await bulkDeleteWrite.mutateAsync(payload.ids);

        dismiss();

        if (response.data) {
          const { successful = [], unsuccessful = [] } = response.data;
          const successCount = successful.length;
          const failCount = unsuccessful.length;

          if (failCount > 0 && successCount > 0) {
            toast({
              variant: "warning",
              message: t("toastMessages.alerts.destinationsDeletedWithFailures", {
                count: successCount,
                failed: failCount,
              }),
              timeout: 5000,
            });
          } else if (failCount > 0) {
            toast({
              variant: "error",
              message: t("toastMessages.alerts.failedToDeleteDestinations", { count: failCount }),
            });
          } else {
            toast({
              variant: "success",
              message: t("toastMessages.alerts.destinationsDeletedSuccessfully", {
                count: successCount,
              }),
            });
          }
        } else {
          toast({
            variant: "success",
            message: t("toastMessages.alerts.destinationsDeletedSuccessfully", {
              count: selectedDestinations.value.length,
            }),
          });
        }

        // An unrecognised shape is NOT taken as "all of them" — splicing rows the
        // server may have kept would show a delete that never happened.
        if (Array.isArray(response.data?.successful)) {
          dropDestinations(response.data.successful.map((entry: any) => entry?.name ?? entry));
        } else {
          selectedDestinations.value = [];
          // Forced: this branch exists to hear it from the server, and an unforced
          // read inside staleTime answers from cache without asking.
          if (await getDestinations(true)) dropDraftsOfMissing(payload.ids);
        }
      } catch (error: any) {
        dismiss();
        const errorMessage =
          error.response?.data?.message ||
          error?.message ||
          t("alerts.messages.bulkDeleteDestinationsFailed");
        if (error.response?.status !== 403 && error?.status !== 403 && !isAuthzOutageError(error)) {
          toast({
            variant: "error",
            message: errorMessage,
          });
        }
      } finally {
        bulkDeleteLoading.value = false;
      }

      confirmBulkDelete.value = false;
    };

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "alertDestinationsAdd",
        handler: () => {
          if (!isInputFocused()) editDestination(null);
        },
      },
      {
        id: "alertDestinationsRefresh",
        handler: () => {
          if (!isInputFocused()) refreshDestinations();
        },
      },
      {
        id: "alertDestinationsFocusSearch",
        handler: () => {
          focusSearchInput("destination-list-search-input");
        },
      },
    ]);
    return {
      t,
      lastUpdatedAt,
      depGraph,
      destinationDrafts,
      showDestinationEditor,
      destinations,
      columns,
      editDestination,
      getImageURL,
      loading,
      loadFailed,
      fetching,
      refreshDestinations,
      forbidden,
      conformDeleteDestination,
      filterQuery,
      pageSize,
      sortBy,
      sortOrder,
      editingDestination,
      templates,
      toggleDestinationEditor,
      onDependencyDeleted,
      deletingDestinations,
      deleteDestination,
      cancelDeleteDestination,
      confirmDelete,
      exportDestination,
      showImportDestination,
      importDestination,
      store,
      visibleRows,
      activeTab,
      selectedDestinationIds,
      handleSelectedIdsUpdate,
      openBulkDeleteDialog,
      bulkDeleteDestinations,
      confirmBulkDelete,
      bulkDeleteLoading,
      selectedDestinations,
      getPrebuiltTypeName,
      getCustomDestinationLabel,
      destinationUrl,
      slackProduct,
      isSlackApp,
      isSlackWebhook,
      slackChannelLabel,
      switchInstallation,
      switchPending,
      switchToApp,
      switchBackTarget,
      switchBackConfirmVisible,
      askSwitchBack,
      switchBack,
      isDefaultPrebuiltTemplate,
      oTableRef,
      currentPage,
      onPageChange,
    };
  },
});
</script>
