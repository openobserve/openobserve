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

<!-- What the cluster did around the incident; nothing is searched until the fold opens. -->
<template>
  <OCard
    v-if="cluster.available"
    ref="card"
    variant="glass"
    class="shrink-0 overflow-clip! [&_.o-collapsible-content]:overflow-clip"
    data-test="incident-cluster-events"
  >
    <OCollapsible
      v-model="open"
      :label="t('alerts.incidents.v8.telemetry.clusterEvents')"
      :caption="t('alerts.incidents.v8.telemetry.clusterEventsWhen')"
      data-test="incident-cluster-events-toggle"
    >
      <div class="flex flex-col gap-4 px-3 pb-3">
        <ClusterEventsPart
          :title="t('alerts.incidents.v8.telemetry.kubernetesEvents')"
          :source="cluster.streams.join(', ')"
          :loading="cluster.events.loading"
          :failed="cluster.events.failed"
          :refused="cluster.events.refused"
          :empty="!cluster.events.rows.length"
          :empty-text="t('alerts.incidents.v8.telemetry.noClusterEvents')"
          data-test="incident-kubernetes-events"
          @retry="cluster.events.retry()"
        >
          <template #action>
            <OButton
              variant="outline"
              size="xs"
              icon-left="open-in-new"
              data-test="incident-kubernetes-events-open"
              @click="openLogs"
              >{{ t("alerts.incidents.rcaSummary.openInLogs") }}</OButton
            >
          </template>
          <OTable
            :data="cluster.events.rows"
            :columns="eventColumns"
            :row-key="(row: EventRow) => row.key"
            :row-rail-tone="(row: EventRow) => (isWarning(row) ? 'warning' : null)"
            :default-columns="false"
            :show-global-filter="false"
            pagination="client"
            :page-size="PAGE"
            sticky-pagination
            enable-column-resize
            sorting="none"
            wrap
          >
            <template #cell-type="{ row }">
              <OTag :variant="isWarning(row) ? 'warning-soft' : 'default-soft'">{{
                isWarning(row)
                  ? t("alerts.levelWarning")
                  : row.type === "Normal"
                    ? t("alerts.composite.normal")
                    : raw(row.type || "—")
              }}</OTag>
            </template>
            <template #cell-reason="{ row }">
              <span class="font-medium">{{ raw(row.reason) }}</span>
              <span v-if="row.note" class="text-text-secondary block text-xs">{{
                raw(row.note)
              }}</span>
            </template>
            <template #cell-object="{ row }">
              <span class="font-mono text-xs break-all">{{
                raw(`${row.object.kind}/${row.object.name}`)
              }}</span>
            </template>
            <template #cell-lastSeen="{ row }">
              <span class="whitespace-nowrap">{{ moment(row.lastSeen) }}</span>
            </template>
          </OTable>
        </ClusterEventsPart>

        <ClusterEventsPart
          v-if="cluster.hasPods"
          :title="t('alerts.incidents.v8.telemetry.podMoves')"
          :source="POD_STREAM"
          :loading="cluster.moves.loading"
          :failed="cluster.moves.failed"
          :refused="cluster.moves.refused"
          :empty="!cluster.moves.rows.length"
          :empty-text="t('alerts.incidents.v8.telemetry.noPodMoves')"
          data-test="incident-pod-moves"
          @retry="cluster.moves.retry()"
        >
          <template #action>
            <OButton
              v-if="cluster.moves.promql"
              variant="outline"
              size="xs"
              icon-left="open-in-new"
              data-test="incident-pod-moves-open"
              @click="openMetrics(POD_STREAM, cluster.moves.promql)"
              >{{ t("alerts.incidents.rcaSummary.openInMetrics") }}</OButton
            >
          </template>
          <OTable
            :data="cluster.moves.rows"
            :columns="moveColumns"
            :row-key="(row: PodMove) => `${row.pod}|${row.node}`"
            :default-columns="false"
            :show-global-filter="false"
            pagination="client"
            :page-size="PAGE"
            sticky-pagination
            enable-column-resize
            sorting="none"
            wrap
          >
            <template #cell-at="{ row }">
              <span class="whitespace-nowrap">{{ moment(row.at) }}</span>
            </template>
          </OTable>
        </ClusterEventsPart>

        <ClusterEventsPart
          v-if="cluster.hasImages"
          :title="t('alerts.incidents.v8.telemetry.imageHistory')"
          :source="IMAGE_STREAM"
          :loading="cluster.images.loading"
          :failed="cluster.images.failed"
          :refused="cluster.images.refused"
          :empty="!cluster.images.rows.length"
          :empty-text="t('alerts.incidents.v8.telemetry.noImages')"
          data-test="incident-image-history"
          @retry="cluster.images.retry()"
        >
          <template #action>
            <OButton
              v-if="cluster.images.promql"
              variant="outline"
              size="xs"
              icon-left="open-in-new"
              data-test="incident-image-history-open"
              @click="openMetrics(IMAGE_STREAM, cluster.images.promql)"
              >{{ t("alerts.incidents.rcaSummary.openInMetrics") }}</OButton
            >
          </template>
          <OTable
            :data="cluster.images.rows"
            :columns="imageColumns"
            :row-key="(row: ImageRow) => row.image"
            :default-columns="false"
            :show-global-filter="false"
            pagination="client"
            :page-size="PAGE"
            sticky-pagination
            enable-column-resize
            sorting="none"
            wrap
          >
            <template #cell-since="{ row }">
              <span class="whitespace-nowrap">{{
                row.before
                  ? t("alerts.incidents.v8.telemetry.beforeMoment", { moment: moment(row.since) })
                  : moment(row.since)
              }}</span>
            </template>
          </OTable>
        </ClusterEventsPart>
      </div>
    </OCollapsible>
  </OCard>
