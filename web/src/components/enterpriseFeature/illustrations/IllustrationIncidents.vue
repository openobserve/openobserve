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
    class="@container text-start"
    data-test="enterprise-feature-illustration-incidents"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col gap-1 border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary px-2 py-1 text-xs font-semibold">
          {{ t(`${KEY}.listTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col gap-1">
          <OButton
            v-for="incident in incidents"
            :key="incident.id"
            variant="row"
            block
            :aria-pressed="selectedId === incident.id"
            class="rounded-default! h-auto! items-start! justify-start! border px-2! py-2! whitespace-normal!"
            :class="
              selectedId === incident.id ? 'border-accent bg-accent/10' : 'border-transparent'
            "
            :data-test="`enterprise-feature-illustration-incident-${incident.id}`"
            @click="selectedId = incident.id"
          >
            <span
              class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
              :class="SEVERITY_DOT_CLASS[incident.severity]"
              aria-hidden="true"
            />
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span class="text-text-heading text-sm leading-tight font-semibold">
                {{ incident.title }}
              </span>
              <span class="text-text-secondary flex flex-wrap items-center gap-x-2 text-xs">
                <span>{{ incident.severityLabel }}</span>
                <span>{{ incident.statusLabel }}</span>
                <span>{{ t(`${KEY}.alerts`, incident.alerts.length) }}</span>
              </span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-h-72 min-w-0 flex-col gap-3 p-3"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading me-auto text-sm font-semibold">{{ selected.title }}</h3>
          <OTag
            :variant="SEVERITY_TAG[selected.severity]"
            :label="selected.severityLabel"
            size="sm"
          />
          <OTag :variant="STATUS_TAG[selected.status]" :label="selected.statusLabel" size="sm" />
        </div>

        <div role="group" class="flex flex-wrap gap-2" :aria-label="t(`${KEY}.tabsLabel`)">
          <OButton
            v-for="tab in VIEWS"
            :key="tab"
            variant="section-chip"
            size="sm"
            :aria-pressed="view === tab"
            :class="view === tab ? 'border-accent! text-accent!' : ''"
            :data-test="`enterprise-feature-illustration-tab-${tab}`"
            @click="view = tab"
          >
            {{ t(`${KEY}.tabs.${tab}`) }}
          </OButton>
        </div>

        <div
          role="region"
          :aria-label="t(`${KEY}.tabs.${view}`)"
          class="flex min-w-0 flex-col gap-3"
          :data-test="`enterprise-feature-illustration-panel-${view}`"
        >
          <template v-if="view === 'overview'">
            <p class="text-text-secondary text-xs">
              {{
                t(`${KEY}.summary`, {
                  firings: selected.firings,
                  alerts: t(`${KEY}.alerts`, selected.alerts.length),
                })
              }}
            </p>
            <svg
              viewBox="0 0 400 68"
              class="w-full"
              fill="none"
              role="img"
              :aria-label="t(`${KEY}.chartTitle`)"
            >
              <g
                v-for="(bar, index) in bars"
                :key="index"
                :class="bar.peak ? SEVERITY_BAR_CLASS[selected.severity] : 'fill-border-strong'"
              >
                <rect :x="bar.x" :y="bar.y" :width="BAR_WIDTH" :height="bar.height" rx="4" />
              </g>
              <line
                x1="0"
                y1="64.5"
                x2="400"
                y2="64.5"
                class="stroke-border-default"
                stroke-width="1"
              />
            </svg>
            <div class="text-text-secondary grid grid-cols-3 text-xs">
              <span v-for="mark in marks" :key="mark.key" :class="mark.align">
                <span class="text-text-heading block font-medium">{{ mark.label }}</span>
                {{ mark.time }}
              </span>
            </div>
            <ul class="flex flex-col gap-1" :aria-label="t(`${KEY}.relatedTitle`)">
              <li
                v-for="alert in selected.alertRows"
                :key="alert.name"
                class="border-border-default rounded-default flex items-center justify-between gap-2 border px-2 py-1.5 text-xs"
              >
                <span class="text-text-heading truncate">{{ alert.name }}</span>
                <span class="text-text-secondary shrink-0">
                  {{ t(`${KEY}.firings`, alert.count) }}
                </span>
              </li>
            </ul>
          </template>

          <template v-else-if="view === 'graph'">
            <div
              role="img"
              :aria-label="t(`${KEY}.graphLabel`)"
              class="flex items-start py-3"
              data-test="enterprise-feature-illustration-graph"
            >
              <template v-for="(node, index) in nodes" :key="node.id">
                <div
                  v-if="index > 0"
                  class="mt-4 h-0.5 min-w-4 flex-1"
                  :class="edges[index - 1]?.hot ? 'bg-error-500' : 'bg-border-default'"
                  aria-hidden="true"
                />
                <div class="flex w-20 shrink-0 flex-col items-center gap-2">
                  <span
                    class="h-9 w-9 rounded-full border-2"
                    :class="STATUS_NODE_CLASS[node.status]"
                    :data-test="`enterprise-feature-illustration-node-${node.status}`"
                  />
                  <span class="text-text-heading text-xs font-medium">{{ node.name }}</span>
                </div>
              </template>
            </div>
            <p class="text-text-body text-xs">
              {{ t(`${KEY}.graphCaption`, { service: rootName }) }}
            </p>
          </template>

          <template v-else-if="view === 'rca'">
            <div class="border-border-default rounded-default flex flex-col gap-2 border p-3">
              <div class="flex items-center justify-between gap-2">
                <span class="text-text-heading text-xs font-semibold">{{
                  t(`${KEY}.rcaTitle`)
                }}</span>
                <OTag variant="primary-soft" :label="t(`${KEY}.rcaRerun`)" size="sm" />
              </div>
              <p class="text-text-body text-sm" data-test="enterprise-feature-illustration-cause">
                {{ selected.cause }}
              </p>
            </div>
            <ul class="grid grid-cols-3 gap-2" :aria-label="t(`${KEY}.evidenceTitle`)">
              <li
                v-for="signal in SIGNALS"
                :key="signal"
                class="border-border-default rounded-default flex flex-col gap-1 border p-2"
              >
                <span class="text-text-secondary text-xs">{{ t(`${KEY}.signal.${signal}`) }}</span>
                <span class="text-text-heading text-xs font-semibold">
                  {{ t(`${KEY}.signalValue.${signal}`, { count: selected.signalCount[signal] }) }}
                </span>
              </li>
            </ul>
          </template>

          <ol v-else class="flex flex-col gap-2">
            <li
              v-for="event in selected.events"
              :key="event.key"
              class="flex items-start gap-2 text-xs"
            >
              <OIcon :name="event.icon" size="xs" class="text-accent mt-0.5 shrink-0" />
              <span class="text-text-body">{{ event.text }}</span>
            </li>
          </ol>
        </div>
      </div>
    </div>

    <p class="text-text-secondary mt-2 ps-1 text-xs">
      {{ t(`${KEY}.hintLine`) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import {
  INCIDENT_ILLUSTRATION_VIEWS,
  type IncidentIllustrationView,
} from "@/utils/featurePreviews";

type Severity = "p1" | "p2" | "p3";
type Status = "open" | "acknowledged" | "resolved";
type ServiceId = "frontend" | "checkout" | "payments" | "ledgerDb";
type Signal = "logs" | "traces" | "metrics";
type NodeStatus = "healthy" | "degraded" | "failing";
type IncidentId = "paymentFailures" | "checkoutLatency" | "ledgerDisk";

interface IncidentData {
  id: IncidentId;
  severity: Severity;
  status: Status;
  root: ServiceId;
  bars: readonly number[];
  alerts: readonly { key: string; count: number }[];
  marks: readonly [string, string, string];
  signalCount: Record<Signal, number>;
}

const KEY = "enterpriseFeature.lockedPage.illustration.incidents";
const VIEWS = INCIDENT_ILLUSTRATION_VIEWS;
const SIGNALS: readonly Signal[] = ["logs", "traces", "metrics"];
const BAR_WIDTH = 40;
const BAR_STEP = 56;
const BAR_AREA = 56;

const SEVERITY_DOT_CLASS: Record<Severity, string> = {
  p1: "bg-error-500",
  p2: "bg-warning-500",
  p3: "bg-accent",
};
const SEVERITY_BAR_CLASS: Record<Severity, string> = {
  p1: "fill-error-500",
  p2: "fill-warning-500",
  p3: "fill-accent",
};
const SEVERITY_TAG = {
  p1: "error-soft",
  p2: "warning-soft",
  p3: "primary-soft",
} as const;
const STATUS_TAG = {
  open: "error-soft",
  acknowledged: "warning-soft",
  resolved: "success-soft",
} as const;
const STATUS_NODE_CLASS: Record<NodeStatus, string> = {
  healthy: "bg-success-500/15 border-success-500",
  degraded: "bg-warning-500/15 border-warning-500",
  failing: "bg-error-500/15 border-error-500",
};

const CHAIN: readonly { id: ServiceId }[] = [
  { id: "frontend" },
  { id: "checkout" },
  { id: "payments" },
  { id: "ledgerDb" },
];

const INCIDENTS: readonly IncidentData[] = [
  {
    id: "paymentFailures",
    severity: "p1",
    status: "open",
    root: "payments",
    bars: [2, 3, 5, 8, 12, 7, 5],
    alerts: [
      { key: "errorRate", count: 18 },
      { key: "latency", count: 14 },
      { key: "restarts", count: 10 },
    ],
    marks: ["14:02", "14:26", "14:41"],
    signalCount: { logs: 128, traces: 14, metrics: 3 },
  },
  {
    id: "checkoutLatency",
    severity: "p2",
    status: "acknowledged",
    root: "checkout",
    bars: [1, 2, 2, 4, 3, 3, 2],
    alerts: [
      { key: "latency", count: 11 },
      { key: "errorRate", count: 6 },
    ],
    marks: ["09:12", "09:31", "09:50"],
    signalCount: { logs: 54, traces: 9, metrics: 2 },
  },
  {
    id: "ledgerDisk",
    severity: "p3",
    status: "resolved",
    root: "ledgerDb",
    bars: [1, 2, 2, 2, 1, 1, 0],
    alerts: [{ key: "diskUsage", count: 9 }],
    marks: ["02:10", "02:40", "03:05"],
    signalCount: { logs: 12, traces: 0, metrics: 1 },
  },
];

const { t } = useI18nTyped();

const selectedId = ref<IncidentId>("paymentFailures");
const view = ref<IncidentIllustrationView>("overview");

const incidents = computed(() =>
  INCIDENTS.map((incident) => ({
    ...incident,
    title: t(`${KEY}.items.${incident.id}.title`),
    severityLabel: t(`${KEY}.severity.${incident.severity}`),
    statusLabel: t(`${KEY}.status.${incident.status}`),
  })),
);

const selected = computed(() => {
  const incident = incidents.value.find((i) => i.id === selectedId.value) ?? incidents.value[0]!;
  const base = `${KEY}.items.${incident.id}`;
  return {
    ...incident,
    firings: incident.alerts.reduce((sum, alert) => sum + alert.count, 0),
    alertRows: incident.alerts.map((alert) => ({
      name: t(`${base}.alert.${alert.key}`),
      count: alert.count,
    })),
    cause: t(`${base}.cause`),
    events: eventRows(incident.id, incident.alerts.length, incident.status),
  };
});

const bars = computed(() => {
  const max = Math.max(...selected.value.bars, 1);
  const peak = selected.value.bars.indexOf(max);
  return selected.value.bars.map((count, index) => {
    const height = Math.max(3, Math.round((count / max) * BAR_AREA));
    return { x: index * BAR_STEP + 12, y: 64 - height, height, peak: index === peak };
  });
});

const marks = computed(() => {
  const aligns = ["text-start", "text-center", "text-end"];
  return (["first", "peak", "latest"] as const).map((key, index) => ({
    key,
    label: t(`${KEY}.mark.${key}`),
    time: selected.value.marks[index],
    align: aligns[index],
  }));
});

const rootIndex = computed(() => CHAIN.findIndex((n) => n.id === selected.value.root));

const nodes = computed(() =>
  CHAIN.map((node, index) => {
    let status: NodeStatus = "healthy";
    if (selected.value.status !== "resolved") {
      if (index === rootIndex.value) status = "failing";
      else if (index < rootIndex.value) status = "degraded";
    }
    return { ...node, status, name: t(`${KEY}.service.${node.id}`) };
  }),
);

const edges = computed(() =>
  CHAIN.slice(0, -1).map((_, index) => ({
    hot: selected.value.status !== "resolved" && index + 1 === rootIndex.value,
  })),
);

const rootName = computed(() => t(`${KEY}.service.${selected.value.root}`));

function eventRows(id: IncidentId, alertCount: number, status: Status) {
  const rows: { key: string; icon: IconName; text: string }[] = [
    { key: "created", icon: "emergency", text: t(`${KEY}.event.created`, { alerts: alertCount }) },
    { key: "analysis", icon: "insights", text: t(`${KEY}.event.analysis`) },
    { key: "comment", icon: "chat", text: t(`${KEY}.items.${id}.comment`) },
  ];
  if (status !== "open") {
    rows.push({
      key: "status",
      icon: "check",
      text: t(`${KEY}.event.${status === "resolved" ? "resolved" : "acknowledged"}`),
    });
  }
  return rows;
}
</script>
