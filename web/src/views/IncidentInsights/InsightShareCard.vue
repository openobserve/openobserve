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

<!-- One bar cut into parts, with a row per part that names it, counts it and opens it in the list. -->
<template>
  <InsightCard
    :title="title"
    :caption="caption"
    :loading="loading"
    :empty-text="total ? undefined : emptyText"
    :test="test"
  >
    <OSegmentedBar :segments="segments" size="md" gapped class="mb-2" />
    <ul class="flex flex-col">
      <li v-for="row in rows" :key="row.id">
        <component
          :is="row.link ? RouterLink : 'div'"
          v-bind="row.link ? linkProps(row, row.link) : {}"
          class="rounded-default -mx-2 grid grid-cols-[auto_minmax(0,1fr)_auto_4rem] items-center gap-2 px-2 py-1 text-sm"
          :class="
            row.link &&
            'hover:bg-surface-subtle-hover focus-visible:outline-focus-ring-accent outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid'
          "
          :data-test="`${test}-row-${row.id}`"
        >
          <span
            class="size-2 shrink-0 rounded-full"
            :class="row.colour.series ? undefined : SEGMENT_SWATCH[row.colour.variant ?? 'default']"
            :style="row.colour.series ? seriesSwatch(row.colour.series) : undefined"
            aria-hidden="true"
          />
          <OTruncatedText class="text-text-body" :focusable="false">{{ row.label }}</OTruncatedText>
          <span class="text-text-heading font-medium tabular-nums">{{
            formatCount(row.count)
          }}</span>
          <span class="text-text-secondary text-end text-xs tabular-nums">{{ row.share }}</span>
        </component>
      </li>
    </ul>
  </InsightCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useOrgId } from "@/composables/query";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSegmentedBar from "@/lib/data/SegmentedBar/OSegmentedBar.vue";
import { SEGMENT_SWATCH, seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import InsightCard from "./InsightCard.vue";
import { incidentListRoute, type IncidentListLink } from "./insightLinks";
import type { ShareRow } from "./insightsModel";

const props = defineProps<{
  title: I18nText;
  caption?: I18nText;
  rows: ShareRow[];
  emptyText: I18nText;
  loading?: boolean;
  test: string;
}>();

const { t } = useI18nTyped();
const org = useOrgId();

const total = computed(() => props.rows.reduce((sum, row) => sum + row.count, 0));
const segments = computed(() => props.rows.map(({ id, pct, colour }) => ({ id, pct, ...colour })));

const linkProps = (row: ShareRow, link: IncidentListLink) => ({
  to: incidentListRoute(org.value, link),
  "aria-label": t("alerts.incidents.v8.insights.openInList", {
    label: row.label,
    count: raw(formatCount(row.count)),
    share: row.share,
  }),
});
</script>
