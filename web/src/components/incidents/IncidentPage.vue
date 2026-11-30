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
  <OPageLayout bleed scroll data-test="incident-v2-page">
    <template #header>
      <a
        href="#incident-next-action"
        class="sr-only focus:not-sr-only focus:absolute focus:z-10"
        @click.prevent="nextAction?.focus()"
      >
        {{ t("alerts.incidents.v2.skipToNextAction") }}
      </a>
      <IncidentPageHeader
        :incident="incident"
        :now="now"
        :timezone="timezone"
        :back="back"
        :updated-at="eventsPoll.updatedAt.value"
        :stale-age="staleAge"
        :on-call="onCall"
        :declared-at="declared?.timestamp"
        :declared-by="declaredBy"
        :declared-source="declaredSource"
        :saving="update.isPending.value"
        :can-reset="showAll || Object.keys(layout).length > 0"
        @rename="rename"
        @change-severity="changeSeverity"
        @retry="retry"
        @respond="respond"
        @show-all="showAll = true"
        @reset-view="resetView"
      />
    </template>

    <div v-if="detail.isError.value && !incident" class="flex items-center gap-2 p-4">
      <span>{{ t("alerts.incidents.v2.loadFailed") }}</span>
      <OButton variant="outline" size="sm" @click="retry">
        {{ t("alerts.incidents.v2.retry") }}
      </OButton>
    </div>
    <div
      id="incident-respond"
      role="tabpanel"
      aria-labelledby="incident-respond-tab"
      data-test="incident-respond-grid"
      :data-show-all="showAll || undefined"
      class="grid h-full min-h-full grid-cols-[minmax(0,1fr)_27.5rem_18.25rem] max-[68.75rem]:grid-cols-[minmax(0,1fr)_22.5rem] max-[47.5rem]:grid-cols-1"
    >
      <section
        :aria-label="t('alerts.incidents.v2.workingEvidence')"
        data-test="incident-working-evidence"
        class="min-w-0"
      />
      <section
        id="incident-next-action"
        ref="nextAction"
        tabindex="-1"
        :aria-label="t('alerts.incidents.v2.nextActionRecovery')"
        data-test="incident-next-action-recovery"
        class="border-border-subtle min-w-0 border-s max-[47.5rem]:border-s-0"
      />
      <aside
        :aria-label="t('alerts.incidents.v2.recordRail')"
        data-test="incident-record-rail"
        class="border-border-default bg-surface-subtle min-w-0 border-s max-[68.75rem]:col-span-2 max-[68.75rem]:border-s-0 max-[68.75rem]:border-t max-[47.5rem]:col-span-1"
      />
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { isCancelledError, useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { useTimestamp } from "@vueuse/core";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident, IncidentEvent } from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import {
  incidentBriefQuery,
  incidentContextsQuery,
  INCIDENT_EVENTS_POLL_MS,
  incidentEventsQuery,
  incidentQuery,
  incidentRecoveryChecksQuery,
  updateIncidentMutation,
} from "@/services/incidents.queries";
import { responsesForIncidentQuery } from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import IncidentPageHeader from "./IncidentPageHeader.vue";
import { incidentLayoutKey, readIncidentLayout, saveIncidentLayout } from "./incidentLayout";
import { incidentListLocation, parseIncidentUrl, setIncidentView } from "./incidentPageState";
import {
  BRIEF_POLL_MS,
  formatIncidentStaleness,
  RECOVERY_CHECKS_POLL_MS,
  useIncidentPoll,
} from "./useIncidentPoll";

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const store = useStore();
const queryClient = useQueryClient();
const org = useOrgId();
const id = computed(() => String(route.params.id ?? ""));
const ready = computed(() => Boolean(org.value && id.value));
const timezone = computed(() => incidentZone(store.state.timezone));
const state = computed(() => parseIncidentUrl(route.query));
const back = computed(() => incidentListLocation(route.query, org.value));
const now = useTimestamp({ interval: 1_000 });
const nextAction = ref<HTMLElement | null>(null);

