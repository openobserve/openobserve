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

<!-- A case's AutoResolve, filled in from the case: run it on this case, attach it for new ones, or both. -->
<template>
  <div class="flex flex-col gap-2">
    <section
      class="rounded-surface border-border-default bg-surface-base flex flex-col gap-4 border p-4"
      :aria-labelledby="titleId"
      data-test="case-autoresolve-composer"
    >
      <div class="flex items-start gap-3">
        <div class="flex min-w-0 flex-1 flex-col gap-0.5">
          <h4 :id="titleId" class="text-text-heading m-0 text-sm font-semibold">
            {{ title }}
          </h4>
          <p class="text-text-secondary m-0 text-xs">
            {{ t("autoresolve.response.case.composer.lead") }}
          </p>
        </div>
        <OButton
          v-if="attachTarget"
          variant="ghost-primary"
          size="sm"
          class="shrink-0"
          :disabled="busy"
          data-test="case-autoresolve-composer-use-saved"
          @click="openPicker(null)"
        >
          {{ t("alerts.autoresolve.add.useSaved") }}
        </OButton>
        <ODropdown v-else align="end">
          <template #trigger>
            <OButton
              variant="ghost-primary"
              size="sm"
              icon-right="keyboard-arrow-down"
              class="shrink-0"
              :disabled="busy || live || !savedList.length"
              data-test="case-autoresolve-composer-use-saved"
            >
              {{ t("alerts.autoresolve.add.useSaved") }}
            </OButton>
          </template>
          <ODropdownItem
            v-for="saved in savedList"
            :key="saved.id"
            icon-left="play-arrow"
            :data-test="`case-autoresolve-composer-saved-${saved.id}`"
            @select="runSavedOnce(saved.id)"
          >
            {{ saved.name }}
          </ODropdownItem>
        </ODropdown>
      </div>

      <OTextarea
        v-model="goal"
        autogrow
        :min-rows="2"
        :max-rows="8"
        :label="t('autoresolve.saved.field.goal')"
        :help-text="goalHint ?? undefined"
        :placeholder="t('autoresolve.goalBox.placeholder')"
        :disabled="busy"
        data-test="case-autoresolve-composer-goal"
      />

      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        <AutoResolveConnectionPicker
          :model-value="connectionIds"
          :connections="offered"
          :max="maxConnections"
          :label="t('autoresolve.saved.field.connections')"
          :loading="summary.isPending.value"
          :disabled="busy"
          :help="mcpsHelp"
          test-prefix="case-autoresolve-composer"
          @update:model-value="onPick"
        />
        <OInput
          v-if="checkable.length"
          :model-value="name"
          :label="t('autoresolve.response.case.composer.name')"
          :help-text="forCases ? undefined : t('autoresolve.response.case.composer.nameOnce')"
          :disabled="busy || !forCases"
          :input-attrs="{ maxlength: NAME_MAX }"
          data-test="case-autoresolve-composer-name"
          @update:model-value="(v) => (customName = String(v ?? ''))"
        />
      </div>

      <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
        <legend class="text-text-heading mb-2 p-0 text-sm font-medium">
          {{ t("autoresolve.response.case.composer.runOn") }}
        </legend>
        <div
          class="flex flex-wrap items-center gap-x-2"
          data-test="case-autoresolve-composer-this-case"
        >
          <OCheckbox v-model="thisCase" :label="thisCaseText" :disabled="busy || live" />
          <span v-if="live" class="text-text-secondary text-xs">
            · {{ t("autoresolve.response.case.runAgainWait") }}
          </span>
        </div>
        <p
          v-if="!detections.length"
          class="text-text-secondary m-0 ps-6 text-xs"
          data-test="case-autoresolve-composer-no-detection"
        >
          {{ t("autoresolve.response.case.composer.noDetection") }}
        </p>
        <p v-else-if="detections.length > 1" class="text-text-heading m-0 text-sm">
          {{ t("autoresolve.response.case.composer.everyCaseMany") }}
        </p>
        <div
          v-for="d in detections"
          :key="d.id || d.name"
          :class="['flex flex-wrap items-center gap-x-2', detections.length > 1 ? 'ps-6' : '']"
          :data-test="`case-autoresolve-composer-detection-${d.id}`"
        >
          <OCheckbox
            :model-value="checked.includes(d.id)"
            :label="
              detections.length > 1
                ? raw(d.name)
                : t('autoresolve.response.case.composer.everyCase', { detection: raw(d.name) })
            "
            :disabled="busy || !!d.reason || (atCap && !checked.includes(d.id))"
            @update:model-value="(v) => toggle(d.id, v === true)"
          />
          <span v-if="d.reason" class="text-text-secondary text-xs">· {{ d.reason }}</span>
        </div>
      </fieldset>

      <div class="border-border-subtle flex flex-wrap items-center justify-end gap-2 border-t pt-3">
        <p class="text-text-secondary m-0 me-auto text-xs">
          {{ t("autoresolve.goalBox.asksFirst") }}
        </p>
        <OButton
          variant="outline"
          size="sm-action"
          :disabled="busy"
          data-test="case-autoresolve-composer-cancel"
          @click="emit('cancel')"
        >
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :disabled="!canSubmit"
          :loading="busy"
          data-test="case-autoresolve-composer-submit"
          @click="submit"
        >
          {{ primaryLabel }}
        </OButton>
      </div>
    </section>

    <OBanner
      v-if="saveError"
      variant="error-soft"
      icon="error"
      role="alert"
      inline-actions
      data-test="case-autoresolve-composer-save-error"
    >
      <p class="text-banner-error-soft-text m-0 text-sm font-semibold">{{ saveError }}</p>
      <template #actions>
        <OButton
          variant="outline"
          size="sm"
          icon-left="refresh"
          :disabled="busy"
          data-test="case-autoresolve-composer-retry"
          @click="retry"
        >
          {{ t("common.retry") }}
        </OButton>
      </template>
    </OBanner>
    <OInlineNotice
      v-else-if="runError"
      variant="error"
      wrap
      :text="runError"
      data-test="case-autoresolve-composer-run-error"
    />

    <ODrawer
      :open="mode === 'pick'"
      size="lg"
      :title="pickTitle"
      :sub-title="pickSubTitle"
      :close-guard="() => !pickBusy"
      data-test="case-autoresolve-composer-picker"
      @update:open="leave"
    >
      <AlertAutoResolvePicker
        v-if="mode === 'pick' && attachTarget"
        :alert="attachTarget"
        :swapping="swapping"
        :busy="locked"
        :refusal="pickRefusal"
        @attach="pickAndAttach"
        @cancel="leave"
        @back="leave"
      />
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import {
  useAlertAutoResolveAttach,
  useAlertAutoResolveLock,
  useAlertAutoResolveMutation,
} from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolveConnectionPicker from "@/components/autoresolve/AutoResolveConnectionPicker.vue";
import { NAME_MAX } from "@/components/autoresolve/AutoResolveSavedForm.schema";
import {
  autoresolveErrorMessage,
  autoresolveErrorStatus,
  DEFAULT_MAX_CONNECTIONS,
  type AutoResolveEntityRef,
  type AutoResolveSaved,
} from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSavedListQuery,
  autoresolveSummaryQuery,
  createAutoResolveSavedMutation,
  runAutoResolveSavedMutation,
  startAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import {
  andList,
  nameFromGoal,
  noMcpsText,
  savedRefusal,
} from "@/utils/autoresolve/autoresolveText";
import {
  MAX_NEW_LINKS,
  thisCaseLabel,
  type CaseComposerDetection,
} from "@/utils/autoresolve/caseAutoResolve";
import { isOrgAdmin } from "@/utils/orgAdmin";
import { useLocalAutoResolveMcps } from "@/utils/storage";

