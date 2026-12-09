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
  <div class="flex min-h-0 flex-1 flex-col gap-2 p-4" data-test="telemetry-advisor-index">
    <OText variant="meta" as="p">{{
      t("telemetryAdvisor.period.queries", { days: windowDays })
    }}</OText>
    <OTable
      :data="rows"
      :columns="columns"
      row-key="finding_key"
      pagination="none"
      :fill-height="false"
      :show-global-filter="false"
      :loading="loading"
      :row-actions="rowActions"
      data-test="telemetry-advisor-index-table"
    >
      <template #cell-kind="{ row }">
        <OTag type="advisorFindingKind" :value="row.kind" />
      </template>
      <template #cell-field="{ row }">
        <OText variant="mono">{{ row.field }}</OText>
      </template>
      <template #cell-evidence="{ row }">
        {{ raw(row.evidence) }}
      </template>
      <template #cell-effect="{ row }">
        <span class="text-text-secondary">
          {{
            row.kind === "index_remove"
              ? t("telemetryAdvisor.index.removeEffect")
              : t("telemetryAdvisor.index.addEffect")
          }}
        </span>
      </template>
      <template #empty>
        <OEmptyState size="inline" icon="info" :title="t('telemetryAdvisor.index.empty')" />
      </template>
    </OTable>
    <AdvisorIgnoreDialog v-if="ignoring" v-model:open="ignoreOpen" :finding="ignoring" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OText from "@/lib/core/Typography/OText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import type { AdvisorStreamType, FindingView } from "@/services/telemetry_advisor";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import { streamSettingsLocation } from "./advisorRoute";

const props = defineProps<{
  streamType: AdvisorStreamType;
  stream: string;
  findings: FindingView[];
  loading: boolean;
  windowDays: number;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const rows = computed(() =>
  props.findings.filter((f) => !f.ignore && (f.kind === "index_add" || f.kind === "index_remove")),
);

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.advice"), size: 140 },
  { id: "field", header: t("telemetryAdvisor.columns.field"), size: 180 },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 380 },
  { id: "effect", header: t("telemetryAdvisor.columns.effect"), size: 220 },
  { id: "actions", header: raw(""), isAction: true },
]);

const ignoring = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const rowActions = computed(() => [
  {
    id: "settings",
    label: t("telemetryAdvisor.actions.streamSettings"),
    icon: "tune" as const,
    onSelect: () =>
      router.push(streamSettingsLocation(orgId.value, props.streamType, props.stream)),
  },
  {
    id: "ignore",
    label: t("telemetryAdvisor.actions.ignore"),
    icon: "visibility-off" as const,
    disabled: () => (canPost.value ? false : t("telemetryAdvisor.noPostRight")),
    onSelect: (row: FindingView) => {
      ignoring.value = row;
      ignoreOpen.value = true;
    },
  },
]);
</script>
