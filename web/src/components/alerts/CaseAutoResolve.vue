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

<!-- A case's AutoResolve setup: its detections' AutoResolves, else Set up, and runs on this case. -->
<template>
  <OBanner
    v-if="linkCheck === 'failed' && !composer"
    variant="error-soft"
    icon="error"
    role="alert"
    inline-actions
    data-test="case-autoresolve-links-failed"
  >
    <p class="text-banner-error-soft-text m-0 text-sm font-semibold">
      {{ t("autoresolve.response.case.linksFailed") }}
    </p>
    <template #actions>
      <OButton
        variant="outline"
        size="sm"
        icon-left="refresh"
        data-test="case-autoresolve-links-retry"
        @click="emit('retry-links')"
      >
        {{ t("common.retry") }}
      </OButton>
    </template>
  </OBanner>
  <CaseAutoResolveComposer
    v-if="composer"
    :key="composer.key"
    :org-id="orgId"
    :case-id="caseId"
    :detections="composerDetections"
    :entities="entities"
    :initial-goal="composer.goal"
    :goal-hint="composer.hint"
    :every-case="composer.everyCase"
    :only="composer.only"
    :live="live"
    :attach-targets="attachTargets"
    @cancel="composer = null"
    @done="onDone"
    @failed="onFailed"
  />

  <section v-else-if="runners.length" class="flex flex-col gap-2">
    <h4 class="text-text-secondary m-0 text-xs font-semibold tracking-wide uppercase">
      {{ t("autoresolve.response.case.onDetection", detections.length) }}
    </h4>
    <CaseAutoResolveDetection
      v-for="(card, i) in cards"
      :key="card.savedId"
      :org-id="orgId"
      :case-id="caseId"
      :saved-id="card.savedId"
      :saved-name="card.savedName"
      :detections="card.detections"
      :can-act="canSetUp"
      :live="live"
      :show-other="i === 0"
      @other-goal="openComposer('other')"
      @done="onDone"
      @failed="onFailed"
    />
    <ul
      v-if="free.length || refused.length"
      class="rounded-surface border-border-default divide-border-subtle m-0 flex list-none flex-col divide-y border border-dashed p-0"
      data-test="case-autoresolve-free"
    >
      <li
        v-for="d in free"
        :key="d.id"
        class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
        :data-test="`case-autoresolve-free-${d.id}`"
      >
        <span class="text-text-heading min-w-0 flex-1 text-sm wrap-anywhere">{{ d.name }}</span>
        <span class="text-text-secondary text-xs">
          {{ t("autoresolve.response.case.noneYet") }}
        </span>
        <OButton
          variant="outline"
          size="sm"
          icon-left="auto-fix-high"
          :disabled="!canSetUp || linkCheck === 'failed'"
          :loading="linkCheck === 'pending'"
          data-test="case-autoresolve-free-set-up"
          @click="openComposer('setUp', d)"
        >
          {{ t("autoresolve.response.case.setUp") }}
        </OButton>
      </li>
      <li
        v-for="d in refused"
        :key="d.id || d.name"
        class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
        data-test="case-autoresolve-detection"
      >
        <span class="text-text-heading min-w-0 flex-1 text-sm wrap-anywhere">{{ d.name }}</span>
        <span class="text-text-secondary text-xs">{{ detectionRefusal(d, t) }}</span>
      </li>
    </ul>
    <p
      v-if="free.length && !canSetUp"
      class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
    >
      <OIcon name="lock" size="xs" class="shrink-0" />
      {{ t("autoresolve.response.case.needsAuthor") }}
    </p>
  </section>

  <div
    v-else
    class="rounded-surface border-border-default flex flex-col gap-3 border border-dashed p-4"
    data-test="incident-autoresolve-empty"
  >
    <div class="flex items-start gap-3">
      <OIcon name="auto-fix-high" size="md" class="text-text-secondary shrink-0" />
      <div class="flex min-w-0 flex-1 flex-col gap-3">
        <div class="flex flex-col gap-0.5">
          <p class="text-text-heading m-0 text-sm font-semibold">
            {{
              detections.length
                ? t("autoresolve.response.case.emptyTitle")
                : t("autoresolve.response.case.noDetectionTitle")
            }}
          </p>
          <p class="text-text-secondary m-0 text-xs" data-test="case-autoresolve-lead">
            {{ lead }}
          </p>
        </div>
        <ul
          v-if="!settable.length && detections.length"
          class="rounded-surface border-border-default divide-border-subtle m-0 flex list-none flex-col divide-y border p-0"
        >
          <li
            v-for="d in detections"
            :key="d.id || d.name"
            class="flex items-center gap-3 px-3 py-2"
            data-test="case-autoresolve-detection"
          >
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm">{{ d.name }}</span>
            <span class="text-text-secondary shrink-0 text-xs">
              {{ detectionRefusal(d, t) }}
            </span>
          </li>
        </ul>
        <div class="flex flex-wrap items-center gap-2">
          <OButton
            v-if="settable.length"
            variant="primary"
            size="sm-action"
            icon-left="auto-fix-high"
            :disabled="!canSetUp || linkCheck === 'failed'"
            :loading="linkCheck === 'pending'"
            data-test="case-autoresolve-set-up"
            @click="openComposer('setUp')"
          >
            {{ t("autoresolve.response.case.setUp") }}
          </OButton>
          <OTooltip
            v-if="!settable.length || !canSetUp || linkCheck === 'failed'"
            :content="lockedReason"
            :disabled="!live"
            side="top"
          >
            <span class="inline-flex">
              <OButton
                variant="outline"
                size="sm"
                icon-left="play-arrow"
                :disabled="live"
                data-test="case-autoresolve-run-once"
                @click="openComposer('once')"
              >
                {{ t("autoresolve.response.case.runOnceOnCase") }}
              </OButton>
            </span>
          </OTooltip>
        </div>
        <p
          v-if="settable.length && !canSetUp"
          class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
          data-test="case-autoresolve-needs-author"
        >
          <OIcon name="lock" size="xs" class="shrink-0" />
          {{ t("autoresolve.response.case.needsAuthor") }}
        </p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import CaseAutoResolveComposer from "@/components/alerts/CaseAutoResolveComposer.vue";
