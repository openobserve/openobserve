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

<!-- One AutoResolve the case's detections start on their new cases, and its runs on this case. -->
<template>
  <div
    class="flex min-w-0 flex-col gap-2"
    :data-test="`case-autoresolve-attached-${detections[0]?.id}`"
  >
    <div class="rounded-surface border-border-default bg-surface-base flex min-w-0 flex-col border">
      <div class="flex items-start gap-3 p-3 max-md:flex-wrap">
        <OIcon name="auto-fix-high" size="md" class="text-text-secondary mt-0.5 shrink-0" />
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
            <span class="text-text-heading text-sm font-semibold wrap-anywhere">{{ name }}</span>
            <OTag
              v-if="paused"
              variant="warning-soft"
              size="sm"
              data-test="case-autoresolve-paused-tag"
            >
              {{ t("autoresolve.response.case.pausedTag") }}
            </OTag>
            <OTag
              v-else-if="pausedNames"
              variant="warning-soft"
              size="sm"
              data-test="case-autoresolve-partly-paused-tag"
            >
              {{ t("autoresolve.response.case.card.partlyPausedTag") }}
            </OTag>
          </div>
          <p
            v-if="paused"
            class="text-text-secondary m-0 text-xs wrap-anywhere"
            data-test="case-autoresolve-card-paused"
          >
            <i18n-t
              v-if="pausedLink?.paused_by && pausedLink.paused_at_us"
              keypath="autoresolve.response.case.card.pausedBy"
              tag="span"
              scope="global"
            >
              <template #name>{{ pausedLink.paused_by }}</template>
              <template #time>
                <OTimeCell
                  :value="pausedLink.paused_at_us"
                  unit="us"
                  mode="relative"
                  :timezone="store.state.timezone"
                />
              </template>
            </i18n-t>
            <span v-else>{{ t("autoresolve.saved.startsFrom.paused") }}</span>
          </p>
          <p
            v-else-if="!saved"
            class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
            data-test="case-autoresolve-card-unread"
          >
            <OIcon v-if="view.isError.value" name="error-outline" size="xs" class="shrink-0" />
            <OSpinner v-else variant="dots" size="xs" />
            {{
              view.isError.value
                ? t("autoresolve.response.case.card.linksFailed")
                : t("autoresolve.response.case.card.linksLoading")
            }}
          </p>
          <i18n-t
            v-else
            keypath="autoresolve.response.case.card.runsOn"
            tag="p"
            scope="global"
            class="text-text-secondary m-0 text-xs wrap-anywhere"
            data-test="case-autoresolve-card-runs-on"
          >
            <template #detections>
              <span class="text-text-heading font-medium">{{ runningNames }}</span>
            </template>
          </i18n-t>
          <div
            v-if="pausedNames"
            class="flex flex-wrap items-center gap-x-2 gap-y-1"
            data-test="case-autoresolve-card-partly-paused"
          >
            <i18n-t
              keypath="autoresolve.response.case.card.pausedFor"
              tag="span"
              scope="global"
              class="text-text-secondary text-xs wrap-anywhere"
            >
              <template #detections>
                <span class="text-text-heading font-medium">{{ pausedNames }}</span>
              </template>
            </i18n-t>
            <OButton
              variant="ghost-primary"
              size="xs"
              icon-left="play-arrow"
              :disabled="busy || locked || !canAct"
              data-test="case-autoresolve-card-resume"
              @click="resumePaused"
            >
              {{ t("autoresolve.response.case.card.resume") }}
            </OButton>
          </div>
          <p v-if="saved" class="text-text-body m-0 text-xs wrap-anywhere">{{ saved.goal }}</p>
          <p v-if="detailLine" class="text-text-secondary m-0 text-xs wrap-anywhere">
            {{ detailLine }}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <OSwitch
            v-if="links.length"
            :model-value="pending ?? !paused"
            :aria-label="t('alerts.autoresolve.row.switch', { name: raw(name) })"
            :disabled="busy || locked || !canAct"
            off-tone="neutral"
            data-test="case-autoresolve-card-switch"
            @update:model-value="(value) => onSwitch(value === true)"
          />
          <OButton
            v-if="canEdit && saved"
            variant="outline"
            size="xs"
            icon-left="edit"
            :disabled="busy"
            data-test="case-autoresolve-card-edit"
            @click="openEdit(saved)"
          >
            {{ t("common.edit") }}
          </OButton>
          <OButton
            variant="outline"
            size="xs"
            icon-left="delete"
            :disabled="busy || locked || !canAct || !links.length"
            data-test="case-autoresolve-card-remove"
            @click="confirmRemove = true"
          >
            {{ t("common.remove") }}
          </OButton>
        </div>
      </div>
      <OInlineNotice
        v-if="refusal"
        variant="error"
        wrap
        class="mx-3 mb-3"
        :text="refusal"
        data-test="case-autoresolve-card-refusal"
      />
      <div class="border-border-subtle flex flex-wrap items-center gap-2 border-t px-3 py-2">
        <OButton
          variant="outline"
          size="sm"
          icon-left="replay"
          :disabled="live || runSaved.isPending.value"
          :loading="runSaved.isPending.value"
          data-test="case-autoresolve-run-again"
          @click="runAgain"
        >
          {{ t("autoresolve.response.case.runAgain") }}
        </OButton>
        <span v-if="live" class="text-text-secondary text-xs" data-test="case-autoresolve-run-wait">
          {{ t("autoresolve.response.case.runAgainWait") }}
        </span>
        <OButton
          v-else-if="showOther"
          variant="ghost-primary"
          size="sm"
          data-test="case-autoresolve-run-other"
          @click="emit('other-goal')"
        >
          {{ t("autoresolve.response.case.runOther") }}
        </OButton>
      </div>
    </div>
    <p
      v-if="paused"
      class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
      data-test="case-autoresolve-paused-note"
    >
      <OIcon name="info-outline" size="xs" class="shrink-0" />
      {{ t("autoresolve.response.case.pausedNote") }}
    </p>

    <AutoResolveRemoveLinkDialog
      v-model:open="confirmRemove"
      :name="name"
      :alert-name="detectionNames"
      :others="others"
      :others-hidden="othersHidden"
      @confirm="onRemove"
    />
    <ODrawer
      :open="mode === 'edit' && !!editing"
      size="lg"
      :title="title"
      :sub-title="subTitle"
      :close-guard="() => !editBusy"
      data-test="case-autoresolve-attached-drawer"
      @update:open="leave"
    >
      <AutoResolveSavedForm
        v-if="mode === 'edit' && editing"
        :key="editing.id"
        :saved="editing"
        :max-connections="maxConnections"
        @saved="toList"
        @cancel="toList"
      >
        <template #before-impact>
          <OInput
            :model-value="
              editingAlerts.hidden ? alertsList(editingAlerts, t) : editingAlerts.names.join(', ')
            "
            :label="t('autoresolve.saved.field.startsFrom')"
            :help-text="t('alerts.autoresolve.drawer.editStartsFromHint')"
            readonly
            data-test="case-autoresolve-attached-starts-from"
          />
        </template>
      </AutoResolveSavedForm>
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import {
  useAlertAutoResolveAttach,
  useAlertAutoResolveLock,
} from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolveRemoveLinkDialog from "@/components/autoresolve/AutoResolveRemoveLinkDialog.vue";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { autoresolveErrorMessage, DEFAULT_MAX_CONNECTIONS } from "@/services/autoresolve";
import {
  autoresolveSavedQuery,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
  runAutoResolveSavedMutation,
  setAutoResolveSavedTriggerEnabledMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { linkForAlert, mayChangeThroughAll } from "@/utils/autoresolve/alertAutoResolve";
import {
  alertsList,
  andList,
  autoresolveTime,
  savedRefusal,
} from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  orgId: string;
  caseId: string;
  /** The saved AutoResolve, and its name until its view is read. */
  savedId: string;
  savedName: string;
  /** The case's detections it starts from, by their display names. */
  detections: readonly { id: string; name: string }[];
  canAct: boolean;
  /** The case has a live run, so nothing can start on it now. */
  live: boolean;
  /** This card carries the tab's one "Run once with another goal". */
  showOther: boolean;
}>();

