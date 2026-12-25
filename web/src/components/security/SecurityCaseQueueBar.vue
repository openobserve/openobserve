<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormCheckbox from "@/lib/forms/Checkbox/OFormCheckbox.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import type { QueueSort, QueueView, SecurityTeam, SlaState } from "@/services/securityCases";
import { BUILTIN_VIEW_KEYS, MY_TEAMS, NO_TEAM, SLA_STATES } from "@/utils/security/caseQueue";
import { makeQueueViewSchema, type QueueViewValues } from "./SecurityCaseQueueViewDialog.schema";

const props = defineProps<{
  views: QueueView[];
  teams: SecurityTeam[];
  team: string[];
  sla: SlaState[];
  sort: QueueSort;
  /** The view whose filters are on screen. */
  activeId?: string | null;
  user: string;
  canSave: boolean;
  canAdmin: boolean;
  /** Resolves true once the server stored the view. */
  saveView: (values: { name: string; shared: boolean }) => Promise<boolean>;
  saveError?: I18nText | null;
}>();
const emit = defineEmits<{
  "update:team": [team: string[]];
  "update:sla": [sla: SlaState[]];
  "update:sort": [sort: QueueSort];
  apply: [view: QueueView];
  remove: [view: QueueView];
}>();

const { t } = useI18nTyped();
const FORM_ID = "security-case-queue-view-form";
const schema = makeQueueViewSchema(t);
const saveOpen = ref(false);
const defaults: QueueViewValues = { name: "", shared: false };

const viewName = (v: QueueView) =>
  BUILTIN_VIEW_KEYS[v.id] ? t(BUILTIN_VIEW_KEYS[v.id]) : raw(v.name);
const active = computed(() => props.views.find((v) => v.id === props.activeId));
const triggerLabel = computed(() =>
  active.value ? viewName(active.value) : t("siem.queue.views.label"),
);
const builtins = computed(() => props.views.filter((v) => v.builtin));
const own = computed(() => props.views.filter((v) => !v.builtin && v.owner === props.user));
const shared = computed(() => props.views.filter((v) => !v.builtin && v.owner !== props.user));
const removable = computed(
  () =>
    !!active.value &&
    !active.value.builtin &&
    (active.value.owner === props.user || (active.value.shared && props.canAdmin)),
);
const teamOptions = computed(() => [
  { label: t("siem.queue.filter.myTeams"), value: MY_TEAMS },
  { label: t("siem.queue.filter.noTeam"), value: NO_TEAM },
  ...props.teams.map((team) => ({ label: raw(team.name), value: team.id })),
]);
const slaOptions = computed(() =>
  SLA_STATES.map((s) => ({ label: t(`siem.queue.sla.state.${s}`), value: s })),
);
const sortOptions = computed(() => [
  { label: t("siem.queue.sort.activity"), value: "activity" },
  { label: t("siem.queue.sort.sla"), value: "sla" },
]);

async function onSubmit(value: QueueViewValues) {
  const parsed = schema.parse(value);
  if (await props.saveView(parsed)) saveOpen.value = false;
}
</script>

