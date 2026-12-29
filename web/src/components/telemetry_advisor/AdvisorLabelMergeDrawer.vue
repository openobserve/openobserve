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
  <ODrawer
    v-model:open="open"
    size="lg"
    :title="t('telemetryAdvisor.merge.title')"
    :sub-title="raw(`${stream} · ${labels.join(', ')}`)"
    data-test="telemetry-advisor-merge-drawer"
  >
    <div v-if="mergeQuery.isPending.value" class="flex flex-col gap-3">
      <OSkeleton class="rounded-default h-16 w-full" />
      <OSkeleton class="rounded-default h-32 w-full" />
    </div>
    <OEmptyState
      v-else-if="mergeQuery.isError.value"
      preset="load-error"
      :description="raw(serverMessage(mergeQuery.error.value))"
      @action="refresh"
    />
    <div v-else-if="view" class="flex flex-col gap-5">
      <section class="flex flex-col gap-2" data-test="telemetry-advisor-merge-series">
        <AdvisorSectionTitle>{{ t("telemetryAdvisor.merge.saves") }}</AdvisorSectionTitle>
        <template v-if="estimate">
          <div
            class="border-border-default rounded-surface flex flex-col gap-2 border p-4"
            data-test="telemetry-advisor-merge-combinations"
          >
            <div
              v-for="row in seriesRows"
              :key="row.key"
              class="flex items-baseline gap-4 max-md:flex-wrap max-md:gap-y-1"
            >
              <span class="text-text-secondary w-12 shrink-0 text-sm max-md:w-auto max-md:flex-1">
                {{ row.label }}
              </span>
              <OTruncatedText
                as="code"
                class="text-text-body min-w-0 flex-1 font-mono text-xs max-md:order-last max-md:basis-full"
              >
                {{ row.formula }}
              </OTruncatedText>
              <span
                class="text-text-heading shrink-0 text-end text-sm font-medium tabular-nums"
                :data-test="`telemetry-advisor-merge-series-${row.key}`"
              >
                {{ row.value }}
              </span>
            </div>
            <div class="border-border-default border-t" />
            <div class="flex items-baseline gap-4">
              <OText variant="body-strong" as="span" class="min-w-0 flex-1">{{ savedLabel }}</OText>
              <template v-if="saved">
                <span class="text-status-success-text shrink-0 text-sm font-medium tabular-nums">
                  {{ saved.change }}
                </span>
                <span
                  class="text-text-heading shrink-0 text-sm font-semibold tabular-nums"
                  data-test="telemetry-advisor-merge-series-saved"
                >
                  {{ saved.value }}
                </span>
              </template>
            </div>
          </div>
          <template v-if="breakdown.length">
            <OText variant="label" as="h4">{{ t("telemetryAdvisor.merge.madeOf") }}</OText>
            <OTable
              :data="shownBreakdown"
              :columns="breakdownColumns"
              row-key="label"
              :fill-height="false"
              pagination="none"
              :show-global-filter="false"
              data-test="telemetry-advisor-merge-breakdown"
            >
              <template #cell-label="{ row }">
                <OText variant="mono">{{ row.label }}</OText>
              </template>
              <template #cell-state="{ row }">
                <OTag :variant="row.merged ? 'primary-soft' : 'default-soft'">{{
                  row.merged
                    ? t("telemetryAdvisor.merge.merged")
                    : t("telemetryAdvisor.merge.stays")
                }}</OTag>
              </template>
            </OTable>
            <div v-if="breakdown.length > BREAKDOWN_ROWS" class="flex justify-center">
              <OButton
                variant="ghost"
                size="icon-sm"
                :icon-left="expanded ? 'keyboard-double-arrow-up' : 'keyboard-double-arrow-down'"
                :aria-label="toggleLabel"
                :title="toggleLabel"
                data-test="telemetry-advisor-merge-breakdown-toggle"
                @click="expanded = !expanded"
              />
            </div>
          </template>
          <OText variant="meta" as="p">{{ periodLine }}</OText>
        </template>
        <OText v-else variant="body" as="p">{{ t("telemetryAdvisor.merge.notCounted") }}</OText>
      </section>

      <section class="flex flex-col gap-2" data-test="telemetry-advisor-merge-searches">
        <AdvisorSectionTitle>{{ t("telemetryAdvisor.merge.whatChanges") }}</AdvisorSectionTitle>
        <OText variant="body" as="p" data-test="telemetry-advisor-merge-loses">
          {{ t("telemetryAdvisor.merge.changesLoses", { labels: mergedLabels }) }}
        </OText>
        <OText variant="body" as="p" data-test="telemetry-advisor-merge-changes">
          {{ changesLine }}
        </OText>
        <OTable
          v-if="view.objects.length"
          :data="view.objects"
          :columns="columns"
          :row-key="(row: AffectedObject) => `${row.object_kind}/${row.object_id}`"
          :fill-height="false"
          pagination="none"
          :show-global-filter="false"
          data-test="telemetry-advisor-merge-objects"
        >
          <template #cell-kind="{ row }">
            <OTag variant="default-soft">{{ kindLabel(row.object_kind) }}</OTag>
          </template>
        </OTable>
        <ul
          v-if="impactLines.length"
          class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm"
        >
          <li
            v-for="line in impactLines"
            :key="line.key"
            :data-test="`telemetry-advisor-merge-impact-${line.key}`"
          >
            {{ line.text }}
          </li>
        </ul>
        <OText v-if="historyComplete" variant="meta" as="p">{{
          t("telemetryAdvisor.merge.changesPeriod", { days: view.history_days }, view.history_days)
        }}</OText>
      </section>

      <section class="flex flex-col gap-2" data-test="telemetry-advisor-merge-gaps">
        <AdvisorSectionTitle>{{ t("telemetryAdvisor.merge.gaps") }}</AdvisorSectionTitle>
        <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm">
          <li
            v-for="(gap, i) in view.gaps"
            :key="i"
            :data-test="`telemetry-advisor-merge-gap-${gap.kind}`"
          >
            {{ gapText(gap) }}
          </li>
        </ul>
      </section>

      <AdvisorMergeConfig v-model:step="step" :stream="stream" :labels="labels" />
    </div>
    <template #footer>
      <div class="flex items-center justify-between gap-4 max-md:flex-col max-md:items-stretch">
        <div
          class="flex h-8 min-w-0 flex-1 items-center max-md:flex-none"
          :class="blockedReason ? '' : 'max-md:hidden'"
        >
          <OTruncatedText
            v-if="blockedReason"
            as="p"
            :lines="2"
            class="text-text-secondary text-xs leading-4"
            role="status"
            data-test="telemetry-advisor-merge-blocked"
            >{{ blockedReason }}</OTruncatedText
          >
        </div>
        <div class="flex shrink-0 items-center justify-end gap-2">
          <OButton
            variant="outline"
            size="sm-action"
            :disabled="saving"
            data-test="o-drawer-secondary-btn"
            @click="open = false"
          >
            {{ step.state === "refused" ? t("common.close") : t("common.cancel") }}
          </OButton>
          <OButton
            v-if="step.state === 'existing'"
            variant="primary"
            size="sm-action"
            data-test="telemetry-advisor-merge-open-rule"
            @click="openApplied"
          >
            {{ t("telemetryAdvisor.rule.openRule") }}
          </OButton>
          <OButton
            v-else-if="step.state !== 'refused'"
            variant="primary"
            size="sm-action"
            :disabled="!write || saving"
            :loading="saving"
            data-test="telemetry-advisor-merge-save"
            @click="saveRule"
          >
            {{ primaryLabel }}
          </OButton>
        </div>
      </div>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatCount, formatOrgDay, formatOrgRange } from "@/utils/formatters";
