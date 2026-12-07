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
  The Fleet drawer: rack → host → GPU, one level at a time. The level is the
  URL's `rack` / `host` / `gpu`, so every step is a shareable link, and each
  level carries links to the entity's logs, metrics and incidents.
-->
<template>
  <ODrawer
    :open="true"
    side="right"
    size="xxl"
    :title="title"
    data-test="ai-factory-fleet-drawer"
    @update:open="(open: boolean) => !open && emit('close')"
  >
    <div class="flex flex-col gap-4 pb-6">
      <nav
        class="text-text-secondary flex items-center gap-1 text-xs"
        data-test="ai-factory-crumbs"
      >
        <OButton variant="ghost-primary" size="xs" @click="emit('navigate', {})">{{
          t("aiFactory.fleet.crumbFleet")
        }}</OButton>
        <template v-if="rack">
          <span>/</span>
          <OButton variant="ghost-primary" size="xs" @click="emit('navigate', { rack })">{{
            rack
          }}</OButton>
        </template>
        <template v-if="host">
          <span>/</span>
          <OButton variant="ghost-primary" size="xs" @click="emit('navigate', { rack, host })">{{
            host
          }}</OButton>
        </template>
        <template v-if="gpu">
          <span>/</span>
          <span class="text-text-heading">{{ gpuLabel }}</span>
        </template>
      </nav>

      <OInlineNotice
        v-if="error"
        variant="error"
        :text="t('aiFactory.common.loadFailed')"
        data-test="ai-factory-drawer-error"
      />
      <OSpinner v-else-if="pending" />

      <template v-else-if="gpuDetail">
        <AiFactoryEntityLinks :links="gpuDetail.links" />
        <AiFactoryDashboardLinks :items="gpuLinks" />
        <RawNote :envelope="gpuDetail" />
        <AiFactoryMissing :missing="gpuDetail.missing" hide-link />
        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
          data-test="ai-factory-gpu-facts"
        >
          <Fact :label="t('aiFactory.common.state')">{{
            t(`aiFactory.states.${gpuDetail.gpu.state}`)
          }}</Fact>
          <Fact :label="t('aiFactory.common.model')">{{ gpuDetail.gpu.modelname }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.uuid')">{{ gpuDetail.gpu.uuid }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.index')">{{ gpuDetail.gpu.gpu_index }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.sm')">{{
            formatRatioPct(gpuDetail.gpu.sm_active)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.tensor')">{{
            formatRatioPct(gpuDetail.gpu.tensor_active)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.temp')">{{
            formatCelsius(gpuDetail.gpu.temp_c)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.gpu.power')">{{
            withUnit(gpuDetail.gpu.power_w, "W", 0)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.host.throttle')">{{
            gpuDetail.gpu.throttle_reasons?.join(", ") || NOT_MEASURED
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.host.xidLast')">{{
            formatCount(gpuDetail.gpu.xid_last)
          }}</Fact>
        </dl>
        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.gpu.history") }}
          </h3>
          <AiFactoryChart
            :options="gpuChart"
            :label="t('aiFactory.fleet.gpu.history')"
            data-test="ai-factory-gpu-chart"
          />
        </section>
      </template>

      <template v-else-if="hostDetail">
        <AiFactoryEntityLinks :links="hostDetail.links" />
        <AiFactoryDashboardLinks :items="hostLinks" />
        <RawNote :envelope="hostDetail" />
        <AiFactoryMissing :missing="hostDetail.missing" hide-link />
        <OTable
          :data="gpuRows"
          :columns="gpuColumns"
          row-key="uuid"
          pagination="none"
          :show-global-filter="false"
          data-test="ai-factory-host-gpus"
          @row-click="(row: GpuRow) => emit('navigate', { rack, host, gpu: row.uuid })"
        >
          <template #cell-state="{ row }">
            <AiFactoryStateTag :state="row.state" />
          </template>
          <template #cell-sm="{ row }">{{ formatRatioPct(row.sm_active) }}</template>
          <template #cell-tensor="{ row }">{{ formatRatioPct(row.tensor_active) }}</template>
          <template #cell-temp="{ row }">{{ formatCelsius(row.temp_c) }}</template>
          <template #cell-power="{ row }">{{ withUnit(row.power_w, "W", 0) }}</template>
          <template #cell-throttle="{ row }">{{
            row.throttle_reasons?.join(", ") || NOT_MEASURED
          }}</template>
          <template #cell-xid="{ row }">{{ formatCount(row.xid_last) }}</template>
        </OTable>
        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.host.powerTitle") }}
          </h3>
          <AiFactoryChart
            :options="hostChart"
            :label="t('aiFactory.fleet.host.powerTitle')"
            data-test="ai-factory-host-chart"
          />
        </section>
      </template>

      <template v-else-if="rackDetail">
        <AiFactoryEntityLinks :links="rackDetail.links" />
        <AiFactoryDashboardLinks :items="rackLinks" />
        <AiFactoryMissing :missing="rackDetail.missing" hide-link />
        <AiFactoryStateBar :by-state="rackDetail.rack.by_state_gpus" />
        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
          data-test="ai-factory-rack-facts"
        >
          <Fact :label="t('aiFactory.common.gpus')">{{
            formatCount(rackDetail.rack.gpu_count)
          }}</Fact>
          <Fact :label="t('aiFactory.common.hosts')">{{
            formatCount(rackDetail.rack.host_count)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.columns.itPower')">{{
            formatKw(rackDetail.rack.it_power_kw)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.columns.stranded')">{{
            formatKw(rackDetail.rack.stranded_kw)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.columns.temp')">{{
            formatCelsius(rackDetail.rack.temp_max_c)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.columns.xid')">{{
            formatCount(rackDetail.rack.xid_count)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.columns.energy')">{{
            formatMwh(rackDetail.rack.gpu_energy_mwh)
          }}</Fact>
          <Fact :label="t('aiFactory.fleet.rack.fabricLeaf')">{{
            rackDetail.fabric_leaf ?? t("aiFactory.fleet.rack.noFabric")
          }}</Fact>
        </dl>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.rack.gpusByState") }}
          </h3>
          <AiFactoryChart
            :options="rackStateChart"
            :label="t('aiFactory.fleet.rack.gpusByState')"
            data-test="ai-factory-rack-state-chart"
          />
        </section>
        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.rack.powerTitle") }}
          </h3>
          <AiFactoryChart
            :options="rackPowerChart"
            :label="t('aiFactory.fleet.rack.powerTitle')"
            data-test="ai-factory-rack-power-chart"
          />
        </section>

        <section data-test="ai-factory-rack-cooling">
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.rack.cooling") }}
          </h3>
          <dl
            v-if="rackDetail.cooling"
            class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
          >
            <Fact :label="t('aiFactory.fleet.rack.cdu')">{{ rackDetail.cooling.cdu }}</Fact>
            <Fact :label="t('aiFactory.fleet.rack.supply')">{{
              formatCelsius(rackDetail.cooling.supply_temp_c)
            }}</Fact>
            <Fact :label="t('aiFactory.fleet.rack.return')">{{
              formatCelsius(rackDetail.cooling.return_temp_c)
            }}</Fact>
            <Fact :label="t('aiFactory.fleet.rack.flow')">{{
              withUnit(rackDetail.cooling.flow_lpm, "L/min", 1)
            }}</Fact>
          </dl>
          <span v-else class="text-text-secondary text-sm">{{
            t("aiFactory.fleet.rack.noCooling")
          }}</span>
        </section>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.fleet.rack.hosts") }}
          </h3>
          <OTable
            :data="rackDetail.hosts"
            :columns="hostColumns"
            row-key="hostname"
            pagination="none"
            :show-global-filter="false"
            :empty-message="t('aiFactory.fleet.rack.hostsEmpty')"
            data-test="ai-factory-rack-hosts"
            @row-click="(row: RackHost) => emit('navigate', { rack, host: row.hostname })"
          >
            <template #cell-state="{ row }"
              ><AiFactoryStateTag :state="row.worst_state"
            /></template>
            <template #cell-sm="{ row }">{{ formatRatioPct(row.sm_active_avg) }}</template>
            <template #cell-tensor="{ row }">{{ formatRatioPct(row.tensor_active_avg) }}</template>
            <template #cell-temp="{ row }">{{ formatCelsius(row.temp_max_c) }}</template>
            <template #cell-power="{ row }">{{ formatKw(row.gpu_power_kw) }}</template>
          </OTable>
        </section>
      </template>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, h, type FunctionalComponent } from "vue";
