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
    - `title` / `subtitle` / `icon` — resolved header content (each page owns
                    its own i18n keys / icon).
    - `dateState` — the shared useAiDateRange() state bound to the picker.
    - `lastRunAt` / `isLoading` — drive the refresh control.
    - `cancellable` — the refresh control is a Cancel button while loading.

  The default slot is the page body; `#subnav` is the scope bar / tabs strip.
  `date-change` / `refresh` / `cancel` are forwarded so each page wires its own effects.
-->
<template>
  <OPageLayout
    :data-test="`${dataTest}-page`"
    :title="header?.title ?? title"
    :subtitle="header?.subtitle ?? subtitle"
    :icon="header?.icon ?? icon"
    bleed
    :scroll="false"
    :tabs-below="hasTabs"
  >
    <template v-if="hasTabs" #header-tabs><AiSectionTabs /></template>
    <template #actions>
      <!-- Last-refreshed indicator (staleness dot + relative time), left of the
           picker — the labeled Refresh button carries no timestamp of its own. -->
      <AiLastRefreshed
        class="me-1"
        :last-run-at="lastRunAt"
        :loading="isLoading"
        :data-test="`${dataTest}-last-refreshed`"
      />

      <!-- Compare mode (version-compare) makes windows per-version, so the
           page-level picker is disabled and explains why via a tooltip. Wrapping
           in OTooltip even when enabled is harmless — `disabled` on OTooltip
           itself suppresses the bubble in that case. -->
      <OTooltip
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
          class="h-8"
          @on:date-change="$emit('date-change', $event)"
        />
      </OTooltip>
      <!-- Refresh, or the dashboards' Cancel while a `cancellable` page loads.
           One element for both, so keyboard focus stays on it across the swap. -->
      <OButton
        :variant="showCancel ? 'cancel-query' : 'primary'"
        size="sm-toolbar"
        :icon-left="showCancel ? undefined : 'refresh'"
        :disabled="isLoading && !showCancel"
        :loading="isLoading && !showCancel"
        :data-test="`${dataTest}-refresh-btn`"
        @click="showCancel ? $emit('cancel') : $emit('refresh')"
      >
        <template v-if="showCancel">
          <OIcon name="cancel" size="sm" class="md:hidden" />
          <!-- Both labels share one grid cell: Cancel keeps the Refresh width, so the picker beside it does not shift. -->
          <span class="grid items-center justify-items-center max-md:sr-only">
            <span
              class="invisible col-start-1 row-start-1 flex items-center gap-1.5"
              aria-hidden="true"
            >
              <OIcon name="refresh" size="sm" />{{ t("common.refresh") }}
            </span>
            <span class="col-start-1 row-start-1">{{ t("common.cancel") }}</span>
          </span>
        </template>
        <!-- Icon-only on phones so the actions share the title row; sr-only keeps the button named. -->
        <span v-else class="max-md:sr-only">{{ t("common.refresh") }}</span>
      </OButton>
    </template>

    <template v-if="$slots.subnav" #subnav><slot name="subnav" /></template>
    <slot />
  </OPageLayout>
</template>

<script setup lang="ts">
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { computed, ref } from "vue";
import type { AiDateState } from "@/enterprise/composables/useAiDateRange";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import DateTime from "@/components/DateTime.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import AiSectionTabs from "./AiSectionTabs.vue";
import { useAiSectionTabs } from "./aiSectionTabs";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import AiLastRefreshed from "./AiLastRefreshed.vue";

const { t } = useI18nTyped();
const { hasTabs, header } = useAiSectionTabs();

const props = defineProps<{
  /** Page prefix — the header derives `${dataTest}-page`,
      `${dataTest}-date-time`, `${dataTest}-refresh-btn` from it, reproducing
      each page's existing data-test values unchanged. */
  dataTest: string;
  /** Resolved page title (each page passes its own t(...) value). */
  title: I18nText;
  /** Resolved page subtitle. */
  subtitle: I18nText;
  /** OPageHeader icon name. */
  icon: IconName;
  /** Shared AI date-range state (useAiDateRange().state) bound to the picker. */
  dateState: AiDateState;
  /** Epoch-ms of the last refresh, shown on the refresh control (or null). */
  lastRunAt: number | null;
  /** Whether a refresh is in flight — disables + spins the refresh control,
      or turns it into Cancel when `cancellable`. */
  isLoading: boolean;
  /** The page handles `cancel`: while loading, the refresh control is an
      enabled Cancel button. Defaults to false. */
  cancellable?: boolean;
  /** Disables the page date-picker (version-compare modes with per-version
      windows: sinceRollout / manual). Defaults to false — every other page
      leaves the picker enabled. */
  dateDisabled?: boolean;
  /** Tooltip explaining WHY the picker is disabled. Only shown when
      `dateDisabled` is true. */
  dateDisabledTooltip?: I18nText;
}>();

defineEmits<{
  (e: "date-change", payload: unknown): void;
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

const showCancel = computed(() => props.cancellable && props.isLoading);

// Exposed for parity with the per-page usage, which held a `dateTimeRef` to
// the picker. Pages that need the imperative handle can access it via a
// template ref on the shell's forwarded picker.
const dateTimeRef = ref<InstanceType<typeof DateTime> | null>(null);
defineExpose({ dateTimeRef });
</script>
