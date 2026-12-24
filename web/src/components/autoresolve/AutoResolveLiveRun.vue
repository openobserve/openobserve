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

<!-- A response's live run where the record is read: its plan to approve, or its progress. -->
<template>
  <div
    class="rounded-surface bg-surface-base flex min-w-0 flex-col border"
    :class="
      failed
        ? 'border-status-error-text'
        : waiting
          ? 'border-status-warning-text'
          : 'border-border-default'
    "
    data-test="autoresolve-live-run"
    :data-test-value="summary.state"
  >
    <div
      class="border-border-subtle flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2"
    >
      <OTag type="autoresolveRunState" :value="shownState" size="sm" />
      <span
        :class="[
          'text-text-heading text-sm font-semibold',
          wrapHeader ? 'min-w-0 wrap-break-word' : 'wrap-anywhere',
        ]"
      >
        {{ summary.name || summary.goal }}
      </span>
      <span
        :class="[
          'text-text-secondary min-w-0 text-xs',
          wrapHeader ? 'grow wrap-break-word' : 'flex-1 truncate',
        ]"
      >
        {{ startedLine }}
      </span>
      <RouterLink
        :to="runLink"
        class="text-text-link inline-flex shrink-0 items-center gap-1 text-xs font-medium hover:underline"
        data-test="autoresolve-live-run-open"
      >
        {{ t("autoresolve.incident.openRun") }}
        <OIcon name="open-in-new" size="xs" />
      </RouterLink>
    </div>

    <div class="flex min-w-0 flex-col gap-3 px-3 py-3">
      <OInlineNotice
        v-if="error"
        variant="error"
        wrap
        :text="error"
        data-test="autoresolve-live-run-error"
      />
      <p
        v-else-if="!run"
        role="status"
        class="text-text-secondary m-0 flex items-center gap-2 text-sm"
      >
        <OSpinner variant="dots" size="xs" />
        {{ t("autoresolve.incident.loading") }}
      </p>
      <template v-else>
        <OInlineNotice
          v-if="waiting && run.standing_reason"
          variant="warning"
          wrap
          :text="t('autoresolve.response.run.standingReason', { reason: raw(run.standing_reason) })"
          data-test="autoresolve-live-run-standing-reason"
        />
        <p
          v-if="waiting && foldText"
          class="text-text-secondary m-0 text-xs"
          data-test="autoresolve-live-run-folds"
        >
          {{ foldText }}
        </p>
        <OInlineNotice
          v-if="waiting && targetsUnchecked"
          variant="warning"
          wrap
          :text="t('autoresolve.response.run.targetsUnchecked')"
          data-test="autoresolve-live-run-targets-unchecked"
        />
        <div
          v-if="targetRows.length"
          class="flex min-w-0 flex-col gap-1"
          data-test="autoresolve-live-run-targets"
        >
          <OInlineNotice
            v-if="waiting && warningText"
            variant="warning"
            wrap
            :text="warningText"
            data-test="autoresolve-live-run-targets-warning"
          />
          <p class="text-text-secondary m-0 text-xs">{{ actsOnText }}</p>
          <ul class="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
            <li
              v-for="row in targetRows"
              :key="row.value"
              class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs"
              data-test="autoresolve-live-run-target"
              :data-test-value="row.state"
            >
              <OIcon
                v-if="row.note?.tone === 'warning'"
                name="warning-amber"
                size="xs"
                class="text-status-warning-text"
              />
              <span class="text-text-body font-mono wrap-anywhere">{{ row.value }}</span>
              <span
                v-if="row.note"
                :class="
                  row.note.tone === 'warning' ? 'text-status-warning-text' : 'text-text-secondary'
                "
              >
                · {{ row.note.text }}
              </span>
            </li>
          </ul>
        </div>
        <p
          v-else-if="coversText"
          class="text-text-body m-0 text-xs wrap-anywhere"
          data-test="autoresolve-live-run-covers"
        >
          {{ coversText }}
        </p>

        <AutoResolveApprovalRequest
          v-if="waiting && run.plan"
          :run="run"
          :submitting="decisions.submitting.value"
          :refused="decisions.refused.value"
          :removed-ids="decisions.removedIds.value"
          :notice="decisions.actionNotice.value"
          :replans-sent="decisions.replansSent.value"
          @approve="decisions.onApprove"
          @decline="decisions.onDecline"
          @replan="decisions.onReplan"
          @show-evidence="openRun"
        />
        <template v-else>
          <OBanner
            v-if="failed && (run.outcome?.error || nothingChanged)"
            variant="error-soft"
            icon="error-outline"
            data-test="autoresolve-live-run-error"
          >
            <p
              v-if="run.outcome?.error"
              class="text-banner-error-soft-text m-0 text-sm font-semibold"
            >
              {{ run.outcome.error }}
            </p>
            <p
              v-if="nothingChanged"
              class="text-text-body m-0 text-sm"
              data-test="autoresolve-live-run-nothing-changed"
            >
              {{ t("autoresolve.response.run.nothingChanged") }}
            </p>
          </OBanner>
          <AutoResolveTurnLine v-if="run.turn" :run="run" :now-us="now * 1000" />
          <AutoResolveStepList
            v-if="run.steps.length"
            v-model:open="stepsOpen"
            :steps="run.steps"
            :title="t('autoresolve.response.run.steps')"
            :approved-line="approvedLine"
            :now-us="now * 1000"
          />
          <p
            v-else-if="approvedLine"
            class="text-text-secondary m-0 text-xs"
            data-test="autoresolve-live-run-approved"
          >
            {{ approvedLine }}
          </p>
          <div
            v-if="failed && run.incident_id"
            class="flex flex-wrap items-center justify-end gap-2"
          >
            <OInlineNotice
              v-if="startAgainError"
              variant="error"
              wrap
              :text="startAgainError"
              data-test="autoresolve-live-run-start-again-error"
            />
            <OButton
              variant="outline"
              size="sm"
              icon-left="refresh"
              :loading="startingAgain"
              data-test="autoresolve-live-run-start-again"
              @click="startAgain"
            >
              {{ t("autoresolve.response.run.startAgain") }}
            </OButton>
          </div>
        </template>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, toRef } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { RouterLink, useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import AutoResolveApprovalRequest from "@/components/autoresolve/AutoResolveApprovalRequest.vue";
import AutoResolveStepList from "@/components/autoresolve/AutoResolveStepList.vue";
import AutoResolveTurnLine from "@/components/autoresolve/AutoResolveTurnLine.vue";
import { useAutoResolveDecisions } from "@/composables/useAutoResolveDecisions";
import { useAutoResolveRun } from "@/composables/useAutoResolveRun";
import { useOrgId } from "@/composables/query/useOrgId";
import { useNow } from "@/composables/useNow";
import { autoresolveErrorMessage, type AutoResolveResponseRun } from "@/services/autoresolve";
import {
  runAutoResolveSavedMutation,
  startAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatRelativeCompact } from "@/utils/formatters";
import {
  changeStarted,
  entityNoun,
  overriddenTarget,
  sharedKind,
  targetNote,
} from "@/utils/autoresolve/responseText";

const props = defineProps<{
  /** The run as the response lists it; the live stream fills in the rest. */
  summary: AutoResolveResponseRun;
  /** The header wraps instead of cutting who started the run. */
  wrapHeader?: boolean;
  /** Display names by alert id, for a run a detection of the case started. */
  alertNames?: ReadonlyMap<string, string>;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const now = useNow();

const { run, error, refresh } = useAutoResolveRun(toRef(() => props.summary.run_id));
const decisions = useAutoResolveDecisions(run, refresh);

const shownState = computed(() => run.value?.state ?? props.summary.state);
const waiting = computed(() => shownState.value === "waiting_approval");
const failed = computed(() => shownState.value === "failed" || shownState.value === "step_failed");
const stepsOpen = ref(true);

const startedBy = computed(() => {
  const id = props.summary.trigger.alert_id;
  const name = id ? props.alertNames?.get(id) : undefined;
  return name
    ? t("autoresolve.response.case.startedByDetection", { name: raw(name) })
    : raw(props.summary.trigger.label);
});
const startedLine = computed(() =>
  t("autoresolve.response.run.started", {
    by: startedBy.value,
    ago: raw(formatRelativeCompact(props.summary.created_at_us / 1000, now.value)),
  }),
);

const entities = computed(() => run.value?.entities ?? props.summary.entities);
const coversText = computed(() => {
  const list = entities.value;
  if (!list.length) return null;
  return t(
    "autoresolve.response.run.covers",
    {
      nouns: entityNoun(sharedKind(list), list.length, t),
      values: raw(list.map((e) => e.value).join(", ")),
    },
    list.length,
  );
});
// What the plan acts on, beyond the run's own entities included; runs planned before targets have none.
const targets = computed(() => run.value?.targets ?? props.summary.targets ?? []);
const targetsUnchecked = computed(
  () => run.value?.targets_unchecked ?? props.summary.targets_unchecked ?? false,
);
const targetRows = computed(() =>
  targets.value.map((target) => ({
    value: target.value,
    state: target.state,
    note: targetNote(target, t),
  })),
);
const actsOnText = computed(() =>
  t(
    "autoresolve.response.run.actsOn",
    { nouns: entityNoun(sharedKind(targets.value), targets.value.length, t) },
    targets.value.length,
  ),
);
const warningText = computed(() => {
  const marked = targets.value.filter(overriddenTarget);
  if (!marked.length) return null;
  return t(
    "autoresolve.response.run.actsOnWarning",
    { nouns: entityNoun(sharedKind(marked), marked.length, t) },
    marked.length,
  );
});
const foldText = computed(() => {
  const folds = run.value?.folds ?? props.summary.folds;
  return folds > 0 ? t("autoresolve.response.run.folds", { n: folds }, folds) : null;
});

const approvedLine = computed(() => {
  const current = run.value;
  if (current?.standing_approval) return raw(current.standing_approval);
  return current?.approved_by
    ? t("autoresolve.response.run.approvedBy", { name: raw(current.approved_by) })
    : null;
});

const nothingChanged = computed(() => failed.value && !changeStarted(run.value?.steps ?? []));

// Start again takes the case's usual new-run paths: the same saved AutoResolve, else the same goal.
const startRun = useMutation(() => startAutoResolveRunMutation(orgId.value));
const runSaved = useMutation(() =>
  runAutoResolveSavedMutation(
    orgId.value,
    run.value?.incident_id ? { incident_id: run.value.incident_id } : undefined,
  ),
);
const startingAgain = computed(() => startRun.isPending.value || runSaved.isPending.value);
const startAgainError = ref<I18nText | null>(null);
const startAgain = () => {
  const current = run.value;
  if (!current?.incident_id) return;
  startAgainError.value = null;
  const onError = (err: unknown) => {
    startAgainError.value = raw(autoresolveErrorMessage(err)) || t("autoresolve.home.startFailed");
  };
  if (current.autoresolve) {
    runSaved.mutate(current.autoresolve.id, { onError });
    return;
  }
  startRun.mutate(
    {
      goal: current.goal,
      connection_ids: current.connections.filter((c) => !c.removed).map((c) => c.id),
      incident_id: current.incident_id,
    },
    { onError },
  );
};

const runLink = computed(() => ({
  name: "autoresolveRun",
  params: { id: props.summary.run_id },
  query: { org_identifier: orgId.value },
}));
const openRun = () => void router.push(runLink.value);
</script>
