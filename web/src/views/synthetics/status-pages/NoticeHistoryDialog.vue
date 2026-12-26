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

<!-- Read-only history of notices posted against a page, with a remove
     action per row. Answers "did my update actually post" and gives the
     one place to take an update back down. An incident that synthetics
     opened can also be marked as a false alarm, and the mark undone. -->
<template>
  <ODialog
    :open="open"
    size="md"
    :title="t('statusPages.notices.title', { name: pageName })"
    :secondary-button-label="t('common.close')"
    data-test="status-page-notice-history-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-3">
      <div v-if="loading" class="flex justify-center py-8">
        <OSpinner />
      </div>
      <p v-else-if="notices.length === 0" class="text-text-secondary py-8 text-center text-sm">
        {{ t("statusPages.notices.empty") }}
      </p>
      <div
        v-for="notice in notices"
        v-else
        :key="notice.id"
        class="border-border-subtle rounded-default flex flex-col gap-2 border p-3"
        :data-test="`status-page-notice-row-${notice.id}`"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2">
            <OBadge :variant="impactBadge(notice.impact).variant" size="sm">
              {{ t(impactBadge(notice.impact).labelKey) }}
            </OBadge>
            <OBadge :variant="noticeStateBadge(notice.state).variant" size="sm">
              {{ t(noticeStateBadge(notice.state).labelKey) }}
            </OBadge>
            <OBadge
              v-if="notice.false_alarm"
              variant="default-soft"
              size="sm"
              :data-test="`status-page-notice-false-alarm-${notice.id}`"
            >
              {{ t("statusPages.notices.falseAlarm.badge") }}
            </OBadge>
            <OTimeCell
              :value="notice.starts_at"
              unit="us"
              mode="relative"
              class="text-text-secondary text-xs"
            />
          </div>
          <div class="flex items-center gap-1">
            <OButton
              v-if="canMarkFalseAlarm(notice)"
              variant="ghost"
              size="xs"
              :data-test="`status-page-notice-mark-false-alarm-${notice.id}`"
              @click="startFalseAlarm(notice)"
            >
              {{ t("statusPages.notices.falseAlarm.action") }}
            </OButton>
            <OButton
              v-if="notice.false_alarm"
              variant="ghost"
              size="xs"
              :loading="busyId === notice.id"
              :data-test="`status-page-notice-undo-false-alarm-${notice.id}`"
              @click="undoFalseAlarm(notice)"
            >
              {{ t("statusPages.notices.falseAlarm.undo") }}
            </OButton>
            <OButton
              v-if="canResolve(notice)"
              variant="ghost"
              size="xs"
              :loading="busyId === notice.id"
              :data-test="`status-page-notice-resolve-${notice.id}`"
              @click="resolveNotice(notice)"
            >
              {{ t("statusPages.notices.resolve") }}
            </OButton>
            <OButton
              variant="ghost"
              size="icon-xs"
              icon-left="delete"
              :data-test="`status-page-notice-delete-${notice.id}`"
              @click="confirmDelete(notice)"
            >
              <OTooltip side="bottom" :content="t('common.delete')" />
            </OButton>
          </div>
        </div>
        <p
          v-if="notice.false_alarm"
          class="text-text-secondary text-xs"
          :data-test="`status-page-notice-false-alarm-by-${notice.id}`"
        >
          {{
            t("statusPages.notices.falseAlarm.markedBy", {
              by: notice.false_alarm.by,
              reason: notice.false_alarm.reason,
            })
          }}
          <OTimeCell :value="notice.false_alarm.at" unit="us" mode="relative" />
        </p>
        <div
          v-if="falseAlarmFor === notice.id"
          class="bg-surface-panel rounded-default flex flex-col gap-2 p-2"
          :data-test="`status-page-notice-false-alarm-form-${notice.id}`"
        >
          <p class="text-text-secondary text-xs">
            {{ t("statusPages.notices.falseAlarm.help") }}
          </p>
          <OTextarea
            v-model="falseAlarmReason"
            :label="t('statusPages.notices.falseAlarm.reason')"
            :rows="2"
            :maxlength="1000"
            autofocus
            :data-test="`status-page-notice-false-alarm-reason-${notice.id}`"
          />
          <div class="flex justify-end gap-2">
            <OButton variant="outline" size="sm-action" @click="falseAlarmFor = null">
              {{ t("common.cancel") }}
            </OButton>
            <OButton
              variant="primary"
              size="sm-action"
              :disabled="!falseAlarmReason.trim()"
              :loading="busyId === notice.id"
              :data-test="`status-page-notice-false-alarm-confirm-${notice.id}`"
              @click="markFalseAlarm(notice)"
            >
              {{ t("statusPages.notices.falseAlarm.confirm") }}
            </OButton>
          </div>
        </div>
        <p class="text-sm font-medium">{{ raw(notice.title) }}</p>
        <div
          class="flex flex-wrap items-center gap-1.5"
          :data-test="`status-page-notice-components-${notice.id}`"
        >
          <span class="text-text-secondary text-xs">{{ t("statusPages.notices.affects") }}</span>
          <template v-if="affectedNames(notice).length">
            <OTag
              v-for="name in affectedNames(notice)"
              :key="name"
              size="xs"
              shape="rounded"
              variant="default-soft"
              :label="raw(name)"
            />
          </template>
          <OTag
            v-else
            size="xs"
            shape="rounded"
            variant="default-soft"
            :label="
              notice.component_ids.length
                ? t('statusPages.notices.componentsUnavailable')
                : t('statusPages.notices.allComponents')
            "
          />
        </div>
        <p class="text-text-secondary text-sm whitespace-pre-wrap">{{ raw(notice.body) }}</p>

        <div
          v-if="updatesByNotice[notice.id]?.length"
          class="border-border-subtle mt-1 flex flex-col gap-2 border-t pt-2"
        >
          <div
            v-for="update in updatesByNotice[notice.id]"
            :key="update.id"
            class="flex flex-col gap-0.5"
            :data-test="`status-page-notice-update-${update.id}`"
          >
            <p class="text-text-secondary text-sm whitespace-pre-wrap">{{ raw(update.body) }}</p>
            <OTimeCell
              :value="update.created_at"
              unit="us"
              mode="relative"
              class="text-text-secondary text-xs"
            />
          </div>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import statusPagesService, {
  type StatusPageNotice,
  type StatusPageNoticeUpdate,
} from "@/services/status_pages";
import { impactBadge, noticeStateBadge } from "./statusPageBadges";

