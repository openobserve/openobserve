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

<!-- What the map shows and how to read it, in one line above the graph. -->
<template>
  <div
    class="text-text-secondary flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs"
    data-test="incident-map-guide"
  >
    <span v-if="count" class="text-text-heading font-medium" data-test="incident-map-summary">{{
      t("alerts.incidents.v8.map.summary", { count: formatCount(count) }, count)
    }}</span>
    <span>{{ t("alerts.incidents.v8.map.clickHint") }}</span>
    <span
      class="ms-auto flex flex-wrap items-center gap-x-3 gap-y-1"
      data-test="incident-map-legend"
    >
      <span>{{ t("alerts.incidents.v8.map.legend") }}</span>
      <span v-for="level in LEVELS" :key="level.label" class="flex items-center gap-1.5">
        <span class="size-2 rounded-full" :class="level.dot" aria-hidden="true" />
        {{ t(level.label) }}
      </span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";

/** Every incident of the window, on the map or not. */
defineProps<{ count: number }>();

const { t } = useI18nTyped();

const LEVELS: readonly { label: I18nKey; dot: string }[] = [
  { label: "alerts.incidents.severityCritical", dot: "bg-priority-p1" },
  { label: "alerts.incidents.severityHigh", dot: "bg-priority-p2" },
  { label: "alerts.incidents.severityMedium", dot: "bg-priority-p3" },
  { label: "alerts.incidents.severityLow", dot: "bg-priority-p4" },
];
</script>
