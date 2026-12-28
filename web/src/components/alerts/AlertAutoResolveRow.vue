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
    class="border-border-default bg-surface-base rounded-surface flex flex-col gap-2 border p-3"
    :data-test="`alert-autoresolve-row-${saved.id}`"
  >
    <div class="flex items-start gap-3 max-md:flex-wrap">
      <div class="flex min-h-7 shrink-0 items-center">
        <OSwitch
          v-if="link"
          :model-value="pending ?? link.enabled"
          :aria-label="t('alerts.autoresolve.row.switch', { name: raw(saved.name) })"
          :disabled="busy || locked || !canAct"
          off-tone="neutral"
          data-test="alert-autoresolve-row-switch"
          @update:model-value="(value) => onSwitch(value === true)"
        />
      </div>
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <div class="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
          <span
            class="text-text-heading font-semibold wrap-anywhere"
            data-test="alert-autoresolve-row-name"
          >
            {{ saved.name }}
          </span>
          <OTag
            v-if="link && !link.enabled"
            variant="warning-soft"
            size="sm"
            data-test="alert-autoresolve-row-paused"
          >
            {{ t("alerts.autoresolve.row.pausedHere") }}
          </OTag>
          <OTag
            v-if="!saved.triggers_fire_here"
            variant="default-soft"
            size="sm"
            data-test="alert-autoresolve-row-not-here"
          >
            {{ t("alerts.autoresolve.row.notHere") }}
          </OTag>
        </div>
        <div
          class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
          data-test="alert-autoresolve-row-starts"
        >
          <span>{{ linkStartsText(link, alert, t) }}</span>
          <span aria-hidden="true">·</span>
          <span>{{ t("autoresolve.saved.field.connections") }}</span>
          <template v-for="connection in saved.connections" :key="connection.id">
            <AutoResolveRemovedConnection v-if="connection.removed" :name="connection.name" />
            <OTag
              v-else
              variant="default-soft"
              size="sm"
              class="max-w-full"
              :label="raw(connection.name)"
              data-test="alert-autoresolve-row-mcp"
            />
          </template>
        </div>
        <AutoResolvePausedLine
          v-if="link && !link.enabled"
          :link="link"
          :date-format="DATE"
          class="text-text-secondary gap-x-2 text-xs"
          data-test="alert-autoresolve-row-paused-line"
        />
        <div
          v-else-if="attachedLine || lastRun"
          class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
          data-test="alert-autoresolve-row-attached"
        >
          <span v-if="attachedLine" class="wrap-anywhere">{{ attachedLine }}</span>
          <template v-if="lastRun">
            <span v-if="attachedLine" aria-hidden="true">·</span>
            <span>{{ t("autoresolve.runs.column.lastRun") }}</span>
            <OTag type="autoresolveRunState" :value="shownRunState(lastRun)" size="sm" />
            <OTimeCell
              :value="lastRun.ended_at_us ?? lastRun.created_at_us"
              unit="us"
              mode="relative"
              :timezone="store.state.timezone"
            />
            <OButton
              variant="link"
              data-test="alert-autoresolve-row-open-run"
              @click="openRun(lastRun.id)"
            >
              {{ t("alerts.autoresolve.row.openRun") }}
            </OButton>
          </template>
        </div>
        <span
          v-if="others.names.length || others.hidden"
          class="text-text-secondary text-xs wrap-anywhere"
          data-test="alert-autoresolve-row-also"
        >
          {{ t("alerts.autoresolve.row.alsoStartsFrom", { alerts: alertsList(others, t) }) }}
        </span>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <OButton
          v-if="canEdit"
          variant="outline"
          size="xs"
          :disabled="busy"
          :aria-label="t('alerts.autoresolve.row.editName', { name: raw(saved.name) })"
          data-test="alert-autoresolve-row-edit"
          @click="emit('edit', saved)"
        >
          {{ t("common.edit") }}
        </OButton>
        <OButton
          variant="outline"
          size="xs"
          :disabled="busy || locked || !canAct || !link"
          :aria-label="t('alerts.autoresolve.row.removeName', { name: raw(saved.name) })"
          data-test="alert-autoresolve-row-remove"
          @click="confirmRemove = true"
        >
          {{ t("common.remove") }}
        </OButton>
        <ODropdown>
          <template #trigger>
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="more-vert"
              :loading="runNow.isPending.value"
              :aria-label="t('alerts.autoresolve.row.menu', { name: raw(saved.name) })"
              data-test="alert-autoresolve-row-menu"
            />
          </template>
          <ODropdownItem
            v-if="!hideRuns"
            icon-left="play-arrow"
            :disabled="busy"
            data-test="alert-autoresolve-row-run-now"
            @select="onRunNow"
          >
            {{ t("autoresolve.saved.runNow") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="canAct && canEdit"
            icon-left="swap-horiz"
            :disabled="busy || locked"
            data-test="alert-autoresolve-row-swap"
            @select="emit('swap', saved)"
          >
            {{ t("alerts.autoresolve.row.swap") }}
          </ODropdownItem>
          <ODropdownSeparator />
          <ODropdownItem
            icon-left="open-in-new"
            data-test="alert-autoresolve-row-open-saved"
            @select="openSaved"
          >
            {{ t("alerts.autoresolve.row.openInAutoResolve") }}
          </ODropdownItem>
        </ODropdown>
      </div>
    </div>

    <OInlineNotice
      v-if="refusal"
      variant="error"
      wrap
      :text="refusal"
      data-test="alert-autoresolve-row-refusal"
    />

    <AutoResolveRemoveLinkDialog
      v-model:open="confirmRemove"
      :name="saved.name"
      :alert-name="alert.name"
      :others="others.names"
      :others-hidden="others.hidden"
      :nested="nested"
      @confirm="onRemove"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import { useAlertAutoResolveLock } from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolvePausedLine from "@/components/autoresolve/AutoResolvePausedLine.vue";
import AutoResolveRemovedConnection from "@/components/autoresolve/AutoResolveRemovedConnection.vue";
import AutoResolveRemoveLinkDialog from "@/components/autoresolve/AutoResolveRemoveLinkDialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { autoresolveErrorMessage, type AutoResolveSaved } from "@/services/autoresolve";
import {
  autoresolveRunsQuery,
  autoresolveSummaryQuery,
  removeAutoResolveSavedTriggerMutation,
  runAutoResolveSavedMutation,
  setAutoResolveSavedTriggerEnabledMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  linkedAlerts,
  linkForAlert,
  linkStartsText,
  mayChangeThroughAll,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import {
  alertsList,
  autoresolveTime,
  savedRefusal,
  shownRunState,
} from "@/utils/autoresolve/autoresolveText";

const props = withDefaults(
  defineProps<{
    /** A saved AutoResolve that starts from `alert`. */
    saved: AutoResolveSaved;
    alert: AlertAutoResolveTarget;
    /** The person may change the alert, so its link can be switched, removed or swapped. */
    canAct: boolean;
    /** Shown inside a drawer, so the confirm does not dim the page again. */
    nested?: boolean;
    /** Leaves out the last run and Run now, for an alert whose runs show on its cases. */
    hideRuns?: boolean;
  }>(),
  { nested: false, hideRuns: false },
);

const emit = defineEmits<{ edit: [saved: AutoResolveSaved]; swap: [saved: AutoResolveSaved] }>();

const DATE = "MMM d, yyyy";

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const orgId = useOrgId();

const link = computed(() => linkForAlert(props.saved, props.alert.id));
const others = computed(() => linkedAlerts(props.saved, props.alert.id));

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const canEdit = computed(() => mayChangeThroughAll(props.saved, summary.data.value));

// One AutoResolve can run for several alerts at once, so the row reads only its own alert's runs.
const runs = useQuery(() =>
  Object.assign(
    autoresolveRunsQuery(orgId.value, {
      autoresolve_id: props.saved.id,
      alert_id: props.alert.id,
      page_size: 1,
    }),
    {
      enabled: !!orgId.value && !props.hideRuns,
    },
  ),
);
const lastRun = computed(() => (props.hideRuns ? null : (runs.data.value?.runs[0] ?? null)));

const attachedLine = computed<I18nText | null>(() => {
  const by = link.value?.approved_by;
  const at = link.value?.approved_at_us;
  return by && at
    ? t("alerts.autoresolve.row.attachedBy", { name: raw(by), time: autoresolveTime(at, DATE) })
    : null;
});

const setEnabled = useMutation(() => setAutoResolveSavedTriggerEnabledMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));
const runNow = useMutation(() =>
  runAutoResolveSavedMutation(orgId.value, { alert_id: props.alert.id }),
);
const busy = computed(
  () => setEnabled.isPending.value || remove.isPending.value || runNow.isPending.value,
);
const { locked, hold } = useAlertAutoResolveLock(() => props.alert.id);

const refusal = ref<I18nText | null>(null);
const refuse = (err: unknown) => (refusal.value = savedRefusal(err, t));

// OSwitch follows its prop only when the prop changes, so a refused switch swings back through this.
const pending = ref<boolean | null>(null);

const onSwitch = (enabled: boolean) => {
  if (!link.value) return;
  refusal.value = null;
  pending.value = enabled;
  const triggerId = link.value.id;
  void hold(() => setEnabled.mutateAsync({ id: props.saved.id, triggerId, enabled }))
    .catch(refuse)
    .finally(() => (pending.value = null));
};

const confirmRemove = ref(false);

const onRemove = () => {
  if (!link.value) return;
  refusal.value = null;
  const triggerId = link.value.id;
  void hold(() => remove.mutateAsync({ id: props.saved.id, triggerId })).catch(refuse);
};

const openRun = (id: string) =>
  void router.push({
    name: "autoresolveRun",
    params: { id },
    query: { org_identifier: orgId.value },
  });

const openSaved = () =>
  void router.push({
    name: "autoresolveSaved",
    params: { id: props.saved.id },
    query: { org_identifier: orgId.value },
  });

const onRunNow = () => {
  refusal.value = null;
  runNow.mutate(props.saved.id, {
    onSuccess: ({ run_id }) => {
      productAnalytics.track("autoresolve_run_started", { source: "alert_saved" });
      openRun(run_id);
    },
    onError: (err: unknown) => {
      refusal.value = raw(autoresolveErrorMessage(err)) || t("autoresolve.saved.runFailed");
    },
  });
};
</script>
