<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useOrgId } from "@/composables/query/useOrgId";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import { forbiddenState } from "@/utils/featureGate";
import { detectionSaveFailure } from "@/utils/security/detectionFolder";
import { formatEventCount } from "@/utils/formatters";
import type { Feed, FeedHealthStatus, FeedSkipped } from "@/services/securityIntelFeeds";
import {
  deleteIntelFeedMutation,
  intelFeedsQuery,
  saveIntelFeedMutation,
  syncIntelFeedMutation,
} from "@/services/securityIntelFeeds.queries";
import SecurityIntelFeedDialog from "./SecurityIntelFeedDialog.vue";
import { FEED_KIND_LABELS, feedDefaults, feedPayload } from "./SecurityIntelFeedDialog.schema";

const { t } = useI18nTyped();
const org = useOrgId();
const { confirm } = useConfirmDialog();
// Every feed write is authoring (POST) on the server, delete and "Sync now" included.
const { canAuthor } = useSecurityAccess();

const query = useQuery(() => ({ ...intelFeedsQuery(org.value), enabled: !!org.value }));
const save = useMutation(computed(() => saveIntelFeedMutation(org.value)));
const remove = useMutation(computed(() => deleteIntelFeedMutation(org.value)));
const sync = useMutation(computed(() => syncIntelFeedMutation(org.value)));

const STATUS_VARIANT: Record<FeedHealthStatus, BadgeVariant> = {
  never: "default-soft",
  ok: "success-soft",
  warning: "warning-soft",
  error: "error-soft",
};
const SKIP_REASONS: (keyof FeedSkipped)[] = [
  "invalid",
  "pending",
  "unsupported_type",
  "complex_pattern",
  "duplicate",
  "over_cap",
];

const SOURCE_EXAMPLES = raw("TAXII 2.1, MISP, OTX, abuse.ch, CISA KEV");

const search = ref("");
const feeds = computed<Feed[]>(() =>
  [...(query.data.value ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
);
const rows = computed(() => {
  const q = search.value.trim().toLowerCase();
  return feeds.value
    .filter((f) => !q || f.name.toLowerCase().includes(q) || f.url.toLowerCase().includes(q))
    .map((f) => {
      const h = f.health;
      return {
        id: f.id,
        feed: f,
        name: f.name,
        kind: f.kind,
        status: h.status,
        lastSync: h.last_sync_at,
        nextRun: f.enabled ? f.next_run_at : null,
        active: h.active,
        added: h.added,
        updated: h.updated,
        removed: h.expired + h.withdrawn + h.revoked,
        skipped: SKIP_REASONS.reduce((n, r) => n + (h.skipped?.[r] ?? 0), 0),
      };
    });
});
type Row = (typeof rows.value)[number];

const columns = computed<OTableColumnDef<Row>[]>(() => [
  {
    id: "name",
    header: t("siem.intel.feeds.col.name"),
    accessorKey: "name",
    size: 240,
    sortable: true,
    meta: { isName: true },
  },
  {
    id: "kind",
    header: t("siem.intel.feeds.col.kind"),
    accessorKey: "kind",
    size: 170,
    sortable: true,
    hideable: true,
  },
  {
    id: "status",
    header: t("siem.intel.feeds.col.status"),
    accessorKey: "status",
    size: 240,
    sortable: true,
  },
  {
    id: "lastSync",
    header: t("siem.intel.feeds.col.lastSync"),
    accessorKey: "lastSync",
    size: 140,
    sortable: true,
    hideable: true,
  },
  {
    id: "nextRun",
    header: t("siem.intel.feeds.col.nextRun"),
    accessorKey: "nextRun",
    size: 140,
    sortable: true,
    hideable: true,
  },
  {
    id: "active",
    header: t("siem.intel.feeds.col.active"),
    accessorKey: "active",
    size: 100,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("siem.intel.feeds.col.activeHint") },
  },
  {
    id: "added",
    header: t("siem.intel.feeds.col.added"),
    accessorKey: "added",
    size: 90,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("siem.intel.feeds.col.lastSyncHint") },
  },
  {
    id: "updated",
    header: t("siem.intel.feeds.col.updated"),
    accessorKey: "updated",
    size: 90,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("siem.intel.feeds.col.lastSyncHint") },
  },
  {
    id: "removed",
    header: t("siem.intel.feeds.col.removed"),
    accessorKey: "removed",
    size: 100,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("siem.intel.feeds.col.removedHint") },
  },
  {
    id: "skipped",
    header: t("siem.intel.feeds.col.skipped"),
    accessorKey: "skipped",
    size: 90,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("siem.intel.feeds.col.lastSyncHint") },
  },
  ...(canAuthor.value
    ? [
        {
          id: "actions",
          header: t("siem.intel.feeds.col.actions"),
          isAction: true,
          pinned: "right" as const,
          sortable: false,
        },
      ]
    : []),
]);

