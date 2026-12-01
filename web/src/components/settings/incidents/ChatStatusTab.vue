<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OFormSection
    v-if="chat || denied"
    class="mb-4 max-w-250"
    variant="plain"
    :title="t('settings.incidents.slack.title')"
    :description="t('settings.incidents.slack.description')"
  >
    <div class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-3">
        <OSwitch
          :model-value="chat?.enabled"
          :label="t('settings.incidents.slack.channelPerIncident')"
          :disabled="locked"
          size="sm"
          @update:model-value="setChatEnabled"
        />
        <span class="text-text-heading text-sm">{{ t("settings.incidents.slack.onFor") }}</span>
        <OCheckboxGroup
          :model-value="chat?.severities"
          :aria-label="t('settings.incidents.slack.onFor')"
          :disabled="locked"
          @update:model-value="setChatSeverities"
        >
          <div class="flex flex-wrap items-center gap-2">
            <OCheckbox
              v-for="severity in severities"
              :key="severity"
              :value="severity"
              :aria-label="severity"
            >
              <template #label>
                <OTag type="incidentPriority" :value="severity" size="sm" />
              </template>
            </OCheckbox>
          </div>
        </OCheckboxGroup>
        <div v-if="slack" class="ms-auto flex flex-wrap items-center gap-2">
          <OBadge :variant="healthVariants[slack.state]" size="sm" dot>
            {{ t(`settings.incidents.slack.health.${slack.state}`) }}
          </OBadge>
          <span v-if="slack.archived_channels" class="text-text-secondary text-xs">
            {{ t("settings.incidents.slack.archivedChannels", slack.archived_channels) }}
          </span>
        </div>
      </div>
      <p v-if="invalidChatSeverities" role="alert" class="text-input-error-text text-xs">
        {{ t("settings.incidents.slack.severityRequired") }}
      </p>
      <OBanner
        v-if="slack?.state === 'waiting_approval'"
        variant="warning"
        icon="warning"
        :content="t('settings.incidents.slack.approvalHelp')"
        dense
        inline-actions
      >
        <template v-if="slack.approve_url && !readOnly" #actions>
          <OButton
            as="a"
            variant="outline"
            size="xs"
            icon-left="open-in-new"
            :href="slack.approve_url"
            target="_blank"
            rel="noopener"
          >
            {{ t("settings.incidents.slack.approve") }}
          </OButton>
        </template>
      </OBanner>
      <div class="grid items-start gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <label :for="patternId" class="text-text-secondary text-sm md:pt-1.5">
          {{ t("settings.incidents.slack.name") }}
        </label>
        <div class="flex flex-wrap items-start gap-2">
          <OInput
            :id="patternId"
            class="w-60 max-w-full font-mono"
            size="sm"
            :model-value="chat?.pattern"
            :disabled="locked"
            :error="invalidChatPattern"
            :error-message="
              t('settings.incidents.slack.invalidName', {
                numberToken: '{number}',
                slugToken: '{slug}',
                limit: channelNameLimit,
              })
            "
            @update:model-value="setChatPattern"
          />
          <span v-if="chatPreview" class="text-text-secondary text-xs wrap-anywhere md:pt-2">
            {{ chatPreview }}
          </span>
        </div>
      </div>
      <div class="grid items-start gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <span class="text-text-secondary text-sm md:pt-1.5">
          {{ t("settings.incidents.slack.visibility") }}
        </span>
        <div class="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div class="flex flex-wrap items-center gap-2">
            <OToggleGroup
              :model-value="chat?.visibility"
              :aria-label="t('settings.incidents.slack.visibility')"
              :disabled="locked"
              @update:model-value="setChatVisibility"
            >
              <OToggleGroupItem value="public" size="sm">
                {{ t("settings.incidents.slack.public") }}
              </OToggleGroupItem>
              <OToggleGroupItem value="private" size="sm">
                {{ t("settings.incidents.slack.private") }}
              </OToggleGroupItem>
            </OToggleGroup>
            <span class="text-text-secondary text-xs">
              {{ t("settings.incidents.slack.securityVisibility") }}
            </span>
          </div>
          <div class="flex items-start gap-2">
            <label :for="archiveId" class="text-text-secondary pt-1.5 text-sm">
              {{ t("settings.incidents.slack.archiveAfter") }}
            </label>
            <OInput
              :id="archiveId"
              class="w-20"
              size="sm"
              type="number"
              :min="0"
              :max="90"
              :step="1"
              :model-value="chat?.archiveDays"
              :disabled="locked"
              :error="invalidChatArchiveDays"
              :aria-describedby="invalidChatArchiveDays ? archiveErrorId : undefined"
              @update:model-value="setChatArchiveDays"
            />
            <span class="text-text-secondary pt-1.5 text-sm">
              {{ t("settings.incidents.slack.days") }}
            </span>
          </div>
        </div>
        <p
          v-if="invalidChatArchiveDays"
          :id="archiveErrorId"
          role="alert"
          class="text-input-error-text text-xs md:col-start-2"
        >
          {{ t("settings.incidents.slack.invalidArchiveDays") }}
        </p>
      </div>
    </div>
  </OFormSection>
  <OFormSection
    class="max-w-250"
    variant="plain"
    :title="t('settings.incidents.statusPage.title')"
    :description="t('settings.incidents.statusPage.description')"
  >
    <OEmptyState
      v-if="settingsQuery.isError.value && !draft"
      size="compact"
      :title="
        t(denied ? 'settings.incidents.settingsDenied' : 'settings.incidents.statusPage.loadError')
      "
    >
      <template v-if="!denied" #actions>
        <OButton variant="outline" size="sm" @click="settingsQuery.refetch()">
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </template>
    </OEmptyState>
    <p v-else-if="!draft" role="status" class="text-text-secondary text-sm">
      {{ t("settings.incidents.loading") }}
    </p>
    <div v-else class="flex flex-col gap-4">
      <div class="grid items-center gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <span class="text-text-secondary text-sm">{{
          t("settings.incidents.statusPage.page")
        }}</span>
        <div class="flex flex-wrap items-center gap-2">
          <OSelect
            class="max-w-75"
            size="sm"
            :model-value="draft.pageId"
            :options="pageOptions"
            :aria-label="t('settings.incidents.statusPage.page')"
            :placeholder="t('settings.incidents.statusPage.noPage')"
            :disabled="locked || !pagesQuery.data.value"
            @update:model-value="setPage"
          />
          <span v-if="pagesQuery.isPending.value" role="status" class="text-text-secondary text-xs">
            {{ t("settings.incidents.loading") }}
          </span>
          <template v-else-if="pagesQuery.isError.value">
            <span role="alert" class="text-status-error-text text-xs">
              {{ t("settings.incidents.statusPage.pagesError") }}
            </span>
            <OButton variant="ghost" size="sm" @click="pagesQuery.refetch()">
              {{ t("alerts.incidents.v2.retry") }}
            </OButton>
          </template>
        </div>
      </div>
      <div class="grid gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <span class="text-text-secondary text-sm">{{
          t("settings.incidents.statusPage.publish")
        }}</span>
        <div class="flex min-w-0 flex-col gap-3">
          <ORadioGroup
            :model-value="draft.mode"
            @update:model-value="setMode"
            :aria-label="t('settings.incidents.statusPage.publish')"
            :disabled="locked"
            orientation="horizontal"
            class="max-lg:flex-col"
          >
            <ORadio value="ask" variant="card" class="min-w-0 flex-1">
              <template #label>
                <span>{{ t("settings.incidents.statusPage.ask") }}</span>
                <span class="text-text-secondary block text-xs">{{
                  t("settings.incidents.statusPage.askHelp")
                }}</span>
              </template>
            </ORadio>
            <ORadio value="auto" variant="card" class="min-w-0 flex-1">
              <template #label>
                <span>{{ autoLabel }}</span>
                <span class="text-text-secondary block text-xs">{{
                  t("settings.incidents.statusPage.autoHelp")
                }}</span>
              </template>
            </ORadio>
          </ORadioGroup>
          <OCheckboxGroup
            v-if="draft.mode === 'auto'"
            :model-value="draft.autoSeverities"
            :aria-label="t('settings.incidents.statusPage.autoSeverities')"
            :disabled="locked"
            orientation="horizontal"
            @update:model-value="setSeverities"
          >
            <OCheckbox
              v-for="severity in severities"
              :key="severity"
              :value="severity"
              :aria-label="t('settings.incidents.statusPage.publishFor', { severity })"
            >
              <template #label
                ><OTag type="incidentPriority" :value="severity" size="sm"
              /></template>
            </OCheckbox>
          </OCheckboxGroup>
          <p v-if="invalidSeverity" role="alert" class="text-input-error-text text-xs">
            {{ t("settings.incidents.statusPage.severityRequired") }}
          </p>
          <p v-if="needsMappedComponent" class="text-text-secondary text-xs">
            {{ t("settings.incidents.statusPage.mappingRequired") }}
          </p>
        </div>
      </div>
      <div class="grid items-center gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <span class="text-text-secondary text-sm">{{
          t("settings.incidents.statusPage.impact")
        }}</span>
        <div class="flex flex-wrap gap-x-4 gap-y-2">
          <div v-for="severity in severities" :key="severity" class="flex items-center gap-2">
            <OTag type="incidentPriority" :value="severity" size="sm" />
            <OSelect
              class="w-36"
              size="xs"
              :model-value="draft.impact[severity]"
              :options="impactOptions"
              :aria-label="t('settings.incidents.statusPage.impactFor', { severity })"
              :disabled="locked"
              @update:model-value="setImpact(severity, $event)"
            />
          </div>
        </div>
      </div>
      <div class="grid gap-2 md:grid-cols-[7rem_minmax(0,1fr)]">
        <span class="text-text-secondary text-sm">{{
          t("settings.incidents.statusPage.components")
        }}</span>
        <div class="min-w-0">
          <p v-if="!draft.pageId" class="text-text-secondary text-sm">
            {{ t("settings.incidents.statusPage.selectPage") }}
          </p>
          <template v-else>
            <div
              v-if="servicesQuery.isError.value"
              class="text-status-error-text mb-2 flex flex-wrap items-center gap-2 text-xs"
            >
              <span role="alert">{{ t("settings.incidents.statusPage.servicesError") }}</span>
              <OButton variant="ghost" size="sm" @click="servicesQuery.refetch()">
                {{ t("alerts.incidents.v2.retry") }}
              </OButton>
            </div>
            <OTable
              :columns="columns"
              :data="rows"
              :loading="pageQuery.isPending.value"
              :error="
                pageQuery.isError.value ? t('settings.incidents.statusPage.componentsError') : null
              "
              :empty-message="t('settings.incidents.statusPage.noComponents')"
              pagination="none"
              :show-global-filter="false"
              :fill-height="false"
              sorting="none"
              row-key="id"
              horizontal-scroll
              :scroll-label="t('settings.incidents.statusPage.components')"
              @retry="pageQuery.refetch()"
            >
              <template #cell-name="{ row }">
                <span class="font-medium">{{ row.name }}</span>
              </template>
              <template #cell-service="{ row }">
                <span v-if="locked" class="text-text-secondary">{{
                  row.service ? serviceLabel(row.service) : dash
                }}</span>
                <div v-else class="flex items-center gap-2">
                  <span v-if="!row.service" class="text-text-secondary">{{ dash }}</span>
                  <OSelect
                    :model-value="row.service"
                    :options="optionsForService(row.service)"
                    :disabled="servicesQuery.isPending.value && !row.service"
                    :aria-label="
                      t('settings.incidents.statusPage.pickFor', { component: row.name })
                    "
                    :placeholder="t('settings.incidents.statusPage.pick')"
                    appearance="inline"
                    searchable
                    @update:model-value="setService(row.id, $event)"
                  >
                    <template #trigger>{{
                      row.service
                        ? serviceLabel(row.service)
                        : t("settings.incidents.statusPage.pick")
                    }}</template>
                  </OSelect>
                </div>
              </template>
              <template #cell-matched="{ row }">
                <span class="text-text-secondary">{{
                  row.suggested ? t("settings.incidents.statusPage.nameMatch") : dash
                }}</span>
              </template>
            </OTable>
          </template>
        </div>
      </div>
    </div>
    <Teleport defer :to="`#${actionId}`">
      <OButton variant="outline" size="sm-action" :disabled="locked || !dirty" @click="reset()">
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        :disabled="!canSave"
        :loading="save.isPending.value"
        @click="submit"
      >
        {{ t("common.save") }}
      </OButton>
    </Teleport>
  </OFormSection>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OCheckboxGroup from "@/lib/forms/Checkbox/OCheckboxGroup.vue";
