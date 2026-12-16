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
  The one entry point for "create an alert from here", in whichever shape the
  host surface needs: a dropdown item, a button, a page-header toolbar button,
  or a bare icon button.

  A surface supplies `source` and `build`; this owns the label, icon, disabled
  tooltip, confirm dialog, and the hand-off to the alert form. That is what
  keeps integration down to an adapter plus two i18n keys — see the design's
  §4, "Integrating a new surface".

  `build` is called on click, never on render, so merely displaying the item
  costs the host nothing.
-->

<template>
  <ODropdownItem
    v-if="variant === 'menu-item'"
    :disabled="!!blockedReason"
    focusable-unavailable
    :description="blockedReason || note"
    :data-test="dataTest"
    @select="onActivate"
  >
    <!-- Host menus present icons differently — the logs More menu badges them,
         the dashboards panel menu does not — so the presentation is the host's
         call while the icon NAME stays the registry's. -->
    <template #icon-left>
      <slot name="icon-left" :icon="icon">
        <OIcon :name="icon" size="sm" />
      </slot>
    </template>
    <span>{{ label }}</span>
  </ODropdownItem>

  <!-- A disabled button fires no pointer events, so the span is the tooltip's hover target. -->
  <OTooltip v-else-if="locked" :content="lockedReason">
    <span class="inline-flex">
      <OButton
        :variant="lockedButton.variant"
        :size="lockedButton.size"
        disabled
        icon-left="lock"
        :aria-label="label"
        :data-test="dataTest"
      >
        <span v-if="variant !== 'icon'" :class="{ 'max-md:hidden': variant === 'toolbar' }">{{
          label
        }}</span>
      </OButton>
    </span>
  </OTooltip>

  <OButton
    v-else-if="variant === 'button'"
    :variant="buttonVariant"
    size="sm-action"
    :disabled="!!blockedReason"
    focusable-unavailable
    :icon-left="icon"
    :data-test="dataTest"
    @click="onActivate"
  >
    <template #unavailable-reason>{{ blockedReason }}</template>
    {{ label }}
    <OTooltip
      v-if="blockedReason || note"
      :content="blockedReason || note || undefined"
      side="top"
    />
  </OButton>

  <OButton
    v-else-if="variant === 'toolbar'"
    variant="outline"
    size="sm-toolbar"
    :disabled="!!blockedReason"
    focusable-unavailable
    :icon-left="icon"
    :aria-label="label"
    :data-test="dataTest"
    @click="onActivate"
  >
    <template #unavailable-reason>{{ blockedReason }}</template>
    <span class="max-md:hidden">{{ label }}</span>
    <OTooltip v-if="blockedReason || isMobile" :content="blockedReason || label" />
  </OButton>

  <OButton
    v-else
    variant="ghost"
    size="icon-sm"
    :disabled="!!blockedReason"
    focusable-unavailable
    :icon-left="icon"
    :aria-label="label"
    :data-test="dataTest"
    @click="onActivate"
  >
    <template #unavailable-reason>{{ blockedReason }}</template>
    <OTooltip :content="blockedReason || label" side="top" />
  </OButton>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { AlertBuildOptions, AlertPrefill } from "@/ts/interfaces/alertPrefill";
import { getAlertSource } from "@/utils/alerts/alertSourceRegistry";
import { needsConfirmation, normalizePrefill } from "@/utils/alerts/alertPrefill";
import { requestAlertCreation, useAlertCreation } from "@/composables/alerts/useAlertCreation";
import useBreakpoint from "@/composables/useBreakpoint";
import { useLicenseLock } from "@/composables/useFeatureLock";

const props = withDefaults(
  defineProps<{
    /** Registered source id — see utils/alerts/alertSourceRegistry.ts. */
    source: string;
    /**
     * Builds the prefill from the host's current state. Called on click only,
     * and again if the dialog re-parameterises it (see rebuildAlertPrefill).
     */
    build: (options?: AlertBuildOptions) => AlertPrefill;
    variant?: "menu-item" | "button" | "toolbar" | "icon";
    /** Non-null disables the control and is shown as the tooltip reason. */
    disabledReason?: I18nText | null;
    note?: I18nText | null;
    /** Folder the alert lands in. */
    folder?: string;
    buttonVariant?: "primary" | "secondary" | "outline" | "ghost";
    dataTest?: string;
  }>(),
  {
    variant: "menu-item",
    disabledReason: null,
    note: null,
    buttonVariant: "primary",
    dataTest: "create-alert-action",
  },
);

const { t } = useI18nTyped();
const { openAlertCreation } = useAlertCreation();
// The tooltip names the button only where its label is hidden.
const { isMobile } = useBreakpoint();

const source_ = computed(() => getAlertSource(props.source));
const label = computed(() => t(source_.value.labelKey));

const { locked, lockedReason } = useLicenseLock("alerts");
const blockedReason = computed(() => (locked.value ? lockedReason.value : props.disabledReason));
const icon = computed(() => (locked.value ? "lock" : source_.value.icon));
const lockedButton = computed(() => {
  if (props.variant === "toolbar") return { variant: "outline", size: "sm-toolbar" } as const;
  if (props.variant === "icon") return { variant: "ghost", size: "icon-sm" } as const;
  return { variant: props.buttonVariant, size: "sm-action" } as const;
});

const onActivate = () => {
  if (blockedReason.value) return;

  const prefill = normalizePrefill(props.build());

  // Straight to the form unless there is genuinely something to decide. The
  // confirm dialog is an extra click every surface would otherwise pay on every
  // alert; lossy transforms are still reported, as a banner on the form itself.
  if (!needsConfirmation(prefill)) {
    openAlertCreation(prefill, { folder: props.folder });
    return;
  }

  // Hand the prefill to the app-level dialog rather than rendering one here:
  // this control is usually a dropdown item, and reka-ui unmounts the dropdown's
  // content on select, which would tear down a locally-owned dialog in the same
  // tick it opened.
  requestAlertCreation(prefill, { folder: props.folder }, props.build);
};
</script>
