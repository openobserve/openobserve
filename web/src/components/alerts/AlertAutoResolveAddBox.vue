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
  <section
    class="-my-2 flex flex-col [&>[data-o-setting-row]:first-child]:border-t-0!"
    data-test="alert-autoresolve-add"
  >
    <div v-if="lead" class="text-text-secondary flex flex-col gap-1 py-2 text-xs">
      <p class="m-0" data-test="alert-autoresolve-add-lead">
        {{
          t(
            askedIn === "slack"
              ? "alerts.autoresolve.add.leadSlack"
              : "alerts.autoresolve.add.lead",
          )
        }}
      </p>
      <p v-if="askedIn === 'runPage'" class="m-0" data-test="alert-autoresolve-add-approval">
        {{ t("autoresolve.approval.onRunPage") }}
      </p>
    </div>

    <OSettingRow
      v-if="blocked === 'noMcps'"
      :label="t('autoresolve.saved.field.connections')"
      :info="t('autoresolve.connectionPicker.whatIsMcp')"
      wide
    >
      <OButton
        v-if="isAdmin"
        variant="outline"
        size="sm-action"
        data-test="alert-autoresolve-add-mcp"
        @click="openToolsets"
      >
        {{ t("autoresolve.goalBox.addConnection") }}
      </OButton>
      <template #note>
        <span data-test="alert-autoresolve-add-state">{{ blockedText }}</span>
      </template>
    </OSettingRow>
    <p
      v-else-if="blocked"
      class="text-text-body m-0 py-2 text-sm"
      data-test="alert-autoresolve-add-state"
    >
      {{ blockedText }}
    </p>

    <OSkeleton
      v-else-if="summary.isPending.value || savedAll.isPending.value"
      class="my-2 h-24 w-full"
      data-test="alert-autoresolve-add-loading"
    />

    <OInlineNotice
      v-else-if="summary.isError.value"
      variant="error"
      wrap
      class="my-2"
      :text="savedRefusal(summary.error.value, t)"
      data-test="alert-autoresolve-add-load-error"
    />

    <template v-else>
      <OSettingRow :label="t('alerts.autoresolve.add.savedLabel')" wide>
        <OSelect
          :model-value="saved?.id"
          :options="savedOptions"
          :aria-label="t('alerts.autoresolve.add.savedLabel')"
          :placeholder="t('alerts.autoresolve.add.savedPlaceholder')"
          :disabled="busy"
          :dropdown-style="DESCRIBED_MENU"
          :option-size="streamRowSize"
          searchable
          clearable
          class="max-w-75 min-w-45 max-md:max-w-none max-md:min-w-0"
          data-test="alert-autoresolve-add-saved"
          @update:model-value="onPickSaved"
        >
          <template #empty>{{ t("alerts.autoresolve.add.savedEmpty") }}</template>
          <template #option="{ option }">
            <span class="flex min-w-0 flex-col gap-0.5">
              <OTruncatedText class="text-compact leading-5 font-medium">{{
                option.label
              }}</OTruncatedText>
              <OTruncatedText class="text-text-secondary text-xs leading-4 font-normal">{{
                option.detail
              }}</OTruncatedText>
            </span>
          </template>
        </OSelect>
        <template #note>
          <span data-test="alert-autoresolve-add-saved-note">{{
            saved
              ? startsText
              : savedOptions.length
                ? t("alerts.autoresolve.add.savedHint")
                : t("alerts.autoresolve.add.savedNone")
          }}</span>
        </template>
      </OSettingRow>

      <OSettingRow
        :label="t('alerts.autoresolve.add.goalLabel')"
        :info="t('alerts.autoresolve.add.goalInfo')"
        fill
        wide
      >
        <OTextarea
          v-model="shownGoal"
          autogrow
          :min-rows="2"
          :max-rows="10"
          :aria-label="t('alerts.autoresolve.add.goalLabel')"
          :placeholder="t('alerts.autoresolve.add.placeholder')"
          :disabled="busy || !!saved"
          data-test="alert-autoresolve-add-goal"
        />
      </OSettingRow>

      <OSettingRow
        :label="t('autoresolve.saved.field.connections')"
        :info="t('autoresolve.connectionPicker.whatIsMcp')"
        wide
      >
        <OSelect
          v-model="shownConnectionIds"
          :options="connectionOptions"
          :aria-label="t('autoresolve.saved.field.connections')"
          :placeholder="t('alerts.autoresolve.add.mcpsPlaceholder')"
          :disabled="busy || !!saved"
          multiple
          searchable
          class="max-w-75 min-w-45 max-md:max-w-none max-md:min-w-0"
          data-test="alert-autoresolve-add-connections"
        />
        <OButton
          v-if="isAdmin && !saved"
          variant="outline"
          size="sm"
          data-test="alert-autoresolve-add-mcp"
          @click="openToolsets"
        >
          {{ t("autoresolve.goalBox.addConnection") }}
        </OButton>
        <template #note>
          <span data-test="alert-autoresolve-add-connections-help">{{
            typed && !saved && !mcpsFit
              ? connectionLimitText(connectionIds.length, maxConnections, t)
              : t("alerts.autoresolve.add.mcpsHint")
          }}</span>
        </template>
      </OSettingRow>

      <OBanner
        v-if="pending && runner"
        variant="warning"
        dense
        class="my-2"
        data-test="alert-autoresolve-add-only-one"
      >
        <span class="wrap-anywhere">
          {{ t("alerts.autoresolve.add.onlyOne", { name: raw(runner.name) }) }}
        </span>
        <template #footer>
          <div class="flex flex-wrap items-center gap-2">
            <OButton
              variant="primary"
              size="sm"
              :disabled="!ready"
              :loading="busy"
              data-test="alert-autoresolve-add-swap-instead"
              @click="swapInstead"
            >
              {{ t("alerts.autoresolve.add.swapInstead") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              :disabled="busy"
              data-test="alert-autoresolve-add-cancel"
              @click="reset"
            >
              {{ t("common.cancel") }}
            </OButton>
          </div>
        </template>
      </OBanner>

      <OInlineNotice
        v-if="refusal"
        variant="error"
        wrap
        class="my-2"
        :text="refusal"
        data-test="alert-autoresolve-add-refusal"
      />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, provide, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import {
  SETTING_ROW_BARE_KEY,
  SETTING_ROW_GRID_KEY,
} from "@/lib/core/SettingRow/OSettingRow.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { streamRowSize } from "@/composables/alerts/useStreamDiscovery";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorStatus,
  DEFAULT_MAX_CONNECTIONS,
  type AutoResolveSaved,
} from "@/services/autoresolve";
import {
  addAutoResolveSavedTriggerMutation,
  autoresolveSavedListQuery,
  autoresolveSummaryQuery,
  createAutoResolveSavedMutation,
  deleteAutoResolveSavedMutation,
  removeAutoResolveSavedTriggerMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  alertAutoResolveBlocked,
  approvalAskedIn,
  attachableSaved,
  incidentRunner,
  linkedAlerts,
  linkForAlert,
  linkStartsText,
  type AlertAutoResolveAddResult,
  type AlertAutoResolvePending,
  type AlertAutoResolvePick,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import {
  alertsList,
  connectionLimitText,
  nameFromGoal,
  noMcpsText,
  savedRefusal,
  toolsetsRoute,
} from "@/utils/autoresolve/autoresolveText";
import { isOrgAdmin } from "@/utils/orgAdmin";

const props = defineProps<{
  alert: AlertAutoResolveTarget;
  /** Says above the fields what an AutoResolve does, for a host with no info button of its own. */
  lead?: boolean;
}>();

const emit = defineEmits<{
  added: [saved: AutoResolveSaved];
}>();

// The alert form's row layout, also where this shows in the alert list's drawer.
provide(SETTING_ROW_BARE_KEY, true);
provide(SETTING_ROW_GRID_KEY, true);

// Room for the MCPs and the other alerts under each name.
const DESCRIBED_MENU = { width: "min(26rem, calc(100vw - 1.5rem))" };

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const orgId = useOrgId();

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const savedAll = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value), { enabled: !!orgId.value }),
);
const attached = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value, props.alert.id), {
    enabled: !!orgId.value && !!props.alert.id,
  }),
);