import { useRoute } from "vue-router";

import AiFactoryChart from "@/components/aiFactory/AiFactoryChart.vue";
import AiFactoryDashboardLinks, {
  type AiFactoryDashboardLinkItem,
} from "@/components/aiFactory/AiFactoryDashboardLinks.vue";
import AiFactoryEntityLinks from "@/components/aiFactory/AiFactoryEntityLinks.vue";
import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import AiFactoryStateBar from "@/components/aiFactory/AiFactoryStateBar.vue";
import AiFactoryStateTag from "@/components/aiFactory/AiFactoryStateTag.vue";
import { useAiFactoryChartTheme } from "@/composables/aiFactory/useAiFactoryChartTheme";
import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import {
  GPU_STATES,
  type AiFactoryEnvelope,
  type AiFactoryParams,
  type GpuRow,
  type RackHost,
} from "@/services/ai_factory";
import {
  aiFactoryGpuQuery,
  aiFactoryHostQuery,
  aiFactoryRackQuery,
} from "@/services/ai_factory.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { stateSeries, timeSeriesOption, toPercentPoints } from "@/utils/aiFactory/charts";
import {
  computeTraysLink,
  fabricLink,
  facilityLink,
  gpuFleetLink,
} from "@/utils/aiFactory/dashboards";
import {
  formatCelsius,
  formatCount,
  formatKw,
  formatMwh,
  formatRatioPct,
  NOT_MEASURED,
  withUnit,
} from "@/utils/aiFactory/format";