import type { CheckboxGroupValue } from "@/lib/forms/Checkbox/OCheckboxGroup.types";
import OInput from "@/lib/forms/Input/OInput.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import {
  incidentSettingsQuery,
  parseStatusPageComponents,
  parseStatusPageImpactBySeverity,
  updateIncidentSettingsMutation,
} from "@/services/incidentSettings";
import {
  incidentOwnershipCoverageQuery,
  incidentStatusPageQuery,
  incidentStatusPagesQuery,
} from "@/services/incidentsSettings.queries";
import type {
  IncidentChatSettings,
  IncidentSettings,
  IncidentSettingsUpdate,
  IncidentSeverity,
  IncidentSlackHealth,
  StatusPageComponentMapping,
  StatusPageImpact,
  StatusPageImpactBySeverity,
} from "@/ts/interfaces/incidentFields";
import { raw, useI18nTyped } from "@/types/i18n";
import { apiErrorMessage } from "@/utils/oncall";

interface StatusPageForm {
  pageId: string | null;
  mode: IncidentSettings["status_page_mode"];
  autoSeverities: IncidentSeverity[];
  impact: StatusPageImpactBySeverity;
}

interface ChatChannelForm {
  enabled: boolean;
  severities: IncidentSeverity[];
  pattern: string;
  visibility: IncidentChatSettings["chat_channel_visibility"];
  archiveDays: string;
}

