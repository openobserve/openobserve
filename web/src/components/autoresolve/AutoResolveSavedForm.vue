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
  <OForm :form="form" class="flex flex-col gap-5" data-test="autoresolve-saved-form">
    <OFormInput
      name="name"
      :label="t('autoresolve.saved.form.name')"
      required
      data-test="autoresolve-saved-form-name"
    />
    <OFormTextarea
      name="goal"
      :label="t('autoresolve.saved.form.goal')"
      :rows="3"
      autogrow
      :max-rows="10"
      required
      data-test="autoresolve-saved-form-goal"
    />
    <AutoResolveConnectionPicker
      name="connection_ids"
      :model-value="chosenIds"
      :connections="connectionOptions"
      :max="maxConnections"
      :label="t('autoresolve.saved.form.connections')"
      :removed-ids="[...learnedRemoved]"
      :loading="mcps.isPending.value"
      :help="connectionsHelp"
      required
      test-prefix="autoresolve-saved-form"
      @update:model-value="setConnections"
    >
      <OInlineNotice
        v-if="removedChosen.length"
        ref="removedLine"
        variant="error"
        wrap
        :text="
          t(
            'autoresolve.saved.connectionsRemoved',
            { mcps: theMcpsStart(removedChosen, t) },
            removedChosen.length,
          )
        "
        data-test="autoresolve-saved-form-connections-removed"
      />
    </AutoResolveConnectionPicker>

    <div
      v-if="nextVersion !== null"
      class="flex flex-col gap-2"
      data-test="autoresolve-saved-form-versions"
    >
      <p class="text-text-secondary m-0 text-sm" data-test="autoresolve-saved-form-version-line">
        {{ t("autoresolve.saved.form.versionLine", { version: nextVersion }) }}
      </p>
      <template v-if="linkedAlerts.length">
        <span class="text-text-label text-sm font-medium">
          {{ t("autoresolve.saved.form.alsoMove") }}
        </span>
        <OFormCheckboxGroup
          name="also_move_alert_ids"
          :aria-label="t('autoresolve.saved.form.alsoMove')"
          data-test="autoresolve-saved-form-also-move"
        >
          <div class="flex flex-col gap-1.5">
            <OCheckbox
              v-for="alert in linkedAlerts"
              :key="alert.id"
              :value="alert.id"
              :label="raw(alert.name)"
              :data-test="`autoresolve-saved-form-also-move-${alert.id}`"
            />
          </div>
        </OFormCheckboxGroup>
      </template>
    </div>

    <div
      class="flex flex-wrap items-center justify-end gap-2"
      data-test="autoresolve-saved-form-actions"
    >
      <OInlineNotice
        v-if="refusal"
        variant="error"
        wrap
        :text="refusal"
        class="min-w-0 flex-1"
        data-test="autoresolve-saved-form-refusal"
      />
      <OButton
        variant="outline"
        size="sm-action"
        data-test="autoresolve-saved-form-cancel"
        @click="emit('cancel')"
      >
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        type="submit"
        data-test="autoresolve-saved-form-save"
      >
        {{ saved ? t("autoresolve.saved.form.saveChanges") : t("autoresolve.saved.form.save") }}
      </OButton>
    </div>
  </OForm>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OFormCheckboxGroup from "@/lib/forms/Checkbox/OFormCheckboxGroup.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import AutoResolveConnectionPicker from "@/components/autoresolve/AutoResolveConnectionPicker.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorConnection,
  autoresolveErrorStatus,
  DEFAULT_MAX_CONNECTIONS,
  type AutoResolveConnectionRef,
  type AutoResolveRun,
  type AutoResolveSaved,
  type AutoResolveSavedEdit,
} from "@/services/autoresolve";
import {
  createAutoResolveSavedMutation,
  updateAutoResolveSavedMutation,
} from "@/services/autoresolve.queries";
import { mcpToolsetsQuery } from "@/services/ai_toolsets.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  connectionLimitText,
  noMcpsText,
  savedRefusal,
  theMcps,
  theMcpsStart,
} from "@/utils/autoresolve/autoresolveText";
import {
  autoresolveSavedDefaults,
  makeAutoResolveSavedSchema,
  removedRunConnections,
  runConnectionRefs,
  type AutoResolveSavedFormValues,
} from "./AutoResolveSavedForm.schema";

const props = withDefaults(
  defineProps<{
    /** The AutoResolve being edited; absent when saving a new one. */
    saved?: AutoResolveSaved | null;
    /** The finished run a new AutoResolve is saved from. */
    fromRun?: AutoResolveRun | null;
    maxConnections?: number;
  }>(),
  {
    saved: null,
    fromRun: null,
    maxConnections: DEFAULT_MAX_CONNECTIONS,
  },
);