const props = defineProps<{
  orgId: string;
  params: AiFactoryParams;
  rack?: string;
  host?: string;
  gpu?: string;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "navigate", target: { rack?: string; host?: string; gpu?: string }): void;
}>();

const { t } = useI18nTyped();
const route = useRoute();
const theme = useAiFactoryChartTheme();

/** A label and its value, used by the fact grids. */
const Fact: FunctionalComponent<{ label: string }> = (p, { slots }) =>
  h("div", { class: "flex flex-col" }, [
    h("dt", { class: "text-text-secondary text-xs" }, p.label),
    h("dd", { class: "text-text-heading tabular-nums break-all" }, slots.default?.()),
  ]);

/** The raw-read and clamped-range notes of a host or GPU response. */
const RawNote: FunctionalComponent<{ envelope: AiFactoryEnvelope }> = (p) =>
  h("div", { class: "text-text-secondary text-xs", "data-test": "ai-factory-raw-note" }, [
    p.envelope.source === "raw" ? t("aiFactory.common.sourceRaw") : "",
    p.envelope.clamped_to ? ` · ${t("aiFactory.common.clamped")}` : "",
  ]);

const levelGpu = computed(() => !!props.gpu);
const levelHost = computed(() => !props.gpu && !!props.host);
const levelRack = computed(() => !props.gpu && !props.host && !!props.rack);

const gpuQuery = useQuery(() => ({
  ...aiFactoryGpuQuery(props.orgId, props.gpu ?? "", props.params),
  enabled: levelGpu.value,
}));
const hostQuery = useQuery(() => ({
  ...aiFactoryHostQuery(props.orgId, props.host ?? "", props.params),
  enabled: levelHost.value,
}));
const rackQuery = useQuery(() => ({
  ...aiFactoryRackQuery(props.orgId, props.rack ?? "", props.params),
  enabled: levelRack.value,
}));

const gpuDetail = computed(() => (levelGpu.value ? gpuQuery.data.value : undefined));
const hostDetail = computed(() => (levelHost.value ? hostQuery.data.value : undefined));
const rackDetail = computed(() => (levelRack.value ? rackQuery.data.value : undefined));

const active = computed(() =>
  levelGpu.value ? gpuQuery : levelHost.value ? hostQuery : rackQuery,
);
const pending = computed(() => active.value.isPending.value);
const error = computed(() => active.value.error.value);

const scope = computed(() => scopeQuery(route.query));

const rackLinks = computed<AiFactoryDashboardLinkItem[]>(() => {
  const items: AiFactoryDashboardLinkItem[] = [
    {
      key: "facility",
      label: "aiFactory.tabs.facility",
      to: facilityLink(scope.value, { rack: props.rack, tab: "racks" }),
    },
  ];
  const leaf = rackDetail.value?.fabric_leaf;
  if (leaf) {
    items.push({
      key: "fabric",
      label: "aiFactory.tabs.fabric",
      to: fabricLink(scope.value, { leaf }),
    });
  }
  return items;
});
const hostLinks = computed<AiFactoryDashboardLinkItem[]>(() => [
  {
    key: "computeTrays",
    label: "aiFactory.tabs.computeTrays",
    to: computeTraysLink(scope.value, { host: props.host }),
  },
]);
const gpuLinks = computed<AiFactoryDashboardLinkItem[]>(() => [
  {
    key: "gpuFleet",
    label: "aiFactory.tabs.gpuFleet",
    to: gpuFleetLink(scope.value, { host: gpuDetail.value?.gpu.hostname ?? props.host }),
  },
]);

const gpuLabel = computed(() =>
  gpuDetail.value ? `GPU ${gpuDetail.value.gpu.gpu_index}` : (props.gpu ?? ""),
);
const title = computed(() =>
  levelGpu.value
    ? t("aiFactory.fleet.gpu.title", {
        gpu: raw(gpuDetail.value ? String(gpuDetail.value.gpu.gpu_index) : (props.gpu ?? "")),
      })
    : levelHost.value
      ? t("aiFactory.fleet.host.title", { host: raw(props.host) })
      : t("aiFactory.fleet.rack.title", { rack: raw(props.rack) }),
);

const stateNames = computed(() => ({
  fault: t("aiFactory.states.fault"),
  throttled: t("aiFactory.states.throttled"),
  idle: t("aiFactory.states.idle"),
  productive: t("aiFactory.states.productive"),
}));

