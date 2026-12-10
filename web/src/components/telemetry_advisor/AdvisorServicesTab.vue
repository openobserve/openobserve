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
  <div class="flex min-h-0 flex-1 flex-col gap-2 p-4" data-test="telemetry-advisor-services">
    <div class="flex items-center gap-2">
      <div class="flex min-w-0 flex-1 items-center gap-1">
        <OText variant="meta" as="p">{{ t("telemetryAdvisor.period.spans") }}</OText>
        <OPopover
          v-model:open="aboutOpen"
          side="bottom"
          align="start"
          :aria-label="t('telemetryAdvisor.services.about')"
        >
          <template #trigger>
            <OButton
              variant="ghost"
              size="xs"
              icon-left="info-outline"
              data-test="telemetry-advisor-services-about"
            >
              <span class="max-md:sr-only">{{ t("telemetryAdvisor.services.about") }}</span>
            </OButton>
          </template>
          <p
            class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5"
            data-test="telemetry-advisor-services-note"
          >
            <OText variant="meta">{{ t("telemetryAdvisor.services.note") }}</OText>
          </p>
        </OPopover>
      </div>
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="refresh"
        :loading="live.state.value === 'running'"
        data-test="telemetry-advisor-services-refresh"
        @click="run"
      >
        <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
      </OButton>
    </div>
    <OBanner
      v-if="live.partial.value"
      variant="warning"
      dense
      data-test="telemetry-advisor-services-partial"
    >
      {{ t("telemetryAdvisor.live.partial") }}
    </OBanner>
    <OTable
      :data="live.groups.value"
      :columns="columns"
      row-key="key"
      :page-size="50"
      :page-size-options="[50, 100, 250]"
      :show-global-filter="false"
      :loading="live.state.value === 'running' && !live.groups.value.length"
      :error="live.state.value === 'error' ? live.error.value : null"
      data-test="telemetry-advisor-services-table"
    >
      <template #cell-service="{ row }">
        <span v-if="row.other" class="text-text-secondary">{{
          t("telemetryAdvisor.services.other")
        }}</span>
        <span v-else-if="row.key === null" class="text-text-secondary">{{
          t("telemetryAdvisor.values.empty")
        }}</span>
        <OText v-else variant="mono" truncate>{{ row.key }}</OText>
      </template>
      <template #cell-bar="{ row }">
        <OProgressBar :value="share(row.count)" size="sm" class="w-full" />
      </template>
      <template #empty>
        <OEmptyState
          v-if="live.state.value !== 'running'"
          size="inline"
          icon="info"
          :title="t('telemetryAdvisor.services.empty')"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState preset="load-error" size="inline" :description="raw(message)" @action="run" />
      </template>
      <template #footer-note>
        <span>{{ t("telemetryAdvisor.services.footer") }}</span>
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount } from "@/utils/formatters";
import { liveSearchPath } from "@/services/telemetry_advisor";
import {
  useAdvisorLiveSearch,
  type LiveGroup,
} from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import { formatShare, groupTotal } from "./advisorFormat";

const props = defineProps<{ stream: string; bytesPerDay: number | null }>();

const { t } = useI18nTyped();
const aboutOpen = ref(false);
const orgId = useOrgId();
const live = useAdvisorLiveSearch(() => orgId.value);
const run = () => live.run(liveSearchPath.traceVolume(props.stream));
onMounted(run);

const total = computed(() => groupTotal(live.groups.value));
const share = (n: number) => (total.value ? n / total.value : 0);

const columns = computed<OTableColumnDef<LiveGroup>[]>(() => {
  const perDay = props.bytesPerDay;
  return [
    { id: "service", header: t("telemetryAdvisor.columns.service"), size: 240 },
    { id: "bar", header: raw(""), size: 180 },
    {
      id: "spans",
      header: t("telemetryAdvisor.columns.spans24h"),
      accessorFn: (r) => formatCount(r.count),
      size: 120,
      meta: { align: "right" },
    },
    {
      id: "share",
      header: t("telemetryAdvisor.columns.share"),
      accessorFn: (r) => formatShare(share(r.count)),
      size: 80,
      meta: { align: "right" },
    },
    {
      id: "volume",
      header: t("telemetryAdvisor.columns.estVolume"),
      accessorFn: (r) => (perDay == null ? "—" : formatBytes(perDay * share(r.count))),
      size: 130,
      meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.estVolumeServiceHelp") },
    },
    {
      id: "errors",
      header: t("telemetryAdvisor.columns.errors"),
      accessorFn: (r) => formatCount(r.errors),
      size: 100,
      meta: { align: "right" },
    },
  ];
});
</script>
