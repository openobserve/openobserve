<template>
  <div
    class="border-border-subtle divide-border-subtle rounded-surface grid min-w-0 border p-1"
    :class="phone ? 'grid-cols-2' : 'grid-flow-col divide-x'"
    data-test="incident-owner-block"
  >
    <div class="min-w-0 px-2" data-test="incident-owner-team">
      <div class="text-text-secondary text-2xs">{{ t("alerts.incidents.owner.team") }}</div>
      <OSkeleton
        v-if="loading || (incident?.owner_team_id && teams.isLoading.value)"
        class="h-4 w-20"
      />
      <ODropdown v-else-if="canUpdate || teams.isError.value || error" align="start">
        <template #trigger>
          <OButton
            variant="ghost"
            size="xs"
            class="h-6! max-w-full justify-start! gap-1! px-0! font-normal!"
            :title="teamName"
          >
            <OIcon name="group" size="xs" class="shrink-0" />
            <span class="max-w-40 truncate">{{ teamName }}</span>
          </OButton>
        </template>
        <ODropdownItem v-if="teams.isError.value || error" @select="retry">
          {{ t("alerts.incidents.v2.retry") }}
        </ODropdownItem>
        <template v-else-if="canUpdate">
          <ODropdownItem @select="save({ owner_team_id: null })">
            {{ t("alerts.incidents.owner.none") }}
          </ODropdownItem>
          <ODropdownItem
            v-for="team in teams.data.value"
            :key="team.id"
            @select="save({ owner_team_id: team.id })"
          >
            {{ team.name }}
          </ODropdownItem>
        </template>
      </ODropdown>
      <div v-else class="flex h-6 min-w-0 items-center gap-1 text-xs" :title="teamName">
        <OIcon name="group" size="xs" class="shrink-0" />
        <span class="max-w-40 truncate">{{ teamName }}</span>
      </div>
    </div>

    <div class="min-w-0 px-2" data-test="incident-owner-oncall">
      <div class="text-text-secondary text-2xs">{{ t("alerts.incidents.owner.onCall") }}</div>
      <OSkeleton v-if="loading || onCallLoading" class="h-4 w-20" />
      <ODropdown v-else-if="error || onCallError">
        <template #trigger>
          <OButton
            variant="ghost"
            size="xs"
            class="h-6! max-w-full justify-start! px-0! font-normal!"
            :aria-label="t('alerts.incidents.owner.onCall')"
          >
            {{ t("alerts.incidents.owner.unknown") }}
          </OButton>
        </template>
        <ODropdownItem @select="retry">{{ t("alerts.incidents.v2.retry") }}</ODropdownItem>
      </ODropdown>
      <div v-else class="flex h-6 min-w-0 items-center gap-1 text-xs" :title="onCallName">
        <OAvatar
          v-if="responder?.responder"
          :value="responder.responder"
          :name="onCallName"
          size="sm"
          class="shrink-0"
        />
        <span class="max-w-40 truncate">{{ onCallName || t("alerts.incidents.owner.none") }}</span>
      </div>
    </div>

    <div class="min-w-0 px-2" data-test="incident-owner-lead">
      <div class="text-text-secondary text-2xs truncate" :title="ackLabel">
        {{ t("alerts.incidents.owner.lead")
        }}<template v-if="ackLabel">{{
          t("alerts.incidents.owner.detail", { detail: ackLabel })
        }}</template>
      </div>
      <OSkeleton v-if="loading" class="h-4 w-20" />
      <ODropdown v-else-if="canAssign || canTakeOver || error || ackError" align="start">
        <template #trigger>
          <OButton
            variant="ghost"
            size="xs"
            class="h-6! max-w-full justify-start! gap-1! px-0! font-normal!"
            :title="leadName"
          >
            <OAvatar v-if="lead" :value="lead" :name="nameOf(lead)" size="sm" class="shrink-0" />
            <span class="max-w-40 truncate">{{ leadName }}</span>
          </OButton>
        </template>
        <ODropdownItem v-if="error || ackError" @select="retry">{{
          t("alerts.incidents.v2.retry")
        }}</ODropdownItem>
        <ODropdownItem v-if="canAssign" icon-left="person-add" @select="editing = 'lead'">
          {{ t("alerts.incidents.owner.assign") }}
        </ODropdownItem>
        <ODropdownItem
          v-if="canTakeOver"
          data-test="incident-take-over-item"
          @select="emit('take-over')"
        >
          {{ t("alerts.incidents.owner.takeOver") }}
        </ODropdownItem>
      </ODropdown>
      <div v-else class="flex h-6 min-w-0 items-center gap-1 text-xs" :title="leadName">
        <OAvatar v-if="lead" :value="lead" :name="nameOf(lead)" size="sm" class="shrink-0" />
        <span class="max-w-40 truncate">{{ leadName }}</span>
      </div>
    </div>

    <div class="min-w-0 px-2" data-test="incident-owner-comms">
      <div class="text-text-secondary text-2xs">{{ t("alerts.incidents.owner.comms") }}</div>
      <OSkeleton v-if="loading" class="h-4 w-20" />
      <div v-else class="flex h-6 min-w-0 items-center gap-1 text-xs whitespace-nowrap">
        <span class="max-w-40 truncate">{{
          error
            ? t("alerts.incidents.owner.unknown")
            : comms
              ? nameOf(comms)
              : t("alerts.incidents.owner.noComms")
        }}</span>
        <span v-if="canUpdate" aria-hidden="true">{{ raw("·") }}</span>
        <ODropdown v-if="error">
          <template #trigger>
            <OButton
              variant="cell"
              size="xs"
              icon-left="more-horiz"
              :aria-label="t('alerts.incidents.owner.comms')"
            />
          </template>
          <ODropdownItem @select="retry">{{ t("alerts.incidents.v2.retry") }}</ODropdownItem>
        </ODropdown>
        <OButton
          v-else-if="canUpdate"
          variant="link"
          size="xs"
          class="shrink-0"
          @click="editing = 'comms'"
        >
          {{ t(comms ? "alerts.incidents.owner.edit" : "alerts.incidents.owner.set") }}
        </OButton>
      </div>
    </div>
    <IncidentAssigneeDialog
      v-if="editing"
      :org="org"
      :title="
        t(editing === 'lead' ? 'alerts.incidents.owner.assign' : 'alerts.incidents.owner.setComms')
      "
      :initial="editing === 'lead' ? lead : comms"
      :saving="update.isPending.value"
      @save="save(editing === 'lead' ? { assigned_to: $event } : { comms_owner: $event })"
      @close="editing = undefined"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { isAxiosError } from "axios";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { Incident, IncidentBrief, IncidentEvent, IncidentUpdate } from "@/services/incidents";
