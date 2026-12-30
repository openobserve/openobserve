<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- An update never runs without this preview, and an edited detection is never overwritten. -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import securitySigma, { type DetectionContent } from "@/services/securitySigma";
import { foldDiff, yamlLineDiff, type DiffRow } from "@/utils/security/content";

export interface ContentUpdateTarget {
  alertId: string;
  name: string;
  stream: string;
  sourceType: string;
}

const props = defineProps<{
  open: boolean;
  orgId: string;
  target: ContentUpdateTarget | null;
  canAuthor: boolean;
}>();
const emit = defineEmits<{
  "update:open": [open: boolean];
  updated: [version: number];
  fork: [target: ContentUpdateTarget, version: number];
  openRule: [sigmaId: string];
}>();

const { t } = useI18nTyped();
const content = ref<DetectionContent | null>(null);
const loadError = ref<I18nText | null>(null);
const loading = ref(false);
const saving = ref(false);
/** The detection `content` previews; an update may only act on that one. */
const contentFor = ref<string | null>(null);
/** Bumped by every load, so a preview that answers after the target changed is dropped. */
let loadSeq = 0;

watch(
  () => [props.open, props.target?.alertId, props.orgId] as const,
  async ([open, alertId, orgId]) => {
    const seq = ++loadSeq;
    content.value = null;
    contentFor.value = null;
    loadError.value = null;
    loading.value = false;
    saving.value = false;
    if (!open || !alertId) return;
    loading.value = true;
    try {
      const { data } = await securitySigma.detectionContent(orgId, alertId);
      if (seq !== loadSeq) return;
      content.value = data;
      contentFor.value = alertId;
    } catch (e: any) {
      if (seq !== loadSeq) return;
      loadError.value = raw(e?.response?.data?.message) || t("siem.content.version.loadError");
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  },
  { immediate: true },
);

const diff = computed<DiffRow[]>(() =>
  content.value?.latest_yaml
    ? foldDiff(yamlLineDiff(content.value.installed_yaml, content.value.latest_yaml))
    : [],
);
const latest = computed(() => content.value?.latest_version ?? 0);
const installed = computed(() => content.value?.installed_version ?? 0);
const canUpdate = computed(
  () => content.value?.state === "update_available" && !content.value.refusal,
);
const canFork = computed(() => content.value?.state === "edited" && latest.value > installed.value);
const replacement = computed(() =>
  content.value?.state === "deprecated" ? content.value.superseded_by : null,
);

const primaryLabel = computed<I18nText | undefined>(() => {
  if (canUpdate.value) return t("siem.content.version.update");
  if (canFork.value) return t("siem.content.version.fork", { version: latest.value });
  if (replacement.value) return t("siem.content.version.openReplacement");
  return undefined;
});

function close() {
  emit("update:open", false);
}

async function primary() {
  const target = props.target;
  if (!target || !content.value || contentFor.value !== target.alertId) return;
  if (canFork.value) {
    emit("fork", target, latest.value);
    close();
    return;
  }
  if (replacement.value) {
    emit("openRule", replacement.value);
    close();
    return;
  }
  // A save that outlives its preview still refreshes the list, but never closes the next one.
  const seq = loadSeq;
  saving.value = true;
  try {
    const { data } = await securitySigma.updateDetectionContent(props.orgId, target.alertId);
    analytics.track("security_detection_content_updated", { version: data.version });
    toast({
      variant: "success",
      message: t("siem.content.version.updated", { name: target.name, version: data.version }),
    });
    emit("updated", data.version);
    if (seq === loadSeq) close();
  } catch (e: any) {
    toast({
      variant: "error",
      message: raw(e?.response?.data?.message) || t("siem.content.version.updateFailed"),
    });
  } finally {
    if (seq === loadSeq) saving.value = false;
  }
}

const diffClass = (row: DiffRow) =>
  row.kind === "added"
    ? "bg-status-success-bg text-status-success-text"
    : row.kind === "removed"
      ? "bg-status-error-bg text-status-error-text"
      : "text-text-secondary";
const marker = (row: DiffRow) => (row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " ");
</script>

<template>
  <ODialog
    :open="open"
    size="lg"
    nested
    :title="t('siem.content.version.reviewTitle')"
    :sub-title="target ? raw(target.name) : undefined"
    :primary-button-label="canAuthor ? primaryLabel : undefined"
    :primary-button-loading="saving"
    :primary-button-disabled="loading || !content"
    primary-button-data-test="security-content-update-primary"
    :secondary-button-label="t('siem.common.close')"
    secondary-button-data-test="security-content-update-close"
    data-test="security-content-update-dialog"
    @update:open="emit('update:open', $event)"
    @click:primary="primary"
    @click:secondary="close"
  >
    <div class="flex flex-col gap-3">
      <OBanner v-if="loadError" variant="error" icon="error-outline" dense>{{ loadError }}</OBanner>
      <template v-else-if="content">
        <div class="flex flex-wrap items-center gap-2">
          <OTag variant="default-soft" size="sm" data-test="security-content-update-installed">{{
            t("siem.content.version.installedVersion", { version: installed })
          }}</OTag>
          <OTag
            v-if="latest"
            variant="primary-soft"
            size="sm"
            data-test="security-content-update-latest"
            >{{ t("siem.content.version.latestVersion", { version: latest }) }}</OTag
          >
        </div>
        <OBanner
          v-if="content.refusal"
          :variant="content.state === 'deprecated' ? 'warning' : 'info'"
          icon="info-outline"
          dense
          data-test="security-content-update-refusal"
          >{{ raw(content.refusal) }}</OBanner
        >
        <p v-if="canFork" class="text-text-secondary text-sm">
          {{ t("siem.content.version.forkHint", { version: latest }) }}
        </p>
        <div
          v-if="diff.length"
          class="border-border-default rounded-surface max-h-96 overflow-auto border py-1 font-mono text-xs"
          data-test="security-content-update-diff"
        >
          <div
            v-for="(row, i) in diff"
            :key="i"
            :class="['px-3 whitespace-pre-wrap', diffClass(row)]"
            :data-test="`security-content-update-diff-${row.kind}`"
          >
            <template v-if="row.kind === 'folded'">{{
              t("siem.content.version.folded", { n: row.count }, row.count)
            }}</template>
            <template v-else
              ><span aria-hidden="true">{{ raw(marker(row)) }} </span
              ><span v-if="row.kind !== 'same'" class="sr-only"
                >{{
                  row.kind === "added"
                    ? t("siem.content.version.addedLine")
                    : t("siem.content.version.removedLine")
                }} </span
              >{{ raw(row.text) }}</template
            >
          </div>
        </div>
      </template>
    </div>
  </ODialog>
</template>
