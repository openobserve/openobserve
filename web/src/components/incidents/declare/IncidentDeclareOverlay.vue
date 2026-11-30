<template>
  <DeclareIncidentDialog
    v-if="request?.kind === 'declare'"
    :org="request.org"
    :captures="request.captures"
    @close="close"
    @add-instead="addInstead"
  />
  <AddToIncidentPopover
    v-else-if="request?.kind === 'add'"
    :org="request.org"
    :id="request.id"
    :display-id="request.displayId"
    :captures="request.captures"
    :anchor="request.anchor"
    @close="close"
  />
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, watch } from "vue";
import { useRoute } from "vue-router";
import {
  incidentOverlayRequest,
  useIncidentDeclare,
} from "@/composables/incidents/useIncidentDeclare";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";

const DeclareIncidentDialog = defineAsyncComponent(() => import("./DeclareIncidentDialog.vue"));
const AddToIncidentPopover = defineAsyncComponent(() => import("./AddToIncidentPopover.vue"));
const route = useRoute();
const { org, canDeclare } = useIncidentDeclare();
const request = computed(() =>
  canDeclare.value && incidentOverlayRequest.value?.org === org.value
    ? incidentOverlayRequest.value
    : undefined,
);

watch([() => route.path, org, canDeclare], () => {
  incidentOverlayRequest.value = undefined;
});

function close() {
  const anchor = request.value?.anchor;
  incidentOverlayRequest.value = undefined;
  void nextTick(() => anchor?.focus());
}

function addInstead(id: string, displayId: string, capture: IncidentCapture) {
  if (!request.value) return;
  incidentOverlayRequest.value = {
    kind: "add",
    org: request.value.org,
    anchor: request.value.anchor,
    id,
    displayId,
    captures: [capture],
  };
}
</script>