import { updateIncidentMutation } from "@/services/incidents.queries";
import { oncallTeamsQuery, responseProgressQuery, responseQuery } from "@/services/oncall.queries";
import type { EscalationProgressEntry, OnCallResponse } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { eventText, respondTime } from "@/utils/incidents/respondAdapter";

const IncidentAssigneeDialog = defineAsyncComponent(() => import("./IncidentAssigneeDialog.vue"));

const props = defineProps<{
  org: string;
  phone?: boolean;
  incident?: Incident;
  brief?: IncidentBrief;
  events?: readonly IncidentEvent[];
  responses?: readonly OnCallResponse[];
  progress?: readonly EscalationProgressEntry[];
  viewer?: string;
  canEdit?: boolean;
  now: number;
  timezone: string;
  loading?: boolean;
  error?: boolean;
  onCallLoading?: boolean;
  onCallError?: boolean;
}>();

const emit = defineEmits<{ "take-over": []; retry: []; saved: [] }>();
const { t } = useI18nTyped();
const { nameOf } = useOrgUserNames();
const denied = ref(false);
const deniedAssignments = ref(new Set<string>());
const editing = ref<"lead" | "comms">();
watch(
  () => [props.org, props.incident?.id],
  () => {
    denied.value = false;
    editing.value = undefined;
  },
);
watch(
  () => props.org,
  () => deniedAssignments.value.clear(),
);
const canUpdate = computed(() => !!props.incident && props.canEdit && !denied.value);
const canAssign = computed(
  () => canUpdate.value && props.incident && !deniedAssignments.value.has(props.incident.id),
);
const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: Boolean(props.org && (props.incident?.owner_team_id || canUpdate.value)),
}));
const teamName = computed(() => {
  if (props.error || teams.isError.value) return t("alerts.incidents.owner.unknown");
  const id = props.incident?.owner_team_id;
  if (!id) return t("alerts.incidents.owner.none");
  return (
    teams.data.value?.find((team) => team.id === id)?.name ??
    props.brief?.responders?.find((person) => person.team_id === id)?.team_name ??
    t("alerts.incidents.owner.unknown")
  );
});
const lead = computed(() => props.incident?.assigned_to);
const comms = computed(() => props.incident?.comms_owner);
const leadName = computed(() =>
  props.error
    ? t("alerts.incidents.owner.unknown")
    : lead.value
      ? nameOf(lead.value)
      : t("alerts.incidents.owner.noneYet"),
);
const canTakeOver = computed(() =>
  Boolean(
    lead.value &&
    lead.value.toLowerCase() !== props.viewer?.toLowerCase() &&
    props.incident?.status !== "resolved" &&
    props.incident?.phase !== "merged_away",
  ),
);
function awaitingAck(page: OnCallResponse) {
  return page.acked_at == null && (page.state === "triggered" || page.state === "triaged");
}

