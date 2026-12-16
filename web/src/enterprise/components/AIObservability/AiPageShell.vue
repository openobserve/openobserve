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
<!--
  AiPageShell — the ONE page header shared by every AI Observability page
  (Sessions, Agent Graph, Agent Behavior, LLM Insights). It reproduces today's
  per-page OPageLayout header EXACTLY — same markup, same class strings, same
  `data-test` pattern — parameterizing only what differs between pages:

    - `dataTest`  — the page prefix. Every page today derives its header
                    data-test values as `${prefix}-page`, `${prefix}-date-time`,
                    `${prefix}-refresh-btn` (e.g. Behavior = `ai-agent-behavior`,
                    Sessions = `ai-sessions`, Graph = `ai-agent-graph`, LLM =
                    `ai-llm-insights`). Passing the bare prefix reproduces all
                    three unchanged.
    - `title` / `icon` — resolved header content (each page owns
                    its own i18n keys / icon).
    - `dateState` — the shared useAiDateRange() state bound to the picker; no picker without it.
    - `lastRunAt` / `isLoading` — drive the refresh control.
    - `cancellable` — the refresh control is a Cancel button while loading.
    - `viewKey` — the page's view inputs for the Cancel rule (useAiCancelView); the body
                  wraps its data region in AiCancelGate.

  The default slot is the page body; `#subnav` is the scope bar / tabs strip.
  `date-change` / `refresh` / `cancel` are forwarded so each page wires its own effects.
-->
<template>
  <OPageLayout
    :data-test="`${dataTest}-page`"
    :title="header?.title ?? title"
    :icon="header?.icon ?? icon"
    :back="back"
    bleed
    :scroll="false"
    :tabs-below="hasTabs"
  >
    <template v-if="hasTabs" #header-tabs><AiSectionTabs /></template>
    <template v-if="$slots.title" #title><slot name="title" /></template>
    <template #actions>
      <slot name="actions" :shown-run-at="shownRunAt" />
      <!-- Compare mode (version-compare) makes windows per-version, so the
           page-level picker is disabled and explains why via a tooltip. Wrapping
           in OTooltip even when enabled is harmless — `disabled` on OTooltip
           itself suppresses the bubble in that case. -->
      <!-- The age leads the date picker, so the picker and Refresh sit together. -->
      <ORefreshAge
        v-if="dateState"
        :last-run-at="shownRunAt"
        :loading="isLoading"
        :data-test="`${dataTest}-refresh-age`"
      />
      <OTooltip
        v-if="dateState"
        :content="raw(dateDisabledTooltip ?? '')"
        :disabled="!dateDisabled || !dateDisabledTooltip"
      >
        <DateTime
          ref="dateTimeRef"
          auto-apply
          menu-align="end"
          calendar-presets
          :default-type="dateState.valueType"
          :default-absolute-time="{
            startTime: dateState.startTime ?? 0,
            endTime: dateState.endTime ?? 0,
          }"
          :default-relative-time="dateState.relativeTimePeriod ?? ''"
          :disable="dateDisabled"
          :data-test="`${dataTest}-date-time`"
          trigger-size="sm"
          class="h-8.5"
          @on:date-change="$emit('date-change', $event)"
        />
      </OTooltip>
      <!-- A page without a time range refreshes from its toolbar, as the list pages do. -->
      <AiRefreshControls
        v-if="dateState"
        :data-test="dataTest"
        size="header"
        :is-loading="isLoading"
        :last-run-at="lastRunAt"
        :cancellable="cancellable"
        shortcut-id="aiPageRefresh"
        @refresh="$emit('refresh')"
        @cancel="$emit('cancel')"
      />
    </template>

    <template v-if="$slots.subnav" #subnav><slot name="subnav" /></template>
    <slot />
  </OPageLayout>
</template>

<script setup lang="ts">
import { raw, type I18nText } from "@/types/i18n";
import { ref } from "vue";
import { provideAiCancelView, useShownRunAt } from "@/enterprise/composables/useAiCancelView";
import type { AiDateState } from "@/enterprise/composables/useAiDateRange";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import DateTime from "@/components/DateTime.vue";
import ORefreshAge from "@/lib/core/RefreshButton/ORefreshAge.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import AiSectionTabs from "./AiSectionTabs.vue";
import { useAiSectionTabs } from "./aiSectionTabs";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import AiRefreshControls from "./AiRefreshControls.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";

const { hasTabs, header } = useAiSectionTabs();

const props = withDefaults(
  defineProps<{
    /** Page prefix — the header derives `${dataTest}-page`,
      `${dataTest}-date-time`, `${dataTest}-refresh-btn` from it, reproducing
      each page's existing data-test values unchanged. */
    dataTest: string;
    /** Resolved page title (each page passes its own t(...) value). */
    title: I18nText;
    /** OPageHeader icon name. */
    icon: IconName;
    /** Shared AI date-range state (useAiDateRange().state) bound to the picker. */
    dateState?: AiDateState;
    /** Epoch-ms of the last refresh, shown on the refresh control (or null). */
    lastRunAt: number | null;
    /** Whether a refresh is in flight — disables + spins the refresh control,
      or turns it into Cancel when `cancellable`. */
    isLoading: boolean;
    /** The page handles `cancel`: while loading, the refresh control is an
      enabled Cancel button. Defaults to true. */
    cancellable?: boolean;
    /** Disables the page date-picker (version-compare modes with per-version
      windows: sinceRollout / manual). Defaults to false — every other page
      leaves the picker enabled. */
    dateDisabled?: boolean;
    /** Tooltip explaining WHY the picker is disabled. Only shown when
      `dateDisabled` is true. */
    dateDisabledTooltip?: I18nText;
    /** Scope, filter and other view inputs of the page itself, for the Cancel rule. */
    viewKey?: unknown;
    /** A sub-view of the page: the icon tile becomes the shared header Back button. */
    back?: { label?: I18nText; onClick: () => void; dataTest?: string };
  }>(),
  { cancellable: true, dateState: undefined, viewKey: undefined, back: undefined },
);

const emit = defineEmits<{
  (e: "date-change", payload: unknown): void;
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

// Exposed for parity with the per-page usage, which held a `dateTimeRef` to
// the picker. Pages that need the imperative handle can access it via a
// template ref on the shell's forwarded picker.
const dateTimeRef = ref<InstanceType<typeof DateTime> | null>(null);

const cancelView = provideAiCancelView({
  isLoading: () => props.isLoading,
  // A relative window moves on every Refresh, so its period, not its bounds, is the view.
  viewKey: () => {
    const date = props.dateState;
    const range =
      date?.valueType === "relative" ? date.relativeTimePeriod : [date?.startTime, date?.endTime];
    return [range, props.viewKey];
  },
  refresh: () => emit("refresh"),
});
// The header age follows the Cancel rule, as the Refresh tooltip does.
const { shownRunAt } = useShownRunAt(
  () => props.lastRunAt,
  () => props.isLoading,
  cancelView,
);

useShortcuts([
  {
    id: "aiPageRefresh",
    handler: () => {
      if (!isInputFocused() && !props.isLoading) cancelView.refresh();
    },
  },
]);

defineExpose({ dateTimeRef, cancelled: cancelView.cancelled });
</script>
