<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OForm
    v-slot="{ isSubmitting }"
    :id="formId"
    class="flex flex-col gap-3"
    :default-values="defaults"
    :schema="schema"
    @submit="save"
  >
    <template v-if="mode !== 'accept'">
      <OFormInput
        name="title"
        :label="t('alerts.incidents.review.actions.title')"
        required
        autofocus
      />
      <div class="grid grid-cols-2 gap-2">
        <OFormSelect
          name="kind"
          :label="t('alerts.incidents.review.actions.type')"
          :options="kinds"
        />
        <OFormSelect
          name="priority"
          :label="t('alerts.incidents.review.actions.priority')"
          :options="actionPriorities"
        />
      </div>
      <OFormTextarea name="detail" :label="t('alerts.incidents.review.actions.detail')" :rows="2" />
    </template>
    <template v-if="mode !== 'accept' || !assigned">
      <OFormInput
        name="ownerEmail"
        type="email"
        :label="t('alerts.incidents.review.actions.owner')"
      />
      <OFormSelect
        v-if="teamOptions.length"
        name="ownerTeam"
        :label="t('alerts.incidents.review.actions.ownerTeam')"
        :options="teamOptions"
        clearable
        searchable
      />
    </template>
    <OFormInput
      v-if="mode !== 'accept' || !originalDue"
      name="due"
      type="date"
      :label="t('alerts.incidents.review.actions.due', { zone })"
      :required="requiresAssignment"
    />
    <template v-if="mode === 'edit'">
      <OFormSelect
        v-if="stateOptions.length > 1"
        name="state"
        :label="t('alerts.incidents.review.actions.state')"
        :options="stateOptions"
      />
      <OFormTextarea
        v-if="item?.state === 'in_progress' || item?.state === 'done'"
        name="proof"
        :label="t('alerts.incidents.review.actions.proof')"
        :rows="2"
      />
    </template>
    <slot />
    <div v-if="!formId" class="flex justify-end gap-2">
      <OButton variant="outline" size="sm-action" @click="$emit('cancel')">
        {{ t("common.cancel") }}
      </OButton>
      <OButton variant="primary" size="sm-action" type="submit" :loading="isSubmitting">
        {{ mode === "accept" ? t("alerts.incidents.review.actions.accept") : t("common.save") }}
      </OButton>
    </div>
  </OForm>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { DateTime } from "luxon";
import type { ActionItem, ActionItemState } from "@/ts/interfaces/incidentReview";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import OButton from "@/lib/core/Button/OButton.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import {
  actionItemSchema,
  actionKinds,
  actionPriorities,
  type ActionItemForm,
} from "./ReviewActionItemForm.schema";

const props = defineProps<{
  mode: "add" | "edit" | "accept";
  item?: ActionItem;
  formId?: string;
  timezone: string;
  teamOptions: SelectOption[];
  submit: (value: ActionItemForm, due: number | null) => Promise<void>;
}>();
defineEmits<{ cancel: [] }>();

const { t } = useI18nTyped();
const requiresAssignment =
  props.mode === "accept" || (!!props.item && props.item.state !== "proposed");
const schema = actionItemSchema(t, requiresAssignment);
const originalDue =
  (props.mode === "accept" ? props.item?.suggested_due_at : undefined) ?? props.item?.due_at;
const originalDate =
  originalDue == null
    ? ""
    : (DateTime.fromMillis(originalDue / 1_000, { zone: props.timezone }).toISODate() ?? "");
const defaults: ActionItemForm = {
  title: props.item?.title ?? "",
  kind: props.item?.kind ?? "investigate",
  priority: props.item?.priority ?? "P3",
  ownerEmail:
    (props.mode === "accept" ? props.item?.suggested_owner_email : undefined) ??
    props.item?.owner_email ??
    "",
  ownerTeam: props.item?.owner_team_id ?? null,
  due: originalDate,
  state: props.item?.state ?? "proposed",
  proof: props.item?.done_proof ?? "",
  detail: props.item?.detail ?? "",
};
const assigned = Boolean(defaults.ownerEmail || defaults.ownerTeam);
const zone = computed(
  () => incidentZoneLabel(DateTime.now().setZone(props.timezone), t) ?? props.timezone,
);
const transitions: Record<ActionItemState, readonly ActionItemState[]> = {
  proposed: [],
  open: ["in_progress"],
  in_progress: ["done", "wont_do"],
  done: [],
  wont_do: [],
};
const kinds = actionKinds.map((value) => ({
  value,
  label: t(`alerts.incidents.review.actions.kinds.${value}`),
}));
const stateOptions = [defaults.state, ...transitions[defaults.state]].map((value) => ({
  value,
  label: t(`alerts.incidents.review.actions.states.${value}`),
}));
const teamOptions = computed(() => {
  const team = props.item?.owner_team_id;
  if (!team || props.teamOptions.some((option) => option.value === team)) return props.teamOptions;
  return [...props.teamOptions, { value: team, label: raw(team) }];
});

async function save(value: ActionItemForm) {
  let due: number | null = null;
  if (value.due) {
    due =
      value.due === originalDate && originalDue != null
        ? originalDue
        : DateTime.fromISO(value.due, { zone: props.timezone }).endOf("day").toMillis() * 1_000;
  }
  await props.submit(value, due);
}
</script>
