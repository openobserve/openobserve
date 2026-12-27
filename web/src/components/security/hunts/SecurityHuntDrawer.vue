<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- One hunt: why it exists, what it runs, and the evidence kept so far. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import SecurityKeyValues, { type KeyValueRow } from "@/components/security/SecurityKeyValues.vue";
import type { Bookmark, Hunt } from "@/services/securityHunts";
import { deleteBookmarkMutation, huntBookmarksQuery } from "@/services/securityHunts.queries";
import { securityTime } from "@/utils/security/time";
import { bookmarkFieldOrder } from "@/utils/security/hunts";
import SecurityHuntCaseDialog from "./SecurityHuntCaseDialog.vue";

const props = defineProps<{ open: boolean; orgId: string; hunt: Hunt | null }>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  edit: [hunt: Hunt];
  run: [hunt: Hunt, index: number];
  "create-detection": [hunt: Hunt, index: number];
}>();

const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();
const { canTriage, canAuthor } = useSecurityAccess();

const bookmarksQuery = useQuery(() => ({
  ...huntBookmarksQuery(props.orgId, props.hunt?.id ?? ""),
  enabled: props.open && !!props.orgId && !!props.hunt,
}));
const bookmarks = computed<Bookmark[]>(() => bookmarksQuery.data.value ?? []);
// Until the read succeeds, the hunt's own count is the only honest number to show.
const bookmarkTotal = computed(() =>
  bookmarksQuery.isSuccess.value ? bookmarks.value.length : (props.hunt?.bookmarkCount ?? 0),
);
/** Why the last scheduled run fell short: skipped before searching, failed, or partial. */
const runProblem = computed(() => {
  const run = props.hunt?.lastRun;
  if (!run) return null;
  if (run.status === "skipped") {
    return t("siem.hunts.drawer.lastRunProblem", { reason: raw(run.error ?? "") });
  }
  if (run.status === "error") {
    return t("siem.hunts.drawer.lastRunFailed", { reason: raw(run.error ?? "") });
  }
  return run.error ? t("siem.hunts.drawer.lastRunPartial", { reason: raw(run.error) }) : null;
});
const removeBookmark = useMutation(computed(() => deleteBookmarkMutation(props.orgId)));
const caseOpen = ref(false);

const meta = computed(() => {
  const h = props.hunt;
  if (!h) return "";
  return [h.owner, t(`siem.hunts.status.${h.status}`)].join(" · ");
});

const fieldRows = (b: Bookmark): KeyValueRow[] =>
  bookmarkFieldOrder(b.fields).map((key) => {
    const v = b.fields[key];
    return {
      key,
      label: key,
      value: typeof v === "string" ? v : JSON.stringify(v),
      mono: true,
    };
  });

async function onDeleteBookmark(b: Bookmark) {
  const hunt = props.hunt;
  if (!hunt) return;
  const ok = await confirm({
    title: t("siem.hunts.bookmark.deleteTitle"),
    message: t("siem.hunts.bookmark.deleteMessage", { stream: b.stream }),
    confirmLabel: t("siem.hunts.bookmark.delete"),
  });
  if (!ok) return;
  try {
    await removeBookmark.mutateAsync({ huntId: hunt.id, bookmarkId: b.id });
    toast({ variant: "success", message: t("siem.hunts.toast.bookmarkDeleted") });
  } catch {
    toast({ variant: "error", message: t("siem.hunts.toast.bookmarkDeleteFailed") });
  }
}
</script>

