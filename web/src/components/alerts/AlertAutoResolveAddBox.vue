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
    ref="root"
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
      v-else-if="
        summary.isPending.value ||
        savedAll.isPending.value ||
        (!!alert.id && attached.isPending.value)
      "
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
      <div
        v-for="item in items"
        :key="item.index ?? 'new'"
        class="border-border-default not-first:border-t"
      >
        <!-- A new fix is only its fields; a finished one opens under its name. -->
        <AlertAutoResolveDraftRow
          v-if="item.index !== null"
          :name="item.name"
          :mcps="item.mcps"
          :open="item.open"
          :disabled="busy"
          @toggle="toggle(item.index)"
          @remove="removeItem(item.index)"
        />
        <div
          v-if="item.open"
          class="flex flex-col [&>[data-o-setting-row]:first-child]:border-t-0!"
          data-test="alert-autoresolve-add-editor"
        >
          <OSettingRow
            :label="t('alerts.autoresolve.add.goalLabel')"
            :info="t('alerts.autoresolve.add.goalInfo')"
            fill
            wide
          >
            <OTextarea
              v-model="held.goal"
              autogrow
              :min-rows="2"
              :max-rows="10"
              :aria-label="t('alerts.autoresolve.add.goalLabel')"
              :placeholder="t('alerts.autoresolve.add.placeholder')"
              :disabled="busy"
              :error="!!goalError"
              :error-message="goalError"
              data-test="alert-autoresolve-add-goal"
            />
          </OSettingRow>

          <OSettingRow
            :label="t('autoresolve.saved.field.connections')"
            :info="t('autoresolve.connectionPicker.whatIsMcp')"
            wide
          >
            <OSelect
              v-model="held.connectionIds"
              :options="connectionOptions"
              :aria-label="t('autoresolve.saved.field.connections')"
              :placeholder="t('alerts.autoresolve.add.mcpsPlaceholder')"
              :disabled="busy"
              :error="tried && !!mcpsProblem"
              multiple
              searchable
              class="max-w-75 min-w-45 max-md:max-w-none max-md:min-w-0"
              data-test="alert-autoresolve-add-connections"
            />
            <OButton
              v-if="isAdmin"
              variant="outline"
              size="sm"
              data-test="alert-autoresolve-add-mcp"
              @click="openToolsets"
            >
              {{ t("autoresolve.goalBox.addConnection") }}
            </OButton>
            <template #note>
              <span
                :class="tried && mcpsProblem && 'text-input-error-text'"
                data-test="alert-autoresolve-add-connections-help"
                >{{ mcpsProblem ?? t("alerts.autoresolve.add.mcpsHint") }}</span
              >
            </template>
          </OSettingRow>

          <OSettingRow :label="t('alerts.autoresolve.add.nameLabel')" wide>
            <OInput
              v-model="nameField"
              :aria-label="t('alerts.autoresolve.add.nameLabel')"
              :placeholder="t('alerts.autoresolve.add.namePlaceholder')"
              :disabled="busy"
              :error="!!nameError"
              :error-message="nameError"
              class="max-w-75"
              data-test="alert-autoresolve-add-name"
            />
            <template v-if="!nameError" #note>
              <span data-test="alert-autoresolve-add-name-hint">{{
                t("alerts.autoresolve.add.nameHint")
              }}</span>
            </template>
          </OSettingRow>
        </div>
      </div>

      <!-- More fields open only from a press here, so typing never moves anything. -->
      <div class="border-border-default flex flex-wrap items-center gap-2 py-2 not-first:border-t">
        <template v-if="keepsList || !editorOpen">
          <div class="flex shrink-0">
            <OTooltip v-if="addNewWaits && !showsOneOnly" :content="addNewWaits" />
            <OButton
              variant="outline"
              size="sm"
              icon-left="add"
              :disabled="!!addNewWaits || busy"
              focusable-unavailable
              data-test="alert-autoresolve-add-new"
              @click="addNew"
            >
              {{ t("alerts.autoresolve.block.addAnother") }}
              <template #unavailable-reason>{{ addNewWaits }}</template>
            </OButton>
          </div>
          <span class="text-text-secondary text-xs">{{ t("alerts.autoresolve.add.or") }}</span>
        </template>
        <OSelect
          :model-value="held.saved.map((one) => one.id)"
          :options="savedOptions"
          :aria-label="t('alerts.autoresolve.add.savedManyLabel')"
          :placeholder="t('alerts.autoresolve.add.savedPlaceholder')"
          :disabled="busy"
          :dropdown-style="DESCRIBED_MENU"
          :option-size="streamRowSize"
          multiple
          searchable
          class="min-w-45 flex-1"
          data-test="alert-autoresolve-add-saved"
          @update:model-value="onPickSaved"
        >
          <template #empty>{{
            savedAll.data.value?.length
              ? t("alerts.autoresolve.add.savedNoOther")
              : t("alerts.autoresolve.picker.noneTitle")
          }}</template>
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
        <p
          v-if="showsOneOnly && (tooMany || !runner)"
          class="m-0 basis-full text-xs"
          :class="tooMany ? 'text-input-error-text' : 'text-text-secondary'"
          :role="tooMany ? 'alert' : undefined"
          data-test="alert-autoresolve-add-one-only"
        >
          {{ t("alerts.autoresolve.add.oneOnly") }}
        </p>
      </div>

      <OBanner
        v-if="open && runner"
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
              :disabled="!pending"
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
        v-for="(refusal, index) in refusals"
        :key="index"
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
import { computed, nextTick, provide, reactive, ref, toRefs, watch } from "vue";
import { cloneDeep } from "lodash-es";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import {
  SETTING_ROW_BARE_KEY,
  SETTING_ROW_GRID_KEY,
} from "@/lib/core/SettingRow/OSettingRow.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import AlertAutoResolveDraftRow from "@/components/alerts/AlertAutoResolveDraftRow.vue";
import { GOAL_MAX, NAME_MAX } from "@/components/autoresolve/AutoResolveSavedForm.schema";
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
  noAlertAutoResolvePending,
  type AlertAutoResolveDraft,
  type AlertAutoResolveLeft,
  type AlertAutoResolvePending,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import {
  alertsList,
  connectionLimitText,
  noMcpsText,
  savedRefusal,
  toolsetsRoute,
} from "@/utils/autoresolve/autoresolveText";
import { isOrgAdmin } from "@/utils/orgAdmin";

