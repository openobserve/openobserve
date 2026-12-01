<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="flex max-w-250 flex-col gap-4">
    <div class="flex flex-wrap items-center gap-2">
      <h2 class="text-text-heading text-base font-semibold">
        {{ t("settings.incidents.fields.title") }}
      </h2>
      <span v-if="fieldCatalog" class="text-text-secondary text-xs">
        {{
          t("settings.incidents.fields.count", {
            used: fields.length,
            limit: fieldCatalog.limits.fields,
          })
        }}
      </span>
      <div v-if="!readOnly" class="ms-auto flex items-center gap-2">
        <ODropdown align="end">
          <template #trigger>
            <OButton variant="outline" size="sm" icon-right="expand-more" :disabled="fieldsFull">
              {{ t("settings.incidents.fields.presets") }}
            </OButton>
          </template>
          <ODropdownItem v-for="preset in presets" :key="preset" @select="selectPreset(preset)">
            {{ t(`settings.incidents.fields.preset.${preset}`) }}
          </ODropdownItem>
        </ODropdown>
        <OButton variant="primary" size="sm" :disabled="fieldsFull" @click="showField()">
          {{ t("settings.incidents.fields.newField") }}
        </OButton>
      </div>
    </div>
    <OTable
      :columns="fieldColumns"
      :data="fields"
      :active-row-index="activeFieldIndex"
      :row-tone="archivedTone"
      :loading="fieldQuery.isPending.value"
      :error="fieldQuery.isError.value ? t('settings.incidents.fields.fieldsLoadError') : null"
      :empty-message="t('settings.incidents.fields.noFields')"
      pagination="none"
      :show-global-filter="false"
      :fill-height="false"
      sorting="none"
      horizontal-scroll
      :scroll-label="t('settings.incidents.fields.title')"
      @retry="fieldQuery.refetch()"
    >
      <template #cell-label="{ row }">
        <span class="font-medium">{{ row.label }}</span>
        <OTag
          v-if="row.archived_at != null"
          class="ms-2"
          size="sm"
          :label="t('settings.incidents.fields.archived')"
        />
      </template>
      <template #cell-key="{ row }">
        <span class="text-text-secondary font-mono text-xs">{{ row.key }}</span>
      </template>
      <template #cell-kind="{ row }">{{
        t(`settings.incidents.fields.kinds.${row.kind}`)
      }}</template>
      <template #cell-required_at="{ row }">
        {{
          row.required_at === "never"
            ? dash
            : t(`settings.incidents.fields.stages.${row.required_at}`)
        }}
      </template>
      <template #cell-export_to_stream="{ row }">
        <OIcon
          v-if="row.export_to_stream"
          name="check"
          size="sm"
          :aria-label="t('settings.incidents.fields.inStream')"
        />
        <span v-else class="text-text-secondary">{{ dash }}</span>
      </template>
      <template #cell-used
        ><span class="text-text-secondary">{{ dash }}</span></template
      >
      <template #cell-actions="{ row }">
        <OButton
          variant="ghost"
          size="icon-sm"
          :icon-left="readOnly || row.archived_at != null ? 'visibility' : 'edit'"
          :aria-label="
            t(
              readOnly || row.archived_at != null
                ? 'settings.incidents.fields.viewNamed'
                : 'settings.incidents.fields.editNamed',
              { label: row.label },
            )
          "
          @click="showField(row)"
        />
      </template>
    </OTable>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <h2 class="text-text-heading text-base font-semibold">
        {{ t("settings.incidents.fields.typesTitle") }}
      </h2>
      <span v-if="typeCatalog" class="text-text-secondary text-xs">
        {{
          t("settings.incidents.fields.count", {
            used: types.length,
            limit: typeCatalog.limits.types,
          })
        }}
      </span>
      <OButton
        v-if="!readOnly"
        variant="outline"
        size="sm"
        class="ms-auto"
        :disabled="!typeCatalog || !fieldCatalog || types.length >= typeCatalog.limits.types"
        @click="showType()"
      >
        {{ t("settings.incidents.fields.newType") }}
      </OButton>
    </div>
    <OTable
      :columns="typeColumns"
      :data="types"
      :active-row-index="activeTypeIndex"
      :row-tone="archivedTone"
      :loading="typeQuery.isPending.value"
      :error="typeQuery.isError.value ? t('settings.incidents.fields.typesLoadError') : null"
      :empty-message="t('settings.incidents.fields.noTypes')"
      pagination="none"
      :show-global-filter="false"
      :fill-height="false"
      sorting="none"
      horizontal-scroll
      :scroll-label="t('settings.incidents.fields.typesTitle')"
      @retry="typeQuery.refetch()"
    >
      <template #cell-name="{ row }">
        <span class="font-medium">{{ row.name }}</span>
        <OTag
          v-if="row.is_default"
          class="ms-2"
          size="sm"
          :label="t('settings.incidents.fields.default')"
        />
        <OTag
          v-if="row.archived_at != null"
          class="ms-2"
          size="sm"
          :label="t('settings.incidents.fields.archived')"
        />
      </template>
      <template #cell-description="{ row }">{{ row.description || dash }}</template>
      <template #cell-required="{ row }">{{ alsoRequired(row) }}</template>
      <template #cell-review_template_key="{ row }">{{
        row.review_template_key || t("settings.incidents.fields.standard")
      }}</template>
      <template #cell-actions="{ row }">
        <OButton
          variant="ghost"
          size="icon-sm"
          :icon-left="readOnly || row.archived_at != null ? 'visibility' : 'edit'"
          :aria-label="
            t(
              readOnly || row.archived_at != null
                ? 'settings.incidents.fields.viewNamed'
                : 'settings.incidents.fields.editNamed',
              { label: row.name },
            )
          "
          :disabled="!fieldCatalog && !readOnly && row.archived_at == null"
          @click="showType(row)"
        />
      </template>
    </OTable>
    <p class="text-text-secondary text-xs">{{ t("settings.incidents.fields.footnote") }}</p>
    <IncidentFieldDrawer
      v-if="fieldMounted"
      v-model:open="fieldOpen"
      :org="org"
      :read-only="readOnly"
      :field="activeField"
      :draft="draft"
      @after-close="fieldMounted = fieldOpen"
    />
    <IncidentTypeDrawer
      v-if="typeMounted"
      v-model:open="typeOpen"
      :org="org"
      :read-only="readOnly"
      :type="activeType"
      :fields="fields"
      @after-close="typeMounted = typeOpen"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, RowTone } from "@/lib/core/Table/OTable.types";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { incidentFieldsQuery, incidentTypesQuery } from "@/services/incidentSettings";