interface ComponentRow {
  id: string;
  name: string;
  service: string | null;
  suggested: boolean;
}

const props = defineProps<{ org: string; readOnly: boolean; actionId: string }>();
const { t, locale } = useI18nTyped();
const severities = ["P1", "P2", "P3", "P4"] as const;
const impacts = ["major_outage", "partial_outage", "degraded", "none"] as const;
const healthVariants: Record<IncidentSlackHealth["state"], BadgeVariant> = {
  ok: "success-soft",
  waiting_approval: "warning-soft",
  disabled: "default-soft",
  not_installed: "default-soft",
};
const channelNameLimit = 80;
const patternId = useId();
const archiveId = useId();
const archiveErrorId = `${archiveId}-message`;
const savedChat = shallowRef<ChatChannelForm>();
const chat = ref<ChatChannelForm>();
const baseline = shallowRef<StatusPageForm>();
const draft = ref<StatusPageForm>();
const savedMappings = shallowRef<StatusPageComponentMapping[]>([]);
const picks = ref(new Map<string, string | null>());
const prefill = ref(true);
const settingsQuery = useQuery(() => incidentSettingsQuery(props.org));
const slack = computed(() => settingsQuery.data.value?.slack);
const pagesQuery = useQuery(() => ({
  ...incidentStatusPagesQuery(props.org),
  enabled: !!draft.value,
}));
const pageQuery = useQuery(() => incidentStatusPageQuery(props.org, draft.value?.pageId ?? null));
const servicesQuery = useQuery(() => ({
  ...incidentOwnershipCoverageQuery(props.org),
  enabled: !!draft.value?.pageId,
}));
const save = useMutation(() => updateIncidentSettingsMutation(props.org));
const locked = computed(() => props.readOnly || save.isPending.value);
const denied = computed(() => {
  const failure = settingsQuery.error.value;
  return props.readOnly && isAxiosError(failure) && failure.response?.status === 403;
});

