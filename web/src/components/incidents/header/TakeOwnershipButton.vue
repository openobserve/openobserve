<template>
  <OButton
    v-if="visible && needsOwnership(incident) && !conflict"
    :id="buttonId"
    :variant="variant"
    size="sm"
    :class="{ 'min-h-11! w-full whitespace-normal': phone }"
    :loading="busy"
    icon-left="front-hand"
    data-test="incident-take-ownership-btn"
    @click.stop="submit()"
  >
    {{ t("alerts.incidents.owner.takeOwnership") }}
  </OButton>
  <div v-if="inlineNotice && notice" class="text-text-secondary text-xs" role="status">
    {{ notice }}
    <OButton
      v-if="conflict && canTakeOver"
      variant="link"
      size="xs"
      :disabled="busy"
      @click.stop="takeOver"
    >
      {{ t("alerts.incidents.owner.takeOverQuestion") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { isAxiosError } from "axios";
import { useMutation, useQueryClient } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import type { Incident, IncidentAckState } from "@/services/incidents";
import { incidentQuery, takeIncidentOwnershipMutation } from "@/services/incidents.queries";
import type { AlertActionRefusal } from "@/ts/interfaces/alert";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  needsOwnership,
  ownershipBody,
  ownershipSnapshot,
} from "@/utils/incidents/incidentOwnership";
import { respondTime } from "@/utils/incidents/respondAdapter";

const props = withDefaults(
  defineProps<{
    incident: Incident;
    timezone: string;
    viewer?: string;
    buttonId?: string;
    visible?: boolean;
    phone?: boolean;
    inlineNotice?: boolean;
    variant?: "primary" | "outline" | "ghost";
  }>(),
  { visible: true, variant: "primary" },
);

const emit = defineEmits<{
  notice: [text: I18nText | undefined, takeOver: boolean];
  saved: [focusOrigin?: Element];
  "restore-focus": [focusOrigin?: Element];
}>();

const { t } = useI18nTyped();
const { nameOf } = useOrgUserNames();
const queryClient = useQueryClient();
const mutation = useMutation(() => takeIncidentOwnershipMutation(props.incident.org_id));
const conflict = ref<IncidentAckState>();
const notice = ref<I18nText>();
const busy = ref(false);
function otherActor(state: IncidentAckState) {
  const viewer = props.viewer?.toLowerCase();
  return [state.acked, state.assigned_to].find((actor) => actor && actor.toLowerCase() !== viewer);
}

const canTakeOver = computed(() => Boolean(conflict.value && otherActor(conflict.value)));

function setNotice(text?: I18nText) {
  notice.value = text;
  emit("notice", text, Boolean(conflict.value && canTakeOver.value));
}

watch([() => props.incident.org_id, () => props.incident.id], () => {
  conflict.value = undefined;
  setNotice();
});
watch(
  [
    () => props.incident.status,
    () => props.incident.phase,
    () => props.incident.acknowledged_by,
    () => props.incident.assigned_to,
  ],
  () => {
    if (!conflict.value) return;
    const current = ownershipSnapshot(props.incident);
    if (
      props.incident.status === "resolved" ||
      props.incident.phase === "merged_away" ||
      current.acked !== conflict.value.acked ||
      current.assigned_to !== conflict.value.assigned_to
    ) {
      conflict.value = undefined;
      setNotice();
    }
  },
);

async function showConflict(state: IncidentAckState, original: Incident) {
  const options = incidentQuery(original.org_id, original.id);
  await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
  await queryClient.invalidateQueries({
    queryKey: options.queryKey,
    exact: true,
    refetchType: "none",
  });
  const current = await queryClient.fetchQuery(options).catch(() => undefined);
  if (props.incident.id !== original.id || props.incident.org_id !== original.org_id) return;
  if (current?.status === "resolved" || current?.phase === "merged_away") {
    conflict.value = undefined;
    setNotice(t("alerts.incidents.owner.changed"));
    return;
  }
  const snapshot = current ? ownershipSnapshot(current) : state;
  const holder = otherActor(snapshot);
  if (!holder) {
    conflict.value = undefined;
    setNotice(t("alerts.incidents.owner.changed"));
    return;
  }
  conflict.value = snapshot;
  const time = current?.acknowledged_by === holder ? current.acknowledged_at : undefined;
  setNotice(
    time !== undefined
      ? t("alerts.incidents.owner.tookAt", {
          name: nameOf(holder),
          time: respondTime(time, props.timezone),
        })
      : t("alerts.incidents.owner.took", { name: nameOf(holder) }),
  );
}

function refusalText(body?: AlertActionRefusal) {
  const canAct = body?.can_act?.map((person) => person.name || nameOf(person.email)).join(", ");
  const onCall = body?.on_call?.map((person) => person.name || nameOf(person.email)).join(", ");
  if (onCall && canAct) return t("alerts.ack.refused.people", { onCall, canAct });
  if (canAct) return t("alerts.ack.refused.canAct", { people: canAct });
  if (onCall) return t("alerts.ack.refused.onCall", { people: onCall });
  return raw(body?.message) || t("alerts.incidents.owner.refused");
}

async function submit(takeOver = false) {
  if (busy.value) return;
  const original = props.incident;
  const focused = document.activeElement;
  const origin =
    focused?.id && (focused.id === props.buttonId || focused.id === "incident-take-over-status")
      ? focused
      : undefined;
  const state = conflict.value ?? ownershipSnapshot(original);
  busy.value = true;
  setNotice();
  try {
    const { ack } = await mutation.mutateAsync({
      id: original.id,
      body: ownershipBody(state, takeOver),
    });
    if (props.incident.id !== original.id || props.incident.org_id !== original.org_id) return;
    conflict.value = undefined;
    if (ack.acked && ack.acked !== props.viewer && !ack.changed) {
      await showConflict({ acked: ack.acked, assigned_to: ack.assigned_to ?? null }, original);
    }
    emit("saved", origin);
  } catch (error) {
    if (props.incident.id !== original.id || props.incident.org_id !== original.org_id) return;
    if (isAxiosError<IncidentAckState>(error) && error.response?.status === 409) {
      const body = error.response.data;
      if (body && typeof body === "object" && "acked" in body && "assigned_to" in body) {
        await showConflict(body, original);
        return;
      }
    }
    if (isAxiosError<AlertActionRefusal>(error) && error.response?.status === 403) {
      conflict.value = undefined;
      setNotice(refusalText(error.response.data));
      return;
    }
    setNotice(t("alerts.incidents.owner.takeFailed"));
  } finally {
    busy.value = false;
    emit("restore-focus", origin);
  }
}

function takeOver() {
  return submit(true);
}

defineExpose({ takeOver, takeOwnership: () => submit() });
</script>