const emit = defineEmits<{
  "other-goal": [];
  done: [];
  failed: [reason: I18nText];
}>();

const DATE = "MMM d, yyyy";

const { t } = useI18nTyped();
const store = useStore();

// The tab reads this view already to find every detection it starts from.
const view = useQuery(() =>
  Object.assign(autoresolveSavedQuery(props.orgId, props.savedId), { enabled: !!props.orgId }),
);
const saved = computed(() => view.data.value ?? null);
const name = computed(() => saved.value?.name ?? props.savedName);
const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(props.orgId), { enabled: !!props.orgId }),
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);
const canEdit = computed(() =>
  saved.value ? mayChangeThroughAll(saved.value, summary.data.value) : false,
);

const detectionNames = computed(() =>
  String(
    andList(
      props.detections.map((d) => d.name),
      t,
    ),
  ),
);
const links = computed(() =>
  saved.value
    ? props.detections.flatMap((d) => {
        const link = linkForAlert(saved.value!, d.id);
        return link?.kind === "alert" ? [link] : [];
      })
    : [],
);
const paused = computed(() => links.value.length > 0 && links.value.every((l) => !l.enabled));
// Links pause one by one, so some detections of the card may start it while others don't.
const namesWhere = (enabled: boolean) =>
  String(
    andList(
      props.detections
        .filter((d) => links.value.some((l) => l.alert_id === d.id && l.enabled === enabled))
        .map((d) => d.name),
      t,
    ),
  );