const dash = t("settings.incidents.fields.emptyValue");
const pageOptions = computed(() => {
  const pages = pagesQuery.data.value ?? [];
  const selected = draft.value?.pageId;
  return [
    { value: null, label: t("settings.incidents.statusPage.noPage") },
    ...pages.map(({ id, name }) => ({ value: id, label: raw(name) })),
    ...(selected && !pages.some(({ id }) => id === selected)
      ? [{ value: selected, label: raw(selected) }]
      : []),
  ];
});
const impactOptions = computed(() =>
  impacts.map((value) => ({
    value,
    label: t(`settings.incidents.statusPage.impacts.${value}`),
  })),
);
const autoLabel = computed(() => {
  const selected = draft.value?.autoSeverities ?? [];
  if (!selected.length) return t("settings.incidents.statusPage.autoWithoutSeverities");
  const list = new Intl.ListFormat(locale.value, { type: "conjunction" }).format(selected);
  return t("settings.incidents.statusPage.auto", { severities: list });
});
const columns = computed<OTableColumnDef<ComponentRow>[]>(() => [
  { id: "name", header: t("settings.incidents.statusPage.component") },
  { id: "service", header: t("settings.incidents.statusPage.service") },
  { id: "matched", header: t("settings.incidents.statusPage.matchedBy") },
]);