const props = defineProps<{
  orgId: string;
  caseId: string;
  /** The case's detections; one with a reason cannot start this AutoResolve on new cases. */
  detections: readonly CaseComposerDetection[];
  entities: readonly AutoResolveEntityRef[];
  initialGoal: string;
  goalHint: I18nText | null;
  /** The checkable detections start checked. */
  everyCase: boolean;
  /** Only this detection starts checked, when Set up came from its row. */
  only?: string | null;
  /** The case has a live run, so nothing can start on it now. */
  live: boolean;
  /** Detections "Use a saved AutoResolve" can attach one to; with none, it runs one here. */
  attachTargets: readonly AlertAutoResolveTarget[];
}>();

const emit = defineEmits<{
  cancel: [];
  /** What was asked is done: saved, attached or started. */
  done: [];
  /** It was saved but not started, or this case refused the run; the tab says why. */
  failed: [reason: I18nText];
}>();

const { t } = useI18nTyped();
const store = useStore();
const titleId = useId();

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(props.orgId), { enabled: !!props.orgId }),
);
const saved = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(props.orgId), { enabled: !!props.orgId }),
);
const savedList = computed<AutoResolveSaved[]>(() => saved.data.value ?? []);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const goal = ref(props.initialGoal);
const thisCase = ref(!props.live);
const checkable = computed(() => props.detections.filter((d) => !d.reason));
const checked = ref<string[]>(
  props.everyCase
    ? checkable.value
        .filter((d) => !props.only || d.id === props.only)
        .slice(0, MAX_NEW_LINKS)
        .map((d) => d.id)
    : [],
);
const atCap = computed(() => checked.value.length >= MAX_NEW_LINKS);
const forCases = computed(() => checked.value.length > 0);
const toggle = (id: string, on: boolean) => {
  checked.value = on ? [...checked.value, id] : checked.value.filter((c) => c !== id);
};
// A saved one attaches only to a detection the person kept checked; none checked means run once (D-C2).
const attachTarget = computed(
  () => props.attachTargets.find((d) => checked.value.includes(d.id)) ?? null,
);
// A live run that ends while the box is open frees this case for the run.
watch(
  () => props.live,
  (live) => (thisCase.value = !live),
);