const pending = ref<Record<string, "toggle" | "sync" | undefined>>({});
const busy = (id: string, what: "toggle" | "sync") => pending.value[id] === what;

const rowActions = computed<OTableRowAction<Row>[]>(() => [
  {
    id: "edit",
    label: t("siem.intel.feeds.edit"),
    icon: "edit",
    onSelect: (row) => openEdit(row.feed),
    dataTest: (row) => `security-intel-feed-edit-${row.id}`,
  },
  {
    id: "sync",
    label: t("siem.intel.feeds.syncNow"),
    icon: "sync",
    inline: true,
    disabled: (row) => (!row.feed.enabled ? t("siem.intel.feeds.syncDisabled") : false),
    loading: (row) => busy(row.id, "sync"),
    onSelect: (row) => onSync(row.feed),
    dataTest: (row) => `security-intel-feed-sync-${row.id}`,
  },
  {
    id: "toggle",
    label: (row) =>
      row.feed.enabled ? t("siem.intel.feeds.disable") : t("siem.intel.feeds.enable"),
    icon: (row) => (row.feed.enabled ? "pause" : "play-arrow"),
    inline: true,
    tone: (row) => (row.feed.enabled ? "destructive" : "success"),
    loading: (row) => busy(row.id, "toggle"),
    onSelect: (row) => onToggle(row.feed),
    dataTest: (row) => `security-intel-feed-${row.feed.enabled ? "disable" : "enable"}-${row.id}`,
  },
  {
    id: "delete",
    label: t("siem.intel.feeds.delete"),
    icon: "delete",
    onSelect: (row) => onDelete(row.feed),
    dataTest: (row) => `security-intel-feed-delete-${row.id}`,
  },
]);

/** `"new"` opens an empty form; a feed opens it filled with that feed. */
const editing = ref<Feed | "new" | null>(null);
const editingFeed = computed(() => (editing.value === "new" ? null : editing.value));
const dialogKey = computed(() => (editing.value === "new" ? "new" : (editing.value?.id ?? "")));
const names = computed(() => feeds.value.map((f) => f.name));
const openAdd = () => (editing.value = "new");
const openEdit = (feed: Feed) => (editing.value = feed);
const onSaved = (feed: Feed) => {
  if (!editingFeed.value) analytics.track("security_intel_feed_created", { kind: feed?.kind });
};

/** The server's own reason, else the fallback; a 403 names the missing grant. */
function failure(e: unknown, fallback: I18nText): I18nText {
  const { reason, forbidden } = detectionSaveFailure(e);
  if (reason) return raw(reason);
  return forbidden ? t("siem.intel.feeds.forbidden") : fallback;
}

async function onToggle(feed: Feed) {
  if (!canAuthor.value || pending.value[feed.id]) return;
  pending.value = { ...pending.value, [feed.id]: "toggle" };
  const body = { ...feedPayload(feedDefaults(feed)), enabled: !feed.enabled };
  try {
    await save.mutateAsync({ id: feed.id, body });
    toast({
      variant: "success",
      message: body.enabled
        ? t("siem.intel.feeds.enabled", { name: feed.name })
        : t("siem.intel.feeds.disabled", { name: feed.name }),
    });
  } catch (e) {
    toast({ variant: "error", message: failure(e, t("siem.intel.feeds.saveFailed")) });
  } finally {
    pending.value = { ...pending.value, [feed.id]: undefined };
  }
}