import { serverMessage, type CoverageGap, type LabelMergeView } from "@/services/telemetry_advisor";
import { advisorLabelMergeQuery } from "@/services/telemetry_advisor.queries";
import AdvisorMergeConfig from "./AdvisorMergeConfig.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import { isObjectKind, mergeChange } from "./advisorFormat";
import { advisorLocation } from "./advisorRoute";
import { useRuleSave, type MergeStep } from "./useRuleSave";

const BREAKDOWN_ROWS = 10;

type AffectedObject = LabelMergeView["objects"][number];

const props = defineProps<{ stream: string; labels: string[] }>();
const open = defineModel<boolean>("open", { required: true });

const { t } = useI18nTyped();
const orgId = useOrgId();

const mergeQuery = useQuery(() =>
  Object.assign(advisorLabelMergeQuery(orgId.value, props.stream, props.labels), {
    enabled: open.value && !!orgId.value && props.labels.length > 0,
  }),
);
const view = computed(() => mergeQuery.data.value ?? null);
const refresh = () => void mergeQuery.refetch();

const router = useRouter();
const { save, saving } = useRuleSave();
const step = ref<MergeStep>({ state: "checking" });
const write = computed(() => (step.value.state === "ready" ? step.value.write : null));
const primaryLabel = computed(() =>
  write.value?.path === "fleet"
    ? t("telemetryAdvisor.rule.saveDraft")
    : t("telemetryAdvisor.rule.applied"),
);
/** What keeps the save button disabled, shown beside it. */
const blockedReason = computed(() => {
  if (mergeQuery.isError.value) return null;
  if (step.value.state === "failed") return t("telemetryAdvisor.rule.blocked.previewFailed");
  return step.value.state === "checking" ? t("telemetryAdvisor.merge.checking") : null;
});
const saveRule = async () => {
  if (write.value && (await save(write.value))) open.value = false;
};
const openApplied = () => {
  open.value = false;
  void router.push(advisorLocation(orgId.value, { tab: "applied" }));
};

