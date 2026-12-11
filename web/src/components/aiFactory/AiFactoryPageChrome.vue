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
  The header every AI Factory tab wears: title, the section tabs, and the
  scope controls (time range, refresh, freshness). Scope travels between the
  tabs in the URL, so switching tab never resets it.
-->
<template>
  <OPageLayout
    :title="t('aiFactory.title')"
    :subtitle="t('aiFactory.subtitle')"
    icon="dns"
    :title-data-test="titleDataTest"
    tabs-below
    :scroll="scroll"
  >
    <template #title>
      <span class="inline-flex max-w-full min-w-0 items-center gap-2">
        <span class="truncate">{{ t("aiFactory.title") }}</span>
        <BetaBadge class="shrink-0" />
      </span>
    </template>

    <template #header-tabs>
      <OTabs :model-value="activeTab" align="left" data-test="ai-factory-tabs" @change="navigate">
        <OTab
          v-for="tab in TABS"
          :key="tab.key"
          :name="tab.key"
          :data-test="`ai-factory-tab-${tab.key}`"
        >
          {{ t(tab.label) }}
        </OTab>
      </OTabs>
    </template>

    <template #actions>
      <div class="flex items-center gap-2">
        <OTag v-if="tenant" variant="default-soft" size="sm" data-test="ai-factory-scope-tenant"
          >{{ t("aiFactory.common.tenant") }}: {{ tenant }}</OTag
        >
        <span
          v-if="scopeControls && showFreshness"
          class="text-text-secondary text-xs whitespace-nowrap tabular-nums"
          data-test="ai-factory-freshness"
        >
          {{ freshnessText }}
        </span>
        <DateTime
          v-if="scopeControls"
          auto-apply
          menu-align="end"
          :default-type="range.type"
          :default-absolute-time="{ startTime: range.startTime, endTime: range.endTime }"
          :default-relative-time="range.relativeTimePeriod ?? undefined"
          data-test-name="ai-factory-date-time"
          class="h-8"
          @on:date-change="onDateChange"
        />
        <ORefreshButton
          v-if="scopeControls"
          layout="inline"
          variant="outline"
          :loading="loading"
          data-test="ai-factory-refresh"
          @click="emit('refresh')"
        />
      </div>
    </template>

    <slot />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";

import BetaBadge from "@/components/common/BetaBadge.vue";
import DateTime from "@/components/DateTime.vue";
import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";
import type { DbmDateChange, DbmRange } from "@/composables/dbm/useDbmScope";
import OTag from "@/lib/core/Badge/OTag.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import type { Freshness } from "@/services/ai_factory";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { formatDataTo } from "@/utils/aiFactory/format";

const props = withDefaults(
  defineProps<{
    titleDataTest: string;
    range: DbmRange;
    loading?: boolean;
    freshness?: Freshness | null;
    tenant?: string;
    scroll?: boolean;
    /** Time range, refresh and freshness; off on pages the range does not apply to. */
    scopeControls?: boolean;
    /** Off on pages whose data is not a rollup read, such as the embedded dashboards. */
    showFreshness?: boolean;
  }>(),
  {
    loading: false,
    freshness: null,
    tenant: undefined,
    scroll: true,
    scopeControls: true,
    showFreshness: true,
  },
);

const emit = defineEmits<{
  (e: "date-change", change: DbmDateChange): void;
  (e: "refresh"): void;
}>();

const TABS: { key: string; route: string; label: I18nKey }[] = [
  { key: "overview", route: "aiFactoryOverview", label: "aiFactory.tabs.overview" },
  { key: "fleet", route: "aiFactoryFleet", label: "aiFactory.tabs.fleet" },
  { key: "workloads", route: "aiFactoryWorkloads", label: "aiFactory.tabs.workloads" },
  { key: "facility", route: "aiFactoryFacility", label: "aiFactory.tabs.facility" },
  { key: "gpuFleet", route: "aiFactoryGpuFleet", label: "aiFactory.tabs.gpuFleet" },
  { key: "fabric", route: "aiFactoryFabric", label: "aiFactory.tabs.fabric" },
  { key: "computeTrays", route: "aiFactoryComputeTrays", label: "aiFactory.tabs.computeTrays" },
  { key: "tenants", route: "aiFactoryTenants", label: "aiFactory.tabs.tenants" },
  { key: "settings", route: "aiFactorySettings", label: "aiFactory.tabs.settings" },
];

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();

const activeTab = computed(() => TABS.find((tab) => tab.route === route.name)?.key ?? "overview");

const navigate = (key: string | number) => {
  const target = TABS.find((tab) => tab.key === key);
  if (target) router.push({ name: target.route, query: scopeQuery(route.query) });
};

const onDateChange = (change: DbmDateChange) => {
  // The picker replays its own initial window on mount; nobody picked that.
  if (change.userChangedValue === false) return;
  emit("date-change", change);
};

const freshnessText = computed(() =>
  props.freshness
    ? t("aiFactory.common.dataTo", { time: formatDataTo(props.freshness) })
    : t("aiFactory.common.dataToUnknown"),
);
</script>
