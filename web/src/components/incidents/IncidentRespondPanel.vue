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
  <section
    v-if="layout.state !== 'cut'"
    ref="section"
    :data-respond-panel="panel"
    :aria-labelledby="titleId"
    class="min-w-0"
    :class="surface"
  >
    <OButton
      v-if="useToggleRow"
      data-respond-toggle
      variant="row"
      size="sm"
      class="w-full items-center gap-2! px-3! text-xs motion-reduce:transition-none"
      :class="[
        phone ? 'h-auto! min-h-11 whitespace-normal' : 'h-10! rounded-none',
        { 'flex-wrap': phone && $slots['phone-meta'] },
      ]"
      v-bind="toggleAttrs"
      @click="toggle"
    >
      <span
        class="flex flex-1 items-center gap-2 text-start"
        :class="phone && $slots['phone-meta'] ? 'min-w-min' : 'min-w-0'"
      >
        <OIcon
          v-if="phone"
          :name="line ? 'chevron-right' : 'expand-more'"
          size="xs"
          class="text-text-secondary shrink-0"
        />
        <AssistantSpark v-if="panel === 'cause'" :size="16" muted />
        <OIcon v-else-if="icon" :name="icon" size="xs" class="text-text-secondary shrink-0" />
        <span :id="titleId" class="text-text-heading shrink-0 font-medium">{{ title }}</span>
        <span
          v-if="line && !stackedLine"
          class="truncate"
          :class="layout.tone ? lineTone : 'text-text-secondary'"
          :title="summary"
        >
          {{ summary }}
        </span>
      </span>
      <slot v-if="!line && phone" name="phone-meta">
        <span v-if="phoneMeta" class="text-text-secondary max-w-1/2 min-w-0 truncate text-end">
          {{ phoneMeta }}
        </span>
      </slot>
      <OIcon v-if="!phone" name="chevron-right" size="xs" class="text-text-secondary" />
    </OButton>
    <div v-if="stackedLine" class="text-compact flex items-center justify-between gap-2 px-3 pb-2">
      <span v-if="summary" class="min-w-0 wrap-anywhere" :class="lineTone">{{ summary }}</span>
      <slot name="line-action" />
    </div>
    <div
      v-if="!useToggleRow"
      class="flex min-w-0 items-center"
      :class="
        phone
          ? 'min-h-11 flex-wrap gap-2 px-3'
          : line
            ? 'h-9.5 gap-1.5 px-1.5'
            : 'h-9 gap-2 ps-1.5 pe-3'
      "
    >
      <OButton
        v-if="panel !== 'timeline' && !hideToggle"
        data-respond-toggle
        variant="ghost"
        size="icon-xs-sq"
        class="rounded-default motion-reduce:transition-none"
        :class="layout.held ? heldClass : ''"
        v-bind="toggleAttrs"
        @click="toggle"
      >
        <OIcon :name="line ? 'chevron-right' : 'expand-more'" size="sm" class="size-4.5!" />
      </OButton>
      <h2
        :id="titleId"
        tabindex="-1"
        class="text-text-heading text-compact flex shrink-0 items-center gap-1.5 font-semibold"
      >
        <AssistantSpark v-if="panel === 'cause'" :size="16" muted />
        <OIcon v-else-if="icon" :name="icon" size="sm" class="text-text-secondary" />
        {{ title }}
      </h2>
      <slot v-if="!line" name="title-adjacent" />
      <span
        v-if="line"
        class="text-compact min-w-0 flex-1"
        :class="[lineTone, !phone && layout.deterioration ? 'line-clamp-2' : 'truncate']"
        :title="summary"
      >
        {{ summary }}
      </span>
      <slot v-if="line" name="line-action" />
      <span
        v-if="reason && (panel !== 'similar' || reason !== summary)"
        tabindex="0"
        :title="t('alerts.incidents.v2.respond.ruleHint')"
        :class="line && layout.deterioration ? 'max-sm:hidden' : ''"
        class="bg-surface-subtle text-text-heading rounded-default inline-flex h-5 min-w-0 shrink-0 items-center gap-1 px-1.5 text-xs font-medium max-sm:max-w-28"
      >
        <OIcon name="info-outline" size="xs" class="text-text-secondary size-3.5" />
        <span class="truncate" :title="reason">{{ reason }}</span>
      </span>
      <div
        v-if="$slots.right"
        class="ms-auto flex min-w-0 items-center"
        :class="panel === 'cause' && !line ? 'flex-1' : ''"
      >
        <slot name="right" />
      </div>
    </div>
    <div :id="bodyId" v-show="!line" :class="$slots.default ? 'px-3 pb-2.5' : ''">
      <div v-if="$slots['body-toolbar']" class="mb-2 flex min-w-0">
        <slot name="body-toolbar" />
      </div>
      <div
        v-if="phone && ($slots['title-adjacent'] || ($slots.right && !$slots['phone-meta']))"
        class="flex min-w-0 flex-wrap items-center gap-2"
      >
        <slot name="title-adjacent" />
        <slot v-if="!$slots['phone-meta']" name="right" />
      </div>
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { formatRespondMessage, isRespondLine } from "@/utils/incidents/respondRules";
import type {
  RespondMessage,
  RespondPanel,
  RespondPanelLayout,
} from "@/utils/incidents/respondRules.types";

