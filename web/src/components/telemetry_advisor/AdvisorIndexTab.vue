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
  <div
    class="card-container flex min-h-0 flex-1 flex-col overflow-hidden"
    data-test="telemetry-advisor-index"
  >
    <OTable
      :frame="false"
      :data="rows"
      :columns="columns"
      row-key="finding_key"
      pagination="none"
      :show-global-filter="false"
      :loading="loading"
      :row-actions="rowActions"
      data-test="telemetry-advisor-index-table"
    >
      <template #toolbar>
        <OText variant="meta" as="p" class="min-h-8.5 min-w-0 flex-1 content-center">{{
          t("telemetryAdvisor.period.queries", { days: windowDays })
        }}</OText>
      </template>
      <template #toolbar-trailing>
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :loading="fetching"
          :aria-label="t('telemetryAdvisor.refresh')"
          data-test="telemetry-advisor-index-refresh"
          @click="emit('refresh')"
        >
          <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
        </OButton>
      </template>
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
          {{ effects[row.kind] }}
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
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { AdvisorStreamType, FindingKind, FindingView } from "@/services/telemetry_advisor";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import { logsLocation, streamSettingsLocation, subTabFor } from "./advisorRoute";

const props = defineProps<{
  streamType: AdvisorStreamType;
  stream: string;
  findings: FindingView[];
  loading: boolean;
  fetching: boolean;
  windowDays: number;
}>();
const emit = defineEmits<{ refresh: [] }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const rows = computed(() =>
  props.findings.filter((f) => !f.ignore && subTabFor(f.kind, f.stream_type) === "index"),
);
const effects = computed<Partial<Record<FindingKind, I18nText>>>(() => ({
  index_remove: t("telemetryAdvisor.index.removeEffect"),
  index_add: t("telemetryAdvisor.index.addEffect"),
  index_add_full_text: t("telemetryAdvisor.index.fullTextEffect"),
  query_use_str_match: t("telemetryAdvisor.index.strMatchEffect"),
  query_use_match_all: t("telemetryAdvisor.index.matchAllEffect"),
}));

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.advice"), size: 140 },
  { id: "field", header: t("telemetryAdvisor.columns.field"), size: 180 },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 380 },
  { id: "effect", header: t("telemetryAdvisor.columns.effect"), size: 220 },
  { id: "actions", header: raw(""), isAction: true },
]);

const ignoring = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const isQueryAdvice = (row: FindingView) =>
  row.kind === "query_use_str_match" || row.kind === "query_use_match_all";
const rowActions = computed(() => [
  {
    id: "settings",
    label: t("telemetryAdvisor.actions.streamSettings"),
    icon: "tune" as const,
    visible: (row: FindingView) => !isQueryAdvice(row),
    onSelect: () =>
      router.push(streamSettingsLocation(orgId.value, props.streamType, props.stream)),
  },
  {
    id: "logs",
    label: t("telemetryAdvisor.actions.openLogs"),
    icon: "search" as const,
    visible: isQueryAdvice,
    onSelect: () => router.push(logsLocation(orgId.value, props.stream)),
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
