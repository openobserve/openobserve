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

<!-- Marks numbers read from an answer the server cut short; the tooltip carries its reasons. -->
<template>
  <OTooltip side="bottom" align="end" max-width="22rem" hoverable>
    <OTag
      variant="warning-soft"
      size="sm"
      :icon="notice.icon"
      class="shrink-0"
      data-test="llm-partial-chip"
    >
      {{ notice.chipLabel }}
    </OTag>
    <template #content>
      <PanelNoticeContent :notice="notice" />
    </template>
  </OTooltip>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import PanelNoticeContent from "@/components/dashboards/PanelNoticeContent.vue";
import { buildPanelNotices } from "@/utils/dashboard/panelNotices";

const props = defineProps<{ reasons: string[] }>();

const { t } = useI18nTyped();
const notice = computed(
  () => buildPanelNotices({ serverPartial: true, partialReasons: props.reasons }, t)[0],
);
</script>
