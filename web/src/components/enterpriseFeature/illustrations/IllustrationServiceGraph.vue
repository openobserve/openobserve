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
  <div
    role="group"
    :aria-label="t(`${KEY}.label`)"
    class="flex flex-col gap-3"
    data-test="enterprise-feature-illustration-service-graph"
  >
    <svg
      viewBox="0 0 360 200"
      class="bg-surface-base rounded-default border-border-default w-full border"
      fill="none"
    >
      <g aria-hidden="true">
        <g v-for="edge in edges" :key="edge.id">
          <line
            :x1="edge.x1"
            :y1="edge.y1"
            :x2="edge.x2"
            :y2="edge.y2"
            :class="edge.errorPercent ? 'stroke-error-500' : 'stroke-border-default'"
            stroke-width="2"
            :stroke-dasharray="edge.inferred ? '5 4' : undefined"
          />
          <text
            :x="edge.labelX"
            :y="edge.labelY"
            text-anchor="middle"
            class="fill-text-secondary text-3xs"
          >
            {{
              t("enterpriseFeature.lockedPage.illustration.serviceGraph.requestRate", {
                rate: edge.rate,
              })
            }}
          </text>
          <text
            v-if="edge.errorPercent"
            :x="edge.labelX"
            :y="edge.labelY + 28"
            text-anchor="middle"
            class="fill-error-500 text-3xs font-semibold"
            data-test="enterprise-feature-illustration-error-label"
          >
            {{
              t("enterpriseFeature.lockedPage.illustration.serviceGraph.errorRate", {
                percent: edge.errorPercent,
              })
            }}
          </text>
        </g>
      </g>
      <g
        v-for="node in nodes"
        :key="node.id"
        role="button"
        tabindex="0"
        :aria-pressed="selectedId === node.id"
        :aria-label="`${node.name}, ${node.statusLabel}`"
        class="group cursor-pointer outline-none"
        :data-test="`enterprise-feature-illustration-node-${node.id}`"
        @click="select(node.id)"
        @keydown.enter.prevent="select(node.id)"
        @keydown.space.prevent="select(node.id)"
      >
        <circle
          :cx="node.x"
          :cy="node.y"
          :r="NODE_RADIUS + 5"
          stroke-width="2"
          :class="selectedId === node.id ? 'stroke-accent' : 'stroke-transparent'"
        />
        <circle
          :cx="node.x"
          :cy="node.y"
          :r="NODE_RADIUS + 9"
          stroke-width="2"
          class="group-focus-visible:stroke-text-heading stroke-transparent"
          :data-test="`enterprise-feature-illustration-focus-${node.id}`"
        />
        <circle
          :cx="node.x"
          :cy="node.y"
          :r="NODE_RADIUS"
          stroke-width="2.5"
          :stroke-dasharray="node.inferred ? '4 3' : undefined"
          :class="STATUS_NODE_CLASS[node.status]"
        />
        <text
          :x="node.x"
          :y="node.y + NODE_RADIUS + 15"
          text-anchor="middle"
          class="fill-text-heading text-2xs font-medium"
        >
          {{ node.name }}
        </text>
      </g>
    </svg>

    <div
      class="flex items-start gap-2"
      aria-live="polite"
      data-test="enterprise-feature-illustration-caption"
    >
      <span
        class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
        :class="STATUS_DOT_CLASS[selected.status]"
        data-test="enterprise-feature-illustration-caption-dot"
      />
      <p class="text-text-body text-sm">
        <span class="text-text-heading font-semibold">{{ selected.name }}</span>
        <span class="text-text-secondary"> · {{ selected.statusLabel }}</span>
        <span class="block">{{ selected.sentence }}</span>
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";

type ServiceId = "frontend" | "checkout" | "inventory" | "payments" | "ledgerDb";
type ServiceStatus = "healthy" | "degraded" | "failing";

interface ServiceNode {
  id: ServiceId;
  x: number;
  y: number;
  status: ServiceStatus;
  inferred?: boolean;
}

interface ServiceEdge {
  id: string;
  from: ServiceId;
  to: ServiceId;
  rate: number;
  errorPercent?: number;
  inferred?: boolean;
  labelX: number;
  labelY: number;
}

const NODE_RADIUS = 16;
const KEY = "enterpriseFeature.lockedPage.illustration.serviceGraph";

const STATUS_NODE_CLASS: Record<ServiceStatus, string> = {
  healthy: "fill-success-500/15 stroke-success-500",
  degraded: "fill-warning-500/15 stroke-warning-500",
  failing: "fill-error-500/15 stroke-error-500",
};
const STATUS_DOT_CLASS: Record<ServiceStatus, string> = {
  healthy: "bg-success-500",
  degraded: "bg-warning-500",
  failing: "bg-error-500",
};

const SERVICES: readonly ServiceNode[] = [
  { id: "frontend", x: 44, y: 100, status: "healthy" },
  { id: "checkout", x: 150, y: 46, status: "degraded" },
  { id: "inventory", x: 150, y: 154, status: "healthy" },
  { id: "payments", x: 276, y: 46, status: "failing" },
  { id: "ledgerDb", x: 276, y: 154, status: "healthy", inferred: true },
];

const CALLS: readonly Omit<ServiceEdge, "id">[] = [
  { from: "frontend", to: "checkout", rate: 420, labelX: 78, labelY: 62 },
  { from: "frontend", to: "inventory", rate: 310, labelX: 78, labelY: 150 },
  { from: "checkout", to: "payments", rate: 180, errorPercent: 14, labelX: 213, labelY: 36 },
  { from: "inventory", to: "ledgerDb", rate: 95, inferred: true, labelX: 213, labelY: 144 },
];

const { t } = useI18nTyped();

const selectedId = ref<ServiceId>("payments");

const nodes = computed(() =>
  SERVICES.map((service) => {
    const statusLabel = t(
      `enterpriseFeature.lockedPage.illustration.serviceGraph.status.${service.status}`,
    );
    return {
      ...service,
      name: t(`${KEY}.${service.id}`),
      statusLabel,
      sentence: t(`${KEY}.sentence.${service.id}`),
    };
  }),
);

const selected = computed(() => nodes.value.find((node) => node.id === selectedId.value)!);

// Lines stop at the node rim so a label never sits under a circle.
const edges = computed<(ServiceEdge & { x1: number; y1: number; x2: number; y2: number })[]>(() =>
  CALLS.map((call) => {
    const a = SERVICES.find((s) => s.id === call.from)!;
    const b = SERVICES.find((s) => s.id === call.to)!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const ux = (b.x - a.x) / length;
    const uy = (b.y - a.y) / length;
    return {
      ...call,
      id: `${call.from}-${call.to}`,
      x1: a.x + ux * NODE_RADIUS,
      y1: a.y + uy * NODE_RADIUS,
      x2: b.x - ux * NODE_RADIUS,
      y2: b.y - uy * NODE_RADIUS,
    };
  }),
);

function select(id: ServiceId) {
  selectedId.value = id;
}
</script>
