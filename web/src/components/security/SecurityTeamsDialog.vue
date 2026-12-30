<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { CaseAssignee } from "@/services/securityCases";
import { saveSecurityTeamsMutation, securityTeamsQuery } from "@/services/securityCases.queries";
import { MAX_TEAMS, makeTeamsSchema, type TeamsValues } from "./SecurityTeamsDialog.schema";

const props = defineProps<{
  open: boolean;
  assignees: CaseAssignee[];
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const store = useStore();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const FORM_ID = "security-teams-form";
const teams = useQuery(() => ({
  ...securityTeamsQuery(org.value),
  enabled: props.open && !!org.value,
}));
const save = useMutation(() => saveSecurityTeamsMutation(org.value));
const saveError = ref<I18nText | null>(null);

const form = useOForm<TeamsValues>({
  defaultValues: { teams: [] },
  schema: makeTeamsSchema(t),
  validateOn: "leave",
  onSubmit: async (value) => {
    saveError.value = null;
    try {
      await save.mutateAsync(
        value.teams.map((team) => ({ id: team.id, name: team.name.trim(), members: team.members })),
      );
    } catch (err) {
      const data = (err as { response?: { data?: { message?: string } } })?.response?.data;
      saveError.value = raw(data?.message) || t("siem.queue.teams.saveFailed");
      return;
    }
    toast({ variant: "success", message: t("siem.queue.teams.saved") });
    emit("update:open", false);
  },
});
const values = form.useStore((state) => state.values);
watch(
  () => [props.open, teams.data.value] as const,
  ([open, loaded]) => {
    if (!open || !loaded) return;
    saveError.value = null;
    form.reset({ teams: loaded.map((team) => ({ ...team, members: [...team.members] })) });
  },
  { immediate: true },
);
const memberOptions = computed(() =>
  props.assignees.map((a) => ({
    label: raw([a.first_name, a.last_name].filter(Boolean).join(" ") || a.email),
    value: a.email,
  })),
);
const addTeam = () => {
  if (values.value.teams.length >= MAX_TEAMS) return;
  form.setFieldValue("teams", [...values.value.teams, { id: "", name: "", members: [] }]);
};
const removeTeam = (position: number) => {
  form.setFieldValue(
    "teams",
    values.value.teams.filter((_, i) => i !== position),
  );
};
</script>

<template>
  <ODialog
    :open="open"
    size="md"
    :title="t('siem.queue.teams.title')"
    :sub-title="t('siem.queue.teams.hint')"
    :form-id="FORM_ID"
    :primary-button-label="t('siem.queue.teams.save')"
    :primary-button-disabled="!teams.data.value"
    :secondary-button-label="t('siem.cases.close.cancel')"
    data-test="security-teams-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-4">
      <OBanner
        v-if="saveError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-teams-save-error"
        >{{ saveError }}</OBanner
      >
      <OBanner
        v-if="!teams.data.value && teams.isError.value"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-teams-load-error"
      >
        {{ t("siem.queue.teams.loadFailed") }}
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="refresh"
            :loading="teams.isFetching.value"
            data-test="security-teams-retry"
            @click="teams.refetch()"
            >{{ t("common.retry") }}</OButton
          >
        </template>
      </OBanner>
      <div v-else-if="!teams.data.value" class="flex justify-center py-6">
        <OSpinner />
      </div>
      <OForm v-else :id="FORM_ID" :form="form" class="flex flex-col gap-5">
        <span
          v-if="!values.teams.length"
          class="text-text-secondary text-sm"
          data-test="security-teams-empty"
          >{{ t("siem.queue.teams.empty") }}</span
        >
        <div
          v-for="(_, position) in values.teams"
          :key="position"
          class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] items-start gap-2 max-md:grid-cols-[minmax(0,1fr)_auto]"
          :data-test="`security-team-${position}`"
        >
          <OFormInput
            :name="`teams[${position}].name`"
            :aria-label="t('siem.queue.teams.name')"
            :placeholder="t('siem.queue.teams.namePlaceholder')"
            :data-test="`security-team-${position}-name`"
          />
          <OFormSelect
            :name="`teams[${position}].members`"
            :aria-label="t('siem.queue.teams.members')"
            :placeholder="t('siem.queue.teams.membersPlaceholder')"
            :options="memberOptions"
            multiple
            class="max-md:col-start-1"
            :data-test="`security-team-${position}-members`"
          />
          <OButton
            variant="ghost-destructive"
            size="icon-sm"
            icon-left="delete"
            class="max-md:col-start-2 max-md:row-start-1"
            :aria-label="t('siem.queue.teams.remove')"
            :data-test="`security-team-${position}-remove`"
            @click="removeTeam(position)"
          />
        </div>
        <OButton
          v-if="values.teams.length < MAX_TEAMS"
          variant="dashed"
          size="sm-action"
          icon-left="add"
          class="self-start"
          data-test="security-teams-add"
          @click="addTeam"
          >{{ t("siem.queue.teams.add") }}</OButton
        >
      </OForm>
    </div>
  </ODialog>
</template>
