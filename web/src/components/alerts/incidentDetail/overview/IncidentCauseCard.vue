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

<!-- What the AI thinks happened, or why there is no answer yet, above the incident's four facts. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.cause.title')"
    :link="t('alerts.incidents.v8.overview.cause.openAnalysis')"
    data-test="incident-cause"
    @link="$emit('open-tab', 'incidentAnalysis')"
  >
    <template v-if="!pending && view" #title-extra>
      <RcaPill
        v-if="view.pill"
        :tone="view.pill.tone"
        :icon="view.pill.icon"
        :spinner="view.pill.spinner"
        data-test="incident-cause-pill"
        >{{ view.pill.label }}</RcaPill
      >
      <RcaConfidenceBand v-if="view.band" :band="view.band" compact />
    </template>

    <div class="flex flex-col gap-3">
      <OSkeleton
        v-if="pending === 'loading'"
        type="text"
        class="h-7 w-2/3"
        data-test="incident-cause-loading"
      />
      <OverviewRetry
        v-else-if="pending === 'failed'"
        :text="t('alerts.incidents.v8.overview.cause.caseFailed')"
        @retry="analysis.retrySource()"
      />
      <div v-else class="flex flex-col gap-2" aria-live="polite">
        <p
          v-if="view.answer"
          class="text-text-heading text-xl font-semibold [text-wrap:pretty] wrap-anywhere"
          data-test="incident-cause-answer"
        >
          <RcaInlineText :text="view.answer" />
        </p>
        <p v-else class="text-text-heading text-xl font-semibold" data-test="incident-cause-text">
          {{ view.text }}
        </p>
        <p
          v-if="view.detail"
          class="text-text-secondary text-sm wrap-anywhere"
          data-test="incident-cause-detail"
        >
          {{ view.detail }}
        </p>
        <div v-if="view.progress" class="flex items-center gap-2" data-test="incident-cause-stage">
          <OProgressBar
            :value="view.progress.value ?? 0"
            :indeterminate="view.progress.value === null"
            size="xs"
            class="max-w-80"
          />
          <span v-if="view.progress.label" class="text-text-secondary shrink-0 text-xs">{{
            view.progress.label
          }}</span>
        </div>
        <p
          v-if="view.earlier"
          class="text-text-secondary text-sm wrap-anywhere"
          data-test="incident-cause-earlier"
        >
          {{ t("alerts.incidents.v8.overview.cause.earlier", { answer: view.earlier }) }}
        </p>
        <OButton
          v-if="view.start && !analysis.fromCase"
          variant="outline"
          size="sm"
          icon-left="psychology"
          class="self-start"
          :loading="analysis.rca.triggering"
          data-test="incident-cause-run"
          @click="$emit('reanalyze')"
          >{{
            view.start === "first"
              ? t("alerts.incidents.v8.header.runAnalysis")
              : t("alerts.incidents.v8.header.runAnalysisAgain")
          }}</OButton
        >
        <p
          v-if="analysis.fromCase?.title"
          class="text-text-secondary text-xs"
          data-test="incident-cause-case"
        >
          {{
            t("alerts.incidents.v8.overview.cause.fromCase", {
              title: raw(analysis.fromCase.title),
            })
          }}
        </p>
      </div>

      <dl
        v-if="incident.status === 'resolved'"
        class="border-border-default flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t pt-2 text-sm"
        data-test="incident-cause-recorded"
      >
        <dt class="text-text-secondary text-xs">
          {{ t("alerts.incidents.v8.overview.cause.recorded") }}
        </dt>
        <dd class="text-text-heading font-semibold">{{ recorded.cause }}</dd>
        <dd v-if="recorded.by" class="text-text-secondary text-xs">{{ recorded.by }}</dd>
        <dd
          v-if="incident.resolve_note"
          class="text-text-body basis-full wrap-anywhere whitespace-pre-wrap"
        >
          {{ raw(incident.resolve_note) }}
        </dd>
      </dl>

      <p class="text-text-secondary text-xs">
        {{ t("alerts.incidents.v8.overview.cause.groupedBy") }}
        <span class="text-text-body" data-test="incident-overview-fact-correlated">{{
          groupedBy
        }}</span>
        <span v-if="groupLabels.length" class="wrap-anywhere" data-test="incident-cause-labels">
          · {{ listOf(groupLabels) }}
        </span>
      </p>
      <slot />
    </div>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import RcaConfidenceBand from "@/components/alerts/rca/RcaConfidenceBand.vue";
import RcaInlineText from "@/components/alerts/rca/RcaInlineText.vue";
import RcaPill from "@/components/alerts/rca/RcaPill.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OButton from "@/lib/core/Button/OButton.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { SYSTEM_ACTOR } from "@/utils/downtimes/quickMute";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { OpenTabEmits } from "../types";
import { causeView } from "./causeCard";
import OverviewCard from "./OverviewCard.vue";
import OverviewRetry from "./OverviewRetry.vue";

const props = defineProps<{
  incident: IncidentWithAlerts;
  analysis: IncidentAnalysisState;
  groupedBy: I18nText;
  /** The labels its alerts share, by name. */
  groupLabels: string[];
  zone: string;
  /** The page's server clock, microseconds. */
  now: number;
}>();

defineEmits<OpenTabEmits & { reanalyze: [] }>();
defineSlots<{ default?(): unknown }>();

const { t } = useI18nTyped();
const store = useStore();
const aiLock = useLicenseLock("ai_assistant");
const { nameOf } = useOrgUserNames();
const listOf = (names: string[]) => raw(new Intl.ListFormat(getIntlLocale()).format(names));

/** The analysis belongs to a case that is still being read, or could not be. */
const pending = computed(() => {
  const state = props.analysis.fromCase?.state;
  return state === "loading" || state === "failed" ? state : null;
});

const view = computed(() =>
  causeView(t, {
    rca: props.analysis.rca.summary,
    incident: props.analysis.record ?? props.incident,
    rcaEnabled: store.state.zoConfig?.incidents_rca_enabled === true,
    lockedReason: aiLock.locked.value ? aiLock.lockedReason.value : undefined,
    now: props.now / 1000,
    zone: props.zone,
  }),
);

const recorded = computed(() => {
  const { resolve_cause: cause, resolved_by: by } = props.incident;
  return {
    cause: cause ? t(`oncall.cause_${cause}`) : t("alerts.incidents.v8.header.notRecorded"),
    by:
      by && by !== SYSTEM_ACTOR
        ? t("alerts.incidents.v8.overview.cause.recordedBy", { who: raw(nameOf(by)) })
        : null,
  };
});
</script>