const services = computed(() => servicesQuery.data.value ?? []);
const serviceLabels = computed(
  () => new Map(services.value.map(({ id, service }) => [id, service])),
);
const serviceOptions = computed(() => [
  { value: null, label: t("settings.incidents.statusPage.noService") },
  ...services.value
    .map(({ id, service }) => ({ value: id, label: raw(service) }))
    .sort((a, b) => a.label.localeCompare(b.label)),
]);
const matchingServiceIds = computed(() => {
  const matches = new Map<string, Set<string>>();
  for (const { id, service } of services.value) {
    for (const name of [id, service]) {
      const normalized = normalizeName(name);
      if (!normalized) continue;
      const ids = matches.get(normalized) ?? new Set<string>();
      ids.add(id);
      matches.set(normalized, ids);
    }
  }
  return matches;
});
const savedByComponent = computed(
  () => new Map(savedMappings.value.map(({ component_id, service }) => [component_id, service])),
);
const rows = computed<ComponentRow[]>(() => {
  const visible: ComponentRow[] = [];
  for (const { id, name } of pageQuery.data.value ?? []) {
    if (!id) continue;
    const picked = picks.value.get(id);
    const saved = savedByComponent.value.get(id);
    const matches = matchingServiceIds.value.get(normalizeName(name));
    const suggested = prefill.value && matches?.size === 1 ? [...matches][0] : undefined;
    visible.push({
      id,
      name,
      service: picked === undefined ? (saved ?? suggested ?? null) : picked,
      suggested: picked === undefined && !saved && !!suggested,
    });
  }
  return visible;
});

