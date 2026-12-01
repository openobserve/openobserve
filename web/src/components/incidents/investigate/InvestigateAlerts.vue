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
  <div ref="root" class="grid gap-2">
    <section
      v-if="editable && merges.length"
      class="border-border-default bg-surface-base rounded-surface grid gap-1 border p-2"
      :aria-label="t('alerts.incidents.moves.mergeHistory')"
    >
      <div
        v-for="{ link, incident: source } in merges"
        :key="link.id"
        class="border-border-default grid gap-1 border-b pb-2 last:border-0 last:pb-0"
      >
        <p
          v-if="link.merge_record"
          class="text-text-secondary text-xs"
          :title="respondTime(link.merge_record.at, 'UTC', 'd LLL yyyy HH:mm ZZZZ')"
        >
          <OIcon name="merge" size="xs" />
          {{
            t("alerts.incidents.moves.mergedAt", {
              time: respondTime(link.merge_record.at, timezone),
              actor: nameOf(link.merge_record.actor),
            })
          }}
        </p>
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <OTag
            v-if="link.merge_record?.source_severity"
            type="incidentPriority"
            :value="link.merge_record.source_severity"
          />
          <RouterLink
            :to="location(link.incident_id)"
            class="text-text-heading font-medium hover:underline"
          >
            {{ incidentDisplayId(source ?? { id: link.incident_id }) }}
            <span v-if="source?.title"> · {{ source.title }}</span>
          </RouterLink>
          <span v-if="link.merge_record?.inserted_rows.length" class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.list.movedFirings", {
                count: link.merge_record.inserted_rows.length,
              })
            }}
          </span>
          <span v-if="link.merge_record?.fix === 'moved'" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.list.fixMoved") }}
          </span>
          <span v-if="link.merge_record?.fix === 'cancelled'" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.list.fixCancelled") }}
          </span>
          <span
            v-if="link.merge_record?.notified_teams?.length"
            class="text-text-secondary text-xs"
          >
            {{
              t("alerts.incidents.moves.notifiedTeams", {
                teams: teamList.format(link.merge_record.notified_teams.map(teamName)),
              })
            }}
          </span>
          <OButton
            v-if="canUnmergeIncident(source, incident)"
            variant="outline"
            size="xs"
            icon-left="undo"
            class="ms-auto"
            :disabled="unmerging"
            :data-test="`incident-alerts-unmerge-${link.incident_id}`"
            @click="emit('unmerge', link.incident_id)"
          >
            {{ t("alerts.incidents.moves.unmerge") }}
          </OButton>
        </div>
      </div>
    </section>

    <div v-if="editable && splitFrom" class="text-text-secondary text-xs">
      {{ t("alerts.incidents.moves.splitFrom") }}
      <RouterLink :to="location(splitFrom.id)" class="text-text-link hover:underline">
        {{ incidentDisplayId(splitFrom) }}
      </RouterLink>
    </div>

    <IncidentAlertTriggersTable
      :key="editable ? 'membership' : 'triggers'"
      :triggers="incident.triggers"
      :is-dark-mode="dark"
      :format-time="(us) => respondTime(us, timezone)"
      :table-id="editable ? 'incident-investigate-membership' : 'incident-investigate-alerts'"
      :selection="editable ? selected : undefined"
      show-severity
      :service-names="serviceNames"
      :grouping-label="groupingLabel"
      :merge-sources="provenance"
      @update:selection="selection = $event"
    />

    <div v-if="editable && selected.length" class="flex flex-wrap items-center gap-2">
      <span class="text-text-secondary text-xs">
        {{
          t("alerts.incidents.moves.selectionCount", {
            selected: selected.length,
            total: allIds.length,
          })
        }}
      </span>
      <OPopover
        v-model:open="splitOpen"
        modal
        :aria-label="t('alerts.incidents.moves.splitTitle', selected.length)"
        content-class="w-96 max-w-[calc(100vw-2rem)] p-3"
      >
        <template #trigger>
          <OButton
            variant="outline"
            size="sm"
            :disabled="!canSplit || split.isPending.value"
            data-test="incident-split-trigger"
          >
            {{ t("alerts.incidents.moves.splitSubmit") }}
          </OButton>
        </template>
        <form class="grid gap-3" @submit.prevent="submit">
          <p class="text-compact font-semibold">
            {{ t("alerts.incidents.moves.splitTitle", selected.length) }}
          </p>
          <OInput
            v-model="title"
            :label="t('alerts.incidents.moves.incidentTitle')"
            :disabled="split.isPending.value"
            data-test="incident-split-title"
          />
          <p v-if="ownerTeam" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.moves.splitOwner", { team: ownerTeam }) }}
          </p>
          <p v-if="splitSeverity" class="text-text-secondary flex items-center gap-2 text-xs">
            {{ t("alerts.incidents.severity") }}
            <OTag type="incidentPriority" :value="splitSeverity" />
          </p>
          <p class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.moves.splitFromLink", { incident: incidentDisplayId(incident) })
            }}
          </p>
          <p v-if="error" role="alert" class="text-badge-error-soft-text text-sm">{{ error }}</p>
          <div class="flex flex-wrap justify-end gap-2">
            <OButton
              variant="outline"
              size="sm"
              :disabled="split.isPending.value"
              @click="splitOpen = false"
            >
              {{ t("common.cancel") }}
            </OButton>
            <OButton
              variant="primary"
              size="sm"
              type="submit"
              :disabled="!canSplit"
              :loading="split.isPending.value"
              data-test="incident-split-submit"
            >
              {{ t("alerts.incidents.moves.splitSubmit") }}
            </OButton>
          </div>
        </form>
      </OPopover>
      <span v-if="!canSplit" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.moves.keepAlert") }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, nextTick, ref, watch } from "vue";