const props = defineProps<{
  panel: RespondPanel;
  layout: RespondPanelLayout;
  timezone: string;
  titleOverride?: I18nText;
  hideToggle?: boolean;
  phone?: boolean;
  phoneMeta?: I18nText;
}>();

const emit = defineEmits<{ toggle: [] }>();
const section = ref<HTMLElement | null>(null);
const { t } = useI18nTyped();
const id = useId();
const titleId = `${id}-title`;
const bodyId = `${id}-body`;

const icons: Partial<Record<RespondPanel, IconName>> = {
  started: "search",
  impact: "trending-up",
  changed: "history",
  next: "bolt",
  recovery: "stacked-line-chart",
  alerts: "notifications-active",
  similar: "history",
};
const icon = computed(() =>
  props.phone && props.panel === "timeline" ? "history" : icons[props.panel],
);
const title = computed(
  () => props.titleOverride ?? t(`alerts.incidents.v2.respond.panels.${props.panel}`),
);
const line = computed(() => isRespondLine(props.layout.state));
const stackedLine = computed(() => props.phone && line.value && props.panel === "next");
const railLine = computed(() => props.panel === "alerts" && line.value);
const useToggleRow = computed(() => (props.phone && !props.hideToggle) || railLine.value);
const text = (message?: RespondMessage) =>
  message ? formatRespondMessage(t, message, props.timezone) : undefined;
const reason = computed(() => text(props.layout.reason));
const summary = computed(() => text(props.layout.deterioration ?? props.layout.summary));

const heldClass =
  "bg-accent/22! text-accent-on-tint! inset-ring-[0.09375rem] inset-ring-accent dark:bg-accent/30!";
const toggleAttrs = computed(() => ({
  "aria-expanded": !line.value,
  "aria-controls": bodyId,
  "aria-label":
    railLine.value && summary.value
      ? t("alerts.incidents.v2.respond.expandWithSummary", {
          panel: title.value,
          summary: summary.value,
        })
      : t(line.value ? "alerts.incidents.v2.respond.expand" : "alerts.incidents.v2.respond.fold", {
          panel: title.value,
        }),
  "aria-description": props.layout.held ? t("alerts.incidents.v2.respond.held") : undefined,
}));
const surface = computed(() => {
  if (props.panel === "timeline") return "px-1.5";
  if (railLine.value) {
    return props.layout.held
      ? `border-border-subtle border-y ${heldClass}`
      : "border-border-subtle border-y";
  }
  const tone = props.panel === "next" && !line.value ? undefined : props.layout.tone;
  const border = tone
    ? {
        danger: "border-priority-p1",
        warning: "border-badge-warning-soft-text",
        info: "border-badge-blue-ol-border",
        success: "border-badge-success-ol-border",
      }[tone]
    : "border-border-default dark:border-border-subtle";
  return `bg-surface-base dark:bg-surface-panel rounded-surface border ${border}`;
});
function toggle(event: MouseEvent) {
  const restoreFocus = props.panel === "alerts" && document.activeElement === event.currentTarget;
  emit("toggle");
  if (restoreFocus) {
    void nextTick(() => section.value?.querySelector("button")?.focus({ preventScroll: true }));
  }
}

const lineTone = computed(() => {
  if (props.layout.tone === "danger") return "text-badge-error-soft-text";
  if (props.layout.tone === "warning") return "text-badge-warning-soft-text";
  return "text-text-body";
});
</script>
