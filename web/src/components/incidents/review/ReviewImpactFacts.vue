<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="mt-2 grid gap-2 sm:grid-cols-3">
    <div
      v-if="impactDuration"
      class="rounded-surface border-border-subtle bg-surface-panel border p-2.5"
    >
      <p class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.customer") }}
      </p>
      <p class="text-text-heading font-semibold">{{ impactDuration }}</p>
      <p v-if="impactRange" class="text-text-secondary text-xs">{{ impactRange }}</p>
    </div>
    <div
      v-if="failedTotal !== undefined"
      class="rounded-surface border-border-subtle bg-surface-panel border p-2.5"
    >
      <p class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.failed") }}
      </p>
      <p class="text-text-heading font-semibold">
        {{ n(failedTotal, { maximumFractionDigits: 0 }) }}
      </p>
      <p v-if="peak" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.peak", { value: peak }) }}
      </p>
    </div>
    <div class="rounded-surface border-border-subtle bg-surface-panel border p-2.5">
      <p class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.mitigate") }}
      </p>
      <p class="text-text-heading font-semibold">
        {{ mitigateDuration ?? t("alerts.incidents.review.impactFacts.notVerified") }}
      </p>
      <p v-if="mitigateDuration" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.mitigateHint") }}
      </p>
    </div>
  </div>
  <ol
    v-if="start !== undefined"
    :aria-label="t('alerts.incidents.review.impactFacts.steps')"
    class="border-border-default rounded-surface mt-2 grid gap-2 border p-2.5 sm:grid-cols-5"
  >
    <li v-for="step in steps" :key="step.label" class="flex flex-col gap-0.5">
      <span class="text-text-secondary text-xs">
        {{ t(`alerts.incidents.review.impactFacts.${step.label}`) }}
      </span>
      <span class="text-text-heading text-sm font-medium">
        {{ step.at === undefined ? t("alerts.incidents.review.unknown") : time(step.at) }}
      </span>
      <span v-if="step.elapsed" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.review.impactFacts.fromStart", { duration: step.elapsed }) }}
      </span>
    </li>
  </ol>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { Incident, IncidentBrief } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { impactHasPercent, impactMeasurement } from "@/utils/incidents/respondAdapter";
import { formatRespondMessage } from "@/utils/incidents/respondRules";

const props = defineProps<{
  incident: Incident;
  brief?: IncidentBrief;
  declaredAt?: number;
  ownedAt?: number;
  time: (at: number) => string;
  timezone: string;
}>();
const { t, n } = useI18nTyped();
const start = computed(() => props.incident.impact_start_at ?? props.brief?.onset?.at);
const end = computed(() => props.incident.impact_end_at);
const verified = computed(() => props.incident.mitigated_at);
const failedTotal = computed(() => props.brief?.impact?.traffic?.failed_total);
const peak = computed(() => {
  const impact = props.brief?.impact;
  if (impact?.availability !== "measured" || !impactHasPercent(impact.source, impact.unit)) return;
  const values = (impact.series ?? []).map(([, value]) => value);
  if (!values.length) return;
  return formatRespondMessage(
    t,
    impactMeasurement(Math.max(...values), impact.source, impact.unit),
    props.timezone,
  );
});
const impactDuration = computed(() => duration(end.value ?? verified.value));
const mitigateDuration = computed(() => duration(verified.value));
const impactRange = computed(() => {
  if (start.value === undefined || end.value === undefined) return;
  return t("alerts.incidents.review.impactFacts.range", {
    start: props.time(start.value),
    end: props.time(end.value),
  });
});

const steps = computed(() => [
  { label: "start" as const, at: start.value, elapsed: undefined },
  point(
    props.declaredAt != null || props.incident.declared_from || props.brief?.declared_no_alert
      ? "declared"
      : "detected",
    props.declaredAt ?? props.incident.first_alert_at,
  ),
  point("owned", props.ownedAt ?? props.incident.acknowledged_at),
  point("end", end.value),
  point("verified", verified.value),
]);

function point<T extends "detected" | "declared" | "owned" | "end" | "verified">(
  label: T,
  at?: number,
) {
  return { label, at, elapsed: duration(at) };
}

function duration(at?: number) {
  if (at === undefined || start.value === undefined || at < start.value) return;
  const total = Math.floor((at - start.value) / 1_000_000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (!minutes) return t("alerts.incidents.review.impactFacts.seconds", { seconds });
  if (!seconds) return t("alerts.incidents.review.impactFacts.minutes", { minutes });
  return t("alerts.incidents.review.impactFacts.duration", { minutes, seconds });
}
</script>