const blocked = computed(() => alertAutoResolveBlocked(props.alert, summary.data.value));
const askedIn = computed(() => approvalAskedIn(summary.data.value));
const isAdmin = computed(() => isOrgAdmin(store.state));
const blockedText = computed<I18nText | null>(() => {
  switch (blocked.value) {
    case "unsupported":
      return t("alerts.autoresolve.state.unsupported");
    case "region":
      return t("alerts.autoresolve.state.region");
    case "noMcps":
      return isAdmin.value && !summary.data.value?.connections.length
        ? t("alerts.autoresolve.add.noMcpsHint", { one: raw("Kubernetes"), other: raw("GitHub") })
        : noMcpsText(t, false);
    default:
      return null;
  }
});

const offered = computed(() =>
  (summary.data.value?.connections ?? []).filter((c) => c.can_approve && !c.removed),
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const goal = defineModel<string>("goal", { default: "" });
const connectionIds = defineModel<string[]>("connectionIds", { default: () => [] });
/** A saved AutoResolve picked instead of typing one. */
const saved = defineModel<AlertAutoResolvePick | null>("saved", { default: null });

const typed = computed(() => !!goal.value.trim());

// A draft can hold an MCP the org has since lost.
watch(
  () => offered.value.map((c) => c.id),
  (ids) => {
    if (!summary.data.value) return;
    const kept = connectionIds.value.filter((id) => ids.includes(id));
    if (kept.length !== connectionIds.value.length) connectionIds.value = kept;
  },
  { immediate: true },
);

const connectionOptions = computed(() =>
  (saved.value?.connections ?? offered.value).map((c) => ({
    label: raw(c.name),
    value: c.id,
    disabled:
      connectionIds.value.length >= maxConnections.value && !connectionIds.value.includes(c.id),
  })),
);

// A pick shows its own text and MCPs, read-only; what was typed waits under it.
const shownGoal = computed({
  get: () => {
    const id = saved.value?.id;
    return id ? (savedAll.data.value?.find((one) => one.id === id)?.goal ?? "") : goal.value;
  },
  set: (text) => {
    if (!saved.value) goal.value = text;
  },
});
const shownConnectionIds = computed({
  get: () => saved.value?.connections.map((c) => c.id) ?? connectionIds.value,
  set: (ids) => {
    if (!saved.value) connectionIds.value = ids ?? [];
  },
});

const attachable = computed(() =>
  attachableSaved(savedAll.data.value ?? [], summary.data.value, props.alert.id),
);
const savedOptions = computed(() => {
  const options = attachable.value.map((view) => {
    const others = linkedAlerts(view, props.alert.id);
    const mcps = view.connections.map((c) => c.name).join(", ");
    return {
      label: raw(view.name),
      value: view.id,
      detail:
        others.names.length || others.hidden
          ? t("alerts.autoresolve.add.savedDetailAlso", {
              mcps: raw(mcps),
              alerts: alertsList(others, t),
            })
          : raw(mcps),
    };
  });
  // A pick a draft kept stays named even after the person lost it.
  const kept = saved.value;
  if (kept && !options.some((o) => o.value === kept.id)) {
    const mcps = kept.connections.map((c) => c.name).join(", ");
    options.unshift({ label: raw(kept.name), value: kept.id, detail: raw(mcps) });
  }
  return options;
});
const onPickSaved = (id: unknown) => {
  refusal.value = null;
  const view = attachable.value.find((one) => one.id === id);
  saved.value = view
    ? {
        id: view.id,
        name: view.name,
        connections: view.connections.map((c) => ({ id: c.id, name: c.name })),
      }
    : null;
};

const taken = computed(() => (savedAll.data.value ?? []).map((saved) => saved.name));
const name = computed(() => nameFromGoal(props.alert.name, taken.value));
const startsText = computed(() => linkStartsText(null, props.alert, t));

const create = useMutation(() => createAutoResolveSavedMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));
const attach = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));
const discard = useMutation(() => deleteAutoResolveSavedMutation(orgId.value));
const busy = computed(
  () =>
    create.isPending.value ||
    remove.isPending.value ||
    attach.isPending.value ||
    discard.isPending.value,
);
const refusal = ref<I18nText | null>(null);

