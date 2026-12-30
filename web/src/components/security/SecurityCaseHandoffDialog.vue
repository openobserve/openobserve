<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import type { CaseAssignee, CaseHandoff, SecurityTeam } from "@/services/securityCases";
import { makeCaseHandoffSchema, type CaseHandoffValues } from "./SecurityCaseHandoffDialog.schema";

const props = defineProps<{
  open: boolean;
  /** The case's owners now; the note becomes required once either moves to someone else. */
  current: { assigned_to?: string | null; team?: string | null };
  /** An analyst already picked elsewhere, offered in place of the current one. */
  preset?: string | null;
  assignees: CaseAssignee[];
  teams: SecurityTeam[];
  /** Resolves true once the server took the handoff. */
  handOff: (body: CaseHandoff) => Promise<boolean>;
  error?: I18nText | null;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-case-handoff-form";
const schema = computed(() => makeCaseHandoffSchema(t, props.current));
const defaults = computed<CaseHandoffValues>(() => ({
  assigned_to: props.preset ?? props.current.assigned_to ?? "",
  team: props.current.team ?? "",
  note: "",
}));
const assigneeOptions = computed(() => [
  { label: t("siem.queue.handoff.nobody"), value: "" },
  ...props.assignees.map((a) => ({
    label: raw([a.first_name, a.last_name].filter(Boolean).join(" ") || a.email),
    value: a.email,
  })),
]);
const teamOptions = computed(() => [
  { label: t("siem.queue.handoff.noTeam"), value: "" },
  ...props.teams.map((team) => ({ label: raw(team.name), value: team.id })),
]);

async function onSubmit(value: CaseHandoffValues) {
  const parsed = schema.value.parse(value);
  const body: CaseHandoff = {};
  if (parsed.assigned_to !== (props.current.assigned_to ?? ""))
    body.assigned_to = parsed.assigned_to;
  if (parsed.team !== (props.current.team ?? "")) body.team = parsed.team;
  if (parsed.note) body.note = parsed.note;
  if (await props.handOff(body)) emit("update:open", false);
}
</script>

<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('siem.queue.handoff.title')"
    :sub-title="t('siem.queue.handoff.hint')"
    :form-id="FORM_ID"
    :primary-button-label="t('siem.queue.handoff.submit')"
    :secondary-button-label="t('siem.cases.close.cancel')"
    data-test="security-case-handoff-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-4">
      <OBanner
        v-if="error"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-case-handoff-error"
        >{{ error }}</OBanner
      >
      <OForm
        v-if="open"
        :id="FORM_ID"
        :schema="schema"
        :default-values="defaults"
        class="flex flex-col gap-5"
        @submit="onSubmit"
      >
        <OFormSelect
          name="assigned_to"
          :label="t('siem.queue.handoff.analyst')"
          :options="assigneeOptions"
          data-test="security-case-handoff-analyst"
        />
        <OFormSelect
          name="team"
          :label="t('siem.queue.handoff.team')"
          :options="teamOptions"
          data-test="security-case-handoff-team"
        />
        <OFormTextarea
          name="note"
          :label="t('siem.queue.handoff.note')"
          :placeholder="t('siem.queue.handoff.notePlaceholder')"
          :rows="3"
          data-test="security-case-handoff-note"
        />
      </OForm>
    </div>
  </ODialog>
</template>