</template>

<script setup lang="ts">
import {
  computed,
  nextTick,
  ref,
  toRef,
  useTemplateRef,
  watch,
  type ComponentPublicInstance,
} from "vue";
import { useRouter, type RouteLocationRaw } from "vue-router";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { raw, useI18nTyped } from "@/types/i18n";
import { rcaEvidenceLink } from "@/utils/incidents/rcaEvidenceLinks";
import { quoteSqlLiteral } from "@/utils/telemetryCorrelation";
import type { EventRow } from "@/views/Infrastructure/kubernetes2/kubernetesEvents";
import { timelineMoment } from "../incidentFiringTimeline";
import {
  historyRange,
  IMAGE_STREAM,
  POD_STREAM,
  type ClusterPlace,
  type ImageRow,
  type PodMove,
} from "./clusterEvents";
import ClusterEventsPart from "./ClusterEventsPart.vue";
import { logsRoute, type TimeRange } from "./logSearch";
import { useClusterEvents } from "./useClusterEvents";

const PAGE = 10;

const props = defineProps<{
  org: string;
  place: ClusterPlace;
  range: TimeRange;
  zone: string;
  /** Opens the fold and scrolls to it as soon as there is something to open. */
  reveal?: boolean;
}>();

const { t } = useI18nTyped();
const router = useRouter();

// Tied to the place it was opened for, so another one closes the fold before anything is searched.
const placeKey = computed(() => JSON.stringify([props.org, props.place]));
const openedFor = ref<string | null>(null);
const open = computed({
  get: () => openedFor.value === placeKey.value,
  set: (value) => (openedFor.value = value ? placeKey.value : null),
});
const cluster = useClusterEvents({
  org: toRef(props, "org"),
  place: toRef(props, "place"),
  range: toRef(props, "range"),
  open,
});

const card = useTemplateRef<ComponentPublicInstance>("card");
watch(
  () => props.reveal && cluster.available,
  async (now) => {
    if (!now) return;
    open.value = true;
    // Known streams make it available before the card is on the page.
    await nextTick();
    (card.value?.$el as HTMLElement | undefined)?.scrollIntoView({ block: "start" });
  },
  { immediate: true },
);

const isWarning = (row: EventRow) => row.type === "Warning";
const moment = (us: number | null) => (us === null ? raw("—") : timelineMoment(us, props.zone));

const openRoute = (route: RouteLocationRaw) =>
  window.open(router.resolve(route).href, "_blank", "noopener");
const openLogs = () => {
  const { namespace } = props.place;
  openRoute(
    logsRoute(
      {
        stream: cluster.streams[0],
        where: namespace ? `k8s_namespace_name = ${quoteSqlLiteral(namespace)}` : "",
      },
      props.range,
      props.org,
    ),
  );
};
const openMetrics = (stream: string, promql: string) => {
  const { startTime, endTime } = historyRange(props.range);
  const link = rcaEvidenceLink(
    { signal: "metrics", streams: [stream], promql, start_us: startTime, end_us: endTime },
    props.org,
  );
  if (link) openRoute(link.route);
};

const eventColumns = computed<OTableColumnDef<EventRow>[]>(() => [
  { id: "type", header: t("common.type"), accessorKey: "type", size: COL.status },
  {
    id: "reason",
    header: t("alerts.incidents.v8.telemetry.reason"),
    accessorKey: "reason",
    minSize: 220,
    meta: { flex: true },
  },
  {
    id: "object",
    header: t("alerts.incidents.v8.telemetry.object"),
    accessorFn: (row) => `${row.object.kind}/${row.object.name}`,
    size: COL.url,
  },
  {
    // An event with no series happened once.
    id: "count",
    header: t("alerts.incidents.v8.telemetry.count"),
    accessorFn: (row) => row.count || 1,
    size: COL.count,
    meta: { align: "right" },
  },
  { id: "lastSeen", header: t("alerts.groups.lastSeen"), accessorKey: "lastSeen", size: COL.date },
]);
const moveColumns = computed<OTableColumnDef<PodMove>[]>(() => [
  { id: "at", header: t("alerts.groups.when"), accessorKey: "at", size: COL.date },
  {
    id: "pod",
    header: t("alerts.incidents.v8.telemetry.pod"),
    accessorKey: "pod",
    minSize: 220,
    meta: { flex: true, cellClass: "font-mono text-xs" },
  },
  {
    id: "node",
    header: t("alerts.incidents.v8.telemetry.node"),
    accessorKey: "node",
    size: COL.url,
    meta: { cellClass: "font-mono text-xs" },
  },
]);
const imageColumns = computed<OTableColumnDef<ImageRow>[]>(() => [
  {
    id: "image",
    header: t("alerts.incidents.v8.telemetry.image"),
    accessorKey: "image",
    minSize: 220,
    meta: { flex: true, cellClass: "font-mono text-xs" },
  },
  {
    id: "pods",
    header: t("alerts.incidents.v8.telemetry.pods"),
    accessorKey: "pods",
    size: COL.count,
    meta: { align: "right" },
  },
  { id: "since", header: t("alerts.groups.since"), accessorKey: "since", size: COL.url },
]);
</script>