const props = defineProps<{
  alert: AlertAutoResolveTarget;
  /** Says above the fields what an AutoResolve does, for a host with no info button of its own. */
  lead?: boolean;
  /** What a new alert's form kept for it; read once. */
  initial?: AlertAutoResolvePending;
}>();

const emit = defineEmits<{
  added: [saved: AutoResolveSaved];
  change: [held: AlertAutoResolvePending];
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

const root = ref<HTMLElement | null>(null);
// The alert's save writes everything here at once, so it can leave a half-typed fix open with the rest.
const held = reactive<AlertAutoResolvePending>({
  ...noAlertAutoResolvePending(),
  ...cloneDeep(props.initial ?? {}),
});
// A draft stored before several were allowed kept one pick, or null.
if (!Array.isArray(held.saved)) held.saved = held.saved ? [held.saved] : [];
held.name ??= "";
const { goal, connectionIds, editing } = toRefs(held);
watch(held, () => emit("change", cloneDeep(held)));

/** A fix was started: its text or its name is there. */
const typed = computed(() => !!(goal.value.trim() || held.name.trim()));
/** Add or Save was pressed, so what is missing shows as an error. */
const tried = ref(false);
// Stays open once its text is cleared, so the fields never vanish under the person typing.
const expanded = ref(typed.value);

// A draft can hold an MCP the org has since lost.
watch(
  () => offered.value.map((c) => c.id),
  (ids) => {
    if (!summary.data.value) return;
    for (const draft of [held, ...held.written]) {
      const kept = draft.connectionIds.filter((id) => ids.includes(id));
      if (kept.length !== draft.connectionIds.length) draft.connectionIds = kept;
    }
  },
  { immediate: true },
);

const connectionOptions = computed(() =>
  offered.value.map((c) => ({
    label: raw(c.name),
    value: c.id,
    disabled:
      connectionIds.value.length >= maxConnections.value && !connectionIds.value.includes(c.id),
  })),
);
const mcpNames = (draft: AlertAutoResolveDraft) =>
  offered.value.filter((c) => draft.connectionIds.includes(c.id)).map((c) => c.name);

// ── The fix being typed, beside the finished ones ────────────────────────────
// A saved alert's fixes are written at once and show as its rows, so only a new alert keeps a list here.
const keepsList = computed(() => !props.alert.id);
// The first one's fields are open from the start, so a person sees what to write; later ones open on a press.
// A new alert has no attached ones; without an id that query would answer with the org's whole list.
const isFirst = computed(() =>
  keepsList.value ? !held.written.length : !attached.data.value?.length,
);
const editorOpen = computed(
  () => isFirst.value || expanded.value || typed.value || editing.value !== null,
);
/** Every fix in order; the open one shows what its fields hold now. `index` is null for a new one. */
const items = computed(() => {
  const list: { index: number | null; name: I18nText; mcps: string[]; open: boolean }[] =
    held.written.map((draft, index) => {
      const open = index === editing.value;
      const shown = open ? held : draft;
      return { index, name: raw(shown.name.trim() || draft.name), mcps: mcpNames(shown), open };
    });
  if (editorOpen.value && editing.value === null) {
    list.push({ index: null, name: raw(""), mcps: [], open: true });
  }
  return list;
});

const taken = computed(() => [
  ...(savedAll.data.value ?? []).map((one) => one.name),
  ...held.written.filter((_, index) => index !== editing.value).map((one) => one.name),
]);
const nameField = computed({
  get: () => held.name,
  set: (value: string | number | undefined) => (held.name = String(value ?? "")),
});
const name = computed(() => held.name.trim());

const tooLong = (text: string, max: number) =>
  [...text.trim()].length > max ? t("autoresolve.saved.form.tooLong", { max }) : undefined;
const goalProblem = computed(() =>
  goal.value.trim() ? tooLong(goal.value, GOAL_MAX) : t("alerts.autoresolve.add.goalRequired"),
);
const goalError = computed(() =>
  goal.value.trim() || tried.value ? goalProblem.value : undefined,
);
const mcpsFit = computed(
  () => connectionIds.value.length > 0 && connectionIds.value.length <= maxConnections.value,
);
const mcpsProblem = computed(() =>
  typed.value && !mcpsFit.value
    ? connectionLimitText(connectionIds.value.length, maxConnections.value, t)
    : null,
);
const nameProblem = computed(() => {
  if (!name.value) return t("autoresolve.saved.form.nameRequired");
  // While it is being written, the list may already hold this very one.
  if (!busy.value && taken.value.includes(name.value)) return t("alerts.autoresolve.add.nameTaken");
  return tooLong(name.value, NAME_MAX);
});
const nameError = computed(() => (name.value || tried.value ? nameProblem.value : undefined));
const editorProblem = computed<I18nText | null>(
  () => goalProblem.value ?? mcpsProblem.value ?? nameProblem.value ?? null,
);

const closeEditor = () => {
  Object.assign(held, { goal: "", connectionIds: [], name: "", editing: null });
  tried.value = false;
  expanded.value = false;
};
const typedDraft = (): AlertAutoResolveDraft => ({
  goal: goal.value.trim(),
  connectionIds: [...connectionIds.value],
  name: name.value,
});
/** Folds what is typed into the list; false when it cannot stand as it is, which its fields then say. */
const finish = (): boolean => {
  tried.value = true;
  if (editorProblem.value) return false;
  const written = [...held.written];
  written.splice(editing.value ?? written.length, 1, typedDraft());
  held.written = written;
  closeEditor();
  return true;
};
const focusOn = async (selector: string) => {
  await nextTick();
  root.value?.querySelector<HTMLElement>(selector)?.focus();
};
const holdsTyped = () => typed.value || editing.value !== null;
const addNew = () => {
  if (holdsTyped() && !finish()) return;
  tried.value = false;
  expanded.value = true;
  void focusOn('[data-test="alert-autoresolve-add-goal"] textarea');
};
/** Opens a fix, or closes the open one; one that cannot stand as it is stays open and says why. */
const toggle = (index: number) => {
  const closes = index === editing.value;
  if (!holdsTyped()) closeEditor();
  else if (!finish()) return;
  if (!closes) Object.assign(held, cloneDeep(held.written[index]), { editing: index });
};
const removeItem = (index: number) => {
  if (index === editing.value) closeEditor();
  held.written = held.written.filter((_, i) => i !== index);
  if (editing.value !== null && index < editing.value) editing.value -= 1;
  // The pressed button went with its row.
  void focusOn('[data-test="alert-autoresolve-add-new"]');
};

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
  for (const kept of held.saved) {
    if (options.some((o) => o.value === kept.id)) continue;
    const mcps = kept.connections.map((c) => c.name).join(", ");
    options.unshift({ label: raw(kept.name), value: kept.id, detail: raw(mcps) });
  }
  const picked = new Set(held.saved.map((one) => one.id));
  return options.map((o) => ({
    ...o,
    disabled: props.alert.creates_incident && picked.size > 0 && !picked.has(o.value),
  }));
});
const onPickSaved = (value: unknown) => {
  refusals.value = [];
  const ids = Array.isArray(value) ? value : [];
  held.saved = ids.flatMap((id) => {
    const kept = held.saved.find((one) => one.id === id);
    if (kept) return [kept];
    const view = attachable.value.find((one) => one.id === id);
    if (!view) return [];
    const connections = view.connections.map((c) => ({ id: c.id, name: c.name }));
    return [{ id: view.id, name: view.name, connections }];
  });
};

