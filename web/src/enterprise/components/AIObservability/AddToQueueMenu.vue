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
  "Add To Queue" action: a button that drops the queue list directly, so a single
  row and a bulk selection share one path and neither opens a modal. A queue only
  accepts the scopes in its `allowedRefTypes`, so ineligible queues stay visible
  but disabled — seeing them is how you learn the queue exists.
-->
<template>
  <ODropdown v-model:open="open" :side="side" align="end">
    <template #trigger>
      <!-- `.stop` keeps the click inside a table row from also opening the row. -->
      <OButton
        v-if="compact && !splitAction"
        :variant="variant"
        :size="compactSize"
        :loading="busy"
        :disabled="disabled && !busy"
        :aria-label="label"
        :data-test="dataTest"
        @click.stop
      >
        <OIcon name="fact-check" size="sm" />
        <OTooltip side="bottom" :content="label" />
      </OButton>
      <!-- Split: the icon is its own action (annotate now), so the caret is what says a menu opens. -->
      <OButtonGroup v-else-if="compact" radius="sm" :data-test="dataTest">
        <!-- `.stop` keeps the click from reaching the dropdown trigger wrapper. -->
        <OButton
          :variant="variant"
          :size="compactSize"
          :loading="busy"
          :aria-label="actionLabel"
          @click.stop.prevent="emit('action')"
        >
          <OIcon name="fact-check" size="sm" />
          <OTooltip side="bottom" :content="actionLabel" />
        </OButton>
        <OButton
          :variant="variant"
          :size="compactSize"
          :disabled="disabled && !busy"
          tabindex="-1"
          aria-hidden="true"
        >
          <OIcon :name="open ? 'expand-less' : 'expand-more'" size="xs" />
        </OButton>
        <OTooltip side="bottom" :content="label" />
      </OButtonGroup>

      <OButton
        v-else
        :variant="variant"
        :size="size"
        icon-left="add"
        :loading="busy"
        :disabled="disabled && !busy"
        :data-test="dataTest"
      >
        {{ label }}
      </OButton>
    </template>

    <div class="min-w-64 py-1">
      <AddToQueueMenuItems
        :scope="scope"
        :queues="queues"
        :loading="loading"
        :disabled="disabled || busy"
        @select="onSelect"
        @manage="open = false"
      />
    </div>
  </ODropdown>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import type { I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import type { DropdownSide } from "@/lib/overlay/Dropdown/ODropdown.types";
import type { ButtonSize, ButtonVariant } from "@/lib/core/Button/OButton.types";
import type { DiscoveryScope } from "@/services/llm-discovery.service";
import type { LlmQueue } from "@/services/llm-queues.service";
import AddToQueueMenuItems from "./AddToQueueMenuItems.vue";

defineOptions({ name: "AddToQueueMenu" });

withDefaults(
  defineProps<{
    /** Scope of the rows being enqueued — decides which queues accept them. */
    scope: DiscoveryScope;
    queues: LlmQueue[];
    label: I18nText;
    loading?: boolean;
    busy?: boolean;
    /** Another add runs, so this one must wait. */
    disabled?: boolean;
    variant?: ButtonVariant;
    /** Size of the labelled trigger; a table footer passes "sm" to match its other bulk actions. */
    size?: ButtonSize;
    /** Compact trigger: one icon button, or an icon + caret group with `splitAction`; `label` is its tooltip and aria-label. */
    compact?: boolean;
    /** Segment size of the compact trigger; a page header passes "icon-toolbar" to match its buttons. */
    compactSize?: "icon-xs" | "icon-toolbar";
    /** Which way the menu opens — "top" only where the trigger sits at the page foot. */
    side?: DropdownSide;
    /** Split the compact trigger: the icon fires `action`, the caret opens the menu. */
    splitAction?: boolean;
    /** Tooltip/aria for the action segment when `splitAction` is set. */
    actionLabel?: I18nText;
    dataTest?: string;
  }>(),
  {
    loading: false,
    busy: false,
    disabled: false,
    variant: "outline",
    size: "sm-toolbar",
    compact: false,
    compactSize: "icon-xs",
    side: "bottom",
    splitAction: false,
    actionLabel: undefined,
    dataTest: undefined,
  },
);

const emit = defineEmits<{
  (_e: "select", _queue: LlmQueue): void;
  (_e: "open"): void;
  (_e: "action"): void;
}>();

const open = ref(false);

// Queues load on first open, never on page load.
watch(open, (isOpen) => {
  if (isOpen) emit("open");
});

function onSelect(queue: LlmQueue) {
  open.value = false;
  emit("select", queue);
}
</script>