import type { FieldDef, IncidentType } from "@/ts/interfaces/incidentFields";
import { useI18nTyped } from "@/types/i18n";
import { getUUID } from "@/utils/uuid";
import IncidentFieldDrawer from "./IncidentFieldDrawer.vue";
import type { IncidentFieldForm } from "./IncidentFieldDrawer.schema";
import IncidentTypeDrawer from "./IncidentTypeDrawer.vue";

const props = defineProps<{ org: string; readOnly: boolean }>();
const { t } = useI18nTyped();
const fieldQuery = useQuery(() => incidentFieldsQuery(props.org));
const typeQuery = useQuery(() => incidentTypesQuery(props.org));
const { data: fieldCatalog } = fieldQuery;
const { data: typeCatalog } = typeQuery;
const fields = computed(() => fieldCatalog.value?.fields ?? []);
const types = computed(() => typeCatalog.value?.types ?? []);
const fieldsFull = computed(
  () => !fieldCatalog.value || fields.value.length >= fieldCatalog.value.limits.fields,
);
const fieldOpen = ref(false);
const fieldMounted = ref(false);
const typeOpen = ref(false);
const typeMounted = ref(false);
const activeField = shallowRef<FieldDef>();
const activeType = shallowRef<IncidentType>();
const draft = shallowRef<IncidentFieldForm>();
const activeFieldIndex = computed(() =>
  fieldOpen.value ? fields.value.findIndex(({ id }) => id === activeField.value?.id) : null,
);
const activeTypeIndex = computed(() =>
  typeOpen.value ? types.value.findIndex(({ id }) => id === activeType.value?.id) : null,
);
const dash = t("settings.incidents.fields.emptyValue");
const presets = ["customerTier", "region", "rootCause"] as const;

