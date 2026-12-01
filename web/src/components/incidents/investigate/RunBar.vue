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
  <div
    class="border-border-default bg-surface-base flex shrink-0 flex-col gap-1 border-b px-3.5 py-2.5"
  >
    <div v-if="selected || runs.length" class="flex min-w-0 items-center gap-2">
      <div class="min-w-0">
        <RcaRunSelector
          :label="
            selected
              ? runLabel(selected, timezone, t, nameOf(selected.started_by))
              : t('alerts.incidents.rcaHistory')
          "
          :live="selected?.state === 'running' || selected?.state === 'waiting_input'"
          compact
          content-class="w-[min(24rem,calc(100vw-2rem))]"
        >
          <template v-for="row in rows" :key="row.key">
            <ODropdownItem
              v-if="row.kind === 'run'"
              :icon-left="row.run.run_id === selected?.run_id ? 'check' : undefined"
              @select="emit('select', row.run.run_id)"
            >
              <span class="flex min-w-0 items-center justify-between gap-2">
                <span>{{ runLabel(row.run, timezone, t, nameOf(row.run.started_by)) }}</span>
                <span class="text-text-secondary shrink-0 text-xs">{{ stateLabel(row.run) }}</span>
              </span>
            </ODropdownItem>
            <ODropdownItem
              v-else
              :data-test="`incident-run-skipped-${row.index}`"
              @select="emit('select', row.page.covering_run_id)"
            >
              <span class="text-text-secondary ps-4 text-xs">
                {{
                  skippedPageLine(
                    row.page,
                    runs.find((run) => run.run_id === row.page.covering_run_id),
                    timezone,
                    t,
                  )
                }}
              </span>
            </ODropdownItem>
          </template>
          <ODropdownItem
            v-if="hasOlderRuns"
            data-test="incident-run-load-older"
            :disabled="loadingOlderRuns"
            @select="loadOlderRuns"
          >
            {{
              t(
                loadingOlderRuns
                  ? "common.loading"
                  : olderRunsError
                    ? "alerts.incidents.investigate.olderRunsFailed"
                    : "alerts.incidents.investigate.loadOlderRuns",
              )
            }}
          </ODropdownItem>
          <ODropdownSeparator v-if="compareWith" />
          <ODropdownItem
            v-if="compareWith"
            data-test="incident-run-compare-menu"
            icon-left="swap-horiz"
            @select="emit('compare')"
          >
            {{
              t("alerts.incidents.investigate.compareWith", {
                run: runName(compareWith, timezone, t),
              })
            }}
          </ODropdownItem>
        </RcaRunSelector>
      </div>
      <span v-if="selected" class="text-text-secondary shrink-0 text-xs whitespace-nowrap">
        {{ stateLabel(selected) }}
        <template v-if="steps !== undefined">
          · {{ t("alerts.incidents.investigate.steps", { count: steps }, steps) }}
        </template>
      </span>
      <div class="ms-auto flex shrink-0 items-center gap-2">
        <OButton
          v-if="!live"
          variant="outline"
          size="xs"
          icon-left="refresh"
          :disabled="!canStart"
          :title="startLockedReason"
          :loading="triggering"
          @click="emit('rerun')"
        >
          {{ t("alerts.incidents.investigate.rerun") }}
        </OButton>
        <ODropdown align="end">
          <template #trigger>
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="more-vert"
              :aria-label="t('alerts.incidents.investigate.runActions')"
            />
          </template>
          <ODropdownItem
            v-if="!live"
            icon-left="refresh"
            :disabled="!canStart"
            :description="startLockedReason"
            @select="emit('guidance')"
          >
            {{ t("alerts.incidents.investigate.rerunGuidance") }}
          </ODropdownItem>
          <ODropdownItem v-if="canResume" icon-left="play-arrow" @select="emit('resume')">
            {{ t("alerts.incidents.investigate.resume") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="selected?.state === 'running' || selected?.state === 'waiting_input'"
            variant="destructive"
            icon-left="stop-circle"
            @select="emit('cancel')"
          >
            {{ t("alerts.incidents.rcaRun.cancelRun") }}
          </ODropdownItem>
        </ODropdown>
      </div>
    </div>
    <div
      v-if="grade"
      class="text-text-secondary flex flex-wrap items-center gap-1.5 text-xs"
      data-test="incident-run-grade"
    >
      <OTag :variant="gradeTone[grade.grade]" size="sm">
        {{ t(`alerts.incidents.accuracy.grade.${grade.grade}`) }}
        <template v-if="grade.score != null"> · {{ n(grade.score) }}</template>
      </OTag>
      <span v-if="gradeSource">· {{ gradeSource }}</span>
      <span>· {{ coverageLabel }}</span>
    </div>
    <p v-if="securityCase" class="text-text-secondary text-xs" data-test="incident-case-no-history">
      {{ t("alerts.incidents.investigate.noHistory") }}
    </p>
    <div v-if="loadError" class="text-text-secondary flex items-center gap-1 text-xs" role="status">
      {{ t("alerts.incidents.investigate.runsFailed") }} ·
      <OButton variant="link" size="xs" @click="emit('retry')">{{ t("common.retry") }}</OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import RcaRunSelector from "@/components/alerts/rca/RcaRunSelector.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import type { RcaRunItem, RcaSkippedPage } from "@/services/incidents";
import type { IncidentGrade, RunGrade } from "@/ts/interfaces/incidentFieldsSurface";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { runLabel, runName, skippedPageLine } from "./investigatePresentation";

const props = defineProps<{
  runs: RcaRunItem[];
  skippedPages: RcaSkippedPage[];
  selected?: RcaRunItem;
  grade?: RunGrade;
  gradeAuthor?: string;
  compareWith?: RcaRunItem;
  timezone: string;
  nameOf: (email: string) => string;
  live: boolean;
  canStart: boolean;
  startLockedReason?: I18nText;
  canResume: boolean;
  securityCase?: boolean;
  triggering?: boolean;
  steps?: number;
  loadError?: boolean;
  hasOlderRuns: boolean;
  loadingOlderRuns: boolean;
  olderRunsError: boolean;
}>();
const emit = defineEmits<{
  select: [run: string];
  retry: [];
  "load-older": [];
  compare: [];
  rerun: [];
  guidance: [];
  resume: [];
  cancel: [];
}>();
const { t, n } = useI18nTyped();
const gradeTone: Record<IncidentGrade, BadgeVariant> = {
  bullseye: "success-soft",
  on_target: "primary-soft",
  miss: "warning-soft",
  far: "error-soft",
  excluded: "default-soft",
  ungraded: "default-soft",
};
const gradeSource = computed(() => {
  if (!props.grade || props.grade.source === "none") return undefined;
  const source =
    props.grade.source === "judge"
      ? t("alerts.incidents.accuracy.judge")
      : (props.gradeAuthor ?? t("alerts.incidents.accuracy.person"));
  return t("alerts.incidents.accuracy.gradedBySource", { source });
});
const coverageLabel = computed(() => {
  if (props.grade?.coverage_complete) return t("alerts.incidents.accuracy.runCoverageComplete");
  const count = props.grade?.blind_spots ?? 0;
  return count
    ? t("alerts.incidents.accuracy.runBlindSpots", { count: n(count) }, count)
    : t("alerts.incidents.accuracy.runCoverageIncomplete");
});

function loadOlderRuns(event: Event) {
  event.preventDefault();
  emit("load-older");
}

const rows = computed(() =>
  [
    ...props.runs.map((run) => ({
      kind: "run" as const,
      at: run.started_at,
      run,
      key: run.run_id,
    })),
    ...props.skippedPages.map((page, index) => ({
      kind: "skip" as const,
      at: page.at_us,
      page,
      index: index + 1,
      key: `skip-${index}`,
    })),
  ].sort((a, b) => b.at - a.at),
);

function stateLabel(run: RcaRunItem) {
  const state = t(`alerts.incidents.investigate.state.${run.state}`);
  return run.ended_at == null ? state : `${state} ${respondTime(run.ended_at, props.timezone)}`;
}
</script>
