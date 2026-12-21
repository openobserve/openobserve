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

<!-- A case's or incident's response: its runs and entities, saved AutoResolves of its alerts, a new run. -->
<template>
  <section
    v-if="enabled && (!forbidden || record === 'case')"
    data-test="incident-autoresolve"
    :aria-labelledby="headingId"
    class="flex flex-col"
  >
    <div class="mb-2.5 flex flex-wrap items-center gap-2">
      <h3 :id="headingId" class="text-text-heading m-0 text-base font-bold">
        {{ t("autoresolve.incident.title") }}
      </h3>
      <span class="text-text-secondary text-xs" data-test="incident-autoresolve-note">{{
        noteText
      }}</span>
      <OTooltip
        v-if="incident.data.value && !composing"
        :content="lockedReason"
        :disabled="!live"
        side="left"
      >
        <span class="ms-auto inline-flex">
          <OButton
            variant="outline"
            size="sm"
            icon-left="add"
            :disabled="live"
            data-test="incident-autoresolve-new-run"
            @click="openComposer"
          >
            {{ t(recordKey(record, "newRun")) }}
          </OButton>
        </span>
      </OTooltip>
    </div>

    <p
      v-if="incident.isPending.value"
      role="status"
      data-test="incident-autoresolve-loading"
      class="text-text-secondary m-0 flex items-center gap-2 text-sm"
    >
      <OSpinner variant="dots" size="xs" />
      {{ t("autoresolve.incident.loading") }}
    </p>
    <OEmptyState
      v-else-if="forbidden"
      size="inline"
      icon="lock"
      :title="t('autoresolve.response.noAccess')"
      data-test="incident-autoresolve-no-access"
    />
    <OBanner
      v-else-if="incident.isError.value"
      data-test="incident-autoresolve-load-failed"
      variant="error-soft"
      icon="error"
      role="alert"
      inline-actions
    >
      <p class="text-banner-error-soft-text m-0 text-sm font-semibold">
        {{ t(recordKey(record, "loadFailed")) }}
      </p>
      <template #actions>
        <OButton
          data-test="incident-autoresolve-retry"
          variant="outline"
          size="sm"
          icon-left="refresh"
          @click="incident.refetch()"
        >
          {{ t("common.retry") }}
        </OButton>
      </template>
    </OBanner>

    <div v-else class="flex flex-col gap-3">
      <OInlineNotice
        v-if="startError && !composing"
        variant="error"
        wrap
        :text="startError"
        data-test="incident-autoresolve-error"
      />

      <AutoResolveStandingBanner
        v-for="group in standing"
        :key="group.id"
        :org-id="orgId"
        :autoresolve-id="group.id"
        :grants="group.grants"
      />

      <section
        v-for="group in linkedCases"
        :key="group.incident_id"
        class="flex min-w-0 flex-col gap-1.5"
        data-test="incident-autoresolve-linked-case"
      >
        <h4 class="text-text-secondary m-0 text-xs font-semibold tracking-wide uppercase">
          <i18n-t keypath="autoresolve.response.linkedCase" tag="span" scope="global">
            <template #case>
              <RouterLink
                :to="caseLink(group.incident_id)"
                class="text-text-link hover:underline"
                >{{ group.title || t("alerts.incidents.rcaRun.fromCase.theCase") }}</RouterLink
              >
            </template>
          </i18n-t>
        </h4>
        <AutoResolveResponseBody
          v-if="group.runs.length || group.entities.length"
          :org-id="orgId"
          :runs="group.runs"
          :entities="group.entities"
        />
        <p
          v-else
          class="text-text-secondary m-0 text-sm"
          data-test="incident-autoresolve-linked-empty"
        >
          {{ t("autoresolve.response.linkedEmpty") }}
        </p>
      </section>

      <section v-if="runs.length || responseEntities.length" class="flex min-w-0 flex-col gap-1.5">
        <h4
          v-if="linkedCases.length"
          class="text-text-secondary m-0 text-xs font-semibold tracking-wide uppercase"
        >
          {{ t("autoresolve.response.thisIncident") }}
        </h4>
        <AutoResolveResponseBody
          :org-id="orgId"
          :runs="runs"
          :entities="responseEntities"
          :entity-count="entityCount"
        />
      </section>

      <div
        v-if="run && !runs.length"
        data-test="incident-autoresolve-run"
        class="rounded-default border-border-default bg-surface-base flex items-start gap-3 border px-3 py-2.5"
      >
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-2">
            <OTag type="autoresolveRunState" :value="run.state" size="sm" />
            <span class="text-text-heading text-sm font-semibold wrap-anywhere">
              {{ run.name || run.goal }}
            </span>
          </div>
          <p v-if="run.name" class="text-text-secondary text-compact m-0 wrap-anywhere">
            {{ run.goal }}
          </p>
          <p class="text-text-secondary m-0 text-xs">{{ run.trigger.label }}</p>
          <p v-if="live" class="text-text-body m-0 text-xs" data-test="incident-autoresolve-live">
            {{ t("autoresolve.incident.liveRun") }}
          </p>
        </div>
        <OButton
          variant="ghost-primary"
          size="sm"
          icon-right="arrow-forward"
          class="shrink-0"
          data-test="incident-autoresolve-open-run"
          @click="openRun(run.run_id)"
        >
          {{ t("autoresolve.incident.openRun") }}
        </OButton>
      </div>

      <div v-if="related.length" class="flex flex-col gap-1.5">
        <h4 :id="relatedId" class="text-text-secondary m-0 text-xs font-semibold">
          {{ t(recordKey(record, "related")) }}
        </h4>
        <ol
          :aria-labelledby="relatedId"
          class="rounded-default border-border-default bg-surface-base divide-border-default m-0 list-none divide-y border p-0"
        >
          <li
            v-for="item in related"
            :key="item.id"
            data-test="incident-autoresolve-related"
            class="flex items-start gap-3 px-3 py-2.5"
          >
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <div class="flex flex-wrap items-baseline gap-x-2">
                <span class="text-text-heading text-sm font-semibold wrap-anywhere">
                  {{ item.name }}
                </span>
                <span
                  class="text-text-secondary text-xs"
                  data-test="incident-autoresolve-related-kind"
                >
                  {{ kindLabel(item) }}
                </span>
              </div>
              <p class="text-text-secondary text-compact m-0 wrap-anywhere">{{ item.goal }}</p>
              <p v-if="item.connections.length" class="text-text-secondary m-0 text-xs">
                {{ connectionsSentence(item.connections, t) }}
              </p>
            </div>
            <OTooltip
              v-if="linkedAlertState(item) !== 'hidden'"
              :content="lockedReason"
              :disabled="!live"
              side="left"
            >
              <span class="inline-flex shrink-0">
                <OButton
                  variant="outline"
                  size="sm"
                  icon-left="play-arrow"
                  :disabled="live || (runSaved.isPending.value && runningId !== item.id)"
                  :loading="runningId === item.id"
                  :data-test="`incident-autoresolve-run-${item.id}`"
                  @click="runRelated(item.id)"
                >
                  {{ t("autoresolve.incident.run") }}
                </OButton>
              </span>
            </OTooltip>
          </li>
        </ol>
      </div>

      <div
        v-if="empty && record === 'case'"
        class="rounded-surface border-border-default flex flex-col gap-3 border border-dashed p-4"
        data-test="incident-autoresolve-empty"
      >
        <div class="flex items-start gap-3">
          <OIcon name="auto-fix-high" size="md" class="text-text-secondary shrink-0" />
          <div class="flex flex-col gap-0.5">
            <p class="text-text-heading m-0 text-sm font-semibold">
              {{ t("autoresolve.response.case.emptyTitle") }}
            </p>
            <p class="text-text-secondary m-0 text-xs">
              {{ t("autoresolve.response.case.empty") }}
            </p>
          </div>
        </div>
        <ul
          v-if="detections.length"
          class="rounded-surface border-border-default divide-border-subtle m-0 flex list-none flex-col divide-y border p-0"
        >
          <li
            v-for="d in shownDetections"
            :key="d.id"
            class="flex items-center gap-3 px-3 py-2"
            data-test="incident-autoresolve-detection"
          >
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm">{{ d.name }}</span>
            <OButton
              variant="outline"
              size="sm"
              icon-left="add"
              :data-test="`incident-autoresolve-attach-${d.id}`"
              @click="attaching = d"
            >
              {{ t("autoresolve.response.attach") }}
            </OButton>
          </li>
          <li
            v-if="detections.length > shownDetections.length"
            class="text-text-secondary px-3 py-2 text-xs"
          >
            {{
              t(
                "autoresolve.response.moreDetections",
                { n: detections.length - shownDetections.length },
                detections.length - shownDetections.length,
              )
            }}
          </li>
        </ul>
      </div>
      <p
        v-else-if="empty"
        data-test="incident-autoresolve-empty"
        class="text-text-secondary text-compact m-0"
      >
        {{ t("autoresolve.incident.empty") }}
      </p>

      <div
        v-if="composing"
        ref="composer"
        class="flex flex-col gap-2"
        data-test="incident-autoresolve-composer"
      >
        <OInlineNotice
          v-if="mcps.isError.value"
          variant="error"
          wrap
          :text="t('emptyState.loadError.description')"
        />
        <AutoResolveGoalBox
          v-else
          v-model="goal"
          v-model:connection-ids="connectionIds"
          :connections="connections"
          :max-connections="maxConnections"
          :starting="startRun.isPending.value"
          :loading="summary.isPending.value || mcps.isPending.value"
          :error="startError"
          :can-add-mcps="mcps.data.value?.canCreate === true"
          cancellable
          @start="onStart"
          @edit="startError = null"
          @cancel="composing = false"
        />
        <p
          v-if="connections.length"
          class="text-text-secondary m-0 text-xs"
          data-test="incident-autoresolve-analysis"
        >
          {{
            incident.data.value?.prior_analysis
              ? t("autoresolve.incident.fromAnalysis")
              : t("autoresolve.incident.noAnalysis")
          }}
        </p>
      </div>
    </div>
    <AlertAutoResolveDrawer
      v-if="attaching"
      :open="!!attaching"
      :alert="attaching"
      @update:open="(open) => !open && onAttached()"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { RouterLink, useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import AutoResolveGoalBox from "@/components/autoresolve/AutoResolveGoalBox.vue";
import AutoResolveResponseBody from "@/components/autoresolve/AutoResolveResponseBody.vue";
import AutoResolveStandingBanner from "@/components/autoresolve/AutoResolveStandingBanner.vue";
import AlertAutoResolveDrawer from "@/components/alerts/AlertAutoResolveDrawer.vue";
import { useAutoResolveEnabled } from "@/composables/useAutoResolveAccess";
import {
  autoresolveErrorMessage,
  autoresolveErrorStatus,
  DEFAULT_MAX_CONNECTIONS,
  isForbidden,
  type AutoResolveIncidentRelated,
  type AutoResolveStandingGrant,
} from "@/services/autoresolve";
import {
  autoresolveIncidentQuery,
  autoresolveSummaryQuery,
  runAutoResolveSavedMutation,
  startAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import { mcpToolsetsQuery } from "@/services/ai_toolsets.queries";
import productAnalytics from "@/services/product_analytics";
import { linkedAlertState } from "@/utils/autoresolve/alertAutoResolve";
import { connectionsSentence } from "@/utils/autoresolve/autoresolveText";
import { recordKey, type ResponseRecord } from "@/utils/autoresolve/responseText";

/** Detections listed in a case's empty state, each with its own Attach. */
const SHOWN_DETECTIONS = 3;

const props = withDefaults(
  defineProps<{
    orgId: string;
    incidentId: string;
    /** What the panel sits on; a case also says why it is refused instead of hiding. */
    record?: ResponseRecord;
    /** How many entities the case holds; the ones in no response are counted. */
    entityCount?: number | null;
    /** The case's detections, offered in its empty state. */
    detections?: readonly { id: string; name: string }[];
    /** The page asks to open the new-run box; it stays asked until `composed`. */
    compose?: boolean;
  }>(),
  { record: "incident", entityCount: null, detections: () => [], compose: false },
);
const emit = defineEmits<{ composed: [] }>();

const { t } = useI18nTyped();
const router = useRouter();
const headingId = useId();
const relatedId = useId();

const enabled = useAutoResolveEnabled();

const incident = useQuery(() =>
  Object.assign(autoresolveIncidentQuery(props.orgId, props.incidentId), {
    enabled: enabled.value && !!props.orgId && !!props.incidentId,
  }),
);
// Someone who may not use AutoResolve sees no section at all.
const forbidden = computed(() => isForbidden(incident.error.value));
const run = computed(() => incident.data.value?.run ?? null);
const related = computed(() => incident.data.value?.related ?? []);
const runs = computed(() => incident.data.value?.runs ?? []);
const responseEntities = computed(() => incident.data.value?.entities ?? []);
const linkedCases = computed(() => incident.data.value?.linked_cases ?? []);
// An incident a case's escalation opened shows that case's response; its new runs file there.
// The Analysis tab's banner names the case, so the panel only says it is shared.
const home = computed(() => incident.data.value?.home_incident_id ?? null);
const noteText = computed(() => {
  if (home.value) return t("autoresolve.response.sharedNote");
  const linked = linkedCases.value.length;
  return linked ? t("autoresolve.response.linkedNote", linked) : t(recordKey(props.record, "note"));
});
const standing = computed(() => {
  const groups = new Map<string, AutoResolveStandingGrant[]>();
  for (const grant of incident.data.value?.standing ?? []) {
    groups.set(grant.autoresolve_id, [...(groups.get(grant.autoresolve_id) ?? []), grant]);
  }
  return [...groups].map(([id, grants]) => ({ id, grants }));
});
const live = computed(() => run.value?.live === true || runs.value.some((r) => r.live));
const lockedReason = computed(() => {
  const current = runs.value.find((r) => r.live) ?? (run.value?.live ? run.value : null);
  return current
    ? t(recordKey(props.record, "runLocked"), { run: raw(current.name || current.goal) })
    : undefined;
});
const empty = computed(
  () =>
    !run.value &&
    !runs.value.length &&
    !responseEntities.value.length &&
    !linkedCases.value.length &&
    !related.value.length &&
    !composing.value,
);
const shownDetections = computed(() => props.detections.slice(0, SHOWN_DETECTIONS));
const attaching = ref<{ id: string; name: string } | null>(null);
const onAttached = () => {
  attaching.value = null;
  void incident.refetch();
};
const caseLink = (id: string) => ({
  name: "securityCases",
  query: { org_identifier: props.orgId, case: id, tab: "response" },
});

const kindLabel = (item: AutoResolveIncidentRelated): I18nText => {
  const hidden = linkedAlertState(item) === "hidden";
  const alert = raw(item.alert_name ?? item.alert_id);
  if (item.trigger_kind === "incident") {
    return hidden
      ? t("autoresolve.incident.suggestedForHidden")
      : t("autoresolve.incident.suggestedFor", { alert });
  }
  if (item.trigger_kind === "alert") {
    return hidden
      ? t("autoresolve.incident.startsOnHidden")
      : t("autoresolve.incident.startsOn", { alert });
  }
  return t("autoresolve.saved.kind.person");
};

const openRun = (id: string) =>
  void router.push({
    name: "autoresolveRun",
    params: { id },
    query: { org_identifier: props.orgId },
  });

// The new-run box reads the MCPs only once it opens.
const composing = ref(false);
const goal = ref("");
const connectionIds = ref<string[]>([]);
const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(props.orgId), { enabled: composing.value }),
);
const mcps = useQuery(() =>
  Object.assign(mcpToolsetsQuery(props.orgId), { enabled: composing.value }),
);
const connections = computed(() => mcps.data.value?.mcps ?? []);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);
const startRun = useMutation(() => startAutoResolveRunMutation(props.orgId));

