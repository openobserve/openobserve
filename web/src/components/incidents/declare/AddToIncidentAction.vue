<template>
  <ODropdownItem
    v-if="candidate && displayId"
    :disabled="!!disabledReason"
    :description="disabledReason || undefined"
    focusable-unavailable
    icon-left="attach-file"
    @select="activate"
  >
    {{ t("alerts.incidents.declare.addTo", { incident: displayId }) }}
  </ODropdownItem>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import { computed } from "vue";
import { useRoute } from "vue-router";
import {
  incidentOverlayRequest,
  useIncidentDeclare,
} from "@/composables/incidents/useIncidentDeclare";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { incidentQuery } from "@/services/incidents.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { captureSource, type CaptureInput } from "@/utils/incidents/declare/capture";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { incidentMenuAnchor, lastDeclareCandidate } from "./declareActionState";

const props = defineProps<{
  source: CaptureInput[0];
  build: () => CaptureInput;
  disabledReason?: I18nText | null;
  variant?: "menu-item";
  anchorTest: string;
}>();

const { t } = useI18nTyped();
const { org, canDeclare } = useIncidentDeclare();
const route = useRoute();
const match = computed(() => {
  const previous = lastDeclareCandidate.value;
  if (previous?.org !== org.value || previous.path !== route.path || props.disabledReason) return;
  const capture = captureSource(props.build()).find(
    (entry) => JSON.stringify(entry.source) === JSON.stringify(previous.capture.source),
  );
  return capture ? previous.candidate : undefined;
});
const fromPreview = computed(() => typeof route.query.incident !== "string");
const candidate = computed(() => {
  const routeOrg = route.query.org_identifier;
  if (!canDeclare.value || (routeOrg && routeOrg !== org.value)) return "";
  if (typeof route.query.incident === "string") return route.query.incident;
  return match.value?.incident_id ?? "";
});
const detail = useQuery(() => ({
  ...incidentQuery(org.value, candidate.value, true),
  enabled: /^[\w-]+$/.test(candidate.value),
  retry: false,
  ...(fromPreview.value ? { staleTime: 0, refetchOnMount: "always" as const } : {}),
}));
const displayId = computed(() => {
  const incident = detail.data.value;
  if (
    fromPreview.value &&
    (!detail.isFetchedAfterMount.value ||
      detail.isFetching.value ||
      !detail.isSuccess.value ||
      incident?.status === "resolved" ||
      incident?.phase === "merged_away")
  ) {
    return "";
  }
  if (incident?.org_id === org.value && incident.id === candidate.value) {
    return incidentDisplayId({
      id: incident.id,
      number: fromPreview.value ? (match.value?.number ?? incident.number) : incident.number,
    });
  }
  const error = detail.error.value;
  return isAxiosError(error) && error.response?.status === 403 ? candidate.value : "";
});

function activate(event: Event) {
  const input = props.build();
  if (!displayId.value || props.disabledReason || input[0] !== props.source) return;
  const captures = captureSource(input);
  if (!captures.length) return;
  incidentOverlayRequest.value = {
    kind: "add",
    org: org.value,
    id: candidate.value,
    displayId: displayId.value,
    captures,
    anchor: incidentMenuAnchor(event, props.anchorTest),
  };
}
</script>