const emit = defineEmits<{ saved: [view: AutoResolveSaved]; cancel: [] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const create = useMutation(() => createAutoResolveSavedMutation(orgId.value));
const update = useMutation(() => updateAutoResolveSavedMutation(orgId.value));
const refusal = ref<I18nText | null>(null);

const onSubmit = async (value: AutoResolveSavedFormValues) => {
  refusal.value = null;
  // The server refuses a removed connection with the sentence the red line already shows.
  if (removedChosen.value.length) {
    removedLine.value?.$el?.scrollIntoView?.({ block: "nearest" });
    return;
  }
  const fields = {
    name: value.name.trim(),
    goal: value.goal.trim(),
    connection_ids: [...value.connection_ids],
  };
  try {
    let view: AutoResolveSaved;
    if (props.saved) {
      const ticked = new Set(value.also_move_alert_ids);
      const moved = linkedAlerts.value.map((a) => a.id).filter((id) => ticked.has(id));
      const body: AutoResolveSavedEdit = moved.length
        ? { ...fields, also_move_alert_ids: moved }
        : fields;
      view = await update.mutateAsync({ id: props.saved.id, body });
    } else {
      const fromRunId = props.fromRun?.id ?? null;
      view = await create.mutateAsync({ ...fields, from_run_id: fromRunId });
      productAnalytics.track("autoresolve_saved", { from_run: !!fromRunId });
    }
    emit("saved", view);
  } catch (err) {
    refusal.value = savedRefusal(err, t);
    // The not-MCP 400 names a connection too, so only the removed flag marks it removed.
    const named = autoresolveErrorConnection(err);
    if (autoresolveErrorStatus(err) === 400 && named?.removed === true) {
      learnedRemoved.value.add(named.id);
    }
  }
};

// Saving needs Update on every chosen MCP, so only those are offered.
const mcps = useQuery(() =>
  Object.assign(mcpToolsetsQuery(orgId.value, "update"), { enabled: !!orgId.value }),
);
const learnedRemoved = ref(new Set<string>());

const form = useOForm({
  defaultValues: autoresolveSavedDefaults({ saved: props.saved, run: props.fromRun }),
  schema: makeAutoResolveSavedSchema(t),
  onSubmit,
});
const chosenIds = form.useStore((s) => s.values.connection_ids);

// Without links there is no alert to move, so the next version goes unsaid.
const nextVersion = computed(() =>
  props.saved?.triggers.length ? props.saved.version_n + 1 : null,
);
// One alert can hold two links (it fires, and its incident opens); a tick moves both.
const linkedAlerts = computed(() => {
  const names = new Map<string, string>();
  for (const link of props.saved?.triggers ?? []) {
    if (link.alert_name !== null) names.set(link.alert_id, link.alert_name);
  }
  return [...names].map(([id, name]) => ({ id, name }));
});

// A chosen MCP this person cannot update, or one since removed, stays under its stored name.
const connectionOptions = computed<AutoResolveConnectionRef[]>(() => {
  const all = new Map((mcps.data.value?.mcps ?? []).map((c) => [c.id, { id: c.id, name: c.name }]));
  const stored =
    props.saved?.connections ?? (props.fromRun ? runConnectionRefs(props.fromRun) : []);
  const chosen = new Set(chosenIds.value);
  for (const c of stored) if (chosen.has(c.id) && !all.has(c.id)) all.set(c.id, c);
  return [...all.values()];
});

// A removal learned from a save refusal is said once, by the refusal in the button row.
const removedChosen = computed(() => {
  const removed = new Map(
    connectionOptions.value.filter((c) => c.removed === true).map((c) => [c.id, c.name]),
  );
  return chosenIds.value.flatMap((id) => (removed.has(id) ? [removed.get(id) ?? ""] : []));
});
const removedLine = ref<{ $el?: HTMLElement } | null>(null);
const setConnections = (ids: string[]) => form.setFieldValue("connection_ids", ids);

// Only a new AutoResolve takes the one MCP on offer; an edit or Save as keeps what it was given.
watch(
  () => mcps.data.value?.mcps,
  (list) => {
    if (props.saved || props.fromRun || list?.length !== 1 || chosenIds.value.length) return;
    setConnections([list[0].id]);
  },
  { immediate: true },
);

const notFilledIn = computed(() =>
  !props.saved && props.fromRun ? removedRunConnections(props.fromRun).map((c) => c.name) : [],
);
// Empty is the required field's own error, so only the cap is said here, as the goal box says it.
const connectionsHelp = computed<I18nText>(() => {
  if (mcps.isError.value) return t("autoresolve.saved.form.connectionsFailed");
  if (mcps.data.value?.mcps.length === 0) return noMcpsText(t, mcps.data.value.canCreate);
  if (notFilledIn.value.length) {
    return t(
      "autoresolve.saved.form.connectionsNotFilled",
      { mcps: theMcps(notFilledIn.value, t) },
      notFilledIn.value.length,
    );
  }
  const limit = chosenIds.value.length
    ? connectionLimitText(chosenIds.value.length, props.maxConnections, t)
    : null;
  return limit ?? t("autoresolve.saved.form.connectionsHelp");
});
</script>