const kindLabel = (kind: string) =>
  isObjectKind(kind) ? t(`telemetryAdvisor.objectKinds.${kind}`) : raw(kind);

const estimate = computed(() => view.value?.estimate ?? null);

interface BreakdownRow {
  label: string;
  values: number;
  merged: boolean;
}

const breakdown = computed<BreakdownRow[]>(() => {
  const merged = new Set(view.value?.labels ?? []);
  const rows = (estimate.value?.label_values ?? []).map((row) => ({
    ...row,
    merged: merged.has(row.label),
  }));
  return rows.sort(
    (a, b) =>
      Number(b.merged) - Number(a.merged) || b.values - a.values || a.label.localeCompare(b.label),
  );
});

const expanded = ref(false);
watch(
  () => props.labels,
  () => (expanded.value = false),
);
const toggleLabel = computed(() =>
  expanded.value
    ? t("telemetryAdvisor.merge.showFewerLabels")
    : t("telemetryAdvisor.merge.showAllLabels", { count: breakdown.value.length }),
);
const shownBreakdown = computed(() =>
  expanded.value ? breakdown.value : breakdown.value.slice(0, BREAKDOWN_ROWS),
);

const seriesRows = computed(() => {
  const e = estimate.value;
  if (!e) return [];
  const rows = breakdown.value;
  const uniq = (kept: BreakdownRow[]) =>
    rows.length ? raw(`uniq(${kept.map((row) => row.label).join(", ")})`) : raw("—");
  return [
    {
      key: "now",
      label: t("telemetryAdvisor.merge.now"),
      formula: uniq(rows),
      value: formatCount(e.before),
    },
    {
      key: "after",
      label: t("telemetryAdvisor.merge.after"),
      formula: uniq(rows.filter((row) => !row.merged)),
      value: formatCount(e.after),
    },
  ];
});

const saved = computed(() => {
  const e = estimate.value;
  if (!e || e.after >= e.before) return null;
  return {
    value: formatCount(e.before - e.after),
    change: raw(mergeChange(e.before, e.after)),
  };
});

const savedLabel = computed(() =>
  saved.value ? t("telemetryAdvisor.merge.saved") : t("telemetryAdvisor.merge.noneSaved"),
);

const breakdownColumns = computed<OTableColumnDef<BreakdownRow>[]>(() => [
  { id: "label", header: t("telemetryAdvisor.columns.label"), accessorKey: "label", size: 200 },
  {
    id: "values",
    header: t("telemetryAdvisor.merge.values"),
    accessorFn: (row) => raw(formatCount(row.values)),
    size: 120,
    meta: { align: "right" },
  },
  {
    id: "state",
    header: t("telemetryAdvisor.merge.state"),
    size: 120,
    meta: { align: "right" },
  },
]);

const periodRange = (start: number, end: number) =>
  `${formatOrgDay(start)} ${formatOrgRange(start, end)}`;

const periodLine = computed(() => {
  const e = estimate.value;
  if (!e) return raw("");
  const minutes = Math.round((e.period_end - e.period_start) / 60_000_000);
  return t(
    "telemetryAdvisor.merge.period",
    { minutes, range: raw(periodRange(e.period_start / 1000, e.period_end / 1000)) },
    minutes,
  );
});

const changedSearches = computed(
  () => (view.value?.searches.naming ?? 0) + (view.value?.searches.keeping_all_labels ?? 0),
);

const mergedLabels = computed(() => raw(props.labels.join(", ")));
/** Otherwise the gaps say how many days were read. */
const historyComplete = computed(
  () => !!view.value && !view.value.gaps.some((gap) => gap.kind === "history_days"),
);

