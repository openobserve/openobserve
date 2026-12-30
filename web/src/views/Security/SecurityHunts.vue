<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Security Hunts: the org's saved hunts, shared with everyone who holds Security read. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { isForbiddenError, useSecurityAccess } from "@/composables/security/useSecurityAccess";
import { useSiemDetections } from "@/composables/security/useSiemDetections";
import analytics from "@/services/product_analytics";
import type { Hunt, HuntDraft, HuntTemplate } from "@/services/securityHunts";
import {
  deleteHuntMutation,
  huntTemplatesQuery,
  huntsQuery,
} from "@/services/securityHunts.queries";
import { huntEventsQuery, periodOfMinutes, sqlStream, templateDraft } from "@/utils/security/hunts";
import SecurityHuntDialog from "@/components/security/hunts/SecurityHuntDialog.vue";
import SecurityHuntDrawer from "@/components/security/hunts/SecurityHuntDrawer.vue";
import SecurityNewDetectionDialog, {
  type NewDetectionPreset,
} from "@/components/security/SecurityNewDetectionDialog.vue";

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const { confirm } = useConfirmDialog();
const { canAuthor } = useSecurityAccess();
const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const hunts = useQuery(() => ({ ...huntsQuery(orgId.value), enabled: !!orgId.value }));
const templates = useQuery(() => ({
  ...huntTemplatesQuery(orgId.value),
  enabled: !!orgId.value && canAuthor.value,
}));
const remove = useMutation(computed(() => deleteHuntMutation(orgId.value)));
const search = ref("");
const rows = computed<Hunt[]>(() => {
  const q = search.value.trim().toLowerCase();
  const all = hunts.data.value ?? [];
  if (!q) return all;
  return all.filter((h) =>
    [h.name, h.hypothesis, h.owner, ...h.techniques].some((s) => s.toLowerCase().includes(q)),
  );
});

const dialogOpen = ref(false);
const dialogDraft = ref<HuntDraft | null>(null);
const editing = ref<Hunt | null>(null);
const selected = ref<Hunt | null>(null);
const drawerOpen = ref(false);
const drawerHunt = computed(
  () => (hunts.data.value ?? []).find((h) => h.id === selected.value?.id) ?? selected.value,
);

function newHunt() {
  editing.value = null;
  dialogDraft.value = {
    name: "",
    hypothesis: "",
    techniques: [],
    status: "active",
    outcome: null,
    timeRange: { relativeMinutes: 1440 },
    queries: [{ kind: "sql", sql: "" }],
    schedule: null,
    templateId: null,
  };
  dialogOpen.value = true;
}
function fromTemplate(template: HuntTemplate) {
  editing.value = null;
  dialogDraft.value = templateDraft(template);
  dialogOpen.value = true;
}
function editHunt(hunt: Hunt) {
  editing.value = hunt;
  dialogDraft.value = null;
  dialogOpen.value = true;
}
function openDrawer(hunt: Hunt) {
  selected.value = hunt;
  drawerOpen.value = true;
}

function runHunt(hunt: Hunt, index = 0) {
  const spec = hunt.queries[index];
  if (!spec) return;
  analytics.track("security_hunt_run", { kind: spec.kind });
  void router.push({
    name: "securityEvents",
    query: { org_identifier: orgId.value, ...huntEventsQuery(hunt.id, hunt.timeRange, spec) },
  });
}

async function deleteHunt(hunt: Hunt) {
  const ok = await confirm({
    title: t("siem.hunts.deleteTitle"),
    message: t("siem.hunts.deleteMessage", { name: hunt.name }),
    confirmLabel: t("siem.hunts.delete"),
  });
  if (!ok) return;
  try {
    await remove.mutateAsync(hunt.id);
    if (selected.value?.id === hunt.id) drawerOpen.value = false;
    toast({ variant: "success", message: t("siem.hunts.toast.deleted", { name: hunt.name }) });
  } catch (e) {
    const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
    toast({ variant: "error", message: raw(data?.message) || t("siem.hunts.toast.deleteFailed") });
  }
}