const response = computed(() => {
  const owner = props.responses?.filter((item) => item.responder_role !== "impacted") ?? [];
  const active = owner.filter(awaitingAck);
  const relevant = active.length ? active : owner;
  return relevant.find((item) => item.team_id === props.incident?.owner_team_id) ?? relevant[0];
});
const responder = computed(
  () =>
    props.brief?.responders?.find((person) => person.team_id === response.value?.team_id) ??
    props.brief?.responders?.[0],
);
const onCallName = computed(
  () =>
    responder.value?.responder_name ??
    (responder.value?.responder ? nameOf(responder.value.responder) : ""),
);
const details = useQuery(() => ({
  ...responseQuery(props.org, response.value?.id ?? ""),
  enabled: Boolean(response.value?.id && response.value.acked_at != null),
}));
const progress = useQuery(() => ({
  ...responseProgressQuery(props.org, response.value?.id ?? ""),
  enabled: Boolean(
    response.value?.id && props.progress === undefined && awaitingAck(response.value),
  ),
}));
const ackError = computed(
  () => details.isError.value || (props.progress === undefined && progress.isError.value),
);
const assignment = computed(() =>
  (props.events ?? []).reduce<IncidentEvent | undefined>(
    (latest, event) =>
      event.type === "AssignmentChanged" &&
      eventText(event, "role") !== "comms" &&
      (!latest || event.timestamp >= latest.timestamp)
        ? event
        : latest,
    undefined,
  ),
);
const ackLabel = computed(() => {
  const page = response.value;
  const incident = props.incident;
  if (page && awaitingAck(page)) {
    const age = Math.max(
      0,
      Math.floor((props.now * 1000 - (page.ladder_anchor ?? page.opened_at)) / 60_000_000),
    );
    const fired =
      (props.progress?.find((entry) => entry.response_id === page.id) ?? progress.data.value)
        ?.fired ?? [];
    const level = fired.reduce((last, step, index) => (step.reached_nobody ? last : index + 1), 0);
    return level > 1
      ? t("alerts.incidents.owner.escalated", { age, level })
      : t("alerts.incidents.owner.unacknowledged", { age });
  }
  const ack = details.data.value?.events?.find(
    (event) =>
      event.kind === "ack" &&
      event.channel === "slack" &&
      event.actor === lead.value &&
      event.at >= (page?.acked_at ?? 0),
  );
  if (ack)
    return t("alerts.incidents.owner.slackAt", { time: respondTime(ack.at, props.timezone) });
  const change = assignment.value;
  if (
    lead.value &&
    change &&
    eventText(change, "to") === lead.value &&
    eventText(change, "via") === "ack"
  ) {
    return t("alerts.incidents.owner.ownedAt", {
      time: respondTime(change.timestamp, props.timezone),
    });
  }
  if (incident?.acknowledged_by && incident.acknowledged_at != null) {
    return t("alerts.incidents.owner.ackedAt", {
      name: nameOf(incident.acknowledged_by),
      time: respondTime(incident.acknowledged_at, props.timezone),
    });
  }
  return undefined;
});

function retry() {
  if (teams.isError.value) void teams.refetch();
  if (details.isError.value) void details.refetch();
  if (progress.isError.value) void progress.refetch();
  emit("retry");
}

const update = useMutation(() => updateIncidentMutation(props.org));
async function save(updates: IncidentUpdate) {
  const incident = props.incident;
  const isAssignment = "assigned_to" in updates;
  if (!incident || !(isAssignment ? canAssign.value : canUpdate.value) || update.isPending.value)
    return;
  const org = props.org;
  try {
    await update.mutateAsync({ id: incident.id, updates });
    if (props.org !== org || props.incident?.id !== incident.id) return;
    editing.value = undefined;
    emit("saved");
  } catch (error) {
    if (props.org !== org) return;
    if (isAxiosError(error) && error.response?.status === 403) {
      if (isAssignment) deniedAssignments.value.add(incident.id);
      if (props.incident?.id === incident.id) {
        if (!isAssignment) denied.value = true;
        editing.value = undefined;
      }
    }
    toast({ variant: "error", message: t("alerts.incidents.owner.updateFailed") });
  }
}
</script>
