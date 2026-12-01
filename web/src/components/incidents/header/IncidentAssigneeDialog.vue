<template>
  <ODialog :open="true" size="sm" :title="title" @update:open="!$event && emit('close')">
    <div v-if="users.isError.value" class="flex items-center gap-2" role="status">
      {{ t("alerts.incidents.owner.peopleFailed") }}
      <OButton variant="link" size="sm" @click="users.refetch()">
        {{ t("alerts.incidents.v2.retry") }}
      </OButton>
    </div>
    <OnCallMemberPicker
      v-else
      v-model="selected"
      single
      :options="options"
      :aria-label="title"
      :placeholder="t('alerts.incidents.owner.selectPerson')"
      data-test="incident-assignee-picker"
    />
    <template #footer>
      <div class="flex justify-end gap-2">
        <OButton variant="ghost" @click="emit('close')">{{ t("common.cancel") }}</OButton>
        <OButton
          variant="primary"
          :disabled="!selected.length || users.isPending.value || users.isError.value"
          :loading="saving"
          data-test="incident-assignee-save"
          @click="save"
        >
          {{ t("common.save") }}
        </OButton>
      </div>
    </template>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OnCallMemberPicker from "@/components/oncall/OnCallMemberPicker.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { orgUsersQuery } from "@/services/users.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";

const props = defineProps<{
  org: string;
  title: I18nText;
  initial?: string | null;
  saving?: boolean;
}>();
const emit = defineEmits<{ close: []; save: [email: string] }>();
const { t } = useI18nTyped();
const { optionOf } = useOrgUserNames();
const users = useQuery(() => orgUsersQuery(props.org));
const unassigned = "#unassigned";
const options = computed(() => {
  const people: { email: string }[] = users.data.value ?? [];
  return [
    { value: unassigned, label: t("alerts.incidents.owner.none") },
    ...people.map(({ email }) => optionOf(email)),
  ];
});
const selected = ref(props.initial ? [props.initial] : []);
function save() {
  const email = selected.value[0];
  if (email) emit("save", email === unassigned ? "" : email);
}
</script>