const props = defineProps<{
  open: boolean;
  orgIdentifier: string;
  pageId: string;
  pageName: string;
  components: { id: string; name: string }[];
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  /** A notice was removed or resolved, or its false-alarm mark changed: the page health may have moved. */
  deleted: [];
}>();

const { t } = useI18nTyped();
const { confirm } = useConfirmDialog();

const notices = ref<StatusPageNotice[]>([]);
const updatesByNotice = ref<Record<string, StatusPageNoticeUpdate[]>>({});
const loading = ref(false);

const componentNamesById = computed(
  () => new Map(props.components.map((c) => [c.id, c.name] as const)),
);

// create_notice fans an empty component_ids out to every component, so empty reads "all", not "none".
function affectedNames(notice: StatusPageNotice): string[] {
  return notice.component_ids
    .map((id) => componentNamesById.value.get(id))
    .filter((name): name is string => !!name);
}

async function load() {
  if (!props.pageId) return;
  loading.value = true;
  try {
    const res = await statusPagesService.listNotices(props.orgIdentifier, props.pageId);
    notices.value = (res.data as StatusPageNotice[]) ?? [];
    // Best-effort per-notice fetch: a small admin-only list, not the hot
    // public path, so N+1 here is the right trade against a wider endpoint.
    const entries = await Promise.all(
      notices.value.map(async (n) => {
        try {
          const ures = await statusPagesService.listNoticeUpdates(props.orgIdentifier, n.id);
          return [n.id, (ures.data as StatusPageNoticeUpdate[]) ?? []] as const;
        } catch (err) {
          console.error(`[status-pages] failed to load updates for notice ${n.id}`, err);
          return [n.id, []] as const;
        }
      }),
    );
    updatesByNotice.value = Object.fromEntries(entries);
  } catch (err) {
    toast({ variant: "error", message: t("statusPages.notices.loadFailed") });
    console.error("[status-pages] failed to load notices", err);
  } finally {
    loading.value = false;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) load();
  },
  { immediate: true },
);