// ── What will be written ─────────────────────────────────────────────────────
const fixCount = computed(
  () => held.written.length + (typed.value && editing.value === null ? 1 : 0),
);
const count = computed(() => fixCount.value + held.saved.length);
const pickCount = computed(() => held.saved.length);
// The server lets an alert that opens incidents start only one.
const tooMany = computed(() => props.alert.creates_incident && count.value > 1);
/** Said from the press or pick that takes the alert's one place, not from what is typed after it. */
const showsOneOnly = computed(
  () =>
    props.alert.creates_incident &&
    (editorOpen.value || held.written.length > 0 || held.saved.length > 0),
);
/** Why another fix cannot be started yet; null when it can. */
const addNewWaits = computed<I18nText | null>(() => {
  if (showsOneOnly.value) return t("alerts.autoresolve.add.oneOnly");
  if (!editorOpen.value) return null;
  return typed.value ? editorProblem.value : t("alerts.autoresolve.add.anotherWaits");
});
/** Something is open or picked, so a host that writes at once offers its Add. */
const open = computed(
  () => !blocked.value && !!summary.data.value && (editorOpen.value || held.saved.length > 0),
);

const create = useMutation(() => createAutoResolveSavedMutation(orgId.value));
const remove = useMutation(() => removeAutoResolveSavedTriggerMutation(orgId.value));
const attach = useMutation(() => addAutoResolveSavedTriggerMutation(orgId.value));
const discard = useMutation(() => deleteAutoResolveSavedMutation(orgId.value));
const busy = ref(false);
const refusals = ref<I18nText[]>([]);