const detections = useSiemDetections();
const existingAlertNames = computed(() =>
  detections.alerts.value.map((alert) => String(alert.name ?? "")),
);
const detectionOpen = ref(false);
const detectionPreset = ref<NewDetectionPreset | null>(null);
function createDetection(hunt: Hunt, index: number) {
  const spec = hunt.queries[index];
  if (!canAuthor.value || spec?.kind !== "sql") return;
  detectionPreset.value = {
    sql: spec.sql,
    stream: spec.stream || sqlStream(spec.sql) || undefined,
    huntId: hunt.id,
    title: hunt.name,
    techniques: hunt.techniques,
  };
  detectionOpen.value = true;
  void detections.load(orgId.value);
}

const rangeText = (hunt: Hunt) =>
  "relativeMinutes" in hunt.timeRange
    ? t("siem.hunts.lastPeriod", { period: periodOfMinutes(hunt.timeRange.relativeMinutes) })
    : t("siem.hunts.fixedRange");

const columns = computed<OTableColumnDef<Hunt>[]>(() => [
  {
    id: "name",
    header: t("siem.hunts.column.name"),
    accessorKey: "name",
    sortable: true,
    size: 260,
    meta: { isName: true },
  },
  { id: "status", header: t("siem.hunts.column.status"), accessorKey: "status", size: 150 },
  {
    id: "owner",
    header: t("siem.hunts.column.owner"),
    accessorKey: "owner",
    sortable: true,
    hideable: true,
    size: 200,
  },
  {
    id: "techniques",
    header: t("siem.hunts.column.techniques"),
    hideable: true,
    size: 180,
  },
  {
    id: "queries",
    header: t("siem.hunts.column.queries"),
    accessorFn: (h) => h.queries.length,
    hideable: true,
    size: 100,
  },
  {
    id: "bookmarkCount",
    header: t("siem.hunts.column.bookmarks"),
    accessorKey: "bookmarkCount",
    sortable: true,
    hideable: true,
    size: 110,
  },
  { id: "schedule", header: t("siem.hunts.column.schedule"), hideable: true, size: 160 },
  {
    id: "lastRun",
    header: t("siem.hunts.column.lastRun"),
    accessorFn: (h) => h.lastRun?.at ?? 0,
    sortable: true,
    hideable: true,
    size: 190,
  },
  { id: "actions", header: t("siem.hunts.column.actions"), isAction: true, pinned: "right" },
]);

const rowActions = computed<OTableRowAction<Hunt>[]>(() => [
  {
    id: "open",
    label: t("siem.hunts.open"),
    icon: "play-arrow",
    onSelect: (row) => runHunt(row),
    disabled: (row) => !row.queries.length,
    dataTest: (row) => `security-hunts-row-open-${row.id}`,
  },
  {
    id: "edit",
    label: t("siem.hunts.edit"),
    icon: "edit",
    visible: (row) => row.canEdit,
    onSelect: (row) => editHunt(row),
    dataTest: (row) => `security-hunts-row-edit-${row.id}`,
  },
  {
    id: "delete",
    label: t("siem.hunts.delete"),
    icon: "delete",
    visible: (row) => row.canEdit,
    onSelect: (row) => void deleteHunt(row),
    dataTest: (row) => `security-hunts-row-delete-${row.id}`,
  },
]);

const refresh = () => {
  void hunts.refetch();
  if (canAuthor.value) void templates.refetch();
};
</script>