// ── False alarm ─────────────────────────────────────────────────────────
// Only an incident that synthetics opened: the owner edits or deletes a manual one.
function canMarkFalseAlarm(notice: StatusPageNotice): boolean {
  return notice.source === 0 && notice.kind === 0 && !notice.false_alarm;
}

const falseAlarmFor = ref<string | null>(null);
const falseAlarmReason = ref("");
const busyId = ref<string | null>(null);

function startFalseAlarm(notice: StatusPageNotice) {
  falseAlarmFor.value = notice.id;
  falseAlarmReason.value = "";
}

// The server's own message, shown as is.
function apiMessage(err: any): I18nText | undefined {
  const msg = err?.response?.data?.message || err?.response?.data?.error;
  return msg ? raw(String(msg)) : undefined;
}

async function markFalseAlarm(notice: StatusPageNotice) {
  const reason = falseAlarmReason.value.trim();
  if (!reason) return;
  busyId.value = notice.id;
  try {
    await statusPagesService.markFalsePositive(props.orgIdentifier, notice.id, reason);
    falseAlarmFor.value = null;
    toast({ variant: "success", message: t("statusPages.notices.falseAlarm.marked") });
    emit("deleted");
    await load();
  } catch (err: any) {
    toast({
      variant: "error",
      message: apiMessage(err) || t("statusPages.notices.falseAlarm.markFailed"),
    });
    console.error("[status-pages] mark false alarm failed", err);
  } finally {
    busyId.value = null;
  }
}

async function undoFalseAlarm(notice: StatusPageNotice) {
  busyId.value = notice.id;
  try {
    await statusPagesService.undoFalsePositive(props.orgIdentifier, notice.id);
    toast({ variant: "success", message: t("statusPages.notices.falseAlarm.restored") });
    emit("deleted");
    await load();
  } catch (err: any) {
    toast({
      variant: "error",
      message: apiMessage(err) || t("statusPages.notices.falseAlarm.undoFailed"),
    });
    console.error("[status-pages] undo false alarm failed", err);
  } finally {
    busyId.value = null;
  }
}

// The server refuses a state change on an incident that synthetics opened.
function canResolve(notice: StatusPageNotice): boolean {
  return notice.source === 1 && notice.state === 1;
}

async function resolveNotice(notice: StatusPageNotice) {
  const ok = await confirm({
    title: t("statusPages.notices.resolveTitle"),
    messageKeypath: "statusPages.notices.resolveBody",
    messageName: notice.title,
    confirmLabel: t("statusPages.notices.resolve"),
  });
  if (!ok) return;
  busyId.value = notice.id;
  try {
    await statusPagesService.updateNotice(props.orgIdentifier, notice.id, { state: 2 });
    toast({ variant: "success", message: t("statusPages.notices.resolved") });
    emit("deleted");
    await load();
  } catch (err: any) {
    toast({
      variant: "error",
      message: apiMessage(err) || t("statusPages.notices.resolveFailed"),
    });
    console.error("[status-pages] resolve notice failed", err);
  } finally {
    busyId.value = null;
  }
}

async function confirmDelete(notice: StatusPageNotice) {
  const ok = await confirm({
    title: t("statusPages.notices.deleteTitle"),
    messageKeypath: "statusPages.notices.deleteBody",
    messageName: notice.title,
    confirmVariant: "destructive",
  });
  if (!ok) return;
  const dismiss = toast({
    variant: "loading",
    message: t("statusPages.notices.deleting"),
    timeout: 0,
  });
  try {
    await statusPagesService.deleteNotice(props.orgIdentifier, notice.id);
    notices.value = notices.value.filter((n) => n.id !== notice.id);
    dismiss();
    toast({ variant: "success", message: t("statusPages.notices.deleted") });
    emit("deleted");
  } catch (err: any) {
    dismiss();
    toast({
      variant: "error",
      message:
        err?.response?.data?.message ||
        err?.response?.data?.error ||
        t("statusPages.notices.deleteFailed"),
    });
    console.error("[status-pages] delete notice failed", err);
  }
}
</script>
