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

<!-- The alerts' runbooks, then what the AI suggests; nothing here runs by itself. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.nextSteps.title')"
    data-test="incident-next-steps"
  >
    <div class="flex flex-col gap-3">
      <IncidentRunbooks :org-id="orgId" :alerts="incident.alerts ?? []" />
      <OSkeleton v-if="state === 'loading'" class="h-9 w-full" data-test="incident-steps-loading" />
      <OverviewRetry
        v-else-if="state === 'failed'"
        :text="t('alerts.incidents.v8.overview.nextSteps.failed')"
        @retry="retry"
      />
      <template v-else-if="actions.length">
        <h3 class="text-text-secondary text-xs">
          {{ t("alerts.incidents.v8.overview.nextSteps.suggested") }} ·
          {{ t("alerts.incidents.rcaSummary.proposedActionsNote") }}
        </h3>
        <ol
          class="rounded-default border-border-default divide-border-default divide-y border"
          data-test="incident-steps-actions"
        >
          <RcaFoldRow
            v-for="(action, index) in actions"
            :key="index"
            :open="opened.has(index)"
            data-test="incident-step"
            @update:open="toggle(index)"
          >
            <template #lead>
              <span
                class="bg-accent text-text-inverse text-2xs flex size-5 shrink-0 items-center justify-center rounded-full font-semibold tabular-nums"
                aria-hidden="true"
                >{{ index + 1 }}</span
              >
            </template>
            {{ action.title }}
            <template v-if="action.kind !== 'other'" #meta>
              <span class="text-text-secondary shrink-0 text-xs">{{
                rcaActionKindLabel(action.kind)
              }}</span>
            </template>
            <template #body>
              <p class="text-text-secondary text-sm wrap-anywhere" data-test="incident-step-detail">
                <RcaInlineText v-if="action.detail" :text="action.detail" />
                <template v-else>{{ t("alerts.incidents.rcaSummary.noImpact") }}</template>
              </p>
            </template>
          </RcaFoldRow>
        </ol>
      </template>
      <p v-else class="text-text-secondary text-sm" data-test="incident-steps-empty">
        {{ emptyText }}
      </p>
    </div>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import RcaFoldRow from "@/components/alerts/rca/RcaFoldRow.vue";
import RcaInlineText from "@/components/alerts/rca/RcaInlineText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { rcaActionKindLabel } from "@/utils/incidents/rcaSummary";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import IncidentRunbooks from "./IncidentRunbooks.vue";
import OverviewCard from "./OverviewCard.vue";
import OverviewRetry from "./OverviewRetry.vue";

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  analysis: IncidentAnalysisState;
}>();

const { t } = useI18nTyped();

// The cause card shows the newest run, so its actions follow that run too, not the one picked to read.
const finished = computed(() => props.analysis.rca.summary?.state === "completed");
const verdict = computed(() => (finished.value ? props.analysis.rca.latestVerdict : null));
const actions = computed(() => verdict.value?.proposedActions ?? []);
const caseState = computed(() => props.analysis.fromCase?.state);

const state = computed(() => {
  if (caseState.value === "failed" || (finished.value && props.analysis.rca.latestReportFailed))
    return "failed";
  if (caseState.value === "loading" || (finished.value && props.analysis.rca.latestReportLoading))
    return "loading";
  return "ready";
});
const retry = () =>
  caseState.value === "failed"
    ? props.analysis.retrySource()
    : props.analysis.rca.retryLatestReport();

const emptyText = computed(() => {
  if (finished.value) return t("alerts.incidents.v8.overview.nextSteps.none");
  return props.analysis.rca.summary
    ? t("alerts.incidents.v8.overview.nextSteps.later")
    : t("alerts.incidents.v8.overview.nextSteps.nothingYet");
});

const opened = ref(new Set<number>());
const toggle = (index: number) => {
  const next = new Set(opened.value);
  if (!next.delete(index)) next.add(index);
  opened.value = next;
};
// Another run's actions are other actions, so none of them starts open.
watch(verdict, () => (opened.value = new Set()));
</script>