// Every usable MCP is offered; saving with a link needs approve rights on each one chosen.
const offered = computed(() => (summary.data.value?.connections ?? []).filter((c) => !c.removed));
const mcpsKey = computed(() => {
  const email = store.state.userInfo?.email;
  return email && props.orgId ? `o2:alertAutoResolveMcps:${email}:${props.orgId}` : null;
});
const connectionIds = ref<string[]>([]);
// Filled once: every MCP the person can approve, else their last choice here, else the only one.
let prefilled = false;
watch(
  () => summary.data.value,
  (data) => {
    if (!data || prefilled) return;
    prefilled = true;
    const ids = offered.value.map((c) => c.id);
    const mine = offered.value.filter((c) => c.can_approve).map((c) => c.id);
    const last = mcpsKey.value ? (useLocalAutoResolveMcps(mcpsKey.value)?.value ?? []) : [];
    const remembered = Array.isArray(last) ? last.filter((id) => ids.includes(id)) : [];
    const picked = mine.length
      ? mine
      : remembered.length
        ? remembered
        : ids.length === 1
          ? ids
          : [];
    connectionIds.value = picked.slice(0, maxConnections.value);
  },
  { immediate: true },
);
const cantApprove = computed(() =>
  forCases.value
    ? offered.value.filter((c) => connectionIds.value.includes(c.id) && !c.can_approve)
    : [],
);
const onPick = (ids: string[]) => {
  connectionIds.value = ids;
  if (mcpsKey.value) useLocalAutoResolveMcps(mcpsKey.value, ids);
};
const mcpsHelp = computed<I18nText | null>(() => {
  if (summary.data.value && !offered.value.length) {
    return noMcpsText(t, isOrgAdmin(store.state) && !summary.data.value.connections.length);
  }
  if (cantApprove.value.length) {
    const mcps = andList(
      cantApprove.value.map((c) => c.name),
      t,
    );
    return t("autoresolve.response.case.composer.mcpsCantApprove", { mcps });
  }
  return t("autoresolve.response.case.composer.mcpsHint");
});

/** The name the person typed; null while it follows the first checked detection. */
const customName = ref<string | null>(null);
const name = computed(() => {
  if (customName.value !== null) return customName.value;
  const first = props.detections.find((d) => checked.value.includes(d.id)) ?? checkable.value[0];
  return first
    ? nameFromGoal(
        first.name,
        savedList.value.map((s) => s.name),
      )
    : "";
});

const thisCaseText = computed(() => thisCaseLabel(props.entities, t));
const title = computed(() =>
  forCases.value
    ? t("autoresolve.response.case.setUp")
    : t("autoresolve.response.case.composer.titleOnce"),
);
const primaryLabel = computed(() => {
  if (!forCases.value) return t("autoresolve.response.case.composer.runOnce");
  return thisCase.value
    ? t("autoresolve.response.case.composer.createAndRun")
    : t("autoresolve.response.case.composer.create");
});

const create = useMutation(() => createAutoResolveSavedMutation(props.orgId));
const runSaved = useMutation(() =>
  runAutoResolveSavedMutation(props.orgId, { incident_id: props.caseId }),
);
const startRun = useMutation(() => startAutoResolveRunMutation(props.orgId));
const attaching = ref(false);
const busy = computed(
  () =>
    attaching.value ||
    create.isPending.value ||
    runSaved.isPending.value ||
    startRun.isPending.value,
);
const canSubmit = computed(
  () =>
    !busy.value &&
    !!goal.value.trim() &&
    connectionIds.value.length > 0 &&
    connectionIds.value.length <= maxConnections.value &&
    !cantApprove.value.length &&
    (forCases.value ? !!name.value.trim() : thisCase.value),
);

