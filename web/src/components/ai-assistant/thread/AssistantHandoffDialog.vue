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
  <ODialog
    :open="open"
    size="md"
    :title="t('assistant.codingAgent.title')"
    :primary-button-label="
      copied ? t('assistant.codingAgent.copied') : t('assistant.codingAgent.copy')
    "
    :primary-button-disabled="!text"
    primary-button-data-test="assistant-handoff-copy"
    data-test="assistant-handoff-dialog"
    @update:open="(value) => emit('update:open', value)"
    @click:primary="copy"
  >
    <div class="flex flex-col gap-3" data-dd-privacy="mask">
      <ORadioGroup
        :model-value="mode"
        orientation="horizontal"
        :label="t('assistant.codingAgent.mode')"
        data-test="assistant-handoff-mode"
        @update:model-value="(value) => pick(value === 'full' ? 'full' : 'summary')"
      >
        <ORadio
          value="full"
          :label="t('assistant.codingAgent.full')"
          data-test="assistant-handoff-mode-full"
        />
        <ORadio
          value="summary"
          :label="t('assistant.codingAgent.summary')"
          data-test="assistant-handoff-mode-summary"
        />
      </ORadioGroup>
      <div
        v-if="state === 'loading'"
        class="border-border-default bg-surface-subtle text-text-secondary rounded-default flex h-[min(22.5rem,60vh)] items-start gap-2 border p-3 text-sm"
        role="status"
        data-test="assistant-handoff-loading"
      >
        <OSpinner size="xs" />
        <span>{{ loadingText }}</span>
      </div>
      <div
        v-else-if="state === 'error'"
        class="border-border-default bg-surface-subtle rounded-default flex h-[min(22.5rem,60vh)] flex-col items-start gap-2 border p-3"
        role="alert"
        data-test="assistant-handoff-error"
      >
        <OText as="p" class="break-words">{{ errorText }}</OText>
        <OButton variant="outline" size="sm" data-test="assistant-handoff-retry" @click="retry">{{
          t("common.retry")
        }}</OButton>
      </div>
      <div
        v-else-if="state === 'idle'"
        class="border-border-default rounded-default flex h-[min(22.5rem,60vh)] flex-col items-start gap-3 border p-3"
        data-test="assistant-handoff-idle"
      >
        <OText as="p" class="text-text-secondary text-sm">{{
          t("assistant.codingAgent.summaryIdle")
        }}</OText>
        <OButton
          variant="outline"
          size="sm"
          data-test="assistant-handoff-generate"
          @click="retry"
          >{{ t("assistant.codingAgent.generate") }}</OButton
        >
      </div>
      <div
        v-else
        ref="previewEl"
        class="flex h-[min(22.5rem,60vh)] flex-col gap-1"
        data-test="assistant-handoff-ready"
      >
        <div
          v-if="mode === 'summary'"
          class="flex min-h-7 shrink-0 items-center justify-between gap-2"
          data-test="assistant-handoff-summary-bar"
        >
          <OText as="p" variant="meta" data-test="assistant-handoff-partial">{{ partial }}</OText>
          <OButton
            variant="ghost"
            size="xs"
            icon-left="refresh"
            data-test="assistant-handoff-regenerate"
            @click="retry"
            >{{ t("assistant.codingAgent.regenerate") }}</OButton
          >
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto" data-test="assistant-handoff-scroll">
          <OCodeBlock
            :code="text"
            lang="markdown"
            :highlight="false"
            :toolbar="false"
            :copyable="false"
            wrap
            padded
            class="my-0!"
            data-test="assistant-handoff-preview"
          />
        </div>
      </div>
      <OText as="p" variant="meta" data-test="assistant-handoff-note">{{ note }}</OText>
    </div>
  </ODialog>
</template>

<script lang="ts">
import type { HandoffSummary, Sid } from "@/composables/assistant";

export interface AssistantHandoffDialogProps {
  open: boolean;
  org: string;
  sid: Sid | null;
  /** The server id of the newest answer; the summary covers the chat through it. */
  turnId: string | null;
}

export type HandoffMode = "summary" | "full";

const COPIED_MS = 2000;

// Summaries outlive the dialog, so reopening or switching modes never asks the model again.
const summaries = new Map<string, HandoffSummary>();
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

import { handoffSummary, toAssistantError, useChatExport } from "@/composables/assistant";
import { errorTitle } from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";

const props = defineProps<AssistantHandoffDialogProps>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const exporter = useChatExport();