<template>
  <OPageLayout
    :title="t('siem.hunts.title')"
    :subtitle="t('siem.hunts.subtitle')"
    icon="saved-search"
    bleed
    title-data-test="security-hunts-title"
    data-test="security-hunts"
  >
    <template #actions>
      <OButton
        v-if="canAuthor"
        variant="primary"
        size="sm"
        data-test="security-hunts-new"
        @click="newHunt"
      >
        {{ t("siem.hunts.new") }}
      </OButton>
    </template>
    <template v-if="canAuthor" #actions-overflow>
      <ODropdown side="bottom" align="end">
        <template #trigger>
          <OButton
            variant="outline"
            size="sm"
            icon-left="menu-book"
            icon-right="expand-more"
            :loading="templates.isFetching.value"
            data-test="security-hunts-templates"
          >
            {{ t("siem.hunts.fromTemplate") }}
          </OButton>
        </template>
        <ODropdownItem
          v-for="tpl in templates.data.value ?? []"
          :key="tpl.id"
          :data-test="`security-hunts-template-${tpl.id}`"
          @select="fromTemplate(tpl)"
        >
          <div class="flex max-w-80 flex-col">
            <span>{{ tpl.name }}</span>
            <span class="text-text-secondary line-clamp-2 text-xs">{{ tpl.hypothesis }}</span>
          </div>
        </ODropdownItem>
      </ODropdown>
    </template>

    <OTable
      :data="rows"
      :columns="columns"
      :row-actions="rowActions"
      row-key="id"
      :loading="hunts.isPending.value && !!orgId"
      :forbidden="hunts.isError.value && isForbiddenError(hunts.error.value)"
      :error="
        hunts.isError.value && !isForbiddenError(hunts.error.value)
          ? t('siem.hunts.loadError')
          : null
      "
      pagination="client"
      sorting="client"
      :page-size-options="[20, 50, 100]"
      :show-global-filter="false"
      :persist-columns="true"
      table-id="security-hunts"
      class="min-h-0 flex-1"
      data-test="security-hunts-table"
      @row-click="openDrawer"
    >
      <template #toolbar>
        <OSearchInput
          v-model="search"
          class="min-w-0 flex-1 max-md:min-w-40"
          :placeholder="t('siem.hunts.search')"
          data-test="security-hunts-search"
        />
      </template>
      <template #toolbar-trailing>
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :loading="hunts.isFetching.value"
          :aria-label="t('siem.hunts.refresh')"
          data-test="security-hunts-refresh"
          @click="refresh"
        >
          <OTooltip side="bottom" :content="t('siem.hunts.refresh')" />
        </OButton>
      </template>

      <template #cell-name="{ row }">
        <ONameLinkCell :to="() => openDrawer(row)" :data-test="`security-hunts-row-${row.id}`">{{
          row.name
        }}</ONameLinkCell>
      </template>
      <template #cell-status="{ row }">
        <span class="flex items-center gap-1">
          <OTag
            :variant="row.status === 'active' ? 'primary-soft' : 'default-soft'"
            size="xs"
            :data-test="`security-hunts-status-${row.id}`"
            >{{ t(`siem.hunts.status.${row.status}`) }}</OTag
          >
          <span v-if="row.status === 'closed' && row.outcome" class="text-text-secondary text-xs">{{
            t(`siem.hunts.outcome.${row.outcome}`)
          }}</span>
        </span>
      </template>
      <template #cell-techniques="{ row }">
        <span class="text-text-secondary truncate font-mono text-xs">{{
          row.techniques.join(", ") || "—"
        }}</span>
      </template>
      <template #cell-schedule="{ row }">
        <span v-if="row.schedule" class="text-text-body text-xs">{{
          t("siem.hunts.every", { period: periodOfMinutes(row.schedule.intervalMinutes) })
        }}</span>
        <span v-else class="text-text-secondary text-xs">{{ rangeText(row) }}</span>
      </template>
      <template #cell-lastRun="{ row }">
        <span v-if="row.lastRun" class="flex items-center gap-1.5">
          <OTimeCell :value="row.lastRun.at" unit="us" />
          <OTag
            v-if="row.lastRun.new > 0"
            variant="warning-soft"
            size="xs"
            :data-test="`security-hunts-new-${row.id}`"
            >{{ t("siem.hunts.newResults", { n: row.lastRun.new }, row.lastRun.new) }}</OTag
          >
          <OTag v-else-if="row.lastRun.status !== 'succeeded'" variant="error-soft" size="xs">{{
            t(`siem.hunts.runStatus.${row.lastRun.status}`)
          }}</OTag>
        </span>
        <span v-else class="text-text-secondary">—</span>
      </template>

      <template #empty>
        <OEmptyState
          v-if="!hunts.isPending.value"
          size="hero"
          icon="saved-search"
          :filtered="!!search"
          :title="search ? undefined : t('siem.hunts.emptyTitle')"
          :description="search ? undefined : t('siem.hunts.emptyHint')"
          data-test="security-hunts-empty"
          @action="(id?: string) => id === 'clear-filters' && (search = '')"
        />
      </template>
    </OTable>

    <SecurityHuntDrawer
      v-model:open="drawerOpen"
      :org-id="orgId"
      :hunt="drawerHunt"
      @edit="editHunt"
      @run="runHunt"
      @create-detection="createDetection"
    />
    <SecurityHuntDialog
      v-model:open="dialogOpen"
      :org-id="orgId"
      :draft="dialogDraft"
      :hunt="editing"
    />
    <SecurityNewDetectionDialog
      v-model:open="detectionOpen"
      :org-id="orgId"
      :preset="detectionPreset"
      :existing-names="existingAlertNames"
    />
  </OPageLayout>
</template>