const saveError = ref<I18nText | null>(null);
const runError = ref<I18nText | null>(null);
const startedReason = (err: unknown, fallback: I18nText) =>
  raw(autoresolveErrorMessage(err)) || fallback;

const runOnce = async () => {
  try {
    await startRun.mutateAsync({
      goal: goal.value.trim(),
      connection_ids: [...connectionIds.value],
      incident_id: props.caseId,
    });
  } catch (err) {
    const reason = startedReason(err, t("autoresolve.home.startFailed"));
    // A 409 names this case's live run, which the tab then shows.
    if (autoresolveErrorStatus(err) === 409) emit("failed", reason);
    else runError.value = reason;
    return;
  }
  productAnalytics.track("autoresolve_run_started", { source: "case" });
  emit("done");
};

const createAndRun = async () => {
  let view: AutoResolveSaved;
  try {
    view = await create.mutateAsync({
      name: name.value.trim(),
      goal: goal.value.trim(),
      connection_ids: [...connectionIds.value],
      triggers: checked.value.map((alert_id) => ({ alert_id, kind: "alert" as const })),
      from_run_id: null,
    });
  } catch (err) {
    saveError.value = t("autoresolve.response.case.composer.saveFailed", {
      reason: savedRefusal(err, t),
    });
    return;
  }
  productAnalytics.track("autoresolve_saved", { from_run: false });
  if (!thisCase.value) return emit("done");
  await runHere(view.id);
};

const runHere = async (id: string) => {
  try {
    await runSaved.mutateAsync(id);
  } catch (err) {
    emit("failed", startedReason(err, t("autoresolve.saved.runFailed")));
    return;
  }
  productAnalytics.track("autoresolve_run_started", { source: "case_saved" });
  emit("done");
};

const submit = () => {
  if (!canSubmit.value) return;
  saveError.value = null;
  runError.value = null;
  void (forCases.value ? createAndRun() : runOnce());
};

const runSavedOnce = (id: string) => {
  saveError.value = null;
  runError.value = null;
  runSaved.mutate(id, {
    onSuccess: () => {
      productAnalytics.track("autoresolve_run_started", { source: "case_saved" });
      emit("done");
    },
    onError: (err) => emit("failed", startedReason(err, t("autoresolve.saved.runFailed"))),
  });
};

const {
  mode,
  swapping,
  pickRefusal,
  busy: pickBusy,
  locked,
  title: pickTitle,
  subTitle: pickSubTitle,
  leave,
  openPicker,
  onAttach,
} = useAlertAutoResolveAttach(() => attachTarget.value ?? { id: "", name: "" });
let lockedAlert = "";
const linkLock = useAlertAutoResolveLock(() => lockedAlert);
const addLink = useAlertAutoResolveMutation(addAutoResolveSavedTriggerMutation);
/** A picked saved one and the checked detections it is not attached to yet, for Retry. */
const pending = ref<{ saved: AutoResolveSaved; ids: string[] } | null>(null);

// Held under the detection's lock, like every other attach; a held lock reads as a refusal.
const attachOne = async (savedId: string, alertId: string): Promise<I18nText | null> => {
  let refusal: I18nText | null = savedRefusal(null, t);
  lockedAlert = alertId;
  await linkLock.hold(async (held) => {
    try {
      await addLink.mutateAsync({ org: held.org, v: { id: savedId, alertId, kind: "alert" } });
      held.attached();
      refusal = null;
    } catch (err) {
      refusal = savedRefusal(err, t);
    }
  });
  return refusal;
};

const attachRest = async () => {
  const left = pending.value;
  if (!left) return;
  saveError.value = null;
  attaching.value = true;
  try {
    while (left.ids.length) {
      const refusal = await attachOne(left.saved.id, left.ids[0]);
      if (refusal) {
        saveError.value = t("autoresolve.response.case.composer.saveFailed", { reason: refusal });
        return;
      }
      left.ids = left.ids.slice(1);
    }
  } finally {
    attaching.value = false;
  }
  pending.value = null;
  if (!thisCase.value) return emit("done");
  await runHere(left.saved.id);
};

const retry = () => void (pending.value ? attachRest() : submit());

// The picker attaches to the first checked detection; the rest and this case follow "Run on".
const pickAndAttach = async (pick: AutoResolveSaved, old: AutoResolveSaved | null) => {
  const first = attachTarget.value?.id;
  const ids = props.attachTargets
    .filter((d) => d.id !== first && checked.value.includes(d.id))
    .map((d) => d.id);
  await onAttach(pick, old);
  if (mode.value !== "list") return;
  pending.value = { saved: pick, ids };
  await attachRest();
};
</script>
