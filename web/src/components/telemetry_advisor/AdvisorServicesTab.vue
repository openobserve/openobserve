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
  <div class="flex min-h-0 flex-1 flex-col" data-test="telemetry-advisor-services">
    <OBanner
      v-if="live.partial.value"
      variant="warning"
      dense
      class="mx-page-edge mt-3 shrink-0"
      data-test="telemetry-advisor-services-partial"
    >
      {{ t("telemetryAdvisor.live.partial") }}
    </OBanner>
    <div class="card-container flex min-h-0 flex-1 flex-col overflow-hidden">
      <OTable
        :frame="false"
        :data="rows"
        :columns="columns"
        row-key="key"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :loading="live.state.value === 'running' && !live.groups.value.length"
        :error="live.state.value === 'error' ? live.error.value : null"
        :persist-columns="true"
        table-id="telemetry-advisor-services"
        data-test="telemetry-advisor-services-table"
      >
        <template #toolbar>
          <div class="min-w-0 flex-1 max-md:min-w-32 md:@max-4xl/page:min-w-56">
            <OSearchInput
              v-model="search"
              class="w-full"
              :placeholder="t('telemetryAdvisor.services.search')"
              data-test="telemetry-advisor-services-search"
            />
          </div>
          <OText
            variant="meta"
            as="p"
            class="max-md:order-last max-md:basis-full md:@max-4xl/page:max-w-48"
            >{{ t("telemetryAdvisor.period.spans") }}</OText
          >
        </template>
        <template #toolbar-trailing>
          <ORefreshButton
            layout="inline"
            variant="outline"
            :last-run-at="ranAt"
            :loading="live.state.value === 'running'"
            data-test="telemetry-advisor-services-refresh"
            @click="run"
          />
          <AdvisorAboutButton
            :label="t('telemetryAdvisor.services.about')"
            data-test="telemetry-advisor-services-about"
          >
            <OText variant="meta" as="p">{{ t("telemetryAdvisor.services.note") }}</OText>
          </AdvisorAboutButton>
        </template>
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
            :icon="search ? undefined : 'info'"
            :title="
              search ? t('telemetryAdvisor.services.noMatch') : t('telemetryAdvisor.services.empty')
            "
            :filtered="!!search"
            :action-label="search ? t('emptyState.filtered.action') : undefined"
            @action="search = ''"
          />
        </template>
        <template #error="{ message }">
          <OEmptyState
            preset="load-error"
            size="inline"
            :action-label="t('telemetryAdvisor.retry')"
            :description="raw(message)"
            @action="run"
          />
        </template>
      </OTable>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OText from "@/lib/core/Typography/OText.vue";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount } from "@/utils/formatters";
import {
  traceVolumeSearch,
  useAdvisorLiveSearch,
  type LiveGroup,
} from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import { formatShare, groupTotal } from "./advisorFormat";

const props = defineProps<{ stream: string; bytesPerDay: number | null }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const live = useAdvisorLiveSearch(() => orgId.value);
const run = () => live.run(traceVolumeSearch(props.stream));
onMounted(run);
const ranAt = ref<number | null>(null);
watch(live.state, (state) => {
  if (state === "done") ranAt.value = Date.now();
});

const search = ref("");
// "Other services" and the empty name have no name to match, so a search leaves them out.
const rows = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return live.groups.value;
  return live.groups.value.filter((g) => !g.other && !!g.key?.toLowerCase().includes(q));
});

const total = computed(() => groupTotal(live.groups.value));
const share = (n: number) => (total.value ? n / total.value : 0);

const columns = computed<OTableColumnDef<LiveGroup>[]>(() => {
  const perDay = props.bytesPerDay;
  return [
    { id: "service", header: t("telemetryAdvisor.columns.service"), size: 240 },
    { id: "bar", header: t("telemetryAdvisor.columns.shareOfSpans"), size: 180, hideable: true },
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
      hideable: true,
      meta: { align: "right" },
    },
    ...(perDay == null
      ? []
      : [
          {
            id: "volume",
            header: t("telemetryAdvisor.columns.estVolume"),
            accessorFn: (r: LiveGroup) => formatBytes(perDay * share(r.count)),
            size: 130,
            hideable: true,
            meta: {
              align: "right",
              headerTooltip: t("telemetryAdvisor.columns.estVolumeServiceHelp"),
            },
          },
        ]),
    {
      id: "errors",
      header: t("telemetryAdvisor.columns.errors"),
      accessorFn: (r) => formatCount(r.errors),
      size: 100,
      hideable: true,
      meta: { align: "right" },
    },
  ];
});
</script>
