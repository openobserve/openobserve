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

<!-- Names with a bar each, longest first. A row that the list can be narrowed to is a link. -->
<template>
  <InsightCard
    :title="title"
    :caption="caption"
    :link="link"
    :loading="loading"
    :empty-text="rows.length ? undefined : emptyText"
    :test="test"
  >
    <ul class="flex flex-col">
      <li v-for="row in rows" :key="row.id">
        <component
          :is="row.to ? RouterLink : 'div'"
          v-bind="row.to ? { to: row.to } : {}"
          class="rounded-default -mx-2 grid grid-cols-2 items-center gap-3 px-2 py-1.5 text-sm"
          :class="
            row.to &&
            'hover:bg-surface-subtle-hover focus-visible:outline-focus-ring-accent outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid'
          "
          :data-test="`${test}-row`"
        >
          <OTruncatedText class="text-text-body min-w-0">{{ row.name }}</OTruncatedText>
          <ODataBarCell :value="row.count" :max="max" :display="formatCount(row.count)" gauge />
        </component>
      </li>
    </ul>
    <p v-if="note" class="text-text-secondary mt-2 text-xs" :data-test="`${test}-note`">
      {{ note }}
    </p>
  </InsightCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink, type RouteLocationRaw } from "vue-router";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODataBarCell from "@/lib/core/Table/cells/ODataBarCell.vue";
import type { I18nText } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import InsightCard from "./InsightCard.vue";
import type { RankedRow } from "./insightLinks";

const props = defineProps<{
  title: I18nText;
  caption?: I18nText;
  link?: { to: RouteLocationRaw; label: I18nText };
  rows: RankedRow[];
  emptyText: I18nText;
  note?: I18nText;
  loading?: boolean;
  test: string;
}>();

const max = computed(() => Math.max(...props.rows.map((row) => row.count), 0));
</script>
