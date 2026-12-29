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

<!-- What Copy report just put on the clipboard. -->
<template>
  <OPopover
    :open="!!text"
    :anchor="anchor"
    align="end"
    :close-on-scroll="false"
    :aria-label="t('alerts.incidents.rcaLight.copiedTitle')"
    @update:open="!$event && $emit('close')"
  >
    <section data-test="rca-copy-preview" class="flex w-[min(48rem,calc(100vw-1.5rem))] flex-col">
      <header class="border-border-default flex items-center gap-2 border-b py-2 ps-3 pe-2">
        <OIcon name="check-circle" size="sm" class="text-status-positive shrink-0" />
        <span class="text-text-heading text-compact font-semibold">
          {{ t("alerts.incidents.rcaLight.copiedTitle") }}
        </span>
        <OTruncatedText class="text-text-secondary flex-1 text-xs">
          {{ t("alerts.incidents.rcaLight.copiedHint") }}
        </OTruncatedText>
        <OButton
          data-test="rca-copy-preview-close"
          variant="ghost"
          size="icon-sm"
          icon-left="close"
          :aria-label="t('alerts.incidents.rcaLight.closePreview')"
          @click="$emit('close')"
        />
      </header>
      <pre
        data-test="rca-copy-preview-text"
        class="text-text-body m-0 max-h-[50vh] overflow-auto p-3 font-mono text-xs break-words whitespace-pre-wrap"
        >{{ text }}</pre>
    </section>
  </OPopover>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{
  /** The copied Markdown; null hides the preview. */
  text: string | null;
  anchor: Element | null;
}>();

defineEmits<{ close: [] }>();

const { t } = useI18nTyped();
</script>
