<template>
  <span v-if="pagedAt != null" class="text-text-secondary text-xs" role="status">
    {{ t("alerts.incidents.record.paged", { time: respondTime(pagedAt, timezone) }) }}
  </span>
  <div v-else-if="pending || canPage" class="flex flex-wrap items-center gap-2">
    <span v-if="pending" class="text-text-secondary text-xs" role="status">
      {{ t("alerts.incidents.record.paging", { team }) }}
    </span>
    <span v-if="confirming">{{ t("alerts.incidents.record.pageQuestion", { team }) }}</span>
    <OButton
      v-if="canPage"
      :data-test="`incident-page-team-${optionSlot}`"
      variant="outline"
      icon-left="notifications-active"
      size="xs"
      :loading="busy"
      @click="page"
    >
      {{ buttonLabel }}
    </OButton>
    <p v-if="error" role="alert" class="text-badge-error-soft-text">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useEventListener } from "@vueuse/core";
import { isAxiosError } from "axios";
import OButton from "@/lib/core/Button/OButton.vue";
import incidents, { incidentRequestError, type IncidentEvent } from "@/services/incidents";
import { teamMembersQuery } from "@/services/oncall.queries";
import { useI18nTyped } from "@/types/i18n";
import { eventText, respondTime } from "@/utils/incidents/respondAdapter";
import { usePageTeamConfirm } from "./usePageTeamConfirm";

const props = defineProps<{
  org: string;
  incidentId: string;
  teamId: string;
  team: string;
  optionSlot: number;
  timezone: string;
  alreadyOnIncident: boolean;
  claimActors: string[];
  knownTeamMember?: boolean;
  events?: readonly IncidentEvent[];
}>();
const emit = defineEmits<{ paged: [] }>();
const { t } = useI18nTyped();
const { confirming, press, cancel } = usePageTeamConfirm();
useEventListener("keydown", (event) => {
  if (event.key === "Escape" && confirming.value) cancel();
});
const busy = ref(false);
const pagedAt = ref<number>();
const pending = ref(false);
const error = ref<string>();
const members = useQuery(() => ({
  ...teamMembersQuery(props.org, props.teamId),
  enabled: Boolean(props.claimActors.length && !props.knownTeamMember && !props.alreadyOnIncident),
  retry: false,
}));
const claimedByTeam = computed(() =>
  Boolean(
    props.claimActors.length &&
    (props.knownTeamMember ||
      members.isLoading.value ||
      members.data.value?.some((member) => props.claimActors.includes(member.user_email))),
  ),
);

const canPage = computed(() => pending.value || (!props.alreadyOnIncident && !claimedByTeam.value));
const buttonLabel = computed(() => {
  if (confirming.value) return t("alerts.incidents.record.page");
  return pending.value
    ? t("alerts.incidents.record.retryPage")
    : t("alerts.incidents.record.pageTeam", { team: props.team });
});

watch(canPage, (available) => {
  if (!available) cancel();
});

function withinPageWindow(at: number) {
  const age = Date.now() * 1_000 - at;
  return age >= 0 && age < 900_000_000;
}

async function page() {
  if (busy.value || !canPage.value || pagedAt.value != null) return;
  error.value = undefined;
  if (!press()) return;
  busy.value = true;
  try {
    const { data } = await incidents.pageTeam(props.org, props.incidentId, props.teamId);
    pending.value = data.state === "pending";
    if (data.state === "sent") pagedAt.value = data.paged_at;
    emit("paged");
  } catch (err) {
    const recent = props.events?.findLast(
      (event) =>
        event.type === "TeamPaged" &&
        eventText(event, "team_id") === props.teamId &&
        withinPageWindow(event.timestamp),
    );
    const conflict =
      isAxiosError<{ paged_at?: number }>(err) && err.response?.status === 409
        ? (err.response.data?.paged_at ?? (pending.value ? undefined : recent?.timestamp))
        : undefined;
    if (conflict != null && withinPageWindow(conflict)) pagedAt.value = conflict;
    else error.value = incidentRequestError(err) ?? t("alerts.incidents.record.pageFailed");
    emit("paged");
  } finally {
    busy.value = false;
  }
}
</script>
