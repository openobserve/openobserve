<template>
  <div ref="cell" data-test="incident-list-phase">
    <OTag type="incidentPhase" :value="phase" class="w-fit" size="sm" />
  </div>
</template>

<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useElementVisibility } from "@vueuse/core";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { Incident } from "@/services/incidents";
import { incidentRecoveryChecksQuery } from "@/services/incidents.queries";
import { currentFailure } from "@/utils/incidents/respondRules";

const props = defineProps<{ incident: Incident }>();
const cell = useTemplateRef("cell");
const visible = useElementVisibility(cell);
const recovery = useQuery(() => ({
  ...incidentRecoveryChecksQuery(props.incident.org_id, props.incident.id),
  enabled: visible.value && props.incident.phase === "mitigated",
}));
const phase = computed(() => {
  const incident = props.incident;
  if (incident.phase === "mitigated") {
    const checks = recovery.data.value?.checks ?? [];
    if (checks.some((check) => check.state === "soaking")) return "soaking";
    if (
      checks.some((check) => check.state === "unverified") &&
      !checks.some((check) => check.state === "held")
    )
      return "unverified";
    return "mitigated";
  }
  if (incident.phase !== "open") {
    return incident.phase ?? (incident.status === "resolved" ? "resolved" : "open");
  }
  if (incident.mitigated_at != null) return "open";
  const failed = currentFailure({
    phase: incident.phase,
    fixApplied: incident.fix_attempt_id,
    mitigatedAt: incident.mitigated_at,
    notRecoveringAt: incident.not_recovering_at,
  });
  if (failed !== undefined) return "notRecovering";
  return incident.fix_attempt_id ? "fixApplied" : "open";
});
</script>