// DR-7: an alert that opens incidents runs one AutoResolve, so a second one can only replace it.
const runner = computed(() => incidentRunner(attached.data.value ?? [], props.alert));
const mcpsFit = computed(
  () => connectionIds.value.length > 0 && connectionIds.value.length <= maxConnections.value,
);
const pending = computed(() => !blocked.value && (!!saved.value || typed.value));
const ready = computed(() => pending.value && (!!saved.value || mcpsFit.value));
const canAdd = computed(() => ready.value && !runner.value && !busy.value);

const reset = () => {
  saved.value = null;
  goal.value = "";
  connectionIds.value = [];
  refusal.value = null;
};

/** Saves what is typed, linked to `alertId` when given; a refusal is also shown. */
const save = async (alertId: string | null): Promise<AlertAutoResolveAddResult> => {
  try {
    const view = await create.mutateAsync({
      name: name.value,
      goal: goal.value.trim(),
      connection_ids: [...connectionIds.value],
      triggers: alertId ? [{ alert_id: alertId, kind: "alert" as const }] : [],
      from_run_id: null,
    });
    return { saved: view };
  } catch (err) {
    // The name may have been taken since the list was read; a fresh list numbers it for the next try.
    if (autoresolveErrorStatus(err) === 409) void savedAll.refetch();
    const said = savedRefusal(err, t);
    refusal.value = said;
    return { refusal: said };
  }
};