import CaseAutoResolveDetection from "@/components/alerts/CaseAutoResolveDetection.vue";
import type { AutoResolveEntityRef } from "@/services/autoresolve";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import {
  caseGeneralGoal,
  detectionGoal,
  detectionRefusal,
  type CaseAutoResolveDetection as Detection,
  type CaseComposerDetection,
  type CaseDetectionRunner,
} from "@/utils/autoresolve/caseAutoResolve";

const props = defineProps<{
  orgId: string;
  caseId: string;
  detections: readonly Detection[];
  /** Each detection's AutoResolve, from the case's response read. */
  runners: readonly CaseDetectionRunner[];
  entities: readonly AutoResolveEntityRef[];
  /** The case analysis's probable cause, once it finished. */
  suggestedGoal: string | null;
  /** The person may author Security content, so an AutoResolve can be attached to a detection. */
  canSetUp: boolean;
  live: boolean;
  lockedReason: I18nText | undefined;
  /** `runners` may miss a detection's AutoResolve until every view is read. */
  linkCheck: "pending" | "failed" | null;
}>();

const emit = defineEmits<{
  /** A run started or an AutoResolve was saved; null clears an earlier failure. */
  changed: [failure: I18nText | null];
  "retry-links": [];
}>();

const { t } = useI18nTyped();

const settable = computed(() => props.detections.filter((d) => !detectionRefusal(d, t)));
// One card per AutoResolve, naming every detection of this case it starts from.
const cards = computed(() => {
  const bySaved = new Map<
    string,
    { savedId: string; savedName: string; detections: Detection[] }
  >();
  for (const r of props.runners) {
    const card = bySaved.get(r.saved.id) ?? {
      savedId: r.saved.id,
      savedName: r.saved.name,
      detections: [],
    };
    card.detections.push(r.detection);
    bySaved.set(r.saved.id, card);
  }
  return [...bySaved.values()];
});
const refused = computed(() => props.detections.filter((d) => detectionRefusal(d, t)));
const free = computed(() =>
  settable.value.filter((d) => !props.runners.some((r) => r.detection.id === d.id)),
);
const lead = computed<I18nText>(() => {
  if (!props.detections.length) return t("autoresolve.response.case.noDetectionLead");
  if (!settable.value.length) return t("autoresolve.response.case.goneLead");
  return settable.value.length === 1
    ? t("autoresolve.response.case.setUpLead", { detection: raw(settable.value[0].name) })
    : t("autoresolve.response.case.setUpLeadMany");
});

const targetOf = (d: Detection): AlertAutoResolveTarget => ({
  id: d.id,
  name: d.name,
  creates_incident: true,
  unsupported: d.unsupported,
});

const composerDetections = computed<CaseComposerDetection[]>(() =>
  props.detections.map((d) => {
    const runner = props.runners.find((r) => r.detection.id === d.id);
    let reason = detectionRefusal(d, t);
    if (!reason && runner) {
      reason = t("autoresolve.response.case.composer.alreadyHas", {
        name: raw(runner.saved.name),
      });
    } else if (!reason && props.linkCheck) {
      reason = t("autoresolve.response.case.composer.linksUnknown");
    } else if (!reason && !props.canSetUp) {
      reason = t("autoresolve.response.case.composer.needsAuthor");
    }
    return { id: d.id, name: d.name, reason };
  }),
);
const attachTargets = computed(() =>
  composerDetections.value.flatMap((c) => {
    const detection = !c.reason && props.detections.find((d) => d.id === c.id);
    return detection ? [targetOf(detection)] : [];
  }),
);

const composer = ref<{
  key: number;
  goal: string;
  hint: I18nText | null;
  everyCase: boolean;
  only: string | null;
} | null>(null);
let opened = 0;

// A goal for every case says "this case's IP", never this case's own value.
const prefill = (from?: Detection): { goal: string; hint: I18nText | null } => {
  if (props.suggestedGoal) {
    return {
      goal: caseGeneralGoal(props.suggestedGoal, props.entities, t),
      hint: t("autoresolve.response.case.composer.fromAnalysis"),
    };
  }
  const first = from ?? settable.value[0];
  return first
    ? {
        goal: detectionGoal(first.name, props.entities, t),
        hint: t("autoresolve.response.case.composer.fromDetection"),
      }
    : { goal: "", hint: null };
};

const openComposer = (from: "setUp" | "once" | "other", row?: Detection) => {
  emit("changed", null);
  opened += 1;
  const filled = from === "other" ? { goal: "", hint: null } : prefill(row);
  composer.value = { key: opened, ...filled, everyCase: from === "setUp", only: row?.id ?? null };
};

// The tab stays mounted when the next case is already loaded, so a draft must not follow it there.
watch(
  () => [props.orgId, props.caseId],
  () => (composer.value = null),
);

const onDone = () => {
  composer.value = null;
  emit("changed", null);
};
const onFailed = (reason: I18nText) => {
  composer.value = null;
  emit("changed", reason);
};
</script>