async function onSync(feed: Feed) {
  if (!canAuthor.value || pending.value[feed.id]) return;
  pending.value = { ...pending.value, [feed.id]: "sync" };
  try {
    await sync.mutateAsync(feed.id);
    analytics.track("security_intel_feed_synced", { kind: feed.kind });
    toast({ variant: "success", message: t("siem.intel.feeds.syncQueued", { name: feed.name }) });
  } catch (e) {
    const running = (e as { response?: { status?: number } })?.response?.status === 409;
    toast({
      variant: running ? "info" : "error",
      message: running
        ? t("siem.intel.feeds.syncRunning", { name: feed.name })
        : failure(e, t("siem.intel.feeds.syncFailed")),
    });
  } finally {
    pending.value = { ...pending.value, [feed.id]: undefined };
  }
}

async function onDelete(feed: Feed) {
  if (!canAuthor.value) return;
  const ok = await confirm({
    title: t("siem.intel.feeds.deleteTitle"),
    message: t("siem.intel.feeds.deleteMessage", { name: feed.name }),
    confirmLabel: t("siem.intel.feeds.delete"),
    confirmVariant: "destructive",
  });
  if (!ok) return;
  try {
    await remove.mutateAsync(feed.id);
    toast({ variant: "success", message: t("siem.intel.feeds.deleted", { name: feed.name }) });
  } catch (e) {
    toast({ variant: "error", message: failure(e, t("siem.intel.feeds.deleteFailed")) });
  }
}

const statusLabel = (status: FeedHealthStatus) => t(`siem.intel.feeds.status.${status}`);
const skippedLines = (skipped: FeedSkipped) =>
  SKIP_REASONS.filter((r) => (skipped?.[r] ?? 0) > 0).map((r) =>
    t(`siem.intel.feeds.skippedReason.${r}`, { n: formatEventCount(skipped[r] ?? 0) }),
  );
