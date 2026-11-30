<template>
  <ODropdownItem
    v-if="variant === 'menu-item'"
    :disabled="!!disabledReason"
    :description="disabledReason || undefined"
    focusable-unavailable
    icon-left="notifications-active"
    @select="activate"
  >
    {{ t("alerts.incidents.declare.title") }}
  </ODropdownItem>
  <OButton v-else size="sm-action" variant="primary" :disabled="!!disabledReason" @click="activate">
    {{ t("alerts.incidents.declare.title") }}
  </OButton>
</template>

<script setup lang="ts">
import { useRoute } from "vue-router";
import {
  incidentOverlayRequest,
  useIncidentDeclare,
} from "@/composables/incidents/useIncidentDeclare";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { captureSource, type CaptureInput } from "@/utils/incidents/declare/capture";
import { incidentMenuAnchor, lastDeclareCandidate } from "./declareActionState";

const props = withDefaults(
  defineProps<{
    source?: CaptureInput[0];
    build?: () => CaptureInput;
    disabledReason?: I18nText | null;
    variant?: "menu-item" | "button";
    anchorTest?: string;
  }>(),
  { variant: "menu-item" },
);

const { t } = useI18nTyped();
const { org, canDeclare } = useIncidentDeclare();
const route = useRoute();

function activate(event: Event) {
  if (!canDeclare.value || props.disabledReason) return;
  const input = props.build?.();
  const captures = input && input[0] === props.source ? captureSource(input) : [];
  if (props.source && !captures.length) return;
  const request = {
    kind: "declare" as const,
    org: org.value,
    captures,
    anchor: incidentMenuAnchor(event, props.anchorTest),
  };
  if (lastDeclareCandidate.value?.path !== route.path) lastDeclareCandidate.value = undefined;
  incidentOverlayRequest.value = request;
}
</script>