const added = (view: AutoResolveSaved) => {
  if (!saved.value) productAnalytics.track("autoresolve_saved", { from_run: false });
  reset();
  emit("added", view);
};

/** Why what is typed cannot be added as it stands, said at its field; null when it can. */
const problem = (): I18nText | null => {
  if (!pending.value || saved.value) return null;
  return ready.value
    ? null
    : connectionLimitText(connectionIds.value.length, maxConnections.value, t);
};

const add = async (alertId = props.alert.id): Promise<AlertAutoResolveAddResult | null> => {
  if (!pending.value || runner.value || busy.value) return null;
  refusal.value = null;
  const why = problem();
  if (why) return { refusal: why };
  const picked = saved.value;
  if (picked) {
    try {
      const view = await attach.mutateAsync({ id: picked.id, alertId, kind: "alert" });
      added(view);
      return { saved: view };
    } catch (err) {
      const said = savedRefusal(err, t);
      refusal.value = said;
      return { refusal: said };
    }
  }
  const result = await save(alertId);
  if ("saved" in result) added(result.saved);
  return result;
};

/** Puts back a fix typed before, for the person to change and add; an MCP the org lost is left out. */
const fill = (held: Pick<AlertAutoResolvePending, "goal" | "connectionIds">) => {
  saved.value = null;
  goal.value = held.goal;
  const kept = held.connectionIds.filter((id) => offered.value.some((c) => c.id === id));
  if (kept.length) connectionIds.value = kept;
};

// A swap that fails part-way leaves no unattached new AutoResolve behind; the delete is best effort.
const undoSave = async (id: string) => {
  if (!saved.value) await discard.mutateAsync(id).catch(() => undefined);
};

const swapInstead = async () => {
  const old = runner.value;
  const link = old ? linkForAlert(old, props.alert.id) : null;
  if (!old || !link || !ready.value || busy.value) return;
  refusal.value = null;
  const picked = saved.value;
  // The server refuses a second AutoResolve on this alert, so the new one is saved unattached
  // first: a refused save removes nothing.
  const made = picked ? { saved: picked } : await save(null);
  if ("refusal" in made) return;
  const view = made.saved;
  try {
    await remove.mutateAsync({ id: old.id, triggerId: link.id });
  } catch (err) {
    refusal.value = savedRefusal(err, t);
    await undoSave(view.id);
    return;
  }
  try {
    added(await attach.mutateAsync({ id: view.id, alertId: props.alert.id, kind: "alert" }));
  } catch (err) {
    refusal.value = savedRefusal(err, t);
    // The old link is already gone: put it back so the alert keeps an AutoResolve.
    const back = { id: old.id, alertId: props.alert.id, kind: "alert" as const };
    await attach.mutateAsync(back).catch(() => undefined);
    await undoSave(view.id);
  }
};

const openToolsets = () => void router.push(toolsetsRoute(orgId.value));

defineExpose({ add, canAdd, adding: busy, pending, problem, fill, name });
</script>
