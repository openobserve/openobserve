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
  <!-- eslint-disable-next-line vue/no-v-html -- sanitized by renderRcaReport -->
  <div class="report-md" :class="{ 'report-md--tight': tight }" v-html="html"></div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { useI18nTyped } from "@/types/i18n";
import { renderReportFragment } from "@/utils/oncall/reportMarkdown";

const props = defineProps<{ source: string; tight?: boolean }>();

const { t } = useI18nTyped();

const html = computed(() =>
  renderReportFragment(props.source, (n) => t("oncall.reportEvidenceRef", { n })),
);
</script>

<style scoped>
/* keep(generated-content): v-html children carry no scope id and no template to hang utilities on. */
.report-md :deep(.rca-report-content > :first-child) {
  margin-top: 0;
}
.report-md :deep(.rca-report-content > :last-child) {
  margin-bottom: 0;
}
.report-md :deep(p),
.report-md :deep(ul),
.report-md :deep(ol),
.report-md :deep(pre),
.report-md :deep(.rca-table-wrapper) {
  margin: 0 0 0.5rem;
}
.report-md--tight :deep(p) {
  margin: 0;
}
.report-md :deep(ul),
.report-md :deep(ol) {
  padding-left: 1.25rem;
}
.report-md :deep(ul) {
  list-style-type: disc;
}
.report-md :deep(ol) {
  list-style-type: decimal;
}
.report-md :deep(li + li) {
  margin-top: 0.25rem;
}
.report-md :deep(li > p) {
  margin: 0;
}
.report-md :deep(strong) {
  color: var(--color-text-heading);
  font-weight: 600;
}
.report-md :deep(h1),
.report-md :deep(h2),
.report-md :deep(h3),
.report-md :deep(h4) {
  color: var(--color-text-heading);
  font-size: var(--text-sm);
  font-weight: 600;
  text-align: left;
  margin: 0.75rem 0 0.25rem;
  padding: 0;
  border: 0;
  background: none;
}
/* Identifiers wrap instead of pushing the column wider than the card on a phone. */
.report-md :deep(code) {
  background: var(--color-surface-subtle);
  border-radius: var(--radius-default);
  padding: 0 0.1875rem;
  font-size: 0.85em;
  overflow-wrap: anywhere;
}
.report-md :deep(pre) {
  background: var(--color-surface-subtle);
  border-radius: var(--radius-default);
  padding: 0.5rem;
  overflow-x: auto;
  font-size: var(--text-xs);
}
.report-md :deep(pre code) {
  background: none;
  padding: 0;
  overflow-wrap: normal;
}
.report-md :deep(.rca-code-block) {
  border: 0;
  padding: 0;
  margin: 0 0 0.5rem;
}
.report-md :deep(table) {
  width: 100%;
  font-size: var(--text-xs);
}
.report-md :deep(th),
.report-md :deep(td) {
  border-bottom: 0.0625rem solid var(--color-border-default);
  padding: 0.25rem 0.75rem 0.25rem 0;
  text-align: left;
}
.report-md :deep(.report-ref) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1rem;
  height: 1rem;
  margin-left: 0.125rem;
  padding: 0 0.25rem;
  border: 0.0625rem solid var(--color-border-default);
  border-radius: var(--radius-default);
  color: var(--color-text-secondary);
  font-size: 0.625rem;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  vertical-align: 0.125em;
}
</style>