const fieldColumns = computed<OTableColumnDef<FieldDef>[]>(() => [
  { id: "label", header: t("settings.incidents.fields.label") },
  { id: "key", header: t("settings.incidents.fields.key") },
  { id: "kind", header: t("settings.incidents.fields.kind") },
  { id: "required_at", header: t("settings.incidents.fields.required") },
  { id: "export_to_stream", header: t("settings.incidents.fields.inStream") },
  { id: "used", header: t("settings.incidents.fields.usedOn") },
  { id: "actions", header: t("settings.incidents.fields.actions"), isAction: true },
]);
const typeColumns = computed<OTableColumnDef<IncidentType>[]>(() => [
  { id: "name", header: t("settings.incidents.fields.type") },
  { id: "description", header: t("settings.incidents.fields.description") },
  { id: "required", header: t("settings.incidents.fields.alsoRequires") },
  { id: "review_template_key", header: t("settings.incidents.fields.reviewTemplate") },
  { id: "actions", header: t("settings.incidents.fields.actions"), isAction: true },
]);
const fieldLabels = computed(() => new Map(fields.value.map(({ id, label }) => [id, label])));

function archivedTone(row: { archived_at?: number | null }): RowTone | null {
  return row.archived_at != null ? "muted" : null;
}

function alsoRequired(type: IncidentType) {
  const ids = new Set([...type.required_at_declare_ids, ...type.required_at_resolve_ids]);
  const labels = Array.from(ids, (id) => fieldLabels.value.get(id)).filter(Boolean);
  return labels.join(", ") || dash;
}

function showField(field?: FieldDef) {
  if (!field && (props.readOnly || fieldsFull.value)) return;
  activeField.value = field;
  draft.value = undefined;
  fieldMounted.value = true;
  fieldOpen.value = true;
}

function showType(type?: IncidentType) {
  activeType.value = type;
  typeMounted.value = true;
  typeOpen.value = true;
}

function selectPreset(preset: (typeof presets)[number]) {
  if (props.readOnly || fieldsFull.value) return;
  const values = {
    customerTier: {
      key: "customer_tier",
      kind: "single_select",
      required_at: "resolve",
      options: [
        t("settings.incidents.fields.preset.enterprise"),
        t("settings.incidents.fields.preset.business"),
        t("settings.incidents.fields.preset.selfServe"),
      ],
    },
    region: {
      key: "affected_region",
      kind: "multi_select",
      required_at: "declare",
      options: [
        t("settings.incidents.fields.preset.americas"),
        t("settings.incidents.fields.preset.europe"),
        t("settings.incidents.fields.preset.asiaPacific"),
      ],
    },
    rootCause: {
      key: "cause_area",
      kind: "single_select",
      required_at: "never",
      options: [
        t("settings.incidents.fields.preset.application"),
        t("settings.incidents.fields.preset.infrastructure"),
        t("settings.incidents.fields.preset.dependency"),
        t("settings.incidents.fields.preset.other"),
      ],
    },
  } as const;
  const { options, ...valuesForPreset } = values[preset];
  activeField.value = undefined;
  draft.value = {
    ...valuesForPreset,
    label: t(
      preset === "region"
        ? "settings.incidents.fields.preset.affectedRegion"
        : `settings.incidents.fields.preset.${preset}`,
    ),
    export_to_stream: true,
    options: options.map((label) => ({ id: getUUID(), label, archived: false })),
  };
  fieldMounted.value = true;
  fieldOpen.value = true;
}
</script>
