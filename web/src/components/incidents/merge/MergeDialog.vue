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
  <ODialog
    v-model:open="open"
    size="sm"
    :title="t('alerts.incidents.moves.mergeTitle')"
    :persistent="merge.isPending.value"
    :primary-button-label="
      t(conflict ? 'alerts.incidents.moves.confirmMerge' : 'alerts.incidents.moves.merge')
    "
    :primary-button-disabled="!target || !sources.length || blocked"
    :primary-button-loading="merge.isPending.value"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    initial-focus="secondary"
    @click:primary="submit"
    @click:secondary="open = false"
  >
    <div class="grid gap-3">
      <OInput
        v-if="discover"
        v-model="search"
        :label="t('alerts.incidents.moves.findTarget')"
        :disabled="!!progress"
        data-test="incident-merge-search"
      />
      <OSelect
        :model-value="targetId"
        :options="targetOptions"
        :label="t('alerts.incidents.moves.target')"
        :disabled="!!progress || merge.isPending.value"
        :loading="discover && candidates.isFetching.value"
        data-test="incident-merge-target"
        @update:model-value="chooseTarget"
      />
      <ul v-if="sources.length" class="grid gap-1">
        <li v-for="source in sources" :key="source.id" class="flex flex-wrap items-center gap-2">
          <OTag type="incidentPriority" :value="source.severity" />
          <span>{{ candidateLabel(source) }}</span>
        </li>
      </ul>
      <p v-if="severity" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.moves.highestWins", { severity }) }}
      </p>
      <p
        v-if="conflict"
        role="alert"
        class="text-badge-warning-soft-text text-sm"
        data-test="incident-merge-cross-team"
      >
        {{
          t("alerts.incidents.moves.crossTeam", {
            source: teamName(conflict.teams[0]),
            target: teamName(conflict.teams[1]),
          })
        }}
      </p>
      <p v-if="progress" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.moves.mergeProgress", progress) }}
        <span v-if="notifiedText" class="mt-1 block">{{ notifiedText }}</span>
      </p>
      <p
        v-if="error || candidates.isError.value"
        role="alert"
        class="text-badge-error-soft-text text-sm"
      >
        {{ error ?? t("alerts.incidents.moves.loadTargetsError") }}
      </p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { isAxiosError } from "axios";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { refDebounced } from "@vueuse/core";
import { computed, onScopeDispose, ref, watch } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { incidentRequestError } from "@/services/incidents";
import { incidentListQuery, mergeIncidentMutation } from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { canMoveIncident, type MoveIncident } from "@/utils/incidents/incidentMoves";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";

const props = defineProps<{
  org: string;
  incidents: readonly MoveIncident[];
  discover?: boolean;
}>();
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ merged: [target: string] }>();
const { t, locale } = useI18nTyped();
const store = useStore();
let disposed = false;
onScopeDispose(() => {
  disposed = true;
});

const initial = ref<MoveIncident[]>([]);
const targetId = ref<string>();
const search = ref("");
const searchTerm = refDebounced(search, 250);
const selectedTarget = ref<MoveIncident>();
const completed = ref<string[]>([]);
const notifiedTeams = ref<string[]>([]);
const conflict = ref<{ id: string; teams: [string | null, string | null] }>();
const error = ref<I18nText>();
const merge = useMutation(() => mergeIncidentMutation(props.org));
const candidates = useQuery(() => ({
  ...incidentListQuery(props.org, { status: "active", q: searchTerm.value.trim(), limit: 50 }),
  enabled: open.value && !!props.discover && !completed.value.length,
}));
const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled:
    open.value &&
    (store.state.zoConfig?.oncall_enabled === true || !!conflict.value?.teams.some(Boolean)),
  retry: false,
}));

