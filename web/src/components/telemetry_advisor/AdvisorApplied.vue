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
      :data="shownRows"
      :columns="columns"
      row-key="id"
      :pagination="showRows ? 'client' : 'none'"
      :show-header="showRows"
      :page-size="20"
      :page-size-options="[20, 50, 100]"
      :show-global-filter="false"
      persist-columns
      table-id="telemetry-advisor-applied"
      :loading="rulesQuery.isPending.value"
      :error="loadError"
      :row-actions="rowActions"
      @row-click="(row: RuleView) => openEffect(row)"
    >
      <template #toolbar>
        <div class="min-w-0 flex-1 max-md:min-w-32">
          <OSearchInput
            v-if="showRows"
            v-model="search"
            class="w-full"
            :placeholder="t('telemetryAdvisor.applied.search')"
            clearable
            data-test="telemetry-advisor-applied-search"
          />
        </div>
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="updatedAt"
          :loading="rulesQuery.isFetching.value"
          data-test="telemetry-advisor-applied-refresh"
          @click="refresh"
        />
      </template>
      <template #cell-kind="{ row }">
        {{ t(`telemetryAdvisor.applied.kind.${row.kind}`) }}
      </template>
      <template #cell-stream="{ row }">
        <span class="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <span class="text-text-body truncate">{{ row.stream_name }}</span>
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
        <OText v-else-if="row.labels.length" variant="mono" truncate>{{
          row.labels.join(", ")
        }}</OText>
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
          size="hero"
          illustration="box"
          :title="filtered ? undefined : t('telemetryAdvisor.applied.empty')"
          :description="filtered ? undefined : t('telemetryAdvisor.applied.emptyStart')"
          :filtered="filtered"
          :action-label="t('telemetryAdvisor.applied.goToOverview')"
          action-id="advisor-overview"
          @action="onEmptyAction"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState
          preset="load-error"
          size="hero"
          :description="raw(message)"
          @action="refresh"
        />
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
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { serverMessage, type RuleView, type StopResult } from "@/services/telemetry_advisor";
import { advisorRulesQuery, stopTrackingMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";
import AdvisorRuleEffect from "./AdvisorRuleEffect.vue";
import { advisorLocation, fleetConfigLocation, pipelineEditorLocation } from "./advisorRoute";
import { writtenByAdvisor } from "./advisorRule";
import { useUpdatedAt } from "./useUpdatedAt";

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { confirm } = useConfirmDialog();
const rulesQuery = useQuery(() =>
  Object.assign(advisorRulesQuery(orgId.value), { enabled: !!orgId.value }),
);
const stop = useMutation(() => stopTrackingMutation(orgId.value));
const rows = computed(() => rulesQuery.data.value ?? []);
const updatedAt = useUpdatedAt(rulesQuery.dataUpdatedAt);
const search = ref("");
const filtered = computed(() => !!search.value.trim() && rows.value.length > 0);
const shownRows = computed(() => {
  const needle = search.value.trim().toLowerCase();
  if (!needle) return rows.value;
  return rows.value.filter((row) =>
    [row.stream_name, row.condition_text, row.field, row.registered_by, ...row.labels].some(
      (text) => text?.toLowerCase().includes(needle),
    ),
  );
});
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
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 110, hideable: true },
  { id: "stream", header: t("telemetryAdvisor.columns.stream"), size: 220 },
  { id: "target", header: t("telemetryAdvisor.applied.drops"), size: 320 },
  { id: "path", header: t("telemetryAdvisor.applied.where"), size: 150, hideable: true },
  {
    id: "by",
    header: t("telemetryAdvisor.applied.registeredBy"),
    accessorFn: (row) => row.registered_by ?? "—",
    size: 200,
    hideable: true,
  },
  {
    id: "when",
    header: t("telemetryAdvisor.applied.registeredAt"),
    accessorFn: (row) => (row.registered_at ? formatOrgTime(row.registered_at / 1000) : "—"),
    size: 140,
    hideable: true,
  },
  { id: "actions", header: t("common.actions"), isAction: true },
]);