<template>
  <ODrawer
    :open="open && !!hunt"
    size="lg"
    :title="hunt ? raw(hunt.name) : undefined"
    :sub-title="hunt ? raw(meta) : undefined"
    data-test="security-hunt-drawer"
    @update:open="emit('update:open', $event)"
  >
    <div v-if="hunt" class="flex flex-col gap-5">
      <section class="flex flex-col gap-2" data-test="security-hunt-drawer-hypothesis">
        <h3 class="text-text-heading text-sm font-semibold">
          {{ t("siem.hunts.drawer.hypothesis") }}
        </h3>
        <p class="text-text-body text-sm whitespace-pre-line">
          {{ hunt.hypothesis || t("siem.hunts.drawer.noHypothesis") }}
        </p>
        <div v-if="hunt.techniques.length" class="flex flex-wrap gap-1">
          <OTag
            v-for="id in hunt.techniques"
            :key="id"
            variant="primary-soft"
            size="xs"
            class="font-mono"
            >{{ id }}</OTag
          >
        </div>
        <OBanner
          v-if="runProblem"
          variant="warning"
          icon="warning-amber"
          dense
          data-test="security-hunt-drawer-run-problem"
        >
          {{ runProblem }}
        </OBanner>
      </section>

      <section class="flex flex-col gap-2" data-test="security-hunt-drawer-queries">
        <h3 class="text-text-heading text-sm font-semibold">
          {{ t("siem.hunts.drawer.queries") }}
        </h3>
        <div
          v-for="(q, i) in hunt.queries"
          :key="i"
          class="border-border-default rounded-default flex flex-col gap-2 border p-3"
          :data-test="`security-hunt-drawer-query-${i}`"
        >
          <div class="flex min-w-0 items-center gap-2">
            <OTag variant="default-soft" size="xs">{{ t(`siem.hunts.queryKind.${q.kind}`) }}</OTag>
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm">{{
              q.label ||
              (q.kind === "cross"
                ? t("siem.hunts.crossSummary", {
                    kind: t(`siem.events.hunt.kind.${q.query.kind}`),
                    value: q.query.value,
                    n: q.plans.length,
                  })
                : raw(q.stream ?? ""))
            }}</span>
            <OButton
              v-if="q.kind === 'sql' && canAuthor"
              variant="ghost"
              size="sm"
              icon-left="shield-alert-outline"
              :data-test="`security-hunt-drawer-detection-${i}`"
              @click="emit('create-detection', hunt, i)"
            >
              {{ t("siem.hunts.drawer.createDetection") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              icon-left="play-arrow"
              :data-test="`security-hunt-drawer-run-${i}`"
              @click="emit('run', hunt, i)"
            >
              {{ t("siem.hunts.drawer.run") }}
              <OTooltip :content="t('siem.hunts.drawer.runHint')" />
            </OButton>
          </div>
          <pre
            v-if="q.kind === 'sql'"
            class="text-text-body bg-surface-subtle rounded-default overflow-x-auto p-2 font-mono text-xs whitespace-pre-wrap"
            >{{ q.sql }}</pre>
        </div>
      </section>

      <section class="flex flex-col gap-2" data-test="security-hunt-drawer-bookmarks">
        <h3 class="text-text-heading text-sm font-semibold">
          {{ t("siem.hunts.drawer.bookmarks", { n: bookmarkTotal }, bookmarkTotal) }}
        </h3>
        <div v-if="bookmarksQuery.isLoading.value" class="flex justify-center py-4">
          <OSpinner size="sm" />
        </div>
        <OBanner
          v-else-if="bookmarksQuery.isError.value"
          variant="error-soft"
          icon="error-outline"
          dense
          data-test="security-hunt-drawer-bookmarks-error"
        >
          {{ t("siem.hunts.drawer.bookmarksFailed") }}
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              icon-left="refresh"
              :loading="bookmarksQuery.isFetching.value"
              data-test="security-hunt-drawer-bookmarks-retry"
              @click="bookmarksQuery.refetch()"
              >{{ t("common.retry") }}</OButton
            >
          </template>
        </OBanner>
        <OEmptyState
          v-else-if="!bookmarks.length"
          size="inline"
          icon="bookmark-add"
          :title="t('siem.hunts.drawer.noBookmarks')"
          :description="t('siem.hunts.drawer.noBookmarksHint')"
          data-test="security-hunt-drawer-no-bookmarks"
        />
        <div
          v-for="b in bookmarks"
          :key="b.id"
          class="border-border-default rounded-default flex flex-col gap-2 border p-3"
          :data-test="`security-hunt-drawer-bookmark-${b.id}`"
        >
          <div class="flex min-w-0 items-center gap-2">
            <OTag variant="default-soft" size="xs" class="font-mono">{{ b.stream }}</OTag>
            <span class="text-text-secondary min-w-0 flex-1 truncate text-xs">{{
              [securityTime(b.eventTs / 1000), b.createdBy].join(" · ")
            }}</span>
            <OButton
              v-if="b.canDelete"
              variant="ghost-destructive"
              size="icon-sm"
              icon-left="delete"
              :aria-label="t('siem.hunts.bookmark.delete')"
              :data-test="`security-hunt-drawer-bookmark-delete-${b.id}`"
              @click="onDeleteBookmark(b)"
            >
              <OTooltip :content="t('siem.hunts.bookmark.delete')" />
            </OButton>
          </div>
          <p v-if="b.note" class="text-text-body text-sm whitespace-pre-line">{{ b.note }}</p>
          <SecurityKeyValues
            :rows="fieldRows(b)"
            narrow-label
            :data-test="`security-hunt-drawer-bookmark-fields-${b.id}`"
          />
        </div>
      </section>
    </div>

    <template v-if="hunt" #footer>
      <OButton
        v-if="hunt.canEdit"
        variant="outline"
        size="sm-action"
        icon-left="edit"
        data-test="security-hunt-drawer-edit"
        @click="emit('edit', hunt)"
      >
        {{ t("siem.hunts.edit") }}
      </OButton>
      <div class="flex-1" />
      <OButton
        v-if="canTriage"
        variant="primary"
        size="sm-action"
        icon-left="assignment"
        :disabled="!bookmarks.length"
        data-test="security-hunt-drawer-promote"
        @click="caseOpen = true"
      >
        {{ t("siem.hunts.drawer.promote") }}
        <OTooltip
          v-if="!bookmarks.length"
          :content="t('siem.hunts.drawer.promoteNeedsBookmarks')"
        />
      </OButton>
    </template>
  </ODrawer>
  <SecurityHuntCaseDialog
    v-if="hunt"
    v-model:open="caseOpen"
    :org-id="orgId"
    :hunt="hunt"
    :bookmarks="bookmarks"
  />
</template>