const pausedNames = computed(() => (paused.value ? "" : namesWhere(false)));
const runningNames = computed(() => (pausedNames.value ? namesWhere(true) : detectionNames.value));
const pausedLink = computed(() => links.value.find((l) => l.paused_by) ?? links.value[0] ?? null);
const detailLine = computed<I18nText | null>(() => {
  if (!saved.value) return null;
  const mcps = saved.value.connections.map((c) => c.name);
  const uses = mcps.length
    ? t("autoresolve.response.case.card.uses", { mcps: andList(mcps, t) })
    : null;
  const by = links.value[0]?.approved_by;
  const at = links.value[0]?.approved_at_us;
  const setUp =
    by && at
      ? t("autoresolve.response.case.card.setUpBy", {
          name: raw(by),
          time: autoresolveTime(at, DATE),
        })
      : null;
  return uses && setUp ? raw(`${uses} · ${setUp}`) : (uses ?? setUp);
});
const others = computed(() => {
  const here = new Set(props.detections.map((d) => d.id));
  const names = new Set<string>();
  for (const link of saved.value?.triggers ?? []) {
    if (!here.has(link.alert_id) && link.alert_name && !link.alert_hidden)
      names.add(link.alert_name);
  }
  return [...names];
});
const othersHidden = computed(
  () =>
    new Set(
      (saved.value?.triggers ?? [])
        .filter((l) => l.alert_hidden && !props.detections.some((d) => d.id === l.alert_id))
        .map((l) => l.alert_id),
    ).size,
);

const setEnabled = useMutation(() => setAutoResolveSavedTriggerEnabledMutation(props.orgId));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(props.orgId));
const runSaved = useMutation(() =>
  runAutoResolveSavedMutation(props.orgId, { incident_id: props.caseId }),
);
const busy = computed(
  () => setEnabled.isPending.value || remove.isPending.value || runSaved.isPending.value,
);
const { locked, hold } = useAlertAutoResolveLock(() => props.detections[0]?.id ?? "");

const refusal = ref<I18nText | null>(null);
// OSwitch follows its prop only when the prop changes, so a refused switch swings back through this.
const pending = ref<boolean | null>(null);
const setLinks = (enabled: boolean) => {
  refusal.value = null;
  const changed = links.value.filter((l) => l.enabled !== enabled);
  return hold(async () => {
    for (const link of changed) {
      await setEnabled.mutateAsync({ id: props.savedId, triggerId: link.id, enabled });
    }
  }).catch((err) => (refusal.value = savedRefusal(err, t)));
};
const onSwitch = (enabled: boolean) => {
  pending.value = enabled;
  void setLinks(enabled).finally(() => (pending.value = null));
};
const resumePaused = () => void setLinks(true);

const confirmRemove = ref(false);
const onRemove = () => {
  refusal.value = null;
  const gone = [...links.value];
  void hold(async () => {
    for (const link of gone) {
      await remove.mutateAsync({ id: props.savedId, triggerId: link.id });
    }
  }).catch((err) => (refusal.value = savedRefusal(err, t)));
};

const {
  mode,
  editing,
  busy: editBusy,
  editingAlerts,
  title,
  subTitle,
  toList,
  leave,
  openEdit,
} = useAlertAutoResolveAttach(() => props.detections[0] ?? { id: "", name: "" });

const runAgain = () =>
  runSaved.mutate(props.savedId, {
    onSuccess: () => {
      productAnalytics.track("autoresolve_run_started", { source: "case_saved" });
      emit("done");
    },
    onError: (err) =>
      emit("failed", raw(autoresolveErrorMessage(err)) || t("autoresolve.saved.runFailed")),
  });
</script>
