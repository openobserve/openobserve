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
        :respond-layout="applied"
        :pending-count="pendingCount"
        :pending-identity="pendingIdentity"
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
        @show-all="expandAll"
        @show-findings="showFindings"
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
      ref="main"
      role="tabpanel"
      aria-labelledby="incident-respond-tab"
      data-test="incident-respond-grid"
      :data-show-all="showAll || undefined"
      class="grid h-full min-h-full grid-cols-[minmax(0,1fr)_27.5rem_18.25rem] max-[68.75rem]:grid-cols-[minmax(0,1fr)_22.5rem] max-[47.5rem]:grid-cols-1"
    >
      <section
        :aria-label="t('alerts.incidents.v2.workingEvidence')"
        data-test="incident-working-evidence"
        class="flex min-w-0 flex-col gap-2 px-4 py-3 max-sm:px-3"
      >
        <template v-if="applied">
          <IncidentRespondPanel
            v-for="panel in RESPOND_AREAS.evidence"
            :key="panel"
            :panel="panel"
            :layout="applied.panels[panel]"
            :timezone="timezone"
            @toggle="togglePanel(panel)"
          />
        </template>
      </section>
      <section
        id="incident-next-action"
        ref="nextAction"
        tabindex="-1"
        :aria-label="t('alerts.incidents.v2.nextActionRecovery')"
        data-test="incident-next-action-recovery"
        class="border-border-subtle flex min-w-0 flex-col gap-2 border-s px-3 py-3 max-[47.5rem]:border-s-0"
      >
        <template v-if="applied">
          <IncidentRespondPanel
            v-for="panel in RESPOND_AREAS.action"
            :key="panel"
            :panel="panel"
            :layout="applied.panels[panel]"
            :timezone="timezone"
            @toggle="togglePanel(panel)"
          />
        </template>
      </section>
      <aside
        :aria-label="t('alerts.incidents.v2.recordRail')"
        data-test="incident-record-rail"
        class="border-border-default bg-surface-subtle dark:bg-surface-base min-w-0 border-s pt-3 max-[68.75rem]:col-span-2 max-[68.75rem]:border-s-0 max-[68.75rem]:border-t max-[47.5rem]:col-span-1"
      >
        <template v-if="applied">
          <IncidentRespondPanel
            v-for="panel in recordPanels"
            :key="panel"
            :panel="panel"
            :layout="applied.panels[panel]"
            :timezone="timezone"
            :class="panel === 'alerts' && !isRespondLine(applied.panels.alerts.state) ? 'mx-3' : ''"
            @toggle="togglePanel(panel)"
          />
        </template>
      </aside>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { isCancelledError, useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { useMediaQuery, useTimestamp } from "@vueuse/core";
import { useDeferredLayout } from "@/composables/incidents/useDeferredLayout";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident, IncidentBrief, IncidentEvent } from "@/services/incidents";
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
import {
  evaluate,
  isRespondLine,
  RESPOND_AREAS,
  respondArm,
  respondMessage,
} from "@/utils/incidents/respondRules";
import type { RespondInput, RespondPanel } from "@/utils/incidents/respondRules.types";
import IncidentPageHeader from "./IncidentPageHeader.vue";
import IncidentRespondPanel from "./IncidentRespondPanel.vue";
import {
  incidentLayoutKey,
  readIncidentLayout,
  saveIncidentLayout,
  type IncidentLayout,
} from "./incidentLayout";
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
const main = ref<HTMLElement | null>(null);
const phone = useMediaQuery("(max-width: 47.5rem)");
const openedAt = now.value * 1_000;
const arm = respondArm();
const recordPanels = RESPOND_AREAS.record.filter((panel) => panel !== "similar");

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
const visitLayout = ref<IncidentLayout>();
const showAll = computed(() => visitLayout.value !== undefined);
const changedWasLine = ref<boolean>();
const initialChanges = shallowRef<Set<string>>();

function changeKey(row: NonNullable<IncidentBrief["changes"]>[number]) {
  return JSON.stringify([
    row.at_us,
    row.service,
    row.env,
    row.region,
    row.kind,
    row.from_ref,
    row.ref,
  ]);
}
const viewer = computed<RespondInput["viewer"]>(() => {
  const email: string | undefined = store.state.userInfo?.email;
  let role: RespondInput["viewer"]["role"] = "other";
  if (email && email === (brief.data.value?.owner?.lead ?? incident.value?.assigned_to)) {
    role = "lead";
  } else if (
    email &&
    (email === incident.value?.acknowledged_by ||
      responses.data.value?.some((record) => record.acked_by === email))
  ) {
    role = "owner";
  } else if (email && brief.data.value?.responders?.some((record) => record.responder === email)) {
    role = "on_call";
  }
  return {
    id: email,
    role,
    width: phone.value ? "phone" : "desktop",
    changedWasLine: changedWasLine.value,
  };
});

const changeCoverage = computed(() => {
  const coverage = brief.data.value?.change_coverage;
  if (!coverage) return;
  if (coverage.unreadable_streams?.length) {
    return { complete: false, missing: respondMessage("why.sourcesUnreadable") };
  }
  if (coverage.truncated)
    return { complete: false, missing: respondMessage("why.changesTruncated") };
  if (!coverage.detected_deploys) {
    const service =
      incident.value?.group_values_display?.service ?? incident.value?.group_values?.service;
    return {
      complete: false,
      missing: service
        ? respondMessage("why.deploysMissingFor", { params: { service } })
        : respondMessage("why.deploysMissing"),
    };
  }
  if (!coverage.change_events)
    return { complete: false, missing: respondMessage("why.eventsMissing") };
  const complete = !coverage.unavailable_sources?.length;
  return { complete, missing: complete ? undefined : respondMessage("why.coverageMissing") };
});