watch(
  open,
  (visible) => {
    if (!visible) return;
    initial.value = [...props.incidents].sort((a, b) => a.first_alert_at - b.first_alert_at);
    targetId.value = props.discover ? undefined : initial.value[0]?.id;
    search.value = "";
    selectedTarget.value = undefined;
    completed.value = [];
    notifiedTeams.value = [];
    conflict.value = undefined;
    error.value = undefined;
  },
  { immediate: true },
);

const options = computed<MoveIncident[]>(() => {
  if (!props.discover) return initial.value.filter(canMoveIncident);
  const available = (candidates.data.value?.incidents ?? []).filter(
    (candidate) => candidate.id !== initial.value[0]?.id && canMoveIncident(candidate),
  );
  if (selectedTarget.value && !available.some(({ id }) => id === selectedTarget.value?.id)) {
    return [selectedTarget.value, ...available];
  }
  return available;
});

const targetOptions = computed(() =>
  options.value.map((incident) => ({ value: incident.id, label: candidateLabel(incident) })),
);
const target = computed(() => options.value.find(({ id }) => id === targetId.value));
const sources = computed(() =>
  initial.value.filter(({ id }) => id !== targetId.value && !completed.value.includes(id)),
);
const blocked = computed(() => !sources.value.every(canMoveIncident));
const progress = computed(() => completed.value.length);
const notifiedText = computed(() =>
  notifiedTeams.value.length
    ? t("alerts.incidents.moves.notifiedTeams", {
        teams: new Intl.ListFormat(locale.value).format(notifiedTeams.value.map(teamName)),
      })
    : undefined,
);
const severity = computed(
  () =>
    [...initial.value, ...(target.value ? [target.value] : [])]
      .map((incident) => incident.severity)
      .sort()[0],
);

function candidateLabel(incident: MoveIncident) {
  return t("alerts.incidents.moves.candidate", {
    id: incidentDisplayId(incident),
    title: incident.title || t("alerts.incidents.v2.untitled"),
  });
}

function chooseTarget(value: unknown) {
  const next = options.value.find((incident) => incident.id === value);
  targetId.value = next?.id;
  selectedTarget.value = next;
  conflict.value = undefined;
  error.value = undefined;
}

function teamName(id: string | null) {
  if (id === null) return t("alerts.incidents.moves.noTeam");
  return (
    teams.data.value?.find((team) => team.id === id)?.name ??
    [...initial.value, ...(target.value ? [target.value] : [])].find(
      (incident) => incident.owner_team_id === id,
    )?.owner_team_name ??
    id
  );
}

function conflictTeams(error: unknown): [string | null, string | null] | undefined {
  if (!isAxiosError<{ teams?: unknown }>(error) || error.response?.status !== 409) return;
  const teams = error.response.data?.teams;
  if (
    Array.isArray(teams) &&
    teams.length === 2 &&
    teams.every((team) => team === null || typeof team === "string")
  ) {
    return [teams[0], teams[1]];
  }
  return undefined;
}

async function submit() {
  const into = target.value?.id;
  if (!into || blocked.value || merge.isPending.value) return;
  const org = props.org;
  for (const source of sources.value) {
    if (disposed || !open.value || props.org !== org) return;
    const confirm = conflict.value?.id === source.id;
    conflict.value = undefined;
    error.value = undefined;
    try {
      const response = await merge.mutateAsync({
        id: source.id,
        body: { into, confirm_cross_team: confirm },
      });
      if (disposed || !open.value || props.org !== org) return;
      completed.value.push(source.id);
      notifiedTeams.value = [
        ...new Set([...notifiedTeams.value, ...(response.notified_teams ?? [])]),
      ];
      analytics.track("incident_merged");
    } catch (failure) {
      const teams = conflictTeams(failure);
      if (teams) conflict.value = { id: source.id, teams };
      else {
        const message = incidentRequestError(failure);
        error.value = message ? raw(message) : t("alerts.incidents.moves.error");
      }
      return;
    }
  }
  if (disposed || !open.value || props.org !== org) return;
  if (notifiedText.value) toast({ variant: "info", message: notifiedText.value });
  open.value = false;
  emit("merged", into);
}
</script>
