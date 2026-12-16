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

  The verdict card says what the agent concluded; this is the working behind
  it, and the only thing that makes the conclusion checkable. Renders nothing
  until a report exists — a deployment with no agent must not grow an empty
  panel that reads as a broken one.
-->

<template>
  <section v-if="loading || report" class="flex flex-col gap-4" data-test="oncall-report-card">
    <div class="flex items-center gap-2">
      <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <OText variant="card-title">{{ t("oncall.reportTitle") }}</OText>
        <span v-if="report" class="text-text-secondary text-xs">
          <template v-if="report.model">{{ raw(report.model) }} · </template>
          <span data-test="oncall-report-snapshot"
            >{{ t("oncall.reportAtTime") }}{{ raw(" · ")
            }}<OTimeCell :value="report.generated_at" unit="us"
          /></span>
        </span>
      </div>
      <OButton
        v-if="report"
        variant="ghost"
        size="icon-xs"
        icon-left="content-copy"
        :aria-label="t('common.copyToClipboard')"
        data-test="oncall-report-copy"
        @click="copyReport"
      />
    </div>

    <div v-if="loading" class="flex flex-col gap-2" data-test="oncall-report-loading">
      <OSkeleton type="text" class="h-4 w-1/2" />
      <OSkeleton type="text" class="h-4 w-5/6" />
      <OSkeleton type="text" class="h-4 w-2/3" />
    </div>

    <OnCallReportView v-else-if="parsed" :report="parsed" />

    <!-- eslint-disable-next-line vue/no-v-html -- sanitized by renderRcaReport -->
    <div v-else class="report-body text-text-body text-sm" v-html="rendered"></div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";

import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OnCallReportView from "@/components/oncall/report/OnCallReportView.vue";
import type { OnCallResponseReport } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { renderRcaReport } from "@/utils/incidents/rcaReportMarkdown";
import { parseReport } from "@/utils/oncall/reportSections";

const props = defineProps<{ report: OnCallResponseReport | null; loading?: boolean }>();

const { t } = useI18nTyped();

// A report outside the agent's usual shape renders as plain markdown rather than half-parsed.
const parsed = computed(() => (props.report?.report ? parseReport(props.report.report) : null));

// The incident drawer's renderer, so one report reads the same whichever subject
// carried it, with the same code escaping, link policy and verdict-fence removal.
const rendered = computed(() => (props.report?.report ? renderRcaReport(props.report.report) : ""));

const copyReport = async () => {
  if (props.report?.report) await copyToClipboard(props.report.report, t);
};
</script>

<style scoped>
/* keep(generated-content): the report is markdown rendered through `v-html`,
   so there is no template to hang Tailwind utilities on. `:deep()` is required
   for the same reason — v-html children never receive the scope id. Tokens
   rather than @apply: utilities do not resolve inside a scoped SFC style block
   under Tailwind v4. */

/* A report is prose. Past ~70 characters a line is measurably harder to scan,
   and this is read at 3am. */
.report-body {
  max-width: 68ch;
}

/* Capped at the page title's own 16px: a heading ramp taller than the page title
   reads as a different application embedded in the card. */
.report-body :deep(.rca-h1) {
  font-size: var(--text-base);
}
.report-body :deep(.rca-h2) {
  font-size: var(--text-sm);
}
/* Body size, not smaller: a subsection heading below the prose it introduces
   reads as a label. Weight and the margins below carry the distinction. */
.report-body :deep(.rca-h3),
.report-body :deep(.rca-h4) {
  font-size: var(--text-sm);
}
/* The shared renderer emits the drawer's section chrome (centred title, tinted
   section band); the card reads as plain prose, so it is flattened here. */
.report-body :deep(.rca-h1),
.report-body :deep(.rca-h2),
.report-body :deep(.rca-h3),
.report-body :deep(.rca-h4) {
  color: var(--color-text-heading);
  font-weight: 600;
  line-height: 1.4;
  text-align: left;
  padding: 0;
  border: 0;
  background: none;
}

/* A section break and a subsection break must not look the same. */
.report-body :deep(.rca-h1),
.report-body :deep(.rca-h2) {
  margin: 2rem 0 0.5rem;
}
.report-body :deep(.rca-h3),
.report-body :deep(.rca-h4) {
  margin: 1rem 0 0.25rem;
}
.report-body :deep(.rca-report-content > :first-child) {
  margin-top: 0;
}

.report-body :deep(p),
.report-body :deep(ul),
.report-body :deep(ol),
.report-body :deep(table),
.report-body :deep(pre) {
  margin-bottom: 0.5rem;
}
.report-body :deep(ul),
.report-body :deep(ol) {
  padding-left: 1.25rem;
  list-style-position: outside;
}
.report-body :deep(ul) {
  list-style-type: disc;
}
.report-body :deep(ol) {
  list-style-type: decimal;
}

.report-body :deep(code) {
  background: var(--color-surface-subtle);
  border-radius: var(--radius-default);
  padding: 0 0.25rem;
  font-size: var(--text-xs);
}
.report-body :deep(pre) {
  background: var(--color-surface-subtle);
  border-radius: var(--radius-default);
  padding: 0.5rem;
  overflow-x: auto;
  font-size: var(--text-xs);
}
/* Inline padding on the first line of a block indents it past the rest, and the
   chip background doubles up on the block's own. */
.report-body :deep(pre code) {
  background: none;
  border-radius: 0;
  padding: 0;
}
/* The shared renderer boxes each code block; the card's `pre` is the box, so the wrapper goes flat. */
.report-body :deep(.rca-code-block) {
  border: 0;
  border-radius: 0;
  padding: 0;
  margin: 0;
}

.report-body :deep(table) {
  width: 100%;
  font-size: var(--text-xs);
}
/* `subtle` is ~1.07:1 on the card in light mode — the rule vanishes. */
.report-body :deep(th),
.report-body :deep(td) {
  border-bottom: 0.0625rem solid var(--color-border-default);
  padding: 0.25rem 0.75rem 0.25rem 0;
  text-align: left;
}
.report-body :deep(blockquote) {
  border-left: 0.125rem solid var(--color-border-default);
  padding-left: 0.75rem;
  color: var(--color-text-secondary);
}
</style>
