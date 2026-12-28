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

<!-- The shown run's report as the agent wrote it, or why there is none. -->
<template>
  <p
    v-if="loading && !html"
    data-test="rca-report-tab-loading"
    role="status"
    class="text-text-secondary m-0 flex items-center gap-2 text-sm"
  >
    <OSpinner variant="dots" size="xs" />
    {{ t("alerts.incidents.rcaRun.loadingReport") }}
  </p>
  <RcaReportLoadError v-else-if="failed && !html" @retry="$emit('retry-report')" />
  <RcaReportIndex
    v-else-if="html"
    data-test="rca-report-tab-content"
    :html="html"
    :is-dark-mode="isDark"
  >
    <template #actions>
      <span class="ms-auto flex shrink-0 items-center gap-1">
        <OButton
          v-if="showOpenThread"
          data-test="rca-report-open-thread-btn"
          variant="outline"
          size="sm"
          icon-left="forum"
          @click="$emit('open-thread')"
        >
          {{ t("alerts.incidents.rcaLight.openThread") }}
        </OButton>
        <OTooltip v-if="canCopySummary" :content="t('alerts.incidents.v8.analysis.copySummary')">
          <OButton
            data-test="rca-report-copy-summary-btn"
            variant="ghost"
            size="icon-sm"
            icon-left="article"
            :aria-label="t('alerts.incidents.v8.analysis.copySummary')"
            @click="$emit('copy-summary')"
          />
        </OTooltip>
        <OTooltip :content="t('alerts.incidents.rcaCopy')">
          <OButton
            ref="copyButton"
            data-test="rca-report-copy-btn"
            variant="ghost"
            size="icon-sm"
            icon-left="content-copy"
            :aria-label="t('alerts.incidents.rcaCopy')"
            @click="$emit('copy-report')"
          />
        </OTooltip>
        <OTooltip :content="t('alerts.incidents.rcaDownload')">
          <OButton
            data-test="rca-report-download-btn"
            variant="ghost"
            size="icon-sm"
            icon-left="download"
            :aria-label="t('alerts.incidents.rcaDownload')"
            @click="$emit('download-report')"
          />
        </OTooltip>
      </span>
      <RcaCopyPreview :text="copyPreview" :anchor="copyAnchor" @close="$emit('close-preview')" />
    </template>
  </RcaReportIndex>
  <RcaFailedNotice
    v-else-if="failedAnalyses && cardState === 'failed'"
    class="max-w-215"
    :failed="failedAnalyses"
    :timezone="timezone"
    short
    @open-analysis="$emit('open-analysis')"
  />
  <section
    v-else
    :data-test="running ? 'rca-report-pending-panel' : 'rca-report-none-panel'"
    class="rounded-default border-border-default bg-surface-base flex max-w-215 flex-col items-start gap-2 border p-6"
  >
    <RcaPill
      v-if="running"
      :tone="waitingInput ? 'warn' : 'neutral'"
      :icon="waitingInput ? 'block' : null"
      :spinner="!waitingInput"
    >
      {{
        waitingInput
          ? t("alerts.incidents.rcaRun.state.waitingInput")
          : t("alerts.incidents.rcaRun.state.investigating")
      }}
    </RcaPill>
    <h2 class="text-text-heading m-0 text-base font-bold">
      {{
        running
          ? t("alerts.incidents.rcaRun.reportAfterRun")
          : t("alerts.incidents.rcaRun.noReportTitle")
      }}
    </h2>
    <p class="text-text-body text-compact m-0">
      {{
        running
          ? t("alerts.incidents.v8.analysis.reportRunningText")
          : t("alerts.incidents.v8.analysis.noReportText")
      }}
    </p>
    <OButton
      data-test="rca-report-follow-thread"
      variant="outline"
      size="sm"
      icon-left="forum"
      @click="running ? $emit('open-thread') : $emit('open-analysis')"
    >
      {{
        running
          ? t("alerts.incidents.rcaRun.followInThread")
          : t("alerts.incidents.v8.analysis.openAnalysisView")
      }}
    </OButton>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, type ComponentPublicInstance } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useTheme } from "@/composables/useTheme";
import { useI18nTyped } from "@/types/i18n";
import type { RcaCardState } from "@/utils/incidents/rcaThread";
import RcaCopyPreview from "./RcaCopyPreview.vue";
import RcaFailedNotice from "./RcaFailedNotice.vue";
import type { RcaFailedAnalyses } from "./rcaLight";
import RcaPill from "./RcaPill.vue";
import RcaReportIndex from "./RcaReportIndex.vue";
import RcaReportLoadError from "./RcaReportLoadError.vue";

const props = withDefaults(
  defineProps<{
    /** Sanitized report HTML from renderRcaReport; empty when the run has none. */
    html: string;
    loading?: boolean;
    failed?: boolean;
    cardState: RcaCardState;
    waitingInput?: boolean;
    failedAnalyses?: RcaFailedAnalyses | null;
    timezone: string;
    canCopySummary?: boolean;
    /** The run has a thread that does not show now. */
    showOpenThread?: boolean;
    /** The Markdown Copy report just put on the clipboard; null hides the preview. */
    copyPreview?: string | null;
  }>(),
  {
    loading: false,
    failed: false,
    waitingInput: false,
    failedAnalyses: null,
    canCopySummary: false,
    showOpenThread: false,
    copyPreview: null,
  },
);

defineEmits<{
  "copy-report": [];
  "copy-summary": [];
  "download-report": [];
  "close-preview": [];
  "open-thread": [];
  "open-analysis": [];
  "retry-report": [];
}>();

const { t } = useI18nTyped();
const { isDark } = useTheme();

const running = computed(() => props.cardState === "investigating");
const copyButton = ref<ComponentPublicInstance | null>(null);
const copyAnchor = computed(() => (copyButton.value?.$el as Element | undefined) ?? null);
</script>