const changesLine = computed(() => {
  const v = view.value;
  if (!v) return raw("");
  const objectCount = v.objects.length + v.hidden_objects;
  const objects = t("telemetryAdvisor.merge.savedObjects", { count: objectCount }, objectCount);
  const searches = t(
    "telemetryAdvisor.rule.searches",
    { count: changedSearches.value },
    changedSearches.value,
  );
  if (objectCount && changedSearches.value) {
    return t("telemetryAdvisor.merge.changesBoth", { objects, searches });
  }
  if (objectCount) return t("telemetryAdvisor.merge.changesOne", { what: objects });
  if (changedSearches.value) return t("telemetryAdvisor.merge.changesOne", { what: searches });
  return t("telemetryAdvisor.merge.changesNone", { labels: mergedLabels.value });
});

const columns = computed<OTableColumnDef<AffectedObject>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 120 },
  {
    id: "name",
    header: t("telemetryAdvisor.columns.name"),
    accessorKey: "object_name",
    size: 240,
  },
  {
    id: "why",
    header: t("telemetryAdvisor.merge.why"),
    accessorFn: (row) =>
      row.impact.reason === "names"
        ? t("telemetryAdvisor.merge.namesLabels", { labels: raw(row.impact.labels.join(", ")) })
        : t("telemetryAdvisor.merge.keepsAllLabels"),
    size: 260,
  },
]);

const impactLines = computed(() => {
  const v = view.value;
  if (!v) return [];
  const lines: { key: string; text: I18nText }[] = [];
  const { total, naming, keeping_all_labels: keeping } = v.searches;
  if (naming) {
    lines.push({
      key: "naming",
      text: t(
        "telemetryAdvisor.merge.searchesNaming",
        { count: naming, labels: mergedLabels.value },
        naming,
      ),
    });
  }
  if (keeping) {
    lines.push({
      key: "all-labels",
      text: t(
        "telemetryAdvisor.merge.searchesAllLabels",
        { count: keeping, functions: raw("avg, max, count, topk"), sum: raw("sum") },
        keeping,
      ),
    });
  }
  const unchanged = total - naming - keeping;
  if (unchanged > 0) {
    lines.push({
      key: "unchanged",
      text: t("telemetryAdvisor.merge.searchesUnchanged", { count: unchanged }, unchanged),
    });
  }
  if (v.hidden_objects) {
    lines.push({
      key: "hidden",
      text: t(
        "telemetryAdvisor.merge.hiddenObjects",
        { count: v.hidden_objects },
        v.hidden_objects,
      ),
    });
  }
  if (v.unaffected_objects) {
    lines.push({
      key: "unaffected",
      text: t(
        "telemetryAdvisor.merge.unaffectedObjects",
        { count: v.unaffected_objects },
        v.unaffected_objects,
      ),
    });
  }
  return lines;
});

const gapText = (gap: CoverageGap): I18nText => {
  switch (gap.kind) {
    case "no_recent_data":
      return t("telemetryAdvisor.merge.gap.noRecentData", { minutes: gap.minutes }, gap.minutes);
    case "estimate_stopped":
      return t("telemetryAdvisor.merge.gap.estimateStopped", { reason: raw(gap.reason) });
    case "history_days":
      return t("telemetryAdvisor.merge.gap.historyDays", {
        days: gap.days,
        expected: gap.expected_days,
      });
    case "unparsed_searches":
      return t(
        "telemetryAdvisor.merge.gap.unparsedSearches",
        { count: gap.searches },
        gap.searches,
      );
    case "searches_not_read":
      return t("telemetryAdvisor.merge.gap.searchesNotRead", { count: gap.searches }, gap.searches);
    case "objects_unknown":
      return t("telemetryAdvisor.merge.gap.objectsUnknown", { count: gap.objects }, gap.objects);
    case "objects_not_scanned":
      return t("telemetryAdvisor.merge.gap.objectsNotScanned");
    case "run_errors":
      return t("telemetryAdvisor.merge.gap.runErrors", { error: raw(gap.error) });
    case "objects_not_checked":
      return t("telemetryAdvisor.merge.gap.objectsNotChecked", {
        kinds: raw(gap.kinds.map((kind) => kindLabel(kind)).join(", ")),
      });
    case "label_lookups_not_recorded":
      return t("telemetryAdvisor.merge.gap.labelLookups");
  }
};
</script>