const detail = useQuery(() => ({
  ...incidentQuery(org.value, id.value),
  enabled: ready.value,
}));
const incident = detail.data;
const events = useQuery(() => ({
  ...incidentEventsQuery(org.value, id.value, true),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const brief = useQuery(() => ({
  ...incidentBriefQuery(org.value, id.value),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const recovery = useQuery(() => ({
  ...incidentRecoveryChecksQuery(org.value, id.value),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const responses = useQuery(() => ({
  ...responsesForIncidentQuery(org.value, id.value),
  enabled: ready.value && store.state.zoConfig?.oncall_enabled === true,
}));

const pollOptions = { cancelRefetch: false, throwOnError: true };
const cancelRead = (queryKey: readonly unknown[]) =>
  queryClient.cancelQueries({ queryKey, exact: true });
let synchronizedEvents: IncidentEvent[] | undefined;
const eventsPoll = useIncidentPoll(
  INCIDENT_EVENTS_POLL_MS,
  async (reason) => {
    let nextEvents: IncidentEvent[] | undefined;
    try {
      nextEvents = (await events.refetch(pollOptions)).data;
    } catch (error) {
      if (!isCancelledError(error) && (reason === "retry" || detail.isError.value)) {
        await detail.refetch(pollOptions);
      }
      throw error;
    }
    const changed = nextEvents !== synchronizedEvents;
    if (!changed && !detail.isError.value && reason !== "retry") return;
    // A 304 must keep retrying detail until the header reflects these events.
    await detail.refetch(pollOptions);
    const refreshOnCall = changed && synchronizedEvents !== undefined;
    synchronizedEvents = nextEvents;
    if (refreshOnCall && store.state.zoConfig?.oncall_enabled === true) {
      void responses.refetch({ cancelRefetch: false });
    }
  },
  {
    enabled: ready.value,
    cancel: () =>
      Promise.all([
        cancelRead(incidentKeys.events(org.value, id.value, true)),
        cancelRead(incidentKeys.detail(org.value, id.value)),
      ]),
  },
);
const briefPoll = useIncidentPoll(BRIEF_POLL_MS, () => brief.refetch(pollOptions), {
  enabled: ready.value,
  cancel: () => cancelRead(incidentKeys.brief(org.value, id.value)),
});
const recoveryPoll = useIncidentPoll(RECOVERY_CHECKS_POLL_MS, () => recovery.refetch(pollOptions), {
  enabled: false,
});
const staleAge = computed(() => {
  const stale = [eventsPoll, briefPoll, recoveryPoll]
    .map((poll) => poll.staleSince.value)
    .filter((value): value is number => value !== undefined);
  if (!stale.length) return;
  const age = Math.max(now.value, Date.now()) - Math.min(...stale);
  return formatIncidentStaleness(age, t);
});

const retry = () => {
  void eventsPoll.refresh();
  void briefPoll.refresh();
  void recoveryPoll.refresh();
};
const respond = () => {
  if (state.value.view !== "respond") void setIncidentView(router, "respond");
};

const declared = computed(() => events.data.value?.find((event) => event.type === "Declared"));
const { nameOf } = useOrgUserNames(() => !!declared.value);
const contexts = useQuery(() => ({
  ...incidentContextsQuery(org.value, id.value),
  enabled: ready.value && !!declared.value,
}));
const declaredBy = computed(() => {
  const actor = declared.value?.data?.declared_by;
  return typeof actor === "string" ? nameOf(actor) : undefined;
});
const sourceLabels: Record<"logs" | "panel" | "traces" | "metrics" | "page", I18nKey> = {
  logs: "menu.search",
  panel: "menu.dashboard",
  traces: "menu.traces",
  metrics: "menu.metrics",
  page: "alerts.incidents.v2.pageSource",
};
const declaredSource = computed(() => {
  const kind = contexts.data.value?.find((context) => context.role === "declared")?.kind;
  return kind ? t(sourceLabels[kind]) : undefined;
});
const onCall = computed(() => {
  const records = responses.data.value;
  const record = records?.find((item) => item.responder_role !== "impacted") ?? records?.[0];
  if (!record) return;
  return {
    name: "onCallResponseDetail",
    params: { responseId: record.id },
    query: { org_identifier: org.value },
  };
});

const layoutKey = computed(() =>
  incidentLayoutKey(org.value, store.state.userInfo?.email ?? "", id.value),
);
const layout = ref(readIncidentLayout(layoutKey.value));
const showAll = ref(false);
function resetView() {
  showAll.value = false;
  layout.value = {};
  saveIncidentLayout(layoutKey.value, layout.value);
}

const update = useMutation(() => updateIncidentMutation(org.value));
async function save(updates: { title?: string; severity?: Incident["severity"] }) {
  if (update.isPending.value) return;
  try {
    await update.mutateAsync({ id: id.value, updates });
  } catch {
    const failure = updates.title
      ? "alerts.incidents.titleUpdateFailed"
      : "alerts.incidents.severityUpdateFailed";
    toast({ variant: "error", message: t(failure) });
  }
}
const rename = (title: string) => {
  if (title && title !== incident.value?.title) void save({ title });
};
const changeSeverity = (severity: Incident["severity"]) => {
  if (severity !== incident.value?.severity) void save({ severity });
};

onMounted(() => analytics.track("incident_v2_opened"));
</script>