const rackStateChart = computed(() =>
  timeSeriesOption(
    stateSeries(rackDetail.value?.timeseries ?? [], GPU_STATES, stateNames.value, theme.value),
    theme.value,
  ),
);
const rackPowerChart = computed(() => {
  const points = rackDetail.value?.timeseries ?? [];
  return timeSeriesOption(
    [
      {
        name: t("aiFactory.fleet.rack.gpuPower"),
        color: theme.value.series[0],
        points: points.map((p) => [p.ts, p.gpu_power_kw]),
      },
      {
        name: t("aiFactory.fleet.rack.itPower"),
        color: theme.value.series[1],
        points: points.map((p) => [p.ts, p.it_power_kw]),
      },
    ],
    theme.value,
    (v) => `${v} kW`,
  );
});
const percent = (value: number) => `${value} %`;

const hostChart = computed(() => {
  const points = hostDetail.value?.timeseries ?? [];
  return timeSeriesOption(
    [
      {
        name: t("aiFactory.fleet.host.smAvg"),
        color: theme.value.series[0],
        points: toPercentPoints(points.map((p) => [p.ts, p.sm_active_avg])),
      },
      {
        name: t("aiFactory.fleet.host.power"),
        color: theme.value.series[2],
        axis: "right",
        points: points.map((p) => [p.ts, p.power_kw]),
      },
    ],
    theme.value,
    percent,
    (v) => `${v} kW`,
  );
});
const gpuChart = computed(() => {
  const points = gpuDetail.value?.timeseries ?? [];
  return timeSeriesOption(
    [
      {
        name: t("aiFactory.fleet.gpu.sm"),
        color: theme.value.series[0],
        points: toPercentPoints(points.map((p) => [p.ts, p.sm_active])),
      },
      {
        name: t("aiFactory.fleet.gpu.tensor"),
        color: theme.value.series[1],
        points: toPercentPoints(points.map((p) => [p.ts, p.tensor_active])),
      },
      {
        name: t("aiFactory.fleet.gpu.power"),
        color: theme.value.series[2],
        axis: "right",
        points: points.map((p) => [p.ts, p.power_w]),
      },
    ],
    theme.value,
    percent,
    (v) => `${v} W`,
  );
});

const gpuRows = computed(() => hostDetail.value?.gpus ?? []);

const gpuColumns = computed<OTableColumnDef<GpuRow>[]>(() => [
  { id: "gpu", header: t("aiFactory.common.gpu"), accessorKey: "gpu_index", size: 70 },
  { id: "model", header: t("aiFactory.common.model"), accessorKey: "modelname" },
  { id: "state", header: t("aiFactory.common.state"), accessorKey: "state", size: 110 },
  {
    id: "sm",
    header: t("aiFactory.fleet.host.smActive"),
    accessorKey: "sm_active",
    meta: { align: "right" },
  },
  {
    id: "tensor",
    header: t("aiFactory.fleet.host.tensorActive"),
    accessorKey: "tensor_active",
    meta: { align: "right" },
  },
  {
    id: "temp",
    header: t("aiFactory.fleet.gpu.temp"),
    accessorKey: "temp_c",
    meta: { align: "right" },
  },
  {
    id: "power",
    header: t("aiFactory.fleet.gpu.power"),
    accessorKey: "power_w",
    meta: { align: "right" },
  },
  { id: "throttle", header: t("aiFactory.fleet.host.throttle"), accessorKey: "throttle_reasons" },
  {
    id: "xid",
    header: t("aiFactory.fleet.host.xidLast"),
    accessorKey: "xid_last",
    meta: { align: "right" },
  },
]);

const hostColumns = computed<OTableColumnDef<RackHost>[]>(() => [
  { id: "hostname", header: t("aiFactory.common.host"), accessorKey: "hostname" },
  {
    id: "gpus",
    header: t("aiFactory.common.gpus"),
    accessorKey: "gpu_count",
    size: 80,
    meta: { align: "right" },
  },
  {
    id: "state",
    header: t("aiFactory.fleet.columns.state"),
    accessorKey: "worst_state",
    size: 110,
  },
  {
    id: "sm",
    header: t("aiFactory.fleet.host.smActive"),
    accessorKey: "sm_active_avg",
    meta: { align: "right" },
  },
  {
    id: "tensor",
    header: t("aiFactory.fleet.host.tensorActive"),
    accessorKey: "tensor_active_avg",
    meta: { align: "right" },
  },
  {
    id: "temp",
    header: t("aiFactory.fleet.columns.temp"),
    accessorKey: "temp_max_c",
    meta: { align: "right" },
  },
  {
    id: "power",
    header: t("aiFactory.fleet.rack.gpuPower"),
    accessorKey: "gpu_power_kw",
    meta: { align: "right" },
  },
]);
</script>