const invalidChatSeverities = computed(() => !!chat.value && !chat.value.severities.length);
const invalidChatPattern = computed(() => {
  if (!chat.value) return false;
  const { pattern } = chat.value;
  return (
    !pattern ||
    pattern.length > channelNameLimit ||
    /[^a-z0-9_-]/.test(pattern.replace(/\{(?:number|slug)\}/g, ""))
  );
});
const chatPreview = computed(() => {
  if (!chat.value || invalidChatPattern.value) return "";
  const name = chat.value.pattern
    .replaceAll("{number}", "2490")
    .replaceAll("{slug}", "checkout-5xx-rising")
    .slice(0, channelNameLimit);
  return `#${name}`;
});
const archiveDays = computed(() => Number(chat.value?.archiveDays.trim() || NaN));
const invalidChatArchiveDays = computed(
  () =>
    !!chat.value &&
    (!Number.isInteger(archiveDays.value) || archiveDays.value < 0 || archiveDays.value > 90),
);
const chatPatch = computed<Partial<IncidentChatSettings>>(() => {
  const before = savedChat.value;
  const after = chat.value;
  if (!before || !after) return {};
  const changes: Partial<IncidentChatSettings> = {};
  if (before.enabled !== after.enabled) changes.chat_channel_per_incident = after.enabled;
  if (before.severities.join(",") !== after.severities.join(",")) {
    changes.chat_channel_severities = after.severities.join(",");
  }
  if (before.pattern !== after.pattern) changes.chat_channel_name_pattern = after.pattern;
  if (before.visibility !== after.visibility) changes.chat_channel_visibility = after.visibility;
  if (Number(before.archiveDays) !== archiveDays.value) {
    changes.chat_channel_archive_days = archiveDays.value;
  }
  return changes;
});

const patch = computed<IncidentSettingsUpdate>(() => {
  const before = baseline.value;
  const after = draft.value;
  if (!before || !after) return {};
  const changes: IncidentSettingsUpdate = { ...chatPatch.value };
  if (before.pageId !== after.pageId) changes.status_page_id = after.pageId;
  if (before.mode !== after.mode) changes.status_page_mode = after.mode;
  if (before.autoSeverities.join(",") !== after.autoSeverities.join(",")) {
    changes.status_page_auto_severities = after.autoSeverities.join(",");
  }
  if (severities.some((severity) => before.impact[severity] !== after.impact[severity])) {
    changes.status_page_impact_by_severity = after.impact;
  }
  const nextMappings =
    before.pageId === after.pageId ? new Map(savedByComponent.value) : new Map<string, string>();
  for (const { id, service } of rows.value) {
    if (service) nextMappings.set(id, service);
    else nextMappings.delete(id);
  }
  if (
    nextMappings.size !== savedByComponent.value.size ||
    Array.from(nextMappings).some(([id, service]) => savedByComponent.value.get(id) !== service)
  ) {
    changes.status_page_components = Array.from(nextMappings, ([component_id, service]) => ({
      component_id,
      service,
    }));
  }
  return changes;
});
const dirty = computed(() => Object.keys(patch.value).length > 0);
const invalidSeverity = computed(
  () => draft.value?.mode === "auto" && !draft.value.autoSeverities.length,
);
const needsMappedComponent = computed(
  () =>
    draft.value?.mode === "auto" &&
    !!draft.value.pageId &&
    !!pageQuery.data.value &&
    !servicesQuery.isPending.value &&
    !rows.value.some(({ service }) => !!service),
);
const canSave = computed(
  () =>
    !locked.value &&
    dirty.value &&
    !invalidSeverity.value &&
    !invalidChatSeverities.value &&
    !invalidChatPattern.value &&
    !invalidChatArchiveDays.value &&
    (!patch.value.status_page_id || !!pageQuery.data.value),
);

watch(
  settingsQuery.data,
  (data) => {
    if (data && !draft.value) reset(data, true);
  },
  { immediate: true },
);

function normalizeName(name: string) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function serviceLabel(id: string) {
  return serviceLabels.value.get(id) ?? id;
}

function optionsForService(service: string | null) {
  return service && !serviceLabels.value.has(service)
    ? [...serviceOptions.value, { value: service, label: raw(service) }]
    : serviceOptions.value;
}