const startError = ref<I18nText | null>(null);
const started =
  (source: string) =>
  ({ run_id }: { run_id: string }) => {
    productAnalytics.track("autoresolve_run_started", { source });
    openRun(run_id);
  };
// A 409 names the incident's live run: say it and read the incident again so the page shows it.
const refused = (error: unknown) => {
  startError.value = raw(autoresolveErrorMessage(error)) || t("autoresolve.home.startFailed");
  const status = autoresolveErrorStatus(error);
  if (status === 409) {
    composing.value = false;
    void incident.refetch();
  } else if (status === 400 && composing.value) {
    // A refused choice may name a connection removed since the list was read.
    void mcps.refetch();
  }
};

const runSaved = useMutation(() =>
  runAutoResolveSavedMutation(props.orgId, { incident_id: props.incidentId }),
);
const runningId = computed(() => (runSaved.isPending.value ? runSaved.variables.value : null));
const runRelated = (id: string) => {
  startError.value = null;
  runSaved.mutate(id, { onSuccess: started("incident_saved"), onError: refused });
};

const openComposer = () => {
  // A draft the person wrote survives a cancel; otherwise start from the RCA's probable cause.
  goal.value ||= incident.data.value?.suggested_goal ?? "";
  startError.value = null;
  composing.value = true;
};

// A request can come before the incident is read, so it waits for the read; a live run refuses it.
// It is read on mount too: the section remounts when the analysis arrives after the request.
const composer = ref<HTMLElement | null>(null);
watch(
  [() => props.compose, () => incident.data.value],
  async ([asked, data]) => {
    if (!asked || !data) return;
    emit("composed");
    if (live.value) return;
    openComposer();
    await nextTick();
    // To the top: the box grows once its MCPs load, and it must stay in view down to Start.
    composer.value?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  },
  { immediate: true },
);

const onStart = (v: { goal: string; connectionIds: string[] }) => {
  startError.value = null;
  startRun.mutate(
    { goal: v.goal, connection_ids: v.connectionIds, incident_id: props.incidentId },
    { onSuccess: started("incident"), onError: refused },
  );
};
</script>
