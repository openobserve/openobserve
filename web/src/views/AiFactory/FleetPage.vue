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
  Fleet: every rack as a grid and a table. A rack opens the drawer, which
  walks rack → host → GPU. The selection lives in the URL (`rack`, `host`,
  `gpu`) next to the shared scope.
-->
<template>
  <AiFactoryPageChrome
    title-data-test="ai-factory-fleet-title"
    :range="range"
    :loading="racksQuery.isFetching.value"
    :freshness="racksData?.freshness"
    :tenant="tenant"
    @date-change="setRange"
    @refresh="onRefresh"
  >
    <div class="flex flex-col gap-4 pb-6" data-test="ai-factory-fleet">
      <OInlineNotice
        v-if="racksQuery.error.value"
        variant="error"
        :text="t('aiFactory.common.loadFailed')"
        :action-label="t('aiFactory.common.retry')"
        @action="onRefresh"
      />
      <AiFactoryMissing :missing="racksData?.missing" />

      <OCard v-if="racks.length">
        <OCardSection>
          <AiFactoryRackGrid :racks="racks" @select="selectRack" />
        </OCardSection>
      </OCard>

      <OTable
        :data="racks"
        :columns="columns"
        row-key="rack"
        pagination="none"
        :loading="racksQuery.isPending.value"
        :show-global-filter="false"
        :empty-message="t('aiFactory.empty.noRacks')"
        data-test="ai-factory-racks-table"
        @row-click="(row: RackRow) => selectRack(row.rack)"
      >
        <template #cell-state="{ row }"><AiFactoryStateTag :state="row.worst_state" /></template>
        <template #cell-gpus="{ row }">{{ formatCount(row.gpu_count) }}</template>
        <template #cell-hosts="{ row }">{{ formatCount(row.host_count) }}</template>
        <template #cell-itPower="{ row }">{{ formatKw(row.it_power_kw) }}</template>
        <template #cell-stranded="{ row }">{{ formatKw(row.stranded_kw) }}</template>
        <template #cell-temp="{ row }">{{ formatCelsius(row.temp_max_c) }}</template>
        <template #cell-xid="{ row }">{{ formatCount(row.xid_count) }}</template>
        <template #cell-energy="{ row }">{{ formatMwh(row.gpu_energy_mwh) }}</template>
        <template #cell-tenants="{ row }">{{ row.tenants?.join(", ") || NOT_MEASURED }}</template>
      </OTable>
    </div>

    <AiFactoryFleetDrawer
      v-if="selectedRack || selectedHost || selectedGpu"
      :org-id="orgId"
      :params="params"
      :rack="selectedRack"
      :host="selectedHost"
      :gpu="selectedGpu"
      @close="select({})"
      @navigate="select"
    />
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRoute } from "vue-router";

import AiFactoryFleetDrawer from "@/components/aiFactory/AiFactoryFleetDrawer.vue";
import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import AiFactoryRackGrid from "@/components/aiFactory/AiFactoryRackGrid.vue";
import AiFactoryStateTag from "@/components/aiFactory/AiFactoryStateTag.vue";
import { useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import type { RackRow } from "@/services/ai_factory";
import { aiFactoryRacksQuery } from "@/services/ai_factory.queries";
import { useI18nTyped } from "@/types/i18n";
import {
  formatCelsius,
  formatCount,
  formatKw,
  formatMwh,
  NOT_MEASURED,
} from "@/utils/aiFactory/format";

defineOptions({ name: "AiFactoryFleetPage" });

const { t } = useI18nTyped();
const route = useRoute();
const { orgId, range, tenant, params, refresh, setRange, patchQuery } = useAiFactoryScope();

const racksQuery = useQuery(() => ({
  ...aiFactoryRacksQuery(orgId.value, params.value),
  enabled: !!orgId.value,
}));
const racksData = computed(() => racksQuery.data.value);
const racks = computed(() => racksData.value?.racks ?? []);

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const selectedRack = computed(() => str(route.query.rack));
const selectedHost = computed(() => str(route.query.host));
const selectedGpu = computed(() => str(route.query.gpu));

const select = (target: { rack?: string; host?: string; gpu?: string }) =>
  patchQuery({ rack: target.rack, host: target.host, gpu: target.gpu });

const selectRack = (rack: string) => select({ rack });

const onRefresh = () => {
  refresh();
  void racksQuery.refetch();
};

const columns = computed<OTableColumnDef<RackRow>[]>(() => [
  { id: "rack", header: t("aiFactory.fleet.columns.rack"), accessorKey: "rack" },
  {
    id: "state",
    header: t("aiFactory.fleet.columns.state"),
    accessorKey: "worst_state",
    size: 120,
  },
  {
    id: "gpus",
    header: t("aiFactory.fleet.columns.gpus"),
    accessorKey: "gpu_count",
    meta: { align: "right" },
  },
  {
    id: "hosts",
    header: t("aiFactory.fleet.columns.hosts"),
    accessorKey: "host_count",
    meta: { align: "right" },
  },
  {
    id: "itPower",
    header: t("aiFactory.fleet.columns.itPower"),
    accessorKey: "it_power_kw",
    meta: { align: "right" },
  },
  {
    id: "stranded",
    header: t("aiFactory.fleet.columns.stranded"),
    accessorKey: "stranded_kw",
    meta: { align: "right" },
  },
  {
    id: "temp",
    header: t("aiFactory.fleet.columns.temp"),
    accessorKey: "temp_max_c",
    meta: { align: "right" },
  },
  {
    id: "xid",
    header: t("aiFactory.fleet.columns.xid"),
    accessorKey: "xid_count",
    meta: { align: "right" },
  },
  {
    id: "energy",
    header: t("aiFactory.fleet.columns.energy"),
    accessorKey: "gpu_energy_mwh",
    meta: { align: "right" },
  },
  { id: "tenants", header: t("aiFactory.fleet.columns.tenants"), accessorKey: "tenants" },
]);
</script>
