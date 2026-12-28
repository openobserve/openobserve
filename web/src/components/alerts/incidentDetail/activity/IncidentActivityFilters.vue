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
<!-- The bar over the activity list: which kinds of events show, their order, and what to add. -->
<template>
  <div
    class="border-border-default bg-surface-base sticky top-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-2 border-b py-3"
    data-test="incident-activity-bar"
  >
    <div
      role="group"
      :aria-label="t('alerts.incidents.v8.activity.filterLabel')"
      class="flex min-w-0 flex-wrap items-center gap-2"
    >
      <OButton
        :variant="allShown ? 'outline-primary' : 'outline'"
        size="chip"
        :aria-pressed="allShown"
        data-test="incident-activity-filter-all"
        @click="toggleAll"
      >
        {{ t("alerts.incidents.filterAll") }}
        <span class="text-text-secondary tabular-nums">{{ number(total) }}</span>
      </OButton>
      <OButton
        v-for="category in present"
        :key="category"
        :variant="shown.has(category) ? 'outline-primary' : 'outline'"
        size="chip"
        :icon-left="CATEGORY_ICON[category]"
        :aria-pressed="shown.has(category)"
        :data-test="`incident-activity-filter-${category}`"
        @click="toggle(category)"
      >
        {{ t(`alerts.incidents.v8.activity.category.${category}`) }}
        <span class="text-text-secondary tabular-nums">{{ number(counts[category]) }}</span>
      </OButton>
    </div>

    <div class="ms-auto flex flex-wrap items-center gap-2">
      <span
        role="status"
        class="text-text-secondary text-xs tabular-nums"
        data-test="incident-activity-shown"
      >
        {{
          t("alerts.incidents.v8.activity.shown", {
            shown: number(shownCount),
            count: number(total),
          })
        }}
        <OTooltip :content="t('alerts.incidents.v8.activity.zoneHint', { zone: raw(zone) })" />
      </span>
      <OButton
        variant="outline"
        size="sm"
        :icon-left="newestFirst ? 'arrow-downward' : 'arrow-upward'"
        :aria-label="orderHint"
        data-test="incident-activity-order"
        @click="newestFirst = !newestFirst"
      >
        {{
          newestFirst
            ? t("alerts.incidents.v8.activity.newest")
            : t("alerts.incidents.v8.activity.oldest")
        }}
        <OTooltip :content="orderHint" />
      </OButton>
      <OButton
        variant="outline"
        size="sm"
        data-test="incident-activity-post-update"
        @click="$emit('post-update')"
        >{{ t("alerts.incidents.v8.activity.postUpdate") }}</OButton
      >
      <OButton
        variant="primary"
        size="sm"
        icon-left="add"
        data-test="incident-activity-add-comment"
        @click="$emit('add-comment')"
        >{{ t("alerts.incidents.v8.activity.addComment") }}</OButton
      >
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import { raw, useI18nTyped } from "@/types/i18n";
import type { CategoryCounts } from "./activityFeed";
import { ACTIVITY_CATEGORIES, type ActivityCategory } from "./activityTypes";

const CATEGORY_ICON: Record<ActivityCategory, IconName> = {
  paging: "call",
  status: "person",
  notes: "chat",
  ai: "psychology",
  firings: "notifications",
};

const props = defineProps<{
  counts: CategoryCounts;
  /** Entries the list shows now. */
  shownCount: number;
  zone: string;
}>();
const shown = defineModel<ReadonlySet<ActivityCategory>>("shown", { required: true });
const newestFirst = defineModel<boolean>("newestFirst", { required: true });
defineEmits<{ "add-comment": []; "post-update": [] }>();

const { t } = useI18nTyped();
const locale = getIntlLocale();
const number = (value: number) => raw(value.toLocaleString(locale));

const present = computed(() =>
  ACTIVITY_CATEGORIES.filter((category) => props.counts[category] > 0),
);
const total = computed(() =>
  ACTIVITY_CATEGORIES.reduce((sum, category) => sum + props.counts[category], 0),
);
const allShown = computed(() => present.value.every((category) => shown.value.has(category)));

const toggleAll = () => {
  shown.value = new Set(allShown.value ? [] : ACTIVITY_CATEGORIES);
};
const toggle = (category: ActivityCategory) => {
  const next = new Set(shown.value);
  if (!next.delete(category)) next.add(category);
  shown.value = next;
};

const orderHint = computed(() =>
  newestFirst.value
    ? t("alerts.incidents.v8.activity.newestHint")
    : t("alerts.incidents.v8.activity.oldestHint"),
);
</script>