// DR-7: an alert that opens incidents runs one AutoResolve, so a second one can only replace it.
const runner = computed(() => incidentRunner(attached.data.value ?? [], props.alert));
const pending = computed(() => !blocked.value && (count.value > 0 || editing.value !== null));
/** The first closed fix whose MCPs the org has since lost; -1 when there is none. */
const emptied = computed(() =>
  held.written.findIndex((one, index) => index !== editing.value && !one.connectionIds.length),
);
/** Why what is here cannot be written as it stands; null when it can. */
const problem = computed<I18nText | null>(() => {
  if (!pending.value) return null;
  if (tooMany.value) return t("alerts.autoresolve.add.oneOnly");
  const open = typed.value || editing.value !== null ? editorProblem.value : null;
  return open ?? (emptied.value < 0 ? null : t("autoresolve.connectionPicker.chooseOne"));
});
const ready = computed(() => pending.value && !problem.value);
const canAdd = computed(() => ready.value && !runner.value && !busy.value);
/** Something is here to add; a press on Add then says at its field what is still missing. */
const canTry = computed(() => pending.value && !runner.value && !busy.value);

const reset = () => {
  closeEditor();
  held.written = [];
  held.saved = [];
  refusals.value = [];
};

/** Saves one fix, linked to `alertId` when given. */
const save = async (
  draft: AlertAutoResolveDraft,
  alertId: string | null,
): Promise<{ saved: AutoResolveSaved } | { refusal: I18nText }> => {
  try {
    const view = await create.mutateAsync({
      name: draft.name,
      goal: draft.goal,
      connection_ids: [...draft.connectionIds],
      triggers: alertId ? [{ alert_id: alertId, kind: "alert" as const }] : [],
      from_run_id: null,
    });
    productAnalytics.track("autoresolve_saved", { from_run: false });
    return { saved: view };
  } catch (err) {
    // The name may have been taken since the list was read; a fresh list numbers it for the next try.
    if (autoresolveErrorStatus(err) === 409) void savedAll.refetch();
    return { refusal: savedRefusal(err, t) };
  }
};