const mode = ref<HandoffMode>("full");
const summary = ref<HandoffSummary | null>(null);
const full = ref<string | null>(null);
const loading = ref(false);
const error = ref<I18nText | null>(null);
const copied = ref(false);
const copyFailed = ref(false);
const previewEl = ref<HTMLElement | null>(null);
// A reply for an earlier open or mode must not land in this one.
let request = 0;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const text = computed(() => (mode.value === "summary" ? summary.value?.text : full.value) ?? "");
const state = computed(() => {
  if (loading.value) return "loading";
  if (error.value) return "error";
  return mode.value === "summary" && !summary.value ? "idle" : "ready";
});
const cacheKey = computed(() => `${props.org}:${props.sid}:${props.turnId}`);
const loadingText = computed<I18nText>(() =>
  mode.value === "summary"
    ? t("assistant.codingAgent.generating")
    : t("assistant.codingAgent.preparing"),
);
const errorText = computed(() => error.value ?? "");
const partial = computed<I18nText | null>(() => {
  const s = summary.value;
  if (mode.value !== "summary" || !s) return null;
  if (s.turnsUsed < s.turnsTotal)
    return t("assistant.codingAgent.partial", { used: s.turnsUsed, total: s.turnsTotal });
  return s.truncated ? t("assistant.codingAgent.partialCut") : null;
});
const note = computed<I18nText>(() =>
  copyFailed.value
    ? t("assistant.codingAgent.copyManually", { keys: raw(copyKeys()) })
    : t("assistant.codingAgent.disclaimer"),
);

function copyKeys(): string {
  return /mac|iphone|ipad/i.test(globalThis.navigator?.platform ?? "") ? "⌘C" : "Ctrl+C";
}

async function load(): Promise<void> {
  const ask = ++request;
  error.value = null;
  copyFailed.value = false;
  loading.value = true;
  try {
    if (mode.value === "summary") await loadSummary(ask);
    else await loadFull(ask);
  } catch (cause) {
    if (ask === request) {
      const { key, params } = errorTitle(toAssistantError(cause), { t });
      error.value = t(key, params);
    }
  } finally {
    if (ask === request) loading.value = false;
  }
}

async function loadSummary(ask: number): Promise<void> {
  if (!props.sid || !props.turnId) {
    error.value = t("assistant.codingAgent.unsaved");
    return;
  }
  const key = cacheKey.value;
  const result = await handoffSummary(props.org, props.sid, props.turnId);
  summaries.set(key, result);
  if (ask === request) summary.value = result;
}

async function loadFull(ask: number): Promise<void> {
  const result = props.sid ? await exporter.fullMarkdown(props.sid) : null;
  if (ask !== request) return;
  if (result === null) error.value = t("assistant.history.downloadFailed");
  else full.value = result;
}

function pick(next: HandoffMode): void {
  if (mode.value === next) return;
  mode.value = next;
  copied.value = false;
  request += 1;
  loading.value = false;
  error.value = null;
  if (next === "full" && !full.value) void load();
}

function retry(): void {
  void load();
}

async function copy(): Promise<void> {
  if (!text.value) return;
  const ok = await copyToClipboard(text.value, t, { silent: true });
  copyFailed.value = !ok;
  if (!ok) {
    selectPreview();
    return;
  }
  copied.value = true;
  trackAssistant("ai_thread_action", { action: "copy_for_agent", format: mode.value });
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copied.value = false), COPIED_MS);
}

// A blocked clipboard leaves the shortcut: the whole preview is selected for it.
function selectPreview(): void {
  const root = previewEl.value;
  const target = root?.querySelector("code") ?? root?.querySelector("pre");
  const selection = globalThis.getSelection?.();
  if (!target || !selection) return;
  const range = document.createRange();
  range.selectNodeContents(target);
  selection.removeAllRanges();
  selection.addRange(range);
}

// Opening shows the full conversation, built locally; the summary waits for Generate.
watch(
  () => [props.open, props.sid, props.turnId] as const,
  ([open], before) => {
    if (!open) return;
    const reopened = !before?.[0];
    if (before && (before[1] !== props.sid || before[2] !== props.turnId)) full.value = null;
    summary.value = summaries.get(cacheKey.value) ?? null;
    if (reopened) {
      mode.value = "full";
      copied.value = false;
      full.value = null;
    }
    if (mode.value === "full" && !full.value) void load();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer);
});
</script>