const target = computed(() => {
  const detail = incident.value;
  if (!detail) return;
  const facts = brief.data.value;
  const availability = facts?.impact?.availability;
  const changes = facts?.changes?.map((row) => ({
    atUs: row.at_us,
    onsetRelation: row.onset_relation,
    kind: row.kind,
    service: row.service,
    env: row.env,
    region: row.region,
    ref: row.ref,
    fromRef: row.from_ref,
  }));
  const appliedEvent = events.data.value?.find(
    (event) =>
      detail.fix_attempt_id &&
      event.type === "FixApplied" &&
      event.data?.attempt_id === detail.fix_attempt_id,
  );
  const summary = appliedEvent?.data?.summary;
  const option = appliedEvent?.data?.option_key;
  const deploy = typeof option === "string" ? /^deploy:([^:]+):(.+)$/.exec(option) : null;
  const off = detail.rca ? undefined : detail.rca_off_reason;
  const analysisOff =
    off === "quota_exceeded" || off === "rca_disabled" || off === "ai_unavailable"
      ? off
      : undefined;
  const layoutResult = evaluate(
    {
      incident: {
        phase: detail.phase === "merged_away" ? "resolved" : detail.phase,
        createdAt: detail.created_at,
        startedFrom:
          declared.value || facts?.declared_no_alert
            ? "declared"
            : detail.alert_count > 0
              ? "alert"
              : undefined,
        fixApplied: detail.fix_attempt_id,
        notRecoveringAt: detail.not_recovering_at,
        mitigatedAt: detail.mitigated_at,
        impactDataMissing: availability === "no_data" || availability === "error",
        lead: facts?.owner?.lead ?? detail.assigned_to,
        commsOwner: facts?.owner?.comms,
        downtimeId: detail.muted_by_downtime_id ?? undefined,
        analysisOff,
      },
      brief: {
        changes,
        onsetAt: facts?.onset?.at,
        changeCoverage: changeCoverage.value,
        changesSinceOpen: facts?.changes?.filter((row) =>
          initialChanges.value ? !initialChanges.value.has(changeKey(row)) : row.at_us > openedAt,
        ).length,
        declaredNoAlert: facts?.declared_no_alert,
      },
      timeline: {
        appliedBy: detail.fix_applied_by,
        appliedAt: detail.fix_applied_at ?? appliedEvent?.timestamp,
        appliedTarget: deploy?.[1],
        appliedRef: deploy?.[2],
        appliedSummary: typeof summary === "string" ? summary : undefined,
      },
      viewer: viewer.value,
      overrides: visitLayout.value ?? layout.value,
      stale: staleAge.value !== undefined,
      now: openedAt,
    },
    { arm },
  );
  layoutResult.panels.alerts.summary ??=
    detail.alert_count > 0
      ? respondMessage("summary.alertCount", { plural: detail.alert_count })
      : respondMessage("summary.noAlerts");
  return layoutResult;
});
const initialDataReady = computed(() => Boolean(incident.value && brief.data.value));
const { applied, pendingCount, pendingIdentity, show } = useDeferredLayout(target, main, {
  initialDataReady,
});
watch(
  () => brief.data.value?.changes,
  (rows, previous) => {
    if (!rows) return;
    if (!initialChanges.value) {
      initialChanges.value = new Set(rows.filter((row) => row.at_us <= openedAt).map(changeKey));
    }
    if (previous && applied.value) {
      changedWasLine.value = isRespondLine(applied.value.panels.changed.state);
    }
  },
  { flush: "sync", immediate: true },
);
const visiblePanels = [...RESPOND_AREAS.evidence, ...RESPOND_AREAS.action, ...recordPanels];
watch(layoutKey, (key) => {
  visitLayout.value = undefined;
  layout.value = readIncidentLayout(key);
  show(visiblePanels);
});

function showFindings(keyboard: boolean) {
  const affected = show();
  if (!keyboard) return;
  void nextTick(() => {
    for (const panel of affected) {
      const target = main.value?.querySelector<HTMLElement>(
        `[data-respond-panel="${panel}"] :is([data-respond-toggle], h2)`,
      );
      if (!target) continue;
      target.focus({ preventScroll: true });
      break;
    }
  });
}

function togglePanel(panel: RespondPanel) {
  const current = applied.value?.panels[panel];
  if (!current) return;
  const choice = isRespondLine(current.state) ? "expanded" : "line";
  if (visitLayout.value) visitLayout.value = { ...visitLayout.value, [panel]: choice };
  layout.value = { ...layout.value, [panel]: choice };
  saveIncidentLayout(layoutKey.value, layout.value);
  show([panel]);
}

function expandAll() {
  visitLayout.value = Object.fromEntries(visiblePanels.map((panel) => [panel, "expanded"]));
  show(visiblePanels);
}

function resetView() {
  visitLayout.value = undefined;
  layout.value = {};
  saveIncidentLayout(layoutKey.value, layout.value);
  show(visiblePanels);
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