/** Writes every fix and pick, one after the other; one that is refused does not stop the rest. */
const writeAll = async (alertId: string): Promise<AlertAutoResolveLeft> => {
  const left: AlertAutoResolveLeft = { fixes: [], picks: [] };
  const why = problem.value;
  const fixes = [...held.written];
  const open = holdsTyped() ? typedDraft() : null;
  if (open) fixes.splice(editing.value ?? fixes.length, 1, open);
  for (const draft of fixes) {
    const result = why ? { refusal: why } : await save(draft, alertId);
    if ("saved" in result) emit("added", result.saved);
    else left.fixes.push({ draft, refusal: result.refusal });
  }
  for (const pick of [...held.saved]) {
    try {
      if (why) left.picks.push({ saved: pick, refusal: why });
      else emit("added", await attach.mutateAsync({ id: pick.id, alertId, kind: "alert" }));
    } catch (err) {
      left.picks.push({ saved: pick, refusal: savedRefusal(err, t) });
    }
  }
  // What was refused stays here, the open fix in its fields.
  const refused = left.fixes.map((one) => one.draft);
  if (!open || !refused.includes(open)) closeEditor();
  else {
    editing.value = null;
    expanded.value = true;
  }
  held.written = refused.filter((draft) => draft !== open);
  held.saved = held.saved.filter((pick) => left.picks.some((one) => one.saved.id === pick.id));
  refusals.value = [...new Set([...left.fixes, ...left.picks].map((one) => one.refusal))];
  return left;
};

/** Null when there was nothing to write, or it could not start. */
const add = async (alertId = props.alert.id): Promise<AlertAutoResolveLeft | null> => {
  if (!canTry.value) return null;
  tried.value = true;
  // A saved alert stays on screen, so its fields say what is missing and nothing is written.
  if (props.alert.id && problem.value) return null;
  busy.value = true;
  try {
    return await writeAll(alertId);
  } finally {
    busy.value = false;
  }
};

/** Puts back a fix typed before, for the person to change and add; an MCP the org lost is left out. */
const fill = (draft: AlertAutoResolveDraft) => {
  reset();
  Object.assign(held, {
    goal: draft.goal,
    connectionIds: draft.connectionIds.filter((id) => offered.value.some((c) => c.id === id)),
    name: draft.name,
  });
  expanded.value = true;
};

// A swap that fails part-way leaves no unattached new AutoResolve behind; the delete is best effort.
const undoSave = async (id: string) => {
  if (!held.saved.length) await discard.mutateAsync(id).catch(() => undefined);
};

const swap = async (old: AutoResolveSaved, linkId: string) => {
  // The server refuses a second AutoResolve on this alert, so the new one is saved unattached
  // first: a refused save removes nothing.
  const pick = held.saved[0];
  const made = pick ? { saved: pick } : await save(typedDraft(), null);
  if ("refusal" in made) {
    refusals.value = [made.refusal];
    return;
  }
  const { id } = made.saved;
  try {
    await remove.mutateAsync({ id: old.id, triggerId: linkId });
  } catch (err) {
    refusals.value = [savedRefusal(err, t)];
    await undoSave(id);
    return;
  }
  try {
    const view = await attach.mutateAsync({ id, alertId: props.alert.id, kind: "alert" });
    reset();
    emit("added", view);
  } catch (err) {
    refusals.value = [savedRefusal(err, t)];
    // The old link is already gone: put it back so the alert keeps an AutoResolve.
    const back = { id: old.id, alertId: props.alert.id, kind: "alert" as const };
    await attach.mutateAsync(back).catch(() => undefined);
    await undoSave(id);
  }
};
const swapInstead = async () => {
  const old = runner.value;
  const link = old ? linkForAlert(old, props.alert.id) : null;
  tried.value = true;
  if (!old || !link || !ready.value || busy.value) return;
  busy.value = true;
  refusals.value = [];
  try {
    await swap(old, link.id);
  } finally {
    busy.value = false;
  }
};

/** A Save is held while something here cannot be written; its fields then say why. */
const holdsSave = (): boolean => {
  // With the MCPs unread there are no fields to correct, so the save goes on and the edit page says what is left.
  if (!problem.value || summary.isError.value) return false;
  if (emptied.value >= 0 && !(holdsTyped() && editorProblem.value)) toggle(emptied.value);
  tried.value = true;
  return true;
};

/** The one AutoResolve a save writes, by name. */
const onlyName = computed(
  () => held.saved[0]?.name ?? held.written[0]?.name ?? (typed.value ? name.value : ""),
);

const openToolsets = () => void router.push(toolsetsRoute(orgId.value));

defineExpose({
  add,
  canAdd,
  canTry,
  open,
  adding: busy,
  pending,
  pickCount,
  count,
  holdsSave,
  fill,
  onlyName,
});
</script>