import IncidentAlertTriggersTable from "@/components/alerts/IncidentAlertTriggersTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import {
  incidentRequestError,
  type IncidentAlert,
  type IncidentLink,
  type IncidentWithAlerts,
} from "@/services/incidents";
import { splitIncidentMutation } from "@/services/incidents.queries";
import analytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  canMoveIncident,
  canSplitAlertSelection,
  canUnmergeIncident,
  type MoveIncident,
} from "@/utils/incidents/incidentMoves";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { isNamedService } from "@/utils/incidents/incidentUnfold";
import { respondTime } from "@/utils/incidents/respondAdapter";

const props = defineProps<{
  org: string;
  incident: IncidentWithAlerts;
  dark: boolean;
  timezone: string;
  nameOf: (actor: string) => string;
  teamName?: (id: string) => string;
  merges: readonly { link: IncidentLink; incident?: MoveIncident }[];
  unmerging?: boolean;
  focusMove?: "split" | "unmerge";
  ownerTeam?: string;
  splitFrom?: Pick<MoveIncident, "id" | "number">;
}>();
const emit = defineEmits<{ unmerge: [source: string]; split: [id: string]; focused: [] }>();
const { t, locale } = useI18nTyped();
const teamList = computed(() => new Intl.ListFormat(locale.value));
const teamName = (id: string) => props.teamName?.(id) ?? id;
const root = ref<HTMLElement>();
const selection = ref<string[]>([]);
const title = ref("");
const error = ref<I18nText>();
const splitOpen = ref(false);
const split = useMutation(() => splitIncidentMutation(props.org));
const editable = computed(() => canMoveIncident(props.incident));
const allIds = computed(() => [
  ...new Set(props.incident.triggers.map(({ alert_id }) => alert_id)),
]);
const selected = computed(() => selection.value.filter((id) => allIds.value.includes(id)));
const splitSeverity = computed(() => {
  const ids = new Set(selected.value);
  return props.incident.triggers
    .flatMap((firing) => (ids.has(firing.alert_id) && firing.severity ? [firing.severity] : []))
    .sort()[0];
});
const canSplit = computed(
  () => editable.value && canSplitAlertSelection(selected.value, allIds.value),
);

const serviceNames = computed(
  () =>
    new Map(
      (props.incident.topology_context?.nodes ?? [])
        .filter((node) => isNamedService(node.service_name))
        .map((node) => [node.alert_id, node.display_name || node.service_name]),
    ),
);
const provenance = computed(() => {
  const byAlert = new Map<string, string[]>();
  for (const { link, incident } of props.merges) {
    const id = incidentDisplayId(incident ?? { id: link.incident_id });
    for (const alertId of new Set(link.merge_record?.inserted_rows.map((row) => row[1]))) {
      const sources = byAlert.get(alertId) ?? [];
      sources.push(id);
      byAlert.set(alertId, sources);
    }
  }
  return byAlert;
});
const firstFiring = computed(() =>
  props.incident.triggers.find((firing) => firing.alert_fired_at === props.incident.first_alert_at),
);

watch([() => props.org, () => props.incident.id], () => {
  selection.value = [];
  splitOpen.value = false;
});
watch(canSplit, (valid) => {
  if (!valid) splitOpen.value = false;
});
watch(splitOpen, (open) => {
  if (open) {
    title.value = "";
    error.value = undefined;
  }
});
watch(
  () => props.focusMove,
  async (move) => {
    if (!move) return;
    await nextTick();
    root.value
      ?.querySelector<HTMLElement>(
        move === "split"
          ? '[data-test="incident-alert-select"] [role="checkbox"]'
          : '[data-test^="incident-alerts-unmerge-"]',
      )
      ?.focus();
    emit("focused");
  },
  { immediate: true, flush: "post" },
);

function location(id: string) {
  return { name: "incidentDetail", params: { id }, query: { org_identifier: props.org } };
}

function groupingLabel(row: IncidentAlert) {
  return !props.incident.declared_from &&
    !provenance.value.has(row.alert_id) &&
    row.alert_id === firstFiring.value?.alert_id
    ? t("alerts.incidents.moves.openedIncident")
    : t(`alerts.incidents.list.grouping.${row.correlation_reason}`);
}

async function submit() {
  if (!canSplit.value || split.isPending.value) return;
  error.value = undefined;
  try {
    const response = await split.mutateAsync({
      id: props.incident.id,
      body: { alert_ids: selected.value, title: title.value.trim() || undefined },
    });
    splitOpen.value = false;
    selection.value = [];
    analytics.track("incident_split");
    emit("split", response.new_incident_id);
  } catch (failure) {
    const message = incidentRequestError(failure);
    error.value = message ? raw(message) : t("alerts.incidents.moves.error");
  }
}
</script>