<template>
  <div class="contents" data-test="security-case-queue-bar">
    <ODropdown align="start">
      <template #trigger>
        <OButton
          variant="outline"
          size="sm"
          icon-left="bookmark"
          class="shrink-0"
          data-test="security-case-queue-views"
          >{{ triggerLabel }}</OButton
        >
      </template>
      <ODropdownGroup :label="t('siem.queue.views.builtin')">
        <ODropdownItem
          v-for="v in builtins"
          :key="v.id"
          :icon-left="v.id === activeId ? 'check' : undefined"
          :data-test="`security-case-queue-view-${v.id}`"
          @select="emit('apply', v)"
          >{{ viewName(v) }}</ODropdownItem
        >
      </ODropdownGroup>
      <ODropdownGroup v-if="own.length" :label="t('siem.queue.views.mine')">
        <ODropdownItem
          v-for="v in own"
          :key="v.id"
          :icon-left="v.id === activeId ? 'check' : undefined"
          :data-test="`security-case-queue-view-${v.id}`"
          @select="emit('apply', v)"
          >{{ viewName(v) }}</ODropdownItem
        >
      </ODropdownGroup>
      <ODropdownGroup v-if="shared.length" :label="t('siem.queue.views.shared')">
        <ODropdownItem
          v-for="v in shared"
          :key="v.id"
          :icon-left="v.id === activeId ? 'check' : undefined"
          :data-test="`security-case-queue-view-${v.id}`"
          @select="emit('apply', v)"
          >{{ viewName(v) }}</ODropdownItem
        >
      </ODropdownGroup>
      <template v-if="canSave">
        <ODropdownSeparator />
        <ODropdownItem
          icon-left="save"
          data-test="security-case-queue-view-save"
          @select="saveOpen = true"
          >{{ t("siem.queue.views.save") }}</ODropdownItem
        >
        <ODropdownItem
          v-if="removable && active"
          icon-left="delete"
          variant="destructive"
          data-test="security-case-queue-view-delete"
          @select="emit('remove', active)"
          >{{ t("siem.queue.views.delete") }}</ODropdownItem
        >
      </template>
    </ODropdown>
    <div class="w-44 shrink-0 max-md:w-full">
      <OSelect
        :aria-label="t('siem.queue.filter.team')"
        :model-value="team"
        :options="teamOptions"
        :placeholder="t('siem.queue.filter.anyTeam')"
        multiple
        clearable
        size="sm"
        data-test="security-case-queue-team"
        @update:model-value="
          (v: unknown) => emit('update:team', Array.isArray(v) ? v.map(String) : [])
        "
      />
    </div>
    <div class="w-40 shrink-0 max-md:w-full">
      <OSelect
        :aria-label="t('siem.queue.filter.sla')"
        :model-value="sla"
        :options="slaOptions"
        :placeholder="t('siem.queue.filter.anySla')"
        multiple
        clearable
        size="sm"
        data-test="security-case-queue-sla"
        @update:model-value="
          (v: unknown) => emit('update:sla', Array.isArray(v) ? (v as SlaState[]) : [])
        "
      />
    </div>
    <div class="w-40 shrink-0 max-md:w-full">
      <OSelect
        :aria-label="t('siem.queue.sort.label')"
        :model-value="sort"
        :options="sortOptions"
        size="sm"
        data-test="security-case-queue-sort"
        @update:model-value="(v: unknown) => emit('update:sort', v === 'sla' ? 'sla' : 'activity')"
      />
    </div>
    <ODialog
      :open="saveOpen"
      size="sm"
      :title="t('siem.queue.views.saveTitle')"
      :sub-title="t('siem.queue.views.saveHint')"
      :form-id="FORM_ID"
      :primary-button-label="t('siem.queue.views.saveSubmit')"
      :secondary-button-label="t('siem.cases.close.cancel')"
      data-test="security-case-queue-view-dialog"
      @update:open="saveOpen = $event"
      @click:secondary="saveOpen = false"
    >
      <div class="flex flex-col gap-4">
        <OBanner
          v-if="saveError"
          variant="error-soft"
          icon="error-outline"
          dense
          data-test="security-case-queue-view-error"
          >{{ saveError }}</OBanner
        >
        <OForm
          v-if="saveOpen"
          :id="FORM_ID"
          :schema="schema"
          :default-values="defaults"
          class="flex flex-col gap-5"
          @submit="onSubmit"
        >
          <OFormInput
            name="name"
            :label="t('siem.queue.views.name')"
            required
            data-test="security-case-queue-view-name"
          />
          <OFormCheckbox
            name="shared"
            :label="t('siem.queue.views.shareWithOrg')"
            data-test="security-case-queue-view-shared"
          />
        </OForm>
      </div>
    </ODialog>
  </div>
</template>