const rowActions = computed(() => [
  {
    id: "effect",
    label: t("telemetryAdvisor.applied.effect"),
    icon: "insights" as const,
    onSelect: (row: RuleView): void => openEffect(row),
  },
  {
    id: "open-pipeline",
    label: t("telemetryAdvisor.effect.openPipeline"),
    icon: "lan" as const,
    visible: (row: RuleView) => row.path === "pipeline" && !!row.pipeline_id,
    onSelect: (row: RuleView): void =>
      void router.push(pipelineEditorLocation(orgId.value, row.pipeline_id ?? "")),
  },
  {
    id: "stop",
    label: (row: RuleView) =>
      writtenByAdvisor(row.path)
        ? t("telemetryAdvisor.applied.turnOff")
        : t("telemetryAdvisor.applied.stop"),
    icon: (row: RuleView) =>
      writtenByAdvisor(row.path) ? ("toggle-off" as const) : ("remove-circle-outline" as const),
    loading: (row: RuleView) => stop.isPending.value && stop.variables.value === row.id,
    onSelect: (row: RuleView): void => void stopTracking(row),
  },
]);

const stopFromEffect = async (rule: RuleView) => {
  if (await stopTracking(rule)) effectOpen.value = false;
};

const onEmptyAction = () => {
  if (filtered.value) search.value = "";
  else void router.push(advisorLocation(orgId.value, { tab: "overview" }));
};
const refresh = () => void rulesQuery.refetch();

function confirmOptions(row: RuleView) {
  const merge = row.kind === "aggregation";
  if (writtenByAdvisor(row.path)) {
    return {
      title: t("telemetryAdvisor.applied.turnOffTitle"),
      message: merge
        ? t("telemetryAdvisor.applied.merge.turnOff")
        : t(`telemetryAdvisor.applied.turnOffMessage.${row.path}`),
      confirmLabel: t("telemetryAdvisor.applied.turnOff"),
    };
  }
  return {
    title: t("telemetryAdvisor.applied.stopTitle"),
    message: row.stream_deleted
      ? t(`telemetryAdvisor.effect.leftBehind.${row.path}`)
      : merge
        ? t("telemetryAdvisor.applied.merge.stop")
        : t(`telemetryAdvisor.applied.stopMessage.${row.path}`),
    confirmLabel: t("telemetryAdvisor.applied.stop"),
  };
}

function toastStopped(row: RuleView, result: StopResult) {
  if (!writtenByAdvisor(row.path)) {
    toast({ message: t("telemetryAdvisor.applied.stopped"), variant: "success" });
    return;
  }
  if (row.path === "fleet" && result.outcome === "record_only") {
    toast({ message: t("telemetryAdvisor.applied.turnedOff.fleet_record_only"), variant: "info" });
    return;
  }
  if (result.outcome !== "version_published") {
    toast({
      message: t(`telemetryAdvisor.applied.turnedOff.${result.outcome}`),
      variant: "success",
    });
    return;
  }
  toast({
    message:
      row.kind === "aggregation"
        ? t("telemetryAdvisor.applied.merge.versionPublished", { version: result.version })
        : t("telemetryAdvisor.applied.turnedOff.version_published", { version: result.version }),
    variant: "success",
    action: {
      label: t("telemetryAdvisor.effect.openFleet"),
      handler: () => void router.push(fleetConfigLocation(orgId.value, result.config_id)),
    },
  });
}

/** Whether the rule is no longer tracked. */
async function stopTracking(row: RuleView): Promise<boolean> {
  if (!(await confirm({ ...confirmOptions(row), focusCancel: true }))) return false;
  try {
    const result = await stop.mutateAsync(row.id);
    analytics.track("telemetry_advisor_rule_untracked", { kind: row.kind });
    toastStopped(row, result);
    return true;
  } catch (error) {
    const message = raw(serverMessage(error) ?? "");
    toast({
      message: writtenByAdvisor(row.path)
        ? t("telemetryAdvisor.applied.turnOffFailed", { message })
        : t("telemetryAdvisor.applied.stopFailed", { message }),
      variant: "error",
    });
    return false;
  }
}
</script>
