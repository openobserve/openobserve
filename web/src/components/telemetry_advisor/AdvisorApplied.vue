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
  <div class="card-container flex min-h-0 flex-1 flex-col overflow-hidden">
    <OTable
      :frame="false"
      data-test="telemetry-advisor-applied-table"
      :data="rows"
      :columns="columns"
      row-key="id"
      :pagination="showRows ? 'client' : 'none'"
      :show-header="showRows"
      :page-size="20"
      :page-size-options="[20, 50, 100]"
      :show-global-filter="false"
      :loading="rulesQuery.isPending.value"
      :error="loadError"
      :row-actions="rowActions"
      @row-click="(row: RuleView) => openEffect(row)"
    >
      <template #toolbar>
        <div class="flex-1" aria-hidden="true" />
      </template>
      <template #toolbar-trailing>
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :loading="rulesQuery.isFetching.value"
          data-test="telemetry-advisor-applied-refresh"
          @click="refresh"
        >
          <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
        </OButton>
      </template>
      <template #cell-kind="{ row }">
        {{ t(`telemetryAdvisor.applied.kind.${row.kind}`) }}
      </template>
      <template #cell-stream="{ row }">
        <span class="inline-flex min-w-0 items-center gap-1.5">
          <OText variant="mono" truncate>{{ row.stream_name }}</OText>
          <OTag
            v-if="row.stream_deleted"
            variant="amber-soft"
            size="sm"
            :data-test="`telemetry-advisor-applied-deleted-${row.id}`"
            >{{ t("telemetryAdvisor.applied.streamDeleted") }}</OTag
          >
        </span>
      </template>
      <template #cell-target="{ row }">
        <OText v-if="row.condition_text" variant="mono" truncate>{{ row.condition_text }}</OText>
        <OText v-else-if="row.field" variant="mono" truncate>{{ row.field }}</OText>
        <span v-else class="text-text-secondary">{{
          t("telemetryAdvisor.applied.wholeStream")
        }}</span>
      </template>
      <template #cell-path="{ row }">
        <span class="inline-flex items-center gap-1.5">
          {{ t(`telemetryAdvisor.applied.path.${row.path}`) }}
          <OTag v-if="row.state === 'pending'" variant="amber-soft" size="sm">{{
            t("telemetryAdvisor.applied.pending")
          }}</OTag>
        </span>
      </template>
      <template #empty>
        <OEmptyState
          v-if="!rulesQuery.isPending.value"
          size="block"
          illustration="box"
          :title="t('telemetryAdvisor.applied.empty')"
          :description="t('telemetryAdvisor.applied.emptyStart')"
          :action-label="t('telemetryAdvisor.applied.goToOverview')"
          action-id="advisor-overview"
          @action="router.push(advisorLocation(orgId, { tab: 'overview' }))"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
      </template>
    </OTable>
    <AdvisorRuleEffect
      v-if="effectRule"
      v-model:open="effectOpen"
      :rule="effectRule"
      :stopping="stop.isPending.value && stop.variables.value === effectRule.id"
      @stop="stopFromEffect"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { serverMessage, type RuleView } from "@/services/telemetry_advisor";
import { advisorRulesQuery, stopTrackingMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";
import AdvisorRuleEffect from "./AdvisorRuleEffect.vue";
import { advisorLocation } from "./advisorRoute";

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { confirm } = useConfirmDialog();
const rulesQuery = useQuery(() =>
  Object.assign(advisorRulesQuery(orgId.value), { enabled: !!orgId.value }),
);
const stop = useMutation(() => stopTrackingMutation(orgId.value));
const rows = computed(() => rulesQuery.data.value ?? []);
const showRows = computed(() => rulesQuery.isPending.value || rows.value.length > 0);
const loadError = computed(() =>
  rulesQuery.isError.value ? (serverMessage(rulesQuery.error.value) ?? "") : null,
);

const effectRule = ref<RuleView | null>(null);
const effectOpen = ref(false);
const openEffect = (rule: RuleView) => {
  effectRule.value = rule;
  effectOpen.value = true;
};

const columns = computed<OTableColumnDef<RuleView>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 110 },
  { id: "stream", header: t("telemetryAdvisor.columns.stream"), size: 220 },
  { id: "target", header: t("telemetryAdvisor.applied.drops"), size: 320 },
  { id: "path", header: t("telemetryAdvisor.applied.where"), size: 150 },
  {
    id: "by",
    header: t("telemetryAdvisor.applied.registeredBy"),
    accessorFn: (row) => row.registered_by ?? "—",
    size: 200,
  },
  {
    id: "when",
    header: t("telemetryAdvisor.applied.registeredAt"),
    accessorFn: (row) => (row.registered_at ? formatOrgTime(row.registered_at / 1000) : "—"),
    size: 140,
  },
  { id: "actions", header: raw(""), isAction: true },
]);

const rowActions = computed(() => [
  {
    id: "effect",
    label: t("telemetryAdvisor.applied.effect"),
    icon: "insights" as const,
    onSelect: (row: RuleView): void => openEffect(row),
  },
  {
    id: "stop",
    label: t("telemetryAdvisor.applied.stop"),
    icon: "stop-circle" as const,
    loading: (row: RuleView) => stop.isPending.value && stop.variables.value === row.id,
    onSelect: (row: RuleView): void => void stopTracking(row),
  },
]);

const stopFromEffect = async (rule: RuleView) => {
  if (await stopTracking(rule)) effectOpen.value = false;
};

const refresh = () => void rulesQuery.refetch();

/** Whether the rule is no longer tracked. */
async function stopTracking(row: RuleView): Promise<boolean> {
  const ok = await confirm({
    title: t("telemetryAdvisor.applied.stopTitle"),
    message: t("telemetryAdvisor.applied.stopMessage"),
    confirmLabel: t("telemetryAdvisor.applied.stop"),
    focusCancel: true,
  });
  if (!ok) return false;
  try {
    await stop.mutateAsync(row.id);
    analytics.track("telemetry_advisor_rule_untracked", { kind: row.kind });
    toast({ message: t("telemetryAdvisor.applied.stopped"), variant: "success" });
    return true;
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.applied.stopFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
    return false;
  }
}
</script>