function reset(
  settings: IncidentSettings | undefined = settingsQuery.data.value,
  suggestMappings = false,
) {
  if (!settings) return;
  const selected = settings.status_page_auto_severities?.split(",").map((value) => value.trim());
  const autoSeverities = severities.filter((value) => selected?.includes(value));
  const impact = parseStatusPageImpactBySeverity(settings.status_page_impact_by_severity);
  const values: StatusPageForm = {
    pageId: settings.status_page_id ?? null,
    mode: settings.status_page_mode ?? "ask",
    autoSeverities: autoSeverities.length ? autoSeverities : ["P1", "P2"],
    impact,
  };
  baseline.value = values;
  draft.value = { ...values, autoSeverities: [...values.autoSeverities], impact: { ...impact } };
  const selectedChat = (settings.chat_channel_severities ?? "P1,P2")
    .split(",")
    .map((value) => value.trim());
  const chatValues: ChatChannelForm = {
    enabled: settings.chat_channel_per_incident ?? false,
    severities: severities.filter((severity) => selectedChat.includes(severity)),
    pattern: settings.chat_channel_name_pattern ?? "inc-{number}-{slug}",
    visibility: settings.chat_channel_visibility ?? "public",
    archiveDays: String(settings.chat_channel_archive_days ?? 7),
  };
  savedChat.value = chatValues;
  chat.value = { ...chatValues, severities: [...chatValues.severities] };
  savedMappings.value = parseStatusPageComponents(settings.status_page_components);
  picks.value.clear();
  prefill.value = suggestMappings;
}

function setChatEnabled(value: unknown) {
  if (chat.value && !locked.value && typeof value === "boolean") chat.value.enabled = value;
}

function setChatSeverities(values: CheckboxGroupValue) {
  if (!chat.value || locked.value) return;
  chat.value.severities = severities.filter((severity) => values.includes(severity));
}

function setChatPattern(value: string | number) {
  if (chat.value && !locked.value) chat.value.pattern = String(value);
}

function setChatVisibility(value: unknown) {
  if (chat.value && !locked.value && (value === "public" || value === "private")) {
    chat.value.visibility = value;
  }
}

function setChatArchiveDays(value: string | number) {
  if (chat.value && !locked.value) chat.value.archiveDays = String(value);
}

function setPage(value: SelectModelValue) {
  if (!draft.value || locked.value || (value !== null && typeof value !== "string")) return;
  if (draft.value.pageId === value) return;
  draft.value.pageId = value;
  prefill.value = true;
}

function setMode(value: unknown) {
  if (!draft.value || locked.value || (value !== "ask" && value !== "auto")) return;
  draft.value.mode = value;
  if (value === "ask" && !draft.value.autoSeverities.length && baseline.value) {
    draft.value.autoSeverities = [...baseline.value.autoSeverities];
  }
}

function setSeverities(values: CheckboxGroupValue) {
  if (!draft.value || locked.value) return;
  draft.value.autoSeverities = severities.filter((severity) => values.includes(severity));
}

function setImpact(severity: IncidentSeverity, value: SelectModelValue) {
  const impact = impacts.find((option): option is StatusPageImpact => option === value);
  if (draft.value && !locked.value && impact) draft.value.impact[severity] = impact;
}

function setService(id: string, value: SelectModelValue) {
  if (locked.value || (value !== null && typeof value !== "string")) return;
  picks.value.set(id, value);
}

async function submit() {
  if (!canSave.value) return;
  const editsChat = Object.keys(chatPatch.value).length > 0;
  const messages = editsChat ? "settings.incidents.slack" : "settings.incidents.statusPage";
  try {
    const settings = await save.mutateAsync(patch.value);
    reset(settings);
    toast({ variant: "success", message: t(`${messages}.saved`) });
  } catch (failure) {
    const message = apiErrorMessage(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t(`${messages}.saveError`),
    });
  }
}
</script>
