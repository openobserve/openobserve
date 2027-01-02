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
  <section
    v-if="groups.length"
    class="px-page-edge flex flex-col gap-3 pb-3"
    data-test="incident-map-node-peers"
  >
    <div v-for="group in groups" :key="group.key" :data-test="`incident-map-node-${group.key}`">
      <h3 class="text-text-heading text-sm font-semibold">{{ group.title }}</h3>
      <ul class="mt-1 flex flex-col gap-2">
        <li
          v-for="call in group.calls"
          :key="call.id"
          class="flex min-w-0 items-center justify-between gap-3"
        >
          <OButton
            variant="link"
            class="min-w-0 text-xs no-underline! enabled:hover:underline!"
            :data-test="`incident-map-node-${group.key}-${call.id}`"
            @click="emit('select', call.id)"
          >
            <OTruncatedText>{{ call.name }}</OTruncatedText>
          </OButton>
          <span class="text-text-secondary shrink-0 text-xs">
            <span
              v-if="call.failed"
              class="text-status-error-text me-2"
              :data-test="`incident-map-node-failed-${call.id}`"
              >{{ call.failed }}</span
            >{{ call.rate }}
          </span>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { callErrorPercent, callHealth, callRateText } from "@/utils/traces/callRate";

interface GraphCall {
  from: string | null;
  to: string;
  total_requests?: number;
  failed_requests?: number;
}
interface GraphService {
  id: string;
  label?: string | null;
  name?: string | null;
}

const props = defineProps<{
  nodeId: string;
  graph: { nodes: GraphService[]; edges: GraphCall[] };
  windowMinutes: number;
}>();
const emit = defineEmits<{ (e: "select", id: string): void }>();

const { t } = useI18nTyped();

const names = computed(
  () => new Map(props.graph.nodes.map((node) => [node.id, node.name || node.label || node.id])),
);

const rowsOf = (calls: GraphCall[], peerOf: (call: GraphCall) => string) =>
  calls
    .map((call) => ({ call, id: peerOf(call) }))
    // A peer that is not on the map has no panel to open.
    .filter(({ id }) => id !== props.nodeId && names.value.has(id))
    .sort((a, b) => (b.call.total_requests ?? 0) - (a.call.total_requests ?? 0))
    .map(({ call, id }) => ({
      id,
      name: raw(names.value.get(id) ?? id),
      rate: raw(callRateText(call, props.windowMinutes) ?? "—"),
      failed:
        callHealth(call) === "healthy"
          ? undefined
          : t("alerts.incidents.v8.map.callFailed", {
              rate: `${callErrorPercent(call).toFixed(1)}%`,
            }),
    }));

const groups = computed(() => {
  const { edges } = props.graph;
  const calledBy = rowsOf(
    edges.filter((edge) => edge.to === props.nodeId && edge.from !== null),
    (edge) => edge.from as string,
  );
  const calls = rowsOf(
    edges.filter((edge) => edge.from === props.nodeId),
    (edge) => edge.to,
  );
  const group = (key: "called-by" | "calls", title: I18nText, rows: typeof calls) => ({
    key,
    title,
    calls: rows,
  });
  return [
    group(
      "called-by",
      t("traces.serviceGraphNodeSidePanel.calledBy", { count: calledBy.length }),
      calledBy,
    ),
    group("calls", t("traces.serviceGraphNodeSidePanel.calls", { count: calls.length }), calls),
  ].filter(({ calls: rows }) => rows.length);
});
</script>