const forbidden = computed(() => (query.error.value ? forbiddenState(query.error.value) : false));
const loadReason = computed(() => detectionSaveFailure(query.error.value).reason ?? "");
const loadError = computed(() =>
  query.isError.value && !forbidden.value
    ? loadReason.value || t("siem.intel.feeds.loadFailed")
    : null,
);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col" data-test="security-intel-feeds">
    <OTable
      :data="rows"
      :columns="columns"
      row-key="id"
      :loading="query.isPending.value && !!org"
      :error="loadError"
      :forbidden="forbidden"
      :show-global-filter="false"
      :persist-columns="true"
      table-id="security-intel-feeds"
      :column-visibility="{ nextRun: false }"
      :row-actions="canAuthor ? rowActions : undefined"
      row-actions-more-data-test="security-intel-feed-more-actions"
      class="min-h-0 flex-1"
      data-test="security-intel-feeds-table"
    >
      <template #toolbar>
        <OSearchInput
          v-model="search"
          :placeholder="t('siem.intel.feeds.search')"
          class="max-w-80 min-w-0 flex-1 max-md:min-w-40"
          data-test="security-intel-feeds-search"
        />
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          :loading="query.isFetching.value"
          data-test="security-intel-feeds-refresh"
          @click="query.refetch()"
        />
        <OButton
          v-if="canAuthor"
          variant="primary"
          size="sm"
          icon-left="add"
          data-test="security-intel-feeds-add"
          @click="openAdd"
        >
          {{ t("siem.intel.feeds.add") }}
        </OButton>
      </template>
      <template #cell-name="{ row }">
        <div class="flex min-w-0 flex-col">
          <OTruncatedText class="text-text-heading text-sm font-medium">{{
            raw(row.name)
          }}</OTruncatedText>
          <OTruncatedText class="text-text-secondary text-2xs font-mono">{{
            raw(row.feed.url)
          }}</OTruncatedText>
        </div>
      </template>
      <template #cell-kind="{ row }">
        <OTag variant="default-soft" size="xs">{{ FEED_KIND_LABELS[row.kind] }}</OTag>
      </template>
      <template #cell-status="{ row }">
        <div class="flex min-w-0 flex-col gap-0.5">
          <div class="flex items-center gap-1">
            <OTag
              :variant="STATUS_VARIANT[row.status]"
              size="xs"
              :data-test="`security-intel-feed-status-${row.id}`"
              >{{ statusLabel(row.status) }}</OTag
            >
            <OTag
              v-if="!row.feed.enabled"
              variant="default-soft"
              size="xs"
              :data-test="`security-intel-feed-paused-${row.id}`"
              >{{ t("siem.intel.feeds.paused") }}</OTag
            >
            <OTag
              v-if="row.feed.health.warnings.length"
              variant="warning-soft"
              size="xs"
              :data-test="`security-intel-feed-warnings-${row.id}`"
            >
              {{
                t(
                  "siem.intel.feeds.warnings",
                  { n: row.feed.health.warnings.length },
                  row.feed.health.warnings.length,
                )
              }}
              <OTooltip>
                <template #content>
                  <ul class="flex flex-col gap-1">
                    <li v-for="(w, i) in row.feed.health.warnings" :key="i">{{ raw(w) }}</li>
                  </ul>
                </template>
              </OTooltip>
            </OTag>
          </div>
          <OTruncatedText
            v-if="row.feed.health.error"
            class="text-status-error-text text-2xs"
            :data-test="`security-intel-feed-error-${row.id}`"
            >{{ raw(row.feed.health.error) }}</OTruncatedText
          >
        </div>
      </template>
      <template #cell-lastSync="{ row }">
        <OTimeCell :value="row.lastSync" unit="us" :empty-label="t('siem.intel.feeds.never')" />
      </template>
      <template #cell-nextRun="{ row }">
        <OTimeCell :value="row.nextRun" unit="us" />
      </template>
      <template #cell-active="{ row }">
        <span :class="row.active ? 'text-text-body' : 'text-text-muted'" class="tabular-nums">{{
          formatEventCount(row.active)
        }}</span>
      </template>
      <template #cell-added="{ row }">
        <span :class="row.added ? 'text-text-body' : 'text-text-muted'" class="tabular-nums">{{
          formatEventCount(row.added)
        }}</span>
      </template>
      <template #cell-updated="{ row }">
        <span :class="row.updated ? 'text-text-body' : 'text-text-muted'" class="tabular-nums">{{
          formatEventCount(row.updated)
        }}</span>
      </template>
      <template #cell-removed="{ row }">
        <span :class="row.removed ? 'text-text-body' : 'text-text-muted'" class="tabular-nums">{{
          formatEventCount(row.removed)
        }}</span>
      </template>
      <template #cell-skipped="{ row }">
        <span
          :class="row.skipped ? 'text-status-warning-text' : 'text-text-muted'"
          class="tabular-nums"
          :data-test="`security-intel-feed-skipped-${row.id}`"
        >
          {{ formatEventCount(row.skipped) }}
          <OTooltip v-if="row.skipped">
            <template #content>
              <ul class="flex flex-col gap-1">
                <li v-for="line in skippedLines(row.feed.health.skipped)" :key="line">
                  {{ line }}
                </li>
              </ul>
            </template>
          </OTooltip>
        </span>
      </template>
      <template #error="{ message }">
        <OEmptyState
          size="block"
          icon="error-outline"
          :title="t('siem.intel.feeds.loadFailed')"
          :description="loadReason ? raw(message) : undefined"
          :action-label="t('siem.intel.feeds.retry')"
          @action="query.refetch()"
        />
      </template>
      <template #empty>
        <OEmptyState
          v-if="!query.isPending.value"
          size="block"
          icon="sync"
          :title="search ? t('siem.intel.feeds.noMatch') : t('siem.intel.feeds.empty')"
          :description="
            search ? undefined : t('siem.intel.feeds.emptyHint', { examples: SOURCE_EXAMPLES })
          "
          :filtered="!!search"
          :action-label="!search && canAuthor ? t('siem.intel.feeds.add') : undefined"
          data-test="security-intel-feeds-empty"
          @action="(id?: string) => (id === 'clear-filters' ? (search = '') : openAdd())"
        />
      </template>
    </OTable>

    <SecurityIntelFeedDialog
      v-if="editing"
      :key="dialogKey"
      :open="!!editing"
      :org-id="org"
      :feed="editingFeed"
      :existing-names="names"
      @saved="onSaved"
      @update:open="(v: boolean) => !v && (editing = null)"
    />
  </div>
</template>
